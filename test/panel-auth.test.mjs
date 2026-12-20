/**
 * P0-A / P0-D 面板请求策略回归测试。
 *
 * 覆盖 6 类用例（对应 fix-design.md §1 / §10）：
 *   1. curl 风格（无 Origin）JSON 写请求 → 200，兼容旧脚本；
 *   2. 跨站 Origin 的浏览器写请求 → 403；
 *   3. 同源 Origin：无 CSRF → 403，带正确 CSRF → 200；
 *   4. text/plain / 缺 content-type 的写请求 → 415；
 *   5. 伪造 Host（DNS rebinding）→ 403；Sec-Fetch-Site: cross-site → 403；
 *   6. confirm 路由缺 confirm → 428，带 confirm:true → 200。
 *
 * 使用 127.0.0.1 上的临时 http 服务器（端口 0），不监听外部端口、不联网、
 * 不写真实 ~/.dsh（本测试完全不落盘）。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { createPanelApi, PANEL_PREFIX } from '../lib/panel-api.mjs'
import {
  createRequestPolicy, CSRF_HEADER, REV_HEADER, SECURITY_HEADERS,
} from '../lib/request-policy.mjs'

const CONFIRM_ROUTES = ['slot/evict', 'runtime/remove', 'flm/migrate', 'startup-args/reset', 'updates/check']

const invoked = []
const handlers = {
  state: async () => ({ ok: true, slots: [], models: [] }),
  saveConfig: async (body) => { invoked.push(['saveConfig', body]); return { ok: true, saved: body } },
  config: async () => ({ ok: true, config: {} }),
  evict: async (body) => { invoked.push(['evict', body]); return { ok: true, evicted: true } },
  removeRuntime: async (body) => { invoked.push(['removeRuntime', body]); return { ok: true } },
  migrateFlm: async () => { invoked.push(['migrateFlm']); return { ok: true } },
  resetStartupArgs: async () => { invoked.push(['resetStartupArgs']); return { ok: true } },
  checkUpdates: async () => { invoked.push(['checkUpdates']); return { ok: true } },
}

let origin = ''
const policy = createRequestPolicy({
  getOrigin: () => origin,
  confirmRoutes: CONFIRM_ROUTES,
  log: () => {}, // 测试里静默拒绝日志
})
const panel = createPanelApi({ ...handlers, policy })

const server = http.createServer((req, res) => {
  panel.handleLegacy(req, res)
    .then((handled) => { if (!handled) return panel.handler(req, res) })
    .catch(() => { try { res.writeHead(500); res.end('{}') } catch { /* ignore */ } })
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const port = server.address().port
origin = `http://127.0.0.1:${port}`

after(() => new Promise((resolve) => { try { server.close(() => resolve()) } catch { resolve() } }))

/** 发一个真实 HTTP 请求（可自定义 Host 等头，fetch 不允许） */
function request({ method = 'GET', path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body))
    req.end()
  })
}

/** 假 req/res（模拟旧测试桩：没有 Host / Origin / content-type） */
function fakeCall(api, { method = 'GET', url, headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { ...headers }
    const res = {
      code: 0,
      headers: {},
      body: '',
      writeHead(c, h) { this.code = c; Object.assign(this.headers, h || {}) },
      setHeader(k, v) { this.headers[k] = v },
      end(b) { this.body = b; resolve({ status: this.code, headers: this.headers, json: safeJson(b) }) },
    }
    api.handler(req, res)
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

function sameOriginHeaders(extra = {}) {
  return { origin, 'content-type': 'application/json', [CSRF_HEADER]: policy.csrfToken, ...extra }
}

// ---------------------------------------------------------------- 基础 + 安全头

test('GET /panel/state：200 且带安全响应头', async () => {
  const r = await request({ path: `${PANEL_PREFIX}/state` })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['x-frame-options'], 'DENY')
  assert.equal(r.headers['referrer-policy'], 'no-referrer')
  assert.equal(r.headers['cache-control'], 'no-store')
})

test('csrfToken 是 32 位 hex、进程级随机且常量正确', () => {
  assert.match(policy.csrfToken, /^[0-9a-f]{32}$/)
  const other = createRequestPolicy({ getOrigin: () => origin })
  assert.match(other.csrfToken, /^[0-9a-f]{32}$/)
  assert.notEqual(other.csrfToken, policy.csrfToken)
  assert.equal(CSRF_HEADER, 'x-dsh-npu-csrf')
  assert.equal(REV_HEADER, 'x-dsh-npu-base-rev')
  assert.equal(SECURITY_HEADERS['x-content-type-options'], 'nosniff')
})

// ---------------------------------------------------------------- 1. 非浏览器脚本

test('curl 风格：无 Origin 的 JSON 写请求放行（兼容旧脚本）', async () => {
  invoked.length = 0
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { 'content-type': 'application/json' },
    body: { displayName: 'curl' },
  })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0][0], 'saveConfig')
})

