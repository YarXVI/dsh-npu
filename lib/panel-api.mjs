/**
 * 面板 HTTP API —— 唯一路由表。
 *
 * 同一份 handler 挂两处：
 *   - `GET/POST /plugins/dsh-npu/panel/<suffix>`（DSH webServer，同源 cookie）
 *   - `/npu/<suffix>`（旧路径，代理端口上的兼容别名；明显不同于旧版的是返回形状统一成
 *     `{ok, ...}`，旧 `/npu/status` 仍由 supervisor 自己回原始状态，避免破坏运维脚本）
 *
 * 安全模型（P0-A / P0-D 修复）：
 *   - 面板路由挂在宿主的裸 `webServer.register` 上，**宿主不做任何同源/鉴权校验**；
 *     本层通过注入的 request policy 强制 Host / Origin / Sec-Fetch-Site /
 *     content-type / CSRF / confirm 六道规则（见 lib/request-policy.mjs）。
 *   - 旧 `/npu/*` 走代理端口的鉴权与来源校验（supervisor），这里保持向后兼容：
 *     不强制 CSRF、不跑面板策略，仍走 `authorize`（Bearer token / cookie）。
 *
 * 统一约定：
 *   - 成功一律 `{ok:true, ...}`；
 *   - 失败一律 `{ok:false, error:{message}}`，HTTP 状态码 4xx/5xx；
 *   - 契约 §3 的端点都在 ROUTES 里（测试直接遍历这张表做存在性校验）。
 */
import crypto from 'node:crypto'
import { HYBRID_MODES, MODES } from './config.mjs'
import { SECURITY_HEADERS } from './request-policy.mjs'

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length || ba.length === 0) return false
  return crypto.timingSafeEqual(ba, bb)
}

export const PANEL_PREFIX = '/plugins/dsh-npu/panel'
export const LEGACY_PREFIX = '/npu'

