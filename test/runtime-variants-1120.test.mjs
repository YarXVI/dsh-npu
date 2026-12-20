/**
 * 1.9.120：Strata 后端变体 + 统一运行时安装弹窗。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { normalizeConfig, isStrataBackend, canMigrateSlots, STRATA_BACKEND_IDS, BACKEND_PREFS } from '../lib/config.mjs'
import { slotQuota, supportsMultiModel, singleModelReason } from '../lib/capability.mjs'
import { activeSlots, selectedBackend } from '../lib/inference.mjs'
import { strataLaunch } from '../lib/strata.mjs'
import { createStrataService } from '../lib/strata-service.mjs'
import { installStrataVariant } from '../lib/strata-install.mjs'
import { boot, fixture, response, byTestId, text, writes, flush } from './client-harness.mjs'

test('1.9.120 配置：接受 Strata 三个后端变体，并保留已安装列表', () => {
  const r = normalizeConfig({
    backendPref: 'strata-hip',
    strataInstalledBackends: ['strata-cuda', 'bad', 'strata-hip', 3, 'strata-hip'],
  })
  assert.equal(r.config.backendPref, 'strata-hip')
  assert.deepEqual(r.config.strataInstalledBackends, ['strata-cuda', 'strata-hip'])
  assert.equal(BACKEND_PREFS.includes('strata'), false, '旧自动模式不再作为可配置后端')
  assert.ok(isStrataBackend('strata'))
  assert.ok(isStrataBackend('strata-cuda'))
  assert.ok(!isStrataBackend('llamacpp-cuda'))
  assert.equal(canMigrateSlots('strata-cuda', 'strata-hip'), true)
  assert.equal(canMigrateSlots('strata', 'strata-hip'), true)
  assert.equal(canMigrateSlots('llamacpp-cuda', 'strata-hip'), false)
  assert.deepEqual([...STRATA_BACKEND_IDS], ['strata-cuda', 'strata-hip', 'strata-sycl'])
})

test('1.9.122 配置迁移：旧自动 strata 的 backendPref / 槽位 / pinned 自动落到具体变体', () => {
  const legacy = normalizeConfig({
    backendPref: 'strata',
    slots: [{ id: 's', backend: 'strata', model: 'D:\\\\m\\\\a.gguf', enabled: true }],
    pinned: { strata: 'D:\\\\m\\\\a.gguf' },
  })
  assert.equal(legacy.config.backendPref, 'strata-cuda')
  assert.equal(legacy.config.slots[0].backend, 'strata-cuda')
  assert.equal(legacy.config.pinned['strata-cuda'], 'D:\\\\m\\\\a.gguf')
  assert.equal('strata' in legacy.config.pinned, false)
  const hinted = normalizeConfig({ backendPref: 'strata', strataInstalledBackends: ['strata-hip'], slots: [] })
  assert.equal(hinted.config.backendPref, 'strata-hip', '已有已安装变体线索时优先用它')
})

test('1.9.120 能力：Strata 所有变体共享单模型槽位约束', () => {
  assert.equal(supportsMultiModel('strata-hip'), false)
  assert.match(singleModelReason('strata-cuda'), /Strata 一个引擎就是一个模型/)
  assert.equal(slotQuota('strata-hip', [{ id: 'a', backend: 'strata-cuda' }]).full, true)
  assert.equal(slotQuota('strata-hip', []).full, false)
})

test('1.9.120 槽位共享：Strata 变体之间切换保留同一套槽位，不跨到 llama.cpp', () => {
  const cfg = {
    backendPref: 'strata-hip',
    slots: [
      { id: 's', backend: 'strata-cuda', enabled: true, model: 'D:\\m\\a.strata' },
      { id: 'l', backend: 'llamacpp-cuda', enabled: true, model: 'D:\\m\\b.gguf' },
    ],
  }
  assert.equal(selectedBackend(cfg), 'strata-hip')
  assert.deepEqual(activeSlots(cfg).map((s) => s.id), ['s'])
})

test('1.9.120 strataLaunch：变体通过 --backend 传递（nvidia/amd/intel）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-launch-'))
  const model = path.join(dir, 'model.strata')
  fs.writeFileSync(model, 'x')
  let argv = []
  const spawn = (python, args) => {
    argv = args
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.pid = 1
    child.kill = () => {}
    setTimeout(() => child.emit('close', 0, null), 1)
    return child
  }
  const r = await strataLaunch({ root: dir, python: 'python.exe', script: 'strata.py' }, {
    modelPath: model, preset: 'dsh-test', port: 41999, backend: 'nvidia', spawn,
  })
  assert.equal(r.ok, false) // 假 spawn 不输出 JSON；这里只验证命令参数
  const i = argv.indexOf('--backend')
  assert.ok(i > 0, 'launch 参数应带 --backend：' + argv.join(' '))
  assert.equal(argv[i + 1], 'nvidia')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.120 strata-service：strata-hip 注入 serve 配置 backend=hip 与 STRATA_ENGINE_BACKEND', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-svc-'))
  const root = path.join(dir, 'terminal', '1.0.0')
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '# fake')
  const launch = path.join(dir, 'launch')
  fs.mkdirSync(launch, { recursive: true })
  const model = 'D:\\models\\Qwen4-Compact.strata'
  fs.writeFileSync(path.join(launch, 'dsh-chat-strata.json'), JSON.stringify({ args: ['--model', model, '--max-ctx', '8192'], gpu: 0 }))
  let spawnArgv = []
  let spawnOpts = null
  const svc = createStrataService({
    getConfig: () => ({ dataRoot: dir, strataExe: root, strataStartTimeoutSec: 120 }),
    log: () => {},
    spawn: (python, argv, opts) => {
      spawnArgv = argv
      spawnOpts = opts
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 77
      child.kill = () => {}
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ event: 'ready', pid: 77, bound_port: 42002, model_id: 'qwen4-x' }) + '\n')
      }, 1)
      return child
    },
  })
  const slot = { id: 'chat-strata', backend: 'strata-hip', model, contextWindow: 8192 }
  const r = await svc.start(slot)
  assert.equal(r.ok, true)
  assert.ok(spawnArgv.includes('serve'))
  assert.equal(spawnOpts.env.STRATA_ENGINE_BACKEND, 'hip')
  const copy = JSON.parse(fs.readFileSync(path.join(dir, '.cache', 'strata', 'dsh-chat-strata.serve.json'), 'utf8'))
  assert.equal(copy.backend, 'hip')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.120 installStrataVariant：调用 strata update --backend 并返回成功', async () => {
  const calls = []
  let logged = ''
  const execImpl = (file, args, opts, cb) => {
    calls.push({ file, args, opts })
    const child = new EventEmitter()
    setTimeout(() => cb(null, 'updated', ''), 1)
    return child
  }
  const r = await installStrataVariant('strata-hip', {
    launcher: { python: 'D:\\py\\python.exe', script: 'D:\\Strata\\strata.py', root: 'D:\\Strata' },
    execFile: execImpl,
    probe: async () => ({ available: true, version: '0.2.28' }),
    log: (m) => { logged += m },
    onLine: () => {},
  })
  assert.equal(r.ok, true)
  assert.equal(r.variant, 'strata-hip')
  assert.equal(r.backend, 'hip')
  assert.equal(calls[0].args[0], 'D:\\Strata\\strata.py')
  assert.deepEqual(calls[0].args.slice(1), ['update', '--yes', '--no-control', '--backend', 'hip'])
  assert.match(logged, /strata-hip/)
  const bad = await installStrataVariant('strata-vulkan', {})
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /未知的 Strata 版本/)
})

function switchModels(app) {
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
}
function radioOf(app, testid) {
  const node = byTestId(app, testid)
  assert.ok(node, '缺少版本选项：' + testid)
  const radio = (node.children || []).find((c) => c && c.type === 'input')
  assert.ok(radio, '版本选项里应有单选框：' + testid)
  return radio
}

test('1.9.120 面板：首次安装 Strata 弹窗选择版本，确认请求带 variant + confirm', async () => {
  const f = fixture()
  f.backends = { ...f.backends, strata: { available: false, reason: '未找到 Strata' } }
  let posted = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      posted = { url, body: JSON.parse(options.body) }
      return response({ ok: true, version: '0.2.28' })
    }
    return response(f)
  })
  switchModels(app)
  const btn = byTestId(app, 'dnp-runtime-install-strata')
  assert.ok(btn, '未安装时应有安装运行时按钮')
  btn.props.onClick(); app.render()
  assert.equal(writes(app).length, 0, '打开弹窗时不应发请求')
  assert.ok(byTestId(app, 'dnp-install-picker'))
  const radio = radioOf(app, 'dnp-install-option-strata-hip')
  radio.props.onChange(); app.render()
  byTestId(app, 'dnp-install-confirm').props.onClick(); await flush()
  assert.ok(posted, '应发出安装请求')
  assert.match(posted.url, /\/strata\/install$/)
  assert.equal(posted.body.confirm, true)
  assert.equal(posted.body.variant, 'strata-hip')
  assert.equal(posted.body.activate, true)
  app.dispose()
})

test('1.9.120 面板：Strata 已安装后「安装其他版本」走 strata/install-variant，不切换当前框架', async () => {
  const f = fixture()
  f.backends = {
    ...f.backends,
    strata: {
      available: true, version: '0.2.28', python: 'D:/x/python.exe',
      variants: [
        { id: 'strata-cuda', installed: true, active: true },
        { id: 'strata-hip', installed: false, active: false },
        { id: 'strata-sycl', installed: true, active: false },
      ],
    },
  }
  let posted = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      posted = { url, body: JSON.parse(options.body) }
      return response({ ok: true, variant: posted.body.variant })
    }
    return response(f)
  })
  switchModels(app)
  const row = text(byTestId(app, 'dnp-runtime-strata'))
  assert.match(row, /已安装版本：CUDA \/ SYCL/)
  assert.match(row, /当前使用：CUDA/)
  assert.ok(byTestId(app, 'dnp-runtime-install-other-strata'))
  byTestId(app, 'dnp-runtime-install-other-strata').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-install-picker'))
  const radio = radioOf(app, 'dnp-install-option-strata-hip')
  radio.props.onChange(); app.render()
  byTestId(app, 'dnp-install-confirm').props.onClick(); await flush()
  assert.ok(posted)
  assert.match(posted.url, /\/strata\/install-variant$/)
  assert.equal(posted.body.confirm, true)
  assert.equal(posted.body.variant, 'strata-hip')
  assert.equal('backendPref' in posted.body, false, '安装其他版本不改当前 backendPref')
  app.dispose()
})

test('1.9.120 面板：llama.cpp 已安装时选择其他版本，确认后 runtime/download 用所选 id', async () => {
  const f = fixture()
  let posted = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      posted = { url, body: JSON.parse(options.body) }
      return response({ ok: true, id: posted.body.id, version: 'b12100', source: 'latest' })
    }
    return response(f)
  })
  switchModels(app)
  const btn = byTestId(app, 'dnp-runtime-install-other-llamacpp')
  assert.ok(btn, 'llama.cpp 合并行在已安装后应有安装其他版本按钮')
  assert.match(text(btn), /安装其他版本/)
  btn.props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-install-picker'))
  const radio = radioOf(app, 'dnp-install-option-llamacpp-rocm')
  radio.props.onChange(); app.render()
  byTestId(app, 'dnp-install-confirm').props.onClick(); await flush()
  assert.ok(posted)
  assert.match(posted.url, /\/runtime\/download$/)
  assert.equal(posted.body.id, 'llamacpp-rocm')
  app.dispose()
})

test('1.9.122 面板：推理框架列表不再出现 Strata（自动）', async () => {
  const f = fixture()
  const app = await boot(() => response(f))
  assert.equal(byTestId(app, 'dnp-mode-strata'), undefined, '旧 Strata 自动模式不应再渲染')
  assert.doesNotMatch(text(app.tree), /Strata（自动）/, '界面不应再出现旧自动模式')
  app.dispose()
})
