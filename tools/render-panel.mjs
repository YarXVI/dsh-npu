/**
 * 用**真实 client.js** 渲染面板并导出成一张可截图 HTML（视觉核对用，不参与测试）。
 *   node tools/render-panel.mjs <页签> [outHtml]
 * 页签：start（默认，运行状态卡）/ models（调用表）
 *
 * 为什么要有这个工具：手搭一份 HTML 来「演示」很容易和后端真实渲染漂移，
 * 那样截图就只能证明画得好看，证明不了面板真的这么长。
 * 这里直接把 vm 渲染出的 React 树转成 HTML，再加载 client.js 自己的 CSS。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fixture, response, flush, harness, byTestId, source } from '../test/client-harness.mjs'

function cssOf(src) {
  const grab = (name) => {
    const mark = 'const ' + name + ' = String.raw`'
    const i = src.indexOf(mark)
    if (i < 0) return ''
    const start = i + mark.length
    let j = start
    while (j < src.length && !(src[j] === '`' && src[j - 1] !== '\\')) j += 1
    return src.slice(start, j)
  }
  return grab('TOOLKIT_CSS') + grab('PANEL_CSS')
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function toHtml(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return esc(node)
  if (Array.isArray(node)) return node.map(toHtml).join('')
  const { type, props = {}, children } = node
  const kids = (children || props.children || []).flat(Infinity).map(toHtml).join('')
  if (type === 'fragment') return kids
  const tag = typeof type === 'string' ? type : 'div'
  const attrs = []
  for (const [k, v] of Object.entries(props)) {
    if (k === 'children' || v == null || typeof v === 'function' || typeof v === 'object') continue
    /**
     * 允许的 HTML 属性。
     *
     * 注意 SVG 那几个（d / viewBox / width / height / fill / stroke / focusable）必须留着：
     * 过滤掉它们，图标会变成「没有尺寸、没有路径」的空 svg，预览里就是一块空白——
     * 而真实面板里图标是正常的。预览失真比没有预览更坏：会让人以为代码坏了。
     */
    if (!/^(className|id|style|title|role|type|value|placeholder|colSpan|htmlFor|checked|disabled|hidden|open|d|fill|stroke|strokeWidth|strokeLinecap|strokeLinejoin|viewBox|preserveAspectRatio|x1|x2|y1|y2|cx|cy|r|width|height|focusable|aria-|data-)/.test(k)) continue
    // 布尔属性：只保留为真的（HTML 里 checked / disabled 没有 "false" 这种写法）
    if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open') { if (v) attrs.push(k); continue }
    // React 的 className 在 HTML 里叫 class —— 漏了这一步，所有样式都不会生效
    const name = k === 'className' ? 'class' : k === 'htmlFor' ? 'for' : k
    attrs.push(name + '="' + esc(v) + '"')
  }
  return '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>' + kids + '</' + tag + '>'
}

const MT = await import('../lib/model-tasks.mjs')

