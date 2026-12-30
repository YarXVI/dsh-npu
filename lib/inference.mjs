import fs from 'node:fs'
import path from 'node:path'
import { publicConfig, canMigrateSlots, normalizeConfig, modelFamilyOfBackend, isStrataBackend, SLOT_DEFAULTS } from './config.mjs'
import { supportsMultiModel } from './capability.mjs'
import { inspectOga, ogaSlot, ogaEnv } from './oga.mjs'
import { installed } from './runtimes.mjs'
import { bindingEnv, alignStrataDeviceBinding } from './devices.mjs'
// 1.9.78：Strata 的探测与路径解析（第六框架）
import { probeStrata, resolveStrataLauncher, strataScanModel } from './strata.mjs'
import { strataModelsDir, legacyStrataModelsDir, legacyLocalStrataModelsDir, runtimesDir } from './paths.mjs'

/**
 * 1.9.123：Strata 模型根目录候选（与 Strata 的 data 布局一致，面板模型库/切换回退共用）。
 * 顺序：用户自定义 strataDataDir → <dataRoot>/Mods/Strata/models（当前）→
 *       <dataRoot>/runtimes/Strata/Strata-data/models（旧）→ %LOCALAPPDATA%\Strata\Strata-data\models。
 */
function strataModelRoots(c) {
  const roots = []
  const custom = String((c && c.strataDataDir) || '').trim()
  if (custom) roots.push(path.join(custom, 'models'))
  const dataRoot = String((c && c.dataRoot) || '').trim()
  if (dataRoot) {
    roots.push(strataModelsDir(dataRoot))
    roots.push(legacyStrataModelsDir(dataRoot))
  }
  const local = String(process.env.LOCALAPPDATA || '').trim()
  if (local) roots.push(legacyLocalStrataModelsDir(local))
  return roots
}

/**
 * 1.9.123：Strata 本地模型清单（面板模型库随框架切换时显示）。
 * 只做只读目录扫描（不调用 Strata/scan），避免状态轮询被 Python 拖慢。
 */
/** 从 Strata 模型目录或文件名派生可读显示名（如 qwen4-35b-a3b · Balanced） */
export function strataModelDisplayName(modelPath) {
  const raw = String(modelPath || '').replace(/[\\/]+$/, '')
  if (!raw || /^(\\\\|\/\/)/.test(raw)) return ''
  const base = path.basename(raw)
  const baseStem = base.replace(/\.(gguf|strata)$/i, '')
  let stat = null
  try { stat = fs.statSync(raw) } catch { /* 路径不存在时按文件名兜底 */ }
  if (stat && stat.isDirectory()) {
    let files = []
    try { files = fs.readdirSync(raw) } catch { return baseStem }
    const mainFile = files.find((n) => /\.strata$/i.test(n) && !/-(MTP|Vision|Loop)\.strata$/i.test(n))
    if (mainFile) {
      const m = mainFile.replace(/\.strata$/i, '').match(/-(Balanced|Compact|Ultra|Lite|Fast|Full|Max|Mini|Pro|Q\d[^.]*|IQ\d[^.]*)(?:-v\d+)?$/i)
      if (m && m[1]) return baseStem + ' · ' + m[1]
    }
    return baseStem
  }
  const m = baseStem.match(/-(Balanced|Compact|Ultra|Lite|Fast|Full|Max|Mini|Pro|Q\d[^.]*|IQ\d[^.]*)(?:-v\d+)?$/i)
  if (m && m[1]) {
    const family = baseStem.slice(0, m.index)
    if (family) return family + ' · ' + m[1]
  }
  return baseStem
}

export function listStrataModels(config) {
  const c = config || {}
  const dataRoot = String(c.dataRoot || '').trim()
  const modsRoot = dataRoot ? strataModelsDir(dataRoot) : ''
  const modsPrefix = modsRoot ? path.resolve(modsRoot).toLowerCase() + path.sep : ''
  const out = []
  const seen = new Set()
  const add = (fullPath, name, fileNames, sizeDir) => {
    const key = path.resolve(fullPath).toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    let bytes = 0
    for (const n of fileNames) {
      try { bytes += fs.statSync(path.join(sizeDir || fullPath, n)).size } catch { /* ignore */ }
    }
    const hasStrata = fileNames.some((n) => /\.strata$/i.test(n))
    const resolved = path.resolve(fullPath).toLowerCase()
    const displayName = strataModelDisplayName(fullPath) || name
    out.push({
      backend: 'strata',
      id: name,
      name: displayName,
      path: fullPath,
      family: name,
      format: hasStrata ? 'Strata' : 'GGUF',
      sizeMB: bytes > 0 ? Math.max(1, Math.round(bytes / 1048576)) : 0,
      source: modsPrefix && resolved.startsWith(modsPrefix) ? 'Mods/Strata' : 'Strata 数据目录',
      installed: true,
    })
  }
  for (const root of strataModelRoots(c)) {
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e || !e.name) continue
      const full = path.join(root, e.name)
      if (typeof e.isDirectory === 'function' && e.isDirectory()) {
        let files = []
        try { files = fs.readdirSync(full) } catch { continue }
        const modelFiles = files.filter((n) => /\.(strata|gguf)$/i.test(n))
        if (!modelFiles.length) continue
        add(full, e.name, modelFiles, full)
      } else if (typeof e.isFile === 'function' && e.isFile() && /\.(strata|gguf)$/i.test(e.name)) {
        add(full, e.name.replace(/\.(strata|gguf)$/i, ''), [e.name], root)
      }
    }
  }
  return out
}

export const INFERENCE_BACKENDS = Object.freeze([
  { id: 'flm', label: 'NPU · FastFlowLM', kind: 'npu' },
  { id: 'llamacpp-vulkan', label: 'GPU · Vulkan', kind: 'gpu' },
  { id: 'llamacpp-rocm', label: 'GPU · ROCm', kind: 'gpu' },
  { id: 'llamacpp-cuda', label: 'GPU · CUDA', kind: 'gpu' },
  { id: 'strata-cuda', label: 'GPU · Strata CUDA', kind: 'gpu' },
  { id: 'strata-hip', label: 'GPU · Strata HIP', kind: 'gpu' },
  { id: 'strata-sycl', label: 'GPU · Strata SYCL', kind: 'gpu' },
  { id: 'amd-hybrid', label: 'AMD 混合 · ONNX Runtime GenAI', kind: 'hybrid' },
])
const known = new Set(INFERENCE_BACKENDS.map((b) => b.id))
/**
 * 1.9.78：按 **id** 取框架标签。
 *
 * 原来 amd-hybrid 的两处直接写 `INFERENCE_BACKENDS[4]` —— 1.9.78 把 strata 插在第 4 位后，
 * 这个下标悄悄指向了 Strata，OGA 的 chosen.label 就变成「GPU · Strata」。
 * 位置会变，id 不会，所以一律按 id 取。
 */
