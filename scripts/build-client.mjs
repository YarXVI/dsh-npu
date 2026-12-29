/**
 * 零依赖前端构建脚本（燧心 · Hearthcore 4.0）。
 * 把 ui-src/ 全新模块化源码组装成单文件 client.js，
 * 并在构建期强制校验 DSH CSS 纪律（无反引号、无 !important、无裸色、无 prefers-color-scheme）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const ui = path.join(root, 'ui-src')
const out = path.join(root, 'client.js')
const BT = String.fromCharCode(96)

const read = (rel) => fs.readFileSync(path.join(ui, rel), 'utf8').replace(/\r\n/g, '\n')

function stripVar(text) {
  let s = text
  for (let guard = 0; guard < 120; guard += 1) {
    const v = s.indexOf('var(')
    if (v < 0) break
    let depth = 1
    let j = v + 4
    while (j < s.length && depth > 0) {
      if (s[j] === '(') depth += 1
      else if (s[j] === ')') depth -= 1
      j += 1
    }
    s = s.slice(0, v) + '§var§' + s.slice(j)
  }
  return s
}

function checkCss(name, css) {
  if (css.includes(BT)) throw new Error(`[build-client] ${name} contains backtick`)
  const noComment = css.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/!\s*important\b/.test(noComment)) throw new Error(`[build-client] ${name} contains !important`)
  if (/prefers-color-scheme/.test(noComment)) throw new Error(`[build-client] ${name} contains prefers-color-scheme`)
  if (/body\[data-ds-dark-theme\]/.test(noComment)) throw new Error(`[build-client] ${name} contains body[data-ds-dark-theme]`)
  if (/--dnp-[a-z]/.test(noComment)) throw new Error(`[build-client] ${name} contains forbidden --dnp-*`)
  const bare = []
  noComment.split('\n').forEach((raw, i) => {
    const stripped = stripVar(raw)
    if (/^\s*[^/]*?(#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\()/.test(stripped)) {
      bare.push(`${name}:${i + 1}  ${raw.trim().slice(0, 120)}`)
    }
  })
  if (bare.length) throw new Error(`[build-client] ${name} contains bare color literal(s):\n` + bare.join('\n'))
}

const header = read('header.js')
const constants = read('constants.js')
const appCss = read('styles/app.css')
const icons = read('icons.js')
const components = read('components.js')
const telemetry = read('telemetry.js')
const utils = read('utils.js')
const modals = read('modals.js')
const views = read('views.js')
const studio = read('studio.js')
const app = read('app.js')

checkCss('styles/app.css', appCss)

// 保留 TOOLKIT_CSS / PANEL_CSS / const css 锚点以兼容契约测试
const assembled = [
  header,
  constants,
  `    const TOOLKIT_CSS = String.raw${BT}${BT}`,
  `    const PANEL_CSS = String.raw${BT}${appCss}${BT}`,
  `    const css = TOOLKIT_CSS + PANEL_CSS`,
  icons,
  components,
  telemetry,
  utils,
  modals,
  views,
  studio,
  app,
  '  },',
  '})',
  '',
].join('\n')

fs.writeFileSync(out, assembled, 'utf8')
console.log(`[build-client] Built Hearthcore 4.0 ${out} (${Buffer.byteLength(assembled, 'utf8')} bytes, ${assembled.split('\n').length} lines)`)
