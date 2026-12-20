/**
 * 第四轮审查（2026-12-18）回归：supervisor 5 项 + 更新/安装链路 5 项。
 * 复现来源：_npu-audit-20261218/round4-supervisor/report.md、round4-update/report.md。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { ensureRuntime, installed, readRuntimeVersion, LLAMACPP_BUILD } from '../lib/runtimes.mjs'
import { runtimesDir, runtimeDir } from '../lib/paths.mjs'
import { updateStrata, installStrataVariant } from '../lib/strata-install.mjs'
import { installLlamaUpdate } from '../lib/framework-update.mjs'
import { fetchSafeUrl } from '../lib/safe-fetch.mjs'
import { withInstallLock, isInstallLocked } from '../lib/install-lock.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { boot, byTestId, text } from './client-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SLOW_ROUTER = path.join(HERE, 'fixtures', 'router-slow.cjs')
const IDLE_ROUTER = path.join(HERE, 'fixtures', 'router-idle-forever.cjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmpDir = (p = 'dnp-r4-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const mkzip = (tmp, name, files) => {
  const stage = path.join(tmp, 'stage-' + name); fs.mkdirSync(stage, { recursive: true })
  for (const [fn, buf] of files) fs.writeFileSync(path.join(stage, fn), buf)
  const out = path.join(tmp, name + '.zip')
  execFileSync('tar', ['-a', '-c', '-f', out, '-C', stage, ...files.map((f) => f[0])], { windowsHide: true })
  return fs.readFileSync(out)
}
const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)))
const closeSrv = async (srv) => {
  if (!srv) return
  try { srv.closeAllConnections?.() } catch { /* ignore */ }
  await new Promise((r) => srv.close(() => r()))
}

/* ============================================================ supervisor */

test('R4-SUP-01：rebind 等待关旧监听期间 dispose，不再重建残余监听', async () => {
  const logs = []
  const sup = new NpuSupervisor({ exePath: '', slots: [], frontPort: 0, log: (m) => logs.push(String(m)) })
  try {
    await sup.start()
    const p2 = await freePort()
    const orig = sup._closeAllListeners.bind(sup)
    let enteredResolve
    const entered = new Promise((r) => { enteredResolve = r })
    sup._closeAllListeners = async () => { const p = orig(); enteredResolve(); return p }
    const rp = sup.rebind({ bindHost: '127.0.0.1', frontPort: p2 })
    await entered
    const dp = sup.dispose()
    const settled = await Promise.allSettled([rp, dp])
    assert.equal(settled[0].status, 'rejected', 'disposed 之后 rebind 必须失败')
    assert.match(String(settled[0].reason && settled[0].reason.message), /supervisor disposed/)
    assert.equal(settled[1].status, 'fulfilled')
    await sleep(80)
    assert.equal(sup.disposed, true)
    assert.equal(sup.servers.length, 0)
    assert.equal(sup._listening, false)
    let reachable = false
    try { const r = await fetch('http://127.0.0.1:' + p2 + '/v1/models'); reachable = r.ok; await r.text().catch(() => {}) } catch { /* 期望连不上 */ }
    assert.equal(reachable, false, 'dispose 完成后新端口不得仍有监听')
  } finally {
    try { await Promise.race([sup.dispose(), sleep(300)]) } catch { /* ignore */ }
  }
})

