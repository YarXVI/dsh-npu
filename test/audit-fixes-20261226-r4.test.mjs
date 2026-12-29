import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createHybrid } from '../lib/hybrid.mjs'
import { parseTree } from '../lib/model-hub.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { createTtsService } from '../lib/tts-service.mjs'
import { createImageService } from '../lib/image-service.mjs'
import { createVideoService } from '../lib/video-service.mjs'
import { fetchSafeUrl } from '../lib/safe-fetch.mjs'
import { createRequestPolicy, CSRF_HEADER } from '../lib/request-policy.mjs'
import { createMailbox } from '../lib/mailbox.mjs'
import { isOwnManagedBuildPath } from '../lib/select.mjs'
import { hasExplicitContext } from '../lib/startup-args.mjs'
import { normalizePreset } from '../lib/slot-params.mjs'
import { buildBootEntry, resolveNodeExe } from '../lib/boot-autostart.mjs'
import { inspectOga } from '../lib/oga.mjs'
import { createLogger } from '../lib/log.mjs'
import { createPanelApi } from '../lib/panel-api.mjs'
import { ensureRuntime } from '../lib/runtimes.mjs'
import { createInferenceManager } from '../lib/inference.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

test('r4: workflow-engine allows valid bgmPath without ReferenceError and sets stage.note on cancel', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-wf-'))
  try {
    const bgmFile = path.join(dataDir, 'bgm.wav')
    fs.writeFileSync(bgmFile, Buffer.from('RIFF0000WAVE'))
    const wf = createWorkflowEngine({
      dataDir,
      getConfig: () => ({ workflow: {} }),
      mediaTools: {
        detectFfmpeg: async () => ({ available: true, exe: 'ffmpeg' }),
        probeWavDurationSec: () => 2,
        buildSrt: () => '',
        composeFinalVideo: async ({ outputPath }) => {
          fs.mkdirSync(path.dirname(outputPath), { recursive: true })
          fs.writeFileSync(outputPath, Buffer.from('mp4'))
          return { path: outputPath, bytes: 3 }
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
          return { path: outputPath, durationSec: 2 }
        },
      },
      callChat: async () => new Promise((_res, rej) => {
        setTimeout(() => rej(Object.assign(new Error('已取消'), { name: 'AbortError' })), 30)
      }),
    })

    const started = wf.start({ prompt: 'test bgm cancel', kind: 'video', shotCount: 2, bgmPath: bgmFile })
    const id = started.id || (started.project && started.project.id)
    assert.ok(id)
    await new Promise((r) => setTimeout(r, 80))
    const cur = wf.get(id)
    assert.equal(cur.status, 'cancelled')
    const cancelledStage = cur.stages.find((s) => s.status === 'cancelled')
    assert.ok(cancelledStage, 'expected a cancelled stage')
    assert.equal(cancelledStage.note, '用户已取消')
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('r4: hybrid.status exposes top-level ready field', () => {
  const hy = createHybrid({
    getConfig: () => ({ hybrid: { enabled: true, mode: 'auto' } }),
    ensureEngine: async () => ({ ready: false, port: 0 }),
    engineURL: () => '',
    log: () => {},
  })
  const st = hy.status()
  assert.equal(typeof st.ready, 'boolean')
  assert.equal(st.ready, false)
  hy.dispose()
})

test('r4: structural invariants for second-pass fixes', () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('setError, setNotice,'))
  assert.ok(clientSrc.includes("if (st === 'cancelled') return '已取消'"))
  assert.ok(clientSrc.includes('getSeries: () => seriesMap'))

  const supSrc = fs.readFileSync(path.join(ROOT, 'lib', 'supervisor.mjs'), 'utf8')
  assert.ok(supSrc.includes('excludeSlotId'))
  assert.ok(supSrc.includes('s.routerKey = null'))

  const strataSvcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'strata-service.mjs'), 'utf8')
  assert.ok(strataSvcSrc.includes('live.has(name) || pending.has(name)'))
  assert.ok(strataSvcSrc.includes("s.child.once('exit'"))

  const strataSrc = fs.readFileSync(path.join(ROOT, 'lib', 'strata.mjs'), 'utf8')
  assert.ok(strataSrc.includes("execFileSync('taskkill'"))

  const bootSrc = fs.readFileSync(path.join(ROOT, 'lib', 'boot-daemon.mjs'), 'utf8')
  assert.ok(bootSrc.includes('probeHost'))

  const ogaSrc = fs.readFileSync(path.join(ROOT, 'lib', 'oga-install.mjs'), 'utf8')
  assert.ok(ogaSrc.includes('DSH_SIGN_FILE'))
  assert.ok(ogaSrc.includes('fetchSafeUrl'))
  assert.ok(ogaSrc.includes('isDetectStopped'))

  const strataInstSrc = fs.readFileSync(path.join(ROOT, 'lib', 'strata-install.mjs'), 'utf8')
  assert.ok(strataInstSrc.includes('withInstallLock'))
  assert.ok(strataInstSrc.includes('expectedSha256'))

  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.ok(indexSrc.includes('hadBrowserSignal'))
  assert.ok(indexSrc.includes('slotFamilyOfBackend(s.backend'))

  const leaseSrc = fs.readFileSync(path.join(ROOT, 'lib', 'resource-lease.mjs'), 'utf8')
  assert.ok(leaseSrc.includes('while (evictAllPromise)'))

  const updateSrc = fs.readFileSync(path.join(ROOT, 'lib', 'framework-update.mjs'), 'utf8')
  assert.ok(updateSrc.includes("!/^(?:off|direct|none)$/i.test(mStr)"))
})

