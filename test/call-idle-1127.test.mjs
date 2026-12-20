/** 1.9.127：调用表空闲 CD（分钟）设置窗口 —— 前端显示、校验与保存 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, text, byTestId, writes } from './client-harness.mjs'

function makeFixture() {
  const f = fixture()
  f.config.backendPref = 'llamacpp-cuda'
  f.inference.selected = 'llamacpp-cuda'
  f.config.slots = [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:\\m\\demo.gguf',
    alias: 'chat', role: 'chat', idleSec: 180, contextWindow: 128000,
  }]
  const slots = [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:\\m\\demo.gguf',
    name: 'demo', callAs: 'chat', alias: 'chat', role: 'chat', hasAlias: true,
    isMain: false, onCurrentBackend: true, enabled: true, ready: false, running: false,
    contextWindow: 128000, idleSec: 180, keepLoaded: false, tasks: ['chat'], tasksDeclared: [],
  }]
  return { f, slots }
}

async function bootIdle() {
  const { f, slots } = makeFixture()
  const app = harness((u) => {
    if (String(u).endsWith('/slots')) {
      return response({
        ok: true, slots, taskCatalog: [], currentBackend: 'llamacpp-cuda',
        currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 1,
      })
    }
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  return app
}

test('1.9.127 调用表空闲 CD 胶囊按分钟显示，点击打开设置窗口，保存 POST slot/idle', async () => {
  const app = await bootIdle()
  const chip = byTestId(app, 'dnp-callrow-idle-chat-llamacpp-cuda')
  assert.ok(chip, '调用表行应有空闲 CD 设置入口')
  assert.match(text(chip), /空闲CD 3分/, '180 秒应显示为 3 分（按分钟）')
  chip.props.onClick(); app.render()
  const dlg = byTestId(app, 'dnp-idle-dialog')
  assert.ok(dlg, '点击应打开空闲 CD 设置窗口')
  assert.match(text(dlg), /空闲 CD 时间/)
  assert.match(text(dlg), /单位：分钟/)
  const input = byTestId(app, 'dnp-idle-minutes')
  assert.equal(input.props.value, '3', '当前 180 秒应换算成 3 分钟显示输入框')
  input.props.onChange({ target: { value: '12' } }); app.render()
  byTestId(app, 'dnp-idle-save').props.onClick(); await flush(6)
  app.render()
  const post = writes(app).find((c) => /\/slot\/idle$/.test(String(c.url)))
  assert.ok(post, '保存应 POST slot/idle')
  const body = JSON.parse(post.options.body || '{}')
  assert.equal(body.id, 'chat-llamacpp-cuda')
  assert.equal(body.minutes, 12, '按分钟提交数值 12')
  assert.equal(byTestId(app, 'dnp-idle-dialog'), undefined, '保存成功应关闭窗口')
  app.dispose()
})

test('1.9.127 空闲 CD 输入校验：空/小数/负数/超上限报错且禁用保存，0 合法', async () => {
  const app = await bootIdle()
  byTestId(app, 'dnp-callrow-idle-chat-llamacpp-cuda').props.onClick(); app.render()
  for (const [val, ok] of [['', false], ['1.5', false], ['-1', false], ['10081', false], ['0', true], ['10080', true]]) {
    byTestId(app, 'dnp-idle-minutes').props.onChange({ target: { value: val } }); app.render()
    assert.equal(!!byTestId(app, 'dnp-idle-error'), !ok, '输入 ' + JSON.stringify(val) + ' 的校验状态不对')
    assert.equal(byTestId(app, 'dnp-idle-save').props.disabled, !ok, '输入 ' + JSON.stringify(val) + ' 的保存按钮状态不对')
  }
  byTestId(app, 'dnp-idle-cancel').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-idle-dialog'), undefined, '取消应关闭窗口且不发请求')
  assert.equal(writes(app).filter((c) => /\/slot\/idle$/.test(String(c.url))).length, 0)
  app.dispose()
})
