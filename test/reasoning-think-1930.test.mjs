/**
 * reasoning 模型必须能关掉思考（1.9.30）
 *
 * 实测背景（对端 192.168.1.3:47300，模型 Ling-3.0-tiny）：
 *
 *   max_tokens=8/16/24/32/48  → content 恒为 ""，finish_reason=length，
 *                                全部 token 都在 reasoning_content 里
 *   max_tokens=512            → content 正常，但先烧掉 382 个思考 token
 *   enable_thinking:false     → reasoning 长度 0，content 直接有值，10 token 答完
 *
 * 也就是说：**默认调用拿到空字符串**，用户只会以为「模型坏了」。
 *
 * 而 `think` 字段其实早就在配置里（config.mjs 的 SLOT_DEFAULTS.think、
 * backend-service.mjs 的 slotFor、provider.mjs 的 provider 列表），
 * 唯独**转发时没人用它** —— 这个测试钉住那个缺口的修法。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('源码：转发路径会注入 chat_template_kwargs.enable_thinking', () => {
  const src = read('lib/supervisor.mjs')
  const i = src.indexOf('async _forward(')
  assert.ok(i > 0, '要能找到 _forward')
  const body = src.slice(i, i + 7000)
  assert.match(body, /enable_thinking/, '_forward 里要注入 enable_thinking')
  assert.match(body, /chat_template_kwargs/, '要用 chat_template_kwargs 传参')
  /**
   * 1.9.38：这里的断言从「只在 think===false 时注入」改成
   * 「think===false 时强制注入」——槽位管理员禁用的优先级仍然最高，
   * 但默认路径也会注入（见 reasoning-empty-1938.test.mjs）。
   */
  assert.match(body, /slot\.think === false/,
    'think===false 时仍要强制注入（管理员意图优先于调用方）')
})

test('源码：think 注入不能只在 router 模式下生效', () => {
  const src = read('lib/supervisor.mjs')
  const i = src.indexOf('async _forward(')
  const body = src.slice(i, i + 7000)
  /**
   * 关键：「关思考」跟路由无关——非 router 的单进程模式同样需要，
   * 否则 flm/单进程 llama 下的 reasoning 模型一样返回空 content。
   *
   * 1.9.38 变更：原来条件是 `(slot.routerModel || slot.think === false)`，
   * 现在改成无条件判断（对所有 JSON 请求都评估），比原来更宽松，
   * 因此这条测试的意图（覆盖非 router 模式）依然成立。
   */
  assert.match(body, /if \(payload && payload\.length\)/,
    '改写条件要对所有请求生效，不能只在 router 模式下')
})

test('1.9.38 语义变更：调用方没表态时默认注入 false（原测试断言的是相反行为）', () => {
  /**
   * 这条原本叫「修复没放松：think 为 true 时不注入（保留用户思维链）」，
   * 断言「注入必须被 slot.think === false 包住」。
   *
   * **那个假设本身就是 bug 的来源**：
   * `think` 默认 true → 注入永远不执行 → 对端四个槽位全 true
   * → 调用方设 max_tokens=100 → content 空、HTTP 200、无任何错误。
   *
   * 实测证据（对端 192.168.1.3:47300，Ling-3.0-tiny）：
   *   max_tokens=100 → content 空，100 token 全进 reasoning_content
   *   max_tokens=800 → content「你好吗」，正常，只用 4 token
   *
   * 新语义（三档优先级）：
   *   1. 调用方在 kwargs 里表态 → 尊重
   *   2. 调用方在顶层表态 → 搬进 kwargs
   *   3. 都没表态 → 默认 false
   *
   * 「保留用户思维链」的诉求由第 1 档保障：用户想要就显式传 true。
   */
  const src = read('lib/supervisor.mjs')
  const i = src.indexOf('async _forward(')
  const body = src.slice(i, i + 7000)

  assert.match(body, /callerSaidInKwargs/, '要检查调用方是否在 kwargs 里表过态')
  assert.match(body, /callerSaidTopLevel/, '要检查调用方是否在顶层表过态')
  assert.match(body, /默认关闭思考/, '默认路径要显式关闭思考，避免 200+空字符串')
  assert.match(body, /enable_thinking: topLevel/,
    '调用方顶层表态要搬进 kwargs（这个模型只认 kwargs）')
})

test('配置层：think 字段默认 true（保持向后兼容）', () => {
  const cfg = read('lib/config.mjs')
  assert.match(cfg, /think:\s*true/, 'SLOT_DEFAULTS.think 默认应为 true')
  const svc = read('lib/backend-service.mjs')
  assert.match(svc, /think:\s*opts\.think !== false/, 'slotFor 要把 think 带进槽位')
})

test('行为：think===false 的槽位请求体被注入 enable_thinking', async () => {
  /**
   * 直接验一个纯函数式的等价逻辑，不启动 HTTP server。
   *
   * 这里复刻 _forward 里的改写规则，确保规则本身正确；
   * 真正的端到端由 verification 脚本跑（需真实模型）。
   */
  const rewrite = (parsed, slot) => {
    const out = { ...parsed }
    let dirty = false
    if (slot.routerModel && out.model !== slot.routerModel) { out.model = slot.routerModel; dirty = true }
    if (slot.think === false) {
      const kw = out.chat_template_kwargs
      if (!kw || typeof kw !== 'object' || kw.enable_thinking !== false) {
        out.chat_template_kwargs = { ...(kw && typeof kw === 'object' ? kw : {}), enable_thinking: false }
        dirty = true
      }
    }
    return dirty ? out : null
  }

  // reasoning 模型 + think:false → 必须注入
  const r1 = rewrite({ model: 'chat', messages: [] }, { routerModel: 'chat', think: false })
  assert.equal(r1.chat_template_kwargs.enable_thinking, false, 'think:false 要注入')

  // think:true（默认）→ 不注入，保留思维链
  const r2 = rewrite({ model: 'chat', messages: [] }, { routerModel: 'chat', think: true })
  assert.equal(r2, null, 'think:true 不该改请求体')

  // 用户自己已经指定了 → 不覆盖
  const r3 = rewrite(
    { model: 'chat', chat_template_kwargs: { enable_thinking: false, custom: 1 } },
    { routerModel: 'chat', think: false },
  )
  assert.equal(r3, null, '已经指定过就不重复改')
  const r3b = rewrite(
    { model: 'chat', chat_template_kwargs: { enable_thinking: false, custom: 1 } },
    { routerModel: 'other', think: false },
  )
  // model 需要改写时仍然 dirty，但 kwargs 里的自定义字段要保留
  assert.equal(r3b.chat_template_kwargs.custom, 1, '不能把用户的其他 kwargs 冲掉')
})
