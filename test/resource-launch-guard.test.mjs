import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateLaunchAdmission, makeResourceLockError } from '../lib/resource-guard.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const DUAL_GPUS_T10_SATURATED = [
  { id: 'gpu-0', name: 'RX 9070 XT', vramTotalMB: 16384, realVramUsedMB: 1024, freeRealVramMB: 15360, vramPct: 6.3 },
  { id: 'gpu-1', name: 'Tesla T10', vramTotalMB: 16384, realVramUsedMB: 15931, freeRealVramMB: 453, vramPct: 97.2 },
]

const OCCUPANT_CASES = [
  {
    name: 'Strata',
    activeEngines: [{ id: 'chat-strata-cuda', label: 'Qwen4-35B-A3B', backend: 'strata-cuda', gpuId: 'gpu-1', ready: true, starting: false }],
    expectRe: /strata-cuda/,
  },
  {
    name: 'llama.cpp CUDA',
    activeEngines: [{ id: 'chat-llamacpp-cuda', label: 'Qwen4-35B', backend: 'llamacpp-cuda', gpuId: 'gpu-1', ready: true, starting: false }],
    expectRe: /llamacpp-cuda/,
  },
  {
    name: '外部未托管进程（activeEngines 为空）',
    activeEngines: [],
    expectRe: /453 MB/,
  },
]

test('resource-guard: 任意框架或外部进程占满显存+内存时，禁止拉起所有其他框架和模型', () => {
  const ram = { totalRamMB: 65536, freeRamMB: 1843 }
  const targets = [
    { id: 'vision-llamacpp-cuda', label: 'vision', backend: 'llamacpp-cuda', device: 'gpu', gpuId: 'gpu-1', isLoaded: false },
    { id: 'chat-strata-cuda-2', label: 'strata', backend: 'strata-cuda', device: 'gpu', gpuId: 'gpu-1', isLoaded: false },
    { id: 'translate-vulkan', label: 'translate', backend: 'llamacpp-vulkan', device: 'gpu', gpuId: 'gpu-0', isLoaded: false },
    { id: 'chat-flm', label: 'flm', backend: 'flm', device: 'npu', gpuId: 'npu', isLoaded: false },
    { id: 'tts-gpu', label: 'ONNX TTS', backend: 'onnx-tts', device: 'gpu', gpuId: 'gpu-0', isLoaded: false, canDemoteToCpu: true },
    { id: 'asr-cpu', label: 'SenseVoice ASR', backend: 'asr', device: 'cpu', gpuId: 'cpu', isLoaded: false },
    { id: 'image-gen', label: 'SD.cpp 生图', backend: 'sd-cpp', device: 'gpu', gpuId: 'gpu-0', isLoaded: false },
  ]
  for (const occ of OCCUPANT_CASES) {
    for (const target of targets) {
      const res = evaluateLaunchAdmission({
        target,
        activeEngines: occ.activeEngines,
        gpus: DUAL_GPUS_T10_SATURATED,
        ram,
      })
      assert.equal(res.allowed, false, `[${occ.name}] 应禁止拉起 ${target.id}`)
      assert.equal(res.code, 'VRAM_RAM_EXHAUSTED')
      assert.match(res.reason, occ.expectRe)
      assert.match(res.reason, /453 MB/)
    }
  }
})

