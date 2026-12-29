/**
 * agent-tools.mjs — 让 DSH 主模型直接调度本机小模型（角色契约层，纯函数）。
 *
 * ## 为什么是「角色」而不是「模型名」
 *
 * 用户明确要求（2026-11-06）：**不要写死模型名单**。模型随时可能换体积、换能力、
 * 换后端（NPU ↔ Vulkan ↔ CUDA），今天一个 0.8B 明天可能就换成 7B。
 * 所以对 agent 暴露的唯一稳定契约是 `role`（chat / translate / vision / organize /
 * memory / stt …这些值本身也来自配置，不在代码里枚举），模型、后端、上下文长度、
 * 是否多模态全部**在调用时**从当前配置与运行态推导。
 *
 * ## 职责边界
 *
 * - 本文件只做推导与组装：找槽位、算能力、拼请求体、解析响应；
 * - 不发起网络请求、不读文件、不碰 supervisor（这些在 index.js 里，便于注入测试）；
 * - 找不到、选不出、放不下时**给出可执行的下一步**，而不是一句「失败」。
 *
 * 依赖 `config.slots[]` 的归一化字段（见 lib/config.mjs）：id / backend / model /
 * name / alias / role / contextWindow / embed / llm / enabled / mmproj / stale。
 * 运行态来自 `supervisor.status()`：`{ slots: [{ id, ready, running, starting, lastError }] }`。
 */

/** 工具一次最多给多少输出 token（防止 agent 让小模型写长文，把上下文吃光） */
export const MAX_OUTPUT_TOKENS = 4096
/** 单次请求默认输出 token */
export const DEFAULT_OUTPUT_TOKENS = 512
/** 温度默认值：小模型做抽取/翻译要稳，不要发散 */
export const DEFAULT_TEMPERATURE = 0.2
/** 多模态单图上限（base64 之后大约再涨 1/3；llama.cpp 吃 12MB 以内都还行） */
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024

import { tasksForSlot, resolveTask, TASK_BY_ID, endpointOfTask } from './model-tasks.mjs'

const str = (v) => (v == null ? '' : String(v).trim())
const lower = (v) => str(v).toLowerCase()

/** 槽位对应的角色（role 缺失时退回 name / alias；都没有就 chat） */
export function roleOf(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  return lower(s.role) || lower(s.name) || lower(s.alias) || 'chat'
}

/** 槽位对外的 model id：优先 alias（代理路由认它），没有就退回 role/name */
export function modelIdOf(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  return str(s.alias) || str(s.role) || str(s.name) || str(s.model)
}

/** 模型短名（只给人和 agent 看，不参与路由） */
export function modelLabelOf(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  const raw = str(s.model)
  if (!raw) return modelIdOf(s)
  const base = raw.split(/[\\/]/).pop() || raw
  return base.replace(/\.gguf$/i, '')
}

/** 能不能做 chat/completions */
export function isChatCapable(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  return s.enabled !== false && s.llm !== false && s.embed !== true
}

/** 是不是向量检索槽（走 /v1/embeddings，不能拿来做问答） */
export function isEmbedCapable(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  return s.enabled !== false && s.embed === true
}

/**
/** 这个槽位能不能做某个任务（任务推导的唯一入口是 model-tasks.mjs） */
export function canDoTask(slot, task) {
  const id = resolveTask(task)
  if (!id) return false
  return tasksForSlot(slot).includes(id)
}

/** 任务要求的入口能力：图像任务要有 mmproj，生成任务要能生成 */
export function taskRequirement(task) {
  const t = TASK_BY_ID[resolveTask(task)] || null
  if (!t) return null
  return {
    id: t.id,
    label: t.label,
    kind: t.kind,
    endpoint: endpointOfTask(t.id),
    needsImage: t.in.includes('image'),
    needsAudio: t.in.includes('audio'),
    needsGen: t.kind === 'gen',
    needsEmbed: t.kind === 'embed',
  }
}

