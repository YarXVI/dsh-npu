/**
 * 第五轮最终审查（2026-12-19）回归（二）：配置/缓存/Strata/inference/adapter/agent/MCP 缺陷。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createCached } from '../lib/cache.mjs'
import { ConfigStore, normalizeConfig } from '../lib/config.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { createInferenceManager } from '../lib/inference.mjs'
import { createAdapter } from '../lib/adapter.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { strataServeConfigPath, strataLaunch, runStrata, startStrataServe } from '../lib/strata.mjs'
import { filterStrataExtraArgs } from '../lib/strata-service.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'
import { resolveRoleSlot, capabilitySnapshot } from '../lib/agent-tools.mjs'
import { tasksForSlot, capabilitiesOfSlot, openAICapabilities } from '../lib/model-tasks.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmpDir = (p = 'dnp-r5b-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const listen = (srv, host = '127.0.0.1') => new Promise((resolve, reject) => {
  srv.once('error', reject)
  srv.listen(0, host, () => resolve(srv.address().port))
})
const closeSrv = async (srv) => {
  if (!srv) return
  try { srv.closeAllConnections?.() } catch { /* ignore */ }
  await new Promise((r) => srv.close(() => r()))
}
const rmTmp = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }

/* ---------------------------------------------------------------- config */

test('R5-CONFIG-01：完整快照保存按替换语义落盘，清空 preset/extraArgs 与删除 pinned 不再复活', () => {
  const tmp = tmpDir('dnp-r5-cfg-')
  try {
    const file = path.join(tmp, 'dsh-npu.json')
    const model = path.join(tmp, 'm.gguf')
    fs.writeFileSync(file, JSON.stringify({
      schema: 2, backendPref: 'llamacpp-cuda',
      slots: [{ id: 'main-cuda', backend: 'llamacpp-cuda', model, alias: 'chat', role: 'chat', enabled: true, llm: true, contextWindow: 4096, preset: { temp: '0.7' }, extraArgs: ['--flash-attn', 'on'] }],
      pinned: { 'llamacpp-cuda': model, 'llamacpp-vulkan': model, flm: 'x' },
    }))
    const store = new ConfigStore({ file, log: () => {} })
    store.load()
    const c = structuredClone(store.get())
    delete c.slots[0].preset
    delete c.slots[0].extraArgs
    delete c.pinned['llamacpp-cuda']
    delete c.pinned['llamacpp-vulkan']
    store.save(c, { replace: true })
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal('preset' in disk.slots[0], false, '清空的 preset 不能从旧配置补回')
    assert.equal('extraArgs' in disk.slots[0], false, '清空的 extraArgs 不能从旧配置补回')
    assert.equal(disk.pinned['llamacpp-cuda'], undefined)
    assert.equal(disk.pinned['llamacpp-vulkan'], undefined)
    assert.equal(disk.pinned.flm, 'x')

    // 默认仍保留局部补丁的嵌套深合并语义（runtimePaths）
    const f2 = path.join(tmp, 'partial.json')
    const s2 = new ConfigStore({ file: f2, log: () => {} })
    s2.load()
    s2.save({ runtimePaths: { flm: 'D:/flm.exe' } })
    s2.save({ runtimePaths: { 'llamacpp-rocm': 'D:/rocm.exe' } })
    const d2 = JSON.parse(fs.readFileSync(f2, 'utf8'))
    assert.equal(d2.runtimePaths.flm, 'D:/flm.exe')
    assert.equal(d2.runtimePaths['llamacpp-rocm'], 'D:/rocm.exe')

    // pinned 是完整映射：局部 store.save({pinned}) 也按替换，删除键有效
    store.save({ pinned: { flm: 'only' } })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pinned, { flm: 'only' })

    // 真实 handler 接线：所有 saveConfig(c) 必须是 replace 完整快照保存
    const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.doesNotMatch(idx, /saveConfig\(c\)\s*[;\n}]/)
    assert.match(idx, /saveConfig\(c, \{ replace: true \}\)/)
  } finally { rmTmp(tmp) }
})

