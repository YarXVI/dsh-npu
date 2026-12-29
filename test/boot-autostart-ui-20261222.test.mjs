import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, fixture, response, flush, byTestId, text, writes } from './client-harness.mjs'

function withBoot(extra = {}) {
  const f = fixture()
  f.bootAutostart = { supported: true, enabled: false, active: false, port: 49321, ...extra }
  return f
}

function click(app, testid) {
  const node = byTestId(app, testid)
  assert.ok(node, '缺少 data-testid=' + testid)
  node.props.onClick()
  app.render()
}

async function settingsWithBoot(initial, onBootCall) {
  const app = await boot((url, options) => {
    if (options.method === 'POST' && /boot\/(arm|enable|disable)$/.test(url)) return onBootCall(url, options)
    return response(initial)
  })
  click(app, 'dnp-tab-settings')
  return app
}

test('开机自启动：点击开启只弹第 1 次确认，不写盘；取消零请求', async () => {
  const initial = withBoot()
  const app = await settingsWithBoot(initial, () => { throw new Error('取消不能发请求') })
  click(app, 'dnp-boot-toggle')
  const dialog = byTestId(app, 'dnp-boot-dialog')
  assert.ok(dialog)
  assert.equal(dialog.props['data-boot-step'], 1)
  assert.match(text(dialog), /第 1 次确认 \/ 共 2 次/)
  assert.match(text(dialog), /未写入任何设置|尚未写入/)
  assert.equal(writes(app).length, 0, '第一次弹窗本身不能写盘')
  click(app, 'dnp-boot-cancel')
  assert.equal(byTestId(app, 'dnp-boot-dialog'), undefined)
  assert.equal(writes(app).length, 0, '取消后不能有 POST')
  app.dispose()
})

test('开机自启动：必须连续两次确认；第一步 arm 只拿 token，第二步 enable 才带 confirm:true', async () => {
  let state = withBoot()
  const app = await boot((url, options) => {
    if (options.method === 'POST' && /\/boot\/arm$/.test(url)) return response({ ok: true, token: 'arm-token-1', expiresAt: Date.now() + 120000 })
    if (options.method === 'POST' && /\/boot\/enable$/.test(url)) {
      state = withBoot({ enabled: true })
      state.config.bootAutostart = true
      return response({ ok: true, enabled: true, config: state.config, rev: 'rev-2' })
    }
    return response(state)
  })
  click(app, 'dnp-tab-settings')
  click(app, 'dnp-boot-toggle')
  assert.equal(byTestId(app, 'dnp-boot-dialog').props['data-boot-step'], 1)
  assert.equal(writes(app).length, 0)
  click(app, 'dnp-boot-continue')
  await flush(4)
  app.render()
  assert.equal(writes(app).length, 1, '第一次确认后只能发 arm')
  const arm = writes(app)[0]
  assert.match(arm.url, /\/boot\/arm$/)
  const armBody = JSON.parse(arm.options.body)
  assert.equal(armBody.confirm, undefined, 'arm 不是最终确认，不得带 confirm:true')
  assert.equal(byTestId(app, 'dnp-boot-dialog').props['data-boot-step'], 2, '必须出现第二次确认弹窗')
  assert.doesNotMatch(text(app.tree), /确认开机自启动成功/, '第 1 次确认的回执不能误报已成功开启')
  assert.ok(byTestId(app, 'dnp-boot-warn'))
  assert.match(text(byTestId(app, 'dnp-boot-dialog')), /第 2 次确认 \/ 共 2 次/)
  // 此时尚未 enable
  assert.equal(writes(app).filter((c) => /boot\/enable$/.test(c.url)).length, 0)
  click(app, 'dnp-boot-enable-confirm')
  await flush(4)
  app.render()
  const enableCalls = writes(app).filter((c) => /boot\/enable$/.test(c.url))
  assert.equal(enableCalls.length, 1)
  const finalBody = JSON.parse(enableCalls[0].options.body)
  assert.equal(finalBody.token, 'arm-token-1')
  assert.equal(finalBody.confirm, true)
  assert.equal(byTestId(app, 'dnp-boot-dialog'), undefined, '成功后弹窗关闭')
  app.dispose()
})

test('开机自启动：已开启时按钮变为关闭，关闭需要一次确认并带 confirm:true', async () => {
  let state = withBoot({ enabled: true, active: false })
  state.config.bootAutostart = true
  const app = await boot((url, options) => {
    if (options.method === 'POST' && /\/boot\/disable$/.test(url)) {
      state = withBoot({ enabled: false, active: false })
      state.config.bootAutostart = false
      return response({ ok: true, enabled: false, config: state.config, rev: 'rev-2' })
    }
    return response(state)
  })
  click(app, 'dnp-tab-settings')
  assert.match(text(byTestId(app, 'dnp-boot-toggle')), /关闭开机自启动/)
  click(app, 'dnp-boot-toggle')
  assert.equal(byTestId(app, 'dnp-boot-dialog').props['data-boot-kind'], 'disable')
  assert.equal(writes(app).length, 0)
  click(app, 'dnp-boot-disable-confirm')
  await flush(4)
  app.render()
  const calls = writes(app).filter((c) => /boot\/disable$/.test(c.url))
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].options.body).confirm, true)
  app.dispose()
})
