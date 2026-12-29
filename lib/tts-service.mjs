/**
 * 内置紧凑 ONNX/DirectML 语音合成与原声克隆服务（Route A）。
 *
 * 设计目标：
 *   - 零 Python / 零 PyTorch 强依赖，像 llama-server.exe 一样紧凑内置于 `runtimes/tts/`。
 *   - 优先支持 DirectML（通吃 AMD / NVIDIA），也支持 CUDA 与纯 CPU。
 *   - 自动感知单卡 / 双卡环境：
 *       * 双卡：自动避开主模型（如 Strata）所在卡，分流至空闲副卡（DirectML）。
 *       * 单卡：若开启 utilityCpuOnly 省显存策略则退回 CPU，否则按需在 DirectML 上加载并在空闲时卸载。
 *   - 统一挂在 dsh-npu 网关 `POST /v1/audio/speech` 下，兼容 OpenAI TTS 协议，并支持 `ref_audio` / `ref_text` / `language` 跨语种克隆字段。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { canonicalGpuLabel } from './detect.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'

const execFileAsync = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isUncPath(p) {
  return /^(?:\\\\|\/\/)/.test(String(p || '').trim())
}

function isFile(p) {
  const s = String(p || '').trim()
  if (!s || isUncPath(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

function isDir(p) {
  const s = String(p || '').trim()
  if (!s || isUncPath(s)) return false
  try { return fs.statSync(s).isDirectory() } catch { return false }
}

/**
 * 解析当前环境下的 TTS 运行设备（单卡 / 双卡 / CPU）。
 *
 * @param {object} ttsCfg       config.tts
 * @param {Array}  hardwareGpus 探测到的物理 GPU 列表
 * @param {object} config       完整 dsh-npu 配置（用于避让主模型显卡）
 */
export function resolveTtsDevice(ttsCfg = {}, hardwareGpus = [], config = {}) {
  const prefProvider = String(ttsCfg.provider || 'auto').toLowerCase()
  const rawDev = String(ttsCfg.deviceId == null ? '' : ttsCfg.deviceId).trim().toLowerCase()
  const phys = (Array.isArray(hardwareGpus) ? hardwareGpus : [])
    .filter((g) => g && !g.virtual)
    .map((g, i) => ({
      ...g,
      _idx: (g.index != null && Number.isFinite(Number(g.index))) ? Number(g.index) : i,
      _vendor: String(g.vendor || g.name || '').toLowerCase(),
    }))

  const pickProviderFor = (gpu) => {
    if (prefProvider === 'cpu') return 'cpu'
    if (prefProvider === 'cuda' && gpu && /nvidia/.test(gpu._vendor)) return 'cuda'
    return 'dml'
  }

  // 1. 显式指定 CPU
  if (prefProvider === 'cpu' || rawDev === 'cpu') {
    return { provider: 'cpu', deviceId: null, gpuName: '', label: 'CPU', reason: '手动指定纯 CPU' }
  }

  // 2. 显式指定物理卡序号
  if (/^\d+$/.test(rawDev)) {
    const idx = Number(rawDev)
    const gpu = phys.find((g) => g._idx === idx) || phys[idx] || null
    const prov = pickProviderFor(gpu)
    const gpuName = gpu ? (gpu.canonicalName || canonicalGpuLabel(gpu) || String(gpu.displayName || gpu.name || '')) : ''
    return {
      provider: prov,
      deviceId: prov === 'cpu' ? null : idx,
      gpuName,
      label: prov === 'cpu' ? 'CPU' : ('GPU' + idx + (gpuName ? ' · ' + gpuName : '')),
      reason: '手动绑定 GPU' + idx + (prov === 'dml' ? '（DirectML）' : prov === 'cuda' ? '（CUDA）' : ''),
    }
  }

  // 3. 无独立显卡
  if (!phys.length) {
    return { provider: 'cpu', deviceId: null, gpuName: '', label: 'CPU', reason: '未探测到独立显卡' }
  }

  // 4. 双卡 / 多卡自动分流：避开主模型（Strata）占用的显卡
  if (phys.length >= 2) {
    const strataBindRaw = String((config && config.deviceBinding && config.deviceBinding.strata) || '').trim()
    const isStrata = /^strata(?:-|$)/.test(String((config && config.backendPref) || ''))
    let busyIdx = null
    if (/^\d+$/.test(strataBindRaw) && isStrata) {
      busyIdx = Number(strataBindRaw)
    } else if (isStrata) {
      const nv = phys.find((g) => /nvidia/.test(g._vendor))
      if (nv) busyIdx = nv._idx
    }
    const secondary = (busyIdx != null ? phys.find((g) => g._idx !== busyIdx) : null) || phys[0]
    const prov = pickProviderFor(secondary)
    const gpuName = secondary.canonicalName || canonicalGpuLabel(secondary) || String(secondary.displayName || secondary.name || '')
    return {
      provider: prov,
      deviceId: secondary._idx,
      gpuName,
      label: 'GPU' + secondary._idx + (gpuName ? ' · ' + gpuName : ''),
      reason: busyIdx != null ? '双卡自动分流至副卡（避开主模型显存）' : '自动选择可用显卡（DirectML）',
    }
  }

  // 5. 单卡环境
  const single = phys[0]
  const dualUtilCpu = !!(config && config.dualEngine && config.dualEngine.enabled && config.dualEngine.utilityCpuOnly !== false)
  if (dualUtilCpu && prefProvider === 'auto') {
    return { provider: 'cpu', deviceId: null, gpuName: '', label: 'CPU', reason: '单卡省显存策略：自动退回 CPU' }
  }
  const prov = pickProviderFor(single)
  const gpuName = single.canonicalName || canonicalGpuLabel(single) || String(single.displayName || single.name || '')
  return {
    provider: prov,
    deviceId: single._idx,
    gpuName,
    label: 'GPU' + single._idx + (gpuName ? ' · ' + gpuName : ''),
    reason: '单卡 DirectML 按需加载（空闲自动卸载）',
  }
}