test('R4-SUP-02：router 就绪必须校验模型清单身份，陌生本地 200 不得当就绪', async () => {
  const decoys = []
  let foreignPosts = 0
  const sup = new NpuSupervisor({
    slots: [{ id: 'chat', backend: 'llamacpp-cuda', model: 'C:\\fake\\m.gguf', alias: 'chat', role: 'chat', contextWindow: 4096, enabled: true, llm: true }],
    log: () => {}, exeForSlot: () => process.execPath,
    presetForRouter: () => ({ presetFile: path.join(os.tmpdir(), 'dnp-r4-unused.ini'), signature: 'sig-foreign', sections: [{ slotId: 'chat', section: 'chat' }] }),
    routerArgsFor: (key, { port }) => {
      const srv = http.createServer((req, res) => {
        let body = ''; req.on('data', (c) => { body += c }); req.on('end', () => {
          if (req.method === 'POST') foreignPosts += 1
          if (String(req.url).startsWith('/v1/models')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'other-users-model', object: 'model', status: { value: 'loaded' } }] }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'FOREIGN-' + body.length } }] }))
        })
      })
      decoys.push(srv)
      srv.listen(port, '127.0.0.1')
      return [IDLE_ROUTER]
    },
    readyTimeoutSec: 2,
  })
  try {
    await sup.start()
    await assert.rejects(() => sup.ensure('chat'), /启动超时|未识别模型/)
    const st = sup.status().slots.find((s) => s.id === 'chat')
    assert.equal(st.ready, false)
    assert.equal(st.running, false)
    const r = await fetch(sup.frontURLs.loopback + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'SECRET-PROMPT' }] }),
    })
    assert.equal(r.status, 503)
    await r.text()
    assert.equal(foreignPosts, 0, '陌生服务不得收到任何用户 Prompt 请求')
  } finally {
    try { await Promise.race([sup.dispose(), sleep(500)]) } catch { /* ignore */ }
    for (const d of decoys) { try { await closeSrv(d) } catch { /* ignore */ } }
  }
})

