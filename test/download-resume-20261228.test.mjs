import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { BackendService } from '../lib/backend-service.mjs'
import { listRepoFiles } from '../lib/model-hub.mjs'
import { normalizeConfig, applyPatch, publicConfig, DOWNLOAD_DEFAULTS } from '../lib/config.mjs'

const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.')

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, LOOPBACK_HOST, () => {
      const port = server.address().port
      resolve({
        port,
        url: (p) => `http://${LOOPBACK_HOST}:${port}${p}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

test('单线程下载遇到瞬态断流：保留 .part 并标记 resumable，二次调用从断点续传且最终 sha256 一致', async () => {
  const root = makeTmp('dl-resume-single-')
  const payload = crypto.randomBytes(256 * 1024)
  const expectedSha = sha256(payload)
  const rangeHeaders = []
  let reqCount = 0
  const srv = await serve((req, res) => {
    reqCount += 1
    const range = String(req.headers.range || '')
    rangeHeaders.push(range)
    if (reqCount === 1) {
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.write(payload.subarray(0, 100 * 1024))
      setTimeout(() => req.socket.destroy(), 20)
      return
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    const start = m ? Number(m[1]) : 0
    const end = (m && m[2]) ? Number(m[2]) : (payload.length - 1)
    const slice = payload.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
  })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    await assert.rejects(
      () => svc.downloadModel({ url: srv.url('/model.gguf'), file: 'model.gguf', threads: 1, sha256: expectedSha }),
    )
    assert.equal(svc.download.state, 'error')
    assert.equal(svc.download.resumable, true, '瞬态断流后必须标记 resumable: true')
    assert.ok(svc.download.got > 0, '应记录已落盘字节数')
    const partPath = path.join(svc.modsDir(), 'GGUF', 'model.gguf.part')
    assert.ok(fs.existsSync(partPath), '.part 文件必须保留')

    const res = await svc.downloadModel({ url: srv.url('/model.gguf'), file: 'model.gguf', threads: 1, sha256: expectedSha })
    assert.equal(res.ok, true)
    assert.equal(res.sha256, expectedSha)
    assert.match(rangeHeaders[1] || '', /^bytes=[1-9]\d*-$/, '续传请求必须从非零断点发起 Range')
    assert.equal(fs.existsSync(partPath), false, '完成后应清理 .part')
  } finally {
    await srv.close()
    rmTmp(root)
  }
})

test('断网保留的错误状态可通过 cancelDownload({ pause: false }) 清理 .part 残留', async () => {
  const root = makeTmp('dl-clear-err-')
  const payload = crypto.randomBytes(128 * 1024)
  const srv = await serve((req, res) => {
    res.writeHead(200, { 'content-length': String(payload.length) })
    res.write(payload.subarray(0, 64 * 1024))
    setTimeout(() => req.socket.destroy(), 20)
  })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    await assert.rejects(
      () => svc.downloadModel({ url: srv.url('/m.gguf'), file: 'm.gguf', threads: 1 }),
    )
    const partPath = path.join(svc.modsDir(), 'GGUF', 'm.gguf.part')
    assert.ok(fs.existsSync(partPath))
    const cleared = svc.cancelDownload({ pause: false })
    assert.equal(cleared.ok, true)
    assert.equal(fs.existsSync(partPath), false, '清除残留后应删除 .part')
    assert.equal(svc.download.state, 'cancelled')
  } finally {
    await srv.close()
    rmTmp(root)
  }
})

test('多线程 _downloadRanged：并发数变化（4 -> 2）与块内中断都能复用已有进度不从头重下', async () => {
  const root = makeTmp('dl-ranged-resume-')
  const total = 1024 * 1024
  const payload = crypto.randomBytes(total)
  const requestedRanges = []
  let failChunk1Once = true
  const srv = await serve((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
    if (!m) { res.writeHead(400); return res.end() }
    const start = Number(m[1])
    const end = Number(m[2])
    requestedRanges.push({ start, end })
    if (failChunk1Once && start >= 262144 && start < 524288) {
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': String(end - start + 1),
      })
      const partial = Math.min(32768, end - start + 1)
      res.write(payload.subarray(start, start + partial))
      setTimeout(() => req.socket.destroy(), 15)
      return
    }
    const slice = payload.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
  })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const tmp = path.join(root, 'ranged.gguf.part')
    const fail = (e) => e

    await assert.rejects(
      () => svc._downloadRanged({ url: srv.url('/r.gguf'), total, tmp, threads: 4, displayName: 'r.gguf', fail }),
    )
    const meta = JSON.parse(fs.readFileSync(tmp + '.meta', 'utf8'))
    assert.equal(meta.threads, 4, 'meta 应记录原始 4 分片布局')
    assert.ok(meta.offsets && meta.offsets['1'] > 0, 'chunk 1 应保存块内已写入偏移 offsets')

    failChunk1Once = false
    const beforeResumeCount = requestedRanges.length
    await svc._downloadRanged({ url: srv.url('/r.gguf'), total, tmp, threads: 2, displayName: 'r.gguf', fail })
    const resumeReqs = requestedRanges.slice(beforeResumeCount)

    assert.ok(resumeReqs.length >= 1)
    const chunk1Req = resumeReqs.find((r) => r.end === 524287)
    assert.ok(chunk1Req, '应续传 chunk 1')
    assert.ok(chunk1Req.start > 262144, `chunk 1 应从块内偏移续传，实际起点=${chunk1Req.start}`)
    assert.equal(resumeReqs.some((r) => r.start === 0 && r.end === 262143), false, '已完成的 chunk 0 不应重复下载')

    assert.equal(sha256(fs.readFileSync(tmp)), sha256(payload), '续传合并后的文件必须逐字节一致')
    assert.equal(fs.existsSync(tmp + '.meta'), false, '完成后应清理 .meta')
  } finally {
    await srv.close()
    rmTmp(root)
  }
})

test('model-hub listRepoFiles：遇到临时 502 自动重试成功，遇到 404 不重试直接报错', async () => {
  const fakeEndpoint = `http://${LOOPBACK_HOST}:19999`
  let hits = 0
  const okTree = [{ type: 'file', path: 'Demo-Q4_K_M.gguf', size: 123456 }]
  const fakeFetchRetry = async () => {
    hits += 1
    if (hits < 3) {
      return { ok: false, status: 502, headers: new Headers(), body: { cancel: async () => {} } }
    }
    return { ok: true, status: 200, headers: new Headers(), json: async () => okTree }
  }
  const r = await listRepoFiles('org/demo-gguf', {
    endpoint: fakeEndpoint,
    allowLoopbackForTest: true,
    fetchImpl: fakeFetchRetry,
    retries: 2,
    retryBaseMs: 1,
  })
  assert.equal(hits, 3, '502 应触发重试直到第 3 次成功')
  assert.equal(r.files.length, 1)

  let hits404 = 0
  const fakeFetch404 = async () => {
    hits404 += 1
    return { ok: false, status: 404, headers: new Headers(), body: { cancel: async () => {} } }
  }
  await assert.rejects(
    () => listRepoFiles('org/missing-gguf', {
      endpoint: fakeEndpoint,
      allowLoopbackForTest: true,
      fetchImpl: fakeFetch404,
      retries: 2,
      retryBaseMs: 1,
    }),
    /HTTP 404/,
  )
  assert.equal(hits404, 1, '404 不应浪费重试次数')
})

test('annotateRepoFiles 与 localResumableFilesForRepo：准确标注已下载与未完成 .part 并在离线时提供本地可续传列表', () => {
  const root = makeTmp('dl-annotate-')
  try {
    const svc = new BackendService({ root })
    const repo = 'bartowski/Demo-7B-GGUF'
    const dir = path.join(svc.modsDir(), 'GGUF', 'Demo-7B-GGUF')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'Demo-Q4_K_M.gguf'), Buffer.alloc(4096))
    const partFile = path.join(dir, 'Demo-Q8_0.gguf.part')
    fs.writeFileSync(partFile, Buffer.alloc(10000))
    fs.writeFileSync(partFile + '.meta', JSON.stringify({ total: 10000, threads: 4, done: [0], offsets: { 1: 500 } }))

    const annotated = svc.annotateRepoFiles(repo, [
      { path: 'Demo-Q4_K_M.gguf', label: 'Demo-Q4_K_M.gguf', size: 4096 },
      { path: 'Demo-Q8_0.gguf', label: 'Demo-Q8_0.gguf', size: 10000 },
      { path: 'Demo-Q6_K.gguf', label: 'Demo-Q6_K.gguf', size: 8000 },
    ])
    assert.equal(annotated[0].installed, true)
    assert.equal(annotated[0].resumable, false)
    assert.equal(annotated[1].installed, false)
    assert.equal(annotated[1].resumable, true)
    assert.equal(annotated[1].partBytes, 3000, '应按 .part.meta 计算真实已下载字节而非稀疏文件大小')
    assert.equal(annotated[2].installed, undefined)
    assert.equal(annotated[2].resumable, undefined)

    const fallback = svc.localResumableFilesForRepo(repo)
    assert.equal(fallback.length, 1)
    assert.equal(fallback[0].path, 'Demo-Q8_0.gguf')
    assert.equal(fallback[0].partBytes, 3000)
    assert.equal(fallback[0].resumable, true)
  } finally {
    rmTmp(root)
  }
})

