/**
 * agent-tools-service.mjs — 把「角色契约」变成 DSH 宿主可注册的 3 个工具。
 *
 * 三个工具是给 **agent（主模型）** 用的，不是给人用的：
 *   - `npu_roles`  ：现在本机有哪些 role、各自能干什么、就绪没有（动态发现）
 *   - `npu_run`    ：把一件简单活丢给指定 role 的小模型（翻译/摘要/抽取/改写/分类）
 *   - `npu_vision` ：让带 mmproj 的多模态槽看一张本机图片
 *
 * ## 为什么工具不阻塞（关键设计）
 *
 * 宿主对单次工具调用有没有超时、超时多少，插件不该赌。模型冷启动要 30–180 秒，
 * 一旦宿主在 60 秒掐断，agent 看到的就是「工具坏了」。
 *
 * 所以这里的分工是：
 *   - 槽位**没就绪**：立刻在后台点火（`ensureSlot`），本次调用**马上**返回
 *     `warming` + 重试建议。agent 过一会儿再来一次即可，不会挂死。
 *   - 槽位**已就绪**：正常请求，超时默认 90 秒（可传 `timeoutSec`）。
 *
 * 所有外部依赖（配置、运行态、ensure、fetch、读图）都注入，便于单测。
 */
import {
  DEFAULT_OUTPUT_TOKENS, DEFAULT_TEMPERATURE, MAX_IMAGE_BYTES, MAX_OUTPUT_TOKENS,
  buildChatBody, capabilitySnapshot, extractAnswer, formatAnswer, inputBudgetChars,
  isMultimodal, modelLabelOf, resolveRoleSlot, roleOf, taskRequirement,
} from './agent-tools.mjs'
import { TASKS } from './model-tasks.mjs'

/** 请求超时（秒）：默认 90，超过就当作「加载/生成太久」，让 agent 稍后重试 */
export const DEFAULT_TIMEOUT_SEC = 90
export const MAX_TIMEOUT_SEC = 240

const clamp = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 给 agent 的常驻说明（系统提示词注入）。不写死任何模型名：全部指向 npu_roles。 */
export function buildSystemSection() {
  return [
    '## 本机小模型（燧心 · Hearthcore）',
    '本机挂载了若干本地小模型（NPU/GPU），由 `npu_roles`、`npu_run`、`npu_vision` 三个工具调度。',
    '它们适合「简单但费时」的活，能省你的上下文和用户的等待：',
    '- 文本翻译、长文摘要/要点、结构化抽取（用 json 模式）、批量分类打标、改写润色、术语对照、简短校对；',
    '- 看图：截图/照片里有什么、读图上的文字、按图回答问题（`npu_vision`，需要目标槽位带多模态投影）。',
    '不适合：强推理、需要准确事实或最新信息、写长代码、需要联网核对的任务——这些你自己做。',
    '使用规则：',
    '1. 不要记模型名、端口或能力清单（模型随时会换）：先 `npu_roles` 看当前 role / tasks 与就绪状态。',
    '   调用时优先传 `task`（要做的事：translate / summarize / extract / classify …，见各 role 的 tasks），它比 role 名更准——同一个 role 换过模型后能力可能已经变了；`role` 仍然可用，向后兼容。',
    '2. 每个 role 的 `contextWindow` 是硬约束：一次只喂必要内容，长文分段，超预算会被工具拒绝。',
    '3. 首次调用或冷启动后可能返回 `warming`（模型正在加载，30–180 秒）：稍后重试，不要因此改用云端或放弃。',
    '4. 小模型的结果要自己复核，尤其是 JSON 抽取；拿不到 `content`（只出思考过程）时按工具提示调整 maxTokens 或换 role。',
    '5. 用户明确要求「本机/离线/不要联网」时，优先用这些工具。',
  ].join('\n')
}

