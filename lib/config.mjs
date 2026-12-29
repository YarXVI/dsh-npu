/**
 * 配置层：dsh-npu v1.1.0 「燧心 / Hearthcore」 schema v2。
 *
 * 这是全插件**唯一**写 `dsh-npu.json` 的地方：
 *   - `ConfigStore.load()`  读盘 + v1→v2 迁移（先备份）+ 归一化自愈
 *   - `ConfigStore.save()`  校验 + 归一化 + 原子写（tmp + rename）
 *   - `normalizeConfig()`   纯函数，加载与保存都跑：槽位 id 唯一、重复模型只留第一个、
 *                           embed 只挂非 LLM 槽位、模型不存在标 stale（不静默改模型）
 *
 * 其它模块禁止直接写 `dsh-npu.json`；需要持久化别的 JSON 时用 `atomicWriteJson`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { OGA_DEFAULTS, validateOgaConfig } from './oga.mjs'
// 1.9.75：mmproj 配对的**唯一事实来源**是 mods.mjs（不再在 config 里维护副本）
import { findSiblingMmproj, findSiblingMtp } from './mods.mjs'
import { readGgufLimits } from './gguf-meta.mjs'
import { modsDir, runtimesDir, legacyFlmDataDirs } from './paths.mjs'
// 1.9.76：任务分类（槽位「实际能做什么」）的唯一事实来源
import { normalizeTasks, tasksForSlot } from './model-tasks.mjs'
import { assertSafeRemoteUrl } from './mirrors.mjs'

export const SCHEMA_VERSION = 2
/**
 * 1.9.119：默认代理端口避开 Windows 默认动态端口范围（49152–65535）。
 * 原值 52630 落在动态范围内：DSH 宿主 listen(0) 或任意本机出站连接都可能先占走它，
 * 导致插件只能回退随机端口（外部调用方/MCP 按配置端口就连错）或宿主自己绑定失败。
 * 47300 在动态范围外，也与现存部署/伴生插件默认值一致。
 */
export const DEFAULT_PORT = 47300
export const DEFAULT_DISPLAY_NAME = '燧心 · 本地推理'
/**
 * 1.9.81：配置文件路径也走自探测，不写死。
 * 优先 `DSH_NPU_CONFIG`（显式指定），否则 DSH 的标准配置目录。
 */
export const DEFAULT_CONFIG_FILE = (() => {
  const explicit = String(process.env.DSH_NPU_CONFIG || '').trim()
  return explicit ? path.resolve(explicit) : path.join(os.homedir(), '.dsh', 'dsh-npu.json')
})()
export const MODES = ['auto', 'npu', 'gpu', 'hybrid']
export const HYBRID_MODES = ['oga']
export const RUNTIME_IDS = Object.freeze(['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda'])
/**
 * 1.9.120：Strata 的后端变体（与 llama.cpp 的 Vulkan/ROCm/CUDA 同构）。
 * 1.9.122：旧配置里的单一 `strata`（自动选择）已从可选列表删除，加载时迁移到具体变体；
 * `isStrataBackend` 仍认 `strata` 这个旧别名，供迁移/内部兼容使用。
 */
export const STRATA_BACKEND_IDS = Object.freeze(['strata-cuda', 'strata-hip', 'strata-sycl'])
/** 是否是 Strata 家族（含旧 `strata` 兼容别名；不再作为可配置后端提供） */
export function isStrataBackend(id) {
  return /^strata(?:-|$)/.test(String(id == null ? '' : id).trim().toLowerCase())
}
/**
 * 1.9.78：第六框架 strata。
 *
 * 它**不进 RUNTIME_IDS**：RUNTIME_IDS 是「插件自己下载/解压/校验的运行时」白名单，
 * Strata 由它自己的安装器维护（%LOCALAPPDATA%\Strata\terminal\current），
 * 插件只负责调用、升级走 Strata 自己的 strata update 命令。
 * 把它塞进 RUNTIME_IDS 会让运行时下载、设备探测、框架更新三处一起去管一个
 * 不归自己管的目录，这正是 1.9.8 把框架表统一成单一事实来源时要避免的分叉。
 */
export const BACKEND_PREFS = Object.freeze(['auto', ...RUNTIME_IDS, ...STRATA_BACKEND_IDS, 'amd-hybrid'])
export const HYBRID_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'oga',
})
/**
 * 1.8.0：多显卡设备绑定。
 * 每张卡在 llama.cpp 里有一个「后端内序号」（Vulkan0 / CUDA1 / ROCm0），
 * 同一张物理卡在不同后端下的序号可能不同，所以按后端分别记。
 * 空字符串 = 自动（交给驱动/后端自己挑，和 1.7.x 行为一致）。
 */
/**
 * 支持「绑定到具体显卡」的框架。
 *
 * 1.9.79：加入 `strata` —— 它的 `--gpu <n>` 要的是**物理卡序号**，与 llama.cpp 的
 * 「后端内设备号」（Vulkan0 ≠ CUDA0）不是一回事，所以面板上单独一行、单独解析。
 */
export const DEVICE_BINDING_BACKENDS = Object.freeze(['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'strata'])
export const DEVICE_BINDING_DEFAULTS = Object.freeze(Object.fromEntries(DEVICE_BINDING_BACKENDS.map((id) => [id, ''])))
export const SLOT_DEFAULTS = Object.freeze({
  backend: 'flm',
  contextWindow: 8192,
  think: true,
  embed: false,
  alsoServes: [],
  /** 1.9.83：默认空闲回收从 60s 提到 300s（用户要求：大多数请求间隔在几分钟内，60s 太激进，频繁冷启动反而更慢） */
  idleSec: 300,
  enabled: true,
  llm: true,
  /**
   * 1.9.70：**常驻**（keepLoaded）。
   *
   * 用户在面板「运行状态」卡片每行点「常驻 ON」后，这个槽位**不再被空闲回收**
   * （见 supervisor._sweepIdle）。默认 false = 保持原有的按需加载语义。
   *
   * 刻意不复用 `idleSec: 0`：router 模式的回收判定取**组内最大 idleSec**
   * （supervisor._sweepIdle 的 router 段），单槽位设 0 挡不住别的槽位把它拖走。
   */
  keepLoaded: false,
  // 1.9.17：多模型分流的用途标记。默认 chat（普通对话），
  // 记忆插件等可以通过 role=memory 的槽位拿检索模型。
  role: 'chat',
  /**
   * 1.9.76：**这个模型实际能做的任务**（见 lib/model-tasks.mjs）。
   *
   * 空数组 = 没显式配置，由 role 的默认任务表推导（tasksForSlot）。
   * 为什么不是「一个槽位一个任务」：omni 类模型（Index-Translate-omni、
   * LFM3-Omni）本身同时会翻译/读图/听音频，一个标签装不下。
   */
  tasks: [],
})
/**
 * 1.9.82：懒加载默认值。
 *
 *   enabled            —— 总开关；关掉 = 完全回到「只按 idleSec 回收」
 *   minFreeVramMB      —— GPU 剩余显存低于它就主动回收（0 = 不按显存压力回收）
 *   adaptiveIdle       —— 用实测加载耗时抬高回收下限（加载越慢越不轻易回收）
 *   preemptKeepLoaded  —— 显存压力极大时允许回收「常驻」槽位（默认不动用户的常驻）
 *   strataIdleUnloadSec—— Strata 空闲卸载权重的秒数（0 = 关，交给整进程回收）
 *   strataMinFreeVramMB—— Strata 加载前的显存门槛（不足就不加载，503 而不是 OOM）
 */
export const LAZY_LOAD_DEFAULTS = Object.freeze({
  enabled: true,
  minFreeVramMB: 1024,
  adaptiveIdle: true,
  preemptKeepLoaded: false,
  /**
   * 1.9.82：MoE 自动分层。
   *
   * 显存够就全放 GPU；不够就自动补 `--n-cpu-moe N`（首 N 层专家留 CPU）。
   * 只对 llama.cpp 的 MoE GGUF 生效；用户显式设了 n-cpu-moe / cpu-moe / -ot 时不插手。
   */
  moeAuto: true,
  strataIdleUnloadSec: 300,
  strataMinFreeVramMB: 1024,
})

export const DUAL_ENGINE_DEFAULTS = Object.freeze({
  enabled: false,
  utilityBackend: 'llamacpp-cuda',
  utilityCpuOnly: true,
})
export const TTS_DEFAULTS = Object.freeze({
  enabled: false,
  provider: 'auto',
  deviceId: '',
  model: '',
  runtimeExe: '',
  alias: 'tts',
  keepLoaded: false,
  tasks: ['tts', 'voice-clone'],
  idleSec: 300,
  sampleRate: 24000,
  speed: 1.0,
})
export const SCHEDULER_DEFAULTS = Object.freeze({
  targetGpu: '',          // '' = auto (max GPU) | '0' | '1' | ...
  vramBudgetMB: 0,        // 0 = auto from detected GPU (reserve 15% / min 1536MB)
  ramBudgetMB: 0,         // 0 = auto from os.totalmem() (leave 8GB for OS+DSH)
  preemptPolicy: 'yield', // 'yield' | 'queue' | 'preempt'
  evictSettleMs: 400,
  evictMaxSettleMs: 4000,
  enforceVramWatermark: true,
  keepCpuServices: true,
})
export const MEDIA_DEFAULTS = Object.freeze({
  ffmpegExe: '',
  projectsDir: '',
  bgmDir: '',
  image: Object.freeze({
    backend: 'auto',      // 'auto' | 'sd-cpp' | 'openai-compat' | 'comfyui' | 'svg-card'
    deviceId: '',         // '' = auto | '0' | '1' | 'cpu'
    exePath: '',
    model: '',
    endpoint: '',
    apiKey: '',
    steps: 20,
    size: '1024x1024',
    cfgScale: 7,
    negativePrompt: '',
    vramMB: 8192,
    ramMB: 4096,
  }),
  video: Object.freeze({
    backend: 'auto',      // 'auto' | 'sd-cpp' | 'openai-compat' | 'comfyui' | 'ffmpeg-kenburns'
    deviceId: '',         // '' = auto | '0' | '1' | 'cpu'
    exePath: '',
    model: '',
    endpoint: '',
    apiKey: '',
    steps: 12,
    cfgScale: 5,
    negativePrompt: '',
    vramMB: 12288,
    ramMB: 6144,
  }),
})
export const WORKFLOW_DEFAULTS = Object.freeze({
  scriptSlot: '',         // '' = auto pick chat slot
  qaSlot: '',             // '' = auto pick vision slot
  burnSubtitles: false,
  bgmPath: '',
  bgmVolume: 0.18,
})
export const DOWNLOAD_DEFAULTS = Object.freeze({
  threads: 0,               // 0 = 自动（CPU 逻辑核心 50%，上限 6）；1–16 = 手动指定并发线程数
  maxSpeedMBps: 0,          // 0 = 不限速；>0 为总下载限速（MB/s）
  retries: 3,               // 单分片 / 仓库清单瞬态失败自动重试次数（0–10）
  mirror: 'hf-mirror',      // 'hf-mirror' | 'modelscope'
  keepPartialOnError: true, // 网络闪断 / 5xx 时是否保留 .part 临时文件供断点续传
})
export const DEFAULTS = Object.freeze({
  schema: SCHEMA_VERSION,
  provider: 'npu-local',
  displayName: DEFAULT_DISPLAY_NAME,
  dataRoot: '',
  mode: 'auto',
  hybrid: HYBRID_DEFAULTS,
  oga: OGA_DEFAULTS,
  deviceBinding: DEVICE_BINDING_DEFAULTS,
  /** 全局计算基底锁定：''(未锁定/自动) | 'vulkan' | 'cuda' | 'rocm' */
  computeBase: '',
  /** 主显卡索引（字符串，如 '0' / '1'；空表示自动） */
  preferredGpu: '',
  /** 「设置 → 显卡与设备」高级功能折叠开关：开启后展开双引擎协同及高级硬件选项，且添加模型时展开完整框架参数 */
  advancedHardwareMode: false,
  bindHost: '127.0.0.1',
  // 1.1.0 网络访问开关：默认仅本机；打开后自动绑定本机 IPv4（不写死地址）
  lanAccess: false,
  // 1.2.0：局域网免 token（仅推理接口）；默认关，显式打开后 /v1/* 不再要求 Bearer
  lanNoAuth: false,
  frontPort: DEFAULT_PORT,
  readyTimeoutSec: 180,
  apiToken: '',
  updateCheck: true,
  updateMirror: '',
  /**
   * 1.9.79：用户点过「知道了」的提示 id（用户要求：点掉后**刷新页面/重启 DSH 都不再出现**）。
   *
   * 为什么存配置而不是浏览器本地存储：面板有主题纪律约束（client-contract 测试
   * 禁止源码里出现 localStorage 相关标识），而且配置项能跟着 dataRoot 一起备份。
   */
  dismissedHints: [],
  exePath: 'flm',
  flmExe: '',
  llamaExe: '',
  /**
   * 1.9.78：Strata 的终端根目录 / python / strata.py。
   * 留空 = 自动探测（%LOCALAPPDATA%\Strata\terminal\current，其次 PATH 里的 strata.cmd）。
   * 用户可填目录、strata.cmd、strata.py 或 python.exe，lib/strata.mjs 会归一。
   */
  strataExe: '',
  /**
   * 启动超时（秒）。
   *
   * 为什么是 4 小时而不是 30 分钟：Strata 首次启动要下载引擎（本机实测 537MB）
   * **加上模型**（Qwen4 Compact 实测 23.4GB）。按 1.9MB/s 算，光模型就要 3.4 小时。
   * 30 分钟会在下载到一半时把 launch 杀掉（虽然可续传，但对用户就是「启动失败」）。
   * 下载进度会每 15 秒写一行进日志，用户看得到它在动；真卡死的场景仍由这个上限兜底。
   */
  strataStartTimeoutSec: 14400,
  /** Strata 自己的数据目录（下载的模型/引擎放这里）。留空 = Strata 默认。 */
  strataDataDir: '',
  /**
   * 1.9.120：已经选择安装过的 Strata 后端变体（strata-cuda / strata-hip / strata-sycl）。
   * 供运行时安装弹窗显示「已安装」状态；实际引擎仍由 Strata 自己按后端下载。
   */
  strataInstalledBackends: [],
  backendPref: 'auto',
  // 仅控制是否允许按请求启动运行时，不代表启动时预加载。
  runtimeEnabled: true,
  /** 开机自启动：仅由 bootAutostart 两步确认接口写入；true 时 Windows 登录后由 boot-daemon 按本配置启动。 */
  bootAutostart: false,
  runtimePaths: Object.freeze(Object.fromEntries(RUNTIME_IDS.map((id) => [id, '']))),
  pinned: {},
  /**
   * 1.9.82：**懒加载 / 显存策略**（用户要求：保留响应速度的前提下压低显存）。
   *
   * 设计原则：
   *   - 显存压力优先于空闲计时：只要 GPU 剩余显存低于 minFreeVramMB，
   *     就按 LRU 回收（而不是干等 idleSec）；
   *   - 加载越慢的模型回收越保守（adaptiveIdle 用实测 loadMs 抬下限）；
   *   - Strata 有引擎级卸载（idle_unload_s）：闲置后只卸权重、服务保活，
   *     比整进程回收快得多，所以它的阈值单独给。
   */
  lazyLoad: LAZY_LOAD_DEFAULTS,
  dualEngine: DUAL_ENGINE_DEFAULTS,
  tts: TTS_DEFAULTS,
  download: DOWNLOAD_DEFAULTS,
  slots: [],
})
/** 只存在于内存 / patch 的字段，不落盘（rev = 12 hex 配置指纹，绝不写盘） */
export const INTERNAL_KEYS = ['configFile', 'logFile', 'koffiPath', 'runtimePort', 'rev']

const int = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : NaN)
const str = (v, fallback = '') => (v == null ? fallback : String(v))
const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback)

/* ------------------------------------------------------------ 暴露面 / token */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'])

/** 是否回环地址（空值 = 默认回环）。审计 R-01/R-02：只有回环才允许无 token 访问。 */
export function isLoopbackHost(host) {
  const h = String(host == null ? '' : host).trim().toLowerCase()
  if (!h || LOOPBACK_HOSTS.has(h)) return true
  return /^127\./.test(h)
}

