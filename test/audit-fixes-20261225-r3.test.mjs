import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { mirrorUrls, assertSafeRemoteUrl } from '../lib/mirrors.mjs'
import { parseTree, searchModels } from '../lib/model-hub.mjs'
import { scanMods, rewriteModsPath, migrateModsLayout } from '../lib/mods.mjs'
import { normalizeConfig, applyPatch } from '../lib/config.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'
import { probeWavDurationSec } from '../lib/media-tools.mjs'
import { getHubFrameworkSpec } from '../lib/framework-hub.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

test('r3: mirrorUrls encodes repo and file segments without turning / into %2F', () => {
  const urls = mirrorUrls('unsloth/Qwen3-30B-GGUF', 'UD-IQ1_S/Qwen3-30B-00001-of-00002.gguf')
  assert.ok(urls[0].url.includes('/resolve/main/UD-IQ1_S/Qwen3-30B-00001-of-00002.gguf'))
  assert.ok(!urls[0].url.includes('%2F'))
  assert.throws(() => mirrorUrls('bad/repo/extra', 'a.gguf'))
  assert.throws(() => mirrorUrls('owner/name', '../secret.gguf'))
})

test('r3: mirrors.assertSafeRemoteUrl blocks IPv6 multicast, NAT64, and expanded loopback', () => {
  assert.throws(() => assertSafeRemoteUrl('https://[ff02::1]/a'))
  assert.throws(() => assertSafeRemoteUrl('https://[64:ff9b::127.0.0.1]/a'))
  assert.throws(() => assertSafeRemoteUrl('https://[0:0:0:0:0:0:0:1]/a'))
  assert.throws(() => assertSafeRemoteUrl('https://[0:0:0:0:0:ffff:127.0.0.1]/a'))
})

test('r3: model-hub parseTree merges root-level sharded GGUF files', () => {
  const files = parseTree([
    { type: 'file', path: 'Model-00001-of-00002.gguf', size: 100 },
    { type: 'file', path: 'Model-00002-of-00002.gguf', size: 200 },
  ])
  assert.equal(files.length, 1)
  assert.equal(files[0].shards, 2)
  assert.equal(files[0].paths.length, 2)
  assert.equal(files[0].size, 300)
})

test('r3: model-hub searchModels rejects direct huggingface.co and private endpoints', async () => {
  await assert.rejects(() => searchModels('qwen', { endpoint: 'https://huggingface.co' }))
  await assert.rejects(() => searchModels('qwen', { endpoint: 'http://127.0.0.1:8080' }))
  await assert.rejects(() => searchModels('qwen', { endpoint: 'https://169.254.169.254' }))
})

test('r3: mods.mjs skips Mods/Image and Mods/Video in scan, rewrite, and migrate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r3-mods-'))
  try {
    const imgDir = path.join(tmp, 'Mods', 'Image')
    const vidDir = path.join(tmp, 'Mods', 'Video')
    fs.mkdirSync(imgDir, { recursive: true })
    fs.mkdirSync(vidDir, { recursive: true })
    fs.writeFileSync(path.join(imgDir, 'flux-schnell.gguf'), Buffer.alloc(1024))
    fs.writeFileSync(path.join(vidDir, 'wan2.1.gguf'), Buffer.alloc(1024))
    const found = scanMods(path.join(tmp, 'Mods'))
    assert.equal(found.length, 0)
    assert.equal(rewriteModsPath(path.join(imgDir, 'flux-schnell.gguf'), tmp), path.join(imgDir, 'flux-schnell.gguf'))
    const mig = migrateModsLayout(tmp)
    assert.equal(mig.movedGguf.length, 0)
    assert.ok(fs.existsSync(path.join(imgDir, 'flux-schnell.gguf')))
    assert.ok(fs.existsSync(path.join(vidDir, 'wan2.1.gguf')))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('r3: config.mjs preserves evictMaxSettleMs, enforceVramWatermark, and media apiKey on empty patch', () => {
  const { config: cfg } = normalizeConfig({
    scheduler: { evictMaxSettleMs: 7500, enforceVramWatermark: false },
    media: { image: { apiKey: 'sk-secret-123' }, video: { apiKey: 'sk-vid-456' } },
  })
  assert.equal(cfg.scheduler.evictMaxSettleMs, 7500)
  assert.equal(cfg.scheduler.enforceVramWatermark, false)

  const patched = applyPatch(cfg, {
    media: { image: { apiKey: '', steps: 25 }, video: { apiKey: '••••••', steps: 16 } },
  })
  assert.equal(patched.media.image.apiKey, 'sk-secret-123')
  assert.equal(patched.media.image.steps, 25)
  assert.equal(patched.media.video.apiKey, 'sk-vid-456')
  assert.equal(patched.media.video.steps, 16)

  const cleared = applyPatch(cfg, {
    media: { image: { clearApiKey: true } },
  })
  assert.equal(cleared.media.image.apiKey, '')
})

test('r3: resource-lease rejects immediately with 507 on hardExternalBlock even with idle engine loaded', async () => {
  let idleLoaded = true
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { enforceVramWatermark: true, evictSettleMs: 0, evictMaxSettleMs: 0 } }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', name: 'RTX Test', vramTotalMB: 16000, vramUsedMB: 15500, vramFreeMB: 500 }] }),
    sampleGpuLoad: async () => ({ gpus: [{ id: 'gpu-0', name: 'RTX Test', vramTotalMB: 16000, vramUsedMB: 15500, vramFreeMB: 500 }] }),
  })
  mgr.registerEngine('idle-small', {
    label: 'Idle Small',
    gpuId: 'gpu-0',
    vramMB: 2000,
    isLoaded: () => idleLoaded,
    isBusy: () => false,
    evict: async () => { idleLoaded = false },
  })
  mgr.registerEngine('big-model', {
    label: 'Big Model',
    gpuId: 'gpu-0',
    vramMB: 10000,
    isLoaded: () => false,
    isBusy: () => false,
    evict: async () => {},
  })
  const t0 = Date.now()
  await assert.rejects(() => mgr.acquire('big-model', { timeoutMs: 5000 }), (err) => err && err.status === 507)
  assert.ok(Date.now() - t0 < 2000, 'should fail fast instead of hanging until timeout')
})

