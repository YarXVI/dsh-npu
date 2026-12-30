/**
 * Strata 后端（第六框架）接入层。
 *
 * 为什么单独一个模块：
 *   llama.cpp / FLM 都是「给一个 exe + 参数，进程在前台一直跑」，
 *   插件的 supervisor 直接 spawn 就能接管生命周期。
 *   Strata 不是这种形态：
 *
 *   1. 它是自带管理器的全家桶：strata launch 负责下载引擎/模型、写 run config、
 *      调 runtime.start 起一个**后台常驻服务**，命令本身打印地址后就退出（见源码
 *      terminal/strata_cli/launch/runner.py：start/stop 就是 strata runtime start|stop）。
 *      所以「子进程退出」在 Strata 这里等于「启动完成」，而不是「服务死了」。
 *   2. 它只认自己的模型族：--model-path 指向的 GGUF 必须属于 Strata 支持的
 *      架构（Qwen3.8-Flash-Next / Qwen3.6 / Qwen4 / Inkling / Hy4-Flash 等）。
 *      把任意 GGUF 塞进去会得到 "this model type is not supported by the Strata
 *      engine"，所以必须在添加槽位时就挡下来。
 *   3. 它自己选卡、自己分配显存：没有 --list-devices，也没有
 *      GGML_VK_VISIBLE_DEVICES 那套按后端绑卡的语义。设备绑定对它不适用。
 *
 * 因此本模块只做三件事，全部通过 CLI 的机器可读输出（--output json）驱动：
 *   probe  → 这个机器上有没有可用的 Strata、版本多少
 *   start  → strata launch --no-tui --output json，解析出真实端口
 *   stop   → strata launch --stop --preset <本插件自己的 preset>
 *
 * 安全边界：
 *   - 一律直接调用 <root>\python\python.exe <root>\strata.py，**不经过 .cmd / shell**，
 *     因此模型路径里的空格、引号、& 都不会变成命令注入。
 *   - 服务只监听 127.0.0.1，并用 --no-api-key 关掉 Strata 自己的 key 机制；
 *     对外鉴权由插件 front 端口负责（与其它后端一致）。
 *   - 所有子进程都带超时；输出有上限，避免一次下载日志把内存吃满。
 */
import { spawn as nodeSpawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strataInstallRoot, strataTerminalDir } from './paths.mjs'

export const STRATA_ID = 'strata'

/** 一次 CLI 调用的默认超时：探测/扫描/停止都是秒级 */
export const DEFAULT_PROBE_TIMEOUT_MS = 30 * 1000

/**
 * 启动超时。Strata 首次启动要下载引擎（数百 MB~数 GB）与模型（几十 GB），
 * 之后是写 run config + 起引擎。给出一个足够长但有限的值，避免请求永久挂起。
 * 下载进度会实时写进日志，用户/面板能看到卡在哪一步。
 */
// 4 小时：与 config.mjs 的 DEFAULTS.strataStartTimeoutSec 对齐。
// 首次启动要下引擎（本机实测 537MB），慢网下 1 小时可能不够；这里给足。
export const DEFAULT_START_TIMEOUT_MS = 4 * 60 * 60 * 1000

/** 停止超时：Strata 自己的 runtime.stop 默认 timeout=180s（drain 在跑的请求） */
export const DEFAULT_STOP_TIMEOUT_MS = 200 * 1000

const MAX_OUTPUT = 4 * 1024 * 1024

/** preset / profile 名的合法字符：Strata 自己用 S.slug()，这里对齐成同类形状 */
/**
 * 与 Strata 自己的 S.slug() 对齐：小写字母/数字/-/_，**首字符必须是字母**，最长 48。
 *
 * 为什么要对齐：launch 用 `--save-preset <name>` 写文件，内部再对它跑一次 S.slug；
 * stop 也走同一条 slug。两边规则不同的话，「启动时叫 A、停止时找不到 A」就会出现。
 * 之前这里允许 `.`、也允许数字开头，Strata 会把 `.` 换成 `-`、给数字开头加 `l` 前缀——
 * `launch --status` 返回的名字就和我们记的那串对不上，清理逻辑随之失效。
 */
export function strataSlug(value, fallback = 'slot') {
  let s = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (!s) return fallback
  if (!/^[a-z]/.test(s)) s = 'l' + s
  return s.slice(0, 48)
}

/** 本插件给某个槽位用的 preset 名（launch 侧会加 launch- 前缀） */
export function strataPresetFor(slotId) {
  return 'dsh-' + strataSlug(slotId)
}

/**
 * Strata Terminal 的默认根目录（...\Strata\terminal\current）。
 * 用 current 而不是 <version>：升级后 Strata 自己会把 junction 指到新版本，
 * 插件不需要跟着改配置。
 */
export function defaultStrataRoot(env = process.env) {
  /**
   * 1.9.78 修：STRATA_DATA_DIR 是**安装根**（安装脚本 `$data`），不是「LocalAppData 的替代」。
   *
   * 旧写法把它当成 LOCALAPPDATA 用，再拼一层 `Strata\terminal\current`：
   * 用户设了 `STRATA_DATA_DIR=D:\Strata` 时，实际安装目录是 `D:\Strata\terminal\current`，
   * 而插件会去找 `D:\Strata\Strata\terminal\current` —— 永远找不到，面板还说「未安装」。
   */
  const custom = String(env.STRATA_DATA_DIR || '').trim()
  if (custom) return path.join(custom, 'terminal', 'current')
  const local = String(env.LOCALAPPDATA || '').trim()
  if (!local) return ''
  return path.join(local, 'Strata', 'terminal', 'current')
}

