/**
 * 装配级：OGA 一键部署在真实 index.js + 真实 panel-api 路由下的接线回归。
 *
 * 覆盖的是「Lead 把引擎接到插件里接对了没」，不重复引擎单测：
 *   - GET state 必须带 ogaSetup 快照（面板红框的进度面板靠它，随 3 秒轮询刷新）
 *   - GET oga/setup 直接可用（同一份快照）
 *   - POST oga/setup/start 没有 confirm 时 428，且**不会**真的开始部署
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ORIGIN = 'http://127.0.0.1:50091'

async function bootPlugin() {
  const mod = await import(new URL('../index.js', import.meta.url).href)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-oga-boot-'))
  const dataRoot = path.join(tmp, 'data')
  fs.mkdirSync(dataRoot, { recursive: true })

  let handler = null
  const disposers = []
  const scopedWebServer = {
    get: () => ({
      port: 50091,
      getOrigin: () => ORIGIN,
      register: ({ handler: h }) => { handler = h; return () => { handler = null } },
    }),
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
    configFile: path.join(tmp, 'dsh-npu.json'),
    dataRoot,
    disableAutoDetect: true,
    updateCheck: false,
    frontPort: 0,
    bindHost: '127.0.0.1',
    apiToken: '',
    slots: [{ id: 'main', backend: 'flm', model: 'fake-model', name: 'fake-model', enabled: true, llm: true, idleSec: 0 }],
    exePath: process.execPath,
    flmExe: process.execPath,
  })
  for (let i = 0; i < 80 && !handler; i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(handler, '面板路由没有注册（apply 失败）')

  const call = (suffix, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const chunks = []
    const req = {
      method,
      url: '/plugins/dsh-npu/panel/' + suffix,
      headers: { host: '127.0.0.1:50091', origin: ORIGIN, 'sec-fetch-site': 'same-origin', accept: 'application/json', ...headers },
      on() {},
      destroy() {},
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
    call,
    dispose() { for (const d of disposers.reverse()) { try { d() } catch { /* ignore */ } } },
  }
}

test('装配级：state.ogaSetup 与 GET oga/setup 同源，未确认的 start 一律 428', async () => {
  const plugin = await bootPlugin()
  try {
    const s = await plugin.call('state')
    assert.equal(s.status, 200)
    const state = JSON.parse(s.body)
    assert.ok(state.ogaSetup && typeof state.ogaSetup === 'object', 'state 缺少 ogaSetup')
    assert.ok(['idle', 'running', 'done', 'failed', 'cancelled'].includes(state.ogaSetup.status), '状态值不在约定集合内：' + state.ogaSetup.status)
    assert.ok(Array.isArray(state.ogaSetup.steps), 'ogaSetup.steps 必须是数组')
    assert.ok(state.ogaSetup.steps.length >= 5, '部署步骤至少 5 步（python/venv/wheel/sdk/model/verify/config）')
    for (const step of state.ogaSetup.steps) {
      assert.ok(step.id && step.title && step.state, '步骤缺少 id/title/state')
    }
    assert.equal(typeof state.ogaSetup.revision, 'number')
    assert.ok(Array.isArray(state.ogaSetup.tail))

    const direct = await plugin.call('oga/setup')
    assert.equal(direct.status, 200)
    const snap = JSON.parse(direct.body)
    assert.equal(snap.ok, true)
    assert.equal(snap.status, state.ogaSetup.status)

    // 未确认：策略层先过 CSRF/origin，最后被 confirm 层挡下（428），不能启动引擎
    const security = {
      'x-dsh-npu-csrf': state.csrfToken,
      'x-dsh-npu-base-rev': String(state.rev || ''),
    }
    const rejected = await plugin.call('oga/setup/start', { method: 'POST', headers: security, body: {} })
    assert.equal(rejected.status, 428, '缺 confirm 的写请求必须是 428，实际 ' + rejected.status + '：' + rejected.body)
    const again = JSON.parse((await plugin.call('oga/setup')).body)
    assert.equal(again.status, 'idle', '未确认的请求不得让部署跑起来')
    assert.equal(again.revision, state.ogaSetup.revision, '未确认的请求不得改动部署快照')
  } finally {
    plugin.dispose()
    await new Promise((r) => setTimeout(r, 250))
  }
})
