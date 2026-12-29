/**
 * Omni Serving Runtime 内核（阶段 B）。
 *
 * 定位：将 llama.cpp / Strata / FLM / OGA / ONNX / SD.cpp 等异构后端全部下沉为
 * 标准 `RuntimeDriver` 驱动，对上只暴露：
 *   - 统一分层运行池（Hot VRAM + Warm RAM + NPU 通道，由 ResourceLeaseManager 托管）
 *   - 面向模态/能力（chat / vision / embed / tts / asr / image / video / omni）的统一调用与路由
 *   - 统一崩溃归因（OOM / 缺 DLL / 端口冲突 / 超时 / 驱逐）与按驱动熔断器
 *   - 统一优雅退场与孤儿进程收口（shutdownAll）
 */

const FAILURE_RULES = [
  {
    kind: 'oom',
    patterns: [
      /VramWatermarkError/i,
      /显存水位不足/,
      /out of memory/i,
      /cuda\s*error[^.\n]*memory/i,
      /hip\s*error[^.\n]*memory/i,
      /vulkan[^.\n]*out of (?:device )?memory/i,
      /ggml_backend_.*alloc_buffer.*failed/i,
      /failed to allocate\s+\d+/i,
      /std::bad_alloc/i,
      /onnxruntime.*allocate/i,
      /not enough (?:gpu )?memory/i,
    ],
    hint: '显存或内存池不足：建议调大温层内存池配额、降低上下文长度、或先释放空闲引擎。',
  },
  {
    kind: 'missing-dll',
    patterns: [
      /ERR_DLOPEN_FAILED/i,
      /specified module could not be found/i,
      /找不到指定的模块/,
      /0xc0000135/i,
      /-1073741515/,
      /(?:vcruntime140|msvcp140|cublas|cudart|cudnn|hiprtc|amdhip64|onnxruntime)[^\n]*(?:not found|missing|无法定位|找不到)/i,
      /cannot open shared object file/i,
    ],
    hint: '缺少底层运行库（VC++ / CUDA / ROCm / ONNX DLL）：请检查框架安装完整性或重新安装对应驱动。',
  },
  {
    kind: 'port-conflict',
    patterns: [
      /EADDRINUSE/i,
      /address already in use/i,
      /bind(?:\(\))?\s+failed/i,
      /通常每个套接字地址/,
      /端口已被占用/,
    ],
    hint: '本地监听端口冲突：请释放占用端口的残留进程，或在设置中调整端口段。',
  },
  {
    kind: 'evicted',
    patterns: [
      /AbortError/i,
      /等待资源租约已取消/,
      /已主动释放|已驱逐/,
    ],
    hint: '任务被调度器主动取消或让出，无需处理。',
  },
  {
    kind: 'timeout',
    patterns: [
      /TimeoutError/i,
      /timed?\s*out/i,
      /等待.*超时/,
      /ETIMEDOUT/i,
    ],
    hint: '引擎启动或推理超时：模型首次冷加载较慢，可适当放宽超时或检查硬件负载。',
  },
]

/**
 * 将子进程 stderr / Error 归类为结构化故障原因。
 * @param {Error|string|object} errOrText
 * @returns {{ kind: string, message: string, hint: string, status: number|null }}
 */
export function classifyFailure(errOrText) {
  const status = errOrText && typeof errOrText === 'object' && Number.isFinite(Number(errOrText.status))
    ? Number(errOrText.status)
    : null
  const name = errOrText && typeof errOrText === 'object' && errOrText.name ? String(errOrText.name) : ''
  const msg = errOrText && typeof errOrText === 'object' && errOrText.message
    ? String(errOrText.message)
    : String(errOrText || '')
  const haystack = `${name} ${msg}`

  if (status === 507) {
    return { kind: 'oom', message: msg, hint: FAILURE_RULES[0].hint, status }
  }
  if (status === 499 || name === 'AbortError') {
    return { kind: 'evicted', message: msg, hint: FAILURE_RULES[3].hint, status }
  }
  if (status === 429) {
    return { kind: 'busy', message: msg || '服务繁忙，请稍后重试', hint: '引擎当前正忙，请稍后重试。', status }
  }
  for (const rule of FAILURE_RULES) {
    if (rule.patterns.some((re) => re.test(haystack))) {
      return { kind: rule.kind, message: msg, hint: rule.hint, status }
    }
  }
  if (status >= 400 && status < 500 && status !== 408 && status !== 429 && status !== 499) {
    return {
      kind: 'client-error',
      message: msg || '请求参数无效',
      hint: '',
      status,
    }
  }
  return {
    kind: 'crash',
    message: msg || '未知运行时异常',
    hint: '底层驱动异常退出：请查看运行日志，必要时重置熔断器后重试。',
    status,
  }
}