test('R4-SUP-03：旧 ensure 的失败清理不再杀掉新一次 ensure 拉起的 router', async () => {
  const dir = tmpDir('dnp-r4-stale-')
  const stateFile = path.join(dir, 'state.json')
  const mk = (id, alias) => ({ id, backend: 'llamacpp-cuda', model: 'C:\\fake\\' + id + '.gguf', alias, role: id === 'a' ? 'chat' : 'translate', contextWindow: 4096, enabled: true, llm: true, think: true })
  const sup = new NpuSupervisor({
    slots: [mk('a', 'chat'), mk('b', 'translate')], log: () => {}, exeForSlot: () => process.execPath,
    presetForRouter: (key, slots) => {
      const sections = slots.map((s) => ({ slotId: s.id, section: s.alias || s.id }))
      fs.writeFileSync(stateFile, JSON.stringify({ sections }))
      return { presetFile: stateFile, signature: 'sig:' + sections.map((x) => x.slotId + ':' + x.section).join('|'), sections }
    },
    routerArgsFor: (key, { port }) => [SLOW_ROUTER, '--port', String(port), '--state', stateFile],
    readyTimeoutSec: 8,
  })
  try {
    await sup.start()
    await sup.ensure('a'); await sup.ensure('b')
    const sa = sup.slots.get('a'); const sb = sup.slots.get('b')
    for (const s of sup.slots.values()) { s.idleSec = 1; s.lastUsed = Date.now() - 600000 }
    sup._sweepIdle()
    assert.equal(sup._routers.size, 0, '空闲回收应杀掉共享 router')
    const genBefore = sb.generation
    const P1 = sup.ensure('b'); P1.catch(() => {})
    let router = null
    for (let i = 0; i < 300; i += 1) {
      const st = sup._routers.get('llamacpp-cuda')
      if (st && st.starting && st.proc) { router = st; break }
      await sleep(10)
    }
    assert.ok(router, 'P1 应已创建新的 router 启动状态')
    const killA = sup._kill(sa)
    assert.ok(Array.isArray(killA.shared) && killA.shared.includes('b'), '_kill(a) 应如实返回被连带的同组 b')
    assert.equal(sb.starting, null)
    assert.ok(sb.generation > genBefore, '_clearRouterSlots 清掉 starting 时必须推进 generation')
    const P2 = sup.ensure('b')
    assert.notEqual(P2, P1)
    const [r1, r2] = await Promise.allSettled([P1, P2])
    assert.equal(r2.status, 'fulfilled', '第二次 ensure(b) 必须成功（旧失败清理不得误杀新 router）：' + (r2.reason && r2.reason.message))
    assert.equal(sb.ready, true)
    assert.ok(sup._routers.get('llamacpp-cuda') && sup._routers.get('llamacpp-cuda').proc, '新 router 进程应仍存活')
    if (r1.status === 'rejected') assert.match(String(r1.reason && r1.reason.message), /被取代|已退出|启动失败|启动超时|router/)
  } finally {
    try { await Promise.race([sup.dispose(), sleep(800)]) } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-SUP-04：start() 等待 listen 时 dispose，start() 必须 reject 而不是永久悬挂', async () => {
  const sup = new NpuSupervisor({ exePath: '', slots: [], frontPort: 0, log: () => {} })
  try {
    const sp = sup.start().then((v) => 'resolved:' + v, (e) => 'rejected:' + ((e && e.message) || e))
    const dp = sup.dispose()
    const r = await Promise.race([sp, sleep(1500).then(() => 'STILL-PENDING')])
    assert.match(r, /^rejected:.*supervisor disposed/)
    await dp
    assert.equal(sup.disposed, true)
    assert.equal(sup.servers.length, 0)
  } finally {
    try { await Promise.race([sup.dispose(), sleep(300)]) } catch { /* ignore */ }
  }
})

test('R4-SUP-05：router 槽位强制回收如实返回 shared，调用方与文案不再宣称只影响自己', async () => {
  const dir = tmpDir('dnp-r4-shared-')
  const stateFile = path.join(dir, 'state.json')
  const mk = (id, alias) => ({ id, backend: 'llamacpp-cuda', model: 'C:\\fake\\' + id + '.gguf', alias, role: id === 'a' ? 'chat' : 'translate', contextWindow: 4096, enabled: true, llm: true })
  const sup = new NpuSupervisor({
    slots: [mk('a', 'chat'), mk('b', 'translate')], log: () => {}, exeForSlot: () => process.execPath,
    presetForRouter: (key, slots) => {
      const sections = slots.map((s) => ({ slotId: s.id, section: s.alias || s.id }))
      fs.writeFileSync(stateFile, JSON.stringify({ sections }))
      return { presetFile: stateFile, signature: 'sig:' + sections.map((x) => x.slotId + ':' + x.section).join('|'), sections }
    },
    routerArgsFor: (key, { port }) => [SLOW_ROUTER, '--port', String(port), '--state', stateFile],
    readyTimeoutSec: 8,
  })
  try {
    await sup.start()
    await sup.ensure('a'); await sup.ensure('b')
    const kill = sup._kill(sup.slots.get('a'))
    assert.equal(kill.killed, true)
    assert.equal(kill.reason, 'router')
    assert.deepEqual(kill.shared, ['b'])
    assert.equal(sup.status().slots.find((s) => s.id === 'b').ready, false, '同组 b 确实被连带卸载')
    const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    const at = idx.indexOf('evict: async (body) =>')
    assert.ok(at >= 0)
    const block = idx.slice(at, at + 900)
    assert.match(block, /killedInfo\.shared/, 'evict 处理器必须消费并返回 shared')
    assert.match(block, /reason: \(killedInfo && killedInfo\.reason\)/)
    assert.doesNotMatch(idx, /只 kill 这一个槽位，不影响其它模型/, 'setSlotArgs 不得再声称只影响一个槽位')
  } finally {
    try { await Promise.race([sup.dispose(), sleep(800)]) } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-SUP-05b：诊断页强制回收确认文案明确说明共享 router 的其它模型也会停', async () => {
  const app = await boot()
  try {
    byTestId(app, 'dnp-tab-start').props.onClick(); app.render()
    byTestId(app, 'dnp-evict-btn').props.onClick(); app.render()
    assert.match(text(app.tree), /共享同一 router/)
  } finally { app.dispose() }
})

/* ============================================================ update/install */

test('R4-UPDATE-01：宿主残留的 STRATA_COMPONENTS_DIR 不再劫持 update / 变体安装', async () => {
  const tmp = tmpDir('dnp-r4-strata-')
  const old = process.env.STRATA_COMPONENTS_DIR
  try {
    const dataRoot = path.join(tmp, 'data')
    const base = path.join(dataRoot, 'runtimes', 'Strata')
    const term = path.join(base, 'terminal', '0.1.75.0')
    const expected = path.join(base, 'components')
    const polluted = path.join(tmp, 'another-app', 'Strata', 'components')
    fs.mkdirSync(path.join(term, 'python'), { recursive: true })
    fs.writeFileSync(path.join(term, 'python', 'python.exe'), 'dummy')
    fs.writeFileSync(path.join(term, 'strata.py'), '# dummy')
    fs.mkdirSync(expected, { recursive: true })
    fs.mkdirSync(polluted, { recursive: true })
    process.env.STRATA_COMPONENTS_DIR = polluted
    const fakeChild = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 424242; c.kill = () => true; return c }
    let upEnv = null
    await updateStrata({ dataRoot, timeoutMs: 5000, log: () => {}, onLine: () => {}, spawn: (exe, args, o) => { upEnv = o.env; const c = fakeChild(); setImmediate(() => c.emit('close', 0, null)); return c } })
    assert.ok(upEnv)
    assert.equal(upEnv.STRATA_COMPONENTS_DIR, expected, 'updateStrata 必须把组件目录指到数据根布局')
    let vEnv = null
    await installStrataVariant('strata-hip', {
      dataRoot, log: () => {}, onLine: () => {},
      launcher: { root: term, python: path.join(term, 'python', 'python.exe'), script: path.join(term, 'strata.py') },
      execFile: (exe, args, o, cb) => { vEnv = o.env; const c = new EventEmitter(); setImmediate(() => cb(null, 'Engine updated\n', '')); return c },
      probe: async () => ({ available: true, version: '0.1.75.0' }),
    })
    assert.ok(vEnv)
    assert.equal(vEnv.STRATA_COMPONENTS_DIR, expected, 'installStrataVariant 必须把组件目录指到数据根布局')
  } finally {
    if (old === undefined) delete process.env.STRATA_COMPONENTS_DIR; else process.env.STRATA_COMPONENTS_DIR = old
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-UPDATE-02：连接层 lookup 拒绝 DNS 重绑定到回环；正常受控下载与重定向仍可用', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-r4': 'yes' }); res.end('guarded-ok')
  })
  const port = await listen(srv)
  const origLookup = dns.lookup
  let connectLookups = 0
  try {
    const good = await fetchSafeUrl('http://127.0.0.1:' + port + '/redirect', {}, { allowLoopbackForTest: true })
    assert.equal(good.status, 200)
    assert.equal(good.headers.get('x-r4'), 'yes')
    assert.equal(await good.text(), 'guarded-ok')
    // 模拟 TTL=0：闸门查询（opts.lookup）答公网；真正建连（dns.lookup）答 127.0.0.1
    dns.lookup = function (host, options, cb) {
      if (typeof options === 'function') { cb = options; options = {} }
      if (String(host).toLowerCase() === 'rebind.example') {
        connectLookups += 1
        const one = { address: '127.0.0.1', family: 4 }
        if (options && options.all) return process.nextTick(() => cb(null, [one]))
        return process.nextTick(() => cb(null, one.address, one.family))
      }
      return origLookup.call(dns, host, options, cb)
    }
    await assert.rejects(() => fetchSafeUrl('https://rebind.example/secret', {}, { lookup: async () => [{ address: '93.184.216.34', family: 4 }] }), /解析到内网\/回环地址.*127\.0\.0\.1/)
    assert.ok(connectLookups >= 1, '建连 lookup 必须实际被调用并复核地址')
  } finally {
    dns.lookup = origLookup
    await closeSrv(srv)
  }
})