test('R5-CONFIG-02：router INI 把负数值作为选项值，不误写成 = true', () => {
  const { text, unknownShort } = buildPresetIni([{
    id: 'chat', alias: 'chat', model: 'D:/m/Qwen3-4B.gguf', contextWindow: 8192, enabled: true,
    args: ['-t', '-1'],
    extraArgs: ['--n-predict', '-1', '--seed', '-1', '--threads', '-1', '--prio', '-1'],
  }])
  assert.match(text, /n-predict = -1/)
  assert.match(text, /seed = -1/)
  assert.match(text, /threads = -1/)
  assert.match(text, /prio = -1/)
  assert.doesNotMatch(text, /(n-predict|seed|threads|prio) = true/)
  assert.deepEqual(unknownShort, [])
})

test('R5-CONFIG-03：SWR 后台刷新在飞时普通/force get 得到真实新值或真实错误，不再 undefined', async () => {
  let calls = 0
  let release = null
  const cache = createCached(async () => {
    calls += 1
    if (calls === 1) return { n: 1 }
    return new Promise((resolve) => { release = () => resolve({ n: calls }) })
  }, { ttlMs: 10 })
  assert.deepEqual(await cache.get(), { n: 1 })
  await sleep(20)
  assert.deepEqual(await cache.get({ swr: true }), { n: 1 })
  const normal = cache.get()
  assert.equal(calls, 2)
  assert.ok(release)
  release()
  assert.deepEqual(await normal, { n: 2 })
  assert.deepEqual(cache.peek(), { n: 2 })

  let calls2 = 0
  let release2 = null
  const cache2 = createCached(async () => {
    calls2 += 1
    if (calls2 === 1) return { n: 1 }
    return new Promise((resolve) => { release2 = () => resolve({ n: calls2 }) })
  }, { ttlMs: 10 })
  assert.deepEqual(await cache2.get(), { n: 1 })
  await sleep(20)
  assert.deepEqual(await cache2.get({ swr: true }), { n: 1 })
  const forced = cache2.get({ force: true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls2, 3)
  release2()
  assert.deepEqual(await forced, { n: 3 })

  let calls3 = 0
  let rejectGate = null
  const cache3 = createCached(async () => {
    calls3 += 1
    if (calls3 === 1) return { n: 1 }
    return new Promise((_, reject) => { rejectGate = () => reject(new Error('loader-boom')) })
  }, { ttlMs: 10 })
  assert.deepEqual(await cache3.get(), { n: 1 })
  await sleep(20)
  assert.deepEqual(await cache3.get({ swr: true }), { n: 1 })
  const failing = cache3.get({ force: true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls3, 3)
  rejectGate()
  await assert.rejects(failing, /loader-boom/)
  assert.deepEqual(cache3.peek(), { n: 1 }, '后台失败不能覆盖旧值')
})

test('R5-CONFIG-04：syncMmprojArgs 同步并清理 --mmproj / -mm 的空格与等号写法', () => {
  const mk = (args, mmproj) => ({
    schema: 2, dataRoot: 'D:/dnp-r5-proj', backendPref: 'llamacpp-cuda',
    slots: [{ id: 'vision', backend: 'llamacpp-cuda', model: 'D:/m/vision.gguf', role: 'vision', enabled: true, llm: true, embed: false, mmproj, args }],
  })
  const cleared = normalizeConfig(mk(['-m', '{model}', '-mm=D:/old-mmproj.gguf', '-c', '4096'], '')).config.slots[0]
  assert.deepEqual(cleared.args, ['-m', '{model}', '-c', '4096'])
  assert.doesNotMatch(buildPresetIni([cleared]).text, /old-mmproj/)
  const updated = normalizeConfig(mk(
    ['-m', '{model}', '-mm=D:/old1.gguf', '--mmproj=D:/old2.gguf', '--mmproj', 'D:/old3.gguf'],
    'D:/new.gguf',
  )).config.slots[0]
  assert.deepEqual(updated.args, ['-m', '{model}', '-mm=D:/new.gguf', '--mmproj=D:/new.gguf', '--mmproj', 'D:/new.gguf'])
  const ini = buildPresetIni([updated]).text
  assert.match(ini, /mmproj = D:\/new\.gguf/)
  assert.doesNotMatch(ini, /old[123]\.gguf/)
})

/* ---------------------------------------------------------------- strata */

test('R5-STRATA-01：Strata run config 优先从真实 state_base/launch 查找，并保留旧布局回退', () => {
  const tmp = tmpDir('dnp-r5-strata-cfg-')
  try {
    const dataRoot = path.join(tmp, 'data')
    const strataRoot = path.join(dataRoot, 'runtimes', 'Strata')
    const launcherRoot = path.join(strataRoot, 'terminal', '1.0.0')
    fs.mkdirSync(path.join(launcherRoot, 'python'), { recursive: true })
    const isWin = process.platform === 'win32'
    const stateBase = isWin ? path.join(tmp, 'localappdata', 'Strata') : path.join(tmp, 'state', 'strata')
    const env = isWin ? { LOCALAPPDATA: path.join(tmp, 'localappdata') } : { XDG_STATE_HOME: path.join(tmp, 'state') }
    const actual = path.join(stateBase, 'launch', 'dsh-chat-strata.json')
    fs.mkdirSync(path.dirname(actual), { recursive: true })
    fs.writeFileSync(actual, '{}')
    assert.equal(strataServeConfigPath({ root: launcherRoot }, 'dsh-chat-strata', { env }), actual)
    // 旧布局也有同名文件时仍优先真实状态目录
    const legacy = path.join(strataRoot, 'launch', 'dsh-chat-strata.json')
    fs.mkdirSync(path.dirname(legacy), { recursive: true })
    fs.writeFileSync(legacy, '{}')
    assert.equal(strataServeConfigPath({ root: launcherRoot }, 'dsh-chat-strata', { env }), actual)
    // 不存在时保留旧布局默认路径（调用方读不到会回退 launch）
    assert.equal(strataServeConfigPath({ root: launcherRoot }, 'nope', { env }), path.join(strataRoot, 'launch', 'nope.json'))
  } finally { rmTmp(tmp) }
})

test('R5-STRATA-02：过滤 argparse 缩写托管参数，且托管参数在 extraArgs 之后生效', async () => {
  assert.deepEqual(
    filterStrataExtraArgs(['--kv', 'q4', '--acc', 'lan', '--por', '9', '--no-a', '--access=lan', '--port=9', '--parallel', '2', '--thinking', 'off']),
    ['--kv', 'q4', '--parallel', '2', '--thinking', 'off'],
  )
  const tmp = tmpDir('dnp-r5-strata-arg-')
  try {
    const model = path.join(tmp, 'm.strata')
    fs.writeFileSync(model, 'x')
    const launcher = { root: tmp, python: 'python.exe', script: 'strata.py' }
    let argv = null
    const spawnOk = (py, args) => {
      argv = args.map(String)
      const c = new EventEmitter()
      c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 1; c.kill = () => {}
      setTimeout(() => {
        c.stdout.write(JSON.stringify({ ok: true, serving: true, urls: ['http://127.0.0.1:8123'], profile: 'p' }) + '\n')
        c.stdout.end(); c.emit('close', 0, null)
      }, 1)
      return c
    }
    const r = await strataLaunch(launcher, {
      modelPath: model, preset: 'dsh-chat', port: 8123,
      extra: ['--acc', 'lan', '--kv', 'q4', '--port', '9999', '--access', 'lan'],
      spawn: spawnOk,
    })
    assert.equal(r.ok, true)
    assert.ok(argv.lastIndexOf('--port') > argv.indexOf('--kv'), '托管 --port 必须排在 extraArgs 之后')
    assert.equal(argv[argv.lastIndexOf('--port') + 1], '8123')
    assert.equal(argv[argv.lastIndexOf('--access') + 1], 'local')
    // extraArgs 里漏网的 --port 9999 仍在数组更靠前的位置（被后面的托管值覆盖），但托管值必须最后出现
    assert.ok(argv.lastIndexOf('--port') !== argv.indexOf('--port'))
  } finally { rmTmp(tmp) }
})

test('R5-STRATA-03：runStrata / startStrataServe 清理继承的 STRATA_COMPONENTS_DIR 并指向数据根', async () => {
  const old = process.env.STRATA_COMPONENTS_DIR
  const tmp = tmpDir('dnp-r5-strata-env-')
  try {
    const dataRoot = path.join(tmp, 'data')
    const strataRoot = path.join(dataRoot, 'runtimes', 'Strata')
    const launcherRoot = path.join(strataRoot, 'terminal', '1.0.0')
    fs.mkdirSync(path.join(launcherRoot, 'python'), { recursive: true })
    fs.writeFileSync(path.join(launcherRoot, 'strata.py'), '# fake')
    const expected = path.join(strataRoot, 'components')
    fs.mkdirSync(path.join(expected, 'shapes'), { recursive: true })
    const stale = path.join(tmp, 'stale-components')
    fs.mkdirSync(stale, { recursive: true })
    process.env.STRATA_COMPONENTS_DIR = stale
    const launcher = { root: launcherRoot, python: path.join(launcherRoot, 'python', 'python.exe'), script: path.join(launcherRoot, 'strata.py') }

    let runEnv = null
    const spawnRun = (py, args, opts) => {
      runEnv = opts.env
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 42; c.kill = () => {}
      setImmediate(() => c.emit('close', 0, null))
      return c
    }
    await runStrata(launcher, ['probe'], { spawn: spawnRun })
    assert.ok(runEnv)
    assert.equal(runEnv.STRATA_COMPONENTS_DIR, expected, 'runStrata 必须清掉宿主继承值并注入数据根组件目录')

    let serveEnv = null
    const spawnServe = (py, args, opts) => {
      serveEnv = opts.env
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 43; c.kill = () => {}
      setTimeout(() => {
        c.stdout.write(JSON.stringify({ event: 'ready', bound_port: 4444, model_id: 'm', api_url: 'http://127.0.0.1:4444', pid: 43 }) + '\n')
        c.stdout.end(); setTimeout(() => c.emit('exit', 0, null), 5)
      }, 5)
      return c
    }
    const r = await startStrataServe(launcher, { configPath: path.join(tmp, 'cfg.json'), port: 4444, timeoutMs: 2000, spawn: spawnServe })
    assert.equal(r.ok, true)
    assert.ok(serveEnv)
    assert.equal(serveEnv.STRATA_COMPONENTS_DIR, expected, 'startStrataServe 必须清掉宿主继承值并注入数据根组件目录')

    // 显式 opts.env 覆盖仍然尊重
    let overrideEnv = null
    const spawnOverride = (py, args, opts) => {
      overrideEnv = opts.env
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 44; c.kill = () => {}
      setImmediate(() => c.emit('close', 0, null))
      return c
    }
    await runStrata(launcher, ['probe'], { env: { STRATA_COMPONENTS_DIR: stale }, spawn: spawnOverride })
    assert.equal(overrideEnv.STRATA_COMPONENTS_DIR, stale)
  } finally {
    if (old === undefined) delete process.env.STRATA_COMPONENTS_DIR; else process.env.STRATA_COMPONENTS_DIR = old
    rmTmp(tmp)
  }
})

/* ---------------------------------------------------------------- inference / adapter */

test('R5-INF-01：固定目录布局的显式 llamaExe 不再被 runtimePaths 旧构建遮蔽', async () => {
  const root = tmpDir('dnp-r5-inf01-')
  try {
    const rt = path.join(root, 'runtimes')
    const fixedExe = path.join(rt, 'llama-cuda', 'llama-server.exe')
    const oldExe = path.join(rt, 'llamacpp-cuda-b11871', 'llama-server.exe')
    for (const f of [fixedExe, oldExe]) {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, 'exe')
    }
    const model = path.join(root, 'Mods', 'GGUF', 'demo.gguf')
    fs.mkdirSync(path.dirname(model), { recursive: true })
    fs.writeFileSync(model, 'gguf')
    const config = {
      schema: 2, dataRoot: root, backendPref: 'llamacpp-cuda', runtimeEnabled: true,
      runtimePaths: { 'llamacpp-cuda': oldExe }, llamaExe: fixedExe,
      slots: [{ id: 'chat-llamacpp', role: 'chat', backend: 'llamacpp-cuda', model, alias: 'chat', enabled: true, llm: true, contextWindow: 4096, args: [] }],
      pinned: { 'llamacpp-cuda': model },
    }
    const store = { get: () => config, revision: () => 'r1', save: () => ({ warnings: [], changed: [] }) }
    const manager = createInferenceManager({
      store,
      service: { root, find: () => ({ path: model, name: 'demo', base: 'demo' }) },
      supervisor: { status: () => ({ switching: false, slots: [] }), withExclusive: (fn) => fn(), updateSlots: () => {}, opts: {}, ensure: async () => {} },
      apply: () => {}, models: async () => ({ gguf: [], flm: [], strata: [] }), log: () => {},
      ogaInspect: async () => ({ ready: false, installed: false, available: false, reason: 'skip' }),
    })
    const projected = manager.project(config).find((s) => s.id === 'chat-llamacpp')
    assert.equal(projected.exePath, fixedExe, '固定目录 llamaExe 必须按同一后端优先')
    const snap = await manager.snapshot()
    assert.equal(snap.options.find((o) => o.id === 'llamacpp-cuda').exe, fixedExe)
  } finally { rmTmp(root) }
})

function adapterServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => handler(req, res)) })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/v1' }))
  })
}
async function collectAdapter(adapter, options) {
  const out = []
  for await (const c of adapter.stream(options)) out.push(c)
  return out
}

