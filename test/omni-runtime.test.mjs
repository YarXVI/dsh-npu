import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createOmniRuntime, classifyFailure } from '../lib/omni-runtime.mjs'
import { planDenseOffload } from '../lib/moe-plan.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

test('classifyFailure: 准确归类 OOM / 缺 DLL / 端口冲突 / 驱逐 / 超时', () => {
  assert.equal(classifyFailure(new Error('CUDA error: out of memory')).kind, 'oom')
  assert.equal(classifyFailure(Object.assign(new Error('水位不足'), { status: 507 })).kind, 'oom')
  assert.equal(classifyFailure('exit code -1073741515 cublas64_12.dll not found').kind, 'missing-dll')
  assert.equal(classifyFailure(new Error('listen EADDRINUSE 127.0.0.1:18080')).kind, 'port-conflict')
  assert.equal(classifyFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })).kind, 'evicted')
  assert.equal(classifyFailure(new Error('等待资源租约超时')).kind, 'timeout')
  assert.equal(classifyFailure(new Error('segmentation fault')).kind, 'crash')
})

test('omni-runtime: 缺 DLL 一次即熔断，OOM 连续两次熔断，AbortError 不计入故障', async () => {
  const leaseMgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
  })
  const rt = createOmniRuntime({ leaseMgr, oomCooldownMs: 5000, dllCooldownMs: 5000 })
  rt.registerDriver('tts-gpu', {
    label: 'TTS',
    modalities: ['tts'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    ramMB: 512,
  })
  rt.registerDriver('llm-gpu', {
    label: 'LLM',
    modalities: ['chat'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    ramMB: 512,
  })

  // AbortError 不触发故障统计
  await assert.rejects(() => rt.runWithLease('llm-gpu', async () => {
    const e = new Error('cancelled'); e.name = 'AbortError'; throw e
  }))
  assert.equal(rt.getBreakerState('llm-gpu').consecutiveFailures, 0)

  // 缺 DLL 一次直接熔断
  await assert.rejects(() => rt.runWithLease('tts-gpu', async () => {
    throw new Error('ERR_DLOPEN_FAILED: vcruntime140.dll missing')
  }))
  assert.equal(rt.getBreakerState('tts-gpu').state, 'open')
  await assert.rejects(
    () => rt.runWithLease('tts-gpu', async () => 'ok'),
    (e) => e && e.status === 503 && e.name === 'DriverCircuitOpenError',
  )

  // OOM 连续 2 次熔断，resetBreaker 后恢复
  await assert.rejects(() => rt.runWithLease('llm-gpu', async () => { throw new Error('CUDA out of memory') }))
  assert.equal(rt.getBreakerState('llm-gpu').state, 'closed')
  await assert.rejects(() => rt.runWithLease('llm-gpu', async () => { throw new Error('CUDA out of memory') }))
  assert.equal(rt.getBreakerState('llm-gpu').state, 'open')
  rt.resetBreaker('llm-gpu')
  assert.equal(rt.getBreakerState('llm-gpu').state, 'closed')
  const ok = await rt.runWithLease('llm-gpu', async () => 'recovered')
  assert.equal(ok, 'recovered')
})

test('omni-runtime: invokeByCapability 按模态路由并自动避开熔断驱动', async () => {
  const leaseMgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
  })
  const rt = createOmniRuntime({ leaseMgr })
  rt.registerDriver('vision-primary', {
    label: '主视觉',
    modalities: ['vision'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    ramMB: 512,
    invoke: async () => { throw new Error('ERR_DLOPEN_FAILED: missing dll') },
  })
  rt.registerDriver('vision-backup', {
    label: '备视觉',
    modalities: ['vision'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    ramMB: 512,
    invoke: async (req, { placement }) => ({ from: 'backup', tier: placement.tier, prompt: req.prompt }),
  })

  // 第一次打到主视觉并触发缺 DLL 熔断
  await assert.rejects(() => rt.invokeByCapability('vision', { prompt: 'hi' }))
  assert.equal(rt.getBreakerState('vision-primary').state, 'open')

  // 第二次按模态调用自动路由到健康的备视觉驱动
  const res = await rt.invokeByCapability('vision', { prompt: 'describe' })
  assert.equal(res.from, 'backup')
  assert.equal(res.tier, 'warm')
  assert.equal(res.prompt, 'describe')
})

