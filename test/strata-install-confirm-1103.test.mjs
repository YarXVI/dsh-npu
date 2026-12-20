
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, fixture, response, byTestId, writes, flush } from './client-harness.mjs'

test('1.9.103：安装 Strata 需要二次确认，确认请求带 confirm: true', async () => {
  const app = await boot()
  const btn = byTestId(app, 'dnp-runtime-install-strata')
  assert.ok(btn, '推理运行时卡片里应有 Strata 安装按钮')
  btn.props.onClick()
  app.render()
  assert.equal(writes(app).length, 0, '第一次点击不该直接发请求（安装要下载并执行脚本）')

  const picker = byTestId(app, 'dnp-install-picker')
  assert.ok(picker, '1.9.120：首次安装必须先弹窗选择 Strata 版本')
  const confirm = byTestId(app, 'dnp-install-confirm')
  assert.ok(confirm, '选择弹窗里应有确认安装按钮')
  confirm.props.onClick()
  await flush()

  const call = writes(app).find((c) => String(c.url).includes('strata/install'))
  assert.ok(call, '确认后应调用 strata/install')
  const body = JSON.parse(call.options.body)
  assert.equal(body.confirm, true, '后端要求 body.confirm === true，缺了就是 428')
  assert.match(String(body.variant || ''), /^strata-(cuda|hip|sycl)$/, '安装请求必须带所选版本变体')
  app.dispose()
})

test('更新可用时显示统一的「安装更新」，一步到位调用 strata/update', async () => {
  const f = fixture()
  f.backends = { ...f.backends, strata: { available: true, version: '0.2.28', python: 'D:/x/python.exe' } }
  f.updates = { ...(f.updates || {}), strata: { installed: true, current: '0.2.28', latest: '0.2.29', available: true, checked: true, checkedAt: Date.now(), error: '' } }
  const app = await boot(() => response(f))
  const btn = byTestId(app, 'dnp-runtime-update-strata')
  assert.ok(btn, '已安装时也应有按钮')
  assert.ok(byTestId(app, 'dnp-runtime-install-other-strata'), '已安装时应提供「安装其他版本」按钮')
  btn.props.onClick()
  await flush()
  const call = writes(app).find((c) => String(c.url).includes('strata/'))
  assert.ok(call, '应发请求')
  assert.match(String(call.url), /strata\/update/, '已安装时点的是「更新」，走 strata/update')
  app.dispose()
})
