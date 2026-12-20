/**
 * 地址拼接不能重复（1.9.34）
 *
 * 用户截图打脸：
 *
 *     地址： http://http://192.168.1.3:47300/v1/v1
 *
 * 两个 `http://`、两个 `/v1`。
 *
 * 根因：后端 `get frontURL()` 返回的**已经是完整 URL**：
 *
 *     return `http://${authority}:${port}/v1`
 *
 * 但 1.9.32 我误以为它只是 `host:port`，写成：
 *
 *     'http://' + front + API_BASE_PATH
 *
 * 于是协议和 /v1 各被拼了两遍。
 *
 * 最讽刺的是：**同一个文件里早就有反证**。L1717 那段代码在主动剥离：
 *
 *     rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
 *
 * 需要剥离说明它带这些东西。我当时没看懂。
 *
 * 教训：**当一个值既被「剥离」又被「拼装」使用时，必须先确认它的真实格式。**
 * 反向证据（谁在剥离它）比正向直觉（我以为它是什么）可靠得多。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('后端 frontURL 返回完整 URL（协议 + 端口 + /v1）', () => {
  const src = read('lib/supervisor.mjs')
  const i = src.indexOf('get frontURL()')
  assert.ok(i > 0, '要能找到 frontURL')
  const body = src.slice(i, i + 700)
  /**
   * 这是事实基准：前端一切展示都必须以它为准。
   * 它带 `http://` 也带 `/v1`。
   */
  assert.match(body, /http:\/\/\$\{authority\}:\$\{port\}\/v1/, 'frontURL 必须返回完整 URL')
})

test('插件指引：直接显示 front，不拼前缀后缀', () => {
  const src = read('client.js')
  const i = src.indexOf("'data-testid': 'dnp-plugin-base'")
  assert.ok(i > 0, '要能找到插件指引的 base 行')
  /**
   * 定位到真正的渲染调用（跳过中间的大段注释）。
   * 用 `h('code', null,` 作为锚点，避免被注释里的示例代码误伤。
   */
  const j = src.indexOf("h('code', null,", i)
  assert.ok(j > i, '要能找到渲染 code 元素')
  const line = src.slice(j, src.indexOf('\n', j))

  /**
   * 关键断言：不能出现任何拼接。
   * 特别是 `'http://' + front` 和 `front + API_BASE_PATH` 这两种。
   */
  assert.doesNotMatch(line, /'http:\/\/'\s*\+/, '不能自己拼协议（front 已含协议）')
  assert.doesNotMatch(line, /\+\s*API_BASE_PATH/, '不能自己拼 /v1（front 已含 /v1）')
  assert.match(line, /front/, '要直接用 front 的值')
})

test('行为：不该产生 /v1/v1 或 http://http://', () => {
  /**
   * 复刻真实数据验证拼接结果。
   * frontURL 的真实形态（对端截图里的值）：
   */
  const front = 'http://192.168.1.3:47300/v1'

  // 错误写法（1.9.32）
  const wrong = 'http://' + front + '/v1'
  assert.equal(wrong, 'http://http://192.168.1.3:47300/v1/v1', '复刻用户截图里的 bug')
  assert.match(wrong, /\/v1\/v1/, '确实是双 /v1')
  assert.match(wrong, /http:\/\/http:\/\//, '确实是双协议')

  // 正确写法（1.9.34）：直接用
  const right = front
  assert.equal(right, 'http://192.168.1.3:47300/v1')
  assert.doesNotMatch(right, /\/v1\/v1/)
  assert.doesNotMatch(right, /http:\/\/http:\/\//)

  /**
   * 反向验证：这个值确实需要被「剥离」才能拿到裸 host，
   * 说明它本身是完整的——这正是 1.9.32 时被忽略的反证。
   */
  const bareHost = front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
  assert.equal(bareHost, '192.168.1.3:47300', '剥离后才是裸 host')
})

test('前端展示端口时仍在正确剥离（既有逻辑未破坏）', () => {
  const src = read('client.js')
  /**
   * 这处逻辑是对的：面板要显示「端口 47300」，所以必须从完整 URL 里剥出来。
   * 如果哪天有人"顺手统一"把剥离也去掉，端口就会显示成
   * `端口 http://192.168.1.3:47300/v1`。
   *
   * 注意直接用字面量匹配（不要手写正则转义，容易把自己写错——
   * 这条测试第一版就是这么挂的）。
   */
  const stripLine = src
    .split('\n')
    .find((ln) => ln.includes('rt.front.replace'))
  assert.ok(stripLine, '要能找到端口展示处的剥离逻辑')
  assert.ok(stripLine.includes('replace(/^https?:\\/\\//'), '要剥掉 http(s):// 协议')
  assert.ok(stripLine.includes('replace(/\\/v1$/'), '要剥掉末尾 /v1')
})
