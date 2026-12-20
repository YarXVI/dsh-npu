/** 1.9.128：宽屏开始页推理运行时卡片布局回归 —— 运行时行必须纵向 stack，不能被 ctl 挤成竖排文字 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fixture, response, boot, byTestId, source } from './client-harness.mjs'

test('1.9.128 推理运行时行在宽屏左栏采用 stack 纵向布局，描述与按钮不互挤', async () => {
  const app = await boot(() => response(fixture()))
  const card = byTestId(app, 'dnp-runtimes-card')
  assert.ok(card, '缺少推理运行时卡片')
  for (const id of ['dnp-runtime-flm', 'dnp-runtime-llamacpp']) {
    const row = byTestId(app, id)
    assert.ok(row, '缺少运行时行 ' + id)
    assert.match(row.props.className, /\bis-stack\b/, id + ' 应是纵向 stack 行，避免宽屏左栏里描述被压成每行 1 字')
    const kids = row.children || []
    assert.ok(kids.some((k) => k && k.props && k.props.className === 'nui-row-main'), '应保留主信息区')
    assert.ok(kids.some((k) => k && k.props && k.props.className === 'nui-row-ctl'), '应保留控件区')
  }
  app.dispose()
})

test('1.9.128 三个运行时 Row（FLM / llama.cpp / Strata）都带 stack，并有卡片级左对齐规则', () => {
  const start = source.indexOf('function runtimeFamilyRows()')
  const end = source.indexOf('function renderStart()', start)
  assert.ok(start > 0 && end > start)
  const seg = source.slice(start, end)
  const hits = seg.match(/stack:\s*true/g) || []
  assert.equal(hits.length, 3, 'FLM / llama.cpp / Strata 三个 Row 都必须是 stack: true，实际 ' + hits.length)
  assert.match(source, /\[data-testid="dnp-runtimes-card"\] \.nui-row-ctl\s*\{\s*justify-content:\s*flex-start;/, '运行时卡片内控件应左对齐换行')
})