const backendLabel = (id) => (INFERENCE_BACKENDS.find((b) => b.id === id) || {}).label || id
const error = (status, message) => Object.assign(new Error(message), { status })
const clone = (value) => structuredClone(value)
const isFile = (file) => {
  const s = String(file || '')
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

export function selectedBackend(config) {
  if (known.has(config.backendPref)) return config.backendPref
  return (config.slots || []).find((s) => s.enabled !== false && known.has(s.backend))?.backend || 'flm'
}

/** Settings retain all backend profiles; only the selected engine enters the proxy catalog. */
export function activeSlots(config) {
  const id = selectedBackend(config)
  const fam = modelFamilyOfBackend(id)
  const dual = config && config.dualEngine && config.dualEngine.enabled === true && isStrataBackend(id)
  /**
   * 1.9.99：**槽位列表按模型族共享**（用户要求）。
   *
   * llama.cpp 的 cuda / vulkan / rocm 吃的是同一批 GGUF 模型，槽位（用途+模型+参数）
   * 属于「模型列表」，不属于某个运行时。ONNX（OGA）同理。
   * 之前按 `s.backend === id` 精确匹配 + 切换时 migrate 复制，导致同一模型在不同框架下
   * 各有一份槽位：删掉当前框架那份，切回去另一份又出现（用户反复遇到「删了又回来」）。
   *
   * dualEngine（2026-12-23）：当主框架是 Strata 且显式开启 dualEngine.enabled 时，
   * 额外纳入非 chat 角色的 llama.cpp 工具槽位（默认 CPU 模式，不抢 Strata 显存）。
   */
  return (config.slots || []).filter((s) => {
    if (s.enabled === false) return false
    if (s.backend === id) return true
    // V4 统一工作台：显式为单模型指定了有效运行框架（backendPinned: true）时，
    // 不受全局 backendPref 单框架互斥限制，允许跨框架并存并注册到 DSH 模型选择器与代理路由表。
    if (s.backendPinned === true && known.has(s.backend)) return true
    if (!fam) return false
    if (dual && !isStrataBackend(s.backend) && modelFamilyOfBackend(s.backend) === 'gguf') {
      const role = String(s.role || '').trim() || 'chat'
      return role !== 'chat'
    }
    if (isStrataBackend(id) || isStrataBackend(s.backend)) return isStrataBackend(id) && isStrataBackend(s.backend)
    return modelFamilyOfBackend(s.backend) === fam
  })
}

/**
 * 让 llama.cpp 把「实际落卡」证据打出来（**1.9.44 修 C-3**）。
 *
 * 问题：llama.cpp 默认 `verbosity = 3`（info），**不打印**这些行——
 *   `load_tensors: offloaded 33/33 layers to GPU`
 *   `llama_prepare_model_devices: using device CUDA0 (Tesla T10) ...`
 *   `load_tensors: offloading 31 repeating layers to GPU`
 * 而插件的 `parseDeviceEvidence()`（lib/devices.mjs）恰恰只认这些行，
 * 于是面板「实际落卡」在默认配置下**永远是未知**，用户没法确认模型上没上卡。
 *
 * 真机实测（CUDA b12100 + Hy-MT2，同一模型同一参数）：
 *   默认 verbosity=3 → grep 'offload|using device' 命中 0 条
 *   LLAMA_ARG_LOG_VERBOSITY=4 → 命中 4 条（含 offloaded 33/33 layers to GPU）
 *
 * 为什么用环境变量而不是往 args 里塞 `-lv 4`：
 *   1. 用户的 `startup-args.json` 是**用户资产**，插件不该改它；
 *   2. args 由模板决定，塞进去会和用户的显式配置打架，而且 router 模式
 *      的 args 还要过 router 的参数过滤；
 *   3. `LLAMA_ARG_LOG_VERBOSITY` 是 llama.cpp 官方支持的环境变量写法
 *      （`--help` 里明确写了 `(env: LLAMA_ARG_LOG_VERBOSITY)`），
 *      对单进程与 router 两条路径**同时**生效。
 *
 * 用户若自己设了 `LLAMA_ARG_LOG_VERBOSITY`，尊重用户的值（不覆盖）。
 *
 * 只在给 llama.cpp 槽位拼 env 时叠加，**不改变** `envForSlot` 的空绑定契约
 * （`backend-service.test.mjs` / `inference-manager.test.mjs` 守着
 *  「无绑定 → `{}`」，那是安全相关行为，不能为了修可观测性放宽）。
 *
 * @param {string} backend 后端 id
 * @param {Record<string,string>|undefined} baseEnv 已有的绑定环境
 * @returns {Record<string,string>|undefined} 合并后的环境（非 llamacpp 后端原样返回）
 */
export function withEvidenceEnv(backend, baseEnv) {
  if (!(typeof backend === 'string' && backend.startsWith('llamacpp'))) return baseEnv
  const existing = String(process.env.LLAMA_ARG_LOG_VERBOSITY || '').trim()
  return { ...(baseEnv || {}), LLAMA_ARG_LOG_VERBOSITY: existing || '4' }
}

export function createInferenceManager({
  store, service, supervisor, apply, models, log = () => {}, ogaInspect = inspectOga,
  // 审计修复：Strata 探测/扫描改成可注入依赖，让 switchBackend 的回归测试不必真的跑 Python CLI。
  strataProbe = probeStrata, strataScan = strataScanModel, strataLauncher = resolveStrataLauncher,
  // 切换 Strata 变体时读取物理显卡清单，用于把 deviceBinding.strata 对齐到目标厂商的卡。
  getHardware = null,
}) {
  let staged = null
  let lastError = ''
  let ogaState = { ready: false, reason: '尚未检查 OGA 环境' }
  const verified = new Map()
  const preparing = new Map()
  const rememberVerified = (k, v) => {
    if (verified.size >= 64) {
      const oldest = verified.keys().next().value
      if (oldest !== undefined) verified.delete(oldest)
    }
    verified.set(k, v)
  }
  const current = () => staged || store.get()
  // 1.9.78：strataExe 进了 key —— 用户改完 Strata 路径必须让校验缓存失效，
  // 否则还是拿旧路径的探测结果（与 1.9.44 修 R-1 是同一类坑）。
  const keyOf = (c, id) => JSON.stringify([id, c.dataRoot, c.runtimePaths, c.flmExe, c.exePath, c.llamaExe, c.strataExe, c.oga])
  /**
   * 1.9.44 修 R-1（**vision 槽位长期 500 的真正根因**）：
   * 显式 `runtimePaths[id]` 不再无条件压过 `llamaExe`。
   *
   * 旧优先级：`runtimePaths?.[id] || (backendPref===id ? llamaExe : '') || installed(...)`
   *   → `runtimePaths` 里保留的**旧构建**会一直赢，哪怕用户已经手动把
   *     `llamaExe` 换成能跑的新构建。
   *
   * 本机真实配置（就是复现现场）：
   *   runtimePaths['llamacpp-cuda'] = ...\llamacpp-cuda-b11871\llama-server.exe   ← 旧
   *   llamaExe                     = ...\llamacpp-cuda-b12100\llama-server.exe   ← 新
   * 4 个 CUDA 槽位全部解析到 b11871，于是 vision 槽位加载 LFM3-Omni 时：
   *   error loading model: unknown model architecture: 'lfm3'   → exit 1
   * 同一个槽位换成 b12100 → `model loaded` + `/health` 200。
   * 这就是「vision 永远 500」的根因；1.9.43 只修了「路径不存在」的自愈，
   * 没修「路径存在但更旧」。
   *
   * 新优先级（更符合用户直觉：**你亲手填的那个优先**）：
   *   1. `llamaExe`（用户显式指定，最常见也最该被尊重）
   *   2. `runtimePaths[id]`（面板/历史记录）
   *   3. 自动探测已装构建
   *
   * 注意 `backendPref === id` 的旧条件已去掉：`llamaExe` 是**全局单值**，
   * 只有属于同一后端时才有意义，这里按「同后端」判断（见下方 `sameBackend`），
   * 避免把 CUDA 的 exe 塞给 Vulkan 槽位。
   */
  const isUncPath = (p) => /^(\\\\|\/\/)/.test(String(p || '').trim())
  const isFileAt = (f) => {
    if (!f || isUncPath(f)) return false
    try { return fs.statSync(f).isFile() } catch { return false }
  }
  /**
   * llamaExe 是否属于该后端。
   * 第五轮 R5-INF-01：同时认旧命名 `llamacpp-<kind>-b<num>/` 与 1.9.79 固定目录
   * `runtimes/llama-<kind>/llama-server.exe`；旧实现只匹配前者，固定目录的新 exe
   * 被判成别的后端 → 显式 llamaExe 被 runtimePaths 里的旧构建遮蔽。
   */
  const sameBackend = (c, id) => {
    const want = String(id || '').replace(/^llamacpp-/, '')
    const p = String(c.llamaExe || '').replace(/\\/g, '/')
    const m = /llamacpp-([a-z]+)-b\d+/i.exec(p) || /(?:^|\/)llama-([a-z]+)(?:\/|$)/i.exec(p)
    return !!m && m[1].toLowerCase() === want.toLowerCase()
  }
  const executable = (c, id) => {
    if (id === 'amd-hybrid') return c.oga?.pythonExe || ''
    if (id === 'flm') return c.runtimePaths?.flm || c.flmExe || c.exePath || ''
    /**
     * 1.9.78：Strata 的「可执行文件」是它自带的 python。
     * 返回空串表示「没装 / 路径不可用」，与 llama.cpp 的语义一致；
     * 真正 spawn 由 externalService 负责（不走 supervisor 的进程模型）。
     */
    if (isStrataBackend(id)) return strataLauncher(c.strataExe || '', process.env, { dataRoot: c.dataRoot })?.python || ''
    /**
     * 只有 `llamaExe` 存在、属于同一后端时才让它优先。
     * 文件不存在就跳过（否则会把一个死路径排到最前面）。
     */
    if (sameBackend(c, id) && isFileAt(c.llamaExe)) return c.llamaExe
  return c.runtimePaths?.[id] || (c.backendPref === id ? c.llamaExe : '') || installed(runtimesDir(c.dataRoot), id) || ''
  }

  function project(c = current()) {
    const curBackend = selectedBackend(c)
    const curFam = modelFamilyOfBackend(curBackend)
    const dual = c && c.dualEngine && c.dualEngine.enabled === true && isStrataBackend(curBackend)
    const utilBackend = dual ? (String(c.dualEngine.utilityBackend || 'llamacpp-cuda').trim() || 'llamacpp-cuda') : ''
    const utilCpuOnly = dual && c.dualEngine.utilityCpuOnly !== false
    return activeSlots(c).map((raw) => {
      /** 1.9.99：共享槽位的 backend 是族名（llamacpp/amd-hybrid），运行时用当前框架 */
      const isDualUtil = dual && !isStrataBackend(raw.backend) && modelFamilyOfBackend(raw.backend) === 'gguf'
      const slot = isDualUtil
        ? { ...raw, backend: utilBackend, ...(utilCpuOnly ? { cpuOnly: true } : {}) }
        : ((raw.backendPinned === true && known.has(raw.backend))
          ? raw
          : ((curFam && raw.backend !== curBackend
            && modelFamilyOfBackend(raw.backend) === curFam
            && isStrataBackend(raw.backend) === isStrataBackend(curBackend))
            ? { ...raw, backend: curBackend }
            : raw))
      if (slot.backend === 'amd-hybrid') {
        // Rebuild from the persisted OGA paths, not obsolete worker arguments.
        try { return { ...slot, ...ogaSlot(c), id: slot.id } } catch { /* beforeEnsure returns the precise setup error */ }
      }
      const exe = executable(c, slot.backend)
      /**
       * 1.9.20：llama 槽位的 alias 不能用 `slot.model`（完整文件路径）。
       *
       * 历史原因：单进程模式下 alias 只当 `/v1/models` 的展示名，用路径也能跑。
       * 但 router 模式下 alias **就是 INI 段名 = 对外 model id**：
       *   - 段名含 `[` / `]` 会破坏 INI 结构；
       *   - 把 `D:\models\xxx.gguf` 当 API 的 model id 会泄露本机路径；
       *   - 客户端拿到这种 id 也没法在别处复用。
       *
       * 1.9.40 修：**去掉 `slot.name` 这一档兜底**。
       *
       * 用户反馈「每次重启 DSH 的 NPU 插件都会概率出现 LING 3 的调用名
       * 变成文件名」。根因就在原来的写法：
       *
       *     alias =（槽位别名）或（槽位 name）或（模型文件名）  ← 旧写法，已废弃
       *
       * 而 `slot.name` 在 `backend-service.slotFor()` 里的兜底值**就是**
       * 模型文件名主干（`const alias = opts.alias?.trim() ? ... : base`）。
       * 所以「alias 为空 → 用 name → name 是文件名」是一条必然发生的链，
       * 只要那条配置里 alias 缺失（旧配置、清空过输入框、字段被裁剪）。
       *
       * 「概率出现」正是这么来的：取决于该槽位的 alias 还在不在。
       *
       * 新的兜底顺序（全部有语义，不含文件名）：
       *   alias → role（用途名，如 chat/vision）→ id → 'slot'
       *
       * 文件名只在**最后**才用，且必须去扩展名——因为它是对外 model id，
       * 带 `.gguf` 会让客户端配置无法复用。
       */
      const fallbackName = (() => {
        const role = typeof slot.role === 'string' ? slot.role.trim() : ''
        if (role) return role
        const id = String(slot.id || '').trim()
        // id 形如 `chat-llamacpp-cuda`：取用途段比整个 id 可读
        if (id) return id.split('-')[0] || id
        return 'slot'
      })()
      const alias = slot.backend.startsWith('llamacpp')
        ? (String(slot.alias || '').trim()
          || fallbackName
          || path.basename(String(slot.model || '')).replace(/\.gguf$/i, ''))
        : slot.alias
      return { ...slot, exePath: exe, ...(alias ? { alias } : {}) }
    })
  }

  async function prepare(c, id) {
    if (!known.has(id)) throw error(400, '未知推理框架：' + id)
    const key = keyOf(c, id)
    if (preparing.has(key)) return preparing.get(key)
    const task = (async () => {
      if (id === 'amd-hybrid') {
        const state = await ogaInspect(c, { probe: true })
        ogaState = state
        if (!state.ready) throw error(422, state.reason || 'OGA 环境或模型尚未就绪')
        const result = { chosen: { id, label: backendLabel('amd-hybrid') }, exe: c.oga.pythonExe, devices: ['AMD OGA hybrid（实际设备分配由模型包和 AMD 运行库决定）'], skipped: [] }
        rememberVerified(key, result)
        return result
      }
      if (isStrataBackend(id)) {
        const p = await strataProbe(c.strataExe || '', { dataRoot: c.dataRoot })
        if (!p.available) throw error(422, p.reason || 'Strata 不可用（未安装或路径不对）')
        const result = {
          chosen: { id, label: (INFERENCE_BACKENDS.find((b) => b.id === id) || {}).label || 'Strata' },
          exe: p.python,
          devices: [],
          skipped: [],
          version: p.version,
        }
        rememberVerified(key, result)
        return result
      }
      // Preparing a candidate must not replace the currently active service state.
      try {
        const result = await service.prepare(id, { llamaExe: id === 'flm' ? '' : executable(c, id), root: c.dataRoot, flmExe: executable(c, 'flm') })
        if (!result.chosen || result.chosen.id !== id) throw error(422, (result.skipped || []).map((s) => s.reason).join('；') || '所选运行时不可用')
        rememberVerified(key, result)
        return result
      } finally { /* no-op: prepare no longer mutates shared service */ }
    })().finally(() => {
      if (preparing.get(key) === task) preparing.delete(key)
    })
    preparing.set(key, task)
    return task
  }

  async function beforeEnsure(slot) {
    const c = current()
    const cur = selectedBackend(c)
    const curFam = modelFamilyOfBackend(cur)
    const dual = c && c.dualEngine && c.dualEngine.enabled === true && isStrataBackend(cur)
    const utilBackend = dual ? (String(c.dualEngine.utilityBackend || 'llamacpp-cuda').trim() || 'llamacpp-cuda') : ''
    const pinnedValid = slot.backendPinned === true && known.has(slot.backend)
    const allowed = slot.backend === cur || (dual && slot.backend === utilBackend) || pinnedValid
    if (!allowed) throw error(409, '槽位不属于当前推理框架')
    const key = keyOf(c, slot.backend)
    if (!verified.has(key)) await prepare(c, slot.backend)
  }

  /**
   * 1.9.57：为「切框架但没指定模型」找一个合理的默认模型。
   *
   * 背景见 `candidate()` 里的注释：GGUF 模型由四档 llama.cpp 后端共用，
   * 所以从 Vulkan 切到 CUDA 时**不该**要求用户重新选一次模型。
   *
   * 优先级（越靠前越贴合用户意图）：
   *   ① 当前框架 pinned 的模型（`pinned[cur]` = 这个框架上次启动用的）
   *   ② 当前框架里已启用的 LLM 槽位模型
   *   ③ 其它 llama.cpp 框架里已启用的 LLM 槽位模型
   *   ④ 已安装的第一个 GGUF（兜底；文件必须真实存在）
   *
   * 只在**确实拿不到**时返回空串，交给调用方报错。
   *
   * @param {object} c 配置快照
   * @param {string} id 目标框架
   * @returns {Promise<string>}
   */
  function strataModelDirs(c) {
    const out = []
    for (const root of strataModelRoots(c)) {
      let entries = []
      try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (!e || typeof e.isDirectory !== 'function' || !e.isDirectory()) continue
        const dir = path.join(root, e.name)
        if (!out.includes(dir)) out.push(dir)
      }
    }
    return out
  }

  /** 这个目录里有没有 Strata 认的模型文件（.strata / .gguf，只看一层） */
  function hasModelFiles(dir) {
    try { return fs.readdirSync(dir).some((n) => /\.(gguf|strata)$/i.test(n)) } catch { return false }
  }

  async function fallbackModelFor(c, id) {
    const cur = selectedBackend(c)
    const slotModel = (s) => String((s && s.model) || '').trim()

    /**
     * 1.9.79：**Strata 的候选优先来自它自己的数据目录**。
     *
     * 只把 llama.cpp 那套候选（mods 里的 GGUF）搬过来是不够的：本机 mods 里是
     * Ling / LFM / 翻译模型，Strata 一个都不支持 —— 用户点「切到 Strata」会收到
     * 422「Strata 不支持这个模型」，而 Strata 明明已经下好了 Qwen4-35B-A3B。
     * 也就是说面板上那个「自由填写路径」的输入框，用户根本不知道该填什么。
     *
     * 所以这里先扫 Strata 自己的 `models/*`（它下载的模型都在这），
     * 找不到才退回 mods 里的 GGUF（用户手动放进来的受支持模型）。
     */
    if (isStrataBackend(id)) {
      // ① 这个框架上次用的模型（pinned）还在盘上
      const ownPinned = String((c.pinned || {})[id] || (c.pinned || {})['strata'] || '').trim()
      if (ownPinned && !isUncPath(ownPinned) && fs.existsSync(ownPinned)) return ownPinned
      // ② 已有的 strata 槽位模型还在盘上
      const ownSlot = (c.slots || []).find((s) => s && isStrataBackend(s.backend)
        && slotModel(s) && !isUncPath(slotModel(s)) && fs.existsSync(slotModel(s)))
      if (ownSlot) return slotModel(ownSlot)
      // ③ Strata 数据目录里的模型（取第一个含模型文件的 family 目录）
      for (const dir of strataModelDirs(c)) {
        if (hasModelFiles(dir)) {
          log('切换框架 strata 未指定模型 → 采用 Strata 数据目录里的 ' + dir)
          return dir
        }
      }
      // ④ 退回 mods 里已安装的 GGUF（可能正是用户手动放的受支持模型）
      try {
        const catalog = await models()
        const first = (catalog.gguf || []).find((m) => m && m.path && isFile(m.path))
        if (first) return String(first.path)
      } catch { /* 交给调用方报错 */ }
      return ''
    }

    if (String(id).startsWith('llamacpp')) {
      // ① 当前框架 pinned
      const curPinned = String((c.pinned || {})[cur] || '').trim()
      if (curPinned && isFile(service.find(curPinned)?.path || '')) return curPinned
      /**
       * ② / ③ 槽位模型。注意**必须**验证文件真的在盘上——
       * 槽位里可能留着已被删掉的模型路径，直接拿去当默认值会在下一步
       * 变成 422「未找到已安装的 GGUF 模型」，用户看到的是「切不过去」。
       */
      const usable = (c.slots || [])
        .filter((s) => s && String(s.backend || '').startsWith('llamacpp')
          && s.llm !== false && s.enabled !== false && slotModel(s))
        .filter((s) => isFile(service.find(slotModel(s))?.path || ''))
      const sameBackend = usable.find((s) => s.backend === cur)
      if (sameBackend) return slotModel(sameBackend)
      if (usable.length) return slotModel(usable[0])
      // ④ 已安装的第一个 GGUF
      try {
        const catalog = await models()
        const first = (catalog.gguf || []).find((m) => m && m.path && isFile(m.path))
        if (first) return String(first.path)
      } catch { /* 拿不到就交给调用方报错 */ }
      return ''
    }

    if (id === 'flm') {
      try {
        const catalog = await models()
        const first = (catalog.flm || []).find((m) => m && m.installed !== false)
        if (first) return String(first.id || first.name || '')
      } catch { /* ignore */ }
    }
    return ''
  }

  /**
   * 1.9.58：**换框架时把整套槽位迁移过去**（llama.cpp 系之间）。
   *
   * ## 用户实测故障
   *
   * 「切换框架后，模型调用表消失了」。
   *
   * 日志还原（本机 2026-11-05 19:01–19:02）：
   *   19:01:36  切换框架 llamacpp-cuda 未指定模型 → 自动沿用 Ling-3.0   ✅
   *   19:01:37  推理框架已保存：llamacpp-cuda                          ✅ 切换成功
   *   19:02:35  移除槽位 main-llamacpp-cuda（主槽位）                   ← 用户点了「移除」
   *
   * 为什么用户会去点移除：切换**只**跟过去一个 chat 槽位，
   * `memory / translate / vision` 三个角色槽位全留在 Vulkan（显示为「不同框架」）。
   * 于是调用表里出现**两行都叫 chat**（Vulkan 的 + CUDA 的），
   * 用户以为重复了，顺手删掉一个 —— 恰好删掉的是 CUDA 唯一的槽位。
   * 结果 CUDA 变成 0 槽位，调用表空掉。
   *
   * ## 为什么该迁移
   *
   * GGUF 模型由四档 llama.cpp 后端**共用**（面板文案原话）。
   * 用户配好「检索/翻译/识图/对话」四个角色，切框架的意图是**换运行时**，
   * 不是「把这套配置扔掉重配」。只跟一个 chat 过去，等于把多模型配置丢了一半。
   *
   * ## 语义
   *
   * - **只迁移**（clone），原后端的槽位**一个都不动** —— 跨后端持久化是有意设计，
   *   切回去时它们还在，仍然是原样。
   * - 目标后端已有「同模型 + 同用途」的槽位 → 复用，不重复建
   *   （否则同 backend+model 会被归一化规则判重并停用）。
   * - id 把后端后缀换掉（`translate-llamacpp-vulkan` → `translate-llamacpp-cuda`），
   *   冲突时加序号，绝不覆盖既有 id。
   *
   * @param {object} c 配置快照（**原地修改** `c.slots`）
   * @param {string} from 原框架
   * @param {string} to 目标框架
   * @returns {Array<object>} 目标框架上对应的槽位（含复用与新克隆）
   */
  function migrateSlotsBetween(c, from, to) {
    // 双保险：调用方已经判过族，这里再判一次（这个函数将来可能被别处复用）
    if (!canMigrateSlots(from, to)) return []
    const slots = Array.isArray(c.slots) ? c.slots : []
    /**
     * **只在目标框架完全没有槽位时才迁移。**
     *
     * 为什么不无条件按「缺什么补什么」迁移：目标框架上可能已经有用户
     * 自己配过的一整套槽位（甚至是有意为之的旧配置）。往里塞克隆会造成
     * 两个后果：① 调用表里凭空多出几行；② 同模型同用途被判重停用。
     * 「目标为空」才迁移，是唯一不会误伤的规则 ——
     * 而用户报的那个故障恰好就是「CUDA 上 0 槽位」。
     */
    if (slots.some((s) => s && s.backend === to)) return []
    const used = new Set(slots.map((s) => s && s.id).filter(Boolean))
    const src = slots.filter((s) => s && s.backend === from
      && s.enabled !== false && String(s.model || '').trim()
      /**
       * 模型文件必须在盘上。迁移一个「配置里还在、磁盘上已删」的槽位，
       * 会在新的框架里立刻变成一行 stale（加载必失败），等于把历史垃圾搬过去。
       */
      && isFile(service.find(String(s.model).trim())?.path || ''))
    const out = []
    for (const s of src) {
      const model = String(s.model).trim()
      const same = slots.find((t) => t && t.backend === to
        && String(t.model || '').trim() === model
        && String(t.role || '') === String(s.role || ''))
      if (same) { out.push(same); continue }
      // id：把 `-<from>` 后缀换成 `-<to>`；不按这个形状的用「用途-后端」
      const base = String(s.id || '')
      const suffix = '-' + from
      let nextId = base.endsWith(suffix)
        ? base.slice(0, base.length - suffix.length) + '-' + to
        : (String(s.role || '').trim() || 'main') + '-' + to
      let n = 2
      while (used.has(nextId)) { nextId = nextId.replace(/-\d+$/, '') + '-' + n; n += 1 }
      used.add(nextId)
      const clone = { ...s, id: nextId, backend: to }
      slots.push(clone)
      out.push(clone)
    }
    return out
  }

  /**
   * 1.9.79 修：切换框架重建槽位时，这些字段属于**用户配置**，必须从旧槽位继承。
   *
   * 事故现场：目标框架里已经有同模型的槽位时，`migrateSlotsBetween` 会直接返回 []
   * （避免两个同 backend 槽位打架），槽位于是由 `service.slotFor()` 重新构造。
   * 但 1.9.44 D-6 只补了 role/embed/llm/name/alsoServes/contextWindow/idleSec/keepLoaded，
   * 漏掉的正是 1.9.49 / 1.9.70 / 1.9.76 后来加的那批：
   *   - alias（自定义调用名）：用户配的 model id 变回用途名 → 客户端 404；
   *   - tasks（任务勾选）：被清空 → 能力回到 role 默认值；
   *   - extraArgs / preset（模型级启动参数）：被清空 → -ngl / ctx 等调好的参数全没；
   *   - think：回到默认 true（小模型会把预算烧在 reasoning 上）；
   *   - enabled：用户停用的槽位被悄悄重新启用。
   * 这些字段和 role 一样是「用户配置的语义字段」，不是模型自身属性，逐字段继承。
   */
  const CARRY_USER_FIELDS = ['alias', 'think', 'tasks', 'extraArgs', 'preset', 'reusePort', 'enabled', 'disableMmproj', 'disableMtp', 'tablePlacement', 'idleSec', 'keepLoaded', 'backendPinned']
  function carryUserFields(old) {
    const out = {}
    if (!old || typeof old !== 'object') return out
    for (const k of CARRY_USER_FIELDS) {
      if (old[k] !== undefined && old[k] !== null) out[k] = old[k]
    }
    return out
  }

  async function candidate(id, model) {
    const c = clone(store.get())
    /**
     * 1.9.44 修 D-6：`old` 不能盲取「第一个同后端 LLM 槽位」。
     *
     * 原写法 `find(s => s.backend === id && s.llm !== false)` 在多槽位时会永远命中
     * 排在最前面的那个（本机是 vision），随后 `slot.id = old.id` 让新槽位
     * **顶替**了它的身份：id 还是 `vision-llamacpp-vulkan`，
     * 但 role 被 slotFor 重置成 chat、model 换成了新选的模型。
     * 结果是 vision 槽位被静默改造成一个 chat 槽位，用户毫无察觉。
     *
     * 修法：优先匹配「模型选的是同一个」的槽位——
     * 那种情况下才是真正的「换框架不换模型」，复用它的 id/role 才合理。
     * 没有模型能对上时，才退化为取第一个 LLM 槽位（保持旧行为，不破坏既有语义）。
     */
    /**
     * 审计修复：1.9.99 后 llama.cpp 槽位存族名 `llamacpp`，1.9.124 后 Strata 槽位存
     * 具体变体（strata-cuda/hip/sycl）。变体之间切换时只按 `s.backend === id` 找，
     * 永远找不到共享槽位：Strata 因此会复制出一条 main-strata 槽位（单模型变两条）；
     * llama.cpp 则靠后面的 famOthers 分支才没复制。这里对 Strata 放开到同一 family；
     * llama.cpp 保持原来的精确匹配，避免改动 D-9/D-6 已守住的旧语义。
     */
    const sharedStrataFamily = isStrataBackend(id)
    const sameBackendSlots = (c.slots || []).filter((s) => s.llm !== false && (
      s.backend === id || (sharedStrataFamily && isStrataBackend(s.backend))
    ))
    let wantedModel = String(model || '').trim()
    /**
     * 1.9.45 修 D-9：**切回已有框架时绝不能顶替任何既有槽位的身份**。
     *
     * 1.9.44 的 D-6 修复只覆盖了「请求显式带了 model」的场景，漏掉了最常见的
     * 「不带 model，直接用 pinned」这条路径。而这条路径恰恰会踩坑：
     *
     *   wantedModel 为空 → old = sameBackendSlots[0] → 盲取第一个同后端 LLM 槽位
     *
     * 真机复现（本机，2026-11-05）：
     *   Vulkan 有 translate / vision / chat 三个 LLM 槽位，数组第一个是 translate。
     *   1) 切到 ROCm  → 新增 main-llamacpp-rocm（正常）
     *   2) 切回 Vulkan（不带 model）→ wanted = pinned.llamacpp-vulkan = Ling-3.0
     *      old = translate-llamacpp-vulkan
     *      slot = { ...built, id: 'translate-llamacpp-vulkan', role: 'chat',
     *               model: '...Ling-3.0...' }
     *      → translate 槽位被改造成「模型是 Ling-3.0 的 chat 槽位」
     *      → 去重规则发现它与 chat 槽位同 backend+同模型，把它 enabled=false
     *   结果：一次切换，translate 槽位彻底废掉（模型被换 + 被停用），
     *   而 vision 下次切换也会中招——取决于数组顺序。用户毫无察觉。
     *
     * 修法（两处，缺一不可）：
     *
     * ① `old` 只认「模型真正对得上」的槽位。不带 model 时用 **pinned 里的模型**
     *    去匹配，而不是无脑取 [0]。pinned 就是「这个框架上次启动用的模型」，
     *    用它匹配才能找到「同一个身份」的槽位。
     *
     * ② 即使匹配到，也**只在它本来就是这个用途时才复用 id**。若 pinned 的模型
     *    属于 chat 而 [0] 是 translate，说明它们不是同一个槽位，此时必须新建
     *    `main-<backend>` 而不是顶替 translate。
     *
     * 更稳的判据：复用 old 的条件是 `old.model === wanted`（模型一致才算同一身份）。
     */
    const pinnedRaw = String((c.pinned || {})[id] || '').trim()
    /**
     * 2026-12-22 真机：pinned.llamacpp-cuda 还指着已删除的 Ling-3.0（早已没有这个槽位），
     * 点「启动推理」时前端把这个 pinned 当 model 发来 → service.find 找不到 → 422，
     * 明明调用表里 5 个槽位都好好的。对 llama.cpp：pinned 只用作候选，必须还在盘上
     * 或能对上既有槽位；否则忽略它，走 fallbackModelFor 用现有槽位启动。
     * （Strata 的 pinned 可能是自身数据目录的绝对路径，这里不按 mods 的 find 来验。）
     */
    let pinnedOfId = pinnedRaw
    if (pinnedOfId && String(id).startsWith('llamacpp')
        && !sameBackendSlots.some((s) => String(s.model || '').trim() === pinnedOfId)) {
      const pinnedHit = service.find(pinnedOfId)
      if (!pinnedHit || !isFile(pinnedHit.path)) pinnedOfId = ''
    }
    /**
     * 旧版面板的「启动推理」会把 draft.picks[id]（= 已删的 pinned）当显式 model 传来。
     * 如果这个 model 恰好就是当前已失效的 pinned，且同族已有真实槽位，按「沿用槽位启动」
     * 处理，而不是把旧 pinned 当用户新选的模型去 422。用户真正新选的模型不等于旧 pinned，
     * 所以不会吞掉合法的显式选择。
     */
    if (wantedModel && wantedModel === pinnedRaw && !pinnedOfId) {
      const fam = modelFamilyOfBackend(id)
      const hasFamilySlots = (c.slots || []).some((s) => s && s.enabled !== false && s.model
        && modelFamilyOfBackend(s.backend) === fam)
      if (hasFamilySlots) {
        log(`忽略已失效的旧 pinned 模型 ${wantedModel}，改按现有槽位启动`)
        wantedModel = ''
      }
    }
    const matchModel = wantedModel || pinnedOfId
    let old = matchModel
      ? sameBackendSlots.find((s) => String(s.model || '') === matchModel)
      : null
    /**
     * Strata 是单模型框架（capability.mjs）：族里最多一条槽位。切换 cuda→hip 且
     * 没带 model 时，matchModel 为空，必须接着用这一条共享槽位，不能新建。
     * 带了不同的 model 时也复用它（单模型只能有一个），只把模型换成新值。
     */
    if (!old && sharedStrataFamily && sameBackendSlots.length) old = sameBackendSlots[0]
    let slot
    if (id === 'amd-hybrid') {
      slot = ogaSlot(c)
    } else {
      /**
       * 1.9.57 修：**切框架不该要求用户先选模型**。
       *
       * 用户实测反馈：「点击切换框架从 Vulkan 到 CUDA，没有正常生效，
       * 弹窗关闭后还是 Vulkan」。
       *
       * 真机复现：POST /backend {id:'llamacpp-cuda', load:false} →
       *   400 {"message":"请先选择该框架的模型"}
       * 前端拿到 400 → `onFail` 回滚草稿 → 单选又落回 Vulkan。
       * 用户看到的正是「确认了但没切过去」。
       *
       * 为什么这是 bug 而不是「用户没配好」：
       * **GGUF 模型是四档 llama.cpp 后端共用的**（面板文案原话：
       * 「放在 mods 目录的 .gguf 文件，四档 llama.cpp 后端共用」）。
       * 既然模型共用，换运行时就不该要求重新选一次模型 ——
       * LM Studio 这类工具也是「换后端不换模型」的心智模型。
       * 而且 `pinned[新框架]` 天然是空（那个框架还没启动过），
       * 于是**第一次切到任何新框架都必定失败**，这显然不对。
       *
       * 回退顺序（从「最贴合用户意图」到「最后兜底」）：
       *   ① 请求里显式带的 model
       *   ② 该框架 pinned 的模型（上次用它时用的）
       *   ③ 该框架既有槽位里模型相同的那个（换框架不换模型）
       *   ④ **当前正在用的框架的模型** ← 本次新增，覆盖「Vulkan→CUDA」这条路
       *   ⑤ 任意一个已启用的 llama.cpp LLM 槽位的模型
       *   ⑥ 已安装的第一个 GGUF
       * 全都取不到才报错（那时是真没有模型可用，措辞也要说清）。
       */
      let wanted = String(wantedModel || pinnedOfId || old?.model || '').trim()
      if (!wanted) {
        wanted = await fallbackModelFor(c, id)
        if (wanted) {
          log(`切换框架 ${id} 未指定模型 → 自动沿用 ${wanted}（GGUF 由各 llama.cpp 后端共用）`)
        }
      }
      if (!wanted) {
        throw error(400, id === 'flm'
          ? '还没有可用的 FLM 模型：先装好 FastFlowLM（它会自带模型），再切换'
          : '还没有已安装的 GGUF 模型：先把 .gguf 放进 mods 目录（或用「下载 GGUF 模型」），再切换框架')
      }
      if (id === 'flm') {
        const catalog = await models()
        const hit = (catalog.flm || []).find((m) => m.id === wanted && m.installed !== false)
        if (!hit) throw error(422, 'FLM 模型未安装或无法确认：' + wanted)
        slot = { ...(old || {}), id: old?.id || 'main-flm', backend: id, model: wanted, name: hit.name || wanted,
          enabled: true, llm: true, embed: false, alsoServes: [], contextWindow: Math.min(Number(old?.contextWindow) || 8192, Number(hit.ctx) || 8192), idleSec: old?.idleSec ?? SLOT_DEFAULTS.idleSec, keepLoaded: old?.keepLoaded === true }
        // A model change must not keep an old serveModel override.
        if (old?.model !== wanted) delete slot.serveModel
      } else if (isStrataBackend(id)) {
        /**
         * 1.9.78：Strata 与 llama.cpp **同族（GGUF）但不同运行时**。
         *
         * 这里复用 service.slotFor() 只为拿到「模型自己决定」的字段
         * （name / alias / mmproj 推断），随后把 backend 改成 strata、args 清空：
         *   - args 是给 supervisor spawn 用的，而 strata 槽位不 spawn 任何进程；
         *     留着一份 llama-server 的参数只会让面板/排障误以为它在跑 llama.cpp。
         *   - mmproj 有意义：它决定 Strata 是否打开图片 reader。
         */
        /**
         * 1.9.78 修：strata 的模型**不一定在 mods 里**（Strata 自己的下载目录）。
         * 只按 service.find（mods 扫描）解析会让「面板里填了绝对路径」的槽位
         * 在切换框架时凭空消失，报「未找到已安装的 GGUF 模型」——而 addSlot 明明收下了。
         * 这里与 index.js 的 resolveStrataModelPath 保持同一规则：先 mods，再绝对路径。
         */
        // 与 index.js 的 resolveStrataModelPath 同一顺序：**绝对路径优先**，
        // 再去 mods 按名字找（用户显式给的路径不该被同名文件顶掉）
        const abs = String(wanted || '').trim()
        // 只扫一次 mods（service.find 会走磁盘扫描，别在表达式里调两遍）
        const modsHit = service.find(wanted)
        const direct = (abs && !isUncPath(abs) && path.isAbsolute(abs) && fs.existsSync(abs))
          ? abs
          : (modsHit && isFile(modsHit.path) ? modsHit.path : '')
        if (!direct) throw error(422, '未找到已安装的 GGUF 模型：' + wanted)
        /**
         * 1.9.79 修（P0）：这里原来写的是 `{ ...(found || {}), path: direct }`，
         * 而 `found` 在整段代码里**从未声明过** —— 严格模式下直接 ReferenceError。
         * 后果：从「推理框架」切到 Strata 100% 失败，面板只显示 `found is not defined`
         * （异常没有 status，走 500），第六框架从发布起就不可用。
         * 真实的局部变量叫 `modsHit`（上面刚赋值的 service.find 结果）。
         */
        const file = { ...(modsHit || {}), path: direct }
        /**
         * 1.9.78：**切换框架时也要验模型支持性**，不能只靠 addSlot 那一关。
         *
         * 真机流程就是这么绕过校验的：用户从 llama.cpp 切到 Strata，
         * 前端没带 model（还没配过 Strata 的槽位）→ fallback 沿用当前框架的
         * Ling/翻译模型 → 这里 service.find 找得到文件 → 槽位建成功。
         * 然后点「启动」才在 strata launch 里失败，而那时用户已经在等模型加载了。
         *
         * 扫描约 1 秒，切换动作本来就要探测运行时，可接受。
         */
        const launcher = strataLauncher(c.strataExe || '', process.env, { dataRoot: c.dataRoot })
        if (launcher) {
          const scan = await strataScan(launcher, file.path)
          if (!scan.ok) {
            throw error(422, 'Strata 不支持这个模型：' + (scan.reason || '未知原因')
              + '。请先把一个 Strata 支持的模型（Qwen4 / Qwen3.8-Flash-Next / Qwen3.6 / Inkling / Hy4）放进 mods 目录，再切到 Strata；其它 GGUF 请继续用 llama.cpp。')
          }
        }
        const built = service.slotFor('llamacpp-vulkan', file.path, {
          contextWindow: old?.contextWindow || 4096,
          idleSec: old?.idleSec ?? SLOT_DEFAULTS.idleSec,
        })
        slot = {
          ...built,
          // 1.9.79：用户的调用名 / 任务 / 模型级参数不能因为切一次框架就丢（见 carryUserFields）
          ...carryUserFields(old),
          backend: id,
          args: [],
          id: old?.id || 'main-strata',
          role: old?.role ?? built.role,
          embed: old?.embed ?? built.embed,
          llm: old?.llm ?? built.llm,
          name: old?.name ?? built.name,
          ...(old?.alsoServes !== undefined ? { alsoServes: old.alsoServes } : {}),
          ...(old?.contextWindow !== undefined ? { contextWindow: old.contextWindow } : {}),
          ...(old?.idleSec !== undefined ? { idleSec: old.idleSec } : {}),
          ...(old?.keepLoaded !== undefined ? { keepLoaded: old.keepLoaded } : {}),
        }
      } else {
        const file = service.find(wanted)
        if (!file || !isFile(file.path)) throw error(422, '未找到已安装的 GGUF 模型：' + wanted)
        /**
         * 1.9.44 修 D-6：`slotFor()` 会把 `role` 硬编码成 `'chat'`、`name` 用文件名主干、
         * `embed` 用文件名正则推断。`candidate()` 重建槽位时只继承了 `id`，
         * 于是**切换后端会把原有角色槽位全降级成 chat**。
         *
         * 真实故障（本机 2026-11-05）：
         *   切到 ROCm 再切回 Vulkan 之后，
         *     vision-llamacpp-vulkan  role 由 'vision' → 'chat'
         *     model  由 LFM3-Omni-2B → Ling-3.0-tiny
         *   vision 槽位彻底废掉，且没有任何报错——静默数据损坏，最坏的一种。
         *
         * 修法：以 `old`（同后端的既有 LLM 槽位）为基底，只让 slotFor 补
         * 「模型自己决定」的字段（model / name / alias / args / mmproj 等），
         * 用户配置的语义字段（role / embed / llm / alsoServes / contextWindow / idleSec）
         * 必须从 old 继承。
         * 注意顺序：`...slot` 在前、语义字段在后覆盖，否则等于没修。
         */
        const built = service.slotFor(id, file.path, {
          contextWindow: old?.contextWindow || 4096,
          idleSec: old?.idleSec ?? SLOT_DEFAULTS.idleSec,
        })
        slot = {
          ...built,
          // 1.9.79：alias / tasks / extraArgs / preset / think / reusePort / enabled 同样要继承
          ...carryUserFields(old),
          id: old?.id || 'main-' + id,
          // 语义字段：有旧值就保留，没有才用 slotFor 的推断值
          role: old?.role ?? built.role,
          embed: old?.embed ?? built.embed,
          llm: old?.llm ?? built.llm,
          name: old?.name ?? built.name,
          ...(old?.alsoServes !== undefined ? { alsoServes: old.alsoServes } : {}),
          ...(old?.contextWindow !== undefined ? { contextWindow: old.contextWindow } : {}),
          ...(old?.idleSec !== undefined ? { idleSec: old.idleSec } : {}),
          // 1.9.70：常驻开关也是**用户配置的语义字段**——不继承的话，
          // 用户在面板点了「常驻 ON」之后切一次框架就被静默清掉（和 idleSec 同一个坑）
          ...(old?.keepLoaded !== undefined ? { keepLoaded: old.keepLoaded } : {}),
        }
      }
    }
    /**
     * 1.9.58：llama.cpp 系之间切换时，把**整套槽位**迁移到目标框架。
     *
     * 必须放在 `slot` 算好之后、`c.slots.push(slot)` 之前：
     * 迁移可能已经建出等效的 chat 槽位，此时要拿它当 anchor，
     * 否则会再 push 一个同 model 的槽位 —— 归一化规则会把其中一个判重停用。
     */
    const prevBackend = selectedBackend(c)
    /**
     * 1.9.59：门禁改用 `canMigrateSlots()`（模型族相同才迁移），
     * 而不是隐式的 `startsWith('llamacpp')`。
     *
     * 用户要求：「同样是 llama.cpp 的框架才能迁移同样的 GGUF 模型，
     * 不能 llama.cpp 切到 FLM 结果调用表里还是 GGUF 模型，
     * 同样 ONNX 模型不能出现在 llama.cpp 的框架中。」
     *
     * 隐式前缀判断在**新增框架**时会静默失效（比如以后加个 `llamacpp-sycl`，
     * 它确实该迁移；但如果加的是 `vulkan` 这种不带前缀的 id，就漏了）。
     * 用族判定把「谁能跟谁换」写成一条显式规则。
     */
    /**
     * 1.9.99：**不再迁移槽位**。
     *
     * 槽位列表按模型族共享（activeSlots 按族匹配），切换 cuda/vulkan/rocm 只换运行时，
     * 列表不变。原来的 migrateSlotsBetween 会为目标框架**复制一份**槽位，
     * 造成同一模型两份槽位、删一份另一份还在（用户反复遇到的「删了又出现」）。
     * 保留 canMigrateSlots 供 normalize/面板判断「能不能换框架」，但切换不再复制。
     */
    /**
     * 1.9.29 修的 bug：这里原来**无条件**把同框架的其他 LLM 槽位全部停用。
     *
     * ```js
     * // 旧代码（错的）
     * c.slots = (c.slots || [])
     *   .filter((s) => s.id !== slot.id)
     *   .map((s) => s.backend === id && s.llm !== false ? { ...s, enabled: false } : s)
     * ```
     *
     * 这是**单模型时代的遗产**：那时候一个框架只能加载一个模型，
     * 「切模型」确实要关掉旧的，否则两个进程抢显存。
     *
     * 但 1.9.20 引入 llama.cpp router 多模型后，这条规则变成了致命障碍：
     * 用户配好 translate / organize / vision / chat 四个槽位，一点「启动推理」，
     * 这个 map 就把除当前槽位外**全部强制 enabled=false**，
     * `activeSlots()` 于是只返回一个 → 最终只启动一个模型。
     *
     * 用户反馈「启动了，但只启动了一个模型」正是这个原因。
     *
     * 修法：只有**真正不支持多模型的框架**（flm / amd-hybrid）才停用其他槽位。
     * llama.cpp 系走 router，一个进程按需加载多个模型，绝不能互相停用。
     */
    const exclusive = !supportsMultiModel(id)
    /** 1.9.99：共享列表下，先记住同 id 的既有槽位与族内其他槽位（filter 会把它们剔除） */
    // 第七轮 R7-RI-02：Strata 与 llama.cpp 的模型文件族虽同为 gguf，但槽位空间互相隔离；
    // famOthers/priorById 必须同时匹配 Strata 归属，否则切到 llama.cpp 会跨空间复用 Strata 槽位，
    // 落盘后 activeSlots 为空、0 个模型被预热。
    const sameSlotSpace = (s) => isStrataBackend(s && s.backend) === isStrataBackend(id)
    const priorById = (c.slots || []).find((s) => s.id === slot.id && sameSlotSpace(s))
    const famNow = modelFamilyOfBackend(id)
    const famOthers = (c.slots || []).filter((s) => s.id !== slot.id && sameSlotSpace(s) && modelFamilyOfBackend(s.backend) === famNow)
    c.slots = (c.slots || [])
      .filter((s) => s.id !== slot.id)
      .map((s) => {
        if (s.backend !== id || s.llm === false) return s
        if (exclusive) {
          // 单模型框架：别的 LLM 槽位必须让位，否则两个进程抢显存
          return { ...s, enabled: false }
        }
        /**
         * 多模型框架（llama.cpp router）：**什么都不做**，保留用户配置。
         *
         * 这里特意不"自动恢复"历史被停用的槽位。原因是无法区分：
         *   - 用户真的想停用某个槽位；
         *   - 旧版本 bug 帮用户停用的。
         * 猜错比不猜更糟——用户会发现"我明明关了它，重启又开了"。
         *
         * 存量数据的恢复交给界面：调用表会显示哪些行是停用状态，
         * 并提供「全部启用」按钮让用户一次性处理（见 client.js）。
         */
        return s
      })
    /**
     * 1.9.99：槽位列表按族共享 —— 已有同模型、同用途（alias/role 相同）的槽位就复用，
     * 不再为目标框架复制一份。否则切一次框架多一份，删一份另一份还在。
     */
    // 只有多模型框架（llama.cpp router）共享列表；flm/OGA 单模型仍按「换掉」语义
    if (supportsMultiModel(id) && (famOthers.length || priorById)) {
      /**
       * 审计 R2-06：priorById 是按「新槽位算出的 id」找回的旧槽位。旧式 `main-<后端>`
       * id 在目标后端同族里很常见；若用户**显式**指定了不同的 model，仍把 priorById
       * 当 reused 会绕过 wantedModel 的 push 分支，返回成功却保留旧模型。
       * 规则：显式 model 且与旧槽位模型不同 → 不复用 priorById，按显式模型落槽；
       * 未显式给 model（沿用 pinned）或模型相同 → 维持原语义复用。
       */
      const priorMatchesModel = !!priorById
        && String(priorById.model || '').trim() === String(slot.model || '').trim()
      const keepPriorById = !!priorById && (!wantedModel || priorMatchesModel)
      // 族内已有槽位（同一份共享列表）：切换只换运行时，不新增副本；同 id 的既有槽位
      // 只在确定复用它时才放回 c.slots，否则（显式指定了不同 model）旧槽位已被顶掉。
      if (keepPriorById) c.slots.unshift(priorById)
      const reused = keepPriorById
        ? priorById
        : famOthers.find((x) => String(x.model || '').trim() === String(slot.model || '').trim())
      if (reused) {
        slot = reused
      } else if (wantedModel) {
        /**
         * 审计修复：用户**显式**通过 switchBackend({ id, model }) 选了调用表里还没有的
         * 模型时，上面那句「共享列表不新增」会把新建的 slot 丢掉，接口却返回成功、
         * pinned 指向一个没有槽位的模型。显式 model 是用户意图，必须落成槽位。
         * 隐式沿用 pinned 且模型不在槽位里时，仍遵守 1.9.99「切换不改槽位」的既有约束。
         */
        c.slots.push(slot)
      }
    } else {
      c.slots.push(slot)
    }
    c.backendPref = id
    c.mode = id === 'flm' ? 'npu' : id === 'amd-hybrid' ? 'hybrid' : 'gpu'
    c.hybrid = { ...c.hybrid, enabled: id === 'amd-hybrid', mode: 'oga' }
    c.runtimeEnabled = true
    c.pinned = { ...(c.pinned || {}), [id]: slot.model }
    return c
  }

  function assertRevision(baseRev) {
    if (baseRev && baseRev !== store.revision()) throw error(409, '配置已被其他窗口修改，请刷新后重试')
  }

  async function switchBackend({ id, model, load = false, baseRev } = {}) {
    if (!known.has(id)) throw error(400, '请选择已支持的推理框架')
    const sw = await supervisor.withExclusive(async () => {
      assertRevision(baseRev)
      const previous = clone(store.get())
      const commitRev = store.revision()
      const running = supervisor.status().slots.filter((s) => s.ready).map((s) => s.id)
      let replaced = false
      try {
        const next = await candidate(id, model)
        // Strata 的 --gpu 是物理卡序号、--backend 来自槽位 backend：切变体时若保留另一厂商的
        // 卡号（例如从 strata-cuda 切到 strata-hip 仍绑着 NVIDIA 的 1 号卡），实际启动会传错卡。
        // 这里只在切换成功提交前改 next（失败回滚时原配置/原绑定不动）；拿不到硬件则维持原绑定。
        if (isStrataBackend(id) && typeof getHardware === 'function') {
          try {
            const hw = await getHardware()
            const gpus = Array.isArray(hw && hw.gpus) ? hw.gpus : Array.isArray(hw) ? hw : []
            const aligned = alignStrataDeviceBinding(next.deviceBinding, id, gpus)
            if (aligned.changed) {
              next.deviceBinding = aligned.binding
              log(`切换 Strata 后端 ${id}：显卡绑定 .strata ${aligned.from} → ${aligned.to || '自动'}（已按目标后端厂商对齐）`)
            }
          } catch { /* 硬件探测失败不阻断切换，保留原绑定 */ }
        }
        const prepared = await prepare(next, id)
        if (id !== 'amd-hybrid') {
          /**
           * 1.9.78：Strata 的 exe 是它自带的 python，**绝不能写进 llamaExe**。
           * llamaExe 是 llama.cpp 的全局单值，写进一个 python.exe 会让所有
           * llamacpp 槽位在下次解析时拿到一个不是 llama-server 的可执行文件。
           * 它有自己的持久字段 strataExe。
           */
          if (isStrataBackend(id)) {
            next.strataExe = prepared.exe
          } else {
            next.runtimePaths = { ...next.runtimePaths, [id]: prepared.exe }
            if (id === 'flm') { next.flmExe = prepared.exe; next.exePath = prepared.exe }
            else next.llamaExe = prepared.exe
          }
          rememberVerified(keyOf(next, id), prepared)
        }
        staged = next
        replaced = true
        supervisor.killAll()
        /**
         * 1.9.79 修：**预热必须用「归一化之后」的配置来建槽位**。
         *
         * 原来这里用的是 `next`（还没落盘的原始对象）：`service.slotFor()` 会给
         * 缺 alias 的槽位填**文件名主干**，而 `store.save(next)` 的 normalizeSlot 会
         * 把 alias 改写成 role。于是：
         *   updateSlots(project(next))     → 槽位签名 alias=Hy-MT2-Q8_0
         *   ensure() 预热成功
         *   store.save(next)               → alias 变成 translate
         *   apply() → updateSlots(project(store.get())) → 签名不同 → _kill
         * router 槽位的 _kill 会整组回收共享进程。用户看到「已加载」立刻变「未加载」，
         * 第一次请求又要等 60–90 秒重新加载（load:true 的预热等于白做）。
         *
         * 预览只影响进程生命周期，不写盘：真正落盘仍在预热成功之后（语义不变）。
         */
        let preview = next
        try { preview = normalizeConfig(next, { models: store.models || undefined }).config || next } catch { preview = next }
        supervisor.updateSlots(project(preview))
        /**
         * 1.9.37：`project(next)` 会把 `c.runtimeEnabled` 置为 true 并落盘，
         * 但 **`supervisor.opts.runtimeEnabled` 是另一份状态**，
         * 不跟着改的话运行期仍然判定为「已停止」。
         *
         * 后果：用户点「启动推理」→ 配置里已经是 true → 进程也起来了
         * → 但外部调用照样 503 runtime stopped。这正是最难排的那种
         * 「配置看着对、实际不通」。
         */
        supervisor.opts.runtimeEnabled = preview.runtimeEnabled !== false
        /**
         * 1.9.37：`project(next)` 会把 `c.runtimeEnabled` 置为 true 并落盘，
         * 但 **`supervisor.opts.runtimeEnabled` 是另一份状态**，
         * 不跟着改的话运行期仍然判定为「已停止」。
         *
         * 后果：用户点「启动推理」→ 配置里已经是 true → 进程也起来了
         * → 但外部调用照样 503 runtime stopped。这正是最难排的那种
         * 「配置看着对、实际不通」。
         */
        const deferredStrata = []
        if (load) {
          // 1.9.79：与上面同源 —— 预热用的槽位必须和最终落盘的配置一致，否则会被自己回收
          // 双引擎下 Strata 启动/加载 35B 可能耗时数分钟，改为落盘退出 withExclusive 后后台预热，
          // 避免 switching=true 把同一代理上的 llama.cpp 工具模型锁死 4-5 分钟（503 runtime switching）。
          for (const slot of project(preview)) {
            if (isStrataBackend(slot.backend)) deferredStrata.push(slot.id)
            else await supervisor.ensure(slot.id, { internal: true })
          }
        }
        // 第七轮 R7-CTL-01：candidate()/prepare()/预热期间面板直写 handler（设置/提示/槽位）可能已更新配置。
        // 这里提交的是启动时克隆的整份快照（replace:true），不核对 revision 会静默覆盖并发写入；
        // 发现变化必须 409 回滚，保留另一方已保存的修改。
        if (store.revision() !== commitRev) throw error(409, '配置已被其他窗口修改，请刷新后重试')
        // Disk commit occurs only after optional model warm-up succeeded.
        // 完整配置快照（candidate 基于当前配置克隆）：用替换语义，删除/修改槽位字段能真正落盘
        store.save(next, { replace: true })
        staged = null
        // 1.9.78：strata 的 prepared 不是 service.prepare 的产物（没有进 _prepared WeakMap），
        // 调用 activate 会抛「结果不是由当前服务 prepare 生成的」，所以与 amd-hybrid 同路。
        if (id !== 'amd-hybrid' && !isStrataBackend(id)) service.activate(prepared)
        else { service.chosen = prepared.chosen; service.exe = prepared.exe; service.devices = prepared.devices }
        apply()
        lastError = ''
        if (deferredStrata.length) {
          log('推理框架已保存：' + id + '；Strata 正在后台加载（不阻塞其他工具模型）')
        } else {
          log('推理框架已保存：' + id + (load ? '；模型已加载' : '；模型按请求加载'))
        }
        return { _result: result(), _deferredStrata: deferredStrata }
      } catch (e) {
        staged = null
        if (replaced) {
          supervisor.killAll()
          supervisor.updateSlots(project(previous))
          supervisor.opts.runtimeEnabled = previous.runtimeEnabled !== false
          try {
            for (const rid of running) if (supervisor.slots.has(rid)) await supervisor.ensure(rid, { internal: true })
          } catch (rollback) {
            e = error(503, e.message + '；原配置保留，但旧模型重载失败：' + rollback.message)
          }
        }
        lastError = e.message
        throw e
      }
    })
    if (sw && Array.isArray(sw._deferredStrata) && sw._deferredStrata.length) {
      for (const sid of sw._deferredStrata) {
        supervisor.ensure(sid).then(() => {
          log('Strata 后台预热完成：' + sid)
        }).catch((e) => {
          lastError = 'Strata 后台预热 ' + sid + ' 失败：' + ((e && e.message) || e)
          log(lastError)
        })
      }
    }
    return sw ? sw._result : sw
  }

  /**
   * 停止推理：只停进程，**不关「按需启动」策略**（1.9.37 修）。
   *
   * 原来这里同时做了两件事：
   *
   *     store.save({ runtimeEnabled: false })      ← 把策略持久化关掉了
   *     supervisor.opts.runtimeEnabled = false
   *     supervisor.killAll()
   *
   * 于是「先停一下腾显存」变成了「永久关闭推理能力」：
   * 重启后配置里还是 false，插件永远拒绝服务，接口一律
   * `503 runtime stopped`，而面板只有一行小字「按需启动：已关闭」。
   *
   * 对端 测试机 就是卡在这：所有模型 502/503，
   * 排查半天才发现是自己曾经点过「停止推理」。
   *
   * 修复原则：**停止是一次操作，按需启动是一个策略**，不能混。
   * 真想彻底关掉自动拉起，走 configure({ runtimeEnabled: false })，
   * 那个语义明确，面板上也有独立开关。
   */
  async function stop({ baseRev } = {}) {
    return supervisor.withExclusive(async () => {
      assertRevision(baseRev)
      supervisor.killAll()
      apply()
      lastError = ''
      log('已停止推理引擎（按需启动策略保持不变）')
      return result()
    })
  }

  /**
   * 启动推理：把「按需启动」策略重新打开（1.9.37 新增）。
   *
   * 为什么必须有这个：`stop()` 以前会把 `runtimeEnabled` 持久化为 false，
   * 而 `configure()` 又明确拒绝修改这个字段（见 L271「运行/混合状态由
   * 推理模式操作统一管理」）。于是**一旦关掉就再也开不回来**——
   * 唯一的恢复方式是手工改 json 配置文件。
   *
   * 对端 测试机 正是卡死在这里：它的 `runtimeEnabled=false`，
   * 所有模型调用 503，面板上找不到任何重新开启的入口。
   *
   * 现在 stop 只停进程、不动策略，start 负责重新打开策略并预热主槽位。
   */
  /**
   * 1.9.58：**当前框架 0 槽位时自愈**（按 pinned 模型补建一个 main 槽位）。
   *
   * 这个死状态是有真实来路的：用户切换框架后在调用表里看到两行 chat（Vulkan 的 +
   * CUDA 的），以为重复就点「移除」删了一个 —— 恰好删掉 CUDA 唯一那行。
   * 之后配置就是 `backendPref=llamacpp-cuda` 但 CUDA 下 0 个槽位：
   *   - 调用表空掉（用户报的症状）；
   *   - 「启动推理」照样返回成功，但 `activeSlots()` 为空 → **什么都没启动**，
   *     用户在等一个永远不会来的模型。
   *
   * 补建优先级：pinned 模型 → 任意可用模型（同 fallbackModelFor）。
   * 拿不到可用模型就不动（宁可不补，也不塞一个加载必失败的槽位）。
   *
   * @returns {Promise<object|null>} 补建的槽位；无需/无法自愈时 null
   */
  async function healActiveSlots() {
    const c = store.get()
    const healRev = store.revision()
    if (activeSlots(c).length) return null
    const backend = selectedBackend(c)
    if (!String(backend || '').startsWith('llamacpp')) return null

    let model = String((c.pinned || {})[backend] || '').trim()
    if (!model || !isFile(service.find(model)?.path || '')) model = await fallbackModelFor(c, backend)
    if (!model) return null
    const file = service.find(model)
    if (!file || !isFile(file.path)) return null

    const built = service.slotFor(backend, file.path, { contextWindow: 4096, idleSec: SLOT_DEFAULTS.idleSec })
    // 1.9.99：槽位列表按族共享 —— 存族名（llamacpp），运行时由 project() 换成当前框架
    const fam = modelFamilyOfBackend(backend)
    const stored = fam === 'gguf' ? 'llamacpp' : backend
    const wantedId = 'main-' + stored
    const slot = { ...built, backend: stored, id: activeSlots(c).some((s) => s.id === wantedId) ? wantedId + '-2' : wantedId }
    const next = clone(c)
    next.slots = (next.slots || []).filter((s) => s.id !== slot.id).concat([slot])
    next.pinned = { ...(next.pinned || {}), [backend]: slot.model }
    // 第七轮 R7-CTL-01：等待模型清单期间若有并发保存，放弃这次 replace，避免覆盖新配置
    if (store.revision() !== healRev) { log('自愈跳过：等待期间配置已被其他操作修改'); return null }
    store.save(next, { replace: true })
    apply()
    log(`自愈：框架 ${backend} 下没有任何槽位，已按模型补建 ${slot.id}（${slot.model}）`)
    return slot
  }

  async function start({ baseRev } = {}) {
    const main = await supervisor.withExclusive(async () => {
      assertRevision(baseRev)
      const c = store.get()
      if (c.runtimeEnabled === false) store.save({ runtimeEnabled: true })
      supervisor.opts.runtimeEnabled = true
      /**
       * 1.9.58：先自愈再启动。
       *
       * 放在这里而不是 state 里：state 是 GET，不该改配置。
       * 而「点启动」本来就是写操作，此时补一个槽位既合理又不意外。
       */
      try { await healActiveSlots() } catch (e) { log(`槽位自愈失败（不影响启动策略）：${(e && e.message) || e}`) }
      apply()
      lastError = ''
      const cur = store.get()
      const act = project(cur)
      const selB = selectedBackend(cur)
      return act.find((s) => s.backend === selB && s.role === 'chat')
        || act.find((s) => s.backend === selB)
        || act[0]
        || null
    })
    /**
     * 预热主模型放在 withExclusive 之外：Strata 加载 35B 可能耗时数分钟，
     * 留在锁内会把 switching 保持为 true，导致同一代理上的 llama.cpp 工具模型全部 503。
     */
    let warmed = null
    if (main) {
      if (isStrataBackend(main.backend)) {
        log('已开启按需启动；Strata 正在后台预热 ' + main.id + '（不阻塞其他工具模型）')
        supervisor.ensure(main.id).then(() => {
          log('Strata 后台预热完成：' + main.id)
        }).catch((e) => {
          lastError = '策略已开启，但预热 ' + main.id + ' 失败：' + ((e && e.message) || e)
          log(lastError)
        })
      } else {
        try {
          await supervisor.ensure(main.id)
          warmed = main.id
        } catch (e) {
          lastError = '策略已开启，但预热 ' + main.id + ' 失败：' + ((e && e.message) || e)
        }
        log('已开启按需启动' + (warmed ? '，并预热 ' + warmed : ''))
      }
    } else {
      log('已开启按需启动')
    }
    return { ...result(), warmed }
  }

  async function configure(patch, baseRev) {
    return supervisor.withExclusive(async () => {
      assertRevision(baseRev)
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw error(400, '配置必须是 JSON 对象')
      /**
       * 1.9.73 修 P1-10：补上 `routerMaxModels` / `routerMemoryMarginMB`。
       *
       * 事故现场：llama.cpp 框架下常驻数达到上限时，`setSlotKeep` 返回 409
       * 「请先调大 routerMaxModels」。但用户照做时——
       *   · `lib/panel-api.mjs` 的 KNOWN_CONFIG_KEYS 里有这两个键（注释说"为了不被当未知键丢掉"）
       *   · **这里没有** → `POST config` 直接 400「未知配置字段」
       *   · `client.js` 的设置面板也从不发这两个键
       * 三处清单不一致，导致那句 409 文案指向一条**面板上根本走不通**的路。
       * 这两个键本来就有真实用途（AD-3：控制 --models-max 与显存余量），补齐即可。
       */
      // 1.9.78：strataExe / strataStartTimeoutSec / strataDataDir —— 与 panel-api 的
      // KNOWN_CONFIG_KEYS 必须同源，否则设置页保存会被这里 400 掉（两处清单漂移是
      // 1.9.73 P1-10 已经踩过的坑）。
      const allowed = new Set(['provider', 'displayName', 'dataRoot', 'bindHost', 'lanAccess', 'lanNoAuth', 'frontPort', 'readyTimeoutSec', 'apiToken', 'updateCheck', 'updateMirror', 'exePath', 'flmExe', 'llamaExe', 'runtimePaths', 'oga', 'deviceBinding', 'computeBase', 'preferredGpu', 'advancedHardwareMode', 'pinned', 'slots', 'schema', 'backendPref', 'runtimeEnabled', 'mode', 'hybrid', 'routerMaxModels', 'routerMemoryMarginMB', 'strataExe', 'strataStartTimeoutSec', 'strataDataDir', 'strataInstalledBackends', 'lazyLoad', 'dualEngine', 'tts', 'scheduler', 'media', 'workflow', 'download'])
      for (const field of Object.keys(patch)) if (!allowed.has(field)) throw error(400, '未知配置字段：' + field)
      // Switching must go through the transactional endpoint, not an unrelated settings save.
      if (patch.backendPref !== undefined && patch.backendPref !== store.get().backendPref) throw error(400, '切换框架请使用推理框架操作')
      if (patch.runtimeEnabled !== undefined || patch.mode !== undefined || patch.hybrid !== undefined) throw error(400, '运行/混合状态由推理框架操作统一管理')
      // 审计 1.6.0：原来拿 patch 与 `store.save()` **之后**的配置比较 —— 保存后两者必然相等，
      // 于是「改了可执行文件/数据根/OGA 就清 verified + 回收引擎」这段永远不会触发：
      // 运行中的引擎会继续用旧 exe，运行库校验缓存也会把新路径当成"已验证"。
      // 现在比较保存**前后**的规范化运行配置（patch 里的原始值可能只是部分键，不能直接比）。
      // 1.9.78：strataExe / strataDataDir 变了也要回收已加载的引擎（与 llamaExe 同理）。
      // 不回收的话，用户换了 Strata 安装路径，运行中的服务还是旧路径起的。
      /**
       * 审计 R2-10：routerMaxModels / routerMemoryMarginMB 是 llama.cpp router 的启动参数，
       * 只在 _ensureRouter spawn 时进入命令行；旧快照不含这两个字段，configure 保存后
       * 不回收运行中的 router，新上限/余量永不生效。纳入快照，变化时按运行配置变更回收引擎。
       */
      const runtimeSnapshot = (c) => JSON.stringify([c.exePath, c.flmExe, c.llamaExe, c.strataExe, c.strataDataDir, c.dataRoot, c.runtimePaths, c.oga, c.deviceBinding, c.computeBase, c.preferredGpu, c.routerMaxModels, c.routerMemoryMarginMB, c.dualEngine])
      const beforeRuntime = runtimeSnapshot(store.get())
      const saved = store.save(patch)
      if (runtimeSnapshot(store.get()) !== beforeRuntime) {
        verified.clear()
        supervisor.killAll()
        log('运行时配置已变化：已清理运行库校验缓存并回收已加载的引擎，下次请求按新配置拉起')
      }
      apply()
      return {
        ...result(),
        warnings: saved.warnings,
        securityNotices: saved.securityNotices || [],
        restartRequired: !!saved.restartRequired,
        changed: saved.changed,
      }
    })
  }

  /**
   * 登记一次已经做过的 OGA 依赖自检结论（供「一键部署」收尾用）。
   *
   * 背景：snapshot() 只做静态检查，`ready` 只有在 prepare()（切换/启动时）跑过
   * `inspectOga(..., {probe:true})` 之后才会变 true。部署脚本在写配置后已经跑过一次
   * 自检，如果不再登记，用户会遇到「部署成功但按钮还是灰的，得再点一次保存并切换」的怪圈。
   * 只在结论对应当前配置时登记，配置一变 key 就变、自动失效。
   */
  function noteOgaProbe(state, c = current()) {
    if (!state || typeof state !== 'object') return false
    ogaState = state
    verified.set(keyOf(c, 'amd-hybrid'), { chosen: { id: 'amd-hybrid', label: backendLabel('amd-hybrid') }, exe: c.oga?.pythonExe || '', devices: [], skipped: [] })
    return true
  }

  function result() {
    const c = store.get()
    return { ok: true, config: publicConfig(c), rev: store.revision(), runtime: supervisor.status(), inference: { selected: selectedBackend(c), enabled: c.runtimeEnabled !== false, switching: false, lastError } }
  }

  async function snapshot() {
    const c = store.get()
    const oga = await ogaInspect(c).catch((e) => ({ ready: false, reason: e.message }))
    // Keep the dependency probe result only for an unchanged OGA configuration.
    const checked = verified.has(keyOf(c, 'amd-hybrid')) ? { ...oga, ...ogaState } : oga
    return {
      selected: selectedBackend(c), enabled: c.runtimeEnabled !== false,
      switching: !!supervisor.status().switching, lastError,
      options: INFERENCE_BACKENDS.map((b) => {
        if (b.id === 'amd-hybrid') return { ...b, ...checked, installed: !!checked.installed, available: !!checked.available }
        const exe = executable(c, b.id)
        const present = isFile(exe)
        const probed = verified.get(keyOf(c, b.id))
        /**
         * 1.9.78：Strata 的「可执行文件」是它自带的 python，"已装"的语义与
         * llama.cpp 不同（没有构建号、没有设备探测、引擎是它自己的安装器下的），
         * 所以给一句专门的话，而不是套用「运行库已找到 / 尚未配置或安装该运行时」。
         */
        if (isStrataBackend(b.id)) {
          return { ...b, installed: present, available: present, verified: !!probed, exe,
            reason: present
              ? (probed ? 'Strata 已验证；启动时由它自己选卡并拉起引擎' : 'Strata 终端已找到；切换时由 Strata 自己选卡、下载引擎并启动')
              : '未找到 Strata：在「推理运行时」卡片里点「安装最新版」，或手工安装 Strata Terminal' }
        }
        return { ...b, installed: present, available: present, verified: !!probed, exe,
          reason: present ? (probed ? '已验证；模型加载完成后才会报告运行中' : '运行库已找到；切换时会校验设备与模型') : '尚未安装' }
      }), oga: checked,
    }
  }

  return { current, project, beforeEnsure, switchBackend, stop, start, configure, snapshot, noteOgaProbe,
    // 1.8.0：多显卡绑定 → 子进程环境变量（CUDA_VISIBLE_DEVICES / GGML_VK_VISIBLE_DEVICES / HIP_VISIBLE_DEVICES）。
    // 空绑定返回 {}，行为与 1.7 完全一致；绑定变化会让 runtimeSnapshot 变、回收已加载引擎（在 configure 里）。
    envForSlot: (s) => {
      if (s.backend === 'amd-hybrid') return ogaEnv(current())
      if (s.backend === 'flm') return service.flmSpawnEnv()
      const c = current()
      return bindingEnv(s.backend, (c.deviceBinding || {})[s.backend])
    },
    cwdForSlot: (s) => s.backend === 'amd-hybrid' ? current().oga?.modelDir : path.dirname(executable(current(), s.backend)),
  }
}