test('r3: resource-lease wakes queued batch request when interactive waiter aborts', async () => {
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { enforceVramWatermark: false, evictSettleMs: 0 } }),
    getLoad: () => ({ gpus: [{ id: 'gpu-0', name: 'GPU', vramTotalMB: 16000, vramUsedMB: 0, vramFreeMB: 16000 }] }),
  })
  mgr.registerEngine('holder', { label: 'Holder', gpuId: 'gpu-0', vramMB: 8000, isLoaded: () => true, isBusy: () => false, evict: async () => {} })
  mgr.registerEngine('inter', { label: 'Inter', gpuId: 'gpu-0', vramMB: 10000, isLoaded: () => false, isBusy: () => false, evict: async () => {} })
  mgr.registerEngine('batch', { label: 'Batch', gpuId: 'gpu-0', vramMB: 2000, isLoaded: () => false, isBusy: () => false, evict: async () => {} })

  const held = await mgr.acquire('holder', { priority: 'batch' })
  const ac = new AbortController()
  const pInter = mgr.acquire('inter', { priority: 'interactive', signal: ac.signal, timeoutMs: 5000 })
  const pBatch = mgr.acquire('batch', { priority: 'batch', timeoutMs: 2000 })
  await new Promise((r) => setTimeout(r, 20))
  ac.abort()
  await assert.rejects(() => pInter)
  const batchLease = await pBatch
  assert.ok(batchLease && typeof batchLease.release === 'function')
  batchLease.release()
  held.release()
})

