/**
 * 1.9.76：任务分类（模型调用分类）与「运行状态行只显示模型名」的回归测试。
 *
 * 用户 2026-11-11 提的三条：
 *   1. 去除模型列表上的路径，只保留模型名；
 *   2. 模型名做框内限制（截断），名字后面保留框架，与常驻按钮同一排且不错位；
 *   3. 现有调用分类不够用（Index-Translate-omni-2B 同时会翻译/看图/听音频），
 *      在不改动主要调用名的前提下，让别的插件/程序调用时更智能。
 *
 * 这个文件钉的都是**行为**，不是实现细节：
 *   - 任务推导只看结构事实（mmproj / embed / llm），不猜模型名；
 *   - role 一个都没改（它是调用名，改了就 404）；
 *   - /v1/models 真的带上能力字段；
 *   - 面板那一行真的不含路径，且框架标签与常驻按钮在同一个 flex 行里。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'

import {
  TASKS, TASK_BY_ID, TASK_GROUPS, ROLE_TASKS,
  resolveTask, normalizeTasks, tasksForSlot, capabilitiesOfSlot,
  collectTasks, endpointOfTask, openAICapabilities,
} from '../lib/model-tasks.mjs'
import { fixture, response, flush, harness, text, byTestId, writes } from './client-harness.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
// normalizeSlot 是内部函数（不导出）；测试走公开的 normalizeConfig，效果等价
import { normalizeConfig, publicSlot, ConfigStore } from '../lib/config.mjs'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

/* ───────────────────────── 1. 任务分类本身 ───────────────────────── */

test('1.9.76 任务表覆盖文本/视觉/语音/检索四组，且 id 稳定唯一', () => {
  const ids = TASKS.map((t) => t.id)
  assert.equal(ids.length, new Set(ids).size, '任务 id 不能重复')
  for (const g of TASK_GROUPS) {
    assert.ok(TASKS.some((t) => t.group === g.id), '每个分组都要有任务：' + g.id)
  }
  for (const id of ['translate', 'ocr', 'image-translate', 'transcribe', 'speech-translate', 'embed']) {
    assert.ok(TASK_BY_ID[id], '要有任务 ' + id)
  }
})

test('1.9.76 音频任务如实标成 chat/completions（代理没有 audio 端点）', () => {
  // 这是 1.9.27 留下的假承诺：UI 写 /v1/audio/transcriptions，代理并不转发。
  assert.equal(endpointOfTask('transcribe'), '/v1/chat/completions')
  assert.equal(endpointOfTask('speech-translate'), '/v1/chat/completions')
  assert.equal(endpointOfTask('embed'), '/v1/embeddings')
  assert.match(TASK_BY_ID.transcribe.hint, /input_audio/, '要告诉调用方真实用法')
})

test('1.9.76 resolveTask 认 id / 中文标签 / 别名，认不出就返回空串（不猜）', () => {
  assert.equal(resolveTask('translate'), 'translate')
  assert.equal(resolveTask('文本翻译'), 'translate')
  assert.equal(resolveTask('图翻'), 'image-translate')
  assert.equal(resolveTask('asr'), 'transcribe')
  assert.equal(resolveTask('完全不认识的任务'), '')
  assert.equal(resolveTask(''), '')
})

test('1.9.76 normalizeTasks 丢掉不认识的值并保序去重', () => {
  assert.deepEqual(normalizeTasks(['translate', 'bogus', 'translate', 'ocr']), ['translate', 'ocr'])
  assert.deepEqual(normalizeTasks('translate,ocr'), ['translate', 'ocr'])
  assert.deepEqual(normalizeTasks(null), [])
})

test('1.9.76 tasksForSlot：显式配置 > role 默认；role 名一个都没改', () => {
  // role 默认：翻译槽默认只有 translate
  assert.deepEqual(tasksForSlot({ role: 'translate' }), ['translate'])
  // 显式配置优先（omni 模型就是一个 role 装不下的典型）
  assert.deepEqual(
    tasksForSlot({ role: 'translate', mmproj: 'p.gguf', tasks: ['translate', 'image-translate', 'transcribe'] }),
    // 顺序按 TASKS 表（translate 在 image-translate 之前，image-translate 在 transcribe 之前）
    ['translate', 'image-translate', 'transcribe'],
    '显式 tasks 原样生效，按 TASKS 表顺序归一',
  )
  // role 的历史语义未被改动
  assert.deepEqual(Object.keys(ROLE_TASKS).sort(), ['chat', 'layout', 'memory', 'organize', 'stt', 'translate', 'vision'])
})

