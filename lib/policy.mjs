/**
 * 后端选型：根据探测到的硬件，排出一条「先试谁、失败退给谁」的链。
 *
 * 规则（按用户定的优先级）：
 *   1. 有 NPU 且是 AMD  → FLM（NPU 原生） → ROCm → Vulkan
 *   2. 没有可用 NPU，看显卡厂商：
 *        NVIDIA → CUDA → Vulkan
 *        AMD    → ROCm → Vulkan
 *        Intel  → Vulkan
 *   3. 任何一步起不来，就往链子的下一项退；Vulkan 是最后的兜底，CPU 收底
 *
 * 注意：这里只产出「顺序 + 原因」，不判断某个构建是否真能跑。
 * 真跑得起来由 supervisor 实际 spawn + 健康探测确认，失败就落下一项。
 */

export const BACKENDS = {
  flm: {
    id: 'flm',
    label: 'FastFlowLM (AMD NPU)',
    runtime: 'flm',
    hardware: 'npu-amd',
  },
  'llamacpp-cuda': {
    id: 'llamacpp-cuda',
    label: 'llama.cpp · CUDA',
    runtime: 'llamacpp-cuda',
    hardware: 'gpu-nvidia',
  },
  'llamacpp-rocm': {
    id: 'llamacpp-rocm',
    label: 'llama.cpp · ROCm',
    runtime: 'llamacpp-rocm',
    hardware: 'gpu-amd',
  },
  'llamacpp-vulkan': {
    id: 'llamacpp-vulkan',
    label: 'llama.cpp · Vulkan（通用）',
    runtime: 'llamacpp-vulkan',
    hardware: 'gpu-any',
  },
  /**
   * 1.9.120：Strata 的三个后端变体（与 llama.cpp 的 CUDA/ROCm/Vulkan 并列可选）。
   * 1.9.122：删除旧 `strata` 自动模式；旧配置由 config.mjs 加载时迁移到具体变体。
   */
  'strata-cuda': {
    id: 'strata-cuda',
    label: 'Strata · CUDA',
    runtime: 'strata',
    hardware: 'gpu-nvidia',
  },
  'strata-hip': {
    id: 'strata-hip',
    label: 'Strata · HIP',
    runtime: 'strata',
    hardware: 'gpu-amd',
  },
  'strata-sycl': {
    id: 'strata-sycl',
    label: 'Strata · SYCL',
    runtime: 'strata',
    hardware: 'gpu-intel',
  },
}

/**
 * @param {{gpus: Array, npus: Array}} hw  detectHardware() 的结果
 * @returns {Array<{id: string, label: string, reason: string}>} 有序候选链
 */
export function planBackends(hw) {
  const plan = []
  const push = (id, reason) => {
    const b = BACKENDS[id]
    if (!b) return
    if (plan.some((p) => p.id === id)) return   // 去重
    plan.push({ id, label: b.label, reason })
  }

  const npus = (hw && hw.npus) || []
  const gpus = (hw && hw.gpus) || []

  const npu = npus.find((n) => n && n.vendor === 'amd') || null
  const realGpus = gpus.filter((g) => !g.virtual && g.vendor)
  const rank = { nvidia: 0, amd: 1, intel: 2, qualcomm: 3 }
  const gpu = realGpus.slice().sort((a, b) => (rank[a.vendor] ?? 9) - (rank[b.vendor] ?? 9))[0] || null

  // 1) FLM 只推荐给确实检测到 AMD NPU 的机器。
  //    判断走 backendSupportedByHardware，和框架更新的门控是同一份规则。
  if (backendSupportedByHardware('flm', hw)) push('flm', `AMD NPU：${npu ? npu.name : '已检测到'}`)

  /**
   * 2) 按显卡厂商排附加包。
   *
   * 1.9.44 修 D-5：原来只看「排名最高」的那一块卡（`gpu`），
   * 于是**双显卡机器**（本机：AMD RX 9070 XT + NVIDIA Tesla T10）
   * 永远只推 CUDA，ROCm 一次都不会出现 —— 哪怕 AMD 卡完全可用。
   *
   * 实测：
   *   planBackends({gpus:[AMD 9070XT, NVIDIA T4]})
   *     → [llamacpp-cuda, llamacpp-vulkan]      ← ROCm 被吞掉
   *   planBackends({gpus:[AMD 9070XT]})
   *     → [llamacpp-rocm, llamacpp-vulkan]
   *
   * 修法：遍历**所有**真实显卡，任何一块 NVIDIA 就推 CUDA、
   * 任何一块 AMD 就推 ROCm，而不是只判断选出来的那一块。
   * 这样双卡机器两个加速后端都能被推荐，用户可按需装哪个。
   * Vulkan 仍然作为通用兜底放在最后。
   */
  const nvidiaGpu = realGpus.find((g) => g.vendor === 'nvidia') || null
  const amdGpu = realGpus.find((g) => g.vendor === 'amd') || null
  if (nvidiaGpu) push('llamacpp-cuda', `NVIDIA 显卡：${nvidiaGpu.name}`)
  if (amdGpu) push('llamacpp-rocm', `AMD 显卡：${amdGpu.name}`)

  // 3) Vulkan 兜底：前面失败或没装附加包时用它
  push('llamacpp-vulkan', gpu ? '通用兜底，AMD / Intel / NVIDIA 都能跑' : '没认出显卡，先试 Vulkan')

  return plan
}