/** 契约 §3 冻结的端点表（顺序即文档顺序） */
export const ROUTES = Object.freeze([
  { method: 'GET', suffix: 'state', key: 'state', title: '面板总状态' },
  { method: 'POST', suffix: 'config', key: 'saveConfig', title: '写配置' },
  { method: 'GET', suffix: 'config', key: 'config', title: '读配置（兼容）' },
  { method: 'GET', suffix: 'health', key: 'health', title: '健康自检' },
  { method: 'GET', suffix: 'models', key: 'models', title: '模型清单' },
  { method: 'POST', suffix: 'model/select', key: 'selectModel', title: '选择模型进槽位' },
  { method: 'GET', suffix: 'backends', key: 'backends', title: '后端清单' },
  { method: 'POST', suffix: 'backend', key: 'setBackend', title: '切换后端' },
  { method: 'POST', suffix: 'runtime/stop', key: 'stopRuntime', title: '停止推理（只停引擎，不关按需启动）' },
  /**
   * 1.9.37：**必须有 start**。
   *
   * 原来只有 stop 没有 start。而 `configure()` 又明确拒绝修改
   * `runtimeEnabled`（「运行/混合状态由推理模式操作统一管理」），
   * 于是这个字段一旦变成 false 就**再无入口恢复**，只能手工改 json。
   *
   * 对端 测试机 就这么卡住的：runtimeEnabled=false，
   * 所有模型调用 503，面板上找不到任何重新开启的办法。
   */
  { method: 'POST', suffix: 'runtime/start', key: 'startRuntime', title: '开启按需启动并预热主模型' },
  // 开机自启动：必须经过 arm → enable 两步，enable 另有 confirm:true 与短时 token 校验。
  { method: 'GET', suffix: 'boot/status', key: 'bootStatus', title: '开机自启动状态' },
  { method: 'POST', suffix: 'boot/arm', key: 'bootArm', title: '开机自启动第一次确认' },
  { method: 'POST', suffix: 'boot/enable', key: 'bootEnable', title: '确认开启开机自启动' },
  { method: 'POST', suffix: 'boot/disable', key: 'bootDisable', title: '关闭开机自启动' },
  { method: 'POST', suffix: 'runtime/download', key: 'downloadRuntime', title: '安装运行时（直接装官方最新版，失败回退内置锁定版）' },
  { method: 'POST', suffix: 'model/download', key: 'downloadModel', title: '下载模型' },
  // 1.9.95：取消 / 暂停下载（pause=true 保留 .part 可续传，false 删除未完成文件）
  { method: 'POST', suffix: 'model/download/cancel', key: 'cancelDownload', title: '取消/暂停下载' },
  // 1.9.84：搜索 / 选文件（面板「下载 GGUF 模型」卡片的搜索流程）
  { method: 'POST', suffix: 'model/search', key: 'searchModels', title: '搜索 GGUF 模型（HuggingFace 镜像）' },
  { method: 'POST', suffix: 'model/files', key: 'listModelFiles', title: '列出仓库里的 GGUF 文件' },
  { method: 'POST', suffix: 'model/delete', key: 'deleteModel', title: '删除模型（移到回收站）' },
  /**
   * 1.9.79：整理模型目录（孤儿投影 / 空目录移到 trash）。
   * **必须进 ROUTES** —— 面板路由是白名单，只写 handler 不注册路由会直接 404
   * （mods/tidy 与 hint/dismiss 第一版就漏了这一步，实测 404）。
   */
  { method: 'POST', suffix: 'mods/tidy', key: 'modsTidy', title: '整理模型目录' },
  { method: 'POST', suffix: 'slot/warm', key: 'warm', title: '加载槽位' },
  { method: 'POST', suffix: 'slot/evict', key: 'evict', title: '回收槽位（省略 id = 全部）' },
  // 1.9.17：多模型同时推理（记忆检索 / 翻译 / 识图 / 语音各挂一个模型，
  // 全部走同一个 OpenAI 兼容端点，按请求里的 model 名分流）。
  { method: 'GET', suffix: 'slots', key: 'slots', title: '多模型槽位清单' },
  { method: 'POST', suffix: 'slot/add', key: 'addSlot', title: '新增多模型槽位' },
  { method: 'POST', suffix: 'slot/rename', key: 'renameSlot', title: '给槽位改名（设置对外调用名）' },
  { method: 'POST', suffix: 'slot/backend', key: 'setSlotBackend', title: '设置槽位运行框架' },
  /**
   * 1.9.49：**模型级启动参数**（用户要求）。
   *
   * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」。
   *
   * 为什么需要新接口而不是复用全局「启动参数文件」：
   *   全局那份是**按框架**（flm / llamacpp）配的，所有模型共享同一套参数。
   *   而用户真正缺的是**按模型**调参——比如给 embedding 模型单独开
   *   `--ubatch-size`、给视觉模型单独压 `-ngl`、给某个模型单独关掉
   *   flash-attn。这些粒度用全局文件做不到。
   *
   * 底层能力其实早就有：`buildPresetIni()`（router 路径）与
   * `supervisor._spawn()`（单进程路径）都会读槽位的 `extraArgs`，
   * 只是面板从来没有入口去写它。这个接口就是补这个缺口。
   */
 { method: 'POST', suffix: 'slot/args', key: 'setSlotArgs', title: '设置模型级启动参数' },
  { method: 'GET', suffix: 'slot/auto-tune', key: 'autoTuneStatus', title: '自动寻优状态' },
  { method: 'POST', suffix: 'slot/auto-tune/start', key: 'startAutoTune', title: '启动模型参数自动寻优' },
  { method: 'POST', suffix: 'slot/auto-tune/cancel', key: 'cancelAutoTune', title: '取消模型参数自动寻优' },
  { method: 'GET', suffix: 'tts/status', key: 'ttsStatus', title: '内置 TTS 引擎状态' },
  { method: 'POST', suffix: 'tts/install', key: 'ttsInstall', title: '安装/更新 ONNX TTS 运行时' },
  { method: 'POST', suffix: 'tts/stop', key: 'ttsStop', title: '卸载 TTS 模型释放显存' },
  { method: 'POST', suffix: 'tts/open-dir', key: 'ttsOpenDir', title: '打开 TTS 模型目录' },
  /**
   * 1.9.127：槽位空闲 CD（冷却）时间，按分钟设置；显存/空闲回收都要等最后一个调用结束并走完 CD。
   * 非破坏性策略位，不进 confirmRoutes。
   */
  { method: 'POST', suffix: 'slot/idle', key: 'setSlotIdle', title: '设置空闲 CD 时间（分钟）' },
  /**
   * 1.9.70：**槽位常驻开关**（用户在「运行状态」卡片行尾点「常驻 ON/OFF」）。
   *
   * 为什么必须独立成一条路由，而不是复用 POST config 传 slots：
   * `applyPatch()` 对 slots 是**整体替换**（只传一个槽位会把其他槽位全删掉）。
   *
   * 为什么**不**进 confirmRoutes：这不是破坏性操作（只是「空闲不回收」的策略位），
   * 加进去会让面板每次点按钮都弹二次确认，而且要在三份清单里同步改。
   */
  { method: 'POST', suffix: 'slot/keep', key: 'setSlotKeep', title: '设置槽位常驻（空闲不回收）' },
  /**
   * 1.9.76：**槽位的任务分类**（用户在调用表里勾「这个模型能做什么」）。
   *
   * 为什么不走 POST config：同 slot/keep —— applyPatch 对 slots 是整体替换，
   * 只传一个槽位会把其他槽位全删掉。也不进 confirmRoutes：它不是破坏性操作。
   */
  { method: 'POST', suffix: 'slot/tasks', key: 'setSlotTasks', title: '设置槽位可做的事（任务分类）' },
  { method: 'POST', suffix: 'slot/remove', key: 'removeSlot', title: '移除多模型槽位' },
  // 1.9.29：旧版 candidate() 会把同框架其他槽位强制停用，这里给显式恢复入口
  { method: 'POST', suffix: 'slot/enable-all', key: 'enableAllSlots', title: '一键启用当前框架的全部槽位' },
  /**
   * 1.9.36：**agent 间通信通道**（mailbox）。
   *
   * 为什么不复用现有接口：跨设备让两个 agent 协作时，原来只能靠
   * dsh-sync 的 `state.lastText` 取对方会话正文。那条路的两个硬伤：
   *   1. 截断——曾压到 400 字，一份报告拿到的是残句，只能反复追问；
   *   2. 语义不对——`lastText` 是给人看的会话摘要，不是消息总线，
   *      没有投递保证、没有消息边界、也传不了文件。
   *
   * mailbox 是真正的消息队列：正文存磁盘（上限 1 MB/条）不截断、
   * 取走即删（也可 peek）、支持附件登记路径、各收件箱互相隔离。
   *
   * 注意：这几个接口只在本机落盘，不参与 dsh-sync 的同步集合；
   * 跨设备传递仍由 dsh-sync 的 push/pull 负责。
   */
  { method: 'POST', suffix: 'mailbox/post', key: 'mailboxPost', title: '投递消息到收件箱' },
  { method: 'POST', suffix: 'mailbox/take', key: 'mailboxTake', title: '取消息（默认取走即删）' },
  { method: 'GET', suffix: 'mailbox/stats', key: 'mailboxStats', title: '各收件箱概览' },
  { method: 'POST', suffix: 'mailbox/clear', key: 'mailboxClear', title: '清空指定收件箱' },
  // 1.9.19：实时负载（侧边栏图标用）。轻量、短缓存、全空闲时不起任何子进程。
  { method: 'GET', suffix: 'load', key: 'load', title: '实时负载（框架/推理压力）' },
  { method: 'GET', suffix: 'hybrid/status', key: 'hybridStatus', title: '混合推理状态' },
  { method: 'POST', suffix: 'hybrid/config', key: 'hybridConfig', title: '混合推理配置' },
  { method: 'POST', suffix: 'hybrid/bench', key: 'hybridBench', title: '混合推理基准' },
  // 1.7.0：OGA 一键部署（只做能自动化的部分：Python 3.12、venv、AMD wheel、探测、回填配置；
  // AMD SDK 与 hybrid 模型包仍需人工准备，由快照里的 nextActions 明示）。
  { method: 'GET', suffix: 'oga/setup', key: 'ogaSetup', title: 'OGA 一键部署状态' },
  { method: 'POST', suffix: 'oga/setup/start', key: 'startOgaSetup', title: '一键部署 OGA 环境' },
  { method: 'POST', suffix: 'oga/setup/cancel', key: 'cancelOgaSetup', title: '取消 OGA 部署' },
  { method: 'GET', suffix: 'updates', key: 'updates', title: '运行时更新状态' },
  { method: 'POST', suffix: 'updates/check', key: 'checkUpdates', title: '检查运行时更新' },
  { method: 'POST', suffix: 'update', key: 'installUpdate', title: '安装运行时更新' },
  { method: 'GET', suffix: 'startup-args', key: 'startupArgs', title: '启动参数文件' },
  { method: 'POST', suffix: 'startup-args/reload', key: 'reloadStartupArgs', title: '重载启动参数' },
  { method: 'POST', suffix: 'startup-args/reset', key: 'resetStartupArgs', title: '恢复默认启动参数' },
  { method: 'POST', suffix: 'startup-args/open', key: 'openStartupArgs', title: '打开启动参数文件' },
  { method: 'GET', suffix: 'logs', key: 'logs', title: '最近日志' },
  { method: 'POST', suffix: 'logs/open', key: 'openLogs', title: '打开日志文件' },
  { method: 'GET', suffix: 'diagnostics', key: 'diagnostics', title: '诊断信息' },
  /** 1.9.79：记住「知道了」—— 用户点掉提示后刷新/重启都不再出现 */
  { method: 'POST', suffix: 'hint/dismiss', key: 'dismissHint', title: '记住已关闭的提示' },
  /** 1.9.79：Strata 和 llama.cpp 一样在面板里安装/更新 */
  { method: 'POST', suffix: 'strata/install', key: 'strataInstall', title: '安装最新版 Strata' },
  { method: 'POST', suffix: 'strata/install-variant', key: 'strataInstallVariant', title: '安装其他 Strata 版本（后端变体）' },
  { method: 'POST', suffix: 'strata/update', key: 'strataUpdate', title: '更新 Strata' },
  { method: 'POST', suffix: 'strata/remove', key: 'strataRemove', title: '卸载 Strata 运行时或变体' },
  { method: 'POST', suffix: 'tts/remove', key: 'ttsRemove', title: '卸载 ONNX TTS 运行时' },
  { method: 'POST', suffix: 'oga/remove', key: 'ogaRemove', title: '卸载 AMD OGA 运行时' },
  { method: 'POST', suffix: 'runtime/open-dir', key: 'runtimeOpenDir', title: '打开运行时目录' },
  /** stable-diffusion.cpp 统一托管运行时 */
  { method: 'GET', suffix: 'sd/status', key: 'sdStatus', title: 'stable-diffusion.cpp 运行时状态' },
  { method: 'POST', suffix: 'sd/install', key: 'sdInstall', title: '安装 stable-diffusion.cpp 运行时' },
  { method: 'POST', suffix: 'sd/update', key: 'sdUpdate', title: '更新 stable-diffusion.cpp 运行时' },
  { method: 'POST', suffix: 'sd/remove', key: 'sdRemove', title: '卸载 stable-diffusion.cpp 运行时' },
  /** 统一 AI 模型运行框架部署中心（Ollama / KoboldCpp / ComfyUI / whisper.cpp / sherpa-onnx / Piper / FFmpeg） */
  { method: 'GET', suffix: 'hub/frameworks', key: 'hubFrameworks', title: '查询 AI 运行框架中心状态' },
  { method: 'POST', suffix: 'hub/install', key: 'hubInstall', title: '安装 AI 运行框架' },
  { method: 'POST', suffix: 'hub/update', key: 'hubUpdate', title: '更新 AI 运行框架' },
  { method: 'POST', suffix: 'hub/remove', key: 'hubRemove', title: '卸载 AI 运行框架' },
  // 统一资源租约调度器 & 开放媒体后端 & 阶段批处理工作流
  { method: 'GET', suffix: 'scheduler/status', key: 'schedulerStatus', title: '资源租约调度器状态' },
  { method: 'POST', suffix: 'scheduler/evict', key: 'schedulerEvict', title: '释放空闲 GPU 资源' },
  { method: 'POST', suffix: 'scheduler/breaker/reset', key: 'schedulerBreakerReset', title: '重置驱动熔断器' },
  { method: 'POST', suffix: 'omni/recommend', key: 'omniRecommend', title: '全模态智能推荐框架与最优参数' },
  { method: 'POST', suffix: 'omni/prepare-and-start', key: 'omniPrepareAndStart', title: '全模态一键自动装框、探测最优值并启动' },
  { method: 'GET', suffix: 'omni/prepare-status', key: 'omniPrepareStatus', title: '查询全模态一键准备进度' },
  { method: 'GET', suffix: 'media/status', key: 'mediaStatus', title: '生图/生视频/ffmpeg 媒体后端状态' },
  { method: 'POST', suffix: 'media/image/test', key: 'mediaImageTest', title: '测试开放生图原子接口' },
  { method: 'GET', suffix: 'workflows', key: 'workflowsList', title: '视频/图文工作流项目列表' },
  { method: 'POST', suffix: 'workflow/start', key: 'workflowStart', title: '启动视频/图文工作流' },
  { method: 'POST', suffix: 'workflow/cancel', key: 'workflowCancel', title: '取消工作流' },
  { method: 'POST', suffix: 'workflow/resume', key: 'workflowResume', title: '断点续跑工作流' },
  { method: 'POST', suffix: 'workflow/retry-shot', key: 'workflowRetryShot', title: '重做单个镜头' },
  { method: 'POST', suffix: 'workflow/update-shot', key: 'workflowUpdateShot', title: '编辑单个镜头' },
  { method: 'GET', suffix: 'workflow/asset', key: 'workflowAsset', title: '预览工作流媒体文件' },
  { method: 'POST', suffix: 'workflow/delete', key: 'workflowDelete', title: '删除工作流项目' },
  { method: 'POST', suffix: 'workflow/prune', key: 'workflowPrune', title: '清理已完成/失败工作流项目' },
  { method: 'POST', suffix: 'workflow/open-dir', key: 'workflowOpenDir', title: '打开工作流项目目录' },
])

