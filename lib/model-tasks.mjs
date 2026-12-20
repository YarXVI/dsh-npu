/**
 * 1.9.76：**任务分类**的唯一事实来源。
 *
 * 用户 2026-11-11 原话：
 *   「现有的模型调用分类已经无法满足调用需求，比如 Index-Translate-omni-2B
 *     就直接包含了文本到文本翻译、图片到文字翻译以及语音到文本甚至语音到语音翻译，
 *     优化模型调用分类，在不改动主要调用名的情况下，让其他插件或者程序调用 NPU 模型时更智能」
 *
 * 所以这里把三件事分清楚：
 *   1. `role`   —— 槽位在面板里占的那一格（chat / translate / vision …）。**不改**：
 *                 它同时是对外调用名（alias），动一个就让已配好的插件全部 404；
 *   2. `tasks`  —— 这个模型**实际能完成的任务**，可以多个（translate + ocr + transcribe）；
 *   3. `modalities` —— 吃哪种输入、吐哪种输出（text / image / audio / vector）。
 *
 * ## 为什么音频任务也走 /v1/chat/completions
 *
 * 代理只实现三条推理路径（见 lib/supervisor.mjs 的 inferencePaths）：
 *   /v1/chat/completions、/v1/completions、/v1/embeddings。
 * 历史 UI 把「语音转写」写成 /v1/audio/transcriptions，但代理**没有**那条转发——
 * 按那句提示去调只会 404。OpenAI 规范里音频本来就有两条路，`input_audio` 内容块
 * 走 chat/completions 是 gpt-4o-audio 的正式用法；omni 类模型（LFM3-Omni、
 * Index-Translate-omni）在 llama.cpp 上正是这条。这里如实标注，不新增实现不了的端点。
 *
 * ## 推导优先级（高 → 低）
 *   1. 槽位显式配置的 `tasks`（面板勾选 / 程序写入）—— 用户说了算；
 *   2. 没配时按 `role` 的默认任务表（ROLE_TASKS）；
 *   3. 事实补强：有 mmproj → 补「看图」类任务（仅在没声明任何视觉任务时）；
 *   4. 事实裁剪：embed:true / llm:false 的槽位不做生成 → 只留 embed。
 */

/** 实现路径：就是代理真正转发的那两条 */
export const TASK_KIND = Object.freeze({ GEN: 'gen', EMBED: 'embed' })

/** 实现路径 → 真实端点（给程序看的，不是给人看的提示） */
export const ENDPOINT_OF_KIND = Object.freeze({
  gen: '/v1/chat/completions',
  embed: '/v1/embeddings',
})

/**
 * 任务表。字段：
 *   id      稳定标识（程序用；改名会让下游配置失效）
 *   label   中文名（面板的用途名）
 *   kind    gen / embed → 决定端点
 *   in/out  模态（OpenAI 风格：text / image / audio；出方向另有 vector）
 *   aliases 调用方可能写的自然说法（npu_run 的 task 参数按它匹配）
 *   hint    一句话：适合什么、别指望什么
 *   group   分组（面板按组渲染，避免十几项平铺）
 */
