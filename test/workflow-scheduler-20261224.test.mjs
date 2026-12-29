/**
 * Integration & unit tests for:
 *   - Unified ResourceLeaseManager (GPU VRAM budget, CPU concurrency, interactive > batch priority)
 *   - Deterministic media-tools (WAV duration probe, SRT builder, SVG card, real ffmpeg MP4 synthesis)
 *   - Open atomic image-service & video-service
 *   - Stage-batch workflow-engine (graphic pack, real video MP4 end-to-end, resume, retryShot)
 *   - config.mjs normalization & nested applyPatch for scheduler and media
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeConfig, applyPatch, publicConfig } from '../lib/config.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import {
  detectFfmpeg,
  probeWavDurationSec,
  buildSrt,
  renderSvgCard,
  renderCardPng,
  composeKenBurnsClip,
  composeFinalVideo,
} from '../lib/media-tools.mjs'
import { createImageService, scanImageModels } from '../lib/image-service.mjs'
import { createVideoService, scanVideoModels } from '../lib/video-service.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { probeSdCpp, matchSdReleaseAssets, installSdCpp } from '../lib/sd-install.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSyntheticWav(durationSec = 2, sampleRate = 16000) {
  const numChannels = 1
  const bitsPerSample = 16
  const numSamples = Math.round(sampleRate * durationSec)
  const dataSize = numSamples * numChannels * (bitsPerSample / 8)
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(numChannels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28)
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32)
  buf.writeUInt16LE(bitsPerSample, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

async function waitFor(fn, timeoutMs = 45000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error('waitFor timed out')
}

test('config.mjs normalizes and shallow-merges scheduler and media', () => {
  const n = normalizeConfig({
    scheduler: { vramBudgetMB: 13800, preemptPolicy: 'yield' },
    media: {
      ffmpegExe: 'C:\\Windows\\System32\\cmd.exe',
      image: { backend: 'openai-compat', endpoint: 'ftp://invalid.local' },
      video: { backend: 'ffmpeg-kenburns' },
    },
  })
  assert.equal(n.config.scheduler.vramBudgetMB, 13800)
  assert.equal(n.config.scheduler.preemptPolicy, 'yield')
  assert.equal(n.config.media.ffmpegExe, '')
  assert.equal(n.config.media.image.endpoint, '')
  assert.equal(n.config.media.video.backend, 'ffmpeg-kenburns')
  assert.ok(n.warnings.length >= 2)

  const patched = applyPatch(
    {
      scheduler: { vramBudgetMB: 14000, preemptPolicy: 'yield', evictSettleMs: 500 },
      media: {
        ffmpegExe: 'D:/bin/ffmpeg.exe',
        image: { backend: 'openai-compat', endpoint: 'http://127.0.0.1:7860', vramMB: 0 },
        video: { backend: 'ffmpeg-kenburns', endpoint: '' },
      },
    },
    {
      scheduler: { preemptPolicy: 'queue' },
      media: { image: { endpoint: 'http://127.0.0.1:8188' } },
    },
  )
  assert.equal(patched.scheduler.vramBudgetMB, 14000)
  assert.equal(patched.scheduler.preemptPolicy, 'queue')
  assert.equal(patched.media.ffmpegExe, 'D:/bin/ffmpeg.exe')
  assert.equal(patched.media.image.backend, 'openai-compat')
  assert.equal(patched.media.image.endpoint, 'http://127.0.0.1:8188')
  assert.equal(patched.media.video.backend, 'ffmpeg-kenburns')
})

test('ResourceLeaseManager enforces VRAM budget eviction, CPU concurrency, and interactive > batch priority', async () => {
  let llmLoaded = true
  let evicted = []
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 14336, preemptPolicy: 'yield', evictSettleMs: 0 } }),
  })
  mgr.registerEngine('llm-gpu', {
    label: 'LLM',
    capability: 'llm',
    device: 'gpu',
    vramMB: 10000,
    exclusive: false,
    isLoaded: () => llmLoaded,
    evict: async () => { llmLoaded = false; evicted.push('llm-gpu') },
  })
  mgr.registerEngine('img-gpu', {
    label: 'IMG',
    capability: 'image',
    device: 'gpu',
    vramMB: 8000,
    exclusive: true,
    isLoaded: () => false,
    evict: async () => { evicted.push('img-gpu') },
  })
  mgr.registerEngine('asr-cpu', {
    label: 'ASR',
    capability: 'asr',
    device: 'cpu',
    vramMB: 0,
    isLoaded: () => true,
    evict: async () => {},
  })

  // Acquire exclusive GPU lease: must evict loaded llm-gpu
  const imgLease = await mgr.acquire('img-gpu', { priority: 'batch' })
  assert.deepEqual(evicted, ['llm-gpu'])

  // CPU engine runs concurrently with exclusive GPU lease
  const asrLease = await mgr.acquire('asr-cpu', { priority: 'interactive' })
  assert.equal(asrLease.device, 'cpu')
  asrLease.release()

  // Queue batch first, then interactive; interactive MUST win on release
  const order = []
  const pBatch = mgr.acquire('img-gpu', { priority: 'batch' }).then((l) => { order.push('batch'); l.release() })
  const pInter = mgr.acquire('llm-gpu', { priority: 'interactive' }).then((l) => { order.push('interactive'); l.release() })
  assert.equal(mgr.hasInteractiveWaiting(), true)

  imgLease.release()
  await Promise.all([pBatch, pInter])
  assert.deepEqual(order, ['interactive', 'batch'])
})

test('media-tools: WAV duration, SRT formatting, and SVG XML escaping', () => {
  const dir = makeTmpDir('dsh-npu-media-')
  try {
    const wavPath = path.join(dir, 'test.wav')
    fs.writeFileSync(wavPath, makeSyntheticWav(2.5, 16000))
    assert.equal(probeWavDurationSec(wavPath), 2.5)

    const srt = buildSrt([
      { startSec: 0, endSec: 2.5, text: '第一句字幕' },
      { startSec: 2.5, endSec: 6.25, text: '第二句字幕' },
    ])
    assert.match(srt, /00:00:00,000 --> 00:00:02,500/)
    assert.match(srt, /00:00:02,500 --> 00:00:06,250/)

    const svg = renderSvgCard({ title: 'A < B & "C"', body: '中文卡片测试', index: 1, total: 3 })
    assert.match(svg, /A &lt; B &amp; &quot;C&quot;/)
    assert.match(svg, /中文卡片测试/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('workflow-engine: graphic pack end-to-end + retryShot + real ffmpeg video MP4 end-to-end', async () => {
  const dir = makeTmpDir('dsh-npu-wf-')
  try {
    const cfg = {
      dataRoot: dir,
      scheduler: { vramBudgetMB: 14336, preemptPolicy: 'yield', evictSettleMs: 0 },
      media: {
        ffmpegExe: '',
        projectsDir: path.join(dir, 'projects'),
        image: { backend: 'svg-card' },
        video: { backend: 'ffmpeg-kenburns' },
      },
    }
    const leaseMgr = createResourceLeaseManager({ getConfig: () => cfg })
    leaseMgr.registerEngine('llm-gpu', { label: 'LLM', capability: 'llm', device: 'gpu', vramMB: 8000, isLoaded: () => false, evict: async () => {} })
    leaseMgr.registerEngine('image-gen', { label: 'IMG', capability: 'image', device: 'gpu', vramMB: 0, isLoaded: () => false, evict: async () => {} })
    leaseMgr.registerEngine('video-gen', { label: 'VID', capability: 'video', device: 'gpu', vramMB: 0, isLoaded: () => false, evict: async () => {} })

    const mediaTools = { detectFfmpeg, probeWavDurationSec, buildSrt, renderSvgCard, renderCardPng, composeKenBurnsClip, composeFinalVideo }
    const imageService = createImageService({ getConfig: () => cfg, leaseMgr, mediaTools })
    const videoService = createVideoService({ getConfig: () => cfg, leaseMgr, mediaTools })
    const wf = createWorkflowEngine({
      getConfig: () => cfg,
      leaseMgr,
      imageService,
      videoService,
      mediaTools,
      callChat: async () => JSON.stringify({
        title: '测试创作',
        summary: '端到端验证',
        shots: [
          { title: '镜头一', narration: '欢迎来到本地工坊', visualPrompt: 'local studio', durationSec: 1.5, motion: 'zoom-in' },
          { title: '镜头二', narration: '阶段批处理自动调度', visualPrompt: 'stage batch', durationSec: 1.5, motion: 'pan-right' },
        ],
      }),
    })

    // 1) Graphic pack workflow
    const gStart = wf.start({ prompt: '测试图文包', kind: 'graphic', aspect: '16:9', shotCount: 2 })
    const gDone = await waitFor(() => {
      const p = wf.get(gStart.project.id)
      return p && (p.status === 'done' || p.status === 'failed') ? p : null
    }, 15000)
    assert.equal(gDone.status, 'done', gDone.error)
    assert.ok(fs.existsSync(gDone.outputPath))

    // retryShot resets shot 1 and re-runs cleanly
    const r = wf.retryShot(gDone.id, 1)
    assert.equal(r.ok, true)
    const gReDone = await waitFor(() => {
      const p = wf.get(gDone.id)
      return p && (p.status === 'done' || p.status === 'failed') ? p : null
    }, 15000)
    assert.equal(gReDone.status, 'done', gReDone.error)

    // 2) Real video workflow (only if ffmpeg is installed)
    const ff = await detectFfmpeg(cfg)
    if (ff.available) {
      const vStart = wf.start({ prompt: '测试真实视频合成', kind: 'video', aspect: '16:9', shotCount: 2 })
      const vDone = await waitFor(() => {
        const p = wf.get(vStart.project.id)
        return p && (p.status === 'done' || p.status === 'failed') ? p : null
      }, 60000)
      assert.equal(vDone.status, 'done', vDone.error)
      assert.ok(fs.existsSync(vDone.outputPath))
      assert.ok(fs.statSync(vDone.outputPath).size > 1024)
      assert.ok(fs.existsSync(vDone.srtPath))
    }

    wf.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dynamic zero-VRAM engine spec does not evict loaded GPU engines', async () => {
  let evicted = false
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 14336, preemptPolicy: 'yield', evictSettleMs: 0 } }),
  })
  mgr.registerEngine('llm-gpu', {
    label: 'LLM',
    capability: 'llm',
    device: 'gpu',
    vramMB: 8192,
    exclusive: false,
    isLoaded: () => true,
    evict: async () => { evicted = true },
  })
  mgr.registerEngine('image-gen', {
    label: 'IMG',
    capability: 'image',
    device: () => 'cpu',
    vramMB: () => 0,
    exclusive: () => false,
    isLoaded: () => false,
    evict: async () => {},
  })
  const lease = await mgr.acquire('image-gen', { priority: 'batch' })
  assert.equal(evicted, false)
  lease.release()
})

test('workflow-engine fallback storyboard avoids duplicate shot 1/2 and exposes fallback note', async () => {
  const dir = makeTmpDir('dsh-npu-fb-')
  try {
    const cfg = {
      dataRoot: dir,
      media: { projectsDir: path.join(dir, 'projects'), image: { backend: 'svg-card' }, video: { backend: 'ffmpeg-kenburns' } },
    }
    const mediaTools = { detectFfmpeg, probeWavDurationSec, buildSrt, renderSvgCard, renderCardPng, composeKenBurnsClip, composeFinalVideo }
    const imageService = createImageService({ getConfig: () => cfg, mediaTools })
    const videoService = createVideoService({ getConfig: () => cfg, mediaTools })
    const wf = createWorkflowEngine({
      getConfig: () => cfg,
      imageService,
      videoService,
      mediaTools,
      callChat: async () => { throw new Error('offline') },
    })
    const started = wf.start({ prompt: '用 4 个镜头通俗解释：为什么 16G 显存 + 32G 内存可以跑通本地 AI 视频工作流。', kind: 'graphic', shotCount: 4 })
    const done = await waitFor(() => {
      const p = wf.get(started.project.id)
      return p && (p.status === 'done' || p.status === 'failed') ? p : null
    }, 15000)
    assert.equal(done.status, 'done', done.error)
    assert.notEqual(done.shots[0].narration, done.shots[1].narration)
    assert.match(done.stages[0].note, /模板分镜.*offline/)
    wf.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('all explorer.exe spawns use windowsHide: false and quoted verbatim /select', () => {
  const indexSrc = fs.readFileSync(path.resolve('index.js'), 'utf8')
  const backendSrc = fs.readFileSync(path.resolve('lib/backend-service.mjs'), 'utf8')
  for (const [name, src] of [['index.js', indexSrc], ['lib/backend-service.mjs', backendSrc]]) {
    const lines = src.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes("spawn('explorer.exe'")) {
        assert.doesNotMatch(lines[i], /windowsHide:\s*true/, `${name}:${i + 1} must not pass windowsHide: true to explorer.exe`)
      }
    }
  }
  assert.match(indexSrc, /\/select,"' \+ target \+ '"/)
  assert.match(indexSrc, /windowsVerbatimArguments:\s*true/)
})

test('Per-GPU isolation: gpu-0 exclusive lease does not block or evict gpu-1', async () => {
  const evicted = []
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 14336, preemptPolicy: 'yield', evictSettleMs: 0 } }),
  })
  mgr.registerEngine('strata-gpu0', {
    label: 'Strata GPU0',
    capability: 'llm',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 12000,
    exclusive: true,
    isLoaded: () => true,
    evict: async () => { evicted.push('strata-gpu0') },
  })
  mgr.registerEngine('cuda-gpu1', {
    label: 'CUDA GPU1',
    capability: 'vlm',
    device: 'gpu',
    gpuId: 'gpu-1',
    vramMB: 8000,
    exclusive: false,
    isLoaded: () => true,
    evict: async () => { evicted.push('cuda-gpu1') },
  })
  mgr.registerEngine('sd-gpu1', {
    label: 'SD GPU1',
    capability: 'image',
    device: 'gpu',
    gpuId: 'gpu-1',
    vramMB: 10000,
    exclusive: false,
    isLoaded: () => false,
    evict: async () => {},
  })

  const l0 = await mgr.acquire('strata-gpu0', { priority: 'batch' })
  const l1 = await mgr.acquire('cuda-gpu1', { priority: 'interactive' })
  assert.deepEqual(evicted, [])
  l1.release()

  const l2 = await mgr.acquire('sd-gpu1', { priority: 'batch' })
  assert.deepEqual(evicted, ['cuda-gpu1'])
  l2.release()
  l0.release()

  const snap = mgr.snapshot()
  assert.ok(Array.isArray(snap.gpus))
  assert.ok(snap.gpus.some((g) => g.id === 'gpu-0'))
  assert.ok(snap.gpus.some((g) => g.id === 'gpu-1'))
})

test('workflow-engine: scriptOnly -> updateShot -> resume -> VLM QA retry', async () => {
  const dir = makeTmpDir('dsh-npu-qa-')
  try {
    const cfg = {
      dataRoot: dir,
      media: { projectsDir: path.join(dir, 'projects'), image: { backend: 'svg-card' }, video: { backend: 'ffmpeg-kenburns' } },
    }
    const mediaTools = { detectFfmpeg, probeWavDurationSec, buildSrt, renderSvgCard, renderCardPng, composeKenBurnsClip, composeFinalVideo }
    const imageService = createImageService({ getConfig: () => cfg, mediaTools })
    const videoService = createVideoService({ getConfig: () => cfg, mediaTools })
    let qaCalls = 0
    const wf = createWorkflowEngine({
      getConfig: () => cfg,
      imageService,
      videoService,
      mediaTools,
      callChat: async () => ({
        text: JSON.stringify({
          title: '审稿测试',
          summary: '测试人工审稿与质检',
          shots: [
            { title: '第一镜', narration: '原始旁白一', visualPrompt: 'shot one', durationSec: 1.5, motion: 'zoom-in' },
            { title: '第二镜', narration: '原始旁白二', visualPrompt: 'shot two', durationSec: 1.5, motion: 'zoom-out' },
          ],
        }),
        model: 'chat',
        slotId: 'main-strata',
      }),
      callVision: async () => {
        qaCalls += 1
        return { text: qaCalls === 1 ? 'FAIL\n文字太小' : 'PASS\n清晰' }
      },
    })

    const st = wf.start({ prompt: '审稿与质检', kind: 'video', shotCount: 2, scriptOnly: true, enableQa: true })
    const review = await waitFor(() => {
      const p = wf.get(st.project.id)
      return p && p.status === 'awaiting-review' ? p : null
    }, 10000)
    assert.equal(review.shots.length, 2)

    const upd = wf.updateShot(review.id, 1, { title: '修订第一镜', narration: '修订后的旁白' })
    assert.equal(upd.project.shots[0].title, '修订第一镜')

    wf.resume(review.id)
    const done = await waitFor(() => {
      const p = wf.get(review.id)
      return p && (p.status === 'done' || p.status === 'failed') ? p : null
    }, 60000)
    assert.equal(done.status, 'done', done.error)
    assert.ok(qaCalls >= 1)
    assert.match(done.shots[0].qaNote, /重绘/)
    wf.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('publicConfig preserves scheduler/media/workflow and scanImageModels scans Mods recursively', () => {
  const pub = publicConfig({
    scheduler: { targetGpu: '1', vramBudgetMB: 15360, ramBudgetMB: 32768, preemptPolicy: 'queue' },
    media: {
      ffmpegExe: 'D:/bin/ffmpeg.exe',
      image: { backend: 'openai-compat', endpoint: 'http://127.0.0.1:7860', apiKey: 'secret-key', model: 'flux' },
      video: { backend: 'ffmpeg-kenburns', deviceId: 'cpu' },
    },
    workflow: { scriptSlot: 'main-strata', qaSlot: 'vision-llamacpp-cuda', burnSubtitles: true, bgmPath: 'D:/bgm.mp3' },
  })
  assert.equal(pub.scheduler.targetGpu, '1')
  assert.equal(pub.scheduler.vramBudgetMB, 15360)
  assert.equal(pub.scheduler.ramBudgetMB, 32768)
  assert.equal(pub.media.image.apiKey, '')
  assert.equal(pub.media.image.hasApiKey, true)
  assert.equal(pub.media.video.deviceId, 'cpu')
  assert.equal(pub.workflow.scriptSlot, 'main-strata')
  assert.equal(pub.workflow.burnSubtitles, true)

  const dir = makeTmpDir('dsh-npu-imgscan-')
  try {
    fs.mkdirSync(path.join(dir, 'Mods', 'Image'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Mods', 'GGUF'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Mods', 'TTS'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Mods', 'Image', 'flux1-dev.safetensors'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'GGUF', 'flux-schnell-q4.gguf'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'GGUF', 'Qwen3-8B.gguf'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'TTS', 'ignored.safetensors'), 'x')
    const found = scanImageModels(dir).map((m) => m.relPath)
    assert.deepEqual(found, ['GGUF/flux-schnell-q4.gguf', 'Image/flux1-dev.safetensors'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probeSdCpp prefers managed sd-cli.exe and reads .version; matchSdReleaseAssets matches variants', () => {
  const dir = makeTmpDir('dsh-npu-sdprobe-')
  try {
    const cudaDir = path.join(dir, 'runtimes', 'sd-cuda')
    const vulkanDir = path.join(dir, 'runtimes', 'sd-vulkan')
    fs.mkdirSync(path.join(cudaDir, 'bin'), { recursive: true })
    fs.mkdirSync(vulkanDir, { recursive: true })
    fs.writeFileSync(path.join(cudaDir, 'bin', 'sd-cli.exe'), 'mz')
    fs.writeFileSync(path.join(cudaDir, 'bin', 'sd.exe'), 'mz')
    fs.writeFileSync(path.join(cudaDir, '.version'), 'master-123\n')
    fs.writeFileSync(path.join(vulkanDir, 'sd.exe'), 'mz')
    fs.writeFileSync(path.join(vulkanDir, '.version'), 'master-120\n')

    const res = probeSdCpp(dir)
    assert.equal(res.available, true)
    assert.equal(res.source, 'managed')
    assert.equal(res.variant, 'sd-cpp-cuda')
    assert.equal(res.version, 'master-123')
    assert.ok(res.exe.endsWith('sd-cli.exe'))
    assert.equal(res.installedVariants.length, 2)

    const matched = matchSdReleaseAssets([
      { name: 'sd-master-123-bin-win-cuda12-x64.zip', browser_download_url: 'https://example.com/cuda.zip', size: 100 },
      { name: 'cudart-sd-bin-win-cu12-x64.zip', browser_download_url: 'https://example.com/cudart.zip', size: 200 },
      { name: 'sd-master-123-bin-win-vulkan-x64.zip', browser_download_url: 'https://example.com/vulkan.zip', size: 50 },
      { name: 'sd-master-123-bin-win-rocm-x64.zip', browser_download_url: 'https://example.com/rocm.zip', size: 60 },
      { name: 'sd-master-123-bin-win-avx2-x64.zip', browser_download_url: 'https://example.com/cpu.zip', size: 40 },
    ])
    assert.ok(matched['sd-cpp-cuda'] && matched['sd-cpp-cuda'].cudart)
    assert.ok(matched['sd-cpp-vulkan'])
    assert.ok(matched['sd-cpp-rocm'])
    assert.ok(matched['sd-cpp-cpu'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('scanVideoModels filters video models; config & videoService.statusSync support sd-cpp', () => {
  const dir = makeTmpDir('dsh-npu-vidscan-')
  try {
    const rtDir = path.join(dir, 'runtimes', 'sd-vulkan')
    fs.mkdirSync(rtDir, { recursive: true })
    fs.writeFileSync(path.join(rtDir, 'sd-cli.exe'), 'mz')
    fs.writeFileSync(path.join(rtDir, '.version'), 'master-125\n')

    fs.mkdirSync(path.join(dir, 'Mods', 'Video'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Mods', 'GGUF'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Mods', 'TTS'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Mods', 'Video', 'custom-clip.safetensors'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'GGUF', 'wan2.1-t2v-14b-q4.gguf'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'GGUF', 'Qwen3-8B.gguf'), 'x')
    fs.writeFileSync(path.join(dir, 'Mods', 'TTS', 'ignored-wan2.1.safetensors'), 'x')

    const found = scanVideoModels(dir).map((m) => m.relPath)
    assert.deepEqual(found, ['GGUF/wan2.1-t2v-14b-q4.gguf', 'Video/custom-clip.safetensors'])

    const norm = normalizeConfig({ dataRoot: dir, media: { video: { backend: 'sd-cpp', deviceId: '1' } } }).config
    assert.equal(norm.media.video.backend, 'sd-cpp')
    const pub = publicConfig(norm)
    assert.equal(pub.media.video.backend, 'sd-cpp')

    const vs = createVideoService({ getConfig: () => norm })
    const sync = vs.statusSync()
    assert.equal(sync.resolvedBackend, 'sd-cpp')
    assert.equal(sync.sdRuntime.available, true)
    assert.equal(sync.sdRuntime.variant, 'sd-cpp-vulkan')
    assert.equal(sync.models.length, 2)
    assert.ok(sync.vramMB > 0)

    const vsFallback = createVideoService({ getConfig: () => ({ dataRoot: dir, media: { video: { backend: 'ffmpeg-kenburns' } } }) })
    assert.equal(vsFallback.statusSync().resolvedBackend, 'ffmpeg-kenburns')
    assert.equal(vsFallback.statusSync().vramMB, 0)

    const vsExt = createVideoService({ getConfig: () => ({ dataRoot: dir, media: { video: { backend: 'openai-compat', endpoint: 'http://127.0.0.1:9999' } } }) })
    assert.equal(vsExt.statusSync().resolvedBackend, 'openai-compat')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('installSdCpp invokes 2-arg withInstallLock cleanly and surfaces missing assets without fn error', async () => {
  const dir = makeTmpDir('dsh-npu-sdlock-')
  try {
    await assert.rejects(
      () => installSdCpp('sd-cpp-vulkan', {
        dataRoot: dir,
        fetchImpl: async () => new Response(JSON.stringify({ tag_name: 'master-999', assets: [] }), { status: 200 }),
      }),
      /未提供 sd-cpp-vulkan 对应的 Windows 预编译包/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('framework-hub: registers all 7 frameworks, matches real GitHub asset names, probes & removes safely', async () => {
  const {
    HUB_FRAMEWORKS,
    matchHubReleaseAssets,
    probeHubFramework,
    removeHubFramework,
  } = await import('../lib/framework-hub.mjs')

  assert.deepEqual(
    Object.keys(HUB_FRAMEWORKS).sort(),
    [
      'ace-step', 'basalt', 'comfyui', 'diffusers', 'exllamav2', 'f5-tts',
      'faster-whisper-xxl', 'ffmpeg', 'fish-speech', 'funasr', 'invokeai',
      'koboldcpp', 'kokoro-onnx', 'mineru', 'ollama', 'piper-tts',
      'sherpa-onnx', 'whisper-cpp',
    ],
  )
  for (const fw of Object.values(HUB_FRAMEWORKS)) {
    assert.notEqual(fw.installType, 'wsl-venv', `WSL2 should be removed: ${fw.id}`)
  }

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS['faster-whisper-xxl'], [
    { name: 'Faster-Whisper-XXL_r245.4_windows.7z', browser_download_url: 'https://example.com/fw.7z', size: 1 },
  ])['faster-whisper-xxl-win'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS.basalt, [
    { name: 'basalt-v0.11.0-windows-x64.zip', browser_download_url: 'https://example.com/b.zip', size: 1 },
  ])['basalt-win'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS.ollama, [
    { name: 'ollama-windows-amd64.zip', browser_download_url: 'https://example.com/o1.zip', size: 1 },
    { name: 'ollama-windows-amd64-rocm.zip', browser_download_url: 'https://example.com/o2.zip', size: 2 },
  ])['ollama-rocm'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS.koboldcpp, [
    { name: 'koboldcpp.exe', browser_download_url: 'https://example.com/k1.exe', size: 1 },
    { name: 'koboldcpp-nocuda.exe', browser_download_url: 'https://example.com/k2.exe', size: 2 },
  ])['koboldcpp-nocuda'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS.comfyui, [
    { name: 'ComfyUI_windows_portable_nvidia.7z', browser_download_url: 'https://example.com/c1.7z', size: 1 },
    { name: 'ComfyUI_windows_portable_amd.7z', browser_download_url: 'https://example.com/c2.7z', size: 2 },
  ])['comfyui-amd'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS['whisper-cpp'], [
    { name: 'whisper-bin-win-cuda-12.4.0-x64.zip', browser_download_url: 'https://example.com/w1.zip', size: 1 },
    { name: 'whisper-bin-win-cuda-11.8.0-x64.zip', browser_download_url: 'https://example.com/w2.zip', size: 2 },
  ])['whisper-cpp-cuda12'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS['sherpa-onnx'], [
    { name: 'sherpa-onnx-nightly-windows-x64-shared.tar.bz2', browser_download_url: 'https://example.com/s.tar.bz2', size: 1 },
  ])['sherpa-onnx-win'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS['piper-tts'], [
    { name: 'piper_windows_amd64.zip', browser_download_url: 'https://example.com/p.zip', size: 1 },
  ])['piper-win'])

  assert.ok(matchHubReleaseAssets(HUB_FRAMEWORKS.ffmpeg, [
    { name: 'ffmpeg-master-latest-win64-gpl.zip', browser_download_url: 'https://example.com/f.zip', size: 1 },
  ])['ffmpeg-gpl'])

  const dir = makeTmpDir('dsh-npu-hub-')
  try {
    const ffDir = path.join(dir, 'runtimes', 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin')
    fs.mkdirSync(ffDir, { recursive: true })
    fs.writeFileSync(path.join(ffDir, 'ffmpeg.exe'), 'mz')
    fs.writeFileSync(path.join(dir, 'runtimes', 'ffmpeg', '.version'), 'latest\n')
    const p = probeHubFramework(dir, 'ffmpeg')
    assert.equal(p.available, true)
    assert.equal(p.version, 'latest')
    assert.ok(p.exe.endsWith('ffmpeg.exe'))

    const rm = removeHubFramework(dir, 'ffmpeg', 'ffmpeg-gpl')
    assert.equal(rm.removed, true)
    assert.equal(probeHubFramework(dir, 'ffmpeg').available, false)

    // win-venv 同步探测与清理
    const diffDir = path.join(dir, 'runtimes', 'diffusers-win', 'venv', 'Scripts')
    fs.mkdirSync(diffDir, { recursive: true })
    fs.writeFileSync(path.join(diffDir, 'python.exe'), 'mz')
    fs.writeFileSync(path.join(dir, 'runtimes', 'diffusers-win', '.version'), 'v0.33.0\n')
    assert.equal(probeHubFramework(dir, 'diffusers').available, true)
    assert.equal(probeHubFramework(dir, 'diffusers').version, 'v0.33.0')
    assert.equal(removeHubFramework(dir, 'diffusers', 'diffusers-win').removed, true)
    assert.equal(probeHubFramework(dir, 'diffusers').available, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
