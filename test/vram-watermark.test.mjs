import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLoadMonitor } from '../lib/load-monitor.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

test('load-monitor: sampleGpus 在空闲/FLM 模式下仍可按需采 GPU，且 latest() 保留最新显存快照', async () => {
  const mon = createLoadMonitor({
    execFile: (cmd, args, opts, cb) => {
      const joined = `${cmd} ${(args || []).join(' ')}`
      if (joined.includes('nvidia-smi --query-gpu=name')) {
        return cb(null, 'NVIDIA Tesla T10\n')
      }
      if (joined.includes('nvidia-smi --query-gpu=index')) {
        return cb(null, '0, NVIDIA Tesla T10, 12, 30, 6144, 16384, 52, 45\n')
      }
      return cb(null, '')
    },
  })

  // 1) 空闲期侧边栏 sample() 仍直接返回 idle（零开销）
  const idle = await mon.sample({ backend: 'flm', running: false, busy: 0 })
  assert.equal(idle.source, 'idle')

  // 2) 调度器按需 sampleGpus() 不受 idle / flm 影响
  const res = await mon.sampleGpus({
    gpus: [{ index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 16384 }],
    force: true,
  })
  assert.equal(res.available, true)
  assert.equal(res.gpus.length, 1)
  assert.equal(res.gpus[0].id, 'gpu-1')
  assert.equal(res.gpus[0].vramUsedMB, 6144)
  assert.equal(res.gpus[0].vramTotalMB, 16384)

  // 3) latest() 合并保留了 GPU 遥测
  const lat = mon.latest()
  assert.ok(lat && Array.isArray(lat.gpus) && lat.gpus.length === 1)
  assert.equal(lat.gpus[0].vramUsedMB, 6144)
})

test('resource-lease: FLM 纯 NPU 引擎不占 GPU 显存额度，与 GPU 引擎互不驱逐', async () => {
  let gpuLoaded = true
  let gpuEvicted = false
  const mgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'RX 9070 XT', vendor: 'amd', vramMB: 16384 }] }),
  })
  mgr.registerEngine('llm-gpu', {
    label: '主对话 FLM（纯 NPU）',
    device: 'npu',
    gpuId: 'npu',
    vramMB: 0,
    isLoaded: () => true,
  })
  mgr.registerEngine('image-gen', {
    label: '生图引擎',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 10240,
    exclusive: true,
    isLoaded: () => gpuLoaded,
    evict: async () => { gpuLoaded = false; gpuEvicted = true },
  })

  const npuLease = await mgr.acquire('llm-gpu', { reason: 'chat' })
  assert.equal(npuLease.device, 'npu')
  assert.equal(npuLease.gpuId, 'npu')
  assert.equal(gpuEvicted, false)
  npuLease.release()
})

test('resource-lease: 外部显存占用压低 effectiveBudgetMB 时主动驱逐空闲托管引擎且不重复扣减已加载引擎', async () => {
  let ttsLoaded = true
  let ttsEvicted = false
  // 16384MB 卡，autoBudget = 16384 - 2458 = 13926MB
  // tts(2457MB) 已加载；实测总显存 8457MB => 外部占用 = 8457 - 2457 = 6000MB
  // effectiveBudget = 13926 - 6000 = 7926MB
  // 新来 llm(7000MB)：2457 + 7000 = 9457 > 7926 => 必须驱逐 tts，然后 7000 <= 7926 放行
  let realUsed = 8457
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { evictSettleMs: 10, evictMaxSettleMs: 100 } }),
    getHardware: () => ({ gpus: [{ index: 0, name: 'RTX 4080', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: realUsed, vramTotalMB: 16384 }] }),
    sampleGpuLoad: async () => ({ available: true, at: Date.now(), gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: realUsed, vramTotalMB: 16384 }] }),
  })
  mgr.registerEngine('tts-gpu', {
    label: 'TTS',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 2457,
    isLoaded: () => ttsLoaded,
    evict: async () => {
      ttsLoaded = false
      ttsEvicted = true
      realUsed = 6000
    },
  })
  mgr.registerEngine('llm-gpu', {
    label: 'LLM',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 7000,
    isLoaded: () => false,
  })

  const snapBefore = mgr.snapshot()
  assert.equal(snapBefore.gpus[0].realVramUsedMB, 8457)
  assert.equal(snapBefore.gpus[0].externalVramMB, 6000)
  assert.equal(snapBefore.gpus[0].effectiveBudgetMB, 7926)
  assert.ok(['ok', 'tight', 'critical'].includes(snapBefore.budgets.ramWatermark))

  const lease = await mgr.acquire('llm-gpu', { reason: 'chat' })
  assert.equal(ttsEvicted, true)
  lease.release()
})

test('resource-lease: 外部程序占满显存且无托管引擎可驱逐时，冷启动快速拦截返回 507 防 OOM', async () => {
  const mgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'RTX 4080', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 14500, vramTotalMB: 16384 }] }),
    sampleGpuLoad: async () => ({ available: true, at: Date.now(), gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 14500, vramTotalMB: 16384 }] }),
  })
  mgr.registerEngine('llm-gpu', {
    label: 'LLM',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8192,
    isLoaded: () => false,
  })

  await assert.rejects(
    () => mgr.acquire('llm-gpu', { reason: 'cold-load' }),
    (err) => err && err.status === 507 && /显存水位不足/.test(err.message),
  )
  assert.equal(mgr.snapshot().stats.watermarkBlocks, 1)
})