export const TASKS = Object.freeze([
  // ── 对话与整理 ────────────────────────────────────────────────
  {
    id: 'chat', label: '工具对话', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['对话', 'chat', 'conversation', 'qa', '问答'],
    hint: '插件/工具发起的短对话，不是给人闲聊用的长会话。',
  },
  {
    id: 'completion', label: '补全续写', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['补全', '续写', 'completion', 'continue', 'fim'],
    hint: '给一段开头接着往下写；代码补全也落这一类。',
  },
  {
    id: 'rewrite', label: '改写润色', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['润色', '改写', 'rewrite', 'polish', 'rephrase'],
    hint: '保意不变形，只改措辞与语体。',
  },
  {
    id: 'summarize', label: '摘要要点', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['摘要', '总结', '要点', 'summarize', 'summary', 'tldr'],
    hint: '长文压成要点；上下文是硬约束，超长先分段再汇总。',
  },
  {
    id: 'extract', label: '结构化抽取', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['抽取', '结构化', '信息提取', 'extract', 'json', 'ner'],
    hint: '从文本里抽字段并输出 JSON；结果一定要复核。',
  },
  {
    id: 'classify', label: '分类打标', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['分类', '打标', '标签', 'classify', 'label', 'sentiment', '情感'],
    hint: '给一条文本判类别/打标签；批量时逐条喂。',
  },
  {
    id: 'translate', label: '文本翻译', kind: 'gen', group: 'text', in: ['text'], out: ['text'],
    aliases: ['翻译', 'translate', 'mt', '译文', '英译中', '中译英'],
    hint: '文本到文本的翻译；术语与数字保真是这类模型的强项。',
  },

  // ── 视觉（吃图）──────────────────────────────────────────────
  {
    id: 'caption', label: '图像理解', kind: 'gen', group: 'vision', in: ['image'], out: ['text'],
    aliases: ['看图', '识图', '描述图片', 'caption', 'describe', 'vlm'],
    hint: '描述图里有什么；不保证读准小字。',
  },
  {
    id: 'vqa', label: '图文问答', kind: 'gen', group: 'vision', in: ['image', 'text'], out: ['text'],
    aliases: ['按图回答', '看图问答', 'vqa', '视觉问答'],
    hint: '带图提问；问得越具体答得越准。',
  },
  {
    id: 'ocr', label: '文字识别', kind: 'gen', group: 'vision', in: ['image'], out: ['text'],
    aliases: ['ocr', '读字', '识别文字', '抄文字', 'textrec'],
    hint: '把图上的字抄成文本；版面复杂时配合「版面解析」。',
  },
  {
    id: 'image-translate', label: '图片翻译', kind: 'gen', group: 'vision', in: ['image'], out: ['text'],
    aliases: ['图片翻译', '图翻', '截图翻译', 'image-translate', 'translate-image'],
    hint: '读图上的字并直接译成目标语言，比「先 OCR 再翻译」少一次误差传递。',
  },
  {
    id: 'parse-layout', label: '版面解析', kind: 'gen', group: 'vision', in: ['image'], out: ['text'],
    aliases: ['版面', 'layout', '表格识别', '阅读顺序', 'parse'],
    hint: '还原表格/多栏的阅读顺序与结构；输出仍是文本。',
  },

  // ── 语音（吃音频 / 吐音频）────────────────────────────────────
  {
    id: 'transcribe', label: '语音转写', kind: 'gen', group: 'audio', in: ['audio'], out: ['text'],
    aliases: ['转写', '听写', 'asr', 'stt', 'transcribe', '语音转文本'],
    hint: '音频 → 原文，走 /v1/chat/completions 的 input_audio 块（代理没有 /v1/audio/transcriptions）。',
  },
  {
    id: 'speech-translate', label: '语音翻译', kind: 'gen', group: 'audio', in: ['audio'], out: ['text'],
    aliases: ['语音翻译', '同传', 'speech-translate', 's2t'],
    hint: '听到的语言直接译成目标语言文本；「语音到语音」要先拿到文本再交给 TTS。',
  },
  {
    id: 'tts', label: '语音合成', kind: 'gen', group: 'audio', in: ['text'], out: ['audio'],
    aliases: ['tts', '合成语音', '朗读', 'text-to-speech', '配音'],
    hint: '文本 → 音频；能不能出声取决于模型与运行时的音频输出支持。',
  },

  // ── 检索 ─────────────────────────────────────────────────────
  {
    id: 'embed', label: '向量检索', kind: 'embed', group: 'retrieval', in: ['text'], out: ['vector'],
    aliases: ['检索', '向量', 'embedding', 'embed', '召回', '相似度'],
    hint: '文本 → 向量，走 /v1/embeddings；这类槽位不能做生成。',
  },
])

/** id → 任务定义 */
export const TASK_BY_ID = Object.freeze(Object.fromEntries(TASKS.map((t) => [t.id, t])))

/** 面板分组（顺序即渲染顺序） */
export const TASK_GROUPS = Object.freeze([
  { id: 'text', label: '对话与整理', hint: '文本进、文本出' },
  { id: 'vision', label: '视觉', hint: '吃图像（需要 mmproj 投影）' },
  { id: 'audio', label: '语音', hint: '吃音频 / 吐音频（需要模型本身支持）' },
  { id: 'retrieval', label: '检索', hint: '出向量，不能生成' },
])

/**
 * role → 默认任务。
 *
 * **role 一个都不改**（chat/translate/vision/organize/memory/stt 原样保留），
 * 因为它们同时是对外调用名。这里只说明「这个 role 默认代表哪些任务」。
 * organize 的历史语义是「文本整理 → embeddings」，但任务层不跟它绑：
 * 若那个槽位真是 embedding 模型（embed:true），下面的裁剪会只留 embed。
 */
export const ROLE_TASKS = Object.freeze({
  chat: ['chat', 'rewrite', 'summarize', 'extract', 'classify', 'completion'],
  translate: ['translate'],
  vision: ['caption', 'vqa', 'ocr', 'parse-layout'],
  layout: ['parse-layout', 'ocr'],
  organize: ['summarize', 'extract', 'classify'],
  memory: ['embed'],
  stt: ['transcribe', 'speech-translate'],
})