const isFile = (f) => {
  const s = String(f || '')
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

/**
 * `terminal/` 下的版本目录（0.1.75.0 这种），按版本号**从新到旧**。
 *
 * 用途：用户把整个 Strata 安装搬走之后，`terminal/current` 这个 junction 不一定跟着搬
 * （本机实测：搬到 `<dataRoot>/runtimes/Strata` 后 current 还在，但换个搬法就可能只剩
 * 版本目录）。这时直接挑最新的版本目录，而不是判「未安装」。
 */
function versionDirsOf(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const vers = entries
    .filter((e) => e && typeof e.isDirectory === 'function' && e.isDirectory() && /^\d+(\.\d+)*$/.test(e.name))
    .map((e) => e.name)
  return vers.sort((a, b) => {
    const A = a.split('.').map(Number)
    const B = b.split('.').map(Number)
    for (let i = 0; i < Math.max(A.length, B.length); i += 1) {
      const x = A[i] || 0
      const y = B[i] || 0
      if (x !== y) return y - x
    }
    return 0
  })
}
const isDir = (f) => {
  const s = String(f || '')
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isDirectory() } catch { return false }
}

/**
 * 把一个「用户填的路径 / 默认根目录」归一成可直接 spawn 的 launcher。
 *
 * 支持四种输入形态（都是用户可能自然填出来的）：
 *   1. 空 → 默认根目录 (%LOCALAPPDATA%\Strata\terminal\current)
 *   2. 目录（current / <version> / 仓库根）→ 找 python\python.exe + strata.py
 *   3. strata.cmd / strata.ps1 → 看它所在目录的上一级
 *   4. python.exe 或 strata.py → 反推根目录
 *
 * @returns {{root:string, python:string, script:string, source:string} | null}
 */
export function resolveStrataLauncher(exe, env = process.env, opts = {}) {
  const raw = String(exe == null ? '' : exe).trim()
  const candidates = []

  const fromRoot = (root, source) => {
    if (!root) return null
    const python = path.join(root, 'python', 'python.exe')
    const script = path.join(root, 'strata.py')
    if (isFile(python) && isFile(script)) return { root, python, script, source }
    return null
  }

  // 4) 直接给 python.exe / strata.py / strata.cmd
  if (raw && /[\\/]/.test(raw) && isFile(raw)) {
    let root = ''
    if (/python\.exe$/i.test(raw)) root = path.dirname(path.dirname(raw))
    else if (/strata\.py$/i.test(raw)) root = path.dirname(raw)
    else if (/strata\.cmd$/i.test(raw)) root = path.dirname(path.dirname(raw))
    if (root) {
      const hit = fromRoot(root, 'exe')
      if (hit) return hit
    }
    candidates.push({ root: path.dirname(raw), source: 'exe-parent' })
  }

  // 2) 目录
  if (raw && isDir(raw)) candidates.push({ root: raw, source: 'exe-dir' })

  /**
   * 1) **数据根优先**（用户要求：框架只按 `<dataRoot>/runtimes` 分类，不默认用 AppData）。
   *
   * 顺序很重要：本机把整个 Strata 搬到了 `<dataRoot>/runtimes/Strata` 之后，
   * `%LOCALAPPDATA%\Strata` 里可能还留着旧的 `terminal/current` 残留。
   * 如果先看默认根，插件会去跑那份旧的（版本对不上、模型路径也过期）。
   */
  const dataRoot = String((opts && opts.dataRoot) || '').trim()
  if (dataRoot) {
  const strataBase = strataInstallRoot(dataRoot)
  const terminalBase = strataTerminalDir(dataRoot)
  candidates.push({ root: path.join(terminalBase, 'current'), source: 'dataRoot-current' })
  for (const v of versionDirsOf(terminalBase)) {
    candidates.push({ root: path.join(terminalBase, v), source: 'dataRoot-version' })
    }
    candidates.push({ root: strataBase, source: 'dataRoot' })
  }
  // 2) 默认根（%LOCALAPPDATA%\Strata\terminal\current）—— 只在数据根里找不到时才用
  const def = defaultStrataRoot(env)
  if (def) candidates.push({ root: def, source: 'default' })

  // 3) PATH 里的 strata.cmd（用户自己把 bin 加进 PATH 的情况）
  if (!raw) {
    const dirs = String((env && env.PATH) || '').split(path.delimiter).filter(Boolean)
    for (const dir of dirs) {
      const cmd = path.join(dir, 'strata.cmd')
      if (!isFile(cmd)) continue
      candidates.push({ root: path.dirname(path.dirname(cmd)), source: 'path' })
    }
  }

  for (const c of candidates) {
    const hit = fromRoot(c.root, c.source)
    if (hit) return hit
  }
  return null
}