test('resource-guard: 显存饱和但系统内存充足时，阻止同卡不可降级 GPU 模型，放行空闲副卡、可降级引擎、已就绪及外部模型', () => {
  const ram = { totalRamMB: 65536, freeRamMB: 24576 }
  for (const occ of OCCUPANT_CASES.slice(0, 2)) {
    const active = occ.activeEngines
    const sameGpu = evaluateLaunchAdmission({
      target: { id: 'vision-llamacpp-cuda', label: 'vision', backend: 'llamacpp-cuda', device: 'gpu', gpuId: 'gpu-1', isLoaded: false },
      activeEngines: active,
      gpus: DUAL_GPUS_T10_SATURATED,
      ram,
    })
    assert.equal(sameGpu.allowed, false, `[${occ.name}] 同卡 gpu-1 应拦截`)
    assert.equal(sameGpu.code, 'VRAM_EXHAUSTED')

    const otherGpu = evaluateLaunchAdmission({
      target: { id: 'tts-gpu', label: 'ONNX TTS', backend: 'onnx-tts', device: 'gpu', gpuId: 'gpu-0', isLoaded: false },
      activeEngines: active,
      gpus: DUAL_GPUS_T10_SATURATED,
      ram,
    })
    assert.equal(otherGpu.allowed, true, `[${occ.name}] 空闲副卡 gpu-0 应放行`)

    const demotable = evaluateLaunchAdmission({
      target: { id: 'tts-gpu', label: 'ONNX TTS', backend: 'onnx-tts', device: 'gpu', gpuId: 'gpu-1', isLoaded: false, canDemoteToCpu: true },
      activeEngines: active,
      gpus: DUAL_GPUS_T10_SATURATED,
      ram,
    })
    assert.equal(demotable.allowed, true, `[${occ.name}] 内存充足时可降级引擎允许交由调度器降级到 CPU`)

    const selfId = active[0].id
    const selfLoaded = evaluateLaunchAdmission({
      target: { id: selfId, label: 'running', backend: active[0].backend, device: 'gpu', gpuId: 'gpu-1', isLoaded: true },
      activeEngines: active,
      gpus: DUAL_GPUS_T10_SATURATED,
      ram,
    })
    assert.equal(selfLoaded.allowed, true, `[${occ.name}] 已就绪自身模型应放行`)

    const ext = evaluateLaunchAdmission({
      target: { id: 'image-gen', label: '外部生图', backend: 'openai-compat', device: 'external', gpuId: 'external', isLoaded: false },
      activeEngines: active,
      gpus: DUAL_GPUS_T10_SATURATED,
      ram,
    })
    assert.equal(ext.allowed, true)
  }
})

test('resource-guard: 系统内存危急（< 2 GB）且无 GPU 遥测时，无论当前是 FLM/llama.cpp/空都禁止拉起新模型', () => {
  const cases = [
    [{ id: 'chat-flm', label: 'flm', backend: 'flm', gpuId: 'npu', ready: true }],
    [{ id: 'chat-llamacpp-vulkan', label: 'llama', backend: 'llamacpp-vulkan', gpuId: 'gpu-0', ready: true }],
    [],
  ]
  for (const activeEngines of cases) {
    const res = evaluateLaunchAdmission({
      target: { id: 'translate-vulkan', label: 'translate', backend: 'llamacpp-vulkan', device: 'gpu', gpuId: 'gpu-0', isLoaded: false },
      activeEngines,
      gpus: [],
      ram: { totalRamMB: 65536, freeRamMB: 1500 },
    })
    assert.equal(res.allowed, false)
    assert.equal(res.code, 'RAM_EXHAUSTED')
  }
})

test('resource-guard: enforce=false 时放行', () => {
  const res = evaluateLaunchAdmission({
    target: { id: 'vision-llamacpp-cuda', label: 'vision', backend: 'llamacpp-cuda', device: 'gpu', gpuId: 'gpu-1', isLoaded: false },
    activeEngines: OCCUPANT_CASES[0].activeEngines,
    gpus: DUAL_GPUS_T10_SATURATED,
    ram: { totalRamMB: 65536, freeRamMB: 512 },
    enforce: false,
  })
  assert.equal(res.allowed, true)
})

