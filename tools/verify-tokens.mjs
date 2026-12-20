/**
 * 核对 client.js 引用的每个 --dsw-* token 是否**真实存在于宿主 app.asar**（全文搜 "token:" 定义）。
 *
 *   node tools/verify-tokens.mjs
 *
 * ## 为什么必须查全文，而不能只查抽出来的四块色板
 *
 * 语义别名（--dsw-alias-*）确实只在 body / body[data-ds-dark-theme] 两块里定义；
 * 但**尺寸/焦点类** token（--dsw-radius-sm、--dsw-focus-ring-*）在别的规则里定义，
 * 只看色板会误报成「缺失」——误报比漏报更糟，会逼人去「修」本来没事的地方。
 *
 * ## 为什么这件事值得做成工具
 *
 * 引用不存在的 token 时，var(--x, fallback) **静默吃 fallback**。亮色下 fallback
 * 通常写成 #fff / #0f1115 这种「看起来对」的色，亮色验收永远通过；暗色下同一个
 * fallback 就成了白砖或黑砖——这也是 1.9.50 和这次「深色模式选项异常」的共同根因。
 *
 * 退出码：有缺失时非 0（可挂 CI / 提交前自查）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const clientJs = path.join(here, '..', 'client.js')
// 1.9.81：不写死安装路径；DSH_ASAR > 当前进程的 resourcesPath > 采不到就报错
const ASAR = process.env.DSH_ASAR || (process.resourcesPath ? path.join(process.resourcesPath, 'app.asar') : '')

/** 全 asar 扫描：把 "--dsw-xxx:" 形式的定义收集起来（重叠读，防跨块切断） */
function collectDefined(text) {
  const set = new Set()
  const re = /--dsw-[a-z0-9-]+:\s*[^;\s}]+/g
  let m
  while ((m = re.exec(text)) !== null) set.add(m[0].slice(0, m[0].indexOf(':')))
  return set
}

function readAsarText() {
  const size = fs.statSync(ASAR).size
  const fd = fs.openSync(ASAR, 'r')
  const CHUNK = 8 * 1024 * 1024
  let text = ''
  try {
    for (let off = 0; off < size; off += CHUNK - 200000) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - off))
      fs.readSync(fd, buf, 0, buf.length, off)
      text += buf.toString('utf8')
    }
  } finally { fs.closeSync(fd) }
  return text
}

const src = fs.readFileSync(clientJs, 'utf8')
const defined = collectDefined(readAsarText())

/** 只扫两个 CSS 模板体，并去掉注释（注释里的举例不算引用） */
function cssBodies(text) {
  const out = []
  for (const name of ['TOOLKIT_CSS', 'PANEL_CSS']) {
    const mark = 'const ' + name + ' = String.raw`'
    const i = text.indexOf(mark)
    if (i < 0) continue
    const start = i + mark.length
    let j = start
    while (j < text.length && !(text[j] === '`' && text[j - 1] !== '\\')) j += 1
    out.push({ name, body: text.slice(start, j) })
  }
  return out
}
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')

const used = new Map()
for (const { name, body } of cssBodies(src)) {
  const clean = stripComments(body)
  const re = /var\((--dsw-[a-z0-9-]+)(?:,([^)]*))?\)/g
  let m
  while ((m = re.exec(clean)) !== null) {
    const line = clean.slice(0, m.index).split('\n').length
    const list = used.get(m[1]) || []
    list.push({ file: name, line, hasFallback: m[2] != null })
    used.set(m[1], list)
  }
}

const missing = [...used.entries()].filter(([tok]) => !defined.has(tok))
  .map(([tok, places]) => ({ tok, places }))
  .sort((a, b) => b.places.length - a.places.length || a.tok.localeCompare(b.tok))

console.log('宿主里定义的 --dsw-* token:', defined.size)
console.log('client.js 引用的种类:', used.size)
console.log('其中宿主里不存在的:', missing.length)
for (const { tok, places } of missing) {
  console.log('  ✗ ' + tok + '  引用 ' + places.length + ' 处')
  for (const p of places.slice(0, 3)) console.log('      ' + p.file + ':' + p.line)
  if (places.length > 3) console.log('      … 共 ' + places.length + ' 处')
}
process.exit(missing.length ? 1 : 0)