test('R4-UPDATE-03：无 sha256 的坏缓存包解压失败即删除，半截安装不算已安装，重试可恢复', async () => {
  const tmp = tmpDir('dnp-r4-cache-')
  let srv = null
  try {
    const MAIN = 'llama-' + LLAMACPP_BUILD + '-bin-win-cuda-12.4-x64.zip'
    const CUDART = 'cudart-llama-bin-win-cuda-12.4-x64.zip'
    const mainZip = mkzip(tmp, 'main', [['llama-server.exe', Buffer.from('MZ main exe')]])
    const goodCudart = mkzip(tmp, 'cudart', [['cudart64_12.dll', crypto.randomBytes(51000)]])
    const badCudart = crypto.randomBytes(52000)
    const req = { main: 0, cudart: 0 }
    let serveGood = false
    srv = http.createServer((reqq, res) => {
      const url = decodeURIComponent(String(reqq.url || ''))
      if (url.endsWith('/' + MAIN)) { req.main += 1; res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(mainZip.length) }); res.end(mainZip); return }
      if (url.endsWith('/' + CUDART)) {
        req.cudart += 1
        const buf = serveGood ? goodCudart : badCudart
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(buf.length) }); res.end(buf); return
      }
      res.writeHead(404); res.end('no')
    })
    const port = await listen(srv)
    const dataRoot = path.join(tmp, 'data'); const root = path.join(dataRoot, 'runtimes'); fs.mkdirSync(root, { recursive: true })
    const mainSha = crypto.createHash('sha256').update(mainZip).digest('hex')
    const opts = { root, dataRoot, baseUrl: 'http://127.0.0.1:' + port, allowLoopbackForTest: true, sha256: mainSha, needsSizeMB: { [CUDART]: 0.05 }, log: () => {} }
    const fixedDir = path.join(root, 'llama-cuda')
    await assert.rejects(() => ensureRuntime('llamacpp-cuda', opts), /读取解压包条目失败|解压失败/)
    assert.equal(req.cudart, 1)
    assert.equal(fs.existsSync(path.join(fixedDir, CUDART)), false, '坏附加包缓存必须删除')
    assert.equal(installed(root, 'llamacpp-cuda'), null, '缺附加包（无 .version）的半截安装不能算已安装')
    serveGood = true
    const out = await ensureRuntime('llamacpp-cuda', { ...opts, force: true })
    assert.equal(req.cudart, 2, '源恢复后应重新下载附加包而不是永远跳过')
    assert.equal(installed(root, 'llamacpp-cuda'), out.exe)
    assert.equal(readRuntimeVersion(fixedDir), LLAMACPP_BUILD)
  } finally {
    await closeSrv(srv)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-UPDATE-03b：installLlamaUpdate 附加包解压失败删除坏 zip，重试重新下载成功', async () => {
  const tmp = tmpDir('dnp-r4-extra-')
  let srv = null
  try {
    const NAME = 'llama-b99997-bin-win-cuda-12.4-x64.zip'
    const CUDART = 'cudart-b99997.zip'
    const mainZip = mkzip(tmp, 'main', [['llama-server.exe', Buffer.from('MZ main exe')]])
    const goodCudart = mkzip(tmp, 'cudart', [['cudart64_12.dll', crypto.randomBytes(51000)]])
    const badCudart = crypto.randomBytes(goodCudart.length)
    const req = { main: 0, cudart: 0 }
    let serveGood = false
    srv = http.createServer((reqq, res) => {
      const url = decodeURIComponent(String(reqq.url || ''))
      if (url.endsWith('/' + NAME)) { req.main += 1; res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(mainZip.length) }); res.end(mainZip); return }
      if (url.endsWith('/' + CUDART)) { req.cudart += 1; const buf = serveGood ? goodCudart : badCudart; res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(buf.length) }); res.end(buf); return }
      res.writeHead(404); res.end('no')
    })
    const port = await listen(srv)
    const dataRoot = path.join(tmp, 'data'); fs.mkdirSync(dataRoot, { recursive: true })
    const base = 'http://127.0.0.1:' + port
    const sha = crypto.createHash('sha256').update(mainZip).digest('hex')
    const call = () => installLlamaUpdate({
      dataRoot, backendId: 'llamacpp-cuda', build: 'b99997',
      asset: { name: NAME, size: mainZip.length, sha256: sha, url: base + '/' + NAME },
      needs: { [CUDART]: { name: CUDART, size: goodCudart.length, url: base + '/' + CUDART } },
      mirror: 'off', allowLoopbackForTest: true, log: () => {}, chunkAttempts: 1, downloadRounds: 1,
    })
    await assert.rejects(call, /读取解压包条目失败|解压失败/)
    const firstCudartRequests = req.cudart
    assert.ok(firstCudartRequests >= 1, '首次安装应尝试下载附加包')
    assert.equal(fs.existsSync(path.join(dataRoot, 'runtimes', CUDART)), false, '坏附加包 zip 必须删除')
    serveGood = true
    const out = await call()
    assert.ok(req.cudart > firstCudartRequests, '重试时必须重新下载附加包，而不是复用坏缓存')
    assert.ok(out.exe && fs.existsSync(out.exe))
    assert.equal(readRuntimeVersion(path.dirname(out.exe)), 'b99997')
    assert.equal(fs.existsSync(path.join(path.dirname(out.exe), 'cudart64_12.dll')), true, '附加包内容应真正解出到固定运行时目录')
  } finally {
    await closeSrv(srv)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-UPDATE-04：同一运行时并发安装立即拒绝后来者（409），不再互相破坏文件', async () => {
  const tmp = tmpDir('dnp-r4-conc-')
  const origFetch = globalThis.fetch
  let srv = null
  try {
    const stage = path.join(tmp, 'stage'); fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'llama-server.exe'), Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(300 * 1024)]))
    const zipPath = path.join(tmp, 'asset.zip')
    execFileSync('tar', ['-a', '-c', '-f', zipPath, '-C', stage, 'llama-server.exe'], { windowsHide: true })
    const zipBuf = fs.readFileSync(zipPath)
    const sha = crypto.createHash('sha256').update(zipBuf).digest('hex')
    const NAME = 'llama-b99999-bin-win-vulkan-x64.zip'
    const BUILD = 'b99999'
    const mR = /^bytes=(\d+)-(\d+)$/
    srv = http.createServer((reqq, res) => {
      const m = mR.exec(String(reqq.headers.range || ''))
      if (!m) { res.writeHead(400); res.end('need range'); return }
      const start = Number(m[1]); const end = Number(m[2])
      const part = zipBuf.subarray(start, Math.min(end + 1, zipBuf.length))
      const send = () => {
        res.writeHead(206, { 'content-type': 'application/zip', 'content-range': 'bytes ' + start + '-' + (start + part.length - 1) + '/' + zipBuf.length, 'content-length': String(part.length), 'accept-ranges': 'bytes' })
        res.end(part)
      }
      if (start === 0 && end === 0) return send()
      setTimeout(send, 120)
    })
    const port = await listen(srv)
    const assetUrl = 'http://127.0.0.1:' + port + '/' + NAME
    const assetJson = { id: 4242, name: NAME, size: zipBuf.length, digest: 'sha256:' + sha, browser_download_url: assetUrl }
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : ((input && input.url) || String(input))
      // 默认检查走国内镜像：模拟镜像把 /https://api.github.com/... 转发回 GitHub API。
      const rawUrl = url.replace(/^https:\/\/(?:gh-proxy\.com|hk\.gh-proxy\.com)\//, '')
      if (rawUrl.indexOf('https://api.github.com/repos/ggml-org/llama.cpp/releases') === 0) {
        return new Response(JSON.stringify([{ tag_name: BUILD, assets: [assetJson] }]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (rawUrl.indexOf('http://127.0.0.1:') === 0) return origFetch(rawUrl, init)
      return new Response('not found', { status: 404 })
    }
    const dataRoot = path.join(tmp, 'data'); fs.mkdirSync(dataRoot, { recursive: true })
    const svc = new BackendService({ root: dataRoot, allowLoopbackForTest: true, log: () => {} })
    const results = await Promise.allSettled([
      svc.downloadRuntime('llamacpp-vulkan', () => {}),
      svc.downloadRuntime('llamacpp-vulkan', () => {}),
    ])
    const ok = results.filter((r) => r.status === 'fulfilled')
    const bad = results.filter((r) => r.status === 'rejected')
    assert.equal(ok.length, 1, '并发同一运行时只能有一次安装成功')
    assert.equal(bad.length, 1, '后来者必须立刻被拒绝')
    assert.equal(bad[0].reason && bad[0].reason.status, 409)
    assert.match(String(bad[0].reason && bad[0].reason.message), /已有安装\/下载正在进行|已有安装\/更新正在进行/)
    const exe = installed(path.join(dataRoot, 'runtimes'), 'llamacpp-vulkan')
    assert.ok(exe && fs.existsSync(exe), '安装完成后 exe 必须存在')
    assert.equal(readRuntimeVersion(path.join(dataRoot, 'runtimes', 'llama-vulkan')), BUILD)
    const rdir = path.join(dataRoot, 'runtimes')
    const leftovers = fs.readdirSync(rdir).filter((n) => /\.part|\.staging|\.zip/i.test(n))
    assert.deepEqual(leftovers, [], '不应残留 .part/.staging/.zip')
  } finally {
    globalThis.fetch = origFetch
    await closeSrv(srv)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('R4-UPDATE-04b：installLlamaUpdate / installFlmUpdate 与底层安装共用同目标互斥锁', async () => {
  const dataRoot = tmpDir('dnp-r4-lock-')
  try {
    const llamaKey = 'llama:' + path.resolve(runtimeDir(runtimesDir(dataRoot), 'llamacpp-vulkan'))
    await withInstallLock(llamaKey, async () => {
      assert.equal(isInstallLocked(llamaKey), true)
      await assert.rejects(() => installLlamaUpdate({
        dataRoot, backendId: 'llamacpp-vulkan', build: 'b99999',
        asset: { name: 'x.zip', size: 10, sha256: 'a'.repeat(64), url: 'http://127.0.0.1:9/x.zip' },
        mirror: 'off', allowLoopbackForTest: true, chunkAttempts: 1, downloadRounds: 1, log: () => {},
      }), (e) => { assert.equal(e.code, 'INSTALL_IN_PROGRESS'); assert.equal(e.status, 409); return true })
    })
    assert.equal(isInstallLocked(llamaKey), false)
    const flmKey = 'flm:' + path.resolve(dataRoot)
    await withInstallLock(flmKey, async () => {
      await assert.rejects(() => installFlmUpdateData(dataRoot), (e) => { assert.equal(e.code, 'INSTALL_IN_PROGRESS'); return true })
    })
    assert.equal(isInstallLocked(flmKey), false)
  } finally {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function installFlmUpdateData(dataRoot) {
  const { installFlmUpdate } = await import('../lib/framework-update.mjs')
  return installFlmUpdate({ dataRoot, version: '9.9.9', asset: { name: 'x.zip', size: 10, sha256: 'a'.repeat(64), url: 'http://127.0.0.1:9/x.zip' }, allowLoopbackForTest: true, chunkAttempts: 1, downloadRounds: 1, log: () => {} })
}

test('R4-UPDATE-05：进度回调抛异常立即失败，不再重复 append 同一分块/涨破 total', async () => {
  const tmp = tmpDir('dnp-r4-prog-')
  let srv = null
  try {
    const mainZip = mkzip(tmp, 'main', [['llama-server.exe', Buffer.from('MZ tiny llama-server for progress regression')]])
    const sha = crypto.createHash('sha256').update(mainZip).digest('hex')
    const NAME = 'llama-b99998-bin-win-vulkan-x64.zip'
    let chunkReqs = 0
    srv = http.createServer((reqq, res) => {
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(reqq.headers.range || ''))
      if (!m) { res.writeHead(400); res.end('range required'); return }
      const start = Number(m[1]); const end = Math.min(Number(m[2]), mainZip.length - 1)
      const part = mainZip.subarray(start, end + 1)
      if (!(start === 0 && end === 0)) chunkReqs += 1
      res.writeHead(206, { 'content-type': 'application/zip', 'content-range': 'bytes ' + start + '-' + end + '/' + mainZip.length, 'content-length': String(part.length), 'accept-ranges': 'bytes' })
      res.end(part)
    })
    const port = await listen(srv)
    const dataRoot = path.join(tmp, 'data'); fs.mkdirSync(dataRoot, { recursive: true })
    const progress = []
    let threw = false
    await assert.rejects(() => installLlamaUpdate({
      dataRoot, backendId: 'llamacpp-vulkan', build: 'b99998',
      asset: { name: NAME, size: mainZip.length, sha256: sha, url: 'http://127.0.0.1:' + port + '/' + NAME },
      needs: {}, mirror: 'off', allowLoopbackForTest: true, log: () => {},
      chunkAttempts: 3, downloadRounds: 1,
      onProgress: (got, total) => { progress.push([got, total]); if (!threw) { threw = true; throw new Error('progress-sink-boom') } },
    }), /progress-sink-boom/)
    assert.equal(chunkReqs, 1, '回调异常不得导致同一分块被重新下载/追加')
    assert.equal(progress.length, 1)
    assert.ok(progress[0][0] <= mainZip.length, 'got 不得超过 total（单块不应被重复累加）')
    const rdir = path.join(dataRoot, 'runtimes')
    if (fs.existsSync(rdir)) {
      assert.deepEqual(fs.readdirSync(rdir).filter((n) => /\.part|\.zip/i.test(n)), [], '失败后不得残留 .part/.zip')
    }
    assert.equal(installed(rdir, 'llamacpp-vulkan'), null)
  } finally {
    await closeSrv(srv)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
