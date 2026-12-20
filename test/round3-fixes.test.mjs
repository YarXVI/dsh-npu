/**
 * 第三轮审查（2026-12-18）更新/安装专题回归：F-01 至 F-09。
 * 复现来源：_npu-audit-20261218/round3-update/report.md。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { installFlmUpdate, checkFrameworkUpdates, installedBuildOfBackend, installedLlamaBuild, createUpdateCenter, declaredLlamaBuild } from '../lib/framework-update.mjs'
import { installLatestLlama } from '../lib/latest-install.mjs'
import { LLAMACPP_BUILD, migrateRuntimeLayout } from '../lib/runtimes.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { updateStrata, installStrataVariant } from '../lib/strata-install.mjs'
import { assertSafeRemoteUrlResolved } from '../lib/mirrors.mjs'
import { fetchSafeUrl } from '../lib/safe-fetch.mjs'
import { createOgaInstaller } from '../lib/oga-install.mjs'
import { createPanelApi } from '../lib/panel-api.mjs'
import { fixture, response, flush, harness, byTestId, text, writes, deferred } from './client-harness.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { createLogger, MAX_BYTES } from '../lib/log.mjs'
import { migrateModsLayout, rewriteModsPath, scanMods } from '../lib/mods.mjs'
import { normalizePreset } from '../lib/slot-params.mjs'

const tmp = (p = 'dnp-r3-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fakeChild = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 424242; c.kill = () => true; return c }
const fakeRelease = (build, extra = {}) => ({
  build,
  page: 'https://github.com/ggml-org/llama.cpp/releases',
  assets: Object.fromEntries(Object.keys(extra.assets || { 'llamacpp-vulkan': 1, 'llamacpp-rocm': 1, 'llamacpp-cuda': 1 }).map((id) => [id, { name: `llama-${build}-${id}.zip`, size: 100, sha256: 'a'.repeat(64), url: `https://github.com/x/${build}/${id}.zip` }])),
  ...extra,
})

test('R3 F-01：framework-update 流式回退写盘失败只 reject，不再未捕获 error 崩宿主', async () => {
  const dataRoot = tmp()
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/zip', 'content-length': '16' }); res.end('PK-not-a-real-zip') })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const assetName = 'fastflowlm_test.zip'
    fs.mkdirSync(path.join(dataRoot, 'frameworks', assetName + '.part'), { recursive: true })
    await assert.rejects(() => installFlmUpdate({
      dataRoot, version: '9.9.9',
      asset: { name: assetName, size: 16, sha256: 'a'.repeat(64), url: 'http://127.0.0.1:' + srv.address().port + '/' + assetName },
      allowLoopbackForTest: true, onProgress: () => {}, chunkAttempts: 1, downloadRounds: 1,
    }), /EISDIR|illegal operation/i)
  } finally { await new Promise((r) => srv.close(r)); fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-01：framework-update 流式下载中断后 WriteStream 已关闭且 .part 不残留', async () => {
  const dataRoot = tmp()
  const origFetch = globalThis.fetch
  const origCWS = fs.createWriteStream
  const streams = []
  let downloadCalls = 0
  globalThis.fetch = async () => {
    downloadCalls += 1
    if (downloadCalls === 1) return new Response('PK-probe', { status: 200, headers: { 'content-type': 'application/zip' } })
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(4096)); setTimeout(() => { try { c.error(new Error('connection dropped')) } catch { /* ignore */ } }, 10) },
    }), { status: 200, headers: { 'content-type': 'application/zip', 'content-length': '1048576' } })
  }
  fs.createWriteStream = function (...args) { const s = origCWS.apply(this, args); streams.push(s); return s }
  try {
    const assetName = 'fastflowlm_drop.zip'
    await assert.rejects(() => installFlmUpdate({
      dataRoot, version: '9.9.9',
      asset: { name: assetName, size: 1048576, sha256: 'a'.repeat(64), url: 'https://example.com/' + assetName },
      allowLoopbackForTest: true, onProgress: () => {}, chunkAttempts: 1, downloadRounds: 1,
    }), /terminated|drop|下载失败|下载中断|读取|aborted/i)
    await sleep(30)
    assert.ok(streams.length >= 1)
    const s = streams[0]
    assert.equal(s.destroyed, true, 'WriteStream 必须已销毁')
    assert.equal(s.closed, true, 'WriteStream 必须已 close 释放 fd')
    assert.equal(fs.existsSync(path.join(dataRoot, 'frameworks', assetName + '.part')), false, '.part 必须清理')
  } finally { globalThis.fetch = origFetch; fs.createWriteStream = origCWS; fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-02/F-03：Strata 更新与变体安装显式使用数据根 components；退出码 0 但探测不到不能报成功', async () => {
  const dataRoot = tmp()
  try {
    const base = path.join(dataRoot, 'runtimes', 'Strata')
    const term = path.join(base, 'terminal', '0.1.75.0')
    fs.mkdirSync(path.join(term, 'python'), { recursive: true })
    fs.writeFileSync(path.join(term, 'python', 'python.exe'), 'dummy')
    fs.writeFileSync(path.join(term, 'strata.py'), '# dummy')
    fs.mkdirSync(path.join(base, 'components', 'shapes'), { recursive: true })
    let upd = null
    const r1 = await updateStrata({ dataRoot, timeoutMs: 5000, log: () => {}, onLine: () => {}, spawn: (exe, args, opts) => {
      upd = { exe, args, opts }
      const c = fakeChild(); setImmediate(() => c.emit('close', 0, null)); return c
    } })
    assert.ok(upd && upd.opts, 'updateStrata 必须真正 spawn')
    assert.equal(upd.opts.env.STRATA_COMPONENTS_DIR, path.join(base, 'components'))
    assert.equal(upd.opts.cwd, term)
    assert.equal(r1.ok, false, '伪 launcher 探测不到可用 Strata，退出码 0 也不能 ok:true')

    let vcap = null
    const r2 = await installStrataVariant('strata-hip', {
      dataRoot, log: () => {}, onLine: () => {},
      launcher: { root: term, python: path.join(term, 'python', 'python.exe'), script: path.join(term, 'strata.py') },
      execFile: (exe, args, opts, cb) => { vcap = { exe, args, opts }; const c = new EventEmitter(); setImmediate(() => cb(null, 'Engine updated\n', '')); return c },
      probe: async () => ({ available: false, version: '', reason: '注入：探测不到可用 Strata' }),
    })
    assert.equal(vcap.opts.env.STRATA_COMPONENTS_DIR, path.join(base, 'components'))
    assert.equal(vcap.opts.cwd, term)
    assert.equal(r2.ok, false, '变体安装退出码 0 但 probe.available=false 必须 ok:false')
    assert.match(r2.reason, /探测不到可用的 Strata/)
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-09：Strata 更新超时后子进程不回报 close，也能在强制截止内 settle', async () => {
  const dataRoot = tmp()
  try {
    const term = path.join(dataRoot, 'runtimes', 'Strata', 'terminal', '0.1.75.0')
    fs.mkdirSync(path.join(term, 'python'), { recursive: true })
    fs.writeFileSync(path.join(term, 'python', 'python.exe'), 'dummy')
    fs.writeFileSync(path.join(term, 'strata.py'), '# dummy')
    const p = updateStrata({ dataRoot, timeoutMs: 30, killWaitMs: 80, log: () => {}, onLine: () => {}, spawn: () => fakeChild() })
    const r = await Promise.race([p, sleep(1500).then(() => ({ __timeout: true }))])
    assert.equal(r.__timeout, undefined, 'updateStrata 不得永久 pending')
    assert.equal(r.ok, false)
    assert.equal(r.timedOut, true)
    assert.match(r.reason, /超过插件等待上限/)
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-04：跨后端更新检查按变体分别判断，旧 CUDA 不被已最新 Vulkan 掩盖', async () => {
  const dataRoot = tmp()
  const root = path.join(dataRoot, 'runtimes')
  const origFetch = globalThis.fetch
  for (const [dir, ver] of [['llama-vulkan', 'b12182'], ['llama-cuda', 'b11800']]) {
    const d = path.join(root, dir); fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'llama-server.exe'), 'MZ'); fs.writeFileSync(path.join(d, '.version'), ver + '\n')
  }
  const mkAsset = (variant) => { const name = 'llama-b12182-bin-win-' + variant + '-x64.zip'; return { id: name, name, size: 100, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12182/' + name } }
  globalThis.fetch = async (input) => String(input).includes('/repos/ggml-org/llama.cpp/releases') ? new Response(JSON.stringify([{ tag_name: 'b12182', assets: [mkAsset('vulkan'), mkAsset('cuda-12.4')] }]), { status: 200 }) : new Response('{}', { status: 404 })
  try {
    const chk = await checkFrameworkUpdates({ runtimeRoot: root, backendPref: 'llamacpp-cuda', hw: { gpus: [], npus: [] }, mirror: 'off' })
    const item = chk.items.find((x) => x.id === 'llamacpp')
    assert.equal(item.available, true, 'CUDA 落后时整个 llama.cpp 条目必须可更新')
    assert.equal(item.variants.length, 3)
    assert.equal(item.variants[0].id, 'llamacpp-cuda', '当前偏好的变体排在最前')
    const cuda = item.variants.find((v) => v.id === 'llamacpp-cuda')
    const vulkan = item.variants.find((v) => v.id === 'llamacpp-vulkan')
    assert.equal(cuda.current, 'b11800'); assert.equal(cuda.available, true)
    assert.equal(vulkan.current, 'b12182'); assert.equal(vulkan.available, false)
    assert.equal(item.variants.find((v) => v.id === 'llamacpp-rocm').installed, false)

    const installedCalls = []
    const up = createUpdateCenter({
      dataRoot, log: () => {},
      checkFn: async () => chk,
      installLlama: async (o) => { installedCalls.push(o); return { exe: path.join(root, 'llama-cuda', 'llama-server.exe'), version: o.build, downloaded: true } },
      onInstalled: () => {},
    })
    await up.check(true)
    const r = await up.install('llamacpp', { variant: 'llamacpp-cuda' })
    assert.equal(installedCalls.length, 1)
    assert.equal(installedCalls[0].backendId, 'llamacpp-cuda', '显式选中的旧 CUDA 变体必须被安装')
    assert.equal(installedCalls[0].build, 'b12182')
    await assert.rejects(() => up.install('llamacpp', { variant: 'llamacpp-vulkan' }), /已是最新/)
  } finally { globalThis.fetch = origFetch; fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-05：空壳运行时目录不再算已安装；更新检查提示可更新', async () => {
  const dataRoot = tmp()
  const root = path.join(dataRoot, 'runtimes')
  const origFetch = globalThis.fetch
  try {
    // 旧布局空壳：只有 README
    fs.mkdirSync(path.join(root, 'llamacpp-vulkan-b12182'), { recursive: true })
    fs.writeFileSync(path.join(root, 'llamacpp-vulkan-b12182', 'README.txt'), 'hollow')
    // 固定目录空壳：.version 有值但没有 llama-server.exe
    fs.mkdirSync(path.join(root, 'llama-cuda'), { recursive: true })
    fs.writeFileSync(path.join(root, 'llama-cuda', '.version'), 'b12182\n')
    assert.equal(installedBuildOfBackend(root, 'llamacpp-vulkan'), '')
    assert.equal(installedBuildOfBackend(root, 'llamacpp-cuda'), '')
    assert.equal(installedLlamaBuild(root), declaredLlamaBuild())
    globalThis.fetch = async (input) => String(input).includes('/repos/ggml-org/llama.cpp/releases') ? new Response(JSON.stringify([{ tag_name: 'b12182', assets: [{ id: 'a', name: 'llama-b12182-bin-win-vulkan-x64.zip', size: 100, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: 'https://github.com/x/a.zip' }] }]), { status: 200 }) : new Response('{}', { status: 404 })
    const chk = await checkFrameworkUpdates({ runtimeRoot: root, hw: { gpus: [], npus: [] }, mirror: 'off' })
    const item = chk.items.find((x) => x.id === 'llamacpp')
    assert.equal(item.available, true, '没有任何真正可用构建时更新检查应提示可安装/更新')
  } finally { globalThis.fetch = origFetch; fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-06：内置锁定版回退对旧 exe 带 force 真重装，并按磁盘实际版本回报', async () => {
  const dataRoot = tmp()
  try {
    const fixed = path.join(dataRoot, 'runtimes', 'llama-vulkan')
    fs.mkdirSync(fixed, { recursive: true })
    fs.writeFileSync(path.join(fixed, 'llama-server.exe'), 'old-exe')
    fs.writeFileSync(path.join(fixed, '.version'), 'b11500\n')
    const calls = []
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => { throw new Error('offline') },
      ensureRuntime: async (id, o) => {
        calls.push({ id, o }); assert.equal(o.force, true)
        fs.writeFileSync(path.join(fixed, 'llama-server.exe'), 'new-exe')
        fs.writeFileSync(path.join(fixed, '.version'), LLAMACPP_BUILD + '\n')
        return { exe: path.join(fixed, 'llama-server.exe'), downloaded: true }
      },
    })
    assert.equal(out.source, 'pinned')
    assert.equal(calls.length, 1); assert.equal(calls[0].id, 'llamacpp-vulkan')
    assert.equal(out.version, LLAMACPP_BUILD, '必须回报真正重装后的磁盘版本')
    assert.equal(out.downloaded, true); assert.equal(out.already, false)
    assert.equal(fs.readFileSync(path.join(fixed, '.version'), 'utf8').trim(), LLAMACPP_BUILD)

    // 现有 exe 已达到/超过锁定版本：直接复用，不强制下载
    const data2 = tmp(); const fixed2 = path.join(data2, 'runtimes', 'llama-vulkan')
    fs.mkdirSync(fixed2, { recursive: true }); fs.writeFileSync(path.join(fixed2, 'llama-server.exe'), 'ok'); fs.writeFileSync(path.join(fixed2, '.version'), 'b12000\n')
    let ensureCalls = 0
    const out2 = await installLatestLlama('llamacpp-vulkan', { dataRoot: data2, resolve: async () => { throw new Error('offline') }, ensureRuntime: async () => { ensureCalls += 1; return {} } })
    assert.equal(ensureCalls, 0); assert.equal(out2.version, 'b12000'); assert.equal(out2.already, true)
    fs.rmSync(data2, { recursive: true, force: true })
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('R3 F-07：DNS 解析到回环/私网被拒；重定向逐跳校验且不自动跟随', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  await assert.rejects(() => assertSafeRemoteUrlResolved('https://localtest.example/a', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }), /解析到内网\/回环/)
  await assert.rejects(() => assertSafeRemoteUrlResolved('https://private.example/a', { lookup: async () => [{ address: '10.0.0.5', family: 4 }] }), /解析到内网\/回环/)
  const ok = await assertSafeRemoteUrlResolved('https://public.example/a', { lookup: publicLookup })
  assert.equal(ok.hostname, 'public.example')

  let calls = []
  const fakeFetch = async (url) => { calls.push(String(url)); return calls.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }) : new Response('leak', { status: 200 }) }
  await assert.rejects(() => fetchSafeUrl('https://public.example/start', {}, { fetch: fakeFetch, lookup: publicLookup }), /拒绝访问内网/)
  assert.equal(calls.length, 1, '私网中间跳必须在被请求前就拒绝')

  calls = []
  const fake2 = async (url) => { calls.push(String(url)); return calls.length === 1 ? new Response(null, { status: 302, headers: { location: '/next' } }) : new Response('done', { status: 200 }) }
  const res = await fetchSafeUrl('https://public.example/start', {}, { fetch: fake2, lookup: publicLookup })
  assert.equal(await res.text(), 'done')
  assert.deepEqual(calls, ['https://public.example/start', 'https://public.example/next'])
})

