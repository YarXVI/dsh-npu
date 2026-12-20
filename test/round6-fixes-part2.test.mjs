/**
 * 第六轮审查回归（二）：API / UI / Runtime / Update 专题确认缺陷。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { createMailbox } from '../lib/mailbox.mjs'
import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'
import { scanMods, looksLikeMmprojName } from '../lib/mods.mjs'
import { filterRouterGlobalArgs } from '../index.js'
import { ensureStartupArgsFile, argsForSlot } from '../lib/startup-args.mjs'
import { createProbe } from '../lib/probe.mjs'
import { detectHardware, warmDxdiagVram, invalidateDxdiagVram } from '../lib/detect.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { cleanupOldRuntimes, installFlmUpdate, createUpdateCenter, installLlamaUpdate, installedBuildOfBackend } from '../lib/framework-update.mjs'
import { normalizeSource, isDirectHuggingFace } from '../lib/mirrors.mjs'

const tmpDir = (p = 'dnp-r6p-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const rmTmp = (d) => { try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } }
const listen = (srv) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)) })
const closeSrv = (srv) => new Promise((resolve) => { try { srv.closeAllConnections?.() } catch { /* ignore */ } if (!srv) return resolve(); srv.close(() => resolve()) })
const waitFor = async (fn, timeoutMs = 1500) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return false
}

/* ------------------------------------------------------------ API */

test('R6-API-01：上游非 2xx 响应中途断开必须用实际字节数结束响应，不挂起客户端', async () => {
  const FULL = JSON.stringify({ error: { message: 'model failed to load: simulated crash mid error body' } })
  const upstream = http.createServer((req, res) => {
    req.resume(); req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json', 'content-length': String(FULL.length) })
      res.write(FULL.slice(0, 20))
      setTimeout(() => { try { res.socket.destroy() } catch { /* ignore */ } }, 20)
    })
  })
  const upPort = await listen(upstream)
  const sup = new NpuSupervisor({ slots: [{ id: 'one', model: 'one-model', idleSec: 60 }], log: () => {} })
  const slot = sup.slots.get('one')
  slot.proc = { exitCode: 0 }; slot.ready = true; slot.port = upPort; slot.lastUsed = Date.now()
  sup._kill = () => ({ killed: false })
  const front = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* ignore */ }
      try { await sup._forward(req, res, body, chunks) } catch (e) {
        if (!res.headersSent) { try { res.writeHead(500); res.end(String(e)) } catch { /* ignore */ } } else { try { res.end() } catch { /* ignore */ } }
      }
    })
  })
  const frontPort = await listen(front)
  try {
    const result = await new Promise((resolve) => {
      const started = Date.now()
      let settled = false
      const done = (kind, extra) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ kind, ms: Date.now() - started, ...extra }) }
      const req = http.request({
        host: '127.0.0.1', port: frontPort, path: '/v1/chat/completions', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify({ model: 'one-model', messages: [{ role: 'user', content: 'hi' }] }))) },
      }, (res) => {
        let bytes = 0
        const declared = Number(res.headers['content-length'])
        res.on('data', (c) => { bytes += c.length })
        res.on('end', () => done('end', { status: res.statusCode, bytes, declared }))
        res.on('aborted', () => done('aborted', { status: res.statusCode, bytes, declared }))
        res.on('error', (e) => done('res-error', { err: String(e && e.message), bytes, declared }))
      })
      req.on('error', (e) => done('req-error', { err: String(e && e.message) }))
      const timer = setTimeout(() => { done('timeout'); try { req.destroy() } catch { /* ignore */ } }, 1500)
      req.end(JSON.stringify({ model: 'one-model', messages: [{ role: 'user', content: 'hi' }] }))
    })
    assert.equal(result.kind, 'end', '断流错误响应必须在 1.5s 内干净结束，实际：' + JSON.stringify(result))
    assert.equal(result.status, 500)
    assert.equal(result.bytes, result.declared, 'content-length 必须与实际发出的字节数一致')
    assert.equal(result.bytes, 20)
  } finally {
    try { await sup.dispose() } catch { /* ignore */ }
    await closeSrv(front); await closeSrv(upstream)
  }
})

