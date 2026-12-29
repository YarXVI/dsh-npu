import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  availableComputeBases,
  evaluateGpuCompatibility,
  selectOptimalBackend,
} from '../lib/omni-autopilot.mjs'
import { normalizeConfig, publicConfig } from '../lib/config.mjs'
import { createInferenceManager } from '../lib/inference.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const T10 = { index: 0, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 15359 }
const RX9070 = { index: 1, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304 }

test('availableComputeBases dynamically matches single-vendor and hybrid multi-GPU hosts', () => {
  assert.deepEqual(availableComputeBases({ gpus: [RX9070] }), ['vulkan', 'rocm'])
  assert.deepEqual(availableComputeBases({ gpus: [T10] }), ['cuda', 'vulkan'])
  assert.deepEqual(availableComputeBases({ gpus: [T10, RX9070] }), ['vulkan', 'cuda', 'rocm'])
  assert.deepEqual(availableComputeBases({ gpus: [] }), ['vulkan'])
})

test('evaluateGpuCompatibility enforces strict exclusive API warnings across dual-GPU configs', () => {
  // 双卡选 Vulkan：T10 是数据中心驱动无 Vulkan 枚举 → 黄标警告
  const invNoT10Vk = {
    'llamacpp-vulkan': { devices: ['Vulkan0: AMD Radeon RX 9070 XT (16304 MiB)'] },
    'llamacpp-cuda': { devices: ['CUDA0: NVIDIA Tesla T10 (15359 MiB)'] },
  }
  const cVkAmd = evaluateGpuCompatibility(RX9070, 'vulkan', invNoT10Vk)
  const cVkT10 = evaluateGpuCompatibility(T10, 'vulkan', invNoT10Vk)
  assert.equal(cVkAmd.compatible, true)
  assert.equal(cVkT10.compatible, false)
  assert.equal(cVkT10.badge, '无 Vulkan 枚举')

  // T10 换云游戏驱动后双卡都有 Vulkan 枚举 → 全绿
  const invBothVk = {
    'llamacpp-vulkan': { devices: ['Vulkan0: AMD Radeon RX 9070 XT (16304 MiB)', 'Vulkan1: NVIDIA Tesla T10 (15359 MiB)'] },
  }
  assert.equal(evaluateGpuCompatibility(RX9070, 'vulkan', invBothVk).compatible, true)
  assert.equal(evaluateGpuCompatibility(T10, 'vulkan', invBothVk).compatible, true)

  // 选 CUDA：9070 XT 必须警告无法调用 CUDA
  const cCudaAmd = evaluateGpuCompatibility(RX9070, 'cuda', invNoT10Vk)
  const cCudaT10 = evaluateGpuCompatibility(T10, 'cuda', invNoT10Vk)
  assert.equal(cCudaT10.compatible, true)
  assert.equal(cCudaAmd.compatible, false)
  assert.equal(cCudaAmd.badge, '无法调用 CUDA')

  // 选 ROCm：T10 必须警告无法调用 ROCm
  const cRocmAmd = evaluateGpuCompatibility(RX9070, 'rocm', invNoT10Vk)
  const cRocmT10 = evaluateGpuCompatibility(T10, 'rocm', invNoT10Vk)
  assert.equal(cRocmAmd.compatible, true)
  assert.equal(cRocmT10.compatible, false)
  assert.equal(cRocmT10.badge, '无法调用 ROCm')
})

test('selectOptimalBackend strictly locks downloads/backends to user computeBase', () => {
  const dualHw = { gpus: [T10, RX9070] }

  const pVk = selectOptimalBackend({
    modality: 'llm',
    modelBackend: 'gguf',
    hardware: dualHw,
    installed: { llamaBackends: ['llamacpp-cuda', 'llamacpp-rocm'] },
    computeBase: 'vulkan',
  })
  assert.equal(pVk.backend, 'llamacpp-vulkan')
  assert.equal(pVk.needsInstall, true)

  const pSdVk = selectOptimalBackend({
    modality: 'image',
    hardware: dualHw,
    installed: { sdAvailable: false },
    computeBase: 'vulkan',
  })
  assert.equal(pSdVk.variant, 'sd-cpp-vulkan')

  const pCuda = selectOptimalBackend({
    modality: 'llm',
    modelBackend: 'gguf',
    hardware: dualHw,
    installed: { llamaBackends: ['llamacpp-vulkan'] },
    computeBase: 'cuda',
  })
  assert.equal(pCuda.backend, 'llamacpp-cuda')
  assert.equal(pCuda.needsInstall, true)

  const pRocm = selectOptimalBackend({
    modality: 'llm',
    modelBackend: 'gguf',
    hardware: dualHw,
    installed: { llamaBackends: [] },
    computeBase: 'rocm',
  })
  assert.equal(pRocm.backend, 'llamacpp-rocm')
  assert.equal(pRocm.needsInstall, true)
})