test('resource-lease 集成: 显存+内存双饱和时（无论 llama.cpp 或 Strata 运行），TTS/ASR/生图均 507 且不降级不驱逐', async () => {
  for (const occ of OCCUPANT_CASES.slice(0, 2)) {
    let llmEvicted = false
    const loadSnapshot = {
      gpus: [
        { id: 'gpu-0', index: 0, name: 'RX 9070 XT', vramUsedMB: 1024, vramTotalMB: 16384 },
        { id: 'gpu-1', index: 1, name: 'Tesla T10', vramUsedMB: 15931, vramTotalMB: 16384 },
      ],
    }
    const mgr = createResourceLeaseManager({
      getHardware: () => ({
        gpus: [
          { index: 0, name: 'RX 9070 XT', vendor: 'amd', vramMB: 16384 },
          { index: 1, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 },
        ],
      }),
      getLoad: () => loadSnapshot,
      sampleGpuLoad: async () => ({ available: true, at: Date.now(), ...loadSnapshot }),
      getTotalRamMB: () => 65536,
      getFreeRamMB: () => 1800,
      checkLaunchGuard: ({ engine, gpuId, device, isLoaded, gpus, ram, enforce }) => evaluateLaunchAdmission({
        target: { id: engine.id, label: engine.label, backend: engine.capability, device, gpuId, isLoaded, canDemoteToCpu: !!engine.canDemoteToCpu },
        activeEngines: occ.activeEngines,
        gpus,
        ram,
        enforce,
      }),
    })
    mgr.registerEngine('llm-gpu', {
      label: occ.name,
      device: 'gpu',
      gpuId: 'gpu-1',
      vramMB: 15800,
      ramMB: 40000,
      protectFromEvict: true,
      isLoaded: () => true,
      evict: async () => { llmEvicted = true },
    })
    mgr.registerEngine('tts-gpu', {
      label: 'ONNX TTS',
      device: 'gpu',
      gpuId: 'gpu-0',
      vramMB: 2457,
      ramMB: 1024,
      canDemoteToCpu: true,
      isLoaded: () => false,
    })
    mgr.registerEngine('asr-cpu', {
      label: 'SenseVoice ASR',
      device: 'cpu',
      gpuId: 'cpu',
      vramMB: 0,
      ramMB: 1024,
      isLoaded: () => false,
    })
    mgr.registerEngine('image-gen', {
      label: 'SD.cpp 生图',
      device: 'gpu',
      gpuId: 'gpu-1',
      vramMB: 8192,
      ramMB: 4096,
      isLoaded: () => false,
    })

    await assert.rejects(() => mgr.acquire('tts-gpu', { reason: 'speech' }), (e) => e && e.status === 507 && e.name === 'VramWatermarkError')
    await assert.rejects(() => mgr.acquire('asr-cpu', { reason: 'transcribe' }), (e) => e && e.status === 507 && e.name === 'VramWatermarkError')
    await assert.rejects(() => mgr.acquire('image-gen', { reason: 'draw' }), (e) => e && e.status === 507 && e.name === 'VramWatermarkError')
    assert.equal(llmEvicted, false, `[${occ.name}] 不应被误驱逐`)

    const llmLease = await mgr.acquire('llm-gpu', { reason: 'chat' })
    assert.equal(llmLease.engineId, 'llm-gpu')
    llmLease.release()
  }
})

test('resource-lease 集成: 仅显存饱和但内存充足时，可降级 TTS 自动落到温层 CPU，不抢占饱和卡', async () => {
  const loadSnapshot = {
    gpus: [{ id: 'gpu-1', index: 1, name: 'Tesla T10', vramUsedMB: 15931, vramTotalMB: 16384 }],
  }
  const mgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 1, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => loadSnapshot,
    sampleGpuLoad: async () => ({ available: true, at: Date.now(), ...loadSnapshot }),
    getTotalRamMB: () => 65536,
    getFreeRamMB: () => 24576,
    checkLaunchGuard: ({ engine, gpuId, device, isLoaded, gpus, ram, enforce }) => evaluateLaunchAdmission({
      target: { id: engine.id, label: engine.label, backend: engine.capability, device, gpuId, isLoaded, canDemoteToCpu: !!engine.canDemoteToCpu },
      activeEngines: OCCUPANT_CASES[1].activeEngines,
      gpus,
      ram,
      enforce,
    }),
  })
  mgr.registerEngine('tts-gpu', {
    label: 'ONNX TTS',
    device: 'gpu',
    gpuId: 'gpu-1',
    vramMB: 2048,
    ramMB: 1024,
    canDemoteToCpu: true,
    isLoaded: () => false,
  })
  const lease = await mgr.acquire('tts-gpu', { reason: 'voice' })
  assert.equal(lease.placement.tier, 'warm')
  assert.equal(lease.device, 'cpu')
  lease.release()
})

