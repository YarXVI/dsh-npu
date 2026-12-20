/**
 * 1.7.0 OGA 一键部署的 HTTP 契约测试。
 *
 * 校验三件事：
 *   1. 三个新端点确实进了唯一路由表（GET oga/setup、POST oga/setup/start、POST oga/setup/cancel）；
 *   2. POST start 属于破坏性操作：没有 body.confirm === true 一律 428，不会被空 body 触发装环境；
 *   3. 安装器抛出的 409（已在跑）/428 能原样变成 HTTP 状态码，而不是被吞成 200。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createPanelApi, ROUTES } from '../lib/panel-api.mjs'

const snapshot = {
  ok: true, status: 'running', revision: 2, current: 'venv', startedAt: 1, finishedAt: null,
  steps: [{ id: 'python', title: '定位 Python 3.12', state: 'ok', detail: '' }],
  detected: { python: { found: true }, sdk: { found: false }, model: { found: false } },
  applied: {}, nextActions: [], tail: [], error: '',
}

function makeApi(over = {}) {
  const started = []
  const panel = createPanelApi({
    ogaSetup: async () => snapshot,
    startOgaSetup: async (body) => { started.push(body); return { ok: true, ...snapshot, status: 'running' } },
    cancelOgaSetup: async () => ({ ok: true, ...snapshot, status: 'cancelled' }),
    requireConfirm: ['oga/setup/start'],
    ...over,
  })
  return { panel, started }
}

async function call(panel, method, suffix, body, headers = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from([Buffer.from(raw, 'utf8')])
  req.method = method
  req.url = '/plugins/dsh-npu/panel/' + suffix
  req.headers = { 'content-type': 'application/json', ...headers }
  const out = { status: 0, headers: {}, text: '' }
  const res = {
    headersSent: false,
    writeHead(code, h) { out.status = code; out.headers = h || {}; this.headersSent = true },
    setHeader() {},
    end(chunk) { out.text = String(chunk || '') },
  }
  await panel.handler(req, res)
  out.json = out.text ? JSON.parse(out.text) : {}
  return out
}

test('路由表：三个 OGA 一键部署端点的 method/suffix/key 都在 ROUTES 里', () => {
  const find = (method, suffix) => ROUTES.find((r) => r.method === method && r.suffix === suffix)
  assert.equal(find('GET', 'oga/setup')?.key, 'ogaSetup')
  assert.equal(find('POST', 'oga/setup/start')?.key, 'startOgaSetup')
  assert.equal(find('POST', 'oga/setup/cancel')?.key, 'cancelOgaSetup')
  assert.ok(ROUTES.findIndex((r) => r.suffix === 'oga/setup') < ROUTES.findIndex((r) => r.suffix === 'updates'), 'OGA 端点应排在框架更新之前')
})

test('GET oga/setup 回统一 {ok:true,...} 形状的快照', async () => {
  const { panel } = makeApi()
  const r = await call(panel, 'GET', 'oga/setup')
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.status, 'running')
  assert.equal(r.json.revision, 2)
  assert.equal(r.json.steps.length, 1)
  assert.match(r.headers['content-type'], /application\/json/)
  assert.equal(r.headers['cache-control'], 'no-store')
})

test('POST oga/setup/start 没有 confirm:true 时 428，绝不开始装环境', async () => {
  const { panel, started } = makeApi()
  const r = await call(panel, 'POST', 'oga/setup/start', {})
  assert.equal(r.status, 428)
  assert.equal(r.json.ok, false)
  assert.match(r.json.error.message, /确认/)
  assert.equal(started.length, 0, '未确认就不该调用安装器')
})

test('POST oga/setup/start 带 confirm:true 才真正调用安装器，并把 body 透传', async () => {
  const { panel, started } = makeApi()
  const r = await call(panel, 'POST', 'oga/setup/start', { confirm: true, modelDir: 'D:\\models\\qwen-hybrid' })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(started.length, 1)
  assert.equal(started[0].modelDir, 'D:\\models\\qwen-hybrid')
})

test('安装器的 409（已在部署中）/428 原样变成 HTTP 状态码', async () => {
  const busy = makeApi({
    startOgaSetup: async () => { throw Object.assign(new Error('OGA 部署正在进行中'), { status: 409 }) },
  })
  const r1 = await call(busy.panel, 'POST', 'oga/setup/start', { confirm: true })
  assert.equal(r1.status, 409)
  assert.match(r1.json.error.message, /正在进行中/)

  const rejected = makeApi({
    startOgaSetup: async () => { throw Object.assign(new Error('需要显式确认（body.confirm === true）'), { status: 428 }) },
  })
  const r2 = await call(rejected.panel, 'POST', 'oga/setup/start', { confirm: true })
  assert.equal(r2.status, 428)
})

test('POST oga/setup/cancel 不需要 confirm，直接回取消后的快照', async () => {
  const { panel } = makeApi()
  const r = await call(panel, 'POST', 'oga/setup/cancel', {})
  assert.equal(r.status, 200)
  assert.equal(r.json.status, 'cancelled')
})

test('unknown 端点仍 404，未被 OGA 路由改变', async () => {
  const { panel } = makeApi()
  const r = await call(panel, 'GET', 'oga/setup/nope')
  assert.equal(r.status, 404)
})