function makeBreakerError(driverLabel, info, cooldownMs) {
  const sec = Math.max(1, Math.ceil(cooldownMs / 1000))
  const err = new Error(`${driverLabel} 已触发熔断保护（最近原因：${info.kind}，约 ${sec}s 后恢复）。${info.hint}`)
  err.name = 'DriverCircuitOpenError'
  err.status = 503
  err.failureKind = info.kind
  err.cooldownMs = cooldownMs
  return err
}

export function createOmniRuntime(opts = {}) {
  const leaseMgr = opts.leaseMgr
  if (!leaseMgr || typeof leaseMgr.registerEngine !== 'function') {
    throw new Error('createOmniRuntime: 必须传入有效的 leaseMgr 实例')
  }
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const oomCooldownMs = Number(opts.oomCooldownMs) > 0 ? Number(opts.oomCooldownMs) : 30000
  const dllCooldownMs = Number(opts.dllCooldownMs) > 0 ? Number(opts.dllCooldownMs) : 60000
  const crashCooldownMs = Number(opts.crashCooldownMs) > 0 ? Number(opts.crashCooldownMs) : 20000

  /** @type {Map<string, object>} */
  const drivers = new Map()
  /** @type {Map<string, object>} */
  const healthMap = new Map()
  let shutdownPromise = null

  function ensureHealth(id) {
    let h = healthMap.get(id)
    if (!h) {
      h = {
        consecutiveFailures: 0,
        oomCount: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        lastFailure: null,
        breakerOpenUntil: 0,
      }
      healthMap.set(id, h)
    }
    return h
  }

  /**
   * 注册一个标准 RuntimeDriver，并自动向统一分层资源池（leaseMgr）登记。
   */
  function registerDriver(id, spec = {}) {
    const key = String(id || '').trim()
    if (!key) throw new Error('registerDriver: 缺少驱动 id')

    const modalities = Array.isArray(spec.modalities) && spec.modalities.length
      ? spec.modalities.map((m) => String(m).trim().toLowerCase()).filter(Boolean)
      : [String(spec.capability || 'generic').trim().toLowerCase()]
    const backendNameFn = typeof spec.backendName === 'function'
      ? () => String(spec.backendName() || key)
      : () => String(spec.backendName || key)
    const labelFn = typeof spec.label === 'function'
      ? () => String(spec.label() || key)
      : () => String(spec.label || key)

    const engineEntry = leaseMgr.registerEngine(key, {
      ...spec,
      capability: spec.capability || modalities[0] || 'generic',
    })

    const driver = {
      id: key,
      get label() { return labelFn() },
      get backendName() { return backendNameFn() },
      modalities,
      engine: engineEntry,
      stop: typeof spec.stop === 'function'
        ? spec.stop
        : (typeof spec.evict === 'function' ? spec.evict : async () => {}),
      health: typeof spec.health === 'function' ? spec.health : null,
      invoke: typeof spec.invoke === 'function' ? spec.invoke : null,
      modalityState: typeof spec.modalityState === 'function' ? spec.modalityState : null,
    }
    drivers.set(key, driver)
    ensureHealth(key)
    return driver
  }

  function unregisterDriver(id) {
    const key = String(id || '').trim()
    drivers.delete(key)
    healthMap.delete(key)
    if (typeof leaseMgr.unregisterEngine === 'function') leaseMgr.unregisterEngine(key)
  }

  function getBreakerState(driverId) {
    const h = healthMap.get(driverId)
    if (!h) {
      return {
        state: 'closed',
        cooldownRemainingMs: 0,
        consecutiveFailures: 0,
        oomCount: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        lastFailure: null,
      }
    }
    const now = Date.now()
    if (h.breakerOpenUntil > 0 && h.breakerOpenUntil <= now) {
      h.breakerOpenUntil = 0
      h.consecutiveFailures = 0
    }
    const remaining = h.breakerOpenUntil > now ? (h.breakerOpenUntil - now) : 0
    return {
      state: remaining > 0 ? 'open' : 'closed',
      cooldownRemainingMs: remaining,
      consecutiveFailures: h.consecutiveFailures,
      oomCount: h.oomCount,
      totalFailures: h.totalFailures,
      totalSuccesses: h.totalSuccesses,
      lastFailure: h.lastFailure,
    }
  }

  function recordSuccess(driverId) {
    const h = ensureHealth(driverId)
    h.consecutiveFailures = 0
    h.breakerOpenUntil = 0
    h.totalSuccesses += 1
  }

  function recordFailure(driverId, errOrText) {
    const info = classifyFailure(errOrText)
    if (info.kind === 'evicted' || info.kind === 'client-error' || info.kind === 'busy') return info
    const h = ensureHealth(driverId)
    h.consecutiveFailures += 1
    h.totalFailures += 1
    if (info.kind === 'oom') h.oomCount += 1
    h.lastFailure = { at: Date.now(), kind: info.kind, message: info.message, hint: info.hint }

    let tripMs = 0
    if (info.kind === 'missing-dll') {
      tripMs = dllCooldownMs
    } else if (info.kind === 'oom' && h.consecutiveFailures >= 2) {
      tripMs = oomCooldownMs
    } else if (h.consecutiveFailures >= 3) {
      tripMs = crashCooldownMs
    }
    if (tripMs > 0) {
      h.breakerOpenUntil = Date.now() + tripMs
      const d = drivers.get(driverId)
      log(`[omni-runtime] 驱动 ${d ? d.label : driverId} 触发熔断（${info.kind}，冷却 ${Math.round(tripMs / 1000)}s）：${info.message}`)
    }
    return info
  }

  function resetBreaker(driverId = '') {
    if (driverId) {
      const h = healthMap.get(driverId)
      if (!h) return
      h.consecutiveFailures = 0
      h.breakerOpenUntil = 0
      return
    }
    for (const h of healthMap.values()) {
      h.consecutiveFailures = 0
      h.breakerOpenUntil = 0
    }
  }

  /**
   * 统一带熔断保护与分层池租约的执行入口。
   */
  async function runWithLease(driverId, fn, options = {}) {
    const key = String(driverId || '').trim()
    const drv = drivers.get(key)
    if (!drv) throw new Error(`未注册的 Omni 驱动：${key}`)

    const br = getBreakerState(key)
    if (br.state === 'open' && !options.ignoreBreaker) {
      throw makeBreakerError(drv.label, br.lastFailure || { kind: 'crash', hint: '' }, br.cooldownRemainingMs)
    }

    let lease = null
    try {
      try {
        lease = await leaseMgr.acquire(key, options)
      } catch (acqErr) {
        const isWaitTimeout = acqErr && (acqErr.status === 504 || acqErr.name === 'LeaseTimeoutError')
        const isAbort = acqErr && (acqErr.status === 499 || acqErr.name === 'AbortError')
        if (!isWaitTimeout && !isAbort) recordFailure(key, acqErr)
        throw acqErr
      }
      const result = await fn({ lease, placement: lease.placement, driver: drv })
      recordSuccess(key)
      return result
    } catch (e) {
      if (lease) recordFailure(key, e)
      throw e
    } finally {
      if (lease) {
        try { lease.release() } catch { /* ignore */ }
      }
    }
  }

  /**
   * 面向模态/能力调用（调用方无需感知底层框架名）。
   */
  function resolveDriverForCapability(capability) {
    const cap = String(capability || '').trim().toLowerCase()
    const candidates = []
    for (const drv of drivers.values()) {
      if (!drv.modalities.includes(cap)) continue
      const br = getBreakerState(drv.id)
      let loaded = false
      try { loaded = !!drv.engine.isLoaded() } catch { loaded = false }
      candidates.push({ drv, open: br.state === 'open', loaded })
    }
    if (!candidates.length) return null
    // 优先选择未熔断、已加载、有 invoke 实现的驱动
    candidates.sort((a, b) => {
      if (a.open !== b.open) return a.open ? 1 : -1
      const aHasInv = a.drv.invoke ? 0 : 1
      const bHasInv = b.drv.invoke ? 0 : 1
      if (aHasInv !== bHasInv) return aHasInv - bHasInv
      if (a.loaded !== b.loaded) return a.loaded ? -1 : 1
      return 0
    })
    return candidates[0].drv
  }

  async function invokeByCapability(capability, req = {}, options = {}) {
    const drv = resolveDriverForCapability(capability)
    if (!drv) {
      const err = new Error(`当前运行时没有可用的「${capability}」模态驱动`)
      err.status = 404
      throw err
    }
    if (typeof drv.invoke !== 'function') {
      const err = new Error(`驱动 ${drv.label} 未实现统一 invoke 接口`)
      err.status = 501
      throw err
    }
    return runWithLease(drv.id, ({ lease, placement }) => drv.invoke(req, { lease, placement }), options)
  }

  /**
   * 优雅退场与孤儿进程收口：并行停止全部已注册驱动，单驱动带硬超时防卡死。
   */
  async function shutdownAll(options = {}) {
    if (shutdownPromise) return shutdownPromise
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 5000
    shutdownPromise = (async () => {
      const stopped = []
      const failed = []
      const tasks = Array.from(drivers.values()).map(async (drv) => {
        let timer = null
        try {
          await Promise.race([
            Promise.resolve().then(() => drv.stop()),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`停止超时（${timeoutMs}ms）`)), timeoutMs)
              if (typeof timer.unref === 'function') timer.unref()
            }),
          ])
          stopped.push(drv.id)
        } catch (e) {
          const msg = (e && e.message) || String(e)
          failed.push({ id: drv.id, error: msg })
          log(`[omni-runtime] 退场停止 ${drv.label} 失败：${msg}`)
        } finally {
          if (timer) clearTimeout(timer)
        }
      })
      await Promise.all(tasks)
      return { ok: failed.length === 0, stopped, failed }
    })()
    try {
      return await shutdownPromise
    } finally {
      shutdownPromise = null
    }
  }

  /**
   * 统一运行时状态快照（融合资源池 + 模态能力视图 + 驱动健康/熔断状态）。
   */
  function snapshot() {
    const leaseSnap = leaseMgr.snapshot()
    const engById = new Map((leaseSnap.engines || []).map((e) => [e.id, e]))
    const driverViews = Array.from(drivers.values()).map((drv) => {
      const e = engById.get(drv.id) || {}
      return {
        id: drv.id,
        label: drv.label,
        backendName: drv.backendName,
        modalities: drv.modalities.slice(),
        device: e.device || drv.engine.device,
        gpuId: e.gpuId || drv.engine.gpuId,
        vramMB: e.vramMB ?? drv.engine.vramMB,
        ramMB: e.ramMB ?? drv.engine.ramMB,
        canSpillToRam: !!e.canSpillToRam,
        canDemoteToCpu: !!e.canDemoteToCpu,
        loaded: !!e.loaded,
        busy: !!e.busy,
        breaker: getBreakerState(drv.id),
      }
    })

    // 面向模态的能力汇总（淡化底层框架名；支持驱动按单模态精确上报 loaded/busy，避免多模态共享引擎误联动）
    const capabilities = {}
    for (const dv of driverViews) {
      const drvObj = drivers.get(dv.id)
      for (const mod of dv.modalities) {
        const prev = capabilities[mod] || { modality: mod, ready: false, loaded: false, busy: false, healthy: false, drivers: [] }
        const healthy = dv.breaker.state === 'closed'
        let modLoaded = dv.loaded
        let modBusy = dv.busy
        if (drvObj && typeof drvObj.modalityState === 'function') {
          try {
            const st = drvObj.modalityState(mod)
            if (st && typeof st === 'object') {
              if (typeof st.loaded === 'boolean') modLoaded = st.loaded
              if (typeof st.busy === 'boolean') modBusy = st.busy
            }
          } catch { /* fallback to driver-level state */ }
        }
        prev.loaded = prev.loaded || modLoaded
        prev.busy = prev.busy || modBusy
        prev.healthy = prev.healthy || healthy
        prev.ready = prev.healthy
        prev.drivers.push(dv.id)
        capabilities[mod] = prev
      }
    }

    return {
      ...leaseSnap,
      capabilities,
      drivers: driverViews,
    }
  }

  /**
   * 仅做熔断器检查与健康记账的执行入口（适合内部自行管理精确租约的驱动，如 image-gen / video-gen）。
   */
  async function runWithBreaker(driverId, fn, options = {}) {
    const key = String(driverId || '').trim()
    const drv = drivers.get(key)
    if (!drv) throw new Error(`未注册的 Omni 驱动：${key}`)

    const br = getBreakerState(key)
    if (br.state === 'open' && !options.ignoreBreaker) {
      throw makeBreakerError(drv.label, br.lastFailure || { kind: 'crash', hint: '' }, br.cooldownRemainingMs)
    }

    try {
      const result = await fn({ driver: drv })
      recordSuccess(key)
      return result
    } catch (e) {
      recordFailure(key, e)
      throw e
    }
  }

  return {
    registerDriver,
    unregisterDriver,
    planPlacement: (id, o) => leaseMgr.planPlacement(id, o),
    runWithLease,
    runWithBreaker,
    resolveDriverForCapability,
    invokeByCapability,
    classifyFailure,
    recordSuccess,
    recordFailure,
    resetBreaker,
    getBreakerState,
    shutdownAll,
    snapshot,
  }
}