test('R3 F-08：OGA 默认下载取消时销毁 WriteStream 并释放 fd/.part', async () => {
  const dataRoot = tmp()
  const origGet = https.get; const origCWS = fs.createWriteStream
  let capturedRes = null; const outs = []
  https.get = function (url, options, cb) {
    const req = new EventEmitter(); req.destroy = () => { try { capturedRes && capturedRes.destroy() } catch { /* ignore */ } }
    const res = new Readable({ read() {} })
    res.statusCode = 200; res.headers = { 'content-length': String(100 * 1024 * 1024) }; capturedRes = res
    process.nextTick(() => { cb(res); res.push(Buffer.alloc(4096, 65)) })
    return req
  }
  fs.createWriteStream = function (...args) { const s = origCWS.apply(this, args); outs.push(s); return s }
  let inst = null
  try {
    const emptyPath = path.join(dataRoot, 'emptypath'); fs.mkdirSync(emptyPath, { recursive: true })
    inst = createOgaInstaller({
      env: { PATH: emptyPath, ProgramFiles: '', 'ProgramFiles(x86)': '', LOCALAPPDATA: '', RYZEN_AI_INSTALLATION_PATH: '', RYZENAI_DIR: '' },
      getConfig: () => ({ dataRoot }), saveConfig: async () => {},
      probe: async () => ({ installed: false, ready: false, version: '', reason: 'stub' }),
      run: async () => ({ code: 1, stdout: '', stderr: 'no python' }), log: () => {},
    })
    const s0 = await inst.start({ confirm: true, pythonAutoInstall: true })
    assert.equal(s0.status, 'running')
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !(outs.length && outs[0].bytesWritten > 0)) await sleep(20)
    const out = outs[0]
    assert.ok(out && out.bytesWritten > 0, '应进入下载写盘阶段')
    inst.cancel()
    await sleep(150)
    assert.equal(out.destroyed, true, '取消后 WriteStream 必须已销毁')
    assert.equal(out.closed, true, '取消后 WriteStream 必须已 close')
    assert.equal(fs.existsSync(out.path), false, '.part 必须已清理')
  } finally { https.get = origGet; fs.createWriteStream = origCWS; try { inst && inst.dispose && inst.dispose() } catch { /* ignore */ } fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

/* ------------------------------------------------------------ 前端竞态 / 门禁 / 只读 */
const slotsBase = (rows) => ({ ok: true, slots: rows, taskCatalog: [], currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: rows.length, currentFullReason: '', capabilities: [] })
const uiFixture = () => { const f = fixture(); f.config = { ...f.config, backendPref: 'llamacpp-vulkan' }; f.inference = { ...f.inference, selected: 'llamacpp-vulkan' }; f.runtime = { ...f.runtime, slots: [] }; return f }

test('R3 UI-01：模型搜索旧响应迟到不得覆盖新搜索', async () => {
  const f = uiFixture(); const searches = []
  const app = harness((u, opts) => {
    const s = String(u)
    if (s.endsWith('/model/search')) { const d = deferred(); searches.push(d); return d.promise }
    if (s.endsWith('/slots')) return response(slotsBase([]))
    return response(f)
  })
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    const q = () => byTestId(app, 'dnp-hub-q')
    q().props.onChange({ target: { value: 'qwen 7b gguf' } }); app.render(); q().props.onKeyDown({ key: 'Enter' }); await flush(1)
    app.render(); assert.equal(searches.length, 1)
    byTestId(app, 'dnp-hub-close').props.onClick(); app.render()
    q().props.onChange({ target: { value: 'llama 3 gguf' } }); app.render(); q().props.onKeyDown({ key: 'Enter' }); await flush(1); app.render()
    assert.equal(searches.length, 2)
    searches[1].resolve(response({ ok: true, items: [{ id: 'meta-llama/Llama-3-GGUF', downloads: 10, likes: 1, tags: ['gguf'] }] })); await flush(6); app.render()
    assert.ok(byTestId(app, 'dnp-hub-item-meta-llama/Llama-3-GGUF'))
    searches[0].resolve(response({ ok: true, items: [{ id: 'Qwen/Qwen2.5-7B-Instruct-GGUF', downloads: 999, likes: 50, tags: ['gguf'] }] })); await flush(6); app.render()
    assert.ok(byTestId(app, 'dnp-hub-item-meta-llama/Llama-3-GGUF'), '较新的 llama 搜索结果必须保留')
    assert.equal(byTestId(app, 'dnp-hub-item-Qwen/Qwen2.5-7B-Instruct-GGUF'), undefined, '迟到的旧 qwen 响应不得覆盖')
  } finally { app.dispose() }
})

test('R3 UI-02：选仓库文件列表的旧响应不得串到新仓库', async () => {
  const f = uiFixture(); const searches = []; const fileReqs = []
  const app = harness((u, opts) => {
    const s = String(u)
    if (s.endsWith('/model/search')) { const d = deferred(); searches.push({ d, body: JSON.parse(opts.body) }); return d.promise }
    if (s.endsWith('/model/files')) { const d = deferred(); fileReqs.push({ d, body: JSON.parse(opts.body) }); return d.promise }
    if (s.endsWith('/slot/enable-all')) return response({ ok: true })
    if (s.endsWith('/slots')) return response(slotsBase([]))
    return response(f)
  })
  const btn = (root, label) => { const stack = [root]; while (stack.length) { const n = stack.shift(); if (!n || typeof n !== 'object') continue; if ((n.type === 'button' || (n.props && n.props.type === 'button')) && text(n).trim() === label) return n; for (const c of n.children || []) stack.push(c) } return null }
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    const q = () => byTestId(app, 'dnp-hub-q')
    q().props.onChange({ target: { value: 'qwen 7b gguf' } }); app.render(); q().props.onKeyDown({ key: 'Enter' }); await flush(1); app.render()
    const items = [{ id: 'Qwen/Qwen2.5-7B-GGUF', downloads: 999, likes: 50, tags: ['gguf'] }, { id: 'Other/Repo-GGUF', downloads: 11, likes: 2, tags: ['gguf'] }]
    searches[0].d.resolve(response({ ok: true, items })); await flush(6); app.render()
    btn(byTestId(app, 'dnp-hub-item-Qwen/Qwen2.5-7B-GGUF'), '选量化').props.onClick(); await flush(1); app.render()
    assert.equal(fileReqs.length, 1); assert.equal(fileReqs[0].body.repo, 'Qwen/Qwen2.5-7B-GGUF')
    byTestId(app, 'dnp-hub-close').props.onClick(); app.render()
    q().props.onKeyDown({ key: 'Enter' }); await flush(1); app.render()
    assert.equal(searches.length, 2)
    searches[1].d.resolve(response({ ok: true, items })); await flush(6); app.render()
    btn(byTestId(app, 'dnp-hub-item-Other/Repo-GGUF'), '选量化').props.onClick(); await flush(1); app.render()
    assert.equal(fileReqs.length, 2); assert.equal(fileReqs[1].body.repo, 'Other/Repo-GGUF')
    fileReqs[1].d.resolve(response({ ok: true, files: [{ path: 'other-q4.gguf', size: 1000000, quant: 'Q4_K_M' }] })); await flush(6); app.render()
    assert.ok(byTestId(app, 'dnp-hub-file-other-q4.gguf'))
    fileReqs[0].d.resolve(response({ ok: true, files: [{ path: 'qwen-q4.gguf', size: 2000000, quant: 'Q4_K_M' }] })); await flush(6); app.render()
    const picker = byTestId(app, 'dnp-hub-picker')
    assert.ok(byTestId(app, 'dnp-hub-file-other-q4.gguf'), '仓库 B 的文件必须保留')
    assert.equal(byTestId(app, 'dnp-hub-file-qwen-q4.gguf'), undefined, '仓库 A 的迟到文件列表不得覆盖仓库 B')
    assert.match(text(picker), /Other\/Repo-GGUF/)
  } finally { app.dispose() }
})

