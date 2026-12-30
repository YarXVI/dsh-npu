/**
 * 统一资源租约调度器（ResourceLeaseManager · Per-GPU 分卡版）。
 *
 * 目标：支持单卡（16G）与双卡（如 GPU0 AMD RX 9070 XT Strata HIP + GPU1 NVIDIA Tesla T10 CUDA/TTS）：
 *   - 按物理卡 `gpuId`（'gpu-0' / 'gpu-1' / 'cpu' / 'external'）独立核算显存预算与互斥驱逐；
 *   - GPU0 跑 Strata 写分镜与 GPU1 跑 TTS/VLM/生图可以真正物理并行，绝不互相误驱逐；
 *   - CPU 常驻引擎与外部远程 API（vramMB=0）直接并行放行；
 *   - 外部直调（priority='interactive'）优先于工作流（priority='batch'），提供 hasInteractiveWaiting() 协作让出。
 */
import crypto from 'node:crypto'
import os from 'node:os'
import { canonicalGpuLabel } from './detect.mjs'
import { isGpuVramSaturated } from './resource-guard.mjs'

const PRIORITY_RANK = { interactive: 0, batch: 1 }

function makeAbortError(msg = '等待资源租约已取消') {
  const err = new Error(msg)
  err.name = 'AbortError'
  err.status = 499
  return err
}

function makeTimeoutError(msg = '等待资源租约超时') {
  const err = new Error(msg)
  err.status = 504
  return err
}

function makeVramError(msg = '显存水位不足，已阻止潜在 OOM 加载') {
  const err = new Error(msg)
  err.name = 'VramWatermarkError'
  err.status = 507
  return err
}

function normalizeGpuId(raw, device) {
  if (device === 'cpu' || device === 'npu' || device === 'external') return device
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'cpu' || s === 'npu' || s === 'external') return s
  if (/^gpu-\d+$/.test(s)) return s
  if (/^\d+$/.test(s)) return 'gpu-' + s
  return 'gpu-0'
}

