/**
 * 模型级参数的**唯一事实源**（1.9.52）。
 *
 * 背景：用户要的是「像 LM Studio 那样的图形化参数界面」，而不是让人背
 * llama.cpp 的命令行写法。但做界面之前必须先解决一个更根本的问题——
 * **参数到底存在哪、谁优先**。之前这个答案散在三处，而且互相打架：
 *
 *   - `slot.args`       建槽时的模板（`-m {model} -c 4096 -ngl all`）
 *   - `slot.preset`     结构化参数（只有 router 的 INI 生成器读它）
 *   - `slot.extraArgs`  用户手填的命令行（两条路径都读）
 *
 * 三个真实陷阱（都是实测确认的，不是推测）：
 *
 *   ① **`extraArgs` 非空 → `slot.args` 被整个丢弃**
 *      `buildPresetIni` 里写的是 `const extra = s.extraArgs || s.args || []`。
 *      于是用户在界面里只设了一个「温度」，槽位模板里的 `-ngl all`
 *      （GPU 卸载层数）就**静默消失**，模型退回 CPU 跑，还查不出原因。
 *
 *   ② **`ctx-size` 先出现者为准，把用户的值挡掉**
 *      结构字段 `if (s.contextWindow) emit('ctx-size', …)` 排在 `extraArgs`
 *      之前，而 `emit` 是「先出现者为准」。所以在界面里改上下文长度，
 *      写进 `preset['ctx-size']` 后**完全不生效**。
 *
 *   ③ **单进程路径完全不认 `preset`**
 *      只有 router 的 `buildPresetIni()` 读 preset，`supervisor._spawn()`
 *      只读 `args` + `extraArgs`。同一个界面在两条路径下行为不同。
 *
 * 本模块定义的优先级（从高到低）：
 *
 *     1. `slot.extraArgs`   高级模式手填的命令行 —— 用户明说「我就要这个」
 *     2. `slot.preset`      基础模式的图形化参数
 *     3. `slot.args`        建槽时的模板
 *     4. 插件结构字段        mmproj / embeddings / contextWindow
 *
 * 「手填 > 图形化 > 模板 > 推断」是唯一说得通的顺序：越是用户亲手写的，
 * 越该赢。反过来（模板赢过界面）就会出现「界面改了没反应」。
 */

/**
 * 基础模式暴露的参数（按 DSH/llama.cpp 实际命名，与 `--help` 一一对应）。
 *
 * 只收**普通用户真的会改**的：显存/速度/采样。归到三组，
 * 每组在界面上是一个小节。
 *
 * 字段说明：
 *   key       ← INI 键名，同时也是 `--<key>` 的命令行 flag（llama.cpp 就这规矩）
 *   label     界面文案
 *   kind      'number' | 'select' | 'text'
 *   options   kind=select 时的候选值（第一个通常是「不设置」）
 *   placeholder 空值时输入框里的灰字
 *   hint      一句话解释，给不懂参数的人看
 *   min/max   数值范围（前端限制，后端也校验）
 */
