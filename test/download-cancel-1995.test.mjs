/**
 * 1.9.95：下载取消 / 暂停 / 续传。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-cancel-'))

/** 支持 Range、按块慢速发送的假源（方便在下载中途取消/暂停） */
function serveSlow(buf, { chunk = 256 * 1024, delayMs = 15 } = {}) {
  return new Promise((resolve) => {
    const hits = []
    const server = http.createServer((req, res) => {
      const h = String(req.headers.range || '')
      hits.push(h)
      const m = /^bytes=(\d+)-(\d*)$/.exec(h)
      const start = m ? Number(m[1]) : 0
      const end = m && m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1
      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(end - start + 1),
      }
      if (m) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + buf.length
      res.writeHead(m ? 206 : 200, headers)
      let pos = start
      const tick = () => {
        if (res.writableEnded || res.destroyed) return
        if (pos > end) { res.end(); return }
        const part = buf.subarray(pos, Math.min(end + 1, pos + chunk))
        pos += part.length
        res.write(part)
        setTimeout(tick, delayMs)
      }
      tick()
    })
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      hits,
      url: (p) => 'http://127.0.0.1:' + server.address().port + p,
      close: () => new Promise((r) => server.close(r)),
    }))
  })
}

const payload = (mb) => {
  const b = Buffer.alloc(mb * 1024 * 1024)
  for (let i = 0; i < b.length; i += 1) b[i] = (i * 7) % 251
  return b
}

async function waitFor(fn, timeoutMs = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 30))
  }
  return false
}

test('1.9.95：取消下载 —— 立即停止并删除 .part', async () => {
  const root = tmp()
  const body = payload(4)
  const src = await serveSlow(body)
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const p = svc.downloadModel({ url: src.url('/x.gguf'), file: 'x.gguf', threads: 1 })
    assert.ok(await waitFor(() => Number(svc.download && svc.download.got) > 0), '下载应已开始')
    const r = svc.cancelDownload({ pause: false })
    assert.equal(r.ok, true)
    await assert.rejects(p, /已取消/)
    assert.equal(svc.download.state, 'cancelled')
    const dest = path.join(root, 'Mods', 'GGUF', 'x.gguf')
    assert.equal(fs.existsSync(dest + '.part'), false, '取消后 .part 必须删掉')
  } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.95：暂停后继续（单线程）—— .part 保留并续传完整', async () => {
  const root = tmp()
  const body = payload(3)
  const src = await serveSlow(body)
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const p1 = svc.downloadModel({ url: src.url('/y.gguf'), file: 'y.gguf', threads: 1 })
    assert.ok(await waitFor(() => Number(svc.download && svc.download.got) > 0))
    svc.cancelDownload({ pause: true })
    await assert.rejects(p1, /已暂停/)
    assert.equal(svc.download.state, 'paused')
    const part = path.join(root, 'Mods', 'GGUF', 'y.gguf.part')
    assert.ok(fs.existsSync(part), '暂停要保留 .part')
    const size = fs.statSync(part).size
    assert.ok(size > 0 && size < body.length, '应是半截文件：' + size)

    const r = await svc.downloadModel({ url: src.url('/y.gguf'), file: 'y.gguf', threads: 1 })
    assert.equal(fs.readFileSync(r.file).equals(body), true, '续传后内容必须完整')
    assert.equal(svc.download.state, 'done')
  } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.95：暂停后继续（多线程）—— 按区间记录续传，内容完整', async () => {
  const root = tmp()
  const body = payload(20)
  const src = await serveSlow(body, { chunk: 64 * 1024, delayMs: 20 })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const p1 = svc.downloadModel({ url: src.url('/z.gguf'), file: 'z.gguf', threads: 4 })
    assert.ok(await waitFor(() => Number(svc.download && svc.download.got) > 0))
    svc.cancelDownload({ pause: true })
    await assert.rejects(p1, /已暂停/)
    const part = path.join(root, 'Mods', 'GGUF', 'z.gguf.part')
    const meta = part + '.meta'
    assert.ok(fs.existsSync(part), '暂停要保留 .part')
    assert.ok(fs.existsSync(meta), '多线程暂停要保留区间记录 .meta')

    const r = await svc.downloadModel({ url: src.url('/z.gguf'), file: 'z.gguf', threads: 4 })
    assert.equal(fs.readFileSync(r.file).equals(body), true, '区间续传后内容必须完整')
    assert.equal(fs.existsSync(meta), false, '完成后区间记录要清理')
  } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }) }
})