/** 占位值（面板把 JSON null/undefined/true/false 序列化成字符串后写回是事故来源） */
const TOKEN_PLACEHOLDERS = new Set(['null', 'undefined', 'true', 'false'])

/** Windows 系统解释器（即便不在 Windows 目录也拒绝，防 PA-04 的 cmd.exe/powershell payload） */
const BLOCKED_EXE_BASENAMES = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe',
  'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'certutil.exe', 'bitsadmin.exe',
])

/**
 * 审计 PA-04 纵深防御：可执行路径不接受 UNC、Windows 系统目录与系统解释器。
 * 相对名（如 `flm`，走 PATH 查找）与普通目录（D:\Apps、Program Files）保持可用。
 * @returns {{value: string, warning: string}}
 */
export function sanitizeExePath(raw, fallback = '') {
  if (raw != null && typeof raw !== 'string') return { value: '', warning: '可执行路径必须是字符串' }
  const text = str(raw, fallback).trim()
  if (!text) return { value: '', warning: '' }
  if (/[\u0000-\u001f\u007f]/.test(text)) return { value: '', warning: '可执行路径不能包含控制字符' }
  if (/^[\\/]{2}/.test(text)) return { value: '', warning: `拒绝 UNC 可执行路径（可能泄露凭据）：${text}` }
  const base = text.split(/[\\/]/).pop().toLowerCase()
  if (BLOCKED_EXE_BASENAMES.has(base)) {
    return { value: '', warning: `拒绝把系统解释器配置成推理后端：${text}` }
  }
  if (/^[a-z]:[\\/]windows[\\/]/i.test(text) || /^[\\/]windows[\\/]/i.test(text)) {
    return { value: '', warning: `拒绝 Windows 系统目录下的可执行文件：${text}` }
  }
  return { value: text, warning: '' }
}

function sanitizeLocalPath(raw, label, warnings) {
  const text = str(raw).trim()
  if (!text) return ''
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    if (Array.isArray(warnings)) warnings.push(`${label} 不能包含控制字符，已忽略`)
    return ''
  }
  if (/^[\\/]{2}/.test(text)) {
    if (Array.isArray(warnings)) warnings.push(`拒绝 UNC 路径（可能泄露凭据）：${label}`)
    return ''
  }
  return text
}

/**
 * 探测本机可用的 IPv4（用于「局域网访问」开关；不写死地址）。
 * 跳过回环与 169.254/16（APIPA）；优先常见物理网卡顺序。
 * @returns {string} 形如 192.168.1.6；没有则 ''
 */
export function detectLanIPv4() {
  try {
    const nets = os.networkInterfaces()
    for (const name of Object.keys(nets || {})) {
      if (/^(lo|loopback)/i.test(name)) continue
      for (const ni of nets[name] || []) {
        if (!ni || ni.family !== 'IPv4' || ni.internal) continue
        const addr = String(ni.address || '')
        if (!addr || /^127\./.test(addr) || /^169\.254\./.test(addr)) continue
        return addr
      }
    }
  } catch { /* ignore */ }
  return ''
}

/**
 * 审计 R-02 / P0-C：apiToken 归一化。
 *   - null/undefined/true/false（含对应字符串）与空白 → 视为未设置（token = ''）
 *   - 长度 < 16 → weak（**保留原值**，由 warnings / health 提示风险）
 * @param {any} raw
 * @param {{bindHost?: string}} [opts]
 * @returns {{token: string, weak: boolean, reason: string}}
 */
export function sanitizeApiToken(raw, opts = {}) {
  let text = ''
  let placeholder = false
  if (raw == null) {
    text = ''
  } else if (typeof raw === 'boolean') {
    placeholder = true
    text = String(raw)
  } else {
    text = String(raw).trim()
    if (text && TOKEN_PLACEHOLDERS.has(text.toLowerCase())) placeholder = true
  }
  const token = placeholder ? '' : text
  const weak = !!token && token.length < 16
  let reason = ''
  if (placeholder) reason = `placeholder:${text}`
  else if (!token) reason = 'empty'
  else if (weak) reason = `weak:${token.length}`
  else reason = 'strong'
  return { token, weak, reason }
}

/* ------------------------------------- DEP-07 配置语义自检（只 warning，不静默改选择） */

/** 与"模型家族"无关的词（设备/任务/格式/量化），不参与 name↔model 家族比对 */
const NAME_STOPWORDS = new Set([
  'npu', 'gpu', 'cpu', 'gguf', 'llm', 'chat', 'model', 'models', 'instruct', 'instruct2', 'chatml',
  'vulkan', 'rocm', 'cuda', 'local', 'server', 'api', 'exe', 'think', 'turbo', 'quant', 'fp', 'int',
])

/** 从文本提取"模型家族词"（去数字/标点/停用词；用于 name 与 model 是否同族） */
function familyTokens(text) {
  const out = new Set()
  for (const rawTok of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    const letters = rawTok.replace(/[0-9]/g, '')
    if (letters.length < 2 || NAME_STOPWORDS.has(letters)) continue
    out.add(letters)
  }
  return out
}

/**
 * name / model 是否像同一模型家族。
 * @returns {boolean|null} null = 无法判断（某一侧没有可识别关键词，如纯中文名）
 */
function sameModelFamily(a, b) {
  const A = familyTokens(a)
  const B = familyTokens(b)
  if (!A.size || !B.size) return null
  for (const x of A) {
    for (const y of B) {
      if (x === y) return true
      const short = x.length <= y.length ? x : y
      const long = x.length <= y.length ? y : x
      if (short.length >= 3 && long.startsWith(short)) return true // qwen ⊂ qwen3、embed ⊂ embedding
    }
  }
  return false
}

/** 模型名/路径比较（大小写不敏感；.gguf 路径按 basename 比较） */
function sameModelName(a, b) {
  const A = String(a || '').trim().toLowerCase()
  const B = String(b || '').trim().toLowerCase()
  if (!A || !B) return false
  if (A === B) return true
  const baseOf = (v) => path.basename(v.replace(/\\/g, '/'))
  return baseOf(A) === baseOf(B)
}

/** 时间戳（Windows 文件名安全）：20261031-020426-123 */
export function timestamp(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-` +
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${p(date.getMilliseconds(), 3)}`
}

/** 原子写 JSON：先写同目录 tmp，再 rename 覆盖。进程被杀也不会留下半截 JSON。 */
export function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  const body = JSON.stringify(obj, null, 2) + '\n'
  try {
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, body)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    let lastErr = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmp, file)
        lastErr = null
        break
      } catch (e) {
        lastErr = e
        if (attempt < 3 && (e.code === 'EPERM' || e.code === 'EBUSY')) {
          const until = Date.now() + 25 * (attempt + 1)
          while (Date.now() < until) { /* brief spin retry for Windows AV/reader lock */ }
          continue
        }
        throw e
      }
    }
    if (lastErr) throw lastErr
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

export function readJsonFile(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw new Error(`无法读取配置文件 ${file}，原文件未覆盖：${e.message}`, { cause: e })
  }
  try {
    const j = JSON.parse(text)
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('配置顶层必须是 JSON 对象')
    return j
  } catch (e) {
    throw new Error(`配置文件损坏或格式无效 ${file}，原文件已保留，请修复后重试：${e.message}`, { cause: e })
  }
}

/* ------------------------------------------------------------ 槽位归一化 */

function looksLlamaSlot(slot) {
  const args = Array.isArray(slot && slot.args) ? slot.args : []
  return args.some((a) => String(a) === '-m') || /^llamacpp/.test(str(slot && slot.backend))
}

function inferBackend(slot) {
  const raw = str(slot && slot.backend).trim()
  if (raw) return raw
  return looksLlamaSlot(slot) ? 'llamacpp-vulkan' : 'flm'
}

function modelKey(backend, model) {
  return `${backend}\u0000${String(model || '').trim().toLowerCase()}`
}

function catalogHas(opts, backend, model) {
  const known = opts && opts.models
  if (!known || !model) return null
  const m = String(model).trim().toLowerCase()
  const base = path.basename(String(model).replace(/\\/g, '/')).toLowerCase()
  if (backend === 'flm' || backend === 'npu') {
    const list = known.flm
    if (!Array.isArray(list)) return null
    return list.some((x) => {
      const v = String(x && typeof x === 'object' ? (x.id || x.model) : x).trim().toLowerCase()
      return v === m || v === base
    })
  }
  if (/^llamacpp/.test(backend)) {
    const list = known.gguf
    if (!Array.isArray(list)) return null
    return list.some((x) => {
      const v = String(x && typeof x === 'object' ? (x.file || x.path || x.model) : x)
      return path.basename(v.replace(/\\/g, '/')).toLowerCase() === base
    })
  }
  return null
}

/**
 * 从模型标识取出「文件名主干」（1.9.40）。
 *
 * 用于 `normalizeSlot` 里 name 的兜底：模型可能是
 *   - 完整路径 `D:\mods\Ling-3.0-tiny.gguf` → `Ling-3.0-tiny`
 *   - 裸文件名   `Ling-3.0-tiny.gguf`        → `Ling-3.0-tiny`
 *   - flm 的模型 tag `hy-mt2-flash:1.8b`     → 原样（不含路径分隔符，不是文件）
 *
 * 关键点：**绝不返回路径**。旧代码用完整 `model` 当 name，
 * 直接导致界面显示一长串盘符路径，并通过 project() 污染 alias。
 */
function fileStem(v) {
  const s = str(v).trim()
  if (!s) return ''
  // 不含路径分隔符的（flm tag 之类）原样返回，别把 `hy-mt2-flash:1.8b` 当文件切
  if (!/[\\/]/.test(s) && !/\.gguf$/i.test(s)) return s
  return path.basename(s.replace(/\\/g, '/')).replace(/\.gguf$/i, '')
}

/**
 * 按主模型路径找同目录的配套 mmproj（1.9.40）。
 *
 * 与 `lib/mods.mjs` 的 `findSiblingMmproj` 同一套规则，
 * 但这里**不能 import 它**：`mods.mjs` 依赖 config 层之上的一些东西，
 * 反向 import 会形成循环。规则本身很短，复制一份并加测试锁住一致性。
 *
 * 匹配规则，从确定到不确定：
 *   1. **同名核心词**：`LFM3-Omni-2B-*` ↔ `mmproj-LFM3-Omni-2B-*`
 *   2. **目录里只有一个 mmproj** → 可以安全推断
 *   3. 多个且对不上 → **返回空，不猜**
 *
 * 为什么宁可不配：配错投影文件的表现是「加载成功但输出乱码 / 维度不匹配」，
 * 比「明确不支持」难查得多。
 */
 /**
  * 按主模型路径找配套 mmproj。
  *
  * 1.9.75：**改成复用 mods.mjs 的实现，不再维护第二份副本**。
  *
  * 为什么必须删掉旧副本：这里曾经有一份「只认 \`/^mmproj/i\` 开头」的内部实现，
  * 而 mods.mjs 那份已经改成「任意位置含 mmproj」。两份逻辑一分叉，
  * 就出现了这个真实故障：
  *
  *     mods.mjs 正确认出 Index-Translate-2B.mmproj-f16.gguf
  *     config.mjs 的旧副本认不出来 → normalizeSlot 推断出 mmproj=''
  *     → router INI 里没有 mmproj = 行 → 多模态模型加载失败
  *
  * 单一事实来源比「两处都改」可靠得多。
  */
 function fileSiblingMmproj(modelPath) {
   return findSiblingMmproj(modelPath)
 }

 function fileSiblingMtp(modelPath) {
   return findSiblingMtp(modelPath)
 }


/**
 * 让槽位模板 args 里的 `--mmproj` / `--mmproj=` 与结构字段 `slot.mmproj` 保持一致。
 *
 * 1.9.79：`slot.mmproj` 是唯一事实来源。历史配置里 args 模板（slotFor 生成）自带一份
 * `--mmproj <path>`，router 的 INI 生成器会把模板翻译成键值，于是两份数据会打架：
 * 结构字段清空后 INI 里仍有 mmproj 行；两份不一致时模板那份覆盖用户的选择。
 * 这里把 args 里的副本同步成结构字段的值；结构字段为空就整段移除。
 */
