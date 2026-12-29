import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { scanMods } from '../lib/mods.mjs'
import { availableComputeBases, evaluateGpuCompatibility, buildPlanForBackend, computeSmartDefaults, createOmniAutopilot } from '../lib/omni-autopilot.mjs'
import { isForbiddenRemoteAddress, assertSafeRemoteUrlResolved } from '../lib/mirrors.mjs'
import { parseTree, searchUrl } from '../lib/model-hub.mjs'
import { safeModelDestByFormat, BackendService } from '../lib/backend-service.mjs'
import { createOmniRuntime } from '../lib/omni-runtime.mjs'
import { planMoeOffload } from '../lib/moe-plan.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'

function makeTmpDir(prefix = 'dsh-npu-pass2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('scanMods groups multi-shard GGUF models (picks 00001, sums total sizeMB, no duplicates)', () => {
  const root = makeTmpDir()
  try {
    const folderDir = path.join(root, 'Mods', 'GGUF', 'BigModel')
    fs.mkdirSync(folderDir, { recursive: true })
    // Deliberately make shard 00002 larger than 00001 to verify 00001 is still picked
    fs.writeFileSync(path.join(folderDir, 'BigModel-Q4_K_M-00001-of-00003.gguf'), Buffer.alloc(2 * 1024 * 1024))
    fs.writeFileSync(path.join(folderDir, 'BigModel-Q4_K_M-00002-of-00003.gguf'), Buffer.alloc(5 * 1024 * 1024))
    fs.writeFileSync(path.join(folderDir, 'BigModel-Q4_K_M-00003-of-00003.gguf'), Buffer.alloc(3 * 1024 * 1024))

    // Also test loose multi-shard files in Mods/GGUF/
    const ggufRoot = path.join(root, 'Mods', 'GGUF')
    fs.writeFileSync(path.join(ggufRoot, 'Loose-Q8_0-00001-of-00002.gguf'), Buffer.alloc(1 * 1024 * 1024))
    fs.writeFileSync(path.join(ggufRoot, 'Loose-Q8_0-00002-of-00002.gguf'), Buffer.alloc(4 * 1024 * 1024))

    const list = scanMods(path.join(root, 'Mods'))
    assert.equal(list.length, 2, 'should emit exactly 1 entry per sharded model')

    const folderEntry = list.find((m) => m.folder === 'BigModel')
    assert.ok(folderEntry, 'folder model should exist')
    assert.equal(folderEntry.file, 'BigModel-Q4_K_M-00001-of-00003.gguf')
    assert.equal(folderEntry.sizeMB, 10)
    assert.equal(folderEntry.alternateMains.length, 0)

    const looseEntry = list.find((m) => !m.folder && m.file.startsWith('Loose-Q8_0'))
    assert.ok(looseEntry, 'loose model should exist')
    assert.equal(looseEntry.file, 'Loose-Q8_0-00001-of-00002.gguf')
    assert.equal(looseEntry.sizeMB, 5)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('omni-autopilot recomputes plan metadata on req.backend override and honors req.contextWindow', async () => {
  const rebuilt = buildPlanForBackend('llamacpp-vulkan', 'llm', { llamaBackends: ['llamacpp-cuda'] })
  assert.equal(rebuilt.backend, 'llamacpp-vulkan')
  assert.equal(rebuilt.installer, 'llamacpp')
  assert.equal(rebuilt.needsInstall, true)

  const installedRebuilt = buildPlanForBackend('llamacpp-cuda', 'llm', { llamaBackends: ['llamacpp-cuda'] })
  assert.equal(installedRebuilt.needsInstall, false)

  let installedBackend = ''
  const autopilot = createOmniAutopilot({
    getHardware: async () => ({ gpus: [{ name: 'NVIDIA RTX 4090', vendor: 'nvidia', vramMB: 24576 }] }),
    getInstalled: async () => ({ llamaBackends: ['llamacpp-cuda'] }),
    getComputeBase: () => '',
    getMemoryBudget: async () => ({ totalVramMB: 24576, freeVramMB: 12000, freeRamMB: 32768 }),
    readModelMeta: async () => ({
      absPath: 'D:\\models\\test.gguf',
      sizeMB: 8000,
      ggufMeta: { blockCount: 32, expertCount: 0, architecture: 'qwen3' },
      breakdown: null,
    }),
    installFramework: async (plan) => {
      installedBackend = plan.backend
      return { ok: true }
    },
    applyModelConfig: async ({ params }) => ({ ok: true, params }),
    startModel: async () => ({ ok: true }),
  })

  const dSmall = computeSmartDefaults({
    modality: 'llm',
    modelName: 'test',
    modelSizeMB: 8000,
    ggufMeta: { blockCount: 32, expertCount: 0 },
    freeVramMB: 10000,
    totalVramMB: 12000,
    contextWindow: 4096,
  })
  const dLarge = computeSmartDefaults({
    modality: 'llm',
    modelName: 'test',
    modelSizeMB: 8000,
    ggufMeta: { blockCount: 32, expertCount: 0 },
    freeVramMB: 10000,
    totalVramMB: 12000,
    contextWindow: 65536,
  })
  assert.equal(dSmall.contextWindow, 4096)
  assert.equal(dLarge.contextWindow, 65536)
  const smallNgl = dSmall.preset['n-gpu-layers'] != null ? Number(dSmall.preset['n-gpu-layers']) : Infinity
  const largeNgl = dLarge.preset['n-gpu-layers'] != null ? Number(dLarge.preset['n-gpu-layers']) : Infinity
  assert.ok(
    largeNgl <= smallNgl && Number.isFinite(largeNgl),
    'larger requested contextWindow must reserve more VRAM and offload layers',
  )

  await autopilot.prepareAndStart({ model: 'test.gguf', backend: 'llamacpp-vulkan', contextWindow: 8192 })
  assert.equal(installedBackend, 'llamacpp-vulkan', 'override to uninstalled backend must trigger install for that backend')
})

test('omni-runtime getBreakerState / resetBreaker do not mutate healthMap for unknown IDs', () => {
  const rt = createOmniRuntime({
    leaseMgr: {
      registerEngine: () => {},
      unregisterEngine: () => {},
      acquire: async () => ({ ok: true, leaseId: '1', release: () => {} }),
      release: () => {},
      snapshot: () => ({ gpus: [], budgets: {} }),
    },
  })
  const before = rt.getBreakerState('nonexistent-driver')
  assert.equal(before.state, 'closed')
  assert.equal(before.consecutiveFailures, 0)
  rt.resetBreaker('another-nonexistent')
  const snap = rt.snapshot()
  assert.equal(snap.drivers.some((d) => d.id === 'nonexistent-driver' || d.id === 'another-nonexistent'), false)
})

test('planMoeOffload ignores null or empty denseMB', () => {
  const rNull = planMoeOffload({
    modelMB: 10000,
    blockCount: 40,
    expertCount: 8,
    freeMB: 6000,
    totalMB: 8000,
    expertMB: 8000,
    denseMB: null,
  })
  const rEmpty = planMoeOffload({
    modelMB: 10000,
    blockCount: 40,
    expertCount: 8,
    freeMB: 6000,
    totalMB: 8000,
    expertMB: 8000,
    denseMB: '',
  })
  // When denseMB is null/'', hasRealBreakdown must be false so it falls back to 85% heuristic (denseMB = 1500)
  assert.equal(rNull.fit, false)
  assert.equal(rEmpty.fit, false)
  assert.equal(rNull.nCpuMoe, rEmpty.nCpuMoe)
})

test('agent-tools-service rejects unsupported embed task before warming a cold slot', async () => {
  let warmed = false
  const tools = createAgentToolDefs({
    getConfig: () => ({
      slots: [{ id: 'chat-1', role: 'chat', model: 'qwen', enabled: true, contextWindow: 8192, tasks: ['chat', 'embed'] }],
    }),
    getStatus: () => ({ runtimeEnabled: true, slots: [{ id: 'chat-1', ready: false, starting: false }] }),
    getFrontUrl: () => 'http://127.0.0.1:1',
    warmSlot: async () => {
      warmed = true
      return { kicked: true }
    },
  })
  const runTool = tools.find((t) => t.name === 'npu_run')
  assert.ok(runTool)
  const out = await runTool.execute({ task: 'embed', prompt: 'hello' })
  assert.equal(warmed, false, 'cold slot must NOT be warmed for unsupported embed task')
  assert.match(String(out), /不适用|embeddings/)
})

test('ui-src/utils.js exposes extractPhysGpus, mergeSlots, choicesFor(sd-cpp), and handles preferredGpu 0', () => {
  const utilsSrc = fs.readFileSync(path.join(process.cwd(), 'ui-src', 'utils.js'), 'utf8')
  assert.match(utilsSrc, /function extractPhysGpus\(health, backends\)/)
  assert.match(utilsSrc, /function mergeSlots\(runtimeSlots, configSlots\)/)
  assert.match(utilsSrc, /if \(id === 'sd-cpp'\)/)
  assert.match(utilsSrc, /c\.preferredGpu != null/)
  assert.match(utilsSrc, /function isGpuNvidia\(g\)[\s\S]*gpuVendorTag\(/)
  assert.match(utilsSrc, /\.toLowerCase\(\)\s*===\s*'nvidia'/)
  assert.match(utilsSrc, /\.toLowerCase\(\)\s*===\s*'amd'/)
  assert.match(utilsSrc, /gpuDriverModelOf\(gpu, backends, physGpus\)\s*===\s*'TCC'/)
})

test('dual-GPU RX 9070 XT + Tesla T10 (TCC) exposes vulkan/cuda/rocm and flags T10 missing Vulkan', () => {
  const amd = { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', index: 0 }
  const t10 = { name: 'NVIDIA Tesla T10', vendor: 'nvidia', index: 1, driverModel: 'TCC' }
  assert.deepEqual(availableComputeBases([amd, t10]), ['vulkan', 'cuda', 'rocm'])

  const vkAmd = evaluateGpuCompatibility(amd, 'vulkan', { vulkanDevices: ['AMD Radeon RX 9070 XT'] })
  const vkT10 = evaluateGpuCompatibility(t10, 'vulkan', { vulkanDevices: ['AMD Radeon RX 9070 XT'] })
  assert.equal(vkAmd.compatible, true)
  assert.equal(vkT10.compatible, false)
  assert.equal(vkT10.badge, '无 Vulkan 枚举')

  const cudaAmd = evaluateGpuCompatibility(amd, 'cuda', {})
  assert.equal(cudaAmd.compatible, false)
  assert.equal(cudaAmd.badge, '无法调用 CUDA')

  const rocmT10 = evaluateGpuCompatibility(t10, 'rocm', {})
  assert.equal(rocmT10.compatible, false)
  assert.equal(rocmT10.badge, '无法调用 ROCm')
})

test('TUN Fake-IP 198.18.0.0/15 is allowed while real private/loopback/metadata IPs stay blocked', async () => {
  assert.equal(isForbiddenRemoteAddress('198.18.0.59'), false)
  assert.equal(isForbiddenRemoteAddress('198.19.255.254'), false)
  assert.equal(isForbiddenRemoteAddress('127.0.0.1'), true)
  assert.equal(isForbiddenRemoteAddress('10.0.0.1'), true)
  assert.equal(isForbiddenRemoteAddress('192.168.1.1'), true)
  assert.equal(isForbiddenRemoteAddress('169.254.169.254'), true)
  const u = await assertSafeRemoteUrlResolved('https://hk.gh-proxy.com/test.ps1', {
    lookup: async () => [{ address: '198.18.0.59', family: 4 }],
  })
  assert.equal(u.hostname, 'hk.gh-proxy.com')
  await assert.rejects(() => assertSafeRemoteUrlResolved('https://evil.example/test.ps1', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  }))
})

test('structural invariants: deleteModel cleans slots, Update Center hides uninstalled, async install progress wired', () => {
  const indexSrc = fs.readFileSync(path.join(process.cwd(), 'index.js'), 'utf8')
  const viewsSrc = fs.readFileSync(path.join(process.cwd(), 'ui-src', 'views.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'ui-src', 'app.js'), 'utf8')

  assert.ok(indexSrc.includes('matchesDeleted(s.model)'))
  assert.ok(indexSrc.includes('function startStrataInstallTask('))
  assert.ok(indexSrc.includes('if (body && body.async === true)'))
  assert.ok(viewsSrc.includes('visibleUpdateRows = updateRows.concat(hubUpdateRows).filter('))
  assert.ok(viewsSrc.includes('统一工作台 · 调用时自动拉起对应框架'))
  assert.equal(viewsSrc.includes('hc-engine-strip'), false)
  assert.ok(appSrc.includes('async: true'))
})

test('Strata model hub parsing, destination routing, and default download concurrency', () => {
  const tree = parseTree([
    { type: 'file', path: 'Qwen4-35B-A3B.strata', size: 1024 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q4.gguf', size: 2048 },
    { type: 'file', path: 'README.md', size: 100 },
  ])
  assert.equal(tree.length, 2, 'parseTree must include both .strata and .gguf by default')
  assert.ok(tree.some((f) => f.path.endsWith('.strata')))
  assert.ok(tree.some((f) => f.path.endsWith('.gguf')))

  const destStrata = safeModelDestByFormat('D:/Mods', 'Qwen4-35B-A3B.strata', { subdir: 'Qwen4-35B-A3B-Strata', forceFormat: 'Strata' })
  const destPle = safeModelDestByFormat('D:/Mods', 'Qwen4-35B-A3B-PLE-Q4.gguf', { subdir: 'Qwen4-35B-A3B-Strata', forceFormat: 'Strata' })
  assert.match(destStrata.replace(/\\/g, '/'), /\/Strata\/models\/Qwen4-35B-A3B-Strata\/Qwen4-35B-A3B\.strata$/)
  assert.match(destPle.replace(/\\/g, '/'), /\/Strata\/models\/Qwen4-35B-A3B-Strata\/Qwen4-35B-A3B-PLE-Q4\.gguf$/)

  const svc = new BackendService({ dataRoot: os.tmpdir() })
  assert.ok(svc._defaultThreads() >= 1 && svc._defaultThreads() <= 6, 'auto download threads must cap at 6')

  const uAll = new URL(searchUrl('Qwen4'))
  assert.equal(uAll.searchParams.get('filter'), null, 'default search must not hard-filter gguf')
  const uGguf = new URL(searchUrl('Qwen4', { filter: 'gguf' }))
  assert.equal(uGguf.searchParams.get('filter'), 'gguf')
  const uStrata = new URL(searchUrl('Qwen4', { filter: 'strata' }))
  assert.match(uStrata.searchParams.get('search'), /strata/i)

  const q4Tree = parseTree([
    { type: 'file', path: 'Qwen4-35B-A3B-MTP-ptq-e45bb9529f2e.strata', size: 357 },
    { type: 'file', path: 'Qwen4-35B-A3B-MTP.strata', size: 357 },
    { type: 'file', path: 'Qwen4-35B-A3B-Vision.strata', size: 851 },
    { type: 'file', path: 'Qwen4-35B-A3B-Compact.strata', size: 10700 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q4.gguf', size: 10730 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q8_0.gguf', size: 20270 },
    { type: 'file', path: 'Qwen4-35B-A3B-Balanced.strata', size: 21080 },
    { type: 'file', path: 'Qwen4-35B-A3B-Ultra.strata', size: 26150 },
  ])
  assert.equal(q4Tree[0].role, 'main')
  const compact = q4Tree.find((f) => f.path.includes('Compact'))
  const balanced = q4Tree.find((f) => f.path.includes('Balanced'))
  const pleQ4 = q4Tree.find((f) => f.path.includes('PLE-Q4'))
  const vision = q4Tree.find((f) => f.path.includes('Vision'))
  const mtpPtq = q4Tree.find((f) => f.path.includes('MTP-ptq'))
  assert.equal(pleQ4.role, 'ple')
  assert.equal(vision.role, 'vision')
  assert.equal(mtpPtq.role, 'mtp')
  assert.match(mtpPtq.roleLabel, /PTQ/)
  assert.equal(compact.recommendedPle, 'Qwen4-35B-A3B-PLE-Q4.gguf')
  assert.equal(balanced.recommendedPle, 'Qwen4-35B-A3B-PLE-Q8_0.gguf')
})