/** 多模态判据：**只认结构事实**（有 mmproj 投影文件），不猜模型名。
 * 猜名字的代价是模型一换就骗人；没标 mmproj 但确实是多模态的情况，
 * 允许调用方显式指定 role 绕过（工具会带一句提醒，不硬拦）。
 */
export function isMultimodal(slot) {
  return !!str(slot && slot.mmproj)
}

/** 运行态索引：id → { ready, running, starting, lastError } */
function statusIndexOf(status) {
  const map = new Map()
  const list = status && Array.isArray(status.slots) ? status.slots : []
  for (const s of list) {
    if (s && s.id) map.set(String(s.id), s)
  }
  return map
}

/** 当前偏好的后端（配置里可能是 'auto'） */
export function activeBackendOf(config) {
  const c = config && typeof config === 'object' ? config : {}
  const pref = str(c.backendPref)
  if (pref && pref !== 'auto') return pref
  const mode = str(c.mode)
  if (mode === 'npu') return 'flm'
  if (mode === 'gpu') return 'llamacpp-vulkan'
  return ''
}

/** 槽位排序权重：当前活动框架里真实存在的 > 跑着的 > 就绪的 > 配置顺序 */
function rankOf(slot, statusMap, backend) {
  const st = statusMap.get(String(slot.id)) || {}
  let score = 0
  /**
   * 致命区分：`status.slots` 只含**当前活动框架**的槽位。
   * 配置里可能同时留着 vulkan 和 cuda 两套同 role 槽位（切框架时保留），
   * 而 supervisor 只加载活动后端那一套。选到不在 status 里的槽位，
   * `ensure()` 会直接抛 `unknown slot`——实测踩过：vision 选到 vulkan 槽、
   * 活动框架是 cuda，agent 永远收到「正在加载」却永远加载不起来。
   */
  if (statusMap.size > 0 && !statusMap.has(String(slot.id))) score -= 1000
  if (st.running) score += 8
  if (st.ready) score += 4
  if (st.starting) score += 2
  if (backend && slot.backend === backend) score += 1
  return score
}

/** 按角色聚合的「当前能用什么」快照（给 npu_roles / 错误提示用） */
export function capabilitySnapshot(config, status) {
  const c = config && typeof config === 'object' ? config : {}
  const slots = Array.isArray(c.slots) ? c.slots.filter((s) => s && s.enabled !== false) : []
  const statusMap = statusIndexOf(status)
  const backend = activeBackendOf(c)
  const groups = new Map()

  for (const slot of slots) {
    const role = roleOf(slot)
    if (!groups.has(role)) groups.set(role, [])
    groups.get(role).push(slot)
  }

  const roles = []
  for (const [role, members] of groups) {
    const ranked = members.slice().sort((a, b) => rankOf(b, statusMap, backend) - rankOf(a, statusMap, backend))
    const top = ranked[0]
    const st = statusMap.get(String(top.id)) || {}
    const chat = members.some(isChatCapable)
    const embed = members.some(isEmbedCapable)
    const multimodal = members.some(isMultimodal)
    roles.push({
      role,
      model: modelLabelOf(top),
      model_id: modelIdOf(top),
      backend: str(top.backend),
      backends: [...new Set(members.map((s) => str(s.backend)).filter(Boolean))],
      contextWindow: Number(top.contextWindow) || 0,
      chat,
      embed,
      multimodal,
      /**
       * 1.9.76：这个 role 实际能做的任务（多槽位取并集）。
       *
       * agent 靠它判断「能不能让它读图/听音频」，而不是靠 role 名猜——
       * 用户完全可以把 role=translate 的槽位换成 omni 模型，那时它还能 OCR。
       */
      tasks: [...new Set(members.flatMap((s) => tasksForSlot(s)))],
      ready: members.some((s) => (statusMap.get(String(s.id)) || {}).ready === true),
      running: members.some((s) => (statusMap.get(String(s.id)) || {}).running === true),
      /** 当前活动框架里是否真的有这套槽位（false = 只有在切到对应框架后才可用） */
      inActiveBackend: statusMap.size === 0 ? true : statusMap.has(String(top.id)),
      stale: members.some((s) => s.stale === true),
      lastError: st.lastError || null,
    })
  }
  roles.sort((a, b) => (a.role === 'chat' ? -1 : b.role === 'chat' ? 1 : 0) || a.role.localeCompare(b.role))
  return { roles, backend, total: slots.length }
}