export function ttsModelsDir(dataRoot) {
  const root = String(dataRoot || '').trim()
  if (!root) return ''
  return path.join(root, 'Mods', 'TTS')
}

export function asrModelDir(dataRoot) {
  const root = String(dataRoot || '').trim()
  if (!root) return ''
  const candidates = [
    path.join(root, 'Mods', 'ASR', 'SenseVoice-Small-ONNX'),
    path.join(root, 'Mods', 'GGUF', 'ASR', 'SenseVoice-Small-ONNX'),
  ]
  for (const dir of candidates) {
    const hasModel = isFile(path.join(dir, 'model.int8.onnx')) || isFile(path.join(dir, 'model.onnx'))
    const hasTokens = isFile(path.join(dir, 'tokens.txt'))
    if (hasModel && hasTokens) return dir
  }
  return ''
}

/**
 * 扫描 `<dataRoot>/Mods/TTS` 下的 ONNX 语音模型包。
 * 每个子目录至少包含一个 `.onnx` 文件，可选读取 `manifest.json` 补齐名称/家族/克隆能力。
 */
export function scanTtsModels(dataRoot) {
  const root = String(dataRoot || '').trim()
  if (!root) return []
  const candidates = [
    path.join(root, 'Mods', 'TTS'),
    path.join(root, 'Mods', 'GGUF', 'TTS'),
    path.join(root, 'mods', 'tts'),
  ]
  const seenDirs = new Set()
  const out = []

  const walk = (dir, depth, acc) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isFile()) {
        try { acc.size += fs.statSync(full).size } catch { /* ignore */ }
        if (/\.onnx$/i.test(ent.name)) acc.onnxFiles.push(path.relative(acc.root, full).replace(/\\/g, '/'))
      } else if (ent.isDirectory() && depth < 2) {
        walk(full, depth + 1, acc)
      }
    }
  }

  for (const base of candidates) {
    if (!isDir(base)) continue
    let normBase = base
    try { normBase = fs.realpathSync(base).toLowerCase() } catch { /* ignore */ }
    if (seenDirs.has(normBase)) continue
    seenDirs.add(normBase)

    let entries = []
    try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const dir = path.join(base, ent.name)
      let realDir = dir.toLowerCase()
      try { realDir = fs.realpathSync(dir).toLowerCase() } catch { /* ignore */ }
      if (seenDirs.has(realDir)) continue
      seenDirs.add(realDir)

      const acc = { root: dir, onnxFiles: [], size: 0 }
      walk(dir, 0, acc)
      if (!acc.onnxFiles.length) continue
      let manifest = {}
      const manifestPath = path.join(dir, 'manifest.json')
      if (isFile(manifestPath)) {
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) || {} } catch { manifest = {} }
      }
      const lower = (ent.name + ' ' + String(manifest.family || '')).toLowerCase()
      const family = manifest.family || (/cosyvoice/.test(lower) ? 'cosyvoice2'
        : /indextts/.test(lower) ? 'indextts2'
          : /kokoro/.test(lower) ? 'kokoro'
            : /sherpa|vits/.test(lower) ? 'vits' : 'onnx-tts')
      const cloneSupported = manifest.cloneSupported !== undefined
        ? !!manifest.cloneSupported
        : /cosyvoice|indextts|fish|gpt-sovits/.test(lower)
      out.push({
        id: ent.name,
        name: String(manifest.name || ent.name),
        backend: 'onnx-tts',
        family,
        cloneSupported,
        languages: Array.isArray(manifest.languages) ? manifest.languages : ['zh', 'en', 'ja'],
        path: dir,
        size: acc.size,
        onnxFiles: acc.onnxFiles,
        installed: true,
      })
    }
  }
  return out
}

/**
 * 探测紧凑 ONNX TTS 运行时（优先 native exe，其次 onnxruntime-node）。
 */
export function readInstalledOrtVersion(dataRoot = '') {
  if (!dataRoot) return ''
  const sp = path.join(dataRoot, 'runtimes', 'tts', 'venv', 'Lib', 'site-packages')
  let entries = []
  try { entries = fs.readdirSync(sp, { withFileTypes: true }) } catch { return '' }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    if (!/^onnxruntime[-_]directml-.*\.dist-info$/i.test(ent.name)) continue
    const meta = path.join(sp, ent.name, 'METADATA')
    try {
      const text = fs.readFileSync(meta, 'utf8')
      const m = /^Version:\s*([^\r\n]+)/im.exec(text)
      if (m && m[1]) return m[1].trim()
    } catch { /* ignore */ }
  }
  return ''
}

function parsePypiLatestVersion(json) {
  if (json && json.info && typeof json.info.version === 'string' && json.info.version.trim()) {
    return json.info.version.trim()
  }
  if (json && Array.isArray(json.files)) {
    let best = ''
    let bestParts = null
    for (const f of json.files) {
      const name = String((f && f.filename) || '')
      const m = /^onnxruntime[-_]directml-(\d+)\.(\d+)\.(\d+)-/i.exec(name)
      if (!m) continue
      const parts = [Number(m[1]), Number(m[2]), Number(m[3])]
      if (!bestParts
        || parts[0] > bestParts[0]
        || (parts[0] === bestParts[0] && parts[1] > bestParts[1])
        || (parts[0] === bestParts[0] && parts[1] === bestParts[1] && parts[2] > bestParts[2])) {
        bestParts = parts
        best = `${parts[0]}.${parts[1]}.${parts[2]}`
      }
    }
    return best
  }
  return ''
}