test('R3 UI-03：写成功响应缺 rev 时先同步再解禁；服务端转发层统一附最新 rev', async () => {
  // 服务端：dispatch 对所有成功对象响应附 handler 执行后的最新 revision
  let rev = 'rev-1'
  const api = createPanelApi({
    requireConfirm: [],
    getRevision: () => rev,
    setSlotIdle: async () => { rev = 'rev-2'; return { ok: true, id: 'chat', minutes: 15, idleSec: 900 } },
  })
  const out = await api.dispatch('POST', 'slot/idle', { id: 'chat', minutes: 15 })
  assert.equal(out.payload.rev, 'rev-2', 'panel-api 必须附上 saveConfig 之后的最新 rev')

  const f = uiFixture()
  const row = { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: 'D:\\models\\a.gguf', name: 'a', callAs: 'chat', alias: 'chat', role: 'chat', hasAlias: true, isMain: false, onCurrentBackend: true, enabled: false, ready: false, running: false, contextWindow: 4096, keepLoaded: true, idleSec: 180, tasks: ['chat'] }
  f.config.slots = [row]
  let stateRev = 'rev-1'; const fState = { ...f, rev: stateRev }
  const app = harness((u, opts) => {
    const s = String(u)
    if (s.endsWith('/slots')) return response(slotsBase([row]))
    if (s.endsWith('/state')) return response({ ...fState, rev: stateRev })
    if (s.endsWith('/slot/idle')) { stateRev = 'rev-2'; return response({ ok: true, id: row.id, minutes: 15, idleSec: 900 }) }
    if (s.endsWith('/slot/enable-all')) return response({ ok: true })
    return response({ ...fState, rev: stateRev })
  })
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    byTestId(app, 'dnp-callrow-idle-' + row.id).props.onClick(); app.render()
    byTestId(app, 'dnp-idle-minutes').props.onChange({ target: { value: '15' } }); app.render()
    byTestId(app, 'dnp-idle-save').props.onClick(); await flush(10); app.render()
    assert.equal(byTestId(app, 'dnp-conflict'), undefined)
    byTestId(app, 'dnp-enable-all-slots').props.onClick(); await flush(8); app.render()
    const posts = writes(app).filter((c) => String(c.url).endsWith('/slot/enable-all'))
    assert.equal(posts.length, 1)
    assert.equal(posts[0].options.headers['x-dsh-npu-base-rev'], 'rev-2', '下一次写必须带刷新后的最新 rev')
    assert.equal(JSON.parse(posts[0].options.body).baseRev, 'rev-2')
    assert.equal(byTestId(app, 'dnp-conflict'), undefined, '不得自造 409 冲突')
  } finally { app.dispose() }
})

