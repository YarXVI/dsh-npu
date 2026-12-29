import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createOmniRuntime } from '../lib/omni-runtime.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createLoadMonitor } from '../lib/load-monitor.mjs'
import { createAdapter } from '../lib/adapter.mjs'
import { publicSlot } from '../lib/config.mjs'
import { probeWavDurationSec } from '../lib/media-tools.mjs'
import { BackendService } from '../lib/backend-service.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('resource-lease: evicts idle managed engine even when external VRAM is present instead of deadlocking', async () => {
  let llmLoaded = true
  let evicted = false
  let gpuUsedMB = 9692 // 1500 external + 8192 idle llm
  const lm = createResourceLeaseManager({
    getSchedulerConfig: () => ({
      targetGpu: 'auto',
      vramBudgetMB: 14336,
      vramReserveMB: 2048,
      ramBudgetMB: 32768,
      maxCpuConcurrency: 2,
      enforceVramWatermark: true,
      evictSettleMs: 0,
      evictMaxSettleMs: 50,
    }),
    getHardware: () => ({ gpus: [{ index: 0, name: 'TestGPU 16G', vramMB: 16384 }] }),
    sampleGpuLoad: async () => ({
      gpus: [{ id: 'gpu-0', index: 0, vramUsedMB: gpuUsedMB, vramTotalMB: 16384 }],
    }),
  })
  lm.registerEngine('llm-gpu', {
    label: 'LLM',
    capability: 'llm',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8192,
    ramMB: 4096,
    exclusive: false,
    canSpillToRam: true,
    isLoaded: () => llmLoaded,
    isBusy: () => false,
    evict: async () => {
      evicted = true
      llmLoaded = false
      gpuUsedMB = 1500
    },
  })
  lm.registerEngine('image-gen', {
    label: 'ImageGen',
    capability: 'image',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8192,
    ramMB: 2048,
    exclusive: true,
    canSpillToRam: false,
    canDemoteToCpu: false,
    isLoaded: () => false,
    isBusy: () => false,
    evict: async () => {},
  })

  const lease = await lm.acquire('image-gen', { priority: 'interactive', timeoutMs: 2000 })
  try {
    assert.equal(evicted, true)
    assert.equal(lease.placement.tier, 'hot')
  } finally {
    lease.release()
  }
})

test('omni-runtime: 4xx client validation errors do not trip circuit breaker', async () => {
  const lm = createResourceLeaseManager({
    getHardware: () => ({ gpus: [{ index: 0, name: 'TestGPU', vramMB: 16384 }] }),
  })
  const omni = createOmniRuntime({ leaseMgr: lm })
  omni.registerDriver('tts-gpu', {
    label: 'TTS',
    capability: 'tts',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 1024,
    isLoaded: () => false,
    isBusy: () => false,
    evict: async () => {},
  })

  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(
      omni.runWithLease('tts-gpu', async () => {
        const e = new Error('缺少必填参数 input')
        e.status = 400
        throw e
      }),
      (err) => err.status === 400,
    )
  }

  const snap = omni.snapshot()
  const drv = snap.drivers.find((d) => d.id === 'tts-gpu')
  assert.equal(drv.breaker.state, 'closed')
  assert.equal(drv.breaker.consecutiveFailures, 0)
})