function compactRoles(snapshot) {
  const roles = (snapshot && snapshot.roles) || []
  return {
    backend: snapshot ? snapshot.backend : '',
    roles: roles.map((r) => ({
      role: r.role,
      model: r.model,
      model_id: r.model_id,
      backend: r.backend,
      contextWindow: r.contextWindow,
      chat: r.chat,
      embed: r.embed,
      multimodal: r.multimodal,
      /** 1.9.76：这个 role 实际能做的任务（比 role 名更准，agent 按它选活） */
      tasks: Array.isArray(r.tasks) ? r.tasks : [],
      ready: r.ready,
      running: r.running,
      ...(r.stale ? { stale: true } : {}),
      ...(r.lastError ? { lastError: `${r.lastError.status || ''} ${r.lastError.message || ''}`.trim() } : {}),
    })),
  }
}

function warmingText(role, slot, label) {
  const model = modelLabelOf(slot)
  return `[role=${role} · model=${model}] 正在加载模型（${label || '首次启动或空闲回收后需要重新加载'}）。\n`
    + '这一步通常需要 30–180 秒；请在 20–30 秒后用同一个 role 再调用一次，不要换 role、不要改用云端。\n'
    + '（期间可以继续做与它无关的工作。）'
}

function errorText(message) {
  return `调用未成功：${message}`
}

/**
 * @param {{
 *   getConfig: () => object,
 *   getStatus: () => object,
 *   getFrontUrl: () => string,
 *   ensureSlot?: (slotId: string) => Promise<any>,
 *   fetchImpl?: Function,
 *   readImageFile?: (filePath: string) => { dataUrl: string, bytes: number, mime: string },
 *   log?: Function,
 *   now?: () => number,
 *   defaultTimeoutSec?: number,
 * }} opts
 */
