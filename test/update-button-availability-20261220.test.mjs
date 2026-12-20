/**
 * 运行时更新按钮：统一文案为「安装更新」；只有确认有新版本时才渲染更新按钮。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, boot, byTestId, text, writes } from './client-harness.mjs'
import { fetchStrataLatest } from '../lib/strata-install.mjs'

function withStrataState({ version = '0.2.35', status, itemAvailable = true } = {}) {
  const f = fixture()
  f.backends = { ...f.backends, strata: { available: true, version, python: 'C:\\Strata\\python.exe' } }
  f.updates = {
    checkedAt: 1, errors: [], mirror: '', checking: false, progress: null,
    items: [{ id: 'llamacpp', label: 'llama.cpp', current: 'b13097', latest: 'b13515', available: itemAvailable, assets: { 'llamacpp-cuda': 1, 'llamacpp-vulkan': 1, 'llamacpp-rocm': 1 } }],
    ...(status === undefined ? {} : { strata: status }),
  }
  return f
}

test('更新按钮：Strata 已是最新时不渲染更新按钮；llama.cpp 按钮仍为「安装更新」', async () => {
  const f = withStrataState({
    status: { installed: true, current: '0.2.35', latest: '0.2.35', available: false, checked: true, checkedAt: Date.now(), error: '' },
  })
  const app = harness(() => response(f))
  await flush(6); app.render()
  const card = byTestId(app, 'dnp-updates-card')
  const row = byTestId(app, 'dnp-update-strata')
  assert.ok(row, 'Strata 已安装时仍显示状态行')
  assert.equal(byTestId(app, 'dnp-runtime-update-strata'), undefined, '没有可用更新时不得显示更新按钮')
  assert.equal(text(byTestId(app, 'dnp-update-strata-latest')).trim(), '已是最新', '应显示已是最新状态')
  assert.match(text(row), /已是最新版本/)
  assert.doesNotMatch(text(row), /可更新/)
  assert.equal(text(byTestId(app, 'dnp-update-install-llamacpp')).trim(), '安装更新')
  assert.ok(card)
  app.dispose()
})

test('更新按钮：Strata 有新版时与 llama.cpp 统一显示「安装更新」', async () => {
  const f = withStrataState({
    status: { installed: true, current: '0.2.35', latest: '0.2.36', available: true, checked: true, checkedAt: Date.now(), error: '' },
  })
  const app = harness(() => response(f))
  await flush(6); app.render()
  const card = byTestId(app, 'dnp-updates-card')
  const llamaBtn = byTestId(app, 'dnp-update-install-llamacpp')
  const strataBtn = byTestId(app, 'dnp-runtime-update-strata')
  assert.ok(llamaBtn && strataBtn)
  assert.equal(text(llamaBtn).trim(), '安装更新')
  assert.equal(text(strataBtn).trim(), '安装更新', '两家更新按钮文案必须一致')
  assert.equal(text(byTestId(app, 'dnp-update-strata-available')).trim(), '可更新')
  assert.match(text(byTestId(app, 'dnp-update-strata')), /当前 0\.2\.35 → 最新 0\.2\.36/)
  assert.ok(card)
  strataBtn.props.onClick()
  await flush(1)
  const call = writes(app).find((c) => String(c.url).includes('strata/update'))
  assert.ok(call, '有可用更新时点击按钮应调用 strata/update')
  app.dispose()
})

test('更新按钮：尚未检查或检查失败时默认不显示更新按钮，不把未知当可用更新', async () => {
  for (const status of [undefined, { installed: true, current: '0.2.35', latest: '', available: false, checked: false, checkedAt: 0, error: '' }, { installed: true, current: '0.2.35', latest: '', available: false, checked: false, checkedAt: 1, error: '网络不可达' }]) {
    const app = harness(() => response(withStrataState({ status })))
    await flush(6); app.render()
    assert.equal(byTestId(app, 'dnp-runtime-update-strata'), undefined, '未确认可更新时不得显示按钮：' + JSON.stringify(status))
    assert.ok(byTestId(app, 'dnp-update-strata'), 'Strata 状态行仍应存在')
    app.dispose()
  }
})

test('fetchStrataLatest：解析 GitHub Release 标签，失败返回不可用而不是抛错', async () => {
  const ok = await fetchStrataLatest({ fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v0.2.36', name: 'Strata 0.2.36' }) }) })
  assert.equal(ok.ok, true)
  assert.equal(ok.latest, '0.2.36')
  const bad = await fetchStrataLatest({ fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) })
  assert.equal(bad.ok, false)
  assert.equal(bad.latest, '')
  assert.match(bad.error, /503/)
  const invalid = await fetchStrataLatest({ fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'nightly' }) }) })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.latest, '')
})