test('supervisor 集成: beforeEnsure / beforeModelLoad 拒绝时直接返回 507 且记录 lastError，不启动子进程', async () => {
  const lockErr = makeResourceLockError('已禁止拉起「vision」：显存与内存已满')
  const sup = new NpuSupervisor({
    runtimeEnabled: true,
    beforeEnsure: async () => { throw lockErr },
    beforeModelLoad: async () => { throw lockErr },
    slots: [
      { id: 'vision-cold', alias: 'vision-cold', backend: 'llamacpp-cuda', model: 'C:\\fake\\vision.gguf', enabled: true },
      { id: 'vision-router', alias: 'vision-router', backend: 'llamacpp-cuda', model: 'C:\\fake\\vision2.gguf', enabled: true },
    ],
    log: () => {},
  })

  await assert.rejects(() => sup.ensure('vision-cold'), (e) => e && e.status === 507)
  assert.equal(sup.slots.get('vision-cold').ready, false)
  assert.equal(sup.slots.get('vision-cold').lastError && sup.slots.get('vision-cold').lastError.status, 507)

  const routed = sup.slots.get('vision-router')
  routed.ready = true
  routed.routerKey = 'llamacpp-cuda'
  routed.routerModel = 'vision-router'
  sup._routers.set('llamacpp-cuda', {
    ready: true,
    modelStates: new Map([['vision-router', 'unloaded']]),
  })
  await assert.rejects(() => sup.ensure('vision-router', { warm: true }), (e) => e && e.status === 507)
  assert.equal(routed.lastError && routed.lastError.status, 507)
  assert.equal(routed._warmInFlight, undefined)

  await sup.dispose()
})

test('index.js 接线校验: 通用 activeRunningEngines 已替代 activeStrataSlots', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.match(src, /from '\.\/lib\/resource-guard\.mjs'/)
  assert.match(src, /evaluateLaunchAdmission/)
  assert.match(src, /activeRunningEngines/)
  assert.doesNotMatch(src, /activeStrataSlots/)
  assert.match(src, /beforeModelLoad\s*:/)
  assert.match(src, /checkLaunchGuard\s*:/)
  assert.match(src, /protectFromEvict\s*:/)
  assert.match(src, /hasLiveVram/)
  assert.match(src, /force:\s*true,\s*maxAgeMs:\s*0/)
  assert.match(src, /_vramAt/)
})

test('回归 Fix 2: router modelStates 未探测或 busy>0 时不自拦截，unloaded 被拒后放行会清 lastError', async () => {
  let shouldBlock = true
  let guardCalls = 0
  const sup = new NpuSupervisor({
    runtimeEnabled: true,
    beforeModelLoad: async () => {
      guardCalls += 1
      if (shouldBlock) throw makeResourceLockError('显存已满')
    },
    slots: [
      { id: 'r-slot', alias: 'r-slot', backend: 'llamacpp-cuda', model: 'C:\\fake\\m.gguf', enabled: true },
    ],
    log: () => {},
  })
  const s = sup.slots.get('r-slot')
  s.ready = true
  s.routerKey = 'llamacpp-cuda'
  s.routerModel = 'r-slot'

  // 1) 刚起 router，modelStates 尚未建立 → 不得自拦截
  sup._routers.set('llamacpp-cuda', { ready: true })
  await sup.ensure('r-slot')
  assert.equal(guardCalls, 0)

  // 2) _markSlotLoaded 会补建 modelStates 并记为 loaded
  sup._markSlotLoaded(s)
  assert.equal(sup._routers.get('llamacpp-cuda').modelStates.get('r-slot'), 'loaded')

  // 3) 即使标成 unloaded，若 busy > 0 也不得自拦截
  sup._routers.get('llamacpp-cuda').modelStates.set('r-slot', 'unloaded')
  s.busy = 1
  await sup.ensure('r-slot')
  assert.equal(guardCalls, 0)

  // 4) 空闲且确认为 unloaded → 触发 beforeModelLoad，先拒 507，再放行应清空 lastError
  s.busy = 0
  await assert.rejects(() => sup.ensure('r-slot'), (e) => e && e.status === 507)
  assert.equal(s.lastError && s.lastError.status, 507)
  shouldBlock = false
  await sup.ensure('r-slot')
  assert.equal(s.lastError, null)

  await sup.dispose()
})

