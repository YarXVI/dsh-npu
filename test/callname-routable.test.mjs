/**
 * 调用名可路由性（1.9.23）
 *
 * 用户截图反馈：「对话明明是 chat 为什么变成了模型名」。
 *
 * 背景：
 *   - 「用于启动」建的主槽位从来没有 alias；
 *   - `modelIdsOf()` 只认 alias / 文件名 / 路径 / name，**不含 role**；
 *   - 所以如果把 role 名（"chat"）当成 callAs 显示出来，用户照着填
 *     `{"model":"chat"}` 会被 `_pickSlot` 判成 404。
 *
 * 因此有两条硬规则，这个测试把它们钉住：
 *   1. **绝不为了好看显示一个路由不到的名字**——callAs 只能取自真实可命中的 id；
 *   2. 想用用途名，就把它**写进 alias**（renameSlot 干这件事），而不是仅在 UI 上改标签。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

test('callAs 不得来自 role 兜底（role 不在 modelIdsOf 里，会 404）', () => {
  const src = read('index.js')
  // 取 /slots 里 callAs 那一行
  const m = src.match(/callAs:\s*([^\n]+)/)
  assert.ok(m, '要能找到 callAs 的赋值')
  const expr = m[1]
  assert.doesNotMatch(expr, /s\.role/,
    'callAs 不能取 s.role——role 名没被 modelIdsOf 广告，调用会 404')
  // 必须是真实可命中的来源
  assert.match(expr, /section|s\.alias|s\.name|s\.id/,
    'callAs 只能取自真实可命中的 id（router 段名 / alias / name / id）')
})

test('addSlot 默认 alias = role 名（新加的模型一律可用用途名调用）', () => {
  const src = read('index.js')
  const m = src.match(/const alias = aliasIn \|\| [^\n]+/)
  assert.ok(m, '要能找到 alias 默认值')
  assert.match(m[0], /\) \|\| role$/,
    '默认 alias 应为 role（旧版对 chat 特殊化成文件名，导致「对话」行显示模型名）')
  assert.doesNotMatch(m[0], /role === 'chat'/,
    '不该再对 chat 特殊处理成模型文件名')
})

test('改名接口存在且校验调用名格式', () => {
  const src = read('index.js')
  assert.match(src, /renameSlot:\s*async/, '要有 renameSlot 接口')
  // 调用名会进 INI 段名和 HTTP model 字段，必须收紧字符集
  assert.match(src, /\[A-Za-z0-9\._:-\]\{1,64\}/,
    '要限制调用名字符集与长度（INI 段名 + model 字段都不能有空白/方括号）')
  assert.match(src, /调用名不能为空/, '空调用名要被拒')
})

test('改名接口拒绝重名（router 段名冲突会导致路由歧义）', () => {
  const src = read('index.js')
  const body = src.slice(src.indexOf('renameSlot: async'))
  assert.match(body.slice(0, 2000), /已经有槽位在用/,
    '改名要查重，否则两个槽位同段名，router 行为未定义')
})

test('路由端点已注册 slot/rename', () => {
  const src = read('lib/panel-api.mjs')
  assert.match(src, /suffix: 'slot\/rename', key: 'renameSlot'/,
    'panel-api 要注册 slot/rename，否则前端调用 404')
})

test('前端：无别名的行给出改名入口，而不是假装它叫 chat', () => {
  const src = read('client.js')
  assert.match(src, /dnp-callrow-rename-/, '主槽位无别名时要有「改名」按钮')
  assert.match(src, /dnp-rename-input/, '要有改名输入框')
  assert.match(src, /slot\/rename/, '改名要真的调后端接口')
  // 不能用 role 名伪装 callAs
  assert.match(src, /hasAlias/, '要能区分「用户设的别名」与「仅文件名兜底」')
})

test('前端：/slots 返回 routeIds 与 hasAlias', () => {
  const src = read('index.js')
  assert.match(src, /routeIds:/, '要回传真实可命中的 id 列表，便于 UI 如实展示')
  assert.match(src, /hasAlias:/, '要回传「是否设了别名」，UI 据此决定是否提示改名')
})
