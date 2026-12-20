/**
 * 2026-12-17 深度审查修复回归（见 _npu-audit-20261217/report.md）。
 * 每条用例对应报告里的 F-xx；只依赖本目录的实现，不起真实模型/不联网。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInferenceManager, activeSlots } from '../lib/inference.mjs'
import { createAdapter } from '../lib/adapter.mjs'
import { resolveRoleSlot } from '../lib/agent-tools.mjs'
import { startStrataServe } from '../lib/strata.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { updateStrata, strataUpdateFailureReason, strataUpdateProgress } from '../lib/strata-install.mjs'
import { fixture, response, boot, byTestId, text } from './client-harness.mjs'

function tmpDir(prefix = 'dnp-audit-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }

function makeManager(cfg, extra = {}) {
  let c = structuredClone(cfg)
  const store = {
    get: () => c,
    revision: () => 'rev-audit',
    save: (patch) => { c = { ...c, ...structuredClone(patch) }; return { warnings: [], changed: Object.keys(patch || {}), revision: 'rev-audit' } },
  }
  const service = {
    root: '', flmExe: '', llamaExe: '', chosen: null, exe: '', devices: [],
    async prepare(id) { return { chosen: { id, label: id }, exe: 'C:/fake/' + id + '.exe', devices: [], skipped: [] } },
    activate() {},
    find(name) { return String(name || '').endsWith('.gguf') ? { path: name } : null },
    slotFor(backend, filePath, opts = {}) { return { backend, model: filePath, contextWindow: opts.contextWindow, idleSec: opts.idleSec, args: [], name: 'm' } },
    flmSpawnEnv: () => ({}),
  }
  let updated = null
  const supervisor = {
    opts: { runtimeEnabled: cfg.runtimeEnabled !== false }, slots: new Map(),
    status: () => ({ switching: false, slots: [] }),
    withExclusive: (fn) => fn(),
    killAll() { supervisor.killAllCalls = (supervisor.killAllCalls || 0) + 1 },
    updateSlots(defs) { updated = defs },
    async ensure() {},
  }
  const manager = createInferenceManager({
    store, service, supervisor, apply() {}, models: async () => ({ flm: [], gguf: [] }), log: () => {},
    ogaInspect: async () => ({ ready: false, reason: 'n/a', installed: false, available: false }), ...extra,
  })
  return { manager, store, supervisor, service, getUpdated: () => updated }
}

function baseConfig(over = {}) {
  return {
    schema: 2, provider: 'npu-local', displayName: 'audit', dataRoot: tmpDir(), backendPref: 'llamacpp-cuda',
    mode: 'gpu', runtimeEnabled: true, runtimePaths: {}, pinned: {}, slots: [], hybrid: { enabled: false, mode: 'oga' },
    oga: {}, deviceBinding: {}, lazyLoad: {}, ...over,
  }
}

test('F-01：configure 接受 lazyLoad / strataInstalledBackends（设置页保存不再 400）', async () => {
  const cfg = baseConfig()
  const { manager, store } = makeManager(cfg)
  await manager.configure({ lazyLoad: { enabled: true, minFreeVramMB: 2048 } })
  assert.equal(store.get().lazyLoad.enabled, true, 'lazyLoad.enabled 必须通过白名单')
  assert.equal(store.get().lazyLoad.minFreeVramMB, 2048)
  await manager.configure({ strataInstalledBackends: ['strata-cuda'] })
  assert.deepEqual(store.get().strataInstalledBackends, ['strata-cuda'])
  // 模拟设置页的完整 patch：不能因为 lazyLoad 拒绝其它字段。
  await manager.configure({ displayName: 'renamed', dataRoot: cfg.dataRoot, runtimePaths: {}, strataExe: '', strataStartTimeoutSec: 14400, strataDataDir: '', updateMirror: '', oga: {}, deviceBinding: {}, lazyLoad: { enabled: false, minFreeVramMB: 1024 }, frontPort: 47300, lanAccess: false, lanNoAuth: false })
  assert.equal(store.get().displayName, 'renamed')
  assert.equal(store.get().lazyLoad.enabled, false)
})

test('F-02：Strata 变体切换复用共享槽位，不新增 main-strata / 不留下双槽位', async () => {
  const dir = tmpDir()
  const model = path.join(dir, 'model.gguf')
  fs.writeFileSync(model, 'fake')
  const launcher = { root: dir, python: path.join(dir, 'python.exe'), script: path.join(dir, 'strata.py') }
  const cfg = baseConfig({
    dataRoot: dir, backendPref: 'strata-cuda',
    pinned: { 'strata-cuda': model },
    slots: [{ id: 'chat-strata-cuda', backend: 'strata-cuda', model, enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 4096, name: 'm' }],
  })
  const deps = {
    strataLauncher: () => launcher,
    strataProbe: async () => ({ available: true, version: '0.1.0', ...launcher, reason: '' }),
    strataScan: async () => ({ ok: true, family: 'test', arch: 'test', files: {}, problems: [], reason: '' }),
  }
  const { manager, store, getUpdated } = makeManager(cfg, deps)
  await manager.switchBackend({ id: 'strata-hip' })
  const after = store.get()
  assert.equal(after.backendPref, 'strata-hip')
  assert.equal(after.slots.length, 1, 'Strata 单模型框架切变体后槽位数必须仍为 1：' + JSON.stringify(after.slots.map((s) => s.id)))
  assert.equal(after.slots[0].id, 'chat-strata-cuda', '复用原槽位身份，不新建 main-strata')
  assert.equal(after.slots[0].backend, 'strata-hip', '持久 backend 必须跟随新变体')
  assert.equal(activeSlots(after).length, 1)
  assert.equal(getUpdated().length, 1, 'supervisor 只能收到 1 条槽位')
  assert.equal(getUpdated()[0].backend, 'strata-hip')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('F-03：switchBackend 显式指定的新 model 必须落成槽位（不能返回成功却丢掉）', async () => {
  const dir = tmpDir()
  const modelA = path.join(dir, 'a.gguf')
  const modelB = path.join(dir, 'b.gguf')
  fs.writeFileSync(modelA, 'a'); fs.writeFileSync(modelB, 'b')
  const cfg = baseConfig({
    dataRoot: dir, backendPref: 'llamacpp-cuda', pinned: { 'llamacpp-cuda': modelA },
    runtimePaths: { 'llamacpp-cuda': 'C:/fake/llama-server.exe', 'llamacpp-vulkan': 'C:/fake/llama-server.exe' },
    slots: [{ id: 'chat-llamacpp', backend: 'llamacpp', model: modelA, enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 4096, name: 'A' }],
  })
  const { manager, store } = makeManager(cfg)
  await manager.switchBackend({ id: 'llamacpp-vulkan', model: modelB })
  const after = store.get()
  assert.ok(after.slots.some((s) => s.model === modelB), '显式选择的 modelB 必须成为槽位：' + JSON.stringify(after.slots.map((s) => s.model)))
  assert.deepEqual(after.pinned['llamacpp-vulkan'], modelB)
  assert.ok(activeSlots(after).some((s) => s.model === modelB), 'activeSlots 必须看得到 modelB')
  assert.ok(activeSlots(after).some((s) => s.model === modelA), '既有槽位不得被误删')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('F-04：多线程 meta 的并发数变了时不能复用旧 done 下标（续传后必须字节一致）', async () => {
  const total = 400
  const original = Buffer.alloc(total); for (let i = 0; i < total; i += 1) original[i] = i % 251
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range || ''))
    if (!m) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(original); return }
    const a = Number(m[1]), b = Math.min(Number(m[2]), total - 1)
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${a}-${b}/${total}`, 'content-length': b - a + 1 })
    res.end(original.subarray(a, b + 1))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = 'http://127.0.0.1:' + srv.address().port + '/file.bin'
  const tmp = path.join(tmpDir(), 'ranged.part')
  try {
    // 模拟 threads=4 时暂停：仅 chunk 0（0..99）写完、其余是 0；现在用 threads=2 续传。
    const seed = Buffer.alloc(total); original.copy(seed, 0, 0, 100)
    fs.writeFileSync(tmp, seed)
    fs.writeFileSync(tmp + '.meta', JSON.stringify({ total, done: [0] }))
    const svc = { allowLoopbackForTest: true, download: {}, fetchImpl: fetch, _downloadRanged: BackendService.prototype._downloadRanged }
    await svc._downloadRanged({ url, total, tmp, threads: 2, displayName: 'x', fail: (e) => e, onProgress: () => {}, offset: 0 })
    const got = fs.readFileSync(tmp)
    assert.equal(got.equals(original), true, '并发数变了之后续传文件必须完整（不能把 0..99 当成 0..199）')
  } finally { srv.close(); fs.rmSync(path.dirname(tmp), { recursive: true, force: true }) }
})

test('F-05：strata serve 的 ready JSON 跨 stdout chunk 仍能就绪', async () => {
  const makeSpawn = () => () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.kill = () => {}
    const line = JSON.stringify({ event: 'ready', bound_port: 51234, model_id: 'qwen4-测试' }) + '\n'
    setTimeout(() => { child.stdout.write(line.slice(0, 12)); setTimeout(() => child.stdout.write(line.slice(12)), 20) }, 10)
    return child
  }
  const r = await startStrataServe({ root: '.', python: 'python.exe', script: 'strata.py' }, { configPath: 'x.json', port: 0, timeoutMs: 500, spawn: makeSpawn() })
  assert.equal(r.port, 51234)
  assert.equal(r.modelId, 'qwen4-测试', '跨 chunk 的 UTF-8 多字节也不能被破坏')
})

test('F-06：adapter 必须转发 options.system，并把 developer 归到 system', async () => {
  let got = null
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c })
    req.on('end', () => { got = JSON.parse(b); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end() })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const a = createAdapter({ baseURL: 'http://127.0.0.1:' + srv.address().port + '/v1', models: [{ id: 'm1', name: 'm1', contextWindow: 4096 }] })
    for await (const _ of a.stream({ provider: 'npu-local', model: 'm1', messages: [{ role: 'developer', content: [{ type: 'text', text: 'tool update' }] }, { role: 'user', content: [{ type: 'text', text: 'title me' }] }], system: 'OUTPUT A SHORT TITLE' })) { /* drain */ }
    assert.equal(got.messages[0].role, 'system')
    assert.equal(got.messages[0].content, 'OUTPUT A SHORT TITLE', 'options.system 必须前置')
    assert.equal(got.messages[1].content, 'tool update')
    assert.equal(got.messages[1].role, 'system', 'developer 不能当 user 发')
  } finally { srv.close() }
})

