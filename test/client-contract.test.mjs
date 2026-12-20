/**
 * 1.6.0 面板「源码级契约」回归（行为测试见 test/client.test.mjs）。
 *
 * client.js 是浏览器侧单文件脚本，不能在 node 里 import；这里用文本断言锁住那些
 * 一旦改错就会静默坏掉的跨端契约：安全头名、后端字段形态兼容、主题 token 纪律、confirm 清单。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const noComment = src.replace(/\/\*[\s\S]*?\*\//g, '')

test('安全握手：写请求带 CSRF / base-rev 头，409 冲突有专门文案', () => {
  assert.match(src, /x-dsh-npu-csrf/)
  assert.match(src, /x-dsh-npu-base-rev/)
  assert.match(src, /csrfToken/)
  assert.match(src, /409/)
  assert.match(src, /配置已在其他窗口修改/)
})

test('主题纪律：只用 --dsw-* token，不自造变量、不用 !important、不覆盖宿主深浅色', () => {
  assert.match(noComment, /--dsw-/)
  assert.doesNotMatch(noComment, /!important/)
  assert.doesNotMatch(noComment, /prefers-color-scheme/)
  assert.doesNotMatch(noComment, /--dnp-[a-z]/)
  assert.doesNotMatch(noComment, /body\[data-ds-dark-theme\]/)
  assert.doesNotMatch(src, /localStorage|setTheme|THEME_KEY/)
})

test('后端字段形态兼容：models 扁平数组 / {flm,gguf}，backends 的 list / backends', () => {
  assert.match(src, /function modelsOf/)
  assert.match(src, /Array\.isArray\(m\.list\)|Array\.isArray\(b\.list\)/)
  assert.match(src, /function backendsOf/)
  assert.match(src, /runtimeOf|statusSlotsOf/)
})

test('接入地址不重复拼 /v1，并且能一键复制', () => {
  assert.match(src, /apiBaseOf/)
  assert.match(src, /\\\/v1\$|\\\/v1\$\//)
  assert.match(src, /navigator\.clipboard/)
  assert.match(src, /dnp-copy-api/)
})

test('六条破坏性操作都在 confirm 清单里，且统一注入 confirm:true', () => {
  for (const route of ['runtime/remove', 'flm/migrate', 'model/delete', 'slot/evict', 'startup-args/reset', 'updates/check']) {
    assert.ok(src.includes("'" + route + "'"), '缺少 confirm 路由：' + route)
  }
  assert.match(src, /CONFIRM_ROUTES/)
  assert.match(src, /confirm: true/)
})

test('面板版本与 package.json 一致，且不再引用已退役的请求级混合接口', () => {
  assert.match(src, new RegExp("const VERSION = '" + pkg.version.replace(/\./g, '\\.') + "'"))
  assert.doesNotMatch(src, /request\('slot\/warm'|post\('hybrid\/config'|post\('model\/select'/)
})

test('入口契约：单文件 ModuleLoader + 三页签 + 宿主 slots 注册', () => {
  assert.match(src, /window\.__ModuleLoader__\.load/)
  assert.match(src, /slots\.register\(\{ name: 'main'/)
  assert.match(src, /sidebar\.panellist/)
  for (const tab of ['概览', '模型', '设置', '诊断']) assert.ok(src.includes("'" + tab + "'"), '缺少页签：' + tab)
})