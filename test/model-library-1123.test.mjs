import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listStrataModels } from '../lib/inference.mjs'
import { slotFamilyOfBackend } from '../lib/config.mjs'
import { fixture, response, flush, harness, boot, byTestId, text, writes } from './client-harness.mjs'

function strataFixture(selected = 'strata-cuda') {
  const f = fixture()
  f.config = { ...f.config, backendPref: selected, slots: [] }
  f.inference = {
    ...f.inference,
    selected,
    options: [...f.inference.options, { id: 'strata-cuda', installed: true, available: true, reason: '' }],
  }
  f.backends = {
    ...f.backends,
    hardware: {
      gpus: [
        { vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4090', virtual: false, vramMB: 24576 },
        { vendor: 'amd', name: 'AMD Radeon RX 9070 XT', virtual: false, vramMB: 16384 },
      ],
      npus: [],
      available: true,
    },
    strata: {
      available: true, version: '0.2.28', reason: '',
      variants: [
        { id: 'strata-cuda', installed: true, active: true },
        { id: 'strata-hip', installed: false, active: false },
        { id: 'strata-sycl', installed: false, active: false },
      ],
    },
  }
  f.models = [
    { backend: 'llamacpp', file: 'saved.gguf', name: 'GGUF 示例模型', installed: true },
    {
      backend: 'strata', id: 'qwen4-35b-a3b', name: 'qwen4-35b-a3b',
      path: 'D:\\dsh-npu-data\\Mods\\Strata\\models\\qwen4-35b-a3b',
      family: 'qwen4-35b-a3b', format: 'Strata', sizeMB: 22301, source: 'Mods/Strata', installed: true,
    },
  ]
  return f
}

function switchTab(app, id) { byTestId(app, 'dnp-tab-' + id).props.onClick(); app.render() }

test('1.9.123 listStrataModels 扫描 Mods/Strata 与旧目录，只列含模型文件的条目', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-model-lib-'))
  try {
    const modsRoot = path.join(root, 'Mods', 'Strata', 'models')
    fs.mkdirSync(path.join(modsRoot, 'qwen4-demo'), { recursive: true })
    fs.writeFileSync(path.join(modsRoot, 'qwen4-demo', 'Qwen4-Compact.strata'), 'x')
    fs.mkdirSync(path.join(modsRoot, 'not-a-model'), { recursive: true })
    fs.writeFileSync(path.join(modsRoot, 'not-a-model', 'tokenizer.json'), '{}')
    fs.writeFileSync(path.join(modsRoot, 'loose.gguf'), '12345')
    const legacyDir = path.join(root, 'runtimes', 'Strata', 'Strata-data', 'models', 'legacy-hip')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'M.strata'), '1')

    const rows = listStrataModels({ dataRoot: root })
    assert.equal(rows.length, 3)
    const dirRow = rows.find((r) => r.id === 'qwen4-demo')
    assert.ok(dirRow, '应列出 Mods/Strata/models 下的模型族目录')
    assert.equal(dirRow.backend, 'strata')
    assert.equal(dirRow.format, 'Strata')
    assert.equal(dirRow.path, path.join(modsRoot, 'qwen4-demo'))
    assert.equal(dirRow.source, 'Mods/Strata')
    assert.equal(dirRow.installed, true)
    const loose = rows.find((r) => r.id === 'loose')
    assert.ok(loose, '根下直接放的模型文件也应列出')
    assert.equal(loose.format, 'GGUF')
    const legacy = rows.find((r) => r.id === 'legacy-hip')
    assert.ok(legacy, '旧 Strata-data/models 目录仍应兼容')
    assert.equal(legacy.source, 'Strata 数据目录')
    assert.equal(rows.find((r) => r.id === 'not-a-model'), undefined, '只有 tokenizer 的目录不是模型')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.123 模型库随框架显示：Strata 框架只显示 Strata 模型分组与模型', async () => {
  const app = await boot((url, options) => {
    const u = String(url)
    if (options.method === 'POST' && /\/slot\/add$/.test(u)) {
      return response({ ok: true, slot: { id: 'chat-strata-cuda', callAs: 'chat', role: 'chat', backend: 'strata-cuda', preset: {}, extraArgs: [] } })
    }
    if (options.method === 'POST' && /\/slot\/args$/.test(u)) return response({ ok: true })
    if (/\/slots$/.test(u)) return response({ ok: true, slots: [], taskCatalog: [], currentBackend: 'strata-cuda', currentMultiModel: false, currentMaxSlots: 1, currentSlotsUsed: 0, capabilities: [] })
    return response(strataFixture())
  })
  switchTab(app, 'models')
  assert.ok(byTestId(app, 'dnp-model-group-strata'), 'Strata 框架应显示 Strata 模型分组')
  assert.equal(byTestId(app, 'dnp-model-group-llamacpp'), undefined, 'Strata 框架不应显示 llama.cpp 模型分组')
  const cardText = text(byTestId(app, 'dnp-models-card'))
  assert.match(cardText, /qwen4-35b-a3b/, 'Strata 模型应在模型库里')
  assert.doesNotMatch(cardText, /GGUF 示例模型/, 'llama.cpp 模型不应混在 Strata 模型库里')
  assert.match(text(byTestId(app, 'dnp-model-count')), /Strata 1/)
  assert.equal(byTestId(app, 'dnp-download-card'), undefined, 'Strata 模型库不应显示 llama.cpp 的 GGUF 下载卡片')

  // 1.9.125：Strata 行与 llama.cpp 一样提供「启动参数」+「删除」入口
  assert.equal(byTestId(app, 'dnp-model-add-strata-0'), undefined, '不再有 Strata 专用的「加入调用表」特例按钮')
  const argsBtn = byTestId(app, 'dnp-model-args-strata-0')
  assert.ok(argsBtn, 'Strata 模型行应和 llama.cpp 一样提供「启动参数」按钮')
  assert.match(text(argsBtn), /启动参数/)
  assert.ok(byTestId(app, 'dnp-delete-model-strata-0'), 'Strata 模型行应提供删除入口')
  argsBtn.props.onClick(); app.render()
  const confirmAdd = byTestId(app, 'dnp-args-add-confirm-strata-0')
  assert.ok(confirmAdd, '未加入调用表时点启动参数应先确认加入')
  confirmAdd.props.onClick(); await flush(6); app.render()
  const post = writes(app).find((c) => /\/slot\/add$/.test(String(c.url)))
  assert.ok(post, '应 POST slot/add')
  const body = JSON.parse(post.options.body)
  assert.equal(body.backend, 'strata-cuda', '加入调用表使用当前 Strata 具体变体')
  assert.equal(body.role, 'chat')
  assert.match(body.model, /Mods[\\/]Strata[\\/]models[\\/]qwen4-35b-a3b/)
  // 加入成功后打开启动参数弹窗（Strata 参数表）
  assert.ok(byTestId(app, 'dnp-args-dialog'), '加入后应打开启动参数弹窗')
  assert.ok(byTestId(app, 'dnp-param-ctx-size'), '上下文长度可设置')
  assert.ok(byTestId(app, 'dnp-param-parallel'), '并行请求数可设置')
  assert.ok(byTestId(app, 'dnp-param-thinking'), '思考模式可设置')
  assert.equal(byTestId(app, 'dnp-param-n-gpu-layers'), undefined, 'Strata 弹窗不显示 llama.cpp 专属参数')
  byTestId(app, 'dnp-param-thinking').props.onChange({ target: { value: 'off' } })
  app.render()
  byTestId(app, 'dnp-args-save').props.onClick(); await flush(6)
  const save = writes(app).find((c) => /\/slot\/args$/.test(String(c.url)))
  assert.ok(save, '保存应 POST slot/args')
  const saveBody = JSON.parse(save.options.body)
  assert.equal(saveBody.id, 'chat-strata-cuda')
  assert.equal(saveBody.preset.thinking, 'off')
  app.dispose()
})