// ---------------------------------------------------------------- 2. 跨站 Origin

test('浏览器跨站写请求（Origin: https://evil.example）→ 403 且不触达 handler', async () => {
  invoked.length = 0
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: { flmExe: 'C:\\Windows\\System32\\cmd.exe' },
  })
  assert.equal(r.status, 403)
  assert.equal(r.json.ok, false)
  assert.equal(typeof r.json.error.message, 'string')
  assert.equal(invoked.length, 0)
})

// ---------------------------------------------------------------- 3. 同源 + CSRF

test('同源 Origin：无 CSRF → 403；带正确 x-dsh-npu-csrf → 200', async () => {
  invoked.length = 0
  const denied = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin, 'content-type': 'application/json' },
    body: { displayName: '同源无 token' },
  })
  assert.equal(denied.status, 403)
  assert.equal(invoked.length, 0)

  const ok = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: sameOriginHeaders({ 'content-type': 'application/json; charset=utf-8' }),
    body: { displayName: '同源带 token' },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(invoked.length, 1)
})

test('错误的 CSRF token → 403', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin, 'content-type': 'application/json', [CSRF_HEADER]: 'f'.repeat(32) },
    body: { displayName: 'bad token' },
  })
  assert.equal(r.status, 403)
})

test('localhost 与 127.0.0.1 视为同源（回环别名）', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin: `http://localhost:${port}`, 'content-type': 'application/json', [CSRF_HEADER]: policy.csrfToken },
    body: { displayName: 'localhost' },
  })
  assert.equal(r.status, 200)
})

// ---------------------------------------------------------------- 4. content-type

test('text/plain 写请求 → 415', async () => {
  invoked.length = 0
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin, 'content-type': 'text/plain', [CSRF_HEADER]: policy.csrfToken },
    body: JSON.stringify({ displayName: 'form' }),
  })
  assert.equal(r.status, 415)
  assert.equal(invoked.length, 0)
})

test('浏览器写请求缺 content-type → 415', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { origin, [CSRF_HEADER]: policy.csrfToken },
    body: { displayName: 'no-ct' },
  })
  assert.equal(r.status, 415)
})

// ---------------------------------------------------------------- 5. Host / Sec-Fetch

test('伪造 Host（DNS rebinding）→ 403', async () => {
  const r = await request({
    path: `${PANEL_PREFIX}/state`,
    headers: { host: `rebind.evil.example:${port}` },
  })
  assert.equal(r.status, 403)
  assert.equal(r.json.ok, false)
})

test('Host 端口与面板 origin 不一致 → 403', async () => {
  const r = await request({
    path: `${PANEL_PREFIX}/state`,
    headers: { host: `127.0.0.1:${port + 1}` },
  })
  assert.equal(r.status, 403)
})

test('Sec-Fetch-Site: cross-site → 403', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json', [CSRF_HEADER]: policy.csrfToken },
    body: { displayName: 'cross-site' },
  })
  assert.equal(r.status, 403)
})

test('Sec-Fetch-Site: same-origin + 正确 CSRF → 200', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', [CSRF_HEADER]: policy.csrfToken },
    body: { displayName: 'sec-fetch' },
  })
  assert.equal(r.status, 200)
})

// ---------------------------------------------------------------- 6. confirm

test('confirm 路由：缺 confirm → 428；带 confirm:true → 200', async () => {
  invoked.length = 0
  const missing = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/slot/evict`,
    headers: sameOriginHeaders(),
    body: {},
  })
  assert.equal(missing.status, 428)
  assert.equal(invoked.length, 0)

  const falsy = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/slot/evict`,
    headers: sameOriginHeaders(),
    body: { confirm: 'yes' },
  })
  assert.equal(falsy.status, 428)

  const ok = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/slot/evict`,
    headers: sameOriginHeaders(),
    body: { confirm: true },
  })
  assert.equal(ok.status, 200)
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0][0], 'evict')
})

test('无 body 的 confirm 路由（空请求体）→ 428', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/runtime/remove`,
    headers: sameOriginHeaders(),
  })
  assert.equal(r.status, 428)
})

