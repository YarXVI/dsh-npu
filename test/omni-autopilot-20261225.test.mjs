import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  detectModelModality,
  selectOptimalBackend,
  computeSmartDefaults,
  createOmniAutopilot,
} from '../lib/omni-autopilot.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { ROUTES } from '../lib/panel-api.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('detectModelModality classifies llm, vision, tts, image, and video models', () => {
  assert.equal(detectModelModality({ backend: 'onnx-tts', model: 'cosyvoice3' }), 'tts')
  assert.equal(detectModelModality({ model: 'D:\\Mods\\TTS\\IndexTTS\\model.onnx' }), 'tts')
  assert.equal(detectModelModality({ backend: 'sd-image', model: 'flux.gguf' }), 'image')
  assert.equal(detectModelModality({ model: 'D:\\Mods\\Image\\sdxl-turbo.safetensors' }), 'image')
  assert.equal(detectModelModality({ backend: 'sd-video', model: 'wan2.1.gguf' }), 'video')
  assert.equal(detectModelModality({ model: 'D:\\Mods\\Video\\wan.gguf' }), 'video')
  assert.equal(detectModelModality({ name: 'Qwen2.5-VL-7B-Instruct-Q4_K_M' }), 'vision')
  assert.equal(detectModelModality({ name: 'Qwen3-8B-Q4_K_M', mmproj: 'mmproj.gguf' }), 'vision')
  assert.equal(detectModelModality({ name: 'Qwen3-8B-Q4_K_M', backend: 'llamacpp' }), 'llm')
})