test('F-08：task+role 不得选中非活动后端的槽位', () => {
  const config = { backendPref: 'llamacpp-cuda', slots: [
    { id: 'chat-cuda', backend: 'llamacpp-cuda', role: 'chat', alias: 'chat', model: 'a.gguf', enabled: true, llm: true },
    { id: 'org-vulkan', backend: 'llamacpp-vulkan', role: 'organize', alias: 'organize', model: 'b.gguf', enabled: true, llm: true },
  ] }
  const status = { slots: [{ id: 'chat-cuda', ready: true, running: true }] }
  const r = resolveRoleSlot(config, status, 'organize', { task: 'summarize' })
  assert.equal(r.ok, false, '必须明确拒绝，不能返回 ok:true + inStatus:true')
  assert.match(r.message, /不在当前活动框架/)
})

test('F-07/F-09/F-11 源码契约：共享族比较与部分提交保护还在', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /currentSlotsUsed = [^\n]*slotFamilyOfBackend\(s\.backend\) === slotFamilyOfBackend\(currentBackend\)/)
  assert.match(src, /enableAllSlots: async[\s\S]{0,700}const fam = slotFamilyOfBackend\(backend\)/)
  assert.match(src, /const extraArgsProvided = !!\(body && \(Object\.hasOwn\(body, 'extraArgs'\) \|\| Object\.hasOwn\(body, 'argsText'\)\)\)/)
  assert.match(src, /isMain: isMainSlot\(s\) && \(String\(s\.backend \|\| ''\) === currentBackend/)
  // Strata 更新改为后台任务：/state 暴露进度快照，POST 立即 started 返回
  assert.match(src, /strataUpdate: strataUpdateSnapshot\(\)/)
  assert.match(src, /const alreadyRunning = !!strataUpdating[\s\S]{0,300}return \{ ok: true, started: true, alreadyRunning, state: strataUpdateSnapshot\(\) \}/)
})

