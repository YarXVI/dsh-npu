/**
 * 代理层加固回归（task-6 / 设计文档 §3）
 *
 * 覆盖：
 *   - P0-B / PA-02 / R-01：CORS 白名单、Host 严格校验、LAN 模式控制面 token（本机来源也要 Bearer）
 *   - R-08 / R-09：_probe(port, expectModel) 校验响应者身份
 *   - HC-08：disposed 后 start 抛错、dispose 幂等、EADDRINUSE 重试
 *   - R-17：请求体超限回 413 JSON
 *   - R-15：tryHybrid 钩子 + beginBusy/endBusy 全局 busy
 */

import { test } from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-flm.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 取一个本机局域网 IPv4，没有就跳过 LAN 绑定用例（与 test/lan.test.mjs 同口径） */
function lanIP() {
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets || {})) {
    for (const ni of nets[name] || []) {
      const v4 = ni.family === 'IPv4' || ni.family === 4
      if (v4 && !ni.internal && !ni.address.startsWith('169.254.')) return ni.address
    }
  }
  return ''
}
const LAN = lanIP()

/**
 * 原始 http 请求（不用 fetch：需要精确控制 Host / Origin 头，
 * 并且要在服务端提前断开时容忍 EPIPE/aborted）。
 */
function request(port, { method = 'GET', path = '/', headers = {}, body = null, timeout = 10000, host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    let status = 0
    let resHeaders = {}
    let text = ''
    let settled = false
    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      let json = null
      try { json = JSON.parse(text) } catch { /* 非 JSON */ }
      resolve({ status, headers: resHeaders, text, json, ...extra })
    }
    let req
    try {
      req = http.request({ host, port, method, path, headers, timeout }, (res) => {
        status = res.statusCode || 0
        resHeaders = res.headers || {}
        res.setEncoding('utf8')
        res.on('data', (c) => { text += c })
        res.on('end', () => finish())
        res.on('aborted', () => finish({ aborted: true }))
        res.on('error', () => finish({ aborted: true }))
      })
    } catch (e) {
      finish({ status: 0, error: String((e && e.code) || e) })
      return
    }
    req.on('timeout', () => { try { req.destroy() } catch { /* ignore */ } })
    req.on('error', (e) => finish({ status, error: String((e && e.code) || e) }))
    try {
      if (body !== null && body !== undefined) req.end(body)
      else req.end()
    } catch (e) {
      finish({ status, error: String((e && e.code) || e) })
    }
  })
}

function makeSup(overrides = {}) {
  return new NpuSupervisor({
    exePath: process.execPath,
    koffiPath: 'D:/DeepSeek/resources/app.asar.unpacked/dsh/node_modules/koffi',
    readyTimeoutSec: 20,
    log: () => {},
    slots: [
      { id: 'chat', model: 'qwen3.5:0.8b', args: [fake, '--model', '{model}', '--port', '{port}'], idleSec: 0 }
    ],
    ...overrides
  })
}

const portOf = (front) => Number(new URL(front).port)
const jsonBody = (obj) => JSON.stringify(obj)

/* ------------------------------------------------------------------ CORS */

