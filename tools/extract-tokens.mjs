/**
 * 从宿主 app.asar 里抽出 design-platform 的 **真实** token 定义，供预览使用。
 *
 *   node tools/extract-tokens.mjs docs/_tokens.css
 *
 * ## 为什么必须抽真值
 *
 * 1.9.50 的教训：我按「以为的语义」给了个色彩 token，静态预览里又把 token
 * 硬编码成**亮色**值去渲染，于是预览看起来完美，真机暗色下一块中灰。
 * 预览骗人 = 肉眼验收等于没验收。
 *
 * ## 宿主的结构（实测 2026-11，DSH 桌面版）
 *
 * token 分四块，缺一不可：
 *   1. 亮色静态色板   body{--dsw-static-...}
 *   2. 暗色静态色板   body[data-ds-dark-theme]{--dsw-static-...}
 *   3. 亮色语义别名   body{--dsw-alias-...}
 *   4. 暗色语义别名   body[data-ds-dark-theme]{--dsw-alias-...}
 *
 * 别名全是指向静态色板的 var()。只抽 3、4 两块是不够的 —— 那样暗色别名
 * 会指向**亮色**静态值（--dsw-static-neutral-bluish-950 根本没定义），
 * 结果整块界面依旧是亮的。这正是「只抽 alias 块」时会遇到的坑。
 */
import fs from 'node:fs'
import path from 'node:path'

// 1.9.81：不写死安装路径；DSH_ASAR > 当前进程的 resourcesPath > 采不到就报错
const ASAR = process.env.DSH_ASAR || (process.resourcesPath ? path.join(process.resourcesPath, 'app.asar') : '')
const out = path.resolve(process.argv[2] || 'docs/_tokens.css')

/** 分块读 asar（重叠 200KB，防止目标串跨块被切断） */
function readWholeAsar() {
  const size = fs.statSync(ASAR).size
  const fd = fs.openSync(ASAR, 'r')
  const CHUNK = 8 * 1024 * 1024
  let text = ''
  try {
    for (let off = 0; off < size; off += CHUNK - 200000) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - off))
      fs.readSync(fd, buf, 0, buf.length, off)
      text += buf.toString('utf8')
      if (text.includes('body[data-ds-dark-theme]{--dsw-alias-bg-base')) break
    }
  } finally { fs.closeSync(fd) }
  return text
}

/** 从 start 开始按花括号配平取出完整规则（start 指向选择器开头） */
function blockAt(text, start) {
  const open = text.indexOf('{', start)
  if (open < 0) throw new Error('规则没有 {：' + text.slice(start, start + 60))
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  throw new Error('规则没有闭合')
}

/**
 * 按出现顺序收集「body / body[data-ds-dark-theme] 且内容里带 --dsw-* 定义」的顶层规则。
 *
 * 不写死选择器字面量：宿主哪天把亮色色板挂到 :root 上也照样能抽到。
 */
