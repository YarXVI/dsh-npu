/**
 * 添加区跟随启动设置（1.9.24）
 *
 * 用户反馈两条：
 *   1. 「模型调用表下的框架选择可以删掉了，因为本身就已经和启动设置同步 CUDA 了」
 *   2. 「按照设置要求添加了 chat 模型，但还是有个调用名异常的缓存」
 *
 * 第 2 条的真实原因不是缓存：服务端进程还跑着旧代码，`slot/rename` 是 404，
 * 改名请求根本没到后端。但这也暴露了一个设计问题——**添加入口不该有第二个
 * 「框架」下拉**，因为顶部「推理框架」已经是同一个概念，两处并列既冗余
 * 又可能选出不一致的组合。
 *
 * 这个测试钉住：
 *   - 添加区不再有框架下拉（dnp-mm-backend-select 不得出现）；
 *   - backend 提交值来自当前启动框架（draftBackend），不是写死的常量；
 *   - 没有任何地方再把 'llamacpp-vulkan' 硬编码成添加入口的默认值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const client = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

test('添加区没有独立的框架下拉（应跟随启动设置）', () => {
  assert.doesNotMatch(client, /dnp-mm-backend-select/,
    '添加区不该再有「框架」下拉——顶部「推理框架」已是同一个概念')
})

test('添加区明确显示框架跟随启动设置', () => {
  assert.match(client, /dnp-add-backend-note/, '要有「框架跟随启动设置」的说明')
  assert.match(client, /框架跟随启动设置/, '说明文案要直白说清楚是跟随')
})

test('提交的 backend 来自当前启动框架，不是写死常量', () => {
  // 取 slot/add 调用里的 backend 值
  const i = client.indexOf("slot/add")
  assert.ok(i > 0, '要能找到 slot/add 调用')
  const seg = client.slice(i, i + 400)
  assert.match(seg, /backend:\s*draftBackend/, 'backend 要取 draftBackend（跟随启动设置）')
  assert.doesNotMatch(seg, /backend:\s*'llamacpp-vulkan'/,
    '不能再写死 llamacpp-vulkan——顶部切到 CUDA 后它会往错误框架加模型')
})

test('draftBackend 直接取当前框架 curBackend', () => {
  /**
   * 1.9.78：不再读 mmDraft.backend。
   *
   * 那个字段只在「添加成功」时被写成当时框架的值，用户之后切换框架时它不会更新，
   * 于是表单会把模型投到旧框架上（真机：切到 Strata 后仍往 llamacpp-cuda 加）。
   * 表单本来就没有框架选择器（1.9.24 起跟随启动设置），所以直接取 curBackend 才自洽。
   */
  assert.match(client, /const draftBackend = curBackend/, 'draftBackend 必须直接取当前启动框架')
  assert.doesNotMatch(client, /draftBackend\s*=\s*String\(mmDraft\.backend/, '不能再读可能过期的 mmDraft.backend')
})

test('mmDraft 初始 backend 为空（表示跟随，而不是默认 Vulkan）', () => {
  const m = client.match(/useState\(\{\s*endpoint:\s*'chat'[^}]*\}\)/)
  assert.ok(m, '要能找到 mmDraft 的初始值')
  assert.doesNotMatch(m[0], /backend:\s*'llamacpp-/,
    '初始 backend 不该写死某个 llama.cpp 后端')
})

test('删掉框架下拉后 addableBackends 残留已清理', () => {
  assert.doesNotMatch(client, /addableBackends/,
    'addableBackends 只服务于那个已删除的下拉，不该残留')
})
