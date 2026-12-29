import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createOmniRuntime } from '../lib/omni-runtime.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'
import { ROUTES } from '../lib/panel-api.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('omni-runtime: runWithBreaker trips on OOM/crash, resets cleanly, and ignores 4xx client errors', async () => {
  const lm = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'TestGPU', vramMB: 16384 }] }),
  })
  const omni = createOmniRuntime({ leaseMgr: lm })
  omni.registerDriver('image-gen', {
    label: 'ImageGen',
    capability: 'image',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 4096,
    isLoaded: () => false,
    isBusy: () => false,
    evict: async () => {},
  })

  // 4xx validation errors do not trip breaker
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      omni.runWithBreaker('image-gen', async () => {
        const e = new Error('invalid prompt')
        e.status = 400
        throw e
      }),
      (err) => err.status === 400,
    )
  }
  assert.equal(omni.getBreakerState('image-gen').state, 'closed')

  // 2 consecutive OOM errors trip breaker
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      omni.runWithBreaker('image-gen', async () => {
        throw new Error('CUDA out of memory')
      }),
    )
  }
  assert.equal(omni.getBreakerState('image-gen').state, 'open')

  await assert.rejects(
    omni.runWithBreaker('image-gen', async () => 'ok'),
    (err) => err.name === 'DriverCircuitOpenError' && err.status === 503,
  )

  omni.resetBreaker('image-gen')
  assert.equal(omni.getBreakerState('image-gen').state, 'closed')
  const val = await omni.runWithBreaker('image-gen', async () => 'recovered')
  assert.equal(val, 'recovered')
})

test('panel-api: ROUTES exposes scheduler/breaker/reset', () => {
  assert.ok(ROUTES.some((r) => r.method === 'POST' && r.suffix === 'scheduler/breaker/reset' && r.key === 'schedulerBreakerReset'))
})

test('agent-tools-service: exposes all 7 multimodal tools and executes npu_roles/npu_tts/npu_transcribe/npu_image/npu_workflow', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-omni-tools-'))
  try {
    const fakeWav = Buffer.from('RIFFdemoWAVE')
    const fakePng = Buffer.from([137, 80, 78, 71])
    const seen = []

    const defs = createAgentToolDefs({
      getConfig: () => ({ backendPref: 'llamacpp-cuda', slots: [] }),
      getStatus: () => ({ backend: 'llamacpp-cuda', slots: [] }),
      getFrontUrl: () => 'http://127.0.0.1:47300/v1',
      readAudioFile: (p) => {
        if (/^\\\\/.test(String(p))) throw new Error('拒绝 UNC 路径')
        return { base64: fakeWav.toString('base64'), bytes: fakeWav.length, ext: '.wav' }
      },
      fetchImpl: async (url, init = {}) => {
        seen.push({ url, method: init.method || 'GET', body: init.body || '' })
        if (url.endsWith('/scheduler/status')) {
          return new Response(JSON.stringify({
            capabilities: { tts: { ready: true, loaded: false, busy: false, healthy: true } },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/audio/speech')) {
          return new Response(fakeWav, { status: 200, headers: { 'content-type': 'audio/wav' } })
        }
        if (url.endsWith('/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: '你好世界', language: 'zh' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/images/generations')) {
          return new Response(JSON.stringify({
            backend: 'svg-card',
            data: [{ b64_json: fakePng.toString('base64'), mime: 'image/png' }],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/workflows/run')) {
          return new Response(JSON.stringify({ ok: true, project: { id: 'wf_1', status: 'running' } }), { status: 202, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/workflows/wf_1')) {
          return new Response(JSON.stringify({ ok: true, project: { id: 'wf_1', status: 'done' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/workflows/wf_1/cancel')) {
          return new Response(JSON.stringify({ ok: true, project: { id: 'wf_1', status: 'cancelled' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ ok: true, workflows: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    const byName = Object.fromEntries(defs.map((d) => [d.name, d]))
    assert.deepEqual(defs.map((d) => d.name), [
      'npu_roles', 'npu_run', 'npu_vision',
      'npu_tts', 'npu_transcribe', 'npu_image', 'npu_workflow',
    ])

    // npu_roles includes omni summary
    const rolesOut = JSON.parse(await byName.npu_roles.execute({}))
    assert.equal(rolesOut.omni.tts.ready, true)

    // npu_tts writes WAV
    const ttsOutPath = path.join(tmpDir, 'out.wav')
    const ttsRes = JSON.parse(await byName.npu_tts.execute({ text: '测试语音', speed: 1.1, outputPath: ttsOutPath }))
    assert.equal(ttsRes.ok, true)
    assert.equal(ttsRes.path, ttsOutPath)
    assert.equal(fs.readFileSync(ttsOutPath).equals(fakeWav), true)

    // npu_transcribe rejects UNC and transcribes normal path
    const uncRes = await byName.npu_transcribe.execute({ path: '\\\\server\\share\\a.wav' })
    assert.match(uncRes, /未成功|UNC/)
    const asrRes = JSON.parse(await byName.npu_transcribe.execute({ path: ttsOutPath, language: 'zh' }))
    assert.equal(asrRes.ok, true)
    assert.equal(asrRes.text, '你好世界')

    // npu_image decodes b64_json to disk
    const imgOutPath = path.join(tmpDir, 'card.png')
    const imgRes = JSON.parse(await byName.npu_image.execute({ prompt: '科技海报', outputPath: imgOutPath }))
    assert.equal(imgRes.ok, true)
    assert.equal(imgRes.backend, 'svg-card')
    assert.equal(fs.readFileSync(imgOutPath).equals(fakePng), true)

    // npu_workflow run / status / cancel / list
    const wfRun = JSON.parse(await byName.npu_workflow.execute({ action: 'run', prompt: '做个短视频', kind: 'video' }))
    assert.equal(wfRun.project.id, 'wf_1')
    const wfStatus = JSON.parse(await byName.npu_workflow.execute({ action: 'status', projectId: 'wf_1' }))
    assert.equal(wfStatus.project.status, 'done')
    const wfCancel = JSON.parse(await byName.npu_workflow.execute({ action: 'cancel', projectId: 'wf_1' }))
    assert.equal(wfCancel.project.status, 'cancelled')
    const wfList = JSON.parse(await byName.npu_workflow.execute({ action: 'list' }))
    assert.equal(wfList.ok, true)
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('studio UI & index.js milestone contracts', () => {
  const studio = read('ui-src/studio.js')
  const client = read('client.js')
  const idx = read('index.js')

  assert.ok(studio.includes('scheduler/breaker/reset'))
  assert.ok(studio.includes("motion: form.motion || 'zoom-in'"))
  assert.ok(studio.includes('bgmPath'))
  assert.ok(studio.includes('refAudio'))
  assert.ok(studio.includes('/v1/audio/speech'))
  assert.ok(studio.includes('/v1/audio/transcriptions'))

  assert.ok(client.includes('scheduler/breaker/reset'))
  assert.ok(idx.includes('schedulerBreakerReset'))
  assert.ok(idx.includes("omniRuntime.runWithBreaker('image-gen'"))
  assert.ok(idx.includes("omniRuntime.runWithBreaker('video-gen'"))
})