test('r4: Strata parseTree exposes pleOptions (Q4/Q8), default recommendedMtp (non-PTQ), mtpOptions, and bundleSize including MTP', () => {
  const tree = parseTree([
    { type: 'file', path: 'Qwen4-35B-A3B-MTP-ptq-e45bb9529f2e.strata', size: 300 },
    { type: 'file', path: 'Qwen4-35B-A3B-MTP.strata', size: 357 },
    { type: 'file', path: 'Qwen4-35B-A3B-Vision.strata', size: 851 },
    { type: 'file', path: 'Qwen4-35B-A3B-Compact.strata', size: 10700 },
    { type: 'file', path: 'Qwen4-35B-A3B-Balanced.strata', size: 15000 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q4.gguf', size: 10730 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q8_0.gguf', size: 20270 },
  ])
  const compact = tree.find((f) => f.path.includes('Compact'))
  const balanced = tree.find((f) => f.path.includes('Balanced'))
  assert.equal(compact.recommendedPle, 'Qwen4-35B-A3B-PLE-Q4.gguf')
  assert.equal(balanced.recommendedPle, 'Qwen4-35B-A3B-PLE-Q8_0.gguf')
  assert.equal(compact.pleOptions.length, 2)
  assert.ok(compact.pleOptions.some((p) => p.quant === 'Q4'))
  assert.ok(compact.pleOptions.some((p) => p.quant === 'Q8'))
  assert.equal(compact.recommendedMtp, 'Qwen4-35B-A3B-MTP.strata')
  assert.equal(balanced.recommendedMtp, 'Qwen4-35B-A3B-MTP.strata')
  assert.equal(compact.mtpOptions.length, 2)
  assert.equal(compact.bundleSize, 10700 + 10730 + 357)
  assert.equal(balanced.bundleSize, 15000 + 20270 + 357)
})

