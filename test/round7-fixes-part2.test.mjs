/**
 * 第七轮审查回归（二）：Router / Service / Control / UI 专题确认缺陷。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'

import { buildPresetIni } from '../lib/router-agent.mjs'
import { createInferenceManager, activeSlots } from '../lib/inference.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { ensureRuntime, installed, readRuntimeVersion, RUNTIMES, LLAMACPP_BUILD } from '../lib/runtimes.mjs'
import { runtimeDir, runtimesDir, strataModsDir, strataTerminalDir, strataCacheDir } from '../lib/paths.mjs'
import { updateStrata, installStrataVariant } from '../lib/strata-install.mjs'
import { resolveStrataLauncher, strataPresetFor, strataServeConfigPath } from '../lib/strata.mjs'
import { createStrataService } from '../lib/strata-service.mjs'
import { ConfigStore } from '../lib/config.mjs'
import { parseDeviceEvidence, compareBinding } from '../lib/devices.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'
import { slotFamilyOfBackend, modelFamilyOfBackend, modelFamilyOfModel, isStrataBackend } from '../lib/config.mjs'
import { supportsMultiModel, singleModelReason, slotQuota } from '../lib/capability.mjs'
import { ApiError } from '../lib/panel-api.mjs'
import { fixture, response, deferred, flush, harness, boot, byTestId, byInputId, text } from './client-harness.mjs'

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const rmTmp = (d) => { try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } }
const listen = (srv) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)) })
const closeSrv = (srv) => new Promise((resolve) => { try { srv.closeAllConnections?.() } catch { /* ignore */ } if (!srv) return resolve(); srv.close(() => resolve()) })

test('R7-RI-01：router INI 参数优先级为模板 < 结构字段/preset < extraArgs，用户 n-gpu-layers 不被模板 all 覆盖', () => {
  const slot = {
    id: 'chat-llamacpp', alias: 'chat', role: 'chat', model: 'D:/mods/tiny.gguf', backend: 'llamacpp-cuda',
    contextWindow: 32768, args: ['-m', '{model}', '--port', '{port}', '--host', '127.0.0.1', '-c', '4096', '-ngl', 'all', '--no-webui'],
    preset: { 'ctx-size': '32768', 'n-gpu-layers': '0', temp: '0.7' }, extraArgs: [],
  }
  const { text } = buildPresetIni([slot])
  const kv = {}
  for (const line of text.split(/\r?\n/)) { const m = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line); if (m) kv[m[1]] = m[2] }
  assert.equal(kv['n-gpu-layers'], '0', 'preset 必须覆盖模板 -ngl all')
  assert.equal(kv['ctx-size'], '32768')
  assert.equal(kv['temp'], '0.7')
})

test('R7-RI-02：从 Strata 切到 llama.cpp 不跨槽位空间复用，新框架有活跃槽位并被预热', async () => {
  const root = tmp('dnp-r7-ri02-')
  try {
    const MODEL = path.join(root, 'Qwen4-35B-A3B-Coder.gguf'); fs.writeFileSync(MODEL, Buffer.alloc(32))
    let cfg = { provider: 'npu-local', displayName: 'test', schema: 2, dataRoot: root, backendPref: 'strata-cuda', mode: 'gpu', hybrid: { enabled: false, mode: 'oga' }, runtimeEnabled: true, runtimePaths: {}, flmExe: '', llamaExe: '', exePath: '', pinned: { 'strata-cuda': MODEL }, slots: [{ id: 'main-strata-cuda', backend: 'strata-cuda', model: MODEL, alias: 'chat', role: 'chat', enabled: true, llm: true, contextWindow: 4096, args: [] }] }
    let rev = 1
    const store = { get: () => cfg, revision: () => 'rev-' + rev, models: undefined, save: (patch) => { cfg = structuredClone(patch); rev += 1; return { warnings: [], changed: true } } }
    const service = { root: '', flmExe: '', llamaExe: '', chosen: null, exe: '', devices: [], async prepare(id) { return { chosen: { id, label: id }, exe: 'D:/fake/' + id + '.exe', devices: [], skipped: [] } }, activate() {}, find(name) { return String(name || '') === MODEL ? { path: MODEL } : null }, slotFor(backend, filePath, opts = {}) { return { id: (opts.slotId || 'main') + '-' + backend, backend, model: filePath, alias: opts.alias || 'chat', name: 'qwen4', role: opts.role || 'chat', contextWindow: opts.contextWindow || 4096, idleSec: opts.idleSec, enabled: true, llm: true, args: ['-m', '{model}'] } }, flmSpawnEnv: () => ({}) }
    const ensured = []
    const updates = []
    const supervisor = { opts: { runtimeEnabled: true }, slots: new Map(), status: () => ({ switching: false, slots: [] }), withExclusive(fn) { return Promise.resolve().then(fn) }, killAll() {}, updateSlots(list) { updates.push(list) }, async ensure(id) { ensured.push(id) } }
    const manager = createInferenceManager({ store, service, supervisor, apply: () => {}, models: async () => ({ flm: [], gguf: [] }), log: () => {}, ogaInspect: async () => ({ ready: false }) })
    const res = await manager.switchBackend({ id: 'llamacpp-cuda', model: MODEL, load: true })
    assert.equal(res.ok, true)
    assert.equal(cfg.backendPref, 'llamacpp-cuda')
    const active = activeSlots(cfg)
    assert.ok(active.length >= 1, '切换后必须有当前框架活跃槽位')
    assert.equal(active[0].backend, 'llamacpp-cuda')
    assert.ok(updates.some((list) => list.some((s) => s.id === 'main-llamacpp-cuda')))
    assert.ok(ensured.includes('main-llamacpp-cuda'), '新框架槽位应被预热')
    assert.ok(cfg.slots.some((s) => s.id === 'main-strata-cuda' && s.backend === 'strata-cuda'), 'Strata 槽位保留但不得冒充 llama.cpp 槽位')
  } finally { rmTmp(root) }
})