test('R6-API-02：mailbox 箱名统一归一化，大小写变体不能形成绕过隔离的实际共享箱', () => {
  const root = tmpDir('dnp-r6-mailbox-')
  try {
    const mb = createMailbox({ dataRoot: root })
    const a = mb.post({ box: 'Alpha', body: 'SECRET-A' })
    const b = mb.post({ box: 'alpha', body: 'SECRET-B' })
    assert.equal(a.box, 'alpha'); assert.equal(b.box, 'alpha')
    assert.equal(a.box, 'alpha', 'post 返回规范箱名')
    const taken = mb.take({ box: 'ALPHA', peek: true })
    assert.equal(taken.box, 'alpha', 'take 返回规范箱名')
    assert.equal(taken.messages.length, 2, '归一化后 Alpha/alpha/ALPHA 都指向同一规范箱，不存在绕过隔离的隐藏箱')
    const st = mb.stats()
    assert.equal(st.boxes.length, 1)
    assert.equal(st.boxes[0].box, 'alpha')
    assert.equal(st.boxes[0].count, 2)
  } finally { rmTmp(root) }
})

/* ------------------------------------------------------------ UI */

test('R6-UI-01：addSlot 返回完整槽位，自动加入后启动参数弹窗保留原 preset/extraArgs', async () => {
  const SAVED = 'D:\\mods\\saved.gguf'; const NEW = 'D:\\mods\\new.gguf'
  const base = fixture({
    config: {
      ...fixture().config, backendPref: 'llamacpp-vulkan', pinned: { 'llamacpp-vulkan': 'saved.gguf' },
      slots: [{ id: 'chat-llamacpp', backend: 'llamacpp', model: SAVED, name: 'saved', role: 'chat', alias: 'chat', contextWindow: 16384, enabled: true, preset: { 'ctx-size': '16384' }, extraArgs: ['--flash-attn', 'on'], args: [] }],
    },
    models: [
      { backend: 'llamacpp', path: SAVED, file: 'saved.gguf', name: 'saved', installed: true },
      { backend: 'llamacpp', path: NEW, file: 'new.gguf', name: 'new', installed: true },
    ],
  })
  base.inference = { ...base.inference, selected: 'llamacpp-vulkan', options: base.inference.options }
  const slots = { ok: true, currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentSlotsUsed: 1, capabilities: [{ id: 'llamacpp-vulkan', multiModel: true }], taskCatalog: [], slots: [{ id: 'chat-llamacpp', backend: 'llamacpp', model: SAVED, name: 'saved', role: 'chat', callAs: 'chat', alias: 'chat', enabled: true, ready: false, running: false, contextWindow: 16384, onCurrentBackend: true, isMain: false, hasAlias: true, tasks: [], tasksDeclared: [] }] }
  let addBody = null; let argsBody = null
  const fetcher = (url, options) => {
    const u = String(url); const method = (options && options.method) || 'GET'
    if (u.endsWith('/slots')) return response(slots)
    if (method === 'POST' && u.endsWith('/slot/add')) {
      addBody = JSON.parse(options.body)
      // 修复后的真实后端返回完整槽位（carry 了原 preset/extraArgs/args）
      return response({ ok: true, rev: 'rev-2', slot: { id: 'chat-llamacpp', backend: 'llamacpp', model: NEW, name: 'new', role: 'chat', callAs: 'chat', alias: 'chat', contextWindow: 16384, enabled: true, preset: { 'ctx-size': '16384' }, extraArgs: ['--flash-attn', 'on'], args: [] } })
    }
    if (method === 'POST' && u.endsWith('/slot/args')) { argsBody = JSON.parse(options.body); return response({ ok: true, rev: 'rev-3' }) }
    return response(base)
  }
  const app = harness(fetcher)
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    byTestId(app, 'dnp-model-args-llamacpp-1').props.onClick(); app.render()
    byTestId(app, 'dnp-args-add-confirm-llamacpp-1').props.onClick()
    await flush(8); app.render()
    assert.ok(addBody)
    const dialog = byTestId(app, 'dnp-args-dialog')
    assert.ok(dialog)
    assert.equal(byTestId(app, 'dnp-param-ctx-size').props.value, '16384', '弹窗应回填已保存的 ctx-size')
    assert.ok(byTestId(app, 'dnp-args-saved'))
    byTestId(app, 'dnp-param-batch-size').props.onChange({ target: { value: '1024' } })
    app.render()
    byTestId(app, 'dnp-args-save').props.onClick()
    await flush(8); app.render()
    assert.ok(argsBody)
    assert.equal(argsBody.preset['ctx-size'], '16384', '保存新参数不能丢掉原 ctx-size')
    assert.equal(argsBody.preset['batch-size'], '1024')
    assert.equal(String(argsBody.argsText || '').trim(), '--flash-attn on', '保存新参数不能清空原 extraArgs')
  } finally { app.dispose() }
  // 后端 addSlot 契约：响应必须带完整槽位（而不再只有 id/callAs/role/backend）
  const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(idxSrc, /return \{ ok: true, slot: \{ \.\.\.storedSlot, id: slotId, callAs: alias, role: storedSlot\.role \|\| role, backend: storedSlot\.backend \|\| backend \} \}/)
})

