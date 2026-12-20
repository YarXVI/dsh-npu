/**
 * 统一 /v1 入口，取消端点分类（1.9.32）
 *
 * 用户要求：
 *
 *   「取消调用名分类，所有模型统一都在 /v1 下面，能避免很多调用错误的经常，
 *     毕竟 openai 兼容格式基本都是 /v1 为止」
 *
 * 这个判断是对的。OpenAI 兼容客户端只认两件事：
 *   base_url   → 到 /v1 为止
 *   model      → 具体哪个模型
 *
 * 至于打到 `/v1/chat/completions` 还是 `/v1/embeddings`，
 * 是客户端按自己的 API 规范决定的，用户配模型时**不需要**关心。
 *
 * 原设计把用途按端点分三档（chat / embeddings / audio），
 * 添加模型要先选端点再选用途。这层分类带来的实际后果是：
 *   - 用户要理解「这个模型属于哪个端点」才能正确添加；
 *   - 最容易犯的错就是把 embedding 模型配到 chat 端点，
 *     然后拿到一堆 501 / 空字符串，还查不出原因。
 *
 * 所以 1.9.32 删掉这层分类：
 *   - UI 上只剩一个统一入口 `/v1`；
 *   - 用途变成扁平下拉，6 个选项一次列完；
 *   - 插件指引只给 base_url + model，不再逐个写完整路径。
 *
 * 底层转发逻辑不变（因为 llama.cpp 的端点路径是它自己定的，
 * 改不了也不需要改），变的只是「用户需要关心什么」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('统一入口：只暴露 /v1，不暴露具体端点路径给用户', () => {
  const src = read('client.js')
  assert.match(src, /const API_BASE_PATH = '\/v1'/, '要有统一入口常量')

  // base_url 展示必须用它
  const i = src.indexOf("'data-testid': 'dnp-mm-base-url'")
  assert.ok(i > 0, '添加区要展示统一入口')
  const block = src.slice(i, i + 400)
  assert.match(block, /API_BASE_PATH/, '统一入口要用常量，不能硬编码')
  assert.match(block, /dnp-mm-base/, '要有对应样式类')
})

test('用途是扁平列表，不再按端点分组', () => {
  const src = read('client.js')
  const i = src.indexOf('const ROLES = [')
  assert.ok(i > 0, '要有扁平 ROLES 列表')
  const end = src.indexOf('\n      ]', i)
  const block = src.slice(i, end > 0 ? end : i + 500)

  // 六个用途全在同一个列表里
  for (const [id, label] of [
    ['chat', '工具对话'],
    ['translate', '文本翻译'],
    ['vision', '多模态识别'],
    ['organize', '文本整理'],
    ['memory', '向量检索'],
    ['stt', '语音转写'],
  ]) {
    assert.match(block, new RegExp(`id: '${id}'`), `要有 ${id} 用途`)
    assert.match(block, new RegExp(`label: '${label}'`), `${id} 的显示名应是「${label}」`)
  }
})

test('删除分类后，端点映射逻辑仍在（内部要正确）', () => {
  const src = read('client.js')
  /**
   * 删的是 **UI 分类**，不是内部映射。
   * 如果连 endpointOfRole 一起删了，organize/memory/stt 会被错当成 chat
   * 打到 /v1/chat/completions 去——那才是真正的功能退化。
   */
  const i = src.indexOf('const endpointOfRole')
  assert.ok(i > 0, '内部端点映射必须保留')
  const body = src.slice(i, i + 500)
  assert.match(body, /if \(r === 'stt'\) return 'audio'/, 'stt → audio')
  assert.match(body, /r === 'memory' \|\| r === 'organize'/, 'memory/organize → embeddings')
  assert.match(body, /return 'chat'/, '默认 chat')
})

