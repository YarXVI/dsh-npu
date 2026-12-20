/**
 * lib/oga-install.mjs —— OGA 一键部署引擎的单元测试。
 *
 * 约定：
 *   - 全程注入 fake run / fake fs / fake probe / fake download，**不联网、不跑真实 Python**；
 *   - 每个测试自带一个 os.tmpdir() 下的临时目录，结束只删自己创建的那一个；
 *   - 断言重点：契约字段与签名、路径安全、步骤语义（manual/warn/failed/skipped）、
 *     取消不回填配置、所有写盘都落在 <dataRoot>/oga 下。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createOgaInstaller,
  ogaRoot,
  venvPython,
  OGA_WHEEL_PACKAGE,
  OGA_WHEEL_VERSION,
  OGA_PYTHON,
} from '../lib/oga-install.mjs'

/* --------------------------------------------------------------- 通用工具 */

const WHEEL_NAME = `${OGA_WHEEL_PACKAGE.replace(/-/g, '_')}-${OGA_WHEEL_VERSION}-cp312-cp312-win_amd64.whl`
const INSTALLER_NAME = 'python-3.12.10-amd64.exe'
const PY_PROBE_SNIPPET = "struct.calcsize('P')"
const VENV_PROBE_SNIPPET = 'sys.version_info[:2]'
const WHEEL_PROBE_SNIPPET = 'importlib.metadata'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function until(predicate, { timeoutMs = 2000, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`等待${label}超时`)
    await delay(5)
  }
}

async function waitIdle(installer, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snap = installer.state()
    if (snap.status !== 'running') return snap
    if (Date.now() > deadline) {
      throw new Error(`等待部署结束超时：${JSON.stringify(snap.steps.map((step) => [step.id, step.state]))}`)
    }
    await delay(2)
  }
}

async function deploy(installer, body) {
  await installer.start(body)
  return waitIdle(installer)
}

function stepState(snapshot, id) {
  const step = (snapshot.steps || []).find((item) => item.id === id)
  return step ? step.state : ''
}

function stepDetail(snapshot, id) {
  const step = (snapshot.steps || []).find((item) => item.id === id)
  return step ? step.detail : ''
}

function sameFile(left, right) {
  if (!right) return false
  return path.resolve(String(left)).toLowerCase() === path.resolve(String(right)).toLowerCase()
}

/* ------------------------------------------------------------- fake fs */

function makeFakeFs() {
  const entries = new Map()
  const writes = []
  const key = (target) => path.resolve(String(target)).toLowerCase()
  function ensureParent(target) {
    const parent = path.dirname(target)
    if (!parent || parent === target) return
    if (!entries.has(key(parent))) {
      entries.set(key(parent), { kind: 'dir' })
      ensureParent(parent)
    }
  }
  return {
    writes,
    addFile(target, content = 'x') {
      const resolved = path.resolve(String(target))
      ensureParent(resolved)
      entries.set(key(resolved), { kind: 'file', content: String(content) })
    },
    addDir(target) {
      const resolved = path.resolve(String(target))
      ensureParent(resolved)
      entries.set(key(resolved), { kind: 'dir' })
    },
    exists(target) { return entries.has(key(target)) },
    readdir(target) {
      const prefix = key(target)
      if (!entries.has(prefix)) throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' })
      const names = []
      const head = prefix + path.sep
      for (const entryKey of entries.keys()) {
        if (!entryKey.startsWith(head)) continue
        const name = entryKey.slice(head.length).split(path.sep)[0]
        if (name && !names.includes(name)) names.push(name)
      }
      return names
    },
    stat(target) {
      const entry = entries.get(key(target))
      if (!entry) throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' })
      return {
        size: entry.kind === 'file' ? entry.content.length : 0,
        isDirectory: () => entry.kind === 'dir',
        isFile: () => entry.kind === 'file',
      }
    },
    mkdirp(target) {
      const resolved = path.resolve(String(target))
      writes.push(resolved)
      ensureParent(resolved)
      entries.set(key(resolved), { kind: 'dir' })
    },
    readFile(target) {
      const entry = entries.get(key(target))
      if (!entry || entry.kind !== 'file') throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' })
      return entry.content
    },
  }
}