test('r4: BackendService.cancelDownload cleans up .part/.meta when called in paused state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-dl-'))
  try {
    const tmp = path.join(dir, 'model.gguf.part')
    fs.writeFileSync(tmp, Buffer.alloc(128))
    fs.writeFileSync(tmp + '.meta', JSON.stringify({ total: 256, threads: 2, done: [0] }))
    const svc = new BackendService({ root: dir, log: () => {} })
    svc._dlLastTmp = tmp
    svc.download = { state: 'paused', file: 'model.gguf', got: 128, total: 256 }
    const res = svc.cancelDownload({ pause: false })
    assert.equal(res.ok, true)
    assert.equal(svc.download.state, 'cancelled')
    assert.equal(fs.existsSync(tmp), false)
    assert.equal(fs.existsSync(tmp + '.meta'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('r4: built client.js contains paused resume card and Strata bundle PLE/MTP controls', () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('dnp-download-resume'))
  assert.ok(clientSrc.includes('resumeDownload'))
  assert.ok(clientSrc.includes('dnp-hub-bundle-opts'))
  assert.ok(clientSrc.includes('dnp-hub-include-mtp'))
  assert.ok(clientSrc.includes('dnp-hub-include-vision'))
  assert.ok(clientSrc.includes('dnp-hub-ple-q8'))
  assert.ok(clientSrc.includes('dnp-hub-ple-q4'))
  assert.ok(clientSrc.includes('dnp-hub-bundle-dl'))
  assert.ok(clientSrc.includes('dirtyKeys'))
  assert.ok(clientSrc.includes('剩余约'))
})

test('r4: BackendService persists and restores paused download state across restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-persist-'))
  try {
    const tmp = path.join(dir, 'Mods', 'Strata', 'models', 'demo', 'model.strata.part')
    fs.mkdirSync(path.dirname(tmp), { recursive: true })
    fs.writeFileSync(tmp, Buffer.alloc(64))
    const svc1 = new BackendService({ root: dir, log: () => {} })
    svc1._dlLastTmp = tmp
    svc1._savePausedDownload({
      repo: 'owner/demo-strata',
      file: 'model.strata',
      filePath: 'model.strata',
      files: ['model.strata', 'ple-q8.gguf'],
      index: 0,
      got: 64,
      total: 256,
      threads: 4,
    })
    const svc2 = new BackendService({ root: dir, log: () => {} })
    assert.ok(svc2.download)
    assert.equal(svc2.download.state, 'paused')
    assert.equal(svc2.download.repo, 'owner/demo-strata')
    assert.equal(svc2.download.got, 64)
    assert.deepEqual(svc2.download.files, ['model.strata', 'ple-q8.gguf'])
    svc2.cancelDownload({ pause: false })
    assert.equal(svc2.download.state, 'cancelled')
    assert.equal(fs.existsSync(svc2._pausedStateFile()), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('r4: backendStates reuses pre-scanned models & parseTree attaches visionOptions/mtpOptions for GGUF repos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-states-'))
  try {
    const svc = new BackendService({ root: dir, log: () => {} })
    const pre = [{ path: path.join(dir, 'fake.gguf'), file: 'fake.gguf', sizeMB: 100, quant: 'Q4_K_M', params: '1B' }]
    const states = svc.backendStates({ models: pre })
    const vk = states.find((b) => b.id === 'llamacpp-vulkan')
    assert.equal(vk.models.length, 1)
    assert.equal(vk.models[0].name, 'fake.gguf')

    const ggufTree = parseTree([
      { type: 'file', path: 'Model-Q4_K_M.gguf', size: 1000 },
      { type: 'file', path: 'mmproj-Model-f16.gguf', size: 500 },
      { type: 'file', path: 'Model-mtp-draft.gguf', size: 200 },
    ])
    const main = ggufTree.find((f) => f.role === 'main')
    assert.equal(main.visionOptions.length, 1)
    assert.equal(main.mtpOptions.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('r4: Strata update/variant use install lock, workflow returns diskBytes, ASR rejects non-WAV cleanly without ffmpeg', async () => {
  const strataInstSrc = fs.readFileSync(path.join(ROOT, 'lib', 'strata-install.mjs'), 'utf8')
  const lockMatches = strataInstSrc.match(/withInstallLock\('strata:'/g) || []
  assert.ok(lockMatches.length >= 3, `expected >=3 withInstallLock calls in strata-install.mjs, got ${lockMatches.length}`)

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-size-'))
  try {
    const wf = createWorkflowEngine({
      dataDir,
      getConfig: () => ({ workflow: {} }),
      mediaTools: { detectFfmpeg: async () => ({ available: false }) },
      imageService: { generate: async () => ({ data: [] }) },
      videoService: { generate: async () => ({ path: '' }) },
      callChat: async () => '{}',
    })
    const s = wf.start({ prompt: 'size test', kind: 'graphic', shotCount: 2, scriptOnly: true })
    const id = s.id || (s.project && s.project.id)
    await new Promise((r) => setTimeout(r, 40))
    const info = wf.get(id)
    assert.ok(Number(info.diskBytes) > 0, `expected positive diskBytes, got ${info.diskBytes}`)
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }

  const tts = createTtsService({
    getConfig: () => ({ tts: {} }),
    getMediaTools: () => ({ detectFfmpeg: async () => ({ available: false }) }),
    log: () => {},
  })
  await assert.rejects(
    () => tts.handleTranscription({ audio_base64: Buffer.from('ID3fake-mp3').toString('base64') }),
    (err) => err && err.status === 400 && /ffmpeg/.test(String(err.message)),
  )

  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('dnp-diag-boot-log'))
  assert.ok(clientSrc.includes("'&v=' + encodeURIComponent"))
})

test('r4: image/video services expose progress field & client.js has sd progress, slot error diag, and reconnect banner', () => {
  const imgSvc = createImageService({ getConfig: () => ({}), log: () => {} })
  const vidSvc = createVideoService({ getConfig: () => ({}), log: () => {} })
  assert.equal(imgSvc.status().progress.state, 'idle')
  assert.equal(vidSvc.statusSync().progress.state, 'idle')

  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('dnp-sd-progress'))
  assert.ok(clientSrc.includes('dnp-slot-error'))
  assert.ok(clientSrc.includes('diagnoseSlotError'))
  assert.ok(clientSrc.includes('dnp-reconnecting'))
})

test('r4: workflowEngine.pruneFinished deletes finished/failed/cancelled projects and keeps awaiting-review', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-prune-'))
  try {
    const projectsDir = path.join(dataDir, 'projects')
    const mk = (id, status, payload = 'hello-world') => {
      const dir = path.join(projectsDir, id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
        id, status, kind: 'graphic', title: id, prompt: id, createdAt: Date.now(), stages: [], shots: [],
      }), 'utf8')
      fs.writeFileSync(path.join(dir, 'asset.txt'), payload, 'utf8')
    }
    mk('wf-done', 'done', 'a'.repeat(120))
    mk('wf-failed', 'failed', 'b'.repeat(80))
    mk('wf-cancelled', 'cancelled', 'c'.repeat(60))
    mk('wf-review', 'awaiting-review', 'keep-me')

    const wf = createWorkflowEngine({
      getConfig: () => ({ dataRoot: dataDir }),
      log: () => {},
    })
    const res = wf.pruneFinished()
    assert.equal(res.ok, true)
    assert.equal(res.removed, 3)
    assert.ok(res.freedBytes > 260, `expected freedBytes > 260, got ${res.freedBytes}`)

    const left = wf.list()
    assert.equal(left.length, 1)
    assert.equal(left[0].id, 'wf-review')
    assert.equal(fs.existsSync(path.join(projectsDir, 'wf-done')), false)
    assert.equal(fs.existsSync(path.join(projectsDir, 'wf-failed')), false)
    assert.equal(fs.existsSync(path.join(projectsDir, 'wf-cancelled')), false)
    assert.equal(fs.existsSync(path.join(projectsDir, 'wf-review')), true)
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }

  const panelApiSrc = fs.readFileSync(path.join(ROOT, 'lib/panel-api.mjs'), 'utf8')
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(panelApiSrc.includes("suffix: 'workflow/prune'"))
  assert.ok(indexSrc.includes('workflowPrune:'))
  assert.ok(indexSrc.includes("'workflow/prune'"))
  assert.ok(clientSrc.includes('dnp-studio-prune'))
  assert.ok(clientSrc.includes("'workflow/prune'"))
})

