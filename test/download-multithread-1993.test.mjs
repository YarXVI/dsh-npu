/**
 * 1.9.93：多线程分段下载（Range / 206）。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-mt-'))

/** 支持 Range 的本地假下载源；省略 Range / 不支持时回 200 全量 */
function serveRange(buf, { supportRange = true } = {}) {
  return new Promise((resolve) => {
    const hits = []
    const server = http.createServer((req, res) => {
      hits.push(String(req.headers.range || ''))
      const m = supportRange ? /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || '')) : null
      if (m) {
        const start = Number(m[1])
        const end = Math.min(buf.length - 1, Number(m[2]))
        const part = buf.subarray(start, end + 1)
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': String(part.length),
          'content-range': 'bytes ' + start + '-' + end + '/' + buf.length,
        })
        res.end(part)
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(buf.length) })
      res.end(buf)
    })
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      hits,
      url: (p) => 'http://127.0.0.1:' + server.address().port + p,
      close: () => new Promise((r) => server.close(r)),
    }))
  })
}

const payload = () => {
  const b = Buffer.alloc(9 * 1024 * 1024)
  for (let i = 0; i < b.length; i += 1) b[i] = i % 251
  return b
}

test('1.9.93：多线程分段下载内容完整（至少 4 个 Range 请求）', async () => {
  const root = tmp()
  const body = payload()
  const src = await serveRange(body)
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url: src.url('/big.gguf'), file: 'big.gguf', threads: 4 })
    assert.equal(r.ok, true)
    assert.equal(fs.readFileSync(r.file).equals(body), true, '分块拼出来的文件必须和源完全一致')
    const ranges = src.hits.filter((h) => /^bytes=/.test(h))
    assert.ok(ranges.length >= 4, '应发出至少 4 个 Range 请求，实际：' + src.hits.join(','))
    assert.equal(svc.download.threads, 4, '进度快照要带线程数')
    assert.equal(svc.download.state, 'done')
  } finally {
    await src.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('1.9.93：服务器不支持 Range（总回 200）时回退单连接，内容仍完整', async () => {
  const root = tmp()
  const body = payload()
  const src = await serveRange(body, { supportRange: false })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url: src.url('/big.gguf'), file: 'big.gguf', threads: 4 })
    assert.equal(r.ok, true)
    assert.equal(fs.readFileSync(r.file).equals(body), true)
    assert.equal(svc.download.threads, undefined, '回退单连接时不应标线程数')
  } finally {
    await src.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('1.9.93：threads=1 强制单连接（不发 Range）', async () => {
  const root = tmp()
  const body = payload()
  const src = await serveRange(body)
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url: src.url('/big.gguf'), file: 'big.gguf', threads: 1 })
    assert.equal(fs.readFileSync(r.file).equals(body), true)
    assert.equal(src.hits.filter((h) => /^bytes=/.test(h)).length, 0, 'threads=1 不该发 Range')
  } finally {
    await src.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('1.9.94：默认并发自动探测 = CPU 逻辑线程的 50%（1~16）', async () => {
  const expected = Math.max(1, Math.min(16, Math.floor(((os.cpus() || []).length || 4) / 2)))
  const svc = new BackendService({ root: tmp(), allowLoopbackForTest: true })
  assert.equal(svc._defaultThreads(), expected, '默认并发应等于 CPU 线程数的 50%（封顶 16）')
  assert.ok(svc._defaultThreads() >= 1 && svc._defaultThreads() <= 16)
})

test('1.9.94：不传 threads 时按探测结果并发（服务器全 206 → 用满默认值）', async () => {
  const root = tmp()
  const body = payload()
  const src = await serveRange(body)
  const expected = Math.max(1, Math.min(16, Math.floor(((os.cpus() || []).length || 4) / 2)))
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url: src.url('/big.gguf'), file: 'big.gguf' })
    assert.equal(fs.readFileSync(r.file).equals(body), true)
    assert.equal(svc.download.threads, expected, '线程数应等于「CPU 50%」的探测结果')
    assert.ok(src.hits.filter((h) => /^bytes=/.test(h)).length >= expected, '每个线程都要有 Range 请求')
  } finally {
    await src.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
