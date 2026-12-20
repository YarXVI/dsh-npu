/**
 * reasoning 模型的「空回答」陷阱 + 请求体改写规则（1.9.38）
 *
 * ## 实测发现（对端 192.168.1.3:47300，Ling-3.0-tiny-abliterated）
 *
 * 同一个问题、同一个模型，只改 max_tokens：
 *
 * | max_tokens | content | finish_reason | completion_tokens |
 * |---|---|---|---|
 * | 100 | **空** | length | 100（全进 reasoning_content） |
 * | 800 | 「你好吗」 | stop | 4 |
 *
 * 调用方按常规设 `max_tokens=100`，**永远拿不到回答**，
 * 而且 HTTP 200、没有任何错误码——看起来就是「模型坏了」。
 *
 * ## 为什么 1.9.30 的修复是死代码
 *
 * 1.9.30 加了 `enable_thinking:false` 注入，但条件写的是：
 *
 *     if (slot.think === false) { ... }
 *
 * 而 `think` 的默认值是 **true**。对端四个槽位全是 think=true，
 * 于是这段代码**一次都没执行过**——修复写了，但永远走不到。
 *
 * ## 1.9.38 的规则（三档优先级）
 *
 *   1. 调用方自己传了 `chat_template_kwargs.enable_thinking` → 尊重调用方
 *   2. 调用方传了顶层 `enable_thinking` → 搬进 kwargs（这个模型只认 kwargs）
 *   3. 都没传 → 默认补 `enable_thinking: false`
 *
 * 为什么默认 false：默认拿到**能用的回答**比默认拿到思考过程更重要。
 * 想要思考的人显式传 true，第 1 条保证了他的控制权。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const supPath = path.join(here, '..', 'lib', 'supervisor.mjs')
const sup = fs.readFileSync(supPath, 'utf8')

/**
 * 把 supervisor 里那段改写逻辑抽出来单独跑。
 *
 * 直接读源码做正则断言太脆（改个缩进就挂），而且验不出**行为**。
 * 这里用 Function 构造一个等价的改写器——但这样等于重写一遍逻辑，
 * 测的是「我抄的这段」而不是真实代码。
 *
 * 所以改用更实在的办法：从源码里截取那段 if 块，eval 成一个函数。
 * 这样断言的是**真实代码的行为**。
 */
function extractRewriteBlock() {
  const marker = '// 注意：这里对**所有** JSON 请求都做改写判断'
  const start = sup.indexOf(marker)
  assert.ok(start >= 0, '应能找到改写段（1.9.38 的注释标记）')
  // 从 marker 之后找 `if (payload && payload.length) {`
  const ifStart = sup.indexOf('if (payload && payload.length) {', start)
  assert.ok(ifStart >= 0, '应能找到 if (payload && payload.length)')

  // 配对括号
  let depth = 0
  let i = sup.indexOf('{', ifStart)
  const bodyStart = i
  for (; i < sup.length; i += 1) {
    if (sup[i] === '{') depth += 1
    else if (sup[i] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  assert.ok(depth === 0, '括号应配对')
  return sup.slice(ifStart, i + 1)
}

const block = extractRewriteBlock()

/** 用真实代码块跑一次改写，返回改写后的对象 */
function rewrite(input, slot) {
  const fn = new Function('payload', 'slot', `
    ${block}
    return payload
  `)
  const payload = Buffer.from(JSON.stringify(input), 'utf8')
  const out = fn(payload, slot)
  return JSON.parse(out.toString('utf8'))
}

test('实测场景：调用方没传 enable_thinking → 默认补 false', () => {
  /**
   * 这就是那个真实故障的入口：
   * 调用方只传 model + messages + max_tokens，其余什么都没说。
   * 修复前：原样转发 → 模型把 100 token 全花在思考上 → content 空。
   * 修复后：补上 enable_thinking:false → 直接给答案。
   */
  const out = rewrite(
    { model: 'x', messages: [{ role: 'user', content: '你好吗' }], max_tokens: 100 },
    { },
  )
  assert.equal(out.chat_template_kwargs?.enable_thinking, false,
    '调用方没表态时必须默认关闭思考，否则 content 会是空的')
  assert.equal(out.max_tokens, 100, '不能动调用方的 max_tokens')
  assert.deepEqual(out.messages, [{ role: 'user', content: '你好吗' }], '不能动 messages')
})

test('调用方在 kwargs 里显式传 true → 尊重，不覆盖', () => {
  /**
   * 这是最关键的一条：想用思考能力的调用方必须能表达。
   * 如果这里被覆盖成 false，我们就从「默认坏」变成了「永远不能思考」，
   * 那是用一个 bug 换另一个 bug。
   */
  const out = rewrite(
    { model: 'x', messages: [], chat_template_kwargs: { enable_thinking: true } },
    { },
  )
  assert.equal(out.chat_template_kwargs.enable_thinking, true, '调用方的显式意图必须保留')
})

test('调用方在 kwargs 里显式传 false → 保持 false', () => {
  const out = rewrite(
    { model: 'x', messages: [], chat_template_kwargs: { enable_thinking: false } },
    { },
  )
  assert.equal(out.chat_template_kwargs.enable_thinking, false)
})

test('调用方传顶层 enable_thinking → 搬进 chat_template_kwargs', () => {
  /**
   * 实测：这个模型**只认** chat_template_kwargs.enable_thinking。
   * 我直接给顶层传 false，reasoning 照样写了 100 token——顶层字段被忽略。
   *
   * 所以顶层写法要搬进去，否则调用方以为自己关掉了，实际没关。
   */
  const out = rewrite(
    { model: 'x', messages: [], enable_thinking: true },
    { },
  )
  assert.equal(out.chat_template_kwargs?.enable_thinking, true,
    '顶层 enable_thinking 必须搬进 kwargs，否则这个模型不认')
})

test('保留 kwargs 里的其它字段，只增不删', () => {
  const out = rewrite(
    { model: 'x', messages: [], chat_template_kwargs: { foo: 1, bar: 'baz' } },
    { },
  )
  assert.equal(out.chat_template_kwargs.foo, 1, '不能丢掉调用方的其它 kwargs')
  assert.equal(out.chat_template_kwargs.bar, 'baz')
  assert.equal(out.chat_template_kwargs.enable_thinking, false)
})

test('槽位显式 think=false 时，即使调用方传 true 也强制关闭', () => {
  /**
   * 槽位的 think=false 是**管理员意图**：「这个槽位就是不许思考」。
   * 优先级高于调用方，因为管理员配这个是为了省 token/避免空回答。
   */
  const out = rewrite(
    { model: 'x', messages: [], chat_template_kwargs: { enable_thinking: true } },
    { think: false },
  )
  assert.equal(out.chat_template_kwargs.enable_thinking, false,
    '槽位 think=false 的优先级高于调用方')
})

test('非 JSON 请求体原样转发，不抛错', () => {
  const fn = new Function('payload', 'slot', `${block}\nreturn payload`)
  const raw = Buffer.from('not json at all', 'utf8')
  const out = fn(raw, {})
  assert.equal(out.toString('utf8'), 'not json at all', '非 JSON 必须原样通过')
})

test('改写后 content-length 要同步（否则上游按旧长度读会截断）', () => {
  /**
   * 这不是假设——supervisor 里紧跟着就有一行同步 content-length。
   * 补了 enable_thinking 会让 body 变长，不同步会被截断。
   */
  assert.match(sup, /content-length.*payload\.length|payload\.length.*content-length/s,
    '改写后必须同步 content-length')
})