test('R7-RI-03：router 全局参数过滤识别等号形态自管参数且不误伤 --model-draft 等合法参数', async () => {
  const { filterRouterGlobalArgs } = await import('../index.js')
  const out = filterRouterGlobalArgs(['-m', 'a.gguf', '--alias', 'a', '--port=0', '--host=127.0.0.1', '-c=4096', '--ctx-size=8192', '--model-draft', 'draft.gguf', '--no-webui', '-ctk', 'q8_0', '-ctv', 'q8_0', '-fa', 'on'])
  assert.ok(!out.includes('--port=0'))
  assert.ok(!out.includes('--host=127.0.0.1'))
  assert.ok(!out.includes('-c=4096'))
  assert.ok(!out.includes('--ctx-size=8192'))
  assert.ok(out.includes('--no-webui'))
  assert.equal(out[out.indexOf('-ctk') + 1], 'q8_0')
  assert.equal(out[out.indexOf('-ctv') + 1], 'q8_0')
  assert.equal(out[out.indexOf('-fa') + 1], 'on')
  assert.ok(out.includes('--model-draft'), '合法前缀参数 --model-draft 不得被自管参数过滤吞掉')
})

test('R7-SVC-01：单线程续传收到短 206 时不把半截文件当成功，明确失败且不产出截断模型', async () => {
  const FULL = Buffer.alloc(100); for (let i = 0; i < 100; i += 1) FULL[i] = (i * 7 + 3) % 251
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    if (m && m[1] === '40') {
      const bodyPart = FULL.subarray(40, 50)
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 40-49/100', 'content-length': String(bodyPart.length) }); res.end(bodyPart); return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(FULL.length) }); res.end(FULL)
  })
  const port = await listen(server); const root = tmp('dnp-r7-svc01-')
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const dest = path.join(root, 'Mods', 'GGUF', 'tiny.gguf'); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest + '.part', FULL.subarray(0, 40))
    await assert.rejects(svc.downloadModel({ url: 'http://127.0.0.1:' + port + '/tiny.gguf', file: 'tiny.gguf' }), /下载不完整/)
    assert.equal(fs.existsSync(dest), false, '不得产出 50 字节截断模型')
    assert.equal(svc.download && svc.download.state, 'error')
  } finally { await closeSrv(server); rmTmp(root) }
})

test('R7-SVC-05：206 Content-Range 起始偏移与续传请求不符时中止，不写平移错位文件', async () => {
  const FULL = Buffer.alloc(120); for (let i = 0; i < 120; i += 1) FULL[i] = (i * 11 + 5) % 251
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    if (m && m[1] === '40') {
      const bodyPart = FULL.subarray(20, 120)
      res.writeHead(206, { 'content-range': 'bytes 20-119/120', 'content-length': String(bodyPart.length) }); res.end(bodyPart); return
    }
    res.writeHead(200, { 'content-length': String(FULL.length) }); res.end(FULL)
  })
  const port = await listen(server); const root = tmp('dnp-r7-svc05-')
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const dest = path.join(root, 'Mods', 'GGUF', 'shift.gguf'); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest + '.part', FULL.subarray(0, 40))
    await assert.rejects(svc.downloadModel({ url: 'http://127.0.0.1:' + port + '/shift.gguf', file: 'shift.gguf' }), /范围不符/)
    assert.equal(fs.existsSync(dest), false, '偏移不符不得落盘为成功模型')
  } finally { await closeSrv(server); rmTmp(root) }
})