export const BASIC_PARAM_GROUPS = Object.freeze([
  {
    id: 'perf',
    title: '性能',
    desc: '影响速度和显存占用。不确定就留空，用 llama.cpp 的默认值。',
    items: [
      {
        key: 'ctx-size',
        label: '上下文长度',
        kind: 'number',
        placeholder: '8192',
        hint: '模型一次能记住多少 token。越大越吃显存。',
        min: 128,
        max: 1048576,
      },
      {
        key: 'n-gpu-layers',
        label: 'GPU 卸载层数',
        kind: 'text',
        placeholder: 'auto',
        hint: '放多少层到显卡。填 all 全放 GPU（最快），数字则按需，留空由 llama.cpp 决定。',
      },
      {
        key: 'threads',
        label: 'CPU 线程数',
        kind: 'number',
        placeholder: '自动',
        hint: '只在模型有层留在 CPU 时才有影响。一般填物理核心数。',
        min: -1,
        max: 256,
      },
      {
        key: 'flash-attn',
        label: 'Flash Attention',
        kind: 'select',
        options: ['', 'auto', 'on', 'off'],
        hint: '省显存、加速长上下文。AMD 卡上个别驱动会异常，此时选 off。',
      },
      {
        key: 'batch-size',
        label: '评估批处理大小',
        kind: 'number',
        placeholder: '2048',
        hint: '提示词一次处理的逻辑批量。增大能提升吞吐，但更吃显存。',
        min: 1,
        max: 65536,
      },
      {
        key: 'ubatch-size',
        label: '物理批处理大小',
        kind: 'number',
        placeholder: '512',
        hint: '实际送进设备的批量。显存吃紧时调小（如 128）。',
        min: 1,
        max: 65536,
      },
    ],
  },
  {
    id: 'memory',
    title: '显存与缓存',
    desc: '用更省的精度存 KV 缓存，换取能开更长的上下文。',
    items: [
      {
        key: 'cache-type-k',
        label: 'K 缓存类型',
        kind: 'select',
        options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'],
        hint: 'Key 的存储精度。q8_0 通常几乎无损且省一半显存。',
      },
      {
        key: 'cache-type-v',
        label: 'V 缓存类型',
        kind: 'select',
        options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'],
        hint: 'Value 的存储精度。和 K 保持一致最稳。',
      },
      {
        key: 'load-mode',
        label: '模型加载方式',
        kind: 'select',
        options: ['', 'auto', 'mmap', 'mlock', 'mmap+mlock', 'none', 'dio'],
        hint: 'mlock 可防止模型被换出到磁盘（内存要够）；auto 让 llama.cpp 自己选。',
      },
      {
        key: 'parallel',
        label: '并行请求数',
        kind: 'number',
        placeholder: '自动',
        hint: '同时服务几个请求。多开会按倍数占用 KV 缓存显存。',
        min: 1,
        max: 64,
      },
    ],
  },
  {
    id: 'sampling',
    title: '采样',
    desc: '影响输出的「随机程度」。多数场景留空即可。',
    items: [
      {
        key: 'temp',
        label: '温度',
        kind: 'number',
        placeholder: '0.8',
        hint: '越低越确定（翻译、检索建议 0.1–0.3），越高越发散。',
        min: 0,
        max: 5,
      },
      {
        key: 'top-p',
        label: 'Top-P',
        kind: 'number',
        placeholder: '0.95',
        hint: '从概率最高的那部分里采样。1.0 = 关闭限制。',
        min: 0,
        max: 1,
      },
      {
        key: 'top-k',
        label: 'Top-K',
        kind: 'number',
        placeholder: '40',
        hint: '只从最可能的 K 个词里挑。0 = 关闭限制。',
        min: 0,
        max: 100000,
      },
      {
        key: 'repeat-penalty',
        label: '重复惩罚',
        kind: 'number',
        placeholder: '1.0',
        hint: '大于 1 可抑制复读。1.0 = 不惩罚，超过 1.3 容易让输出变得生硬。',
        min: 0,
        max: 5,
      },
      {
        key: 'seed',
        label: '随机种子',
        kind: 'number',
        placeholder: '-1',
        hint: '固定种子可复现输出。-1 = 每次都换随机种子。',
        min: -1,
        max: 2147483647,
      },
    ],
  },
])

/**
 * 高级模式额外暴露的参数。
 *
 * 这些都属于「懂的人才会改」，默认折叠。它们和「直填命令行」放在同一个页里，
 * 因为用户心智里它们是一类东西：**调参的深水区**。
 */
export const ADVANCED_PARAM_GROUPS = Object.freeze([
  {
    id: 'advanced-perf',
    title: '进阶性能',
    desc: '多卡拆分、上下文移位、缓存复用等。',
    items: [
      {
        key: 'split-mode',
        label: '多卡拆分方式',
        kind: 'select',
        options: ['', 'layer', 'row', 'none'],
        hint: '多张显卡时怎么切分模型。单卡无需设置。',
      },
      {
        key: 'main-gpu',
        label: '主显卡序号',
        kind: 'number',
        placeholder: '0',
        hint: '多卡时 KV 缓存放哪张卡。',
        min: 0,
        max: 63,
      },
      {
        key: 'n-cpu-moe',
        label: 'MoE 层放 CPU 的数量',
        kind: 'number',
        placeholder: '0',
        hint: 'MoE 模型可把部分专家层留在 CPU，省显存。',
        min: 0,
        max: 1024,
      },
      {
        key: 'no-context-shift',
        label: '关闭上下文移位',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '上下文满时不再丢弃最早的内容，而是直接停止生成。',
      },
      {
        key: 'cache-reuse',
        label: '缓存复用最小块',
        kind: 'number',
        placeholder: '0',
        hint: '相近前缀复用 KV 缓存，能显著加快多轮对话。',
        min: 0,
        max: 65536,
      },
      {
        key: 'keep',
        label: '保留起始 token 数',
        kind: 'number',
        placeholder: '0',
        hint: '上下文移位时强制保留开头 N 个 token（通常是系统提示）。',
        min: -1,
        max: 1048576,
      },
      {
        key: 'n-predict',
        label: '最大生成长度',
        kind: 'number',
        placeholder: '-1',
        hint: '-1 = 不限制，直到模型自然结束或达到上下文上限。',
        min: -1,
        max: 1048576,
      },
      {
        key: 'prio',
        label: '进程优先级',
        kind: 'select',
        options: ['', '-1', '0', '1', '2', '3'],
        hint: '取值范围 low（-1）到 realtime（3），一般无需修改。',
      },
    ],
  },
  {
    id: 'advanced-sampling',
    title: '进阶采样',
    desc: '更细的采样控制。',
    items: [
      {
        key: 'min-p',
        label: 'Min-P',
        kind: 'number',
        placeholder: '0.05',
        hint: '相对阈值采样，0 为关闭。与 top-p 二选一即可。',
        min: 0,
        max: 1,
      },
      {
        key: 'presence-penalty',
        label: '存在惩罚',
        kind: 'number',
        placeholder: '0.0',
        hint: '按「是否出现过」惩罚，鼓励引入新话题。',
        min: -5,
        max: 5,
      },
      {
        key: 'frequency-penalty',
        label: '频率惩罚',
        kind: 'number',
        placeholder: '0.0',
        hint: '按「出现次数」惩罚，抑制高频词重复。',
        min: -5,
        max: 5,
      },
      {
        key: 'typical-p',
        label: 'Typical-P',
        kind: 'number',
        placeholder: '1.0',
        hint: '局部典型性采样，1.0 为关闭。',
        min: 0,
        max: 1,
      },
      {
        key: 'reasoning-format',
        label: '思考内容处理',
        kind: 'select',
        options: ['', 'none', 'deepseek', 'deepseek-legacy'],
        hint: '是否把思考标签从输出里剥离到 reasoning_content。',
      },
      {
        key: 'jinja',
        label: '启用 Jinja 模板',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '用模型自带的对话模板。个别模型关掉反而更稳。',
      },
    ],
  },
])

