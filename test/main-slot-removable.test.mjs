/**
 * 主槽位必须可移除（1.9.26）
 *
 * 用户反馈（原话）：「调用表中依旧还有一个调用名是 Ling-3.0-tiny-… 的模型，
 * 无法移除」。
 *
 * 根因是我上一版（1.9.23）的"保护性"设计：
 *
 * ```js
 * x.isMain && !x.hasAlias
 *   ? 改名按钮
 *   : x.isMain
 *     ? null          // ← 主槽位：什么按钮都不给
 *     : 移除按钮
 * ```
 *
 * 而 `main-llamacpp-cuda` 这个槽位**有 alias**，所以 `!x.hasAlias` 为 false，
 * 「改名」不给；它又是 `isMain`，所以「移除」也不给。两条分支一交叉，
 * 这个槽位就变成了**既不能改名也不能移除的死结**。
 *
 * 教训：保护用户不该靠**拿走他的操作能力**来实现。正确做法是给操作 +
 * 二次确认 + 说清后果。这个测试钉住这条：
 *   - 每一行都要有「移除」按钮（不论是不是主槽位）；
 *   - 移除走二次确认（confirming），不是点了就删。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

test('主槽位也有「移除」按钮（不能因为 isMain 就 return null）', () => {
  const src = read('client.js')
  // 旧写法：isMain 分支直接返回 null
  assert.doesNotMatch(src, /:\s*x\.isMain\s*\n?\s*\?\s*null/,
    '不能因为 isMain 就把操作按钮整个拿掉——那会让有 alias 的主槽位无法改名也无法移除')
})

test('移除走二次确认，不是点了就删', () => {
  const src = read('client.js')
  assert.match(src, /dnp-callrow-remove-confirm-/, '要有确认按钮（data-testid）')
  assert.match(src, /setConfirming\('rm:'/, '点「移除」应先进入确认态')
  // 真正的 POST 只在确认按钮里发生
  const i = src.indexOf("dnp-callrow-remove-confirm-")
  assert.ok(i > 0)
  const seg = src.slice(i, i + 600)
  assert.match(seg, /slot\/remove/, '确认后才调 slot\/remove')
})

test('确认态用独立前缀，不与模型库的 delete: 冲突', () => {
  const src = read('client.js')
  assert.match(src, /setConfirming\('rm:'/, '调用表用 rm: 前缀')
  // 模型库仍用 delete:，两者不能撞
  assert.match(src, /delete:/, '模型库的 delete: 前缀应保留')
})

test('删主槽位时后端要清掉 pinned，不留悬空引用', () => {
  const idx = read('index.js')
  const i = idx.indexOf('removeSlot: async')
  assert.ok(i > 0, '要能找到 removeSlot')
  const seg = idx.slice(i, i + 2200)
  assert.match(seg, /wasMain/, '要识别是否主槽位')
  assert.match(seg, /delete c\.pinned\[/, '删主槽位要清 pinned，否则下次启动会找已删除的模型')
})