test('R7-SVC-02：ensureRuntime 暂存安装，附加包失败保留旧版本完整且不留半新半旧目录', async () => {
  const temp = tmp('dnp-r7-svc02-')
  const packDir = path.join(temp, 'pack'); const dataRoot = path.join(temp, 'data'); fs.mkdirSync(packDir, { recursive: true }); fs.mkdirSync(path.join(dataRoot, 'runtimes'), { recursive: true })
  let server = null
  try {
    const id = 'llamacpp-cuda'; const r = RUNTIMES[id]; const root = runtimesDir(dataRoot); const fixed = runtimeDir(root, id)
    fs.mkdirSync(fixed, { recursive: true })
    fs.writeFileSync(path.join(fixed, 'llama-server.exe'), 'OLD-WORKING-EXE'); fs.writeFileSync(path.join(fixed, 'cudart64_12.dll'), 'OLD-CUDART-DLL'); fs.writeFileSync(path.join(fixed, '.version'), 'b11800\n')
    fs.writeFileSync(path.join(packDir, 'llama-server.exe'), 'NEW-BUILD-EXE')
    const mainZip = path.join(temp, r.file)
    execFileSync('tar', ['-a', '-cf', mainZip, '-C', packDir, 'llama-server.exe'], { windowsHide: true })
    const mainBuf = fs.readFileSync(mainZip); const mainSha = crypto.createHash('sha256').update(mainBuf).digest('hex')
    server = http.createServer((req, res) => {
      if (req.url === '/' + LLAMACPP_BUILD + '/' + r.file) { res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(mainBuf.length) }); res.end(mainBuf); return }
      res.writeHead(500); res.end('simulated cudart failure')
    })
    const port = await listen(server)
    const opts = { root, dataRoot, force: true, allowMissingSha: true, sha256: mainSha, baseUrl: 'http://127.0.0.1:' + port, allowLoopbackForTest: true }
    await assert.rejects(ensureRuntime(id, opts), /HTTP 500/)
    assert.equal(fs.readFileSync(path.join(fixed, 'llama-server.exe'), 'utf8'), 'OLD-WORKING-EXE', '失败后旧版 exe 必须完整保留')
    assert.equal(fs.readFileSync(path.join(fixed, 'cudart64_12.dll'), 'utf8'), 'OLD-CUDART-DLL')
    assert.equal(readRuntimeVersion(fixed).trim(), 'b11800')
    assert.ok(installed(root, id), '旧版仍应被 installed() 识别')
    assert.ok(!fs.readdirSync(root).some((n) => /\.staging-/.test(n)), '失败后不得留下暂存目录')
    const again = await ensureRuntime(id, { root, dataRoot, allowMissingSha: true, sha256: mainSha, baseUrl: 'http://127.0.0.1:' + port, allowLoopbackForTest: true })
    assert.equal(again.downloaded, false)
    assert.equal(fs.readFileSync(again.exe, 'utf8'), 'OLD-WORKING-EXE')
  } finally { await closeSrv(server); rmTmp(temp) }
})

test('R7-SVC-03：updateStrata / installStrataVariant 使用自定义 strataExe，更新后按同一 launcher 探测', async () => {
  const temp = tmp('dnp-r7-svc03-'); const dataRoot = path.join(temp, 'data'); const custom = path.join(temp, 'custom-strata')
  fs.mkdirSync(path.join(custom, 'python'), { recursive: true }); fs.writeFileSync(path.join(custom, 'python', 'python.exe'), 'fake'); fs.writeFileSync(path.join(custom, 'strata.py'), 'fake')
  try {
    const launcher = resolveStrataLauncher(custom, process.env, { dataRoot })
    assert.ok(launcher && launcher.python && launcher.script)
    let spawnCalls = 0
    const mockSpawn = () => {
      spawnCalls += 1
      const child = new EventEmitter(); child.pid = 4242; child.stdout = new PassThrough(); child.stderr = new PassThrough()
      setImmediate(() => { try { child.stdout.end() } catch { /* ignore */ }; try { child.stderr.end() } catch { /* ignore */ }; child.emit('close', 0, null) })
      return child
    }
    const upd = await updateStrata({ dataRoot, strataExe: custom, spawn: mockSpawn, probe: async () => ({ available: true, version: '0.2.28' }), timeoutMs: 5000 })
    assert.equal(upd.ok, true)
    assert.equal(upd.version, '0.2.28')
    assert.equal(spawnCalls, 1)
    let execCalls = 0
    const mockExec = (exe, args, opts, cb) => { execCalls += 1; const child = { on() {} }; setImmediate(() => cb(null, '{"ok":true}', '')); return child }
    const varRes = await installStrataVariant('strata-hip', { dataRoot, strataExe: custom, execFile: mockExec, probe: async () => ({ available: true, version: '0.2.28' }), timeoutMs: 5000 })
    assert.equal(varRes.ok, true)
    assert.equal(varRes.variant, 'strata-hip')
    assert.equal(execCalls, 1)
  } finally { rmTmp(temp) }
  const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok((idxSrc.match(/strataExe: cfg\(\)\.strataExe \|\| ''/g) || []).length >= 2, 'index 的更新与变体安装入口必须传 cfg().strataExe')
})

