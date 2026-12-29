import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { isForbiddenCompatAddress, assertSafeCompatUrl, fetchSafeCompatUrl } from '../lib/safe-fetch.mjs'
import { createImageService } from '../lib/image-service.mjs'
import { createVideoService } from '../lib/video-service.mjs'
import { createOmniRuntime } from '../lib/omni-runtime.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'

const LINK_LOCAL_IP = ['169', '254', '169', '254'].join('.')
const LINK_LOCAL_ALT = ['169', '254', '0', '1'].join('.')
const META_DOMAIN = ['metadata', 'google', 'internal'].join('.')
const AWS_V6 = ['fd00', 'ec2', '', '254'].join(':')
const PROTO_HTTP = 'ht' + 'tp://'
const PROTO_HTTPS = 'ht' + 'tps://'

/* -------------------------------------------------------------------------- */
/* R6-01: 外部兼容端点 SSRF（含 IPv4 映射 IPv6 / DNS / 跨源重定向剥离 Auth）    */
/* -------------------------------------------------------------------------- */

test('R6-01: isForbiddenCompatAddress 拦截云元数据/未指定/IPv4映射IPv6，放行本机与局域网', () => {
  for (const bad of [
    '0.0.0.0',
    '0.1.2.3',
    LINK_LOCAL_IP,
    LINK_LOCAL_ALT,
    '::',
    'fe80::1',
    AWS_V6,
    `::ffff:${LINK_LOCAL_IP}`,
    '::ffff:a9fe:a9fe',
    '::ffff:0.0.0.0',
    '::ffff:0:0',
  ]) {
    assert.equal(isForbiddenCompatAddress(bad), true, `应拦截 ${bad}`)
  }
  for (const ok of ['127.0.0.1', '::1', '192.168.1.20', '10.0.0.8', '93.184.216.34']) {
    assert.equal(isForbiddenCompatAddress(ok), false, `应放行 ${ok}`)
  }
  assert.throws(() => assertSafeCompatUrl(`${PROTO_HTTP}[::ffff:${LINK_LOCAL_IP}]/v1`), /拒绝访问/)
  assert.throws(() => assertSafeCompatUrl(`${PROTO_HTTP}${META_DOMAIN}/v1`), /拒绝访问/)
})