test('R5-ADP-01：tool_call 首帧省略 function.name 时不产出 name:undefined，DSH schema 合法', async () => {
  const frame = (o) => 'data: ' + JSON.stringify(o) + '\n\n'
  const { srv, base } = await adapterServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '' } }] }, finish_reason: null }] }))
    res.write(frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'web_search', arguments: '{"q":"x"}' } }] }, finish_reason: 'tool_calls' }] }))
    res.end('data: [DONE]\n\n')
  })
  try {
    const a = createAdapter({ baseURL: base, models: [{ id: 'm', name: 'M', contextWindow: 4096 }] })
    const chunks = await collectAdapter(a, { provider: 'npu-local', model: 'm', messages: [] })
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta')
    assert.ok(deltas.length >= 2)
    assert.equal(Object.hasOwn(deltas[0], 'name'), false, '首帧 name 缺省时不得有自有属性 name')
    assert.equal(Object.hasOwn(deltas[1], 'name'), true)
    assert.equal(deltas[1].name, 'web_search')
    for (const c of chunks) {
      if (c.type === 'tool-call-delta' && Object.hasOwn(c, 'name')) assert.equal(typeof c.name, 'string')
    }
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally { await closeSrv(srv) }
})

test('R5-ADP-02：非流式 JSON 回退分支输出 reasoning 与 tool_calls（与 SSE 等价）', async () => {
  const data = {
    choices: [{
      message: {
        role: 'assistant', content: '我查一下', reasoning_content: '先思考',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"queries":["x"]}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
  const { srv, base } = await adapterServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data))
  })
  try {
    const a = createAdapter({ baseURL: base, models: [{ id: 'qwen4-local', name: 'Q4', contextWindow: 128000 }] })
    const chunks = await collectAdapter(a, { provider: 'npu-local', model: 'qwen4-local', messages: [] })
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === '先思考'))
    assert.ok(chunks.some((c) => c.type === 'block-end' && c.block && c.block.type === 'text' && c.block.text === '我查一下'))
    const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block && c.block.type === 'tool-call')
    assert.ok(toolEnd)
    assert.equal(toolEnd.block.name, 'web_search')
    assert.deepEqual(JSON.parse(toolEnd.block.arguments), { queries: ['x'] })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally { await closeSrv(srv) }
})

