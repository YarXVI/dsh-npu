/**
 * 后端服务：把「探测 → 排链 → 选后端 → 配模型」串起来，给面板和 supervisor 用。
 *
 * 三条已经定下来的约束：
 *   - CUDA 不随插件下载，用户自己放 extras/ 里
 *   - 模型不预装，只扫 mods/ 目录里的 .gguf
 *   - 任何下载只走镜像（hf-mirror / 魔搭），不直连 huggingface.co
 */
import fs from 'node:fs'
import os from 'node:os'
import { spawn, execFile } from 'node:child_process'
import path from 'node:path'
import crypto from 'node:crypto'
import { detectHardware, detectNvidiaDriverModels, detectNvidiaModelMismatch } from './detect.mjs'
import { planBackends, describePlan } from './policy.mjs'
import { pickBackend, probeDevices } from './select.mjs'
import { scanMods, findModel, ensureModsDir, MODS_DIRNAME, findSiblingMmproj, findSiblingMtp, formatOfModelFile } from './mods.mjs'
import { RUNTIMES, installed, removeRuntime, urlOf, readRuntimeVersion } from './runtimes.mjs'
import { INSTALLABLE, installLatest } from './latest-install.mjs'
import { mirrorUrls, normalizeSource, isDirectHuggingFace, assertSafeRemoteUrl } from './mirrors.mjs'
import { isStrataTokenizerPath } from './model-hub.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { timestamp, SLOT_DEFAULTS } from './config.mjs'
import { readFlmCatalog } from './probe.mjs'
import { fillMissingDevices } from './devices.mjs'
import {
  runtimesDir, frameworksDir, hardwareCacheFile, devicesCacheFile,
  flmModelsDir, flmLinkHomeDir, legacyLlamacppModsDir, trashDir, ggufDir,
} from './paths.mjs'

/**
 * 硬件探测落盘缓存的「实现版本」。
 *
 * detect.mjs 的探测逻辑一变（比如 1.9.79 修了 NPU 误判、换了位置信息的读法），
 * 旧的 hardware.json 里存的就是旧代码的错误结论 —— 而它默认活 24 小时。
 * 改探测逻辑时把这个数字 +1，旧缓存自动作废（代价是一次重新探测，约 4 秒）。
 */
const HW_DETECTOR_REV = 3

/* --------------------------------------------------- 文件系统边界（审计 R-05/R-13） */

/**
 * 单个模型下载的硬上限。
 *
 * 1.9.87：8 GB → 64 GB。
 * 用户要下 Qwen4-35B 的分片（单片 10.7 GB）甚至 Q8（55 GB）——8 GB 会直接拒掉，
 * 等于「大模型根本下不了」。真正防「无限流写满磁盘」靠的是**下载前的磁盘余量检查**
 * （下面 checkDiskFor），硬上限只做最后的异常兜底。
 */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024 * 1024

/** Windows 下路径比较不区分大小写 */
function samePathPrefix(root, target) {
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const r = cmp(path.resolve(root))
  const t = cmp(path.resolve(target))
  return { root: r, target: t }
}

/**
 * 断言 target 位于 rootDir 之内（`path.resolve` 前缀校验）。
 * 递归删除 / 目录改名 / 回收站移动之前必须过这一关：`dataRoot` 来自可写配置，
 * 没有它 `removeRuntime`、`migrateFlmDir` 就可能把删除/移动作用到数据根之外。
 * @returns {string} resolve 后的绝对路径
 */
export function assertInsideDir(rootDir, target, label = '目标路径') {
  if (!String(rootDir || '').trim()) throw new Error(`${label}：数据根为空，拒绝操作`)
  if (!String(target || '').trim()) throw new Error(`${label}：目标路径为空，拒绝操作`)
  const { root, target: t } = samePathPrefix(rootDir, target)
  if (t === root) throw new Error(`${label}不能是数据根目录本身：${target}`)
  if (!t.startsWith(root + path.sep)) throw new Error(`${label}不在数据根内，拒绝操作：${target}`)
  return path.resolve(target)
}

/**
 * 模型下载目标路径：`<modsDir>/<name>`，且必须满足
 *   - 只接受相对文件名（拒绝绝对路径、盘符、UNC、`..` 段、URL 编码的穿越）；
 *   - 后缀必须是 `.gguf`；
 *   - `path.resolve` 之后仍在 modsDir 内。
 * 审计 R-05：原实现 `path.join(dir, name)` 让 `..%2F` 可以写出 mods 目录。
 * @returns {string} 绝对路径
 */
export function safeModelDest(modsDir, name, opts = {}) {
  const raw = String(name == null ? '' : name).trim()
  if (!raw) throw new Error('缺模型文件名')
  let decoded = raw
  if (/%[0-9a-f]{2}/i.test(raw)) {
    try { decoded = decodeURIComponent(raw) } catch { throw new Error('模型文件名编码不合法：' + raw.slice(0, 120)) }
  }
  if (/[\u0000-\u001f]/.test(decoded)) throw new Error('模型文件名含控制字符，拒绝')
  if (/[\\/]$/.test(decoded)) throw new Error('模型文件名不能以目录分隔符结尾')
  const segments = decoded.split(/[\\/]+/).filter(Boolean)
  if (!segments.length) throw new Error('缺模型文件名')
  if (segments.some((s) => s === '..')) throw new Error('模型文件名不能包含 .. 段：' + decoded.slice(0, 120))
  if (path.isAbsolute(decoded) || /^[a-zA-Z]:/.test(decoded) || /^[\\/]{2}/.test(decoded) || /^\\\\/.test(decoded)) {
    throw new Error('模型文件名必须是相对文件名：' + decoded.slice(0, 120))
  }
  const extRe = opts && opts.extRe instanceof RegExp ? opts.extRe : /\.gguf$/i
  if (!extRe.test(decoded)) throw new Error(opts && opts.label ? ('只支持 ' + opts.label) : '只支持 .gguf 文件')
  const base = path.resolve(String(modsDir || ''))
  const dest = path.resolve(base, decoded)
  const { root, target } = samePathPrefix(base, dest)
  if (target === root || !target.startsWith(root + path.sep)) throw new Error('拒绝写到 mods 目录之外：' + decoded.slice(0, 120))
  return dest
}

/**
 * 1.9.85：按格式把模型放到对应目录（GGUF/ONNX/Strata/FLM）。
 *
 * 用户要求：「GGUF 格式自动丢在 GGUF 文件夹，ONNX 丢到 ONNX 文件夹」。
 * 未知后缀直接拒绝——宁可报错，也不把用户文件塞进错误的格式目录。
 *
 * @param {string} modsRoot  `<dataRoot>/Mods`
 * @param {string} name      下载文件名（可含子目录，如 `Qwen__Qwen2.5/model.onnx`）
 * @param {{subdir?:string}} [opts]  subdir：给多文件模型包分组（repo 名），
 *                                   单文件 GGUF 不需要
 */
export function safeModelDestByFormat(modsRoot, name, opts = {}) {
  const forced = opts && opts.forceFormat ? String(opts.forceFormat).trim() : ''
  const detectedFmt = formatOfModelFile(name)
  const fmt = (forced === 'Strata' || forced === 'ONNX') ? forced : detectedFmt
  if (!fmt) throw new Error('只支持 .gguf / .onnx / .ort / .strata / .flm 模型文件：' + String(name || '').slice(0, 100))
  const extRe = fmt === 'GGUF'
    ? /\.gguf$/i
    : fmt === 'ONNX'
      ? /(?:\.(?:onnx|ort|data|json|jinja|txt|model|bin)|\.onnx_data(?:_\d+)?)$/i
      : fmt === 'Strata'
        ? /\.(strata|gguf|safetensors|json|jinja|txt|model)$/i
        : /\.flm$/i
  let rel = String(name || '').trim()
  const sub = String((opts && opts.subdir) || '').trim()
  if (sub) {
    // repo 名 `owner/name` → `owner__name`，只保留安全字符
    const safeSub = sub.replace(/[\\/]+/g, '__').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120)
    if (!safeSub || safeSub.includes('..')) throw new Error('模型包目录名不合法：' + sub.slice(0, 80))
    rel = safeSub + '/' + rel
  }
  const baseDir = fmt === 'Strata'
    ? path.join(String(modsRoot || ''), 'Strata', 'models')
    : path.join(String(modsRoot || ''), fmt)
  return safeModelDest(baseDir, rel, { extRe, label: fmt + ' 文件' })
}

/**
 * 用户主目录（`~/.flm`）的安全校验：迁移会 rename/备份这个目录，
 * 所以拒绝「空 / 相对 / 盘符根 / 用户主目录本身」这类危险解析结果。
 */
function assertSafeUserHome(home) {
  const text = String(home || '').trim()
  if (!text) throw new Error('无法确定用户主目录（.flm），拒绝迁移')
  if (!path.isAbsolute(text)) throw new Error('用户主目录不是绝对路径，拒绝迁移：' + text)
  const resolved = path.resolve(text)
  if (resolved === path.parse(resolved).root) throw new Error('拒绝把 .flm 指到盘符根：' + resolved)
  const profile = String(process.env.USERPROFILE || process.env.HOME || '').trim()
  if (profile && path.resolve(profile) === resolved) throw new Error('拒绝把 .flm 指到用户主目录本身：' + resolved)
  return resolved
}

function sha256OfFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })
}

function normalizeSha256(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase()
  if (!s) return ''
  if (!/^[a-f0-9]{64}$/.test(s)) throw new Error('sha256 必须是 64 位十六进制字符串')
  return s
}

/* --------------------------------------------------------- 回收站（不真删） */

/**
 * 把模型/运行时移进 `<dataRoot>/trash/<时间戳>/`（契约 §0.5：不删用户数据）。
 * 跨盘时先完整复制、成功后再移除原目录；任何步骤失败都保留了原数据。
 * @returns {string} 回收站里的新路径
 */
export function moveToTrash(dataRoot, target, opts = {}) {
  const root = String(dataRoot || '').trim()
  if (!root) throw new Error('没有数据根，无法移到回收站')
  if (!target) throw new Error('缺目标路径')
  // 审计 R-13/PA-07：dataRoot 来自可写配置，移动/改名之前必须确认源在数据根内
  const src = assertInsideDir(root, target, '回收站目标')
  const trashBase = trashDir(root)
  const destDir = path.join(trashBase, timestamp())
  fs.mkdirSync(destDir, { recursive: true })
  const base = path.basename(src)
  let dest = path.join(destDir, base)
  let n = 2
  while (fs.existsSync(dest)) { dest = path.join(destDir, `${base}-${n}`); n += 1 }
  try {
    fs.renameSync(src, dest)
  } catch (e) {
    if (!(e && (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EACCES'))) throw e
    // 跨卷：复制完成后再移除原路径，复制失败则原数据保持不动
    fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false })
    fs.rmSync(src, { recursive: true, force: true })
  }
  return dest
}

function runCmd(exe, args, timeoutMs, env) {
  return new Promise((resolve, reject) => {
    let out = ''
    let done = false
    const child = spawn(exe, args, { windowsHide: true, env: { ...process.env, ...(env || {}) } })
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('命令超时：' + exe + ' ' + args.join(' ')))
    }, timeoutMs || 60000)
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { out += c })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(new Error(Exception_message(e)))
    })
    child.on('exit', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error('命令失败（exit ' + code + '）：' + out.slice(0, 300)))
    })
  })
}

function Exception_message(e) {
  return (e && e.message) ? e.message : String(e)
}

/* ---------------------------------- 多后端设备清单（面板「哪张卡在哪个后端下可用」） */

/** 设备清单固定覆盖这三个 llama.cpp 后端，顺序固定 vulkan → rocm → cuda */
const DEVICE_BACKENDS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']

/**
 * 设备串前缀过滤规则，必须与 lib/select.mjs 的 `DEVICE_PATTERNS` 完全一致。
 * select.mjs 目前没有导出这个常量，这里按契约保留一份（设备清单和 pickBackend 必须
 * 对同一份 `--list-devices` 输出得出同样的结论）；那边以后若导出，应改成 import 防漂移。
 */
const DEVICE_PATTERNS = {
  'llamacpp-cuda': /^CUDA\d+(?=[:\s]|$)/i,
  'llamacpp-rocm': /^(?:HIP|ROCm)\d+(?=[:\s]|$)/i,
  'llamacpp-vulkan': /^Vulkan\d+(?=[:\s]|$)/i,
}

/** 单个后端设备探测的超时（ms）：三个后端串行探测，真实 llama.cpp 通常 <1s */
const DEVICE_PROBE_TIMEOUT_MS = 20000

/** 面板单元格只放一句话，错误文案截断上限 */
const DEVICE_ERROR_MAX_CHARS = 200

function deviceLabelOf(id) {
  const rt = Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : null
  return (rt && rt.label) || id
}

function clampDeviceError(message) {
  const text = String(message == null ? '' : message).replace(/\s+/g, ' ').trim() || '未知错误'
  return text.length > DEVICE_ERROR_MAX_CHARS ? text.slice(0, DEVICE_ERROR_MAX_CHARS - 1) + '…' : text
}

/** 从 probe 返回值里取一句失败原因（失败判定与 pickBackend 保持一致） */
function probeFailReason(result) {
  if (!result || typeof result !== 'object') return '设备探测没有返回结果'
  if (result.error) return Exception_message(result.error)
  if (result.timedOut) return '设备探测超时'
  if (result.signal) return '设备探测被信号中断：' + result.signal
  const code = ['code', 'exitCode', 'status'].map((key) => result[key]).find((v) => v != null && v !== 0)
  if (code != null) return '设备探测失败（exit ' + code + '）'
  return '设备探测失败或未正常退出'
}

/**
 * 规范化落盘缓存里的 inventory：三个后端必须齐全、顺序固定，才直接采信；
 * 字段做一次类型收窄，避免手改过的缓存文件把非字符串塞进面板。
 */
function normalizeDeviceInventory(raw) {
  if (!Array.isArray(raw)) return null
  const byId = new Map()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.backend !== 'string') return null
    byId.set(item.backend, item)
  }
  const out = []
  for (const id of DEVICE_BACKENDS) {
    const hit = byId.get(id)
    if (!hit) return null
    out.push({
      backend: id,
      label: typeof hit.label === 'string' && hit.label ? hit.label : deviceLabelOf(id),
      exe: typeof hit.exe === 'string' ? hit.exe : '',
      devices: Array.isArray(hit.devices) ? hit.devices.filter((d) => typeof d === 'string') : [],
      error: typeof hit.error === 'string' ? hit.error : '',
      // 1.9.2：该后端装了、但没枚举到的物理卡（mapInventory 算出）。
      // 面板用它解释「为什么这张卡在绑定下拉框里没有」，避免被当成插件漏列。
      missing: Array.isArray(hit.missing)
        ? hit.missing
          .filter((m) => m && typeof m === 'object' && typeof m.name === 'string')
          .slice(0, 8)
          .map((m) => ({
            name: m.name.slice(0, 120),
            vendor: typeof m.vendor === 'string' ? m.vendor : '',
            reason: typeof m.reason === 'string' ? m.reason.slice(0, 300) : '',
            // 1.9.3：TCC/WDDM 与型号不一致的诊断证据（面板据此决定提示措辞）
            driverModel: typeof m.driverModel === 'string' ? m.driverModel : '',
            modelMismatch: m.modelMismatch && typeof m.modelMismatch === 'object'
              ? {
                detected: typeof m.modelMismatch.detected === 'string' ? m.modelMismatch.detected.slice(0, 120) : '',
                reported: typeof m.modelMismatch.reported === 'string' ? m.modelMismatch.reported.slice(0, 120) : '',
              }
              : null,
          }))
        : [],
    })
  }
  return out
}