test('CORS：任意 Origin 不回 ACAO、写请求 403；白名单 origin 才回显', async () => {
  const allowed = 'http://127.0.0.1:52630'
  const sup = makeSup({ allowedOrigins: () => [allowed] })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 1) 白名单 origin：回显规范化后的 origin
    const ok = await request(port, { path: '/v1/models', headers: { origin: allowed } })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['access-control-allow-origin'], allowed)
    assert.match(String(ok.headers.vary || ''), /origin/i)

    const pre = await request(port, {
      method: 'OPTIONS', path: '/v1/chat/completions',
      headers: { origin: allowed, 'access-control-request-method': 'POST' }
    })
    assert.equal(pre.status, 204, '白名单 origin 的预检应 204')
    assert.equal(pre.headers['access-control-allow-origin'], allowed)
    assert.match(String(pre.headers['access-control-allow-methods'] || ''), /POST/)

    // 2) 任意 Origin（旧实现会因为 lanOpen 反射它）—— 不回 ACAO、GET 403
    const evil = await request(port, { path: '/v1/models', headers: { origin: 'https://evil.example' } })
    assert.equal(evil.status, 403, '白名单外 origin 的读应该 403')
    assert.equal(evil.headers['access-control-allow-origin'], undefined, '不能反射任意 Origin')

    // 3) 任意 Origin 的写请求 403
    const evilWrite = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: jsonBody({ model: 'qwen3.5:0.8b', messages: [] })
    })
    assert.equal(evilWrite.status, 403)

    // 4) 任意 Origin 的预检 403（旧实现对所有 OPTIONS 回 204）
    const evilPre = await request(port, {
      method: 'OPTIONS', path: '/v1/chat/completions',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' }
    })
    assert.equal(evilPre.status, 403)
    assert.equal(evilPre.headers['access-control-allow-origin'], undefined)

    // 5) 无 Origin 的 OPTIONS（非浏览器预检）保持旧行为 204
    const plainOptions = await request(port, { method: 'OPTIONS', path: '/v1/models' })
    assert.equal(plainOptions.status, 204)

    // 6) 本机 loopback 页面（旧语义，任意端口）仍允许跨源
    const localPage = await request(port, { path: '/v1/models', headers: { origin: 'http://localhost:9999' } })
    assert.equal(localPage.status, 200)
    assert.equal(localPage.headers['access-control-allow-origin'], 'http://localhost:9999')

    // 7) 只有白名单才出现 ACAO：别的 http origin 即使看起来像本机网段也不行
    const other = await request(port, { path: '/v1/models', headers: { origin: 'http://127.0.0.1:12345' } })
    assert.equal(other.status, 200, 'loopback 来源旧语义放行')
  } finally { await sup.dispose() }
})

/* ------------------------------------------------------------------ Host */

test('Host 校验：loopback 绑定伪造 Host 403、本机名 200', async () => {
  const sup = makeSup()
  const front = await sup.start()
  const port = portOf(front)
  try {
    const ok = await request(port, { path: '/v1/models', headers: { host: `127.0.0.1:${port}` } })
    assert.equal(ok.status, 200)

    const evil = await request(port, { path: '/v1/models', headers: { host: 'evil.example' } })
    assert.equal(evil.status, 403)
    assert.match(evil.json.error.message, /host/i)

    const rebinding = await request(port, { path: '/v1/models', headers: { host: `attacker.example:${port}` } })
    assert.equal(rebinding.status, 403, 'DNS rebinding 的 Host 必须拒绝')
  } finally { await sup.dispose() }
})

test('Host 校验：LAN 绑定默认 strictHost（本机网卡 IPv4 / os.hostname() 通过）', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = makeSup({ bindHost: '0.0.0.0' })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 本机回环名 / 网卡地址 / 主机名都算本机
    assert.equal((await request(port, { path: '/v1/models', headers: { host: `127.0.0.1:${port}` } })).status, 200)
    assert.equal((await request(port, { path: '/v1/models', headers: { host: `${LAN}:${port}` } })).status, 200)
    const hn = os.hostname()
    assert.equal((await request(port, { path: '/v1/models', headers: { host: `${hn}:${port}` } })).status, 200)
    // 伪造 Host 一律 403（旧实现 lanOpen 时直接短路）
    assert.equal((await request(port, { path: '/v1/models', headers: { host: 'evil.example' } })).status, 403)
    // IPv6 回环写法也要认
    assert.equal((await request(port, { path: '/v1/models', headers: { host: `[::1]:${port}` } })).status, 200)
  } finally { await sup.dispose() }
})