test('R5-ADP-03：SSE 截断（无 finish_reason / [DONE] 或半截 JSON 行）不得按成功收尾', async () => {
  const frame = (o) => 'data: ' + JSON.stringify(o) + '\n\n'
  {
    const { srv, base } = await adapterServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"queries":["x"' } }] }, finish_reason: null }] }))
      res.end()
    })
    try {
      const a = createAdapter({ baseURL: base, models: [{ id: 'm', name: 'M', contextWindow: 4096 }] })
      const chunks = await collectAdapter(a, { provider: 'npu-local', model: 'm', messages: [] })
      assert.equal(chunks.filter((c) => c.type === 'block-end' && c.block && c.block.type === 'tool-call').length, 0, '半截 tool_call 不得作为完整块下发')
      assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'error' } })
    } finally { await closeSrv(srv) }
  }
  {
    const { srv, base } = await adapterServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(frame({ choices: [{ delta: { content: '前半段' }, finish_reason: null }] }))
      res.write('data: {"choices":[{"delta":{"content":"后半')
      res.end()
    })
    try {
      const a = createAdapter({ baseURL: base, models: [{ id: 'm', name: 'M', contextWindow: 4096 }] })
      const chunks = await collectAdapter(a, { provider: 'npu-local', model: 'm', messages: [] })
      assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '前半段')
      assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'error' } })
    } finally { await closeSrv(srv) }
  }
})