test('r4: safe-fetch strips sensitive headers on cross-origin redirect and converts 303 POST to GET', async () => {
  const calls = []
  const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    if (calls.length === 1) {
      return new Response(null, { status: 302, headers: { location: '/same-origin-next' } })
    }
    if (calls.length === 2) {
      return new Response(null, { status: 302, headers: { location: 'https://other.example.org/target' } })
    }
    if (calls.length === 3) {
      return new Response(null, { status: 303, headers: { location: 'https://other.example.org/done' } })
    }
    return new Response('ok', { status: 200 })
  }

  const res = await fetchSafeUrl(
    'https://origin.example.com/start',
    {
      method: 'POST',
      body: '{"a":1}',
      headers: {
        Authorization: 'Bearer secret',
        Cookie: 'sid=abc',
        'Proxy-Authorization': 'Basic xyz',
        'Content-Type': 'application/json',
        'Content-Length': '7',
        'X-Custom': 'keep',
      },
    },
    { fetch: fakeFetch, lookup: fakeLookup },
  )
  assert.equal(res.status, 200)
  assert.equal(calls.length, 4)

  // Hop 2 (same-origin 302): keeps Authorization/Cookie
  const h2 = calls[1].init.headers
  assert.equal(h2.Authorization, 'Bearer secret')
  assert.equal(h2.Cookie, 'sid=abc')

  // Hop 3 (cross-origin 302): strips sensitive headers; 302 POST converts to GET without body
  const h3 = calls[2].init.headers
  assert.equal(h3.Authorization, undefined)
  assert.equal(h3.Cookie, undefined)
  assert.equal(h3['Proxy-Authorization'], undefined)
  assert.equal(h3['Content-Type'], undefined)
  assert.equal(h3['Content-Length'], undefined)
  assert.equal(h3['X-Custom'], 'keep')
  assert.equal(calls[2].init.method, 'GET')
  assert.equal(calls[2].init.body, undefined)

  // Hop 4 (303): remains GET without body
  assert.equal(calls[3].init.method, 'GET')
  assert.equal(calls[3].init.body, undefined)
})