test('config normalizes and exposes computeBase, preferredGpu, and advancedHardwareMode', () => {
  const { config } = normalizeConfig({
    computeBase: 'VULKAN',
    preferredGpu: '1',
    advancedHardwareMode: true,
  })
  assert.equal(config.computeBase, 'vulkan')
  assert.equal(config.preferredGpu, '1')
  assert.equal(config.advancedHardwareMode, true)

  const pub = publicConfig(config)
  assert.equal(pub.computeBase, 'vulkan')
  assert.equal(pub.preferredGpu, '1')
  assert.equal(pub.advancedHardwareMode, true)

  const { config: bad } = normalizeConfig({ computeBase: 'metal', preferredGpu: 'abc' })
  assert.equal(bad.computeBase, '')
  assert.equal(bad.preferredGpu, '')
  assert.equal(bad.advancedHardwareMode, false)
})

test('UI contracts: base wizard, editable compute base card, advanced toggle, and dynamic framework params', () => {
  const views = read('ui-src/views.js')
  const modals = read('ui-src/modals.js')
  const client = read('client.js')

  for (const needle of ['dnp-compute-base-card', 'dnp-compute-base-select', 'dnp-preferred-gpu-select', 'dnp-advanced-hw-toggle']) {
    assert.ok(views.includes(needle), `views.js missing ${needle}`)
    assert.ok(client.includes(needle), `client.js missing ${needle}`)
  }
  for (const needle of ['dnp-base-wizard-modal', 'dnp-add-framework-params', 'PARAM_GROUPS', 'STRATA_PARAM_GROUPS', 'FastFlowLM', 'AMD OGA', 'stable-diffusion.cpp', 'postQuiet']) {
    assert.ok(modals.includes(needle), `modals.js missing ${needle}`)
    assert.ok(client.includes(needle), `client.js missing ${needle}`)
  }
  assert.doesNotMatch(modals, /backendPref:\s*'llamacpp-'\s*\+\s*nextBase/, 'BaseWizardModal must not send backendPref inside POST config')

  // panel-api whitelist must accept all 3 new keys
  const panelSrc = read('lib/panel-api.mjs')
  for (const key of ['computeBase', 'preferredGpu', 'advancedHardwareMode']) {
    assert.ok(panelSrc.includes(`'${key}'`), `panel-api.mjs KNOWN_CONFIG_KEYS missing ${key}`)
  }
})

test('inference.configure accepts computeBase, preferredGpu, and advancedHardwareMode end-to-end', async () => {
  let state = normalizeConfig({}).config
  const store = {
    get: () => state,
    save: (patch) => {
      const next = normalizeConfig({ ...state, ...patch })
      state = next.config
      return { warnings: next.warnings, changed: Object.keys(patch) }
    },
    rev: () => 'rev-1',
    revision: () => 'rev-1',
  }
  const sup = {
    status: () => ({ slots: [], running: false, ready: false }),
    withExclusive: async (fn) => fn(),
    killAll: () => {},
  }
  const mgr = createInferenceManager({ store, supervisor: sup, apply: () => {}, log: () => {} })
  const res = await mgr.configure(
    { computeBase: 'vulkan', preferredGpu: '1', advancedHardwareMode: true },
    'rev-1',
  )
  assert.ok(res)
  assert.equal(state.computeBase, 'vulkan')
  assert.equal(state.preferredGpu, '1')
  assert.equal(state.advancedHardwareMode, true)
})