export function createAgentToolDefs(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const getStatus = typeof opts.getStatus === 'function' ? opts.getStatus : () => ({})
  const getFrontUrl = typeof opts.getFrontUrl === 'function' ? opts.getFrontUrl : () => ''
  const ensureSlot = typeof opts.ensureSlot === 'function' ? opts.ensureSlot : null
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch
  const readImageFile = typeof opts.readImageFile === 'function' ? opts.readImageFile : null
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const defaultTimeoutSec = clamp(opts.defaultTimeoutSec, 10, MAX_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC)

  /** 槽位运行态（status 里没有就当作「未知=没就绪」，宁可让 agent 多等一轮也不要挂死） */
  function slotState(slot) {
    const st = getStatus() || {}
    const list = Array.isArray(st.slots) ? st.slots : []
    return list.find((s) => s && s.id === slot.id) || null
  }

  /**
   * 第七轮 R7-CTL-04：点火并观察立即失败（runtime stopped 的 ensureSlot 会立刻 reject）。
   * 冷启动正常进行时只等一小段时间就返回 {kicked:true}，不阻塞工具调用；
   * 永久停止/立即报错则返回 {kicked:false,error}，由调用方给出真实原因而不是 warming。
   */
  async function kickWarm(slot) {
    if (!ensureSlot) return { kicked: false, error: '' }
    let p
    try { p = Promise.resolve(ensureSlot(slot.id)) } catch (e) {
      try { log(`agent 工具点火异常 slot=${slot.id}: ${(e && e.message) || e}`) } catch { /* ignore */ }
      return { kicked: false, error: String((e && e.message) || e) }
    }
    let timer = null
    const result = await Promise.race([
      p.then(() => ({ kicked: true, error: '' }), (e) => {
        try { log(`agent 工具点火失败 slot=${slot.id}: ${(e && e.message) || e}`) } catch { /* ignore */ }
        return { kicked: false, error: String((e && e.message) || e) }
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ pending: true }), 20) }),
    ])
    if (timer) clearTimeout(timer)
    if (result && result.pending) {
      p.catch((e) => { try { log(`agent 工具点火失败 slot=${slot.id}: ${(e && e.message) || e}`) } catch { /* ignore */ } })
      return { kicked: true, error: '' }
    }
    return result || { kicked: false, error: '' }
  }

  const PERMANENT_STOP_RE = /推理已停止|runtime stopped|runtime is stopped|supervisor disposed|按需启动/i
  function stoppedToolText(message) {
    const detail = String(message || '').trim()
    if (detail) return errorText(detail)
    return errorText('推理已停止（按需启动已关闭）；请先在 dsh-npu 面板点「启动推理」（或 POST /npu/runtime/start），再重试。')
  }

  async function postChat(body, timeoutSec) {
    const base = String(getFrontUrl() || '').replace(/\/+$/, '')
    if (!base) throw new Error('推理代理还没就绪（frontURL 为空），请稍后再试')
    const timeoutMs = clamp(timeoutSec, 5, MAX_TIMEOUT_SEC, defaultTimeoutSec) * 1000
    const response = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text().catch(() => '')
    let payload = null
    try { payload = text ? JSON.parse(text) : null } catch { payload = null }
    if (!response.ok) {
      const message = (payload && payload.error && (payload.error.message || payload.error)) || text || `HTTP ${response.status}`
      const err = new Error(String(message).slice(0, 600))
      err.status = response.status
      throw err
    }
    if (!payload || typeof payload !== 'object') throw new Error('推理代理返回了非 JSON 响应')
    return payload
  }

  function budgetGuard(slot, prompt, maxTokens) {
    const budget = inputBudgetChars(slot.contextWindow, maxTokens)
    if (!budget) return ''
    if (String(prompt || '').length <= budget) return ''
    return `输入约 ${String(prompt || '').length} 字，超过 role=${roleOf(slot)} 的预算（contextWindow=${slot.contextWindow}，上限约 ${budget} 字）。`
      + '请先把任务拆小（例如分段摘要后再汇总），或改用 contextWindow 更大的 role。'
  }

  async function runGenerate(args = {}) {
    const config = getConfig()
    const status = getStatus()
    /** 1.9.76：`task` 是新的、更准的走法；`role` 保持兼容（已有调用都传 role） */
    const wantedTask = String(args.task || '').trim()
    /** 第六轮 R6-LEAD-03：未知 task 不能当没传而静默回退到任意 chat 槽位。 */
    if (wantedTask && !taskRequirement(wantedTask)) {
      return errorText(`未知 task「${wantedTask}」。可用的 task：${TASKS.map((t) => t.id).join(' / ')}。`)
    }
    const picked = resolveRoleSlot(config, status, args.role, wantedTask ? { task: wantedTask } : {})
    if (!picked.ok) return errorText(picked.message)
    const slot = picked.slot
    const state = slotState(slot)
    if (!state || state.ready !== true) {
      if (status && status.runtimeEnabled === false) return stoppedToolText('')
      const warm = await kickWarm(slot)
      if (!warm.kicked && warm.error) {
        return PERMANENT_STOP_RE.test(warm.error) ? stoppedToolText(warm.error) : errorText(warm.error)
      }
      const hint = state && state.starting ? '已在启动中' : (warm.kicked ? '已开始后台加载' : '尚未加载')
      return warmingText(picked.role, slot, hint)
    }

    /**
     * 1.9.76：任务 → 调用约定。
     *
     * 任务不是新端点，而是对**同一次** /v1/chat/completions 的不同约定：
     *   - extract / classify → 自动带 response_format: json_object；
     *   - 需要图片/音频/向量的任务 → 明确拒绝并指出该走哪条路（不假装能发）。
     * 其余任务靠 prompt 本身表达，不塞多余 system 提示——小模型上下文很金贵。
     */
    const wanted = wantedTask && picked.task ? taskRequirement(picked.task) : null
    if (wanted && (wanted.needsImage || wanted.needsAudio || wanted.needsEmbed)) {
      const where = wanted.needsEmbed
        ? '它走 POST /v1/embeddings，npu_run 只做生成。'
        : wanted.needsImage
          ? '需要图片输入：改用 npu_vision（path=本机图片），或直接调 POST /v1/chat/completions 的 image_url 内容块。'
          : '需要音频输入：走 POST /v1/chat/completions，messages 里放 {"type":"input_audio"} 内容块（代理没有 /v1/audio/transcriptions）。'
      return errorText(`task=${picked.task}（${wanted.label}）不适用 npu_run：${where}`)
    }
    const autoJson = wanted ? (wanted.id === 'extract' || wanted.id === 'classify') : false

    const maxTokens = clamp(args.maxTokens, 1, MAX_OUTPUT_TOKENS, DEFAULT_OUTPUT_TOKENS)
    const prompt = String(args.prompt ?? '')
    if (!prompt.trim()) return errorText('prompt 不能为空。')
    /** 第六轮 R6-LEAD-04：系统提示也随请求发给模型，必须计入同一输入预算。 */
    const system = typeof args.system === 'string' ? args.system : ''
    const guard = budgetGuard(slot, prompt + (system ? '\n' + system : ''), maxTokens)
    if (guard) return errorText(guard)

    const body = buildChatBody(slot, {
      prompt,
      system,
      maxTokens,
      temperature: clamp(args.temperature, 0, 2, DEFAULT_TEMPERATURE),
      json: args.json === true || autoJson,
      think: args.think === true,
    })
    const started = now()
    try {
      const payload = await postChat(body, args.timeoutSec)
      const answer = extractAnswer(payload)
      const text = formatAnswer(answer, {
        role: wanted ? `${picked.role} · task=${picked.task}` : picked.role,
        model: answer.model || modelLabelOf(slot),
        ms: now() - started,
      })
      try { log(`agent 调用 role=${picked.role} 成功 ${Math.round((now() - started))}ms`) } catch { /* ignore */ }
      return text
    } catch (e) {
      const message = String((e && e.message) || e)
      const timedOut = /abort|timeout|timed out/i.test(message)
      try { log(`agent 调用 role=${picked.role} 失败：${message.slice(0, 200)}`) } catch { /* ignore */ }
      if (timedOut) {
        return `[role=${picked.role}] 请求超时（${clamp(args.timeoutSec, 5, MAX_TIMEOUT_SEC, defaultTimeoutSec)}s）：模型可能还在加载或任务太大。`
          + '请稍后重试；如果是长文，先分段。'
      }
      if (e && (e.status === 404)) {
        return errorText(`${message}\n这通常是模型刚被切换/移除。先 npu_roles 看当前 role，再决定用哪个。`)
      }
      if (e && (e.status === 503)) {
        // 第七轮 R7-CTL-04：runtime stopped / disposed 是永久状态，直接返回恢复方法，
        // 不得伪装成 warming 诱导 agent 每 20–30 秒无限重试。
        if (PERMANENT_STOP_RE.test(message)) return stoppedToolText(message)
        return `${warmingText(picked.role, slot, '服务暂时不可用')}\n原始错误：${message}`
      }
      return errorText(message)
    }
  }

  function pickVisionSlot(config, status, wantedRole) {
    // 与 npu_run 共用同一套挑选逻辑（rank 会把「不在当前活动框架」的槽位降权/拦下），
    // 这样 vulkan 与 cuda 两套槽位并存时不会选到加载不了的那一套。
    return resolveRoleSlot(config, status, wantedRole || '', { mode: 'vision' })
  }

  async function runVision(args = {}) {
    const config = getConfig()
    const status = getStatus()
    const picked = pickVisionSlot(config, status, args.role)
    if (!picked.ok) return errorText(picked.message)
    const slot = picked.slot
    const state = slotState(slot)
    if (!state || state.ready !== true) {
      if (status && status.runtimeEnabled === false) return stoppedToolText('')
      const warm = await kickWarm(slot)
      if (!warm.kicked && warm.error) {
        return PERMANENT_STOP_RE.test(warm.error) ? stoppedToolText(warm.error) : errorText(warm.error)
      }
      return warmingText(picked.role, slot, warm.kicked ? '已开始后台加载' : '尚未加载')
    }
    if (!readImageFile) return errorText('图片读取能力未初始化（插件内部错误），请改用 npu_run。')
    const filePath = String(args.path || '').trim()
    if (!filePath) return errorText('path 不能为空（本机图片绝对路径）。')

    let image
    try {
      image = readImageFile(filePath)
    } catch (e) {
      return errorText(`读图失败：${(e && e.message) || e}`)
    }
    if (!image || !image.dataUrl) return errorText('读图失败：没有拿到图片数据。')
    if (image.bytes > MAX_IMAGE_BYTES) {
      return errorText(`图片 ${(image.bytes / 1048576).toFixed(1)} MB 超过上限 ${(MAX_IMAGE_BYTES / 1048576)} MB，请先压缩。`)
    }

    const question = String(args.question || args.prompt || '请描述这张图片的内容；如果图上有文字，逐行抄下来。')
    const maxTokens = clamp(args.maxTokens, 1, MAX_OUTPUT_TOKENS, DEFAULT_OUTPUT_TOKENS)
    /** 第六轮 R6-LEAD-04（同源）：看图提问文本也不能无界超过上下文预算。 */
    const visionGuard = budgetGuard(slot, question, maxTokens)
    if (visionGuard) return errorText(visionGuard)
    /**
     * 1.9.73 修 P1-5：**无论是否显式传 role，都必须校验多模态能力**。
     *
     * 事故现场（实测）：`npu_vision({ path, role: 'chat' })` 把图片发给了
     * 纯文本槽位，llama.cpp 返回 200，工具层如实回 "ok"——
     * agent 会以为自己"看过图"了，把幻觉内容当成事实继续往下推理。
     *
     * 旧代码的条件是 `!isMultimodal(slot) && !args.role`：
     * 只要调用方**显式**传了 role 就直接跳过校验。而 agent 恰恰经常
     * 带 role 调用（系统提示里就写着"传 role"），等于校验形同虚设。
     *
     * 为什么不该"信任调用方指定的 role"：role 是用途名，不是能力承诺；
     * 用户完全可以把 chat 槽位的模型换成纯文本模型。能力必须按槽位事实判断。
     */
    if (!isMultimodal(slot)) {
      const able = (config.slots || []).filter(isMultimodal).map((s) => `role=${roleOf(s)}`)
      return errorText(`role=${picked.role} 的槽位没有 mmproj（不是多模态模型），不能看图。`
        + (able.length ? `当前可看图的：${able.join('、')}。` : '')
        + '先 npu_roles 查看 multimodal=true 的 role，或到面板给该模型配置 mmproj 投影文件；纯文本任务请用 npu_run。')
    }
    const body = buildChatBody(slot, {
      maxTokens,
      temperature: clamp(args.temperature, 0, 2, DEFAULT_TEMPERATURE),
      parts: [
        { type: 'text', text: question },
        { type: 'image_url', image_url: { url: image.dataUrl } },
      ],
      think: args.think === true,
    })
    const started = now()
    try {
      const payload = await postChat(body, args.timeoutSec)
      const answer = extractAnswer(payload)
      return formatAnswer(answer, {
        role: picked.role,
        model: answer.model || modelLabelOf(slot),
        ms: now() - started,
      })
    } catch (e) {
      const message = String((e && e.message) || e)
      try { log(`agent 看图失败 role=${picked.role}：${message.slice(0, 200)}`) } catch { /* ignore */ }
      if (/abort|timeout/i.test(message)) {
        return `[role=${picked.role}] 看图请求超时，稍后重试；图太大时先压缩。原始错误：${message}`
      }
      if (e && e.status === 503 && PERMANENT_STOP_RE.test(message)) return stoppedToolText(message)
      return errorText(message)
    }
  }

  return [
    {
      name: 'npu_roles',
      description: '列出本机推理引擎（燧心）当前可用的「用途角色」与能力：role、实际模型、上下文长度、能做的任务（tasks）、是否可对话/可向量检索/可看图、是否已就绪。'
        + '模型会变，所以不要记模型名——每次调度前用这个工具确认当前有哪些 role 可用（结果很小，随时可调）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      async execute() {
        try {
          const snapshot = capabilitySnapshot(getConfig(), getStatus())
          const payload = compactRoles(snapshot)
          return JSON.stringify({
            ...payload,
            hint: '调用 npu_run 时传 role；ready=false 的 role 首次调用会先返回 warming，稍后重试。',
          }, null, 2)
        } catch (e) {
          return errorText(`读取本机模型清单失败：${(e && e.message) || e}`)
        }
      },
    },
    {
      name: 'npu_run',
      description: '把一件「简单但费时」的活交给本机小模型（不联网、不花钱）：翻译、长文摘要/要点、结构化抽取（json=true）、批量分类打标、改写润色、术语对照、简短校对。'
        + '用 `task` 指定要做的事（翻译 translate / 摘要 summarize / 抽取 extract / 分类 classify / 改写 rewrite / 补全 completion…，以 npu_roles 返回的 tasks 为准），'
        + '比按 role 名挑更准：同一个 role 下的模型能力可能不同，task 会挑真正做过这件的签位。'
        + '不要传模型名。要求：prompt 尽量精简到必要内容；超长文先分段。'
        + '不适用：强推理、需要准确事实或最新信息、写长代码——这些自己处理。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '要小模型处理的内容/指令，尽量精简' },
          role: { type: 'string', description: '用途角色，例如 chat/translate/organize…（以 npu_roles 当前返回为准；省略则自动挑一个可对话的）' },
          task: {
            type: 'string',
            description: '要做的事（优先于 role）：translate / summarize / extract / classify / rewrite / completion / chat…'
              + '；以 npu_roles 里各 role 的 tasks 为准。extract/classify 会自动带 JSON 输出格式。',
          },
          system: { type: 'string', description: '可选：系统提示（例如「只输出译文，不要解释」）' },
          json: { type: 'boolean', description: '要结构化 JSON 输出时设为 true' },
          maxTokens: { type: 'integer', description: `输出上限，默认 ${DEFAULT_OUTPUT_TOKENS}，最大 ${MAX_OUTPUT_TOKENS}` },
          temperature: { type: 'number', description: '默认 0.2；抽取/翻译保持低值' },
          think: { type: 'boolean', description: '是否允许模型思考（默认 false，避免空 content 与浪费 token）' },
          timeoutSec: { type: 'integer', description: `请求超时秒数，默认 ${DEFAULT_TIMEOUT_SEC}` },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      async execute(args) { return runGenerate(args || {}) },
    },
    {
      name: 'npu_vision',
      description: '让本机多模态小模型看一张**本机图片**并回答问题：截图/照片里有什么、读图上的文字（OCR）、按图回答。'
        + '需要目标 role 带多模态投影（npu_roles 里 multimodal=true，通常 role=vision）；不支持纯文本模型。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本机图片绝对路径（png/jpg/jpeg/webp/gif）' },
          question: { type: 'string', description: '要它回答的问题；省略则描述图片并抄出所有文字' },
          role: { type: 'string', description: '可选：指定多模态 role，省略则自动挑一个带 mmproj 的槽位' },
          maxTokens: { type: 'integer', description: `输出上限，默认 ${DEFAULT_OUTPUT_TOKENS}` },
          timeoutSec: { type: 'integer', description: `请求超时秒数，默认 ${DEFAULT_TIMEOUT_SEC}` },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      async execute(args) { return runVision(args || {}) },
    },
  ]
}

/** 只读诊断：给单测/日志用（不注册工具） */
export const __internals = { compactRoles, warmingText, errorText }