function syncMmprojArgs(slot) {
  const args = slot && Array.isArray(slot.args) ? slot.args : null
  if (!args || !args.length) return
  const want = String((slot && slot.mmproj) || '').trim()
  /**
   * 第五轮 R5-CONFIG-04：旧实现只处理第一个 `--mmproj`/`-mm` 空格写法与第一个
   * `--mmproj=`，漏了合法短名等号写法 `-mm=<path>` 以及重复出现的副本。
   * 这里一次遍历处理所有形态（--mmproj / -mm / --mmproj= / -mm=）：
   *   - want 为空：全部移除（连同空格写法的值）；
   *   - want 非空：全部改写成 want，并保留各处原有的选项写法，不重复追加。
   */
  const out = []
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i])
    if (a === '--mmproj' || a === '-mm') {
      const next = args[i + 1]
      const hasValue = next !== undefined && !String(next).startsWith('-')
      if (hasValue) i += 1
      if (!want) continue
      out.push(a, want)
      continue
    }
    const eq = /^(--mmproj|-mm)=/.exec(a)
    if (eq) {
      if (!want) continue
      out.push(eq[1] + '=' + want)
      continue
    }
    out.push(args[i])
  }
  slot.args = out
}
function normalizeSlot(raw, index, usedIds, usedModels, warnings, opts) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const backend = inferBackend(src)
  const model = str(src.model).trim()
  let id = str(src.id || model).trim().replace(/[^\w.-]/g, '')
  if (!id) id = `slot${index + 1}`
  if (usedIds.has(id)) {
    let n = 2
    while (usedIds.has(`${id}-${n}`)) n += 1
    warnings.push(`槽位 id 重复：${id} → 已重命名为 ${id}-${n}`)
    id = `${id}-${n}`
  }
  usedIds.add(id)

  const out = {
    ...src,
    id,
    backend,
    model,
    /**
     * 1.9.40：`name` 的兜底**绝不能是 `model`（完整文件路径）**。
     *
     * 旧写法 `str(src.name).trim() || model || id` 有两个问题：
     *
     * 1. `model` 是完整路径（`D:\LM_Studio_Models\mods\...\Ling-3.0-...gguf`）。
     *    把路径当展示名会泄露本机目录结构，界面上也完全没法看。
     *
     * 2. 更隐蔽的是它会**污染 alias**。`inference.project()` 里旧代码是
     *    `slot.alias || slot.name || basename(model)`——`name` 一旦是文件名，
     *    alias 就跟着变成文件名。这就是用户反馈的：
     *
     *      「每次重启 DSH 的 NPU 插件都会概率出现 LING 3 的调用名变成文件名」
     *
     *    「概率」的来源：只有那条配置的 `name` 字段缺失时才触发，
     *    而 normalize 在每次加载/保存时都会跑，所以看起来是随机的。
     *
     * 现在的顺序：name → alias → role → 文件名主干（去扩展名）→ id
     * 全部不含路径分隔符。
     */
    name: str(src.name).trim()
      || str(src.alias).trim()
      || str(src.role).trim()
      || fileStem(model)
      || id,
    contextWindow: int(src.contextWindow) > 0 ? int(src.contextWindow) : SLOT_DEFAULTS.contextWindow,
    think: bool(src.think, SLOT_DEFAULTS.think),
    embed: bool(src.embed, SLOT_DEFAULTS.embed),
    alsoServes: Array.isArray(src.alsoServes)
      ? src.alsoServes.map((x) => str(x).trim()).filter(Boolean)
      : [],
    idleSec: Number.isFinite(Number(src.idleSec)) && Number(src.idleSec) >= 0 ? Number(src.idleSec) : SLOT_DEFAULTS.idleSec,
    /**
     * 1.9.70：常驻开关。**必须在这里显式列出来**。
     *
     * normalizeSlot 产出的是**重新构造**的对象（不是 ...src 展开），所有需要
     * 落盘的字段都得显式写——1.9.40 就因为漏了 mmproj，配置存一次字段就被剥掉
     * （见下面 mmproj 那段注释）。这个字段漏了，用户点一次常驻、面板轮询保存
     * 一次配置就回到 OFF，表现为「按钮点了没反应」。
     */
    keepLoaded: bool(src.keepLoaded, SLOT_DEFAULTS.keepLoaded),
    enabled: bool(src.enabled, SLOT_DEFAULTS.enabled),
    llm: bool(src.llm, SLOT_DEFAULTS.llm),
    /**
     * 1.9.40 补：多模态投影文件（mmproj）。
     *
     * 1.9.39 只改了 `slotFor()` 和 INI 生成，**漏了配置归一化这一层**，
     * 结果对端重启后 INI 里依然没有 `mmproj =` 行——因为槽位配置里
     * 根本没这个字段（`s.mmproj` 永远是 undefined），生成逻辑一次没执行。
     *
     * 这个坑很典型：normalizeSlot 产出的是一份**重新构造**的对象，
     * 所有需要落盘的字段必须在这里显式列出来。`...src` 展开看似能带上，
     * 但**旧槽位存的时候就没有这个字段**，展开也带不出来。
     *
     * 所以这里主动算：显式给了就用，否则按 model 路径推断同目录的
     * `mmproj-*.gguf`（和 scanMods / slotFor 用的是同一套规则）。
     *
     * 推断不出来就留空——绝不瞎配（配错投影文件比不配更难查）。
     */
    // 2026-12-23 用户要求：只要有同目录附带的 mmproj / MTP 就默认挂载（embed 槽位同样适用）。
    // 用户显式禁用（disableMmproj / disableMtp）时不再自动挂接；显式填写路径优先；没填时从同目录推断。
    disableMmproj: src.disableMmproj === true,
    disableMtp: src.disableMtp === true,
    tablePlacement: /^(vram|ram|disk)$/.test(str(src.tablePlacement).trim().toLowerCase())
      ? str(src.tablePlacement).trim().toLowerCase()
      : '',
    mmproj: src.disableMmproj === true ? '' : (str(src.mmproj).trim() || fileSiblingMmproj(model)),
    // MTP 草稿：扫描到同目录的 mtp-*.gguf 就默认作为 --model-draft 挂上（见 router / supervisor）。
    mtp: src.disableMtp === true ? '' : (str(src.mtp).trim() || fileSiblingMtp(model)),
    // 1.9.17：多模型分流需要的两个字段
    //   alias —— 对外 model id，客户端 POST /v1/... 时填它就能路由到这个槽位
    //   role  —— 用途（chat/memory/translate/vision/stt），供记忆插件等按用途选模型
    // 不写进 normalize 的话，保存一次就会被剥掉，多模型配置根本存不住。
    alias: str(src.alias).trim(),
    ...(src.aliasExplicit === true ? { aliasExplicit: true } : {}),
    ...(src.backendPinned === true ? { backendPinned: true } : {}),
    role: str(src.role).trim() || SLOT_DEFAULTS.role,
    /**
     * 1.9.76：任务列表必须**显式**归一化，道理和 keepLoaded / mmproj 一样——
     * normalizeSlot 是重新构造的对象，漏一个字段就等于「保存一次就丢掉」。
     * 只保留认识的 id，手写的脏值直接丢弃（不认识的任务名会让下游判错能力）。
     */
    tasks: normalizeTasks(src.tasks),
    stale: !!src.stale,
  }
  if (Array.isArray(src.args)) {
    out.args = src.args.map((a) => str(a))
    /**
     * 1.9.79 修：**args 里的 `--mmproj` 必须与结构字段 `out.mmproj` 保持一致**。
     *
     * 真实配置：memory 槽位的 args 是 slotFor 生成的模板，里面带着
     * `--mmproj <WeMM 的投影文件>`；而结构字段 mmproj 是另一份。router 的 INI 生成器
     * 会把模板 args 翻译成键值（`--mmproj` → `mmproj = ...`），于是：
     *   - 结构字段清空后（embedding 槽位自动修正），INI 里**仍然**有 mmproj 行；
     *   - 两份不一致时，后写的那份（模板）覆盖结构字段，用户在面板改投影文件不生效。
     * 结构字段是唯一事实来源：这里把 args 里的副本同步过去（没有就移除）。
     */
    syncMmprojArgs(out)
    if (!out.args.length) delete out.args
  } else {
    delete out.args
  }

  // 1) embed 只允许挂在非 LLM 槽位（修 0.13 chat 槽位带 --embed 1 却服务错模型的问题）
  if (out.embed && out.llm !== false) {
    out.embed = false
    warnings.push(`槽位 ${out.id} 是 LLM 槽位，embed 已关闭（embedding 需要独立的非 LLM 槽位）`)
  }

  // 2) 重复 backend+model：只留第一个，其余停用（不静默删，用户仍能在面板看到/改）
  const key = modelKey(backend, out.model)
  if (out.model && usedModels.has(key)) {
    if (out.enabled) {
      out.enabled = false
      warnings.push(`槽位 ${out.id} 与更早的槽位使用同一模型 ${out.model}，已停用避免抢占`)
    }
  } else if (out.model) {
    usedModels.add(key)
  }

  /**
   * 2.5) 1.9.59：**模型族与框架不匹配**时警告（不静默改、也不丢弃数据）。
   *
   * 判据只用于「能确定形状」的情况：
   *   - flm / onnx 框架下出现 `.gguf` 路径 → 一定是放错了（FLM 用标签、OGA 用目录）
   *   - llama.cpp 框架下出现 `.onnx` / OGA 模型包路径 → 一定是放错了
   * 反过来「llama.cpp 下没有 .gguf 后缀」不能报警 —— 历史配置里可能存的是
   * 裸文件名（find 会按名字补全），报错会把正常配置误伤。
   *
   * 为什么不直接删掉这个槽位：配置是用户的资产，程序自动删数据是最不该做的事。
   * 标 stale + 警告，让面板显示出来，用户自己决定改还是删。
   */
  if (out.model) {
    const fam = modelFamilyOfBackend(backend)
    const modelFam = modelFamilyOfModel(out.model)
    if (fam && modelFam && fam !== modelFam) {
      out.stale = true
      warnings.push(`槽位 ${out.id} 的模型类型与框架不匹配：`
        + `${fam === 'gguf' ? 'llama.cpp 只能用 .gguf' : fam === 'flm' ? 'FastFlowLM 只吃它自己的模型标签' : 'AMD OGA 只吃 ONNX 模型包'}`
        + `，当前填的是 ${out.model}`)
    }
  }

  // 3) 模型不存在于后端清单：只标 stale + 警告，绝不静默改模型
  if (out.model) {
    const has = catalogHas(opts, backend, out.model)
    if (has === false) {
      out.stale = true
      warnings.push(`槽位 ${out.id} 的模型不存在：${out.model}（面板里可重选）`)
    } else if (has === true) {
      out.stale = false
    }
  } else if (out.enabled) {
    out.stale = true
    warnings.push(`槽位 ${out.id} 没有填模型，已标记为缺失`)
  }

  // 4) DEP-07：显示名与模型不一致（例：name 写 "Qwen3.5 0.8B"，model 却是 hy-mt2-flash:1.8b）
  /**
   * 1.9.79 修：**显示名就是用途名（name === role）时不算不一致**。
   *
   * 自动建槽（slotFor）与旧配置里，name 常常就是 role：vision / memory / organize。
   * 对「用固定用途名跑任意模型」的槽位来说，这是**有意的命名**，不是配置错误。
   * 可这条告警会对它照报不误 —— 本机 5 条配置警告里有 3 条是这种噪音，
   * 把真正要修的那两条（局域网免 token、embedding 模型当 LLM 槽位）淹掉，
   * 面板「配置」项也永远是黄灯。
   *
   * 注意不能放宽成「name 出现在 role 里就不报」：那样 `Qwen3.5 0.8B (NPU)` 这类
   * 真正的错名也会被放过。只认完全相等。
   */
  const nameIsRole = !!String(out.role || '').trim()
    && String(out.name || '').trim().toLowerCase() === String(out.role || '').trim().toLowerCase()
  if (out.model && out.name && out.name !== out.model && !nameIsRole) {
    if (sameModelFamily(out.name, out.model) === false) {
      warnings.push(`槽位 ${out.id} 的显示名与模型不一致：name=${out.name} / model=${out.model}`)
    }
  }

  // 5) DEP-07：alsoServes 非空但 embed 不为 true → /v1/models 会暴露该模型，但请求必然失败
  if (out.alsoServes.length && out.embed !== true) {
    warnings.push(`槽位 ${out.id} 的 alsoServes 需要 embed:true，否则该模型会被 /v1/models 暴露但请求必然失败`)
  }

  // 6) DEP-07：embedding 模型不应作为 LLM 槽位（例：embed-gemma:300m + llm:true）
  /**
   * 1.9.79：**这条从「只告警」升级成「按模型能力自动修正」**。
   *
   * 本机真实配置就是反例：WeMM-Embedding-2B 被配成 memory 槽位，但 llm:true / embed:false。
   * 结果三头落空 ——
   *   1. INI 不写 `embeddings = true` → `/v1/embeddings` 返回 501；
   *   2. `/v1/models` 也不该广告 embedding 能力（见 model-tasks 的同款修复）；
   *   3. 当 chat 模型用又必然失败（embedding 模型没有生成能力）。
   * 用户手里这个槽位是**完全用不了**的，而面板只给一条「不应作为 LLM 槽位」的黄字，
   * 没有任何入口告诉他该怎么改。
   *
   * 为什么这里可以改配置：改的是 **llm/embed 两个能力标志**（模型能力的事实），
   * 不是「用户选哪个模型」这个资产。DEP-07 那条「不静默改模型选择」仍然成立。
   * 同时把自动推断出来的 mmproj 清掉（embedding 槽位不需要视觉投影，白占 640MB；
   * 用户显式填的仍然保留 —— 那是 1.9.79 的另一个修复）。
   */
  /**
   * 第六轮 R6-LEAD-02：只按**模型文件名**判定 embedding 模型，不能匹配整个绝对路径。
   * 旧实现 `/embed/i.test(out.model)` 会把放在 `D:\\embedded-models\\qwen3.gguf`
   * 之类父目录下的普通对话模型也误改成 llm:false/embed:true 并清空 mmproj。
   */
  const modelBaseName = String(out.model || '').split(/[\\/]/).pop() || ''
  if (modelBaseName && out.llm !== false && /embed/i.test(modelBaseName)) {
    out.llm = false
    out.embed = true
    /**
     * 2026-12-23：embed 槽位也不清空附带 mmproj —— 按用户要求只要有附件就默认挂载。
     */
    // 2026-12-23：不再清空 mmproj —— 用户要求只要模型附带 mmproj 就默认挂载。
    syncMmprojArgs(out)
    warnings.push(`槽位 ${out.id} 的模型 ${out.model} 是 embedding 模型，已按模型能力改为向量槽位（llm:false / embed:true）；附带的 mmproj 保持默认挂载`)
  }

  // 6.5) 第五轮 R5-TASKS-02：llm:false 且 embed:false 等于什么都不能做，必须给出警告（不静默篡改）
  if (out.llm === false && out.embed !== true) {
    warnings.push(`槽位 ${out.id} 同时关闭了 llm 与 embedding（llm:false / embed:false），没有任何可用能力；请按该模型的实际情况打开其中一个，或移除/禁用该槽位`)
  }

  /**
   * 7) 1.9.40：存量脏数据自愈——`name` / `alias` 曾被写成文件名或路径。
   *
   * 用户反馈「每次重启都会概率出现 LING 3 的调用名变成文件名」。
   * 只修 normalize 的兜底顺序**不够**：已经写坏的字段会被 `...src` 原样带过来
   * （`str(src.name).trim()` 非空就直接用），所以坏值永远好不了。
   *
   * 这里显式识别并修正三类脏值：
   *   - 含路径分隔符   `D:\mods\xxx.gguf`
   *   - 带 .gguf 后缀  `xxx.gguf`
   *   - 盘符开头       `D:`
   *
   * 修正顺序：alias → role → 文件名主干 → id，与上面的兜底一致，
   * 保证「修完再跑一次 normalize 不会再变」。
   */
  const looksLikePath = (v) => /[\\/]/.test(v) || /^[A-Za-z]:/.test(v)
  const looksLikeFile = (v) => /\.gguf$/i.test(v)
  /**
   * 第三种脏值（1.9.40 补）：**等于模型文件名主干**。
   *
   * 对端真实配置就是这个形态：
   *   alias = "Ling-3.0-tiny-abliterated-APEX-I-Compact"
   *   model = "D:\...\Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf"
   *
   * 它既没有路径分隔符、也没有 `.gguf` 后缀，所以前两条规则都识别不出来——
   * 但用户看到的恰恰就是「调用名变成了文件名」，
   * 界面上还会弹出「与模型同名，建议改成 chat」的提示。
   *
   * 这就是「概率出现」的最后一环：alias 被写成去扩展名的文件名。
   */
  const stem = fileStem(model)
  const looksLikeModelStem = (v) => {
    if (!stem) return false
    const a = String(v || '').trim().toLowerCase()
    if (!a) return false
    // 只认「完全等于主干」或「主干+量化后缀」这两种，避免误伤用户起的相近名字
    return a === stem.toLowerCase() || a.startsWith(stem.toLowerCase() + '-')
  }
    /**
     * 1.9.42：**只有 model 真是文件路径/文件名时才启用「主干」判定**。
     *
     * 漏加这个前提会误伤 flm 的 tag。实测：
     *   model = 'hy-mt2-flash:1.8b'（flm 的模型标识，**不是文件**）
     *   name  = 'hy-mt2-flash:1.8b'
     * `fileStem` 对不含路径和 `.gguf` 的值原样返回，于是
     * `looksLikeModelStem(name)` 拿它跟自己比，必然相等 → 判为脏
     * → 把用户合法的 tag 改成了 `chat`。
     *
     * 判据：`fileStem(model) !== model` 说明确实做过「去路径/去扩展名」，
     * 即 model 是个文件；否则 model 本身就是 tag，不该套主干规则。
     */
    const modelIsFile = Boolean(fileStem(model)) && fileStem(model) !== String(model || '').trim()
  const repaired = []
  /**
   * 顺序很关键：**先修 alias，再修 name**。
   *
   * 反过来的话，name 修正时会去读 `out.alias`——而它此刻可能还是脏值，
   * 于是 name 被修成另一个脏值（实测踩过：
   * `{alias:'Ling-3.0-tiny.gguf', name:'Ling-3.0-tiny.gguf'}` 修完
   * name 仍是 `Ling-3.0-tiny.gguf`，因为把它当成了 alias）。
   */
  const isDirtyAlias = (v) => looksLikePath(v) || looksLikeFile(v) || (!out.aliasExplicit && modelIsFile && looksLikeModelStem(v))
  if (out.alias && isDirtyAlias(out.alias)) {
    /**
     * alias 是对外 model id，脏了影响更大：客户端配的 model 名会失配。
     * 修成 role / 文件名主干。
     */
    repaired.push(out.alias)
    out.alias = str(out.role).trim() || fileStem(model) || id
  }
  if (out.name && isDirtyAlias(out.name)) {
    repaired.push(out.name)
    out.name = str(out.alias).trim()
      || str(out.role).trim()
      || fileStem(model)
      || id
  }
  if (repaired.length) {
    warnings.push(
      `槽位 ${out.id} 的调用名曾是文件名/路径（${repaired.map((x) => JSON.stringify(x)).join('、')}），`
      + `已修正为 ${JSON.stringify(out.alias || out.name)}`,
    )
  }
  return out
}

/* ------------------------------------------------------------- 归一化主体 */