test('Strata 更新失败归因：网络超时 / update.lock / 模型占用不再互相误报，也不再都怪『有模型在跑』', () => {
  const net = strataUpdateFailureReason({
    code: 1,
    output: 'Strata update (https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json)\nReading the signed update feed\nstrata: github.com did not answer within 45 seconds, so the update check could not run. Check that this computer can open https://github.com, then try again. Strata keeps working with what is installed.',
  })
  assert.match(net, /连不上更新源/, '网络超时必须说网络')
  assert.match(net, /与当前推理框架无关/, '明确与 llama.cpp 框架无关')
  assert.doesNotMatch(net, /有模型在跑时需先停止推理/, '不再把网络失败误报成模型占用')
  assert.match(net, /did not answer within 45 seconds/, '保留原始关键行')

  const lock = strataUpdateFailureReason({ code: 1, output: 'Strata update (https://github.com/x/y.json)\nstrata: another update is already running for this component folder' })
  assert.match(lock, /另一个更新在运行/, 'update.lock 必须准确归因为另一个更新进程')
  assert.match(lock, /update\.lock|更新锁/, '点出锁名')
  assert.doesNotMatch(lock, /有模型在跑时需先停止推理/)
  assert.match(lock, /不需要停/, '明确 llama.cpp 正在跑也不需要停')

  const busy = strataUpdateFailureReason({ code: 7, output: 'A model is running, so the engine was not switched. Stop the model first (`strata launch --stop`, or Unload in the app), then run `strata update` again.' })
  assert.match(busy, /Strata 更新被它自己已加载的 Strata 模型拦住/, '只有这类输出才提示模型占用')
  assert.match(busy, /llama\.cpp 正在跑不受影响/)

  const to = strataUpdateFailureReason({ code: 1, output: 'downloading engine 40%', timedOut: true })
  assert.match(to, /超过插件等待上限/, '超时单独归因')
})

