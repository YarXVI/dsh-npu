/**
 * 第五轮审查（2026-12-19）回归：downloadModel 的下载出网闸门（DNS/重定向）与写流错误处理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { fileURLToPath } from 'node:url'
import { BackendService } from '../lib/backend-service.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmpDir = (p = 'dnp-r5-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const listen = (srv, host = '127.0.0.1') => new Promise((resolve, reject) => {
  srv.once('error', reject)
  srv.listen(0, host, () => resolve(srv.address().port))
})
const closeSrv = async (srv) => {
  if (!srv) return
  try { srv.closeAllConnections?.() } catch { /* ignore */ }
  await new Promise((r) => srv.close(() => r()))
}

function patchDnsLookup(map) {
  const orig = dns.lookup
  dns.lookup = function (host, options, cb) {
    if (typeof options === 'function') { cb = options; options = {} }
    const hit = map[String(host).toLowerCase()]
    if (hit) {
      const address = Buffer.isBuffer(hit) ? hit.toString('utf8') : String(hit)
      const one = { address, family: address.includes(':') ? 6 : 4 }
      if (options && options.all) return process.nextTick(() => cb(null, [one]))
      return process.nextTick(() => cb(null, one.address, one.family))
    }
    return orig.call(dns, host, options, cb)
  }
  return () => { dns.lookup = orig }
}

function localHttpsServer(handler) {
  const key = fs.readFileSync(path.join(HERE, 'fixtures', 'r5-selftest-key.pem'))
  const cert = fs.readFileSync(path.join(HERE, 'fixtures', 'r5-selftest-cert.pem'))
  return https.createServer({ key, cert }, handler)
}

test('R5-BACKEND-01：downloadModel 生产路径在连接层拒绝 DNS 重绑定到回环的域名（SSRF）', async () => {
  const oldTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  const hits = []
  const srv = localHttpsServer((req, res) => {
    hits.push(req.method + ' ' + req.url)
    const body = Buffer.from('GGUF-LOCAL-SECRET-LEAKED')
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) })
    res.end(body)
  })
  const port = await listen(srv)
  const tmp = tmpDir('dnp-r5-ssrf-')
  let restoreDns = () => {}
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    // 攻击者域名：闸门预检（注入 lookup）看到公网；实际建连 dns.lookup 看到 127.0.0.1
    let connectSideCalls = 0
    const orig = dns.lookup
    dns.lookup = function (host, options, cb) {
      if (typeof options === 'function') { cb = options; options = {} }
      if (String(host).toLowerCase() === 'rebind-model.example') {
        connectSideCalls += 1
        const one = { address: '127.0.0.1', family: 4 }
        if (options && options.all) return process.nextTick(() => cb(null, [one]))
        return process.nextTick(() => cb(null, one.address, one.family))
      }
      return orig.call(dns, host, options, cb)
    }
    restoreDns = () => { dns.lookup = orig }
    const svc = new BackendService({
      root: tmp, log: () => {},
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://rebind-model.example:' + port + '/model.gguf', file: 'model.gguf', threads: 1 }, () => {}),
      /解析到内网\/回环地址.*127\.0\.0\.1/,
    )
    assert.ok(connectSideCalls >= 1, '连接层 lookup 必须实际被调用并复核地址')
    assert.equal(hits.length, 0, '本地回环服务不得收到任何请求')
    assert.equal(fs.existsSync(path.join(tmp, 'Mods', 'GGUF', 'model.gguf')), false)
    assert.equal(svc.download && svc.download.state, 'error')
  } finally {
    restoreDns()
    if (oldTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = oldTls
    await closeSrv(srv)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R5-BACKEND-01b：downloadModel 不把重定向交给 fetch 自动跟随；下一跳私网地址在发请求前被拒', async () => {
  const tmp = tmpDir('dnp-r5-redir-')
  try {
    const calls = []
    const fakeFetch = async (url, init = {}) => {
      calls.push({ url: String(url), redirect: init.redirect })
      if (String(url).startsWith('https://public-start.example/')) {
        // 旧实现传 redirect:'follow' 并要求 fetch 自动跟到内网并返回最终 200；新实现必须看到手动 302
        if (init.redirect === 'follow') {
          const body = 'GGUF-INTERNAL-SECRET'
          return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
        }
        return new Response(null, { status: 302, headers: { location: 'https://10.0.0.7/internal-secret' } })
      }
      throw new Error('不应请求重定向目标：' + url)
    }
    const svc = new BackendService({ root: tmp, fetch: fakeFetch, log: () => {} })
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://public-start.example/start.gguf', file: 'start.gguf', threads: 1 }, () => {}),
      /拒绝访问内网|内网\/链路本地|元数据|拒绝访问/, 
    )
    assert.equal(calls.length, 1, '只应发起第一跳请求；重定向后的私网目标不得被自动跟随')
    assert.equal(calls[0].redirect, 'manual', '必须手动处理重定向以便逐跳过闸门')
    assert.equal(fs.existsSync(path.join(tmp, 'Mods', 'GGUF', 'start.gguf')), false)
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R5-BACKEND-01c：downloadModel 预检直接拒绝解析到私网的域名（不发请求）', async () => {
  const tmp = tmpDir('dnp-r5-pre-')
  try {
    const svc = new BackendService({
      root: tmp, log: () => {},
      lookup: async () => [{ address: '10.0.0.5', family: 4 }],
    })
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://private-model.example/model.gguf', file: 'model.gguf', threads: 1 }, () => {}),
      /解析到内网\/回环地址.*10\.0\.0\.5/,
    )
    assert.equal(fs.existsSync(path.join(tmp, 'Mods', 'GGUF', 'model.gguf')), false)
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R5-BACKEND-02：downloadModel 写盘流 error 不再 uncaughtException，且必须 reject 而非伪成功', async () => {
  const body = Buffer.from('GGUF-DATA-1234567890')
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(body.length) })
    res.end(body)
  })
  const port = await listen(srv)
  const root = tmpDir('dnp-r5-we-')
  try {
    // 预先用同名目录占住 .part 路径，模拟写流打开失败（EISDIR）
    const partDir = path.join(root, 'Mods', 'GGUF', 'model.gguf.part')
    fs.mkdirSync(partDir, { recursive: true })
    const svc = new BackendService({ root, allowLoopbackForTest: true, log: () => {} })
    const outcome = await Promise.race([
      svc.downloadModel({ url: 'http://127.0.0.1:' + port + '/model.gguf', file: 'model.gguf', threads: 1 }, () => {})
        .then(() => 'FULFILLED', (e) => 'REJECTED:' + String(e && e.message || e)),
      sleep(3000).then(() => 'TIMEOUT'),
    ])
    assert.match(outcome, /^REJECTED:.*(EISDIR|EPERM|EACCES|illegal operation)/)
    assert.equal(fs.existsSync(path.join(root, 'Mods', 'GGUF', 'model.gguf')), false, '写流失败后不得把 .part 目录/坏文件重命名为模型')
    assert.equal(svc.download && svc.download.state, 'error')
  } finally {
    await closeSrv(srv)
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})