/** 每个后端的设备号形态（llama.cpp --list-devices 的前缀；Strata 用物理卡序号） */
const DEVICE_ID_PATTERNS = Object.freeze({
  /**
   * 1.9.108：序号限定 1~9 位。原来 `\d+` 不限位数，靠外层「文本长度 ≤ 32」挡垃圾输入；
   * 多设备绑定把长度上限放宽到 64 后，`ROCm999…`（40 位）就会漏进来 —— 这里直接卡住数字位数。
   */
  'llamacpp-vulkan': { re: /^Vulkan(\d{1,9})$/i, prefix: 'Vulkan' },
  'llamacpp-rocm': { re: /^ROCm(\d{1,9})$/i, prefix: 'ROCm' },
  'llamacpp-cuda': { re: /^CUDA(\d{1,9})$/i, prefix: 'CUDA' },
  /**
   * 1.9.80：Strata 的 `--gpu <n>` 要的是**物理卡序号**（0 / 1 / …），不是后端设备号。
   *
   * 之前这里漏了 strata 条目：DEVICE_BINDING_BACKENDS 里有它，循环里
   * `const rule = DEVICE_ID_PATTERNS[id]` 拿到 undefined，只要值非空就会在
   * `rule.re` 上抛 TypeError —— 面板里给 Strata 选一张卡再保存直接 500。
   * 短于 32 字符的值会真的走到那一步；长文案（旧版下拉的整串选项）反而被长度
   * 判断挡掉，只发一条「已忽略」告警，所以这个崩溃一直没被测试覆盖到。
   */
  strata: { re: /^(\d{1,9})$/, prefix: '', numeric: true, kind: '物理卡序号', hint: '0' },
})

/**
 * 校验「多显卡绑定」：只接受该后端真实形态的设备号，例如
 * `{ 'llamacpp-vulkan': 'Vulkan1', 'llamacpp-cuda': 'CUDA0' }`。
 * 空 / 'auto' = 交给后端自动挑；跨后端的设备号（比如给 vulkan 填 CUDA0）直接拒绝并告警。
 * 大小写统一成 `Vulkan0` / `CUDA0` / `ROCm0`，避免面板与日志比对时假不一致。
 * Strata 例外：它存的是**物理卡序号**（`0` / `1`），不是后端设备号。
 */
export function validateDeviceBinding(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const value = { ...DEVICE_BINDING_DEFAULTS }
  const warnings = []
  for (const id of DEVICE_BINDING_BACKENDS) {
    const text = str(src[id], '').trim()
    if (!text || text.toLowerCase() === 'auto') continue
    const rule = DEVICE_ID_PATTERNS[id]
    if (!rule) continue
    /**
     * 1.9.108：**多设备绑定**（双卡均衡）。
     *
     * 用户场景：Tesla T10 换成带 Vulkan 的驱动后，Vulkan 后端能同时枚举到
     * AMD + NVIDIA 两张卡；此时绑定的不该只有「二选一」，还要能「两张一起用」。
     * 配置值形如 `Vulkan0,Vulkan1`，拆开后逐个按单设备规则校验：
     *   - 每段都必须属于该后端（`Vulkan0,CUDA1` 这种跨后端混填直接拒绝）；
     *   - 最多 8 张，避免脏配置撑爆环境变量；
     *   - Strata 例外：它的值是物理卡序号且只能单卡（Strata 自己选卡）。
     */
    if (rule.numeric) {
      const m = text.length <= 32 ? rule.re.exec(text) : null
      if (!m) {
        warnings.push(`deviceBinding.${id}：只接受${rule.kind}（形如 ${rule.hint} 的数字），已忽略 ${JSON.stringify(text)}`)
        continue
      }
      value[id] = rule.prefix + String(Number(m[1]))
      continue
    }
    const parts = text.length <= 64 ? text.split(',').map((x) => x.trim()).filter(Boolean) : []
    const normalized = []
    let bad = ''
    for (const part of parts) {
      const m = rule.re.exec(part)
      if (!m) { bad = part; break }
      normalized.push(rule.prefix + m[1])
    }
    if (!parts.length || bad || parts.length > 8) {
      warnings.push(`deviceBinding.${id}：只接受形如 ${rule.prefix}0 的设备号（多卡用逗号分隔，如 ${rule.prefix}0,${rule.prefix}1），已忽略 ${JSON.stringify(text)}`)
      continue
    }
    value[id] = normalized.join(',')
  }
  return { value, warnings }
}

/**
 * 归一化（纯函数，加载与保存都跑）。窗口外的字段原样保留（向前兼容旧配置）。
 * @param {object} raw
 * @param {{models?: {flm?: any[], gguf?: any[]}}} [opts] 已知模型清单；给了才做 stale 判定
 * @returns {{config: object, warnings: string[]}}
 */
