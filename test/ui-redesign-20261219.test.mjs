/**
 * 2.0 清晰界面（2026-12-19）的交互回归：
 *   - 启动回执不再把整屏完整路径塞进 toast
 *   - 设置分区切换不会丢掉草稿
 *   - 模型页「插件怎么接」默认折叠
 *   - 模式徽标与模型页数量都以当前可见槽位为准
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { fixture, response, flush, harness, byTestId, text, writes, button } from './client-harness.mjs'

function readySlots() {
  const roles = ['vision', 'translate', 'memory', 'organize', 'chat', 'chat']
  return roles.map((role, i) => ({
    id: role + '-' + i, role, model: 'D:\\models\\' + role + '-very-long-model-name-' + i + '.gguf',
    ready: true, running: true, loadState: 'loaded', enabled: true, port: 7000 + i, pid: 3000 + i,
    via: 'router', busy: 0, keepLoaded: false,
  }))
}

test('2.0 启动回执：六个模型已就绪时只显示用途名与数量，不显示整条路径', async () => {
  let state = fixture()
  const app = harness((url, options) => {
    if (options.method === 'POST') {
      state = { ...state, runtime: { ...state.runtime, slots: readySlots(), routers: [{ backend: 'flm', ready: true }] } }
      return response({ ok: true, config: state.config, runtime: state.runtime, rev: state.rev })
    }
    return response(state)
  })
  await flush(6); app.render()
  const start = byTestId(app, 'dnp-start-btn')
  assert.ok(start && !start.props.disabled, '夹具应能启动')
  start.props.onClick(); await flush(10); app.render()
  const toast = byTestId(app, 'dnp-toast')
  assert.ok(toast, '应有启动完成回执')
  const body = text(toast)
  assert.match(body, /6 个模型已就绪/)
  assert.doesNotMatch(body, /DSHQK|D:\\models|very-long-model-name/, '回执不应再塞入完整路径：' + body)
  assert.ok(body.length < 300, '回执应保持一行可读，实际 ' + body.length + ' 字符')
  app.dispose()
})

test('2.0 设置分区：切到「性能与设备」再切回，「服务接入」的未保存草稿还在', async () => {
  const app = harness(() => response(fixture()))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  const nameInput = app.nodes((n) => n.props && n.props.id === 'dnp-display-name')[0]
  assert.ok(nameInput, '服务接入分区应包含显示名称（旧运行环境卡片仍保留在 DOM）')
  nameInput.props.onChange({ target: { value: '我的本地模型' } })
  app.render()
  byTestId(app, 'dnp-settings-pane-performance').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-settings-pane-performance').props['aria-pressed'], true)
  byTestId(app, 'dnp-settings-pane-connect').props.onClick(); app.render()
  const nowInput = app.nodes((n) => n.props && n.props.id === 'dnp-display-name')[0]
  assert.equal(nowInput.props.value, '我的本地模型', '分区切换不应丢未保存草稿')
  assert.equal(nowInput.props.disabled, false)
  app.dispose()
})

test('2.0 插件接入指引默认折叠（details），但入口和数据仍在', async () => {
  const f = fixture()
  f.runtime = { ...f.runtime, slots: [{ id: 'chat', role: 'chat', model: 'saved.gguf', ready: true, loadState: 'loaded', enabled: true }] }
  f.runtime.front = 'http://127.0.0.1:52630/v1'
  const slotsPayload = {
    slots: [{ id: 'chat', role: 'chat', callAs: 'chat', model: 'saved.gguf', backend: 'flm', onCurrentBackend: true, enabled: true, contextWindow: 4096, idleSec: 300 }],
    currentBackend: 'flm', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 1,
    capabilities: [], taskCatalog: [],
  }
  const app = harness((u) => String(u).endsWith('/slots') ? response(slotsPayload) : response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  const hint = byTestId(app, 'dnp-plugin-hint')
  assert.ok(hint, '应保留 dnp-plugin-hint 作为折叠入口')
  assert.equal(hint.type, 'details')
  assert.equal(hint.props.open, undefined, '默认收起')
  assert.ok(byTestId(app, 'dnp-plugin-base'))
  app.dispose()
})

test('2.0 模型数量：顶部徽标和「已配置」徽标都等于当前槽位数', async () => {
  const empty = harness(() => response(fixture()))
  await flush(6); empty.render()
  assert.equal(byTestId(empty, 'dnp-tab-badge-models'), undefined, '没有槽位时不显示 0 徽标')
  empty.dispose()

  const f = fixture()
  f.runtime = {
    ...f.runtime,
    slots: [
      { id: 'chat', role: 'chat', model: 'saved.gguf', backend: 'flm', ready: true, loadState: 'loaded', enabled: true },
      { id: 'translate', role: 'translate', model: 'translate.gguf', backend: 'flm', ready: false, loadState: 'unloaded', enabled: true },
    ],
    routers: [{ backend: 'flm', ready: true }],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  assert.equal(text(byTestId(app, 'dnp-tab-badge-models')).trim(), '2')
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  assert.equal(text(byTestId(app, 'dnp-models-pane-configured')).replace(/\s+/g, ' ').trim(), '已配置 2')
  app.dispose()
})