test('R7-SVC-04：stopAll 同步登记 pending 并等待/回收启动中的 serve 子进程，不留下孤儿', async () => {
  const temp = tmp('dnp-r7-svc04-'); const dataRoot = path.join(temp, 'data'); const terminal = path.join(temp, 'terminal')
  fs.mkdirSync(path.join(terminal, 'python'), { recursive: true }); fs.writeFileSync(path.join(terminal, 'python', 'python.exe'), 'fake'); fs.writeFileSync(path.join(terminal, 'strata.py'), 'fake')
  const modelPath = path.join(strataModsDir(dataRoot), 'models', 'demo.gguf'); fs.mkdirSync(path.dirname(modelPath), { recursive: true }); fs.writeFileSync(modelPath, 'fake-model')
  const slot = { id: 'chat', backend: 'strata', model: modelPath, serveModel: modelPath, contextWindow: 4096, preset: {}, extraArgs: [] }
  const preset = strataPresetFor(slot.id)
  const launcher = { root: terminal, python: path.join(terminal, 'python', 'python.exe'), script: path.join(terminal, 'strata.py') }
  const cfgPath = strataServeConfigPath(launcher, preset, { dataDir: strataModsDir(dataRoot) })
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true }); fs.writeFileSync(cfgPath, JSON.stringify({ model_path: modelPath, args: ['--model', modelPath, '--max-ctx', '4096'], gpu: '' }))
  const serveChildren = []; let nextPid = 40000
  const makeChild = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = nextPid++; c.exitCode = null; c.killed = false; c.kill = () => { c.killed = true; if (c.exitCode == null) { c.exitCode = 0; c.emit('exit', 0, 'SIGTERM') } return true }; return c }
  const reply = (child, txt, ms) => { setTimeout(() => { child.stdout.write(txt + '\n'); child.stdout.end(); setTimeout(() => child.emit('close', 0, null), 5) }, ms) }
  const mockSpawn = (exe, args) => {
    const child = makeChild(); const cmd = args[1]
    if (cmd === 'serve') { serveChildren.push(child); setTimeout(() => child.stdout.write(JSON.stringify({ event: 'ready', bound_port: 18099, model_id: 'mock-model', api_url: 'http://127.0.0.1:18099' }) + '\n'), 5) }
    else reply(child, JSON.stringify({ ok: true, running: [], files: [] }), 5)
    return child
  }
  try {
    const svc = createStrataService({ getConfig: () => ({ dataRoot, strataExe: terminal }), log: () => {}, spawn: mockSpawn })
    // 场景 A：start 后同 tick stopAll，必须在启动前取消
    const pA = svc.start(slot)
    const stopA = await svc.stopAll()
    const startA = await pA
    assert.equal(startA.ok, false, '停止期间启动应被取消')
    assert.equal(serveChildren.length, 0, '同 tick stopAll 后不得再拉起 serve 进程')
    assert.equal(svc.snapshot().length, 0)
    // 场景 B：start 进行中 stopAll，停止返回后所有已 spawn 的 serve 子进程必须已被终止
    const pB = svc.start(slot)
    await new Promise((r) => setTimeout(r, 25))
    const stopB = await svc.stopAll()
    const startB = await pB
    assert.ok(startB && typeof startB.ok === 'boolean')
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(serveChildren.length >= 1, '场景 B 应覆盖已/正在启动的 serve 进程')
    assert.ok(serveChildren.every((c) => c.killed === true || c.exitCode != null), 'stopAll 返回后不得留下存活的 serve 子进程')
    assert.equal(svc.snapshot().length, 0)
    assert.equal(typeof stopA.stopped, 'number'); assert.equal(typeof stopB.stopped, 'number')
  } finally { rmTmp(temp) }
})

