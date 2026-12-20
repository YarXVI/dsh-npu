/**
 * dsh-npu v1.1.0「燧心 / Hearthcore」入口（薄层）。
 *
 * 这里只做装配与生命周期，不再实现业务：
 *   配置（lib/config）→ 日志（lib/log）→ 后端服务（lib/backend-service）
 *   → 进程与代理（lib/supervisor）→ 探测（lib/probe）→ provider（lib/provider）
 *   → 第五框架（lib/hybrid）→ 框架更新（lib/framework-update）
 *   → 唯一路由表（lib/panel-api，面板 /plugins/dsh-npu/panel + 兼容 /npu/*）。
 *
 * 纪律：所有推理进程由 NpuSupervisor 持有（Windows Job Object 连带杀），DSH 退出进程树清零；
 * 对外只开一个代理端口；配置只有一个写入口（ConfigStore）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  ConfigStore, DEFAULT_CONFIG_FILE, publicConfig, resolveDataRoot,
  flmCandidates, deepFindFlmExe, looksLikeDataRoot, timestamp,
  modelFamilyOfBackend, modelFamilyOfModel, slotFamilyOfBackend, STRATA_BACKEND_IDS, isStrataBackend,
} from './lib/config.mjs'
import { PLUGIN_VERSION } from './lib/plugin-version.mjs'
import { runtimeInfoPath } from './lib/runtime-info.mjs'
import { NpuSupervisor } from './lib/supervisor.mjs'
import { BackendService, moveToTrash } from './lib/backend-service.mjs'
import { createPanelApi, PANEL_PREFIX, ApiError } from './lib/panel-api.mjs'
import { createProviderManager, providerModels } from './lib/provider.mjs'
import { createProbe, listFlmInstalled } from './lib/probe.mjs'
// 1.9.78：第六框架 Strata —— 外部托管服务（无前台进程，由它自己的 runtime host 承载）
import { createStrataService, summarizeStrataStartupArgs } from './lib/strata-service.mjs'
import { probeStrata, resolveStrataLauncher, strataScanModel } from './lib/strata.mjs'
import { installStrata, installStrataVariant, updateStrata, strataUpdateProgress, fetchStrataLatest, STRATA_VARIANT_BACKEND } from './lib/strata-install.mjs'
import { createLogger } from './lib/log.mjs'
import { runtimesDir, frameworksDir, modsDir, strataComponentsDir, flmModelsDir } from './lib/paths.mjs'
import { createMailbox } from './lib/mailbox.mjs'
import { normalizePreset } from './lib/slot-params.mjs'
import { createInferenceManager, activeSlots, selectedBackend, withEvidenceEnv, listStrataModels } from './lib/inference.mjs'
import { createCached } from './lib/cache.mjs'
import { createUpdateCenter, installedBuildOfBackend, buildOfExePath, compareVersions } from './lib/framework-update.mjs'
import {
  ensureStartupArgsFile, readStartupArgs, summarizeStartupArgs, resetStartupArgsFile, startupArgsFile, argsForSlot,
} from './lib/startup-args.mjs'
import { installed as runtimeInstalled, migrateRuntimeLayout } from './lib/runtimes.mjs'
import { tidyModsDir, migrateModsLayout, resolveMovedModsPath } from './lib/mods.mjs'
import { searchModels, listRepoFiles } from './lib/model-hub.mjs'
import { inspectOga } from './lib/oga.mjs'
import { createOgaInstaller } from './lib/oga-install.mjs'
import { parseDeviceEvidence, bindingEnv } from './lib/devices.mjs'
// 1.9.14：面板「重新探测」要能作废核显显存（dxdiag）的缓存
import { invalidateDxdiagVram, warmDxdiagVram } from './lib/detect.mjs'
import { createRequestPolicy, CSRF_HEADER, REV_HEADER } from './lib/request-policy.mjs'
// 1.9.19：侧边栏实时负载（框架/推理压力）
import { createLoadMonitor } from './lib/load-monitor.mjs'
// 1.9.20：llama.cpp router 模式（一个进程管多模型，按需加载 + LRU）
import { routerArgs, writePreset as writeRouterPreset, DEFAULT_ROUTER_MEMORY_MARGIN_MB } from './lib/router-agent.mjs'
/**
 * 1.9.22：框架能力边界（能不能同时加载多个模型）的单一事实来源。
 * flm / AMD OGA 是二进制能力边界，只能有一个模型槽；llama.cpp 靠 router 可以多个。
 */
import { supportsMultiModel, singleModelReason, slotQuota, capabilityMatrix } from './lib/capability.mjs'
/**
 * 1.9.61：让 agent（主模型）能主动把「简单但费时」的活交给本机小模型。
 *
 * 契约是 **role**（用途），不是模型名——模型随时会换，写死名单就是给自己埋雷。
 * 工具层无状态、可单测；这里只做装配（注入 cfg / sup / 日志 / 读图能力）。
 */
import { createAgentToolDefs, buildSystemSection } from './lib/agent-tools-service.mjs'
/**
 * 1.9.77 修 G1：npu 服务句柄要复用与 `npu_roles` 工具**同一份**的判定，
 * 否则「面板说能用、工具说不能用」的分叉会立刻出现。
 */
import { capabilitySnapshot, resolveRoleSlot } from './lib/agent-tools.mjs'
import { readImageAsDataUrl } from './lib/image-input.mjs'
// 1.9.76：任务分类（模型调用分类的单一事实来源）
import { tasksForSlot, normalizeTasks, TASKS, TASK_GROUPS, ENDPOINT_OF_KIND, DEFAULT_ROLES_BY_TASK } from './lib/model-tasks.mjs'

export const name = 'npu-runtime'
export const inject = ['llm']

/**
 * 旧 `/npu/*` 别名只放行文档公开过的端点。
 * 审计 R-09/PA-09：原实现把 suffix 直接透传给面板路由表 ⇒ 整个管理 API
 * 都从代理端口反射出去。这里做白名单，未知 suffix 一律 404。
 */
const LEGACY_ALLOW = new Set([
  'status', 'config', 'models', 'model', 'backends', 'backends/resolve', 'mods',
  'health', 'warm', 'slots/evict', 'runtime/download', 'model/download',
  'updates', 'diagnostics',
])

const isFile = (p) => { try { return fs.statSync(String(p)).isFile() } catch { return false } }

/**
 * router INI 的**槽位投影（白名单映射）**。
 *
 * 1.9.73：从 `routerPresetFor` 里抽出来，变成可单测的模块级纯函数。
 *
 * 为什么必须抽：这一层是「下游写对了、但数据在中间层被静默丢掉」的高发区，
 * 而它历史上**从来没有被任何测试穿过**——所有测试都是把完整槽位对象直接喂给
 * `buildPresetIni()`，于是白名单漏字段时测试全绿：
 *   · 1.9.44 漏了 `embed`   → embedding 槽位请求恒 501（D-2b）
 *   · 1.9.73 发现漏了 `args` → `-ngl`/`-fa`/`-t` 在 router 下全部静默失效（P1-1）
 * 抽出来后测试可以直接断言「投影里有哪些键」，再把它喂给 buildPresetIni 验证
 * 端到端效果，这类 bug 才有机会被测出来。
 *
 * **加字段时务必同步更新这里**——它是 router 侧唯一的数据入口。
 *
 * @param {object} s 槽位（已归一化）
 * @returns {object} 只含 buildPresetIni 认识的键
 */
export function routerSlotProjection(s) {
  const slot = s && typeof s === 'object' ? s : {}
  const isHybrid = slot.backend === 'amd-hybrid'
  return {
    id: slot.id,
    model: slot.model,
    // 段名 = 对外暴露的 model id。优先 alias（用户可读、可定制），
    // 其次槽位 id；绝不能是完整路径（会把本机路径暴露给 API 客户端）。
    alias: slot.alias || slot.routerAlias || slot.id,
    contextWindow: slot.contextWindow,
    enabled: slot.enabled !== false,
    preset: slot.preset,
    /** 1.9.73 修 P1-1：槽位模板 args（默认槽位就写着 `-ngl all`，漏了等于 GPU 层数配置全丢） */
    args: isHybrid ? [] : (Array.isArray(slot.args) ? slot.args : []),
    extraArgs: isHybrid ? [] : (slot.extraArgs || []),
    /** 1.9.39：多模态投影文件。不传下去，多模态模型会加载失败（vision 的 500 就是这个）。 */
    mmproj: slot.mmproj || '',
    /** 1.9.44 修 D-2：embedding 标志（漏了 → INI 里没有 embeddings=true → 恒 501） */
    embed: slot.embed === true,
  }
}

/** LAN 地址（面板显示用） */
function lanAddresses() {
  const out = []
  try {
    for (const list of Object.values(os.networkInterfaces()) || []) {
      for (const it of list || []) {
        if (it && it.family === 'IPv4' && !it.internal) out.push(it.address)
      }
    }
  } catch { /* ignore */ }
  return out
}
/**
 * 第六轮 R6-RT-02：提取 startup-args 模板/槽位参数里的全局参数给 router 命令行。
 * 旧实现把 -ctk/-ctv/-fa 当 owned 全部剔除，且 --no-webui 这种布尔长选项会把紧跟着的
 * 单横线 -ctk 误当值吞掉，导致默认 KV 量化/Flash Attention 在 router 模式静默失效。
 * 现在：owned 不再排除 KV/FlashAttention 参数；选项值只认“非选项 token”（负数值算值）。
 */
