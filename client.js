/**
 * dsh-npu 浏览器侧面板（燧心 · Hearthcore）· 1.9.0 · 清晰界面 2026-12-19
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
 * 本文件是面板的唯一源码：单文件、无构建步骤，改完由宿主按 client 入口直接加载。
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
    const VERSION = '1.9.132'
    const TABS = [
      { id: 'start', label: '概览', sub: '服务状态与模型' },
      { id: 'models', label: '模型', sub: '已配置模型、模型库与运行时' },
      { id: 'settings', label: '设置', sub: '服务接入、性能与运行环境' },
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
        id: 'memory', title: '显存与缓存', desc: '用更省的精度存 KV 缓存，换取能开更长的上下文。',
        items: [
          { key: 'cache-type-k', label: 'K 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: 'Key 的存储精度。q8_0 通常几乎无损且省一半显存。' },
          { key: 'cache-type-v', label: 'V 缓存类型', kind: 'select', options: ['', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl', 'f32'], hint: 'Value 的存储精度，和 K 保持一致最稳。' },
          { key: 'load-mode', label: '模型加载方式', kind: 'select', options: ['', 'auto', 'mmap', 'mlock', 'mmap+mlock', 'none', 'dio'], hint: 'mlock 防止模型被换出到磁盘（内存要够）。' },
          { key: 'parallel', label: '并行请求数', kind: 'number', placeholder: '自动', min: 1, max: 64, hint: '同时服务几个请求，多开会按倍数占用 KV 缓存。' },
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
          { key: 'no-context-shift', label: '关闭上下文移位', kind: 'select', options: ['', 'true', 'false'], hint: '上下文满时不再丢弃最早内容，而是停止生成。' },
          { key: 'cache-reuse', label: '缓存复用最小块', kind: 'number', placeholder: '0', min: 0, max: 65536, hint: '相近前缀复用 KV 缓存，加快多轮对话。' },
          { key: 'keep', label: '保留起始 token 数', kind: 'number', placeholder: '0', min: -1, max: 1048576, hint: '上下文移位时强制保留开头 N 个 token。' },
          { key: 'n-predict', label: '最大生成长度', kind: 'number', placeholder: '-1', min: -1, max: 1048576, hint: '-1 = 不限制。' },
          { key: 'prio', label: '进程优先级', kind: 'select', options: ['', '-1', '0', '1', '2', '3'], hint: 'low(-1) 到 realtime(3)，一般不动。' },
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
        id: 'strata-common', title: 'Strata 参数',
        desc: '传给 strata launch 的常用参数；其它选项可在「高级」里直接填写命令行。',
        items: [
          { key: 'ctx-size', label: '上下文长度', kind: 'number', placeholder: '8192', hint: '传给 strata launch --context；越大越吃显存。', min: 128, max: 1048576 },
          { key: 'parallel', label: '并行请求数', kind: 'number', placeholder: '自动', hint: '传给 strata launch --parallel（1–64）；同时服务的请求越多，占用显存越大。', min: 1, max: 64 },
          { key: 'thinking', label: '思考模式', kind: 'select', options: ['', 'on', 'off'], hint: '传给 strata launch --thinking；留空由引擎按模型默认决定。' },
        ],
      },
    ]
    /** 第三轮 UI-07：前端保存前按同一份参数表校验数值；越界不提交，给出明确错误（后端仍会再校验）。 */
    const NUMERIC_PARAM_LIMITS = new Map(
      [...PARAM_GROUPS, ...ADV_PARAM_GROUPS, ...STRATA_PARAM_GROUPS]
        .flatMap((g) => g.items)
        .filter((i) => i.kind === 'number' && (i.min != null || i.max != null))
        .map((i) => [i.key, { min: i.min, max: i.max }]),
    )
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
    const CONFIRM_ROUTES = ['runtime/remove', 'flm/migrate', 'model/delete', 'mods/tidy', 'slot/evict', 'startup-args/reset', 'updates/check', 'oga/setup/start', 'strata/install', 'strata/install-variant']
    const TOKEN_PLACEHOLDER = /^(?:[•*·xX\-\s]{4,}|已设置.*|留空.*|未设置.*)$/
    const SLOW_LOAD_MS = 12000
    const OVERLAY_MS = 20000

    /* ------------------------------------------------------------ CSS ---- */
    /* 前段：DSH 原生组件工具层（构建时内联；不含面板私有变量）。 */
    const TOOLKIT_CSS = String.raw`/* ============================================================================
 * dsh-native-toolkit.css · 「DSH 原版风格」面板工具层 v1.0.0
 *
 * 目标：给 DSH 插件面板（dsh-npu / dsh-disaster-recovery 同类）提供一套语义化
 *       class，外观 100% 由 DSH design-platform 的 --dsw-* token 决定。
 *
 * 铁律（verify-css.mjs 会逐条断言）：
 *   1. 只引用 token：任何颜色/圆角/字体都写成 var(--dsw-…)/var(--ds-…, 兜底)；
 *   2. 文件里出现的颜色字面量只允许出现在 var() 的第二参数（fallback）里；
 *   3. 不写 !important、不写 @media (prefers-color-scheme)、不写
 *      body[data-ds-dark-theme] 子选择器 —— 深浅色由 token 自己切；
 *   4. 不定义自己的 CSS 变量（--nui-* 之类），避免出现第二套"事实源"；
 *   5. 不用 emoji / 渐变 / 重阴影 / 品牌蓝紫；图标一律内联 SVG + currentColor。
 *
 * 挂载方式（面板侧）：
 *   const css = TOOLKIT_CSS  // 本文件内容，随插件一起打包
 *   <link rel="stylesheet" href=".../dsh-native-toolkit.css">  // 或用 <style> 注入
 *   前提：宿主已注入 design-platform token（body / body[data-ds-dark-theme]）。
 *
 * 版式来源：DSH Web 前端真实组件（_switch_1ik0f / _tag_brmue / _button_1rv3m /
 *   _tab_1p79o / _field_bjqpo）+ 同门插件 dsh-disaster-recovery 的 DSH 原生复刻。
 * 详细取值见同目录 DSH-NATIVE-SPEC.md。
 * ========================================================================== */

/* ───────────────────────────── 0. 页面骨架 ───────────────────────────── */

.nui-page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100%;
  max-height: 100dvh;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 20px 28px 56px;
  background: transparent;
  color: var(--dsw-alias-label-primary, #0f1115);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 14px;
  line-height: 22px;
  -webkit-font-smoothing: antialiased;
  overflow-wrap: anywhere;
}

.nui-page *,
.nui-page *::before,
.nui-page *::after {
  box-sizing: border-box;
}

/* 内容列：固定 860px 版心，页面再宽也只居中，不铺满 */
.nui-page > * {
  flex: none;
  width: 100%;
  max-width: 860px;
  margin-left: auto;
  margin-right: auto;
}

/**
 * 1.9.51 修**遮罩只盖中间一条、两侧漏光**（用户截图：一条竖条，两边露内容）。
 *
 * 根因是上面那条「版心」规则和浮层撞了：
 *   .nui-page > * 给**所有直接子元素**加了 max-width:860px + margin:auto，
 *   而 .dnp-modal-mask 正是 .nui-page 的直接子元素（弹窗挂在根节点末尾）。
 *   于是 position:fixed + inset:0 虽然把定位撑到了视口四边，
 *   宽度却被 max-width:860px 压住、又被 margin:auto 居中 ——
 *   结果就是一条 860px 宽的竖条，两侧完全没遮住。
 *
 * 修法：**浮层豁免版心规则**。
 * 用 .nui-page > .dnp-modal-mask（0,2,0）压过 .nui-page > *（0,1,0），
 * 否则同权重下后写的不一定赢。
 *
 * 为什么这里只列遮罩、不列 toast：
 *   .dnp-toast 自带 max-width:min(420px,…)（0,2,0，本来就压过版心规则），
 *   宽度被限住后 right:24px 定位是正常的。若把它也 max-width:none，
 *   反而会让它按 width:100% 从右侧反向撑出屏幕——所以不动它。
 */
.nui-page > .dnp-modal-mask {
  max-width: none;
  margin-left: 0;
  margin-right: 0;
}

/* 页头：左（图标 + 标题/副标题），右（状态徽标 / 动作） */
.nui-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.nui-head-main {
  display: flex;
  gap: 12px;
  min-width: 0;
}

/* 34×34 图标砖：中性底，不用品牌色，图标用 currentColor */
.nui-mark {
  flex: none;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-mark > svg {
  display: block;
  width: 16px;
  height: 16px;
}

.nui-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  letter-spacing: 0;
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c);
}

.nui-head-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
}

/* 页头右上状态徽标：发丝边药丸 + 状态点 */
.nui-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-secondary, #61666b);
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
}

/* 文本页签 + 选中下划线（横贯的 .5px 发丝底线） */
.nui-tabs {
  display: flex;
  align-items: stretch;
  gap: 22px;
  margin: 12px 0 16px;
  border-bottom: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  overflow-x: auto;
  scrollbar-width: none;
}

.nui-tabs::-webkit-scrollbar {
  display: none;
}

.nui-tab {
  appearance: none;
  flex: none;
  margin-bottom: -.5px;
  padding: 0 1px 9px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #81858c);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease),
    border-color var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease);
}

.nui-tab:hover {
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-tab[aria-selected="true"],
.nui-tab.is-active {
  color: var(--dsw-alias-label-primary, #0f1115);
  font-weight: 500;
  border-bottom-color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-tab:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #4176e6);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs, 4px);
}

/* 页签面板容器 */
.nui-body {
  display: block;
  margin: 0;
  padding: 0;
}

/* 页脚：左侧品牌/版本（中性色，不用琥珀色品牌位），右侧说明 */
.nui-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: auto;
  padding: 14px 2px 0;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-caption, #adb2b8);
}

.nui-footer > * {
  min-width: 0;
}

/* ───────────────────────────── 1. 卡片 ───────────────────────────── */

.nui-card {
  position: relative;
  margin: 0;
  border: .5px solid var(--dsw-alias-settings-card-stroke, rgba(0, 0, 0, .16));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-settings-card-fill, #fff);
  color: var(--dsw-alias-label-primary, #0f1115);
  overflow: hidden;
}

.nui-card-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 15px 16px 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-card-body {
  padding: 8px 16px 15px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #61666b);
}

/* 没有 .nui-card-head 时，正文自己撑出上下内边距 */
.nui-card-body:first-child {
  padding-top: 15px;
}

/* 卡片内首行不重复 draw 上边线 */
.nui-card > .nui-rows:first-child {
  border-top: 0;
}

/* 可点击卡片（设置九宫格）：hover 用 token 交互底，不换色相 */
.nui-card.is-click {
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease);
}

.nui-card.is-click:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
}

.nui-card.is-click:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #4176e6);
  outline-offset: 2px;
}

/* 卡片右上「>」指示：用边框画，不用图标字体 */
.nui-card-go {
  margin-left: auto;
  flex: none;
  width: 7px;
  height: 7px;
  border-right: 1.5px solid var(--dsw-alias-label-tertiary, #81858c);
  border-bottom: 1.5px solid var(--dsw-alias-label-tertiary, #81858c);
  transform: rotate(-45deg);
}

/* 两栏卡片网格（设置页）：>=980 两栏，<760 单列 */
.nui-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 16px;
}

.nui-span-2 {
  grid-column: 1 / -1;
}

/* ───────────────────────────── 2. 分区 / 整宽行 ───────────────────────────── */

.nui-sect {
  margin-top: 26px;
}

.nui-sect:first-child {
  margin-top: 0;
}

.nui-sect-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 22px;
  flex-wrap: wrap;
}

.nui-sect-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-sect-side {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c);
}

/* 整宽行组：容器只画顶线，行画底线（DSH 设置页的真实形态） */
.nui-rows {
  margin-top: 2px;
  border-top: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
}

.nui-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 14px 0;
  border-bottom: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  min-width: 0;
}

.nui-row:last-child {
  border-bottom: 0;
}

.nui-row-main {
  flex: 1;
  min-width: 0;
}

.nui-row-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-row-desc {
  margin-top: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c);
}

.nui-row-note {
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #81858c);
}

.nui-row-ctl {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

/* 表单型行：控件落到下一行，左对齐 */
.nui-row.is-stack {
  align-items: flex-start;
}

.nui-row.is-stack .nui-row-ctl {
  padding-top: 2px;
  justify-content: flex-start;
}

/* 行内一组控件（标签 + 输入 + 按钮） */
.nui-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.nui-label {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #81858c);
  white-space: nowrap;
}

/* ───────────────────────────── 3. 按钮 ───────────────────────────── */

.nui-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  margin: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, #0f1115);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: background var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease),
    color var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease),
    opacity var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease);
}

.nui-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
}

.nui-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, rgba(38, 49, 72, .1));
}

.nui-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #4176e6);
  outline-offset: 2px;
}

.nui-btn:disabled,
.nui-btn[aria-disabled="true"] {
  opacity: .45;
  cursor: default;
}

.nui-btn > svg {
  display: block;
  width: 16px;
  height: 16px;
  flex: none;
}

/* 主按钮 = DSH 的「黑白对比色」按钮，不是彩色品牌按钮 */
.nui-btn.primary {
  padding: 0 12px;
  background: var(--dsw-alias-button-primary-fill, #0f1115);
  color: var(--dsw-alias-label-primary-foreground, #fff);
  font-weight: 500;
}

.nui-btn.primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, #43454a);
}

.nui-btn.primary:active:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, #43454a);
}

.nui-btn.primary:disabled {
  background: var(--dsw-alias-button-primary-dimmed, #ebeef2);
  color: var(--dsw-alias-label-primary-foreground, #fff);
  opacity: 1;
}

/* 次按钮 = 发丝描边幽灵按钮（DSH outline 形态） */
.nui-btn.secondary {
  border: .5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, .12));
  background: transparent;
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-btn.secondary:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
  border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
}

/* 幽灵按钮 = 无边框纯文字，次一级 */
.nui-btn.ghost {
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-btn.ghost:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
  color: var(--dsw-alias-label-primary, #0f1115);
}

/* 危险按钮：文字用 error token，hover 用 DSH 自带的 danger 交互底 */
.nui-btn.danger {
  color: var(--dsw-alias-state-error-primary, #ec1313);
}

.nui-btn.danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(236, 19, 19, .05));
}

/* 小号按钮：12/18，高度 24 */
.nui-btn.sm {
  height: 24px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-xs, 4px);
  font-size: 12px;
  line-height: 18px;
}

/* 纯图标按钮 */
.nui-btn.icon {
  width: 28px;
  padding: 0;
}

.nui-btn.icon.sm {
  width: 24px;
  padding: 0;
}

/* loading：左侧 12px 转圈，文字由业务侧改成「处理中…」 */
.nui-btn.is-loading::before {
  content: "";
  flex: none;
  width: 12px;
  height: 12px;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: nui-rot .7s linear infinite;
}

/* 独立的小转圈（非按钮内） */
.nui-spin {
  display: inline-block;
  width: 12px;
  height: 12px;
  flex: none;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: nui-rot .7s linear infinite;
}

@keyframes nui-rot {
  to {
    transform: rotate(360deg);
  }
}

/* ───────────────────────────── 4. 开关（36×20 + 16px 圆钮） ───────────────────────────── */

.nui-switch {
  position: relative;
  flex: none;
  box-sizing: border-box;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(0, 0, 0, .12));
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast, .1s) var(--ds-ease-in-out, ease);
}

.nui-switch::after {
  content: "";
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #fff);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary, #0f1115) 18%, transparent);
  transition: transform var(--ds-transition-duration-fast, .12s) var(--ds-ease-in-out, ease);
}

/* 选中：轨道用 label-primary（浅色主题=近黑，深色主题=近白），圆钮用前景反色 */
.nui-switch[aria-checked="true"],
.nui-switch.on {
  background: var(--dsw-alias-label-primary, #0f1115);
}

.nui-switch[aria-checked="true"]::after,
.nui-switch.on::after {
  background: var(--dsw-alias-label-primary-foreground, #fff);
  transform: translateX(16px);
}

.nui-switch:hover:not(:disabled) {
  background: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
}

.nui-switch[aria-checked="true"]:hover:not(:disabled),
.nui-switch.on:hover:not(:disabled) {
  background: var(--dsw-alias-label-primary, #0f1115);
  opacity: .88;
}

.nui-switch:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #4176e6);
  outline-offset: 2px;
}

.nui-switch:disabled {
  opacity: .5;
  cursor: default;
}

/* ───────────────────────────── 5. 输入框 / 下拉框 ───────────────────────────── */

.nui-input,
.nui-select {
  box-sizing: border-box;
  height: 30px;
  min-width: 0;
  padding: 0 10px;
  border: .5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, .12));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-primary, #0f1115);
  font-family: inherit;
  font-size: 13px;
  line-height: 18px;
  transition: border-color var(--ds-transition-duration-fast, .1s) ease,
    box-shadow var(--ds-transition-duration-fast, .1s) ease;
}

.nui-input::placeholder {
  color: var(--dsw-alias-label-tertiary, #81858c);
}

.nui-input:hover:not(:disabled),
.nui-select:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
}

.nui-input:focus,
.nui-select:focus {
  outline: none;
  border-color: var(--dsw-focus-ring-color, #4176e6);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-focus-ring-color, #4176e6) 18%, transparent);
}

.nui-input:disabled,
.nui-select:disabled {
  opacity: .5;
  cursor: default;
}

/* 下拉框：原生箭头去掉，用包一层 .nui-select-wrap + 边框画的 chevron */
.nui-select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 26px;
  cursor: pointer;
}

.nui-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}

/* 1.9.2：GPU 绑定行的下拉框定宽。
 * 之前这几个框是 inline-flex 按内容自适应，于是「自动」（两字）和
 * 「Vulkan0 · AMD Radeon RX 9070 XT (16304 MiB, ...)」宽度差一大截，
 * 三行摆在一起参差不齐。定宽后三行右对齐、宽度一致。
 * 只加在设备绑定行（.dnp-device-select-wrap），不影响其它 .nui-select。
 * 1.9.5：选项会带 ECC 后缀（「NVIDIA Tesla T10 16G · ECC ON」），
 * 220px 会截断，放宽到 260px。 */
.dnp-device-select-wrap {
  display: inline-flex;
  width: 260px;
  flex: 0 0 auto;
}

.dnp-device-select-wrap .nui-select {
  width: 100%;
}

.nui-select-wrap::after {
  content: "";
  position: absolute;
  right: 11px;
  top: 50%;
  width: 6px;
  height: 6px;
  margin-top: -5px;
  border-right: 1.2px solid var(--dsw-alias-label-tertiary, #81858c);
  border-bottom: 1.2px solid var(--dsw-alias-label-tertiary, #81858c);
  transform: rotate(45deg);
  pointer-events: none;
}

/* 尺寸修饰：宽输入 / 数字输入 */
.nui-input.is-wide {
  width: min(100%, 420px);
}

.nui-input.is-num {
  width: 120px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.nui-input.is-mini {
  width: 84px;
}

/* ───────────────────────────── 6. 徽标 Tag ───────────────────────────── */

.nui-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 8px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-secondary, #61666b);
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
}

/* 四种语义色：底色 = 状态色 10~12% 混底，文字 = 状态色本身（DSH 真实实现） */
.nui-tag.ok {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #22c55e);
}

.nui-tag.warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  color: var(--dsw-alias-state-warn-label, #dd8629);
}

.nui-tag.err {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #ec1313);
}

.nui-tag.info {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #4176e6);
}

/* 中性/描边标签：无底色，只留 .5px 发丝圈 */
.nui-tag.neutral {
  background: transparent;
  box-shadow: inset 0 0 0 .5px var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
  color: var(--dsw-alias-label-tertiary, #81858c);
  font-weight: 400;
}

/* ───────────────────────────── 7. 状态点 ───────────────────────────── */

.nui-dot {
  display: inline-block;
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, #adb2b8);
}

.nui-dot.ok {
  background: var(--dsw-alias-state-success-primary, #22c55e);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 16%, transparent);
}

.nui-dot.warn {
  background: var(--dsw-alias-state-warn-primary, #f59e0b);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
}

.nui-dot.err {
  background: var(--dsw-alias-state-error-primary, #ec1313);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 18%, transparent);
}

.nui-dot.idle {
  background: var(--dsw-alias-state-idle-primary, #d4d4d4);
  box-shadow: none;
}

/* 运行中：呼吸圈（唯一允许的"动效"，2.4s，低对比） */
.nui-dot.is-live::after {
  content: "";
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  box-sizing: border-box;
  animation: nui-pulse 2.4s ease-out infinite;
}

@keyframes nui-pulse {
  0% {
    opacity: .8;
    transform: scale(.6);
  }

  70%,
  100% {
    opacity: 0;
    transform: scale(1.5);
  }
}

/* ─────────────────── 7.5 运行进度灯带（1.9.17） ───────────────────
   用户要求：启动推理后状态灯显示当前进度——加载框架什么颜色、加载模型什么颜色、
   开始运行什么颜色、停止后熄灭、异常什么颜色。
   只用 --dsw-* token，不自造颜色变量（主题纪律有测试盯着）。 */
.dnp-lamp {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.dnp-lamp-track {
  display: flex;
  flex: 1;
  gap: 4px;
  min-width: 0;
}

.dnp-lamp-seg {
  flex: 1;
  height: 4px;
  border-radius: 2px;
  /* 熄灭态：一条淡淡的轨道，表示"这一刻什么都没有在跑" */
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, .18));
  transition: background-color .25s ease;
}

/* 框架阶段（浅蓝） */
.dnp-lamp-seg.is-on.info {
  background: var(--dsw-alias-state-business-primary, #4176e6);
}

/* 就绪（绿） */
.dnp-lamp-seg.is-on.ok {
  background: var(--dsw-alias-state-success-primary, #22c55e);
}

/* 异常（红）：整条转红，一眼看出不是"没在跑"而是"跑挂了" */
.dnp-lamp.is-error .dnp-lamp-seg,
.dnp-lamp.is-error .dnp-lamp-seg.is-fail {
  background: var(--dsw-alias-state-error-primary, #ec1313);
}

/* 停止中：整条降透明度，表示正在收回 */
.dnp-lamp.is-stopping .dnp-lamp-seg {
  opacity: .45;
}

/* 当前进行中的那一段呼吸，避免看起来像卡死 */
.dnp-lamp-seg.is-active {
  animation: dnp-lamp-breathe 1.6s ease-in-out infinite;
}

@keyframes dnp-lamp-breathe {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: .42;
  }
}

.dnp-lamp-text {
  flex: none;
  font-size: 12px;
  color: var(--dsw-alias-label-caption, #adb2b8);
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dnp-lamp-text:empty {
  display: none;
}

/* ─────────────────── 7.6 统一调用表（1.9.21） ───────────────────
 *
 * 设计变更背景：旧版把「单模型」和「多模型」做成两套入口——
 *   顶部推理框架下拉选单模型，「多模型同时推理」卡片管分流表。
 * 但两者在后端是同一套槽位机制（activeSlots 只按 backend 过滤），
 * 造出「模式」这个概念纯属 UI 自找的复杂度，用户看不懂两张卡的关系。
 *
 * 现在合成一张表：配 1 行就是单模型，配 N 行就是多模型。
 * 这张表既是「当前服务的模型清单」，也是「插件该往 model 字段填什么」的答案。
 */

/* 顶部入口条：端点 + 框架 + 并行上限 */
.dnp-inlet {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
  padding: 10px 12px;
  margin: 4px 0 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
}

.dnp-inlet-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.dnp-inlet-label {
  font-size: 11px;
  letter-spacing: .02em;
  color: var(--dsw-alias-label-caption, #adb2b8);
}

/* 端点地址要能一键复制，等宽字体 + 允许横向滚 */
.dnp-inlet-value {
  font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 调用表主体 */
.dnp-calltable {
  display: flex;
  flex-direction: column;
  margin: 6px 0 4px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .16));
  overflow: hidden;
}

/**
 * 1.9.55：列对齐重做（用户要求「对齐项和下属的文字」）。
 *
 * 上一版的列宽是：
 *   16px minmax(96px,1.1fr) 72px minmax(120px,1.6fr) 88px minmax(64px,.7fr) auto
 *
 * 问题出在最后一列的 auto：表头最后是空 span（宽 0），行里是「移除」按钮（宽 46px）。
 * 而前面几列用 fr 分配剩余空间 —— 两行的剩余空间不同，同一个 fr 被拉伸的比例就不同，
 * 于是**每一列都比表头右移一点，越往右偏得越多**。浏览器实测：
 *
 *   表头 grid: 16px | 185.7 | 72 | 270.1 | 88 | 118.2 | 0
 *   数据 grid: 16px | 170.8 | 72 | 248.5 | 88 | 108.7 | 46
 *   → 「用途」列差 12px、「状态」列差 32px、「上下文」列差 37px
 *
 * 修法有两条，都做了：
 *   ① **最后一列给固定宽度**（72px），表头与行的固定列总和一致，fr 才有相同基准；
 *   ② 把可伸缩列从 minmax(96px,1.1fr) 改成 minmax(0,fr) ——
 *      下限写死会让内容撑不动时仍然占住最小值，配合 fr 又放大误差。
 *
 * 另外两条对齐细节：
 *   - 表头与行用**同一套 padding / gap**（同一条规则里定义，不可能漂移）；
 *   - 行内 .dnp-actions 要清掉外层 margin-top:12px，否则「移除」会比同行文字低 12px。
 */
.dnp-calltable-head,
.dnp-calltable-row {
  display: grid;
  /* 1.9.76：用途列 84px → 132px（要放「用途名 + 能力胶囊」两行）；模型列相应让出一点 */
  /* 1.9.127：上下文列加宽，容纳「上下文 + 可点击的空闲 CD（分钟）」两行 */
  grid-template-columns: 14px minmax(0, 1.05fr) 156px minmax(0, 1.35fr) 76px 112px 72px;
  align-items: center;
  gap: 12px;
  padding: 9px 12px;
  min-width: 0;
}

.dnp-calltable-head {
  font-size: 11px;
  line-height: 16px;
  letter-spacing: .02em;
  color: var(--dsw-alias-label-caption, #adb2b8);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .16));
}

/* 表头文字与单元格基线一致：都从列起点开始，不额外缩进 */
.dnp-calltable-head > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/**
 * 1.9.55：「调用名」表头要跟下方 chip 的**文字**对齐，而不是 chip 边框。
 *
 * 行里调用名是个带 6px 内边距的小药丸（.dnp-callid），文字起点比列起点右移 6px。
 * 表头若从列起点开始，就会比 chip 里的字左 6px —— 一眼能看出没对齐。
 * 给这一格补同样的 6px，两处文字就落在同一条竖线上。
 */
.dnp-calltable-head > span:nth-child(2) {
  padding-left: 6px;
}

.dnp-calltable-row {
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .1));
  font-size: 13px;
  line-height: 20px;
}

.dnp-calltable-row:last-child {
  border-bottom: none;
}

/* 不属于当前框架的行：弱化但不隐藏（用户需要看到它存在、以及为什么没生效） */
.dnp-calltable-row[data-off-backend] {
  opacity: .55;
}



/* 调用名——插件唯一需要知道的东西，给足视觉权重 */
.dnp-callid {
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 12px;
  line-height: 18px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  justify-self: start;
  max-width: 100%;
}

/**
 * 模型名：长文件名靠省略号收敛，不允许撑破列宽。
 *
 * 1.9.55：右侧留 2px —— text-overflow 的省略号是画在内容框右边缘内的，
 * 紧贴列边界时省略号和下一列文字几乎叠在一起，看起来像「模型名粘着状态」。
 */
.dnp-calltable-model {
  min-width: 0;
  padding-right: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 状态 / 上下文：次要信息，统一字号与颜色，保证两列视觉一致 */
.dnp-calltable-state {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-caption, #adb2b8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 1.9.127：上下文 + 空闲 CD 单元格；CD 用可点击小胶囊打开设置窗口（分钟） */
.dnp-calltable-state.dnp-calltable-ctx {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  overflow: visible;
  white-space: normal;
}
.dnp-idle-chip {
  display: inline-flex; align-items: center; gap: 3px;
  margin: 0; padding: 0 6px; height: 18px;
  border: .5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10));
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform, rgba(127,127,127,.06));
  color: var(--dsw-alias-label-secondary, #61666b);
  font: inherit; font-size: 11px; line-height: 16px;
  cursor: pointer; white-space: nowrap;
}
.dnp-idle-chip:hover {
  color: var(--dsw-alias-label-primary, #0f1115);
  border-color: var(--dsw-alias-border-l1, rgba(0,0,0,.18));
}
.dnp-idle-hint { margin: 8px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
.dnp-idle-error { margin: 8px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary, #ec1313); }
.dnp-idle-field { display: block; margin-top: 12px; }
.dnp-idle-field > .nui-row-title { display: block; margin-bottom: 6px; }
/* 1.9.128：宽屏左栏里的推理运行时卡片 —— 行纵向排，按钮左对齐换行，避免 ctl 挤压描述 */
.nui-page [data-testid="dnp-runtimes-card"] .nui-row { row-gap: 6px; }
.nui-page [data-testid="dnp-runtimes-card"] .nui-row-ctl { justify-content: flex-start; }

/* 用途标注：与模型名同字号，但次要一档颜色 */
/**
 * 1.9.76：用途列要放得下「用途名 + 能力胶囊 + 入口」三样东西。
 *
 * 原来这里是 nowrap + overflow:hidden：胶囊一多就被裁成「图片… 语音… 改」这种残片
 * （实测截图确认）。现在改成**可换行**，并靠 .dnp-role-extra 的 flex-basis:100%
 * 强制胶囊整行换行——这样用途名与右侧入口能挤在同一行，胶囊在下一行铺开。
 * 列宽也从 84px 放宽到 156px：84px 连「多模态识别」都放不下。
 */
.dnp-calltable-role {
  font-size: 13px;
  line-height: 20px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
  min-width: 0;
}

/* 1.9.32：统一入口说明行（取代原「按端点分三档」的 tabs） */
.dnp-mm-base {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 2px 0 10px;
  font-size: 12px;
}

.dnp-mm-base code {
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
}

/* 1.9.23：改名行（把主槽位的模型名改成用途名） */
.dnp-rename-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding: 10px 12px;
  margin: 6px 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
}

.dnp-rename-row .dnp-mm-field {
  flex: 1 1 220px;
}

/* 插件接入指引 */
.dnp-plugin-hint {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  margin-top: 12px;
  border-radius: 8px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
}

.dnp-plugin-hint-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  min-width: 0;
  flex-wrap: wrap;
}

.dnp-plugin-hint-row code {
  font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
}

@media (max-width: 720px) {

  /* 窄屏：表格退化成两行式，避免每列都挤成省略号 */
  .dnp-calltable-head {
    display: none;
  }

  /**
   * 1.9.55：列数从 7 列变窄屏 4 列。
   *
   * 布局意图：圆点 + 调用名 + 操作按钮一行；
   * 用途/模型/状态/上下文 折到第二行（span 2 / -1 跨满）。
   * 原来只处理了 model 一列，其余几列会挤进第一行把调用名压没。
   */
  .dnp-calltable-row {
    grid-template-columns: 14px minmax(0, 1fr) auto;
    row-gap: 6px;
    align-items: start;
  }

  .dnp-calltable-role,
  .dnp-calltable-model {
    grid-column: 2 / -1;
  }

  .dnp-calltable-state {
    grid-column: 2 / 3;
  }
  .dnp-calltable-state.dnp-calltable-ctx {
    grid-column: 2 / -1;
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  .dnp-calltable-row .dnp-actions {
    grid-column: 3 / 4;
    grid-row: 1 / 2;
  }
}

/* 旧版多模型卡的样式保留给历史 DOM（面板热更新时可能还在页面上），
   新代码不再生成这些节点，下一版可删。 */
.dnp-slots {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 4px 0 10px;
}

.dnp-slot-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  min-width: 0;
}

.dnp-slot-row:last-child {
  border-bottom: none;
}

.dnp-slot-role {
  flex: none;
}

.dnp-slot-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.dnp-slot-callas code {
  font-size: 12px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
}

.dnp-slot-meta {
  flex: 1;
  text-align: right;
  font-size: 12px;
  color: var(--dsw-alias-label-caption, #adb2b8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dnp-mm-add {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}

.dnp-mm-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.dnp-mm-field .nui-row-title {
  font-size: 12px;
  color: var(--dsw-alias-label-caption, #adb2b8);
}

/* ───────────────────────────── 8. 提示条 ───────────────────────────── */

.nui-note {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border: .5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-note-main {
  flex: 1;
  min-width: 0;
}

/* 同类提示条相邻时自动留 8px，不需要业务侧写行内 margin */
.nui-note + .nui-note {
  margin-top: 8px;
}

.nui-note-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-note > svg {
  display: block;
  width: 16px;
  height: 16px;
  flex: none;
  margin-top: 1px;
}

/* 三色语义条：描边 = 状态色 42% + 发丝，底色 = 状态色 9% */
.nui-note.ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 42%, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 9%, transparent);
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-note.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 42%, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent);
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-note.err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 46%, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 9%, transparent);
  color: var(--dsw-alias-label-primary, #0f1115);
}

.nui-note.ok > svg {
  color: var(--dsw-alias-state-success-primary, #22c55e);
}

.nui-note.warn > svg {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
}

.nui-note.err > svg {
  color: var(--dsw-alias-state-error-primary, #ec1313);
}

/* ───────────────────────────── 9. 空状态 ───────────────────────────── */

.nui-empty {
  padding: 20px 16px;
  border-radius: var(--dsw-radius-sm, 8px);
  text-align: center;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c);
}

.nui-empty b {
  display: block;
  margin-bottom: 3px;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #61666b);
}

/* 虚线框版（"还没有数据"的区块） */
.nui-empty.is-box {
  border: .5px dashed var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
  border-radius: var(--dsw-radius-md, 12px);
}

/* ───────────────────────────── 10. 进度条 ───────────────────────────── */

.nui-progress {
  position: relative;
  height: 4px;
  margin: 8px 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, .04));
  overflow: hidden;
}

.nui-progress > i {
  display: block;
  height: 100%;
  width: 0;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #4176e6);
  transition: width var(--ds-transition-duration, .2s) var(--ds-ease-in-out, ease);
}

/* 总量未知（indeterminate）：定宽滑片，绝不假 0% */
.nui-progress.is-indet > i {
  width: 38%;
  animation: nui-slide 1.2s ease-in-out infinite;
}

@keyframes nui-slide {
  from {
    transform: translateX(-100%);
  }

  to {
    transform: translateX(320%);
  }
}

/* ───────────────────────────── 11. 文本工具 ───────────────────────────── */

.nui-mono {
  font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
  font-size: 11.5px;
  line-height: 17px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.nui-muted {
  color: var(--dsw-alias-label-secondary, #61666b);
}

.nui-caption {
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-caption, #adb2b8);
}

.nui-spacer {
  flex: 1 1 auto;
  min-width: 0;
}

.nui-num {
  font-variant-numeric: tabular-nums;
}

/* 行内语义文字（错误/成功/警告一句话），替代旧面板的 .dnp-err / .dnp-note */
.nui-err {
  color: var(--dsw-alias-state-error-primary, #ec1313);
}

.nui-ok {
  color: var(--dsw-alias-state-success-primary, #22c55e);
}

.nui-warn {
  color: var(--dsw-alias-state-warn-label, #dd8629);
}

/* ───────────────────────────── 12. 响应式 ───────────────────────────── */

/* 980 及以下：版心收窄，行距/间距收紧，仍两栏 */
@media (max-width: 980px) {
  .nui-page {
    padding: 18px 20px 48px;
  }

  .nui-head {
    gap: 12px;
  }

  .nui-row {
    gap: 16px;
  }

  .nui-tabs {
    gap: 18px;
  }

  .nui-grid {
    gap: 10px;
  }
}

/* 760 以下：单列堆叠，行改成上下结构，绝不横向滚动 */
@media (max-width: 760px) {
  .nui-page {
    padding: 16px 16px 40px;
  }

  .nui-grid {
    grid-template-columns: 1fr;
  }

  .nui-grid > .nui-span-2 {
    grid-column: auto;
  }

  .nui-head {
    flex-wrap: wrap;
  }

  .nui-head-actions {
    padding-top: 0;
    margin-left: auto;
  }

  .nui-row {
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 8px;
  }

  .nui-row-ctl {
    margin-left: auto;
  }

  .nui-input.is-wide {
    width: 100%;
  }

  .nui-input.is-num {
    width: 104px;
  }

  .nui-footer {
    flex-wrap: wrap;
    gap: 4px;
  }
}

/* 560 以下：极窄面板，动作条占满一行 */
@media (max-width: 560px) {
  .nui-row-ctl {
    width: 100%;
    justify-content: flex-start;
  }

  .nui-head-actions {
    width: 100%;
    margin-left: 0;
  }

  .nui-inline {
    width: 100%;
  }
}

/* 降级动效（无 !important：靠书写顺序覆盖同权重规则） */
@media (prefers-reduced-motion: reduce) {
  .nui-page,
  .nui-page *,
  .nui-page *::before,
  .nui-page *::after {
    animation-duration: .001ms;
    transition-duration: .001ms;
  }
}
`
    /* 后段：本面板自己的版式补充，同样只用 --dsw-* token。 */
    const V2_CSS = String.raw`
/* ══════════════════════════════════════════════════════════════════════
   dsh-npu · 2.0 清晰界面（clear-first）

   旧控制台皮肤的覆盖层：保留旧样式给尚未迁走的对话框/弹层使用，
   新页面只使用正常字号、系统字体与留白，术语和入口按用户任务重排。
   颜色/圆角仍然只来自宿主 --dsw-* token；不定义私有变量，不写 !important。
   ══════════════════════════════════════════════════════════════════════ */

.nui-page.dnp-v2{
  padding:0 24px 56px;
  background-color:transparent;
  background-image:none;
  background-size:auto;
  background-position:initial;
  color:var(--dsw-alias-label-primary,#0f1115);
  font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif);
  font-size:14px;
  line-height:1.55;
}
.nui-page.dnp-v2 > .dnp-shell{
  width:100%;
  max-width:960px;
  margin-left:auto;
  margin-right:auto;
  padding-top:20px;
  display:flex;
  flex-direction:column;
  flex:0 0 auto;
  min-width:0;
}

/* ── 顶栏与导航 ─────────────────────────────────────────────── */
.dnp-v2 .dnp-appbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;min-width:0}
.dnp-v2 .dnp-brand{display:flex;align-items:center;gap:12px;min-width:0}
.dnp-v2 .dnp-brand-icon{width:38px;height:38px;border-radius:11px;display:grid;place-items:center;flex:none;
  background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-brand-icon svg{width:22px;height:22px;display:block}
.dnp-v2 .dnp-appbar-title{margin:0;font-size:17px;line-height:24px;font-weight:600;letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-appbar-version{display:block;margin-top:1px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-appbar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}

.dnp-v2 .dnp-status-pill{display:inline-flex;align-items:center;gap:7px;min-height:28px;padding:0 11px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dnp-v2 .dnp-status-pill[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--dsw-alias-bg-layer-1))}
.dnp-v2 .dnp-status-pill[data-tone="warn"]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,var(--dsw-alias-bg-layer-1))}
.dnp-v2 .dnp-status-pill[data-tone="fail"],.dnp-v2 .dnp-status-pill[data-tone="err"]{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1))}

.dnp-v2 .dnp-tabs{display:flex;align-items:center;gap:2px;flex-wrap:wrap;margin-top:18px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.dnp-v2 .dnp-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-tertiary);
  display:inline-flex;align-items:center;gap:7px;margin-bottom:-1px;padding:10px 13px 9px;border-radius:8px 8px 0 0;font:inherit;font-size:13.5px;font-weight:500;cursor:pointer;transition:background .15s ease,color .15s ease}
.dnp-v2 .dnp-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnp-v2 .dnp-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.dnp-v2 .dnp-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:-2px}
.dnp-v2 .dnp-tab-badge{display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:19px;padding:0 5px;border-radius:999px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:1;white-space:nowrap}
.dnp-v2 .dnp-tab-badge[data-warn="1"]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,var(--dsw-alias-bg-layer-1))}

/* ── 主内容与分组选项 ─────────────────────────────────────── */
.dnp-v2 .dnp-views{display:flex;flex-direction:column;gap:0;min-height:0}
.dnp-v2 .dnp-view{display:flex;flex-direction:column;gap:18px;min-height:0}
.dnp-v2 .dnp-screen{display:flex;flex-direction:column;gap:22px;padding-top:20px;min-width:0}
.dnp-v2 .dnp-subnav-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:18px;min-width:0}
.dnp-v2 .dnp-subnav{display:inline-flex;align-items:center;gap:3px;flex-wrap:wrap;align-self:flex-start;margin-top:0;padding:4px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:11px;background:var(--dsw-alias-bg-layer-2);max-width:100%}
.dnp-v2 .dnp-subnav-btn{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;
  display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:8px;cursor:pointer;white-space:nowrap}
.dnp-v2 .dnp-subnav-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnp-v2 .dnp-subnav-btn[aria-pressed="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);box-shadow:var(--dsw-shadow-lv1)}
.dnp-v2 .dnp-subnav-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:1px}
.dnp-v2 .dnp-subnav-count{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-settings-dirty{font-size:12px;color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.dnp-v2 .dnp-section-heading{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;min-width:0}
.dnp-v2 .dnp-slot>.dnp-slot-conn{display:none}
.dnp-v2 details.dnp-plugin-fold>summary{display:flex;align-items:center;gap:6px;list-style:none;cursor:pointer}
.dnp-v2 details.dnp-plugin-fold>summary::-webkit-details-marker{display:none}
.dnp-v2 details.dnp-plugin-fold>summary::after{content:'';margin-left:auto;width:6px;height:6px;flex:none;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(45deg)}
.dnp-v2 details.dnp-plugin-fold[open]>summary::after{transform:rotate(-135deg)}

/* ── 服务主卡片（概览） ───────────────────────────────────── */
.dnp-v2 .dnp-hero-card{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg,16px);padding:22px 24px 20px;min-width:0}
.dnp-v2 .dnp-hero{display:flex;flex-direction:column;align-items:stretch;gap:0;min-width:0}
.dnp-v2 .dnp-hero-top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-height:24px}
.dnp-v2 .dnp-hero .dnp-lamp{margin:0;flex:none}
.dnp-v2 .dnp-hero .dnp-lamp-track{width:64px;height:4px;border-radius:999px;overflow:hidden;display:flex;gap:2px;background:transparent}
.dnp-v2 .dnp-hero .dnp-lamp-seg{border-radius:999px;min-width:0;height:4px}
.dnp-v2 .dnp-hero-title{margin:10px 0 0;font-size:24px;line-height:1.3;font-weight:600;letter-spacing:-.02em;color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-hero-desc{margin:6px 0 0;max-width:64ch;font-size:13.5px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.dnp-v2 .dnp-hero-actions{margin-top:18px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dnp-v2 .dnp-hero-actions .nui-btn{min-height:36px;padding-left:15px;padding-right:15px;font-size:13.5px}
.dnp-v2 .dnp-hero-facts{display:flex;align-items:flex-start;flex-wrap:wrap;gap:8px 28px;margin-top:16px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}
.dnp-v2 .dnp-fact{display:flex;flex-direction:column;gap:2px;min-width:0}
.dnp-v2 .dnp-fact-label{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-fact-value{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dnp-v2 .dnp-hero-card .dnp-reason{margin-top:8px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}

/* ── 普通说明条与基础排版覆盖 ─────────────────────────────── */
.dnp-v2 .nui-caption{font-family:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);letter-spacing:0}
.dnp-v2 .nui-mono,.dnp-v2 code{font-family:var(--ds-font-family-code,"SF Mono",Consolas,"Microsoft YaHei",monospace)}
.dnp-v2 .nui-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px 16px;align-items:center;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.dnp-v2 .nui-row:last-child{border-bottom:0}
.dnp-v2 .nui-row:hover{background:transparent}
.dnp-v2 .nui-row.is-stack{grid-template-columns:minmax(0,1fr)}
.dnp-v2 .nui-row-title{font-family:inherit;font-size:13.5px;line-height:1.45;font-weight:500;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:6px;flex-wrap:wrap;overflow:visible;text-overflow:clip}
.dnp-v2 .nui-row-desc{font-family:inherit;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);margin-top:2px}
.dnp-v2 .nui-row-note{font-family:inherit;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary);margin-top:3px}
.dnp-v2 .nui-row-ctl{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;min-width:0}
.dnp-v2 .nui-row.is-stack>.nui-row-ctl{justify-content:flex-start;width:100%}
.dnp-v2 .nui-row.is-stack>.nui-row-ctl>.nui-input,.dnp-v2 .nui-row.is-stack>.nui-row-ctl>.nui-select{width:100%}
.dnp-v2 .nui-rows{border-top:0}
.dnp-v2 .nui-empty{padding:25px 12px;text-align:center;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:13px;line-height:1.6}
.dnp-v2 .nui-empty.is-box{border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md)}
.dnp-v2 .dnp-sect-gap{margin-top:16px}
.dnp-v2 .dnp-tagline{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.dnp-v2 .dnp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.dnp-v2 .dnp-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dnp-v2 .dnp-reason{margin-top:6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-pre{margin:8px 0 0;max-height:300px;overflow:auto;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code,Consolas,monospace);font-size:12px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere}

/* ── 卡片 / 说明条 / 控件 ─────────────────────────────────── */
.dnp-v2 .nui-card{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg,16px);box-shadow:none;overflow:hidden;animation:none}
.dnp-v2 .nui-card-head{display:flex;align-items:center;gap:8px;white-space:normal;overflow:visible;padding:16px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);font-family:inherit;font-size:14px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--dsw-alias-label-primary);line-height:1.4}
.dnp-v2 .nui-card-head::before{content:none;display:none}
.dnp-v2 .nui-card-head svg{width:16px;height:16px;opacity:.8;flex:none}
.dnp-v2 .nui-card-body{padding:5px 20px 18px;min-height:0}
.dnp-v2 .nui-spacer{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dnp-v2 .nui-note{display:flex;align-items:flex-start;gap:10px;margin:10px 0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dnp-v2 .nui-note.warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,var(--dsw-alias-bg-layer-1))}
.dnp-v2 .nui-note.ok{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent)}
.dnp-v2 .nui-note.err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1))}
.dnp-v2 .nui-note-title{font-family:inherit;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:2px}
.dnp-v2 .nui-note-main{min-width:0;flex:1}
.dnp-v2 .nui-inline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dnp-v2 .nui-progress{overflow:hidden;border-radius:999px;background:var(--dsw-alias-bg-layer-3);height:6px;min-width:110px}
.dnp-v2 .nui-progress>i{display:block;height:100%;background:var(--dsw-alias-button-primary-fill);border-radius:999px}

/* Buttons */
.nui-page.dnp-v2 .nui-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 13px;white-space:nowrap;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:13px;line-height:1.2;font-weight:500;box-shadow:none;transform:none;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.nui-page.dnp-v2 .nui-btn svg{width:16px;height:16px}
.nui-page.dnp-v2 .nui-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l4)}
.nui-page.dnp-v2 .nui-btn:active:not(:disabled){transform:none}
.nui-page.dnp-v2 .nui-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px}
.nui-page.dnp-v2 .nui-btn:disabled{opacity:.45;cursor:not-allowed}
.nui-page.dnp-v2 .nui-btn.primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-inverted)}
.nui-page.dnp-v2 .nui-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:transparent}
.nui-page.dnp-v2 .nui-btn.secondary{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}
.nui-page.dnp-v2 .nui-btn.secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.nui-page.dnp-v2 .nui-btn.ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary);font-weight:400}
.nui-page.dnp-v2 .nui-btn.ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.nui-page.dnp-v2 .nui-btn.danger{background:transparent;border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);color:var(--dsw-alias-state-error-primary)}
.nui-page.dnp-v2 .nui-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.nui-page.dnp-v2 .nui-btn.sm{min-height:28px;padding:0 9px;border-radius:8px;font-size:12px}
.nui-page.dnp-v2 .nui-btn.sm svg{width:14px;height:14px}
.nui-page.dnp-v2 .nui-btn.is-loading{opacity:.7}
.nui-page.dnp-v2 .nui-btn.is-loading::before{content:"";flex:none;width:11px;height:11px;border-radius:50%;border:2px solid color-mix(in srgb,currentColor 25%,transparent);border-top-color:currentColor;animation:hc-spin .7s linear infinite}
@media (prefers-reduced-motion:reduce){.nui-page.dnp-v2 .nui-btn.is-loading::before{animation:none}}

/* Fields */
.nui-page.dnp-v2 .nui-input,.nui-page.dnp-v2 .nui-select{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l3);border-radius:10px;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:13px;line-height:1.4;padding:7px 10px;min-height:34px;min-width:0;transition:border-color .15s ease}
.nui-page.dnp-v2 .nui-input::placeholder{color:var(--dsw-alias-label-tertiary)}
.nui-page.dnp-v2 .nui-input:focus-visible,.nui-page.dnp-v2 .nui-select:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:1px;border-color:transparent}
.nui-page.dnp-v2 .nui-input.is-wide{width:100%}
.nui-page.dnp-v2 .nui-input:disabled{opacity:.55}
.nui-page.dnp-v2 .nui-input.nui-mono{font-family:var(--ds-font-family-code,"SF Mono",Consolas,"Microsoft YaHei",monospace);font-size:12.5px}
.nui-page.dnp-v2 .nui-select-wrap{display:inline-flex;position:relative;min-width:0;max-width:100%}
.nui-page.dnp-v2 .nui-switch{appearance:none;border:0;padding:0;flex:none;cursor:pointer;width:34px;height:20px;border-radius:999px;position:relative;background:var(--dsw-alias-border-l4);transition:background .15s ease}
.nui-page.dnp-v2 .nui-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-shadow-lv1);transition:transform .15s ease}
.nui-page.dnp-v2 .nui-switch.on{background:var(--dsw-alias-button-primary-fill)}
.nui-page.dnp-v2 .nui-switch.on::after{transform:translateX(14px)}
.nui-page.dnp-v2 .nui-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px}
.nui-page.dnp-v2 .nui-switch:disabled{opacity:.45;cursor:not-allowed}

/* Tags and dots */
.nui-page.dnp-v2 .nui-tag{display:inline-flex;align-items:center;min-height:20px;font-family:inherit;font-size:11px;font-weight:500;line-height:1.35;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);white-space:nowrap}
.nui-page.dnp-v2 .nui-tag.ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,var(--dsw-alias-bg-layer-1))}
.nui-page.dnp-v2 .nui-tag.warn{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,var(--dsw-alias-bg-layer-1))}
.nui-page.dnp-v2 .nui-tag.err,.nui-page.dnp-v2 .nui-tag.fail{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1))}
.nui-page.dnp-v2 .nui-tag.info{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1))}
.nui-page.dnp-v2 .nui-dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.nui-page.dnp-v2 .nui-dot.ok{background:var(--dsw-alias-state-success-primary)}
.nui-page.dnp-v2 .nui-dot.warn{background:var(--dsw-alias-state-warn-primary)}
.nui-page.dnp-v2 .nui-dot.err,.nui-page.dnp-v2 .nui-dot.fail{background:var(--dsw-alias-state-error-primary)}
.nui-page.dnp-v2 .nui-dot.info{background:var(--dsw-alias-state-business-primary)}
.nui-page.dnp-v2 .nui-dot.is-live{box-shadow:0 0 0 3px color-mix(in srgb,currentColor 16%,transparent)}

/* ── 概览：舞台灯、槽位、折叠详情 ─────────────────────────── */
.dnp-v2 .dnp-lamp-track{display:flex;gap:3px;width:64px;height:4px}
.dnp-v2 .dnp-lamp-seg{flex:1;border-radius:999px;background:var(--dsw-alias-border-l2);height:4px}
.dnp-v2 .dnp-lamp-seg.is-on.info{background:var(--dsw-alias-state-business-primary);box-shadow:none}
.dnp-v2 .dnp-lamp-seg.is-on.ok{background:var(--dsw-alias-state-success-primary);box-shadow:none}
.dnp-v2 .dnp-lamp.is-error .dnp-lamp-seg{background:var(--dsw-alias-state-error-primary);box-shadow:none}
.dnp-v2 .dnp-status-pill .dnp-lamp{margin-left:2px}

.dnp-v2 .dnp-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px;padding:0 2px}
.dnp-v2 .dnp-section-title{margin:0;font-size:15px;line-height:1.4;font-weight:600;color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-section-meta{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-section-hint{color:var(--dsw-alias-label-tertiary);font-size:11.5px}
.dnp-v2 .dnp-slot-grid{display:flex;flex-direction:column;gap:8px;margin-top:0;grid-template-columns:none}
.nui-page.dnp-v2 .dnp-slot{display:flex;flex-wrap:wrap;align-items:center;gap:5px 9px;padding:12px 14px 11px;border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:12px;background:var(--dsw-alias-settings-card-fill);min-width:0;line-height:1.45;container-type:normal;transform:none}
.nui-page.dnp-v2 .dnp-slot:hover{border-color:var(--dsw-alias-border-l4);transform:none;background:var(--dsw-alias-settings-card-fill)}
.nui-page.dnp-v2 .dnp-slot.is-busy{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,var(--dsw-alias-settings-card-fill));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,var(--dsw-alias-settings-card-stroke))}
.nui-page.dnp-v2 .dnp-slot.is-busy::before{display:none}
.nui-page.dnp-v2 .dnp-slot::after{content:none;display:none}
.nui-page.dnp-v2 .dnp-slot-name{flex:1 1 calc(100% - 24px);max-width:none;min-width:0;gap:7px;align-items:center;overflow:hidden}
.nui-page.dnp-v2 .dnp-slot-role{font-family:inherit;font-size:12.5px;line-height:20px;font-weight:600;padding:0;margin-right:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-primary);flex:none}
.nui-page.dnp-v2 .dnp-slot-role::after{content:"·";margin-left:7px;color:var(--dsw-alias-label-tertiary);font-weight:400}
.nui-page.dnp-v2 .dnp-slot-name-text{flex:0 1 auto;min-width:0;font-family:inherit;font-size:12.5px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page.dnp-v2 .dnp-slot-state-inline{flex:none;font-family:inherit;font-size:12px;line-height:20px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.nui-page.dnp-v2 .dnp-slot-frame{flex:none;font-family:inherit;font-size:11px;line-height:18px;padding:0 6px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}
.nui-page.dnp-v2 .dnp-slot-secondary{font-family:inherit;font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.nui-page.dnp-v2 .dnp-slot>.nui-tag{order:2;min-height:18px;font-size:10.5px}
.nui-page.dnp-v2 .dnp-slot>.dnp-slot-secondary,
.nui-page.dnp-v2 .dnp-slot>.dnp-slot-frame{order:2}
.nui-page.dnp-v2 .dnp-slot-pin{position:static;margin-left:auto;order:2;flex:none}

.dnp-v2 .dnp-details-stack{display:flex;flex-direction:column;gap:10px;min-width:0}
.dnp-v2 .dnp-advanced{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg,16px);overflow:hidden;min-width:0}
.dnp-v2 .dnp-advanced>summary{list-style:none;display:flex;align-items:center;gap:10px;padding:14px 20px;cursor:pointer;color:var(--dsw-alias-label-primary);font-size:13.5px;font-weight:500;line-height:1.5}
.dnp-v2 .dnp-advanced>summary::-webkit-details-marker{display:none}
.dnp-v2 .dnp-advanced>summary:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dnp-v2 .dnp-advanced>summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4176e6);outline-offset:-2px}
.dnp-v2 .dnp-advanced-caption{margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;text-align:right}
.dnp-v2 .dnp-advanced-caret{flex:none;width:7px;height:7px;margin:0 2px 0 6px;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(45deg)}
.dnp-v2 .dnp-advanced[open]>summary{border-bottom:1px solid var(--dsw-alias-border-l1)}
.dnp-v2 .dnp-advanced[open]>summary>.dnp-advanced-caret{transform:rotate(-135deg)}
.dnp-v2 .dnp-advanced-body{padding:4px 20px 18px;display:flex;flex-direction:column;gap:14px;min-width:0}
.dnp-v2 .dnp-advanced-body>.nui-card{background:transparent;border:0;border-radius:0;overflow:visible}
.dnp-v2 .dnp-advanced-body>.nui-card>.nui-card-head{padding:14px 0 8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dnp-v2 .dnp-advanced-body>.nui-card>.nui-card-body{padding:2px 0 0}
.dnp-v2 .dnp-advanced .nui-cols[data-layout="start"]{display:flex;flex-direction:column;gap:14px;min-height:0}
.dnp-v2 .dnp-advanced .dnp-grid2{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:8px}
.dnp-v2 .dnp-advanced [data-testid="dnp-runtimes-card"] .nui-row{row-gap:6px}
.dnp-v2 .dnp-advanced [data-testid="dnp-runtimes-card"] .nui-row-ctl{justify-content:flex-start}
.dnp-v2 .dnp-advanced .dnp-tele{grid-template-columns:repeat(5,minmax(0,1fr))}
.dnp-v2 .dnp-advanced .dnp-chart{height:96px}
.dnp-v2 .dnp-advanced .dnp-console-src{max-width:62%;white-space:normal;text-align:right}

/* ── 框架单选：保留原 DOM，去掉终端皮肤 ───────────────────── */
.nui-page.dnp-v2 .dnp-modes{display:flex;flex-direction:column;gap:6px}
.nui-page.dnp-v2 .dnp-mode{position:relative;display:flex;align-items:flex-start;gap:10px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;transform:none}
.nui-page.dnp-v2 .dnp-mode:hover{border-color:var(--dsw-alias-border-l4);background:var(--dsw-alias-interactive-bg-hover);transform:none}
.nui-page.dnp-v2 .dnp-mode::before,.nui-page.dnp-v2 .dnp-mode::after{content:none;display:none}
.nui-page.dnp-v2 .dnp-mode input{position:static;opacity:1;width:16px;height:16px;flex:none;margin:2px 0 0;pointer-events:auto;accent-color:var(--dsw-alias-button-primary-fill)}
.nui-page.dnp-v2 .dnp-mode[data-selected="true"]{border-color:var(--dsw-alias-border-l4);background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 3px 0 0 var(--dsw-alias-button-primary-fill)}
.nui-page.dnp-v2 .dnp-mode-main{grid-column:auto;grid-row:auto;flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.nui-page.dnp-v2 .dnp-mode-title{font-family:inherit;font-size:13px;line-height:1.45;font-weight:500;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.nui-page.dnp-v2 .dnp-mode-desc{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary);overflow:visible;text-overflow:clip;white-space:normal}

/* ── 模型：调用表变成易读的列表 ───────────────────────────── */
.dnp-v2 .nui-cols{display:flex;flex-direction:column;gap:18px;min-height:0;align-items:stretch;grid-template-columns:none;grid-template-areas:none}
.nui-page.dnp-v2 .nui-cols[data-layout]{display:flex;flex-direction:column;gap:18px;min-height:0;align-items:stretch;width:100%}
.nui-page.dnp-v2 .nui-cols[data-layout]>.nui-sect{width:100%;align-self:stretch;min-width:0}
.nui-page.dnp-v2 .nui-cols[data-layout]>.nui-sect>.nui-card{width:100%;max-width:none}
.dnp-v2 .nui-cols[data-layout]>.nui-sect{min-width:0}
.dnp-v2 .dnp-inlet{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 20px;padding:12px 16px;margin:8px 0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dnp-v2 .dnp-inlet-label{font-family:inherit;font-size:11.5px;line-height:1.4;letter-spacing:0;color:var(--dsw-alias-label-tertiary)}
.dnp-v2 .dnp-inlet-value{font-family:var(--ds-font-family-code,Consolas,monospace);font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-calltable{display:flex;flex-direction:column;margin:8px 0 2px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow:hidden}
.dnp-v2 .dnp-calltable-head{display:none}
.dnp-v2 .dnp-calltable-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:13px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:13px;line-height:1.45;min-width:0}
.dnp-v2 .dnp-calltable-row:last-child{border-bottom:0}
.dnp-v2 .dnp-calltable-row>.nui-dot{flex:none}
.dnp-v2 .dnp-calltable-row>.dnp-callid-cell{order:1;display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.dnp-v2 .dnp-calltable-row>.dnp-callid-cell>.nui-tag{font-size:10.5px;min-height:18px;white-space:normal;text-align:left}
.dnp-v2 .dnp-callid{font-family:var(--ds-font-family-code,Consolas,monospace);font-size:12px;line-height:18px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;justify-self:auto}
.dnp-v2 .dnp-calltable-role{order:2;display:flex;flex-wrap:wrap;align-items:center;gap:3px 6px;min-width:0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary)}
.dnp-v2 .dnp-calltable-role>.nui-tag{font-size:10.5px;min-height:18px}
.dnp-v2 .dnp-calltable-state{order:3;flex:none;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:visible;text-overflow:clip}
.dnp-v2 .dnp-calltable-row>.dnp-actions{order:4;margin-top:0;margin-left:auto;justify-content:flex-end;flex-wrap:wrap;gap:3px}
.dnp-v2 .dnp-calltable-model{order:5;flex:1 1 100%;min-width:0;padding-left:16px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere}
.dnp-v2 .dnp-calltable-state.dnp-calltable-ctx{order:6;flex:1 1 100%;flex-direction:row;align-items:center;flex-wrap:wrap;gap:4px 8px;padding-left:16px;font-size:11.5px;overflow:visible;white-space:normal}
.dnp-v2 .dnp-idle-chip{display:inline-flex;align-items:center;margin:0;padding:0 7px;min-height:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.3;cursor:pointer;white-space:nowrap}
.dnp-v2 .dnp-idle-chip:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l4)}
.dnp-v2 .dnp-role-extra{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;flex-basis:100%}
.dnp-v2 .dnp-role-pill{display:inline-flex;align-items:center;min-height:18px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);font-size:10.5px;line-height:1.3;white-space:nowrap}
.dnp-v2 .dnp-offbackend-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.dnp-v2 .dnp-offbackend-text{flex:1 1 auto;min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dnp-v2 .dnp-mm-base{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:12px 0 10px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.dnp-v2 .dnp-mm-base code{padding:1px 7px;border-radius:5px;background:var(--dsw-alias-bg-module-platform);font-size:11.5px}
.dnp-v2 .dnp-mm-add{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 12px;margin:12px 0 8px}
.dnp-v2 .dnp-mm-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.dnp-v2 .dnp-mm-field>.nui-row-title{display:block;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.dnp-v2 .dnp-mm-field>.nui-input,.dnp-v2 .dnp-mm-field>.nui-select{width:100%}
.dnp-v2 .dnp-rename-row{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;margin:8px 0 12px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dnp-v2 .dnp-rename-row>.dnp-mm-field{flex:1 1 220px}
.dnp-v2 .dnp-plugin-hint{display:flex;flex-direction:column;gap:6px;margin-top:12px;padding:12px 14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:12px}
.dnp-v2 .dnp-plugin-hint-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:1.5;min-width:0}
.dnp-v2 .dnp-plugin-hint-row code{padding:1px 6px;border-radius:5px;background:var(--dsw-alias-bg-module-platform);font-size:11.5px}
.dnp-v2 .dnp-task-editor{margin-top:12px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dnp-v2 .dnp-task-group{margin-top:10px}
.dnp-v2 .dnp-task-group-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dnp-v2 .dnp-task-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.dnp-v2 .dnp-task-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer}
.dnp-v2 .dnp-task-chip[data-on="1"]{border-color:var(--dsw-alias-border-l4);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}

/* 运行时 / 模型库里的行（沿用旧 Row 组件） */
.dnp-v2 .dnp-advanced-body .dnp-modes{margin-top:4px}
.dnp-v2 .dnp-gpu-row .nui-row-title{font-weight:500}
.dnp-v2 .dnp-update-progress{margin-top:10px}
.dnp-v2 .dnp-settings-oga .nui-row-desc{max-width:none}

/* 表格里的通用标题 */
.dnp-v2 .nui-sect-title{font-family:inherit;font-size:12.5px;line-height:1.45;font-weight:600;color:var(--dsw-alias-label-primary);letter-spacing:0}
.dnp-v2 .nui-sect-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.dnp-v2 .nui-sect-side{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-tertiary);text-align:right}

/* 折叠/概要 details */
.dnp-v2 details.dnp-fold>summary{display:flex;align-items:center;gap:6px;padding:8px 0;cursor:pointer;list-style:none;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.dnp-v2 details.dnp-fold>summary::-webkit-details-marker{display:none}
.dnp-v2 details.dnp-fold>summary::before{content:"";flex:none;width:6px;height:6px;margin-right:2px;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(-45deg)}
.dnp-v2 details.dnp-fold[open]>summary::before{transform:rotate(45deg)}
.dnp-v2 .dnp-details{overflow:hidden}
.dnp-v2 .dnp-details>summary{list-style:none;cursor:pointer;padding:14px 20px;min-height:0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dnp-v2 .dnp-details>summary::-webkit-details-marker{display:none}
.dnp-v2 .dnp-details>summary .dnp-chev{margin-left:auto;flex:none;width:7px;height:7px;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(-45deg);transition:transform .15s ease}
.dnp-v2 .dnp-details[open]>summary .dnp-chev{transform:rotate(45deg)}
.dnp-v2 .dnp-details-body{padding:8px 20px 16px}
.dnp-v2 .dnp-kv{display:flex;gap:6px 10px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dnp-v2 .dnp-kv>span{color:var(--dsw-alias-label-tertiary)}

/* ── 模型/设置子面板切换（:has 让旧结构不用拆） ───────────── */
.dnp-v2 .nui-cols[data-layout="models"]>.nui-sect,
.dnp-v2 .nui-cols[data-layout="settings"]>.nui-sect{display:none}
.dnp-v2 .nui-cols[data-layout="models"][data-models-pane="configured"]>.nui-sect:has(.nui-card[data-testid="dnp-calltable-card"]),
.dnp-v2 .nui-cols[data-layout="models"][data-models-pane="library"]>.nui-sect:has(.nui-card[data-testid="dnp-models-card"]),
.dnp-v2 .nui-cols[data-layout="models"][data-models-pane="library"]>.nui-sect:has(.nui-card[data-testid="dnp-download-card"]),
.dnp-v2 .nui-cols[data-layout="models"][data-models-pane="runtimes"]>.nui-sect:has(.nui-card[data-testid="dnp-runtimes-card"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="connect"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-service"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="performance"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-lazy"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="performance"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-device"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="runtime"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-env"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="runtime"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-oga"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="maintenance"]>.nui-sect:has(.nui-card[data-testid="dnp-updates-card"]),
.dnp-v2 .nui-cols[data-layout="settings"][data-settings-pane="maintenance"]>.nui-sect:has(.nui-card[data-testid="dnp-settings-diag"]){display:block}

/* ── 响应式 ───────────────────────────────────────────────── */
@media (max-width:700px){
  .nui-page.dnp-v2{padding-left:14px;padding-right:14px}
  .dnp-v2 .dnp-hero-card{padding:18px 16px 16px}
  .dnp-v2 .dnp-hero-title{font-size:21px}
  .dnp-v2 .nui-card-head{padding:14px 14px 10px}
  .dnp-v2 .nui-card-body{padding:4px 14px 14px}
  .dnp-v2 .dnp-advanced>summary{padding:13px 14px}
  .dnp-v2 .dnp-advanced-body{padding:4px 14px 14px}
  .dnp-v2 .dnp-mm-add{grid-template-columns:minmax(0,1fr)}
  .dnp-v2 .dnp-advanced .dnp-grid2{grid-template-columns:minmax(0,1fr)}
  .dnp-v2 .dnp-advanced .dnp-tele{grid-template-columns:repeat(2,minmax(0,1fr))}
  .dnp-v2 .dnp-advanced .dnp-console-src{max-width:100%;text-align:left}
  .dnp-v2 .dnp-appbar-actions{justify-content:flex-start}
  .dnp-v2 .dnp-calltable-model,.dnp-v2 .dnp-calltable-state.dnp-calltable-ctx{padding-left:15px}
  .dnp-v2 .dnp-hero-actions .nui-btn{min-height:36px}
}
@media (prefers-reduced-motion:reduce){
  .dnp-v2 .dnp-advanced-caret,.dnp-v2 .dnp-details>summary .dnp-chev,.dnp-v2 .nui-switch::after{transition:none}
}

/* ══════════════════════════════════════════════════════════════════════
   2.0.1 · 运行状态与进度动效
   动效只表达「正在发生的事」：忙碌、加载、下载、切换与就绪心跳。
   不伪造百分比；不确定进度用滑片，确定的进度条有真实宽度并平滑过渡。
   ══════════════════════════════════════════════════════════════════════ */
@keyframes dnp2-activity-slide{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}
@keyframes dnp2-spin{to{transform:rotate(360deg)}}
@keyframes dnp2-breathe{0%,100%{opacity:1}50%{opacity:.55}}
@keyframes dnp2-ping{0%{transform:scale(.75);opacity:.75}70%,100%{transform:scale(1.9);opacity:0}}
@keyframes dnp2-view-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
@keyframes dnp2-progress-slide{from{transform:translateX(-110%)}to{transform:translateX(320%)}}
@keyframes dnp2-shimmer{from{transform:translateX(-120%)}to{transform:translateX(320%)}}

.nui-page.dnp-v2 .dnp-hero-card{position:relative;overflow:hidden}
.nui-page.dnp-v2 .dnp-activity{position:absolute;left:0;right:0;top:0;height:3px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);pointer-events:none}
.nui-page.dnp-v2 .dnp-activity>i{display:block;width:34%;height:100%;border-radius:999px;background:linear-gradient(90deg,transparent,var(--dsw-alias-state-business-primary),transparent);animation:dnp2-activity-slide 1.3s cubic-bezier(.45,0,.55,1) infinite}

.nui-page.dnp-v2 .nui-dot.is-live{position:relative;overflow:visible;box-shadow:none}
.nui-page.dnp-v2 .nui-dot.is-live::after{content:"";position:absolute;inset:-3px;display:block;width:auto;height:auto;border-radius:50%;box-sizing:border-box;border:1.5px solid currentColor;animation:dnp2-ping 1.8s ease-out infinite}
.nui-page.dnp-v2 .dnp-slot[data-busy="1"]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,var(--dsw-alias-settings-card-stroke));background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,var(--dsw-alias-settings-card-fill))}
.nui-page.dnp-v2 .dnp-slot[data-busy="1"] .nui-dot{width:12px;height:12px;box-sizing:border-box;background:transparent;border:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent);border-top-color:var(--dsw-alias-state-business-primary);animation:dnp2-spin .8s linear infinite}
.nui-page.dnp-v2 .dnp-slot[data-busy="1"] .nui-dot::after{display:none;animation:none}
.nui-page.dnp-v2 .dnp-slot[data-busy="1"] .dnp-slot-state-inline{color:var(--dsw-alias-state-business-primary)}

.nui-page.dnp-v2 .nui-progress{position:relative;height:8px;min-width:110px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.nui-page.dnp-v2 .nui-progress>i{position:relative;display:block;width:0;height:100%;border-radius:inherit;background:var(--dsw-alias-state-business-primary);overflow:hidden;transform:none;transition:width .4s cubic-bezier(.2,.8,.2,1);animation:none}
.nui-page.dnp-v2 .nui-progress>i::after{content:"";position:absolute;top:0;bottom:0;left:-45%;width:45%;background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--dsw-alias-label-primary-inverted) 40%,transparent),transparent);animation:dnp2-shimmer 1.8s linear infinite}
.nui-page.dnp-v2 .nui-progress.is-indet>i{width:38%;animation:dnp2-progress-slide 1.2s cubic-bezier(.45,0,.55,1) infinite}
.nui-page.dnp-v2 .nui-progress.is-indet>i::after{display:none}

.nui-page.dnp-v2 .dnp-busy-line{display:flex;align-items:flex-start;gap:8px;min-width:0}
.nui-page.dnp-v2 .dnp-spinner{flex:none;width:13px;height:13px;margin-top:3px;box-sizing:border-box;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);border-top-color:var(--dsw-alias-state-business-primary);animation:dnp2-spin .8s linear infinite}

.nui-page.dnp-v2 .nui-view:not([hidden]){animation:dnp2-view-in .18s ease-out both}
.nui-page.dnp-v2 .nui-cols[data-layout]>.nui-sect{animation:dnp2-view-in .18s ease-out both}

@media (prefers-reduced-motion:reduce){
  .nui-page.dnp-v2 .dnp-activity>i,
  .nui-page.dnp-v2 .nui-dot.is-live::after,
  .nui-page.dnp-v2 .dnp-slot[data-busy="1"] .nui-dot,
  .nui-page.dnp-v2 .nui-progress>i::after,
  .nui-page.dnp-v2 .nui-progress.is-indet>i,
  .nui-page.dnp-v2 .dnp-spinner,
  .nui-page.dnp-v2 .nui-view:not([hidden]),
  .nui-page.dnp-v2 .nui-cols[data-layout]>.nui-sect,
  .nui-page.dnp-v2 .dnp-lamp-seg.is-active{animation:none}
  .nui-page.dnp-v2 .nui-progress>i{transition:none}
}
`
    const PANEL_CSS = String.raw`
/* ── 内容列居中（1.6.1）───────────────────────────────────────────────
   工具层的 .nui-page > * 已经给了 max-width:860px + 左右 auto 边距，但工具层里
   后声明的 .nui-body{margin:0}（以及 .nui-tabs 的 margin 简写）会把这些 auto
   边距清掉 —— 结果页签与页签面板整体贴左（页头因为没被覆盖反而居中），
   1400 宽下右侧空一大块。这里按"页头 / 页签 / 页签面板 / 页脚"分别补回，
   只动左右边距，不改它们的上下间距。 */
.nui-page > .nui-head,
.nui-page > .nui-tabs,
.nui-page > .nui-body,
.nui-page > .nui-footer {
  max-width: 860px;
  margin-left: auto;
  margin-right: auto;
}

.nui-page [hidden]{display:none}
.nui-page .dnp-hero{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.nui-page .dnp-hero-text{font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-hero-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-addr{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;margin-top:10px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7)}
.nui-page .dnp-addr>code{flex:1 1 200px;min-width:0;color:var(--dsw-alias-label-secondary,#61666b)}
.nui-page .dnp-modes{display:flex;flex-direction:column;min-width:0}
.nui-page .dnp-mode{position:relative;display:flex;align-items:flex-start;gap:10px;min-width:0;padding:11px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));cursor:pointer}
.nui-page .dnp-mode:last-child{border-bottom:0}
.nui-page .dnp-mode>input[type="radio"]{flex:none;width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary,#0f1115)}
.nui-page .dnp-mode-main{flex:1;min-width:0}
.nui-page .dnp-mode-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-mode-desc{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#81858c)}
/* 1.9.107：灯带移进英雄行后不再占满整行，也不带下边距（原来它自己是一行）。
   宽度固定 96px：三段的「框架 / 模型 / 就绪」进度，窄了看不出分段，宽了抢主文案的位置。 */
.dnp-hero .dnp-lamp{margin:0;flex:none}
.dnp-hero .dnp-lamp-track{flex:none;width:96px}
/* 1.9.105 / 1.9.118：槽位行。
 *
 * 1.9.105 为了让「常驻」按钮不掉行，把它绝对定位钉在行右侧，并用 padding-right 留位；
 * 1.9.118 改成两行信息层级（第一行名字与状态、第二行端口/pid/框架/常驻）后，
 * 绝对定位与容器查询都撤掉了：
 *   - 绝对定位会吃掉名字格的横向空间，按钮还压在名字上；
 *   - 760px 容器查询会在卡片略窄时把端口/pid 整块隐藏，两行布局下已不需要。
 * 具体行内布局见 PANEL_CSS 末尾的 1.9.118 块。
 */
.nui-page .dnp-slot{position:relative;display:flex;align-items:center;flex-wrap:wrap;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
/* 1.9.76：模型名一格。1.9.118：宽度上限撤掉，名字吃满第一行剩余宽度。 */
.nui-page .dnp-slot-name{min-width:0;display:flex;align-items:center;overflow:hidden}
.nui-page .dnp-slot-name-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-slot-state-inline{flex:none;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#81858c)}
/* 1.9.79：用途标签（role）—— 放在模型名前，让用户一眼分清哪行是翻译/向量/对话。
   与 .dnp-slot-frame 同一套 token，但更紧凑（它只是名字的定语，不是独立信息）。 */
.nui-page .dnp-slot-role{flex:none;margin-right:6px;padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-secondary,#61666b);font-size:11px;line-height:15px;white-space:nowrap}
.nui-page .dnp-slot-frame{flex:none;padding:0 6px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-secondary,#61666b);font-size:11px;line-height:16px;white-space:nowrap}
/* 1.9.76：调用表「用途」列里的能力胶囊（role 默认之外的任务） */
/* flex-basis:100% 强制胶囊整行换行：用途名与右侧入口继续留在第一行 */
.nui-page .dnp-role-extra{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;flex:1 1 100%}
.nui-page .dnp-role-pill{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-secondary,#61666b);font-size:11px;line-height:16px;white-space:nowrap}
/* 1.9.76：任务勾选面板 */
.nui-page .dnp-task-editor{margin-top:12px;padding:12px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7)}
.nui-page .dnp-task-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.nui-page .dnp-task-group{margin-top:10px}
.nui-page .dnp-task-group-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.nui-page .dnp-task-group-title{font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-task-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px}
/* 1.9.76 修：任务胶囊的底色**不能写字面量**。
 *
 * 我第一版写的是 background:#fff —— 裸白色字面量不随深浅色切换（面板铁律第 2 条），
 * 于是暗色模式下每条胶囊都成了一块白砖，灰字压在白底上几乎读不出来（用户截图确认）。
 * 改成 bg-layer-1（亮 = 白 / 暗 = bluish-875），与面板卡片同源，两种主题都正确。
 *
 * 勾选态：边框用品牌色（亮=近黑 / 暗=近白）+ 低透明度交互底，
 * 这样亮暗两边都是「描边加深 + 微微提亮」，不会出现某一档只剩一块色块。 */
.nui-page .dnp-task-chip{position:relative;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;line-height:18px;cursor:pointer}
.nui-page .dnp-task-chip[data-on="1"]{border-color:var(--dsw-alias-brand-primary,#0f1115);color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
/* 1.9.76：自绘勾选框。
 *
 * 为什么不用原生 <input type=checkbox> 的外观：它的配色由浏览器的 color-scheme 决定，
 * 而宿主属性与 UA 控件配色可能不同步——暗色模式下那个方块整块发白、勾几乎看不见
 * （用户截图确认）。这里把真正的 input **透明覆盖**在方块上：
 * 键盘、读屏、点击、测试点按全都照旧可用，只是不再由 UA 画那个框。
 * 这也符合面板铁律第五条（图标一律内联 SVG + currentColor）。 */
.nui-page .dnp-task-box{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-task-box>svg{display:block}
.nui-page .dnp-task-chip[data-on="1"] .dnp-task-box{color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-task-chip input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.nui-page .dnp-task-chip:focus-within{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px}
.nui-page .dnp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
/* 调用名单元格。
   调用表每一行是 grid（列宽由工具层固定：16px / 调用名 / 用途 / 模型 / 状态 / 上下文 / 操作），
   所以「调用名 + 同名提示」必须装在**同一个网格单元**里——直接往后插一个兄弟节点，
   会把用途、模型…整体右移一列，后面的列全部错位。
   提示在窄列里放不下时折到第二行（flex-wrap），不横向滚动。 */
.nui-page .dnp-callid-cell{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.nui-page .dnp-callid-cell>.nui-tag{height:auto;min-height:18px;padding:0 6px;font-weight:400;line-height:16px;text-align:left;white-space:normal;overflow-wrap:anywhere}
.nui-page .dnp-reason{margin-top:6px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-pre{max-height:260px;overflow:auto;margin:8px 0 0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-markdown-code-block,#fafafa);color:var(--dsw-alias-label-secondary,#61666b);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11.5px;line-height:17px;white-space:pre-wrap;overflow-wrap:anywhere}
.nui-page .dnp-details{overflow:hidden}
.nui-page .dnp-details>summary{list-style:none;cursor:pointer;padding:13px 16px;min-height:0}
.nui-page .dnp-details>summary::-webkit-details-marker{display:none}
.nui-page .dnp-details>summary .dnp-chev{margin-left:auto;flex:none;width:6px;height:6px;border-right:1.2px solid var(--dsw-alias-label-tertiary,#81858c);border-bottom:1.2px solid var(--dsw-alias-label-tertiary,#81858c);transform:rotate(-45deg);transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.nui-page .dnp-details[open]>summary .dnp-chev{transform:rotate(45deg)}
.nui-page .dnp-details-body{padding:0 16px 14px}
.nui-page details.dnp-fold>summary{display:flex;align-items:center;gap:6px;padding:6px 0;cursor:pointer;list-style:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.nui-page details.dnp-fold>summary::-webkit-details-marker{display:none}
.nui-page details.dnp-fold>summary::before{content:"";flex:none;width:5px;height:5px;margin-right:2px;border-right:1.2px solid var(--dsw-alias-label-tertiary,#81858c);border-bottom:1.2px solid var(--dsw-alias-label-tertiary,#81858c);transform:rotate(-45deg)}
.nui-page details.dnp-fold[open]>summary::before{transform:rotate(45deg)}
.nui-page .dnp-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:16px}
/* 1.9.9：两列并排的 NPU / GPU 概览不该带行分隔线。
 * .nui-row 自带 border-bottom（列表里靠它分隔），但这里是 grid 的两列：
 * NPU 内容少、GPU 内容多，NPU 列底部那条线会短一截悬在中间，看着像「多了一个横杠」。
 * 只在 .dnp-grid2 里去掉这条线，不影响其它列表行。 */
.nui-page .dnp-grid2>.nui-row{border-bottom:0;padding-bottom:0}
.nui-page .dnp-tagline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.nui-page .dnp-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#ec1313)}
.nui-page .dnp-kv{display:flex;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:18px}
.nui-page .dnp-kv>span{color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-sect-gap{margin-top:18px}
.nui-page .dnp-steps{margin:10px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px}
.nui-page .dnp-steps>li{display:flex;align-items:flex-start;gap:8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.nui-page .dnp-steps>li[data-state="running"] .dnp-step-title{color:var(--dsw-alias-label-primary,#0f1115);font-weight:500}
.nui-page .dnp-step-title{flex:none;max-width:46%;overflow-wrap:anywhere}
.nui-page .dnp-step-detail{flex:1;min-width:0;color:var(--dsw-alias-label-tertiary,#81858c);overflow-wrap:anywhere}
.nui-page .dnp-step-detail a{color:inherit;text-decoration:underline}
/* 1.9.10：操作完成回执改成右下角悬浮 toast（用户要求：不要占顶部一整行，要能自动关闭）。
 * position:fixed 让它脱离文档流浮在内容上；z-index 取较高值但不抢 DSH 自己的弹层。
 * 动画只做「滑入 + 淡出」，prefers-reduced-motion 下关闭动画。 */
.nui-page .dnp-toast{position:fixed;right:24px;bottom:24px;z-index:60;display:flex;align-items:flex-start;gap:10px;
max-width:min(420px,calc(100vw - 48px));padding:12px 14px;border-radius:10px;
/**
   * 1.9.76 修：原来这里是 var(--dsw-alias-bg-elevated,#1b1f24) —— 宿主**根本没有**这个 token，
   * 于是永远吃 fallback #1b1f24（一个暗色值），亮色下变成「深底 + 近黑字」，读不出来。
   * 改成 bg-layer-2（亮 = 白 / 暗 = bluish-850），与卡片同源。
   * 用 tools/verify-tokens.mjs 全量扫出来的 8 处同类问题之一。
   */
  background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#0f1115);
border:.5px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 45%,transparent));
box-shadow:var(--dsw-shadow-lv3,0 12px 32px rgba(0,0,0,.14));animation:dnp-toast-in .18s ease-out}
.nui-page .dnp-toast-main{flex:1;min-width:0}
.nui-page .dnp-toast-title{font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-state-success-primary,#16a34a)}
.nui-page .dnp-toast-body{margin-top:2px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.nui-page .dnp-toast-close{flex:none;width:20px;height:20px;padding:0;border:0;border-radius:5px;cursor:pointer;
font-size:15px;line-height:18px;background:transparent;color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-toast-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#0f1115)}
@keyframes dnp-toast-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
/* 1.9.19：侧边栏负载圆环。NPU 没有利用率百分比时用旋转弧表示"在跑但无数据"。
   尊重 reduced-motion：关掉旋转，避免前庭敏感用户不适（此时仍能靠弧的静止位置看出在跑）。
   不用 !important —— 提高选择器特异性即可覆盖，构建脚本会拦 !important。 */
@keyframes dnp-load-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}
/**
 * 1.9.55：调用表行内操作列。
 *
 * 必须写在 PANEL_CSS 里（而不是 TOOLKIT_CSS）——因为 .nui-page .dnp-actions 的
 * margin-top:12px 也在 PANEL_CSS，同权重下后写的赢。
 * 上一版写在 TOOLKIT 里，被后面那条覆盖，于是「移除」按钮比同行文字低 12px。
 *
 * 权重用 .nui-page 前缀保持一致（0,2,0 → 0,3,0），确保胜出。
 */
.nui-page .dnp-calltable-row .dnp-actions{
  margin-top:0;
  gap:4px;
  flex-wrap:nowrap;
  justify-content:flex-end;
}

/** 1.9.58：其他框架槽位的折叠条（主表只显示当前框架） */
.nui-page .dnp-offbackend-bar{
  display:flex;align-items:center;gap:10px;
  margin-top:6px;padding:7px 10px;
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
}
.nui-page .dnp-offbackend-text{
  flex:1 1 auto;min-width:0;
  font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
  overflow-wrap:anywhere;
}

@media (prefers-reduced-motion:reduce){svg[data-testid="dnp-load-ring"][data-load]{animation:none}}
/**
 * 1.9.55：调用表行内操作列。
 *
 * 必须写在 PANEL_CSS 里（而不是 TOOLKIT_CSS）——因为 .nui-page .dnp-actions 的
 * margin-top:12px 也在 PANEL_CSS，同权重下后写的赢。
 * 上一版写在 TOOLKIT 里，被后面那条覆盖，于是「移除」按钮比同行文字低 12px。
 *
 * 权重用 .nui-page 前缀保持一致（0,2,0 → 0,3,0），确保胜出。
 */
.nui-page .dnp-calltable-row .dnp-actions{
  margin-top:0;
  gap:4px;
  flex-wrap:nowrap;
  justify-content:flex-end;
}

/** 1.9.58：其他框架槽位的折叠条（主表只显示当前框架） */
.nui-page .dnp-offbackend-bar{
  display:flex;align-items:center;gap:10px;
  margin-top:6px;padding:7px 10px;
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
}
.nui-page .dnp-offbackend-text{
  flex:1 1 auto;min-width:0;
  font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
  overflow-wrap:anywhere;
}

@media (prefers-reduced-motion:reduce){.nui-page .dnp-toast{animation:none}}
@media (max-width:760px){.nui-page .dnp-toast{right:12px;bottom:12px;left:12px;max-width:none}}
@media (max-width:760px){.nui-page .dnp-grid2{grid-template-columns:1fr}.nui-page .dnp-addr>code{flex:1 1 100%}}
/* ---------------------------------------------------------------------------
 * 1.9.47：框架切换确认弹窗 —— 对齐 DSH 原生对话框视觉。
 *
 * 用户反馈上一版「太丑」，要求「贴近 DSH 原生风格」。上一版的问题：
 *   - 圆角 12px + 大阴影 + 18px 内边距 → 像独立 App 的卡片，不像 DSH 的对话框；
 *   - 事实行用「·」手打项目符号，排版层级靠标点硬凑；
 *   - 「当前是 X，要换成 Y 吗」把两件事塞一句话，读起来绕；
 *   - 取消用 ghost（无描边裸文字）、确认用实心黑，视觉重量差太大。
 *
 * 这一版按 DSH 对话框的三条规律重做：
 *   1. **壳**：小圆角（radius-md 10px）、1px 发丝描边、极轻双层投影。
 *      DSH 的浮层靠「描边 + 遮罩」分层，不靠重投影。
 *   2. **层级**：头部（标题 14/600 + 副标 12 tertiary）→ 主体（「从 → 到」结构化两行）
 *      → 说明（图标 + 文本，不用标点凑）→ 底栏（发丝上边框 + 右对齐按钮）。
 *  3. **操作**：取消在前且**有描边**（secondary），确认在后用 DSH 黑白对比主按钮，
 *      两者重量相当，不再让裸文字和实心黑并排。
 *
 * 约束（client-contract 测试逐条断言，见 test/client-contract.test.mjs）：
 *   - 只用宿主 --dsw-* token，不定义面板私有变量（--dnp-*），不写 !important；
 *   - 不用 prefers-color-scheme 自己判断深浅色；
 *   - z-index 高于 toast(60)，但要低于 DSH 自己的顶层菜单，取 80。
 *
 * 用到的 token 都已在本机 app.asar 里核对过确实存在（括号内为命中次数）：
 *   --dsw-alias-bg-mask-1(7) / -bg-overlay(7) / -bg-layer-1(57) / -bg-layer-2(31)
 *   --dsw-alias-border-l2(112) / -border-l3(63) / -label-primary(417)
 *   --dsw-alias-label-secondary(270) / -label-tertiary(349) / -brand-primary(44)
 *   --dsw-radius-md(86) / -radius-sm(106) / -radius-xs(25)
 *   --dsw-focus-ring-color(106)
 * 注意 --dsw-alias-state-warning-primary **不存在**（0 次），别用；
 * 真正的警告色 token 是 --dsw-alias-state-warn-primary(22)（少一个 ing）。
 * ------------------------------------------------------------------------- */

/* 遮罩：DSH 是「压暗」分层，不加额外模糊 */
.nui-page .dnp-modal-mask{
  position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;
  padding:32px 24px;background:var(--dsw-alias-bg-mask-1,rgba(15,17,21,.42));
  animation:dnp-modal-fade .12s ease-out;
}
@keyframes dnp-modal-fade{from{opacity:0}to{opacity:1}}

/**
 * 对话框本体。
 *
 * 1.9.50 修**暗色主题下弹窗变中灰块**：
 *   上一版背景写的是 「--dsw-alias-bg-overlay「，我按名字以为是「浮层底色」，
 *   它在**亮色**下确实接近白（bluish-150 #e9ecf2），但**暗色**下是
 *   bluish-700 = **#61666b**——一块明显发亮的中灰，配上白色文字勉强能读、
 *   整体像糊了一层灰膜。用户截图实测像素 rgb(97,102,107)，与该值完全吻合。
 *
 *   正确做法是用 DSH 自己给「卡片/面板」的那组 token：
 *     fill   → --dsw-alias-settings-card-fill  (= bg-layer-2：亮 #fff / 暗 #2c2c2e)
 *     stroke → --dsw-alias-settings-card-stroke (= border-l4)
 *   这也正是本面板 「.nui-card「 用的那两枚——弹窗因此和面板卡片同色阶，
 *   在遮罩之上自然读作「浮起来的一张卡」，而不是一块异色板。
 *
 * 教训：「bg-overlay「 是**遮罩/覆盖层**语义（半透明压暗），不是**承载内容的面**。
 * 以后凡是要「一块可读内容的底」，用 card-fill / bg-layer-*，别用 overlay。
 */
.nui-page .dnp-modal{
  width:min(408px,100%);max-height:calc(100vh - 64px);overflow:auto;
  padding:0;border-radius:var(--dsw-radius-md,10px);
  background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));  border:1px solid var(--dsw-alias-settings-card-stroke,rgba(0,0,0,.16));
  box-shadow:var(--dsw-shadow-lv3,0 12px 32px rgba(0,0,0,.14));
  animation:dnp-modal-in .14s cubic-bezier(.2,.8,.3,1);
}
@keyframes dnp-modal-in{from{opacity:0;transform:translateY(6px) scale(.995)}to{opacity:1;transform:none}}

/* 头部：标题 + 副标题 */
.nui-page .dnp-modal-head{padding:16px 18px 12px}
.nui-page .dnp-modal-title{
  font-size:14px;line-height:22px;font-weight:600;
  color:var(--dsw-alias-label-primary,#0f1115);
}
.nui-page .dnp-modal-sub{
  margin-top:2px;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}

/* 主体：「从 → 到」结构化两行，靠布局表达语义而不是靠标点 */
.nui-page .dnp-modal-body{padding:0 18px 14px}
.nui-page .dnp-modal-route{
  border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));
  border-radius:var(--dsw-radius-sm,8px);overflow:hidden;
}
.nui-page .dnp-modal-line{
  display:flex;align-items:center;gap:10px;padding:9px 12px;
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));
}
.nui-page .dnp-modal-line + .dnp-modal-line{
  border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));
}
/* 目标行加重：卡面已是 layer-2，这里必须再亮一档（layer-3）才看得出区分 */
.nui-page .dnp-modal-line.is-to{background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.10))}
.nui-page .dnp-modal-line-label{
  flex:none;width:32px;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}
.nui-page .dnp-modal-line-name{
  flex:1 1 auto;min-width:0;font-size:13px;line-height:20px;font-weight:500;
  color:var(--dsw-alias-label-primary,#0f1115);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.nui-page .dnp-modal-line.is-to .dnp-modal-line-name{font-weight:600}
/* 箭头不走独立居中行（会撑出大片空白），做成两行之间的紧凑竖向连接符，右对齐 */
.nui-page .dnp-modal-arrow{
  display:flex;align-items:center;justify-content:flex-end;flex:none;
  height:14px;padding-right:13px;color:var(--dsw-alias-label-tertiary,#81858c);
}
.nui-page .dnp-modal-arrow svg{display:block;width:11px;height:11px}

/* 说明：图标 + 文本，不用「·」手打 */
.nui-page .dnp-modal-facts{
  margin-top:10px;display:flex;flex-direction:column;gap:5px;
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);
}
.nui-page .dnp-modal-fact{display:flex;align-items:flex-start;gap:7px}
.nui-page .dnp-modal-fact svg{
  flex:none;display:block;width:13px;height:13px;margin-top:2.5px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}
.nui-page .dnp-modal-fact > span{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}

/* 提醒（运行时未就绪）：品牌色强调，不用不存在的 warning token */
.nui-page .dnp-modal-warn{
  margin-top:10px;display:flex;align-items:flex-start;gap:7px;
  padding:8px 10px;border-radius:var(--dsw-radius-xs,4px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));
  border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);
}
.nui-page .dnp-modal-warn svg{
  flex:none;display:block;width:13px;height:13px;margin-top:2.5px;
  color:var(--dsw-alias-state-warn-primary,#d97706);
}
.nui-page .dnp-modal-warn > span{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}

/* 底栏：发丝上边框 + 右对齐；取消有描边、确认是黑白对比主按钮 */
.nui-page .dnp-modal-actions{
  display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;
  padding:12px 18px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));
}
.nui-page .dnp-modal-actions .nui-btn{height:30px;padding:0 14px}
/* 取消键：与主按钮同重量的描边按钮。底用 layer-1（比卡面暗一档），不要再用 overlay。 */
.nui-page .dnp-modal-actions .nui-btn.secondary{
  border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));
}

/**
 * 1.9.52：参数弹窗是**宽卡**（760px），因为里面是表单而不是一句话确认。
 *
 * 为什么不做成「加宽所有弹窗」：切换框架那个弹窗内容很少（两行 + 两条说明），
 * 加宽会显得空；而参数表单挤在 408px 里每个控件只剩 180px，数值和下拉都放不下。
 * 所以用 is-wide 修饰符按需加宽。
 */
.nui-page .dnp-modal.is-wide{width:min(760px,100%)}

/* 参数表单区：内部滚动，避免整页被撑高后底部按钮跑出屏幕 */
.nui-page .dnp-args-body{
  max-height:min(60vh,520px);overflow-y:auto;overscroll-behavior:contain;
  padding-top:12px;
}

/* 常用 / 高级 切换：做成分段控件，不是页签（它控制显示密度，不是并列内容） */
.nui-page .dnp-args-modes{
  display:flex;align-items:center;gap:6px;
  padding:3px;border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));
}
.nui-page .dnp-args-mode{
  appearance:none;flex:none;height:26px;padding:0 14px;
  border:0;border-radius:calc(var(--dsw-radius-sm,8px) - 2px);
  background:transparent;color:var(--dsw-alias-label-secondary,#61666b);
  font-family:inherit;font-size:12px;line-height:26px;cursor:pointer;
  transition:background var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),
    color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-args-mode:hover{color:var(--dsw-alias-label-primary,#0f1115)}
.nui-page .dnp-args-mode.is-on{
  background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));
  color:var(--dsw-alias-label-primary,#0f1115);font-weight:500;
  box-shadow:var(--dsw-shadow-lv1,0 2px 4px rgba(0,0,0,.05));
}
.nui-page .dnp-args-mode:focus-visible{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);
  outline-offset:1px;
}
.nui-page .dnp-args-modehint{
  margin-left:auto;padding-right:4px;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}

/* 参数分组 */
.nui-page .dnp-param-group{margin-top:16px}
.nui-page .dnp-param-group:first-of-type{margin-top:12px}
.nui-page .dnp-param-group-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:4px}
.nui-page .dnp-param-group-title{
  font-size:12px;line-height:18px;font-weight:600;letter-spacing:.02em;
  color:var(--dsw-alias-label-secondary,#61666b);
}
.nui-page .dnp-param-group-desc{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c)}

/* 单行参数：左边说明、右边控件 */
.nui-page .dnp-param-row{
  display:flex;align-items:center;gap:16px;min-width:0;
  padding:8px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
}
.nui-page .dnp-param-row:last-child{border-bottom:0}
.nui-page .dnp-param-main{flex:1 1 auto;min-width:0}
.nui-page .dnp-param-label{
  display:flex;align-items:center;gap:6px;
  font-size:13px;line-height:20px;font-weight:500;
  color:var(--dsw-alias-label-primary,#0f1115);
}
/* 已设值的小圆点：让用户一眼扫出"我改过哪些" */
.nui-page .dnp-param-dot{
  flex:none;width:5px;height:5px;border-radius:50%;
  background:var(--dsw-alias-brand-primary,#4176e6);
}
.nui-page .dnp-param-hint{
  margin-top:1px;font-size:11.5px;line-height:17px;
  color:var(--dsw-alias-label-tertiary,#81858c);overflow-wrap:anywhere;
}
.nui-page .dnp-param-ctlwrap{flex:none;display:flex;align-items:center;gap:6px}
.nui-page .dnp-param-ctl{width:168px}
.nui-page .dnp-param-ctl.nui-select{width:168px}

/**
 * 1.9.53：未设置的控件显示灰色「无」。
 *
 * 只给 select 用：文本框有原生 placeholder（「自动」「2048」这类提示更有信息量），
 * 而 select 的空值项必须显示点什么，否则看起来像控件坏了。
 * 用 data-empty 驱动 color，而不是塞一个假的 placeholder option ——
 * 那样会让展开列表里也出现一个不可选项。
 */
.nui-page .dnp-param-ctl[data-empty="1"]{
  color:var(--dsw-alias-label-tertiary,#81858c);
}
/* 展开列表里的「无」也要是灰的（select 内的 option 在部分平台上继承不了上面那条） */
.nui-page .dnp-param-ctl option[value=""]{
  color:var(--dsw-alias-label-tertiary,#81858c);
}

/**
 * 1.9.53：叉号放在输入框**左边**（用户要求）。
 *
 * 位置变化带来的两个调整：
 *   ① 它现在是「清除这个字段」的语义，不再跟在值后面像删除按钮，
 *      所以默认就要有可见的淡色底，不能只在 hover 时才出现；
 *   ② 未设置时它没有意义（没有值可清），直接隐藏但**保留占位**
 *      （visibility 而不是 display），否则控件会左右跳动。
 */
.nui-page .dnp-param-clear{
  appearance:none;flex:none;width:22px;height:22px;padding:0;
  border:0;border-radius:var(--dsw-radius-xs,4px);background:transparent;
  color:var(--dsw-alias-label-tertiary,#81858c);
  font-size:15px;line-height:22px;cursor:pointer;
  transition:background var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),
    color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-param-clear.is-off{visibility:hidden;pointer-events:none}
.nui-page .dnp-param-clear:hover{
  background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
  color:var(--dsw-alias-label-primary,#0f1115);
}
.nui-page .dnp-param-clear:focus-visible{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);
  outline-offset:1px;
}

/**
 * 1.9.54：滑杆行（用户要求「参考 LM Studio 那样做滑块」）。
 *
 * 布局与其它行不同：说明在上、滑轨在下**占满整行宽度**。
 * 左右布局不行——右侧控制列只有 168px，滑轨塞进去基本没法拖。
 * 所以滑杆行用 is-slider 修饰，改成上下结构。
 */
.nui-page .dnp-param-row.is-slider{
  flex-direction:column;align-items:stretch;gap:8px;
  padding:12px 0 14px;
}
.nui-page .dnp-param-slider{display:flex;align-items:center;gap:8px}
.nui-page .dnp-param-range{
  flex:1 1 auto;min-width:0;height:20px;margin:0;
  appearance:none;background:transparent;cursor:pointer;
}
/* 轨道：用 layer-2 做底，DSH 的重音色做已填充段 */
.nui-page .dnp-param-range::-webkit-slider-runnable-track{
  height:4px;border-radius:2px;
  background:var(--dsw-alias-border-l3,rgba(0,0,0,.12));
}
.nui-page .dnp-param-range::-moz-range-track{
  height:4px;border-radius:2px;
  background:var(--dsw-alias-border-l3,rgba(0,0,0,.12));
}
.nui-page .dnp-param-range::-webkit-slider-thumb{
  appearance:none;width:14px;height:14px;margin-top:-5px;
  border-radius:50%;border:1px solid var(--dsw-alias-border-l4,rgba(0,0,0,.16));
  background:var(--dsw-alias-settings-card-fill,#fff);
  box-shadow:var(--dsw-shadow-lv1,0 2px 4px rgba(0,0,0,.05));
  transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-param-range::-moz-range-thumb{
  width:14px;height:14px;border-radius:50%;
  border:1px solid var(--dsw-alias-border-l4,rgba(0,0,0,.16));
  background:var(--dsw-alias-settings-card-fill,#fff);
  box-shadow:var(--dsw-shadow-lv1,0 2px 4px rgba(0,0,0,.05));
}
.nui-page .dnp-param-range:hover::-webkit-slider-thumb{transform:scale(1.1)}
.nui-page .dnp-param-range:focus-visible{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);
  outline-offset:2px;border-radius:2px;
}
/* 数值框：滑轨右侧，既显示当前值也可直接敲精确值 */
.nui-page .dnp-param-numwrap{display:flex;align-items:center;gap:6px;flex:none}
.nui-page .dnp-param-num{width:96px;height:26px;font-size:12px;text-align:right}
.nui-page .dnp-param-num:disabled{opacity:.55}
/* 「全部」按钮：n-gpu-layers 专用 —— all 与"拖到最大"是两回事 */
.nui-page .dnp-param-all{
  appearance:none;flex:none;height:26px;padding:0 9px;
  border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-settings-card-fill,#fff);
  color:var(--dsw-alias-label-secondary,#61666b);
  font-family:inherit;font-size:12px;line-height:24px;cursor:pointer;
}
.nui-page .dnp-param-all.is-on{
  border-color:var(--dsw-alias-brand-primary,#4176e6);
  color:var(--dsw-alias-brand-primary,#4176e6);font-weight:500;
}
.nui-page .dnp-param-all:hover{
  background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
}
/* 两端刻度：让用户知道滑轨的两头各是什么值 */
.nui-page .dnp-param-scale{
  display:flex;justify-content:space-between;
  font-size:11px;line-height:14px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}

/* 底栏左侧的改动摘要：告诉用户"这次保存到底改了什么" */
.nui-page .dnp-args-dirty{
  margin-right:auto;font-size:12px;line-height:18px;
  color:var(--dsw-alias-state-warn-primary,#d97706);
}
.nui-page .dnp-args-dirty.is-clean{color:var(--dsw-alias-label-tertiary,#81858c)}

@media (max-width:900px){
  .nui-page .dnp-param-row{flex-wrap:wrap;gap:8px}
  .nui-page .dnp-param-ctlwrap{width:100%;justify-content:flex-start}
  .nui-page .dnp-param-ctl{width:100%}
}

/* 1.9.49：模型启动参数弹窗的输入区（复用同一套弹窗外壳，只补字段样式） */
.nui-page .dnp-modal-field{display:flex;flex-direction:column;gap:6px}
.nui-page .dnp-modal-field-label{
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);
}
.nui-page .dnp-modal-textarea{
  width:100%;box-sizing:border-box;resize:vertical;min-height:64px;
  padding:8px 10px;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-primary,#0f1115);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
.nui-page .dnp-modal-textarea::placeholder{color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-modal-textarea:focus{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);
  outline-offset:0;border-color:transparent;
}
/* 已保存参数对照里的 code 要能换行，长参数不该撑破弹窗 */
.nui-page .dnp-modal-warn code{
  display:inline-block;max-width:100%;overflow-wrap:anywhere;
  font-size:11.5px;line-height:17px;
}

/**
 * 1.9.55：调用表行内操作列。
 *
 * 必须写在 PANEL_CSS 里（而不是 TOOLKIT_CSS）——因为 .nui-page .dnp-actions 的
 * margin-top:12px 也在 PANEL_CSS，同权重下后写的赢。
 * 上一版写在 TOOLKIT 里，被后面那条覆盖，于是「移除」按钮比同行文字低 12px。
 *
 * 权重用 .nui-page 前缀保持一致（0,2,0 → 0,3,0），确保胜出。
 */
.nui-page .dnp-calltable-row .dnp-actions{
  margin-top:0;
  gap:4px;
  flex-wrap:nowrap;
  justify-content:flex-end;
}

/** 1.9.58：其他框架槽位的折叠条（主表只显示当前框架） */
.nui-page .dnp-offbackend-bar{
  display:flex;align-items:center;gap:10px;
  margin-top:6px;padding:7px 10px;
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
}
.nui-page .dnp-offbackend-text{
  flex:1 1 auto;min-width:0;
  font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#81858c);
  overflow-wrap:anywhere;
}

@media (prefers-reduced-motion:reduce){
  .nui-page .dnp-modal-mask{animation:none}
  .nui-page .dnp-modal{animation:none}
}
@media (max-width:560px){
  .nui-page .dnp-modal-mask{padding:16px 12px;align-items:flex-end}
  .nui-page .dnp-modal{width:100%}
  .nui-page .dnp-modal-actions{flex-direction:column-reverse;align-items:stretch}
  .nui-page .dnp-modal-actions .nui-btn{width:100%}
}

/* ═══════════════════ 1.9.114 实时遥测控制台 ═══════════════════
   放在 PANEL_CSS 末尾（不是 TOOLKIT_CSS）：与 .nui-page .dnp-* 其余规则同权重，
   后写者胜，新块不会被前面的老规则压住。

   颜色一律走宿主 --dsw-* token —— 面板铁律：颜色字面量只许出现在 var() 的 fallback 里，
   不用 !important，不自造 --dnp-* 变量，不写 prefers-color-scheme。
   深浅色由宿主的 ui-theme 偏好决定（默认 system），面板不介入。 */

.nui-page .dnp-tele{
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(126px,1fr));
  gap:8px;
}

.nui-page .dnp-tile{
  position:relative;
  overflow:hidden;
  padding:9px 10px 8px 12px;
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
  transition:border-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease);
}
/* 左侧色条：这一格现在是什么状态（与侧边栏负载圆环同一套语义色） */
.nui-page .dnp-tile::before{
  content:"";
  position:absolute;left:0;top:0;bottom:0;width:2px;
  background:var(--dsw-alias-border-l3,rgba(0,0,0,.12));
  transition:background var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-tile[data-tone="ok"]::before{background:var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-tile[data-tone="warn"]::before{background:var(--dsw-alias-state-warn-primary,#f59e0b)}
.nui-page .dnp-tile[data-tone="fail"]::before{background:var(--dsw-alias-state-error-primary,#ec1313)}
.nui-page .dnp-tile[data-tone="info"]::before{background:var(--dsw-alias-state-business-primary,#4176e6)}

.nui-page .dnp-tile-top{display:flex;align-items:baseline;gap:4px;min-width:0}
.nui-page .dnp-tile-val{
  font-family:var(--ds-font-family-code,monospace);
  font-size:19px;line-height:24px;font-weight:600;
  color:var(--dsw-alias-label-primary,#1a1c1e);
  font-variant-numeric:tabular-nums;
}
.nui-page .dnp-tile-val.is-empty{color:var(--dsw-alias-label-tertiary,#81858c);font-weight:500}
.nui-page .dnp-tile-unit{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#81858c)}
.nui-page .dnp-tile-label{
  margin-top:1px;
  font-size:11px;line-height:15px;
  color:var(--dsw-alias-label-tertiary,#81858c);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.nui-page .dnp-tile-note{
  font-size:10px;line-height:13px;
  color:var(--dsw-alias-label-caption,#adb2b8);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}

.nui-page .dnp-spark{display:block;width:100%;height:20px;margin-top:4px;overflow:visible}
.nui-page .dnp-spark-line{
  fill:none;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;
  vector-effect:non-scaling-stroke;
  stroke:var(--dsw-alias-border-l4,rgba(0,0,0,.16));
}
.nui-page .dnp-spark-line[data-tone="ok"]{stroke:var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-spark-line[data-tone="warn"]{stroke:var(--dsw-alias-state-warn-primary,#f59e0b)}
.nui-page .dnp-spark-line[data-tone="fail"]{stroke:var(--dsw-alias-state-error-primary,#ec1313)}
.nui-page .dnp-spark-line[data-tone="info"]{stroke:var(--dsw-alias-state-business-primary,#4176e6)}

/* ── 拓扑：模型 → 推理后端 → OpenAI 端点 ──
   用 flex 行 + 连接线，而不是绝对定位的 SVG 节点：绝对坐标在窄栏下必然错位，
   flex 天然跟着容器收缩，永远不会把右侧节点挤出面板。 */
.nui-page .dnp-flow{display:flex;align-items:stretch;gap:6px;margin-top:12px;min-width:0}
.nui-page .dnp-flow-node{
  flex:0 1 auto;min-width:0;
  display:flex;flex-direction:column;justify-content:center;gap:1px;
  padding:7px 10px;
  border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
  transition:border-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease),
             background var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease),
             box-shadow var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-flow-node.is-on{
  border-color:var(--dsw-alias-state-business-primary,#4176e6);
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08));
  box-shadow:0 0 14px -8px var(--dsw-alias-state-business-primary,#4176e6);
}
.nui-page .dnp-flow-node.is-on[data-tone="ok"]{
  border-color:var(--dsw-alias-state-success-primary,#22c55e);
  box-shadow:0 0 14px -8px var(--dsw-alias-state-success-primary,#22c55e);
}
.nui-page .dnp-flow-name{
  font-size:11.5px;line-height:16px;
  color:var(--dsw-alias-label-primary,#1a1c1e);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.nui-page .dnp-flow-node.is-on .dnp-flow-name{color:var(--dsw-alias-label-primary,#1a1c1e)}
.nui-page .dnp-flow-sub{
  font-family:var(--ds-font-family-code,monospace);
  font-size:10px;line-height:13px;
  color:var(--dsw-alias-label-tertiary,#81858c);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.nui-page .dnp-flow-link{
  position:relative;flex:1 1 18px;min-width:12px;
  align-self:center;height:2px;border-radius:1px;overflow:hidden;
  background:var(--dsw-alias-border-l3,rgba(0,0,0,.12));
}
.nui-page .dnp-flow-link>i{
  position:absolute;top:0;left:0;width:36%;height:100%;border-radius:1px;
  background:var(--dsw-alias-state-business-primary,#4176e6);
  opacity:0;
}
.nui-page .dnp-flow.is-live .dnp-flow-link>i{opacity:1;animation:dnp-flow-run 1.3s var(--ds-ease-in-out,ease) infinite}
.nui-page .dnp-flow.is-live .dnp-flow-link:nth-of-type(2)>i{animation-delay:.3s}
@keyframes dnp-flow-run{
  from{transform:translateX(-110%)}
  to{transform:translateX(300%)}
}

/* ── 实时曲线 ── */
.nui-page .dnp-chart-head{
  display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  margin-top:12px;
  font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}
.nui-page .dnp-chart-key{display:inline-flex;align-items:center;gap:5px}
.nui-page .dnp-chart-key>i{width:10px;height:2px;border-radius:1px;background:var(--dsw-alias-border-l4,rgba(0,0,0,.16))}
.nui-page .dnp-chart-key.is-util>i{background:var(--dsw-alias-state-business-primary,#4176e6)}
.nui-page .dnp-chart-key.is-vram>i{background:var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-chart-key b{
  font-family:var(--ds-font-family-code,monospace);
  font-weight:600;color:var(--dsw-alias-label-secondary,#61666b);
  font-variant-numeric:tabular-nums;
}
.nui-page .dnp-chart{display:block;width:100%;height:92px;margin-top:6px;overflow:visible}
.nui-page .dnp-chart-grid{
  stroke:var(--dsw-alias-border-l1,rgba(0,0,0,.04));
  stroke-width:1;vector-effect:non-scaling-stroke;
}
.nui-page .dnp-chart-line{
  fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;
  vector-effect:non-scaling-stroke;
}
.nui-page .dnp-chart-line.is-util{stroke:var(--dsw-alias-state-business-primary,#4176e6)}
.nui-page .dnp-chart-line.is-vram{stroke:var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-chart-dot.is-util{fill:var(--dsw-alias-state-business-primary,#4176e6)}
.nui-page .dnp-chart-dot.is-vram{fill:var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-chart-empty{
  font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}

.nui-page .dnp-console-src{
  display:inline-flex;align-items:center;gap:6px;
  font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-tertiary,#81858c);
}

/* ── 槽位行 ──
   1.9.116：原来这里的 .dnp-slot.is-busy::after 顶部扫光已被 1.9.115 的
   ::before 流光取代，两条同时跑是重复绘制（同一张卡上两条动画、两次合成）。
   这里只保留背景过渡，扫光交给 1.9.115 那一条。 */
.nui-page .dnp-slot{
  transition:background var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease);
}

/* ── 阶段灯带：点亮段带辉光，进行中段加穿梭 ── */
.nui-page .dnp-lamp-seg{
  transition:background-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease),
             box-shadow var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease);
}
.nui-page .dnp-lamp-seg.is-on.info{box-shadow:0 0 10px -3px var(--dsw-alias-state-business-primary,#4176e6)}
.nui-page .dnp-lamp-seg.is-on.ok{box-shadow:0 0 10px -3px var(--dsw-alias-state-success-primary,#22c55e)}
.nui-page .dnp-lamp.is-error .dnp-lamp-seg{box-shadow:0 0 10px -3px var(--dsw-alias-state-error-primary,#ec1313)}

/* 关闭动效：用户要求或系统开启「减少动态效果」时，全部退回静态。 */
@media (prefers-reduced-motion:reduce){
  .nui-page .dnp-flow.is-live .dnp-flow-link>i{animation:none;opacity:1;width:100%}
  .nui-page .dnp-lamp-seg.is-active{animation:none}
}

/* ══════════════════════════════════════════════════════════════════════
   1.9.115 · 控制台外观（terminal-first）
   以 hearthcore-console 为基准：顶栏 + 模块导航 + 三栏面板 + 紧凑终端排版。
   纪律：颜色全部来自宿主 --dsw-* token（带字面色兜底），不新增全局变量前缀，
   不用 !important，不接管宿主深浅色。
   ══════════════════════════════════════════════════════════════════════ */

/* 控制台铺满可用宽度：工具层原来把每个直接子元素压到 860px 版心，三栏放不进去。 */
.nui-page > :not(.dnp-toast):not(.dnp-modal-mask){
  max-width:none;
  width:100%;
  margin-left:0;
  margin-right:0;
}

.nui-page{
  --hc-bg0:var(--dsw-alias-bg-module-platform,#07090d);
  --hc-bg1:var(--dsw-alias-settings-card-fill,#0c1016);
  --hc-bg2:var(--dsw-alias-bg-layer-2,#121822);
  --hc-bg3:var(--dsw-alias-bg-layer-3,#1a2230);
  --hc-line:var(--dsw-alias-border-l1,#1f2937);
  --hc-line2:var(--dsw-alias-border-l2,#2a3647);
  --hc-fg0:var(--dsw-alias-label-primary,#e8edf5);
  --hc-fg1:var(--dsw-alias-label-secondary,#a9b4c4);
  --hc-fg2:var(--dsw-alias-label-tertiary,#6f7c8f);
  --hc-fg3:var(--dsw-alias-label-caption,#4a5565);
  --hc-acc:var(--dsw-alias-state-success-primary,#3ddc97);
  --hc-cyan:var(--dsw-alias-state-business-primary,#4cc9f0);
  --hc-amber:var(--dsw-alias-state-warn-primary,#f5a524);
  --hc-red:var(--dsw-alias-state-error-primary,#ff5d5d);
  --hc-violet:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4cc9f0) 55%,var(--dsw-alias-state-error-primary,#ff5d5d));
  --hc-mono:var(--ds-font-family-code,ui-monospace,"Cascadia Code","JetBrains Mono",Consolas,"Microsoft YaHei",monospace);
  --hc-radius:10px;
  --hc-radius-sm:6px;
  --hc-ease:cubic-bezier(.22,.8,.28,1);
  --hc-dur:220ms;
  font-family:var(--dsw-font-family,inherit);
  font-size:13px;
  line-height:1.5;
  color:var(--hc-fg0);
  display:flex;
  flex-direction:column;
  gap:10px;
  min-width:0;
}

/* ───────── 顶栏 ───────── */
.nui-page .nui-top{
  display:flex;align-items:center;gap:12px;
  padding:8px 12px;min-width:0;
  background:color-mix(in srgb,var(--hc-bg1) 88%,transparent);
  border:1px solid var(--hc-line);
  border-radius:var(--hc-radius);
}
.nui-page .nui-brand{display:flex;align-items:center;gap:10px;min-width:0}
.nui-page .nui-brand-mark{
  width:26px;height:26px;border-radius:7px;flex:none;
  display:grid;place-items:center;
  color:var(--hc-acc);
  background:linear-gradient(135deg,color-mix(in srgb,var(--hc-acc) 26%,transparent),color-mix(in srgb,var(--hc-violet) 22%,transparent));
  border:1px solid color-mix(in srgb,var(--hc-acc) 40%,transparent);
  position:relative;overflow:hidden;
}
.nui-page .nui-brand-mark::after{
  content:"";position:absolute;inset:-40%;
  background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--hc-acc) 45%,transparent),transparent);
  transform:translateX(-120%);
  animation:hc-sweep 5.5s var(--hc-ease) infinite;
}
@keyframes hc-sweep{0%,70%{transform:translateX(-120%)}100%{transform:translateX(120%)}}
.nui-page .nui-brand-name{font-family:var(--hc-mono);font-weight:600;letter-spacing:.04em;font-size:13px;color:var(--hc-fg0);display:block;white-space:nowrap}
.nui-page .nui-brand-sub{font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg2);display:block;white-space:nowrap}
.nui-page .nui-top-sep{width:1px;align-self:stretch;background:var(--hc-line);flex:none}
.nui-page .nui-top-stats{display:flex;align-items:center;gap:14px;flex-wrap:wrap;min-width:0}
.nui-page .nui-kv{display:flex;align-items:baseline;gap:6px;font-family:var(--hc-mono);font-size:11px;white-space:nowrap}
.nui-page .nui-kv-k{color:var(--hc-fg3);text-transform:uppercase;letter-spacing:.08em;font-size:10px}
.nui-page .nui-kv-v{color:var(--hc-fg1)}
.nui-page .nui-kv-v.is-ok{color:var(--hc-acc)}
.nui-page .nui-kv-v.is-warn{color:var(--hc-amber)}
.nui-page .nui-top-right{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
.nui-page .nui-pill{
  display:inline-flex;align-items:center;gap:7px;
  padding:3px 10px 3px 8px;border-radius:999px;
  border:1px solid var(--hc-line2);background:var(--hc-bg2);
  font-family:var(--hc-mono);font-size:11px;color:var(--hc-fg1);
  white-space:nowrap;
}
.nui-page .nui-pill .nui-dot{width:7px;height:7px;border-radius:50%;background:var(--hc-fg3);position:relative;flex:none}
.nui-page .nui-pill.is-ok{border-color:color-mix(in srgb,var(--hc-acc) 45%,transparent);color:var(--hc-acc)}
.nui-page .nui-pill.is-ok .nui-dot{background:var(--hc-acc)}
.nui-page .nui-pill.is-ok .nui-dot::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1px solid var(--hc-acc);animation:hc-ping 1.8s var(--hc-ease) infinite}
.nui-page .nui-pill.is-warn{border-color:color-mix(in srgb,var(--hc-amber) 50%,transparent);color:var(--hc-amber)}
.nui-page .nui-pill.is-warn .nui-dot{background:var(--hc-amber);animation:hc-blink .9s steps(2) infinite}
.nui-page .nui-pill.is-err{border-color:color-mix(in srgb,var(--hc-red) 50%,transparent);color:var(--hc-red)}
.nui-page .nui-pill.is-err .nui-dot{background:var(--hc-red)}
@keyframes hc-ping{0%{transform:scale(.6);opacity:.9}100%{transform:scale(2.4);opacity:0}}
@keyframes hc-blink{50%{opacity:.25}}

/* ───────── 模块导航 ───────── */
.nui-page .nui-tabs{
  display:flex;align-items:center;gap:10px;
  padding:6px 8px;margin:0;
  background:color-mix(in srgb,var(--hc-bg1) 88%,transparent);
  border:1px solid var(--hc-line);border-radius:var(--hc-radius);
  overflow:visible;
}
.nui-page .nui-tab-list{display:flex;gap:6px;flex-wrap:wrap;min-width:0}
.nui-page .nui-tab{
  appearance:none;border:1px solid transparent;background:transparent;color:var(--hc-fg2);
  font:inherit;cursor:pointer;position:relative;overflow:hidden;
  display:flex;align-items:center;gap:9px;
  padding:5px 12px;border-radius:var(--hc-radius-sm);
  transition:background var(--hc-dur) var(--hc-ease),color var(--hc-dur) var(--hc-ease),border-color var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-tab:hover{background:var(--hc-bg2);color:var(--hc-fg0)}
.nui-page .nui-tab[aria-selected="true"]{background:var(--hc-bg2);color:var(--hc-fg0);border-color:var(--hc-line2)}
.nui-page .nui-tab[aria-selected="true"]::before{
  content:"";position:absolute;left:0;top:0;bottom:0;width:2px;
  background:var(--hc-acc);box-shadow:0 0 10px var(--hc-acc);
}
.nui-page .nui-tab-ico{width:16px;height:16px;flex:none;color:var(--hc-fg3);transition:color var(--hc-dur) var(--hc-ease)}
.nui-page .nui-tab[aria-selected="true"] .nui-tab-ico{color:var(--hc-acc)}
.nui-page .nui-tab-text{display:flex;flex-direction:column;align-items:flex-start;line-height:1.2}
.nui-page .nui-tab-label{font-family:var(--hc-mono);font-size:12.5px}
.nui-page .nui-tab-sub{font-size:10px;color:var(--hc-fg3);white-space:nowrap}
.nui-page .nui-tab-badge{
  font-family:var(--hc-mono);font-size:10px;padding:1px 6px;border-radius:999px;
  background:var(--hc-bg3);color:var(--hc-fg2);border:1px solid var(--hc-line2);white-space:nowrap;
}
.nui-page .nui-tab-badge.is-warn{color:var(--hc-amber);border-color:color-mix(in srgb,var(--hc-amber) 50%,transparent);background:color-mix(in srgb,var(--hc-amber) 12%,var(--hc-bg2))}
.nui-page .nui-tab-badge[hidden]{display:none}
.nui-page .nui-nav-actions{margin-left:auto;display:flex;gap:6px;align-items:center;flex:none}

/* ───────── 视图容器 ───────── */
.nui-page .nui-views{display:flex;flex-direction:column;min-height:0;gap:10px}
.nui-page .nui-view{display:flex;flex-direction:column;gap:10px;min-height:0}
.nui-page .nui-view[hidden]{display:none}
.nui-page .nui-cols{
  display:grid;gap:10px;min-height:0;
  grid-template-columns:300px minmax(0,1fr) 380px;
  grid-template-areas:"frames hero console" "engines hero console";
  align-items:start;
}
.nui-page .nui-col{display:flex;flex-direction:column;gap:10px;min-width:0;min-height:0}
.nui-page .nui-cols[data-layout="start"]>.nui-sect:nth-child(1){grid-area:console}
.nui-page .nui-cols[data-layout="start"]>.nui-sect:nth-child(2){grid-area:hero}
.nui-page .nui-cols[data-layout="start"]>.nui-sect:nth-child(3){grid-area:engines}
.nui-page .nui-cols[data-layout="start"]>.nui-sect:nth-child(4){grid-area:frames}
.nui-page .nui-cols[data-layout="models"]{
  grid-template-columns:minmax(0,1fr) 440px;
  grid-template-areas:"m-call m-call" "m-lib m-dl" "m-lib m-rt";
}
.nui-page .nui-cols[data-layout="models"]>.nui-sect:nth-child(1){grid-area:m-call}
.nui-page .nui-cols[data-layout="models"]>.nui-sect:nth-child(2){grid-area:m-lib}
.nui-page .nui-cols[data-layout="models"]>.nui-sect:nth-child(3){grid-area:m-dl}
.nui-page .nui-cols[data-layout="models"]>.nui-sect:nth-child(4){grid-area:m-rt}
.nui-page .nui-cols[data-layout="settings"]{
  /* 两列自动流：OGA 之类的卡片会按硬件门控隐藏，写死区域名会让顺序错位 */
  grid-template-columns:minmax(0,1fr) minmax(0,1fr);
  grid-auto-flow:row;
  align-items:start;
}
@media (max-width:1100px){
  .nui-page .nui-cols[data-layout="models"],
  .nui-page .nui-cols[data-layout="settings"]{grid-template-columns:minmax(0,1fr);grid-template-areas:none}
}
.nui-page .nui-cols[data-layout="diag"]{grid-template-columns:minmax(0,1fr) 360px;grid-template-areas:"diag-main diag-side"}
.nui-page .nui-cols[data-layout="diag"]>.nui-sect:nth-child(1){grid-area:diag-side}
.nui-page .nui-cols[data-layout="diag"]>.nui-sect:nth-child(2){grid-area:diag-main}

/* ───────── 卡片 / 面板 ───────── */
.nui-page .nui-card{
  background:color-mix(in srgb,var(--hc-bg1) 92%,transparent);
  border:1px solid var(--hc-line);border-radius:var(--hc-radius);
  box-shadow:none;overflow:hidden;
  animation:hc-panel-in 460ms var(--hc-ease) both;
}
@keyframes hc-panel-in{from{transform:translateY(8px)}}
.nui-page .nui-card-head{
  display:flex;align-items:center;gap:8px;white-space:nowrap;
  overflow:hidden;
  padding:8px 12px;border-bottom:1px solid var(--hc-line);
  font-family:var(--hc-mono);font-size:11px;font-weight:500;
  letter-spacing:.1em;text-transform:uppercase;color:var(--hc-fg2);
  flex:none;
}
.nui-page .nui-card-head svg{width:13px;height:13px;opacity:.75}
.nui-page .nui-card-body{padding:10px 12px;min-height:0}
.nui-page .nui-spacer{margin-left:auto;display:flex;align-items:center;gap:6px}
.nui-page .nui-caption{font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg3)}
.nui-page .nui-sect{min-width:0}
.nui-page .nui-sect-head{display:flex;align-items:baseline;gap:8px;margin-bottom:6px}
.nui-page .nui-sect-title{font-family:var(--hc-mono);font-size:11.5px;color:var(--hc-fg0);letter-spacing:.04em}
.nui-page .nui-sect-side{margin-left:auto;font-size:10.5px;color:var(--hc-fg3)}
.nui-page .dnp-sect-gap{margin-top:10px}

/* ───────── 行 / 字段 ───────── */
.nui-page .nui-rows{border-top:1px solid transparent}
.nui-page .nui-row{
  display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;
  padding:8px 12px;border-bottom:1px solid var(--hc-line);
  transition:background var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-row:last-child{border-bottom:0}
.nui-page .nui-row:hover{background:color-mix(in srgb,var(--hc-bg3) 55%,transparent)}
.nui-page .nui-row.is-stack{grid-template-columns:minmax(0,1fr)}
.nui-page .nui-row-main{min-width:0}
.nui-page .nui-row-title{
  font-family:var(--hc-mono);font-size:12px;color:var(--hc-fg0);
  display:flex;align-items:center;gap:6px;flex-wrap:wrap;
  overflow:hidden;text-overflow:ellipsis;
}
.nui-page .nui-row-desc{font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg2);margin-top:2px;overflow-wrap:anywhere}
.nui-page .nui-row-note{font-size:10.5px;color:var(--hc-fg3);margin-top:2px;overflow-wrap:anywhere}
.nui-page .nui-row-ctl{display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.nui-page .nui-empty{padding:20px 12px;text-align:center;color:var(--hc-fg3);font-family:var(--hc-mono);font-size:11.5px}
.nui-page .dnp-tagline{display:inline-flex;gap:4px;flex-wrap:wrap}

/* ───────── 按钮 ───────── */
.nui-page .nui-btn{
  appearance:none;border:1px solid var(--hc-line2);background:var(--hc-bg2);color:var(--hc-fg0);
  font:inherit;font-family:var(--hc-mono);font-size:11.5px;
  padding:5px 11px;border-radius:var(--hc-radius-sm);
  display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;
  transition:background var(--hc-dur) var(--hc-ease),border-color var(--hc-dur) var(--hc-ease),color var(--hc-dur) var(--hc-ease),transform 120ms var(--hc-ease);
}
.nui-page .nui-btn svg{width:13px;height:13px}
.nui-page .nui-btn:hover:not(:disabled){background:var(--hc-bg3);border-color:var(--hc-fg3)}
.nui-page .nui-btn:active:not(:disabled){transform:translateY(1px)}
.nui-page .nui-btn:disabled{opacity:.42;cursor:not-allowed}
.nui-page .nui-btn:focus-visible{outline:2px solid var(--hc-acc);outline-offset:2px}
.nui-page .nui-btn.primary{
  background:linear-gradient(180deg,color-mix(in srgb,var(--hc-acc) 24%,var(--hc-bg2)),color-mix(in srgb,var(--hc-acc) 12%,var(--hc-bg2)));
  border-color:color-mix(in srgb,var(--hc-acc) 55%,transparent);color:var(--hc-acc);
}
.nui-page .nui-btn.primary:hover:not(:disabled){background:linear-gradient(180deg,color-mix(in srgb,var(--hc-acc) 34%,var(--hc-bg2)),color-mix(in srgb,var(--hc-acc) 18%,var(--hc-bg2)))}
.nui-page .nui-btn.secondary{background:var(--hc-bg2);border-color:var(--hc-line2);color:var(--hc-fg0)}
.nui-page .nui-btn.secondary:hover:not(:disabled){border-color:var(--hc-fg3)}
.nui-page .nui-btn.ghost{background:transparent;border-color:transparent;color:var(--hc-fg1)}
.nui-page .nui-btn.ghost:hover:not(:disabled){background:var(--hc-bg3);color:var(--hc-fg0)}
.nui-page .nui-btn.danger{color:var(--hc-red);border-color:color-mix(in srgb,var(--hc-red) 45%,transparent)}
.nui-page .nui-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--hc-red) 12%,var(--hc-bg2))}
.nui-page .nui-btn.sm{padding:2px 8px;font-size:10.5px;border-radius:5px}
.nui-page .nui-btn.is-loading{opacity:.7}
.nui-page .nui-btn.is-loading::before{
  content:"";width:10px;height:10px;border-radius:50%;flex:none;
  border:2px solid color-mix(in srgb,currentColor 25%,transparent);border-top-color:currentColor;
  animation:hc-spin .7s linear infinite;
}
@keyframes hc-spin{to{transform:rotate(360deg)}}

/* ───────── 输入 / 下拉 ───────── */
.nui-page .nui-input,.nui-page .nui-select{
  background:var(--hc-bg2);border:1px solid var(--hc-line2);border-radius:var(--hc-radius-sm);
  color:var(--hc-fg0);font:inherit;font-family:var(--hc-mono);font-size:11.5px;
  padding:5px 9px;min-width:0;
  transition:border-color var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-input:focus-visible,.nui-page .nui-select:focus-visible{outline:2px solid var(--hc-acc);outline-offset:1px}
.nui-page .nui-input.is-wide{width:100%}
.nui-page .nui-input:disabled{opacity:.55}
.nui-page .nui-mono{font-family:var(--hc-mono)}
.nui-page .nui-label{font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg2);letter-spacing:.04em}

/* ───────── 开关 ───────── */
.nui-page .nui-switch{
  appearance:none;border:0;background:var(--hc-line2);cursor:pointer;padding:0;flex:none;
  width:30px;height:17px;border-radius:999px;position:relative;
  transition:background var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-switch::after{
  content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;
  background:var(--hc-fg1);transition:transform var(--hc-dur) var(--hc-ease),background var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-switch.on{background:color-mix(in srgb,var(--hc-acc) 55%,transparent)}
.nui-page .nui-switch.on::after{transform:translateX(13px);background:var(--hc-acc)}
.nui-page .nui-switch:focus-visible{outline:2px solid var(--hc-acc);outline-offset:2px}
.nui-page .nui-switch:disabled{opacity:.45;cursor:not-allowed}

/* ───────── 标签 / 圆点 / 提示条 ───────── */
.nui-page .nui-tag{
  font-family:var(--hc-mono);font-size:9.5px;padding:1px 6px;border-radius:4px;
  border:1px solid var(--hc-line2);color:var(--hc-fg2);white-space:nowrap;line-height:1.5;
}
.nui-page .nui-tag.ok{color:var(--hc-acc);border-color:color-mix(in srgb,var(--hc-acc) 40%,transparent)}
.nui-page .nui-tag.warn{color:var(--hc-amber);border-color:color-mix(in srgb,var(--hc-amber) 45%,transparent)}
.nui-page .nui-tag.err,.nui-page .nui-tag.fail{color:var(--hc-red);border-color:color-mix(in srgb,var(--hc-red) 45%,transparent)}
.nui-page .nui-tag.info{color:var(--hc-cyan);border-color:color-mix(in srgb,var(--hc-cyan) 40%,transparent)}
.nui-page .nui-dot{width:7px;height:7px;border-radius:50%;background:var(--hc-fg3);flex:none;display:inline-block}
.nui-page .nui-dot.ok{background:var(--hc-acc)}
.nui-page .nui-dot.warn{background:var(--hc-amber)}
.nui-page .nui-dot.err,.nui-page .nui-dot.fail{background:var(--hc-red)}
.nui-page .nui-dot.info{background:var(--hc-cyan)}
.nui-page .nui-dot.is-live{box-shadow:0 0 0 3px color-mix(in srgb,currentColor 16%,transparent)}

.nui-page .nui-note{
  display:flex;gap:8px;align-items:flex-start;
  margin:8px 0;padding:8px 10px;border-radius:var(--hc-radius-sm);
  border:1px solid var(--hc-line2);background:var(--hc-bg2);
  font-size:11.5px;color:var(--hc-fg1);
}
.nui-page .nui-note.warn{border-color:color-mix(in srgb,var(--hc-amber) 45%,transparent);background:color-mix(in srgb,var(--hc-amber) 8%,var(--hc-bg1))}
.nui-page .nui-note.ok{border-color:color-mix(in srgb,var(--hc-acc) 40%,transparent)}
.nui-page .nui-note.err{border-color:color-mix(in srgb,var(--hc-red) 45%,transparent);background:color-mix(in srgb,var(--hc-red) 8%,var(--hc-bg1))}
.nui-page .nui-note-title{font-family:var(--hc-mono);font-size:11.5px;color:var(--hc-fg0);margin-bottom:2px}
.nui-page .nui-note-main{min-width:0}
.nui-page .nui-inline{display:flex;gap:6px;align-items:center}

/* ───────── 框架列表（radiogroup） ───────── */
.nui-page .dnp-modes{display:flex;flex-direction:column;gap:6px}
.nui-page .dnp-mode{
  --c:var(--hc-fg2);
  position:relative;display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:9px;
  padding:8px 10px;border:1px solid var(--hc-line);border-radius:var(--hc-radius-sm);
  background:var(--hc-bg2);cursor:pointer;
  transition:border-color var(--hc-dur) var(--hc-ease),background var(--hc-dur) var(--hc-ease),transform 160ms var(--hc-ease);
}
.nui-page .dnp-mode:hover{border-color:var(--hc-line2);background:var(--hc-bg3);transform:translateX(2px)}
.nui-page .dnp-mode input{position:absolute;opacity:0;width:1px;height:1px;pointer-events:none}
.nui-page .dnp-mode[data-selected="true"]{border-color:color-mix(in srgb,var(--hc-acc) 55%,transparent);background:color-mix(in srgb,var(--hc-acc) 8%,var(--hc-bg2))}
.nui-page .dnp-mode[data-selected="true"]::before{
  content:"";position:absolute;left:-1px;top:18%;bottom:18%;width:2px;border-radius:2px;
  background:var(--hc-acc);box-shadow:0 0 10px var(--hc-acc);
}
.nui-page .dnp-mode::after{
  content:"";width:22px;height:22px;border-radius:6px;flex:none;
  background:color-mix(in srgb,var(--hc-acc) 14%,transparent);
  grid-column:1;grid-row:1;justify-self:start;
}
.nui-page .dnp-mode-main{grid-column:2;grid-row:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.nui-page .dnp-mode-title{font-family:var(--hc-mono);font-size:11.5px;color:var(--hc-fg0);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.nui-page .dnp-mode-desc{font-size:10px;color:var(--hc-fg2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ───────── 英雄区 ───────── */
.nui-page .dnp-hero{display:block}
.nui-page .dnp-hero-top{display:grid;grid-template-columns:auto minmax(0,1fr);gap:16px;align-items:center}
.nui-page .dnp-hero-main{min-width:0;display:flex;flex-direction:column;gap:8px}
.nui-page .dnp-hero-text{min-width:0;font-size:15px;font-weight:600;letter-spacing:-.01em;color:var(--hc-fg0);display:flex;flex-direction:column;gap:6px}
.nui-page .dnp-hero-sub{
  display:flex;gap:8px;flex-wrap:wrap;align-items:center;
  font-family:var(--hc-mono);font-size:10.5px;font-weight:400;color:var(--hc-fg2);
}
.nui-page .dnp-hero-sub span[aria-hidden]{color:var(--hc-fg3)}
.nui-page .dnp-gauge{position:relative;width:104px;height:104px;flex:none}
.nui-page .dnp-gauge svg{width:100%;height:100%;transform:rotate(-90deg)}
.nui-page .dnp-gauge .track{fill:none;stroke:var(--hc-line2);stroke-width:8}
.nui-page .dnp-gauge .arc{fill:none;stroke:var(--hc-acc);stroke-width:8;stroke-linecap:round;transition:stroke-dashoffset 520ms var(--hc-ease),stroke 300ms var(--hc-ease)}
.nui-page .dnp-gauge-center{position:absolute;inset:0;display:grid;place-content:center;text-align:center}
.nui-page .dnp-gauge-num{font-family:var(--hc-mono);font-size:23px;font-weight:600;line-height:1;letter-spacing:-.02em}
.nui-page .dnp-gauge-unit{font-family:var(--hc-mono);font-size:9px;color:var(--hc-fg2);margin-top:3px;letter-spacing:.1em}

/* 启动阶段 */
.nui-page .dnp-stage{display:flex;gap:6px;margin-top:10px}
.nui-page .dnp-stage-seg{flex:1;height:4px;border-radius:2px;background:var(--hc-line2);position:relative;overflow:hidden}
.nui-page .dnp-stage-seg.done{background:var(--hc-acc)}
.nui-page .dnp-stage-seg.active{background:color-mix(in srgb,var(--hc-amber) 30%,var(--hc-line2))}
.nui-page .dnp-stage-seg.active::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,var(--hc-amber),transparent);animation:hc-shuttle 1.15s var(--hc-ease) infinite}
@keyframes hc-shuttle{from{transform:translateX(-100%)}to{transform:translateX(100%)}}

/* 接入地址 */
.nui-page .dnp-addr{
  margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  padding:7px 10px;border:1px dashed var(--hc-line2);border-radius:var(--hc-radius-sm);
  background:color-mix(in srgb,var(--hc-bg2) 70%,transparent);
  font-family:var(--hc-mono);font-size:11px;color:var(--hc-fg1);
}
.nui-page .dnp-addr .nui-label{color:var(--hc-fg3)}
.nui-page .dnp-addr .nui-mono{color:var(--hc-cyan);overflow-wrap:anywhere}

/* ───────── 槽位矩阵 ───────── */
.nui-page .dnp-slot-head{
  display:flex;align-items:center;gap:8px;margin-top:14px;padding-top:12px;
  border-top:1px solid var(--hc-line);
  font-family:var(--hc-mono);font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--hc-fg2);
}
.nui-page .dnp-slot-head-side{margin-left:auto;color:var(--hc-fg3);letter-spacing:0;text-transform:none}
.nui-page .dnp-slot-grid{
  display:grid;grid-template-columns:repeat(auto-fill,minmax(244px,1fr));gap:8px;
  margin-top:8px;
}
.nui-page .dnp-slot{
  --c:var(--hc-fg3);
  position:relative;overflow:hidden;
  border:1px solid var(--hc-line);border-radius:var(--hc-radius-sm);
  background:var(--hc-bg2);padding:9px 10px;
  display:flex;flex-wrap:wrap;align-items:center;gap:7px;
  transition:border-color var(--hc-dur) var(--hc-ease),background var(--hc-dur) var(--hc-ease),transform 200ms var(--hc-ease);
}
.nui-page .dnp-slot:hover{border-color:var(--hc-line2);transform:translateY(-2px)}
.nui-page .dnp-slot.is-busy{border-color:color-mix(in srgb,var(--hc-cyan) 40%,var(--hc-line));background:color-mix(in srgb,var(--hc-cyan) 6%,var(--hc-bg2))}
.nui-page .dnp-slot.is-busy::before{content:"";position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,var(--hc-cyan),transparent);animation:hc-shuttle 1.4s var(--hc-ease) infinite}
.nui-page .dnp-slot-name{flex:1 1 100%;min-width:0;display:flex;align-items:center;gap:6px;overflow:hidden}
.nui-page .dnp-slot-role{font-family:var(--hc-mono);font-size:9.5px;padding:1px 6px;border-radius:4px;background:color-mix(in srgb,var(--hc-acc) 14%,transparent);color:var(--hc-acc);flex:none}
.nui-page .dnp-slot-name-text{flex:1 1 auto;min-width:0;font-family:var(--hc-mono);font-size:11.5px;color:var(--hc-fg0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page .dnp-slot-state-inline{font-family:var(--hc-mono);font-size:10px;color:var(--hc-fg2);flex:none}
.nui-page .dnp-slot-frame{font-family:var(--hc-mono);font-size:9.5px;color:var(--hc-fg3);border:1px solid var(--hc-line2);border-radius:4px;padding:0 5px;flex:none}
.nui-page .dnp-slot-secondary{font-family:var(--hc-mono);font-size:10px;color:var(--hc-fg3)}
.nui-page .dnp-slot-pin{margin-left:auto}

/* ───────── 遥测 ───────── */
.nui-page .dnp-console-src{max-width:62%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page .dnp-tele{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.nui-page .dnp-tile{border:1px solid var(--hc-line);border-radius:var(--hc-radius-sm);background:var(--hc-bg2);padding:8px 9px;position:relative;overflow:hidden}
.nui-page .dnp-tile-label{font-family:var(--hc-mono);font-size:9.5px;color:var(--hc-fg3);letter-spacing:.08em;text-transform:uppercase}
.nui-page .dnp-tile-top{display:flex;align-items:baseline;gap:4px}
.nui-page .dnp-tile-val{font-family:var(--hc-mono);font-size:19px;font-weight:600;letter-spacing:-.02em}
.nui-page .dnp-tile-val.is-empty{color:var(--hc-fg3)}
.nui-page .dnp-tile-unit{font-family:var(--hc-mono);font-size:10px;color:var(--hc-fg2)}
.nui-page .dnp-tile-note{font-family:var(--hc-mono);font-size:9.5px;color:var(--hc-fg3);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page .dnp-tile[data-tone="fail"] .dnp-tile-val{color:var(--hc-red)}
.nui-page .dnp-tile[data-tone="warn"] .dnp-tile-val{color:var(--hc-amber)}
.nui-page .dnp-tile[data-tone="ok"] .dnp-tile-val{color:var(--hc-acc)}
.nui-page .dnp-spark{position:absolute;right:0;bottom:0;width:58px;height:24px;opacity:.7}
.nui-page .dnp-spark-line{fill:none;stroke:var(--hc-acc);stroke-width:1.6}
.nui-page .dnp-spark-line[data-tone="warn"]{stroke:var(--hc-amber)}
.nui-page .dnp-spark-line[data-tone="fail"]{stroke:var(--hc-red)}
.nui-page .dnp-chart-wrap{position:relative;height:96px;margin-top:8px}
.nui-page .dnp-chart{width:100%;height:96px;display:block}
.nui-page .dnp-chart-grid{stroke:var(--hc-line);stroke-width:1}
.nui-page .dnp-chart-line{fill:none;stroke-width:1.6}
.nui-page .dnp-chart-line.is-util{stroke:var(--hc-acc)}
.nui-page .dnp-chart-line.is-vram{stroke:var(--hc-cyan)}
.nui-page .dnp-flow{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;overflow:hidden;margin-top:8px}
.nui-page .dnp-flow-node{
  flex:1 1 0;min-width:0;border:1px solid var(--hc-line2);border-radius:var(--hc-radius-sm);
  background:var(--hc-bg2);padding:6px 8px;display:flex;flex-direction:column;gap:1px;
}
.nui-page .dnp-flow-node.is-on{border-color:color-mix(in srgb,var(--hc-acc) 45%,transparent);background:color-mix(in srgb,var(--hc-acc) 8%,var(--hc-bg2))}
.nui-page .dnp-flow-name{font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page .dnp-flow-sub{font-family:var(--hc-mono);font-size:9px;color:var(--hc-fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nui-page .dnp-flow-link{flex:none;width:18px;height:1px;background:var(--hc-line2);position:relative;display:flex;align-items:center;justify-content:center}
.nui-page .dnp-flow.is-live .dnp-flow-link>i{content:"";width:5px;height:5px;border-radius:50%;background:var(--hc-cyan);animation:hc-flow 1.1s linear infinite}
.nui-page .dnp-flow-link>i{display:block;width:5px;height:5px;border-radius:50%;background:var(--hc-line2)}
@keyframes hc-flow{from{transform:translateX(-9px);opacity:0}50%{opacity:1}to{transform:translateX(9px);opacity:0}}

/* ───────── 日志 / 诊断 ───────── */
.nui-page .dnp-pre{
  margin:0;padding:9px 11px;font-family:var(--hc-mono);font-size:10.5px;line-height:1.65;color:var(--hc-fg1);
  overflow:auto;max-height:280px;background:color-mix(in srgb,var(--hc-bg0) 55%,transparent);
  border:1px solid var(--hc-line);border-radius:var(--hc-radius-sm);white-space:pre-wrap;overflow-wrap:anywhere;
}
.nui-page .dnp-kv{display:flex;gap:8px;flex-wrap:wrap;font-family:var(--hc-mono);font-size:10.5px;color:var(--hc-fg2);padding:6px 0}
.nui-page .dnp-kv .nui-mono{color:var(--hc-fg1)}
.nui-page .dnp-details-body{padding:8px 0 0}
.nui-page .dnp-chev{width:8px;height:8px;border-right:1px solid var(--hc-fg3);border-bottom:1px solid var(--hc-fg3);transform:rotate(45deg);margin-left:auto}
.nui-page .dnp-fold{font-size:11px}
.nui-page .dnp-fold summary{cursor:pointer;color:var(--hc-fg2);font-family:var(--hc-mono);font-size:10.5px;padding:6px 0}

/* ───────── Toast / 模态 ───────── */
.nui-page .dnp-toast{
  position:fixed;right:16px;bottom:64px;z-index:40;pointer-events:auto;
  min-width:240px;max-width:360px;padding:9px 12px;border-radius:var(--hc-radius-sm);
  background:var(--hc-bg2);border:1px solid var(--hc-line2);border-left:3px solid var(--hc-acc);
  font-family:var(--hc-mono);font-size:11px;color:var(--hc-fg1);
  box-shadow:var(--dsw-shadow-lv3,0 12px 32px -12px rgba(0,0,0,.6));
  animation:hc-toast-in 300ms var(--hc-ease) both;
}
@keyframes hc-toast-in{from{opacity:0;transform:translateX(24px) scale(.96)}}
.nui-page .dnp-toast-title{color:var(--hc-fg0);font-weight:600;margin-bottom:2px}
.nui-page .dnp-toast-main{display:block}
.nui-page .dnp-toast-close{position:absolute;right:6px;top:4px;border:0;background:none;color:var(--hc-fg3);cursor:pointer;font-size:14px;line-height:1}
.nui-page .dnp-toast{position:fixed}
.nui-page .dnp-toast .dnp-toast-close{position:absolute}
.nui-page .dnp-note{}

/* 弹窗沿用旧结构，仅换色 */
.nui-page .dnp-modal-mask{background:color-mix(in srgb,var(--hc-bg0) 72%,transparent);backdrop-filter:blur(3px)}
.nui-page .dnp-modal{background:var(--hc-bg1);border:1px solid var(--hc-line2)}
.nui-page .dnp-modal-head{border-bottom:1px solid var(--hc-line);font-family:var(--hc-mono);font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--hc-fg2)}

/* ───────── 页脚命令栏 ───────── */
.nui-page .nui-cmdbar{
  display:flex;align-items:center;gap:10px;padding:7px 12px;
  background:color-mix(in srgb,var(--hc-bg1) 92%,transparent);
  border:1px solid var(--hc-line);border-radius:var(--hc-radius);
  font-family:var(--hc-mono);
}
.nui-page .nui-cmd-prompt{color:var(--hc-acc);font-size:11.5px;white-space:nowrap;display:flex;align-items:center;gap:6px}
.nui-page .nui-cmd-prompt span:last-child{color:var(--hc-fg3)}
.nui-page .nui-cmd-input{
  flex:1;min-width:0;background:transparent;border:0;outline:0;color:var(--hc-fg0);
  font:inherit;font-family:var(--hc-mono);font-size:11.5px;
}
.nui-page .nui-cmd-input::placeholder{color:var(--hc-fg3)}
.nui-page .nui-cmd-hints{display:flex;gap:6px;flex-wrap:wrap}
.nui-page .nui-chip{
  appearance:none;border:1px solid var(--hc-line2);background:var(--hc-bg2);color:var(--hc-fg2);
  font:inherit;font-family:var(--hc-mono);font-size:10px;padding:1px 7px;border-radius:4px;cursor:pointer;
  transition:color var(--hc-dur) var(--hc-ease),border-color var(--hc-dur) var(--hc-ease),background var(--hc-dur) var(--hc-ease);
}
.nui-page .nui-chip:hover{color:var(--hc-acc);border-color:color-mix(in srgb,var(--hc-acc) 50%,transparent);background:color-mix(in srgb,var(--hc-acc) 8%,var(--hc-bg2))}

/* ───────── 窄屏 ───────── */
@media (max-width:1360px){
  .nui-page .nui-cols{grid-template-columns:260px minmax(0,1fr) 340px}
}
@media (max-width:1180px){
  .nui-page .nui-top{gap:10px}
  .nui-page .nui-top-stats{gap:10px}
  .nui-page .nui-tab-sub{display:none}
}
@media (max-width:1100px){
  .nui-page .nui-cols{
    grid-template-columns:minmax(0,1fr);
    grid-template-areas:"hero" "frames" "engines" "console";
  }
}
@media (max-width:840px){
  .nui-page .nui-top{flex-wrap:wrap;row-gap:6px}
  .nui-page .nui-top-sep{display:none}
  .nui-page .nui-top-stats{order:3;width:100%;gap:8px 12px}
  .nui-page .nui-tabs{flex-wrap:wrap;row-gap:6px}
  .nui-page .nui-tab-list{flex-wrap:nowrap;overflow-x:auto;width:100%;scrollbar-width:none}
  .nui-page .nui-tab-list::-webkit-scrollbar{display:none}
  .nui-page .nui-tab{flex:none}
  .nui-page .nui-nav-actions{margin-left:0;width:100%}
  .nui-page .nui-nav-actions .nui-btn{flex:1;justify-content:center}
  .nui-page .dnp-hero{grid-template-columns:1fr;gap:12px}
  .nui-page .dnp-gauge{margin:0 auto}
  .nui-page .dnp-slot-grid{grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr))}
  .nui-page .nui-cmdbar{flex-wrap:wrap}
  .nui-page .nui-cmd-hints{display:none}
}
@media (max-width:560px){
  .nui-page .dnp-tele{grid-template-columns:1fr}
  .nui-page .dnp-flow{flex-wrap:wrap}
  .nui-page .nui-row{grid-template-columns:minmax(0,1fr)}
  .nui-page .nui-row-ctl{justify-content:flex-start}
}
@media (prefers-reduced-motion:reduce){
  .nui-page .nui-brand-mark::after,
  .nui-page .nui-pill.is-ok .nui-dot::after,
  .nui-page .nui-pill.is-warn .nui-dot,
  .nui-page .dnp-stage-seg.active::after,
  .nui-page .dnp-slot.is-busy::before,
  .nui-page .dnp-flow.is-live .dnp-flow-link>i,
  .nui-page .nui-card{animation:none}
}

/* ══════════════════════════════════════════════════════════════════════
   1.9.116 · 向演示版（hearthcore-console）观感对齐 —— 纯皮肤，不动结构

   只做四件事：页面底终端网格、卡片头分节方块、框架列表按框架上色并把空方块
   画成芯片、槽位卡左侧状态色条。结构、DOM、data-testid 一律不动。

   纪律不变：颜色全部派生自宿主 --dsw-* token（经 --hc-* 中转），
   不用 !important，不接管宿主深浅色 —— 深浅色仍由宿主 ui-theme 决定（默认随系统）。
   ══════════════════════════════════════════════════════════════════════ */

.nui-page{
  --hc-grid:color-mix(in srgb,var(--hc-line) 42%,transparent);
  --hc-glow-acc:color-mix(in srgb,var(--hc-acc) 45%,transparent);
}

/* 页面底：极淡的终端网格。只在卡片之间的缝隙露出来，卡片本身不透明所以看不见。 */
.nui-page{
  background-color:var(--hc-bg0);
  background-image:
    linear-gradient(var(--hc-grid) 1px,transparent 1px),
    linear-gradient(90deg,var(--hc-grid) 1px,transparent 1px);
  background-size:28px 28px;
  background-position:-1px -1px;
}

/* 卡片头：左侧一枚发光小方块，卡片之间靠它分节（终端里常见的段落标记）。 */
.nui-page .nui-card-head::before{
  content:"";width:5px;height:5px;border-radius:1px;flex:none;
  background:var(--hc-acc);box-shadow:0 0 8px var(--hc-glow-acc);
}

/* 框架列表：每个框架一个色相。按 data-testid 命中，不改 DOM。 */
.nui-page .dnp-mode[data-testid="dnp-mode-flm"]{--c:var(--hc-violet)}
.nui-page .dnp-mode[data-testid="dnp-mode-llamacpp-cuda"]{--c:var(--hc-acc)}
.nui-page .dnp-mode[data-testid="dnp-mode-llamacpp-vulkan"]{--c:var(--hc-amber)}
.nui-page .dnp-mode[data-testid="dnp-mode-llamacpp-rocm"]{--c:var(--hc-red)}
.nui-page .dnp-mode[data-testid="dnp-mode-strata"]{--c:var(--hc-cyan)}
.nui-page .dnp-mode[data-testid="dnp-mode-amd-hybrid"]{--c:var(--hc-cyan)}

/* 1.9.115 留的图标位是个空方块；这里画成芯片：外框 + 中心方核 + 柔光。 */
.nui-page .dnp-mode::after{
  border:1px solid color-mix(in srgb,var(--c) 38%,transparent);
  background:
    linear-gradient(var(--c),var(--c)) center/7px 7px no-repeat,
    color-mix(in srgb,var(--c) 14%,transparent);
  box-shadow:0 0 12px -6px var(--c);
}
.nui-page .dnp-mode[data-selected="true"]{
  border-color:color-mix(in srgb,var(--c) 60%,transparent);
  background:color-mix(in srgb,var(--c) 9%,var(--hc-bg2));
}
.nui-page .dnp-mode[data-selected="true"]::before{background:var(--c);box-shadow:0 0 10px var(--c)}

/* 槽位卡：左侧状态色条。空闲是一条暗线，忙碌时转成数据蓝。 */
.nui-page .dnp-slot::after{
  content:"";position:absolute;left:0;top:9px;bottom:9px;width:2px;border-radius:2px;
  background:color-mix(in srgb,var(--hc-line2) 90%,transparent);
}
.nui-page .dnp-slot.is-busy::after{background:var(--hc-cyan)}

/* 遥测瓦片：数字再大一号，单位继续弱化 —— 一眼能读到量级。 */
.nui-page .dnp-tile-val{font-size:22px;line-height:26px}
.nui-page .dnp-tile-unit{font-size:10.5px}

@media (prefers-reduced-motion:reduce){
  .nui-page .nui-card-head::before{box-shadow:none}
}

/* ══════════════════════════════════════════════════════════════════════
   1.9.117 · 宽屏整屏矩形：三栏等高铺满，每栏自己滚

   问题（用户反馈）：右下角空出一大块很难看。
   实测（1416x908 视口）：左栏 1122px、中栏 478px、右栏 396px —— 差 700 多像素，
   页面被撑到 scrollHeight 1431，右下角就是页面底色。

   修法三层：
     ① 四个区块收进三根 .nui-col（见 renderStart），列高各算各的 → 改成三根等高列；
     ② 宽屏下视图区吃掉剩余高度，页面不再整体滚动，每根列自己 overflow-y:auto；
     ③ 每根列的最后一张卡 flex:1 撑到列底 —— 栏内不留空白，整页就是一个完整矩形。
        遥测卡的曲线额外吃掉卡片剩余高度，短数据时也不会显得空。

   窄屏（<=1100px）退回单列 + 页面滚动，不套用上面任何一条。
   ══════════════════════════════════════════════════════════════════════ */

/* 区域分配：所有宽度都生效。DOM 顺序是 遥测 / 运行状态 / 引擎与硬件 + 推理框架，
   视觉顺序是 左（推理框架 + 引擎与硬件）/ 中（运行状态）/ 右（实时遥测）。 */
.nui-page .nui-cols[data-layout="start"]{
  grid-template-columns:300px minmax(0,1fr) 380px;
  grid-template-rows:minmax(0,1fr);
  grid-template-areas:"left hero console";
  align-items:stretch;
}
.nui-page .nui-cols[data-layout="start"] > .nui-col{
  display:flex;flex-direction:column;gap:10px;min-width:0;min-height:0;
}
.nui-page .nui-cols[data-layout="start"] > .nui-col:nth-child(1){grid-area:console}
.nui-page .nui-cols[data-layout="start"] > .nui-col:nth-child(2){grid-area:hero}
.nui-page .nui-cols[data-layout="start"] > .nui-col:nth-child(3){grid-area:left}
/* 左栏 DOM 是「引擎与硬件 → 推理框架」，视觉上要推理框架在上 */
.nui-page .nui-cols[data-layout="start"] > .nui-col:nth-child(3) > .nui-sect:nth-child(1){order:2}
.nui-page .nui-cols[data-layout="start"] > .nui-col:nth-child(3) > .nui-sect:nth-child(2){order:1}
/* 列内首尾不留 .nui-sect 的 26px 外边距（原来第一个子元素恰好被 :first-child 免掉，
   于是右栏比其它两栏高 26px，三栏顶边对不齐） */
.nui-page .nui-cols[data-layout="start"] > .nui-col > .nui-sect{margin-top:0}

@media (min-width:1101px){
  /* 视图区吃掉剩余高度：页面不再整体滚动 */
  .nui-page > .nui-views{flex:1 1 auto;min-height:0}
  .nui-page .nui-view{flex:1 1 auto;min-height:0;overflow-y:auto}
  .nui-page [data-testid="dnp-panel-start"]{overflow:hidden}
  .nui-page [data-testid="dnp-panel-start"] > .nui-cols{flex:1 1 auto;min-height:0}

  .nui-page .nui-cols[data-layout="start"] > .nui-col{overflow-y:auto;scrollbar-gutter:stable}
  /* 列内滚动条跟面板配色走：宿主默认轨道在暗色下是一条亮带，很抢眼 */
  .nui-page .nui-cols[data-layout="start"] > .nui-col{
    scrollbar-width:thin;
    scrollbar-color:var(--hc-line2) transparent;
  }
  .nui-page .nui-cols[data-layout="start"] > .nui-col::-webkit-scrollbar{width:8px}
  .nui-page .nui-cols[data-layout="start"] > .nui-col::-webkit-scrollbar-track{background:transparent}
  .nui-page .nui-cols[data-layout="start"] > .nui-col::-webkit-scrollbar-thumb{
    background:var(--hc-line2);border-radius:4px;
    border:2px solid transparent;background-clip:content-box;
  }
  .nui-page .nui-cols[data-layout="start"] > .nui-col::-webkit-scrollbar-thumb:hover{background-color:var(--hc-fg3)}

  /* 每根列的最后一张卡撑到列底。flex-shrink:0 —— 内容比列高时绝不压缩，交给列滚动。 */
  .nui-page .nui-cols[data-layout="start"] > .nui-col > .nui-sect:last-child{
    flex:1 0 auto;min-height:0;display:flex;flex-direction:column;
  }
  .nui-page .nui-cols[data-layout="start"] > .nui-col > .nui-sect:last-child > .nui-card{
    flex:1 1 auto;min-height:0;display:flex;flex-direction:column;
  }
  .nui-page .nui-cols[data-layout="start"] > .nui-col > .nui-sect:last-child > .nui-card > .nui-card-body{
    flex:1 1 auto;min-height:0;display:flex;flex-direction:column;
  }
  /* 遥测卡的曲线吃掉卡片剩余高度 */
  .nui-page [data-testid="dnp-console-card"] > .nui-card-body > .dnp-chart{
    flex:1 1 auto;min-height:92px;height:auto;
  }
}

@media (max-width:1360px){
  .nui-page .nui-cols[data-layout="start"]{grid-template-columns:260px minmax(0,1fr) 340px}
}
@media (max-width:1100px){
  .nui-page .nui-cols[data-layout="start"]{
    grid-template-columns:minmax(0,1fr);
    grid-template-rows:auto;
    grid-template-areas:"hero" "left" "console";
  }
}

/* ══════════════════════════════════════════════════════════════════════
   1.9.118 · 模型槽位：两行信息层级，不再把五项信息压进一行

   问题（用户截图）：五张槽位卡并排时每张只有约 200px。名字被压成
   “WeM… / LFM…”，“translate”那张连模型名都看不见；常驻按钮用绝对定位
   钉在右上角，而卡片右内边距只有 10px，按钮直接压在名字格上。

   修法（只改 CSS，DOM 与 data-testid 一律不动）：
     ① 网格最小列宽 244 → 340，间距 8 → 10；窄屏也用同一档，
        不再退回 228（那会让窄窗口重新出现一排挤成一条的卡片）；
     ② 第一行：状态点 + 用途标签 + 模型名 + 状态。名字吃满该行剩余宽，
        长名字只在自己的格子里省略，不再被框架和按钮抢宽度；
     ③ 第二行：端口 / pid / 共享 / 处理中 / 落卡 / 框架 + 常驻按钮。
        常驻按钮退出绝对定位、跟随第二行贴右，不再和名字抢同一块空间；
     ④ 撤掉 1.9.105 的 760px 容器查询：两行布局下端口/pid 有地方放，
        不该因为卡片“略窄”就整块消失。
   ══════════════════════════════════════════════════════════════════════ */
.nui-page .dnp-slot-grid{
  grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr));
  gap:10px;
}
.nui-page .dnp-slot{
  container-type:normal;
  padding:10px 12px 10px 14px;
  gap:7px 9px;
  align-content:flex-start;
  line-height:1.45;
}
/* 第一行：名字吃满，后续元素自然落到第二行 */
.nui-page .dnp-slot-name{
  flex:1 1 calc(100% - 24px);
  max-width:none;
  min-width:0;
  gap:7px;
}
.nui-page .dnp-slot-role{
  margin-right:0;
  padding:1px 6px;
  font-size:10.5px;
  line-height:16px;
}
.nui-page .dnp-slot-name-text{
  flex:0 1 auto;
  font-size:12.5px;
  line-height:19px;
}
.nui-page .dnp-slot-state-inline{
  font-size:10.5px;
  line-height:19px;
}
/* 第二行：元数据与常驻按钮。按钮 margin-left:auto 贴右，不再绝对定位。 */
.nui-page .dnp-slot > .nui-tag,
.nui-page .dnp-slot-secondary,
.nui-page .dnp-slot-frame,
.nui-page .dnp-slot-pin{
  order:2;
}
.nui-page .dnp-slot-frame{
  font-size:10px;
  line-height:17px;
  padding:0 6px;
}
.nui-page .dnp-slot-secondary{
  font-size:10px;
  line-height:17px;
}
.nui-page .dnp-slot-pin{
  position:static;
  margin-left:auto;
  flex:none;
}
`
    const css = TOOLKIT_CSS + PANEL_CSS + V2_CSS

    /* ---------------------------------------------------------- icons ---- */
    const ICON_PATHS = {
      chip: ['M5.6 5.6h4.8v4.8H5.6z', 'M5.5 3v1.6M10.5 3v1.6M5.5 11.4V13M10.5 11.4V13M3 5.5h1.6M3 10.5h1.6M11.4 5.5H13M11.4 10.5H13'],
      refresh: ['M13.1 8a5.1 5.1 0 1 1-1.5-3.6', 'M13.3 2.8v3.4h-3.4'],
      copy: ['M5.6 5.6h6.8a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H5.6a1 1 0 0 1-1-1V6.6a1 1 0 0 1 1-1z', 'M3.4 10.4H2.6a1 1 0 0 1-1-1V2.6a1 1 0 0 1 1-1h6.8a1 1 0 0 1 1 1v.8'],
      check: ['M3 8.4l3.2 3.2L13 5.2'],
      alert: ['M8 2.6l6 9.9H2l6-9.9z', 'M8 6.6v3'],
      play: ['M5.6 3.4L12 8l-6.4 4.6V3.4z'],
      stop: ['M4.6 4.6h6.8v6.8H4.6z'],
      download: ['M8 2.6v7', 'M5 6.8L8 10l3-3.2', 'M3 13h10'],
      trash: ['M3 4.6h10', 'M6.4 4.6V3h3.2v1.6', 'M4.6 4.6l.6 8.4h5.6l.6-8.4'],
      folder: ['M2.6 4.4h3.8l1.2 1.6h5.8v6.6H2.6z'],
      clock: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M8 5.2v3.2l2.2 1.3'],
      spark: ['M8 2.4l1.5 4.1 4.1 1.5-4.1 1.5L8 13.6l-1.5-4.1L2.4 8l4.1-1.5z'],
      // 1.9.47：弹窗「从 → 到」两行结构需要箭头；说明行需要 info 圆点
      arrowDown: ['M8 3.2v9.2', 'M4.8 9.4L8 12.6l3.2-3.2'],
      info: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M8 7.2v3.6', 'M8 5.1v.1'],
      /** 1.9.76：任务勾选框的空态（未勾）与勾选态都用内联 SVG，不依赖 UA 的 checkbox 渲染 */
      square: ['M3.4 3.4h9.2v9.2H3.4z'],
    }
    function Icon({ name, size }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.spark
      const s = size || 16
      return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
        paths.map((d, i) => h('path', { key: i, d, stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' })))
    }
    function ChipIcon() {
      return h('svg', { width: 18, height: 18, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3.5, y: 3.5, width: 11, height: 11, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 6.5, y: 6.5, width: 5, height: 5, rx: 1, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M6 1v2M12 1v2M6 15v2M12 15v2M1 6h2M1 12h2M15 6h2M15 12h2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
    }

    /* --------------------------------------------------- 侧边栏负载指示 --- */
    /**
     * 1.9.19：侧边栏「NPU」图标改成**负载圆环**。
     * 用户需求原文：「看看插件一栏，能否做个负载体现，实时显示当前框架或者推理框架的负载压力」
     *
     * 为什么是圆环而不是数字/进度条：
     *   侧边栏收起时 `panelTitle` 的文字不渲染，只有 16/18px 的图标槽，
     *   所以负载必须能**在 18px 的图标里独立表达**。圆环是最省空间且能同时表达
     *   「有没有在跑」（有弧=在跑）和「压到多少」（弧长=负载）的形状。
     *
     * 配色语义（与面板状态灯一致，用户不用学第二套语言）：
     *   灰   = 空闲（引擎没跑）
     *   蓝   = 就绪/低压（<35%）
     *   绿   = 正常负载（35–70%）
     *   琥珀 = 高负载（70–90%）
     *   红   = 满载/接近饱和（>90%）
     *   紫   = NPU（没有利用率百分比时，用色相区分「运行中但无数据」）
     *
     * NPU 的 `util` 是 null（AMD 不提供公开利用率接口），此时画**旋转弧**表示
     * 「在跑但无百分比」——绝不编一个数字糊弄。
     */
    const LOAD_POLL_MS = 2000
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
    function LoadRing({ load, size }) {
      const s = size || 18
      const pct = load && typeof load.util === 'number' ? Math.max(0, Math.min(100, load.util)) : null
      const tone = loadTone(load)
      const r = 6.4
      const c = 2 * Math.PI * r
      const shown = pct == null ? (load && load.running ? 0.25 : 0) : pct / 100
      const dash = c * shown
      const spinning = pct == null && load && load.running
      return h('svg', {
        width: s, height: s, viewBox: '0 0 18 18', fill: 'none',
        'aria-hidden': 'true',
        'data-testid': 'dnp-load-ring',
        'data-load': tone.key,
        'data-pct': pct == null ? '' : String(Math.round(pct)),
        style: spinning ? { animation: 'dnp-load-spin 1.6s linear infinite', transformOrigin: '50% 50%' } : undefined,
      },
        // 底环：始终在，让"还有多少空间"可读
        h('circle', { cx: 9, cy: 9, r, stroke: 'currentColor', strokeOpacity: .22, strokeWidth: 2.2 }),
        // 进度弧：转了 -90° 从 12 点方向开始
        h('circle', {
          cx: 9, cy: 9, r,
          stroke: tone.color, strokeWidth: 2.2, strokeLinecap: 'round',
          strokeDasharray: dash + ' ' + (c - dash),
          transform: 'rotate(-90 9 9)',
          style: { transition: 'stroke-dasharray .6s ease, stroke .4s ease' },
        }),
        // 中心点：空闲时是空心（表示"没在干活"），忙时实心
        h('circle', {
          cx: 9, cy: 9, r: 1.9,
          fill: load && load.running ? tone.color : 'none',
          stroke: 'currentColor', strokeOpacity: load && load.running ? 0 : .45, strokeWidth: 1.2,
        }))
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
      let started = false
      let timer = null
      let busy = false
      const subs = new Set()
      /** 第六轮 R6-UI-05：只有 own=true 的主动订阅者控制轮询/监听的启停；被动订阅不参与计数 */
      let owners = 0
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
            Array.from(subs).forEach((fn) => { try { fn(d) } catch { /* 单个订阅者出错不影响其它 */ } })
          }
        } catch { /* 静默：负载不可用不影响使用 */ } finally { busy = false }
      }
      const onVis = () => { if (!document.hidden) tick() }
      return {
        get: () => value,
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
              tick()
              timer = setInterval(tick, LOAD_POLL_MS)
              document.addEventListener('visibilitychange', onVis)
            }
          }
          return () => {
            subs.delete(fn)
            if (own) {
              owners = Math.max(0, owners - 1)
              if (owners === 0 && started) {
                started = false
                clearInterval(timer)
                timer = null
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
    }

    /** 把 useLoad 的每次采样攒成定长序列（60 点 ≈ 2 分钟）。 */
    function useLoadSeries(load) {
      const [series, setSeries] = useState([])
      useEffect(() => {
        if (!load) return
        setSeries((prev) => {
          const next = prev.concat([{
            util: numOrNull(load.util),
            vram: numOrNull(load.vramPct),
            temp: numOrNull(load.tempC),
            power: numOrNull(load.powerW),
            busy: Number(load.busy) || 0,
          }])
          return next.length > TELE_CAP ? next.slice(next.length - TELE_CAP) : next
        })
      }, [load])
      return series
    }

    /** 瓦片里的迷你趋势线。点数不足两个就不画（一条线段没有趋势可言）。 */
    function Sparkline({ values, tone }) {
      const pts = (values || []).filter((v) => v != null)
      if (pts.length < 2) return null
      const W = 100
      const H = 20
      const max = Math.max.apply(null, pts)
      const min = Math.min.apply(null, pts)
      const span = (max - min) || 1
      const d = pts.map((v, i) => (i ? 'L' : 'M')
        + ((i / (pts.length - 1)) * W).toFixed(1) + ' '
        + (H - 2 - ((v - min) / span) * (H - 4)).toFixed(1)).join(' ')
      return h('svg', { className: 'dnp-spark', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
        h('path', { className: 'dnp-spark-line', 'data-tone': tone || '', d }))
    }

    function TeleTile({ label, value, unit, note, tone, values, testid }) {
      const empty = value == null
      return h('div', { className: 'dnp-tile', 'data-tone': tone || '', 'data-testid': testid },
        h('div', { className: 'dnp-tile-top' },
          h('span', { className: 'dnp-tile-val' + (empty ? ' is-empty' : '') }, empty ? '—' : value),
          empty ? null : h('span', { className: 'dnp-tile-unit' }, unit)),
        h('div', { className: 'dnp-tile-label' }, label),
        note ? h('div', { className: 'dnp-tile-note', title: note }, note) : null,
        h(Sparkline, { values: values || [], tone }))
    }

    /**
     * 实时曲线：利用率 + 显存两条线，X 轴定长 60 点，最新点永远贴右边。
     * 中间出现 null（NPU 无数据）时**断开**，不把缺口连成一条误导性的斜线。
     */
    function TeleChart({ series }) {
      const W = 320
      const H = 92
      const PAD = 5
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
      const grid = [25, 50, 75].map((g) => h('line', {
        key: 'g' + g, className: 'dnp-chart-grid', x1: 0, x2: W, y1: yAt(g), y2: yAt(g),
      }))
      const lines = []
      ;[['util', 'is-util'], ['vram', 'is-vram']].forEach(([key, cls]) => {
        runs(key).forEach((pts, k) => {
          if (pts.length < 2) return
          lines.push(h('path', { key: cls + '-' + k, className: 'dnp-chart-line ' + cls, d: pathOf(pts) }))
        })
      })
      return h('svg', {
        className: 'dnp-chart', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none',
        role: 'img', 'aria-label': '最近 ' + n + ' 次采样的利用率与显存曲线',
      }, grid, lines)
    }

    /** 拓扑：模型 → 推理后端 → OpenAI 端点。flex 行，窄栏下自动收缩不溢出。 */
    function FlowRail({ nodes, live }) {
      const out = []
      nodes.forEach((nd, i) => {
        if (i) out.push(h('span', { key: 'lk' + i, className: 'dnp-flow-link', 'aria-hidden': 'true' }, h('i', null)))
        out.push(h('div', {
          key: 'nd' + i, className: 'dnp-flow-node' + (nd.on ? ' is-on' : ''),
          'data-tone': nd.tone || '', title: nd.title || '',
        },
        h('span', { className: 'dnp-flow-name' }, nd.label),
        h('span', { className: 'dnp-flow-sub' }, nd.sub)))
      })
      return h('div', { className: 'dnp-flow' + (live ? ' is-live' : ''), 'data-testid': 'dnp-flow' }, out)
    }

    /**
     * 1.9.115：英雄区左侧的负载圆环（控制台外观）。
     * 数据与侧边栏同源（useLoadPassive 单例轮询）；拿不到指标时显示「—」，不画假的 0。
     */
    function HeroGauge({ view }) {
      const load = useLoadPassive()
      const util = load ? numOrNull(load.util) : null
      const vram = load ? numOrNull(load.vramPct) : null
      const value = util != null ? util : vram
      const label = util != null ? 'GPU' : vram != null ? 'VRAM' : 'LOAD'
      const pct = value == null ? 0 : Math.max(0, Math.min(100, value))
      const R = 42
      const C = Math.round(2 * Math.PI * R * 10) / 10
      const tone = view && (view.tone === 'err' || view.tone === 'fail') ? 'fail' : ''
      return h('div', { className: 'dnp-gauge', 'data-testid': 'dnp-hero-gauge', 'data-tone': tone },
        h('svg', { viewBox: '0 0 104 104', 'aria-hidden': 'true' },
          h('circle', { className: 'track', cx: 52, cy: 52, r: R }),
          h('circle', {
            className: 'arc', cx: 52, cy: 52, r: R,
            strokeDasharray: C,
            strokeDashoffset: C - (C * pct) / 100,
          })),
        h('div', { className: 'dnp-gauge-center' },
          h('div', { className: 'dnp-gauge-num' }, value == null ? '—' : String(Math.round(value))),
          h('div', { className: 'dnp-gauge-unit' }, label + ' %')))
    }
    function ConsoleCard({ view, slots, c, rt, backendId }) {
      const load = useLoadPassive()
      const series = useLoadSeries(load)
      const util = load ? numOrNull(load.util) : null
      const vram = load ? numOrNull(load.vramPct) : null
      const temp = load ? numOrNull(load.tempC) : null
      const power = load ? numOrNull(load.powerW) : null
      const busyN = load ? (Number(load.busy) || 0) : null
      const npuOnly = !!(load && load.source === 'busy-only')
      const noMetric = !!(load && load.available === false)
      const srcText = !load
        ? (loadStore.isRunning() ? '正在读取…' : '遥测未启动（侧边栏入口未渲染）')
        : noMetric ? (load.note || '当前框架没有可读的指标')
          : (LOAD_SOURCE_TEXT[load.source] || load.source || '未知来源')

      const col = (key) => series.map((s) => s[key])
      const running = view.key === 'running' || view.key === 'warm'
      const loaded = slots.filter((x) => x && x.ready).length
      const mode = modeOf(backendId)
      const port = rt.front
        ? rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
        : (c.runtimePort || c.actualPort || '—')
      const flowNodes = [
        {
          label: '模型',
          sub: slots.length ? (loaded + ' / ' + slots.length + ' 已加载') : '尚未挂载',
          on: running,
        },
        {
          label: mode ? mode.short : '推理后端',
          sub: mode ? mode.device : String(backendId || '—'),
          on: running, tone: 'ok',
          title: mode ? mode.label : String(backendId || ''),
        },
        {
          label: 'OpenAI 端点',
          sub: running ? String(port) : '未监听',
          on: running, tone: 'ok',
        },
      ]

      return h(Card, {
        title: h(React.Fragment, null, h(Icon, { name: 'chip' }), '实时遥测'),
        side: h('span', { className: 'dnp-console-src', 'data-testid': 'dnp-console-src' },
          '数据源：' + srcText + ' · 每 2 秒采样'),
        testid: 'dnp-console-card',
        children: h(React.Fragment, null,
          h('div', { className: 'dnp-tele' },
            h(TeleTile, {
              testid: 'dnp-tile-util', label: '利用率', unit: '%',
              value: util == null ? null : String(Math.round(util)),
              note: util == null ? (npuOnly ? 'NPU 无公开接口' : '暂无数据') : '',
              tone: util == null ? '' : (util > 90 ? 'fail' : util > 70 ? 'warn' : util > 35 ? 'ok' : 'info'),
              values: col('util'),
            }),
            h(TeleTile, {
              testid: 'dnp-tile-vram', label: '显存占用', unit: '%',
              value: vram == null ? null : String(Math.round(vram * 10) / 10),
              note: load && load.vramUsedMB != null && load.vramTotalMB
                ? (Math.round(load.vramUsedMB) + ' / ' + Math.round(load.vramTotalMB) + ' MiB')
                : (vram == null ? '此框架不提供' : ''),
              tone: band(vram, 92, 80),
              values: col('vram'),
            }),
            h(TeleTile, {
              testid: 'dnp-tile-temp', label: '温度', unit: '°C',
              value: temp == null ? null : String(Math.round(temp)),
              note: temp == null ? '此框架不提供' : '',
              tone: band(temp, 85, 75),
              values: col('temp'),
            }),
            h(TeleTile, {
              testid: 'dnp-tile-power', label: '功耗', unit: 'W',
              value: power == null ? null : String(Math.round(power * 10) / 10),
              note: power == null ? '此框架不提供' : '',
              tone: '',
              values: col('power'),
            }),
            h(TeleTile, {
              testid: 'dnp-tile-busy', label: '并发请求', unit: '',
              value: busyN == null ? null : String(busyN),
              note: busyN == null ? '暂无数据' : (busyN ? '正在处理' : '空闲'),
              tone: busyN ? 'info' : '',
              values: col('busy'),
            })),
          h(FlowRail, { nodes: flowNodes, live: running }),
          h('div', { className: 'dnp-chart-head' },
            h('span', { className: 'dnp-chart-key is-util' }, h('i', null), '利用率 ',
              h('b', null, util == null ? '—' : Math.round(util) + '%')),
            h('span', { className: 'dnp-chart-key is-vram' }, h('i', null), '显存 ',
              h('b', null, vram == null ? '—' : Math.round(vram) + '%')),
            h('span', null, '最近 ' + series.length + ' 次采样')),
          series.length >= 2
            ? h(TeleChart, { series })
            : h('div', { className: 'dnp-chart-empty' }, '正在采集，首次读数到达后开始绘制曲线。')),
      })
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
        return raw.map((m) => (m && typeof m === 'object' && m.backend ? m : infer(m)))
      }
      if (raw && typeof raw === 'object') {
        const flm = Array.isArray(raw.flm) ? raw.flm : []
        const gguf = Array.isArray(raw.gguf) ? raw.gguf : []
        const strata = Array.isArray(raw.strata) ? raw.strata : []
        return [
          ...flm.map((m) => ({ ...m, backend: 'flm' })),
          ...gguf.map((m) => ({ ...m, backend: 'llamacpp' })),
          ...strata.map((m) => ({ ...m, backend: 'strata' })),
        ]
      }
      return []
    }
    function modelKey(m) {
      // 1.9.18：GGUF 的键优先用**文件名**，不要退到完整路径。
      // 用路径当 option.value 会同时造成两个问题：下拉框显示路径、
      // 以及后端按短名/路径匹配时对不上。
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
      const map = { flm: 'FLM · NPU', llamacpp: 'GGUF · llama.cpp', 'llamacpp-vulkan': 'GGUF · Vulkan', 'llamacpp-rocm': 'GGUF · ROCm', 'llamacpp-cuda': 'GGUF · CUDA', 'strata-cuda': 'GGUF · Strata CUDA', 'strata-hip': 'GGUF · Strata HIP', 'strata-sycl': 'GGUF · Strata SYCL', strata: 'GGUF · Strata', 'amd-hybrid': 'ONNX · AMD OGA' }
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
      }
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
                : '未运行'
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
        available: st.available === true,
        checked: st.checked === true,
        checkedAt: Number(st.checkedAt) || 0,
        error: String(st.error || ''),
      } : null
      return {
        items: Array.isArray(u.items) ? u.items : [],
        errors: Array.isArray(u.errors) ? u.errors.filter(Boolean) : [],
        checking: !!u.checking,
        checkedAt: Number(u.checkedAt) || 0,
        mirror: String(u.mirror || ''),
        progress: u.progress || null,
        strata,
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
      if (!st || typeof st !== 'object') return { percent: null, stage: '' }
      const valid = (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null
      let percent = valid(st.percent)
      let stage = String(st.phaseLabel || '')
      const m = String(st.line || '').match(/^downloading\s+(?:the\s+)?(engine|Control)\s+(.+?)\s*:\s*(\d+)%\s*$/i)
      if (m) {
        percent = valid(Number(m[3]))
        const target = String(m[2]).replace(/^for\s+/i, '')
        stage = '下载 ' + (/^engine$/i.test(m[1]) ? '引擎' : 'Control') + ' ' + target + '：' + percent + '%'
      }
      return { percent, stage }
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
      const liveIds = overlay && overlay.until > Date.now() ? overlay.ids : []
      const live = rt.slots.filter((s) => s && (s.ready === true || liveIds.indexOf(s.id) >= 0))
      if (live.length) return { key: 'running', stage: 'ready', text: '推理已就绪', tone: 'ok', live: true }
      /**
       * 引擎在跑、但一个模型都没加载（懒加载的正常状态，或者刚被 llama.cpp 清理）。
       * 这一格以前会写成「推理已就绪」（s.ready 缓存骗人），用户点开划线却要等几十秒。
       */
      const engineUp = rt.slots.some((s) => s && s.running)
        || rt.routers.some((r) => r && r.ready)
      if (engineUp) return { key: 'warm', stage: 'loading-model', text: '引擎已启动 · 模型未加载', tone: 'warn', live: false }
      return { key: 'idle', stage: 'idle', text: '未运行', tone: 'idle', live: false }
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
      if (id === 'flm' || id === 'amd-hybrid') return models.filter((m) => m.backend === id && m.installed !== false)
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
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', 'true')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(area)
        return !!ok
      } catch { return false }
    }

    /* ----------------------------------------------------- primitives ---- */
    function Btn({ label, icon, kind, small, loading, ...props }) {
      const cls = 'nui-btn' + (kind ? ' ' + kind : '') + (small ? ' sm' : '') + (loading ? ' is-loading' : '')
      const { children, ...rest } = props
      return h('button', { type: 'button', className: cls, ...rest }, icon ? h(Icon, { name: icon }) : null, label != null ? label : children)
    }
    // 1.8.0：透传剩余属性（data-testid 等），否则设备落卡标记在测试与自动化里选中不到
    function Tag({ tone, children, ...props }) {
      return h('span', { className: 'nui-tag' + (tone ? ' ' + tone : ' neutral'), ...props }, children)
    }
    function Dot({ tone, live }) {
      return h('span', { className: 'nui-dot' + (tone ? ' ' + tone : '') + (live ? ' is-live' : ''), 'aria-hidden': 'true' })
    }
    /**
     * 1.9.17：运行状态灯带（用户要求「启动推理后状态灯显示当前进度」）。
     *
     * 四个阶段各一个灯，颜色含义固定，不看文案也能一眼看出卡在哪：
     *   ① 框架   —— 正在准备推理运行时（下载/校验 llama.cpp / FLM）
     *   ② 模型   —— 框架就绪，正在加载模型权重
     *   ③ 就绪   —— 已能接受请求
     *   ④ 异常   —— 启动失败（红）
     * 停止推理后整条灯带**熄灭**（全部 dim），这是用户明确要的"停止后状态灯熄灭"。
     *
     * 已走过的阶段保持常亮（不是只亮当前一个），这样"进度条"的语义才成立；
     * 当前阶段带呼吸动画表示进行中，避免看起来像卡死。
     */
    function StageLamp({ stage }) {
      // 阶段 → 走到第几步（1-based）。0 = 熄灭
      const STEPS = [
        { id: 'pulling', label: '框架', tone: 'info' },
        { id: 'loading-model', label: '模型', tone: 'info' },
        { id: 'ready', label: '就绪', tone: 'ok' },
      ]
      const reached = stage === 'pulling' ? 1
        : stage === 'loading-model' ? 2
          : stage === 'ready' ? 3
            : 0
      const isError = stage === 'error'
      const isStopping = stage === 'stopping'
      return h('div', { className: 'dnp-lamp' + (isError ? ' is-error' : '') + (isStopping ? ' is-stopping' : ''), 'data-testid': 'dnp-status-lamp', 'data-stage': stage || 'idle' },
        h('div', { className: 'dnp-lamp-track' },
          STEPS.map((s, i) => {
            const on = reached > i
            const active = reached === i + 1
            return h('span', {
              key: 'lamp-' + s.id,
              className: 'dnp-lamp-seg'
                + (on ? ' is-on ' + s.tone : '')
                + (active && !isError ? ' is-active' : '')
                + (isError ? ' is-fail' : ''),
              title: s.label,
            })
          })))
      /**
       * 1.9.107：**灯带不再自带文字**。
       *
       * 用户截图：右上角 Tag 写着「推理已就绪」，下面灯带右侧又写一遍——同一句话在一块卡里出现两次。
       * 文字统一由右上角 Tag 负责（`view.text`），灯带只表示「走到第几步」。
       * 异常原因也在 Tag 里，这里不再重复一份。
       */
    }
    function Note({ tone, title, children, actions, testid }) {
      return h('div', { className: 'nui-note' + (tone ? ' ' + tone : ''), role: tone === 'err' ? 'alert' : 'status', 'data-testid': testid },
        h('div', { className: 'nui-note-main' },
          title ? h('div', { className: 'nui-note-title' }, title) : null,
          children),
        actions ? h('div', { className: 'nui-inline' }, actions) : null)
    }
    function Row({ title, tags, desc, note, ctl, stack, testid }) {
      return h('div', { className: 'nui-row' + (stack ? ' is-stack' : ''), 'data-testid': testid },
        h('div', { className: 'nui-row-main' },
          h('div', { className: 'nui-row-title' }, title, tags ? h('span', { className: 'dnp-tagline' }, tags) : null),
          desc ? h('div', { className: 'nui-row-desc' }, desc) : null,
          note ? h('div', { className: 'nui-row-note' }, note) : null),
        ctl ? h('div', { className: 'nui-row-ctl' }, ctl) : null)
    }
    function Card({ title, side, children, testid, className }) {
      return h('section', { className: 'nui-card' + (className ? ' ' + className : ''), 'data-testid': testid },
        title ? h('div', { className: 'nui-card-head' }, title, side ? h('div', { className: 'nui-spacer' }) : null, side) : null,
        h('div', { className: 'nui-card-body' }, children))
    }
    function Field({ id, label, value, onChange, disabled, hint, type, placeholder, wide, mono, testid, autoComplete, inputMode, onKeyDown }) {
      const inputProps = {
        id, type: type || 'text', className: 'nui-input' + (wide ? ' is-wide' : '') + (mono ? ' nui-mono' : ''),
        value, disabled: !!disabled, placeholder, autoComplete, inputMode, 'data-testid': testid,
        'aria-describedby': hint ? id + '-hint' : undefined,
        onChange: (e) => { if (disabled) return; if (typeof onChange === 'function') onChange(e.target.value) },
        // 1.9.89：搜索框用「回车」提交（用户要求去掉按钮）
        ...(typeof onKeyDown === 'function' ? { onKeyDown } : {}),
      }
      return h('div', { className: 'nui-row is-stack' },
        h('div', { className: 'nui-row-main' },
          h('label', { className: 'nui-row-title', htmlFor: id }, label),
          hint ? h('div', { className: 'nui-row-desc', id: id + '-hint' }, hint) : null),
        h('div', { className: 'nui-row-ctl' }, h('input', inputProps)))
    }
    function SwitchRow({ id, label, desc, checked, onChange, disabled, testid }) {
      return h('div', { className: 'nui-row' },
        h('div', { className: 'nui-row-main' },
          h('div', { className: 'nui-row-title' }, label),
          desc ? h('div', { className: 'nui-row-desc' }, desc) : null),
        h('div', { className: 'nui-row-ctl' },
          h('button', {
            id, type: 'button', role: 'switch', 'aria-checked': !!checked, 'aria-label': label,
            className: 'nui-switch' + (checked ? ' on' : ''), disabled: !!disabled, 'data-testid': testid,
            onClick: () => onChange(!checked),
          })))
    }

    /* ------------------------------------------------------- PanelBody --- */
    function PanelBody() {
      const [state, setState] = useState(null)
      const [tab, setTab] = useState('start')
      const [modelPane, setModelPane] = useState('configured')
      const [settingsPane, setSettingsPane] = useState('connect')
      /** 1.9.115：底部命令栏输入（只本地状态，不落盘） */
      const [cmdInput, setCmdInput] = useState('')
      /** 2.0：诊断页先看问题与自检；运行详情（原始 JSON/日志）按需展开，展开时才读取。 */
      const [diagOpen, setDiagOpen] = useState(false)
      const [draft, setDraft] = useState({ selected: '', picks: {} })
      const [settings, setSettings] = useState(null)
      const [pending, setPending] = useState('')
      const [slow, setSlow] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [readError, setReadError] = useState('')
      const [conflict, setConflict] = useState(false)
      const [selectionDirty, setSelectionDirty] = useState(false)
      const [settingsDirty, setSettingsDirty] = useState(false)
      /**
       * 1.9.84：模型搜索/下载（搜索 → 选量化 → 下载 → 刷新 → 启动）
       * 1.9.121：搜索结果与量化/文件选择放进弹窗（open=true），不再撑高原卡片；
       * 状态仍留在这里，避免弹窗关闭后丢失正在下载相关的数据。
       */
      const [hub, setHub] = useState({ q: '', open: false, items: [], repo: '', files: [], loading: '', error: '' })
      const [confirming, setConfirming] = useState('')
      /**
       * 1.9.120：推理运行时安装版本弹窗。
       *   { family: 'llamacpp' | 'strata', selected: variantId } | null
       */
      const [installPicker, setInstallPicker] = useState(null)
      /**
       * 1.9.45：待确认的框架切换 `{ id, from, load }`，非空时弹模态确认框。
       *
       * 用户要求（原话）：「点击框架立刻弹窗确认是否切换，确认就切，取消就不切。
       * 而不是给一个选择表单保存切换按钮还非常不显眼。」
       *
       * 所以这里的语义是：点单选 **不再只是改草稿**，而是立刻发起一次切换意图，
       * 由弹窗做最终裁决。取消 → 草稿回滚到 `from`（原选中项），配置一个字不动。
       *
       * `from` 必须记下来：用户可能是从「模型调用表」里点「用于启动」进来的，
       * 那时草稿已经先被 `editSelection` 改过；取消时要退回**真正**的旧值，
       * 不能只把 selected 置空。
       */
      const [pendingSwitch, setPendingSwitch] = useState(null)
      /**
       * 1.9.49：模型级启动参数编辑弹窗（用户要求）。
       *
       * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」。
       *
       * 结构：`{ id, name, value }` —— id 是槽位 id，name 用于标题显示，
       * value 是输入框草稿（只在弹窗内改，点「保存」才落盘）。
       * 为 null 表示弹窗关闭。
       */
      const [argsEdit, setArgsEdit] = useState(null)
      /**
       * 1.9.127：空闲 CD（分钟）设置弹窗。
       * `{ id, callAs, minutes }`；null = 关闭。保存走 POST slot/idle。
       */
      const [idleEdit, setIdleEdit] = useState(null)
      /**
       * 1.9.58：是否展开「其他框架的槽位」。
       *
       * 换框架现在会把整套槽位迁移过去（1.9.58），于是调用表里会同时出现
       * 当前框架的 4 行 + 原框架的 4 行。原框架那几行是**有意保留**的
       * （切回去还在），但全铺在表里就是 8 行、含义还不直观，
       * 用户上一次正是被这种重复行误导，删掉了唯一可用的槽位。
       *
       * 所以默认折叠：主表只显示**当前框架**的槽位，
       * 其他框架的收在表下面一行折叠条里。
       */
      const [showOffBackend, setShowOffBackend] = useState(false)
      const [download, setDownload] = useState({ url: '', file: '', sha256: '' })
      const [diagnostics, setDiagnostics] = useState(null)
      const [logs, setLogs] = useState(null)
      const [copiedAt, setCopiedAt] = useState(0)
      // 1.9.0：无 NPU 时默认藏掉 flm / amd-hybrid。「仍然显示 NPU 框架」只是个内存态开关，
      // 不写后端配置 —— 用户只是"想看看"，不该因此在他的配置里留下痕迹。
      // 1.9.15：这个开关现在同时管「没 N 卡的 CUDA」「没 A 卡的 ROCm」，文案改成「仍然显示这些框架」。
      const [npuRevealed, setNpuRevealed] = useState(false)
      /**
       * 1.9.15：多卡提示的"已读"状态。
       * 用户明确说「一直显示在这还是很扎眼的」——这是**提示**不是错误，允许收起。
       *
       * 注意：用**内存态**，不做任何持久化。面板有主题纪律约束
       * （client-contract 测试禁止源码里出现浏览器本地存储相关标识，
       * 防止面板偷偷持久化主题状态）；刷新后提示重新出现是可接受的，
       * 反正它只在多厂商显卡机器上出现，不是天天打扰。
       */
      const [multiVendorDismissed, setMultiVendorDismissed] = useState(false)
      /**
       * 1.9.17：多模型槽位状态。
       * 单独拉一次 GET /slots，不塞进 3 秒轮询的 state 里——槽位清单变化很少，
       * 每次轮询都传一遍是浪费；添加/移除后主动刷新即可。
       */
      const [multiSlots, setMultiSlots] = useState([])
      /**
       * 1.9.23：改名草稿。{ id, value } 非空时在对应行下方展开一个输入框。
       * 起因：历史主槽位没有 alias，调用名只能显示模型文件名（用户反馈
       * 「对话明明是 chat 为什么变成了模型名」）。给个改名入口让它变成用途名。
       */
      const [renameDraft, setRenameDraft] = useState(null)
      /**
       * 1.9.22：/slots 除 slots 之外的元信息（框架能力边界）。
       * 单独存一份，避免把 capabilities 混进槽位数组让 map 变得难读。
       */
      const [slotsMeta, setSlotsMeta] = useState({
        currentBackend: '', currentMultiModel: true, currentMaxSlots: null,
        currentSlotsUsed: 0, currentFullReason: '', capabilities: [],
        /** 1.9.76：任务目录（后端 model-tasks.mjs 渲染出来的一手数据） */
        taskCatalog: [], taskCatalogLoaded: false,
      })
      /**
       * 1.9.76：正在编辑「可做的事」的槽位 id（非空时在调用表下方展开勾选面板）。
       * 勾选结果写回后端的槽位配置（slot/tasks），不改 role / 不改调用名。
       */
      const [taskDraft, setTaskDraft] = useState(null)
      /**
       * 1.9.24：mmDraft.backend 置空 = 「跟随启动设置」。
       *
       * 原来写死 'llamacpp-vulkan'，于是顶部切到 CUDA/ROCm 后，这里仍默认
       * 往 Vulkan 加模型——用户看到的和实际发生的不一致。置空后由
       * `draftBackend = mmDraft.backend || curBackend` 决定。
       */
      const [mmDraft, setMmDraft] = useState({ endpoint: 'chat', role: 'chat', backend: '', model: '', alias: '' })
      const gate = useRef({
        alive: false, seq: 0, gen: 0, read: null, operation: null, pending: false,
        conflict: false, selectionDirty: false, settingsDirty: false, state: null, security: {},
        // 1.9.45：`npuRevealed` 的 ref 镜像。轮询回调持有旧闭包，读 state 会拿到
        // 首帧的 false，导致「仍然显示」之后选择被反复冲掉（见 convergeSelection）。
        revealed: false,
        overlay: { ids: [], until: 0 }, events: [], lastRead: 0, slowTimer: null,
        // 第三轮：异步只读请求的序号保护（旧响应不得覆盖新状态 / 新弹窗）
        slotsSeq: 0, hubSearchSeq: 0, hubFilesSeq: 0,
      })

      function absorb(data, partial) {
        const g = gate.current
        if (!g.alive || !data) return
        const prevState = g.state || {}
        const mergePart = (key) => (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key]))
          ? { [key]: { ...((prevState[key] && typeof prevState[key] === 'object' && !Array.isArray(prevState[key])) ? prevState[key] : {}), ...data[key] } }
          : {}
        // 第七轮 R7-UI-04：局部 POST 响应中的 inference/runtime/backends/health 只带部分字段，
        // 浅合并会把 inference.options/oga 等整块冲掉，导致停止/启动后误报运行时未安装。
        const next = partial
          ? { ...prevState, ...data, ...mergePart('inference'), ...mergePart('runtime'), ...mergePart('backends'), ...mergePart('health') }
          : data
        /**
         * 1.9.79：**框架更新装完后立刻刷新一次面板**（用户要求「下载安装完成后刷新一次面板」）。
         *
         * 后端装完会回写配置（llamaExe / backendPref）并 killAll，但前端只能等下一次 3 秒轮询
         * 才会看到新 exe；而 `/slots` 是另一条独立请求，更晚才会更新。用户刚看到「已完成」，
         * 面板上的引擎版本/槽位状态还是旧的，会以为没装好。
         *
         * 这里检测 `updates.progress` 的 running → done 迁移，主动拉一次 state 与 /slots。
         * `updateSettled` 防重：done 状态会保留 10 分钟，不能每轮都刷。
         */
        const upStateOf = (v) => String((((v || {}).updates || {}).progress || {}).state || '')
        const prevUp = upStateOf(g.state)
        const nextUp = upStateOf(next)
        if (nextUp === 'done' && prevUp === 'running' && !g.updateSettled) {
          g.updateSettled = true
          setTimeout(() => {
            if (!g.alive) return
            try { refresh() } catch { /* ignore */ }
            try { refreshMultiSlots() } catch { /* ignore */ }
          }, 0)
        }
        if (nextUp !== 'done') g.updateSettled = false
        g.state = next
        if (data.csrfToken) g.security.csrf = data.csrfToken
        const rev = data.rev || (data.config && data.config.rev)
        if (rev != null && rev !== '') g.security.rev = rev
        setState(next)
        if (!g.selectionDirty) setDraft((d) => convergeSelection(selectionFrom(next), next, d))
        if (!g.settingsDirty && next.config) setSettings(settingsFrom(next.config))
      }
      /**
       * 1.9.0：无 NPU 时把草稿的选中态收敛到唯一的 GPU 模式（优先 Vulkan）。
       *
       * 为什么只动草稿、不动配置：
       *   已保存的 backendPref 可能是 flm/amd-hybrid（换过机器、或 NPU 这次没探到）。
       *   如果直接把它写回后端，用户会看到"我的配置被面板悄悄改了"——他明明没点保存。
       *   所以这里只改内存里的 draft，配一个「原选择被隐藏」的提示，等他自己点保存/启动才落盘。
       *
       * 只收敛"保存值"：如果 draft 里已经是用户手动选过的状态，不再覆盖（否则用户
       * 点了「仍然显示」后选回 flm，下一次轮询就会把他的选择冲掉）。
       */
      function convergeSelection(sel, snapshot, current) {
        if (!sel || !sel.selected) return sel
        if (NPU_FRAMEWORKS.indexOf(sel.selected) < 0) return sel
        /**
         * 1.9.45 修：这里原来直接读闭包里的 `npuRevealed`，而 `absorb()` 是**渲染时**
         * 捕获的箭头函数；轮询的 `refresh()` 回调持有的是旧闭包，读到的永远是
         * 首次渲染时的 `false`。后果：用户点了「仍然显示这些框架」并选回 flm，
         * 下一次轮询又把草稿收敛到 vulkan —— 选择在两次轮询之间反复横跳。
         *
         * 改用 `gate.current.revealed`（ref，跨渲染恒为最新值）。state 仍保留给
         * 渲染用（`npuHidden` / `frameVisible` 要读它触发重渲染），两者在
         * 「仍然显示」的点击处理里同步写入。
         */
        const revealed = gate.current.revealed === true
        if (hasNpu(snapshot) || revealed) return sel
        const cur = String((current || {}).selected || '')
        // 草稿已经是用户动过的（≠ 已保存值）就不要覆盖它
        if (cur && cur !== String((((snapshot || {}).config) || {}).backendPref || '') && cur !== String(((snapshot || {}).inference || {}).selected || '')) {
          return sel
        }
        return { ...sel, selected: NPU_FALLBACK_MODE }
      }
      function logEvent(text) {
        const g = gate.current
        g.events = [{ at: Date.now(), text }, ...(g.events || [])].slice(0, 8)
      }
      async function refresh(manual) {
        const g = gate.current
        /**
         * 1.9.73 修 P1-7：**长任务期间允许只读轮询**。
         *
         * 事故现场：点「安装运行时」后，POST runtime/download 要下载几百 MB，
         * `perform()` 全程 pending，而这一行 `if (g.pending) return`
         * 把 3 秒轮询整条挡死 → 进度条（数据源 `state.backends.download`）
         * **永远拿不到数据** → 用户看到界面卡住，只能退出面板重进（重进时才拉一次）。
         * 这和 1.9.71 修「框架更新」时承认的是同一个坑，但只修了更新那一块。
         *
         * 修法：`g.pending` 的保护目的是「别让旧快照覆盖操作中的状态」，
         * 而 `absorb(data, true)`（merge 模式）本来就只做增量合并、不覆盖草稿。
         * 所以长任务期间放行轮询是安全的——只是**不让它覆盖用户正在编辑的
         * 设置草稿**（absorb 第二参 true 已经保证）。真实写操作仍然禁用按钮。
         *
         * 只对「已知的长任务」放行，其余保持原样，避免把旧快照问题引回来。
         */
        if (!g.alive) return
        if (g.pending && !g.pollDuringPending) return
        const seq = ++g.seq
        const gen = g.gen
        if (g.read) g.read.abort()
        const controller = new AbortController()
        g.read = controller
        try {
          const data = await request('state', { signal: controller.signal })
          // 启动/停止确认（gen 变化）之后，任何"启动前发出"的旧响应一律丢弃
          /**
           * 1.9.79 修：这里原来只看 `g.pending` —— 与上面 3371 行的放行条件自相矛盾。
           * 长任务（runtime/download 等）期间 3371 放行了轮询，请求也真的发出去了，
           * 但响应回来后被这一行按 pending 丢掉：进度条（数据源 state.backends.download）
           * **永远拿不到数据**。1.9.73 声称修好的「安装中能看到百分比」其实没生效。
           *
           * 判据必须与 3371 一致：pending 且**不是**长任务时才丢。
           * merge 模式（第二参 true）只做增量合并、不覆盖草稿，正是 pending 期间要的语义。
           */
          if (!g.alive || seq !== g.seq || (g.pending && !g.pollDuringPending) || gen !== g.gen) return
          absorb(data, !!(g.pending && g.pollDuringPending))
          g.lastRead = Date.now()
          setReadError('')
          // 1.9.17：手动刷新时一并更新多模型槽位（避免又开一个轮询）
          if (manual) refreshMultiSlots()
          if (manual) {
            g.conflict = false
            setConflict(false)
            setError('')
            // 第七轮 R7-UI-01：手动刷新明确以服务器快照为准，清掉脏标记并重载草稿；
            // 旧实现保留过期草稿 + 最新 baseRev，下一次保存覆盖其他窗口已保存的字段。
            g.settingsDirty = false
            setSettingsDirty(false)
            g.selectionDirty = false
            setSelectionDirty(false)
            if (data && data.config) setSettings(settingsFrom(data.config))
            setDraft((d) => convergeSelection(selectionFrom(data), data, d))
            setNotice('已刷新状态；未保存的草稿已重置为服务器最新值。')
          }
        } catch (e) {
          if (g.alive && seq === g.seq && e.name !== 'AbortError') setReadError('无法获取最新状态：' + errText(e))
        } finally {
          if (g.read === controller) g.read = null
        }
      }
      useEffect(() => {
        const g = gate.current
        g.alive = true
        refresh()
        // 1.9.17：首次挂载拉一次多模型槽位（之后只在手动刷新/增删后更新，不参与 3 秒轮询）
        refreshMultiSlots()
        const poll = () => { if (!document.hidden && !g.read) refresh() }
        const timer = setInterval(poll, 3000)
        document.addEventListener('visibilitychange', poll)
        return () => {
          g.alive = false
          ++g.seq
          clearInterval(timer)
          if (g.slowTimer) clearTimeout(g.slowTimer)
          document.removeEventListener('visibilitychange', poll)
          if (g.read) g.read.abort()
          if (g.operation) g.operation.abort()
        }
      }, [])

      /**
       * 1.9.10：操作结果（如「完成 · 已停止推理」）改成**悬浮提示并自动消失**。
       *
       * 用户反馈：这类「完成 xxx」原先是页面顶部的一个内联 Note 块，占着一整行、
       * 不会自己消失，得刷新或做下一个操作才会被顶掉——位置突兀且要手动清理。
       *
       * 现在渲染成右下角悬浮 toast：4.2 秒后自动关闭，也支持手动点 × 关掉。
       * 只对 notice（操作成功回执）生效；error / conflict / readError 这类**必须留住**
       * 让用户看清楚的问题仍然内联显示，不自动消失（自动消失会让人错过真实故障）。
       */
      useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => { if (gate.current.alive) setNotice('') }, 4200)
        return () => clearTimeout(timer)
      }, [notice])
      /** 审计 R2-17：复制成功的「已复制」提示 2.5 秒后自动清除，别一直挂着。 */
      useEffect(() => {
        if (!copiedAt) return undefined
        const timer = setTimeout(() => { if (gate.current.alive) setCopiedAt(0) }, 2500)
        return () => clearTimeout(timer)
      }, [copiedAt])

      /**
       * 1.9.57：操作失败时把错误条**滚进视野**。
       *
       * 真实故障：用户点「Vulkan → CUDA」切换，服务端回了 400
       * 「请先选择该框架的模型」，前端按设计回滚了草稿 —— 于是单选又落回 Vulkan。
       * 用户看到的是「确认了但没切过去」，完全不知道有报错。
       *
       * 原因不是没提示，而是提示的位置：错误条渲染在页签下方（页面顶部），
       * 而用户正看着「推理模式」卡片（偏下方）。滚一下都算不上「没提示」，
       * 但确实等于没看见。
       *
       * 所以错误出现时把它滚到视口中间。三处防抖：
       *   ① 只在 error 从空变非空时触发（不打断用户阅读已有错误）；
       *   ② `scrollIntoView` 不存在时静默跳过（测试环境的假 document 没有它）；
       *   ③ 行为用 smooth 但包 try/catch —— 某些环境不支持 options 对象。
       */
      useEffect(() => {
        if (!error) return
        try {
          const el = document.querySelector('[data-testid="dnp-error"]')
          if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' })
          }
        } catch { /* 滚动失败不影响错误本身 */ }
      }, [error])

      /* ---- 请求层：CSRF + 乐观并发 revision ---- */
      async function request(suffix, opts) {
        const options = opts || {}
        const headers = { accept: 'application/json' }
        const init = { credentials: 'same-origin', headers, signal: options.signal }
        if (options.body !== undefined) {
          const security = options.security || {}
          if (!security.csrf || security.rev == null || security.rev === '') throw new Error('安全上下文未就绪，请先刷新状态。')
          init.method = 'POST'
          headers['content-type'] = 'application/json'
          headers['x-dsh-npu-csrf'] = String(security.csrf)
          headers['x-dsh-npu-base-rev'] = String(security.rev)
          init.body = JSON.stringify({ ...options.body, baseRev: security.rev })
        }
        const response = await fetch(ROUTE + '/' + suffix, init)
        let data
        try { data = await response.json() } catch { throw new Error('服务端返回了无效的 JSON（HTTP ' + response.status + '）。') }
        if (!response.ok || data.ok === false) {
          /**
           * 1.9.60 修：**只有「版本冲突」才是真冲突**，不能把任何 409 都当成它。
           *
           * 真机故障（用户截图）：服务端因为「当前框架下别名重复」回了 409，
           * 客户端却显示「配置已在其他位置修改」，并且按冲突处理 **锁死全部写操作**
           * ——用户明明什么冲突都没有，却只能点刷新。
           *
           * 服务端 409 至少有两种完全不同的含义：
           *   ① 乐观并发失败（rev 过期）→ 必须锁写、必须先刷新，
           *      因为继续写会用旧快照覆盖别人的修改；
           *   ② 业务规则拒绝（别名重复、单模型框架已满、槽位不属于当前框架）→
           *      改一下参数重试就行，**绝不能锁面板**。
           *
           * 区分办法：看服务端给的 message。版本冲突的文案是固定的一类
           * （历史上出现过「配置已被其他窗口修改」「配置已在其他位置修改」两种写法）；
           * 其余 409 一律按普通错误展示服务端的原话——那句原话本来就是给用户看的，
           * 比一句与事实不符的「配置冲突」有用得多。
           *
           * 拿不到 message 时按版本冲突处理（保守：宁可让用户刷新一次，
           * 也不能让他在过期快照上继续写）。
           */
          const rawErr = data && data.error
          const serverMsg = typeof rawErr === 'string' ? rawErr : String((rawErr && rawErr.message) || '')
          const revConflict = response.status === 409
            && (!serverMsg || /其他窗口|其他位置/.test(serverMsg))
          const e = new Error(revConflict
            ? '配置已在其他位置修改。请点击「刷新」获取最新版本，检查草稿后再保存。'
            : (serverMsg || errText(data.error || data)))
          e.status = response.status
          e.payload = data
          e.revConflict = revConflict
          throw e
        }
        return data
      }
      /**
       * 1.9.17：拉多模型槽位清单（GET /slots）。
       * 失败不打扰用户——多模型是可选功能，后端老版本没有这个路由时静默降级。
       */
      async function refreshMultiSlots() {
        try {
          const g = gate.current
          const seq = ++g.slotsSeq
          const data = await request('slots')
          // 第三轮 UI 竞态：手动刷新/写操作后的多次 /slots 并发时只有最新一次响应可落地。
          if (!g.alive || seq !== g.slotsSeq) return
          setMultiSlots(Array.isArray(data && data.slots) ? data.slots : [])
          /**
           * 1.9.22：框架能力边界也一起存下来。
           * 后端没给这些字段时（老版本）退回保守默认：按「支持多模型」处理，
           * 这样老后端至少不会被 UI 误锁成单模型。
           */
          setSlotsMeta({
            currentBackend: String((data && data.currentBackend) || ''),
            currentMultiModel: !(data && data.currentMultiModel === false),
            currentMaxSlots: data && data.currentMaxSlots !== undefined ? data.currentMaxSlots : null,
            currentSlotsUsed: Number((data && data.currentSlotsUsed) || 0),
            currentFullReason: String((data && data.currentFullReason) || ''),
            capabilities: Array.isArray(data && data.capabilities) ? data.capabilities : [],
            taskCatalog: Array.isArray(data && data.taskCatalog) ? data.taskCatalog : [],
            /** 1.9.76：任务目录是否已到位（空目录 = 老后端，界面要退回不显示能力胶囊） */
            taskCatalogLoaded: !!(data && Array.isArray(data.taskCatalog) && data.taskCatalog.length),
          })
        } catch { /* 老后端没有 /slots：保持上一次的值即可 */ }
      }
      /**
       * @param {object} [opts] 可选：`{ onFail }` —— 写入失败时回调。
       *   1.9.45 新增。`perform` 自己吞掉异常（它不 reject），所以调用方要回滚
       *   乐观更新只能靠这个回调，不能靠 `.catch()`（那样永远不触发）。
       */
      async function perform(label, work, onSuccess, isWrite, opts) {
        const g = gate.current
        const rt = runtimeOf(g.state)
        if (g.pending) return
        if (isWrite !== false) {
          // 审计 R2-15：旧实现静默 return，按钮漏判 conflict/门禁时用户点击没有任何反馈。
          // 现在给出明确原因；各写按钮同时补 conflict/门禁禁用。
          const blocked = g.conflict
            ? '配置已在其他窗口修改：请先点「刷新」，检查草稿后再保存。'
            : (rt.switching || (g.state && (g.state.inference || {}).switching))
              ? '正在切换框架，请等它完成后再操作。'
              : rt.slots.some((s) => s && (s.starting || (Number(s.busy) || 0) > 0))
                ? '已有槽位正在处理请求，请等当前请求结束或先停止推理。'
                : !g.state ? '状态尚未读取完成，请稍候再试。' : ''
          if (blocked) { setError(blocked); return }
        }
        g.pending = true
        /**
         * 1.9.73 修 P1-7：长任务（下载/安装）自己要能看到进度，所以**放行只读轮询**。
         * 判断靠调用方显式声明（见 post(..., { pollDuring: true })），
         * 不猜时长——猜错了会把「旧快照覆盖草稿」的老问题引回来。
         */
        g.pollDuringPending = !!(opts && opts.pollDuring === true)
        ++g.seq
        if (g.read) { g.read.abort(); g.read = null }
        const controller = new AbortController()
        g.operation = controller
        setPending(label)
        setSlow(false)
        setError('')
        setNotice('')
        const slowTimer = setTimeout(() => { if (g.alive && g.pending) setSlow(true) }, SLOW_LOAD_MS)
        g.slowTimer = slowTimer
        let needsRevSync = false
        try {
          const data = await work(controller.signal, { ...g.security })
          if (!g.alive) return
          if (onSuccess) onSuccess(data)
          if (data && (data.config || data.runtime || data.rev || data.inference)) absorb(data, true)
          // 第三轮 UI-03：写成功但响应没带回新 rev（旧后端 / 只回 {ok,id} 的端点）时，
          // 先把最新 /state 拉回来更新 baseRev，再解除 pending；否则紧接着的下一次写会拿旧 rev 自造 409。
          if (isWrite !== false && !(data && (data.rev || (data.config && data.config.rev)))) needsRevSync = true
          setNotice(noticeOf(label, data))
        } catch (e) {
          if (!g.alive || e.name === 'AbortError') return
          // 1.9.60：只有版本冲突才锁面板；业务型 409（别名重复等）按普通错误处理
          if (e.status === 409 && e.revConflict) { g.conflict = true; setConflict(true) }
          const payload = e.payload || {}
          const detail = payload.rollbackError || (payload.error && payload.error.rollbackError)
          /**
           * 1.9.86：**前后端版本错位**的可读提示。
           *
           * 真机现场：面板刷新后拿到了新前端（下载走 `files` 分片数组），
           * 但 DSH 主进程还是旧后端（只认 `file`），于是报「需要 repo + file」。
           * 用户只会觉得「功能坏了」。这里把它翻译成可执行的一句话。
           */
          const rawMsg = errText(e)
          const stale = /需要 repo \+ file/.test(rawMsg)
          setError(rawMsg
            + (stale ? '（面板已更新、服务端仍是旧代码：请完全退出 DSH 再启动，只刷新页面不够）' : '')
            + (detail ? ' 回滚失败：' + errText(detail) + '。请停止推理并查看诊断。' : ''))
          logEvent('操作失败 · ' + label + ' · ' + errText(e))
          // 1.9.45：把失败交给调用方处理（例如回滚乐观更新的草稿）。
          if (opts && typeof opts.onFail === 'function') {
            try { opts.onFail(e) } catch { /* 回调自身的异常不能污染错误处理 */ }
          }
        } finally {
          clearTimeout(slowTimer)
          if (g.slowTimer === slowTimer) g.slowTimer = null
          if (g.operation === controller) g.operation = null
          if (needsRevSync && g.alive && !g.conflict) {
            g.pollDuringPending = true // 允许 refresh() 在 pending 期间落地最新 rev
            try { await refresh() } catch { /* refresh 自身已显示读错误 */ }
          }
          g.pending = false
          g.pollDuringPending = false
          if (g.alive) {
            setPending('')
            setSlow(false)
            refresh()
          }
        }
      }
      function post(suffix, body, label, onSuccess, opts) {
        const payload = CONFIRM_ROUTES.indexOf(suffix) >= 0
          ? { ...(body || {}), confirm: true }
          : (body || {})
        return perform(label, (signal, security) => request(suffix, { body: payload, signal, security }), onSuccess, undefined, opts)
      }
      function editSelection(id, value) {
        const g = gate.current
        g.selectionDirty = true
        setSelectionDirty(true)
        setDraft((d) => value === undefined ? { ...d, selected: id } : { selected: id, picks: { ...d.picks, [id]: value } })
      }
      function editSetting(key, value, section) {
        const g = gate.current
        g.settingsDirty = true
        setSettingsDirty(true)
        setSettings((d) => section ? { ...d, [section]: { ...d[section], [key]: value } } : { ...d, [key]: value })
      }
      /* ---- 启动 / 停止（含防弹回状态机） ---- */
      /**
       * 1.9.0：安装运行时的提示文案。
       *
       * 后端 POST runtime/download 现在**直接装 GitHub Release 的最新版**，失败才回退。
       * 三条来源必须在文案里分开说，尤其是 pinned —— 用户点的是「安装最新版」，
       * 如果实际装的是内置锁定版本却只回一句"安装成功"，那就是骗人。
       *   latest   → 已安装 <label> <version>（最新版）
       *   pinned   → 已安装 <label> <version>（内置回退版：<原因>）
       *   existing → 未能联网更新，继续使用已有 FastFlowLM <version>（仅 flm 可能）
       */
      function installNotice(data) {
        if (!data) return '安装运行时成功。'
        const id = String(data.id || '')
        const mode = modeOf(id)
        const label = (data.latest && data.latest.label) || (mode ? mode.label : (id || '运行时'))
        const version = String(data.version || '')
        const verText = version ? ' ' + version : ''
        const already = data.already === true ? '（本机已是最新，未重复下载）' : ''
        const why = data.fallbackReason ? String(data.fallbackReason) : ''
        if (data.source === 'existing') {
          return '未能联网更新，继续使用已有 FastFlowLM' + verText + (why ? '（' + why + '）' : '')
        }
        if (data.source === 'pinned') {
          return '已安装 ' + label + verText + '（内置回退版' + (why ? '：' + why : '') + '）' + already
        }
        return '已安装 ' + label + verText + '（最新版）' + already
      }
      function noticeOf(label, data) {
        if (label === '启动推理' && data && data.runtime) {
          const readySlots = (data.runtime.slots || []).filter((x) => x && x.ready)
          const base = apiBaseOf({ config: data.config || (gate.current.state || {}).config })
          /**
           * 1.9.104：**引擎起来 ≠ 模型加载了**。
           *
           * router 是懒加载的：点「启动推理」只拉起引擎，权重在首次请求时才读。
           * 2.0：回执只列用途名（最多 3 个）—— 以前把 6 条完整模型路径塞进 toast，
           * 在窄窗口里会变成一块遮住整屏的文本墙。
           */
          const engine = data.runtime.routers && data.runtime.routers.length ? '引擎已启动' : '已启动'
          const names = [...new Set(readySlots.map((x) => roleLabelOf(x.role) || modelLeaf(x.model) || x.id).filter(Boolean))]
          const preview = names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '')
          const head = readySlots.length
            ? engine + '，' + readySlots.length + ' 个模型已就绪' + (preview ? '：' + preview : '')
            : engine + '；模型会在首次请求时加载（大模型约 30–60 秒）'
          return head + (base ? ' · 接入地址 ' + base : '')
        }
        // 第六轮 R6-UI-03：后端 stop() 只停进程，不改 runtimeEnabled（1.9.37 起按需启动策略保持）
        if (label === '停止推理') return '已停止推理引擎（「按需启动」策略保持不变）。'
        /**
         * 1.9.70：常驻开关的回执。
         *
         * label 是 '常驻 <槽位 id>'（与按钮文案同源，见 renderStart 的 pinLabel），
         * 所以这里只判前缀；否则会落到最后那句通用的「常驻 main成功。」——
         * 用户看不懂「成功」指什么，也分不清是打开还是关掉。
         * 以响应体里的 keepLoaded 为准（没有就按 on 参数），别让回执和后端状态打架。
         */
        if (label.indexOf('常驻 ') === 0) {
          const id = label.slice('常驻 '.length)
          const body = data || {}
          const on = body.keepLoaded !== undefined ? body.keepLoaded === true : body.on === true
          return on
            ? '已设「' + id + '」为常驻，空闲不再回收。'
            : '已取消「' + id + '」常驻。'
        }
        // 1.9.96：下载完成后给明确回执（带落盘路径），并说明清单已刷新
        if (label === '下载模型') {
          const f = data && (data.file || (Array.isArray(data.files) && data.files[0] && data.files[0].file))
          return f
            ? '下载完成：' + String(f) + '（模型清单已刷新，可在「模型调用表」里启用）'
            : '下载完成，模型清单已刷新。'
        }
        // 安装运行时：把返回体的 version / source / fallbackReason 拼成一句人话
        if (label === '安装运行时') return installNotice(data)
        /**
         * 1.9.71：框架更新现在是**后台任务**，接口只回 {started:true}；
         * 不能再说「安装框架更新成功。」——那会让用户以为已经装完了。
         */
        if (label === '安装运行时更新' && data && data.started) {
          return '已开始下载并安装，进度会显示在「运行时更新」卡片里，完成后这里也会提示。'
        }
        if (label === '更新 Strata' && data) {
          if (data.alreadyRunning) return 'Strata 更新已经在进行中；阶段与进度显示在「推理运行时」的 Strata 行（刷新/换标签仍保留）。'
          if (data.started) return 'Strata 更新任务已启动：阶段和百分比会实时显示在「推理运行时」的 Strata 行（它与当前推理框架无关，不会停止正在跑的推理）。'
          if (data.ok !== false) return data.version ? 'Strata 已更新，当前版本 ' + data.version + '。' : 'Strata 更新完成。'
        }
        // 审计 R2-16：后端会如实返回被托管规则过滤的 ignored / 拒绝的 preset 键；
        // 旧 UI 从不读它们，仍提示「保存启动参数成功」。现在明确告知用户。
        if (label === '保存启动参数' && data && typeof data === 'object') {
          const ignored = Array.isArray(data.ignored) ? data.ignored.map((x) => String(x)).filter(Boolean) : []
          const rejected = Array.isArray(data.presetRejected) ? data.presetRejected.map((x) => String(x)).filter(Boolean) : []
          const bits = []
          if (ignored.length) bits.push('已忽略由插件托管的参数：' + ignored.join(' '))
          if (rejected.length) bits.push('已忽略无效的预设参数：' + rejected.join('、'))
          if (bits.length) return '启动参数已保存，但' + bits.join('；') + '。'
          return '启动参数已保存。'
        }
        return label + '成功。' + (data && data.restartRequired ? '部分设置需要重启 DSH 后生效。' : '')
      }
      /**
       * 1.9.15：保存/启动成功后，**立刻用响应里的真实配置重建草稿**。
       *
       * 修的真实问题（用户截图）：点「保存并切换」成功，模型下拉框却跳回「请选择模型」。
       *
       * 原因是旧代码只清了 `selectionDirty` 标志，然后等下一次 `refresh()` 轮询去 `absorb()`
       * 重建草稿。这中间有两个坑：
       *   1. 轮询请求可能在置位前就发出去了，回来时 `absorb` 看到 `selectionDirty` 仍为 true → 跳过重建；
       *   2. 就算重建了，`absorb` 用的是 `selectionFrom(next)`，而 `picks` 只从 `config.pinned`
       *      和 **running** 槽位取。保存并切换只写配置、不加载模型，槽位没跑起来，
       *      一旦 `pinned` 在那次快照里还没更新（或顺序不同），`picks` 就是空的 → 下拉框空。
       *
       * 现在：直接用保存响应里的 `config` 落草稿，确定性地把用户刚选的模型留在框里。
       */
      function syncDraftFromConfig(data) {
        const cfg = (data && data.config) || (data && data.state && data.state.config) || null
        if (!cfg) return
        const id = String(cfg.backendPref || (data && data.inference && data.inference.selected) || '')
        if (!id) return
        const pinned = (cfg.pinned && typeof cfg.pinned === 'object') ? cfg.pinned : {}
        setDraft((d) => {
          // 优先用后端确认过的 pinned 值；后端没给就保留用户刚选的那个，别清空
          const next = { ...d.picks }
          if (pinned[id]) next[id] = pinned[id]
          return { selected: id, picks: next }
        })
      }
      function markLaunch(kind, data) {
        const g = gate.current
        g.gen += 1
        const rt = (data && data.runtime) || runtimeOf(g.state)
        const readyIds = (rt.slots || []).filter((s) => s && s.ready === true).map((s) => s.id)
        if (kind === 'start' && readyIds.length) g.overlay = { ids: readyIds, until: Date.now() + OVERLAY_MS }
        if (kind === 'stop') g.overlay = { ids: [], until: 0 }
        logEvent((kind === 'start' ? '启动确认' : '停止确认') + ' · ' + readyIds.join(', ') + (readyIds.length ? ' ready' : ' 无 ready 槽位'))
      }
      function startSelected(source) {
        // 第三轮 UI-05：底部命令栏/任何非按钮入口也必须遵守与启动按钮相同的门禁。
        if (busy || conflict || startBlockReason) {
          if (source === 'command') setError('无法启动推理：' + (conflict ? '存在配置冲突，请先刷新再操作' : (startBlockReason || '当前有操作进行中，请稍候再试')))
          return
        }
        if (!draft.selected) return
        const id = draft.selected
        const model = draft.picks[id] || ''
        const body = { id, load: true }
        if (id !== 'amd-hybrid' && model) body.model = model
        post('backend', body, '启动推理', (data) => {
          gate.current.selectionDirty = false
          setSelectionDirty(false)
          // 1.9.15：同「保存并切换」——用响应重建草稿，避免模型框跳回占位
          syncDraftFromConfig(data)
          markLaunch('start', data)
          // 1.9.79：启动后槽位状态变了（ready/port/lastError），调用表要立即刷新
          refreshMultiSlots()
          /**
           * 1.9.104：**启动后立刻拉一次 state**。
           *
           * 原来只等下一次 3 秒轮询 —— 而「引擎起来了、模型还没加载」正是用户
           * 最想立刻看到的那一帧；等 3 秒状态才变，体感就是「点了没反应」。
           * 现在后端每次 state 都会带上真实的 loadState，拉一次就能显示准。
           */
          try { refresh() } catch { /* ignore */ }
        })
      }
      function stopRuntime(source) {
        if (busy || conflict || stopBlockReason) {
          if (source === 'command') setError('无法停止推理：' + (conflict ? '存在配置冲突，请先刷新再操作' : (stopBlockReason || '当前有操作进行中，请稍候再试')))
          return
        }
        post('runtime/stop', {}, '停止推理', (data) => {
          markLaunch('stop', data)
          // 第六轮 R6-UI-02：调用表(/slots)独立缓存，停止成功后必须重拉，否则仍显示“已加载 · 共享”
          refreshMultiSlots()
          // 1.9.104：停止后同样立刻刷新，别让「已停止」和绿灯之间空 3 秒
          try { refresh() } catch { /* ignore */ }
        })
      }
      /**
       * 1.9.45：框架切换的**唯一**入口（用户要求：点框架立刻弹窗确认，确认就切、取消就不切）。
       *
       * 设计要点，逐条对应踩过的坑：
       *
       * 1. **不直接写盘**。点击只把「想切到哪个」放进 `pendingSwitch`，由弹窗裁决。
       *    这样取消时零副作用——配置和正在跑的推理都不动。
       *
       * 2. **`from` 在点击那一刻快照**。因为 `editSelection` 会先把草稿改成新值，
       *    取消时必须退回到「点之前真正选中的那个」，否则用户取消后看到的是
       *    一个既没切成功、选中态又对不上的界面。
       *
       * 3. **切到当前已在用的框架时直接短路**：不弹窗、不发请求。
       *    原来点「保存并切换」会真的往 /backend 发一次同值写，触发一次
       *    无意义的 rev 递增和 `restartRequired` 提示，属于噪音。
       *
       * 4. **提交仍走 `post('backend', …)`**，和「启动推理」共用同一个 backend 事务，
       *    所以 CSRF 头、baseRev、409 冲突处理、busy 互斥全部继承，不另起一套。
       */
      function requestSwitch(id) {
        if (!modeOf(id)) return
        /**
         * 已经在用这个框架：不弹窗、不发请求。
         *
         * 判据必须同时满足「已保存的 backendPref == 目标」**且**「该框架当前可见」。
         *
         * 为什么加上「可见」这个条件（测试抓到的反例）：无 NPU 机器上配置里
         * 存的是 flm，flm 默认被隐藏、草稿收敛到 llamacpp-vulkan；用户点
         * 「仍然显示这些框架」把 flm 选回来时，`backendPref` 仍是 flm ——
         * 只按配置判断就会误认为「已经在用了」，弹窗不出来、点了没反应。
         * 但实际上这个框架在本机根本不可用，用户点它就是想换过去（哪怕换不成），
         * 必须弹窗让他看到「运行时尚未就绪」的警告。
         */
        const saved = String(((gate.current.state || {}).config || {}).backendPref || '')
        if (saved === id && frameApplicable(id)) return
        setPendingSwitch({ id, from: String(draft.selected || '') })
      }
      /** 确认切换：写配置（不加载模型），成功后清草稿脏标记并同步真实配置 */
      function confirmSwitch() {
        const target = pendingSwitch
        if (!target) return
        /**
         * 审计 R2-14：Enter 快捷键曾绕过 disabled，先乐观修改草稿再被 perform 静默拦截，
         * 结果没有请求却显示「未保存」并粘住目标框架。门禁不通过时绝不先改草稿，并说明原因。
         */
        const g = gate.current
        const rt = runtimeOf(g.state)
        const blocked = g.pending
          ? '有操作正在进行，请稍候再切换框架。'
          : g.conflict
            ? '配置已在其他窗口修改：请先点「刷新」，检查草稿后再保存。'
            : (rt.switching || (g.state && (g.state.inference || {}).switching))
              ? '正在切换框架，请等它完成。'
              : rt.slots.some((s) => s && (s.starting || (Number(s.busy) || 0) > 0))
                ? '已有槽位正在处理请求，请等当前请求结束或先停止推理。'
                : !g.state ? '状态尚未读取完成，请稍候再试。' : ''
        if (blocked) { setPendingSwitch(null); setError(blocked); return }
        const id = target.id
        const prev = target.from
        const body = { id, load: false }
        if (id !== 'amd-hybrid' && draft.picks[id]) body.model = draft.picks[id]
        setPendingSwitch(null)
        /**
         * 乐观更新草稿：先把选中态落到目标框架，再去发请求。
         *
         * 为什么不只等响应：`/backend` 的响应体不保证带 `config`（后端在不同路径下
         * 返回体形态不同，有些只回 `{ok:true}`）。如果只靠 `syncDraftFromConfig`
         * 重建草稿，那种情况下列表里的单选会「点完没反应」——用户以为没点上。
         * 先乐观置位，响应真带了 config 再用它收敛，两条路径都对。
         */
        setDraft((d) => ({ ...d, selected: id }))
        gate.current.selectionDirty = true
        setSelectionDirty(true)
        post('backend', body, '切换框架', (data) => {
          gate.current.selectionDirty = false
          setSelectionDirty(false)
          syncDraftFromConfig(data)
          markLaunch('switch', data)
          /**
           * 1.9.79 修：切换框架后必须**重新拉一次 /slots**。
           *
           * 调用表、并发能力文案、当前框架的槽位清单全部来自 /slots；
           * 只同步 config 的话，这几次轮询拿到的还是**上一个框架**的快照：
           * 从 flm 切到 Vulkan 后界面仍然写「当前框架一次只能加载一个模型」，
           * 旧框架的行冒充成当前框架的行（点「移除」直接 404），
           * 直到用户手动刷新或增删槽位才会恢复。
           */
          refreshMultiSlots()
        }, {
          /**
           * 写盘失败（409 冲突、422 校验、网络错误等）：**必须把乐观更新回滚掉**。
           *
           * 不回滚的后果是假象：单选停在「已切到 ROCm」，而配置根本没写进去；
           * 同时 `selectionDirty` 为 true 会让后续轮询跳过草稿重建，
           * 于是这个错误状态会一直粘住，直到用户手动刷新。
           */
          onFail: () => {
            if (!gate.current.alive) return
            setDraft((d) => ({ ...d, selected: prev || d.selected }))
            // 退回原值后草稿与磁盘一致，脏标记也要撤销，
            // 让轮询恢复正常、卡片不再挂「未保存」
            gate.current.selectionDirty = false
            setSelectionDirty(false)
          },
        })
      }
      /** 取消切换：草稿回滚到点击前的选中项，配置与运行态一律不动 */
      function cancelSwitch() {
        const target = pendingSwitch
        setPendingSwitch(null)
        if (!target) return
        setDraft((d) => ({ ...d, selected: target.from || d.selected }))
        // 草稿回到原样了，脏标记也要跟着撤销，否则卡片会一直挂着「未保存」
        const saved = String(((gate.current.state || {}).config || {}).backendPref || '')
        if (!target.from || target.from === saved) {
          gate.current.selectionDirty = false
          setSelectionDirty(false)
        }
      }
      function saveSettings() {
        let patch
        try { patch = settingsPatch(settings) } catch (e) { setError(errText(e)); return }
        post('config', { patch }, '保存设置', () => {
          gate.current.settingsDirty = false
          setSettingsDirty(false)
        })
      }
      /* ---- 1.9.84：模型搜索 → 选量化 → 下载 ---- */
      function hubSizeText(bytes) {
        const n = Number(bytes) || 0
        if (!n) return ''
        return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n / 1048576).toFixed(0) + ' MB'
      }
      /** 1.9.92：下载速度（字节/秒 → 人话） */
      function hubSpeedText(bytesPerSec) {
        const n = Number(bytesPerSec)
        if (!Number.isFinite(n) || n <= 0) return ''
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB/s'
        return (n / 1024).toFixed(0) + ' KB/s'
      }
      function hubCountText(n) {
        const v = Number(n) || 0
        return v >= 10000 ? (v / 10000).toFixed(1) + ' 万' : String(v)
      }
      /** 搜索模型（只读接口，不走 perform，避免被「有槽位在跑」挡住） */
      async function hubSearch() {
        const q = hub.q.trim()
        if (q.length < 2) { setHub((h) => ({ ...h, error: '关键字至少 2 个字符' })); return }
        const g = gate.current
        const seq = ++g.hubSearchSeq
        g.hubFilesSeq += 1 // 新搜索使旧的选仓库/文件请求失效
        setHub((h) => ({ ...h, open: true, loading: 'search', error: '', items: [], repo: '', files: [] }))
        try {
          const data = await request('model/search', { body: { q }, security: gate.current.security })
          if (!g.alive || seq !== g.hubSearchSeq) return
          setHub((h) => ({ ...h, items: Array.isArray(data.items) ? data.items : [], loading: '' }))
        } catch (e) {
          if (!g.alive || seq !== g.hubSearchSeq) return
          setHub((h) => ({ ...h, loading: '', error: errText(e) }))
        }
      }
      /** 选一个仓库 → 列出 GGUF 文件（量化/体积） */
      async function hubPick(repo) {
        if (!repo) return
        const g = gate.current
        const seq = ++g.hubFilesSeq
        g.hubSearchSeq += 1 // 选仓库后，旧的搜索响应不能再清 loading/覆盖列表
        setHub((h) => ({ ...h, open: true, loading: 'files', repo, files: [], error: '' }))
        try {
          // 1.9.85：同时列 ONNX（落到 Mods/ONNX，与 GGUF 分目录）
          const data = await request('model/files', { body: { repo, formats: ['gguf', 'onnx'] }, security: gate.current.security })
          if (!g.alive || seq !== g.hubFilesSeq) return
          setHub((h) => ({ ...h, files: Array.isArray(data.files) ? data.files : [], loading: '' }))
        } catch (e) {
          if (!g.alive || seq !== g.hubFilesSeq) return
          setHub((h) => ({ ...h, loading: '', error: errText(e) }))
        }
      }
      function hubDownload(file) {
        const repo = hub.repo
        if (!repo || !file || !file.path) return
        const body = { repo }
        if (file.format === 'ONNX') {
          // ONNX 模型包：repo 作子目录，多个文件才能凑成一个模型包
          body.file = file.path
          body.subdir = repo
        } else {
          // GGUF 分片：一次下全（缺一片 llama.cpp 就加载不了）
          body.files = Array.isArray(file.paths) && file.paths.length ? file.paths : [file.path]
        }
        post('model/download', body, '下载模型', () => {
          setHub((h) => ({ ...h, files: h.files.map((f) => (f.path === file.path ? { ...f, downloaded: true } : f)) }))
        }, { pollDuring: true })
      }
      /** 1.9.121：关闭模型选择弹窗（不丢搜索词，再按回车可重新搜索） */
      function hubClose() {
        gate.current.hubSearchSeq += 1
        gate.current.hubFilesSeq += 1
        setHub((h) => ({ ...h, open: false, loading: '', error: '', repo: '', files: [] }))
      }
      /** 从文件列表返回仓库搜索结果 */
      function hubBack() {
        gate.current.hubFilesSeq += 1
        setHub((h) => ({ ...h, loading: '', error: '', repo: '', files: [] }))
      }
      /** 1.9.95：暂停（保留 .part）或取消（删除 .part）当前下载 */
      async function hubDlAction(pause) {
        try {
          await request('model/download/cancel', { body: { pause: !!pause }, security: gate.current.security })
        } catch (e) {
          if (gate.current.alive) setError(errText(e))
        }
      }
      /** 1.9.95：继续（后端按 .part 大小自动续传） */
      function hubResume() {
        const d = (gate.current.state && gate.current.state.download) || {}
        // 第七轮 R7-UI-03：直链下载暂停后没有 repo/files，用后端保存的原始 url 续传。
        const directUrl = String(d.url || '')
        if (directUrl) {
          const body = { url: directUrl }
          if (d.file) body.file = String(d.file).split(/[\\/]/).pop()
          post('model/download', body, '下载模型', null, { pollDuring: true })
          return
        }
        const repo = String(d.repo || '')
        const files = Array.isArray(d.files) ? d.files : []
        if (!repo || !files.length) { setError('继续下载缺少 repo/文件列表，请重新点下载。'); return }
        post('model/download', { repo, files }, '下载模型', null, { pollDuring: true })
      }
      function copyAddress(text) {
        copyToClipboard(text).then((ok) => {
          // 审计 R2-17：只有真正复制成功才显示「已复制」；失败不要同时挂成功标签。
          setCopiedAt(ok ? Date.now() : 0)
          if (ok) setNotice('已复制接入地址：' + text)
          else setNotice('复制失败（浏览器未授权剪贴板）：请手动选中并复制地址：' + text)
        })
      }
      function loadDetails() {
        perform('读取诊断', async (signal) => {
          const [diag, log] = await Promise.all([request('diagnostics', { signal }), request('logs?tail=100', { signal })])
          return { diag, log }
        }, (data) => { setDiagnostics(data.diag); setLogs(data.log) }, false)
      }
      function runHealthFix(item) {
        if (!item || !item.fix) return
        post(item.fix.suffix, item.fix.body || {}, '重新探测', (data) => {
          if (data && Array.isArray(data.items)) absorb({ health: { items: data.items, generatedAt: data.generatedAt, ok: data.ok } }, true)
        })
      }

      /* ---- 派生值 ---- */
      const s = state || {}
      /** 1.9.84：模型下载进度（面板每 3 秒轮询 state，长任务期间也放行） */
      const dl = (state && state.download) || {}
      const dlRunning = dl.state === 'running'
      /** 暂停中也算「有下载活动」（文件行进度条停在暂停位置） */
      const dlActive = dlRunning || dl.state === 'paused'
      const dlText = dlRunning
        ? '下载中 ' + ((Number(dl.got) || 0) / 1048576).toFixed(1) + ' / ' + (dl.total ? (Number(dl.total) / 1048576).toFixed(1) : '?') + ' MB'
        : ''
      const c = s.config || {}
      const inference = s.inference || {}
      const rt = runtimeOf(s)
      const slots = rt.slots
      const view = runtimeView(s, gate.current.overlay)
      const health = healthOf(s)
      const backends = backendsOf(s)
      const sec = securityOf(s)
      const oga = inference.oga || {}
      // 1.7.0 一键部署快照：status/steps/nextActions/tail 由后端 lib/oga-install.mjs 产出，
      // 随 GET state 每 3 秒轮询一起回来，不需要单独轮询接口。
      const setup = (s.ogaSetup && typeof s.ogaSetup === 'object') ? s.ogaSetup : { status: 'idle', steps: [], nextActions: [], tail: [], current: '' }
      const setupRunning = setup.status === 'running'
      const setupSteps = Array.isArray(setup.steps) ? setup.steps : []
      const setupDone = setupSteps.filter((x) => x && x.state === 'ok').length
      // 1.8.0 多显卡：结构化 GPU 清单（health.gpu.gpus）与逐后端设备清单（backends.deviceInventory）
      const gpuInfo = ((health.items || []).find((x) => x && x.id === 'gpu')) || null
      const gpuRealCount = (gpuInfo && Array.isArray(gpuInfo.gpus) ? gpuInfo.gpus : []).filter((g) => g && !g.virtual && g.vendor).length
      const deviceInventory = (() => {
        const inv = (s.backends || {}).deviceInventory
        return inv && Array.isArray(inv.inventory) ? inv.inventory : []
      })()
      // 1.9.0：NPU 门控。npuPresent=true（含"不确定"）时一切照旧；false 时藏 flm / amd-hybrid。
      // npuHidden = 真的没有 NPU 且用户没点「仍然显示」。
      const npuPresent = hasNpu(state)
      const npuHidden = !npuPresent && !npuRevealed
      /**
       * 1.9.15：**按硬件能力统一门控**（用户要求）。
       *
       * 原来只有 NPU 做了门控，「无 AMD 卡却显示 ROCm」「无 N 卡却显示 CUDA」
       * 这类不适用项一直摆在运行环境、GPU 设备绑定、推理运行时、引擎与硬件、
       * 推理模式里，用户看到一堆装不了/用不上的东西。
       *
       * 现在统一成一张表，所有页面共用 `frameVisible()`：
       *   - flm / amd-hybrid → 需要 AMD NPU
       *   - llamacpp-cuda    → 需要 NVIDIA 卡
       *   - llamacpp-rocm    → 需要 AMD 卡
       *   - llamacpp-vulkan  → 永远显示（AMD/Intel/NVIDIA 通吃，是兜底后端）
       *
       * **判定要保守**：探测结果缺失/不确定时一律**显示**（做不到"确定没有"就别藏），
       * 否则探测一失败，用户会以为插件把功能弄丢了。
       */
      const gpuVendors = new Set()
      for (const g of (gpuInfo && Array.isArray(gpuInfo.gpus) ? gpuInfo.gpus : [])) {
        if (g && !g.virtual && g.vendor) gpuVendors.add(String(g.vendor).toLowerCase())
      }
      const hasNvidiaGpu = gpuVendors.has('nvidia')
      const hasAmdGpu = gpuVendors.has('amd')
      const hasIntelGpu = gpuVendors.has('intel')
      // 探测不到任何显卡信息 → 不下"没有"的结论，全部照旧显示
      const vendorKnown = gpuVendors.size > 0
      /** 某个框架在当前硬件下是否「适用」（不适用就整行隐藏） */
      const frameApplicable = (id) => {
        if (NPU_FRAMEWORKS.indexOf(id) >= 0) return npuPresent || npuRevealed
        // 厂商门控只在确实探测到显卡时生效；探测失败不隐藏
        if (!vendorKnown) return true
        if (id === 'llamacpp-cuda') return hasNvidiaGpu
        if (id === 'llamacpp-rocm') return hasAmdGpu
        // 1.9.120：Strata 按后端变体门控；旧 strata 是自动模式，NVIDIA/AMD/Intel 任一真卡即可
        if (id === 'strata-cuda') return hasNvidiaGpu
        if (id === 'strata-hip') return hasAmdGpu
        if (id === 'strata-sycl') return hasIntelGpu
        if (id === 'strata') return hasNvidiaGpu || hasAmdGpu || hasIntelGpu
        return true // llamacpp-vulkan 兜底，永远显示
      }
      /**
       * 1.9.48：**没装的框架不该出现在切换列表里**（用户要求）。
       *
       * 用户原话：「如果框架没有安装，则切换框架里面也不应该出现」。
       *
       * 上一版只做了「硬件能力」门控（有没有 NPU / N 卡 / A 卡），却没管
       * 「运行时到底装没装」。于是本机明明没装 flm 和 amd-hybrid，
       * 切换列表里照样列着这两项——点进去才在弹窗里看到一句
       * 「该框架的运行时尚未就绪」，属于「先让你选，再告诉你选不了」。
       *
       * 数据来源：`inference.options[].installed`（后端 `isFile(exe)` 的结果，
       * 与 `available` 等价）。**只认 installed === false 为「未装」**：
       *   - `true`  → 装了，显示；
       *   - `undefined`/缺失（状态还没回来、老版本后端）→ 保守显示，不误藏；
       *   - `false` → 确定没装，隐藏。
       *
       * 例外：**当前已保存的框架即使没装也要显示**。
       * 否则用户会遇到「当前框架从列表里凭空消失，而且没法切走」——
       * 配置里存着 flm 但机器上没装时，他需要能看到并主动切到别的框架。
       * 这条例外也保证了 `checked` 状态不会指向一个不存在的行。
       */
      const frameInstalled = (id) => {
        const o = optionOf(inference, id)
        // 未探测出结果（状态未到/旧后端）→ 不判死，照常显示
        if (!o || o.installed === undefined) return true
        return o.installed !== false
      }
      const isCurrentFrame = (id) => String(c.backendPref || '') === String(id)
      /**
       * 某个框架当前是否该渲染（硬件适用 + 已安装，当前框架例外保留）。
       *
       * 注意：这个判据**只用于「选择/切换」类界面**（切换框架列表、引擎与硬件、
       * 设备绑定、启动参数等）——因为那里列出来就是为了切换，没装的不该出现。
       *
       * **不能**用在「安装/配置」类界面（推理运行时卡片、运行时路径、模型库分组）：
       * 那些地方正是给用户**去安装**的入口，用未安装当隐藏条件就会
       * 「因为没装所以不显示安装按钮」——永远装不上。
       * 那几处请继续用 `frameApplicable()`（只按硬件门控）。
       */
      const frameVisible = (id) => {
        if (!frameApplicable(id)) return false
        if (isCurrentFrame(id)) return true // 当前框架永远留在列表里，保证能切走
        return frameInstalled(id)
      }
      /** 当前实际会渲染出来的框架（供标题计数、以及判断"还有没有别的可选项"） */
      const visibleModes = MODES.filter((m) => frameVisible(m.id))
      /**
       * 1.9.15：当前被隐藏的框架清单 + 一句能说清原因的提示。
       * 用户要求「和之前 NPU 逻辑一样」——所以藏的时候必须**明确告诉用户藏了什么、为什么**，
       * 并留一个"仍然显示"的出口，绝不静默消失。
       *
       * 1.9.48：隐藏原因现在有两种，必须分别说清楚：
       *   ① 硬件不适用（没 NPU / 没 N 卡 / 没 A 卡）→ 可以点「仍然显示」强行看；
       *   ② 运行时没装（`installed === false`）→ 装了才该出现，这是用户明确要求的，
       *      不需要「仍然显示」出口（装完自然就出现）。
       * 混在一起报会让人以为「装了也看不见」，所以拆成两句。
       */
      const hiddenByHardware = MODES.filter((m) => !frameApplicable(m.id)).map((m) => m.id)
      const hiddenByInstall = MODES
        .filter((m) => frameApplicable(m.id) && !isCurrentFrame(m.id) && !frameInstalled(m.id))
        .map((m) => m.id)
      const hiddenFrames = hiddenByHardware.concat(hiddenByInstall)
      /** 用户点过「仍然显示这些框架」——一个内存态开关，对所有不适用框架统一生效 */
      const revealAllFrames = npuRevealed
      /** 短名/别名统一取名（两条提示共用） */
      const frameLabelOf = (id) => {
        if (id === 'flm') return 'NPU · FastFlowLM'
        if (id === 'amd-hybrid') return 'AMD 混合（OGA）'
        const m = modeOf(id) || {}
        return m.short || m.label || id
      }
      const hiddenFrameHint = (() => {
        if (!hiddenFrames.length) return ''
        const parts = []
        if (hiddenByHardware.length) {
          const why = []
          if (hiddenByHardware.some((id) => NPU_FRAMEWORKS.indexOf(id) >= 0)) why.push('未检测到 NPU')
          if (hiddenByHardware.indexOf('llamacpp-cuda') >= 0) why.push('未检测到 NVIDIA 显卡')
          if (hiddenByHardware.indexOf('llamacpp-rocm') >= 0) why.push('未检测到 AMD 显卡')
          // 文案要同时照顾两种读者：想一眼看懂的（短名）和想确认具体框架的（全名）。
          const labels = hiddenByHardware.map(frameLabelOf).join('、')
          parts.push(why.join('、') + '：已隐藏 ' + labels + '。')
        }
        if (hiddenByInstall.length) {
          // 未安装的：说明「装好后会自动出现」，否则用户会困惑「我装的东西去哪了」
          const labels = hiddenByInstall.map(frameLabelOf).join('、')
          parts.push('尚未安装 ' + labels + '（装好后会自动出现在这里）。')
        }
        return parts.join(' ')
      })()
      // 已保存的配置原本选的是 NPU 框架、但这台机器没 NPU：草稿被收敛了，要如实告诉用户
      // 「只是没显示/没选它」，而不是让他以为配置被面板改掉了（配置一个字都没动）。
      const savedNpuPref = npuHidden && NPU_FRAMEWORKS.indexOf(String(c.backendPref || '')) >= 0 ? String(c.backendPref) : ''
      const selected = modeOf(draft.selected)
      const option = optionOf(inference, draft.selected)
      const model = draft.picks[draft.selected] || ''
      const choices = choicesFor(s, draft.selected)
      /**
       * 1.9.12：判断「已保存的模型」是否还能在扫描结果里找到。
       *
       * 用户截图：下拉框里出现两个 `Hy-MT2-1.8B-Q8_0`，一个标「尚未扫描到，保留原选择」、
       * 一个是正常项。可 mods 目录下**只有一个 gguf 文件**。
       *
       * 原来只比完整路径字符串（modelKey），但这两种情况其实指同一个模型：
       *   - 配置里存的是旧路径（文件在 `mods/` 或 `mods/llamacpp/` 之间搬过）；
       *   - 盘符/大小写/分隔符差异、或后端返回的是 realpath 解引用后的路径。
       * 于是被判成 missing → 额外合成一个选项 → 下拉框里同一个模型出现两次。
       *
       * 现在按「**文件名**」兜底判等：同一个 .gguf 文件名就是同一个模型
       * （mods 目录里不会有两个同名但内容不同的 gguf，后端 listModels 也已按 realpath 去重）。
       * 注意：只有当 choices 里存在同文件名项时才认为「找到了」，不会把不同的模型误并。
       */
      const modelLeafLower = (key) => modelLeaf(key).toLowerCase()
      const findChoiceByModel = (key) => {
        if (!key) return null
        const exact = choices.find((m) => modelKey(m) === key)
        if (exact) return exact
        // 路径不同但文件名相同 → 就是同一个模型
        const leaf = modelLeafLower(key)
        if (!leaf) return null
        return choices.find((m) => modelLeafLower(modelKey(m)) === leaf) || null
      }
      const matchedChoice = findChoiceByModel(model)
      // 「有没有扫描到」按文件名兜底判，避免同一个模型被重复列一遍
      const missingChoice = !!model && !matchedChoice
      const busy = !!pending
      const slotBusy = rt.switching || !!inference.switching || slots.some((x) => x && (x.starting || (Number(x.busy) || 0) > 0))
      const disabled = busy || conflict || slotBusy || !state
      const apiBase = apiBaseOf(s)
      // 1.9.9：引擎与硬件那几张卡也要跟着 NPU 门控走。
      // 用户要求：「AMD 混合和 NPU 模块一样处理，没有找到 NPU 就隐藏或者置灰」。
      // 之前这里无条件列出全部 MODES，于是「推理模式」里已经隐藏了 amd-hybrid，
      // 「引擎与硬件」却还摆着一行「AMD 混合 · ONNX Runtime GenAI 未安装」——自相矛盾。
      const engineRows = MODES.filter((m) => frameVisible(m.id)).map((m) => ({ mode: m, info: optionOf(inference, m.id) }))
      const startBlockReason = (() => {
        if (!state) return '正在读取状态（首次几秒，之后即时）'
        if (busy && pending === '启动推理') return ''
        if (conflict) return '存在配置冲突，请先刷新再操作'
        if (rt.switching || inference.switching) return '正在切换框架，请等它完成'
        if (slots.some((x) => x && x.starting)) return '已有槽位正在加载，请勿重复启动'
        if (slots.some((x) => x && (Number(x.busy) || 0) > 0)) return '已有槽位正在处理请求，请等这次请求结束或先停止推理'
        if (!selected) return '请先选择推理框架'
        if (selected.id === 'amd-hybrid') return oga.ready === true ? '' : 'OGA 环境尚未就绪：点上方提示卡里的「一键部署 OGA 环境」，或去「设置 → AMD OGA」手工填 Python 与模型包'
        if (!option.available) return '该框架的运行时不可用：' + (option.reason || '未检测到运行库')
        if (!model && !(c.pinned || {})[selected.id]) return '请先为该框架选择模型'
        return ''
      })()
      const stopBlockReason = (() => {
        if (!state) return '正在读取状态（首次几秒，之后即时）'
        if (conflict) return '存在配置冲突，请先刷新再操作'
        if (busy && pending === '停止推理') return ''
        /**
         * 1.9.104：**引擎在跑也要算「有东西可停」**。
         *
         * 懒加载下「router 活着但一个模型都没加载」是常态：此时所有槽位 running=false，
         * 原来的判据会得出「没有可停止的推理进程」——可进程明明在，用户点停止却被告知没东西停。
         */
        const engineUp = rt.routers.length > 0 || slots.some((x) => x && (x.via === 'router' && x.running))
        const anyRunning = slots.some((x) => x && (x.ready || x.running || x.starting)) || engineUp
        if (slots.some((x) => x && (Number(x.busy) || 0) > 0)) return '有请求正在处理：等它结束再停止；确需立即强停请用「运行详情 → 强制回收槽位」'
        if (!anyRunning && !rt.runtimeEnabled) return '当前没有可停止的推理引擎，且「按需启动」已关闭'
        return ''
      })()
      const pendingText = pending
        ? (() => {
          if (!slow) return pending + '中…'
          // 1.9.0：以前不管在做什么都提示「模型首次加载 60–90 秒」，装运行时也这么说，
          // 可安装现在是下几百 MB 的包（CUDA 还要连 cudart 一起下），完全是另一回事。
          if (pending === '安装运行时') return '正在下载并安装运行时（官方最新版，体积较大，请勿重复点击）…'
          if (pending === '检查更新') return '正在联网检查上游 Release…'
          if (pending === '安装运行时更新') return '正在提交安装任务…'
          // 1.9.88：下载大模型时别再套用「等待后端/模型加载」的文案（用户截图就是被这句误导成卡死）
          if (pending === '下载模型') return '正在下载模型文件；进度和「第几片」显示在「下载 GGUF 模型」卡片里，刷新或重开面板也会保留…'
          // 修复：更新 Strata 可能持续数分钟（下载/校验/测试启动）。旧命名落到下面的通用
          // 『模型首次加载 60–90 秒』，看起来像当前框架/模型的问题，实际与推理框架无关。
          if (pending === '更新 Strata') return '正在启动 Strata 更新任务；启动后阶段和百分比会显示在「推理运行时」的 Strata 行（与当前推理框架无关）…'
          return '模型首次加载通常需要 60–90 秒，正在等待模型就绪，请勿重复点击…'
        })()
        : ''

      /* ------------------------------------------------------ 页签渲染 -- */
      function tabKey(e, index) {
        let next = -1
        if (e.key === 'ArrowRight') next = (index + 1) % TABS.length
        else if (e.key === 'ArrowLeft') next = (index + TABS.length - 1) % TABS.length
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = TABS.length - 1
        if (next < 0) return
        e.preventDefault()
        setTab(TABS[next].id)
        const button = document.getElementById('dnp-tab-' + TABS[next].id)
        if (button) button.focus()
      }
      function goto(tabId) { if (tabId) setTab(tabId) }

      function renderAddressRow(testid) {
        if (!apiBase) return h('div', { className: 'dnp-addr' },
          h('span', { className: 'nui-caption' }, '接入地址尚未生成（代理端口未就绪）'),
          h(Btn, { label: '刷新', kind: 'ghost', small: true, icon: 'refresh', disabled: busy, onClick: () => refresh(true) }))
        return h('div', { className: 'dnp-addr' },
          h('span', { className: 'nui-label' }, 'OpenAI 兼容 Base URL'),
          h('code', { className: 'nui-mono', 'data-testid': testid || 'dnp-api-url' }, apiBase),
          h(Btn, {
            label: '复制', kind: 'secondary', small: true, icon: 'copy', 'data-testid': 'dnp-copy-api',
            'aria-label': '复制接入地址 ' + apiBase,
            onClick: () => copyAddress(apiBase),
          }),
          copiedAt ? h('span', { className: 'nui-caption' }, '已复制') : null)
      }

      function setupTone(status) {
        if (status === 'done') return 'ok'
        if (status === 'failed' || status === 'cancelled') return 'err'
        if (status === 'running') return 'warn'
        return 'neutral'
      }
      function stepTone(state) {
        if (state === 'ok') return 'ok'
        if (state === 'failed') return 'err'
        if (state === 'warn' || state === 'running' || state === 'manual') return 'warn'
        return 'neutral'
      }
      function stepTag(state) {
        return { pending: '等待', running: '进行中', ok: '完成', warn: '需注意', failed: '失败', skipped: '跳过', manual: '需人工' }[state] || String(state || '')
      }
      function setupStatusText(status) {
        return { running: '部署中', done: '部署完成', failed: '部署失败', cancelled: '已取消' }[status] || '未开始'
      }
      /** 一键部署进度面板：步骤列表 + 人工步骤 + 折叠日志。idle 时不渲染。 */
      function renderOgaSetup() {
        if (!setup || setup.status === 'idle') return null
        const currentStep = setupSteps.find((x) => x && x.id === setup.current)
        return h('div', { className: 'dnp-sect-gap', 'data-testid': 'dnp-oga-setup' },
          h('div', { className: 'dnp-actions' },
            h(Tag, { tone: setupTone(setup.status) }, setupStatusText(setup.status)),
            h('span', { className: 'nui-caption', 'data-testid': 'dnp-oga-setup-progress' },
              setupDone + '/' + setupSteps.length + ' 步完成' + (setupRunning && currentStep ? ' · 正在：' + currentStep.title : '')),
            setupRunning
              ? h(Btn, {
                label: '取消部署', kind: 'ghost', small: true, 'data-testid': 'dnp-oga-deploy-cancel', disabled: busy,
                onClick: () => post('oga/setup/cancel', {}, '取消 OGA 部署', (d) => { if (d) absorb({ ogaSetup: d }, true) }),
              })
              : null),
          setup.error ? h('p', { className: 'dnp-reason', 'data-testid': 'dnp-oga-setup-error' }, '失败原因：' + setup.error) : null,
          setupSteps.length
            ? h('ul', { className: 'dnp-steps', 'data-testid': 'dnp-oga-setup-steps' },
              setupSteps.map((step) => h('li', { key: step.id, 'data-state': step.state, 'data-testid': 'dnp-oga-step-' + step.id, title: step.detail || '' },
                h(Dot, { tone: stepTone(step.state), live: step.state === 'running' }),
                h('span', { className: 'dnp-step-title' }, step.title),
                h('span', { className: 'dnp-step-detail' }, step.detail || stepTag(step.state)))))
            : null,
          (setup.nextActions && setup.nextActions.length)
            ? h(Note, {
              tone: 'warn', title: '还差人工步骤（脚本不会假装装完）', testid: 'dnp-oga-next-actions',
              children: h('ul', { className: 'dnp-steps' }, setup.nextActions.map((a) => h('li', { key: a.id },
                h(Dot, { tone: 'warn' }),
                h('span', { className: 'dnp-step-title' }, a.title),
                h('span', { className: 'dnp-step-detail' },
                  a.detail || '',
                  a.url ? h('a', { href: a.url, target: '_blank', rel: 'noreferrer noopener' }, ' 打开官方下载页') : null)))),
            })
            : null,
          (setup.tail && setup.tail.length)
            ? h('details', { className: 'dnp-fold', open: setup.status === 'failed' },
              h('summary', null, '部署日志（最近 ' + setup.tail.length + ' 行）'),
              h('pre', { className: 'dnp-pre', 'data-testid': 'dnp-oga-setup-log' }, setup.tail.join('\n')))
            : null)
      }

      /**
       * 1.9.45：框架切换确认弹窗。`pendingSwitch` 为空时不渲染。
       *
       * 为什么用 `role="dialog"` + `aria-modal`：这是真的模态，键盘用户需要知道
       * 焦点被限制在这里；Esc 取消、Enter 确认是弹窗的基本预期（见下）。
       *
       * 文案必须回答用户此刻最关心的三件事，缺一件就会被追问：
       *   1. 从哪个切到哪个（含框架全名，不只用短名）；
       *   2. 会不会立刻影响正在跑的推理（不会，只写配置）；
       *   3. 切完还要不要再点一次才真的跑起来（要，点「启动推理」）。
       */
      /**
       * 1.9.120：运行时版本列表（llama.cpp 三后端 / Strata 三后端）。
       * 弹窗与运行时卡片共用，避免两处「已安装/版本」判定漂移。
       */
      function runtimeVariantList(family) {
        const sInfo = backends.strata || {}
        const installedStrata = Array.isArray(sInfo.variants) ? sInfo.variants : []
        const ids = family === 'llamacpp' ? LLAMA_VARIANTS : STRATA_VARIANTS
        return ids.filter((id) => frameApplicable(id)).map((id) => {
          const m = modeOf(id) || { label: id, short: id, desc: '' }
          if (family === 'llamacpp') {
            const info = optionOf(inference, id)
            const be = (backends.list || []).find((b) => b && b.id === id) || {}
            return {
              id,
              label: m.label || id,
              short: m.short || id,
              desc: m.desc || '',
              installed: !!info.installed,
              version: String(be.version || info.version || ''),
              active: String(c.backendPref || '') === id,
            }
          }
          const v = installedStrata.find((x) => x && x.id === id) || {}
          return {
            id,
            label: 'Strata ' + (STRATA_VARIANT_LABELS[id] || id),
            short: STRATA_VARIANT_LABELS[id] || id,
            desc: m.desc || '',
            installed: v.installed === true || (sInfo.available === true && String(c.backendPref || '') === id),
            version: '',
            active: v.active === true || String(c.backendPref || '') === id,
          }
        })
      }

      function openInstallPicker(family) {
        const opts = runtimeVariantList(family)
        const first = opts.find((o) => !o.installed) || opts[0]
        setInstallPicker({ family, selected: first ? first.id : '' })
      }

      function confirmInstallPicker() {
        if (!installPicker) return
        const family = installPicker.family
        const id = String(installPicker.selected || '')
        const opt = runtimeVariantList(family).find((o) => o.id === id)
        if (!opt) return
        setInstallPicker(null)
        if (family === 'llamacpp') {
          post('runtime/download', { id }, '安装运行时', (data) => {
            if (data) absorb({ runtimeInstall: stripOk(data) }, true)
          }, { pollDuring: true })
          return
        }
        const terminalReady = (backends.strata || {}).available === true
        if (!terminalReady) {
          post('strata/install', { confirm: true, variant: id, activate: true }, '安装 Strata', null, { pollDuring: true })
        } else {
          post('strata/install-variant', { confirm: true, variant: id }, '安装 Strata 版本', null, { pollDuring: true })
        }
      }

      function renderInstallPicker() {
        if (!installPicker) return null
        const family = installPicker.family
        const options = runtimeVariantList(family)
        const selected = options.find((o) => o.id === installPicker.selected) || null
        const title = family === 'llamacpp' ? '选择 llama.cpp 版本' : '选择 Strata 版本'
        const terminalReady = (backends.strata || {}).available === true
        const sub = family === 'llamacpp'
          ? '首次安装选择一个后端；装好后可点「安装其他版本」补齐其他后端。'
          : (terminalReady
            ? 'Strata 已安装：这里会安装/更新所选后端的引擎组件，不会自动切换当前框架。'
            : '首次安装会选择版本并设为当前框架；确认后下载并执行官方 install.ps1。')
        return h('div', {
          className: 'dnp-modal-mask', role: 'presentation',
          'data-testid': 'dnp-install-picker-mask',
          onClick: (e) => { if (e.target === e.currentTarget && !busy) setInstallPicker(null) },
        },
        h('div', {
          className: 'dnp-modal', role: 'dialog', 'aria-modal': 'true',
          'aria-labelledby': 'dnp-install-picker-title',
          'data-testid': 'dnp-install-picker',
        },
        h('div', { className: 'dnp-modal-head' },
          h('div', { className: 'dnp-modal-title', id: 'dnp-install-picker-title' }, title),
          h('div', { className: 'dnp-modal-sub' }, sub)),
        h('div', { className: 'dnp-modal-body' },
          options.length
            ? h('div', { className: 'dnp-modal-facts', role: 'radiogroup', 'aria-label': title },
              options.map((o) => {
                const checked = !!selected && selected.id === o.id
                const stateText = o.installed
                  ? (o.version ? '（已安装 ' + o.version + '）' : '（已安装）')
                  : '（未安装）'
                return h('label', {
                  key: o.id, className: 'dnp-modal-fact',
                  'data-testid': 'dnp-install-option-' + o.id,
                },
                h('input', {
                  type: 'radio', name: 'dnp-install-version', checked, disabled: busy || conflict,
                  onChange: () => setInstallPicker({ family, selected: o.id }),
                }),
                h('span', { 'data-testid': 'dnp-install-option-text-' + o.id },
                  o.label + stateText + (o.active ? ' · 当前使用' : '')
                  + (o.desc ? ' — ' + o.desc : '')))
              }))
            : h('div', { className: 'dnp-modal-warn' }, '没有适用于当前硬件的可选版本'),
          family === 'strata'
            ? h('div', { className: 'dnp-modal-facts' },
              h('div', { className: 'dnp-modal-fact' },
                terminalReady
                  ? '「安装所选版本」会执行 strata update --backend <cuda|hip|sycl> 准备该后端引擎；当前框架不变。'
                  : '「安装所选版本」会下载并执行官方 install.ps1，装到数据根 runtimes/Strata，并把所选后端设为当前框架。'))
            : null),
        h('div', { className: 'dnp-modal-actions' },
          h(Btn, {
            label: '取消', kind: 'secondary', 'data-testid': 'dnp-install-cancel',
            disabled: busy, onClick: () => setInstallPicker(null),
          }),
          h(Btn, {
            label: pending === '安装运行时' || pending === '安装 Strata' || pending === '安装 Strata 版本' ? '安装中…' : '安装所选版本',
            kind: 'primary', 'data-testid': 'dnp-install-confirm',
            disabled: busy || conflict || !selected,
            onClick: () => confirmInstallPicker(),
          }))))
      }

      /**
       * 1.9.121：模型搜索/下载选择弹窗。
       * 输完关键词按回车后打开：先列仓库，再列量化/文件；全部在弹窗内选，
       * 不再把模型页签的卡片向下撑开。下载进度仍留在卡片里，关闭弹窗即可看到。
       */
      function renderHubPicker() {
        if (!hub.open) return null
        const q = String(hub.q || '').trim()
        const items = Array.isArray(hub.items) ? hub.items : []
        const files = Array.isArray(hub.files) ? hub.files : []
        const viewingFiles = !!hub.repo
        const title = viewingFiles ? '选择量化文件' : '选择模型仓库'
        const sub = viewingFiles
          ? '仓库：' + hub.repo
          : '关键词：' + (q || '—') + '；选一个仓库查看可下载文件'
        return h('div', {
          className: 'dnp-modal-mask', 'data-testid': 'dnp-hub-picker-mask',
          onClick: (e) => { if (e.target === e.currentTarget && !busy) hubClose() },
        },
        h('div', {
          className: 'dnp-modal', role: 'dialog', 'aria-modal': 'true',
          'aria-labelledby': 'dnp-hub-picker-title',
          'data-testid': 'dnp-hub-picker',
        },
        h('div', { className: 'dnp-modal-head' },
          h('div', { className: 'dnp-modal-title', id: 'dnp-hub-picker-title' }, title),
          h('div', { className: 'dnp-modal-sub' }, sub)),
        h('div', { className: 'dnp-modal-body' },
          hub.error ? h('div', { className: 'dnp-modal-warn', 'data-testid': 'dnp-hub-error' }, hub.error) : null,
          viewingFiles
            ? h(React.Fragment, null,
              h('div', { className: 'nui-row', 'data-testid': 'dnp-hub-repo' },
                h('div', { className: 'nui-row-main' },
                  h('div', { className: 'nui-row-title' }, hub.repo)),
                h('div', { className: 'nui-row-ctl' },
                  h(Btn, {
                    label: '返回搜索结果', kind: 'ghost', small: true,
                    disabled: hub.loading === 'files', onClick: hubBack,
                  }))),
              hub.loading === 'files'
                ? h('div', { className: 'nui-empty', 'data-testid': 'dnp-hub-files-loading' }, '正在读取文件列表…')
                : (files.length
                  ? h('div', { className: 'nui-rows' }, files.map((f) => h('div', {
                    key: f.path, className: 'nui-row', 'data-testid': 'dnp-hub-file-' + f.path,
                  },
                  h('div', { className: 'nui-row-main' },
                    h('div', { className: 'nui-row-title' }, f.label || f.path),
                    h('div', { className: 'nui-row-desc' }, [
                      f.format && f.format !== 'GGUF' ? f.format : '',
                      f.mtp ? '投机解码草稿（配合主模型，不能单独当模型）' : (f.mmproj ? '视觉投影（可选）' : (f.quant || '')),
                      hubSizeText(f.size),
                      f.shards > 1 ? (f.shards + ' 个分片，一次下全') : '',
                      f.format === 'ONNX' ? '多文件包' : '',
                      f.downloaded ? '已下载' : '',
                    ].filter(Boolean).join(' · '))),
                  h('div', { className: 'nui-row-ctl' },
                    h(Btn, {
                      label: f.downloaded ? '已下载' : '下载', kind: 'secondary', small: true,
                      'data-testid': 'dnp-hub-dl-' + f.path,
                      disabled: !!disabled || f.downloaded || pending === '下载模型',
                      onClick: () => { hubDownload(f); hubClose() },
                    })))))
                  : (hub.loading ? null : h('div', { className: 'nui-empty' }, '这个仓库里没有可下载的 GGUF / ONNX 文件'))))
            : (hub.loading === 'search'
              ? h('div', { className: 'nui-empty', 'data-testid': 'dnp-hub-searching' }, '正在搜索…')
              : (items.length
                ? h('div', { className: 'nui-rows' }, items.map((it) => h('div', {
                  key: it.id, className: 'nui-row', 'data-testid': 'dnp-hub-item-' + it.id,
                },
                h('div', { className: 'nui-row-main' },
                  h('div', { className: 'nui-row-title' }, it.id),
                  h('div', { className: 'nui-row-desc' }, '下载 ' + hubCountText(it.downloads) + ' · ★ ' + hubCountText(it.likes)
                    + ((it.tags || []).includes('gguf') ? ' · GGUF' : ''))),
                h('div', { className: 'nui-row-ctl' },
                  h(Btn, {
                    label: '选量化', kind: 'ghost', small: true,
                    disabled: !!conflict || !state, onClick: () => hubPick(it.id),
                  })))))
                : (hub.loading ? null : h('div', { className: 'nui-empty' }, q.length >= 2 ? '没有搜到结果，换个关键字试试' : '请输入至少 2 个字符的关键词'))))
        ),
        h('div', { className: 'dnp-modal-actions' },
          h(Btn, {
            label: '关闭', kind: 'secondary', 'data-testid': 'dnp-hub-close',
            disabled: busy, onClick: hubClose,
          }))))
      }

      function renderSwitchConfirm() {
        if (!pendingSwitch) return null
        const to = modeOf(pendingSwitch.id)
        if (!to) return null
        const from = modeOf(pendingSwitch.from)
        const toInfo = optionOf(inference, pendingSwitch.id)
        const fromLabel = from ? from.label : '（尚未选择）'
        // 目标框架没装运行时：如实劝一句，但**不阻止**切换（用户可能马上就去装）
        const unavailable = toInfo && toInfo.available !== true && pendingSwitch.id !== 'amd-hybrid'
        const keyDown = (e) => {
          if (e.key === 'Escape') { e.preventDefault(); cancelSwitch() }
          else if (e.key === 'Enter') {
            /**
             * 审计 R2-14：Enter 不能绕过确认按钮的 disabled（含请求在途/slotBusy）。
             * 焦点在按钮上时也不截走 Enter——否则在「取消」上按 Enter 反而确认切换。
             */
            const tag = String((e.target && e.target.tagName) || '').toUpperCase()
            if (tag === 'BUTTON' || tag === 'A') return
            e.preventDefault()
            if (!disabled) confirmSwitch()
          }
        }
        /**
         * 1.9.47：结构改成 DSH 原生对话框的三段式——
         *   头部（标题 + 副标）→ 主体（「从 → 到」两行 + 图标化说明）→ 底栏（按钮）。
         *
         * 关键取舍：
         *   - 原来正文写「当前是 X，要换成 Y 吗？」把两件事压成一句，读起来要回读。
         *     现在拆成两行结构化对照（左标签「从」/「到」、右侧等宽模型名），
         *     一眼看清「哪个框架 → 哪个框架」，不需要解析句子。
         *   - 说明行原来用「·」手打项目符号，标点和文字混在同一行。
         *     现在每行前置一个 13px 图标（info 圆点），文字块独立换行。
         *   - 取消键从 ghost（无描边裸文字）改为 secondary（有发丝描边），
         *     与右侧实心主按钮重量对等，不再一头重一头轻。
         */
        const fact = (text, testid) => h('div', { className: 'dnp-modal-fact' },
          h(Icon, { name: 'info', size: 13 }),
          h('span', testid ? { 'data-testid': testid } : null, text))

        return h('div', {
          className: 'dnp-modal-mask', role: 'presentation',
          'data-testid': 'dnp-switch-confirm-mask',
          onClick: (e) => { if (e.target === e.currentTarget) cancelSwitch() },
          onKeyDown: keyDown,
        },
        h('div', {
          className: 'dnp-modal', role: 'dialog', 'aria-modal': 'true',
          'aria-labelledby': 'dnp-switch-confirm-title',
          'aria-describedby': 'dnp-switch-confirm-desc',
          'data-testid': 'dnp-switch-confirm',
        },
        // ── 头部
        h('div', { className: 'dnp-modal-head' },
          h('div', { className: 'dnp-modal-title', id: 'dnp-switch-confirm-title' },
            '切换推理框架'),
          h('div', { className: 'dnp-modal-sub', id: 'dnp-switch-confirm-desc' },
            '只是换框架，不会立刻加载模型')),
        // ── 主体
        h('div', { className: 'dnp-modal-body' },
          h('div', { className: 'dnp-modal-route' },
            h('div', { className: 'dnp-modal-line' },
              h('span', { className: 'dnp-modal-line-label' }, '从'),
              h('span', { className: 'dnp-modal-line-name', title: fromLabel }, fromLabel)),
            h('div', { className: 'dnp-modal-arrow', 'aria-hidden': 'true' },
              h(Icon, { name: 'arrowDown', size: 11 })),
            h('div', { className: 'dnp-modal-line is-to' },
              h('span', { className: 'dnp-modal-line-label' }, '到'),
              h('span', { className: 'dnp-modal-line-name', title: to.label }, to.label))),
          h('div', { className: 'dnp-modal-facts' },
            // 第六轮 R6-UI-04：switchBackend 会先 killAll 已加载引擎，只拦截有在途请求的切换
            fact('切换会先停止当前已加载的推理引擎（不会打断进行中的请求），切换只改配置、不加载模型'),
            fact('切换后需点「启动推理」才会用新框架运行')),
          unavailable
            ? h('div', { className: 'dnp-modal-warn' },
              h(Icon, { name: 'alert', size: 13 }),
              h('span', { 'data-testid': 'dnp-switch-confirm-warn' },
                '该框架的运行时尚未就绪'
                + (toInfo.reason ? '（' + toInfo.reason + '）' : '')
                + '，切换后启动会失败'))
            : null),
        // ── 底栏
        h('div', { className: 'dnp-modal-actions' },
          h(Btn, {
            label: '取消', kind: 'secondary', 'data-testid': 'dnp-switch-cancel',
            disabled: busy,
            onClick: () => cancelSwitch(),
          }),
          h(Btn, {
            label: '确认切换', kind: 'primary', 'data-testid': 'dnp-switch-confirm-btn',
            // 门禁与原来的「保存并切换」完全一致：复用 `disabled`（含 busy / conflict /
            // slotBusy / 未读到时序），不再自己拼一套，避免两处判定漂移。
            disabled: !!disabled,
            onClick: () => confirmSwitch(),
          }))))
      }

      /**
       * 1.9.49：模型级启动参数编辑弹窗（用户要求）。
       *
       * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」。
       *
       * 为什么要**按模型**而不是继续用全局「启动参数文件」：
       *   全局那份按框架（flm / llamacpp）配，所有模型共享一套参数。
       *   实际需要的粒度是按模型——embedding 模型想单独开 `--ubatch-size`、
       *   视觉模型想单独压 `-ngl`、某个模型想单独关 flash-attn。
       *
       * 底层一直支持（槽位 `extraArgs` 会被 router 的 `buildPresetIni()`
       * 和单进程的 `supervisor._spawn()` 各自消费），只是面板从没给入口。
       *
       * 交互与切换框架弹窗保持一致：同样三段式骨架、同样的 DSH 原生外观，
       * 让两种弹窗在面板里看起来是一套东西。
       */
      /**
       * 1.9.54：把参数声明里的 `slider: 'model.contextLength'` 之类解析成**具体数字范围**。
       *
       * 数据来源（都是后端算好的真实值，不是猜的）：
       *   model.contextLength ← GGUF 头里的 `<arch>.context_length`
       *   model.blockCount    ← GGUF 头里的 `<arch>.block_count`
       *   cpu.physical        ← state.backends.hardware.cpu.physical
       *
       * 解析不到就返回 null —— 调用方据此**退回手填输入框**。
       * 绝不编一个凑合的范围：给错标尺比不给更糟（用户会以为 262144 是安全上界，
       * 从而把显存撑爆）。
       *
       * @param {object} item  参数声明（含 slider 字段）
       * @param {object} ctx   { limits, cpu }
       * @returns {{min:number,max:number,step:number}|null}
       */
      /**
     * 1.9.79：槽位**当前生效**的参数值（用于「启动参数」弹窗里滑块的初始位置）。
     *
     * 事故现场：chat 槽位的 args 是 `-c 16384 -ngl all`，但弹窗打开时 ctx-size 滑块
     * 停在 fallback 8192 —— 用户以为当前上下文就是 8K，实际是 16K。反过来也一样：
     * 他照着滑块显示的 8192 去判断显存占用，结论全错。
     *
     * 这里从槽位模板 args 里解析出「没显式设置时真正生效的值」；解析不到才让滑块
     * 用 fallback。**只用于显示**：用户不动滑块，保存时不会把生效值写进 preset。
     */
    function currentParamsOf(slot) {
      const out = {}
      const args = Array.isArray(slot && slot.args) ? slot.args.map(String) : []
      const take = (flags) => {
        for (let i = 0; i < args.length; i += 1) {
          const a = args[i]
          for (const f of flags) {
            if (a === f && i + 1 < args.length) return args[i + 1]
            if (a.startsWith(f + '=')) return a.slice(f.length + 1)
          }
        }
        return ''
      }
      const ctx = take(['-c', '--ctx-size', '--ctx-len'])
      if (ctx) out['ctx-size'] = ctx
      else if (slot && Number(slot.contextWindow) > 0) out['ctx-size'] = String(slot.contextWindow)
      const ngl = take(['-ngl', '--n-gpu-layers'])
      if (ngl) out['n-gpu-layers'] = ngl
      const threads = take(['-t', '--threads'])
      if (threads) out.threads = threads
      return out
    }

    function sliderRangeOf(item, ctx) {
        if (!item || !item.slider) return null
        const c = ctx || {}
        const limits = c.limits || {}
        const cpu = c.cpu || {}
        let max = 0
        let min = 0
        if (item.slider === 'model.contextLength') {
          max = Number(limits.contextLength) || 0
          // 上下文最少给 512：再小模型基本没法对话
          min = 512
        } else if (item.slider === 'model.blockCount') {
          max = Number(limits.blockCount) || 0
          min = 0
        } else if (item.slider === 'cpu.physical') {
          max = Number(cpu.physical) || Number(cpu.logical) || 0
          min = 1
        }
        if (!(max > 0) || max < min) return null
        return { min, max, step: Number(item.step) || 1 }
      }

      /**
       * 1.9.52：模型启动参数 —— **图形化表单**（常用） + **折叠的高级模式**。
       *
       * 用户原话：
       *   「不是所有人都能记得 llama.cpp 的指令写法，还是得有个简单直观的界面，
       *     指令框作为高级模式呈现，想要易用就得类似于 LM Studio 那样图形化操作」
       *   「只保留常用参数设置吧，不太常用的一起和直填指令框丢进高级模式里去」
       *
       * 结构：
       *   常用（默认）  性能 / 显存与缓存 / 采样  三组，共 15 项
       *   高级（折叠）  进阶性能 / 进阶采样 + 直填命令行框
       *
       * 三个原则：
       *   ① **留空 = 不设置**（不是设成空字符串）——空值提交时被剔除，
       *      这样「没填」和「填了空」语义一致，不会给 llama.cpp 传空参数。
       *   ② 每项都有一句人话解释，参数名只是附属信息。
       *   ③ 命令行框在高级里，但**不是唯一入口**——基础表单填完直接用。
       *
       * 写法上刻意用「先拼片段、后组合」，而不是一个巨大的嵌套 h(...)：
       * 上一版因为嵌套太深导致括号不平衡，改一次错一次。
       */
      function renderArgsDialog() {
        if (!argsEdit) return null
        const close = () => setArgsEdit(null)
        const setParam = (key, val) => setArgsEdit((x) => (x ? { ...x, preset: { ...x.preset, [key]: val } } : x))
        const save = () => {
          const target = argsEdit
          /**
           * 审计 R2-15/16：写门禁不通过时（busy/conflict/slotBusy/未读状态）不关弹窗、不发请求，
           * 避免输入被静默丢弃；成功后才关窗（下面 post 的 onSuccess）。
           */
          if (disabled) return
          /**
           * 1.9.73 修 P0-2（纵深防御第二层）：**没改动就不要把空值提交上去**。
           *
           * 后端修了 publicSlot 之后面板已经能读到真实参数，这一层是保险：
           * 即便以后又出现「读不到」的字段（投影漏了 / 老后端），
           * 「打开看一眼就点保存」也不该把用户已存的参数清掉。
           *
           * 语义：只有**用户真的改过**（preset 有变化 / 命令行有变化）才提交；
           * 没改动时直接关闭弹窗（按钮本来就是「保存」，这里返回 undefined
           * 等于 no-op，不会发请求）。真要清空，走「清空后保存」——那时
           * savedPreset/saved 非空而新值为空，属于真实改动，会正常提交。
           */
          const prevPreset = target.savedPreset || {}
          /**
           * 1.9.79 修（P0）：这里原来是 `String(target.saved || []).join(' ')`。
           * `String(array)` 已经是「逗号连接后的字符串」，它没有 .join —— 于是
           * 点「保存」必抛 TypeError：弹窗先被 setArgsEdit(null) 关掉，异常发生在
           * 算「有没有改动」那一步，请求根本没发出、也没有任何报错/提示。
           * 用户以为存了，实际一个字都没落盘（图形化 preset + 手填命令行整条链路失效）。
           * 正确写法与下面 4383 行的 savedText 一致：先 join 再 String。
           */
          const prevText = String((target.saved || []).join(' ')).trim()
          const nextPreset = target.preset || {}
          const nextText = String(target.value || '').trim()
          const norm = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, String(o[k] == null ? '' : o[k])]))
          const changed = norm(prevPreset) !== norm(nextPreset) || prevText !== nextText
          if (!changed) {
            // 无改动：不发请求，也不弹「保存成功」的假回执
            setNotice('启动参数没有变化')
            setArgsEdit(null)
            return
          }
          for (const [key, raw] of Object.entries(nextPreset)) {
            const lim = NUMERIC_PARAM_LIMITS.get(key)
            if (!lim) continue
            const s = String(raw == null ? '' : raw).trim()
            if (!s) continue
            const n = Number(s)
            const valid = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s) && Number.isFinite(n)
              && (lim.min == null || n >= Number(lim.min)) && (lim.max == null || n <= Number(lim.max))
            if (!valid) {
              setError('启动参数 ' + key + ' 的值 ' + JSON.stringify(s) + ' 无效：允许范围 ' + lim.min + '–' + lim.max + '。')
              return
            }
          }
          post('slot/args', {
            id: target.id,
            preset: nextPreset,
            argsText: nextText,
          }, '保存启动参数', () => { setArgsEdit(null); refreshMultiSlots() })
        }

        const preset = argsEdit.preset || {}
        const savedPreset = argsEdit.savedPreset || {}
        const savedText = Array.isArray(argsEdit.saved) ? argsEdit.saved.join(' ') : ''
        const advanced = argsEdit.mode === 'advanced'
        const isStrata = argsEdit.family === 'strata'

        /** 统计改动项数（让用户知道这次保存会不会有变化） */
        let presetChanged = 0
        const allKeys = new Set(Object.keys(savedPreset).concat(Object.keys(preset)))
        for (const k of allKeys) {
          const a = String(savedPreset[k] == null ? '' : savedPreset[k]).trim()
          const b = String(preset[k] == null ? '' : preset[k]).trim()
          if (a !== b) presetChanged += 1
        }
        const argsChanged = String(argsEdit.value || '').trim() !== savedText.trim()
        const dirty = presetChanged > 0 || argsChanged

        /* ── 片段 1：单个参数行 ── */
        /** 单个参数行：滑杆 / 下拉 / 输入框三种 */
        const paramRow = (item) => {
          const raw = preset[item.key]
          const val = raw == null ? '' : String(raw)
          const isSet = val !== ''
          /** 未显式设置时的**当前生效值**（来自槽位模板 args / contextWindow），只用于显示 */
          const curVal = isSet ? '' : String(((argsEdit.current || {})[item.key]) || '')
          const effVal = isSet ? val : curVal
          const range = item.kind === 'slider' ? sliderRangeOf(item, { limits: argsEdit.limits, cpu: argsEdit.cpu }) : null

          const dot = isSet ? h('span', { className: 'dnp-param-dot', 'aria-hidden': 'true' }) : null
          const label = h('div', { className: 'dnp-param-label' }, item.label, dot)
          const hint = h('div', { className: 'dnp-param-hint' }, item.hint)

          /**
           * 1.9.53：叉号常驻（未设置时用 visibility 隐藏而不是不渲染），
           * 否则同组里已设置/未设置两行的控件左边缘会差 28px，一列看起来参差不齐。
           */
          const clearBtn = h('button', {
            type: 'button',
            className: 'dnp-param-clear' + (isSet ? '' : ' is-off'),
            'aria-label': '清除 ' + item.label,
            'aria-hidden': isSet ? undefined : 'true',
            'data-testid': 'dnp-param-clear-' + item.key,
            title: '清除这一项，回到默认值',
            tabIndex: isSet ? 0 : -1,
            onClick: isSet ? () => setParam(item.key, '') : undefined,
          }, '×')

          /* ── 滑杆（有真实范围时） ── */
          if (item.kind === 'slider' && range) {
            /**
             * 滑块的初始位置：没设过就落在**建议默认值**上，而不是最小值。
             * 比如上下文默认 8192（大多数模型跑得动的保守值），
             * 直接落在 512 会让用户以为默认就该那么小。
             */
            const fallback = item.fallback === 'all' ? range.max
              : (Number(item.fallback) > 0 ? Number(item.fallback) : range.min)
            const fallbackClamped = Math.min(Math.max(fallback, range.min), range.max)
            /**
             * all 是特殊值：滑块位置显示为最大值，但真值是字符串 all。
             * 判断时要看当前值是否正好是 'all'。
             */
            const isAll = effVal === 'all'
            const numVal = isAll ? range.max : (effVal === '' ? fallbackClamped : (Number(effVal) || range.min))
            const clampVal = Math.min(Math.max(numVal, range.min), range.max)
            const shownValue = isAll ? '全部' : String(clampVal)
            const setFromSlider = (n) => {
              const v = Number(n)
              // 拖到最右端且允许 all → 写 all（让 llama.cpp 自己算，比硬编码层数稳）
              if (item.allowAll && v >= range.max) setParam(item.key, 'all')
              else setParam(item.key, String(v))
            }
            const track = h('input', {
              type: 'range',
              className: 'dnp-param-range',
              'data-testid': 'dnp-param-' + item.key,
              'aria-label': item.label,
              min: String(range.min),
              max: String(range.max),
              step: String(range.step),
              value: String(clampVal),
              onInput: (e) => setFromSlider(e.target.value),
              onChange: (e) => setFromSlider(e.target.value),
            })
            /**
             * 右侧数值：既是显示也是**精确输入**。
             * 滑块拖不准（比如 8192 → 8192±1），需要能直接敲。
             */
            const numBox = h('input', {
              type: 'number',
              className: 'nui-input dnp-param-num',
              'data-testid': 'dnp-param-num-' + item.key,
              'aria-label': item.label + '（精确值）',
              min: String(range.min),
              max: String(range.max),
              value: isAll ? String(range.max) : shownValue,
              disabled: isAll,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (!Number.isFinite(n)) return
                setParam(item.key, String(Math.min(Math.max(n, range.min), range.max)))
              },
            })
            const allBtn = item.allowAll
              ? h('button', {
                type: 'button',
                className: 'dnp-param-all' + (isAll ? ' is-on' : ''),
                'data-testid': 'dnp-param-all-' + item.key,
                title: '让 llama.cpp 自己决定放多少层（等价于 --n-gpu-layers all）',
                onClick: () => setParam(item.key, isAll ? String(range.max) : 'all'),
              }, '全部')
              : null
            const scale = h('div', { className: 'dnp-param-scale' },
              h('span', null, String(range.min)),
              h('span', null, String(range.max)))
            const sliderCtl = h('div', { className: 'dnp-param-slider' },
              clearBtn, track,
              h('div', { className: 'dnp-param-numwrap' }, numBox, allBtn))
            return h('div', {
              className: 'dnp-param-row is-slider',
              key: item.key,
              'data-set': isSet ? '1' : '0',
            },
            h('div', { className: 'dnp-param-main' }, label, hint),
            sliderCtl,
            scale)
          }

          /* ── 下拉 / 输入框（原有逻辑；包括「滑块数据缺失」的退回） ── */
          const common = {
            className: (item.kind === 'select' ? 'nui-select' : 'nui-input') + ' dnp-param-ctl'
              + (item.kind === 'text' || item.kind === 'slider' ? ' nui-mono' : ''),
            'data-testid': 'dnp-param-' + item.key,
            'aria-label': item.label,
            value: val,
            /**
             * 1.9.53：未设置时给控件打 data-empty，CSS 把文字渲染成「灰色的无」。
             * select 没有 placeholder 概念，只能靠一个空值 option 兜底。
             */
            'data-empty': isSet ? '0' : '1',
            onChange: (e) => setParam(item.key, e.target.value),
          }
          const ctl = item.kind === 'select'
            ? h('select', common, (item.options || []).map((opt) => h('option', {
              key: opt === '' ? '__default' : opt,
              value: opt,
            }, opt === '' ? '无' : opt)))
            : h('input', {
              ...common,
              type: item.kind === 'number' ? 'number' : 'text',
              placeholder: item.placeholder || (item.kind === 'slider' ? '无法读取模型信息，请手填' : ''),
              step: item.kind === 'number' ? 'any' : undefined,
              min: item.kind === 'number' ? item.min : undefined,
              max: item.kind === 'number' ? item.max : undefined,
            })
          const main = h('div', { className: 'dnp-param-main' }, label, hint)
          const ctlWrap = h('div', { className: 'dnp-param-ctlwrap' }, clearBtn, ctl)
          return h('div', {
            className: 'dnp-param-row',
            key: item.key,
            'data-set': isSet ? '1' : '0',
          }, main, ctlWrap)
        }


        /* ── 片段 2：一个参数分组 ── */
        const groupBlock = (g) => {
          const head = h('div', { className: 'dnp-param-group-head' },
            h('span', { className: 'dnp-param-group-title' }, g.title),
            h('span', { className: 'dnp-param-group-desc' }, g.desc))
          const list = h('div', { className: 'dnp-param-list' }, g.items.map(paramRow))
          return h('div', { className: 'dnp-param-group', key: g.id }, head, list)
        }

        /* ── 片段 3：常用 / 高级 切换 ── */
        const modeBtn = (id, text, on) => h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': on,
          className: 'dnp-args-mode' + (on ? ' is-on' : ''),
          'data-testid': 'dnp-args-mode-' + id,
          onClick: () => setArgsEdit((x) => (x ? { ...x, mode: id } : x)),
        }, text)
        const modes = h('div', { className: 'dnp-args-modes' },
          modeBtn('basic', '常用', !advanced),
          modeBtn('advanced', '高级', advanced),
          h('span', { className: 'dnp-args-modehint' },
            advanced ? '进阶参数与直填命令行' : '只列常用项，填完直接用'))

        /* ── 片段 4：命令行输入框（仅高级） ── */
        const argsBox = h('div', { className: 'dnp-param-group' },
          h('div', { className: 'dnp-param-group-head' },
            h('span', { className: 'dnp-param-group-title' }, isStrata ? 'Strata 命令行参数' : '命令行参数'),
            h('span', { className: 'dnp-param-group-desc' },
              isStrata
                ? '直接附加到 strata launch。支持 --kv q4_0、--mtp off 等选项。'
                : '直接附加到 llama-server。适合上面没覆盖到的参数。')),
          h('textarea', {
            id: 'dnp-args-input',
            'data-testid': 'dnp-args-input',
            className: 'dnp-modal-textarea nui-mono',
            rows: 3,
            spellCheck: false,
            value: argsEdit.value,
            placeholder: isStrata ? '例如：--kv q4_0 --mtp off' : '例如：--lora D:/adapters/x.gguf --mmproj D:/mmproj.gguf',
            onInput: (e) => setArgsEdit((x) => (x ? { ...x, value: e.target.value } : x)),
            onChange: (e) => setArgsEdit((x) => (x ? { ...x, value: e.target.value } : x)),
          }),
          h('div', { className: 'dnp-param-hint', style: { marginTop: '6px' } },
            isStrata
              ? '命令行优先级最高；模型路径、端口、调用名、后端、引擎与安全相关项由插件托管，写了会被忽略。'
              : '这里的参数优先级最高，会覆盖上面表单里的同名项。端口、模型路径、调用名由插件托管，写了会被忽略。'))

        /* ── 片段 5：主体内容 ── */
        const basicGroups = isStrata ? STRATA_PARAM_GROUPS : PARAM_GROUPS
        const advGroups = isStrata ? [] : ADV_PARAM_GROUPS
        const basicContent = h(React.Fragment, null, basicGroups.map(groupBlock))
        const advContent = h(React.Fragment, null,
          advGroups.map(groupBlock),
          argsBox)
        const body = h('div', { className: 'dnp-modal-body dnp-args-body' },
          modes,
          advanced ? advContent : basicContent)

        /* ── 片段 6：头部 ── */
        const head = h('div', { className: 'dnp-modal-head' },
          h('div', { className: 'dnp-modal-title', id: 'dnp-args-title' }, '模型启动参数'),
          h('div', { className: 'dnp-modal-sub', id: 'dnp-args-desc' },
            (argsEdit.name || argsEdit.id) + ' · 只对这个模型生效'))

        /* ── 片段 7：改动摘要 ── */
        let summary = null
        if (dirty) {
          const bits = []
          if (presetChanged) bits.push(presetChanged + ' 项参数')
          if (argsChanged) bits.push('命令行')
          summary = h('span', { className: 'dnp-args-dirty', 'data-testid': 'dnp-args-dirty' },
            bits.join(' + ') + ' 有改动')
        } else if (savedText || Object.keys(savedPreset).length) {
          summary = h('span', { className: 'dnp-args-dirty is-clean', 'data-testid': 'dnp-args-saved' },
            '已保存 ' + Object.keys(savedPreset).length + ' 项参数')
        }

        /* ── 片段 8：底栏 ── */
        const cancelBtn = h(Btn, {
          label: '取消', kind: 'secondary', 'data-testid': 'dnp-args-cancel',
          disabled: busy, onClick: close,
        })
        const saveBtn = h(Btn, {
          label: '保存', kind: 'primary', 'data-testid': 'dnp-args-save',
          disabled: !!disabled, onClick: save,
        })
        const actions = h('div', { className: 'dnp-modal-actions' }, summary, cancelBtn, saveBtn)

        /* ── 组装 ── */
        const dialog = h('div', {
          className: 'dnp-modal is-wide',
          'data-testid': 'dnp-args-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dnp-args-title',
          onClick: (e) => e.stopPropagation(),
        }, head, body, actions)

        return h('div', {
          className: 'dnp-modal-mask',
          'data-testid': 'dnp-args-mask',
          role: 'presentation',
          onClick: close,
          onKeyDown: (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close() }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!disabled) save() }
          },
        }, dialog)
      }

      /**
       * 1.9.127：空闲 CD（分钟）设置弹窗。
       * 用户原话：「放开空闲CD时间设置窗口，不要写死180秒，要让用户能自己手动设置，时间单位按分钟算」。
       * 入口：调用表每行「上下文 / 空闲CD」列里的 CD 胶囊；保存 POST slot/idle。
       */
      function renderIdleDialog() {
        if (!idleEdit) return null
        const close = () => setIdleEdit(null)
        const raw = String(idleEdit.minutes == null ? '' : idleEdit.minutes).trim()
        const minutes = raw === '' ? NaN : Number(raw)
        const valid = Number.isFinite(minutes) && Number.isInteger(minutes)
          && minutes >= 0 && minutes <= IDLE_CD_MAX_MINUTES
        const save = () => {
          if (!valid) return
          const target = idleEdit
          // 审计 R2-15：等保存成功再关窗；门禁不通过不丢输入，也不静默关窗。
          if (disabled) return
          post('slot/idle', { id: target.id, minutes }, '保存空闲 CD', () => { setIdleEdit(null); refreshMultiSlots() })
        }
        return h('div', {
          className: 'dnp-modal-mask', 'data-testid': 'dnp-idle-mask', role: 'presentation',
          onClick: (e) => { if (e.target === e.currentTarget && !busy) close() },
          onKeyDown: (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close() }
            if (e.key === 'Enter') {
              // 在按钮上按 Enter 交给按钮自身默认行为（取消/保存各走各的 disabled）。
              const tag = String((e.target && e.target.tagName) || '').toUpperCase()
              if (tag === 'BUTTON' || tag === 'A') return
              e.preventDefault()
              if (!disabled) save()
            }
          },
        }, h('div', {
          className: 'dnp-modal', role: 'dialog', 'aria-modal': 'true',
          'aria-labelledby': 'dnp-idle-title', 'data-testid': 'dnp-idle-dialog',
          onClick: (e) => e.stopPropagation(),
        },
        h('div', { className: 'dnp-modal-head' },
          h('div', { className: 'dnp-modal-title', id: 'dnp-idle-title' }, '空闲 CD 时间'),
          h('div', { className: 'dnp-modal-sub', id: 'dnp-idle-desc' },
            idleEdit.callAs + ' · 单位：分钟')),
        h('div', { className: 'dnp-modal-body' },
          h('label', { className: 'dnp-idle-field' },
            h('span', { className: 'nui-row-title', htmlFor: 'dnp-idle-minutes' }, '调用结束后的空闲 CD（冷却）时间'),
            h('input', {
              id: 'dnp-idle-minutes', type: 'number', min: 0, max: IDLE_CD_MAX_MINUTES, step: 1,
              className: 'nui-input', 'data-testid': 'dnp-idle-minutes',
              value: idleEdit.minutes,
              onChange: (e) => setIdleEdit((x) => (x ? { ...x, minutes: e.target.value } : x)),
            })),
          h('p', { className: 'dnp-idle-hint' },
            '最后一次调用结束后至少等这么久，才允许空闲回收或显存压力回收；调用进行中永远不回收。0 = 不等待冷却（空闲回收不按时间触发，压力回收可在调用结束后介入）。'),
          valid ? null : h('p', { className: 'dnp-idle-error', 'data-testid': 'dnp-idle-error' },
            '请输入 0–' + IDLE_CD_MAX_MINUTES + ' 的整数分钟')),
        h('div', { className: 'dnp-modal-actions' },
          h(Btn, { label: '取消', kind: 'secondary', 'data-testid': 'dnp-idle-cancel', disabled: busy, onClick: close }),
          h(Btn, { label: '保存', kind: 'primary', 'data-testid': 'dnp-idle-save', disabled: !!disabled || !valid, onClick: save }))))
      }

      /** 1.8.0：多显卡分卡展示（每张卡一行 + 后端设备号 + 跨厂商提示 + 虚拟适配器折叠） */
      function renderGpuRows() {
        const item = (health.items || []).find((x) => x && x.id === 'gpu')
        const gpus = item && Array.isArray(item.gpus) ? item.gpus : []
        if (!gpus.length) return null
        const real = gpus.filter((g) => g && !g.virtual && g.vendor)
        const virtual = gpus.filter((g) => g && g.virtual)
        return h('div', { className: 'nui-rows', 'data-testid': 'dnp-gpu-rows' },
          real.length
            ? real.map((g) => h(Row, {
              key: 'gpu-' + g.index,
              testid: 'dnp-gpu-' + g.index,
              // 1.9.15：有 PCI 裁决结果时用 displayName（正确型号，如 T10）。
              // 后端按 PCI 总线位置配对 + 设备号裁决得出，比驱动自称的名字可靠。
              title: h(React.Fragment, null, g.displayName || g.name,
                h(Tag, { tone: 'neutral' }, vendorName(g.vendor)),
                // 驱动型号与实际不符时，把三方数据标出来，不让用户对着错名字猜
                g.modelMismatch
                  ? h(Tag, { tone: 'warn' }, '驱动报 ' + String(g.modelMismatch.reported || '').replace(/^NVIDIA\s+/i, ''))
                  : null,
                // 1.9.4：优先用后端归一好的 vramGB（15360 MiB → 16），绝不再显示「15G」。
                // 1.9.5：紧跟 ECC 状态。显存少 1G 的直接原因就是 ECC 校验区吃掉 1/16，
                // 只显示「16 GB」会让人以为可用显存是满的，必须把 ECC 一并标出：
                //   支持且开启 → ECC ON；支持但关闭 → ECC OFF；不支持 → 不显示。
                (g.vramGB || vramCapacityGB(g.vramMB))
                  ? h(Tag, { tone: 'neutral' },
                    // 1.9.14：核显/APU 标注「共享」。
                    // Windows 只报核显的专用显存（本机实测 512 MB），旧代码因此把
                    // AMD Radeon 8060S 显示成「显存 1 GB」，而它实际能用 16 GB
                    //（专用 334 MB + 共享系统内存 15947 MB）。
                    // 现在显存取「总量」，并明确标出共享，避免被误读成独占显存。
                    '显存 ' + (g.vramGB || vramCapacityGB(g.vramMB)) + ' GB' + (g.vramShared ? '（共享）' : ''))
                  : null,
                // 1.9.80：ECC 只属于 NVIDIA 数据中心卡。后端已按厂商写入 null，
                // 这里再用 gpuEccTag 兜一道——旧缓存/异常数据也不会把 AMD 卡标成 ECC。
                gpuEccTag(g)
                  ? h(Tag, { tone: g.eccEnabled ? 'warn' : 'neutral' }, gpuEccTag(g))
                  : null,
                // 1.9.5：改了 ECC 但没重启时 current ≠ pending，显存还占着。
                // 用户实测就是这状态（Current: Enabled / Pending: Disabled），
                // 不说清会以为「关了怎么还少 1G」。
                gpuEccTag(g) && typeof g.eccPending === 'boolean' && g.eccPending !== g.eccEnabled
                  ? h(Tag, { tone: 'warn' }, '重启后 ECC ' + (g.eccPending ? 'ON' : 'OFF'))
                  : null),
              // 1.9.9：有设备号就只显示设备号（和 9070 XT 那行保持一致），
              // 不再把「当前已装后端没有把这张卡报成设备（已识别的设备是 Vulkan0 / CUDA0）」
              // 这种长解释铺在卡片下面——用户明确要求：和 9070XT 一样只显示设备号。
              // 真没设备号时才解释原因（那时这条信息才是有用的）。
              desc: (g.devices && g.devices.length)
                ? '设备号：' + g.devices.map((d) => d.id + '（' + backendTitle(d.backend) + '）').join(' / ')
                : (g.noDeviceReason || '当前已装的后端没有把这张卡报成设备'),
              // 1.9.14：核显的显存在共享系统内存里，Windows 只报专用那几百 MB。
              // 把「为什么显示 16 GB 却带共享二字」讲清楚，免得用户以为标错了。
              note: [
                g.driver ? '驱动 ' + g.driver : '',
                g.vramShared
                  ? (g.vramNote || '核显显存来自共享系统内存，非独占')
                  : '',
                // 1.9.15：兼容性安装（T10 装 T4 驱动）要说明「为什么标题写 T10」
                g.modelMismatch
                  ? '兼容性安装：驱动自称 ' + String(g.modelMismatch.reported || '').replace(/^NVIDIA\s+/i, '') +
                    '，卡实际是 ' + g.modelMismatch.authoritative +
                    (g.modelMismatch.pciDevice ? '（PCI 设备号 ' + g.modelMismatch.pciDevice + '）' : '')
                  : '',
              ].filter(Boolean).join(' · '),
            }))
            : h('p', { className: 'nui-row-desc' }, '未探测到可用 GPU（llama.cpp 会回退 CPU）'),
          // 1.9.16：多卡提示点「知道了」后**直接消失**，不再留「重新显示」那一行。
          // 用户原话：「多卡提示只需要弹出一次，点知道了后应该直接消失，而不是留一个
          // 多卡提示 重新显示的另一个提示」——上一版收起后还挂一行「多卡提示已收起。重新显示」，
          // 等于用一行新提示替代了旧提示，一样扎眼。
          // 现在：纯内存态开关，点掉就彻底不渲染（刷新页面才会再出现）。
          // 这条提示只在多厂商显卡机器上出现，且真出问题时「GPU 落点」自检仍会报，信息不丢。
          /**
           * 1.9.79：**「知道了」要真正记住**（用户要求：点掉后刷新页面、重启 DSH 都不再出现）。
           *
           * 内存态 `multiVendorDismissed` 只负责「点完立刻隐藏」；持久化靠后端
           * `config.dismissedHints` —— 点一次写进配置，之后无论怎么刷新都不再渲染。
           */
          item && item.multiVendor && !multiVendorDismissed
            && !(Array.isArray((s.config || {}).dismissedHints) && s.config.dismissedHints.includes('multi-vendor-gpu'))
            ? h(Note, {
              tone: 'warn', title: '检测到多种厂商的显卡', testid: 'dnp-gpu-multivendor',
              actions: h(Btn, {
                label: '知道了', kind: 'ghost', small: true, 'data-testid': 'dnp-gpu-multivendor-close',
                onClick: () => {
                  setMultiVendorDismissed(true)
                  post('hint/dismiss', { id: 'multi-vendor-gpu' }, '记住提示')
                },
              }),
              children: h('div', null, 'CUDA 只认 NVIDIA、ROCm 只认 AMD，Vulkan 两家都能跑但默认用哪张由驱动序号决定。一次推理只会占用其中一张卡，不能把同一个模型切开用两块卡；要固定就先去「设置 → GPU 设备」指定设备号，启动后自检会核验实际落卡。'),
            })
            : null,
          virtual.length
            ? h('details', { className: 'dnp-fold', 'data-testid': 'dnp-gpu-virtual' },
              h('summary', null, '虚拟/远程显示适配器 ' + virtual.length + ' 个（不参与推理）'),
              h('ul', { className: 'dnp-steps' }, virtual.map((g) => h('li', { key: 'vgpu-' + g.index },
                h(Dot, { tone: 'neutral' }),
                h('span', { className: 'dnp-step-title' }, g.name)))))
            : null)
      }

      /**
       * 1.9.120：推理运行时卡片按「框架」合并：
       *   - FastFlowLM：单版本
       *   - llama.cpp：Vulkan / ROCm / CUDA 三个变体合为一行
       *   - Strata：CUDA / HIP / SYCL 三个变体合为一行
       * 首次安装与「安装其他版本」共用同一个版本选择弹窗。
       */
      function runtimeFamilyRows() {
        const rows = []
        const dl = backends.download || {}
        const runningDl = dl.state === 'running' ? dl : null

        // ---- FastFlowLM（保持原来的单行逻辑）
        if (frameApplicable('flm')) {
          const id = 'flm'
          const m = modeOf(id) || { label: id }
          const info = optionOf(inference, id)
          const be = (backends.list || []).find((b) => b && b.id === id) || {}
          const installedNow = !!info.installed
          const versionNow = String(be.version || info.version || '')
          const exeNow = info.exe || be.exe || ''
          const isDownloading = runningDl && String(runningDl.runtime || '') === id
          const installLabel = installedNow ? '重新安装最新版 FastFlowLM' : '安装最新版 FastFlowLM'
          rows.push(h(Row, {
            key: id, testid: 'dnp-runtime-' + id,
            /** 1.9.128：运行时行始终纵向排列（描述在上、按钮换行在下）；
             *  宽屏开始页左栏只有 260–300px，横向 grid 的 ctl auto 列会把描述挤成每行 1 个字 */
            stack: true,
            title: h(React.Fragment, null, m.label,
              installedNow ? h(Tag, { tone: 'ok' }, '已安装') : h(Tag, { tone: 'neutral' }, '未安装'),
              installedNow && versionNow ? h(Tag, { tone: 'neutral', 'data-testid': 'dnp-runtime-version-' + id }, versionNow) : null,
              be.sizeMB ? h(Tag, { tone: 'neutral' }, be.sizeMB + ' MB') : null),
            desc: info.reason || (info.installed ? '运行库已找到' : '尚未配置或安装该运行时'),
            note: (isDownloading ? downloadProgressText(dl) : '') || (installedNow ? exeNow : ''),
            ctl: confirming === 'removeRuntime:' + id
              ? h('span', { className: 'dnp-confirm' }, '确认卸载？',
                h(Btn, {
                  label: '确认卸载', kind: 'danger', small: true, 'data-testid': 'dnp-runtime-remove-confirm-' + id,
                  disabled: busy || conflict, onClick: () => { setConfirming(''); post('runtime/remove', { id }, '卸载运行时') },
                }),
                h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
              : h(React.Fragment, null,
                isDownloading
                  ? h('div', {
                    className: 'nui-progress' + (Number(dl.total) > 0 ? '' : ' is-indet'),
                    role: 'status', 'data-testid': 'dnp-runtime-progress-' + id,
                    'aria-label': '正在下载 ' + m.label,
                  }, h('i', Number(dl.total) > 0 ? { style: { width: Math.min(100, Math.round((Number(dl.got) || 0) / Number(dl.total) * 100)) + '%' } } : null))
                  : null,
                h(Btn, {
                  label: pending === '安装运行时' ? '安装中…' : installLabel, kind: 'secondary', small: true,
                  'data-testid': 'dnp-runtime-install-' + id, disabled: busy || conflict,
                  onClick: () => post('runtime/download', { id }, '安装运行时', (data) => {
                    if (data) absorb({ runtimeInstall: stripOk(data) }, true)
                  }, { pollDuring: true }),
                }),
                h(Btn, { label: '自动查找 flm.exe', kind: 'ghost', small: true, disabled: busy || conflict, 'data-testid': 'dnp-flm-detect', onClick: () => post('flm/detect', {}, '自动查找 flm.exe') }),
                info.installed
                  ? h(Btn, { label: '卸载运行时', kind: 'ghost', small: true, 'data-testid': 'dnp-runtime-remove-' + id, disabled: busy || conflict, onClick: () => setConfirming('removeRuntime:' + id) })
                  : h(Btn, { label: '配置路径', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy })),
          }))
        }

        // ---- llama.cpp（三个后端变体合并为一行）
        const llamaVariants = runtimeVariantList('llamacpp')
        if (llamaVariants.length) {
          const installed = llamaVariants.filter((o) => o.installed)
          const anyInstalled = installed.length > 0
          const downloading = runningDl && LLAMA_VARIANTS.includes(String(runningDl.runtime || '')) ? String(runningDl.runtime) : ''
          const beOf = (vid) => (backends.list || []).find((b) => b && b.id === vid) || {}
          const infOf = (vid) => optionOf(inference, vid)
          const paths = installed.map((o) => infOf(o.id).exe || beOf(o.id).exe || '').filter(Boolean)
          rows.push(h(Row, {
            key: 'llamacpp', testid: 'dnp-runtime-llamacpp',
            stack: true,
            title: h(React.Fragment, null, 'llama.cpp',
              anyInstalled ? h(Tag, { tone: 'ok' }, '已安装') : h(Tag, { tone: 'neutral' }, '未安装'),
              installed.map((o) => h(Tag, {
                key: o.id, tone: 'neutral',
                'data-testid': 'dnp-runtime-version-' + o.id,
              }, o.short + (o.version ? ' ' + o.version : '')))),
            desc: anyInstalled
              ? '已安装：' + installed.map((o) => o.short + (o.version ? ' ' + o.version : '')).join(' / ') + '；三个后端独立安装，可并存'
              : (llamaVariants[0].desc || 'Vulkan / ROCm / CUDA 三个独立后端；首次安装弹窗选择版本。'),
            note: (downloading ? downloadProgressText(runningDl) : '') || paths.join(' ; '),
            ctl: h(React.Fragment, null,
              downloading
                ? h('div', {
                  className: 'nui-progress' + (Number(runningDl.total) > 0 ? '' : ' is-indet'),
                  role: 'status', 'data-testid': 'dnp-runtime-progress-' + downloading,
                  'aria-label': '正在下载 llama.cpp ' + downloading,
                }, h('i', Number(runningDl.total) > 0 ? { style: { width: Math.min(100, Math.round((Number(runningDl.got) || 0) / Number(runningDl.total) * 100)) + '%' } } : null))
                : null,
              anyInstalled
                ? h(Btn, {
                  label: '安装其他版本', kind: 'secondary', small: true,
                  'data-testid': 'dnp-runtime-install-other-llamacpp', disabled: busy || conflict,
                  onClick: () => openInstallPicker('llamacpp'),
                })
                : h(Btn, {
                  label: pending === '安装运行时' ? '安装中…' : '安装运行时', kind: 'secondary', small: true,
                  'data-testid': 'dnp-runtime-install-llamacpp', disabled: busy || conflict,
                  onClick: () => openInstallPicker('llamacpp'),
                }),
              installed.map((o) => confirming === 'removeRuntime:' + o.id
                ? h('span', { key: 'rm-' + o.id, className: 'dnp-confirm' }, '确认卸载 ' + o.short + '？',
                  h(Btn, {
                    label: '确认卸载', kind: 'danger', small: true, 'data-testid': 'dnp-runtime-remove-confirm-' + o.id,
                    disabled: busy || conflict,
                    onClick: () => { setConfirming(''); post('runtime/remove', { id: o.id }, '卸载运行时') },
                  }),
                  h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                : h(Btn, {
                  key: 'rmbtn-' + o.id, label: '卸载 ' + o.short, kind: 'ghost', small: true,
                  'data-testid': 'dnp-runtime-remove-' + o.id, disabled: busy || conflict,
                  onClick: () => setConfirming('removeRuntime:' + o.id),
                })),
              h(Btn, { label: '配置路径', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy })),
          }))
        }

        // ---- Strata（CUDA / HIP / SYCL 三个后端变体合并为一行）
        const strataInfo = backends.strata || {}
        const strataVariants = runtimeVariantList('strata')
        if (strataVariants.length || strataInfo.available === true) {
          const installedNow = strataInfo.available === true
          const versionNow = String(strataInfo.version || '')
          const installedVariants = strataVariants.filter((o) => o.installed)
          const activeVariant = installedVariants.find((o) => o.active)
          const activeLabel = activeVariant ? activeVariant.short : ''
          /**
           * Strata 更新进度来自后端后台任务（state.strataUpdate，随 3 秒轮询/刷新保留）：
           * 阶段名来自 strata update 的真实输出（读取源/下载/解压/校验/试启动/切换），
           * 只有真实下载行带百分比；其余阶段显示不确定进度条，不伪造总体进度。
           */
          const su = (s.strataUpdate && typeof s.strataUpdate === 'object') ? s.strataUpdate : null
          const suRunning = !!su && su.state === 'running'
          const suError = !!su && su.state === 'error'
          const suDone = !!su && su.state === 'done' && (() => {
            const at = Number(su.finishedAt) || 0
            return !at || Date.now() - at < 10 * 60 * 1000
          })()
          const suDisp = strataUpdateDisplay(su)
          const suPercent = suDisp.percent
          const suStage = suDisp.stage
          const suRaw = su ? String(su.line || '') : ''
          const descNow = installedNow
            ? 'Strata 终端已就绪' + (installedVariants.length ? '；已安装版本：' + installedVariants.map((o) => o.short).join(' / ') : '；尚未安装特定后端版本')
              + (activeLabel ? '；当前使用：' + activeLabel : '')
            : String(strataInfo.reason || '未找到 Strata：点「安装运行时」选择版本')
          rows.push(h(Row, {
            key: 'strata', testid: 'dnp-runtime-strata',
            stack: true,
            title: h(React.Fragment, null, 'Strata',
              installedNow ? h(Tag, { tone: 'ok' }, '已安装') : h(Tag, { tone: 'neutral' }, '未安装'),
              installedNow && versionNow ? h(Tag, { tone: 'neutral', 'data-testid': 'dnp-runtime-version-strata' }, versionNow) : null,
              installedVariants.map((o) => h(Tag, {
                key: o.id, tone: 'neutral',
                'data-testid': 'dnp-runtime-strata-variant-' + o.id,
              }, o.short + (o.active ? ' · 当前' : ''))),
              suRunning ? h(Tag, { tone: 'info', 'data-testid': 'dnp-strata-update-running' }, '更新中' + (suPercent != null ? ' ' + suPercent + '%' : '')) : null,
              suDone ? h(Tag, { tone: 'ok', 'data-testid': 'dnp-strata-update-done' }, su.version ? '已更新到 ' + su.version : '更新完成') : null,
              suError ? h(Tag, { tone: 'warn', 'data-testid': 'dnp-strata-update-error' }, '更新失败') : null),
            desc: descNow,
            note: suRunning
              ? ('更新中：' + (suStage || '处理中…') + (suRaw && !suStage ? '（' + suRaw + '）' : ''))
              : suError
                ? ('更新失败：' + String(su.error || su.reason || '未知原因'))
                : suDone
                  ? ('更新完成' + (su.version ? '：Strata ' + su.version : '') + (installedNow ? '（' + String(strataInfo.python || '') + '）' : ''))
                  : (installedNow ? String(strataInfo.python || '') : ''),
            ctl: h(React.Fragment, null,
              installedNow
                ? h(Btn, {
                  label: '安装其他版本', kind: 'secondary', small: true,
                  'data-testid': 'dnp-runtime-install-other-strata', disabled: busy || conflict || suRunning,
                  onClick: () => openInstallPicker('strata'),
                })
                : h(Btn, {
                  label: '安装运行时', kind: 'secondary', small: true,
                  'data-testid': 'dnp-runtime-install-strata', disabled: busy || conflict,
                  title: '首次安装会弹窗选择 Strata 版本（会下载官方 install.ps1 并装到 <dataRoot>/runtimes/Strata）',
                  onClick: () => openInstallPicker('strata'),
                }),
              h(Btn, {
                label: '重新探测', kind: 'ghost', small: true, 'data-testid': 'dnp-runtime-probe-strata',
                disabled: busy || conflict,
                onClick: () => post('health/refresh', {}, '重新探测 Strata'),
              })),
          }))
        }
        return rows
      }

      function renderStart() {
        const primaryBtnLabel = pending === '启动推理'
          ? '启动中…'
          : (view.key === 'running' || view.key === 'warm' ? '按当前选择重启' : '启动推理')
        return h(React.Fragment, null,
          h('div', { className: 'nui-cols', 'data-layout': 'start' },
          /**
           * 1.9.117：四个区块收进三根列（左：推理框架 + 引擎与硬件；中：运行状态；右：实时遥测）。
           * 原来它们是 grid 的直接子元素、靠 grid-area 摆位，列高各算各的，
           * 右下角就空出一大块。现在每根列自己是一根 flex 列、最后一张卡撑到列底。
           * 区域分配仍走 CSS grid-area，DOM 顺序不动（见 PANEL_CSS 的 1.9.117 块）。
           */
          h('div', { className: 'nui-col' },
          h('div', { className: 'nui-sect' },
            h(ConsoleCard, {
              view, slots, c, rt,
              backendId: inference.selected || c.backendPref,
            })),
          ),
          h('div', { className: 'nui-col' },
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: h(React.Fragment, null, h(Icon, { name: 'play' }), '运行状态'),
              side: h(React.Fragment, null,
                h('span', { className: 'nui-status', 'data-testid': 'dnp-status-pill' },
                  h(Dot, { tone: view.tone, live: view.live }),
                  h('span', { 'data-testid': 'dnp-status-text' }, view.text))),
              testid: 'dnp-start-card',
              children: h(React.Fragment, null,
                h('div', { className: 'dnp-hero' },
                  h('div', { className: 'dnp-hero-top' },
                    h(HeroGauge, { view }),
                    h('div', { className: 'dnp-hero-main' },
                  /**
                   * 1.9.107：**灯带挪进英雄行**，与「代理已就绪，可直接调用」同一行。
                   *
                   * 原来它自己占一整行（左边一条进度条、右边一句重复的状态文案），
                   * 卡片顶部因此多出一行纯装饰，还把真正的主文案挤到第二行。
                   * 现在：灯带在最左，紧跟着状态主文案，副标题跟在后面。
                   */
                  h(StageLamp, { stage: view.stage }),
                  /**
                 * 1.9.104：warm 现在有两种情况，副标题要说准 ——
                 *   ① 模型真在加载（loadState=loading）→「模型正在加载」
                 *   ② 引擎已起、模型还没加载（懒加载常态）→「引擎已启动，模型将在首次请求时加载」
                 * 以前这格固定写「模型正在加载」，于是没加载任何模型时也在那儿假装转圈。
                 */
                h('span', { className: 'dnp-hero-text' }, !state ? '正在读取状态'
                  : view.key === 'running' ? '代理已就绪，可直接调用'
                    : view.key === 'warm' ? (slots.some((x) => x && slotLoadState(x) === 'loading') ? '模型正在加载' : '引擎已启动，模型将在首次请求时加载')
                      : view.key === 'starting' ? '正在启动引擎'
                        : view.key === 'switching' ? '正在切换框架'
                          : '引擎未启动'),
                  h('span', { className: 'dnp-hero-sub' },
                    h('span', null, '已保存框架：' + (modeOf(c.backendPref) ? modeOf(c.backendPref).label : '尚未选择')),
                    h('span', { 'aria-hidden': 'true' }, '·'),
                    h('span', null, '按需启动：' + (rt.runtimeEnabled ? '允许' : '已关闭')),
                    h('span', { 'aria-hidden': 'true' }, '·'),
                    h('span', null, '端口 ' + (rt.front ? rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '') : (c.runtimePort || '—'))))),
                    ),
                  ),
                h('div', { className: 'dnp-slot-head' },
                  h('span', null, '模型槽位'),
                  h('span', { className: 'dnp-slot-head-side' }, slotReadyCount + ' / ' + slots.length + ' 在服务')),
                slots.length
                  ? h('div', { className: 'dnp-slot-grid' }, slots.map((x) => {
                    /**
                     * 1.9.70：行尾「常驻 ON / 常驻 OFF」开关（用户要求：空闲不再回收这个槽位）。
                     *
                     * 状态有两个来源，优先运行态：
                     *   - runtime.slots[i].keepLoaded 是权威值——只有它代表「此刻真的不回收」；
                     *   - 老后端还没透出这个字段时，回退到 config.slots[i].keepLoaded 这条持久值，
                     *     否则按钮会永远停在 OFF，用户点了也看不出结果。
                     *
                     * 不做乐观更新：这里只显示后端确认过的状态，点击成功后由 perform 的 refresh()
                     * 拉回新快照再翻转——请求失败时按钮不会先翻过去再翻回来，与「启动/停止」一致。
                     */
                    const cfgSlot = (c.slots || []).find((sl) => sl && sl.id === x.id)
                    const cur = x.keepLoaded !== undefined ? x.keepLoaded === true : !!(cfgSlot && cfgSlot.keepLoaded)
                    const pinLabel = '常驻 ' + x.id
                    /**
                     * 1.9.76（用户要求）：**运行状态这一行只显示模型名，不显示路径**。
                     *
                     * 旧写法 `(x.model || x.id)` 直接把 `D:\DSHQK\SuiXin\Mods\xxx\xxx.gguf`
                     * 铺进一行——一屏四行全是同一个长路径前缀，模型叫什么反而看不见。
                     * 现在：取文件名主干（去目录、去 .gguf），与下拉框的 modelLeaf 同一套规则。
                     */
                    /**
                     * 1.9.76：名字格只放模型名（文件名主干），不铺路径。
                     *
                     * 1.9.79 补：**前面再加一个用途标签**（role）。
                     * 用户在这个列表里找的是「哪一行是翻译、哪一行是向量、哪一行是对话」，
                     * 而 `LFM3-Omni-2B-Q4_K_M` / `Index-Translate-omni-2B.Q4_K_S` 这种长模型名
                     * 一眼分不出来。`/slots` 一直在下发 `role`，前端从没读过。
                     * 两者都要：模型名是「跑的是哪个文件」，用途是「这行是干什么的」。
                     * 模型名仍是主文本（1.9.76 的用户要求），role 只是它前面的小标签。
                     */
                    const slotName = modelLeaf(x.model) || modelLeaf(cfgSlot && cfgSlot.model) || String(x.id || '')
                    const slotRole = String(x.role || (cfgSlot && cfgSlot.role) || '').trim()
                    /** 框架短名（CUDA / Vulkan / ROCm / FLM / OGA）；认不出就退回后端 id */
                    const frameShort = (modeOf(x.backend) || {}).short || String(x.backend || '—')
                    /**
                     * 1.9.105：行 title 汇总完整信息。
                     * 窄宽度下端口/pid/落卡会被隐藏（见 dnp-slot-secondary），
                     * 但排查时鼠标悬停仍要能看到，不能因为省地方就把信息丢掉。
                     */
                    const isSlotBusy = !!(x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0)
          const slotTitle = [slotName, slotStateText(x)
                      , x.port ? '端口 ' + x.port : ''
                      , x.pid ? 'pid ' + x.pid : ''
                      , x.device ? ('实际 ' + (x.device.deviceId || x.device.deviceName || '未知设备')) : ''
                    ].filter(Boolean).join(' · ')
                    return h('div', { className: 'dnp-slot' + ((Number(x.busy) || 0) > 0 ? ' is-busy' : ''), key: x.id, 'data-testid': 'dnp-slot-' + x.id, title: slotTitle },
                      h(Dot, { tone: slotTone(x), live: slotTone(x) === 'ok' }),
                      /**
                       * 名字与状态**同一个单元格**：名字过长时在这里就地截断（省略号），
                       * 不会把后面的框架、常驻按钮挤到下一行去——用户要求「同一排且不能错位」。
                       */
                      h('span', { className: 'dnp-slot-name', title: String(x.model || slotName) + ' · ' + slotStateText(x) },
                        slotRole ? h('span', { className: 'dnp-slot-role', 'data-testid': 'dnp-slot-role-' + x.id }, slotRole) : null,
                        h('span', { className: 'dnp-slot-name-text' }, slotName),
                        h('span', { className: 'dnp-slot-state-inline' }, ' · ' + slotStateText(x))),
                      /**
                       * 1.9.105：端口与 pid 是「排查时才需要」的次要信息，标上 dnp-slot-secondary，
                       * 窄到放不下时由容器查询先隐藏它们，而不是把「常驻」按钮挤到下一行。
                       */
                      x.port ? h('span', { className: 'nui-mono dnp-slot-secondary' }, ':' + x.port) : null,
                      x.pid ? h('span', { className: 'nui-mono dnp-slot-secondary' }, 'pid ' + x.pid) : null,
                      /**
                       * 1.9.79：router 承载的槽位要标「共享」。
                       *
                       * 本机实测：vision / memory / chat 三个槽位显示同一个 `:2615` 和
                       * `pid 39376`。用户看到三个模型共用同一个端口，第一反应是「状态错了」；
                       * 而 `/slots` 一直在下发 `via: 'router'`，前端没读过。标出来顺便解释
                       * 「卸载其中一个不会影响其它模型，但杀进程会一起没」这件事。
                       */
                      x.via === 'router'
                        ? h(Tag, {
                          tone: 'neutral', 'data-testid': 'dnp-slot-shared-' + x.id,
                          title: '与同框架的其它槽位共用同一个 router 进程（端口 ' + (x.port || '—') + '）：模型按需加载，互不影响；但停止这个进程会一起卸载',
                        }, '共享')
                        : null,
                      x.busy ? h(Tag, { tone: 'info' }, '处理中 ' + x.busy) : null,
                      /**
                       * 1.8.0：实际落卡（llama.cpp 日志解析）；和绑定不符时自检会标红。
                       * 1.9.105：与端口/pid 同属次要信息 —— 窄宽度时一起让位，保住「名字·状态 | 框架 | 常驻」这条主信息。
                       */
                      x.device ? h('span', { className: 'dnp-slot-secondary' },
                        h(Tag, { tone: x.device.onGpu === false ? 'warn' : 'neutral', 'data-testid': 'dnp-slot-device-' + x.id },
                          '实际 ' + (x.device.deviceId || x.device.deviceName || '未知设备') + (x.device.onGpu === false ? '（CPU）' : ''))) : null,
                      /**
                       * 1.9.76（用户要求）：**框架名紧跟在模型名后面**，且与「常驻」按钮同一排。
                       *
                       * 为什么不做成单独一行：用户明确要求「名字后面要保留框架，且与常驻按钮在同一排、不能错位」。
                       * 位置就在这里——名字（可压缩）→ 状态 → 端口/pid/设备 → **框架** → 常驻（margin-left:auto 贴右）。
                       * 名字那一格是 flex:1 且可省略，所以最长的那行也只会压名字，不会把框架和按钮挤走。
                       */
                      h('span', { className: 'dnp-slot-frame', 'data-testid': 'dnp-slot-frame-' + x.id, title: String(x.backend || '') }, frameShort),
                      /**
                       * 常驻按钮固定贴在这一行最右（margin-left:auto，见 PANEL_CSS 的 .dnp-slot-pin）。
                       * 为什么套一层 span 而不是直接给 Btn 传 className：Btn 先算好
                       * 'nui-btn ...' 再用 ...props 展开，同名的 className 会被覆盖掉，
                       * 直接传就会把宿主按钮样式整套冲掉。
                       */
                      h('span', { className: 'dnp-slot-pin' },
                        h(Btn, {
                          label: pending === pinLabel ? '处理中…' : (cur ? '常驻 ON' : '常驻 OFF'),
                          kind: cur ? 'secondary' : 'ghost',
                          small: true,
                          'aria-pressed': cur,
                          'data-testid': 'dnp-slot-pin-' + x.id,
                          title: cur ? '该槽位空闲时不再被回收；点一下取消常驻' : '设为常驻：这个槽位空闲时不再被回收',
                          disabled: busy || conflict || slotBusy,
                          onClick: () => post('slot/keep', { id: x.id, on: !cur }, pinLabel, () => refresh()),
                        })))
                  }))
                  : h('p', { className: 'nui-row-desc' }, '尚未加载任何模型：选好框架与模型后点「启动推理」。'),
                renderAddressRow('dnp-api-url'),
                /**
                 * 1.9.17：启动/停止合并为**一个**按钮（用户要求「合并启动推理和停止推理按钮」）。
                 *
                 * 为什么可以合并：这两个动作本来就是互斥的——引擎要么在跑要么没跑，
                 * 并列摆两个按钮时永远有一个是灰的，占地方还让人先判断"我现在该点哪个"。
                 * 合并后按钮本身就是状态的一部分：没跑→「启动推理」，跑了→「停止推理」。
                 *
                 * 但**不删** stop 的独立性：视图处于中间态（starting/switching/stopping）时
                 * 按钮保持禁用，避免在过渡期连点造成状态错乱。
                 */
                h('div', { className: 'dnp-actions' },
                  (() => {
                    const canStop = slots.some((x) => x && (x.ready || x.pid)) || view.key === 'running' || view.key === 'warm'
                    if (canStop) {
                      /**
                       * 1.9.79 修：**部分槽位已加载时，必须还能「加载剩下的」**。
                       *
                       * 1.9.17 把启动/停止合并成一个按钮（谁在跑就显示谁），逻辑上没错，
                       * 但它默认了「要么全在跑、要么全没跑」。真实情况不是这样：router 按需加载，
                       * 本机就是 vision/memory/chat 已就绪、translate/organize 还没加载。此时
                       * canStop=true → 只剩「停止推理」，用户想用 translate 时**没有任何按钮能把它拉起来**，
                       * 只能先停掉全部（连带卸掉正在用的三个）再重新启动。
                       *
                       * 所以在停止按钮旁边补一个「加载剩余 N 个」：走同一条 startSelected
                       * （POST /backend {load:true}），后端会 ensure 全部槽位，已经 ready 的不会被重复拉起。
                       */
                      const notReady = slots.filter((x) => x && x.ready !== true && x.enabled !== false)
        const hasActivity = !!pending || !state || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
        const liveNow = view.live || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
                      return h(React.Fragment, null,
                        h(Btn, {
                          label: pending === '停止推理' ? '停止中…' : '停止服务',
                          kind: 'secondary', icon: 'stop', 'data-testid': 'dnp-stop-btn',
                          disabled: !!stopBlockReason || busy || conflict,
                          onClick: stopRuntime,
                        }),
                        notReady.length
                          ? h(Btn, {
                            label: '加载剩余 ' + notReady.length + ' 个',
                            kind: 'primary', icon: 'play', 'data-testid': 'dnp-start-more',
                            /**
                             * 1.9.104：说清楚这个按钮到底做什么 —— 「加载剩余」听起来像立刻把权重读进显存，
                             * 实际上它只是把槽位挂到引擎上（ensure），权重仍是首次请求时才加载。
                             */
                            title: '还有 ' + notReady.length + ' 个槽位没挂上：' + notReady.map((x) => x.role || x.id).join('、')
                              + '。点它会启动引擎并把它们登记好；模型权重在首次请求时读取（大模型约 30–60 秒）。',
                            disabled: !!startBlockReason || busy || conflict,
                            onClick: () => startSelected('button'),
                          })
                          : null)
                    }
                    return h(Btn, {
                      label: primaryBtnLabel, kind: 'primary', icon: 'play', 'data-testid': 'dnp-start-btn',
                      disabled: !!startBlockReason || busy || conflict, loading: pending === '启动推理',
                      onClick: () => startSelected('button'),
                    })
                  })(),
                  h(Btn, {
                    label: '刷新状态', kind: 'ghost', small: true, icon: 'refresh',
                    'data-testid': 'dnp-refresh-btn', disabled: busy, onClick: () => refresh(true),
                  })),
                startBlockReason && !(busy && pending === '启动推理')
                  ? h('p', { className: 'dnp-reason', 'data-testid': 'dnp-start-reason' }, '启动按钮不可用：' + startBlockReason)
                  : null,
                state && !startBlockReason && stopBlockReason && !slots.some((x) => x && x.ready)
                  ? h('p', { className: 'dnp-reason' }, '启动后接入地址即可用于 OpenAI 兼容客户端。')
                  : null)})),
          ),
          h('div', { className: 'nui-col' },
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '引擎与硬件',
              side: h('span', { className: 'nui-caption' }, backends.chosen ? ('当前选路：' + (backends.chosen.label || backends.chosen.id)) : '尚未完成硬件选路'),
              testid: 'dnp-engines-card',
              children: h(React.Fragment, null,
                h('div', { className: 'dnp-grid2' },
                  h('div', { className: 'nui-row' },
                    h('div', { className: 'nui-row-main' },
                      h('div', { className: 'nui-row-title' }, 'NPU', h(Tag, { tone: hardwareTone(health, 'npu', backends) }, hardwareTagText(health, 'npu', backends))),
                      h('div', { className: 'nui-row-desc' }, hardwareDetail(health, 'npu', backends) || '未探测到 NPU'))),
                  // 1.8.0：GPU 概览只给「几张卡 + 状态」，具体每张卡在下面逐行列，不再拼成一行
                  h('div', { className: 'nui-row' },
                    h('div', { className: 'nui-row-main' },
                      h('div', { className: 'nui-row-title' }, 'GPU',
                        h(Tag, { tone: hardwareTone(health, 'gpu', backends) }, hardwareTagText(health, 'gpu', backends)),
                        gpuRealCount ? h(Tag, { tone: 'neutral' }, gpuRealCount + ' 张') : null),
                      h('div', { className: 'nui-row-desc' }, gpuRealCount ? '每张卡一行见下；混合厂商时一次推理只用其中一张' : '未探测到 GPU')))),
                renderGpuRows(),
                h('div', { className: 'nui-rows', 'data-testid': 'dnp-engine-rows' },
                  engineRows.map(({ mode, info }) => h(Row, {
                    key: mode.id,
                    title: mode.label,
                    tags: h(React.Fragment, null,
                      h(Tag, { tone: 'neutral' }, mode.device),
                      info.available === true ? h(Tag, { tone: 'ok' }, '可用') : info.installed ? h(Tag, { tone: 'warn' }, '已安装未验证') : h(Tag, { tone: 'neutral' }, '未安装')),
                    desc: info.reason || (info.available ? '运行库已找到' : '尚未配置或安装该运行时'),
                    ctl: mode.id === 'amd-hybrid'
                      ? h(Btn, { label: '查看 OGA 设置', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy })
                      : h(Btn, { label: '配置路径', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy }),
                  })))),
            })),
          h('div', { className: 'nui-sect' },
            h(Card, {
              /**
               * 1.9.48：标题不再写死「五选一」。
               *
               * 未安装的框架会被隐藏，可选项数会变（本机只剩 3 个），
               * 写死「五选一」就与实际不符。改成按当前可见数量动态生成。
               */
              title: '推理框架 · ' + visibleModes.length + ' 选一',
              side: selectionDirty ? h(Tag, { tone: 'warn' }, '未保存') : null,
              testid: 'dnp-modes-card',
              children: h(React.Fragment, null,
                // 1.9.0：没有 NPU 就把 flm / amd-hybrid 两个框架藏掉（用户要求：默认不显示跑不起来的框架）。
                // 1.9.15：扩展为**按能力统一隐藏**——没 N 卡藏 CUDA、没 A 卡藏 ROCm，提示文案
                // 要把「藏了哪些、为什么」一次说清，并给一个统一的"仍然显示"出口。
                // 1.9.48：「仍然显示」这个出口**只对硬件不适用的情况开放**。
                //   未安装的框架不该有出口——装了它自然会出现，给个「强制显示」按钮
                //   只会让人显示出一个点了也跑不了的选项（那正是用户这次要求消除的）。
                hiddenFrames.length
                  ? h('div', { className: 'nui-row is-stack', 'data-testid': 'dnp-npu-hidden-hint' },
                    h('div', { className: 'nui-row-main' },
                      h('div', { className: 'nui-row-note' }, hiddenFrameHint)),
                    hiddenByHardware.length
                      ? h('div', { className: 'nui-row-ctl' },
                        h(Btn, {
                          label: '仍然显示这些框架', kind: 'ghost', small: true, 'data-testid': 'dnp-npu-reveal',
                          disabled: busy,
                          onClick: () => {
                            setNpuRevealed(true)
                            // 1.9.45：同步写 ref 镜像，否则轮询的旧闭包仍读 false，
                            // 下一次 absorb 会把用户选回的 flm 又收敛成 vulkan。
                            gate.current.revealed = true
                            // 原来选的框架被藏掉了：把那个选择还原进草稿（仍只改草稿、不写盘）。
                            const keep = savedNpuPref || (hiddenFrames.indexOf(String(draft.selected || '')) >= 0 ? draft.selected : '')
                            if (keep) setDraft((d) => ({ ...d, selected: keep }))
                          },
                        }))
                      : null)
                  : null,
                // 用户明确说过：无 NPU 时"默认隐藏"就够，但也允许他显式要求显示出来看看。
                // 点了「仍然显示」之后说明一下：这些框架在本机跑不起来，只是给用户看。
                // 1.9.48：这条提示只对「硬件不适用」有意义——未安装的框架不给这个出口，
                // 所以仅当确实有硬件原因被隐藏时才说明。
                revealAllFrames && hiddenByHardware.length
                  ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-npu-reveal-hint' },
                    '已按你的要求显示全部框架：被隐藏的那些在本机缺少对应硬件，启动会失败。')
                  : null,
                h('div', { className: 'dnp-modes', role: 'radiogroup', 'aria-label': '推理框架' },
                  visibleModes.map((m) => {
                    const info = optionOf(inference, m.id)
                    const hint = m.id === 'amd-hybrid'
                      ? (oga.ready === true ? 'OGA 环境探测通过' : '需要配置 OGA 环境')
                      : info.available === true ? '可用' : info.installed ? '已安装，切换时校验设备' : '未检测到运行时'
                    // 无 NPU 但用户点了显示：仍然可选中（不夺权），但标出「无 NPU」让他知道跑不起来
                    const noNpu = !npuPresent && NPU_FRAMEWORKS.indexOf(m.id) >= 0
                    return h('label', { className: 'dnp-mode', key: m.id, 'data-selected': draft.selected === m.id, 'data-testid': 'dnp-mode-' + m.id },
                      h('input', {
                        type: 'radio', name: 'dnp-backend', value: m.id,
                        checked: draft.selected === m.id, disabled: busy,
                        /**
                         * 1.9.45：点框架**立刻弹窗确认**，不再只是改草稿等用户去找
                         * 那个不显眼的「保存并切换」。确认 → 写配置切换；取消 → 什么都不变。
                         */
                        onChange: () => requestSwitch(m.id),
                      }),
                      h('span', { className: 'dnp-mode-main' },
                        h('span', { className: 'dnp-mode-title' }, m.label,
                          h(Tag, { tone: 'neutral' }, m.device),
                          noNpu ? h(Tag, { tone: 'warn' }, '无 NPU') : null),
                        h('span', { className: 'dnp-mode-desc' }, draft.selected === m.id ? m.desc : hint)))
                  })),
                // 1.9.0：草稿被收敛过（原来存的是 NPU 框架、但本机没 NPU）——说清楚"只改了草稿、
                // 配置没动"，并保留原来的提示文案机制（不静默改配置，也不假装用户自己换的）。
                savedNpuPref
                  ? h(Note, {
                    tone: 'warn',
                    title: '已保存的框架是「' + (modeOf(savedNpuPref) || { label: savedNpuPref }).label + '」，但本机没有 NPU',
                    testid: 'dnp-npu-pref-converged',
                    children: '该框架已隐藏，草稿已暂时收敛到「' + (modeOf(NPU_FALLBACK_MODE) || { label: NPU_FALLBACK_MODE }).label +
                      '」；配置一个字都没改，点「确认切换」或「启动推理」才会写盘。要保留原来的选择，点上面的「仍然显示 NPU 框架」。',
                  })
                  : null,
                // 无 NPU 且用户仍选了被隐藏的框架（点了"仍然显示"后选的）：明确劝退，不夺权
                selected && !npuPresent && NPU_FRAMEWORKS.indexOf(selected.id) >= 0
                  ? h('p', { className: 'dnp-reason', 'data-testid': 'dnp-npu-selected-warning' },
                    '本机没有 NPU：「' + selected.label + '」即使选中也启动不了（插件会直接报错），请改选一个 GPU 框架。')
                  : null,
                /**
                 * 1.9.25：**删掉这里的「GGUF 模型」下拉**（用户图 2 指的那个）。
                 *
                 * 用户反馈：「这个卡片下的 GGUF 模型选择可以一栏可以删掉了」。
                 *
                 * 为什么该删：模型选择已经在**模型调用表**里了，而且那张表
                 * 才是真正的入口——它为每个模型分配调用名、标出状态、支持多模型。
                 * 这里再来一个下拉，等于同一个配置有两个入口：
                 *   - 在这改 → 只影响「启动用哪个模型」（pinned）
                 *   - 在调用表改 → 影响槽位
                 * 两个入口写的是不同字段，用户看不出区别，只觉得"改了没生效"。
                 *
                 * 现在模型一律在调用表里管；这张卡只负责「选推理框架」。
                 * `pinned` 仍由调用表里那一行的主槽位承载，不再靠这个下拉。
                 */
                // 给用户一条明确指路，避免「模型没了」的困惑
                draft.selected
                  ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-model-moved-hint' },
                    '模型统一在「模型调用表」里管理：为每个模型设置调用名、查看加载状态。')
                  : null,
                draft.selected === 'amd-hybrid'
                  ? h(Note, {
                    tone: oga.ready === true ? 'ok' : 'warn',
                    title: oga.ready === true ? 'OGA 环境探测通过' : 'OGA 环境尚未就绪',
                    testid: 'dnp-oga-guide',
                    children: h(React.Fragment, null,
                      h('div', null, oga.reason || '请配置 Python 解释器、AMD SDK 根目录与匹配的 hybrid ONNX 模型包。'),
                      h('div', { className: 'nui-mono dnp-sect-gap' }, '模型目录：' + (((c.oga || {}).modelDir) || '未配置')),
                      // 红框位置：一键部署。只做能自动化的部分（Python 3.12 → venv → AMD wheel → 探测 → 回填），
                      // AMD SDK 与 hybrid 模型包必须人工准备，进度面板里以「还差人工步骤」明示，不谎报成功。
                      h('div', { className: 'dnp-actions' },
                        h(Btn, { label: '配置 OGA 环境', kind: 'secondary', small: true, onClick: () => goto('settings'), disabled: busy }),
                        confirming === 'ogaDeploy'
                          ? h('span', { className: 'dnp-confirm' }, '确认一键部署？会联网下载/安装 Python 3.12，并在数据目录建 venv、装 AMD OGA wheel；不改动系统 Python。',
                            h(Btn, {
                              label: '确认部署', kind: 'primary', small: true, 'data-testid': 'dnp-oga-deploy-confirm',
                              disabled: busy || conflict || setupRunning,
                              onClick: () => {
                                setConfirming('')
                                // pythonAutoInstall：确认文案承诺了「缺 3.12 时自动装到数据目录」，
                                // 这里必须真的带上，否则就是一键部署里唯一说一套做一套的地方。
                                post('oga/setup/start', { pythonAutoInstall: true }, '一键部署 OGA 环境', (d) => { if (d) absorb({ ogaSetup: d }, true) })
                              },
                            }),
                            h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                          : h(Btn, {
                            label: setupRunning ? '部署中…' : (setup.status === 'idle' ? '一键部署 OGA 环境' : '重新部署 OGA 环境'),
                            kind: 'primary', small: true, 'data-testid': 'dnp-oga-deploy',
                            disabled: busy || conflict || setupRunning,
                            onClick: () => setConfirming('ogaDeploy'),
                          })),
                      renderOgaSetup()),
                  })
                  : null,
                selected && option.reason && draft.selected !== 'amd-hybrid'
                  ? h('p', { className: 'nui-row-note' }, '运行时：' + option.reason)
                  : null,
                /**
                 * 1.9.45：**删掉「保存并切换」按钮**。
                 *
                 * 用户原话：「点击框架立刻弹窗确认是否切换，确认就切，取消就不切。
                 * 而不是给一个选择表单保存切换按钮还非常不显眼。」
                 *
                 * 原来这个按钮有两个毛病：
                 *   1. 它是「选了」和「切了」之间的第二道门槛，但长得像次要操作（secondary），
                 *      用户选完框架后很容易以为已经生效，实际配置一个字都没写；
                 *   2. 它下面还有一行小字解释「只写配置、不加载模型」——需要一行注解才能
                 *      说清自己干什么的按钮，本身就是设计问题。
                 *
                 * 现在点框架即弹窗，弹窗里同时说明「只写配置、不加载模型」，
                 * 信息在**需要它的那一刻**出现，不用常驻一行小字。
                 */
                h('p', { className: 'nui-row-note', 'data-testid': 'dnp-mode-switch-hint' },
                  selected
                    ? '点击上方框架会先确认再切换。切换只写配置、不加载模型；要真正加载，请点上方的「启动推理」。'
                    : '请先在上方选择一个推理框架，确认后切换。'),
                // 1.9.16：删掉「用此模式启动」。用户明确要求「保存并切换与用此模式启动保留保存，
                // 去掉用此模式启动按钮」——启动入口在上方运行卡里已经有主按钮（「启动推理」/
                // 「按当前选择重启」），这里再放一个完全是重复，还让两个按钮的语义差别
                //（一个只写配置、一个等模型就绪）需要额外一行文案解释，属于自找麻烦。
                //
                // 1.9.45：原来这里还有一行「「保存并切换」只写配置、不加载模型；要真正跑起来
                // 点上方的「启动推理」」。现在按钮没了（见上面 dnp-mode-switch-hint 的说明），
                // 这句话随按钮一起删掉——否则会出现「注释一个已经不存在的按钮」的悬空文案。
                )}
          )),
          ),
          )
        )
      }

      /* ══════════════════════════════════════════════════════════════════
         dsh-npu · 2.0 清晰界面：概览
         先回答「现在能不能用、该怎么点」，再让用户按需展开细节。
         第一屏只放服务状态、主操作、模型列表；框架/硬件/遥测默认收起。
         ══════════════════════════════════════════════════════════════════ */
      function renderHomeV2() {
        const savedMode = modeOf(c.backendPref)
        const viewTitle = !state ? '正在读取本地推理状态'
          : view.key === 'running' ? '已有 ' + slotReadyCount + ' 个模型可用'
            : view.key === 'warm' ? '推理引擎已启动，等待模型加载'
              : view.key === 'starting' ? '正在启动推理服务'
                : view.key === 'switching' ? '正在切换运行框架'
                  : view.key === 'stopping' ? '正在停止推理服务'
                    : view.key === 'error' ? '最近一次推理请求失败'
                      : '本地模型尚未启动'
        const viewDetail = !state
          ? '首次打开需要枚举本机硬件与模型，几秒后会自动更新。'
          : view.key === 'running'
            ? (slotReadyCount ? '已有 ' + slotReadyCount + ' 个模型就绪，可以通过下方地址调用。' : '推理服务已就绪。')
            : view.key === 'warm'
              ? '当前还没有已加载的模型。首次请求会自动加载；也可以点下方按钮，一次把其余模型加载到当前引擎（大模型可能需要数十秒）。'
              : view.key === 'starting'
                ? '正在准备本次启动，首次加载通常需要 30–90 秒；期间按钮会保持禁用。'
                : view.key === 'switching'
                  ? '配置切换完成后，新的框架会接管后续请求。'
                  : view.key === 'stopping'
                    ? '正在关闭推理引擎，请稍候。'
                    : view.key === 'error'
                      ? '上面的状态里有服务端返回的原因；也可以到诊断页查看日志，或稍后刷新状态。'
                      : (slots.length
                        ? '点击「启动推理」后，模型会按需加载，并通过下面的地址提供兼容 OpenAI 的接口。'
                        : '还没有配置模型。先到「模型」页添加一个模型，再回来启动。')
        const canStop = slots.some((x) => x && (x.ready || x.pid)) || view.key === 'running' || view.key === 'warm'
        const notReady = slots.filter((x) => x && x.ready !== true && x.enabled !== false)
        const hasActivity = !!pending || !state || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
        const liveNow = view.live || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
        const startLabel = pending === '启动推理' ? '启动中…' : (canStop ? '启动其余模型' : '启动推理')
        const shotFrame = savedMode ? savedMode.label : '未选择'
        const slotNodes = slots.map((x) => {
          const cfgSlot = (c.slots || []).find((sl) => sl && sl.id === x.id)
          const cur = x.keepLoaded !== undefined ? x.keepLoaded === true : !!(cfgSlot && cfgSlot.keepLoaded)
          const pinLabel = '常驻 ' + x.id
          const slotName = modelLeaf(x.model) || modelLeaf(cfgSlot && cfgSlot.model) || String(x.id || '')
          const slotRole = String(x.role || (cfgSlot && cfgSlot.role) || '').trim()
          const frameShort = (modeOf(x.backend) || {}).short || String(x.backend || '—')
          const readableRole = slotRole ? roleLabelOf(slotRole) : ''
          const isSlotBusy = !!(x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0)
          const slotTitle = [slotName, slotStateText(x)
            , x.port ? '端口 ' + x.port : ''
            , x.pid ? 'pid ' + x.pid : ''
            , x.device ? ('实际 ' + (x.device.deviceId || x.device.deviceName || '未知设备')) : ''
          ].filter(Boolean).join(' · ')
          return h('div', { className: 'dnp-slot' + ((Number(x.busy) || 0) > 0 ? ' is-busy' : ''), key: x.id, role: 'listitem', 'data-testid': 'dnp-slot-' + x.id, title: slotTitle, 'data-busy': isSlotBusy ? '1' : undefined, 'aria-busy': isSlotBusy ? 'true' : undefined },
            h(Dot, { tone: slotTone(x), live: slotTone(x) === 'ok' }),
            h('span', { className: 'dnp-slot-name', title: String(x.model || slotName) + ' · ' + slotStateText(x) },
              slotRole ? h('span', { className: 'dnp-slot-role', 'data-testid': 'dnp-slot-role-' + x.id }, readableRole) : null,
              h('span', { className: 'dnp-slot-name-text' }, slotName),
              h('span', { className: 'dnp-slot-state-inline' }, ' · ' + slotStateText(x))),
            x.port ? h('span', { className: 'nui-mono dnp-slot-secondary dnp-slot-conn' }, ':' + x.port) : null,
            x.pid ? h('span', { className: 'nui-mono dnp-slot-secondary dnp-slot-conn' }, 'pid ' + x.pid) : null,
            x.via === 'router'
              ? h(Tag, {
                tone: 'neutral', 'data-testid': 'dnp-slot-shared-' + x.id,
                title: '与同框架的其它槽位共用同一个 router 进程（端口 ' + (x.port || '—') + '）：模型按需加载，互不影响；但停止这个进程会一起卸载',
              }, '共享')
              : null,
            x.busy ? h(Tag, { tone: 'info' }, '处理中 ' + x.busy) : null,
            x.device ? h('span', { className: 'dnp-slot-secondary', 'data-testid': 'dnp-slot-device-wrap-' + x.id },
              h(Tag, { tone: x.device.onGpu === false ? 'warn' : 'neutral', 'data-testid': 'dnp-slot-device-' + x.id },
                '实际 ' + (x.device.deviceId || x.device.deviceName || '未知设备') + (x.device.onGpu === false ? '（CPU）' : ''))) : null,
            h('span', { className: 'dnp-slot-frame', 'data-testid': 'dnp-slot-frame-' + x.id, title: String(x.backend || '') }, frameShort),
            h('span', { className: 'dnp-slot-pin' },
              h(Btn, {
                label: pending === pinLabel ? '处理中…' : (cur ? '常驻 ON' : '常驻 OFF'),
                kind: cur ? 'secondary' : 'ghost',
                small: true,
                'aria-pressed': cur,
                'data-testid': 'dnp-slot-pin-' + x.id,
                title: cur ? '该槽位空闲时不再被回收；点一下取消常驻' : '设为常驻：这个槽位空闲时不会被回收',
                disabled: busy || conflict || slotBusy,
                onClick: () => post('slot/keep', { id: x.id, on: !cur }, pinLabel, () => refresh()),
              })))
        })

        return h('div', { className: 'dnp-screen', 'data-screen': 'home' },
          h('section', { className: 'dnp-hero-card', 'data-testid': 'dnp-start-card', 'aria-label': '推理服务状态', 'aria-busy': hasActivity ? 'true' : undefined },
            h('div', { className: 'dnp-hero' },
              hasActivity ? h('div', { className: 'dnp-activity', role: 'progressbar', 'aria-label': pending ? ('正在处理：' + pending) : viewTitle }, h('i', null)) : null,
              h('div', { className: 'dnp-hero-top' },
                h('span', { className: 'dnp-status-pill', 'data-tone': view.tone || 'idle', 'data-testid': 'dnp-status-pill' },
                  h(Dot, { tone: view.tone, live: liveNow }),
                  h('span', { 'data-testid': 'dnp-status-text', role: 'status', 'aria-live': 'polite' }, view.text)),
                h(StageLamp, { stage: view.stage })),
              h('h2', { className: 'dnp-hero-title' }, viewTitle),
              h('p', { className: 'dnp-hero-desc' }, viewDetail),
              h('div', { className: 'dnp-actions dnp-hero-actions' },
                (() => {
                  if (canStop) {
                    return h(React.Fragment, null,
                      h(Btn, {
                        label: pending === '停止推理' ? '停止中…' : '停止服务',
                        kind: notReady.length ? 'secondary' : 'primary', icon: 'stop', 'data-testid': 'dnp-stop-btn',
                        disabled: !!stopBlockReason || busy || conflict,
                        onClick: stopRuntime,
                      }),
                      notReady.length
                        ? h(Btn, {
                          label: '加载其余 ' + notReady.length + ' 个模型', kind: 'primary', icon: 'play', 'data-testid': 'dnp-start-more',
                          title: '还有 ' + notReady.length + ' 个模型尚未加载：' + notReady.map((x) => x.role || x.id).join('、')
                            + '。点击会立即把它们全部加载到当前引擎；大模型可能需要数十秒。',
                          disabled: !!startBlockReason || busy || conflict,
                          onClick: () => startSelected('button'),
                        })
                        : null)
                  }
                  return h(Btn, {
                    label: startLabel, kind: 'primary', icon: 'play', 'data-testid': 'dnp-start-btn',
                    disabled: !!startBlockReason || busy || conflict, loading: pending === '启动推理',
                    onClick: () => startSelected('button'),
                  })
                })(),
                h(Btn, {
                  label: '刷新状态', kind: 'ghost', small: true, icon: 'refresh',
                  'data-testid': 'dnp-refresh-btn', disabled: busy, onClick: () => refresh(true),
                })),
              startBlockReason && !(busy && pending === '启动推理')
                ? h('p', { className: 'dnp-reason', 'data-testid': 'dnp-start-reason' }, '启动按钮不可用：' + startBlockReason)
                : null,
              state && !startBlockReason && stopBlockReason && !slots.some((x) => x && x.ready)
                ? h('p', { className: 'dnp-reason' }, '启动后接入地址即可用于 OpenAI 兼容客户端。')
                : null,
              renderAddressRow('dnp-api-url'),
              h('div', { className: 'dnp-hero-facts' },
                h('div', { className: 'dnp-fact' },
                  h('span', { className: 'dnp-fact-label' }, '已保存框架：'),
                  h('span', { className: 'dnp-fact-value' }, shotFrame)),
                h('div', { className: 'dnp-fact' },
                  h('span', { className: 'dnp-fact-label' }, '按需启动：'),
                  h('span', { className: 'dnp-fact-value' }, rt.runtimeEnabled ? '允许' : '已关闭')),
                ))),
          h('section', { 'aria-labelledby': 'dnp-home-models-title' },
            h('div', { className: 'dnp-section-head' },
              h('div', { className: 'dnp-section-heading' },
                h('h3', { className: 'dnp-section-title', id: 'dnp-home-models-title' }, '模型'),
                h('span', { className: 'dnp-section-meta' }, slotReadyCount + ' / ' + slots.length + ' 个已就绪',
                slots.length && slotReadyCount < slots.length ? h('span', { className: 'dnp-section-hint' }, ' 「未加载」的模型会在首次调用时自动加载') : null)),
              slots.length ? h(Btn, {
                label: '管理模型', kind: 'ghost', small: true, 'data-testid': 'dnp-home-manage-models',
                onClick: () => goto('models'),
              }) : null),
            slots.length
              ? h('div', { className: 'dnp-slot-grid', role: 'list', 'aria-label': '已配置的模型' }, slotNodes)
              : h('div', { className: 'dnp-empty is-box' },
                '还没有已配置的模型。先在「模型」页添加模型。',
                h('div', { className: 'dnp-actions', style: { justifyContent: 'center' } },
                  h(Btn, { label: '去模型页', kind: 'secondary', icon: 'plus', onClick: () => goto('models') })))),
          h('div', { className: 'dnp-details-stack' },
            h('details', { className: 'dnp-advanced', 'data-testid': 'dnp-framework-disclosure' },
              h('summary', { className: 'dnp-advanced-summary' },
                h('span', { className: 'dnp-advanced-title' }, '运行框架与硬件'),
                h('span', { className: 'dnp-advanced-caption' }, (savedMode ? savedMode.label : '未选择框架') + ' · 点击展开切换'),
                h('span', { className: 'dnp-advanced-caret', 'aria-hidden': 'true' })),
              h('div', { className: 'dnp-advanced-body' },
                h(Card, {
                  title: '推理框架 · ' + visibleModes.length + ' 选一',
                  side: selectionDirty ? h(Tag, { tone: 'warn' }, '未保存') : null,
                  testid: 'dnp-modes-card',
                  children: h(React.Fragment, null,
                    hiddenFrames.length
                      ? h('div', { className: 'nui-row is-stack', 'data-testid': 'dnp-npu-hidden-hint' },
                        h('div', { className: 'nui-row-main' },
                          h('div', { className: 'nui-row-note' }, hiddenFrameHint)),
                        hiddenByHardware.length
                          ? h('div', { className: 'nui-row-ctl' },
                            h(Btn, {
                              label: '仍然显示这些框架', kind: 'ghost', small: true, 'data-testid': 'dnp-npu-reveal',
                              disabled: busy,
                              onClick: () => {
                                setNpuRevealed(true)
                                gate.current.revealed = true
                                const keep = savedNpuPref || (hiddenFrames.indexOf(String(draft.selected || '')) >= 0 ? draft.selected : '')
                                if (keep) setDraft((d) => ({ ...d, selected: keep }))
                              },
                            }))
                          : null)
                      : null,
                    revealAllFrames && hiddenByHardware.length
                      ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-npu-reveal-hint' },
                        '已按你的要求显示全部框架：被隐藏的那些在本机缺少对应硬件，启动会失败。')
                      : null,
                    h('div', { className: 'dnp-modes', role: 'radiogroup', 'aria-label': '推理框架' },
                      visibleModes.map((m) => {
                        const info = optionOf(inference, m.id)
                        const hint = m.id === 'amd-hybrid'
                          ? (oga.ready === true ? 'OGA 环境探测通过' : '需要配置 OGA 环境')
                          : info.available === true ? '可用' : info.installed ? '已安装，切换时校验设备' : '未检测到运行时'
                        const noNpu = !npuPresent && NPU_FRAMEWORKS.indexOf(m.id) >= 0
                        return h('label', { className: 'dnp-mode', key: m.id, 'data-selected': draft.selected === m.id, 'data-testid': 'dnp-mode-' + m.id },
                          h('input', {
                            type: 'radio', name: 'dnp-backend', value: m.id,
                            checked: draft.selected === m.id, disabled: busy,
                            onChange: () => requestSwitch(m.id),
                          }),
                          h('span', { className: 'dnp-mode-main' },
                            h('span', { className: 'dnp-mode-title' }, m.label,
                              h(Tag, { tone: 'neutral' }, m.device),
                              noNpu ? h(Tag, { tone: 'warn' }, '无 NPU') : null),
                            h('span', { className: 'dnp-mode-desc' }, draft.selected === m.id ? m.desc : hint)))
                      })),
                    savedNpuPref
                      ? h(Note, {
                        tone: 'warn',
                        title: '已保存的框架是「' + (modeOf(savedNpuPref) || { label: savedNpuPref }).label + '」，但本机没有 NPU',
                        testid: 'dnp-npu-pref-converged',
                        children: '该框架已隐藏，草稿已暂时收敛到「' + (modeOf(NPU_FALLBACK_MODE) || { label: NPU_FALLBACK_MODE }).label +
                          '」；配置一个字都没改，点「确认切换」或「启动推理」才会写盘。要保留原来的选择，点上面的「仍然显示这些框架」。',
                      })
                      : null,
                    selected && !npuPresent && NPU_FRAMEWORKS.indexOf(selected.id) >= 0
                      ? h('p', { className: 'dnp-reason', 'data-testid': 'dnp-npu-selected-warning' },
                        '本机没有 NPU：「' + selected.label + '」即使选中也启动不了（插件会直接报错），请改选一个 GPU 框架。')
                      : null,
                    draft.selected
                      ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-model-moved-hint' },
                        '模型统一在「模型调用表」里管理：为每个模型设置调用名、查看加载状态。')
                      : null,
                    draft.selected === 'amd-hybrid'
                      ? h(Note, {
                        tone: oga.ready === true ? 'ok' : 'warn',
                        title: oga.ready === true ? 'OGA 环境探测通过' : 'OGA 环境尚未就绪',
                        testid: 'dnp-oga-guide',
                        children: h(React.Fragment, null,
                          h('div', null, oga.reason || '请配置 Python 解释器、AMD SDK 根目录与匹配的 hybrid ONNX 模型包。'),
                          h('div', { className: 'nui-mono dnp-sect-gap' }, '模型目录：' + (((c.oga || {}).modelDir) || '未配置')),
                          h('div', { className: 'dnp-actions' },
                            h(Btn, { label: '配置 OGA 环境', kind: 'secondary', small: true, onClick: () => goto('settings'), disabled: busy }),
                            confirming === 'ogaDeploy'
                              ? h('span', { className: 'dnp-confirm' }, '确认一键部署？会联网下载/安装 Python 3.12，并在数据目录建 venv、装 AMD OGA wheel；不改动系统 Python。',
                                h(Btn, {
                                  label: '确认部署', kind: 'primary', small: true, 'data-testid': 'dnp-oga-deploy-confirm',
                                  disabled: busy || conflict || setupRunning,
                                  onClick: () => {
                                    setConfirming('')
                                    post('oga/setup/start', { pythonAutoInstall: true }, '一键部署 OGA 环境', (d) => { if (d) absorb({ ogaSetup: d }, true) })
                                  },
                                }),
                                h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                              : h(Btn, {
                                label: setupRunning ? '部署中…' : (setup.status === 'idle' ? '一键部署 OGA 环境' : '重新部署 OGA 环境'),
                                kind: 'primary', small: true, 'data-testid': 'dnp-oga-deploy',
                                disabled: busy || conflict || setupRunning,
                                onClick: () => setConfirming('ogaDeploy'),
                              })),
                          renderOgaSetup()),
                      })
                      : null,
                    selected && option.reason && draft.selected !== 'amd-hybrid'
                      ? h('p', { className: 'nui-row-note' }, '运行时：' + option.reason)
                      : null,
                    h('p', { className: 'nui-row-note', 'data-testid': 'dnp-mode-switch-hint' },
                      selected
                        ? '点击上方框架会先确认再切换。切换只写配置、不加载模型；要真正加载，请点上方的「启动推理」。'
                        : '请先在上方选择一个推理框架，确认后切换。'))}),
                h(Card, {
                  title: '引擎与硬件',
                  side: h('span', { className: 'nui-caption' }, backends.chosen ? ('当前选路：' + (backends.chosen.label || backends.chosen.id)) : '尚未完成硬件选路'),
                  testid: 'dnp-engines-card',
                  children: h(React.Fragment, null,
                    h('div', { className: 'dnp-grid2' },
                      h('div', { className: 'nui-row' },
                        h('div', { className: 'nui-row-main' },
                          h('div', { className: 'nui-row-title' }, 'NPU', h(Tag, { tone: hardwareTone(health, 'npu', backends) }, hardwareTagText(health, 'npu', backends))),
                          h('div', { className: 'nui-row-desc' }, hardwareDetail(health, 'npu', backends) || '未探测到 NPU'))),
                      h('div', { className: 'nui-row' },
                        h('div', { className: 'nui-row-main' },
                          h('div', { className: 'nui-row-title' }, 'GPU',
                            h(Tag, { tone: hardwareTone(health, 'gpu', backends) }, hardwareTagText(health, 'gpu', backends)),
                            gpuRealCount ? h(Tag, { tone: 'neutral' }, gpuRealCount + ' 张') : null),
                          h('div', { className: 'nui-row-desc' }, gpuRealCount ? '每张卡一行见下；混合厂商时一次推理只用其中一张' : '未探测到 GPU')))),
                    renderGpuRows(),
                    h('div', { className: 'nui-rows', 'data-testid': 'dnp-engine-rows' },
                      engineRows.map(({ mode, info }) => h(Row, {
                        key: mode.id,
                        title: mode.label,
                        tags: h(React.Fragment, null,
                          h(Tag, { tone: 'neutral' }, mode.device),
                          info.available === true ? h(Tag, { tone: 'ok' }, '可用') : info.installed ? h(Tag, { tone: 'warn' }, '已安装未验证') : h(Tag, { tone: 'neutral' }, '未安装')),
                        desc: info.reason || (info.available ? '运行库已找到' : '尚未配置或安装该运行时'),
                        ctl: mode.id === 'amd-hybrid'
                          ? h(Btn, { label: '查看 OGA 设置', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy })
                          : h(Btn, { label: '配置路径', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy }),
                      }))))}))),
            h('details', { className: 'dnp-advanced', 'data-testid': 'dnp-telemetry-disclosure' },
              h('summary', { className: 'dnp-advanced-summary' },
                h('span', { className: 'dnp-advanced-title' }, '性能与遥测'),
                h('span', { className: 'dnp-advanced-caption' }, view.key === 'running' || view.key === 'warm' ? '实时采样 · 默认收起' : '服务启动后可看实时曲线'),
                h('span', { className: 'dnp-advanced-caret', 'aria-hidden': 'true' })),
              h('div', { className: 'dnp-advanced-body' },
                h(ConsoleCard, {
                  view, slots, c, rt,
                  backendId: inference.selected || c.backendPref,
                })))))
      }


      /* 1.9.115：自检与运行详情独立成「诊断」模块（原来埋在启动页最下面）。 */
      function renderDiag() {
        return h(React.Fragment, null,
          h('div', { className: 'nui-cols', 'data-layout': 'diag' },
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '自检',
              side: h(React.Fragment, null,
                h('span', { className: 'nui-caption', 'data-testid': 'dnp-health-summary' },
                  health.total
                    ? (health.bad.length
                      ? health.total + ' 项 · ' + health.bad.length + ' 项需注意'
                      // 1.9.12：全绿但有跳过项时，如实说明「N 项不适用」，
                      // 否则用户会以为自检只查了这么几项。
                      : health.total + ' 项 · 全部正常' + (health.skipped.length ? '（' + health.skipped.length + ' 项不适用）' : ''))
                    : '尚未返回自检结果'),
                h(Btn, {
                  label: pending === '重新探测' ? '探测中…' : '重新探测', kind: 'ghost', small: true, icon: 'refresh',
                  'data-testid': 'dnp-health-refresh', disabled: busy || conflict,
                  onClick: () => post('health/refresh', {}, '重新探测', (data) => {
                    if (data && Array.isArray(data.items)) absorb({ health: { items: data.items, generatedAt: data.generatedAt, ok: data.ok } }, true)
                  }),
                })),
              testid: 'dnp-health-card',
              children: health.total
                ? h(React.Fragment, null,
                  health.bad.length
                    ? h('div', { className: 'nui-rows', 'data-testid': 'dnp-health-issues' }, health.bad.map((item) => h(Row, {
                      key: item.id,
                      title: h(React.Fragment, null, h(Dot, { tone: healthTone(item.state) }), item.label || item.id,
                        h(Tag, { tone: healthTone(item.state) }, item.state === 'fail' ? '失败' : item.state === 'warn' ? '注意' : '待确认')),
                      desc: item.detail || '',
                      ctl: item.fix && item.fix.suffix === 'health/refresh'
                        ? h(Btn, {
                          label: item.fix.label || '修复', kind: 'secondary', small: true, 'data-testid': 'dnp-health-fix-' + item.id,
                          disabled: busy || conflict, onClick: () => runHealthFix(item),
                        })
                        : item.go
                          ? h(Btn, { label: item.goLabel || '查看', kind: 'ghost', small: true, onClick: () => goto(item.go), disabled: busy })
                          : h(Btn, { label: '查看设置', kind: 'ghost', small: true, onClick: () => goto('settings'), disabled: busy }),
                    })))
                    : h('p', { className: 'nui-row-desc', 'data-testid': 'dnp-health-all-ok' }, '全部 ' + health.total + ' 项自检通过：' + (health.at ? '生成于 ' + clockText(Date.parse(health.at)) : '刚探测')),
                  h('details', { className: 'dnp-fold', 'data-testid': 'dnp-health-all' },
                    h('summary', null, '展开全部 ' + health.total + ' 项自检'),
                    h('div', { className: 'nui-rows' }, health.items.map((item) => h(Row, {
                      key: item.id,
                      title: h(React.Fragment, null, h(Dot, { tone: healthTone(item.state) }), item.label || item.id),
                      desc: item.detail || '',
                      ctl: h(Tag, { tone: healthTone(item.state) }, item.state || '未知'),
                    })))))
                : h('p', { className: 'nui-row-desc' }, '后端尚未返回自检结果。')
            })),
          h('div', { className: 'nui-sect' },
            h('details', {
              className: 'nui-card dnp-details', 'data-testid': 'dnp-details',
              /* 1.9.115：诊断模块里默认展开——这里是它的主内容，不是启动页的可选折叠项。 */
              open: diagOpen,
              onToggle: (e) => {
                const next = !!(e.target && e.target.open)
                if (next !== diagOpen) setDiagOpen(next)
                if (next && !diagnostics && !busy) loadDetails()
              },
            },
              h('summary', { className: 'nui-card-head', 'data-testid': 'dnp-details-summary' },
                h(Icon, { name: 'clock' }), '运行详情',
                h('span', { className: 'nui-caption' }, '诊断行 · 诊断信息 · 最近日志'),
                h('span', { className: 'dnp-chev', 'aria-hidden': 'true' })),
              h('div', { className: 'dnp-details-body' },
                h('div', { className: 'dnp-kv', 'data-testid': 'dnp-diag-row' },
                  h('span', null, '最近刷新'),
                  h('span', { className: 'nui-mono' }, gate.current.lastRead ? clockText(gate.current.lastRead) : '—'),
                  h('span', { 'aria-hidden': 'true' }, '·'),
                  h('span', null, '状态来源'),
                  h('span', { className: 'nui-mono' }, s.runtime ? 'runtime.slots' : s.status ? 'status.slots' : '未返回'),
                  h('span', { 'aria-hidden': 'true' }, '·'),
                  h('span', null, '槽位'),
                  h('span', { className: 'nui-mono' }, slots.length ? slots.map((x) => x.id + ':' + (x.starting ? 'starting' : slotLoadState(x) === 'loading' ? 'loading' : x.ready ? 'ready' : slotLoadState(x) === 'unloaded' ? 'unloaded' : x.running ? 'running' : 'off')).join(' ') : '无'),
                ),
                gate.current.events && gate.current.events.length
                  ? h('p', { className: 'nui-row-note' }, '最近事件：' + gate.current.events.map((ev) => clockText(ev.at) + ' ' + ev.text).join(' · '))
                  : h('p', { className: 'nui-row-note' }, '启动/停止确认后会在这里留下时间线，便于排查「状态不同步」。'),
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: diagnostics ? '重新读取诊断' : '读取诊断与日志', kind: 'secondary', small: true, 'data-testid': 'dnp-diag-btn', disabled: busy, onClick: loadDetails }),
                  h(Btn, {
                    label: confirming === 'evict' ? '确认强制回收？' : '强制回收槽位（slot/evict）', kind: 'ghost', small: true,
                    'data-testid': 'dnp-evict-btn', disabled: busy || conflict,
                    onClick: () => setConfirming(confirming === 'evict' ? '' : 'evict'),
                  }),
                  confirming === 'evict'
                    ? h('span', { className: 'dnp-confirm' }, '会立即停止全部推理引擎（包括共享同一 router 的其它已加载模型），未保存的请求会失败。',
                      h(Btn, { label: '确认回收', kind: 'danger', small: true, 'data-testid': 'dnp-evict-confirm', disabled: busy, onClick: () => { setConfirming(''); post('slot/evict', {}, '强制回收槽位', () => { refresh(); refreshMultiSlots() }) } }),
                      h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                    : null),
                diagnostics ? h('pre', { className: 'dnp-pre', 'data-testid': 'dnp-diag-pre' }, JSON.stringify(diagnostics, null, 2)) : null,
                logs ? h('pre', { className: 'dnp-pre', 'data-testid': 'dnp-logs-pre' }, Array.isArray(logs.lines) ? logs.lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') : JSON.stringify(logs, null, 2)) : null)),
            ),
          )
        )
      }

      function hardwareItem(health, id, backends2) {
        const item = health.items.find((x) => x && x.id === id)
        if (item) return item
        return null
      }
      function hardwareTone(health, id, backends2) {
        const item = hardwareItem(health, id, backends2)
        if (item) return healthTone(item.state)
        return 'neutral'
      }
      /**
       * 1.9.0：NPU 一栏的 Tag 文案。无 NPU 时明确写「无 NPU」（neutral，不是错误），
       * 用户一眼就知道为什么下面的 flm / OGA 没了。其余情况沿用老逻辑。
       */
      function hardwareTagText(health, id, backends2) {
        if (id === 'npu' && !npuPresent) return '无 NPU'
        const item = hardwareItem(health, id, backends2)
        if (item) return item.state === 'ok' ? '已识别' : item.state === 'fail' ? '异常' : '待确认'
        return '未探测'
      }
      function hardwareDetail(health, id, backends2) {
        // 1.9.0：无 NPU 时优先用结构化清单/自检的 detail 说明原因，都没有再给固定文案
        if (id === 'npu' && !npuPresent) {
          const hw = hardwareOf(state)
          const item = hardwareItem(health, id, backends2)
          if (hw.known && hw.npus.length === 0 && hw.available) return '本机未探测到 NPU 设备'
          if (item && item.detail) return item.detail
          return '本机未探测到 NPU 设备'
        }
        const item = hardwareItem(health, id, backends2)
        if (item && item.detail) return item.detail
        const list = (backends2.devices || []).filter((d) => d && d.kind === id)
        if (list.length) return list.map((d) => d.name || d.id).join(' · ')
        return ''
      }

      /**
       * 1.9.0：安装进度文案。只读后端给的 got/total 字节数，**不写死任何尺寸**：
       * CUDA 的包会连 cudart 一起下（体积随 Release 变），写死「约 274MB」之类会立刻过时。
       * 拿不到 total 就只显示已下载量，绝不编一个百分比。
       */
      function downloadProgressText(dl) {
        const got = Number(dl && dl.got) || 0
        const total = Number(dl && dl.total) || 0
        if (!got && !total) return '正在下载安装包…'
        const mb = (n) => (n / 1048576).toFixed(total && n / 1048576 >= 100 ? 0 : 1) + ' MB'
        if (total > 0) return '正在下载安装包：' + Math.min(100, Math.round((got / total) * 100)) + '%（' + mb(got) + ' / ' + mb(total) + '）'
        return '正在下载安装包：已下载 ' + mb(got)
      }
/**
 * 1.9.21：统一调用表（替换旧的「多模型同时推理」卡片）
 *
 * 设计要点（用户 2026-11-04 拍板）：
 *   1. **不设「单模型 / 多模型」两个模式**——后端本来就是同一套槽位，
 *      配 1 行就是单模型，配 N 行就是多模型。UI 造模式只会让用户迷惑。
 *   2. 表格第一列是「调用名」(`callAs`)，因为那是插件唯一需要知道的东西：
 *      `POST /v1/chat/completions {"model": "<callAs>", ...}`
 *   3. 用途按**端点**分档（chat / audio / embeddings），而不是把 6 个用途平铺。
 *      对话、翻译、整理、识图都走 chat 端点，只是标注不同；语音走 audio；
 *      检索走 embeddings。平铺会让人以为 6 种用途对应 6 种调用方式。
 *   4. 主槽位（`main` / `main-<backend>`）也进表格——它就是「单模型」那一行。
 */
      /**
       * 用途 → 端点的映射（1.9.27 按用户要求重排）。
       *
       * 用户原话：「分别是 工具对话、文本翻译、向量检索、多模态识别，
       * 整理和向量默认都是 embeddings」。
       *
       * 关键变化：
       *   1. 「对话」→「工具对话」：它承载插件/工具发起的对话，不给人聊天用；
       *   2. 「翻译」→「文本翻译」、「识图」→「多模态识别」，名字更准确；
       *   3. **「文本整理」从 chat 挪到 embeddings**，与「向量检索」一组。
       *      整理类任务本质是嵌入 + 重排，不该占 chat 端点。
       *
       * 这样 chat 端点只剩三个真正走 /v1/chat/completions 的用途，
       * 「按端点分档」才名副其实。
       */
      /**
       * 1.9.32：**取消「按端点分三档」的分类**（用户要求）。
       *
       * 原来的设计把用途按端点分成 chat / embeddings / audio 三档，
       * 添加模型时要先选端点再选用途。用户反馈这层分类是多余的：
       *
       *   「取消调用名分类，所有模型统一都在 /v1 下面，能避免很多调用错误，
       *     毕竟 openai 兼容格式基本都是 /v1 为止」
       *
       * 这个判断是对的。OpenAI 兼容客户端只认 `base_url` + `model` 字段，
       * 具体打到哪个 path 是客户端按 API 规范自己决定的，用户不需要
       * 在配置模型的时候关心「这个模型属于哪个端点」。
       *
       * 所以现在：**用途是一个扁平列表**，不再按端点分组；
       * 界面上只给一个统一的 `/v1` 入口，不再展示三档各自的完整路径。
       *
       * 保留 `endpointOfRole` 仅用于内部提示「这个用途的模型该走哪个 API」，
       * 不再作为 UI 的分组维度。
       */
      const ROLES = [
        { id: 'chat', label: '工具对话' },
        { id: 'translate', label: '文本翻译' },
        { id: 'vision', label: '多模态识别' },
        { id: 'organize', label: '文本整理' },
        { id: 'memory', label: '向量检索' },
        { id: 'stt', label: '语音转写' },
      ]
      /**
       * 统一的 OpenAI 兼容入口。
       *
       * `base_url` 只到 `/v1` 为止——这是 OpenAI 兼容的事实标准，
       * 各家 SDK / 插件都按这个填。具体端点由客户端调：
       *   chat        → POST /v1/chat/completions
       *   向量        → POST /v1/embeddings
       *   语音        → POST /v1/audio/transcriptions
       */
      const API_BASE_PATH = '/v1'
      /** 内部用：某个用途实际会打到哪个端点（只用于提示文案，不做 UI 分组） */
      const endpointOfRole = (role) => {
        const r = String(role || 'chat')
        if (r === 'stt') return 'audio'
        if (r === 'memory' || r === 'organize') return 'embeddings'
        return 'chat'
      }
      const roleLabelOf = (role) => {
        const hit = ROLES.find((x) => x.id === role)
        return hit ? hit.label : String(role || 'chat')
      }

      /* ── 1.9.76：任务分类（可做的事）── */

      /**
       * 任务目录里的单项（按 id 找）。
       *
       * 为什么每次现查而不是建索引：任务目录很小（16 项），而且它会随后端版本变；
       * 建一份模块级缓存就要处理失效，得不偿失。
       */
      function taskEntryOf(id) {
        const catalog = (slotsMeta && Array.isArray(slotsMeta.taskCatalog)) ? slotsMeta.taskCatalog : []
        for (const g of catalog) {
          const hit = (g.tasks || []).find((t) => t && t.id === id)
          if (hit) return hit
        }
        return null
      }
      /** 任务 id → 中文标签（后端下发的一手数据；查不到就用 id，绝不编名字） */
      function taskLabelOf(id) {
        const hit = taskEntryOf(id)
        return (hit && hit.label) || String(id || '')
      }
      /**
       * 这个 role 默认包含哪些任务。
       *
       * 数据来自后端下发的 `default_roles`（每个任务自己声明「哪些 role 默认含我」），
       * 前端**不抄**一份 ROLE_TASKS —— 那种副本一定会跟后端漂移，然后界面上
       * 就会多出一堆「其实 role 本来就承诺过」的能力胶囊。
       */
      function defaultTasksOfRole(role) {
        const r = String(role || '')
        const catalog = (slotsMeta && Array.isArray(slotsMeta.taskCatalog)) ? slotsMeta.taskCatalog : []
        const out = []
        for (const g of catalog) {
          for (const t of (g.tasks || [])) {
            if (t && Array.isArray(t.default_roles) && t.default_roles.indexOf(r) >= 0) out.push(t.id)
          }
        }
        return out
      }
      /**
       * 调用表「用途」列里的任务胶囊。
       *
       * 只列 **role 默认之外** 的任务：角色本身已经写在这一列的第一行，
       * 再把 chat/rewrite/summarize… 全部重复一遍只是噪音。
       * 没有额外能力时给一个「可做的事」小按钮——入口常在，用户才知道能改。
       */
      function renderRoleTasks(x) {
        const own = Array.isArray(x && x.tasks) ? x.tasks : []
        const roleDefault = defaultTasksOfRole(x && x.role)
        const extra = own.filter((id) => roleDefault.indexOf(id) < 0)
        const editBtn = h(Btn, {
          label: extra.length ? '改' : '加能力', kind: 'ghost', small: true,
          'data-testid': 'dnp-role-edit-' + x.id,
          disabled: busy,
          title: '调整这个模型能做的事（不影响调用名，也不改动 role）',
          onClick: () => setTaskDraft({ id: x.id, tasks: own.slice() }),
        })
        if (!extra.length) return editBtn
        return h('span', { className: 'dnp-role-extra', 'data-testid': 'dnp-role-extra-' + x.id },
          extra.map((id) => h('span', { key: id, className: 'dnp-role-pill', 'data-task': id }, taskLabelOf(id))),
          editBtn)
      }
      /**
       * 任务勾选面板（点某一行的「可做的事」后展开）。
       *
       * 交互与「常驻」一致：不做乐观更新，保存成功后由 refreshMultiSlots() 拉回新快照。
       * 传空数组 = 回到按 role 默认推导，这是撤销误勾的唯一自然操作。
       */
      function renderTaskEditor() {
        if (!taskDraft || !taskDraft.id) return null
        const catalog = (slotsMeta && Array.isArray(slotsMeta.taskCatalog)) ? slotsMeta.taskCatalog : []
        const chosen = Array.isArray(taskDraft.tasks) ? taskDraft.tasks : []
        const toggle = (id) => {
          const next = chosen.indexOf(id) >= 0 ? chosen.filter((v) => v !== id) : chosen.concat([id])
          setTaskDraft({ id: taskDraft.id, tasks: next })
        }
        return h('div', { className: 'dnp-task-editor', 'data-testid': 'dnp-task-editor' },
          h('div', { className: 'dnp-task-editor-head' },
            h('span', { className: 'nui-row-title' }, '「' + taskDraft.id + '」能做的事'),
            h('span', { className: 'nui-caption', 'data-testid': 'dnp-task-editor-count' }, '已选 ' + chosen.length + ' 项')),
          h('p', { className: 'nui-row-note' },
            '勾多了不会让模型变强，只是如实告诉其他插件/程序「可以试试这些任务」；最终能不能做好仍取决于模型本身。',
            h('br'),
            '调用名（model 字段）不受影响；一个都不勾 = 按用途默认推导。'),
          catalog.length
            ? catalog.map((g) => h('div', { className: 'dnp-task-group', key: g.id, 'data-testid': 'dnp-task-group-' + g.id },
              h('div', { className: 'dnp-task-group-head' },
                h('span', { className: 'dnp-task-group-title' }, g.label),
                g.hint ? h('span', { className: 'nui-caption' }, g.hint) : null),
              h('div', { className: 'dnp-task-chips' },
                (g.tasks || []).map((t) => {
                  const on = chosen.indexOf(t.id) >= 0
                  /**
                   * 1.9.76 修：勾选框改成**自绘方块**，不再依赖原生 <input type=checkbox>。
                   *
                   * 为什么：原生框的观感由浏览器的 color-scheme 决定，而宿主的属性可能
                   * 与 UA 控件配色**不同步**（截图里暗色模式下那个方块整块发白、勾几乎看不见）。
                   * 面板铁律第五条也写着「图标一律内联 SVG + currentColor」。
                   *
                   * 交互不变：真正的 input 还在（type=checkbox + aria-label），只是透明覆盖在
                   * 方块上——键盘、读屏、测试点按全都照旧可用。
                   */
                  return h('label', {
                    key: t.id, className: 'dnp-task-chip', 'data-on': on ? '1' : '0',
                    'data-testid': 'dnp-task-chip-' + t.id,
                    title: (t.hint || '') + (t.endpoint ? '（走 ' + t.endpoint + '）' : ''),
                  },
                    h('span', { className: 'dnp-task-box', 'aria-hidden': 'true' },
                      h(Icon, { name: on ? 'check' : 'square' })),
                    h('input', {
                      type: 'checkbox', checked: on, disabled: busy,
                      'data-testid': 'dnp-task-input-' + t.id, 'aria-label': t.label,
                      onChange: () => toggle(t.id),
                    }),
                    h('span', null, t.label))
                }))))
            : h('p', { className: 'nui-row-note' }, '（后端没有下发任务目录：老版本插件，先升级）'),
          h('div', { className: 'dnp-actions' },
            h(Btn, {
              label: '保存', kind: 'primary', 'data-testid': 'dnp-task-save',
              disabled: busy || conflict,
              onClick: () => post('slot/tasks', { id: taskDraft.id, tasks: chosen }, '保存任务分类', () => {
                setTaskDraft(null)
                refreshMultiSlots()
              }),
            }),
            h(Btn, {
              label: '按用途默认', kind: 'secondary', 'data-testid': 'dnp-task-reset',
              disabled: busy || conflict,
              title: '清空显式勾选，回到「按 role 推导」',
              onClick: () => post('slot/tasks', { id: taskDraft.id, tasks: [] }, '恢复任务默认', () => {
                setTaskDraft(null)
                refreshMultiSlots()
              }),
            }),
            h(Btn, {
              label: '取消', kind: 'ghost', 'data-testid': 'dnp-task-cancel',
              disabled: busy, onClick: () => setTaskDraft(null),
            })))
      }

      function renderCallTable() {
        const sc = state || {}
        const cfg = sc.config || {}
        const list = multiSlots || []
        // 1.9.32：不再有「先选端点」这层，用途在下拉里扁平选
        const ggufChoices = choicesFor(sc, 'llamacpp')
        /**
         * 1.9.78：strata 的模型是**自由填写的路径**，不要拿「mods 里只有一个模型」去预填：
         * 预填出来的文件名会被当成 strata 模型提交，下一关必然被 scan 拒绝。
         */
        const effModel = isStrataFramework(cfg && cfg.backendPref)
          ? String(mmDraft.model || '')
          : (mmDraft.model || (ggufChoices.length === 1 ? modelKey(ggufChoices[0]) : ''))
        const rt = runtimeOf(sc)
        const front = rt.front || ''
        const activeCount = list.filter((x) => x.onCurrentBackend && x.enabled).length
        /**
         * 1.9.29：统计「当前框架下被停用的槽位」。
         *
         * 旧版本 `inference.mjs` 的 candidate() 每次「启动推理」都会把
         * 同框架的其他 LLM 槽位强制 enabled=false（单模型时代遗留）。
         * 用户配了 4 个模型，一点启动只剩 1 个能跑，另外 3 个静默躺在配置里。
         *
         * bug 已修，但**存量数据不会自己好**。这里统计出来，给用户一个
         * 明确的「一键启用」入口，而不是让他在代码里猜。
         */
        const disabledOnBackend = list.filter((x) => x.onCurrentBackend && !x.enabled)
        const curBackend = String(cfg.backendPref || '')

        /**
         * 1.9.22：框架能力边界。
         *
         * **判定来自后端**（`/slots` 的 capabilities / currentMultiModel），这里不硬编码：
         * `flm --help` 里有没有目录模式、OGA 是不是一模型包一目录，都属于运行时事实，
         * 前端抄一份必然跟后端漂移。拿不到时保守按「单模型」处理。
         */
        const caps = Array.isArray(slotsMeta.capabilities) ? slotsMeta.capabilities : []
        const capOf = (id) => caps.find((x) => x.id === id) || null
        const curMulti = slotsMeta.currentMultiModel !== false && (capOf(curBackend) ? capOf(curBackend).multiModel : true)
        const curSlotsUsed = Number(slotsMeta.currentSlotsUsed) || 0
        /** 当前框架已满 = 单模型框架且已有 1 个槽位 */
        const curFull = !curMulti && curSlotsUsed >= 1
        const fullReason = slotsMeta.currentFullReason || (capOf(curBackend) ? capOf(curBackend).reason : '') ||
          (curMulti ? '' : '该框架一次只能加载一个模型。')

        /**
         * 1.9.24：添加区的框架**跟随启动设置**，不再单独选。
         *
         * 用户反馈：「模型调用表下的框架选择可以删掉了，因为本身就已经和
         * 启动设置同步 CUDA 了」——顶部「推理框架」和这里指的是同一个东西，
         * 两处并列既冗余又可能选出不一致的组合。
         *
         * 所以 mmDraft.backend 直接取当前启动框架（curBackend），
         * 提交时用的就是它。用户要换框架就去顶部换。
         */
        /**
         * 1.9.78 修：**一律跟随当前已保存的框架**（curBackend），不再取 mmDraft.backend。
         *
         * 原因：添加成功后 `setMmDraft({ backend: draftBackend })` 会把当时的框架写进草稿，
         * 之后用户切到别的框架（比如 Strata），这里仍返回旧框架 —— 表单显示旧框架、
         * 「添加」把模型投到旧框架上，且我上面那段「strata 用输入框」的判断也跟着错。
         * 表单本来就没有框架选择器（1.9.24 起跟随启动设置），所以直接取 curBackend 才自洽。
         */
        const draftBackend = curBackend
        /** 该框架是否支持多模型（决定按钮可用性） */
        const addBackendMulti = (() => {
          const cap = capOf(draftBackend)
          return cap ? cap.multiModel : String(draftBackend || '').startsWith('llamacpp')
        })()
        /**
         * 1.9.78 修：单模型框架「还没有槽位」时必须能加第一个。
         *
         * 旧判据只看 `!addBackendMulti`，于是 strata / flm 的「添加模型」按钮**永远**禁用；
         * 用户在面板上根本没有入口把 Strata 模型放进调用表（只能靠切换框架时的候选模型）。
         * 正确语义是「已满才不能加」：`curFull` 已经是「单模型且已有 1 个槽位」。
         */
        const addBlocked = !addBackendMulti && curFull
        const addDisabledReason = addBlocked
          ? (fullReason || (capOf(draftBackend) || {}).reason || '该框架一次只能加载一个模型，请先删掉现有槽位或换框架。')
          : ''

        /**
         * 表格行状态。用真实 runtime 数据，不估算：
         *   ready → 「已加载」（router 承载的额外标注共享），running 但没 ready → 加载中
         */
        const stateText = (x) => {
          if (!x.onCurrentBackend) return '不同框架'
          /**
           * 1.9.25：区分「已停用」的两种原因。
           *
           * 用户图 1 的现象：加了 chat 槽位，它显示「已停用」，但用户不知道为什么。
           * 真因是 `config.mjs` 的去重规则——同一个 backend + 同一个模型文件
           * 只保留第一个，后面的强制 enabled=false（防止两个进程抢同一个模型）。
           *
           * 只写「已停用」会让用户以为是自己没启用。把原因写出来。
           */
          if (!x.enabled) return x.dupOf ? '同模型已停用' : '已停用'
          /**
           * 1.9.79 修：`/slots` 一直在下发 `lastError`（1.9.30 的 patch），
           * 但面板从来没读过它 —— 加载失败的模型在调用表里永远显示绿的「已加载」，
           * 用户点到才发现 500。把最近一次失败如实标出来（成功请求会把它清空）。
           */
          if (x.lastError && Number(x.lastError.status) >= 500) {
            return '请求失败 ' + (x.lastError.status || '')
          }
          /**
           * 1.9.104：按**真实加载状态**说话。
           *
           * 旧实现 `if (x.running) return '加载中'`：router 进程活着时同组所有槽位
           * running 都是 true，于是根本没加载的模型也显示「加载中」——一直转、永远转不完。
           * 现在分别给出：模型加载中 / 未加载（下次请求时加载）/ 运行中。
           */
          if (x.starting) return '加载中'
          if (slotLoadState(x) === 'loading') return '模型加载中'
          if (x.ready) return x.via === 'router' ? '已加载 · 共享' : '已加载'
          if (slotLoadState(x) === 'unloaded') return '未加载'
          if (x.running) return '引擎运行中'
          return '未加载'
        }

        /**
         * 1.9.30：调用名是否只是「模型文件名兜底」。
         *
         * 用户实景：主槽位 `main-llamacpp-cuda` 的 alias 被写成了模型文件名主干
         * `Ling-3.0-tiny-abliterated-APEX-I-Compact`，于是调用表里显示的是一长串
         * 模型名（用户此前抱怨「调用名异常」）。而 `hasAlias` 仍然是 true——
         * alias 非空嘛——所以旧的「未设别名」标签不会出现：既没有线索，也没有
         * 一键改好的入口。
         *
         * 判定：把「调用名」（优先 alias；后端老版本 /slots 没给这个字段时退回
         * callAs）与「模型文件名去扩展名」比较，忽略大小写与路径。相等说明这个
         * 名字不是用途名，只是文件名兜底。注意**不能**用 hasAlias 判断：那只看
         * 「有没有别名」，看不出「别名就是模型名」。
         */
        const modelBaseOf = (x) => {
          const base = String((x && x.model) || '').split(/[\\/]/).pop() || ''
          return base.replace(/\.gguf$/i, '').toLowerCase()
        }
        const callNameOf = (x) => String((x && (x.alias || x.callAs)) || '').toLowerCase()
        const sameAsModel = (x) => {
          const base = modelBaseOf(x)
          return !!base && callNameOf(x) === base
        }
        /**
         * 一键改名写入的用途名。
         *
         * 后端 `renameSlot` 把这个值直接当 INI 段名和 HTTP model 字段，
         * 字符集收在 /^[A-Za-z0-9._:-]{1,64}$/。role 本来都在这个集合里
         * （chat / translate / vision / memory / organize / stt），但 config 是
         * 用户手改得动的文件，这里再兜一层：不合格就退回 chat，绝不让前端
         * 拼出一个后端必然 400 的名字。
         */
        const QUICK_ALIAS_RE = /^[A-Za-z0-9._:-]{1,64}$/
        const quickAliasOf = (x) => {
          const role = String((x && x.role) || '').trim()
          return QUICK_ALIAS_RE.test(role) ? role : 'chat'
        }
        /**
         * 要不要给「一键改名为用途名」的入口。
         *
         * 两个条件同时成立才给：
         *   1. 调用名确实只是模型名兜底（sameAsModel）；
         *   2. 改成 role 名**真的会发生变化**——如果调用名本来就等于 role
         *      （例如模型文件名恰好叫 chat.gguf），再点一下是空操作，纯噪音。
         */
        const canQuickAlias = (x) => sameAsModel(x) && callNameOf(x) !== quickAliasOf(x).toLowerCase()

        return h(Card, {
          title: '模型调用表',
          testid: 'dnp-calltable-card',
          side: h('span', { className: 'nui-caption', 'data-testid': 'dnp-calltable-count' },
            curFull
              ? '单模型框架'
              : activeCount > 1 ? activeCount + ' 个模型在分流' : activeCount === 1 ? '单模型' : '尚未配置'),
          children: h(React.Fragment, null,
            h('p', { className: 'nui-row-desc' },
        '所有模型共用一个 OpenAI 兼容端点，按请求里的 ',
        h('code', { className: 'nui-mono' }, 'model'),
        ' 字段分流。配 1 行就是单模型，配多行就是多模型——不需要切换框架。'),

      // ── 顶部入口条：端点 / 框架 / 并行上限 ──
      h('div', { className: 'dnp-inlet' },
        h('div', { className: 'dnp-inlet-cell' },
          h('span', { className: 'dnp-inlet-label' }, '统一入口'),
          h('span', { className: 'dnp-inlet-value', 'data-testid': 'dnp-inlet-front' },
            front || '（推理未启动）')),
        h('div', { className: 'dnp-inlet-cell' },
          h('span', { className: 'dnp-inlet-label' }, '当前框架'),
          h('span', { className: 'dnp-inlet-value' },
            (modeOf(curBackend) || {}).short || curBackend || '—')),
        h('div', { className: 'dnp-inlet-cell' },
          h('span', { className: 'dnp-inlet-label' },
            curMulti ? '同时驻留上限' : '并发能力'),
          h('span', { className: 'dnp-inlet-value', 'data-testid': 'dnp-inlet-concurrency' },
            curMulti
              /**
               * 1.9.73 修 P2：`cfg.routerMaxModels == null` 才走「跟随槽位数」。
               * 旧写法用 `||`，于是用户把上限显式配成 0（llama.cpp 里 0 = 不限）
               * 或把余量配成 0 时，面板会显示成兜底值，跟真正生效的数字对不上。
               * 后端 publicConfig 现在会把「没配」投影成 null，两者能区分开。
               */
              ? (cfg.routerMaxModels == null
                ? Math.max(2, list.length) + ' 个模型（跟随槽位数）'
                : String(cfg.routerMaxModels) + ' 个模型')
              : '1 个（该框架不支持多模型）'))),

      // ── 1.9.22：单模型框架的能力边界提示 ──
      /**
       * flm / AMD OGA 是二进制能力边界（flm serve <tag> 一次一个；
       * OGA 一个模型包一个目录），不是本插件没实现。这里如实说明，
       * 而不是只把按钮灰掉让用户猜。
       */
      !curMulti
        ? h(Note, {
          tone: 'info',
          title: '当前框架一次只能加载一个模型',
          testid: 'dnp-single-model-note',
          children: h('p', null, fullReason,
            h('br'),
            '想同时挂多个模型（对话 + 翻译 + 检索…），请到顶部把推理框架切到 ',
            h('b', null, 'llama.cpp（Vulkan / ROCm / CUDA）'),
            '——它自带 router 调度器，一个进程就能管多个模型。'),
        })
        : null,

      // ── 调用表 ──
      list.length
        ? h('div', { className: 'dnp-calltable', 'data-testid': 'dnp-calltable' },
          /**
           * 1.9.55：表头最后一列不放空 span。
           *
           * 原来这里是 `h('span', null, '')`——它参与 grid 但宽 0。
           * 现在最后一列是**固定 72px**，空 span 也不影响布局；
           * 但留一个 aria-hidden 的占位更明确：告诉后来的人「这列是操作区，表头无文字」。
           */
          h('div', { className: 'dnp-calltable-head' },
            h('span', { className: 'dnp-calltable-dot', 'aria-hidden': 'true' }, ''),
            h('span', null, '调用名'),
            h('span', null, '用途'),
            h('span', null, '模型'),
            h('span', null, '状态'),
            h('span', null, '上下文 / 空闲CD'),
            h('span', { 'aria-hidden': 'true' }, '')),
          (showOffBackend ? list : list.filter((x) => x.onCurrentBackend)).map((x) => h('div', {
            key: x.id,
            className: 'dnp-calltable-row',
            'data-testid': 'dnp-callrow-' + x.id,
            ...(x.onCurrentBackend ? {} : { 'data-off-backend': '1' }),
          },
            h(Dot, { tone: slotTone(x), live: slotTone(x) === 'ok' }),
            /**
             * 1.9.30：「调用名 + 同名提示」必须同处一个网格单元。
             *
             * 调用表行是 grid（7 列固定），直接把提示当兄弟节点插进 children，
             * 会把「用途 / 模型 / 状态…」整体右移一列——表头和不带提示的行就对不上。
             * 所以包一层 .dnp-callid-cell：多出来的提示在单元格内换行，
             * 列数不变、也不会横向滚动。
             */
            h('div', { className: 'dnp-callid-cell' },
              h('code', {
                className: 'dnp-callid',
                'data-testid': 'dnp-callid-' + x.id,
                title: sameAsModel(x)
                  ? '这是模型名，不是用途名。调用时 model 填它也能用，但建议改成用途名，插件配置更好读。'
                  : x.hasAlias
                    ? '调用时 model 字段填这个'
                    : '这是模型名（该行没有设别名）。调用时 model 填它，或点右侧「改名」设成用途名。',
              }, x.callAs),
              sameAsModel(x)
                ? h(Tag, {
                  tone: 'warn',
                  'data-testid': 'dnp-callid-samename-' + x.id,
                  title: '调用名和模型文件名一模一样，看不出用途。'
                    + (canQuickAlias(x) ? '点右侧「设为 ' + quickAliasOf(x) + '」可一键改掉。' : ''),
                }, '与模型同名，建议改成 ' + quickAliasOf(x))
                : null),
            h('span', { className: 'dnp-calltable-role' },
              roleLabelOf(x.role),
              /**
               * 1.9.23：主槽位 + 没有 alias 时，把「为什么这行显示模型名」讲清楚。
               *
               * 用户截图反馈：「对话明明是 chat 为什么变成了模型名」——
               * 因为「用于启动」建的主槽位从来没有 alias，而 role 名
               * 并不会被 /v1/models 广告出来（`modelIdsOf` 只认 alias/文件名），
               * 所以这里**不能**为了好看硬显示「对话」：那是个调用会 404 的假名字。
               * 如实显示模型名 + 一句说明，比撒谎有用。
               */
              x.isMain && !x.hasAlias ? h(Tag, { tone: 'warn' }, '未设别名') : null,
/**
 * 1.9.76：**可做的事**（比 role 名更准的能力声明）。
 *
 * 用户原话：「Index-Translate-omni-2B 直接包含了文本翻译、图片翻译、
 * 语音转写甚至语音翻译」——一个 role 装不下这些。这里把 role 默认之外
 * 多出来的任务列出来（避免每行都写一长串），并给一个「改」入口。
 */
renderRoleTasks(x)),
            h('span', { className: 'dnp-calltable-model', title: String(x.model || '') },
              (String(x.model || '').split(/[\\/]/).pop() || x.name || x.id),
              /**
               * 1.9.25：被去重停用的行，直接说清「跟谁重复」。
               * 用户图 1：加了 chat 槽位却显示「已停用」，而它选的模型和
               * 主槽位是同一个文件——去重规则把它停了。不说明就等于让用户猜。
               */
              x.dupOf
                ? h('span', { className: 'nui-caption', 'data-testid': 'dnp-callrow-dup-' + x.id },
                  '（与 ' + x.dupOf + ' 同一模型）')
                : null),
            h('span', { className: 'dnp-calltable-state' }, stateText(x)),
            h('span', { className: 'dnp-calltable-state dnp-calltable-ctx' },
              h('span', { 'data-testid': 'dnp-callrow-ctx-' + x.id },
                x.contextWindow ? Math.round(x.contextWindow / 1024) + 'K' : '—'),
              /** 1.9.127：空闲 CD 时间（分钟）设置入口；当前值由 /slots 的 idleSec 换算 */
              h('button', {
                type: 'button', className: 'dnp-idle-chip',
                'data-testid': 'dnp-callrow-idle-' + x.id,
                disabled: disabled,
                title: '点击设置空闲 CD（冷却）时间，单位分钟；显存/空闲回收都要等它走完',
                onClick: () => setIdleEdit({
                  id: x.id, callAs: x.callAs || x.alias || x.name || x.id,
                  minutes: String(idleMinutesOf(x.idleSec)),
                }),
              }, idleChipLabelOf(x.idleSec))),
            h('span', { className: 'dnp-actions' },
              /**
               * 1.9.26：**主槽位也必须能移除**。
               *
               * 上一版（1.9.23）我为了「别让用户删掉唯一能服务的模型」，
               * 对主槽位直接 `return null`——不给任何操作按钮。结果用户
               * 的 `main-llamacpp-cuda` 既删不掉也改不了名（因为它有 alias，
               * 「改名」按钮的显示条件是 `isMain && !hasAlias`），彻底卡死。
               *
               * 用户原话：「调用表中依旧还有一个调用名是 Ling-3.0-tiny-… 的模型，
               * 无法移除」。保护用户不该靠**拿走他的操作能力**来实现——
               * 正确做法是给操作 + 二次确认 + 说清后果。
               *
               * 所以现在：
               *   - 无 alias 的主槽位：给「改名」（把模型名改成用途名）
               *   - 所有槽位：给「移除」，主槽位额外提示「删掉后需要重新选启动模型」
               */
              x.isMain && !x.hasAlias
                ? h(Btn, {
                  label: '改名', kind: 'secondary', small: true,
                  'data-testid': 'dnp-callrow-rename-' + x.id,
                  disabled: disabled,
                  onClick: () => setRenameDraft({ id: x.id, value: x.role || 'chat' }),
                })
                : null,
              /**
               * 1.9.30：一键把「和模型同名的调用名」改成用途名。
               *
               * 只在 sameAsModel(x) 时出现——也就是「这个调用名确实只是文件名兜底」。
               * 有正常别名的行不显示，否则每行都挂一个「设为 chat」只是噪音。
               *
               * 为什么不复用上面的「改名」输入框：那个要求用户自己敲字，而这里
               * 用户根本没意识到「调用名可以不是模型名」。label 直接写出目标名
               * （「设为 chat」），点一下就走 renameSlot，比让他猜快。
               *
               * 注意：**手动改名那套（dnp-rename-row / -input / -save）保持原样**，
               * 这条只是多一个快捷入口，不替代它。
               */
              canQuickAlias(x)
                ? h(Btn, {
                  label: '设为 ' + quickAliasOf(x), kind: 'secondary', small: true,
                  'data-testid': 'dnp-quick-alias-' + x.id,
                  disabled: disabled,
                  title: '把这个槽位的调用名改成用途名「' + quickAliasOf(x) + '」，之后/model 字段填它即可。',
                  onClick: () => post('slot/rename', {
                    id: x.id, alias: quickAliasOf(x), confirm: true,
                  }, '改调用名', () => refreshMultiSlots()),
                })
                : null,
              confirming === 'rm:' + x.id
                ? h('span', { className: 'dnp-confirm' },
                  x.isMain ? '确认移除主槽位？' : '确认移除？',
                  h(Btn, {
                    label: '确认', kind: 'danger', small: true,
                    'data-testid': 'dnp-callrow-remove-confirm-' + x.id,
                    disabled: disabled,
                    onClick: () => {
                      setConfirming('')
                      post('slot/remove', { id: x.id, confirm: true }, '移除模型', () => refreshMultiSlots())
                    },
                  }),
                  h(Btn, {
                    label: '取消', kind: 'ghost', small: true,
                    disabled: busy, onClick: () => setConfirming(''),
                  }))
                : h(Btn, {
                  label: '移除', kind: 'ghost', small: true,
                  'data-testid': 'dnp-callrow-remove-' + x.id,
                  disabled: disabled,
                  title: x.isMain ? '移除主槽位后需要重新选一个启动模型' : '从调用表移除这个模型',
                  onClick: () => setConfirming('rm:' + x.id),
                })))))
        : h('p', { className: 'nui-row-note', 'data-testid': 'dnp-calltable-empty' },
          '还没有配置任何模型。下面选好「用途 + 框架 + 模型」加一个；只加一个就是单模型推理。'),

      /**
       * 1.9.58：其他框架的槽位折叠条。
       *
       * 换框架会把整套槽位迁移到新框架，原框架那些槽位**不删**（切回去还在）。
       * 但它们全铺进主表会让表变成 8 行、每行都眼熟 —— 用户上次就是被这种
       * 重复行误导，删掉了当前框架唯一可用的槽位，导致「调用表消失」。
       *
       * 所以主表只显示当前框架；其他框架的收进这一行，点开才展开。
       * 文案要说明「还在，切回去就能用」，避免用户以为是残留垃圾。
       */
      (() => {
        const off = list.filter((x) => !x.onCurrentBackend)
        if (!off.length) return null
        const byBackend = new Map()
        for (const x of off) {
          const b = String(x.backend || '')
          byBackend.set(b, (byBackend.get(b) || 0) + 1)
        }
        const label = [...byBackend.entries()]
          .map(([b, n]) => ((modeOf(b) || {}).short || b) + ' ' + n + ' 个')
          .join('、')
        return h('div', { className: 'dnp-offbackend-bar', 'data-testid': 'dnp-offbackend-bar' },
          h('span', { className: 'dnp-offbackend-text' },
            '其他框架的槽位：', label, '（切换回该框架即可使用）'),
          h(Btn, {
            label: showOffBackend ? '收起' : '展开',
            kind: 'ghost', small: true,
            'data-testid': 'dnp-offbackend-toggle',
            onClick: () => setShowOffBackend((v) => !v),
          }))
      })(),

      /**
       * 1.9.23：改名行。
       *
       * 上下文：主槽位（「用于启动」建的）没有 alias，调用名只能显示模型名。
       * 直接显示成「对话」是错的（role 名不可路由，调用会 404），所以给个入口
       * 让用户主动设一个短名——设完 /v1/models 就广告这个名字。
       */
      renameDraft && renameDraft.id
        ? h('div', { className: 'dnp-rename-row', 'data-testid': 'dnp-rename-row' },
          h('div', { className: 'dnp-mm-field' },
            h('label', { className: 'nui-row-title', htmlFor: 'dnp-rename-input' },
              '把「' + renameDraft.id + '」的调用名改成'),
            h('input', {
              id: 'dnp-rename-input', className: 'nui-input', 'data-testid': 'dnp-rename-input',
              autoFocus: true,
              placeholder: '例如 chat / translate / memory',
              value: renameDraft.value,
              onChange: (e) => setRenameDraft({ ...renameDraft, value: e.target.value }),
            }),
            h('p', { className: 'nui-row-note' },
              '只能用字母、数字、点、下划线、冒号、连字符。改完调用时 model 字段填这个名字。')),
          h('div', { className: 'dnp-actions' },
            h(Btn, {
              label: '保存', kind: 'primary', 'data-testid': 'dnp-rename-save',
              disabled: disabled || !String(renameDraft.value || '').trim(),
              onClick: () => post('slot/rename', {
                id: renameDraft.id, alias: String(renameDraft.value || '').trim(), confirm: true,
              }, '改调用名', () => { setRenameDraft(null); refreshMultiSlots() }),
            }),
            h(Btn, {
              label: '取消', kind: 'ghost', 'data-testid': 'dnp-rename-cancel',
              disabled: busy, onClick: () => setRenameDraft(null),
            })))
        : null,

      /** 1.9.76：任务勾选面板（点调用表里的「可做的事 / 改」后展开） */
      renderTaskEditor(),

      /**
       * 1.9.32：删掉「按端点分三档」的 tabs。
       *
       * 原来这里有三颗按钮（工具对话类 / 整理检索 / 语音转写），
       * 每颗下面还写一个完整路径，先选端点才出现用途下拉。
       *
       * 用户明确要求取消这层分类，理由是对的：OpenAI 兼容客户端
       * 只认 `base_url` + `model`，端点路径是客户端按规范自己调的，
       * 配模型时不该让用户先想「这个模型属于哪个端点」。
       *
       * 现在只留一行统一入口说明，用途在一个扁平下拉里选。
       */
      h('div', { className: 'dnp-mm-base', 'data-testid': 'dnp-mm-base-url' },
        h('span', { className: 'nui-row-title' }, '统一入口'),
        h('code', { className: 'nui-mono' }, API_BASE_PATH),
        h('span', { className: 'nui-caption' }, '兼容 OpenAI，按用途自动选端点')),

      h('div', { className: 'dnp-mm-add' },
        h('div', { className: 'dnp-mm-field' },
          h('label', { className: 'nui-row-title', htmlFor: 'dnp-mm-role-select' }, '用途'),
          h('select', {
            id: 'dnp-mm-role-select', className: 'nui-input', 'data-testid': 'dnp-mm-role-select',
            value: mmDraft.role,
            onChange: (e) => setMmDraft({ ...mmDraft, role: e.target.value }),
          },
          /**
           * 1.9.76：用途下拉改成**分组**渲染。
           *
           * 用户要求：「优化模型调用分类，在不改动主要调用名的情况下，
           * 让其他插件或者程序调用 NPU 模型时更智能」。
           *
           * 做法分两层，互不冲突：
           *   - **role 一个都没改**（chat/translate/vision/organize/memory/stt）：
           *     它们同时是默认调用名，改了会让已配好的插件全部 404；
           *   - 下拉里按「对话与整理 / 视觉 / 语音 / 检索」分组，让用户一眼看出
           *     这个槽位属于哪一类；分组数据来自后端 /slots 的 taskCatalog。
           * 后端没下发目录时（老后端），退回原来的扁平列表——不会空白。
           */
          (() => {
            const catalog = (slotsMeta && Array.isArray(slotsMeta.taskCatalog)) ? slotsMeta.taskCatalog : []
            if (!catalog.length) return ROLES.map((r) => h('option', { key: r.id, value: r.id }, r.label))
            const roleGroup = {
              chat: 'text', translate: 'text', organize: 'text',
              vision: 'vision', layout: 'vision',
              stt: 'audio', memory: 'retrieval',
            }
            return catalog.map((g) => h('optgroup', { key: g.id, label: g.label },
              ROLES.filter((r) => (roleGroup[r.id] || 'text') === g.id)
                .map((r) => h('option', { key: r.id, value: r.id }, r.label + '（' + (g.tasks || []).length + ' 项任务）'))))
          })())),
        h('div', { className: 'dnp-mm-field' },
          h('label', { className: 'nui-row-title', htmlFor: 'dnp-mm-model-select' }, '模型'),
          /**
           * 1.9.78：Strata 的模型**不一定在 mods 目录**（它自己的下载目录在
           * %LOCALAPPDATA%\Strata\Strata-data），所以这里不能只给一个下拉。
           * 换成可自由填写的输入框：既接受 mods 里的文件名，也接受绝对路径。
           * 后端 addSlot 对 strata 走 resolveStrataModelPath()，两种都认。
           */
          isStrataFramework(draftBackend)
            ? h('input', {
              id: 'dnp-mm-model-select', className: 'nui-input', 'data-testid': 'dnp-mm-model-select',
              placeholder: 'mods 里的文件名，或 Strata 模型文件的绝对路径',
              value: effModel,
              onChange: (e) => setMmDraft({ ...mmDraft, model: e.target.value }),
            })
            : h('select', {
              id: 'dnp-mm-model-select', className: 'nui-input', 'data-testid': 'dnp-mm-model-select',
              value: effModel,
              onChange: (e) => setMmDraft({ ...mmDraft, model: e.target.value }),
            },
              h('option', { value: '' }, ggufChoices.length ? '请选择模型' : '（没有可用的 GGUF 模型）'),
              ggufChoices.map((m, i) => h('option', { key: modelKey(m) + i, value: modelKey(m) }, modelName(m))))),
        h('div', { className: 'dnp-mm-field' },
          h('label', { className: 'nui-row-title', htmlFor: 'dnp-mm-alias-input' }, '调用名（可选）'),
          h('input', {
            id: 'dnp-mm-alias-input', className: 'nui-input', 'data-testid': 'dnp-mm-alias-input',
            placeholder: '留空则按用途自动生成',
            value: mmDraft.alias, onChange: (e) => setMmDraft({ ...mmDraft, alias: e.target.value }),
          }))),

      /**
       * 1.9.24：框架不再让用户在这里选——它**跟随启动设置**。
       *
       * 原来这里有个「框架」下拉，但顶部「推理框架」已经选了同一个东西，
       * 用户在两处看到同一个概念、可能选出不一致的组合。用户反馈：
       * 「框架选择可以删掉了，因为本身就已经和启动设置同步 CUDA 了」。
       *
       * 现在只显示当前框架（只读），提交时 backend 直接取它。
       */
      h('p', { className: 'nui-row-note', 'data-testid': 'dnp-add-backend-note' },
        '框架跟随启动设置：',
        h('b', null, (modeOf(draftBackend) || {}).short || draftBackend || '—'),
        '（要换框架请到概览的「运行框架与硬件」）'),

      // 1.9.22：添加框架不支持多模型时，按钮禁用并把原因直接写在旁边
      addDisabledReason
        ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-add-blocked-reason' }, addDisabledReason)
        : null,

      h('div', { className: 'dnp-actions' },
        h(Btn, {
          label: '添加模型', kind: 'primary', icon: 'plus', 'data-testid': 'dnp-mm-add-btn',
          disabled: disabled || !effModel || !draftBackend || addBlocked,
          onClick: () => post('slot/add', {
            role: mmDraft.role, backend: draftBackend, model: effModel,
            alias: mmDraft.alias, confirm: true,
          }, '添加模型', () => {
            /**
             * 1.9.24：重置时保留 backend（跟随启动设置），不要写死 llamacpp-vulkan——
             * 那样用户下次点添加会默认投到错误的框架上。
             */
            // backend 留空 = 「跟随启动设置」（draftBackend 直接取 curBackend，不读这个字段）
            setMmDraft({ endpoint: 'chat', role: 'chat', backend: '', model: '', alias: '' })
            refreshMultiSlots()
          }),
        }),
        /**
         * 1.9.29：存量修复入口。
         *
         * 只在「当前框架支持多模型」且「确实有槽位被停用」时出现——
         * 否则就是个永远用不上、还占位置的按钮。
         *
         * 背景：旧版本每次点「启动推理」都会把同框架其他槽位强制停用，
         * 用户配了 4 个模型却只跑起来 1 个。bug 已修，但已经被停用的
         * 那 3 个不会自己变回来，需要用户主动点一下。
         */
        curMulti && disabledOnBackend.length
          ? h(Btn, {
            label: '启用全部 ' + disabledOnBackend.length + ' 个',
            kind: 'secondary',
            'data-testid': 'dnp-enable-all-slots',
            disabled: disabled,
            title: '这些模型曾被自动停用（单模型框架每次启动只保留一个）。点这里一次性恢复。',
            onClick: () => post('slot/enable-all', {}, '启用全部模型', () => refreshMultiSlots()),
          })
          : null),

      // ── 插件接入指引：直接告诉用户「该把哪个名字填到插件哪里」 ──
      list.length
        ? h('details', { className: 'dnp-plugin-hint dnp-plugin-fold', 'data-testid': 'dnp-plugin-hint' },
          h('summary', { className: 'dnp-plugin-hint-row', style: { fontWeight: 600 } }, '插件怎么接 · 其他插件如何调用这些模型'),
          /**
           * 1.9.32：**统一成 base_url + model 两件事**（用户要求）。
           *
           * 原来每行还写一个完整端点路径（POST /v1/chat/completions 之类），
           * 用户会被引导去关心「这个模型该打哪个 path」——这是多余的负担，
           * 而且很容易填错（最典型就是把 embedding 模型填到 chat 端点）。
           *
           * OpenAI 兼容插件只吃两个参数：`base_url`（到 /v1 为止）和 `model`。
           * 具体打哪个端点由插件按自己的 API 规范决定，不需要用户操心。
           *
           * 所以这里只展示这两个值，把路径提示降级成一行小字说明。
           */
          h('div', { className: 'dnp-plugin-hint-row', 'data-testid': 'dnp-plugin-base' },
            h('span', null, '地址：'),
            /**
             * 1.9.34：**rt.front 本身就是完整 URL，不要再拼前缀后缀。**
             *
             * 后端 get frontURL() 返回的就是 http://host:port/v1 ——
             * 协议、主机、端口、/v1 全都带上了。
             *
             * 1.9.32 我误以为它只是 host:port，写成
             *   'http://' + front + API_BASE_PATH
             * 结果拼出：
             *   http://http://192.168.1.3:47300/v1/v1
             * 用户截图直接打脸。
             *
             * 反向证据其实一直在同一个文件里：L3185 那段代码
             * .replace(/^https?:\/\//, '').replace(/\/v1$/, '')
             * ——主动剥掉协议和 /v1，说明它需要的是裸 host。
             * 我当时没看懂这个反证。
             */
            h('code', null, front || '（启动后显示）')),
          list.slice(0, 6).map((x) => h('div', { key: 'hint-' + x.id, className: 'dnp-plugin-hint-row' },
            h('span', null, roleLabelOf(x.role) + '：'),
            h('code', null, 'model=' + x.callAs))),
          h('div', { className: 'dnp-plugin-hint-row' },
            h('span', { style: { opacity: .7 } },
              // 1.9.27：措辞跟随新的用途命名，别再写「翻译/整理/识图」那套旧叫法
              '记忆插件按用途取用检索模型；工具对话 / 文本翻译 / 多模态识别 / 文本整理 / 向量检索 / 语音转写 各挂一个即可，全部共用上面那个端点。')))
        : null)
      })
      }

      function renderModels(modelPane = 'configured') {
        const models = modelsOf(s)
        const groups = groupModels(models)
        /**
         * 1.9.123：模型库跟着当前推理框架切换显示。
         * 以前所有适用分组一起铺开，切到 Strata 后仍看到 llama.cpp 的 GGUF 模型库；
         * 现在只显示当前框架对应的分组（无当前框架时保留旧的"全部适用分组"）。
         */
        const currentId = String(draft.selected || inference.selected || c.backendPref || slotsMeta.currentBackend || '')
        const currentFamily = frameworkFamilyOf(currentId)
        // 1.9.0：无 NPU 时 flm / amd-hybrid 两个分组整块不渲染；GGUF 分组照常。
        // 计数也跟着只算"显示出来的"，否则用户会看到「2 个模型」却只列出 1 个。
        const groupDefs = [
          { key: 'flm', countLabel: 'FLM', title: 'FLM · NPU 模型', hint: 'FastFlowLM 自带的 NPU 模型，通过 FLM 管理。', empty: '还没有 FLM 模型：装好 FastFlowLM 后它会自带模型。' },
          { key: 'llamacpp', countLabel: 'GGUF', title: 'GGUF · llama.cpp 模型', hint: '放在 Mods/GGUF 目录的 .gguf 文件，四档 llama.cpp 后端共用。', empty: '还没有 GGUF 模型：用下方「下载 GGUF 模型」或把 .gguf 放进 Mods/GGUF 目录。' },
          { key: 'strata', countLabel: 'Strata', title: 'Strata 模型', hint: '放在 Mods/Strata/models/<模型族>（含 .strata 文件）；由插件扫描并加入调用表。', empty: '还没有 Strata 模型：用 Strata 下载模型，或把模型目录放到 Mods/Strata/models。' },
          { key: 'amd-hybrid', countLabel: 'OGA', title: 'ONNX · AMD OGA 模型包', hint: '同一个 hybrid ONNX 包由 NPU + iGPU 协同，路径在「设置 → AMD OGA」。', empty: '还没有 ONNX 模型包：在「设置 → AMD OGA」填写 hybrid 模型目录。' },
        ].filter((def) => frameApplicable(def.key) && (!currentFamily || currentFamily === def.key))
        const shownCount = groupDefs.reduce((n, def) => n + groups[def.key].length, 0)
        const countText = [
          shownCount + ' 个模型',
          ...groupDefs.map((def) => def.countLabel + ' ' + groups[def.key].length),
        ].join(' · ')
        const showHub = !currentFamily || currentFamily === 'llamacpp'
        const emptyDesc = currentFamily === 'strata'
          ? '把 Strata 模型放到 Mods/Strata/models 目录，或用 Strata 下载模型。'
          : currentFamily === 'flm'
            ? '把 FLM 模型放到 Mods/FLM 目录，或让 FastFlowLM 自带模型。'
            : currentFamily === 'amd-hybrid'
              ? '在「设置 → AMD OGA」填写 hybrid ONNX 模型包目录。'
              : '把 .gguf 放进 Mods/GGUF 目录，或用下方「下载 GGUF 模型」；FLM 模型随 FastFlowLM 安装。'
        return h('div', { className: 'nui-cols', 'data-layout': 'models', 'data-models-pane': modelPane },
          /**
           * 1.9.17：多模型同时推理（放在模型页最上面，因为这是"模型怎么被用"的总入口）。
           *
           * 用户要的场景：记忆插件读一个检索模型做向量检索/整理；也可能同时挂
           * 翻译 + 文本整理 + 识图 + 语音。**所有模型共用同一个 OpenAI 兼容端点**，
           * 客户端按 `model` 字段分流——这里就是把"分流表"可视化并允许增删。
           *
           * 关键设计：不新造 API。每个槽位给一个 `callAs` 名字，插件调用时
           * `POST /v1/chat/completions {"model": "<callAs>", ...}` 就会路由到对应模型。
           */
          h('div', { className: 'nui-sect' }, renderCallTable()),
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '模型库',
              side: h('span', { className: 'nui-caption', 'data-testid': 'dnp-model-count' }, countText),
              testid: 'dnp-models-card',
              children: h(React.Fragment, null,
                npuHidden && currentFamily !== 'strata'
                  ? h('p', { className: 'nui-row-note', 'data-testid': 'dnp-models-npu-hidden' },
                    '未检测到 NPU：已隐藏 FLM 与 AMD OGA 两个模型分组。')
                  : null,
                /**
                 * 1.9.79：整理模型目录（用户要求「模型目录也整理一下」）。
                 *
                 * 目录约定本来就是「一个文件夹 = 一个模型」，会变脏的只有两类：
                 * 孤儿投影目录（主模型删了只剩几百 MB 的 mmproj，列表里根本不显示）
                 * 和空目录。这里给一个显式入口，先二次确认，再交给后端移到 trash。
                 */
                h('div', { className: 'dnp-actions', 'data-testid': 'dnp-mods-tidy-row' },
                  confirming === 'tidyMods'
                    ? h('span', { className: 'dnp-confirm' }, '确认整理？孤儿投影目录与空目录会移到 trash（可恢复，不删数据）。',
                      h(Btn, {
                        label: '确认整理', kind: 'danger', small: true, 'data-testid': 'dnp-mods-tidy-confirm',
                        disabled: busy || conflict,
                        onClick: () => { setConfirming(''); post('mods/tidy', {}, '整理模型目录', () => { refresh(); refreshMultiSlots() }) },
                      }),
                      h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                    : h(Btn, {
                      label: '整理模型目录', kind: 'ghost', small: true, 'data-testid': 'dnp-mods-tidy',
                      disabled: busy || conflict,
                      title: '把「只有 mmproj 没有主模型」的目录和空目录移到 trash（不删除数据，可恢复）',
                      onClick: () => setConfirming('tidyMods'),
                    })),
                groupDefs.map((def) => h('div', { key: def.key, className: 'dnp-sect-gap', 'data-testid': 'dnp-model-group-' + def.key },
                  h('div', { className: 'nui-sect-head' },
                    h('div', { className: 'nui-sect-title' }, def.title, h(Tag, { tone: 'neutral' }, groups[def.key].length + ' 个')),
                    h('div', { className: 'nui-sect-side' }, def.hint)),
                  groups[def.key].length
                    ? h('div', { className: 'nui-rows' }, groups[def.key].map((m, i) => {
                      const value = modelKey(m)
                      const rowId = def.key + '-' + i
                      /** 1.9.97：用任意槽位数据构造参数弹窗（自动加入后也复用） */
                      const buildArgsEdit = (sl) => ({
                        id: sl.id,
                        name: modelName(m),
                        preset: { ...((sl.preset && typeof sl.preset === 'object') ? sl.preset : {}) },
                        savedPreset: { ...((sl.preset && typeof sl.preset === 'object') ? sl.preset : {}) },
                        value: (Array.isArray(sl.extraArgs) ? sl.extraArgs : []).join(' '),
                        saved: Array.isArray(sl.extraArgs) ? sl.extraArgs : [],
                        mode: 'basic',
                        /** 1.9.125：参数弹窗按框架族展示可用参数（Strata 走 Strata 参数表） */
                        family: isStrataFramework(m.backend) ? 'strata' : 'llamacpp',
                        limits: (m && m.limits) || null,
                        cpu: (((s.backends || {}).hardware || {}).cpu) || null,
                        current: currentParamsOf(sl),
                      })
                      /**
                       * 1.9.99：槽位列表按模型族共享（用户要求）。
                       * llamacpp 各框架（cuda/vulkan/rocm）共用一份 GGUF 槽位列表，所以新槽位存族名
                       * `llamacpp`，不绑具体框架；运行时由 project() 换成当前框架。
                       * FLM / OGA / Strata 各自独立列表，保持原样。
                       */
                      const isStrataModel = isStrataFramework(m.backend)
                      const isGgufModel = String(m.backend || '').startsWith('llamacpp')
                      const familyOfBackend = (x) => {
                        const v = String(x || '')
                        if (isStrataFramework(v)) return 'strata'
                        if (v.startsWith('llamacpp')) return 'gguf'
                        if (v === 'flm') return 'flm'
                        if (v === 'oga' || v === 'amd-hybrid') return 'onnx'
                        return v
                      }
                      const strataTarget = isStrataFramework(draft.selected)
                        ? String(draft.selected)
                        : (STRATA_VARIANTS.find((id) => frameApplicable(id)) || 'strata-cuda')
                      const targetBackend = isStrataModel ? strataTarget : (isGgufModel ? 'llamacpp' : String(m.backend || ''))
                      const sameModel = (sl) => modelKey({ backend: m.backend, path: m.path, file: m.file }) === modelKey({ backend: sl.backend, path: sl.model, file: sl.model })
                        || modelLeaf(sl.model).toLowerCase() === modelLeaf(m.path || m.file).toLowerCase()
                        || (isStrataModel && String(sl.model || '').toLowerCase() === String(m.path || m.file || '').toLowerCase())
                      const sameFamilySlot = (sl) => familyOfBackend(sl.backend) === familyOfBackend(targetBackend)
                      const slotOf = (c.slots || []).find((sl) => sl && sameFamilySlot(sl) && sameModel(sl))
                      const hasSlot = !!slotOf
                      /** 1.9.97：没进调用表的模型，点「启动参数」时自动加入 chat 槽位（共享列表里只加一份） */
                      const addToTable = () => post('slot/add', { backend: targetBackend, model: m.path || value, role: 'chat' }, '加入模型调用表', (data) => {
                        const sl = data && data.slot
                        if (sl) setArgsEdit(buildArgsEdit(sl))
                      })
                      return h(Row, {
                        key: value + i,
                        testid: 'dnp-model-row-' + rowId,
                        title: h(React.Fragment, null, modelName(m), h(Tag, { tone: m.installed === false ? 'warn' : 'neutral' }, isStrataModel ? 'Strata' : backendTitle(m.backend)),
                          m.installed === false ? h(Tag, { tone: 'warn' }, '未安装') : null),
                        desc: h(React.Fragment, null, modelMeta(m), h('span', { 'aria-hidden': 'true' }, ' · '), h('span', null, modelSource(m))),
                        note: m.path || m.file || '',
                        ctl: confirming === 'args-add:' + rowId
                          ? h('span', { className: 'dnp-confirm' }, isStrataModel
                            ? '会把当前 Strata 框架的 chat 槽位换成它，然后打开启动参数。'
                            : '会把当前框架的 chat 槽位换成它（旧的 llama.cpp 槽位一并清掉），然后打开参数。',
                            h(Btn, {
                              label: '确认并打开', kind: 'primary', small: true, 'data-testid': 'dnp-args-add-confirm-' + rowId,
                              disabled: busy || conflict,
                              onClick: () => { setConfirming(''); addToTable() },
                            }),
                            h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                          : confirming === 'delete:' + rowId
                          ? h('span', { className: 'dnp-confirm' }, '确认删除？',
                            h(Btn, {
                              label: '确认删除', kind: 'danger', small: true, 'data-testid': 'dnp-delete-confirm-' + rowId,
                              disabled: busy || conflict,
                              onClick: () => {
                                setConfirming('')
                                const body = { backend: m.backend, name: value }
                                if (isStrataModel) body.path = m.path || value
                                post('model/delete', body, '删除模型', () => { if (isStrataModel) { refresh(); refreshMultiSlots() } })
                              },
                            }),
                            h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                          : h(React.Fragment, null,
                            /**
                             * 1.9.49：把「用于启动」换成「启动参数」（用户要求）。
                             *
                             * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，
                             * 现在正好没地方自定义模型的启动参数」。
                             *
                             * 为什么删得掉「用于启动」：模型选择已经能通过
                             * 「模型调用表」完成（1.9.22 就把模型选择收敛到那张表了），
                             * 这个按钮只是老入口的残留，点它只是改写草稿 + 跳到启动页。
                             *
                             * 新按钮要解决的是一个**真空白**：全局「启动参数文件」
                             * 只能按框架配（flm / llamacpp），所有模型共享一套；
                             * 而按模型调参（embedding 开 --ubatch-size、视觉压 -ngl…）
                             * 在面板里没有任何入口。
                             *
                             * 只在**已配置为槽位**的模型上可用：参数挂在槽位上，
                             * 没进调用表的模型没有槽位可挂。此时按钮置灰并说明，
                             * 而不是让它点了没反应。
                             */
                            (() => {
                              // 1.9.99：按模型族匹配（llamacpp-cuda/vulkan/rocm 是同一份共享列表）
                              const saved = slotOf && Array.isArray(slotOf.extraArgs) ? slotOf.extraArgs : []
                              const savedPreset = (slotOf && slotOf.preset && typeof slotOf.preset === 'object') ? slotOf.preset : {}
                              const nParam = Object.keys(savedPreset).length
                              return h(Btn, {
                                label: '启动参数', kind: 'secondary', small: true,
                                'data-testid': 'dnp-model-args-' + rowId,
                                disabled: busy || conflict || m.installed === false,
                                title: !hasSlot
                                  ? '还没加入调用表：点击会先加进 chat 槽位（弹确认），再打开参数'
                                  : (nParam || saved.length)
                                    ? '已设置 ' + nParam + ' 项参数' + (saved.length ? ' + ' + saved.length + ' 项命令行' : '')
                                    : '为该模型单独配置参数（只影响这一个模型）',
                                onClick: () => {
                                  if (hasSlot) { setArgsEdit(buildArgsEdit(slotOf)); return }
                                  // 1.9.98：没槽位（或有泛化旧槽位）→ 先确认，再替换到当前框架的 chat 槽位
                                  setConfirming('args-add:' + rowId)
                                },
                              })
                            })(),
                            m.backend !== 'amd-hybrid'
                              ? h(Btn, {
                                label: '删除', kind: 'ghost', small: true, 'data-testid': 'dnp-delete-model-' + rowId,
                                disabled: busy || conflict || m.installed === false,
                                onClick: () => setConfirming('delete:' + rowId),
                              })
                              : null),
                      })
                    }))
                    : h('div', { className: 'nui-empty', 'data-testid': 'dnp-model-group-empty-' + def.key }, def.empty))),
                shownCount ? null : h('div', { className: 'nui-empty is-box', 'data-testid': 'dnp-models-empty' },
                  h('b', null, '还没有任何本地模型'),
                  emptyDesc)),
            })),
          showHub ? h('div', { className: 'nui-sect' },
            h(Card, {
              title: '下载 GGUF 模型',
              side: h('span', { className: 'nui-caption' }, hub.loading === 'search' ? '搜索中…' : 'hf-mirror.com 镜像 · 弹窗选择'),
              testid: 'dnp-download-card',
              children: h(React.Fragment, null,
                h('p', { className: 'nui-row-desc' }, '输入关键词按回车，在弹窗里选仓库与量化文件 → 下载；完成后模型清单会自动刷新，可直接加入槽位启动。FLM/OGA 模型不在这里下载。'),
                h(Field, {
                  id: 'dnp-hub-q', label: '搜索模型（回车后弹窗选择）', wide: true,
                  value: hub.q, disabled: !!conflict || !state, testid: 'dnp-hub-q',
                  placeholder: '例如 qwen2.5 7b gguf、deepseek r1 q4，回车打开选择弹窗',
                  onChange: (v) => setHub((h) => ({ ...h, q: v, error: '' })),
                  // 1.9.89：用户要求去掉搜索按钮 —— 输入后回车即搜索
                  onKeyDown: (e) => {
                    if (e && e.key === 'Enter' && !hub.loading) hubSearch()
                  },
                }),
                hub.error && !hub.open ? h('div', { className: 'nui-caption', 'data-testid': 'dnp-hub-error' }, hub.error) : null,
                (() => {
                  /**
                   * 1.9.87：**下载进度条**（用户要求）。
                   *
                   * 原来的进度只是一行文字，而且面板重新打开就丢了——因为下载中的
                   * pending 状态是组件内的临时状态。现在数据来自服务端 `state.download`
                   * （带 repo / files / index / got / total），刷新或重进面板都还能看到。
                   */
                  if (!dl || !dl.state) return null
                  const total = Number(dl.total) || 0
                  const got = Number(dl.got) || 0
                  const pct = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : (dl.state === 'done' ? 100 : 0)
                  const files = Array.isArray(dl.files) ? dl.files : []
                  const idx = files.length > 1 && Number.isFinite(Number(dl.index)) ? Number(dl.index) + 1 : 0
                  // 第七轮 R7-UI-03：取消/暂停作用于后端当前下载，不依赖 repo（直链下载没有 repo）。
                  const canControl = dl.state === 'running' || dl.state === 'paused'
                  const head = dl.state === 'running' ? '正在下载'
                    : dl.state === 'paused' ? '已暂停'
                      : dl.state === 'cancelled' ? '已取消'
                        : dl.state === 'done' ? '下载完成' : '下载失败'
                  const detail = [
                    dl.repo ? String(dl.repo) : '',
                    dl.file ? String(dl.file).split(/[\\/]/).pop() : '',
                    idx ? `第 ${idx}/${files.length} 片` : '',
                    dl.state === 'running' ? `${hubSizeText(got)} / ${total ? hubSizeText(total) : '?'}` : '',
                    dl.state === 'paused' ? `已下载 ${hubSizeText(got)}` : '',
                    dl.state === 'running' && hubSpeedText(dl.speed) ? hubSpeedText(dl.speed) : '',
                    dl.state === 'running' && Number(dl.threads) > 1 ? dl.threads + ' 线程' : '',
                    dl.state === 'running' && pct ? pct + '%' : '',
                    dl.state === 'cancelled' ? '已清除未完成文件' : '',
                    dl.state === 'done' ? '已加入模型清单（可在「模型调用表」里启用）' : '',
                    dl.state === 'error' ? String(dl.error || '') : '',
                  ].filter(Boolean).join(' · ')
                  const showPause = canControl && dl.state === 'running'
                  const showResume = canControl && dl.state === 'paused'
                  const showCancel = canControl && (dl.state === 'running' || dl.state === 'paused')
                  return h('div', { 'data-testid': 'dnp-hub-progress', style: { marginTop: '10px' } },
                    h('div', { className: 'nui-caption' }, head + (detail ? ' · ' + detail : '')),
                    h('div', {
                      style: {
                        height: '6px', borderRadius: '3px', marginTop: '4px',
                        background: 'var(--dsw-alias-bg-layer-3, rgba(128,128,128,.25))',
                      },
                    }, h('div', {
                      style: {
                        height: '100%', borderRadius: '3px',
                        width: (dl.state === 'done' ? 100 : pct) + '%',
                        background: dl.state === 'error' || dl.state === 'cancelled' ? 'var(--dsw-alias-state-error-primary, #d9534f)' : 'var(--dsw-alias-state-business-primary, #4a9eff)',
                      },
                    })),
                    (showPause || showResume || showCancel) ? h('div', { className: 'dnp-actions', style: { marginTop: '6px' } },
                      showPause ? h(Btn, {
                        label: '暂停', kind: 'ghost', small: true, 'data-testid': 'dnp-hub-pause',
                        onClick: () => hubDlAction(true),
                      }) : null,
                      showResume ? h(Btn, {
                        label: '继续', kind: 'secondary', small: true, 'data-testid': 'dnp-hub-resume',
                        onClick: hubResume,
                      }) : null,
                      showCancel ? h(Btn, {
                        label: '取消下载', kind: 'danger', small: true, 'data-testid': 'dnp-hub-cancel',
                        onClick: () => hubDlAction(false),
                      }) : null) : null)                })(),
                h('details', { className: 'nui-details' },
                  h('summary', null, '高级：直接填下载地址（HTTPS，可校验 SHA-256）'),
                  h(Field, {
                    id: 'dnp-download-url', label: '模型下载地址', wide: true, mono: true,
                    value: download.url, disabled: disabled, testid: 'dnp-download-url',
                    placeholder: 'https://example.com/model-Q4_K_M.gguf',
                    onChange: (v) => setDownload((d) => ({ ...d, url: v })),
                  }),
                  h(Field, {
                    id: 'dnp-download-file', label: '保存文件名（可选）', wide: true, mono: true,
                    value: download.file, disabled: disabled, testid: 'dnp-download-file',
                    placeholder: 'Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
                    onChange: (v) => setDownload((d) => ({ ...d, file: v })),
                  }),
                  h(Field, {
                    id: 'dnp-download-sha', label: 'SHA-256（建议填写）', wide: true, mono: true,
                    value: download.sha256, disabled: disabled, testid: 'dnp-download-sha',
                    placeholder: '64 位十六进制',
                    onChange: (v) => setDownload((d) => ({ ...d, sha256: v })),
                  }),
                  h('div', { className: 'dnp-actions' },
                    h(Btn, {
                      label: pending === '下载模型' ? '下载中…' : '下载模型', kind: 'primary', icon: 'download', 'data-testid': 'dnp-download-btn',
                      disabled: !!disabled || !download.url.trim(),
                      onClick: () => {
                        const url = download.url.trim()
                        if (!/^https:\/\//i.test(url)) { setError('请填写 HTTPS 模型下载地址。'); return }
                        const sha = download.sha256.trim()
                        if (sha && !/^[a-f0-9]{64}$/i.test(sha)) { setError('SHA-256 应为 64 位十六进制字符。'); return }
                        const body = { url }
                        if (download.file.trim()) body.file = download.file.trim()
                        if (sha) body.sha256 = sha
                        post('model/download', body, '下载模型', null, { pollDuring: true })
                      },
                    })))),
            })) : null,
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '推理运行时',
              // 1.9.0：安装改成"直接装官方 Release 最新版"。这句必须写在卡头上，
              // 否则用户不知道点「安装最新版」会联网，也不会理解离线时为什么装了个旧版本。
              side: h('span', { className: 'nui-caption' }, '安装会直接取官方 Release 的最新版；离线时回退到插件内置版本'),
              testid: 'dnp-runtimes-card',
              children: h('div', { className: 'nui-rows' }, runtimeFamilyRows()),
            })),
      )
      }

      function renderSettings(settingsPane = 'connect') {
        if (!settings) return h(Card, { title: '设置', children: h('p', { className: 'nui-row-desc' }, '正在读取配置…') }, null)
        const updates = updatesOf(s)
        const args = startupArgsOf(s)
        /** Strata 的更新入口现在与 llama.cpp 同处「运行时更新」卡片；进度仍取自 state.strataUpdate。 */
        const strataView = (() => {
          const info = (backends && backends.strata) || {}
          const installed = info.available === true
          const st = (s.strataUpdate && typeof s.strataUpdate === 'object') ? s.strataUpdate : null
          const running = !!st && st.state === 'running'
          const failed = !!st && st.state === 'error'
          const done = !!st && st.state === 'done' && (() => {
            const at = Number(st.finishedAt) || 0
            return !at || Date.now() - at < 10 * 60 * 1000
          })()
          const disp = strataUpdateDisplay(st)
          const percent = disp.percent
          const stage = disp.stage
          // 更新可用性来自后端对 GitHub Release 最新版的检查；未检查/未知一律不算有更新。
          const strataUpdate = (updates && updates.strata && typeof updates.strata === 'object') ? updates.strata : null
          const updateChecked = !!(strataUpdate && strataUpdate.checked === true)
          const updateAvailable = !!(strataUpdate && strataUpdate.available === true)
          const latest = (strataUpdate && strataUpdate.latest) ? String(strataUpdate.latest) : ''
          const updateError = (strataUpdate && strataUpdate.error) ? String(strataUpdate.error) : ''
          return { info, installed, st, running, failed, done, percent, stage, updateChecked, updateAvailable, latest, updateError }
        })()
        return h('div', { className: 'nui-cols', 'data-layout': 'settings', 'data-settings-pane': settingsPane },
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '服务与接入',
              side: settingsDirty ? h(Tag, { tone: 'warn' }, '有未保存修改') : h('span', { className: 'nui-caption' }, '保存后立即生效，无需重启'),
              testid: 'dnp-settings-service',
              children: h(React.Fragment, null,
                h('div', { className: 'nui-rows' },
                  h(Field, {
                    id: 'dnp-port', label: '服务端口', value: settings.frontPort, inputMode: 'numeric',
                    disabled: disabled, hint: '0 表示自动分配；固定端口范围 1–65535。', testid: 'dnp-port-input',
                    onChange: (v) => editSetting('frontPort', v.replace(/[^\d]/g, '')),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-lan-access', label: '允许局域网访问', desc: exposureText(s),
                    checked: settings.lanAccess, disabled: disabled, testid: 'dnp-lanAccess',
                    onChange: (v) => editSetting('lanAccess', v),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-lan-noauth', label: '局域网免 Token（仅推理）',
                    desc: '仅对同网段的模型推理请求免 Token（/v1/*，如 GET /v1/models、POST /v1/chat/completions；在浏览器里直接打开 /v1 只做探活）。配置、引擎、下载等控制面仍要求 Token 或本机来源。',
                    checked: settings.lanNoAuth, disabled: disabled || !settings.lanAccess, testid: 'dnp-lanNoAuth',
                    onChange: (v) => editSetting('lanNoAuth', v),
                  }),
                  h(Field, {
                    id: 'dnp-token', label: sec.hasToken ? '更换 API Token（已设置：' + (sec.tokenHint || '••••') + '）' : 'API Token',
                    type: 'password', value: settings.apiToken, disabled: disabled || settings.clearToken,
                    wide: true, testid: 'dnp-token-input',
                    autoComplete: 'new-password',
                    placeholder: sec.hasToken ? '••••••••（留空保持现有）' : '未设置（建议 ≥32 字节随机串）',
                    hint: '留空保留现有 Token；不会把遮罩值写回配置；≥16 字符。',
                    onChange: (v) => editSetting('apiToken', v),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-clear-token', label: '明确清除已有 Token',
                    desc: '打开后保存会清空 apiToken（局域网免 Token 时也会影响控制面鉴权）。',
                    checked: settings.clearToken, disabled: disabled, testid: 'dnp-clearToken',
                    onChange: (v) => editSetting('clearToken', v),
                  })),
                h('div', { className: 'dnp-sect-gap' }, renderAddressRow('dnp-settings-api-url')),
                sec.tokenWeak ? h(Note, { tone: 'warn', title: 'Token 偏短', children: '现有 Token 小于 16 字符，建议换成 ≥32 字节随机串。' }) : null,
                sec.exposure.lanOpen && sec.exposure.lanNoAuth
                  ? h(Note, {
                    tone: 'warn', title: '局域网免 Token 已开启：同网段设备可直接调用模型',
                    testid: 'dnp-lan-risk',
                    children: '控制面（配置 / 引擎 / 下载）仍要求 Token 或本机来源。如果这台机器在不可信网络里，请关闭「局域网推理免 Token」或改回 127.0.0.1。',
                  })
                  : null,
                h('div', { className: 'dnp-actions' },
                  h(Btn, {
                    label: pending === '保存设置' ? '保存中…' : '保存设置', kind: 'primary', 'data-testid': 'dnp-settings-save',
                    disabled: disabled, loading: pending === '保存设置', onClick: saveSettings,
                  }),
                  h(Btn, { label: '还原为已保存值', kind: 'ghost', small: true, disabled: busy, onClick: () => { setSettings(settingsFrom(c)); gate.current.settingsDirty = false; setSettingsDirty(false) } }))),
            })),
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '运行环境',
              side: h('span', { className: 'nui-caption' }, sec.configFile || '配置文件路径未返回'),
              testid: 'dnp-settings-env',
              children: h(React.Fragment, null,
                h('div', { className: 'nui-rows' },
                  h(Field, { id: 'dnp-display-name', label: '显示名称', value: settings.displayName, disabled, wide: true, onChange: (v) => editSetting('displayName', v) }),
                  h(Field, { id: 'dnp-data-root', label: '数据目录', value: settings.dataRoot, mono: true, wide: true, disabled, hint: '模型在 Mods/（按格式分 GGUF、FLM、ONNX、Strata），运行时在 runtimes/；必须是用本机绝对路径。', onChange: (v) => editSetting('dataRoot', v) }),
                  /**
                   * 1.9.79：**框架更新下载镜像**。后端从 1.9.6 起就支持 updateMirror（默认 gh-proxy
                   * 国内镜像，失败依次回退 hk.gh-proxy → GitHub 对象存储直链 → github.com 原址），
                   * 但面板一直没有这个输入框 —— 下载失败时的错误文案却写着「可在面板「下载镜像」里填一个
                   * https 前缀」，用户照着找根本找不到。这里补上入口。
                   */
                  h(Field, {
                    id: 'dnp-update-mirror', label: '运行时更新镜像（可留空）', value: settings.updateMirror, mono: true, wide: true, disabled,
                    hint: '留空 = 默认国内镜像 https://gh-proxy.com/（失败自动回退 https://hk.gh-proxy.com/）；填 off = 直连 GitHub；也可填其它 https:// 镜像前缀。用于 llama.cpp / FLM / Strata 的更新检查、安装与更新下载，不影响模型下载。',
                    onChange: (v) => editSetting('updateMirror', v),
                  }),
                  RUNTIME_IDS.filter((id) => frameApplicable(id)).map((id) => {
                    /**
                     * 1.9.79：Strata 的路径**自动探测**（来自 state.backends.strata.python），不再手填。
                     * 它的装/更新都在「推理运行时」卡片里；这里只读展示，避免用户填了也不生效。
                     */
                    const strataProbe = id === 'strata' ? (((s.backends || {}).strata) || {}) : null
                    return h(Field, {
                      key: id, id: 'dnp-runtime-path-' + id, label: (id === 'strata' ? 'Strata Terminal' : ((modeOf(id) || {}).label || id)) + ' 可执行文件',
                      value: id === 'strata'
                        ? String(strataProbe.python || (strataProbe.available ? '' : '（未探测到：先在「推理运行时」里安装）'))
                        : settings.runtimePaths[id],
                      // 第三轮 UI-06：Strata 路径由后端自动探测（settingsPatch 也不提交 strata 键），
                      // 必须始终只读；旧代码 `disabled,` 简写取的是外层 busy/conflict 的 disabled 变量，
                      // 空闲时输入框可编辑、保存却被静默丢弃并回弹。
                      mono: true, wide: true, disabled: id === 'strata' ? true : disabled,
                      hint: id === 'flm'
                        ? '指定 flm.exe；留空由插件自动探测。'
                        : (id === 'strata'
                          ? (strataProbe.available
                            ? '自动探测结果（Strata ' + (strataProbe.version || '') + '）；装/更新用「推理运行时」卡片，这里只读。'
                            : '未探测到 Strata：用「推理运行时」卡片里的「安装最新版」。')
                          : '指定该后端的 llama-server.exe；不要混用不同运行时。'),
                      onChange: id === 'strata' ? undefined : (v) => editSetting(id, v, 'runtimePaths'),
                    })
                  }),
                  /**
                   * 1.9.79：Strata 的「安装路径 / 启动超时 / 数据目录」三个手填项**已删除**（用户要求）。
                   *
                   * 现在它和 llama.cpp 一样由插件管理：装到 `<dataRoot>/runtimes/Strata`、
                   * 数据用 `<dataRoot>/Mods/Strata`、路径自动探测。留着手填框只会让用户以为
                   * 「填了才生效」，而实际代码根本不读它们。配置键仍保留（兼容旧配置，不影响运行）。
                   */
                  // 1.9.15：没有 NPU 时「迁移 FLM 模型目录」也没意义，一起隐藏
                  frameVisible('flm')
                    ? (confirming === 'migrateFlm'
                      ? h('span', { className: 'dnp-confirm' }, '确认迁移 FLM 模型目录？会移动现有模型文件。',
                        h(Btn, { label: '确认迁移', kind: 'danger', small: true, 'data-testid': 'dnp-flm-migrate-confirm', disabled: busy || conflict, onClick: () => { setConfirming(''); post('flm/migrate', {}, '迁移 FLM 模型目录') } }),
                        h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                      : h(Btn, { label: '迁移 FLM 模型目录', kind: 'ghost', small: true, 'data-testid': 'dnp-flm-migrate', disabled: busy || conflict, onClick: () => setConfirming('migrateFlm') }))
                    : null,
                  h(Btn, { label: '保存设置', kind: 'secondary', small: true, disabled: disabled, onClick: saveSettings })),
                sec.configDrift.length
                  ? h(Note, { tone: 'warn', title: '配置与 profile 默认值不一致', children: '字段：' + sec.configDrift.join('、') + '（自动修正告警见自检）' })
                  : null),
            })),
          npuHidden ? null : h('div', { className: 'nui-sect' },
            h(Card, {
              title: 'AMD OGA · NPU 预填充 + iGPU 解码',
              side: h(Tag, { tone: oga.ready === true ? 'ok' : 'warn' }, oga.ready === true ? '环境就绪' : '尚未就绪'),
              testid: 'dnp-settings-oga',
              children: h(React.Fragment, null,
                h('p', { className: 'nui-row-desc' }, '需要匹配硬件与 SDK 的正式 OGA 环境；「一键部署」只自动化 Python 3.12 / venv / AMD OGA wheel / 回填配置，AMD Ryzen AI SDK 与 hybrid 模型包仍需人工准备，也不会把两个独立模型伪装成混合推理。'),
                h('div', { className: 'nui-rows' },
                  h(Field, { id: 'dnp-oga-python', label: 'OGA Python 可执行文件', value: settings.oga.pythonExe, mono: true, wide: true, disabled, hint: '已安装 AMD OGA 依赖的 Python 环境。', onChange: (v) => editSetting('pythonExe', v, 'oga') }),
                  h(Field, { id: 'dnp-oga-sdk', label: 'AMD SDK 根目录', value: settings.oga.sdkRoot, mono: true, wide: true, disabled, onChange: (v) => editSetting('sdkRoot', v, 'oga') }),
                  h(Field, { id: 'dnp-oga-model', label: 'hybrid ONNX 模型包目录', value: settings.oga.modelDir, mono: true, wide: true, disabled, hint: '同一个模型包必须同时支持 NPU 预填充与 iGPU 解码。', onChange: (v) => editSetting('modelDir', v, 'oga') })),
                oga.reason ? h('p', { className: 'nui-row-note' }, '探测结果：' + oga.reason) : null,
                oga.versionNote ? h('p', { className: 'nui-row-note' }, oga.versionNote) : null,
                h('p', { className: 'nui-row-note', 'data-testid': 'dnp-settings-oga-setup-state' },
                  '一键部署：' + setupStatusText(setup.status) + (setupSteps.length ? '（' + setupDone + '/' + setupSteps.length + ' 步）' : '') +
                  (setup.status === 'idle' ? '。去「启动」页选择「AMD 混合 · ONNX Runtime GenAI」，在提示卡里点「一键部署 OGA 环境」。' : '。')),
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: '保存设置', kind: 'secondary', small: true, disabled: disabled, onClick: saveSettings }),
                  h(Btn, { label: '去启动页一键部署', kind: 'ghost', small: true, disabled: busy, onClick: () => goto('start') }))),
            })),
          /**
           * 1.9.82：懒加载 / 显存策略（用户要求：保留响应速度的前提下压低显存）。
           *
           * 四个旋钮各自解决一类问题，互不重叠：
           *   - 显存余量阈值：GPU 快满时按 LRU 收一个空闲槽位（不等 idleSec）；
           *   - 自适应空闲：加载越慢的模型回收越保守；
           *   - 抢占常驻：只有显存告急才动用户的「常驻」；
           *   - Strata 空闲卸载：引擎级卸权重，服务保活，比整进程回收快。
           */
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '懒加载与显存',
              side: h(Tag, { tone: 'neutral' }, settings.lazyLoad.enabled ? '按需 + 压力回收' : '仅按空闲回收'),
              testid: 'dnp-settings-lazy',
              children: h(React.Fragment, null,
                h('p', { className: 'nui-row-desc' }, '显存优先于空闲计时：GPU 剩余显存低于阈值时按 LRU 回收一个空闲槽位；加载慢的模型回收更保守；Strata 闲置后只卸权重、服务保活。'),
                h('div', { className: 'nui-rows' },
                  h(SwitchRow, {
                    id: 'dnp-lazy-enabled', label: '按需加载', testid: 'dnp-lazy-enabled',
                    desc: '关掉后完全按每个槽位的「空闲 N 秒」回收，不做显存压力回收。',
                    checked: settings.lazyLoad.enabled, disabled,
                    onChange: (v) => editSetting('enabled', v, 'lazyLoad'),
                  }),
                  h(Field, {
                    id: 'dnp-lazy-minfree', label: '显存余量阈值（MB）', type: 'number', testid: 'dnp-lazy-minfree',
                    value: settings.lazyLoad.minFreeVramMB, disabled,
                    hint: 'GPU 剩余显存低于它时，回收最久未用的空闲槽位；0 = 关闭压力回收。',
                    onChange: (v) => editSetting('minFreeVramMB', v, 'lazyLoad'),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-lazy-adaptive', label: '按加载耗时自适应', testid: 'dnp-lazy-adaptive',
                    desc: '加载越慢的模型，空闲回收越保守（上限 900 秒），避免刚用完就被卸、下次要等很久。',
                    checked: settings.lazyLoad.adaptiveIdle, disabled,
                    onChange: (v) => editSetting('adaptiveIdle', v, 'lazyLoad'),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-lazy-moe-auto', label: 'MoE 专家自动分层', testid: 'dnp-lazy-moe-auto',
                    desc: 'llama.cpp 的 MoE 模型：显存够就全放 GPU；不够就把前 N 层专家留 CPU（--n-cpu-moe）。你手填了 n-cpu-moe / cpu-moe / -ot 时不干预。',
                    checked: settings.lazyLoad.moeAuto, disabled,
                    onChange: (v) => editSetting('moeAuto', v, 'lazyLoad'),
                  }),
                  h(SwitchRow, {
                    id: 'dnp-lazy-preempt', label: '显存告急时允许回收常驻模型', testid: 'dnp-lazy-preempt',
                    desc: '默认不动「常驻」；打开后显存低于阈值一半时，常驻也按 LRU 一起回收。',
                    checked: settings.lazyLoad.preemptKeepLoaded, disabled,
                    onChange: (v) => editSetting('preemptKeepLoaded', v, 'lazyLoad'),
                  }),
                  h(Field, {
                    id: 'dnp-lazy-strata-idle', label: 'Strata 空闲卸载（秒）', type: 'number', testid: 'dnp-lazy-strata-idle',
                    value: settings.lazyLoad.strataIdleUnloadSec, disabled,
                    hint: '闲置后只卸模型权重、引擎保活，下次请求重新加载；0 = 关闭（仍按其它规则回收整个引擎）。',
                    onChange: (v) => editSetting('strataIdleUnloadSec', v, 'lazyLoad'),
                  }),
                  h(Field, {
                    id: 'dnp-lazy-strata-vram', label: 'Strata 加载显存门槛（MB）', type: 'number', testid: 'dnp-lazy-strata-vram',
                    value: settings.lazyLoad.strataMinFreeVramMB, disabled,
                    hint: '剩余显存不足时不加载（503），避免把别的模型挤爆；0 = 不检查。',
                    onChange: (v) => editSetting('strataMinFreeVramMB', v, 'lazyLoad'),
                  })),
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: '保存设置', kind: 'secondary', small: true, disabled: disabled, onClick: saveSettings }))),
            })),
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: 'GPU 设备绑定 · 多显卡',
              side: h(Tag, { tone: 'neutral' }, deviceInventory.length ? '已探测 ' + deviceInventory.length + ' 个后端' : '尚未探测'),
              testid: 'dnp-settings-device',
              children: h(React.Fragment, null,
                h('p', { className: 'nui-row-desc' }, '同一张卡在不同后端下的设备号可能不同（Vulkan0 ≠ CUDA0），所以按后端分别指定。留空 = 交给驱动自动挑；绑定一改，已加载的引擎会被回收，下次启动按新设备拉起。'),
                h('div', { className: 'nui-rows' },
                  DEVICE_BINDING_BACKENDS.filter((id) => frameVisible(id)).map((id) => {
                    const inv = deviceInventory.find((x) => x && x.backend === id) || null
                    /**
                     * 1.9.79：Strata 的 `--gpu <n>` 要的是**物理卡序号**（不是后端内设备号），
                     * 所以它的候选取自 health 里的物理 GPU 列表，而不是某个后端的 devices。
                     *
                     * 1.9.80：两种来源统一成 `{ raw, value, label }`，文案全部由
                     * `gpuDisplayLabel()` 生成——之前两条路径各写各的名字，同一张卡在同一张
                     * 卡片里出现 `AMD RX 9070 XT 16G` 与 `0 AMD Radeon RX 9070 XT 16G` 两种写法。
                     */
                    const isStrataBind = id === 'strata'
                    const physicalGpus = ((health.items || []).find((x) => x && x.id === 'gpu') || {}).gpus || []
                    const candidates = isStrataBind
                      ? (() => {
                        const cards = physicalGpus.filter((g) => g && !g.virtual)
                        // ECC 只属于支持它的 NVIDIA 卡；AMD 卡再怎么回退也不会带上（见 gpuEccTag）
                        const names = cards.map((g) => {
                          const ecc = gpuEccTag(g)
                          return gpuDisplayLabel(g) + (ecc ? ' · ' + ecc : '')
                        })
                        /**
                         * 1.9.80：序号只进 value，不进文案——用户明确要求下拉里别再出现「0 / 1」。
                         * 只有**同名同容量的重复卡**（双 4090 这类）才在文案尾部缀「（卡 N）」：
                         * 否则两个选项长得一模一样，用户根本没法选。本机两种不同型号的卡不受影响。
                         */
                        const dup = new Set(names.filter((l, i) => names.indexOf(l) !== i))
                        return cards.map((g, i) => {
                          const label = dup.has(names[i]) ? names[i] + '（卡 ' + g.index + '）' : names[i]
                          return { raw: label, value: String(g.index), label }
                        })
                      })()
                      : (inv && Array.isArray(inv.devices) ? inv.devices : []).map((raw) => {
                        const parsed = parseDeviceId(raw)
                        const short = deviceShortName(raw)
                        // 1.9.5：支持 ECC 的卡缀上 ON/OFF，容量少 1G 时不再莫名其妙。
                        // 1.9.80：只认真正属于这张卡的 ECC，跨厂商不再回退（见 eccTagOf）。
                        const ecc = eccTagOf(id, raw, physicalGpus)
                        return { raw, value: parsed.id, label: ecc ? short + ' · ' + ecc : short }
                      })
                    /**
                     * 1.9.108：枚举到 **≥2 张** 该后端的卡时，补一个「双卡均衡」选项。
                     *
                     * 用户场景：Tesla T10 换成带 Vulkan 的驱动后，Vulkan 后端能同时看到
                     * AMD + NVIDIA 两张卡。那时「绑哪张」不该只有二选一 —— llama.cpp 的
                     * Vulkan 后端支持多设备 + 按显存比例切层（默认 --split-mode layer），
                     * 两张卡一起用能把更多专家/层留在显存里。
                     *
                     * 只在同一后端枚举到多张卡时出现（CUDA 只看到 NVIDIA、ROCm 只看到 AMD，
                     * 各自单卡时不会冒出来）。Strata 例外：它用物理卡序号且自己选卡，不参与。
                     */
                    if (!isStrataBind && candidates.length >= 2) {
                      const allValue = candidates.map((c) => c.value).join(',')
                      candidates.push({
                        raw: allValue,
                        value: allValue,
                        label: '双卡均衡（' + candidates.map((c) => c.label).join(' + ') + '）',
                      })
                    }
                    const has = candidates.length > 0
                    const current = settings.deviceBinding[id] || ''
                    // 文案里已经没有序号了，回显只能按 value 比（strata 的 value = 物理卡序号）
                    // 1.9.108：多设备值（Vulkan0,Vulkan1）逐段比对，任何一段在候选里就算认识
                    const known = !current
                      || candidates.some((c) => c.value === current || c.raw === current)
                      || (current.includes(',') && current.split(',').every((p) => candidates.some((c) => c.value === p.trim())))
                    const notInstalled = /未安装/.test((inv && inv.error) || '')
                    // 1.9.1：没装该后端时，说清「装哪个才能绑到哪张卡」。
                    // 用户问「已装 Vulkan，为什么绑定里没有 Tesla T4」——因为 NVIDIA 卡要靠 CUDA 后端报出来。
                    // 注意保留「未安装」三个字：既有测试与用户习惯都靠它一眼判断状态。
                    const vendorHint = (() => {
                      const want = id === 'llamacpp-cuda' ? 'nvidia' : id === 'llamacpp-rocm' ? 'amd' : ''
                      if (!want || !notInstalled) return ''
                      const cards = []
                      for (const x of (health.items || [])) {
                        if (!x || x.id !== 'gpu') continue
                        for (const g of (Array.isArray(x.gpus) ? x.gpus : [])) {
                          if (g && !g.virtual && g.vendor === want) cards.push(g)
                        }
                      }
                      if (!cards.length) return ''
                      return '该后端运行时未安装；' + cards.map((g) => g.name).join(' / ') + ' 要装上 ' + backendTitle(id) + ' 后端才能在这里选'
                    })()
                    const emptyText = has
                      ? ''
                      : (vendorHint || (inv && inv.error) || '该后端未安装或没有可用 GPU 设备')
                    // 1.9.2：这个后端装了、但没枚举到某张卡 → 如实说明，别让用户以为插件漏列。
                    // 1.9.3：后端会给出具体原因与修法（如 Tesla 处于 TCC 模式 → 切 WDDM），
                    //        有 reason 就用它，没有才退回通用说明。
                    const missingNote = (() => {
                      if (!has) return ''
                      if (!inv || !Array.isArray(inv.missing) || !inv.missing.length) return ''
                      const detailed = inv.missing.filter((m) => m && typeof m.reason === 'string' && m.reason)
                      if (detailed.length) return detailed.map((m) => m.reason).join(' ')
                      const names = inv.missing.map((m) => m && m.name).filter(Boolean).join(' / ')
                      return names + ' 没有出现在此后端的设备列表里：这个后端在系统层看不到它（多为驱动未提供此后端支持），不是插件漏列'
                    })()
                    return h('div', { className: 'nui-row', key: id, 'data-testid': 'dnp-device-row-' + id },
                      h('div', { className: 'nui-row-main' },
                        h('label', { className: 'nui-row-title', htmlFor: 'dnp-device-' + id }, backendTitle(id) + ' 用哪张卡'),
                        h('div', { className: 'nui-row-desc' }, has ? candidates.map((c) => c.label).join(' / ') : emptyText),
                        missingNote
                          ? h('div', { className: 'nui-row-desc', 'data-testid': 'dnp-device-missing-' + id }, missingNote)
                          : null),
                      h('div', { className: 'nui-row-ctl' },
                        // 未安装时给一个「去装」入口，而不是只让下拉框灰着
                        notInstalled
                          ? h(Btn, {
                            label: '安装最新版', kind: 'ghost', small: true, disabled: busy || conflict,
                            'data-testid': 'dnp-device-install-' + id,
                            // 1.9.73 修 P1-7：安装是长任务，必须放行轮询，否则进度条永远是空的
                            onClick: () => post('runtime/download', { id }, '安装 ' + backendTitle(id), null, { pollDuring: true }),
                          })
                          : null,
                        h('span', { className: 'nui-select-wrap dnp-device-select-wrap' },
                          h('select', {
                            id: 'dnp-device-' + id, className: 'nui-select', disabled: disabled || !has,
                            'data-testid': 'dnp-device-select-' + id, value: current,
                            onChange: (e) => editSetting(id, e.target.value, 'deviceBinding'),
                          },
                            h('option', { value: '' }, '自动'),
                            // 1.9.2：选项只显示「哪张卡」，设备号留在 value 里参与绑定。
                            // 这一行标题已经是「GGUF · Vulkan 用哪张卡」，再缀 Vulkan0 是废话。
                            // 1.9.80：label/value 都来自 candidates，文案与 Strata 行完全同源。
                            candidates.map((c) => h('option', { key: c.raw, value: c.value }, c.label)),
                            current && !known ? h('option', { value: current }, current + '（当前未探测到，可能还没装该后端）') : null))))
                  })),
                h('p', { className: 'nui-row-note' }, '启动后自检会核验「实际落卡」：日志里报的不是你选的设备会在自检里标红；跑在 CPU 上也会标红。'),
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: '保存设置', kind: 'secondary', small: true, disabled: disabled, onClick: saveSettings }))),
            })),
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '运行时更新',
              side: h(React.Fragment, null,
                h('span', { className: 'nui-caption' }, updates.checkedAt ? '上次检查 ' + clockText(updates.checkedAt) : '尚未检查'),
                h(Btn, {
                  label: updates.checking || pending === '检查更新' ? '检查中…' : '检查更新', kind: 'ghost', small: true, icon: 'refresh',
                  'data-testid': 'dnp-check-updates', disabled: busy || conflict,
                  onClick: () => post('updates/check', {}, '检查更新', (data) => {
                    const next = { ...(data || {}) }
                    delete next.ok
                    absorb({ updates: next }, true)
                  }),
                })),
              testid: 'dnp-updates-card',
              children: h(React.Fragment, null,
                h('p', { className: 'nui-row-note', 'data-testid': 'dnp-updates-scope-note' }, '本卡片统一管理 llama.cpp 与 Strata 的运行时更新。'),
                updates.items.length
                  ? h('div', { className: 'nui-rows' }, updates.items.map((item) => {
                    const assets = item.assets && typeof item.assets === 'object' ? Object.keys(item.assets) : []
                    const variants = Array.isArray(item.variants) ? item.variants.filter((v) => v && v.id) : []
                    const outdated = variants.filter((v) => v.available)
                    const variantShort = (id) => String(id || '').replace(/^llamacpp-/, '').toUpperCase()
                    const currentText = variants.length
                      ? (variants.filter((v) => v.installed).map((v) => variantShort(v.id) + ' ' + (v.current || '未知')).join(' / ') || '未安装')
                      : (item.current || '未知')
                    const confirmBtn = (variantId, label, testId) => h(Btn, {
                      key: variantId || item.id, label, kind: 'danger', small: true, 'data-testid': testId, disabled: busy || conflict,
                      onClick: () => {
                        setConfirming('')
                        post('update', { id: item.id, ...(variantId ? { variant: variantId } : {}) }, '安装运行时更新')
                      },
                    })
                    return h(Row, {
                      key: item.id,
                      testid: 'dnp-update-' + item.id,
                      title: h(React.Fragment, null, item.label || item.id,
                        item.available ? h(Tag, { tone: 'warn' }, '可更新') : h(Tag, { tone: 'ok' }, '最新')),
                      desc: '当前 ' + currentText + ' → 最新 ' + (item.latest || '未知')
                        + (outdated.length ? '（可更新：' + outdated.map((v) => variantShort(v.id)).join(' / ') + '）' : ''),
                      note: outdated.length
                        ? '可更新后端：' + outdated.map((v) => backendTitle(v.id)).join(' / ')
                        : (assets.length ? '可更新后端：' + assets.map((k) => backendTitle(k)).join(' / ') : (item.page || '')),
                      ctl: confirming === 'update:' + item.id
                        ? h('span', { className: 'dnp-confirm' }, '确认安装更新？',
                          ...(outdated.length > 1
                            ? outdated.map((v) => confirmBtn(v.id, '确认更新 ' + variantShort(v.id), 'dnp-update-confirm-' + item.id + '-' + v.id))
                            : [confirmBtn(outdated.length === 1 ? outdated[0].id : '', '确认安装', 'dnp-update-confirm-' + item.id)]),
                          h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                        : item.available
                          ? h(Btn, { label: '安装更新', kind: 'secondary', small: true, 'data-testid': 'dnp-update-install-' + item.id, disabled: busy || conflict, onClick: () => setConfirming('update:' + item.id) })
                          : h(Tag, { tone: 'neutral' }, '已是最新'),
                    })
                  }))
                  : h('p', { className: 'nui-row-desc' }, '尚未拉取到更新信息；点右上「检查更新」。'),

                strataView.installed
                  ? h(Row, {
                    key: 'strata-update',
                    testid: 'dnp-update-strata',
                    title: h(React.Fragment, null, 'Strata',
                      h(Tag, { tone: 'ok' }, '已安装'),
                      strataView.info.version ? h(Tag, { tone: 'neutral', 'data-testid': 'dnp-update-strata-version' }, strataView.info.version) : null,
                      strataView.updateAvailable ? h(Tag, { tone: 'warn', 'data-testid': 'dnp-update-strata-available' }, '可更新') : null,
                      strataView.running ? h(Tag, { tone: 'info' }, '更新中' + (strataView.percent != null ? ' ' + strataView.percent + '%' : '')) : null,
                      strataView.done ? h(Tag, { tone: 'ok' }, strataView.st.version ? '已更新到 ' + strataView.st.version : '更新完成') : null,
                      strataView.failed ? h(Tag, { tone: 'warn' }, '更新失败') : null),
                    desc: (() => {
                      const cur = strataView.info.version || '版本未知'
                      if (strataView.updateAvailable && strataView.latest) return '当前 ' + cur + ' → 最新 ' + strataView.latest + ' · 更新会用新版本接管下一次启动'
                      if (strataView.running || strataView.done || strataView.failed) return '当前 ' + cur + ' · 更新会用新版本接管下一次启动'
                      if (strataView.updateError) return '当前 ' + cur + ' · 无法检查最新版本'
                      if (strataView.updateChecked && strataView.info.version) return '当前 ' + cur + ' · 已是最新版本'
                      return '当前 ' + cur + ' · 尚未检查更新'
                    })(),
                    note: strataView.running
                      ? ('更新中：' + (strataView.stage || '处理中…'))
                      : strataView.failed
                        ? ('更新失败：' + String(strataView.st.error || strataView.st.reason || '未知原因'))
                        : strataView.done
                          ? ('更新完成' + (strataView.st.version ? '：Strata ' + strataView.st.version : ''))
                          : strataView.updateError
                            ? ('检查最新版本失败：' + strataView.updateError)
                            : '和 llama.cpp 一样在这里检查更新；Strata 的更新是独立任务，不会停止正在运行的 llama.cpp。',
                    ctl: h(React.Fragment, null,
                      strataView.running
                        ? h('div', {
                          className: 'nui-progress' + (strataView.percent != null ? '' : ' is-indet'),
                          role: 'status', 'data-testid': 'dnp-runtime-progress-strata',
                          'aria-label': '正在更新 Strata：' + (strataView.stage || '处理中'),
                        }, strataView.percent != null ? h('i', { style: { width: strataView.percent + '%' } }) : null)
                        : null,
                      (strataView.running || pending === '更新 Strata')
                        ? h(Btn, {
                          label: '更新中…', kind: 'secondary', small: true,
                          'data-testid': 'dnp-runtime-update-strata', disabled: busy || conflict || strataView.running,
                          title: '正在更新 Strata 本体（与当前 llama.cpp 推理互不影响）',
                          onClick: () => post('strata/update', {}, '更新 Strata', (data) => {
                            if (data && data.state) absorb({ strataUpdate: data.state }, true)
                          }, { pollDuring: true }),
                        })
                        : (strataView.updateAvailable && !strataView.done)
                          ? h(Btn, {
                            label: '安装更新', kind: 'secondary', small: true,
                            'data-testid': 'dnp-runtime-update-strata', disabled: busy || conflict,
                            title: '检查并更新 Strata 本体（与当前 llama.cpp 推理互不影响）',
                            onClick: () => post('strata/update', {}, '更新 Strata', (data) => {
                              if (data && data.state) absorb({ strataUpdate: data.state }, true)
                            }, { pollDuring: true }),
                          })
                          : (strataView.updateChecked && !strataView.updateError && strataView.info.version)
                            ? h(Tag, { tone: 'neutral', 'data-testid': 'dnp-update-strata-latest' }, '已是最新')
                            : null)})
                  : null,
                // 1.9.11：这里原来直接 updates.errors.join('；')，而 errors 是
                // `[{id, error}, ...]` 结构——对象被字符串化成「[object Object]」，
                // 用户看到的就是一句毫无信息量的「检查更新出错 / [object Object]」。
                // 改成逐条渲染：取 error 正文（errText 兜住字符串/Error/对象），
                // 并用 label 标明是哪个框架出的错。
                updates.errors.length
                  ? h(Note, {
                    tone: 'warn', title: '检查更新出错', testid: 'dnp-updates-errors',
                    children: updates.errors.map((e2, i) => {
                      const id = e2 && typeof e2 === 'object' ? e2.id : ''
                      const raw = e2 && typeof e2 === 'object' ? e2.error : e2
                      const who = id ? (updatesLabel(id) + '：') : ''
                      return h('p', { key: i }, who + errText(raw))
                    }),
                  })
                  : null,
                /**
                 * 1.9.71：安装进度。
                 *
                 * 原来只有一条不确定动画，而且后端把安装做成了**同步阻塞 POST**，
                 * 于是「安装中」那几分钟里 state 的 progress 根本拿不到（前端 pending 期间
                 * 不轮询）——用户必须退出面板再进来才看得到进度。现在后端改成后台任务，
                 * 这里就能靠 3 秒轮询持续渲染。
                 *
                 * 有 total 走确定进度（千分比实测来自下载器的 got/total），没有就走不确定动画；
                 * 文案复用 downloadProgressText（同一套「不写死体积、不编百分比」的约定）。
                 */
                /* 1.9.71：安装进度/结果就地显示，不再要求用户退出面板重进（三种态各一段）。 */
                (() => {
                  const up = updates.progress
                  if (!up) return null
                  if (up.state === 'running') {
                    return h('div', { className: 'dnp-update-progress', 'data-testid': 'dnp-update-progress' },
                      h('div', {
                        className: 'nui-progress' + (Number(up.total) > 0 ? '' : ' is-indet'),
                        role: 'status',
                        'aria-label': '正在安装运行时更新',
                      }, h('i', Number(up.total) > 0
                        ? { style: { width: Math.min(100, Math.round((Number(up.got) || 0) / Number(up.total) * 100)) + '%' } }
                        : null)),
                      h('p', { className: 'nui-row-note', 'data-testid': 'dnp-update-progress-text' }, downloadProgressText(up)))
                  }
                  if (up.state === 'error') {
                    return h(Note, {
                      tone: 'warn', title: '运行时更新未完成', testid: 'dnp-update-progress',
                      children: errText(up.error || '未知错误'),
                    })
                  }
                  // done：给一句明确回执 + 可关闭（用既有 confirming 槽位做「知道了」，不新增 hook）
                  if (up.state === 'done' && confirming !== 'updateDone') {
                    /**
                     * 1.9.109：**完成回执不能写死「已是最新」**。
                     *
                     * 用户截图：装完 b13097 之后，列表正确地显示「可更新 b13097 → b13098」
                     * （官方在同一分钟又发了一版），而这张绿卡还写着「下方已刷新为『已是最新』」——
                     * 提示与列表自相矛盾，用户会以为更新没生效。
                     *
                     * 现在按刷新后的真实状态说话：还有可更新项就点名说清楚（当前 → 最新），
                     * 没有才说「已是最新」。
                     */
                    const still = (updates.items || []).filter((x) => x && x.available)
                    const head = still.length
                      ? '已安装完成，但检查发现官方又发布了新版本：'
                        + still.map((x) => (x.label || x.id) + ' ' + (x.current || '?') + ' → ' + (x.latest || '?')).join('、')
                        + '。可再点「安装更新」继续升级；'
                      : '已安装到最新版本，下方已刷新为「已是最新」。'
                    return h(Note, {
                      tone: 'ok', title: '运行时更新完成', testid: 'dnp-update-done',
                      actions: h(Btn, {
                        label: '知道了', kind: 'ghost', small: true, 'data-testid': 'dnp-update-done-close',
                        onClick: () => setConfirming('updateDone'),
                      }),
                      children: head + '正在运行旧引擎时，点「按当前选择重启」后生效。',
                    })
                  }
                  return null
                })(),
                // 1.9.0：「安装运行时」现在也会直接装最新版，这里只剩"把已装的升到最新"这一件事。
                // 不写清这句，用户会以为两个入口功能重复、不知道该点哪个。
                h('p', { className: 'nui-row-note', 'data-testid': 'dnp-updates-latest-note' },
                  '「安装最新版运行时」现在也会直接取官方 Release 的最新版；这里只用于把「已装」的版本升到最新。'),
                h('p', { className: 'nui-row-note' }, '「检查更新」会联网访问镜像地址；离线环境请保持关闭。')),
            })),
          h('div', { className: 'nui-sect' },
            h(Card, {
              title: '启动参数与诊断',
              side: h('span', { className: 'nui-caption' }, args.file || '启动参数文件未返回'),
              testid: 'dnp-settings-diag',
              children: h(React.Fragment, null,
                h('div', { className: 'nui-rows' },
                  // 1.9.15：启动参数按框架门控过滤。
                  // 用户截图里，无 NPU 的机器上仍显示「FastFlowLM (AMD NPU)」这一行，
                  // 和「引擎与硬件/推理模式」已经隐藏 FLM 自相矛盾——同一套门控必须贯穿。
                  args.entries.filter((entry) => frameVisible(entry.key)).map((entry) => {
                    const def = args.defaults.find((d) => d && d.key === entry.key)
                    return h(Row, {
                      key: entry.key,
                      testid: 'dnp-startup-args-' + entry.key,
                      title: h(React.Fragment, null, entry.label || entry.key,
                        entry.isDefault ? h(Tag, { tone: 'neutral' }, '默认') : h(Tag, { tone: 'info' }, '自定义')),
                      desc: h('span', { className: 'nui-mono' }, Array.isArray(entry.args) ? entry.args.join(' ') : ''),
                      note: def && Array.isArray(def.args) ? '默认值：' + def.args.join(' ') : '',
                    })
                  }),
                  args.strata.map((entry, i) => {
                    const id = String(entry.id || '')
                    return h(Row, {
                      key: 'strata-param-' + (id || i),
                      testid: 'dnp-startup-args-strata-' + (id || i),
                      title: h(React.Fragment, null, 'Strata',
                        h(Tag, { tone: 'info' }, '槽位生成'),
                        id ? h(Tag, { tone: 'neutral' }, id) : null),
                      desc: h('span', { className: 'nui-mono' }, Array.isArray(entry.args) ? entry.args.join(' ') : ''),
                      note: '由「模型」页该模型的启动参数与全局设置生成；切换 Strata 后端时 --backend / --gpu 会按目标厂商重新对齐；--ple、--vision、端口等启动时自动补齐，不写入 startup-args.json，也不受「重载/恢复默认启动参数」影响。',
                    })
                  }),
                  (!args.entries.length && !args.strata.length) ? h('div', { className: 'nui-empty' }, h('b', null, '还没有启动参数记录'), '点「重载启动参数文件」让后端生成默认模板。') : null),
                args.errors.length ? h(Note, { tone: 'warn', title: '启动参数文件有错误', children: args.errors.join('；') }) : null,
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: '重载启动参数', kind: 'secondary', small: true, 'data-testid': 'dnp-args-reload', disabled: busy || conflict, onClick: () => post('startup-args/reload', {}, '重载启动参数', (data) => { absorb({ startupArgs: stripOk(data) }, true) }) }),
                  h(Btn, { label: '打开参数文件', kind: 'ghost', small: true, 'data-testid': 'dnp-args-open', disabled: busy, onClick: () => post('startup-args/open', {}, '打开参数文件') }),
                  confirming === 'resetArgs'
                    ? h('span', { className: 'dnp-confirm' }, '确认恢复默认？会丢掉自定义参数。',
                      h(Btn, { label: '确认恢复', kind: 'danger', small: true, 'data-testid': 'dnp-args-reset-confirm', disabled: busy || conflict, onClick: () => { setConfirming(''); post('startup-args/reset', {}, '恢复默认启动参数', (data) => absorb({ startupArgs: stripOk(data) }, true)) } }),
                      h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: busy, onClick: () => setConfirming('') }))
                    : h(Btn, { label: '恢复默认启动参数', kind: 'ghost', small: true, 'data-testid': 'dnp-args-reset', disabled: busy || conflict, onClick: () => setConfirming('resetArgs') })),
                h('div', { className: 'dnp-actions' },
                  h(Btn, { label: diagnostics ? '重新读取诊断' : '读取诊断与日志', kind: 'secondary', small: true, 'data-testid': 'dnp-settings-diag-btn', disabled: busy, onClick: loadDetails })),
                diagnostics ? h('pre', { className: 'dnp-pre', 'data-testid': 'dnp-settings-diag-pre' }, JSON.stringify(diagnostics, null, 2)) : null,
                logs ? h('pre', { className: 'dnp-pre', 'data-testid': 'dnp-settings-logs-pre' }, Array.isArray(logs.lines) ? logs.lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') : JSON.stringify(logs, null, 2)) : null),
            })),
      )
      }

      function stripOk(data) {
        const out = { ...(data || {}) }
        delete out.ok
        return out
      }
      function exposureText(state) {
        const c2 = (state && state.config) || {}
        const addrs = Array.isArray(c2.lanAddresses) && c2.lanAddresses.length ? '本机地址 ' + c2.lanAddresses.join(' / ') : ''
        if (c2.lanAccess === true) return '开启后同网段设备可访问代理端口。' + (addrs ? addrs + '。' : '')
        return '关闭时只监听本机（127.0.0.1）。' + (addrs ? addrs : '')
      }

      const slotReadyCount = slots.filter((x) => x && x.ready).length
      /** 顶栏药丸只给短状态：长文案（如「推理已就绪」）由运行卡右上角 Tag 负责，避免同一句话出现两次。 */
      const shortStateText = view.key === 'running' ? '运行中'
        : view.key === 'warm' ? '引擎已启动'
          : view.key === 'starting' ? '启动中'
            : view.key === 'stopping' ? '停止中'
              : view.key === 'switching' ? '切换中'
                : view.key === 'error' ? '异常'
                  : '未运行'
      const portText = rt.front
        ? rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
        : String(c.actualPort || c.runtimePort || '—')
      const navBadge = (id2) => {
        if (id2 === 'models') return slots.length ? String(slots.length) : ''
        if (id2 === 'settings') return settingsDirty ? '未保存' : ''
        if (id2 === 'diag') return health.bad.length ? String(health.bad.length) : ''
        return ''
      }
      /**
       * 1.9.115：底部命令栏。只接真实动作（不造演示用的假命令）。
       * 写法沿用控制台惯例：一条命令 → 调一次既有后台事务，回执走 notice/error。
       */
      function runCmd(raw) {
        const line = String(raw || '').trim()
        if (!line) return
        const [c2, ...rest] = line.split(/\s+/)
        const arg = rest.join(' ')
        if (c2 === 'help') {
          setNotice('命令：help / status / start / stop / load / refresh / goto <start|models|settings|diag>')
          return
        }
        if (c2 === 'status') {
          setNotice('框架 ' + ((modeOf(c.backendPref) || {}).label || '未选择')
            + ' · 槽位 ' + slotReadyCount + '/' + slots.length + ' 在服务'
            + ' · 端口 ' + portText)
          return
        }
        if (c2 === 'start' || c2 === 'load') { startSelected('command'); return }
        if (c2 === 'stop') { stopRuntime('command'); return }
        if (c2 === 'refresh') { refresh(true); return }
        if (c2 === 'goto') {
          if (TABS.some((x) => x.id === arg)) setTab(arg)
          else setError('未知模块：' + (arg || '(空)') + '（可用：' + TABS.map((x) => x.id).join(' / ') + '）')
          return
        }
        setError('未知命令：' + c2 + '（输入 help 查看可用命令）')
      }
      const modelPaneItems = [
        { id: 'configured', label: '已配置', count: slots.length || '' },
        { id: 'library', label: '模型库' },
        { id: 'runtimes', label: '运行时' },
      ]
      const settingsPaneItems = [
        { id: 'connect', label: '服务接入' },
        { id: 'performance', label: '性能与设备' },
        { id: 'runtime', label: '运行环境' },
        { id: 'maintenance', label: '更新与诊断' },
      ]
      function renderSubnav(scope, label, items, active, setActive) {
        return h('div', { className: 'dnp-subnav-row' },
          h('div', { className: 'dnp-subnav', role: 'group', 'aria-label': label },
            items.map((it) => h('button', {
              key: it.id, type: 'button', className: 'dnp-subnav-btn',
              'aria-pressed': active === it.id,
              'data-testid': 'dnp-' + scope + '-pane-' + it.id,
              onClick: () => setActive(it.id),
            }, it.label, it.count ? h('span', { className: 'dnp-subnav-count' }, String(it.count)) : null))))
      }
      const tabLabelOf = (id2) => (TABS.find((x) => x.id === id2) || {}).label || id2
      return h('div', { className: 'nui-page dnp-v2', 'data-testid': 'dnp-page', 'aria-busy': pending ? 'true' : undefined },
        h('div', { className: 'dnp-shell' },
          h('header', { className: 'dnp-appbar' },
            h('div', { className: 'dnp-brand' },
              h('span', { className: 'dnp-brand-icon', 'aria-hidden': 'true' }, h(ChipIcon)),
              h('div', null,
                h('h1', { className: 'dnp-appbar-title' }, c.displayName || '燧心 · 本地推理'),
                h('span', { className: 'dnp-appbar-version' }, 'dsh-npu v' + VERSION))),
            h('div', { className: 'dnp-appbar-actions' },
              h('span', { className: 'dnp-status-pill', 'data-tone': view.tone || 'idle', 'data-testid': 'dnp-top-pill' },
                h(Dot, { tone: view.tone, live: view.live || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping' }),
                h('span', { 'data-testid': 'dnp-top-text' }, shortStateText)),
              h(Btn, {
                label: '刷新', kind: 'ghost', small: true, icon: 'refresh',
                'data-testid': 'dnp-refresh-top', disabled: busy, loading: !!pending, onClick: () => refresh(true),
              }),
              h(Btn, {
                label: '日志', kind: 'ghost', small: true, icon: 'folder',
                'data-testid': 'dnp-open-logs', disabled: busy,
                onClick: () => post('logs/open', {}, '打开日志'),
              }))),
          h('nav', {
            className: 'dnp-tabs', role: 'tablist', 'aria-label': '本地推理面板页签',
            onKeyDown: (e) => tabKey(e, TABS.findIndex((t2) => t2.id === tab)),
          },
          TABS.map((t2) => h('button', {
            key: t2.id, type: 'button', role: 'tab', id: 'dnp-tab-' + t2.id, className: 'dnp-tab',
            'aria-selected': tab === t2.id, 'aria-controls': 'dnp-panel-' + t2.id,
            'aria-label': t2.label + (t2.sub ? '：' + t2.sub : ''),
            title: t2.sub || undefined,
            tabIndex: tab === t2.id ? 0 : -1, 'data-testid': 'dnp-tab-' + t2.id,
            onClick: () => setTab(t2.id),
          },
          h('span', { className: 'dnp-tab-label' }, t2.label),
          navBadge(t2.id) ? h('span', {
            className: 'dnp-tab-badge',
            'data-warn': t2.id === 'settings' || t2.id === 'diag' ? '1' : undefined,
            'data-testid': 'dnp-tab-badge-' + t2.id,
          }, navBadge(t2.id)) : null))),
          readError ? h(Note, { tone: 'err', title: '读不到最新状态', testid: 'dnp-read-error', children: readError + '；当前显示的是上次快照。' }) : null,
          !state && !readError ? h(Note, { tone: 'warn', title: '正在读取状态', testid: 'dnp-loading', children: '正在读取状态（DSH 启动后第一次需要几秒枚举硬件与模型，之后会即时打开）。' }) : null,
          error ? h(Note, { tone: 'err', title: '操作未完成', testid: 'dnp-error', children: error }) : null,
          conflict ? h(Note, { tone: 'err', title: '配置冲突（409）', testid: 'dnp-conflict', children: '配置已在其他窗口修改：请先点「刷新」，检查草稿后再保存。写操作会保持禁用直到刷新成功。' }) : null,
          pending ? h('div', { role: 'status', 'aria-live': 'polite', 'data-testid': 'dnp-status-live' },
            h(Note, {
              tone: slow ? 'warn' : 'ok',
              title: pending === '下载模型' ? (slow ? '正在下载' : '处理中') : (slow ? '仍在等待响应' : '处理中'),
              children: h('div', { className: 'dnp-busy-line' }, h('span', { className: 'dnp-spinner', 'aria-hidden': 'true' }), h('span', null, pendingText)),
              testid: 'dnp-notice',
            })) : null,
          h('div', { className: 'nui-views', 'data-testid': 'dnp-views' }, TABS.map((t2) => h('div', {
            key: t2.id, id: 'dnp-panel-' + t2.id, role: 'tabpanel', className: 'nui-view',
            'aria-labelledby': 'dnp-tab-' + t2.id, hidden: tab !== t2.id, 'data-testid': 'dnp-panel-' + t2.id,
          }, t2.id === 'start'
            ? renderHomeV2()
            : t2.id === 'models'
              ? h(React.Fragment, null,
                renderSubnav('models', '模型页分区', modelPaneItems, modelPane, setModelPane),
                renderModels(modelPane))
              : t2.id === 'settings'
                ? h(React.Fragment, null,
                  renderSubnav('settings', '设置分区', settingsPaneItems, settingsPane, setSettingsPane),
                  settingsDirty ? h('span', { className: 'dnp-settings-dirty' }, '有未保存的修改') : null,
                  renderSettings(settingsPane))
                : renderDiag()))))
        ,
        notice ? h('div', { className: 'dnp-toast', role: 'status', 'aria-live': 'polite', 'data-testid': 'dnp-toast' },
          h('div', { className: 'dnp-toast-main' },
            h('div', { className: 'dnp-toast-title' }, '完成'),
            h('div', { className: 'dnp-toast-body' }, notice)),
          h('button', {
            type: 'button', className: 'dnp-toast-close', 'aria-label': '关闭提示',
            'data-testid': 'dnp-toast-close', onClick: () => setNotice(''),
          }, '×')) : null,
        renderSwitchConfirm(),
        renderHubPicker(),
        renderInstallPicker(),
        renderArgsDialog(),
        renderIdleDialog()
      )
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
    function apply(ctx) {
      ensureStyle()
      const registerAll = () => {
        const stopPanel = ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({ ctx }) }, PanelBody)
        let stopEntry
        try {
          // 1.9.19：图标换成负载圆环（收起态只有 16/18px 图标，负载必须在这里表达）。
          // label 是纯文本（侧边栏同时拿它做 aria-label 和 tooltip），
          // 展开态会显示在图标右边，所以只放静态名，不塞动态百分比——
          // 动态数字塞进 aria-label 会让读屏器每 2 秒播报一次。
          stopEntry = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 43, label: () => 'NPU' }, NpuSidebarGlyph)
        } catch (e) {
          stopPanel()
          throw e
        }
        return () => { try { stopEntry() } finally { stopPanel() } }
      }
      ctx.effect(() => typeof ctx.slots.inject === 'function'
        ? ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', registerAll))
        : registerAll(), 'dsh-npu: 推理管理面板')
    }
    return { apply, inject: ['slots', 'layout'], name: 'dsh-npu', version: VERSION, theme: 'auto' }
  },
})