test('R7-CTL-01：switchBackend 的整份替换提交前复核 revision，并发面板写入不被覆盖', async () => {
  const root = tmp('dnp-r7-ctl01-')
  try {
    const file = path.join(root, 'dsh-npu.json'); const store = new ConfigStore({ file }); store.load(); store.save({ displayName: 'OriginalName', dismissedHints: [] })
    let releasePrepare; let enteredPrepare
    const gate = new Promise((r) => { releasePrepare = r }); const prepareEntered = new Promise((r) => { enteredPrepare = r })
    const service = { root, flmExe: '', llamaExe: '', async prepare(id) { enteredPrepare(id); await gate; return { chosen: { id, label: 'FLM' }, exe: 'fake-flm.exe', devices: [], skipped: [] } }, activate() {} }
    const supervisor = { opts: { runtimeEnabled: true }, status: () => ({ slots: [], busyGlobal: 0 }), killAll() {}, updateSlots() {}, ensure: async () => {}, async withExclusive(fn) { return await fn() } }
    const manager = createInferenceManager({ store, service, supervisor, apply: () => {}, log: () => {}, models: async () => ({ flm: [{ id: 'fake-tag', name: 'FakeTag', ctx: 8192, installed: true }], gguf: [], strata: [] }) })
    const switching = manager.switchBackend({ id: 'flm', model: 'fake-tag' })
    await prepareEntered
    const cur = store.get(); const list = Array.isArray(cur.dismissedHints) ? cur.dismissedHints.slice() : []; list.push('hint-from-concurrent-click'); store.save({ dismissedHints: list.slice(-50) })
    store.save({ displayName: 'RenamedDuringSwitch' })
    releasePrepare()
    await assert.rejects(switching, (e) => e && e.status === 409)
    const final = store.get(); const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const c of [final, disk]) {
      assert.equal(c.displayName, 'RenamedDuringSwitch', '并发 displayName 修改必须保留')
      assert.ok((c.dismissedHints || []).includes('hint-from-concurrent-click'), '并发 dismissedHints 修改必须保留')
    }
    const flm = store.get()
    assert.notEqual(flm.backendPref, 'flm', '冲突失败后不得提交切换结果')
  } finally { rmTmp(root) }
})

test('R7-CTL-02：prepare 与 hardware 共享单飞探测（带 cacheDir），同时保持 prepare 不提交状态', async (t) => {
  const root = tmp('dnp-r7-ctl02-')
  try {
    const calls = []
    const svc = new BackendService({
      root, pref: 'llamacpp-vulkan', log: () => {},
      inject: {
        detectHardware: async (opts) => { calls.push({ opts }); await new Promise((r) => setTimeout(r, 25)); return { gpus: [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }], npus: [], available: true } },
        installed: () => '', probeDevices: async () => ({ ok: true, devices: [] }),
      },
    })
    const hwP = svc.hardware(); const prepP = svc.prepare('llamacpp-vulkan')
    await Promise.all([hwP, prepP])
    assert.equal(calls.length, 1, 'hardware()+prepare() 并发只探测一次')
    assert.equal(calls[0].opts && calls[0].opts.cacheDir, root, '探测必须传 cacheDir 读 dxdiag 缓存')
    assert.ok(svc.hw && svc._hwAt > 0, 'hardware() 提交缓存')
    svc.invalidateHardware()
    assert.equal(svc.hw, null)
    await svc.prepare('llamacpp-vulkan')
    assert.equal(calls.length, 2)
    assert.equal(svc.hw, null, 'prepare 自身不得提交 this.hw')
    await svc.hardware()
    assert.equal(calls.length, 2, '紧随 prepare 的 hardware() 应复用刚探测结果，不再重复探测')
    assert.ok(svc.hw, 'hardware() 等结果后提交缓存')
  } finally { rmTmp(root) }
})

test('R7-CTL-03：ROCm 绑定的合法 ROCm0 与日志证据 HIP0 视为一致，但不同序号仍不一致', () => {
  const logs = ['ggml_cuda_init: found 1 ROCm devices:', '  Device 0: AMD Radeon RX 9070 XT, gfx1201', 'using device HIP0: AMD Radeon RX 9070 XT', 'load_tensors: offloaded 33/33 layers to GPU'].join('\n')
  const ev = parseDeviceEvidence(logs)
  assert.equal(ev.deviceId, 'HIP0'); assert.equal(ev.onGpu, true)
  assert.equal(compareBinding('ROCm0', ev).ok, true, 'ROCm0 与 HIP0 是同一设备')
  assert.equal(compareBinding('HIP0', ev).ok, true)
  assert.equal(compareBinding('ROCm1', ev).ok, false, '序号不同必须仍判不一致')
})

