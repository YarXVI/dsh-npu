/**
 * 1.9.116：面板专用配色层（--hc-*）与演示版观感对齐的契约回归。
 *
 * 用户授权「允许面板专用配色层」，但放开的只是**变量名**，不是纪律：
 *   ① 层的每个值仍必须派生自宿主 --dsw-* token（经 var() 引用），
 *      否则深浅色就不再跟随宿主 ui-theme（默认 system），这条要求就废了；
 *   ② 不许用 !important、不许写 prefers-color-scheme、不许写 body[data-ds-dark-theme]
 *      —— 前者会压掉宿主样式，后两者会让面板和宿主主题各说各话；
 *   ③ 槽位忙碌态只允许一条扫光动画（1.9.114 的 ::after 与 1.9.115 的 ::before
 *      曾同时跑，同一张卡上两条动画、两次合成）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const BT = String.fromCharCode(96)

/** 取出 PANEL_CSS 模板体（与 modal-dark-theme-1950 同一套定位方式） */
function panelCss() {
  const marker = 'const PANEL_CSS = String.raw'
  const a = src.indexOf(marker)
  assert.ok(a > 0, '应有 PANEL_CSS')
  const open = src.indexOf(BT, a + marker.length)
  const close = src.indexOf(BT + '\n    const css', open)
  assert.ok(close > open, '应能找到 PANEL_CSS 模板结束位置')
  return src.slice(open + 1, close)
}

const raw = panelCss()
/** 注释里的字眼不算代码 —— 与 client-contract 的 noComment 同一口径 */
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '')

/** 逐层剥掉 var()，只留下「非 fallback」的部分（与 dark-mode-1976 同一口径） */
function stripVar(text) {
  let s = text
  for (let guard = 0; guard < 400; guard += 1) {
    const v = s.indexOf('var(')
    if (v < 0) break
    let depth = 1
    let j = v + 4
    while (j < s.length && depth > 0) {
      if (s[j] === '(') depth += 1
      else if (s[j] === ')') depth -= 1
      j += 1
    }
    s = s.slice(0, v) + '\u00a7var\u00a7' + s.slice(j)
  }
  return s
}

test('1.9.116 面板专用配色层的每个值都必须派生自宿主 token', () => {
  const decls = [...css.matchAll(/(--hc-[a-z0-9-]+)\s*:\s*([^;{}]+)/g)]
  assert.ok(decls.length >= 10, '应能找到 --hc-* 声明，实际 ' + decls.length)
  const bad = []
  for (const [, name, rawValue] of decls) {
    const value = rawValue.trim()
    // ① 剥掉 var() 兜底后还不许剩颜色字面量（长度/时长/缓动曲线不受此限）
    if (/#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(stripVar(value))) { bad.push(name + ' = ' + value); continue }
    // ② 颜色语义的值必须经 var() 引用宿主 token 或本层其它变量
    const looksColor = /color|mix|gradient/.test(value) || /^var\(/.test(value)
    if (looksColor && !/var\(--(dsw|ds|hc)-/.test(value)) bad.push(name + ' = ' + value)
  }
  assert.deepEqual(bad, [], '这些配色层变量没有派生自宿主 token（深浅色将不再跟随宿主）：\n' + bad.join('\n'))
})

test('1.9.116 皮肤层纪律：不压宿主、不接管深浅色', () => {
  assert.doesNotMatch(css, /!\s*important\s*[;}]/, '禁止 !important（会压掉宿主样式）')
  assert.doesNotMatch(css, /prefers-color-scheme/, '禁止自己判断深浅色（宿主 ui-theme 才是唯一事实源）')
  assert.doesNotMatch(css, /body\[data-ds-dark-theme\]/, '禁止按宿主主题属性写选择器')
})

test('1.9.116 槽位忙碌态只有一条扫光动画', () => {
  const rules = [...css.matchAll(/\.nui-page \.dnp-slot\.is-busy::(before|after)\s*\{([^}]*)\}/g)]
  const animated = rules.filter(([, , body]) => /animation\s*:/.test(body))
  assert.equal(animated.length, 1,
    '忙碌态扫光只能有一条，实际 ' + animated.length + ' 条：' + animated.map((m) => '::' + m[1]).join(' / '))
})

test('1.9.116 六个框架都有独立色相（按 data-testid 命中，不改 DOM）', () => {
  for (const id of ['flm', 'llamacpp-cuda', 'llamacpp-vulkan', 'llamacpp-rocm', 'strata', 'amd-hybrid']) {
    assert.match(css, new RegExp('\\.dnp-mode\\[data-testid="dnp-mode-' + id + '"\\]\\s*\\{--c:'),
      '框架 ' + id + ' 缺少色相覆盖')
  }
})

test('1.9.116 皮肤层是纯 CSS：只在 .nui-page 作用域内覆盖既有类，不新增元素选择器', () => {
  const at = raw.indexOf('1.9.116 · 向演示版')
  assert.ok(at > 0, '应能找到 1.9.116 皮肤块')
  // at 落在块注释内部，先跳到注释结束，再剥掉后续注释
  const tail = raw.slice(at)
  const endOfComment = tail.indexOf('*/')
  const skin = (endOfComment >= 0 ? tail.slice(endOfComment + 2) : tail).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(skin.length > 200, '皮肤块应有一定体量，实际 ' + skin.length)
  const selectors = [...skin.matchAll(/(?:^|\}|\{)\s*([^{}@]+?)\s*\{/g)].map((m) => m[1].trim()).filter(Boolean)
  assert.ok(selectors.length >= 8, '应能解析出皮肤块的选择器，实际 ' + selectors.length)
  const offenders = selectors.filter((sel) => !/^\.nui-page\b/.test(sel))
  assert.deepEqual(offenders, [], '皮肤层只应在 .nui-page 作用域内覆盖既有类：\n' + offenders.join('\n'))
})