test('Strata 更新：流式 spawn 逐行回传日志，网络失败输出不再谎报模型占用', async () => {
  const root = tmpDir('dnp-strata-upd-')
  const term = path.join(root, 'runtimes', 'Strata', 'terminal', 'current')
  fs.mkdirSync(path.join(term, 'python'), { recursive: true })
  fs.writeFileSync(path.join(term, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(term, 'strata.py'), '')
  const seen = []
  const spawnFake = (python, args, opts) => {
    seen.push({ python, args, opts })
    const child = new EventEmitter()
    child.pid = 999999
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.kill = () => {}
    setImmediate(() => {
      child.stdout.write('Strata update (https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json)\nReading the signed update feed\n')
      child.stderr.write('strata: github.com did not answer within 45 seconds, so the update check could not run. Strata keeps working with what is installed.\n')
      child.emit('close', 1, null)
    })
    return child
  }
  const lines = []
  try {
    const r = await updateStrata({ dataRoot: root, spawn: spawnFake, log: () => {}, onLine: (l) => lines.push(l), timeoutMs: 5000 })
    assert.equal(r.ok, false)
    assert.equal(r.exitCode, 1)
    assert.match(r.reason, /连不上更新源/)
    assert.doesNotMatch(r.reason, /有模型在跑时需先停止推理/)
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].args.slice(-2), ['update', '--yes'])
    assert.equal(seen[0].opts.env.PYTHONUNBUFFERED, '1', '让 Python 更新进度实时出来')
    assert.ok(lines.some((l) => /Reading the signed update feed/.test(l)), '流式行交给 onLine')
    assert.ok(lines.some((l) => /did not answer within 45 seconds/.test(l)), 'stderr 行也交给 onLine')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Strata 更新阶段解析：真实下载百分比 + 解压/校验/试启动/切换阶段，不伪造总进度', () => {
  let st = strataUpdateProgress({}, 'Strata update (https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json)')
  assert.equal(st.phase, 'prepare')
  st = strataUpdateProgress(st, 'Reading the signed update feed')
  assert.equal(st.phase, 'feed')
  assert.equal(st.percent, null, '读取源阶段没有真实百分比，不确定进度')
  st = strataUpdateProgress(st, 'downloading engine 0.1.83 windows-x86_64-hip-rx9070: 40%')
  assert.equal(st.phase, 'download')
  assert.equal(st.percent, 40)
  assert.match(st.phaseLabel, /下载 引擎 0\.1\.83 windows-x86_64-hip-rx9070：40%/)
  st = strataUpdateProgress(st, 'downloading engine 0.1.83 windows-x86_64-hip-rx9070: 80%')
  assert.equal(st.percent, 80)
  st = strataUpdateProgress(st, 'Unpacking 0.1.83 windows-x86_64-hip-rx9070')
  assert.equal(st.phase, 'unpack')
  assert.equal(st.percent, null, '解压阶段不应沿用下载的 80% 冒充总进度')
  assert.match(st.phaseLabel, /解压 0\.1\.83/)
  st = strataUpdateProgress(st, 'Checking the package signature and every file')
  assert.equal(st.phase, 'verify')
  assert.match(st.phaseLabel, /校验安装包签名与文件完整性/)
  st = strataUpdateProgress(st, 'Test-starting engine 0.1.83 windows-x86_64-hip-rx9070 before switching to it')
  assert.equal(st.phase, 'test')
  assert.match(st.phaseLabel, /试启动 engine 0\.1\.83/)
  st = strataUpdateProgress(st, 'Switching to engine 0.1.83 windows-x86_64-hip-rx9070')
  assert.equal(st.phase, 'switch')
  st = strataUpdateProgress(st, 'Engine 0.1.83 is installed and will be used on the next start')
  assert.equal(st.phase, 'finalize')
  st = strataUpdateProgress(st, 'downloading Control 0.1.83: 100%')
  assert.equal(st.phase, 'download')
  assert.equal(st.percent, 100)
  assert.match(st.phaseLabel, /下载 Control 0\.1\.83：100%/)
  st = strataUpdateProgress(st, 'Control 0.1.75.0 -> 0.1.83   updated. The next strata command already runs it')
  assert.equal(st.phase, 'finalize')
  // 未知信息行不清空已有阶段与百分比：
  const keep = strataUpdateProgress({ phase: 'download', phaseLabel: 'x', percent: 30 }, 'some extra info line')
  assert.equal(keep.phase, 'download')
  assert.equal(keep.percent, 30)
})