test('resource-lease: 已驻留显存的引擎不会因自身占用被水位保护误拦截', async () => {
  const mgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'RTX 4080', vendor: 'nvidia', vramMB: 16384 }] }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 14500, vramTotalMB: 16384 }] }),
    sampleGpuLoad: async () => ({ available: true, at: Date.now(), gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 14500, vramTotalMB: 16384 }] }),
  })
  mgr.registerEngine('llm-gpu', {
    label: 'LLM',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8192,
    isLoaded: () => true,
  })

  const lease = await mgr.acquire('llm-gpu', { reason: 'already-loaded' })
  assert.equal(lease.engineId, 'llm-gpu')
  lease.release()
})

test('index.js: loadMonitor 接线修复、FLM 纯 NPU 零显存判定与 sampleGpuLoad 注入就位', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.doesNotMatch(src, /\bloadMon\b/, 'index.js 不应再存在未定义的 loadMon 拼写错误')
  assert.match(src, /loadMonitor\.latest\s*\(\)/)
  assert.match(src, /sampleGpuLoad\s*:/)
  assert.match(src, /activeMainBackend\(\)\s*===\s*'flm'\s*\?\s*'npu'\s*:\s*'gpu'/)
  assert.match(src, /canSpillToRam\s*:/)
  assert.match(src, /canDemoteToCpu\s*:/)
})

test('resource-lease 统一分层池: 大模型超出热层显存时自动 hybrid 溢出至温层内存池', async () => {
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 4096, ramBudgetMB: 8192 } }),
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 4608 }] }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 0, vramTotalMB: 4608 }] }),
    sampleGpuLoad: async () => ({ available: true, at: Date.now(), gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: 0, vramTotalMB: 4608 }] }),
  })
  mgr.registerEngine('llm-gpu', {
    label: '大模型 LLM',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 5120,
    ramMB: 512,
    canSpillToRam: true,
    isLoaded: () => false,
  })

  const plan = mgr.planPlacement('llm-gpu')
  assert.equal(plan.tier, 'hybrid')
  assert.ok(plan.hotAllocMB > 0 && plan.hotAllocMB <= 4096)
  assert.ok(plan.warmAllocMB > 512)
  assert.ok(plan.offloadRatio > 0 && plan.offloadRatio < 1)

  const lease = await mgr.acquire('llm-gpu', { reason: 'big-model' })
  assert.equal(lease.placement.tier, 'hybrid')
  assert.equal(mgr.snapshot().stats.spills, 1)
  const pool = mgr.snapshot().pool
  assert.equal(pool.hotBudgetMB, 4096)
  assert.equal(pool.warmBudgetMB, 8192)
  assert.equal(pool.totalPoolMB, 12288)
  lease.release()
})

test('resource-lease 统一分层池: 热层被独占任务占用时，支持降级的 TTS 自动落至温层内存池并行运行', async () => {
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 13880, ramBudgetMB: 8192 } }),
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
  })
  mgr.registerEngine('image-gen', {
    label: '生图独占',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 10240,
    ramMB: 512,
    exclusive: true,
    isLoaded: () => true,
  })
  mgr.registerEngine('tts-gpu', {
    label: 'ONNX TTS',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 1024,
    ramMB: 512,
    canDemoteToCpu: true,
    isLoaded: () => false,
  })

  const imgLease = await mgr.acquire('image-gen', { reason: 'draw' })
  assert.equal(imgLease.placement.tier, 'hot')

  // 不释放 image-gen，直接申请 tts-gpu：自动降级到温层 CPU/RAM 并行通过，不阻塞不驱逐
  const ttsLease = await mgr.acquire('tts-gpu', { reason: 'speak' })
  assert.equal(ttsLease.placement.tier, 'warm')
  assert.equal(ttsLease.gpuId, 'cpu')
  assert.equal(ttsLease.device, 'cpu')
  assert.equal(mgr.snapshot().stats.demotions, 1)

  ttsLease.release()
  imgLease.release()
})

test('resource-lease: 未走租约但 isBusy=true 的在途推理绝不被误驱逐，且触发可降级服务走温层', async () => {
  let llmEvicted = false
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 8192, ramBudgetMB: 8192 } }),
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
  })
  mgr.registerEngine('llm-gpu', {
    label: '在途主对话',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8000,
    isLoaded: () => true,
    isBusy: () => true,
    evict: async () => { llmEvicted = true },
  })
  mgr.registerEngine('tts-gpu', {
    label: 'ONNX TTS',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 1024,
    ramMB: 512,
    canDemoteToCpu: true,
    isLoaded: () => false,
  })

  // 手动释放显存也不能误杀正在推理的 llm-gpu
  const ev = await mgr.evictAll()
  assert.equal(llmEvicted, false)
  assert.deepEqual(ev.evicted, [])

  // 此时申请 tts-gpu（8000+1024 > 8192），不驱逐在途 llm-gpu，而是自动降级到温层
  const ttsLease = await mgr.acquire('tts-gpu', { reason: 'voice' })
  assert.equal(llmEvicted, false)
  assert.equal(ttsLease.placement.tier, 'warm')
  ttsLease.release()
})