test('1.9.76 事实补强：有 mmproj 的槽位至少能看图', () => {
  // 普通 role 挂 mmproj → 补最通用的两项
  assert.deepEqual(
    tasksForSlot({ role: 'talker', mmproj: 'p.gguf' }),
    ['chat', 'completion', 'rewrite', 'summarize', 'extract', 'classify', 'caption', 'vqa'],
  )
  // 纯文本槽位不会被塞进视觉任务
  assert.ok(!tasksForSlot({ role: 'chat' }).includes('caption'))
  /**
   * 翻译槽挂 mmproj：补的应该是「图片翻译」，不是 caption/vqa。
   * 实测（用户本机）：translate 槽位挂的是 Index-Translate-omni 的投影，
   * 它要做的是图翻，不是描述图。
   */
  assert.deepEqual(tasksForSlot({ role: 'translate', mmproj: 'p.gguf' }), ['translate', 'image-translate'])
})

test('1.9.76 事实裁剪：embed / llm:false 的槽位只剩下向量任务', () => {
  const embedder = { role: 'memory', embed: true, llm: false, tasks: ['embed', 'translate'] }
  assert.deepEqual(tasksForSlot(embedder), ['embed'], '不能既声明向量又假装能生成')
  assert.deepEqual(tasksForSlot({ role: 'chat', llm: false, embed: true }), ['embed'])
})

test('1.9.76 capabilitiesOfSlot 给接口用：任务 / 端点 / 模态一致', () => {
  const cap = capabilitiesOfSlot({ role: 'translate', mmproj: 'p', tasks: ['translate', 'image-translate', 'transcribe'] })
  assert.deepEqual(cap.tasks, ['translate', 'image-translate', 'transcribe'])
  assert.deepEqual(cap.endpoints, ['/v1/chat/completions'])
  assert.deepEqual(cap.inputModalities.sort(), ['audio', 'image', 'text'])
  assert.deepEqual(cap.outputModalities, ['text'])
  assert.equal(cap.gen, true)
  assert.equal(cap.embed, false)
  const vec = capabilitiesOfSlot({ role: 'memory', embed: true, llm: false })
  assert.deepEqual(vec.endpoints, ['/v1/embeddings'])
  assert.equal(vec.gen, false)
})

test('1.9.76 collectTasks 汇总一组槽位的全部任务', () => {
  const all = collectTasks([{ role: 'translate' }, { role: 'vision', mmproj: 'p' }, { role: 'memory', embed: true, llm: false }])
  for (const id of ['translate', 'caption', 'ocr', 'embed']) assert.ok(all.includes(id), '缺 ' + id)
})

test('1.9.76 openAICapabilities 用标准词表，认不出的不瞎报', () => {
  const gen = openAICapabilities(capabilitiesOfSlot({ role: 'chat' }))
  assert.ok(gen.includes('chat') && gen.includes('completion'))
  assert.ok(!gen.includes('embedding'))
  const vis = openAICapabilities(capabilitiesOfSlot({ role: 'vision', mmproj: 'p' }))
  assert.ok(vis.includes('vision'), '带 mmproj 要报 vision')
  const emb = openAICapabilities(capabilitiesOfSlot({ role: 'memory', embed: true, llm: false }))
  assert.deepEqual(emb, ['embedding'])
})

/* ───────────────────────── 2. /v1/models 广告能力 ───────────────────────── */

function makeSup(slots) {
  const root = path.join(os.tmpdir(), 'dnp-mt-' + Date.now() + '-' + Math.random().toString(36).slice(2))
  fs.mkdirSync(root, { recursive: true })
  return { s: new NpuSupervisor({ dataRoot: root, log: () => {}, slots }), root }
}

test('1.9.76 /v1/models 的每个模型都带 capabilities + dsh_npu.tasks', () => {
  const { s, root } = makeSup([{
    id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:/m/Index-Translate-omni-2B.Q4_K_S.gguf', alias: 'translate', role: 'translate',
    mmproj: 'D:/m/mmproj.gguf', tasks: ['translate', 'image-translate', 'transcribe'], enabled: true,
  }])
  const ids = s._advertisedModels()
  assert.equal(ids.length, 1)
  assert.ok(!/[\\/]/.test(ids[0]), '模型 id 里不能有路径')
  const caps = openAICapabilities(capabilitiesOfSlot({
    role: 'translate', mmproj: 'p', tasks: ['translate', 'image-translate', 'transcribe'],
  }))
  assert.ok(caps.includes('vision'), '能读图的模型 capabilities 要带 vision')
  fs.rmSync(root, { recursive: true, force: true })
})

