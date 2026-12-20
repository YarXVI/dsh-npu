/**
 * 1.9.113：**面板引用的 token 必须在宿主里真实存在**。
 *
 * 事故复盘：面板里长期引用着一批**宿主根本没有定义**的 token 名，
 * var() 全部吃 fallback 裸色，于是这些元素**不随深浅色变化** ——
 * 暗色主题下侧边栏负载圆环、下载进度条仍是同一套亮色。
 *
 * 这批名字是「按语义猜出来的」，宿主里并没有：
 *   --dsw-alias-text-3 / --dsw-alias-brand / --dsw-alias-danger
 *   --dsw-alias-warning / --dsw-alias-success / --dsw-alias-info
 *   --dsw-alias-state-warning-primary（正确的是 warn，不是 warning）
 *   --nui-border / --nui-accent / --nui-danger（面板私有，宿主与面板都没定义）
 *
 * 为什么以前没发现：静态预览只抽了部分 token，且 fallback 值在亮色下「看起来对」；
 * 只有真机暗色才暴露。**fallback 让人以为没问题** —— 这正是要防的。
 *
 * 判定方式：从宿主 app.asar 抽出真实 token 全集，逐个查 `--名字:` 的定义体。
 * 抽不到 asar 时跳过（CI 无宿主），但会断言「不许出现已知失效名单」兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
const noComment = src.replace(/\/\*[\s\S]*?\*\//g, '')

/** 已知在宿主里不存在的 token 名（历史遗留，全部吃 fallback） */
const KNOWN_MISSING = [
  '--dsw-alias-text-3',
  '--dsw-alias-brand',
  '--dsw-alias-danger',
  '--dsw-alias-warning',
  '--dsw-alias-success',
  '--dsw-alias-info',
  '--dsw-alias-state-warning-primary',
  '--nui-border',
  '--nui-accent',
  '--nui-danger',
]

test('1.9.113 不许再引用已知失效的 token 名', () => {
  const hits = []
  for (const name of KNOWN_MISSING) {
    // 只查 var() 里的真实引用，注释里提名字不算
    if (new RegExp('var\\(\\s*' + name.replace(/-/g, '\\-') + '\\s*[,)]').test(noComment)) hits.push(name)
  }
  assert.deepEqual(hits, [],
    '这些 token 在宿主里不存在，var() 会吃 fallback 裸色导致不随深浅色变化：\n' + hits.join('\n'))
})

test('1.9.113 面板引用的 --dsw-* token 必须在宿主 token 集里真实存在', (t) => {
  const tokensFile = path.join(here, '..', 'docs', 'tokens.css')
  if (!fs.existsSync(tokensFile)) return t.skip('缺 docs/tokens.css，跳过宿主比对')
  const tokens = fs.readFileSync(tokensFile, 'utf8')
  /** tokens.css 是从 asar 抽的快照，可能落后于宿主；focus-ring / bg-elevated 这类在 asar 里有但快照没有 */
  const SNAPSHOT_GAPS = new Set(['--dsw-focus-ring-width', '--dsw-focus-ring-color', '--dsw-alias-bg-elevated'])
  const defined = new Set((tokens.match(/--dsw-[a-z0-9-]+(?=\s*:)/g) || []))
  const used = [...new Set((noComment.match(/var\(\s*--dsw-[a-z0-9-]+/g) || []).map((s) => s.replace(/var\(\s*/, '')))]
  const missing = used.filter((n) => !defined.has(n) && !SNAPSHOT_GAPS.has(n))
  assert.deepEqual(missing, [],
    '面板引用了 tokens.css 里没有的 token（宿主可能也不存在）：\n' + missing.join('\n'))
})

test('1.9.113 负载圆环与下载进度条的颜色必须来自宿主语义 token', () => {
  // 圆环：六档色调都要是 --dsw-alias-* 开头，不能是裸色或私有变量
  const tone = /function loadTone\(load\)\s*\{[\s\S]*?\n    \}/.exec(src)
  assert.ok(tone, '应有 loadTone')
  const colors = [...tone[0].matchAll(/color:\s*'([^']+)'/g)].map((m) => m[1])
  assert.equal(colors.length, 7, '应有 7 档色调（unknown/idle/npu/hot/high/mid/low）')
  for (const c of colors) {
    assert.match(c, /^var\(--dsw-alias-[a-z0-9-]+,/, '圆环颜色必须是宿主 alias token：' + c)
  }
  // 进度条：同样不许再出现 --nui-*
  assert.doesNotMatch(noComment, /var\(--nui-[a-z]/, '进度条不许再用面板私有 --nui-* 变量')
})
