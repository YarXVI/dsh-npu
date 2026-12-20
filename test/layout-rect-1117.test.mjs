/**
 * 2.0 清晰界面（2026-12-19）的布局契约。
 *
 * 旧的 1.9.117 三栏等高布局把「运行卡 + 5 个框架 + 4 个引擎 + 遥测」同时铺在首屏，
 * 在 1080 宽（内容约 760px）的 DSH 窗口里必须横向挤压；诊断页还出现列重叠。
 * 2.0 改成单列、任务优先：服务主卡 → 模型列表 → 可展开的框架/遥测；
 * 模型/设置用分区导航；旧的 nui-col 三栏 DOM 不应再出现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const BT = String.fromCharCode(96)

function v2Css() {
  const marker = 'const V2_CSS = String.raw'
  const a = src.indexOf(marker)
  assert.ok(a > 0, '应有 V2_CSS')
  const open = src.indexOf(BT, a + marker.length)
  const close = src.indexOf(BT + '\n    const PANEL_CSS', open)
  assert.ok(close > open, '应能找到 V2_CSS 模板结束位置')
  return src.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, '')
}

test('2.0 概览：单列流，不再渲染旧 nui-col 三栏', async () => {
  const app = harness(() => response(fixture()))
  await flush(6)
  app.render()
  assert.equal(byTestId(app, 'dnp-page').props.className, 'nui-page dnp-v2')
  assert.equal(app.nodes((n) => n.props && n.props.className === 'nui-col').length, 0)
  assert.ok(byTestId(app, 'dnp-start-card'), '应保留服务主卡')
  assert.ok(byTestId(app, 'dnp-slot-grid') || text(app.tree).includes('还没有已配置的模型'), '应有模型列表或明确空状态')
  // 四张旧信息卡的 testid 仍保留，只是框架/硬件/遥测收进默认关闭的 details。
  for (const id of ['dnp-console-card', 'dnp-engines-card', 'dnp-modes-card']) assert.ok(byTestId(app, id), '缺少可展开的信息：' + id)
  const adv = byTestId(app, 'dnp-framework-disclosure')
  assert.equal(adv.type, 'details')
  assert.equal(adv.props.open, undefined, '运行框架应默认收起')
  assert.ok(text(adv).includes('运行框架与硬件'))
  const tAdv = byTestId(app, 'dnp-telemetry-disclosure')
  assert.equal(tAdv.type, 'details')
  assert.equal(tAdv.props.open, undefined, '遥测应默认收起')
  app.dispose()
})

test('2.0 首屏先给主操作：未运行时只有「启动推理」是主按钮，高级信息在它后面', async () => {
  const app = await (async () => { const a = harness(() => response(fixture())); await flush(6); a.render(); return a })()
  assert.ok(byTestId(app, 'dnp-start-card'), '首屏应有服务主卡')
  assert.ok(byTestId(app, 'dnp-start-btn'), '未运行时应有主启动按钮')
  assert.equal(byTestId(app, 'dnp-stop-btn'), undefined)
  assert.ok(byTestId(app, 'dnp-api-url'), '接入地址与主操作在同一张主卡')
  // 通过树顺序确认：主卡早于框架详情（不依赖 CSS 的视觉顺序）。
  const order = app.nodes((n) => n.props && n.props['data-testid'] === 'dnp-start-card' || n.props && n.props['data-testid'] === 'dnp-framework-disclosure')
  assert.ok(order.length >= 2 && order[0].props['data-testid'] === 'dnp-start-card', '主卡应排在高级设置之前')
  app.dispose()
})

test('2.0 分区导航：模型和设置的主题分区一次只露出一组，默认落在最常用分区', async () => {
  const app = harness(() => response(fixture()))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-models-pane-configured').props['aria-pressed'], true)
  assert.equal(byTestId(app, 'dnp-models-pane-library').props['aria-pressed'], false)
  assert.equal(app.nodes((n) => n.props && n.props['data-models-pane'] === 'configured').length, 1)
  byTestId(app, 'dnp-models-pane-library').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-models-pane-library').props['aria-pressed'], true)
  assert.equal(app.nodes((n) => n.props && n.props['data-models-pane'] === 'library').length, 1)
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-settings-pane-connect').props['aria-pressed'], true)
  byTestId(app, 'dnp-settings-pane-performance').props.onClick(); app.render()
  assert.equal(app.nodes((n) => n.props && n.props['data-settings-pane'] === 'performance').length, 1)
  app.dispose()
})

test('2.0 样式：单列 + 960 版心，折叠详情与移动端断点存在', () => {
  const css = v2Css()
  assert.match(css, /\.nui-page\.dnp-v2\s*\{[^}]*padding:0 24px 56px/)
  assert.match(css, /\.nui-page\.dnp-v2\s*>\s*\.dnp-shell\s*\{[^}]*max-width:960px/)
  assert.match(css, /\.dnp-v2 \.dnp-screen\s*\{[^}]*flex-direction:column/)
  assert.match(css, /\.dnp-v2 \.dnp-advanced\s*\{[^}]*border-radius:var\(--dsw-radius-lg,16px\)/)
  assert.match(css, /@media \(max-width:700px\)\s*\{\s*\.nui-page\.dnp-v2\{padding-left:14px;padding-right:14px\}/)
  // 旧 3 栏不应被新版引用；主样式仍只用宿主 token、无私有变量、无 !important
  assert.doesNotMatch(css, /\.nui-page \.nui-cols\[data-layout="start"\]/)
  assert.doesNotMatch(css, /!\s*important/)
  assert.doesNotMatch(css, /--dnp-/)
  assert.doesNotMatch(css, /prefers-color-scheme/)
  assert.doesNotMatch(css, /body\[data-ds-dark-theme\]/)
})

test('2.0 命令栏已移出：界面不再渲染底部命令输入，常用动作留在主卡里', async () => {
  const app = harness(() => response(fixture()))
  await flush(6)
  app.render()
  assert.equal(app.nodes((n) => n.props && n.props['data-testid'] === 'dnp-page').length, 1)
  assert.equal(app.nodes((n) => n.props && n.props.className === 'nui-cmdbar').length, 0)
  assert.equal(app.nodes((n) => n.props && n.props['aria-label'] === '命令输入').length, 0)
  app.dispose()
})