test('旧的三档 tabs 已彻底清除', () => {
  const src = read('client.js')
  assert.doesNotMatch(src, /dnp-endpoint-tab-/, '不该再有端点 tab 的 testid')
  assert.doesNotMatch(src, /const ENDPOINTS = \[/, '不该再有 ENDPOINTS 数组')
  assert.doesNotMatch(src, /ROLE_BY_ENDPOINT/, '不该再有按端点分组的用途表')
  assert.doesNotMatch(src, /roleOpts/, '不该再有用途分组变量')
})

test('插件指引只给 base_url + model', () => {
  const src = read('client.js')
  const i = src.indexOf("'data-testid': 'dnp-plugin-hint'")
  assert.ok(i > 0)
  const block = src.slice(i, i + 2500)
  assert.match(block, /dnp-plugin-base/, '要展示统一 base 地址')
  // 不该再逐个模型写端点路径
  assert.doesNotMatch(block, /'POST ' \+ ep\.path/, '不该逐个写完整端点路径')
})

test('CSS：旧 tabs 样式已删，新入口样式存在', () => {
  /**
   * 1.9.34 修：**不能读源码树里的 toolkit.css**。
   *
   * 原来的写法是 read('../npu-ui-v2/dnp-harness/src/toolkit.css')——
   * 那是开发机的兄弟目录，部署到 `D:\DSHQK\dsh-npu` 后不存在。
   * 结果：本机 680/680 全绿，部署环境 ENOENT 挂掉。
   *
   * 这正是「只在开发机测」漏掉的那类问题。CSS 在构建时已经内联进
   * client.js（build-client.mjs 会把它拼进去），所以直接读产物即可——
   * 在哪儿都能跑，且验的是**真正部署出去的东西**。
   */
  const css = read('client.js')
  assert.doesNotMatch(css, /\.dnp-endpoint-tab\b/, '旧 tabs 样式要删掉')
  assert.match(css, /\.dnp-mm-base\b/, '新的统一入口样式要在')

  /**
   * build 脚本对真正的 `!important` **声明**报错，但注释里可以提到它
   * （源码的文件头注释正好在讲「不写 !important」的原则）。
   *
   * 所以先剥掉所有注释再检查，而不是逐行猜哪行是注释——
   * 逐行判断很容易漏掉 `  * xxx`（带缩进）或行尾注释。
   */
  const noComments = css
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/(^|[^:])\/\/.*$/gm, '$1') // 行注释（排除 http:// 里的 //）
  assert.doesNotMatch(noComments, /!\s*important\s*;?/, 'CSS 声明里不许用 !important')

  /**
   * 反引号检查：**只在 CSS 区段内做，不能扫整个 client.js**。
   *
   * 为什么：client.js 是 JS 文件，JS 注释里出现反引号完全合法
   * （源码里有 17 处文档注释在用 `xxx` 标代码）。原来这条断言扫全文，
   * 每次都误报——属于测试写错，不是代码有问题。
   *
   * 真正要防的是「CSS 注释里的反引号」：CSS 会被内联进
   * String.raw`...` 模板字符串，里面的反引号会提前闭合模板，导致 SyntaxError。
   * 所以只取 PANEL_CSS 那一段来检查。
   */
  const cssStart = css.indexOf('const PANEL_CSS = String.raw`')
  assert.ok(cssStart > 0, '要能找到内联的 PANEL_CSS')
  // 取到模板字符串结束的反引号为止
  const cssEnd = css.indexOf('`', cssStart + 'const PANEL_CSS = String.raw`'.length)
  assert.ok(cssEnd > cssStart, '要能找到 PANEL_CSS 的结束反引号')
  const cssBody = css.slice(cssStart, cssEnd)

  const badComment = cssBody.split('\n').filter((ln) => {
    const t = ln.trim()
    return (t.startsWith('/*') || t.startsWith('*')) && t.includes('`')
  })
  assert.equal(badComment.length, 0,
    'CSS 注释里不能出现反引号（会提前闭合模板字符串）：' + badComment.join(' | '))
})