test('R7-CTL-04：runtime stopped 返回可恢复错误而非 warming，不诱导无限重试', async () => {
  const STOP_MSG = '推理已停止：面板里的「按需启动」开关当前是关闭的，所以不会自动拉起模型进程。恢复方法：在 dsh-npu 面板点「启动推理」（或发送 POST /npu/runtime/start）。'
  const slot = { id: 'chat', model: 'chat', alias: 'chat', role: 'chat', backend: 'llamacpp-cuda', contextWindow: 8192, enabled: true, llm: true, embed: false, mmproj: '', tasks: ['chat', 'translate'] }
  let fetchCalls = 0
  const defsA = createAgentToolDefs({
    getConfig: () => ({ slots: [slot], backendPref: '' }),
    getStatus: () => ({ runtimeEnabled: false, slots: [{ ...slot, ready: false, running: false }] }),
    getFrontUrl: () => 'http://127.0.0.1:1/v1',
    ensureSlot: async () => { const e = new Error(STOP_MSG); e.status = 503; throw e },
    fetchImpl: async () => { fetchCalls += 1; throw new Error('不应发请求') }, log: () => {},
  })
  const outA = await defsA.find((d) => d.name === 'npu_run').execute({ prompt: 'hello', task: 'translate' })
  assert.match(outA, /调用未成功：推理已停止/)
  assert.ok(!/正在加载模型|20–30 秒|已开始后台加载/.test(outA), '永久停止不得伪装成 warming')
  assert.equal(fetchCalls, 0)
  assert.match(outA, /启动推理|runtime\/start/)
  // ready=false 但状态未标 runtimeEnabled=false：ensureSlot 立即抛停止 503 也必须直接报原因
  const defsB = createAgentToolDefs({
    getConfig: () => ({ slots: [slot], backendPref: '' }),
    getStatus: () => ({ slots: [{ ...slot, ready: false, running: false }] }),
    getFrontUrl: () => 'http://127.0.0.1:1/v1',
    ensureSlot: async () => { const e = new Error(STOP_MSG); e.status = 503; throw e },
    fetchImpl: async () => { fetchCalls += 1; throw new Error('不应发请求') }, log: () => {},
  })
  const outB = await defsB.find((d) => d.name === 'npu_run').execute({ prompt: 'hello', task: 'translate' })
  assert.match(outB, /推理已停止/)
  assert.ok(!/正在加载模型|20–30 秒|已开始后台加载/.test(outB))
  assert.equal(fetchCalls, 0)
  // 直接 HTTP 503（MCP 路径）也只报停止错误
  let n = 0
  const defsC = createAgentToolDefs({
    getConfig: () => ({ slots: [slot], backendPref: '' }),
    getStatus: () => ({ slots: [{ ...slot, ready: true, running: true }] }),
    getFrontUrl: () => 'http://127.0.0.1:1/v1',
    fetchImpl: async () => { n += 1; return { ok: false, status: 503, text: async () => JSON.stringify({ error: { message: STOP_MSG } }) } }, log: () => {},
  })
  const outC = await defsC.find((d) => d.name === 'npu_run').execute({ prompt: 'hello', task: 'translate' })
  assert.equal(n, 1)
  assert.match(outC, /推理已停止/)
  assert.ok(!/正在加载模型|20–30 秒/.test(outC))
  const mcpSrc = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8')
  assert.match(mcpSrc, /\.\.\.\(\/\^调用未成功\/\.test\(resultText\) \? \{ isError: true \} : \{\}\)/)
})

test('R7-UI-01：409 冲突后手动刷新会重载服务器最新设置草稿，再次保存不覆盖其它窗口修改', async () => {
  let conflictOnce = true
  const base = fixture()
  let server = { ...base, rev: 'rev-1', config: { ...base.config, displayName: '原名', frontPort: 0, lanAccess: false, lanNoAuth: false } }
  const posted = []
  const app = await boot((url, options) => {
    const u = String(url)
    if (options.method === 'POST' && u.endsWith('/config')) {
      posted.push(JSON.parse(options.body))
      if (conflictOnce) { conflictOnce = false; return response({ ok: false, error: { message: '配置已被其他窗口修改，请刷新后重试' } }, 409) }
      const patch = JSON.parse(options.body).patch || {}
      server = { ...server, rev: 'rev-3', config: { ...server.config, ...patch, lanAddresses: server.config.lanAddresses } }
      return response({ ok: true, config: server.config, rev: server.rev })
    }
    return response(server)
  })
  try {
    byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
    byInputId(app, 'dnp-display-name').props.onChange({ target: { value: 'A 窗口的修改' } }); app.render()
    server = { ...server, rev: 'rev-2', config: { ...server.config, displayName: 'B 窗口的修改', frontPort: 48700, lanAccess: true } }
    byTestId(app, 'dnp-settings-save').props.onClick(); await flush(6); app.render()
    assert.ok(byTestId(app, 'dnp-conflict'))
    byTestId(app, 'dnp-refresh-top').props.onClick(); await flush(8); app.render()
    assert.equal(byInputId(app, 'dnp-display-name').props.value, 'B 窗口的修改', '刷新后显示服务器最新 displayName')
    assert.equal(String(byInputId(app, 'dnp-port').props.value), '48700')
    assert.equal(String(byTestId(app, 'dnp-lanAccess').props['aria-checked']), 'true')
    byTestId(app, 'dnp-settings-save').props.onClick(); await flush(8); app.render()
    const second = posted[1] && posted[1].patch
    assert.ok(second)
    assert.equal(second.displayName, 'B 窗口的修改')
    assert.equal(second.frontPort, 48700)
    assert.equal(second.lanAccess, true)
    assert.equal(server.config.displayName, 'B 窗口的修改')
    assert.equal(server.config.frontPort, 48700)
    assert.equal(server.config.lanAccess, true)
  } finally { app.dispose() }
})