/** 用本机真实配置形状的假数据，覆盖「4 模型 + 中文长名」这类极端情况 */
function sampleFixture() {
  const f = fixture()
  f.config.backendPref = 'llamacpp-cuda'
  f.inference.selected = 'llamacpp-cuda'
  const slots = [
    { id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/DSHQK/SuiXin/Mods/WeMM-Embedding-2B-GGUF/WeMM-Embedding-2B-Q4_K_M.gguf', alias: 'memory', role: 'memory', embed: true, llm: false, keepLoaded: false },
    { id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/DSHQK/SuiXin/Mods/LFM3-Omni-2B-GGUF/LFM3-Omni-2B-Q4_K_M.gguf', alias: 'vision', role: 'vision', keepLoaded: true, mmproj: 'D:/DSHQK/SuiXin/Mods/LFM3-Omni-2B-GGUF/mmproj-LFM3-Omni-2B-F16.gguf' },
    { id: 'layout-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/DSHQK/SuiXin/mods/surya-ocr-2-GGUF/surya-2.gguf', alias: 'layout', role: 'layout', keepLoaded: false },
    { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/DSHQK/SuiXin/mods/Index-Translate-omni-2B-GGUF/Index-Translate-omni-2B.Q4_K_S.gguf', alias: 'translate', role: 'translate', keepLoaded: false, mmproj: 'D:/DSHQK/SuiXin/mods/Index-Translate-omni-2B-GGUF/Index-Translate-omni-2B.mmproj-f16.gguf', tasks: ['translate', 'image-translate', 'transcribe'] },
    { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/DSHQK/SuiXin/mods/Ling-3.0-tiny-abliterated-APEX-GGUF/Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf', alias: 'chat', role: 'chat', keepLoaded: false },
  ]
  f.config.slots = slots
  f.runtime.front = 'http://192.168.1.3:47300/v1'
  f.runtime.switching = false
  f.runtime.slots = slots.map((s, i) => ({
    id: s.id, backend: s.backend, model: s.model,
    ready: i === 1, running: i === 1, starting: i === 3,
    port: 0, pid: null, busy: 0, keepLoaded: s.keepLoaded, role: s.role,
    capabilities: MT.capabilitiesOfSlot(s).tasks, device: null,
  }))
  const rows = slots.map((s) => ({
    id: s.id, backend: s.backend, model: s.model, name: s.name || s.alias,
    callAs: s.alias, alias: s.alias, role: s.role, hasAlias: true, isMain: false,
    onCurrentBackend: true, enabled: true, ready: false, running: false, via: '',
    contextWindow: s.contextWindow || 4096, keepLoaded: s.keepLoaded, dupOf: '', lastError: null,
    tasks: MT.tasksForSlot(s), tasksDeclared: Array.isArray(s.tasks) ? s.tasks.slice() : [],
  }))
  const taskCatalog = MT.TASK_GROUPS.map((g) => ({
    id: g.id, label: g.label, hint: g.hint,
    tasks: MT.TASKS.filter((t) => t.group === g.id).map((t) => ({
      id: t.id, label: t.label, kind: t.kind, hint: t.hint,
      endpoint: MT.endpointOfTask(t.id), default_roles: MT.DEFAULT_ROLES_BY_TASK[t.id] || [],
    })),
  }))
  return { f, rows, taskCatalog }
}

const tab = String(process.argv[2] || 'start').toLowerCase()
const outFile = path.resolve(process.argv[3] || 'docs/_panel-preview.html')
const { f, rows, taskCatalog } = sampleFixture()

const app = harness((u) => {
  if (String(u).endsWith('/slots')) {
    return response({ ok: true, slots: rows, taskCatalog, currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: rows.length, capabilities: [] })
  }
  return response(f)
})
await flush(8)
app.render()
const TAB_OF = { start: 'dnp-tab-start', console: 'dnp-tab-start', models: 'dnp-tab-models', settings: 'dnp-tab-settings', diag: 'dnp-tab-diag', tasks: 'dnp-tab-models', full: 'dnp-tab-start' }
const tabBtn = byTestId(app, TAB_OF[tab] || 'dnp-tab-start')
if (tabBtn) { tabBtn.props.onClick(); app.render() }
// tasks：再点开 translate 那一行的「可做的事」，导出任务勾选面板本身
if (tab === 'tasks') {
  const edit = byTestId(app, 'dnp-role-edit-translate-llamacpp-cuda')
  if (edit) { edit.props.onClick(); app.render() }
}

const css = cssOf(source)
const body = tab === 'diag'
  ? byTestId(app, 'dnp-panel-diag')
  : tab === 'settings'
  ? byTestId(app, 'dnp-panel-settings')
  : tab === 'full'
  ? byTestId(app, 'dnp-page')
  : tab === 'console'
  ? (byTestId(app, 'dnp-console-card') || byTestId(app, 'dnp-page'))
  : tab === 'start'
  ? byTestId(app, 'dnp-start-card')
  : tab === 'tasks'
    ? (byTestId(app, 'dnp-task-editor') || byTestId(app, 'dnp-calltable-card') || byTestId(app, 'dnp-page'))
    : (byTestId(app, 'dnp-panel-models') || byTestId(app, 'dnp-calltable-card') || byTestId(app, 'dnp-page'))
/**
 * 主题：**默认导出暗色**。
 *
 * 深浅色在宿主里靠 body 上的 data-ds-dark-theme 属性切（token 分亮/暗两套）。
 * 这里把宿主抽出来的 token 原样塞进去——**不手写「以为的暗色值」**，
 * 那正是 1.9.50 翻车的根因（预览把人骗过去，肉眼验收等于没验收）。
 * 宿主包里没有根级 --dsw-alias-bg-base 之外的过渡变量，这里只补一个页面底色。
 */
/** 宿主 token：由 tools/extract-tokens.mjs 生成（docs/tokens.css）。缺文件时预览会失真，所以直接报错而不是静默降级。 */
const tokensFile = path.resolve('docs/tokens.css')
if (!fs.existsSync(tokensFile)) {
  console.error('缺少 docs/tokens.css：先跑 node tools/extract-tokens.mjs docs/tokens.css')
  process.exit(2)
}
const tokens = fs.readFileSync(tokensFile, 'utf8')
const theme = String(process.env.PREVIEW_THEME || 'dark').toLowerCase()
const bodyAttrs = theme === 'light' ? '' : ' data-ds-dark-theme="1"'
const html = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />',
  '<style>', tokens, '</style>',
  // 页面底色用 token 自己：亮色 bluish-55，暗色 bluish-950
  '<style>html,body{margin:0}body{background:var(--dsw-alias-bg-base)}.dnp-preview{padding:20px}</style>',
  '<style>', css, '</style></head><body' + bodyAttrs + '>',
  '<div class="dnp-preview" style="max-width:' + (['full', 'models', 'settings', 'diag'].includes(tab) ? '1400px' : '860px') + ';margin:0 auto;">',
  tab === 'full' ? '' : '<div class="nui-page">',
  toHtml(body || app.tree),
  tab === 'full' ? '' : '</div>',
  '</div></body></html>',
].join('\n')
fs.writeFileSync(outFile, html, 'utf8')
console.log('written', outFile)