test('R5-ROUTE-01：llama.cpp 槽位的 alsoServes 别名在未加载/已加载时都出现在 _advertisedModels', () => {
  const root = tmpDir('dnp-r5-route-')
  try {
    const gguf = path.join(root, 'mods', 'Embed.gguf')
    fs.mkdirSync(path.dirname(gguf), { recursive: true })
    fs.writeFileSync(gguf, 'gguf')
    const base = { id: 'memory', backend: 'llamacpp-cuda', model: gguf, name: 'Embed', alias: 'memory', embed: true, llm: false, enabled: true, alsoServes: ['embed-gemma:300m'] }
    const sup = new NpuSupervisor({ dataRoot: root, log: () => {}, slots: [base] })
    assert.ok(sup._advertisedModels().includes('embed-gemma:300m'), '未加载时也要广告 alsoServes')
    sup.slots.get('memory').routerModel = 'memory'
    assert.ok(sup._advertisedModels().includes('embed-gemma:300m'), '已加载（routerModel 非空）时也要广告 alsoServes')
  } finally { rmTmp(root) }
})

/* ---------------------------------------------------------------- agent / tasks / mcp */

test('R5-AGENT-01：显式 role 命中多个同 role 槽位时选满足任务/多模态的那个，而非排名第一', async () => {
  const mkSlot = (o) => ({ backend: 'llamacpp-cuda', enabled: true, llm: true, embed: false, contextWindow: 4096, ...o })
  const slots = [
    mkSlot({ id: 'chat-1', backend: 'llamacpp-cuda', role: 'chat', alias: 'chat', name: 'chat', model: 'D:/m/chat1.gguf' }),
    mkSlot({ id: 'chat-2', backend: 'llamacpp-vulkan', role: 'chat', alias: 'chat2', name: 'chat2', model: 'D:/m/chat2.gguf', tasks: ['translate'] }),
  ]
  const config = { slots, backendPref: 'llamacpp-cuda' }
  const status = { slots: [{ id: 'chat-1', ready: true, running: true }, { id: 'chat-2', ready: true, running: true }] }
  const requests = []
  const defs = createAgentToolDefs({
    getConfig: () => config, getStatus: () => status, getFrontUrl: () => 'http://127.0.0.1:1/v1', log: () => {},
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, model: body.model })
      return { ok: true, status: 200, text: async () => JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok-from-' + body.model }, finish_reason: 'stop' }] }) }
    },
  })
  const npuRun = defs.find((d) => d.name === 'npu_run')
  const out = await npuRun.execute({ role: 'chat', task: 'translate', prompt: 'hello' })
  assert.match(String(out), /ok-from-chat2/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'chat2')

  const slotsV = [
    mkSlot({ id: 'vision-1', backend: 'llamacpp-cuda', role: 'vision', alias: 'vision', name: 'vision', model: 'D:/m/v1.gguf', mmproj: '' }),
    mkSlot({ id: 'vision-2', backend: 'llamacpp-vulkan', role: 'vision', alias: 'vision2', name: 'vision2', model: 'D:/m/v2.gguf', mmproj: 'D:/m/v2-mmproj.gguf' }),
  ]
  const stV = { slots: [{ id: 'vision-1', ready: true, running: true }, { id: 'vision-2', ready: true, running: true }] }
  const picked = resolveRoleSlot({ slots: slotsV, backendPref: 'llamacpp-cuda' }, stV, 'vision', { mode: 'vision' })
  assert.equal(picked.ok, true)
  assert.equal(picked.slot.id, 'vision-2')
})