test('r4: request-policy rejects malformed Host and uses timing-safe CSRF check', () => {
  const policy = createRequestPolicy({ getOrigin: () => 'http://127.0.0.1:53696' })
  const badHost = policy.check({
    method: 'GET',
    headers: { host: 'http://127.0.0.1:53696' },
  })
  assert.equal(badHost.ok, false)
  assert.equal(badHost.status, 403)

  const badCsrf = policy.check({
    method: 'POST',
    headers: {
      host: '127.0.0.1:53696',
      origin: 'http://127.0.0.1:53696',
      'content-type': 'application/json',
      [CSRF_HEADER]: 'wrong-token',
    },
  }, { suffix: 'config' })
  assert.equal(badCsrf.ok, false)
  assert.equal(badCsrf.status, 403)

  const okCsrf = policy.check({
    method: 'POST',
    headers: {
      host: '127.0.0.1:53696',
      origin: 'http://127.0.0.1:53696',
      'content-type': 'application/json',
      [CSRF_HEADER]: policy.csrfToken,
    },
  }, { suffix: 'config' })
  assert.equal(okCsrf.ok, true)
})

test('r4: mailbox rejects Windows reserved box names & auto-tune-strata avoids global taskkill / hardcoded root', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-mb-'))
  try {
    const mb = createMailbox({ dataRoot: dataDir })
    for (const bad of ['con', 'nul', 'com1', 'lpt1.txt']) {
      assert.throws(() => mb.post({ box: bad, body: 'hi' }), /系统保留名称/)
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }

  const strataTuneSrc = fs.readFileSync(path.join(ROOT, 'scripts/auto-tune-strata.mjs'), 'utf8')
  assert.equal(strataTuneSrc.includes("'/IM', 'strata.exe'"), false)
  assert.equal(strataTuneSrc.includes('D:\\\\DSHQK\\\\SuiXin'), false)
})

