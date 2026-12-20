/**
 * 1.9.56：解决「点开插件要等」——慢数据改成 stale-while-revalidate
 *
 * 用户报的问题：「每次点开插件都要等一段时间读取数据」。
 *
 * 实测出来的根因：
 *   ① `detectHardware()` 一次 **3.5 秒**（Windows 上一条很重的 CIM + PnP + 注册表
 *      PowerShell 脚本），而 `GET state` 是同步 await 它的；
 *   ② `probe.health()` 与 `svc.inspect()` **各自**跑一次 detectHardware ——
 *      同一件事做两遍；
 *   ③ state 里三个数据源是**串行 await**，总耗时 = 三者之和。
 *
 * 这组测试用**真实计时**验证修复有效，而不是只断言源码里有没有某行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createCached } from '../lib/cache.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 等 ms 毫秒 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('1.9.56 SWR：过期后 get({swr}) 立刻返回旧值，不等待 loader', async () => {
  let calls = 0
  const cache = createCached(async () => {
    calls += 1
    await sleep(200) // 模拟 3.5 秒那种慢加载
    return { n: calls }
  }, { ttlMs: 30, label: 'test' })

  // 第一次：必须等（没有旧值）
  const t0 = Date.now()
  const first = await cache.get()
  const firstMs = Date.now() - t0
  assert.equal(first.n, 1, '第一次应拿到第 1 次加载的结果')
  assert.ok(firstMs >= 180, '第一次没有旧值时必须同步等，实测 ' + firstMs + 'ms')

  await sleep(60) // 让它过期

  // 第二次：SWR 应立刻返回旧值
  const t1 = Date.now()
  const second = await cache.get({ swr: true })
  const secondMs = Date.now() - t1
  assert.equal(second.n, 1, 'SWR 应立即返回**旧**值')
  assert.ok(secondMs < 50, 'SWR 必须立刻返回（不阻塞），实测 ' + secondMs + 'ms')

  // 后台刷新应已启动，等它完成后缓存里必须是新值。
  // 注意：这里查 peek() 而不是再 get() —— TTL 只有 30ms，
  // 刷新完成后再 get() 又会过期、再触发一次加载，测不到「刷新结果已落缓存」这件事。
  await sleep(320)
  assert.equal(cache.peek() && cache.peek().n, 2, '后台刷新完成后应把新值落进缓存')
})

test('1.9.56 SWR：新鲜时不触发后台刷新（不浪费算力）', async () => {
  let calls = 0
  const cache = createCached(async () => { calls += 1; return { n: calls } }, { ttlMs: 10000, label: 'fresh' })
  await cache.get()
  await cache.get({ swr: true })
  await cache.get({ swr: true })
  await sleep(30)
  assert.equal(calls, 1, '新鲜期内不应重复加载，实测 calls=' + calls)
})

test('1.9.56 SWR：force 绕过 SWR，必须拿到真实新值', async () => {
  let calls = 0
  const cache = createCached(async () => { calls += 1; await sleep(20); return { n: calls } }, { ttlMs: 10000, label: 'force' })
  await cache.get()
  // 即使新鲜，force 也必须重新加载（用户点「重新探测」的场景）
  const r = await cache.get({ force: true })
  assert.equal(r.n, 2, 'force 必须重新加载')
})

test('1.9.56 stale()：保留旧值但标过期，返回后后台刷新', async () => {
  let calls = 0
  const cache = createCached(async () => { calls += 1; await sleep(60); return { n: calls } }, { ttlMs: 60000, label: 'stale' })
  await cache.get()
  assert.equal(cache.isFresh(), true)

  cache.stale()
  assert.equal(cache.isFresh(), false, 'stale() 之后应视为过期')
  assert.deepEqual(cache.peek(), { n: 1 }, 'stale() 必须**保留**旧值（与 invalidate 不同）')

  // 关键：stale 之后 get({swr:true}) 仍应立刻返回旧值
  const t0 = Date.now()
  const r = await cache.get({ swr: true })
  const ms = Date.now() - t0
  assert.equal(r.n, 1, '应立刻返回旧值')
  assert.ok(ms < 40, 'stale 后也必须不阻塞，实测 ' + ms + 'ms')
})

test('1.9.56 invalidate() 语义不变：丢弃旧值，下次必须重新加载', async () => {
  let calls = 0
  const cache = createCached(async () => { calls += 1; return { n: calls } }, { ttlMs: 60000, label: 'inv' })
  await cache.get()
  cache.invalidate()
  assert.equal(cache.peek(), undefined, 'invalidate 必须真的丢弃值（契约不变）')
  const r = await cache.get()
  assert.equal(r.n, 2, 'invalidate 后必须重新加载')
})

test('1.9.56 后台刷新失败不产生未处理 rejection，旧值继续可用', async () => {
  let calls = 0
  const cache = createCached(async () => {
    calls += 1
    if (calls > 1) throw new Error('boom')
    return { n: 1 }
  }, { ttlMs: 10, label: 'fail' })
  await cache.get()
  await sleep(20)
  const r = await cache.get({ swr: true })
  assert.deepEqual(r, { n: 1 }, '后台失败时仍应返回旧值')
  await sleep(60)
  // 走到这里没有未捕获异常就说明 catch 生效了
  assert.equal(cache.peek() && cache.peek().n, 1, '失败的刷新不能覆盖旧值')
})

test('1.9.56 索引：state 走 slowStateFor（SWR），不再串行 await 三个数据源', () => {
  // 1.9.78：state 现在是 `const [slow, strataSnap] = await Promise.all([slowStateFor(), strataProbe()])`
  // —— slowStateFor 仍是唯一入口，Strata 探测与它并行（串行会多等 1.2 秒）。
  assert.match(src, /slowStateFor\(\)/, 'state 应使用 slowStateFor')
  // 数据源必须并行（Promise.all），不能串行
  assert.match(src, /const \[models, health, backends\] = await Promise\.all\(\[/,
    '三个数据源应并行获取（串行会让耗时变成三者之和）')
  assert.match(src, /const \[slow, strataSnap\] = await Promise\.all\(\[/,
    'Strata 探测也要与慢数据并行')
  // 串行写法不能留着
  assert.doesNotMatch(src, /const models = await modelsSnapshot\(\)\n\s*const health = await probe\.health\(\)/,
    '不应残留串行 await 写法')
})

test('1.9.56 索引：probe 复用 svc 的硬件探测（同一件事不做两遍）', () => {
  assert.match(src, /detect: \(\) => svc\.hardware\(\)/,
    'probe 应注入 svc.hardware，避免第二条 PowerShell')
})

test('1.9.56 索引：插件加载即预热（用户点开时缓存已是热的）', () => {
  assert.match(src, /const warmStateInBackground = \(\) => \{[\s\S]{0,400}?setTimeout/, 
    '预热必须 setTimeout 推迟，不能同步 await 拖慢 DSH 启动')
  assert.match(src, /warmStateInBackground\(\)/, '挂载面板路由后应调用预热')
})

test('1.9.56 索引：invalidateRuntimeCache 标脏并立刻后台重算', () => {
  assert.match(src, /slowState\.dirty = true/, '失效时应把慢数据标脏')
  assert.match(src, /if \(slowState\.at\) refreshSlowStateInBackground\(\)/,
    '已经有值时立刻后台重算（用后台提前算换掉前台阻塞）')
})

test('1.9.56 客户端：加载提示不再宣称「首次约 2–4 秒」', () => {
  /**
   * 预热 + SWR 之后，绝大多数情况下用户根本看不到这条提示；
   * 仍保留旧文案会让人以为「这插件就是慢」。
   */
  assert.doesNotMatch(client, /首次约 2–4 秒/, '旧文案应更新')
})