/**
 * 选槽位。
 *
 * @param {object} config
 * @param {object} status   supervisor.status()
 * @param {string} wanted   agent 传来的 role（空 = 自动挑一个能聊的）
 * @param {{ mode?: 'chat'|'vision'|'any' }} [opts]  vision = 只挑带 mmproj 且能对话的槽位
 * @returns {{ ok: true, slot: object, role: string, alternates: string[] } | { ok: false, message: string }}
 */
export function resolveRoleSlot(config, status, wanted, opts = {}) {
  const c = config && typeof config === 'object' ? config : {}
  const slots = Array.isArray(c.slots) ? c.slots.filter((s) => s && s.enabled !== false) : []
  const statusMap = statusIndexOf(status)
  const backend = activeBackendOf(c)
  const mode = opts.mode === 'any' ? 'any' : opts.mode === 'vision' ? 'vision' : 'chat'
  /**
   * 1.9.76：**按任务挑槽位**。
   *
   * 用户要的是「按用途自动选端点」的升级版：调用方说"我要做 image-translate"，
   * 它应该自己找到真正能做这件的槽位，而不是先逼它猜 role 名。
   * 任务 → 要求（要不要 mmproj / 能不能生成）在 model-tasks.mjs 里定义，
   * 这里只做「满足要求 + 不在活动框架的降权」。
   */
  const taskId = resolveTask(opts.task)
  const req = taskId ? taskRequirement(taskId) : null
  const accepts = (s) => {
    if (req && !tasksForSlot(s).includes(taskId)) return false
    return mode === 'any'
      ? true
      : mode === 'vision' ? (isChatCapable(s) && isMultimodal(s)) : isChatCapable(s)
  }
  const wantedLower = lower(wanted)

  if (slots.length === 0) {
    return { ok: false, message: '当前没有启用的模型槽位。去面板「启动」页添加/启用一个模型后再调用；或先看 npu_roles。' }
  }

  const sorted = slots.slice().sort((a, b) => rankOf(b, statusMap, backend) - rankOf(a, statusMap, backend))
  const alternates = [...new Set(sorted.filter(accepts).map(roleOf))]
  /** 该槽位是否在当前活动框架里真实存在（status 为空 = supervisor 未投影，按理论可用处理） */
  const inStatus = (s) => statusMap.size === 0 || statusMap.has(String(s.id))
  /** 选中槽位不在活动框架时的说明：agent 该自己做什么、用户该做什么，写清楚 */
  const notInBackend = (s) => {
    const live = [...new Set(slots.filter((x) => inStatus(x)).map((x) => x.backend))]
    return `role=${roleOf(s)} 的槽位（${s.backend}）不在当前活动框架里，现在能启动的是 ${live.join(' / ') || '（无）'}。`
      + '这通常意味着「配置里保留了上一个框架的槽位」。请在面板切到该框架、或在当前框架下加一个同 role 的槽位；'
      + '切换前的调用不会有任何效果，别反复重试。'
  }

  /**
   * 1.9.76：**任务优先于 role 名**。
   *
   * 调用方说"帮我做语音转写"时，它不该被迫记住那个槽位叫 stt 还是 omni；
   * 只要某个槽位的 tasks 里有 transcribe，就该命中它。role 名仍然是合法输入
   * （向后兼容：已有的调用都是传 role）。
   */
  if (taskId) {
    const byTask = sorted.find(accepts)
    if (!byTask) {
      const able = slots.filter((s) => tasksForSlot(s).includes(taskId)).map((s) => `role=${roleOf(s)}`)
      return {
        ok: false,
        message: `没有能做「${req ? req.label : taskId}」的槽位。${able.length ? `当前登记了这项任务的：${able.join('、')}（但都不满足入口条件）。` : ''}`
          + (req && req.needsImage ? '看图/读字需要槽位配 mmproj 投影；' : '')
          + '先调 npu_roles 看各 role 的 tasks，或到面板给槽位勾上这个任务。',
      }
    }
    if (!inStatus(byTask)) return { ok: false, message: notInBackend(byTask) }
    /**
     * 1.9.79 修：**指定了 role 就不能静默换成别的模型**。
     *
     * 实测：`npu_run({role:'memory', task:'summarize'})` 返回的是 `role=chat` 的结果 ——
     * memory 是向量槽位、tasks 只有 embed，`accepts` 不成立，于是 `|| byTask` 直接
     * 回落给 chat。调用方以为自己拿到的是 memory 的输出（它甚至可能是在拿这个
     * 结论做「向量模型能否生成」的判断），实际来源完全不同。
     *
     * 同样的静默回落也发生在 role 名写错的时候（旧行为：随便挑一个能做的）。
     * 现在两种情况都明确报错，并给出可用的替代 role —— 调用方自己决定要不要换。
     */
    let hit = byTask
    if (wantedLower) {
      const namedAll = sorted.filter((s) => [roleOf(s), lower(s.alias), lower(s.name), lower(s.id)].includes(wantedLower))
      if (!namedAll.length) {
        return {
          ok: false,
          message: `没有 role/别名/id 为「${wanted}」的槽位。当前可用：${alternates.map((r) => `role=${r}`).join('、') || '（无）'}。`
            + '先调 npu_roles 看详情；也可以去掉 role 参数，让插件按任务自动挑。',
        }
      }
      /**
       * 第五轮 R5-AGENT-01：显式 role/alias 可能命中多个同 role 槽位（共享槽位表后常见）。
       * 旧实现取排名第一的那个再校验 accepts → 同 role 里明明有能做该任务/带 mmproj 的
       * 槽位也报错，且提示「请用 role=<同一个 role>」形成死循环。
       * 现在先在同一 name 集合里按排名选满足 accepts 的槽位，全部不满足才报错。
       */
      const named = namedAll.find(accepts)
      if (!named) {
        const first = namedAll[0]
        const other = alternates.find((r) => r !== roleOf(first))
        return {
          ok: false,
          message: `role=${roleOf(first)} 不能做「${req ? req.label : taskId}」：它登记的任务是 ${tasksForSlot(first).join('、') || '（未登记）'}。`
            + (other ? `要做「${req ? req.label : taskId}」请用 role=${other}，或去掉 role 参数让插件自动挑；`
              : `该 role 下没有满足这个任务入口条件的槽位；请去掉 role 参数让插件自动挑其它 role，`)
            + '也可以到面板给该槽位勾上这个任务/补齐多模态投影。',
        }
      }
      hit = named
    }
    // 审计修复：按 task 自动挑的 byTask 已在上面检查过 inStatus，但显式 role 选中的
    // named 可能是族里保留下来的非活动后端槽位。漏检查会返回 ok:true，调用方并不
    // 知道它不在当前框架，slotState() 永远拿不到 ready → 每次都回复『正在加载』。
    if (!inStatus(hit)) return { ok: false, message: notInBackend(hit) }
    return {
      ok: true,
      slot: hit,
      role: roleOf(hit),
      task: taskId,
      alternates: alternates.filter((r) => r !== roleOf(hit)),
      inStatus: true,
    }
  }

  if (wantedLower) {
    const namedAll = sorted.filter((s) => [roleOf(s), lower(s.alias), lower(s.name), lower(s.id)].includes(wantedLower))
    if (!namedAll.length) {
      return {
        ok: false,
        message: `没有 role/别名/id 为「${wanted}」的槽位。当前可用：${alternates.map((r) => `role=${r}`).join('、') || '（无）'}。`
          + '先调 npu_roles 看详情（模型会换，别记旧名字）。',
      }
    }
    // 同 role 多槽位：优先选满足入口条件（chat 可生成 / vision 带 mmproj）且排名最高的那个
    const hit = namedAll.find(accepts) || namedAll[0]
    if ((mode === 'chat' || mode === 'vision') && !isChatCapable(hit)) {
      return {
        ok: false,
        message: `role=${roleOf(hit)} 是向量检索槽（embed），不能做问答/生成；它走 /v1/embeddings。`
          + `要做生成请用：${alternates.map((r) => `role=${r}`).join('、') || '（无）'}。`,
      }
    }
    /**
     * 1.9.79 修：**vision 模式必须校验多模态**。
     *
     * 上面只判了 `mode === 'chat'`，于是 `npu_vision(role='chat')` 会把一个
     * 没有 mmproj 的纯文本槽位当成能看图：先花 30–180 秒加载模型，再把带
     * image_url 的请求发过去 —— llama.cpp 对没有投影的模型只会报 500 或干脆
     * 忽略图片，用户等一分钟换来一句看不懂的错。
     * 入口条件不满足就该当场拒绝，并告诉他哪些 role 真的能看图。
     */
    if (mode === 'vision' && !isMultimodal(hit)) {
      const able = slots.filter((s) => isChatCapable(s) && isMultimodal(s)).map((s) => `role=${roleOf(s)}`)
      return {
        ok: false,
        message: `role=${roleOf(hit)} 没有 mmproj（多模态投影），不能看图。`
          + (able.length ? `能看图的：${able.join('、')}。` : '先到面板给要用的槽位配置 mmproj 投影文件。')
      }
    }
    if (!inStatus(hit)) return { ok: false, message: notInBackend(hit) }
    return { ok: true, slot: hit, role: roleOf(hit), task: taskId || '', alternates: alternates.filter((r) => r !== roleOf(hit)), inStatus: true }
  }

  const auto = sorted.find(accepts)
    || (mode === 'vision' ? null : sorted.find((s) => roleOf(s) === 'chat'))
  if (!auto) {
    if (mode === 'vision') {
      const able = slots.filter(isMultimodal).map((s) => `role=${roleOf(s)}`)
      return {
        ok: false,
        message: `没有带多模态投影（mmproj）的槽位。${able.length ? `当前可看图的：${able.join('、')}。` : ''}`
          + '看图的模型要在面板里配置 mmproj 投影文件；否则请用 npu_run 做纯文本任务。',
      }
    }
    return {
      ok: false,
      message: '没有可用的生成槽位（enabled 且 llm≠false）。到面板启用一个「工具对话 / 文本翻译 / 多模态识别」用途的模型。',
    }
  }
  if (!inStatus(auto)) {
    // 自动挑选时若全部不在活动框架，明确说不必重试，而不是让 agent 收到 warming 后无限重试
    return { ok: false, message: notInBackend(auto) }
  }
  return { ok: true, slot: auto, role: roleOf(auto), alternates: alternates.filter((r) => r !== roleOf(auto)), inStatus: true }
}