/** 兼容端点（旧版 UI / 外部脚本用；保持在 ROUTES 之外，避免把契约撑大） */
export const COMPAT_ROUTES = Object.freeze([
  { method: 'POST', suffix: 'health/refresh', key: 'refreshHealth', title: '强制重新探测（健康自检修复项）' },
  { method: 'POST', suffix: 'flm/detect', key: 'detectFlm', title: '自动查找 flm.exe' },
  { method: 'POST', suffix: 'flm/migrate', key: 'migrateFlm', title: '迁移 FLM 模型目录' },
  { method: 'GET', suffix: 'mods', key: 'mods', title: '模型目录（Mods）' },
  { method: 'POST', suffix: 'mods/download', key: 'downloadModsModel', title: '从镜像下载模型' },
  { method: 'POST', suffix: 'mods/open', key: 'openMods', title: '打开模型目录' },
  { method: 'POST', suffix: 'runtime/remove', key: 'removeRuntime', title: '卸载运行时（移到回收站）' },
  { method: 'POST', suffix: 'resolve', key: 'resolve', title: '重新解析后端' },
  { method: 'POST', suffix: 'model', key: 'selectModel', title: '旧版选模型' },
  { method: 'POST', suffix: 'warm', key: 'warm', title: '旧版加载槽位' },
  { method: 'POST', suffix: 'slots/evict', key: 'evict', title: '旧版回收槽位' },
])