test('R6-UI-02：停止推理/强制回收成功后刷新 /slots，调用表不再残留“已加载”', async () => {
  const runningSlot = { id: 'chat-llamacpp', backend: 'llamacpp', model: 'D:\\mods\\saved.gguf', name: 'saved', ready: true, running: true, via: 'router', pid: 999, port: 2615, enabled: true }
  const stoppedSlot = { ...runningSlot, ready: false, running: false, via: '', pid: 0, port: 0 }
  const makeState = (stopped) => fixture({ rev: stopped ? 'rev-2' : 'rev-1', runtime: { slots: [stopped ? stoppedSlot : runningSlot], switching: false, busyGlobal: false, runtimeEnabled: true, front: 'http://127.0.0.1:52630/v1', routers: stopped ? [] : [{ ready: true }] }, config: { ...fixture().config, backendPref: 'llamacpp-vulkan', runtimeEnabled: true }, inference: { ...fixture().inference, selected: 'llamacpp-vulkan' } })
  let stopped = false; let slotsCalls = 0
  const app = harness((url, options) => {
    const u = String(url); const method = (options && options.method) || 'GET'
    if (u.endsWith('/slots')) {
      slotsCalls += 1
      const s = stopped ? stoppedSlot : runningSlot
      return response({ ok: true, currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentSlotsUsed: 1, capabilities: [{ id: 'llamacpp-vulkan', multiModel: true }], taskCatalog: [], slots: [{ id: 'chat-llamacpp', backend: 'llamacpp', model: s.model, name: 'saved', role: 'chat', callAs: 'chat', alias: 'chat', enabled: true, ready: s.ready, running: s.running, via: s.via, contextWindow: 8192, onCurrentBackend: true, isMain: false, hasAlias: true, tasks: [], tasksDeclared: [] }] })
    }
    if (method === 'POST' && u.endsWith('/runtime/stop')) { stopped = true; return response({ ok: true, rev: 'rev-2', config: makeState(true).config, runtime: makeState(true).runtime, inference: makeState(true).inference }) }
    return response(makeState(stopped))
  })
  try {
    await flush(6); app.render()
    const before = slotsCalls
    byTestId(app, 'dnp-stop-btn').props.onClick()
    await flush(12); app.render()
    assert.ok(slotsCalls > before, '停止成功后必须调用 refreshMultiSlots 重拉 /slots')
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    const rowText = text(byTestId(app, 'dnp-callrow-chat-llamacpp')).replace(/\s+/g, ' ').trim()
    assert.ok(!/已加载/.test(rowText), '停止后调用表不应仍显示已加载：' + rowText)
  } finally { app.dispose() }
})

test('R6-UI-03/04：停止回执不再谎称关闭按需启动；切换弹窗不再谎称不停止已加载引擎', async () => {
  const runningSlot = { id: 'chat-llamacpp', backend: 'llamacpp', model: 'saved.gguf', name: 'saved', ready: true, running: true, via: 'router', enabled: true }
  const stoppedSlot = { ...runningSlot, ready: false, running: false, via: '' }
  const st = (stopped) => fixture({ rev: stopped ? 'rev-2' : 'rev-1', runtime: { slots: [stopped ? stoppedSlot : runningSlot], switching: false, busyGlobal: false, runtimeEnabled: true }, config: { ...fixture().config, backendPref: 'llamacpp-vulkan', runtimeEnabled: true }, inference: { ...fixture().inference, selected: 'llamacpp-vulkan' } })
  let stopped = false
  const app = harness((url, options) => {
    const u = String(url); const m = (options && options.method) || 'GET'
    if (u.endsWith('/slots')) return response({ ok: true, currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentSlotsUsed: 1, capabilities: [], taskCatalog: [], slots: [] })
    if (m === 'POST' && u.endsWith('/runtime/stop')) { stopped = true; return response({ ok: true, rev: 'rev-2', config: st(true).config, runtime: st(true).runtime, inference: st(true).inference }) }
    return response(st(stopped))
  })
  const app2 = harness(() => response(fixture({ runtime: { slots: [runningSlot], switching: false, busyGlobal: false, runtimeEnabled: true }, config: { ...fixture().config, backendPref: 'flm' }, inference: { ...fixture().inference, selected: 'flm' } })))
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-stop-btn').props.onClick()
    await flush(12); app.render()
    const toast = text(byTestId(app, 'dnp-toast')).replace(/\s+/g, ' ').trim()
    assert.match(toast, /策略保持不变/)
    assert.ok(!/关闭「按需启动」/.test(toast), '停止只停进程，不应回执说关闭按需启动：' + toast)
    await flush(6); app2.render()
    const radio = app2.nodes((n) => n.props && n.props.type === 'radio' && n.props.value === 'llamacpp-vulkan')[0]
    assert.ok(radio)
    radio.props.onChange(); app2.render()
    const modal = text(byTestId(app2, 'dnp-switch-confirm'))
    assert.match(modal, /切换会先停止当前已加载的推理引擎/)
    assert.ok(!modal.includes('不会打断正在运行的推理'), '弹窗必须如实说明会停止已加载引擎')
    assert.match(modal, /只改配置/)
  } finally { app.dispose(); app2.dispose() }
})