test('r4: select.isOwnManagedBuildPath, startup-args.hasExplicitContext, and slot-params.normalizePreset', () => {
  const runtimesRoot = path.join(os.tmpdir(), 'dsh-npu-rt-check')
  assert.equal(isOwnManagedBuildPath(path.join(runtimesRoot, 'llamacpp-cuda-b12000', 'llama-server.exe'), 'llamacpp-cuda', runtimesRoot), true)
  assert.equal(isOwnManagedBuildPath(path.join(runtimesRoot, 'llama-cuda', 'llama-server.exe'), 'llamacpp-cuda', runtimesRoot), true)
  assert.equal(isOwnManagedBuildPath(path.join(runtimesRoot, 'custom-dir', 'llama-server.exe'), 'llamacpp-cuda', runtimesRoot), false)

  assert.equal(hasExplicitContext(['-c=16384']), true)
  assert.equal(hasExplicitContext(['-c16384']), true)
  assert.equal(hasExplicitContext(['-c', '{ctx}']), false)
  assert.equal(hasExplicitContext(['-c={ctx}']), false)

  const res = normalizePreset({
    'flash-attn': 'on',
    'cache-type-k': 'evil',
    'n-gpu-layers': 'all',
  })
  assert.equal(res.preset['flash-attn'], 'on')
  assert.equal(res.preset['n-gpu-layers'], 'all')
  assert.equal(res.rejected.includes('cache-type-k'), true)

  const resBad = normalizePreset({
    'flash-attn': 'bogus',
    'n-gpu-layers': 'invalid',
  })
  assert.equal(resBad.rejected.includes('flash-attn'), true)
  assert.equal(resBad.rejected.includes('n-gpu-layers'), true)

  const resNum = normalizePreset({ 'n-gpu-layers': '32' })
  assert.equal(resNum.preset['n-gpu-layers'], '32')
  assert.equal(resNum.rejected.length, 0)
})

test('r4: boot-autostart blocks VBS control chars & relative ProgramFiles, oga fails soft, logger rotates cleanly', async () => {
  assert.throws(
    () => buildBootEntry({
      configFile: path.join(os.tmpdir(), 'cfg.json'),
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      daemonPath: 'C:\\ok\\daemon.mjs\r\nMsgBox "pwned"',
    }),
    /控制字符/,
  )
  const probed = []
  resolveNodeExe({
    platform: 'win32',
    env: { PATH: '' },
    existsSync: (p) => { probed.push(p); return false },
  })
  assert.equal(probed.some((p) => /^nodejs[\\/]/i.test(p)), false)

  const ogaRes = await inspectOga({ oga: { pythonExe: path.join(os.tmpdir(), 'nonexistent-python.exe'), modelDir: os.tmpdir() } }, { probe: true })
  assert.equal(ogaRes.ready, false)

  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-log-'))
  try {
    const file = path.join(logDir, 'test.log')
    const logger = createLogger({ file, maxBytes: 1200 })
    for (let i = 0; i < 40; i += 1) logger(`日志行-${i}-${'中文内容'.repeat(8)}`)
    assert.equal(logger.isBroken(), false)
    const leftovers = fs.readdirSync(logDir).filter((n) => n.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true })
  }
})

