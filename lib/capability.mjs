/**
 * 推理框架的能力边界（单一事实来源）。
 *
 * 为什么要有这个文件：
 *   1.560 之前「能不能同时跑多个模型」这个判断散落在三处——
 *     `addSlot` 里一句 `if (!backend.startsWith('llamacpp')) throw`、
 *     前端下拉框的 `frameVisible()`、以及文档里的口头说明。
 *     改一处漏两处，用户就会看到「界面允许加、提交报错」或反过来。
 *
 * 现实约束（实测，不是偷懒）：
 *   - **llama.cpp** 有 router 模式（`--models-preset` INI），一个进程占一个端口，
 *     按请求的 model 字段拉起/换出子进程，所以能同时挂多个模型。
 *   - **FastFlowLM (flm)** 命令是 `flm serve <model_tag>`，**一次一个模型**，
 *     没有目录模式、没有 preset 文件（`flm --help` 里没有相关参数）。
 *   - **AMD OGA / hybrid** 是 onnxruntime-genai 的 hybrid 模型包，
 *     一个模型包就是一个 ONNX 目录，同样一次只能加载一个。
 *
 * 这两个是**二进制能力边界**，不是本项目没实现。所以 UI 必须如实反映：
 * 选 flm/OGA 时只能有一个模型槽，且不允许「添加第二个模型」。
 */

/** 能同时加载多个模型的框架（只有 llama.cpp 系，靠 router 模式） */
const MULTI_MODEL_BACKENDS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'llamacpp']

/**
 * 单模型框架：一次只能有一个模型槽。
 * 1.9.78 加 strata：Strata 的一个服务就是一个模型（preset = 一个 run config），
 * 每个槽位都要起一个独立的 runtime host。多个槽位技术上可行，但每个都要
 * 常驻一份模型/一条引擎进程，在 16GB 卡上几乎必然 OOM；先把边界说清楚，
 * 比让用户配出两个然后一起失败要好。
 */
const SINGLE_MODEL_BACKENDS = ['flm', 'strata-cuda', 'strata-hip', 'strata-sycl', 'amd-hybrid']
const STRATA_FAMILY = /^strata(?:-|$)/

/**
 * 框架是否支持同时加载多个模型。
 *
 * 判据用 `startsWith('llamacpp')` 而不是枚举列表，因为以后可能加新的
 * llama.cpp 后端（比如 SYCL），能力与后端名无关，与「是不是 llama.cpp」有关。
 */
export function supportsMultiModel(backend) {
  const b = String(backend || '')
  if (!b) return false
  return b.startsWith('llamacpp')
}

/**
 * 为什么这个框架只能有一个模型——给用户看的**具体**原因。
 * 返回空串表示没有限制。
 */
export function singleModelReason(backend) {
  const b = String(backend || '')
  if (supportsMultiModel(b)) return ''
  if (b === 'flm') {
    return 'FastFlowLM 的命令是 flm serve <模型>，一次只能服务一个模型；它没有目录扫描或 preset 文件模式，加第二个模型会被它自己拒绝。'
  }
  if (b === 'amd-hybrid') {
    return 'AMD OGA 的一个 hybrid 模型包就是一个 ONNX 目录，一次只能加载一个；多模型需要拆成多个模型包分别部署。'
  }
  if (STRATA_FAMILY.test(b)) {
    return 'Strata 一个引擎就是一个模型（一条 preset + 一个 runtime host）；它没有 llama.cpp 那种一个进程挂多个模型的 router 模式。'
  }
  return '该框架不支持同时加载多个模型。'
}

/**
 * 该框架下最多允许几个槽位（= 分流的模型数）。
 * 单模型框架返回 1，llama.cpp 返回 `Infinity`（真正的上限由 --models-max 管）。
 */
export function maxSlotsFor(backend) {
  return supportsMultiModel(backend) ? Infinity : 1
}

/**
 * 给面板的完整能力清单。
 *
 * 前端拿这份数据直接渲染，不再自己判断「哪些框架能加多个」——
 * 这样后端改了边界，前端不用跟着改，也不会出现两边不一致。
 */
export function capabilityMatrix() {
  const all = [...MULTI_MODEL_BACKENDS, ...SINGLE_MODEL_BACKENDS]
  return all.map((id) => ({
    id,
    multiModel: supportsMultiModel(id),
    maxSlots: supportsMultiModel(id) ? null : 1, // null = 不设上限（由 --models-max 管）
    reason: singleModelReason(id),
  }))
}

/**
 * 判断「在这个框架下，现有的槽位配置是否已经满了」。
 *
 * @param {string} backend        目标框架
 * @param {Array}  slots          当前全部槽位
 * @param {string} [excludeId]    排除某个槽位（编辑/替换自己时不该算作占用）
 * @returns {{full: boolean, count: number, max: number, reason: string}}
 */
export function slotQuota(backend, slots, excludeId) {
  const max = maxSlotsFor(backend)
  if (max === Infinity) return { full: false, count: 0, max: null, reason: '' }
  const list = Array.isArray(slots) ? slots : []
  const strata = STRATA_FAMILY.test(String(backend || ''))
  const count = list.filter((s) => s && s.id !== excludeId && (strata
    ? STRATA_FAMILY.test(String(s.backend || ''))
    : s.backend === backend)).length
  return {
    full: count >= max,
    count,
    max,
    reason: count >= max ? singleModelReason(backend) : '',
  }
}