test('R6-UI-05：loadStore 仅由 owner 订阅控制轮询生命周期，被动订阅不阻止清理', async () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = src.indexOf('const loadStore = (() => {')
  const end = src.indexOf('/** 侧边栏图标：', start)
  assert.ok(start > 0 && end > start)
  const code = src.slice(start, end) + '\n;globalThis.__ls = loadStore'
  const m = { listener: null, intervalFn: null, intervals: 0, cleared: 0, fetches: 0 }
  const ctx = {
    ROUTE: '/plugins/dsh-npu/panel', LOAD_POLL_MS: 2000,
    document: { hidden: false, addEventListener(n, fn) { if (n === 'visibilitychange') m.listener = fn }, removeEventListener(n, fn) { if (n === 'visibilitychange' && m.listener === fn) m.listener = null } },
    fetch: async () => { m.fetches += 1; return { ok: true, json: async () => ({ ok: true, util: 1 }) } },
    setInterval: (fn) => { m.intervalFn = fn; m.intervals += 1; return 99 },
    clearInterval: () => { m.cleared += 1 }, console,
  }
  vm.createContext(ctx); vm.runInContext(code, ctx)
  const ls = ctx.__ls
  ls.subscribe(() => {}, false) // 面板被动订阅仍在
  const un = ls.subscribe(() => {}, true)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(m.intervals, 1)
  un()
  assert.equal(m.cleared, 1, 'owner 卸载后定时器必须清理')
  assert.equal(m.listener, null, 'visibilitychange 监听必须移除')
  const before = m.fetches
  await m.intervalFn()
  assert.equal(m.fetches, before, 'owner 卸载后残留定时器回调不得再发请求')
})

/* ------------------------------------------------------------ Runtime */

test('R6-RT-01：模型文件夹/路径名含 mmproj 时主模型仍被扫描出来', () => {
  const root = tmpDir('dnp-r6-modscan-')
  try {
    const gguf = path.join(root, 'Mods', 'GGUF')
    for (const folder of ['normal-model', 'mmproj-pack', 'mmproj']) {
      const d = path.join(gguf, folder); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'qwen3-4b.gguf'), Buffer.alloc(2048))
    }
    fs.mkdirSync(path.join(root, 'Mods'), { recursive: true }); fs.writeFileSync(path.join(root, 'Mods', 'loose.gguf'), Buffer.alloc(2048))
    const out = scanMods(path.join(root, 'Mods'))
    const folders = out.map((m) => m.folder).sort()
    assert.deepEqual(folders, ['', 'mmproj', 'mmproj-pack', 'normal-model'])
    assert.equal(looksLikeMmprojName('qwen3-4b.gguf'), false)
    assert.equal(looksLikeMmprojName(path.join(gguf, 'mmproj-pack', 'qwen3-4b.gguf')), false, '路径中的目录名 mmproj 不得触发误判')
    assert.equal(looksLikeMmprojName(path.join(gguf, 'x', 'mmproj-F16.gguf')), true)
  } finally { rmTmp(root) }
})