test('R3 UI-04：/slots 旧响应迟到不得把启用后的槽位表覆盖回旧状态', async () => {
  const f = uiFixture(); f.config.slots = []
  const rowA = { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: 'D:\\models\\a.gguf', name: 'a', callAs: 'chat', alias: 'chat', role: 'chat', hasAlias: true, isMain: false, onCurrentBackend: true, enabled: false, ready: false, running: false, contextWindow: 4096, keepLoaded: false, tasks: ['chat'] }
  const rowB = { ...rowA, id: 'translate-llamacpp-vulkan', model: 'D:\\models\\b.gguf', name: 'b', callAs: 'translate', alias: 'translate', role: 'translate', tasks: ['translate'], enabled: true }
  const slotReqs = []
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/slots')) { const d = deferred(); slotReqs.push(d); return d.promise }
    if (s.endsWith('/slot/enable-all')) return response({ ok: true, backend: 'llamacpp-vulkan', total: 1, changed: 1 })
    return response(f)
  })
  const rowsNow = () => app.nodes((n) => n.props && n.props.className === 'dnp-calltable-row').length
  try {
    await flush(6); app.render(); assert.equal(slotReqs.length, 1)
    slotReqs[0].resolve(response(slotsBase([rowA]))); await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render(); assert.equal(rowsNow(), 1)
    byTestId(app, 'dnp-refresh-btn').props.onClick(); await flush(6); app.render(); assert.equal(slotReqs.length, 2)
    byTestId(app, 'dnp-enable-all-slots').props.onClick(); await flush(6); app.render(); assert.equal(slotReqs.length, 3)
    slotReqs[2].resolve(response(slotsBase([{ ...rowA, enabled: true }, rowB]))); await flush(6); app.render(); assert.equal(rowsNow(), 2)
    slotReqs[1].resolve(response(slotsBase([rowA]))); await flush(6); app.render()
    assert.equal(rowsNow(), 2, '迟到的旧 /slots 响应必须被忽略')
    assert.ok(byTestId(app, 'dnp-callrow-translate-llamacpp-vulkan'), '刚启用的 translate 行必须保留')
  } finally { app.dispose() }
})