/* -------------------------------------------------------------- fake run */

function buildRun(routes) {
  const calls = []
  async function run(exe, args, opts = {}) {
    const record = { exe: String(exe), args: Array.isArray(args) ? args.map((item) => String(item)) : [], opts: opts || {} }
    calls.push(record)
    for (const route of routes) {
      const output = await route(exe, args, opts, record)
      if (output !== undefined) return output
    }
    return { code: 1, stdout: '', stderr: `未预期的命令：${path.basename(String(exe))} ${record.args.join(' ')}` }
  }
  run.calls = calls
  return run
}

/* ---------------------------------------------------------------- harness */

function makeHarness(t, options = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-oga-test-'))
  t.after(() => { try { fs.rmSync(baseDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const dataRoot = path.join(baseDir, 'data')
  const fake = makeFakeFs()
  const logs = []
  const probeCalls = []
  const saved = []
  const downloads = []
  const created = []

  const ogaDir = ogaRoot(dataRoot)
  const venvDir = path.join(ogaDir, 'venv')
  const venvPy = venvPython(venvDir)
  const pythonExe = path.join(baseDir, 'python312', 'python.exe')
  const installedPython = path.join(ogaDir, 'python312', 'python.exe')
  const wheelDir = path.join(ogaDir, 'whl')
  const wheelPath = path.join(wheelDir, WHEEL_NAME)

  fake.addFile(pythonExe, 'python')
  if (options.withWheel !== false) fake.addFile(wheelPath, 'wheel')
  if (options.withExistingVenv === true) fake.addFile(venvPy, 'python')

  const sdkRoot = path.join(baseDir, 'RyzenAI', '1.8.0')
  fake.addDir(sdkRoot)
  const sdkMode = options.sdkMode || 'dll'
  if (sdkMode === 'dll') fake.addFile(path.join(sdkRoot, 'deployment', 'onnx_custom_ops.dll'), 'dll')
  else if (sdkMode === 'llm') fake.addDir(path.join(sdkRoot, 'LLM', 'lib'))
  else if (sdkMode === 'flat') fake.addFile(path.join(sdkRoot, 'onnx_custom_ops.dll'), 'dll')

  const modelDirs = options.modelDirs || ['hybrid-model']
  for (const name of modelDirs) fake.addFile(path.join(dataRoot, 'Mods', 'OGA', name, 'genai_config.json'), '{}')
  const modelDir = modelDirs.length ? path.join(dataRoot, 'Mods', 'OGA', modelDirs[0]) : ''

  const cfg = { value: { dataRoot, oga: { pythonExe: '', sdkRoot: '', modelDir: '', ...(options.cfgOga || {}) } } }

  const probe = async (probeConfig) => {
    probeCalls.push(probeConfig)
    if (typeof options.probe === 'function') return options.probe(probeConfig)
    const dir = probeConfig && probeConfig.oga ? probeConfig.oga.modelDir : ''
    const usable = !!(dir && fake.exists(path.join(dir, 'genai_config.json')))
    if (!usable) return { available: false, installed: false, ready: false, reason: '未配置模型或模型不可用' }
    return {
      available: true,
      installed: true,
      ready: true,
      reason: '注入探测：模型静态检查通过',
      contextWindow: 4096,
      version: OGA_WHEEL_VERSION,
    }
  }

  const baseRoutes = [
    (exe, args) => {
      const exeText = String(exe)
      const base = path.basename(exeText).toLowerCase()
      const snippet = String(args[args.length - 1] || '')
      if (snippet.includes(PY_PROBE_SNIPPET)) {
        if (sameFile(exeText, pythonExe) || sameFile(exeText, venvPy) || sameFile(exeText, installedPython)) {
          return { code: 0, stdout: '3 12 64\n', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: '不是 Python 3.12' }
      }
      if (snippet.includes(VENV_PROBE_SNIPPET)) return { code: 0, stdout: '(3, 12)\n', stderr: '' }
      if (args[0] === '-m' && args[1] === 'venv') {
        fake.addFile(venvPy, 'python')
        return { code: 0, stdout: '', stderr: '' }
      }
      if (args.includes('pip') && args.includes('install')) return { code: 0, stdout: 'Successfully installed\n', stderr: '' }
      if (snippet.includes(WHEEL_PROBE_SNIPPET)) return { code: 0, stdout: `${OGA_WHEEL_VERSION}\n`, stderr: '' }
      if (base === 'powershell.exe' || base === 'powershell') {
        return {
          code: 0,
          stdout: JSON.stringify({ status: 'Valid', subject: 'CN=Python Software Foundation, O=Python Software Foundation, C=US' }),
          stderr: '',
        }
      }
      if (base === INSTALLER_NAME) {
        fake.addFile(installedPython, 'python')
        return { code: 0, stdout: '', stderr: '' }
      }
      return undefined
    },
  ]

  const makeRun = (extraRoutes = []) => buildRun([...extraRoutes, ...baseRoutes])
  const run = makeRun(options.routes || [])

  function installer(overrides = {}) {
    const instance = createOgaInstaller({
      getConfig: () => cfg.value,
      probe,
      saveConfig: async (patch) => { saved.push(patch); return { ok: true } },
      log: (line) => { logs.push(String(line)) },
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', PATH: '', ...(options.env || {}) },
      run,
      fsx: fake,
      download: async (url, dest) => {
        downloads.push({ url: String(url), dest: String(dest) })
        fake.addFile(dest, 'MZ')
      },
      sleep: async () => {},
      now: () => Date.now(),
      ...overrides,
    })
    created.push(instance)
    return instance
  }

  t.after(() => {
    for (const instance of created) {
      try { instance.dispose() } catch { /* ignore */ }
    }
  })

  return {
    baseDir, dataRoot, ogaDir, venvDir, venvPy, pythonExe, installedPython,
    sdkRoot, wheelDir, wheelPath, modelDir, cfg, fake, logs, probeCalls, saved, downloads,
    run, makeRun, installer,
  }
}

function baseBody(harness, extra = {}) {
  return { confirm: true, pythonExe: harness.pythonExe, sdkRoot: harness.sdkRoot, ...extra }
}

/* ------------------------------------------------------------------ 测试 */

test('导出常量与 ogaRoot / venvPython 路径', () => {
  assert.equal(OGA_WHEEL_PACKAGE, 'onnxruntime-genai-directml-ryzenai')
  assert.equal(OGA_WHEEL_VERSION, '0.14.0')
  assert.equal(OGA_PYTHON, '3.12')
  assert.equal(ogaRoot('D:\\npu-data'), path.resolve('D:\\npu-data', 'oga'))
  assert.equal(ogaRoot('D:\\npu-data\\'), path.resolve('D:\\npu-data', 'oga'))
  assert.equal(
    venvPython(path.join('D:\\npu-data', 'oga', 'venv')),
    path.join('D:\\npu-data', 'oga', 'venv', 'Scripts', 'python.exe'),
  )
})

test('start 必须 body.confirm === true，否则 428 且不启动任何东西', async (t) => {
  const h = makeHarness(t)
  const inst = h.installer()
  for (const body of [undefined, null, {}, { confirm: false }, { confirm: 'true' }, { confirm: 1, pythonExe: h.pythonExe }]) {
    await assert.rejects(inst.start(body), (error) => error.status === 428 && /需要显式确认/.test(error.message))
  }
  assert.equal(inst.state().status, 'idle')
  assert.equal(inst.state().revision, 0)
  assert.deepEqual(h.fake.writes, [])
  assert.equal(h.saved.length, 0)
})

test('body 路径校验：UNC / 非盘符绝对路径 / 控制字符 / 非 Python / 非 .whl / 不安全 indexUrl 全部 400', async (t) => {
  const h = makeHarness(t)
  const inst = h.installer()
  const rejected = [
    { pythonExe: '\\\\server\\share\\python.exe' },
    { pythonExe: '//server/share/python.exe' },
    { pythonExe: 'python.exe' },
    { pythonExe: '/tmp/python.exe' },
    { pythonExe: 'C:\\Windows\\python.exe' },
    { pythonExe: 'C:\\tmp\\cmd.exe' },
    { pythonExe: 'C:\\tmp\\bad\u0000python.exe' },
    { sdkRoot: '\\\\server\\share\\sdk' },
    { wheelPath: 'C:\\tmp\\wheel.zip' },
    { indexUrl: 'http://127.0.0.1:8080/simple' },
    { indexUrl: 'http://example.com/simple' },
    { indexUrl: 'not-a-url' },
  ]
  for (const patch of rejected) {
    await assert.rejects(inst.start({ confirm: true, ...patch }), (error) => error.status === 400, JSON.stringify(patch))
  }
  assert.equal(inst.state().status, 'idle')

  // 没数据根也拒绝（真实面板上不会出现，但契约要求所有路径参数都安全）
  const bare = createOgaInstaller({ platform: 'win32', env: {}, run: h.run, fsx: h.fake, getConfig: () => ({}) })
  await assert.rejects(bare.start({ confirm: true }), (error) => error.status === 400 && /dataRoot/.test(error.message))
})

test('运行中再 start 返回 409', async (t) => {
  const h = makeHarness(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const run = h.makeRun([
    (exe, args) => {
      if (String(args[args.length - 1] || '').includes(PY_PROBE_SNIPPET) && sameFile(exe, h.pythonExe)) {
        return gate.then(() => ({ code: 0, stdout: '3 12 64\n', stderr: '' }))
      }
      return undefined
    },
  ])
  const inst = h.installer({ run })
  const first = await inst.start(baseBody(h))
  assert.equal(first.status, 'running')
  assert.equal(first.current, 'python')
  await assert.rejects(inst.start(baseBody(h)), (error) => error.status === 409)
  const snap = inst.cancel()
  assert.equal(snap.status, 'cancelled')
  release()
  await delay(20)
  assert.equal(inst.state().status, 'cancelled')
  assert.equal(h.saved.length, 0)
})

test('Python 探测：3.14 拒绝、32 位拒绝、3.12/64 位接受', async (t) => {
  // 3.14：本步 manual（不是 failed），整体 done + nextActions 提醒人工装 Python
  const h314 = makeHarness(t, {
    routes: [
      (exe, args) => (String(args[args.length - 1] || '').includes(PY_PROBE_SNIPPET)
        ? { code: 0, stdout: '3 14 64\n', stderr: '' }
        : undefined),
    ],
  })
  const snap314 = await deploy(h314.installer(), baseBody(h314))
  assert.equal(snap314.status, 'done')
  assert.equal(snap314.detected.python.found, false)
  assert.equal(stepState(snap314, 'python'), 'manual')
  assert.equal(stepState(snap314, 'venv'), 'skipped')
  assert.ok(h314.logs.some((line) => /3\.14/.test(line)), '日志要说明发现的是 3.14')
  assert.ok(snap314.nextActions.some((action) => action.id === 'python' && /python\.org/.test(action.url || '')))
  assert.ok(snap314.nextActions.some((action) => /winget install Python\.Python\.3\.12/.test(action.detail)))

  // 32 位 Python 3.12 也拒绝
  const h32 = makeHarness(t, {
    routes: [
      (exe, args) => (String(args[args.length - 1] || '').includes(PY_PROBE_SNIPPET)
        ? { code: 0, stdout: '3 12 32\n', stderr: '' }
        : undefined),
    ],
  })
  const snap32 = await deploy(h32.installer(), baseBody(h32))
  assert.equal(snap32.detected.python.found, false)
  assert.equal(stepState(snap32, 'python'), 'manual')
  assert.ok(h32.logs.some((line) => /32 位/.test(line)))

  // 3.12 + 64 位：接受
  const h = makeHarness(t)
  const snap = await deploy(h.installer(), baseBody(h))
  assert.equal(snap.status, 'done')
  assert.equal(stepState(snap, 'python'), 'ok')
  assert.deepEqual(snap.detected.python.found, true)
  assert.equal(snap.detected.python.version, '3.12')
  assert.equal(snap.detected.python.arch, '64')
  assert.equal(snap.detected.python.exe, h.venvPy, 'venv 就绪后检测结果指向 venv 解释器')
})

test('venv：命令参数与 180s 超时符合契约；失败后后续步骤 skipped 且不回填配置', async (t) => {
  const h = makeHarness(t, {
    routes: [
      (exe, args) => (args[0] === '-m' && args[1] === 'venv'
        ? { code: 1, stdout: '', stderr: '模拟 venv 失败' }
        : undefined),
    ],
  })
  const inst = h.installer()
  const started = await inst.start(baseBody(h))
  assert.equal(started.status, 'running')
  const snap = await waitIdle(inst)
  assert.equal(snap.status, 'failed')
  assert.equal(stepState(snap, 'python'), 'ok')
  assert.equal(stepState(snap, 'venv'), 'failed')
  assert.match(stepDetail(snap, 'venv'), /模拟 venv 失败/)
  for (const id of ['wheel', 'sdk', 'model', 'verify', 'config']) {
    assert.equal(stepState(snap, id), 'skipped', `${id} 应为 skipped`)
  }
  assert.ok(snap.error.length > 0)
  assert.equal(h.saved.length, 0)

  const venvCall = h.run.calls.find((call) => call.args[0] === '-m' && call.args[1] === 'venv')
  assert.ok(venvCall, '必须调用 python -m venv')
  assert.equal(venvCall.exe, h.pythonExe)
  assert.deepEqual(venvCall.args, ['-m', 'venv', h.venvDir])
  assert.equal(venvCall.opts.timeoutMs, 180000)
  assert.equal(venvCall.opts.windowsHide, true)
})

test('完整部署：fake whl 目录 → pip 安装 → SDK/模型定位 → 回填配置', async (t) => {
  const h = makeHarness(t)
  const inst = h.installer()
  const started = await inst.start(baseBody(h))
  assert.equal(started.status, 'running')
  assert.ok(started.revision > 0)

  const snap = await waitIdle(inst)
  assert.equal(snap.status, 'done')
  assert.equal(snap.error, '')
  assert.deepEqual(snap.steps.map((step) => step.state), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok'])
  assert.equal(snap.steps.every((step) => typeof step.startedAt === 'number' && typeof step.finishedAt === 'number'), true)

  // venv 参数
  const venvCall = h.run.calls.find((call) => call.args[0] === '-m' && call.args[1] === 'venv')
  assert.deepEqual(venvCall.args, ['-m', 'venv', h.venvDir])

  // wheel：从 fake readdir 找到本地 wheel，并用它的完整路径调 pip
  const pipCall = h.run.calls.find((call) => call.args.includes('pip') && call.args.includes('install'))
  assert.ok(pipCall, '必须调用 pip install')
  assert.equal(pipCall.exe, h.venvPy, 'pip 必须跑在 venv 里')
  assert.deepEqual(pipCall.args, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', h.wheelPath])
  assert.equal(pipCall.opts.timeoutMs, 900000)
  assert.equal(pipCall.opts.windowsHide, true)
  assert.ok(h.run.calls.some((call) => String(call.args[call.args.length - 1]).includes(WHEEL_PROBE_SNIPPET)), '安装后要查 wheel 版本')

  // 检测 + 应用
  assert.equal(snap.detected.python.found, true)
  assert.equal(snap.detected.python.exe, h.venvPy)
  assert.equal(snap.detected.sdk.found, true)
  assert.equal(snap.detected.sdk.root, h.sdkRoot)
  assert.equal(snap.detected.sdk.version, '1.8.0')
  assert.equal(snap.detected.model.found, true)
  assert.equal(snap.detected.model.dir, h.modelDir)
  assert.deepEqual(snap.applied, { pythonExe: h.venvPy, sdkRoot: h.sdkRoot, modelDir: h.modelDir })
  assert.equal(snap.nextActions.length, 0)

  // 配置回填：只调一次，路径正确
  assert.equal(h.saved.length, 1)
  assert.deepEqual(h.saved[0], { oga: { pythonExe: h.venvPy, sdkRoot: h.sdkRoot, modelDir: h.modelDir } })

  // 所有写盘都在 <dataRoot>/oga 下
  assert.ok(h.fake.writes.length >= 1)
  for (const write of h.fake.writes) {
    assert.ok(write === h.ogaDir || write.startsWith(h.ogaDir + path.sep), `写盘越界：${write}`)
  }

  // 快照必须是纯 JSON
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap)
})

test('任务结束后可以再次 start，revision 跨任务继续递增', async (t) => {
  const h = makeHarness(t)
  const inst = h.installer()
  const first = await deploy(inst, baseBody(h))
  assert.equal(first.status, 'done')
  const secondStarted = await inst.start(baseBody(h))
  assert.equal(secondStarted.status, 'running')
  assert.ok(secondStarted.revision > first.revision, 'revision 必须单调递增')
  const second = await waitIdle(inst)
  assert.equal(second.status, 'done')
  assert.ok(second.revision > first.revision)
})

test('config：现值与目标一致时不重复写回，applied 反映现有配置', async (t) => {
  const h = makeHarness(t)
  h.cfg.value.oga = { pythonExe: h.venvPy, sdkRoot: h.sdkRoot, modelDir: h.modelDir }
  const snap = await deploy(h.installer(), { confirm: true, sdkRoot: h.sdkRoot })
  assert.equal(snap.status, 'done')
  assert.equal(stepState(snap, 'config'), 'ok')
  assert.match(stepDetail(snap, 'config'), /已是目标值/)
  assert.equal(h.saved.length, 0)
  assert.deepEqual(snap.applied, { pythonExe: h.venvPy, sdkRoot: h.sdkRoot, modelDir: h.modelDir })
})

test('SDK：只有 deployment\\onnx_custom_ops.dll 或 LLM\\lib 才算找到；缺失只 manual 不失败', async (t) => {
  const flat = makeHarness(t, { sdkMode: 'flat' })
  const flatSnap = await deploy(flat.installer(), baseBody(flat))
  assert.equal(flatSnap.status, 'done')
  assert.equal(flatSnap.detected.sdk.found, false)
  assert.equal(stepState(flatSnap, 'sdk'), 'manual')
  assert.ok(flatSnap.nextActions.some((action) => action.id === 'sdk' && action.url === 'https://ryzenai.docs.amd.com/'))
  // SDK 缺失不影响 wheel/model 的定位，也不阻断整体 done
  assert.equal(stepState(flatSnap, 'wheel'), 'ok')
  assert.equal(stepState(flatSnap, 'model'), 'ok')

  const llm = makeHarness(t, { sdkMode: 'llm' })
  const llmSnap = await deploy(llm.installer(), baseBody(llm))
  assert.equal(llmSnap.detected.sdk.found, true)
  assert.equal(llmSnap.detected.sdk.root, llm.sdkRoot)
  assert.equal(llmSnap.detected.sdk.version, '1.8.0')
  assert.equal(stepState(llmSnap, 'sdk'), 'ok')
})

test('模型：只收 probe 返回 available === true 的候选', async (t) => {
  const h = makeHarness(t, {
    modelDirs: ['model-a', 'model-b'],
    probe: async (probeConfig) => {
      const dir = String(probeConfig.oga.modelDir || '')
      if (dir.endsWith('model-b')) {
        return { available: true, installed: true, ready: true, reason: 'model-b 可用', contextWindow: 8192, version: OGA_WHEEL_VERSION }
      }
      return { available: false, installed: false, ready: false, reason: 'model-a 不是 hybrid' }
    },
  })
  const snap = await deploy(h.installer(), baseBody(h))
  assert.equal(stepState(snap, 'model'), 'ok')
  assert.equal(snap.detected.model.found, true)
  assert.equal(snap.detected.model.dir, path.join(h.dataRoot, 'Mods', 'OGA', 'model-b'))
  assert.equal(h.probeCalls.length, 3, 'model-a、model-b、verify 各探测一次')
  assert.equal(h.probeCalls[0].oga.modelDir, path.join(h.dataRoot, 'Mods', 'OGA', 'model-a'))
  assert.equal(h.probeCalls[1].oga.modelDir, path.join(h.dataRoot, 'Mods', 'OGA', 'model-b'))
  assert.equal(h.probeCalls[2].oga.modelDir, path.join(h.dataRoot, 'Mods', 'OGA', 'model-b'))
  assert.equal(h.probeCalls[0].oga.pythonExe, h.venvPy)
  assert.equal(h.probeCalls[0].oga.sdkRoot, h.sdkRoot)
  assert.equal(h.saved[0].oga.modelDir, path.join(h.dataRoot, 'Mods', 'OGA', 'model-b'))
})

test('wheel indexUrl：过出网闸门，pip 带 --index-url，日志只留 host+path', async (t) => {
  const h = makeHarness(t, { withWheel: false })
  const indexUrl = 'https://example.com/simple?token=secret'
  const snap = await deploy(h.installer(), baseBody(h, { indexUrl }))
  assert.equal(snap.status, 'done')
  assert.equal(stepState(snap, 'wheel'), 'ok')

  const pipCall = h.run.calls.find((call) => call.args.includes('pip') && call.args.includes('install'))
  assert.deepEqual(pipCall.args, [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
    '--index-url', 'https://example.com/simple?token=secret',
    `${OGA_WHEEL_PACKAGE}==${OGA_WHEEL_VERSION}`,
  ])
  const joined = h.logs.join('\n')
  assert.ok(joined.includes('example.com/simple'), '日志应记录索引源 host+path')
  assert.equal(joined.includes('token=secret'), false, '日志不能泄露 query')
})

test('pythonAutoInstall：下载官方安装包 → 校验签名 → 静默安装，写盘只在 <dataRoot>/oga 下', async (t) => {
  const h = makeHarness(t)
  const inst = h.installer()
  const snap = await deploy(inst, { confirm: true, pythonAutoInstall: true })

  assert.equal(snap.status, 'done')
  assert.equal(stepState(snap, 'python'), 'ok')
  assert.match(stepDetail(snap, 'python'), /自动安装/)
  assert.equal(snap.detected.python.found, true)
  assert.equal(snap.detected.python.exe, h.venvPy, 'venv 就绪后指向 venv 解释器')

  assert.equal(h.downloads.length, 1)
  assert.equal(h.downloads[0].url, 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe')
  assert.equal(h.downloads[0].dest, path.join(h.ogaDir, 'downloads', INSTALLER_NAME))

  const powershellCall = h.run.calls.find((call) => path.basename(call.exe).toLowerCase() === 'powershell.exe')
  assert.ok(powershellCall, '必须用 PowerShell 校验 Authenticode 签名')
  assert.match(powershellCall.args.join(' '), /Get-AuthenticodeSignature/)

  const installCall = h.run.calls.find((call) => path.basename(call.exe).toLowerCase() === INSTALLER_NAME)
  assert.deepEqual(installCall.args, [
    '/quiet', 'InstallAllUsers=0', 'PrependPath=0', 'Include_pip=1', 'Include_venv=1',
    `TargetDir=${path.join(h.ogaDir, 'python312')}`,
  ])

  assert.ok(h.fake.writes.length >= 2, '至少创建 downloads 和 venv 目录')
  for (const write of h.fake.writes) {
    assert.ok(write === h.ogaDir || write.startsWith(h.ogaDir + path.sep), `写盘越界：${write}`)
  }
})

test('cancel：任务中途取消 → status cancelled、不写配置、后续步骤 skipped', async (t) => {
  const h = makeHarness(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const run = h.makeRun([
    (exe, args) => {
      if (args[0] === '-m' && args[1] === 'venv') return gate.then(() => ({ code: 0, stdout: '', stderr: '' }))
      return undefined
    },
  ])
  const inst = h.installer({ run })
  const started = await inst.start(baseBody(h))
  assert.equal(started.status, 'running')
  await until(() => run.calls.some((call) => call.args[0] === '-m' && call.args[1] === 'venv'), { label: 'venv 调用' })

  const snap = inst.cancel()
  assert.equal(snap.status, 'cancelled')
  assert.equal(snap.current, '')
  assert.ok(snap.steps.every((step) => step.state === 'skipped' || step.state === 'ok' || step.state === 'pending'))
  assert.equal(stepState(snap, 'config'), 'skipped')

  release()
  await delay(30)
  const final = inst.state()
  assert.equal(final.status, 'cancelled')
  assert.equal(h.saved.length, 0, '取消后绝不能回填配置')
  assert.equal(final.steps.some((step) => step.state === 'running'), false)
})

test('snapshot 可 JSON 序列化，tail 最多 40 行且单行 ≤ 300 字符', async (t) => {
  const pathDirs = Array.from({ length: 30 }, (_, index) => `C:\\fake\\py-${index}`)
  const h = makeHarness(t, { env: { PATH: pathDirs.join(';') } })
  for (const dir of pathDirs) h.fake.addFile(path.join(dir, 'python.exe'), 'python')

  const inst = h.installer()
  const snap = await deploy(inst, { confirm: true })
  assert.equal(snap.status, 'done')
  assert.equal(stepState(snap, 'python'), 'manual')
  assert.equal(snap.tail.length, 40, '日志超过 40 行后只保留最近 40 行')
  for (const line of snap.tail) {
    assert.equal(typeof line, 'string')
    assert.ok(line.length <= 300, `单行过长：${line.length}`)
  }
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap)
  assert.equal(typeof snap.startedAt, 'number')
  assert.equal(typeof snap.finishedAt, 'number')
  assert.ok(snap.revision > 0)
})

test('detect 只探测不写盘、不回填配置，并列出人工步骤', async (t) => {
  const h = makeHarness(t, { withWheel: false, modelDirs: [], sdkMode: 'empty' })
  const inst = h.installer()
  const snap = await inst.detect()
  assert.equal(snap.status, 'idle')
  assert.equal(snap.detected.python.found, false)
  assert.equal(snap.detected.sdk.found, false)
  assert.equal(snap.detected.model.found, false)
  assert.ok(snap.detected.python.reason.length > 0)
  assert.deepEqual(h.fake.writes, [], 'detect 不能创建目录')
  assert.equal(h.saved.length, 0, 'detect 不能写配置')
  assert.deepEqual(snap.nextActions.map((action) => action.id).sort(), ['model', 'python', 'sdk', 'wheel'])
  assert.deepEqual(snap.applied, { pythonExe: '', sdkRoot: '', modelDir: '' })
})