/** 旧 `/npu/*` 与面板 suffix 的对应（``/npu/status`` 不在此表：supervisor 自己回） */
const LEGACY_SUFFIX = {
  'backends/resolve': 'resolve',
  models: 'models',
  config: 'config',
  backends: 'backends',
  mods: 'mods',
  model: 'model/select',
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export class ApiError extends Error {
  constructor(status, message) {
    super(String(message))
    this.name = 'ApiError'
    this.status = Number(status) || 500
  }
}

const KNOWN_CONFIG_KEYS = new Set([
  'provider', 'displayName', 'dataRoot', 'mode', 'hybrid', 'bindHost', 'lanAccess', 'lanNoAuth', 'frontPort',
  'readyTimeoutSec', 'apiToken', 'updateCheck', 'updateMirror', 'exePath', 'flmExe',
  'llamaExe', 'backendPref', 'pinned', 'slots', 'schema', 'runtimePaths', 'runtimeEnabled', 'oga',
  // 1.8.0：多显卡绑定（每后端一个设备号，空 = 自动）
  'deviceBinding',
  // 全局计算基底强锁定、首选主显卡、高级功能折叠开关
  'computeBase', 'preferredGpu', 'advancedHardwareMode',
  /**
   * 1.9.44 修 AD-3：router 的多模型上限与显存余量。
   *
   * 这两个键以前**不在白名单**，面板下发配置时会被当成未知键丢掉，
   * 用户只能手改 `dsh-npu.json`。而默认值偏偏是危险组合：
   *   `routerMaxModels`      默认 = 槽位数（4 个模型就允许 4 个同时驻留）
   *   `routerMemoryMarginMB` 默认 0（= llama.cpp 的关闭状态）
   * 实测 4×3.8GB 模型把 16GB 卡撑到 16083/16384 MiB（98.2%），且零告警；
   * 给 2048 余量后 LRU 正常卸载（`make_room: limits reached, removing LRU`）。
   */
  'routerMaxModels', 'routerMemoryMarginMB',
  /**
   * 1.9.78：第六框架 Strata 的三项配置。
   *
   * 不加进白名单的后果与 1.9.44 那次完全一样：面板下发的 patch 里的键被当成
   * 「未知」，设置页保存时整包被拒（400 未知配置字段），用户改了 Strata 路径
   * 却怎么都存不进去，而且错误信息指向的是「未知配置字段」。
   */
  'strataExe', 'strataStartTimeoutSec', 'strataDataDir', 'strataInstalledBackends',
  /** 1.9.82：懒加载 / 显存策略（不加白名单的话设置页保存会被当成未知字段拒掉） */
  'lazyLoad',
  /** 双引擎协同（Strata 主模型 + llama.cpp 工具模型） */
  'dualEngine',
  /** 内置紧凑 ONNX/DirectML 语音合成与原声克隆（/v1/audio/speech） */
  'tts',
  /** 统一资源租约调度器 & 开放媒体后端（生图 / 生视频 / ffmpeg） */
  'scheduler',
  'media',
  'workflow',
  'download',
])

const SECURITY_HEADERS_ENABLED = Object.freeze({ ...SECURITY_HEADERS })

function normalizeSuffix(suffix) {
  return String(suffix == null ? '' : suffix).replace(/^\/+/, '').replace(/\/+$/, '')
}

/**
 * 从请求 URL 解析面板 suffix。
 * - 恰好命中 `PANEL_PREFIX`（可带尾斜杠）→ `state`（旧版 `/panel` 即状态页）；
 * - `PANEL_PREFIX/xxx` → `xxx`；
 * - 其它路径 → null（PA-15：不再把未知路径兜底成 state）。
 */
function panelSuffix(req) {
  let pathname = ''
  try {
    pathname = new URL(String((req && req.url) || '/'), 'http://localhost').pathname
  } catch { return null }
  if (pathname === PANEL_PREFIX || pathname === `${PANEL_PREFIX}/`) return 'state'
  if (!pathname.startsWith(`${PANEL_PREFIX}/`)) return null
  return normalizeSuffix(pathname.slice(PANEL_PREFIX.length + 1))
}

function readJsonBody(req) {
  if (!req || typeof req.on !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    req.on('data', (c) => {
      if (settled || tooLarge) return
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c))
      bytes += buf.length
      // 审计 R2-01：必须按 Buffer 字节累计与拼接；把每个 chunk 单独转字符串会
      // 在多字节 UTF-8 字符中间产生 U+FFFD（正常分片上传即会静默损坏中文 body）。
      if (bytes > 2 * 1024 * 1024) { chunks.length = 0; tooLarge = true; return }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (tooLarge) return finish({ __tooLarge: true })
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return finish(null)
      try {
        const j = JSON.parse(raw)
        finish(j && typeof j === 'object' ? j : { __invalid: true })
      } catch { finish({ __invalid: true }) }
    })
    req.on('aborted', () => finish({ __invalid: true, __error: '请求体读取中断' }))
    req.on('error', () => finish({ __invalid: true, __error: '请求体读取失败' }))
  })
}

function isMeaningfulConfigPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false
  if (patch.__invalid) return false
  if (Array.isArray(patch.slots)) return true
  for (const k of Object.keys(patch)) if (KNOWN_CONFIG_KEYS.has(k)) return true
  return false
}

function unwrapPatch(body) {
  if (body && typeof body === 'object' && !Array.isArray(body) && body.patch && typeof body.patch === 'object') {
    return body.patch
  }
  return body
}

function normalizeResult(result) {
  if (result == null) return { status: 200, payload: { ok: true } }
  if (typeof result !== 'object' || Array.isArray(result)) return { status: 200, payload: { ok: true, value: result } }
  const out = { ...result }
  // 只有「数字型 status」才是 HTTP 码；早期 state 处理器返回的 status 是运行状态对象，
  // 被当成非数字码删掉后，面板拿不到槽位状态（v1.4.0 修）。数字型照旧剥掉。
  const numericStatus = typeof out.status === 'number' && out.status >= 100
  const status = numericStatus ? Math.trunc(out.status) : (out.ok === false ? 400 : 200)
  if (numericStatus) delete out.status
  if (typeof out.error === 'string') out.error = { message: out.error }
  if (out.ok === undefined) out.ok = true
  return { status, payload: out }
}

/**
 * @param {object} deps 每个 key 对应 ROUTES/COMPAT_ROUTES 里的 handler；
 *   签名 `(body, req, ctx) => any | Promise<any>`，抛 ApiError 控制错误码。
 *   另支持：
 *   - `authorize(req) => boolean`、`authToken: string`（旧 `/npu/*` 的令牌鉴权，逻辑不变）；
 *   - `policy: {check, applyHeaders, csrfToken}`（lib/request-policy.mjs 的实例，面板路由必传）；
 *   - `requireConfirm: string[]`（无 policy 时也能强制 body.confirm === true）；
 *   - `getCsrfToken()/getRevision()`（透传给 handler ctx，并作为返回值的 getter）；
 *   - `securityHeaders?: boolean`（默认 true，sendJson 合并 nosniff/frame-deny/referrer/no-store）。
 */
