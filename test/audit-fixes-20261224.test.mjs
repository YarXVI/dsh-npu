/**
 * Regression tests for the 2026-12-24 code audit bug fixes in dsh-npu:
 *  1. resource-lease.mjs: dynamic function getter for spec.label
 *  2. workflow-engine.mjs: no-TTS SRT generated before composeFinalVideo; retryShot guard & _qaRetried reset
 *  3. video-service.mjs: openai-compat reports 0 VRAM/RAM and skips GPU lease acquisition
 *  4. image-service.mjs: auto backend checks isFile(img.model) instead of truthy stale path
 *  5. panel-api.mjs: handleLegacy forwards res and respects { __raw: true }
 *  6. tts-server.py, media-tools.mjs, tts-service.mjs, index.js structural invariants
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createVideoService } from '../lib/video-service.mjs'
import { createImageService } from '../lib/image-service.mjs'
import { createPanelApi } from '../lib/panel-api.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error('waitFor timed out')
}

test('resource-lease: spec.label function getter is evaluated dynamically in snapshot and lease', async () => {
  let currentLabel = '文生图 (svg-card)'
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 16384, preemptPolicy: 'yield', evictSettleMs: 0 } }),
  })
  mgr.registerEngine('img-dyn', {
    label: () => currentLabel,
    capability: 'image',
    device: 'cpu',
    vramMB: 0,
    ramMB: 0,
  })

  assert.equal(mgr.snapshot().engines[0].label, '文生图 (svg-card)')

  currentLabel = '文生图 (sd-cpp)'
  const snap2 = mgr.snapshot()
  assert.equal(snap2.engines[0].label, '文生图 (sd-cpp)')
  assert.ok(!snap2.engines[0].label.includes('=>'), 'label must not be stringified function source')

  const lease = await mgr.acquire('img-dyn', { priority: 'interactive', reason: 'test' })
  assert.equal(lease.label, '文生图 (sd-cpp)')
  lease.release()
})

test('workflow-engine: no-TTS video run creates subtitles.srt BEFORE composeFinalVideo', async () => {
  const tmp = makeTmpDir('dsh-npu-wf-srt-')
  let capturedSrtPath = null
  let srtExistedAtCompose = false

  const engine = createWorkflowEngine({
    dataDir: tmp,
    getConfig: () => ({}),
    imageService: {
      generate: async ({ outputPath }) => {
        fs.mkdirSync(path.dirname(outputPath), { recursive: true })
        fs.writeFileSync(outputPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        return { backend: 'mock', data: [{ path: outputPath }] }
      },
    },
    videoService: {
      generate: async ({ outputPath }) => {
        fs.mkdirSync(path.dirname(outputPath), { recursive: true })
        fs.writeFileSync(outputPath, Buffer.from('mock-mp4'))
        return { backend: 'mock', path: outputPath }
      },
    },
    mediaTools: {
      detectFfmpeg: async () => ({ available: true, exe: 'mock-ffmpeg' }),
      buildSrt: (items) => items.map((it, i) => `${i + 1}\n00:00:00,000 --> 00:00:02,000\n${it.text}\n`).join('\n'),
      composeFinalVideo: async ({ srtPath, outputPath }) => {
        capturedSrtPath = srtPath
        srtExistedAtCompose = !!(srtPath && fs.existsSync(srtPath))
        fs.mkdirSync(path.dirname(outputPath), { recursive: true })
        fs.writeFileSync(outputPath, Buffer.from('final-mp4'))
        return { path: outputPath, burnedSubtitles: true }
      },
    },
  })

  const started = engine.start({
    prompt: '雨夜霓虹街头的咖啡馆',
    kind: 'video',
    shotCount: 1,
    withVoiceover: false,
    withSubtitles: true,
    withQa: false,
  })
  const projId = started.project ? started.project.id : started.id

  const done = await waitFor(() => {
    const p = engine.get(projId)
    return p && (p.status === 'done' || p.status === 'failed') ? p : null
  })

  assert.equal(done.status, 'done')
  assert.ok(capturedSrtPath, 'composeFinalVideo should receive a non-empty srtPath when withVoiceover=false and withSubtitles=true')
  assert.equal(srtExistedAtCompose, true, 'subtitles.srt must already exist on disk when composeFinalVideo runs')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('workflow-engine: retryShot rejects while runner is active and resets _qaRetried when idle', async () => {
  const tmp = makeTmpDir('dsh-npu-wf-retry-')
  let releaseImage = null
  const imageStarted = new Promise((r) => {
    releaseImage = r
  })
  let unblockImage = null
  const imageGate = new Promise((r) => {
    unblockImage = r
  })

  const engine = createWorkflowEngine({
    dataDir: tmp,
    getConfig: () => ({}),
    imageService: {
      generate: async ({ outputPath }) => {
        releaseImage()
        await imageGate
        fs.mkdirSync(path.dirname(outputPath), { recursive: true })
        fs.writeFileSync(outputPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        return { backend: 'mock', data: [{ path: outputPath }] }
      },
    },
  })

  const started = engine.start({
    prompt: '测试重做锁',
    kind: 'graphic',
    shotCount: 1,
    withVoiceover: false,
    withQa: false,
  })
  const projId = started.project ? started.project.id : started.id

  await imageStarted
  assert.throws(
    () => engine.retryShot(projId, 1, '换个角度'),
    /运行中/,
    'retryShot must refuse while runner is active',
  )

  unblockImage()
  const done = await waitFor(() => {
    const p = engine.get(projId)
    return p && (p.status === 'done' || p.status === 'failed') ? p : null
  })
  assert.equal(done.status, 'done')

  const rawProj = engine.get(projId)
  rawProj.shots[0]._qaRetried = true
  const retriedRes = engine.retryShot(projId, 1, '重新生成')
  const retried = retriedRes.project || retriedRes
  assert.equal(retried.shots[0]._qaRetried, false, 'retryShot must reset _qaRetried')

  await waitFor(() => {
    const p = engine.get(projId)
    return p && (p.status === 'done' || p.status === 'failed') ? p : null
  })
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('video-service: openai-compat reports 0 VRAM/RAM and does not acquire GPU lease', async () => {
  let leaseAcquired = false
  const fakeLease = {
    acquire: async () => {
      leaseAcquired = true
      return { release() {} }
    },
  }
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ b64_json: Buffer.from('fake-mp4-data').toString('base64') }),
  })

  const mockEndpoint = ['http:', '', '127.0.0.1:9999', 'v1', 'videos', 'generations'].join('/')
  try {
    const svc = createVideoService({
      getConfig: () => ({
        media: {
          video: {
            backend: 'openai-compat',
            endpoint: mockEndpoint,
            vramMB: 8192,
          },
        },
      }),
      leaseManager: fakeLease,
    })

    const st = svc.statusSync()
    assert.equal(st.resolvedBackend, 'openai-compat')
    assert.equal(st.vramMB, 0, 'remote openai-compat must report vramMB=0')
    assert.equal(st.ramMB, 0, 'remote openai-compat must report ramMB=0')

    const res = await svc.generate({ prompt: 'a cat' })
    assert.equal(res.backend, 'openai-compat')
    assert.ok(res.b64_json)
    assert.equal(leaseAcquired, false, 'openai-compat must not acquire GPU lease')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('image-service: auto backend ignores non-existent configured model path and falls back to svg-card', async () => {
  const tmp = makeTmpDir('dsh-npu-img-')
  try {
    const svc = createImageService({
      getConfig: () => ({
        modelsDir: tmp,
        media: {
          image: {
            backend: 'auto',
            model: path.join(tmp, 'deleted-model.gguf'),
            sdExe: process.execPath,
          },
        },
      }),
    })
    const st = await svc.status()
    assert.equal(st.resolvedBackend, 'svg-card', 'stale non-existent img.model must not resolve to sd-cpp')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel-api: handleLegacy forwards res and respects { __raw: true } without sendJson', async () => {
  let receivedRes = null
  let jsonWrites = 0
  const api = createPanelApi({
    workflowAsset: async (_body, _req, ctx) => {
      receivedRes = ctx && ctx.res
      receivedRes.statusCode = 200
      receivedRes.end('raw-binary')
      return { __raw: true }
    },
  })

  const mockReq = {
    method: 'GET',
    url: '/npu/workflow/asset?projectId=p1&rel=a.mp4',
    headers: {},
  }
  const chunks = []
  const mockRes = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    writeHead(code, hdrs = {}) {
      this.statusCode = code
      if (String(hdrs['content-type'] || '').includes('application/json')) jsonWrites++
    },
    end(data) { chunks.push(String(data || '')) },
  }

  const handled = await api.handleLegacy(mockReq, mockRes)
  assert.equal(handled, true)
  assert.equal(receivedRes, mockRes, 'handleLegacy must forward res to dispatch/handler')
  assert.equal(jsonWrites, 0, 'handleLegacy must not call sendJson when handler returns { __raw: true }')
  assert.equal(chunks.join(''), 'raw-binary')
})

test('structural invariants for tts-server.py, media-tools.mjs, tts-service.mjs, and index.js fixes', () => {
  const root = path.resolve(import.meta.dirname, '..')

  const ttsPy = fs.readFileSync(path.join(root, 'lib', 'tts-server.py'), 'utf8')
  assert.ok(ttsPy.includes('valid_logits[self.sos] = -1e9'), 'tts-server.py must mask self.sos token unconditionally')

  const mediaTools = fs.readFileSync(path.join(root, 'lib', 'media-tools.mjs'), 'utf8')
  assert.ok(mediaTools.includes('const isBgmOnly = !!(finalAudio && finalAudio === bgmPath)'), 'media-tools.mjs must detect BGM-only audio')
  assert.ok(mediaTools.includes("'-af', `volume=${vol}`"), 'media-tools.mjs must apply bgmVolume in BGM-only mode')

  const ttsSvc = fs.readFileSync(path.join(root, 'lib', 'tts-service.mjs'), 'utf8')
  assert.ok(!ttsSvc.includes("req.once('close', doneOk)"), 'tts-service.mjs must not resolve on req close before upstream response')

  const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  assert.ok(idx.includes('runtimePaths: { [variant]: exe }'), 'onInstalled must update runtimePaths')
  assert.ok(idx.includes('bytes */${total}'), 'workflowAsset must return 416 with content-range on invalid range')
  assert.ok(idx.includes("stream.on('error'"), 'workflowAsset must attach error handler to ReadStream')

  const installBlockStart = idx.indexOf('installUpdate: async (body)')
  assert.ok(installBlockStart > 0)
  const installBlock = idx.slice(installBlockStart, installBlockStart + 1200)
  const installAsyncPos = installBlock.indexOf('updater.installAsync(')
  const killAllPos = installBlock.indexOf('sup.killAll()')
  assert.ok(installAsyncPos > 0 && killAllPos > 0 && installAsyncPos < killAllPos, 'installUpdate must validate via installAsync before calling sup.killAll()')
})
