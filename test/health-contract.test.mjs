import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ROUTES, COMPAT_ROUTES } from '../lib/panel-api.mjs'

/**
 * 回归守卫：health item 的 fix 会被面板「一键修复」直接 POST。
 * 一旦 fix.suffix 指向 GET 端点（如 state / models / hybrid/status / health?force=1），
 * 用户点修复就会收到 `unknown endpoint: POST <suffix>`。
 * 只读的查看/跳转必须走 `go`（客户端切页签），不能再塞进 fix。
 */
test('health fix 只能指向 POST 端点', () => {
  const src = readFileSync(new URL('../lib/probe.mjs', import.meta.url), 'utf8')
  const postRoutes = new Set(
    [...ROUTES, ...COMPAT_ROUTES].filter((r) => r.method === 'POST').map((r) => r.suffix),
  )
  const suffixes = [...src.matchAll(/suffix:\s*'([^']+)'/g)].map((m) => m[1])
  assert.ok(suffixes.length > 0, 'probe.mjs 里应至少有一个 fix 端点')
  for (const suffix of suffixes) {
    assert.ok(postRoutes.has(suffix), `health fix 指向非 POST 端点：${suffix}`)
  }
})

test('health go 只指向客户端真实存在的页签', () => {
  const probe = readFileSync(new URL('../lib/probe.mjs', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const tabsBlock = client.match(/const TABS = \[([\s\S]*?)\]/)
  assert.ok(tabsBlock, 'client.js 里应有 TABS 表')
  const tabIds = new Set([...tabsBlock[1].matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]))
  const gos = [...probe.matchAll(/go:\s*'([^']+)'/g)].map((m) => m[1])
  assert.ok(gos.length > 0, 'probe.mjs 里应至少有一个 go 跳转')
  for (const go of gos) assert.ok(tabIds.has(go), `health go 指向不存在的页签：${go}`)
})