/** 全部合法的预设键（含基础与高级），用于后端校验，防止用户塞进奇怪的东西 */
export const KNOWN_PRESET_KEYS = Object.freeze(
  [...BASIC_PARAM_GROUPS, ...ADVANCED_PARAM_GROUPS]
    .flatMap((g) => g.items.map((i) => i.key)),
)

const KNOWN = new Set(KNOWN_PRESET_KEYS)

/** 数值型参数的合法范围（第三轮 UI-07：前端 min/max 只是提示，后端必须真正校验/拒绝）。 */
const NUMERIC_PARAMS = new Map(
  [...BASIC_PARAM_GROUPS, ...ADVANCED_PARAM_GROUPS]
    .flatMap((g) => g.items)
    .filter((i) => i.kind === 'number')
    .map((i) => [i.key, i]),
)
const INTEGER_PRESET_KEYS = new Set([
  'ctx-size', 'threads', 'batch-size', 'ubatch-size', 'parallel', 'top-k', 'seed',
  'main-gpu', 'n-cpu-moe', 'cache-reuse', 'keep', 'n-predict',
])

/**
 * 把 `preset` 对象翻译成命令行 token 数组（`{temp:0.7}` → `['--temp','0.7']`）。
 *
 * 单进程路径（`supervisor._spawn`）用它：那条路只认命令行，
 * 不认 INI，也不认 preset —— 之前界面参数在单进程模式下**完全不生效**。
 *
 * @param {Record<string, unknown>} preset
 * @returns {string[]}
 */
export function presetToArgs(preset) {
  const out = []
  if (!preset || typeof preset !== 'object') return out
  for (const [k, v] of Object.entries(preset)) {
    if (v == null || v === '') continue
    const key = String(k).trim()
    if (!key) continue
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item == null || item === '') continue
        out.push('--' + key, String(item))
      }
    } else {
      out.push('--' + key, String(v))
    }
  }
  return out
}

/**
 * 校验并规范化用户提交的 preset。
 *
 * 只允许 `KNOWN_PRESET_KEYS` 里的键 —— 不能让人绕过界面向配置里塞
 * `--host 0.0.0.0` 这类会破坏安全模型的东西（就算 supervisor 已经拦了，
 * 也不该把这种值落进配置文件）。
 *
 * 空字符串 / null → 该键被**删除**（表示「不设置」，回到 llama.cpp 默认）。
 * 这一点很重要：`--flash-attn ""` 和「不写 --flash-attn」是两回事。
 *
 * @param {unknown} raw
 * @param {string[]} [extraKeys] 额外允许的键（如 Strata 专属；不会进入 llama.cpp 参数表）
 * @returns {{ preset: Record<string, string|number>, rejected: string[] }}
 */
export function normalizePreset(raw, extraKeys = []) {
  const preset = {}
  const rejected = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { preset, rejected }
  const allowed = Array.isArray(extraKeys) && extraKeys.length
    ? new Set([...KNOWN, ...extraKeys.map((k) => String(k || '').trim()).filter(Boolean)])
    : KNOWN
  for (const [k0, v] of Object.entries(raw)) {
    const k = String(k0).trim()
    if (!k) continue
    if (!allowed.has(k)) { rejected.push(k); continue }
    // 空值 = 不设置
    if (v == null || v === '') continue
    const s = String(v).trim()
    if (!s) continue
    /**
     * 值里不能有换行 —— INI 里 `key = value` 是一行，换行会把后面的内容
     * 挤成新的一行，破坏整个段。命令行路径同理。
     */
    if (/[\r\n]/.test(s)) { rejected.push(k); continue }
    const numeric = NUMERIC_PARAMS.get(k)
    if (numeric) {
      const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)
      const n = Number(s)
      const lo = numeric.min == null ? -Infinity : Number(numeric.min)
      const hi = numeric.max == null ? Infinity : Number(numeric.max)
      if (!decimal || !Number.isFinite(n) || n < lo || n > hi || (INTEGER_PRESET_KEYS.has(k) && !Number.isInteger(n))) {
        rejected.push(k)
        continue
      }
    }
    preset[k] = s
  }
  return { preset, rejected }
}