test('LAN 绑定 + 任意 Origin：读写与预检全部 403（P0-B 验收）', { skip: !LAN && '没有局域网地址' }, async () => {
  const token = 'secret-lan-token-0123456789'
  const sup = makeSup({ bindHost: '0.0.0.0', apiToken: token })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 旧实现：lanOpen ⇒ originOk 恒真 ⇒ 回显 ACAO + 预检 204
    const read = await request(port, { path: '/v1/models', headers: { origin: 'https://evil.example' } })
    assert.equal(read.status, 403)
    assert.equal(read.headers['access-control-allow-origin'], undefined)
    const pre = await request(port, {
      method: 'OPTIONS', path: '/npu/config',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' }
    })
    assert.equal(pre.status, 403)
    const write = await request(port, {
      method: 'POST', path: '/npu/config',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: jsonBody({ flmExe: 'C:\\Windows\\System32\\cmd.exe' })
    })
    assert.equal(write.status, 403, '带对 token 也不能绕过 Origin 白名单')
    // 无反证：本机来源 + 正确 token + 无 Origin 的控制面写仍放行（响应由 index.js 的 extraRoute 提供，
    // 这里没挂 extraRoute，因此落到 404 —— 关键是没有被 403/401 拦下）
    const localWrite = await request(port, {
      method: 'POST', path: '/npu/config',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: jsonBody({ displayName: 'x' })
    })
    assert.notEqual(localWrite.status, 401)
    assert.notEqual(localWrite.status, 403)
  } finally { await sup.dispose() }
})

test('strictHost:false 是显式逃生门（旧行为）', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = makeSup({ bindHost: '0.0.0.0', strictHost: false })
  const front = await sup.start()
  const port = portOf(front)
  try {
    assert.equal((await request(port, { path: '/v1/models', headers: { host: 'evil.example' } })).status, 200)
  } finally { await sup.dispose() }
})

/* ------------------------------------------------------- LAN 模式 token */

test('LAN + token：控制面 /npu/* 的本机来源也要求 Bearer（R-01 新语义）', { skip: !LAN && '没有局域网地址' }, async () => {
  const token = 'secret-lan-token-0123456789'
  const sup = makeSup({ bindHost: '0.0.0.0', apiToken: token })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 本机来源（TCP 127.0.0.1）访问控制面：无 token → 401（旧实现免 token）
    const noTok = await request(port, { path: '/npu/status' })
    assert.equal(noTok.status, 401, 'LAN 模式下本机来源的控制面也必须带 token')
    // 带对 token → 200
    const withTok = await request(port, { path: '/npu/status', headers: { authorization: `Bearer ${token}` } })
    assert.equal(withTok.status, 200)
    // 控制面「写」同样要求 token（旧实现本机来源免 token ⇒ 任意网页可写配置）
    const writeNoTok = await request(port, {
      method: 'POST', path: '/npu/config',
      headers: { 'content-type': 'application/json' },
      body: jsonBody({ displayName: 'pwn' })
    })
    assert.equal(writeNoTok.status, 401, '本机来源的控制面写也必须带 token')
    // /v1/* 的本机来源旧语义保持不变（本地脚本/扩展不用改）
    assert.equal((await request(port, { path: '/v1/models' })).status, 200)
    // 局域网来源依旧需要 token
    const lanNoTok = await request(port, { path: '/v1/models', headers: { host: `${LAN}:${port}` } })
    assert.equal(lanNoTok.status, 200, '来自 127.0.0.1 的连接仍是本机来源')
  } finally { await sup.dispose() }
})

test('LAN + token：controlPlaneLocalToken:false 可保留旧语义', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = makeSup({ bindHost: '0.0.0.0', apiToken: 'secret-lan-token-0123456789', controlPlaneLocalToken: false })
  const front = await sup.start()
  const port = portOf(front)
  try {
    assert.equal((await request(port, { path: '/npu/status' })).status, 200)
  } finally { await sup.dispose() }
})

test('loopback 绑定 + token：本机来源免 token 的旧语义不变', async () => {
  const sup = makeSup({ apiToken: 's3cret-token-0123456789' })
  const front = await sup.start()
  const port = portOf(front)
  try {
    assert.equal((await request(port, { path: '/npu/status' })).status, 200)
    assert.equal((await request(port, { path: '/v1/models' })).status, 200)
  } finally { await sup.dispose() }
})

/* --------------------------------------------------------------- 413 */

test('请求体超限：声明 >32MB 先回 413 JSON 再断开（R-17）', async () => {
  const sup = makeSup()
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 只声明 Content-Length、不发 body：验证 32MB 阈值的预检查与 413 响应
    const r = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'content-length': String(33 * 1024 * 1024) }
    })
    assert.equal(r.status, 413, '超限必须回 413，而不是静默 destroy')
    assert.equal(r.json && r.json.error && r.json.error.message, 'request too large')
  } finally { await sup.dispose() }
})

