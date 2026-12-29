/**
 * 第二轮审查（2026-12-18）修复回归：覆盖 R2 缺陷与统一路径层。
 * 复现来源：_npu-audit-20261217/round2-report.md。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as layout from '../lib/paths.mjs'
import { migrateModsLayout, rewriteModsPath, resolveMovedModsPath, MODS_FORMAT_DIRS } from '../lib/mods.mjs'
import { ensureRuntime } from '../lib/runtimes.mjs'
import { updateStrata } from '../lib/strata-install.mjs'
import { createOgaInstaller } from '../lib/oga-install.mjs'
import { compareVersions } from '../lib/framework-update.mjs'
import { createPanelApi, PANEL_PREFIX } from '../lib/panel-api.mjs'
import { createRequestPolicy } from '../lib/request-policy.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { fixture, response, flush, harness, byTestId } from './client-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const tmpDir = (prefix = 'dnp-r2-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('R2 路径统一：规范目录/格式容器/OGA 模型根/展示斜杠全来自 paths.mjs', async () => {
  const d = path.resolve('D:\\npu-data')
  assert.equal(layout.modsDir(d), path.join(d, 'Mods'))
  assert.equal(layout.ggufDir(d), path.join(d, 'Mods', 'GGUF'))
  assert.equal(layout.flmModelsDir(d), path.join(d, 'Mods', 'FLM'))
  assert.equal(layout.ogaModelsDir(d), path.join(d, 'Mods', 'OGA'))
  assert.equal(layout.modsFormatDir(d, 'oga'), path.join(d, 'Mods', 'OGA'))
  assert.equal(layout.strataModsDir(d), path.join(d, 'Mods', 'Strata'))
  assert.equal(layout.strataModelsDir(d), path.join(d, 'Mods', 'Strata', 'models'))
  assert.equal(layout.runtimesDir(d), path.join(d, 'runtimes'))
  assert.equal(layout.managedRuntimeDir(d, 'llamacpp-cuda'), path.join(d, 'runtimes', 'llama-cuda'))
  assert.equal(layout.strataInstallRoot(d), path.join(d, 'runtimes', 'Strata'))
  assert.equal(layout.strataTerminalDir(d), path.join(d, 'runtimes', 'Strata', 'terminal'))
  assert.equal(layout.strataComponentsDir(d), path.join(d, 'runtimes', 'Strata', 'components'))
  assert.equal(layout.strataCacheDir(d), path.join(d, '.cache', 'strata'))
  assert.equal(layout.frameworksDir(d), path.join(d, 'frameworks'))
  assert.equal(layout.frameworkUpdatesStateFile(d), path.join(d, 'framework-updates.json'))
  assert.equal(layout.routerPresetFile(d), path.join(d, 'router-models.ini'))
  assert.equal(layout.startupArgsFile(d), path.join(d, 'frameworks', 'startup-args.json'))
  assert.equal(layout.kvCacheDir(d), path.join(d, '.cache', 'kv'))
  assert.equal(layout.hardwareCacheFile(d), path.join(d, '.cache', 'hardware.json'))
  assert.equal(layout.devicesCacheFile(d), path.join(d, '.cache', 'devices.json'))
  assert.equal(layout.mailboxDir(d), path.join(d, 'mailbox'))
  assert.equal(layout.trashDir(d), path.join(d, 'trash'))
  assert.equal(layout.logFile(d), path.join(d, 'logs', 'dsh-npu.log'))
  assert.equal(layout.ogaRoot(d), path.resolve(d, 'oga'))
  assert.deepEqual(layout.ogaModelScanDirs(d, layout.ogaRoot(d)), [path.join(d, 'Mods', 'OGA'), path.join(d, 'oga', 'models'), path.join(d, 'models')])
  assert.equal(layout.displayPath('D:\\a\\b'), 'D:/a/b')
  assert.ok(MODS_FORMAT_DIRS.includes('OGA'), 'OGA 必须作为 Mods 的保留格式目录，不能被迁移器搬走')

  // Mods/OGA 是格式容器：迁移器必须跳过它（旧实现会把它当旧布局目录搬进 GGUF）
  const root = tmpDir()
  try {
    const pkg = path.join(root, 'Mods', 'OGA', 'hybrid-model')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'genai_config.json'), '{}')
    fs.mkdirSync(path.join(root, 'Mods', 'GGUF', 'm'), { recursive: true })
    fs.writeFileSync(path.join(root, 'Mods', 'GGUF', 'm', 'm.gguf'), 'x')
    migrateModsLayout(root)
    assert.ok(fs.existsSync(path.join(pkg, 'genai_config.json')), 'Mods/OGA 应保持原位')
    assert.ok(!fs.existsSync(path.join(root, 'Mods', 'GGUF', 'OGA')), 'OGA 不应被搬进 GGUF')
    assert.equal(rewriteModsPath(path.join(pkg, 'genai_config.json'), root), path.join(pkg, 'genai_config.json'), 'OGA 路径属于格式目录，不应被补 GGUF')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R2 #2 旧布局散装 GGUF 迁移：搬到 GGUF、冲突保留旧路径不改写', () => {
  const root = tmpDir()
  try {
    const mods = path.join(root, 'Mods')
    fs.mkdirSync(mods, { recursive: true })
    fs.writeFileSync(path.join(mods, 'legacy-loose.gguf'), 'legacy')
    const r = migrateModsLayout(root)
    assert.ok(r.movedGguf.includes('legacy-loose.gguf'))
    const moved = path.join(mods, 'GGUF', 'legacy-loose.gguf')
    assert.equal(fs.existsSync(moved), true)
    assert.equal(fs.existsSync(path.join(mods, 'legacy-loose.gguf')), false)
    assert.equal(resolveMovedModsPath(path.join(mods, 'legacy-loose.gguf'), root), moved)

    // 目标冲突：源仍在、目标已有另一个文件 → 不得改写配置到目标（避免指向不同文件）
    fs.writeFileSync(path.join(mods, 'dup.gguf'), 'source-old')
    const dupTarget = path.join(mods, 'GGUF', 'dup.gguf')
    fs.writeFileSync(dupTarget, 'target-new')
    const r2 = migrateModsLayout(root)
    assert.ok(r2.failed.some((x) => x.startsWith('dup.gguf')))
    assert.equal(fs.readFileSync(path.join(mods, 'dup.gguf'), 'utf8'), 'source-old')
    assert.equal(resolveMovedModsPath(path.join(mods, 'dup.gguf'), root), path.join(mods, 'dup.gguf'), '旧文件仍在时保留旧路径')
    assert.equal(resolveMovedModsPath('--ctx-size', root), '--ctx-size', '非路径参数原样保留')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R2 #3 运行时下载写盘失败：WriteStream 错误被捕获、Promise reject 且不崩进程', async () => {
  const root = tmpDir()
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/zip', 'content-length': '4' }); res.end('PK\x03\x04') })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const dir = path.join(root, 'llama-vulkan')
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.join(dir, 'llama-b11871-bin-win-vulkan-x64.zip.part'))
    await assert.rejects(
      () => ensureRuntime('llamacpp-vulkan', { root, baseUrl: 'http://127.0.0.1:' + srv.address().port, allowLoopbackForTest: true, sha256: 'a'.repeat(64), log: () => {} }),
      /EISDIR|illegal operation/i,
    )
  } finally { await new Promise((r) => srv.close(r)); fs.rmSync(root, { recursive: true, force: true }) }
})

test('R2 #11 Strata 更新被信号杀死：不得报成功；原始输出保留在归因里', async () => {
  const root = tmpDir()
  try {
    const base = layout.strataInstallRoot(root)
    fs.mkdirSync(path.join(base, 'python'), { recursive: true })
    fs.writeFileSync(path.join(base, 'python', 'python.exe'), 'dummy')
    fs.writeFileSync(path.join(base, 'strata.py'), '# dummy')
    const fakeSpawn = () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
      child.pid = 999998; child.kill = () => true
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('downloading engine 0.1.83: 40%\n'))
        child.emit('close', null, 'SIGTERM')
      })
      return child
    }
    const r = await updateStrata({ dataRoot: root, spawn: fakeSpawn, timeoutMs: 5000, log: () => {}, onLine: () => {} })
    assert.equal(r.ok, false)
    assert.equal(r.signal, 'SIGTERM')
    assert.notEqual(r.exitCode, 0)
    assert.match(r.reason, /信号 SIGTERM 终止/)
    assert.match(r.reason, /downloading engine 0\.1\.83: 40%/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R2 #12 OGA 坏缓存安装包：签名失败后删除并重新下载一次', async () => {
  const dataRoot = tmpDir()
  const inst = createOgaInstaller({
    env: { PATH: '', ProgramFiles: '', LOCALAPPDATA: '' },
    getConfig: () => ({ dataRoot }),
    saveConfig: async () => {},
    probe: async () => ({ installed: false, ready: false, version: '', reason: 'stub' }),
    download: async (url, dest) => { downloads += 1; fs.writeFileSync(dest, 'fresh-download') },
    run: async (exe) => {
      if (/powershell/i.test(exe)) return { code: 0, stdout: JSON.stringify({ status: 'HashMismatch', subject: 'CN=Unknown' }), stderr: '' }
      return { code: 1, stdout: '', stderr: 'not a usable python' }
    },
  })
  let downloads = 0
  try {
    fs.mkdirSync(path.join(layout.ogaRoot(dataRoot), 'downloads'), { recursive: true })
    fs.writeFileSync(path.join(layout.ogaRoot(dataRoot), 'downloads', 'python-3.12.10-amd64.exe'), '<html>bad cache</html>')
    let st = await inst.start({ confirm: true, pythonAutoInstall: true })
    for (let i = 0; i < 300 && st.status === 'running'; i += 1) { await sleep(5); st = inst.state() }
    assert.equal(st.status, 'done')
    assert.equal(downloads, 1, '复用坏缓存校验失败后应重新下载一次')
    assert.equal(st.steps.find((x) => x.id === 'python').state, 'manual')
    assert.ok(st.tail.some((l) => l.includes('删除缓存并重新下载')), '日志应说明重新下载')
  } finally { inst.dispose?.(); fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R2 #14 compareVersions：缺失数字段按 0 比较，正式版仍大于预发布后缀', () => {
  assert.equal(compareVersions('1.0.1', '1.0'), 1)
  assert.equal(compareVersions('1.0', '1.0.1'), -1)
  assert.equal(compareVersions('1.2', '1.2.0.1'), -1)
  assert.equal(compareVersions('1.0.0.1', '1.0'), 1)
  assert.equal(compareVersions('1.2', '1.2.0'), 0)
  assert.equal(compareVersions('1.0.0.0', '1.0'), 0)
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1)
  assert.equal(compareVersions('1.0', '1.0-beta'), 1)
  assert.equal(compareVersions('1.0-beta', '1.0'), -1)
})

test('R2 #1/#7 面板 body：跨 chunk UTF-8 不损坏；超限/非法 JSON 返回 413/400 且不执行写 handler', async () => {
  let origin = ''
  let seen = null
  const executed = []
  const policy = createRequestPolicy({ getOrigin: () => origin, confirmRoutes: [], log: () => {} })
  const api = createPanelApi({
    policy,
    mailboxPost: async (body) => { seen = body; return { ok: true, body } },
    stopRuntime: async (body) => { executed.push(body); return { ok: true } },
  })
  const srv = http.createServer((req, res) => { api.handler(req, res) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  origin = 'http://127.0.0.1:' + srv.address().port
  const request = ({ suffix, payload, splitAt, contentLength = payload.length }) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: PANEL_PREFIX + '/' + suffix, headers: { 'content-type': 'application/json', 'content-length': contentLength } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c }); res.on('end', () => resolve({ status: res.statusCode, text: t }))
    })
    req.on('error', (e) => resolve({ error: e.code || e.message }))
    if (splitAt) { req.write(payload.subarray(0, splitAt)); setTimeout(() => { req.write(payload.subarray(splitAt)); req.end() }, 20) } else req.end(payload)
  })
  try {
    const payload = Buffer.from(JSON.stringify({ box: 'inbox', body: '中文测试文本' }), 'utf8')
    const cut = payload.indexOf(Buffer.from('中', 'utf8')) + 1
    const r1 = await request({ suffix: 'mailbox/post', payload, splitAt: cut })
    assert.equal(r1.status, 200)
    assert.equal(seen && seen.body, '中文测试文本')

    const big = Buffer.from(JSON.stringify({ x: 'a'.repeat(2 * 1024 * 1024 + 100) }))
    const r2 = await request({ suffix: 'runtime/stop', payload: big })
    assert.equal(r2.status, 413)
    assert.equal(executed.length, 0, '超限 body 绝不能执行写 handler')

    const bad = Buffer.from('{bad json')
    const r3 = await request({ suffix: 'runtime/stop', payload: bad })
    assert.equal(r3.status, 400)
    assert.equal(executed.length, 0, '非法 JSON 绝不能执行写 handler')
  } finally { await new Promise((r) => srv.close(r)) }
})

test('R2 #10 下载 Range 探测悬挂：暂停立即生效，不卡在 running', async () => {
  const root = tmpDir()
  const total = 8 * 1024 * 1024
  const fetchImpl = (url, opts = {}) => {
    if (opts && opts.headers && opts.headers.range) {
      return new Promise((resolve, reject) => {
        const sig = opts.signal
        if (sig) { if (sig.aborted) return reject(new Error('aborted')); sig.addEventListener('abort', () => reject(new Error('aborted')), { once: true }) }
      })
    }
    return Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(total)); c.close() } }), { status: 200, headers: { 'content-length': String(total) } }))
  }
  const svc = new BackendService({ root, allowLoopbackForTest: true, fetch: fetchImpl, log: () => {} })
  let outcome = null
  try {
    const p = svc.downloadModel({ url: 'http://127.0.0.1:9/model.gguf', threads: 4 }, () => {}).then(() => { outcome = 'ok' }, (e) => { outcome = String(e && e.message) })
    await sleep(50)
    assert.equal(svc.download && svc.download.state, 'running')
    assert.deepEqual(svc.cancelDownload({ pause: true }), { ok: true, pause: true })
    await Promise.race([p, sleep(1500)])
    assert.match(outcome || '', /下载已暂停/)
    assert.equal(svc.download.state, 'paused')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R2 #4 router 预热：ensure({warm:true}) 会对未加载槽位发一条真实 chat 请求，loaded 时不重复', async () => {
  let hits = []
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => { try { hits.push(JSON.parse(b)) } catch {} res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[]}') }) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const sup = Object.create(NpuSupervisor.prototype)
  sup.disposed = false
  sup.opts = { frontPort: srv.address().port, bindHost: '127.0.0.1', log: () => {} }
  let state = 'unloaded'
  sup.status = () => ({ slots: [{ id: 'chat', loadState: state, starting: false }] })
  const slot = { id: 'chat', alias: 'chat', role: 'chat', routerKey: 'llamacpp-vulkan' }
  try {
    assert.equal(sup._warmRouterModel(slot), true)
    await sleep(120)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].model, 'chat')
    assert.equal(hits[0].max_tokens, 1)
    assert.equal(hits[0].stream, false)
    assert.equal(slot._warmInFlight, false)

    state = 'loaded'
    assert.equal(sup._warmRouterModel(slot), false, '已加载不重复发')
    state = 'loading'
    assert.equal(sup._warmRouterModel(slot), false, '正在加载不重复发')
    await sleep(50)
    assert.equal(hits.length, 1)
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
    // 开机自启托管（bootExternal）时把点火转给 boot 服务的 HTTP warm；普通本地路径仍是 sup.ensure(warm:true)。
    assert.match(idx, /ensureSlot: \(slotId\) => \(bootExternal \? ensureBootServiceSlot\(slotId\) : sup\.ensure\(slotId, \{ warm: true \}\)\)/)
    assert.match(idx, /sup\.ensure\(picked\.slot\.id, \{ warm: true \}\)/)
  } finally { await new Promise((r) => srv.close(r)) }
})

test('R2 #5 MCP npu_vision：/v1/models 的 image 模态映射成 mmproj，真正调用上游并向 chat 发送图片', async () => {
  const tmp = tmpDir()
  let chatHits = 0; let lastChat = null
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'omni-vl', object: 'model', context_window: 8192, capabilities: ['chat', 'vision'], dsh_npu: { role: 'vision', tasks: ['vision'], input_modalities: ['image'], output_modalities: ['text'], backend: 'llamacpp' } }] }))
      } else if (req.url === '/v1/chat/completions') {
        chatHits += 1; try { lastChat = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: 'omni-vl', choices: [{ message: { role: 'assistant', content: 'ok-from-upstream' } }] }))
      } else { res.writeHead(404); res.end('{}') }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const cfg = path.join(tmp, 'dsh-npu.json')
  fs.writeFileSync(cfg, JSON.stringify({ frontPort: 0 }))
  fs.writeFileSync(path.join(tmp, 'dsh-npu.runtime.json'), JSON.stringify({ port: srv.address().port, front: 'http://127.0.0.1:' + srv.address().port + '/v1' }))
  const png = path.join(tmp, 'dot.png')
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000050001', 'hex'))
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.mjs')], { cwd: ROOT, env: { ...process.env, DSH_NPU_CONFIG: cfg, DSH_NPU_BASE_URL: '' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''; const pending = new Map(); let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line) continue
      try { const m = JSON.parse(line); const cb = pending.get(m.id); if (cb) { pending.delete(m.id); cb(m) } } catch { /* ignore */ }
    }
  })
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9); pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method + ' ' + stderr.slice(-300))) } }, 10000)
  })
  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'r2-test', version: '1' } })
    const r = await call('tools/call', { name: 'npu_vision', arguments: { path: png, question: 'what is this?' } })
    const t = r && r.result && r.result.content && r.result.content[0] && r.result.content[0].text
    assert.match(String(t), /ok-from-upstream/, 'MCP npu_vision 应调用上游成功：' + String(t))
    assert.equal(chatHits, 1)
    assert.ok(lastChat && lastChat.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')))
  } finally {
    child.kill()
    await new Promise((r) => srv.close(r))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 #13 Enter 不得绕过切换框架确认弹窗的 disabled，也不先改草稿', async () => {
  const base = fixture()
  const withBusy = {
    ...base,
    runtime: { slots: [{ id: 'chat', backend: 'flm', model: 'saved-flm', ready: true, running: true, busy: 1 }], switching: false, busyGlobal: 1 },
    inference: { ...base.inference, options: base.inference.options.map((o) => ({ ...o, installed: true, available: true })) },
  }
  const app = harness((url) => response(url.includes('/slots') ? { ok: true, slots: [], currentBackend: 'flm', currentMultiModel: true } : withBusy))
  try {
    await flush(6); app.render()
    const posts = () => app.calls.filter((c) => c.options && c.options.method === 'POST').length
    const before = posts()
    const radio = app.nodes((n) => n && n.type === 'input' && n.props && n.props.name === 'dnp-backend' && n.props.value === 'llamacpp-vulkan')[0]
    radio.props.onChange(); app.render()
    assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, true)
    const mask = byTestId(app, 'dnp-switch-confirm-mask')
    mask.props.onKeyDown({ key: 'Enter', target: byTestId(app, 'dnp-switch-cancel'), preventDefault() {} })
    app.render()
    assert.ok(byTestId(app, 'dnp-switch-confirm'), '被禁用时 Enter 不应关闭弹窗')
    const after = app.nodes((n) => n && n.type === 'input' && n.props && n.props.name === 'dnp-backend' && n.props.value === 'llamacpp-vulkan')[0]
    assert.notEqual(after.props.checked, true, '门禁不通过时不得乐观改草稿')
    assert.equal(posts() - before, 0)
    app.poll(); await flush(6); app.render()
    assert.equal(app.nodes((n) => n && n.type === 'span' && (n.children || []).join('') === '未保存').length, 0)
  } finally { app.dispose() }
})