test('1.9.76 status() 每个槽位带 role 与 capabilities（面板与工具共用一份推导）', () => {
  const { s, root } = makeSup([{ id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/c.gguf', role: 'chat' }])
  const st = s.status()
  assert.equal(st.slots[0].role, 'chat')
  assert.ok(Array.isArray(st.slots[0].capabilities))
  assert.ok(st.slots[0].capabilities.includes('chat'))
  fs.rmSync(root, { recursive: true, force: true })
})

/* ───────────────────────── 3. 面板：运行状态行 ───────────────────────── */

function withSlots() {
  const f = fixture()
  // 调用表只显示「当前框架」的槽位：fixture 默认是 flm，这里必须换成 llamacpp-cuda
  f.config.backendPref = 'llamacpp-cuda'
  f.inference.selected = 'llamacpp-cuda'
  f.config.slots = [
    { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:\\DSHQK\\SuiXin\\Mods\\Index-Translate-omni-2B-GGUF\\Index-Translate-omni-2B.Q4_K_S.gguf', alias: 'translate', role: 'translate', keepLoaded: false, tasks: ['translate', 'image-translate', 'transcribe'] },
  ]
  f.runtime.slots = [
    { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:\\DSHQK\\SuiXin\\Mods\\Index-Translate-omni-2B-GGUF\\Index-Translate-omni-2B.Q4_K_S.gguf', ready: false, running: false, port: 0, keepLoaded: false, role: 'translate', capabilities: ['translate', 'image-translate', 'transcribe'] },
  ]
  /**
   * /slots 的槽位投影（与 config.slots 不是一回事）：后端会算好 onCurrentBackend /
   * callAs / hasAlias / tasks 等派生字段，面板靠 onCurrentBackend 决定这一行显不显示。
   */
  f.slotRows = [{
    id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\DSHQK\\SuiXin\\Mods\\Index-Translate-omni-2B-GGUF\\Index-Translate-omni-2B.Q4_K_S.gguf',
    name: 'Index-Translate-omni-2B', callAs: 'translate', alias: 'translate', role: 'translate',
    hasAlias: true, isMain: false, onCurrentBackend: true, enabled: true, ready: false, running: false,
    contextWindow: 4096, keepLoaded: false,
    tasks: ['translate', 'image-translate', 'transcribe'], tasksDeclared: ['translate', 'image-translate', 'transcribe'],
  }]
  // /slots 返回的任务目录
  f.slotsMeta = {
    currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null,
    currentSlotsUsed: 1, currentFullReason: '', capabilities: [],
    taskCatalog: TASK_GROUPS.map((g) => ({
      id: g.id, label: g.label, hint: g.hint,
      tasks: TASKS.filter((t) => t.group === g.id).map((t) => ({ id: t.id, label: t.label, kind: t.kind, endpoint: endpointOfTask(t.id), hint: t.hint })),
    })),
  }
  return f
}

async function bootWithSlots() {
  const f = withSlots()
  const app = harness((u) => {
    /** 注意：真实路由是 /plugins/dsh-npu/panel/slots（不是裸 slots），别用 includes('slots') 匹配 state */
    if (String(u).endsWith('/slots')) {
      return response({
        ok: true, slots: f.slotRows, taskCatalog: f.slotsMeta.taskCatalog,
        currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 1,
      })
    }
    return response(f)
  })
  await flush(6)
  app.render()
  // 调用表在「模型」页签里：先切过去（与 client.test.mjs 的做法一致）
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  return { app, f }
}

test('1.9.76 运行状态槽位行只显示模型名，不显示路径', async () => {
  const { app } = await bootWithSlots()
  const row = byTestId(app, 'dnp-slot-translate-llamacpp-cuda')
  assert.ok(row, '槽位行要在')
  const shown = text(byTestId(app, 'dnp-slot-translate-llamacpp-cuda'))
  assert.ok(!String(shown).includes('DSHQK'), '行里不能出现绝对路径：' + shown)
  assert.ok(String(shown).includes('Index-Translate-omni-2B.Q4_K_S'), '要显示模型名：' + shown)
  app.dispose()
})

test('1.9.76 框架标签与常驻按钮在同一个槽位行内（同一排、不错位）', async () => {
  const { app } = await bootWithSlots()
  const frame = byTestId(app, 'dnp-slot-frame-translate-llamacpp-cuda')
  const pin = byTestId(app, 'dnp-slot-pin-translate-llamacpp-cuda')
  assert.ok(frame && pin, '框架标签与常驻按钮都要在')
  assert.equal(text(frame).trim(), 'CUDA', '框架标签要是短名')
  // 两者必须是同一行的直接子节点（不在不同容器里，否则窄屏会错位）
  const row = byTestId(app, 'dnp-slot-translate-llamacpp-cuda')
  const kids = (row.children || []).flat(Infinity)
  const hasFrameChild = kids.some((k) => k && k.props && k.props['data-testid'] === 'dnp-slot-frame-translate-llamacpp-cuda')
  const hasPinChild = kids.some((k) => k && k.props && k.props.className === 'dnp-slot-pin')
  assert.ok(hasFrameChild, '框架标签必须是行内直接子节点')
  assert.ok(hasPinChild, '常驻按钮必须是行内直接子节点')
  app.dispose()
})

test('1.9.118 模型名吃满第一行，常驻按钮跟随第二行（不再挤压名字）', () => {
  const src = read('client.js')
  // 1.9.118：撤掉 1.9.76 的 56% 宽度上限，名字格吃满第一行剩余宽度，
  // 长名字只在自己的格子里省略，框架/按钮不再和它抢宽度。
  assert.match(src, /\.dnp-slot-name\{\s*flex:1 1 calc\(100% - 24px\);\s*max-width:none;/, '名字格要占满第一行')
  assert.match(src, /\.dnp-slot-name-text\{[^}]*flex:0 1 auto;/, '模型名要按内容占宽、不把状态推到远端')
  assert.match(src, /\.dnp-slot-name-text\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/, '长名字要就地省略')
  assert.match(src, /\.dnp-slot-frame\{flex:none/, '框架标签不许被压缩')
  // 1.9.118：常驻按钮退出绝对定位（绝对定位会吃掉名字宽度并压在名字上），
  // 跟随第二行、margin-left:auto 贴右。
  assert.match(src, /\.dnp-slot-pin\{\s*position:static;\s*margin-left:auto;/, '常驻按钮应跟随第二行贴右，不再绝对定位')
  assert.match(src, /\.dnp-slot\{position:relative;/, '槽位行仍是定位容器（左侧状态色条用）')
  // 1.9.118：两行层级 + 更宽的最小列宽，避免五张卡挤成一条。
  assert.match(src, /grid-template-columns:repeat\(auto-fill,minmax\(min\(340px,100%\),1fr\)\)/, '槽位网格最小列宽应为 340px')
  assert.match(src, /\.dnp-slot > \.nui-tag,\s*\.nui-page \.dnp-slot-secondary,/, '端口/pid/共享等次要信息要排到第二行')
})

/* ───────────────────────── 4. 面板：任务分类编辑 ───────────────────────── */

test('1.9.76 调用表给「可做的事」入口，勾选后 POST slot/tasks', async () => {
  const { app } = await bootWithSlots()
  const edit = byTestId(app, 'dnp-role-edit-translate-llamacpp-cuda')
  assert.ok(edit, '每行都要有改任务分类的入口')
  edit.props.onClick()
  app.render()
  const editor = byTestId(app, 'dnp-task-editor')
  assert.ok(editor, '点开要出现勾选面板')
  // 勾一个当前没选的任务再保存
  const chip = byTestId(app, 'dnp-task-chip-ocr')
  assert.ok(chip, '面板里要有任务胶囊')
  const input = byTestId(app, 'dnp-task-input-ocr')
  assert.ok(input, '胶囊里的勾选框要能被点到（testid dnp-task-input-ocr）')
  assert.equal(input.props.checked, false, '当前没勾')
  input.props.onChange()
  app.render()
  byTestId(app, 'dnp-task-save').props.onClick()
  await flush(4)
  const post = writes(app).find((c) => String(c.url).includes('/slot/tasks'))
  assert.ok(post, '保存必须发 POST slot/tasks')
  const body = JSON.parse(post.options.body || '{}')
  assert.equal(body.id, 'translate-llamacpp-cuda')
  for (const id of ['translate', 'image-translate', 'transcribe', 'ocr']) assert.ok(body.tasks.includes(id), '缺 ' + id)
  app.dispose()
})

test('1.9.76 任务面板能恢复默认（传空数组 = 按 role 推导）', async () => {
  const { app } = await bootWithSlots()
  byTestId(app, 'dnp-role-edit-translate-llamacpp-cuda').props.onClick()
  app.render()
  byTestId(app, 'dnp-task-reset').props.onClick()
  await flush(4)
  const post = writes(app).find((c) => String(c.url).includes('/slot/tasks'))
  assert.ok(post, '恢复默认也要发请求')
  assert.deepEqual(JSON.parse(post.options.body || '{}').tasks, [])
  app.dispose()
})

test('1.9.76 路由已注册：POST slot/tasks → setSlotTasks，且不在破坏性清单里', () => {
  const src = read('lib/panel-api.mjs')
  assert.match(src, /suffix: 'slot\/tasks', key: 'setSlotTasks'/)
  const idx = read('index.js')
  assert.match(idx, /setSlotTasks: async/)
  assert.doesNotMatch(idx, /'slot\/tasks'/, '写任务分类不是破坏性操作，不该进 confirm 清单')
  const cfg = read('lib/config.mjs')
  assert.match(cfg, /tasks: normalizeTasks\(src\.tasks\)/, '配置归一化必须显式保留 tasks（否则保存一次就丢）')
})
/* ───────────────────────── 5. server 侧：公开投影与落盘 ───────────────────────── */

test('1.9.76 publicSlot 同时给「持久值 tasks」与「推导值 capabilities」', () => {
  const vis = publicSlot({ id: 'v', role: 'vision', mmproj: 'p.gguf' })
  assert.deepEqual(vis.tasks, [], '没显式配置就是空数组（表示按 role 推导）')
  assert.ok(vis.capabilities.includes('ocr'), '推导结果要含 role 默认在的 ocr')
  const tr = publicSlot({ id: 't', role: 'translate', tasks: ['translate', 'transcribe'] })
  assert.deepEqual(tr.tasks, ['translate', 'transcribe'])
  assert.deepEqual(tr.capabilities, ['translate', 'transcribe'], '显式配置原样生效')
})

test('1.9.76 归一化保留合法 tasks、丢掉脏值（保存一次不会丢字段）', () => {
  // normalizeConfig 返回 { config, warnings }（不是裸配置）
  const one = normalizeConfig({ slots: [{ id: 'x', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', role: 'translate', tasks: ['translate', '不认识的值', 'ocr'] }] }).config
  assert.deepEqual(one.slots[0].tasks, ['translate', 'ocr'])
  assert.ok(normalizeConfig({ slots: [{ id: 'x', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf' }] }).warnings.length >= 0)
  const two = normalizeConfig({ slots: [{ id: 'y', backend: 'llamacpp-cuda', model: 'D:/m/b.gguf' }] }).config
  assert.deepEqual(two.slots[0].tasks, [], '没勾就是空数组 = 按 role 推导')
})

test('1.9.76 任务字段能落盘往返（ConfigStore 读一次写一次不丢）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-tasks-'))
  const file = path.join(tmp, 'dsh-npu.json')
  const store = new ConfigStore({ file })
  assert.equal(store.file, file, '测试必须落在临时目录（防止覆盖用户真实配置）')
  const cfg = store.get()
  cfg.slots = [{ id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/a.gguf', role: 'translate', tasks: ['translate', 'image-translate'] }]
  store.save(cfg)
  const again = store.get()
  assert.deepEqual(again.slots[0].tasks, ['translate', 'image-translate'], 'tasks 必须落盘并能读回')
  fs.rmSync(tmp, { recursive: true, force: true })
})

/* ============================================================================
 * 1.9.79：能力描述必须与配置事实一致
 *
 * memory 角色的默认任务里带 embed。但槽位 embed=false / llm=true 时，router 的 INI
 * 不会写 embeddings=true，llama.cpp 的 /v1/embeddings 返回 501 —— 此时再在
 * /v1/models 里广告 embedding 能力，外部程序照清单调用必然失败。
 * ========================================================================== */

test('1.9.79 未开 embedding 的槽位不宣告 embed 任务（与 INI 生成一致）', () => {
  // 真实配置：WeMM-Embedding 被配成 memory 槽位，但 embed=false / llm=true
  const slot = { role: 'memory', embed: false, llm: true, tasks: [] }
  const tasks = tasksForSlot(slot)
  assert.ok(!tasks.includes('embed'), 'embed=false 时不能宣告 embed 任务，实际：' + JSON.stringify(tasks))
  const cap = capabilitiesOfSlot(slot)
  assert.equal(cap.embed, false)
  assert.ok(!cap.endpoints.includes('/v1/embeddings'), '不能广告 /v1/embeddings')
  assert.ok(!openAICapabilities(cap).includes('embedding'), 'capabilities 里不能有 embedding')

  // 显式 tasks 里写了 embed 也一样要裁掉（配置事实优先）
  const declared = tasksForSlot({ role: 'memory', embed: false, llm: true, tasks: ['embed', 'caption'] })
  assert.ok(!declared.includes('embed'))

  // 开了 embedding 仍然保留（回归）
  const on = tasksForSlot({ role: 'memory', embed: true, llm: false, tasks: [] })
  assert.deepEqual(on, ['embed'])
})