export function normalizeConfig(raw, opts = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const warnings = []
  /** 1.9.131：安全/暴露面提示不进 configWarnings —— 它们不是自动修正，由自检「访问控制」项单独承载 */
  const securityNotices = []
  const out = {}

  // 先原样拷贝（保留 flmSlots/backendPref 等旧字段，迁移后再清）
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    out[k] = v
  }

  out.schema = SCHEMA_VERSION
  out.provider = str(src.provider).trim() || DEFAULTS.provider
  out.displayName = str(src.displayName).trim() || DEFAULT_DISPLAY_NAME
  out.dataRoot = sanitizeLocalPath(src.dataRoot, 'dataRoot', warnings)
  out.mode = MODES.includes(src.mode) ? src.mode : DEFAULTS.mode
  if (src.mode && !MODES.includes(src.mode)) warnings.push(`未知 mode：${src.mode}，已回退 auto`)

  // Retire request-level mixing. Keep the old settings as inert migration data,
  // never turn an FLM/GGUF pair into a falsely advertised OGA hybrid model.
  const hsrc = src.hybrid && typeof src.hybrid === 'object' ? src.hybrid : {}
  const legacyHybrid = hsrc.mode && hsrc.mode !== 'oga'
  if (legacyHybrid) {
    out.legacyHybrid = src.legacyHybrid || { ...hsrc }
    warnings.push('旧的请求级混合框架已退役；AMD 混合需要配套 OGA 环境和一个 hybrid ONNX 模型包')
  }
  out.hybrid = { enabled: src.backendPref === 'amd-hybrid' && !legacyHybrid, mode: 'oga' }
  const oga = validateOgaConfig(src.oga)
  out.oga = oga.value
  warnings.push(...oga.warnings)
  // 1.8.0：多显卡绑定（只允许该后端形态的设备号；无效值忽略并告警，不静默改选择）
  const binding = validateDeviceBinding(src.deviceBinding)
  out.deviceBinding = binding.value
  warnings.push(...binding.warnings)

  // ---- 1.9.82：懒加载 / 显存策略（逐字段校验，缺省给默认） ----
  const llSrc = src.lazyLoad && typeof src.lazyLoad === 'object' ? src.lazyLoad : {}
  const clampInt = (v, min, max, fallback) => {
    const n = int(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  out.lazyLoad = {
    enabled: bool(llSrc.enabled, LAZY_LOAD_DEFAULTS.enabled) === true,
    minFreeVramMB: clampInt(llSrc.minFreeVramMB, 0, 262144, LAZY_LOAD_DEFAULTS.minFreeVramMB),
    adaptiveIdle: bool(llSrc.adaptiveIdle, LAZY_LOAD_DEFAULTS.adaptiveIdle) === true,
    preemptKeepLoaded: bool(llSrc.preemptKeepLoaded, LAZY_LOAD_DEFAULTS.preemptKeepLoaded) === true,
    moeAuto: bool(llSrc.moeAuto, LAZY_LOAD_DEFAULTS.moeAuto) === true,
    strataIdleUnloadSec: clampInt(llSrc.strataIdleUnloadSec, 0, 86400, LAZY_LOAD_DEFAULTS.strataIdleUnloadSec),
    strataMinFreeVramMB: clampInt(llSrc.strataMinFreeVramMB, 0, 262144, LAZY_LOAD_DEFAULTS.strataMinFreeVramMB),
  }
  const deSrc = src.dualEngine && typeof src.dualEngine === 'object' ? src.dualEngine : {}
  const utilBe = str(deSrc.utilityBackend, DUAL_ENGINE_DEFAULTS.utilityBackend).trim()
  out.dualEngine = {
    enabled: bool(deSrc.enabled, DUAL_ENGINE_DEFAULTS.enabled) === true,
    utilityBackend: /^(llamacpp|strata)(?:-|$)/.test(utilBe) ? utilBe : DUAL_ENGINE_DEFAULTS.utilityBackend,
    utilityCpuOnly: bool(deSrc.utilityCpuOnly, DUAL_ENGINE_DEFAULTS.utilityCpuOnly) === true,
  }
  const ttsSrc = src.tts && typeof src.tts === 'object' ? src.tts : {}
  const ttsProv = str(ttsSrc.provider, TTS_DEFAULTS.provider).trim().toLowerCase()
  const ttsDevRaw = str(ttsSrc.deviceId, TTS_DEFAULTS.deviceId).trim().toLowerCase()
  const ttsSpeed = Number(ttsSrc.speed)
  const ttsTasksRaw = Array.isArray(ttsSrc.tasks)
    ? Array.from(new Set(ttsSrc.tasks.map((t) => String(t || '').trim()).filter(Boolean)))
    : []
  const ttsExeSan = sanitizeExePath(ttsSrc.runtimeExe)
  if (ttsExeSan.warning) warnings.push(ttsExeSan.warning)
  out.tts = {
    enabled: bool(ttsSrc.enabled, TTS_DEFAULTS.enabled) === true,
    provider: /^(auto|dml|cuda|cpu)$/.test(ttsProv) ? ttsProv : TTS_DEFAULTS.provider,
    deviceId: (ttsDevRaw === '' || ttsDevRaw === 'cpu' || /^\d+$/.test(ttsDevRaw)) ? ttsDevRaw : '',
    model: str(ttsSrc.model, TTS_DEFAULTS.model).trim(),
    runtimeExe: ttsExeSan.value,
    alias: str(ttsSrc.alias, TTS_DEFAULTS.alias).trim() || TTS_DEFAULTS.alias,
    keepLoaded: bool(ttsSrc.keepLoaded, TTS_DEFAULTS.keepLoaded) === true,
    tasks: ttsTasksRaw.length ? ttsTasksRaw : TTS_DEFAULTS.tasks.slice(),
    idleSec: clampInt(ttsSrc.idleSec, 0, 86400, TTS_DEFAULTS.idleSec),
    sampleRate: clampInt(ttsSrc.sampleRate, 8000, 48000, TTS_DEFAULTS.sampleRate),
    speed: Number.isFinite(ttsSpeed) ? Math.max(0.5, Math.min(2.0, Math.round(ttsSpeed * 100) / 100)) : TTS_DEFAULTS.speed,
  }
  // ---- 资源租约调度器 ----
  const schedSrc = src.scheduler && typeof src.scheduler === 'object' ? src.scheduler : {}
  const preemptRaw = str(schedSrc.preemptPolicy, SCHEDULER_DEFAULTS.preemptPolicy).trim().toLowerCase()
  const targetGpuRaw = str(schedSrc.targetGpu, '').trim()
  out.scheduler = {
    targetGpu: /^\d+$/.test(targetGpuRaw) ? targetGpuRaw : '',
    vramBudgetMB: clampInt(schedSrc.vramBudgetMB, 0, 262144, SCHEDULER_DEFAULTS.vramBudgetMB),
    ramBudgetMB: clampInt(schedSrc.ramBudgetMB, 0, 1048576, SCHEDULER_DEFAULTS.ramBudgetMB),
    preemptPolicy: /^(yield|queue|preempt)$/.test(preemptRaw) ? preemptRaw : SCHEDULER_DEFAULTS.preemptPolicy,
    evictSettleMs: clampInt(schedSrc.evictSettleMs, 0, 15000, SCHEDULER_DEFAULTS.evictSettleMs),
    evictMaxSettleMs: clampInt(schedSrc.evictMaxSettleMs, 0, 30000, SCHEDULER_DEFAULTS.evictMaxSettleMs),
    enforceVramWatermark: bool(schedSrc.enforceVramWatermark, SCHEDULER_DEFAULTS.enforceVramWatermark) !== false,
    keepCpuServices: bool(schedSrc.keepCpuServices, SCHEDULER_DEFAULTS.keepCpuServices) !== false,
  }
  // ---- 开放媒体后端（生图 / 生视频 / ffmpeg / 项目目录） ----
  const mediaSrc = src.media && typeof src.media === 'object' ? src.media : {}
  const cleanHttpEndpoint = (raw, label) => {
    const s = str(raw).trim()
    if (!s) return ''
    if (!/^https?:\/\//i.test(s)) {
      warnings.push(`${label} 必须为 http:// 或 https:// URL，已忽略`)
      return ''
    }
    try { return new URL(s).href.replace(/\/+$/, '') } catch {
      warnings.push(`${label} 不是合法 URL，已忽略`)
      return ''
    }
  }
  const ffSan = sanitizeExePath(mediaSrc.ffmpegExe)
  if (ffSan.warning) warnings.push(ffSan.warning)
  const imgSrc = mediaSrc.image && typeof mediaSrc.image === 'object' ? mediaSrc.image : {}
  const imgExeSan = sanitizeExePath(imgSrc.exePath)
  if (imgExeSan.warning) warnings.push(imgExeSan.warning)
  const imgBackendRaw = str(imgSrc.backend, MEDIA_DEFAULTS.image.backend).trim().toLowerCase()
  const vidSrc = mediaSrc.video && typeof mediaSrc.video === 'object' ? mediaSrc.video : {}
  const vidExeSan = sanitizeExePath(vidSrc.exePath)
  if (vidExeSan.warning) warnings.push(vidExeSan.warning)
  const vidBackendRaw = str(vidSrc.backend, MEDIA_DEFAULTS.video.backend).trim().toLowerCase()
  out.media = {
    ffmpegExe: ffSan.value,
    projectsDir: sanitizeLocalPath(mediaSrc.projectsDir, 'media.projectsDir', warnings),
    bgmDir: sanitizeLocalPath(mediaSrc.bgmDir, 'media.bgmDir', warnings),
    image: {
      backend: /^(auto|sd-cpp|openai-compat|comfyui|svg-card)$/.test(imgBackendRaw) ? imgBackendRaw : MEDIA_DEFAULTS.image.backend,
      deviceId: (str(imgSrc.deviceId).trim() === 'cpu' || /^\d+$/.test(str(imgSrc.deviceId).trim())) ? str(imgSrc.deviceId).trim() : '',
      exePath: imgExeSan.value,
      model: str(imgSrc.model).trim(),
      endpoint: cleanHttpEndpoint(imgSrc.endpoint, 'media.image.endpoint'),
      apiKey: str(imgSrc.apiKey).trim(),
      steps: clampInt(imgSrc.steps, 1, 100, MEDIA_DEFAULTS.image.steps),
      size: /^\d{2,4}x\d{2,4}$/.test(str(imgSrc.size).trim()) ? str(imgSrc.size).trim() : MEDIA_DEFAULTS.image.size,
      cfgScale: (imgSrc.cfgScale !== '' && imgSrc.cfgScale != null && Number.isFinite(Number(imgSrc.cfgScale)))
        ? Math.max(0, Math.min(30, Number(imgSrc.cfgScale)))
        : MEDIA_DEFAULTS.image.cfgScale,
      negativePrompt: str(imgSrc.negativePrompt).trim().slice(0, 2000),
      vramMB: clampInt(imgSrc.vramMB, 0, 262144, MEDIA_DEFAULTS.image.vramMB),
      ramMB: clampInt(imgSrc.ramMB, 0, 262144, MEDIA_DEFAULTS.image.ramMB),
    },
    video: {
      backend: /^(auto|sd-cpp|openai-compat|comfyui|ffmpeg-kenburns)$/.test(vidBackendRaw) ? vidBackendRaw : MEDIA_DEFAULTS.video.backend,
      deviceId: (str(vidSrc.deviceId).trim() === 'cpu' || /^\d+$/.test(str(vidSrc.deviceId).trim())) ? str(vidSrc.deviceId).trim() : '',
      exePath: vidExeSan.value,
      model: str(vidSrc.model).trim(),
      endpoint: cleanHttpEndpoint(vidSrc.endpoint, 'media.video.endpoint'),
      apiKey: str(vidSrc.apiKey).trim(),
      steps: clampInt(vidSrc.steps, 1, 100, MEDIA_DEFAULTS.video.steps),
      cfgScale: (vidSrc.cfgScale !== '' && vidSrc.cfgScale != null && Number.isFinite(Number(vidSrc.cfgScale)))
        ? Math.max(0, Math.min(30, Number(vidSrc.cfgScale)))
        : MEDIA_DEFAULTS.video.cfgScale,
      negativePrompt: str(vidSrc.negativePrompt).trim().slice(0, 2000),
      vramMB: clampInt(vidSrc.vramMB, 0, 262144, MEDIA_DEFAULTS.video.vramMB),
      ramMB: clampInt(vidSrc.ramMB, 0, 262144, MEDIA_DEFAULTS.video.ramMB),
    },
  }
  const wfSrc = src.workflow && typeof src.workflow === 'object' ? src.workflow : {}
  const bgmVolNum = Number(wfSrc.bgmVolume)
  out.workflow = {
    scriptSlot: str(wfSrc.scriptSlot).trim(),
    qaSlot: str(wfSrc.qaSlot).trim(),
    burnSubtitles: bool(wfSrc.burnSubtitles, WORKFLOW_DEFAULTS.burnSubtitles) === true,
    bgmPath: sanitizeLocalPath(wfSrc.bgmPath, 'workflow.bgmPath', warnings),
    bgmVolume: Number.isFinite(bgmVolNum) ? Math.max(0, Math.min(1, bgmVolNum)) : WORKFLOW_DEFAULTS.bgmVolume,
  }
  // ---- 模型下载设置（限速 / 并发线程 / 重试 / 镜像源 / 断点保留） ----
  const dlSrc = src.download && typeof src.download === 'object' ? src.download : {}
  const dlSpeedNum = Number(dlSrc.maxSpeedMBps)
  const dlMirrorRaw = str(dlSrc.mirror, DOWNLOAD_DEFAULTS.mirror).trim().toLowerCase()
  out.download = {
    threads: clampInt(dlSrc.threads, 0, 16, DOWNLOAD_DEFAULTS.threads),
    maxSpeedMBps: Number.isFinite(dlSpeedNum) && dlSpeedNum > 0
      ? Math.max(0.1, Math.min(10000, Math.round(dlSpeedNum * 100) / 100))
      : 0,
    retries: clampInt(dlSrc.retries, 0, 10, DOWNLOAD_DEFAULTS.retries),
    mirror: /^(hf-mirror|modelscope)$/.test(dlMirrorRaw) ? dlMirrorRaw : DOWNLOAD_DEFAULTS.mirror,
    keepPartialOnError: bool(dlSrc.keepPartialOnError, DOWNLOAD_DEFAULTS.keepPartialOnError) !== false,
  }
  if (legacyHybrid && out.mode === 'hybrid') out.mode = 'auto'

  // ---- 网络访问开关（1.1.0）：默认仅本机；打开后自动探测本机 IPv4，不写死 IP ----
  // 兼容旧配置：bindHost 为非回环具体 IP → 视为开；旧的 0.0.0.0 → 收敛为关（升级不自动暴露）。
  let lanAccess = bool(src.lanAccess, undefined)
  const legacyBind = str(src.bindHost, '').trim()
  if (lanAccess === undefined) {
    if (legacyBind && !isLoopbackHost(legacyBind) && legacyBind !== '0.0.0.0') {
      lanAccess = true
      warnings.push(`bindHost 由「局域网访问」开关接管：开关关闭绑 127.0.0.1，打开时自动绑定本机 IPv4（解析自旧值 ${legacyBind}）`)
    } else {
      lanAccess = false
      if (legacyBind === '0.0.0.0') warnings.push('旧配置 bindHost=0.0.0.0 已收敛为仅本机（127.0.0.1）；需要局域网访问请在面板打开「局域网访问」开关')
    }
  }
  out.lanAccess = lanAccess === true
  const lanIp = out.lanAccess ? detectLanIPv4() : ''
  out.bindHost = out.lanAccess ? (lanIp || DEFAULTS.bindHost) : DEFAULTS.bindHost
  if (out.lanAccess && !lanIp) warnings.push('已开启局域网访问，但没探测到可用 IPv4 地址，已回退 127.0.0.1（插上网线后重新保存即可）')
  const port = int(src.frontPort)
  if (Number.isInteger(port) && port >= 0 && port <= 65535) out.frontPort = port
  else {
    if (src.frontPort !== undefined) warnings.push(`frontPort 非法（${JSON.stringify(src.frontPort)}），已回退 ${DEFAULT_PORT}`)
    out.frontPort = DEFAULT_PORT
  }
  // 1.2.0：局域网免 token（仅推理）开关；默认 false，必须显式打开
  out.lanNoAuth = bool(src.lanNoAuth, false) === true
  const cbRaw = str(src.computeBase).trim().toLowerCase()
  out.computeBase = /^(vulkan|cuda|rocm)$/.test(cbRaw) ? cbRaw : ''
  const pgRaw = str(src.preferredGpu).trim().toLowerCase()
  out.preferredGpu = /^(?:\d+(?:,\d+)*|cpu)$/.test(pgRaw) ? pgRaw : ''
  out.advancedHardwareMode = bool(src.advancedHardwareMode, false) === true
  const ready = int(src.readyTimeoutSec)
  out.readyTimeoutSec = Number.isInteger(ready) && ready > 0 ? ready : DEFAULTS.readyTimeoutSec
  // 审计 R-02 / P0-C：占位 token（"null" 等）按未设置处理；过弱 token 保留但告警
  const token = sanitizeApiToken(src.apiToken, { bindHost: out.bindHost })
  out.apiToken = token.token
  if (token.reason.startsWith('placeholder')) {
    warnings.push(`apiToken 为占位值 ${String(src.apiToken)}，已按未设置处理`)
  }
  if (!isLoopbackHost(out.bindHost)) {
    if (!token.token && out.lanNoAuth) {
      securityNotices.push('局域网访问已开启且「局域网免 Token（仅推理）」已打开：同网段任何设备都能调用模型；控制面仍要求 Token（或本机访问）')
    } else if (!token.token) {
      securityNotices.push(`bindHost=${out.bindHost} 对局域网开放但未设置 apiToken，局域网请求会被拒绝（可设 Token，或显式打开「局域网免 Token（仅推理）」）`)
    } else if (token.weak) {
      securityNotices.push(`apiToken 过弱（${token.token.length} 字符，建议 ≥16 字符随机串），已保留原值但局域网模式存在被猜解风险`)
    }
  } else if (token.weak) {
    securityNotices.push(`apiToken 过弱（${token.token.length} 字符，建议 ≥16 字符随机串）；本机访问不受影响`)
  }
  out.updateCheck = bool(src.updateCheck, DEFAULTS.updateCheck)
  {
    const m = str(src.updateMirror).trim()
    if (!m || /^(?:off|direct|none)$/i.test(m)) {
      out.updateMirror = m
    } else if (/^https:\/\//i.test(m)) {
      try {
        assertSafeRemoteUrl(m)
        out.updateMirror = m
      } catch (e) {
        warnings.push(`updateMirror 不安全或不是合法 HTTPS URL（${(e && e.message) || e}），已忽略`)
        out.updateMirror = ''
      }
    } else {
      warnings.push('updateMirror 必须为 https:// URL 或 off/direct，已忽略')
      out.updateMirror = ''
    }
  }
  // 审计 PA-04 纵深：可执行路径拒绝 UNC 与 Windows 系统目录/系统解释器（HTTP 写入口已加鉴权+CSRF，
  // 这里再收一层，避免"配置写 = 任意进程执行"再次成立）。
  const exeSan = sanitizeExePath(src.exePath, DEFAULTS.exePath)
  if (exeSan.warning) warnings.push(exeSan.warning)
  out.exePath = exeSan.value || DEFAULTS.exePath
  const flmSan = sanitizeExePath(src.flmExe)
  if (flmSan.warning) warnings.push(flmSan.warning)
  out.flmExe = flmSan.value
  /**
   * 1.9.16：清掉**指向不存在文件的** flm.exe 绝对路径。
   *
   * 背景（真实案例，用户提了两次）：对端配置里 `exePath = <oldFlmDir>\flm.exe`，
   * 那个目录早就没了。上一版（1.9.15）只出一条 warning 不删数据，结果用户看到：
   *   「配置文件 · 1 条自动修正，例如 flm.exe 路径当前不存在…：<oldFlmDir>\flm.exe」
   * ——他要的是「别再有这个路径」，不是「换个地方再告诉我一遍」。
   *
   * 为什么现在**删**是对的：这个路径指向的文件确实不存在，保留它没有任何功能价值
   * （后端每次都要 isFile() 判一次然后跳过）。用户真要装 FLM，点「自动查找 flm.exe」
   * 或手动填一次即可，成本极低；而留着死路径的代价是每次加载都产生一条告警噪音。
   *
   * 边界（必须守住，上一版就是被这两个测试抓住的）：
   *   - **相对名**（如 `flm`）走 PATH 查找，不是死路径，绝不删；
   *   - 文件**确实存在**的绝对路径，绝不删。
   * 所以只删「看起来是绝对路径 且 文件不存在」的那一类，并在 warning 里说清删了什么。
   */
  const looksAbsolute = (p) => /^[a-z]:[\\/]|^\\\\|^\//i.test(str(p).trim())
  const droppedExe = []
  if (out.flmExe && looksAbsolute(out.flmExe) && !fs.existsSync(out.flmExe)) {
    droppedExe.push(out.flmExe)
    out.flmExe = ''
  }
  if (out.exePath && looksAbsolute(out.exePath) && !fs.existsSync(out.exePath)) {
    droppedExe.push(out.exePath)
    out.exePath = DEFAULTS.exePath
  }
  if (droppedExe.length) warnings.push('已清除失效的 flm.exe 路径：' + droppedExe.join(' / '))
  const llamaSan = sanitizeExePath(src.llamaExe)
  if (llamaSan.warning) warnings.push(llamaSan.warning)
  out.llamaExe = llamaSan.value
  /**
   * 1.9.78：Strata（第六框架）的路径与启动参数。
   *
   * strataExe 允许四种形态（目录 / strata.cmd / strata.py / python.exe），
   * 由 lib/strata.mjs 的 resolveStrataLauncher 归一；这里只做安全校验，
   * 不替用户判断「填得对不对」——那要等真正探测时才说得准。
   */
  const strataSan = sanitizeExePath(src.strataExe)
  if (strataSan.warning) warnings.push(strataSan.warning)
  out.strataExe = strataSan.value
  const strataTimeout = Number(src.strataStartTimeoutSec)
  out.strataStartTimeoutSec = Number.isFinite(strataTimeout) && strataTimeout >= 60 && strataTimeout <= 86400
    ? Math.trunc(strataTimeout)
    : DEFAULTS.strataStartTimeoutSec
  if (src.strataStartTimeoutSec !== undefined && out.strataStartTimeoutSec !== Math.trunc(strataTimeout || 0)) {
    warnings.push('strataStartTimeoutSec 需在 60–86400 秒之间，已回退默认值 ' + DEFAULTS.strataStartTimeoutSec)
  }
  const strataDir = sanitizeLocalPath(src.strataDataDir, 'strataDataDir', warnings)
  if (strataDir && !/^[a-zA-Z]:[\\/]/.test(strataDir) && !strataDir.startsWith('/')) {
    warnings.push('strataDataDir 必须是绝对路径，已忽略：' + strataDir)
    out.strataDataDir = ''
  } else {
    out.strataDataDir = strataDir
  }
  const rawStrataVariants = Array.isArray(src.strataInstalledBackends) ? src.strataInstalledBackends : []
  const normalizedStrataVariants = [...new Set(
    rawStrataVariants.map((id) => str(id).trim()).filter((id) => STRATA_BACKEND_IDS.includes(id)),
  )]
  out.strataInstalledBackends = normalizedStrataVariants
  out.runtimeEnabled = bool(src.runtimeEnabled, DEFAULTS.runtimeEnabled)
  out.bootAutostart = bool(src.bootAutostart, DEFAULTS.bootAutostart)
  const paths = src.runtimePaths && typeof src.runtimePaths === 'object' && !Array.isArray(src.runtimePaths) ? src.runtimePaths : {}
  out.runtimePaths = {}
  for (const id of RUNTIME_IDS) {
    const san = sanitizeExePath(Object.hasOwn(paths, id) ? paths[id] : '')
    out.runtimePaths[id] = san.value
    if (san.warning) warnings.push(`runtimePaths.${id}：${san.warning}`)
  }
  const rawPinned = src.pinned && typeof src.pinned === 'object' && !Array.isArray(src.pinned) ? { ...src.pinned } : {}
  const rawSlots = Array.isArray(src.slots) ? src.slots : []
  /**
   * 1.9.122：旧 `strata` 自动模式删除后的配置迁移。
   * 优先沿用已记录/已在用的具体变体；完全没有线索时才兜底 `strata-cuda`，
   * 用户之后可在框架列表里改选 CUDA / HIP / SYCL。
   */
  const legacyStrataVariant = normalizedStrataVariants[0]
    || rawSlots.map((s) => str(s && s.backend).trim()).find((id) => STRATA_BACKEND_IDS.includes(id))
    || Object.keys(rawPinned).find((k) => STRATA_BACKEND_IDS.includes(k))
    || 'strata-cuda'
  const pinned = { ...rawPinned }
  if (Object.prototype.hasOwnProperty.call(pinned, 'strata')) {
    if (!pinned[legacyStrataVariant]) pinned[legacyStrataVariant] = pinned.strata
    delete pinned.strata
  }
  out.pinned = pinned
  const pref = str(src.backendPref).trim() || DEFAULTS.backendPref
  if (pref === 'strata') {
    out.backendPref = legacyStrataVariant
  } else {
    out.backendPref = BACKEND_PREFS.includes(pref) ? pref : DEFAULTS.backendPref
    if (!BACKEND_PREFS.includes(pref)) warnings.push(`未知 backendPref：${pref}，已回退 auto`)
  }

  // 槽位
  const usedIds = new Set()
  const usedModels = new Set()
  out.slots = rawSlots.map((s, i) => normalizeSlot(
    s && typeof s === 'object' && str(s.backend).trim() === 'strata' ? { ...s, backend: legacyStrataVariant } : s,
    i, usedIds, usedModels, warnings, opts,
  ))

  // AMD OGA consumes one optimized ONNX model; no draft/verify cross-model routing.

  // 去掉只属于运行时/宿主的字段（configFile 等由 patch 提供，不落盘；rev 是内存指纹）
  for (const k of ['configFile', 'logFile', 'koffiPath', 'rev']) delete out[k]
  // 迁移遗留：flmSlots 已合并进 slots，不再保留
  delete out.flmSlots
  out.configWarnings = warnings.slice(0, 50)
  out.securityNotices = securityNotices.slice(0, 50)
  /**
   * 1.9.79：提示框的「知道了」要真正记住。
   * 只收 id 形状（字母数字 + . _ : -，1–64），去重后最多留 50 条 —— 防止配置被写脏。
   */
  const hintIds = Array.isArray(src.dismissedHints) ? src.dismissedHints : []
  out.dismissedHints = [...new Set(
    hintIds.map((x) => String(x == null ? '' : x).trim()).filter((x) => /^[A-Za-z0-9._:-]{1,64}$/.test(x)),
  )].slice(0, 50)
  return { config: out, warnings, securityNotices }
}

/* --------------------------------------------------------------- v1→v2 */

/**
 * v1 → v2：合并 flmSlots、补 displayName/mode、exePath→flmExe。
 * 幂等：schema 已是 2 时原样返回 migrated:false。
 * @returns {{config: object, migrated: boolean, warnings: string[]}}
 */
export function migrateLegacy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  if (src.schema === SCHEMA_VERSION) return { config: { ...src }, migrated: false, warnings: [] }
  const warnings = []
  const out = { ...src }

  const flmSlots = Array.isArray(src.flmSlots) ? src.flmSlots : []
  const slots = Array.isArray(src.slots) ? src.slots.slice() : []
  if (flmSlots.length) {
    const seen = new Set(slots.map((s) => modelKey(inferBackend(s), str(s && s.model).trim())))
    const ids = new Set(slots.map((s) => str(s && s.id).trim()).filter(Boolean))
    let added = 0
    for (const s of flmSlots) {
      if (!s || typeof s !== 'object') continue
      const key = modelKey(inferBackend(s), str(s.model).trim())
      const id = str(s.id || s.model).trim().replace(/[^\w.-]/g, '')
      if (seen.has(key) || (id && ids.has(id))) continue
      seen.add(key)
      if (id) ids.add(id)
      slots.push(s)
      added += 1
    }
    if (added) warnings.push(`迁移：合并 ${added} 个旧 flmSlots 槽位`)
    delete out.flmSlots
  }

  if (!str(out.flmExe).trim() && /(^|[\\/])flm\.exe$/i.test(str(out.exePath).trim())) out.flmExe = out.exePath
  if (!src.mode) {
    const pref = str(src.backendPref || 'auto')
    out.mode = pref === 'flm' ? 'npu' : (/^llamacpp/.test(pref) ? 'gpu' : 'auto')
  }
  if (!str(src.displayName).trim()) out.displayName = DEFAULT_DISPLAY_NAME
  if (src.slots || flmSlots.length) out.slots = slots
  if (src.schema !== undefined) warnings.push(`配置 schema ${src.schema} → ${SCHEMA_VERSION} 已迁移`)
  out.schema = SCHEMA_VERSION
  return { config: out, migrated: true, warnings }
}