export function createPanelApi(deps = {}) {
  const byKey = new Map()
  for (const r of [...ROUTES, ...COMPAT_ROUTES]) byKey.set(`${r.method} ${r.suffix}`, r)
  const authToken = String(deps.authToken || '')

  const policy = deps.policy && typeof deps.policy.check === 'function' ? deps.policy : null
  const securityHeaders = deps.securityHeaders !== false
  const requireConfirm = new Set(
    (Array.isArray(deps.requireConfirm) ? deps.requireConfirm : [])
      .map(normalizeSuffix)
      .filter(Boolean),
  )
  const getCsrfToken = typeof deps.getCsrfToken === 'function'
    ? deps.getCsrfToken
    : () => (policy && policy.csrfToken) || ''
  const getRevision = typeof deps.getRevision === 'function' ? deps.getRevision : () => ''

  function sendJson(res, status, payload) {
    let body = '{}'
    try { body = JSON.stringify(payload == null ? {} : payload) } catch { body = '{"ok":false,"error":{"message":"response not serializable"}}' }
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    }
    if (securityHeaders) {
      Object.assign(headers, SECURITY_HEADERS_ENABLED)
      // 真实 res 走 setHeader（与 policy.applyHeaders 一致）；测试桩只实现 writeHead 也不亏。
      if (policy && typeof policy.applyHeaders === 'function') {
        try { policy.applyHeaders(res) } catch { /* ignore */ }
      }
    }
    try { res.writeHead(status, headers) } catch { /* 头已发 */ }
    try { res.end(body) } catch { /* ignore */ }
  }

  function sendRejection(res, result) {
    const status = Number(result && result.status) || 403
    sendJson(res, status, { ok: false, error: { message: String((result && result.message) || 'request rejected') } })
  }

  const authorize = (req) => {
    if (typeof deps.authorize === 'function') {
      try { if (!deps.authorize(req)) return false } catch { return false }
    }
    if (!authToken) return true
    const headers = (req && req.headers) || {}
    const auth = String(headers.authorization || '')
    if (safeEqual(auth, `Bearer ${authToken}`)) return true
    const cookie = String(headers.cookie || '')
    return cookie.split(';').some((x) => safeEqual(x.trim(), `dsh-npu-panel=${authToken}`))
  }

  function lookup(method, suffix) {
    return byKey.get(`${String(method || 'GET').toUpperCase()} ${suffix}`) || null
  }

  function parseQuery(req) {
    try { return new URL(String(req && req.url || '/'), 'http://localhost').searchParams } catch { return new URLSearchParams() }
  }

  function runPolicyCheck(req, ctx) {
    try { return policy.check(req, ctx) } catch { return { ok: false, status: 403, message: 'request rejected' } }
  }

  /** 无 policy 时的 confirm 兜底（仍然保护破坏性端点不被空 body 触发） */
  function confirmRejection(suffix, body) {
    if (requireConfirm.size === 0) return null
    if (!requireConfirm.has(normalizeSuffix(suffix))) return null
    if (body && body.__invalid) return null           // 交给 panel-api 的统一 400
    if (!body || body.confirm !== true) {
      return { ok: false, status: 428, message: '该操作需要显式确认（body.confirm === true）' }
    }
    return null
  }

  /** 核心分发：返回 {status, payload}，测试可直接调用 */
  async function dispatch(method, suffix, body, req, res) {
    const route = lookup(method, suffix)
    if (!route) throw new ApiError(404, `unknown endpoint: ${String(method).toUpperCase()} ${suffix}`)
    if (!authorize(req || { headers: {} })) throw new ApiError(401, 'unauthorized')
    const fn = deps[route.key]
    if (typeof fn !== 'function') throw new ApiError(501, `功能未启用：${route.key}`)
    let csrfToken = ''
    let rev = ''
    try { csrfToken = String(getCsrfToken() || '') } catch { csrfToken = '' }
    try { rev = String(getRevision() || '') } catch { rev = '' }
    const result = await fn(body, req || {}, { route, query: parseQuery(req), csrfToken, rev, res })
    if (result && result.__raw === true) return { status: 200, payload: result }
    const out = normalizeResult(result)
    // 第三轮 UI-03：写 handler 往往只回 {ok,id,...}，但配置内容的指纹在 saveConfig 后已经变了。
    // 在分发层统一附上「处理完成后的最新 rev」，客户端凭它更新下一次乐观并发基线，
    // 避免自己刚成功写完、下一次写却因旧 baseRev 自造 409 并把面板锁死。
    if (out && out.payload && typeof out.payload === 'object' && !Array.isArray(out.payload) && out.payload.ok !== false) {
      let latestRev = ''
      try { latestRev = String(getRevision() || '') } catch { latestRev = '' }
      if (latestRev) out.payload = { ...out.payload, rev: latestRev }
    }
    return out
  }

  async function handler(req, res) {
    const method = String((req && req.method) || 'GET').toUpperCase()
    let suffix = ''
    try {
      suffix = panelSuffix(req)
    } catch { suffix = null }
    if (suffix == null) {
      sendJson(res, 404, { ok: false, error: { message: 'unknown endpoint' } })
      return
    }
    const isWrite = WRITE_METHODS.has(method)
    try {
      // 先做不带 body 的策略预检（Host/Origin/Sec-Fetch/CT/CSRF），失败即 403/415，避免无谓读 body。
      if (policy) {
        const pre = runPolicyCheck(req, { suffix, method, isPanel: true })
        if (!pre.ok) { sendRejection(res, pre); return }
      }
      const route = lookup(method, suffix)
      if (!route) throw new ApiError(404, `unknown endpoint: ${method} ${suffix}`)
      const body = route.method === 'GET' ? null : await readJsonBody(req)
      // 审计 R2-02：超限/读取失败的 body 绝不能被当成空 body 继续执行写 handler；
      // 也必须在 confirm 预检（428）之前明确返回 413/400。
      if (body && body.__tooLarge) throw new ApiError(413, '请求体超过 2 MB 上限，拒绝执行')
      if (body && body.__invalid) throw new ApiError(400, body.__error || 'invalid json body')
      // 读完 body 再做一次完整判定：confirm 规则需要 body；其余规则幂等。
      if (policy) {
        if (isWrite) {
          const post = runPolicyCheck(req, { suffix, method, isPanel: true, body })
          if (!post.ok) { sendRejection(res, post); return }
        }
      }
      if (isWrite) {
        const cf = confirmRejection(suffix, body)
        if (cf) { sendRejection(res, cf); return }
      }
      const out = await dispatch(route.method, suffix, body, req, res)
      if (out && out.payload && out.payload.__raw === true) return
      sendJson(res, out.status, out.payload)
    } catch (e) {
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : 500
      sendJson(res, status, { ok: false, error: { message: String((e && e.message) || e) } })
    }
  }

  /**
   * 旧 `/npu/*` 兼容别名。返回 true 表示已处理；false 表示交给 supervisor 继续
   * （仅 `/npu/status`：它回的是原始进程状态，不是面板形状，保持旧契约）。
   *
   * 注意：这里**不跑**面板 request policy —— `/npu/*` 挂在代理端口上，
   * Origin/Host/content-type 由 supervisor 负责、鉴权由 `authorize`（token）负责；
   * 保持旧运算符脚本无需 CSRF 头即可工作（P0 修复仅针对面板入口）。
   */
  async function handleLegacy(req, res) {
    let pathname = ''
    try { pathname = String((req && req.url) || '/').split('?')[0] } catch { return false }
    if (!pathname.startsWith(`${LEGACY_PREFIX}/`)) return false
    const raw = pathname.slice(LEGACY_PREFIX.length + 1).replace(/\/+$/, '')
    if (!raw || raw === 'status') return false
    const suffix = LEGACY_SUFFIX[raw] || raw
    const method = String((req && req.method) || 'GET').toUpperCase()
    try {
      const route = lookup(method, suffix) ||
        (method === 'PUT' || method === 'PATCH' ? lookup('POST', suffix) : null)
      if (!route) throw new ApiError(404, `unknown endpoint: ${method} /npu/${raw}`)
      const body = route.method === 'GET' ? null : await readJsonBody(req)
      if (body && body.__tooLarge) throw new ApiError(413, '请求体超过 2 MB 上限，拒绝执行')
      if (body && body.__invalid) throw new ApiError(400, body.__error || 'invalid json body')
      const out = await dispatch(route.method, route.suffix, body, req, res)
      if (out && out.payload && out.payload.__raw === true) return true
      sendJson(res, out.status, out.payload)
      return true
    } catch (e) {
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : 500
      sendJson(res, status, { ok: false, error: { message: String((e && e.message) || e) } })
      return true
    }
  }

  return {
    handler,
    handleLegacy,
    dispatch,
    lookup,
    routes: ROUTES,
    compatRoutes: COMPAT_ROUTES,
    prefix: PANEL_PREFIX,
    policy,
    requireConfirm: [...requireConfirm],
    get csrfToken() { try { return String(getCsrfToken() || '') } catch { return '' } },
    get revision() { try { return String(getRevision() || '') } catch { return '' } },
  }
}

export { MODES, HYBRID_MODES }