test('omni-runtime: shutdownAll 并行收口全部驱动且对卡死驱动硬超时隔离', async () => {
  const leaseMgr = createResourceLeaseManager()
  const rt = createOmniRuntime({ leaseMgr })
  let stoppedA = false
  rt.registerDriver('drv-fast', {
    modalities: ['chat'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    stop: async () => { stoppedA = true },
  })
  rt.registerDriver('drv-hang', {
    modalities: ['tts'],
    device: 'cpu',
    gpuId: 'cpu',
    vramMB: 0,
    stop: () => new Promise(() => {}), // 故意不 resolve
  })

  const res = await rt.shutdownAll({ timeoutMs: 60 })
  assert.equal(stoppedA, true)
  assert.deepEqual(res.stopped, ['drv-fast'])
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].id, 'drv-hang')
  assert.equal(res.ok, false)
})

test('omni-runtime: snapshot() 融合 pool / capabilities / drivers 且 index.js 接线完整', () => {
  const leaseMgr = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }),
  })
  const rt = createOmniRuntime({ leaseMgr })
  rt.registerDriver('llm-gpu', { label: 'LLM', backendName: 'llamacpp-cuda', modalities: ['chat', 'vision'], device: 'gpu', gpuId: 'gpu-0', vramMB: 8192, canSpillToRam: true })
  rt.registerDriver('tts-gpu', { label: 'TTS', backendName: 'onnx-tts', modalities: ['tts'], device: 'gpu', gpuId: 'gpu-0', vramMB: 2457, canDemoteToCpu: true })

  const snap = rt.snapshot()
  assert.ok(snap.pool && snap.pool.totalPoolMB > 0)
  assert.ok(snap.capabilities.chat && snap.capabilities.vision && snap.capabilities.tts)
  assert.equal(snap.drivers.length, 2)
  assert.equal(snap.drivers[0].breaker.state, 'closed')

  const idxSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.match(idxSrc, /createOmniRuntime/)
  assert.match(idxSrc, /omniRuntime\.registerDriver\('llm-gpu'/)
  assert.match(idxSrc, /omniRuntime\.registerDriver\('video-gen'/)
  assert.match(idxSrc, /omniRuntime\.snapshot\(\)/)
  assert.match(idxSrc, /omniRuntime\.shutdownAll/)
  assert.match(idxSrc, /getPoolBudget\s*:/)
})

test('planDenseOffload: 16G T10 放不下 20G 稠密模型时自动算 -ngl 并核算温层内存池溢出', () => {
  // 20480MB 稠密 64 层模型，热层有效预算 13880MB（marginIncluded: true），温层 32768MB
  const res = planDenseOffload({
    modelMB: 20480,
    blockCount: 64,
    freeMB: 13880,
    totalMB: 16384,
    contextWindow: 8192,
    warmBudgetMB: 32768,
    marginIncluded: true,
  })
  assert.equal(res.fit, false)
  assert.equal(res.fitsPool, true)
  assert.ok(res.gpuLayers > 0 && res.gpuLayers < 64)
  assert.ok(res.spillMB > 0 && res.spillMB < 20480)

  // 8192MB 模型在 13880MB 热层预算内全层驻留 GPU
  const ok = planDenseOffload({
    modelMB: 8192,
    blockCount: 32,
    freeMB: 13880,
    totalMB: 16384,
    contextWindow: 8192,
    marginIncluded: true,
  })
  assert.equal(ok.fit, true)
  assert.equal(ok.gpuLayers, null)
  assert.equal(ok.spillMB, 0)
})

test('阶段 C 接线校验: supervisor.mjs 接入 planDenseOffload/getPoolBudget，tts-service.mjs 支持 warm 降级', () => {
  const supSrc = fs.readFileSync(path.join(ROOT, 'lib', 'supervisor.mjs'), 'utf8')
  assert.match(supSrc, /planDenseOffload/)
  assert.match(supSrc, /getPoolBudget/)
  const ttsSrc = fs.readFileSync(path.join(ROOT, 'lib', 'tts-service.mjs'), 'utf8')
  assert.match(ttsSrc, /placement\.tier\s*===\s*'warm'/)
})