/* ------------------------------------------------------------ 补丁合并 */

/** 面板 patch 合并：槽位按 id 逐字段覆盖，保留 args/serveModel 等运行参数 */
export function applyPatch(prev, patch, opts = {}) {
  const base = prev && typeof prev === 'object' ? prev : {}
  const src = patch && typeof patch === 'object' ? patch : {}
  /**
   * 第五轮 R5-CONFIG-01：`replace: true` 表示 patch 是**完整配置快照**（如 handler 先
   * structuredClone(cfg()) 删除字段后再 saveConfig(c)）。此时嵌套对象与槽位按整份替换，
   * 被删掉的键才会真正落盘；默认 false 保留局部补丁的嵌套深合并语义（POST /config 等）。
   */
  const replace = !!(opts && opts.replace === true)
  const out = { ...base }
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (k === 'schema') continue
    if (k === 'slots') continue
    if (k === 'hybrid' && v && typeof v === 'object') {
      out.hybrid = replace ? { ...v } : { ...(base.hybrid || {}), ...v }
      continue
    }
    /**
     * pinned 是「每个后端当前选用模型」的完整映射：所有写入方（inference 的 candidate/自愈、
     * removeSlot）都基于当前完整 pinned 克隆后增删单个键。旧实现对 pinned 也浅合并，
     * 导致 removeSlot 的 delete c.pinned[k] 永远被旧键补回（第五轮 R5-CONFIG-01 场景 2/3）。
     * 因此这里无条件按 patch 给的整份键集合替换；其它运行路径表继续保留深合并。
     */
    if (k === 'pinned' && v && typeof v === 'object' && !Array.isArray(v)) {
      out.pinned = { ...v }
      continue
    }
    if ((k === 'runtimePaths' || k === 'oga' || k === 'lazyLoad' || k === 'dualEngine' || k === 'tts' || k === 'deviceBinding' || k === 'scheduler' || k === 'workflow' || k === 'download') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = replace ? { ...v } : { ...(base[k] || {}), ...v }
      continue
    }
    if (k === 'media' && v && typeof v === 'object' && !Array.isArray(v)) {
      if (replace) {
        out.media = {
          ...v,
          ...(v.image && typeof v.image === 'object' ? { image: { ...v.image } } : {}),
          ...(v.video && typeof v.video === 'object' ? { video: { ...v.video } } : {}),
        }
      } else {
        const bm = base.media && typeof base.media === 'object' ? base.media : {}
        const mergeMediaSub = (prevSub, patchSub) => {
          const prev = prevSub && typeof prevSub === 'object' ? prevSub : {}
          const next = patchSub && typeof patchSub === 'object' ? patchSub : {}
          const merged = { ...prev, ...next }
          if (next.clearApiKey === true) {
            merged.apiKey = ''
          } else if (next.apiKey === '' || next.apiKey === '••••••') {
            merged.apiKey = prev.apiKey || ''
          }
          delete merged.clearApiKey
          return merged
        }
        out.media = {
          ...bm,
          ...v,
          image: mergeMediaSub(bm.image, v.image),
          video: mergeMediaSub(bm.video, v.video),
        }
      }
      continue
    }
    out[k] = v
  }
  if (Array.isArray(src.slots)) {
    if (replace) {
      // 完整快照：槽位字段同样按整份替换（缺失即删除，不允许从旧槽位补回复活的 preset/extraArgs）
      out.slots = src.slots.map((s) => (s && typeof s === 'object' ? { ...s } : s))
    } else {
      const byId = new Map((base.slots || []).map((s) => [str(s && s.id), s]))
      out.slots = src.slots.map((s) => {
        const cur = s && typeof s === 'object' ? s : {}
        const old = cur.id ? (byId.get(str(cur.id)) || {}) : {}
        return { ...old, ...cur }
      })
    }
  }
  if (src.frontPort !== undefined) {
    const p = int(src.frontPort)
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`端口必须是 0–65535 的整数（0 = 自动分配；收到 ${JSON.stringify(src.frontPort)}）`)
    }
    out.frontPort = p
  }
  if (out.apiToken === '••••••') out.apiToken = base.apiToken || ''
  return out
}

/* ------------------------------------------------------------- 配置存储 */

export class ConfigStore {
  /**
   * @param {{file?: string, defaults?: object, log?: Function, models?: object}} opts
   */
  constructor(opts) {
    /**
     * 1.9.73 修 P1-11：**构造参数写错时必须立刻炸，不能静默指向用户真实配置**。
     *
     * 事故现场（DEV-PATHS.md 记录过，根因一直没修）：
     * 把构造参数写成路径字符串 `new ConfigStore('/tmp/x.json')`，
     * 或写成 `new ConfigStore({ path: ... })`、`new ConfigStore(undefined)`，
     * 全都**不报错**，`this.file` 静默落到 DEFAULT_CONFIG_FILE
     * （= C:\Users\<user>\.dsh\dsh-npu.json），随后任何 save() 都会
     * **覆盖用户的真实配置**。当时就是这么把用户的 8 个槽位写成测试值的。
     *
     * 为什么选择抛错而不是「宽容地把字符串当 file」：
     *   - 宽容会让 `{path}` / `{configFile}` 这类拼错继续静默落到默认路径；
     *   - 这类调用方只可能是测试/脚本/新模块，**让它当场失败**的成本，
     *     远低于「悄悄覆盖用户配置」。
     * 生产路径（index.js:183）始终显式传 `{ file: configFile }`，不受影响。
     */
    if (opts == null || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new TypeError(
        'ConfigStore 的构造参数必须是对象：new ConfigStore({ file })；'
        + '收到 ' + (opts === null ? 'null' : opts === undefined ? 'undefined（没有传参）' : Array.isArray(opts) ? 'array' : typeof opts)
        + '。拒绝构造，避免静默落到用户真实配置 ' + DEFAULT_CONFIG_FILE)
    }
    for (const wrong of ['path', 'configFile', 'config', 'filename']) {
      if (Object.hasOwn(opts, wrong) && opts.file === undefined) {
        throw new TypeError(
          'ConfigStore 构造参数里没有 file，但有疑似拼错的 ' + wrong + '。'
          + '正确写法是 new ConfigStore({ file })。拒绝构造，避免静默落到用户真实配置 ' + DEFAULT_CONFIG_FILE)
      }
    }
    if (opts.file !== undefined && opts.file !== null && typeof opts.file !== 'string') {
      throw new TypeError(`ConfigStore 的 file 必须是字符串，收到 ${typeof opts.file}`)
    }
    this.file = opts.file || DEFAULT_CONFIG_FILE
    this.defaults = opts.defaults && typeof opts.defaults === 'object' ? { ...opts.defaults } : {}
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.models = opts.models && typeof opts.models === 'object' ? opts.models : null
    this.config = null
    this.warnings = []
    this.securityNotices = []
    this.migrated = false
    this.backupFile = ''
  }

  raw() {
    return readJsonFile(this.file)
  }

  /** 加载 + 迁移（先备份）+ 归一化；备份或持久化失败时不提交内存状态。 */
  load() {
    const disk = this.raw()
    const hasDisk = fs.existsSync(this.file)
    const source = { ...this.defaults, ...disk }
    // 必须以磁盘原始 schema 判断迁移，不能让默认 schema=2 遮住旧配置。
    if (hasDisk) source.schema = disk.schema
    const mig = migrateLegacy(source)
    const merged = { ...DEFAULTS, ...mig.config }
    if (this.defaults.hybrid) merged.hybrid = { ...HYBRID_DEFAULTS, ...this.defaults.hybrid, ...(disk.hybrid || {}) }
    if (this.defaults.runtimePaths) merged.runtimePaths = { ...this.defaults.runtimePaths, ...(disk.runtimePaths || {}) }
    const n = normalizeConfig(merged, { models: this.models || undefined })
    const migrated = hasDisk && mig.migrated
    let backupFile = ''
    if (migrated) {
      backupFile = `${this.file}.v1-${timestamp()}.bak`
      try {
        fs.copyFileSync(this.file, backupFile, fs.constants.COPYFILE_EXCL)
      } catch (e) {
        throw new Error(`配置迁移备份失败，已中止迁移，原文件未覆盖：${e.message}`, { cause: e })
      }
      this.log(`配置迁移：已备份 ${backupFile}`)
    }
    const materialize = !hasDisk && Object.keys(this.defaults).some((k) => !INTERNAL_KEYS.includes(k))
    if (migrated || materialize) this.persist(n.config)
    this.config = n.config
    this.warnings = [...mig.warnings, ...n.warnings]
    this.securityNotices = [...(n.securityNotices || [])]
    this.migrated = migrated
    this.backupFile = backupFile
    return { config: this.config, warnings: this.warnings, securityNotices: this.securityNotices, migrated, backupFile }
  }

  get() {
    if (!this.config) this.load()
    return this.config
  }

  /**
   * 保存 patch（唯一写入口）。先校验、归一化并持久化新配置，成功后才更新内存。
   * @returns {{config: object, warnings: string[], restartRequired: boolean, changed: string[], revision: string}}
   */
  save(patch = {}, opts = {}) {
    const prev = this.config || this.load().config
    const next = applyPatch(prev, patch, opts)
    const n = normalizeConfig(next, { models: this.models || undefined })
    this.persist(n.config)
    this.config = n.config
    this.warnings = n.warnings
    this.securityNotices = [...(n.securityNotices || [])]
    const restartRequired =
      Number(prev.frontPort) !== Number(n.config.frontPort) || str(prev.bindHost) !== str(n.config.bindHost)
    const changed = Object.keys(patch || {}).filter((k) => !INTERNAL_KEYS.includes(k))
    return { config: this.config, warnings: this.warnings, securityNotices: this.securityNotices, restartRequired, changed, revision: this.revision() }
  }

  /** 内部用：把当前（或显式传入的）配置整份原子落盘 */
  persist(cfg = this.config) {
    if (!cfg) return
    const out = {}
    for (const [k, v] of Object.entries(cfg)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (INTERNAL_KEYS.includes(k)) continue
      out[k] = v
    }
    atomicWriteJson(this.file, out)
    return this.file
  }

  /**
   * 12 hex 配置指纹（sha256 over 排序后的持久化字段），供面板乐观并发。
   * 只读：不触发落盘（INTERNAL_KEYS.rev 永不写入配置文件）。
   */
  revision() {
    return configRevision(this.config || this.get())
  }

  /**
   * 配置双平面（审计 HC-03）：磁盘覆盖值 vs profile patch 默认值不一致的业务键。
   * 只比较 patch 里**明确表达过**的键（空字符串 / 空数组视为"没有意见"），避免机器本地
   * 自动发现值（如 dataRoot）造成永久噪音。
   * @returns {string[]}
   */
  drift() {
    if (!this.config) this.load()
    return configDrift(this.raw(), this.defaults)
  }

  /** 只改内存、不落盘（自动发现类字段由 index 决定何时 save） */
  set(next) {
    const n = normalizeConfig({ ...this.get(), ...next }, { models: this.models || undefined })
    this.config = n.config
    this.warnings = n.warnings
    this.securityNotices = [...(n.securityNotices || [])]
    return this.config
  }
}

/* ---------------------------------------------------- 配置指纹 / 漂移检测 */

/** 递归稳定序列化（对象键排序，数组保序），保证同一配置得到同一 rev */
function stableStringify(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  const keys = Object.keys(v).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}'
}

/** 持久化投影：去掉 INTERNAL_KEYS 与派生告警字段 configWarnings / securityNotices */
function persistedProjection(cfg) {
  const out = {}
  for (const k of Object.keys(cfg || {}).sort()) {
    if (INTERNAL_KEYS.includes(k) || k === 'configWarnings' || k === 'securityNotices') continue
    out[k] = cfg[k]
  }
  return out
}

/** @returns {string} sha256 前 12 hex */
export function configRevision(cfg) {
  return crypto.createHash('sha256').update(stableStringify(persistedProjection(cfg))).digest('hex').slice(0, 12)
}

/** patch 默认值是否"有意见"（空字符串 / 空数组 / 空对象 = 未表态） */
function hasOpinion(v) {
  if (v === undefined || v === null) return false
  if (typeof v === 'string') return v.trim() !== ''
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v).length > 0
  return true // boolean false / 数字 0 都是明确表态
}

/**
 * 在"默认值只约束它自己写过的字段"的前提下比较：磁盘值是否仍与 patch 默认一致。
 * 嵌套对象/数组按默认值里出现的键逐层比较，忽略磁盘归一化时补出的额外字段。
 */
function sameUnderDefault(diskVal, defVal) {
  if (defVal === undefined) return true
  if (defVal === null) return diskVal == null
  if (Array.isArray(defVal)) {
    if (!Array.isArray(diskVal) || diskVal.length !== defVal.length) return false
    return defVal.every((d, i) => sameUnderDefault(diskVal[i], d))
  }
  if (typeof defVal === 'object') {
    if (!diskVal || typeof diskVal !== 'object' || Array.isArray(diskVal)) return false
    return Object.keys(defVal).every((k) => sameUnderDefault(diskVal[k], defVal[k]))
  }
  if (typeof defVal === 'number') return Number(diskVal) === defVal || String(diskVal) === String(defVal)
  if (typeof defVal === 'boolean') return diskVal === defVal || String(diskVal) === String(defVal)
  return String(diskVal == null ? '' : diskVal) === String(defVal)
}

/**
 * 集合型配置：这些键存的是**用户自选的列表**，patch 里的同名键只是「初始示例」，
 * 不是必须遵守的默认值。拿它做逐项比对必然误报——
 * 用户加一个槽位、改一个模型、删一个槽位，都是正常使用，不是"配置不一致"。
 *
 * 1.9.11 用户截图：`字段：slots（自动修正告警见自检）` 这条黄框**永远在**。
 * 根因就是 patch 声明了 1 个示例 slot、磁盘上是用户真实的 2 个 slot，
 * 而 `sameUnderDefault` 对数组要求**长度完全相等**，于是必然判为漂移。
 *
 * 种子型键（dataRoot / exePath 等）仍然参与漂移检测——它们才是"patch 想约束的值"。
 */
const DRIFT_SEED_ONLY = new Set(['slots', 'models', 'startupArgs'])

/*
 * 1.9.72：**面板里可由用户自己编辑的展示类字段**，同样不该报「配置不一致」。
 *
 * 用户截图（2026-11-07）：设置页永远挂一条黄框
 *   配置与 profile 默认值不一致 / 字段：displayName
 *
 * 根因不是算错，而是**设计没跟上**：displayName 在面板「显示名称」输入框里可以改
 *（client.js 的 dnp-display-name），改完保存 → 磁盘值 ≠ profile patch 里的种子值
 * → 漂移检测如实报告。可这条提示对用户毫无行动价值：他**刚刚自己改的**，
 * 而 patch 里那个值本来只是「没人改过时的初始值」，不是必须遵守的约束。
 *
 * 与 DRIFT_SEED_ONLY 的区别：那些是「列表型用户资产」，这些是「单个展示字段」。
 * 分开写是为了让注释各自说清理由。
 *
 * 注意：dataRoot / exePath / lanAccess / frontPort 这类**有功能后果**的键
 * 仍然参与漂移检测——它们不一致时，用户确实需要知道「配置文件和 profile 说的不是一回事」。
 */
const DRIFT_USER_OWNED = new Set(['displayName'])

const DRIFT_SKIP = new Set([...INTERNAL_KEYS, 'schema', 'configWarnings', 'securityNotices', 'bindHost'])

