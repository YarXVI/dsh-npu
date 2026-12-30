/**
 * LLM provider 注册 / 重建 / 模型快照。
 *
 * 面板保存槽位后要**立即**反映到 DSH 的模型选择器，所以 provider 不能只在启动时注册一次：
 * 仅 provider/模型签名变化时 dispose 旧 adapter、按最新槽位重建。注册失败（例如用户还留着一份同名
 * provider）只记日志，不影响代理端口继续可用。
 */
import { createAdapter } from './adapter.mjs'

/**
 * 给 DSH 模型选择器显示的名字：**模型名称**，不是槽位用途名。
 *
 * GGUF 槽位的 model 是完整路径，取文件名主干（去 .gguf）；
 * FLM 的 model 本来就是一个 tag（如 qwen3.5:0.8b），原样返回。
 */
export function modelDisplayName(slot) {
  const raw = String((slot && slot.model) || '').trim().replace(/[\\/]+$/, '')
  if (!raw) return ''
  const base = raw.split(/[\\/]/).pop() || ''
  return base.replace(/\.(gguf|strata)$/i, '') || base
}

/**
 * 方案 A（2026-12-23）：把槽位 `think` 的语义显式化为「这个模型默认是否思考」，
 * 并以 DSH 的 reasoning.efforts 契约（LlmResolvedModelInfo.reasoning）暴露给宿主。
 *
 * - llama.cpp 家族认 `chat_template_kwargs.enable_thinking`（Jinja 聊天模板消费），
 *   所以声明「off / on」两档。efforts **必须从低到高排序**：宿主生成会话标题时取
 *   `efforts[0]` 作为最省的一档（见 dsh-session-title-*-llm），off 在前标题就不会去思考。
 * - `think === false`：槽位被显式要求关闭（代理也会强制 false），不声明 reasoning，
 *   避免给用户一个改不动的开关。
 * - Strata：思考由 `strata launch --thinking on|off` 的槽位预设决定，1.9.129 起代理对
 *   未表态请求原样放行；这里不声明、也不代发 enable_thinking，保持原行为。
 * - FLM 等其它后端：不保证认 enable_thinking，不声明（避免无效选项）。
 */
const LLAMACPP_FAMILY = /^llamacpp(?:-|$)/

/** 该槽位是否支持请求级思考开关（chat_template_kwargs.enable_thinking） */
export function supportsRequestReasoning(slot) {
  const backend = String((slot && slot.backend) || 'flm').trim().toLowerCase()
  return LLAMACPP_FAMILY.test(backend)
}

/** 槽位 → DSH reasoning 元数据（形状与 dsh-llm 的 LlmModelReasoningInfo 一致） */
export function reasoningMetaFor(slot) {
  if (!slot || slot.think === false) return undefined
  if (!supportsRequestReasoning(slot)) return undefined
  return {
    efforts: [
      { id: 'off', name: '关闭思考', description: '不输出思维链，直接作答，更快' },
      { id: 'on', name: '开启思考', description: '先输出思维链（reasoning_content）再作答' },
    ],
    // 槽位 think=true（默认）的显式语义：默认开启思考
    defaultEffort: 'on',
  }
}

/**
 * 参与 provider 的槽位 → adapter 模型清单（纯函数，便于测试）。
 * 审计 HC-05：宿主 listModels 校验 id 唯一，重复 id 会抛 INVALID_CATALOG 让整个模型选择器失效，
 * 所以这里按 id **首次出现去重**（停用槽位本来就不进清单）。
 */
