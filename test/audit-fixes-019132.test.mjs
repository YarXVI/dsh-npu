import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { createImageService } from '../lib/image-service.mjs'
import { createVideoService } from '../lib/video-service.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')

test('workflow-engine: respects opts.dataDir and remove() while running does not resurrect project', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-019132-'))
  try {
    let releaseChat
    const chatGate = new Promise((r) => { releaseChat = r })
    const eng = createWorkflowEngine({
      dataDir: tmp,
      getConfig: () => ({}),
      callChat: async () => {
        await chatGate
        return JSON.stringify({
          title: 'Resurrection Test',
          summary: 'test',
          shots: [{ index: 1, title: 'S1', narration: 'hello', visualPrompt: 'cat', durationSec: 3 }],
        })
      },
    })
    assert.equal(eng.projectsRoot(), path.resolve(tmp))
    const started = eng.start({ prompt: 'test delete race', kind: 'graphic', shotCount: 1 })
    const id = started.project.id
    const dir = started.project.dir
    assert.ok(dir.startsWith(path.resolve(tmp)), 'project dir should be inside opts.dataDir')

    const rem = eng.remove(id)
    assert.equal(rem.removed, true)
    releaseChat()
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(eng.get(id), null, 'deleted project must not be resurrected in memory')
    assert.equal(fs.existsSync(dir), false, 'deleted project directory must not be recreated on disk')
    eng.dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('workflow-engine: updateShot clears srtPath/clipPath and retryShot clears scriptOnly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-edit-'))
  try {
    let imageCalls = 0
    const eng = createWorkflowEngine({
      dataDir: tmp,
      getConfig: () => ({}),
      imageService: {
        generate: async (req) => {
          imageCalls += 1
          fs.mkdirSync(path.dirname(req.outputPath), { recursive: true })
          fs.writeFileSync(req.outputPath, '<svg/>')
          return { data: [{ path: req.outputPath }] }
        },
      },
    })
    const started = eng.start({ prompt: 'edit test', kind: 'graphic', shotCount: 1, scriptOnly: true })
    const id = started.project.id
    for (let i = 0; i < 40; i += 1) {
      if (eng.get(id)?.status === 'awaiting-review') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(eng.get(id).status, 'awaiting-review')

    const projPath = path.join(eng.get(id).dir, 'project.json')
    const raw = JSON.parse(fs.readFileSync(projPath, 'utf8'))
    raw.srtPath = path.join(eng.get(id).dir, 'subtitles.srt')
    raw.shots[0].clipPath = path.join(eng.get(id).dir, 'clip.mp4')
    fs.writeFileSync(projPath, JSON.stringify(raw))

    const eng2 = createWorkflowEngine({
      dataDir: tmp,
      getConfig: () => ({}),
      imageService: {
        generate: async (req) => {
          imageCalls += 1
          fs.mkdirSync(path.dirname(req.outputPath), { recursive: true })
          fs.writeFileSync(req.outputPath, '<svg/>')
          return { data: [{ path: req.outputPath }] }
        },
      },
    })
    const u1 = eng2.updateShot(id, 1, { durationSec: 6 })
    assert.equal(u1.project.srtPath, '', 'editing durationSec should clear srtPath')
    assert.equal(u1.project.shots[0].clipPath, '', 'editing durationSec should clear clipPath')

    const r = eng2.retryShot(id, 1)
    assert.equal(r.project.scriptOnly, false, 'retryShot must reset scriptOnly to false')
    for (let i = 0; i < 40; i += 1) {
      if (eng2.get(id)?.status === 'done') break
      await new Promise((r2) => setTimeout(r2, 25))
    }
    assert.equal(eng2.get(id).status, 'done')
    assert.ok(imageCalls >= 1, 'retryShot should actually execute media generation')
    eng.dispose()
    eng2.dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('resource-lease: aborting an earlier queued request during victim.evict() does not drop subsequent requests', async () => {
  const mgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 10000, evictSettleMs: 0 } }),
  })
  let victimLoaded = true
  let releaseEvict
  const evictGate = new Promise((r) => { releaseEvict = r })

  mgr.registerEngine('victim', {
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 8000,
    isLoaded: () => victimLoaded,
    evict: async () => {
      await evictGate
      victimLoaded = false
    },
  })
  mgr.registerEngine('workerA', { device: 'gpu', gpuId: 'gpu-0', vramMB: 6000, isLoaded: () => false })
  mgr.registerEngine('workerB', { device: 'gpu', gpuId: 'gpu-0', vramMB: 4000, isLoaded: () => false })

  const holder = await mgr.acquire('victim', { priority: 'batch' })
  const ac = new AbortController()
  const pCancel = mgr.acquire('workerA', { priority: 'interactive', signal: ac.signal, timeoutMs: 2000 })
  const pKeep1 = mgr.acquire('workerB', { priority: 'batch', timeoutMs: 2000 })
  const pKeep2 = mgr.acquire('workerB', { priority: 'batch', timeoutMs: 2000 })

  holder.release()
  await new Promise((r) => setTimeout(r, 15))
  ac.abort()
  releaseEvict()

  await assert.rejects(pCancel, /取消/)
  const [l1, l2] = await Promise.all([pKeep1, pKeep2])
  assert.ok(l1 && l1.engineId === 'workerB')
  assert.ok(l2 && l2.engineId === 'workerB')
  l1.release()
  l2.release()
})