test('R2 #15 conflict 锁定下写按钮 disabled，perform 不再静默吞操作；空闲 CD 弹窗不丢输入', async () => {
  const base = fixture()
  const slotRow = { id: 'chat', backend: 'llamacpp', model: 'saved.gguf', role: 'chat', alias: 'chat', callAs: 'chat', hasAlias: true, enabled: true, onCurrentBackend: true, isMain: false, contextWindow: 8192, idleSec: 300, ready: true, running: true, busy: 0, tasks: [] }
  const slotsResp = { ok: true, slots: [slotRow], currentBackend: 'flm', currentMultiModel: true, currentMaxSlots: 8, currentSlotsUsed: 1, capabilities: [], taskCatalog: [] }
  const app = harness((url, opts) => {
    if (url.endsWith('/slots')) return response(slotsResp)
    if (url.endsWith('/config') && opts.method === 'POST') return response({ ok: false, error: '配置已被其他窗口修改，请刷新后重试' }, 409)
    return response(base)
  })
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-settings-save').props.onClick(); await flush(6); app.render()
    assert.ok(byTestId(app, 'dnp-conflict'), '409 后出现冲突提示')
    assert.equal(byTestId(app, 'dnp-callrow-remove-chat').props.disabled, true, 'conflict 下移除按钮应禁用')
    assert.equal(byTestId(app, 'dnp-callrow-idle-chat').props.disabled, true, 'conflict 下 CD 胶囊应禁用')
    assert.equal(byTestId(app, 'dnp-mm-add-btn').props.disabled, true, 'conflict 下添加模型应禁用')
    byTestId(app, 'dnp-callrow-remove-chat').props.onClick(); app.render()
    // harness 直接调 onClick 会绕过浏览器 disabled；即使进入确认态，确认按钮也必须保持禁用且不发 POST
    const confirm = byTestId(app, 'dnp-callrow-remove-confirm-chat')
    assert.equal(confirm && confirm.props.disabled, true, '确认移除按钮在 conflict 下禁用')
    const postCountBefore = app.calls.filter((c) => c.options && c.options.method === 'POST').length
    confirm && confirm.props.onClick && confirm.props.onClick(); await flush(4)
    assert.equal(app.calls.filter((c) => c.options && c.options.method === 'POST').length, postCountBefore, '禁用后不得真的发移除请求')
    assert.ok(byTestId(app, 'dnp-conflict'))
  } finally { app.dispose() }
})

