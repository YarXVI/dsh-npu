/**
 * 后端挑选：默认只使用已安装的运行时，并确认构建确实提供对应 GPU 设备。
 * 下载必须由调用方显式允许；设备探测不启动推理服务。
 */
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ensureRuntime, installed, RUNTIMES } from './runtimes.mjs'
import { sanitizeExePath } from './config.mjs'
import { runtimeDirName } from './paths.mjs'

const MAX_PROBE_OUT = 512 * 1024

/** 问二进制它能用哪些设备；超时、进程错误或非零退出均拒绝结果。 */
export function probeDevices(exe, opts = {}) {
  return new Promise((resolve, reject) => {
    let out = ''
    let done = false
    let timer
    const finish = (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) return reject(error)
      const devices = []
      let hadBadIndex = false
      for (const line of out.split(/\r?\n/)) {
        // 1.9.44：绑定到不存在的序号时 llama.cpp 会打这一行，必须单独识别，
        // 否则只会看到「(none)」而不知道为什么（见 D-1 注释）。
        if (/Invalid device index .* in (?:GGML_VK_VISIBLE_DEVICES|CUDA_VISIBLE_DEVICES|HIP_VISIBLE_DEVICES)/i.test(line)) {
          hadBadIndex = true
        }
        const m = /^\s*([A-Za-z]+\d+):\s*(.+)$/.exec(line)
        if (m) devices.push(`${m[1]} ${m[2].trim()}`)
      }
      resolve({ devices, raw: out, ok: true, code: 0, hadBadIndex })
    }
    let child
    try {
      child = (opts.spawn || spawn)(exe, ['--list-devices'], {
        cwd: path.dirname(exe),
        windowsHide: true,
        // 1.9.44 修 D-1：探测时必须带上与真正 spawn 相同的绑定环境，
        // 否则「清单里看得见 Vulkan0」与「启动时因绑定越界而 (none)」会自相矛盾。
        ...(opts.env && Object.keys(opts.env).length ? { env: { ...process.env, ...opts.env } } : {}),
      })
    } catch (e) {
      finish(new Error(`设备探测启动失败：${e.message}`, { cause: e }))
      return
    }
    timer = setTimeout(() => {
      finish(new Error(`设备探测超时：${exe}`))
      try { child.kill() } catch { /* ignore */ }
      if (process.platform === 'win32' && child.pid) {
        try { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}) } catch { /* ignore */ }
      }
    }, opts.timeoutMs ?? 20000)
    const appendOut = (c) => {
      if (out.length < MAX_PROBE_OUT) out += c
    }
    child.stdout.on('data', appendOut)
    child.stderr.on('data', appendOut)
    child.on('error', (e) => finish(new Error(`设备探测失败：${e.message}`, { cause: e })))
    // close 在输出流关闭后触发，避免 exit 过早导致设备清单被截断。
    child.on('close', (code, signal) => {
      if (code !== 0 || signal) finish(new Error(`设备探测失败（exit ${code}${signal ? ', ' + signal : ''}）：${out.slice(0, 300)}`))
      else finish()
    })
  })
}