test('R7-UI-02：已有 chat-llamacpp-vulkan 时，模型库自动加入与切换变体后添加 chat 复用既有槽位 id 不再 409', async () => {
  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const startKey = 'addSlot: async (body) => {'
  const s0 = indexSrc.indexOf(startKey); assert.ok(s0 >= 0)
  const braceStart = indexSrc.indexOf('{', s0); let depth = 0; let end = -1
  for (let i = braceStart; i < indexSrc.length; i += 1) { const ch = indexSrc[i]; if (ch === '{') depth += 1; else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break } } }
  const handlerSource = '(' + indexSrc.slice(s0 + 'addSlot: '.length, end + 1) + ')'
  function makeAddSlot(initialSlots) {
    let saved = null
    const cfg = () => ({ backendPref: 'llamacpp-vulkan', slots: initialSlots.map((s) => ({ ...s })) })
    const svc = { find: (wanted) => (wanted === 'new.gguf' ? { path: 'D:/mods/new.gguf' } : { path: 'D:/mods/' + wanted }), slotFor: (backend, modelPath, opts = {}) => ({ id: opts.slotId, backend, model: modelPath, args: [], llm: true, embed: false, alias: opts.alias, role: opts.role, contextWindow: opts.contextWindow, name: 'new' }) }
    const ctx = { structuredClone, ApiError, path, cfg, svc, isFile: () => true, saveConfig: (c, o) => { saved = { config: JSON.parse(JSON.stringify(c.slots)), opts: o } }, invalidateRuntimeCache: () => {}, log: () => {}, supportsMultiModel, singleModelReason, slotQuota, slotFamilyOfBackend, modelFamilyOfBackend, modelFamilyOfModel, isStrataBackend, resolveStrataModelPath: () => '', assertStrataModel: async () => {} }
    return { addSlot: vm.runInNewContext(handlerSource, ctx, { filename: 'index.js#addSlot' }), getSaved: () => saved }
  }
  const existing = [
    { id: 'chat-llamacpp-vulkan', backend: 'llamacpp', model: 'a.gguf', alias: 'chat', role: 'chat', enabled: true, contextWindow: 8192 },
    { id: 'translate-llamacpp-vulkan', backend: 'llamacpp', model: 't.gguf', alias: 'translate', role: 'translate', enabled: true, contextWindow: 8192 },
  ]
  for (const body of [{ backend: 'llamacpp', model: 'new.gguf', role: 'chat' }, { backend: 'llamacpp-cuda', model: 'new.gguf', role: 'chat', alias: '' }]) {
    const { addSlot, getSaved } = makeAddSlot(existing)
    const r = await addSlot(body)
    assert.equal(r.ok, true, '同族同 role 的 chat 槽位应可替换加入')
    assert.equal(r.slot.id, 'chat-llamacpp-vulkan', '复用既有槽位 id，避免共享列表出现第二份 chat')
    assert.match(String(r.slot.model), /new\.gguf$/)
    const saved = getSaved()
    assert.equal(saved.config.length, 2, '不得新增同别名重复槽位')
    const chat = saved.config.find((s) => s.id === 'chat-llamacpp-vulkan')
    assert.equal(chat.alias, 'chat'); assert.match(String(chat.model), /new\.gguf$/)
  }
})

