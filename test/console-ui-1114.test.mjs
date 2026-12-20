/**
 * 1.9.114：启动页「实时遥测」控制台的契约回归。
 *
 * 这块新 UI 有三个容易悄悄坏掉的地方，逐条钉死：
 *
 *   ① **面板不得自己起第二个轮询器**。
 *      负载采样是单例存储，由侧边栏图标负责起/停；面板只做被动订阅。
 *      一旦面板自己 setInterval / addEventListener，面板原有的 3 秒轮询会被顶掉，
 *      「页面隐藏不轮询」那条回归会当场变红（这正是开发时真实踩到的坑）。
 *
 *   ② **没有数据时必须显示「—」，不许编数字**。
 *      AMD NPU 没有公开利用率接口，后端如实给 util: null。
 *      画一个假的 0% 会让用户以为「卡住了」，比不显示更糟。
 *
 *   ③ **颜色只能来自宿主 --dsw-* token**（深浅色随系统），且尊重 reduced-motion。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const noComment = src.replace(/\/\*[\s\S]*?\*\//g, '')

test('1.9.114 面板遥测只做被动订阅，不起轮询、不注册监听', () => {
  const hook = /function useLoadPassive\(\)\s*\{[\s\S]*?\n    \}/.exec(src)
  assert.ok(hook, '应有 useLoadPassive')
  assert.doesNotMatch(hook[0], /setInterval/, '面板不得自己起轮询（会顶掉面板的 3 秒状态轮询）')
  assert.doesNotMatch(hook[0], /addEventListener/, '面板不得自己注册 visibilitychange')
  assert.match(hook[0], /loadStore\.subscribe\([\s\S]*?,\s*false\)/, '必须是 own=false 的被动订阅')
  // 主动订阅仍然只有侧边栏那一个
  const active = /function useLoad\(\)\s*\{[\s\S]*?\n    \}/.exec(src)
  assert.ok(active, '应有 useLoad')
  assert.match(active[0], /loadStore\.subscribe\([\s\S]*?,\s*true\)/, '侧边栏仍是轮询的唯一所有者')
})

test('1.9.114 渲染：启动页顶部有遥测卡，含 5 块瓦片 + 拓扑 + 曲线图例', async () => {
  const app = harness(() => response(fixture()))
  await flush(6)
  app.render()
  assert.ok(byTestId(app, 'dnp-console-card'), '应有 dnp-console-card')
  for (const id of ['dnp-tile-util', 'dnp-tile-vram', 'dnp-tile-temp', 'dnp-tile-power', 'dnp-tile-busy']) {
    assert.ok(byTestId(app, id), '缺少瓦片：' + id)
  }
  assert.ok(byTestId(app, 'dnp-flow'), '应有拓扑')
  const head = app.nodes((n) => n.props && n.props.className === 'dnp-chart-head')[0]
  assert.ok(head, '应有曲线图例')
  assert.match(text(head), /利用率/)
  assert.match(text(head), /显存/)
  app.dispose()
})

test('1.9.114 没有负载数据时如实显示「—」，不编造数字', async () => {
  const app = harness(() => response(fixture()))
  await flush(6)
  app.render()
  // 工装里侧边栏图标没挂载 → 存储没数据
  assert.equal(text(byTestId(app, 'dnp-tile-util')).includes('—'), true, '利用率应为 —')
  assert.equal(text(byTestId(app, 'dnp-tile-vram')).includes('—'), true, '显存应为 —')
  assert.match(text(byTestId(app, 'dnp-console-src')), /遥测未启动/, '数据源应如实说明未启动')
  // 面板没有因此去请求 /load
  assert.equal(app.calls.some((c) => String(c.url).includes('/load')), false, '面板不应自己请求 /load')
  app.dispose()
})

test('1.9.114 控制台样式：颜色全走宿主 token，且尊重 reduced-motion', () => {
  const start = src.indexOf('1.9.114 实时遥测控制台')
  assert.ok(start > 0, '应能找到控制台样式块')
  const block = src.slice(start, src.indexOf('`', start))
  assert.match(block, /var\(--dsw-alias-state-business-primary/, '曲线/连接线用业务蓝')
  assert.match(block, /var\(--dsw-alias-state-success-primary/, '就绪用成功绿')
  assert.match(block, /var\(--dsw-alias-state-warn-primary/, '高负载用琥珀')
  assert.match(block, /var\(--dsw-alias-state-error-primary/, '满载用红')
  assert.match(block, /prefers-reduced-motion/, '动效要能被系统设置关掉')
  assert.doesNotMatch(block, /!\s*important\s*[;}]/, '禁止 !important')
})

test('1.9.114 曲线用内联 SVG（不读 computedStyle，测试工装与宿主都跑得动）', () => {
  assert.match(noComment, /function TeleChart/, '应有 TeleChart')
  const fn = /function TeleChart\([\s\S]*?\n    \}/.exec(src)
  assert.ok(fn)
  assert.match(fn[0], /h\('svg'/, '曲线必须是 SVG 元素')
  assert.doesNotMatch(fn[0], /getComputedStyle|getContext\('2d'\)/, '不许用 canvas / computedStyle')
})