/**
 * 配置双平面漂移检测（审计 HC-03）：返回"patch 默认值 vs 磁盘值"不一致的业务键。
 * @param {string|object} disk 配置文件路径或已解析的磁盘配置对象
 * @param {object} defaults profile patch / entry config 默认值
 * @returns {string[]} 例如 ['bindHost', 'exePath']
 */
export function configDrift(disk, defaults) {
  let diskObj = disk
  if (typeof disk === 'string') diskObj = readJsonFile(disk)
  if (!diskObj || typeof diskObj !== 'object' || Array.isArray(diskObj)) diskObj = {}
  const def = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {}
  const out = []
  for (const key of Object.keys(def)) {
    if (DRIFT_SKIP.has(key)) continue
    // 1.9.11：用户自选的列表不做漂移比对（见 DRIFT_SEED_ONLY 注释）
    if (DRIFT_SEED_ONLY.has(key)) continue
    // 1.9.72：面板里可自己改的展示字段（displayName）不报漂移，见 DRIFT_USER_OWNED 注释
    if (DRIFT_USER_OWNED.has(key)) continue
    if (!hasOpinion(def[key])) continue
    if (!sameUnderDefault(diskObj[key], def[key])) out.push(key)
  }
  return out
}

/* -------------------------------------------------------- 公开配置投影 */

const _modelLimitsCache = new Map()
function readJsonContextLength(dir) {
  if (!dir) return null
  for (const name of ['genai_config.json', 'config.json']) {
    const fp = path.join(dir, name)
    if (/^(\\\\|\/\/)/.test(fp)) continue
    try {
      if (!fs.existsSync(fp)) continue
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
      if (name === 'genai_config.json') {
        const m = raw && raw.model
        const c1 = Number(m && m.context_length)
        const sess = m && m.decoder && m.decoder.session_options
        const providers = Array.isArray(sess && sess.provider_options) ? sess.provider_options : []
        const ryzen = providers.find((x) => x && x.RyzenAI)?.RyzenAI
        const c2 = Number((ryzen && ryzen.hybrid_opt_max_seq_length) || (sess && sess.config_entries && sess.config_entries.hybrid_opt_max_seq_length))
        const nums = [c1, c2].filter((n) => Number.isFinite(n) && n >= 128)
        if (nums.length) return Math.min(...nums)
      } else {
        const tc = (raw && raw.text_config && typeof raw.text_config === 'object') ? raw.text_config : {}
        const candidates = [
          raw && raw.max_position_embeddings,
          raw && raw.max_sequence_length,
          raw && raw.n_positions,
          raw && raw.seq_length,
          raw && raw.context_length,
          tc.max_position_embeddings,
          tc.max_sequence_length,
          tc.n_positions,
          tc.seq_length,
          tc.context_length,
        ].map(Number).filter((n) => Number.isFinite(n) && n >= 128)
        if (candidates.length) return candidates[0]
      }
    } catch { /* ignore */ }
  }
  return null
}

function readStrataLimits(filePath) {
  const empty = { contextLength: null, blockCount: null, architecture: '' }
  if (!filePath || /^(\\\\|\/\/)/.test(String(filePath).trim())) return empty
  let fd
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile() || st.size < 64) return empty
    fd = fs.openSync(filePath, 'r')
    const head = Buffer.alloc(64)
    if (fs.readSync(fd, head, 0, 64, 0) < 64) return empty
    if (head.subarray(0, 6).toString('ascii') !== 'STRATA') return empty
    const off = Number(head.readBigUInt64LE(32))
    const len = Number(head.readBigUInt64LE(40))
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || len <= 0 || len > 8 * 1024 * 1024 || off + len > st.size) return empty
    const raw = Buffer.alloc(len)
    if (fs.readSync(fd, raw, 0, len, off) < len) return empty
    const isZstd = raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd
    const text = isZstd && typeof zlib.zstdDecompressSync === 'function'
      ? zlib.zstdDecompressSync(raw).toString('utf8')
      : raw.toString('utf8').replace(/\0+$/, '')
    const manifest = JSON.parse(text)
    const cfg = (manifest && manifest.config && typeof manifest.config === 'object') ? manifest.config : {}
    const tc = (cfg.text_config && typeof cfg.text_config === 'object') ? cfg.text_config : {}
    const ctxCandidates = [
      tc.max_position_embeddings, tc.max_sequence_length, tc.context_length,
      cfg.max_position_embeddings, cfg.max_sequence_length, cfg.context_length,
    ].map(Number).filter((n) => Number.isFinite(n) && n >= 128)
    const layerCandidates = [tc.num_hidden_layers, cfg.num_hidden_layers].map(Number).filter((n) => Number.isFinite(n) && n > 0)
    const arch = String(cfg.model_type || (Array.isArray(cfg.architectures) && cfg.architectures[0]) || '').trim()
    return {
      contextLength: ctxCandidates.length ? ctxCandidates[0] : null,
      blockCount: layerCandidates.length ? layerCandidates[0] : null,
      architecture: arch,
    }
  } catch {
    return empty
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

function findMainStrataInDir(dir) {
  try {
    const entries = fs.readdirSync(dir)
      .filter((n) => /\.strata$/i.test(n) && !/(?:^|[._-])(vision|mmproj|mtp)(?:[._-]|\.|$)/i.test(n))
      .map((n) => {
        const fp = path.join(dir, n)
        let size = 0
        try { size = fs.statSync(fp).size } catch { /* ignore */ }
        return { fp, size }
      })
      .sort((a, b) => b.size - a.size)
    return entries[0] ? entries[0].fp : ''
  } catch {
    return ''
  }
}

function cachedModelLimits(modelPath) {
  const p = String(modelPath || '').trim()
  const empty = { contextLength: null, blockCount: null, architecture: '' }
  if (!p || /^(\\\\|\/\/)/.test(p)) return empty
  try {
    const st = fs.statSync(p)
    const sig = `${st.mtimeMs}:${st.size}:${st.isDirectory() ? 'd' : 'f'}`
    const hit = _modelLimitsCache.get(p)
    if (hit && hit.sig === sig) return hit.val
    let val = empty
    if (!st.isDirectory() && /\.gguf$/i.test(p)) {
      const lim = readGgufLimits(p)
      val = {
        contextLength: lim && Number(lim.contextLength) > 0 ? Number(lim.contextLength) : null,
        blockCount: lim && Number(lim.blockCount) > 0 ? Number(lim.blockCount) : null,
        architecture: (lim && lim.architecture) || '',
      }
    } else if (!st.isDirectory() && /\.strata$/i.test(p)) {
      val = readStrataLimits(p)
      if (!val.contextLength) {
        const ctx = readJsonContextLength(path.dirname(p))
        if (ctx) val = { ...val, contextLength: ctx }
      }
    } else {
      const dir = st.isDirectory() ? p : path.dirname(p)
      const mainStrata = st.isDirectory() ? findMainStrataInDir(dir) : ''
      val = mainStrata ? readStrataLimits(mainStrata) : empty
      if (!val.contextLength) {
        const ctx = readJsonContextLength(dir)
        if (ctx) val = { ...val, contextLength: ctx }
      }
    }
    if (_modelLimitsCache.size >= 64) _modelLimitsCache.clear()
    _modelLimitsCache.set(p, { sig, val })
    return val
  } catch {
    return empty
  }
}

function findStrataSiblingModule(modelPath, kind) {
  const p = String(modelPath || '').trim()
  if (!p || /^(\\\\|\/\/)/.test(p)) return ''
  try {
    const st = fs.statSync(p)
    const dir = st.isDirectory() ? p : path.dirname(p)
    const entries = fs.readdirSync(dir)
    const re = kind === 'vision'
      ? /(?:^|[._-])(vision|mmproj)(?:[._-]|\.|$)/i
      : /(?:^|[._-])mtp(?:[._-]|\.|$)/i
    const hit = entries.find((name) => /\.(?:strata|gguf)$/i.test(name) && re.test(name) && path.join(dir, name) !== p)
    return hit ? path.join(dir, hit) : ''
  } catch {
    return ''
  }
}

export function publicSlot(slot) {
  const isStrata = String(slot.backend || '').startsWith('strata')
  const availMmproj = String(slot.mmproj || '').trim()
    || fileSiblingMmproj(slot.model)
    || (isStrata ? findStrataSiblingModule(slot.model, 'vision') : '')
    || ''
  const availMtp = String(slot.mtp || '').trim()
    || fileSiblingMtp(slot.model)
    || (isStrata ? findStrataSiblingModule(slot.model, 'mtp') : '')
    || ''
  return {
    id: slot.id,
    alias: slot.alias || '',
    role: slot.role || SLOT_DEFAULTS.role,
    tablePlacement: slot.tablePlacement || '',
    disableMmproj: slot.disableMmproj === true,
    disableMtp: slot.disableMtp === true,
    backend: slot.backend || 'flm',
    model: slot.model || '',
    name: slot.name || slot.model || slot.id,
    contextWindow: slot.contextWindow || 8192,
    think: slot.think !== false,
    embed: !!slot.embed,
    alsoServes: Array.isArray(slot.alsoServes) ? slot.alsoServes.slice() : [],
    idleSec: slot.idleSec == null ? SLOT_DEFAULTS.idleSec : slot.idleSec,
    /** 1.9.70：面板「常驻 ON/OFF」按钮的持久值（与运行态的 keepLoaded 同源） */
    keepLoaded: slot.keepLoaded === true,
    enabled: slot.enabled !== false,
    llm: slot.llm !== false,
    stale: !!slot.stale,
    reusePort: Number(slot.reusePort) || 0,
    args: Array.isArray(slot.args) ? slot.args.slice() : null,
    /**
     * 1.9.73 修 P0-2：**必须投影 `preset` / `extraArgs` / `mmproj`**。
     *
     * 事故现场（1.9.72，用户点一次就把参数丢了）：
     *   模型库 → 某个模型 → 「启动参数」→ **什么都不改** → 点「保存」
     *   → 该槽位所有模型级参数（图形化 preset + 手填命令行）被永久删除，
     *     界面无提示，回执还写「保存启动参数成功」。
     *
     * 根因链（典型的「中间层丢字段」）：
     *   publicSlot() 不投影 → 面板 `slotOf.preset` / `slotOf.extraArgs` 恒 undefined
     *   → 弹窗把「读不到」当成「没有」，回填成空表单
     *   → 点保存时**无条件**提交 `preset: {}` + `argsText: ''`
     *   → `setSlotArgs` 里 `Object.hasOwn(body,'preset')` 恒为真 → `delete hit.preset`
     *   → 落盘后字段消失。
     *
     * 面板本来就该拿到这三个字段（它要回显「已保存 N 项参数」、也要把 mmproj
     * 展示给用户）。此前它们只在 `normalizeSlot` 里存在、没有进公开投影，
     * 于是面板只能靠 `args` 一个字段猜——猜不到就清空。
     *
     * 注意用 `slice()` / 展开复制：调用方（面板/诊断）拿到的是快照，
     * 就地改它不能反过来污染 store 里的真实配置。
     */
    preset: slot.preset && typeof slot.preset === 'object' && !Array.isArray(slot.preset)
      ? { ...slot.preset }
      : {},
    extraArgs: Array.isArray(slot.extraArgs) ? slot.extraArgs.slice() : [],
    mmproj: slot.mmproj || '',
    /** 同目录附带的 MTP 草稿文件（默认挂载时自动填入）。 */
    mtp: slot.mtp || '',
    /** 检测到的可用 mmproj / MTP 模块路径（即使当前被禁用，前端也据此决定是否展示对应开关） */
    availableMmproj: availMmproj,
    availableMtp: availMtp,
    /** 从模型 GGUF 头读取的原生上限（contextLength / blockCount），供启动参数弹窗滑块跟随模型文件 */
    modelLimits: cachedModelLimits(slot.model),
    /**
     * 1.9.76：任务分类。
     *
     * `tasks` 是**持久值**（用户勾了哪些），`capabilities` 是**推导结果**
     * （把 mmproj / embed / llm 这些事实算进去之后它真的能做什么）。
     * 面板与第三方插件读前者改配置、读后者判断能不能调用——两者不能混。
     */
    tasks: normalizeTasks(slot.tasks),
    capabilities: tasksForSlot(slot),
  }
}

/**
 * 给面板/诊断看的配置投影。
 * @param {object} cfg
 * @param {{configFile?: string, actualPort?: number|null, apiUrl?: string, lan?: string[],
 *   startupArgsFile?: string, providerModels?: any[], isFile?: (p:string)=>boolean, version?: string}} [opts]
 */
export function publicConfig(cfg, opts = {}) {
  const isFile = typeof opts.isFile === 'function'
    ? opts.isFile
    : (p) => {
        const s = String(p || '')
        if (!s || /^(\\\\|\/\/)/.test(s)) return false
        try { return fs.statSync(s).isFile() } catch { return false }
      }
  const providerModels = Array.isArray(opts.providerModels) ? opts.providerModels : []
  const bindHost = str(cfg.bindHost, DEFAULTS.bindHost).trim() || DEFAULTS.bindHost
  const apiToken = str(cfg.apiToken)
  const hasApiToken = !!apiToken
  const tokenWeak = hasApiToken && apiToken.length < 16
  const lanOpen = !isLoopbackHost(bindHost)
  return {
    schema: cfg.schema ?? SCHEMA_VERSION,
    version: opts.version || '',
    rev: str(opts.rev || cfg.rev),
    provider: cfg.provider,
    displayName: cfg.displayName,
    mode: cfg.mode || 'auto',
    oga: { ...OGA_DEFAULTS, ...(cfg.oga || {}) },
    pinned: { ...(cfg.pinned || {}) },
    hybrid: { ...HYBRID_DEFAULTS, ...(cfg.hybrid || {}) },
    exePath: cfg.exePath || '',
    exeFound: isFile(str(cfg.exePath)),
    flmExe: cfg.flmExe || '',
    flmFound: isFile(str(cfg.flmExe)),
    llamaExe: cfg.llamaExe || '',
    // 1.9.78：Strata 终端路径与启动参数（面板「设置 → Strata」读写）
    strataExe: cfg.strataExe || '',
    strataStartTimeoutSec: Number(cfg.strataStartTimeoutSec) || DEFAULTS.strataStartTimeoutSec,
    strataDataDir: cfg.strataDataDir || '',
    dataRoot: cfg.dataRoot || '',
    backendPref: cfg.backendPref || 'auto',
    runtimeEnabled: cfg.runtimeEnabled !== false,
    bootAutostart: cfg.bootAutostart === true,
    runtimePaths: { ...DEFAULTS.runtimePaths, ...(cfg.runtimePaths || {}) },
    // 1.8.0：多显卡绑定（空 = 自动）；面板「设置 → GPU 设备」读写这里
    deviceBinding: { ...DEVICE_BINDING_DEFAULTS, ...(cfg.deviceBinding || {}) },
    computeBase: /^(vulkan|cuda|rocm)$/.test(String(cfg.computeBase || '').toLowerCase()) ? String(cfg.computeBase).toLowerCase() : '',
    preferredGpu: /^(?:\d+(?:,\d+)*|cpu)$/i.test(String(cfg.preferredGpu || '').trim()) ? String(cfg.preferredGpu).trim().toLowerCase() : '',
    advancedHardwareMode: cfg.advancedHardwareMode === true,
    frontPort: cfg.frontPort,
    bindHost,
    // 1.1.0：网络访问由开关驱动；lanAddress 是自动探测到的本机 IPv4（仅开时非空）
    lanAccess: cfg.lanAccess === true,
    // 1.2.0：面板 draft 直接读 config.lanNoAuth，这里必须投影到顶层（exposure 里也有一份）
    lanNoAuth: cfg.lanNoAuth === true,
    lanAddress: cfg.lanAccess === true ? bindHost : '',
    apiUrl: opts.apiUrl || '',
    lanAddresses: Array.isArray(opts.lan) ? opts.lan.slice() : [],
    readyTimeoutSec: cfg.readyTimeoutSec,
    apiToken: hasApiToken ? '••••••' : '',
    hasApiToken,
    // 审计 R-01/R-02/R-18：把"是否需要 token / token 是否过弱 / 是否明文暴露"显式投影给面板
    exposure: {
      bindHost,
      lanOpen,
      lanAccess: cfg.lanAccess === true,
      lanAddress: cfg.lanAccess === true ? bindHost : '',
      lanNoAuth: cfg.lanNoAuth === true,
      hasToken: hasApiToken,
      tokenWeak,
      plaintextRisk: lanOpen && hasApiToken,
    },
    tokenHint: hasApiToken ? `••••${apiToken.slice(-4)}（${apiToken.length}B）` : '',
    configFile: opts.configFile || '',
    runtimePort: opts.actualPort ?? null,
    updateCheck: cfg.updateCheck !== false,
    updateMirror: cfg.updateMirror || '',
    /**
     * 1.9.73 修 P2：把 router 容量参数投影给面板。
     *
     * 之前 publicConfig 不投影这两个键，而 `client.js` 的「同时驻留上限」
     * 用 `cfg.routerMaxModels || Math.max(2, list.length)` 兜底显示——
     * 用户显式配了 6、界面仍显示 4，和 `setSlotKeep` 里真实生效的校验
     * 自相矛盾（同一屏上两个数字打架）。
     * 空值不补默认：后端有「没配 = 跟槽位数走」的语义，面板要能区分
     * 「用户没配」与「用户配了且等于槽位数」。
     */
    routerMaxModels: cfg.routerMaxModels === undefined || cfg.routerMaxModels === null || cfg.routerMaxModels === ''
      ? null
      : Number(cfg.routerMaxModels) || null,
    routerMemoryMarginMB: cfg.routerMemoryMarginMB === undefined || cfg.routerMemoryMarginMB === null || cfg.routerMemoryMarginMB === ''
      ? null
      : Number(cfg.routerMemoryMarginMB) || 0,
    strataInstalledBackends: Array.isArray(cfg.strataInstalledBackends) ? cfg.strataInstalledBackends.slice() : [],
    /** 1.9.82：懒加载 / 显存策略（面板「懒加载」卡片读写它） */
    lazyLoad: { ...LAZY_LOAD_DEFAULTS, ...((cfg && cfg.lazyLoad) || {}) },
    dualEngine: { ...DUAL_ENGINE_DEFAULTS, ...((cfg && cfg.dualEngine) || {}) },
    tts: { ...TTS_DEFAULTS, ...((cfg && cfg.tts) || {}) },
    scheduler: { ...SCHEDULER_DEFAULTS, ...((cfg && cfg.scheduler) || {}) },
    media: {
      ffmpegExe: (cfg && cfg.media && cfg.media.ffmpegExe) || '',
      projectsDir: (cfg && cfg.media && cfg.media.projectsDir) || '',
      bgmDir: (cfg && cfg.media && cfg.media.bgmDir) || '',
      image: {
        ...MEDIA_DEFAULTS.image,
        ...((cfg && cfg.media && cfg.media.image) || {}),
        apiKey: '',
        hasApiKey: !!(cfg && cfg.media && cfg.media.image && cfg.media.image.apiKey),
      },
      video: {
        ...MEDIA_DEFAULTS.video,
        ...((cfg && cfg.media && cfg.media.video) || {}),
        apiKey: '',
        hasApiKey: !!(cfg && cfg.media && cfg.media.video && cfg.media.video.apiKey),
      },
    },
    workflow: { ...WORKFLOW_DEFAULTS, ...((cfg && cfg.workflow) || {}) },
    download: { ...DOWNLOAD_DEFAULTS, ...((cfg && cfg.download) || {}) },
    startupArgsFile: opts.startupArgsFile || '',
    providerModels: providerModels.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow })),
    slots: (cfg.slots || []).map((s) => {
      const ps = publicSlot(s)
      /**
       * 面板「模型启动参数」弹窗要回显**当前生效参数**（模板 + 全局 KV 默认 + preset + extraArgs）。
       * 由宿主注入 effectiveForSlot(slot) 计算；没有注入时（其它调用方/单测）不附加字段，
       * 保持 publicConfig 原形状。只对 llama.cpp 族槽位计算。
       */
      if (typeof opts.effectiveForSlot === 'function' && /^llamacpp/.test(String(ps.backend || ''))) {
        try {
          const eff = opts.effectiveForSlot(s)
          if (eff && typeof eff === 'object' && Object.keys(eff).length) ps.effective = eff
        } catch { /* 回显失败不影响配置读取 */ }
      }
      return ps
    }),
    configWarnings: Array.isArray(cfg.configWarnings) ? cfg.configWarnings.slice() : [],
    securityNotices: Array.isArray(cfg.securityNotices) ? cfg.securityNotices.slice() : [],
    /** 1.9.79：面板读它决定哪些提示已经「知道了」 */
    dismissedHints: Array.isArray(cfg.dismissedHints) ? cfg.dismissedHints.slice() : [],
  }
}