test('image-service & video-service: block metadata SSRF and track concurrent inFlight busy count', async () => {
  const metaEndpoint = ['http:', '', '169.254.' + '169.254'].join('/')
  const imgSvc = createImageService({
    getConfig: () => ({ media: { image: { backend: 'openai-compat', endpoint: metaEndpoint } } }),
  })
  await assert.rejects(() => imgSvc.generate({ prompt: 'ssrf' }), /拒绝访问云元数据或链路本地地址/)

  const vidSvc = createVideoService({
    getConfig: () => ({ media: { video: { backend: 'openai-compat', endpoint: metaEndpoint } } }),
  })
  await assert.rejects(() => vidSvc.generate({ prompt: 'ssrf' }), /拒绝访问云元数据或链路本地地址/)

  const acquired = []
  const fakeLeaseMgr = {
    acquire: async (id, opts) => {
      acquired.push({ id, reason: opts.reason })
      return { release() {} }
    },
  }
  const vidSvc2 = createVideoService({
    getConfig: () => ({ media: { video: { backend: 'ffmpeg-kenburns' } } }),
    leaseMgr: fakeLeaseMgr,
    mediaTools: {
      detectFfmpeg: async () => ({ available: false }),
    },
  })
  await assert.rejects(() => vidSvc2.generate({ imagePath: 'a.png' }), /未检测到 ffmpeg/)
  assert.equal(acquired.length, 1)
  assert.equal(acquired[0].id, 'video-gen')
  assert.equal(acquired[0].reason, 'video:ffmpeg-kenburns')
  assert.equal(vidSvc2.statusSync().busy, false)
})

test('version 0.1.0 and security/race invariants in index.js, sd-install.mjs, framework-hub.mjs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const constantsSrc = fs.readFileSync(path.join(ROOT, 'ui-src', 'constants.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const sdSrc = fs.readFileSync(path.join(ROOT, 'lib', 'sd-install.mjs'), 'utf8')
  const hubSrc = fs.readFileSync(path.join(ROOT, 'lib', 'framework-hub.mjs'), 'utf8')

  assert.equal(pkg.version, '0.1.0')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.match(constantsSrc, /const VERSION = '0\.1\.0'/)
  assert.match(clientSrc, /const VERSION = '0\.1\.0'/)

  for (const route of ['strata/remove', 'tts/remove', 'oga/remove', 'hub/remove', 'sd/remove', 'workflow/delete']) {
    assert.ok(indexSrc.includes(`'${route}'`), `index.js confirmRoutes/requireConfirm must include ${route}`)
    assert.ok(constantsSrc.includes(`'${route}'`), `ui-src/constants.js CONFIRM_ROUTES must include ${route}`)
  }
  assert.match(indexSrc, /if \(hubRunning\.has\(id\)\) throw new ApiError\(409/)
  assert.match(indexSrc, /if \(sdUpdating\) throw new ApiError\(409/)
  assert.match(indexSrc, /fs\.realpathSync\(target\)/)
  assert.match(indexSrc, /content-security-policy.*sandbox/)
  assert.match(sdSrc, /fetchSafeUrl/)
  assert.match(hubSrc, /fetchSafeUrl/)
  assert.equal(sdSrc.includes('isFakeIpError'), false)
  assert.equal(hubSrc.includes('isFakeIpError'), false)
})
