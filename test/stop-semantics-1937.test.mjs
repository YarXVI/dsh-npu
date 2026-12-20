/**
 * 「停止推理」与「按需启动」语义分离（1.9.37）
 *
 * ## 对端实际遇到的问题
 *
 * 对端 DSH 重启后，所有模型调用一律返回：
 *
 *     503 {"error":{"message":"runtime stopped"}}
 *
 * 查配置发现 `runtimeEnabled = False`。而这个字段是**持久化**的，
 * 于是插件永远不会再启动推理。
 *
 * 面板上只有一行小字「按需启动：已关闭」，用户根本不知道
 * 自己为什么调不了模型，也不知道该去哪里恢复。
 *
 * ## 根因：两个不同的东西被合并成一个开关
 *
 * - **停止推理**：把当前跑着的进程停掉，释放显存。这是**一次操作**。
 * - **按需启动**：允不允许后续请求自动拉起进程。这是**一个策略**。
 *
 * `stop()` 同时做了这两件事：
 *
 *     store.save({ runtimeEnabled: false })   ← 把策略也关掉了
 *
 * 结果：用户只想「先停一下，腾出显存」，却顺手把整个推理能力
 * 持久化关闭了。重启后依然关着，且没有明显的恢复入口。
 *
 * ## 修复原则
 *
 * 停止只停进程，`runtimeEnabled` 保持原值。用户真想要「彻底关掉
 * 自动拉起」时，用单独的开关（面板上的「按需启动」），语义明确。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'lib', 'inference.mjs'), 'utf8')

/** 取出 stop() 函数体（从 `async function stop` 到下一个顶层函数） */
function stopBody() {
  const start = src.indexOf('async function stop')
  assert.ok(start >= 0, 'inference.mjs 里应有 stop()')
  // 找下一个同级 `async function` 或 `function`
  const rest = src.slice(start + 10)
  const m = rest.match(/\n {2}(?:async )?function /)
  const end = m ? start + 10 + m.index : src.length
  return src.slice(start, end)
}

test('stop() 不应把 runtimeEnabled 持久化为 false', () => {
  const body = stopBody()
  assert.doesNotMatch(
    body,
    /store\.save\(\s*\{\s*runtimeEnabled:\s*false\s*\}\s*\)/,
    '停止推理不该关掉「按需启动」策略——它是两个不同的东西。'
    + '对端就是因为这个，重启后永远 503 runtime stopped。',
  )
})

test('stop() 仍要真的停掉进程', () => {
  const body = stopBody()
  assert.match(body, /killAll\(\)/, '停止推理必须真的回收进程，否则显存不释放')
})

test('stop() 不应把 supervisor 的 runtimeEnabled 置 false', () => {
  const body = stopBody()
  assert.doesNotMatch(
    body,
    /supervisor\.opts\.runtimeEnabled\s*=\s*false/,
    '同理：运行期也不该把自动拉起策略关掉',
  )
})

test('「按需启动」必须是独立可写的配置字段', () => {
  const s = fs.readFileSync(path.join(here, '..', 'lib', 'inference.mjs'), 'utf8')
  // configure() 的 allowed 字段里要有 runtimeEnabled，用户才能单独改
  const m = s.match(/const allowed = new Set\(\[([\s\S]*?)\]\)/)
  assert.ok(m, 'configure() 应有 allowed 白名单')
  assert.match(m[1], /'runtimeEnabled'/, 'runtimeEnabled 必须能单独配置')
})

test('503 runtime stopped 的报错要能自解释', () => {
  const sup = fs.readFileSync(path.join(here, '..', 'lib', 'supervisor.mjs'), 'utf8')
  /**
   * 用户看到 `runtime stopped` 这四个字完全不知道该怎么办。
   * 报错应该说明：这是「按需启动」被关掉了，以及怎么恢复。
   */
  const m = sup.match(/statusError\(503,\s*'runtime stopped'\s*\)/)
  if (m) {
    assert.fail(
      '报错文案太干：「runtime stopped」没告诉用户原因和恢复方式。'
      + '对端就是卡在这里——只看到 503，不知道是自己关过「按需启动」。',
    )
  }
  // 修好后的形式：包含可执行的指引
  assert.match(sup, /按需启动/, '报错里应提到「按需启动」这个用户能看懂的开关名')
})

test('必须有 runtime/start 入口（否则关掉就再也开不回来）', async () => {
  const { ROUTES } = await import('../lib/panel-api.mjs')
  const suffixes = ROUTES.map((r) => r.suffix)
  assert.ok(suffixes.includes('runtime/stop'), 'stop 应在路由表里')
  /**
   * 这条是防止「只有 stop 没有 start」的缺陷复发。
   * 一个能被关掉的开关，必须也能被打开，否则就是个单向门。
   */
  assert.ok(suffixes.includes('runtime/start'),
    '有 runtime/stop 就必须有 runtime/start——'
    + '否则 runtimeEnabled 一旦为 false 就再无入口恢复（对端就卡死在这）')
})

test('inference 导出 start，且它会把 runtimeEnabled 打开', () => {
  const s = fs.readFileSync(path.join(here, '..', 'lib', 'inference.mjs'), 'utf8')
  assert.match(s, /async function start\(/, '应定义 start()')
  assert.match(s, /return \{[^}]*\bstart\b/, 'start 应被导出')
  const body = s.slice(s.indexOf('async function start'))
  assert.match(body.slice(0, 1200), /runtimeEnabled:\s*true|opts\.runtimeEnabled\s*=\s*true/,
    'start() 必须真的把策略打开')
})