export async function fetchTtsLatest({ dataRoot = '', fetchImpl = globalThis.fetch, timeoutMs = 15000, mirror = '', allowLoopbackForTest = false, lookup } = {}) {
  const current = readInstalledOrtVersion(dataRoot)
  const useOfficialOnly = String(mirror || '').trim().toLowerCase() === 'off'
  const sources = useOfficialOnly
    ? [{ url: 'https://pypi.org/pypi/onnxruntime-directml/json', accept: 'application/json' }]
    : [
      { url: 'https://pypi.tuna.tsinghua.edu.cn/simple/onnxruntime-directml/', accept: 'application/vnd.pypi.simple.v1+json' },
      { url: 'https://pypi.org/pypi/onnxruntime-directml/json', accept: 'application/json' },
    ]
  let lastError = ''
  for (const src of sources) {
    try {
      const res = await fetchSafeUrl(
        src.url,
        { headers: { accept: src.accept }, signal: AbortSignal.timeout(timeoutMs) },
        {
          fetch: fetchImpl,
          maxRedirects: 5,
          allowLoopbackForTest,
          ...(lookup ? { lookup } : {}),
        },
      )
      if (!res || !res.ok) {
        lastError = 'PyPI 返回 HTTP ' + (res ? res.status : 'error')
        continue
      }
      const json = await res.json()
      const latest = parsePypiLatestVersion(json)
      if (latest) {
        return { ok: true, current, latest, checkedAt: Date.now(), error: '' }
      }
      lastError = '未解析到最新版本'
    } catch (e) {
      lastError = String((e && e.message) || e)
    }
  }
  return { ok: false, current, latest: '', checkedAt: Date.now(), error: lastError || '无法检查最新版本' }
}

export function detectTtsRuntime(ttsCfg = {}, dataRoot = '') {
  const customExe = String(ttsCfg.runtimeExe || '').trim()
  if (customExe && isFile(customExe)) {
    return { available: true, kind: 'native-exe', exe: customExe, version: '', detail: '自定义原生 TTS 服务' }
  }
  if (dataRoot) {
    const exeCandidates = [
      path.join(dataRoot, 'runtimes', 'tts', 'tts-server.exe'),
      path.join(dataRoot, 'runtimes', 'tts', 'dsh-tts.exe'),
    ]
    for (const p of exeCandidates) {
      if (isFile(p)) return { available: true, kind: 'native-exe', exe: p, version: '', detail: '内置原生 ONNX/DirectML TTS 服务' }
    }
    const venvPy = path.join(dataRoot, 'runtimes', 'tts', 'venv', 'Scripts', 'python.exe')
    const ortDir = path.join(dataRoot, 'runtimes', 'tts', 'venv', 'Lib', 'site-packages', 'onnxruntime')
    const serverScript = path.join(__dirname, 'tts-server.py')
    if (isFile(venvPy) && isDir(ortDir) && isFile(serverScript)) {
      const version = readInstalledOrtVersion(dataRoot)
      return {
        available: true,
        kind: 'onnx-venv',
        exe: venvPy,
        serverScript,
        version,
        detail: '轻量 ONNX Runtime DirectML 环境（无 PyTorch）',
      }
    }
  }
  try {
    const resolved = require.resolve('onnxruntime-node')
    if (resolved) return { available: true, kind: 'onnxruntime-node', exe: '', version: '', detail: 'onnxruntime-node 可用' }
  } catch { /* optional */ }
  return { available: false, kind: 'none', exe: '', version: '', detail: '尚未安装 ONNX DirectML 运行时，可在「推理引擎与更新」一键安装' }
}

function findHostPython() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const pyBase = path.join(localAppData, 'Programs', 'Python')
  const candidates = [
    [path.join(pyBase, 'Python312', 'python.exe'), []],
    [path.join(pyBase, 'Python311', 'python.exe'), []],
    [path.join(pyBase, 'Python310', 'python.exe'), []],
    ['python', []],
    ['py', ['-3.12']],
    ['py', ['-3.11']],
    ['py', ['-3.10']],
  ]
  for (const [cmd, pre] of candidates) {
    try {
      const r = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
      if (r.status === 0 && /Python 3\.(10|11|12|13)/.test(`${r.stdout || ''}${r.stderr || ''}`)) {
        return { cmd, pre }
      }
    } catch { /* next */ }
  }
  return null
}

function makeError(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}