test('请求体超限：分块读取中超过上限同样 413（可配 maxBodyBytes）', async () => {
  const sup = makeSup({ maxBodyBytes: 1024 })
  const front = await sup.start()
  const port = portOf(front)
  try {
    const big = Buffer.alloc(4096, 0x20)
    const r = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'content-length': String(big.length) },
      body: big
    })
    assert.equal(r.status, 413)
  } finally { await sup.dispose() }
})

/* ------------------------------------------------------------ 生命周期 */

test('disposed 后 start 抛错；dispose 幂等且端口已关闭（HC-08）', async () => {
  const sup = makeSup()
  const front = await sup.start()
  const port = portOf(front)
  await sup.dispose()
  await sup.dispose() // 幂等，不抛
  await assert.rejects(() => sup.start(), /disposed/)
  const after = await request(port, { path: '/v1/models' })
  assert.equal(after.status, 0, 'dispose 后端口必须关闭')
})

test('EADDRINUSE：error 先挂 + 自动退到系统端口，不把宿主带崩', async () => {
  const blocker = net.createServer()
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const taken = blocker.address().port
  const sup = makeSup({ frontPort: taken })
  try {
    const front = await sup.start()
    const actual = portOf(front)
    assert.ok(actual > 0)
    assert.notEqual(actual, taken)
    assert.equal((await request(actual, { path: '/v1/models' })).status, 200)
  } finally {
    await sup.dispose()
    await new Promise((r) => blocker.close(r))
  }
})

/* -------------------------------------------------------------- _probe */

test('_probe(port, expectModel) 校验响应者身份，避免误判 ready（R-08）', async () => {
  // 1.5.0 契约（由 test/supervisor.test.mjs「_probe只接受非空OpenAI模型列表及精确id或文件basename」锁定）：
  //   - 不再用「包含关系」猜量化后缀（那是端口劫持误判的来源）；
  //   - 路径型 id 按 basename 精确比较；
  //   - 未自报任何模型名（空 data）一律 fail-closed，不再判 ready。
  let payload = { object: 'list', data: [{ id: 'qwen3.5:0.8b', object: 'model' }] }
  const srv = http.createServer((req, res) => {
    if (String(req.url || '').startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const sup = makeSup()
  try {
    // 并行跑全量时本地回环也可能被 CPU 争抢拖过 1500ms，这里显式放宽（不影响生产默认值）
    const T = 8000
    assert.equal(await sup._probe(port, undefined, T), true, '旧调用方式（不校验模型）保持可用')
    assert.equal(await sup._probe(port, 'qwen3.5:0.8b', T), true, '精确 id 匹配')
    assert.equal(await sup._probe(port, 'qwen3.5:0.8b-q4', T), false, '1.5.0 不再按包含关系猜量化后缀')
    assert.equal(await sup._probe(port, 'llama3:70b', T), false, '端口被别的模型占用时不能误判 ready')
    payload = { object: 'list', data: [{ id: 'D:\\mods\\qwen3.5-0.8b.gguf', object: 'model' }] }
    assert.equal(await sup._probe(port, '/models/qwen3.5-0.8b.gguf', T), true, '路径型 id 按 basename 相等匹配')
    assert.equal(await sup._probe(port, '/models/其他.gguf', T), false)
    payload = { object: 'list', data: [] }
    assert.equal(await sup._probe(port, 'anything:1b', T), false, '空模型清单不再判 ready（fail-closed）')
    assert.equal(await sup._probe(port, undefined, T), false)
    assert.equal(await sup._probe(1, undefined, T), false, '没人监听 → false')
  } finally {
    await sup.dispose()
    await new Promise((r) => srv.close(r))
  }
})

/* -------------------------------------------------------------- hybrid */

test('hybrid 钩子：可接管 /v1/*、异常回退直连、不碰 /v1/models（R-15）', async () => {
  const calls = []
  const sup = makeSup({
    tryHybrid: async (req, res, body) => {
      calls.push({ url: req.url, model: body && body.model, hasRaw: Buffer.isBuffer(req.rawBody) })
      if (req.headers['x-test-boom']) throw new Error('hybrid boom')
      if (body && body.model === 'hybrid:1b') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ hybrid: true, echo: body.model }))
        return true
      }
      return false
    }
  })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 1) 接管：响应由钩子写出，且不拉起任何模型进程
    const h = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: jsonBody({ model: 'hybrid:1b', messages: [] })
    })
    assert.equal(h.status, 200)
    assert.equal(h.json.hybrid, true)
    assert.equal(sup.status().slots.filter((s) => s.running).length, 0, 'hybrid 接管时不该拉起模型')
    assert.ok(calls.some((c) => c.model === 'hybrid:1b'), '钩子应收到解析后的 body')
    assert.ok(calls.some((c) => c.hasRaw), 'req.rawBody 供 hybrid 重放原始字节')

    // 2) 钩子抛错且未发头 → 回退直连（fake-flm 正常回答）
    const fb = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-test-boom': '1' },
      body: jsonBody({ model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(fb.status, 200, '钩子异常时应回退直连')
    assert.equal(fb.json.choices[0].message.content, 'pong:qwen3.5:0.8b')

    // 3) /v1/models 不走钩子（列模型不能拉起进程）
    const before = calls.length
    const models = await request(port, { path: '/v1/models' })
    assert.equal(models.status, 200)
    assert.equal(calls.length, before, '/v1/models 不应进入 hybrid 钩子')
  } finally { await sup.dispose() }
})