/**
 * 1.9.81：Strata 的组件目录（引擎包所在）。
 *
 * 真机踩到的：把 Strata 整体搬到 `<dataRoot>/runtimes/Strata` 之后，
 * 引擎组件在 `runtimes/Strata/components`，而 `paths.state_base()` 仍按
 * `%LOCALAPPDATA%\Strata` 找 —— 于是 `strata serve` 报
 * 「the component folder holds no engine package」，连 `strata doctor` 也说 engine missing。
 * 官方留了 `STRATA_COMPONENTS_DIR` 这个开关（engine_component.ENV_DIR），
 * launch 自己也会在内部设它；插件直接 spawn 时要替它设上。
 *
 * 顺序：用户/环境显式给的 > `<Strata 根>/components`（有 shapes/engine 子目录才算）> 不设置。
 */
export function strataComponentsDir(launcher, env = process.env) {
  const fromEnv = String((env && env.STRATA_COMPONENTS_DIR) || '').trim()
  if (fromEnv && isDir(fromEnv)) return fromEnv
  if (!launcher || !launcher.root) return ''
  const base = path.resolve(launcher.root, '..', '..', 'components')
  if (isDir(path.join(base, 'shapes')) || isDir(path.join(base, 'engine'))) return base
  return ''
}

/**
 * 第五轮 R5-STRATA-03：Strata 运行期（runStrata / startStrataServe）统一环境构造。
 * 宿主可能继承了其它启动器留下的 STRATA_COMPONENTS_DIR（甚至不存在的旧目录），而真实
 * Strata 的 engine_component.components_dir() 对非空环境变量无条件优先。旧实现原样透传，
 * 又因 `if (components && !env.STRATA_COMPONENTS_DIR)` 短路丢弃数据根 components 兜底。
 * 现在仅在调用方 opts.env 显式指定时尊重覆盖，否则清除继承值后按 launcher 数据根布局注入。
 */
function withStrataComponentsEnv(launcher, extraEnv) {
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONHOME: '',
    PYTHONPATH: '',
    ...(extraEnv || {}),
  }
  const explicit = !!(extraEnv && Object.prototype.hasOwnProperty.call(extraEnv, 'STRATA_COMPONENTS_DIR'))
  if (!explicit) {
    delete env.STRATA_COMPONENTS_DIR
    const components = strataComponentsDir(launcher, env)
    if (components) env.STRATA_COMPONENTS_DIR = components
  }
  return env
}

/**
 * 跑一次 strata CLI，返回 stdout/stderr/退出码。
 * 注入 spawn 让单测不必真的起 Python。
 */
export function runStrata(launcher, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!launcher || !launcher.python || !launcher.script) return reject(new Error('Strata 未安装或路径不完整'))
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_PROBE_TIMEOUT_MS
    const spawn = typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn
    /**
     * 环境：抹掉可能把用户 site-packages 带进来的 PYTHONHOME/PYTHONPATH，
     * 强制 UTF-8（strata.cmd 自己也是这么做的，#3202 有记录）。
     */
    // 组件目录（引擎包）可能不在 Strata 默认的状态目录里：清理宿主继承值后显式告诉它
    const env = withStrataComponentsEnv(launcher, opts.env)
    let child
    try {
      child = spawn(launcher.python, [launcher.script, ...args.map(String)], {
        cwd: launcher.root,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      reject(new Error('启动 Strata CLI 失败：' + ((e && e.message) || e)))
      return
    }
    // 1.9.80：让调用方把 CLI 子进程挂进 Job Object —— launch 派生的
    // owner host / serve / 引擎都是它的后代，会一起进同一个 job
    if (typeof opts.onSpawn === 'function') {
      try { opts.onSpawn(child) } catch { /* 挂 job 失败不影响命令本身 */ }
    }
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      /**
       * 超时要杀**整棵树**：strata launch 会再起 setup.py / pump 子进程，
       * 只 kill 直接子进程的话，孙子还在下模型、还把 data-dir 占着，
       * 用户下一次启动会撞「文件被占用」或半成品校验失败。
       */
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = nodeSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => {})
        } else child.kill('SIGKILL')
      } catch { try { child.kill() } catch { /* ignore */ } }
      const e = new Error('Strata 命令超时（' + Math.round(timeoutMs / 1000) + 's）：strata ' + (args[0] || ''))
      e.timedOut = true
      e.stdout = out
      e.stderr = err
      reject(e)
    }, timeoutMs)
    const push = (chunk, intoErr) => {
      const text = String(chunk)
      if (intoErr) err = (err + text).slice(-MAX_OUTPUT)
      else out = (out + text).slice(-MAX_OUTPUT)
      if (typeof opts.onLine === 'function') {
        // onLine：启动下载/准备阶段把进度行实时交给日志，避免「几分钟没动静」
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim()
          if (t) { try { opts.onLine(t) } catch { /* 日志失败不影响命令 */ } }
        }
      }
    }
    if (child.stdout) child.stdout.on('data', (c) => push(c, false))
    if (child.stderr) child.stderr.on('data', (c) => push(c, true))
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(new Error('Strata CLI 无法启动：' + ((e && e.message) || e)))
    })
    child.on('close', (code, signal) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code: code == null ? -1 : Number(code), signal: signal || '', stdout: out, stderr: err })
    })
  })
}