test('R5-TASKS-01：没有 mmproj 的视觉槽位不再广告视觉任务/vision 能力（与工具选槽门一致）', () => {
  const slot = { id: 'vision', backend: 'llamacpp-cuda', role: 'vision', alias: 'vision', model: 'D:/m/vision.gguf', enabled: true, llm: true, embed: false, mmproj: '' }
  assert.deepEqual(tasksForSlot(slot), [])
  const cap = capabilitiesOfSlot(slot)
  assert.deepEqual(cap.endpoints, [])
  assert.equal(cap.gen, false)
  assert.equal(cap.embed, false)
  assert.ok(!openAICapabilities(cap).includes('vision'))
  const snap = capabilitySnapshot({ slots: [slot], backendPref: 'llamacpp-cuda' }, { slots: [{ id: 'vision', ready: true }] })
  assert.deepEqual(snap.roles[0].tasks, [])
  assert.equal(snap.roles[0].multimodal, false)
  const withMm = { ...slot, mmproj: 'D:/m/mmproj.gguf' }
  assert.ok(tasksForSlot(withMm).includes('ocr'))
  assert.ok(openAICapabilities(capabilitiesOfSlot(withMm)).includes('vision'))
})

test('R5-TASKS-02：llm:false 且 embed:false 不再广告 embedding（并给出配置告警）', () => {
  const out = normalizeConfig({
    schema: 2, dataRoot: 'D:/dnp-r5-dead', backendPref: 'llamacpp-cuda',
    slots: [{ id: 'memory', backend: 'llamacpp-cuda', model: 'D:/m/plain.gguf', role: 'memory', alias: 'memory', llm: false, embed: false, enabled: true, contextWindow: 4096 }],
  })
  assert.ok(out.warnings.some((w) => /同时关闭了 llm 与 embedding/.test(w)))
  const s = out.config.slots[0]
  assert.deepEqual(tasksForSlot(s), [])
  const cap = capabilitiesOfSlot(s)
  assert.deepEqual(cap.endpoints, [])
  assert.equal(cap.embed, false)
  assert.equal(cap.gen, false)
  assert.deepEqual(openAICapabilities(cap), [])
  assert.doesNotMatch(buildPresetIni([s]).text, /embeddings\s*=/)
  // 真向量槽回归
  assert.deepEqual(tasksForSlot({ role: 'memory', embed: true, llm: false }), ['embed'])
})

