/**
 * 1.9.51：遮罩必须铺满视口，不能只盖中间一条。
 *
 * 用户截图反馈：弹窗后面的黑色遮罩只有中间一条竖带，左右两侧露出未压暗的内容。
 *
 * 根因（两层规则的冲突）：
 *   .nui-page > *          { width:100%; max-width:860px; margin:auto }   ← 版心规则
 *   .nui-page .dnp-modal-mask { position:fixed; inset:0 }                ← 遮罩
 *
 * 遮罩是 .nui-page 的**直接子元素**（弹窗挂在根节点末尾，这是 1.9.45 刻意的做法：
 * 保证模态不受页签切换影响），于是它同时吃到了版心规则：
 *   inset:0 负责「定位到视口四边」，max-width:860px 负责「宽度」——
 *   后者赢，遮罩被压成 860px 且被 margin:auto 居中，两侧自然漏出来。
 *
 * 修法：浮层豁免版心规则，且选择器权重必须够（.nui-page > .mask 是 0,2,0，
 * 压过 .nui-page > * 的 0,1,0）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 取出指定 CSS 规则块的内容（容错空白） */
function ruleBody(selector, src = source) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(src)
  return m ? m[1] : null
}

test('1.9.51 遮罩豁免版心规则（max-width / margin 都被解开）', () => {
  const body = ruleBody('.nui-page > .dnp-modal-mask')
  assert.ok(body, '必须有 .nui-page > .dnp-modal-mask 这条豁免规则')
  assert.match(body, /max-width:\s*none/, '必须取消 max-width，否则遮罩被 860px 版心压住')
  assert.match(body, /margin-left:\s*0/, '必须清掉 margin-left:auto')
  assert.match(body, /margin-right:\s*0/, '必须清掉 margin-right:auto')
})

test('1.9.51 遮罩本体仍是 position:fixed + inset:0（全屏铺满）', () => {
  const body = ruleBody('.nui-page .dnp-modal-mask')
  assert.ok(body, '应有 .nui-page .dnp-modal-mask 规则')
  assert.match(body, /position:\s*fixed/, '遮罩必须 fixed 定位，脱离文档流')
  assert.match(body, /inset:\s*0/, '遮罩必须 inset:0 撑满视口')
})

test('1.9.51 版心规则本身保持不变（只豁免浮层，不放宽内容列）', () => {
  const body = ruleBody('.nui-page > *')
  assert.ok(body, '版心规则应存在')
  assert.match(body, /max-width:\s*860px/, '内容列仍是 860px 版心，不能顺手改宽')
})

test('1.9.51 toast 不应被一起豁免（它的 max-width 是它自己的定位基础）', () => {
  // toast 自带 max-width:min(420px,…)，本来就压过版心规则；
  // 若也 max-width:none，会按 width:100% 从 right:24px 反向撑出屏幕。
  assert.doesNotMatch(source, /\.nui-page > \.dnp-toast\s*[,{]/,
    '不要把 toast 加进浮层豁免清单')
})

test('1.9.51 弹窗仍挂在根节点（豁免规则的必要前提）', () => {
  // 如果哪天把弹窗挪进 tabpanel，这条豁免就失效了 —— 届时必须同步改结构。
  assert.ok(source.includes('renderSwitchConfirm(),'), '框架切换弹窗应挂在根节点')
  assert.ok(source.includes('renderArgsDialog(),'), '启动参数弹窗应挂在根节点')
  // 两者都在 render() 的顶层 return 里（不是某个 renderXxx 函数内部）
  const retStart = source.indexOf("return h('div', { className: 'nui-page dnp-v2'")
  assert.ok(retStart > 0, '应能找到根节点 return')
  const tail = source.slice(retStart, retStart + 12000)
  assert.ok(tail.includes('renderSwitchConfirm()'), '切换框架弹窗必须在根节点 return 里')
  assert.ok(tail.includes('renderArgsDialog()'), '启动参数弹窗必须在根节点 return 里')
})