/** 从输出里抠出最后一个 JSON 对象（Strata 的 --output json 是一行一个对象） */
export function parseLastJson(text) {
  const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.startsWith('{')) continue
    try { return JSON.parse(line) } catch { /* 继续往前找 */ }
  }
  return null
}

function compareStrataVer(a, b) {
  const A = String(a || '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const B = String(b || '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const len = Math.max(A.length, B.length)
  for (let i = 0; i < len; i += 1) {
    const x = A[i] || 0
    const y = B[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/**
 * 读取 Strata components 目录下的 Control 与 Engine 组件版本，
 * 用于识别「Control 已更新但 Engine 仍停在旧版」的半更新状态。
 */
export function detectStrataComponentVersions(componentsDir) {
  const out = { controlBuild: '', engineVersion: '', engineVersions: [] }
  const root = String(componentsDir || '').trim()
  if (!root || !isDir(root)) return out
  // 1) Control build: 优先 active.json，否则取 control/ 下最高版本子目录
  const controlDir = path.join(root, 'control')
  if (isDir(controlDir)) {
    const activeFile = path.join(controlDir, 'active.json')
    if (isFile(activeFile)) {
      try {
        const j = JSON.parse(fs.readFileSync(activeFile, 'utf8'))
        const v = String((j && j.version) || '').trim()
        if (/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v)) out.controlBuild = v
      } catch { /* ignore */ }
    }
    if (!out.controlBuild) {
      const vers = versionDirsOf(controlDir)
      if (vers.length) out.controlBuild = vers[0]
    }
  }
  // 2) Engine versions: 扫描 engine/ 下各版本目录（优先 engine-component.json，其次目录名前缀）
  const engineDir = path.join(root, 'engine')
  if (isDir(engineDir)) {
    const found = new Set()
    let entries = []
    try { entries = fs.readdirSync(engineDir, { withFileTypes: true }) } catch { entries = [] }
    for (const e of entries) {
      if (!e || typeof e.isDirectory !== 'function' || !e.isDirectory()) continue
      let ver = ''
      const compFile = path.join(engineDir, e.name, 'engine-component.json')
      if (isFile(compFile)) {
        try {
          const j = JSON.parse(fs.readFileSync(compFile, 'utf8'))
          const v = String((j && j.version) || '').trim()
          if (/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v)) ver = v
        } catch { /* ignore */ }
      }
      if (!ver) {
        const m = /^(\d+\.\d+\.\d+(?:\.\d+)?)(?:-|$)/.exec(e.name)
        if (m) ver = m[1]
      }
      if (ver) found.add(ver)
    }
    const sorted = [...found].sort((a, b) => compareStrataVer(b, a))
    out.engineVersions = sorted
    if (sorted.length) out.engineVersion = sorted[0]
  }
  return out
}

/** 版本探测（strata --version → strata 0.2.28 (build 0.1.75.0; python 3.12.15 ...)） */
export async function strataVersion(launcher, opts = {}) {
  const r = await runStrata(launcher, ['--version'], { timeoutMs: 20000, spawn: opts.spawn })
  const text = String(r.stdout || '').trim()
  const m = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(text)
  const bm = /\bbuild\s+(\d+\.\d+\.\d+(?:\.\d+)?)/i.exec(text)
  return { ok: r.code === 0, version: m ? m[1] : '', build: bm ? bm[1] : '', raw: text }
}

/**
 * 探测本机 Strata。
 * @returns {Promise<{available:boolean, version:string, controlBuild?:string, engineVersion?:string, engineOutdated?:boolean, root:string, python:string, script:string, reason:string}>}
 */
export async function probeStrata(exe, opts = {}) {
  const launcher = resolveStrataLauncher(exe, opts.env || process.env, { dataRoot: opts.dataRoot })
  if (!launcher) {
    return { available: false, version: '', root: '', python: '', script: '', reason: '没有找到 Strata：先安装 Strata Terminal（或在面板里指定 strata 路径）' }
  }
  try {
    const v = await strataVersion(launcher, opts)
    if (!v.ok) {
      return { available: false, version: v.version, ...launcher, reason: 'strata --version 没有正常退出：' + (v.raw || '（无输出）').slice(0, 200) }
    }
    const compDir = strataComponentsDir(launcher, opts.env || process.env)
    const comp = detectStrataComponentVersions(compDir)
    const controlBuild = v.build || comp.controlBuild || ''
    const engineVersion = comp.engineVersion || ''
    const engineOutdated = Boolean(controlBuild && engineVersion && compareStrataVer(controlBuild, engineVersion) > 0)
    return {
      available: true,
      version: v.version,
      controlBuild,
      engineVersion,
      engineOutdated,
      ...launcher,
      reason: '',
    }
  } catch (e) {
    return { available: false, version: '', ...launcher, reason: String((e && e.message) || e) }
  }
}

/**
 * 判断一个模型文件/目录能不能被 Strata 引擎加载（strata scan <path> --output json）。
 *
 * 注意：scan 的 use 为 null 且 problems 非空 = 这个文件 Strata 不认识。
 * 这一步只读，不写盘、不下载。
 */
export async function strataScanModel(launcher, modelPath, opts = {}) {
  const rawModel = String(modelPath || '').trim()
  if (!rawModel || /^(\\\\|\/\/)/.test(rawModel)) return { ok: false, family: '', arch: '', problems: [], reason: '拒绝访问 UNC 或空模型路径' }
  const target = path.resolve(rawModel)
  if (!fs.existsSync(target)) return { ok: false, family: '', arch: '', problems: [], reason: '模型路径不存在：' + target }
  const r = await runStrata(launcher, ['scan', target, '--verify', 'size', '--output', 'json'], {
    timeoutMs: opts.timeoutMs || 60000,
    spawn: opts.spawn,
  })
  const j = parseLastJson(r.stdout)
  if (!j) {
    return { ok: false, family: '', arch: '', problems: [], reason: 'strata scan 没有返回可解析的 JSON：' + shortError(r) }
  }
  const files = Array.isArray(j.files) ? j.files : []
  const model = files.find((f) => f && f.role === 'model') || files[0] || null
  const problems = (Array.isArray(j.problems) ? j.problems : []).map((x) => String(x))
  const usable = !!(j.use) && j.ok !== false
  return {
    ok: usable,
    family: String((model && model.family) || ''),
    arch: String((model && model.arch) || ''),
    build: String((model && model.build) || ''),
    /**
     * use.files：Strata 认为这个模型**实际要用**的文件（model / ple / mtp / vision …）。
     * 启动时要按它决定 --ple q4|q8 —— 否则 Strata 会按「内存够就 Q8」自己选，
     * 而用户盘上只有 Q4，于是启动失败说缺 Q8（本机实测踩过）。
     */
    files: (j.use && j.use.files && typeof j.use.files === 'object') ? j.use.files : {},
    problems,
    reason: usable ? '' : (problems[0] || 'Strata 不认识这个模型文件'),
  }
}

/** 把 CLI 的失败输出压成一句话（优先 stdout 的 error.message，其次 stderr 尾部） */
export function shortError(r) {
  if (!r) return '（无输出）'
  const j = parseLastJson(r.stdout)
  if (j && j.error && j.error.message) return String(j.error.message)
  const text = String(r.stderr || '').trim() || String(r.stdout || '').trim()
  return text.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 400) || '（无输出）'
}

/**
 * 启动一个 Strata 服务。
 *
 * 命令形状（与官方 strata launch --no-tui 一致，只是全部显式化，避免交互）：
 *   launch --model-path <模型> --custom-label <标签> --save-preset <preset>
 *          --port <端口> --access local --no-api-key --yes --no-tui --output json
 *          [--context <tokens>] [--vision off|on] [--data-dir <dir>] [--gpu <n>]
 */
export async function strataLaunch(launcher, args) {
  const rawModel = String(args.modelPath || '').trim()
  if (!rawModel || /^(\\\\|\/\/)/.test(rawModel)) throw new Error('拒绝访问 UNC 或空模型路径')
  const modelPath = path.resolve(rawModel)
  if (!fs.existsSync(modelPath)) throw new Error('模型路径不存在：' + modelPath)
  const preset = String(args.preset || '').trim()
  if (!preset) throw new Error('缺少 preset 名（停止时要用它定位引擎）')
  const port = Number(args.port)
  if (!(port > 0 && port < 65536)) throw new Error('端口不合法：' + args.port)

  /**
   * 第五轮 R5-STRATA-02：用户/槽位 extraArgs 必须排在插件托管参数之前。
   * argparse 的 store 语义是后者覆盖前者；旧实现把 extra 追加在最后，长选项缩写
   * （--acc/--por）或漏网写法可覆盖 --access local / --port。现在托管参数在最后。
   */
  const extraArgs = Array.isArray(args.extra) ? args.extra.map(String) : []
  const argv = [
    'launch',
    ...extraArgs,
    '--model-path', modelPath,
    '--custom-label', String(args.label || path.basename(modelPath)).slice(0, 80),
    '--save-preset', preset,
    '--port', String(port),
    '--access', 'local',
    '--no-api-key',
    '--yes',
    '--no-tui',
    '--output', 'json',
  ]
  if (Number(args.context) > 0) argv.push('--context', String(Math.trunc(Number(args.context))))
  // 默认关掉图片 reader：它会额外下载 ~0.9GB；槽位声明了 mmproj 才打开
  argv.push('--vision', args.vision === 'on' ? 'on' : 'off')
  if (args.dataDir) argv.push('--data-dir', String(args.dataDir))
  if (args.gpu) argv.push('--gpu', String(args.gpu))
  /**
   * 1.9.120：强制后端变体。Strata launch 的 --backend 接受
   * nvidia | amd | intel | auto；旧单一 strata 自动模式不传。
   */
  if (args.backend) argv.push('--backend', String(args.backend))

  const r = await runStrata(launcher, argv, {
    timeoutMs: Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : DEFAULT_START_TIMEOUT_MS,
    onLine: args.onLine,
    onSpawn: args.onSpawn,
    spawn: args.spawn,
  })
  const j = parseLastJson(r.stdout)
  if (r.code !== 0) {
    return { ok: false, port: 0, urls: [], profile: '', reused: false, reason: shortError(r) || 'strata launch 退出码 ' + r.code, raw: j }
  }
  if (!j || j.ok === false) {
    return { ok: false, port: 0, urls: [], profile: '', reused: false, reason: shortError(r) || 'strata launch 没有给出结果', raw: j }
  }
  if (j.serving === false) {
    // 启动失败但没抛异常：Strata 用 engine_problem/message 描述原因
    return { ok: false, port: 0, urls: [], profile: String(j.profile || ''), reused: false,
      reason: String(j.engine_problem || j.message || 'Strata 没有进入服务状态').slice(0, 600), raw: j }
  }
  const urls = (Array.isArray(j.urls) ? j.urls : []).map((u) => String(u)).filter(Boolean)
  /** 第五轮 R5-STRATA-02 兜底：--access local 托管下返回的监听地址必须都是本机回环 */
  const isLoopbackUrl = (raw) => {
    try {
      const u = new URL(raw)
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      return host === '127.0.0.1' || host === 'localhost' || host === '::1'
    } catch { return false }
  }
  const nonLoopback = urls.find((u) => !isLoopbackUrl(u))
  if (!urls.length || nonLoopback) {
    return { ok: false, port: 0, urls: [], profile: String(j.profile || ''), reused: false,
      reason: nonLoopback ? 'strata launch 返回了非本机回环监听地址：' + nonLoopback.slice(0, 120) : 'strata launch 没有返回监听地址', raw: j }
  }
  const local = urls.find((u) => /127\.0\.0\.1|localhost/.test(u)) || urls[0] || ''
  let portFromUrl = 0
  try { portFromUrl = Number(new URL(local).port) || 0 } catch { portFromUrl = 0 }
  return {
    ok: true,
    port: portFromUrl || port,
    urls,
    profile: String(j.profile || ''),
    reused: j.reused === true,
    reason: '',
    raw: j,
  }
}

/* ======================================================================
 * 1.9.80：前台托管（用户要求「严格按照 llama.cpp 一样内置」）
 *
 * 官方把两种形态分得很清楚：
 *   - `strata launch`   → 起一个 detached 的 owner host（后台常驻服务），命令本身退出；
 *   - `strata serve`    → **前台**推理服务（"it ends with this terminal"），
 *     给 `--config <run config>` + `--host/--port` 就一直跑，杀进程即停。
 *
 * `serve` 与 llama-server 同构，所以插件用它实现「进程由 supervisor 持有、
 * 挂 Job Object、退出即死」；run config 由 launch 生成一次（launch 会把它写在
 * `<Strata 根>/launch/<preset>.json`），之后每次启动直接前台 serve。
 * 配置对不上（换模型/改上下文/换卡）时自动回退 launch 重新生成。
 * ==================================================================== */

/**
 * run config 的位置：`<Strata 根>/launch/<preset>.json`。
 * launcher.root 是 `<Strata 根>/terminal/<version>`（或 `terminal/current`），上两级即根。
 */
export function strataServeConfigPath(launcher, preset, opts = {}) {
  const name = String(preset || '').trim()
  if (!name) return ''
  const roots = []
  /**
   * 第五轮 R5-STRATA-01：Strata 的 state_base() 在 Windows 恒为 %LOCALAPPDATA%\Strata
   * （不跟随安装目录），run config 实际写在 <state_base>/launch/<preset>.json；
   * 非 Windows 为 $XDG_STATE_HOME/strata 或 ~/.local/state/strata。迁移到数据根安装后
   * 旧实现只查 <Strata 根>/launch 与 dataDir/launch，永远找不到真实 run config。
   */
  const env = (opts && opts.env) || process.env
  if (process.platform === 'win32') {
    const localAppData = String((env && env.LOCALAPPDATA) || '').trim() || path.join(os.homedir(), 'AppData', 'Local')
    if (localAppData) roots.push(path.join(path.resolve(localAppData), 'Strata'))
  } else {
    const xdg = String((env && env.XDG_STATE_HOME) || '').trim()
    roots.push(path.join(xdg ? path.resolve(xdg) : path.join(os.homedir(), '.local', 'state'), 'strata'))
  }
  if (launcher && launcher.root) roots.push(path.resolve(launcher.root, '..', '..'))
  const dataDir = String((opts && opts.dataDir) || '').trim()
  if (dataDir) roots.push(path.resolve(dataDir))
  const seen = new Set()
  for (const root of roots) {
    const key = root.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const file = path.join(root, 'launch', name + '.json')
    if (isFile(file)) return file
  }
  // 未找到时给出旧布局默认路径（保持既有调用方/测试约定；调用方读不到会回退 launch）
  const fallback = (launcher && launcher.root) ? path.resolve(launcher.root, '..', '..') : (dataDir ? path.resolve(dataDir) : (roots[roots.length - 1] || ''))
  return fallback ? path.join(fallback, 'launch', name + '.json') : ''
}

/** 读 run config；文件缺失/损坏返回 null（调用方据此回退 launch）。 */
export function readStrataServeConfig(file) {
  if (!file) return null
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}

/**
 * run config 是否就是这次要跑的东西。
 *
 * 只比**会改变模型行为**的几项：模型文件、上下文、卡。端口/日志每次都变，不参与比较。
 * 任何一项对不上都回退 launch（让 Strata 自己重新派生配置），绝不拿旧配置硬跑。
 */
export function serveConfigMatches(cfg, want) {
  if (!cfg || typeof cfg !== 'object') return false
  const w = want || {}
  const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
  const argOf = (flag) => {
    const i = args.indexOf(flag)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : ''
  }
  const normPath = (x) => path.resolve(String(x || '')).replace(/[\\/]+$/, '').toLowerCase()
  const model = argOf('--model') || String(cfg.model_path || '') || argOf('--pack') || argOf('--native') || String(cfg.custom_source || '')
  if (w.modelPath && normPath(model) !== normPath(w.modelPath)) return false
  if (model && !fs.existsSync(model)) return false
  const ctx = Number(argOf('--max-ctx') || cfg.max_ctx || 0)
  if (Number(w.context) > 0 && Math.trunc(ctx) !== Math.trunc(Number(w.context))) return false
  if (w.backend) {
    const cfgBackend = String(cfg.backend || '').trim().toLowerCase()
    if (cfgBackend && cfgBackend !== String(w.backend).trim().toLowerCase()) return false
  }
  if (w.gpu != null && w.gpu !== '') {
    const gpu = cfg.gpu == null ? '' : String(cfg.gpu)
    if (gpu !== String(w.gpu)) return false
  } else if (w.gpu === '') {
    if (cfg.gpu != null && String(cfg.gpu).trim() !== '') return false
  }
  return true
}

/** `strata serve` 的命令行（不含 python 与 strata.py） */
export function strataServeArgv(launcher, opts = {}) {
  const cfg = path.resolve(String(opts.configPath || ''))
  const argv = ['serve', '--config', cfg, '--host', String(opts.host || '127.0.0.1'),
    '--port', String(Number(opts.port) || 0), '--output', 'jsonl']
  if (opts.readyFile) argv.push('--ready-file', String(opts.readyFile))
  const drain = Number(opts.shutdownTimeout)
  argv.push('--shutdown-timeout', String(Number.isFinite(drain) && drain >= 0 ? drain : 30))
  return argv
}

/** 结束前台 serve 的整棵进程树（引擎是它的子进程）。 */
export function stopStrataServe(child) {
  if (!child || child.exitCode != null) return false
  try {
    if (process.platform === 'win32' && child.pid) {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
      } catch {
        try { child.kill() } catch { /* 已退出 */ }
      }
    } else {
      child.kill('SIGKILL')
    }
    return true
  } catch {
    try { child.kill() } catch { /* 已退出 */ }
    return false
  }
}

