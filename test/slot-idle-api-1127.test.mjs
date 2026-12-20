/** 1.9.127：POST slot/idle 装配级测试（真实 panel-api 路由 + 配置落盘 + /slots 回读） */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ORIGIN = 'http://127.0.0.1:50092'

async function bootPlugin() {
  const mod = await import(new URL('../index.js', import.meta.url).href)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-idle-api-'))
  const dataRoot = path.join(tmp, 'data')
  fs.mkdirSync(dataRoot, { recursive: true })
  let handler = null
  const disposers = []
  const scopedWebServer = {
    get: () => ({ port: 50092, getOrigin: () => ORIGIN, register: ({ handler: h }) => { handler = h; return () => { handler = null } } }),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  }
  const scopedTools = {
    get: () => ({ register: () => () => {} }),
    effect: (fn) => { const d = typeof fn === 'function' ? fn() : fn; if (typeof d === 'function') disposers.push(d); return d },
  }
  const ctx = {
    logger: null,
    llm: { registerAdapter: () => () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    inject(deps, cb) {
      if (deps.includes('webServer')) return cb(scopedWebServer)
      if (deps.includes('tools')) return cb(scopedTools)
      return undefined
    },
  }
  mod.apply(ctx, {
    configFile: path.join(tmp, 'dsh-npu.json'), dataRoot, disableAutoDetect: true, updateCheck: false,
    frontPort: 0, bindHost: '127.0.0.1', apiToken: '',
    slots: [{ id: 'main', backend: 'flm', model: 'fake-model', name: 'fake-model', enabled: true, llm: true, idleSec: 180, contextWindow: 4096 }],
    exePath: process.execPath, flmExe: process.execPath,
  })
  for (let i = 0; i < 100 && !handler; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(handler, '面板路由没有注册')
  const call = (suffix, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const chunks = []
    const req = {
      method, url: '/plugins/dsh-npu/panel/' + suffix,
      headers: { host: '127.0.0.1:50092', origin: ORIGIN, 'sec-fetch-site': 'same-origin', accept: 'application/json', ...headers },
      on() {}, destroy() {},
    }
    if (body !== undefined) {
      req.on = (event, cb) => {
        if (event === 'data') cb(Buffer.from(JSON.stringify(body)))
        if (event === 'end') cb()
        return req
      }
      req.headers['content-type'] = 'application/json'
    }
    const res = {
      statusCode: 0, headersSent: false,
      writeHead(code, hdrs) { this.statusCode = code; this.headersSent = true; this.headers = hdrs },
      end(buf) { if (buf) chunks.push(String(buf)); resolve({ status: this.statusCode, body: chunks.join('') }) },
    }
    try { handler(req, res) } catch (e) { reject(e) }
  })
  return {
    call, configFile: path.join(tmp, 'dsh-npu.json'), tmp,
    dispose() { for (const d of disposers.reverse()) { try { d() } catch {} } try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} },
  }
}

test('1.9.127 POST slot/idle：分钟→idleSec*60 落盘，/slots 回读，非法值拒绝，路由注册', async () => {
  const { ROUTES } = await import('../lib/panel-api.mjs')
  const route = ROUTES.find((r) => r.suffix === 'slot/idle')
  assert.ok(route, 'ROUTES 必须注册 slot/idle')
  assert.equal(route.key, 'setSlotIdle')
  const plugin = await bootPlugin()
  try {
    const state = JSON.parse((await plugin.call('state')).body)
    const security = { 'x-dsh-npu-csrf': state.csrfToken, 'x-dsh-npu-base-rev': String(state.rev || '') }
    const ok = await plugin.call('slot/idle', { method: 'POST', headers: security, body: { id: 'main', minutes: 12 } })
    assert.equal(ok.status, 200, ok.body)
    const json = JSON.parse(ok.body)
    assert.equal(json.ok, true)
    assert.equal(json.idleSec, 720, '12 分钟必须换算成 720 秒落盘')
    assert.equal(json.minutes, 12)
    const cfgSaved = JSON.parse(fs.readFileSync(plugin.configFile, 'utf8'))
    assert.equal(cfgSaved.slots.find((s) => s.id === 'main').idleSec, 720, '配置文件里 idleSec 应为 720')
    const slotsRes = await plugin.call('slots')
    assert.equal(slotsRes.status, 200)
    const slotRow = JSON.parse(slotsRes.body).slots.find((s) => s.id === 'main')
    assert.equal(slotRow.idleSec, 720, '/slots 必须把 idleSec 透给前端按分钟显示')

    for (const [minutes, expectStatus] of [['', 400], [1.5, 400], [-1, 400], [10081, 400], ['12abc', 400]]) {
      const bad = await plugin.call('slot/idle', { method: 'POST', headers: security, body: { id: 'main', minutes } })
      assert.equal(bad.status, expectStatus, '非法分钟 ' + JSON.stringify(minutes) + ' 应返回 ' + expectStatus + '，实际：' + bad.body)
    }
    const missing = await plugin.call('slot/idle', { method: 'POST', headers: security, body: { id: 'no-such', minutes: 5 } })
    assert.equal(missing.status, 404)
    const mon = JSON.parse(fs.readFileSync(plugin.configFile, 'utf8')).slots.find((s) => s.id === 'main').idleSec
    assert.equal(mon, 720, '非法请求不得改动已保存的 idleSec')
    const zero = await plugin.call('slot/idle', { method: 'POST', headers: security, body: { id: 'main', minutes: 0 } })
    assert.equal(zero.status, 200, zero.body)
    assert.equal(JSON.parse(zero.body).idleSec, 0, '0 分钟合法（不做 CD 等待）')
  } finally {
    plugin.dispose()
    await new Promise((r) => setTimeout(r, 300))
  }
})