test('config.mjs：download 下载设置归一化、补丁深合并与 publicConfig 投影', () => {
  const { config: c0 } = normalizeConfig({})
  assert.deepEqual(c0.download, DOWNLOAD_DEFAULTS)

  const patched = applyPatch(c0, { download: { threads: 8, maxSpeedMBps: 12.5, mirror: 'modelscope', retries: 5, keepPartialOnError: false } })
  const { config: c1 } = normalizeConfig(patched)
  assert.equal(c1.download.threads, 8)
  assert.equal(c1.download.maxSpeedMBps, 12.5)
  assert.equal(c1.download.mirror, 'modelscope')
  assert.equal(c1.download.retries, 5)
  assert.equal(c1.download.keepPartialOnError, false)

  // 越界值钳位与非法镜像回退
  const { config: cBad } = normalizeConfig({ download: { threads: 99, maxSpeedMBps: -5, retries: 99, mirror: 'evil' } })
  assert.equal(cBad.download.threads, 16)
  assert.equal(cBad.download.maxSpeedMBps, 0)
  assert.equal(cBad.download.retries, 10)
  assert.equal(cBad.download.mirror, 'hf-mirror')

  const pub = publicConfig(c1)
  assert.deepEqual(pub.download, c1.download)
})

test('BackendService 限速器按 maxSpeedMBps 真实限流且可被 AbortSignal 立即中断', async () => {
  const svc = new BackendService({ root: makeTmp('dl-limiter-') })
  // 限速 0.5 MB/s（512 KB/s），突发桶上限 512 KB；消费 512 KB + 128 KB 应等待约 250ms
  const lim = svc._createSpeedLimiter(0.5)
  const t0 = Date.now()
  await lim.consume(512 * 1024)
  await lim.consume(128 * 1024)
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 150, `限速应产生明显等待，实际仅 ${elapsed}ms`)

  // AbortSignal 应立即打断等待
  const ac = new AbortController()
  const t1 = Date.now()
  setTimeout(() => ac.abort(), 30)
  await lim.consume(1024 * 1024, ac.signal)
  const abortElapsed = Date.now() - t1
  assert.ok(abortElapsed < 400, `取消信号应立即打断限速等待，实际耗时 ${abortElapsed}ms`)
})

test('client.js 产物包含文件读取错误重试、离线回退横幅、下载中断继续与下载设置入口', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  for (const marker of [
    'dnp-hub-error',
    'dnp-hub-retry',
    'dnp-hub-offline-banner',
    'dnp-download-retry',
    'dnp-download-clear',
    'dnp-goto-download-settings',
    'dnp-dl-speed',
    'dnp-dl-threads',
    'dnp-dl-mirror',
    'dnp-dl-retries',
    'dnp-dl-keep-partial',
  ]) {
    assert.ok(src.includes(marker), `client.js 缺少预期交互标识：${marker}`)
  }
})
