import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizePreset } from '../lib/slot-params.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { buildDeviceEnv as buildImageDeviceEnv } from '../lib/image-service.mjs'
import { buildDeviceEnv as buildVideoDeviceEnv } from '../lib/video-service.mjs'
import { createTtsService, fetchTtsLatest } from '../lib/tts-service.mjs'
import { IMAGE_DIFFUSION_MODEL_RE, VIDEO_DIFFUSION_MODEL_RE } from '../lib/gguf-meta.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('slot-params: no personal paths, UNC guard, and FLM maxCtx enforcement', () => {
  const src = read('lib/slot-params.mjs')
  assert.equal(/DSHQK|SuiXin/i.test(src), false, 'slot-params.mjs must not contain personal paths')
  assert.ok(src.includes('if (!s || /^(?:\\\\\\\\|\\/\\/)/.test(s)) return false'))

  // UNC path in lookup-cache-static should not hang/throw
  const unc = normalizePreset({ 'lookup-cache-static': '\\\\127.0.0.1\\share\\cache.bin' })
  assert.equal(unc.rejected.includes('lookup-cache-static'), false)

  // FLM maxCtx override
  const flmBad = normalizePreset({ 'ctx-size': '262144' }, [], { maxCtx: 131072 })
  assert.ok(flmBad.rejected.includes('ctx-size'))
  const flmOk = normalizePreset({ 'ctx-size': '131072' }, [], { maxCtx: 131072 })
  assert.equal(flmOk.preset['ctx-size'], '131072')
  const llamaOk = normalizePreset({ 'ctx-size': '262144' })
  assert.equal(llamaOk.preset['ctx-size'], '262144')
})

test('supervisor: IPv6 loopback and :: unspecified address formatting', () => {
  const sup6 = new NpuSupervisor({ bindHost: '::1', frontPort: 47301 })
  sup6._actualPort = () => 47301
  assert.equal(sup6.frontURLs.loopback, 'http://[::1]:47301/v1')
  assert.equal(sup6.frontURL, 'http://[::1]:47301/v1')

  const supAny6 = new NpuSupervisor({ bindHost: '::', frontPort: 47302 })
  supAny6._actualPort = () => 47302
  assert.equal(supAny6.frontURL, 'http://127.0.0.1:47302/v1')
  assert.equal(supAny6.frontURLs.loopback, 'http://127.0.0.1:47302/v1')

  const sup4 = new NpuSupervisor({ bindHost: '127.0.0.1', frontPort: 47303 })
  sup4._actualPort = () => 47303
  assert.equal(sup4.frontURLs.loopback, 'http://127.0.0.1:47303/v1')
})