test('非 confirm 路由不需要 confirm 字段', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: sameOriginHeaders(),
    body: { displayName: 'no-confirm-needed' },
  })
  assert.equal(r.status, 200)
})

// ---------------------------------------------------------------- 7. 非法 JSON / 旧路径

test('非法 JSON 体 → 400（不是按空 body 继续执行）', async () => {
  const r = await request({
    method: 'POST',
    path: `${PANEL_PREFIX}/config`,
    headers: { 'content-type': 'application/json' },
    body: 'not-json{{',
  })
  assert.equal(r.status, 400)
})

test('旧 /npu/* 兼容：无 Origin、无 CSRF 的写请求仍放行（不强制 confirm）', async () => {
  invoked.length = 0
  const cfg = await request({
    method: 'POST',
    path: '/npu/config',
    headers: { 'content-type': 'application/json' },
    body: { displayName: 'legacy' },
  })
  assert.equal(cfg.status, 200)
  assert.equal(invoked[0][0], 'saveConfig')

  const evict = await request({
    method: 'POST',
    path: '/npu/slot/evict',
    headers: { 'content-type': 'application/json' },
    body: {},
  })
  assert.equal(evict.status, 200)
  assert.equal(invoked[1][0], 'evict')
})

// ---------------------------------------------------------------- 8. 兼容旧测试桩

test('旧测试桩（无 Host/Origin/CT）走兼容路径：GET state / POST config 均 200', async () => {
  const api = createPanelApi({ ...handlers, policy })
  const st = await fakeCall(api, { method: 'GET', url: `${PANEL_PREFIX}/state` })
  assert.equal(st.status, 200)
  const cfg = await fakeCall(api, { method: 'POST', url: `${PANEL_PREFIX}/config`, body: { displayName: 'stub' } })
  assert.equal(cfg.status, 200)
  assert.equal(st.headers['x-content-type-options'], 'nosniff')
})

test('非面板路径不再兜底成 state（PA-15）', async () => {
  const api = createPanelApi({ ...handlers, policy })
  const r = await fakeCall(api, { method: 'GET', url: '/plugins/other' })
  assert.equal(r.status, 404)
})

test('缺少 Host 的浏览器请求 → 403（只有非浏览器单测桩可省略 Host）', () => {
  const p = createRequestPolicy({ getOrigin: () => origin })
  const r = p.check({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } }, { suffix: 'state', method: 'GET', isPanel: true })
  assert.equal(r.ok, false)
  assert.equal(r.status, 403)
})

test('getOrigin 未就绪时 fail-closed：浏览器写 403，非浏览器脚本仍放行', () => {
  const p = createRequestPolicy({ getOrigin: () => { throw new Error('port not bound') } })
  const browser = p.check({
    method: 'POST',
    headers: {
      host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234',
      'content-type': 'application/json', [CSRF_HEADER]: p.csrfToken,
    },
  }, { suffix: 'config', method: 'POST', isPanel: true, body: {} })
  assert.equal(browser.ok, false)
  assert.equal(browser.status, 403)
  const script = p.check({
    method: 'POST',
    headers: { host: '127.0.0.1:1234', 'content-type': 'application/json' },
  }, { suffix: 'config', method: 'POST', isPanel: true, body: {} })
  assert.equal(script.ok, true)
})

test('未接 policy 时 requireConfirm 仍拦空 body（panel-api 兜底）', async () => {
  const calls = []
  const api = createPanelApi({
    requireConfirm: ['slot/evict'],
    evict: async (body) => { calls.push(body); return { ok: true } },
  })
  const noBody = await fakeCall(api, { method: 'POST', url: `${PANEL_PREFIX}/slot/evict` })
  assert.equal(noBody.status, 428)
  assert.equal(calls.length, 0)
  const ok = await fakeCall(api, {
    method: 'POST', url: `${PANEL_PREFIX}/slot/evict`, body: { confirm: true },
  })
  assert.equal(ok.status, 200)
  assert.equal(calls.length, 1)
})