function collectTokenRules(text, limit) {
  const out = []
  const re = /(?:body(?:\[data-ds-dark-theme\])?|:root|html)\s*\{/g
  let m
  while ((m = re.exec(text)) !== null) {
    const start = m.index
    const rule = blockAt(text, start)
    // 只要「定义 token」的规则；组件样式规则里带 var() 但没有定义
    if (!/--dsw-[a-z0-9-]+:\s*[^;]+;/.test(rule)) { re.lastIndex = start + rule.length; continue }
    if (rule.length < 2000) { re.lastIndex = start + rule.length; continue }
    // 四块各自按「静态/别名 × 亮/暗」分开记
    const dark = /data-ds-dark-theme/.test(rule.slice(0, rule.indexOf('{')))
    const kind = rule.includes('--dsw-static-') ? 'static' : rule.includes('--dsw-alias-') ? 'alias' : ''
    if (!kind) { re.lastIndex = start + rule.length; continue }
    const key = kind + (dark ? '-dark' : '-light')
    if (!out.some((x) => x.key === key)) out.push({ key, rule })
    re.lastIndex = start + rule.length
    if (out.length >= limit) break
  }
  return out
}

const text = readWholeAsar()
// （旧版的 collectTokenRules 留给排查用，正常走 marker + 回退定位）
const rules = []
/**
 * 定位一条以 marker 为特征的顶层规则。
 *
 * 不假设选择器写法：从 marker 出现处**往回**找到上一个规则的右花括号，
 * 剩下的就是这条规则的起点。宿主把色板从 body 挪到 :root 也能抽到。
 */
function ruleWithMarker(marker) {
  const at = text.indexOf(marker)
  if (at < 0) throw new Error('没找到 ' + marker + '（宿主版本可能变了）')
  /**
   * 往回找**选择器**的起点，而不是「上一条规则的右花括号」。
   *
   * 色板是宿主内联进 JS 字符串里的（var design_platform_css_default = "body{...}"），
   * 简单回退到上一个 } 会把整段 JS 包装（//#region 注释、var x = "）一起切进来，
   * 生成的文件就不是合法 CSS 了。这里只认「body / :root / html 打头」的那一下。
   */
  const head = /(?:^|[^a-zA-Z0-9_-])(body(?:\[data-ds-dark-theme\])?|:root|html)\s*\{/g
  let m
  let found = null
  while ((m = head.exec(text)) !== null) {
    if (m.index > at) break
    found = { index: m.index + m[0].length - m[0].trimStart().length, selector: m[1] }
  }
  if (!found) throw new Error('没找到 ' + marker + ' 所属的规则起点')
  // m.index 包含前导字符，起点应是选择器本身
  const start = text.lastIndexOf(found.selector, at)
  return blockAt(text, start)
}

/**
 * 还差两块**基础层**（base.css），缺了它们预览会失真：
 *
 *   :root{... --dsw-radius-sm:8px ... --ds-font-family-code ...}
 *   body{--dsw-alias-settings-card-fill:var(--dsw-alias-bg-layer-2); ...}
 *
 * 这两块不在 design-platform 色板里，但卡片底色（settings-card-fill）、圆角、
 * 等宽字体全靠它。缺了它们，var() 会吃按钮自己写的 fallback —— 我的第一版预览里
 * 卡片底就是 #fff（亮色值），暗色下整块白砖、标题也看不见。
 * 那种失真会让人以为「面板坏了」，实际只是预览没加载全。
 */
const css = [
  '/* 由 tools/extract-tokens.mjs 从宿主 app.asar 抽出；勿手改，重跑该脚本即可 */',
  // ⓪ 基础层：圆角 / 字体 / 卡片底别名
  ruleWithMarker('--dsw-alias-settings-card-fill:var(--dsw-alias-bg-layer-2)'),
  ruleWithMarker('--dsw-radius-sm:8px'),
  // ⓪-2 阴影/抬升层：--dsw-shadow-lv1..lv3（卡片与浮层的立体感靠它，暗色下更明显）
  ruleWithMarker('--dsw-shadow-lv1:'),
  // ① 亮色静态色板：amber-100 是它出现的第一个 token
  ruleWithMarker('--dsw-static-amber-100:#fef5e7'),
  // ② 暗色静态色板：body[data-ds-dark-theme] 下的同一族 token（第一项也是 amber-100）
  ruleWithMarker('body[data-ds-dark-theme]{--dsw-static-amber-100'),
  // ③④ 语义别名，亮/暗各一套
  ruleWithMarker('body{--dsw-alias-bg-base'),
  ruleWithMarker('body[data-ds-dark-theme]{--dsw-alias-bg-base'),
].join('\n\n')

fs.writeFileSync(out, css, 'utf8')
const defs = (css.match(/--dsw-[a-z0-9-]+:/g) || []).length
console.log('written', out)
console.log('  token 定义:', defs, '| 规则:', rules.map((r) => r.key + '(' + r.rule.length + ')').join(' '))