/**
 * 前台启动 Strata 推理服务。
 *
 * 就绪判定用官方 `--output jsonl` 的生命周期事件（0.1.75+）：
 *   `{"event":"starting"}` → `{"event":"ready","bound_port":…,"api_url":…,"model_id":…}`
 * 失败/退出：`{"event":"failed",…}` 或进程提前退出。
 *
 * @returns {Promise<{ok:true, child, port:number, modelId:string, apiUrl:string, pid:number}>}
 */
export function startStrataServe(launcher, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!launcher || !launcher.python || !launcher.script) {
      reject(new Error('Strata 未安装或路径不完整'))
      return
    }
    if (!opts.configPath) {
      reject(new Error('缺少 run config（先用 launch 生成一次）'))
      return
    }
    const spawn = typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_START_TIMEOUT_MS
    const argv = [launcher.script, ...strataServeArgv(launcher, opts)]
    // 组件目录（引擎包）：清理宿主继承的旧 STRATA_COMPONENTS_DIR 后使用数据根布局
    const env = withStrataComponentsEnv(launcher, opts.env)
    let child
    try {
      child = spawn(launcher.python, argv, {
        cwd: launcher.root,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      reject(new Error('启动 strata serve 失败：' + ((e && e.message) || e)))
      return
    }
    if (typeof opts.onSpawn === 'function') {
      try { opts.onSpawn(child) } catch { /* ignore */ }
    }

    let done = false
    let stderr = ''
    let stdout = ''
    const timer = setTimeout(() => {
      try { stopStrataServe(child) } catch { /* ignore */ }
      settle(reject, Object.assign(new Error('strata serve 启动超时（' + Math.round(timeoutMs / 1000) + 's）'), {
        timedOut: true,
        child,
        stderr: stderr.slice(-2000),
      }))
    }, timeoutMs)

    function settle(fn, value) {
      if (done) return
      done = true
      clearTimeout(timer)
      try { fn(value) } catch { /* 回调里的异常不影响调用方 */ }
    }

    const onLine = (line) => {
      const text = String(line || '').trim()
      if (!text) return
      // 进度行（下载/加载）交给调用方写日志；JSON 事件行自己解析
      if (typeof opts.onLine === 'function') {
        try { opts.onLine(text) } catch { /* 日志失败不影响启动 */ }
      }
      if (text[0] !== '{') return
      let ev
      try { ev = JSON.parse(text) } catch { return }
      if (!ev || typeof ev !== 'object') return
      if (ev.event === 'ready') {
        const port = Number(ev.bound_port) || 0
        if (!(port > 0)) return
        settle(resolve, {
          ok: true,
          child,
          port,
          modelId: String(ev.model_id || ''),
          apiUrl: String(ev.api_url || ''),
          pid: Number(ev.pid) || child.pid,
        })
      } else if (ev.event === 'failed') {
        settle(reject, Object.assign(new Error('strata serve 启动失败（' + String(ev.phase || 'startup') + '）'), {
          code: Number(ev.exit_code) || 6,
          child,
          stderr: stderr.slice(-2000),
        }))
      }
    }

    /**
     * 审计修复：stdout/stderr 的 `data` chunk 边界是任意的。旧实现把每个 chunk 直接
     * split('\n')，一行 JSON 跨两个 chunk 时两半都解析失败，ready 事件就永久丢失
     * （启动等到默认 4 小时超时）。这里按流保存未完成的行，并对 UTF-8 多字节字符也
     * 用同一个 TextDecoder(stream) 解码；退出时再 flush 一次残余。
     */
    const decoders = { out: new TextDecoder('utf-8'), err: new TextDecoder('utf-8') }
    const pending = { out: '', err: '' }
    const emitLine = (line, isErr) => {
      if (!line) return
      if (isErr) {
        // stderr 是给人看的日志（下载/加载），不参与事件解析
        if (typeof opts.onLine === 'function') { try { opts.onLine(String(line).trim()) } catch { /* ignore */ } }
      } else onLine(line)
    }
    const pump = (chunk, isErr) => {
      const key = isErr ? 'err' : 'out'
      let text = ''
      try { text = decoders[key].decode(chunk, { stream: true }) } catch { text = String(chunk) }
      if (!text) return
      if (isErr) stderr = (stderr + text).slice(-8000)
      else stdout = (stdout + text).slice(-8000)
      pending[key] += text
      const lines = pending[key].split(/\r?\n/)
      pending[key] = lines.pop() || ''
      for (const line of lines) emitLine(line, isErr)
    }
    const flushPending = (isErr) => {
      const key = isErr ? 'err' : 'out'
      let tail = pending[key]
      pending[key] = ''
      try { tail += decoders[key].decode() } catch { /* ignore */ }
      if (!tail) return
      for (const line of tail.split(/\r?\n/)) emitLine(line, isErr)
    }
    if (child.stdout) child.stdout.on('data', (c) => pump(c, false))
    if (child.stderr) child.stderr.on('data', (c) => pump(c, true))
    child.on('error', (e) => settle(reject, new Error('strata serve 进程错误：' + ((e && e.message) || e))))
    child.on('exit', (code, signal) => {
      // 最后一行可能没有换行；先交给事件解析，再决定是否 reject。
      flushPending(false)
      flushPending(true)
      if (done) return
      settle(reject, Object.assign(new Error('strata serve 提前退出（code=' + code + (signal ? ' signal=' + signal : '') + '）'), {
        code: code == null ? -1 : code,
        child,
        stderr: stderr.slice(-2000),
      }))
    })
  })
}

