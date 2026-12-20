/**
 * 1.9.76 修：**「点哪里都选中向量检索」**。
 *
 * 用户实测（暗色截图）：任务分类面板里无论点哪个胶囊，最后勾上的都是「向量检索」。
 *
 * ## 根因
 *
 * 上一版把勾选框改成「自绘方块 + 真实 input 透明覆盖」，写法是：
 *
 *     .dnp-task-chip input { position:absolute; inset:0; width:100%; height:100%; opacity:0 }
 *
 * 少了一件事：**胶囊自己没有定位上下文**。.dnp-task-chip 只有 display:inline-flex
 * 这些属性，没有 position。于是 inset:0 相对的是更远的祖先（最终落到视口/面板），
 * 十几个透明 input 全部变成**全屏大小并互相重叠**；而它们按渲染顺序堆叠，
 * 最上层恒定是最后渲染的那一个 —— 也就是任务表里的最后一项「向量检索」。
 * 所以点哪里都命中它。
 *
 * ## 为什么原来的测试没抓住
 *
 * 上一版的断言只有两条：input 存在、opacity:0。**两条都成立** —— 这个 bug
 * 不需要 input 长得不对，只需要它「量出来不对」。静态断言看不到布局。
 * 教训：改命中的东西（点击区域、层级、遮挡）必须验证**几何**，不能只验证存在。
 *
 * 这组测试锁住三件事：
 *   1. 胶囊必须有定位上下文（absolute 子元素的最近定位祖先）；
 *   2. 任何以「X input{position:absolute}」出现的规则，X 必须有 position；
 *   3. 覆盖用的 input 不许靠 z-index 之类叠到别人上面（那是治标）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

/** 取某条 CSS 规则体（选择器精确匹配，取第一个） */
function ruleBody(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(src)
  return m ? m[1] : null
}

test('1.9.76 任务胶囊必须是定位上下文（否则透明 input 会铺满整个面板并互相重叠）', () => {
  const chip = ruleBody('.nui-page .dnp-task-chip')
  assert.ok(chip, '应有 .dnp-task-chip 规则')
  assert.match(chip, /position:relative/, '胶囊必须是 position:relative —— absolute 的 input 要相对它定位')
  assert.doesNotMatch(chip, /position:(?:static|absolute|fixed)/, '胶囊本身不该是 static/absolute/fixed')
})

test('1.9.76 覆盖 input 必须锚在自己的胶囊上（inset:0 + 铺满 + 只靠 opacity 隐藏）', () => {
  const input = ruleBody('.nui-page .dnp-task-chip input')
  assert.ok(input, '应有 input 覆盖规则')
  assert.match(input, /position:absolute/, 'input 用绝对定位贴在胶囊上')
  assert.match(input, /inset:0/, '四边贴齐胶囊')
  assert.match(input, /opacity:0/, '必须用 opacity 隐藏（display:none 会让它点不到）')
  assert.doesNotMatch(input, /z-index/, '不该靠 z-index 叠到别人上面（那是治标）')
})

test('1.9.76 全文件：凡「X input{position:absolute}」的规则，X 必须有定位上下文', () => {
  /**
   * 通用守卫：同样的坑换一个组件还会再犯。
   * 扫所有「<父选择器> input{...position:absolute...}」，要求父选择器那条规则的
   * 主体里有 position:relative / absolute / fixed。
   */
  const re = /([.#][^{,\n]+?(?: input))\{([^}]*)\}/g
  const offenders = []
  let m
  while ((m = re.exec(src)) !== null) {
    const parentSel = m[1].replace(/\s+input$/, '').trim()
    const body = m[2]
    if (!/position:\s*absolute/.test(body)) continue
    const parentBody = ruleBody(parentSel)
    if (!parentBody || !/position:\s*(relative|absolute|fixed)/.test(parentBody)) {
      offenders.push(parentSel + ' → input 是 absolute，但 ' + (parentBody ? '父规则没有 position' : '父规则不存在'))
    }
  }
  assert.deepEqual(offenders, [], '绝对定位的 input 必须锚在有定位上下文的父元素上：\n' + offenders.join('\n'))
})

test('1.9.76 每个胶囊只对应自己的勾选状态（不能全挂在最后一项上）', async () => {
  const { fixture, response, flush, harness, byTestId } = await import('./client-harness.mjs')
  const f = fixture()
  f.config.backendPref = 'llamacpp-cuda'
  f.inference.selected = 'llamacpp-cuda'
  f.config.slots = [{ id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', alias: 'translate', role: 'translate', tasks: ['translate'] }]
  f.runtime.slots = [{ id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', ready: false, running: false, port: 0, role: 'translate', capabilities: ['translate'] }]
  const rows = [{
    id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', name: 'translate', callAs: 'translate',
    alias: 'translate', role: 'translate', hasAlias: true, isMain: false, onCurrentBackend: true, enabled: true,
    ready: false, running: false, contextWindow: 4096, keepLoaded: false, dupOf: '', lastError: null,
    tasks: ['translate'], tasksDeclared: ['translate'],
  }]
  const taskCatalog = [{
    id: 'text', label: '对话与整理', hint: '',
    tasks: [
      { id: 'chat', label: '工具对话', kind: 'gen', endpoint: '', hint: '', default_roles: ['chat'] },
      { id: 'translate', label: '文本翻译', kind: 'gen', endpoint: '', hint: '', default_roles: ['translate'] },
    ],
  }, {
    id: 'retrieval', label: '检索', hint: '',
    tasks: [{ id: 'embed', label: '向量检索', kind: 'embed', endpoint: '', hint: '', default_roles: ['memory'] }],
  }]
  const app = harness((u) => (String(u).endsWith('/slots')
    ? response({ ok: true, slots: rows, taskCatalog, currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 1, capabilities: [] })
    : response(f)))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-role-edit-translate-llamacpp-cuda').props.onClick()
  app.render()

  for (const [id, expected] of [['chat', false], ['translate', true], ['embed', false]]) {
    const input = byTestId(app, 'dnp-task-input-' + id)
    assert.ok(input, '缺 input：' + id)
    assert.equal(input.props.checked, expected, id + ' 的勾选态不对（这正是「点哪都选中向量检索」的静态表现）')
    const chip = byTestId(app, 'dnp-task-chip-' + id)
    assert.equal(chip.props['data-on'], expected ? '1' : '0', id + ' 的 data-on 与勾选态不一致')
  }
  app.dispose()
})