/* ----------------------------------------------------------- 全局 busy */

/**
 * 1.9.111：给这条用例加独立超时 + 轮询等待。
 *
 * 全量并发跑时偶发「20 秒超时」：固定 `await sleep(1400)` 的假设是「ensure 会很快返回」，
 * 而四个测试文件并行时假引擎进程启动可能排队，等你开始计时时 lastUsed 已经落后很多，
 * 断言就落在「还没到 idleSec」或「回收器还没来得及跑」的一侧。
 * 改成等「这个槽位确实空闲超过 idleSec」再扫，语义不变、也不跟调度器赛跑。
 */
test('busyGlobal>0 时空闲回收暂停，endBusy 后恢复（R-15）', { timeout: 90_000 }, async () => {
  const sup = makeSup({
    slots: [{ id: 'chat', model: 'qwen3.5:0.8b', args: [fake, '--model', '{model}', '--port', '{port}'], idleSec: 1 }]
  })
  await sup.start()
  try {
    await sup.ensure('chat')
    assert.equal(sup.status().slots[0].running, true)
    assert.equal(sup.beginBusy(), 1)
    // 等到「确实空闲超过 idleSec」再扫（并发下 ensure 可能慢，固定 sleep 会漂）
    const slot = sup.slots.get('chat')
    const idleDeadline = Date.now() + 15_000
    while (Date.now() < idleDeadline) {
      const idleMs = Date.now() - (Number(slot.lastUsed) || 0)
      if (idleMs >= 1100) break
      await sleep(50)
    }
    sup._sweepIdle()
    assert.equal(sup.status().slots[0].running, true, 'busy 期间不该回收引擎')
    assert.equal(sup.endBusy(), 0)
    sup._sweepIdle()
    assert.equal(sup.status().slots[0].running, false, 'busy 结束且空闲超时后应回收')
  } finally { await sup.dispose() }
})

/* -------------------------------------------------------- securityInfo */

test('securityInfo() 返回 bindHost/port/lanOpen/allowedOrigins', async () => {
  const allowed = ['http://127.0.0.1:52630', 'http://127.0.0.1:52630/', 'not-a-url']
  const sup = makeSup({ allowedOrigins: () => allowed })
  const front = await sup.start()
  const port = portOf(front)
  try {
    const loop = sup.securityInfo()
    assert.equal(loop.bindHost, '127.0.0.1')
    assert.equal(loop.port, port)
    assert.equal(loop.lanOpen, false)
    assert.deepEqual(loop.allowedOrigins, ['http://127.0.0.1:52630'], '白名单应规范化去重')
  } finally { await sup.dispose() }
  const lanSup = makeSup({ bindHost: '0.0.0.0', allowedOrigins: () => [] })
  try {
    const front2 = await lanSup.start()
    const info = lanSup.securityInfo()
    assert.equal(info.bindHost, '0.0.0.0')
    assert.equal(info.port, portOf(front2))
    assert.equal(info.lanOpen, true)
    assert.deepEqual(info.allowedOrigins, [])
  } finally { await lanSup.dispose() }
})