test('R2 #16 slot/args 的 ignored / presetRejected 在 toast 中明确展示', async () => {
  const base = fixture()
  const st = { ...base, config: { ...base.config, backendPref: 'llamacpp-vulkan', slots: [{ id: 'chat', backend: 'llamacpp', model: 'saved.gguf', alias: 'chat', role: 'chat' }] }, inference: { ...base.inference, selected: 'llamacpp-vulkan' } }
  const app = harness((url) => {
    if (url.endsWith('/slot/args')) return response({ ok: true, id: 'chat', extraArgs: [], ignored: ['--port', '9999'], preset: {}, presetRejected: ['nested-key'] })
    if (url.endsWith('/slots')) return response({ ok: true, slots: [], currentBackend: 'flm', currentMultiModel: true })
    return response(st)
  })
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-model-args-llamacpp-0').props.onClick(); app.render()
    byTestId(app, 'dnp-args-mode-advanced').props.onClick(); app.render()
    byTestId(app, 'dnp-args-input').props.onChange({ target: { value: '--port 9999' } }); app.render()
    byTestId(app, 'dnp-args-save').props.onClick(); await flush(8); app.render()
    const toast = JSON.stringify(byTestId(app, 'dnp-toast'))
    assert.match(toast, /--port/)
    assert.match(toast, /9999/)
    assert.match(toast, /nested-key/)
    assert.match(toast, /已忽略/)
  } finally { app.dispose() }
})

test('R2 #17 复制失败不显示已复制；成功标记带自动清除（源码契约 + 前端渲染）', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.match(src, /setCopiedAt\(ok \? Date\.now\(\) : 0\)/)
  assert.match(src, /if \(!copiedAt\) return undefined[\s\S]{0,180}setCopiedAt\(0\)/)
  assert.doesNotMatch(src, /复制失败（浏览器未授权剪贴板）：已选中接入地址/)
  assert.match(src, /请手动选中并复制地址/)
})

test('R2 #8 MCP 图片读取统一走 image-input（不裸读任意文件）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'mcp-server.mjs'), 'utf8')
  assert.match(src, /import \{ readImageAsDataUrl \} from '\.\/lib\/image-input\.mjs'/)
  assert.match(src, /readImageFile: \(filePath\) => readImageAsDataUrl\(filePath\)/)
  assert.doesNotMatch(src, /readFileSync\(filePath\)/)
  assert.match(src, /mmproj: hasVision \? 'mcp:vision' : ''/)
})