test('R6-RT-02：router 全局参数保留 KV 默认 -ctk/-ctv/-fa，且布尔 flag 不吞后续单横线选项', () => {
  const root = tmpDir('dnp-r6-routerkv-')
  try {
    ensureStartupArgsFile(root)
    const slot = { id: 'chat', backend: 'llamacpp-vulkan', model: 'D:/models/qwen3-4b.gguf', contextWindow: 4096, port: 50000 }
    const extra = argsForSlot(root)(slot)
    const out = filterRouterGlobalArgs(extra)
    const val = (flag) => out[out.indexOf(flag) + 1]
    assert.equal(val('-ctk'), 'q8_0')
    assert.equal(val('-ctv'), 'q8_0')
    assert.equal(val('-fa'), 'on')
    assert.ok(out.includes('--cache-ram') && out.includes('--slot-save-path'))
    assert.ok(!out.includes('D:/models/qwen3-4b.gguf'), 'owned 的 -m/路径仍必须过滤')
    assert.ok(!out.includes('{port}') && !out.includes('{ctx}'))
    assert.deepEqual(filterRouterGlobalArgs(['--no-webui', '-ctk', 'q8_0']), ['--no-webui', '-ctk', 'q8_0'])
    assert.deepEqual(filterRouterGlobalArgs(['--flash-attn', '--mlock']), ['--flash-attn', '--mlock'])
    assert.deepEqual(filterRouterGlobalArgs(['--threads', '-1']), ['--threads', '-1'])
  } finally { rmTmp(root) }
})

test('R6-RT-03：probe.invalidate 后旧 health build 晚到不得覆盖新缓存', async () => {
  const root = tmpDir('dnp-r6-probe-')
  const HW_OLD = { gpus: [{ name: 'OLD-GPU', vendor: 'amd', virtual: false }], npus: [], available: true }
  const HW_NEW = { gpus: [{ name: 'NEW-GPU', vendor: 'nvidia', virtual: false }], npus: [], available: true }
  let resolveFirst = null; let calls = 0
  const detect = () => { calls += 1; if (calls === 1) return new Promise((r) => { resolveFirst = r }); return Promise.resolve(HW_NEW) }
  try {
    const probe = createProbe({ getConfig: () => ({ schema: 2, dataRoot: root, slots: [] }), getBackend: () => null, getSupervisor: () => null, getLogFile: () => '', getHybrid: () => null, getModels: async () => ({ flm: [], gguf: [] }), detect, cacheMs: 60000 })
    const p1 = probe.health()
    await new Promise((r) => setImmediate(r))
    assert.equal(calls, 1)
    probe.invalidate()
    const h2 = await probe.health()
    assert.ok(JSON.stringify(h2).includes('NEW-GPU'))
    resolveFirst(HW_OLD)
    const h1 = await p1
    assert.ok(JSON.stringify(h1).includes('OLD-GPU'))
    const h3 = await probe.health()
    assert.ok(JSON.stringify(h3).includes('NEW-GPU'), 'invalidate 后旧 build 不得覆盖新缓存')
    assert.ok(!JSON.stringify(h3).includes('OLD-GPU'))
  } finally { rmTmp(root) }
})

test('R6-RT-04：普通 probe.invalidate 不丢 dxdiag 显存缓存；仅显式 hardware 刷新才清缓存', async () => {
  const cacheDir = tmpDir('dnp-r6-dxc-')
  const DX = ['Card name: AMD Radeon(TM) 8060S Graphics', 'Display Memory: 16282 MB', 'Dedicated Memory: 334 MB', 'Shared Memory: 15947 MB', ''].join('\r\n')
  const fakeExec = (exe, args, opts, cb) => { try { fs.writeFileSync(args[1], DX, 'utf8') } catch (e) { return cb(e) } cb(null, '', '') }
  const ps = async () => ({ gpus: [{ Name: 'AMD Radeon(TM) 8060S Graphics', PNPDeviceID: 'PCI\\VEN_1002&DEV_1900', DriverVersion: '1', AdapterRAM: 536870912 }], npus: [], vram: {}, loc: {} })
  try {
    await warmDxdiagVram({ cacheDir, execFile: fakeExec })
    const before = await detectHardware({ psJson: ps, cacheDir })
    assert.equal(before.gpus[0].vramMB, 16282)
    let cleared = 0
    const probe = createProbe({
      getConfig: () => ({ schema: 2, dataRoot: cacheDir, slots: [] }), getBackend: () => null, getSupervisor: () => null, getLogFile: () => '', getHybrid: () => null,
      getModels: async () => ({ flm: [], gguf: [] }), detect: () => detectHardware({ psJson: ps, cacheDir }),
      invalidateDetect: () => { cleared += 1; invalidateDxdiagVram(cacheDir) },
    })
    probe.invalidate()
    assert.equal(cleared, 0, '普通 invalidate（配置保存等）不应清掉 dxdiag 缓存')
    const after = await detectHardware({ psJson: ps, cacheDir })
    assert.equal(after.gpus[0].vramMB, 16282)
    probe.invalidate({ hardware: true })
    assert.equal(cleared, 1, '显式 hardware 刷新才清 dxdiag 缓存')
  } finally { invalidateDxdiagVram(cacheDir); rmTmp(cacheDir) }
})