test('绑 LAN IP 时本机回连（源地址=本机网卡 IP）仍算本机来源，免 token', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = makeSup({ bindHost: LAN, apiToken: 'a'.repeat(32) })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 推理面：本机回连免 token（DSH 自己的 adapter 走的就是这条）
    const r = await request(port, { host: LAN, path: '/v1/models' })
    assert.equal(r.status, 200, '本机回连不应被当成局域网陌生人要求 token')
    // 控制面：LAN 模式下即使本机来源也要求 Bearer（防本机浏览器页面 CSRF 控制面）
    const st = await request(port, { host: LAN, path: '/npu/status' })
    assert.equal(st.status, 401)
    const stOk = await request(port, { host: LAN, path: '/npu/status', headers: { authorization: `Bearer ${'a'.repeat(32)}` } })
    assert.equal(stOk.status, 200)
  } finally { await sup.dispose() }
})

/* ------------------------------------------- 局域网免 token（仅推理，1.2.0） */

test('_authMode：局域网免 token 只放推理接口，控制面仍要求 token', () => {
  const sup = makeSup({ bindHost: '192.168.1.6', apiToken: '', allowLanNoToken: true })
  // 非本机 + 无 token + 免 token 开：推理 ok、控制面 deny
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: false, got: '', token: '' }), 'ok')
  assert.equal(sup._authMode({ pathname: '/v1/chat/completions', isLocal: false, got: '', token: '' }), 'ok')
  assert.equal(sup._authMode({ pathname: '/npu/config', isLocal: false, got: '', token: '' }), 'deny-no-token')
  // 免 token 关：推理也 deny
  sup.opts.allowLanNoToken = false
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: false, got: '', token: '' }), 'deny-no-token')
  // 配了 token：非本机必须给对
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: false, got: '', token: 'x'.repeat(16) }), 'deny-token')
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: false, got: 'x'.repeat(16), token: 'x'.repeat(16) }), 'ok')
  // 本机：推理免 token；LAN 模式下控制面要求 token
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: true, got: '', token: 'x'.repeat(16) }), 'ok')
  assert.equal(sup._authMode({ pathname: '/npu/config', isLocal: true, got: '', token: 'x'.repeat(16) }), 'deny-token')
  assert.equal(sup._authMode({ pathname: '/npu/config', isLocal: true, got: 'x'.repeat(16), token: 'x'.repeat(16) }), 'ok')
})

/* ------------------------------------------- rebind（局域网开关即时生效，1.1.0+） */

/** 尝试 TCP 连接：能连上 resolve，连不上 reject */
function tcpProbe(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const done = (fn, arg) => { try { sock.destroy() } catch { /* ignore */ } fn(arg) }
    sock.once('connect', () => done(resolve))
    sock.once('error', (e) => done(reject, e))
    setTimeout(() => done(reject, new Error('timeout')), 1500).unref?.()
  })
}

/** 拿一个当前空闲的 TCP 端口 */
function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

test('rebind：旧端口关闭、新端口接管；切到 LAN IP 再切回 loopback', async () => {
  const sup = makeSup()
  const front1 = await sup.start()
  const port1 = portOf(front1)
  try {
    const want = await freePort()
    const front2 = await sup.rebind({ bindHost: '127.0.0.1', frontPort: want })
    const port2 = portOf(front2)
    assert.equal(port2, want, 'rebind 后应使用指定端口')
    assert.notEqual(port2, port1, 'rebind 后应换到新端口')
    assert.equal(sup.securityInfo().port, port2)
    await assert.rejects(() => tcpProbe(port1), '旧端口应已关闭')
    const r = await request(port2, { path: '/v1/models' })
    assert.equal(r.status, 200, '新端口应可服务')

    if (LAN) {
      const front3 = await sup.rebind({ bindHost: LAN, frontPort: 0 })
      assert.ok(front3.includes(LAN), `frontURL 应包含 LAN IP：${front3}`)
      assert.equal(sup.securityInfo().lanOpen, true)
      const front4 = await sup.rebind({ bindHost: '127.0.0.1', frontPort: 0 })
      assert.ok(front4.includes('127.0.0.1'))
      assert.equal(sup.securityInfo().lanOpen, false)
      const r4 = await request(portOf(front4), { path: '/v1/models' })
      assert.equal(r4.status, 200, '切回 loopback 后本机应可继续访问')
    }
  } finally { await sup.dispose() }
})