test('r3: agent-tools-service blocks out-of-root outputPath and corrects .png to .svg on svg-card fallback', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r3-tools-'))
  try {
    const defs = createAgentToolDefs({
      getConfig: () => ({ dataRoot }),
      getFrontUrl: () => 'http://127.0.0.1:47300/v1',
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({
          backend: 'svg-card',
          data: [{ b64_json: Buffer.from('<svg/>').toString('base64'), mime: 'image/svg+xml' }],
        }),
      }),
    })
    const imgTool = defs.find((d) => d.name === 'npu_image')
    const blocked = await imgTool.execute({ prompt: 'hi', outputPath: 'C:\\Windows\\Temp\\evil.png' })
    assert.ok(String(blocked).includes('临时目录') || String(blocked).includes('错误'))

    const okOut = path.join(dataRoot, 'outputs', 'card.png')
    const okRes = JSON.parse(await imgTool.execute({ prompt: 'hi', outputPath: okOut }))
    assert.equal(okRes.ok, true)
    assert.ok(okRes.path.endsWith('.svg'))
    assert.ok(fs.existsSync(okRes.path))
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('r3: workflow-engine skips empty narration and preserves audioPaths index alignment', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r3-wf-'))
  let seenAudios = null
  let seenDurations = null
  let ttsCalls = 0
  try {
    const wf = createWorkflowEngine({
      dataDir,
      getConfig: () => ({ workflow: {} }),
      mediaTools: {
        detectFfmpeg: async () => ({ available: true, exe: 'ffmpeg' }),
        probeWavDurationSec: () => 2.5,
        buildSrt: () => '',
        composeFinalVideo: async ({ audioPaths, shotDurations, outputPath }) => {
          seenAudios = audioPaths
          seenDurations = shotDurations
          fs.mkdirSync(path.dirname(outputPath), { recursive: true })
          fs.writeFileSync(outputPath, Buffer.from('mp4'))
          return { path: outputPath, bytes: 3 }
        },
      },
      ttsService: {
        status: () => ({ enabled: true, runtime: { available: true }, activeModel: 'm' }),
        handleSpeech: async () => {
          ttsCalls += 1
          return { body: Buffer.from('RIFF0000WAVE') }
        },
      },
      imageService: {
        generate: async ({ outputPath }) => {
          fs.mkdirSync(path.dirname(outputPath), { recursive: true })
          fs.writeFileSync(outputPath, Buffer.from([137, 80, 78, 71]))
          return { data: [{ path: outputPath }] }
        },
      },
      videoService: {
        generate: async ({ outputPath }) => {
          fs.mkdirSync(path.dirname(outputPath), { recursive: true })
          fs.writeFileSync(outputPath, Buffer.from('clip'))
          return { path: outputPath, durationSec: 2.5 }
        },
      },
      callChat: async () => JSON.stringify({
        title: 't',
        summary: 's',
        shots: [
          { index: 1, title: 'a', narration: '', caption: '', visualPrompt: 'v1', durationSec: 3 },
          { index: 2, title: 'b', narration: 'hello', caption: 'hello', visualPrompt: 'v2', durationSec: 2 },
        ],
      }),
    })
    const started = wf.start({ prompt: 'test', kind: 'video', shotCount: 2 })
    const wfId = (started && (started.id || (started.project && started.project.id))) || ''
    let cur = null
    for (let i = 0; i < 40; i += 1) {
      cur = wf.get(wfId)
      if (cur && (cur.status === 'done' || cur.status === 'failed' || cur.status === 'cancelled')) break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(cur.status, 'done', cur.error)
    assert.equal(ttsCalls, 1)
    assert.equal(seenAudios.length, 2)
    assert.equal(seenAudios[0], '')
    assert.ok(seenAudios[1].endsWith('shot-02.wav'))
    assert.deepEqual(seenDurations, [3, 2.5])
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('r3: framework-hub getHubFrameworkSpec blocks prototype properties & probeWavDurationSec clamps streaming size', () => {
  assert.equal(getHubFrameworkSpec('toString'), null)
  assert.equal(getHubFrameworkSpec('constructor'), null)
  assert.ok(getHubFrameworkSpec('whisper-cpp'))

  const tmpWav = path.join(os.tmpdir(), `dsh-npu-r3-wav-${Date.now()}.wav`)
  try {
    const buf = Buffer.alloc(100)
    buf.write('RIFF', 0, 'ascii')
    buf.writeUInt32LE(92, 4)
    buf.write('WAVE', 8, 'ascii')
    buf.write('fmt ', 12, 'ascii')
    buf.writeUInt32LE(16, 16)
    buf.writeUInt16LE(1, 20)
    buf.writeUInt16LE(1, 22)
    buf.writeUInt32LE(16000, 24)
    buf.writeUInt32LE(32000, 28)
    buf.writeUInt16LE(2, 32)
    buf.writeUInt16LE(16, 34)
    buf.write('data', 36, 'ascii')
    buf.writeUInt32LE(0xffffffff, 40)
    fs.writeFileSync(tmpWav, buf)
    const dur = probeWavDurationSec(tmpWav, 4)
    assert.ok(dur < 5, `expected clamped duration, got ${dur}`)
  } finally {
    try { fs.rmSync(tmpWav, { force: true }) } catch { /* ignore */ }
  }
})

test('r3: structural invariants in index.js and built client.js', () => {
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(!indexSrc.includes('strataProbeSnapshot()'))
  assert.ok(indexSrc.includes("ext === '.svg' ? { 'content-security-policy': \"sandbox;"))
  assert.ok(indexSrc.includes('agent.ctx.effect'))
  assert.ok(clientSrc.includes('dnp-download-error'))
  assert.ok(clientSrc.includes('dnp-runtime-progress-flm'))
  assert.ok(clientSrc.includes('dnp-token-clear'))
})