/**
 * 输入预算：上下文窗口是**硬约束**，小模型塞爆了只会得到「模型答非所问」。
 * 粗算：中文 ≈1 字/token，英文 ≈4 字/token；这里按 1.2 字/token 取保守值，
 * 再扣掉输出预算（给模型留出说话的空间）。
 */
export function inputBudgetChars(contextWindow, outputTokens = DEFAULT_OUTPUT_TOKENS) {
  const ctx = Number(contextWindow) || 0
  if (ctx <= 0) return 0
  const reserved = Math.min(Number(outputTokens) || 0, ctx / 2)
  return Math.max(200, Math.floor((ctx - reserved) * 1.2))
}

/**
 * 拼 /v1/chat/completions 请求体。
 *
 * 关键约定：
 * - `model` 用 alias（代理按 alias/name/文件名/路径都能路由，alias 最短最稳）；
 * - `stream: false`：agent 工具要的是最终答案，流式只会把解析搞复杂；
 * - 默认显式 `enable_thinking: false`：小模型（实测某 1B 级模型）思考会把
 *   max_tokens 全烧在 reasoning 里、content 返回空串，HTTP 200 但「看起来没回答」；
 * - `json: true` 时加 `response_format`，抽取类任务让模型自己约束格式。
 */
export function buildChatBody(slot, opts = {}) {
  const s = slot && typeof slot === 'object' ? slot : {}
  const prompt = String(opts.prompt ?? '')
  const system = str(opts.system)
  const maxTokens = clampInt(opts.maxTokens, 1, MAX_OUTPUT_TOKENS, DEFAULT_OUTPUT_TOKENS)
  const temperature = clampFloat(opts.temperature, 0, 2, DEFAULT_TEMPERATURE)
  const content = Array.isArray(opts.parts) && opts.parts.length ? opts.parts : prompt
  const messages = []
  if (system) messages.push({ role: 'system', content: system })
  messages.push({ role: 'user', content })
  const isOga = String(s.backend || '').toLowerCase() === 'amd-hybrid'
  const body = {
    model: modelIdOf(s),
    messages,
    stream: false,
    max_tokens: maxTokens,
    temperature,
    ...(!isOga ? { chat_template_kwargs: { enable_thinking: opts.think === true } } : {}),
  }
  if (opts.json === true && !isOga) body.response_format = { type: 'json_object' }
  return body
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampFloat(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 从 /v1/chat/completions 的 JSON 响应里取答案（含 reasoning 兜底） */
export function extractAnswer(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const choice = Array.isArray(p.choices) && p.choices.length ? p.choices[0] : {}
  const message = choice && typeof choice.message === 'object' ? choice.message : {}
  let text = ''
  const content = message.content
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
  }
  text = text.trim()
  const reasoning = str(message.reasoning_content || message.reasoning)
  const finish = str(choice.finish_reason)
  return {
    text,
    reasoning,
    /** content 为空但 reasoning 有内容：典型「思考把预算吃光」 */
    reasoningOnly: !text && !!reasoning,
    finish,
    usage: (p.usage && typeof p.usage === 'object') ? p.usage : null,
    model: str(p.model),
  }
}

/** 把解析结果整理成给 agent 的一段文本（含可复制的失败提示） */
export function formatAnswer(answer, meta = {}) {
  const a = answer && typeof answer === 'object' ? answer : {}
  const header = [
    `role=${meta.role || '?'}`,
    meta.model ? `model=${meta.model}` : '',
    Number.isFinite(meta.ms) ? `${Math.round(meta.ms / 100) / 10}s` : '',
  ].filter(Boolean).join(' · ')
  if (a.text) {
    return `[${header}]\n${a.text}`
  }
  if (a.reasoningOnly) {
    const tail = a.reasoning.length > 800 ? `${a.reasoning.slice(0, 800)}…` : a.reasoning
    return `[${header}]\n（模型只输出了思考过程，content 为空 —— 这是小模型的常见坑）\n<reasoning>\n${tail}\n</reasoning>\n`
      + '建议：把任务拆小、或调大 maxTokens、或换 role；不要直接把这当作答案。'
  }
  return `[${header}]\n（模型没有返回内容，finish_reason=${a.finish || '未知'}）`
}

/** 未知模型/槽位时的提示（代理 404 的 message 已经列了可用 id，这里只补下一步） */
export function isUnknownModelError(message) {
  const text = str(message)
  return /model is not enabled|not found|unknown model|404/i.test(text)
}