test('回归 Fix 3: isZeroGpu 引擎在无缓存显存时先异步 sampleGpuLoad，并在 2.7GB 内存+显存饱和下返回 507', async () => {
  let sampled = 0
  const mgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 1, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => null,
    sampleGpuLoad: async () => {
      sampled += 1
      return {
        available: true,
        at: Date.now(),
        gpus: [{ id: 'gpu-1', index: 1, name: 'Tesla T10', vramUsedMB: 15931, vramTotalMB: 16384 }],
      }
    },
    getTotalRamMB: () => 65536,
    getFreeRamMB: () => 2765,
    checkLaunchGuard: ({ engine, gpuId, device, isLoaded, gpus, ram, enforce }) => evaluateLaunchAdmission({
      target: { id: engine.id, label: engine.label, backend: engine.capability, device, gpuId, isLoaded },
      activeEngines: OCCUPANT_CASES[1].activeEngines,
      gpus,
      ram,
      enforce,
    }),
  })
  mgr.registerEngine('asr-cpu', {
    label: 'SenseVoice ASR',
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    ramMB: 1024,
    isLoaded: () => false,
  })
  await assert.rejects(() => mgr.acquire('asr-cpu', { reason: 'transcribe' }), (e) => e && e.status === 507)
  assert.equal(sampled, 1)
})

test('回归 Fix 4: enforceVramWatermark=false 关闭 forceDemoteForSaturation，且尊重 lazyLoad.minFreeVramMB', () => {
  const loadSnap = { gpus: [{ id: 'gpu-1', index: 1, name: 'Tesla T10', vramUsedMB: 14800, vramTotalMB: 16384 }] } // 剩余 1584 MB
  const mgrOff = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { enforceVramWatermark: false }, lazyLoad: { minFreeVramMB: 2048 } }),
    getHardware: () => ({ gpus: [{ index: 1, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => loadSnap,
    getTotalRamMB: () => 65536,
    getFreeRamMB: () => 24576,
  })
  mgrOff.registerEngine('tts-gpu', {
    label: 'ONNX TTS',
    device: 'gpu',
    gpuId: 'gpu-1',
    vramMB: 1024,
    ramMB: 1024,
    canDemoteToCpu: true,
    isLoaded: () => false,
  })
  assert.equal(mgrOff.planPlacement('tts-gpu').tier, 'hot')

  const mgrOn = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { enforceVramWatermark: true }, lazyLoad: { minFreeVramMB: 2048 } }),
    getHardware: () => ({ gpus: [{ index: 1, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => loadSnap,
    getTotalRamMB: () => 65536,
    getFreeRamMB: () => 24576,
  })
  mgrOn.registerEngine('tts-gpu', {
    label: 'ONNX TTS',
    device: 'gpu',
    gpuId: 'gpu-1',
    vramMB: 1024,
    ramMB: 1024,
    canDemoteToCpu: true,
    isLoaded: () => false,
  })
  assert.equal(mgrOn.planPlacement('tts-gpu').tier, 'warm')
})

test('回归 Fix 6: target.id 为空串时不会误过滤空 id 的活跃占用方', () => {
  const res = evaluateLaunchAdmission({
    target: { id: '', label: 'new-model', backend: 'llamacpp-cuda', device: 'gpu', gpuId: 'gpu-1', isLoaded: false },
    activeEngines: [{ id: '', label: 'occupied-model', backend: 'strata-cuda', gpuId: 'gpu-1', ready: true }],
    gpus: DUAL_GPUS_T10_SATURATED,
    ram: { totalRamMB: 65536, freeRamMB: 24576 },
  })
  assert.equal(res.allowed, false)
  assert.match(res.reason, /occupied-model/)
})