/* ------------------------------------------------------------ Update */

test('R6-UPD-01：完整 .part（size===total）续传收到 416 时直接校验并收尾，不删完整文件', async () => {
  const total = 256 * 1024
  const body = Buffer.alloc(total); for (let i = 0; i < total; i += 1) body[i] = (i * 17 + 3) & 0xff
  const reqs = []
  const server = http.createServer((req, res) => {
    const range = String(req.headers.range || ''); reqs.push(range)
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (m) {
      const start = Number(m[1]); const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
      if (start >= total) { res.writeHead(416, { 'content-range': 'bytes */' + total, 'content-length': '0' }); res.end(); return }
      const part = body.subarray(start, end + 1)
      res.writeHead(206, { 'content-length': String(part.length), 'content-range': 'bytes ' + start + '-' + end + '/' + total }); res.end(part); return
    }
    res.writeHead(200, { 'content-length': String(total) }); res.end(body)
  })
  const port = await listen(server); const url = 'http://127.0.0.1:' + port + '/resume.gguf'
  const root = tmpDir('dnp-r6-resume-')
  try {
    const dest = path.join(root, 'Mods', 'GGUF', 'resume.gguf')
    fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest + '.part', body)
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url, file: 'resume.gguf', threads: 1 })
    assert.equal(r.ok, true)
    assert.equal(fs.readFileSync(dest).equals(body), true)
    assert.equal(fs.existsSync(dest + '.part'), false)
    assert.ok(reqs[0].startsWith('bytes=' + total + '-'))
  } finally { await closeSrv(server); rmTmp(root) }
})

test('R6-UPD-02：cleanupOldRuntimes 只清本变体残留，不动其它变体的 staging/old 目录', () => {
  const root = tmpDir('dnp-r6-cleanup-')
  try {
    const rt = path.join(root, 'runtimes'); fs.mkdirSync(rt, { recursive: true })
    const dirs = ['llama-vulkan', 'llama-vulkan.old-1700000000000', 'llama-vulkan.staging-1700000000000', 'llamacpp-vulkan-b11900', 'llama-cuda', 'llama-cuda.staging-1700000000000', 'llama-cuda.old-1700000000000', 'llamacpp-cuda-b12345']
    for (const d of dirs) fs.mkdirSync(path.join(rt, d), { recursive: true })
    const r = cleanupOldRuntimes(root, { variant: 'llamacpp-vulkan', keep: [path.join(rt, 'llama-vulkan')] })
    assert.ok(r.removed.includes('llama-vulkan.old-1700000000000'))
    assert.ok(r.removed.includes('llama-vulkan.staging-1700000000000'))
    assert.ok(r.removed.includes('llamacpp-vulkan-b11900'))
    assert.ok(!r.removed.some((x) => x.includes('cuda')), '不得删除 cuda 的任何目录')
    for (const keep of ['llama-vulkan', 'llama-cuda', 'llama-cuda.staging-1700000000000', 'llama-cuda.old-1700000000000', 'llamacpp-cuda-b12345']) assert.ok(fs.existsSync(path.join(rt, keep)), keep + ' 必须保留')
  } finally { rmTmp(root) }
})

test('R6-UPD-03：流式回退路径的进度回调异常立即原样上抛，不换镜像/轮次重试', async () => {
  const payload = Buffer.alloc(128 * 1024); for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 13 + 5) & 0xff
  const sha = crypto.createHash('sha256').update(payload).digest('hex')
  let requests = 0
  const server = http.createServer((req, res) => {
    requests += 1
    res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' }); res.end(payload)
  })
  const port = await listen(server); const url = 'http://127.0.0.1:' + port + '/fastflowlm_test.zip'
  const root = tmpDir('dnp-r6-stream-')
  try {
    const progress = []
    await assert.rejects(installFlmUpdate({
      dataRoot: root, version: '9.9.9', allowLoopbackForTest: true,
      asset: { name: 'fastflowlm_test.zip', url, size: payload.length, sha256: sha }, downloadRounds: 2,
      onProgress: (got, total) => { progress.push([got, total]); if (got > 0) throw new Error('progress-sink-boom') },
    }), (e) => {
      assert.equal(e.message, 'progress-sink-boom')
      assert.ok(!/下载镜像|直连与镜像/.test(e.message))
      return true
    })
    assert.ok(requests <= 2, '不得重试流式下载，实际请求数=' + requests)
    assert.equal(progress.length, 1)
    assert.ok(progress[0][0] > 0)
    assert.equal(progress[0][1], 0)
  } finally { await closeSrv(server); rmTmp(root) }
})