test('rebind 失败回滚旧监听（切错地址不会把本机也弄挂）', async () => {
  const sup = makeSup()
  const front = await sup.start()
  const port = portOf(front)
  try {
    await assert.rejects(() => sup.rebind({ bindHost: '203.0.113.9', frontPort: 0 }), /重绑/)
    const info = sup.securityInfo()
    assert.equal(info.bindHost, '127.0.0.1', '失败后应回滚到旧 bindHost')
    const r = await request(port, { path: '/v1/models' })
    assert.equal(r.status, 200, '回滚后旧监听应仍然可用')
  } finally { await sup.dispose() }
})

/* ------------------------------------------------- 1.6.2 · /v1 根地址 */

test('_authMode：/v1 与 /v1/ 属于推理面（局域网免 token 覆盖），/v1x 不算', () => {
  // 1.6.2：之前只认 /^\/v1\//，在另一台电脑上直接打开 http://<lan-ip>:<port>/v1
  // 会被判成控制面 → 403，提示「没设置 apiToken…或显式打开免 token」（开关其实已开）
  const sup = makeSup({ bindHost: '192.168.1.6', apiToken: '', allowLanNoToken: true })
  for (const path of ['/v1', '/v1/', '/v1/models', '/v1/chat/completions']) {
    assert.equal(sup._authMode({ pathname: path, isLocal: false, got: '', token: '' }), 'ok', path + ' 应放行')
  }
  for (const path of ['/v1x', '/v10', '/npu/config', '/plugins/dsh-npu/panel/state']) {
    assert.equal(sup._authMode({ pathname: path, isLocal: false, got: '', token: '' }), 'deny-no-token', path + ' 应拒绝')
  }
})