test('workflow-engine: passes AbortSignal into callChat', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-sig-'))
  let seenSignal = null
  try {
    const eng = createWorkflowEngine({
      dataDir: tmp,
      getConfig: () => ({}),
      callChat: async ({ signal }) => {
        seenSignal = signal
        return JSON.stringify({
          title: 'Signal Test',
          summary: 'ok',
          shots: [{ title: 'S1', narration: 'hi', visualPrompt: 'sky', durationSec: 3 }],
        })
      },
    })
    const { project } = eng.start({ prompt: 'signal test', kind: 'graphic', shotCount: 1, scriptOnly: true })
    for (let i = 0; i < 40; i += 1) {
      if (eng.get(project.id)?.status === 'awaiting-review') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(seenSignal && typeof seenSignal.aborted === 'boolean', 'callChat must receive an AbortSignal')
    eng.dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('image-service & video-service: backend-specific buildDeviceEnv, shared regexes, UNC guards', () => {
  const imgCuda = buildImageDeviceEnv('0', 'sd-cpp-cuda')
  assert.equal(imgCuda.CUDA_VISIBLE_DEVICES, '0')
  assert.notEqual(imgCuda.HIP_VISIBLE_DEVICES, '0')
  assert.notEqual(imgCuda.GGML_VK_VISIBLE_DEVICES, '0')

  const imgVk = buildImageDeviceEnv('1', 'sd-cpp-vulkan')
  assert.equal(imgVk.GGML_VK_VISIBLE_DEVICES, '1')
  assert.notEqual(imgVk.CUDA_VISIBLE_DEVICES, '1')

  const vidRocm = buildVideoDeviceEnv('2', 'sd-cpp-rocm')
  assert.equal(vidRocm.HIP_VISIBLE_DEVICES, '2')
  assert.notEqual(vidRocm.CUDA_VISIBLE_DEVICES, '2')

  assert.ok(IMAGE_DIFFUSION_MODEL_RE.test('flux-dev-q4.gguf'))
  assert.ok(VIDEO_DIFFUSION_MODEL_RE.test('wan2.1-i2v-14b.gguf'))

  for (const rel of ['lib/probe.mjs', 'lib/select.mjs', 'lib/config.mjs', 'lib/image-service.mjs', 'lib/video-service.mjs']) {
    const s = read(rel)
    assert.ok(s.includes('/^(?:\\\\\\\\|\\/\\/)/.test('), `${rel} should guard isFile/isDir against UNC paths`)
  }
  assert.ok(read('lib/media-tools.mjs').includes('process.env.SystemRoot || process.env.WINDIR'))
})

test('tts-service: fetchTtsLatest parses PEP-691 mirror, falls back to PyPI, blocks unsafe DNS, and exposes structured install state', async () => {
  const lookupPub = async () => [{ address: '1.1.1.1', family: 4 }]
  const lookupPriv = async () => [{ address: '127.0.0.1', family: 4 }]

  // 1) Mirror PEP-691 JSON
  const pepRes = await fetchTtsLatest({
    lookup: lookupPub,
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('tuna.tsinghua.edu.cn'))
      return new Response(JSON.stringify({
        files: [
          { filename: 'onnxruntime_directml-1.19.2-cp312-cp312-win_amd64.whl' },
          { filename: 'onnxruntime_directml-1.20.1-cp312-cp312-win_amd64.whl' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/vnd.pypi.simple.v1+json' } })
    },
  })
  assert.equal(pepRes.ok, true)
  assert.equal(pepRes.latest, '1.20.1')

  // 2) Fallback from mirror failure to PyPI JSON
  const seen = []
  const fbRes = await fetchTtsLatest({
    lookup: lookupPub,
    fetchImpl: async (url) => {
      seen.push(String(url))
      if (String(url).includes('tuna.tsinghua.edu.cn')) return new Response('down', { status: 502 })
      return new Response(JSON.stringify({ info: { version: '1.21.0' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.latest, '1.21.0')
  assert.equal(seen.length, 2)

  // 3) Private DNS blocked
  const blocked = await fetchTtsLatest({
    lookup: lookupPriv,
    mirror: 'off',
    fetchImpl: async () => { throw new Error('should not fetch private IP') },
  })
  assert.equal(blocked.ok, false)

  // 4) Structured installState on error & resetInstallState
  const svc = createTtsService({ getConfig: () => ({ dataRoot: '' }) })
  const r = svc.installRuntime()
  assert.equal(r.started, false)
  assert.equal(r.install.state, 'error')
  assert.ok(r.install.error)
  assert.equal(r.install.phase, 'error')
  assert.equal(svc.resetInstallState(), true)
  assert.equal(svc.status().install.state, 'idle')
})

test('index.js & views.js: Update Center unification, bootTargetHost, workflow bootExternal, and isLoopbackBindHost', () => {
  const idx = read('index.js')
  const views = read('ui-src/views.js')

  // bootTargetHost + isLoopbackBindHost
  assert.ok(idx.includes('const isLoopbackBindHost ='))
  assert.ok(idx.includes('const bootTargetHost ='))
  assert.ok(idx.includes('http://${urlHost}:${port}/npu/boot/info'))
  assert.ok(idx.includes('http://${urlHost}:${port}/npu/panel/state'))

  // workflowEngine bootExternal + AbortSignal.any + bounded maxTokens
  assert.ok(idx.includes('AbortSignal.any([signal, AbortSignal.timeout(chatTimeoutMs)])'))
  assert.ok(idx.includes('const reqMaxTokens = Math.min(maxAllowed, Math.max(128, Number(maxTokens) || 1200))'))

  // Update Center unification
  assert.ok(idx.includes('function isNewerRuntimeVersion('))
  assert.ok(idx.includes('ttsUpdateAvailability(true).catch(() => {})'))
  assert.ok(idx.includes('onInstallComplete: () => {'))
  assert.ok(idx.includes('if (typeof ttsService.resetInstallState === \'function\') ttsService.resetInstallState()'))
  assert.ok(idx.includes('hubJobs.delete(id)'))

  assert.ok(views.includes('const visibleUpdateRows = updateRows.concat(hubUpdateRows).filter((item) => item && (item.installed || item.running || !!item.jobError))'))
  assert.ok(views.includes("progressTestId: 'dnp-runtime-progress-tts'"))
  assert.equal(views.includes('...(flmInstalled ? [{'), false, 'FLM row should be included unconditionally in updateRows')
})