export function createResourceLeaseManager(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const getLoad = typeof opts.getLoad === 'function' ? opts.getLoad : () => null
  const sampleGpuLoad = typeof opts.sampleGpuLoad === 'function' ? opts.sampleGpuLoad : null
  const getHardware = typeof opts.getHardware === 'function' ? opts.getHardware : () => null
  const getFreeRamMB = typeof opts.getFreeRamMB === 'function'
    ? opts.getFreeRamMB
    : () => Math.round(os.freemem() / (1024 * 1024))
  const getTotalRamMB = typeof opts.getTotalRamMB === 'function'
    ? opts.getTotalRamMB
    : () => Math.round(os.totalmem() / (1024 * 1024))
  const checkLaunchGuard = typeof opts.checkLaunchGuard === 'function' ? opts.checkLaunchGuard : null
  const log = typeof opts.log === 'function' ? opts.log : () => {}

  /** @type {Map<string, object>} */
  const engines = new Map()
  /** @type {Map<string, object>} */
  const activeLeases = new Map()
  /** @type {Array<object>} */
  const queue = []
  const recentEvents = []
  const stats = { grants: 0, evictions: 0, yields: 0, watermarkBlocks: 0, spills: 0, demotions: 0 }
  let pumping = false
  let pumpPromise = null
  let pumpAgain = false
  let reProbeTimer = null
  let evictingAll = false
  let evictAllPromise = null

  function record(type, detail) {
    const ev = { at: Date.now(), type, ...detail }
    recentEvents.push(ev)
    if (recentEvents.length > 30) recentEvents.splice(0, recentEvents.length - 30)
  }

  function schedCfg() {
    const c = getConfig() || {}
    const s = c.scheduler && typeof c.scheduler === 'object' ? c.scheduler : {}
    const ll = c.lazyLoad && typeof c.lazyLoad === 'object' ? c.lazyLoad : {}
    return {
      vramBudgetMB: Number(s.vramBudgetMB) > 0 ? Number(s.vramBudgetMB) : 0,
      ramBudgetMB: Number(s.ramBudgetMB) > 0 ? Number(s.ramBudgetMB) : 0,
      minFreeVramMB: Math.max(1024, Number(ll.minFreeVramMB) || 1024),
      preemptPolicy: /^(yield|queue|preempt)$/.test(String(s.preemptPolicy || '')) ? String(s.preemptPolicy) : 'yield',
      evictSettleMs: Number.isFinite(Number(s.evictSettleMs)) && Number(s.evictSettleMs) >= 0 ? Number(s.evictSettleMs) : 400,
      evictMaxSettleMs: Number.isFinite(Number(s.evictMaxSettleMs)) && Number(s.evictMaxSettleMs) >= 0 ? Number(s.evictMaxSettleMs) : 4000,
      enforceVramWatermark: s.enforceVramWatermark !== false,
      keepCpuServices: s.keepCpuServices !== false,
    }
  }

  function autoBudgetFromTotal(totalMB) {
    return totalMB > 0
      ? Math.max(2048, totalMB - Math.max(1536, Math.round(totalMB * 0.15)))
      : 14336
  }

  function extractLoadGpus(ld) {
    if (!ld || typeof ld !== 'object') return []
    if (Array.isArray(ld.gpus) && ld.gpus.length) return ld.gpus
    if (ld.gpu && Array.isArray(ld.gpu.gpus) && ld.gpu.gpus.length) return ld.gpu.gpus
    if (ld.gpu && (Number(ld.gpu.vramTotalMB) > 0 || Number.isFinite(Number(ld.gpu.vramUsedMB)))) {
      return [{ id: 'gpu-0', index: 0, name: ld.gpu.name || 'GPU 0', vramTotalMB: ld.gpu.vramTotalMB, vramUsedMB: ld.gpu.vramUsedMB }]
    }
    if (Number(ld.vramTotalMB) > 0 || Number.isFinite(Number(ld.vramUsedMB))) {
      return [{ id: 'gpu-0', index: 0, name: ld.name || 'GPU 0', vramTotalMB: ld.vramTotalMB, vramUsedMB: ld.vramUsedMB }]
    }
    return []
  }

  function collectHardwareGpus(loadOverride = null) {
    const byIdx = new Map()
    try {
      const hw = getHardware()
      const list = hw && Array.isArray(hw.gpus) ? hw.gpus : []
      list.forEach((g, i) => {
        if (!g || g.virtual) return
        const idx = Number.isInteger(Number(g.index)) ? Number(g.index) : i
        const totalMB = Number(g.vramMB) > 0
          ? Number(g.vramMB)
          : (Number(g.vramGB) > 0 ? Math.round(Number(g.vramGB) * 1024) : 0)
        byIdx.set(idx, {
          id: 'gpu-' + idx,
          index: idx,
          name: String(g.canonicalName || canonicalGpuLabel(g) || g.displayName || g.name || ('GPU ' + idx)),
          vendor: String(g.vendor || '').toLowerCase(),
          vramTotalMB: totalMB,
          realVramUsedMB: null,
        })
      })
    } catch { /* ignore */ }
    try {
      const ld = loadOverride || getLoad()
      const list = extractLoadGpus(ld)
      list.forEach((g, i) => {
        if (!g) return
        const idx = Number.isInteger(Number(g.index))
          ? Number(g.index)
          : (typeof g.id === 'string' && /^gpu-(\d+)$/.test(g.id) ? Number(g.id.slice(4)) : i)
        const prev = byIdx.get(idx) || {
          id: 'gpu-' + idx,
          index: idx,
          name: String(g.name || ('GPU ' + idx)),
          vendor: String(g.vendor || '').toLowerCase(),
          vramTotalMB: 0,
          realVramUsedMB: null,
        }
        if (Number(g.vramTotalMB) > 0) prev.vramTotalMB = Number(g.vramTotalMB)
        if (g.vramUsedMB != null && Number.isFinite(Number(g.vramUsedMB)) && Number(g.vramUsedMB) >= 0) {
          prev.realVramUsedMB = Math.round(Number(g.vramUsedMB))
        }
        if (g.name && !prev.name) prev.name = String(g.name)
        byIdx.set(idx, prev)
      })
    } catch { /* ignore */ }
    return Array.from(byIdx.values()).sort((a, b) => a.index - b.index)
  }

  function budgetForGpu(gpuId, loadOverride = null) {
    const s = schedCfg()
    const gpus = collectHardwareGpus(loadOverride)
    const hit = gpus.find((g) => g.id === gpuId)
    if (s.vramBudgetMB > 0) {
      if (hit && hit.vramTotalMB > 0) return Math.min(s.vramBudgetMB, hit.vramTotalMB)
      return s.vramBudgetMB
    }
    if (hit && hit.vramTotalMB > 0) return autoBudgetFromTotal(hit.vramTotalMB)
    try {
      const ld = loadOverride || getLoad()
      if (ld && ld.gpu && Number(ld.gpu.vramTotalMB) > 0) return autoBudgetFromTotal(Number(ld.gpu.vramTotalMB))
      if (ld && Number(ld.vramTotalMB) > 0) return autoBudgetFromTotal(Number(ld.vramTotalMB))
    } catch { /* ignore */ }
    return 14336
  }

  function allActiveEngineIds() {
    const ids = new Set()
    for (const lease of activeLeases.values()) {
      if (lease && lease.engineId) ids.add(lease.engineId)
    }
    return ids
  }

  function managedLoadedVramOnGpu(gpuId) {
    const seen = new Set()
    const hotSeen = new Set()
    let total = 0
    for (const lease of activeLeases.values()) {
      if (!lease || !lease.engineId) continue
      const eng = engines.get(lease.engineId)
      if (!eng || isZeroGpu(eng)) continue
      const isWarm = (lease.placement && lease.placement.tier === 'warm') || lease.gpuId === 'cpu'
      if (isWarm) continue
      if (lease.gpuId !== gpuId || hotSeen.has(lease.engineId)) continue
      hotSeen.add(lease.engineId)
      seen.add(lease.engineId)
      const alloc = lease.placement && Number.isFinite(Number(lease.placement.hotAllocMB))
        ? Number(lease.placement.hotAllocMB)
        : eng.vramMB
      total += Math.max(0, alloc)
    }
    for (const lease of activeLeases.values()) {
      if (!lease || !lease.engineId) continue
      const eng = engines.get(lease.engineId)
      if (!eng || isZeroGpu(eng)) continue
      const isWarm = (lease.placement && lease.placement.tier === 'warm') || lease.gpuId === 'cpu'
      if (isWarm && !hotSeen.has(lease.engineId)) seen.add(lease.engineId)
    }
    for (const eng of engines.values()) {
      if (isZeroGpu(eng) || eng.gpuId !== gpuId || seen.has(eng.id)) continue
      let loaded = false
      try { loaded = !!eng.isLoaded() } catch { loaded = false }
      if (!loaded) continue
      seen.add(eng.id)
      total += eng.vramMB
    }
    return total
  }

  function gpuWatermarkFor(gpuId, loadOverride = null) {
    const s = schedCfg()
    const ld = loadOverride || (() => { try { return getLoad() } catch { return null } })()
    const gpus = collectHardwareGpus(ld)
    const hit = gpus.find((g) => g.id === gpuId) || null
    const vramTotalMB = hit ? hit.vramTotalMB : 0
    const baseBudgetMB = budgetForGpu(gpuId, ld)
    const realVramUsedMB = hit && hit.realVramUsedMB !== null ? hit.realVramUsedMB : null
    const managedLoadedVramMB = managedLoadedVramOnGpu(gpuId)
    const externalVramMB = realVramUsedMB !== null
      ? Math.max(0, Math.round(realVramUsedMB - managedLoadedVramMB))
      : 0
    const effectiveBudgetMB = (s.enforceVramWatermark && realVramUsedMB !== null)
      ? Math.max(0, baseBudgetMB - externalVramMB)
      : baseBudgetMB
    const freeRealVramMB = (realVramUsedMB !== null && vramTotalMB > 0)
      ? Math.max(0, vramTotalMB - realVramUsedMB)
      : null
    const vramPct = vramTotalMB > 0
      ? Math.round(((realVramUsedMB !== null ? realVramUsedMB : managedLoadedVramMB) / vramTotalMB) * 1000) / 10
      : null
    let watermark = 'ok'
    if ((vramPct !== null && vramPct >= 90) || (realVramUsedMB !== null && effectiveBudgetMB < 1536)) {
      watermark = 'critical'
    } else if (vramPct !== null && vramPct >= 75) {
      watermark = 'tight'
    }
    const telemetryAt = Number((ld && (ld.gpuTelemetryAt || ld.at)) || 0)
    return {
      vramTotalMB,
      baseBudgetMB,
      effectiveBudgetMB,
      realVramUsedMB,
      managedLoadedVramMB,
      externalVramMB,
      freeRealVramMB,
      vramPct,
      watermark,
      telemetryAt,
    }
  }

  function computeBudgets() {
    const s = schedCfg()
    const totalRamMB = Math.round(Number(getTotalRamMB()) || 0)
    const freeRamMB = Math.max(0, Math.round(Number(getFreeRamMB()) || 0))
    const autoRamBudgetMB = Math.max(4096, totalRamMB - 8192)
    const gpus = collectHardwareGpus()
    const detectedVramTotalMB = gpus.length
      ? Math.max(...gpus.map((g) => g.vramTotalMB || 0))
      : 0
    const ramWatermark = freeRamMB < 2048 ? 'critical' : (freeRamMB < 4096 ? 'tight' : 'ok')
    return {
      vramBudgetMB: s.vramBudgetMB > 0 ? s.vramBudgetMB : autoBudgetFromTotal(detectedVramTotalMB),
      ramBudgetMB: s.ramBudgetMB > 0 ? s.ramBudgetMB : autoRamBudgetMB,
      totalRamMB,
      freeRamMB,
      ramWatermark,
      detectedVramTotalMB,
    }
  }

  function normalizeSpec(id, spec = {}) {
    const normDev = (d) => (d === 'cpu' || d === 'npu' || d === 'external' ? d : 'gpu')
    const devFn = typeof spec.device === 'function'
      ? () => normDev(spec.device())
      : () => normDev(spec.device)
    const gpuIdFn = typeof spec.gpuId === 'function'
      ? () => normalizeGpuId(spec.gpuId(), devFn())
      : () => normalizeGpuId(spec.gpuId, devFn())
    const vramFn = typeof spec.vramMB === 'function'
      ? () => Math.max(0, Number(spec.vramMB()) || 0)
      : () => Math.max(0, Number(spec.vramMB) || 0)
    const ramFn = typeof spec.ramMB === 'function'
      ? () => Math.max(0, Number(spec.ramMB()) || 0)
      : () => Math.max(0, Number(spec.ramMB) || 0)
    const exclFn = typeof spec.exclusive === 'function'
      ? () => spec.exclusive() === true
      : () => spec.exclusive === true
    const labelFn = typeof spec.label === 'function'
      ? () => String(spec.label() || id)
      : () => String(spec.label || id)
    const spillFn = typeof spec.canSpillToRam === 'function'
      ? () => spec.canSpillToRam() === true
      : () => spec.canSpillToRam === true
    const demoteFn = typeof spec.canDemoteToCpu === 'function'
      ? () => spec.canDemoteToCpu() === true
      : () => spec.canDemoteToCpu === true
    const minHotFn = typeof spec.minHotVramMB === 'function'
      ? () => Math.max(0, Number(spec.minHotVramMB()) || 0)
      : () => Math.max(0, Number(spec.minHotVramMB) || 0)
    const protectFn = typeof spec.protectFromEvict === 'function'
      ? () => spec.protectFromEvict() === true
      : () => spec.protectFromEvict === true
    return {
      id: String(id),
      get label() { return labelFn() },
      capability: String(spec.capability || 'generic'),
      get device() { return devFn() },
      get gpuId() { return gpuIdFn() },
      get vramMB() { return vramFn() },
      get ramMB() { return ramFn() },
      get exclusive() { return exclFn() },
      get canSpillToRam() { return spillFn() },
      get canDemoteToCpu() { return demoteFn() },
      get minHotVramMB() { return minHotFn() },
      get protectFromEvict() { return protectFn() },
      isLoaded: typeof spec.isLoaded === 'function' ? spec.isLoaded : () => false,
      isBusy: typeof spec.isBusy === 'function' ? spec.isBusy : () => false,
      evict: typeof spec.evict === 'function' ? spec.evict : async () => {},
    }
  }

  function registerEngine(id, spec) {
    const key = String(id || '').trim()
    if (!key) throw new Error('registerEngine: 缺少引擎 id')
    const entry = normalizeSpec(key, spec)
    engines.set(key, entry)
    return entry
  }

  function unregisterEngine(id) {
    engines.delete(String(id || '').trim())
  }

  function isZeroGpu(eng) {
    return !eng || eng.device === 'cpu' || eng.device === 'npu' || eng.device === 'external' || eng.gpuId === 'cpu' || eng.gpuId === 'npu' || eng.gpuId === 'external' || (eng.vramMB === 0 && !eng.exclusive)
  }

  function activeGpuLeasesFor(gpuId, exceptEngineId = '') {
    const list = []
    for (const lease of activeLeases.values()) {
      const eng = engines.get(lease.engineId)
      if (!eng || isZeroGpu(eng)) continue
      if (gpuId && lease.gpuId !== gpuId) continue
      if (exceptEngineId && lease.engineId === exceptEngineId) continue
      list.push({ lease, eng })
    }
    return list
  }

  function warmPoolState(exceptEngineId = '') {
    const budgets = computeBudgets()
    const seen = new Set()
    let usedMB = 0
    for (const lease of activeLeases.values()) {
      if (exceptEngineId && lease.engineId === exceptEngineId) continue
      if (seen.has(lease.engineId)) continue
      seen.add(lease.engineId)
      const alloc = lease.placement && Number.isFinite(Number(lease.placement.warmAllocMB))
        ? Number(lease.placement.warmAllocMB)
        : (Number(lease.ramMB) || 0)
      usedMB += Math.max(0, alloc)
    }
    for (const eng of engines.values()) {
      if (exceptEngineId && eng.id === exceptEngineId) continue
      if (seen.has(eng.id)) continue
      let loaded = false
      try { loaded = !!eng.isLoaded() } catch { loaded = false }
      if (!loaded) continue
      seen.add(eng.id)
      usedMB += Math.max(0, eng.ramMB)
    }
    const osSafeCapMB = usedMB + Math.max(0, budgets.freeRamMB - 1024)
    const effectiveBudgetMB = Math.max(0, Math.min(budgets.ramBudgetMB, osSafeCapMB))
    const availableMB = Math.max(0, effectiveBudgetMB - usedMB)
    return {
      budgetMB: budgets.ramBudgetMB,
      effectiveBudgetMB,
      usedMB,
      freeRamMB: budgets.freeRamMB,
      availableMB,
    }
  }

  function runLaunchGuard(eng, loadOverride = null) {
    if (!checkLaunchGuard || !eng) return { allowed: true }
    if (eng.device === 'external' || eng.gpuId === 'external') return { allowed: true }
    let isEngLoaded = false
    try { isEngLoaded = !!eng.isLoaded() } catch { isEngLoaded = false }
    if (isEngLoaded) return { allowed: true }
    try {
      const s = schedCfg()
      const budgets = computeBudgets()
      const gpus = collectHardwareGpus(loadOverride).map((g) => {
        const wm = gpuWatermarkFor(g.id, loadOverride)
        return {
          ...g,
          freeRealVramMB: wm.freeRealVramMB,
          vramPct: wm.vramPct,
        }
      })
      const res = checkLaunchGuard({
        engine: eng,
        gpuId: eng.gpuId,
        device: eng.device,
        isLoaded: false,
        gpus,
        ram: { totalRamMB: budgets.totalRamMB, freeRamMB: budgets.freeRamMB },
        enforce: s.enforceVramWatermark,
      })
      if (res && res.allowed === false) return res
    } catch { /* ignore guard errors to avoid breaking scheduling */ }
    return { allowed: true }
  }

  function planPlacement(engineId, options = {}) {
    const key = String(engineId || '').trim()
    const eng = engines.get(key)
    if (!eng) {
      return { tier: 'blocked', gpuId: 'gpu-0', hotAllocMB: 0, warmAllocMB: 0, offloadRatio: 0, evictIds: [], reason: `未知引擎：${key}` }
    }
    const needVram = options.requiredVramMB != null ? Math.max(0, Number(options.requiredVramMB) || 0) : eng.vramMB
    const needRam = options.requiredRamMB != null ? Math.max(0, Number(options.requiredRamMB) || 0) : eng.ramMB

    if (eng.device === 'external' || eng.gpuId === 'external') {
      return { tier: 'external', gpuId: 'external', hotAllocMB: 0, warmAllocMB: 0, offloadRatio: 0, evictIds: [], reason: '外部远端引擎，不占用本地运行池' }
    }
    const guard = runLaunchGuard(eng, options.loadOverride || null)
    if (guard && guard.allowed === false) {
      const msg = String(guard.reason || '显存或内存已占满，已禁止拉起其他框架或模型')
      return {
        tier: 'blocked',
        gpuId: eng.gpuId,
        hotAllocMB: 0,
        warmAllocMB: 0,
        offloadRatio: 0,
        evictIds: [],
        hardResourceBlock: true,
        blockReason: msg,
        reason: msg,
      }
    }
    if (eng.device === 'npu' || eng.gpuId === 'npu') {
      return { tier: 'npu', gpuId: 'npu', hotAllocMB: 0, warmAllocMB: needRam, offloadRatio: 0, evictIds: [], reason: '独立 NPU 通道（零 GPU 显存占用）' }
    }
    if (eng.device === 'cpu' || eng.gpuId === 'cpu' || (needVram === 0 && !eng.exclusive)) {
      return { tier: 'warm', gpuId: 'cpu', hotAllocMB: 0, warmAllocMB: needRam, offloadRatio: 0, evictIds: [], reason: '常驻温层内存池' }
    }

    const s = schedCfg()
    const targetGpu = eng.gpuId
    const wm = gpuWatermarkFor(targetGpu, options.loadOverride || null)
    const warm = warmPoolState(eng.id)
    let isEngLoaded = false
    try { isEngLoaded = !!eng.isLoaded() } catch { isEngLoaded = false }

    const activeOthers = activeGpuLeasesFor(targetGpu, eng.id)
    const sameGpuAll = activeGpuLeasesFor(targetGpu)
    let activeOtherExclusive = activeOthers.some((x) => x.eng.exclusive)
    const seenActive = new Set()
    let activeOtherVram = 0
    for (const x of activeOthers) {
      if (seenActive.has(x.eng.id)) continue
      seenActive.add(x.eng.id)
      const alloc = x.lease.placement && Number.isFinite(Number(x.lease.placement.hotAllocMB))
        ? Number(x.lease.placement.hotAllocMB)
        : x.eng.vramMB
      activeOtherVram += Math.max(0, alloc)
    }
    // 同步计入未走租约直调、但当前正在处理请求（isBusy=true）的同卡引擎，防并发冲突或误杀在途推理
    let hasBusyOtherOnGpu = false
    for (const other of engines.values()) {
      if (other.id === eng.id || isZeroGpu(other) || other.gpuId !== targetGpu) continue
      if (seenActive.has(other.id)) continue
      let otherBusy = false
      try { otherBusy = !!other.isBusy() } catch { otherBusy = false }
      if (!otherBusy) continue
      hasBusyOtherOnGpu = true
      seenActive.add(other.id)
      if (other.exclusive) activeOtherExclusive = true
      activeOtherVram += Math.max(0, other.vramMB)
    }

    const exclusiveBlocked = (eng.exclusive && (sameGpuAll.length > 0 || hasBusyOtherOnGpu)) || activeOtherExclusive
    const availHotBudget = Math.max(0, wm.effectiveBudgetMB - activeOtherVram)
    const evictCandidates = findConflictingLoaded(eng, wm.effectiveBudgetMB)
    const evictableVramMB = evictCandidates.reduce((acc, v) => acc + (Number(v.vramMB) || 0), 0)
    const projectedFreeVramMB = wm.freeRealVramMB !== null ? (wm.freeRealVramMB + evictableVramMB) : null
    const hardExternalBlock = (
      s.enforceVramWatermark &&
      !isEngLoaded &&
      wm.realVramUsedMB !== null &&
      wm.vramTotalMB > 0 &&
      wm.externalVramMB > 0 &&
      projectedFreeVramMB !== null &&
      (projectedFreeVramMB < Math.max(512, Math.round(needVram * 0.85)) || needVram > wm.effectiveBudgetMB)
    )

    // 1) 热层直装（已驻留引擎直接放行；空卡无外部压力且不支持溢出时放行；必要时驱逐空闲托管引擎）
    const targetGpuSaturated = s.enforceVramWatermark && isGpuVramSaturated({
      vramTotalMB: wm.vramTotalMB,
      realVramUsedMB: wm.realVramUsedMB,
      freeRealVramMB: wm.freeRealVramMB,
    }, { minFreeVramMB: s.minFreeVramMB })
    const forceDemoteForSaturation = !isEngLoaded && eng.canDemoteToCpu && targetGpuSaturated
    const singleNoExternalFallback = activeOtherVram === 0 && wm.externalVramMB === 0 && !eng.canSpillToRam
    const fitsHotBudget = !forceDemoteForSaturation && !exclusiveBlocked && (
      activeOtherVram === 0
        ? (isEngLoaded || singleNoExternalFallback || needVram <= wm.effectiveBudgetMB || !s.enforceVramWatermark || wm.realVramUsedMB === null)
        : (activeOtherVram + needVram <= wm.effectiveBudgetMB)
    )
    if (fitsHotBudget && !hardExternalBlock) {
      const evictIds = evictCandidates.map((v) => v.id)
      return {
        tier: 'hot',
        gpuId: targetGpu,
        hotAllocMB: needVram,
        warmAllocMB: needRam,
        offloadRatio: 0,
        evictIds,
        reason: evictIds.length ? `热层显存充足（将释放 ${evictIds.length} 个空闲引擎）` : '热层显存充足，直接驻留 GPU',
      }
    }

    // 2) 统一池分层溢出（Hot VRAM + Warm RAM 混合运行，如 16G T10 + 32G 内存池跑大模型）
    const allowSpill = !forceDemoteForSaturation && options.allowSpill !== false && eng.canSpillToRam && !exclusiveBlocked && needVram > 0
    if (allowSpill) {
      const realCap = (!isEngLoaded && wm.freeRealVramMB !== null)
        ? Math.max(0, wm.freeRealVramMB + evictableVramMB - 512)
        : availHotBudget
      const usableHotMB = Math.max(0, Math.min(availHotBudget, realCap))
      const minHot = eng.minHotVramMB > 0 ? eng.minHotVramMB : Math.min(needVram, Math.max(1024, Math.round(needVram * 0.25)))
      const spillMB = Math.max(0, needVram - usableHotMB)
      if (usableHotMB >= minHot && spillMB > 0 && (spillMB + needRam) <= warm.availableMB) {
        const evictIds = evictCandidates.map((v) => v.id)
        const offloadRatio = Math.round((spillMB / needVram) * 1000) / 1000
        return {
          tier: 'hybrid',
          gpuId: targetGpu,
          hotAllocMB: usableHotMB,
          warmAllocMB: spillMB + needRam,
          offloadRatio,
          evictIds,
          reason: `热层分配 ${usableHotMB}MB 显存，超出部分 ${spillMB}MB 自动溢出至温层内存池（共需 ${spillMB + needRam}MB RAM）`,
        }
      }
    }

    // 3) 弹性降级到温层内存池（热层忙/满时，不打断热层高优任务，直接走温层 CPU/RAM）
    const allowDemote = options.allowDemote !== false && eng.canDemoteToCpu
    if (allowDemote) {
      const budgets = computeBudgets()
      const demoteRamMB = Math.max(needRam, needVram)
      if (budgets.ramWatermark !== 'critical' && demoteRamMB <= warm.availableMB) {
        return {
          tier: 'warm',
          gpuId: 'cpu',
          hotAllocMB: 0,
          warmAllocMB: demoteRamMB,
          offloadRatio: 1,
          evictIds: [],
          reason: `热层 ${targetGpu} 紧张，已自动降级至温层内存池（${demoteRamMB}MB RAM）并行运行`,
        }
      }
      if (forceDemoteForSaturation) {
        const msg = `显存水位已饱和（${targetGpu} 剩余 ${wm.freeRealVramMB != null ? wm.freeRealVramMB : 0}MB）且温层内存不足（可用 ${warm.availableMB}MB），已阻止拉起 ${eng.label}`
        return {
          tier: 'blocked',
          gpuId: targetGpu,
          hotAllocMB: 0,
          warmAllocMB: 0,
          offloadRatio: 0,
          evictIds: [],
          hardResourceBlock: true,
          blockReason: msg,
          reason: msg,
        }
      }
    }

    return {
      tier: 'blocked',
      gpuId: targetGpu,
      hotAllocMB: 0,
      warmAllocMB: 0,
      offloadRatio: 0,
      evictIds: [],
      hardExternalBlock,
      reason: exclusiveBlocked || activeOtherVram > 0
        ? `热层 ${targetGpu} 存在活跃租约，排队等待释放`
        : `统一运行池容量不足（热层可用 ${availHotBudget}MB，温层可用 ${warm.availableMB}MB）`,
    }
  }

  function createLeaseObject(entry, priority, reason, placement = null) {
    const leaseId = 'lease_' + crypto.randomBytes(6).toString('hex')
    let released = false
    const effectivePlacement = placement || {
      tier: entry.device === 'npu' ? 'npu' : (entry.device === 'external' ? 'external' : (isZeroGpu(entry) ? 'warm' : 'hot')),
      gpuId: entry.gpuId,
      hotAllocMB: isZeroGpu(entry) ? 0 : entry.vramMB,
      warmAllocMB: entry.ramMB,
      offloadRatio: 0,
      reason: '',
    }
    const leaseGpuId = effectivePlacement.gpuId || entry.gpuId
    const lease = {
      id: leaseId,
      engineId: entry.id,
      label: entry.label,
      capability: entry.capability,
      device: effectivePlacement.tier === 'warm' ? 'cpu' : entry.device,
      gpuId: leaseGpuId,
      vramMB: effectivePlacement.hotAllocMB,
      ramMB: effectivePlacement.warmAllocMB,
      exclusive: effectivePlacement.tier === 'warm' ? false : entry.exclusive,
      placement: effectivePlacement,
      priority,
      reason: String(reason || ''),
      acquiredAt: Date.now(),
      release() {
        if (released) return
        released = true
        activeLeases.delete(leaseId)
        record('release', { engineId: entry.id, gpuId: leaseGpuId, tier: effectivePlacement.tier, priority, heldMs: Date.now() - lease.acquiredAt })
        schedulePump()
      },
    }
    activeLeases.set(leaseId, lease)
    stats.grants += 1
    record('grant', { engineId: entry.id, gpuId: leaseGpuId, tier: effectivePlacement.tier, hotAllocMB: effectivePlacement.hotAllocMB, warmAllocMB: effectivePlacement.warmAllocMB, priority, reason: lease.reason })
    return lease
  }

  function sortQueue() {
    queue.sort((a, b) => {
      const pa = PRIORITY_RANK[a.priority] ?? 1
      const pb = PRIORITY_RANK[b.priority] ?? 1
      if (pa !== pb) return pa - pb
      return a.seq - b.seq
    })
  }

  let seqCounter = 0

  function schedulePump() {
    if (pumping || evictingAll) {
      pumpAgain = true
      return
    }
    const p = pump().catch((e) => {
      try { log(`[scheduler] pump 异常：${(e && e.message) || e}`) } catch { /* ignore */ }
    }).finally(() => {
      if (pumpPromise === p) pumpPromise = null
    })
    pumpPromise = p
  }

  function canFitWithActive(entry, budget) {
    const sameGpuAll = activeGpuLeasesFor(entry.gpuId)
    if (entry.exclusive && sameGpuAll.length > 0) return false
    const others = activeGpuLeasesFor(entry.gpuId, entry.id)
    if (!others.length) return true
    if (others.some((x) => x.eng.exclusive)) return false
    const seen = new Set()
    let usedVram = 0
    for (const x of others) {
      if (seen.has(x.eng.id)) continue
      seen.add(x.eng.id)
      usedVram += x.eng.vramMB
    }
    return usedVram + entry.vramMB <= budget
  }

  function findConflictingLoaded(entry, budget) {
    const activeIds = allActiveEngineIds()
    const loadedOthers = []
    const busyUnmanagedOthers = []
    for (const eng of engines.values()) {
      if (eng.id === entry.id) continue
      if (isZeroGpu(eng)) continue
      if (eng.gpuId !== entry.gpuId) continue
      let loaded = false
      let busy = false
      try { loaded = !!eng.isLoaded() } catch { loaded = false }
      try { busy = !!eng.isBusy() } catch { busy = false }
      if (!loaded) continue
      if (activeIds.has(eng.id)) continue
      if (busy || eng.protectFromEvict === true) {
        busyUnmanagedOthers.push(eng)
        continue
      }
      loadedOthers.push(eng)
    }
    if (!loadedOthers.length) return []
    if (entry.exclusive) return loadedOthers
    const toEvict = []
    const nonExcl = []
    let remainingVram = 0
    for (const eng of loadedOthers) {
      if (eng.exclusive) toEvict.push(eng)
      else {
        nonExcl.push(eng)
        remainingVram += eng.vramMB
      }
    }
    const activeOtherVram = new Map()
    for (const x of activeGpuLeasesFor(entry.gpuId, entry.id)) {
      if (!x.eng.exclusive) {
        const alloc = x.lease.placement && Number.isFinite(Number(x.lease.placement.hotAllocMB))
          ? Number(x.lease.placement.hotAllocMB)
          : x.eng.vramMB
        activeOtherVram.set(x.eng.id, Math.max(0, alloc))
      }
    }
    for (const eng of busyUnmanagedOthers) {
      if (!activeOtherVram.has(eng.id)) activeOtherVram.set(eng.id, eng.vramMB)
    }
    let usedVram = remainingVram
    for (const v of activeOtherVram.values()) usedVram += v
    nonExcl.sort((a, b) => b.vramMB - a.vramMB)
    for (const eng of nonExcl) {
      if (usedVram + entry.vramMB <= budget) break
      toEvict.push(eng)
      usedVram -= eng.vramMB
    }
    return toEvict
  }

  async function pump() {
    if (reProbeTimer) { clearTimeout(reProbeTimer); reProbeTimer = null }
    if (pumping) { pumpAgain = true; return }
    pumping = true
    try {
      do {
        pumpAgain = false
        sortQueue()
        const s = schedCfg()
        let progressed = false
        for (let i = 0; i < queue.length; i += 1) {
          const req = queue[i]
          if (req.settled) {
            queue.splice(i, 1)
            i -= 1
            continue
          }
          const eng = engines.get(req.engineId)
          if (!eng) {
            queue.splice(i, 1)
            i -= 1
            req.finishErr(new Error(`未知引擎：${req.engineId}`))
            continue
          }
          const targetGpu = eng.gpuId
          // 仅在同一张物理卡上让出，另一张卡的交互请求不阻塞本卡批处理
          if (req.priority === 'batch' && s.preemptPolicy !== 'queue') {
            const hasInterSameGpu = queue.some((q, idx) => {
              if (idx >= i || q.settled || q.priority !== 'interactive') return false
              const qEng = engines.get(q.engineId)
              return qEng && qEng.gpuId === targetGpu
            })
            if (hasInterSameGpu) continue
          }
          // 按需采集最新硬件显存水位（带短缓存，失败自动降级回静态预算）
          let probedLoad = null
          if (sampleGpuLoad) {
            try { probedLoad = await sampleGpuLoad({ force: false }) } catch { probedLoad = null }
          }
          const curIdxPre = queue.indexOf(req)
          if (req.settled) {
            if (curIdxPre >= 0) queue.splice(curIdxPre, 1)
            i = curIdxPre >= 0 ? curIdxPre - 1 : -1
            continue
          }
          let wm = gpuWatermarkFor(targetGpu, probedLoad)
          let plan = planPlacement(eng.id, { loadOverride: probedLoad })

          // 弹性降级至温层内存池：热层满载/有活跃租约时，无需等待或驱逐热层，直接放行
          if (plan.tier === 'warm') {
            stats.demotions += 1
            log(`[scheduler] ${eng.label}：${plan.reason}`)
            record('tier-demote', { engineId: eng.id, fromGpu: targetGpu, warmAllocMB: plan.warmAllocMB })
            if (curIdxPre >= 0) queue.splice(curIdxPre, 1)
            req.finishOk(createLeaseObject(eng, req.priority, req.reason, plan))
            progressed = true
            break
          }

          // 若因资源准入守卫禁止拉起（如 Strata 占满显存/内存），立即报 507；
          // 若因外部显存占满且无活跃租约/无引擎可驱逐，直接报 507
          if (plan.tier === 'blocked') {
            if (plan.hardResourceBlock) {
              stats.watermarkBlocks += 1
              record('resource-lock-block', {
                gpuId: targetGpu,
                engineId: eng.id,
                reason: plan.blockReason || plan.reason,
              })
              if (curIdxPre >= 0) queue.splice(curIdxPre, 1)
              req.finishErr(makeVramError(plan.blockReason || plan.reason))
              progressed = true
              break
            }
            let isEngLoadedBlk = false
            try { isEngLoadedBlk = !!eng.isLoaded() } catch { isEngLoadedBlk = false }
            if (
              plan.hardExternalBlock &&
              !isEngLoadedBlk &&
              activeGpuLeasesFor(targetGpu).length === 0
            ) {
              stats.watermarkBlocks += 1
              record('vram-watermark-block', {
                gpuId: targetGpu,
                engineId: eng.id,
                requiredMB: eng.vramMB,
                realVramUsedMB: wm.realVramUsedMB,
                externalVramMB: wm.externalVramMB,
                freeRealVramMB: wm.freeRealVramMB,
              })
              if (curIdxPre >= 0) queue.splice(curIdxPre, 1)
              req.finishErr(makeVramError(
                `显存水位不足（${targetGpu} 当前实测占用 ${wm.realVramUsedMB}MB，其中外部程序约 ${wm.externalVramMB}MB，剩余 ${wm.freeRealVramMB}MB，低于 ${eng.label} 所需约 ${eng.vramMB}MB）。请关闭占用显存的外部程序，或切换至其他显卡 / CPU。`
              ))
              progressed = true
              break
            }
            if (curIdxPre >= 0) i = curIdxPre
            continue
          }

          const toEvict = findConflictingLoaded(eng, wm.effectiveBudgetMB)
          let evictFailed = false
          let evictedVramMB = 0
          if (toEvict.length) {
            for (const victim of toEvict) {
              try {
                log(`[scheduler] [${targetGpu}] 为 ${eng.label}（${req.priority}）释放 ${victim.label}（约 ${victim.vramMB}MB，有效预算 ${wm.effectiveBudgetMB}MB / 外部占用 ${wm.externalVramMB}MB）`)
                await victim.evict()
                stats.evictions += 1
                evictedVramMB += victim.vramMB
                record('evict', { gpuId: targetGpu, victim: victim.id, forEngine: eng.id, priority: req.priority, vramMB: victim.vramMB })
              } catch (e) {
                log(`[scheduler] 释放 ${victim.label} 失败：${(e && e.message) || e}`)
                let stillLoaded = true
                try { stillLoaded = !!victim.isLoaded() } catch { stillLoaded = true }
                if (stillLoaded) evictFailed = true
              }
            }
            if (sampleGpuLoad && evictedVramMB > 0) {
              // 轮询等待真实显存回落，避免固定 400ms 盲等引发冷启动 OOM
              const startSettle = Date.now()
              const maxWait = Math.max(s.evictSettleMs, s.evictMaxSettleMs)
              const initWait = Math.min(250, s.evictSettleMs)
              if (initWait > 0) await new Promise((r) => setTimeout(r, initWait))
              while (true) {
                try { probedLoad = await sampleGpuLoad({ force: true }) } catch { probedLoad = null }
                wm = gpuWatermarkFor(targetGpu, probedLoad)
                plan = planPlacement(eng.id, { loadOverride: probedLoad })
                const settledByPlan = plan.tier === 'hot' || plan.tier === 'hybrid' || plan.tier === 'warm'
                const settledByFree = wm.freeRealVramMB === null || wm.freeRealVramMB >= Math.max(512, Math.round(plan.hotAllocMB * 0.85))
                if (settledByPlan && settledByFree) break
                if (Date.now() - startSettle >= maxWait) break
                await new Promise((r) => setTimeout(r, 300))
              }
            } else if (s.evictSettleMs > 0) {
              await new Promise((r) => setTimeout(r, s.evictSettleMs))
              wm = gpuWatermarkFor(targetGpu, probedLoad)
              plan = planPlacement(eng.id, { loadOverride: probedLoad })
            }
          }
          const curIdx = queue.indexOf(req)
          if (req.settled) {
            if (curIdx >= 0) queue.splice(curIdx, 1)
            i = curIdx >= 0 ? curIdx - 1 : -1
            continue
          }
          plan = planPlacement(eng.id, { loadOverride: probedLoad })
          if (evictFailed || plan.tier === 'blocked') {
            if (plan.hardResourceBlock) {
              stats.watermarkBlocks += 1
              record('resource-lock-block', {
                gpuId: targetGpu,
                engineId: eng.id,
                reason: plan.blockReason || plan.reason,
              })
              if (curIdx >= 0) queue.splice(curIdx, 1)
              req.finishErr(makeVramError(plan.blockReason || plan.reason))
              progressed = true
              break
            }
            if (
              (evictFailed || plan.hardExternalBlock) &&
              activeGpuLeasesFor(targetGpu).length === 0
            ) {
              stats.watermarkBlocks += 1
              record('vram-watermark-block', {
                gpuId: targetGpu,
                engineId: eng.id,
                requiredMB: eng.vramMB,
                realVramUsedMB: wm.realVramUsedMB,
                externalVramMB: wm.externalVramMB,
                freeRealVramMB: wm.freeRealVramMB,
                evictFailed,
              })
              if (curIdx >= 0) queue.splice(curIdx, 1)
              req.finishErr(makeVramError(
                evictFailed
                  ? `释放冲突引擎失败，无法为 ${eng.label} 腾出显存（${targetGpu}）`
                  : `显存水位不足（${targetGpu} 当前实测占用 ${wm.realVramUsedMB}MB，剩余 ${wm.freeRealVramMB}MB，低于 ${eng.label} 所需约 ${eng.vramMB}MB）`
              ))
              progressed = true
              break
            }
            if (curIdx >= 0) i = curIdx
            continue
          }
          if (plan.tier === 'hybrid') {
            stats.spills += 1
            log(`[scheduler] ${eng.label}：${plan.reason}`)
            record('tier-spill', { engineId: eng.id, gpuId: targetGpu, hotAllocMB: plan.hotAllocMB, warmAllocMB: plan.warmAllocMB, offloadRatio: plan.offloadRatio })
          }
          // 系统内存低水位告警（不硬拦截，避免误杀 Windows 虚拟内存缓冲场景）
          let isEngLoaded = false
          try { isEngLoaded = !!eng.isLoaded() } catch { isEngLoaded = false }
          const freeRamMB = Math.max(0, Math.round(Number(getFreeRamMB()) || 0))
          if (!isEngLoaded && plan.warmAllocMB > 0 && freeRamMB < 1024) {
            log(`[scheduler] 系统可用内存偏低（剩余 ${freeRamMB}MB），加载 ${eng.label}（预计 ${plan.warmAllocMB}MB RAM）可能触发页面交换`)
            record('ram-watermark-warn', { engineId: eng.id, gpuId: targetGpu, freeRamMB, needRamMB: plan.warmAllocMB })
          }
          if (curIdx >= 0) queue.splice(curIdx, 1)
          req.finishOk(createLeaseObject(eng, req.priority, req.reason, plan))
          progressed = true
          break
        }
        if (progressed) pumpAgain = true
      } while (pumpAgain)
    } finally {
      pumping = false
      const needsReprobe = queue.some((q) => {
        if (q.settled) return false
        const eng = engines.get(q.engineId)
        return !eng || activeGpuLeasesFor(eng.gpuId).length === 0
      })
      if (needsReprobe && !reProbeTimer) {
        reProbeTimer = setTimeout(() => {
          reProbeTimer = null
          if (queue.some((q) => !q.settled)) schedulePump()
        }, 250)
        if (typeof reProbeTimer.unref === 'function') reProbeTimer.unref()
      }
    }
  }

  function acquire(engineId, options = {}) {
    const key = String(engineId || '').trim()
    const eng = engines.get(key)
    if (!eng) {
      return Promise.reject(new Error(`未注册的调度引擎：${key}`))
    }
    const priority = options.priority === 'batch' ? 'batch' : 'interactive'
    const reason = String(options.reason || '')
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 120000
    const signal = options.signal

    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError())
    }
    if (isZeroGpu(eng)) {
      if (checkLaunchGuard && eng.device !== 'external' && eng.gpuId !== 'external') {
        const rejectGuard = (msg) => {
          stats.watermarkBlocks += 1
          record('resource-lock-block', { gpuId: eng.gpuId, engineId: eng.id, reason: msg })
          return makeVramError(msg)
        }
        const cachedGpus = collectHardwareGpus(null)
        const hasLiveVram = cachedGpus.some((g) => g.realVramUsedMB !== null)
        const ld = (() => { try { return getLoad() } catch { return null } })()
        const telemetryAt = Number((ld && (ld.gpuTelemetryAt || ld.at)) || 0)
        const stale = !hasLiveVram || (telemetryAt > 0 && Date.now() - telemetryAt > 5000)
        const freeRamMB = Math.max(0, Math.round(Number(getFreeRamMB()) || 0))
        if (sampleGpuLoad && (stale || freeRamMB < 4096)) {
          return Promise.resolve().then(async () => {
            let probedLoad = null
            try { probedLoad = await sampleGpuLoad({ force: false }) } catch { probedLoad = null }
            if (signal && signal.aborted) throw makeAbortError()
            const guard = runLaunchGuard(eng, probedLoad)
            if (guard && guard.allowed === false) {
              throw rejectGuard(String(guard.reason || '显存或内存已占满，已禁止拉起其他框架或模型'))
            }
            return createLeaseObject(eng, priority, reason)
          })
        }
        const guard = runLaunchGuard(eng, null)
        if (guard && guard.allowed === false) {
          return Promise.reject(rejectGuard(String(guard.reason || '显存或内存已占满，已禁止拉起其他框架或模型')))
        }
      }
      return Promise.resolve(createLeaseObject(eng, priority, reason))
    }

    return new Promise((resolve, reject) => {
      let timer = null
      const onAbort = () => req.finishErr(makeAbortError())
      const req = {
        seq: ++seqCounter,
        engineId: key,
        priority,
        reason,
        enqueuedAt: Date.now(),
        settled: false,
        cleanup() {
          if (timer) { clearTimeout(timer); timer = null }
          if (signal) signal.removeEventListener('abort', onAbort)
        },
        finishOk(lease) {
          if (req.settled) { lease.release(); return }
          req.settled = true
          req.cleanup()
          resolve(lease)
        },
        finishErr(err) {
          if (req.settled) return
          req.settled = true
          req.cleanup()
          const idx = queue.indexOf(req)
          if (idx >= 0) queue.splice(idx, 1)
          reject(err)
          if (queue.length > 0) schedulePump()
        },
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => req.finishErr(makeTimeoutError(`等待 ${eng.label} 资源租约超时（${timeoutMs}ms）`)), timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      if (priority === 'interactive' && activeGpuLeasesFor(eng.gpuId).some((x) => x.lease.priority === 'batch')) {
        stats.yields += 1
        record('yield-request', { engineId: key, gpuId: eng.gpuId, reason })
      }
      queue.push(req)
      schedulePump()
    })
  }

  function hasInteractiveWaiting(gpuId = '') {
    return queue.some((q) => {
      if (q.settled || q.priority !== 'interactive') return false
      if (!gpuId) return true
      const eng = engines.get(q.engineId)
      return eng && eng.gpuId === gpuId
    })
  }

  async function evictAll(options = {}) {
    while (evictAllPromise) {
      await evictAllPromise.catch(() => {})
    }
    let run = null
    run = (async () => {
      evictingAll = true
      try {
        if (pumpPromise) {
          await pumpPromise.catch(() => {})
        }
        const exceptId = String(options.exceptId || '')
        const onlyGpu = String(options.gpuId || '')
        const activeIds = allActiveEngineIds()
        const evicted = []
        for (const eng of engines.values()) {
          if (isZeroGpu(eng)) continue
          if (onlyGpu && eng.gpuId !== onlyGpu) continue
          if (exceptId && eng.id === exceptId) continue
          if (activeIds.has(eng.id)) continue
          let loaded = false
          let busy = false
          try { loaded = !!eng.isLoaded() } catch { loaded = false }
          try { busy = !!eng.isBusy() } catch { busy = false }
          if (!loaded || busy) continue
          try {
            await eng.evict()
            stats.evictions += 1
            evicted.push(eng.id)
            record('manual-evict', { engineId: eng.id, gpuId: eng.gpuId, vramMB: eng.vramMB })
          } catch (e) {
            log(`[scheduler] 手动释放 ${eng.label} 失败：${(e && e.message) || e}`)
          }
        }
        return { ok: true, evicted }
      } finally {
        evictingAll = false
        if (evictAllPromise === run) evictAllPromise = null
        if (pumpAgain || queue.length > 0) schedulePump()
      }
    })()
    evictAllPromise = run
    return run
  }

  function snapshot() {
    const budgets = computeBudgets()
    const s = schedCfg()
    const engineList = Array.from(engines.values()).map((eng) => {
      let loaded = false
      let busy = false
      try { loaded = !!eng.isLoaded() } catch { loaded = false }
      try { busy = !!eng.isBusy() } catch { busy = false }
      return {
        id: eng.id,
        label: eng.label,
        capability: eng.capability,
        device: eng.device,
        gpuId: eng.gpuId,
        vramMB: eng.vramMB,
        ramMB: eng.ramMB,
        exclusive: eng.exclusive,
        canSpillToRam: eng.canSpillToRam,
        canDemoteToCpu: eng.canDemoteToCpu,
        loaded,
        busy,
      }
    })
    const activeList = Array.from(activeLeases.values()).map((l) => ({
      id: l.id,
      engineId: l.engineId,
      label: l.label,
      capability: l.capability,
      device: l.device,
      gpuId: l.gpuId,
      vramMB: l.vramMB,
      ramMB: l.ramMB,
      placement: l.placement,
      priority: l.priority,
      reason: l.reason,
      acquiredAt: l.acquiredAt,
    }))
    const queueList = queue.filter((q) => !q.settled).map((q) => ({
      engineId: q.engineId,
      priority: q.priority,
      reason: q.reason,
      enqueuedAt: q.enqueuedAt,
    }))

    // 按物理 GPU 汇总视图（无硬件探测数据时至少从引擎列表推导）
    const hwGpus = collectHardwareGpus()
    const gpuIds = new Set(hwGpus.map((g) => g.id))
    for (const e of engineList) {
      if (e.gpuId && e.gpuId.startsWith('gpu-')) gpuIds.add(e.gpuId)
    }
    const gpus = Array.from(gpuIds).sort().map((gid) => {
      const hw = hwGpus.find((g) => g.id === gid)
      const idx = hw ? hw.index : Number(gid.replace('gpu-', '')) || 0
      const loadedOnGpu = engineList.filter((e) => e.gpuId === gid && e.loaded)
      const usedVramMB = loadedOnGpu.reduce((acc, e) => acc + (Number(e.vramMB) || 0), 0)
      const leasesOnGpu = activeList.filter((l) => l.gpuId === gid)
      const wm = gpuWatermarkFor(gid)
      return {
        id: gid,
        index: idx,
        name: hw ? hw.name : ('GPU ' + idx),
        vendor: hw ? hw.vendor : '',
        vramTotalMB: hw ? hw.vramTotalMB : 0,
        vramBudgetMB: wm.baseBudgetMB,
        effectiveBudgetMB: wm.effectiveBudgetMB,
        usedVramMB,
        realVramUsedMB: wm.realVramUsedMB,
        externalVramMB: wm.externalVramMB,
        freeRealVramMB: wm.freeRealVramMB,
        vramPct: wm.vramPct,
        watermark: wm.watermark,
        telemetryAt: wm.telemetryAt,
        activeLeases: leasesOnGpu,
        loadedEngines: loadedOnGpu,
      }
    })

    // 统一分层运行池汇总（热层 GPU VRAM + 温层自定义 RAM 池 + 独立 NPU 通道）
    const warm = warmPoolState()
    const hotTotalMB = gpus.reduce((a, g) => a + (g.vramTotalMB || 0), 0)
    const hotBudgetMB = gpus.reduce((a, g) => a + (g.vramBudgetMB || 0), 0)
    const hotEffectiveMB = gpus.reduce((a, g) => a + (g.effectiveBudgetMB || 0), 0)
    const hotUsedMB = gpus.reduce((a, g) => a + (g.usedVramMB || 0), 0)
    const hasRealTelemetry = gpus.some((g) => g.realVramUsedMB !== null)
    const hotRealUsedMB = hasRealTelemetry
      ? gpus.reduce((a, g) => a + (g.realVramUsedMB || 0), 0)
      : null
    const hotExternalMB = gpus.reduce((a, g) => a + (g.externalVramMB || 0), 0)
    const npuActive = engineList.some((e) => (e.device === 'npu' || e.gpuId === 'npu') && e.loaded)
    const pool = {
      hotTotalMB,
      hotBudgetMB,
      hotEffectiveMB,
      hotUsedMB,
      hotRealUsedMB,
      hotExternalMB,
      warmBudgetMB: warm.budgetMB,
      warmEffectiveMB: warm.effectiveBudgetMB,
      warmUsedMB: warm.usedMB,
      warmFreeMB: warm.availableMB,
      totalPoolMB: hotBudgetMB + warm.budgetMB,
      effectivePoolMB: hotEffectiveMB + warm.effectiveBudgetMB,
      usedPoolMB: hotUsedMB + warm.usedMB,
      npuActive,
    }

    return {
      pool,
      budgets,
      gpus,
      preemptPolicy: s.preemptPolicy,
      evictSettleMs: s.evictSettleMs,
      keepCpuServices: s.keepCpuServices,
      activeLeases: activeList,
      queue: queueList,
      engines: engineList,
      stats: { ...stats },
      recentEvents: recentEvents.slice(-15),
    }
  }

  return {
    registerEngine,
    unregisterEngine,
    planPlacement,
    acquire,
    hasInteractiveWaiting,
    evictAll,
    snapshot,
  }
}
