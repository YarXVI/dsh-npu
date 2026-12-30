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

import fs from 'node:fs'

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
      {
        key: 'kv-unified',
        label: '统一 KV 缓存池',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '多并行槽位共享同一块 KV 缓存缓冲，显著节省长上下文显存。',
      },
      {
        key: 'swa-full',
        label: '全尺寸滑动窗口缓存',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: 'SWA 混合架构模型保留完整窗口缓存，提高多轮长对话复用命中率。',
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
        key: 'cpu-moe',
        label: '全部专家留 CPU (cpu-moe)',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '对应 --cpu-moe：把所有 MoE 专家权重放在 CPU/内存，节省显存。',
      },
      {
        key: 'threads-batch',
        label: '批处理线程数',
        kind: 'number',
        placeholder: '自动',
        hint: '提示词预填充阶段使用的 CPU 线程；留空跟随 CPU 线程数。',
        min: -1,
        max: 256,
      },
      {
        key: 'moe-cache-mib',
        label: 'MoE 专家 GPU 缓存（MiB）',
        kind: 'number',
        placeholder: '0',
        hint: '为留在 CPU 的 MoE 专家在显存开热缓存；0=关闭。实测部分模型上会明显拖慢 decode，改后请对比。',
        min: 0,
        max: 1048576,
      },
      {
        key: 'moe-cache-fit',
        label: 'MoE 缓存全自动适配 (moe-cache-fit)',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '对应 --moe-cache-fit：按空闲显存/内存和 CPU 核数自动选择专家分布、MoE 缓存与批处理参数；开启后将由引擎接管 n-cpu-moe。',
      },
      {
        key: 'moe-cache-host-mib',
        label: 'MoE 专家主机内存缓存（MiB）',
        kind: 'number',
        placeholder: '0',
        hint: '对应 --moe-cache-host-mib：显存缓存与磁盘之间的主机内存缓冲层（0=关闭）。',
        min: 0,
        max: 1048576,
      },
      {
        key: 'moe-cache-cpu-share',
        label: 'MoE 缓存未命中走 CPU 比例',
        kind: 'number',
        placeholder: '0.0',
        hint: '0=未命中时上传 GPU 计算，1=全部由 CPU 计算；仅 MoE 专家 GPU 缓存 >0 时生效。',
        min: 0,
        max: 1,
      },
      {
        key: 'no-mmproj-offload',
        label: '视觉模块留存 CPU（省显存）',
        kind: 'select',
        options: ['', 'true', 'false'],
        hint: '开启（true）后 mmproj 视觉投影层不卸载到 GPU，可节省显存。',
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
    id: 'advanced-context',
    title: '进阶上下文与 RoPE',
    desc: '上下文移位、检查点复用、生成上限及 RoPE / YaRN 长上下文扩展参数。',
    items: [
      {
        key: 'ctx-checkpoints',
        label: '上下文检查点数',
        kind: 'number',
        placeholder: '32',
        hint: '每个槽位保留的上下文检查点数量，用于长对话或上下文压缩后复用 KV。',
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
        key: 'rope-scaling',
        label: 'RoPE 上下文缩放',
        kind: 'select',
        options: ['', 'none', 'linear', 'yarn'],
        hint: '扩展超长上下文的缩放方式；常规使用留空（跟随 GGUF 默认）。',
      },
      {
        key: 'rope-freq-base',
        label: 'RoPE 基础频率',
        kind: 'number',
        placeholder: '0（模型默认）',
        hint: '覆盖模型默认的 RoPE base frequency；0 = 不覆盖。',
        min: 0,
        max: 100000000,
      },
      {
        key: 'rope-freq-scale',
        label: 'RoPE 频率缩放因子',
        kind: 'number',
        placeholder: '0（自动）',
        hint: '按比例缩放 RoPE 频率（如 0.5 约等于 2x 扩展）；0 = 自动。',
        min: 0,
        max: 100,
      },
      {
        key: 'yarn-ext-factor',
        label: 'YaRN 扩展因子',
        kind: 'number',
        placeholder: '-1',
        hint: 'YaRN 混合扩展因子；-1 = 自动，0 = 关闭。',
        min: -1,
        max: 100,
      },
      {
        key: 'yarn-attn-factor',
        label: 'YaRN 注意力缩放',
        kind: 'number',
        placeholder: '1.0',
        hint: 'YaRN 注意力温度缩放因子，默认 1.0。',
        min: 0,
        max: 100,
      },
    ],
  },
  {
    id: 'advanced-spec',
    title: '投机解码与查找表',
    desc: 'MTP 草稿长度、ngram 查找表落盘位置等（llama.cpp 高级项）。',
    items: [
      {
        key: 'spec-type',
        label: '投机解码类型',
        kind: 'select',
        options: ['', 'none', 'draft-simple', 'draft-mtp', 'draft-eagle3', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache'],
        hint: 'MTP 草稿模型用 draft-mtp；ngram 查找表类投机用 ngram-*。',
      },
      {
        key: 'spec-draft-n-max',
        label: 'MTP 草稿 token 数',
        kind: 'number',
        placeholder: '3',
        hint: '每次投机最多起草几个 token（llama.cpp 默认 3；Qwen4 MTP 实测 2 更快更稳）。',
        min: 0,
        max: 64,
      },
      {
        key: 'spec-draft-n-min',
        label: 'MTP 最少草稿 token 数',
        kind: 'number',
        placeholder: '0',
        hint: '每次投机至少起草几个 token；0=不设下限。',
        min: 0,
        max: 64,
      },
      {
        key: 'spec-draft-p-min',
        label: '草稿最低接受概率',
        kind: 'number',
        placeholder: '0.0',
        hint: 'greedy 草稿的最低概率阈值；0=不设限。',
        min: 0,
        max: 1,
      },
      {
        key: 'spec-draft-sampling',
        label: '草稿采样方式',
        kind: 'select',
        options: ['', 'greedy', 'probabilistic'],
        hint: 'greedy 取 argmax；probabilistic 按概率采样（温度较高时可试）。',
      },
      {
        key: 'n-gpu-layers-draft',
        label: 'MTP 草稿 GPU 卸载层数',
        kind: 'number',
        placeholder: '自动',
        hint: '对应 --n-gpu-layers-draft：MTP 草稿模型放多少层到显卡（0=纯 CPU 省显存）。',
        min: 0,
        max: 256,
      },
      {
        key: 'ctx-size-draft',
        label: 'MTP 草稿上下文长度',
        kind: 'number',
        placeholder: '0（跟随主模型）',
        hint: '对应 --ctx-size-draft：草稿模型的上下文窗口；0 表示跟随主模型。',
        min: 0,
        max: 1048576,
      },
      {
        key: 'cache-type-k-draft',
        label: 'MTP 草稿 K 缓存类型',
        kind: 'select',
        options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'],
        hint: '对应 --cache-type-k-draft：草稿模型 KV 缓存 Key 精度。',
      },
      {
        key: 'cache-type-v-draft',
        label: 'MTP 草稿 V 缓存类型',
        kind: 'select',
        options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'],
        hint: '对应 --cache-type-v-draft：草稿模型 KV 缓存 Value 精度。',
      },
      {
        key: 'lookup-cache-static',
        label: 'ngram 静态查找表（SSD 路径）',
        kind: 'text',
        placeholder: '例如 D:/dsh-npu/.cache/ngram.static.bin',
        hint: '对应 --lookup-cache-static：只读的预建 ngram 查找表文件，放 SSD，启动时载入。',
      },
      {
        key: 'lookup-cache-dynamic',
        label: 'ngram 动态查找表（SSD 路径）',
        kind: 'text',
        placeholder: '例如 D:/dsh-npu/.cache/ngram.dynamic.bin',
        hint: '对应 --lookup-cache-dynamic：运行时更新的 ngram 查找表，生成过程中写回该文件。',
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
const SELECT_PARAMS = new Map(
  [...BASIC_PARAM_GROUPS, ...ADVANCED_PARAM_GROUPS]
    .flatMap((g) => g.items)
    .filter((i) => i.kind === 'select' && Array.isArray(i.options))
    .map((i) => [i.key, new Set(i.options.filter((o) => o !== ''))]),
)
const INTEGER_PRESET_KEYS = new Set([
  'ctx-size', 'threads', 'threads-batch', 'batch-size', 'ubatch-size', 'parallel', 'top-k', 'seed',
  'main-gpu', 'n-cpu-moe', 'cache-reuse', 'keep', 'n-predict',
  'spec-draft-n-max', 'spec-draft-n-min', 'n-gpu-layers-draft', 'ctx-size-draft', 'moe-cache-mib', 'moe-cache-host-mib', 'ctx-checkpoints',
])

/** 仅在加载 MTP / 草稿模型时生效的参数键（关闭 MTP 时忽略，避免孤立草稿参数导致启动报错） */
export const MTP_DRAFT_ONLY_KEYS = Object.freeze([
  'spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling',
  'n-gpu-layers-draft', 'ctx-size-draft', 'cache-type-k-draft', 'cache-type-v-draft',
])

export const MTP_PRESET_KEYS = Object.freeze([
  'spec-type', ...MTP_DRAFT_ONLY_KEYS,
])

/** Strata 引擎专属预设键（不会混入 llama.cpp 的 KNOWN_PRESET_KEYS） */
export const STRATA_EXTRA_PRESET_SPECS = Object.freeze({
  thinking: { kind: 'select', options: new Set(['on', 'off']) },
  effort: { kind: 'select', options: new Set(['off', 'low', 'medium', 'high', 'xhigh']) },
  'kv-quant': { kind: 'select', options: new Set(['int8', 'k8v4', 'q4_0', 'fp8', 'fp16', 'bf16']) },
  'kv-mode': { kind: 'select', options: new Set(['grow', 'resident']) },
  'vram-reserve-mib': { kind: 'number', min: 128, max: 8192, integer: true },
  'ram-keep-gib': { kind: 'number', min: 0, max: 512, integer: false },
  'conversation-cache-mib': { kind: 'number', min: 0, max: 32768, integer: true },
  'prefill-batch': { kind: 'number', min: 256, max: 16384, integer: true },
  'ple-io': { kind: 'select', options: new Set(['direct', 'mmap', 'ram', 'anon']) },
  'prefill-cpu-share': { kind: 'select', options: new Set(['auto', '0', '0.25', '0.5']) },
  'adapt-overlap': { kind: 'select', options: new Set(['0', '1']) },
  'vram-budget-gib': { kind: 'number', min: 0, max: 256, integer: false },
  'ram-budget-gib': { kind: 'number', min: 0, max: 1024, integer: false },
  'expert-vram': { kind: 'number', min: 0, max: 1024, integer: true },
  'cpu-coexec': { kind: 'number', min: 1, max: 64, integer: true },
  ple: { kind: 'select', options: new Set(['q4', 'q8']) },
  'draft-tokens': { kind: 'number', min: 0, max: 8, integer: true },
  'draft-vocab': { kind: 'select-or-number', options: new Set(['cjk', 'en', 'cyrillic', 'fr', 'latin']), min: 0, max: 500000, integer: true },
})
export const STRATA_EXTRA_PRESET_KEYS = Object.freeze(Object.keys(STRATA_EXTRA_PRESET_SPECS))

/**
 * 根据槽位的 disableMtp / disableMmproj 过滤掉不应下发给引擎的 preset 项。
 * 保留配置中的用户参数不丢失，但关闭模块时不向 llama.cpp 传递会导致报错的孤立参数。
 */
export function filterPresetForSlot(preset, slot) {
  if (!preset || typeof preset !== 'object' || Array.isArray(preset)) return {}
  const mtpDisabled = !!(slot && slot.disableMtp === true && !slot.mtp)
  const mmprojDisabled = !!(slot && slot.disableMmproj === true && !slot.mmproj)
  const draftOnly = new Set(MTP_DRAFT_ONLY_KEYS)
  const out = {}
  for (const [k, v] of Object.entries(preset)) {
    if (v == null || v === '') continue
    if (mtpDisabled) {
      if (draftOnly.has(k)) continue
      if (k === 'spec-type' && /^draft-/i.test(String(v).trim())) continue
    }
    if (mmprojDisabled && k === 'no-mmproj-offload') continue
    out[k] = v
  }
  return out
}

/**
 * 把命令行 token 数组解析成「参数表里的键 → 值」（只认 KNOWN 里的键）。
 *
 * 用途：
 *   - 启动参数弹窗回显：槽位里历史/手填在 `extraArgs` 的关键参数，打开弹窗时
 *     要显示在对应控件上（而不是一片「无」）；
 *   - 计算生效参数：见 effectiveParamsOf()。
 *
 * 不认识的 flag 及其独立取值不参与解析（它们仍留在命令行文本框里），
 * 负数值（如 `-t -1`）按值处理，不当成选项。
 */
const CLI_SHORT_KEYS = Object.freeze({
  '-c': 'ctx-size',
  '-ngl': 'n-gpu-layers',
  '-ngld': 'n-gpu-layers-draft',
  '-cd': 'ctx-size-draft',
  '-t': 'threads',
  '-tb': 'threads-batch',
  '-b': 'batch-size',
  '-ub': 'ubatch-size',
  '-np': 'parallel',
  '-sm': 'split-mode',
  '-amb': 'n-cpu-moe',
  '-ncmoe': 'n-cpu-moe',
  '-ctk': 'cache-type-k',
  '-ctv': 'cache-type-v',
  '-ctkd': 'cache-type-k-draft',
  '-ctvd': 'cache-type-v-draft',
  '-fa': 'flash-attn',
  '-lcs': 'lookup-cache-static',
  '-lcd': 'lookup-cache-dynamic',
})
const looksLikeValue = (t) => t !== undefined && !(String(t).startsWith('-') && !/^-\d/.test(String(t)))

export function parseCliParams(args) {
  const out = {}
  const list = Array.isArray(args) ? args.map((x) => String(x)) : []
  for (let i = 0; i < list.length; i += 1) {
    const tok = list[i]
    let key = ''
    let val = null
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const name = eq > 0 ? tok.slice(2, eq) : tok.slice(2)
      if (eq > 0) {
        key = name
        val = tok.slice(eq + 1)
      } else if (KNOWN.has(name)) {
        if (name === 'moe-cache-fit' || name === 'cpu-moe') {
          if (looksLikeValue(list[i + 1]) && /^(?:true|false|1|0)$/i.test(String(list[i + 1]))) { key = name; val = String(list[i + 1]); i += 1 }
          else { key = name; val = 'true' }
        } else if (looksLikeValue(list[i + 1])) { key = name; val = String(list[i + 1]); i += 1 }
        else if (name === 'no-context-shift' || name === 'jinja' || name === 'no-mmproj-offload' || name === 'kv-unified' || name === 'swa-full') { key = name; val = 'true' }
      } else if (name === 'no-jinja') {
        key = 'jinja'
        val = 'false'
      } else if (name === 'mmproj-offload') {
        key = 'no-mmproj-offload'
        val = 'false'
      } else if (name === 'no-kv-unified') {
        key = 'kv-unified'
        val = 'false'
      } else if (name === 'no-swa-full') {
        key = 'swa-full'
        val = 'false'
      } else {
        // 不认识的选项：它带的独立取值一并跳过，避免把值误当成选项
        if (looksLikeValue(list[i + 1]) && !String(list[i + 1]).startsWith('--')) i += 1
        continue
      }
    } else if (CLI_SHORT_KEYS[tok]) {
      key = CLI_SHORT_KEYS[tok]
      if (looksLikeValue(list[i + 1])) { val = String(list[i + 1]); i += 1 } else { key = '' }
    } else if (tok.startsWith('-') && tok.indexOf('=') > 1 && CLI_SHORT_KEYS[tok.slice(0, tok.indexOf('='))]) {
      const eq = tok.indexOf('=')
      key = CLI_SHORT_KEYS[tok.slice(0, eq)]
      val = tok.slice(eq + 1)
    }
    if (key && KNOWN.has(key) && val !== null && val !== '') out[key] = val
  }
  return out
}

/**
 * 槽位「当前生效」的 llama.cpp 参数（供面板启动参数弹窗回显）。
 *
 * 优先级与真实生成链路一致（低 → 高）：
 *   globalArgs（启动参数模板 + KV 默认值） < slot.args 模板 < 结构字段（contextWindow）
 *   < slot.preset < slot.extraArgs
 *
 * 只返回参数表里认识的键；读不到就返回空对象，不猜测、不报错。
 */
export function effectiveParamsOf(slot, globalArgs = []) {
  const out = {}
  Object.assign(out, parseCliParams(globalArgs))
  if (slot && Array.isArray(slot.args)) Object.assign(out, parseCliParams(slot.args))
  if (slot && Number(slot.contextWindow) > 0) out['ctx-size'] = String(slot.contextWindow)
  if (slot && slot.preset && typeof slot.preset === 'object' && !Array.isArray(slot.preset)) {
    for (const [k, v] of Object.entries(slot.preset)) {
      if (!KNOWN.has(k) || v == null || v === '') continue
      out[k] = String(v)
    }
  }
  if (slot && Array.isArray(slot.extraArgs)) Object.assign(out, parseCliParams(slot.extraArgs))
  return out
}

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
    if (key === 'jinja') {
      if (v === 'true' || v === true) out.push('--jinja')
      else if (v === 'false' || v === false) out.push('--no-jinja')
      continue
    }
    if (key === 'no-context-shift') {
      if (v === 'true' || v === true) out.push('--no-context-shift')
      else if (v === 'false' || v === false) out.push('--context-shift')
      continue
    }
    if (key === 'no-mmproj-offload') {
      if (v === 'true' || v === true) out.push('--no-mmproj-offload')
      else if (v === 'false' || v === false) out.push('--mmproj-offload')
      continue
    }
    if (key === 'kv-unified') {
      if (v === 'true' || v === true) out.push('--kv-unified')
      else if (v === 'false' || v === false) out.push('--no-kv-unified')
      continue
    }
    if (key === 'swa-full') {
      if (v === 'true' || v === true) out.push('--swa-full')
      else if (v === 'false' || v === false) out.push('--no-swa-full')
      continue
    }
    if (key === 'cpu-moe') {
      if (v === 'true' || v === true) out.push('--cpu-moe')
      continue
    }
    if (key === 'moe-cache-fit') {
      if (v === 'true' || v === true) out.push('--moe-cache-fit')
      continue
    }
    if (key === 'mmap') {
      if (v === 'true' || v === true) out.push('--mmap')
      else if (v === 'false' || v === false) out.push('--no-mmap')
      continue
    }
    if (key === 'load-mode') {
      const lm = String(v).trim().toLowerCase()
      if (lm === 'mmap') out.push('--mmap')
      else if (lm === 'mlock') out.push('--mlock')
      else if (lm === 'mmap+mlock') out.push('--mmap', '--mlock')
      else if (lm === 'none') out.push('--no-mmap')
      else if (lm === 'dio') out.push('--direct-io')
      // 'auto' or empty: omit (llama-server default)
      continue
    }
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

const LOOKUP_CACHE_KEYS = new Set(['lookup-cache-static', 'lookup-cache-dynamic'])

/** 判断路径是否已存在且为目录（lookup-cache-* 必须指向 .bin 文件而非目录） */
function isExistingDirectory(p) {
  const s = String(p || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isDirectory() } catch { return false }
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
export function normalizePreset(raw, extraKeys = [], opts = {}) {
  const preset = {}
  const rejected = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { preset, rejected }
  const maxCtxOverride = Number(opts && opts.maxCtx) > 0 ? Number(opts.maxCtx) : null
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
    const extraSpec = STRATA_EXTRA_PRESET_SPECS[k]
    const numeric = NUMERIC_PARAMS.get(k) || (extraSpec && extraSpec.kind === 'number' ? extraSpec : null)
    if (numeric) {
      const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)
      const n = Number(s)
      const lo = numeric.min == null ? -Infinity : Number(numeric.min)
      const hi = (k === 'ctx-size' && maxCtxOverride != null)
        ? Math.min(numeric.max == null ? Infinity : Number(numeric.max), maxCtxOverride)
        : (numeric.max == null ? Infinity : Number(numeric.max))
      const needInt = INTEGER_PRESET_KEYS.has(k) || (extraSpec && extraSpec.integer === true)
      if (!decimal || !Number.isFinite(n) || n < lo || n > hi || (needInt && !Number.isInteger(n))) {
        rejected.push(k)
        continue
      }
    }
    const allowedSelect = SELECT_PARAMS.get(k) || (extraSpec && extraSpec.kind === 'select' ? extraSpec.options : null)
    if (allowedSelect && !allowedSelect.has(s)) {
      rejected.push(k)
      continue
    }
    if (extraSpec && extraSpec.kind === 'select-or-number') {
      const okOpt = extraSpec.options && extraSpec.options.has(s)
      const isNum = /^\d+$/.test(s) && Number(s) >= Number(extraSpec.min ?? 0) && Number(s) <= Number(extraSpec.max ?? Infinity)
      if (!okOpt && !isNum) {
        rejected.push(k)
        continue
      }
    }
    if (k === 'n-gpu-layers') {
      const okNgl = /^(?:all|auto)$/i.test(s) || (/^\d+$/.test(s) && Number(s) <= 2048)
      if (!okNgl) { rejected.push(k); continue }
    }
    if (LOOKUP_CACHE_KEYS.has(k) && isExistingDirectory(s)) { rejected.push(k); continue }
    preset[k] = s
  }
  return { preset, rejected }
}