/**
 * 有图像投影（mmproj）时**自动补什么任务**。
 *
 * 这是结构事实，不是猜模型名：`mmproj` 就是视觉编码器，挂上它意味着这个槽位
 * 能吃图。但「能吃图」具体等于哪件事，取决于它本来在干什么：
 *   - role=translate 的槽位挂上 mmproj → 它能**看图翻译**（translate + 视觉）；
 *     这时候补 caption/vqa 反而是降级：用户要的是翻译，不是描述。
 *   - 其它槽位挂 mmproj → 补最通用的两项（图像理解 + 图文问答）。
 *
 * 实测（用户本机）：translate 槽位挂的是 Index-Translate-omni-2B 的 mmproj，
 * 它确实既能文本翻译也能图片翻译；旧规则会推导出 translate+caption+vqa，
 * 缺的恰好是用户真正在意的那一项。
 */
const MMPROJ_BY_ROLE = { translate: ['image-translate'] }
const MMPROJ_DEFAULT = ['caption', 'vqa']

/**
 * 任务 → 哪些 role 默认就包含它（反转 ROLE_TASKS）。
 *
 * 面板要显示「这个 role 之外多出来的能力」，就需要知道「role 默认都有哪些」，
 * 否则前端得抄一份 ROLE_TASKS —— 抄一份必然漂移（改一处漏两处）。
 * 这份表随 /slots 的 taskCatalog 一起下发，前端只读不抄。
 */
export const DEFAULT_ROLES_BY_TASK = Object.freeze(TASKS.reduce((acc, t) => {
  acc[t.id] = Object.keys(ROLE_TASKS).filter((r) => ROLE_TASKS[r].includes(t.id))
  return acc
}, {}))

const str = (v) => (v == null ? '' : String(v).trim())
const lower = (v) => str(v).toLowerCase()
const order = new Map(TASKS.map((t, i) => [t.id, i]))

/**
 * 把任意写法（id / 中文标签 / 别名）解析成任务 id。
 * 解析不出来返回空串——**绝不猜**：猜错会让调用打到不存在的能力上。
 */
export function resolveTask(wanted) {
  const w = lower(wanted)
  if (!w) return ''
  if (TASK_BY_ID[w]) return w
  const hit = TASKS.find((t) => lower(t.label) === w || (t.aliases || []).some((a) => lower(a) === w))
  if (hit) return hit.id
  // 前缀匹配只对够长的输入做，避免 "c" 之类的碎片命中一堆任务
  if (w.length >= 3) {
    const loose = TASKS.find((t) => (t.aliases || []).some((a) => lower(a).startsWith(w)))
    if (loose) return loose.id
  }
  return ''
}

/** 过滤 + 去重 + 保序；未知 id 直接丢弃（配置里可能躺着手写的脏值） */
export function normalizeTasks(input) {
  const list = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[,\s]+/) : [])
  const out = []
  for (const raw of list) {
    const id = resolveTask(raw)
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/** 某个 role 的默认任务（未配置 tasks 时用）；自定义 role 按 chat 给，别给空 */
export function tasksForRole(role) {
  const r = lower(role) || 'chat'
  return (ROLE_TASKS[r] || ROLE_TASKS.chat).slice()
}

/**
 * 槽位实际能做的任务。
 * @param {object} slot 归一化后的槽位（config.slots[i] 或 supervisor 里那一份）
 * @returns {string[]} 任务 id 列表；embedding 槽位里不会出现 gen 任务
 */
export function tasksForSlot(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  const declared = normalizeTasks(s.tasks)
  let tasks = declared.length ? declared : tasksForRole(s.role)
  // 事实补强：有视觉投影 → 至少能看图（已声明视觉任务就不重复加）
  if (str(s.mmproj) && !tasks.some((id) => (TASK_BY_ID[id] || { in: [] }).in.includes('image'))) {
    tasks = tasks.concat(MMPROJ_BY_ROLE[lower(s.role)] || MMPROJ_DEFAULT)
  }
  /**
   * 第五轮 R5-TASKS-01：没有 mmproj 就没有视觉输入能力 —— 吃图任务（caption/vqa/ocr/
   * image-translate/parse-layout）必须裁掉。role=vision 的默认任务表仍保留，但只有结构
   * 字段 mmproj 存在（或显式任务且 mmproj 存在）才对内广告，避免 /v1/models 宣称 vision
   * 而 npu_vision/选槽门又拒绝同一槽位。
   */
  if (!str(s.mmproj)) {
    tasks = tasks.filter((id) => {
      const t = TASK_BY_ID[id]
      return !(t && Array.isArray(t.in) && t.in.includes('image'))
    })
  }
  // 事实裁剪：embedding / llm:false 的槽位不做生成
  if (s.embed === true) {
    tasks = tasks.filter((id) => (TASK_BY_ID[id] || {}).kind === 'embed')
  } else {
    /**
     * 1.9.79 修：**没开 embedding 的槽位不能宣告 embed 任务**。
     *
     * 上面那条只处理「它就是向量槽」；这条处理反向情况——「它不是向量槽，
     * 但 role 的默认任务里带 embed」（memory 角色的 ROLE_TASKS 里就有 embed）。
     *
     * 事故现场（本机真实配置）：WeMM-Embedding-2B 被配成 memory 槽位，
     * 但 embed=false / llm=true —— `buildPresetIni` 只在 `embed === true` 时写
     * `embeddings = true`，所以 llama.cpp 的 /v1/embeddings 返回 **501**。
     * 而 /v1/models 同时广告 `capabilities: ["embedding"]` 与
     * `endpoints: [..., "/v1/embeddings"]`：外部程序照清单调用必然失败，
     * 而且拿到的 501 会被误读成「模型坏了」。
     *
     * 能力描述必须与配置事实一致：embed 端点只在 `embed === true` 时存在。
     * 用户真想用向量检索，就到面板把该槽位设成 embedding 槽位（那是唯一会让
     * INI 写出 embeddings=true 的配置）。
     */
    tasks = tasks.filter((id) => (TASK_BY_ID[id] || {}).kind !== 'embed')
    /**
     * 第五轮 R5-TASKS-02：llm:false 且 embed:false 的槽位既不能生成也不能向量检索；
     * 旧实现仍把任务裁成 ['embed']、宣告 /v1/embeddings + embedding，但 buildPresetIni
     * 只在 embed===true 时写 embeddings=true，实际请求必然 501。两种能力都没有就返回空任务。
     */
    if (s.llm === false) tasks = tasks.filter((id) => (TASK_BY_ID[id] || {}).kind !== 'gen')
  }
  // 裁剪后一个不剩：说明它就是个纯向量槽，别回落到 chat（那会把「不能生成」说反）
  if (!tasks.length) {
    if (s.embed === true) tasks = ['embed']
    // 其它裁空情形（角色默认只有视觉任务但缺 mmproj、或 llm 与 embed 都关闭）保持空：
    // 不再伪造 ['chat'] 广告一个没有依据的能力。
  }
  return [...new Set(tasks)].sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99))
}