test('R6-UPD-04：check(true) 不复用安装前/进行中的旧检查结果，安装完成后状态刷新为最新', async () => {
  const dataRoot = tmpDir('dnp-r6-checkrace-')
  const ITEM = { id: 'llamacpp', label: 'llama.cpp', kind: 'llamacpp', current: 'b11900', latest: 'b12100', available: true, assets: { 'llamacpp-vulkan': { id: 'x', url: 'https://example.invalid/x.zip', name: 'x.zip', size: 1 } }, needs: {}, variants: [{ id: 'llamacpp-vulkan', installed: true, current: 'b11900', available: true }] }
  const FRESH = { ...ITEM, current: 'b12100', available: false, variants: [{ id: 'llamacpp-vulkan', installed: true, current: 'b12100', available: false }] }
  try {
    let releaseCheck = null; let releaseInstall = null; let checkCalls = 0; let installed = false
    const installGate = new Promise((r) => { releaseInstall = r })
    const uc = createUpdateCenter({
      dataRoot, log: () => {}, getMirror: () => 'off',
      checkFn: async () => {
        checkCalls += 1
        if (checkCalls === 1) return { checkedAt: 1, items: [ITEM], errors: [], mirror: 'off' }
        if (checkCalls === 2) { await new Promise((r) => { releaseCheck = r }); return { checkedAt: 2, items: [ITEM], errors: [], mirror: 'off' } }
        return { checkedAt: 3, items: installed ? [FRESH] : [ITEM], errors: [], mirror: 'off' }
      },
      installLlama: async () => { await installGate; installed = true; return { exe: 'D:/x/llama-server.exe', version: 'b12100', build: 'b12100', sha256: 'x' } },
    })
    await uc.check(true)
    assert.equal(uc.state().items[0].available, true)
    uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' })
    await new Promise((r) => setTimeout(r, 20))
    const pCheck = uc.check(true)
    await waitFor(() => !!releaseCheck, 500)
    assert.ok(releaseCheck, '第二次检查应在飞等待')
    releaseInstall()
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(checkCalls, 2, '安装收尾的 check(true) 必须排队而不是直接复用旧检查')
    releaseCheck()
    await pCheck
    const ok = await waitFor(() => uc.state().progress && uc.state().progress.state === 'done' && uc.state().items[0].available === false, 1500)
    assert.ok(ok, '安装完成后 state.items 必须是新结果：' + JSON.stringify(uc.state().items[0]))
    assert.equal(uc.state().items[0].current, 'b12100')
    assert.ok(checkCalls >= 3)
  } finally { rmTmp(dataRoot) }
})

