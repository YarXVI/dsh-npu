/**
 * 通用启动准入守卫（Resource Launch Guard · 框架无关）。
 *
 * 解决问题：无论当前是哪个框架或外部程序（Strata、llama.cpp、FLM、OGA、ONNX TTS、
 * SD.cpp 或未托管进程）占用了显存/内存，只要 GPU 显存和/或系统内存接近耗尽，
 * 就在拉起新的框架/模型之前直接拒绝（HTTP 507 VramWatermarkError），避免 spawn 子进程后
 * 触发 OOM 500 崩溃，或误驱逐正在运行的模型会话。
 */

export const DEFAULT_GUARD_THRESHOLDS = Object.freeze({
  minFreeVramMB: 1024,
  minFreeRamMB: 3072,
  criticalFreeRamMB: 2048,
  vramSaturatedFreeRatio: 0.08,
  ramSaturatedFreeRatio: 0.06,
})

export function makeResourceLockError(message, detail = {}) {
  const err = new Error(String(message || '显存或内存已占满，已禁止拉起其他框架或模型'))
  err.name = 'VramWatermarkError'
  err.status = 507
  err.code = 'RESOURCE_EXHAUSTED'
  err.detail = detail
  return err
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function formatMB(mb) {
  const n = Number(mb)
  if (!Number.isFinite(n) || n < 0) return '未知'
  if (n >= 1024) return `${(n / 1024).toFixed(1)} GB`
  return `${Math.round(n)} MB`
}

function gpuFreeMB(gpu) {
  if (!gpu || typeof gpu !== 'object') return null
  const free = numOrNull(gpu.freeRealVramMB)
  if (free !== null) return free
  const total = numOrNull(gpu.vramTotalMB)
  const used = numOrNull(gpu.realVramUsedMB)
  if (total !== null && total > 0 && used !== null) {
    return Math.max(0, total - used)
  }
  return null
}

function normalizeThresholds(thresholds) {
  const t = thresholds && typeof thresholds === 'object' ? thresholds : {}
  return {
    minFreeVramMB: Number(t.minFreeVramMB) > 0
      ? Number(t.minFreeVramMB)
      : DEFAULT_GUARD_THRESHOLDS.minFreeVramMB,
    minFreeRamMB: Number(t.minFreeRamMB) > 0
      ? Number(t.minFreeRamMB)
      : DEFAULT_GUARD_THRESHOLDS.minFreeRamMB,
    criticalFreeRamMB: Number(t.criticalFreeRamMB) > 0
      ? Number(t.criticalFreeRamMB)
      : DEFAULT_GUARD_THRESHOLDS.criticalFreeRamMB,
    vramSaturatedFreeRatio: Number(t.vramSaturatedFreeRatio) > 0
      ? Number(t.vramSaturatedFreeRatio)
      : DEFAULT_GUARD_THRESHOLDS.vramSaturatedFreeRatio,
    ramSaturatedFreeRatio: Number(t.ramSaturatedFreeRatio) > 0
      ? Number(t.ramSaturatedFreeRatio)
      : DEFAULT_GUARD_THRESHOLDS.ramSaturatedFreeRatio,
  }
}

export function isGpuVramSaturated(gpu, thresholds = DEFAULT_GUARD_THRESHOLDS) {
  const free = gpuFreeMB(gpu)
  if (free === null) return false
  const th = normalizeThresholds(thresholds)
  if (free < th.minFreeVramMB) return true
  const total = numOrNull(gpu && gpu.vramTotalMB)
  if (total !== null && total > 0 && free / total <= th.vramSaturatedFreeRatio) return true
  return false
}

function describeGpu(gpu) {
  if (!gpu) return '目标显卡'
  const name = gpu.name ? `${gpu.id}（${gpu.name}）` : (gpu.id || '目标显卡')
  const free = gpuFreeMB(gpu)
  const total = numOrNull(gpu.vramTotalMB)
  if (free !== null && total !== null && total > 0) {
    return `${name} 剩余显存 ${formatMB(free)} / ${formatMB(total)}`
  }
  if (free !== null) return `${name} 剩余显存 ${formatMB(free)}`
  return name
}

function formatActiveOccupants(list) {
  if (!Array.isArray(list) || !list.length) return ''
  const labels = []
  const seen = new Set()
  for (const item of list) {
    if (!item) continue
    const name = String(item.label || item.alias || item.name || item.id || '').trim()
    const backend = String(item.backend || '').trim()
    if (!name) continue
    const tag = backend && backend !== name ? `${name} (${backend})` : name
    if (seen.has(tag)) continue
    seen.add(tag)
    labels.push(tag)
  }
  return labels.length ? `当前运行中：${labels.join('、')}，` : ''
}

/**
 * 纯函数：框架无关的启动准入判定。
 *
 * @param {object} ctx
 * @param {object} ctx.target         { id, label, backend, device, gpuId, isLoaded, canDemoteToCpu? }
 * @param {Array}  ctx.activeEngines  [{ id, label?, alias?, name?, backend?, gpuId?, ready?, starting? }]
 * @param {Array}  ctx.gpus           [{ id, name?, vramTotalMB, realVramUsedMB, freeRealVramMB, vramPct }]
 * @param {object} ctx.ram            { totalRamMB, freeRamMB }
 * @param {object} ctx.thresholds     可选阈值覆盖
 * @param {boolean} ctx.enforce       默认 true；false 时直接放行
 * @returns {{ allowed: boolean, code: string, reason: string, detail?: object }}
 */
export function evaluateLaunchAdmission(ctx = {}) {
  const allow = { allowed: true, code: '', reason: '' }
  if (ctx.enforce === false) return allow

  const target = ctx.target && typeof ctx.target === 'object' ? ctx.target : {}
  const targetDevice = String(target.device || 'gpu').toLowerCase()
  const targetGpuId = String(target.gpuId || '').toLowerCase()

  // 外部远端 API 不占本地资源
  if (targetDevice === 'external' || targetGpuId === 'external') return allow
  // 已经加载驻留的模型继续提供服务，不被自身占用拦截
  if (target.isLoaded === true) return allow

  const gpus = Array.isArray(ctx.gpus) ? ctx.gpus.filter((g) => g && typeof g === 'object') : []
  const th = normalizeThresholds(ctx.thresholds)

  const findGpu = (gpuId) => {
    const id = String(gpuId || '').trim().toLowerCase()
    if (!id) return null
    const exact = gpus.find((g) => String(g.id || '').toLowerCase() === id)
    if (exact) return exact
    if (gpus.length === 1 && /^gpu-\d+$/.test(id)) return gpus[0]
    return null
  }

  const activeEngines = Array.isArray(ctx.activeEngines) ? ctx.activeEngines : []
  const otherActive = activeEngines.filter((e) => e && !(target.id && e.id === target.id) && (e.ready || e.starting))
  const targetLabel = String(target.label || target.id || target.backend || '目标模型').trim()

  const targetGpu = targetDevice === 'gpu' ? findGpu(targetGpuId) : null
  const targetGpuSaturated = isGpuVramSaturated(targetGpu, th)

  const activeSaturatedGpu = otherActive
    .map((e) => findGpu(e.gpuId))
    .find((g) => isGpuVramSaturated(g, th)) || null
  const saturatedGpu = activeSaturatedGpu
    || (targetGpuSaturated ? targetGpu : null)
    || gpus.find((g) => isGpuVramSaturated(g, th))
    || null

  const ram = ctx.ram && typeof ctx.ram === 'object' ? ctx.ram : {}
  const freeRamMB = numOrNull(ram.freeRamMB)
  const totalRamMB = numOrNull(ram.totalRamMB)
  const ramSaturated = freeRamMB !== null && (
    freeRamMB < th.minFreeRamMB ||
    (totalRamMB !== null && totalRamMB >= 8192 && freeRamMB / totalRamMB <= th.ramSaturatedFreeRatio)
  )
  const ramCritical = freeRamMB !== null && freeRamMB < th.criticalFreeRamMB
  const ramDesc = freeRamMB !== null
    ? (totalRamMB !== null && totalRamMB > 0
      ? `${formatMB(freeRamMB)} / ${formatMB(totalRamMB)}`
      : formatMB(freeRamMB))
    : '未知'

  // Rule 1: 任意 GPU 显存饱和且系统内存也已饱和 → 禁止拉起所有新的框架或模型（含 GPU/CPU/NPU/可降级引擎）
  if (saturatedGpu !== null && ramSaturated) {
    const occupants = formatActiveOccupants(otherActive)
    return {
      allowed: false,
      code: 'VRAM_RAM_EXHAUSTED',
      reason: `已禁止拉起「${targetLabel}」：${occupants}${describeGpu(saturatedGpu)}，且系统可用内存仅剩 ${ramDesc}。为防止 OOM 崩溃，请先停止/卸载当前运行的模型或等待空闲回收后再启动其他框架或模型。`,
      detail: {
        targetId: target.id || '',
        targetLabel,
        activeEngines: otherActive.map((e) => e.id),
        gpuId: saturatedGpu.id || targetGpuId,
        freeVramMB: gpuFreeMB(saturatedGpu),
        vramTotalMB: numOrNull(saturatedGpu.vramTotalMB),
        freeRamMB,
        totalRamMB,
      },
    }
  }

  // Rule 2: 目标 GPU 显存已饱和且目标不支持降级到 CPU → 禁止在该卡拉起新的 GPU 框架/模型
  if (targetDevice === 'gpu' && targetGpuSaturated && target.canDemoteToCpu !== true) {
    const sameGpuActive = otherActive.filter((e) => String(e.gpuId || '').toLowerCase() === String((targetGpu && targetGpu.id) || targetGpuId).toLowerCase())
    const occupants = formatActiveOccupants(sameGpuActive.length ? sameGpuActive : otherActive)
    const ramNote = freeRamMB !== null ? `（当前系统可用内存 ${formatMB(freeRamMB)}）` : ''
    return {
      allowed: false,
      code: 'VRAM_EXHAUSTED',
      reason: `已禁止拉起「${targetLabel}」：${occupants}${describeGpu(targetGpu)}${ramNote}，不足以安全加载其他 GPU 模型。请先停止/卸载当前占卡模型，或切换至其他空闲显卡。`,
      detail: {
        targetId: target.id || '',
        targetLabel,
        activeEngines: sameGpuActive.map((e) => e.id),
        gpuId: targetGpu ? targetGpu.id : targetGpuId,
        freeVramMB: gpuFreeMB(targetGpu),
        vramTotalMB: numOrNull(targetGpu && targetGpu.vramTotalMB),
        freeRamMB,
        totalRamMB,
      },
    }
  }

  // Rule 3: 系统内存跌破危急阈值 → 禁止拉起任何新的框架/模型（无论是否有 GPU 遥测）
  if (ramCritical) {
    const occupants = formatActiveOccupants(otherActive)
    return {
      allowed: false,
      code: 'RAM_EXHAUSTED',
      reason: `已禁止拉起「${targetLabel}」：${occupants}系统可用内存仅剩 ${ramDesc}（低于安全阈值 ${formatMB(th.criticalFreeRamMB)}）。为防止 OOM 崩溃，请先停止/卸载当前模型或释放系统内存后再试。`,
      detail: {
        targetId: target.id || '',
        targetLabel,
        activeEngines: otherActive.map((e) => e.id),
        freeRamMB,
        totalRamMB,
      },
    }
  }

  return allow
}