test('2.0：命令栏已移除，唯一启动入口仍遵守启动门禁', async () => {
  const f = uiFixture(); f.config = { ...f.config, backendPref: 'flm', pinned: {}, slots: [] }; f.inference = { ...f.inference, selected: 'flm' }
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/backend')) return response({ ok: true })
    if (s.endsWith('/slots')) return response(slotsBase([]))
    return response(f)
  })
  try {
    await flush(6); app.render()
    const start = byTestId(app, 'dnp-start-btn')
    assert.equal(start.props.disabled, true, '没有可用模型时启动按钮必须禁用')
    assert.equal(app.nodes((n) => n.type === 'button' && text(n).trim() === 'start').length, 0, '2.0 不再渲染底部命令栏的 start 按钮')
    // 即使有人绕过 disabled 直接触发按钮的处理器，启动门禁也必须拒绝且不发 POST。
    start.props.onClick(); await flush(6); app.render()
    assert.equal(writes(app).filter((c) => String(c.url).endsWith('/backend')).length, 0, '门禁不通过时不得发 POST /backend')
    assert.equal(byTestId(app, 'dnp-start-btn').props.disabled, true, '仍处于门禁中；禁用态已把原因显示在按钮下方')
  } finally { app.dispose() }
})

test('R3 UI-06：Strata 可执行文件输入框始终只读，不再接受被丢弃的编辑', async () => {
  const f = uiFixture(); f.backends = { ...f.backends, strata: { available: true, version: '0.1.75', python: 'C:\\ProgramData\\Strata\\strata.exe', variants: [] } }
  const app = harness((u) => String(u).endsWith('/slots') ? response(slotsBase([])) : response(f))
  try {
    await flush(6); app.render(); byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
    const inp = app.nodes((n) => n.props && n.props.id === 'dnp-runtime-path-strata')[0]
    assert.ok(inp, '应渲染 Strata 路径输入框')
    assert.equal(inp.props.value, 'C:\\ProgramData\\Strata\\strata.exe')
    assert.equal(inp.props.disabled, true, 'Strata 路径由后端自动探测，空闲时也必须只读')
    inp.props.onChange({ target: { value: 'C:\\evil\\my-strata.exe' } }); app.render()
    const after = app.nodes((n) => n.props && n.props.id === 'dnp-runtime-path-strata')[0]
    assert.equal(after.props.value, 'C:\\ProgramData\\Strata\\strata.exe', '只读输入不得接受/展示被丢弃的编辑值')
  } finally { app.dispose() }
})