test('workflow-engine: bgmVolume empty/null falls back to default, errors carry 404/409, and abort in script stage cancels cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-audit-'))
  try {
    const lm = {
      hasInteractiveWaiting: () => false,
      acquire: async () => {
        const e = new Error('aborted')
        e.name = 'AbortError'
        e.status = 499
        throw e
      },
    }
    const wf = createWorkflowEngine({
      dataDir: tmpDir,
      getConfig: () => ({ workflow: { bgmVolume: 0.25 } }),
      leaseMgr: lm,
      callChat: async () => '{"title":"t","summary":"s","shots":[]}',
    })

    // 404 on missing project
    assert.throws(() => wf.cancel('wf_missing'), (err) => err.status === 404)
    assert.throws(() => wf.resume('wf_missing'), (err) => err.status === 404)
    assert.throws(() => wf.updateShot('wf_missing', 1, { title: 'x' }), (err) => err.status === 404)
    assert.throws(() => wf.retryShot('wf_missing', 1), (err) => err.status === 404)

    // bgmVolume '' and null fallback to config (0.25)
    const r1 = wf.start({ prompt: '测试音量空串', bgmVolume: '', scriptOnly: true })
    assert.equal(r1.project.routing.bgmVolume, 0.25)
    const r2 = wf.start({ prompt: '测试音量null', bgmVolume: null, scriptOnly: true })
    assert.equal(r2.project.routing.bgmVolume, 0.25)

    // Wait briefly for runner to hit AbortError in stage 1
    await new Promise((r) => setTimeout(r, 80))
    const p1 = wf.get(r1.project.id)
    assert.equal(p1.status, 'cancelled')
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('workflow-engine: stage 4 QA skips callVision when lease acquisition fails instead of bypassing lease', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-qa-'))
  try {
    let visionCalled = 0
    const wf = createWorkflowEngine({
      dataDir: tmpDir,
      getConfig: () => ({}),
      leaseMgr: {
        hasInteractiveWaiting: () => false,
        acquire: async (id) => {
          if (id === 'utility-gpu') {
            const e = new Error('VRAM insufficient')
            e.status = 507
            throw e
          }
          return { placement: { tier: 'hot' }, release() {} }
        },
      },
      callChat: async () => JSON.stringify({
        title: 'QA Test',
        summary: 's',
        shots: [{ title: 'Shot 1', narration: 'n', visualPrompt: 'v', caption: 'c', durationSec: 2, motion: 'zoom-in' }],
      }),
      callVision: async () => {
        visionCalled += 1
        return 'PASS'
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
          fs.writeFileSync(outputPath, Buffer.from('mp4'))
          return { path: outputPath, durationSec: 2 }
        },
      },
      mediaTools: {
        detectFfmpeg: async () => ({ available: true, exe: 'ffmpeg' }),
        buildSrt: () => '1\n00:00:00,000 --> 00:00:02,000\nn\n',
        composeFinalVideo: async ({ outputPath }) => {
          fs.mkdirSync(path.dirname(outputPath), { recursive: true })
          fs.writeFileSync(outputPath, Buffer.from('final'))
          return { path: outputPath, bytes: 5 }
        },
      },
    })

    const started = wf.start({ prompt: 'QA lease test', kind: 'video', shotCount: 2, enableQa: true })
    for (let i = 0; i < 40; i += 1) {
      const p = wf.get(started.project.id)
      if (p.status === 'done' || p.status === 'failed' || p.status === 'cancelled') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(visionCalled, 0)
    const done = wf.get(started.project.id)
    assert.equal(done.status, 'done')
    assert.match(done.shots[0].qaNote, /质检跳过/)
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('load-monitor: sampleGpus returns Windows counter entries even when rawGpus is empty', async () => {
  const winSample = JSON.stringify({
    engines: [
      { InstanceName: 'pid_100_luid_0x00000000_0x0001_phys_0_eng_0_engtype_3D', CookedValue: 35 },
    ],
    mem: [
      { InstanceName: 'pid_100_luid_0x00000000_0x0001_phys_0', CookedValue: 2048 * 1024 * 1024 },
    ],
  })
  const mon = createLoadMonitor({
    execFile: (cmd, args, _opts, cb) => {
      const key = cmd + ' ' + (args || []).join(' ')
      setTimeout(() => {
        if (/nvidia-smi/i.test(key)) return cb(null, '')
        return cb(null, winSample)
      }, 0)
    },
    ttlMs: 0,
  })
  const res = await mon.sampleGpus({ gpus: [], force: true })
  assert.equal(res.available, true)
  assert.equal(res.gpus.length >= 1, true)
  assert.equal(res.gpus[0].source, 'gpu-counter')
})

test('adapter: JSON fallback PTC bridge emits finish tool-calls', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{
      finish_reason: 'stop',
      message: {
        content: '<tool_call><function=search><parameter=q>test</parameter></function></tool_call>',
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  try {
    const adapter = createAdapter({
      baseURL: 'http://127.0.0.1:9999',
      models: [{ id: 's1', alias: 's1', model: 'qwen', backend: 'llamacpp', role: 'chat' }],
    })
    const events = []
    for await (const ev of adapter.stream({
      model: 's1',
      messages: [
        { role: 'system', content: '## Writing code for run_code\ninterface ToolArgsMap {\n  search: { q: string }\n}\n' },
        { role: 'user', content: 'hi' },
      ],
      tools: [
        { name: 'run_code', description: 'run', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
      ],
    })) {
      events.push(ev)
    }
    const finish = events.find((e) => e.type === 'finish')
    assert.ok(finish, 'expected finish event')
    assert.equal(finish.reason.kind, 'tool-calls')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('config.publicSlot includes alias and role', () => {
  const s = publicSlot({ id: 'slot-1', alias: 'my-chat', role: 'vision', backend: 'llamacpp', model: 'm' })
  assert.equal(s.alias, 'my-chat')
  assert.equal(s.role, 'vision')
})

test('media-tools.probeWavDurationSec handles short fmt chunk without throwing', () => {
  const tmp = path.join(os.tmpdir(), `dsh-short-wav-${Date.now()}.wav`)
  try {
    // 44-byte RIFF/WAVE header with fmt chunk of size 16, truncated before byteRate completes
    const buf = Buffer.alloc(30)
    buf.write('RIFF', 0, 'ascii')
    buf.writeUInt32LE(22, 4)
    buf.write('WAVE', 8, 'ascii')
    buf.write('fmt ', 12, 'ascii')
    buf.writeUInt32LE(16, 16)
    fs.writeFileSync(tmp, buf)
    assert.equal(probeWavDurationSec(tmp, 4.2), 4.2)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
})

test('backend-service._canRange returns false when range probe fails', async () => {
  const svc = new BackendService({ modsDir: os.tmpdir() })
  svc._canRangeAt = async () => false
  const ok = await svc._canRange('https://example.com/model.gguf')
  assert.equal(ok, false)
})

test('structural invariants for 2026-12-25 bug fixes', () => {
  // detect.mjs: double-escaped \\b in PowerShell template string
  const detectSrc = read('lib/detect.mjs')
  assert.ok(detectSrc.includes("\\\\b(NPU|IPU)\\\\b"))
  assert.ok(detectSrc.includes("\\\\b(Input|Keyboard|Mouse|HID|Camera|Audio|USB)\\\\b"))

  // index.js: HTTP boundary strips paths, strataRemove uses stopAll + updating check, utility-gpu gated to dualEngine
  const indexSrc = read('index.js')
  assert.ok(indexSrc.includes('outputPath: undefined, imagePath: undefined, model: undefined, vae: undefined'))
  assert.ok(indexSrc.includes('strataSvc.stopAll'))
  assert.ok(indexSrc.includes("if (strataUpdating)"))
  assert.ok(indexSrc.includes("const isUtilitySlot = (s, c = cfg(), bp = activeMainBackend()) =>"))
  assert.ok(indexSrc.includes("if (!res.writableFinished && !rs.destroyed) rs.destroy()"))

  // tts-server.py: commonpath inside try/except + skip data: before _resolve_safe_ref_file + ENGINE check before streaming
  const ttsPy = read('lib/tts-server.py')
  assert.ok(ttsPy.includes('except (ValueError, OSError):'))
  assert.ok(ttsPy.includes('if not ra.startswith("data:") and len(ra) < 4096:'))
  assert.ok(ttsPy.includes('if ENGINE is None:'))

  // supervisor.mjs: status().slots includes cpuOnly, embed, mmproj, alias
  const supSrc = read('lib/supervisor.mjs')
  assert.ok(supSrc.includes('cpuOnly: s.cpuOnly === true'))
  assert.ok(supSrc.includes('embed: s.embed === true'))
  assert.ok(supSrc.includes("alias: String(s.alias || '')"))

  // media-tools.mjs: FFmpeg single-quote escaping
  const mediaSrc = read('lib/media-tools.mjs')
  assert.ok(mediaSrc.includes("replace(/'/g, \"'\\\\''\")"))

  // ui-src/views.js: renderSettingsView destructures post
  const viewsSrc = read('ui-src/views.js')
  assert.match(viewsSrc, /function renderSettingsView\(ctx\)\s*\{\s*const\s*\{[^}]*\bpost\b[^}]*\}\s*=\s*ctx/)

  // ui-src/utils.js: updatesOf returns sd, strataUpdateDisplay returns error
  const utilsSrc = read('ui-src/utils.js')
  assert.ok(utilsSrc.includes('const sdRaw = (u.sd && typeof u.sd === \'object\') ? u.sd : null'))
  assert.ok(utilsSrc.includes("return { running: st.state === 'running', label: stage, percent, stage, error }"))

  // package.json files includes auto-tune scripts
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.files.includes('scripts/auto-tune.mjs'))
  assert.ok(pkg.files.includes('scripts/auto-tune-strata.mjs'))
})