test('R5-MCP-01：DSH_HOME 为空时 MCP 服务器不得读取 cwd 的 dsh-npu.json 并连接其端口', async () => {
  const tmp = tmpDir('dnp-r5-mcp-')
  let hits = 0
  const mock = http.createServer((req, res) => { hits += 1; res.writeHead(404); res.end('no') })
  const port = await listen(mock)
  try {
    const home = path.join(tmp, 'home'); const cwd = path.join(tmp, 'cwd')
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(cwd, { recursive: true })
    fs.writeFileSync(path.join(cwd, 'dsh-npu.json'), JSON.stringify({ frontPort: port }))
    const env = { ...process.env, USERPROFILE: home, HOME: home }
    delete env.DSH_HOME; delete env.DSH_NPU_BASE_URL; delete env.DSH_NPU_CONFIG
    const script = fileURLToPath(new URL('../mcp-server.mjs', import.meta.url))
    const child = spawn(process.execPath, [script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let err = ''
    child.stderr.on('data', (c) => { err += c })
    child.stdout.resume()
    const exited = await new Promise((resolve) => {
      let settled = false
      const done = (code) => { if (settled) return; settled = true; resolve(code) }
      child.on('exit', done)
      setTimeout(() => { try { child.kill() } catch { /* ignore */ } ; done('TIMEOUT') }, 5000)
    })
    assert.notEqual(exited, 0, '没有 home 配置时必须非零退出，不能静默读取 cwd 配置')
    assert.match(err, /找不到燧心/)
    assert.equal(hits, 0, '不得向 cwd 配置的端口发出任何请求')
  } finally {
    await closeSrv(mock)
    rmTmp(tmp)
  }
})
