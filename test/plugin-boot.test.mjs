/**
 * 装配级回归：用 mock DSH ctx 在进程内启动真实 `index.js`，走真实 panel-api 路由。
 *
 * 单元测试覆盖不到的是「index.js 把缓存/失效/health 语义接对了没」——这里补上：
 *   - state 形状与版本
 *   - 面板 3 秒轮询路径：第一次（冷）之后必须走缓存（1.6.0 性能修复的回归守卫）
 *   - health 有异常项时仍返回 HTTP 200 + healthy=false（否则面板「修复」会把 400 当失败）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ORIGIN = 'http://127.0.0.1:50091'
const now = () => Number(process.hrtime.bigint() / 1_000_000n)

async function bootPlugin() {
  const mod = await import(new URL('../index.js', import.meta.url).href)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-boot-test-'))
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
    configFile: path.join(tmp, 'dsh-npu.json'),
    dispose() { for (const d of disposers.reverse()) { try { d() } catch { /* ignore */ } } },
  }
}

test('装配级：state 形状 / 缓存命中 / health 语义 一次跑通', async () => {
  const plugin = await bootPlugin()
  try {
    const t1 = now(); const s1 = await plugin.call('state'); const ms1 = now() - t1
    const t2 = now(); const s2 = await plugin.call('state'); const ms2 = now() - t2
    const t3 = now(); const s3 = await plugin.call('state'); const ms3 = now() - t3

    assert.equal(s1.status, 200)
    const j = JSON.parse(s2.body)
    assert.equal(j.version, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
    for (const key of ['config', 'runtime', 'health', 'models', 'backends', 'inference', 'csrfToken', 'rev', 'security']) {
      assert.ok(key in j, 'state 缺少字段：' + key)
    }
    assert.equal(typeof j.csrfToken, 'string')
    assert.ok(j.csrfToken.length >= 16)
    assert.equal(JSON.parse(s3.body).csrfToken, j.csrfToken, '同一进程内 CSRF token 必须稳定')

    // 1.6.0 性能修复的回归守卫：冷启动后不得每次重新 spawn 硬件探测/模型清单
    assert.ok(ms1 >= 0)
    assert.ok(ms2 < 300, `缓存命中后 state 应 <300ms，实测 ${ms2}ms（首次 ${ms1}ms）`)
    assert.ok(ms3 < 300, `缓存命中后 state 应 <300ms，实测 ${ms3}ms`)

    assert.equal(s1.status, 200)
    const h = await plugin.call('health')
    assert.equal(h.status, 200, 'health 即使有异常项也必须是 200（否则面板修复按钮会误判失败）')
    const hj = JSON.parse(h.body)
    assert.equal(hj.ok, true)
    assert.equal(typeof hj.healthy, 'boolean')
    assert.ok(Array.isArray(hj.items) && hj.items.length > 0, 'health.items 不应为空')
    assert.ok(hj.items.every((item) => item.id && item.state), 'health item 需要 id/state')

    const d = await plugin.call('diagnostics')
    assert.equal(d.status, 200)
    assert.equal(JSON.parse(d.body).pluginVersion, j.version)
  } finally {
    plugin.dispose()
    await new Promise((r) => setTimeout(r, 250))
  }
})

test('1.9.119 启动后写出运行态实际端口文件（供 MCP 跨进程发现回退/自动端口）', async () => {
  const plugin = await bootPlugin()
  try {
    const file = path.join(path.dirname(plugin.configFile), 'dsh-npu.runtime.json')
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(fs.existsSync(file), '启动后应写出 dsh-npu.runtime.json')
    const info = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.ok(Number.isInteger(info.port) && info.port > 0 && info.port <= 65535, 'runtime 文件应含有效端口')
    const s = await plugin.call('state')
    const j = JSON.parse(s.body)
    const actual = Number(new URL(j.status.front).port)
    assert.equal(info.port, actual, 'runtime 文件端口必须等于实际监听端口')
  } finally {
    plugin.dispose()
    await new Promise((r) => setTimeout(r, 250))
  }
})