test('Strata 更新进度 UI：运行时显示阶段/百分比并禁用重复更新，刷新状态仍在；完成/失败可读', async () => {
  const base = fixture()
  const withStrata = (over, updateOver = {}) => ({
    ...base, ...over,
    backends: { ...base.backends, strata: { available: true, version: '0.2.28', python: 'D:\\Strata\\python.exe', reason: '' } },
    updates: {
      ...(base.updates || {}),
      strata: { installed: true, current: '0.2.28', latest: '0.2.29', available: true, checked: true, checkedAt: Date.now(), error: '', ...updateOver },
    },
  })
  const running = withStrata({ strataUpdate: {
    state: 'running', phase: 'download', percent: 80,
    phaseLabel: '下载 引擎 0.1.83 windows-x86_64-hip-rx9070：80%',
    line: 'downloading engine 0.1.83 windows-x86_64-hip-rx9070: 80%',
    startedAt: Date.now(), updatedAt: Date.now(),
  } })
  const appRun = await boot(() => response(running))
  const rowRun = byTestId(appRun, 'dnp-runtime-strata')
  assert.ok(rowRun, 'Strata 行应存在')
  assert.match(text(rowRun), /更新中 80%/, '状态标签应显示真实下载百分比')
  assert.match(text(rowRun), /下载 引擎 0\.1\.83 .*：80%/, 'note 应显示当前阶段')
  const bar = byTestId(appRun, 'dnp-runtime-progress-strata')
  assert.ok(bar, '运行中应有进度条')
  assert.equal(bar.props.className, 'nui-progress', '有真实百分比时是确定进度条')
  const fill = appRun.nodes((n) => n && n.type === 'i' && n.props && n.props.style && n.props.style.width === '80%')[0]
  assert.ok(fill, '进度填充宽度应为 80%')
  const btnRun = byTestId(appRun, 'dnp-runtime-update-strata')
  assert.equal(text(btnRun).trim(), '更新中…', '更新按钮应反映正在更新')
  assert.equal(btnRun.props.disabled, true, '运行中更新按钮必须禁用（刷新后也一样）')
  assert.equal(byTestId(appRun, 'dnp-runtime-install-other-strata').props.disabled, true, '更新中不并发安装其它 Strata 变体')

  // 完成：保留 10 分钟的回执标签 + 版本
  const done = withStrata({ strataUpdate: { state: 'done', phase: 'done', phaseLabel: 'Strata 已更新到 0.2.28', percent: 100, version: '0.2.28', finishedAt: Date.now(), error: '' } }, { available: false, latest: '0.2.28' })
  const appDone = await boot(() => response(done))
  const rowDone = byTestId(appDone, 'dnp-runtime-strata')
  assert.match(text(rowDone), /已更新到 0\.2\.28/, '完成后应显示更新到哪个版本')
  assert.match(text(rowDone), /更新完成：Strata 0\.2\.28/)
  assert.equal(byTestId(appDone, 'dnp-runtime-progress-strata'), undefined, '完成后不再显示进度条')
  assert.equal(byTestId(appDone, 'dnp-runtime-update-strata'), undefined, '已是最新/刚更新完成时不得继续显示更新按钮')
  assert.equal(text(byTestId(appDone, 'dnp-update-strata-latest')).trim(), '已是最新')

  // 失败：后台任务出错没有 pending POST 可弹错，必须在行内持久显示真实原因
  const error = withStrata({ strataUpdate: { state: 'error', phase: 'error', phaseLabel: 'Strata 更新失败', error: 'Strata 更新检查连不上更新源（GitHub 45 秒无响应）。llama.cpp 正在跑不受影响。', reason: 'x', finishedAt: Date.now() } })
  const appErr = await boot(() => response(error))
  const rowErr = byTestId(appErr, 'dnp-runtime-strata')
  assert.match(text(rowErr), /更新失败/, '失败标签')
  assert.match(text(rowErr), /连不上更新源（GitHub 45 秒无响应）/, '行内显示实际失败原因')
  assert.equal(text(byTestId(appErr, 'dnp-runtime-update-strata')).trim(), '安装更新', '失败后允许重试，且按钮文案与 llama.cpp 统一')
  assert.notEqual(byTestId(appErr, 'dnp-runtime-update-strata').props.disabled, true, '失败后更新按钮恢复可用')
})

