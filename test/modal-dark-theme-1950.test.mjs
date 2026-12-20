/**
 * 1.9.50：弹窗在**暗色主题**下不能变成中灰块。
 *
 * 事故复盘：
 *   上一版弹窗背景写的是 `--dsw-alias-bg-overlay`。我从字面猜它是「浮层底色」，
 *   在亮色下它确实接近白（bluish-150 #e9ecf2），但**暗色下是 bluish-700 = #61666b**
 *   ——一块明显发亮的中灰。用户截图实测像素 rgb(97,102,107)，与该值完全吻合。
 *
 * 根因有两层：
 *   ① token 语义用错：bg-overlay 是「遮罩/覆盖层」，不是「承载内容的画」；
 *   ② 我的静态预览把 token 硬编码成了亮色值，**预览把我骗了**，所以肉眼验收没发现。
 *
 * 这组测试锁住三件事：
 *   - 弹窗背景必须用 DSH 给「卡片」的那组 token（settings-card-fill/stroke）；
 *   - 面板里不许再出现 bg-overlay 当内容面用；
 *   - 分层不能塌陷（卡面是 layer-2，则目标行必须 layer-3 才看得出区别）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('1.9.50 弹窗背景必须用 settings-card-fill（暗色下不再是中灰）', () => {
  assert.match(source, /\.dnp-modal\{[\s\S]{0,700}?background:var\(--dsw-alias-settings-card-fill/,
    '弹窗背景应使用 settings-card-fill —— 它与面板卡片同源，亮/暗两套都正确')
})

test('1.9.50 不许再用 bg-overlay 当内容面', () => {
  // bg-overlay 是遮罩语义：亮色 #e9ecf2 勉强能当白用，暗色 #61666b 就是灾难
  assert.doesNotMatch(source, /background:\s*var\(--dsw-alias-bg-overlay/,
    'bg-overlay 不能用作内容背景（暗色下是 #61666b 中灰）')
})

test('1.9.50 分层不塌陷：卡面 layer-2 → 选中行必须 layer-3', () => {
  // settings-card-fill = bg-layer-2。如果目标行也用 layer-2，两者完全同色、看不出区别。
  assert.match(source, /\.dnp-modal-line\.is-to\{background:var\(--dsw-alias-bg-layer-3/,
    '目标行要用 layer-3，才能在 layer-2 卡面上显出区别')
  // 普通行用 layer-1（比卡面暗一档）
  assert.match(source, /\.dnp-modal-line\{[\s\S]{0,300}?background:var\(--dsw-alias-bg-layer-1/,
    '普通行用 layer-1')
})

test('1.9.50 取消按钮的底也不能用 bg-overlay', () => {
  assert.match(source, /dnp-modal-actions \.nui-btn\.secondary\{[\s\S]{0,200}?background:var\(--dsw-alias-bg-layer-1/,
    '取消按钮底应用 layer-1')
})

test('1.9.50 CSS 模板里不许出现反引号（会截断 String.raw 模板）', () => {
  /**
   * 这条是**事故连带教训**：修 token 时我在 CSS 注释里写了反引号包裹的 token 名，
   * 而整个 PANEL_CSS 是 `String.raw\`...\``，反引号直接把模板截断了，
   * 导致文件语法崩坏。CSS 注释里只能用「」或裸写。
   */
  const marker = 'const PANEL_CSS = String.raw'
  const a = source.indexOf(marker)
  assert.ok(a >= 0, '应有 PANEL_CSS')
  const open = source.indexOf('`', a + marker.length)
  const close = source.indexOf('`\n    const css', open)
  assert.ok(close > open, '应能找到 PANEL_CSS 模板结束位置')
  const body = source.slice(open + 1, close)
  assert.equal((body.match(/`/g) || []).length, 0,
    'PANEL_CSS 模板体内不许有反引号（会截断模板导致语法崩坏）')
})
