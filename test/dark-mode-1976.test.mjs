/**
 * 1.9.76 修：**深色模式选项异常**。
 *
 * 用户截图（暗色）：任务分类面板里，每条「任务胶囊」整块发白、勾选框整块发白、
 * 勾几乎看不见；文字压在白底上读不出来。
 *
 * 复盘三层根因（都在上一版新加的 CSS 里）：
 *   ① .dnp-task-chip 写了 background:#fff —— **裸色字面量**，不随深浅色切换。
 *      面板铁律第 2 条明写「颜色字面量只许出现在 var() 的 fallback 里」。
 *   ② 勾选框用原生 <input type=checkbox>：配色由浏览器 color-scheme 决定，
 *      宿主的 html{color-scheme} 与 UA 控件配色可能不同步，暗色下方块仍是白砖。
 *      面板铁律第 5 条本来要求「图标一律内联 SVG + currentColor」。
 *   ③ 预览没加载宿主**完整** token（只抽 alias 色板，漏了 static 色板与 base 层），
 *      var() 全吃 fallback —— 预览里卡片底是 #fff。那是预览错，不是代码错；
 *      但预览骗人才是真正的风险。
 *
 * 这组测试把三件事钉死。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

import { fixture, response, flush, harness, byTestId } from './client-harness.mjs'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

const BACKTICK = String.fromCharCode(96)

/** 取出两个 CSS 模板体（去掉注释：注释里的示例不算代码） */
function cssBodies(src) {
  const out = []
  for (const name of ['TOOLKIT_CSS', 'PANEL_CSS']) {
    const mark = 'const ' + name + ' = String.raw' + BACKTICK
    const i = src.indexOf(mark)
    assert.ok(i > 0, '应有 ' + name)
    const start = i + mark.length
    let j = start
    while (j < src.length && !(src[j] === BACKTICK && src[j - 1] !== '\\')) j += 1
    out.push({ name, body: src.slice(start, j).replace(/\/\*[\s\S]*?\*\//g, '') })
  }
  return out
}

test('1.9.76 面板 CSS 里不许出现裸颜色字面量（颜色只能进 var 的 fallback）', () => {
  const bare = []
  for (const { name, body } of cssBodies(read('client.js'))) {
    const lines = body.split('\n')
    lines.forEach((raw, i) => {
      // 逐行剥掉 var() 的 fallback（按括号配平，只留逗号前的 token 名）
      let stripped = raw
      for (let guard = 0; guard < 40; guard += 1) {
        const v = stripped.indexOf('var(')
        if (v < 0) break
        let depth = 1
        let j = v + 4
        while (j < stripped.length && depth > 0) {
          if (stripped[j] === '(') depth += 1
          else if (stripped[j] === ')') depth -= 1
          j += 1
        }
        stripped = stripped.slice(0, v) + '\u00a7var\u00a7' + stripped.slice(j)
      }
      const hit = /^\s*[^/]*?(#[0-9a-fA-F]{3,8}|rgba?\s*\(|hsla?\s*\()/.exec(stripped)
      if (hit) bare.push(name + ':' + (i + 1) + '  ' + raw.trim().slice(0, 120))
    })
  }
  assert.deepEqual(bare, [], '发现裸颜色字面量（暗色下不会跟着变）：\n' + bare.join('\n'))
})

test('1.9.76 任务胶囊底色来自 token，不许写死 #fff', () => {
  const src = read('client.js')
  const rule = /\.dnp-task-chip\{[^}]*\}/.exec(src)
  assert.ok(rule, '应有 .dnp-task-chip 规则')
  assert.match(rule[0], /background:var\(--dsw-alias-/, '胶囊底色必须来自 --dsw-alias-* token')
})

test('1.9.76 勾选框自绘（inline SVG），不再由 UA 画那个方块', () => {
  const src = read('client.js')
  assert.match(src, /'dnp-task-box'/, '要有自绘方块类名')
  const rule = /\.nui-page \.dnp-task-chip input\{[^}]*\}/.exec(src)
  assert.ok(rule, '应有 input 覆盖规则')
  assert.match(rule[0], /opacity:0/, 'input 必须透明覆盖（否则会双重绘制）')
  assert.match(rule[0], /inset:0/, 'input 要铺满方块位置')
})

test('1.9.76 暗色渲染：胶囊里有自绘方块，真实 input 仍在（键盘/读屏可用）', async () => {
  const f = fixture()
  f.config.backendPref = 'llamacpp-cuda'
  f.inference.selected = 'llamacpp-cuda'
  f.config.slots = [{ id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', alias: 'translate', role: 'translate', tasks: ['translate', 'image-translate'] }]
  f.runtime.slots = [{ id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', ready: false, running: false, port: 0, role: 'translate', capabilities: ['translate'] }]
  const rows = [{
    id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', name: 'translate', callAs: 'translate',
    alias: 'translate', role: 'translate', hasAlias: true, isMain: false, onCurrentBackend: true, enabled: true,
    ready: false, running: false, contextWindow: 4096, keepLoaded: false, dupOf: '', lastError: null,
    tasks: ['translate', 'image-translate'], tasksDeclared: ['translate', 'image-translate'],
  }]
  const taskCatalog = [{ id: 'text', label: '对话与整理', hint: '', tasks: [{ id: 'chat', label: '工具对话', kind: 'gen', endpoint: '', hint: '', default_roles: ['chat'] }] }]
  const app = harness((u) => (String(u).endsWith('/slots')
    ? response({ ok: true, slots: rows, taskCatalog, currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 1, capabilities: [] })
    : response(f)))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-role-edit-translate-llamacpp-cuda').props.onClick()
  app.render()
  const box = app.nodes((n) => n.props && n.props.className === 'dnp-task-box')
  const input = byTestId(app, 'dnp-task-input-chat')
  assert.ok(box.length >= 1, '胶囊里必须有自绘方块')
  assert.ok(input, '真实 input 必须还在（键盘/读屏/点按都靠它）')
  assert.equal(input.props.type, 'checkbox')
  app.dispose()
})

test('1.9.76 预览工具必须加载完整 token（否则预览会骗人）', () => {
  const src = read('tools/render-panel.mjs')
  assert.match(src, /docs\/tokens\.css/, '预览要注入宿主抽出的 token')
  assert.match(src, /data-ds-dark-theme/, '预览要能切暗色（默认暗色）')
  const ext = read('tools/extract-tokens.mjs')
  for (const marker of ['--dsw-radius-sm', 'settings-card-fill', '--dsw-static-amber-100']) {
    assert.ok(ext.includes(marker), '提取脚本必须包含基础层与静态色板：' + marker)
  }
})
