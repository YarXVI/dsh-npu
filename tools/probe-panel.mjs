/**
 * 直接调用面板处理器，验证路由通不通（不依赖 DSH，也不用 node --test）。
 *   node tools/probe-panel.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const routes = new Map()
const webServer = {
  register(route) { routes.set(route.path, route.handler); return () => {} },
}
const scoped = {
  webServer,
  get(name) { return name === 'webServer' ? webServer : null },
  effect(fn) { try { return fn() } catch { return () => {} } },
}
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  effect(fn) { try { fn() } catch { /* ignore */ } },
  inject(deps, cb) { cb(scoped) },
  llm: { registerAdapter() { return { dispose() {} } } },
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'))
const configFile = path.join(dir, 'dsh-npu.json')
fs.writeFileSync(configFile, JSON.stringify({ dataRoot: dir, frontPort: 52698, slots: [] }))
fs.mkdirSync(path.join(dir, 'mods'), { recursive: true })
fs.writeFileSync(path.join(dir, 'mods', 'demo-Q4_K_M.gguf'), Buffer.alloc(2048))

const logFile = path.join(dir, 'probe.log')
apply(ctx, { configFile, slots: [], logFile })
console.log('注册的路由:', [...routes.keys()].join(', '))

const handler = routes.get('/plugins/dsh-npu/panel')
if (!handler) { console.error('✗ 面板路由没注册'); process.exit(2) }

function call(method, url, body) {
  return new Promise((resolve) => {
    const chunks = []
    const res = {
      code: 200,
      writeHead(c) { this.code = c },
      setHeader() {},
      write(b) { if (b) chunks.push(Buffer.from(b)) },
      end(b) {
        if (b) chunks.push(Buffer.from(b))
        resolve({ code: this.code, body: Buffer.concat(chunks).toString('utf8') })
      },
      on() {},
    }
    const req = {
      url, method,
      headers: { host: '127.0.0.1', accept: 'application/json', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(ev, fn) {
        if (ev === 'data' && body) setImmediate(() => fn(Buffer.from(JSON.stringify(body))))
        if (ev === 'end') setImmediate(fn)
      },
      resume() {},
    }
    handler(req, res)
    setTimeout(() => resolve({ code: 0, body: 'TIMEOUT' }), 20000)
  })
}

const cases = [
  ['GET', '/plugins/dsh-npu/panel/state'],
  ['GET', '/plugins/dsh-npu/panel/backends'],
  ['GET', '/plugins/dsh-npu/panel/mods'],
  ['GET', '/plugins/dsh-npu/panel/nope'],
]

for (const [m, u] of cases) {
  const r = await call(m, u)
  let brief = r.body
  try {
    const j = JSON.parse(r.body)
    if (u.endsWith('/backends')) brief = JSON.stringify({ plan: (j.plan || []).map((p) => p.id), gpus: (j.hardware && j.hardware.gpus || []).length, chosen: j.chosen })
    else if (u.endsWith('/mods')) brief = JSON.stringify({ dir: j.dir, models: (j.models || []).map((x) => x.file) })
    else if (u.endsWith('/state')) brief = JSON.stringify(j).slice(0, 260)
    else brief = JSON.stringify(j)
  } catch { /* 原样打印 */ }
  console.log(`${r.code === 200 ? '✓' : '✗'} ${m} ${u.replace('/plugins/dsh-npu/panel', '')} → ${r.code}  ${String(brief).slice(0, 160)}`)
}

try {
  const lg = fs.readFileSync(logFile, 'utf8').split('\n')
  const hit = lg.filter((l) => l.includes('出错') || l.includes('Error') || l.includes('at '))
  if (hit.length) {
    console.log('\n--- host 日志（最近）---')
    for (const l of lg.slice(-18)) console.log('  ' + l)
  }
} catch { /* ignore */ }

fs.rmSync(dir, { recursive: true, force: true })
process.exit(0)