test('1.9.123 模型库随框架显示：llama.cpp 框架只显示 GGUF 分组与下载卡片', async () => {
  const f = strataFixture('llamacpp-vulkan')
  const app = await boot(() => response(f))
  switchTab(app, 'models')
  assert.ok(byTestId(app, 'dnp-model-group-llamacpp'))
  assert.equal(byTestId(app, 'dnp-model-group-strata'), undefined, 'llama.cpp 框架不应显示 Strata 分组')
  const cardText = text(byTestId(app, 'dnp-models-card'))
  assert.match(cardText, /GGUF 示例模型/)
  assert.doesNotMatch(cardText, /qwen4-35b-a3b/)
  assert.ok(byTestId(app, 'dnp-download-card'), 'llama.cpp 框架保留 GGUF 下载卡片')
  app.dispose()
})

test('1.9.123 切换推理框架后模型库跟着切换（llama.cpp → Strata）', async () => {
  let data = strataFixture('llamacpp-vulkan')
  const app = harness((url, options) => {
    const u = String(url)
    if (options.method === 'POST' && /\/backend$/.test(u)) {
      const body = JSON.parse(options.body)
      data = {
        ...data,
        rev: 'rev-2',
        config: { ...data.config, backendPref: body.id },
        inference: { ...data.inference, selected: body.id },
      }
      return response({ ok: true, config: data.config, rev: data.rev, runtime: { slots: [], switching: false }, inference: data.inference })
    }
    if (/\/slots$/.test(u)) {
      return response({ ok: true, slots: [], taskCatalog: [], currentBackend: data.config.backendPref, currentMultiModel: false, currentMaxSlots: 1, currentSlotsUsed: 0, capabilities: [] })
    }
    return response(data)
  })
  await flush(6)
  app.render()
  switchTab(app, 'models')
  assert.ok(byTestId(app, 'dnp-model-group-llamacpp'), '切换前显示 GGUF 模型库')
  assert.equal(byTestId(app, 'dnp-model-group-strata'), undefined)
  switchTab(app, 'start')
  const radio = app.nodes((n) => n.type === 'input' && n.props && n.props.type === 'radio' && n.props.value === 'strata-cuda')[0]
  assert.ok(radio, '应能选择 Strata CUDA 框架')
  radio.props.onChange(); app.render()
  byTestId(app, 'dnp-switch-confirm-btn').props.onClick(); await flush(6); app.render()
  switchTab(app, 'models')
  assert.ok(byTestId(app, 'dnp-model-group-strata'), '切换后模型库应显示 Strata 分组')
  assert.equal(byTestId(app, 'dnp-model-group-llamacpp'), undefined, '切换后不再显示 llama.cpp 模型库')
  assert.equal(byTestId(app, 'dnp-download-card'), undefined, '切换后不应再显示 GGUF 下载卡片')
  assert.match(text(byTestId(app, 'dnp-models-card')), /qwen4-35b-a3b/)
  app.dispose()
})