export function providerModels(config) {
  const seen = new Set()
  const out = []
  for (const s of (config && config.slots) || []) {
    if (!s || s.enabled === false || s.llm === false) continue
    /**
     * 1.9.106：**DSH 的模型选择器只暴露「对话」槽位（role=chat）**。
     *
     * 事故现场（用户截图）：DSH 的模型菜单里「本机 NPU」分组列出了
     * vision / translate / organize / chat 四项 —— 但 vision、translate、organize
     * 是插件内部的**工具角色**（给 npu_vision / npu_run 按用途调度用的），
     * 把它们挂到聊天模型选择器里，用户只会选到一个「答非所问」的模型
     * （translate 是翻译模型、organize 是 OCR 模型）。
     *
     * 注意：这**不影响** /v1/models 的对外清单 —— 第三方插件仍可以通过
     * model=vision / translate 调用它们，那是 API 契约，不该收紧。
     */
    const role = String(s.role || '').trim() || 'chat'
    if (role !== 'chat') continue
    const id = String(s.model || '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    const reasoning = reasoningMetaFor(s)
    out.push({
      id,
      /**
       * 1.9.106：显示名改成**模型名称**（用户要求「模型名自动映射为 chat 槽位的模型名称」）。
       * 原来用 s.name，而自动建槽时 name 就等于 role（chat / vision / ...），
       * 于是选择器里四个条目全叫用途名，看不出到底跑的是哪个模型。
       */
      name: modelDisplayName(s) || s.name || s.model || s.id,
      contextWindow: Number(s.contextWindow) || 8192,
      think: s.think,
      extraBody: s.extraBody,
      ...(reasoning ? { reasoning } : {}),
    })
  }
  return out
}

/** 按 backend 给槽位分组（面板/诊断用） */
export function slotsByBackend(config) {
  const out = {}
  for (const s of (config && config.slots) || []) {
    const b = s.backend || 'flm'
    if (!out[b]) out[b] = []
    out[b].push(s)
  }
  return out
}

/**
 * @param {{
 *   ctx: object,              // DSH 插件上下文（用 ctx.llm.registerAdapter）
 *   getConfig: () => object,
 *   getBaseURL: () => string,
 *   ensure?: () => Promise<any>,
 *   log: Function,
 *   provider?: string,
 * }} opts
 */
export function createProviderManager(opts) {
  const ctx = opts.ctx || {}
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const getConfig = opts.getConfig || (() => ({}))
  const providerName = () => String((getConfig() || {}).provider || 'npu-local')
  let disposeCurrent = null
  let lastError = ''
  let lastModels = []
  let registeredAt = 0
  let disposed = false
  let currentAdapter = null
  let currentSignature = null

  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
    }
    return value
  }

  /** 释放当前注册的 adapter（不改变 disposed 标志） */
  function releaseCurrent() {
    if (typeof disposeCurrent === 'function') {
      try { disposeCurrent() } catch { /* ignore */ }
    }
    disposeCurrent = null
    currentAdapter = null
    currentSignature = null
    registeredAt = 0
  }

  /** 幂等：重复 dispose 安全；dispose 之后 refresh 不再注册（防止卸载后还向宿主注册 adapter） */
  function dispose() {
    releaseCurrent()
    disposed = true
  }

  function refresh() {
    if (disposed) {
      lastError = 'provider manager disposed'
      return { provider: providerName(), models: lastModels, adapter: null, error: lastError }
    }
    const cfg = getConfig() || {}
    const models = providerModels(cfg)
    const provider = String(cfg.provider || 'npu-local')
    const signature = JSON.stringify(stable({ provider, displayName: cfg.displayName || '本机 NPU', models }))
    if (currentAdapter && currentSignature === signature) {
      return { provider, models: lastModels, adapter: currentAdapter, error: lastError }
    }
    releaseCurrent()
    lastModels = models
    const adapter = createAdapter({
      getBaseURL: opts.getBaseURL,
      models,
      displayName: cfg.displayName,
      ensure: opts.ensure,
      log,
    })
    try {
      const llm = ctx.llm
      if (!llm || typeof llm.registerAdapter !== 'function') throw new Error('ctx.llm.registerAdapter 不可用')
      disposeCurrent = llm.registerAdapter([provider], adapter) || null
      currentAdapter = adapter
      currentSignature = signature
      lastError = ''
      registeredAt = Date.now()
      log(`provider ${provider} 注册成功，${models.length} 个模型`)
    } catch (e) {
      lastError = String((e && e.message) || e)
      log(`provider ${provider} 注册失败（代理端口仍然可用）：${lastError}`)
    }
    return { provider, models, adapter, error: lastError }
  }

  return {
    refresh,
    dispose,
    models: () => lastModels,
    providerName,
    lastError: () => lastError,
    registeredAt: () => registeredAt,
    hasAdapter: () => !!currentAdapter,
    isDisposed: () => disposed,
  }
}