test('r4: panel-api uses timingSafeEqual, python servers handle invalid Content-Length/OSError, downloader guards traversal', async () => {
  const api = createPanelApi({
    authToken: 'secret-token-xyz',
    health: async () => ({ ok: true }),
  })
  await assert.rejects(
    () => api.dispatch('GET', 'health', null, { headers: { authorization: 'Bearer wrong' } }),
    (err) => err && err.status === 401,
  )
  await assert.rejects(
    () => api.dispatch('GET', 'health', null, { headers: { cookie: 'dsh-npu-panel=wrong' } }),
    (err) => err && err.status === 401,
  )
  const okBearer = await api.dispatch('GET', 'health', null, { headers: { authorization: 'Bearer secret-token-xyz' } })
  assert.equal(okBearer.status, 200)
  const okCookie = await api.dispatch('GET', 'health', null, { headers: { cookie: 'foo=1; dsh-npu-panel=secret-token-xyz' } })
  assert.equal(okCookie.status, 200)

  const panelApiSrc = fs.readFileSync(path.join(ROOT, 'lib/panel-api.mjs'), 'utf8')
  assert.ok(panelApiSrc.includes('timingSafeEqual'))

  const ttsPy = fs.readFileSync(path.join(ROOT, 'lib/tts-server.py'), 'utf8')
  assert.ok(ttsPy.includes('def _read_json_object(self):'))
  assert.ok(ttsPy.includes('isinstance(body, dict)'))

  const ogaPy = fs.readFileSync(path.join(ROOT, 'lib/oga-server.py'), 'utf8')
  assert.ok(ogaPy.includes('except OSError:'))

  const dlSrc = fs.readFileSync(path.join(ROOT, 'scripts/download-indextts2-onnx.mjs'), 'utf8')
  assert.ok(dlSrc.includes('非法路径越界'))
  assert.ok(dlSrc.includes('content-range'))
  assert.ok(dlSrc.includes('written !== expected'))
})

test('r4: client.js includes usability enhancements (filters, mounted badge, quick searches, overview evict, diag copy)', () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  for (const marker of [
    'dnp-local-models-filter',
    'dnp-model-mounted',
    'dnp-hub-quick-searches',
    'dnp-overview-evict',
    'dnp-diag-copy',
    'dnp-logs-filter',
    'copyDiagReport',
  ]) {
    assert.ok(clientSrc.includes(marker), `client.js missing ${marker}`)
  }
})

test('r4: runtimes.ensureRuntime rejects truncated stream & inference.beforeEnsure deduplicates concurrent prepare', async () => {
  const rtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r4-rt-'))
  try {
    const truncatedFetch = async () => new Response(new Uint8Array(10), {
      status: 200,
      headers: { 'content-length': '100' },
    })
    await assert.rejects(
      () => ensureRuntime('llamacpp-vulkan', {
        root: rtRoot,
        baseUrl: 'http://127.0.0.1:9999',
        allowLoopbackForTest: true,
        fetchImpl: truncatedFetch,
      }),
      /下载不完整/,
    )
    const dir = path.join(rtRoot, 'llama-vulkan')
    const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    assert.deepEqual(leftovers, [])
  } finally {
    fs.rmSync(rtRoot, { recursive: true, force: true })
  }

  let prepareCalls = 0
  let releasePrepare
  const gate = new Promise((resolve) => { releasePrepare = resolve })
  const mgr = createInferenceManager({
    store: {
      get: () => ({ backendPref: 'llamacpp-vulkan', dataRoot: os.tmpdir(), slots: [], runtimePaths: {} }),
      revision: () => 'rev-1',
    },
    service: {
      root: os.tmpdir(),
      prepare: async (id) => {
        prepareCalls += 1
        await gate
        return { chosen: { id, label: 'Vulkan' }, exe: 'llama-server.exe', devices: ['Vulkan0 GPU'], skipped: [] }
      },
    },
    supervisor: { status: () => ({ slots: [] }) },
    apply: () => {},
    models: async () => ({ gguf: [], flm: [] }),
  })
  const p1 = mgr.beforeEnsure({ backend: 'llamacpp-vulkan' })
  const p2 = mgr.beforeEnsure({ backend: 'llamacpp-vulkan' })
  releasePrepare()
  await Promise.all([p1, p2])
  assert.equal(prepareCalls, 1)
})