/** 给面板/日志看的一句话摘要 */
export function describePlan(plan) {
  return plan.map((p, i) => `${i + 1}. ${p.label}（${p.reason}）`).join(' → ')
}

/* ---------------------------------------------------------- 后端可用性 */

/**
 * 本机是否具备某个后端所需的硬件。
 *
 * 1.9.8：把「后端能不能在本机跑」的判断统一到这里，**不再让每个调用方各自写一份**。
 * 起因：框架更新页面单独判断「有没有 NPU」，与这里 `planBackends` 的规则重了两遍，
 * 于是出现「planBackends 已经不推荐 flm，但框架更新照样列出 FLM 可更新」的矛盾。
 *
 * `BACKENDS[id].hardware` 是唯一依据：
 *   npu-amd   → 必须有 AMD NPU（FLM 只能跑在 AMD XDNA2 上）
 *   gpu-nvidia→ 必须有 NVIDIA 真卡（CUDA）
 *   gpu-amd   → 必须有 AMD 真卡（ROCm）
 *   gpu-any   → 有任意真卡即可（Vulkan）；没显卡也能跑 CPU，所以恒为 true
 *
 * @param {string} id 后端 id（flm / llamacpp-vulkan / llamacpp-rocm / llamacpp-cuda）
 * @param {{gpus?: Array, npus?: Array}} hw detectHardware() 的结果
 * @returns {boolean}
 */
export function backendSupportedByHardware(id, hw) {
  const spec = BACKENDS[id]
  if (!spec) return false
  const gpus = (hw && Array.isArray(hw.gpus) ? hw.gpus : []).filter((g) => g && !g.virtual && g.vendor)
  const npus = hw && Array.isArray(hw.npus) ? hw.npus : []
  switch (spec.hardware) {
    case 'npu-amd':
      return npus.some((n) => n && n.vendor === 'amd')
    case 'gpu-nvidia':
      return gpus.some((g) => g.vendor === 'nvidia')
    case 'gpu-amd':
      return gpus.some((g) => g.vendor === 'amd')
    case 'gpu-any':
      // Vulkan 有卡能加速、没卡也能退 CPU，不该因为「没显卡」把它藏掉
      return true
    case 'gpu-discrete':
      // 1.9.78：Strata 没有 CPU 路径，必须有 NVIDIA / AMD 真卡（Intel Arc 只支持 Linux，
      // 本插件跑在 Windows，所以不把它算进来）。
      return gpus.some((g) => g.vendor === 'nvidia' || g.vendor === 'amd')
    case 'gpu-intel':
      return gpus.some((g) => g.vendor === 'intel')
    default:
      return true
  }
}

/**
 * 本机可用的后端 id 列表（按 planBackends 的优先级排序）。
 * 框架更新、面板设备绑定等所有「按硬件决定显示哪些后端」的地方都用它。
 *
 * @param {{gpus?: Array, npus?: Array}} hw
 * @returns {string[]}
 */
export function availableBackends(hw) {
  return Object.keys(BACKENDS).filter((id) => backendSupportedByHardware(id, hw))
}