// 最小 store zip 构造（同 update repro-05）
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; t[n] = c >>> 0 } return t })()
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ b[i]) & 0xff]; return (c ^ 0xffffffff) >>> 0 }
function makeZip(entries) {
  const locals = []; const centrals = []; let offset = 0
  for (const { name, data } of entries) {
    const nb = Buffer.from(name); const db = Buffer.from(data == null ? '' : data); const crc = crc32(db)
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt32LE(crc, 14); l.writeUInt32LE(db.length, 18); l.writeUInt32LE(db.length, 22); l.writeUInt16LE(nb.length, 26)
    locals.push(Buffer.concat([l, nb, db]))
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(db.length, 20); c.writeUInt32LE(db.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([c, nb])); offset += locals[locals.length - 1].length
  }
  const centralBuf = Buffer.concat(centrals); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

test('R6-UPD-05：更新目录交换第二次 rename 失败时回滚旧版本，不留只有 .old-* 的半安装态', async () => {
  const root = tmpDir('dnp-r6-rollback-')
  const rt = path.join(root, 'runtimes'); const dest = path.join(rt, 'llama-vulkan')
  fs.mkdirSync(dest, { recursive: true })
  fs.writeFileSync(path.join(dest, 'llama-server.exe'), 'OLD-BUILD-B11871')
  fs.writeFileSync(path.join(dest, '.version'), 'b11871\n')
  const zipBuf = makeZip([{ name: 'llama-server.exe', data: 'NEW-BUILD-B12100' }, { name: 'ggml.dll', data: 'dll' }])
  const assetName = 'llama-b12100-bin-win-vulkan-x64.zip'
  fs.writeFileSync(path.join(rt, assetName), zipBuf)
  const sha = crypto.createHash('sha256').update(zipBuf).digest('hex')
  const asset = { name: assetName, url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12100/' + assetName, size: zipBuf.length, sha256: sha }
  const origRename = fs.renameSync
  let failures = 0
  fs.renameSync = function (src, dst) {
    if (path.resolve(String(dst)) === path.resolve(dest)) { failures += 1; const e = new Error('EPERM: simulated);'); e.code = 'EPERM'; throw e }
    return origRename.apply(fs, arguments)
  }
  try {
    await assert.rejects(installLlamaUpdate({ dataRoot: root, backendId: 'llamacpp-vulkan', build: 'b12100', asset }), /EPERM/)
    assert.ok(failures >= 1)
    assert.equal(fs.existsSync(path.join(dest, 'llama-server.exe')), true, '旧目录必须回滚到固定路径')
    assert.equal(fs.readFileSync(path.join(dest, 'llama-server.exe'), 'utf8'), 'OLD-BUILD-B11871')
    assert.equal(installedBuildOfBackend(rt, 'llamacpp-vulkan'), 'b11871')
    assert.deepEqual(fs.readdirSync(rt).filter((n) => /^llama-vulkan\.old-/.test(n)), [], '旧备份目录应在回滚后清理')
  } finally { fs.renameSync = origRename; rmTmp(root) }
})

test('R6-UPD-06：带 :443/尾点等写法的 huggingface.co 直连被规范化识别并改写为镜像', () => {
  for (const u of ['https://huggingface.co:443/org/repo/resolve/main/x.gguf', 'https://HuggingFace.co./org/repo/resolve/main/x.gguf']) {
    assert.equal(isDirectHuggingFace(u), true, u)
    const r = normalizeSource(u)
    assert.equal(r.rewritten, true, u)
    assert.match(r.url, /^https:\/\/hf-mirror\.com\/org\/repo\/resolve\/main\/x\.gguf$/)
  }
  assert.equal(isDirectHuggingFace('https://huggingface.co.evil.example/x'), false)
  assert.equal(isDirectHuggingFace('https://hf-mirror.com/x'), false)
  assert.equal(normalizeSource('https://example.com/x').rewritten, false)
})

test('R6-UPD-07：并发 downloadModel 被互斥拒绝，不会覆盖 _dlAbort 导致取消失效', async () => {
  const data = Buffer.alloc(32 * 1024, 7)
  const server = http.createServer((req, res) => {
    setTimeout(() => { res.writeHead(200, { 'content-length': String(data.length) }); res.end(data) }, 120)
  })
  const port = await listen(server); const url = 'http://127.0.0.1:' + port + '/a.gguf'
  const root = tmpDir('dnp-r6-conc-')
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const pA = svc.downloadModel({ url, file: 'a.gguf', threads: 1 })
    const pB = svc.downloadModel({ url, file: 'b.gguf', threads: 1 })
    await assert.rejects(pB, (e) => e.code === 'DOWNLOAD_IN_PROGRESS')
    const rA = await pA
    assert.equal(rA.ok, true)
    const dest = path.join(root, 'Mods', 'GGUF', 'a.gguf')
    assert.equal(fs.existsSync(dest), true)
    assert.equal(fs.existsSync(path.join(root, 'Mods', 'GGUF', 'b.gguf')), false)
  } finally { await closeSrv(server); rmTmp(root) }
})

test('R6-UPD-08：陈旧 meta 标记的完成区间未被 .part 实际长度覆盖时丢弃进度并重下完整文件', async () => {
  const total = 8 * 1024 * 1024
  const body = Buffer.alloc(total); for (let i = 0; i < total; i += 1) body[i] = (i * 131 + 17) & 0xff
  const threads = 4
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) { res.writeHead(200, { 'content-length': String(total) }); res.end(body); return }
    const start = Number(m[1]); const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
    const part = body.subarray(start, end + 1)
    res.writeHead(206, { 'content-length': String(part.length), 'content-range': 'bytes ' + start + '-' + end + '/' + total }); res.end(part)
  })
  const port = await listen(server); const url = 'http://127.0.0.1:' + port + '/stale.gguf'
  const root = tmpDir('dnp-r6-stalemeta-')
  try {
    const dest = path.join(root, 'Mods', 'GGUF', 'stale.gguf')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest + '.part', Buffer.alloc(0))
    fs.writeFileSync(dest + '.part.meta', JSON.stringify({ total, threads, done: [0, 3] }))
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url, file: 'stale.gguf', threads })
    assert.equal(r.ok, true)
    const got = fs.readFileSync(r.file)
    assert.equal(got.length, total)
    assert.equal(got.equals(body), true, '陈旧 meta 不得让未写区间保持全 0')
  } finally { await closeSrv(server); rmTmp(root) }
})