export function filterRouterGlobalArgs(extra) {
  const args = []
  // 第七轮 R7-RI-03：自管参数必须同时识别独立 / 等号写法（--port=0、--ctx-size=4096、-c=4096…）；
  // 否则模板里的 --port={port} 会在 router 自身 --port 后再次出现，后者生效导致绑定端口错位、就绪超时。
  const owned = /^(--(model|port|host|alias|ctx-len|ctx-size|models-.*|mmproj|mmproj-url)|-(m|c|ngl|ngld|md|mu|ts|tb|ub|b|t|np|cb|amb))$/
  const ownedInline = /^(--(model|port|host|alias|ctx-len|ctx-size|models-[^=]+|mmproj|mmproj-url)|-(m|c|ngl|ngld|md|mu|ts|tb|ub|b|t|np|cb|amb))=/
  const isOptionLike = (token) => {
    const s = String(token == null ? '' : token)
    if (!s.startsWith('-')) return false
    if (/^-(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return false
    return true
  }
  for (let i = 0; i < extra.length; i += 1) {
    const a = String(extra[i])
    const inlineOwned = ownedInline.test(a)
    if (owned.test(a) || inlineOwned) {
      // 等号写法自己带值，不能误吞下一个 token
      if (!inlineOwned && i + 1 < extra.length && !isOptionLike(extra[i + 1])) i += 1
      continue
    }
    if (/^--/.test(a) && i + 1 < extra.length && !isOptionLike(extra[i + 1])) {
      args.push(a, String(extra[i + 1])); i += 1
    } else args.push(a)
  }
  return args
}

export function apply(ctx, config = {}) {
  const patch = { ...(config || {}) }
  const configFile = String(patch.configFile || DEFAULT_CONFIG_FILE)
  /**
   * 1.9.119：运行态实际监听端口（与 configFile 同目录）。
   * supervisor 在配置端口被占用/被系统保留时会回退到系统分配端口；面板、DSH provider、
   * agent 工具都读 sup.frontURL 所以能跟随，但独立进程（mcp-server）只读配置，
   * 不写这份文件就会连到配置里的旧端口（可能正是占用它的软件）。
   */
  const runtimeFile = runtimeInfoPath(configFile)
  function writeRuntimeFile() {
    try {
      if (!sup || sup.disposed) return
      const raw = String(sup.frontURL || '')
      let port = 0
      try { port = Number(new URL(raw).port) || 0 } catch { /* ignore */ }
      if (!port) return
      const urls = sup.frontURLs || {}
      fs.mkdirSync(path.dirname(runtimeFile), { recursive: true })
      fs.writeFileSync(runtimeFile, JSON.stringify({
        port,
        front: raw,
        loopback: String((urls && urls.loopback) || ''),
        lan: String((urls && urls.lan) || ''),
        updatedAt: new Date().toISOString(),
      }, null, 2) + '\n', 'utf8')
    } catch { /* 运行时端点文件写失败不影响代理服务 */ }
  }
  function clearRuntimeFile() {
    try { fs.rmSync(runtimeFile, { force: true }) } catch { /* ignore */ }
  }
  const version = PLUGIN_VERSION
  const timers = new Set()
  let store = null
  let log = () => {}
  let svc = null
  /** 1.9.78：Strata 外部托管服务（见下方 createStrataService 装配处） */
  let strataSvc = null
  /**
   * Strata 探测缓存。
   *
   * 探测本身要起一次 Python（本机实测约 1.2 秒），而面板每 3 秒轮询 state。
   * 直接每次都探等于把插件变成常驻 CPU 负载，所以缓存 5 分钟；
   * 用户改了路径 / 点了「重新探测」走 force。
   *
   * 声明放在 apply 顶部而不是装配处：saveConfig 会重置它，而 saveConfig 定义在
   * 装配处之前——虽然调用时机总在那之后，但把声明与使用放在同一段逻辑里更不容易出错。
   */
  let strataProbeCache = { at: 0, value: null }
  /** 并发探测去重：state 与 /panel/backends 可能同时触发，不能起两个 Python */
  let strataProbeInflight = null
  /** 同一插件的 Strata 更新单飞（重复点击/多标签不再起第二个 update 触发 update.lock 假冲突） */
  let strataUpdating = null
  /**
   * Strata 更新进度（后台任务状态；随 GET state 每 3 秒轮询暴露，刷新/切页/换标签仍能看到）。
   * running: phase/phaseLabel/percent/line；done: version；error: error/reason；
   * 与 llamacpp 的 updates 状态机并列，但只描述 Strata 自身更新，与当前推理框架无关。
   */
  let strataUpdateInfo = null
  /** Strata 最新版检查缓存（独立于 llama.cpp 更新中心；5 分钟 TTL，检查更新可强制刷新）。 */
  let strataLatestCache = { at: 0, value: null }
  let strataLatestInflight = null
  const STRATA_UPDATE_CHECK_TTL_MS = 5 * 60 * 1000
  let sup = null
  let probe = null
  let providerMgr = null
  let panel = null
  let hybrid = null // Legacy diagnostic shape only; request-level routing is retired.
  let inference = null
  let updater = null
  let loadMonitor = null
  let ogaSetup = null
  let starting = null
  let disposePanel = null
  let applyingRuntime = false
  let appliedNet = null
  let webOrigin = ''
  let webServerRef = null
  let panelMounted = false
  /**
   * 1.9.77 修 G1：`ctx.provide('npu', service)` 的句柄。
   *
   * 现状：全仓 `ctx.provide` 命中 0 条，于是同进程的其它插件只能
   * 「读面板 state 猜端口 + 猜模型名」。棱镜（companion-memory）就是这么干的——
   * 它读 `/plugins/dsh-npu/panel/state`、写死 `DEFAULT_FRONT_PORT = 47300`，
   * 端口一改就失联。这里提供一个**只读快照**句柄，让它不必再猜。
   */
  let npuService = null
  let stopped = false
  // 注（1.6.0 死代码清理）：请求级混合（第五框架）已在 1.5.0 退役，
  // 原来的 `tryHybridHandler` 占位钩子恒返回 false，已删除；`lib/hybrid.mjs` 仍保留给
  // 旧测试/诊断使用，等 2.0 再移除。

  /**
   * 1.9.77 修 G1：**同进程插件拿 NPU 句柄的唯一入口**。
   *
   * 设计约束（三条，都是为了不把它做成第二个 supervisor）：
   *   1. **只读快照**：`roles()` / `ready()` / `capabilities()` 都是查询，
   *      不改任何状态；唯一的副作用动作是 `ensure()`——而且它只对
   *      **已存在且已启用**的槽位点火，不提供启动/停止/改配置的入口。
   *   2. **不泄漏 supervisor**：消费者拿不到 `sup` 本体，也就改不了槽位、
   *      关不掉进程、读不到别的内部字段。
   *   3. **判定复用同一份实现**：`roles()` 直接调 `capabilitySnapshot`，
   *      与 `npu_roles` 工具、面板用的是同一套判定。否则「面板说能用、
   *      工具说不能用」这种分叉会立刻出现。
   *
   * 地址怎么给：`baseURL` 是**本机视角**（loopback），双栈之后它
   * 断网、换网段、开热点都不受影响；`lanBaseURL` 才是给别的机器用的。
   * 老版本只绑 LAN IP 时这两者会指向同一个地址，行为不变。
   */
  const npuServiceSnapshot = () => ({
    /** 本机 /v1 基址（同机插件/脚本永远用这个） */
    baseURL: (() => {
      try {
        const urls = sup && sup.frontURLs
        return String((urls && urls.loopback) || (sup && sup.frontURL) || '')
      } catch { return '' }
    })(),
    /** 局域网 /v1 基址（给别的机器用；只绑 loopback 时等于 baseURL） */
    lanBaseURL: (() => {
      try {
        const urls = sup && sup.frontURLs
        return String((urls && urls.lan) || (sup && sup.frontURL) || '')
      } catch { return '' }
    })(),
    /** 当前实际监听端口（两条监听共用这一个） */
    port: (() => {
      try { return Number(sup && sup.status && sup.status().fronts && sup.status().fronts.port) || 0 } catch { return 0 }
    })(),
    /** 用途角色 + 能力（与 npu_roles 工具同源） */
    roles() {
      try { return capabilitySnapshot(cfg(), sup ? sup.status() : null).roles } catch { return [] }
    },
    /** 某个 role 是否已加载 */
    ready(role) {
      try {
        const want = String(role || '')
        if (!want) return false
        return this.roles().some((r) => r.role === want && r.ready === true)
      } catch { return false }
    },
    /** 点火（不等待）。只对已启用的槽位生效，失败静默——调用方稍后自己查 ready() */
    ensure(role) {
      try {
        const want = String(role || '')
        if (!want || !sup) return false
        const picked = resolveRoleSlot(cfg(), sup.status(), want)
        if (!picked || !picked.ok) return false
        // 审计 R2-07：warm=true 会对未加载的 router 槽位发一条真实轻量请求触发按需加载。
        Promise.resolve(sup.ensure(picked.slot.id, { warm: true })).catch(() => {})
        return true
      } catch { return false }
    },
    /** 整体能力快照（面板/诊断用） */
    capabilities() {
      try { return capabilitySnapshot(cfg(), sup ? sup.status() : null) } catch { return { roles: [], backend: '', total: 0 } }
    },
    /** 双栈是否真的起来了（诊断用：false 说明副监听降级了） */
    dualStack() {
      try {
        const info = sup && sup.securityInfo ? sup.securityInfo() : null
        return !!(info && info.dualStack)
      } catch { return false }
    },
    /** 服务版本，便于消费者做能力探测 */
    version: () => version,
  })

  /**
   * 提供（幂等）。失败只记日志：代理端口与工具不因这一个服务失败而失效。
   * 之所以包成函数而不是在 apply 顶部直接 provide：
   * `ctx.provide` 必须在插件生命周期内调用，而 `sup` 的构造在它之后，
   * 服务对象又必须在**快照被读取时**才去碰 `sup`（这里用惰性取值规避顺序问题）。
   */
  const provideNpuService = () => {
    if (npuService) return npuService
    try {
      if (typeof ctx.provide !== 'function') {
        log('ctx.provide 不可用：NPU 服务未提供（工具与代理不受影响）')
        return null
      }
      npuService = npuServiceSnapshot()
      ctx.provide('npu', npuService)
      log('NPU 服务已提供：同进程插件可 get("npu") 直接拿句柄，不必再猜端口')
      return npuService
    } catch (e) {
      log(`NPU 服务提供失败（不影响代理与工具）：${(e && e.message) || e}`)
      return null
    }
  }

  /** 面板 origin：请求期惰性解析并缓存（getOrigin 在端口绑定前会 throw） */
  const panelOrigin = () => {
    if (webOrigin) return webOrigin
    try {
      if (webServerRef && typeof webServerRef.getOrigin === 'function') {
        webOrigin = String(webServerRef.getOrigin() || '')
      }
    } catch { /* 尚未绑定，下面回退 */ }
    if (!webOrigin) {
      try {
        if (webServerRef && Number(webServerRef.port) > 0) webOrigin = `http://127.0.0.1:${Number(webServerRef.port)}`
      } catch { /* ignore */ }
    }
    return webOrigin || ''
  }

  /**
   * 面板/代理自己的前端 origin 白名单。
   *
   * 绑 loopback 时只有 127.0.0.1/localhost/[::1]，但**端口是确定的**——
   * 这一点在 1.9.73 变得很关键：写控制面（/npu/*）时要求 Origin 必须在这个
   * **精确白名单**里（见 supervisor 的 P1-12 修复）。旧实现用
   * `_isOriginAllowed()`，它对任意 loopback 端口都放行，
   * 于是「本机随便一个 dev server 页面」就能跨域改用户的 dsh-npu.json。
   *
   * 另外必须把 **DSH 面板自己的 origin**（如 http://127.0.0.1:8881）也列进来：
   * 面板页面写 /npu/* 时 Origin 就是它，漏了会让面板的写操作被 403。
   * 拿不到端口（webServer 尚未绑定时）就不加——宁可面板暂不可用，也不放宽到通配。
   */
  const frontOrigins = () => {
    let port = null
    try { port = Number(new URL(sup && sup.frontURL).port) } catch { port = null }
    const out = []
    if (port) {
      const hosts = ['127.0.0.1', 'localhost', '[::1]']
      if (String(cfg().bindHost || '127.0.0.1') !== '127.0.0.1') hosts.push(...lanAddresses())
      for (const h of hosts) out.push(`http://${h}:${port}`)
    }
    const panel = panelOrigin()
    if (panel) out.push(panel)
    return out.filter(Boolean)
  }

  /** 给 health / 面板的一页安全快照（不改变任何状态） */
  const securitySnapshot = () => {
    const c = cfg()
    const pub = publicConfig(c, {})
    return {
      exposure: pub.exposure || {
        bindHost: c.bindHost || '127.0.0.1',
        lanOpen: String(c.bindHost || '127.0.0.1') !== '127.0.0.1',
        lanAccess: c.lanAccess === true,
        lanAddress: c.lanAccess === true ? (c.bindHost || '') : '',
        lanNoAuth: c.lanNoAuth === true,
        hasToken: !!c.apiToken,
        tokenWeak: !!c.apiToken && String(c.apiToken).length < 16,
        plaintextRisk: String(c.bindHost || '127.0.0.1') !== '127.0.0.1',
      },
      tokenHint: pub.tokenHint || '',
      jobObject: !!(sup && sup.status && sup.status().jobObject),
      panelMounted,
      panelOrigin: webOrigin || '',
      frontOrigins: frontOrigins(),
    }
  }

  const later = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); try { fn() } catch (e) { log(`定时任务失败：${e && e.message}`) } }, ms)
    t.unref?.()
    timers.add(t)
    return t
  }

  /* ------------------------------------------------ 1. 配置（唯一写入口） */

  store = new ConfigStore({ file: configFile, defaults: { ...patch, configFile }, log: () => {} })
  const boot = store.load()
  if (!boot.config.dataRoot) {
    const found = resolveDataRoot(configFile, '')
    if (found) {
      store.config.dataRoot = found
      try { store.persist() } catch { /* 数据根发现失败不阻断 */ }
    }
  }
  log = createLogger({ dataRoot: store.get().dataRoot, logger: ctx.logger || null })
  store.log = log
  if (boot.migrated) log(`配置迁移完成：${configFile} → schema v2${store.backupFile ? `（备份 ${store.backupFile}）` : ''}`)
  if (store.warnings.length) log(`配置自愈 ${store.warnings.length} 条：${store.warnings.slice(0, 3).join('；')}`)
  if (store.securityNotices?.length) log(`安全提示 ${store.securityNotices.length} 条：${store.securityNotices.slice(0, 3).join('；')}`)
  log(`dsh-npu ${version} 启动 · 配置 ${configFile} · 数据根 ${store.get().dataRoot || '未定'}`)

  const cfg = () => store.get()
  /** 启动参数与诊断摘要：文件模板（flm / llamacpp）+ Strata 槽位派生的只读参数。 */
  const startupArgsSummary = () => ({
    ...summarizeStartupArgs(readStartupArgs(cfg().dataRoot)),
    strata: summarizeStrataStartupArgs(cfg()),
  })
  const saveConfig = (p, opts = {}) => {
    const r = store.save(p, opts)
    // 1.9.78：改了 Strata 路径/超时后，面板下一次轮询就该看到新状态，
    // 不能等 5 分钟的探测缓存自然过期（用户会以为保存没生效）。
    strataProbeCache = { at: 0, value: null }
    strataLatestCache = { at: 0, value: null }
    applyRuntimeConfig()
    log(`配置已保存（${r.changed.join(',') || 'noop'}）${r.warnings.length ? `，修正 ${r.warnings.length} 条` : ''}${r.securityNotices?.length ? `，安全提示 ${r.securityNotices.length} 条` : ''}`)
    return r
  }

  /* --------------------------------------------- 2. 后端服务 / 进程 / 代理 */

  /**
   * 1.9.78：Strata 的外部托管服务。
   *
   * 与 svc（llama.cpp/FLM 的运行时选择与下载器）并列，而不是塞进 svc：
   * svc 的职责是「扫描/下载插件自己的 runtimes 目录 + 跑 --list-devices」，
   * Strata 三件事都不做（它自己管理引擎、自己选卡、自己下模型）。
   * 混进去会让 deviceInventory / backendStates / 框架更新全部误判。
   */
  strataSvc = createStrataService({
    getConfig: cfg,
    log,
    /**
     * 1.9.80：前台托管要挂进 DSH 的 Job Object。
     *
     * sup 在这一行之后才创建（985 行），所以用闭包延迟取；
     * 找不到 job（koffi 不可用）时返回 false，插件只靠 kill 兜底。
     */
    assign: (pid) => {
      try {
        if (!pid || !sup || !sup.job) return false
        return !!sup.job.assign(Number(pid))
      } catch { return false }
    },
  })

  /**
   * strata 槽位的模型路径解析。
   *
   * 与 llama.cpp 最大的不同：Strata 下载的模型**不在插件的 mods 目录**里
   * （它在 %LOCALAPPDATA%\\Strata\\Strata-data 或用户指定的 --data-dir）。
   * 所以解析分两层，顺序很重要：**绝对路径优先**，其次才按名字去 mods 找。
   *
   * 为什么绝对路径必须优先：用户显式填的是 Strata 目录里的文件，而 mods 里
   * 恰好也可能有同名文件。反过来的话插件会悄悄用 mods 那个——scan 通过、
   * 跑起来却是另一个模型，这种「看着成功、结果不对」最难排查。
   *
   * 目录也收：Strata 的 --model-path 原文是「a folder of shards, or one .gguf
   * or .strata file」，只认文件会把官方分片目录形态挡在门外。存在性到这里为止，
   * 内容能不能用交给紧随其后的 strataScanModel()。
   */
  function resolveStrataModelPath(wanted) {
    const abs = String(wanted || '').trim()
    if (abs && path.isAbsolute(abs)) {
      try {
        const st = fs.statSync(abs)
        if (st.isFile() || st.isDirectory()) return abs
      } catch { /* 不存在 → 退回 mods 按名字找 */ }
    }
    const file = svc.find(wanted)
    if (file && isFile(file.path)) return file.path
    return ''
  }

  /**
   * 添加 strata 槽位前的模型支持性校验。
   *
   * 这是本框架最容易踩的坑：Strata 只跑它支持的模型族（Qwen3.8-Flash-Next /
   * Qwen3.6 / Qwen4 / Inkling / Hy4-Flash 等）。把 Ling / LFM / 翻译模型配进来，
   * 提交一切正常，点「启动」才在 launch 里失败，报错还埋在几十行下载日志里。
   * strataScanModel() 只读、约 1 秒，宁可添加时慢一秒。
   *
   * 单独成函数而不是内联进 addSlot：addSlot 有测试按固定字符窗口做源码断言，
   * 往里塞大段逻辑会把真正的查重行挤出窗口（1.9.60 的测试就是这么坏的）。
   */
  async function assertStrataModel(modelPath) {
    const launcher = resolveStrataLauncher(cfg().strataExe || '')
    if (!launcher) {
      throw new ApiError(422, '没有找到 Strata：请在「推理运行时」卡片里点「安装最新版」，或手工安装 Strata Terminal')
    }
    let scan = null
    try {
      scan = await strataScanModel(launcher, modelPath)
    } catch (e) {
      // CLI 超时/被占用：这是「暂时不可用」，不是「模型不支持」，文案必须分开
      throw new ApiError(503, 'Strata 扫描失败（CLI 超时或被其他 Strata 进程占用）：' + ((e && e.message) || e))
    }
    if (!scan.ok) {
      throw new ApiError(422, 'Strata 引擎不支持这个模型：' + (scan.reason || '未知原因')
        + '\nStrata 只跑它支持的模型族（Qwen4 / Qwen3.8-Flash-Next / Qwen3.6 / Inkling / Hy4 等），其它 GGUF 请继续用 llama.cpp 框架。')
    }
  }

  /**
   * 1.9.125：删除 Strata 本地模型（移到数据根回收站，不直接删；仅限数据根内）。
   * 只认 listStrataModels() 实际扫到的模型路径，避免任意路径删除。
   */
  function deleteStrataModel(body) {
    const c = cfg()
    const wantedPath = String((body && (body.path || body.model)) || '').trim()
    const wantedName = String((body && body.name) || '').trim()
    const norm = (p) => path.resolve(String(p || '')).toLowerCase()
    const rows = listStrataModels(c)
    const hit = (wantedPath && rows.find((r) => norm(r.path) === norm(wantedPath)))
      || rows.find((r) => wantedName && (r.name === wantedName || r.id === wantedName || norm(r.path) === norm(wantedName)))
    if (!hit) throw new ApiError(404, '没有找到 Strata 模型：' + (wantedName || wantedPath))
    const dataRoot = String(c.dataRoot || '').trim()
    const root = path.resolve(dataRoot || '')
    const target = path.resolve(hit.path)
    if (!dataRoot || !root || !(target.toLowerCase().startsWith(root.toLowerCase() + path.sep))) {
      throw new ApiError(422, '该 Strata 模型不在数据根内，请在文件资源管理器里手动清理：' + hit.path)
    }
    const movedTo = moveToTrash(dataRoot, target)
    log('Strata 模型已移到回收站：' + hit.name + ' → ' + movedTo)
    return { ok: true, movedTo, removed: hit.name }
  }

  async function strataProbe(force = false) {
    if (!force && strataProbeCache.value && Date.now() - strataProbeCache.at < 5 * 60 * 1000) return strataProbeCache.value
    // 并发去重：state 与 /panel/backends 可能同时触发，不能起两个 Python
    if (strataProbeInflight) return strataProbeInflight
    strataProbeInflight = probeStrata(cfg().strataExe || '', { dataRoot: cfg().dataRoot })
      .then((p) => { strataProbeCache = { at: Date.now(), value: p }; return p })
      .finally(() => { strataProbeInflight = null })
    return strataProbeInflight
  }

  /** 当前 Strata 更新进度快照（给 /state 与 /strata/update 回执；浅拷贝防止外部改动内部对象） */
  function strataUpdateSnapshot() {
    return strataUpdateInfo ? { ...strataUpdateInfo } : null
  }

  /** 未检查时的安全占位（前端据此隐藏更新按钮，不把「未知」当成「有更新」）。 */
  function strataLatestSnapshot() {
    const value = strataLatestCache.value
    return value ? { ...value } : { installed: false, current: '', latest: '', available: false, checked: false, checkedAt: 0, error: '' }
  }

  /**
   * 检查 Strata 是否有新版本：远端最新版本 > 本机已装版本才算 available。
   * 未安装、网络失败或版本号无法解析时一律 available=false，不展示可点击的更新按钮。
   */
  async function strataUpdateAvailability(force = false) {
    const now = Date.now()
    if (!force && strataLatestCache.value && now - strataLatestCache.at < STRATA_UPDATE_CHECK_TTL_MS) return strataLatestCache.value
    if (strataLatestInflight) return strataLatestInflight
    strataLatestInflight = (async () => {
      const probe = await strataProbe().catch(() => null)
      if (!probe || probe.available !== true) {
        const value = { installed: false, current: '', latest: '', available: false, checked: false, checkedAt: Date.now(), error: '' }
        strataLatestCache = { at: Date.now(), value }
        return value
      }
      const remote = await fetchStrataLatest({ fetchImpl: fetch, timeoutMs: 15000, mirror: cfg().updateMirror || '' }).catch((e) => ({
        ok: false, latest: '', tag: '', checkedAt: Date.now(), error: String((e && e.message) || e),
      }))
      const current = String(probe.version || '')
      const latest = remote && remote.ok ? String(remote.latest || '') : ''
      const value = {
        installed: true,
        current,
        latest,
        available: Boolean(latest && current && compareVersions(latest, current) > 0),
        checked: Boolean(remote && remote.ok),
        checkedAt: Number(remote && remote.checkedAt) || Date.now(),
        error: remote && remote.ok ? '' : String((remote && remote.error) || '无法检查最新版本'),
      }
      strataLatestCache = { at: Date.now(), value }
      return value
    })().finally(() => { strataLatestInflight = null })
    return strataLatestInflight
  }

  /**
   * 启动 Strata 更新后台任务（单飞）。马上返回；进度写入 strataUpdateInfo，
   * 面板通过 state.strataUpdate 轮询显示「是否在更新、到哪一步了」。
   *
   * 修复背景：原先 POST /strata/update 同步等更新结束（网络超时/下载/校验/试启动可长达
   * 数分钟），期间前端只有一条通用/误导的 pending 文案，刷新后状态丢失，用户不知道
   * 是否在更新、到了哪一步，也看不到更新进程输出的真实阶段。
   */
  function startStrataUpdate() {
    if (strataUpdating) return strataUpdating
    const startedAt = Date.now()
    strataUpdateInfo = {
      state: 'running', phase: 'starting', phaseLabel: '正在启动 Strata 更新…', percent: null, line: '',
      startedAt, updatedAt: startedAt, finishedAt: null, version: '', error: '', reason: '', exitCode: null, timedOut: false,
    }
    const task = updateStrata({
      dataRoot: cfg().dataRoot, strataExe: cfg().strataExe || '', mirror: cfg().updateMirror || '', log,
      onLine: (line) => {
        const prev = strataUpdateInfo || {}
        strataUpdateInfo = { ...prev, ...strataUpdateProgress(prev, line), state: 'running', updatedAt: Date.now() }
        log('Strata 更新：' + line)
      },
    }).then((r) => {
      const now = Date.now()
      const prev = strataUpdateInfo || {}
      if (r && r.ok) {
        strataUpdateInfo = {
          ...prev, state: 'done', phase: 'done',
          phaseLabel: r.version ? 'Strata 已更新到 ' + r.version : 'Strata 更新完成',
          percent: 100, updatedAt: now, finishedAt: now, version: r.version || '',
          error: '', reason: '', exitCode: 0, timedOut: false,
        }
      } else {
        const reason = (r && r.reason) || 'Strata 更新失败（原因未知）'
        strataUpdateInfo = {
          ...prev, state: 'error', phase: 'error', phaseLabel: 'Strata 更新失败', percent: null,
          updatedAt: now, finishedAt: now, version: (r && r.version) || '',
          error: reason, reason, exitCode: r && r.exitCode != null ? r.exitCode : null, timedOut: !!(r && r.timedOut),
        }
      }
      // 更新可能换掉 Strata 自身版本/组件：与旧版同步刷新探测缓存（失败信息仍留在 strataUpdateInfo）
      strataProbeCache = { at: 0, value: null }
      strataLatestCache = { at: 0, value: null }
      strataUpdateAvailability(true).catch(() => {})
      try { invalidateRuntimeCache() } catch { /* ignore */ }
      return r
    }).catch((e) => {
      const now = Date.now()
      const reason = 'Strata 更新异常：' + String((e && e.message) || e)
      strataUpdateInfo = {
        ...(strataUpdateInfo || {}), state: 'error', phase: 'error', phaseLabel: 'Strata 更新失败', percent: null,
        updatedAt: now, finishedAt: now, error: reason, reason,
      }
      log(reason)
      return { ok: false, version: '', reason }
    }).finally(() => {
      if (strataUpdating === task) strataUpdating = null
    })
    strataUpdating = task
    return task
  }

  /**
   * 1.9.120：Strata 后端变体的已安装状态 = 配置记录 ∪ components 里已落盘的引擎目录。
   * 这样升级前已经装好的引擎（如本机 q4_lite 的 hip-rx9070）也能在安装弹窗里显示「已安装」。
   */
  function detectStrataBackendsOnDisk() {
    const found = new Set()
    const root = strataComponentsDir(cfg().dataRoot || '')
    const re = /-(cuda|hip|sycl)(?:-|$)/i
    const walk = (dir, depth) => {
      if (depth > 6) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (!e || !e.isDirectory()) continue
        const m = re.exec(e.name)
        if (m) found.add('strata-' + m[1].toLowerCase())
        walk(path.join(dir, e.name), depth + 1)
      }
    }
    walk(root, 0)
    return found
  }

  /** 给探测结果挂上后端变体清单（供运行时安装/「安装其他版本」弹窗显示） */
  function strataVariantsView(probe) {
    if (!probe || typeof probe !== 'object') return probe
    const c = cfg()
    const installed = new Set(Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : [])
    for (const id of detectStrataBackendsOnDisk()) installed.add(id)
    return {
      ...probe,
      variants: STRATA_BACKEND_IDS.map((id) => ({
        id,
        backend: STRATA_VARIANT_BACKEND[id] || '',
        installed: installed.has(id),
        active: String(c.backendPref || '') === id,
      })),
    }
  }

  function cleanStrataVariant(value, required = false) {
    const v = String(value == null ? '' : value).trim()
    if (!v) {
      if (required) throw new ApiError(400, '缺少 Strata 版本（strata-cuda / strata-hip / strata-sycl）')
      return ''
    }
    if (!STRATA_BACKEND_IDS.includes(v)) throw new ApiError(400, '未知的 Strata 版本：' + v)
    return v
  }

  /**
   * 1.9.79：启动时把旧的「一版一目录」（`llamacpp-cuda-b12100`）整理成**固定目录**
   * （`llama-cuda/` + `.version`）。必须在 supervisor / 任何推理进程起来之前跑 ——
   * 迁移要 rename 目录，被占用的 exe 一定失败。失败只记日志，不影响启动。
   */
  try {
    const runtimeRoot = runtimesDir(cfg().dataRoot)
    migrateRuntimeLayout(runtimeRoot, {
      log,
      // 第三轮 storage：显式 runtimePaths / llamaExe 指向的旧构建不能被迁移清理删掉
      keep: [...Object.values(cfg().runtimePaths || {}), cfg().llamaExe],
    })
    /**
     * 迁移之后，配置里的 `runtimePaths[后端]` / `llamaExe` 可能还指着已经被搬走/删掉的
     * 旧目录（`llamacpp-cuda-b12100\llama-server.exe`）。不修正的话面板「配置路径」
     * 显示一个不存在的路径，用户以为坏了。这里只在**旧路径确实不存在**时才改，
     * 且优先用 `installed()` 的解析结果（固定目录）。
     */
    const c = cfg()
    const patch = {}
    for (const id of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
      const cur = String((c.runtimePaths || {})[id] || '')
      if (!cur || isFile(cur)) continue
      const exe = runtimeInstalled(runtimeRoot, id)
      if (exe) patch[id] = exe
    }
    if (Object.keys(patch).length) {
      saveConfig({ runtimePaths: { ...(c.runtimePaths || {}), ...patch } })
      log('运行时路径已指向固定目录：' + Object.keys(patch).join('、'))
    }
    if (c.llamaExe && !isFile(c.llamaExe)) {
      const be = String(c.backendPref || '').startsWith('llamacpp') ? c.backendPref : 'llamacpp-cuda'
      const exe = runtimeInstalled(runtimeRoot, be)
      if (exe) saveConfig({ llamaExe: exe })
    }
  } catch (e) { log('运行时目录整理失败：' + ((e && e.message) || e)) }

  /**
   * 1.9.79：模型目录按**格式**分类（用户要求）：`Mods/GGUF`、`Mods/FLM`、`Mods/ONNX`、`Mods/Strata`。
   *
   * 两件事，顺序不能反：
   *   1. 先把旧的 `Mods/<模型>/` 搬进 `Mods/GGUF/`、把 `runtimes/Strata/Strata-data` 搬到 `Mods/Strata`；
   *   2. 再改配置里的路径（`slots[].model` / `mmproj` / `args` / `pinned`），否则槽位会指向
   *      已经不存在的老路径 —— 面板上看到「模型缺失」，而文件明明在。
   * 幂等：已经在新布局下的路径 `rewriteModsPath()` 原样返回。
   */
  try {
    const moved = migrateModsLayout(cfg().dataRoot)
    if (moved.movedGguf.length) log('模型已按格式归位到 Mods/GGUF：' + moved.movedGguf.join('、'))
    if (moved.movedStrata) log('Strata 数据已归位到 Mods/Strata：' + moved.movedStrata)
    if (moved.failed.length) log('模型目录整理未完成：' + moved.failed.join('、'))
    const c0 = cfg()
    const nextSlots = (c0.slots || []).map((s) => {
      // 统一由 mods.resolveMovedModsPath 判断：旧文件仍在（搬迁失败/目标冲突）原样保留，
      // 已迁走才改到新布局。
      const model = resolveMovedModsPath(s.model, c0.dataRoot)
      const mmproj = resolveMovedModsPath(s.mmproj, c0.dataRoot)
      const args = Array.isArray(s.args) ? s.args.map((a) => resolveMovedModsPath(a, c0.dataRoot)) : s.args
      const changed = model !== s.model || mmproj !== s.mmproj
        || (Array.isArray(args) && args.some((a, i) => a !== s.args[i]))
      return changed ? { ...s, model, mmproj, args } : s
    })
    const nextPinned = Object.fromEntries(
      Object.entries(c0.pinned || {}).map(([k, v]) => [k, resolveMovedModsPath(v, c0.dataRoot)]),
    )
    const patch = {}
    if (nextSlots.some((s, i) => s !== (c0.slots || [])[i])) patch.slots = nextSlots
    if (JSON.stringify(nextPinned) !== JSON.stringify(c0.pinned || {})) patch.pinned = nextPinned
    if (Object.keys(patch).length) {
      saveConfig(patch)
      log('配置里的模型路径已按新布局改写（' + Object.keys(patch).join('、') + '）')
    }
  } catch (e) { log('模型目录整理失败：' + ((e && e.message) || e)) }

  svc = new BackendService({
    root: cfg().dataRoot,
    pref: cfg().backendPref || 'auto',
    flmExe: cfg().flmExe || (isFile(cfg().exePath) ? cfg().exePath : ''),
    log,
    /**
     * 1.9.44 修 D-1：探测时也带上设备绑定，否则会出现
     * 「面板说 Vulkan0 可用 → 启动时因绑定越界而 (none)」。
     * 用函数而不是值：用户在面板改了绑定后不需要重启插件。
     */
    deviceBindingFor: (backend) => bindingEnv(backend, (cfg().deviceBinding || {})[backend]),
    /**
     * 1.9.44 修 D-4：设备探测必须走和真正启动时**同一套 exe 解析**。
     *
     * 真实故障（本机 ROCm 适配）：
     *   runtimes 下同时存在
     *     llamacpp-rocm-b12125   官方构建，缺 HSA 运行时 → --list-devices 返回 (none)
     *     llamacpp-rocm-b1367    lemonade 构建，自带完整 ROCm 运行时 → 识别 ROCm0
     *   而 `installed()` 按目录名 build 号纯数字降序挑（12125 > 1367），
     *   于是**探测**永远选官方那个 → 报「该后端没有可用 GPU 设备」，
     *   而**推理**走 `exeForSlot`（看 runtimePaths）用的是能用的那个。
     *   两边自相矛盾，用户配好 runtimePaths 也无济于事。
     *
     * 这里复用与 `exeForSlot` 完全相同的优先级规则，避免第三份实现漂移：
     *   显式 runtimePaths[backend]（文件存在）→ llamaExe（同后端且文件存在）→ ''（交给 installed 扫描）
     * 传函数而不是值：用户在面板改了 runtimePaths 后无需重启插件即可生效。
     */
    executableFor: (backend) => {
      try {
        const c = cfg()
        const be = String(backend || '')
        if (!be.startsWith('llamacpp')) return ''
        const fromPaths = c.runtimePaths?.[be]
        if (isFile(fromPaths)) return fromPaths
        return ''
      } catch { return '' }
    },
  })

  /* --------------------------- 2.5 运行时快照缓存（1.6.0 性能修复） */

  // 面板每 3 秒轮询 GET state，而 state 里两件重活以前每次都要重跑：
  //   1. `detectHardware()`：一次 PowerShell，本机实测 1.8–4.7s → 交给 BackendService 内部
  //      10 分钟 TTL 缓存（svc.hardware()/inspect()）；显式刷新只走 POST resolve 与 health/refresh。
  //   2. `flm.exe list`（本机 75–95ms）+ mods 扫盘 → 这里 30 秒 TTL + 事件失效。
  // 失效点覆盖"刚下载/刚删除模型后第一次 state 必须已是新值"：downloadModel / deleteModel /
  // migrateFlm / detectFlm / runtime 安装删除 / dataRoot·exe 配置变化 / health refresh / POST resolve。
  /**
   * 1.9.54：CPU 核心数（面板滑块用）。
   *
   * 物理核数按 cpu model 去重估算：`os.cpus()` 每个**逻辑**核一条，
   * 同型号的重复条目数就是每核线程数，logical / 每核线程数 = 物理核数。
   * 拿不准时退回 logical（宁可多给一格，也不把用户卡在错误的窄范围里）。
   */
  const cpuInfo = () => {
    try {
      const list = os.cpus() || []
      const logical = list.length
      if (!logical) return { logical: 0, physical: 0 }
      /**
       * 1.9.73 修 P1-6：**不要再从 os.cpus() 猜「每核线程数」**。
       *
       * 旧写法把「同型号 CPU 出现了几次」当成每核线程数：
       *   把 model `"AMD Ryzen 9 9950X3D 16-Core Processor"` 去重计数
       *   → 只有一个型号 → perCore = list.length = 32
       *   → physical = 32 / 32 = 1
       * 本机 32 逻辑核被算成 1 个物理核，面板「CPU 线程数」滑块的
       * 取值范围就成了 1..1（滑块被彻底锁死，用户什么也调不了）。
       *
       * 根因：os.cpus() 里**每个逻辑核一条**，但 model 字符串是同一型号，
       * 「同型号出现 N 次」= N 个逻辑核，与 SMT 倍数毫无关系。
       *
       * 现在：physical 需要操作系统级信息（Node 拿不到可靠的物理核数），
       * 所以**不再假装知道**，直接以逻辑核数作为上限返回。
       * 语义上 physical 在这里的用途只是「线程数滑块的上界」，
       * 逻辑核数是**安全上界**（llama.cpp 允许 --threads 超过物理核，
       * 只是会超订，不该由插件替用户封锁）。
       */
      const physical = logical
      return { logical, physical }
    } catch {
      return { logical: 0, physical: 0 }
    }
  }
  const MODELS_CACHE_MS = 30000
  const modelsCache = createCached(async () => {
    const flm = await listFlmInstalled({ flmExe: cfg().flmExe || cfg().exePath, backend: svc }).catch(() => [])
    return { flm, gguf: svc.listModels(), strata: listStrataModels(cfg()) }
  }, { ttlMs: MODELS_CACHE_MS, label: 'models' })
  /** 模型快照（带缓存）；`modelsSnapshot({ force: true })` 强制重扫 */
  const modelsSnapshot = (opts) => modelsCache.get(opts || {})

  /**
   * 1.9.56：**state 的慢数据层（stale-while-revalidate）**。
   *
   * ## 用户报的问题
   *
   * 「每次点开插件都要等一段时间读取数据」。
   *
   * ## 实测出来的两个原因
   *
   * ① `detectHardware()` **一次 3.5 秒**（Windows 上一条很重的 CIM + PnP + 注册表
   *    PowerShell 脚本）。而 `GET state` 是**同步 await** 它的，所以用户点开面板
   *    就是要盯着空白等 3.5–4 秒。
   *
   * ② 三个数据源原来是**串行 await**：
   *      const models = await modelsSnapshot()   // 扫盘 + spawn flm list
   *      const health = await probe.health()     // 内部又自己跑一次 detectHardware
   *      const backends = await svc.inspect()    // svc 自己再跑一次 detectHardware
   *    总耗时 = 三者之和；而且 probe 与 svc 各自探测硬件，等于**同一件事做了两遍**。
   *
   * ## 这里的做法
   *
   * - **并行**取三者（它们互不依赖），冷启动耗时从「和」变成「最大者」；
   * - 三者结果缓存在 `slowState` 里，**过期也照常返回旧值**，同时在后台刷新。
   *   面板每 3 秒轮询，所以「最多旧 3 秒」对用户完全无感，但**不用再等**。
   * - 只有**进程刚启动、一次都没加载过**时才同步等待（那时没有旧值可用）。
   *
   * ## 为什么不像 modelsCache 那样用 createCached
   *
   * 因为这里缓存的是**三个不同 TTL 语义的对象**（模型 30s / 健康 30s / 硬件 10min），
   * 而且必须**一起返回**给同一个 state。用一个外层 SWR 统一包住最省事，
   * 也不会出现「模型是新的、硬件是旧的」这种字段级撕裂。
   */
  const SLOW_STATE_TTL_MS = 2500
  const slowState = { models: null, health: null, backends: null, at: 0, dirty: false, inflight: null }

  const loadSlowState = async () => {
    const [models, health, backends] = await Promise.all([
      modelsSnapshot().catch(() => ({ flm: [], gguf: [], strata: [] })),
      probe.health().catch(() => ({ ok: false, items: [] })),
      svc.inspect().catch(() => null),
    ])
    slowState.models = models
    slowState.health = health
    slowState.backends = backends
    slowState.at = Date.now()
    slowState.dirty = false
    return slowState
  }

  /** 后台刷新（同一时刻只跑一个，避免 3 秒轮询叠出多个 PowerShell） */
  const refreshSlowStateInBackground = () => {
    if (slowState.inflight) return slowState.inflight
    slowState.inflight = loadSlowState()
      // 后台失败不改状态：旧值继续可用，下一次轮询还会再试
      .catch(() => slowState)
      .finally(() => { slowState.inflight = null })
    return slowState.inflight
  }

  /** 取慢数据：热路径立刻返回（可能略旧），冷启动才同步等 */
  const slowStateFor = async () => {
    // 一次都没加载过 → 没有旧值可给，只能等
    if (!slowState.at) return loadSlowState()
    const expired = slowState.dirty || (Date.now() - slowState.at >= SLOW_STATE_TTL_MS)
    if (expired) refreshSlowStateInBackground()
    return slowState
  }

  /**
   * 1.9.56：**插件加载就预热**，不要等用户点开面板才现算。
   *
   * 这是解决「点开插件要等」最直接的一招：慢的那部分（硬件探测 3.5 秒、
   * 健康自检、模型清单）在 DSH 启动、插件装配完的那一刻就开始跑，
   * 用户真正点开面板时（通常几十秒后）缓存早就是热的。
   *
   * 三条纪律：
   *   ① 用 `setTimeout(..., 0)` 推迟到当前 tick 之后 ——
   *      绝不能在 `apply()` 里同步 await，那会把 DSH 自己的启动拖慢；
   *   ② 失败只记日志，**不影响插件可用性**（面板打开时还会自己重试一次）；
   *   ③ 同一时刻只跑一个（`inflight` 守卫），重复调用是空操作。
   */
  const warmStateInBackground = () => {
    setTimeout(() => {
      try { refreshSlowStateInBackground() } catch { /* ignore */ }
    }, 0)
  }

  /**
   * 事件失效：模型清单 + 硬件探测 + probe 的 health 缓存一起作废（下一次读必然重算）。
   *
   * 1.9.56：这里额外把慢数据层标脏并**立刻**在后台重算。
   * 目的：用户点了「删除模型/安装运行时」之后，下一次轮询（≤3 秒）就能看到新结果，
   * 而不是等他下一次手点刷新。这也是「刚下载/刚删除模型后 state 必须反映」这条
   * 契约的实现方式——用**后台提前算**换掉**前台阻塞**。
   */
  const invalidateRuntimeCache = () => {
    try { modelsCache.invalidate() } catch { /* ignore */ }
    try { svc && svc.invalidateHardware && svc.invalidateHardware() } catch { /* ignore */ }
    try { probe && probe.invalidate && probe.invalidate() } catch { /* ignore */ }
    try {
      slowState.dirty = true
      // 已经有过一次成功加载 → 立刻在后台重算；否则等第一次 state 自己来
      if (slowState.at) refreshSlowStateInBackground()
    } catch { /* ignore */ }
    /**
     * 1.9.31：配置变了就把 router 的 INI 也重写一遍。
     *
     * 为什么必须在这里做：
     * `router-models.ini` 唯一的写点是 `presetForRouter`，
     * 而它**只在 `_ensureRouter` 里被调用**——也就是说只有 router
     * 真的重建时才刷新。如果 router 一直「看起来活着」，INI 就永远不更新。
     *
     * 实测踩到的坑（对端 192.168.1.3）：
     *   09:48  INI 写成 [Ling-...#2]（当时 translate 槽位的 alias 还是 Ling）
     *   09:57  用户把 alias 改成 translate，配置正确了
     *   10:02  INI 仍是 09:48 的旧内容 → router 按旧清单加载 → 模型全 502
     *
     * 配置已经改对了，文件却没跟着变——这种「配置和生效文件不同步」
     * 的故障最难查，因为两边单独看都是对的。
     *
     * 这里主动写一次，保证「配置改了，INI 就一定是新的」。
     * router 是否重启仍由 `presetSignature` 决定，不影响正在跑的进程。
     */
    try { refreshRouterPreset() } catch { /* ignore */ }
  }

  /**
   * 1.9.31：router INI 的唯一生成器（供 supervisor 钩子和主动刷新共用）。
   *
   * 抽成独立函数而不是只写在 opts 字面量里，是因为配置变更时
   * 需要主动重写 INI（见 `refreshRouterPreset`），不能再等 router 重建。
   */
  const routerPresetFor = (backend, slots) => {
    /**
     * 1.9.101：**router 模式也要做 MoE 自动分层**。
     *
     * `_applyMoeAuto` 只在 supervisor 的单进程 `_spawn` 路径里调用；router 模式的
     * 模型加载参数来自这份 INI，之前完全没注入 → 33.5GB 的 Qwen4 在 16GB 卡上
     * 按模板的 `-ngl all` 加载必然 OOM，报「failed to load」。
     * 这里对每个槽位复用同一份 plan（显存预算 → --n-cpu-moe N），写进 INI 段。
     */
    const prepared = Array.isArray(slots)
      ? slots.map((slot) => {
        try {
          if (!sup || typeof sup._applyMoeAuto !== 'function') return slot
          const args = Array.isArray(slot.args) ? slot.args.slice() : []
          // 1.9.103：router 模式用稳定预算（总量 - 预留），否则每来一个别的模型
          // 都会把 n-cpu-moe 重算得更保守 → INI 变 → router 重启 → 卸载在场模型。
          sup._applyMoeAuto(slot, args, { stableBudget: true })
          return args.length === (slot.args || []).length ? slot : { ...slot, args }
        } catch { return slot }
      })
      : slots
    // 投影逻辑见模块级 routerSlotProjection()（抽出来是为了能被测试穿过）
    const built = writeRouterPreset(cfg().dataRoot, prepared.map(routerSlotProjection))
    /**
     * signature 用于判断「router 是否必须重启」。
     *
     * 1.9.73 修 P1-4：**必须包含 INI 内容，不能只含「槽位 id + 段名」**。
     *
     * 事故现场：用户改「启动参数」（preset 里的 temperature / ctx-size /
     * n-gpu-layers / flash-attn，或者 mmproj、embedding 开关）→ 配置保存成功、
     * `refreshRouterPreset()` 也把磁盘 INI 重写了（1.9.31 的修复）→
     * 但段名没变 → **signature 完全一样** → `_ensureRouter` 认为「清单没变」
     * 复用旧进程 → 磁盘 INI 是新的、活着的进程仍用旧参数 → 用户看到
     * 「已保存、已回收、重试仍无反应」。
     *
     * 这些参数（尤其 mmproj / embeddings / -ngl）都是**启动期**参数，
     * 只有重启进程才生效。所以 signature 必须能反映内容变化。
     * 实现见模块级 buildRouterSignature()（抽出来是为了能被测试直接断言）。
     */
    return {
      presetFile: built.path,
      sections: built.sections,
      signature: buildRouterSignature(backend, built),
    }
  }

  /**
   * 用当前配置重写 router INI（不启动、不重启任何进程）。
   *
   * 只处理 llama.cpp 系：其它后端没有 router，也没有这个 INI。
   */
  const refreshRouterPreset = () => {
    const c = typeof cfg === 'function' ? cfg() : null
    if (!c) return null
    const backend = String(c.backendPref || '')
    if (!backend.startsWith('llamacpp')) return null
    /**
     * 1.9.73 修（与 P1-2 同源的第二处口径不一致）：**这里不能过滤 `llm === false`**。
     *
     * `_ensureRouter` 用的 `_routerGroups()` 只跳过 `enabled === false`，
     * **embedding 槽位（llm=false / embed=true）是要进 INI 的**——线上
     * router-models.ini 里就有 `[memory]` + `embeddings = true`。
     * 而这里的过滤更严，会把 memory 段整个漏掉：配置文件一保存，
     * 磁盘上的 INI 就少了那个段（而 router 里还在用它）。
     *
     * 后果不是立刻炸，而是**两个写点写出两份不同的 INI**：
     * 谁后写谁算数，排查时「文件里怎么没有 memory」会让人怀疑到别的地方去。
     * 现在与 _routerGroups 保持同一口径：只跳过显式停用的槽位。
     */
    /**
     * 1.9.79 修：这里必须用与 `_ensureRouter()` **同一份槽位投影**。
     *
     * 原来直接用原始配置槽位（`c.slots`），而 supervisor 用的是 `project()` 之后的
     * 槽位：project 会给缺 alias 的 llama 槽位补上 `role`（inference.mjs 的 fallbackName），
     * 段名于是变成 role；原始配置里 alias 还是空 → 段名退化成 `slot.id`。
     * 两个写点对同一个 INI 算出**不同的段名**：
     *   - 配置保存时 refreshRouterPreset 写一份（段名 = id）；
     *   - router 启动时 _ensureRouter 写另一份（段名 = role）；
     * 谁后写谁算数。撞上 spawn 与读 INI 之间的窗口，router 注册的是 A，
     * supervisor 记的 routerModel 是 B → 每个请求都 `model not found`，
     * 而 ensure 因为 ready 短路永不重建，面板还是一片绿。
     *
     * 用 project() 统一口径即可（inference 还没装配时退回原始配置，不影响早期调用）。
     */
    const projected = (inference && typeof inference.project === 'function')
      ? inference.project(c)
      : (c.slots || [])
    const slots = projected.filter((s) => s.backend === backend && s.enabled !== false)
    if (!slots.length) return null
    return routerPresetFor(backend, slots)
  }

  const readBody = (req) => new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    req.on('data', (c) => {
      if (settled || tooLarge) return
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c))
      bytes += buf.length
      // 审计 R-17 / R2-01：旧 /npu/config 与面板层统一用 Buffer 拼接、按字节限 2 MB；
      // 超限不能当空 body，也不能按 chunk 转字符串破坏中文。
      if (bytes > 2 * 1024 * 1024) { chunks.length = 0; tooLarge = true; return }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (tooLarge) return finish({ __tooLarge: true })
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return finish(null)
      try { finish(JSON.parse(raw)) } catch { finish({ __invalid: true }) }
    })
    req.on('aborted', () => finish({ __invalid: true, __error: '请求体读取中断' }))
    req.on('error', () => finish({ __invalid: true, __error: '请求体读取失败' }))
  })
  const sendJson = (res, code, payload) => {
    if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    try { res.end(JSON.stringify(payload)) } catch { /* ignore */ }
  }

  /** 旧 `/npu/*` 兼容：/npu/config 保持 0.13.0 的「扁平配置」形状，其余走唯一路由表 */
  const legacyRoute = (req, res) => {
    const p = String((req && req.url) || '').split('?')[0]
    if (p === '/npu/status' || !p.startsWith('/npu/')) return false
    const method = String((req && req.method) || 'GET').toUpperCase()
    const raw = p.slice('/npu/'.length).replace(/\/+$/, '')
    if (!LEGACY_ALLOW.has(raw)) {
      sendJson(res, 404, { ok: false, error: { message: `unknown legacy endpoint: /npu/${raw}` } })
      return true
    }
    if (p === '/npu/config') {
      const flat = () => publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version })
      if (method === 'GET') { sendJson(res, 200, flat()); return true }
      readBody(req).then(async (body) => {
        try {
          if (body && body.__tooLarge) { sendJson(res, 413, { ok: false, error: { message: '请求体超过 2 MB 上限，拒绝执行' } }); return }
          if (body && body.__invalid) { sendJson(res, 400, { ok: false, error: { message: body.__error || 'invalid json body' } }); return }
          const patchBody = body && typeof body.patch === 'object' ? body.patch : body
          // 审计 1.6.0：旧别名写以前直接 `saveConfig()`，绕过 inference.configure() ——
          // 没有 baseRev 乐观并发校验，也不会在改 exePath/dataRoot/runtimePaths/OGA 时
          // 清运行库校验缓存 + 回收已加载引擎（运行中的进程会继续用旧可执行文件）。
          // 现在统一走与面板相同的配置事务；返回值仍是 0.13.0 的扁平形状。
          await handlers.saveConfig({ patch: patchBody || {} }, req)
          sendJson(res, 200, flat())
        } catch (e) {
          sendJson(res, Number(e && e.status) || 400, { ok: false, error: { message: String((e && e.message) || e) } })
        }
      })
      return true
    }
    if (!panel) { sendJson(res, 503, { ok: false, error: { message: '面板尚未就绪' } }); return true }
    panel.handleLegacy(req, res).then((handled) => {
      if (!handled) sendJson(res, 404, { ok: false, error: { message: 'unknown endpoint' } })
    }).catch((e) => sendJson(res, 500, { ok: false, error: { message: String((e && e.message) || e) } }))
    return true
  }

  sup = new NpuSupervisor({
    exePath: cfg().exePath,
    koffiPath: patch.koffiPath,
    slots: activeSlots(cfg()),
    runtimeEnabled: cfg().runtimeEnabled !== false,
    beforeEnsure: (slot) => inference.beforeEnsure(slot),
    /**
     * 1.9.44 修 C-3：llama.cpp 槽位额外注入 `LLAMA_ARG_LOG_VERBOSITY=4`。
     *
     * 默认 verbosity=3 时不打印 `load_tensors: offloaded N/N layers to GPU`
     * 与 `using device CUDA0 ...`，而 `parseDeviceEvidence()` 只认这些行，
     * 导致面板「实际落卡」永远是未知。实测默认级别 grep 命中 0 条，
     * 设为 4 后命中 4 条。
     *
     * 放在这里而不是 `inference.envForSlot` 里：那个函数有明确的
     * 「无绑定 → {}」契约（测试守着，属安全相关行为），不该为可观测性放宽。
     */
    envForSlot: (slot) => withEvidenceEnv(slot && slot.backend, inference.envForSlot(slot)),
    cwdForSlot: (slot) => inference.cwdForSlot(slot),
    frontPort: Number(cfg().frontPort) || 0,
    bindHost: cfg().bindHost || '127.0.0.1',
    apiToken: cfg().apiToken || '',
    readyTimeoutSec: Number(cfg().readyTimeoutSec) || 180,
    /**
     * 1.9.41：把当前 llama.cpp 构建号告诉 supervisor。
     *
     * 用途只有一个：模型加载失败时判断是不是「运行时不支持这个架构」，
     * 并在报错里直接给出需要的版本号。
     *
     * 对端血泪：vision 槽位长期 500 `model name=vision failed to load`，
     * 真因是 `unknown model architecture: 'lfm3'`（LFM3 需要 b11960+，
     * 对端跑 b11871）。用户只能自己跑 llama-server 才知道。
     *
     * 传函数而不是值：升级运行时后不需要重启插件就能拿到新值。
     *
     * 1.9.44 修 R-1：**必须按后端取号**。
     *   旧实现扫 `runtimes` 下所有 `llamacpp-*-b*` 取最大值，不分后端。
     *   本机真实目录（cuda-b11871 / cuda-b12100 / vulkan-b12069 / vulkan-b12110）
     *   下返回 b12110，而 CUDA 槽位实际跑的是 b11871 →
     *   `explainLoadFailure` 误判「版本够新，不是版本问题」，
     *   把真正的根因（CUDA 构建太旧、不认 lfm3）反向否定掉。
     *   现在优先按 `runtimePaths[backend]` 的 exe 路径反推，
     *   退回按后端扫目录；都拿不到时给 0（「不知道」），绝不跨后端猜。
     */
    llamaBuildFn: (backend) => {
      try {
        const c = cfg()
        const id = String(backend || c.backendPref || '').trim()
        if (!id.startsWith('llamacpp')) return 0
        // 1) 最准：配置里指向的 exe 路径就说明了实际在跑哪个构建
        const fromPath = buildOfExePath(c.runtimePaths?.[id] || (id === c.backendPref ? c.llamaExe : ''))
        if (fromPath) return Number(fromPath.replace(/^b/i, '')) || 0
        // 2) 退路：该后端自己的安装目录
        const root = String(c.dataRoot || '')
        const own = installedBuildOfBackend(runtimesDir(root), id) ||
          installedBuildOfBackend(frameworksDir(root), id)
        if (own) return Number(own.replace(/^b/i, '')) || 0
        // 3) 真不知道 → 0（explainLoadFailure 对 0 走更谨慎的措辞）
        return 0
      } catch { return 0 }
    },
    log,
    extraRoute: legacyRoute,
    // 审计 PA-02：CORS 只认本插件自己的 origin（loopback / 绑定网卡），不再反射任意 Origin
    allowedOrigins: frontOrigins,
    // 审计 R-15：混合推理（第五框架）接入真实请求路径；hybrid 装配后替换实现
    /**
     * 1.9.44 修 D-7：这里原来引用 `tryHybridHandler`，但该函数在 1.6.0 的
     * 死代码清理中已被**删除**（见本文件 L112 的注释），只留下这处悬空引用。
     *
     * 后果：每次走代理请求都抛 `ReferenceError: tryHybridHandler is not defined`，
     * 被外层 catch 兜住后「回退直连」——功能上能跑，但每个请求都在日志里刷
     * 「hybrid 钩子异常，回退直连」，把真正的错误淹没掉。实测一次预热就刷 4 条。
     *
     * 请求级混合推理（第五框架）已在 1.5.0 退役，这个钩子本就应该恒返回 false。
     * 改成显式返回 false，行为与设计一致，且不再产生噪音日志。
     */
    tryHybrid: () => false,
    // 审计 PA-11：启动参数文件在生产从未接线；这里把模板接到 spawn 前
    /**
     * 1.9.78：Strata 槽位**不 spawn 任何进程**，所以没有启动参数可言。
     * 必须在这里短路：argsForSlot() 按 backend 前缀判断框架，而 'strata'
     * 不在任何前缀里 → 会落回 flm 模板，拼出一串 flm serve 参数。
     * 虽然 external 分支根本不读它们，但面板/排障会把这份参数当真。
     */
    argsFor: (slot) => isStrataBackend(slot.backend) ? []
      : slot.backend === 'amd-hybrid' ? slot.args
        : argsForSlot(cfg().dataRoot)(slot),
    // 1.9.78：外部托管服务（Strata）。supervisor 在 ensure/_kill/status 里按它分流。
    externalService: strataSvc,
    /** 1.9.82：KV 策略默认值要用数据根（落盘目录 <dataRoot>/.cache/kv） */
    dataRoot: () => cfg().dataRoot,
    /**
     * 1.9.82：懒加载 / 显存策略。传函数而不是快照：面板改完设置立刻生效，
     * 不用等 supervisor 重建。
     */
    lazyLoad: () => (cfg() && cfg().lazyLoad) || {},
    // 每个槽位按 backend 取自己的可执行文件：FLM 走 flm.exe，llama.cpp 槽位走 llama-server.exe
    exeForSlot: (s) => {
      if (s.exePath) return s.exePath
      const c = inference ? inference.current() : cfg()
      if (s.backend === 'amd-hybrid') return c.oga.pythonExe
      /**
       * 1.9.78：Strata 槽位不 spawn 进程，这个返回值只用于面板显示「走哪个 Strata」。
       * 不加这个分支的话会落到最后一行（返回 flm.exe），面板就会把一个
       * 正在跑 Qwen4 的 Strata 槽位显示成 flm —— 排障时的错误线索比没有更糟。
       */
      if (isStrataBackend(s.backend)) return resolveStrataLauncher(c.strataExe || '')?.python || ''
      /**
       * 1.9.44 修 R-1：与 `lib/inference.mjs` 的 `executable()` 保持**同一套优先级**。
       *
       * 这两处必须一致，否则「面板显示用 b12100、实际 spawn b11871」这种
       * 最难受的错位又会出现。规则：用户显式填的 `llamaExe`（且同后端、文件存在）优先，
       * 然后才是 `runtimePaths[backend]`，最后自动探测。
       *
       * 复现现场：runtimePaths.cuda=b11871（旧，不认 lfm3）、llamaExe=b12100（新）。
       * 旧写法让 4 个 CUDA 槽位全走 b11871 → vision 加载 LFM3 直接
       * `unknown model architecture: 'lfm3'` exit 1。
       */
      if (String(s.backend || 'flm').startsWith('llamacpp')) {
        const be = String(s.backend)
        /**
         * 1.9.79：目录改成固定名（`runtimes/llama-cuda/`）之后，原来的「从路径名判断
         * 后端」那套正则（`llamacpp-cuda-b12100`）在固定目录上失效了。两件事一起修：
         *
         *   1. 后端识别同时认新旧两种目录名；
         *   2. **配置里的路径可能已经不存在**（目录刚被迁移走）—— 此时必须回落到
         *      `installed()` 的解析结果，否则 spawn 一个不存在的 exe，报错还很难懂。
         */
        const backendOfPath = (p) => {
          const norm = String(p || '').replace(/\\/g, '/')
          const oldStyle = /llamacpp-([a-z]+)-b\d+/i.exec(norm)
          if (oldStyle) return 'llamacpp-' + oldStyle[1].toLowerCase()
          const fixedStyle = /\/runtimes\/llama-(cuda|rocm|vulkan)\//i.exec(norm)
          if (fixedStyle) return 'llamacpp-' + fixedStyle[1].toLowerCase()
          return ''
        }
        const fromPaths = c.runtimePaths?.[be]
        if (isFile(fromPaths)) return fromPaths
        if (isFile(c.llamaExe) && backendOfPath(c.llamaExe) === be) return c.llamaExe
        const auto = runtimeInstalled(runtimesDir(c.dataRoot || ''), be)
        if (auto) return auto
        return fromPaths || c.llamaExe || ''
      }
      return c.runtimePaths?.flm || c.flmExe || c.exePath || ''
    },
    env: (() => {
      const c = cfg()
      return c.dataRoot ? { FLM_MODEL_PATH: flmModelsDir(c.dataRoot) } : {}
    })(),
    // 1.8.0：从 llama.cpp stderr 尾巴解析「实际落卡」；解析函数在 lib/devices.mjs（纯函数，可单测）。
    parseEvidence: (text) => parseDeviceEvidence(text),
    /**
     * 1.9.20：llama.cpp 走 router 模式。
     *
     * 用户指出「llama 可以同时加载多个模型」，实测确认后要求彻底改造。
     * router 是 llama.cpp 自带的调度器：一个进程占一个端口做统一入口，
     * 每个被请求的模型另起子进程，按 --models-max / --models-memory-margin 做 LRU。
     *
     * 这里只提供两个钩子：怎么生成模型清单（INI）、怎么拼启动参数。
     * 进程生命周期、就绪探测、回收都在 supervisor 里（与单进程路径共用同一套约束）。
     *
     * 为什么用 --models-preset 的 INI 而不是 --models-dir：
     *   1. 模型可能分散在多个目录（dataRoot\mods\llamacpp 与用户自己的模型目录），
     *      --models-dir 只能给一个；
     *   2. INI 能按模型单独设 ctx-size / n-gpu-layers（实测生效），
     *      这样 router 模式不会牺牲「每个模型独立调参」的能力。
     */
    presetForRouter: (backend, slots) => routerPresetFor(backend, slots),
    routerArgsFor: (backend, { presetFile, port, slots }) => {
      const c = cfg()
      const list = Array.isArray(slots) ? slots : []
      /**
       * 1.9.44 修 AD-3：默认值从「危险」改成「安全」，并让 0 能被显式表达。
       *
       * 旧默认：`maxModels = Math.max(2, list.length)`、`margin = 0`
       *   → 有几个槽位就允许几个模型同时驻留，且完全没有显存余量。
       *   实测（本机 16GB / 4×3.8GB Ling 模型）：峰值 **16083/16384 MiB = 98.2%**，
       *   4 个请求全部 200，**零告警、不驱逐** —— 再来一个大点的模型就是 OOM。
       *
       * 新默认：
       *   maxModels 仍跟随槽位数（用户显式点「同时加载」时不该被限制），
       *   但**给一份固定的显存余量**，让 llama.cpp 在新模型装不下时按 LRU 驱逐，
       *   而不是一头撞到 OOM。余量按典型 CUDA/计算缓冲区留 1.5GB。
       *
       * 兼容性：显式写 `routerMemoryMarginMB: 0` 仍然表示「关闭」（尊重用户选择），
       * 只有「没配」才用默认值 —— 用 `!== undefined && !== null && !== ''` 判断，
       * 不能用 `||`（那样 0 会被当成没配）。
       */
      const rawMax = c.routerMaxModels
      const maxModels = (rawMax !== undefined && rawMax !== null && rawMax !== '')
        ? (Number(rawMax) || 0)
        : Math.max(2, list.length)
      const rawMargin = c.routerMemoryMarginMB
      const margin = (rawMargin !== undefined && rawMargin !== null && rawMargin !== '')
        ? (Number(rawMargin) || 0)
        : DEFAULT_ROUTER_MEMORY_MARGIN_MB
      const args = routerArgs({ presetFile, port, modelsMax: maxModels, memoryMarginMB: margin })
      // 启动参数文件里的全局参数也带上（如 --threads / --flash-attn），
      // 但排除 router 自己管的几个，避免冲突
      try {
        const extra = argsForSlot(c.dataRoot)(list[0]) || []
        for (const a of filterRouterGlobalArgs(extra)) args.push(a)
      } catch { /* 参数文件坏了不影响 router 起来 */ }
      return args
    },
  })

  /**
   * 1.9.77 修 G1：supervisor 就绪后立刻把 npu 句柄提供出去。
   *
   * 放在这里而不是 apply 的最开头：服务对象的取值全靠 `sup`，
   * 早于它 provide 会拿到空地址；但又不能晚到面板/工具已经挂载之后，
   * 否则消费者第一次拿到的仍是空值。
   */
  provideNpuService()

  /* --------------------------------------------------------- 3. 探测 / 第五框架 */

  // AMD OGA executes one optimized ONNX model across NPU/iGPU. It is a normal
  // supervised worker, never a router between unrelated FLM and GGUF models.
  hybrid = { status: () => ({ enabled: selectedBackend(cfg()) === 'amd-hybrid', mode: 'oga', framework: 'onnxruntime-genai', ready: sup.status().slots.some((s) => s.backend === 'amd-hybrid' && s.ready) }) }

  probe = createProbe({
    configFile: () => configFile,
    getConfig: cfg,
    getBackend: () => svc,
    getSupervisor: () => sup,
    getLogFile: () => log.file(),
    getHybrid: () => hybrid,
    getPanelMounted: () => panelMounted,
    getSecurity: () => securitySnapshot(),
    getConfigDrift: () => (typeof store.drift === 'function' ? store.drift() : (store.drift || [])),
    // 1.6.0：health 复用 state 用的模型缓存，避免一次 health 再 spawn 一次 `flm list`。
    getModels: () => modelsSnapshot(),
    /**
     * 1.9.56：health 复用 **svc 的硬件探测**，不再自己起一次 PowerShell。
     *
     * 原来 probe 内部 `const detect = opts.detect || (() => detectHardware(...))`，
     * 而 svc 也有一份自己的硬件缓存 —— 两条路各起一次 `detectHardware()`，
     * 本机实测每次 **3.5 秒**。也就是说打开一次面板可能连起两次 PowerShell。
     *
     * 注入后两者共享同一份缓存（`svc.hardware()` 会落盘 + 后台 SWR），
     * 一次进程生命周期内通常只探测一次。
     *
     * 注意用 thunk：`svc` 在这行之后才完成装配，直接引用会拿到 undefined。
     */
    detect: () => svc.hardware(),
    // 1.9.14：核显显存来自 dxdiag（慢，有缓存）。「重新探测」要能刷新它，
    // 否则用户改了 BIOS 显存分配后点重新探测也看不到变化。
    invalidateDetect: () => { try { invalidateDxdiagVram(cfg().dataRoot) } catch { /* ignore */ } },
  })

  /**
   * 1.9.19：实时负载采集器。
   * 侧边栏图标每 2s 读一次；全空闲时不起子进程，有负载才问硬件。
   * 失败只降级不抛错——负载显示坏掉不该影响面板和自检。
   */
  loadMonitor = createLoadMonitor({ log })

  /* -------------------------------------------------------------- 4. provider */

  providerMgr = createProviderManager({
    ctx,
    getConfig: () => ({ ...cfg(), slots: activeSlots(cfg()) }),
    /**
     * 1.9.77 修 G0：provider adapter 走 **loopback**，不走 LAN IP。
     *
     * 旧实现直接给 `sup.frontURL`，绑 LAN 时就是 `http://192.168.x.x:47300/v1`，
     * 于是「拔网线 / 换网段 / 开热点」会让 DSH 自己的模型选择器一起失联——
     * 明明模型就在本机。双栈之后 loopback 那条永远在，改用它。
     * 只绑 loopback 时两者完全相同，行为不变。
     */
    getBaseURL: () => {
      try {
        const urls = sup && sup.frontURLs
        return String((urls && urls.loopback) || (sup && sup.frontURL) || '')
      } catch { return '' }
    },
    log,
  })

  /* -------------------------------------------------------------- 5. 框架更新 */

  updater = createUpdateCenter({
    dataRoot: cfg().dataRoot,
    log,
    getFlmExe: () => cfg().flmExe || cfg().exePath,
    getMirror: () => cfg().updateMirror || '',
    getBackendPref: () => cfg().backendPref || '',
    // 1.9.8：统一传硬件探测结果，**不再由这里单独判断「有没有 NPU」**。
    // 哪些后端/框架在本机可用，统一由 policy.mjs 的后端注册表决定——
    // 与 planBackends（选型链）、面板设备绑定共用同一套规则。
    // 之前这里是 `getHasNpu`，等于在更新模块里第二份实现硬件判断，容易和 planBackends 走偏
    // （1.9.7 「无 NPU 仍显示 FLM 更新」正是这类分叉的后果）。
    // svc.hardware() 走 BackendService 的 10 分钟 TTL 缓存，不会每次额外 spawn PowerShell。
    getHardware: () => {
      try {
        const hw = svc && svc.hw
        if (hw) return hw
      } catch { /* 探测失败当作拿不到硬件，交给下面的 inspect() */ }
      if (svc && typeof svc.inspect === 'function') {
        return svc.inspect()
          .then((r) => (r && r.hardware) || null)
          .catch(() => null)
      }
      return null
    },
    onInstalled: ({ exe, variant, version }) => {
      try {
        const before = variant ? cfg().llamaExe : (cfg().flmExe || cfg().exePath)
        if (variant) saveConfig({ llamaExe: exe, backendPref: variant })
        else saveConfig({ flmExe: exe, exePath: exe })
        sup.killAll()
        invalidateRuntimeCache()
        // 审计 R-07/DEP-04：安装后必须把配置指向新 exe，否则更新永远"可用却打不到在用的 exe"
        log(`运行时更新已写入配置并切换执行文件：${variant || 'flm'} → ${exe}${version ? `（${version}）` : ''}${before && before !== exe ? `；原执行文件 ${before}` : ''}`)
      } catch (e) { log(`更新后应用配置失败：${(e && e.message) || e}`) }
    },
  })

  /* ------------------------------------------------------------ 6. 面板路由表 */

  const apiUrlOf = () => {
    const port = (() => { try { return Number(new URL(sup.frontURL).port) } catch { return null } })()
    const host = cfg().bindHost === '0.0.0.0' ? (lanAddresses()[0] || '127.0.0.1') : (cfg().bindHost || '127.0.0.1')
    return port ? `http://${host}:${port}/v1` : ''
  }

  inference = createInferenceManager({ store, service: svc, supervisor: sup, apply: applyRuntimeConfig, models: modelsSnapshot, log, getHardware: () => (svc && typeof svc.hardware === 'function' ? svc.hardware() : null) })

  /* ------------------------------------------- 5.1 OGA 一键部署（1.7.0） */
  // 只做能自动化的部分：定位/安装 Python 3.12 → 建 venv → 装 AMD OGA wheel → 探测 SDK/模型 → 回填配置。
  // AMD Ryzen AI SDK 与 hybrid 模型包需要 AMD 账号/安装器，插件不假装能装，一律以 nextActions 明示。
  ogaSetup = createOgaInstaller({
    getConfig: cfg,
    probe: (c) => inspectOga(c, { probe: true }),
    saveConfig: async (patch) => {
      const r = await inference.configure(patch, '')
      invalidateRuntimeCache()
      // 写盘后立刻自检一次并登记结论：否则面板得让用户再点一次「保存并切换」才会把 OGA 翻成就绪。
      try {
        const c = cfg()
        inference.noteOgaProbe(await inspectOga(c, { probe: true }), c)
      } catch { /* 自检失败不算部署失败，原因由面板显示 */ }
      return r
    },
    log,
  })

  const requestRevision = (body, req) => String(req?.headers?.[REV_HEADER] || body?.baseRev || '')

  /**
   * 1.9.36：mailbox 惰性单例。
   *
   * 惰性原因：不用这个功能的人，不该在 dataRoot 下多出 mailbox 目录。
   * 单例原因：取消息是队列消费（取走即删），同时创建两个实例
   * 会让读盘和删除交错，出现重复投递或丢消息。
   */
  let mailboxInstance = null
  const mailbox = () => {
    if (mailboxInstance) return mailboxInstance
    const root = cfg().dataRoot
    if (!root) throw new ApiError(400, 'dataRoot 未设置，无法使用 mailbox')
    mailboxInstance = createMailbox({ dataRoot: root, log })
    return mailboxInstance
  }

  const handlers = {
    state: async () => {
      /**
       * 1.9.56：慢数据走 SWR（见 slowStateFor 的注释）。
       *
       * 原来这三行是**串行 await**，且每个都会触发一次 3.5 秒的硬件探测，
       * 于是打开面板必须等 3.5–4 秒。现在：
       *   - 三者并行（冷启动耗时变成「最大者」而不是「和」）；
       *   - 有过一次加载后，轮询直接拿缓存值，后台刷新（热路径 0 阻塞）。
       */
      /**
       * 1.9.78：Strata 探测与慢数据**并行**。
       * 探测本身要起一次 Python（约 1.2 秒，5 分钟缓存一次）。串行挂在 slowStateFor
       * 之后会让面板首次打开多等 1.2 秒——首屏延迟正是这个面板反复优化过的东西。
       */
      const [slow, strataSnap] = await Promise.all([
        slowStateFor(),
        strataProbe().catch(() => null),
      ])
      const models = slow.models
      const health = slow.health
      const backends = slow.backends
      /**
       * 1.9.103：后端清单只算一次。它要扫模型目录（listModels），而 state 每 3 秒
       * 轮询一次 —— 下面 chosen 的兜底分支也要用它，不合并就等于每轮多扫一遍盘。
       */
      const backendList = backends ? svc.backendStates() : []
      return {
        ok: true,
        version,
        config: publicConfig(cfg(), {
          configFile,
          actualPort: (() => { try { return Number(new URL(sup.frontURL).port) } catch { return null } })(),
          apiUrl: apiUrlOf(),
          lan: lanAddresses(),
          startupArgsFile: startupArgsFile(cfg().dataRoot),
          providerModels: providerMgr.models(),
          version,
        }),
        // 注意：panel-api 的 normalizeResult 会把数字型 status 当 HTTP 码并删除该字段，
        // 旧写法把它当运行状态传，结果整块被剥掉（面板永远看不到槽位状态）。1.4.0 起另发 runtime。
        status: sup.status(),
        runtime: sup.status(),
        runningPort: (() => { try { return Number(new URL(sup.frontURL).port) || null } catch { return null } })(),
        health,
        models: [
          ...models.flm.map((m) => ({ ...m, backend: 'flm' })),
          ...models.gguf.map((m) => ({ ...m, backend: 'llamacpp' })),
          ...((models.strata || []).map((m) => ({ ...m, backend: 'strata' }))),
          ...(cfg().oga?.modelDir ? [{ backend: 'amd-hybrid', id: path.basename(cfg().oga.modelDir), path: cfg().oga.modelDir, name: path.basename(cfg().oga.modelDir) }] : []),
        ],
        /**
         * 1.9.88：**顶层下载进度**。
         *
         * 真机排查：`state.download` 一直是 undefined —— 主 state 只投影了
         * `backends.download`（运行时安装用），模型下载进度根本没往外发，
         * 面板的进度条永远没有数据源。用户看到的就是「没有进度条、不知道在下什么」。
         */
        download: svc.download,
        backends: backends ? {
          /**
           * 1.9.103 修：**启动后没跑过 resolve() 时 chosen 恒为 null**。
           *
           * 实测（2026-12-08 15:58，DSH 刚重启、还没切过框架）：
           *   inference.selected = 'llamacpp-cuda'、verified = true、health 里 GPU 两项都是 ok，
           *   但 backends.chosen = null → 面板「引擎与硬件」标题旁永远写着
           *   「尚未完成硬件选路」，和实际情况矛盾。
           *
           * 根因：chosen 只在 backend-service 的 activate()（POST resolve / 切框架）里赋值，
           * 而启动流程不调用 resolve —— 用户不动框架就永远看不到选路结论。
           *
           * 兜底只补 id/label（面板只用这两个），不伪造设备清单：设备校验仍由启动时的
           * prepare() 负责，reason 里写明「设备在启动时校验」。
           */
          chosen: (() => {
            if (svc.chosen) return { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason }
            const id = selectedBackend(cfg())
            const hit = backendList.find((b) => b && b.id === id)
            return hit ? { id: hit.id, label: hit.label, reason: '已保存的选择（设备在启动时校验）' } : null
          })(),
          devices: svc.devices || [],
          skipped: svc.skipped || [],
          list: backendList,
          /**
           * 1.9.78：第六框架 Strata 的只读状态（面板设置页读 state.backends.strata）。
           * 走 5 分钟缓存：探测一次要起 Python（本机约 1.2 秒），而 state 每 3 秒轮询。
           */
          strata: strataVariantsView(strataSnap),
          strataRunning: strataSvc.snapshot(),
          download: svc.download,
          // 1.8.0：逐后端设备清单（带缓存），面板「设置 → GPU 设备」与分卡展示都读它
          deviceInventory: backends.deviceInventory || null,
          // 1.9.0：结构化硬件清单。面板据此决定要不要隐藏 NPU 系框架（flm / amd-hybrid）：
          // 以前只能从 health 里那句 detail 字符串反推，稳健性太差。
          /**
           * 1.9.54：硬件清单里补上 **CPU 信息**，供面板滑块算真实上界。
           *
           * 用户原话：「GPU 卸载 CPU 线程以及最大上下文可以参考 LM Studio 那样做滑块，
           * 不然用些用户也不知道究竟能设置多大多小，给你直接填个 999999 那你不炸了吗」。
           *
           * 线程数的合理上限就是**物理核心数**（超线程对 llama.cpp 的矩阵运算没帮助，
           * 开满 32 线程通常比 16 线程更慢）。所以面板要知道 physical，不能只看 logical。
           *
           * 物理核数 Node 没有直接 API，按 `cpus()[].model` 去重估算——
           * 同型号且同核的 vCPU 会被合并，这在绝大多数单路机器上准确。
           * 融合/异构核（大小核）会略有偏差，所以只用来给滑块**定标尺**，不做硬校验。
           */
          hardware: backends.hardware
            ? { ...backends.hardware, cpu: cpuInfo() }
            : { cpu: cpuInfo() },
        } : null,
        inference: await inference.snapshot(),
        hybrid: hybrid.status(),
        // 1.7.0：一键部署状态（status/steps/nextActions），面板红框按钮与进度条都读这里。
        ogaSetup: ogaSetup.state(),
        updates: { ...updater.state(), strata: strataLatestSnapshot() },
        // Strata 更新后台进度：前端轮询 state 即可显示阶段/百分比；刷新页面也不会丢
        strataUpdate: strataUpdateSnapshot(),
        startupArgs: startupArgsSummary(),
        // 面板安全握手：CSRF token + 乐观并发 revision + 安全快照 + 配置漂移
        csrfToken: policy.csrfToken,
        rev: typeof store.revision === 'function' ? store.revision() : '',
        security: securitySnapshot(),
        configDrift: typeof store.drift === 'function' ? store.drift() : (store.drift || []),
      }
    },
    config: async () => ({ ok: true, config: publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version }) }),
    saveConfig: async (body, req) => {
      const p = body && typeof body.patch === 'object' && body.patch ? body.patch : body
      if (!p || typeof p !== 'object' || Array.isArray(p) || p.__invalid) {
        throw new ApiError(400, '配置补丁为空或不是 JSON 对象')
      }
      // 审计 R-07 衍生：乐观并发，防止旧面板快照把刚写入的 exePath 覆盖回去
      const baseRev = String((req && req.headers && req.headers[REV_HEADER]) || (body && body.baseRev) || '')
      const curRev = typeof store.revision === 'function' ? store.revision() : ''
      if (baseRev && curRev && baseRev !== curRev) {
        throw new ApiError(409, '配置已被其他窗口修改，请刷新后重试')
      }
      const r = await inference.configure(p, baseRev)
      // 1.6.0：配置可能改了 dataRoot / flmExe / runtimePaths → 模型清单与硬件清单必须重算
      invalidateRuntimeCache()
      return {
        ok: true,
        config: publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version }),
        warnings: r.warnings,
        securityNotices: r.securityNotices || [],
        // 1.1.0+：bind/port 变化由 supervisor.rebind() 即时应用；rebound 仅表示"已触发切换"
        restartRequired: false,
        rebound: !!r.restartRequired,
        changed: r.changed,
        rev: typeof store.revision === 'function' ? store.revision() : '',
      }
    },
    // 自检结果里的 ok=false 表示"有项目没通过"，不是请求失败：HTTP 一律 200，
    // 另给 healthy 布尔。否则面板点「修复」（POST health/refresh）会把 400 当失败，反而看不到更新后的清单。
    health: async (_b, _req, extra) => {
      const h = await probe.health({ force: !!(extra && extra.query && extra.query.get('force')) })
      return { ...h, ok: true, healthy: h.ok !== false }
    },
    // 「一键修复」用的强制重探测：清缓存后重扫硬件；POST 端点，供 health item 的 fix 使用。
    refreshHealth: async () => {
      /**
       * 第六轮 R6-RT-04：手动重新探测才刷新 dxdiag 缓存；先删旧缓存、等新预热完成，
       * 再统一作废 svc/probe 缓存，避免刚清空就把「仅专用显存」固化进硬件缓存。
       */
      try {
        const root = cfg().dataRoot
        invalidateDxdiagVram(root)
        await warmDxdiagVram({ cacheDir: root })
      } catch { /* 预热失败不影响自检返回 */ }
      invalidateRuntimeCache()
      const h = await probe.health({ force: true })
      return { ...h, ok: true, healthy: h.ok !== false }
    },
    models: async () => {
      const m = await modelsSnapshot()
      return { ok: true, flm: m.flm, gguf: m.gguf, strata: m.strata || [], models: [...m.flm, ...m.gguf, ...(m.strata || [])] }
    },
    selectModel: async (body) => {
      const backend = String((body && body.backend) || 'flm')
      const wanted = String((body && (body.name || body.model)) || '').trim()
      if (!wanted) throw new ApiError(400, '缺模型名')
      const slots = (cfg().slots || []).slice()
      const target = (body && body.slotId) ? slots.find((s) => s.id === body.slotId)
        : slots.find((s) => (s.backend || 'flm') === backend && s.llm !== false)
      if (!target) throw new ApiError(400, '没有可用的槽位')
      if (backend === 'flm') {
        const catalog = await listFlmInstalled({ flmExe: cfg().flmExe || cfg().exePath, backend: svc }).catch(() => [])
        const hit = catalog.find((m) => m.id === wanted)
        const next = { ...target, backend: 'flm', model: wanted }
        if (hit) {
          next.name = hit.name || next.name
          const ctxLen = Number(hit.ctx) || 0
          if (ctxLen > 0 && ctxLen < Number(next.contextWindow || 0)) next.contextWindow = ctxLen
        }
        if (!next.embed) next.embed = false
        slots[slots.indexOf(target)] = next
      } else {
        const file = svc.find(wanted)
        if (!file) throw new ApiError(400, '模型文件不在 mods 目录：' + wanted)
        /**
         * 1.9.78：strata 不是 llamacpp 前缀，slotFor() 只认 llamacpp*，
         * 直接传 'strata' 会返回 null → 槽位被 spread 成空对象。
         * 这里借用 llamacpp 的推断（name/alias/mmproj），再把 backend 改回来。
         */
        const built = isStrataBackend(backend)
          ? { ...(svc.slotFor('llamacpp-vulkan', file.path) || {}), backend, args: [] }
          : svc.slotFor(backend, file.path)
        slots[slots.indexOf(target)] = { ...target, ...built, id: target.id }
      }
      saveConfig({ slots })
      return { ok: true, slot: publicConfig(cfg(), {}).slots.find((s) => s.id === target.id) }
    },
    backends: async () => {
      const info = await svc.inspect().catch(() => null)
      const flm = await listFlmInstalled({ flmExe: cfg().flmExe || cfg().exePath, backend: svc }).catch(() => [])
      return {
        ok: true,
        hardware: info && info.hardware,
        plan: info && info.plan,
        summary: info && info.summary,
        chosen: svc.chosen ? { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason } : null,
        devices: svc.devices || [],
        skipped: svc.skipped || [],
        download: svc.download,
        // 1.8.0：多显卡设备清单（每个已安装后端能看到的设备），带 10 分钟缓存
        deviceInventory: (info && info.deviceInventory) || null,
        flmModels: flm,
        backends: svc.backendStates().map((b) => (b.id === 'flm' ? { ...b, models: flm } : b)),
        /**
         * 1.9.78：第六框架 Strata 的只读状态。
         * 与 backends 并列而不是塞进数组：它不是「可下载运行时」，
         * 面板要显示的是版本/安装路径/是否有服务在跑，不是 build 号与进度条。
         */
        strata: strataVariantsView(await strataProbe().catch(() => null)),
        strataRunning: strataSvc.snapshot(),
      }
    },
    setBackend: async (body, req) => inference.switchBackend({ ...(body || {}), baseRev: requestRevision(body, req) }),
    stopRuntime: async (body, req) => inference.stop({ baseRev: requestRevision(body, req) }),
    // 1.9.37：stop 的反向操作。以前只有 stop 没有 start，导致
    // runtimeEnabled 一旦为 false 就再无入口恢复（对端就卡死在这）。
    startRuntime: async (body, req) => inference.start({ baseRev: requestRevision(body, req) }),
    downloadRuntime: async (body) => {
      const id = String((body && (body.id || body.backend)) || 'llamacpp-vulkan')
      // 1.9.0：安装即最新版。审计 R-06 的 sha256 闸门仍然是最新版的硬条件：
      // Release 没给 digest 时 installLatest 会把它当失败并回退到内置锁定版本（allowMissingSha 只作用于回退分支）。
      // 进度对象必须带 `runtime` 字段：面板按 download.runtime === id 判断该显示哪个后端的进度条，
      // 以前只写了 `file`，导致「下载中」状态面板永远看不到（进度条不出现）。
      const r = await svc.downloadRuntime(id, (got, total) => { svc.download = { runtime: id, file: id, got, total, state: 'running' } }, {
        allowMissingSha: true,
        mirror: cfg().updateMirror || '',
      })
      svc.download = { runtime: id, file: id, got: 1, total: 1, state: 'done' }
      invalidateRuntimeCache()
      // 装完必须把配置指向刚装好的那份，否则「装了最新版但还跑旧的」（审计 R-07/DEP-04 同一类坑）。
      // 注意：只回写执行文件路径，不切换当前推理框架 —— 装另一个后端不该把正在用的引擎换掉。
      try {
        if (id === 'flm' && r && r.exe) saveConfig({ flmExe: r.exe, exePath: r.exe })
        else if (r && r.exe) await inference.configure({ runtimePaths: { [id]: r.exe } })
      } catch (e) {
        log(`安装后回写配置失败（本次安装仍然有效）：${(e && e.message) || e}`)
      }
      return { ok: true, id, ...(r || {}) }
    },
    downloadModel: async (body) => {
      const b = body || {}
      /**
       * 1.9.87：进度快照要带 repo / 文件列表 / 第几片。
       * 面板重新打开时只靠 state.download 就能知道「在下载什么、到哪了」，
       * 不再依赖组件内的临时状态。
       */
      svc.download = {
        state: 'running',
        repo: String(b.repo || ''),
        files: Array.isArray(b.files) ? b.files.slice(0, 32) : (b.file ? [String(b.file)] : []),
        index: 0,
        file: '',
        got: 0,
        total: 0,
        at: Date.now(),
      }
      try {
        const r = await svc.downloadModel(b, (got, total) => {
          svc.download = { ...(svc.download || {}), got, total, state: 'running', at: Date.now() }
        })
        svc.download = { ...(svc.download || {}), state: 'done', file: (r && r.file) || svc.download.file, at: Date.now() }
        invalidateRuntimeCache()
        /**
         * 1.9.96：**等模型清单重算完再返回**。
         * 原来 invalidate 只是标脏 + 后台重算，面板拿到响应后立刻刷新时可能仍是旧清单，
         * 用户看到的就是「下载完成但模型没出现」。等一次重算（通常 1~2 秒）代价可接受。
         */
        try { await refreshSlowStateInBackground() } catch { /* 失败不影响下载结果 */ }
        return { ok: true, ...(r || {}) }
      } catch (e) {
        const msg = String((e && e.message) || e)
        // 1.9.95：暂停/取消是用户主动操作，不能覆盖成 error（状态由 downloadModel 内部设置）
        if (!/已暂停|已取消/.test(msg)) {
          svc.download = {
            ...(svc.download || {}),
            state: 'error',
            error: msg,
            at: Date.now(),
          }
        }
        throw e
      }
    },
    /** 1.9.95：取消（删 .part）或暂停（保留 .part，可续传）当前下载 */
    cancelDownload: async (body) => {
      const r = svc.cancelDownload({ pause: !!(body && body.pause) })
      return { ok: true, ...(r || {}) }
    },
    /**
     * 1.9.84：模型搜索（用户要求「搜索 → 选择 → 下载 → 刷新 → 启动」）。
     * 只走 hf-mirror 镜像的 HF 兼容 API；直连 huggingface.co 不用。
     */
    searchModels: async (body) => {
      const q = String((body && body.q) || '').trim()
      const limit = Number((body && body.limit) || 20)
      return { ok: true, ...(await searchModels(q, { limit })) }
    },
    /** 列出仓库里的 GGUF 文件（下载前让用户选量化/体积） */
    listModelFiles: async (body) => {
      const repo = String((body && body.repo) || '').trim()
      // 1.9.85：默认只列 GGUF；显式传 formats:['gguf','onnx'] 时连 ONNX 一起列
      const formats = body && Array.isArray(body.formats)
        ? body.formats.filter((f) => typeof f === 'string').slice(0, 4)
        : undefined
      return { ok: true, ...(await listRepoFiles(repo, { formats })) }
    },
    deleteModel: async (body) => {
      const backend = String((body && body.backend) || 'llamacpp')
      if (isStrataBackend(backend)) {
        const r = deleteStrataModel(body)
        invalidateRuntimeCache()
        return { ok: true, ...(r || {}) }
      }
      const r = await svc.deleteModel(backend, String((body && (body.name || body.model)) || ''))
      invalidateRuntimeCache()
      return { ok: true, ...(r || {}) }
    },
    /**
     * 1.9.79：整理模型目录（用户要求「模型目录也整理一下」）。
     *
     * 目录约定本来就是「一个文件夹 = 一个模型」，会脏的只有两类：
     *   - 孤儿投影目录（主模型删了，只剩几百 MB 的 mmproj，`scanMods` 根本不列它）；
     *   - 空目录（下载中断/手删文件留下的空壳）。
     * 一律移到 `<dataRoot>/trash/<时间戳>/mods-orphan/`，不删用户数据。
     * `dryRun: true` 只报告不动手（面板可以先预览）。
     */
    /**
     * 1.9.79：**在面板里安装 / 更新 Strata**（用户要求：它应该和 llama.cpp 一样，
     * 安装操作都在插件面板进行，而不是「外部托管、只探测」）。
     *
     * 装到 `<dataRoot>/runtimes/Strata`：官方 install.ps1 支持 `STRATA_DATA_DIR`，
     * 直接指到数据根即可，不会写用户 AppData。装完重置探测缓存，面板下一次轮询就能看到。
     */
    strataInstall: async (body) => {
      const variant = cleanStrataVariant(body && body.variant)
      const r = await installStrata({
        dataRoot: cfg().dataRoot,
        mirror: cfg().updateMirror || '',
        log,
        onLine: (line) => log('Strata 安装：' + line),
      })
      if (variant && r && r.ok) {
        const c = cfg()
        const installed = [...new Set([...(Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []), variant])]
        const patch = { strataInstalledBackends: installed }
        if (!body || body.activate !== false) patch.backendPref = variant
        saveConfig(patch)
      }
      strataProbeCache = { at: 0, value: null }
      invalidateRuntimeCache()
      return { ok: true, ...r, ...(variant ? { variant } : {}) }
    },
    /**
     * 1.9.120：安装/更新另一个 Strata 后端变体（「安装其他版本」按钮）。
     * 共享同一份 Terminal，只为该变体准备对应后端的引擎组件，不自动切换 backendPref。
     */
    strataInstallVariant: async (body) => {
      const variant = cleanStrataVariant(body && body.variant, true)
      const probe = await strataProbe(true).catch(() => null)
      if (!probe || !probe.available) {
        throw new ApiError(409, 'Strata Terminal 还没有安装：先点「安装运行时」并选择版本')
      }
      const r = await installStrataVariant(variant, {
        dataRoot: cfg().dataRoot,
        strataExe: cfg().strataExe || '',
        mirror: cfg().updateMirror || '',
        log,
        onLine: (line) => log('Strata 变体安装：' + line),
      })
      if (!r || !r.ok) throw new ApiError(502, (r && r.reason) || '安装 Strata 变体失败')
      const c = cfg()
      const installed = [...new Set([...(Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []), variant])]
      saveConfig({ strataInstalledBackends: installed })
      strataProbeCache = { at: 0, value: null }
      invalidateRuntimeCache()
      return { ok: true, ...r }
    },
    /**
     * 更新已安装的 Strata（strata update --yes）。
     * 与当前推理框架无关：llama.cpp 正在跑不阻碍 Strata 更新；失败原因由 updateStrata 分类
     * （网络可达性 / Strata 更新锁 / Strata 自己已加载的模型）。
     *
     * 改为**后台任务**：POST 立即回 {started:true,state}，不把 HTTP 挂到更新结束；
     * 进度经 state.strataUpdate 每 3 秒轮询显示（阶段名 + 真实下载百分比），
     * 刷新页面/切标签仍可看到，完成或失败都写回该状态。
     */
    strataUpdate: async () => {
      // 单飞：已在更新就直接回当前进度快照，不新起一个 updater 去撞 update.lock；
      // 仍返回成功/已启动，避免重复点时看到红色失败条。
      const alreadyRunning = !!strataUpdating
      if (!alreadyRunning) startStrataUpdate()
      return { ok: true, started: true, alreadyRunning, state: strataUpdateSnapshot() }
    },
    /**
     * 1.9.79：记住「知道了」（用户要求：点掉后刷新页面 / 重启 DSH 都不再出现）。
     *
     * 只写配置、不动运行态：提示是一次性的 UI 状态，不该触发运行时重算。
     * 面板把 id 传上来（如 `multi-vendor-gpu`），后端去重后落盘。
     */
    dismissHint: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) throw new ApiError(400, '提示 id 不合法')
      const c = cfg()
      const list = Array.isArray(c.dismissedHints) ? c.dismissedHints.slice() : []
      if (!list.includes(id)) {
        list.push(id)
        saveConfig({ dismissedHints: list.slice(-50) })
      }
      return { ok: true, dismissedHints: list }
    },
    modsTidy: async (body) => {
      const c = cfg()
      const root = modsDir(c.dataRoot)
      const dryRun = !!(body && body.dryRun === true)
      const result = tidyModsDir(root, { dataRoot: c.dataRoot, dryRun })
      if (!dryRun && result.moved.length) {
        invalidateRuntimeCache()
        log('模型目录已整理：' + result.moved.map((x) => `${x.name}（${x.reason}）`).join('、') + (result.trash ? ` → ${result.trash}` : ''))
      }
      return { ok: true, ...result }
    },
    warm: async (body) => {
      const id = String((body && body.id) || (cfg().slots[0] || {}).id || '')
      if (!id) throw new ApiError(400, '没有槽位')
      await sup.ensure(id)
      return { ok: true, slot: sup.status().slots.find((s) => s.id === id) }
    },
    evict: async (body) => {
      const id = body && body.id
      let killedInfo = null
      if (id) {
        const s = sup.slots.get(id)
        if (!s) throw new ApiError(404, `没有这个槽位：${id}`)
        killedInfo = sup._kill(s)
      } else sup.killAll()
      /**
       * 第四轮 R4-SUP-05：`_kill` 对 router 槽位返回 `{killed, reason:'router', shared:[同组 id]}`。
       * 以前这里把返回值丢弃，调用方以为只回收了这一个槽位；现在如实透出被连带卸载的同组槽位，
       * 面板/调用方可据此提示「共享同一 router 的其它模型也已卸载」。
       */
      return {
        ok: true,
        killed: !!(killedInfo && killedInfo.killed),
        reason: (killedInfo && killedInfo.reason) || '',
        shared: Array.isArray(killedInfo && killedInfo.shared) ? killedInfo.shared.slice() : [],
      }
    },
    /**
     * 1.9.17：多模型同时推理。
     *
     * 场景（用户原话）：记忆插件要读一个检索模型来协助向量检索与整理；
     * 用户也可能想同时挂「翻译模型 + 文本整理模型 + 识图模型 + 语音模型」。
     * **所有模型共用一个 OpenAI 兼容端点**，靠请求体里的 `model` 字段分流——
     * 这个分流其实早就实现了（`supervisor._pickSlot` 按 name/alias/alsoServes 匹配），
     * 缺的只是"能同时存在多个槽位"和"给每个槽位起一个可调用的名字"。
     *
     * 所以这里不新造协议，只做三件事：
     *   1. 允许新增多个独立槽位（稳定 id = `<role>-<backend>`，不会互相顶掉）；
     *   2. 每个槽位带 alias（对外 model id）与 role（用途），供插件按用途取用；
     *   3. 列出槽位时把「调用时该填什么 model 名」直接告诉前端/插件。
     */
    slots: async () => {
      const c = cfg()
      const st = sup.status()
      const runtimeById = new Map((st.slots || []).map((s) => [s.id, s]))
      /**
       * 1.9.21：**统一调用表**——所有槽位都返回，主槽位也不例外。
       *
       * 旧行为（1.9.18）刻意排除 `main` / `main-<backend>`，因为当时面板上
       * 只有一张「多模型同时推理」卡，主槽位混进来会显示成用户没加过的模型
       * （用户截图反馈过）。
       *
       * 但现在设计变了：单模型和多模型不是两种模式，而是**同一张调用表里
       * 1 行和 N 行的区别**。表格第一行就该是主槽位（它对外也是一个 model id），
       * 否则用户看不到「当前实际在服务的那个模型叫什么」，而这恰恰是插件
       * 最需要知道的信息。
       *
       * 所以这里全量返回，附带判定字段让前端自己决定展示：
       *   - `isMain`：是否主槽位（= 顶部「用于启动」选的那个）
       *   - `onCurrentBackend`：是否属于当前推理框架（不属于则不会真被服务）
       *   - `callAs`：API 的 model 字段该填什么（router 段名优先）
       */
      const currentBackend = String(c.backendPref || '')
      const isMainSlot = (s) => s.id === 'main' || String(s.id).startsWith('main-')
      /**
       * 1.9.22：把这个框架能挂几个模型也一起告诉前端。
       *
       * 为什么不让前端自己判断：能力边界属于运行时事实（`flm --help` 里
       * 有没有目录模式、OGA 是不是一个模型包一个目录），前端硬编码一份
       * 必然跟后端漂移。这里给出 currentMultiModel / currentMaxSlots，
       * 前端据此决定「添加模型」按钮是否禁用、表格上方提示什么。
       */
      const currentMulti = supportsMultiModel(currentBackend)
      // 审计修复：1.9.99 后 llama.cpp 槽位存族名 `llamacpp`；按精确 backend 计数会把
      // 真实存在的槽位算成 0。这里与 onCurrentBackend 一样按 family 比较。
      const currentSlotsUsed = (c.slots || []).filter((s) => slotFamilyOfBackend(s.backend) === slotFamilyOfBackend(currentBackend)).length
      return {
        ok: true,
        currentBackend,
        currentMultiModel: currentMulti,
        /** null = 不设上限（由 --models-max 管）；数字 = 硬上限 */
        currentMaxSlots: currentMulti ? null : 1,
        currentSlotsUsed,
        /** 已满时给出**具体**原因，前端直接显示 */
        currentFullReason: !currentMulti && currentSlotsUsed >= 1 ? singleModelReason(currentBackend) : '',
        /** 全框架能力清单，前端渲染「框架」下拉时用 */
        capabilities: capabilityMatrix(),
        /**
         * 1.9.76：**任务目录**（前端渲染「可做的事」勾选与用途下拉用）。
         *
         * 为什么不把任务表抄一份到 client.js：改一处漏两处的老毛病。
         * 后端 model-tasks.mjs 是唯一事实来源，面板跟着它渲染；
         * 老的 client（还没更新的）看不到这个字段就退回原来的「用途」下拉，
         * 不会因为多了一个字段而崩。
         */
        taskCatalog: TASK_GROUPS.map((g) => ({
          id: g.id, label: g.label, hint: g.hint,
          tasks: TASKS.filter((t) => t.group === g.id).map((t) => ({
            id: t.id, label: t.label, kind: t.kind, endpoint: ENDPOINT_OF_KIND[t.kind] || '', hint: t.hint,
            /** 1.9.76：哪些 role 默认就含这一项（面板据此算「role 之外多出来的能力」，不抄一份） */
            default_roles: DEFAULT_ROLES_BY_TASK[t.id] || [],
          })),
        })),
        slots: (c.slots || []).map((s) => {
          const rt = runtimeById.get(s.id)
          const section = rt && rt.routerModel ? String(rt.routerModel) : ''
          return {
            id: s.id,
            backend: s.backend,
            model: s.model,
            name: s.name,
            /**
             * 客户端调用时填这个（API 的 model 字段）。
             *
             * 优先级：router 段名 > alias > name > id。
             *
             * 1.9.23：**这里绝不能为了好看而编一个不可路由的名字**。
             * role 名只有在「它真的被写进 alias」时才能出现在这里——
             * 历史主槽位（「用于启动」建的）alias 为空，role 名不会被
             * `modelIdsOf()` 暴露给 /v1/models，也没法被 `_pickSlot` 命中，
             * 所以这种情况下只能老实显示 name/id，并在 UI 上另作说明。
             *
             * 新一轮 addSlot 一律把 role 写成 alias（见 addSlot 注释），
             * 所以新加的模型每一行都能用用途名调用。
             */
            callAs: section || s.alias || s.name || s.id,
            role: s.role || 'chat',
            /**
             * 1.9.25：被去重规则停用时，指出**跟哪个槽位重复**。
             *
             * `config.mjs` 的规则：同一 backend + 同一模型文件只保留第一个，
             * 后面的强制 `enabled=false`（防止两个进程抢同一个模型文件）。
             * 这规则本身是对的，但界面只显示「已停用」，用户会以为是自己
             * 没启用——他明明刚加了模型。
             *
             * 这里算出「跟谁重复」，前端据此显示「与 main-xxx 同模型」。
             */
            dupOf: (() => {
              if (s.enabled !== false || !s.model) return ''
              const key = (b, m) => String(b || '') + '\u0000' + String(m || '').toLowerCase()
              const mine = key(s.backend, s.model)
              const earlier = (c.slots || []).find((o) => o.id !== s.id && o.enabled !== false && key(o.backend, o.model) === mine)
              return earlier ? String(earlier.id) : ''
            })(),
            /**
             * 1.9.23：这个槽位**真正能命中的所有 model id**（`/v1/models` 广告的
             * 就是它里面的短名，`_pickSlot` 也认这些）。
             *
             * 前端用它做两件事：
             *   1. 展示「还可以这样调用」，让用户知道模型名仍然可用；
             *   2. 判断 `callAs` 是不是「用户填的别名」还是「只是文件名兜底」，
             *      后者不会显示成用途名——因为 role 名这时候根本路由不到。
             */
            routeIds: (() => {
              const ids = []
              const push = (v) => {
                const x = String(v == null ? '' : v).trim()
                if (x && !ids.some((y) => y.toLowerCase() === x.toLowerCase())) ids.push(x)
              }
              if (section) push(section)
              push(s.alias)
              if (s.model) {
                const base = String(s.model).split(/[\\/]/).pop()
                push(base.replace(/\.gguf$/i, ''))
                push(base)
              }
              push(s.name)
              return ids
            })(),
            /** 1.9.23：调用名是用户显式设的别名，还是只落到了模型名兜底 */
            hasAlias: !!(section || s.alias),
            enabled: s.enabled !== false,
            ready: !!(rt && rt.ready),
            running: !!(rt && rt.running),
            port: rt ? rt.port : 0,
            /**
             * 1.9.45 修 D-8：主槽位（顶部「用于启动」选中的那个）。
             *
             * 原来只判 `id === 'main' || id.startsWith('main-')`，**完全没看后端**。
             *
             * 真实故障（本机复现）：切一次框架会留下一个 `main-<新后端>` 槽位，
             * 旧后端的槽位按设计要保留（见 activeSlots 的注释：
             * "Settings retain all backend profiles"），于是切
             * Vulkan → ROCm → Vulkan 之后配置里同时存在
             * `main-llamacpp-rocm`（残留）和 4 个 `*-llamacpp-vulkan`。
             * 前者被标成 `isMain: true`，而它**根本不在当前后端上、永远不会被服务**：
             *   - 表格把它当「当前启动模型」置顶显示；
             *   - 「移除主槽位？」「移除主槽位后需要重新选一个启动模型」等确认文案
             *     全都指向这个幽灵槽位；
             *   - 真正的 chat 槽位反而显示成普通行。
             * 用户只会看到「我明明在用 Vulkan，界面却说我主模型是 ROCm 那个」。
             *
             * 修法：主槽位必须**同时**是「id 是 main-*」且「属于当前后端」。
             * 跨后端保留的槽位仍然照常列出（设计如此），只是不再冒充主槽位——
             * 它们已经通过 `onCurrentBackend: false` 显示为「不同框架」，
             * 语义一致，不需要额外处理。
             */
            /**
             * D-8：主槽位必须属于当前框架，别的变体残留的 main-* 不能冒充。
             * 1.9.99 后 llama.cpp 共享槽位存的是族名占位 `llamacpp`（switchBackend 的
             * 复用、addSlot、healActiveSlots 都写族名），必须把它也算作当前框架，
             * 否则 `backend='llamacpp'` 的主槽位在 `llamacpp-cuda` 下永远 isMain=false。
             * 只接受「精确等于当前变体」或「族名占位」，不放宽到所有 family 成员——
             * 旧版本留下的 main-llamacpp-rocm 在 vulkan 下仍不得冒充主槽位（D-8）。
             */
            isMain: isMainSlot(s) && (String(s.backend || '') === currentBackend
              || String(s.backend || '') === 'llamacpp'),
            /** 1.9.21：不属于当前框架的槽位不会真被服务，前端要弱化显示 */
            /**
       * 1.9.99：槽位列表按模型族共享 —— llamacpp-cuda/vulkan/rocm 用同一份 GGUF 列表，
       * 切到任一框架都算「当前框架」。FLM / OGA / Strata 是独立列表（族不同才算不同框架）。
       */
      onCurrentBackend: (() => {
        const b = String(s.backend || '')
        if (b === currentBackend) return true
        const fam = (x) => {
          const v = String(x || '')
          if (isStrataBackend(v)) return 'strata'
          if (v.startsWith('llamacpp')) return 'gguf'
          if (v === 'flm') return 'flm'
          if (v === 'oga' || v === 'amd-hybrid') return 'onnx'
          return v
        }
        const f = fam(b)
        return !!f && f === fam(currentBackend)
      })(),
            /** 1.9.21：承载方式 router / process / ''（未加载） */
            via: (rt && rt.via) || '',
            /** 1.9.21：上下文窗口，表格直接展示 */
            contextWindow: Number(s.contextWindow) || 0,
            /**
             * 1.9.30：该槽位最近一次上游请求失败的信息，`{ status, message, at }`，
             * 从未失败过就是 null。
             *
             * 为什么要透出来：对端实测 4 个模型里有 2 个不可用（vision 恒 500
             * "failed to load"、memory 走 embeddings 是 501），但面板上全部显示正常，
             * 用户点了才收到 500 或空字符串。数据源是 supervisor 的 `s.lastError`
             * （在 `_forward()` 里按上游响应码写入/清空），这里只做透传，
             * 不做任何推测——**没失败过就老实给 null**，不要编「未知/正常」。
             */
            lastError: (rt && rt.lastError) || null,
            /**
             * 1.9.70：常驻开关（用户点「常驻 ON」后，空闲不回收）。
             * 数据源是配置（权威持久值），不是运行态推断——
             * 同一个槽位可以「常驻 ON 但没在跑」，那正是「下次加载后不再被卸」的状态。
             */
            keepLoaded: s.keepLoaded === true,
            /** 1.9.127：槽位空闲 CD（秒）——前端按分钟编辑；回收策略也读它 */
            idleSec: Number(s.idleSec) || 0,
            /**
             * 1.9.76：**用途（role）与实际能做的任务（tasks/capabilities）分开给**。
             *
             * `role` 已经是这张表的「用途」列，但它只是历史那一个标签；
             * `tasks` 是用户勾选/默认推导的实际任务，omni 模型可以比 role 多出
             * 图片翻译、语音转写等。面板用它显示「还能做什么」，第三方插件用它
             * 决定该往哪条端点发请求。
             */
            tasks: tasksForSlot(s),
            tasksDeclared: Array.isArray(s.tasks) ? s.tasks.slice() : [],
          }
        }),
      }
    },
    /**
     * 1.9.19：实时负载。
     *
     * 侧边栏图标每 2 秒拉一次，所以这里必须便宜：
     *   - 全空闲时 loadMonitor 直接返回 idle，不起任何子进程
     *   - 有负载时才去问 nvidia-smi / GPU 计数器，结果缓存 2s
     *   - 采集失败一律降级成 available:false，绝不让侧边栏或自检报错
     *
     * busy / running 来自 supervisor 的真实计数器（R-15 的 busyGlobal +
     * 每槽位 busy），不是估算值；硬件利用率来自 nvidia-smi 或 Windows 性能计数器。
     * NPU 侧没有公开利用率接口，会如实标 source:'busy-only' 且 util:null，
     * 界面据此显示「运行中」而不是编一个百分比。
     */
    load: async () => {
      const c = cfg()
      const st = sup.status()
      const slots = st.slots || []
      const running = slots.some((s) => s && (s.ready || s.running))
      const busy = Number(st.busyGlobal) || 0
      /**
       * 1.9.79 修：这里原来传 `c.backendPref`（默认 'auto'）。
       *
       * `createLoadMonitor` 只认「真实后端 id」：它用 `backend === 'flm'` 判断「这一轮跑在
       * NPU 上，没有公开利用率，只能报 busy-only」。传 'auto' 时那个分支永不命中，
       * 于是 flm 模式下侧边栏会把 nvidia-smi / Windows GPU 计数器的真实百分比显示出来——
       * 而模型根本不在 GPU 上跑。用户拿这个数字判断「卡没卡住」，看到的是另一块硬件的假数据。
       * 用 selectedBackend() 解析成实际后端（'auto' → 当前槽位所属框架）。
       */
      const activeBackend = selectedBackend(c)
      const snap = await loadMonitor.sample({
        backend: activeBackend,
        running,
        busy,
      })
      return {
        ok: true,
        ...snap,
        backend: activeBackend,
        slots: slots.map((s) => ({
          id: s.id,
          backend: s.backend,
          ready: !!s.ready,
          busy: Number(s.busy) || 0,
        })),
        at: Date.now(),
      }
    },
    addSlot: async (body) => {
      const c = structuredClone(cfg())
      const backend = String((body && body.backend) || '').trim()
      const wanted = String((body && body.model) || '').trim()
      const role = String((body && body.role) || 'chat').trim() || 'chat'
      const aliasIn = String((body && body.alias) || '').trim()
      if (!backend) throw new ApiError(400, '请选择框架')
      if (!wanted) throw new ApiError(400, '请选择模型')
      /**
       * 1.9.22：能力边界统一走 lib/capability.mjs（单一事实来源）。
       *
       * 旧写法是一句 `if (!backend.startsWith('llamacpp')) throw '多模型只支持 llama.cpp'`，
       * 但它只在「新增」时拦，**不检查是否已经有槽位**——于是 flm 下已经有一个
       * 模型槽时，还能再加第二个，提交后才在 runtime 阶段失败。
       *
       * 现在两层都查：
       *   1. 框架本身支不支持多模型（flm / OGA 不支持）
       *   2. 若支持度为 1，当前是否已经占满
       */
      if (!supportsMultiModel(backend)) {
        // 单模型框架：不允许多模型入口，但允许「换掉现有的那个」（用 replace 语义）
        const quota = slotQuota(backend, c.slots, `${role}-${backend}`)
        if (quota.full) {
          throw new ApiError(409, `${backend} 只能有一个模型槽，当前已满。${singleModelReason(backend)}`)
        }
      }
      /**
       * 单模型框架不要求模型是 GGUF（flm 用模型 tag，OGA 用目录）。
       * 只有 llama.cpp 系需要走 svc.find 找本地 gguf 文件。
       */
      // 1.9.78：strata 也吃 GGUF，需要把文件名解析成绝对路径；模型支持性校验见 assertStrataModel()
      const needsGguf = supportsMultiModel(backend) || isStrataBackend(backend)
      let modelPath = wanted
      if (needsGguf) {
        if (isStrataBackend(backend)) {
          // 1.9.78：strata 允许 mods 里的文件名，也允许 Strata 自己下载目录的绝对路径
          modelPath = resolveStrataModelPath(wanted)
          if (!modelPath) throw new ApiError(422, '未找到 Strata 模型：' + wanted + '（可填 mods 里的文件名，或 Strata 模型文件的绝对路径）')
          await assertStrataModel(modelPath)
        } else {
          const file = svc.find(wanted)
          if (!file || !isFile(file.path)) throw new ApiError(422, '未找到已安装的 GGUF 模型：' + wanted)
          modelPath = file.path
        }
      } else {
        /**
         * 1.9.59：单模型框架（flm / amd-hybrid）也要挡住**放错族的模型**。
         *
         * 原来这里只要不是 llama.cpp 就原样收下 —— 于是用户能把一个
         * `.gguf` 路径或 ONNX 目录塞进 FLM 槽位。提交时一切正常，
         * 等点「启动推理」才在加载阶段失败，报错信息离操作很远。
         *
         * 用户要求：「不能 llama.cpp 切到 FLM 结果调用表里还是 GGUF 模型，
         * 同样 ONNX 模型不能出现在 llama.cpp 的框架中。」
         */
        const fam = modelFamilyOfBackend(backend)
        const modelFam = modelFamilyOfModel(wanted)
        if (fam && modelFam && fam !== modelFam) {
          throw new ApiError(422, fam === 'flm'
            ? 'FastFlowLM 只能用它自己的模型标签（例如 llama3.2:1b），不能填 '
              + (modelFam === 'gguf' ? 'GGUF 文件' : 'ONNX 模型包') + '：' + wanted
            : 'AMD OGA 只能用 ONNX 模型包目录，不能填 '
              + (modelFam === 'gguf' ? 'GGUF 文件' : '其它模型') + '：' + wanted)
        }
      }
      // 稳定 id：同 role+backend 只允许一个，避免用户反复点新增堆出重复槽位
      let slotId = `${role}-${backend}`
      let exists = (c.slots || []).find((s) => s.id === slotId)
      /**
       * 第七轮 R7-UI-02：1.9.99 后槽位列表按族共享，但历史槽位 id 仍可能是 `chat-llamacpp-vulkan`，
       * 新调用却按具体变体生成 `chat-llamacpp-cuda` / `chat-llamacpp`，于是同族同 role 的槽位互相撞别名 409。
       * 未按新 id 找到时，复用同族同 role（或显式 alias 相同）的既有槽位 id，走替换并 carry 旧参数。
       */
      if (!exists) {
        const famOf = (b) => slotFamilyOfBackend(b)
        const sameFamSlot = (s) => s && famOf(s.backend) === famOf(backend)
        const byRole = (c.slots || []).find((s) => sameFamSlot(s)
          && String(s.role || 'chat') === role
          && (!aliasIn || !s.alias || s.alias === aliasIn))
        const byAlias = aliasIn ? (c.slots || []).find((s) => sameFamSlot(s) && String(s.alias || '').trim() === aliasIn) : null
        const reuse = byRole || byAlias
        if (reuse) { exists = reuse; slotId = reuse.id }
      }
      /**
       * 1.9.23：默认调用名 = **用途名**，不再是模型文件名。
       *
       * 旧写法 `role === 'chat' ? 文件名 : role` 有个明显的观感问题：
       * 同一张表里「翻译/检索/语音」显示用途名，「对话」却显示模型文件名
       * （用户截图反馈：「对话明明是 chat 为什么变成了模型名」）。
       *
       * 改成一律按 role 取名后：
       *   - 每一行的调用名都能表达**用途**，插件调用时语义自明；
       *   - 想用具体模型名也随时可以——填进「调用名」输入框即可覆盖；
       *   - 不影响路由：`_pickSlot` 用 modelIdsOf 同时匹配 alias / name /
       *     文件名 / 完整路径，所以 /v1/models 返回什么、客户端回传什么都能命中。
       *
       * 保留 `exists.alias` 是为了「重新添加同一 role 时沿用用户改过的名字」。
       */
      const alias = aliasIn || (exists && exists.alias) || role
      /**
       * 1.9.60 修：别名查重必须**按框架隔离**。
       *
       * 真机故障（用户截图）：当前框架已切到 CUDA、CUDA 下 0 个槽位，
       * 用户点「添加模型」加一个 chat → 服务端回 **409**，
       * 客户端又把这个 409 当成「配置被别处修改」→ 整个面板的写操作被锁死。
       *
       * 根因：这里跨**所有**后端查同名校验。Vulkan 那 4 个槽位
       * （memory/translate/vision/chat）的别名是 'chat' 等，
       * 于是给 CUDA 加同名用途的槽位必然撞名 —— 哪怕 CUDA 下根本没有任何槽位。
       *
       * 为什么跨框架重名其实是安全的：
       *   - `/v1/models` 与 router 的 INI 段名都只来自**当前框架**的活跃槽位
       *     （见 `activeSlots()` / `presetSectionName()`），同一时刻只会用一套；
       *   - 而多框架槽位是**有意持久化**的（切回去还在），重名是常态：
       *     切换框架时整套槽位会被迁移过去，天然产生 'chat-vulkan' 与 'chat-cuda'
       *     两个同别名槽位。若这里按全局查重，那些迁移出来的槽位连重新添加都不允许。
       *
       * 所以只在**同一框架内**保证别名唯一 —— 这才是有实际意义的约束。
       */
      /**
       * 1.9.99：槽位列表按族共享，重名检查也按族（llamacpp-cuda / llamacpp-vulkan 视为同一份列表）。
       * 1.9.124 修：Strata 与 llama.cpp 虽然同为 GGUF 文件族，但槽位/别名空间互相隔离；
       * 旧写法用 modelFamilyOfBackend 把当前 Strata 槽位和 llama.cpp 的 chat 槽位判成同族，
       * 切到 Strata 后点「加入调用表」必报 409「当前框架下已经有槽位在用 chat」。
       */
      const sameFam = (b) => slotFamilyOfBackend(b) === slotFamilyOfBackend(backend)
      const dup = (c.slots || []).find((s) => s.id !== slotId
        && sameFam(s.backend)
        && (s.alias || '').trim() === alias)
      if (dup) throw new ApiError(409, `当前框架下已经有槽位在用「${alias}」这个名字了，换个别名`)
      /**
       * 1.9.77 修 P0：**重新加入同一 role 的槽位时，必须保留已经调好的启动参数**。
       *
       * 现场（与 1.9.73「点一次就把参数丢了」同源，用户报的「设了启动参数、
       * 加入模型槽位后不生效」就是这条）：
       *   模型库 → 某模型 → 「启动参数」里设了 ctx-size / temp / -ngl →
       *   回调用表点「添加」（或换模型后重新添加同一 role）→
       *   这里用 svc.slotFor() 生成一个**全新的** fresh 槽位，只保留了 enabled，
       *   于是 `preset` / `extraArgs` / `contextWindow` / `think` 全部回落到默认值。
       *   参数还在模型库界面上显示「已设置 N 项」，但启动时已经没了。
       *
       * 保留范围：只保留**启动参数与运行偏好**。
       * 模型路径 / backend / args 模板必须以本次为准（换模型后不能还跑旧路径）。
       */
      const carry = {}
      if (exists) {
        for (const k of ['preset', 'extraArgs', 'think', 'idleSec', 'keepLoaded', 'tasks', 'reusePort']) {
          if (exists[k] !== undefined && exists[k] !== null) carry[k] = exists[k]
        }
      }
      // contextWindow：本次显式给了就用本次的，否则沿用已保存的，最后才回落 4096
      const cw = Number(body.contextWindow) > 0
        ? Number(body.contextWindow)
        : (exists && Number(exists.contextWindow) > 0 ? Number(exists.contextWindow) : 4096)
      /**
       * 1.9.78 修：**`svc.slotFor('strata', …)` 返回 null**。
       *
       * slotFor 只认 `llamacpp*` 前缀，其它 backend 一律 null。展开 null 得到 `{}`，
       * 于是槽位会变成「只有 carry 字段」的空对象——没有 model、没有 backend，
       * 落盘后就是一个坏槽位，下次启动直接 unknown slot。
       * 借用 llamacpp 的推断（name/alias/mmproj/embed）再把 backend 与本插件
       * 自己的 id（chat-strata，不带后端后缀）改回来。
       */
      const inferred = isStrataBackend(backend)
        ? {
          ...(svc.slotFor('llamacpp-vulkan', modelPath, { slotId, alias, role, contextWindow: cw }) || {}),
          id: slotId,
          backend,
          args: [],
          /**
           * name 用**模型文件名主干**，不要用 alias。
           *
           * normalizeSlot 有一条「显示名与模型不一致」的告警：slotFor 默认把
           * name 写成 alias（这里 alias='chat'），于是每次保存都会多一条
           * 「槽位 chat-strata 的显示名与模型不一致」——对用一个固定用途名跑任意模型的
           * Strata 来说，这条告警是纯噪音，还会把真正的问题淹没掉。
           * 面板的「用途」列读 role，不靠 name。
           */
          name: path.basename(String(modelPath).replace(/[\\/]+$/, '')).replace(/\.(gguf|strata)$/i, ''),
        }
        : svc.slotFor(backend, modelPath, { slotId, alias, role, contextWindow: cw })
      c.slots = (c.slots || []).filter((s) => s.id !== slotId)
      // 1.9.99：backend 存族名（llama.cpp → llamacpp；onnx → amd-hybrid）；
      // 1.9.124 修：Strata 必须保留具体变体（strata-cuda/hip/sycl），它的模型文件族也是 gguf，
      // 不能再被 modelFamilyOfBackend 的 gguf 分支改写成 llamacpp。
      const fam = slotFamilyOfBackend(backend)
      const storedBackend = isStrataBackend(backend) ? backend : (fam === 'gguf' ? 'llamacpp' : (fam === 'onnx' ? 'amd-hybrid' : backend))
      c.slots.push({ ...inferred, backend: storedBackend, ...carry, ...(exists && exists.enabled === false ? { enabled: false } : {}) })
      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      log(`新增多模型槽位 ${slotId}：${alias}（${backend}，role=${role}）`)
      /**
       * 第六轮 R6-UI-01：返回完整槽位（含 carry 进来的 preset/extraArgs/args/contextWindow 等），
       * 面板自动加入后直接用它回填启动参数弹窗；旧实现只回最小 id/role/backend，
       * 弹窗把缺失字段当空，保存时把刚保留的启动参数全部清空。
       */
      const storedSlot = (c.slots || []).find((s) => s && s.id === slotId) || { ...inferred, backend: storedBackend, ...carry }
      return { ok: true, slot: { ...storedSlot, id: slotId, callAs: alias, role: storedSlot.role || role, backend: storedSlot.backend || backend } }
    },
    /**
     * 1.9.23：给槽位改名（设置 alias = 对外 model id）。
     *
     * 为什么需要这个接口：
     *   历史主槽位（「用于启动」建的）从来没有 alias，所以它在调用表里
     *   只能显示模型文件名。用户看到「用途=对话、调用名=hy-mt2-flash:1.8b」
     *   会觉得错乱——但直接把它显示成「对话」又是骗人的，因为 role 名
     *   并不在 `modelIdsOf()` 里，调用会 404。
     *
     *   所以给一个「改名」入口，让用户自己把调用名设成用途名（或任意短名）。
     *   改完之后 `/v1/models` 会广告这个新名字，调用即命中。
     *
     * 注意：不能把 alias 设成与别的槽位重名，否则 router 段名冲突/路由歧义。
     */
    renameSlot: async (body) => {
      const id = String((body && body.id) || '').trim()
      const aliasIn = String((body && body.alias) || '').trim()
      if (!id) throw new ApiError(400, '请指定要改名的槽位 id')
      if (!aliasIn) throw new ApiError(400, '调用名不能为空')
      /**
       * 调用名会被直接塞进 HTTP 请求的 model 字段，也会成为 router 的 INI 段名。
       * 段名里出现换行/方括号会破坏 INI 结构；空白会让命令行解析出问题。
       * 统一收紧到「字母数字 + . _ : -」，够用且不会踩到这两种坑。
       */
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(aliasIn)) {
        throw new ApiError(400, '调用名只能用字母、数字、点、下划线、冒号、连字符，长度 1–64')
      }
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)
      /**
       * 1.9.60：改名查重同样**按框架隔离**（与 addSlot 一致）。
       *
       * 跨框架重名是安全的：对外 model id 与 router INI 段名都只来自
       * **当前框架**的活跃槽位（`activeSlots()` / `presetSectionName()`），
       * 同一时刻只用一套；而多框架槽位是有意持久化的，重名本来就是常态
       * （切换框架迁移槽位时必然产生 chat-vulkan 与 chat-cuda 同别名）。
       *
       * 按全局查重会导致：切到新框架后想给某个槽位改名，只要旧框架有同名就 409，
       * 用户完全无法理解「我当前框架里明明没这个名字」。
       */
      const hitFam = slotFamilyOfBackend(hit.backend)
      const dup = (c.slots || []).find((s) => s.id !== id
        && slotFamilyOfBackend(s.backend) === hitFam
        && String(s.alias || '').trim().toLowerCase() === aliasIn.toLowerCase())
      if (dup) throw new ApiError(409, `当前框架下已经有槽位在用「${aliasIn}」这个名字了，换一个`)
      const old = String(hit.alias || '')
      hit.alias = aliasIn
      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      /**
       * router 槽位的段名由 alias 决定，改名后必须重建 preset 并重启 router
       * 才会生效；否则 /v1/models 还是旧名字。这里主动停掉相关进程，
       * 让下次请求按新配置重新拉起。
       */
      try {
        for (const s of sup.slots.values()) {
          if (s.id === id) { sup._kill(s); break }
        }
      } catch { /* 没在跑就无所谓 */ }
      log(`槽位改名 ${id}：${old || '(无)'} → ${aliasIn}`)
      return { ok: true, id, alias: aliasIn, previous: old }
    },
    /**
     * 1.9.49：**设置模型级启动参数**（用户要求）。
     *
     * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」。
     *
     * ── 为什么是写到槽位的 `extraArgs` ──
     * 两条启动路径都认这个字段，且不用改它们：
     *   ① router 模式：`buildPresetIni()` 把每个槽位变成一个 INI 段，
     *      其 `const extra = s.extraArgs || s.args || []` 会逐项翻译成 `key = value`；
     *   ② 单进程模式：`supervisor._spawn()` 末尾 `args.push(...(s.extraArgs || []))`。
     * 所以这里只负责「把用户输入规范化后存进配置」，启动时自然生效。
     *
     * ── 输入形态 ──
     * 前端传一个字符串（用户敲的整行参数），这里按 shell 风格切分成数组。
     * 也接受数组（以后若有结构化编辑器可直接传）。
     *
     * ── 安全 ──
     * `supervisor._spawn()` 已拦 `--host`（禁止监听非回环，绕过代理鉴权）。
     * 这里再挡两类**结构破坏型**参数，因为它们会导致「进程起不来且原因难查」：
     *   - `-m/--model`、`--port`、`--alias`、`--models-*`：由插件自己管，
     *     用户改了会让槽位与调用名/端口脱节（router 路径本来就过滤掉它们）；
     *   - 换行/裸引号：会把 INI 结构写坏。
     * 过滤而非报错，是为了「参数能被安全忽略」比「整次保存失败」体验好；
     * 但要**把被忽略的项如实返回**给面板提示，绝不静默丢弃。
     */
    setSlotArgs: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!id) throw new ApiError(400, '请指定要设置参数的槽位 id')
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)

      /**
       * 按 shell 风格切分：去掉换行，识别成对的单/双引号，
       * 使 `--lora "D:\a b\x.gguf"` 这类带空格的值不被切散。
       * 引号本身不进入结果（与命令行语义一致）。
       */
      const tokenize = (text) => {
        const s = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ')
        const out = []
        let cur = ''
        let quote = ''
        let has = false
        for (let i = 0; i < s.length; i += 1) {
          const ch = s[i]
          if (quote) {
            if (ch === quote) { quote = ''; continue }
            cur += ch; has = true; continue
          }
          if (ch === '"' || ch === "'") { quote = ch; has = true; continue }
          if (/\s/.test(ch)) {
            if (has) { out.push(cur); cur = ''; has = false }
            continue
          }
          cur += ch; has = true
        }
        if (has) out.push(cur)
        return out
      }

      const rawList = Array.isArray(body.extraArgs)
        ? body.extraArgs.map((x) => String(x))
        : tokenize(body.argsText)
      // 审计修复：没有提交命令行字段时不能把 tokenize(undefined)=[] 当成『清空』。
      // 只有 preset 的请求（文档说可单独提交）不应顺手删掉已有 extraArgs。
      const extraArgsProvided = !!(body && (Object.hasOwn(body, 'extraArgs') || Object.hasOwn(body, 'argsText')))
      const effectiveRawList = extraArgsProvided ? rawList : []
      // 逐项 trim；空项不要（连续空格/行尾空格不该变成空参数）
      const flat = effectiveRawList.map((x) => String(x).trim()).filter(Boolean)

      // 插件自管参数 + 结构破坏项 → 过滤并记下来告诉用户
      const ignored = []
      /**
       * 注意 `-m` 与 `-c` 要精确匹配（不能用 `^-m` 前缀，那会误伤 `-mmproj`、
       * `-md` 等合法短参）。同样 `--model` 用完全相等，避免误伤
       * `--model-url`（未来可能支持）。
       *
       * 1.9.79 修：上一句原来只是**注释**（下面那行写的是 `/^--models?-/`，
       * `models?` 会把 `--model-` 一起前缀匹配）。于是 `--model-draft` /
       * `--model-url` 被当成插件自管参数过滤掉，精确匹配那句承诺没兑现。
       * 只保留 `--models-*` 前缀（--models-preset / --models-max / --models-dir）。
       */
      const SELF_MANAGED = new Set(['-m', '-c', '--model', '--port', '--host', '--alias'])
      const SELF_MANAGED_PREFIX = /^--models-/
      const clean = []
      for (let i = 0; i < flat.length; i += 1) {
        const tok = flat[i]
        const lower = tok.toLowerCase()
        const isSelf = SELF_MANAGED.has(lower) || SELF_MANAGED_PREFIX.test(lower)
          || /^--(model|port|host|alias)=/.test(lower)
        if (isSelf) {
          ignored.push(tok)
          // 形如 `--port 8080`：值也要一起跳过，否则它会变成孤立参数
          const next = flat[i + 1]
          if (tok.indexOf('=') < 0 && next !== undefined && !next.startsWith('-')) {
            ignored.push(next)
            i += 1
          }
          continue
        }
        clean.push(tok)
      }

      /**
       * 1.9.52：**同时保存图形化参数（preset）和手填命令行（extraArgs）**。
       *
       * 用户要的是「像 LM Studio 那样」的界面，但命令行不能砍——懂的人要能一步到位。
       * 两者是**同一套优先级**里的两层：
       *
       *     手填命令行 (extraArgs)  >  图形化参数 (preset)  >  槽位模板 args  >  结构字段
       *
       * `body.preset` 是对象形态（基础模式 + 高级模式的表单）；
       * `body.argsText` / `body.extraArgs` 是高级模式里的命令行输入框。
       * 两个都可以单独提交，也可以一起提交（一起提交时命令行优先）。
       *
       * preset 走 `normalizePreset()` 白名单校验：只认 `lib/slot-params.mjs`
       * 里声明过的键，防止绕过界面向配置里塞 `--host 0.0.0.0` 这类东西。
       */
      let presetSaved = null
      let presetRejected = []
      if (body && Object.hasOwn(body, 'preset')) {
        const { preset, rejected } = normalizePreset(body.preset, isStrataBackend(hit.backend) ? ['thinking'] : [])
        presetSaved = preset
        presetRejected = rejected
        if (Object.keys(preset).length) hit.preset = preset
        else delete hit.preset
        /**
         * 1.9.98：**上下文长度同步到结构字段**。
         * 参数弹窗里改的 ctx-size 只写进 preset，而调用表的「上下文」列读的是
         * 槽位的 contextWindow —— 于是设了 32K 列表还显示 4K（用户真机反馈）。
         * 同步后，列表/路由 INI/单进程覆盖逻辑都看同一个值。
         */
        if (Object.hasOwn(preset, 'ctx-size')) {
          const n = Number(preset['ctx-size'])
          if (Number.isFinite(n) && n > 0) hit.contextWindow = Math.round(n)
        }
      }

      // 存盘：空数组时**删掉**字段，别留一个 `extraArgs: []`
      // （否则配置里会多一行噪音，用户看不出「我到底设没设」）
      if (extraArgsProvided) {
        if (clean.length) hit.extraArgs = clean
        else delete hit.extraArgs
      }
      const savedExtraArgs = extraArgsProvided ? clean : (Array.isArray(hit.extraArgs) ? hit.extraArgs.slice() : [])

      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      /**
       * 参数只在**下次 spawn** 时生效。已在跑的进程继续用旧参数，
       * 所以这里主动回收该槽位（与 renameSlot 一致），否则用户会以为「改了没反应」。
       * 注意：llama.cpp 槽位由共享 router 承载，回收它会连带停止同组其它已加载模型
       * （`_kill` 返回 shared 列出受影响的槽位）；这是 router 的整组语义，不能宣称只影响一个。
       */
      let killResult = null
      try {
        for (const s of sup.slots.values()) {
          if (s.id === id) { killResult = sup._kill(s); break }
        }
      } catch { /* 没在跑就无所谓 */ }
      const parts = []
      if (presetSaved && Object.keys(presetSaved).length) parts.push('参数 ' + Object.keys(presetSaved).length + ' 项')
      if (savedExtraArgs.length) parts.push('命令行 ' + savedExtraArgs.length + ' 项')
      log(`槽位 ${id} 启动参数已更新${parts.length ? '：' + parts.join('，') : '（已清空）'}`)
      return {
        ok: true, id,
        extraArgs: savedExtraArgs,
        ignored,
        preset: presetSaved || {},
        presetRejected,
        killed: !!(killResult && killResult.killed),
        reason: (killResult && killResult.reason) || '',
        shared: Array.isArray(killResult && killResult.shared) ? killResult.shared.slice() : [],
      }
    },
    removeSlot: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!id) throw new ApiError(400, '请指定要移除的槽位 id')
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)
      // 先把运行中的进程停掉，再删配置，避免留下孤儿进程
      try { const s = sup.slots.get(id); if (s) sup._kill(s) } catch { /* 没跑就无所谓 */ }
      /**
       * 1.9.26：删主槽位时，把 `pinned[backend]` 一起清掉。
       *
       * 主槽位是「用于启动」选出来的（`pinned[backend] = 模型路径`）。
       * 上一版界面不给主槽位移除按钮，用户删不掉；现在放开了，
       * 就必须保证删完之后配置里不留悬空引用——否则下次启动会去加载
       * 一个已经不存在的槽位，报错指向一个用户以为已经删掉的东西。
       */
      const wasMain = id === 'main' || String(id).startsWith('main-')
      if (wasMain) {
        const b = String(hit.backend || '')
        const fam = slotFamilyOfBackend(b)
        // 1.9.99：槽位按族共享，pinned 里同族的键（llamacpp-cuda/vulkan/rocm）都要清
        if (c.pinned && typeof c.pinned === 'object') {
          for (const k of Object.keys(c.pinned)) {
            if (k === b || (fam && slotFamilyOfBackend(k) === fam)) {
              delete c.pinned[k]
              log(`主槽位移除：已清掉 pinned[${k}]`)
            }
          }
        }
        // `main-<backend>` 与裸 `main` 都清一遍，避免残留
        if (c.pinned && typeof c.pinned === 'object') {
          for (const k of Object.keys(c.pinned)) {
            if (c.pinned[k] && String(c.pinned[k]) === String(hit.model || '')) delete c.pinned[k]
          }
        }
      }
      c.slots = (c.slots || []).filter((s) => s.id !== id)
      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      log(`移除槽位 ${id}${wasMain ? '（主槽位）' : ''}`)
      return { ok: true, wasMain }
    },
    /**
     * 1.9.127：设置槽位空闲 CD（冷却）时间 —— 用户手动填分钟，不再写死 180 秒。
     * 落盘 idleSec（秒）供 supervisor 使用；saveConfig 会 applyRuntimeConfig → sup.updateSlots，
     * 更新内存中的 idleSec（launchSignature 不含 idleSec，不会白白杀进程）。
     */
    setSlotIdle: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!id) throw new ApiError(400, '请指定槽位 id')
      const raw = body ? body.minutes : undefined
      const minutes = raw === '' || raw == null ? NaN : Number(raw)
      if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
        throw new ApiError(400, '空闲 CD 时间必须是 0–10080 的整数（单位：分钟）')
      }
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)
      hit.idleSec = minutes * 60
      saveConfig(c, { replace: true })
      log(`槽位 ${id} 空闲 CD 已设为 ${minutes} 分钟（${hit.idleSec} 秒）`)
      return { ok: true, id, minutes, idleSec: hit.idleSec }
    },
    /**
     * 1.9.29：一键启用当前框架下的全部槽位。
     *
     * 为什么需要这个接口：
     * 旧版本 `inference.mjs` 的 `candidate()` 在每次「启动推理」时，
     * 会把同框架的其他 LLM 槽位**强制 enabled=false**（单模型时代的遗留逻辑）。
     * 用户配好 4 个模型，一点启动就只剩 1 个能跑，另外 3 个留在配置里但被停用。
     *
     * 那个 bug 已在新版本修掉，但**存量数据不会自己好**：
     * 已经变 false 的槽位还是 false，用户重启后依然只有 1 个模型。
     *
     * 这里提供显式入口，让用户一次性恢复。做成显式按钮而不是启动时偷偷改，
     * 是因为无法区分「用户真的想停用」和「旧版本 bug 帮用户停用的」——
     * 猜错比不猜更糟。
     */
    enableAllSlots: async () => {
      const c = structuredClone(cfg())
      const backend = String(c.backendPref || '')
      /**
       * 审计修复：1.9.99 共享槽位存族名 `llamacpp`，而 backendPref 是 `llamacpp-cuda` 这类
       * 具体变体。按精确 backend 过滤永远为空，这个恢复入口直接 400。按 family 比较。
       */
      const fam = slotFamilyOfBackend(backend)
      const list = (c.slots || []).filter((s) => slotFamilyOfBackend(s.backend) === fam)
      if (!list.length) throw new ApiError(400, `当前框架 ${backend || '（未设置）'} 下没有槽位`)
      /**
       * 单模型框架下「全部启用」是没有意义的——它只能跑一个，
       * 全开会变成互相抢。直接拒绝并说清原因。
       */
      if (!supportsMultiModel(backend)) {
        throw new ApiError(409, `${backend} 是单模型框架，只能启用一个模型槽；要多模型请切到 llama.cpp 框架`)
      }
      let changed = 0
      for (const s of c.slots || []) {
        if (slotFamilyOfBackend(s.backend) !== fam) continue
        if (s.enabled === false) { s.enabled = true; changed += 1 }
      }
      if (changed) { saveConfig(c, { replace: true }); invalidateRuntimeCache() }
      log(`一键启用 ${backend} 下 ${changed} 个槽位（共 ${list.length} 个）`)
      return { ok: true, backend, total: list.length, changed }
    },
    /**
     * 1.9.70：槽位「常驻」开关（用户在「运行状态」卡片行尾点按钮）。
     *
     * 语义只有一条：**空闲回收跳过它**（supervisor._sweepIdle）。
     * 不是「挂了自动拉回」，也不是「常驻即已加载」——没跑起来就是没跑起来，
     * 下一次请求照样会触发加载，只是加载完之后不再被 idleSec 卸掉。
     *
     * 为什么不走 `POST config` 传 slots：见 lib/panel-api.mjs 里 slot/keep 的注释
     * （applyPatch 对 slots 是整体替换，只传一个槽位会把其他槽位全删掉）。
     */
    setSlotKeep: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!id) throw new ApiError(400, '请指定要设置常驻的槽位 id')
      if (typeof (body && body.on) !== 'boolean') throw new ApiError(400, 'on 必须是布尔值')
      const keep = body.on === true
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)
      /**
       * 1.9.70：**容量一致性校验**。
       *
       * llama.cpp 的 router 用 `--models-max`（默认取槽位数）做 LRU，
       * 超出上限时它自己会卸掉某个模型——包括我们标了常驻的那个。
       * 不校验的话用户会看到「开了常驻还是被卸」，而面板上没有任何解释。
       *
       * 只在**同一个 router（同一 backend）内**比较：不同框架是不同的进程/显存池。
       */
      if (keep) {
        const backend = String(hit.backend || '')
        if (backend.startsWith('llamacpp')) {
          const peers = (c.slots || []).filter((s) => s.enabled !== false && String(s.backend || '') === backend)
          // 本次改动生效后的常驻数：别的槽位已有的常驻 + 当前这个（要设成 ON）
          const keepCount = peers.filter((s) => s.keepLoaded === true && s.id !== id).length + 1
          const cap = Number(c.routerMaxModels) || Math.max(2, peers.length)
          if (keepCount > cap) {
            throw new ApiError(409, '当前框架最多同时驻留 ' + cap + ' 个模型（routerMaxModels），已经设了 ' + (keepCount - 1) + ' 个常驻；再设这个会在容量压力下被 LRU 卸载，请先调大 routerMaxModels 或取消别的常驻。')
          }
        }
      }
      hit.keepLoaded = keep
      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      /**
       * 1.9.70：**只改策略，不动进程**。
       *
       * 打开常驻时**不**顺手 ensure()：用户此刻要的是「以后别卸」，
       * 不是「现在立刻吃掉显存」（他可能正要腾显存去跑别的）。
       * 关闭常驻时也**不**立刻回收：把「策略开关」变成「强杀」是两回事，
       * 要立刻腾地方请用既有的「回收槽位」（slot/evict，带二次确认）。
       */
      log(`槽位 ${id} 常驻 ${keep ? 'ON' : 'OFF'}`)
      return {
        ok: true,
        id,
        keepLoaded: keep,
        config: publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version }),
        rev: typeof store.revision === 'function' ? store.revision() : '',
      }
    },
    /* ------------------------------------------------------------------
     * 1.9.36：agent 间通信通道（mailbox）
     *
     * 为什么需要它：跨设备让两个 agent 协作时，原来只能靠 dsh-sync 的
     * `state.lastText` 取对方会话正文。那条路有两个硬伤：
     *
     *   1. **截断**：`listSessions()` 曾把正文压到 400 字。一份排查报告
     *      几千字，拿到的是残句，只能反复追问补齐——一次验证被拆成几十轮。
     *      （该上限已提到 8000，但轮询接口终究不该承担长文本传输。）
     *   2. **语义不对**：`lastText` 是「会话最后一轮的正文」，是给人看的
     *      摘要。拿它当进程间消息总线，等于用日志当管道：能传，但
     *      没有投递保证、没有消息边界、也传不了文件。
     *
     * mailbox 用真正的队列语义解决：正文存磁盘不截断（1 MB/条）、
     * 取走即删（也可 peek）、附件登记路径、收件箱互相隔离。
     *
     * 惰性创建：不用这个功能的人不会在 dataRoot 下多出目录。
     * ------------------------------------------------------------------ */
    /**
     * 注意参数顺序：panel-api 调用 handler 的签名是 `fn(body, req, meta)`，
     * **body 在前**。这里第一版写成了 `(req, body)`，body 恒为 undefined，
     * 于是投递一律报「既没有正文也没有附件」——一个参数顺序让整个功能全废。
     */
    mailboxPost: async (body) => mailbox().post(body || {}),
    mailboxTake: async (body) => mailbox().take(body || {}),
    mailboxStats: async () => mailbox().stats(),
    mailboxClear: async (body) => mailbox().clear(body || {}),
    /**
     * 1.9.76：**槽位任务分类**（用户在调用表里点「可做的事」勾选）。
     *
     * 语义：改写这个模型「能干什么」——不是改 role（role 是对外调用名，
     * 动了会让已配好的插件 404）。勾多了不会让模型变强，只是如实告诉
     * 下游「它可以试试这些任务」；勾少了则明确收回能力声明。
     *
     * 传空数组 = 回到「按 role 默认推导」（不是"什么都不能做"）——
     * 这是撤销误勾的唯一自然操作。
     *
     * 位置说明：放在 mailbox 段之后，是为了不让它夹在 setSlotKeep 与那段
     * 分隔注释之间——测试（keep-loaded-handler-1970）按「setSlotKeep 之后第一个
     * 分隔注释」抠真实实现，夹一个新 handler 会把它的函数体截断成语法错误。
     */
    setSlotTasks: async (body) => {
      const id = String((body && body.id) || '').trim()
      if (!id) throw new ApiError(400, '请指定槽位 id')
      const raw = Array.isArray(body && body.tasks) ? body.tasks : null
      if (!raw) throw new ApiError(400, 'tasks 必须是数组（传空数组 = 恢复按用途默认推导）')
      const c = structuredClone(cfg())
      const hit = (c.slots || []).find((s) => s.id === id)
      if (!hit) throw new ApiError(404, `没有这个槽位：${id}`)
      const known = normalizeTasks(raw)
      if (raw.length && !known.length) throw new ApiError(400, 'tasks 里没有可识别的任务名（先看面板任务分组）')
      hit.tasks = known
      saveConfig(c, { replace: true })
      invalidateRuntimeCache()
      log(`槽位 ${id} 的任务分类已保存：${known.length ? known.join(',') : '（按 role 默认）'}`)
      return {
        ok: true,
        id,
        tasks: known,
        capabilities: tasksForSlot(hit),
        config: publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version }),
        rev: typeof store.revision === 'function' ? store.revision() : '',
      }
    },
    hybridStatus: async () => (hybrid ? hybrid.status() : { ok: false, enabled: false, reason: '混合推理模块未加载' }),
    // 1.7.0：OGA 一键部署。GET 只回快照（复用面板 3 秒轮询）；POST start 后台跑并立刻返回，进度看轮询。
    ogaSetup: async () => ({ ok: true, ...ogaSetup.state() }),
    startOgaSetup: async (body) => ({ ok: true, ...(await ogaSetup.start(body || {})) }),
    cancelOgaSetup: async () => ({ ok: true, ...ogaSetup.cancel() }),
    hybridConfig: async () => { throw new ApiError(410, '请求级混合已退役，请配置 OGA 环境后通过推理框架选择 AMD 混合') },
    hybridBench: async () => { throw new ApiError(410, '旧双模型基准已退役；OGA 性能须使用同一 hybrid ONNX 模型实测') },
    updates: async () => ({ ok: true, ...updater.state(), strata: strataLatestSnapshot() }),
    checkUpdates: async () => {
      const [updates] = await Promise.all([
        updater.check(true),
        strataUpdateAvailability(true).catch(() => null),
      ])
      return { ok: true, ...updates, strata: strataLatestSnapshot() }
    },
    // 1.9.71：**立即返回**，下载/校验/解压在后台跑（见 framework-update 的 installAsync 注释）。
    // 前端拿到 `started:true` 后照常走 refresh() + 3 秒轮询，进度从 state.updates.progress 读。
    // 同步前置校验（未知框架 / 没有可用更新 / 已有任务在跑）在 installAsync 里先做，失败照常 400/409。
    installUpdate: async (body) => {
      /**
       * 1.9.79：更新是**替换固定目录**（runtimes/llama-cuda），Windows 上不能 rename
       * 正在运行的 exe 所在目录。所以下载开始前先把推理停掉 —— 这也是用户语义上
       * 会接受的事（更新运行时本来就得重启推理）。失败不影响安装流程。
       */
      try { if (sup && typeof sup.killAll === 'function') sup.killAll() } catch { /* ignore */ }
      return { ok: true, ...updater.installAsync(String((body && body.id) || ''), body || {}) }
    },
    startupArgs: async () => ({ ok: true, ...startupArgsSummary() }),
    reloadStartupArgs: async () => {
      ensureStartupArgsFile(cfg().dataRoot)
      return { ok: true, ...startupArgsSummary() }
    },
    resetStartupArgs: async () => {
      resetStartupArgsFile(cfg().dataRoot)
      return { ok: true, ...startupArgsSummary() }
    },
    openStartupArgs: async () => openInExplorer(startupArgsFile(cfg().dataRoot), true),
    logs: async (_b, req, extra) => {
      const n = Number(extra && extra.query && extra.query.get('tail')) || 200
      return { ok: true, file: log.file(), lines: log.lines(n) }
    },
    openLogs: async () => openInExplorer(log.file(), true),
    diagnostics: async () => ({
      ok: true,
      pluginVersion: version,
      configFile,
      dataRoot: cfg().dataRoot,
      logFile: log.file(),
      logSize: log.size(),
      ports: {
        front: (() => { try { return Number(new URL(sup.frontURL).port) } catch { return null } })(),
        slots: sup.status().slots.map((s) => ({ id: s.id, port: s.port, pid: s.pid })),
      },
      provider: { name: providerMgr.providerName(), models: providerMgr.models().length, error: providerMgr.lastError() },
      hybrid: hybrid ? hybrid.status() : null,
      // 1.3.3：鉴权决策可见化（排查"局域网 403"时一眼看出是否真的放开了免 token）
      auth: {
        lanOpen: String(cfg().bindHost || '127.0.0.1') !== '127.0.0.1',
        bindHost: cfg().bindHost || '127.0.0.1',
        lanNoAuth: cfg().lanNoAuth === true,
        allowLanNoToken: (sup && sup.opts && sup.opts.allowLanNoToken === true) || false,
        apiTokenLength: String(cfg().apiToken || '').length,
        controlPlaneLocalToken: (sup && sup.opts && sup.opts.controlPlaneLocalToken !== false) || false,
      },
      node: process.version,
      platform: process.platform,
    }),
    // ---- 兼容端点 ----
    detectFlm: async () => {
      const found = await deepFindFlmExe({ timeoutMs: 8000, maxDirs: 4000 })
      if (!found) {
        // 1.9.15：找不到 flm.exe 时，**顺手清掉配置里指向不存在文件的旧路径**。
        // 对端真实案例：`exePath = E:\Bonsai2-Lab\fastflowlm\flm.exe`（早已不存在），
        // 面板「推理运行时」就一直在「未安装」下面挂着这个失效路径，用户看到就懵：
        // 「为什么会有 E:\Bonsai2-Lab\fastflowlm\flm.exe 这个路径？」
        // 清掉后界面不再显示假信息；用户真装了 FLM 再探测一次就会写回。
        const c = cfg()
        const dead = [c.flmExe, c.exePath].filter((p) => p && !isFile(p))
        if (dead.length) {
          // exePath 的默认值是相对名 `flm`（走 PATH 查找），不是空串
          saveConfig({ flmExe: '', exePath: 'flm' })
          invalidateRuntimeCache()
          return { ok: false, error: '没找到 flm.exe；已清除配置里失效的旧路径（' + dead.join(' / ') + '），可以直接填绝对路径' }
        }
        return { ok: false, error: '没找到 flm.exe；可以直接填绝对路径' }
      }
      saveConfig({ flmExe: found, exePath: found })
      invalidateRuntimeCache()
      return { ok: true, exePath: found, flmExe: found }
    },
    migrateFlm: async () => {
      const r = await svc.migrateFlmDir((got, total) => { svc.download = { file: 'flm-migrate', got, total, state: 'running' } })
      svc.download = null
      invalidateRuntimeCache()
      return { ok: true, ...(r || {}) }
    },
    mods: async () => ({ ok: true, dir: svc.modsDir(), models: svc.listModels() }),
    downloadModsModel: async (body) => {
      const r = await svc.downloadModel(body || {})
      invalidateRuntimeCache()
      return { ok: true, ...(r || {}) }
    },
    openMods: async () => { svc.openModelsDir('llamacpp'); return { ok: true, dir: svc.modsDir() } },
    removeRuntime: async (body) => {
      const id = String((body && (body.id || body.backend)) || 'llamacpp-vulkan')
      const r = await svc.removeAddon(id)
      invalidateRuntimeCache()
      // 1.9.0：卸载后必须把配置里指向已删目录的那条路径清掉，否则面板继续显示「已安装」
      // （inference.snapshot 的 installed 判定读 runtimePaths，不读磁盘）；FLM 的 exe 在用户目录里，不动。
      try {
        if (id !== 'flm' && cfg().runtimePaths && cfg().runtimePaths[id]) {
          await inference.configure({ runtimePaths: { [id]: '' } })
        }
      } catch (e) {
        log(`卸载后回写配置失败（目录已删除）：${(e && e.message) || e}`)
      }
      return { ok: true, ...(r || {}) }
    },
    resolve: async () => {
      const r = await svc.resolve(true)
      return { ok: !!r.chosen, chosen: r.chosen, exe: r.exe, devices: r.devices, skipped: r.skipped }
    },
  }

  const policy = createRequestPolicy({
    getOrigin: () => panelOrigin(),
    getToken: () => cfg().apiToken || '',
    getRevision: () => (typeof store.revision === 'function' ? store.revision() : ''),
    confirmRoutes: ['runtime/remove', 'flm/migrate', 'model/delete', 'slot/evict', 'startup-args/reset', 'updates/check', 'oga/setup/start'],
    log,
  })

  panel = createPanelApi({
    ...handlers,
    // 审计 P0-A/HC-01：同源/CSRF 由插件自己校验（宿主 webServer 不提供认证/来源策略）
    policy,
    requireConfirm: ['runtime/remove', 'flm/migrate', 'model/delete', 'mods/tidy', 'strata/install', 'strata/install-variant', 'slot/evict', 'startup-args/reset', 'updates/check', 'oga/setup/start'],
    getRevision: () => (typeof store.revision === 'function' ? store.revision() : ''),
    securityHeaders: true,
  })

  /* --------------------------------------------------------- 7. 生命周期 */

  function applyRuntimeConfig() {
    if (applyingRuntime) return          // 防递归：hybrid.configure → saveConfig → applyRuntimeConfig
    applyingRuntime = true
    try {
      const c = cfg()
      if (sup) {
        sup.opts.apiToken = c.apiToken || ''            // 修 A3：token 实时生效，不再构造期快照
        // 1.2.0：局域网免 token（仅推理）随配置实时生效
        sup.opts.allowLanNoToken = c.lanNoAuth === true
        sup.opts.exePath = c.exePath
        sup.opts.readyTimeoutSec = Number(c.readyTimeoutSec) || 180
        sup.opts.runtimeEnabled = c.runtimeEnabled !== false
        sup.updateSlots(inference ? inference.project(c) : activeSlots(c))
        // 1.1.0+：局域网开关/端口变化即时重绑，不再要求重启 DSH
        if (sup.server && !sup.disposed) {
          const wantBind = String(c.bindHost || '127.0.0.1')
          const wantPort = Number(c.frontPort) || 0
          if (!appliedNet) appliedNet = { bindHost: wantBind, frontPort: wantPort }
          else if (appliedNet.bindHost !== wantBind || appliedNet.frontPort !== wantPort) {
            appliedNet = { bindHost: wantBind, frontPort: wantPort }
            Promise.resolve()
              .then(() => sup.rebind({ bindHost: wantBind, frontPort: wantPort }))
              .then((url) => {
                log(`监听已即时切换：${url}`)
                writeRuntimeFile()
                try { probe && probe.invalidate && probe.invalidate() } catch { /* ignore */ }
              })
              .catch((e) => log(`监听切换失败（已回退旧监听；若面板仍显示旧地址可重启 DSH）：${(e && e.message) || e}`))
          }
        }
      }
      if (svc) { svc.pref = c.backendPref || 'auto'; svc.flmExe = c.flmExe || c.exePath; svc.root = c.dataRoot }
      /**
       * 1.9.79：启动早期 `saveConfig()`（比如迁移后改写配置路径）会走到这里，
       * 而 `providerMgr` 要到更晚才创建 —— 原来直接 `providerMgr.refresh()` 抛
       * `Cannot read properties of null (reading 'refresh')`，被 catch 后打一条
       * 「provider 重建失败」的假警告（日志里每次迁移都有一条）。
       * 没建好就说明这次配置变化跟 provider 无关，跳过即可。
       */
      if (providerMgr) {
        try { providerMgr.refresh() } catch (e) { log(`provider 重建失败：${(e && e.message) || e}`) }
      }
      // OGA configuration is read by the worker at spawn; no secondary config writer.
    } finally { applyingRuntime = false }
  }

  function openInExplorer(file, select) {
    try {
      if (!file) throw new Error('没有文件路径')
      const target = path.resolve(String(file))
      // 审计 PA-06：路径来自配置时不得是 UNC（\\host\share）或越出数据根，
      // 否则 existsSync/mkdirSync/explorer 会发起 SMB 连接导致 NetNTLM 外泄。
      if (/^[\\/]{2}/.test(String(file))) throw new Error('拒绝 UNC 路径（可能泄露凭据）')
      const roots = [cfg().dataRoot, path.dirname(configFile)].filter(Boolean).map((r) => path.resolve(r) + path.sep)
      const inside = roots.some((r) => target.toLowerCase().startsWith(r.toLowerCase()))
      if (!inside) throw new Error('路径不在数据根/配置目录内，拒绝打开')
      if (!fs.existsSync(target)) fs.mkdirSync(path.dirname(target), { recursive: true })
      // 1.9.11：原来只建了父目录，文件本身不存在；而 `explorer.exe /select,<不存在的文件>`
      // 在 Windows 上是**静默失败**（不跳窗、不报错），用户点「打开参数文件」就是"没反应"。
      // 参数文件属于本插件自己生成的文件，打开前先按默认模板补齐即可（幂等）。
      if (path.basename(target) === 'startup-args.json' && !fs.existsSync(target)) {
        ensureStartupArgsFile(cfg().dataRoot)
      }
      // 补齐后仍不存在：不要假装打开了，如实报错让面板能提示
      if (!fs.existsSync(target)) return { ok: false, error: '文件不存在：' + target }
      spawn('explorer.exe', [select ? '/select,' + target : target], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
      return { ok: true, file: target }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }

  async function startAll() {
    ensureStartupArgsFile(cfg().dataRoot)
    clearRuntimeFile()
    // 1.9.14：后台预取核显显存（dxdiag 一次实测 19 秒）。
    // 必须 fire-and-forget——绝不能让插件启动等它，否则首屏 stuck。
    // 拿到后会写 <dataRoot>/.cache/dxdiag-vram.json，下次探测就有准确容量。
    try { warmDxdiagVram({ cacheDir: cfg().dataRoot }) } catch { /* 预热失败不影响启动 */ }
    await sup.start() // A failed bind must not be logged as a ready service.
    writeRuntimeFile()
    /**
     * 1.9.78：清理上一次插件**被强杀**时留下的 Strata 服务。
     *
     * 它们不在 DSH 的 Job Object 里：正常退出我们 stopAll 过了，只有崩溃/强杀会漏。
     * 只停 preset 以 dsh- 开头的（本插件起的），不动用户自己 strata launch 的。
     * fire-and-forget + 延迟：探测要起一次 Python，绝不能挡首屏。
     */
    later(() => {
      strataSvc.cleanupOwned()
        .then((r) => { if (r && r.stopped) log(`清理遗留的 Strata 引擎 ${r.stopped} 个`) })
        .catch(() => {})
    }, 5000)
    // 审计 DEP-02/P0-C：绑定到非 loopback 却没有强 token 时，启动即告警（health 也会 fail）
    {
      const c = cfg()
      const lanOpen = String(c.bindHost || '127.0.0.1') !== '127.0.0.1'
      const weak = !c.apiToken || String(c.apiToken).length < 16
      if (lanOpen && weak) {
        log(`⚠ 安全告警：bindHost=${c.bindHost} 对局域网开放，但 apiToken ${c.apiToken ? '过弱（<16 字符）' : '未设置'}；非本机请求会被拒绝，建议设 ≥16 字符随机 Token 或改回 127.0.0.1`)
      } else if (lanOpen) {
        log(`安全提示：bindHost=${c.bindHost} 对局域网开放（Token 已设置，明文 HTTP 仍可被嗅探）`)
      }
    }
    // 修 A5/A6：模型清单在启动后异步取一次（供 normalize 标 stale），不在构造期同步扫盘
    try { const m = await modelsSnapshot(); store.models = m; store.set({}) } catch { /* ignore */ }
    applyRuntimeConfig()
    // 后台补环境：找不到 flm.exe 时有界扫盘（不阻塞启动）
    if (!isFile(cfg().flmExe) && !isFile(cfg().exePath) && patch.disableAutoDetect === false) {
      later(async () => {
        const found = await deepFindFlmExe({ timeoutMs: 8000, maxDirs: 4000 }).catch(() => '')
        if (found && !isFile(cfg().flmExe)) {
          saveConfig({ flmExe: found, exePath: found })
          log(`自动发现 FLM：${found}`)
        }
      }, 1200)
    }
    /**
     * 1.9.17：框架更新检查改为**只在启动时检查一次**（用户明确要求
     * 「框架更新应该改为启动时检查一次更新，而不是一直自动检查更新」）。
     *
     * 原实现就是这个语义（启动 3 秒后 check 一次），但存在两个让人感觉"一直在检查"的问题：
     *   1. 每次 DSH 重启都会联网，用户频繁重启时体感就是"老在检查"；
     *   2. 检查结果没有时间戳，面板无法说明"这是什么时候查的"，用户以为在实时轮询。
     *
     * 现在：仍然只在启动时查一次（不再有任何定时器），但这个"一次"带节流——
     * 距上次成功检查不足 AUTO_CHECK_MIN_GAP_MS（默认 6 小时）就跳过，
     * 并在 result 里带上 checkedAt，让面板能显示"上次检查：<时间>"。
     * 手动「检查更新」按钮不受节流影响（用户主动要求当然要立刻查）。
     */
    if (cfg().updateCheck !== false) {
      later(() => {
        const AUTO_CHECK_MIN_GAP_MS = 6 * 60 * 60 * 1000
        const last = Number(updater.lastCheckedAt && updater.lastCheckedAt()) || 0
        if (last && Date.now() - last < AUTO_CHECK_MIN_GAP_MS) {
          log(`跳过启动期运行时更新检查（上次 ${new Date(last).toLocaleString()}，未满 6 小时）`)
          return
        }
        updater.check(true).catch(() => {})
        strataUpdateAvailability(true).catch(() => {})
      }, 3000)
    }
    {
      // 审计 DEP-02：frontURL 为"可连接地址"恒为 127.0.0.1，日志同时给出真实绑定，避免误导
      let port = ''
      try { port = String(Number(new URL(sup.frontURL).port) || '') } catch { /* ignore */ }
      const bind = String(cfg().bindHost || '127.0.0.1')
      log(`就绪：代理 ${sup.frontURL}${bind !== '127.0.0.1' ? `（实际绑定 ${bind}:${port}，局域网可达）` : ''}`)
    }
    return sup.frontURL
  }

  function stopAll() {
    if (stopped) return
    stopped = true
    for (const t of timers) { try { clearTimeout(t) } catch { /* ignore */ } }
    timers.clear()
    try { hybrid && hybrid.dispose && hybrid.dispose() } catch { /* ignore */ }
    try { ogaSetup && ogaSetup.dispose && ogaSetup.dispose() } catch { /* ignore */ }
    try { providerMgr.dispose() } catch { /* ignore */ }
    /**
     * 1.9.78：Strata 的服务是**后台常驻**的（strata runtime host），不在 DSH 的
     * Job Object 里、也不随 sup.dispose() 消失。不显式停掉，关了 DSH 引擎还在
     * 占显存，下次启动还会因为端口/preset 冲突起不来。
     * 异步执行、不阻塞退出路径（stop 内部有 180s drain 语义）。
     */
    try { strataSvc && strataSvc.stopAll().catch(() => {}) } catch { /* ignore */ }
    try { sup && sup.dispose() } catch { /* ignore */ }
    clearRuntimeFile()
    try { if (typeof disposePanel === 'function') disposePanel() } catch { /* ignore */ }
    try { log('已停止，引擎与子进程已全部退出') } catch { /* ignore */ }
    log.close?.()
  }

  ctx.effect(() => {
    // 审计 HC-04：脱管 rejection 会被宿主当作致命错误（整机退出），这里必须兜住
    starting = startAll().catch((e) => { try { log(`启动失败：${(e && e.message) || e}`) } catch { /* ignore */ } })
    return () => { try { starting && starting.catch(() => {}) } catch { /* ignore */ } stopAll() }
  })

  // 面板路由（DSH webServer），失败只记日志：/npu/* 兼容端点仍然可用
  ctx.effect(() => {
    try {
      ctx.inject(['webServer'], (scoped) => {
        try {
          const server = scoped.get ? scoped.get('webServer') : null
          if (!server || typeof server.register !== 'function') { log('webServer.register 不可用：面板不可用，/npu/* 仍可'); return }
          webServerRef = server
          panelOrigin()
          disposePanel = scoped.effect(
            () => server.register({ kind: 'prefix', path: PANEL_PREFIX, handler: (req, res) => panel.handler(req, res) }),
            'dsh-npu: panel route',
          )
          panelMounted = true
          log(`面板路由已挂载 ${PANEL_PREFIX}（同源策略：${webOrigin || 'origin 未知'}）`)
          // 1.9.56：面板一挂载就后台预热（用户点开时就不用等 3.5 秒硬件探测）
          warmStateInBackground()
        } catch (e) { panelMounted = false; log(`面板路由挂载失败：${(e && e.message) || e}`) }
      })
    } catch (e) { log(`webServer 注入失败：${(e && e.message) || e}`) }
    return () => { try { if (typeof disposePanel === 'function') disposePanel() } catch { /* ignore */ } }
  })

  // 可选：给 agent 一个只读状态工具（审计 HC-02：必须走宿主 0.2.x 的 defineTool 契约）
  ctx.inject(['tools'], (tctx) => {
    try {
      const tools = tctx && (tctx.get ? tctx.get('tools') : tctx.tools)
      if (!tools || typeof tools.register !== 'function') { log('tools 服务不可用：npu_status 未注册'); return }
      const off = tools.register({
        name: 'npu_status',
        description: '查看本机 NPU/GPU 推理运行时状态（端口、槽位、模型、混合推理）。不启动任何模型。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute() {
          const snapshot = {
            config: publicConfig(cfg(), { configFile, providerModels: providerMgr.models(), version }),
            status: sup.status(),
            hybrid: hybrid ? hybrid.status() : null,
          }
          return JSON.stringify(snapshot, null, 2)
        },
      })
      tctx.effect(() => () => { try { if (typeof off === 'function') off() } catch { /* ignore */ } }, 'dsh-npu: npu_status')
      log('npu_status 工具已注册')

      /**
       * 1.9.61：agent 调度本机小模型的三件套（npu_roles / npu_run / npu_vision）。
       *
       * 只在这里装配，不在这里实现：找 role、算能力、拼请求、解析响应都在
       * lib/agent-tools(-service).mjs 里（纯函数 + 可注入 fetch，测试不需要起模型）。
       * 任何一项注册失败都只降级该项，不影响代理端口与其它工具。
       */
      if (cfg().agentTools !== false) {
        try {
          const defs = createAgentToolDefs({
            getConfig: () => cfg(),
            getStatus: () => (sup && typeof sup.status === 'function' ? sup.status() : { slots: [] }),
            getFrontUrl: () => (sup && sup.frontURL) || '',
    // 审计 R2-07：agent 工具点火必须真实触发 router 的按需加载（ensure 默认只保证进程就绪）。
    ensureSlot: (slotId) => sup.ensure(slotId, { warm: true }),
            readImageFile: (filePath) => readImageAsDataUrl(filePath),
            log,
          })
          for (const def of defs) {
            try {
              const offTool = tools.register(def)
              tctx.effect(() => () => { try { if (typeof offTool === 'function') offTool() } catch { /* ignore */ } }, `dsh-npu: ${def.name}`)
              log(`${def.name} 工具已注册`)
            } catch (e) {
              log(`${def.name} 注册失败（不影响其它工具）：${(e && e.message) || e}`)
            }
          }
          log('agent 工具就绪：模型按 role 调度，冷启动返回 warming 不阻塞')
        } catch (e) {
          log(`agent 工具装配失败（不影响插件本体）：${(e && e.message) || e}`)
        }
      }
    } catch (e) { log(`npu_status 注册失败（不影响插件本体）：${(e && e.message) || e}`) }
  })

  /**
   * 1.9.61：把「本机小模型怎么用」常驻到 agent 的系统提示里。
   *
   * 不写模型名、不写端口：全部指向 npu_roles（模型会换，写了就是过期信息）。
   * 订阅方式与陪伴记忆插件一致（agent/created → agent.ctx.systemPrompt.section），
   * 拿不到 systemPrompt 服务时静默跳过——工具本身仍然可用。
   */
  ctx.effect(() => {
    try {
      return ctx.on('agent/created', ({ agent } = {}) => {
        try {
          if (cfg().agentTools === false) return
          const sp = agent && agent.ctx && agent.ctx.systemPrompt
          if (!sp || typeof sp.section !== 'function') return
          ctx.effect(() => sp.section({
            name: 'plugin:dsh-npu/agent-tools',
            order: 8200,
            text: buildSystemSection(),
          }))
        } catch (e) { log(`系统提示注入失败（不影响工具）：${(e && e.message) || e}`) }
      })
    } catch (e) {
      log(`agent/created 订阅失败（不影响工具）：${(e && e.message) || e}`)
      return () => {}
    }
  })
}

/* 兼容：旧测试/运维脚本直接 import 这些工具函数 */
export { resolveDataRoot, flmCandidates, deepFindFlmExe, looksLikeDataRoot, publicConfig, timestamp, runtimeInstalled, providerModels, startupArgsFile, readStartupArgs, summarizeStartupArgs }

/**
 * router 重启判定用的 signature（1.9.73 修 P1-4）。
 *
 * 只含「槽位 id + 段名」是不够的：用户改 preset / mmproj / embed 时段名不变，
 * 于是 INI 变了、进程却不重启，参数静默不生效。这里把 **INI 内容** 也纳进来。
 * 用 sha256 前 16 位而不是整段文本：signature 会进 state、也可能进日志。
 *
 * @param {string} backend
 * @param {{text?: string, sections?: Array<{slotId:string, section:string}>}} built
 * @returns {string}
 */
export function buildRouterSignature(backend, built) {
  const b = built && typeof built === 'object' ? built : {}
  const base = b.text || (Array.isArray(b.sections)
    ? b.sections.map((x) => `${x.slotId}:${x.section}`).join('|')
    : '')
  const sigHash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 16)
  return String(backend || '') + '|' + sigHash
}