/**
 * 拼 llama-server 的启动参数（1.9.39 抽出，为了把 mmproj 一起带上）。
 *
 * 单独成函数的原因：`args` 原来内联在 slotFor 的返回字面量里，
 * 加 mmproj 时要改一个嵌套很深的表达式，容易看漏。
 *
 * 注意 `--mmproj` 是**两个 token**（`--mmproj` + 路径），
 * 不是 `--mmproj=path`。llama.cpp 两种都认，但前者更常见，
 * 且拼错成 `--mmproj=path,path2` 时会静默只取第一个。
 */
function buildSlotArgs(opts, modelPath) {
  const args = ['-m', '{model}', '--port', '{port}', '--host', '127.0.0.1',
    '-c', String(opts.contextWindow || 8192), '-ngl', 'all', '--no-webui']
  const mmproj = typeof opts.mmproj === 'string' && opts.mmproj.trim()
    ? opts.mmproj.trim()
    : findSiblingMmproj(modelPath)
  if (mmproj) args.push('--mmproj', mmproj)
  /**
   * 1.9.44 修 D-2：embedding 槽位必须带 `--embeddings`（单进程路径）。
   *
   * llama.cpp 默认不启用 /v1/embeddings，缺这个标志时请求返回 **501**。
   * 实测（WeMM-Embedding-2B + CUDA b12100）：
   *   不带 --embeddings → 501
   *   带   --embeddings → HTTP 200，dim=2048
   *
   * 与 router 路径的 `embeddings = true`（见 router-agent.mjs）配对：
   * 两条启动路径都必须传，漏一条就会出现「router 模式能用、单进程不能用」
   * 或反过来的诡异差异。
   */
  if (opts.embed === true) args.push('--embeddings')
  return args
}



/**
 * 模型下载/分段/探测共用的受控 fetch（第五轮 R5-BACKEND-01）。
 *
 * 旧实现各处直接 `(this.fetchImpl || fetch)(url, { redirect: 'follow' })`，只用同步
 * `assertSafeRemoteUrl` 做字面量检查：既不校验 DNS 解析结果，又让 fetch 自动跟随
 * 重定向（请求已打到内网/回环后才补查 finalUrl）。这里统一走 fetchSafeUrl：
 * 逐跳重新过闸门 + 真实建连 lookup 复核（见 lib/safe-fetch.mjs）与 DNS 预检。
 * 写成模块级函数（owner 传入 this）是为了让以 BackendService.prototype 方法做鸭子对象
 * 的既有单测（如 _downloadRanged）也能复用，不依赖 this 上挂载的实例方法。
 */
function downloadFetch(owner, url, init = {}) {
  const ctx = owner || {}
  const injectedFetch = typeof ctx.fetchImpl === 'function' ? ctx.fetchImpl : undefined
  // 注入假 fetch 的既有单测没有可控 DNS：未显式给 lookup 时按公网放行预检，
  // 由假 fetch 自己决定响应；原生路径（生产/本地回环测试）仍完整执行 DNS 校验。
  const lookup = typeof ctx.lookupImpl === 'function'
    ? ctx.lookupImpl
    : (injectedFetch ? async () => [{ address: '93.184.216.34', family: 4 }] : undefined)
  return fetchSafeUrl(String(url), init, {
    fetch: injectedFetch,
    allowLoopbackForTest: ctx.allowLoopbackForTest === true,
    lookup,
  })
}
export class BackendService {
  /** 方法壳：实际实现在模块级 downloadFetch（供鸭子对象测试/直接调用） */
  _downloadFetch(url, init = {}) { return downloadFetch(this, url, init) }
  constructor(opts = {}) {
    this.root = opts.root || path.join(process.cwd(), 'data')
    this.pref = opts.pref || 'auto'
    this.flmExe = opts.flmExe || ''     // 用户自己装的 flm.exe
    this.llamaExe = opts.llamaExe || ''
    /**
     * 1.9.44 修 D-1：把「后端 → 设备绑定环境」的取法注入进来。
     *
     * 探测（`--list-devices`）与真正 spawn 必须看到同一批设备，
     * 否则会出现「面板说 Vulkan0 可用 → 一启动就 (none)」这种自相矛盾
     * （真机复现：绑定 Vulkan1 但机器只有 1 张卡）。
     *
     * 默认 undefined = 不注入任何绑定 env，行为与 1.9.43 完全一致
     * （既有测试与未配置绑定的用户不受影响）。
     * @type {((backend:string)=>(Record<string,string>|undefined))|undefined}
     */
    this.deviceBindingFor = typeof opts.deviceBindingFor === 'function' ? opts.deviceBindingFor : undefined
    /**
     * 1.9.44 修 D-4：让设备探测复用「真正启动时会用的 exe」解析逻辑。
     *
     * 注入方是 index.js 的 `exeForSlot`（按 runtimePaths / llamaExe 解析并校验文件存在）。
     * 不注入时（既有测试、其它调用方）行为完全不变——仍走 installed() 的目录扫描。
     * @type {((backend:string)=>string|undefined)|undefined}
     */
    this.executableFor = typeof opts.executableFor === 'function' ? opts.executableFor : undefined
    this.inject = opts.inject || {}
    this._prepared = new WeakMap()
    this._resolvedKey = ''
    this._runtimeRoot = opts.runtimeRoot ? path.resolve(String(opts.runtimeRoot)) : ''
    this.log = opts.log || (() => {})
    // 仅测试用：放行 http + 回环的本地假下载源；生产永远关闭
    this.allowLoopbackForTest = opts.allowLoopbackForTest === true || process.env.DSH_NPU_ALLOW_LOOPBACK_TEST === '1'
    this.fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : null
    // 第五轮：测试可注入 DNS 解析替身（与 fetchSafeUrl/assertSafeRemoteUrlResolved 的 lookup 同口径）
    this.lookupImpl = typeof opts.lookup === 'function' ? opts.lookup : undefined
    // 1.6.0：硬件探测缓存。`detectHardware()` 每次都要起一次 PowerShell（本机实测 1.8–4.7s），
    // 而面板每 3 秒轮询 state 会走到 inspect()。硬件不会 3 秒变一次，所以默认缓存 10 分钟；
    // 显式刷新只走 POST /resolve（svc.resolve(true)）与 health/refresh（svc.invalidateHardware()）。
    this.hwTtlMs = Number.isFinite(Number(opts.hwTtlMs)) && Number(opts.hwTtlMs) >= 0 ? Number(opts.hwTtlMs) : 10 * 60 * 1000
    // 1.6.0：硬件探测结果**落盘**（`<dataRoot>/.cache/hardware.json`，默认 24 小时）。
    // 目的：DSH 刚启动时面板第一次拿 state 不必再等一次 PowerShell（本机 1.7–4.7s）；
    // 过期后用 stale-while-revalidate：先返回旧值，再后台重探，下一次 state 就是新值。
    this.hwDiskTtlMs = Number.isFinite(Number(opts.hwDiskTtlMs)) && Number(opts.hwDiskTtlMs) >= 0 ? Number(opts.hwDiskTtlMs) : 24 * 60 * 60 * 1000
    this.hw = null
    this.plan = null
    this._hwAt = 0
    this._hwDiskInvalid = false
    this._hwRefreshing = null
    // 1.7.0：逐后端设备清单缓存（面板「哪张卡在哪个后端下可用」）。
    // 冷探测要为每个已安装后端 spawn 一次 `llama-server --list-devices`（三个后端就是三次），
    // 而面板每 3 秒轮询 state 会走到 inspect()，所以默认内存 10 分钟 + 落盘 10 分钟。
    this.deviceTtlMs = Number.isFinite(Number(opts.deviceTtlMs)) && Number(opts.deviceTtlMs) >= 0 ? Number(opts.deviceTtlMs) : 10 * 60 * 1000
    this.deviceDiskTtlMs = Number.isFinite(Number(opts.deviceDiskTtlMs)) && Number(opts.deviceDiskTtlMs) >= 0 ? Number(opts.deviceDiskTtlMs) : 10 * 60 * 1000
    // { at, inventory }；null 表示未探测或已被 invalidateHardware() 作废
    this._deviceInventory = null
    this.chosen = null
    this.exe = null
    this.skipped = []
    this.devices = []
    this.resolvedAt = 0
    this.download = null      // { file, got, total, state, error }
    this._dlLastTmp = ''
    this._restorePausedDownload()
  }

  _pausedStateFile() {
    if (!this.root) return ''
    return path.join(this.root, '.cache', 'paused-download.json')
  }

  _savePausedDownload(info) {
    const f = this._pausedStateFile()
    if (!f) return
    try {
      const payload = {
        state: 'paused',
        repo: String((info && info.repo) || ''),
        url: String((info && info.url) || ''),
        file: String((info && info.file) || ''),
        filePath: String((info && info.filePath) || ''),
        files: Array.isArray(info && info.files) ? info.files.slice(0, 32) : [],
        index: Number(info && info.index) || 0,
        got: Number(info && info.got) || 0,
        total: Number(info && info.total) || 0,
        threads: Number(info && info.threads) || 0,
        tmp: String(this._dlLastTmp || ''),
        resumable: true,
        ...(info && info.error ? { error: String(info.error) } : {}),
        at: Date.now(),
      }
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const part = f + '.tmp-' + process.pid
      fs.writeFileSync(part, JSON.stringify(payload, null, 2))
      fs.renameSync(part, f)
    } catch { /* non-fatal */ }
  }

  _clearPausedDownload() {
    const f = this._pausedStateFile()
    if (!f) return
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }

  _restorePausedDownload() {
    const f = this._pausedStateFile()
    if (!f) return
    try {
      if (!fs.existsSync(f)) return
      const data = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (!data || data.state !== 'paused') return
      const rawTmp = data.tmp ? String(data.tmp) : ''
      let safeTmp = ''
      if (rawTmp && rawTmp.endsWith('.part')) {
        try { safeTmp = assertInsideDir(this.root, rawTmp, '临时下载文件') } catch { safeTmp = '' }
      }
      const hasTmp = !!(safeTmp && fs.existsSync(safeTmp))
      const hasFiles = Array.isArray(data.files) && data.files.length > 0
      if (!hasTmp && !hasFiles) {
        this._clearPausedDownload()
        return
      }
      this._dlLastTmp = hasTmp ? safeTmp : ''
      this.download = {
        state: 'paused',
        repo: String(data.repo || ''),
        url: String(data.url || ''),
        file: String(data.file || ''),
        filePath: String(data.filePath || ''),
        files: hasFiles ? data.files : [],
        index: Number(data.index) || 0,
        got: Number(data.got) || 0,
        total: Number(data.total) || 0,
        threads: Number(data.threads) || 0,
        speed: 0,
        at: Number(data.at) || Date.now(),
      }
    } catch { /* ignore corrupt cache */ }
  }

  /**
   * 运行时根目录：默认 `<dataRoot>/runtimes`（跟着 root 变），
   * 显式传入 runtimeRoot 时保持传入值。删除/解压前都会校验它在 root 内。
   */
  get runtimeRoot() {
    return this._runtimeRoot || runtimesDir(this.root)
  }

  set runtimeRoot(v) {
    this._runtimeRoot = v ? path.resolve(String(v)) : ''
  }

  modsDir() {
    return ensureModsDir(this.root)
  }

  listModels() {
    const dir = this.modsDir()
    const seen = new Set()
    // 新旧目录一起读；同一路径只返回一次，同名但路径不同的模型仍保留。
    // 1.9.79：`Mods/GGUF` 由 scanMods 自己扫；`Mods/llamacpp` 只用于兼容旧下载残留。
    return [...scanMods(legacyLlamacppModsDir(this.root)), ...scanMods(dir)].filter((m) => {
      if (path.relative(dir, m.path).split(path.sep)[0].toLowerCase() === 'flm') return false
      let file = path.resolve(m.path)
      try { file = fs.realpathSync(file) } catch { /* ignore */ }
      const key = process.platform === 'win32' ? file.toLowerCase() : file
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  /** 硬件缓存是否仍在有效期内（不触发探测） */
  _hardwareFresh() {
    return !!this.hw && this._hwAt > 0 && Date.now() - this._hwAt < this.hwTtlMs
  }

  /** 落盘缓存文件（跟着 dataRoot 走） */
  _hwCacheFile() {
    return hardwareCacheFile(this.root)
  }

  _readHwDisk() {
    if (this._hwDiskInvalid) return null
    try {
      const j = JSON.parse(fs.readFileSync(this._hwCacheFile(), 'utf8'))
      if (!j || j.format !== 1 || !Number.isFinite(Number(j.at)) || !j.hw || !Array.isArray(j.hw.gpus)) return null
      /**
       * 1.9.79 修：**探测实现变了，旧缓存必须作废**。
       *
       * 落盘缓存默认活 24 小时，可它缓存的是「旧代码算出来的结论」。本次就撞到了：
       * 修好「USB Input Device 被当成 NPU」之后重启，插件仍然先读到 16 小时前那份
       * 缓存（12 个假 NPU），后台刷新成功才纠正。如果刷新失败，用户会带着错误结论
       * 一直到 TTL 到期。
       *
       * 所以缓存里记一个探测实现版本：detect.mjs 的探测逻辑变了就 +1，旧缓存直接失效。
       * 版本 2 = 1.9.79（NPU 词边界 + 注册表位置读取）。
       */
      if (Number(j.detector) !== HW_DETECTOR_REV) return null
      return { at: Number(j.at), hw: j.hw }
    } catch { return null }
  }

  _writeHwDisk() {
    try {
      const file = this._hwCacheFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ format: 1, detector: HW_DETECTOR_REV, at: this._hwAt, hw: this.hw }))
    } catch { /* 缓存写失败不影响功能 */ }
  }

  _applyHw(hw, at) {
    this.hw = hw
    this._hwAt = at
    this.plan = planBackends(hw)
  }

  /** 把原始探测结果正式提交到实例状态/磁盘缓存（仅 hardware()/force 路径；prepare 不调用） */
  _commitHw(hw, at = Date.now()) {
    if (!hw) return
    this._hwDiskInvalid = false
    this._applyHw(hw, at)
    this._writeHwDisk()
  }