test('1.9.124 槽位家族隔离：Strata 与 llama.cpp 同模型族但别名/槽位空间独立', () => {
  assert.equal(slotFamilyOfBackend('strata-cuda'), 'strata')
  assert.equal(slotFamilyOfBackend('strata-hip'), 'strata')
  assert.equal(slotFamilyOfBackend('llamacpp-cuda'), 'gguf')
  assert.equal(slotFamilyOfBackend('llamacpp'), 'gguf')
  assert.equal(slotFamilyOfBackend('flm'), 'flm')
  assert.equal(slotFamilyOfBackend('amd-hybrid'), 'onnx')
  assert.notEqual(slotFamilyOfBackend('strata-cuda'), slotFamilyOfBackend('llamacpp-cuda'))

  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const add = src.slice(src.indexOf('addSlot: async'), src.indexOf('renameSlot: async'))
  assert.match(add, /sameFam = \(b\) => slotFamilyOfBackend\(b\) === slotFamilyOfBackend\(backend\)/,
    'addSlot 的重名检查按框架族隔离（Strata 不应被 llama.cpp 已有 chat 别名挡住）')
  assert.match(add, /const storedBackend = isStrataBackend\(backend\) \? backend :/,
    'addSlot 存 Strata 槽位时必须保留具体变体，不能被 gguf 族改写成 llamacpp')

  const c = src.slice(src.indexOf('removeSlot: async'), src.indexOf('removeSlot: async') + 6000)
  assert.match(c, /slotFamilyOfBackend\(k\) === fam/, '删主槽位清理 pinned 也必须按框架族，不误删 llama.cpp')
})

test('1.9.125 模型库：Strata 模型删除走 model/delete（带路径，后端移到回收站）', async () => {
  let posted = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      posted = { url, body: JSON.parse(options.body) }
      return response({ ok: true, movedTo: 'D:/dsh-npu-data/trash/x' })
    }
    return response(strataFixture())
  })
  switchTab(app, 'models')
  byTestId(app, 'dnp-delete-model-strata-0').props.onClick(); app.render()
  byTestId(app, 'dnp-delete-confirm-strata-0').props.onClick(); await flush(6)
  assert.ok(posted)
  assert.match(posted.url, /\/model\/delete$/)
  assert.equal(posted.body.confirm, true)
  assert.equal(posted.body.backend, 'strata')
  assert.equal(posted.body.name, 'qwen4-35b-a3b')
  assert.match(posted.body.path, /Mods[\\/]Strata[\\/]models[\\/]qwen4-35b-a3b/)
  app.dispose()
})

test('1.9.125 Strata 启动参数：thinking 仅 Strata 允许；launch 参数映射并过滤托管项', async () => {
  const { normalizePreset } = await import('../lib/slot-params.mjs')
  assert.deepEqual(normalizePreset({ thinking: 'off' }, ['thinking']).preset, { thinking: 'off' })
  assert.deepEqual(normalizePreset({ thinking: 'off' }).preset, {}, 'llama.cpp 参数表不应接受 thinking')
  const { strataSlotLaunchArgs, filterStrataExtraArgs } = await import('../lib/strata-service.mjs')
  assert.deepEqual(
    strataSlotLaunchArgs({ preset: { parallel: '4', thinking: 'off' }, extraArgs: ['--kv', 'q4_0', '--port', '9999', '--model-path', 'x', '--yes'] }),
    ['--parallel', '4', '--thinking', 'off', '--kv', 'q4_0'],
  )
  assert.deepEqual(filterStrataExtraArgs(['--thinking', 'on', '--context=4096', '--backend', 'cuda', '--mtp', 'off']), ['--thinking', 'on', '--mtp', 'off'])
})