const DEVICE_PATTERNS = {
  'llamacpp-cuda': /^CUDA\d+(?=[:\s]|$)/i,
  'llamacpp-rocm': /^(?:HIP|ROCm)\d+(?=[:\s]|$)/i,
  'llamacpp-vulkan': /^Vulkan\d+(?=[:\s]|$)/i,
}
const isFile = (file) => {
  const s = String(file || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

/**
 * 这条显式路径是不是「插件自己安装出来的构建目录」，且已经失效？
 *
 * 只认 `<runtimeRoot>\<backendId>-b<数字>\<可执行文件名>` 这一种形态：
 * 它是 `runtimes.mjs` 里 `runtimeDir()` 的产物，出现悬空就说明是插件升级/卸载
 * 留下的残迹，插件有权也有责任自愈。用户手填的任何其它路径都不在此列。
 *
 * @param {string} exe 经过 sanitizeExePath 的路径
 * @param {string} id  后端 id（如 llamacpp-vulkan）
 * @param {string} root 运行时根目录（如 <dataRoot>/runtimes）
 */
export function isOwnManagedBuildPath(exe, id, root) {
  if (!exe || !id || !root) return false
  const dir = path.dirname(exe)
  const parent = path.dirname(dir)
  const a = path.resolve(parent)
  const b = path.resolve(String(root))
  if (process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false
  const base = path.basename(dir)
  const re = new RegExp('^' + String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-b\\d+$')
  if (re.test(base)) return true
  const fixedName = runtimeDirName(id)
  return process.platform === 'win32' ? base.toLowerCase() === fixedName.toLowerCase() : base === fixedName
}

/**
 * @param {Array<{id:string,label:string,reason:string}>} plan
 * @param {{root:string, pref?:string, flmExe?:string, llamaExe?:string, allowDownload?:boolean,
 *   probe?:Function, install?:Function, installed?:Function, inject?:object}} opts
 * @returns {Promise<{chosen: object|null, exe: string|null, skipped: Array, devices: string[]}>}
 */
export async function pickBackend(plan, opts = {}) {
  const inject = opts.inject || {}
  const injectedProbe = inject.probeDevices || inject.probe || null
  const install = opts.install || inject.install || ensureRuntime
  const locate = opts.installed || inject.installed || installed
  const exists = opts.isFile || inject.isFile || isFile
  const log = opts.log || (() => {})
  const skipped = []
  /**
   * 1.9.44 修 D-1：**探测必须带上真正启动时会用的设备绑定环境**。
   *
   * 踩坑经过（真机验证）：
   *   - 面板/`prepare()` 调 `probeDevices(exe)` 时不带任何 env，
   *     所以 `--list-devices` 永远看到全部设备（本机 `Vulkan0`）；
   *   - 但 spawn 时 `envForSlot` 会注入 `GGML_VK_VISIBLE_DEVICES=1`；
   *   - 实际效果：`ggml_vulkan: Invalid device index 1 in GGML_VK_VISIBLE_DEVICES.`
   *     → `Available devices: (none)` → 模型加载失败。
   *
   * 于是出现最糟的组合：**检查通过、启动失败**，且报错里只有「(none)」，
   * 用户完全看不出是绑定序号越界。
   *
   * 现在把绑定环境透传给探测，让两者看到同一批设备；
   * 绑定越界时直接报「绑定的设备序号不可用」，而不是含糊的「未检测到 GPU 设备」。
   *
   * 边界：测试/外部注入的 probe 自己管理行为，不替它塞 env（否则既有替身会崩）。
   */
  const probe = opts.probe || injectedProbe
  const bindingEnvOf = (id) => {
    if (typeof opts.envForBackend !== 'function') return undefined
    try { return opts.envForBackend(id) || undefined } catch { return undefined }
  }
  const runProbe = async (exe, id) => {
    if (probe) return probe(exe)
    return probeDevices(exe, { timeoutMs: opts.timeoutMs, env: bindingEnvOf(id) })
  }

  // 手动指定时只试该后端，不能悄悄换成别的。
  const pref = opts.pref && opts.pref !== 'auto' ? opts.pref : ''
  let candidates = plan || []
  if (pref) {
    const hit = candidates.filter((p) => p.id === pref)
    candidates = hit.length ? hit : [{ id: pref, label: pref, reason: '你手动指定的后端' }]
  }
  const choices = candidates.map((item) => {
    const rt = Object.hasOwn(RUNTIMES, item.id) ? RUNTIMES[item.id] : null
    const explicit = item.id === 'flm' ? opts.flmExe : (rt ? opts.llamaExe : '')
    const san = sanitizeExePath(explicit)
    const hasExplicit = explicit != null && explicit !== ''
    /**
     * 1.9.43：显式路径失效时，**只在「插件自己管理的构建目录」这一种情况下**退回已装构建。
     *
     * 背景（对端 测试机 vision 永远 500 的最后一层）：
     *   - 磁盘上装着 `runtimes\llamacpp-vulkan-b12069`（build 12069，实测能加载 LFM3）；
     *   - 配置里 `runtimePaths.llamacpp-vulkan` 却指向**已被删掉的**
     *     `runtimes\llamacpp-vulkan-b11871\llama-server.exe`；
     *   - 旧逻辑看到 hasExplicit 且文件不存在 → 直接 skip，
     *     连「同一后端还有个 b12069」都不看，用户只看到「指定的 llama.cpp 可执行文件不存在」。
     *
     * 为什么边界必须收窄（不能一律自动退回）：
     * 用户手填的错路径是**安全敏感配置**（可能是被劫持的 cmd.exe、UNC、拼错的盘符）。
     * 一律静默退回已装副本，会把「你配错了」掩盖成「一切正常」，这是既有测试
     * `backend-service.test.mjs` 明确守住的行为，不能为了修对端而破坏它。
     *
     * 所以只在**同时满足**下列条件时才算「可自愈的失效」：
     *   1. 路径通过了 sanitizeExePath（不是 UNC / 系统解释器 / 控制字符）；
     *   2. 它就在我们自己的 runtime 根目录下；
     *   3. 它的父目录名严格等于 `<本后端 id>-b<数字>`
     *      ——这正是 `runtimes.mjs` 安装出来的目录命名，说明这条路径**是插件写的**，
     *      不是用户手填的。插件升级/卸载构建后留下的悬空路径，就该由插件自己修。
     * 其它任何形态一律维持原样：报错、不探测、不下载。
     */
    let staleExplicit = ''
    let exe = hasExplicit ? (san.value && exists(san.value) ? san.value : null) : (rt ? locate(opts.root, item.id) : null)
    if (hasExplicit && !exe && rt && isOwnManagedBuildPath(san.value, item.id, opts.root)) {
      const fallback = locate(opts.root, item.id)
      if (fallback) { staleExplicit = san.value; exe = fallback }
    }
    return { item, rt, exe, hasExplicit, staleExplicit, warning: san.warning }
  })
  // 即使显式允许下载，也要先试完已安装的候选，避免为更高排名的缺失构建下载。
  if (opts.allowDownload === true) choices.sort((a, b) => Number(!!b.exe) - Number(!!a.exe))

  for (const choice of choices) {
    const { item, rt, hasExplicit, warning, staleExplicit } = choice
    let { exe } = choice
    if (item.id === 'flm') {
      if (!exe) {
        skipped.push({ id: item.id, reason: warning || '没找到 flm.exe（在面板里填对路径）', needsExternal: true })
        continue
      }
      log(`FLM 可用：${exe}`)
      return { chosen: item, exe, skipped, devices: [] }
    }
    if (!rt) {
      skipped.push({ id: item.id, reason: '不是内置运行时（需要本机已安装）', needsExternal: true })
      continue
    }
    /**
     * 1.9.43：退回到同一后端已装构建时，必须让用户知道「配置里那条路径是废的」，
     * 否则下次又会在别处踩同一个坑。这条 warning 会进 result.skipped 之外的面板提示。
     */
    if (staleExplicit && exe) {
      log(`配置里的 ${item.id} 路径已失效（${staleExplicit}），改用同一后端已安装的构建：${exe}`)
      skipped.push({
        id: item.id,
        reason: `配置里记录的路径已不存在（${staleExplicit}），已自动改用同一后端已安装的构建：${exe}`,
        staleExplicit: true,
        recovered: true,
      })
    }
    if (!exe && (hasExplicit || opts.allowDownload !== true || rt.external)) {
      skipped.push({
        id: item.id,
        reason: warning || (hasExplicit ? '指定的 llama.cpp 可执行文件不存在' : '运行时未安装，请显式安装后重试'),
        needsExternal: true,
      })
      continue
    }
    if (!exe) {
      try {
        const r = await install(item.id, {
          root: opts.root,
          baseUrl: opts.baseUrl,
          onProgress: opts.onProgress,
          log,
        })
        exe = r.exe
        if (!exe) throw new Error('安装未返回可执行路径')
      } catch (e) {
        skipped.push({ id: item.id, reason: '装不上：' + e.message })
        continue
      }
    }
    try {
      const result = await runProbe(exe, item.id)
      if (!result || result.ok === false || result.error || result.timedOut || result.signal ||
          ['code', 'exitCode', 'status'].some((key) => Object.hasOwn(result, key) && result[key] !== 0)) {
        throw new Error('设备探测失败或未正常退出')
      }
      const pattern = DEVICE_PATTERNS[item.id]
      const devices = (Array.isArray(result.devices) ? result.devices : [])
        .filter((device) => typeof device === 'string' && pattern?.test(device.trim()))
      if (!devices.length) {
        /**
         * 1.9.44 修 D-1：区分「真没有卡」和「绑定序号越界」。
         *
         * 旧文案只有「未检测到 GPU 设备」，而序号越界时 llama.cpp 的真实原因是
         * `Invalid device index N in GGML_VK_VISIBLE_DEVICES` + `(none)`，
         * 被吞掉后用户完全不知道该去改绑定，只会怀疑驱动/运行时。
         */
        const bound = bindingEnvOf(item.id) || {}
        const boundText = Object.keys(bound).length
          ? Object.entries(bound).map(([k, v]) => `${k}=${v}`).join(', ')
          : ''
        if (boundText && result.hadBadIndex) {
          throw new Error(
            `绑定的设备序号不可用（${boundText}）：该后端只报告了 ${(result.devices || []).length} 个可用设备。` +
            '请在面板把设备绑定改成「自动」或一个存在的序号'
          )
        }
        throw new Error(boundText
          ? `未检测到 ${item.id} 对应的 GPU 设备（当前绑定 ${boundText}），拒绝降级到 CPU 或使用其他后端设备`
          : `未检测到 ${item.id} 对应的 GPU 设备，拒绝降级到 CPU 或使用其他后端设备`)
      }
      log(`${item.label} 可用设备：${devices.join(' / ')}`)
      return { chosen: item, exe, skipped, devices }
    } catch (e) {
      skipped.push({ id: item.id, reason: e.message || String(e) })
    }
  }
  return { chosen: null, exe: null, skipped, devices: [] }
}

/** 这个运行时是否已经装好（不触发下载） */
export function isInstalled(root, id) {
  return !!installed(root, id)
}