test('selectOptimalBackend picks best framework per hardware and reports needsInstall', () => {
  const nvHw = { gpus: [{ name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }
  const amdHw = { gpus: [{ name: 'AMD Radeon 890M', vendor: 'amd', vramMB: 8192 }] }

  const p1 = selectOptimalBackend({ modality: 'llm', modelBackend: 'gguf', hardware: nvHw, installed: { llamaBackends: [] } })
  assert.equal(p1.backend, 'llamacpp-cuda')
  assert.equal(p1.needsInstall, true)
  assert.equal(p1.installer, 'llamacpp')

  const p2 = selectOptimalBackend({ modality: 'llm', modelBackend: 'gguf', hardware: amdHw, installed: { llamaBackends: ['llamacpp-vulkan'] } })
  assert.equal(p2.backend, 'llamacpp-vulkan')
  assert.equal(p2.needsInstall, false)

  const p3 = selectOptimalBackend({ modality: 'llm', modelBackend: 'strata', hardware: nvHw, installed: { strataInstalled: false } })
  assert.equal(p3.backend, 'strata-cuda')
  assert.equal(p3.needsInstall, true)
  assert.equal(p3.installer, 'strata')

  const p4 = selectOptimalBackend({ modality: 'image', hardware: nvHw, installed: { sdAvailable: false } })
  assert.equal(p4.backend, 'sd-cpp')
  assert.equal(p4.variant, 'sd-cpp-cuda')
  assert.equal(p4.needsInstall, true)

  const p5 = selectOptimalBackend({ modality: 'tts', hardware: amdHw, installed: { ttsAvailable: false } })
  assert.equal(p5.backend, 'onnx-tts')
  assert.equal(p5.needsInstall, true)
})

test('computeSmartDefaults derives contextWindow/preset for LLM and steps/size for media', () => {
  const llm = computeSmartDefaults({
    modality: 'llm',
    modelName: 'Qwen3-14B-Q4_K_M',
    modelSizeMB: 8800,
    freeVramMB: 15000,
    totalVramMB: 16384,
    ggufMeta: { blockCount: 40, expertCount: 0 },
  })
  assert.equal(llm.contextWindow, 16384)
  assert.equal(llm.preset['flash-attn'], 'on')

  const imgTurbo = computeSmartDefaults({ modality: 'image', modelName: 'SDXL-Turbo-Q4', totalVramMB: 6144 })
  assert.equal(imgTurbo.steps, 8)
  assert.equal(imgTurbo.size, '768x768')

  const imgFlux = computeSmartDefaults({ modality: 'image', modelName: 'FLUX.1-dev', totalVramMB: 16384 })
  assert.equal(imgFlux.steps, 20)
  assert.equal(imgFlux.size, '1024x1024')

  const vid = computeSmartDefaults({ modality: 'video', totalVramMB: 16384 })
  assert.equal(vid.steps, 20)

  const tts = computeSmartDefaults({ modality: 'tts' })
  assert.equal(tts.speed, 1.0)
})

test('createOmniAutopilot: prepareAndStart auto-installs missing framework, merges user knobs, adds, starts, and blocks concurrent runs', async () => {
  const events = []
  let releaseInstall = null
  const installGate = new Promise((r) => { releaseInstall = r })

  const ap = createOmniAutopilot({
    getHardware: async () => ({ gpus: [{ name: 'NVIDIA RTX 4090', vendor: 'nvidia', vramMB: 24576 }] }),
    getInstalled: async () => ({ llamaBackends: [], strataInstalled: false, sdAvailable: false, ttsAvailable: false }),
    getMemoryBudget: async () => ({ totalVramMB: 24576, freeVramMB: 22000, freeRamMB: 32768 }),
    readModelMeta: async () => ({ sizeMB: 6000, ggufMeta: { blockCount: 32, expertCount: 0 } }),
    installFramework: async (plan, onProgress) => {
      events.push(`install:${plan.backend}`)
      onProgress({ percent: 50, phaseLabel: '下载中…' })
      await installGate
      return { ok: true }
    },
    applyModelConfig: async ({ modality, plan, params }) => {
      events.push(`apply:${modality}:${plan.backend}:${params.contextWindow}`)
      return { slotId: 'chat-llamacpp-cuda' }
    },
    startModel: async ({ applied }) => {
      events.push(`start:${applied.slotId}`)
      return { ok: true }
    },
  })

  const p1 = ap.prepareAndStart({ model: 'qwen3.gguf', modelBackend: 'gguf', contextWindow: 32768 })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(ap.status().running, true)

  await assert.rejects(
    ap.prepareAndStart({ model: 'other.gguf' }),
    (err) => err.status === 409,
  )

  releaseInstall()
  const res = await p1
  assert.equal(res.ok, true)
  assert.equal(res.installedFramework, true)
  assert.equal(res.params.contextWindow, 32768)
  assert.deepEqual(events, [
    'install:llamacpp-cuda',
    'apply:llm:llamacpp-cuda:32768',
    'start:chat-llamacpp-cuda',
  ])
  assert.equal(ap.status().state, 'done')
})

test('config persists media.image.steps/size and media.video.steps; routes & UI contracts exist', () => {
  const { config: cfg } = normalizeConfig({
    media: {
      image: { steps: 12, size: '768x768' },
      video: { steps: 24 },
    },
  })
  assert.equal(cfg.media.image.steps, 12)
  assert.equal(cfg.media.image.size, '768x768')
  assert.equal(cfg.media.video.steps, 24)

  assert.ok(ROUTES.some((r) => r.method === 'POST' && r.suffix === 'omni/recommend'))
  assert.ok(ROUTES.some((r) => r.method === 'POST' && r.suffix === 'omni/prepare-and-start'))
  assert.ok(ROUTES.some((r) => r.method === 'GET' && r.suffix === 'omni/prepare-status'))

  const modals = read('ui-src/modals.js')
  const client = read('client.js')
  assert.ok(modals.includes('dnp-add-slot-autopilot'))
  assert.ok(modals.includes('dnp-add-ctx'))
  assert.ok(modals.includes('dnp-add-steps'))
  assert.ok(modals.includes('dnp-add-size'))
  assert.ok(modals.includes('omni/prepare-and-start'))
  assert.ok(client.includes('dnp-add-slot-autopilot'))
})