test('R2-06（F-03 补丁）：旧式 id main-<目标后端> 下显式 model 仍必须落槽', async () => {
  const dir = tmpDir()
  const modelA = path.join(dir, 'a.gguf')
  const modelB = path.join(dir, 'b.gguf')
  fs.writeFileSync(modelA, 'a'); fs.writeFileSync(modelB, 'b')
  const cfg = baseConfig({
    dataRoot: dir, backendPref: 'llamacpp-cuda', pinned: { 'llamacpp-cuda': modelA },
    runtimePaths: { 'llamacpp-cuda': 'C:/fake/llama-server.exe', 'llamacpp-vulkan': 'C:/fake/llama-server.exe' },
    slots: [{ id: 'main-llamacpp-vulkan', backend: 'llamacpp', model: modelA, enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 4096, name: 'A' }],
  })
  const { manager, store } = makeManager(cfg)
  await manager.switchBackend({ id: 'llamacpp-vulkan', model: modelB })
  const after = store.get()
  assert.equal(after.slots.length, 1, '不得留下重复 id/旧副本：' + JSON.stringify(after.slots.map((s) => s.id)))
  assert.equal(after.slots[0].id, 'main-llamacpp-vulkan')
  assert.equal(after.slots[0].model, modelB, '显式指定 modelB 必须替换旧 modelA')
  assert.deepEqual(after.pinned['llamacpp-vulkan'], modelB)
  assert.ok(activeSlots(after).some((s) => s.model === modelB), 'activeSlots 必须看得到 modelB')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('R2-09：修改 routerMaxModels / routerMemoryMarginMB 必须回收运行中 router 才生效', async () => {
  const { manager, store, supervisor } = makeManager(baseConfig())
  await manager.configure({ routerMaxModels: 8 })
  assert.equal(store.get().routerMaxModels, 8)
  assert.equal(supervisor.killAllCalls || 0, 1, '第一次改变并发上限必须回收引擎')
  await manager.configure({ routerMaxModels: 8 })
  assert.equal(supervisor.killAllCalls || 0, 1, '值相同不重复回收')
  await manager.configure({ routerMemoryMarginMB: 4096 })
  assert.equal(store.get().routerMemoryMarginMB, 4096)
  assert.equal(supervisor.killAllCalls || 0, 2, '显存余量变化也必须回收引擎')
  await manager.configure({ displayName: '无运行时变化' })
  assert.equal(supervisor.killAllCalls || 0, 2, '无关字段不应误杀')
})