export function createTtsService({ getConfig, getHardware, mediaTools = null, getMediaTools = null, onInstallComplete = null, log = () => {} }) {
  let proc = null
  let port = 0
  let loadedKey = ''
  let lastError = ''
  let idleTimer = null
  // 独立 CPU 轻量 ASR 进程：避免开实时字幕时顺带拉起 TTS GPU 模型占用显存
  let asrProc = null
  let asrPort = 0
  let asrLoadedKey = ''
  let asrIdleTimer = null
  let inFlight = 0
  let asrInFlight = 0
  let startPromise = null
  let startKey = ''
  let pendingStartWaiters = 0
  let startCommitted = false
  let asrStartPromise = null
  let asrStartKey = ''
  let asrPendingStartWaiters = 0
  let asrStartCommitted = false
  let readyFlag = false
  let asrReadyFlag = false
  let stopGen = 0
  let asrStopGen = 0
  const installState = { state: 'idle', phase: '', phaseLabel: '', percent: null, line: '', error: '', at: 0 }

  const setInstallState = (patch) => {
    Object.assign(installState, patch, { at: Date.now() })
  }

  const resetInstallState = () => {
    if (installState.state === 'running') return false
    setInstallState({ state: 'idle', phase: '', phaseLabel: '', percent: null, line: '', error: '' })
    return true
  }

  const clearIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
  }

  const clearAsrIdle = () => {
    if (asrIdleTimer) { clearTimeout(asrIdleTimer); asrIdleTimer = null }
  }

  const stop = async () => {
    stopGen += 1
    clearIdle()
    readyFlag = false
    const p = proc
    proc = null
    port = 0
    loadedKey = ''
    if (!p) return { ok: true, stopped: false }
    if (p.exitCode !== null || p.signalCode !== null) return { ok: true, stopped: true }
    try { p.kill() } catch { /* ignore */ }
    if (p.exitCode === null && p.signalCode === null) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* ignore */ } resolve() }, 2500)
        if (typeof t.unref === 'function') t.unref()
        p.once('exit', () => { clearTimeout(t); resolve() })
      })
    }
    return { ok: true, stopped: true }
  }

  const stopAsr = async () => {
    asrStopGen += 1
    clearAsrIdle()
    asrReadyFlag = false
    const p = asrProc
    asrProc = null
    asrPort = 0
    asrLoadedKey = ''
    if (!p) return { ok: true, stopped: false }
    if (p.exitCode !== null || p.signalCode !== null) return { ok: true, stopped: true }
    try { p.kill() } catch { /* ignore */ }
    if (p.exitCode === null && p.signalCode === null) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* ignore */ } resolve() }, 2500)
        if (typeof t.unref === 'function') t.unref()
        p.once('exit', () => { clearTimeout(t); resolve() })
      })
    }
    return { ok: true, stopped: true }
  }

  const armIdle = (idleSec, keepLoaded = false) => {
    clearIdle()
    if (keepLoaded) return
    const sec = Number(idleSec) || 0
    if (sec <= 0) return
    idleTimer = setTimeout(() => {
      if (inFlight > 0 || startPromise) return
      log(`[tts] 空闲 ${sec}s，自动卸载 TTS 进程以释放显存`)
      stop().catch(() => {})
    }, sec * 1000)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  const armAsrIdle = (idleSec) => {
    clearAsrIdle()
    const sec = Number(idleSec) > 0 ? Number(idleSec) : 300
    asrIdleTimer = setTimeout(() => {
      if (asrInFlight > 0 || asrStartPromise) return
      log(`[asr] 空闲 ${sec}s，自动卸载 CPU 语音识别进程以释放内存`)
      stopAsr().catch(() => {})
    }, sec * 1000)
    if (typeof asrIdleTimer.unref === 'function') asrIdleTimer.unref()
  }

  const status = () => {
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    const ttsCfg = c.tts || {}
    const hw = (typeof getHardware === 'function' ? getHardware() : null) || null
    const hwGpus = hw && Array.isArray(hw.gpus) ? hw.gpus : []
    const dir = ttsModelsDir(c.dataRoot)
    const asrDir = asrModelDir(c.dataRoot)
    const models = scanTtsModels(c.dataRoot)
    const runtime = detectTtsRuntime(ttsCfg, c.dataRoot)
    const asrAvailable = !!(asrDir && runtime.available && runtime.kind === 'onnx-venv')
    const resolvedDevice = resolveTtsDevice(ttsCfg, hwGpus, c)
    const activeModel = models.find((m) => m.id === ttsCfg.model || m.path === ttsCfg.model) || models[0] || null
    const running = !!(proc && proc.exitCode === null)
    const asrRunning = !!(asrProc && asrProc.exitCode === null)
    const state = !ttsCfg.enabled ? 'disabled'
      : running ? 'ready'
        : !runtime.available ? 'needs-runtime'
          : !models.length ? 'needs-model'
            : 'standby'
    return {
      enabled: !!ttsCfg.enabled,
      state,
      provider: String(ttsCfg.provider || 'auto'),
      deviceId: String(ttsCfg.deviceId || ''),
      resolvedDevice,
      activeModel,
      models,
      modelsDir: dir,
      asrDir,
      asrAvailable,
      asrRunning,
      asrBusy: asrInFlight > 0,
      runtime,
      running,
      busy: inFlight > 0,
      endpoint: '/v1/audio/speech',
      idleSec: Number(ttsCfg.idleSec) || 0,
      lastError,
      install: { ...installState },
    }
  }

  const installRuntime = () => {
    if (installState.state === 'running') {
      return { started: false, alreadyRunning: true, install: { ...installState } }
    }
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    const root = String(c.dataRoot || '').trim()
    if (!root) {
      const msg = '尚未配置数据目录 dataRoot'
      setInstallState({ state: 'error', phase: 'error', phaseLabel: 'ONNX TTS 安装/更新失败', percent: null, line: msg, error: msg })
      return { started: false, error: msg, install: { ...installState } }
    }
    const py = findHostPython()
    if (!py) {
      const msg = '未检测到 Python 3.10–3.12，请先安装 Python 后重试'
      setInstallState({ state: 'error', phase: 'error', phaseLabel: 'ONNX TTS 安装/更新失败', percent: null, line: msg, error: msg })
      return { started: false, error: msg, install: { ...installState } }
    }
    const ttsDir = path.join(root, 'runtimes', 'tts')
    const venvDir = path.join(ttsDir, 'venv')
    const venvPy = path.join(venvDir, 'Scripts', 'python.exe')
    fs.mkdirSync(ttsDir, { recursive: true })

    setInstallState({
      state: 'running',
      phase: 'starting',
      phaseLabel: '正在准备轻量 ONNX Runtime DirectML 环境（无 PyTorch）…',
      percent: 5,
      line: '正在准备轻量 ONNX Runtime DirectML 环境（无 PyTorch）…',
      error: '',
    })

    const runStep = (cmd, args) => new Promise((resolve) => {
      const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const onData = (buf) => {
        const lines = String(buf || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        if (lines.length) {
          installState.line = lines[lines.length - 1].slice(0, 180)
          installState.at = Date.now()
        }
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.once('error', (err) => resolve({ code: 1, err: String(err.message || err) }))
      child.once('exit', (code) => resolve({ code: code == null ? 1 : code }))
    })

    Promise.resolve().then(async () => {
      await stop().catch(() => {})
      await stopAsr().catch(() => {})
      if (!isFile(venvPy)) {
        setInstallState({ phase: 'venv', phaseLabel: '正在创建独立虚拟环境 runtimes/tts/venv …', percent: 15, line: '正在创建独立虚拟环境 runtimes/tts/venv …' })
        const v = await runStep(py.cmd, [...py.pre, '-m', 'venv', venvDir])
        if (v.code !== 0 || !isFile(venvPy)) {
          throw new Error('创建 venv 失败' + (v.err ? '：' + v.err : ''))
        }
      }
      setInstallState({ phase: 'pip', phaseLabel: '正在安装 onnxruntime-directml 与 index-tts-2.5-onnx…', percent: 45, line: '正在安装 onnxruntime-directml 与 index-tts-2.5-onnx（约 150 MB）…' })
      let pip = await runStep(venvPy, [
        '-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check',
        '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
        'onnxruntime-directml', 'index-tts-2.5-onnx',
      ])
      if (pip.code !== 0) {
        installState.line = '镜像安装失败，切换官方源重试…'
        pip = await runStep(venvPy, [
          '-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check',
          'onnxruntime-directml', 'index-tts-2.5-onnx',
        ])
      }
      if (pip.code !== 0) throw new Error('pip 安装失败：' + installState.line)
      // index-tts-2.5-onnx 会拉入 CPU 版 onnxruntime 覆盖 directml 命名空间，卸载 CPU 版并重装 directml
      setInstallState({ phase: 'directml', phaseLabel: '正在激活 DirectML GPU 加速后端…', percent: 80, line: '正在激活 DirectML GPU 加速后端…' })
      await runStep(venvPy, ['-m', 'pip', 'uninstall', '-y', 'onnxruntime'])
      let dml = await runStep(venvPy, [
        '-m', 'pip', 'install', '--force-reinstall', '--no-deps', '--disable-pip-version-check',
        '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
        'onnxruntime-directml',
      ])
      if (dml.code !== 0) {
        installState.line = '镜像重装失败，切换官方源重试 onnxruntime-directml…'
        dml = await runStep(venvPy, [
          '-m', 'pip', 'install', '--force-reinstall', '--no-deps', '--disable-pip-version-check',
          'onnxruntime-directml',
        ])
      }
      if (dml.code !== 0) {
        throw new Error('重装 onnxruntime-directml 失败' + (dml.err ? '：' + dml.err : ''))
      }
      setInstallState({
        state: 'done',
        phase: 'done',
        phaseLabel: 'ONNX Runtime DirectML 运行时已就绪！',
        percent: 100,
        line: 'ONNX Runtime DirectML 运行时已就绪！',
        error: '',
      })
      log('[tts] ONNX Runtime DirectML 运行时安装完成')
      if (typeof onInstallComplete === 'function') {
        Promise.resolve(onInstallComplete()).catch(() => {})
      }
    }).catch((e) => {
      const msg = String((e && e.message) || e)
      setInstallState({
        state: 'error',
        phase: 'error',
        phaseLabel: 'ONNX TTS 安装/更新失败',
        percent: null,
        line: msg,
        error: msg,
      })
      log('[tts] 运行时安装失败：' + msg)
    })

    return { started: true, install: { ...installState } }
  }

  const ensureNative = async (st, ttsCfg, runOpts = {}) => {
    const modelPath = (st.activeModel && st.activeModel.path) ? st.activeModel.path : ''
    if (!modelPath) {
      throw makeError(503, '尚未检测到可用的 TTS 模型目录')
    }
    const demoteWarm = !!(runOpts && runOpts.placement && runOpts.placement.tier === 'warm')
    const effectiveProvider = demoteWarm ? 'cpu' : st.resolvedDevice.provider
    const effectiveDeviceId = demoteWarm ? null : st.resolvedDevice.deviceId
    if (demoteWarm && st.resolvedDevice.provider !== 'cpu') {
      try { log('[tts] 热层显存紧张，已按统一运行池调度降级至温层 CPU/RAM 运行') } catch { /* ignore */ }
    }
    const key = `${st.runtime.exe}|${modelPath}|${effectiveProvider}|${effectiveDeviceId}`
    if (readyFlag && proc && proc.exitCode === null && port > 0 && loadedKey === key) {
      inFlight += 1
      return port
    }
    while (startPromise) {
      if (startKey === key && !startCommitted) {
        pendingStartWaiters += 1
        return startPromise
      }
      try { await startPromise } catch { /* 切换配置：等待上一个启动结束再重启 */ }
      if (readyFlag && proc && proc.exitCode === null && port > 0 && loadedKey === key) {
        inFlight += 1
        return port
      }
    }
    startCommitted = false
    pendingStartWaiters = 1
    const task = (async () => {
      if (inFlight > 0) {
        const waitDeadline = Date.now() + 5000
        while (inFlight > 0 && Date.now() < waitDeadline) {
          await sleep(100)
        }
        if (inFlight > 0) {
          throw makeError(503, 'TTS 引擎正在处理其他请求，请稍后重试')
        }
      }
      await stop()
      const myGen = stopGen
      const nextPort = await freePort()
      if (stopGen !== myGen) throw makeError(499, 'TTS 启动已被停止取消')
      const args = [
        ...(st.runtime.kind === 'onnx-venv' ? [st.runtime.serverScript] : []),
        '--host', '127.0.0.1',
        '--port', String(nextPort),
        '--model-dir', modelPath,
        '--provider', effectiveProvider,
      ]
      if (effectiveDeviceId != null) {
        args.push('--device-id', String(effectiveDeviceId))
      }
      if (ttsCfg.sampleRate) args.push('--sample-rate', String(ttsCfg.sampleRate))

      let stderrTail = ''
      let spawnErr = null
      const child = spawn(st.runtime.exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      child.once('error', (err) => {
        spawnErr = err
      })
      child.stderr.on('data', (chunk) => {
        stderrTail += chunk.toString('utf8')
        if (stderrTail.length > 4096) stderrTail = stderrTail.slice(-2048)
      })
      child.once('exit', () => {
        if (proc === child) { proc = null; port = 0; loadedKey = ''; readyFlag = false; clearIdle() }
      })
      if (stopGen !== myGen) {
        try { child.kill() } catch { /* ignore */ }
        throw makeError(499, 'TTS 启动已被停止取消')
      }
      proc = child

      const deadline = Date.now() + 60000
      while (Date.now() < deadline) {
        if (stopGen !== myGen) {
          try { child.kill() } catch { /* ignore */ }
          throw makeError(499, 'TTS 启动已被停止取消')
        }
        if (spawnErr) {
          const msg = `TTS 运行时启动失败：${spawnErr.message || spawnErr}`
          lastError = msg
          await stop()
          throw makeError(503, msg)
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const exitInfo = child.exitCode !== null ? `code=${child.exitCode}` : `signal=${child.signalCode}`
          const msg = `TTS 运行时提前退出 (${exitInfo})${stderrTail ? '：' + stderrTail.slice(-240) : ''}`
          lastError = msg
          await stop()
          throw makeError(503, msg)
        }
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/health`, { signal: AbortSignal.timeout(1200) })
          if (stopGen !== myGen) {
            try { child.kill() } catch { /* ignore */ }
            throw makeError(499, 'TTS 启动已被停止取消')
          }
          if (r.ok) {
            port = nextPort
            loadedKey = key
            readyFlag = true
            lastError = ''
            startCommitted = true
            inFlight += pendingStartWaiters
            pendingStartWaiters = 0
            return nextPort
          }
        } catch (e) { if (e && e.status === 499) throw e }
        await sleep(250)
      }
      lastError = 'TTS 运行时启动超时'
      await stop()
      throw makeError(504, lastError)
    })()
    startPromise = task
    startKey = key
    try {
      return await task
    } catch (e) {
      if (startPromise === task) pendingStartWaiters = 0
      throw e
    } finally {
      if (startPromise === task) { startPromise = null; startKey = ''; pendingStartWaiters = 0; startCommitted = false }
    }
  }

  const handleSpeech = async (body = {}, runOpts = {}) => {
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    const ttsCfg = c.tts || {}
    const input = String(body.input || '').trim()
    if (!input) throw makeError(400, '缺少必填参数 input（要合成的文本）')
    if (!ttsCfg.enabled) {
      throw makeError(503, '内置语音合成（ONNX TTS）尚未启用：请在「设置 → 显卡与设备 → 语音合成与原声克隆」中开启。')
    }
    const st = status()
    if (!st.runtime.available) {
      throw makeError(503, `未检测到内置 ONNX/DirectML TTS 运行时（请放置到 ${path.join(c.dataRoot || '', 'runtimes', 'tts', 'tts-server.exe')}）。`)
    }
    if (!st.activeModel) {
      throw makeError(503, `尚未在 ${st.modelsDir || 'Mods/TTS'} 中检测到 ONNX 语音模型包（如 CosyVoice2 / IndexTTS-2 ONNX）。`)
    }
    if (st.runtime.kind !== 'native-exe' && st.runtime.kind !== 'onnx-venv') {
      throw makeError(503, '检测到 onnxruntime-node，但尚未接入对应模型包推理管线（请在「推理引擎与更新」一键安装 ONNX DirectML 运行时）。')
    }

    if (runOpts && runOpts.signal && runOpts.signal.aborted) {
      throw makeError(499, '已取消')
    }
    clearIdle()
    const p = await ensureNative(st, ttsCfg, runOpts)
    clearIdle()
    try {
      const payload = {
        input,
        model: st.activeModel.id,
        voice: body.voice || 'default',
        speed: Number(body.speed) || Number(ttsCfg.speed) || 1.0,
        response_format: body.response_format || 'wav',
        ...(body.n_timesteps != null ? { n_timesteps: Number(body.n_timesteps) } : {}),
        ...(body.chunk_tokens != null ? { chunk_tokens: Number(body.chunk_tokens) } : {}),
        ...(body.ref_audio ? { ref_audio: body.ref_audio } : {}),
        ...(body.ref_text ? { ref_text: body.ref_text } : {}),
        ...(body.language ? { language: body.language } : {}),
      }
      const reqSignal = (runOpts && runOpts.signal)
        ? AbortSignal.any([AbortSignal.timeout(120000), runOpts.signal])
        : AbortSignal.timeout(120000)
      const r = await fetch(`http://127.0.0.1:${p}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: reqSignal,
      })
      const buf = Buffer.from(await r.arrayBuffer())
      if (!r.ok) {
        lastError = buf.toString('utf8').slice(0, 300)
        throw makeError(r.status || 502, lastError || `TTS 上游返回 ${r.status}`)
      }
      lastError = ''
      return {
        status: 200,
        contentType: r.headers.get('content-type') || 'audio/wav',
        body: buf,
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      if (inFlight === 0) armIdle(ttsCfg.idleSec, !!ttsCfg.keepLoaded)
    }
  }

  const handleSpeechStream = async (body = {}, res, runOpts = {}) => {
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    const ttsCfg = c.tts || {}
    const input = String(body.input || '').trim()
    if (!input) throw makeError(400, '缺少必填参数 input（要合成的文本）')
    if (!ttsCfg.enabled) {
      throw makeError(503, '内置语音合成（ONNX TTS）尚未启用：请在「设置 → 显卡与设备 → 语音合成与原声克隆」中开启。')
    }
    const st = status()
    if (!st.runtime.available) {
      throw makeError(503, `未检测到内置 ONNX/DirectML TTS 运行时（请放置到 ${path.join(c.dataRoot || '', 'runtimes', 'tts', 'tts-server.exe')}）。`)
    }
    if (!st.activeModel) {
      throw makeError(503, `尚未在 ${st.modelsDir || 'Mods/TTS'} 中检测到 ONNX 语音模型包（如 CosyVoice3 / IndexTTS-2 ONNX）。`)
    }
    if (st.runtime.kind !== 'native-exe' && st.runtime.kind !== 'onnx-venv') {
      throw makeError(503, '检测到 onnxruntime-node，但尚未接入对应模型包推理管线（请在「推理引擎与更新」一键安装 ONNX DirectML 运行时）。')
    }

    if (runOpts && runOpts.signal && runOpts.signal.aborted) {
      const err = makeError(499, 'TTS 流式合成已取消')
      err.name = 'AbortError'
      throw err
    }
    clearIdle()
    const p = await ensureNative(st, ttsCfg, runOpts)
    clearIdle()
    try {
      const payloadStr = JSON.stringify({
        input,
        model: st.activeModel.id,
        voice: body.voice || 'default',
        speed: Number(body.speed) || Number(ttsCfg.speed) || 1.0,
        response_format: body.response_format || 'wav',
        stream: true,
        ...(body.n_timesteps != null ? { n_timesteps: Number(body.n_timesteps) } : {}),
        ...(body.chunk_tokens != null ? { chunk_tokens: Number(body.chunk_tokens) } : {}),
        ...(body.ref_audio ? { ref_audio: body.ref_audio } : {}),
        ...(body.ref_text ? { ref_text: body.ref_text } : {}),
        ...(body.language ? { language: body.language } : {}),
      })
      const payloadBuf = Buffer.from(payloadStr, 'utf8')

      const signal = runOpts && runOpts.signal
      if (signal && signal.aborted) {
        const err = makeError(499, 'TTS 流式合成已取消')
        err.name = 'AbortError'
        throw err
      }
      await new Promise((resolve, reject) => {
        let settled = false
        const cleanup = () => {
          if (signal) signal.removeEventListener('abort', onAbort)
        }
        const doneOk = () => { if (!settled) { settled = true; cleanup(); resolve() } }
        const doneErr = (err) => { if (!settled) { settled = true; cleanup(); reject(err) } }
        const req = http.request({
          host: '127.0.0.1',
          port: p,
          path: '/v1/audio/speech',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': payloadBuf.length,
          },
          timeout: 120000,
        }, (upRes) => {
          const code = upRes.statusCode || 502
          if (code >= 400) {
            const errChunks = []
            upRes.on('data', (d) => errChunks.push(d))
            upRes.on('end', () => {
              const msg = Buffer.concat(errChunks).toString('utf8').slice(0, 300)
              lastError = msg
              doneErr(makeError(code, msg || `TTS 上游返回 ${code}`))
            })
            upRes.on('error', (err) => doneErr(makeError(502, `TTS 上游错误：${(err && err.message) || err}`)))
            return
          }
          lastError = ''
          if (!res.headersSent) {
            res.writeHead(200, {
              'content-type': upRes.headers['content-type'] || 'application/x-ndjson; charset=utf-8',
              'cache-control': 'no-cache',
              'x-accel-buffering': 'no',
            })
          }
          upRes.pipe(res)
          upRes.on('end', doneOk)
          upRes.on('error', (err) => {
            lastError = String((err && err.message) || err)
            if (!res.headersSent) doneErr(makeError(502, `TTS 上游流中断：${lastError}`))
            else {
              try { if (!res.destroyed) res.destroy() } catch { /* ignore */ }
              doneOk()
            }
          })
        })
        const onAbort = () => {
          if (!req.destroyed) req.destroy()
          const err = makeError(499, 'TTS 流式合成已取消')
          err.name = 'AbortError'
          doneErr(err)
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true })
        req.on('error', (err) => doneErr(makeError(502, `TTS 流式代理失败：${(err && err.message) || err}`)))
        req.on('timeout', () => {
          req.destroy(new Error('timeout'))
          doneErr(makeError(504, 'TTS 流式合成超时'))
        })
        res.once('close', () => {
          if (!req.destroyed) req.destroy()
          doneOk()
        })
        req.write(payloadBuf)
        req.end()
      })
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      if (inFlight === 0) armIdle(ttsCfg.idleSec, !!ttsCfg.keepLoaded)
    }
  }

  const ensureAsr = async (st) => {
    const asrDir = st.asrDir || ''
    if (!asrDir) {
      throw makeError(503, '尚未检测到可用的 ASR 模型目录')
    }
    const key = `${st.runtime.exe}|asr|${asrDir}`
    if (asrReadyFlag && asrProc && asrProc.exitCode === null && asrPort > 0 && asrLoadedKey === key) {
      asrInFlight += 1
      return asrPort
    }
    while (asrStartPromise) {
      if (asrStartKey === key && !asrStartCommitted) {
        asrPendingStartWaiters += 1
        return asrStartPromise
      }
      try { await asrStartPromise } catch { /* 切换配置：等待上一个启动结束再重启 */ }
      if (asrReadyFlag && asrProc && asrProc.exitCode === null && asrPort > 0 && asrLoadedKey === key) {
        asrInFlight += 1
        return asrPort
      }
    }
    asrStartCommitted = false
    asrPendingStartWaiters = 1
    const task = (async () => {
      if (asrInFlight > 0) {
        const waitDeadline = Date.now() + 5000
        while (asrInFlight > 0 && Date.now() < waitDeadline) {
          await sleep(100)
        }
        if (asrInFlight > 0) {
          throw makeError(503, 'ASR 引擎正在处理其他请求，请稍后重试')
        }
      }
      await stopAsr()
      const myGen = asrStopGen
      const nextPort = await freePort()
      if (asrStopGen !== myGen) throw makeError(499, 'ASR 启动已被停止取消')
      const args = [
        st.runtime.serverScript,
        '--host', '127.0.0.1',
        '--port', String(nextPort),
        '--provider', 'cpu',
        '--asr-dir', asrDir,
      ]
      let stderrTail = ''
      let spawnErr = null
      const child = spawn(st.runtime.exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      child.once('error', (err) => {
        spawnErr = err
      })
      child.stderr.on('data', (chunk) => {
        stderrTail += chunk.toString('utf8')
        if (stderrTail.length > 4096) stderrTail = stderrTail.slice(-2048)
      })
      child.once('exit', () => {
        if (asrProc === child) { asrProc = null; asrPort = 0; asrLoadedKey = ''; asrReadyFlag = false; clearAsrIdle() }
      })
      if (asrStopGen !== myGen) {
        try { child.kill() } catch { /* ignore */ }
        throw makeError(499, 'ASR 启动已被停止取消')
      }
      asrProc = child

      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (asrStopGen !== myGen) {
          try { child.kill() } catch { /* ignore */ }
          throw makeError(499, 'ASR 启动已被停止取消')
        }
        if (spawnErr) {
          const msg = `ASR 运行时启动失败：${spawnErr.message || spawnErr}`
          await stopAsr()
          throw makeError(503, msg)
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const exitInfo = child.exitCode !== null ? `code=${child.exitCode}` : `signal=${child.signalCode}`
          const msg = `ASR 运行时提前退出 (${exitInfo})${stderrTail ? '：' + stderrTail.slice(-240) : ''}`
          await stopAsr()
          throw makeError(503, msg)
        }
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/health`, { signal: AbortSignal.timeout(1200) })
          if (asrStopGen !== myGen) {
            try { child.kill() } catch { /* ignore */ }
            throw makeError(499, 'ASR 启动已被停止取消')
          }
          if (r.ok) {
            asrPort = nextPort
            asrLoadedKey = key
            asrReadyFlag = true
            asrStartCommitted = true
            asrInFlight += asrPendingStartWaiters
            asrPendingStartWaiters = 0
            return nextPort
          }
        } catch (e) { if (e && e.status === 499) throw e }
        await sleep(200)
      }
      await stopAsr()
      throw makeError(504, 'ASR 运行时启动超时')
    })()
    asrStartPromise = task
    asrStartKey = key
    try {
      return await task
    } catch (e) {
      if (asrStartPromise === task) asrPendingStartWaiters = 0
      throw e
    } finally {
      if (asrStartPromise === task) { asrStartPromise = null; asrStartKey = ''; asrPendingStartWaiters = 0; asrStartCommitted = false }
    }
  }

  const handleTranscription = async (body = {}, runOpts = {}) => {
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    const ttsCfg = c.tts || {}
    const signal = runOpts && runOpts.signal
    if (signal && signal.aborted) {
      const err = makeError(499, '语音识别已取消')
      err.name = 'AbortError'
      throw err
    }
    const MAX_ASR_AUDIO_BYTES = 22 * 1024 * 1024
    let audioBase64 = String(body.audio_base64 || body.audio || '').trim()
    if (!audioBase64) throw makeError(400, '缺少必填参数 audio_base64')
    const rawBuf = Buffer.from(audioBase64.includes(',') ? audioBase64.split(',', 2)[1] : audioBase64, 'base64')
    if (rawBuf.length > MAX_ASR_AUDIO_BYTES) {
      throw makeError(413, '音频体积超过上限（最大 22 MB）')
    }
    const isRiffWav = rawBuf.length >= 12 && rawBuf.toString('ascii', 0, 4) === 'RIFF' && rawBuf.toString('ascii', 8, 12) === 'WAVE'
    if (!isRiffWav) {
      const mt = (typeof getMediaTools === 'function' ? getMediaTools() : null) || mediaTools
      const ff = mt && typeof mt.detectFfmpeg === 'function' ? await mt.detectFfmpeg().catch(() => ({ available: false })) : { available: false }
      if (!ff || !ff.available || !ff.exe) {
        throw makeError(400, '当前音频不是标准 RIFF/WAV 格式，且未检测到 ffmpeg（仅 WAV 原生支持，安装 ffmpeg 后可自动转码 MP3/FLAC/M4A/OGG）')
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-asr-'))
      try {
        const inFile = path.join(tmpDir, 'input.audio')
        const outWav = path.join(tmpDir, 'output.wav')
        fs.writeFileSync(inFile, rawBuf)
        await execFileAsync(ff.exe, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', inFile,
          '-ar', '16000', '-ac', '1',
          '-c:a', 'pcm_s16le',
          outWav,
        ], { timeout: 60000, windowsHide: true, ...(signal ? { signal } : {}) })
        if (fs.statSync(outWav).size > MAX_ASR_AUDIO_BYTES) {
          throw makeError(413, '转码后的 WAV 音频超过上限（最大 22 MB，请分段识别）')
        }
        audioBase64 = fs.readFileSync(outWav).toString('base64')
      } catch (e) {
        if (e && e.status === 413) throw e
        if (signal && signal.aborted) {
          const err = makeError(499, '语音识别已取消')
          err.name = 'AbortError'
          throw err
        }
        throw makeError(400, '音频转码失败：' + String((e && e.message) || e).slice(0, 200))
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    const st = status()
    if (!st.runtime.available || st.runtime.kind !== 'onnx-venv') {
      throw makeError(503, '尚未安装内置 ONNX 语音运行时（runtimes/tts/venv）')
    }
    if (!st.asrDir) {
      throw makeError(503, `尚未在 ${path.join(c.dataRoot || '', 'Mods', 'ASR', 'SenseVoice-Small-ONNX')} 中检测到 SenseVoice-Small ONNX 模型`)
    }
    clearAsrIdle()
    const p = await ensureAsr(st)
    clearAsrIdle()
    try {
      const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)
      const r = await fetch(`http://127.0.0.1:${p}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          audio_base64: audioBase64,
          language: body.language || 'auto',
        }),
        signal: fetchSignal,
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) {
        throw makeError(r.status || 502, data.error || `ASR 上游返回 ${r.status}`)
      }
      return data
    } finally {
      asrInFlight = Math.max(0, asrInFlight - 1)
      if (asrInFlight === 0) armAsrIdle(ttsCfg.idleSec)
    }
  }

  return {
    status,
    handleSpeech,
    handleSpeechStream,
    handleTranscription,
    installRuntime,
    resetInstallState,
    stop,
    stopAsr,
    dispose: () => Promise.allSettled([stop(), stopAsr()]),
    modelsDir: () => ttsModelsDir(((typeof getConfig === 'function' ? getConfig() : null) || {}).dataRoot),
  }
}
