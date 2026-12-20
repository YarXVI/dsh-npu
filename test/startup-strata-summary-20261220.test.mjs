/**
 * 2026-12-20：启动参数诊断缺少 Strata 参数。
 * Strata 没有 startup-args.json 模板，参数由模型调用表的槽位 + 全局设置生成；
 * 后端摘要与设置页诊断卡要能展示它，同时保留启动参数文件（flm / llama.cpp）原行为。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'
import { summarizeStrataStartupArgs } from '../lib/strata-service.mjs'

test('Strata 启动参数摘要：由启用的 Strata 槽位生成，含 preset/extraArgs/后端/GPU/数据目录', () => {
  const config = {
    deviceBinding: { strata: '1' },
    strataDataDir: 'D:/sdata',
    slots: [
      {
        id: 'chat-strata-cuda', alias: 'chat', backend: 'strata-cuda', enabled: true,
        model: 'D:/models/qwen4', contextWindow: 128000,
        preset: { thinking: 'on', 'ctx-size': '128000' },
        extraArgs: ['--kv', 'q4_0', '--port', '9999', '--model-path', 'evil'],
      },
      { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', enabled: true, model: 'D:/models/a.gguf', contextWindow: 4096 },
      { id: 'off-strata', backend: 'strata-hip', enabled: false, model: 'D:/models/b', contextWindow: 4096 },
      {
        id: 'memory-strata-hip', alias: 'memory', backend: 'strata-hip', enabled: true,
        model: 'D:/models/y', contextWindow: 4096,
        preset: { parallel: '4', thinking: 'off' }, extraArgs: [],
      },
    ],
  }
  const rows = summarizeStrataStartupArgs(config)
  assert.equal(rows.length, 2, '只列启用的 Strata 槽位，不混入 llama.cpp 或停用槽位')
  assert.deepEqual(rows[0], {
    id: 'chat-strata-cuda', alias: 'chat', model: 'D:/models/qwen4', source: 'model-slot', automatic: ['--ple', '--vision'],
    args: [
      '--model-path', 'D:/models/qwen4', '--context', '128000', '--thinking', 'on', '--kv', 'q4_0',
      '--backend', 'nvidia', '--gpu', '1', '--data-dir', 'D:/sdata',
    ],
  })
  assert.deepEqual(rows[1].args, [
    '--model-path', 'D:/models/y', '--context', '4096', '--parallel', '4', '--thinking', 'off', '--backend', 'amd',
    '--gpu', '1', '--data-dir', 'D:/sdata',
  ], '全局 GPU 绑定与数据目录同样适用于每个 Strata 槽位')
  // 托管项在 extraArgs 里应被过滤（只有顶层的 --kv 保留）
  assert.ok(!rows[0].args.includes('--port'))
  assert.ok(!rows[0].args.includes('evil'))
})

test('启动参数与诊断卡：同时显示文件模板行与 Strata 槽位生成行', async () => {
  const f = fixture()
  f.startupArgs = {
    file: 'D:/data/frameworks/startup-args.json', exists: true, errors: [],
    entries: [{ key: 'llamacpp', label: 'llama.cpp', args: ['-m', '{model}', '--port', '{port}'], isDefault: true }],
    defaults: [{ key: 'llamacpp', label: 'llama.cpp', args: ['-m', '{model}', '--port', '{port}'] }],
    strata: [{
      id: 'chat-strata-cuda', alias: 'chat', model: 'D:/models/qwen4', source: 'model-slot',
      args: ['--model-path', 'D:/models/qwen4', '--context', '128000', '--thinking', 'on', '--backend', 'nvidia', '--gpu', '1'],
    }],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  const card = byTestId(app, 'dnp-settings-diag')
  assert.ok(card, '启动参数与诊断卡应存在')
  assert.ok(byTestId(app, 'dnp-startup-args-llamacpp'), '原文件模板行仍应显示')
  const row = byTestId(app, 'dnp-startup-args-strata-chat-strata-cuda')
  assert.ok(row, '诊断卡应显示 Strata 启动参数行')
  const t = text(row)
  assert.match(t, /Strata/)
  assert.match(t, /槽位生成/)
  assert.match(t, /chat-strata-cuda/)
  assert.match(t, /--context 128000/)
  assert.match(t, /--thinking on/)
  assert.match(t, /--backend nvidia/)
  assert.match(t, /--gpu 1/)
  assert.match(t, /不写入 startup-args\.json/)
  app.dispose()
})

test('启动参数与诊断：无 Strata 槽位时不会伪造一行 Strata 参数', async () => {
  const f = fixture()
  f.startupArgs = {
    file: 'D:/data/frameworks/startup-args.json', exists: true, errors: [], strata: [],
    entries: [{ key: 'llamacpp', label: 'llama.cpp', args: ['-m', '{model}'], isDefault: true }],
    defaults: [{ key: 'llamacpp', label: 'llama.cpp', args: ['-m', '{model}'] }],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-startup-args-llamacpp'))
  assert.equal(app.nodes((n) => n.props && String(n.props['data-testid'] || '').startsWith('dnp-startup-args-strata')).length, 0)
  app.dispose()
})

test('后端接线：/state 与启动参数路由使用含 Strata 摘要的统一构造函数', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /summarizeStrataStartupArgs\(cfg\(\)\)/)
  assert.match(src, /startupArgs: startupArgsSummary\(\)/)
  assert.doesNotMatch(src, /startupArgs: summarizeStartupArgs\(readStartupArgs/)
})
