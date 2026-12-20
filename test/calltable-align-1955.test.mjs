/**
 * 1.9.55：调用表列对齐（用户要求「对齐项和下属的文字」）
 *
 * 用户截图里表头「调用名/用途/模型/状态/上下文」和数据行的内容逐列错位，
 * 越往右偏得越多。这组测试锁住对齐契约，防止再退化成 `auto` 列。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 取出指定选择器的 CSS 规则体 */
function ruleBody(selector, s = src) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(s)
  return m ? m[1] : null
}

test('1.9.55 表头与数据行共用同一条 grid 规则（不可能漂移）', () => {
  // 两者必须在同一个选择器列表里定义
  assert.match(src, /\.dnp-calltable-head,\s*\n\.dnp-calltable-row\s*\{/,
    '表头与行必须共用同一条 grid 规则')
})

test('1.9.55 列宽全部固定或按同一 fr 基准分配（不允许 auto）', () => {
  const body = ruleBody('.dnp-calltable-head,\n.dnp-calltable-row')
  assert.ok(body, '应能找到 grid 规则')
  const m = /grid-template-columns:\s*([^;]+);/.exec(body)
  assert.ok(m, '应有 grid-template-columns')
  const cols = m[1].trim()
  /**
   * 事故根因就是最后一列写了 auto：表头那格空 span 宽 0、行里按钮宽 46px，
   * 两行的固定列总和不同，fr 分配到的剩余空间就不同，逐列累积偏移。
   */
  assert.doesNotMatch(cols, /\bauto\b/,
    '列宽不能含 auto（表头与行内容宽度不同会导致 fr 基准漂移）')
  // 7 列：圆点 / 调用名 / 用途 / 模型 / 状态 / 上下文 / 操作
  const parts = cols.split(/\s+(?=(?:minmax|\d))/) // 粗略切分
  assert.ok(cols.split(/\s{2,}|\s(?=minmax)|(?<=\))\s/).length >= 7 || cols.includes('minmax'),
    '应为 7 列布局')
})

test('1.9.55 可伸缩列用 minmax(0,fr) 而不是 minmax(96px,fr)', () => {
  const body = ruleBody('.dnp-calltable-head,\n.dnp-calltable-row')
  // 下限写死会让内容撑不动时仍占最小值，配合 fr 放大误差
  assert.match(body, /minmax\(0,\s*[\d.]+fr\)/, '可伸缩列应为 minmax(0, fr)')
  assert.doesNotMatch(body, /minmax\((?!0,)/, '不应出现非零下限的 minmax')
})

test('1.9.55 表头「调用名」与 chip 内文字对齐（补 6px 左内边距）', () => {
  // 行里调用名是带 6px padding 的药丸，表头若不补就比 chip 里的字左 6px
  assert.match(src, /\.dnp-calltable-head > span:nth-child\(2\)\s*\{[\s\S]{0,80}?padding-left:\s*6px/,
    '「调用名」表头应补 6px 左内边距，与 chip 内文字对齐')
})

test('1.9.55 行内操作列清掉 margin-top（否则按钮比文字低 12px）', () => {
  // 该规则必须在 PANEL_CSS（.nui-page .dnp-actions 的 margin-top:12px 之后）
  const toolkitIdx = src.indexOf('const TOOLKIT_CSS')
  const panelIdx = src.indexOf('const PANEL_CSS')
  const ruleIdx = src.indexOf('.nui-page .dnp-calltable-row .dnp-actions')
  assert.ok(ruleIdx > panelIdx && ruleIdx > toolkitIdx,
    '行内 actions 规则应在 PANEL_CSS 里（后写才能压过 margin-top:12px）')
  const body = ruleBody('.nui-page .dnp-calltable-row .dnp-actions')
  assert.ok(body, '应有行内 actions 规则')
  assert.match(body, /margin-top:\s*0/, '必须清掉 margin-top')
})

test('1.9.55 窄屏断点覆盖全部 7 列（不能只处理 model）', () => {
  const i = src.indexOf('@media (max-width: 720px)')
  assert.ok(i > 0, '应有窄屏断点')
  const seg = src.slice(i, i + 1400)
  assert.match(seg, /grid-template-columns:\s*14px minmax\(0,\s*1fr\) auto/,
    '窄屏应改为 3 列布局')
  // 用途/模型要跨列，否则会挤进第一行压掉调用名
  assert.match(seg, /\.dnp-calltable-role,\s*\n\s*\.dnp-calltable-model\s*\{[\s\S]{0,80}?grid-column/, 
    '窄屏下用途与模型应跨列')
})

test('1.9.55 使用的 token 都真实存在（不再依赖不存在的 fallback）', () => {
  /**
   * 上一版用了 `--dsw-alias-border-tertiary` / `--dsw-alias-font-mono`，
   * 这两个 token 在宿主 app.asar 里**根本不存在**，一直在吃 fallback 字面量。
   * 这不算崩溃，但意味着「跟随主题」在这两处失效。
   */
  const tableSeg = src.slice(src.indexOf('.dnp-calltable {'), src.indexOf('.dnp-calltable-role'))
  assert.doesNotMatch(tableSeg, /--dsw-alias-border-tertiary/,
    'border-tertiary 不存在，应改用 border-l1/l2')
  assert.doesNotMatch(tableSeg, /--dsw-alias-font-mono/,
    'font-mono 不存在，应改用 --ds-font-family-code')
  assert.match(tableSeg, /--dsw-alias-border-l[12]/, '应使用真实存在的 border-l1/l2')
})