  async _detectHardwareNow(opts = {}) {
    const commit = !(opts && opts.commit === false)
    if (commit) this._hwDiskInvalid = false
    // 第三轮 storage R3-S05：传 cacheDir，detect 才能读到 <dataRoot>/.cache/dxdiag-vram.json
    // （后台 warmDxdiagVram 写的就是这里；旧调用不传导致重启后核显显存退回「仅专用」）。
    const hw = await (this.inject.detectHardware || detectHardware)({ cacheDir: this.root })
    // 1.9.3：只有存在 NVIDIA 卡时才去问驱动模式（TCC / WDDM），其它机器一次都不多跑。
    // 目的：Tesla 类计算卡默认是 TCC，TCC 下不进入显示适配器栈 → Vulkan 枚举不到它。
    // 这类机器的用户会以为是插件漏列了自己的卡，所以要把原因记到 hardware 上供面板解释。
    try {
      const hasNvidia = Array.isArray(hw && hw.gpus) && hw.gpus.some((g) => g && g.vendor === 'nvidia')
      if (hasNvidia) {
        const models = await (this.inject.detectNvidiaDriverModels || detectNvidiaDriverModels)()
        if (Array.isArray(models) && models.length) {
          hw.nvidiaDriverModels = models
          // 「驱动报的型号 ≠ 卡的型号」= 兼容性安装（如 T4 驱动装 T10 卡）
          const mismatch = detectNvidiaModelMismatch(hw.gpus, models)
          if (mismatch.length) hw.nvidiaModelMismatch = mismatch
        }
      }
    } catch (e) {
      // 驱动模式只用于「解释原因」，探测失败绝不能影响硬件探测本身
      this.log(`NVIDIA 驱动模式探测失败：${Exception_message(e)}`)
    }
    const at = Date.now()
    // 第七轮 R7-CTL-02：记录最近一次成功探测，供 prepare 的只读请求与随后的 hardware() 复用，
    // 不改变 prepare 的无状态契约（this.hw/plan/_hwAt 只在 activate 或 hardware() 提交）。
    this._hwLast = { hw, at }
    if (!commit) return hw
    this._commitHw(hw, at)
    return this.hw
  }

  /** stale-while-revalidate：后台重探一次硬件，失败只记日志（下一次再试） */
  _refreshHwInBackground() {
    if (this._hwRefreshing) return this._hwRefreshing
    /**
     * 1.9.79：冷路径已经在探测时不要再并起一个。
     * 两个 PowerShell 同时跑（一次 3.5 秒）会把面板和 CPU 一起拖住，
     * 而且后完成的那次会覆盖先完成的结果（附加字段可能丢）。
     */
    if (this._hwInflight) return this._hwInflight
    this._hwRefreshing = Promise.resolve()
      .then(() => this._detectHardwareNow())
      .then(() => this.log('硬件缓存已后台刷新'))
      .catch((e) => { this.log(`硬件缓存后台刷新失败：${Exception_message(e)}`) })
      .finally(() => { this._hwRefreshing = null })
    return this._hwRefreshing
  }

  /**
   * 硬件清单（内存 TTL + 落盘缓存）。命中缓存时**不 spawn** 任何子进程。
   *
   * 1.9.56：加**单飞**（in-flight dedup）。
   *
   * 为什么现在必须加：`index.js` 的 state 改成并行取 `probe.health()` 与
   * `svc.inspect()` 之后，两条路都会调到这里。若缓存还没填（冷启动），
   * 它们会**同时**判定「没有缓存」并各自起一次探测 ——
   * 本机实测一次 `detectHardware()` 要 **3.5 秒**，等于把「省掉一次」又赔回去，
   * 还可能让两次探测的结果互相覆盖（后者覆盖前者的 `nvidiaDriverModels` 等附加字段）。
   *
   * 现在并发调用共享同一个 Promise（与 `lib/cache.mjs` 的 createCached 同语义）。
   *
   * @param {{force?: boolean}} [opts] force=true 时一定重新探测（面板「重新探测」/ POST resolve）
   */
  async hardware({ force = false } = {}) {
    if (force) return this._detectHardwareNow()
    if (this._hardwareFresh()) return this.hw
    /**
     * 1.9.79 修：**内存缓存过期也必须走 stale-while-revalidate**。
     *
     * 文件头注释与上面的日志文案一直宣称「过期后先返回旧值、后台重探」，
     * 但代码只在「进程刚启动、内存里还没有值」时这么做。一旦内存里已有值
     * 且超过 hwTtlMs（默认 10 分钟），就会落到下面的冷路径**同步**重探一次
     * detectHardware（本机实测 3.5 秒；慢机器上 PowerShell 要 15 秒）。
     * 而 inspect() 是面板 3 秒轮询的入口 —— 于是面板每 10 分钟卡一次，
     * 恰好卡在用户点开面板的那一刻。
     *
     * 现在与磁盘分支同语义：先返回旧值，后台刷新，下一次轮询拿到新值。
     * force（面板「重新探测」）不受影响，仍走同步路径。
     */
    if (this.hw) {
      this._refreshHwInBackground()
      return this.hw
    }
    {
      const disk = this._readHwDisk()
      if (disk && Date.now() - disk.at < this.hwDiskTtlMs) {
        this._applyHw(disk.hw, disk.at)
        const ageMin = Math.round((Date.now() - disk.at) / 60000)
        this.log(`硬件缓存命中（落盘 ${ageMin} 分钟前）`)
        // 超过内存 TTL 就一边返回旧值一边后台重探：面板不会再被 PowerShell 阻塞
        if (Date.now() - disk.at >= this.hwTtlMs) this._refreshHwInBackground()
        return this.hw
      }
    }
    // 冷路径：并发调用共享同一次探测，绝不让两个 PowerShell 同时起。
    // 第七轮 R7-CTL-02：prepare() 也可能先发起共享探测（不提交）；hardware() 等到结果后统一提交。
    if (!this._hwInflight && this._hwLast && Date.now() - this._hwLast.at < this.hwTtlMs) {
      this._commitHw(this._hwLast.hw, this._hwLast.at)
      return this.hw
    }
    if (!this._hwInflight) {
      this._hwInflight = this._detectHardwareNow({ commit: false })
        .finally(() => { this._hwInflight = null })
    }
    const hw = await this._hwInflight
    this._commitHw(hw)
    return this.hw
  }

  /** 作废硬件缓存（下一次 hardware()/inspect() 重新探测）；不动已选后端结果 */
  invalidateHardware() {
    this.hw = null
    this.plan = null
    this._hwAt = 0
    this._hwDiskInvalid = true
    // 设备清单的内存缓存一并作废；落盘缓存的 at 保留，靠 10 分钟 TTL 兜底，
    // 否则每次「重新探测」都要再 spawn 三个 --list-devices。
    this._deviceInventory = null
    this._hwLast = null
    // 第七轮 R7-LEAD-02：递增代次并丢弃旧的在飞任务，防止失效前的探测晚到写回旧清单
    this._deviceSeq = (this._deviceSeq || 0) + 1
    this._deviceInflight = null
  }

  /* ------------------------------- 逐后端设备清单（带缓存，面板直接消费） */

  /** 设备清单内存缓存是否仍有效（不触发探测） */
  _devicesFresh() {
    return !!this._deviceInventory && this._deviceInventory.at > 0 &&
      Date.now() - this._deviceInventory.at < this.deviceTtlMs
  }

  /** 设备清单落盘缓存文件（跟着 dataRoot 走，与 hardware.json 同目录） */
  _devicesCacheFile() {
    return devicesCacheFile(this.root)
  }

  _readDevicesDisk() {
    try {
      const j = JSON.parse(fs.readFileSync(this._devicesCacheFile(), 'utf8'))
      if (!j || j.format !== 1 || !Number.isFinite(Number(j.at))) return null
      const inventory = normalizeDeviceInventory(j.inventory)
      if (!inventory) return null
      return { at: Number(j.at), inventory }
    } catch { return null }
  }

