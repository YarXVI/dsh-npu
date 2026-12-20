/**
 * 用途命名与端点归属（1.9.27）
 *
 * 用户原话：「分别是 工具对话、文本翻译、向量检索、多模态识别，
 * 整理和向量默认都是 embeddings」。
 *
 * 这个测试钉两件事：
 *   1. 四个用途的显示名；
 *   2. **端点归属**——「文本整理」和「向量检索」都在 embeddings，
 *      不再有一个藏在 chat 里。
 *
 * 为什么这条值得测：`role` 本身只是个标签（后端只存不改，不参与路由），
 * 但 `endpointOfRole()` 决定了界面上把哪一行归到哪个端点、插件指引里
 * 显示哪个 path。归属错了，用户会拿 /v1/chat/completions 去调一个
 * 本该走 /v1/embeddings 的模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

test('四个用途的显示名符合用户指定', () => {
  const src = read('client.js')
  for (const label of ['工具对话', '文本翻译', '向量检索', '多模态识别']) {
    assert.match(src, new RegExp(label), `要有用途「${label}」`)
  }
})

test('旧叫法已清除（对话/翻译/识图 不再作为用途名出现）', () => {
  const src = read('client.js')
  // 只检查用途定义里的 label，不管正文描述
  assert.doesNotMatch(src, /\{ id: 'chat', label: '对话' \}/, '「对话」应改名「工具对话」')
  assert.doesNotMatch(src, /\{ id: 'translate', label: '翻译' \}/, '「翻译」应改名「文本翻译」')
  assert.doesNotMatch(src, /\{ id: 'vision', label: '识图' \}/, '「识图」应改名「多模态识别」')
})

/**
 * 1.9.32 改：UI 上不再按端点分三档（用户要求「取消调用名分类，统一 /v1」）。
 *
 * 原来的两条测试断言 `ROLE_BY_ENDPOINT` 的分组结构和 `ENDPOINTS` 数组，
 * 那两个结构已经删掉了。但**它们想保证的事情仍然要保证**：
 *
 *   1. 「文本整理」这个用途不能被当成 chat 用途（它走 embeddings 端点）；
 *   2. 用途到端点的映射要正确（chat / embeddings / audio 三条）。
 *
 * 所以测试改成断言**新的实现方式**：扁平 ROLES 列表 + endpointOfRole 映射，
 * 而不是把测试删掉——语义没变，只是承载它的数据结构变了。
 */
test('文本整理属于扁平用途列表，且映射到 embeddings 端点', () => {
  const src = read('client.js')

  // 1.9.32：用途改成扁平列表（不再分组）
  const rolesStart = src.indexOf('const ROLES = [')
  assert.ok(rolesStart > 0, '要有扁平的 ROLES 用途列表')
  const rolesEnd = src.indexOf(']', rolesStart)
  const rolesBlock = src.slice(rolesStart, rolesEnd)
  assert.match(rolesBlock, /id: 'organize'/, '文本整理必须在用途列表里')
  assert.match(rolesBlock, /id: 'memory'/, '向量检索必须在用途列表里')
  assert.match(rolesBlock, /id: 'chat'/, '工具对话必须在用途列表里')

  // 关键语义：organize 必须映射到 embeddings，不能被当成 chat
  const i = src.indexOf('const endpointOfRole')
  assert.ok(i > 0, '要有 endpointOfRole 映射')
  const body = src.slice(i, i + 500)
  assert.match(body, /r === 'organize'/, 'endpointOfRole 要显式处理 organize')
  assert.match(body, /return 'embeddings'/, 'organize 要返回 embeddings')
})

test('端点点映射正确（chat / embeddings / audio 三条都在）', () => {
  const src = read('client.js')

  /**
   * 1.9.32：`ENDPOINTS` 数组已删除，现在只保留一个统一入口常量 `API_BASE_PATH`。
   * 端点路径不再展示给用户（用户要求「统一 /v1」），但内部映射不能丢——
   * 否则 organize/memory/stt 会被错当成 chat 打过去。
   */
  assert.match(src, /const API_BASE_PATH = '\/v1'/, '要有统一的 /v1 入口常量')

  const i = src.indexOf('const endpointOfRole')
  assert.ok(i > 0)
  const body = src.slice(i, i + 500)
  // 三条分支都要在
  assert.match(body, /'stt'/, 'stt 要走 audio')
  assert.match(body, /'memory'/, 'memory 要走 embeddings')
  assert.match(body, /'organize'/, 'organize 要走 embeddings')
  assert.match(body, /return 'audio'/, 'stt 分支要返回 audio')
  assert.match(body, /return 'embeddings'/, 'memory/organize 分支要返回 embeddings')
  assert.match(body, /return 'chat'/, '默认返回 chat')
})

test('1.9.32：界面不再出现三档端点 tabs', () => {
  const src = read('client.js')
  /**
   * 用户明确要求取消这层分类。这颗按钮组如果还在，
   * 说明旧结构没清干净——用户会继续被引导去区分端点。
   */
  assert.doesNotMatch(src, /dnp-endpoint-tab-/, '不该再有按端点分档的 tab 按钮')
  assert.doesNotMatch(src, /const ENDPOINTS = \[/, '不该再有 ENDPOINTS 数组')
  assert.doesNotMatch(src, /ROLE_BY_ENDPOINT/, '不该再有按端点分组的用途表')
  // 取而代之：统一入口
  assert.match(src, /dnp-mm-base-url/, '要有统一入口展示')
})

test('1.9.32：插件指引只给 base_url + model，不再逐个写端点路径', () => {
  const src = read('client.js')
  /**
   * 注意定位：`dnp-plugin-hint` 先出现在 **CSS** 里（`.dnp-plugin-hint {`），
   * 直接 indexOf 会拿到样式块，断言就永远找不到 JSX 里的内容（假失败）。
   * 这里用 `data-testid` 定位真正的渲染代码。
   */
  const i = src.indexOf("'data-testid': 'dnp-plugin-hint'")
  assert.ok(i > 0, '要能找到插件指引的渲染代码')
  const block = src.slice(i, i + 2500)
  assert.match(block, /dnp-plugin-base/, '要展示统一 base 地址')
  assert.match(block, /API_BASE_PATH/, 'base 地址要复用 /v1 常量')
  /**
   * 关键：不该再对每个模型写「POST /v1/xxx/yyy」——
   * 那正是引导用户去关心端点的源头。
   */
  assert.doesNotMatch(block, /'POST ' \+ ep\.path/, '不该再逐个展示端点路径')
})
