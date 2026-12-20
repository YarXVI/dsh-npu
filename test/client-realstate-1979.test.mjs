/**
 * 1.9.79：**用真实 state 快照渲染面板**。
 *
 * 为什么要有这个文件：`client-harness.mjs` 的 `fixture()` 是手写的，形状与后端实际
 * 下发的 state 有明显出入（例如 updates 用 `available` 而前端读 `items`、startupArgs
 * 用 `args` 而前端读 `entries`、health 用 `at` 而后端给 `generatedAt`）。
 * 手写夹具撑得住「交互状态机」，但撑不住「前后端交接」——字段名错了测试照样全绿。
 *
 * 这里直接把运行中插件吐出的 state 存成夹具（已脱敏），渲染三个页签，断言：
 *   - 不抛异常；
 *   - 树上没有 undefined / NaN / [object Object]；
 *   - 后端确实下发了的东西，面板上真的看得见（配置警告、5 个槽位、落卡证据、Strata 版本）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { boot, response, text, byTestId } from './client-harness.mjs'

const real = JSON.parse(fs.readFileSync(new URL('./fixtures/state-real-1979.json', import.meta.url), 'utf8'))
/** 真实 /slots 端点响应（调用表的数据源，不在 state 里） */
const slotsReal = JSON.parse(fs.readFileSync(new URL('./fixtures/slots-real-1979.json', import.meta.url), 'utf8'))
/** 按 URL 分流：/slots 走单独夹具，其余都返回 state */
const fetchReal = (url) => response(String(url).includes('/slots') ? slotsReal : real)

function allText(app) {
  const out = []
  const walk = (n) => {
    if (n == null) return
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (typeof n === 'object') {
      if (n.props) walk(n.props.children)
      if (n.children) walk(n.children)
    }
  }
  walk(app.tree)
  return out.join(' ')
}

test('真实 state：三个页签都能渲染，且不出现 undefined / NaN / [object Object]', async () => {
  const app = await boot(fetchReal)
  const bad = []
  for (const id of ['start', 'models', 'settings']) {
    byTestId(app, 'dnp-tab-' + id).props.onClick()
    app.render()
    const body = allText(app)
    for (const needle of ['undefined', 'NaN', '[object Object]']) {
      if (body.includes(needle)) bad.push(id + ' → ' + needle)
    }
  }
  assert.deepEqual(bad, [], '面板上出现了未定义值：' + bad.join(' / '))
})

test('真实 state：配置自愈警告不再在面板顶部重复渲染（用户要求）', async () => {
  /**
   * 1.9.79：同一条「局域网免 token」在「设置 → 局域网访问」里已经有一份更具体的警告
   * （带同网段地址与处置建议），顶部再挂一个一模一样的卡片属于重复噪音，已删除。
   * 这里锁住「不再出现」，避免以后又被加回来。
   */
  const app = await boot(fetchReal)
  assert.ok(!byTestId(app, 'dnp-config-warnings'), '顶部不应再渲染「配置自愈警告」')
})

test('真实 state：启动页列出全部 5 个槽位，并标出 router 承载', async () => {
  const app = await boot(fetchReal)
  const body = allText(app)
  for (const id of ['vision', 'translate', 'memory', 'organize', 'chat']) {
    assert.ok(body.includes(id), '缺少槽位 ' + id)
  }
  assert.match(body, /共享|router/, 'router 承载的槽位要有「共享」标注')
})

test('真实 state：Strata 状态用 state.backends.strata（不是 securityOf 上的字段）', async () => {
  const app = await boot(fetchReal)
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const body = allText(app)
  assert.match(body, /Strata 0\.2\.28|已检测到 Strata/, '设置页应显示已探测到的 Strata 版本：' + body.slice(0, 300))
})

test('真实 state：模型页签的「启动参数」按钮必须可用（模型已在调用表里）', async () => {
  const app = await boot(fetchReal)
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const btns = app.nodes((n) => n.props && String(n.props['data-testid'] || '').startsWith('dnp-model-args-'))
  assert.ok(btns.length > 0, '模型页签应当有「启动参数」按钮')
  const enabled = btns.filter((b) => b.props.disabled !== true)
  assert.ok(enabled.length > 0,
    '模型已经在调用表里（5 个槽位），按钮不该全部禁用；实际 ' + btns.length + ' 个全部禁用')
})

test('真实 state：模型页签显示的模型数与后端 models 数组一致', async () => {
  const app = await boot(fetchReal)
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const body = allText(app)
  for (const m of real.models) {
    assert.ok(body.includes(String(m.name || m.file).replace(/\.gguf$/i, '')), '缺少模型行：' + (m.name || m.file))
  }
})

test('真实 state：槽位行带用途标签，且模型名仍然显示（1.9.76 不回退）', async () => {
  const app = await boot(fetchReal)
  // 2.0：槽位行把英文 role id 显示成用户看得懂的中文用途名。
  for (const [id, roleLabel, model] of [
    ['vision-llamacpp-cuda', '多模态识别', 'LFM3-Omni-2B-Q4_K_M'],
    ['memory-llamacpp-cuda', '向量检索', 'WeMM-Embedding-2B-Q4_K_M'],
  ]) {
    const row = text(byTestId(app, 'dnp-slot-' + id))
    assert.match(row, new RegExp(roleLabel), '缺用途标签：' + row)
    assert.match(row, new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), '缺模型名：' + row)
  }
})