/** 任务 id → 人能读的标签 */
export function describeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : [])
    .map((id) => TASK_BY_ID[id])
    .filter(Boolean)
    .map((t) => ({ id: t.id, label: t.label, kind: t.kind, endpoint: ENDPOINT_OF_KIND[t.kind] || '' }))
}

/**
 * 槽位的完整能力快照（给插件 / 程序 / agent 看的就是这一份）。
 * 不含路径、不含端口：这是**能力描述**，不是运行态。
 */
export function capabilitiesOfSlot(slot) {
  const s = slot && typeof slot === 'object' ? slot : {}
  const tasks = tasksForSlot(s)
  const defs = tasks.map((id) => TASK_BY_ID[id]).filter(Boolean)
  const kinds = [...new Set(defs.map((t) => t.kind))]
  const inputs = new Set(['text'])
  const outputs = new Set()
  for (const t of defs) {
    for (const m of t.in) inputs.add(m)
    for (const m of t.out) outputs.add(m)
  }
  if (!outputs.size) outputs.add('text')
  return {
    tasks,
    labels: defs.map((t) => t.label),
    kinds,
    endpoints: [...new Set(kinds.map((k) => ENDPOINT_OF_KIND[k]).filter(Boolean))],
    inputModalities: [...inputs],
    outputModalities: [...outputs],
    embed: kinds.includes('embed'),
    gen: kinds.includes('gen'),
  }
}

/** 一组槽位里出现过的全部任务（/v1/models 目录级摘要用） */
export function collectTasks(slots) {
  const out = []
  for (const s of Array.isArray(slots) ? slots : []) {
    for (const id of tasksForSlot(s)) if (!out.includes(id)) out.push(id)
  }
  return out.sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99))
}

/** 任务 → 端点（真的那个） */
export function endpointOfTask(taskId) {
  const t = TASK_BY_ID[resolveTask(taskId)]
  return t ? (ENDPOINT_OF_KIND[t.kind] || '') : ''
}

/**
 * 把任务能力翻译成 **OpenAI 模型清单里的 capabilities 词表**。
 * 认不出的任务不硬翻译——宁可少报，也不骗客户端。
 */
export function openAICapabilities(cap) {
  const c = cap && typeof cap === 'object' ? cap : {}
  const out = []
  const add = (v) => { if (v && !out.includes(v)) out.push(v) }
  if (c.gen) { add('chat'); add('completion') }
  if (c.embed) add('embedding')
  const inputs = Array.isArray(c.inputModalities) ? c.inputModalities : []
  const outputs = Array.isArray(c.outputModalities) ? c.outputModalities : []
  if (inputs.includes('image')) add('vision')
  if (inputs.includes('audio')) add('audio-in')
  if (outputs.includes('audio')) add('audio-out')
  return out
}