/* ------------------------------------------------------------ 存储 / 迁移 / 日志轮转 */
test('R3 S-01：删除文件夹模型必须整组移入回收站，不能留下分片被当作新模型', async () => {
  const root = tmp('dnp-r3s-del-')
  try {
    const dir = path.join(root, 'Mods', 'GGUF', 'Qwen4-test-GGUF')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'Qwen4-test-00001-of-00002.gguf'), 'part-one'.repeat(200))
    fs.writeFileSync(path.join(dir, 'Qwen4-test-00002-of-00002.gguf'), 'part-two'.repeat(100))
    fs.writeFileSync(path.join(dir, 'mmproj-Qwen4-test-f16.gguf'), 'mmproj'.repeat(20))
    const svc = new BackendService({ root, log: () => {} })
    const before = svc.listModels()
    assert.equal(before.length, 1)
    const r = await svc.deleteModel('llamacpp-vulkan', before[0].file)
    assert.equal(fs.existsSync(dir), false, '原模型文件夹应整体移走')
    assert.equal(path.basename(r.movedTo), 'Qwen4-test-GGUF')
    assert.equal(fs.existsSync(path.join(r.movedTo, 'Qwen4-test-00002-of-00002.gguf')), true, '剩余分片必须一起进入回收站')
    assert.equal(fs.existsSync(path.join(r.movedTo, 'mmproj-Qwen4-test-f16.gguf')), true, '投影文件也要一起移走')
    assert.equal(svc.listModels().length, 0, '删除后不得再列出缺片的残留模型')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R3 S-02：旧 Mods/llamacpp 扁平容器迁移时摊平进 GGUF，模型数量/名称不塌缩', () => {
  const root = tmp('dnp-r3s-mig-')
  try {
    const legacy = path.join(root, 'Mods', 'llamacpp')
    fs.mkdirSync(path.join(legacy, 'nested-model'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'Qwen2.5-1.5B-Q4_K_M.gguf'), 'A'.repeat(100))
    fs.writeFileSync(path.join(legacy, 'Ling-3.0-Q8_0.gguf'), 'B'.repeat(200))
    fs.writeFileSync(path.join(legacy, 'nested-model', 'n.gguf'), 'C'.repeat(50))
    const svcBefore = new BackendService({ root, log: () => {} })
    assert.equal(svcBefore.listModels().length, 3, '迁移前（兼容旧 Mods/llamacpp 扫描）应有 3 个模型')
    const r = migrateModsLayout(root)
    assert.deepEqual(r.failed, [])
    assert.equal(fs.existsSync(legacy), false, '空壳旧目录应清掉')
    assert.equal(fs.existsSync(path.join(root, 'Mods', 'GGUF', 'Qwen2.5-1.5B-Q4_K_M.gguf')), true)
    assert.equal(fs.existsSync(path.join(root, 'Mods', 'GGUF', 'nested-model', 'n.gguf')), true)
    assert.equal(fs.existsSync(path.join(root, 'Mods', 'GGUF', 'llamacpp')), false, '不得生成 GGUF/llamacpp 容器把多个模型折叠成一个')
    const after = new BackendService({ root, log: () => {} }).listModels()
    assert.equal(after.length, 3, '迁移后模型数量不得减少：' + JSON.stringify(after.map((m) => m.file)))
    assert.ok(!after.some((m) => m.name === 'llamacpp'), '不得出现名为 llamacpp 的折叠模型')
    assert.equal(rewriteModsPath(path.join(legacy, 'Qwen2.5-1.5B-Q4_K_M.gguf'), root), path.join(root, 'Mods', 'GGUF', 'Qwen2.5-1.5B-Q4_K_M.gguf'))
    assert.equal(rewriteModsPath(path.join(legacy, 'nested-model', 'n.gguf'), root), path.join(root, 'Mods', 'GGUF', 'nested-model', 'n.gguf'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R3 S-03：日志环形上限按真实字节轮转，中文日志不得轮转后仍超限', () => {
  const dir = tmp('dnp-r3s-log-')
  try {
    const file = path.join(dir, 'dsh-npu.log')
    const maxBytes = 8 * 1024
    const line = '中文日志行'.repeat(120) + '\n' // ≈3601 字节
    fs.writeFileSync(file, line.repeat(5)) // ≈18KB > 8KB
    const log = createLogger({ file, dataRoot: '', maxBytes })
    log('第一条（触发轮转）')
    const sizes = [fs.statSync(file).size]
    for (let i = 0; i < 6; i += 1) { log('再写一条 ' + i + ' ' + '内容'.repeat(80)); sizes.push(fs.statSync(file).size) }
    assert.ok(sizes[0] <= maxBytes, '第一次轮转后必须 <= 上限：' + sizes[0])
    assert.ok(sizes.every((n) => n <= maxBytes), '每次写入后都不得超过字节上限：' + JSON.stringify(sizes))
    assert.ok(sizes[sizes.length - 1] > sizes[0], '后续写入应正常增长而不是每次都重新轮转')
    const text2 = fs.readFileSync(file, 'utf8')
    assert.ok(!text2.includes('\uFFFD'), '按字节切点不得切碎 UTF-8 多字节字符')
    assert.ok(MAX_BYTES === 2 * 1024 * 1024)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

/* ------------------------------------------------------------ 下载暂停/续传/批量 */
test('R3 RT-01：多线程下载暂停后继续可完成，不因 .part 预分配大小发 Range 416', async () => {
  const total = 8 * 1024 * 1024; const body = Buffer.alloc(total); for (let i = 0; i < total; i += 1) body[i] = (i * 7) % 251
  const chunk = Math.ceil(total / 2); let holdFirst = true
  const srv = http.createServer((req, res) => {
    const h = String(req.headers.range || ''); const m = /^bytes=(\d+)-(\d*)$/.exec(h)
    if (m && Number(m[1]) >= total) { res.writeHead(416, { 'content-range': 'bytes */' + total }); res.end('range not satisfiable'); return }
    if (!m) { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(total) }); res.end(body); return }
    const a = Number(m[1]); const b = m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2]))
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${a}-${b}/${total}`, 'content-length': String(b - a + 1) })
    if (a === 0 && b === chunk - 1 && holdFirst) { res.flushHeaders(); return } // 第一次暂停时第 0 块故意悬挂
    res.end(body.subarray(a, b + 1))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const root = tmp('dnp-r3-rt-')
  const url = 'http://127.0.0.1:' + srv.address().port + '/model.gguf'
  const part = path.join(root, 'Mods', 'GGUF', 'model.gguf.part')
  const svc = new BackendService({ root, allowLoopbackForTest: true, log: () => {} })
  try {
    const p1 = svc.downloadModel({ url, file: 'model.gguf', threads: 2 }, () => {})
    let paused = false; const deadline = Date.now() + 4000
    while (Date.now() < deadline && !paused) {
      try { const j = JSON.parse(fs.readFileSync(part + '.meta', 'utf8')); if (Array.isArray(j.done) && j.done.includes(1)) { paused = true; svc.cancelDownload({ pause: true }) } } catch { /* wait */ }
      if (!paused) await sleep(10)
    }
    assert.equal(paused, true, '应等到 chunk1 完成且 chunk0 仍悬挂时暂停')
    await assert.rejects(() => p1, /下载已暂停/)
    assert.equal(svc.download.state, 'paused')
    assert.equal(fs.existsSync(part), true)
    holdFirst = false
    await svc.downloadModel({ url, file: 'model.gguf', threads: 2 }, () => {})
    const dest = path.join(root, 'Mods', 'GGUF', 'model.gguf')
    assert.equal(fs.existsSync(dest), true, '续传应完成并落成最终模型文件')
    assert.equal(fs.readFileSync(dest).equals(body), true, '续传后的字节必须与原文件一致')
    assert.equal(fs.existsSync(part), false); assert.equal(fs.existsSync(part + '.meta'), false)
    assert.equal(svc.download.state, 'done')
  } finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); fs.rmSync(root, { recursive: true, force: true }) }
})

test('R3 RT-02：批量下载在最后一片暂停不得假报整批完成', async () => {
  const buf = Buffer.alloc(64 * 1024); for (let i = 0; i < buf.length; i += 1) buf[i] = (i * 13) % 251
  const sha = crypto.createHash('sha256').update(buf).digest('hex')
  let calls = 0
  const fetchImpl = () => { calls += 1; const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(buf)); c.close() } }); return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-length': String(buf.length) } })) }
  const root = tmp('dnp-r3-batch-')
  const svc = new BackendService({ root, allowLoopbackForTest: true, fetch: fetchImpl, log: () => {} })
  const a = path.join(root, 'Mods', 'GGUF', 'Repo', 'a.gguf'); const b = path.join(root, 'Mods', 'GGUF', 'Repo', 'b.gguf')
  try {
    let pauseRet = null
    const p = svc.downloadModel({ repo: 'owner/Repo', files: ['a.gguf', 'b.gguf'], threads: 1, sha256: sha }, (got, total) => {
      if (!pauseRet && got === total) pauseRet = svc.cancelDownload({ pause: true })
    })
    await assert.rejects(() => p, /已暂停.*1\/2/, '第一片完成后暂停必须按暂停报错，不得 ok:true 假报整批完成')
    assert.deepEqual(pauseRet, { ok: true, pause: true })
    assert.equal(svc.download.state, 'paused')
    assert.equal(fs.existsSync(a), true, '已完成的第一片保留')
    assert.equal(fs.existsSync(b), false, '未开始的第二片不应被报完成')
    const r = await svc.downloadModel({ repo: 'owner/Repo', files: ['a.gguf', 'b.gguf'], threads: 1, sha256: sha }, () => {})
    assert.equal(r.ok, true); assert.equal(r.files.length, 2, '继续后必须下完两片')
    assert.equal(fs.existsSync(a), true); assert.equal(fs.existsSync(b), true)
    assert.equal(fs.readFileSync(b).equals(buf), true)
    assert.equal(svc.download.state, 'done')
    assert.ok(calls >= 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* ------------------------------------------------------------ 启动参数数值范围 */
test('R3 UI-07：启动参数数值越界/非数字/整数项小数在后端被拒绝，前端保存前拦截', async () => {
  assert.deepEqual(normalizePreset({ 'batch-size': '999999999' }).preset, {})
  assert.ok(normalizePreset({ 'batch-size': '999999999' }).rejected.includes('batch-size'))
  assert.ok(normalizePreset({ 'batch-size': '1.5' }).rejected.includes('batch-size'), '整数参数不接受小数')
  assert.ok(normalizePreset({ 'top-k': '-1' }).rejected.includes('top-k'), '低于下限应拒绝')
  assert.ok(normalizePreset({ temp: 'NaN' }).rejected.includes('temp'), '非数字应拒绝')
  assert.ok(normalizePreset({ temp: '0x10' }).rejected.includes('temp'), '非十进制字面量应拒绝')
  assert.equal(normalizePreset({ temp: '0.7', 'batch-size': '512', seed: '42' }).preset.temp, '0.7')
  assert.equal(normalizePreset({ temp: '0.7', 'batch-size': '512', seed: '42' }).preset['batch-size'], '512')

  const f = uiFixture()
  f.config = { ...f.config, slots: [{ id: 'chat-llamacpp-vulkan', backend: 'llamacpp', model: 'saved.gguf', enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 4096 }] }
  f.models = [
    { backend: 'llamacpp', file: 'saved.gguf', path: 'D:\\mods\\saved.gguf', name: 'GGUF 示例模型', installed: true },
    { backend: 'llamacpp', file: 'other.gguf', path: 'D:\\mods\\other.gguf', name: 'Other', installed: true },
  ]
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/slots')) return response(slotsBase([]))
    if (s.endsWith('/slot/args')) return response({ ok: true, preset: {}, ignored: [] })
    return response(f)
  })
  try {
    await flush(6); app.render(); byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    const argsBtn = byTestId(app, 'dnp-model-args-llamacpp-0'); assert.ok(argsBtn)
    argsBtn.props.onClick(); app.render()
    const batch = byTestId(app, 'dnp-param-batch-size'); assert.ok(batch)
    assert.equal(Number(batch.props.min), 1); assert.equal(Number(batch.props.max), 65536)
    batch.props.onChange({ target: { value: '999999999' } }); app.render()
    byTestId(app, 'dnp-args-save').props.onClick(); await flush(8); app.render()
    assert.equal(writes(app).filter((c) => String(c.url).endsWith('/slot/args')).length, 0, '越界值不得提交到后端')
    assert.ok(byTestId(app, 'dnp-error'), '前端应明确提示无效值')
    assert.match(text(byTestId(app, 'dnp-error')), /999999999|范围|无效/)
  } finally { app.dispose() }
})

/* ------------------------------------------------------------ Supervisor router 生命周期 */
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const ROOT = path.resolve(import.meta.dirname, '..')
const fixturePath = (name) => path.join(import.meta.dirname, 'fixtures', name)

test('R3 RT-03：router 启动中新增槽位，ensure 必须等旧启动后按新签名重启而非吞掉', async () => {
  const dir = tmp('dnp-r3-radd-'); const stateFile = path.join(dir, 'preset.json')
  const mk = (id, alias) => ({ id, backend: 'llamacpp-cuda', model: 'C:\\fake\\' + id + '.gguf', alias, role: 'chat', contextWindow: 4096, enabled: true, llm: true, think: true })
  const A = mk('a', 'chat'); const B = mk('b', 'translate'); const C = mk('c', 'c')
  const sup = new NpuSupervisor({
    slots: [A, B], log: () => {}, exeForSlot: () => process.execPath,
    presetForRouter: (key, slots) => {
      const sections = slots.map((s) => ({ slotId: s.id, section: s.alias || s.id }))
      fs.writeFileSync(stateFile, JSON.stringify({ sections }))
      return { presetFile: stateFile, signature: 'sig:' + JSON.stringify(sections), sections }
    },
    routerArgsFor: (key, { port }) => [fixturePath('router-slow.cjs'), '--port', String(port), '--state', stateFile],
    readyTimeoutSec: 15,
  })
  try {
    await sup.start()
    const pA = sup.ensure('a')
    await sleep(250)
    const st0 = sup._routers.get('llamacpp-cuda'); assert.equal(st0.starting != null, true)
    sup.updateSlots([A, B, C])
    const pC = sup.ensure('c')
    const out = await Promise.allSettled([pA, pC])
    assert.deepEqual(out.map((x) => x.status), ['fulfilled', 'fulfilled'], JSON.stringify(out.map((x) => x.reason && x.reason.message)))
    const st = sup._routers.get('llamacpp-cuda')
    assert.ok(st.sections.some((s) => s.slotId === 'c'), '新 router INI 必须包含启动期间新增的 c：' + JSON.stringify(st.sections))
    const r = await fetch(sup.frontURL.replace(/\/v1$/, '') + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'c', messages: [{ role: 'user', content: 'hi' }] }) })
    assert.equal(r.status, 200, '新增槽位 c 必须能真正路由成功')
    assert.match(await r.text(), /pong/)
  } finally { try { await sup.dispose() } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }) }
})

test('R3 RT-04：router 正忙（流式长请求）时探测超时不得累计失败并误杀活跃 router', async () => {
  const sup = new NpuSupervisor({
    slots: [{ id: 'chat', backend: 'llamacpp-cuda', model: 'C:\\fake\\m.gguf', alias: 'chat', role: 'chat', contextWindow: 4096, enabled: true, llm: true }],
    log: () => {}, exeForSlot: () => process.execPath,
    presetForRouter: () => ({ presetFile: 'D:\\fake.ini', signature: 'sig', sections: [{ slotId: 'chat', section: 'chat' }] }),
    routerArgsFor: (key, { port }) => [fixturePath('router-busy.cjs'), '--port', String(port)],
    readyTimeoutSec: 10,
  })
  try {
    await sup.start(); await sup.ensure('chat')
    const st = sup._routers.get('llamacpp-cuda'); assert.ok(st && st.ready)
    const ctrl = new AbortController()
    const chat = await fetch(sup.frontURL.replace(/\/v1$/, '') + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], stream: true }), signal: ctrl.signal })
    assert.equal(chat.status, 200)
    const reader = chat.body.getReader(); const first = await reader.read(); assert.equal(first.done, false)
    for (let i = 0; i < 3; i += 1) { sup._probeAt = 0; await sup._probeRouters() }
    const after = sup._routers.get('llamacpp-cuda')
    assert.ok(after, '活跃 router 不得被探测清理移出 map')
    assert.equal(after.probeFailures, 0, '忙时探测超时不得累计失败次数')
    assert.equal(st.proc.exitCode, null, 'router 子进程必须仍存活')
    await reader.cancel(); ctrl.abort(); await sleep(80)
  } finally { try { await sup.dispose() } catch { /* ignore */ } }
})

test('R3 RT-05：并发 rebind 串行执行，最后一次设置与实际监听端口一致', async () => {
  const sup = new NpuSupervisor({ exePath: '', slots: [], frontPort: 0, log: () => {} })
  try {
    await sup.start()
    const p1 = await freePort(); const p2 = await freePort()
    const [a, b] = await Promise.all([sup.rebind({ bindHost: '127.0.0.1', frontPort: p1 }), sup.rebind({ bindHost: '127.0.0.1', frontPort: p2 })])
    assert.equal(new URL(a).port, String(p1)); assert.equal(new URL(b).port, String(p2))
    assert.equal(sup._actualPort(), p2, '最终实际监听必须是最后一次 rebind 的端口')
    assert.equal(sup.opts.frontPort, p2)
    assert.equal(sup.frontURL, 'http://127.0.0.1:' + p2 + '/v1')
  } finally { try { await sup.dispose() } catch { /* ignore */ } }
})

/* ------------------------------------------------------------ 迁移保留显式路径 / dxdiag / MCP */
test('R3 S-04：运行时迁移保留 runtimePaths/llamaExe 显式指定的旧构建', () => {
  const root = tmp('dnp-r3-rtmig-'); const rtRoot = path.join(root, 'runtimes')
  const mk = (name, ver) => { const d = path.join(rtRoot, name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'llama-server.exe'), 'MZ' + ver); fs.writeFileSync(path.join(d, '.version'), ver + '\n'); return d }
  try {
    // 场景 A：尚无固定目录，显式选中的低号 rocm 构建优先迁入固定目录，不能被最大号顶掉
    const chosen = mk('llamacpp-rocm-b1367', 'b1367'); mk('llamacpp-rocm-b12125', 'b12125')
    const keep = [path.join(chosen, 'llama-server.exe')]
    const r = migrateRuntimeLayout(rtRoot, { keep })
    const fixed = path.join(rtRoot, 'llama-rocm')
    assert.equal(fs.existsSync(path.join(fixed, 'llama-server.exe')), true)
    assert.equal(fs.readFileSync(path.join(fixed, '.version'), 'utf8').trim(), 'b1367', '固定目录必须是用户显式选择的 b1367，而不是自动取最大 b12125')
    assert.equal(fs.existsSync(path.join(rtRoot, 'llamacpp-rocm-b12125')), false)
    assert.deepEqual(r.removed.includes('llamacpp-rocm-b1367'), false)

    // 场景 B：固定目录已存在时，显式 runtimePaths 指向的旧构建也必须保留
    const root2 = tmp('dnp-r3-rtmig2-'); const rt2 = path.join(root2, 'runtimes')
    const mk2 = (name, ver) => { const d = path.join(rt2, name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'llama-server.exe'), 'MZ' + ver); fs.writeFileSync(path.join(d, '.version'), ver + '\n'); return d }
    try {
      const explicit = mk2('llamacpp-rocm-b1367', 'b1367'); mk2('llamacpp-rocm-b12125', 'b12125')
      const fixed2 = path.join(rt2, 'llama-rocm'); fs.mkdirSync(fixed2, { recursive: true }); fs.writeFileSync(path.join(fixed2, 'llama-server.exe'), 'fixed'); fs.writeFileSync(path.join(fixed2, '.version'), 'b12125\n')
      const keepExe = path.join(explicit, 'llama-server.exe')
      migrateRuntimeLayout(rt2, { keep: [keepExe] })
      assert.equal(fs.existsSync(keepExe), true, '显式 runtimePaths 指向的旧目录不得被清理')
      assert.equal(fs.existsSync(path.join(fixed2, '.version')), true)
    } finally { fs.rmSync(root2, { recursive: true, force: true }) }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R3 S-05：BackendService 调 detectHardware 必须携带 cacheDir，dxdiag 磁盘缓存可读', async () => {
  const root = tmp('dnp-r3-dx-')
  try {
    const seen = []
    const hw = { available: true, gpus: [{ name: 'AMD Radeon(TM) 8060S Graphics', vendor: 'amd', vramMB: 512 }], npus: [] }
    const svc = new BackendService({ root, inject: { detectHardware: async (opts) => { seen.push(opts); return hw } } })
    await svc.hardware({ force: true })
    assert.equal(seen.length, 1)
    assert.equal(seen[0] && seen[0].cacheDir, root, 'detectHardware 必须收到数据根 cacheDir')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R3 A-01：MCP npu_run 发送 /v1/models 广告的模型 id（alias），不再发送 role 导致 404', async () => {
  const tmpDir = tmp('dnp-r3-mcp-')
  let captured = null
  const ADVERTISED = 'Ling-3.0-tiny'
  const srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: ADVERTISED, object: 'model', capabilities: ['chat'], context_window: 4096, dsh_npu: { role: 'chat', tasks: ['chat'], backend: 'llamacpp-vulkan', input_modalities: ['text'], output_modalities: ['text'] } }] }))
      } else if (req.url === '/v1/chat/completions') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); captured = body
        if (body.model !== ADVERTISED) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'model is not enabled in the active runtime' } })); return }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: ADVERTISED, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
      } else { res.writeHead(404); res.end('{}') }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const cfgFile = path.join(tmpDir, 'dsh-npu.json'); fs.writeFileSync(cfgFile, JSON.stringify({ frontPort: 0 }))
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.mjs')], { cwd: ROOT, env: { ...process.env, DSH_NPU_CONFIG: cfgFile, DSH_NPU_BASE_URL: 'http://127.0.0.1:' + srv.address().port + '/v1' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''; const pending = new Map(); let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  child.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; try { const m = JSON.parse(line); const cb = pending.get(m.id); if (cb) { pending.delete(m.id); cb(m) } } catch { /* ignore */ } } })
  const call = (method, params) => new Promise((resolve, reject) => { const id = Math.floor(Math.random() * 1e9); pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method + ' ' + stderr.slice(-200))) } }, 10000) })
  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'r3', version: '1' } })
    const r = await call('tools/call', { name: 'npu_run', arguments: { prompt: '把 hello 翻译成中文' } })
    const t = r && r.result && r.result.content && r.result.content[0] && r.result.content[0].text
    assert.notEqual(r.result.isError, true, 'npu_run 应成功返回模型答案：' + String(t).slice(0, 200))
    assert.match(String(t), /ok/)
    assert.equal(captured && captured.model, ADVERTISED, 'MCP 必须发送广告的 alias/model id，不是 role chat：' + String(t).slice(0, 200))
  } finally { child.kill(); await new Promise((r) => srv.close(r)); fs.rmSync(tmpDir, { recursive: true, force: true }) }
})