test('真实 state：部分槽位未加载时必须给出「加载其余 N 个模型」入口', async () => {
  const app = await boot(fetchReal)
  const btn = byTestId(app, 'dnp-start-more')
  assert.ok(btn, '2 个槽位没加载，却没有「加载其余模型」按钮 —— 用户只能先停掉全部再重启')
  assert.match(text(btn), /加载其余 2 个模型/)
  assert.equal(btn.props.disabled, false)
  btn.props.onClick()
  app.render()
  const w = app.calls.filter((c) => c.options.method === 'POST' && String(c.url).includes('/backend'))
  assert.equal(w.length, 1)
  const body = JSON.parse(w[0].options.body)
  assert.equal(body.load, true, '必须带 load:true 才会真正拉起槽位')
  assert.equal(body.id, real.config.backendPref)
})

test('1.9.79 更新完成（running → done）时面板会主动再刷一次', async () => {
  const withProgress = (prog) => ({ ...real, updates: { ...real.updates, progress: prog } })
  let stateCalls = 0
  const fetcher = (url) => {
    if (String(url).includes('/slots')) return response(slotsReal)
    stateCalls += 1
    if (stateCalls === 1) return response(real)
    if (stateCalls === 2) return response(withProgress({ id: 'llamacpp', state: 'running', got: 10, total: 100 }))
    return response(withProgress({ id: 'llamacpp', state: 'done', finishedAt: Date.now() }))
  }
  const app = await boot(fetcher)
  const before = stateCalls
  app.poll()            // → running
  await new Promise((r) => setImmediate(r))
  app.render()
  app.poll()            // → done，应触发一次主动 refresh（absorb 里是 setTimeout(…, 0)）
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(stateCalls > before + 2, 'done 之后应多出一次主动 state 请求，实际 ' + stateCalls + ' 次')
})

test('1.9.79 模型页签有「整理模型目录」入口（新布局下仍可见）', async () => {
  const app = await boot(fetchReal)
  const btn = byTestId(app, 'dnp-mods-tidy')
  assert.ok(btn, '模型库卡片应有「整理模型目录」按钮')
  assert.match(text(btn), /整理模型目录/)
})

test('1.9.79 推理运行时卡片显示当前构建号（用户反馈「缺少显示」）', async () => {
  const withVer = JSON.parse(JSON.stringify(real))
  const be = (withVer.backends && withVer.backends.list || []).find((b) => b && b.id === 'llamacpp-cuda')
  assert.ok(be, '真实 state 夹具里应有 llamacpp-cuda')
  be.version = 'b13024'
  const app = await boot(() => response(withVer))
  const tag = byTestId(app, 'dnp-runtime-version-llamacpp-cuda')
  assert.ok(tag, '推理运行时卡片应显示构建号')
  assert.match(text(tag), /b13024/)
})

test('1.9.79 多卡提示「知道了」后持久化：dismissedHints 里有时不再渲染', async () => {
  // 默认（没点过）→ 提示在
  const plain = await boot(fetchReal)
  assert.ok(byTestId(plain, 'dnp-gpu-multivendor'), '没点过时应显示多卡提示')
  // 点过 → 从配置里读出来，不再渲染
  const dismissed = JSON.parse(JSON.stringify(real))
  dismissed.config.dismissedHints = ['multi-vendor-gpu']
  const app = await boot(() => response(dismissed))
  assert.ok(!byTestId(app, 'dnp-gpu-multivendor'), '点过「知道了」后刷新/重启都不应再出现')
})

test('1.9.79 推理运行时列出 Strata，且可在面板里安装/更新', async () => {
  // 夹具是 1.9.79 早前抓的，没有 backends.strata —— 这里注入一份与真机一致的探测结果
  const withStrata = JSON.parse(JSON.stringify(real))
  withStrata.backends.strata = { available: true, version: '0.2.28', root: 'D:\\DSHQK\\SuiXin\\runtimes\\Strata\\terminal\\0.1.75.0', python: 'D:\\DSHQK\\SuiXin\\runtimes\\Strata\\terminal\\0.1.75.0\\python\\python.exe', reason: '' }
  // 新行为：只有在后端确认有新版本时才展示更新按钮。
  withStrata.updates = { ...(withStrata.updates || {}), strata: { installed: true, current: '0.2.28', latest: '0.2.29', available: true, checked: true, checkedAt: Date.now(), error: '' } }
  const app = await boot(() => response(withStrata))
  const row = byTestId(app, 'dnp-runtime-strata')
  assert.ok(row, '推理运行时卡片应有 Strata 一行')
  const t = text(row)
  assert.match(t, /Strata/)
  // 真实 state 里 strata.available=true、version=0.2.28
  assert.match(t, /0\.2\.28/, '应显示 Strata 版本，实际：' + t.slice(0, 200))
  // 1.9.79：Strata 现在和 llama.cpp 一样能在面板里装/更新（官方 install.ps1 支持 STRATA_DATA_DIR）
  const btn = byTestId(app, 'dnp-runtime-update-strata')
  assert.ok(btn, '确认有新版本时 Strata 行应有更新按钮')
  assert.equal(text(btn).trim(), '安装更新', '更新按钮统一使用「安装更新」')
  assert.ok(byTestId(app, 'dnp-runtime-install-other-strata'), '已安装时应显示「安装其他版本」入口')
})