/* ------------------------------------------------- 路径与环境自动发现 */

const isDir = (p) => {
  const s = String(p || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isDirectory() } catch { return false }
}
const isFileSync = (p) => {
  const s = String(p || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

/** 一个目录像不像「数据根」：有 mods/ 或 runtimes/ 就算 */
export function looksLikeDataRoot(dir) {
  if (!dir || !isDir(dir)) return false
  return isDir(modsDir(dir)) || isDir(runtimesDir(dir))
}

/**
 * 兜底数据根。
 *
 * 1.9.79（用户要求）：**不再默认写 `%LOCALAPPDATA%`**，改成 DSH 配置目录下的
 * `dsh-npu-data` 子目录（`~/.dsh/dsh-npu-data`）。
 *
 * 为什么不放 AppData：用户明确要求「框架和模型只按 <dataRoot>/runtimes 与
 * <dataRoot>/Mods 两个目录分类，不允许默认写入 user 的 appdata」。
 * 为什么不直接放 `~/.dsh`：那是 DSH 的配置目录，塞 mods/runtimes/logs 进去会把
 * 配置目录搅乱（这正是 R-14 当初把兜底挪出 `.dsh` 的原因）——所以放它的**子目录**，
 * 既在插件自己的地盘里，又不污染配置。
 *
 * 注意：这只是「用户没配 dataRoot」时的兜底。正常安装都会在首次启动时把 dataRoot
 * 写进配置（面板可改），兜底不参与日常路径。
 */
export function defaultDataRoot() {
  const home = os.homedir()
  return path.join(home, '.dsh', 'dsh-npu-data')
}

/**
 * 数据根目录。优先级（**全部自探测，不写死任何盘符**）：
 *   1. 配置里显式写的 dataRoot（面板/配置文件）—— 用户机器上就是这一条（如 <dataRoot>）
 *   2. 环境变量 `DSH_NPU_DATA`（安装器/运维显式指定）
 *   3. 历史位置：<配置文件目录>/dsh-npu-data、~/dsh-npu-data
 *   4. 兜底：~\.dsh\dsh-npu-data（**绝不**回落到 ~/.dsh / 配置文件所在目录）
 * 只有「确实存在且看起来像数据根」的候选才会被自动采纳，避免凭空换目录。
 *
 * 1.9.81：**删除写死的盘符候选**（原 `D:\dsh-npu-data` / `E:\dsh-npu-data`）。
 * 数据根只能是「配置里写的」或「按环境变量/历史位置探测出来的」，不能靠猜盘符——
 * 猜错了会把 mods/runtimes/logs 建到一块与用户安装无关的盘上。
 */
export function resolveDataRoot(configFile, configured) {
  if (configured && isDir(configured)) return configured
  const confDir = path.dirname(configFile)
  const home = os.homedir()
  const candidates = []
  if (process.env.DSH_NPU_DATA) candidates.push(process.env.DSH_NPU_DATA)
  candidates.push(path.join(confDir, 'dsh-npu-data'))
  candidates.push(path.join(home, 'dsh-npu-data'))
  candidates.push(defaultDataRoot())
  for (const c of candidates) if (looksLikeDataRoot(c)) return c
  // 审计 R-14：绝不返回 confDir（= ~/.dsh）——历史上这会把 mods/runtimes/logs 建进 .dsh
  return defaultDataRoot()
}

/** 在 PATH 里找一个裸名字（flm → flm.exe） */
function whichInPath(raw) {
  const exts = (process.env.PATHEXT || '.EXE').split(';').filter(Boolean)
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const p = path.join(dir, raw + ext.toLowerCase())
      if (isFileSync(p)) return p
    }
  }
  return ''
}

/** flm.exe 的候选位置：PATH、环境变量、常见安装目录、数据根下的 flm/bin */
export function flmCandidates(configured, dataRoot) {
  const out = []
  const raw = String(configured || '').trim()
  if (raw) {
    if (path.isAbsolute(raw) || /[\\/]/.test(raw)) out.push(raw)
    else {
      const hit = whichInPath(raw)
      if (hit) out.push(hit)
    }
  }
  if (process.env.FLM_EXE) out.push(process.env.FLM_EXE)
  const name = path.basename(raw || 'flm') || 'flm'
  const exeName = /\.exe$/i.test(name) ? name : name + '.exe'
  const home = os.homedir()
  const roots = [
    path.join(home, '.flm'),
    path.join(home, '.flm', 'bin'),
    ...legacyFlmDataDirs(dataRoot),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'flm') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'FastFlowLM') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'FastFlowLM') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'flm') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'FastFlowLM') : '',
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'flm') : '',
  ].filter(Boolean)
  for (const dir of roots) out.push(path.join(dir, exeName))
  return [...new Set(out)]
}

/**
 * 有界地扫固定磁盘，找 flm.exe（只在面板点「自动查找」时用）。
 * 限制访问目录数/耗时，避免在几百万文件的盘上卡住。
 * @returns {Promise<string>} 找到的绝对路径，找不到返回 ''
 */
export async function deepFindFlmExe(opts = {}) {
  const budget = { dirs: opts.maxDirs || 4000, deadline: Date.now() + (opts.timeoutMs || 6000) }
  const nameRe = /^flm\.exe$/i
  const skip = /(^|[\\/])(\$recycle\.bin|system volume information|windows|winsxs|node_modules|\.git|__pycache__|temp|tmp)([\\/]|$)/i
  let visited = 0
  const search = async (dir, depth) => {
    if (budget.dirs <= 0 || Date.now() > budget.deadline) return ''
    if (++visited % 50 === 0) await new Promise((r) => setImmediate(r))
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return '' }
    for (const e of entries) {
      if (budget.dirs-- <= 0 || Date.now() > budget.deadline) return ''
      if (e.isFile() && nameRe.test(e.name)) return path.join(dir, e.name)
    }
    if (depth <= 0) return ''
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(dir, e.name)
      if (skip.test(full)) continue
      const found = await search(full, depth - 1)
      if (found) return found
    }
    return ''
  }
  const drives = []
  for (const d of ['E:', 'D:', 'C:', 'F:', 'G:']) if (isDir(d + '\\')) drives.push(d + '\\')
  const likely = /(flm|fastflow|npu|bonsai|llm|ai-?lab|infer)/i
  const topsOf = (drive) => {
    try { return fs.readdirSync(drive, { withFileTypes: true }).filter((e) => e.isDirectory() && !skip.test(path.join(drive, e.name))) } catch { return [] }
  }
  for (const drive of drives) {
    for (const e of topsOf(drive)) {
      if (!likely.test(e.name)) continue
      const found = await search(path.join(drive, e.name), 3)
      if (found) return found
    }
  }
  for (const drive of drives) {
    for (const e of topsOf(drive)) {
      const found = await search(path.join(drive, e.name), 2)
      if (found) return found
    }
  }
  return ''
}
/* ============================ 模型族（1.9.59） ========================== */

/**
 * 框架 → 模型族。**只有同族框架之间才允许互相迁移槽位。**
 *
 * 为什么需要这条判定（用户要求）：
 *   「同样是 llama.cpp 的框架才能迁移同样的 GGUF 模型，不能 llama.cpp 切到 FLM
 *    结果调用表里还是 GGUF 模型，同样 ONNX 模型不能出现在 llama.cpp 的框架中。」
 *
 * 三个族是完全不同的东西，混用必失败：
 *   - `gguf`：llama.cpp 四档（vulkan / rocm / cuda / 通用），吃 mods 目录里的 .gguf
 *   - `flm`：FastFlowLM 的 NPU 模型**标签**（不是路径），由 flm.exe 自己管理
 *   - `onnx`：AMD OGA 的 hybrid ONNX **模型包目录**，由 python + OGA 运行
 *
 * 把 GGUF 路径塞进 FLM 槽位，`flm serve D:\...\x.gguf` 会直接报错；
 * 把 ONNX 目录塞进 llama.cpp 槽位，`llama-server -m <目录>` 同样起不来。
 * 而且这类错误发生在**加载阶段**，报错信息离用户的操作很远，很难自己连起来。
 *
 * @param {string} backend 框架 id
 * @returns {'gguf'|'flm'|'onnx'|''}
 */
export function modelFamilyOfBackend(backend) {
  const b = String(backend || '').trim().toLowerCase()
  if (b.startsWith('llamacpp')) return 'gguf'
  // 1.9.78：Strata 吃的也是 GGUF（以及它自己的 .strata 包），所以与 llama.cpp 同族，
  // 允许「换运行时但还用同一个模型文件」。注意同族只代表**文件族相同**，
  // 不代表 Strata 引擎认识这个架构 —— 后者由 strataScanModel() 在添加槽位/启动时挡。
  if (isStrataBackend(b)) return 'gguf'
  if (b === 'flm') return 'flm'
  if (b === 'amd-hybrid') return 'onnx'
  return ''
}

/**
 * 1.9.124：槽位列表/别名查重用的「框架族」。
 * Strata 与 llama.cpp 的模型文件同为 GGUF，但槽位列表、当前框架、可用别名互相隔离；
 * 同一家族的多个变体（llama.cpp 三档 / Strata 三变体）共享一份别名空间。
 */
export function slotFamilyOfBackend(backend) {
  const b = String(backend || '').trim().toLowerCase()
  if (isStrataBackend(b)) return 'strata'
  if (b.startsWith('llamacpp')) return 'gguf'
  if (b === 'flm') return 'flm'
  if (b === 'amd-hybrid' || b === 'oga') return 'onnx'
  return modelFamilyOfBackend(b)
}

/**
 * 模型标识/路径的**形状** → 族。用于发现「放错框架」的槽位。
 *
 * 注意：这个函数对 FLM 模型标签（如 `llama3.2:1b`）返回空串 ——
 * FLM 标签是自由格式，没有可判定的形状，不能靠猜。所以调用方必须把
 * 「空串」当成「无法判定，不报错」，绝不当成「不匹配」。
 *
 * @param {string} model
 * @returns {'gguf'|'onnx'|''}
 */
export function modelFamilyOfModel(model) {
  const s = String(model || '').trim()
  if (!s) return ''
  // 明确的扩展名优先
  if (/\.gguf$/i.test(s)) return 'gguf'
  if (/\.onnx$/i.test(s)) return 'onnx'
  // ONNX 模型包的典型形态：一个目录，里面是 genai_config.json / *.onnx
  if (/genai[_-]?config/i.test(s)) return 'onnx'
  if (/[\\/][^\\/]*\.onnx[\\/]?/i.test(s)) return 'onnx'
  return ''
}

/**
 * 两个框架能否互相迁移槽位（模型族必须**已知且相同**）。
 * @param {string} from
 * @param {string} to
 */
export function canMigrateSlots(from, to) {
  const f = modelFamilyOfBackend(from)
  if (!f || f !== modelFamilyOfBackend(to)) return false
  /**
   * 1.9.78 例外：**Strata 不参与「同族搬迁」**。
   *
   * 它和 llama.cpp 都吃 GGUF，但引擎只认自己支持的模型族（Qwen4 / Qwen3.8 /
   * Qwen3.6 / Inkling / Hy4）。如果按族迁移，从 llama.cpp 切到 Strata 会把
   * Ling / LFM / 翻译模型整套搬过去 —— 它们在配置里看着是 strata 槽位，
   * 一启动就全失败（单模型框架还会顺手把多余的停用掉），用户完全不知道发生了什么。
   *
   * 所以切到/切出 Strata 时**不迁移**：让候选模型走扫描校验，明确告诉用户
   * 「这个模型 Strata 不支持，请换一个」，而不是静默搬一堆用不了的槽位。
   */
  const sf = isStrataBackend(from)
  const st = isStrataBackend(to)
  if (sf || st) return sf && st
  return true
}