/**
 * 停止由本插件启动的 Strata 服务。
 * strata launch --stop --preset <preset>（源码里 _stop_all 会补 launch- 前缀）。
 */
export async function strataStop(launcher, preset, opts = {}) {
  const name = String(preset || '').trim()
  if (!name) return { ok: false, reason: '缺少 preset 名' }
  try {
    const r = await runStrata(launcher, ['launch', '--stop', '--preset', name], {
      timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_STOP_TIMEOUT_MS,
      spawn: opts.spawn,
    })
    // 注意：没有任何服务在跑时 _stop_all 也返回 0，并打印 "Nothing from strata launch is running."
    return { ok: r.code === 0, reason: r.code === 0 ? '' : shortError(r), stdout: r.stdout, stderr: r.stderr }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) }
  }
}

/** strata launch --status --output json → [{name, state, url}] */
export async function strataRunning(launcher, opts = {}) {
  const r = await runStrata(launcher, ['launch', '--status', '--output', 'json'], {
    timeoutMs: 20000,
    spawn: opts.spawn,
  })
  const j = parseLastJson(r.stdout)
  if (!j || j.ok === false) return { ok: false, running: [], reason: shortError(r) }
  const running = (Array.isArray(j.running) ? j.running : []).map((x) => ({
    name: String(x.name || ''),
    state: String(x.state || ''),
    url: String(x.url || ''),
  }))
  return { ok: true, running, reason: '' }
}

/** 只读 telemetry：strata status --url <local> --json */
export async function strataStatus(launcher, url, opts = {}) {
  const r = await runStrata(launcher, ['status', '--url', String(url), '--json'], {
    timeoutMs: 15000,
    spawn: opts.spawn,
  })
  const j = parseLastJson(r.stdout)
  return { ok: r.code === 0 && !!j && j.ok !== false, data: j, reason: r.code === 0 ? '' : shortError(r) }
}

/** 供面板展示的一句话（不启动任何东西） */
export function describeStrataProbe(p) {
  if (!p) return '尚未检测 Strata'
  if (p.available) return 'Strata ' + (p.version || '') + ' 已就绪（' + p.root + '）'
  return p.reason || 'Strata 不可用'
}
