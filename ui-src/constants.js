    const PANEL_ID = 'dsh-npu-panel'
    const ROUTE = '/plugins/dsh-npu/panel'
    const STYLE_ID = 'dsh-npu-panel-style'
    const VERSION = '0.1.0'
    const TABS = [
      { id: 'start', label: '概览', sub: '服务状态与模型' },
      { id: 'studio', label: '工坊', sub: '视频图文工作流与资源调度' },
      { id: 'models', label: '模型', sub: '已配置模型、模型库与运行时' },
      { id: 'settings', label: '设置', sub: '服务接入、调度与运行环境' },
      { id: 'diag', label: '诊断', sub: '自检与运行日志' },
    ]
    const MODES = [
      { id: 'flm', label: 'NPU · FastFlowLM', short: 'FLM', device: 'NPU', desc: '在 AMD NPU 上用 FastFlowLM 运行 FLM 模型，功耗最低。' },
      { id: 'llamacpp-vulkan', label: 'GPU · Vulkan', short: 'Vulkan', device: 'GPU', desc: '用 Vulkan 后端加载 GGUF 模型，AMD / Intel / NVIDIA 通吃。' },
      { id: 'llamacpp-rocm', label: 'GPU · ROCm', short: 'ROCm', device: 'AMD GPU', desc: '用 ROCm 后端加载 GGUF 模型；需要兼容的 AMD 显卡与运行时。' },
      { id: 'llamacpp-cuda', label: 'GPU · CUDA', short: 'CUDA', device: 'NVIDIA GPU', desc: '用 CUDA 后端加载 GGUF 模型；需要 NVIDIA 显卡与 CUDA 运行时。' },
      /**
       * 1.9.78：第六框架。
       *
       * 与 llama.cpp 并列，不是替代：它只跑自己支持的稀疏 MoE 模型族
       * （Qwen4 / Qwen3.8-Flash-Next / Qwen3.6 / Inkling / Hy4），
       * 别的 GGUF 仍在 llama.cpp 上跑。它自带引擎下载与显卡适配，
       * 所以这一行下面没有「安装运行时」按钮，只有状态与版本。
       */
      { id: 'strata-cuda', label: 'GPU · Strata CUDA', short: 'Strata CUDA', device: 'NVIDIA GPU', desc: 'Strata 引擎的 CUDA 后端：为 Qwen4 / Qwen3.8-Flash-Next 等稀疏 MoE 准备，面向 NVIDIA 显卡。' },
      { id: 'strata-hip', label: 'GPU · Strata HIP', short: 'Strata HIP', device: 'AMD GPU', desc: 'Strata 引擎的 HIP 后端：为 Qwen4 / Qwen3.8-Flash-Next 等稀疏 MoE 准备，面向 AMD 显卡。' },
      { id: 'strata-sycl', label: 'GPU · Strata SYCL', short: 'Strata SYCL', device: 'Intel GPU', desc: 'Strata 引擎的 SYCL 后端（实验性）：面向 Intel Arc 显卡。' },
      { id: 'amd-hybrid', label: 'AMD 混合 · ONNX Runtime GenAI', short: 'OGA', device: 'NPU + iGPU', desc: 'AMD OGA 正式路径：同一个 hybrid ONNX 模型包由 NPU 预填充、iGPU 解码。' },
    ]
    /**
     * 1.9.52：模型参数表（前端唯一事实源）。
     *
     * 与后端 `lib/slot-params.mjs` 的 BASIC_PARAM_GROUPS / ADVANCED_PARAM_GROUPS
     * **逐项对应**（key 必须一致，否则保存上去会被白名单拒绝）。
     * 之所以在前端也留一份，是因为界面不能等一次网络往返才渲染表单；
     * 而真正落盘的合法性由后端再校验一次 —— 前端这份只负责好看和好填。
     *
     * 用户原话：「不是所有人都能记得 llama.cpp 的指令写法，还是得有个简单直观的
     * 界面，指令框作为高级模式呈现，想要易用就得类似于 LM Studio 那样图形化操作」。
     *
     * 所以分组原则是**按人关心的事**分（性能 / 显存 / 采样），不是按 llama.cpp
     * 的参数表顺序分。每组只有 4–6 项，默认全在「基础」里。
     */
    const PARAM_GROUPS = [
      {
        id: 'perf', title: '性能', desc: '影响速度和显存占用。不确定就留空，用默认值。',
        items: [
          /**
           * 1.9.54：三个「有明确物理上限」的参数改成**滑块**（用户要求）。
           *
           * 用户原话：「GPU 卸载 CPU 线程以及最大上下文可以参考 LM Studio 那样做滑块，
           * 不然用些用户也不知道究竟能设置多大多小，给你直接填 999999 那你不炸了吗」。
           *
           * 滑块的 range 不能拍脑袋定，必须来自真实数据：
           *   ctx-size     → max = 模型自报的 contextLength（GGUF 头里读出来的）
           *   n-gpu-layers → max = 模型自报的 blockCount
           *   threads      → max = CPU 物理核心数
           *
           * 所以这三项标了 `slider: 'model.contextLength'` / `'model.blockCount'` / `'cpu.physical'`，
           * 由 `sliderRangeOf()` 在运行时解析成具体数字。数据缺失时**退回手填输入框**
           * 而不是编一个范围——宁可让用户手填，也不给他错误的标尺。
           */
          {
            key: 'ctx-size', label: '上下文长度', kind: 'slider',
            slider: 'model.contextLength', step: 1024, fallback: 8192, min: 128, max: 1048576,
            hint: '一次能记住多少 token，越大越吃显存。上限是模型自己声明的训练上下文。',
          },
          {
            key: 'n-gpu-layers', label: 'GPU 卸载层数', kind: 'slider',
            slider: 'model.blockCount', step: 1, fallback: 'all', min: 0, max: 256,
            /** 允许「全部」这个特殊值：滑块拉到最右 = all */
            allowAll: true,
            hint: '放多少层到显卡。拉到最右 = 全部放 GPU（最快）。',
          },
          {
            key: 'threads', label: 'CPU 线程数', kind: 'slider',
            slider: 'cpu.physical', step: 1, fallback: '', min: -1, max: 256,
            hint: '只影响留在 CPU 上的层。一般用物理核心数，开满超线程反而更慢。',
          },
          { key: 'flash-attn', label: 'Flash Attention', kind: 'select', options: ['', 'auto', 'on', 'off'], hint: '省显存、加速长上下文。个别 AMD 驱动会异常，此时选 off。' },
          { key: 'batch-size', label: '评估批处理大小', kind: 'number', placeholder: '2048', min: 1, max: 65536, hint: '提示词一次处理的逻辑批量。调大提升吞吐，更吃显存。' },
          { key: 'ubatch-size', label: '物理批处理大小', kind: 'number', placeholder: '512', min: 1, max: 65536, hint: '实际送进设备的批量。显存吃紧时调小（如 128）。' },
        ],
      },
      {
        id: 'memory', title: '显存与上下文缓存', desc: '用更省的精度与统一缓冲池存 KV 缓存，换取能开更长的上下文。',
        items: [
          { key: 'cache-type-k', label: 'K 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: 'Key 的存储精度。q8_0 通常几乎无损且省一半显存。' },
          { key: 'cache-type-v', label: 'V 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: 'Value 的存储精度，和 K 保持一致最稳。' },
          { key: 'load-mode', label: '模型加载方式', kind: 'select', options: ['', 'auto', 'mmap', 'mlock', 'mmap+mlock', 'none', 'dio'], hint: 'mlock 防止模型被换出到磁盘（内存要够）。' },
          { key: 'parallel', label: '并行请求数', kind: 'number', placeholder: '自动', min: 1, max: 64, hint: '同时服务几个请求，多开会按倍数占用 KV 缓存。' },
          { key: 'kv-unified', label: '统一 KV 缓存池', kind: 'select', options: ['', 'true', 'false'], hint: '多并行槽位共享同一块 KV 缓存缓冲，显著节省长上下文显存。' },
          { key: 'swa-full', label: '全尺寸滑动窗口缓存', kind: 'select', options: ['', 'true', 'false'], hint: 'SWA 混合架构模型保留完整窗口缓存，提高多轮长对话复用命中率。' },
        ],
      },
      {
        id: 'sampling', title: '采样', desc: '影响输出的随机程度。多数场景留空即可。',
        items: [
          { key: 'temp', label: '温度', kind: 'number', placeholder: '0.8', min: 0, max: 5, hint: '越低越确定（翻译/检索建议 0.1–0.3），越高越发散。' },
          { key: 'top-p', label: 'Top-P', kind: 'number', placeholder: '0.95', min: 0, max: 1, hint: '从概率最高的那部分里采样，1.0 = 关闭限制。' },
          { key: 'top-k', label: 'Top-K', kind: 'number', placeholder: '40', min: 0, max: 100000, hint: '只从最可能的 K 个词里挑，0 = 关闭限制。' },
          { key: 'repeat-penalty', label: '重复惩罚', kind: 'number', placeholder: '1.0', min: 0, max: 5, hint: '大于 1 抑制复读，超过 1.3 容易生硬。' },
          { key: 'seed', label: '随机种子', kind: 'number', placeholder: '-1', min: -1, max: 2147483647, hint: '固定种子可复现输出，-1 = 每次随机。' },
        ],
      },
    ]
    /** 高级模式：不常用但确实有人要的参数 + 直填命令行 */
    const ADV_PARAM_GROUPS = [
      {
        id: 'adv-perf', title: '进阶性能', desc: '多卡拆分、上下文移位、缓存复用。',
        items: [
          { key: 'split-mode', label: '多卡拆分方式', kind: 'select', options: ['', 'layer', 'row', 'none'], hint: '多张显卡时怎么切分模型。单卡无需设置。' },
          { key: 'main-gpu', label: '主显卡序号', kind: 'number', placeholder: '0', min: 0, max: 63, hint: '多卡时 KV 缓存放哪张卡。' },
          { key: 'n-cpu-moe', label: 'MoE 层放 CPU 数量', kind: 'number', placeholder: '0', min: 0, max: 1024, hint: 'MoE 模型可把部分专家层留在 CPU，省显存。' },
          { key: 'cpu-moe', label: '全部专家留 CPU (cpu-moe)', kind: 'select', options: ['', 'true', 'false'], hint: '把所有 MoE 专家权重放在 CPU/内存，节省显存。' },
          { key: 'threads-batch', label: '批处理线程数', kind: 'number', placeholder: '自动', min: -1, max: 256, hint: '提示词预填充阶段使用的 CPU 线程；留空跟随 CPU 线程数。' },
          { key: 'moe-cache-mib', label: 'MoE 专家 GPU 缓存（MiB）', kind: 'number', placeholder: '0', min: 0, max: 1048576, hint: '为留在 CPU 的 MoE 专家在显存开热缓存；0=关闭。实测部分模型上会明显拖慢 decode，改后请对比。' },
          { key: 'moe-cache-fit', label: 'MoE 缓存全自动适配 (moe-cache-fit)', kind: 'select', options: ['', 'true', 'false'], hint: '对应 --moe-cache-fit：按空闲显存/内存和 CPU 核数自动选择专家分布、MoE 缓存与批处理参数；开启后将由引擎接管 n-cpu-moe。' },
          { key: 'moe-cache-host-mib', label: 'MoE 专家主机内存缓存（MiB）', kind: 'number', placeholder: '0', min: 0, max: 1048576, hint: '对应 --moe-cache-host-mib：显存缓存与磁盘之间的主机内存缓冲层（0=关闭）。' },
          { key: 'moe-cache-cpu-share', label: 'MoE 缓存未命中走 CPU 比例', kind: 'number', placeholder: '0.0', min: 0, max: 1, hint: '0=未命中时上传 GPU 计算，1=全部由 CPU 计算；仅 MoE 专家 GPU 缓存 >0 时生效。' },
          { key: 'no-mmproj-offload', label: '视觉模块留存 CPU（省显存）', kind: 'select', options: ['', 'true', 'false'], hint: '开启（true）后 mmproj 视觉投影层不卸载到 GPU，可节省显存。' },
          { key: 'prio', label: '进程优先级', kind: 'select', options: ['', '-1', '0', '1', '2', '3'], hint: 'low(-1) 到 realtime(3)，一般不动。' },
        ],
      },
      {
        id: 'adv-context', title: '进阶上下文与 RoPE', desc: '上下文移位、检查点复用、生成上限及 RoPE / YaRN 长上下文扩展参数。',
        items: [
          { key: 'ctx-checkpoints', label: '上下文检查点数', kind: 'number', placeholder: '32', min: 0, max: 1024, hint: '每个槽位保留的上下文检查点数量，用于长对话或压缩后复用 KV。' },
          { key: 'no-context-shift', label: '关闭上下文移位', kind: 'select', options: ['', 'true', 'false'], hint: '上下文满时不再丢弃最早内容，而是停止生成。' },
          { key: 'cache-reuse', label: '缓存复用最小块', kind: 'number', placeholder: '0', min: 0, max: 65536, hint: '相近前缀复用 KV 缓存，加快多轮对话。' },
          { key: 'keep', label: '保留起始 token 数', kind: 'number', placeholder: '0', min: -1, max: 1048576, hint: '上下文移位时强制保留开头 N 个 token。' },
          { key: 'n-predict', label: '最大生成长度', kind: 'number', placeholder: '-1', min: -1, max: 1048576, hint: '-1 = 不限制。' },
          { key: 'rope-scaling', label: 'RoPE 上下文缩放', kind: 'select', options: ['', 'none', 'linear', 'yarn'], hint: '扩展超长上下文的缩放方式；常规使用留空（跟随 GGUF 默认）。' },
          { key: 'rope-freq-base', label: 'RoPE 基础频率', kind: 'number', placeholder: '0（模型默认）', min: 0, max: 100000000, hint: '覆盖模型默认的 RoPE base frequency；0 = 不覆盖。' },
          { key: 'rope-freq-scale', label: 'RoPE 频率缩放因子', kind: 'number', placeholder: '0（自动）', min: 0, max: 100, hint: '按比例缩放 RoPE 频率（如 0.5 约等于 2x 扩展）；0 = 自动。' },
          { key: 'yarn-ext-factor', label: 'YaRN 扩展因子', kind: 'number', placeholder: '-1', min: -1, max: 100, hint: 'YaRN 混合扩展因子；-1 = 自动，0 = 关闭。' },
          { key: 'yarn-attn-factor', label: 'YaRN 注意力缩放', kind: 'number', placeholder: '1.0', min: 0, max: 100, hint: 'YaRN 注意力温度缩放因子，默认 1.0。' },
        ],
      },
      {
        id: 'adv-spec', title: '投机解码与查找表', desc: 'MTP 草稿长度、ngram 查找表落盘位置等（llama.cpp 高级项）。',
        items: [
          { key: 'spec-type', label: '投机解码类型', kind: 'select', options: ['', 'none', 'draft-simple', 'draft-mtp', 'draft-eagle3', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache'], hint: 'MTP 草稿模型用 draft-mtp；ngram 查找表类别用 ngram-*。' },
          { key: 'spec-draft-n-max', label: 'MTP 草稿 token 数', kind: 'number', placeholder: '3', min: 0, max: 64, hint: '每次投机最多起草几个 token（默认 3；Qwen4 MTP 实测 2 更快更稳）。' },
          { key: 'spec-draft-n-min', label: 'MTP 最少草稿 token 数', kind: 'number', placeholder: '0', min: 0, max: 64, hint: '每次投机至少起草几个 token；0=不设下限。' },
          { key: 'spec-draft-p-min', label: '草稿最低接受概率', kind: 'number', placeholder: '0.0', min: 0, max: 1, hint: 'greedy 草稿的最低概率阈值；0=不设限。' },
          { key: 'spec-draft-sampling', label: '草稿采样方式', kind: 'select', options: ['', 'greedy', 'probabilistic'], hint: 'greedy 取 argmax；probabilistic 按概率采样（温度较高时可试）。' },
          { key: 'n-gpu-layers-draft', label: 'MTP 草稿 GPU 卸载层数', kind: 'number', placeholder: '自动', min: 0, max: 256, hint: 'MTP 草稿模型放多少层到显卡；0 = 纯 CPU 省显存。' },
          { key: 'ctx-size-draft', label: 'MTP 草稿上下文长度', kind: 'number', placeholder: '0（跟随主模型）', min: 0, max: 1048576, hint: '草稿模型的上下文窗口；0 = 跟随主模型。' },
          { key: 'cache-type-k-draft', label: 'MTP 草稿 K 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: '草稿模型 KV 缓存 Key 精度。' },
          { key: 'cache-type-v-draft', label: 'MTP 草稿 V 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: '草稿模型 KV 缓存 Value 精度。' },
          { key: 'lookup-cache-static', label: 'ngram 静态查找表（SSD 路径）', kind: 'text', placeholder: '例如 D:/dsh-npu/.cache/ngram.static.bin', hint: '对应 --lookup-cache-static：只读预建表，放 SSD，启动时载入。' },
          { key: 'lookup-cache-dynamic', label: 'ngram 动态查找表（SSD 路径）', kind: 'text', placeholder: '例如 D:/dsh-npu/.cache/ngram.dynamic.bin', hint: '对应 --lookup-cache-dynamic：运行时更新的表，写回该 SSD 文件。' },
        ],
      },
      {
        id: 'adv-sampling', title: '进阶采样', desc: '更细的采样控制。',
        items: [
          { key: 'min-p', label: 'Min-P', kind: 'number', placeholder: '0.05', min: 0, max: 1, hint: '相对阈值采样，0 为关闭。' },
          { key: 'presence-penalty', label: '存在惩罚', kind: 'number', placeholder: '0.0', min: -5, max: 5, hint: '按是否出现过惩罚，鼓励新话题。' },
          { key: 'frequency-penalty', label: '频率惩罚', kind: 'number', placeholder: '0.0', min: -5, max: 5, hint: '按出现次数惩罚，抑制高频重复。' },
          { key: 'typical-p', label: 'Typical-P', kind: 'number', placeholder: '1.0', min: 0, max: 1, hint: '局部典型性采样，1.0 为关闭。' },
          { key: 'reasoning-format', label: '思考内容处理', kind: 'select', options: ['', 'none', 'deepseek', 'deepseek-legacy'], hint: '是否把思考标签剥离到 reasoning_content。' },
          { key: 'jinja', label: '启用 Jinja 模板', kind: 'select', options: ['', 'true', 'false'], hint: '用模型自带对话模板，个别模型关掉更稳。' },
        ],
      },
    ]
    /**
     * 1.9.125：Strata 模型参数表（只列 strata launch 真正支持的键）。
     * 其他 Strata launch 选项放「高级 → 命令行」直填；非 Strata 框架仍用上面的
     * llama.cpp 参数表，互不混用。
     */
    const STRATA_PARAM_GROUPS = [
      {
        id: 'strata-common', title: '上下文与思考',
        desc: '传给 strata launch 的核心参数；已自动按当前模型家族隐藏不适用/冲突项。',
        items: [
          {
            key: 'ctx-size', label: '上下文长度', kind: 'slider', memTag: '吃显存/内存',
            slider: 'model.contextLength', step: 1024, fallback: 8192, min: 128, max: 1048576,
            hint: '传给 strata launch --context；越大越吃显存（resident 模式下同步吃内存）。',
          },
          { key: 'parallel', label: '并行请求数', kind: 'number', excludeFamilies: ['hy4'], memTag: '倍增 KV', placeholder: '自动', hint: '传给 strata launch --parallel（1–64）；Hy4-Flash 仅支持单并发。', min: 1, max: 64 },
          { key: 'effort', label: '思考强度', kind: 'select', families: ['qwen4'], options: ['', 'off', 'low', 'high', 'xhigh'], hint: 'Qwen4 专属（--effort）：off=关闭思考直接回答，high=默认，xhigh=极致深度思考。' },
          { key: 'thinking', label: '思考模式', kind: 'select', families: ['ling', 'qwen4'], options: ['', 'on', 'off'], hint: 'Ling-3.2-Air 开关（Qwen4 下等价于 effort=high/off；若已设思考强度请优先用 effort）。' },
        ],
      },
      {
        id: 'strata-memory', title: '显存、KV 与内存控制',
        desc: '明确区分真正限内存/限显存的参数，并按模型家族自动隐藏冲突项。',
        items: [
          { key: 'kv-quant', label: 'KV 缓存精度', kind: 'select', memTag: '影响显存', options: ['', 'int8', 'k8v4', 'q4_0', 'fp8', 'fp16', 'bf16'], hint: 'Strata serve --kv：k8v4 / q4_0 可显著降低长上下文显存占用。' },
          { key: 'kv-mode', label: 'KV 内存模式', kind: 'select', families: ['qwen4'], memTag: 'resident 吃内存', options: ['', 'grow', 'resident'], hint: '仅 Qwen4：grow=按需增长省显存；resident=--kv-resident 20480 把全量 KV 锁进系统内存（256K 约占 10–20 GB RAM）。' },
          { key: 'ram-keep-gib', label: '为系统保留内存（GiB）', kind: 'number', families: ['qwen4'], memTag: '限制总内存', placeholder: '0（不保留）', min: 0, max: 512, hint: 'Qwen4 真正生效的内存上限（--ram-keep-gib）：例如 64G 内存填 32 ≈ 限制引擎只用 ~32G，防止 34G 专家池吃满全部内存。' },
          { key: 'vram-reserve-mib', label: '显存安全预留（MiB）', kind: 'number', excludeFamilies: ['ling'], memTag: '预留显存', placeholder: '700', min: 128, max: 8192, hint: '传给 --vram-reserve-mib：Strata 默认用专家缓存填满除预留外全部显存；无显示卡可压至 320，想留 4G 显存请填 4096。' },
          { key: 'conversation-cache-mib', label: '对话停泊缓存上限（MiB）', kind: 'number', families: ['qwen4'], memTag: '最高占 8G 内存', placeholder: '自动（最高 8192）', min: 0, max: 32768, hint: '仅 Qwen4（--conversation-cache-mib）：多轮会话停泊内存上限，默认最高额外占用 8 GiB RAM；填 0 可关闭省内存。' },
          { key: 'ple-io', label: 'PLE 表读取模式', kind: 'select', families: ['qwen4'], memTag: 'ram/anon 占 11.5G', options: ['', 'direct', 'mmap', 'ram', 'anon'], hint: '仅 Qwen4（--ple-io）：direct=直读 SSD（0 内存占用，推荐）；ram/anon 会把整张 ~11.5 GB PLE 表加载进系统内存！' },
          { key: 'ple', label: 'PLE 表精度', kind: 'select', families: ['qwen4'], memTag: 'q8 占 21.8G', options: ['', 'q4', 'q8'], hint: '仅 Qwen4（--ple）：q4≈11.5 GB，q8≈21.8 GB；留空按磁盘实际下载文件自动识别。' },
          { key: 'prefill-batch', label: 'Prefill 批大小', kind: 'number', families: ['qwen4'], placeholder: '4096', min: 256, max: 16384, hint: '仅 Qwen4（--prefill）：调大提升长文预填充吞吐，也会略增临时显存。' },
          { key: 'prefill-cpu-share', label: 'Prefill CPU 分担比例', kind: 'select', families: ['qwen4'], options: ['', 'auto', '0', '0.25', '0.5'], hint: '仅 Qwen4（STRATA_PREFILL_CPU_SHARE）：内存紧张时填 0 避免 CPU 预填充争抢内存。' },
          { key: 'adapt-overlap', label: '自适应重叠传输', kind: 'select', families: ['qwen4'], options: ['', '1', '0'], hint: '仅 Qwen4（STRATA_ADAPT_OVERLAP）：1=开启计算与专家加载重叠，通常可提速。' },
          { key: 'vram-budget-gib', label: '显存预算（GiB · Ling/Nemo 专属）', kind: 'number', families: ['ling', 'nemochonk'], memTag: '仅 Ling/Nemo', placeholder: '自动', min: 0, max: 256, hint: '传给 --vram-budget-gib（对 Qwen4 无效）；留空由引擎按空闲显存自动规划。' },
          { key: 'ram-budget-gib', label: '内存预算（GiB · Ling 专属）', kind: 'number', families: ['ling'], memTag: '仅 Ling', placeholder: '自动', min: 0, max: 1024, hint: '传给 --ram-budget-gib（仅 Ling-3.2-Air 生效；Qwen4 请改用「为系统保留内存」）。' },
          { key: 'cpu-coexec', label: 'CPU 协同线程数（Ling 专属）', kind: 'number', families: ['ling'], memTag: '仅 Ling', placeholder: '关闭（默认）', min: 1, max: 64, hint: '传给 --cpu-coexec（1–64 线程，仅 Ling-3.2-Air 生效）。' },
          { key: 'expert-vram', label: '常驻显存专家预算（GiB · Hy4 专属）', kind: 'number', families: ['hy4'], memTag: '仅 Hy4', placeholder: '自动', min: 0, max: 1024, hint: '传给 --expert-vram（仅 Hy4-Flash 生效）。' },
        ],
      },
    ]
    const STRATA_MTP_PARAM_ITEMS = [
      { key: 'draft-tokens', label: 'MTP 投机草稿 token 数', kind: 'number', families: ['qwen4', 'hy4'], placeholder: '自动（如 2–3）', min: 0, max: 8, hint: '传给 --draft-tokens / --spec；0=关闭投机，Qwen4 实测 2–3 较稳。' },
      { key: 'draft-vocab', label: 'MTP 草稿词表范围', kind: 'select', options: ['', 'cjk', 'en', 'cyrillic', 'fr', 'latin'], hint: '传给 --draft-vocab：cjk=中日韩，en=英文/代码；留空按系统语言自动选择。' },
    ]
    const FLM_PARAM_GROUPS = [
      {
        id: 'flm-context', title: 'NPU 上下文设置',
        desc: '传给 FastFlowLM（--ctx-len）；其它参数可在「高级命令行」填写。',
        items: [
          {
            key: 'ctx-size', label: '上下文长度', kind: 'slider',
            slider: 'model.contextLength', step: 1024, fallback: 8192, min: 128, max: 131072,
            hint: '对应 FastFlowLM --ctx-len；过大可能导致 NPU 内存不足。',
          },
        ],
      },
    ]
    const OGA_PARAM_GROUPS = [
      {
        id: 'oga-context', title: 'AMD OGA 混合引擎上下文',
        desc: '最大上下文自动跟随 genai_config.json 中的模型上限。',
        items: [
          {
            key: 'ctx-size', label: '上下文长度', kind: 'slider',
            slider: 'model.contextLength', step: 1024, fallback: 8192, min: 128, max: 131072,
            hint: '受限于混合模型包声明的 context_length / hybrid_opt_max_seq_length。',
          },
        ],
      },
    ]
    const MTP_PARAM_KEYS = ['spec-type', 'spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling', 'n-gpu-layers-draft', 'ctx-size-draft', 'cache-type-k-draft', 'cache-type-v-draft']
    const MTP_PARAM_ITEMS = (ADV_PARAM_GROUPS.find((g) => g.id === 'adv-spec')?.items || []).filter((i) => MTP_PARAM_KEYS.includes(i.key))
    const MMPROJ_OFFLOAD_ITEM = (ADV_PARAM_GROUPS.find((g) => g.id === 'adv-perf')?.items || []).find((i) => i.key === 'no-mmproj-offload') || null
    /** 第三轮 UI-07：前端保存前按同一份参数表校验数值；越界不提交，给出明确错误（后端仍会再校验）。 */
    const NUMERIC_PARAM_LIMITS = (() => {
      const map = new Map()
      const items = [...PARAM_GROUPS, ...ADV_PARAM_GROUPS, ...STRATA_PARAM_GROUPS, { items: STRATA_MTP_PARAM_ITEMS }, ...FLM_PARAM_GROUPS, ...OGA_PARAM_GROUPS]
        .flatMap((g) => g.items || [])
      for (const i of items) {
        if ((i.kind !== 'number' && i.kind !== 'slider') || (i.min == null && i.max == null)) continue
        const prev = map.get(i.key)
        if (!prev) {
          map.set(i.key, { min: i.min, max: i.max })
        } else {
          map.set(i.key, {
            min: prev.min != null && i.min != null ? Math.min(prev.min, i.min) : (prev.min ?? i.min),
            max: prev.max != null && i.max != null ? Math.max(prev.max, i.max) : (prev.max ?? i.max),
          })
        }
      }
      const nglLim = map.get('n-gpu-layers')
      if (nglLim && nglLim.max != null && nglLim.max < 2048) nglLim.max = 2048
      return map
    })()
    /**
     * 1.9.127：空闲 CD（冷却）时间 —— 对外按分钟（允许 0–10080 的整数），配置内部仍存 idleSec 秒。
     * 用户要求：不写死 180 秒，改为调用表里可点击设置，单位分钟。
     */
    const IDLE_CD_MAX_MINUTES = 10080
    const idleMinutesOf = (idleSec) => {
      const sec = Number(idleSec)
      if (!Number.isFinite(sec) || sec <= 0) return 0
      return Math.round((sec / 60) * 100) / 100
    }
    const idleChipLabelOf = (idleSec) => {
      const min = idleMinutesOf(idleSec)
      return '空闲CD ' + min + '分'
    }
    /**
     * 1.9.122：`strata` 自动模式已从推理框架删除；这里保留 `strata` 仅用于设置页的
     * Strata Terminal 只读路径行（运行时的安装/选择由三个变体与合并卡片负责）。
     */
    const RUNTIME_IDS = ['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'strata']
    /** 1.9.120：安装器按家族展示，首次安装弹窗选择具体后端变体 */
    const LLAMA_VARIANTS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']
    const STRATA_VARIANTS = ['strata-cuda', 'strata-hip', 'strata-sycl']
    const STRATA_VARIANT_LABELS = { 'strata-cuda': 'CUDA', 'strata-hip': 'HIP', 'strata-sycl': 'SYCL' }
    /**
     * 配置里的 `runtimePaths` 只认这四个（strata 的路径是 `strataExe`，不在这张表里）。
     * 分成两个常量是为了：卡片显示要含 strata，而保存设置不能凭空多写一个 strata 键。
     */
    const RUNTIME_PATH_IDS = ['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']
    /** 1.9.0：依赖 NPU 的两个框架。没有 NPU 时这两项默认隐藏（用户要求：别让人装一个跑不起来的东西）。 */
    const NPU_FRAMEWORKS = ['flm', 'amd-hybrid']
    /** 1.9.0：无 NPU 时草稿要收敛到的 GPU 模式（本机一定有 GPU，用户明确要求优先 Vulkan） */
    const NPU_FALLBACK_MODE = 'llamacpp-vulkan'
    /** 1.8.0：可绑定设备的 llama.cpp 后端（FLM/OGA 不走这个） */
    /** 1.9.79：strata 也要能绑定到具体显卡（它用 --gpu <物理序号>） */
    const DEVICE_BINDING_BACKENDS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'strata']
    // 后端 requireConfirm 的六条破坏性路由：面板必须都有入口，且两段确认 + confirm:true
    const CONFIRM_ROUTES = ['runtime/remove', 'flm/migrate', 'model/delete', 'mods/tidy', 'slot/evict', 'slots/evict', 'startup-args/reset', 'updates/check', 'oga/setup/start', 'strata/install', 'strata/install-variant', 'strata/remove', 'tts/remove', 'oga/remove', 'hub/remove', 'sd/remove', 'workflow/delete', 'workflow/prune', 'boot/enable', 'boot/disable']
    const TOKEN_PLACEHOLDER = /^(?:[•*·xX\-\s]{4,}|已设置.*|留空.*|未设置.*)$/
    const SLOW_LOAD_MS = 12000
    const OVERLAY_MS = 20000

    /* ------------------------------------------------------------ CSS ---- */
    /* 前段：DSH 原生组件工具层（构建时内联；不含面板私有变量）。 */