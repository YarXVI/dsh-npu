/**
 * 2.0.1（2026-12-19）运行状态与进度动效 + 运行时更新入口统一。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'
import { strataUpdateProgress } from '../lib/strata-install.mjs'

function walk(node, fn) {
  if (!node) return
  fn(node)
  for (const child of node.children || []) {
    if (Array.isArray(child)) for (const c of child) walk(c, fn)
    else walk(child, fn)
  }
}
function hasTestId(root, id) {
  let found = false
  walk(root, (n) => { if (n.props && n.props['data-testid'] === id) found = true })
  return found
}
function v2Css() {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const a = src.indexOf('const V2_CSS = String.raw')
  const b = src.indexOf('const PANEL_CSS = String.raw', a)
  return src.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, '')
}

function updateFixture() {
  const f = fixture()
  f.backends = { ...f.backends, strata: { available: true, version: '0.2.28', python: 'C:\\Strata\\python.exe' } }
  f.updates = {
    checkedAt: 1, errors: [], mirror: '', checking: false, progress: null,
    items: [{ id: 'llamacpp', label: 'llama.cpp', current: 'b13097', latest: 'b13504', available: true, assets: { 'llamacpp-cuda': 1 } }],
    strata: { installed: true, current: '0.2.28', latest: '0.2.36', available: true, checked: true, checkedAt: 1, error: '' },
  }
  return f
}

test('2.0.1 运行时更新：llama.cpp 与 Strata 的更新按钮在同一条更新卡里，且只有一个 Strata 更新入口', async () => {
  const app = harness(() => response(updateFixture()))
  await flush(6); app.render()
  const card = byTestId(app, 'dnp-updates-card')
  assert.ok(card, '应有运行时更新卡')
  assert.ok(hasTestId(card, 'dnp-update-install-llamacpp'), 'llama.cpp 的更新按钮应在卡内')
  assert.ok(hasTestId(card, 'dnp-update-strata'), 'Strata 的更新行也应在同一张卡内')
  assert.ok(hasTestId(card, 'dnp-runtime-update-strata'), 'Strata 更新按钮应在同一张卡内')
  const allButtons = app.nodes((n) => n.props && n.props['data-testid'] === 'dnp-runtime-update-strata')
  assert.equal(allButtons.length, 1, 'Strata 更新按钮不得在两个页面各留一个重复项')
  const runtimeRow = byTestId(app, 'dnp-runtime-strata')
  assert.ok(runtimeRow, '模型 → 运行时里仍保留 Strata 的运行时装/卸管理行')
  assert.ok(!hasTestId(runtimeRow, 'dnp-runtime-update-strata'), '运行时的 Strata 行不再单独放更新按钮')
  assert.ok(hasTestId(runtimeRow, 'dnp-runtime-install-other-strata'), '安装其他版本/重探测仍留在运行时行')
  assert.match(text(byTestId(app, 'dnp-updates-scope-note')), /llama\.cpp.*Strata/, '卡片要说明两家的更新都归这里')
  app.dispose()
})

test('2.0.1 Strata 更新进度：同一张更新卡显示阶段、百分比与进度条，按钮显示更新中并禁用', async () => {
  const f = updateFixture()
  f.strataUpdate = { state: 'running', phase: 'download', percent: 40, phaseLabel: '下载 引擎 0.1.83：40%', startedAt: Date.now() }
  const app = harness(() => response(f))
  await flush(6); app.render()
  const card = byTestId(app, 'dnp-updates-card')
  assert.ok(hasTestId(card, 'dnp-runtime-progress-strata'), 'Strata 更新进度条应在统一更新卡里')
  assert.match(text(card), /更新中 40%/)
  assert.match(text(card), /下载 引擎 0\.1\.83：40%/)
  assert.equal(text(byTestId(app, 'dnp-runtime-update-strata')).trim(), '更新中…')
  assert.equal(byTestId(app, 'dnp-runtime-update-strata').props.disabled, true)
  const fill = app.nodes((n) => n.type === 'i' && n.props && n.props.style && n.props.style.width === '40%')
  assert.ok(fill.length >= 1, '百分比应有真实进度条宽度，而不是假的 0%')
  app.dispose()
})

test('2.0.1 动效：加载中的主卡有活动进度条、槽位在转圈；空闲时不显示假进度', async () => {
  const idle = harness(() => response(fixture()))
  await flush(6); idle.render()
  assert.equal(idle.nodes((n) => n.props && n.props.className === 'dnp-activity').length, 0, '空闲时不应出现活动进度条')
  assert.equal(byTestId(idle, 'dnp-start-card').props['aria-busy'], undefined)
  idle.dispose()

  const f = fixture()
  f.runtime = { ...f.runtime, slots: [{ id: 'chat', role: 'chat', model: 'demo.gguf', enabled: true, ready: false, running: false, loadState: 'loading' }] }
  const app = harness(() => response(f))
  await flush(6); app.render()
  const hero = byTestId(app, 'dnp-start-card')
  assert.equal(hero.props['aria-busy'], 'true', '加载时主卡要标 aria-busy')
  const act = app.nodes((n) => n.props && n.props.className === 'dnp-activity')
  assert.equal(act.length, 1)
  assert.equal(act[0].props.role, 'progressbar', '活动条要有 progressbar 语义')
  assert.equal(byTestId(app, 'dnp-slot-chat').props['data-busy'], '1', '加载中的槽位要进入忙碌动效态')
  assert.equal(byTestId(app, 'dnp-slot-chat').props['aria-busy'], 'true')
  app.dispose()
})

test('2.0.1 动效样式：确定/不确定进度条、状态点、槽位转圈、reduced-motion 关闭都有定义', () => {
  const css = v2Css()
  for (const key of ['@keyframes dnp2-spin', '@keyframes dnp2-ping', '@keyframes dnp2-activity-slide', '@keyframes dnp2-progress-slide', '@keyframes dnp2-shimmer']) {
    assert.ok(css.includes(key), '缺少动效定义：' + key)
  }
  assert.match(css, /\.dnp-activity\s*>\s*i\{[^}]*animation:dnp2-activity-slide/)
  assert.match(css, /\.nui-progress\.is-indet\s*>\s*i\{[^}]*animation:dnp2-progress-slide/)
  assert.match(css, /\.dnp-slot\[data-busy="1"\] \.nui-dot\{[^}]*animation:dnp2-spin/)
  assert.match(css, /\.nui-page\.dnp-v2 \.nui-view:not\(\[hidden\]\)\{animation:dnp2-view-in/, '页面切换过渡应选择真实存在的 .nui-view 类')
  assert.match(css, /prefers-reduced-motion:reduce[\s\S]*\.dnp-activity\s*>\s*i[\s\S]*animation:none/)
  assert.doesNotMatch(css, /!\s*important/)
})

test('2.0.1 宽度对齐：设置/模型页的直接子区块拉伸为同一内容宽度（覆盖旧的 align-items:start）', () => {
  const css = v2Css()
  assert.match(css, /\.nui-page\.dnp-v2 \.nui-cols\[data-layout\]\{[^}]*align-items:stretch;width:100%\}/)
  assert.match(css, /\.nui-page\.dnp-v2 \.nui-cols\[data-layout\]>\.nui-sect\{width:100%;align-self:stretch;min-width:0\}/)
  assert.match(css, /\.nui-page\.dnp-v2 \.nui-cols\[data-layout\]>\.nui-sect>\.nui-card\{width:100%;max-width:none\}/)
})


test('2.0.1 修复：Strata 新版下载输出「downloading the engine for …: 60%」必须被解析为确定进度', () => {
  const feed = { phase: 'feed', phaseLabel: '读取签名更新源（连接 GitHub，最长约 45 秒）', percent: null }
  const next = strataUpdateProgress(feed, 'downloading the engine for inkling2 0.1.83: 60%')
  assert.equal(next.phase, 'download')
  assert.equal(next.percent, 60)
  assert.match(next.phaseLabel, /下载 引擎 .*inkling2 0\.1\.83.*60%/)
  // 旧格式不回归
  const old = strataUpdateProgress(feed, 'downloading engine 0.1.83 windows-x86_64-hip-rx9070: 50%')
  assert.equal(old.percent, 50)
})

test('2.0.1 兜底：后端 phaseLabel 仍停在「读取签名更新源」时，界面也按 line 显示真实 60%', async () => {
  const f = updateFixture()
  f.strataUpdate = {
    state: 'running', phase: 'feed', phaseLabel: '读取签名更新源（连接 GitHub，最长约 45 秒）',
    percent: null, line: 'downloading the engine for inkling2 0.1.83: 60%', startedAt: Date.now(),
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  const card = byTestId(app, 'dnp-updates-card')
  assert.match(text(card), /更新中 60%/)
  assert.match(text(card), /下载 引擎 inkling2 0\.1\.83：60%/)
  const fill = app.nodes((n) => n.type === 'i' && n.props && n.props.style && n.props.style.width === '60%')
  assert.ok(fill.length >= 1, '兜底解析后进度条应是真实 60%，不能再停在空的不确定条')
  app.dispose()
})