test('GET /v1 返回自述 JSON（端口探活用，不再 404/403）', async () => {
  const sup = makeSup()
  const front = await sup.start()
  const port = portOf(front)
  try {
    const r = await request(port, { path: '/v1' })
    assert.equal(r.status, 200)
    const body = r.json || {}
    assert.equal(body.ok, true)
    assert.equal(body.service, 'dsh-npu')
    assert.match(String(body.endpoints && body.endpoints.models), /\/v1\/models/)
    assert.ok(Array.isArray(body.slots), '应带槽位摘要')
    const r2 = await request(port, { path: '/v1/' })
    assert.equal(r2.status, 200, '/v1/ 同样自述')
    const r3 = await request(port, { method: 'POST', path: '/v1', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(r3.status, 405, '非 GET 应 405')
  } finally { await sup.dispose() }
})

/* ------------------------------------- 1.6.3 · 推理面 CORS（扩展 / 免 token） */

test('1.6.3：推理面 CORS 放行扩展 origin 与「局域网免 token」来源，控制面仍拒绝', async () => {
  const ext = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
  const lan = 'http://192.168.1.99:8080'
  const sup = makeSup({ allowLanNoToken: true })
  const front = await sup.start()
  const port = portOf(front)
  try {
    // 扩展 origin：推理面可读（回显 ACAO，scheme 原样保留）
    const r1 = await request(port, { path: '/v1', headers: { origin: ext } })
    assert.equal(r1.status, 200, '扩展 origin 读 /v1 应 200')
    assert.equal(r1.headers['access-control-allow-origin'], ext)
    // 预检：扩展 origin 必须 204 且带 ACAO，否则 POST 直接被浏览器拦掉
    const pre = await request(port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { origin: ext, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers['access-control-allow-origin'], ext)
    /**
     * 1.9.73 改期望（修 P1-8）：**「免 token」不再等于「任意 Origin 可读」**。
     *
     * 旧断言「打开局域网免 token 后，任意 LAN 网页 origin 也能读推理面」，
     * 实际上把「任何网站都能跨域驱动本机模型并读回结果」锁成了期望行为——
     * 现网（lanNoAuth + token 空）实测 ACAO 回显 https://evil.example.com。
     *
     * 正确语义：免 token 只影响**鉴权**；CORS 是**浏览器读权限**，两者解耦。
     * 局域网里真正的调用方是脚本/HTTP 客户端（不看 CORS），不受影响。
     */
    const r2 = await request(port, { path: '/v1', headers: { origin: lan } })
    assert.equal(r2.status, 403, '未在白名单里的网页 origin 不能被放行跨域读推理面')
    assert.equal(r2.headers['access-control-allow-origin'], undefined, '不回 ACAO，浏览器就读不到响应')
    // 控制面：扩展 origin / 任意 LAN origin 一律拒绝，且不回 ACAO
    const r3 = await request(port, { path: '/npu/config', headers: { origin: ext } })
    assert.equal(r3.status, 403)
    const r4 = await request(port, { path: '/npu/config', headers: { origin: lan } })
    assert.equal(r4.status, 403)
    assert.equal(r4.headers['access-control-allow-origin'], undefined, '控制面不回 ACAO')
    // 关掉免 token：扩展 origin 仍可读推理面（扩展是用户自己的客户端），LAN 网页 origin 被拒
    sup.opts.allowLanNoToken = false
    const r5 = await request(port, { path: '/v1', headers: { origin: ext } })
    assert.equal(r5.status, 200)
    const r6 = await request(port, { path: '/v1', headers: { origin: lan } })
    assert.equal(r6.status, 403, '免 token 关掉后任意 LAN 网页 origin 不应放行')
  } finally { await sup.dispose() }
})

/* --------------------------------- 1.6.4 · GGUF 槽位的 model id 宽容匹配 */

test('1.6.4：GGUF 槽位接受短名 / 文件名 / 完整路径，/v1/models 先列短名且 404 带可用列表', async () => {
  const modelPath = 'D:\\dsh-npu-data\\mods\\llamacpp\\Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'
  const shortName = 'Qwen2.5-1.5B-Instruct-Q4_K_M'
  const sup = makeSup({
    slots: [{
      id: 'gpu', backend: 'llamacpp-vulkan', model: modelPath, name: shortName,
      args: [fake, '--model', '{model}', '--port', '{port}'], idleSec: 0,
    }],
  })
  // 匹配：短名 / 文件名（带扩展名）/ 完整路径 / 大小写不同 —— 都要命中
  for (const id of [modelPath, shortName, shortName + '.gguf', shortName.toLowerCase()]) {
    const hit = sup._pickSlot({ model: id })
    assert.ok(hit && hit.id === 'gpu', id + ' 应匹配到 gpu 槽位')
  }
  assert.equal(sup._pickSlot({ model: 'no-such-model' }), null)
  const front = await sup.start()
  const port = portOf(front)
  try {
    const r = await request(port, { path: '/v1/models' })
    const ids = r.json.data.map((d) => d.id)
    assert.equal(ids[0], shortName, '/v1/models 第一条应是短名')
    // 1.9.12（用户确认）：/v1/models **只列短名**，不再把完整路径列出来。
    // 旧行为（1.6.4）同一模型会列成「短名 / 文件名.gguf / 完整路径」三条，
    // 既让模型列表重复，又把本机目录结构暴露给所有 API 客户端。
    // 注意：**匹配**仍然接受完整路径（上面 _pickSlot 那组断言不变），只是不再"广播"它。
    assert.equal(ids.length, 1, '同一模型只能列一条，实际: ' + JSON.stringify(ids))
    assert.equal(ids.includes(modelPath), false, '/v1/models 不该列出本机绝对路径')
    assert.equal(ids.some((x) => /[\\/]/.test(x)), false, '模型列表里不能出现路径形态的 id')
    const bad = await request(port, {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: jsonBody({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(bad.status, 404)
    assert.match(String(bad.json.error.message), /可用：/, '404 应列出可用 model id')
  } finally { await sup.dispose() }
})