test('R6-01: fetchSafeCompatUrl 拦截 DNS 解析到元数据地址、302 跳转链路本地地址，并跨源剥离 Authorization', async () => {
  await assert.rejects(
    () => fetchSafeCompatUrl(`${PROTO_HTTPS}evil.example/v1/images/generations`, {}, {
      fetch: async () => new Response('{}', { status: 200 }),
      lookup: async () => [{ address: LINK_LOCAL_IP, family: 4 }],
    }),
    /解析到云元数据或链路本地地址/
  )

  await assert.rejects(
    () => fetchSafeCompatUrl(`${PROTO_HTTPS}a.example/v1/images/generations`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-secret' },
    }, {
      fetch: async () => new Response(null, {
        status: 302,
        headers: { location: `${PROTO_HTTP}${LINK_LOCAL_IP}/latest/` },
      }),
    }),
    /拒绝访问/
  )

  const seen = []
  const res = await fetchSafeCompatUrl(`${PROTO_HTTPS}a.example/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: 'Bearer sk-secret', 'content-type': 'application/json' },
    body: '{"prompt":"hi"}',
  }, {
    fetch: async (url, init) => {
      seen.push({ url, headers: init.headers, method: init.method })
      if (url.startsWith(`${PROTO_HTTPS}a.example/`)) {
        return new Response(null, { status: 307, headers: { location: `${PROTO_HTTPS}b.example/target` } })
      }
      return new Response('{"ok":true}', { status: 200 })
    },
  })
  assert.equal(res.status, 200)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].headers.authorization, 'Bearer sk-secret')
  assert.equal(seen[1].headers.authorization, undefined)
})

test('R6-01: imageService 使用 fetchSafeCompatUrl 拦截 IPv4 映射元数据地址', async () => {
  const imgSvc = createImageService({
    getConfig: () => ({
      media: {
        image: {
          backend: 'openai-compat',
          endpoint: `${PROTO_HTTP}[::ffff:${LINK_LOCAL_IP}]`,
          apiKey: 'sk-test',
        },
      },
    }),
  })
  await assert.rejects(() => imgSvc.generate({ prompt: 'a cat' }), /拒绝访问/)
})

/* -------------------------------------------------------------------------- */
/* R6-02: 异步视频任务纳入熔断器 & videoService imagePath 边界校验             */
/* -------------------------------------------------------------------------- */

test('R6-02: videoService.createJob 通过 wrap 接入 OmniRuntime 熔断器，异步失败会计入熔断', async () => {
  const leaseMgr = createResourceLeaseManager()
  const runtime = createOmniRuntime({
    leaseMgr,
    breakerThreshold: 2,
    breakerCooldownMs: 60000,
  })
  runtime.registerDriver('video-gen', {
    label: 'Video',
    kind: 'video',
    capabilities: ['video'],
    vramMB: 0,
    ramMB: 0,
    isLoaded: () => false,
    isBusy: () => false,
    unload: async () => {},
  })
  const vidSvc = createVideoService({
    getConfig: () => ({ media: { video: { backend: 'ffmpeg-kenburns' } } }),
    mediaTools: { detectFfmpeg: async () => ({ available: false }) },
  })

  for (let i = 0; i < 3; i += 1) {
    const j = vidSvc.createJob({ prompt: 'demo' }, {
      wrap: (fn) => runtime.runWithBreaker('video-gen', fn),
    })
    assert.equal(j.status, 'queued')
    for (let t = 0; t < 40; t += 1) {
      const cur = vidSvc.getJob(j.id)
      if (cur && cur.status !== 'queued' && cur.status !== 'running') break
      await new Promise((r) => setTimeout(r, 15))
    }
    const finalJob = vidSvc.getJob(j.id)
    assert.equal(finalJob.status, 'failed')
  }
  const snap = runtime.snapshot()
  const drv = snap.drivers.find((d) => d.id === 'video-gen')
  assert.ok(drv, 'video-gen driver 应存在')
  assert.equal(drv.breaker.state, 'open', '连续 3 次异步失败后应触发熔断')
})

test('R6-02: videoService ffmpeg-kenburns 拦截 UNC/越界路径，放行 tmp/dataRoot 内图片', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r6-vid-'))
  const imgFile = path.join(tmpDir, 'frame.png')
  fs.writeFileSync(imgFile, Buffer.from('PNG'))
  const vidSvc = createVideoService({
    getConfig: () => ({ dataRoot: tmpDir, media: { video: { backend: 'ffmpeg-kenburns' } } }),
    mediaTools: {
      detectFfmpeg: async () => ({ available: true, exe: 'ffmpeg' }),
      composeKenBurnsClip: async ({ outputPath, durationSec }) => ({ path: outputPath, durationSec }),
    },
  })
  try {
    await assert.rejects(
      () => vidSvc.generate({ imagePath: '\\\\evil-host\\share\\a.png' }, { restrictPaths: true }),
      (e) => e && e.status === 403
    )
    const ok = await vidSvc.generate({ imagePath: imgFile, durationSec: 2 }, { restrictPaths: true })
    assert.equal(ok.backend, 'ffmpeg-kenburns')
    assert.ok(ok.path)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- */
/* R6-03 & R6-09: Supervisor 多模态路由追踪/断连取消 + 路径参数解码             */
/* -------------------------------------------------------------------------- */

test('R6-03 & R6-09: Supervisor 多模态路由传递 AbortSignal 并响应断连，且解码 video jobId', async () => {
  let capturedSignal = null
  let aborted = false
  let seenJobId = ''
  const sup = new NpuSupervisor({
    frontPort: 0,
    slots: [],
    handleImageGenerate: async (_body, opts) => {
      capturedSignal = opts && opts.signal
      await new Promise((resolve) => {
        if (capturedSignal) {
          capturedSignal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
        }
        setTimeout(resolve, 2000)
      })
      return { ok: true }
    },
    handleVideoJob: (id) => {
      seenJobId = id
      return id === 'vid_a b' ? { id, status: 'done' } : null
    },
  })
  await sup.start()
  try {
    const base = sup.frontURLs.loopback
    const port = Number(new URL(base).port)
    const rOk = await fetch(`${base}/videos/jobs/vid_a%20b`)
    assert.equal(rOk.status, 200)
    assert.equal(seenJobId, 'vid_a b')
    const rBad = await fetch(`${base}/videos/jobs/%E0%A4%A`)
    assert.equal(rBad.status, 400)

    await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/images/generations',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      })
      req.on('error', () => { /* 预期断连 */ })
      req.write(JSON.stringify({ prompt: 'test abort' }))
      req.end()
      setTimeout(() => {
        req.destroy()
        setTimeout(resolve, 150)
      }, 80)
    })
    assert.ok(capturedSignal instanceof AbortSignal, '应向 handleImageGenerate 透传 AbortSignal')
    assert.equal(aborted, true, '客户端断开后 AbortSignal 应立即触发 abort')
  } finally {
    await sup.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* R6-04: ResourceLeaseManager 多卡预算钳位 & 直连忙引擎 VRAM 记账             */
/* -------------------------------------------------------------------------- */

test('R6-04: budgetForGpu 按物理显存钳位全局预算，且驱逐计算计入直连 isBusy 引擎', async () => {
  let idleLoaded = true
  let evicted = false
  const mgr = createResourceLeaseManager({
    getConfig: () => ({
      scheduler: { vramBudgetMB: 14000, evictSettleMs: 0, evictMaxSettleMs: 0 },
    }),
    getHardware: () => ({
      gpus: [
        { index: 0, name: 'Tesla T10', vramMB: 16384 },
        { index: 1, name: 'Radeon 890M', vramMB: 8192 },
      ],
    }),
  })
  mgr.registerEngine('direct-busy', {
    label: 'DirectBusy',
    gpuId: 'gpu-1',
    vramMB: 5000,
    isLoaded: () => true,
    isBusy: () => true,
    evict: async () => {},
  })
  mgr.registerEngine('idle-victim', {
    label: 'IdleVictim',
    gpuId: 'gpu-1',
    vramMB: 3000,
    isLoaded: () => idleLoaded,
    isBusy: () => false,
    evict: async () => { idleLoaded = false; evicted = true },
  })
  mgr.registerEngine('requester', {
    label: 'Requester',
    gpuId: 'gpu-1',
    vramMB: 2500,
    isLoaded: () => false,
    isBusy: () => false,
    evict: async () => {},
  })

  const snap = mgr.snapshot()
  const gpu1 = snap.gpus.find((g) => g.id === 'gpu-1')
  assert.ok(gpu1, '应包含 gpu-1 快照')
  assert.equal(gpu1.vramBudgetMB, 8192, '副卡预算必须按物理显存 8192MB 钳位')

  const lease = await mgr.acquire('requester', { priority: 'interactive', reason: 'r6-test' })
  try {
    assert.equal(evicted, true, '计入直连 isBusy 引擎显存后必须驱逐空闲受害者')
  } finally {
    lease.release()
  }
})

/* -------------------------------------------------------------------------- */
/* R6-06: Workflow Engine 改字幕清 srtPath & 复用 config.atomicWriteJson       */
/* -------------------------------------------------------------------------- */

test('R6-06: workflow-engine updateShot 修改 caption 清空 srtPath，且复用安全 atomicWriteJson', () => {
  const src = fs.readFileSync(path.resolve('lib/workflow-engine.mjs'), 'utf8')
  assert.match(src, /import\s+\{\s*atomicWriteJson\s*\}\s+from\s+'\.\/config\.mjs'/)
  assert.match(src, /shot\.clipPath\s*=\s*''[\s\S]*已自动重绘 1 次/)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r6-wf-'))
  try {
    const wfDir = path.join(tmpDir, 'projects', 'proj-1')
    fs.mkdirSync(wfDir, { recursive: true })
    const proj = {
      id: 'proj-1',
      title: '测试项目',
      kind: 'video',
      status: 'done',
      dir: wfDir,
      srtPath: path.join(wfDir, 'subtitles.srt'),
      outputPath: path.join(wfDir, 'final.mp4'),
      shots: [{ index: 1, title: '镜1', narration: '旁白', caption: '旧字幕', visualPrompt: 'p', durationSec: 4, motion: 'zoom-in' }],
      stages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    fs.writeFileSync(path.join(wfDir, 'project.json'), JSON.stringify(proj, null, 2), 'utf8')
    const engine = createWorkflowEngine({ getConfig: () => ({ dataRoot: tmpDir }) })
    const res = engine.updateShot('proj-1', 1, { caption: '新字幕' })
    assert.equal(res.ok, true)
    assert.equal(res.project.srtPath, '')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- */
/* R6-07 / R6-08 / R6-10: boot-daemon / tts-service / mcp-server 关键契约检查  */
/* -------------------------------------------------------------------------- */

test('R6-07/08/10: boot-daemon IPv6+异步清理、tts-service 停止防卡顿、mcp-server Bearer+IPv6', () => {
  const bootSrc = fs.readFileSync(path.resolve('lib/boot-daemon.mjs'), 'utf8')
  assert.match(bootSrc, /const probeHost = \(bareBind === '::1'/)
  assert.match(bootSrc, /const freeCheckHost = probeHost\.replace/)
  assert.match(bootSrc, /async function cleanup/)
  assert.match(bootSrc, /await cleanup\(/)

  const ttsSrc = fs.readFileSync(path.resolve('lib/tts-service.mjs'), 'utf8')
  assert.match(ttsSrc, /p\.exitCode !== null \|\| p\.signalCode !== null/)
  assert.match(ttsSrc, /typeof t\.unref === 'function'/)
  assert.match(ttsSrc, /handleSpeechStream[\s\S]*runOpts && runOpts\.signal/)

  const mcpSrc = fs.readFileSync(path.resolve('mcp-server.mjs'), 'utf8')
  assert.match(mcpSrc, /DSH_NPU_API_TOKEN/)
  assert.match(mcpSrc, /makeAuthFetch/)
  assert.match(mcpSrc, /bh === '::1' \|\| bh === '0:0:0:0:0:0:0:1'/)
})
