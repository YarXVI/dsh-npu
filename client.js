/**
 * dsh-npu 浏览器侧面板（燧心 · Hearthcore 4.0）· 0.1.0
 *
 * 单文件 React 脚本（宿主 __ModuleLoader__ 注入 react），无构建期依赖。
 * 设计约束（本轮硬要求）：
 *   - 颜色/字号/圆角一律来自宿主 --dsw-* token；不定义面板私有 CSS 变量、不写 !important、
 *     不写 body[data-ds-dark-theme] 选择器（深浅色由 token 自己切）。
 *   - 不横向滚动（760 / 1024 / 1400），长路径 overflow-wrap:anywhere，不裁切文案。
 *   - 页签 tablist 键盘可达（←/→/Home/End），aria-selected 唯一；错误 role=alert、进度 role=status。
 *
 * 后端契约（1.5.0 实测，真实夹具 _npu-optimize-20261103/live-fixtures/state.json）：
 *   GET  state            → { config, runtime, status, health, models(扁平数组), backends{chosen,devices,list}, inference{selected,options,oga}, updates, startupArgs, csrfToken, rev, configDrift }
 *   POST backend {id, model?, load}  → 切换/加载（load:true 时等模型 ready 才返回，慢）
 *   POST runtime/stop {}             → 只停止推理进程（runtimeEnabled 按需启动策略保持不变）
 *   GET  health / POST health/refresh → 自检项（fix 只允许 health/refresh 触发，其余走「查看」）
 *   GET  diagnostics / logs?tail=100
 *   POST config {patch} / model/select / model/download / runtime/download / model/delete
 *   POST slot/evict / flm/migrate / runtime/remove / startup-args/reset / updates/check  ← 需 confirm:true
 *
 * 1.9.0 两处面板改动：
 *   1. NPU 门控（hasNpu）：没有 NPU 时默认隐藏 flm / amd-hybrid 两个框架，可手动「仍然显示」
 *      （内存态，不写配置）。判定降级顺序见 hasNpu() 注释。后端字段：
 *      state.backends.hardware = { gpus: [], npus: [], available: bool } | null
 *   2. 安装即最新版：POST runtime/download {id} 直接装官方 Release 最新版，失败回退。
 *      返回 { id, exe, version, source: 'latest'|'pinned'|'existing', fallbackReason?,
 *             notes?, latest?: {version, page} | null, downloaded?, already? }
 *      文案必须区分 latest / pinned(内置回退) / existing(沿用本机已有)，见 installNotice()。
 *
 * 启动状态机（沿用 v1.4.0 经验，适配 1.5.0 契约）：
 *   - 写操作 pending 期间按钮禁用，轮询请求被 abort 且 g.pending 守卫；
 *   - 成功返回即把响应里的 runtime 合并进本地 state 并 gen+=1 立刻点亮；
 *   - 轮询在发请求前记录 gen，响应回来 gen 变了就丢弃（防止 3s 旧快照把运行态冲回去）；
 *   - 刚点亮的槽位有 20s 覆盖层，期间即便某次 state 未带 ready 也显示运行中；
 *   - >12s 未完成给「首次加载约 60–90 秒，请勿重复点击」的慢加载文案。
 *
 * 面板源码位于 ui-src/*，通过 `npm run build:client` 打包生成单文件 client.js（由宿主按 client 入口直接加载）。
 * 样式层是内联的 DSH 原生组件工具层（design/dsh-native-toolkit.css 的冻结副本）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-npu',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useRef, useEffect } = React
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
    const TOOLKIT_CSS = String.raw``
    const PANEL_CSS = String.raw`/* ═══════════════════════════════════════════════════════════════════════
   燧心 · Hearthcore 4.0 — PRTS / 终末地工业化视觉主题系统
   铁律：100% 派生自宿主 --dsw-* token · 零裸色 · 零 !important · 深浅色原生跟随
   ═══════════════════════════════════════════════════════════════════════ */

.nui-page{
  --hc-surface:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));
  --hc-surface-soft:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 68%,transparent);
  --hc-elevated:var(--dsw-alias-bg-layer-3);
  --hc-inset:var(--dsw-alias-bg-layer-1);
  --hc-line:var(--dsw-alias-border-l2);
  --hc-line-strong:var(--dsw-alias-border-l3);
  --hc-ink:var(--dsw-alias-label-primary);
  --hc-ink-2:var(--dsw-alias-label-secondary);
  --hc-ink-3:var(--dsw-alias-label-tertiary);
  --hc-accent:var(--dsw-alias-state-business-primary);
  --hc-hazard:var(--dsw-alias-state-warn-primary);
  --hc-ok:var(--dsw-alias-state-success-primary);
  --hc-warn:var(--dsw-alias-state-warn-primary);
  --hc-err:var(--dsw-alias-state-error-primary);
  --hc-done:var(--dsw-alias-state-done-primary);
  --hc-inv:var(--dsw-alias-label-primary-inverted);
  --hc-radius-sm:2px;
  --hc-radius-md:2px;
  --hc-radius-lg:0px;
  --hc-ease:cubic-bezier(.22,1,.36,1);

  color:var(--hc-ink);
  font-family:var(--dsw-font-family,system-ui,-apple-system,sans-serif);
  font-size:13.5px;
  line-height:1.5;
  padding:16px 22px 64px;
  box-sizing:border-box;
  min-height:100%;
  width:100%;
  overflow-x:hidden;
  background-image:
    radial-gradient(color-mix(in srgb,var(--hc-ink) 7%,transparent) 1px,transparent 1px),
    linear-gradient(180deg,color-mix(in srgb,var(--hc-hazard) 5%,transparent) 0%,transparent 220px);
  background-size:20px 20px,100% 220px;
  background-position:0 0,0 0;
}

.nui-page *,.nui-page *::before,.nui-page *::after{box-sizing:border-box}
.nui-mono{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-variant-numeric:tabular-nums}

/* ── 动画关键帧 ── */
@keyframes hc-aurora{0%{background-position:0 0}100%{background-position:48px 0}}
@keyframes hc-ambient{0%,100%{opacity:.45;transform:scale(1)}50%{opacity:.85;transform:scale(1.06)}}
@keyframes hc-orbit{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
@keyframes hc-spin{to{transform:rotate(360deg)}}
@keyframes hc-ping{0%{transform:scale(.8);opacity:.9}75%,100%{transform:scale(2.1);opacity:0}}
@keyframes hc-breathe{0%,100%{opacity:1}50%{opacity:.48}}
@keyframes hc-beam{0%{transform:translateX(-22px);opacity:0}18%{opacity:1}82%{opacity:1}100%{transform:translateX(calc(100% + 22px));opacity:0}}
@keyframes hc-beacon{0%{transform:scale(.6);opacity:.9}75%,100%{transform:scale(2.2);opacity:0}}
@keyframes hc-view-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
@keyframes hc-card-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@keyframes hc-shine{0%{transform:translateX(-140%)}100%{transform:translateX(230%)}}
@keyframes hc-slide{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}
@keyframes hc-shimmer{from{transform:translateX(-120%)}to{transform:translateX(320%)}}
@keyframes hc-toast-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
@keyframes hc-dock-in{from{opacity:0;transform:translate(-50%,14px)}to{opacity:1;transform:translate(-50%,0)}}
@keyframes hc-modal-in{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
@keyframes hc-mask-in{from{opacity:0}to{opacity:1}}
@keyframes hc-eq{0%,100%{transform:scaleY(.35)}50%{transform:scaleY(1)}}

/* ── 主容器与 PRTS 顶部遥测条 ── */
.hc-shell{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:14px;min-width:0}

.hc-sys-strip{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:4px 2px 7px;
  border-bottom:1px solid color-mix(in srgb,var(--hc-line-strong) 72%,transparent);
  font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--hc-ink-3);
}
.hc-sys-strip-l{display:inline-flex;align-items:center;gap:9px;min-width:0;flex-wrap:wrap}
.hc-sys-tag{
  display:inline-flex;align-items:center;
  padding:1px 7px;border-radius:2px;font-weight:700;
  color:var(--hc-hazard);
  background:color-mix(in srgb,var(--hc-hazard) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--hc-hazard) 42%,transparent);
}
.hc-sys-hazard{
  display:inline-block;width:44px;height:8px;flex:none;
  background:repeating-linear-gradient(-45deg,var(--hc-hazard) 0 4px,transparent 4px 8px);
  opacity:.78;
}
.hc-sys-meta{color:var(--hc-ink-3);font-weight:600}
.hc-sys-strip-r{display:inline-flex;align-items:center;gap:8px}
.hc-sys-state{
  display:inline-flex;align-items:center;gap:6px;
  font-weight:700;color:var(--hc-ink-2);
  padding:1px 7px;border-radius:2px;
  border:1px solid var(--hc-line);
  background:var(--hc-inset);
}
.hc-sys-state::before{
  content:"";width:5px;height:5px;border-radius:1px;background:var(--hc-ink-3);
}
.hc-sys-state.is-live{
  color:var(--hc-ok);
  border-color:color-mix(in srgb,var(--hc-ok) 45%,transparent);
  background:color-mix(in srgb,var(--hc-ok) 10%,transparent);
}
.hc-sys-state.is-live::before{background:var(--hc-ok);animation:hc-breathe 1.6s ease-in-out infinite}
.hc-sys-state.is-err{
  color:var(--hc-err);
  border-color:color-mix(in srgb,var(--hc-err) 45%,transparent);
  background:color-mix(in srgb,var(--hc-err) 10%,transparent);
}
.hc-sys-state.is-err::before{background:var(--hc-err);animation:hc-breathe 1.1s ease-in-out infinite}

/* ── 顶部战术指挥栏 ── */
.hc-topbar{
  position:relative;overflow:hidden;
  display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;
  padding:12px 18px;
  background:linear-gradient(135deg,color-mix(in srgb,var(--hc-elevated) 36%,var(--hc-surface)) 0%,var(--hc-surface) 100%);
  border:1px solid var(--hc-line-strong);
  border-left:4px solid var(--hc-hazard);
  clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));
}
.hc-brand{display:flex;align-items:center;gap:12px;min-width:0}
.hc-brand-badge{
  width:40px;height:40px;flex:none;border-radius:0;
  display:grid;place-items:center;
  color:var(--hc-accent);
  background:linear-gradient(140deg,color-mix(in srgb,var(--hc-accent) 18%,var(--hc-inset)),color-mix(in srgb,var(--hc-hazard) 10%,var(--hc-surface)));
  border:1px solid color-mix(in srgb,var(--hc-accent) 44%,var(--hc-line-strong));
  clip-path:polygon(0 0,calc(100% - 9px) 0,100% 9px,100% 100%,9px 100%,0 calc(100% - 9px));
  transition:border-color .2s ease,color .2s ease,background-color .2s ease;
}
.hc-brand-badge.is-live{
  color:var(--hc-ok);
  border-color:color-mix(in srgb,var(--hc-ok) 60%,transparent);
  background:linear-gradient(140deg,color-mix(in srgb,var(--hc-ok) 22%,var(--hc-inset)),color-mix(in srgb,var(--hc-accent) 10%,var(--hc-surface)));
}
.hc-brand:hover .hc-brand-badge{border-color:var(--hc-hazard)}
.hc-brand-meta{display:flex;flex-direction:column;gap:2px;min-width:0}
.hc-brand-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hc-brand-title{margin:0;font-size:18px;font-weight:760;letter-spacing:.01em;line-height:1.2}
.hc-ver-chip{
  font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);
  font-size:10.5px;font-weight:700;padding:1px 7px;border-radius:2px;
  font-variant-numeric:tabular-nums;letter-spacing:.04em;
  color:var(--hc-hazard);
  background:color-mix(in srgb,var(--hc-hazard) 14%,transparent);
  border:1px solid color-mix(in srgb,var(--hc-hazard) 44%,transparent);
}
.hc-brand-sub{font-size:11px;color:var(--hc-ink-3);letter-spacing:.04em}

.hc-topbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hc-addr-chip{
  display:inline-flex;align-items:center;gap:7px;
  padding:4px 5px 4px 10px;border-radius:2px;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);
  font-size:11.5px;color:var(--hc-ink-2);
  transition:border-color .2s ease;
}
.hc-addr-chip:hover{border-color:color-mix(in srgb,var(--hc-hazard) 55%,var(--hc-line-strong))}
.hc-addr-chip code{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-ink);font-size:11.5px}

/* ── 编号分段工业导航栏 ── */
.hc-nav-bar{display:flex;align-items:stretch;justify-content:space-between;gap:12px;flex-wrap:wrap}
.hc-tabs{
  display:flex;width:100%;align-items:stretch;gap:0;flex-wrap:wrap;
  padding:0;border-radius:0;
  border:1px solid var(--hc-line-strong);
  background:var(--hc-surface);
}
.hc-tab{
  display:inline-flex;align-items:center;justify-content:center;gap:8px;
  padding:10px 16px;border-radius:0;border:0;
  border-right:1px solid var(--hc-line);
  background:transparent;color:var(--hc-ink-2);
  font-size:12.5px;font-weight:580;letter-spacing:.02em;cursor:pointer;
  transition:color .16s ease,background-color .16s ease,box-shadow .16s ease;
}
.hc-tab:last-child{border-right:0}
.hc-tab:hover{color:var(--hc-ink);background:color-mix(in srgb,var(--hc-elevated) 55%,transparent)}
.hc-tab:active{background:var(--hc-elevated)}
.hc-tab-num{
  font-size:10px;font-weight:700;padding:1px 5px;border-radius:2px;line-height:1.35;
  border:1px solid var(--hc-line-strong);
  color:var(--hc-ink-3);
  background:var(--hc-inset);
  transition:background-color .16s ease,color .16s ease,border-color .16s ease;
}
.hc-tab[aria-selected="true"]{
  color:var(--hc-ink);font-weight:700;
  background:var(--hc-elevated);
  box-shadow:inset 0 -3px 0 var(--hc-hazard);
}
.hc-tab[aria-selected="true"] .hc-tab-num{
  background:var(--hc-hazard);color:var(--hc-inv);border-color:var(--hc-hazard);
}
.hc-tab[aria-selected="true"] .hc-tab-ico{color:var(--hc-hazard)}
.hc-tab-ico{display:inline-flex;opacity:.85;transition:color .16s ease}
.hc-tab-badge{
  font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);
  font-size:10px;font-weight:700;padding:1px 5px;border-radius:2px;
  font-variant-numeric:tabular-nums;
  background:color-mix(in srgb,var(--hc-accent) 16%,transparent);
  color:var(--hc-accent);
  border:1px solid color-mix(in srgb,var(--hc-accent) 36%,transparent);
}
.hc-tab-badge[data-warn="1"]{
  background:color-mix(in srgb,var(--hc-warn) 18%,transparent);
  color:var(--hc-warn);
  border-color:color-mix(in srgb,var(--hc-warn) 42%,transparent);
}

/* ── 通用视图过渡 ── */
.hc-view{animation:hc-view-in .2s var(--hc-ease) both;display:flex;flex-direction:column;gap:18px;min-width:0}
.hc-view[hidden]{display:none}

/* ── 工业按钮体系 ── */
.hc-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  padding:8px 14px;border-radius:var(--hc-radius-sm);
  border:1px solid var(--hc-line-strong);
  background:var(--hc-inset);color:var(--hc-ink);
  font-size:12.5px;font-weight:600;line-height:1.2;letter-spacing:.02em;
  cursor:pointer;white-space:nowrap;position:relative;overflow:hidden;
  transition:transform .12s var(--hc-ease),background-color .16s ease,border-color .16s ease,color .16s ease,opacity .16s ease;
}
.hc-btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--hc-hazard) 60%,var(--hc-line-strong));background:var(--hc-elevated)}
.hc-btn:active:not(:disabled){transform:translateY(1px)}
.hc-btn:disabled{opacity:.46;cursor:not-allowed}
.hc-btn.is-sm{padding:5px 10px;font-size:11.5px;border-radius:2px;gap:5px}
.hc-btn.is-icon{padding:6px;border-radius:2px}
.hc-btn.is-primary{
  background:var(--hc-accent);color:var(--hc-inv);border-color:transparent;font-weight:700;
  border-radius:0;
  clip-path:polygon(0 0,calc(100% - 8px) 0,100% 8px,100% 100%,0 100%);
}
.hc-btn.is-primary::after{
  content:"";position:absolute;inset:0;width:45%;pointer-events:none;
  background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--hc-inv) 28%,transparent),transparent);
  transform:translateX(-140%);
}
.hc-btn.is-primary:hover:not(:disabled){background:color-mix(in srgb,var(--hc-accent) 88%,var(--hc-inv));color:var(--hc-inv);border-color:transparent}
.hc-btn.is-primary:hover:not(:disabled)::after{animation:hc-shine .7s ease forwards}
.hc-btn.is-ghost{background:transparent;border-color:transparent;color:var(--hc-ink-2)}
.hc-btn.is-ghost:hover:not(:disabled){background:color-mix(in srgb,var(--hc-elevated) 70%,transparent);color:var(--hc-ink);border-color:var(--hc-line)}
.hc-btn.is-danger{
  color:var(--hc-err);
  border-color:color-mix(in srgb,var(--hc-err) 42%,transparent);
  background:repeating-linear-gradient(-45deg,color-mix(in srgb,var(--hc-err) 10%,transparent) 0 6px,color-mix(in srgb,var(--hc-err) 5%,transparent) 6px 12px);
}
.hc-btn.is-danger:hover:not(:disabled){background:color-mix(in srgb,var(--hc-err) 20%,transparent);border-color:color-mix(in srgb,var(--hc-err) 68%,transparent)}
.hc-btn.is-ok{color:var(--hc-ok);border-color:color-mix(in srgb,var(--hc-ok) 44%,transparent);background:color-mix(in srgb,var(--hc-ok) 12%,transparent)}
.hc-btn.is-ok:hover:not(:disabled){background:color-mix(in srgb,var(--hc-ok) 22%,transparent);border-color:color-mix(in srgb,var(--hc-ok) 64%,transparent);color:var(--hc-ok)}
.hc-spin{
  width:13px;height:13px;border-radius:50%;flex:none;
  border:2px solid color-mix(in srgb,currentColor 28%,transparent);
  border-top-color:currentColor;
  animation:hc-spin .75s linear infinite;
}

/* ── 锐角徽章 / 方块 LED 指示灯 / 阶段条 ── */
.hc-pill{
  display:inline-flex;align-items:center;gap:6px;
  padding:2px 8px;border-radius:2px;font-size:11px;font-weight:650;line-height:1.45;
  letter-spacing:.02em;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);color:var(--hc-ink-2);
  white-space:nowrap;
}
.hc-pill.is-ok{color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 12%,transparent);border-color:color-mix(in srgb,var(--hc-ok) 40%,transparent)}
.hc-pill.is-warn{color:var(--hc-warn);background:color-mix(in srgb,var(--hc-warn) 12%,transparent);border-color:color-mix(in srgb,var(--hc-warn) 40%,transparent)}
.hc-pill.is-err,.hc-pill.is-fail{color:var(--hc-err);background:color-mix(in srgb,var(--hc-err) 12%,transparent);border-color:color-mix(in srgb,var(--hc-err) 40%,transparent)}
.hc-pill.is-info,.hc-pill.is-live{color:var(--hc-accent);background:color-mix(in srgb,var(--hc-accent) 12%,transparent);border-color:color-mix(in srgb,var(--hc-accent) 40%,transparent)}
.hc-pill.is-done{color:var(--hc-done);background:color-mix(in srgb,var(--hc-done) 12%,transparent);border-color:color-mix(in srgb,var(--hc-done) 40%,transparent)}

.hc-dot{
  width:7px;height:7px;border-radius:1px;flex:none;position:relative;
  background:var(--hc-ink-3);color:var(--hc-ink-3);
}
.hc-dot.is-ok{background:var(--hc-ok);color:var(--hc-ok)}
.hc-dot.is-warn{background:var(--hc-warn);color:var(--hc-warn)}
.hc-dot.is-err,.hc-dot.is-fail{background:var(--hc-err);color:var(--hc-err)}
.hc-dot.is-info{background:var(--hc-accent);color:var(--hc-accent)}
.hc-dot.is-live::after{
  content:"";position:absolute;inset:-3px;border-radius:1px;
  border:1.5px solid currentColor;
  animation:hc-ping 1.8s ease-out infinite;
}

.hc-stage-rail{display:inline-flex;align-items:center;gap:4px}
.hc-stage-seg{width:20px;height:5px;border-radius:1px;background:color-mix(in srgb,var(--hc-ink-3) 28%,transparent);transition:background-color .25s ease,width .25s ease}
.hc-stage-seg.is-done{background:var(--hc-ok)}
.hc-stage-seg.is-active{width:28px;background:var(--hc-hazard);animation:hc-breathe 1.5s ease-in-out infinite}

/* ── 提示横幅 ── */
.hc-banner{
  display:flex;align-items:flex-start;gap:11px;padding:11px 14px;border-radius:2px;
  border:1px solid var(--hc-line-strong);border-left:3px solid var(--hc-accent);
  background:var(--hc-surface);
  font-size:12.5px;
}
.hc-banner.is-err{border-color:color-mix(in srgb,var(--hc-err) 38%,transparent);border-left-color:var(--hc-err);background:color-mix(in srgb,var(--hc-err) 8%,var(--hc-surface))}
.hc-banner.is-warn{border-color:color-mix(in srgb,var(--hc-warn) 38%,transparent);border-left-color:var(--hc-warn);background:color-mix(in srgb,var(--hc-warn) 8%,var(--hc-surface))}
.hc-banner.is-ok{border-color:color-mix(in srgb,var(--hc-ok) 38%,transparent);border-left-color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 8%,var(--hc-surface))}
.hc-banner-icon{margin-top:2px;flex:none}
.hc-banner.is-err .hc-banner-icon{color:var(--hc-err)}
.hc-banner.is-warn .hc-banner-icon{color:var(--hc-warn)}
.hc-banner.is-ok .hc-banner-icon{color:var(--hc-ok)}
.hc-banner.is-info .hc-banner-icon{color:var(--hc-accent)}
.hc-banner-body{flex:1;min-width:0}
.hc-banner-title{font-weight:700;color:var(--hc-ink)}
.hc-banner-text{color:var(--hc-ink-2);margin-top:2px;overflow-wrap:anywhere}
.hc-banner-actions{display:flex;gap:6px;flex:none;flex-wrap:wrap}

/* ── 战术拨片开关 ── */
.hc-switch{position:relative;display:inline-flex;align-items:center;cursor:pointer;flex:none}
.hc-switch input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
.hc-switch-track{
  width:38px;height:20px;border-radius:2px;padding:2px;
  background:color-mix(in srgb,var(--hc-ink-3) 26%,var(--hc-inset));
  border:1px solid var(--hc-line-strong);
  transition:background-color .2s ease,border-color .2s ease;
  display:flex;align-items:center;
}
.hc-switch-thumb{
  width:14px;height:14px;border-radius:1px;
  background:var(--dsw-alias-switch-thumb,var(--hc-inv));
  border:1px solid color-mix(in srgb,var(--hc-ink) 18%,transparent);
  transition:transform .2s var(--hc-ease);
}
.hc-switch.is-on .hc-switch-track{background:var(--hc-hazard);border-color:var(--hc-hazard)}
.hc-switch.is-on .hc-switch-thumb{transform:translateX(18px)}
.hc-switch.is-disabled{opacity:.5;cursor:not-allowed}

/* ── 概览首屏双栏工业指挥舱 ── */
.hc-hero-grid{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(270px,1fr);gap:14px;align-items:stretch}

.hc-launchpad{
  position:relative;overflow:hidden;border-radius:0;
  padding:20px 22px;display:flex;flex-direction:column;justify-content:space-between;gap:14px;
  border:1px solid var(--hc-line-strong);
  background:linear-gradient(160deg,color-mix(in srgb,var(--hc-hazard) 5%,var(--hc-surface)) 0%,var(--hc-surface) 44%,color-mix(in srgb,var(--hc-elevated) 48%,var(--hc-surface)) 100%);
  clip-path:polygon(0 0,calc(100% - 16px) 0,100% 16px,100% 100%,16px 100%,0 calc(100% - 16px));
  transition:border-color .24s var(--hc-ease);
}
.hc-launchpad.is-live{border-color:color-mix(in srgb,var(--hc-ok) 48%,var(--hc-line-strong))}
.hc-launchpad.is-paused{border-color:color-mix(in srgb,var(--hc-warn) 52%,var(--hc-line-strong))}
.hc-aurora{
  position:absolute;left:0;right:0;top:0;height:4px;z-index:2;
  background:repeating-linear-gradient(-45deg,var(--hc-hazard) 0 8px,color-mix(in srgb,var(--hc-hazard) 18%,transparent) 8px 16px);
  background-size:48px 100%;
}
.hc-launchpad.is-live .hc-aurora{
  background:repeating-linear-gradient(-45deg,var(--hc-ok) 0 8px,color-mix(in srgb,var(--hc-ok) 22%,transparent) 8px 16px);
  background-size:48px 100%;
  animation:hc-aurora 2.8s linear infinite;
}
.hc-activity{
  position:absolute;left:0;right:0;top:0;height:4px;z-index:3;overflow:hidden;
  background:var(--hc-inset);pointer-events:none;
}
.hc-activity>i{
  display:block;width:34%;height:100%;border-radius:0;
  background:linear-gradient(90deg,transparent,var(--hc-hazard),var(--hc-accent),transparent);
  animation:hc-slide 1.2s cubic-bezier(.45,0,.55,1) infinite;
}
.hc-ambient{
  position:absolute;right:-64px;top:-74px;width:280px;height:280px;border-radius:50%;pointer-events:none;
  background:radial-gradient(closest-side,color-mix(in srgb,var(--hc-hazard) 10%,transparent),transparent 100%);
  opacity:.6;
}
.hc-launchpad.is-live .hc-ambient{
  background:radial-gradient(closest-side,color-mix(in srgb,var(--hc-ok) 15%,transparent),color-mix(in srgb,var(--hc-accent) 7%,transparent) 58%,transparent 100%);
  animation:hc-ambient 4.8s ease-in-out infinite;
}
.hc-deck-head{
  position:relative;z-index:1;
  display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;
}
.hc-deck-head-left{display:flex;flex-direction:column;gap:7px;min-width:0;flex:1 1 320px}
.hc-launch-top{position:relative;z-index:1;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.hc-launch-main{position:relative;z-index:1;display:flex;flex-direction:column;gap:4px}
.hc-launch-title{margin:0;font-size:21px;font-weight:760;letter-spacing:-.015em;line-height:1.2}
.hc-launch-desc{margin:0;font-size:12.5px;color:var(--hc-ink-2);max-width:640px}
.hc-launch-actions{position:relative;z-index:1;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hc-deck-actions{align-self:center;justify-content:flex-end}
.hc-launch-actions .hc-btn.is-primary{padding:8px 16px;font-size:12.5px}

/* 融合指挥舱内嵌管线与实时遥测 Bento */
.hc-deck-console{
  position:relative;z-index:1;
  display:flex;flex-direction:column;gap:12px;
  padding-top:14px;
  border-top:1px solid color-mix(in srgb,var(--hc-line-strong) 72%,transparent);
}
.hc-deck-flow-bar{
  padding:11px 13px 12px;border-radius:2px;
  border:1px solid var(--hc-line);
  background:var(--hc-inset);
}
.hc-deck-flow-bar .dnp-flow{padding:0}
.hc-deck-subhead{
  display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
}
.hc-deck-subhead-left{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.hc-deck-subhead-left .dnp-gpu-strip{margin-bottom:0}
.hc-deck-label{
  display:inline-flex;align-items:center;gap:6px;
  font-size:11px;font-weight:700;letter-spacing:.04em;color:var(--hc-hazard);
  padding:2px 8px;border-radius:2px;
  background:color-mix(in srgb,var(--hc-hazard) 11%,var(--hc-inset));
  border:1px solid color-mix(in srgb,var(--hc-hazard) 38%,var(--hc-line));
}
.hc-deck-bento{
  display:grid;
  grid-template-columns:minmax(0,1.25fr) minmax(300px,1fr);
  gap:12px;align-items:stretch;
}
.hc-deck-bento .dnp-tele{
  grid-template-columns:repeat(auto-fit,minmax(122px,1fr));
  align-content:stretch;
}
.hc-deck-chart{
  display:flex;flex-direction:column;justify-content:flex-start;gap:10px;
  padding:12px 13px;border-radius:2px;
  border:1px solid var(--hc-line);
  background:var(--hc-inset);
  min-width:0;
}
.hc-deck-chart .dnp-chart-wrap{flex:1;min-height:156px}
.hc-deck-chart .dnp-chart-stage{height:100%;min-height:156px}
.hc-deck-chart .dnp-chart-empty{flex:1;display:grid;place-items:center;min-height:156px}
.hc-chart-samples{margin-left:auto;font-variant-numeric:tabular-nums}
@media (max-width:960px){
  .hc-deck-bento{grid-template-columns:1fr}
}

/* 内联快捷引擎切换条 */
.hc-engine-strip{
  position:relative;z-index:1;
  display:flex;align-items:center;gap:7px;flex-wrap:wrap;
  padding-top:12px;border-top:1px solid color-mix(in srgb,var(--hc-line) 75%,transparent);
}
.hc-engine-strip-label{font-size:10.5px;font-weight:700;letter-spacing:.04em;color:var(--hc-ink-3);margin-right:2px}
.hc-engine-pill{
  display:inline-flex;align-items:center;gap:6px;
  padding:4px 10px;border-radius:2px;
  border:1px solid var(--hc-line);background:var(--hc-inset);
  color:var(--hc-ink-2);font-size:11.5px;font-weight:600;cursor:pointer;
  transition:border-color .16s ease,color .16s ease,background-color .16s ease;
}
.hc-engine-pill:hover:not(:disabled){
  color:var(--hc-ink);border-color:color-mix(in srgb,var(--c,var(--hc-accent)) 60%,transparent);
}
.hc-engine-pill[data-active="true"]{
  color:var(--hc-ink);font-weight:700;
  border-color:color-mix(in srgb,var(--c,var(--hc-accent)) 70%,transparent);
  border-left:3px solid var(--c,var(--hc-accent));
  background:color-mix(in srgb,var(--c,var(--hc-accent)) 14%,var(--hc-surface));
}
.hc-engine-dot{width:6px;height:6px;border-radius:1px;background:var(--c,var(--hc-accent))}

/* 框架色相（6 族独立识别色） */
.dnp-mode[data-testid="dnp-mode-flm"],.hc-engine-pill[data-engine="flm"]{--c:var(--hc-warn)}
.dnp-mode[data-testid="dnp-mode-llamacpp-cuda"],.hc-engine-pill[data-engine="llamacpp-cuda"]{--c:var(--hc-ok)}
.dnp-mode[data-testid="dnp-mode-llamacpp-vulkan"],.hc-engine-pill[data-engine="llamacpp-vulkan"]{--c:var(--hc-accent)}
.dnp-mode[data-testid="dnp-mode-llamacpp-rocm"],.hc-engine-pill[data-engine="llamacpp-rocm"]{--c:var(--hc-err)}
.dnp-mode[data-testid="dnp-mode-strata"],.hc-engine-pill[data-engine^="strata"]{--c:var(--hc-done)}
.dnp-mode[data-testid="dnp-mode-amd-hybrid"],.hc-engine-pill[data-engine="amd-hybrid"]{--c:var(--hc-warn)}

/* 右侧：HeroHud 实时硬件仪表盘 */
.hc-hud{
  position:relative;overflow:hidden;border-radius:0;
  padding:18px;display:flex;flex-direction:column;justify-content:space-between;gap:12px;
  border:1px solid var(--hc-line-strong);
  border-top:3px solid var(--hc-accent);
  background:linear-gradient(170deg,color-mix(in srgb,var(--hc-elevated) 36%,var(--hc-surface)) 0%,var(--hc-surface) 100%);
  clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,12px 100%,0 calc(100% - 12px));
}
.hc-hud.is-live{border-top-color:var(--hc-ok);border-color:color-mix(in srgb,var(--hc-ok) 44%,var(--hc-line-strong))}
.hc-hud-head{display:flex;align-items:center;justify-content:space-between}
.hc-hud-title{font-size:11.5px;font-weight:700;color:var(--hc-ink-2);letter-spacing:.06em}
.dnp-hud-gauge-wrap{display:grid;place-items:center;padding:2px 0}
.dnp-gauge{position:relative;width:130px;height:130px;display:flex;align-items:center;justify-content:center}
.dnp-gauge svg{width:100%;height:100%;overflow:visible}
.dnp-gauge .orbit{fill:none;stroke:color-mix(in srgb,var(--hc-line-strong) 76%,transparent);stroke-width:1.2;stroke-dasharray:4 4;transform-origin:52px 52px;opacity:.75}
.dnp-gauge.is-live .orbit{stroke:color-mix(in srgb,var(--hc-ok) 64%,transparent);animation:hc-orbit 18s linear infinite;opacity:.95}
.dnp-gauge .track{fill:none;stroke:color-mix(in srgb,var(--hc-line-strong) 72%,transparent);stroke-width:7}
.dnp-gauge .arc{fill:none;stroke:var(--hc-accent);stroke-width:7;stroke-linecap:butt;transform:rotate(-90deg);transform-origin:52px 52px;transition:stroke-dashoffset .55s var(--hc-ease),stroke .35s ease}
.dnp-gauge[data-tone="ok"] .arc{stroke:var(--hc-ok)}
.dnp-gauge[data-tone="warn"] .arc{stroke:var(--hc-warn)}
.dnp-gauge[data-tone="fail"] .arc{stroke:var(--hc-err)}
.dnp-gauge-center{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px}
.dnp-gauge-num{font-size:30px;font-weight:760;line-height:1;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.dnp-gauge-unit{font-size:10px;font-weight:700;letter-spacing:.12em;color:var(--hc-ink-3)}
.dnp-hud-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
.dnp-hud-cell{
  display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:2px;
  border:1px solid var(--hc-line);border-left:2px solid var(--hc-line-strong);
  background:var(--hc-inset);
}
.dnp-hud-cell[data-tone="info"]{border-left-color:var(--hc-accent)}
.dnp-hud-cell[data-tone="warn"]{border-left-color:var(--hc-warn)}
.dnp-hud-cell[data-tone="fail"]{border-left-color:var(--hc-err)}
.dnp-hud-cell-label{font-size:10.5px;color:var(--hc-ink-3);letter-spacing:.02em}
.dnp-hud-cell-val{font-size:15px;font-weight:720;font-variant-numeric:tabular-nums;color:var(--hc-ink)}
.dnp-hud-cell-val.is-empty{color:var(--hc-ink-3);font-weight:500}
.dnp-hud-cell-unit{font-size:10.5px;color:var(--hc-ink-3);margin-left:2px;font-weight:500}

/* ── 分区头部 ── */
.hc-sect-head{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding-bottom:6px;border-bottom:1px solid color-mix(in srgb,var(--hc-line) 72%,transparent);
}
.hc-sect-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.hc-sect-title{margin:0;font-size:14.5px;font-weight:740;letter-spacing:.02em}
.hc-sect-sub{font-size:11.5px;color:var(--hc-ink-3)}
.hc-sect-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}

/* ── 统一交互式模型卡片网格 ── */
.hc-model-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(350px,1fr));gap:12px}
.hc-model-card{
  position:relative;overflow:hidden;border-radius:0;
  padding:15px 16px 12px;display:flex;flex-direction:column;gap:11px;
  border:1px solid var(--hc-line-strong);
  background:linear-gradient(168deg,color-mix(in srgb,var(--hc-elevated) 28%,var(--hc-surface)) 0%,var(--hc-surface) 100%);
  clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,0 100%);
  animation:hc-card-in .24s var(--hc-ease) both;
  transition:border-color .18s ease,background-color .18s ease;
}
.hc-model-card::before{
  content:"";position:absolute;left:0;right:0;top:0;height:3px;
  background:transparent;transition:background-color .18s ease;
}
.hc-model-card[data-state="ok"]::before{background:var(--hc-ok)}
.hc-model-card[data-state="warn"]::before{background:var(--hc-warn)}
.hc-model-card[data-state="err"]::before{background:var(--hc-err)}
.hc-model-card[data-busy="1"]::before{background:repeating-linear-gradient(-45deg,var(--hc-hazard) 0 6px,var(--hc-accent) 6px 12px)}
.hc-model-card.is-pinned{
  border-color:color-mix(in srgb,var(--hc-hazard) 48%,var(--hc-line-strong));
  border-left:3px solid var(--hc-hazard);
  background:linear-gradient(168deg,color-mix(in srgb,var(--hc-hazard) 6%,var(--hc-surface)) 0%,var(--hc-surface) 100%);
}
.hc-model-card:hover{
  border-color:color-mix(in srgb,var(--hc-hazard) 58%,var(--hc-line-strong));
}
.hc-model-card.is-busy::after{
  content:"";position:absolute;inset:0;width:42%;pointer-events:none;
  background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--hc-hazard) 10%,transparent),transparent);
  animation:hc-shimmer 1.8s linear infinite;
}
.hc-mc-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.hc-mc-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.hc-mc-head-right{display:flex;align-items:center;gap:6px;flex:none}
.hc-role-badge{
  display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:2px;
  font-size:10.5px;font-weight:700;letter-spacing:.03em;
  color:var(--hc-accent);background:color-mix(in srgb,var(--hc-accent) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--hc-accent) 36%,transparent);
}
.hc-model-card[data-role="vision"] .hc-role-badge{color:var(--hc-done);background:color-mix(in srgb,var(--hc-done) 13%,transparent);border-color:color-mix(in srgb,var(--hc-done) 36%,transparent)}
.hc-model-card[data-role="translate"] .hc-role-badge{color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 12%,transparent);border-color:color-mix(in srgb,var(--hc-ok) 36%,transparent)}
.hc-model-card[data-role="memory"] .hc-role-badge{color:var(--hc-warn);background:color-mix(in srgb,var(--hc-warn) 12%,transparent);border-color:color-mix(in srgb,var(--hc-warn) 36%,transparent)}
.hc-model-card[data-role="tts"] .hc-role-badge{color:var(--hc-accent);background:color-mix(in srgb,var(--hc-accent) 12%,transparent);border-color:color-mix(in srgb,var(--hc-accent) 36%,transparent)}
.hc-alias-chip{
  font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);
  font-size:11px;color:var(--hc-ink-2);padding:1px 6px;border-radius:2px;
  background:var(--hc-inset);
  border:1px solid var(--hc-line);
  max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.hc-mc-state-pill{
  font-size:10.5px;font-weight:660;padding:2px 7px;border-radius:2px;white-space:nowrap;
  color:var(--hc-ink-3);background:var(--hc-inset);
  border:1px solid var(--hc-line);
}
.hc-mc-state-pill.is-ok{color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 12%,transparent);border-color:color-mix(in srgb,var(--hc-ok) 38%,transparent)}
.hc-mc-state-pill.is-info{color:var(--hc-accent);background:color-mix(in srgb,var(--hc-accent) 12%,transparent);border-color:color-mix(in srgb,var(--hc-accent) 38%,transparent)}
.hc-mc-state-pill.is-warn{color:var(--hc-warn);background:color-mix(in srgb,var(--hc-warn) 12%,transparent);border-color:color-mix(in srgb,var(--hc-warn) 38%,transparent)}

.hc-mc-title-block{display:flex;flex-direction:column;gap:6px;min-width:0}
.hc-mc-name{
  font-size:15px;font-weight:740;letter-spacing:-.01em;color:var(--hc-ink);line-height:1.3;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.hc-mc-spec-bar{
  display:inline-flex;align-items:center;flex-wrap:wrap;gap:0;align-self:flex-start;
  padding:3px 9px;border-radius:2px;
  background:var(--hc-inset);
  border:1px solid var(--hc-line);
  font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);
  font-size:11px;color:var(--hc-ink-2);font-variant-numeric:tabular-nums;
}
.hc-mc-spec-item{display:inline-flex;align-items:center}
.hc-mc-spec-item.is-strong{font-weight:700;color:var(--hc-ink)}
.hc-mc-spec-item.is-warn{color:var(--hc-warn);font-weight:650}
.hc-mc-spec-item + .hc-mc-spec-item::before{
  content:"";display:inline-block;width:1px;height:10px;margin:0 8px;
  background:var(--hc-line-strong);
}

.hc-mc-tasks{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.hc-cap-chip{
  font-size:11px;font-weight:580;color:var(--hc-ink-2);
  padding:2px 7px;border-radius:2px;
  background:var(--hc-inset);
  border:1px solid var(--hc-line);
}
.hc-cap-chip.is-more{color:var(--hc-ink-3);font-variant-numeric:tabular-nums}

.hc-mc-err{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding:6px 9px;border-radius:2px;font-size:11.5px;
  color:var(--hc-err);
  background:color-mix(in srgb,var(--hc-err) 10%,transparent);
  border:1px solid color-mix(in srgb,var(--hc-err) 34%,transparent);
  border-left:3px solid var(--hc-err);
}
.hc-mc-err-text{min-width:0;overflow-wrap:anywhere}

.hc-mc-foot{
  display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:nowrap;
  padding-top:9px;margin-top:auto;
  border-top:1px solid var(--hc-line);
  overflow-x:auto;scrollbar-width:none;
}
.hc-mc-foot::-webkit-scrollbar{display:none}
.hc-mc-actions{display:flex;align-items:center;gap:2px;flex-wrap:nowrap;flex:none}
.hc-mc-life{
  display:inline-flex;align-items:center;gap:2px;flex:none;margin-left:auto;
  padding-left:6px;
  border-left:1px solid var(--hc-line);
}
.hc-mc-foot .hc-btn.is-sm{padding:3px 6px;font-size:11px;gap:3px;border-radius:2px}
.hc-mc-foot .hc-btn.is-sm svg{width:11px;height:11px}
.hc-mc-spacer{flex:1}
.hc-eq{display:inline-flex;align-items:flex-end;gap:2px;height:12px;margin-left:2px}
.hc-eq i{width:2.5px;height:100%;border-radius:0;background:var(--hc-hazard);transform-origin:bottom;animation:hc-eq .9s ease-in-out infinite}
.hc-eq i:nth-child(2){animation-delay:.22s}
.hc-eq i:nth-child(3){animation-delay:.44s}

.hc-pin-btn{
  display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:2px;
  font-size:10.5px;font-weight:680;cursor:pointer;white-space:nowrap;flex:none;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);color:var(--hc-ink-3);
  transition:all .16s ease;
}
.hc-pin-btn:hover:not(:disabled){color:var(--hc-ink);border-color:color-mix(in srgb,var(--hc-hazard) 55%,transparent)}
.hc-pin-btn[aria-pressed="true"]{
  color:var(--hc-hazard);border-color:color-mix(in srgb,var(--hc-hazard) 55%,transparent);
  background:color-mix(in srgb,var(--hc-hazard) 14%,transparent);
}

/* ═══════════════════ 通用卡片与实时遥测控制台 ═══════════════════ */
.hc-card{
  border-radius:0;
  border:1px solid var(--hc-line-strong);
  background:var(--hc-surface);
  overflow:hidden;
}
.hc-card-head{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:12px 16px;
  border-bottom:1px solid var(--hc-line-strong);
  border-left:3px solid var(--hc-hazard);
  background:linear-gradient(90deg,color-mix(in srgb,var(--hc-hazard) 6%,var(--hc-elevated)),var(--hc-surface));
}
.hc-card-title{display:inline-flex;align-items:center;gap:8px;font-size:13.5px;font-weight:740;letter-spacing:.02em;color:var(--hc-ink)}
.hc-card-side{font-size:11.5px;color:var(--hc-ink-3);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hc-card-body{padding:15px 16px;display:flex;flex-direction:column;gap:14px}

.dnp-tele{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:9px}
.dnp-tile{
  display:flex;flex-direction:column;gap:4px;padding:11px 12px;border-radius:2px;
  border:1px solid var(--hc-line);border-left:2px solid var(--hc-line-strong);
  background:var(--hc-inset);
  min-width:0;overflow:hidden;transition:border-color .16s ease;
}
.dnp-tile:hover{border-color:color-mix(in srgb,var(--hc-accent) 44%,var(--hc-line-strong))}
.dnp-tile-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dnp-tile-label{font-size:10.5px;color:var(--hc-ink-3);font-weight:620;letter-spacing:.02em}
.dnp-tile-pip{width:7px;height:7px;border-radius:1px;background:var(--hc-line-strong)}
.dnp-tile-pip[data-tone="ok"]{background:var(--dsw-alias-state-success-primary)}
.dnp-tile-pip[data-tone="info"]{background:var(--dsw-alias-state-business-primary)}
.dnp-tile-pip[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary)}
.dnp-tile-pip[data-tone="fail"]{background:var(--dsw-alias-state-error-primary)}
.dnp-tile-top{display:flex;align-items:baseline;gap:3px}
.dnp-tile-val{font-size:21px;font-weight:760;line-height:1.15;font-variant-numeric:tabular-nums;color:var(--hc-ink)}
.dnp-tile-val.is-empty{color:var(--hc-ink-3);font-weight:500}
.dnp-tile-unit{font-size:11px;color:var(--hc-ink-3)}
.dnp-tile-note{font-size:10.5px;color:var(--hc-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnp-spark{width:100%;height:22px;display:block;margin-top:2px}
.dnp-spark-line{fill:none;stroke:var(--dsw-alias-state-business-primary);stroke-width:1.6;stroke-linecap:butt;stroke-linejoin:round}
.dnp-spark-line[data-tone=""]{stroke:var(--hc-line-strong)}
.dnp-spark-line[data-tone="ok"]{stroke:var(--dsw-alias-state-success-primary)}
.dnp-spark-line[data-tone="warn"]{stroke:var(--dsw-alias-state-warn-primary)}
.dnp-spark-line[data-tone="fail"]{stroke:var(--dsw-alias-state-error-primary)}
.dnp-spark-area{fill:color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent);stroke:none}
.dnp-spark-area[data-tone=""]{fill:transparent}
.dnp-spark-area[data-tone="ok"]{fill:color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,transparent)}
.dnp-spark-area[data-tone="warn"]{fill:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 18%,transparent)}
.dnp-spark-area[data-tone="fail"]{fill:color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent)}
.dnp-spark-dot{fill:var(--dsw-alias-state-business-primary)}
.dnp-spark-dot[data-tone="ok"]{fill:var(--dsw-alias-state-success-primary)}
.dnp-spark-dot[data-tone="warn"]{fill:var(--dsw-alias-state-warn-primary)}
.dnp-spark-dot[data-tone="fail"]{fill:var(--dsw-alias-state-error-primary)}

.dnp-flow-wrap{display:flex;flex-direction:column;gap:9px;min-width:0}
.dnp-flow-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;min-width:0}
.dnp-flow-bar-left{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.dnp-flow-title{font-size:11px;font-weight:720;letter-spacing:.05em;color:var(--hc-ink-3);white-space:nowrap}
.dnp-flow-verdict{
  display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:2px;
  font-size:11px;font-weight:640;line-height:1.4;min-width:0;max-width:100%;
  border:1px solid var(--hc-line-strong);background:var(--hc-surface);color:var(--hc-ink-2);
}
.dnp-flow-verdict-dot{width:6px;height:6px;border-radius:1px;flex:none;background:var(--hc-line-strong)}
.dnp-flow-verdict.is-ready{
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 36%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--hc-surface));
  color:var(--hc-ink-2);
}
.dnp-flow-verdict.is-ready .dnp-flow-verdict-dot{background:var(--dsw-alias-state-success-primary)}
.dnp-flow-verdict.is-live{
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,var(--hc-surface));
  color:var(--dsw-alias-state-success-primary);
}
.dnp-flow-verdict.is-live .dnp-flow-verdict-dot{
  background:var(--dsw-alias-state-success-primary);
  animation:hc-breathe 2s ease-in-out infinite;
}
.dnp-flow-verdict.is-warn{
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 50%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,var(--hc-surface));
  color:var(--dsw-alias-state-warn-primary);
}
.dnp-flow-verdict.is-warn .dnp-flow-verdict-dot{background:var(--dsw-alias-state-warn-primary)}
.dnp-flow-verdict.is-fail{
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 56%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 13%,var(--hc-surface));
  color:var(--dsw-alias-state-error-primary);
}
.dnp-flow-verdict.is-fail .dnp-flow-verdict-dot{
  background:var(--dsw-alias-state-error-primary);
  animation:hc-breathe 1.3s ease-in-out infinite;
}
.dnp-flow-legend{font-size:10.5px;color:var(--hc-ink-3);letter-spacing:.02em;white-space:nowrap}
.dnp-flow-action{
  display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:2px;
  border:1px solid color-mix(in srgb,var(--hc-accent) 44%,var(--hc-line));
  background:color-mix(in srgb,var(--hc-accent) 10%,var(--hc-surface));
  color:var(--hc-ink);font-size:11px;font-weight:640;cursor:pointer;
  transition:background-color .16s ease,border-color .16s ease;
}
.dnp-flow-action:hover{
  background:color-mix(in srgb,var(--hc-accent) 18%,var(--hc-surface));
  border-color:var(--hc-accent);
}
.dnp-flow{display:flex;align-items:stretch;gap:0;padding:4px 0 0;min-width:0}
.dnp-flow-node{
  position:relative;overflow:hidden;text-align:left;font-family:inherit;
  display:flex;flex-direction:column;justify-content:space-between;gap:7px;
  padding:9px 11px;border-radius:2px;
  border:1px solid var(--hc-line-strong);
  background:var(--hc-surface);
  min-width:0;flex:1 1 0;
  transition:border-color .16s ease,background-color .16s ease;
}
.dnp-flow-node::before{
  content:"";position:absolute;top:0;left:0;right:0;height:2px;opacity:0;
  background:var(--hc-line-strong);
  transition:opacity .16s ease;
}
.dnp-flow-node.is-clickable{cursor:pointer}
.dnp-flow-node.is-clickable:hover{border-color:var(--hc-hazard)}
.dnp-flow-node.is-ready{
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 34%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 5%,var(--hc-surface));
}
.dnp-flow-node.is-live,.dnp-flow-node.is-on{
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 54%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,var(--hc-surface));
}
.dnp-flow-node.is-live::before,.dnp-flow-node.is-on::before{
  opacity:1;
  background:var(--dsw-alias-state-success-primary);
}
.dnp-flow-node.is-warn{
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 54%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,var(--hc-surface));
}
.dnp-flow-node.is-warn::before{
  opacity:1;
  background:var(--dsw-alias-state-warn-primary);
}
.dnp-flow-node.is-fail{
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 58%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,var(--hc-surface));
}
.dnp-flow-node.is-fail::before{
  opacity:1;
  background:var(--dsw-alias-state-error-primary);
}
.dnp-flow-top{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.dnp-flow-layer{display:inline-flex;align-items:center;gap:5px;min-width:0}
.dnp-flow-ico{
  display:inline-flex;align-items:center;justify-content:center;
  width:20px;height:20px;border-radius:2px;flex:none;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);color:var(--hc-ink-2);
}
.dnp-flow-node.is-ready .dnp-flow-ico{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 34%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,var(--hc-inset));
}
.dnp-flow-node.is-live .dnp-flow-ico,.dnp-flow-node.is-on .dnp-flow-ico{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 48%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,var(--hc-inset));
}
.dnp-flow-node.is-warn .dnp-flow-ico{
  color:var(--dsw-alias-state-warn-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 48%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,var(--hc-inset));
}
.dnp-flow-node.is-fail .dnp-flow-ico{
  color:var(--dsw-alias-state-error-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 54%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 16%,var(--hc-inset));
}
.dnp-flow-tag{font-size:10px;font-weight:720;letter-spacing:.04em;color:var(--hc-ink-3);white-space:nowrap}
.dnp-flow-badge{
  display:inline-flex;align-items:center;gap:4px;padding:1px 5px;border-radius:2px;
  font-size:10px;font-weight:680;line-height:1.4;white-space:nowrap;flex:none;
  border:1px solid var(--hc-line);background:var(--hc-inset);color:var(--hc-ink-3);
}
.dnp-flow-node.is-ready .dnp-flow-badge{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 34%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,var(--hc-inset));
}
.dnp-flow-node.is-live .dnp-flow-badge,.dnp-flow-node.is-on .dnp-flow-badge{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 48%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,var(--hc-inset));
}
.dnp-flow-node.is-warn .dnp-flow-badge{
  color:var(--dsw-alias-state-warn-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 48%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,var(--hc-inset));
}
.dnp-flow-node.is-fail .dnp-flow-badge{
  color:var(--dsw-alias-state-error-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 54%,var(--hc-line));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 16%,var(--hc-inset));
}
.dnp-flow-led{width:5.5px;height:5.5px;border-radius:1px;flex:none;background:var(--hc-line-strong)}
.dnp-flow-node.is-ready .dnp-flow-led{background:var(--dsw-alias-state-success-primary)}
.dnp-flow-node.is-live .dnp-flow-led,.dnp-flow-node.is-on .dnp-flow-led{
  background:var(--dsw-alias-state-success-primary);
  animation:hc-breathe 2.2s ease-in-out infinite;
}
.dnp-flow-node.is-warn .dnp-flow-led{background:var(--dsw-alias-state-warn-primary)}
.dnp-flow-node.is-fail .dnp-flow-led{
  background:var(--dsw-alias-state-error-primary);
  animation:hc-breathe 1.3s ease-in-out infinite;
}
.dnp-flow-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.dnp-flow-name{font-size:12.5px;font-weight:720;color:var(--hc-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dnp-flow-sub{font-size:10.5px;color:var(--hc-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dnp-flow-node.is-warn .dnp-flow-sub{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 86%,var(--hc-ink-2))}
.dnp-flow-node.is-fail .dnp-flow-sub{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 88%,var(--hc-ink-2))}
.dnp-flow-link{
  position:relative;display:flex;align-items:center;justify-content:center;
  flex:0 0 24px;min-width:16px;padding:0 2px;
}
.dnp-flow-track{
  position:relative;overflow:hidden;height:2px;width:100%;border-radius:0;
  background:var(--hc-line-strong);
}
.dnp-flow-link.is-ready .dnp-flow-track{
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 36%,var(--hc-line));
}
.dnp-flow-link.is-live .dnp-flow-track{
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,var(--hc-line));
}
.dnp-flow-link.is-warn .dnp-flow-track{
  height:0;border-top:2px dashed color-mix(in srgb,var(--dsw-alias-state-warn-primary) 68%,transparent);background:transparent;
}
.dnp-flow-link.is-fail .dnp-flow-track{
  height:0;border-top:2px dashed color-mix(in srgb,var(--dsw-alias-state-error-primary) 72%,transparent);background:transparent;
}
.dnp-flow-arrow{
  position:absolute;right:1px;display:inline-flex;align-items:center;justify-content:center;
  color:var(--hc-ink-3);
}
.dnp-flow-link.is-ready .dnp-flow-arrow,
.dnp-flow-link.is-live .dnp-flow-arrow{color:var(--dsw-alias-state-success-primary)}
.dnp-flow-link.is-warn .dnp-flow-arrow{color:var(--dsw-alias-state-warn-primary)}
.dnp-flow-fault{
  position:absolute;display:inline-flex;align-items:center;justify-content:center;
  width:15px;height:15px;border-radius:2px;
  background:var(--dsw-alias-state-error-primary);color:var(--hc-inv);
  box-shadow:0 0 0 2px var(--hc-inset);
}
.dnp-flow-beam{display:none}
.dnp-flow-link.is-live .dnp-flow-beam{
  display:block;position:absolute;top:-1px;left:0;width:18px;height:4px;border-radius:0;
  background:linear-gradient(90deg,transparent,var(--dsw-alias-state-success-primary),transparent);
  animation:hc-beam 1.65s linear infinite;
}
.dnp-flow-link.is-live .dnp-flow-beam.is-delay{animation-delay:.82s}
@media (max-width:740px){
  .dnp-flow{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  .dnp-flow-link{display:none}
}

.dnp-chart-head{display:flex;align-items:center;gap:16px;flex-wrap:wrap;font-size:11.5px;color:var(--hc-ink-3)}
.dnp-chart-key{display:inline-flex;align-items:center;gap:6px;color:var(--hc-ink-2)}
.dnp-chart-key i{width:10px;height:3px;border-radius:0;display:inline-block}
.dnp-chart-key.is-util i{background:var(--dsw-alias-state-business-primary)}
.dnp-chart-key.is-vram i{background:var(--dsw-alias-state-success-primary)}
.dnp-chart-key b{color:var(--hc-ink);font-variant-numeric:tabular-nums}
.dnp-chart-wrap{display:flex;align-items:stretch;gap:8px;min-width:0}
.dnp-chart-yaxis{
  display:flex;flex-direction:column;justify-content:space-between;padding:6px 0;
  font-size:10px;color:var(--hc-ink-3);font-variant-numeric:tabular-nums;
  text-align:right;min-width:30px;flex:0 0 auto;user-select:none;
}
.dnp-chart-stage{
  position:relative;flex:1 1 auto;min-width:0;height:132px;border-radius:2px;overflow:hidden;
  border:1px solid var(--hc-line);
  background-color:color-mix(in srgb,var(--hc-surface) 72%,var(--hc-inset));
  background-image:
    linear-gradient(color-mix(in srgb,var(--hc-line) 32%,transparent) 1px,transparent 1px),
    linear-gradient(90deg,color-mix(in srgb,var(--hc-line) 32%,transparent) 1px,transparent 1px);
  background-size:24px 24px;
}
.dnp-chart{width:100%;height:100%;display:block}
.dnp-chart-grid{stroke:color-mix(in srgb,var(--hc-line) 75%,transparent);stroke-width:1;stroke-dasharray:3 4}
.dnp-chart-line{fill:none;stroke-width:2;stroke-linecap:butt;stroke-linejoin:round}
.dnp-chart-line.is-util{stroke:var(--dsw-alias-state-business-primary)}
.dnp-chart-line.is-vram{stroke:var(--dsw-alias-state-success-primary)}
.dnp-grad-stop-util-top{stop-color:var(--dsw-alias-state-business-primary);stop-opacity:.26}
.dnp-grad-stop-vram-top{stop-color:var(--dsw-alias-state-success-primary);stop-opacity:.2}
.dnp-grad-stop-zero{stop-color:var(--dsw-alias-state-business-primary);stop-opacity:0}
.dnp-chart-area.is-util{fill:url(#dnp-grad-util);stroke:none}
.dnp-chart-area.is-vram{fill:url(#dnp-grad-vram);stroke:none}
.dnp-chart-dot{
  position:absolute;width:7px;height:7px;border-radius:1px;
  transform:translate(-50%,-50%);pointer-events:none;
}
.dnp-chart-dot.is-util{background:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent)}
.dnp-chart-dot.is-vram{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 24%,transparent)}
.dnp-chart-dot::after{
  content:"";position:absolute;inset:-4px;border-radius:1px;
  border:1.5px solid currentColor;opacity:0;animation:hc-beacon 1.9s ease-out infinite;
}
.dnp-chart-dot.is-util::after{color:var(--dsw-alias-state-business-primary)}
.dnp-chart-dot.is-vram::after{color:var(--dsw-alias-state-success-primary)}
.dnp-gpu-strip{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:10px}
.dnp-gpu-chip{
  display:inline-flex;align-items:center;gap:7px;padding:5px 10px;border-radius:2px;
  border:1px solid var(--hc-line-strong);background:var(--hc-surface);color:var(--hc-ink-2);
  font-size:11.5px;cursor:pointer;transition:border-color .16s ease,background .16s ease,color .16s ease;
}
.dnp-gpu-chip:hover{border-color:var(--hc-hazard);color:var(--hc-ink)}
.dnp-gpu-chip.is-active{
  border-color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,var(--hc-surface));
  color:var(--hc-ink);
}
.dnp-gpu-chip-id{font-weight:700;font-size:10px;padding:1px 5px;border-radius:2px;background:color-mix(in srgb,var(--hc-line) 55%,transparent);color:var(--hc-ink)}
.dnp-gpu-chip.is-active .dnp-gpu-chip-id{background:var(--dsw-alias-state-business-primary);color:var(--hc-inv)}
.dnp-gpu-chip-name{font-weight:620;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnp-gpu-chip-stat{font-variant-numeric:tabular-nums;color:var(--hc-ink-3)}
.dnp-gpu-chip.is-active .dnp-gpu-chip-stat{color:var(--hc-ink-2)}
.dnp-chart-empty{
  padding:22px;text-align:center;border-radius:2px;font-size:12px;color:var(--hc-ink-3);
  border:1px dashed var(--hc-line-strong);background:color-mix(in srgb,var(--hc-surface) 45%,transparent);
}

/* ── 模型库与运行时页 ── */
.hc-subtabs{
  display:inline-flex;align-items:center;gap:0;padding:0;border-radius:0;
  border:1px solid var(--hc-line-strong);background:var(--hc-surface);align-self:flex-start;
}
.hc-subtab{
  display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:0;
  border:0;border-right:1px solid var(--hc-line);
  background:transparent;color:var(--hc-ink-2);
  font-size:12.5px;font-weight:580;cursor:pointer;transition:all .16s ease;
}
.hc-subtab:last-child{border-right:0}
.hc-subtab[aria-pressed="true"]{
  color:var(--hc-ink);font-weight:700;background:var(--hc-elevated);
  box-shadow:inset 0 -2px 0 var(--hc-hazard);
}
.hc-search-bar{
  display:flex;align-items:center;gap:10px;padding:7px 10px 7px 14px;border-radius:2px;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);
  transition:border-color .16s ease;
}
.hc-search-bar:focus-within{border-color:var(--hc-hazard)}
.hc-search-bar input{
  flex:1;min-width:0;border:none;outline:none;background:transparent;
  color:var(--hc-ink);font-size:13.5px;
}
.hc-chip-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.hc-quick-chip{
  padding:4px 10px;border-radius:2px;font-size:11.5px;cursor:pointer;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);color:var(--hc-ink-2);
  transition:all .15s ease;
}
.hc-quick-chip:hover{color:var(--hc-ink);border-color:color-mix(in srgb,var(--hc-hazard) 58%,transparent)}
.hc-quick-chip.is-active,.hc-quick-chip[aria-pressed="true"]{
  color:var(--hc-hazard);font-weight:700;
  border-color:var(--hc-hazard);
  background:color-mix(in srgb,var(--hc-hazard) 14%,var(--hc-inset));
}
.hc-list-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:11px}
.hc-item-card{
  display:flex;flex-direction:column;gap:8px;padding:13px 14px;border-radius:2px;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);
  transition:border-color .16s ease;
}
.hc-item-card:hover{border-color:color-mix(in srgb,var(--hc-hazard) 55%,var(--hc-line-strong))}
.hc-item-title{font-size:13.5px;font-weight:700;color:var(--hc-ink);overflow-wrap:anywhere}
.hc-item-sub{font-size:11.5px;color:var(--hc-ink-3);overflow-wrap:anywhere}
.hc-item-foot{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:6px}

/* 分段式 LED 进度条 */
.hc-progress{
  position:relative;height:9px;width:100%;min-width:110px;border-radius:1px;
  border:1px solid var(--hc-line);
  background:var(--hc-elevated);overflow:hidden;
}
.hc-progress>i{
  position:relative;display:block;height:100%;border-radius:0;
  background:repeating-linear-gradient(90deg,var(--hc-accent) 0 8px,color-mix(in srgb,var(--hc-accent) 28%,transparent) 8px 10px);
  transition:width .3s var(--hc-ease);overflow:hidden;
}
.hc-progress>i::after{
  content:"";position:absolute;top:0;bottom:0;left:-45%;width:45%;
  background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--hc-inv) 34%,transparent),transparent);
  animation:hc-shimmer 1.7s linear infinite;
}
.hc-progress.is-indet>i{width:38%;animation:hc-slide 1.2s cubic-bezier(.45,0,.55,1) infinite}
.hc-progress.is-indet>i::after{display:none}

/* ── 设置页：左侧结构导航 + 右侧画布 + 战术悬浮保存坞 ── */
.hc-settings-layout{display:grid;grid-template-columns:210px minmax(0,1fr);gap:16px;align-items:start}
.hc-settings-nav{
  display:flex;flex-direction:column;gap:2px;padding:6px;border-radius:0;
  border:1px solid var(--hc-line-strong);background:var(--hc-surface);position:sticky;top:14px;
}
.hc-snav-btn{
  display:flex;align-items:center;gap:9px;padding:9px 12px;border-radius:2px;
  border:1px solid transparent;border-left:3px solid transparent;
  background:transparent;color:var(--hc-ink-2);
  font-size:12.5px;font-weight:580;text-align:left;cursor:pointer;
  transition:all .15s ease;
}
.hc-snav-btn:hover{color:var(--hc-ink);background:color-mix(in srgb,var(--hc-elevated) 55%,transparent)}
.hc-snav-btn[aria-pressed="true"]{
  color:var(--hc-ink);font-weight:720;background:var(--hc-elevated);
  border-color:var(--hc-line);
  border-left-color:var(--hc-hazard);
}
.hc-snav-btn[aria-pressed="true"] svg{color:var(--hc-hazard)}
.hc-form-rows{display:flex;flex-direction:column;gap:2px}
.hc-form-row{
  display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;
  padding:13px 0;border-bottom:1px solid color-mix(in srgb,var(--hc-line) 72%,transparent);
}
.hc-form-row:last-child{border-bottom:none;padding-bottom:2px}
.hc-form-label{font-size:13px;font-weight:650;color:var(--hc-ink)}
.hc-form-hint{font-size:11.5px;color:var(--hc-ink-3);margin-top:2px;max-width:480px}
.hc-input,.hc-select{
  width:100%;max-width:340px;padding:7px 11px;border-radius:2px;
  border:1px solid var(--hc-line-strong);background:var(--hc-inset);color:var(--hc-ink);
  font-size:12.5px;outline:none;transition:border-color .16s ease;
}
.hc-input:focus,.hc-select:focus{border-color:var(--hc-hazard)}
.hc-input.is-mono{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace)}

.hc-save-dock{
  position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:900;
  display:flex;align-items:center;gap:14px;padding:10px 14px 10px 16px;border-radius:2px;
  border:1px solid var(--hc-hazard);
  border-left:4px solid var(--hc-hazard);
  background:var(--hc-surface);
  box-shadow:0 14px 36px color-mix(in srgb,var(--hc-ink) 26%,transparent);
  animation:hc-dock-in .22s var(--hc-ease) both;
}
.hc-save-dock-label{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:680;color:var(--hc-ink);white-space:nowrap}

/* ── 诊断 PRTS 终端日志台 ── */
.hc-pre{
  margin:0;padding:13px 15px;border-radius:2px;overflow:auto;max-height:360px;
  font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11.5px;line-height:1.6;
  border:1px solid var(--hc-line-strong);border-left:3px solid var(--hc-line-strong);
  background:var(--hc-inset);color:var(--hc-ink-2);
  white-space:pre-wrap;overflow-wrap:anywhere;
}
.hc-diag-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.hc-stat-box{
  padding:13px 15px;border-radius:2px;
  border:1px solid var(--hc-line-strong);border-top:3px solid var(--hc-accent);
  background:var(--hc-inset);
  display:flex;flex-direction:column;gap:4px;
}
.hc-stat-val{font-size:26px;font-weight:760;font-variant-numeric:tabular-nums;line-height:1.1}
.hc-stat-label{font-size:11px;color:var(--hc-ink-3);letter-spacing:.02em}

/* ── 折叠块 ── */
.hc-fold{border-radius:0;border:1px solid var(--hc-line-strong);background:var(--hc-surface);overflow:hidden}
.hc-fold>summary{
  list-style:none;cursor:pointer;padding:11px 16px;
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  font-size:12.5px;font-weight:650;color:var(--hc-ink-2);
}
.hc-fold>summary:hover{color:var(--hc-ink);background:color-mix(in srgb,var(--hc-elevated) 45%,transparent)}
.hc-fold-body{padding:0 16px 14px;display:flex;flex-direction:column;gap:10px}

/* ── 模态框（严格遵守 1.9.50 暗色安全契约：layer-2 底 / layer-1 普通行 / layer-3 高亮行） ── */
.nui-page > .hc-modal-mask,
.hc-modal-mask{
  position:fixed;inset:0;width:100vw;height:100vh;max-width:none;margin:0;z-index:1000;padding:20px;
  display:flex;align-items:center;justify-content:center;
  background:var(--dsw-alias-bg-mask-1);
  backdrop-filter:blur(4px);
  animation:hc-mask-in .18s ease both;
}
.dnp-modal{
  width:100%;max-width:520px;max-height:88vh;display:flex;flex-direction:column;
  border-radius:0;overflow:hidden;
  background:var(--dsw-alias-settings-card-fill);
  border:1px solid var(--dsw-alias-border-l3);
  border-top:3px solid var(--hc-hazard);
  clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));
  box-shadow:0 24px 64px color-mix(in srgb,var(--hc-ink) 28%,transparent);
  animation:hc-modal-in .2s var(--hc-ease) both;
}
.hc-modal-head{
  display:flex;align-items:flex-start;justify-content:space-between;gap:12px;
  padding:16px 20px 13px;border-bottom:1px solid var(--hc-line);
}
.hc-modal-title-wrap{display:flex;align-items:flex-start;gap:10px}
.hc-modal-ico{
  width:32px;height:32px;border-radius:2px;display:grid;place-items:center;flex:none;
  color:var(--hc-hazard);background:color-mix(in srgb,var(--hc-hazard) 14%,transparent);
  border:1px solid color-mix(in srgb,var(--hc-hazard) 40%,transparent);
}
.hc-modal-title{margin:0;font-size:15.5px;font-weight:740;color:var(--hc-ink)}
.hc-modal-sub{margin:2px 0 0;font-size:12px;color:var(--hc-ink-3)}
.hc-modal-x{
  width:28px;height:28px;border-radius:2px;border:1px solid transparent;background:transparent;
  color:var(--hc-ink-3);display:grid;place-items:center;cursor:pointer;
}
.hc-modal-x:hover{background:var(--hc-elevated);border-color:var(--hc-line);color:var(--hc-ink)}
.hc-modal-body{padding:16px 20px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.dnp-modal-actions{
  display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;
  padding:12px 20px;border-top:1px solid var(--hc-line);
  background:color-mix(in srgb,var(--hc-inset) 50%,var(--hc-surface));
}
.dnp-modal-actions .nui-btn.secondary{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--hc-line-strong)}
.dnp-modal-line{
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:10px 13px;border-radius:2px;border:1px solid var(--hc-line);
  background:var(--dsw-alias-bg-layer-1);font-size:13px;
}
.dnp-modal-line.is-to{background:var(--dsw-alias-bg-layer-3);border-color:color-mix(in srgb,var(--hc-accent) 44%,var(--hc-line))}
.hc-slider-row{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:2px;background:var(--hc-inset);border:1px solid var(--hc-line)}
.hc-slider-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
.hc-slider-val{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-weight:700;color:var(--hc-accent)}
.hc-range{width:100%;accent-color:var(--hc-hazard);cursor:pointer}
@keyframes hc-fill-flash{
  0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--hc-ok) 65%,transparent);background:color-mix(in srgb,var(--hc-ok) 22%,var(--hc-inset))}
  45%{box-shadow:0 0 0 4px color-mix(in srgb,var(--hc-hazard) 28%,transparent);background:color-mix(in srgb,var(--hc-ok) 16%,var(--hc-inset))}
  100%{box-shadow:0 0 0 0 transparent;background:color-mix(in srgb,var(--hc-ok) 11%,var(--hc-inset))}
}
.hc-param-group{display:flex;flex-direction:column;gap:8px;padding-top:4px;border-radius:2px;transition:background .18s var(--hc-ease),border-color .18s var(--hc-ease)}
.hc-param-group.is-changed{padding:8px 10px;border:1px solid color-mix(in srgb,var(--hc-ok) 58%,var(--hc-line));border-left:3px solid var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 11%,var(--hc-inset));animation:hc-fill-flash 1.4s var(--hc-ease) 1}
.hc-param-group-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:4px;border-bottom:1px solid color-mix(in srgb,var(--hc-line) 70%,transparent)}
.hc-param-group-title{font-size:12px;font-weight:740;color:var(--hc-ink);letter-spacing:.03em;display:inline-flex;align-items:center;gap:6px}
.hc-param-group-title::before{content:"";width:3px;height:12px;border-radius:1px;background:var(--hc-hazard);flex:none}
.hc-param-group-desc{font-size:11px;color:var(--hc-ink-3)}
.hc-param-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.hc-param-cell{display:flex;flex-direction:column;gap:5px;padding:9px 11px;border-radius:2px;background:var(--hc-inset);border:1px solid var(--hc-line);min-width:0;transition:border-color .16s var(--hc-ease),background .16s var(--hc-ease),box-shadow .16s var(--hc-ease)}
.hc-param-cell:hover{border-color:var(--hc-line-strong)}
.hc-param-cell:focus-within{border-color:var(--hc-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--hc-accent) 18%,transparent)}
.hc-param-cell.is-changed{border-color:color-mix(in srgb,var(--hc-ok) 58%,var(--hc-line));border-left:3px solid var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 11%,var(--hc-inset));animation:hc-fill-flash 1.4s var(--hc-ease) 1}
.hc-form-row.is-changed{padding:8px 10px;border-radius:2px;border:1px solid color-mix(in srgb,var(--hc-ok) 58%,var(--hc-line));border-left:3px solid var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 11%,var(--hc-inset));animation:hc-fill-flash 1.4s var(--hc-ease) 1}
.hc-param-cell.is-wide{grid-column:1 / -1}
.hc-param-cell-top{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.hc-param-label{font-size:12px;font-weight:640;color:var(--hc-ink)}
.hc-param-ctl{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.hc-change-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:2px;font-size:10px;font-weight:680;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 14%,transparent);border:1px solid color-mix(in srgb,var(--hc-ok) 46%,transparent);white-space:nowrap}
.hc-mem-tag{display:inline-flex;align-items:center;margin-left:6px;padding:0 5px;border-radius:2px;font-size:9.5px;font-weight:650;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-warn);background:color-mix(in srgb,var(--hc-warn) 10%,transparent);border:1px solid color-mix(in srgb,var(--hc-warn) 36%,var(--hc-line));white-space:nowrap;vertical-align:middle}
.hc-fillback-summary{display:flex;flex-direction:column;gap:7px;padding:9px 12px;border-radius:2px;border:1px solid color-mix(in srgb,var(--hc-ok) 46%,var(--hc-line));border-left:3px solid var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 8%,var(--hc-inset))}
.hc-fillback-title{font-size:12px;font-weight:680;color:var(--hc-ok)}
.hc-change-chips{display:flex;flex-wrap:wrap;gap:6px}
.hc-change-chip{display:inline-flex;align-items:center;padding:2px 8px;border-radius:2px;cursor:pointer;font-size:10.5px;font-weight:600;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-ink);background:var(--hc-surface);border:1px solid color-mix(in srgb,var(--hc-ok) 42%,var(--hc-line));transition:border-color .14s var(--hc-ease),background .14s var(--hc-ease)}
.hc-change-chip:hover{border-color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 14%,var(--hc-surface))}
.hc-subtab-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-left:5px;border-radius:2px;font-size:10px;font-weight:750;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 16%,transparent);border:1px solid color-mix(in srgb,var(--hc-ok) 46%,transparent)}
.hc-param-clear{border:none;background:transparent;color:var(--hc-ink-3);cursor:pointer;padding:1px 5px;border-radius:2px;font-size:11px;line-height:1.2}
.hc-param-clear:hover{background:var(--hc-elevated);color:var(--hc-ink)}
.hc-param-hint{font-size:10.5px;line-height:1.35;color:var(--hc-ink-3)}
.hc-autotune-bar{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:2px;border:1px solid color-mix(in srgb,var(--hc-hazard) 38%,var(--hc-line));border-left:3px solid var(--hc-hazard);background:color-mix(in srgb,var(--hc-hazard) 7%,var(--hc-inset))}
.hc-autotune-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.hc-autotune-log{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;color:var(--hc-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (max-width:560px){.hc-param-grid{grid-template-columns:1fr}}

/* ── 任务能力勾选胶囊（严格遵守 1.9.76 暗色自绘契约） ── */
.dnp-task-grid{display:flex;flex-wrap:wrap;gap:7px}
.dnp-task-chip{
  position:relative;display:inline-flex;align-items:center;gap:7px;
  padding:6px 11px;border-radius:2px;cursor:pointer;font-size:12px;font-weight:580;
  border:1px solid var(--hc-line-strong);
  background:var(--dsw-alias-bg-layer-1);color:var(--hc-ink-2);
  transition:all .15s ease;
}
.dnp-task-chip:hover{border-color:color-mix(in srgb,var(--hc-hazard) 58%,transparent);color:var(--hc-ink)}
.dnp-task-chip.is-on{
  color:var(--hc-ink);
  border-color:var(--hc-accent);
  background:color-mix(in srgb,var(--hc-accent) 12%,var(--dsw-alias-bg-layer-1));
}
.nui-page .dnp-task-chip input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
.dnp-task-box{width:15px;height:15px;display:inline-flex;align-items:center;justify-content:center;color:var(--hc-ink-3)}
.dnp-task-chip.is-on .dnp-task-box{color:var(--hc-accent)}

/* ── 悬浮战术 Toast ── */
.nui-page > .hc-toast,
.hc-toast{
  position:fixed;right:22px;bottom:22px;margin:0;z-index:1100;max-width:420px;
  display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border-radius:2px;
  border:1px solid color-mix(in srgb,var(--hc-ok) 46%,var(--hc-line-strong));
  border-left:4px solid var(--hc-ok);
  background:var(--hc-surface);color:var(--hc-ink);
  box-shadow:0 16px 40px color-mix(in srgb,var(--hc-ink) 24%,transparent);
  animation:hc-toast-in .2s var(--hc-ease) both;
}
.hc-toast-ico{
  width:22px;height:22px;border-radius:2px;flex:none;display:grid;place-items:center;
  color:var(--hc-ok);background:color-mix(in srgb,var(--hc-ok) 15%,transparent);
}
.hc-toast-body{font-size:12.5px;line-height:1.45;overflow-wrap:anywhere;flex:1}
.hc-toast-x{border:none;background:transparent;color:var(--hc-ink-3);cursor:pointer;padding:2px;display:grid;place-items:center}
.hc-toast-x:hover{color:var(--hc-ink)}

/* ── 空态与预设按钮网格 ── */
.hc-empty{
  padding:26px 20px;border-radius:2px;text-align:center;
  border:1px dashed var(--hc-line-strong);background:color-mix(in srgb,var(--hc-inset) 45%,transparent);
  color:var(--hc-ink-2);display:flex;flex-direction:column;align-items:center;gap:10px;
}
.hc-preset-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(90px,1fr));gap:8px}

/* ── 响应式断点 ── */
@media (max-width:900px){
  .hc-hero-grid{grid-template-columns:1fr}
  .hc-settings-layout{grid-template-columns:1fr}
  .hc-settings-nav{position:static;flex-direction:row;flex-wrap:wrap}
}

/* ── 创作工坊 & 统一资源租约调度器（100% 宿主 --dsw-* token） ── */
.hc-studio{display:flex;flex-direction:column;gap:14px}
.hc-sched-meters{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.hc-meter{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:2px;border:1px solid var(--dsw-alias-border-l2,var(--hc-line));background:var(--hc-inset)}
.hc-meter-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}
.hc-meter-label{color:var(--dsw-alias-label-secondary,var(--hc-ink-2));font-weight:600}
.hc-meter-val{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11.5px;color:var(--dsw-alias-label-primary,var(--hc-ink))}
.hc-progress-fill{
  display:block;height:100%;border-radius:0;
  background:repeating-linear-gradient(90deg,var(--hc-accent) 0 8px,color-mix(in srgb,var(--hc-accent) 30%,transparent) 8px 10px);
  transition:width .25s ease;
}
.hc-progress-fill.is-ram{
  background:repeating-linear-gradient(90deg,var(--hc-ok) 0 8px,color-mix(in srgb,var(--hc-ok) 30%,transparent) 8px 10px);
}
.hc-sched-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.hc-alias-chip.is-live{border-color:var(--hc-accent);color:var(--hc-accent)}

.hc-composer-box{
  width:100%;min-height:82px;resize:vertical;padding:10px 12px;border-radius:2px;
  border:1px solid var(--dsw-alias-border-l3,var(--hc-line-strong));
  background:var(--hc-inset);color:var(--dsw-alias-label-primary,var(--hc-ink));
  font:inherit;font-size:13px;line-height:1.55;box-sizing:border-box;outline:none;
}
.hc-composer-box:focus{border-color:var(--hc-hazard)}
.hc-preset-chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.hc-chip-btn{
  appearance:none;border:1px solid var(--dsw-alias-border-l2,var(--hc-line-strong));
  background:var(--hc-inset);color:var(--dsw-alias-label-secondary,var(--hc-ink-2));
  border-radius:2px;padding:4px 10px;font-size:12px;cursor:pointer;
  transition:border-color .15s,color .15s;
}
.hc-chip-btn:hover{border-color:var(--hc-hazard);color:var(--dsw-alias-label-primary,var(--hc-ink))}
.hc-composer-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-top:6px}
.hc-composer-opts{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.hc-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l3,var(--hc-line-strong));border-radius:2px;overflow:hidden}
.hc-seg-btn{
  appearance:none;display:inline-flex;align-items:center;gap:5px;border:0;
  border-right:1px solid var(--hc-line);
  background:transparent;color:var(--dsw-alias-label-secondary,var(--hc-ink-2));
  padding:6px 11px;font-size:12px;cursor:pointer;
}
.hc-seg-btn:last-child{border-right:0}
.hc-seg-btn.is-active{background:color-mix(in srgb,var(--hc-hazard) 16%,transparent);color:var(--hc-hazard);font-weight:700}
.hc-select-sm{height:30px;padding:0 8px;font-size:12px;width:auto}

.hc-stage-pipeline{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.hc-pipe-step{display:flex;align-items:flex-start;gap:8px;padding:9px 10px;border-radius:2px;border:1px solid var(--dsw-alias-border-l2,var(--hc-line));background:var(--hc-inset)}
.hc-pipe-step.is-done{border-color:var(--hc-ok)}
.hc-pipe-step.is-running{border-color:var(--hc-hazard)}
.hc-pipe-step.is-failed{border-color:var(--hc-err)}
.hc-pipe-num{
  width:20px;height:20px;border-radius:2px;display:inline-flex;align-items:center;justify-content:center;
  font-size:10.5px;font-weight:700;flex-shrink:0;
  border:1px solid var(--hc-line-strong);color:var(--hc-ink-2);
}
.hc-pipe-step.is-done .hc-pipe-num{background:color-mix(in srgb,var(--hc-ok) 18%,transparent);border-color:var(--hc-ok);color:var(--hc-ok)}
.hc-pipe-step.is-running .hc-pipe-num{background:color-mix(in srgb,var(--hc-hazard) 18%,transparent);border-color:var(--hc-hazard);color:var(--hc-hazard)}
.hc-pipe-info{min-width:0}
.hc-pipe-name{font-size:12px;font-weight:660;color:var(--hc-ink)}
.hc-pipe-note{font-size:11px;color:var(--hc-ink-2);overflow-wrap:anywhere;margin-top:2px}

.hc-output-bar{display:flex;align-items:center;gap:6px;margin-top:12px;padding:8px 12px;border-radius:2px;border:1px solid var(--hc-ok);border-left:3px solid var(--hc-ok);font-size:12px;overflow-wrap:anywhere}
.hc-shot-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;margin-top:12px}
.hc-shot-card{display:flex;flex-direction:column;gap:6px;padding:11px 12px;border-radius:2px;border:1px solid var(--hc-line-strong);background:var(--hc-inset)}
.hc-shot-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
.hc-shot-title{font-size:13px;font-weight:660;color:var(--hc-ink)}
.hc-shot-body{font-size:12px;line-height:1.5;color:var(--hc-ink-2);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.hc-shot-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:6px}
.hc-shot-dur{font-size:11px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);color:var(--hc-ink-2)}

.hc-project-list{display:flex;flex-direction:column;gap:8px}
.hc-project-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-radius:2px;border:1px solid var(--hc-line);cursor:pointer;transition:border-color .15s}
.hc-project-row:hover,.hc-project-row.is-selected{border-color:var(--hc-hazard)}
.hc-project-main{min-width:0;display:flex;flex-direction:column;gap:3px}
.hc-project-title{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:660;color:var(--hc-ink)}
.hc-project-sub{font-size:11.5px;color:var(--hc-ink-2)}
.hc-project-acts{display:flex;align-items:center;gap:6px;flex-shrink:0}

.hc-api-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px}
.hc-api-item{display:flex;flex-direction:column;gap:3px;padding:9px 11px;border-radius:2px;border:1px solid var(--hc-line);border-left:2px solid var(--hc-accent);background:var(--hc-inset)}
.hc-api-method{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;font-weight:700;letter-spacing:.08em;color:var(--hc-accent)}
.hc-api-item code{font-size:12px;color:var(--hc-ink);overflow-wrap:anywhere}
.hc-api-desc{font-size:11.5px;color:var(--hc-ink-2)}

.hc-gpu-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.hc-meter-sub{font-size:11px;color:var(--hc-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hc-routing-bar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:8px 10px;margin:8px 0;border-radius:2px;border:1px solid var(--hc-line);background:var(--hc-inset);font-size:12px}
.hc-route-item{display:inline-flex;align-items:center;gap:6px;color:var(--hc-ink-2)}
.hc-route-check{display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--hc-ink)}
.hc-video-preview-wrap{margin-top:12px;border-radius:2px;overflow:hidden;border:1px solid var(--hc-line-strong);background:var(--hc-inset)}
.hc-video-preview{display:block;width:100%;max-height:420px}
.hc-shot-thumb-wrap{border-radius:2px;overflow:hidden;border:1px solid var(--hc-line);aspect-ratio:16/9}
.hc-shot-thumb{display:block;width:100%;height:100%;object-fit:cover}
.hc-shot-audio{width:100%;height:28px}
.hc-shot-qa{font-size:11px;color:var(--hc-accent);overflow-wrap:anywhere}
.hc-shot-editor{display:flex;flex-direction:column;gap:6px}
.hc-slider-head{display:flex;align-items:center;gap:10px;margin-bottom:6px;flex-wrap:wrap}

@media (max-width:680px){
  .nui-page{padding:12px 12px 60px}
  .hc-model-grid{grid-template-columns:1fr}
  .hc-flow{flex-wrap:wrap}
  .hc-sched-meters{grid-template-columns:1fr}
  .hc-tab{flex:1 1 auto;padding:8px 10px;border-bottom:1px solid var(--hc-line)}
}

/* ── 侧边栏插件实时状态条（不加 .nui-page 前缀，直接作用于宿主侧边栏） ── */
@keyframes dnp-ring-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.5;transform:scale(.82)}}
@keyframes dnp-load-spin{to{transform:rotate(360deg)}}
@keyframes dnp-side-slide{0%{transform:translateX(-110%)}100%{transform:translateX(320%)}}

.dnp-ring-core,.dnp-ring-halo{transform-box:fill-box;transform-origin:center}

.dnp-side-tail{
  position:relative;overflow:hidden;
  display:inline-flex;align-items:center;gap:5px;
  max-width:176px;min-width:0;
  padding:2px 8px 3px 7px;border-radius:2px;
  font-size:11px;line-height:1.35;font-weight:600;
  color:var(--dsw-alias-label-secondary);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 92%,transparent);
  border:1px solid var(--dsw-alias-border-l2);
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
  transition:border-color .2s ease,background-color .2s ease,color .2s ease;
}
.dnp-side-tail[data-state="ready"]{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);
}
.dnp-side-tail[data-state="loading"],
.dnp-side-tail[data-phase="prefill"]{
  color:var(--dsw-alias-state-warn-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 11%,transparent);
}
.dnp-side-tail[data-phase="thinking"]{
  color:var(--dsw-alias-state-done-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-done-primary) 42%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-done-primary) 12%,transparent);
}
.dnp-side-tail[data-phase="decode"],
.dnp-side-tail[data-state="busy"]{
  color:var(--dsw-alias-state-business-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);
}
.dnp-side-tail[data-state="busy"][data-phase="decode"]{
  color:var(--dsw-alias-state-success-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 44%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);
}
.dnp-side-dot{
  width:5px;height:5px;border-radius:1px;flex:none;
  background:currentColor;opacity:.88;
}
.dnp-side-tail[data-state="idle"] .dnp-side-dot{opacity:.45}
.dnp-side-tail[data-state="loading"] .dnp-side-dot,
.dnp-side-tail[data-state="busy"] .dnp-side-dot{
  animation:hc-breathe 1.3s ease-in-out infinite;
}
.dnp-side-name{
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  max-width:132px;font-weight:580;
}
.dnp-side-tag{
  flex:none;font-size:10.5px;font-weight:680;
  font-variant-numeric:tabular-nums;opacity:.92;
}
.dnp-side-bar{
  position:absolute;left:0;right:0;bottom:0;height:2px;overflow:hidden;
  background:color-mix(in srgb,currentColor 18%,transparent);
  pointer-events:none;
}
.dnp-side-bar>i{
  display:block;height:100%;border-radius:0;
  background:currentColor;transition:width .35s ease;
}
.dnp-side-bar.is-indeterminate>i{
  width:38%;animation:dnp-side-slide 1.2s cubic-bezier(.45,0,.55,1) infinite;
}
.dnp-side-dot-rail{
  display:inline-block;width:6px;height:6px;border-radius:1px;
  background:var(--dsw-alias-label-tertiary);opacity:.55;
}
.dnp-side-dot-rail[data-state="ready"]{background:var(--dsw-alias-state-success-primary);opacity:1}
.dnp-side-dot-rail[data-state="loading"],
.dnp-side-dot-rail[data-phase="prefill"]{background:var(--dsw-alias-state-warn-primary);opacity:1;animation:hc-breathe 1.3s ease-in-out infinite}
.dnp-side-dot-rail[data-phase="thinking"]{background:var(--dsw-alias-state-done-primary);opacity:1;animation:hc-breathe 1.3s ease-in-out infinite}
.dnp-side-dot-rail[data-phase="decode"],
.dnp-side-dot-rail[data-state="busy"]{background:var(--dsw-alias-state-business-primary);opacity:1;animation:hc-breathe 1.3s ease-in-out infinite}

/* ── 无障碍动效降级 ── */
@media (prefers-reduced-motion:reduce){
  .hc-aurora,.hc-ambient,.hc-activity>i,.hc-spin,.hc-dot.is-live::after,.hc-sys-state::before,
  .hc-stage-seg.is-active,.hc-view,.hc-model-card,.hc-model-card.is-busy::after,
  .hc-eq i,.dnp-gauge.is-live .orbit,.dnp-flow-node.is-on .dnp-flow-led,.dnp-flow-node.is-live .dnp-flow-led,.dnp-flow-node.is-fail .dnp-flow-led,
  .dnp-flow-verdict.is-live .dnp-flow-verdict-dot,.dnp-flow-verdict.is-fail .dnp-flow-verdict-dot,
  .dnp-flow-link.is-live .dnp-flow-beam,.dnp-chart-dot::after,
  .hc-progress>i::after,.hc-progress.is-indet>i,.hc-toast,.hc-save-dock,
  .dnp-modal,.hc-modal-mask,.hc-btn.is-primary::after,
  .hc-param-cell.is-changed,.hc-form-row.is-changed,.hc-param-group.is-changed,
  .dnp-ring-core,.dnp-side-dot,.dnp-side-bar.is-indeterminate>i,.dnp-side-dot-rail{animation:none}
  .hc-btn,.hc-tab,.hc-model-card,.dnp-tile,.dnp-gauge .arc,.hc-switch-thumb,.dnp-side-bar>i{transition:none}
}
`
    const css = TOOLKIT_CSS + PANEL_CSS
    /* ------------------------------------------------------ icon system --- */
    const ICON_PATHS = {
      chip: ['M5.5 5.5h5v5h-5z', 'M5.5 2.5v2M10.5 2.5v2M5.5 11.5v2M10.5 11.5v2M2.5 5.5h2M2.5 10.5h2M11.5 5.5h2M11.5 10.5h2'],
      gauge: ['M2.6 11.2a5.9 5.9 0 1 1 10.8 0', 'M8 9.2l2.9-2.9', 'M7.4 9.8a.6.6 0 1 0 1.2 0'],
      layers: ['M8 2.2l5.6 2.9L8 8 2.4 5.1 8 2.2z', 'M2.4 8L8 10.9 13.6 8', 'M2.4 10.9L8 13.8l5.6-2.9'],
      sliders: ['M2.4 4.5h11.2', 'M2.4 8h11.2', 'M2.4 11.5h11.2', 'M5.5 3v3', 'M10.5 6.5v3', 'M6.8 10v3'],
      pulse: ['M1.8 8h2.6l1.5-4.4L9.2 12.2l1.6-4.2h3.4'],
      power: ['M8 2.4v5', 'M4.8 4.4a5.2 5.2 0 1 0 6.4 0'],
      play: ['M5.2 3.2L12.4 8l-7.2 4.8V3.2z'],
      stop: ['M4.4 4.4h7.2v7.2H4.4z'],
      refresh: ['M13.2 8a5.2 5.2 0 1 1-1.5-3.7', 'M13.4 2.6v3.5H9.9'],
      copy: ['M5.5 5.5h6.9a1.1 1.1 0 0 1 1.1 1.1v6.8a1.1 1.1 0 0 1-1.1 1.1H5.5a1.1 1.1 0 0 1-1.1-1.1V6.6a1.1 1.1 0 0 1 1.1-1.1z', 'M3.4 10.5h-.9a1 1 0 0 1-1-1V2.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.9'],
      check: ['M3 8.4l3.2 3.2L13 4.9'],
      plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
      pin: ['M9.8 2.2l4 4-1.4 1.4-1.2-.5-2.6 2.6.5 1.9-1.1 1.1L5.8 10.5 3.1 13.2l-.3-.3 2.7-2.7L3.3 8l1.1-1.1 1.9.5 2.6-2.6-.5-1.2 1.4-1.4z'],
      clock: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4z', 'M8 5v3.2l2.3 1.4'],
      edit: ['M10.8 2.6l2.6 2.6-7.8 7.8H3v-2.6l7.8-7.8z'],
      trash: ['M2.8 4.4h10.4', 'M6.2 4.4V2.8h3.6v1.6', 'M4.4 4.4l.7 8.8h5.8l.7-8.8'],
      search: ['M7.2 2.4a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6z', 'M10.8 10.8l2.8 2.8'],
      download: ['M8 2.4v7.2', 'M4.8 6.8L8 10l3.2-3.2', 'M2.8 13.2h10.4'],
      folder: ['M2.4 4.2h4l1.2 1.6h6v6.6H2.4z'],
      shield: ['M8 2l5 2.1v3.8c0 3.2-2.2 5.4-5 6.3-2.8-.9-5-3.1-5-6.3V4.1L8 2z', 'M6 8l1.5 1.5L10.3 6.6'],
      spark: ['M8 2.2l1.6 4.2 4.2 1.6-4.2 1.6L8 13.8l-1.6-4.2L2.2 8l4.2-1.6z'],
      alert: ['M8 2.4l6 10.2H2L8 2.4z', 'M8 6.5v3.1', 'M8 11.1v.1'],
      info: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4z', 'M8 7.2v3.6', 'M8 5.1v.1'],
      close: ['M4 4l8 8', 'M12 4l-8 8'],
      chevron: ['M6 3.8L10.2 8 6 12.2'],
      chevronDown: ['M3.8 6L8 10.2 12.2 6'],
      arrowRight: ['M3 8h10', 'M9 4l4 4-4 4'],
      arrowDown: ['M8 3v9.6', 'M4.6 9.4L8 12.8l3.4-3.4'],
      terminal: ['M2.8 4.4L6.4 8l-3.6 3.6', 'M7.6 11.6h5.6'],
      network: ['M2.8 11.5h10.4', 'M8 3v5.5', 'M5 8.5h6', 'M5 8.5v3', 'M11 8.5v3'],
      square: ['M3.2 3.2h9.6v9.6H3.2z'],
      cpu: ['M5 5h6v6H5z', 'M5.5 2v2M8 2v2M10.5 2v2M5.5 12v2M8 12v2M10.5 12v2M2 5.5h2M2 8h2M2 10.5h2M12 5.5h2M12 8h2M12 10.5h2'],
      zap: ['M8.8 2L3.5 9h4l-.3 5 5.3-7h-4l.3-5z'],
      film: ['M2.2 3.2h11.6v9.6H2.2z', 'M5.2 3.2v9.6M10.8 3.2v9.6M2.2 6.4h3M2.2 9.6h3M10.8 6.4h3M10.8 9.6h3'],
      image: ['M2.4 3.2h11.2v9.6H2.4z', 'M5.5 6.4a.9.9 0 1 0 0 .01', 'M3.2 11.2l3.1-3.1 2.2 2.2 2.2-2.2 2.1 3.1'],
      wand: ['M2.8 13.2l7.6-7.6', 'M9.6 2.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z', 'M12.6 8.2l.4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4z'],
    }

    function Icon({ name, size, className }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.spark
      const s = size || 15
      return h('svg', {
        width: s, height: s, viewBox: '0 0 16 16', fill: 'none',
        className: className || undefined, 'aria-hidden': 'true', focusable: 'false',
      }, paths.map((d, i) => h('path', {
        key: i, d, stroke: 'currentColor', strokeWidth: 1.45,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      })))
    }

    function ChipIcon() {
      return h('svg', { width: 20, height: 20, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 4, y: 4, width: 12, height: 12, rx: 3, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 7.2, y: 7.2, width: 5.6, height: 5.6, rx: 1.3, fill: 'currentColor', opacity: 0.25, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M7 1.5v2.2M13 1.5v2.2M7 16.3v2.2M13 16.3v2.2M1.5 7h2.2M1.5 13h2.2M16.3 7h2.2M16.3 13h2.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

    /* -------------------------------------------------- UI primitives 4.0 --- */
    function Btn({ label, icon, kind, small, loading, iconOnly, className, children, ...props }) {
      const cls = ['hc-btn', kind ? 'is-' + kind : 'is-secondary', small ? 'is-sm' : '', iconOnly ? 'is-icon' : '', loading ? 'is-loading' : '', className || ''].filter(Boolean).join(' ')
      return h('button', { type: 'button', ...props, className: cls },
        loading ? h('span', { className: 'hc-spin', 'aria-hidden': 'true' }) : (icon ? h(Icon, { name: icon, size: small ? 13 : 14 }) : null),
        iconOnly ? null : (label != null ? h('span', null, label) : children))
    }

    function Pill({ tone, children, dot, className, ...props }) {
      const cls = ['hc-pill', tone ? 'is-' + tone : 'is-neutral', className || ''].filter(Boolean).join(' ')
      return h('span', { ...props, className: cls },
        dot ? h(StatusDot, { tone, live: tone === 'ok' }) : null,
        children)
    }

    function Tag({ tone, children, className, ...props }) {
      return h(Pill, { tone, className: 'hc-tag ' + (className || ''), ...props }, children)
    }

    function StatusDot({ tone, live }) {
      return h('span', {
        className: 'hc-dot' + (tone ? ' is-' + tone : '') + (live ? ' is-live' : ''),
        'aria-hidden': 'true',
      })
    }

    function Switch({ checked, onChange, disabled, id, label, testid }) {
      return h('label', { className: 'hc-switch' + (checked ? ' is-on' : '') + (disabled ? ' is-disabled' : ''), htmlFor: id, 'aria-label': label },
        h('input', {
          id, type: 'checkbox', checked: !!checked, disabled: !!disabled,
          'data-testid': testid,
          onChange: (e) => onChange && onChange(!!e.target.checked),
        }),
        h('span', { className: 'hc-switch-track', 'aria-hidden': 'true' },
          h('span', { className: 'hc-switch-thumb' })))
    }

    function StageRail({ stage }) {
      const steps = [
        { k: 'idle', label: '待命' },
        { k: 'starting-engine', label: '启动' },
        { k: 'loading-model', label: '加载' },
        { k: 'ready', label: '就绪' },
      ]
      const idx = stage === 'ready' ? 3 : stage === 'loading-model' ? 2 : (stage === 'pulling' || stage === 'starting-engine') ? 1 : 0
      return h('div', { className: 'hc-stage-rail', 'aria-label': '服务阶段：' + steps[idx].label },
        steps.map((st, i) => h('span', {
          key: st.k,
          className: 'hc-stage-seg' + (i < idx ? ' is-done' : i === idx && idx > 0 ? ' is-active' : ''),
          title: st.label,
        })))
    }

    function Banner({ tone, title, children, actions, testid }) {
      const role = tone === 'err' ? 'alert' : 'status'
      const icon = tone === 'err' ? 'alert' : tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info'
      return h('div', { className: 'hc-banner is-' + (tone || 'info'), role, 'data-testid': testid },
        h('span', { className: 'hc-banner-icon', 'aria-hidden': 'true' }, h(Icon, { name: icon, size: 15 })),
        h('div', { className: 'hc-banner-body' },
          title ? h('div', { className: 'hc-banner-title' }, title) : null,
          children ? h('div', { className: 'hc-banner-text' }, children) : null),
        actions ? h('div', { className: 'hc-banner-actions' }, actions) : null)
    }

    function Modal({ open, title, sub, icon, width, onClose, footer, testid, children }) {
      if (!open) return null
      return h('div', {
        className: 'hc-modal-mask',
        role: 'dialog',
        'aria-modal': 'true',
        'data-testid': testid,
        onClick: (e) => { if (e.target === e.currentTarget && onClose) onClose() },
      },
      h('div', { className: 'dnp-modal hc-modal', style: width ? { maxWidth: width } : undefined },
        h('div', { className: 'hc-modal-head' },
          h('div', { className: 'hc-modal-title-wrap' },
            icon ? h('span', { className: 'hc-modal-ico', 'aria-hidden': 'true' }, h(Icon, { name: icon, size: 16 })) : null,
            h('div', null,
              h('h3', { className: 'hc-modal-title' }, title),
              sub ? h('p', { className: 'hc-modal-sub' }, sub) : null)),
          onClose ? h('button', { type: 'button', className: 'hc-modal-x', 'aria-label': '关闭', onClick: onClose }, h(Icon, { name: 'close', size: 15 })) : null),
        h('div', { className: 'hc-modal-body' }, children),
        footer ? h('div', { className: 'dnp-modal-actions hc-modal-foot' }, footer) : null))
    }

    function Toast({ text, onClose }) {
      if (!text) return null
      return h('div', { className: 'hc-toast', role: 'status', 'aria-live': 'polite', 'data-testid': 'dnp-toast' },
        h('span', { className: 'hc-toast-ico', 'aria-hidden': 'true' }, h(Icon, { name: 'check', size: 14 })),
        h('div', { className: 'hc-toast-body' }, text),
        h('button', { type: 'button', className: 'hc-toast-x', 'aria-label': '关闭提示', 'data-testid': 'dnp-toast-close', onClick: onClose },
          h(Icon, { name: 'close', size: 13 })))
    }

    const LOAD_POLL_MS = 2000
    const LOAD_ACTIVE_POLL_MS = 400
    /**
     * 1.9.113：这七个 token 名**在宿主里根本不存在**，全部吃 fallback 裸色 ——
     * 侧边栏负载圆环因此不随深浅色变化（暗色下也是同一套亮色）。
     *
     * 实测（从 app.asar 抽出的 token 全集里逐个查 `--名字:` 的定义体）：
     *   --dsw-alias-text-3      ✗ 不存在（asar 里连出现都没有）
     *   --dsw-alias-brand       ✗ 不存在（只有 brand-primary / -invert / -text）
     *   --dsw-alias-danger      ✗ 不存在
     *   --dsw-alias-warning     ✗ 不存在
     *   --dsw-alias-success     ✗ 不存在
     *   --dsw-alias-info        ✗ 不存在
     *   --dsw-alias-state-warning-primary ✗ 不存在（正确的是 warn，不是 warning）
     *
     * 换成宿主真实存在的语义 token，语义保持原样：
     *   灰   → --dsw-alias-label-tertiary      （neutral-bluish-600）
     *   紫   → --dsw-alias-brand-primary       （品牌主色）
     *   红   → --dsw-alias-state-error-primary （red-600）
     *   琥珀 → --dsw-alias-state-warn-primary  （amber-500）
     *   绿   → --dsw-alias-state-success-primary（green-500）
     *   蓝   → --dsw-alias-state-business-primary（deepseek-500）
     *
     * fallback 保留原值：宿主没注入 token 的极端情况下颜色与修前一致，不引入新变量。
     */
    function loadTone(load) {
      if (!load || load.available === false) return { key: 'unknown', color: 'var(--dsw-alias-label-tertiary, #8a8f98)' }
      if (!load.running) return { key: 'idle', color: 'var(--dsw-alias-label-tertiary, #8a8f98)' }
      if (load.util == null) return { key: 'npu', color: 'var(--dsw-alias-brand-primary, #6a5cf5)' }
      if (load.util > 90) return { key: 'hot', color: 'var(--dsw-alias-state-error-primary, #e5484d)' }
      if (load.util > 70) return { key: 'high', color: 'var(--dsw-alias-state-warn-primary, #f5a524)' }
      if (load.util > 35) return { key: 'mid', color: 'var(--dsw-alias-state-success-primary, #30a46c)' }
      return { key: 'low', color: 'var(--dsw-alias-state-business-primary, #3b82f6)' }
    }
    /**
     * 圆环负载图。
     *
     * 尺寸只有 18px，所以：半径 6.4、线宽 2.2、留 1.8px 内圈。
     * `pct == null` 时画一段 25% 的弧并整体旋转（无百分比的「在跑」态）。
     */
    function glyphStateOf(load) {
      if (!load || load.available === false) return 'unknown'
      const cm = load.currentModel && typeof load.currentModel === 'object' ? load.currentModel : null
      const cmState = cm ? String(cm.state || '') : ''
      if (cmState === 'loading') return 'loading'
      if (cmState === 'busy') return 'busy'
      if (!load.running) return 'idle'
      if (Number(load.busy) > 0) return 'busy'
      return 'ready'
    }
    function loadStrengthOf(load, pct) {
      if (pct != null) return Math.max(0, Math.min(1, pct / 100))
      const b = Number(load && load.busy) || 0
      if (b > 0) return Math.max(0.25, Math.min(0.9, 0.3 + b * 0.15))
      return 0
    }
    /**
     * 1.9.135: inference phase from /load (prefill vs decode).
     * Accepts the /load snapshot or a single slot/currentModel object.
     */
    function phaseOf(src) {
      const cm = src && typeof src === 'object'
        ? ((src.currentModel && typeof src.currentModel === 'object') ? src.currentModel : src)
        : null
      const raw = cm && cm.phase ? String(cm.phase) : ''
      const phase = (raw === 'prefill' || raw === 'thinking' || raw === 'decode' || raw === 'working') ? raw : ''
      const loadingMs = Math.max(0, Number(cm && cm.loadingMs) || 0)
      return {
        phase,
        ms: Math.max(0, Number(cm && cm.phaseMs) || loadingMs || 0),
        tps: Math.max(0, Number(cm && cm.tps) || 0),
        tokens: Math.max(0, Number(cm && cm.tokens) || 0),
      }
    }
    function formatDur(ms) {
      const s = Math.max(0, Number(ms) || 0) / 1000
      if (s < 60) return (s < 10 ? s.toFixed(1) : String(Math.round(s))) + 's'
      const m = Math.floor(s / 60)
      return m + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's'
    }
    function LoadRing({ load, size }) {
      const s = size || 18
      const pct = load && typeof load.util === 'number' ? Math.max(0, Math.min(100, load.util)) : null
      const tone = loadTone(load)
      const state = glyphStateOf(load)
      const r = 6.4
      const c = 2 * Math.PI * r
      const strength = loadStrengthOf(load, pct)
      const ph = phaseOf(load)
      const brand = 'var(--dsw-alias-brand-primary, #6a5cf5)'
      const dim = 'var(--dsw-alias-label-tertiary, #8a8f98)'
      const okc = 'var(--dsw-alias-state-success-primary, #30a46c)'
      const warn = 'var(--dsw-alias-state-warn-primary, #f5a524)'
      const biz = 'var(--dsw-alias-state-business-primary, #3b82f6)'
      const loading = state === 'loading'
      const busy = state === 'busy'
      const ready = state === 'ready'
      // 1.9.135: busy splits into prefill (prompt processing), thinking (reasoning), and decode (token generation)
      const prefill = busy && ph.phase === 'prefill'
      const thinking = busy && ph.phase === 'thinking'
      const decode = busy && ph.phase === 'decode'
      const violet = 'var(--dsw-alias-brand-primary, #8b5cf6)'
      const decodeColor = ph.tps >= 25 ? okc : (ph.tps >= 10 ? biz : warn)
      const stroke = loading ? brand : (prefill ? warn : (thinking ? violet : (decode ? decodeColor : (busy ? tone.color : (ready ? okc : dim)))))
      const spinning = loading || prefill || (busy && !decode && !thinking && pct == null)
      const spinDur = loading ? '.85s' : (prefill ? '1.1s' : '1.5s')
      let arcFrac = 0
      if (loading) arcFrac = 0.3
      else if (prefill) arcFrac = 0.32
      else if (thinking || decode) arcFrac = Math.max(0.18, Math.min(0.95, (ph.tps || 0) / 50))
      else if (busy) arcFrac = pct == null ? 0.3 : Math.max(0.06, pct / 100)
      const dash = c * arcFrac
      const pulseStrength = (thinking || decode) ? Math.max(0.25, Math.min(1, (ph.tps || 0) / 45)) : strength
      const haloDur = (busy ? Math.max(0.55, 1.85 - 1.15 * pulseStrength) : 2.4).toFixed(2) + 's'
      const halo = (busy || ready)
        ? h('circle', {
          cx: 9, cy: 9, r: 7.6, fill: 'none', stroke: stroke, strokeWidth: 1.1,
          className: 'dnp-ring-halo',
          style: { animation: 'dnp-ring-pulse ' + haloDur + ' ease-in-out infinite' },
        })
        : null
      return h('svg', {
        width: s, height: s, viewBox: '0 0 18 18', fill: 'none',
        'aria-hidden': 'true',
        'data-testid': 'dnp-load-ring',
        'data-load': tone.key,
        'data-state': state,
        'data-phase': ph.phase,
        'data-pct': pct == null ? '' : String(Math.round(pct)),
        style: spinning ? { animation: 'dnp-load-spin ' + spinDur + ' linear infinite', transformOrigin: '50% 50%' } : undefined,
      },
        halo,
        h('circle', { cx: 9, cy: 9, r, stroke: 'currentColor', strokeOpacity: .2, strokeWidth: 2.2 }),
        arcFrac > 0 ? h('circle', {
          cx: 9, cy: 9, r,
          stroke: stroke, strokeWidth: 2.2, strokeLinecap: 'round',
          strokeDasharray: dash + ' ' + (c - dash),
          transform: 'rotate(-90 9 9)',
          style: { transition: 'stroke-dasharray .6s ease, stroke .4s ease' },
        }) : null,
        h('circle', {
          cx: 9, cy: 9, r: 1.9,
          fill: (busy || loading || ready) ? stroke : 'none',
          fillOpacity: loading ? .85 : 1,
          stroke: (busy || loading || ready) ? 'none' : 'currentColor',
          strokeOpacity: .4, strokeWidth: 1.2,
          className: busy ? 'dnp-ring-core' : undefined,
          style: busy ? { animation: 'dnp-ring-pulse ' + haloDur + ' ease-in-out infinite' } : undefined,
        }))
    }
    const MODEL_BRAND_EXACT = {
      deepseek: 'DeepSeek',
      mistral: 'Mistral',
      mixtral: 'Mixtral',
      kimi: 'Kimi',
      minimax: 'MiniMax',
      wemm: 'WeMM',
      surya: 'Surya',
      index: 'Index',
      bge: 'BGE',
      m3e: 'M3E',
      jina: 'Jina',
      nomic: 'Nomic',
      whisper: 'Whisper',
      sensevoice: 'SenseVoice',
      hy: 'HY',
      ocr: 'OCR',
      vl: 'VL',
      moe: 'MoE',
      it: 'IT',
      omni: 'Omni',
      embedding: 'Embedding',
      embed: 'Embed',
      translate: 'Translate',
      coder: 'Coder',
      instruct: 'Instruct',
      thinking: 'Thinking',
      distill: 'Distill',
      preview: 'Preview',
      mini: 'Mini',
      pro: 'Pro',
      max: 'Max',
      turbo: 'Turbo',
      nano: 'Nano',
      plus: 'Plus',
      flash: 'Flash',
    }
    const MODEL_BRAND_PREFIX = [
      [/^qwen(\d*(?:\.\d+)?)$/, 'Qwen'],
      [/^llama(\d*(?:\.\d+)?)$/, 'Llama'],
      [/^gemma(\d*(?:\.\d+)?)$/, 'Gemma'],
      [/^phi(\d*(?:\.\d+)?)$/, 'Phi'],
      [/^yi(\d*(?:\.\d+)?)$/, 'Yi'],
      [/^glm(\d*(?:\.\d+)?)$/, 'GLM'],
      [/^internlm(\d*)$/, 'InternLM'],
      [/^internvl(\d*)$/, 'InternVL'],
      [/^baichuan(\d*)$/, 'Baichuan'],
      [/^lfm(\d*(?:\.\d+)?)$/, 'LFM'],
      [/^mt(\d*)$/, 'MT'],
    ]
    const QUANT_TOKEN_RE = /^(?:i?q\d+(?:[_-][a-z0-9]+)*|f16|f32|bf16|fp16|fp8|int4|int8|mxfp4|gguf)$/i
    function formatModelToken(tok) {
      const low = tok.toLowerCase()
      if (MODEL_BRAND_EXACT[low]) return MODEL_BRAND_EXACT[low]
      for (const [re, label] of MODEL_BRAND_PREFIX) {
        const m = re.exec(low)
        if (m) return label + m[1]
      }
      const pm = /^(\d+(?:\.\d+)?)(b|m)$/.exec(low)
      if (pm) return pm[1] + pm[2].toUpperCase()
      const am = /^a(\d+(?:\.\d+)?)(b|m)$/.exec(low)
      if (am) return 'A' + am[1] + am[2].toUpperCase()
      const vm = /^v(\d+(?:\.\d+)?)$/.exec(low)
      if (vm) return 'V' + vm[1]
      const rm = /^r(\d+)$/.exec(low)
      if (rm) return 'R' + rm[1]
      if (/^[a-z]+$/.test(tok)) return tok[0].toUpperCase() + tok.slice(1)
      return tok
    }
    function compactModelLabel(name) {
      let stem = String(name || '').trim()
      stem = stem.split(/[\\/]/).pop() || stem
      stem = stem.replace(/\.gguf$/i, '')
      stem = stem.replace(/\s*[·•]\s*(?:balanced|fast|quality|max|low|high|standard|custom).*$/i, '')
      stem = stem.replace(/\.(?:i?q\d+[a-z0-9_]*|f16|f32|bf16|fp16|fp8|int4|int8|mxfp4)$/i, '')
      const rawTokens = stem.split(/[-_\s]+/).filter(Boolean)
      while (rawTokens.length > 1) {
        const last = rawTokens[rawTokens.length - 1]
        const prev = rawTokens[rawTokens.length - 2]
        if (QUANT_TOKEN_RE.test(last)) {
          rawTokens.pop()
          continue
        }
        if (/^(?:k|s|m|l|xs|xl|0|1)$/i.test(last) && /^(?:i?q\d+|k)$/i.test(prev)) {
          rawTokens.pop()
          continue
        }
        break
      }
      let out = rawTokens.map(formatModelToken).join(' ').trim()
      if (out.length > 22) out = out.slice(0, 21) + '…'
      return out || '模型'
    }
    function currentModelOf(load) {
      if (!load || typeof load !== 'object') return null
      if (load.currentModel && typeof load.currentModel === 'object') return load.currentModel
      const list = Array.isArray(load.slots) ? load.slots : []
      if (!list.length) return null
      const busy = list.find((s) => Number(s.busy) > 0)
      const loading = list.find((s) => s.starting || s.loadState === 'loading')
      const ready = list.find((s) => s.ready || s.loadState === 'loaded')
      const s = busy || loading || ready || list[0]
      if (!s) return null
      const state = busy ? 'busy' : (loading ? 'loading' : (ready ? 'ready' : 'idle'))
      return { name: s.name || s.model || s.id || '', state, busy: Number(s.busy) || 0 }
    }
    function NpuSidebarTrailing(props) {
      const load = useLoad()
      const cm = currentModelOf(load)
      if (!cm) return null
      const state = String(cm.state || 'idle')
      const tone = loadTone(load)
      const ph = phaseOf(cm)
      const pct = load && typeof load.util === 'number' ? Math.max(0, Math.min(100, load.util)) : null
      const name = compactModelLabel(cm.name || '')
      const full = String(cm.name || '').trim()
      const wide = !!(props && props.wide)
      const busy = state === 'busy'
      const prefill = busy && ph.phase === 'prefill'
      const thinking = busy && ph.phase === 'thinking'
      const decode = busy && ph.phase === 'decode'
      const busyText = prefill
        ? ('预填充 ' + formatDur(ph.ms))
        : (thinking
          ? ('思考中' + (ph.tps > 0 ? ' ' + Math.round(ph.tps) + ' tok/s' : '') + (ph.tokens > 0 ? ' · ' + ph.tokens + ' tok' : ''))
          : (decode
            ? ('生成' + (ph.tps > 0 ? ' ' + Math.round(ph.tps) + ' tok/s' : '') + (ph.tokens > 0 ? ' · ' + ph.tokens + ' tok' : ''))
            : (pct != null ? '推理中 ' + Math.round(pct) + '%' : '推理中')))
      const stateText = state === 'loading' ? '装填中' : (busy ? busyText : (state === 'ready' ? '就绪' : '未加载'))
      const title = (full || name) + ' · ' + stateText
      if (!wide) {
        return h('span', {
          className: 'dnp-side-dot-rail', 'data-state': state, 'data-phase': ph.phase || undefined,
          'data-testid': 'dnp-sidebar-trail-dot', title, 'aria-hidden': 'true',
        })
      }
      const busyFill = pct != null ? Math.round(pct) : Math.round(Math.max(20, Math.min(90, 25 + (Number(load && load.busy) || 0) * 18)))
      const fillPct = (thinking || decode) ? Math.round(Math.max(10, Math.min(100, (ph.tps || 0) / 50 * 100))) : busyFill
      const tag = state === 'loading' ? (ph.ms > 0 ? ('装填 ' + formatDur(ph.ms)) : '装填中')
        : (busy
          ? (prefill ? ('预填充 ' + formatDur(ph.ms))
            : (thinking ? (ph.tps > 0 ? ('思考 ' + Math.round(ph.tps) + ' tok/s') : '思考中')
              : (decode ? (ph.tps > 0 ? ('生成 ' + Math.round(ph.tps) + ' tok/s') : '生成中') : (pct != null ? Math.round(pct) + '%' : '推理中'))))
          : (state === 'idle' ? '未加载' : ''))
      const active = state === 'loading' || busy
      return h('span', {
        className: 'dnp-side-tail', 'data-state': state,
        'data-phase': ph.phase || undefined,
        'data-heat': (busy && !ph.phase) ? tone.key : undefined,
        'data-testid': 'dnp-sidebar-trailing', title,
      },
        h('span', { className: 'dnp-side-dot', 'aria-hidden': 'true' }),
        active ? null : h('span', { className: 'dnp-side-name' }, name),
        tag ? h('span', { className: 'dnp-side-tag' }, tag) : null,
        (state === 'loading' || prefill)
          ? h('span', { className: 'dnp-side-bar is-indeterminate', 'aria-hidden': 'true' }, h('i', null))
          : (busy ? h('span', { className: 'dnp-side-bar', 'aria-hidden': 'true' }, h('i', { style: { width: fillPct + '%' } })) : null))
    }
    /**
     * 负载读取 hook：**独立于面板的 3 秒轮询**。
     *
     * 侧边栏是常驻渲染的，即使面板从没打开过，这个 hook 也在跑；
     * 因此这里刻意做到最省：
     *   - 2 秒一次（后端也有 2s 缓存，双保险）
     *   - 页面隐藏时不请求（沿用面板 visibilitychange 的做法）
     *   - 请求失败静默（负载显示坏掉不该弹错误）
     */
    /**
     * 1.9.114：负载采样从「每个消费者各起一个轮询」改成**单例存储**。
     *
     * 起因：启动页新增的实时遥测一开始直接调 useLoad()，于是面板树里多了
     * 一个 setInterval + 一个 visibilitychange 监听 —— 面板自己的 3 秒轮询被顶掉，
     * 「页面隐藏不轮询」那条回归当场变红。
     *
     * 现在的分工：
     *   - 侧边栏图标（useLoad）**主动**订阅：第一个订阅者起轮询，最后一个退订者收；
     *   - 面板遥测（useLoadPassive）**被动**订阅：只读已有数据，不起轮询、不注册监听。
     *
     * 侧边栏入口是常驻注册的（见 apply()），所以轮询一定有人在跑；
     * 万一宿主没渲染侧边栏，面板会如实显示「遥测未启动」，而不是自己偷偷再起一个。
     *
     * 注意声明顺序：loadStore 故意写在两个 hook **之后**。
     * useLoad 只在渲染期被调用，那时模块早已初始化完，不存在暂时性死区问题；
     * 而 load-monitor 的回归是按「useLoad 声明 → 侧边栏图标声明」这一段源码
     * 来断言隐藏时暂停轮询，存储必须落在这一段里才验得到。
     * （这段注释里不能出现那两个声明的原文，否则 indexOf 会先命中注释。）
     */

    /** 主动订阅（侧边栏用）：负责起轮询。 */
    function useLoad() {
      const [load, setLoad] = useState(() => loadStore.get())
      useEffect(() => loadStore.subscribe(setLoad, true), [])
      return load
    }

    /** 被动订阅（面板用）：只读存储，绝不自己起轮询或注册监听。 */
    function useLoadPassive() {
      const [, bump] = useState(0)
      useEffect(() => loadStore.subscribe(() => bump((n) => n + 1), false), [])
      return loadStore.get()
    }

    const loadStore = (() => {
      let value = null
      let seriesMap = {}
      let selectedGpuId = ''
      let started = false
      let timer = null
      let intervalMs = LOAD_POLL_MS
      let busy = false
      const subs = new Set()
      /** 第六轮 R6-UI-05：只有 own=true 的主动订阅者控制轮询/监听的启停；被动订阅不参与计数 */
      let owners = 0
      const isActive = (d) => {
        if (!d || typeof d !== 'object') return false
        if (d.currentModel && (d.currentModel.state === 'loading' || d.currentModel.state === 'busy')) return true
        if (Array.isArray(d.slots) && d.slots.some((s) => s && (s.state === 'loading' || s.state === 'busy' || s.starting || Number(s.busy) > 0))) return true
        return false
      }
      const setDelay = (nextDelay) => {
        if (!started || nextDelay === intervalMs) return
        intervalMs = nextDelay
        if (timer) { clearInterval(timer); timer = null }
        timer = setInterval(tick, intervalMs)
      }
      const tick = async () => {
        // owner 全部卸载后，即便残留的定时器回调被误触发也不再发请求
        if (!started || busy || document.hidden) return
        busy = true
        try {
          const r = await fetch(ROUTE + '/load', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          if (!r.ok) return
          const d = await r.json()
          if (d && d.ok !== false) {
            value = d
            const nextMap = { ...seriesMap }
            const pushPoint = (key, pt) => {
              const arr = (nextMap[key] || []).concat([pt])
              nextMap[key] = arr.length > TELE_CAP ? arr.slice(arr.length - TELE_CAP) : arr
            }
            const busyN = Number(d.busy) || 0
            const idleSample = d.source === 'idle'
            pushPoint('__default__', {
              util: idleSample ? null : numOrNull(d.util),
              vram: numOrNull(d.vramPct),
              temp: numOrNull(d.tempC),
              power: numOrNull(d.powerW),
              busy: busyN,
            })
            const gpus = normalizeGpuList(d.gpus)
            gpus.forEach((g) => {
              pushPoint(g.id, {
                util: numOrNull(g.util),
                vram: numOrNull(g.vramPct),
                temp: numOrNull(g.tempC),
                power: numOrNull(g.powerW),
                busy: busyN,
              })
            })
            seriesMap = nextMap
            setDelay(isActive(d) ? LOAD_ACTIVE_POLL_MS : LOAD_POLL_MS)
            Array.from(subs).forEach((fn) => { try { fn(d) } catch { /* 单个订阅者出错不影响其它 */ } })
          }
        } catch { /* 静默：负载不可用不影响使用 */ } finally { busy = false }
      }
      const onVis = () => { if (!document.hidden) tick() }
      return {
        get: () => value,
        getSeries: () => seriesMap,
        getSelectedGpuId: () => selectedGpuId,
        setSelectedGpuId: (id) => { selectedGpuId = String(id || '') },
        isRunning: () => started,
        /**
         * @param {(load:object)=>void} fn
         * @param {boolean} own  true = 允许由这个订阅者负责起/停轮询；false = 只读
         */
        subscribe(fn, own) {
          subs.add(fn)
          if (own) {
            owners += 1
            if (!started) {
              started = true
              intervalMs = LOAD_POLL_MS
              tick()
              timer = setInterval(tick, intervalMs)
              document.addEventListener('visibilitychange', onVis)
            }
          }
          return () => {
            subs.delete(fn)
            if (own) {
              owners = Math.max(0, owners - 1)
              if (owners === 0 && started) {
                started = false
                if (timer) { clearInterval(timer); timer = null }
                document.removeEventListener('visibilitychange', onVis)
              }
            }
          }
        },
      }
    })()
    /** 侧边栏图标：NPU 面板的入口 glyph，随负载变化 */
    function NpuSidebarGlyph(props) {
      const load = useLoad()
      return h(LoadRing, { load, size: (props && props.size) || 18 })
    }

    /* ------------------------------------- 实时遥测控制台（1.9.114） ----- */
    /**
     * 1.9.114：把后端早就算好、却只喂给侧边栏 18px 圆环的实时负载真正用起来 ——
     * 启动页顶部一整块「实时遥测」（瓦片 + 拓扑 + 曲线）。
     *
     * 三条硬约束，改之前先想清楚：
     *
     *   ① **颜色只用宿主 --dsw-* token**。深浅色由宿主的 ui-theme 偏好决定
     *      （默认就是 system，随本机系统走），面板不介入、也不自己存主题状态。
     *
     *   ② **曲线用内联 SVG，不用 canvas**。SVG 的 stroke 能直接写 var(--dsw-*)；
     *      canvas 必须先把 token 解析成 rgb 才画得出，那就得读 computedStyle，
     *      而面板测试工装的 document 替身没有这个 API —— 渲染会直接炸。
     *
     *   ③ **绝不编数字**。AMD NPU 没有公开利用率接口，后端如实给 util: null；
     *      这时显示「—」并写明原因，而不是画一条假的 0% 让人以为卡住了。
     */
    const TELE_CAP = 60
    const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
    /** 阈值分档：>hi 判红，>mid 判琥珀，其余判绿。空值一律中性（不猜）。 */
    const band = (v, hi, mid) => (v == null ? '' : v > hi ? 'fail' : v > mid ? 'warn' : 'ok')
    const LOAD_SOURCE_TEXT = {
      idle: '空闲',
      'busy-only': 'NPU 无公开利用率接口',
      'nvidia-smi': 'nvidia-smi',
      'gpu-counter': 'Windows GPU 计数器',
      'multi-gpu': '多卡实时采集',
    }

    function normalizeGpuList(raw) {
      if (!Array.isArray(raw) || !raw.length) return []
      const seen = new Set()
      return raw.map((g, i) => {
        if (!g) return null
        let uid = String(g.id || ('gpu-' + (g.index != null ? g.index : i)))
        if (seen.has(uid)) uid = uid + '-dup-' + i
        seen.add(uid)
        return uid === g.id ? g : { ...g, id: uid }
      }).filter(Boolean)
    }

    function useLoadSeriesMap() {
      return loadStore.getSeries()
    }

    /** 瓦片里的迷你趋势线。点数不足两个就不画；线条用 non-scaling-stroke 防止被拉粗。 */
    function Sparkline({ values, tone }) {
      const pts = (values || []).filter((v) => v != null)
      if (pts.length < 2) return null
      const W = 200
      const H = 26
      const max = Math.max.apply(null, pts)
      const min = Math.min.apply(null, pts)
      const span = (max - min) || 1
      const coords = pts.map((v, i) => [
        (i / (pts.length - 1)) * W,
        H - 3 - ((v - min) / span) * (H - 6),
      ])
      const d = coords.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
      const areaD = d + ' L' + W + ' ' + H + ' L0 ' + H + ' Z'
      return h('svg', { className: 'dnp-spark', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
        h('path', { className: 'dnp-spark-area', 'data-tone': tone || '', d: areaD }),
        h('path', { className: 'dnp-spark-line', 'data-tone': tone || '', vectorEffect: 'non-scaling-stroke', d }))
    }

    function TeleTile({ label, value, unit, note, tone, values, testid }) {
      const empty = value == null
      return h('div', { className: 'dnp-tile' + (empty ? ' is-empty-tile' : ''), 'data-tone': tone || '', 'data-testid': testid },
        h('div', { className: 'dnp-tile-head' },
          h('div', { className: 'dnp-tile-label' }, label),
          h('span', { className: 'dnp-tile-pip', 'data-tone': tone || '', 'aria-hidden': 'true' })),
        h('div', { className: 'dnp-tile-top' },
          h('span', { className: 'dnp-tile-val' + (empty ? ' is-empty' : '') }, empty ? '—' : value),
          empty ? null : h('span', { className: 'dnp-tile-unit' }, unit)),
        note ? h('div', { className: 'dnp-tile-note', title: note }, note) : null,
        h(Sparkline, { values: values || [], tone }))
    }

    /**
     * 实时曲线：利用率 + 显存两条线（带半透明面积填充与最新采样点脉动信标）。
     * X 轴定长 60 点，最新点永远贴右边。
     * 中间出现 null（NPU 无数据）时**断开**，不把缺口连成一条误导性的斜线。
     */
    function TeleChart({ series }) {
      const W = 900
      const H = 132
      const PAD = 10
      const n = series.length
      const xAt = (i) => W - ((n - 1 - i) / (TELE_CAP - 1)) * W
      const yAt = (v) => H - PAD - (Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2)
      const runs = (key) => {
        const out = []
        let cur = []
        series.forEach((s, i) => {
          const v = s[key]
          if (v == null) { if (cur.length) { out.push(cur); cur = [] } return }
          cur.push([xAt(i), yAt(v)])
        })
        if (cur.length) out.push(cur)
        return out
      }
      const pathOf = (pts) => pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
      const areaOf = (pts) => {
        const baseY = (H - PAD).toFixed(1)
        return pathOf(pts)
          + ' L' + pts[pts.length - 1][0].toFixed(1) + ' ' + baseY
          + ' L' + pts[0][0].toFixed(1) + ' ' + baseY + ' Z'
      }
      const grid = [0, 25, 50, 75, 100].map((g) => h('line', {
        key: 'g' + g, className: 'dnp-chart-grid', x1: 0, x2: W, y1: yAt(g), y2: yAt(g),
        vectorEffect: 'non-scaling-stroke',
      }))
      const lines = []
      const areas = []
      const dots = []
      ;[['util', 'is-util'], ['vram', 'is-vram']].forEach(([key, cls]) => {
        const keyRuns = runs(key)
        keyRuns.forEach((pts, k) => {
          if (pts.length < 2) return
          areas.push(h('path', { key: 'a-' + cls + '-' + k, className: 'dnp-chart-area ' + cls, d: areaOf(pts) }))
          lines.push(h('path', { key: cls + '-' + k, className: 'dnp-chart-line ' + cls, vectorEffect: 'non-scaling-stroke', d: pathOf(pts) }))
        })
        if (keyRuns.length) {
          const lastRun = keyRuns[keyRuns.length - 1]
          const lastPt = lastRun[lastRun.length - 1]
          const leftPct = Math.max(0, Math.min(100, (lastPt[0] / W) * 100))
          const topPct = Math.max(0, Math.min(100, (lastPt[1] / H) * 100))
          dots.push(h('span', { key: 'dot-' + key, className: 'dnp-chart-dot ' + cls, style: { left: leftPct.toFixed(2) + '%', top: topPct.toFixed(2) + '%' }, 'aria-hidden': 'true' }))
        }
      })
      return h('div', { className: 'dnp-chart-wrap' },
        h('div', { className: 'dnp-chart-yaxis', 'aria-hidden': 'true' },
          h('span', null, '100%'),
          h('span', null, '50%'),
          h('span', null, '0%')),
        h('div', { className: 'dnp-chart-stage' },
          h('svg', {
            className: 'dnp-chart', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none',
            role: 'img', 'aria-label': '最近 ' + n + ' 次采样的利用率与显存曲线',
          },
          h('defs', null,
            h('linearGradient', { id: 'dnp-grad-util', x1: '0', y1: '0', x2: '0', y2: '1' },
              h('stop', { offset: '0%', className: 'dnp-grad-stop-util-top' }),
              h('stop', { offset: '100%', className: 'dnp-grad-stop-zero' })),
            h('linearGradient', { id: 'dnp-grad-vram', x1: '0', y1: '0', x2: '0', y2: '1' },
              h('stop', { offset: '0%', className: 'dnp-grad-stop-vram-top' }),
              h('stop', { offset: '100%', className: 'dnp-grad-stop-zero' }))),
          grid, areas, lines),
          dots))
    }

    /** 拓扑：硬件 → 推理引擎（软件） → 模型槽位 → OpenAI 端点。实时区分硬件/软件/模型/端点状态与故障定位。 */
    function FlowRail({ nodes, live, summary }) {
      const linkStateOf = (a, b) => {
        if ((a && a.state === 'fail') || (b && b.state === 'fail')) return 'fail'
        if ((a && a.state === 'warn') || (b && b.state === 'warn')) return 'warn'
        if (live && a && b && (a.state === 'live' || b.state === 'live')) return 'live'
        if ((a && (a.state === 'ready' || a.state === 'live')) && (b && (b.state === 'ready' || b.state === 'live'))) return 'ready'
        return 'idle'
      }
      const out = []
      nodes.forEach((nd, i) => {
        if (i) {
          const ls = linkStateOf(nodes[i - 1], nd)
          out.push(h('span', {
            key: 'lk' + i,
            className: 'dnp-flow-link is-' + ls,
            'data-state': ls,
            'aria-hidden': 'true',
          },
          h('span', { className: 'dnp-flow-track' },
            h('i', { className: 'dnp-flow-beam' }),
            h('i', { className: 'dnp-flow-beam is-delay' })),
          ls === 'fail'
            ? h('span', { className: 'dnp-flow-fault', title: '链路中断' }, h(Icon, { name: 'close', size: 9 }))
            : h('span', { className: 'dnp-flow-arrow' }, h(Icon, { name: 'chevron', size: 11 }))))
        }
        const st = nd.state || (nd.on ? 'live' : 'idle')
        const clickable = typeof nd.onClick === 'function'
        const Tag = clickable ? 'button' : 'div'
        out.push(h(Tag, {
          key: 'nd' + i,
          type: clickable ? 'button' : undefined,
          className: 'dnp-flow-node is-' + st + (nd.on ? ' is-on' : '') + (clickable ? ' is-clickable' : ''),
          'data-state': st,
          'data-layer': nd.layerKey || '',
          'data-tone': nd.tone || '',
          'data-testid': nd.testid || undefined,
          title: nd.title || '',
          onClick: clickable ? nd.onClick : undefined,
        },
        h('div', { className: 'dnp-flow-top' },
          h('span', { className: 'dnp-flow-layer' },
            h('span', { className: 'dnp-flow-ico', 'aria-hidden': 'true' },
              h(Icon, { name: nd.icon || 'chip', size: 12 })),
            h('span', { className: 'dnp-flow-tag' }, nd.layer || '')),
          h('span', { className: 'dnp-flow-badge' },
            h('span', { className: 'dnp-flow-led', 'aria-hidden': 'true' }),
            nd.badge || '')),
        h('div', { className: 'dnp-flow-copy' },
          h('span', { className: 'dnp-flow-name' }, nd.label),
          h('span', { className: 'dnp-flow-sub' }, nd.sub))))
      })
      return h('div', { className: 'dnp-flow-wrap', 'data-testid': 'dnp-flow' },
        summary
          ? h('div', { className: 'dnp-flow-bar' },
            h('div', { className: 'dnp-flow-bar-left' },
              h('span', { className: 'dnp-flow-title' }, '实时链路诊断'),
              h('span', { className: 'dnp-flow-verdict is-' + (summary.tone || 'ready'), 'data-testid': 'dnp-flow-verdict' },
                h('span', { className: 'dnp-flow-verdict-dot', 'aria-hidden': 'true' }),
                summary.text)),
            summary.actionLabel && typeof summary.onAction === 'function'
              ? h('button', { type: 'button', className: 'dnp-flow-action', onClick: summary.onAction },
                summary.actionLabel,
                h(Icon, { name: 'chevron', size: 11 }))
              : h('span', { className: 'dnp-flow-legend' }, '硬件 · 软件 · 模型 · 端点'))
          : null,
        h('div', { className: 'dnp-flow' + (live ? ' is-live' : '') }, out))
    }

    /**
     * 3.0：英雄区左侧的实时负载仪表环（带外圈呼吸轨道与弹簧过渡弧）。
     * 数据与侧边栏同源（useLoadPassive 单例轮询）；拿不到指标时显示「—」，不画假的 0。
     */
    function HeroGauge({ view }) {
      const load = useLoadPassive()
      const util = load ? numOrNull(load.util) : null
      const vram = load ? numOrNull(load.vramPct) : null
      const value = util != null ? util : vram
      const label = util != null ? 'GPU' : vram != null ? 'VRAM' : 'LOAD'
      const hasVal = value != null
      const pct = hasVal ? Math.max(0, Math.min(100, value)) : 0
      const R = 42
      const C = Math.round(2 * Math.PI * R * 10) / 10
      const live = !!(view && (view.live || view.key === 'starting' || view.key === 'switching'))
      const tone = view && (view.tone === 'err' || view.tone === 'fail') ? 'fail'
        : hasVal && value > 90 ? 'fail'
          : hasVal && value > 70 ? 'warn'
            : live ? 'ok' : ''
      return h('div', { className: 'dnp-gauge' + (live ? ' is-live' : '') + (hasVal ? '' : ' is-empty'), 'data-testid': 'dnp-hero-gauge', 'data-tone': tone },
        h('svg', { viewBox: '0 0 104 104', 'aria-hidden': 'true' },
          h('circle', { className: 'orbit', cx: 52, cy: 52, r: 48 }),
          h('circle', { className: 'track', cx: 52, cy: 52, r: R }),
          hasVal ? h('circle', {
            className: 'arc', cx: 52, cy: 52, r: R,
            strokeDasharray: C,
            strokeDashoffset: C - (C * pct) / 100,
          }) : null),
        h('div', { className: 'dnp-gauge-center' },
          h('div', { className: 'dnp-gauge-num' }, hasVal ? String(Math.round(value)) : '—'),
          h('div', { className: 'dnp-gauge-unit' }, label + (hasVal ? ' %' : ''))))
    }

    /**
     * 3.0 首屏右侧实时遥测 HUD 卡片：大号仪表环 + 2×2 实时微指标格。
     * 只用 useLoadPassive() 做被动订阅，绝不自起轮询器；无数据时如实显示「—」。
     */
    function HeroHud({ view }) {
      const load = useLoadPassive()
      const vram = load ? numOrNull(load.vramPct) : null
      const temp = load ? numOrNull(load.tempC) : null
      const power = load ? numOrNull(load.powerW) : null
      const busyN = load ? (Number(load.busy) || 0) : null
      const live = !!(view && (view.live || view.key === 'starting' || view.key === 'switching'))
      const hudCell = (label, val, unit, tone) => h('div', { className: 'dnp-hud-cell', 'data-tone': tone || '' },
        h('span', { className: 'dnp-hud-cell-label' }, label),
        h('span', { className: 'dnp-hud-cell-val' + (val == null ? ' is-empty' : '') },
          val == null ? '—' : val,
          val != null && unit ? h('small', { className: 'dnp-hud-cell-unit' }, unit) : null))
      return h('aside', { className: 'hc-hud' + (live ? ' is-live' : ''), 'data-testid': 'dnp-hero-hud', 'aria-label': '实时硬件负载' },
        h('div', { className: 'hc-hud-head' },
          h('span', { className: 'hc-hud-title' }, '实时负载'),
          h(Pill, { tone: live ? 'ok' : 'neutral' }, live ? 'LIVE' : 'STANDBY')),
        h('div', { className: 'dnp-hud-gauge-wrap' }, h(HeroGauge, { view })),
        h('div', { className: 'dnp-hud-grid' },
          hudCell('显存', vram == null ? null : String(Math.round(vram)), '%', band(vram, 92, 80)),
          hudCell('温度', temp == null ? null : String(Math.round(temp)), '°C', band(temp, 85, 75)),
          hudCell('功耗', power == null ? null : String(Math.round(power)), 'W', ''),
          hudCell('并发', busyN == null ? null : String(busyN), '', busyN ? 'info' : '')))
    }
    function ConsoleCard({ view, slots, c, rt, backendId, embedded, scheduler, health, backends, conflict, goto }) {
      const load = useLoadPassive()
      const seriesMap = useLoadSeriesMap(load)
      const [selectedGpuId, setSelectedGpuIdState] = useState(() => loadStore.getSelectedGpuId())
      const setSelectedGpuId = (id) => {
        loadStore.setSelectedGpuId(id)
        setSelectedGpuIdState(id)
      }
      const rawGpuList = normalizeGpuList(load && load.gpus)
      const telePhysGpus = extractPhysGpus(health, backends)
      const rawComputeBase = String((c && c.computeBase) || '').trim().toLowerCase()
      const curBeLower = String(backendId || (c && c.backendPref) || '').trim().toLowerCase()
      const inferredBase = curBeLower.endsWith('-cuda') ? 'cuda'
        : ((curBeLower.endsWith('-rocm') || curBeLower.endsWith('-hip')) ? 'rocm'
          : (curBeLower.endsWith('-vulkan') ? 'vulkan'
            : (curBeLower.endsWith('-sycl') ? 'sycl' : '')))
      const effectiveBase = /^(vulkan|cuda|rocm)$/.test(rawComputeBase) ? rawComputeBase : inferredBase
      const prefGpuRaw = String((c && c.preferredGpu) || '').trim().toLowerCase()
      let gpuList = rawGpuList
      if (/^(vulkan|cuda|rocm)$/.test(effectiveBase)) {
        gpuList = gpuList.filter((g) => {
          if (!g) return false
          const matched = telePhysGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return evaluateGpuCompatibility(matched || g, effectiveBase, backends, telePhysGpus).compatible === true
        })
      } else if (effectiveBase === 'sycl') {
        gpuList = gpuList.filter((g) => {
          if (!g) return false
          const matched = telePhysGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return String((matched || g).vendor || '').toLowerCase() === 'intel'
        })
      }
      if (prefGpuRaw === 'cpu') {
        gpuList = []
      } else if (/^\d+(?:,\d+)*$/.test(prefGpuRaw)) {
        const allowIdx = new Set(prefGpuRaw.split(',').map((x) => x.trim()).filter(Boolean))
        gpuList = gpuList.filter((g) => g && (g.index == null || allowIdx.has(String(g.index))))
      }
      const activeGpu = gpuList.length
        ? (gpuList.find((g) => g.id === selectedGpuId) || gpuList.find((g) => g.source === 'nvidia-smi') || gpuList[0])
        : null
      const metric = activeGpu || load || null
      const series = (activeGpu && seriesMap[activeGpu.id]) ? seriesMap[activeGpu.id] : (seriesMap.__default__ || [])
      const npuOnly = !!(load && load.source === 'busy-only')
      const isIdleSample = !!(load && load.source === 'idle')
      const util = (!activeGpu && isIdleSample) ? null : (metric ? numOrNull(metric.util) : null)
      const vram = metric ? numOrNull(metric.vramPct) : null
      const temp = metric ? numOrNull(metric.tempC) : null
      const power = metric ? numOrNull(metric.powerW) : null
      const busyN = load ? (Number(load.busy) || 0) : null
      const noMetric = !!(load && load.available === false)
      const srcKey = activeGpu ? activeGpu.source : (load && load.source)
      const srcText = !load
        ? (loadStore.isRunning() ? '正在读取…' : '遥测未启动（侧边栏入口未渲染）')
        : noMetric ? (load.note || '当前框架没有可读的指标')
          : (LOAD_SOURCE_TEXT[srcKey] || srcKey || '未知来源')

      // 按真实数据源与显卡品牌给出准确的空值说明（区分空闲省电 / Windows 计数器 / NPU / 驱动未上报）
      const missingNote = (kind) => {
        if (!load) return '等待采样'
        if (isIdleSample) return '待机省电未采样'
        if (npuOnly) return 'NPU 无公开接口'
        if (srcKey === 'gpu-counter') {
          if (kind === 'vram') return '计数器未返回显存'
          if (kind === 'temp') return 'Windows 计数器不提供'
          if (kind === 'power') return 'Windows 计数器不提供'
        }
        if (srcKey === 'nvidia-smi') return '该显卡驱动未上报'
        return '当前设备未提供'
      }

      // 温层共享内存池（RAM Pool）指标，与统一分层运行池同源
      const budgets = scheduler && scheduler.budgets
      const pool = scheduler && scheduler.pool
      const ramTotalMB = budgets ? (Number(budgets.totalRamMB) || 0) : 0
      const ramFreeMB = budgets ? (Number(budgets.freeRamMB) || 0) : 0
      const ramUsedMB = ramTotalMB > 0 ? Math.max(0, ramTotalMB - ramFreeMB) : 0
      const warmUsedMB = pool && pool.warmUsedMB != null ? (Number(pool.warmUsedMB) || 0) : (budgets ? ramUsedMB : null)
      const warmBudgetMB = pool && Number(pool.warmBudgetMB) > 0
        ? Number(pool.warmBudgetMB)
        : (budgets && Number(budgets.ramBudgetMB) > 0 ? Number(budgets.ramBudgetMB) : (ramTotalMB > 0 ? ramTotalMB : null))
      const ramPct = (warmUsedMB != null && warmBudgetMB > 0)
        ? Math.min(100, Math.round((warmUsedMB / warmBudgetMB) * 1000) / 10)
        : null
      const ramHistRef = useRef([])
      if (ramPct != null) {
        const prev = ramHistRef.current
        if (!prev.length || prev[prev.length - 1] !== ramPct || prev.length < 2) {
          ramHistRef.current = prev.concat([ramPct]).slice(-TELE_CAP)
        }
      }
      const fmtRam = (mb) => {
        const n = Number(mb)
        if (!Number.isFinite(n) || n < 0) return '—'
        return n >= 1024 ? ((n / 1024).toFixed(1) + ' GB') : (Math.round(n) + ' MB')
      }

      const col = (key) => series.map((s) => s[key])
      const running = view.key === 'running' || view.key === 'warm'
      const paused = c && c.runtimeEnabled === false
      const loaded = slots.filter((x) => x && x.ready).length
      const loadingCount = slots.filter((x) => x && (x.starting || slotLoadState(x) === 'loading')).length
      const mode = modeOf(backendId)
      const port = rt.front
        ? rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
        : (c.runtimePort || c.actualPort || '—')

      // 四段实时链路诊断：硬件层 → 软件/引擎层 → 模型槽位 → OpenAI 端点
      const hItems = (health && Array.isArray(health.items)) ? health.items : []
      const hById = (id) => hItems.find((x) => x && x.id === id)
      const isFailItem = (it) => !!(it && (it.state === 'fail' || it.state === 'err'))
      const isWarnItem = (it) => !!(it && it.state === 'warn')
      const errSlots = slots.filter((x) => x && !x.ready && x.lastError && x.lastError.message)
      const oomSlot = errSlots.find((x) => Number(x.lastError.status) === 507 || /out of memory|\boom\b|cuda.*alloc|hip.*alloc|vulkan.*memory|显存不足/i.test(String(x.lastError.message || '')))
      const depSlot = errSlots.find((x) => !/tokenizer/i.test(String(x.lastError.message || '')) && /\bdll\b|cublas|cudart|rocblas|vulkan-1|not found|找不到/i.test(String(x.lastError.message || '')))
      const physGpus = extractPhysGpus(health, backends)
      const schedGpus = (scheduler && Array.isArray(scheduler.gpus)) ? scheduler.gpus : []
      const hwTag = resolveModelDeviceTag({
        backend: backendId,
        preferredGpu: c && c.preferredGpu,
        computeBase: c && c.computeBase,
        gpus: physGpus.length ? physGpus : schedGpus,
        physGpus,
        backends,
      })
      const hwLabel = (hwTag && hwTag.text) || (mode ? mode.device : '算力设备')
      const needNpu = backendId === 'flm' || backendId === 'amd-hybrid'
      const gpuHealth = hById('gpu')
      const npuHealth = hById('npu')
      const devHealth = hById('device')
      const hwFail = isFailItem(devHealth) ? devHealth : (needNpu && isFailItem(npuHealth) ? npuHealth : (isFailItem(gpuHealth) ? gpuHealth : null))
      const hwWarn = isWarnItem(devHealth) ? devHealth : (needNpu && isWarnItem(npuHealth) ? npuHealth : (isWarnItem(gpuHealth) ? gpuHealth : null))
      let hwState = running ? 'live' : 'ready'
      let hwBadge = running ? '运行中' : '正常'
      let hwSub = running
        ? ([util != null ? ('负载 ' + Math.round(util) + '%') : '', temp != null ? (Math.round(temp) + '°C') : ''].filter(Boolean).join(' · ') || '算力正常')
        : '设备与驱动就绪'
      if (oomSlot) {
        hwState = 'fail'; hwBadge = '显存不足'; hwSub = '显存分配失败 (OOM)'
      } else if (hwFail) {
        hwState = 'fail'; hwBadge = '硬件异常'; hwSub = hwFail.detail || '硬件探测异常'
      } else if (temp != null && temp > 85) {
        hwState = 'warn'; hwBadge = '高温告警'; hwSub = Math.round(temp) + '°C · 温度偏高'
      } else if (vram != null && vram > 92) {
        hwState = 'warn'; hwBadge = '显存吃紧'; hwSub = '显存 ' + Math.round(vram) + '% 接近上限'
      } else if (hwWarn) {
        hwState = 'warn'; hwBadge = '硬件提示'; hwSub = hwWarn.detail || '硬件状态待检查'
      }

      const bkList = (backends && Array.isArray(backends.list)) ? backends.list : []
      const bkEntry = bkList.find((b) => b && b.id === backendId)
      const bkMissing = !!(backendId && bkEntry && bkEntry.installed === false)
      const rtHealth = hById('runtime')
      const flmHealth = hById('flm')
      const hyHealth = hById('hybrid')
      const dataHealth = hById('dataRoot')
      const jobHealth = hById('job')
      const swFail = (backendId === 'flm' && isFailItem(flmHealth)) ? flmHealth : (isFailItem(dataHealth) ? dataHealth : (isFailItem(rtHealth) ? rtHealth : (isFailItem(jobHealth) ? jobHealth : null)))
      const swWarn = (backendId === 'flm' && isWarnItem(flmHealth)) ? flmHealth : ((backendId === 'amd-hybrid' && isWarnItem(hyHealth)) ? hyHealth : (isWarnItem(rtHealth) ? rtHealth : null))
      let swState = running ? 'live' : 'ready'
      let swBadge = running ? '运行中' : '就绪'
      let swSub = running ? (busyN > 0 ? ('推理中 · ' + busyN + ' 并发') : '引擎进程在线') : '按需调度待命'
      if (depSlot) {
        swState = 'fail'; swBadge = '缺依赖'; swSub = '缺少运行库或 DLL 组件'
      } else if (bkMissing) {
        swState = 'fail'; swBadge = '未安装'; swSub = (mode ? mode.short : backendId) + ' 运行时未安装'
      } else if (swFail) {
        swState = 'fail'; swBadge = '软件异常'; swSub = swFail.detail || '运行时环境异常'
      } else if (view.key === 'error' && !oomSlot) {
        swState = 'fail'; swBadge = '运行异常'; swSub = '最近一次推理进程报错'
      } else if (paused) {
        swState = 'warn'; swBadge = '已暂停'; swSub = '按需自动拉起已关闭'
      } else if (view.key === 'switching' || view.key === 'starting' || view.key === 'stopping') {
        swState = 'warn'
        swBadge = view.key === 'switching' ? '切换中' : (view.key === 'stopping' ? '停止中' : '启动中')
        swSub = '正在调度引擎进程'
      } else if (swWarn) {
        swState = 'warn'; swBadge = '软件提示'; swSub = swWarn.detail || '运行时待检查'
      }

      const modHealth = hById('models')
      let mdState = loaded > 0 ? 'live' : 'ready'
      let mdBadge = loaded > 0 ? '已加载' : '待命'
      let mdSub = loaded > 0 ? (loaded + ' / ' + slots.length + ' 运行中') : (slots.length + ' 个按需待命')
      if (errSlots.length > 0) {
        mdState = 'fail'; mdBadge = '加载失败'; mdSub = errSlots.length + ' 个模型加载异常'
      } else if (!slots.length) {
        mdState = 'warn'; mdBadge = '未挂载'; mdSub = '尚未挂载本地模型'
      } else if (loadingCount > 0) {
        mdState = 'warn'; mdBadge = '加载中'; mdSub = '正在载入 ' + loadingCount + ' 个模型'
      } else if (isWarnItem(modHealth)) {
        mdState = 'warn'; mdBadge = '文件缺失'; mdSub = modHealth.detail || '部分槽位模型缺失'
      }

      const portHealth = hById('port')
      const panelHealth = hById('panel')
      const epFail = isFailItem(portHealth) ? portHealth : (isFailItem(panelHealth) ? panelHealth : null)
      const epWarn = isWarnItem(portHealth) ? portHealth : null
      let epState = running ? 'live' : 'ready'
      let epBadge = busyN > 0 ? '处理中' : (running ? '在线' : '就绪')
      let epSub = busyN > 0 ? (busyN + ' 并发 · ' + port) : String(port)
      if (conflict) {
        epState = 'fail'; epBadge = '配置冲突'; epSub = '409 冲突，请刷新状态'
      } else if (epFail) {
        epState = 'fail'; epBadge = '端点异常'; epSub = epFail.detail || '端口或面板路由异常'
      } else if (paused) {
        epState = 'warn'; epBadge = '已暂停'; epSub = '暂停自动拉起 · ' + port
      } else if (epWarn) {
        epState = 'warn'; epBadge = '端口提示'; epSub = epWarn.detail || String(port)
      }

      const hwNode = {
        testid: 'dnp-flow-hw',
        layerKey: 'hw', layer: '硬件', icon: 'chip',
        label: hwLabel, sub: hwSub, state: hwState, badge: hwBadge,
        on: hwState === 'live', title: '硬件层：' + hwLabel + ' · ' + hwSub,
        onClick: (hwState === 'fail' || hwState === 'warn') && goto ? () => goto('diag') : null,
      }
      const swNode = {
        testid: 'dnp-flow-sw',
        layerKey: 'sw', layer: '软件', icon: 'cpu',
        label: mode ? (mode.short + ' 引擎') : '推理引擎', sub: swSub, state: swState, badge: swBadge,
        on: swState === 'live', title: '软件/引擎层：' + (mode ? mode.label : String(backendId || '')) + ' · ' + swSub,
        onClick: (swState === 'fail' || swState === 'warn') && goto ? () => goto(bkMissing ? 'models' : 'diag') : null,
      }
      const mdNode = {
        testid: 'dnp-flow-model',
        layerKey: 'model', layer: '模型', icon: 'layers',
        label: '模型槽位', sub: mdSub, state: mdState, badge: mdBadge,
        on: mdState === 'live', title: '模型层：' + mdSub,
        onClick: (mdState === 'fail' || mdState === 'warn') && goto ? () => goto(mdState === 'fail' ? 'diag' : 'models') : null,
      }
      const epNode = {
        testid: 'dnp-flow-api',
        layerKey: 'api', layer: '端点', icon: 'network',
        label: 'OpenAI 端点', sub: epSub, state: epState, badge: epBadge,
        on: epState === 'live', title: '服务端点：' + epSub,
        onClick: (epState === 'fail' || epState === 'warn') && goto ? () => goto('diag') : null,
      }
      const flowNodes = [hwNode, swNode, mdNode, epNode]
      const failNode = flowNodes.find((n) => n.state === 'fail')
      const warnNode = flowNodes.find((n) => n.state === 'warn')
      const flowSummary = failNode
        ? {
          tone: 'fail',
          text: (failNode.layerKey === 'hw' ? '硬件问题：' : failNode.layerKey === 'sw' ? '软件问题：' : (failNode.layer + '异常：')) + failNode.sub,
          actionLabel: (failNode.layerKey === 'sw' && bkMissing) ? '去安装引擎' : '查看诊断',
          onAction: goto ? () => goto((failNode.layerKey === 'sw' && bkMissing) ? 'models' : 'diag') : null,
        }
        : warnNode
          ? {
            tone: 'warn',
            text: (warnNode.layerKey === 'hw' ? '硬件提示：' : warnNode.layerKey === 'sw' ? '软件提示：' : (warnNode.layer + '提示：')) + warnNode.sub,
            actionLabel: goto ? '查看详情' : null,
            onAction: goto ? () => goto(warnNode.layerKey === 'model' ? 'models' : 'diag') : null,
          }
          : (busyN > 0
            ? { tone: 'live', text: '全链路畅通 · 正在处理 ' + busyN + ' 个推理请求' }
            : (running
              ? { tone: 'live', text: '全链路正常 · 硬件与软件运行中' }
              : { tone: 'ready', text: '全链路正常 · 硬件与软件按需就绪' }))

      const gpuStrip = gpuList.length >= 2
        ? h('div', { className: 'dnp-gpu-strip', 'data-testid': 'dnp-gpu-strip', role: 'tablist', 'aria-label': '显卡切换' },
          gpuList.map((g) => {
            const isAct = activeGpu && activeGpu.id === g.id
            const u = numOrNull(g.util)
            const v = numOrNull(g.vramPct)
            return h('button', {
              key: g.id, type: 'button', role: 'tab', 'aria-selected': !!isAct,
              className: 'dnp-gpu-chip' + (isAct ? ' is-active' : ''),
              'data-testid': 'dnp-gpu-chip-' + g.index,
              onClick: () => setSelectedGpuId(g.id),
            },
            h('span', { className: 'dnp-gpu-chip-id' }, 'GPU' + g.index),
            h('span', { className: 'dnp-gpu-chip-name' }, g.name),
            h('span', { className: 'dnp-gpu-chip-stat' },
              '利用率 ' + (u == null ? '—' : Math.round(u) + '%')),
            h('span', { className: 'dnp-gpu-chip-stat' },
              '显存 ' + (v == null ? '—' : Math.round(v) + '%')))
          }))
        : null

      const tilesBlock = h('div', { className: 'dnp-tele' },
        h(TeleTile, {
          testid: 'dnp-tile-util', label: '利用率', unit: '%',
          value: util == null ? null : String(Math.round(util)),
          note: util == null ? missingNote('util') : '',
          tone: util == null ? '' : (util > 90 ? 'fail' : util > 70 ? 'warn' : util > 35 ? 'ok' : 'info'),
          values: col('util'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-vram', label: '显存占用', unit: '%',
          value: vram == null ? null : String(Math.round(vram * 10) / 10),
          note: metric && metric.vramUsedMB != null && metric.vramTotalMB
            ? (Math.round(metric.vramUsedMB) + ' / ' + Math.round(metric.vramTotalMB) + ' MiB')
            : (vram == null ? missingNote('vram') : ''),
          tone: band(vram, 92, 80),
          values: col('vram'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-temp', label: '温度', unit: '°C',
          value: temp == null ? null : String(Math.round(temp)),
          note: temp == null ? missingNote('temp') : '',
          tone: band(temp, 85, 75),
          values: col('temp'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-power', label: '功耗', unit: 'W',
          value: power == null ? null : String(Math.round(power * 10) / 10),
          note: power == null ? missingNote('power') : '',
          tone: '',
          values: col('power'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-busy', label: '并发请求', unit: '',
          value: busyN == null ? null : String(busyN),
          note: busyN == null ? '暂无数据' : (busyN ? '正在处理' : '空闲'),
          tone: busyN ? 'info' : '',
          values: col('busy'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-ram', label: '内存池', unit: '%',
          value: ramPct == null ? null : String(Math.round(ramPct)),
          note: (warmUsedMB != null && warmBudgetMB > 0)
            ? (fmtRam(warmUsedMB) + ' / ' + fmtRam(warmBudgetMB))
            : '等待读取',
          tone: (ramPct == null || ramPct <= 0) ? '' : (ramPct > 90 ? 'fail' : ramPct > 75 ? 'warn' : 'info'),
          values: ramHistRef.current,
        }))

      const chartBlock = h('div', { className: 'hc-deck-chart' },
        h('div', { className: 'dnp-chart-head' },
          h('span', { className: 'dnp-chart-key is-util' }, h('i', null), '利用率 ',
            h('b', null, util == null ? '—' : Math.round(util) + '%')),
          h('span', { className: 'dnp-chart-key is-vram' }, h('i', null), '显存 ',
            h('b', null, vram == null ? '—' : Math.round(vram) + '%')),
          h('span', { className: 'hc-chart-samples' }, '最近 ' + series.length + ' 次采样')),
        series.length >= 2
          ? h(TeleChart, { series })
          : h('div', { className: 'dnp-chart-empty' }, '正在采集实时样本，首次读数到达后自动绘制双曲线。'))

      if (embedded) {
        return h('div', { className: 'hc-deck-console', 'data-testid': 'dnp-console-card', 'aria-label': '实时遥测控制台' },
          h('div', { className: 'hc-deck-flow-bar' },
            h(FlowRail, { nodes: flowNodes, live: running, summary: flowSummary })),
          h('div', { className: 'hc-deck-subhead' },
            h('div', { className: 'hc-deck-subhead-left' },
              h('span', { className: 'hc-deck-label' }, h(Icon, { name: 'pulse', size: 13 }), '实时遥测'),
              gpuStrip),
            h('div', { className: 'hc-card-side', 'data-testid': 'dnp-console-src' },
              '数据源：' + srcText + ' · 每 2 秒采样')),
          h('div', { className: 'hc-deck-bento' },
            tilesBlock,
            chartBlock))
      }

      return h('section', { className: 'hc-card', 'data-testid': 'dnp-console-card', 'aria-label': '实时遥测控制台' },
        h('div', { className: 'hc-card-head' },
          h('div', { className: 'hc-card-title' }, h(Icon, { name: 'pulse', size: 15 }), '实时遥测与管线'),
          h('div', { className: 'hc-card-side', 'data-testid': 'dnp-console-src' },
            '数据源：' + srcText + ' · 每 2 秒采样')),
        h('div', { className: 'hc-card-body' },
          gpuStrip,
          tilesBlock,
          h(FlowRail, { nodes: flowNodes, live: running }),
          chartBlock))
    }

    /* ------------------------------------------------------ pure utils --- */
    const modeOf = (id) => MODES.find((m) => m.id === id) || null
    /** 1.9.122：Strata 家族（三个变体 + 旧配置迁移别名） */
    const isStrataFramework = (id) => /^strata(?:-|$)/.test(String(id || ''))
    /** 1.9.123：框架 → 模型库分组（模型库随当前推理框架切换显示） */
    const frameworkFamilyOf = (id) => {
      const v = String(id || '').trim().toLowerCase()
      if (!v) return ''
      if (v === 'flm') return 'flm'
      if (v === 'amd-hybrid') return 'amd-hybrid'
      if (isStrataFramework(v)) return 'strata'
      if (v.startsWith('llamacpp')) return 'llamacpp'
      return ''
    }
    /**
     * 把任意形态的错误转成能读的一行文案。
     * 1.9.11：原来只认 `{message|reason}`，后端偶尔抛的是 `{code, detail}` 这类对象，
     * 或者 errors 数组里塞的是对象本身 → 界面出现「[object Object]」（用户截图）。
     * 现在多了两档兜底：常见字段名逐个试；再不行 JSON 化，绝不把对象原样拼进文案。
     */
    const errText = (e) => {
      if (e == null) return '请求失败'
      if (typeof e === 'string') return e || '请求失败'
      if (typeof e === 'number' || typeof e === 'boolean') return String(e)
      if (typeof e === 'object') {
        for (const k of ['message', 'reason', 'error', 'detail', 'msg', 'text']) {
          const v = e[k]
          if (typeof v === 'string' && v.trim()) return v.trim()
        }
        try {
          const s = JSON.stringify(e)
          // 空对象 / 只有内部字段时，宁可给通用文案，也别让用户看 "{}"
          return s && s !== '{}' && s !== '[]' ? s : '请求失败'
        } catch { return '请求失败' }
      }
      return String(e)
    }
    /** 框架 id → 面板上用的名字（错误提示里标明是哪个框架出错） */
    const updatesLabel = (id) => {
      const map = { flm: 'FastFlowLM', llamacpp: 'llama.cpp', all: '全部' }
      return map[String(id || '')] || String(id || '')
    }
    const pad2 = (n) => String(n).padStart(2, '0')
    const clockText = (ms) => {
      const d = new Date(Number(ms) || Date.now())
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
    }
    const sizeText = (n) => {
      const v = Number(n) || 0
      if (!v) return ''
      if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(1) + ' GB'
      return Math.round(v / 1024 / 1024) + ' MB'
    }
    const hubSizeText = (bytes) => {
      const v = Number(bytes) || 0
      if (!v) return '0 B'
      if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
      if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
      if (v >= 1024) return Math.round(v / 1024) + ' KB'
      return v + ' B'
    }
    /** OpenAI 兼容 Base URL：后端给什么用什么，只有缺 /v1 才补一次（1.3.2 去重语义） */
    function apiBaseOf(state) {
      const c = (state && state.config) || {}
      let base = String(c.apiUrl || '').replace(/\/+$/, '')
      if (!base) {
        const port = Number(c.runtimePort)
        const host = String(c.lanAddress || c.bindHost || '127.0.0.1')
        if (port) base = 'http://' + host + ':' + port
      }
      if (!base) return ''
      if (!/\/v1$/.test(base)) base += '/v1'
      return base
    }
    function modelsOf(state) {
      const raw = (state && state.models) || null
      /**
       * 1.9.18：**扁平数组也要补 backend**（这是「多模型加不进去 + 下拉框为空」的根因）。
       *
       * 用户实测：点「添加模型」报「未找到已安装的 GGUF 模型：
       * D:\LM_Studio_Models\mods\Hy-MT2-1.8B-Q8_0.gguf」，同时下拉框显示「请选择模型」。
       *
       * 后端 `svc.listModels()` 返回的 GGUF 项**没有 backend 字段**
       * （只有 file/path/name/sizeMB/quant/family/params）。旧实现在 `models` 是数组时
       * 直接 `return raw`，一个字段都不补 → 下游 `choicesFor` 的
       * `m.backend === 'llamacpp'` 全部落空 → 下拉框空 → 提交空 model → 报"未找到"。
       *
       * 现在两条数据路径（数组 / {flm,gguf}）产出的形状必须一致。
       */
      let list = []
      if (Array.isArray(raw)) {
        // 推断 backend 时要小心：扁平数组里**可能混着 FLM 项**。
        // GGUF 的特征是有 .gguf 文件名/路径，FLM 的特征是有 id 而没有 file。
        const infer = (m) => {
          if (!m || typeof m !== 'object') return { backend: 'llamacpp' }
          const fileish = String(m.file || m.path || '')
          if (/\.gguf$/i.test(fileish)) return { ...m, backend: 'llamacpp' }
          if (m.id && !fileish) return { ...m, backend: 'flm' }
          return { ...m, backend: 'llamacpp' }
        }
        list = raw.map((m) => (m && typeof m === 'object' && m.backend ? m : infer(m)))
      } else if (raw && typeof raw === 'object') {
        const flm = Array.isArray(raw.flm) ? raw.flm : []
        const gguf = Array.isArray(raw.gguf) ? raw.gguf : []
        const strata = Array.isArray(raw.strata) ? raw.strata : []
        const tts = Array.isArray(raw.tts) ? raw.tts : []
        list = [
          ...flm.map((m) => ({ ...m, backend: 'flm' })),
          ...gguf.map((m) => ({ ...m, backend: 'llamacpp' })),
          ...strata.map((m) => ({ ...m, backend: 'strata' })),
          ...tts.map((m) => ({ ...m, backend: 'onnx-tts', installed: true })),
        ]
      }
      // 兜底合并 state.tts.models，确保即便后端 models 是旧扁平数组也不会漏掉 TTS 模型
      const stateTts = (state && state.tts && Array.isArray(state.tts.models)) ? state.tts.models : []
      if (stateTts.length) {
        const seenTts = new Set(list.filter((m) => m && m.backend === 'onnx-tts').map((m) => String(m.id || m.path || m.name || '')))
        for (const tm of stateTts) {
          if (!tm) continue
          const tid = String(tm.id || tm.path || tm.name || '')
          if (tid && !seenTts.has(tid)) {
            seenTts.add(tid)
            list.push({ ...tm, backend: 'onnx-tts', installed: true })
          }
        }
      }
      const stateImgModels = (state && state.media && state.media.image && Array.isArray(state.media.image.models)) ? state.media.image.models : []
      if (stateImgModels.length) {
        const seenImg = new Set(list.filter((m) => m && m.backend === 'sd-image').map((m) => String(m.path || m.name || '')))
        for (const im of stateImgModels) {
          if (!im) continue
          const iid = String(im.path || im.name || '')
          if (iid && !seenImg.has(iid)) {
            seenImg.add(iid)
            list.push({ ...im, id: iid, backend: 'sd-image', installed: true })
          }
        }
      }
      const stateVidModels = (state && state.media && state.media.video && Array.isArray(state.media.video.models)) ? state.media.video.models : []
      if (stateVidModels.length) {
        const seenVid = new Set(list.filter((m) => m && m.backend === 'sd-video').map((m) => String(m.path || m.name || '')))
        for (const vm of stateVidModels) {
          if (!vm) continue
          const vid = String(vm.path || vm.name || '')
          if (vid && !seenVid.has(vid)) {
            seenVid.add(vid)
            list.push({ ...vm, id: vid, backend: 'sd-video', installed: true })
          }
        }
      }
      return list
    }
    function modelKey(m) {
      // 1.9.18：GGUF 的键优先用**文件名**，不要退到完整路径。
      // 用路径当 option.value 会同时造成两个问题：下拉框显示路径、
      // 以及后端按短名/路径匹配时对不上。
      if (m.backend === 'onnx-tts' || m.backend === 'sd-image' || m.backend === 'sd-video') return String(m.path || m.id || m.name || '')
      if (isStrataFramework(m.backend)) return String(m.path || m.file || m.id || m.name || '')
      if (m.backend === 'flm' || m.backend === 'amd-hybrid') return String(m.id || m.name || m.file || '')
      return String(m.file || m.name || m.path || '')
    }
    /**
     * 1.9.10：下拉框里**只显示模型名，不显示文件路径**。
     *
     * 用户反馈：GGUF 模型选择框里出现
     * `D:\LM_Studio_Models\mods\Hy-MT2-1.8B-Q8_0.gguf` 这样的完整路径，又长又没法看。
     * 原因是后端给的 gguf 项 `name` 字段本身就是路径（也有的是 `file` 字段带路径），
     * 直接拿来当 label 就会把整个绝对路径铺进选项。
     *
     * 展示层统一取「文件名主干」：去掉目录、去掉 `.gguf` 后缀。
     * 例：`D:\...\Hy-MT2-1.8B-Q8_0.gguf` → `Hy-MT2-1.8B-Q8_0`
     * 注意：只改**显示**，option.value 仍是 modelKey(m) 的完整路径（后端要靠它定位文件）。
     */
    const modelLeaf = (s) => {
      const raw = String(s == null ? '' : s).trim()
      if (!raw) return ''
      // 同时认 Windows 与 POSIX 分隔符
      const base = raw.split(/[\\/]/).pop() || raw
      return base.replace(/\.gguf$/i, '')
    }
    const modelName = (m) => {
      // 优先取明确的 name；但它常常就是路径，所以统一过一遍 modelLeaf
      const leaf = modelLeaf(m && (m.name || m.id))
      if (leaf) return leaf
      // 退回 file（GGUF 的真实文件名）
      const fromFile = modelLeaf(m && m.file)
      return fromFile || '模型'
    }
    function backendTitle(b) {
      const map = { flm: 'FLM · NPU', llamacpp: 'GGUF · llama.cpp', 'llamacpp-vulkan': 'GGUF · Vulkan', 'llamacpp-rocm': 'GGUF · ROCm', 'llamacpp-cuda': 'GGUF · CUDA', 'strata-cuda': 'GGUF · Strata CUDA', 'strata-hip': 'GGUF · Strata HIP', 'strata-sycl': 'GGUF · Strata SYCL', strata: 'GGUF · Strata', 'amd-hybrid': 'ONNX · AMD OGA', 'onnx-tts': 'ONNX · 语音克隆', 'sd-image': 'SD · 本地生图', 'sd-video': 'SD · 本地生视频' }
      return map[b] || String(b || '未知来源')
    }
    /* ---- 1.8.0 多显卡：设备号/厂商/显存 的展示小工具 ---- */
    function parseDeviceId(raw) {
      const text = String(raw == null ? '' : raw).trim()
      // HIP 是 ROCm 后端的实际前缀（--list-devices 报 `HIP0 ...`），必须一起认，
      // 否则 `HIP0 AMD ...` 会被当成纯名字，短名与设备号都取不到。
      const m = /^((?:Vulkan|CUDA|ROCm|HIP)\d+)\s*(.*)$/i.exec(text)
      if (!m) return { id: text, name: '' }
      return { id: m[1], name: m[2].trim() }
    }
    function vendorName(v) {
      const map = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel', qualcomm: 'Qualcomm' }
      return map[String(v || '').toLowerCase()] || (v ? String(v) : '未知厂商')
    }
    /**
     * GPU 显存的标准档位（MiB）。显卡容量只有这些规格，不会出现「15G」这种值。
     * 覆盖 NVIDIA/AMD/Intel 常见的消费级与数据中心配置。
     */
    const VRAM_STEPS_MB = Object.freeze([
      1024, 2048, 3072, 4096, 6144, 8192, 10240, 11264, 12288,
      16384, 20480, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072,
    ])

    /**
     * 把「观测到的显存」归一到标准容量档位（GB）。
     *
     * 为什么不能直接 `Math.round(mb / 1024)`（1.9.4 修的真实事故）：
     * 运行时读到的显存**不是标称容量**，会被三样东西吃掉一部分：
     *   1. ECC 校验区：Tesla 卡开 ECC 后固定占 1/16（16GB → 15360 MiB）；
     *   2. 驱动/固件保留区；
     *   3. 其它进程已占用。
     * 实测用户机器（Tesla T10，标称 16GB）：`--list-devices` 报 15359 MiB，
     * `Math.round(15359/1024)` = 15 → 界面写成「15G」，但**根本不存在 15G 的卡**。
     * 用户当场指出这个错误，要求不能再出现。
     *
     * 做法：取误差最小的标准档位，误差 ≤15% 才认同（ECC 6.25% + 保留区都在内）；
     * 误差过大说明是真的非标准容量，此时如实按观测值报，不硬套档位。
     */
    function vramCapacityGB(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return 0
      let best = 0
      let bestErr = Infinity
      for (const cap of VRAM_STEPS_MB) {
        const err = Math.abs(n - cap) / cap
        if (err < bestErr) { bestErr = err; best = cap }
      }
      if (bestErr <= 0.15) return Math.round(best / 1024)
      return Math.max(0, Math.round(n / 1024))
    }

    function vramText(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return '显存未知'
      if (n >= 8192) return '显存 ' + vramCapacityGB(n) + ' GB'
      return '显存约 ' + Math.round(n) + ' MB'
    }
    /**
     * 显卡厂商：先看名字 / 型号词，再看后端给的 vendor 字段。
     *
     * 1.9.80 起「凡是按卡列选项的地方」都走这一套，避免同一张卡在不同行出现
     * 带不带厂商前缀两种写法（用户截图：`Tesla T10 16G` vs `NVIDIA Tesla T10 16G`）。
     */
    const GPU_VENDOR_LABELS = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel', qualcomm: 'Qualcomm' }
    function gpuVendorTag(name, vendorHint) {
      const n = String(name || '')
      if (/^nvidia\b|tesla|quadro|geforce|\brtx\b|\bgtx\b/i.test(n)) return 'NVIDIA'
      if (/^amd\b|radeon|instinct|firepro/i.test(n)) return 'AMD'
      if (/^intel\b|^arc\b/i.test(n)) return 'Intel'
      return GPU_VENDOR_LABELS[String(vendorHint || '').trim().toLowerCase()] || ''
    }
    /** 去掉厂商前缀与商标符号；`Radeon` 是型号的一部分，保留（用户要求名字统一，不要求缩写）。 */
    function gpuModelText(name) {
      return String(name || '')
        .replace(/\(\s*(?:tm|r)\s*\)/gi, ' ')
        .replace(/[®™©]/g, ' ')
        .replace(/^(?:nvidia|amd|intel)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim()
    }
    /**
     * 面板里唯一的显卡文案：`AMD Radeon RX 9070 XT 16G` / `NVIDIA Tesla T10 16G`。
     *
     * 1.9.80 修「名称不统一」：绑定下拉有两条渲染路径各写各的名字——
     * 后端设备串那条会把 `Radeon` 去掉（`AMD RX 9070 XT 16G`），health 那条原样拼
     * （`0 AMD Radeon RX 9070 XT 16G`），而 `Tesla T10` 又不带厂商前缀。
     * 现在两条路径都调这里，只留一种写法：厂商前缀 + 官方型号 + 标称容量。
     *
     * 容量来自 `--list-devices` 的观测值（如 `(16304 MiB, 15419 MiB free)`），
     * **不是标称容量**：ECC 校验区、驱动保留区会吃掉一部分（实测 Tesla T10 标称
     * 16GB，ECC 开启时报 15359 MiB），所以必须经 `vramCapacityGB()` 归一，
     * 不能直接四舍五入成「15G」。没有显存信息就不带后缀，绝不猜。
     */
    function gpuDisplayLabel(g, opts) {
      const o = opts || {}
      if (!o.vramGB && !o.vramMB && g && g.canonicalName) return String(g.canonicalName)
      const name = String((g && (g.displayName || g.name)) || '')
      if (!name) return ''
      const vendor = gpuVendorTag(name, g && g.vendor)
      const model = gpuModelText(name)
      if (!model) return ''
      // 容量：显式给的优先，其次卡对象自带的（health 里是 vramGB，设备串是括号里的 MiB）
      const vramGBGiven = Number(o.vramGB) > 0 ? Number(o.vramGB) : (Number(g && g.vramGB) > 0 ? Number(g.vramGB) : 0)
      const vramMB = Number(o.vramMB) > 0 ? Number(o.vramMB) : (Number(g && g.vramMB) || 0)
      const vramGB = vramGBGiven > 0 ? Math.round(vramGBGiven) : vramCapacityGB(vramMB)
      // 型号里已经写了容量（如 `... 16GB`）就不再重复
      const cap = vramGB > 0 && !/\b\d+\s*G(?:B)?\b/i.test(model) ? ' ' + vramGB + 'G' : ''
      return ((vendor ? vendor + ' ' : '') + model + cap).trim()
    }
    /**
     * 按后端设备串（如 `CUDA0: Tesla T10`）定位对应的物理卡对象，
     * 供所有下拉框复用同一套 `GPU{n} · {规范名}（{设备id}）` 格式。
     */
    function findPhysGpuForDevice(bk, raw, physGpus) {
      const list = Array.isArray(physGpus) ? physGpus : []
      if (!list.length) return null
      const parsed = parseDeviceId(raw)
      const id = String(parsed.id || '')
      for (let i = 0; i < list.length; i++) {
        const g = list[i]
        if (!g || !Array.isArray(g.devices)) continue
        if (g.devices.some((d) => d && d.backend === bk && String(d.id || '') === id)) {
          return { gpu: g, index: g.index != null ? Number(g.index) : i }
        }
      }
      const rawVendor = gpuVendorTag(parsed.name || raw, '')
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
      const needle = norm(gpuModelText(parsed.name || raw))
      if (needle) {
        for (let i = 0; i < list.length; i++) {
          const g = list[i]
          if (!g) continue
          const gv = gpuVendorTag(g.canonicalName || g.displayName || g.name, g.vendor)
          if (rawVendor && gv && rawVendor !== gv) continue
          const gn = norm(gpuModelText(g.canonicalName || g.displayName || g.name))
          if (gn && (gn.includes(needle) || needle.includes(gn))) {
            return { gpu: g, index: g.index != null ? Number(g.index) : i }
          }
        }
      }
      if (rawVendor) {
        const sameVendor = []
        for (let i = 0; i < list.length; i++) {
          const g = list[i]
          if (!g) continue
          const gv = gpuVendorTag(g.canonicalName || g.displayName || g.name, g.vendor)
          if (gv === rawVendor) sameVendor.push({ gpu: g, index: g.index != null ? Number(g.index) : i })
        }
        if (sameVendor.length === 1) return sameVendor[0]
      }
      return null
    }
    /** 全 UI 统一的显卡下拉项格式：`GPU1 · NVIDIA Tesla T10 16G` 或 `GPU1 · NVIDIA Tesla T10 16G（CUDA0）` */
    function formatGpuOption(g, idx, backendDevId) {
      const gi = (g && g.index != null) ? Number(g.index) : idx
      const base = 'GPU' + gi + ' · ' + gpuDisplayLabel(g)
      return backendDevId ? (base + '（' + backendDevId + '）') : base
    }
    /**
     * ECC 标记：只有 NVIDIA 的数据中心卡才有 ECC。
     *
     * 1.9.80 修用户截图里的「9070 哪来的 ECC」：`eccSupported` 由后端按厂商写入，
     * AMD 卡恒为 null；但旧的界面回退逻辑（「本机只有一张支持 ECC 的卡就认它」）
     * 把 Tesla 的 ECC OFF 贴到了 AMD 的 Vulkan/ROCm 设备上。
     * 这里再加一道厂商闸门：推断不出 NVIDIA 就一律不显示。
     */
    function gpuEccTag(g) {
      if (!g) return ''
      const vendor = gpuVendorTag(g.displayName || g.name, g.vendor)
      if (vendor !== 'NVIDIA' || g.eccSupported !== true) return ''
      return g.eccEnabled ? 'ECC ON' : 'ECC OFF'
    }
    /**
     * 1.9.80：某个后端的设备串该显示什么 ECC 状态（'' = 不显示）。
     *
     * 旧实现对不上名字时的兜底是「本机只有一张支持 ECC 的卡就认它」，跨厂商也照贴，
     * 于是 AMD RX 9070 XT 的 Vulkan / ROCm 选项都多了 `· ECC OFF`。
     * 现在按三步取，每一步都先锁厂商：
     *   1. health 记的「设备号 → 物理卡」（`gpu.devices`）精确命中——面板后端
     *      在 mapInventory 里已经算好了，这是最可靠的一步；
     *   2. 同名厂商的卡名 / displayName 比对；
     *   3. 只剩一张 ECC 卡、且和设备推断出的厂商一致才认（兼容 WMI 报 Tesla T4、
     *      nvidia-smi 报 Tesla T10 这种同厂商改名）。
     */
    function eccTagOf(backend, raw, gpus) {
      const parsed = parseDeviceId(raw)
      const devName = String(parsed.name || '').replace(/\([^)]*\)/g, ' ')
      const devVendor = gpuVendorTag(devName)
      // 物理卡列表由调用方从 health 里取：这一层是模块作用域，拿不到组件里的 health。
      const cards = (Array.isArray(gpus) ? gpus : []).filter((g) => g && !g.virtual)
      // 1) 设备号精确对：这张设备挂在哪张物理卡上
      if (parsed.id) {
        for (const g of cards) {
          const list = Array.isArray(g.devices) ? g.devices : []
          if (list.some((d) => d && d.backend === backend && String(d.id) === String(parsed.id))) return gpuEccTag(g)
        }
      }
      // 2) 卡名比对：只和同厂商的卡比，AMD 的设备不会去对 Tesla 的名字
      const norm = (s) => String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()
      const dn = norm(devName)
      if (dn && devVendor) {
        for (const g of cards) {
          const gn = norm(g.displayName || g.name)
          if (!gn || gpuVendorTag(gn, g.vendor) !== devVendor) continue
          if (dn.includes(gn) || gn.includes(dn)) return gpuEccTag(g)
        }
      }
      // 3) 同厂商只剩一张 ECC 卡才兜底认
      const eccCards = cards.filter((g) => gpuEccTag(g) !== '')
      if (eccCards.length === 1 && devVendor === 'NVIDIA') return gpuEccTag(eccCards[0])
      return ''
    }
    function deviceShortName(raw) {
      const parsed = parseDeviceId(raw)
      let name = String(parsed.name || '')
      if (!name) return parsed.id || ''
      // 从名字尾部摘掉 `(16304 MiB, 15419 MiB free)` 这类括号，容量单独算
      const free = /\(\s*([\d.]+)\s*MiB\s*(?:,\s*([\d.]+)\s*MiB\s*free)?\s*\)/i.exec(name)
      if (free) name = name.slice(0, free.index).trim()
      const vramMB = free ? Number(free[1]) : 0
      // 归一到标准档位再显示：15359 MiB → 16G（不是 15G）
      return gpuDisplayLabel({ name }, { vramMB }) || parsed.id
    }
    function modelMeta(m) {
      const bits = []
      if (m.backend === 'flm') {
        if (m.size) bits.push(sizeText(m.size))
        if (m.ctx) bits.push('上下文 ' + m.ctx)
        const labels = Array.isArray(m.labels) ? m.labels.filter(Boolean) : []
        if (labels.length) bits.push(labels.join(' / '))
      } else if (isStrataFramework(m.backend)) {
        bits.push(m.format || 'Strata')
        if (m.sizeMB) bits.push(m.sizeMB + ' MB')
      } else if (m.backend === 'amd-hybrid') {
        bits.push(m.path || 'ONNX 模型包')
      } else {
        if (m.sizeMB) bits.push(m.sizeMB + ' MB')
        if (m.quant) bits.push(m.quant)
        if (m.params) bits.push('参数 ' + m.params)
        if (m.family) bits.push(m.family)
      }
      return bits.join(' · ')
    }
    function modelSource(m) {
      if (m.backend === 'flm') return 'FLM · Mods/FLM'
      if (m.backend === 'amd-hybrid') return 'OGA · 设置里的 ONNX 模型包'
      if (isStrataFramework(m.backend)) return '模型目录 · ' + (m.source || 'Mods/Strata')
      const p = String(m.path || '')
      const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
      return 'GGUF · ' + (i > 0 ? p.slice(0, i) : 'mods')
    }
    const optionOf = (inference, id) => (((inference || {}).options || []).find((o) => o.id === id)) || {}
    /** 1.9.0：结构化硬件清单（后端 detectHardware() 原样下发的 backends.hardware） */
    function hardwareOf(state) {
      const hw = (state && state.backends && state.backends.hardware) || null
      if (!hw || typeof hw !== 'object') return { available: false, npus: [], gpus: [], known: false }
      return {
        available: hw.available === true,
        npus: Array.isArray(hw.npus) ? hw.npus.filter((x) => x && typeof x === 'object') : [],
        gpus: Array.isArray(hw.gpus) ? hw.gpus.filter((x) => x && typeof x === 'object') : [],
        known: true,
      }
    }
    /** health 里那条 npu 自检项（老后端只有这条能用） */
    function npuHealthItem(state) {
      const items = ((state && state.health && state.health.items) || [])
      return items.find((x) => x && x.id === 'npu') || null
    }
    /**
     * 本机到底有没有 NPU —— 决定是否把 flm / amd-hybrid 两个框架藏掉。
     *
     * 降级顺序（从最可信到最不可信）：
     *   1. state.backends.hardware.npus —— 结构化清单，后端 detectHardware() 的结果。
     *      非空即「有」（顺带认 vendor 是 amd 的，用户问的就是 AMD NPU）；空数组即「无」。
     *      hardware 为 null/缺字段时**不能**直接判无，落到第 2 步。
     *   2. state.health.items 里 id === 'npu' 的自检项：
     *        - state === 'ok' 且有 detail  → 有；
     *        - state === 'warn' 且 detail 含「未探测到 NPU」→ 无；
     *        - 其它（探测失败、字段缺失）  → 不确定。
     *   3. 都不确定时返回 true（**不隐藏**）：宁可按老行为显示，也不能把一台真有 NPU 的机器
     *      的框架藏起来 —— 藏错了用户连入口都找不到，比多显示两个用不了的选项更糟。
     *
     * @param {object|null} state GET state 的响应
     * @returns {boolean} true = 有 NPU（或不确定，按有处理）
     */
    function hasNpu(state) {
      if (!state) return true
      const hw = hardwareOf(state)
      // 1) 结构化清单优先：npus 非空 → 有；明确给了空数组且探测本身没失败 → 无
      if (hw.known && hw.available) {
        if (hw.npus.length > 0) return true
        return false
      }
      // 2) 退回 health 的 npu 项（1.9.0 之前的老后端只有这条）
      const item = npuHealthItem(state)
      if (item) {
        const detail = String(item.detail || '')
        if (item.state === 'ok' && detail) return true
        if (item.state === 'warn' && /未探测到\s*NPU/i.test(detail)) return false
        if (item.state === 'fail') return true // 探测失败 ≠ 没有：按不确定处理，照常显示
      }
      // 3) 全都不确定：不隐藏
      return true
    }
    function backendsOf(state) {
      const b = (state && state.backends) || null
      if (!b) return { list: [], devices: [], skipped: [], chosen: null, download: null }
      const list = Array.isArray(b.list) ? b.list : Array.isArray(b.backends) ? b.backends : []
      return {
        list,
        devices: Array.isArray(b.devices) ? b.devices : [],
        skipped: Array.isArray(b.skipped) ? b.skipped : [],
        chosen: b.chosen || null,
        download: b.download || null,
        /**
         * 1.9.79：**Strata 的探测结果也要带出来**。
         * 它是外部托管框架，没有 `backends.list` 条目（那张表只登记插件能下载的运行时），
         * 状态/版本/路径全在 `backends.strata` 里。漏掉这一行，「推理运行时」就永远显示
         * 「未安装」——用户反馈的「推理运行时还是没有 strata 框架」有一半是这个原因。
         */
        strata: b.strata || null,
        hardware: b.hardware || null,
        deviceInventory: b.deviceInventory || null,
      }
    }
    /** 兼容真实后端 { inventory: [{backend, devices, error}] } 与扁平映射 { [bk]: {devices, error} } */
    function inventoryForBackend(backends, bk) {
      if (!backends || !bk) return null
      const di = backends.deviceInventory
      if (di && Array.isArray(di.inventory)) {
        const hit = di.inventory.find((x) => x && (x.backend === bk || x.id === bk))
        if (hit) return hit
      }
      if (di && typeof di === 'object' && di[bk] && typeof di[bk] === 'object') return di[bk]
      const list = Array.isArray(backends.list) ? backends.list : []
      return list.find((x) => x && x.id === bk) || null
    }
    function healthOf(state) {
      const raw = (state && state.health) || {}
      const items = Array.isArray(raw.items) ? raw.items : []
      // 1.9.12：`skipped` = 「本机没有这项能力」/「不适用」，不是问题，**不进「需注意」**。
      // 用户要求的「应该匹配设备实际情况，哪些显示哪些不显示」就落在这里：
      // 无 NPU 的机器上「未探测到 NPU」「FLM 可执行文件」不再占着黄框，
      // 但仍如实列在「展开全部」里（不隐藏事实，只是不报警）。
      const bad = items.filter((x) => x && typeof x === 'object' && x.state !== 'ok' && x.state !== 'skipped')
      const skipped = items.filter((x) => x && typeof x === 'object' && x.state === 'skipped')
      return { items, total: items.length, bad, skipped, ok: items.length - bad.length, at: raw.generatedAt || '' }
    }
    /** state 值域：ok / warn / fail；未知值不当 fail（当成"待确认"的 warn 展示，不算失败） */
    function healthTone(state) {
      if (state === 'fail') return 'err'
      if (state === 'warn') return 'warn'
      if (state === 'ok') return 'ok'
      return 'neutral'
    }
    function runtimeOf(state) {
      const rt = (state && (state.runtime || state.status)) || {}
      const slots = Array.isArray(rt.slots) ? rt.slots : []
      return {
        front: String(rt.front || ''),
        slots,
        switching: !!rt.switching,
        busyGlobal: Number(rt.busyGlobal) || 0,
        runtimeEnabled: rt.runtimeEnabled !== false,
        jobObject: !!rt.jobObject,
        /**
         * 1.9.104：router 概要。**引擎在跑但一个模型都没加载**是真实存在的状态
         * （懒加载 + llama.cpp 空闲清理），前端要能把它和「未运行」区分开。
         */
        routers: Array.isArray(rt.routers) ? rt.routers : [],
      }
    }
    /**
     * 1.9.104：槽位状态文案以**后端探测到的真实加载状态**为准。
     *
     * 用户原话：「别点击运行实际没运行，或者已经掉了但还显示运行中，
     * 实际没有模型加载但前端还显示模型加载绿灯」。
     *
     * loadState（后端每 2 秒问一次 router 的 /v1/models 得来）：
     *   loaded   → 真的能服务（绿）
     *   loading  → 模型正在加载（黄，转圈）
     *   unloaded → 引擎在、这个模型没加载（灰，下次请求会懒加载）
     *   unknown  → 刚启动还没探测过（退回 ready 缓存，避免闪一下灰）
     */
    const slotLoadState = (s) => String((s && s.loadState) || '')
    const slotStateText = (s) => !s ? '未知'
      : s.starting ? '正在加载'
        : slotLoadState(s) === 'loading' ? '模型加载中'
          : s.ready ? '已就绪'
            : slotLoadState(s) === 'unloaded' ? '未加载'
              : s.running ? '引擎运行中'
                : '待命中'
    const slotTone = (s) => !s ? 'idle'
      : s.starting ? 'warn'
        : slotLoadState(s) === 'loading' ? 'warn'
          : s.ready ? 'ok'
            : slotLoadState(s) === 'unloaded' ? 'idle'
              : s.running ? 'warn'
                : 'idle'
    function updatesOf(state) {
      const u = (state && state.updates) || {}
      // 运行时更新卡里的 Strata 可用性由后端检查最新 Release 后下发；未知/缺失一律视为无可用更新。
      const st = (u.strata && typeof u.strata === 'object') ? u.strata : null
      const strata = st ? {
        installed: st.installed === true,
        current: String(st.current || ''),
        latest: String(st.latest || ''),
        controlBuild: String(st.controlBuild || ''),
        engineVersion: String(st.engineVersion || ''),
        engineOutdated: st.engineOutdated === true,
        available: st.available === true,
        checked: st.checked === true,
        checkedAt: Number(st.checkedAt) || 0,
        error: String(st.error || ''),
      } : null
      const sdRaw = (u.sd && typeof u.sd === 'object') ? u.sd : null
      const sd = sdRaw ? {
        installed: sdRaw.installed === true,
        variant: String(sdRaw.variant || ''),
        current: String(sdRaw.current || ''),
        latest: String(sdRaw.latest || ''),
        available: sdRaw.available === true,
        checked: sdRaw.checked === true,
        checkedAt: Number(sdRaw.checkedAt) || 0,
        error: String(sdRaw.error || ''),
      } : null
      const ttsRaw = (u.tts && typeof u.tts === 'object') ? u.tts : null
      const tts = ttsRaw ? {
        installed: ttsRaw.installed === true,
        current: String(ttsRaw.current || ''),
        latest: String(ttsRaw.latest || ''),
        available: ttsRaw.available === true,
        checked: ttsRaw.checked === true,
        checkedAt: Number(ttsRaw.checkedAt) || 0,
        error: String(ttsRaw.error || ''),
      } : null
      return {
        items: Array.isArray(u.items) ? u.items : [],
        errors: Array.isArray(u.errors) ? u.errors.filter(Boolean) : [],
        checking: !!u.checking,
        checkedAt: Number(u.checkedAt) || 0,
        mirror: String(u.mirror || ''),
        progress: u.progress || null,
        strata,
        sd,
        tts,
      }
    }
    function startupArgsOf(state) {
      const a = (state && state.startupArgs) || {}
      return {
        file: String(a.file || ''),
        exists: !!a.exists,
        entries: Array.isArray(a.entries) ? a.entries : [],
        defaults: Array.isArray(a.defaults) ? a.defaults : [],
        errors: Array.isArray(a.errors) ? a.errors.filter(Boolean) : [],
        // Strata 的启动参数由模型调用表槽位 + 全局设置生成，不在 startup-args.json 模板里；
        // 后端随 startupArgs 下发只读摘要，这里不能丢掉否则诊断卡只剩 flm / llama.cpp。
        strata: Array.isArray(a.strata) ? a.strata.filter((x) => x && typeof x === 'object') : [],
      }
    }
    function securityOf(state) {
      const c = (state && state.config) || {}
      const exposure = c.exposure || (state && state.security && state.security.exposure) || {}
      return {
        exposure,
        lanOpen: exposure.lanOpen === true,
        lanNoAuth: exposure.lanNoAuth === true,
        hasToken: c.hasApiToken === true || exposure.hasToken === true,
        tokenWeak: exposure.tokenWeak === true,
        tokenHint: String(c.tokenHint || (state && state.security && state.security.tokenHint) || ''),
        configFile: String(c.configFile || ''),
        configDrift: Array.isArray((state || {}).configDrift) ? (state || {}).configDrift.filter(Boolean) : [],
      }
    }
    /** 运行态（含 20s 覆盖层）：把"刚点亮"的槽位当成 ready，直到覆盖层过期或被停止清空 */
    /**
     * 1.9.17：给运行视图加 `stage` —— 状态灯的**唯一数据源**。
     *
     * 用户要的是「启动推理后状态灯显示当前进度：加载框架什么颜色，加载模型什么颜色，
     * 直到开始运行什么颜色，停止推理后熄灭；异常状态是什么颜色」。
     * 原来只有 key/tone/text，界面只能笼统显示"模型加载中"，分不清是在拉框架
     * 还是在加载模型——而这两个阶段耗时差别很大，用户需要知道卡在哪一步。
     *
     * stage 取值：loading(读状态) / pulling(拉框架) / loading-model(加载模型) /
     *             ready(就绪) / stopping(停止中) / error(异常) / idle(熄灭)
     */
    /**
     * 2.0.1 修复：Strata 新版下载行是 "downloading the engine for inkling2 0.1.83: 60%"，
     * 而后端 strataUpdateProgress 旧正则只认 "downloading engine ..."，于是 phaseLabel/percent
     * 永远停在「读取签名更新源」、界面看起来像 50% 卡死。最新 line 仍是真实的，
     * 这里从 line 兜底解析出阶段和百分比（后端解析器同步修复，双保险）。
     */
    function strataUpdateDisplay(st) {
      if (!st || typeof st !== 'object') return { running: false, label: '', percent: null, stage: '', error: '' }
      const valid = (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null
      let percent = valid(st.percent)
      let stage = String(st.phaseLabel || '')
      const m = String(st.line || '').match(/^downloading\s+(?:the\s+)?(engine|Control)\s+(.+?)\s*:\s*(\d+)%\s*$/i)
      if (m) {
        percent = valid(Number(m[3]))
        const target = String(m[2]).replace(/^for\s+/i, '')
        stage = '下载 ' + (/^engine$/i.test(m[1]) ? '引擎' : 'Control') + ' ' + target + '：' + percent + '%'
      }
      const error = st.state === 'error' ? String(st.error || st.reason || '') : ''
      return { running: st.state === 'running', label: stage, percent, stage, error }
    }
    function runtimeView(state, overlay) {
      if (!state) return { key: 'loading', stage: 'loading', text: '正在读取状态', tone: '', live: false }
      const rt = runtimeOf(state)
      const inf = state.inference || {}
      // 异常优先：引擎报错时不能显示"未运行"，否则用户以为一切正常
      /**
       * 1.9.79 修：这里原来判 `s.error || s.failed === true`，但 `status()` 从来
       * 不产出这两个字段（它给的是 `lastError`）—— 所以这个分支是**死代码**，
       * 异常态灯从来没亮过：模型 500、连不上上游，界面照样一片绿。
       * 现在按 `lastError` 判，且只认 5xx / 连接失败（4xx 是请求本身的问题，
       * 不该把整个运行视图打成异常）。
       */
      const errSlot = rt.slots.find((s) => s && (s.error || s.failed === true
        || (s.lastError && Number(s.lastError.status) >= 500)))
      if (errSlot) {
        const le = errSlot.lastError
        const why = errSlot.error
          ? String(errSlot.error)
          : (le ? ((le.status || '') + ' ' + (le.message || '')).trim() : '')
        return {
          key: 'error', stage: 'error', tone: 'fail', live: false,
          text: '上游请求失败' + (why ? '：' + why.slice(0, 60) : ''),
        }
      }
      if (inf.stopping || rt.stopping) return { key: 'stopping', stage: 'stopping', text: '正在停止', tone: 'warn', live: false }
      if (rt.switching || inf.switching) return { key: 'switching', stage: 'pulling', text: '正在切换框架', tone: 'warn', live: false }
      if (rt.slots.some((s) => s && s.starting)) {
        // 框架已出包但模型权重还没加载完 → 阶段要分开，用户才知道卡在哪
        const pulling = rt.slots.some((s) => s && s.starting && (s.phase === 'runtime' || s.downloading))
        return {
          key: 'starting', stage: pulling ? 'pulling' : 'loading-model',
          text: pulling ? '正在准备运行时' : '正在加载模型', tone: 'warn', live: false,
        }
      }
      /**
       * 1.9.104：模型级加载中（router 懒加载时从这里开始）。
       * 比原来的「starting」更细：starting 是插件在 ensure，loadState=loading 是
       * llama.cpp 真在往显存里灌权重 —— 后者才是用户要等的那几十秒。
       */
      if (rt.slots.some((s) => s && !s.starting && slotLoadState(s) === 'loading')) {
        return { key: 'starting', stage: 'loading-model', text: '模型加载中', tone: 'warn', live: false }
      }
      const liveIds = overlay && overlay.until > Date.now() && Array.isArray(overlay.ids) ? overlay.ids : []
      const live = rt.slots.filter((s) => s && (s.ready === true || liveIds.indexOf(s.id) >= 0))
      if (live.length) return { key: 'running', stage: 'ready', text: '推理已就绪', tone: 'ok', live: true }
      /**
       * 引擎在跑、但一个模型都没加载（懒加载的正常状态，或者刚被 llama.cpp 清理）。
       * 这一格以前会写成「推理已就绪」（s.ready 缓存骗人），用户点开划线却要等几十秒。
       */
      const engineUp = rt.slots.some((s) => s && s.running)
        || rt.routers.some((r) => r && r.ready)
      if (engineUp) return { key: 'warm', stage: 'loading-model', text: '引擎已启动 · 模型未加载', tone: 'warn', live: false }
      return { key: 'idle', stage: 'idle', text: '待命中', tone: 'idle', live: false }
    }
    function selectionFrom(state) {
      const c = (state && state.config) || {}
      const inf = (state && state.inference) || {}
      const selected = modeOf(c.backendPref) ? c.backendPref : modeOf(inf.selected) ? inf.selected : ''
      const picks = { ...(c.pinned || {}) }
      // 1.9.15：把**配置里的所有槽位**也作为 picks 的兜底来源（原来只读运行中的 slots）。
      // 「保存并切换」只写配置、不加载模型，`runtime.slots` 那时是空的，
      // 一旦 `config.pinned` 因任何原因没带上这个后端，`picks[selected]` 就是空 →
      // 下拉框匹配不到 option，浏览器显示第一个「请选择模型」。
      // 配置槽位是权威的（后端就是这么存的），用它兜底比依赖运行态稳。
      for (const s of (c.slots || [])) {
        if (s && s.backend && s.model && !picks[s.backend]) picks[s.backend] = s.model
      }
      // 已启用槽位里的模型是"真实在跑的"，pinned 缺省时用它兜底
      const rt = runtimeOf(state)
      for (const s of rt.slots) if (s && s.backend && s.model && !picks[s.backend]) picks[s.backend] = s.model
      return { selected, picks }
    }
    function settingsFrom(config) {
      const c = config || {}
      return {
        displayName: c.displayName || '',
        dataRoot: c.dataRoot || '',
        runtimePaths: Object.fromEntries(RUNTIME_PATH_IDS.map((id) => [id, ((c.runtimePaths || {})[id]) || ''])),
        // 1.9.78：Strata 的路径与启动参数（它不归插件下载，所以不在 RUNTIME_IDS 里）
        strataExe: c.strataExe || '',
        strataStartTimeoutSec: String(c.strataStartTimeoutSec == null ? 14400 : c.strataStartTimeoutSec),
        strataDataDir: c.strataDataDir || '',
        // 1.9.79：框架更新下载镜像（后端一直支持 updateMirror，前端此前没有入口）
        updateMirror: c.updateMirror || '',
        oga: {
          pythonExe: (c.oga || {}).pythonExe || '',
          sdkRoot: (c.oga || {}).sdkRoot || '',
          modelDir: (c.oga || {}).modelDir || '',
        },
        deviceBinding: Object.fromEntries(DEVICE_BINDING_BACKENDS.map((id) => [id, ((c.deviceBinding || {})[id]) || ''])),
        /**
         * 1.9.82：懒加载 / 显存策略。
         * 数字用字符串存（与其它 Field 一致），保存时再转回数字。
         */
        lazyLoad: {
          enabled: c.lazyLoad ? c.lazyLoad.enabled !== false : true,
          minFreeVramMB: String(c.lazyLoad && c.lazyLoad.minFreeVramMB != null ? c.lazyLoad.minFreeVramMB : 1024),
          adaptiveIdle: c.lazyLoad ? c.lazyLoad.adaptiveIdle !== false : true,
          preemptKeepLoaded: !!(c.lazyLoad && c.lazyLoad.preemptKeepLoaded),
          moeAuto: c.lazyLoad ? c.lazyLoad.moeAuto !== false : true,
          strataIdleUnloadSec: String(c.lazyLoad && c.lazyLoad.strataIdleUnloadSec != null ? c.lazyLoad.strataIdleUnloadSec : 300),
          strataMinFreeVramMB: String(c.lazyLoad && c.lazyLoad.strataMinFreeVramMB != null ? c.lazyLoad.strataMinFreeVramMB : 1024),
        },
        computeBase: /^(vulkan|cuda|rocm)$/.test(String(c.computeBase || '').toLowerCase()) ? String(c.computeBase).toLowerCase() : '',
        preferredGpu: c.preferredGpu != null && /^(?:\d+(?:,\d+)*|cpu)$/i.test(String(c.preferredGpu).trim()) ? String(c.preferredGpu).trim().toLowerCase() : '',
        advancedHardwareMode: c.advancedHardwareMode === true,
        tts: {
          enabled: !!(c.tts && c.tts.enabled),
          provider: String((c.tts && c.tts.provider) || 'auto'),
          deviceId: String((c.tts && c.tts.deviceId) || ''),
          model: String((c.tts && c.tts.model) || ''),
          runtimeExe: String((c.tts && c.tts.runtimeExe) || ''),
          alias: String((c.tts && c.tts.alias) || 'tts'),
          keepLoaded: !!(c.tts && c.tts.keepLoaded),
          tasks: Array.isArray(c.tts && c.tts.tasks) ? c.tts.tasks.slice() : ['tts', 'voice-clone'],
          idleSec: String(c.tts && c.tts.idleSec != null ? c.tts.idleSec : 300),
          sampleRate: String(c.tts && c.tts.sampleRate != null ? c.tts.sampleRate : 24000),
          speed: String(c.tts && c.tts.speed != null ? c.tts.speed : 1),
        },
        scheduler: {
          targetGpu: String((c.scheduler && c.scheduler.targetGpu) || ''),
          vramBudgetMB: String(c.scheduler && c.scheduler.vramBudgetMB != null ? c.scheduler.vramBudgetMB : 0),
          ramBudgetMB: String(c.scheduler && c.scheduler.ramBudgetMB != null ? c.scheduler.ramBudgetMB : 0),
          preemptPolicy: String((c.scheduler && c.scheduler.preemptPolicy) || 'yield'),
          evictSettleMs: String(c.scheduler && c.scheduler.evictSettleMs != null ? c.scheduler.evictSettleMs : 400),
          keepCpuServices: c.scheduler ? c.scheduler.keepCpuServices !== false : true,
        },
        media: {
          ffmpegExe: String((c.media && c.media.ffmpegExe) || ''),
          projectsDir: String((c.media && c.media.projectsDir) || ''),
          image: {
            backend: String((c.media && c.media.image && c.media.image.backend) || 'auto'),
            deviceId: String((c.media && c.media.image && c.media.image.deviceId) || ''),
            exePath: String((c.media && c.media.image && c.media.image.exePath) || ''),
            model: String((c.media && c.media.image && c.media.image.model) || ''),
            endpoint: String((c.media && c.media.image && c.media.image.endpoint) || ''),
            apiKey: '',
            hasApiKey: !!(c.media && c.media.image && c.media.image.hasApiKey),
          },
          video: {
            backend: String((c.media && c.media.video && c.media.video.backend) || 'auto'),
            deviceId: String((c.media && c.media.video && c.media.video.deviceId) || ''),
            endpoint: String((c.media && c.media.video && c.media.video.endpoint) || ''),
            model: String((c.media && c.media.video && c.media.video.model) || ''),
            apiKey: '',
            hasApiKey: !!(c.media && c.media.video && c.media.video.hasApiKey),
          },
        },
        workflow: {
          scriptSlot: String((c.workflow && c.workflow.scriptSlot) || ''),
          qaSlot: String((c.workflow && c.workflow.qaSlot) || ''),
          burnSubtitles: !!(c.workflow && c.workflow.burnSubtitles),
          bgmPath: String((c.workflow && c.workflow.bgmPath) || ''),
        },
        download: {
          threads: String(c.download && c.download.threads != null ? c.download.threads : 0),
          maxSpeedMBps: String(c.download && c.download.maxSpeedMBps != null ? c.download.maxSpeedMBps : 0),
          retries: String(c.download && c.download.retries != null ? c.download.retries : 3),
          mirror: String((c.download && c.download.mirror) || 'hf-mirror'),
          keepPartialOnError: c.download ? c.download.keepPartialOnError !== false : true,
        },
        frontPort: String(c.frontPort == null ? 47300 : c.frontPort),
        lanAccess: c.lanAccess === true,
        lanNoAuth: c.lanNoAuth === true,
        apiToken: '',
        clearToken: false,
      }
    }
    function settingsPatch(draft) {
      const port = Number(draft.frontPort)
      if (!/^\d+$/.test(String(draft.frontPort)) || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('端口必须是 0–65535 的整数；0 表示自动分配。')
      }
      const t = (v) => String(v == null ? '' : v).trim()
      const patch = {
        displayName: t(draft.displayName),
        dataRoot: t(draft.dataRoot),
        runtimePaths: Object.fromEntries(RUNTIME_PATH_IDS.map((id) => [id, t(draft.runtimePaths[id])])),
        // 1.9.78：Strata 路径 / 启动超时 / 数据目录
        strataExe: t(draft.strataExe),
        strataStartTimeoutSec: (() => {
          const n = Number(t(draft.strataStartTimeoutSec) || 14400)
          if (!Number.isInteger(n) || n < 60 || n > 86400) throw new Error('Strata 启动超时必须是 60–86400 的整数秒。')
          return n
        })(),
        strataDataDir: t(draft.strataDataDir),
        /**
         * 更新镜像：后端 withMirror 只认 `^https://`，其余（含空）一律用默认
         * gh-proxy；`off`/`direct` 表示直连 GitHub。镜像同时用于更新检查、安装与下载。前端先校验一遍，免得用户填了
         * 一个 `gh-proxy.com`（没有协议头）却以为生效了。
         */
        updateMirror: (() => {
          const v = t(draft.updateMirror)
          if (!v || /^(off|direct|none)$/i.test(v) || /^https:\/\//i.test(v)) return v
          throw new Error('更新镜像要么留空（用默认国内镜像），要么填 https:// 开头的镜像前缀，或填 off 表示直连 GitHub。')
        })(),
        oga: { pythonExe: t(draft.oga.pythonExe), sdkRoot: t(draft.oga.sdkRoot), modelDir: t(draft.oga.modelDir) },
        // 1.8.0：多显卡绑定（空 = 自动）；后端会再按设备号形态校验一次
        deviceBinding: Object.fromEntries(DEVICE_BINDING_BACKENDS.map((id) => [id, t(draft.deviceBinding[id])])),
        /** 1.9.82：懒加载 / 显存策略（后端逐字段 clamp，空值回退默认） */
        lazyLoad: {
          enabled: !!draft.lazyLoad.enabled,
          minFreeVramMB: Number(draft.lazyLoad.minFreeVramMB) || 0,
          adaptiveIdle: !!draft.lazyLoad.adaptiveIdle,
          preemptKeepLoaded: !!draft.lazyLoad.preemptKeepLoaded,
          moeAuto: !!draft.lazyLoad.moeAuto,
          strataIdleUnloadSec: Number(draft.lazyLoad.strataIdleUnloadSec) || 0,
          strataMinFreeVramMB: Number(draft.lazyLoad.strataMinFreeVramMB) || 0,
        },
        computeBase: /^(vulkan|cuda|rocm)$/.test(t(draft.computeBase).toLowerCase()) ? t(draft.computeBase).toLowerCase() : '',
        preferredGpu: /^(?:\d+(?:,\d+)*|cpu)$/i.test(t(draft.preferredGpu)) ? t(draft.preferredGpu).toLowerCase() : '',
        advancedHardwareMode: draft.advancedHardwareMode === true,
        tts: {
          enabled: !!(draft.tts && draft.tts.enabled),
          provider: t(draft.tts && draft.tts.provider) || 'auto',
          deviceId: t(draft.tts && draft.tts.deviceId),
          model: t(draft.tts && draft.tts.model),
          runtimeExe: t(draft.tts && draft.tts.runtimeExe),
          alias: t(draft.tts && draft.tts.alias) || 'tts',
          keepLoaded: !!(draft.tts && draft.tts.keepLoaded),
          tasks: Array.isArray(draft.tts && draft.tts.tasks) ? draft.tts.tasks.slice() : ['tts', 'voice-clone'],
          idleSec: Number(t(draft.tts && draft.tts.idleSec) || 300) || 0,
          sampleRate: Number(t(draft.tts && draft.tts.sampleRate) || 24000) || 24000,
          speed: Number(t(draft.tts && draft.tts.speed) || 1) || 1,
        },
        ...(draft.scheduler ? {
          scheduler: {
            targetGpu: t(draft.scheduler.targetGpu),
            vramBudgetMB: Number(t(draft.scheduler.vramBudgetMB) || 0) || 0,
            ramBudgetMB: Number(t(draft.scheduler.ramBudgetMB) || 0) || 0,
            preemptPolicy: t(draft.scheduler.preemptPolicy) || 'yield',
            evictSettleMs: Number(t(draft.scheduler.evictSettleMs) || 400) || 0,
            keepCpuServices: draft.scheduler.keepCpuServices !== false,
          },
        } : {}),
        ...(draft.media ? {
          media: {
            ffmpegExe: t(draft.media.ffmpegExe),
            projectsDir: t(draft.media.projectsDir),
            image: draft.media.image ? {
              backend: t(draft.media.image.backend) || 'auto',
              deviceId: t(draft.media.image.deviceId),
              exePath: t(draft.media.image.exePath),
              model: t(draft.media.image.model),
              endpoint: t(draft.media.image.endpoint),
              ...(t(draft.media.image.apiKey) ? { apiKey: t(draft.media.image.apiKey) } : {}),
            } : undefined,
            video: draft.media.video ? {
              backend: t(draft.media.video.backend) || 'auto',
              deviceId: t(draft.media.video.deviceId),
              endpoint: t(draft.media.video.endpoint),
              model: t(draft.media.video.model),
              ...(t(draft.media.video.apiKey) ? { apiKey: t(draft.media.video.apiKey) } : {}),
            } : undefined,
          },
        } : {}),
        ...(draft.workflow ? {
          workflow: {
            scriptSlot: t(draft.workflow.scriptSlot),
            qaSlot: t(draft.workflow.qaSlot),
            burnSubtitles: !!draft.workflow.burnSubtitles,
            bgmPath: t(draft.workflow.bgmPath),
          },
        } : {}),
        ...(draft.download ? {
          download: {
            threads: (() => {
              const n = Number(t(draft.download.threads) || 0)
              if (!Number.isInteger(n) || n < 0 || n > 16) throw new Error('并发下载线程数必须是 0–16 的整数（0 表示自动）。')
              return n
            })(),
            maxSpeedMBps: (() => {
              const raw = t(draft.download.maxSpeedMBps)
              if (!raw || raw === '0') return 0
              const n = Number(raw)
              if (!Number.isFinite(n) || n < 0 || n > 10000) throw new Error('下载限速必须是 0–10000 的数字（单位 MB/s，0 表示不限速）。')
              return Math.round(n * 100) / 100
            })(),
            retries: (() => {
              const n = Number(t(draft.download.retries) || 0)
              if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error('失败自动重试次数必须是 0–10 的整数。')
              return n
            })(),
            mirror: /^(hf-mirror|modelscope)$/i.test(t(draft.download.mirror)) ? t(draft.download.mirror).toLowerCase() : 'hf-mirror',
            keepPartialOnError: draft.download.keepPartialOnError !== false,
          },
        } : {}),
        frontPort: port,
        lanAccess: !!draft.lanAccess,
        lanNoAuth: !!draft.lanNoAuth,
      }
      const token = t(draft.apiToken)
      if (draft.clearToken) patch.apiToken = ''
      else if (token) {
        if (TOKEN_PLACEHOLDER.test(token)) throw new Error('Token 不能填占位值（••••）；留空表示保留现有 Token。')
        if (token.length < 16) throw new Error('Token 至少 16 个字符（建议 32 字节以上随机串）。')
        patch.apiToken = token
      }
      return patch
    }
    function choicesFor(state, id) {
      const models = modelsOf(state)
      if (id === 'onnx-tts') return models.filter((m) => m.backend === 'onnx-tts' && m.installed !== false)
      if (id === 'sd-cpp') return models.filter((m) => (m.backend === 'sd-image' || m.backend === 'sd-video') && m.installed !== false)
      if (id === 'flm' || id === 'amd-hybrid') return models.filter((m) => m.backend === id && m.installed !== false)
      if (isStrataFramework(id)) {
        const seen = new Set()
        const out = []
        for (const m of models) {
          if (!isStrataFramework(m.backend)) continue
          if (m.installed === false) continue
          const key = modelKey(m)
          if (!key || seen.has(key)) continue
          seen.add(key)
          out.push(m)
        }
        return out
      }
      /**
       * 1.9.16：按 modelKey 去重。
       *
       * 用户截图：GGUF 下拉框里出现两个一模一样的 `Hy-MT2-1.8B-Q8_0`。
       * 后端的 `listModels()` 按 realpath 去过重，但同一次扫描里
       * `mods/llamacpp/` 与 `mods/` 两个根都可能命中同一文件（一个走 m.file、一个走 m.path），
       * 于是前端拿到两条 modelKey 相同的记录，下拉框就渲染出两个同名选项。
       * 这里以 modelKey 为准收敛一次（保留先出现的，它的字段最全）。
       */
      const seen = new Set()
      const out = []
      for (const m of models) {
        if (!(m.backend === 'llamacpp' || String(m.backend || '').startsWith('llamacpp-'))) continue
        if (m.installed === false) continue
        const key = modelKey(m)
        if (!key || seen.has(key)) continue
        seen.add(key)
        out.push(m)
      }
      return out
    }
    function groupModels(models) {
      const groups = { flm: [], llamacpp: [], strata: [], 'amd-hybrid': [] }
      for (const m of models) {
        const key = m.backend === 'flm' ? 'flm'
          : m.backend === 'amd-hybrid' ? 'amd-hybrid'
            : isStrataFramework(m.backend) ? 'strata' : 'llamacpp'
        groups[key].push(m)
      }
      return groups
    }
    async function copyToClipboard(text) {
      const value = String(text || '')
      if (!value) return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* 落到 execCommand 降级 */ }
      let area = null
      try {
        area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', 'true')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        return !!ok
      } catch {
        return false
      } finally {
        if (area && area.parentNode) {
          try { area.parentNode.removeChild(area) } catch {}
        }
      }
    }

    /* ----------------------------------------- shared GPU & slot helpers --- */
    function extractPhysGpus(health, backends) {
      const gpuItem = ((health && health.items) || []).find((x) => x && x.id === 'gpu') || {}
      const rawPhys = Array.isArray(gpuItem.gpus) && gpuItem.gpus.length
        ? gpuItem.gpus
        : (backends && backends.hardware && Array.isArray(backends.hardware.gpus) ? backends.hardware.gpus : [])
      return rawPhys.filter((g) => g && !g.virtual)
    }
    function mergeSlots(runtimeSlots, configSlots) {
      const cfgList = Array.isArray(configSlots) ? configSlots : []
      const rtList = Array.isArray(runtimeSlots) ? runtimeSlots : []
      const byId = new Map()
      for (const cs of cfgList) {
        if (cs && cs.id) byId.set(cs.id, { ...cs })
      }
      for (const rs of rtList) {
        if (!rs || !rs.id) continue
        const cfgSl = byId.get(rs.id)
        byId.set(rs.id, cfgSl
          ? { ...cfgSl, ...rs, embed: cfgSl.embed === true || rs.embed === true, mmproj: rs.mmproj || cfgSl.mmproj || '', alias: rs.alias || cfgSl.alias || '' }
          : { ...rs })
      }
      return Array.from(byId.values())
    }

    /* ----------------------------------------- compute base & GPU compat --- */
    function isGpuNvidia(g) {
      return String(gpuVendorTag(g && (g.canonicalName || g.displayName || g.name), g && g.vendor) || '').toLowerCase() === 'nvidia'
    }
    function isGpuAmd(g) {
      return String(gpuVendorTag(g && (g.canonicalName || g.displayName || g.name), g && g.vendor) || '').toLowerCase() === 'amd'
    }
    function availableComputeBases(physGpus) {
      const list = Array.isArray(physGpus) ? physGpus.filter((g) => g && !g.virtual) : []
      const hasNv = list.some(isGpuNvidia)
      const hasAmd = list.some(isGpuAmd)
      if (hasNv && hasAmd) return ['vulkan', 'cuda', 'rocm']
      if (hasNv) return ['cuda', 'vulkan']
      if (hasAmd) return ['vulkan', 'rocm']
      return ['vulkan']
    }
    function computeBaseLabel(base) {
      return ({ vulkan: 'Vulkan（跨厂通用）', cuda: 'CUDA（NVIDIA 专用）', rocm: 'ROCm（AMD 专用）' })[String(base || '').toLowerCase()] || '未锁定 / 自动'
    }
    function gpuDriverModelOf(gpu, backends, physGpus) {
      if (gpu && gpu.driverModel) return String(gpu.driverModel).toUpperCase()
      const smi = backends && backends.hardware && Array.isArray(backends.hardware.nvidiaDriverModels)
        ? backends.hardware.nvidiaDriverModels
        : []
      if (!smi.length || !isGpuNvidia(gpu)) return ''
      if (gpu && gpu.busId) {
        const byBus = smi.find((m) => m && m.busId && String(m.busId).toLowerCase() === String(gpu.busId).toLowerCase())
        if (byBus && byBus.driverModel) return String(byBus.driverModel).toUpperCase()
      }
      const nvList = (Array.isArray(physGpus) ? physGpus : [gpu]).filter(isGpuNvidia)
      if (nvList.length === 1 && smi.length === 1 && smi[0] && smi[0].driverModel) {
        return String(smi[0].driverModel).toUpperCase()
      }
      const gn = String((gpu && (gpu.displayName || gpu.name)) || '').toLowerCase()
      const byName = smi.find((m) => m && m.name && gn && (gn.includes(String(m.name).toLowerCase()) || String(m.name).toLowerCase().includes(gn)))
      return (byName && byName.driverModel) ? String(byName.driverModel).toUpperCase() : ''
    }
    function evaluateGpuCompatibility(gpu, computeBase, backends, physGpus) {
      const base = String(computeBase || '').trim().toLowerCase()
      if (!/^(vulkan|cuda|rocm)$/.test(base)) return { compatible: true, tone: 'ok', badge: '', reason: '' }
      const inv = inventoryForBackend(backends, 'llamacpp-' + base)
      const invDevs = (inv && Array.isArray(inv.devices) && inv.devices.length) ? inv.devices : null
      const sysVkDevs = (base === 'vulkan' && backends && backends.hardware && Array.isArray(backends.hardware.vulkanDevices) && backends.hardware.vulkanDevices.length)
        ? backends.hardware.vulkanDevices
        : null
      const devs = invDevs || sysVkDevs
      const matchesInv = () => {
        if (!devs) return true
        return devs.some((raw) => {
          const hit = findPhysGpuForDevice('llamacpp-' + base, raw, physGpus || [gpu])
          if (hit && hit.gpu) {
            if (gpu.index != null && hit.gpu.index != null && Number(gpu.index) === Number(hit.gpu.index)) return true
            if (String(hit.gpu.name || '') === String(gpu.name || '')) return true
          }
          const gn = String((gpu && (gpu.displayName || gpu.name)) || '').toLowerCase()
          const rt = String(raw || '').toLowerCase()
          return (gn && rt.includes(gn)) || (rt && gn.includes(rt))
        })
      }
      if (base === 'cuda') {
        if (!isGpuNvidia(gpu)) return { compatible: false, tone: 'warn', badge: '无法调用 CUDA', reason: '非 NVIDIA 显卡不支持 CUDA' }
        if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 CUDA 枚举', reason: 'CUDA 运行时未枚举到该显卡' }
        return { compatible: true, tone: 'ok', badge: 'CUDA 可用', reason: '' }
      }
      if (base === 'rocm') {
        if (!isGpuAmd(gpu)) return { compatible: false, tone: 'warn', badge: '无法调用 ROCm', reason: '非 AMD 显卡不支持 ROCm' }
        if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 ROCm 枚举', reason: 'ROCm 运行时未枚举到该显卡' }
        return { compatible: true, tone: 'ok', badge: 'ROCm 可用', reason: '' }
      }
      // vulkan：TCC 模式必然无 Vulkan；其次按 llama-server / 系统 vulkaninfo 枚举校验
      if (gpuDriverModelOf(gpu, backends, physGpus) === 'TCC') {
        return { compatible: false, tone: 'warn', badge: '无 Vulkan 枚举', reason: '当前为 TCC 数据中心驱动模式，不暴露 Vulkan 枚举（更换含 Vulkan 的驱动/切 WDDM 后可用）' }
      }
      if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 Vulkan 枚举', reason: '当前驱动没有 Vulkan 枚举（数据中心驱动需更换含 Vulkan 的驱动）' }
      return { compatible: true, tone: 'ok', badge: 'Vulkan 可用', reason: '' }
    }

    /** 统一设备显示名格式化（LLM / TTS / 多模态全面板共用，消除各模态口径分裂） */
    function formatDeviceLabel(raw) {
      let s = String(raw || '').trim()
      if (!s) return ''
      s = s.replace(/^GPU\d+\s*[·•-]\s*/i, '')
      s = s.replace(/^(NVIDIA|AMD\s+Radeon(?:\(TM\))?|Intel\(R\))\s+/i, '')
      s = s.replace(/\s+\d+(?:\.\d+)?\s*(?:GB?|GiB|MiB|MB)$/i, '')
      return s.trim() || String(raw || '').trim()
    }

    /** 统一模型目标/落卡设备解析（所有模态模型卡共用同一套规则） */
    function resolveModelDeviceTag({ runtimeDevice, resolvedLabel, cpuOnly, backend, devicePref, preferredGpu, computeBase, gpus, physGpus, backends }) {
      if (runtimeDevice) {
        const label = formatDeviceLabel(runtimeDevice.deviceName || runtimeDevice.deviceId || 'GPU')
        return { tone: runtimeDevice.onGpu === false ? 'warn' : 'neutral', text: label + (runtimeDevice.onGpu === false ? ' · CPU' : '') }
      }
      if (cpuOnly) return { tone: 'neutral', text: 'CPU' }
      const b = String(backend || '').toLowerCase()
      if (b === 'flm') return { tone: 'neutral', text: 'AMD NPU' }
      if (b === 'amd-hybrid') return { tone: 'neutral', text: 'NPU + iGPU' }
      const pref = String(devicePref || preferredGpu || '').trim().toLowerCase()
      if (pref === 'cpu') return { tone: 'neutral', text: 'CPU' }
      if (resolvedLabel) return { tone: 'neutral', text: formatDeviceLabel(resolvedLabel) }
      const base = b.includes('cuda') ? 'cuda'
        : (b.includes('rocm') || b.includes('hip')) ? 'rocm'
          : b.includes('vulkan') ? 'vulkan'
            : String(computeBase || '').trim().toLowerCase()
      const list = Array.isArray(gpus) ? gpus : []
      const compat = list.filter((g) => {
        if (!g) return false
        if (base === 'cuda') return isGpuNvidia(g)
        if (base === 'rocm') return isGpuAmd(g)
        if (base === 'vulkan') return evaluateGpuCompatibility(g, 'vulkan', backends, physGpus).compatible === true
        return true
      })
      if (compat.length) {
        if (pref && pref.includes(',')) {
          const parts = pref.split(',').map((p) => p.trim()).filter(Boolean)
          const hits = compat.filter((g, i) => parts.includes(String(g.index ?? i)))
          if (hits.length >= 2) return { tone: 'neutral', text: '双卡 · ' + hits.map((g) => formatDeviceLabel(g.displayName || g.name)).join(' + ') }
          if (hits.length === 1) return { tone: 'neutral', text: formatDeviceLabel(hits[0].displayName || hits[0].name) }
        }
        let picked = null
        if (pref && pref !== 'auto' && pref !== 'all') {
          picked = compat.find((g, i) => String(g.index ?? i) === pref || String(g.id || '').toLowerCase() === pref || String(g.name || '').toLowerCase().includes(pref))
        }
        if (!picked) picked = compat[0]
        if (picked && (picked.displayName || picked.name)) return { tone: 'neutral', text: formatDeviceLabel(picked.displayName || picked.name) }
      }
      const m = modeOf(b)
      return { tone: 'neutral', text: (m && m.device) || '自动' }
    }

    /* ----------------------------------------------------- primitives ---- */
    function renderDynamicFrameworkParams(backend, addDlg, setModals, isAddSdImg, isAddSdVid) {
      const bk = String(backend || '').toLowerCase()
      const ep = (addDlg && addDlg.extraParams && typeof addDlg.extraParams === 'object') ? addDlg.extraParams : {}
      const setEp = (k, v) => setModals((m) => {
        if (!m.addSlot) return m
        const next = { ...(m.addSlot.extraParams || {}) }
        if (v === '' || v == null) delete next[k]
        else next[k] = String(v)
        return { ...m, addSlot: { ...m.addSlot, extraParams: next } }
      })
      const renderGroups = (groups) => groups.map((grp) => h('div', { key: grp.id, style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 } },
        h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink-2)' } }, grp.title),
        (grp.items || []).map((item) => h('div', { key: item.key, className: 'hc-form-row' },
          h('div', null,
            h('div', { className: 'hc-form-label' }, item.label),
            item.hint ? h('div', { className: 'hc-form-hint' }, item.hint) : null),
          item.kind === 'select'
            ? h('select', {
              className: 'hc-select', value: ep[item.key] != null ? String(ep[item.key]) : '',
              onChange: (e) => setEp(item.key, e.target.value),
            }, (item.options || []).map((opt) => h('option', { key: String(opt), value: String(opt) }, opt === '' ? '默认' : String(opt))))
            : h('input', {
              type: item.kind === 'number' ? 'number' : 'text',
              className: 'hc-input is-mono',
              placeholder: item.placeholder || '',
              value: ep[item.key] != null ? String(ep[item.key]) : '',
              onChange: (e) => setEp(item.key, e.target.value),
            })))))

      let body = null
      let title = '高级框架参数（跟随当前框架）'
      if (bk.startsWith('llamacpp')) {
        title = 'llama.cpp 全量框架参数'
        body = h(React.Fragment, null, renderGroups([...PARAM_GROUPS, ...ADV_PARAM_GROUPS]))
      } else if (isStrataFramework(bk)) {
        title = 'Strata 全量框架参数'
        body = renderGroups(STRATA_PARAM_GROUPS)
      } else if (bk === 'flm') {
        title = 'FastFlowLM（NPU）框架参数'
        body = h('div', { className: 'hc-form-row' },
          h('div', null, h('div', { className: 'hc-form-label' }, '思考模式'), h('div', { className: 'hc-form-hint' }, '控制是否输出思维链')),
          h('select', { className: 'hc-select', value: ep.think || '', onChange: (e) => setEp('think', e.target.value) },
            h('option', { value: '' }, '默认'), h('option', { value: 'true' }, '开启'), h('option', { value: 'false' }, '关闭')))
      } else if (bk === 'amd-hybrid') {
        title = 'AMD OGA 混合推理参数'
        body = renderGroups(OGA_PARAM_GROUPS)
      } else if (bk === 'onnx-tts') {
        title = 'ONNX TTS 框架参数'
        body = h(React.Fragment, null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '采样率 (Hz)')),
            h('input', { type: 'number', className: 'hc-input is-mono', placeholder: '24000', value: ep.sampleRate || '', onChange: (e) => setEp('sampleRate', e.target.value) })))
      } else if (bk === 'sd-cpp' || isAddSdImg || isAddSdVid) {
        title = 'stable-diffusion.cpp 框架参数'
        body = h(React.Fragment, null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, 'CFG Scale')),
            h('input', { type: 'number', step: 0.5, className: 'hc-input is-mono', placeholder: '7.0', value: ep.cfg_scale || '', onChange: (e) => setEp('cfg_scale', e.target.value) })),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '反向提示词')),
            h('input', { type: 'text', className: 'hc-input', placeholder: '可选', value: ep.negative_prompt || '', onChange: (e) => setEp('negative_prompt', e.target.value) })))
      } else {
        title = (backend || '当前框架') + ' 自定义参数'
        body = h('div', { className: 'hc-form-hint' }, '当前框架使用下方自定义命令行参数传入。')
      }

      return h('div', {
        'data-testid': 'dnp-add-framework-params',
        style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--hc-line, rgba(255,255,255,.1))', display: 'flex', flexDirection: 'column', gap: 8 },
      },
      h('div', { style: { fontSize: 12.5, fontWeight: 700, color: 'var(--hc-accent)' } }, title),
      body,
      h('div', { className: 'hc-form-row' },
        h('div', null, h('div', { className: 'hc-form-label' }, '附加命令行参数'), h('div', { className: 'hc-form-hint' }, '直接追加给当前框架（空格分隔）')),
        h('input', {
          type: 'text', className: 'hc-input is-mono', placeholder: '例如 --no-mmap --threads 8',
          value: String(addDlg.extraArgsText || ''),
          onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, extraArgsText: e.target.value } })),
        })))
    }

    function BaseWizardModal(props) {
      const { open, physGpus, backends, c, busy, conflict, error, onClose, onConfirm } = props
      const choices = availableComputeBases(physGpus)
      const choicesKey = choices.join(',')
      const validInitBase = (c.computeBase && choices.includes(c.computeBase)) ? c.computeBase : (choices[0] || 'vulkan')
      const validInitGpu = c.preferredGpu != null ? String(c.preferredGpu) : ''
      const [pickBase, setPickBase] = useState(validInitBase)
      const [pickGpu, setPickGpu] = useState(validInitGpu)

      useEffect(() => {
        if (!open) return
        const nextChoices = availableComputeBases(physGpus)
        setPickBase((c.computeBase && nextChoices.includes(c.computeBase)) ? c.computeBase : (nextChoices[0] || 'vulkan'))
        setPickGpu(c.preferredGpu != null ? String(c.preferredGpu) : '')
      }, [open, c.computeBase, c.preferredGpu, choicesKey])

      const compats = physGpus.map((g) => evaluateGpuCompatibility(g, pickBase, backends, physGpus))
      const allGreen = compats.length > 0 && compats.every((x) => x.compatible)

      return h(Modal, {
        open,
        title: '选择计算基底与主显卡',
        sub: '选定后所有自动下载与框架选择严格锁定该基底，避免混装 CUDA / ROCm / Vulkan；之后可在「设置 → 显卡与设备」随时更改。',
        icon: 'cpu',
        testid: 'dnp-base-wizard-modal',
        onClose,
        footer: h(React.Fragment, null,
          h(Btn, { label: '稍后设置', kind: 'secondary', onClick: onClose }),
          h(Btn, {
            label: '确认并锁定基底', kind: 'primary', icon: 'check', 'data-testid': 'dnp-base-wizard-confirm',
            disabled: busy || conflict || !pickBase,
            onClick: () => onConfirm(pickBase, pickGpu),
          })),
        children: h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '计算 API 基底'), h('div', { className: 'hc-form-hint' }, '已根据探测到的显卡厂商动态列出可用基底')),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              choices.map((b) => h(Btn, {
                key: b,
                label: computeBaseLabel(b),
                kind: pickBase === b ? 'primary' : 'secondary',
                small: true,
                'data-testid': 'dnp-wizard-base-' + b,
                onClick: () => setPickBase(b),
              })))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            physGpus.map((g, i) => {
              const cm = compats[i]
              return h('div', {
                key: 'wb-' + (g.index ?? i),
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderRadius: 8, background: 'var(--hc-inset)' },
              },
              h('span', { style: { fontSize: 12.5 } }, formatGpuOption(g, i)),
              h(Pill, { tone: cm.tone, title: cm.reason || undefined }, cm.badge || '就绪'))
            }),
            physGpus.length >= 2
              ? h('div', { className: 'hc-form-hint', style: { color: allGreen ? 'var(--hc-ok, #16a34a)' : 'var(--hc-warn, #d97706)' } },
                allGreen ? '所有显卡均具备同一基底枚举，双卡可全绿协同。' : '部分显卡在当前基底下缺少枚举，将自动标注警告。')
              : null),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '首选主显卡')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-wizard-gpu',
              value: pickGpu,
              onChange: (e) => setPickGpu(e.target.value),
            },
            h('option', { value: '' }, '自动'),
            physGpus.map((g, i) => {
              const cm = compats[i]
              return h('option', { key: 'wg-' + (g.index ?? i), value: String(g.index ?? i) },
                formatGpuOption(g, i) + (cm && !cm.compatible ? ('（' + cm.badge + '）') : ''))
            })))),
      })
    }

    function AddSlotSpecialOptions(props) {
      const { addDlg, selectedAddBackend, setModals, postQuiet } = props
      const [rec, setRec] = useState(null)
      const model = (addDlg && addDlg.model) || ''
      const modelBackend = (addDlg && addDlg.modelBackend) || selectedAddBackend || ''
      const role = (addDlg && addDlg.role) || 'chat'

      useEffect(() => {
        setRec(null)
        if (!model) return
        let cancelled = false
        const reqBody = { model, modelBackend, backend: selectedAddBackend, role, modelLabel: addDlg.modelLabel || '' }
        const p = typeof postQuiet === 'function'
          ? postQuiet('omni/recommend', reqBody).then((r) => (r && r.ok ? r.data : null))
          : (typeof fetch === 'function'
            ? fetch(ROUTE + '/omni/recommend', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(reqBody),
            }).then((r) => (r && r.ok ? r.json() : null))
            : Promise.resolve(null))
        p.then((d) => {
          if (cancelled) return
          if (!d || !d.ok) { setRec(null); return }
          setRec(d)
        }).catch(() => { if (!cancelled) setRec(null) })
        return () => { cancelled = true }
      }, [model, modelBackend, selectedAddBackend, role])

      const special = (rec && Array.isArray(rec.specialOptions)) ? rec.specialOptions : []
      if (!special.length && !(rec && rec.defaults && rec.defaults.summary)) return null
      const tableOpt = special.find((o) => o && o.key === 'tablePlacement')
      const mtpOpt = special.find((o) => o && o.key === 'enableMtp')
      const mmprojOpt = special.find((o) => o && o.key === 'enableMmproj')

      return h(React.Fragment, null,
        tableOpt
          ? h('div', { className: 'hc-form-row', 'data-testid': 'dnp-add-table-placement-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, tableOpt.label || 'NGM / PLE 特殊表存放位置'),
              h('div', { className: 'hc-form-hint' }, tableOpt.sizeMB > 0
                ? ('探测到特殊查找表约 ' + (tableOpt.sizeMB >= 1024 ? (tableOpt.sizeMB / 1024).toFixed(1) + ' GB' : tableOpt.sizeMB + ' MB') + '，不参与自动调优覆盖')
                : '此类架构的查找表体积较大，请手动选择存放位置')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-table-placement',
              value: addDlg.tablePlacement || tableOpt.defaultValue || 'ram',
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, tablePlacement: e.target.value } })),
            }, (tableOpt.options || []).map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label))))
          : null,
        mtpOpt
          ? h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, mtpOpt.label || 'MTP 投机解码草稿'),
              h('div', { className: 'hc-form-hint' }, '已检测到：' + (mtpOpt.fileName || 'mtp.gguf'))),
            h('label', { className: 'hc-route-check' },
              h('input', {
                type: 'checkbox', 'data-testid': 'dnp-add-enable-mtp',
                checked: addDlg.enableMtp !== false,
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, enableMtp: e.target.checked } })),
              }),
              h('span', null, addDlg.enableMtp !== false ? '挂载启用' : '暂不挂载')))
          : null,
        mmprojOpt
          ? h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, mmprojOpt.label || '多模态视觉投影（mmproj）'),
              h('div', { className: 'hc-form-hint' }, '已检测到：' + (mmprojOpt.fileName || 'mmproj.gguf'))),
            h('label', { className: 'hc-route-check' },
              h('input', {
                type: 'checkbox', 'data-testid': 'dnp-add-enable-mmproj',
                checked: addDlg.enableMmproj !== false,
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, enableMmproj: e.target.checked } })),
              }),
              h('span', null, addDlg.enableMmproj !== false ? '挂载启用' : '暂不挂载')))
          : null,
        (rec && rec.defaults && rec.defaults.summary)
          ? h('div', { className: 'hc-form-hint', style: { marginTop: 2 } }, '自动探测（通用参数）：' + rec.defaults.summary)
          : null)
    }

    /* -------------------------------------------------- V4 Modals Suite --- */
    function renderV4Modals(ctx) {
      const {
        busy, conflict, error, setError, setNotice, modals, setModals, post, postQuiet, refresh, refreshMultiSlots,
        c, allModels, choicesForBackend, currentBackend, multiSlots, taskCatalog,
        visibleModes, backends, health, autoTune,
        pendingSwitch, confirmSwitch, cancelSwitch,
        installPicker, setInstallPicker, confirmInstallPicker, runtimeVariantList,
        hub, setHub, openHubRepo, hubDownload, hubBack, hubClose,
        searchHub, setHubQuery, setHubFilter,
        bootDlg, setBootDlg, confirmBootAction,
        baseWizardDismissed, setBaseWizardDismissed, setSettings,
      } = ctx
      const npuPresent = ctx.npuPresent !== undefined ? ctx.npuPresent : hasNpu(ctx.s)

      const closeModal = (k) => setModals((m) => ({ ...m, [k]: null }))

      // 1. 切换框架确认（结构化「从 → 到」对照，遵守 1.9.47 & 1.9.50）
      const fromMode = modeOf(c.backendPref)
      const toMode = pendingSwitch ? modeOf(pendingSwitch) : null
      const switchModal = h(Modal, {
        open: !!pendingSwitch,
        title: '切换推理框架',
        sub: '切换后由新框架接管后续请求，未运行的引擎不会立即强拉。',
        icon: 'zap',
        testid: 'dnp-switch-confirm',
        onClose: cancelSwitch,
        footer: h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', className: 'nui-btn secondary', 'data-testid': 'dnp-switch-cancel', disabled: busy, onClick: cancelSwitch }),
          h(Btn, { label: '确认切换', kind: 'primary', icon: 'check', 'data-testid': 'dnp-switch-ok', disabled: busy || conflict, onClick: confirmSwitch })),
        children: h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'dnp-modal-line' },
            h('span', { style: { color: 'var(--hc-ink-3)' } }, '当前框架'),
            h('strong', null, fromMode ? fromMode.label : (c.backendPref || '未设置'))),
          h('div', { style: { textAlign: 'center', color: 'var(--hc-ink-3)' } }, h(Icon, { name: 'arrowDown', size: 16 })),
          h('div', { className: 'dnp-modal-line is-to' },
            h('span', { style: { color: 'var(--hc-accent)', fontWeight: 600 } }, '目标框架'),
            h('strong', null, toMode ? toMode.label : String(pendingSwitch || ''))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--hc-ink-3)' } },
            h(Icon, { name: 'info', size: 13 }),
            '原框架的模型配置会完整保留，随时可以切回。')),
      })

      // 2. 添加模型到工作台（用途 → 运行框架 → 匹配模型 → 运行设备 GPU/CPU）
      const addDlg = modals.addSlot
      const roleOptions = [
        { id: 'chat', label: '工具对话' },
        { id: 'vision', label: '多模态识图' },
        { id: 'translate', label: '文本翻译' },
        { id: 'memory', label: '向量检索' },
        { id: 'organize', label: '文本整理' },
        { id: 'tts', label: '语音克隆（TTS）' },
        { id: 'image', label: '本地生图（Image）' },
        { id: 'video', label: '本地生视频（Video）' },
      ]
      const rawSelectedAddBackend = (addDlg && addDlg.backend) || currentBackend
      const matchesModelBackend = (fm, mb) => {
        if (mb === 'onnx-tts') return fm.id === 'onnx-tts'
        if (mb === 'sd-image' || mb === 'sd-video') return fm.id === 'sd-cpp'
        if (isStrataFramework(mb)) return isStrataFramework(fm.id)
        if (mb === 'flm' || mb === 'amd-hybrid') return fm.id === mb
        return String(fm.id || '').startsWith('llamacpp')
      }
      const extraMediaModes = [
        { id: 'onnx-tts', label: 'ONNX TTS · DirectML' },
        { id: 'sd-cpp', label: 'SD · 自动匹配 GPU' },
      ]
      const baseFrameList = (Array.isArray(visibleModes) && visibleModes.length ? visibleModes : MODES)
        .concat(extraMediaModes)
      const fullFrameList = MODES.filter((m) => npuPresent || NPU_FRAMEWORKS.indexOf(m.id) < 0)
        .concat(extraMediaModes)
      const filteredAddFrames = (addDlg && addDlg.lockedModel && addDlg.modelBackend)
        ? baseFrameList.filter((fm) => matchesModelBackend(fm, String(addDlg.modelBackend || '')))
        : baseFrameList
      const addFrameList = (addDlg && addDlg.lockedModel && addDlg.modelBackend && !filteredAddFrames.length)
        ? fullFrameList.filter((fm) => matchesModelBackend(fm, String(addDlg.modelBackend || '')))
        : filteredAddFrames
      const selectedAddBackend = (addFrameList.length && !addFrameList.some((fm) => fm.id === rawSelectedAddBackend))
        ? addFrameList[0].id
        : rawSelectedAddBackend
      const isAddStrata = isStrataFramework(selectedAddBackend)
      const isAddLlama = String(selectedAddBackend || '').startsWith('llamacpp')
      const isAddTts = selectedAddBackend === 'onnx-tts'
      const isAddSdImg = !!(addDlg && addDlg.modelBackend === 'sd-image')
      const isAddSdVid = !!(addDlg && addDlg.modelBackend === 'sd-video')
      const isAddSd = selectedAddBackend === 'sd-cpp' || isAddSdImg || isAddSdVid
      const addChoices = addDlg ? choicesForBackend(selectedAddBackend) : []
      const addPhysGpus = extractPhysGpus(health, backends)
      const addCpuModel = String(
        (backends && backends.hardware && backends.hardware.cpu && (backends.hardware.cpu.model || backends.hardware.cpu.name)) || ''
      ).trim()
      const addCpuLabel = addCpuModel ? ('CPU · ' + addCpuModel + '（-ngl 0）') : 'CPU（-ngl 0）'
      let addDeviceOptions = []
      if (isAddStrata || isAddTts || isAddSd) {
        addDeviceOptions = addPhysGpus.map((g, idx) => ({
          value: String(g.index ?? idx),
          label: formatGpuOption(g, idx),
        }))
      } else if (isAddLlama) {
        const inv = inventoryForBackend(backends, selectedAddBackend)
        const devs = inv && Array.isArray(inv.devices) ? inv.devices : []
        addDeviceOptions = devs.map((raw) => {
          const parsed = parseDeviceId(raw)
          const hit = findPhysGpuForDevice(selectedAddBackend, raw, addPhysGpus)
          return {
            value: parsed.id,
            physIndex: hit ? String(hit.gpu.index ?? hit.index) : '',
            label: hit
              ? (formatGpuOption(hit.gpu, hit.index) + '（' + parsed.id + '）')
              : (deviceShortName(raw) + '（' + parsed.id + '）'),
          }
        })
      }
      const prefGpuIdx = c.preferredGpu != null ? String(c.preferredGpu).trim().toLowerCase() : ''
      const isMultiGpuMode = /^\d+(?:,\d+)+$/.test(prefGpuIdx)
      const isCpuPrefMode = prefGpuIdx === 'cpu'
      if (isCpuPrefMode) {
        addDeviceOptions = []
      } else if (!isMultiGpuMode && addDeviceOptions.length > 1) {
        let singleOpt = null
        if (isAddStrata || isAddTts || isAddSd) {
          singleOpt = prefGpuIdx ? addDeviceOptions.find((d) => String(d.value) === prefGpuIdx) : null
        } else if (isAddLlama && prefGpuIdx) {
          const prefPhys = addPhysGpus.find((g, idx) => String(g.index ?? idx) === prefGpuIdx)
          singleOpt = addDeviceOptions.find((d) => d.physIndex === prefGpuIdx)
            || (prefPhys ? addDeviceOptions.find((d) => d.label.includes(prefPhys.name) || d.value === prefGpuIdx) : null)
        }
        addDeviceOptions = [singleOpt || addDeviceOptions[0]]
      } else if (isMultiGpuMode && isAddLlama && addDeviceOptions.length >= 2) {
        addDeviceOptions.push({
          value: addDeviceOptions.map((d) => d.value).join(','),
          label: '双卡均衡（' + addDeviceOptions.map((d) => d.label).join(' + ') + '）',
        })
      }
      const isSingleModelAdd = isAddStrata || selectedAddBackend === 'flm' || selectedAddBackend === 'amd-hybrid'
      const hasExistingSingle = isSingleModelAdd && (Array.isArray(c.slots) ? c.slots : []).some((sl) => {
        if (!sl) return false
        if (isAddStrata) return isStrataFramework(sl.backend)
        return sl.backend === selectedAddBackend
      })
      const addModal = h(Modal, {
        open: !!addDlg,
        title: hasExistingSingle ? '替换当前框架模型' : '添加模型到工作台',
        sub: hasExistingSingle ? '该框架为单模型引擎，确认后会原地替换现有模型并保留常用参数' : '选择用途、运行框架、匹配模型与运行设备（GPU / CPU）',
        icon: 'plus',
        testid: 'dnp-add-slot-modal',
        onClose: () => closeModal('addSlot'),
        footer: addDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('addSlot') }),
          h(Btn, {
            label: '添加并一键启动', kind: 'primary', icon: 'spark', 'data-testid': 'dnp-add-slot-autopilot',
            disabled: busy || conflict || !addDlg.model,
            onClick: () => {
              const payload = {
                model: addDlg.model,
                modelLabel: addDlg.modelLabel || modelLeaf(addDlg.model),
                modelBackend: addDlg.modelBackend || selectedAddBackend,
                backend: isAddSd ? '' : selectedAddBackend,
                role: addDlg.role,
                device: String(addDlg.device || ''),
                autoStart: true,
                ...(addDlg.contextWindow ? { contextWindow: Number(addDlg.contextWindow) } : {}),
                ...(addDlg.tablePlacement ? { tablePlacement: String(addDlg.tablePlacement) } : {}),
                ...(addDlg.enableMtp === false ? { enableMtp: false } : (addDlg.enableMtp === true ? { enableMtp: true } : {})),
                ...(addDlg.enableMmproj === false ? { enableMmproj: false } : (addDlg.enableMmproj === true ? { enableMmproj: true } : {})),
                ...(addDlg.steps ? { steps: Number(addDlg.steps) } : {}),
                ...(addDlg.size ? { size: String(addDlg.size) } : {}),
                ...(addDlg.speed ? { speed: Number(addDlg.speed) } : {}),
                ...(addDlg.extraParams && Object.keys(addDlg.extraParams).length ? { extraParams: addDlg.extraParams } : {}),
                ...(String(addDlg.extraArgsText || '').trim() ? { extraArgs: String(addDlg.extraArgsText).trim() } : {}),
              }
              closeModal('addSlot')
              post('omni/prepare-and-start', payload, '自动装框并启动', () => { refresh(true); refreshMultiSlots() })
            },
          }),
          h(Btn, {
            label: hasExistingSingle ? '替换当前模型' : '添加模型', kind: 'secondary', icon: hasExistingSingle ? 'refresh' : 'plus', 'data-testid': 'dnp-add-slot-confirm',
            disabled: busy || conflict || !addDlg.model,
            onClick: () => {
              const targetBackend = selectedAddBackend
              const chosenDev = String(addDlg.device || '')
              if (isAddSdImg || isAddSdVid) {
                const mediaKey = isAddSdImg ? 'image' : 'video'
                const mediaPatch = {
                  backend: 'sd-cpp',
                  model: addDlg.model,
                  steps: Number(addDlg.steps) || (isAddSdImg ? 20 : 12),
                  ...(isAddSdImg && addDlg.size ? { size: String(addDlg.size) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.cfg_scale ? { cfgScale: Number(addDlg.extraParams.cfg_scale) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.negative_prompt ? { negativePrompt: String(addDlg.extraParams.negative_prompt) } : {}),
                  ...(chosenDev === '__cpu__' ? { deviceId: 'cpu' } : (chosenDev ? { deviceId: chosenDev } : {})),
                }
                post('config', { patch: { media: { [mediaKey]: mediaPatch } } }, '加入媒体模型到工作台', () => { closeModal('addSlot'); refresh(true) })
                return
              }
              if (isAddTts) {
                const ttsPatch = {
                  ...(c.tts || {}),
                  enabled: true,
                  model: addDlg.model,
                  deviceId: chosenDev === '__cpu__' ? 'cpu' : chosenDev,
                  ...(addDlg.speed ? { speed: Number(addDlg.speed) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.sampleRate ? { sampleRate: Number(addDlg.extraParams.sampleRate) } : {}),
                }
                post('config', { patch: { tts: ttsPatch } }, '加入语音模型到工作台', () => { closeModal('addSlot'); refresh(true) })
                return
              }
              const body = {
                role: addDlg.role,
                model: addDlg.model,
                backend: targetBackend,
                ...(addDlg.contextWindow ? { contextWindow: Number(addDlg.contextWindow) } : {}),
                ...(addDlg.tablePlacement ? { tablePlacement: String(addDlg.tablePlacement) } : {}),
                ...(addDlg.enableMtp === false ? { disableMtp: true } : (addDlg.enableMtp === true ? { disableMtp: false } : {})),
                ...(addDlg.enableMmproj === false ? { disableMmproj: true } : (addDlg.enableMmproj === true ? { disableMmproj: false } : {})),
                ...(addDlg.extraParams && Object.keys(addDlg.extraParams).length ? { extraParams: addDlg.extraParams } : {}),
                ...(String(addDlg.extraArgsText || '').trim() ? { extraArgs: String(addDlg.extraArgsText).trim() } : {}),
              }
              if (hasExistingSingle) body.replace = true
              post('slot/add', body, hasExistingSingle ? '替换模型' : '添加模型', (data) => {
                closeModal('addSlot')
                const slotId = (data && data.slot && data.slot.id) || (addDlg.role + '-' + targetBackend)
                if (chosenDev === '__cpu__' && isAddLlama) {
                  const basePreset = (data && data.slot && data.slot.preset && typeof data.slot.preset === 'object') ? data.slot.preset : {}
                  post('slot/args', { id: slotId, preset: { ...basePreset, 'n-gpu-layers': '0' } }, '设置 CPU 运行', () => { refresh(true); refreshMultiSlots() })
                } else if (chosenDev && chosenDev !== '__cpu__' && (isAddStrata || isAddLlama)) {
                  const bindKey = isAddStrata ? 'strata' : targetBackend
                  post('config', { patch: { deviceBinding: { ...(c.deviceBinding || {}), [bindKey]: chosenDev } } }, '绑定运行设备', () => { refresh(true); refreshMultiSlots() })
                } else {
                  refresh(true)
                  refreshMultiSlots()
                }
              })
            },
          })) : null,
        children: addDlg ? h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          addDlg.lockedModel
            ? h('div', { className: 'dnp-modal-line is-to', 'data-testid': 'dnp-add-locked-model' },
              h('span', { style: { fontSize: 12, color: 'var(--hc-accent)', fontWeight: 650 } }, '目标模型'),
              h('strong', { style: { overflowWrap: 'anywhere' } }, addDlg.modelLabel || modelLeaf(addDlg.model)))
            : null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '用途角色'), h('div', { className: 'hc-form-hint' }, '决定默认能力标签和卡片配色')),
            h('select', {
              className: 'hc-select', value: addDlg.role,
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, role: e.target.value } })),
            }, roleOptions.map((r) => h('option', { key: r.id, value: r.id }, r.label)))),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '运行框架'), h('div', { className: 'hc-form-hint' }, addDlg.lockedModel ? '已筛选出兼容该模型的框架' : '切换后自动刷新匹配的模型列表与设备')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-backend', value: selectedAddBackend,
              onChange: (e) => setModals((m) => ({
                ...m,
                addSlot: {
                  ...m.addSlot,
                  backend: e.target.value,
                  model: m.addSlot.lockedModel ? m.addSlot.model : '',
                  modelBackend: m.addSlot.lockedModel ? m.addSlot.modelBackend : '',
                  device: '',
                  extraParams: {},
                  extraArgsText: '',
                  tablePlacement: '',
                  enableMtp: undefined,
                  enableMmproj: undefined,
                },
              })),
            }, addFrameList.map((fm) => h('option', { key: fm.id, value: fm.id }, fm.label)))),
          addDlg.lockedModel ? null : h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '选择模型'), h('div', { className: 'hc-form-hint' }, '仅列出当前所选框架支持的本地模型')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-model', value: addDlg.model,
              onChange: (e) => {
                const val = e.target.value
                const picked = addChoices.find((ch) => ch.value === val)
                setModals((m) => ({
                  ...m,
                  addSlot: {
                    ...m.addSlot,
                    model: val,
                    modelLabel: picked ? picked.label : '',
                    modelBackend: picked && picked.backend ? picked.backend : '',
                    tablePlacement: '',
                    enableMtp: undefined,
                    enableMmproj: undefined,
                  },
                }))
              },
            },
            h('option', { value: '' }, addChoices.length ? '请选择本地模型…' : '当前框架下暂无已安装模型'),
            addChoices.map((ch) => h('option', { key: ch.value, value: ch.value }, ch.label)))),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '运行设备'), h('div', { className: 'hc-form-hint' }, isMultiGpuMode ? '选择 GPU 显卡或 CPU（自动交给引擎决定）' : (isCpuPrefMode ? '当前为纯 CPU 模式，零显存占用' : '当前为单卡模式，仅列出首选主显卡与 CPU'))),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-device', value: addDlg.device || '',
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, device: e.target.value } })),
            },
            h('option', { value: '' }, isMultiGpuMode ? '自动（GPU）' : (isCpuPrefMode ? '自动（CPU）' : '自动（首选主卡）')),
            addDeviceOptions.map((d) => h('option', { key: d.value, value: d.value }, d.label)),
            (isAddLlama || isAddTts || isAddSd) ? h('option', { value: '__cpu__' }, isAddTts ? 'CPU（零显存占用）' : addCpuLabel) : null)),
          (!isAddTts && !isAddSd)
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '上下文大小'), h('div', { className: 'hc-form-hint' }, '留空由后台按显存自动探测最优值')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-ctx', value: String(addDlg.contextWindow || ''),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, contextWindow: e.target.value } })),
              },
              h('option', { value: '' }, '自动探测（推荐）'),
              h('option', { value: '4096' }, '4K (4096)'),
              h('option', { value: '8192' }, '8K (8192)'),
              h('option', { value: '16384' }, '16K (16384)'),
              h('option', { value: '32768' }, '32K (32768)'),
              h('option', { value: '65536' }, '64K (65536)'),
              h('option', { value: '131072' }, '128K (131072)'),
              h('option', { value: '262144' }, '256K (262144)'),
              h('option', { value: '524288' }, '512K (524288)'),
              h('option', { value: '1048576' }, '1M (1048576)')))
            : null,
          (!isAddTts && !isAddSd && addDlg && addDlg.model)
            ? h(AddSlotSpecialOptions, { addDlg, selectedAddBackend, setModals, postQuiet })
            : null,
          c.advancedHardwareMode === true
            ? renderDynamicFrameworkParams(selectedAddBackend, addDlg, setModals, isAddSdImg, isAddSdVid)
            : null,
          isAddSd
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '采样步数'), h('div', { className: 'hc-form-hint' }, 'Turbo/蒸馏模型建议 8 步，常规建议 20 步')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-steps', value: String(addDlg.steps || ''),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, steps: e.target.value } })),
              },
              h('option', { value: '' }, '自动推荐'),
              h('option', { value: '4' }, '4 步（极速）'),
              h('option', { value: '8' }, '8 步（Turbo）'),
              h('option', { value: '12' }, '12 步（均衡）'),
              h('option', { value: '20' }, '20 步（标准）'),
              h('option', { value: '30' }, '30 步（精细）')))
            : null,
          isAddSdImg
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认分辨率'), h('div', { className: 'hc-form-hint' }, '显存 ≤8G 推荐 768×768')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-size', value: String(addDlg.size || '1024x1024'),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, size: e.target.value } })),
              },
              h('option', { value: '512x512' }, '512×512'),
              h('option', { value: '768x768' }, '768×768'),
              h('option', { value: '1024x1024' }, '1024×1024'),
              h('option', { value: '1280x720' }, '1280×720')))
            : null,
          isAddTts
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认语速'), h('div', { className: 'hc-form-hint' }, '其余显存/设备参数由后台自动管理')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-speed', value: String(addDlg.speed || '1'),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, speed: e.target.value } })),
              },
              h('option', { value: '0.85' }, '0.85x'),
              h('option', { value: '1' }, '1.0x（推荐）'),
              h('option', { value: '1.15' }, '1.15x'),
              h('option', { value: '1.3' }, '1.3x')))
            : null,
          h('div', { className: 'hc-form-hint', style: { marginTop: 4 } },
            '点击「添加并一键启动」时，后台会自动检查并安装缺失框架，按本机显存/内存探测最优底层参数（-ngl / MoE 分层 / Flash Attention），你只需关注上方关键值。')) : null,
      })

      // 3. 图形化启动参数弹窗（完整常用 / 高级 + 命令行 / Strata / ONNX TTS 自动切换）
      const argsDlg = modals.args
      const isArgsTts = !!(argsDlg && argsDlg.isTts)
      const isArgsStrata = !!(argsDlg && isStrataFramework(argsDlg.backend))
      const isArgsFlm = !!(argsDlg && !isArgsTts && argsDlg.backend === 'flm')
      const isArgsOga = !!(argsDlg && !isArgsTts && argsDlg.backend === 'amd-hybrid')
      const isArgsLlama = !!(argsDlg && !isArgsTts && !isArgsStrata && !isArgsFlm && !isArgsOga)
      const argsSlotObj = argsDlg ? ((Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id) || null) : null
      const strataFamily = (() => {
        if (!isArgsStrata || !argsDlg) return 'generic'
        const hint = [argsSlotObj && argsSlotObj.model, argsSlotObj && argsSlotObj.serveModel, argsSlotObj && argsSlotObj.name, argsDlg.name, argsDlg.id].filter(Boolean).join(' ')
        if (/qwen4|qwen-4|q4_lite/i.test(hint)) return 'qwen4'
        if (/ling[-_.\s]*3\.?2|ling32/i.test(hint)) return 'ling'
        if (/hy4[-_.\s]*flash|hy4/i.test(hint)) return 'hy4'
        if (/inkling/i.test(hint)) return 'inkling'
        if (/nemochonk/i.test(hint)) return 'nemochonk'
        if (/qwen3\.?8|qwen3\.?6|unsloth/i.test(hint)) return 'qwen3'
        return 'generic'
      })()
      const STRATA_FAMILY_LABELS = { qwen4: 'Qwen4', ling: 'Ling-3.2-Air', hy4: 'Hy4-Flash', inkling: 'Inkling', nemochonk: 'NemoChonk', qwen3: 'Qwen3', generic: '' }
      const LLAMA_MOE_ONLY_KEYS = new Set(['n-cpu-moe', 'cpu-moe', 'moe-cache-mib', 'moe-cache-fit', 'moe-cache-host-mib', 'moe-cache-cpu-share'])
      const LLAMA_DRAFT_ONLY_KEYS = new Set(['spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling', 'n-gpu-layers-draft', 'ctx-size-draft', 'cache-type-k-draft', 'cache-type-v-draft'])
      const isParamApplicable = (item, groupId = '') => {
        if (!item || !argsDlg) return false
        if (isArgsStrata) {
          if (strataFamily !== 'generic') {
            if (Array.isArray(item.families) && !item.families.includes(strataFamily)) return false
            if (Array.isArray(item.excludeFamilies) && item.excludeFamilies.includes(strataFamily)) return false
          }
          return true
        }
        if (isArgsLlama) {
          const isEmbed = !!(argsSlotObj && argsSlotObj.embed === true)
          if (isEmbed && (groupId === 'sampling' || groupId === 'adv-sampling' || groupId === 'adv-spec')) return false
          const ml = argsDlg.modelLimits || {}
          const confirmedDense = Number(ml.blockCount) > 0 && !(Number(ml.expertCount) > 1)
          if (confirmedDense && LLAMA_MOE_ONLY_KEYS.has(item.key)) return false
          if (item.key === 'no-mmproj-offload' && (!argsDlg.availableMmproj || argsDlg.disableMmproj)) return false
          if (LLAMA_DRAFT_ONLY_KEYS.has(item.key) && (!argsDlg.availableMtp || argsDlg.disableMtp)) return false
        }
        return true
      }
      const filterParamGroups = (groups) => (Array.isArray(groups) ? groups : [])
        .map((g) => ({ ...g, items: (g.items || []).filter((it) => isParamApplicable(it, g.id)) }))
        .filter((g) => g.items.length > 0)
      const setArgParam = (key, val) => setModals((m) => {
        if (!m.args) return m
        const next = { ...(m.args.params || {}) }
        if (val === '' || val == null) delete next[key]
        else next[key] = String(val)
        let nextChanged = m.args.changedKeys
        if (nextChanged && Object.prototype.hasOwnProperty.call(nextChanged, key)) {
          nextChanged = { ...nextChanged }
          delete nextChanged[key]
        }
        return { ...m, args: { ...m.args, params: next, changedKeys: nextChanged } }
      })
      const setTtsArg = (key, val) => setModals((m) => {
        if (!m.args) return m
        return { ...m, args: { ...m.args, ttsParams: { ...(m.args.ttsParams || {}), [key]: String(val) } } }
      })
      const saveArgs = () => {
        if (!argsDlg) return
        if (argsDlg.isTts) {
          const tp = argsDlg.ttsParams || {}
          const speedNum = Number(tp.speed)
          const srNum = Number(tp.sampleRate)
          post('config', {
            patch: {
              tts: {
                ...(c.tts || {}),
                speed: Number.isFinite(speedNum) ? Math.max(0.5, Math.min(2.0, speedNum)) : 1.0,
                sampleRate: Number.isFinite(srNum) ? srNum : 24000,
                provider: String(tp.provider || 'auto'),
                deviceId: String(tp.deviceId == null ? '' : tp.deviceId),
              },
            },
          }, '保存语音参数', () => { closeModal('args'); refresh(true) })
          return
        }
        const cleanPreset = {}
        const errs = []
        Object.entries(argsDlg.params || {}).forEach(([k, v]) => {
          if (v === '' || v == null) return
          const sv = String(v).trim()
          const lim = typeof NUMERIC_PARAM_LIMITS !== 'undefined' && NUMERIC_PARAM_LIMITS.get ? NUMERIC_PARAM_LIMITS.get(k) : null
          if (lim && !(k === 'n-gpu-layers' && /^(?:all|auto)$/i.test(sv))) {
            const n = Number(sv)
            if (!Number.isFinite(n) || (lim.min != null && n < lim.min) || (lim.max != null && n > lim.max)) {
              errs.push(`${k} 须在 ${lim.min ?? '-∞'}–${lim.max ?? '+∞'} 之间（当前 ${sv}）`)
            }
          }
          cleanPreset[k] = sv
        })
        if (errs.length) {
          setError('启动参数校验失败：' + errs.join('；'))
          return
        }
        const hasMmproj = !!argsDlg.availableMmproj
        const hasMtp = !!argsDlg.availableMtp
        const supportsAuxModules = isArgsLlama || isArgsStrata
        const body = {
          id: argsDlg.id,
          argsText: argsDlg.raw,
          preset: cleanPreset,
          ...(supportsAuxModules && (hasMmproj || argsDlg.disableMmproj) ? { disableMmproj: !!argsDlg.disableMmproj } : {}),
          ...(supportsAuxModules && (hasMtp || argsDlg.disableMtp) ? { disableMtp: !!argsDlg.disableMtp } : {}),
        }
        post('slot/args', body, '保存启动参数', (data) => {
          const rejected = data && Array.isArray(data.presetRejected) ? data.presetRejected : []
          const ignored = data && Array.isArray(data.ignored) ? data.ignored : []
          if (rejected.length || ignored.length) {
            const parts = []
            if (rejected.length) parts.push('拒绝 ' + rejected.map((r) => (r && (r.key || r)) || '').filter(Boolean).join('、'))
            if (ignored.length) parts.push('忽略 ' + ignored.join('、'))
            setNotice('已保存启动参数（部分项未生效：' + parts.join('；') + '）')
          }
          closeModal('args'); refresh(true); refreshMultiSlots()
        })
      }
      const normDiffVal = (v) => (v == null ? '' : String(v).trim())
      const changedMap = (argsDlg && argsDlg.changedKeys && typeof argsDlg.changedKeys === 'object') ? argsDlg.changedKeys : {}
      const changedKeysList = Object.keys(changedMap)
      const labelOfParamKey = (key) => {
        if (key === '__raw__') return '额外命令行'
        if (key === '__disableMmproj__') return isArgsStrata ? '视觉模块开关' : 'mmproj 开关'
        if (key === '__disableMtp__') return 'MTP 模块开关'
        const allGroups = [...STRATA_PARAM_GROUPS, { items: STRATA_MTP_PARAM_ITEMS }, ...PARAM_GROUPS, ...ADV_PARAM_GROUPS, ...FLM_PARAM_GROUPS, ...OGA_PARAM_GROUPS]
        for (const g of allGroups) {
          const hit = (g.items || []).find((it) => it && it.key === key)
          if (hit && hit.label) return hit.label
        }
        return key
      }
      const clearHighlightKey = (argsState, key) => {
        if (!argsState || !argsState.changedKeys || !Object.prototype.hasOwnProperty.call(argsState.changedKeys, key)) {
          return argsState && argsState.changedKeys
        }
        const next = { ...argsState.changedKeys }
        delete next[key]
        return next
      }
      const renderParamItem = (item) => {
        const curRaw = argsDlg && argsDlg.params ? argsDlg.params[item.key] : undefined
        const hasVal = curRaw !== undefined && curRaw !== '' && curRaw !== null
        const valStr = hasVal ? String(curRaw) : ''
        const diff = changedMap[item.key] || null
        const memTagBadge = item.memTag
          ? h('span', { className: 'hc-mem-tag', 'data-testid': 'dnp-param-memtag-' + item.key }, item.memTag)
          : null
        const diffBadge = diff
          ? h('span', { className: 'hc-change-badge', 'data-testid': 'dnp-param-diff-' + item.key }, '已更新 · 原 ' + (diff.before || '默认'))
          : null
        const clearBtn = hasVal
          ? h('button', { type: 'button', className: 'hc-param-clear', title: '恢复默认', onClick: () => setArgParam(item.key, '') }, '× 默认')
          : null
        if (item.kind === 'slider') {
          const hwCpu = backends && backends.hardware && backends.hardware.cpu ? backends.hardware.cpu : null
          const cpuMax = Math.max(4, Number((hwCpu && (hwCpu.physical || hwCpu.logical)) || 0) || 64)
          const ml = (argsDlg && argsDlg.modelLimits) || {}
          const modelCtxMax = Number(ml.contextLength) > 0 ? Number(ml.contextLength) : 0
          const modelBlockMax = Number(ml.blockCount) > 0 ? Number(ml.blockCount) : 0
          const formatCtxLabel = (n) => (n >= 1048576 && n % 1048576 === 0 ? (n / 1048576) + 'M' : (n >= 1024 && n % 1024 === 0 ? (n / 1024) + 'K' : String(n)))
          const max = item.key === 'ctx-size'
            ? (modelCtxMax > 0 ? modelCtxMax : 131072)
            : (item.key === 'n-gpu-layers' ? (modelBlockMax > 0 ? modelBlockMax : 99) : (item.key === 'threads' ? cpuMax : Math.min(Number(item.max) || 64, 64)))
          const min = item.key === 'ctx-size' ? Math.min(modelCtxMax > 0 ? Math.min(512, modelCtxMax) : 1024, max) : (Number(item.min) || 0)
          const step = item.key === 'ctx-size' ? (max >= 4096 ? 1024 : 128) : (Number(item.step) || 1)
          const isAll = item.allowAll && valStr === 'all'
          const numVal = isAll ? max : (hasVal ? Number(valStr) : (item.fallback === 'all' ? max : (Number(item.fallback) || min)))
          const ctxPresets = item.key === 'ctx-size' ? (() => {
            const base = [2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576].filter((v) => v >= min && v <= max)
            if (modelCtxMax > 0 && !base.includes(modelCtxMax)) base.push(modelCtxMax)
            return base
          })() : []
          return h('div', {
            key: item.key,
            className: 'hc-param-cell is-wide' + (diff ? ' is-changed' : ''),
            'data-param-key': item.key,
            'data-changed': diff ? 'true' : undefined,
          },
            h('div', { className: 'hc-param-cell-top' },
              h('span', { className: 'hc-param-label' }, item.label, ' ', h('span', { style: { fontSize: 10.5, color: 'var(--hc-ink-3)', fontWeight: 400 } }, '(' + item.key + ')'), memTagBadge),
              h('div', { className: 'hc-param-ctl' },
                diffBadge,
                item.allowAll ? h('button', {
                  type: 'button', className: 'hc-param-clear',
                  style: isAll ? { color: 'var(--hc-accent)', fontWeight: 700 } : undefined,
                  onClick: () => setArgParam(item.key, 'all'),
                }, '全部 GPU') : null,
                item.key === 'ctx-size'
                  ? h('input', {
                    type: 'number', className: 'hc-input is-mono', 'data-testid': 'dnp-param-ctx-size',
                    min: 128, max: Math.max(max, 1048576), step: 128,
                    style: { width: 96, padding: '2px 6px', height: 24, fontSize: 11.5 },
                    value: valStr, placeholder: '默认',
                    onChange: (e) => setArgParam(item.key, e.target.value),
                  })
                  : h('span', { className: 'hc-slider-val' }, hasVal ? (isAll ? 'all' : valStr) : '默认'),
                clearBtn)),
            h('input', {
              type: 'range', className: 'hc-range', min, max, step,
              'data-testid': item.key === 'ctx-size' ? 'dnp-slider-ctx-size' : undefined,
              value: Math.max(min, Math.min(max, Number.isFinite(numVal) ? numVal : min)),
              onChange: (e) => {
                const v = Number(e.target.value)
                setArgParam(item.key, item.allowAll && v >= max ? 'all' : v)
              },
            }),
            item.key === 'ctx-size' || (item.key === 'n-gpu-layers' && modelBlockMax > 0)
              ? h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--hc-ink-3)', marginTop: 2 } },
                h('span', null, item.key === 'ctx-size' ? formatCtxLabel(min) : String(min)),
                h('span', { 'data-testid': item.key === 'ctx-size' ? 'dnp-ctx-scale-max' : undefined },
                  item.key === 'ctx-size'
                    ? (modelCtxMax > 0 ? ('模型文件上限 ' + modelCtxMax + ' (' + formatCtxLabel(modelCtxMax) + ')') : ('参考上限 ' + formatCtxLabel(max) + '（未读到模型头）'))
                    : ('模型总层数 ' + modelBlockMax)))
              : null,
            ctxPresets.length
              ? h('div', { 'data-testid': 'dnp-ctx-presets', style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                ctxPresets.map((v) => {
                  const active = hasVal && Number(valStr) === v
                  const isModelMax = modelCtxMax > 0 && v === modelCtxMax
                  return h('button', {
                    key: v, type: 'button', className: 'hc-param-clear',
                    'data-testid': isModelMax ? 'dnp-ctx-preset-max' : ('dnp-ctx-preset-' + v),
                    style: active ? { color: 'var(--hc-accent)', borderColor: 'var(--hc-accent)', fontWeight: 700 } : undefined,
                    onClick: () => setArgParam('ctx-size', v),
                  }, isModelMax ? (formatCtxLabel(v) + ' 最大') : formatCtxLabel(v))
                }))
              : null,
            item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
        }
        if (item.kind === 'select') {
          return h('div', {
            key: item.key,
            className: 'hc-param-cell' + (diff ? ' is-changed' : ''),
            'data-param-key': item.key,
            'data-changed': diff ? 'true' : undefined,
          },
            h('div', { className: 'hc-param-cell-top' },
              h('span', { className: 'hc-param-label' }, item.label, memTagBadge),
              h('div', { className: 'hc-param-ctl' }, diffBadge, clearBtn)),
            h('select', {
              className: 'hc-select', style: { maxWidth: '100%' }, value: valStr,
              'data-testid': 'dnp-param-' + item.key,
              onChange: (e) => setArgParam(item.key, e.target.value),
            }, (item.options || []).map((opt) => h('option', { key: String(opt), value: String(opt) }, opt === '' ? '默认（无）' : String(opt)))),
            item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
        }
        return h('div', {
          key: item.key,
          className: 'hc-param-cell' + (diff ? ' is-changed' : ''),
          'data-param-key': item.key,
          'data-changed': diff ? 'true' : undefined,
        },
          h('div', { className: 'hc-param-cell-top' },
            h('span', { className: 'hc-param-label' }, item.label, memTagBadge),
            h('div', { className: 'hc-param-ctl' }, diffBadge, clearBtn)),
          h('input', {
            type: item.kind === 'text' ? 'text' : 'number', className: 'hc-input is-mono', style: { maxWidth: '100%' },
            value: valStr, placeholder: item.placeholder != null ? ('默认 ' + item.placeholder) : '默认',
            ...(item.kind === 'text' ? {} : { min: item.min, max: item.max }),
            'data-testid': 'dnp-param-' + item.key,
            onChange: (e) => setArgParam(item.key, e.target.value),
          }),
          item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
      }
      const basicGroups = filterParamGroups(isArgsStrata ? STRATA_PARAM_GROUPS : (isArgsFlm ? FLM_PARAM_GROUPS : (isArgsOga ? OGA_PARAM_GROUPS : PARAM_GROUPS)))
      const advGroups = filterParamGroups(isArgsLlama ? ADV_PARAM_GROUPS : [])
      const canAutoTune = !!(argsDlg && !isArgsTts && !(argsSlotObj && argsSlotObj.embed === true) && !argsDlg.embed && (isArgsStrata || String(argsDlg.backend || '').startsWith('llamacpp')))
      const at = autoTune || { state: 'idle' }
      const atRunning = at.state === 'running'
      const atForThis = !!(argsDlg && at.slotId === argsDlg.id)
      const TUNE_PROFILES = [
        { id: 'speed', label: '速度最快', hint: isArgsStrata ? '接入 Strata 原生 --tune quick --tune-allow-small，优先压缩 KV 与激进投机，最大化生成速度' : '接入原生 llama-fit-params + MoE --moe-cache-fit 规划起点，并做去重实测；收紧显存余量、偏重生成速度' },
        { id: 'balanced', label: '能力均衡', hint: isArgsStrata ? '接入 Strata 原生 --tune quick 校准，在显存安全余量内平衡速度与输出精度' : '接入原生 llama-fit-params + MoE --moe-cache-fit 规划起点，在显存安全余量内平衡生成与预填充速度' },
        { id: 'quality', label: '质量最优', hint: isArgsStrata ? '接入 Strata 原生 --tune thorough 校准，优先无损 FP16 KV 与保守确定性设置' : '接入原生 llama-fit-params 规划起点，优先无损 F16 KV 缓存与保守投机深度' },
        { id: 'longctx', label: '长上下文', hint: isArgsStrata ? '接入 Strata 原生 --tune quick + --kv-grow 动态 KV，拉高上下文并偏重预填充吞吐' : '接入原生 llama-fit-params 规划长上下文起点，优先高压缩 KV 与预填充吞吐' },
        { id: 'custom', label: '当前配置', hint: '锁定已保存的上下文、KV 量化、思考/推理力度、投机等设定，仅对其余未锁定项做原生校准与稳态微调（修改参数后请先点「保存」）' },
      ]
      const curProfile = ['speed', 'balanced', 'quality', 'longctx', 'custom'].includes(String(argsDlg && argsDlg.tuneProfile || ''))
        ? argsDlg.tuneProfile
        : 'balanced'
      const curProfileMeta = TUNE_PROFILES.find((p) => p.id === curProfile) || TUNE_PROFILES[1]
      const runProfileMeta = TUNE_PROFILES.find((p) => p.id === at.profile) || null
      const atBar = canAutoTune ? h('div', { className: 'hc-autotune-bar', 'data-testid': 'dnp-args-autotune-bar' },
        atRunning
          ? h(React.Fragment, null,
            h('div', { className: 'hc-autotune-row' },
              h('span', { style: { fontSize: 12, fontWeight: 650, color: 'var(--hc-accent)', display: 'inline-flex', alignItems: 'center', gap: 6 } },
                h('span', { className: 'hc-spin' }),
                '正在实测寻优（' + (at.slotId || argsDlg.id) + (runProfileMeta ? ' · ' + runProfileMeta.label : '') + '）…'),
              h(Btn, {
                label: '取消寻优', kind: 'danger', small: true, 'data-testid': 'dnp-args-autotune-cancel',
                onClick: () => post('slot/auto-tune/cancel', {}, '取消自动寻优', () => refresh(true)),
              })),
            h('div', { className: 'hc-progress is-indet' }, h('i', null)),
            at.line ? h('div', { className: 'hc-autotune-log', title: at.line }, at.line) : null)
          : h(React.Fragment, null,
            h('div', { className: 'hc-autotune-row' },
              h('div', { style: { minWidth: 0 } },
                h('div', { style: { fontSize: 12, fontWeight: 680, color: 'var(--hc-ink)', display: 'inline-flex', alignItems: 'center', gap: 5 } },
                  h(Icon, { name: 'spark', size: 13 }), '自动最优参数'),
                h('div', { className: 'hc-param-hint' }, curProfileMeta.hint)),
              argsDlg.confirmTune
                ? h('div', { style: { display: 'inline-flex', gap: 6 } },
                  h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setModals((m) => ({ ...m, args: { ...m.args, confirmTune: false } })) }),
                  h(Btn, {
                    label: '确认开始', kind: 'primary', small: true, icon: 'zap', 'data-testid': 'dnp-args-autotune-confirm',
                    disabled: busy || conflict,
                    onClick: () => {
                      setModals((m) => ({ ...m, args: { ...m.args, confirmTune: false } }))
                      post('slot/auto-tune/start', { id: argsDlg.id, profile: curProfile }, '启动自动寻优（' + curProfileMeta.label + '）', () => refresh(true))
                    },
                  }))
                : h(Btn, {
                  label: '自动最优', kind: 'secondary', small: true, icon: 'zap', 'data-testid': 'dnp-args-autotune-btn',
                  disabled: busy || conflict,
                  onClick: () => setModals((m) => ({ ...m, args: { ...m.args, confirmTune: true } })),
                })),
            h('div', { className: 'hc-autotune-profiles', 'data-testid': 'dnp-args-autotune-profiles', style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 } },
              TUNE_PROFILES.map((p) => h('button', {
                key: p.id,
                type: 'button',
                'data-testid': 'dnp-args-autotune-profile-' + p.id,
                className: 'hc-btn hc-btn-sm ' + (curProfile === p.id ? 'hc-btn-primary' : 'hc-btn-ghost'),
                onClick: () => setModals((m) => ({ ...m, args: { ...m.args, tuneProfile: p.id } })),
              }, p.label))),
            argsDlg.confirmTune
              ? h('div', { className: 'hc-param-hint', style: { color: 'var(--hc-warn)' } }, '将先暂停当前推理引擎以释放显存，按「' + curProfileMeta.label + '」模式执行原生自举荐 + 实测寻优，完成后自动写回配置。')
              : null,
            atForThis && at.state === 'done'
              ? h('div', { className: 'hc-autotune-row', style: { color: 'var(--hc-ok)', fontSize: 11.5 } },
                h('span', null, '✓ ' + (at.line || '已完成自动寻优并写入配置')),
                h(Btn, {
                  label: '回填到表单', kind: 'ok', small: true, 'data-testid': 'dnp-args-autotune-fillback',
                  onClick: () => {
                    const latestSlot = (Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id)
                    if (!latestSlot) return
                    const oldParams = argsDlg.params || {}
                    const nextParams = { ...(latestSlot.preset || {}) }
                    const oldRaw = normDiffVal(argsDlg.raw)
                    const nextRaw = Array.isArray(latestSlot.extraArgs) ? latestSlot.extraArgs.join(' ').trim() : ''
                    const changed = {}
                    const keySet = new Set([...Object.keys(oldParams), ...Object.keys(nextParams)])
                    for (const k of keySet) {
                      const before = normDiffVal(oldParams[k])
                      const after = normDiffVal(nextParams[k])
                      if (before !== after) changed[k] = { before, after, label: labelOfParamKey(k) }
                    }
                    if (oldRaw !== nextRaw) changed.__raw__ = { before: oldRaw, after: nextRaw, label: labelOfParamKey('__raw__') }
                    if (!!argsDlg.disableMmproj !== !!latestSlot.disableMmproj) {
                      changed.__disableMmproj__ = {
                        before: argsDlg.disableMmproj ? '关闭' : '开启',
                        after: latestSlot.disableMmproj ? '关闭' : '开启',
                        label: labelOfParamKey('__disableMmproj__'),
                      }
                    }
                    if (!!argsDlg.disableMtp !== !!latestSlot.disableMtp) {
                      changed.__disableMtp__ = {
                        before: argsDlg.disableMtp ? '关闭' : '开启',
                        after: latestSlot.disableMtp ? '关闭' : '开启',
                        label: labelOfParamKey('__disableMtp__'),
                      }
                    }
                    const rawKeySet = new Set(['__raw__', ...advGroups.flatMap((g) => (g.items || []).map((it) => it.key))])
                    const cKeys = Object.keys(changed)
                    const hasRawChange = cKeys.some((k) => rawKeySet.has(k))
                    const hasGuiChange = cKeys.some((k) => !rawKeySet.has(k))
                    const nextMode = (!hasGuiChange && hasRawChange) ? 'raw' : argsDlg.mode
                    setModals((m) => ({
                      ...m,
                      args: {
                        ...m.args,
                        mode: nextMode,
                        disableMmproj: !!latestSlot.disableMmproj,
                        disableMtp: !!latestSlot.disableMtp,
                        mmproj: String(latestSlot.mmproj || ''),
                        mtp: String(latestSlot.mtp || ''),
                        availableMmproj: String(latestSlot.availableMmproj || latestSlot.mmproj || ''),
                        availableMtp: String(latestSlot.availableMtp || latestSlot.mtp || ''),
                        modelLimits: latestSlot.modelLimits && typeof latestSlot.modelLimits === 'object' ? { ...latestSlot.modelLimits } : m.args.modelLimits,
                        params: nextParams,
                        raw: nextRaw,
                        changedKeys: changed,
                        fillBackInfo: { count: cKeys.length, at: Date.now() },
                      },
                    }))
                  },
                }))
              : null,
            atForThis && at.state === 'failed'
              ? h('div', { className: 'hc-autotune-log', style: { color: 'var(--hc-err)' }, title: at.error || at.line }, '寻优失败：' + (at.error || at.line || '未知错误'))
              : null)) : null
      const footprintBar = (argsDlg && !isArgsTts) ? (() => {
        const p = argsDlg.params || {}
        const slotObj = (Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id) || null
        const modList = Array.isArray(allModels) ? allModels : []
        const targetPath = String((slotObj && (slotObj.serveModel || slotObj.model)) || '').toLowerCase().replace(/\\/g, '/')
        const matchedMod = modList.find((m) => {
          const mp = String((m && (m.path || m.file || m.dir)) || '').toLowerCase().replace(/\\/g, '/')
          return mp && targetPath && (mp === targetPath || targetPath.startsWith(mp + '/') || mp.startsWith(targetPath + '/'))
        }) || null
        const rawBytes = Number((matchedMod && (matchedMod.sizeBytes || matchedMod.size)) || (slotObj && slotObj.sizeBytes) || 0)
        const modelMB = rawBytes > 0
          ? Math.round(rawBytes / (1024 * 1024))
          : (Number(matchedMod && matchedMod.sizeMB) > 0 ? Math.round(Number(matchedMod.sizeMB)) : (isArgsStrata ? 25000 : 12000))
        const ctxVal = Number(p['ctx-size']) || Number(slotObj && slotObj.contextWindow) || (isArgsStrata ? 32768 : 8192)
        const parVal = Math.max(1, Number(p.parallel) || 1)
        const visionMB = (argsDlg.availableMmproj && !argsDlg.disableMmproj) ? 880 : 0
        const mtpMB = (argsDlg.availableMtp && !argsDlg.disableMtp) ? 380 : 0
        const sched = (ctx.s && ctx.s.scheduler) || null
        const budgets = (sched && sched.budgets) || {}
        const schedGpus = Array.isArray(sched && sched.gpus) ? sched.gpus : []
        const prefGpu = String(c.preferredGpu || '').trim().toLowerCase()
        let activeGpus = schedGpus
        if (/^\d+(?:,\d+)*$/.test(prefGpu)) {
          const allow = new Set(prefGpu.split(',').map((x) => x.trim()))
          const f = schedGpus.filter((g) => g && g.index != null && allow.has(String(g.index)))
          if (f.length) activeGpus = f
        } else if (isArgsStrata || String(argsDlg.backend || '').endsWith('-cuda')) {
          const nv = schedGpus.filter((g) => g && /nvidia|tesla|rtx|gtx|quadro/i.test(String(g.name || '') + ' ' + String(g.vendor || '')))
          if (nv.length) activeGpus = nv
        }
        const gpuTotalMB = activeGpus.reduce((sum, g) => sum + (Number(g.vramTotalMB) || Number(g.vramBudgetMB) || 0), 0)
          || (Array.isArray(addPhysGpus) && addPhysGpus[0] ? (Number(addPhysGpus[0].vramMB) || 0) : 0)
        const sysRamTotalMB = Number(budgets.totalRamMB) || Number(backends && backends.hardware && backends.hardware.memory && backends.hardware.memory.totalMB) || 32768
        const sysRamFreeMB = Number(budgets.freeRamMB) || 0
        const userVramBudMB = Number(p['vram-budget-gib']) > 0 ? Math.round(Number(p['vram-budget-gib']) * 1024) : 0
        const userRamBudMB = Number(p['ram-budget-gib']) > 0 ? Math.round(Number(p['ram-budget-gib']) * 1024) : 0
        const vramDenomMB = userVramBudMB > 0 ? (gpuTotalMB > 0 ? Math.min(gpuTotalMB, userVramBudMB) : userVramBudMB) : (gpuTotalMB || 16384)
        const ramDenomMB = userRamBudMB > 0 ? userRamBudMB : (Number(budgets.ramBudgetMB) || sysRamTotalMB)

        let kvMB = 0
        let estVramMB = 0
        let estRamMB = 0
        let vramSub = ''
        let ramSub = ''
        if (isArgsStrata) {
          const kvKind = String(p['kv-quant'] || 'int8').trim().toLowerCase()
          const kvResident = String(p['kv-mode'] || '').trim().toLowerCase() === 'resident'
          const userReserveMB = Number(p['vram-reserve-mib']) >= 128 ? Math.floor(Number(p['vram-reserve-mib'])) : 700
          const ramKeepGib = Number(p['ram-keep-gib']) > 0 ? Number(p['ram-keep-gib']) : 0
          const pleIo = String(p['ple-io'] || 'direct').trim().toLowerCase()
          const pleRamMB = (pleIo === 'ram' || pleIo === 'anon') ? 11500 : 0
          const convCacheMB = (p['conversation-cache-mib'] != null && p['conversation-cache-mib'] !== '' && Number.isFinite(Number(p['conversation-cache-mib'])))
            ? Math.max(0, Math.round(Number(p['conversation-cache-mib'])))
            : 2048
          const bytesPerCell = kvKind === 'fp16' ? 2112 : (kvKind === 'q4_0' ? 544 : (kvKind === 'k8v4' ? 816 : 1056))
          kvMB = Math.round((ctxVal * parVal * bytesPerCell) / (1024 * 1024))
          const overheadMB = 950
          const gpuKvMB = kvResident ? 0 : kvMB
          const totalNeedMB = modelMB + gpuKvMB + visionMB + mtpMB + overheadMB
          const vramCapMB = Math.max(1024, vramDenomMB - userReserveMB)
          const fixedGpuMB = Math.round(gpuKvMB + visionMB + mtpMB + overheadMB + Math.min(modelMB, 4600))
          estVramMB = Math.min(totalNeedMB, Math.max(fixedGpuMB, vramCapMB))
          if (estVramMB > vramDenomMB) estVramMB = Math.min(totalNeedMB, vramDenomMB + Math.round((fixedGpuMB - vramDenomMB) * 0.5))
          const spillMB = Math.max(0, totalNeedMB - estVramMB)
          estRamMB = spillMB + (kvResident ? kvMB : 0) + pleRamMB + convCacheMB + 1200
          const effRamCapMB = ramKeepGib > 0 ? Math.max(4096, sysRamTotalMB - Math.round(ramKeepGib * 1024)) : ramDenomMB
          vramSub = (kvResident ? 'KV 常驻内存' : ('KV ' + fmtMb(kvMB) + '（' + kvKind + '）'))
            + ' · 预留 ' + userReserveMB + ' MB'
            + (visionMB ? ' · 视觉 ' + fmtMb(visionMB) : '')
            + (mtpMB ? ' · MTP ' + fmtMb(mtpMB) : '')
          ramSub = (pleRamMB ? ('PLE ' + fmtMb(pleRamMB) + ' · ') : '')
            + (kvResident ? ('KV 常驻 ' + fmtMb(kvMB) + ' · ') : '')
            + (convCacheMB ? ('对话缓存≤' + fmtMb(convCacheMB) + ' · ') : '')
            + (ramKeepGib > 0 ? ('保留系统 ' + ramKeepGib + 'G（限 ~' + fmtMb(effRamCapMB) + '）') : (sysRamFreeMB > 0 ? ('系统当前剩余 ' + fmtMb(sysRamFreeMB)) : ('内存池上限 ' + fmtMb(ramDenomMB))))
        } else if (isArgsLlama) {
          const ml = (argsDlg && argsDlg.modelLimits) || {}
          const blocks = Number(ml.blockCount) > 0 ? Number(ml.blockCount) : 32
          const kvFactor = (t) => (/q4/i.test(t) ? 0.56 : (/q8/i.test(t) ? 1.06 : 2.0))
          const tk = String(p['cache-type-k'] || 'q8_0')
          const tv = String(p['cache-type-v'] || 'q8_0')
          kvMB = Math.round((ctxVal * parVal / 1024) * (blocks / 32) * 16 * ((kvFactor(tk) + kvFactor(tv)) / 2))
          const nglRaw = String(p['n-gpu-layers'] ?? 'all').trim().toLowerCase()
          const isCpuOnly = nglRaw === '0'
          const gpuLayerFrac = isCpuOnly ? 0 : ((nglRaw === '' || nglRaw === 'all' || nglRaw === 'auto') ? 1 : Math.min(1, Math.max(0, Number(nglRaw) / blocks)))
          const nCpuMoe = Number(p['n-cpu-moe']) > 0 ? Math.min(blocks, Number(p['n-cpu-moe'])) : 0
          const moeOffloadFrac = nCpuMoe > 0 ? (nCpuMoe / blocks) * 0.78 : 0
          const gpuWeightMB = Math.round(modelMB * gpuLayerFrac * (1 - moeOffloadFrac))
          const ramWeightMB = Math.max(0, modelMB - gpuWeightMB)
          estVramMB = isCpuOnly ? 0 : (gpuWeightMB + kvMB + visionMB + mtpMB + 700)
          estRamMB = ramWeightMB + (isCpuOnly ? (kvMB + visionMB + mtpMB) : 0) + 900
          vramSub = isCpuOnly ? '纯 CPU 模式（零显存占用）' : ('权重 ' + fmtMb(gpuWeightMB) + ' + KV ' + fmtMb(kvMB) + (visionMB ? ' + 视觉' : '') + (mtpMB ? ' + MTP' : ''))
          ramSub = (ramWeightMB > 0 ? ('CPU 分担权重 ' + fmtMb(ramWeightMB) + ' · ') : '') + (sysRamFreeMB > 0 ? ('系统当前剩余 ' + fmtMb(sysRamFreeMB)) : ('内存上限 ' + fmtMb(ramDenomMB)))
        } else {
          kvMB = Math.round((ctxVal * parVal / 1024) * 18)
          estVramMB = 0
          estRamMB = modelMB + kvMB + 800
          vramSub = '统一共享内存 / NPU 模式'
          ramSub = '权重 ' + fmtMb(modelMB) + ' + KV ' + fmtMb(kvMB) + (sysRamFreeMB > 0 ? (' · 系统剩余 ' + fmtMb(sysRamFreeMB)) : '')
        }
        const vramPct = vramDenomMB > 0 ? Math.min(100, Math.round((estVramMB / vramDenomMB) * 100)) : 0
        const ramPct = ramDenomMB > 0 ? Math.min(100, Math.round((estRamMB / ramDenomMB) * 100)) : 0
        const vramOver = vramDenomMB > 0 && estVramMB > vramDenomMB
        const ramOver = ramDenomMB > 0 && estRamMB > ramDenomMB
        const ramTightSys = sysRamFreeMB > 0 && estRamMB > sysRamFreeMB * 1.15
        const overallTone = (vramOver || ramOver) ? 'err' : ((vramPct >= 88 || ramPct >= 85 || ramTightSys) ? 'warn' : 'ok')
        const overallText = (vramOver || ramOver) ? '可能超限' : ((vramPct >= 88 || ramPct >= 85 || ramTightSys) ? '占用偏紧' : '空间充裕')
        const vramFillStyle = { width: vramPct + '%', ...(vramOver ? { background: 'var(--hc-err)' } : (vramPct >= 88 ? { background: 'var(--hc-warn)' } : {})) }
        const ramFillStyle = { width: ramPct + '%', ...(ramOver ? { background: 'var(--hc-err)' } : (ramPct >= 85 ? { background: 'var(--hc-warn)' } : {})) }
        return h('div', { className: 'hc-autotune-bar', 'data-testid': 'dnp-args-footprint-preview', style: { marginTop: 8 } },
          h('div', { className: 'hc-autotune-row', style: { marginBottom: 8 } },
            h('div', { style: { fontSize: 12, fontWeight: 680, color: 'var(--hc-ink)', display: 'inline-flex', alignItems: 'center', gap: 6 } },
              h(Icon, { name: 'cpu', size: 13 }), '资源占用预览（按当前参数估算）'),
            h(Pill, { tone: overallTone, dot: true }, overallText)),
          h('div', { className: 'hc-gpu-grid' },
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '预估显存 VRAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(estVramMB) + ' / ' + fmtMb(vramDenomMB) + ' · ' + vramPct + '%')),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill', style: vramFillStyle })),
              h('div', { className: 'hc-meter-sub' }, vramSub)),
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '预估内存 RAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(estRamMB) + ' / ' + fmtMb(ramDenomMB) + ' · ' + ramPct + '%')),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill is-ram', style: ramFillStyle })),
              h('div', { className: 'hc-meter-sub' }, ramSub))))
      })() : null
      const rawTabKeySet = new Set(['__raw__', ...advGroups.flatMap((g) => (g.items || []).map((it) => it.key))])
      const guiChangedCount = changedKeysList.filter((k) => !rawTabKeySet.has(k)).length
      const rawChangedCount = changedKeysList.filter((k) => rawTabKeySet.has(k)).length
      const fillBackBanner = (argsDlg && argsDlg.fillBackInfo)
        ? h('div', { className: 'hc-fillback-summary', 'data-testid': 'dnp-args-fillback-summary' },
          h('div', { className: 'hc-autotune-row' },
            h('span', { className: 'hc-fillback-title' },
              argsDlg.fillBackInfo.count > 0
                ? ('✓ 已回填 ' + argsDlg.fillBackInfo.count + ' 项变更（绿色高亮标注）')
                : '已核对最新配置，当前表单无新增变更项'),
            argsDlg.fillBackInfo.count > 0 && changedKeysList.length > 0
              ? h(Btn, {
                label: '清除高亮', kind: 'ghost', small: true, 'data-testid': 'dnp-args-clear-highlights',
                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, changedKeys: {}, fillBackInfo: null } } : m)),
              })
              : h('button', {
                type: 'button', className: 'hc-param-clear',
                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, fillBackInfo: null } } : m)),
              }, '× 关闭')),
          changedKeysList.length > 0
            ? h('div', { className: 'hc-change-chips' },
              changedKeysList.map((k) => {
                const d = changedMap[k]
                const inRaw = rawTabKeySet.has(k)
                return h('button', {
                  key: k, type: 'button', className: 'hc-change-chip',
                  'data-testid': 'dnp-fillback-chip-' + k,
                  onClick: () => {
                    if (inRaw && argsDlg.mode !== 'raw') setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'raw' } } : m))
                    else if (!inRaw && argsDlg.mode === 'raw') setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'gui' } } : m))
                    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
                      setTimeout(() => {
                        const el = document.querySelector('[data-param-key="' + k + '"]')
                        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' })
                      }, 30)
                    }
                  },
                }, (d.label || k) + ': ' + (d.before || '默认') + ' → ' + (d.after || '默认'))
              }))
            : null)
        : null
      const argsModal = h(Modal, {
        open: !!argsDlg,
        title: '模型启动参数',
        sub: argsDlg ? (argsDlg.name + ' · ' + (isArgsTts ? 'ONNX TTS 引擎' : (isArgsStrata ? ('Strata 引擎' + (STRATA_FAMILY_LABELS[strataFamily] ? (' · ' + STRATA_FAMILY_LABELS[strataFamily] + '（已隐藏不适用项）') : '')) : (isArgsFlm ? 'FastFlowLM NPU 引擎' : (isArgsOga ? 'AMD OGA 混合引擎' : 'llama.cpp 引擎')))) + ' · 留空使用默认值') : '',
        icon: 'sliders',
        width: isArgsTts ? 520 : 660,
        testid: 'dnp-args-modal',
        onClose: () => closeModal('args'),
        footer: argsDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('args') }),
          h(Btn, { label: '保存参数', kind: 'primary', icon: 'check', 'data-testid': 'dnp-args-save', disabled: busy || conflict, onClick: saveArgs })) : null,
        children: argsDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          (isArgsTts
          ? h('div', { className: 'hc-form-rows' },
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认语速'), h('div', { className: 'hc-form-hint' }, '范围 0.5–2.0（默认 1.0）')),
              h('input', {
                type: 'number', min: 0.5, max: 2.0, step: 0.1,
                className: 'hc-input is-mono', style: { maxWidth: 140 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.speed) ?? '1.0',
                onChange: (e) => setTtsArg('speed', e.target.value),
              })),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '采样率'), h('div', { className: 'hc-form-hint' }, '与当前模型原生采样率匹配')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 180 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.sampleRate) || '24000',
                onChange: (e) => setTtsArg('sampleRate', e.target.value),
              },
              h('option', { value: '16000' }, '16000 Hz'),
              h('option', { value: '22050' }, '22050 Hz'),
              h('option', { value: '24000' }, '24000 Hz'))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '推理后端'), h('div', { className: 'hc-form-hint' }, '推荐自动或 DirectML')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 180 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.provider) || 'auto',
                onChange: (e) => setTtsArg('provider', e.target.value),
              },
              h('option', { value: 'auto' }, '自动'),
              h('option', { value: 'dml' }, 'DirectML'),
              h('option', { value: 'cuda' }, 'CUDA'),
              h('option', { value: 'cpu' }, '纯 CPU'))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '绑定设备'), h('div', { className: 'hc-form-hint' }, '双卡建议与主模型分开')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 260 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.deviceId) || '',
                onChange: (e) => setTtsArg('deviceId', e.target.value),
              },
              h('option', { value: '' }, '自动分流'),
              h('option', { value: 'cpu' }, '纯 CPU（零显存占用）'),
              (Array.isArray(addPhysGpus) ? addPhysGpus : []).map((g, i) => {
                const idx = g.index != null ? g.index : i
                return h('option', { key: idx, value: String(idx) }, formatGpuOption(g, i))
              }))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '模型目录'), h('div', { className: 'hc-form-hint' }, '打开 Mods/TTS 文件夹查看或放置模型包')),
              h(Btn, { label: '打开目录', kind: 'secondary', small: true, icon: 'folder', disabled: busy, onClick: () => post('tts/open-dir', {}, '打开 TTS 目录') })))
          : h(React.Fragment, null,
          atBar,
          fillBackBanner,
          footprintBar,
          h('div', { className: 'hc-subtabs' },
            h('button', { type: 'button', className: 'hc-subtab', 'data-testid': 'dnp-args-tab-gui', 'aria-pressed': argsDlg.mode !== 'raw', onClick: () => setModals((m) => ({ ...m, args: { ...m.args, mode: 'gui' } })) },
              '常用参数',
              guiChangedCount > 0 ? h('span', { className: 'hc-subtab-badge' }, String(guiChangedCount)) : null),
            h('button', { type: 'button', className: 'hc-subtab', 'data-testid': 'dnp-args-tab-raw', 'aria-pressed': argsDlg.mode === 'raw', onClick: () => setModals((m) => ({ ...m, args: { ...m.args, mode: 'raw' } })) },
              isArgsLlama ? '高级与命令行' : '高级命令行',
              rawChangedCount > 0 ? h('span', { className: 'hc-subtab-badge' }, String(rawChangedCount)) : null)),
          argsDlg.mode === 'raw'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
              advGroups.map((g) => h('div', { key: g.id, className: 'hc-param-group' },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, g.title),
                  g.desc ? h('span', { className: 'hc-param-group-desc' }, g.desc) : null),
                h('div', { className: 'hc-param-grid' }, g.items.map(renderParamItem)))),
              h('div', {
                className: 'hc-param-group' + (changedMap.__raw__ ? ' is-changed' : ''),
                'data-param-key': '__raw__',
                'data-changed': changedMap.__raw__ ? 'true' : undefined,
              },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, '额外命令行参数（extraArgs）'),
                  changedMap.__raw__
                    ? h('span', { className: 'hc-change-badge', 'data-testid': 'dnp-param-diff-__raw__' }, '已更新 · 原 ' + (changedMap.__raw__.before || '默认'))
                    : h('span', { className: 'hc-param-group-desc' }, '优先级高于上方图形化参数')),
                h('input', {
                  className: 'hc-input is-mono', style: { maxWidth: '100%' },
                  value: argsDlg.raw,
                  placeholder: isArgsStrata ? '空格分隔，例如：--effort high --parallel 2' : (isArgsFlm ? '空格分隔，例如：--pmode performance' : '空格分隔，例如：--flash-attn on --cache-type-k q8_0'),
                  onChange: (e) => setModals((m) => (m.args ? { ...m, args: { ...m.args, raw: e.target.value, changedKeys: clearHighlightKey(m.args, '__raw__') } } : m)),
                })))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
              (isArgsLlama || isArgsStrata) ? (() => {
                const hasMmprojModule = !!argsDlg.availableMmproj
                const hasMtpModule = !!argsDlg.availableMtp
                if (!hasMmprojModule && !hasMtpModule) return null
                const mmprojEnabled = !argsDlg.disableMmproj
                const mtpEnabled = !argsDlg.disableMtp
                const mmprojFile = String(argsDlg.availableMmproj || argsDlg.mmproj || '').split(/[\\/]/).pop()
                const mtpFile = String(argsDlg.availableMtp || argsDlg.mtp || '').split(/[\\/]/).pop()
                const activeMtpItems = (isArgsStrata ? STRATA_MTP_PARAM_ITEMS : MTP_PARAM_ITEMS).filter((it) => isParamApplicable(it, 'adv-spec'))
                const mtpSetCount = activeMtpItems.filter((it) => {
                  const v = argsDlg.params && argsDlg.params[it.key]
                  return v !== undefined && v !== null && String(v).trim() !== ''
                }).length
                const visionName = isArgsStrata ? 'Vision 视觉' : 'mmproj 视觉'
                const modTitle = hasMmprojModule && hasMtpModule
                  ? ('已检测到附加模块（' + visionName + ' / MTP 投机解码）')
                  : (hasMmprojModule ? ('已检测到附加模块（' + visionName + '投影）') : '已检测到附加模块（MTP 投机解码）')
                return h('div', { className: 'hc-param-group', 'data-testid': 'dnp-args-modules-group' },
                  h('div', { className: 'hc-param-group-head' },
                    h('span', { className: 'hc-param-group-title' }, modTitle),
                    h('span', { className: 'hc-param-group-desc' }, '仅在检测到同目录或已配置模块文件时展示对应开关与参数')),
                  h('div', { className: 'hc-form-rows' },
                    hasMmprojModule ? h(React.Fragment, null,
                      h('div', {
                        className: 'hc-form-row' + (changedMap.__disableMmproj__ ? ' is-changed' : ''),
                        'data-testid': 'dnp-args-mmproj-row',
                        'data-param-key': '__disableMmproj__',
                        'data-changed': changedMap.__disableMmproj__ ? 'true' : undefined,
                      },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, isArgsStrata ? '加载视觉模块（Vision / mmproj）' : '加载 mmproj 视觉投影模块',
                            changedMap.__disableMmproj__ ? h('span', { className: 'hc-change-badge', style: { marginLeft: 6 } }, '已更新 · 原 ' + changedMap.__disableMmproj__.before) : null),
                          h('div', { className: 'hc-form-hint' }, mmprojEnabled
                            ? ('模块文件：' + mmprojFile)
                            : ('已禁用：' + mmprojFile + '（关闭可省显存并禁用识图）'))),
                        h(Switch, {
                          id: 'dnp-args-enable-mmproj',
                          checked: mmprojEnabled,
                          disabled: busy,
                          onChange: (on) => setModals((m) => (m.args ? { ...m, args: { ...m.args, disableMmproj: !on, changedKeys: clearHighlightKey(m.args, '__disableMmproj__') } } : m)),
                        })),
                      !isArgsStrata && mmprojEnabled && MMPROJ_OFFLOAD_ITEM
                        ? h('div', { className: 'hc-param-grid', style: { paddingTop: 4 } }, renderParamItem(MMPROJ_OFFLOAD_ITEM))
                        : null) : null,
                    hasMtpModule ? h(React.Fragment, null,
                      h('div', {
                        className: 'hc-form-row' + (changedMap.__disableMtp__ ? ' is-changed' : ''),
                        'data-testid': 'dnp-args-mtp-row',
                        'data-param-key': '__disableMtp__',
                        'data-changed': changedMap.__disableMtp__ ? 'true' : undefined,
                      },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, '加载 MTP 投机解码模块',
                            changedMap.__disableMtp__ ? h('span', { className: 'hc-change-badge', style: { marginLeft: 6 } }, '已更新 · 原 ' + changedMap.__disableMtp__.before) : null),
                          h('div', { className: 'hc-form-hint' }, mtpEnabled
                            ? ('模块文件：' + mtpFile)
                            : ('已禁用：' + mtpFile + '（关闭后不挂载草稿模型及 MTP 参数）'))),
                        h(Switch, {
                          id: 'dnp-args-enable-mtp',
                          checked: mtpEnabled,
                          disabled: busy,
                          onChange: (on) => setModals((m) => (m.args ? {
                            ...m,
                            args: { ...m.args, disableMtp: !on, mtpParamsOpen: on ? true : false, changedKeys: clearHighlightKey(m.args, '__disableMtp__') },
                          } : m)),
                        })),
                      mtpEnabled
                        ? h('div', { className: 'hc-param-group', 'data-testid': 'dnp-args-mtp-entry', style: { marginTop: 4 } },
                          h('div', { className: 'hc-param-group-head', style: { alignItems: 'center', justifyContent: 'space-between' } },
                            h('div', null,
                              h('span', { className: 'hc-param-group-title' }, 'MTP 投机解码参数设置'),
                              h('span', { className: 'hc-param-group-desc', style: { marginLeft: 8 } }, mtpSetCount ? ('已自定义 ' + mtpSetCount + ' 项') : '当前使用默认 MTP 参数')),
                            h('div', { style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
                              h(Btn, {
                                label: argsDlg.mtpParamsOpen ? '收起 MTP 参数' : '配置 MTP 参数',
                                kind: argsDlg.mtpParamsOpen ? 'ghost' : 'secondary',
                                small: true,
                                'data-testid': 'dnp-args-mtp-toggle',
                                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, mtpParamsOpen: !m.args.mtpParamsOpen } } : m)),
                              }),
                              isArgsLlama ? h(Btn, {
                                label: '高级查找表',
                                kind: 'ghost',
                                small: true,
                                'data-testid': 'dnp-args-mtp-adv-jump',
                                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'raw' } } : m)),
                              }) : null)),
                          argsDlg.mtpParamsOpen
                            ? h('div', { className: 'hc-param-grid', 'data-testid': 'dnp-args-mtp-panel' }, activeMtpItems.map(renderParamItem))
                            : null)
                        : null) : null))
              })() : null,
              basicGroups.map((g) => h('div', { key: g.id, className: 'hc-param-group' },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, g.title),
                  g.desc ? h('span', { className: 'hc-param-group-desc' }, g.desc) : null),
                h('div', { className: 'hc-param-grid' }, g.items.map(renderParamItem)))))) )) : null,
      })

      // 4. 任务能力勾选器（严格遵守 1.9.76 自绘 SVG 勾选框契约）
      const taskDlg = modals.tasks
      const isTaskTts = !!(taskDlg && taskDlg.isTts)
      const taskList = isTaskTts
        ? [
          { id: 'tts', label: '语音合成' },
          { id: 'voice-clone', label: '原声克隆' },
          { id: 'cross-lingual', label: '跨语种配音' },
          { id: 'streaming', label: '实时流式' },
        ]
        : (Array.isArray(taskCatalog) && taskCatalog.length
          ? taskCatalog.flatMap((g) => g.tasks || [])
          : [
            { id: 'chat', label: '工具对话' },
            { id: 'vision', label: '图片理解' },
            { id: 'translate', label: '文字翻译' },
            { id: 'image-translate', label: '图片翻译' },
            { id: 'transcribe', label: '语音转写' },
            { id: 'embedding', label: '向量检索' },
            { id: 'ocr', label: '文字识别' },
            { id: 'layout', label: '版面解析' },
          ])
      const taskModal = h(Modal, {
        open: !!taskDlg,
        title: '配置模型能力',
        sub: taskDlg ? (taskDlg.name + ' · 决定其他插件何时路由到此模型') : '',
        icon: 'spark',
        testid: 'dnp-task-editor',
        onClose: () => closeModal('tasks'),
        footer: taskDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('tasks') }),
          h(Btn, {
            label: '保存能力', kind: 'primary', icon: 'check',
            disabled: busy || conflict,
            onClick: () => isTaskTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), tasks: taskDlg.tasks } } }, '保存语音能力', () => { closeModal('tasks'); refresh(true) })
              : post('slot/tasks', { id: taskDlg.id, tasks: taskDlg.tasks }, '保存模型能力', () => { closeModal('tasks'); refresh(); refreshMultiSlots() }),
          })) : null,
        children: taskDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'dnp-task-grid' },
          taskList.map((tk) => {
            const on = taskDlg.tasks.includes(tk.id)
            return h('label', { key: tk.id, className: 'dnp-task-chip' + (on ? ' is-on' : '') },
              h('input', {
                type: 'checkbox', checked: on, 'data-testid': 'dnp-task-input-' + tk.id,
                onChange: () => setModals((m) => {
                  const prev = m.tasks.tasks
                  const next = prev.includes(tk.id) ? prev.filter((x) => x !== tk.id) : prev.concat([tk.id])
                  return { ...m, tasks: { ...m.tasks, tasks: next } }
                }),
              }),
              h('span', { className: 'dnp-task-box', 'aria-hidden': 'true' },
                h(Icon, { name: on ? 'check' : 'square', size: 14 })),
              h('span', null, tk.label || tk.id))
          }))) : null,
      })

      // 5. 空闲 CD（冷却时间）预设弹窗
      const idleDlg = modals.idle
      const idlePresets = [0, 2, 5, 10, 30, 60]
      const idleModal = h(Modal, {
        open: !!idleDlg,
        title: '空闲冷却时间（CD）',
        sub: idleDlg ? (idleDlg.name + ' · 0 表示不自动按时间回收') : '',
        icon: 'clock',
        width: 440,
        testid: 'dnp-idle-modal',
        onClose: () => closeModal('idle'),
        footer: idleDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('idle') }),
          h(Btn, {
            label: '保存', kind: 'primary', icon: 'check', disabled: busy || conflict,
            onClick: () => idleDlg.isTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), idleSec: Math.max(0, Number(idleDlg.minutes) || 0) * 60 } } }, '保存语音冷却时间', () => { closeModal('idle'); refresh(true) })
              : post('slot/idle', { id: idleDlg.id, minutes: Math.max(0, Number(idleDlg.minutes) || 0) }, '设置空闲 CD', () => { closeModal('idle'); refresh(); refreshMultiSlots() }),
          })) : null,
        children: idleDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-preset-grid' },
            idlePresets.map((min) => h(Btn, {
              key: min, label: min === 0 ? '关闭 CD' : (min + ' 分钟'),
              kind: Number(idleDlg.minutes) === min ? 'primary' : 'secondary', small: true,
              onClick: () => setModals((m) => ({ ...m, idle: { ...m.idle, minutes: min } })),
            }))),
          h('div', { className: 'hc-form-row' },
            h('div', { className: 'hc-form-label' }, '自定义分钟'),
            h('input', {
              type: 'number', min: 0, max: IDLE_CD_MAX_MINUTES, className: 'hc-input is-mono', style: { maxWidth: 140 },
              value: idleDlg.minutes,
              onChange: (e) => setModals((m) => ({ ...m, idle: { ...m.idle, minutes: e.target.value } })),
            }))) : null,
      })

      // 6. 槽位改名弹窗
      const renameDlg = modals.rename
      const renameModal = h(Modal, {
        open: !!renameDlg,
        title: '设置调用别名',
        sub: '其他插件或 OpenAI 请求中通过 model 字段填写此名称。',
        icon: 'edit',
        width: 440,
        testid: 'dnp-rename-modal',
        onClose: () => closeModal('rename'),
        footer: renameDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('rename') }),
          h(Btn, {
            label: '保存别名', kind: 'primary', icon: 'check', disabled: busy || conflict || !String(renameDlg.alias || '').trim(),
            onClick: () => renameDlg.isTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), alias: String(renameDlg.alias || '').trim() || 'tts' } } }, '修改语音别名', () => { closeModal('rename'); refresh(true) })
              : post('slot/rename', { id: renameDlg.id, alias: String(renameDlg.alias || '').trim() }, '设置调用别名', () => { closeModal('rename'); refresh(true); refreshMultiSlots() }),
          })) : null,
        children: renameDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('input', {
            className: 'hc-input is-mono', style: { maxWidth: '100%' },
            value: renameDlg.alias, placeholder: '例如 chat / translate / vision',
            onChange: (e) => setModals((m) => ({ ...m, rename: { ...m.rename, alias: e.target.value } })),
          })) : null,
      })

      // 7. 运行时版本选择弹窗
      const installModal = h(Modal, {
        open: !!installPicker,
        title: '安装运行时版本',
        sub: installPicker ? ('选择要安装的 ' + installPicker.family + ' 后端变体') : '',
        icon: 'download',
        testid: 'dnp-install-picker',
        onClose: () => setInstallPicker(null),
        footer: installPicker ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => setInstallPicker(null) }),
          h(Btn, { label: '开始安装', kind: 'primary', icon: 'download', disabled: busy || conflict, onClick: confirmInstallPicker })) : null,
        children: installPicker ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          runtimeVariantList(installPicker.family).map((v) => h('button', {
            key: v.id, type: 'button',
            className: 'dnp-modal-line' + (installPicker.variant === v.id ? ' is-to' : ''),
            style: { cursor: 'pointer', width: '100%', textAlign: 'left' },
            onClick: () => setInstallPicker((p) => ({ ...p, variant: v.id })),
          },
          h('strong', null, v.label),
          h('span', { style: { fontSize: 11.5, color: 'var(--hc-ink-3)' } }, v.desc || v.id)))) : null,
      })

      // 8. HuggingFace GGUF 文件选择弹窗
      const hubModal = h(Modal, {
        open: !!(hub && hub.open),
        title: hub && hub.repo ? hub.repo : '选择模型文件',
        sub: (hub && (hub.files || []).some((f) => f && f.format === 'Strata'))
          ? 'Strata 仓库已按「主模型 / 配套 PLE 表 / 分词器 / 视觉 / MTP 草稿」分组，推荐直接整套下载主模型 + 配套 PLE + 分词器。'
          : '选择适合你显存容量的量化文件下载到本地 Mods 目录。',
        icon: 'download',
        width: 620,
        testid: 'dnp-hub-picker',
        onClose: hubClose,
        footer: h(Btn, { label: '关闭', kind: 'secondary', onClick: hubClose }),
        children: hub && hub.open ? (
          hub.loading ? h('div', { className: 'hc-empty' }, h('span', { className: 'hc-spin' }), '正在读取仓库文件清单…')
            : (hub.files || []).length
              ? (() => {
                const roleOf = (f) => f.role || (f.ple ? 'ple' : (f.tokenizer ? 'tokenizer' : (f.mmproj ? 'vision' : (f.mtp ? 'mtp' : 'main'))))
                const allFiles = hub.files || []
                const isStrataHub = allFiles.some((f) => f && f.format === 'Strata')
                const groups = [
                  { id: 'main', title: '主模型（必选其一）' },
                  { id: 'ple', title: '配套 PLE / Engram 嵌入表（Strata 必需）' },
                  { id: 'tokenizer', title: isStrataHub ? '配套分词器（Tokenizer，Strata 必需）' : '配套配置与词表（ONNX 必需）' },
                  { id: 'vision', title: '可选视觉模块（Vision / mmproj）' },
                  { id: 'mtp', title: '可选加速模块（MTP / DFlash / Loop，按需选 1 个）' },
                ]
                const pleFiles = allFiles.filter((f) => roleOf(f) === 'ple').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const tokenizerFiles = allFiles.filter((f) => roleOf(f) === 'tokenizer')
                const tokenizerPaths = tokenizerFiles.reduce((acc, t) => acc.concat(Array.isArray(t.paths) && t.paths.length ? t.paths : (t.path ? [t.path] : [])), [])
                const tokenizerSize = tokenizerFiles.reduce((sum, t) => sum + (Number(t.size) || 0), 0)
                const mtpFiles = allFiles.filter((f) => roleOf(f) === 'mtp').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const visionFiles = allFiles.filter((f) => roleOf(f) === 'vision').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const defaultMtpFile = mtpFiles.find((m) => !/ptq/i.test(m.path)) || mtpFiles[0] || null
                const defaultVisionFile = visionFiles[0] || null
                const pleChoice = hub.pleChoice || 'auto'
                const includeMtp = hub.includeMtp !== false
                const includeVision = hub.includeVision === true
                const pickedMtpFile = includeMtp
                  ? (mtpFiles.find((m) => m.path === hub.mtpPath) || defaultMtpFile)
                  : null
                const pickedVisionFile = includeVision
                  ? (visionFiles.find((v) => v.path === hub.visionPath) || defaultVisionFile)
                  : null
                const presentGroups = groups.filter((g) => allFiles.some((f) => roleOf(f) === g.id))
                const showHeaders = presentGroups.length > 1
                const pleTagOf = (p) => {
                  const name = String(p.label || p.path || '')
                  if (/q8/i.test(name)) return 'Q8'
                  if (/q4/i.test(name)) return 'Q4'
                  return p.quant || name.replace(/^.*[\\/]/, '')
                }
                const bundleOptsPanel = (pleFiles.length > 0 || mtpFiles.length > 0 || visionFiles.length > 0)
                  ? h('div', {
                    'data-testid': 'dnp-hub-bundle-opts',
                    style: {
                      display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px',
                      border: '1px solid var(--hc-line)', borderRadius: 10, background: 'var(--hc-inset)',
                    },
                  },
                  h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink)' } }, '整套下载配置（点击主模型「整套下载」时生效）'),
                  pleFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
                    h('span', { style: { fontSize: 11.5, color: 'var(--hc-ink-2)', minWidth: 88 } }, 'NG / PLE 精度：'),
                    h('button', {
                      type: 'button',
                      className: 'hc-seg-btn' + (pleChoice === 'auto' ? ' is-active' : ''),
                      'data-testid': 'dnp-hub-ple-auto',
                      onClick: () => setHub && setHub((prev) => ({ ...prev, pleChoice: 'auto' })),
                    }, '自动推荐'),
                    pleFiles.map((p) => {
                      const tag = pleTagOf(p)
                      const tid = /q8/i.test(tag) ? 'dnp-hub-ple-q8' : (/q4/i.test(tag) ? 'dnp-hub-ple-q4' : undefined)
                      return h('button', {
                        key: p.path,
                        type: 'button',
                        className: 'hc-seg-btn' + (pleChoice === p.path ? ' is-active' : ''),
                        'data-testid': tid,
                        title: p.label || p.path,
                        onClick: () => setHub && setHub((prev) => ({ ...prev, pleChoice: p.path })),
                      }, tag + '（' + hubSizeText(p.size) + '）')
                    })) : null,
                  mtpFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
                    h('label', { className: 'hc-route-check', style: { fontSize: 12 } },
                      h('input', {
                        type: 'checkbox',
                        'data-testid': 'dnp-hub-include-mtp',
                        checked: includeMtp,
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, includeMtp: e.target.checked })),
                      }),
                      h('span', null, '默认包含 MTP 投机解码模块')),
                    (includeMtp && mtpFiles.length > 1)
                      ? h('select', {
                        className: 'hc-select hc-select-sm',
                        'data-testid': 'dnp-hub-mtp-select',
                        value: (pickedMtpFile && pickedMtpFile.path) || '',
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, mtpPath: e.target.value })),
                      }, mtpFiles.map((m) => h('option', { key: m.path, value: m.path }, (m.label || m.path) + '（' + hubSizeText(m.size) + '）')))
                      : (pickedMtpFile ? h('span', { style: { fontSize: 11, color: 'var(--hc-ink-3)' } }, (pickedMtpFile.label || pickedMtpFile.path) + '（' + hubSizeText(pickedMtpFile.size) + '）') : null)) : null,
                  visionFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
                    h('label', { className: 'hc-route-check', style: { fontSize: 12 } },
                      h('input', {
                        type: 'checkbox',
                        'data-testid': 'dnp-hub-include-vision',
                        checked: includeVision,
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, includeVision: e.target.checked })),
                      }),
                      h('span', null, '同时包含 Vision 视觉模块（mmproj）')),
                    (includeVision && visionFiles.length > 1)
                      ? h('select', {
                        className: 'hc-select hc-select-sm',
                        'data-testid': 'dnp-hub-vision-select',
                        value: (pickedVisionFile && pickedVisionFile.path) || '',
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, visionPath: e.target.value })),
                      }, visionFiles.map((v) => h('option', { key: v.path, value: v.path }, (v.label || v.path) + '（' + hubSizeText(v.size) + '）')))
                      : (pickedVisionFile ? h('span', { style: { fontSize: 11, color: 'var(--hc-ink-3)' } }, (pickedVisionFile.label || pickedVisionFile.path) + '（' + hubSizeText(pickedVisionFile.size) + '）') : null)) : null)
                  : null

                const renderFileRow = (f) => {
                  const isMainRole = roleOf(f) === 'main'
                  const isStrataMain = f.format === 'Strata' && isMainRole
                  const pickedPleFile = isStrataMain
                    ? (pleChoice === 'auto'
                      ? (pleFiles.find((p) => p.path === f.recommendedPle) || null)
                      : (pleFiles.find((p) => p.path === pleChoice) || null))
                    : null
                  const bundlePaths = []
                  const seenP = new Set()
                  const addBundlePath = (p) => { if (p && !seenP.has(p)) { seenP.add(p); bundlePaths.push(p) } }
                  const includeTokenizer = (isStrataMain || (f.format === 'ONNX' && isMainRole)) && tokenizerPaths.length > 0
                  if (isMainRole) {
                    if (Array.isArray(f.paths) && f.paths.length > 1) {
                      f.paths.forEach(addBundlePath)
                    } else {
                      addBundlePath(f.path)
                    }
                    if (pickedPleFile) addBundlePath(pickedPleFile.path)
                    if (includeTokenizer) tokenizerPaths.forEach(addBundlePath)
                    if (pickedVisionFile) addBundlePath(pickedVisionFile.path)
                    if (pickedMtpFile) addBundlePath(pickedMtpFile.path)
                  }
                  const hasExtras = !!(pickedPleFile || includeTokenizer || pickedVisionFile || pickedMtpFile)
                  const showBundle = isMainRole && hasExtras && bundlePaths.length > 1
                  const bundleParts = []
                  if (pickedPleFile) bundleParts.push(pleTagOf(pickedPleFile))
                  if (includeTokenizer) bundleParts.push(isStrataMain ? 'Tokenizer' : '配套配置')
                  if (pickedVisionFile) bundleParts.push('Vision')
                  if (pickedMtpFile) bundleParts.push('MTP')
                  const bundleTotal = (Number(f.size) || 0)
                    + (pickedPleFile ? Number(pickedPleFile.size) || 0 : 0)
                    + (includeTokenizer ? tokenizerSize : 0)
                    + (pickedVisionFile ? Number(pickedVisionFile.size) || 0 : 0)
                    + (pickedMtpFile ? Number(pickedMtpFile.size) || 0 : 0)
                  const bundleLabelNames = [f.label || f.name || f.path]
                    .concat(pickedPleFile ? [pickedPleFile.label || pickedPleFile.path] : [])
                    .concat(includeTokenizer ? ['Tokenizer'] : [])
                    .concat(pickedVisionFile ? [pickedVisionFile.label || pickedVisionFile.path] : [])
                    .concat(pickedMtpFile ? [pickedMtpFile.label || pickedMtpFile.path] : [])
                    .join(' + ')

                  const isInstalled = !!f.installed
                  const isResumable = !isInstalled && (!!f.resumable || Number(f.partBytes) > 0)
                  return h('div', { key: f.path || f.label || f.name, className: 'dnp-modal-line' },
                    h('div', { style: { minWidth: 0, flex: 1 } },
                      h('div', { style: { fontWeight: 620, overflowWrap: 'anywhere' } }, f.label || f.name || f.path),
                      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4, fontSize: 11, color: 'var(--hc-ink-3)' } },
                        isInstalled ? h(Pill, { tone: 'ok' }, '已下载') : null,
                        isResumable ? h(Pill, { tone: 'warn' }, '未完成' + (Number(f.partBytes) > 0 ? (' · 已下 ' + hubSizeText(f.partBytes)) : '')) : null,
                        f.format === 'Strata' ? h(Pill, { tone: 'neutral' }, 'Strata') : null,
                        f.quant ? h(Pill, { tone: 'neutral' }, f.quant) : null,
                        f.ple ? h(Pill, { tone: 'warn' }, 'PLE 配套') : null,
                        f.tokenizer ? h(Pill, { tone: 'warn' }, f.roleLabel || 'Tokenizer 必需') : null,
                        f.mmproj ? h(Pill, { tone: 'info' }, f.roleLabel || '视觉 mmproj') : null,
                        f.mtp ? h(Pill, { tone: 'neutral' }, f.roleLabel || '草稿 MTP') : null,
                        h('span', null, hubSizeText(f.size) + (f.shards > 1 ? (' · ' + f.shards + (f.tokenizer ? ' 个文件' : ' 个分片')) : '')),
                        showBundle
                          ? h('span', { style: { color: 'var(--hc-accent)' } }, '整套含：' + bundleParts.join(' + ') + '（共 ' + hubSizeText(bundleTotal) + '）')
                          : null)),
                    showBundle
                      ? h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                        h(Btn, { label: isResumable ? '继续主模型' : '仅主模型', kind: 'secondary', small: true, disabled: busy, onClick: () => hubDownload(f) }),
                        h(Btn, {
                          label: isResumable ? '继续整套' : '整套下载', kind: 'primary', small: true, icon: isResumable ? 'play' : 'download', disabled: busy, 'data-testid': 'dnp-hub-bundle-dl',
                          title: '同时下载：' + bundleLabelNames + '（共 ' + hubSizeText(bundleTotal) + '）',
                          onClick: () => hubDownload({
                            ...f,
                            label: bundleLabelNames,
                            paths: bundlePaths,
                          }),
                        }))
                      : h(Btn, {
                        label: isResumable ? '继续下载' : (isInstalled ? '重新校验' : '下载'),
                        kind: isInstalled ? 'secondary' : 'primary',
                        small: true,
                        icon: isResumable ? 'play' : 'download',
                        disabled: busy,
                        onClick: () => hubDownload(f),
                      }))
                }
                const offlineBanner = hub.offlineFallback
                  ? h('div', {
                    'data-testid': 'dnp-hub-offline-banner',
                    style: {
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                      padding: '10px 12px', border: '1px solid var(--hc-warn, var(--hc-line))', borderRadius: 10,
                    },
                  },
                  h('div', { style: { fontSize: 12, color: 'var(--hc-ink-2)' } },
                    '远端仓库文件列表暂时读取失败' + (hub.remoteError ? ('（' + hub.remoteError + '）') : '') + '，已列出本地未完成文件供直接续传。'),
                  openHubRepo ? h(Btn, { label: '重试读取', kind: 'secondary', small: true, 'data-testid': 'dnp-hub-retry', onClick: () => openHubRepo(hub.repo) }) : null)
                  : null
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                  offlineBanner,
                  bundleOptsPanel,
                  presentGroups.map((g) => h('div', { key: g.id, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    showHeaders ? h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink-2)', paddingLeft: 2 } }, g.title) : null,
                    allFiles.filter((f) => roleOf(f) === g.id).map(renderFileRow))))
              })()
              : hub.error
                ? h('div', { className: 'hc-empty', 'data-testid': 'dnp-hub-error', style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 } },
                  h('div', { style: { color: 'var(--hc-err)' } }, '读取仓库文件列表失败：' + hub.error),
                  openHubRepo ? h(Btn, { label: '重试读取文件列表', kind: 'primary', small: true, 'data-testid': 'dnp-hub-retry', onClick: () => openHubRepo(hub.repo) }) : null)
                : (hub.skippedWeights && hub.skippedWeights.count > 0)
                  ? (() => {
                    const fmts = Array.isArray(hub.skippedWeights.formats) && hub.skippedWeights.formats.length
                      ? hub.skippedWeights.formats.join(' / ')
                      : 'safetensors'
                    const rawLeaf = String(hub.repo || '').split('/').pop() || String(hub.repo || '')
                    const cleanLeaf = rawLeaf.replace(/-(FP8|FP16|BF16|INT8|INT4|Instruct|Base)$/i, '') || rawLeaf
                    return h('div', { className: 'hc-empty', 'data-testid': 'dnp-hub-raw-weights' },
                      h('div', null, `该仓库仅包含 ${fmts} 原始权重（共 ${hub.skippedWeights.count} 个文件），不含本插件可直接运行的 GGUF / Strata / ONNX / FLM 模型文件。`),
                      (typeof searchHub === 'function' && cleanLeaf)
                        ? h(Btn, {
                          label: '搜索同名 GGUF 量化仓库',
                          kind: 'primary',
                          small: true,
                          icon: 'search',
                          'data-testid': 'dnp-hub-search-gguf',
                          onClick: () => {
                            if (typeof hubClose === 'function') hubClose()
                            if (typeof setHubFilter === 'function') setHubFilter('gguf')
                            if (typeof setHubQuery === 'function') setHubQuery(cleanLeaf)
                            searchHub(cleanLeaf, 'gguf')
                          },
                        })
                        : null)
                  })()
                  : h('div', { className: 'hc-empty' }, '该仓库没有可下载的模型文件。')
        ) : null,
      })

      // 9. 开机自启动两步安全确认弹窗
      const bootModal = h(Modal, {
        open: !!bootDlg,
        title: bootDlg && bootDlg.step === 'disable' ? '关闭开机自启动' : '开启开机自启动',
        sub: bootDlg && bootDlg.step === 'confirm' ? '第二步：最终安全确认' : '第一步：了解行为',
        icon: 'shield',
        testid: 'dnp-boot-modal',
        onClose: () => setBootDlg(null),
        footer: bootDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => setBootDlg(null) }),
          h(Btn, {
            label: bootDlg.step === 'disable' ? '确认关闭' : (bootDlg.step === 'confirm' ? '确认开启' : '继续'),
            kind: bootDlg.step === 'disable' ? 'danger' : 'primary',
            disabled: busy || conflict,
            onClick: confirmBootAction,
          })) : null,
        children: bootDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('p', { style: { margin: 0, fontSize: 13, color: 'var(--hc-ink-2)' } },
          bootDlg.step === 'disable'
            ? '关闭后服务将随 DSH 主进程启动和退出。'
            : bootDlg.step === 'confirm'
              ? '确认在当前 Windows 登录会话注册开机自启动任务？（需要已设置固定端口）'
              : '开启后每次登录 Windows 会按当前配置自动拉起推理引擎和已启用的模型。')) : null,
      })

      // 10. 首次启动 / 更改计算基底向导（仅在真实首次空数据无 backendPref 或用户主动点「打开向导」时弹出）
      const wizPhysGpus = extractPhysGpus(health, backends)
      const isTrueFirstRun = !!(ctx.state && !c.computeBase && !c.backendPref && !(Array.isArray(c.slots) && c.slots.length) && wizPhysGpus.length && !baseWizardDismissed)
      const baseWizardOpen = !!(modals.baseWizard || isTrueFirstRun)
      const baseWizardModal = h(BaseWizardModal, {
        open: baseWizardOpen,
        physGpus: wizPhysGpus,
        backends,
        c,
        busy,
        conflict,
        error,
        onClose: () => {
          if (typeof setBaseWizardDismissed === 'function') setBaseWizardDismissed(true)
          setModals((m) => ({ ...m, baseWizard: false }))
        },
        onConfirm: (nextBase, nextGpu) => {
          if (typeof setBaseWizardDismissed === 'function') setBaseWizardDismissed(true)
          setModals((m) => ({ ...m, baseWizard: false }))
          const patch = {
            computeBase: nextBase,
            preferredGpu: nextGpu,
          }
          if (typeof setSettings === 'function') {
            setSettings((prev) => (prev ? { ...prev, computeBase: nextBase, preferredGpu: nextGpu } : prev))
          }
          post('config', { patch }, '锁定计算基底为 ' + nextBase.toUpperCase(), () => refresh(true))
        },
      })

      const slotBackendDlg = modals.slotBackend
      const isSbTts = !!(slotBackendDlg && slotBackendDlg.isTts)
      const slotBackendCandidates = (() => {
        if (!slotBackendDlg) return []
        if (isSbTts) {
          return [
            { id: 'auto', label: 'ONNX TTS · 自动选择' },
            { id: 'dml', label: 'ONNX TTS · DirectML（AMD / Intel / NVIDIA）' },
            { id: 'cuda', label: 'ONNX TTS · CUDA（NVIDIA 专用）' },
            { id: 'cpu', label: 'ONNX TTS · 纯 CPU（零显存占用）' },
          ]
        }
        const mPath = String(slotBackendDlg.model || '').replace(/\\/g, '/').toLowerCase()
        const curBe = String(slotBackendDlg.backend || '').toLowerCase()
        if (mPath.endsWith('.strata') || mPath.includes('/mods/strata/') || isStrataFramework(curBe)) {
          return MODES.filter((m) => isStrataFramework(m.id))
        }
        if (/\.gguf$/i.test(mPath) || curBe.startsWith('llamacpp')) {
          return [{ id: 'llamacpp', label: '跟随当前框架（自动）' }].concat(MODES.filter((m) => String(m.id || '').startsWith('llamacpp-')))
        }
        return MODES
      })()
      const isSbInstalled = (id) => {
        if (isSbTts || id === 'llamacpp') return true
        if (isStrataFramework(id)) {
          const inst = Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []
          return !!(backends && backends.strata && backends.strata.available && (inst.length === 0 || inst.includes(id)))
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === id && b.installed)
      }
      const slotBackendModal = h(Modal, {
        open: !!slotBackendDlg,
        title: '设置运行框架',
        sub: slotBackendDlg ? (slotBackendDlg.name + ' · 切换后下次启动生效') : '',
        icon: 'cpu',
        width: 460,
        testid: 'dnp-slot-backend-modal',
        onClose: () => closeModal('slotBackend'),
        footer: slotBackendDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('slotBackend') }),
          h(Btn, {
            label: '保存', kind: 'primary', icon: 'check',
            'data-testid': 'dnp-slot-backend-save',
            disabled: busy || conflict || !slotBackendDlg.backend,
            onClick: () => isSbTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), provider: slotBackendDlg.backend } } }, '设置语音运行框架', () => {
                closeModal('slotBackend')
                refresh(true)
              })
              : post('slot/backend', { id: slotBackendDlg.id, backend: slotBackendDlg.backend }, '设置运行框架', () => {
                closeModal('slotBackend')
                refresh(true)
                refreshMultiSlots()
              }),
          })) : null,
        children: slotBackendDlg ? h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, '目标运行框架'),
              h('div', { className: 'hc-form-hint' }, isSbTts
                ? '选择 ONNX Runtime 推理后端（保存后下次启动 TTS 生效）'
                : (c.computeBase
                  ? ('当前已锁定计算基底：' + String(c.computeBase).toUpperCase() + '（手动指定仅影响此模型）')
                  : '仅影响此模型下次启动时拉起的运行框架'))),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-slot-backend-select',
              value: String(slotBackendDlg.backend || ''),
              disabled: busy,
              onChange: (e) => setModals((m) => ({ ...m, slotBackend: { ...m.slotBackend, backend: e.target.value } })),
            },
            slotBackendCandidates.map((m) => h('option', { key: m.id, value: m.id }, m.label + ((isSbTts || m.id === 'llamacpp') ? '' : (isSbInstalled(m.id) ? '（已安装）' : '（未安装）')))),
            slotBackendDlg.backend && !slotBackendCandidates.some((m) => m.id === slotBackendDlg.backend)
              ? h('option', { value: slotBackendDlg.backend }, slotBackendDlg.backend + '（当前值）')
              : null))) : null,
      })

      return h(React.Fragment, null, switchModal, addModal, argsModal, taskModal, idleModal, renameModal, installModal, hubModal, bootModal, baseWizardModal, slotBackendModal)
    }

    /* -------------------------------------------------- V4 Primary Views --- */
    function renderOverviewView(ctx) {
      const {
        state, view, c, rt, slots, slotReadyCount, busy, conflict, pending,
        startBlockReason, stopBlockReason, visibleModes, currentBackend,
        startSelected, stopRuntime, refresh, requestSwitch, post, setModals,
        multiSlots, goto, apiBase, copyAddress, confirming, setConfirming,
        inference,
      } = ctx

      const unifiedSlots = mergeSlots(slots, c.slots).filter((x) => x && x.enabled !== false)
      const unifiedReadyCount = unifiedSlots.filter((x) => x && x.ready === true).length
      const canStop = unifiedSlots.some((x) => x && (x.ready || x.pid)) || view.key === 'running' || view.key === 'warm'
      const notReady = unifiedSlots.filter((x) => x && x.ready !== true && x.enabled !== false)
      const hasActivity = !!pending || !state || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
      const liveNow = view.live || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'

      const displayReadyCount = Math.max(slotReadyCount, unifiedReadyCount)
      const runtimePaused = c && c.runtimeEnabled === false
      const heroTitle = !state ? '正在读取本地推理状态'
        : runtimePaused ? '按需推理已暂停'
          : view.key === 'running' ? (displayReadyCount > 0 ? ('已有 ' + displayReadyCount + ' 个模型运行中') : '推理服务已就绪')
            : view.key === 'warm' ? '推理引擎待命中'
              : view.key === 'starting' ? '正在加载本地模型'
                : view.key === 'switching' ? '正在切换运行框架'
                  : view.key === 'stopping' ? '正在停止推理服务'
                    : view.key === 'error' ? '最近一次推理请求异常'
                      : '按需待命中'

      const heroDesc = !state ? '首次打开正在枚举本机硬件与模型，几秒后自动就绪。'
        : runtimePaused ? '已关闭自动拉起，点击右侧「恢复按需服务」后将随请求自动加载模型。'
          : view.key === 'running' ? '所有就绪模型正通过统一 OpenAI 兼容端点分流，空闲后将按 CD 自动卸载释放显存。'
            : view.key === 'warm' ? '收到请求即自动加载权重，无调用时自动回收显存。'
              : view.key === 'starting' ? '首次加载大模型通常需要 30–90 秒，请稍候。'
                : view.key === 'error' ? '可前往「诊断」查看服务端返回原因与最近日志。'
                  : (slots.length ? '无需手动启动，发起调用时自动加载模型，空闲后自动卸载释放显存。' : '点击下方「添加模型」挂载你的第一个本地模型。')

      // 把 runtime slots 与 /slots 的别名、能力、空闲 CD 合为统一模型卡数据
      const metaById = new Map((multiSlots || []).map((ms) => [ms.id, ms]))
      const roleColorName = (r) => ({ chat: '工具对话', vision: '多模态识别', translate: '文本翻译', memory: '向量检索', organize: '文本整理' }[r] || r || '通用模型')
      const slotCardState = (x) => {
        if (!x) return 'idle'
        if (x.ready) return 'ok'
        if (x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0) return 'warn'
        if (x.lastError) return 'err'
        return 'idle'
      }

      const diagnoseSlotError = (lastError) => {
        if (!lastError || !lastError.message) return null
        const msg = String(lastError.message || '')
        const status = Number(lastError.status) || 0
        if (status === 507 || /out of memory|\boom\b|cuda.*alloc|hip.*alloc|vulkan.*memory|显存不足/i.test(msg)) {
          return { kind: 'oom', text: '显存不足：建议减小上下文长度或增加 CPU 卸载', action: 'args', actionLabel: '调整参数' }
        }
        if (/tokenizer/i.test(msg)) {
          return { kind: 'model', text: '缺少分词器（tokenizer）文件：请在模型文件同级目录放入 tokenizer 文件夹', action: 'diag', actionLabel: '查看诊断' }
        }
        if (/\bdll\b|cublas|cudart|rocblas|vulkan-1|not found|找不到/i.test(msg)) {
          return { kind: 'deps', text: '运行环境缺少依赖或驱动组件', action: 'models', actionLabel: '检查引擎' }
        }
        return { kind: 'other', text: msg.slice(0, 160), action: 'diag', actionLabel: '查看诊断' }
      }

      const renderWorkbenchCard = (item, idx) => h('article', {
        key: item.key,
        className: 'hc-model-card' + (item.isBusy ? ' is-busy' : '') + (item.pinned ? ' is-pinned' : ''),
        style: { animationDelay: (Math.min(idx, 8) * 0.04) + 's' },
        'data-role': item.role,
        'data-state': item.state,
        'data-busy': item.isBusy ? '1' : undefined,
        'data-testid': item.testid,
      },
      h('div', { className: 'hc-mc-head' },
        h('div', { className: 'hc-mc-badges' },
          h(StatusDot, { tone: item.state, live: item.state === 'ok' || item.isBusy }),
          h('span', { className: 'hc-role-badge', 'data-testid': item.roleTestId || undefined }, item.roleLabel),
          h('span', { className: 'hc-alias-chip', title: 'API 调用名：' + item.alias }, item.alias),
          item.runningEq ? h('span', { className: 'hc-eq', 'aria-label': '推理中' }, h('i'), h('i'), h('i')) : null),
        h('div', { className: 'hc-mc-head-right' },
          h('span', { className: 'hc-mc-state-pill is-' + item.stateTone }, item.stateText),
          h('button', {
            type: 'button', className: 'hc-pin-btn', 'aria-pressed': item.pinned,
            'data-testid': item.pinTestId || undefined,
            title: item.pinned ? '已设为常驻（空闲时不回收）' : '点击设为常驻（空闲时不回收）',
            disabled: busy || conflict,
            onClick: item.onPin,
          }, h(Icon, { name: 'pin', size: 11 }), item.pinned ? '常驻 ON' : '常驻 OFF'))),
      h('div', { className: 'hc-mc-title-block' },
        h('div', { className: 'hc-mc-name', title: item.title }, item.name),
        h('div', { className: 'hc-mc-spec-bar' },
          h('span', { className: 'hc-mc-spec-item is-strong', 'data-testid': item.frameTestId || undefined }, item.frameShort),
          item.specTag ? h('span', { className: 'hc-mc-spec-item' }, item.specTag) : null,
          item.deviceTag ? h('span', { className: 'hc-mc-spec-item' + (item.deviceTag.tone === 'warn' ? ' is-warn' : '') }, item.deviceTag.text) : null,
          (item.extraTags || []).map((t, ti) => h('span', { key: ti, className: 'hc-mc-spec-item' }, t.text)))),
      item.tasks.length
        ? h('div', { className: 'hc-mc-tasks' },
          item.tasks.slice(0, 4).map((t) => h('span', { key: t, className: 'hc-cap-chip' }, item.taskLabel(t))),
          item.tasks.length > 4 ? h('span', { className: 'hc-cap-chip is-more' }, '+' + (item.tasks.length - 4)) : null)
        : null,
      (() => {
        if (item.state === 'ok' || !item.lastError) return null
        const diag = diagnoseSlotError(item.lastError)
        if (!diag) return null
        return h('div', {
          'data-testid': 'dnp-slot-error',
          className: 'hc-mc-err',
          title: String(item.lastError.message || ''),
        },
        h('span', { className: 'hc-mc-err-text' }, diag.text),
        h(Btn, {
          label: diag.actionLabel, kind: 'ghost', small: true,
          onClick: () => {
            if (diag.action === 'args') item.onArgs()
            else if (diag.action === 'models' && ctx.goto) ctx.goto('models')
            else if (ctx.goto) ctx.goto('diag')
          },
        }))
      })(),
      h('div', { className: 'hc-mc-foot' },
        h('div', { className: 'hc-mc-actions' },
          h(Btn, { label: '参数', kind: 'ghost', small: true, icon: 'sliders', disabled: busy || conflict, onClick: item.onArgs }),
          h(Btn, { label: item.idleMin ? ('CD ' + item.idleMin + 'm') : '无 CD', kind: 'ghost', small: true, icon: 'clock', disabled: busy || conflict, onClick: item.onIdle }),
          h(Btn, { label: '框架', kind: 'ghost', small: true, icon: 'cpu', 'data-testid': item.backendTestId, disabled: busy || conflict, onClick: item.onBackend }),
          h(Btn, { label: '能力', kind: 'ghost', small: true, icon: 'spark', 'data-testid': item.roleEditTestId || undefined, disabled: busy || conflict, onClick: item.onTasks }),
          h(Btn, { label: '改名', kind: 'ghost', small: true, icon: 'edit', disabled: busy || conflict, onClick: item.onRename })),
        h('div', { className: 'hc-mc-life' },
          h(Btn, { label: '释放', kind: 'ghost', small: true, icon: 'stop', title: item.evictTitle, disabled: item.evictDisabled, onClick: item.onEvict }),
          confirming === item.removeKey
            ? h(React.Fragment, null,
              h(Btn, { label: '确认', kind: 'danger', small: true, disabled: busy, onClick: () => { setConfirming(''); item.onRemove() } }),
              h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
            : h(Btn, { icon: 'trash', iconOnly: true, kind: 'ghost', small: true, title: item.removeTitle, disabled: busy || conflict, onClick: () => setConfirming(item.removeKey) }))))

      const physGpus = extractPhysGpus(ctx.health, ctx.backends)
      const schedGpus = (state && state.scheduler && Array.isArray(state.scheduler.gpus)) ? state.scheduler.gpus : []
      const allGpus = physGpus.length ? physGpus : schedGpus
      const deviceTagFor = (opts) => resolveModelDeviceTag({
        ...opts,
        preferredGpu: c && c.preferredGpu,
        computeBase: c && c.computeBase,
        gpus: allGpus,
        physGpus,
        backends: ctx.backends,
      })

      const workbenchItems = unifiedSlots.map((x) => {
        const cfgSlot = (c.slots || []).find((sl) => sl && sl.id === x.id) || {}
        const ms = metaById.get(x.id) || {}
        const role = String(x.role || cfgSlot.role || ms.role || 'chat')
        const alias = String(ms.callAs || ms.alias || cfgSlot.alias || role || x.id)
        const name = (String(x.backend || '').startsWith('strata') && x.name) ? String(x.name) : (modelLeaf(x.model) || modelLeaf(cfgSlot.model) || x.id)
        const pinned = x.keepLoaded !== undefined ? x.keepLoaded === true : !!cfgSlot.keepLoaded
        const isBusyNow = !!(x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0)
        const st = slotCardState(x)
        const frameShort = ((modeOf(x.backend) || {}).short || String(x.backend || '—'))
        const tasks = Array.isArray(ms.tasks) ? ms.tasks : (Array.isArray(cfgSlot.tasks) ? cfgSlot.tasks : [])
        const idleMin = cfgSlot.idleSec != null ? Math.round((Number(cfgSlot.idleSec) || 0) / 60) : (ms.idleSec != null ? Math.round((Number(ms.idleSec) || 0) / 60) : 5)
        const ctxK = ms.contextWindow ? Math.round(ms.contextWindow / 1024) + 'K' : (cfgSlot.contextWindow ? Math.round(cfgSlot.contextWindow / 1024) + 'K' : '')

        return {
          key: x.id,
          testid: 'dnp-slot-' + x.id,
          roleTestId: 'dnp-slot-role-' + x.id,
          pinTestId: 'dnp-slot-pin-' + x.id,
          frameTestId: 'dnp-slot-frame-' + x.id,
          backendTestId: 'dnp-slot-backend-' + x.id,
          roleEditTestId: 'dnp-role-edit-' + x.id,
          role,
          roleLabel: roleColorName(role),
          alias,
          name,
          title: String(x.model || name),
          state: st,
          stateTone: st === 'ok' ? 'ok' : (isBusyNow ? 'info' : 'neutral'),
          stateText: slotStateText(x),
          isBusy: isBusyNow,
          runningEq: (Number(x.busy) || 0) > 0,
          pinned,
          frameShort,
          deviceTag: deviceTagFor({
            runtimeDevice: x.device,
            cpuOnly: !!(x.cpuOnly || cfgSlot.cpuOnly),
            backend: x.backend || cfgSlot.backend || currentBackend,
            devicePref: cfgSlot.device,
          }),
          specTag: ctxK ? (ctxK + ' 上下文') : '',
          extraTags: x.via === 'router' ? [{ tone: 'neutral', text: '共享' }] : [],
          tasks,
          taskLabel: taskLabelShort,
          idleMin,
          lastError: x.lastError || null,
          onPin: () => post('slot/keep', { id: x.id, on: !pinned }, '常驻 ' + x.id, () => refresh()),
          onArgs: () => setModals((m) => ({
            ...m,
            args: {
              id: x.id, name, backend: x.backend || currentBackend, mode: 'gui',
              disableMmproj: !!cfgSlot.disableMmproj,
              disableMtp: !!cfgSlot.disableMtp,
              mmproj: String(cfgSlot.mmproj || ''),
              mtp: String(cfgSlot.mtp || ''),
              availableMmproj: String(cfgSlot.availableMmproj || cfgSlot.mmproj || ''),
              availableMtp: String(cfgSlot.availableMtp || cfgSlot.mtp || ''),
              modelLimits: cfgSlot.modelLimits && typeof cfgSlot.modelLimits === 'object' ? { ...cfgSlot.modelLimits } : null,
              mtpParamsOpen: !!(cfgSlot.availableMtp || cfgSlot.mtp) && !cfgSlot.disableMtp,
              params: { ...(cfgSlot.preset || {}) },
              raw: Array.isArray(cfgSlot.extraArgs)
                ? cfgSlot.extraArgs.map((a) => {
                  const s = String(a)
                  return /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s
                }).join(' ')
                : '',
            },
          })),
          onIdle: () => setModals((m) => ({ ...m, idle: { id: x.id, name, minutes: idleMin } })),
          onBackend: () => setModals((m) => ({
            ...m,
            slotBackend: {
              id: x.id,
              name,
              model: String(x.model || cfgSlot.model || ''),
              backend: String(cfgSlot.backend || x.backend || currentBackend || 'llamacpp-vulkan'),
            },
          })),
          onTasks: () => setModals((m) => ({ ...m, tasks: { id: x.id, name, tasks: tasks.slice() } })),
          onRename: () => setModals((m) => ({ ...m, rename: { id: x.id, alias } })),
          evictDisabled: busy || conflict || (st !== 'ok' && !isBusyNow),
          evictTitle: '卸载此模型并释放显存',
          onEvict: () => post('slot/evict', { id: x.id, confirm: true }, '释放 ' + x.id, () => { refresh(true); ctx.refreshMultiSlots() }),
          removeKey: 'rm:' + x.id,
          removeTitle: '移除模型槽位',
          onRemove: () => post('slot/remove', { id: x.id }, '移除模型', () => { refresh(); ctx.refreshMultiSlots() }),
        }
      })

      if (ctx.tts && ctx.tts.enabled && ctx.tts.activeModel) {
        const ttsCfg = c.tts || {}
        const ttsAlias = String(ttsCfg.alias || 'tts').trim() || 'tts'
        const ttsPinned = !!ttsCfg.keepLoaded
        const ttsIdleMin = ttsCfg.idleSec != null ? Math.round((Number(ttsCfg.idleSec) || 0) / 60) : 5
        const ttsTasks = Array.isArray(ttsCfg.tasks) && ttsCfg.tasks.length ? ttsCfg.tasks : ['tts', 'voice-clone']
        const ttsTaskLabel = (t) => ({ tts: '语音合成', 'voice-clone': '原声克隆', 'cross-lingual': '跨语种配音', streaming: '实时流式' }[t] || t)
        const ttsState = ctx.tts.state === 'ready' ? 'ok' : (ctx.tts.state === 'standby' ? 'idle' : 'warn')
        const ttsName = ctx.tts.activeModel.name || ctx.tts.activeModel.id
        const ttsSrK = ttsCfg.sampleRate ? Math.round(Number(ttsCfg.sampleRate) / 1000) + 'K' : '24K'
        workbenchItems.push({
          key: 'tts-workbench-card',
          testid: 'dnp-tts-workbench-card',
          backendTestId: 'dnp-slot-backend-tts',
          role: 'tts',
          roleLabel: '语音克隆',
          alias: ttsAlias,
          name: ttsName,
          title: ttsName,
          state: ttsState,
          stateTone: ttsState === 'ok' ? 'ok' : (ttsState === 'warn' ? 'warn' : 'neutral'),
          stateText: ctx.tts.state === 'ready' ? '运行中' : (ctx.tts.state === 'standby' ? '未加载' : '待安装'),
          isBusy: false,
          runningEq: false,
          pinned: ttsPinned,
          frameShort: 'ONNX TTS',
          deviceTag: deviceTagFor({
            resolvedLabel: ctx.tts.resolvedDevice && ctx.tts.resolvedDevice.label,
            cpuOnly: String(ttsCfg.provider || '').toLowerCase() === 'cpu',
            backend: ttsCfg.provider || currentBackend,
            devicePref: ttsCfg.deviceId != null ? String(ttsCfg.deviceId) : '',
          }),
          specTag: ttsSrK + 'Hz',
          extraTags: [],
          tasks: ttsTasks,
          taskLabel: ttsTaskLabel,
          idleMin: ttsIdleMin,
          onPin: () => post('config', { patch: { tts: { ...ttsCfg, keepLoaded: !ttsPinned } } }, '常驻 ' + ttsAlias, () => refresh(true)),
          onArgs: () => setModals((m) => ({
            ...m,
            args: {
              id: 'tts', isTts: true, name: ttsName, backend: 'onnx-tts',
              ttsParams: {
                speed: ttsCfg.speed != null ? String(ttsCfg.speed) : '1.0',
                sampleRate: ttsCfg.sampleRate != null ? String(ttsCfg.sampleRate) : '24000',
                provider: String(ttsCfg.provider || 'auto'),
                deviceId: String(ttsCfg.deviceId == null ? '' : ttsCfg.deviceId),
              },
            },
          })),
          onIdle: () => setModals((m) => ({ ...m, idle: { id: 'tts', isTts: true, name: ttsName, minutes: ttsIdleMin } })),
          onBackend: () => setModals((m) => ({
            ...m,
            slotBackend: {
              id: 'tts',
              isTts: true,
              name: ttsName,
              model: String(ttsCfg.model || ''),
              backend: String(ttsCfg.provider || 'auto'),
            },
          })),
          onTasks: () => setModals((m) => ({ ...m, tasks: { id: 'tts', isTts: true, name: ttsName, tasks: ttsTasks.slice() } })),
          onRename: () => setModals((m) => ({ ...m, rename: { id: 'tts', isTts: true, alias: ttsAlias } })),
          evictDisabled: busy || !ctx.tts.running,
          evictTitle: '卸载 TTS 模型并释放显存',
          onEvict: () => post('tts/stop', {}, '释放语音模型', () => refresh(true)),
          removeKey: 'rm:tts',
          removeTitle: '从工作台移除',
          onRemove: () => post('config', { patch: { tts: { ...ttsCfg, enabled: false } } }, '移除语音模型', () => refresh(true)),
        })
      }

      return h('div', { className: 'hc-view', 'data-screen': 'home' },
        // 1. 顶部融合指挥舱：按需状态 + 推理管线 + 实时遥测一体面板
        h('section', { className: 'hc-launchpad hc-command-deck' + (liveNow ? ' is-live' : '') + (runtimePaused ? ' is-paused' : ''), 'data-testid': 'dnp-start-card', 'aria-label': '推理服务状态与实时遥测', 'aria-busy': hasActivity ? 'true' : undefined },
          hasActivity ? h('div', { className: 'hc-activity', role: 'progressbar', 'aria-label': heroTitle }, h('i', null)) : h('div', { className: 'hc-aurora', 'aria-hidden': 'true' }),
          h('div', { className: 'hc-ambient', 'aria-hidden': 'true' }),
          h('div', { className: 'hc-deck-head' },
            h('div', { className: 'hc-deck-head-left' },
              h('div', { className: 'hc-launch-top' },
                h(Pill, { tone: runtimePaused ? 'warn' : (view.tone || 'idle'), dot: true, 'data-testid': 'dnp-status-pill' },
                  h('span', { 'data-testid': 'dnp-status-text', role: 'status', 'aria-live': 'polite' }, runtimePaused ? '按需已暂停' : view.text)),
                h(StageRail, { stage: view.stage })),
              h('div', { className: 'hc-launch-main' },
                h('h2', { className: 'hc-launch-title' }, heroTitle),
                h('p', { className: 'hc-launch-desc' }, heroDesc))),
            h('div', { className: 'hc-launch-actions hc-deck-actions' },
              runtimePaused
                ? h(Btn, {
                  label: pending === '恢复按需服务' ? '恢复中…' : '恢复按需服务',
                  kind: 'primary', icon: 'play', loading: pending === '恢复按需服务',
                  'data-testid': 'dnp-resume-btn',
                  disabled: busy || conflict,
                  onClick: () => post('runtime/start', {}, '恢复按需服务', () => { refresh(true); ctx.refreshMultiSlots() }),
                })
                : null,
              canStop
                ? h(Btn, {
                  label: pending === '停止推理' ? '停止中…' : '停止服务',
                  kind: 'secondary', icon: 'stop',
                  'data-testid': 'dnp-stop-btn',
                  disabled: !!stopBlockReason || busy || conflict, onClick: stopRuntime,
                })
                : null,
              slotReadyCount > 0 && !busy
                ? (confirming === 'evict-home'
                  ? h(React.Fragment, null,
                    h(Btn, { label: '确认释放显存', kind: 'danger', small: true, 'data-testid': 'dnp-overview-evict-confirm', disabled: busy || conflict, onClick: () => { setConfirming(''); post('slot/evict', {}, '释放显存', () => { refresh(true); ctx.refreshMultiSlots() }) } }),
                    h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                  : h(Btn, { label: '释放显存', kind: 'ghost', icon: 'trash', 'data-testid': 'dnp-overview-evict', disabled: busy || conflict, onClick: () => setConfirming('evict-home') }))
                : null,
              h(Btn, { label: '刷新', kind: 'ghost', icon: 'refresh', 'data-testid': 'dnp-refresh-btn', disabled: busy, onClick: () => refresh(true) }),
              h(Btn, { label: '模型库', kind: 'ghost', icon: 'layers', onClick: () => goto('models') }))),
          h(ConsoleCard, {
            embedded: true,
            view,
            slots,
            c,
            rt,
            backendId: inference.selected || c.backendPref,
            scheduler: state && state.scheduler,
            health: ctx.health,
            backends: ctx.backends,
            conflict,
            goto,
          })),

        // 2. 统一分层运行池（紧接顶部指挥舱下方，仅展示当前基底兼容设备与内存）
        renderSchedulerStrip(ctx),

        // 3. 统一交互式模型工作台
        h('section', { 'aria-label': '模型工作台' },
          h('div', { className: 'hc-sect-head', style: { marginBottom: 12 } },
            h('div', { className: 'hc-sect-title-row' },
              h('h3', { className: 'hc-sect-title' }, '模型工作台'),
              h(Pill, { tone: unifiedReadyCount ? 'ok' : 'neutral' }, unifiedReadyCount + ' / ' + unifiedSlots.length + ' 已就绪'),
              h('span', { className: 'hc-sect-sub' }, '统一工作台 · 调用时自动拉起对应框架')),
            h('div', { className: 'hc-sect-actions' },
              h(Btn, {
                label: '添加模型', kind: 'primary', small: true, icon: 'plus',
                'data-testid': 'dnp-open-add-slot',
                disabled: busy || conflict,
                onClick: () => setModals((m) => ({ ...m, addSlot: { role: 'chat', backend: currentBackend, model: '', device: '' } })),
              }))),
          (ctx.s && ctx.s.autopilot && ctx.s.autopilot.running)
            ? h('div', { className: 'hc-card', style: { marginBottom: 12 }, 'data-testid': 'dnp-autopilot-progress' },
              h('div', { className: 'hc-card-body' },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12.5 } },
                  h('strong', null, ctx.s.autopilot.phaseLabel || '正在后台准备模型…'),
                  h('span', { className: 'hc-mono' }, (ctx.s.autopilot.percent != null ? ctx.s.autopilot.percent + '%' : '进行中'))),
                h('div', { className: 'hc-progress' },
                  h('i', { style: { width: (Number(ctx.s.autopilot.percent) || 15) + '%' } }))))
            : null,
          workbenchItems.length
            ? h('div', { className: 'hc-model-grid', role: 'list' }, workbenchItems.map(renderWorkbenchCard))
            : h('div', { className: 'hc-empty' },
              h('div', null, '工作台还没有挂载模型。点击右上「添加模型」或前往模型库下载。'),
              h(Btn, { label: '添加第一个模型', kind: 'primary', icon: 'plus', disabled: busy || conflict, onClick: () => setModals((m) => ({ ...m, addSlot: { role: 'chat', backend: currentBackend, model: '', device: '' } })) }))))
    }

    function taskLabelShort(id) {
      return {
        chat: '对话', vision: '识图', caption: '图说', vqa: '图问',
        translate: '翻译', 'image-translate': '图译',
        transcribe: '转写', asr: '转写', tts: '语音', 'voice-clone': '声纹',
        embedding: '检索', rerank: '重排', ocr: 'OCR',
        layout: '版面', 'parse-layout': '版面解析',
        summarize: '摘要', organize: '整理', extract: '抽取', classify: '分类',
        code: '代码', reason: '推理',
      }[id] || id
    }

    function renderModelsView(ctx) {
      const {
        modelPane, setModelPane, busy, conflict, allModels, currentBackend,
        hubQuery, setHubQuery, hubResults, hubSearching, searchHub, openHubRepo,
        updates, installRuntime, openInstallPicker, refresh, post, setModals,
        backends, strataUpdate, confirming, setConfirming,
      } = ctx

      const hotWords = ['Qwen3', 'DeepSeek', 'Gemma', 'Embedding', 'OCR', 'Translate']
      const cCfg = (ctx.s && ctx.s.config) || {}
      const llamaItem = ((updates && updates.items) || []).find((x) => x && x.id === 'llamacpp')
      const flmItem = ((updates && updates.items) || []).find((x) => x && x.id === 'flm')
      const strataUp = (updates && updates.strata) || null
      const su = strataUpdateDisplay(strataUpdate)
      const sdUp = (updates && updates.sd) || null
      const ttsUp = (updates && updates.tts) || null
      const sdInfo = (ctx.s && ctx.s.sd) || null
      const sdJob = (ctx.s && ctx.s.sdUpdate) || null
      const sdRunning = !!(sdJob && sdJob.state === 'running')
      const ttsInst = (ctx.tts && ctx.tts.install) || { state: 'idle' }
      const ttsReady = !!(ctx.tts && ctx.tts.runtime && ctx.tts.runtime.available)
      const ttsRunning = ttsInst.state === 'running'
      const ogaJob = (ctx.s && ctx.s.ogaSetup) || null
      const ogaRunning = !!(ogaJob && (ogaJob.status === 'running' || ogaJob.running || ogaJob.state === 'running'))
      const ogaFailed = !!(ogaJob && (ogaJob.status === 'failed' || ogaJob.state === 'error' || ogaJob.error))
      const ogaInf = (ctx.s && ctx.s.inference) || {}
      const ogaOpt = Array.isArray(ogaInf.options) ? ogaInf.options.find((o) => o && o.id === 'amd-hybrid') : null
      const ogaMeta = ogaInf.oga || null
      const ogaReady = !!(
        (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
        || (ogaMeta && (ogaMeta.installed || ogaMeta.available || ogaMeta.ready))
        || (ctx.s && ctx.s.hybrid && ctx.s.hybrid.available)
        || ((backends && backends.list) || []).some((b) => b && b.id === 'amd-hybrid' && b.installed)
      )
      const flmInstalled = ((backends && backends.list) || []).some((b) => b && b.id === 'flm' && b.installed)
      const llamaInstalled = ((backends && backends.list) || []).some((b) => b && String(b.id || '').startsWith('llamacpp-') && b.installed)
      const strataInstalled = !!(backends && backends.strata && backends.strata.available)
      const sdInstalled = !!(sdInfo && sdInfo.available)
      const ttsModelCount = (ctx.tts && Array.isArray(ctx.tts.models)) ? ctx.tts.models.length : 0

      const upProg = (updates && updates.progress && typeof updates.progress === 'object') ? updates.progress : null
      const llamaUpProg = (upProg && upProg.id === 'llamacpp') ? upProg : null
      const flmUpProg = (upProg && upProg.id === 'flm') ? upProg : null
      const llamaUpRunning = !!(llamaUpProg && llamaUpProg.state === 'running')
      const flmUpRunning = !!(flmUpProg && flmUpProg.state === 'running')
      const dlJob = (backends && backends.download && backends.download.runtime) ? backends.download : null
      const llamaDlJob = (dlJob && String(dlJob.runtime || '').startsWith('llamacpp-')) ? dlJob : null
      const flmDlJob = (dlJob && dlJob.runtime === 'flm') ? dlJob : null
      const llamaRunning = !!(llamaDlJob && llamaDlJob.state === 'running') || llamaUpRunning
      const flmRunning = !!(flmDlJob && flmDlJob.state === 'running') || flmUpRunning
      const fmtTransferRate = (bps) => {
        const n = Number(bps) || 0
        if (n <= 0) return ''
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB/s'
        if (n >= 1024) return (n / 1024).toFixed(0) + ' KB/s'
        return Math.round(n) + ' B/s'
      }
      const fmtTransferEta = (got, total, speed) => {
        const g = Number(got) || 0
        const t = Number(total) || 0
        const sp = Number(speed) || 0
        if (sp <= 0 || t <= g) return ''
        const sec = Math.ceil((t - g) / sp)
        if (sec >= 3600) return '剩余约 ' + Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分'
        if (sec >= 60) return '剩余约 ' + Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒'
        return '剩余约 ' + sec + ' 秒'
      }
      const renderRuntimeProgress = (info, testId) => {
        if (!info) return null
        const pct = typeof info.percent === 'number' && Number.isFinite(info.percent)
          ? Math.max(0, Math.min(100, Math.round(info.percent)))
          : null
        const got = Number(info.got) || 0
        const total = Number(info.total) || 0
        const speed = Number(info.speed) || 0
        const rateTxt = fmtTransferRate(speed)
        const sizeTxt = got > 0
          ? (hubSizeText(got) + (total > 0 ? (' / ' + hubSizeText(total)) : ''))
          : ''
        const etaTxt = fmtTransferEta(got, total, speed)
        const metaParts = []
        if (rateTxt) metaParts.push(rateTxt)
        if (sizeTxt) metaParts.push(sizeTxt)
        if (etaTxt) metaParts.push(etaTxt)
        if (pct != null) metaParts.push(pct + '%')
        const stageText = String(info.phaseLabel || info.runningLabel || '正在处理…')
          .replace(/[（:]\s*\d+%\s*）?\s*$/, '')
          .replace(/：\s*\d+%\s*$/, '')
          .trim() || '正在处理…'
        const lineText = String(info.line || '').trim()
        const isDupDlLine = /^downloading\s+(?:the\s+)?(?:engine|Control)\b.*\d+%/i.test(lineText)
        const showLine = lineText && !isDupDlLine && !stageText.includes(lineText) && lineText !== sizeTxt
        const noByteHint = (got <= 0 && total <= 0 && pct != null && /^下载/.test(stageText))
          ? '该引擎仅上报百分比（未返回大小/速度）'
          : ''
        return h('div', { style: { marginTop: 8, width: '100%' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
            h('span', { className: 'hc-form-hint', style: { margin: 0 } }, stageText),
            metaParts.length
              ? h('span', {
                className: 'hc-form-hint is-mono',
                style: { margin: 0, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
              }, metaParts.join(' · '))
              : null),
          h('div', {
            className: 'hc-progress' + (pct == null ? ' is-indet' : ''),
            style: { marginTop: 6, width: '100%' },
            'data-testid': testId || undefined,
          }, h('i', { style: pct != null ? { width: pct + '%' } : undefined })),
          (noByteHint || showLine)
            ? h('div', { className: 'hc-form-hint', style: { marginTop: 4, opacity: 0.78, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, noByteHint || lineText)
            : null)
      }

      const normDlJob = (job, fallbackLabel) => job ? {
        state: job.state,
        phaseLabel: job.phaseLabel || fallbackLabel || '',
        percent: job.percent != null ? job.percent : (job.total > 0 ? Math.min(100, Math.round((Number(job.got) / Number(job.total)) * 100)) : null),
        got: Number(job.got) || 0,
        total: Number(job.total) || 0,
        speed: Number(job.speed) || 0,
        line: job.line || '',
        error: job.error || job.reason || '',
      } : null

      const familyItems = [
        {
          id: 'flm', category: 'llm', badge: 'NPU', name: 'FastFlowLM', desc: 'AMD Ryzen AI NPU 专属低功耗推理引擎',
          installed: flmInstalled,
          job: normDlJob(flmDlJob, flmRunning ? '正在下载 FastFlowLM…' : ''),
          variants: flmInstalled ? [{ key: 'flm', label: 'FastFlowLM', route: 'runtime/remove', body: { id: 'flm' } }] : [],
          actionLabel: flmRunning ? '安装中…' : (flmInstalled ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || flmRunning,
          onAction: () => installRuntime('flm'),
        },
        {
          id: 'llamacpp', category: 'llm', badge: 'LLM', name: 'llama.cpp', desc: '通用 GGUF 推理引擎（Vulkan / ROCm / CUDA）',
          installed: llamaInstalled,
          job: normDlJob(llamaDlJob, llamaRunning ? ('正在下载 ' + (llamaDlJob ? llamaDlJob.runtime : 'llama.cpp') + '…') : ''),
          variants: ((backends && backends.list) || [])
            .filter((b) => b && String(b.id || '').startsWith('llamacpp-') && b.installed)
            .map((b) => ({
              key: b.id,
              label: b.label || String(b.id).replace(/^llamacpp-/, '').toUpperCase(),
              route: 'runtime/remove',
              body: { id: b.id },
            })),
          actionLabel: llamaRunning ? '安装中…' : (llamaInstalled ? '安装其他版本' : '安装'),
          actionDisabled: busy || conflict || llamaRunning,
          onAction: () => openInstallPicker('llamacpp'),
        },
        {
          id: 'strata', category: 'llm', badge: 'MoE', name: 'Strata', desc: '稀疏 MoE 高速推理引擎（Qwen4 / Flash）',
          installed: strataInstalled,
          job: strataUpdate ? {
            state: strataUpdate.state,
            phaseLabel: strataUpdate.phaseLabel || su.label || '正在安装 Strata…',
            percent: su.percent,
            got: Number(strataUpdate.got) || 0,
            total: Number(strataUpdate.total) || 0,
            speed: Number(strataUpdate.speed) || 0,
            line: strataUpdate.line || '',
            error: su.error || strataUpdate.error || '',
          } : null,
          variants: strataInstalled
            ? ((Array.isArray(cCfg.strataInstalledBackends) && cCfg.strataInstalledBackends.length)
              ? cCfg.strataInstalledBackends.map((v) => ({
                key: v,
                label: 'Strata ' + String(v).replace(/^strata-/, '').toUpperCase() + (backends && backends.strata && backends.strata.version ? (' · ' + backends.strata.version) : ''),
                route: 'strata/remove',
                body: { variant: v },
              }))
              : [{
                key: 'strata',
                label: 'Strata Terminal' + (backends && backends.strata && backends.strata.version ? (' · ' + backends.strata.version) : ''),
                route: 'strata/remove',
                body: { variant: 'strata' },
              }])
            : [],
          actionLabel: su.running ? '安装中…' : (strataInstalled ? '安装其他版本' : '安装'),
          actionTestId: 'dnp-runtime-install-other-strata',
          actionDisabled: busy || conflict || su.running,
          onAction: () => openInstallPicker('strata'),
        },
        {
          id: 'sd-cpp', category: 'media', badge: 'Media', name: 'stable-diffusion.cpp', desc: '本地图像与视频扩散引擎（CUDA / Vulkan / ROCm / CPU）',
          installed: sdInstalled,
          job: normDlJob(sdJob, '正在安装 stable-diffusion.cpp…'),
          variants: ((sdInfo && Array.isArray(sdInfo.installedVariants)) ? sdInfo.installedVariants : []).map((v) => ({
            key: v.variant,
            label: String(v.variant).replace(/^sd-cpp-/, '').toUpperCase() + (v.version ? (' · ' + v.version) : ''),
            route: 'sd/remove',
            body: { variant: v.variant },
          })),
          actionLabel: sdRunning ? '安装中…' : (sdInstalled ? '安装其他版本' : '安装'),
          actionTestId: 'dnp-runtime-install-other-sd',
          actionDisabled: busy || conflict || sdRunning,
          onAction: () => openInstallPicker('sd-cpp'),
        },
        {
          id: 'amd-hybrid', category: 'llm', badge: 'Hybrid', name: 'AMD OGA 混合', desc: 'NPU 预填充 + iGPU 解码混合推理引擎',
          installed: ogaReady,
          job: ogaJob && (ogaRunning || ogaFailed) ? (() => {
            const activeStep = Array.isArray(ogaJob.steps) ? ogaJob.steps.find((st) => st && st.id === ogaJob.current) : null
            const lastTail = Array.isArray(ogaJob.tail) && ogaJob.tail.length ? String(ogaJob.tail[ogaJob.tail.length - 1] || '') : ''
            return {
              state: ogaRunning ? 'running' : 'error',
              phaseLabel: (activeStep && activeStep.title) || ogaJob.phaseLabel || ogaJob.step || ogaJob.message || '正在部署 AMD OGA 环境…',
              percent: typeof ogaJob.percent === 'number' ? ogaJob.percent : null,
              got: Number(ogaJob.got) || 0,
              total: Number(ogaJob.total) || 0,
              speed: Number(ogaJob.speed) || 0,
              line: lastTail || ogaJob.line || ogaJob.log || '',
              error: ogaJob.error || (ogaFailed ? '部署失败，请检查诊断日志' : ''),
            }
          })() : null,
          variants: ogaReady ? [{ key: 'amd-hybrid', label: 'AMD OGA 环境', route: 'oga/remove', body: {} }] : [],
          actionLabel: ogaRunning ? '安装中…' : (ogaReady ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || ogaRunning,
          onAction: () => post('oga/setup/start', {}, '部署 AMD OGA 环境', () => refresh(true)),
        },
        {
          id: 'tts', category: 'tts', badge: 'TTS', name: 'ONNX TTS', desc: '内置语音合成与原声克隆引擎（DirectML · 已检测 ' + ttsModelCount + ' 个模型包）',
          installed: ttsReady,
          job: ttsInst && ttsInst.state !== 'idle' ? { state: ttsInst.state, phaseLabel: ttsInst.phaseLabel || ttsInst.line || '正在安装 ONNX TTS…', percent: ttsInst.percent != null ? ttsInst.percent : null, got: 0, total: 0, speed: 0, error: ttsInst.error || ttsInst.line || '' } : null,
          variants: ttsReady ? [{ key: 'tts', label: 'DirectML · ONNX', route: 'tts/remove', body: {} }] : [],
          actionLabel: ttsRunning ? '安装中…' : (ttsReady ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || ttsRunning,
          onAction: () => post('tts/install', {}, '安装 ONNX TTS 运行时', () => refresh(true)),
        },
      ]

      const hubData = (ctx.s && ctx.s.hub) || {}
      const hubFrameworksMap = hubData.frameworks || {}
      const hubJobsMap = hubData.jobs || {}
      const hubLatestMap = hubData.latest || {}
      const hubItems = Object.values(hubFrameworksMap).filter(Boolean).map((fw) => {
        const job = hubJobsMap[fw.id] || null
        const isJobRunning = !!(job && job.state === 'running')
        const hasMulti = Array.isArray(fw.variants) && fw.variants.length > 1
        return {
          id: fw.id,
          category: fw.category || 'tools',
          badge: fw.badge || 'Hub',
          name: fw.name,
          desc: fw.desc,
          installed: !!fw.available,
          job,
          variants: (Array.isArray(fw.installedVariants) ? fw.installedVariants : []).map((v) => ({
            key: v.variant,
            label: v.label.replace(/^[^·]+·\s*/, '') + (v.version ? (' · ' + v.version) : ''),
            route: 'hub/remove',
            body: { id: fw.id, variant: v.variant },
          })),
          actionLabel: isJobRunning ? '安装中…' : (fw.available ? (hasMulti ? '安装其他版本' : '重新安装') : '安装'),
          actionDisabled: busy || conflict || isJobRunning,
          onAction: () => hasMulti
            ? openInstallPicker(fw.id)
            : post('hub/install', { id: fw.id, variant: fw.variants && fw.variants[0] ? fw.variants[0].id : '' }, '安装 ' + fw.name, () => refresh(true)),
        }
      })
      const allFamilyItems = familyItems.concat(hubItems)
      const runtimeCat = ctx.runtimeCategory || 'all'
      const setRuntimeCat = ctx.setRuntimeCategory || (() => {})
      const catTabs = [
        { id: 'all', label: '全部' },
        { id: 'llm', label: '大语言模型' },
        { id: 'media', label: '生图与生视频' },
        { id: 'tts', label: '语音合成 TTS' },
        { id: 'asr', label: '语音识别 ASR' },
        { id: 'tools', label: '媒体工具' },
      ]
      const filteredFamilyItems = runtimeCat === 'all'
        ? allFamilyItems
        : allFamilyItems.filter((x) => x.category === runtimeCat)

      const hubUpdateRows = Object.values(hubFrameworksMap)
        .filter((fw) => fw && (fw.available || (hubJobsMap[fw.id] && (hubJobsMap[fw.id].state === 'running' || hubJobsMap[fw.id].state === 'error'))))
        .map((fw) => {
          const job = hubJobsMap[fw.id] || null
          const lat = hubLatestMap[fw.id] || null
          const jobError = (job && job.state === 'error') ? (job.error || '操作失败') : ''
          const checkError = (lat && lat.error) || ''
          return {
            id: 'hub-' + fw.id,
            name: fw.name,
            testid: 'dnp-update-' + fw.id,
            btnTestId: 'dnp-runtime-update-' + fw.id,
            installed: !!fw.available,
            current: fw.available ? ((fw.variant || '') + (fw.version ? (' · ' + fw.version) : '')) : '',
            latest: (lat && lat.latest) || '',
            checked: !!(lat && lat.checked),
            available: !!(lat && lat.available),
            running: !!(job && job.state === 'running'),
            progress: normDlJob(job, '正在安装 ' + fw.name + '…'),
            jobError,
            error: jobError || (fw.available ? checkError : ''),
            onUpdate: () => post('hub/update', { id: fw.id, variant: fw.variant || (fw.variants && fw.variants[0] ? fw.variants[0].id : '') }, '更新 ' + fw.name, () => refresh(true)),
          }
        })

      const llamaJobErr = (llamaDlJob && llamaDlJob.state === 'error' ? (llamaDlJob.error || '操作失败') : '')
        || (llamaUpProg && llamaUpProg.state === 'error' ? (llamaUpProg.error || '操作失败') : '')
      const flmJobErr = (flmDlJob && flmDlJob.state === 'error' ? (flmDlJob.error || '操作失败') : '')
        || (flmUpProg && flmUpProg.state === 'error' ? (flmUpProg.error || '操作失败') : '')
      const strataHasInstalled = strataInstalled || !!(strataUp && strataUp.installed)
      const sdJobErr = (sdJob && sdJob.state === 'error') ? (sdJob.error || sdJob.reason || '操作失败') : ''
      const ttsJobErr = ttsInst.state === 'error' ? (ttsInst.error || ttsInst.line || '操作失败') : ''

      const updateRows = [
        {
          id: 'llamacpp', name: 'llama.cpp', testid: 'dnp-update-llamacpp', btnTestId: 'dnp-update-install-llamacpp',
          installed: llamaInstalled,
          current: llamaItem && llamaItem.current,
          latest: llamaItem && llamaItem.latest,
          checked: !!(llamaItem && llamaItem.latest),
          available: !!(llamaItem && llamaItem.available),
          running: llamaRunning,
          progress: normDlJob(llamaDlJob && llamaDlJob.state === 'running' ? llamaDlJob : llamaUpProg, '正在更新 llama.cpp…'),
          progressTestId: 'dnp-runtime-progress-llamacpp',
          jobError: llamaJobErr,
          error: llamaJobErr || (llamaInstalled ? ((llamaItem && llamaItem.error) || '') : ''),
          onUpdate: () => post('update', { id: 'llamacpp' }, '更新 llama.cpp', () => refresh()),
        },
        {
          id: 'strata', name: 'Strata', testid: 'dnp-update-strata', btnTestId: 'dnp-runtime-update-strata',
          installed: strataHasInstalled,
          current: (strataUp && strataUp.engineOutdated)
            ? ((strataUp.current || (backends && backends.strata && backends.strata.version) || '') + '（引擎 ' + strataUp.engineVersion + ' 待升级到 ' + strataUp.controlBuild + '）')
            : ((strataUp && strataUp.current) || (backends && backends.strata && backends.strata.version) || ''),
          latest: (strataUp && strataUp.latest) || '',
          engineOutdated: !!(strataUp && strataUp.engineOutdated),
          engineVersion: (strataUp && strataUp.engineVersion) || '',
          controlBuild: (strataUp && strataUp.controlBuild) || '',
          updateLabel: (strataUp && strataUp.engineOutdated && strataUp.controlBuild)
            ? ('更新引擎到 ' + strataUp.controlBuild)
            : '',
          checked: !!(strataUp && strataUp.checked),
          available: !!(strataUp && strataUp.available),
          running: su.running,
          progress: su.running ? {
            phaseLabel: (strataUpdate && strataUpdate.phaseLabel) || su.label || '正在更新 Strata…',
            percent: su.percent,
            got: Number(strataUpdate && strataUpdate.got) || 0,
            total: Number(strataUpdate && strataUpdate.total) || 0,
            speed: Number(strataUpdate && strataUpdate.speed) || 0,
            line: (strataUpdate && strataUpdate.line) || '',
          } : null,
          progressTestId: 'dnp-runtime-progress-strata',
          jobError: su.error || '',
          error: su.error || (strataHasInstalled ? ((strataUp && strataUp.error) || '') : ''),
          onUpdate: () => post('strata/update', {}, '更新 Strata', () => refresh()),
        },
        {
          id: 'sd-cpp', name: 'stable-diffusion.cpp', testid: 'dnp-update-sd', btnTestId: 'dnp-runtime-update-sd',
          installed: sdInstalled,
          current: sdInfo && sdInfo.available ? ((sdInfo.variant || 'manual') + (sdInfo.version ? (' · ' + sdInfo.version) : '')) : '',
          latest: (sdUp && sdUp.latest) || '',
          checked: !!(sdUp && sdUp.checked),
          available: !!(sdUp && sdUp.available),
          running: sdRunning,
          progress: normDlJob(sdJob, '正在更新 stable-diffusion.cpp…'),
          progressTestId: 'dnp-runtime-progress-sd',
          jobError: sdJobErr,
          error: sdJobErr || (sdInstalled ? ((sdUp && sdUp.error) || '') : ''),
          onUpdate: () => (sdInfo && sdInfo.source === 'managed')
            ? post('sd/update', { variant: sdInfo.variant }, '更新 stable-diffusion.cpp', () => refresh())
            : openInstallPicker('sd-cpp'),
        },
        {
          id: 'flm', name: 'FastFlowLM', testid: 'dnp-update-flm', btnTestId: 'dnp-update-install-flm',
          installed: flmInstalled,
          current: (flmItem && flmItem.current) || '',
          latest: (flmItem && flmItem.latest) || '',
          checked: !!(flmItem && flmItem.latest),
          available: !!(flmItem && flmItem.available),
          running: flmRunning,
          progress: normDlJob(flmDlJob && flmDlJob.state === 'running' ? flmDlJob : flmUpProg, '正在更新 FastFlowLM…'),
          progressTestId: 'dnp-runtime-progress-flm',
          jobError: flmJobErr,
          error: flmJobErr || (flmInstalled ? ((flmItem && flmItem.error) || '') : ''),
          onUpdate: () => post('update', { id: 'flm' }, '更新 FastFlowLM', () => refresh()),
        },
        {
          id: 'tts', name: 'ONNX TTS', testid: 'dnp-update-tts', btnTestId: 'dnp-runtime-install-tts',
          installed: ttsReady,
          current: (ttsUp && ttsUp.current) || (ctx.tts && ctx.tts.runtime && ctx.tts.runtime.version) || (ttsReady ? 'DirectML · ONNX' : ''),
          latest: (ttsUp && ttsUp.latest) || '',
          checked: !!(ttsUp && ttsUp.checked),
          available: !!(ttsUp && ttsUp.available),
          running: ttsRunning,
          progress: ttsRunning ? { phaseLabel: ttsInst.phaseLabel || ttsInst.line || '正在更新 ONNX TTS…', percent: ttsInst.percent != null ? ttsInst.percent : null, got: 0, total: 0, speed: 0, line: ttsInst.line || '' } : null,
          progressTestId: 'dnp-runtime-progress-tts',
          jobError: ttsJobErr,
          error: ttsJobErr || (ttsReady ? ((ttsUp && ttsUp.error) || '') : ''),
          onUpdate: () => post('tts/install', {}, '更新 ONNX TTS', () => refresh(true)),
        },
      ]

      const renderUpdateRow = (item) => {
        const hint = item.running
          ? ''
          : (item.error
            ? ('操作失败：' + item.error)
            : (item.installed
              ? ('当前 ' + (item.current || '已安装') + (item.latest ? (' · 最新 ' + item.latest) : ''))
              : '未安装 · 可在下方引擎卡片安装'))
        const actionNode = item.running
          ? h(Btn, { label: '更新中…', kind: 'secondary', small: true, disabled: true, 'data-testid': item.btnTestId })
          : (!item.installed
            ? h(Pill, { tone: 'neutral' }, '未安装')
            : (item.available
              ? h(Btn, { label: item.updateLabel || (item.latest ? ('更新到 ' + item.latest) : '安装更新'), kind: 'primary', small: true, icon: 'download', 'data-testid': item.btnTestId, disabled: busy || conflict, onClick: item.onUpdate })
              : (item.jobError
                ? h(Btn, { label: '重试更新', kind: 'primary', small: true, icon: 'refresh', 'data-testid': item.btnTestId, disabled: busy || conflict, onClick: item.onUpdate })
                : (item.checked
                  ? h(Pill, { tone: 'ok' }, '已是最新')
                  : h(Pill, { tone: item.error ? 'err' : 'neutral' }, item.error ? '检查失败' : '未检查')))))
        return h('div', { key: item.id, className: 'dnp-modal-line', 'data-testid': item.testid, style: { flexDirection: 'column', alignItems: 'stretch', gap: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, width: '100%' } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('strong', null, item.name),
              hint ? h('div', { className: 'hc-form-hint', style: item.error ? { color: 'var(--hc-err)' } : undefined }, hint) : null),
            h('div', { style: { flexShrink: 0 } }, actionNode)),
          item.running ? renderRuntimeProgress(item.progress, item.progressTestId) : null)
      }

      const visibleUpdateRows = updateRows.concat(hubUpdateRows).filter((item) => item && (item.installed || item.running || !!item.jobError))

      const activeModelDl = (ctx.s && ctx.s.download && !ctx.s.download.runtime)
        ? ctx.s.download
        : ((backends && backends.download && !backends.download.runtime) ? backends.download : null)
      const hubTypeFilters = [
        { id: 'all', label: '全部类型' },
        { id: 'gguf', label: 'GGUF' },
        { id: 'strata', label: 'Strata' },
        { id: 'onnx', label: 'ONNX' },
        { id: 'diffusion', label: '生图 / 生视频' },
        { id: 'audio', label: '语音 TTS / ASR' },
      ]
      const curHubFilter = ctx.hubFilter || 'all'
      const setHubFilter = ctx.setHubFilter || (() => {})
      return h('div', { className: 'hc-view', 'data-screen': 'models' },
        h('div', { className: 'hc-subtabs', role: 'group', 'aria-label': '模型与引擎视图' },
          h('button', { type: 'button', className: 'hc-subtab', 'aria-pressed': modelPane !== 'runtimes', 'data-testid': 'dnp-models-pane-library', onClick: () => setModelPane('library') },
            h(Icon, { name: 'search', size: 13 }), '模型库与下载'),
          h('button', { type: 'button', className: 'hc-subtab', 'aria-pressed': modelPane === 'runtimes', 'data-testid': 'dnp-models-pane-runtimes', onClick: () => setModelPane('runtimes') },
            h(Icon, { name: 'cpu', size: 13 }), '推理引擎与更新')),

        modelPane === 'runtimes'
          ? h(React.Fragment, null,
            // 统一运行时更新中心（只展示已安装或正在安装/失败的框架，卸载后不再残留）
            h('section', { className: 'hc-card', 'data-testid': 'dnp-updates-card' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' }, h(Icon, { name: 'refresh', size: 15 }), '运行时更新中心'),
                h('div', { className: 'hc-card-side' },
                  h(Btn, { label: '检查更新', kind: 'secondary', small: true, icon: 'refresh', disabled: busy || conflict, onClick: () => post('updates/check', {}, '检查更新', () => refresh()) }))),
              h('div', { className: 'hc-card-body' },
                visibleUpdateRows.length
                  ? visibleUpdateRows.map(renderUpdateRow)
                  : h('div', { className: 'hc-form-hint' }, '暂无已安装的推理引擎，可在下方引擎卡片按需安装，或在添加模型时自动安装。'))),
            // 模态分类筛选栏（LLM / 生图与生视频 / TTS / ASR / 媒体工具）
            h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '框架分类筛选', 'data-testid': 'dnp-runtime-categories' },
              catTabs.map((ct) => {
                const count = ct.id === 'all' ? allFamilyItems.length : allFamilyItems.filter((x) => x.category === ct.id).length
                const active = runtimeCat === ct.id
                return h('button', {
                  key: ct.id, type: 'button',
                  className: 'hc-quick-chip' + (active ? ' is-active' : ''),
                  'aria-pressed': active,
                  onClick: () => setRuntimeCat(ct.id),
                }, ct.label + ' (' + count + ')')
              })),
            // 统一 AI 模型运行框架卡片网格
            h('div', { className: 'hc-list-grid' },
              filteredFamilyItems.map((fam) => h('div', { key: fam.id, className: 'hc-item-card', 'data-testid': 'dnp-runtime-' + fam.id },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                  h('span', { className: 'hc-item-title' }, fam.name),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    fam.badge ? h(Pill, { tone: 'neutral' }, fam.badge) : null,
                    h(Pill, { tone: fam.installed ? 'ok' : 'neutral' }, fam.installed ? '已安装' : '未安装'))),
                h('div', { className: 'hc-item-sub' }, fam.desc),
                fam.job && fam.job.state === 'running'
                  ? renderRuntimeProgress(fam.job)
                  : (fam.job && fam.job.state === 'error'
                    ? h('div', { className: 'hc-form-hint', style: { marginTop: 6, color: 'var(--hc-err)' } }, '操作失败：' + (fam.job.error || '未知错误'))
                    : null),
                fam.variants.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
                    fam.variants.map((item) => {
                      const cKey = 'rm-rt:' + item.key
                      const isConfirm = confirming === cKey
                      return h('div', {
                        key: item.key,
                        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
                        'data-testid': 'dnp-runtime-variant-' + item.key,
                      },
                      h(Pill, { tone: 'neutral' }, item.label),
                      isConfirm
                        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                          h(Btn, {
                            label: '确认卸载', kind: 'danger', small: true,
                            'data-testid': 'dnp-runtime-remove-confirm-' + item.key,
                            disabled: busy || conflict,
                            onClick: () => { setConfirming(''); post(item.route, item.body, '卸载 ' + item.label, () => refresh(true)) },
                          }),
                          h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                        : h(Btn, {
                          label: '卸载', kind: 'ghost', small: true,
                          'data-testid': 'dnp-runtime-remove-' + item.key,
                          disabled: busy || conflict,
                          onClick: () => setConfirming(cKey),
                        }))
                    }))
                  : null,
                h('div', { className: 'hc-item-foot' },
                  h(Btn, {
                    label: fam.actionLabel,
                    kind: fam.installed ? 'secondary' : 'primary', small: true, icon: 'download',
                    'data-testid': fam.actionTestId || undefined,
                    disabled: fam.actionDisabled,
                    onClick: fam.onAction,
                  }),
                  h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('runtime/open-dir', { family: fam.id }, '打开 ' + fam.name + ' 目录') }),
                  h(Btn, { label: '设备设置', kind: 'ghost', small: true, onClick: () => { ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('devices') } }))))))
          : h(React.Fragment, null,
            // 实时下载进度条（如有正在运行的模型下载任务）
            activeModelDl && activeModelDl.state === 'error'
              ? (() => {
                const dl = activeModelDl
                const canRetry = !!(dl.repo || dl.filePath || dl.url || (Array.isArray(dl.files) && dl.files.length))
                const isResumable = !!dl.resumable
                const savedGot = Number(dl.got) || 0
                const savedTotal = Number(dl.total) || 0
                return h('section', { className: 'hc-card', 'data-testid': 'dnp-download-error' },
                  h('div', { className: 'hc-card-head' },
                    h('div', { className: 'hc-card-title', style: { color: 'var(--hc-err)' } }, h(Icon, { name: 'alert', size: 15 }), '模型下载中断：' + (dl.file || dl.repo || '')),
                    h('div', { className: 'hc-card-side' },
                      canRetry ? h(Btn, {
                        label: isResumable ? '继续下载' : '重试下载',
                        kind: 'primary', small: true, icon: 'play', 'data-testid': 'dnp-download-retry',
                        onClick: () => (ctx.resumeDownload ? ctx.resumeDownload(dl) : post('model/download', {
                          ...(dl.repo ? { repo: dl.repo } : {}),
                          ...(dl.url && !dl.repo ? { url: dl.url } : {}),
                          file: (Array.isArray(dl.files) && dl.files[0]) || dl.filePath || dl.file || '',
                          ...(Array.isArray(dl.files) && dl.files.length > 1 ? { files: dl.files } : {}),
                          async: true,
                        }, isResumable ? '继续下载' : '重试下载', () => refresh(true))),
                      }) : null,
                      isResumable ? h(Btn, {
                        label: '清除残留', kind: 'danger', small: true, 'data-testid': 'dnp-download-clear',
                        onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(false) : post('model/download/cancel', { pause: false }, '清除未完成文件', () => refresh(true))),
                      }) : null,
                      h(Btn, { label: '知道了', kind: 'ghost', small: true, onClick: () => refresh(true) }))),
                  h('div', { className: 'hc-card-body' },
                    h('div', { className: 'hc-form-hint', style: { color: 'var(--hc-err)' } }, dl.error || '模型下载失败'),
                    isResumable && savedGot > 0
                      ? h('div', { className: 'hc-form-hint', style: { marginTop: 4 } },
                        '已保留本地进度：' + hubSizeText(savedGot) + (savedTotal > 0 ? (' / ' + hubSizeText(savedTotal)) : '') + '，点击「继续下载」将从断点续传。')
                      : null))
              })()
              : null,
            activeModelDl && (activeModelDl.state === 'running' || activeModelDl.state === 'paused')
              ? (() => {
                const dl = activeModelDl
                const isPaused = dl.state === 'paused'
                const total = Number(dl.total) || 0
                const got = Number(dl.got) || 0
                const pct = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : null
                const fileCount = Array.isArray(dl.files) ? dl.files.length : 0
                const fileIdx = Number(dl.index) || 0
                const speed = Number(dl.speed) || 0
                const threads = Number(dl.threads) || 0
                const etaSec = (!isPaused && speed > 0 && total > got) ? Math.ceil((total - got) / speed) : 0
                const fmtEta = (sec) => {
                  if (sec >= 3600) return `剩余约 ${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`
                  if (sec >= 60) return `剩余约 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
                  return `剩余约 ${sec} 秒`
                }
                const speedText = !isPaused && speed > 0 ? (`${hubSizeText(speed)}/s`) : ''
                const capText = Number(dl.maxSpeedMBps) > 0 ? (`限速 ${dl.maxSpeedMBps} MB/s`) : ''
                const threadText = !isPaused && threads > 1 ? (`${threads} 线程`) : ''
                const etaText = etaSec > 0 ? fmtEta(etaSec) : ''
                const extras = [speedText, capText, threadText, etaText].filter(Boolean).join(' · ')
                const batchPrefix = fileCount > 1 ? (`第 ${Math.min(fileIdx + 1, fileCount)}/${fileCount} 个文件 · `) : ''
                return h('section', { className: 'hc-card', 'data-testid': 'dnp-download-progress' },
                  h('div', { className: 'hc-card-head' },
                    h('div', { className: 'hc-card-title' },
                      h(Icon, { name: 'download', size: 15 }),
                      (isPaused ? '已暂停：' : '正在下载：') + (dl.file || dl.repo || '模型文件')),
                    h('div', { className: 'hc-card-side' },
                      isPaused
                        ? h(Btn, {
                          label: '继续下载', kind: 'primary', small: true, icon: 'play', 'data-testid': 'dnp-download-resume',
                          onClick: () => (ctx.resumeDownload ? ctx.resumeDownload(dl) : post('model/download', {
                            repo: dl.repo || '',
                            file: (Array.isArray(dl.files) && dl.files[0]) || dl.filePath || dl.file || '',
                            ...(Array.isArray(dl.files) && dl.files.length > 1 ? { files: dl.files } : {}),
                            async: true,
                          }, '继续下载', () => refresh(true))),
                        })
                        : h(Btn, {
                          label: '暂停', kind: 'ghost', small: true, 'data-testid': 'dnp-download-pause',
                          onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(true) : post('model/download/cancel', { pause: true }, '暂停下载', () => refresh(true))),
                        }),
                      h(Btn, {
                        label: '取消', kind: 'danger', small: true, 'data-testid': 'dnp-download-cancel',
                        onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(false) : post('model/download/cancel', { pause: false }, '取消下载', () => refresh(true))),
                      }))),
                  h('div', { className: 'hc-card-body' },
                    h('div', { className: 'hc-progress' + (!isPaused && pct == null ? ' is-indet' : '') },
                      h('i', { style: pct != null ? { width: pct + '%' } : (isPaused ? { width: '0%' } : undefined) })),
                    h('div', { className: 'hc-form-hint' },
                      batchPrefix
                      + hubSizeText(got)
                      + (total > 0 ? (' / ' + hubSizeText(total) + '（' + pct + '%）') : '（已下载）')
                      + (extras ? (' · ' + extras) : '')
                      + (isPaused ? ' · 已暂停，可随时继续' : ''))))
              })()
              : null,
            // 双镜像模型全格式搜索与下载
            (() => {
              const cfgMirror = String(ctx.hubMirror || (ctx.c && ctx.c.download && ctx.c.download.mirror) || 'hf-mirror').toLowerCase()
              const mirrorLabel = cfgMirror === 'modelscope' ? 'ModelScope（魔搭）' : 'hf-mirror'
              return h('section', { className: 'hc-card' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' }, h(Icon, { name: 'download', size: 15 }), '搜索并下载模型', h(Pill, { tone: cfgMirror === 'modelscope' ? 'warn' : 'info' }, mirrorLabel)),
                h('div', { className: 'hc-card-side' },
                  h(Btn, { label: '下载设置', kind: 'ghost', small: true, icon: 'sliders', 'data-testid': 'dnp-goto-download-settings', onClick: () => { ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('download') } }),
                  h(Btn, { label: '打开目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开模型目录') }),
                  h(Btn, { label: '整理目录', kind: 'ghost', small: true, icon: 'spark', disabled: busy || conflict, onClick: () => post('mods/tidy', {}, '整理模型目录', () => refresh()) }))),
              h('div', { className: 'hc-card-body' },
                h('div', { className: 'hc-search-bar' },
                  h(Icon, { name: 'search', size: 15 }),
                  h('input', {
                    value: hubQuery, placeholder: `搜索 ${mirrorLabel} 模型仓库，例如 Qwen4、DeepSeek、IndexTTS、Flux…`,
                    onChange: (e) => setHubQuery(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') searchHub(hubQuery, curHubFilter) },
                  }),
                  h(Btn, { label: hubSearching ? '搜索中…' : '搜索', kind: 'primary', small: true, disabled: hubSearching || !String(hubQuery || '').trim(), onClick: () => searchHub(hubQuery, curHubFilter) })),
                h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '模型类型筛选' },
                  hubTypeFilters.map((tf) => {
                    const active = curHubFilter === tf.id
                    return h('button', {
                      key: tf.id,
                      type: 'button',
                      'data-testid': 'dnp-hub-filter-' + tf.id,
                      className: 'hc-quick-chip' + (active ? ' is-active' : ''),
                      'aria-pressed': active,
                      onClick: () => {
                        setHubFilter(tf.id)
                        if (String(hubQuery || '').trim()) searchHub(hubQuery, tf.id)
                      },
                    }, tf.label)
                  })),
                !(hubResults && hubResults.length) && !String(hubQuery || '').trim()
                  ? h('div', { className: 'hc-chip-row', 'data-testid': 'dnp-hub-quick-searches', style: { marginTop: 6, alignItems: 'center' } },
                    h('span', { className: 'hc-form-hint', style: { margin: 0 } }, '热门：'),
                    ['Qwen4', 'Qwen3', 'DeepSeek', 'Gemma', 'IndexTTS', 'Flux'].map((kw) =>
                      h('button', {
                        key: kw, type: 'button', className: 'hc-quick-chip',
                        onClick: () => { setHubQuery(kw); searchHub(kw, curHubFilter) },
                      }, kw)))
                  : null,
                (hubResults || []).length
                  ? h('div', { className: 'hc-list-grid' },
                    hubResults.map((r) => h('div', { key: r.id, className: 'hc-item-card' },
                      h('div', { className: 'hc-item-title' }, r.id),
                      h('div', { className: 'hc-item-sub' }, (r.downloads != null ? ('下载 ' + r.downloads) : '') + (r.likes != null ? (' · 点赞 ' + r.likes) : '')),
                      h('div', { className: 'hc-item-foot' },
                        h(Btn, { label: '选择文件下载', kind: 'primary', small: true, icon: 'download', onClick: () => openHubRepo(r.id) })))))
                  : null))
            })(),
            // 本地已下载模型网格
            h('section', { 'aria-label': '本地模型库' },
              h('div', { className: 'hc-sect-head', style: { marginBottom: 12 } },
                h('div', { className: 'hc-sect-title-row' },
                  h('h3', { className: 'hc-sect-title' }, '本地模型库'),
                  h(Pill, { tone: 'neutral' }, allModels.length + ' 个模型'),
                  h(Pill, { tone: 'info' }, '① 下载 → ② 添加设关键值 → ③ 自动装框启动'))),
              (ctx.s && ctx.s.autopilot && ctx.s.autopilot.running)
                ? h('div', { className: 'hc-card', style: { marginBottom: 12 }, 'data-testid': 'dnp-autopilot-progress' },
                  h('div', { className: 'hc-card-body' },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12.5 } },
                      h('strong', null, ctx.s.autopilot.phaseLabel || '正在后台准备模型…'),
                      h('span', { className: 'hc-mono' }, (ctx.s.autopilot.percent != null ? ctx.s.autopilot.percent + '%' : '进行中'))),
                    h('div', { className: 'hc-progress' },
                      h('i', { style: { width: (Number(ctx.s.autopilot.percent) || 15) + '%' } }))))
                : null,
              allModels.length
                ? (() => {
                  const cfgObj = (ctx.s && ctx.s.config) || {}
                  const normMount = (v) => String(v || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                  const mountedSet = new Set()
                  const addMounted = (v) => {
                    const n = normMount(v)
                    if (!n) return
                    mountedSet.add(n)
                    const lf = n.split('/').pop()
                    if (lf) mountedSet.add(lf)
                    const st = modelLeaf(n).toLowerCase()
                    if (st) mountedSet.add(st)
                  }
                  ;(Array.isArray(cfgObj.slots) ? cfgObj.slots : []).forEach((sl) => {
                    if (sl && sl.enabled !== false && sl.model) addMounted(sl.model)
                  })
                  if (cfgObj.tts && cfgObj.tts.enabled !== false && cfgObj.tts.model) {
                    addMounted(cfgObj.tts.model)
                  }
                  if (cfgObj.media && cfgObj.media.image && cfgObj.media.image.model) {
                    addMounted(cfgObj.media.image.model)
                  }
                  if (cfgObj.media && cfgObj.media.video && cfgObj.media.video.model) {
                    addMounted(cfgObj.media.video.model)
                  }
                  const lmQ = String(ctx.localModelQuery || '').trim().toLowerCase()
                  const lmF = ctx.localModelFilter || 'all'
                  const filteredModels = allModels.filter((m) => {
                    const bk = String(m.backend || '')
                    if (lmF === 'gguf' && !(bk.startsWith('llamacpp') || bk === 'gguf')) return false
                    if (lmF === 'strata' && !(isStrataFramework(bk) || bk === 'strata')) return false
                    if (lmF === 'npu' && !(bk === 'flm' || bk === 'amd-hybrid')) return false
                    if (lmF === 'media' && !(bk === 'onnx-tts' || bk === 'sd-image' || bk === 'sd-video')) return false
                    if (!lmQ) return true
                    const hay = [m.name, modelKey(m), m.id, m.file, bk].filter(Boolean).join(' ').toLowerCase()
                    return hay.includes(lmQ)
                  })
                  const localCats = [
                    { id: 'all', label: '全部' },
                    { id: 'gguf', label: 'GGUF' },
                    { id: 'strata', label: 'Strata' },
                    { id: 'npu', label: 'FLM/OGA' },
                    { id: 'media', label: '语音/媒体' },
                  ]
                  return h(React.Fragment, null,
                    h('div', { 'data-testid': 'dnp-local-models-filter', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 } },
                      h('input', {
                        type: 'text', className: 'hc-input', style: { maxWidth: 260 },
                        value: ctx.localModelQuery || '',
                        placeholder: '筛选本地模型名或路径…',
                        onChange: (e) => ctx.setLocalModelQuery(e.target.value),
                      }),
                      h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '本地模型分类筛选' },
                        localCats.map((cat) => h('button', {
                          key: cat.id, type: 'button',
                          className: 'hc-quick-chip' + (lmF === cat.id ? ' is-active' : ''),
                          'aria-pressed': lmF === cat.id,
                          onClick: () => ctx.setLocalModelFilter(cat.id),
                        }, cat.label)))),
                    filteredModels.length
                      ? h('div', { className: 'hc-list-grid' },
                        filteredModels.map((m) => {
                          const key = modelKey(m)
                          const label = m.name || modelLeaf(m.file || m.id || key)
                          const isMounted = [key, m.path, m.file, m.id].some((cand) => {
                            const n = normMount(cand)
                            if (!n) return false
                            const lf = n.split('/').pop()
                            const st = modelLeaf(n).toLowerCase()
                            return mountedSet.has(n) || (lf && mountedSet.has(lf)) || (st && mountedSet.has(st))
                          })
                          const noDelete = m.backend === 'sd-image' || m.backend === 'sd-video' || m.backend === 'amd-hybrid'
                          return h('div', { key: key + ':' + m.backend, className: 'hc-item-card' },
                            h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 } },
                              h('span', { className: 'hc-item-title' }, label),
                              h('span', { style: { display: 'inline-flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end', flexShrink: 0 } },
                                h(Tag, { tone: 'neutral' }, backendTitle(m.backend)),
                                isMounted ? h(Pill, { tone: 'ok', 'data-testid': 'dnp-model-mounted' }, '已挂载') : null)),
                            h('div', { className: 'hc-item-sub' }, sizeText(m.size) || (Number(m.sizeMB) > 0 ? hubSizeText(Number(m.sizeMB) * 1048576) : '') || m.file || m.id || ''),
                            h('div', { className: 'hc-item-foot' },
                              h(Btn, {
                                label: '加入工作台', kind: 'secondary', small: true, icon: 'plus',
                                disabled: busy || conflict,
                                onClick: () => {
                                  const isTtsModel = m.backend === 'onnx-tts'
                                  const isImgModel = m.backend === 'sd-image'
                                  const isVidModel = m.backend === 'sd-video'
                                  const vm = Array.isArray(ctx.visibleModes) ? ctx.visibleModes : []
                                  const firstStrata = vm.find((fm) => isStrataFramework(fm.id))
                                  const firstLlama = vm.find((fm) => String(fm.id || '').startsWith('llamacpp'))
                                  const initBackend = isTtsModel
                                    ? 'onnx-tts'
                                    : (isImgModel || isVidModel)
                                      ? 'sd-cpp'
                                      : (isStrataFramework(m.backend)
                                        ? (isStrataFramework(currentBackend) ? currentBackend : ((firstStrata && firstStrata.id) || 'strata-cuda'))
                                        : (m.backend === 'flm' || m.backend === 'amd-hybrid') ? m.backend
                                          : (String(currentBackend || '').startsWith('llamacpp') ? currentBackend : ((firstLlama && firstLlama.id) || 'llamacpp-vulkan')))
                                  setModals((md) => ({
                                    ...md,
                                    addSlot: {
                                      role: isTtsModel ? 'tts' : (isImgModel ? 'image' : (isVidModel ? 'video' : 'chat')),
                                      backend: initBackend,
                                      model: key, modelLabel: label, modelBackend: m.backend,
                                      lockedModel: true, device: '',
                                      contextWindow: '', steps: '', size: '1024x1024', speed: '1',
                                    },
                                  }))
                                },
                              }),
                              noDelete
                                ? null
                                : (confirming === 'del:' + key
                                  ? h(React.Fragment, null,
                                    h(Btn, { label: '确认删除', kind: 'danger', small: true, disabled: busy, onClick: () => { setConfirming(''); post('model/delete', { model: key, backend: m.backend }, '删除模型', () => { refresh(true); ctx.refreshMultiSlots() }) } }),
                                    h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                                  : h(Btn, { icon: 'trash', iconOnly: true, kind: 'ghost', small: true, title: '移至回收站', disabled: busy || conflict, onClick: () => setConfirming('del:' + key) }))))
                        }))
                      : h('div', { className: 'hc-empty' },
                        h('div', null, '没有匹配的本地模型。'),
                        h(Btn, { label: '清空筛选', kind: 'ghost', small: true, onClick: () => { ctx.setLocalModelQuery(''); ctx.setLocalModelFilter('all') } })))
                })()
                : h('div', { className: 'hc-empty' }, '本地 Mods 目录还没有发现模型，可以在上方搜索下载。'))))
    }

    function renderSettingsView(ctx) {
      const {
        settingsPane, setSettingsPane, settings, editSetting, settingsDirty,
        saveSettings, resetSettings, busy, conflict, c, backends, bootStatus, setBootDlg, health, post,
      } = ctx

      const panes = [
        { id: 'connect', label: '服务与网络', icon: 'network' },
        { id: 'devices', label: '显卡与设备', icon: 'cpu' },
        { id: 'performance', label: '显存与调度', icon: 'sliders' },
        { id: 'media', label: '媒体与语音', icon: 'wand' },
        { id: 'download', label: '下载与镜像', icon: 'download' },
        { id: 'runtime', label: '路径与环境', icon: 'folder' },
      ]

      const sectionHead = (title, desc) => h('div', { style: { paddingTop: 6, paddingBottom: 2, borderBottom: '1px solid var(--hc-line, rgba(128,128,128,.16))' } },
        h('div', { style: { fontSize: 13, fontWeight: 700, color: 'var(--hc-ink)' } }, title),
        desc ? h('div', { className: 'hc-form-hint', style: { marginTop: 2 } }, desc) : null)

      const physGpusAll = extractPhysGpus(health, backends)
      const isBackendInstalledAll = (bk) => {
        if (bk === 'strata') {
          if (backends && backends.strata && backends.strata.available === false) return false
          if (backends && backends.strata && backends.strata.available) return true
          return ((backends && backends.list) || []).some((b) => b && (b.id === 'strata' || /^strata-/.test(String(b.id || ''))) && b.installed) || physGpusAll.length > 0
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === bk && b.installed)
      }
      const advHwOn = settings.advancedHardwareMode === true

      return h('div', { className: 'hc-view', 'data-screen': 'settings' },
        h('div', { className: 'hc-settings-layout' },
          h('nav', { className: 'hc-settings-nav', role: 'group', 'aria-label': '设置分组' },
            panes.map((p) => h('button', {
              key: p.id, type: 'button', className: 'hc-snav-btn',
              'aria-pressed': settingsPane === p.id,
              'data-testid': 'dnp-settings-pane-' + p.id,
              onClick: () => setSettingsPane(p.id),
            }, h(Icon, { name: p.icon, size: 15 }), p.label))),

          h('section', { className: 'hc-card' },
            h('div', { className: 'hc-card-head' },
              h('div', { className: 'hc-card-title' }, (panes.find((p) => p.id === settingsPane) || panes[0]).label),
              h('div', { className: 'hc-card-side' }, '保存后立即生效')),
            h('div', { className: 'hc-card-body' },
              settingsPane === 'connect' ? h('div', { className: 'hc-form-rows' },
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '显示名称'), h('div', { className: 'hc-form-hint' }, '显示在面板左上角和侧边栏')),
                  h('input', { id: 'dnp-display-name', className: 'hc-input', value: settings.displayName || '', disabled: busy, onChange: (e) => editSetting('displayName', e.target.value) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '服务端口'), h('div', { className: 'hc-form-hint' }, '0 表示自动分配；固定端口范围 1–65535')),
                  h('input', { id: 'dnp-port', className: 'hc-input is-mono', value: settings.frontPort, disabled: busy, onChange: (e) => editSetting('frontPort', e.target.value) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '允许局域网访问'), h('div', { className: 'hc-form-hint' }, '开启后同网段设备可访问推理端口')),
                  h(Switch, { id: 'dnp-lan', checked: !!settings.lanAccess, disabled: busy, onChange: (v) => editSetting('lanAccess', v) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '局域网免 Token（仅推理）'), h('div', { className: 'hc-form-hint' }, '仅对 /v1/* 推理请求免 Token，控制面仍受保护')),
                  h(Switch, { id: 'dnp-lan-noauth', checked: !!settings.lanNoAuth, disabled: busy, onChange: (v) => editSetting('lanNoAuth', v) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, 'API Token'), h('div', { className: 'hc-form-hint' }, settings.clearToken ? '保存后将清除现有 Token' : (c.hasApiToken ? '已设置：留空保留原值' : '留空表示不启用 Token（≥16 字符）'))),
                  h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                    h('input', { id: 'dnp-token', type: 'password', className: 'hc-input is-mono', placeholder: settings.clearToken ? '已标记清除' : (c.hasApiToken ? '••••••••（留空保留）' : '未设置'), value: settings.apiToken || '', disabled: busy || !!settings.clearToken, onChange: (e) => { editSetting('clearToken', false); editSetting('apiToken', e.target.value) } }),
                    c.hasApiToken ? h(Btn, {
                      label: settings.clearToken ? '撤销清除' : '清除 Token',
                      kind: settings.clearToken ? 'ghost' : 'danger',
                      small: true,
                      disabled: busy,
                      'data-testid': 'dnp-token-clear',
                      onClick: () => {
                        const next = !settings.clearToken
                        editSetting('clearToken', next)
                        if (next) editSetting('apiToken', '')
                      },
                    }) : null)),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '开机自启动'), h('div', { className: 'hc-form-hint' }, bootStatus && bootStatus.enabled ? '已开启：登录 Windows 后自动拉起' : '关闭：随 DSH 启停')),
                  h(Btn, {
                    label: bootStatus && bootStatus.enabled ? '关闭自启动' : '开启自启动',
                    kind: bootStatus && bootStatus.enabled ? 'danger' : 'secondary', small: true, icon: 'shield',
                    disabled: busy || conflict,
                    onClick: () => setBootDlg({ step: bootStatus && bootStatus.enabled ? 'disable' : 'arm' }),
                  }))) : null,

              settingsPane === 'devices' ? (() => {
                const physGpus = physGpusAll
                const npus = (backends && backends.hardware && Array.isArray(backends.hardware.npus))
                  ? backends.hardware.npus.filter((n) => n && n.name)
                  : []
                const cpuInfo = (backends && backends.hardware && backends.hardware.cpu) || null
                const totalRamGB = (ctx.s && ctx.s.scheduler && ctx.s.scheduler.budgets && Number(ctx.s.scheduler.budgets.totalRamMB) > 0)
                  ? Math.round(Number(ctx.s.scheduler.budgets.totalRamMB) / 1024)
                  : 0
                const flmInstalled = isBackendInstalledAll('flm')
                const ogaInf = (ctx.s && ctx.s.inference) || {}
                const ogaOpt = Array.isArray(ogaInf.options) ? ogaInf.options.find((o) => o && o.id === 'amd-hybrid') : null
                const ogaMeta = ogaInf.oga || null
                const ogaReady = !!(
                  (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
                  || (ogaMeta && (ogaMeta.installed || ogaMeta.available || ogaMeta.ready))
                  || (ctx.s && ctx.s.hybrid && ctx.s.hybrid.available)
                  || !!(backends && backends.list && backends.list.some((b) => b && b.id === 'amd-hybrid' && b.installed))
                )
                const visibleBindingBackends = DEVICE_BINDING_BACKENDS.filter((bk) => isBackendInstalledAll(bk))
                const bindTitles = {
                  'llamacpp-vulkan': 'GPU · Vulkan',
                  'llamacpp-rocm': 'GPU · ROCm',
                  'llamacpp-cuda': 'GPU · CUDA',
                  strata: 'GPU · Strata',
                }
                const curBase = String(settings.computeBase || '').trim().toLowerCase()
                const baseChoices = availableComputeBases(physGpus)
                const gpuCompats = physGpus.map((g) => evaluateGpuCompatibility(g, curBase, backends, physGpus))
                const allCompatible = !curBase || gpuCompats.every((x) => x.compatible)
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-compute-base-card' },
                    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                      h('div', { style: { fontSize: 13, fontWeight: 700, color: 'var(--hc-ink)' } }, '计算基底与主显卡（强锁定）'),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                        curBase
                          ? h(Pill, { tone: allCompatible ? 'ok' : 'warn', dot: true }, allCompatible
                            ? (physGpus.length >= 2 ? '多卡同基底就绪' : '基底已锁定：' + curBase.toUpperCase())
                            : '存在不兼容显卡')
                          : h(Pill, { tone: 'neutral' }, '未锁定'),
                        h(Btn, {
                          label: '打开向导', kind: 'ghost', small: true, icon: 'wand',
                          disabled: busy,
                          onClick: () => ctx.setModals && ctx.setModals((m) => ({ ...m, baseWizard: true })),
                        }))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '图形 / 计算 API 基底'),
                        h('div', { className: 'hc-form-hint' }, '锁定后所有自动下载与框架选择严格只用该基底，绝不跨基底误装；换显卡后可在此随时更改。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-compute-base-select',
                        value: curBase,
                        disabled: busy,
                        onChange: (e) => editSetting('computeBase', e.target.value),
                      },
                      h('option', { value: '' }, '未锁定（自动）'),
                      baseChoices.map((b) => h('option', { key: b, value: b }, computeBaseLabel(b))),
                      curBase && !baseChoices.includes(curBase)
                        ? h('option', { value: curBase }, computeBaseLabel(curBase) + '（当前保存值）')
                        : null)),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '首选主显卡'),
                        h('div', { className: 'hc-form-hint' }, '默认运行主模型的显卡；不兼容当前基底的显卡会自动标出警告。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-preferred-gpu-select',
                        value: settings.preferredGpu != null ? String(settings.preferredGpu) : '',
                        disabled: busy,
                        onChange: (e) => editSetting('preferredGpu', e.target.value),
                      },
                      (() => {
                        const compatGpus = physGpus.filter((g, i) => !curBase || !gpuCompats[i] || gpuCompats[i].compatible)
                        const dualVal = compatGpus.length >= 2 ? compatGpus.map((g, i) => String(g.index ?? i)).join(',') : ''
                        const curPref = settings.preferredGpu != null ? String(settings.preferredGpu).trim().toLowerCase() : ''
                        const inOptions = !curPref
                          || curPref === 'cpu'
                          || (dualVal && curPref === dualVal)
                          || compatGpus.some((g, i) => String(g.index ?? i) === curPref)
                        return h(React.Fragment, null,
                          h('option', { value: '' }, '自动'),
                          compatGpus.map((g, i) => h('option', { key: String(g.index ?? i), value: String(g.index ?? i) }, formatGpuOption(g, i))),
                          dualVal
                            ? h('option', { value: dualVal }, '双卡（' + compatGpus.map((g, i) => 'GPU' + String(g.index ?? i)).join(' + ') + '）')
                            : null,
                          h('option', { value: 'cpu' }, 'CPU（纯 CPU · 零显存占用）'),
                          !inOptions
                            ? h('option', { value: curPref }, (/^\d+(?:,\d+)+$/.test(curPref) ? ('双卡 ' + curPref) : ('GPU' + curPref)) + '（当前保存值）')
                            : null)
                      })()))),
                  (physGpus.length || npus.length || cpuInfo)
                    ? h('div', { className: 'hc-list-grid', 'data-testid': 'dnp-gpu-cards' },
                      physGpus.map((g, i) => {
                        const ecc = gpuEccTag(g)
                        const vram = g.vramGB ? (g.vramGB + ' GB') : (g.vramMB ? vramText(g.vramMB) : '')
                        const cm = gpuCompats[i] || { compatible: true, tone: 'ok', badge: '', reason: '' }
                        return h('div', {
                          key: String(g.index ?? i) + ':' + (g.name || ''),
                          className: 'hc-item-card',
                          'data-testid': 'dnp-gpu-card-' + (g.index ?? i),
                        },
                          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                            h('span', { className: 'hc-item-title' }, gpuDisplayLabel(g)),
                            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                              cm.badge ? h(Pill, { tone: cm.tone, title: cm.reason || undefined }, cm.badge) : null,
                              h(Pill, { tone: cm.compatible ? 'ok' : 'warn' }, 'GPU' + (g.index ?? i)))),
                          h('div', { className: 'hc-item-sub' }, [g.vendor ? String(g.vendor).toUpperCase() : '', vram ? ('显存 ' + vram) : '', ecc || ''].filter(Boolean).join(' · ')),
                          !cm.compatible && cm.reason
                            ? h('div', { className: 'hc-form-hint', style: { color: 'var(--hc-warn, #d97706)', marginTop: 4 } }, cm.reason)
                            : null)
                      }),
                      npus.map((n, i) => h('div', { key: 'npu-' + i + ':' + (n.name || ''), className: 'hc-item-card', 'data-testid': 'dnp-npu-card-' + i },
                        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                          h('span', { className: 'hc-item-title' }, n.name),
                          h(Pill, { tone: 'ok' }, 'NPU')),
                        h('div', { className: 'hc-item-sub' }, [n.vendor ? String(n.vendor).toUpperCase() : 'NPU', n.status || '就绪'].filter(Boolean).join(' · ')))),
                      cpuInfo
                        ? h('div', { key: 'cpu-card', className: 'hc-item-card', 'data-testid': 'dnp-cpu-card' },
                          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                            h('span', { className: 'hc-item-title' }, cpuInfo.model || 'CPU'),
                            h(Pill, { tone: 'neutral' }, 'CPU')),
                          h('div', { className: 'hc-item-sub' }, [
                            (Number(cpuInfo.physicalCores || cpuInfo.physical) > 0) ? ((cpuInfo.physicalCores || cpuInfo.physical) + ' 核') : '',
                            (Number(cpuInfo.logicalCores || cpuInfo.logical) > 0) ? ((cpuInfo.logicalCores || cpuInfo.logical) + ' 线程') : '',
                            totalRamGB ? ('内存 ' + totalRamGB + ' GB') : '',
                          ].filter(Boolean).join(' · ')))
                        : null)
                    : h('div', { className: 'hc-empty' }, '尚未探测到可用计算设备'),
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-advanced-hw-card' },
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '高级功能（分框架绑卡 / 全量参数）'),
                        h('div', { className: 'hc-form-hint' }, '关闭时统一遵循上方全局「计算基底与首选主显卡」；开启后可按框架单独指定设备，并在添加模型时展开完整框架参数。')),
                      h(Switch, {
                        id: 'dnp-advanced-hw-toggle',
                        checked: advHwOn,
                        disabled: busy,
                        onChange: (v) => editSetting('advancedHardwareMode', v),
                      }))),
                  advHwOn ? h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-per-backend-devices' },
                    sectionHead('按框架单独指定设备', '覆盖全局首选主显卡；生图、生视频、TTS 的设备选择已统一收口至「媒体与语音」。'),
                    visibleBindingBackends.map((bk) => {
                      const isStrataBind = bk === 'strata'
                      const inv = inventoryForBackend(backends, bk)
                      let candidates = []
                      if (isStrataBind) {
                        candidates = physGpus.map((g, idx) => ({
                          value: String(g.index ?? idx),
                          label: formatGpuOption(g, idx),
                        }))
                      } else {
                        const devs = inv && Array.isArray(inv.devices) ? inv.devices : []
                        candidates = devs.map((raw) => {
                          const parsed = parseDeviceId(raw)
                          const hit = findPhysGpuForDevice(bk, raw, physGpus)
                          return {
                            value: parsed.id,
                            label: hit
                              ? formatGpuOption(hit.gpu, hit.index)
                              : (deviceShortName(raw) + '（' + parsed.id + '）'),
                          }
                        })
                        if (candidates.length >= 2) {
                          const allVal = candidates.map((x) => x.value).join(',')
                          candidates.push({ value: allVal, label: '双卡均衡（' + candidates.map((x) => x.label).join(' + ') + '）' })
                        }
                      }
                      const curVal = String((settings.deviceBinding && settings.deviceBinding[bk]) || '')
                      const hasCur = !curVal || candidates.some((x) => x.value === curVal)
                      const disabled = busy || !candidates.length
                      const hint = candidates.length
                        ? '选择该后端使用的显卡；「自动」交给驱动决定。'
                        : ((inv && inv.error) || '该后端未枚举到可用 GPU 设备')
                      return h('div', { key: bk, className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, bindTitles[bk] || bk),
                          h('div', { className: 'hc-form-hint' }, hint)),
                        h('select', {
                          className: 'hc-select',
                          'data-testid': 'dnp-device-bind-' + bk,
                          value: curVal,
                          disabled,
                          onChange: (e) => editSetting('deviceBinding', { ...(settings.deviceBinding || {}), [bk]: e.target.value }),
                        },
                        h('option', { value: '' }, '自动'),
                        candidates.map((cand) => h('option', { key: cand.value, value: cand.value }, cand.label)),
                        !hasCur ? h('option', { value: curVal }, curVal + '（当前保存值）') : null))
                    }),
                    (npus.length || flmInstalled)
                      ? h('div', { key: 'npu-flm', className: 'hc-form-row', 'data-testid': 'dnp-device-bind-flm' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, 'NPU · FastFlowLM'),
                          h('div', { className: 'hc-form-hint' }, npus.length ? ('运行于 ' + npus[0].name + '（专属 NPU，无需手动绑卡）。') : '已安装 FLM，等待探测到 AMD NPU。')),
                        h(Pill, { tone: flmInstalled && npus.length ? 'ok' : 'neutral' }, flmInstalled ? (npus.length ? 'NPU 就绪' : '已安装') : '未安装'))
                      : null,
                    (npus.length || ogaReady)
                      ? h('div', { key: 'npu-oga', className: 'hc-form-row', 'data-testid': 'dnp-device-bind-oga' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, 'NPU + iGPU · AMD OGA 混合'),
                          h('div', { className: 'hc-form-hint' }, 'NPU 负责预填充 + iGPU 负责解码（AI MAX 混合推理）。')),
                        h(Pill, { tone: ogaReady ? 'ok' : 'neutral' }, ogaReady ? '环境就绪' : '未配置'))
                      : null) : null)
              })() : null,

              settingsPane === 'performance' ? (() => {
                const ll = settings.lazyLoad || {}
                const setLl = (k, v) => editSetting('lazyLoad', { ...ll, [k]: v })
                const sched = settings.scheduler || { targetGpu: '', vramBudgetMB: '0', ramBudgetMB: '0', preemptPolicy: 'yield', evictSettleMs: '400', keepCpuServices: true }
                const setSched = (k, v) => editSetting('scheduler', { ...sched, [k]: v })
                const physGpusSched = physGpusAll.length
                  ? physGpusAll
                  : (((ctx.s && ctx.s.scheduler && Array.isArray(ctx.s.scheduler.gpus)) ? ctx.s.scheduler.gpus : []).map((g, i) => ({
                    index: g.index != null ? Number(g.index) : i,
                    name: String(g.name || ('GPU ' + i)),
                    vramMB: Number(g.vramTotalMB) || 0,
                  })))
                const chosenGpuObj = sched.targetGpu !== ''
                  ? physGpusSched.find((g, i) => String(g.index ?? i) === String(sched.targetGpu))
                  : null
                const maxDetectedVram = chosenGpuObj && chosenGpuObj.vramMB > 0
                  ? chosenGpuObj.vramMB
                  : Math.max(0, ...physGpusSched.map((g) => g.vramMB || 0))
                const vramMaxMB = maxDetectedVram > 0 ? Math.max(4096, Math.ceil(maxDetectedVram / 1024) * 1024) : 16384
                const curVramMB = Math.min(vramMaxMB, Math.max(0, Number(sched.vramBudgetMB) || 0))
                const totalRamMB = (ctx.s && ctx.s.scheduler && ctx.s.scheduler.budgets && Number(ctx.s.scheduler.budgets.totalRamMB) > 0)
                  ? Number(ctx.s.scheduler.budgets.totalRamMB)
                  : ((backends && backends.hardware && backends.hardware.ram && Number(backends.hardware.ram.totalMB) > 0)
                    ? Number(backends.hardware.ram.totalMB)
                    : 32768)
                const ramMaxMB = Math.max(8192, Math.ceil(totalRamMB / 1024) * 1024)
                const curRamMB = Math.min(ramMaxMB, Math.max(0, Number(sched.ramBudgetMB) || 0))
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows' },
                    sectionHead('统一资源池预算', '定义热层 GPU 显存与温层 RAM 内存池上限及抢占策略。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '调度基准显卡'),
                        h('div', { className: 'hc-form-hint' }, '选择后自动按该显卡物理显存校准下方显存预算滑轨上限。')),
                      h('select', {
                        className: 'hc-select', value: sched.targetGpu || '', disabled: busy,
                        'data-testid': 'dnp-sched-target-gpu',
                        onChange: (e) => {
                          const nextGpu = e.target.value
                          const hit = nextGpu !== '' ? physGpusSched.find((g, i) => String(g.index ?? i) === String(nextGpu)) : null
                          const rawMax = hit && hit.vramMB > 0 ? hit.vramMB : Math.max(0, ...physGpusSched.map((g) => g.vramMB || 0))
                          const nextMax = rawMax > 0 ? Math.max(4096, Math.ceil(rawMax / 1024) * 1024) : 16384
                          const clamped = Number(sched.vramBudgetMB) > nextMax ? String(nextMax) : sched.vramBudgetMB
                          editSetting('scheduler', { ...sched, targetGpu: nextGpu, vramBudgetMB: clamped })
                        },
                      },
                      (() => {
                        const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                        const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                        const isCpu = prefVal === 'cpu'
                        const singleGpu = !isDual && !isCpu
                          ? (prefVal !== '' ? physGpusSched.find((g, i) => String(g.index ?? i) === prefVal) : physGpusSched[0])
                          : null
                        const list = isDual ? physGpusSched : (singleGpu ? [singleGpu] : [])
                        const curVal = sched.targetGpu || ''
                        return h(React.Fragment, null,
                          h('option', { value: '' }, isDual ? '自动（按最大显存卡校准）' : '自动（跟随主卡）'),
                          list.map((g, idx) => {
                            const gi = g.index ?? idx
                            return h('option', { key: 'sg-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                          }),
                          !isDual && curVal && !list.some((g, i) => String(g.index ?? i) === curVal)
                            ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                            : null)
                      })())),
                    h('div', { className: 'hc-form-row' },
                      h('div', { style: { flex: 1, minWidth: 0 } },
                        h('div', { className: 'hc-slider-head' },
                          h('span', { className: 'hc-form-label' }, '热层 · GPU 显存预算'),
                          h('span', { className: 'hc-slider-val' }, curVramMB === 0 ? '自动' : ((curVramMB / 1024).toFixed(1) + ' GB · ' + curVramMB + ' / ' + vramMaxMB + ' MB')),
                          curVramMB > 0 ? h('button', { type: 'button', className: 'hc-param-clear', onClick: () => setSched('vramBudgetMB', '0') }, '× 自动') : null),
                        h('input', {
                          type: 'range', className: 'hc-range', min: 0, max: vramMaxMB, step: 256,
                          value: curVramMB, disabled: busy,
                          'data-testid': 'dnp-sched-vram-slider',
                          onChange: (e) => setSched('vramBudgetMB', String(e.target.value)),
                        }),
                        h('div', { className: 'hc-form-hint' }, '已按 ' + (chosenGpuObj ? formatGpuOption(chosenGpuObj, chosenGpuObj.index) : '最大物理显卡') + ' 校准为完整容量 ' + (vramMaxMB / 1024).toFixed(0) + ' GB。建议预留 10%–15% 余量以防 OOM（0 = 自动）。'))),
                    h('div', { className: 'hc-form-row' },
                      h('div', { style: { flex: 1, minWidth: 0 } },
                        h('div', { className: 'hc-slider-head' },
                          h('span', { className: 'hc-form-label' }, '温层 · 内存池预算（RAM 溢出/降级）'),
                          h('span', { className: 'hc-slider-val' }, curRamMB === 0 ? '自动' : ((curRamMB / 1024).toFixed(1) + ' GB / ' + (ramMaxMB / 1024).toFixed(0) + ' GB')),
                          [0, 16384, 32768, 49152].filter((v) => v === 0 || v <= ramMaxMB).map((v) =>
                            h('button', {
                              key: 'ram-preset-' + v,
                              type: 'button',
                              className: 'hc-param-clear' + (curRamMB === v ? ' is-active' : ''),
                              disabled: busy,
                              onClick: () => setSched('ramBudgetMB', String(v)),
                            }, v === 0 ? '自动' : ((v / 1024) + 'G')))),
                        h('input', {
                          type: 'range', className: 'hc-range', min: 0, max: ramMaxMB, step: 512,
                          value: curRamMB, disabled: busy,
                          'data-testid': 'dnp-sched-ram-slider',
                          onChange: (e) => setSched('ramBudgetMB', String(e.target.value)),
                        }),
                        (() => {
                          const hotEst = curVramMB > 0 ? curVramMB : Math.max(2048, vramMaxMB - Math.max(1536, Math.round(vramMaxMB * 0.15)))
                          const warmEst = curRamMB > 0 ? curRamMB : Math.max(4096, totalRamMB - 8192)
                          return h('div', { className: 'hc-form-hint' },
                            '当前统一运行池 ≈ 热层 ' + (hotEst / 1024).toFixed(1) + ' GB + 温层 ' + (warmEst / 1024).toFixed(1) + ' GB = ' + ((hotEst + warmEst) / 1024).toFixed(1) + ' GB（本机总内存 ' + (ramMaxMB / 1024).toFixed(0) + ' GB，建议为系统保留 6–8 GB）。')
                        })())),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '外部插队策略'),
                        h('div', { className: 'hc-form-hint' }, '工作流批处理期间遇到外部独立调用时的让出方式。')),
                      h('select', { className: 'hc-select', value: sched.preemptPolicy || 'yield', disabled: busy, onChange: (e) => setSched('preemptPolicy', e.target.value) },
                        h('option', { value: 'yield' }, '安全点插队（推荐）'),
                        h('option', { value: 'queue' }, '严格排队'),
                        h('option', { value: 'preempt' }, '立即抢占')))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('按需加载与回收', '显存紧张时按 LRU 自动卸载空闲模型，并在模型加载前自动规划分层。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '按需加载与显存压力回收'), h('div', { className: 'hc-form-hint' }, '显存不足时按 LRU 自动卸载最久未用模型')),
                      h(Switch, { id: 'dnp-ll-enabled', checked: ll.enabled !== false, disabled: busy, onChange: (v) => setLl('enabled', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '显存余量阈值（MB）'), h('div', { className: 'hc-form-hint' }, 'GPU 剩余显存低于该值时回收空闲槽位；0 = 关闭')),
                      h('input', { type: 'number', min: 0, max: 32768, step: 256, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.minFreeVramMB ?? '1024', disabled: busy, onChange: (e) => setLl('minFreeVramMB', e.target.value) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '按加载耗时自适应空闲时长'), h('div', { className: 'hc-form-hint' }, '加载越慢的模型保留越久（上限 900 秒）')),
                      h(Switch, { id: 'dnp-ll-adaptive', checked: ll.adaptiveIdle !== false, disabled: busy, onChange: (v) => setLl('adaptiveIdle', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'MoE 专家自动分层'), h('div', { className: 'hc-form-hint' }, 'llama.cpp 显存不足时自动把部分专家放 CPU')),
                      h(Switch, { id: 'dnp-ll-moe', checked: ll.moeAuto !== false, disabled: busy, onChange: (v) => setLl('moeAuto', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '显存告急允许回收常驻模型'), h('div', { className: 'hc-form-hint' }, '低于阈值一半时连常驻槽位也参与 LRU 回收')),
                      h(Switch, { id: 'dnp-ll-preempt', checked: !!ll.preemptKeepLoaded, disabled: busy, onChange: (v) => setLl('preemptKeepLoaded', v) }))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('Strata 显存控制', '仅对 Strata 后端生效的空闲卸载与加载门槛。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 空闲卸载（秒）'), h('div', { className: 'hc-form-hint' }, '闲置后只卸权重、服务保活；0 = 关闭')),
                      h('input', { type: 'number', min: 0, max: 86400, step: 30, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.strataIdleUnloadSec ?? '300', disabled: busy, onChange: (e) => setLl('strataIdleUnloadSec', e.target.value) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 加载显存门槛（MB）'), h('div', { className: 'hc-form-hint' }, '剩余显存不足时拒绝加载以免挤爆其它模型；0 = 不检查')),
                      h('input', { type: 'number', min: 0, max: 32768, step: 256, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.strataMinFreeVramMB ?? '1024', disabled: busy, onChange: (e) => setLl('strataMinFreeVramMB', e.target.value) }))))
              })() : null,

              settingsPane === 'media' ? (() => {
                const med = settings.media || { ffmpegExe: '', projectsDir: '', image: { backend: 'auto', deviceId: '', exePath: '', model: '', endpoint: '' }, video: { backend: 'auto', deviceId: '', endpoint: '', model: '' } }
                const wfCfg = settings.workflow || { scriptSlot: '', qaSlot: '', burnSubtitles: false, bgmPath: '' }
                const setImg = (k, v) => editSetting('media', { ...med, image: { ...(med.image || {}), [k]: v } })
                const setVid = (k, v) => editSetting('media', { ...med, video: { ...(med.video || {}), [k]: v } })
                const setWf = (k, v) => editSetting('workflow', { ...wfCfg, [k]: v })
                const physGpusMedia = physGpusAll
                const imgBackend = (med.image && med.image.backend) || 'auto'
                const vidBackend = (med.video && med.video.backend) || 'auto'
                const mergedSlots = mergeSlots(ctx.slots, ctx.c && ctx.c.slots)
                const llmSlots = mergedSlots.filter((x) => x && x.embed !== true && x.enabled !== false)
                const visionSlots = llmSlots.filter((x) => x.role === 'vision' || !!x.mmproj)
                const scannedImgModels = (ctx.s && ctx.s.media && ctx.s.media.image && Array.isArray(ctx.s.media.image.models))
                  ? ctx.s.media.image.models
                  : []
                const scannedVidModels = (ctx.s && ctx.s.media && ctx.s.media.video && Array.isArray(ctx.s.media.video.models))
                  ? ctx.s.media.video.models
                  : []
                const sdRt = (ctx.s && ctx.s.sd) || { available: false }
                const ttsDraft = settings.tts || {}
                const ttsInfo = ctx.tts || {}
                const setTts = (k, v) => editSetting('tts', { ...ttsDraft, [k]: v })

                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-tts-settings' },
                    sectionHead('语音合成与原声克隆（ONNX TTS · /v1/audio/speech）', '紧凑 ONNX/DirectML 运行时，零 Python 依赖；支持单/双卡分流。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '启用内置语音克隆引擎'),
                        h('div', { className: 'hc-form-hint' }, '供 Edge 扩展或 DSH 调用跨语种原声中配。')),
                      h(Switch, {
                        id: 'dnp-tts-enabled',
                        checked: !!ttsDraft.enabled,
                        disabled: busy,
                        onChange: (v) => setTts('enabled', v),
                      })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '执行后端'),
                        h('div', { className: 'hc-form-hint' }, 'DirectML 原生通吃 AMD 与 NVIDIA；纯 CPU 零显存占用。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-tts-provider',
                        value: ttsDraft.provider || 'auto', disabled: busy,
                        onChange: (e) => setTts('provider', e.target.value),
                      },
                      h('option', { value: 'auto' }, '自动（推荐 DirectML）'),
                      h('option', { value: 'dml' }, 'DirectML（通用 GPU）'),
                      h('option', { value: 'cuda' }, 'CUDA（仅 NVIDIA）'),
                      h('option', { value: 'cpu' }, '纯 CPU'))),
                    (() => {
                      const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                      const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                      const isCpu = prefVal === 'cpu'
                      const singleGpu = !isDual && !isCpu
                        ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                        : null
                      const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                      const curVal = ttsDraft.deviceId || ''
                      return h('div', { className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, isDual ? '运行设备（双卡分流）' : '运行设备'),
                          h('div', { className: 'hc-form-hint' },
                            ttsInfo.resolvedDevice
                              ? ('当前生效：' + ttsInfo.resolvedDevice.label + '（' + ttsInfo.resolvedDevice.reason + '）')
                              : (isDual ? '双卡自动优先副卡，单卡遵循省显存策略自动避让。' : (isCpu ? '当前为纯 CPU 模式，零显存占用。' : '当前为单卡模式，仅列出首选主显卡与 CPU。')))),
                        h('select', {
                          className: 'hc-select', 'data-testid': 'dnp-tts-device',
                          value: curVal, disabled: busy,
                          onChange: (e) => setTts('deviceId', e.target.value),
                        },
                        h('option', { value: '' }, isDual ? '自动（双卡优先副卡，单卡避让主模型）' : '自动'),
                        h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                        list.map((g, idx) => {
                          const gi = g.index ?? idx
                          return h('option', { key: 'tts-gpu-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                        }),
                        !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                          ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                          : null))
                    })(),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '空闲自动卸载（秒）'),
                        h('div', { className: 'hc-form-hint' }, '无合成请求后自动退出释放显存；0 = 常驻。')),
                      h('input', {
                        type: 'number', min: 0, max: 86400, step: 30,
                        className: 'hc-input is-mono', style: { maxWidth: 140 },
                        value: ttsDraft.idleSec ?? '300', disabled: busy,
                        onChange: (e) => setTts('idleSec', e.target.value),
                      }))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('生图引擎', '本地后端扫描 Mods 目录；仅选择外部端点时展开 API 配置。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '生图后端'),
                        h('div', { className: 'hc-form-hint' }, '选择生图使用的引擎来源。')),
                      h('select', { className: 'hc-select', value: imgBackend, disabled: busy, onChange: (e) => setImg('backend', e.target.value) },
                        h('option', { value: 'auto' }, '自动选择'),
                        h('option', { value: 'sd-cpp' }, '本地 stable-diffusion.cpp'),
                        h('option', { value: 'openai-compat' }, '外部 OpenAI 兼容端点'),
                        h('option', { value: 'svg-card' }, '内置图文卡片'))),
                    (imgBackend === 'sd-cpp' || imgBackend === 'auto')
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '生图运行设备'),
                            h('div', { className: 'hc-form-hint' }, '选择实际运行物理卡，可与主模型 / TTS 分卡并行。')),
                          h('select', { className: 'hc-select', value: (med.image && med.image.deviceId) || '', disabled: busy, onChange: (e) => setImg('deviceId', e.target.value) },
                            (() => {
                              const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                              const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                              const isCpu = prefVal === 'cpu'
                              const singleGpu = !isDual && !isCpu
                                ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                                : null
                              const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                              const curVal = (med.image && med.image.deviceId) || ''
                              return h(React.Fragment, null,
                                h('option', { value: '' }, '自动'),
                                list.map((g, idx) => {
                                  const gi = g.index ?? idx
                                  return h('option', { key: 'ig-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                                }),
                                h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                                !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                                  ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                                  : null)
                            })())),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '本地生图模型（扫描 Mods）'),
                            h('div', { className: 'hc-form-hint' }, scannedImgModels.length ? ('已在 Mods 目录发现 ' + scannedImgModels.length + ' 个生图模型。') : '未在 Mods 目录发现 .safetensors / .ckpt / 扩散 GGUF 模型。')),
                          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                            h('select', { className: 'hc-select', value: (med.image && med.image.model) || '', disabled: busy || !scannedImgModels.length, onChange: (e) => setImg('model', e.target.value) },
                              h('option', { value: '' }, scannedImgModels.length ? '自动（第一个模型）' : 'Mods 中暂无生图模型'),
                              scannedImgModels.map((m) => h('option', { key: m.path, value: m.path }, m.relPath || m.name || m.id))),
                            h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开 Mods 目录') }))))
                      : null,
                    imgBackend === 'sd-cpp'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '托管运行时状态'),
                            h('div', { className: 'hc-form-hint' },
                              sdRt.available
                                ? ('已就绪：' + (sdRt.variant || 'manual') + (sdRt.version ? (' · ' + sdRt.version) : '') + '（可留空下方路径直接自动使用）')
                                : '尚未安装 stable-diffusion.cpp，可前往「模型 → 推理引擎与更新」一键安装。')),
                          h(Btn, {
                            label: sdRt.available ? '管理引擎' : '前往安装',
                            kind: sdRt.available ? 'secondary' : 'primary', small: true, icon: 'cpu',
                            onClick: () => { ctx.goto('models'); if (ctx.setModelPane) ctx.setModelPane('runtimes') },
                          })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '覆盖 sd-cli.exe 路径（可选）'),
                            h('div', { className: 'hc-form-hint' }, '留空自动使用托管安装的 stable-diffusion.cpp。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.exePath) || '', placeholder: '留空自动探测托管引擎', disabled: busy, onChange: (e) => setImg('exePath', e.target.value) })))
                      : null,
                    imgBackend === 'openai-compat'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图端点'),
                            h('div', { className: 'hc-form-hint' }, '例如 http://127.0.0.1:7860 或云端 OpenAI 兼容 API。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.endpoint) || '', placeholder: 'http://...', disabled: busy, onChange: (e) => setImg('endpoint', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图模型名'),
                            h('div', { className: 'hc-form-hint' }, '远程服务要求的 model 字段。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.model) || '', placeholder: '例如 flux-schnell / gpt-image-1', disabled: busy, onChange: (e) => setImg('model', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图 API Key'),
                            h('div', { className: 'hc-form-hint' }, (med.image && med.image.hasApiKey) ? '已保存（留空保留原值）。' : '可选，远程服务需要鉴权时填写。')),
                          h('input', { type: 'password', className: 'hc-input is-mono', value: (med.image && med.image.apiKey) || '', placeholder: (med.image && med.image.hasApiKey) ? '•••• 已保存' : '可留空', disabled: busy, onChange: (e) => setImg('apiKey', e.target.value) })))
                      : null),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('生视频引擎', '支持本地 stable-diffusion.cpp（Wan/LTX）、内置 ffmpeg Ken Burns（纯 CPU 0 显存）或外部端点。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '生视频后端'),
                        h('div', { className: 'hc-form-hint' }, '选择生视频使用的引擎来源。')),
                      h('select', { className: 'hc-select', value: vidBackend, disabled: busy, onChange: (e) => setVid('backend', e.target.value) },
                        h('option', { value: 'auto' }, '自动选择'),
                        h('option', { value: 'sd-cpp' }, '本地 stable-diffusion.cpp'),
                        h('option', { value: 'ffmpeg-kenburns' }, '内置 ffmpeg Ken Burns'),
                        h('option', { value: 'openai-compat' }, '外部生视频端点'))),
                    (vidBackend === 'sd-cpp' || vidBackend === 'auto')
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '生视频运行设备'),
                            h('div', { className: 'hc-form-hint' }, '选择实际运行物理卡，可与主模型 / TTS 分卡调度。')),
                          h('select', { className: 'hc-select', value: (med.video && med.video.deviceId) || '', disabled: busy, onChange: (e) => setVid('deviceId', e.target.value) },
                            (() => {
                              const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                              const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                              const isCpu = prefVal === 'cpu'
                              const singleGpu = !isDual && !isCpu
                                ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                                : null
                              const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                              const curVal = (med.video && med.video.deviceId) || ''
                              return h(React.Fragment, null,
                                h('option', { value: '' }, '自动'),
                                list.map((g, idx) => {
                                  const gi = g.index ?? idx
                                  return h('option', { key: 'vg-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                                }),
                                h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                                !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                                  ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                                  : null)
                            })())),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '本地生视频模型（扫描 Mods）'),
                            h('div', { className: 'hc-form-hint' }, scannedVidModels.length ? ('已在 Mods 目录发现 ' + scannedVidModels.length + ' 个生视频模型。') : '未在 Mods/Video 或 Mods 目录发现 Wan/LTX 等视频扩散模型。')),
                          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                            h('select', { className: 'hc-select', value: (med.video && med.video.model) || '', disabled: busy || !scannedVidModels.length, onChange: (e) => setVid('model', e.target.value) },
                              h('option', { value: '' }, scannedVidModels.length ? '自动（第一个视频模型）' : 'Mods 中暂无生视频模型'),
                              scannedVidModels.map((m) => h('option', { key: m.path, value: m.path }, m.relPath || m.name || m.id))),
                            h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开 Mods 目录') }))))
                      : null,
                    vidBackend === 'sd-cpp'
                      ? h('div', { className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, '托管运行时状态'),
                          h('div', { className: 'hc-form-hint' },
                            sdRt.available
                              ? ('已就绪：' + (sdRt.variant || 'manual') + (sdRt.version ? (' · ' + sdRt.version) : '') + '（自动复用同一 stable-diffusion.cpp 引擎）')
                              : '尚未安装 stable-diffusion.cpp，可前往「模型 → 推理引擎与更新」一键安装。')),
                        h(Btn, {
                          label: sdRt.available ? '管理引擎' : '前往安装',
                          kind: sdRt.available ? 'secondary' : 'primary', small: true, icon: 'cpu',
                          onClick: () => { ctx.goto('models'); if (ctx.setModelPane) ctx.setModelPane('runtimes') },
                        }))
                      : null,
                    vidBackend === 'openai-compat'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频端点'),
                            h('div', { className: 'hc-form-hint' }, '例如局域网另一台机器或云端视频服务。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.video && med.video.endpoint) || '', placeholder: 'http://...', disabled: busy, onChange: (e) => setVid('endpoint', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频模型名'),
                            h('div', { className: 'hc-form-hint' }, '外部生视频端点使用的模型名。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.video && med.video.model) || '', placeholder: '例如 wan2.1 / ltx-video', disabled: busy, onChange: (e) => setVid('model', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频 API Key'),
                            h('div', { className: 'hc-form-hint' }, (med.video && med.video.hasApiKey) ? '已保存（留空保留原值）。' : '可选，远程服务需要鉴权时填写。')),
                          h('input', { type: 'password', className: 'hc-input is-mono', value: (med.video && med.video.apiKey) || '', placeholder: (med.video && med.video.hasApiKey) ? '•••• 已保存' : '可留空', disabled: busy, onChange: (e) => setVid('apiKey', e.target.value) })))
                      : null),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('视频工作流默认项', '自动脚本撰写、视觉质检、字幕烧录与背景音乐默认值。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认文稿模型'),
                        h('div', { className: 'hc-form-hint' }, '支持跨框架调用（如主 chat 用 Strata、辅助用 CUDA）。')),
                      h('select', { className: 'hc-select', value: wfCfg.scriptSlot || '', disabled: busy, onChange: (e) => setWf('scriptSlot', e.target.value) },
                        h('option', { value: '' }, '自动（主 chat）'),
                        llmSlots.map((sl) => h('option', { key: 'wf-s-' + sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' · ' + (sl.backend || ''))))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认视觉质检模型'),
                        h('div', { className: 'hc-form-hint' }, '开启 VLM 质检时调用此槽位审查出图质量。')),
                      h('select', { className: 'hc-select', value: wfCfg.qaSlot || '', disabled: busy, onChange: (e) => setWf('qaSlot', e.target.value) },
                        h('option', { value: '' }, visionSlots.length ? '自动（首个视觉模型）' : '无可用视觉模型'),
                        visionSlots.map((sl) => h('option', { key: 'wf-q-' + sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' · ' + (sl.backend || ''))))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认硬烧字幕'),
                        h('div', { className: 'hc-form-hint' }, '将字幕直接烧录进 MP4 画面；关闭则封为软字幕轨。')),
                      h(Switch, { checked: !!wfCfg.burnSubtitles, disabled: busy, onChange: (v) => setWf('burnSubtitles', !!v), label: '默认硬烧字幕' })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认背景音乐（BGM）路径'),
                        h('div', { className: 'hc-form-hint' }, '本机音频文件绝对路径（如 mp3/wav），合成时自动循环混音。')),
                      h('input', { type: 'text', className: 'hc-input is-mono', value: wfCfg.bgmPath || '', placeholder: '留空不添加 BGM', disabled: busy, onChange: (e) => setWf('bgmPath', e.target.value) }))))
              })() : null,

              settingsPane === 'download' ? (() => {
                const dl = settings.download || {}
                const setDl = (k, v) => editSetting('download', { ...dl, [k]: v })
                const speedPresets = [
                  { label: '不限速', val: '0' },
                  { label: '2 MB/s', val: '2' },
                  { label: '5 MB/s', val: '5' },
                  { label: '10 MB/s', val: '10' },
                  { label: '20 MB/s', val: '20' },
                  { label: '50 MB/s', val: '50' },
                ]
                const curSpeedStr = String(dl.maxSpeedMBps == null ? '0' : dl.maxSpeedMBps)
                return h('div', { className: 'hc-form-rows' },
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '下载限速（MB/s）'),
                      h('div', { className: 'hc-form-hint' }, '0 表示不限速；多线程下载共享此总带宽上限，避免占满局域网带宽')),
                    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' } },
                      h('input', {
                        id: 'dnp-dl-speed', 'data-testid': 'dnp-dl-speed',
                        type: 'number', min: 0, max: 10000, step: 0.5,
                        className: 'hc-input is-mono',
                        value: curSpeedStr, disabled: busy,
                        onChange: (e) => setDl('maxSpeedMBps', e.target.value),
                      }),
                      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, justifyContent: 'flex-end' } },
                        speedPresets.map((p) => h('button', {
                          key: p.val, type: 'button',
                          className: 'hc-seg-btn' + (curSpeedStr === p.val ? ' is-active' : ''),
                          disabled: busy,
                          onClick: () => setDl('maxSpeedMBps', p.val),
                        }, p.label))))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '并发下载线程数'),
                      h('div', { className: 'hc-form-hint' }, '0 = 自动（CPU 核心数 50%，上限 6）；网络不稳定或容易被限流时建议调低至 1–4')),
                    h('select', {
                      id: 'dnp-dl-threads', 'data-testid': 'dnp-dl-threads',
                      className: 'hc-select',
                      value: String(dl.threads == null ? '0' : dl.threads), disabled: busy,
                      onChange: (e) => setDl('threads', e.target.value),
                    },
                    h('option', { value: '0' }, '自动（推荐，上限 6 线程）'),
                    h('option', { value: '1' }, '1 线程（单连接，最稳）'),
                    h('option', { value: '2' }, '2 线程'),
                    h('option', { value: '4' }, '4 线程'),
                    h('option', { value: '6' }, '6 线程'),
                    h('option', { value: '8' }, '8 线程'),
                    h('option', { value: '12' }, '12 线程'),
                    h('option', { value: '16' }, '16 线程'))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '模型下载镜像源'),
                      h('div', { className: 'hc-form-hint' }, '国内默认使用 hf-mirror；遇到单源限速或抽风时可切换魔搭 ModelScope')),
                    h('select', {
                      id: 'dnp-dl-mirror', 'data-testid': 'dnp-dl-mirror',
                      className: 'hc-select',
                      value: dl.mirror || 'hf-mirror', disabled: busy,
                      onChange: (e) => setDl('mirror', e.target.value),
                    },
                    h('option', { value: 'hf-mirror' }, 'hf-mirror（HuggingFace 镜像）'),
                    h('option', { value: 'modelscope' }, 'ModelScope（阿里魔搭）'))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '失败自动重试次数'),
                      h('div', { className: 'hc-form-hint' }, '分片断流或仓库清单遇到 5xx/超时时的自动退避重试次数（0–10）')),
                    h('input', {
                      id: 'dnp-dl-retries', 'data-testid': 'dnp-dl-retries',
                      type: 'number', min: 0, max: 10, step: 1,
                      className: 'hc-input is-mono',
                      value: String(dl.retries == null ? '3' : dl.retries), disabled: busy,
                      onChange: (e) => setDl('retries', e.target.value),
                    })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '意外中断保留断点进度'),
                      h('div', { className: 'hc-form-hint' }, '开启后，断网或镜像 5xx 会保留 .part 临时文件供一键续传；校验失败仍会自动清理')),
                    h(Switch, {
                      id: 'dnp-dl-keep-partial',
                      checked: dl.keepPartialOnError !== false,
                      disabled: busy,
                      onChange: (v) => setDl('keepPartialOnError', v),
                    })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '框架更新镜像前缀（可留空）'),
                      h('div', { className: 'hc-form-hint' }, '用于 llama.cpp / FLM / Strata / Hub 运行时更新：留空走默认国内镜像，填 off 直连 GitHub')),
                    h('input', {
                      id: 'dnp-dl-update-mirror', className: 'hc-input is-mono',
                      placeholder: '默认国内镜像',
                      value: settings.updateMirror || '', disabled: busy,
                      onChange: (e) => editSetting('updateMirror', e.target.value),
                    })))
              })() : null,

              settingsPane === 'runtime' ? (() => {
                const med = settings.media || {}
                return h('div', { className: 'hc-form-rows' },
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, '数据目录'), h('div', { className: 'hc-form-hint' }, '模型库与运行时根目录')),
                    h('input', { className: 'hc-input is-mono', value: settings.dataRoot || '', disabled: busy, onChange: (e) => editSetting('dataRoot', e.target.value) })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 可执行文件'), h('div', { className: 'hc-form-hint' }, '留空自动探测')),
                    h('input', { className: 'hc-input is-mono', value: settings.strataExe || '', disabled: busy, onChange: (e) => editSetting('strataExe', e.target.value) })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, 'ffmpeg 路径'), h('div', { className: 'hc-form-hint' }, '留空自动探测系统 PATH 或 WinGet 安装位置')),
                    h('input', { type: 'text', className: 'hc-input is-mono', value: med.ffmpegExe || '', placeholder: '自动探测', disabled: busy, onChange: (e) => editSetting('media', { ...med, ffmpegExe: e.target.value }) })))
              })() : null))),

        // 悬浮未保存更改 Dock
        settingsDirty
          ? h('div', { className: 'hc-save-dock', role: 'status' },
            h('span', { className: 'hc-save-dock-label' }, h(StatusDot, { tone: 'warn', live: true }), '有未保存的修改'),
            h(Btn, { label: '还原', kind: 'ghost', small: true, disabled: busy, onClick: resetSettings }),
            h(Btn, { label: '保存并生效', kind: 'primary', small: true, icon: 'check', disabled: busy || conflict, onClick: saveSettings }))
          : null)
    }

    function renderDiagView(ctx) {
      const { health, busy, conflict, post, absorb, loadDetails, diagnostics, logs, confirming, setConfirming, refresh, refreshMultiSlots, goto } = ctx
      return h('div', { className: 'hc-view', 'data-screen': 'diag' },
        h('div', { className: 'hc-diag-stats' },
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val', style: { color: 'var(--hc-ok)' } }, String(health.ok || 0)),
            h('span', { className: 'hc-stat-label' }, '正常项')),
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val', style: { color: health.bad.length ? 'var(--hc-warn)' : 'var(--hc-ink-3)' } }, String(health.bad.length)),
            h('span', { className: 'hc-stat-label' }, '需注意项')),
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val' }, String(health.total || 0)),
            h('span', { className: 'hc-stat-label' }, '总检查项'))),

        h('section', { className: 'hc-card', 'data-testid': 'dnp-health-card' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'shield', size: 15 }), '健康自检'),
            h('div', { className: 'hc-card-side' },
              h(Btn, {
                label: '重新探测', kind: 'secondary', small: true, icon: 'refresh',
                'data-testid': 'dnp-health-refresh', disabled: busy || conflict,
                onClick: () => post('health/refresh', {}, '重新探测', (data) => {
                  if (data && Array.isArray(data.items)) absorb({ health: { items: data.items, generatedAt: data.generatedAt, ok: data.ok } }, true)
                }),
              }))),
          h('div', { className: 'hc-card-body' },
            health.bad.length
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                health.bad.map((it) => h(Banner, {
                  key: it.id, tone: healthTone(it.state), title: it.label || it.id,
                  actions: h(Btn, { label: '查看', kind: 'ghost', small: true, onClick: () => goto(it.go || 'settings') }),
                }, it.detail || '')))
              : h(Banner, { tone: 'ok', title: '全部自检通过' }, '所有环境检查项当前均处于正常状态。'),
            h('details', { className: 'hc-fold' },
              h('summary', null, '展开全部 ' + health.total + ' 项检查明细', h(Icon, { name: 'chevronDown', size: 14 })),
              h('div', { className: 'hc-fold-body' },
                health.items.map((it) => h('div', { key: it.id, className: 'dnp-modal-line' },
                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } }, h(StatusDot, { tone: healthTone(it.state) }), it.label || it.id),
                  h(Pill, { tone: healthTone(it.state) }, it.state || 'ok'))))))),

        h('section', { className: 'hc-card' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'terminal', size: 15 }), '诊断信息与运行日志'),
            h('div', { className: 'hc-card-side' },
              h(Btn, { label: '读取诊断与日志', kind: 'secondary', small: true, 'data-testid': 'dnp-diag-btn', disabled: busy, onClick: loadDetails }),
              (diagnostics || logs)
                ? h(Btn, { label: '复制报告', kind: 'ghost', small: true, icon: 'copy', 'data-testid': 'dnp-diag-copy', disabled: busy, onClick: ctx.copyDiagReport })
                : null,
              h(Btn, { label: '打开日志目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('logs/open', {}, '打开日志') }),
              confirming === 'evict'
                ? h(React.Fragment, null,
                  h(Btn, { label: '确认回收全部', kind: 'danger', small: true, 'data-testid': 'dnp-evict-confirm', disabled: busy, onClick: () => { setConfirming(''); post('slot/evict', {}, '强制回收槽位', () => { refresh(); refreshMultiSlots() }) } }),
                  h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                : h(Btn, { label: '强制回收', kind: 'danger', small: true, 'data-testid': 'dnp-evict-btn', disabled: busy || conflict, onClick: () => setConfirming('evict') }))),
          h('div', { className: 'hc-card-body' },
            diagnostics ? h('pre', { className: 'hc-pre', 'data-testid': 'dnp-diag-pre' }, JSON.stringify(diagnostics, null, 2)) : null,
            diagnostics && diagnostics.bootLog && Array.isArray(diagnostics.bootLog.lines) && diagnostics.bootLog.lines.length
              ? h('details', { className: 'hc-fold', 'data-testid': 'dnp-diag-boot-log', style: { marginTop: 10 } },
                h('summary', null, '开机自启后台日志摘要（最后 ' + diagnostics.bootLog.lines.length + ' 行）', h(Icon, { name: 'chevronDown', size: 14 })),
                h('div', { className: 'hc-fold-body' },
                  h('pre', { className: 'hc-pre' }, diagnostics.bootLog.lines.join('\n'))))
              : null,
            logs
              ? (() => {
                const rawLines = Array.isArray(logs.lines)
                  ? logs.lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l))
                  : null
                if (!rawLines) return h('pre', { className: 'hc-pre', 'data-testid': 'dnp-logs-pre' }, JSON.stringify(logs, null, 2))
                const lq = String(ctx.logQuery || '').trim().toLowerCase()
                const onlyWE = !!ctx.logOnlyWarnErr
                const weRe = /\[(?:error|warn)\]|error|fail|exception|timeout|500|503|507/i
                const filtered = rawLines.filter((line) => {
                  if (onlyWE && !weRe.test(line)) return false
                  if (lq && !line.toLowerCase().includes(lq)) return false
                  return true
                })
                return h(React.Fragment, null,
                  h('div', { 'data-testid': 'dnp-logs-filter', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '10px 0 8px' } },
                    h('input', {
                      type: 'text', className: 'hc-input', style: { maxWidth: 280 },
                      value: ctx.logQuery || '',
                      placeholder: '按关键字过滤日志（如 error、strata、cuda）…',
                      onChange: (e) => ctx.setLogQuery(e.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'hc-quick-chip' + (onlyWE ? ' is-active' : ''),
                      'aria-pressed': onlyWE,
                      onClick: () => ctx.setLogOnlyWarnErr((v) => !v),
                    }, '仅错误/警告'),
                    h('span', { className: 'hc-form-hint', style: { margin: 0 } }, filtered.length + ' / ' + rawLines.length + ' 行')),
                  h('pre', { className: 'hc-pre', 'data-testid': 'dnp-logs-pre' }, filtered.join('\n') || '（无匹配日志行）'))
              })()
              : (!diagnostics ? h('div', { className: 'hc-empty' }, '点击右上「读取诊断与日志」查看运行快照与最近日志。') : null))))
    }

    /* -------------------------------------------------- Studio & Scheduler --- */
    function fmtMb(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return '0 MB'
      return n >= 1024 ? (n / 1024).toFixed(1) + ' GB' : Math.round(n) + ' MB'
    }

    function stageTone(st) {
      if (st === 'done') return 'ok'
      if (st === 'running') return 'info'
      if (st === 'failed') return 'err'
      return 'idle'
    }

    function stageLabelText(st) {
      if (st === 'done') return '已完成'
      if (st === 'running') return '执行中'
      if (st === 'failed') return '失败'
      if (st === 'cancelled') return '已取消'
      if (st === 'skipped') return '已跳过'
      return '待执行'
    }

    function wfStatusTone(st) {
      if (st === 'done') return 'ok'
      if (st === 'running') return 'info'
      if (st === 'awaiting-review') return 'warn'
      if (st === 'failed') return 'err'
      if (st === 'cancelled' || st === 'paused') return 'warn'
      return 'idle'
    }

    function wfStatusText(st) {
      if (st === 'done') return '已完成'
      if (st === 'running') return '生成中'
      if (st === 'awaiting-review') return '待审分镜'
      if (st === 'failed') return '失败'
      if (st === 'cancelled') return '已取消'
      if (st === 'paused') return '已暂停'
      return st || '待命'
    }

    function assetUrlOf(wf, absPath) {
      if (!wf || !wf.id || !wf.dir || !absPath) return ''
      const base = String(wf.dir).replace(/\\/g, '/').replace(/\/+$/, '')
      const full = String(absPath).replace(/\\/g, '/')
      if (!full.toLowerCase().startsWith(base.toLowerCase() + '/')) return ''
      const rel = full.slice(base.length + 1)
      const ver = wf.updatedAt ? ('&v=' + encodeURIComponent(String(wf.updatedAt))) : ''
      return ROUTE + '/workflow/asset?id=' + encodeURIComponent(wf.id) + '&file=' + encodeURIComponent(rel) + ver
    }

    function renderSchedulerStrip(ctx) {
      const sched = (ctx.s && ctx.s.scheduler) || null
      const budgets = (sched && sched.budgets) || { vramBudgetMB: 0, ramBudgetMB: 0, totalRamMB: 0, freeRamMB: 0 }
      const rawGpus = (sched && Array.isArray(sched.gpus) && sched.gpus.length) ? sched.gpus : []
      const rawComputeBase = String((ctx.c && ctx.c.computeBase) || '').trim().toLowerCase()
      const curBe = String(ctx.currentBackend || (ctx.c && ctx.c.backendPref) || '').trim().toLowerCase()
      const inferredBase = curBe.endsWith('-cuda') ? 'cuda'
        : ((curBe.endsWith('-rocm') || curBe.endsWith('-hip')) ? 'rocm'
          : (curBe.endsWith('-vulkan') ? 'vulkan'
            : (curBe.endsWith('-sycl') ? 'sycl'
              : (curBe === 'flm' ? 'npu' : ''))))
      const effectiveBase = /^(vulkan|cuda|rocm)$/.test(rawComputeBase) ? rawComputeBase : inferredBase
      const prefGpuRaw = String((ctx.c && ctx.c.preferredGpu) || '').trim().toLowerCase()
      const physGpus = extractPhysGpus(ctx.health, ctx.backends)
      const q = (sched && Array.isArray(sched.queue)) ? sched.queue : []
      const engines = (sched && Array.isArray(sched.engines)) ? sched.engines : []
      const pool = (sched && sched.pool) || null
      const caps = (sched && sched.capabilities) || null
      const drivers = (sched && Array.isArray(sched.drivers)) ? sched.drivers : []
      const stats = (sched && sched.stats) || {}
      const hasGpuLoaded = engines.some((e) => e && e.loaded && e.device === 'gpu')

      let gpus = rawGpus
      if (/^(vulkan|cuda|rocm)$/.test(effectiveBase)) {
        gpus = gpus.filter((g) => {
          if (!g) return false
          const matched = physGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return evaluateGpuCompatibility(matched || g, effectiveBase, ctx.backends, physGpus).compatible === true
        })
      } else if (effectiveBase === 'sycl') {
        gpus = gpus.filter((g) => {
          if (!g) return false
          const matched = physGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return String((matched || g).vendor || '').toLowerCase() === 'intel'
        })
      } else if (effectiveBase === 'npu' && !hasGpuLoaded) {
        gpus = []
      }
      if (prefGpuRaw === 'cpu') {
        gpus = []
      } else if (/^\d+(?:,\d+)*$/.test(prefGpuRaw)) {
        const allowIdx = new Set(prefGpuRaw.split(',').map((x) => x.trim()).filter(Boolean))
        gpus = gpus.filter((g) => g && (g.index == null || allowIdx.has(String(g.index))))
      }

      const ramUsed = Math.max(0, (Number(budgets.totalRamMB) || 0) - (Number(budgets.freeRamMB) || 0))
      const warmUsed = pool ? (Number(pool.warmUsedMB) || 0) : ramUsed
      const warmBudget = pool ? (Number(pool.warmBudgetMB) || Number(budgets.ramBudgetMB) || 0) : (Number(budgets.totalRamMB) || 0)
      const warmPct = warmBudget > 0 ? Math.min(100, Math.round((warmUsed / warmBudget) * 100)) : 0
      const baseFiltered = /^(vulkan|cuda|rocm|sycl|npu)$/.test(effectiveBase) || !!prefGpuRaw
      const displayTotalPoolMB = baseFiltered
        ? (gpus.reduce((sum, g) => sum + (Number(g.vramBudgetMB) || Number(g.vramTotalMB) || 0), 0) + warmBudget)
        : (pool ? Number(pool.totalPoolMB) || 0 : 0)
      const displayUsedPoolMB = baseFiltered
        ? (gpus.reduce((sum, g) => sum + (g.realVramUsedMB != null ? Number(g.realVramUsedMB) : (Number(g.usedVramMB) || 0)), 0) + warmUsed)
        : (pool ? Number(pool.usedPoolMB) || 0 : 0)
      const loadedAny = engines.some((e) => e.loaded && e.device === 'gpu')
      const openBreakers = drivers.filter((d) => d && d.breaker && d.breaker.state === 'open')
      const modLabels = { chat: '对话', vision: '视觉', translate: '翻译', embed: '向量', tts: '语音合成', asr: '语音识别', image: '生图', video: '视频' }
      const modKeys = caps ? Object.keys(modLabels).filter((k) => caps[k]) : []
      const showNpuPill = hasNpu(ctx.s) && !!(pool && pool.npuActive)
      const envBadgeText = /^(vulkan|cuda|rocm|sycl)$/.test(effectiveBase)
        ? (effectiveBase.toUpperCase() + ' 基底')
        : (effectiveBase === 'npu' ? 'NPU 环境' : (prefGpuRaw === 'cpu' ? 'CPU 温层' : ''))

      return h('section', { className: 'hc-card hc-sched-card', 'data-testid': 'dnp-scheduler-strip' },
        h('div', { className: 'hc-card-head' },
          h('div', { className: 'hc-card-title' },
            h(Icon, { name: 'cpu', size: 15 }),
            '统一分层运行池',
            envBadgeText ? h(Pill, { tone: 'neutral' }, envBadgeText) : null),
          h('div', { className: 'hc-card-side' },
            displayTotalPoolMB > 0
              ? h(Pill, { tone: 'info' }, '总池 ' + fmtMb(displayTotalPoolMB) + '（已用 ' + fmtMb(displayUsedPoolMB) + '）')
              : null,
            showNpuPill ? h(Pill, { tone: 'ok', dot: true }, 'NPU 通道活跃') : null,
            openBreakers.length > 0
              ? h(React.Fragment, null,
                h(Pill, { tone: 'warn', dot: true }, openBreakers.length + ' 项驱动熔断'),
                h(Btn, {
                  label: '重置熔断', kind: 'secondary', small: true, icon: 'refresh',
                  disabled: ctx.busy,
                  onClick: () => ctx.post('scheduler/breaker/reset', {}, '重置驱动熔断器', () => ctx.refresh(true)),
                }))
              : h(Pill, { tone: loadedAny ? 'info' : 'ok', dot: true }, loadedAny ? '热层运行中' : '热层待命'),
            h(Btn, {
              label: '释放显存', kind: 'ghost', small: true, icon: 'zap',
              disabled: ctx.busy,
              onClick: () => ctx.post('scheduler/evict', {}, '释放空闲 GPU 资源', () => ctx.refresh(true)),
            }))),
        h('div', { className: 'hc-card-body' },
          h('div', { className: 'hc-gpu-grid' },
            gpus.map((g) => {
              const effBudget = Number(g.effectiveBudgetMB) > 0 ? Number(g.effectiveBudgetMB) : (Number(g.vramBudgetMB) || 0)
              const dispUsed = g.realVramUsedMB != null ? Number(g.realVramUsedMB) : (Number(g.usedVramMB) || 0)
              const dispDenom = g.realVramUsedMB != null && Number(g.vramTotalMB) > 0 ? Number(g.vramTotalMB) : effBudget
              const pct = dispDenom > 0 ? Math.min(100, Math.round((dispUsed / dispDenom) * 100)) : 0
              const activeL = g.activeLeases && g.activeLeases[0]
              const loadedNames = (g.loadedEngines || []).map((e) => e.label)
              const extNote = Number(g.externalVramMB) > 0 ? (' · 外部 ' + fmtMb(g.externalVramMB)) : ''
              const wmNote = g.watermark === 'critical' ? ' · 高水位' : (g.watermark === 'tight' ? ' · 偏紧' : '')
              const tierTag = activeL && activeL.placement && activeL.placement.tier === 'hybrid' ? '（混合溢出）' : ''
              return h('div', { key: g.id, className: 'hc-meter' },
                h('div', { className: 'hc-meter-top' },
                  h('span', { className: 'hc-meter-label' }, '热层 GPU' + g.index + ' · ' + (g.name || '显卡')),
                  h('span', { className: 'hc-meter-val' }, fmtMb(dispUsed) + ' / ' + fmtMb(dispDenom))),
                h('div', { className: 'hc-progress' },
                  h('span', { className: 'hc-progress-fill', style: { width: pct + '%' } })),
                h('div', { className: 'hc-meter-sub' },
                  (activeL ? ('占用：' + activeL.label + tierTag) : (loadedNames.length ? ('驻留：' + loadedNames.join(' · ')) : '空闲')) + extNote + wmNote))
            }),
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '温层 · 内存池 RAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(warmUsed) + ' / ' + fmtMb(warmBudget))),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill is-ram', style: { width: warmPct + '%' } })),
              h('div', { className: 'hc-meter-sub' },
                '系统剩余 ' + fmtMb(budgets.freeRamMB) +
                (budgets.ramWatermark === 'critical' ? ' · 高水位' : (budgets.ramWatermark === 'tight' ? ' · 偏紧' : '')) +
                ' · ' + (sched && sched.preemptPolicy === 'queue' ? '严格排队' : sched && sched.preemptPolicy === 'preempt' ? '立即抢占' : '安全点插队') +
                ' · 排队 ' + q.length +
                ((Number(stats.spills) || Number(stats.demotions)) ? (' · 溢出 ' + (stats.spills || 0) + ' / 降级 ' + (stats.demotions || 0)) : '')))),
          modKeys.length > 0
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--hc-line, rgba(255,255,255,.08))' } },
              modKeys.map((k) => {
                const c = caps[k]
                const tone = !c.healthy ? 'warn' : (c.busy ? 'info' : (c.loaded ? 'ok' : 'idle'))
                const suffix = !c.healthy ? ' · 熔断' : (c.busy ? ' · 忙' : (c.loaded ? ' · 驻留' : ''))
                const modDrivers = drivers.filter((d) => d && Array.isArray(d.modalities) && d.modalities.includes(k))
                const titleMsg = modDrivers.map((d) => {
                  const lf = d.breaker && d.breaker.lastFailure
                  return d.label + (d.breaker && d.breaker.state === 'open' ? ('（熔断' + (lf && lf.message ? '：' + lf.message : '') + '）') : (c.busy ? '（运行中）' : (c.loaded ? '（已驻留）' : '（待命）')))
                }).join('；')
                return h(Pill, { key: 'mod-' + k, tone, dot: c.loaded || !c.healthy, title: titleMsg || undefined }, modLabels[k] + suffix)
              }))
            : null))
    }

    function StudioShotCard(props) {
      const { sh, activeWf, ctx } = props
      const [editing, setEditing] = useState(false)
      const [form, setForm] = useState({
        title: sh.title || '',
        narration: sh.narration || '',
        visualPrompt: sh.visualPrompt || '',
        durationSec: String(sh.durationSec || 4),
        motion: sh.motion || 'zoom-in',
      })
      const thumbUrl = assetUrlOf(activeWf, sh.framePath)
      const audioUrl = assetUrlOf(activeWf, sh.audioPath)

      const startEdit = () => {
        setForm({
          title: sh.title || '',
          narration: sh.narration || '',
          visualPrompt: sh.visualPrompt || '',
          durationSec: String(sh.durationSec || 4),
          motion: sh.motion || 'zoom-in',
        })
        setEditing(true)
      }
      const saveEdit = () => {
        ctx.post('workflow/update-shot', {
          id: activeWf.id,
          shotIndex: sh.index,
          patch: {
            title: form.title,
            narration: form.narration,
            visualPrompt: form.visualPrompt,
            durationSec: Number(form.durationSec) || 4,
            motion: form.motion || 'zoom-in',
          },
        }, '保存分镜 ' + sh.index, () => {
          setEditing(false)
          ctx.refresh(true)
        })
      }

      return h('div', { className: 'hc-shot-card' },
        thumbUrl
          ? h('div', { className: 'hc-shot-thumb-wrap' },
            h('img', { className: 'hc-shot-thumb', src: thumbUrl, alt: sh.title || ('镜头 ' + sh.index), loading: 'lazy' }))
          : null,
        h('div', { className: 'hc-shot-top' },
          h('span', { className: 'hc-alias-chip' }, '镜头 ' + String(sh.index).padStart(2, '0')),
          h(Pill, { tone: sh.clipPath || sh.framePath ? 'ok' : 'idle' }, sh.clipPath ? '视频已出' : sh.framePath ? '画面已出' : '待生成')),
        editing
          ? h('div', { className: 'hc-shot-editor' },
            h('input', { className: 'hc-input', value: form.title, placeholder: '镜头标题', onChange: (e) => setForm((f) => ({ ...f, title: e.target.value })) }),
            h('textarea', { className: 'hc-textarea', rows: 2, value: form.narration, placeholder: '旁白 / 正文', onChange: (e) => setForm((f) => ({ ...f, narration: e.target.value })) }),
            h('textarea', { className: 'hc-textarea', rows: 2, value: form.visualPrompt, placeholder: '画面描述 Prompt', onChange: (e) => setForm((f) => ({ ...f, visualPrompt: e.target.value })) }),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h('input', { type: 'number', min: 1, max: 30, step: 0.5, className: 'hc-input is-mono', style: { maxWidth: 80 }, value: form.durationSec, onChange: (e) => setForm((f) => ({ ...f, durationSec: e.target.value })) }),
              h('span', { className: 'hc-shot-dur' }, '秒'),
              h('select', { className: 'hc-select hc-select-sm', value: form.motion || 'zoom-in', onChange: (e) => setForm((f) => ({ ...f, motion: e.target.value })) },
                h('option', { value: 'zoom-in' }, '推进'),
                h('option', { value: 'zoom-out' }, '拉远'),
                h('option', { value: 'pan-left' }, '左移'),
                h('option', { value: 'pan-right' }, '右移')),
              h('span', { style: { flex: 1 } }),
              h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setEditing(false) }),
              h(Btn, { label: '保存', kind: 'primary', small: true, disabled: ctx.busy, onClick: saveEdit })))
          : h(React.Fragment, null,
            h('div', { className: 'hc-shot-title' }, sh.title),
            h('div', { className: 'hc-shot-body' }, sh.narration || sh.caption || ''),
            sh.qaNote ? h('div', { className: 'hc-shot-qa' }, 'QA：' + sh.qaNote) : null,
            audioUrl ? h('audio', { className: 'hc-shot-audio', controls: true, preload: 'none', src: audioUrl }) : null,
            h('div', { className: 'hc-shot-foot' },
              h('span', { className: 'hc-shot-dur' }, (sh.durationSec || 3.5) + 's · ' + (sh.motion || 'zoom-in')),
              h('div', { style: { display: 'flex', gap: 4 } },
                h(Btn, { label: '编辑', kind: 'ghost', small: true, icon: 'edit', disabled: activeWf.status === 'running' || ctx.busy, onClick: startEdit }),
                h(Btn, { label: '重做', kind: 'ghost', small: true, icon: 'refresh', disabled: activeWf.status === 'running' || ctx.busy, onClick: () => ctx.post('workflow/retry-shot', { id: activeWf.id, shotIndex: sh.index }, '重做镜头 ' + sh.index, () => ctx.refresh(true)) })))))
    }

    function renderStudioView(ctx) {
      const media = (ctx.s && ctx.s.media) || {}
      const ff = media.ffmpeg || { available: false }
      const imgSt = media.image || { resolvedBackend: 'svg-card' }
      const vidSt = media.video || { resolvedBackend: 'ffmpeg-kenburns' }
      const ttsSt = (ctx.s && ctx.s.tts) || {}
      const mergedSlots = mergeSlots(ctx.slots, ctx.c && ctx.c.slots)
      const llmSlots = mergedSlots.filter((x) => x && x.embed !== true && x.enabled !== false)
      const visionSlots = llmSlots.filter((x) => x.role === 'vision' || !!x.mmproj)
      const visionSlot = visionSlots[0] || null
      const workflows = (ctx.s && Array.isArray(ctx.s.workflows)) ? ctx.s.workflows : []
      const activeWf = workflows.find((w) => w.id === ctx.selectedWfId) || workflows[0] || null
      const draft = ctx.wfDraft || { prompt: '', kind: 'video', aspect: '16:9', shotCount: 4, scriptSlot: '', speed: '1', enableQa: false, burnSubtitles: false, scriptOnly: false }
      const setDraft = ctx.setWfDraft
      const outVideoUrl = activeWf && /\.mp4$/i.test(String(activeWf.outputPath || '')) ? assetUrlOf(activeWf, activeWf.outputPath) : ''
      const outGalleryUrl = activeWf && /\.html$/i.test(String(activeWf.outputPath || '')) ? assetUrlOf(activeWf, activeWf.outputPath) : ''

      const presets = [
        { label: '科普短视频', kind: 'video', aspect: '16:9', prompt: '用 4 个镜头通俗解释：为什么双 16G 显卡 + 32G 内存可以同时跑 Strata 大模型与本地 AI 视频工作流。' },
        { label: '产品图文卡片', kind: 'graphic', aspect: '3:4', prompt: '生成一套「燧心 Hearthcore 开放本地 AI 工坊」产品亮点介绍图文卡片，突出开放接口与分卡调度。' },
        { label: '竖屏口播', kind: 'video', aspect: '9:16', prompt: '做一个面向开发者的竖屏短视频：如何同时保持外部 OpenAI 兼容接口随时可用与后台长任务自动出片。' },
      ]

      const imgProg = imgSt && imgSt.progress && imgSt.progress.state === 'running' ? imgSt.progress : null
      const vidProg = vidSt && vidSt.progress && vidSt.progress.state === 'running' ? vidSt.progress : null
      const sdProg = vidProg || imgProg

      return h('div', { className: 'hc-studio' },
        renderSchedulerStrip(ctx),
        sdProg ? h('section', { className: 'hc-card', 'data-testid': 'dnp-sd-progress' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'spark', size: 15 }), sdProg.label || (vidProg ? '正在生成视频…' : '正在生成图片…'))),
          h('div', { className: 'hc-card-body' },
            h('div', { className: 'hc-progress' + (sdProg.percent == null ? ' is-indet' : '') },
              h('i', { style: sdProg.percent != null ? { width: sdProg.percent + '%' } : undefined })),
            h('div', { className: 'hc-form-hint' },
              (sdProg.totalSteps > 0 ? (`第 ${sdProg.step || 0}/${sdProg.totalSteps} 步`) : '扩散推理中…')
              + (sdProg.percent != null ? (`（${sdProg.percent}%）`) : '')))) : null,

        // 一句话创作台 + 管线模型路由栏
        h('section', { className: 'hc-card hc-composer-card', 'data-testid': 'dnp-studio-composer' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'wand', size: 15 }), '一句话视频 / 图文创作台'),
            h('div', { className: 'hc-card-side' },
              h(Pill, { tone: ff.available ? 'ok' : 'warn' }, ff.available ? 'ffmpeg 就绪' : '缺 ffmpeg'),
              h(Pill, { tone: 'info' }, '生图：' + imgSt.resolvedBackend),
              h(Pill, { tone: 'info' }, '视频：' + vidSt.resolvedBackend))),
          h('div', { className: 'hc-card-body' },
            h('textarea', {
              className: 'hc-textarea hc-composer-box',
              rows: 3,
              placeholder: '输入一句话指令，例如：用 4 个镜头介绍本地 AI 推理调度器的工作原理，输出 16:9 动态视频…',
              value: draft.prompt,
              onChange: (e) => setDraft((d) => ({ ...d, prompt: e.target.value })),
            }),
            h('div', { className: 'hc-preset-chips' },
              presets.map((p) => h('button', {
                key: p.label,
                type: 'button',
                className: 'hc-chip-btn',
                onClick: () => setDraft((d) => ({ ...d, prompt: p.prompt, kind: p.kind, aspect: p.aspect })),
              }, p.label))),
            // 管线模型路由栏（全部 4 类模型 + 设备一键直达）
            h('div', { className: 'hc-routing-bar' },
              h('label', { className: 'hc-route-item' },
                h('span', null, '文稿模型'),
                h('select', { className: 'hc-select hc-select-sm', value: draft.scriptSlot || '', onChange: (e) => setDraft((d) => ({ ...d, scriptSlot: e.target.value })) },
                  h('option', { value: '' }, '自动（主 chat）'),
                  llmSlots.map((sl) => h('option', { key: sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' (' + (sl.backend || '') + ')')))),
              h('label', { className: 'hc-route-item' },
                h('span', null, '配音语速'),
                h('select', { className: 'hc-select hc-select-sm', value: String(draft.speed || '1'), disabled: !(ttsSt.enabled && ttsSt.activeModel), onChange: (e) => setDraft((d) => ({ ...d, speed: e.target.value })) },
                  h('option', { value: '0.85' }, '0.85x'),
                  h('option', { value: '1' }, '1.0x'),
                  h('option', { value: '1.15' }, '1.15x'),
                  h('option', { value: '1.3' }, '1.3x'))),
              h('label', { className: 'hc-route-item' },
                h('span', null, '质检模型'),
                h('select', { className: 'hc-select hc-select-sm', value: draft.qaSlot || '', disabled: !visionSlot, onChange: (e) => setDraft((d) => ({ ...d, qaSlot: e.target.value })) },
                  h('option', { value: '' }, visionSlot ? ('自动（' + (visionSlot.alias || visionSlot.id) + '）') : '无视觉模型'),
                  visionSlots.map((sl) => h('option', { key: sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' (' + (sl.backend || '') + ')')))),
              h('label', { className: 'hc-route-check' },
                h('input', { type: 'checkbox', checked: !!draft.enableQa, disabled: !visionSlot, onChange: (e) => setDraft((d) => ({ ...d, enableQa: e.target.checked })) }),
                h('span', null, '启用 VLM 质检')),
              h('label', { className: 'hc-route-check' },
                h('input', {
                  type: 'checkbox',
                  checked: draft.burnSubtitles !== undefined ? !!draft.burnSubtitles : !!(ctx.c && ctx.c.workflow && ctx.c.workflow.burnSubtitles),
                  onChange: (e) => setDraft((d) => ({ ...d, burnSubtitles: e.target.checked })),
                }),
                h('span', null, '硬烧字幕')),
              h('label', { className: 'hc-route-check' },
                h('input', { type: 'checkbox', checked: !!draft.scriptOnly, onChange: (e) => setDraft((d) => ({ ...d, scriptOnly: e.target.checked })) }),
                h('span', null, '先审分镜')),
              h(Btn, {
                label: '模型/显卡设置', kind: 'ghost', small: true, icon: 'sliders',
                onClick: () => { if (ctx.goto) ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('media') },
              })),
            h('div', { className: 'hc-routing-bar', style: { marginTop: 6 } },
              h('label', { className: 'hc-route-item', style: { flex: '1 1 200px' } },
                h('span', null, 'BGM 音频'),
                h('input', {
                  className: 'hc-input is-mono',
                  style: { minWidth: 140 },
                  placeholder: '可选：本机 bgm.mp3/wav 路径',
                  value: draft.bgmPath || '',
                  onChange: (e) => setDraft((d) => ({ ...d, bgmPath: e.target.value })),
                })),
              h('label', { className: 'hc-route-item' },
                h('span', null, '音量'),
                h('input', {
                  type: 'number', min: 0.02, max: 1, step: 0.02,
                  className: 'hc-input is-mono',
                  style: { maxWidth: 72 },
                  value: draft.bgmVolume != null ? draft.bgmVolume : '0.18',
                  onChange: (e) => setDraft((d) => ({ ...d, bgmVolume: e.target.value })),
                })),
              h('label', { className: 'hc-route-item', style: { flex: '1 1 200px' } },
                h('span', null, '参考音色'),
                h('input', {
                  className: 'hc-input is-mono',
                  style: { minWidth: 140 },
                  disabled: !(ttsSt.enabled && ttsSt.activeModel),
                  placeholder: '可选：语音克隆参考 WAV 路径',
                  value: draft.refAudio || '',
                  onChange: (e) => setDraft((d) => ({ ...d, refAudio: e.target.value })),
                }))),
            h('div', { className: 'hc-composer-bar' },
              h('div', { className: 'hc-composer-opts' },
                h('div', { className: 'hc-seg' },
                  h('button', { type: 'button', className: 'hc-seg-btn' + (draft.kind === 'video' ? ' is-active' : ''), onClick: () => setDraft((d) => ({ ...d, kind: 'video' })) }, h(Icon, { name: 'film', size: 13 }), '视频成片'),
                  h('button', { type: 'button', className: 'hc-seg-btn' + (draft.kind === 'graphic' ? ' is-active' : ''), onClick: () => setDraft((d) => ({ ...d, kind: 'graphic' })) }, h(Icon, { name: 'image', size: 13 }), '图文卡片')),
                h('select', { className: 'hc-select hc-select-sm', value: draft.aspect, onChange: (e) => setDraft((d) => ({ ...d, aspect: e.target.value })) },
                  h('option', { value: '16:9' }, '16:9 横屏'),
                  h('option', { value: '9:16' }, '9:16 竖屏'),
                  h('option', { value: '3:4' }, '3:4 图文'),
                  h('option', { value: '1:1' }, '1:1 方形')),
                h('select', { className: 'hc-select hc-select-sm', value: String(draft.shotCount), onChange: (e) => setDraft((d) => ({ ...d, shotCount: Number(e.target.value) || 4 })) },
                  h('option', { value: '3' }, '3 镜'),
                  h('option', { value: '4' }, '4 镜'),
                  h('option', { value: '6' }, '6 镜'),
                  h('option', { value: '8' }, '8 镜'))),
              h(Btn, {
                label: draft.scriptOnly ? '先生成分镜' : '开始创作', kind: 'primary', icon: 'play',
                disabled: ctx.busy || !String(draft.prompt || '').trim(),
                onClick: () => ctx.post('workflow/start', {
                  prompt: draft.prompt.trim(),
                  kind: draft.kind,
                  aspect: draft.aspect,
                  shotCount: draft.shotCount,
                  scriptSlot: draft.scriptSlot || '',
                  qaSlot: draft.qaSlot || '',
                  speed: Number(draft.speed) || 1,
                  refAudio: String(draft.refAudio || '').trim(),
                  bgmPath: String(draft.bgmPath || '').trim(),
                  ...(draft.bgmVolume !== '' && draft.bgmVolume != null && Number.isFinite(Number(draft.bgmVolume))
                    ? { bgmVolume: Number(draft.bgmVolume) }
                    : {}),
                  enableQa: !!draft.enableQa,
                  burnSubtitles: draft.burnSubtitles !== undefined ? !!draft.burnSubtitles : !!(ctx.c && ctx.c.workflow && ctx.c.workflow.burnSubtitles),
                  scriptOnly: !!draft.scriptOnly,
                }, '启动创作工作流', (data) => {
                  if (data && data.project && data.project.id) ctx.setSelectedWfId(data.project.id)
                  ctx.refresh(true)
                }),
              })))),

        // 当前项目阶段批处理流水线 + 内嵌成片预览 + 可编辑分镜画板
        activeWf
          ? h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-active' },
            h('div', { className: 'hc-card-head' },
              h('div', { className: 'hc-card-title' },
                h(Icon, { name: activeWf.kind === 'graphic' ? 'image' : 'film', size: 15 }),
                activeWf.title || activeWf.prompt,
                h(Pill, { tone: wfStatusTone(activeWf.status), dot: true }, wfStatusText(activeWf.status))),
              h('div', { className: 'hc-card-side' },
                activeWf.status === 'awaiting-review'
                  ? h(Btn, { label: '确认分镜并继续出片', kind: 'primary', small: true, icon: 'play', disabled: ctx.busy, onClick: () => ctx.post('workflow/resume', { id: activeWf.id }, '继续生成音画', () => ctx.refresh(true)) })
                  : activeWf.status === 'running'
                    ? h(Btn, { label: '取消', kind: 'danger', small: true, icon: 'stop', disabled: ctx.busy, onClick: () => ctx.post('workflow/cancel', { id: activeWf.id }, '取消工作流', () => ctx.refresh(true)) })
                    : h(Btn, { label: '断点续跑', kind: 'secondary', small: true, icon: 'refresh', disabled: ctx.busy, onClick: () => ctx.post('workflow/resume', { id: activeWf.id }, '续跑工作流', () => ctx.refresh(true)) }),
                h(Btn, { label: '打开目录', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: activeWf.id }, '打开项目目录') }))),
            h('div', { className: 'hc-card-body' },
              h('div', { className: 'hc-stage-pipeline' },
                (activeWf.stages || []).map((st, idx) => h('div', { key: st.id, className: 'hc-pipe-step is-' + (st.status || 'pending') },
                  h('div', { className: 'hc-pipe-num' }, String(idx + 1)),
                  h('div', { className: 'hc-pipe-info' },
                    h('div', { className: 'hc-pipe-name' }, st.label),
                    h('div', { className: 'hc-pipe-note' }, st.note || stageLabelText(st.status)))))),
              outVideoUrl
                ? h('div', { className: 'hc-video-preview-wrap' },
                  h('video', { className: 'hc-video-preview', controls: true, playsInline: true, preload: 'metadata', src: outVideoUrl }))
                : null,
              activeWf.outputPath
                ? h('div', { className: 'hc-output-bar' },
                  h(Icon, { name: 'check', size: 14 }),
                  h('span', null, '产物：'),
                  h('code', { style: { flex: 1, minWidth: 0 } }, activeWf.outputPath),
                  outGalleryUrl ? h('a', { className: 'hc-btn is-ghost is-sm', href: outGalleryUrl, target: '_blank', rel: 'noreferrer' }, '预览画廊') : null,
                  h(Btn, { label: '定位文件', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: activeWf.id, selectOutput: true }, '定位成片文件') }))
                : null,
              activeWf.shots && activeWf.shots.length
                ? h('div', { className: 'hc-shot-grid' },
                  activeWf.shots.map((sh) => h(StudioShotCard, { key: activeWf.id + ':' + sh.index + ':' + (sh.framePath || '') + ':' + (sh.audioPath || ''), sh, activeWf, ctx })))
                : null))
          : null,

        // 项目资产库
        workflows.length
          ? (() => {
            const totalProjectBytes = workflows.reduce((acc, w) => acc + (Number(w.diskBytes) || 0), 0)
            const prunableCount = workflows.filter((w) => ['done', 'failed', 'cancelled'].includes(w.status)).length
            return h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-projects' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' },
                  h(Icon, { name: 'layers', size: 15 }),
                  '项目资产库（' + workflows.length + '）'
                  + (totalProjectBytes > 0 ? (' · 共 ' + hubSizeText(totalProjectBytes)) : '')),
                prunableCount > 0
                  ? h('div', { className: 'hc-card-side' },
                    ctx.confirming === 'wf-prune'
                      ? h(React.Fragment, null,
                        h(Btn, { label: '确认清理', kind: 'danger', small: true, 'data-testid': 'dnp-studio-prune-confirm', disabled: ctx.busy, onClick: () => { ctx.setConfirming(''); ctx.post('workflow/prune', {}, '清理已结束项目', () => ctx.refresh(true)) } }),
                        h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: ctx.busy, onClick: () => ctx.setConfirming('') }))
                      : h(Btn, { label: '清理已结束（' + prunableCount + '）', kind: 'ghost', small: true, icon: 'trash', 'data-testid': 'dnp-studio-prune', disabled: ctx.busy, onClick: () => ctx.setConfirming('wf-prune') }))
                  : null),
              h('div', { className: 'hc-card-body hc-project-list' },
                workflows.map((w) => h('div', {
                  key: w.id,
                  className: 'hc-project-row' + (activeWf && activeWf.id === w.id ? ' is-selected' : ''),
                  onClick: () => ctx.setSelectedWfId(w.id),
                },
                  h('div', { className: 'hc-project-main' },
                    h('div', { className: 'hc-project-title' },
                      h(Pill, { tone: w.kind === 'graphic' ? 'info' : 'ok' }, w.kind === 'graphic' ? '图文' : '视频'),
                      h('span', null, w.title || w.prompt)),
                    h('div', { className: 'hc-project-sub' },
                      w.aspect
                      + ' · ' + ((w.shots && w.shots.length) || w.shotCount) + ' 镜'
                      + ' · ' + wfStatusText(w.status)
                      + (Number(w.diskBytes) > 0 ? (' · ' + hubSizeText(w.diskBytes)) : ''))),
                  h('div', { className: 'hc-project-acts', onClick: (e) => e.stopPropagation() },
                    h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: w.id }, '打开项目目录') }),
                    ctx.confirming === 'wf-del:' + w.id
                      ? h(React.Fragment, null,
                        h(Btn, { label: '确认删除', kind: 'danger', small: true, disabled: ctx.busy, onClick: () => { ctx.setConfirming(''); ctx.post('workflow/delete', { id: w.id }, '删除项目', () => ctx.refresh(true)) } }),
                        h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: ctx.busy, onClick: () => ctx.setConfirming('') }))
                      : h(Btn, { label: '删除', kind: 'ghost', small: true, icon: 'trash', disabled: ctx.busy, onClick: () => ctx.setConfirming('wf-del:' + w.id) }))))))
          })()
          : null,

        // 开放原子 API 卡片
        h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-apis' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'network', size: 15 }), '开放原子接口（外部随时直调，分卡自动礼让）'),
            h('div', { className: 'hc-card-side' },
              h(Btn, { label: '测试生图', kind: 'secondary', small: true, icon: 'spark', disabled: ctx.busy, onClick: () => ctx.post('media/image/test', { prompt: '燧心 Hearthcore 开放原子生图测试卡片' }, '测试生图接口') }))),
          h('div', { className: 'hc-card-body hc-api-grid' },
            [
              { method: 'POST', path: '/v1/audio/speech', desc: '语音合成 / 语音克隆（ONNX TTS）' },
              { method: 'POST', path: '/v1/audio/transcriptions', desc: '本地语音识别（SenseVoice ASR）' },
              { method: 'POST', path: '/v1/images/generations', desc: '独立生图（sd-cpp / 远程 / 卡片）' },
              { method: 'POST', path: '/v1/videos/generations', desc: '独立生视频 / 异步任务' },
              { method: 'GET', path: '/v1/scheduler/status', desc: '分卡显存/内存租约与队列' },
              { method: 'POST', path: '/v1/workflows/run', desc: '外部一键触发完整工作流' },
            ].map((ep) => h('div', { key: ep.path, className: 'hc-api-item' },
              h('span', { className: 'hc-api-method' }, ep.method),
              h('code', null, ep.path),
              h('span', { className: 'hc-api-desc' }, ep.desc))))))
    }

    /* -------------------------------------------------- V4 PanelBody & Boot --- */
    function PanelBody() {
      const [state, setState] = useState(null)
      const [tab, setTab] = useState('start')
      const [modelPane, setModelPane] = useState('library')
      const [runtimeCategory, setRuntimeCategory] = useState('all')
      const [settingsPane, setSettingsPane] = useState('connect')
      const [settings, setSettings] = useState(() => settingsFrom({}))
      const [settingsDirty, setSettingsDirty] = useState(false)
      const [multiSlots, setMultiSlots] = useState([])
      const [taskCatalog, setTaskCatalog] = useState([])
      const [readError, setReadError] = useState('')
      const [reconnecting, setReconnecting] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [pending, setPending] = useState('')
      const [slow, setSlow] = useState(false)
      const [conflict, setConflict] = useState(false)
      const [confirming, setConfirming] = useState('')
      const [pendingSwitch, setPendingSwitch] = useState('')
      const [installPicker, setInstallPicker] = useState(null)
      const [diagnostics, setDiagnostics] = useState(null)
      const [logs, setLogs] = useState(null)
      const [hubQuery, setHubQuery] = useState('')
      const [hubFilter, setHubFilter] = useState('all')
      const [hubMirror, setHubMirror] = useState('')
      const [hubResults, setHubResults] = useState([])
      const [hubSearching, setHubSearching] = useState(false)
      const [localModelQuery, setLocalModelQuery] = useState('')
      const [localModelFilter, setLocalModelFilter] = useState('all')
      const [logQuery, setLogQuery] = useState('')
      const [logOnlyWarnErr, setLogOnlyWarnErr] = useState(false)
      const [hub, setHub] = useState({ open: false, repo: '', loading: false, files: [], pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '' })
      const [bootDlg, setBootDlg] = useState(null)
      const [bootStatus, setBootStatus] = useState(null)
      const [modals, setModals] = useState({ addSlot: null, args: null, tasks: null, idle: null, rename: null, slotBackend: null, baseWizard: false })
      const [baseWizardDismissed, setBaseWizardDismissed] = useState(false)
      const [copied, setCopied] = useState(false)

      const gate = useRef({
        gen: 0, pending: false, disposed: false, rev: '', csrf: '',
        readCtl: null, writeCtl: null, hubDlCtl: null, hubDlBusy: false,
        copyTimer: null, diagSeq: 0, slotsSeq: 0, pollFailCount: 0, hasState: false,
        overlay: null, slowTimer: null,
        dirtySettings: false, dirtyKeys: new Set(),
      })

      const s = state || {}
      const c = s.config || {}
      const rt = runtimeOf(s)
      const backends = backendsOf(s)
      const health = healthOf(s)
      const updates = updatesOf(s)
      const inference = s.inference || {}
      const allModels = modelsOf(s)
      const npuPresent = hasNpu(s)
      const busy = !!pending
      const slots = Array.isArray(rt.slots) ? rt.slots : []
      const slotReadyCount = slots.filter((x) => x && x.ready === true).length
      const currentBackend = c.backendPref || inference.selected || (backends.chosen && backends.chosen.id) || ''
      const isModeInstalled = (m) => {
        if (!npuPresent && NPU_FRAMEWORKS.indexOf(m.id) >= 0) return false
        if (m.id === currentBackend) return true
        if (!state) return true
        if (String(m.id).startsWith('strata-')) {
          if (!(backends && backends.strata && backends.strata.available)) return false
          const instStrata = Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []
          if (instStrata.length > 0) return instStrata.indexOf(m.id) >= 0
          return Array.isArray(backends.strata.variants) && backends.strata.variants.some((v) => v && v.id === m.id && v.installed)
        }
        if (m.id === 'amd-hybrid') {
          const ogaOpt = Array.isArray(inference.options) ? inference.options.find((o) => o && o.id === 'amd-hybrid') : null
          const ogaInfo = (inference && inference.oga) || null
          return !!(
            (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
            || (ogaInfo && (ogaInfo.installed || ogaInfo.available || ogaInfo.ready))
            || (s.hybrid && s.hybrid.available)
            || ((backends && backends.list) || []).some((b) => b && b.id === 'amd-hybrid' && b.installed)
          )
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === m.id && b.installed)
      }
      const visibleModes = MODES.filter(isModeInstalled)
      const view = runtimeView(s, gate.current.overlay)
      const apiBase = apiBaseOf(s)

      function absorb(data, partial) {
        if (!data || typeof data !== 'object' || gate.current.disposed) return
        if (data.csrfToken) gate.current.csrf = String(data.csrfToken)
        if (data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
        setState((prev) => partial ? { ...(prev || {}), ...data } : data)
        if (!partial && data.config) {
          const fresh = settingsFrom(data.config)
          if (!gate.current.dirtySettings || !gate.current.dirtyKeys || gate.current.dirtyKeys.size === 0) {
            setSettings(fresh)
          } else {
            setSettings((prev) => {
              const next = { ...fresh }
              gate.current.dirtyKeys.forEach((k) => { next[k] = prev[k] })
              return next
            })
          }
        }
      }

      async function requestJson(suffix, options = {}) {
        const res = await fetch(ROUTE + '/' + suffix, options)
        let data = null
        try { data = await res.json() } catch { data = null }
        return { res, data }
      }

      async function postQuiet(suffix, payload = {}) {
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const { res, data } = await requestJson(suffix, { method: 'POST', headers, body: JSON.stringify(payload || {}) })
          return { ok: !!(res && res.ok), data }
        } catch {
          return { ok: false, data: null }
        }
      }

      async function refresh(manual) {
        if (gate.current.disposed || (gate.current.pending && !manual)) return
        if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.readCtl = ctl
        const genAtStart = gate.current.gen
        try {
          const { res, data } = await requestJson('state', { signal: ctl.signal })
          if (gate.current.disposed || genAtStart !== gate.current.gen) return
          if (!res.ok || !data) {
            gate.current.pollFailCount = (gate.current.pollFailCount || 0) + 1
            if (!manual && gate.current.hasState && gate.current.pollFailCount < 2) {
              setReconnecting(true)
            } else {
              setReconnecting(false)
              setReadError('状态读取失败（HTTP ' + res.status + '）')
            }
            return
          }
          gate.current.pollFailCount = 0
          gate.current.hasState = true
          setReconnecting(false)
          setReadError('')
          absorb(data, false)
          if (manual) {
            setConflict(false)
            refreshMultiSlots()
            refreshBootStatus()
          }
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) {
            gate.current.pollFailCount = (gate.current.pollFailCount || 0) + 1
            if (!manual && gate.current.hasState && gate.current.pollFailCount < 2) {
              setReconnecting(true)
            } else {
              setReconnecting(false)
              setReadError(errText(e))
            }
          }
        } finally {
          if (gate.current.readCtl === ctl) gate.current.readCtl = null
        }
      }

      async function refreshMultiSlots() {
        if (gate.current.disposed) return
        const seq = (gate.current.slotsSeq || 0) + 1
        gate.current.slotsSeq = seq
        try {
          const { res, data } = await requestJson('slots')
          if (res.ok && data && !gate.current.disposed && gate.current.slotsSeq === seq) {
            if (Array.isArray(data.slots)) setMultiSlots(data.slots)
            if (Array.isArray(data.taskCatalog)) setTaskCatalog(data.taskCatalog)
          }
        } catch {}
      }

      async function refreshBootStatus() {
        if (gate.current.disposed) return
        try {
          const { res, data } = await requestJson('boot/status')
          if (res.ok && data && !gate.current.disposed) setBootStatus(data)
        } catch {}
      }

      async function post(suffix, body, label, onSuccess) {
        if (gate.current.disposed || gate.current.pending) return
        const payload = CONFIRM_ROUTES.indexOf(suffix) >= 0 ? { ...(body || {}), confirm: true } : { ...(body || {}) }
        gate.current.pending = true
        gate.current.gen += 1
        setPending(label || suffix)
        setError('')
        setSlow(false)
        if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
        if (gate.current.slowTimer) clearTimeout(gate.current.slowTimer)
        gate.current.slowTimer = setTimeout(() => { if (!gate.current.disposed && gate.current.pending) setSlow(true) }, SLOW_LOAD_MS)
        const ctl = new AbortController()
        gate.current.writeCtl = ctl
        let autoPollTimer = null
        if (suffix === 'omni/prepare-and-start') {
          autoPollTimer = setInterval(() => {
            if (gate.current.disposed) return
            requestJson('omni/prepare-status').then(({ res: pr, data: pd }) => {
              if (!gate.current.disposed && pr.ok && pd && pd.autopilot) {
                setState((prev) => (prev ? { ...prev, autopilot: pd.autopilot } : prev))
              }
            }).catch(() => {})
          }, 1200)
        }
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const { res, data } = await requestJson(suffix, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
          if (gate.current.disposed) return
          if (res.status === 409) {
            const msg = errText((data && data.error) || data)
            if (/revision|rev|冲突|其他窗口/i.test(msg)) {
              setConflict(true)
              setError('配置已在其他窗口修改：请先点击「刷新」同步后再试。')
            } else {
              setError(msg)
            }
            return
          }
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || data || ('HTTP ' + res.status)))
            return
          }
          if (data && typeof data === 'object') {
            if (data.csrfToken) gate.current.csrf = String(data.csrfToken)
            if (data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
            if (data.runtime) {
              gate.current.gen += 1
              setState((prev) => ({ ...(prev || {}), runtime: data.runtime, config: data.config || (prev && prev.config) }))
            }
          }
          setNotice((label || '操作') + (data && data.started ? '已开始后台执行，请查看下方进度' : '已完成'))
          gate.current.pending = false
          if (typeof onSuccess === 'function') onSuccess(data)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null }
          if (gate.current.writeCtl === ctl) {
            gate.current.pending = false
            gate.current.writeCtl = null
            if (gate.current.slowTimer) { clearTimeout(gate.current.slowTimer); gate.current.slowTimer = null }
            if (!gate.current.disposed) { setPending(''); setSlow(false) }
          }
        }
      }

      useEffect(() => {
        gate.current.disposed = false
        refresh()
        refreshMultiSlots()
        refreshBootStatus()
        const timer = setInterval(() => {
          if (!document.hidden && !gate.current.pending) refresh()
        }, 3000)
        const onVis = () => { if (!document.hidden && !gate.current.pending) refresh() }
        document.addEventListener('visibilitychange', onVis)
        return () => {
          gate.current.disposed = true
          clearInterval(timer)
          if (gate.current.slowTimer) clearTimeout(gate.current.slowTimer)
          if (gate.current.copyTimer) { clearTimeout(gate.current.copyTimer); gate.current.copyTimer = null }
          if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
          if (gate.current.writeCtl) { try { gate.current.writeCtl.abort() } catch {} }
          if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
          document.removeEventListener('visibilitychange', onVis)
        }
      }, [])

      function editSetting(key, val) {
        gate.current.dirtySettings = true
        if (!gate.current.dirtyKeys) gate.current.dirtyKeys = new Set()
        gate.current.dirtyKeys.add(key)
        setSettingsDirty(true)
        setSettings((prev) => ({ ...prev, [key]: val }))
      }
      function resetSettings() {
        gate.current.dirtySettings = false
        if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
        setSettingsDirty(false)
        setSettings(settingsFrom(c))
      }
      function saveSettings() {
        let patch
        try {
          const full = settingsPatch(settings)
          const dk = gate.current.dirtyKeys
          if (dk && dk.size > 0) {
            const keyMap = {
              frontPort: 'frontPort',
              lanAccess: 'lanAccess',
              lanNoAuth: 'lanNoAuth',
              apiToken: 'apiToken',
              clearToken: 'apiToken',
              displayName: 'displayName',
              dataRoot: 'dataRoot',
              updateCheck: 'updateCheck',
              updateMirror: 'updateMirror',
              agentTools: 'agentTools',
              flmExe: 'flmExe',
              llamaExe: 'llamaExe',
              strataExe: 'strataExe',
              deviceBinding: 'deviceBinding',
              lazyLoad: 'lazyLoad',
              tts: 'tts',
              scheduler: 'scheduler',
              media: 'media',
              workflow: 'workflow',
              download: 'download',
              hybrid: 'hybrid',
              computeBase: 'computeBase',
              preferredGpu: 'preferredGpu',
              advancedHardwareMode: 'advancedHardwareMode',
              autoStart: 'autoStart',
              preload: 'preload',
              idleSec: 'idleSec',
              maxConcurrent: 'maxConcurrent',
              routerMemoryMarginMB: 'routerMemoryMarginMB',
              modelsMax: 'modelsMax',
            }
            const allowedTop = new Set()
            dk.forEach((k) => {
              const top = keyMap[k] || k
              if (top) allowedTop.add(top)
            })
            patch = {}
            Object.entries(full).forEach(([k, v]) => {
              if (allowedTop.has(k)) patch[k] = v
            })
            if (Object.keys(patch).length === 0) {
              gate.current.dirtySettings = false
              if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
              setSettingsDirty(false)
              setNotice('没有需要保存的有效变更')
              return
            }
          } else {
            patch = full
          }
        } catch (e) {
          setError(errText(e))
          return
        }
        post('config', { patch }, '保存设置', () => {
          gate.current.dirtySettings = false
          if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
          setSettingsDirty(false)
          refresh(true)
        })
      }

      function requestSwitch(id) {
        if (!id || id === currentBackend) return
        setPendingSwitch(id)
      }
      function confirmSwitch() {
        const target = pendingSwitch
        setPendingSwitch('')
        if (!target) return
        post('backend', { id: target, load: false }, '切换框架', () => { refresh(); refreshMultiSlots() })
      }
      function cancelSwitch() { setPendingSwitch('') }

      function startSelected() {
        if (busy || conflict || startBlockReason) return
        const target = currentBackend || (visibleModes[0] && visibleModes[0].id) || 'llamacpp-vulkan'
        const hasSlotsForTarget = Array.isArray(c.slots) && c.slots.some((sl) => sl && sl.backend === target)
        const pinnedModel = c.pinned && c.pinned[target]
        const body = { id: target, load: true }
        if (target !== 'amd-hybrid' && pinnedModel && !hasSlotsForTarget) body.model = pinnedModel
        post('backend', body, '启动推理', (data) => {
          const rtSlots = (data && data.runtime && Array.isArray(data.runtime.slots)) ? data.runtime.slots : []
          const readyIds = rtSlots.filter((sl) => sl && sl.ready === true && sl.id).map((sl) => sl.id)
          gate.current.overlay = readyIds.length ? { until: Date.now() + OVERLAY_MS, ids: readyIds } : null
          refresh(true)
          refreshMultiSlots()
        })
      }
      function stopRuntime() {
        gate.current.overlay = null
        post('runtime/stop', {}, '停止推理', () => { refresh(true); refreshMultiSlots() })
      }

      async function copyAddress(txt) {
        const val = String(txt || apiBase || '')
        if (!val) return
        try {
          const ok = await copyToClipboard(val)
          if (!ok) {
            if (!gate.current.disposed) setError('复制失败')
            return
          }
          if (!gate.current.disposed) {
            setCopied(true)
            setNotice('已复制接入地址：' + val)
            if (gate.current.copyTimer) clearTimeout(gate.current.copyTimer)
            gate.current.copyTimer = setTimeout(() => {
              gate.current.copyTimer = null
              if (!gate.current.disposed) setCopied(false)
            }, 1800)
          }
        } catch (e) { if (!gate.current.disposed) setError('复制失败：' + errText(e)) }
      }

      async function copyDiagReport() {
        const parts = []
        parts.push('=== dsh-npu 诊断报告 (' + VERSION + ') ===')
        if (diagnostics) parts.push('\n[Diagnostics]\n' + JSON.stringify(diagnostics, null, 2))
        if (logs && Array.isArray(logs.lines)) {
          parts.push('\n[Logs]\n' + logs.lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n'))
        }
        const text = parts.join('\n')
        if (!text.trim()) return
        try {
          const ok = await copyToClipboard(text)
          if (!gate.current.disposed) {
            if (ok) setNotice('已复制诊断报告到剪贴板')
            else setError('复制诊断报告失败')
          }
        } catch {
          if (!gate.current.disposed) setError('复制诊断报告失败')
        }
      }

      async function loadDetails() {
        const seq = (gate.current.diagSeq || 0) + 1
        gate.current.diagSeq = seq
        try {
          const [d, l] = await Promise.all([requestJson('diagnostics'), requestJson('logs?tail=120')])
          if (gate.current.disposed || gate.current.diagSeq !== seq) return
          if (d.res.ok && d.data) setDiagnostics(d.data)
          if (l.res.ok && l.data) setLogs(l.data)
        } catch (e) {
          if (!gate.current.disposed && gate.current.diagSeq === seq) setError(errText(e))
        }
      }

      function choicesForBackend(bid) {
        return choicesFor(s, bid).map((m) => ({
          value: modelKey(m),
          label: m.name || modelLeaf(m.file || m.id || modelKey(m)),
          backend: m.backend || '',
        }))
      }

      function runtimeVariantList(fam) {
        if (fam === 'strata') return [
          { id: 'strata-cuda', label: 'Strata CUDA', desc: 'NVIDIA 显卡' },
          { id: 'strata-hip', label: 'Strata HIP', desc: 'AMD 显卡' },
          { id: 'strata-sycl', label: 'Strata SYCL', desc: 'Intel Arc 显卡（实验）' },
        ]
        if (fam === 'sd-cpp') return [
          { id: 'sd-cpp-cuda', label: 'stable-diffusion.cpp CUDA', desc: 'NVIDIA 显卡（含 cudart）' },
          { id: 'sd-cpp-vulkan', label: 'stable-diffusion.cpp Vulkan', desc: 'AMD / Intel / NVIDIA 通用' },
          { id: 'sd-cpp-rocm', label: 'stable-diffusion.cpp ROCm', desc: 'AMD 显卡（HIP/ROCm）' },
          { id: 'sd-cpp-cpu', label: 'stable-diffusion.cpp CPU', desc: '纯 CPU（AVX2，无独显可用）' },
        ]
        const hubFw = s && s.hub && s.hub.frameworks && s.hub.frameworks[fam]
        if (hubFw && Array.isArray(hubFw.variants) && hubFw.variants.length) {
          return hubFw.variants.map((v) => ({ id: 'hub:' + fam + ':' + v.id, label: v.label, desc: v.desc }))
        }
        return [
          { id: 'llamacpp-cuda', label: 'llama.cpp CUDA', desc: 'NVIDIA 显卡' },
          { id: 'llamacpp-vulkan', label: 'llama.cpp Vulkan', desc: 'AMD / Intel / NVIDIA 通用' },
          { id: 'llamacpp-rocm', label: 'llama.cpp ROCm', desc: 'AMD 显卡' },
        ]
      }
      function openInstallPicker(family) {
        const list = runtimeVariantList(family)
        const base = String(c.computeBase || '').trim().toLowerCase()
        const wantSuffix = (family === 'strata' && base === 'rocm') ? 'hip' : base
        const preferred = wantSuffix ? list.find((v) => v && String(v.id || '').toLowerCase().endsWith('-' + wantSuffix)) : null
        setInstallPicker({ family, variant: (preferred || list[0]).id })
      }
      function installRuntime(id) {
        if (String(id).startsWith('hub:')) {
          const parts = String(id).split(':')
          const fwId = parts[1]
          const variant = parts.slice(2).join(':')
          post('hub/install', { id: fwId, variant }, '安装 ' + fwId, () => refresh())
        } else if (String(id).startsWith('strata')) {
          const installed = !!(backends && backends.strata && backends.strata.available)
          const route = installed ? 'strata/install-variant' : 'strata/install'
          post(route, { variant: id, async: true }, '安装 Strata', () => refresh(true))
        } else if (String(id).startsWith('sd-cpp')) {
          post('sd/install', { variant: id }, '安装 stable-diffusion.cpp', () => refresh(true))
        } else {
          post('runtime/download', { id, async: true }, '安装运行时', () => refresh(true))
        }
      }
      function confirmInstallPicker() {
        if (!installPicker) return
        const v = installPicker.variant
        setInstallPicker(null)
        installRuntime(v)
      }

      async function searchHub(q, filterOverride) {
        const kw = String(q || '').trim()
        const activeFilter = String(filterOverride !== undefined ? filterOverride : hubFilter).trim().toLowerCase()
        if (!kw) return
        const seq = (gate.current.hubSearchSeq || 0) + 1
        gate.current.hubSearchSeq = seq
        setHubSearching(true)
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const reqBody = { q: kw, filter: activeFilter || 'all' }
          const { res, data } = await requestJson('model/search', { method: 'POST', headers, body: JSON.stringify(reqBody) })
          if (gate.current.disposed || gate.current.hubSearchSeq !== seq) return
          if (res.ok && data) {
            if (data.mirror) setHubMirror(String(data.mirror))
            setHubResults(Array.isArray(data.items) ? data.items : (Array.isArray(data.models) ? data.models : []))
          } else setError(errText((data && data.error) || ('搜索失败 HTTP ' + res.status)))
        } catch (e) {
          if (!gate.current.disposed && gate.current.hubSearchSeq === seq) setError(errText(e))
        }
        finally { if (!gate.current.disposed && gate.current.hubSearchSeq === seq) setHubSearching(false) }
      }
      async function openHubRepo(repo) {
        const seq = (gate.current.hubRepoSeq || 0) + 1
        gate.current.hubRepoSeq = seq
        setHub({ open: true, repo, loading: true, files: [], error: '', offlineFallback: false, remoteError: '', pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '' })
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const reqFilesBody = { repo }
          if (hubMirror) reqFilesBody.mirror = hubMirror
          const { res, data } = await requestJson('model/files', { method: 'POST', headers, body: JSON.stringify(reqFilesBody) })
          if (gate.current.disposed || gate.current.hubRepoSeq !== seq) return
          if (res.ok && data && data.ok !== false) {
            setHub({
              open: true, repo, loading: false,
              files: Array.isArray(data.files) ? data.files : [],
              mirror: String(data.mirror || hubMirror || ''),
              revision: String(data.revision || ''),
              skippedWeights: data.skippedWeights || null,
              error: '',
              offlineFallback: !!data.offlineFallback,
              remoteError: String(data.remoteError || ''),
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          } else {
            setHub({
              open: true, repo, loading: false, files: [],
              error: errText((data && data.error) || ('读取仓库文件失败 HTTP ' + res.status)),
              offlineFallback: false, remoteError: '',
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          }
        } catch (e) {
          if (!gate.current.disposed && gate.current.hubRepoSeq === seq) {
            setHub({
              open: true, repo, loading: false, files: [],
              error: errText(e),
              offlineFallback: false, remoteError: '',
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          }
        }
      }
      async function hubDownload(file) {
        if (!hub.repo || !file || gate.current.hubDlBusy) return
        gate.current.hubDlBusy = true
        const repo = hub.repo
        const activeMirror = String(hub.mirror || hubMirror || '')
        const activeRevision = String(hub.revision || '')
        const fileName = file.path || file.name || file.label
        setHub({ open: false, repo: '', loading: false, files: [] })
        setNotice('已开始下载模型：' + (file.label || fileName))
        if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const body = { repo, file: fileName, async: true }
          if (activeMirror) body.mirror = activeMirror
          if (activeRevision) body.revision = activeRevision
          if (file.format === 'Strata' || file.format === 'ONNX') body.forceFormat = file.format
          if (Array.isArray(file.paths) && file.paths.length > 1) body.files = file.paths
          const { res, data } = await requestJson('model/download', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('下载失败 HTTP ' + res.status)))
          } else if (data && data.started) {
            setNotice('已在后台开始下载：' + (file.label || fileName))
          } else {
            setNotice('下载模型已完成')
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) {
            setError(errText(e))
            refresh(true)
          }
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      async function cancelDownload(pause) {
        if (gate.current.hubDlBusy) return
        gate.current.hubDlBusy = true
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const { res, data } = await requestJson('model/download/cancel', {
            method: 'POST',
            headers,
            body: JSON.stringify({ pause: !!pause }),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('操作失败 HTTP ' + res.status)))
          } else {
            setNotice((pause ? '暂停下载' : '取消下载') + '已完成')
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      async function resumeDownload(dl) {
        if (!dl || gate.current.hubDlBusy) return
        const files = Array.isArray(dl.files) && dl.files.length ? dl.files : []
        const firstFile = files[0] || dl.filePath || dl.file || ''
        if (!firstFile && !dl.url) {
          setError('缺少下载文件信息，无法自动续传，请重新选择模型下载')
          return
        }
        gate.current.hubDlBusy = true
        if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const body = { async: true }
          if (dl.repo) body.repo = dl.repo
          if (dl.url && !dl.repo) body.url = dl.url
          if (firstFile) body.file = firstFile
          if (files.length > 1) body.files = files
          const { res, data } = await requestJson('model/download', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('继续下载失败 HTTP ' + res.status)))
          } else {
            setNotice('已继续下载：' + (dl.file || firstFile))
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      function hubClose() {
        gate.current.hubRepoSeq = (gate.current.hubRepoSeq || 0) + 1
        setHub({ open: false, repo: '', loading: false, files: [] })
      }
      function hubBack() { hubClose() }

      function confirmBootAction() {
        if (!bootDlg) return
        if (bootDlg.step === 'disable') {
          post('boot/disable', {}, '关闭开机自启动', () => { setBootDlg(null); refreshBootStatus() })
        } else if (bootDlg.step === 'arm') {
          post('boot/arm', {}, '准备开启自启动', (d) => setBootDlg({ step: 'confirm', token: d && d.token }))
        } else {
          post('boot/enable', { token: bootDlg.token }, '开启开机自启动', () => { setBootDlg(null); refreshBootStatus() })
        }
      }

      const startBlockReason = !state ? '正在读取状态' : ''
      const stopBlockReason = ''
      const [wfDraft, setWfDraft] = useState({ prompt: '', kind: 'video', aspect: '16:9', shotCount: 4, bgmPath: '', bgmVolume: '0.18', refAudio: '' })
      const [selectedWfId, setSelectedWfId] = useState('')
      const tabIconOf = (id2) => ({ start: 'gauge', studio: 'wand', models: 'layers', settings: 'sliders', diag: 'pulse' }[id2] || 'spark')
      const navBadge = (id2) => {
        if (id2 === 'models') {
          const dl = (s && s.download && !s.download.runtime)
            ? s.download
            : ((backends && backends.download && !backends.download.runtime) ? backends.download : null)
          if (dl && dl.state === 'paused') return '暂停'
          if (dl && dl.state === 'running') {
            const pct = Number(dl.total) > 0 ? Math.min(100, Math.round((Number(dl.got || 0) / Number(dl.total)) * 100)) : null
            return pct != null ? (pct + '%') : '下载中'
          }
          if (slots.length) return String(slots.length)
        }
        if (id2 === 'diag' && health.bad.length) return String(health.bad.length)
        return ''
      }

      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        const onKey = (e) => {
          if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 's') {
            if (tab === 'settings' && settingsDirty && !busy && !conflict) {
              e.preventDefault()
              saveSettings()
            }
            return
          }
          if (e.key === 'Escape') {
            if (hub.open) { hubClose(); return }
            if (installPicker) { setInstallPicker(null); return }
            if (pendingSwitch) { cancelSwitch(); return }
            if (bootDlg) { setBootDlg(null); return }
            const wizPhysGpus = extractPhysGpus(health, backends)
            const isTrueFirstRun = !!(state && !c.computeBase && !c.backendPref && !(Array.isArray(c.slots) && c.slots.length) && wizPhysGpus.length && !baseWizardDismissed)
            if (isTrueFirstRun || (modals && (modals.addSlot || modals.args || modals.tasks || modals.idle || modals.rename || modals.slotBackend || modals.baseWizard))) {
              if ((modals && modals.baseWizard) || isTrueFirstRun) setBaseWizardDismissed(true)
              setModals({ addSlot: null, args: null, tasks: null, idle: null, rename: null, slotBackend: null, baseWizard: false })
              return
            }
            if (confirming) { setConfirming(''); return }
          }
        }
        window.addEventListener('keydown', onKey)
        return () => { if (typeof window.removeEventListener === 'function') window.removeEventListener('keydown', onKey) }
      }, [tab, settingsDirty, busy, conflict, settings, modals, hub.open, installPicker, pendingSwitch, bootDlg, confirming, state, c.computeBase, c.backendPref, c.slots, health, backends, baseWizardDismissed])
      const tabKey = (e, idx) => {
        let target = null
        if (e.key === 'ArrowRight') target = TABS[(idx + 1) % TABS.length]
        else if (e.key === 'ArrowLeft') target = TABS[(idx - 1 + TABS.length) % TABS.length]
        else if (e.key === 'Home') target = TABS[0]
        else if (e.key === 'End') target = TABS[TABS.length - 1]
        if (!target) return
        e.preventDefault()
        setTab(target.id)
        if (typeof document !== 'undefined') {
          const el = document.getElementById('dnp-tab-' + target.id)
          if (el && typeof el.focus === 'function') el.focus()
        }
      }

      const sharedCtx = {
        state, view, c, rt, s, slots, slotReadyCount, busy, conflict, pending, error,
        setError, setNotice,
        startBlockReason, stopBlockReason, visibleModes, currentBackend,
        startSelected, stopRuntime, refresh, refreshMultiSlots, requestSwitch,
        post, postQuiet, absorb, setModals, modals, multiSlots, taskCatalog,
        runtimeCategory, setRuntimeCategory,
        goto: (id) => { if (id) setTab(id) },
        apiBase, copyAddress, copyDiagReport, confirming, setConfirming, inference,
        modelPane, setModelPane, allModels, hubQuery, setHubQuery, hubFilter, setHubFilter, hubMirror, hubResults,
        localModelQuery, setLocalModelQuery, localModelFilter, setLocalModelFilter,
        logQuery, setLogQuery, logOnlyWarnErr, setLogOnlyWarnErr,
        hubSearching, searchHub, openHubRepo, updates, installRuntime,
        openInstallPicker, backends, strataUpdate: s.strataUpdate || null, autoTune: s.autoTune || null, tts: s.tts || null,
        settingsPane, setSettingsPane, settings, setSettings, editSetting, settingsDirty,
        saveSettings, resetSettings, bootStatus, setBootDlg,
        health, loadDetails, diagnostics, logs,
        choicesForBackend, pendingSwitch, confirmSwitch, cancelSwitch,
        installPicker, setInstallPicker, confirmInstallPicker, runtimeVariantList,
        hub, setHub, openHubRepo, hubDownload, resumeDownload, cancelDownload, hubBack, hubClose, bootDlg, confirmBootAction,
        wfDraft, setWfDraft, selectedWfId, setSelectedWfId,
        baseWizardDismissed, setBaseWizardDismissed,
      }

      return h('div', { className: 'nui-page dnp-v2', 'data-testid': 'dnp-page', 'aria-busy': pending ? 'true' : undefined },
        h('div', { className: 'hc-shell' },
          // PRTS 工业遥测状态条
          h('div', { className: 'hc-sys-strip', 'aria-hidden': 'true' },
            h('div', { className: 'hc-sys-strip-l' },
              h('span', { className: 'hc-sys-tag nui-mono' }, 'PRTS // DSH-NPU'),
              h('span', { className: 'hc-sys-hazard' }),
              h('span', { className: 'hc-sys-meta nui-mono' }, 'HEARTHCORE-04 · v' + VERSION)),
            h('div', { className: 'hc-sys-strip-r nui-mono' },
              h('span', { className: 'hc-sys-state' + (view.live ? ' is-live' : view.tone === 'err' ? ' is-err' : '') },
                view.live ? 'SYS.NOMINAL' : (view.tone === 'err' ? 'SYS.FAULT' : 'SYS.STANDBY')))),

          // 顶部一体式指挥栏
          h('header', { className: 'hc-topbar' },
            h('div', { className: 'hc-brand' },
              h('div', { className: 'hc-brand-badge' + (view.live ? ' is-live' : ''), 'aria-hidden': 'true' }, h(ChipIcon)),
              h('div', { className: 'hc-brand-meta' },
                h('div', { className: 'hc-brand-row' },
                  h('h1', { className: 'hc-brand-title' }, c.displayName || '燧心 · 本地推理'),
                  h('span', { className: 'hc-ver-chip' }, 'v' + VERSION)),
                h('span', { className: 'hc-brand-sub' }, 'dsh-npu // PRTS 本地 AI 推理指挥舱'))),
            h('div', { className: 'hc-topbar-right' },
              apiBase ? h('div', { className: 'hc-addr-chip', 'data-testid': 'dnp-api-url' },
                h(StatusDot, { tone: view.live ? 'ok' : 'idle', live: view.live }),
                h('code', null, apiBase),
                h(Btn, {
                  icon: copied ? 'check' : 'copy', iconOnly: true, kind: copied ? 'ok' : 'ghost', small: true,
                  title: copied ? '已复制' : '复制 OpenAI Base URL',
                  'data-testid': 'dnp-copy-api',
                  onClick: () => copyAddress(apiBase),
                })) : null,
              h(Pill, { tone: view.tone || 'idle', dot: true, 'data-testid': 'dnp-top-pill' },
                h('span', { 'data-testid': 'dnp-top-text' }, view.text)))),

          // 编号分段工业页签栏
          h('div', { className: 'hc-nav-bar' },
            h('nav', {
              className: 'hc-tabs', role: 'tablist', 'aria-label': '本地推理面板页签',
              onKeyDown: (e) => tabKey(e, TABS.findIndex((t2) => t2.id === tab)),
            },
            TABS.map((t2, idx) => h('button', {
              key: t2.id, type: 'button', role: 'tab', id: 'dnp-tab-' + t2.id, className: 'hc-tab',
              'aria-selected': tab === t2.id, 'aria-controls': 'dnp-panel-' + t2.id,
              tabIndex: tab === t2.id ? 0 : -1, 'data-testid': 'dnp-tab-' + t2.id,
              onClick: () => setTab(t2.id),
            },
            h('span', { className: 'hc-tab-num nui-mono', 'aria-hidden': 'true' }, String(idx + 1).padStart(2, '0')),
            h('span', { className: 'hc-tab-ico', 'aria-hidden': 'true' }, h(Icon, { name: tabIconOf(t2.id), size: 14 })),
            h('span', null, t2.label),
            navBadge(t2.id) ? h('span', { className: 'hc-tab-badge', 'data-warn': t2.id === 'diag' ? '1' : undefined, 'data-testid': 'dnp-tab-badge-' + t2.id }, navBadge(t2.id)) : null)))),

          // 全局提示横幅
          reconnecting && !readError ? h(Banner, { tone: 'warn', title: '连接暂时中断', testid: 'dnp-reconnecting' }, '正在自动重连本地推理服务…') : null,
          readError ? h(Banner, { tone: 'err', title: '读不到最新状态', testid: 'dnp-read-error' }, readError) : null,
          error ? h(Banner, { tone: 'err', title: '操作未完成', testid: 'dnp-error' }, error) : null,
          conflict ? h(Banner, { tone: 'err', title: '配置冲突（409）', testid: 'dnp-conflict', actions: h(Btn, { label: '立即刷新', kind: 'secondary', small: true, onClick: () => refresh(true) }) }, '配置已在其他窗口修改：请先刷新后再保存。') : null,
          pending ? h(Banner, { tone: slow ? 'warn' : 'info', title: pending + '中…', testid: 'dnp-notice' }, slow ? '首次加载大模型通常需要 60–90 秒，请勿重复点击。' : '正在与本地推理引擎通信…') : null,

          // 4 个主视图
          h('div', { id: 'dnp-panel-start', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'start', 'data-testid': 'dnp-panel-start' }, tab === 'start' ? renderOverviewView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-studio', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'studio', 'data-testid': 'dnp-panel-studio' }, tab === 'studio' ? renderStudioView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-models', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'models', 'data-testid': 'dnp-panel-models' }, tab === 'models' ? renderModelsView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-settings', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'settings', 'data-testid': 'dnp-panel-settings' }, tab === 'settings' ? renderSettingsView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-diag', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'diag', 'data-testid': 'dnp-panel-diag' }, tab === 'diag' ? renderDiagView(sharedCtx) : null)),

        h(Toast, { text: notice, onClose: () => setNotice('') }),
        renderV4Modals(sharedCtx))
    }

    /* -------------------------------------------------------- mounting --- */
    function ensureStyle() {
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      style.textContent = css
    }
    function makeErrorBoundary(Comp) {
      if (!React || typeof React.Component !== 'function') return Comp
      return class PanelErrorBoundary extends React.Component {
        constructor(props) { super(props); this.state = { err: null } }
        static getDerivedStateFromError(err) { return { err } }
        componentDidCatch(err) { try { console.error('[dsh-npu]', err) } catch {} }
        render() {
          if (this.state && this.state.err) {
            return h('div', { className: 'nui-page', style: { padding: 24 } },
              h('div', { className: 'hc-banner is-err', role: 'alert' },
                h('div', { className: 'hc-banner-body' },
                  h('div', { className: 'hc-banner-title' }, '面板渲染异常'),
                  h('div', { className: 'hc-banner-text' }, String((this.state.err && this.state.err.message) || this.state.err)),
                  h('div', { style: { marginTop: 10 } },
                    h('button', { type: 'button', className: 'hc-btn is-secondary is-sm', onClick: () => this.setState({ err: null }) }, '重新加载')))))
          }
          return h(Comp, this.props)
        }
      }
    }
    const SafePanelBody = makeErrorBoundary(PanelBody)
    function apply(ctx) {
      ensureStyle()
      const registerAll = () => {
        const stopPanel = ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({ ctx }) }, SafePanelBody)
        let stopEntry
        try {
          stopEntry = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 43, label: () => 'NPU' }, NpuSidebarGlyph)
        } catch (e) { stopPanel(); throw e }
        return () => { try { stopEntry() } finally { stopPanel() } }
      }
      const registerTrailing = () => {
        try {
          const stop = ctx.slots.register({ name: 'sidebar.panellist.trailing', id: PANEL_ID, order: 43 }, NpuSidebarTrailing)
          return () => { try { stop() } catch {} }
        } catch { return () => {} }
      }
      ctx.effect(() => {
        const stopMain = typeof ctx.slots.inject === 'function'
          ? ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', registerAll))
          : registerAll()
        const stopTrail = typeof ctx.slots.inject === 'function'
          ? ctx.slots.inject('sidebar.panellist.trailing', registerTrailing)
          : registerTrailing()
        return () => {
          try { stopTrail() } finally { stopMain() }
        }
      }, 'dsh-npu: 推理管理面板')
    }
    return { apply, inject: ['slots', 'layout'], name: 'dsh-npu', version: VERSION, theme: 'auto' }

  },
})