test('R7-UI-03：直链下载 URL 放行只读轮询并显示进度/暂停/取消，暂停状态可用 url 继续', async () => {
  const base = fixture(); base.config.backendPref = 'llamacpp-vulkan'; base.inference.selected = 'llamacpp-vulkan'
  let downloadState = null; let stateGets = 0
  const dlDeferred = deferred()
  const app = await boot((url, options) => {
    const u = String(url)
    if (options.method === 'POST' && u.endsWith('/model/download')) {
      const body = JSON.parse(options.body)
      if (body.url) { downloadState = { state: 'running', repo: '', files: [], file: 'model.gguf', url: body.url, got: 10 * 1048576, total: 100 * 1048576, speed: 5 * 1048576, threads: 1, at: Date.now() }; return dlDeferred.promise }
    }
    if (u.endsWith('/state')) { stateGets += 1; return response({ ...base, download: downloadState }) }
    return response(base)
  })
  try {
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    byInputId(app, 'dnp-download-url').props.onChange({ target: { value: 'https://example.com/model.gguf' } }); app.render()
    const before = stateGets
    byTestId(app, 'dnp-download-btn').props.onClick(); app.render(); await flush(4); app.render()
    for (let i = 0; i < 4; i += 1) { app.poll(); await flush(4); app.render() }
    assert.ok(stateGets - before >= 2, '直链下载期间必须继续轮询 /state')
    assert.ok(byTestId(app, 'dnp-hub-progress'), '必须渲染下载进度面板')
    assert.ok(byTestId(app, 'dnp-hub-pause'), '直链下载也必须可暂停')
    assert.ok(byTestId(app, 'dnp-hub-cancel'), '直链下载也必须可取消')
    // 真实暂停会让原下载 POST 收尾，随后继续按钮用后端记录的 url 续传
    dlDeferred.resolve(response({ ok: false, error: { message: '下载已暂停' } }))
    await flush(6); app.render()
    downloadState = { ...downloadState, state: 'paused', got: 20 * 1048576 }
    app.poll(); await flush(4); app.render()
    const resume = byTestId(app, 'dnp-hub-resume')
    assert.ok(resume, '暂停状态必须显示继续按钮')
    const callsBefore = app.calls.length
    resume.props.onClick(); await flush(6); app.render()
    const post = app.calls.slice(callsBefore).find((c) => c.options && c.options.method === 'POST' && String(c.url).endsWith('/model/download'))
    assert.ok(post, '暂停后继续应重新 POST model/download')
    const body = JSON.parse(post.options.body)
    assert.equal(body.url, 'https://example.com/model.gguf')
  } finally {
    dlDeferred.resolve(response({ ok: true, file: 'model.gguf' }))
    await flush(8); app.dispose()
  }
})

test('R7-UI-04：生命周期 POST 的局部 inference 响应字段级合并，不被清空 options/oga 导致误报未装', async () => {
  const base = fixture()
  base.runtime = { slots: [{ id: 'main-llamacpp', backend: 'llamacpp', model: 'saved.gguf', ready: true, running: true, via: 'router', port: 52630 }], switching: false, busyGlobal: 0 }
  base.inference.selected = 'llamacpp-vulkan'; base.config.backendPref = 'llamacpp-vulkan'
  base.inference.options = base.inference.options.map((o) => (o.id === 'llamacpp-vulkan' ? { ...o, installed: true, available: true, verified: true, reason: '' } : o))
  const nextInference = { selected: 'llamacpp-vulkan', enabled: true, switching: false, lastError: '' }
  const afterStop = { ...base, rev: 'rev-2', runtime: { slots: [], switching: false, busyGlobal: 0 }, inference: { ...base.inference, options: base.inference.options } }
  let holdState = null; const stale = deferred()
  const app = await boot((url, options) => {
    const u = String(url)
    if (options.method === 'POST' && u.endsWith('/runtime/stop')) return response({ ok: true, config: afterStop.config, rev: 'rev-2', runtime: afterStop.runtime, inference: nextInference })
    if (u.endsWith('/state')) { if (holdState) { const p = holdState.promise; holdState = null; return p } return response(base) }
    if (u.endsWith('/slots')) return response({ ok: true, currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentSlotsUsed: 1, capabilities: [], slots: [] })
    return response(base)
  })
  try {
    holdState = stale
    byTestId(app, 'dnp-stop-btn').props.onClick(); await flush(10); app.render()
    const startBtn = byTestId(app, 'dnp-start-btn')
    const reason = byTestId(app, 'dnp-start-reason')
    assert.ok(startBtn)
    assert.equal(startBtn.props.disabled, false, '停止成功后启动按钮应可用（options/oga 保留）')
    const reasonText = reason ? text(reason) : ''
    assert.ok(!/该框架的运行时不可用/.test(reasonText), '不得误报运行时不可用：' + reasonText)
    assert.match(text(byTestId(app, 'dnp-status-text')), /未运行|已停止|未启动/)
  } finally {
    stale.resolve(response(afterStop)); await flush(10); app.dispose()
  }
})