  _writeDevicesDisk(at, inventory) {
    try {
      const file = this._devicesCacheFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ format: 1, at, inventory }))
    } catch { /* 缓存写失败不影响功能 */ }
  }

  /**
   * 逐后端设备清单：每个**已安装**的 llama.cpp 后端各探测一次，按该后端前缀过滤设备。
   *
   * 为什么不能只探测 pickBackend 选中的那一个：面板要展示「哪张卡在哪个后端下可用」
   * （例如 Vulkan 能看到 AMD + NVIDIA，CUDA 只看到 T4，ROCm 只看到 9070 XT），
   * 才能让用户指定用哪张卡，所以三个后端都要各问一次。
   *
   * 缓存：内存 TTL 10 分钟（面板每 3 秒轮询 state 会走到这里，不能每次 spawn 三个进程），
   * 同时落盘 `<dataRoot>/.cache/devices.json`；冷启动时磁盘缓存未过期就直接采用（cached:true）。
   * `force:true` 跳过内存与磁盘缓存强制重探。
   *
   * 失败隔离：任何异常都不向外抛（inspect() 依赖它），最坏返回三个后端各一句错误。
   * @param {{force?: boolean}} [opts]
   * @returns {Promise<{at:number, cached:boolean, inventory:Array<{backend:string,label:string,exe:string,devices:string[],error:string}>}>}
   */
  async deviceInventory({ force = false } = {}) {
    try {
      if (force !== true) {
        if (this._devicesFresh()) {
          return { at: this._deviceInventory.at, cached: true, inventory: this._deviceInventory.inventory }
        }
        const disk = this._readDevicesDisk()
        if (disk && Date.now() - disk.at < this.deviceDiskTtlMs) {
          this._deviceInventory = { at: disk.at, inventory: disk.inventory }
          const ageMin = Math.round((Date.now() - disk.at) / 60000)
          this.log(`设备清单缓存命中（落盘 ${ageMin} 分钟前）`)
          return { at: disk.at, cached: true, inventory: disk.inventory }
        }
      }

      // 第七轮 R7-LEAD-02：并发冷探测共享在飞 Promise，避免 health+inspect 同时各 spawn 一轮设备探测。
      if (this._deviceInflight) return await this._deviceInflight
      const seq = this._deviceSeq || 0
      const at = Date.now()
      const task = this._deviceInventoryNow(at, seq)
      this._deviceInflight = task
      try { return await task } finally { if (this._deviceInflight === task) this._deviceInflight = null }
    } catch (e) {
      // 兜底：设备清单故障绝不能把 inspect() 一起带崩
      const reason = clampDeviceError(Exception_message(e))
      this.log(`设备清单探测失败：${reason}`)
      return {
        at: Date.now(),
        cached: false,
        inventory: DEVICE_BACKENDS.map((id) => ({
          backend: id,
          label: deviceLabelOf(id),
          exe: '',
          devices: [],
          error: `设备清单探测失败：${reason}`,
          missing: [],
        })),
      }
    }
  }

  /** 真正执行一轮逐后端设备探测；由 deviceInventory 单飞调用，代次不匹配时结果不回写缓存。 */
  async _deviceInventoryNow(at, seq) {
    const probe = this.inject.probeDevices || probeDevices
    const locate = this.inject.installed || installed
    /**
     * 1.9.44 修 D-4：设备探测必须和**真正启动时用的 exe** 是同一个。
     * 原来这里只有 `locate(this.runtimeRoot, id)` —— 也就是 `installed(root,id)`，
     * 它按目录名里的 build 号**纯数字降序**挑一个：
     *
     *     llamacpp-rocm-b12125   build=12125   ← 官方构建，缺 HSA 运行时，--list-devices 返回 (none)
     *     llamacpp-rocm-b1367    build=1367    ← 自带完整 ROCm 运行时，能识别 ROCm0
     *
     * 12125 > 1367，于是探测永远挑官方那个，报「该后端没有可用 GPU 设备」；
     * 而真正 spawn 推理走的是 `executable()`（看 runtimePaths），两边不一致。
     * 用户配好了 runtimePaths 却被告知「没有 GPU 设备」，完全无从下手。
     *
     * 修法：优先用注入的 `executableFor`（按 runtimePaths 解析且校验文件存在），
     * 取不到就回退 `installed()`。**注意**：executableFor 内部的异常就地吞掉
     * （它读配置，坏了不该影响整表）；但 locate 的异常必须继续向上抛，
     * 否则会破坏「安装扫描整体失败 → 三个后端统一报原因」的既有契约。
     */
    const locateExe = (bid) => {
      if (typeof this.executableFor === 'function') {
        try {
          const injected = this.executableFor(bid)
          if (injected) return injected
        } catch { /* 配置读取失败 → 回退扫描 */ }
      }
      return locate(this.runtimeRoot, bid)
    }
    const inventory = []
    for (const id of DEVICE_BACKENDS) {
      // missing 恒存在（哪怕空数组）：落盘读回时会经过 normalizeDeviceInventory，
      // 形状必须和新建的一致，否则缓存命中与冷探测返回的结构不同。
      const entry = { backend: id, label: deviceLabelOf(id), exe: '', devices: [], error: '', missing: [] }
      const exe = locateExe(id) || ''
      if (!exe) {
        // 未安装：不 spawn、不报错，只是没有设备可列
        entry.error = '该后端运行时未安装'
      } else {
        entry.exe = String(exe)
        try {
          const result = await probe(exe, { timeoutMs: DEVICE_PROBE_TIMEOUT_MS })
          const failed = !result || result.ok === false || !!result.error || !!result.timedOut || !!result.signal ||
            ['code', 'exitCode', 'status'].some((key) => Object.hasOwn(result, key) && result[key] !== 0)
          if (failed) throw new Error(probeFailReason(result))
          const pattern = DEVICE_PATTERNS[id]
          const devices = (Array.isArray(result.devices) ? result.devices : [])
            .filter((device) => typeof device === 'string' && pattern.test(device.trim()))
          entry.devices = devices
          if (!devices.length) entry.error = '该后端没有可用 GPU 设备'
        } catch (e) {
          entry.devices = []
          entry.error = clampDeviceError(Exception_message(e))
        }
      }
      inventory.push(entry)
    }
    // 探测期间若 invalidateHardware() 已递增代次，旧结果不得覆盖新缓存/落盘。
    if ((this._deviceSeq || 0) === seq) {
      this._deviceInventory = { at, inventory }
      this._writeDevicesDisk(at, inventory)
    }
    return { at, cached: false, inventory }
  }

  /** 探测硬件并排链（不下载、不启动）。1.6.0 起默认走缓存，除非 force。 */
  async inspect(opts = {}) {
    const force = opts === true || !!(opts && opts.force)
    const cached = !force && this._hardwareFresh()
    const hw = await this.hardware({ force })
    const plan = this.plan || planBackends(hw)
    // deviceInventory() 自带失败隔离，这里不会抛错；force 透传，面板「重新探测」才会真的重探设备
    const deviceInventory = await this.deviceInventory({ force })
    // 1.9.2：把「后端装了、但没枚举到某张物理卡」算进清单。
    // 设备清单本身不碰物理卡（它只管 spawn 后端），所以在这里把两者合起来算。
    // 目的：Tesla 这类卡在 Vulkan 下压根不存在时，面板要如实说明「系统层看不到」
    // 而不是让用户以为插件漏列了自己的卡。
    // 1.9.3：带上 NVIDIA 驱动模式（TCC/WDDM）与型号不一致证据，
    // 让提示从「看不到」升级成「为什么 + 怎么修」。
    fillMissingDevices(hw && hw.gpus, deviceInventory, {
      nvidiaDriverModels: hw && hw.nvidiaDriverModels,
      nvidiaModelMismatch: hw && hw.nvidiaModelMismatch,
    })
    return {
      hardware: hw,
      deviceInventory,
      plan,
      summary: describePlan(plan),
      modsDir: this.modsDir(),
      cached: cached || (!force && this._hwAt > 0),
      probedAt: this._hwAt,
    }
  }

  _selectionKey(pref = this.pref, llamaExe = this.llamaExe) {
    return JSON.stringify([pref, this.root, this.runtimeRoot, this.flmExe, llamaExe])
  }

  /** 只准备候选；不下载、不启动、不修改已激活的偏好或后端。 */
  async prepare(id = this.pref, { llamaExe = this.llamaExe, root = undefined, flmExe = undefined } = {}) {
    const pref = id || 'auto'
    const resolvedRoot = root ? runtimesDir(root) : this.runtimeRoot
    const resolvedFlmExe = flmExe !== undefined ? flmExe : this.flmExe
    const key = this._selectionKey(pref, llamaExe)
    // 第七轮 R7-CTL-02：复用 hardware() 的单飞/最近探测结果并传 cacheDir；
    // 但 prepare 保持无状态：不直接提交 this.hw/plan，等 activate 成功后再同步。
    let hw = this.hw
    if (!hw) {
      if (!this._hwInflight) {
        this._hwInflight = this._detectHardwareNow({ commit: false })
          .finally(() => { this._hwInflight = null })
      }
      hw = await this._hwInflight
    }
    const plan = this.plan || planBackends(hw)
    const result = await pickBackend(plan, {
      root: resolvedRoot,
      pref,
      flmExe: resolvedFlmExe,
      llamaExe,
      allowDownload: false,
      inject: this.inject,
      log: this.log,
      // 1.9.44 修 D-1：把设备绑定透传给探测，让「检查通过」与「能启动」一致。
      envForBackend: typeof this.deviceBindingFor === 'function' ? this.deviceBindingFor : undefined,
    })
    // 保留准备时的上下文；调用方先保存配置，成功后再同步提交这一结果。
    this._prepared.set(result, { pref, llamaExe, key, hw, plan })
    return result
  }

  /** 同步提交 prepare 的结果，方便调用方把持久化与运行态更新组成事务。 */
  activate(result) {
    const context = this._prepared.get(result)
    if (!context) throw new Error('后端结果不是由当前服务 prepare 生成的，拒绝激活')
    this.pref = context.pref
    this.llamaExe = context.llamaExe
    this.chosen = result.chosen
    this.exe = result.exe
    this.skipped = result.skipped
    this.devices = result.devices
    this.hw = context.hw
    this.plan = context.plan
    this._resolvedKey = context.key
    this.resolvedAt = Date.now()
    return result
  }

  /** 兼容旧调用：只探测已安装后端，缓存严格绑定偏好与路径。 */
  async resolve(force) {
    const key = this._selectionKey()
    if (!force && this.chosen && this._resolvedKey === key && Date.now() - this.resolvedAt < 60000) {
      return { chosen: this.chosen, exe: this.exe, skipped: this.skipped, devices: this.devices }
    }
    // 显式刷新（面板「重新探测」/ POST resolve）：连硬件缓存一起作废，真正重跑一次探测
    if (force) this.invalidateHardware()
    const result = await this.prepare(this.pref)
    if (key !== this._selectionKey()) throw new Error('后端配置在探测期间已改变，请重试')
    return this.activate(result)
  }

  /**
   * FLM 实际读的模型目录。
 * FLM 1.0.x 的约定是 `<FLM_MODEL_PATH>/models/<HF 仓库名>/<模型文件>`，
 * 默认根是 C:\Users\<user>\.flm；插件把模型放在 <数据根>/Mods/FLM（按格式分目录），
   * 由 flmHome() 建目录联接接上。
   */
  flmDir() {
    const env = process.env.FLM_MODEL_PATH
    if (env) {
      const models = path.join(env, 'models')
      try { if (fs.existsSync(models)) return models } catch { /* ignore */ }
      return env
    }
    // 1.9.79：按模型格式分目录（Mods/FLM）
    return flmModelsDir(this.root)
  }

  /** FLM 自己的默认根（C:\Users\<user>\.flm） */
  flmHomeDir() {
    return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.flm')
  }

  /**
 * 给 FLM 准备「模型根」：<数据根>/flm-home/models → <数据根>/Mods/FLM 的目录联接。
   * 这样 FLM 能直接看到数据根里的模型，既不搬数据、也不动用户主目录。
   * 失败时返回 ''（调用方退回 FLM 默认目录）。
   */
  flmHome() {
    if (this._flmHome !== undefined && this._flmHomeRoot === this.root) return this._flmHome
    this._flmHomeRoot = this.root
    const target = flmModelsDir(this.root)
    const home = flmLinkHomeDir(this.root)
    const link = path.join(home, 'models')
    try {
      // 审计 R-13：写/删目录前确认都在数据根内
      assertInsideDir(this.root, target, 'FLM 模型目录')
      assertInsideDir(this.root, home, 'FLM 模型根')
      fs.mkdirSync(home, { recursive: true })
      fs.mkdirSync(target, { recursive: true })
      let linked = false
      try {
        const st = fs.lstatSync(link)
        if (st.isSymbolicLink()) linked = true
        else if (st.isDirectory()) {
          // 空目录可以先删掉再建联接；非空说明用户有自己的布局，不去动它
          try { fs.rmdirSync(link); fs.symlinkSync(target, link, 'junction'); linked = true } catch { linked = false }
        }
      } catch {
        fs.symlinkSync(target, link, 'junction')
        linked = true
      }
      this._flmHome = linked ? home : ''
    } catch (e) {
      if (this.log) this.log('FLM 模型目录联接失败：' + ((e && e.message) || e))
      this._flmHome = ''
    }
    return this._flmHome
  }

  /** 给 flm 子进程的环境变量：让 list / serve 看到同一份模型 */
  flmSpawnEnv() {
    const home = this.flmHome()
    return home ? { FLM_MODEL_PATH: home } : {}
  }

  /** FLM 进程在不在（改目录联接前必须停掉） */
  flmRunning() {
    return new Promise((resolve) => {
      let settled = false
      const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v) } }
      const child = spawn('tasklist', ['/FI', 'IMAGENAME eq flm.exe', '/NH'], { windowsHide: true })
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } done(false) }, 5000)
      timer.unref?.()
      let out = ''
      child.stdout.on('data', (c) => { out += c })
      child.on('error', () => done(false))
      child.on('close', () => done(/flm\.exe/i.test(out)))
    })
  }

  /**
   * 让用户的 FLM（CLI / 其它软件）也能找到数据根里的模型：
 * 在 C:\Users\<user>\.flm\models 建一个指向 <数据根>/Mods/FLM 的目录联接。
   *
   * 安全约束（本机有过 .dsh 被递归删除的事故）：
   *   - 绝不递归删除任何用户目录；
   *   - 已有真实模型目录时先 robocopy 拷到数据根，再把旧目录改名成 `.bak-<时间戳>` 留着；
   *   - 两边都有内容就拒绝，交给人处理。
   */
  async linkFlmHome(onProgress) {
    if (process.env.FLM_MODEL_PATH) {
      return { ok: true, external: true, note: '已由环境变量 FLM_MODEL_PATH 指定：' + process.env.FLM_MODEL_PATH }
    }
    if (await this.flmRunning()) {
      throw new Error('FLM 正在运行，先停掉它（或重启 DSH）再改模型目录')
    }
    const target = flmModelsDir(this.root)
    // 审计 R-13/PA-07：本函数会 robocopy + rename 用户目录，写入/搬动之前先校验边界
    assertInsideDir(this.root, target, 'FLM 模型目录')
    assertInsideDir(this.root, flmLinkHomeDir(this.root), 'FLM 模型根')
    const home = assertSafeUserHome(this.flmHomeDir())
    const link = path.join(home, 'models')
    fs.mkdirSync(target, { recursive: true })

    const samePath = (a, b) => {
      try { return path.resolve(fs.realpathSync(a)) === path.resolve(fs.realpathSync(b)) } catch { return false }
    }
    let backup = ''
    let copied = false
    try {
      const st = fs.lstatSync(link)
      if (st.isSymbolicLink()) {
        if (samePath(link, target)) return { ok: true, already: true, link, target }
        try { fs.unlinkSync(link) } catch { throw new Error('已有别的模型联接，先手动处理：' + link) }
      } else if (st.isDirectory()) {
        const linkEmpty = fs.readdirSync(link).length === 0
        const targetEmpty = fs.readdirSync(target).length === 0
        if (!linkEmpty && !targetEmpty) {
          throw new Error(`两个目录都有模型，不敢自动合并：${link} / ${target}`)
        }
        if (!linkEmpty) {
          // 拷到数据根（robocopy /E，退出码 < 8 都算成功）
          await new Promise((resolve, reject) => {
            execFile('robocopy', [link, target, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:2', '/W:1'],
              { windowsHide: true, timeout: 1800000 }, (err) => {
                const code = err ? err.code : 0
                if (err && (typeof code !== 'number' || code >= 8 || err.killed || err.signal)) {
                  return reject(new Error('robocopy 失败 code=' + code))
                }
                resolve()
              })
          })
          copied = true
          if (onProgress) onProgress('copied')
        }
        // 旧目录改名保留（不删除），腾出位置建联接
        backup = link + '.bak-' + Date.now()
        fs.renameSync(link, backup)
      } else {
        fs.unlinkSync(link)   // 普通文件（不该出现），删掉这一个文件即可
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') { /* 不存在，正常 */ }
      else if (e && e.message) throw e
    }
    fs.mkdirSync(home, { recursive: true })
    try {
      fs.symlinkSync(target, link, 'junction')
    } catch (e) {
      // 建联接失败：把备份改回去，别把用户数据卡在中间状态
      if (backup) { try { fs.renameSync(backup, link) } catch { /* ignore */ } }
      throw new Error('建立目录联接失败，已回滚：' + ((e && e.message) || e))
    }
    if (onProgress) onProgress('done')
    return { ok: true, link, target, backup, copied }
  }

  /** 兼容旧 API 名：面板的 /flm/migrate 仍可用 */
  async migrateFlmDir(onProgress) {
    return this.linkFlmHome(onProgress)
  }

  /** llama.cpp 三个包共用的模型目录 */
  llamaModsDir() {
    // 1.9.79：按模型格式分目录 —— llama.cpp 的 GGUF 统一放 Mods/GGUF
    this.modsDir() // 保持旧副作用：确保 Mods 与格式子目录已建好
    return ggufDir(this.root)
  }

  /** 某个后端该去哪个目录导入模型：FLM 与 llama 分开，互不混放 */
  modelsDirOf(id) {
    if (id === 'flm') return this.flmDir()
    return this.llamaModsDir()
  }

  /**
   * 打开某个后端的模型目录（资源管理器）。
   * 目录不存在就先建出来，免得 explorer 报错。
   */
  openModelsDir(id) {
    const dir = this.modelsDirOf(id)
    try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 建不了就让 explorer 自己报 */ }
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: false })
      child.on('error', () => {})
      child.unref()
    }
    return dir
  }

  /**
   * FLM 的模型目录（`<flmDir>/<repo>/`，可能多一层），按 tag / 目录名匹配。
   * 只用于「移到回收站」，匹配不到就拒绝，不猜、不删。
   */
  locateFlmModelDir(tag) {
    const want = String(tag || '').trim()
    if (!want) return ''
    const dirs = []
    const dir = this.flmDir()
    const pushIfModel = (d) => {
      try {
        const names = fs.readdirSync(d)
        if (names.some((n) => /^(model\.q4nx|configuration\.json|config\.json)$/i.test(n))) dirs.push(d)
      } catch { /* ignore */ }
    }
    let top = []
    try { top = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()) } catch { /* ignore */ }
    for (const e of top) {
      const full = path.join(dir, e.name)
      pushIfModel(full)
      try {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (sub.isDirectory()) pushIfModel(path.join(full, sub.name))
        }
      } catch { /* ignore */ }
    }
    const norm = (s) => s.toLowerCase().replace(/[-_:\s]/g, '')
    const catalog = readFlmCatalog(this.flmExe || '')
    const hit = catalog.find((c) => norm(c.id) === norm(want))
    const candidates = [hit && hit.dirName, want, want.replace(/:/g, '-')].filter(Boolean).map((s) => String(s).toLowerCase())
    return dirs.find((d) => candidates.includes(path.basename(d).toLowerCase())) || ''
  }

  /**
   * 删掉某个后端下面的一个模型 —— **移到回收站**，不真删（契约 §0.5）。
   *   - llama.cpp：`<dataRoot>/trash/<ts>/<file>`
   *   - FLM：找到模型目录后整体移到回收站；找不到就拒绝（不执行 flm remove）
   * @returns {Promise<{ok:boolean, movedTo:string, removed:string}>}
   */
  async deleteModel(backendId, name) {
    const target = String(name || '').trim()
    if (!target) throw new Error('缺模型名')

    if (backendId === 'flm') {
      const dir = this.locateFlmModelDir(target)
      if (!dir) {
        throw new Error(`没找到 FLM 模型目录「${target}」；为避免误删，插件不会调用 flm remove。可在文件资源管理器里手动处理。`)
      }
      // 审计 R-13：FLM 分支的目录来自配置推导，移动前再确认在数据根内
      assertInsideDir(this.root, dir, 'FLM 模型目录')
      const movedTo = moveToTrash(this.root, dir)
      this.chosen = null
      this.resolvedAt = 0
      return { ok: true, movedTo, removed: target }
    }

    // llama.cpp：只允许处理 mods 目录内的文件
    const mods = this.modsDir()
    const models = this.listModels()
    const hit = findModel(models, target)
    if (!hit) throw new Error('mods 里没有这个模型：' + target)

    const resolved = assertInsideDir(mods, hit.path, '模型文件')
    // 第三轮 storage R3-S01：文件夹布局下「一个文件夹 = 一个模型」，分片 / mmproj / 同目录
    // 其它量化都是这个模型的一部分。旧实现只移走被选中的主文件，剩下分片会被 scanMods
    // 当成一个新的、缺片的「主模型」继续列出，用户甚至还能把它加进槽位后启动失败。
    if (hit.folder) {
      const folder = assertInsideDir(mods, path.dirname(resolved), '模型目录')
      const movedTo = moveToTrash(this.root, folder)
      this.chosen = null
      this.resolvedAt = 0
      return { ok: true, movedTo, removed: hit.file }
    }
    // 散装文件：主模型与其配对 mmproj 一起移入回收站，避免留下孤儿投影。
    const movedTo = moveToTrash(this.root, resolved)
    if (hit.mmproj && String(hit.mmproj).trim()) {
      try {
        const mm = assertInsideDir(mods, hit.mmproj, '投影文件')
        if (fs.existsSync(mm)) moveToTrash(this.root, mm)
      } catch { /* mmproj 不在 mods 内/已不存在则忽略，主模型已安全入回收站 */ }
    }
    this.chosen = null
    this.resolvedAt = 0
    return { ok: true, movedTo, removed: hit.file }
  }

  backendStates(opts = {}) {
    const list = []
    list.push({
      id: 'flm',
      label: 'FastFlowLM',
      note: '默认框架 · AMD NPU 原生',
      kind: 'builtin',
      installed: !!(this.flmExe && fs.existsSync(this.flmExe)),
      exe: this.flmExe || '',
      sizeMB: 0,
      // 1.9.0：FLM 也能「安装即最新版」了（装到 <dataRoot>/frameworks/flm-<ver>），
      // 以前这里是 false，面板只能让用户自己下载再点「自动查找 flm.exe」。
      canDownload: true,
      modelsDir: this.flmDir(),
      models: [],
      downloading: this.download && this.download.runtime === 'flm' && this.download.state === 'running',
      progress: this.download && this.download.runtime === 'flm' ? this.download : null,
    })
    const ggufs = Array.isArray(opts && opts.models) ? opts.models : this.listModels()
    for (const [id, r] of Object.entries(RUNTIMES)) {
      const exe = installed(this.runtimeRoot, id)
      list.push({
        id,
        label: r.label,
        note: r.note || '',
        kind: 'addon',
        installed: !!exe,
        /**
         * 1.9.79：面板「推理运行时」卡片要显示**当前装的是哪个构建**（用户反馈
         * 「推理运行时缺少显示」—— 只显示「已安装 + 体积」，看不出是新版还是旧版）。
         * 版本来自固定目录里的 `.version`（迁移时写入、安装时更新）。
         */
        version: exe ? (readRuntimeVersion(path.dirname(exe)) || '') : '',
        exe: exe || '',
        sizeMB: r.sizeMB,
        sizeNote: r.sizeNote || '',
        canDownload: true,
        modelsDir: this.llamaModsDir(),
        models: ggufs.map((m) => ({
          id: m.path,
          name: m.file,
          meta: [m.sizeMB + ' MB', m.quant, m.params].filter(Boolean).join(' · '),
          kind: 'gguf',
        })),
        downloading: this.download && this.download.runtime === id && this.download.state === 'running',
        progress: this.download && this.download.runtime === id ? this.download : null,
      })
    }
    return list
  }

  /**
   * 安装指定附加包（面板上的「安装运行时 / 重新安装最新版」按钮）。
   *
   * 语义（1.9.0 起，用户明确要求「装的时候就装最新的」）：**先装官方 Release 的最新版**；
   * 离线 / Release 没给 sha256 时回退到插件内置锁定版本，并把回退原因带回去给面板显示。
   * FLM 也走这条路（id `flm`），以前面板只能「自动查找 flm.exe」。
   *
   * extra.allowMissingSha 仅用于回退分支里历史上无哈希的 cuda/rocm 包。
   * @returns {Promise<{id:string, exe:string, version:string, source:'latest'|'pinned'|'existing',
   *   fallbackReason?:string, notes:string[], latest?:object}>}
   */
  async downloadRuntime(id, onProgress, extra = {}) {
    if (!INSTALLABLE.includes(id)) throw new Error('没有这个附加包：' + id)
    // 解压目标必须落在数据根内（runtimeRoot 只是它的子目录）
    assertInsideDir(this.root, this.runtimeRoot, 'runtime 根目录')
    assertInsideDir(this.root, frameworksDir(this.root), 'FLM 安装根目录')
    /**
     * 第四轮 R4-UPDATE-04：同一运行时已有安装在跑时，第二个请求立即拒绝（409 语义），
     * 不能两边同时下载/解压/删包——那会把同一个固定目录和 zip/解压暂存目录互相破坏。
     * 底层 installLlamaUpdate/installFlmUpdate/ensureRuntime 还有跨入口（框架更新）的锁。
     */
    if (!this._runtimeInstalls) this._runtimeInstalls = new Set()
    if (this._runtimeInstalls.has(id)) {
      const busy = new Error(id + ' 已有安装/下载正在进行，请等当前任务结束后再试')
      busy.status = 409
      busy.code = 'INSTALL_IN_PROGRESS'
      throw busy
    }
    this._runtimeInstalls.add(id)
    this.download = { runtime: id, state: 'running', got: 0, total: 0 }
    try {
      const out = await installLatest(id, {
        dataRoot: this.root,
        mirror: String((extra && extra.mirror) || ''),
        currentExe: id === 'flm' ? this.flmExe : '',
        allowLoopbackForTest: this.allowLoopbackForTest,
        allowMissingSha: extra && extra.allowMissingSha === true,
        log: this.log,
        onProgress: (got, total) => {
          this.download = { runtime: id, state: 'running', got, total }
          if (onProgress) onProgress(got, total)
        },
      })
      this.download = { runtime: id, state: 'done', got: 0, total: 0 }
      this.chosen = null
      this.resolvedAt = 0
      return out
    } catch (e) {
      this.download = { runtime: id, state: 'error', error: String(e && e.message || e) }
      throw e
    } finally {
      this._runtimeInstalls.delete(id)
    }
  }

  /** 删掉某个附加包（腾磁盘）。1.9.0 起会清掉该后端的**所有**已安装构建目录。 */
  async removeAddon(id) {
    if (!Object.hasOwn(RUNTIMES, id)) throw new Error('没有这个附加包：' + id)
    // 审计 R-13/PA-07：递归删除前确认运行时根目录在数据根内，且 id 是受控清单里的
    assertInsideDir(this.root, this.runtimeRoot, 'runtime 根目录')
    const removed = await removeRuntime(id, { root: this.runtimeRoot, dataRoot: this.root })
    this.chosen = null
    this.resolvedAt = 0
    return { ok: true, removed: Array.isArray(removed) ? removed : [] }
  }

  /** 某个附加包的下载地址（面板可以显示或复制） */
  urlOf(id) {
    return urlOf(id)
  }

  /** 改手动偏好（面板用）：立即作废已选结果 */
  setPref(pref) {
    this.pref = pref || 'auto'
    this._resolvedKey = ''
    this.chosen = null
    this.exe = null
    this.skipped = []
    this.devices = []
    this.resolvedAt = 0
  }

  /** 后端对应的 slot 定义（llama.cpp 用用户选的 gguf；FLM 保持原样由调用方决定） */
  /**
   * 1.9.17：支持**同时挂多个模型**（用户要「多模型同时推理」，供记忆插件/翻译/识图等
   * 不同用途各选一个模型，全部走同一个 API，按 model 名分流）。
   *
   * 旧实现的 `id` 恒为 `'main'`，含义是「一个后端只有一个模型」——两个槽位会互相顶掉，
   * 所以多模型根本不可能成立。现在：
   *   - 不传 opts.slotId → 保持旧行为（`main`），单模型场景完全不受影响；
   *   - 传 opts.slotId → 生成 `<slotId>-<backend>` 的稳定 id，可并存多个。
   *
   * 稳定 id 很重要：supervisor 的 `_pickSlot` 靠槽位里的 name/alias 匹配请求，
   * 而槽位 id 是配置里唯一的主键；每次启动都变的话会把旧槽位残留成孤儿。
   */
  slotFor(backendId, modelPath, opts = {}) {
    if (!backendId) return null
    if (backendId.startsWith('llamacpp')) {
      if (typeof modelPath !== 'string') throw new TypeError('modelPath 必须是模型文件路径字符串（请使用 find 结果的 path 字段）')
      if (!modelPath.trim()) return null
      const base = path.basename(modelPath).replace(/\.gguf$/i, '')
      /**
       * 槽位 id 生成。
       *
       * 1.9.20 修：调用方（`index.js` 的 `addSlot`）传进来的 slotId 已经带了
       * `-<backend>` 后缀（`chat-llamacpp-vulkan`），这里再拼一次就变成
       * `chat-llamacpp-vulkan-llamacpp-vulkan`——槽位在 supervisor 里对不上，
       * warm 直接 404，用户看到「加了模型但用不了」。
       *
       * 现在检测后缀：已经以 `-<backend>` 结尾就原样用，不再重复拼。
       */
      let id
      if (!opts.slotId) {
        id = 'main'
      } else {
        const wanted = String(opts.slotId)
        id = wanted.endsWith(`-${backendId}`) ? wanted : `${wanted}-${backendId}`
      }
      // 对外暴露的模型名：自定义的 alias 优先，否则用文件名主干。
      // 这是多模型分流的**唯一依据**——客户端 POST /v1/chat/completions 时
      // 的 model 字段就是它，所以必须稳定、可读、不重复。
      const alias = typeof opts.alias === 'string' && opts.alias.trim() ? opts.alias.trim() : base
      return {
        id,
        backend: backendId,
        model: modelPath,
        name: alias,
        // 1.9.17：alias 进 modelIdsOf 的匹配集合，让 `"model": "翻译模型"` 能路由到这个槽位
        alias,
        contextWindow: opts.contextWindow || 8192,
        /** 1.9.127：新槽位默认空闲 CD 跟 SLOT_DEFAULTS 同源（300s = 5 分钟），不再写死 180 秒 */
        idleSec: opts.idleSec == null ? SLOT_DEFAULTS.idleSec : opts.idleSec,
        // 新槽位必须是启用、且参与 provider 的；否则会继承上一个槽位的 enabled:false
        enabled: true,
        llm: true,
        /**
         * 1.9.44 修 D-2：按模型文件名推断是不是 embedding 模型。
         *
         * 原来这里写死 `embed: false`，于是即便用户拖进来的是
         * WeMM-Embedding-2B，槽位也永远 `embed:false` → 不传 `--embeddings`
         * → `/v1/embeddings` 恒 501（实测确认）。
         *
         * 只在调用方**没显式指定**时才推断，显式值永远优先。
         * 推断依据是业界通行的命名（config.mjs:546 已有同样的 `/embed/i` 判据，
         * 那里用来警告「embedding 模型不该当 LLM 槽位」，这里用来正着设标志）。
         */
        embed: opts.embed === true ? true
          : (opts.embed === false ? false : /embed/i.test(path.basename(String(modelPath || '')))),
        alsoServes: [],
        think: opts.think !== false,
        // 用途标记：memory(记忆检索) / translate / vision / stt / chat
        role: typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : 'chat',
        reusePort: 0,
        /**
         * 1.9.39：多模态投影文件（mmproj）。
         *
         * 优先用调用方显式给的，否则按主模型路径推断同目录的
         * `mmproj-*.gguf`。不传的后果很严重：
         *   对端 vision 槽位（LFM3-Omni-2B）调用永远 500
         *   `model name=vision failed to load`，
         * 而 mmproj 文件（906 MB）就躺在同一个目录里，完好无损。
         *
         * 全代码库此前只有两处提到 mmproj，且都是「扫描时跳过」——
         * 也就是说插件知道它存在、知道它不是主模型，但从没传给 llama-server。
         */
        mmproj: typeof opts.mmproj === 'string' && opts.mmproj.trim()
          ? opts.mmproj.trim()
          : findSiblingMmproj(modelPath),
        /** 2026-12-23：同目录附带的 MTP 草稿默认挂载（normalizeSlot 还会再兜底推断）。 */
        mtp: typeof opts.mtp === 'string' && opts.mtp.trim()
          ? opts.mtp.trim()
          : findSiblingMtp(modelPath),
        args: buildSlotArgs(opts, modelPath),
      }
    }
    return null
  }

  /**
   * 从镜像下载一个模型到 mods/。
   * 安全约束（审计 R-05/PA-05）：
   *   - url 与重定向后的最终地址都过 assertSafeRemoteUrl（https + 拒绝内网/回环）；
   *   - 目标路径过 safeModelDest（拒绝 `..`、绝对路径、盘符、UNC）；
   *   - 支持 req.sha256 校验；content-length / 实际字节数超过 64 GB 拒绝；下载前还会检查磁盘余量；
   *   - 任何失败都清掉 `.part`。
   * @param {{repo?:string, file?:string, url?:string, sha256?:string}} req
   */
  /**
   * 第六轮 R6-UPD-07：同一 BackendService 实例同时只允许一个模型下载。
   * 旧实现各自建 _dlAbort，后发下载覆盖前一个 controller，cancelDownload 只中止后者，
   * 前一个下载仍在后台写文件并最终报 done。并发请求直接拒绝（分片批量递归带 batchCtl 不受影响）。
   */
  async downloadModel(req, onProgress, batchCtl = null) {
    if (batchCtl) return this._downloadModelImpl(req, onProgress, batchCtl)
    if (this._dlActive) {
      const err = new Error('已有模型下载正在进行，请等待完成或先暂停/取消当前下载')
      err.code = 'DOWNLOAD_IN_PROGRESS'
      throw err
    }
    this._dlActive = true
    try { return await this._downloadModelImpl(req, onProgress, null) }
    finally { this._dlActive = false }
  }

  async _downloadModelImpl(req, onProgress, batchCtl = null) {
    const loop = this.allowLoopbackForTest === true
    /**
     * 1.9.86：**分片模型一次下全**。
     *
     * 用户截图：35B 模型被拆成 `-00001-of-00002` / `-00002-of-00002`，
     * 面板一个文件一个下载按钮，点一个只拿到半模型，llama.cpp 加载时找不到另一半。
     * 这里接受 `files: string[]`，顺序下载（进度显示当前文件），全部成功才返回。
     */
    if (Array.isArray(req && req.files) && req.files.length) {
      const list = req.files.map((f) => String(f || '').trim()).filter(Boolean)
      if (!list.length) throw new Error('files 里没有有效文件名')
      if (list.length > 32) throw new Error('一次最多下载 32 个文件')
      /**
       * 1.9.95：整批共用一个取消信号；取消/暂停后立刻停止下一片。
       * 递归调用里不能重新建 controller（否则取消只对当前片生效）。
       */
      let ctl = batchCtl
      if (!ctl) {
        if (!this._dlAbort || this._dlAbort.signal.aborted) {
          this._dlAbort = new AbortController()
          this._dlPause = false
        }
        ctl = this._dlAbort
      }
      const batchSig = ctl.signal
      const batchHasStrata = list.some((p) => formatOfModelFile(p) === 'Strata') || String((req && req.forceFormat) || '') === 'Strata' || /strata/i.test(String((req && req.repo) || ''))
      const batchHasOnnx = !batchHasStrata && (list.some((p) => formatOfModelFile(p) === 'ONNX') || String((req && req.forceFormat) || '') === 'ONNX')
      const batchForceFormat = batchHasStrata ? 'Strata' : (batchHasOnnx ? 'ONNX' : String((req && req.forceFormat) || ''))
      const results = []
      try {
        for (let i = 0; i < list.length; i += 1) {
          if (batchSig.aborted) break
          // 1.9.87：进度里带上「第几个 / 共几个」，面板重进后也能显示
          this.download = { ...(this.download || {}), index: i, files: list, filePath: list[i], repo: String((req && req.repo) || ''), url: String((req && req.url) || ''), state: 'running' }
          // 第三轮 runtime：把同一个 batchCtl 透传给每片；旧实现每片成功会把 this._dlAbort 置空，
          // 下一片自建新 controller，取消/暂停只作用于新 controller，批量外层永远看不到中止。
          results.push(await this.downloadModel({
            ...req,
            files: undefined,
            file: list[i],
            url: undefined,
            ...(batchForceFormat ? { forceFormat: batchForceFormat } : {}),
          }, onProgress, ctl))
        }
      } catch (e) {
        if (this._dlAbort === ctl) this._dlAbort = null
        throw e
      }
      /**
       * 第三轮 runtime：批量暂停/取消时若恰好有一片下载完成，旧实现 `results.length>0` 就当成
       * 整批成功返回（只下完第一片也报 done），剩余文件静默缺失。现在只要整批控制器已中止，
       * 就按暂停/取消收尾并保留已完成文件与清单供续传。
       */
      if (batchSig.aborted) {
        const paused = this._dlPause === true
        if (this._dlAbort === ctl) this._dlAbort = null
        this.download = { ...(this.download || {}), files: list, repo: String((req && req.repo) || ''), state: paused ? 'paused' : 'cancelled', at: Date.now(), speed: 0 }
        if (paused) this._savePausedDownload(this.download)
        else this._clearPausedDownload()
        throw new Error(paused
          ? '下载已暂停（已完成 ' + results.length + '/' + list.length + ' 个文件，已保留可继续）'
          : '下载已取消（已清除未完成文件；已完成 ' + results.length + ' 个文件保留）')
      }
      if (this._dlAbort === ctl) this._dlAbort = null
      this._clearPausedDownload()
      return {
        ok: true,
        file: results[0].file,
        files: results,
        skipped: results.every((r) => r.skipped),
      }
    }
    let url = ''
    let name = req && req.file

    if (req && req.url) {
      const norm = normalizeSource(req.url)
      if (isDirectHuggingFace(norm.url)) throw new Error('不允许直连 huggingface.co，请用镜像地址')
      url = norm.url
      if (!name) {
        const last = String(url).split('?')[0].split('#')[0].split('/').pop() || ''
        try { name = decodeURIComponent(last) } catch { name = last }
      }
    } else if (req && req.repo && req.file) {
      const cands = mirrorUrls(req.repo, req.file, req && req.revision ? { revision: req.revision } : undefined)
      const wantMirror = String((req && req.mirror) || '').trim().toLowerCase()
      const picked = wantMirror ? (cands.find((m) => m.id === wantMirror) || cands[0]) : cands[0]
      url = picked.url
    } else {
      throw new Error('需要 repo + file，或者一个镜像 url')
    }

    // 出网闸门：只允许 https 公网地址（测试可显式放行回环）
    const safeUrl = assertSafeRemoteUrl(url, { allowLoopbackForTest: loop })
    const wantSha = normalizeSha256(req && req.sha256)

    /**
     * 1.9.91：**每次下载用 repo 末段建一个模型文件夹**（用户要求）。
     *
     * 现场：Mods/GGUF 根下散落 xxx.gguf、xxx.gguf.part，多个模型混在一起，
     * 分片文件也没归属。现在固定：
     *   repo = OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF
     *   → 目录 Mods/GGUF/Qwen4-35B-A3B-Uncensored-GGUF/
     *   → 文件扁平放进去（分片必须同目录，llama.cpp 才会自动合并）
     * 不同 repo 天然隔离；同一个 repo 的多文件（主模型/mtp/mmproj/分片）落在同一个模型文件夹。
     */
    const repoLeaf = req && req.repo ? String(req.repo).split('/').filter(Boolean).pop() : ''
    const fmtOfName = formatOfModelFile(name)
    const isStrataRepo = String((req && req.forceFormat) || '') === 'Strata' || fmtOfName === 'Strata' || /strata/i.test(repoLeaf)
    const isOnnxRepo = !isStrataRepo && (String((req && req.forceFormat) || '') === 'ONNX' || fmtOfName === 'ONNX')
    const subdir = (req && req.subdir) || repoLeaf
    // 分片文件或 Strata 权重在 repo 里可能有子目录，需扁平到模型根目录；
    // Strata 分词器配套文件统一落到 <模型目录>/tokenizer/<文件名>；ONNX 保留相对子目录结构以匹配 external_data_file。
    const isStrataTok = isStrataRepo && isStrataTokenizerPath(name)
    const destName = (isStrataTok && repoLeaf && !(req && req.subdir))
      ? ('tokenizer/' + path.basename(String(name || '')))
      : (((fmtOfName === 'GGUF' || isStrataRepo) && repoLeaf && !(req && req.subdir)) ? path.basename(String(name || '')) : name)
    const dest = safeModelDestByFormat(this.modsDir(), destName, { subdir, forceFormat: isStrataRepo ? 'Strata' : (isOnnxRepo ? 'ONNX' : '') })
    const displayName = path.basename(dest)
    if (fs.existsSync(dest)) return { ok: true, file: dest, skipped: true }

    const tmp = dest + '.part'
    /**
     * 1.9.95：取消 / 暂停。
     *
     * 批量下载（files 数组）共用同一个 AbortController：递归调用时不能重置，
     * 否则取消只对当前那一片生效。任务结束后置空，下一次下载重新创建。
     */
    let dlSignal
    if (batchCtl) {
      // 批量中的单片：共享批量 controller；这片结束时不能把它置空（否则下一片取消失效）。
      dlSignal = batchCtl.signal
    } else {
      if (!this._dlAbort || this._dlAbort.signal.aborted) {
        this._dlAbort = new AbortController()
        this._dlPause = false
      }
      dlSignal = this._dlAbort.signal
    }
    /**
     * 暂停后的续传：
     *   - 单线程顺序下载：.part 字节数就是续传起点；
     *   - 多线程分段下载：.part 预分配/稀疏写入后 size 可能已经等于 total（但中间有洞），
     *     续传起点必须由 `.part.meta` 的已完成区间决定，不能拿文件大小当 Range 起点
     *     （第三轮 runtime：暂停时 chunk 1 已完成、size==total，续传拿 bytes=total- 去请求 → 416）。
     */
    const metaPathEarly = tmp + '.meta'
    let metaExists = false
    try { metaExists = fs.existsSync(metaPathEarly) } catch { metaExists = false }
    if (metaExists && !fs.existsSync(tmp)) {
      try { fs.unlinkSync(metaPathEarly) } catch { /* ignore */ }
      metaExists = false
    }
    let resumeOffset = 0
    try { if (!metaExists && fs.existsSync(tmp)) resumeOffset = fs.statSync(tmp).size } catch { resumeOffset = 0 }
    const fail = (e) => {
      this.download = { ...(this.download || {}), file: displayName, state: 'error', error: String((e && e.message) || e), at: Date.now() }
      return e instanceof Error ? e : new Error(String(e))
    }
    /** 1.9.92：下载速度采样（1 秒窗口），面板显示 MB/s */
    this._dlSpeed = { at: Date.now(), got: 0, speed: 0 }
    this._dlLastTmp = tmp
    const reqRepo = String((req && req.repo) || (this.download && this.download.repo) || '')
    const reqFilePath = String((req && req.file) || (this.download && this.download.filePath) || '')
    const maxSpeedMBps = Number(req && req.maxSpeedMBps) > 0 ? Math.min(10000, Number(req.maxSpeedMBps)) : 0
    const dlRetries = req && req.retries != null ? Math.max(0, Math.min(10, Math.floor(Number(req.retries) || 0))) : 2
    const keepPartialOnError = !(req && req.keepPartialOnError === false)
    const speedLimiter = maxSpeedMBps > 0 ? this._createSpeedLimiter(maxSpeedMBps) : null
    const prevDl = (this.download && !this.download.runtime) ? this.download : {}
    this.download = { ...prevDl, file: displayName, filePath: reqFilePath, repo: reqRepo, got: resumeOffset, total: 0, state: 'running', at: Date.now(), speed: 0, ...(maxSpeedMBps > 0 ? { maxSpeedMBps } : { maxSpeedMBps: 0 }) }
    let out = null
    let got = resumeOffset
    let total = 0
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const reqHeaders = {}
      if (metaExists) reqHeaders.range = 'bytes=0-0' // 只要探测 total；真正的续传区间由 .meta 决定
      else if (resumeOffset > 0) reqHeaders.range = 'bytes=' + resumeOffset + '-'
      const res = await downloadFetch(this, safeUrl.href, { headers: reqHeaders, signal: dlSignal })
      // 重定向后的最终地址必须再过一次闸门：公网 URL 可以 302 到 127.0.0.1/169.254.169.254
      const finalUrl = String((res && res.url) || '')
      if (finalUrl && finalUrl !== safeUrl.href) {
        try {
          assertSafeRemoteUrl(finalUrl, { allowLoopbackForTest: loop })
        } catch (e) {
          if (res && typeof res.arrayBuffer === 'function') { try { await res.arrayBuffer() } catch { /* ignore */ } }
          throw fail(e)
        }
      }
      /**
       * 第六轮 R6-UPD-01：单线程 .part 恰好已完整（size === total）时，续传请求 bytes=total- 会得到 416。
       * RFC 9110 的 416 带 Content-Range: bytes 星号/total；若 total 恰等于已落盘大小，这就是完整文件，
       * 应直接继续 sha/rename 收尾，不能当失败把完整 .part 删掉。
       */
      let alreadyComplete = false
      if (!res.ok) {
        if (res.status === 416 && resumeOffset > 0) {
          const cr = String(res.headers.get('content-range') || '').trim()
          const rm = /^bytes \*\/(\d+)$/i.exec(cr)
          if (rm && Number(rm[1]) === resumeOffset) {
            alreadyComplete = true
            total = resumeOffset
            got = resumeOffset
            try { await res.body?.cancel?.() } catch { /* ignore */ }
          } else {
            try { await res.body?.cancel?.() } catch { /* ignore */ }
            throw fail(new Error(`下载失败 HTTP ${res.status}`))
          }
        } else {
          try { await res.body?.cancel?.() } catch { /* ignore */ }
          throw fail(new Error(`下载失败 HTTP ${res.status}`))
        }
      }
      if (!alreadyComplete) {
      const contentLen = Number(res.headers.get('content-length') || 0)
      if ((resumeOffset > 0 || metaExists) && res.status !== 206) {
        // 服务器忽略了 Range（回 200 = 全量）：只能从头来，清掉半截文件
        try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        // 同批区间记录也作废：.part 已删，留着旧 meta 会让后续误以为有可复用区间。
        try { fs.unlinkSync(tmp + '.meta') } catch { /* ignore */ }
        metaExists = false
        resumeOffset = 0
        got = 0
      }
      total = contentLen
      if (res.status === 206) {
        const cr = String(res.headers.get('content-range') || '')
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr)
        if (m) {
          const start = Number(m[1]); const end = Number(m[2]); const full = Number(m[3])
          // 第七轮 R7-SVC-05：206 的起始偏移/区间/完整长度都必须与请求一致。
          // 旧实现起点不符时把 resumeOffset 归零却仍写当前响应体，且 total 取 Content-Length，
          // 会把尾部平移错位成“成功”的坏文件；现在任何不符直接取消响应并失败清理。
          if (!Number.isSafeInteger(full) || full <= 0 || start !== resumeOffset || end < start || end >= full) {
            try { await res.body?.cancel?.() } catch { /* ignore */ }
            throw fail(new Error(`分段下载响应范围不符：请求起点 ${resumeOffset}，服务端返回 ${cr}；已中止，不会写入错位文件`))
          }
          if (contentLen > 0 && contentLen !== end - start + 1) {
            try { await res.body?.cancel?.() } catch { /* ignore */ }
            throw fail(new Error(`分段下载长度不符：Content-Range ${cr} 与 Content-Length ${contentLen} 不一致`))
          }
          total = full
        } else if (resumeOffset === 0 && !metaExists) {
          total = contentLen
        } else {
          try { await res.body?.cancel?.() } catch { /* ignore */ }
          throw fail(new Error('分段下载响应缺少有效的 Content-Range，无法安全续传'))
        }
      }
      if (total > MAX_DOWNLOAD_BYTES) {
        throw fail(new Error(`拒绝下载：内容大小约 ${(total / 1073741824).toFixed(1)} GB，超过 64 GB 上限`))
      }
      /**
       * 1.9.87：**磁盘余量检查**（硬上限放宽后，这是真正防写满盘的一道闸）。
       * 35B 的 Q8 单文件 55 GB，磁盘只剩 40 GB 时应该在开始前就拒绝，
       * 而不是下到一半写满磁盘、把系统拖死。拿不到磁盘信息就跳过（不误伤）。
       */
      if (total > 0) {
        try {
          const st = fs.statfsSync(path.dirname(dest))
          const freeBytes = Number(st.bavail) * Number(st.bsize)
          if (freeBytes > 0 && freeBytes < total * 1.05) {
            throw fail(new Error(`磁盘空间不足：需要约 ${(total / 1073741824).toFixed(1)} GB，剩余 ${(freeBytes / 1073741824).toFixed(1)} GB`))
          }
        } catch (e) {
          if (e && /磁盘空间不足/.test(String(e.message))) throw e
          /* statfs 不可用/权限问题：跳过这道检查，继续下载 */
        }
      }
      /**
       * 1.9.93：**多线程分段下载**（用户要求）。
       *
       * 前提：服务器对 Range 返回 206（hf-mirror 的 xet bridge 实测支持并发 206），
       * 且文件 >= 8MB。线程数默认 4，可用 req.threads 覆盖（1 = 强制单连接）。
       * 任一线程失败会 abort 其余线程，统一走 catch 清理 .part。
       */
      /** 1.9.94：显式 threads 优先；否则自动 = CPU 逻辑线程的 50%（1~16），再按服务器并发探测收敛 */
      const autoThreads = this._defaultThreads()
      const wantThreads = (req && req.threads != null && Number(req.threads) > 0)
        ? Math.max(1, Math.min(16, Math.floor(Number(req.threads))))
        : autoThreads
      let rangedDone = false
      /**
       * 审计修复：多线程暂停后的 .part 是「按 Range 位置写」的稀疏进度，文件大小 != 从头
       * 连续的有效字节数。旧代码在本次 probe 降到 1（或 threads 改成 1）时会掉进单线程
       * 的 append 续传，直接按文件大小往后写，把中间未写块当有效数据 → 坏文件。
       * 因此只要存在 .meta（多线程进度），就一定走 _downloadRanged（threads=1 是整段一次
       * 的 Range 全量重下，安全但会丢一点进度）；不存在 meta 才允许单线程顺序续传。
       */
      // metaExists 已在前面根据 .part 是否存在校验并计算续传起点；这里沿用同一判据。
      // 探测服务器当前能同时接受多少并发 Range（每个线程一个 1 字节请求）
      // 审计 R2-11：探测必须受下载取消信号约束；旧实现无 signal/超时，暂停或取消后
      // _probeConcurrency 仍挂起，下载永远停在 running，且取消请求被静默吞掉。
      let probed = 0
      if (wantThreads > 1 && total >= 8 * 1024 * 1024) {
        if (dlSignal.aborted) { try { await res.body?.cancel?.() } catch { /* ignore */ } throw new Error('下载已取消（已清除未完成文件）') }
        probed = await this._probeConcurrency(safeUrl.href, wantThreads, dlSignal)
        if (dlSignal.aborted) { try { await res.body?.cancel?.() } catch { /* ignore */ } throw new Error('下载已取消（已清除未完成文件）') }
      }
      const rangedThreads = (probed > 1) ? probed : (metaExists ? 1 : 0)
      if (rangedThreads > 0) {
        // 这个响应只用来读总大小/Range 校验；真正的内容由下面的 Range worker 拿。
        // 不 cancel 会挂着一个不被消费的 body（旧实现一直在漏）。
        try { await res.body?.cancel?.() } catch { /* ignore */ }
        await this._downloadRanged({
          url: safeUrl.href, total, tmp, threads: rangedThreads, displayName, fail, offset: resumeOffset, signal: dlSignal,
          retries: dlRetries, limiter: speedLimiter,
          onProgress: (n, t) => { if (onProgress) onProgress(n, t) },
        })
        rangedDone = true
        got = total
      }
      if (!rangedDone) {
      // 续传时以追加方式打开（.part 已有 resumeOffset 字节）
      out = fs.createWriteStream(tmp, { flags: resumeOffset > 0 ? 'a' : 'w' })
      /**
       * 第五轮 R5-BACKEND-02：必须挂 error 监听。旧实现裸 createWriteStream 遇到 EISDIR/
       * 磁盘满/权限错误时 error 事件没人接管 → uncaughtException 打死宿主；且 write/end
       * 仍可能继续返回成功，把未写完甚至目录的 .part 重命名成模型、报 done。
       */
      let outError = null
      const outErrorWaiters = new Set()
      out.on('error', (e) => {
        if (!outError) outError = e
        for (const w of [...outErrorWaiters]) { try { w.reject(e) } catch { /* ignore */ } }
        outErrorWaiters.clear()
      })
      const awaitOut = (p) => {
        if (outError) return Promise.reject(outError)
        return new Promise((resolve, reject) => {
          const waiter = { reject }
          outErrorWaiters.add(waiter)
          Promise.resolve(p).then((v) => {
            outErrorWaiters.delete(waiter)
            if (outError) reject(outError); else resolve(v)
          }, (e) => {
            outErrorWaiters.delete(waiter)
            reject(e)
          })
        })
      }
      const reader = res.body.getReader()
      let readerDone = false
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) { readerDone = true; break }
          if (outError) throw outError
          got += value.length
          if (got > MAX_DOWNLOAD_BYTES) {
            throw fail(new Error('拒绝下载：实际写入超过 64 GB 上限'))
          }
          const nowMs = Date.now()
        if (!this._dlSpeed || nowMs - this._dlSpeed.at >= 1000) {
          const prev = this._dlSpeed || { at: nowMs, got: 0 }
          const dt = Math.max(0.001, (nowMs - prev.at) / 1000)
          this._dlSpeed = { at: nowMs, got, speed: Math.max(0, (got - prev.got) / dt) }
        }
        this.download = { ...(this.download || {}), file: displayName, got, total, state: 'running', at: nowMs, speed: this._dlSpeed ? this._dlSpeed.speed : 0 }
        if (onProgress) onProgress(got, total)
        if (!out.write(Buffer.from(value))) {
          await awaitOut(new Promise((r) => out.once('drain', r)))
        }
          if (outError) throw outError
          if (speedLimiter) await speedLimiter.consume(value.length, dlSignal)
        }
      } finally {
        if (!readerDone) {
          try { await reader.cancel() } catch { /* ignore */ }
        }
      }
      await awaitOut(new Promise((resolve, reject) => out.end((err) => err ? reject(err) : resolve())))
      if (outError) throw outError
      out = null
      }
      }
      // 第七轮 R7-SVC-01：单线程/续传下载结束必须写满声明的 total；服务端给短 206 时不得把半截文件当成功。
      if (total > 0 && got !== total) {
        throw fail(new Error(`下载不完整：已写入 ${got}/${total} 字节（服务端返回的 Range 响应短于所需长度）`))
      }
      if (wantSha) {
        const gotSha = await sha256OfFile(tmp)
        if (gotSha !== wantSha) {
          throw fail(new Error(`sha256 校验失败：期望 ${wantSha.slice(0, 12)}…，实际 ${gotSha.slice(0, 12)}…`))
        }
      }
      try { fs.unlinkSync(tmp + '.meta') } catch { /* ignore */ }
      fs.renameSync(tmp, dest)
      if (!batchCtl) this._clearPausedDownload()
    } catch (e) {
      if (out) {
        try { out.destroy() } catch { /* ignore */ }
        if (!out.closed) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 2000)
            if (t && typeof t.unref === 'function') t.unref()
            out.once('close', () => { clearTimeout(t); resolve() })
          })
        }
      }
      /**
       * 1.9.95：取消 / 暂停。
       *   - 暂停：保留 .part（下次从该偏移续传），状态 paused；
       *   - 取消：删除 .part（用户要求「取消时一并清除已下载的部分」），状态 cancelled。
       */
      const aborted = !!(dlSignal && dlSignal.aborted)
      if (aborted) {
        const paused = this._dlPause === true
        if (!paused) {
          try { fs.unlinkSync(tmp) } catch { /* ignore */ }
          // 取消要连区间记录一起清掉，否则下次续传会以为有半截文件
          try { fs.unlinkSync(tmp + '.meta') } catch { /* ignore */ }
        }
        if (!batchCtl && this._dlAbort) this._dlAbort = null
        this.download = { ...(this.download || {}), state: paused ? 'paused' : 'cancelled', at: Date.now(), speed: 0 }
        if (paused) this._savePausedDownload(this.download)
        else this._clearPausedDownload()
        throw new Error(paused ? '下载已暂停（已保留部分，可继续）' : '下载已取消（已清除未完成文件）')
      }
      /**
       * 断点续传保护：网络闪断、镜像 5xx/429、流超时或分段中断时，若本地已写入有效 .part 进度，
       * 保留 .part 与 .part.meta 并持久化可续传状态，避免几 GB 进度被直接删掉。
       * 完整性/安全/4xx 非重试错误（sha256 不匹配、Content-Range 错位、超上限、SSRF、404 等）仍强制清理。
       */
      const errMsg = String((e && e.message) || e || '')
      const errCode = String((e && e.code) || '')
      const isFatalIntegrityOrAuth = !!(e && e.fatalDownload)
        || /sha256 校验失败|Content-Range|分段下载响应范围不符|分段下载长度不符|分段越界|超过 64 GB 上限|拒绝下载|磁盘空间不足|不允许直连|内网|链路本地|元数据|拒绝访问|只允许|必须使用 https/i.test(errMsg)
        || (/HTTP 4\d\d\b/.test(errMsg) && !/HTTP (408|429)\b/.test(errMsg))
        || /^(ENOSPC|EACCES|EPERM|EISDIR|EROFS)$/.test(errCode)
      let preservedBytes = 0
      if (keepPartialOnError && !isFatalIntegrityOrAuth) {
        try {
          if (fs.existsSync(tmp)) {
            const stSize = fs.statSync(tmp).size
            const metaBytes = this._readPartProgressBytes(tmp)
            preservedBytes = metaBytes > 0 ? metaBytes : stSize
          }
        } catch { preservedBytes = 0 }
      }
      if (preservedBytes > 0) {
        if (!batchCtl && this._dlAbort) this._dlAbort = null
        const savedGot = Math.max(Number(got) || 0, preservedBytes)
        this.download = {
          ...(this.download || {}),
          file: displayName,
          filePath: reqFilePath,
          repo: reqRepo,
          url: safeUrl.href,
          got: savedGot,
          total: Number(total) || Number(this.download && this.download.total) || 0,
          state: 'error',
          error: errMsg,
          resumable: true,
          at: Date.now(),
          speed: 0,
        }
        this._savePausedDownload(this.download)
        throw (e instanceof Error ? e : new Error(errMsg))
      }
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      try { fs.unlinkSync(tmp + '.meta') } catch { /* ignore */ }
      if (!batchCtl && this._dlAbort) this._dlAbort = null
      throw fail(e)
    }
    if (!batchCtl && this._dlAbort) this._dlAbort = null
    this.download = { ...(this.download || {}), file: displayName, got, total, state: 'done', at: Date.now() }
    return { ok: true, file: dest, sizeMB: Math.round(got / 1048576), ...(wantSha ? { sha256: wantSha } : {}) }
  }


  /**
   * 1.9.94：默认并发数 = CPU 逻辑线程的 50%（封顶 6，避免 16 并发大文件 Range 被镜像限流断连）。
   * 显式 req.threads（最高 16）仍然优先。
   */
  _defaultThreads() {
    const n = (os.cpus() || []).length || 4
    return Math.max(1, Math.min(6, Math.floor(n / 2)))
  }

  /** 探测服务器能同时接受多少并发 Range（全部返回 206 才算成功，取成功数） */
  async _probeConcurrency(url, want, signal) {
    const n = Math.max(1, Math.min(16, Math.floor(Number(want) || 1)))
    const results = await Promise.all(Array.from({ length: n }, (_, i) => this._canRangeAt(url, i, signal)))
    return Math.max(1, results.filter(Boolean).length)
  }

  /** 单字节 Range 探测：bytes=i-i 返回 206 即认为可用 */
  async _canRangeAt(url, i, signal) {
    try {
      // 单探测限时 5 秒；取消信号优先（并行探测任一悬挂不再拖死整次下载/暂停）。
      let sig = signal || undefined
      try {
        const timeoutSig = AbortSignal.timeout(5000)
        sig = sig && typeof AbortSignal.any === 'function' ? AbortSignal.any([sig, timeoutSig]) : timeoutSig
      } catch { /* 保持原 signal */ }
      const pending = Promise.resolve(downloadFetch(this, url, {
        headers: { range: 'bytes=' + i + '-' + i },
        ...(sig ? { signal: sig } : {}),
      }))
      if (!sig) {
        const r0 = await pending
        try { if (r0 && r0.body && typeof r0.body.cancel === 'function') await r0.body.cancel() } catch { /* ignore */ }
        return !!(r0 && r0.status === 206)
      }
      // 即使注入的 fetchImpl 不实现 signal（或响应头一直不返回），也用 race 在取消/5 秒
      // 超时时立刻结束本次探测，不让 _probeConcurrency 把整个下载卡在 running。
      pending.then((res) => {
        if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {})
      }, () => {})
      const r = await Promise.race([
        pending,
        new Promise((_, reject) => {
          if (sig.aborted) return reject(new Error('probe aborted'))
          try { sig.addEventListener('abort', () => reject(new Error('probe aborted')), { once: true }) } catch { /* ignore */ }
        }),
      ])
      try { if (r && r.body && typeof r.body.cancel === 'function') await r.body.cancel() } catch { /* ignore */ }
      return !!(r && r.status === 206 && !(signal && signal.aborted))
    } catch { return false }
  }

  /** 兼容旧调用：是否支持 Range（等价于单线程探测） */
  async _canRange(url) {
    return this._canRangeAt(url, 0)
  }

  /**
   * 1.9.95：取消 / 暂停当前下载。
   * @param {{pause?:boolean}} opts  pause=true 保留 .part（可续传），false 删除未完成文件
   */
  cancelDownload(opts = {}) {
    const pause = !!(opts && opts.pause === true)
    if (!this.download) {
      return { ok: false, reason: '当前没有正在进行的下载' }
    }
    if ((this.download.state === 'paused' || (this.download.state === 'error' && this.download.resumable)) && !pause) {
      const lastTmp = this._dlLastTmp || ''
      if (lastTmp && lastTmp.endsWith('.part')) {
        try {
          const safeTmp = assertInsideDir(this.root, lastTmp, '临时下载文件')
          try { fs.unlinkSync(safeTmp) } catch { /* ignore */ }
          try { fs.unlinkSync(safeTmp + '.meta') } catch { /* ignore */ }
        } catch { /* ignore out-of-root path */ }
        this._dlLastTmp = ''
      }
      this._dlPause = false
      this._clearPausedDownload()
      this.download = { ...(this.download || {}), state: 'cancelled', resumable: false, at: Date.now(), speed: 0 }
      return { ok: true, pause: false }
    }
    if (this.download.state !== 'running') {
      return { ok: false, reason: '当前没有正在进行的下载' }
    }
    this._dlPause = pause
    if (this._dlAbort && !this._dlAbort.signal.aborted) {
      try { this._dlAbort.abort() } catch { /* ignore */ }
    }
    return { ok: true, pause }
  }
  /**
   * 1.9.93：多线程分段下载。
   *
   * 每个线程负责一段 Range，用 fs.write 的 position 参数并发写同一个 .part 文件；
   * 全部完成后由调用方统一 rename。任一线程失败 → abort 其余线程 → 外层 catch 清理。
   */
  /** 创建可中止的共享令牌桶限速器（单线程/多线程共用同一总带宽上限） */
  _createSpeedLimiter(maxSpeedMBps) {
    const bytesPerSec = Math.max(1024, Math.round(Number(maxSpeedMBps) * 1048576))
    const burstCap = Math.max(65536, Math.min(bytesPerSec, 1048576))
    let tokens = burstCap
    let lastAt = Date.now()
    let queue = Promise.resolve()
    return {
      bytesPerSec,
      consume(n, sig) {
        const need = Math.max(0, Number(n) || 0)
        if (!need) return Promise.resolve()
        const run = async () => {
          if (sig && sig.aborted) return
          const now = Date.now()
          const elapsed = Math.max(0, now - lastAt)
          lastAt = now
          tokens = Math.min(burstCap, tokens + (elapsed / 1000) * bytesPerSec)
          tokens -= need
          if (tokens >= 0) return
          const waitMs = Math.ceil((-tokens / bytesPerSec) * 1000)
          if (waitMs <= 0) return
          await new Promise((resolve) => {
            if (sig && sig.aborted) return resolve()
            const timer = setTimeout(() => {
              if (sig) { try { sig.removeEventListener('abort', onAbort) } catch { /* ignore */ } }
              resolve()
            }, waitMs)
            const onAbort = () => { clearTimeout(timer); resolve() }
            if (sig) { try { sig.addEventListener('abort', onAbort, { once: true }) } catch { /* ignore */ } }
          })
          lastAt = Date.now()
          if (tokens < 0) tokens = 0
        }
        const next = queue.then(run, run)
        queue = next.catch(() => {})
        return next
      },
    }
  }

  async _downloadRanged({ url, total, tmp, threads, displayName, fail, onProgress, offset = 0, signal, retries = 2, limiter = null }) {
    /**
     * 1.9.95+：多线程续传用区间记录（`.part.meta`）。
     *   - 解耦「分片数 chunkCount」与「当前探测并发数 threads」：即使续传时探测到的并发数变化，
     *     只要旧 meta 的 total 匹配且 .part 长度覆盖已记录区间，就沿用旧分片布局，同时把同时活跃的
     *     worker 数量限制在 threads 内，不再把已完成分片全部丢弃；
     *   - 记录每个未完成分片的已落盘字节偏移（offsets），大文件单块中断后可直接从块内断点续传。
     */
    const metaPath = tmp + '.meta'
    let chunkCount = Math.max(1, Math.min(16, Math.floor(Number(threads) || 1)))
    let done = new Set()
    let offsets = {}
    if (fs.existsSync(metaPath)) {
      try {
        const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
        const savedThreads = Number(m && m.threads)
        if (m && Number(m.total) === Number(total) && Number.isInteger(savedThreads) && savedThreads >= 1 && savedThreads <= 16 && Array.isArray(m.done)) {
          const savedChunk = Math.ceil(total / savedThreads)
          const candDone = new Set(m.done.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < savedThreads))
          const candOffsets = {}
          if (m.offsets && typeof m.offsets === 'object') {
            for (const [k, v] of Object.entries(m.offsets)) {
              const idx = Number(k)
              const w = Number(v)
              if (!Number.isInteger(idx) || idx < 0 || idx >= savedThreads || candDone.has(idx)) continue
              const cStart = idx * savedChunk
              const cEnd = Math.min(total - 1, cStart + savedChunk - 1)
              const cLen = cEnd - cStart + 1
              if (Number.isInteger(w) && w > 0 && w < cLen) candOffsets[idx] = w
            }
          }
          /**
           * 第六轮 R6-UPD-08：meta 标记的已完成区间与块内偏移必须被 .part 实际长度覆盖。
           */
          let partSize = -1
          try { partSize = fs.existsSync(tmp) ? fs.statSync(tmp).size : -1 } catch { partSize = -1 }
          if (partSize >= 0) {
            let needDoneBytes = 0
            for (const i of candDone) {
              const end = Math.min(total - 1, (i + 1) * savedChunk - 1)
              if (end + 1 > needDoneBytes) needDoneBytes = end + 1
            }
            if (partSize < needDoneBytes) {
              candDone.clear()
              for (const k of Object.keys(candOffsets)) delete candOffsets[k]
            } else {
              for (const [k, w] of Object.entries(candOffsets)) {
                const idx = Number(k)
                if (partSize < idx * savedChunk + w) delete candOffsets[k]
              }
            }
          } else {
            candDone.clear()
            for (const k of Object.keys(candOffsets)) delete candOffsets[k]
          }
          if (candDone.size > 0 || Object.keys(candOffsets).length > 0) {
            chunkCount = savedThreads
            done = candDone
            offsets = candOffsets
          }
        }
      } catch { done = new Set(); offsets = {} }
    }
    if (done.size === 0 && Object.keys(offsets).length === 0 && offset > 0 && offset < total) {
      let partSize = -1
      try { partSize = fs.existsSync(tmp) ? fs.statSync(tmp).size : -1 } catch { partSize = -1 }
      if (partSize >= offset) {
        const initChunk = Math.ceil(total / chunkCount)
        for (let i = 0; i < chunkCount; i += 1) {
          const cStart = i * initChunk
          const cEnd = Math.min(total - 1, cStart + initChunk - 1)
          if (cStart >= offset) break
          if (cEnd + 1 <= offset) done.add(i)
          else offsets[i] = offset - cStart
        }
      }
    }
    const chunk = Math.ceil(total / chunkCount)
    const ranges = []
    let doneBytes = 0
    for (let i = 0; i < chunkCount; i += 1) {
      const origStart = i * chunk
      const end = Math.min(total - 1, origStart + chunk - 1)
      if (origStart > end) break
      if (done.has(i)) { doneBytes += (end - origStart + 1); continue }
      const savedW = Number(offsets[i]) || 0
      doneBytes += savedW
      ranges.push({ i, origStart, start: origStart + savedW, end })
    }
    if (!ranges.length) {
      try { fs.unlinkSync(metaPath) } catch { /* ignore */ }
      return
    }
    const hasReusableProgress = done.size > 0 || Object.keys(offsets).length > 0
    const concurrency = Math.max(1, Math.min(Math.floor(Number(threads) || 1), ranges.length))
    const ac = new AbortController()
    let fd = -1
    let closing = false
    let onOuterAbort = null
    /**
     * 审计 R2-11：把 signal 校验、监听、open 与所有 worker 放进同一 try/finally，避免泄漏 fd。
     */
    try {
      if (signal) {
        if (signal.aborted) throw new Error('下载已取消（已清除未完成文件）')
        onOuterAbort = () => { try { ac.abort() } catch { /* ignore */ } }
        try { signal.addEventListener('abort', onOuterAbort, { once: true }) } catch { /* ignore */ }
        if (signal.aborted) { try { ac.abort() } catch { /* ignore */ } throw new Error('下载已取消（已清除未完成文件）') }
      }
      fd = fs.openSync(tmp, hasReusableProgress ? 'r+' : 'w')
      let got = Math.max(doneBytes, 0)
      const speed = { at: Date.now(), got, value: 0 }
      let lastMetaFlushAt = Date.now()
      const writeMeta = () => {
        try {
          const metaTmp = metaPath + '.tmp'
          fs.writeFileSync(metaTmp, JSON.stringify({ total, threads: chunkCount, done: [...done], offsets }))
          fs.renameSync(metaTmp, metaPath)
        } catch { /* ignore */ }
        lastMetaFlushAt = Date.now()
      }
      const update = () => {
        const now = Date.now()
        if (now - speed.at >= 1000) {
          const dt = Math.max(0.001, (now - speed.at) / 1000)
          speed.value = Math.max(0, (got - speed.got) / dt)
          speed.at = now
          speed.got = got
        }
        if (now - lastMetaFlushAt >= 2000) writeMeta()
        this.download = { ...(this.download || {}), file: displayName, got, total, state: 'running', at: now, speed: speed.value, threads: concurrency }
        if (onProgress) onProgress(got, total)
      }
      const writeAt = (buf, pos) => new Promise((resolve, reject) => {
        if (closing) return reject(new Error('download closing'))
        let off = 0
        const step = () => {
          if (closing) return reject(new Error('download closing'))
          fs.write(fd, buf, off, buf.length - off, pos + off, (err, bytesWritten) => {
            if (err) return reject(err)
            if (!bytesWritten || bytesWritten <= 0) return reject(new Error('download short write (0 bytes)'))
            off += bytesWritten
            if (off < buf.length) return step()
            resolve()
          })
        }
        step()
      })
      const worker = async (item) => {
        const maxAttempts = Math.max(1, Math.min(11, Math.floor(Number(retries) || 0) + 1))
        let lastErr = null
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const reqStart = item.start
          let pos = reqStart
          try {
            const res = await downloadFetch(this, url, {
              headers: { range: 'bytes=' + reqStart + '-' + item.end },
              signal: ac.signal,
            })
            if (!res || res.status !== 206) {
              try { await res?.body?.cancel?.() } catch { /* ignore */ }
              const st = res ? res.status : 0
              const nonRetryable = st >= 400 && st < 500 && st !== 408 && st !== 429
              const err = new Error('分段下载失败：服务器未返回 206（HTTP ' + (st || '?') + '）')
              err.nonRetryable = nonRetryable
              if (nonRetryable) err.fatalDownload = true
              throw err
            }
            const finalUrl = String((res && res.url) || '')
            if (finalUrl && finalUrl !== url) {
              try {
                assertSafeRemoteUrl(finalUrl, { allowLoopbackForTest: this.allowLoopbackForTest === true })
              } catch (e) {
                try { await res.body?.cancel?.() } catch { /* ignore */ }
                if (e && typeof e === 'object') {
                  e.nonRetryable = true
                  e.fatalDownload = true
                }
                throw e
              }
            }
            const cr = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-range') || '') : ''
            if (cr) {
              const cm = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim())
              if (!cm || Number(cm[1]) !== reqStart || Number(cm[2]) !== item.end || (cm[3] !== '*' && Number(cm[3]) !== Number(total))) {
                try { await res.body?.cancel?.() } catch { /* ignore */ }
                const err = new Error(`分段 Content-Range 不匹配：期望 bytes ${reqStart}-${item.end}/${total}，实际 ${cr}`)
                err.nonRetryable = true
                err.fatalDownload = true
                throw err
              }
            }
            const reader = res.body.getReader()
            let readerDone = false
            try {
              for (;;) {
                const { done: fin, value } = await reader.read()
                if (fin) { readerDone = true; break }
                if (pos + value.length > item.end + 1) {
                  const err = new Error('分段越界：' + reqStart + '-' + item.end)
                  err.nonRetryable = true
                  err.fatalDownload = true
                  throw err
                }
                await writeAt(Buffer.from(value), pos)
                pos += value.length
                offsets[item.i] = pos - item.origStart
                got += value.length
                update()
                if (limiter) await limiter.consume(value.length, ac.signal)
              }
            } finally {
              if (!readerDone) {
                try { await reader.cancel() } catch { /* ignore */ }
              }
            }
            if (pos !== item.end + 1) throw new Error('分段不完整：' + reqStart + '-' + item.end + ' 实际到 ' + (pos - 1))
            delete offsets[item.i]
            done.add(item.i)
            writeMeta()
            return
          } catch (err) {
            // 已成功写入磁盘的字节保留为断点：下一次重试直接从 pos 续传，不再重下整块
            if (pos > item.start && pos <= item.end) {
              item.start = pos
              offsets[item.i] = pos - item.origStart
              writeMeta()
            }
            lastErr = err
            if (ac.signal.aborted || (err && err.nonRetryable) || attempt >= maxAttempts) throw err
            const delayMs = 1000 * Math.pow(2, attempt - 1)
            await new Promise((r) => {
              const onDelayAbort = () => { clearTimeout(t); r() }
              const t = setTimeout(() => {
                try { ac.signal.removeEventListener('abort', onDelayAbort) } catch { /* ignore */ }
                r()
              }, delayMs)
              ac.signal.addEventListener('abort', onDelayAbort, { once: true })
            })
            if (ac.signal.aborted) throw err
          }
        }
        throw lastErr
      }
      let cursor = 0
      const poolTasks = Array.from({ length: concurrency }, async () => {
        while (cursor < ranges.length) {
          if (ac.signal.aborted) break
          const item = ranges[cursor++]
          await worker(item)
        }
      })
      try {
        await Promise.all(poolTasks)
        if (ac.signal.aborted || (signal && signal.aborted)) {
          throw new Error('download aborted')
        }
        if (done.size < chunkCount) {
          throw new Error(`download incomplete: ${done.size}/${chunkCount}`)
        }
        try { fs.unlinkSync(metaPath) } catch { /* ignore */ }
      } catch (e) {
        closing = true
        try { ac.abort() } catch { /* ignore */ }
        await Promise.allSettled(poolTasks)
        // 暂停/中断时保留 meta（外层按错误类型决定是否保留 .part）
        writeMeta()
        throw e
      }
    } finally {
      closing = true
      if (signal && onOuterAbort) { try { signal.removeEventListener('abort', onOuterAbort) } catch { /* ignore */ } }
      if (fd >= 0) { try { fs.closeSync(fd) } catch { /* ignore */ } }
    }
  }

  /** 读取单个 .part 文件的真实已下载字节数（优先按 .part.meta 计算，避免稀疏文件虚高） */
  _readPartProgressBytes(partPath) {
    try {
      if (!fs.existsSync(partPath)) return 0
      const stSize = fs.statSync(partPath).size
      const metaPath = partPath + '.meta'
      if (!fs.existsSync(metaPath)) return stSize
      const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      const total = Number(m && m.total) || 0
      const threads = Number(m && m.threads) || 0
      if (total <= 0 || !Number.isInteger(threads) || threads < 1 || threads > 16) return stSize
      const chunk = Math.ceil(total / threads)
      const doneSet = new Set(Array.isArray(m.done) ? m.done.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < threads) : [])
      let bytes = 0
      for (const i of doneSet) {
        const start = i * chunk
        const end = Math.min(total - 1, start + chunk - 1)
        if (end >= start) bytes += (end - start + 1)
      }
      if (m.offsets && typeof m.offsets === 'object') {
        for (const [k, v] of Object.entries(m.offsets)) {
          const idx = Number(k)
          const w = Number(v)
          if (Number.isInteger(idx) && idx >= 0 && idx < threads && !doneSet.has(idx) && Number.isInteger(w) && w > 0) {
            bytes += w
          }
        }
      }
      return Math.min(total, bytes)
    } catch { return 0 }
  }

  /** 收集某仓库在本地 Mods 目录下的候选文件夹 */
  _repoCandidateDirs(repo) {
    const rawLeaf = String(repo || '').split('/').filter(Boolean).pop() || ''
    const safeLeaf = rawLeaf.replace(/[^\w.-]+/g, '_').replace(/^\.+$/, '')
    if (!safeLeaf || safeLeaf === '.' || safeLeaf === '..' || safeLeaf.includes('..')) return []
    const rootMods = this.modsDir()
    const dirs = []
    for (const fmt of ['GGUF', 'Strata', 'ONNX', 'FLM']) {
      const d = fmt === 'Strata'
        ? path.join(rootMods, 'Strata', 'models', safeLeaf)
        : path.join(rootMods, fmt, safeLeaf)
      if (fs.existsSync(d)) dirs.push({ dir: d, format: fmt })
    }
    return dirs
  }

  /** 为远端 listRepoFiles 返回的文件列表补充本地已下载 / 未完成 .part 续传状态 */
  annotateRepoFiles(repo, files) {
    if (!Array.isArray(files) || !files.length) return Array.isArray(files) ? files : []
    const dirs = this._repoCandidateDirs(repo)
    if (!dirs.length) return files
    const installedMap = new Map() // lower basename -> size
    const partMap = new Map()      // lower basename (without .part) -> { bytes, total }
    const scanLocalDir = (scanDir) => {
      let entries = []
      try { entries = fs.readdirSync(scanDir) } catch { return }
      for (const name of entries) {
        const full = path.join(scanDir, name)
        try {
          const st = fs.statSync(full)
          if (!st.isFile()) continue
          if (name.endsWith('.part')) {
            const base = name.slice(0, -5).toLowerCase()
            const bytes = this._readPartProgressBytes(full)
            let total = 0
            try {
              if (fs.existsSync(full + '.meta')) {
                const m = JSON.parse(fs.readFileSync(full + '.meta', 'utf8'))
                if (m && Number(m.total) > 0) total = Number(m.total)
              }
            } catch { /* ignore */ }
            if (bytes > 0) partMap.set(base, { bytes, total })
          } else if (!name.endsWith('.meta')) {
            installedMap.set(name.toLowerCase(), st.size)
          }
        } catch { /* ignore */ }
      }
    }
    for (const { dir } of dirs) {
      scanLocalDir(dir)
      // Strata 分词器文件存放在 <模型目录>/tokenizer/ 下，同步扫描以正确显示已下载/续传状态
      scanLocalDir(path.join(dir, 'tokenizer'))
    }
    return files.map((f) => {
      const paths = (Array.isArray(f && f.paths) && f.paths.length) ? f.paths : (f && f.path ? [f.path] : [])
      if (!paths.length) return f
      let installedCount = 0
      let partBytes = 0
      for (const p of paths) {
        const base = path.basename(String(p)).toLowerCase()
        if (installedMap.has(base)) {
          installedCount += 1
          partBytes += installedMap.get(base) || 0
        } else if (partMap.has(base)) {
          partBytes += partMap.get(base).bytes || 0
        }
      }
      const installed = installedCount === paths.length
      const resumable = !installed && (partBytes > 0)
      if (!installed && !resumable) return f
      return { ...f, installed, resumable, ...(resumable ? { partBytes } : {}) }
    })
  }

  /** 当远端镜像列表接口暂时不可达时，扫描本地该仓库未完成的 .part 文件与暂停记录供直接续传 */
  localResumableFilesForRepo(repo) {
    const r = String(repo || '').trim()
    if (!r) return []
    const found = new Map() // key: path -> item
    const dl = this.download
    if (dl && String(dl.repo || '').trim().toLowerCase() === r.toLowerCase() && (dl.state === 'paused' || (dl.state === 'error' && dl.resumable))) {
      const paths = (Array.isArray(dl.files) && dl.files.length) ? dl.files : (dl.filePath ? [dl.filePath] : [])
      if (paths.length) {
        const first = String(paths[0])
        found.set(first.toLowerCase(), {
          path: first,
          ...(paths.length > 1 ? { paths, shards: paths.length } : {}),
          label: path.basename(first),
          size: Number(dl.total) || 0,
          partBytes: Number(dl.got) || 0,
          resumable: true,
          format: formatOfModelFile(first) || 'GGUF',
          role: 'main',
        })
      }
    }
    for (const { dir, format } of this._repoCandidateDirs(r)) {
      let entries = []
      try { entries = fs.readdirSync(dir) } catch { continue }
      for (const name of entries) {
        if (!name.endsWith('.part')) continue
        const base = name.slice(0, -5)
        if (!base || found.has(base.toLowerCase())) continue
        const full = path.join(dir, name)
        const bytes = this._readPartProgressBytes(full)
        if (bytes <= 0) continue
        let total = 0
        try {
          if (fs.existsSync(full + '.meta')) {
            const m = JSON.parse(fs.readFileSync(full + '.meta', 'utf8'))
            if (m && Number(m.total) > 0) total = Number(m.total)
          }
        } catch { /* ignore */ }
        found.set(base.toLowerCase(), {
          path: base,
          label: base,
          size: total || bytes,
          partBytes: bytes,
          resumable: true,
          format: formatOfModelFile(base) || format || 'GGUF',
          role: 'main',
        })
      }
    }
    return [...found.values()]
  }
  /** 按名字在当前 mods 里找模型 */
  find(name) {
    return findModel(this.listModels(), name)
  }
}

export { MODS_DIRNAME, describePlan }
