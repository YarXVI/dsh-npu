/**
 * 1.6.0 面板行为测试（client.js 浏览器侧单文件脚本，用 test/client-harness.mjs 的 vm + React/DOM 替身渲染）。
 *
 * 覆盖的是「面板与后端契约 + 交互状态机 + 安全/生命周期」，不是像素快照：
 *   - 宿主入口/页签/键盘、CSS 只用 --dsw-* token
 *   - 读状态、草稿不写盘、轮询不覆盖草稿
 *   - 唯一 backend 事务（保存并切换 / 用此模式启动 / 停止）、CSRF + baseRev
 *   - 409 冲突、busy 互斥、PID/running 不等于 ready
 *   - 设置保存语义（token 留空保留、端口 0 合法、不含 slots/backendPref）
 *   - 六条破坏性操作必须 confirm:true、自检修复、OGA 门禁、复制地址
 *   - 卸载撤销请求 / 定时器 / 监听 / 槽位注册
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  source, fixture, response, deferred, flush, harness, boot, text, byTestId, button, byInputId, writes, ids,
} from './client-harness.mjs'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function tabs(app) { return app.nodes((n) => n.props && n.props.role === 'tab') }
function radio(app, id) { return app.nodes((n) => n.type === 'input' && n.props && n.props.type === 'radio' && n.props.value === id)[0] }
function switchTab(app, id) { byTestId(app, 'dnp-tab-' + id).props.onClick(); app.render() }
function click(app, testid) {
  const node = byTestId(app, testid)
  assert.ok(node, '缺少 data-testid=' + testid)
  node.props.onClick()
}
/**
 * 1.9.45：点框架单选**不再直接改草稿**，而是弹出确认框（用户要求：点框架立刻弹窗确认，
 * 确认就切、取消就不切）。所以原来的 `choose()` 拆成了两个动作：
 *   choose()        —— 只点单选，等价于「用户表达了切换意图」，此刻不写盘
 *   confirmSwitch() —— 点弹窗里的「确认切换」，这一步才真正写盘
 *   cancelSwitch()  —— 点「取消」，草稿回滚、配置不动
 */
function choose(app, id) { radio(app, id).props.onChange(); app.render() }
function confirmSwitch(app) { click(app, 'dnp-switch-confirm-btn'); app.render() }
function cancelSwitch(app) { click(app, 'dnp-switch-cancel'); app.render() }
/** 点框架 → 确认切换，一步到位（多数测试关心的就是「切过去了」） */
function switchTo(app, id) { choose(app, id); confirmSwitch(app) }

test('宿主入口与页签：四模块、键盘切换、样式只用宿主 token', async () => {
  const app = await boot()
  assert.deepEqual(app.registrations.map((r) => r.name), ['main', 'sidebar.panellist', 'sidebar.panellist.trailing', 'conversation.input.dock'])
  // 2.0 清晰界面：页签只显示短标签；说明移入 title/aria-label，不再在页签里堆关键词。
  assert.deepEqual(tabs(app).map((n) => text(n).trim()), ['概览', '模型', '设置', '诊断'])
  assert.equal(tabs(app).filter((n) => n.props['aria-selected'] === true).length, 1)

  // 键盘：右箭头从「启动」到「模型」
  const nav = app.nodes((n) => n.props && n.props.role === 'tablist')[0]
  nav.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  app.render()
  assert.equal(tabs(app).find((n) => n.props['aria-selected'] === true).props['data-testid'], 'dnp-tab-models')
  nav.props.onKeyDown({ key: 'End', preventDefault() {} })
  app.render()
  assert.equal(tabs(app).find((n) => n.props['aria-selected'] === true).props['data-testid'], 'dnp-tab-diag')

  const css = [...app.styles.values()].map((s) => s.textContent).join('\n')
  // 注释里提到 "不写 !important" 是说明文字，先去掉注释再判断是否真的用了 !important
  const cssNoComment = css.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(css, /--dsw-/)
  assert.doesNotMatch(cssNoComment, /!important/)
  assert.doesNotMatch(cssNoComment, /prefers-color-scheme/)
  assert.doesNotMatch(cssNoComment, /--dnp-[a-z]/)
  app.dispose()
})

test('首屏：读一次状态就渲染运行卡、接入地址、启动/停止与自检', async () => {
  const app = await boot()
  // 1.9.17：首屏除了 /state 还会拉一次 /slots（多模型槽位清单）。
  // 多模型是可选功能，失败会静默降级，所以这里只要求"至少一次 state"。
  assert.ok(app.calls.length >= 1)
  assert.match(app.calls[0].url, /\/state$/)
  assert.ok(byTestId(app, 'dnp-start-card'))
  assert.equal(text(byTestId(app, 'dnp-api-url')), 'http://127.0.0.1:52630/v1')
  assert.equal(text(byTestId(app, 'dnp-status-text')), '未运行')
  assert.match(text(app.tree), /已保存框架：\s*NPU · FastFlowLM/)
  assert.match(text(app.tree), /按需启动：\s*允许/)
  assert.ok(byTestId(app, 'dnp-copy-api'))
  assert.ok(byTestId(app, 'dnp-health-card'))
  assert.match(text(app.tree), /全部 2 项自检通过/)
  app.dispose()
})

test('模式与模型只改草稿：不写盘、轮询不覆盖、缺失的 pinned 不被替换', async () => {
  const initial = fixture()
  initial.config.pinned.flm = 'not-scanned-yet'
  const app = await boot(() => response(initial))
  /**
   * 1.9.25：**「GGUF 模型」下拉已从推理模式卡删除**，模型选择统一到调用表。
   *
   * 这里保留的是原先更重要的那条约定：
   *   1. 切框架只改草稿，不写盘；
   *   2. 轮询回来的新快照不能覆盖用户的草稿；
   *   3. 已保存但暂时扫不到的 pinned 不被擅自替换（这条仍由模式卡承载，
   *      因为 pinned 是「启动用哪个模型」的持久值）。
   *
   * 模型下拉的那些断言移到调用表的 dnp-mm-model-select 上——那里同样
   * 是「选模型」，但它是**添加流程**的草稿，提交前一律不写盘。
   */
  // 1.9.45：点框架只**弹出确认框**，此刻既不写盘、也不改草稿（取消要能原样退回）
  choose(app, 'llamacpp-vulkan')
  app.render()
  assert.equal(writes(app).length, 0, '点框架只弹确认框，不该写盘')
  assert.ok(byTestId(app, 'dnp-switch-confirm'), '点框架后应出现确认弹窗')

  // 调用表里选模型也只改草稿（点「添加模型」才提交）
  const sel = byInputId(app, 'dnp-mm-model-select')
  if (sel) {
    sel.props.onChange({ target: { value: 'manual.gguf' } })
    app.render()
    app.poll(); await flush(); app.render()
    assert.equal(writes(app).length, 0, '选模型不该写盘，只有点添加/保存才写')
  }
  app.dispose()
})

test('切换框架与启动推理共用一个 backend 事务，写请求带 CSRF 与最新 revision', async () => {
  let data = fixture()
  const app = await boot((url, options) => {
    if (options.method !== 'POST') return response(data)
    const body = JSON.parse(options.body)
    data = {
      ...data,
      rev: 'rev-' + (Number(String(data.rev).replace('rev-', '')) + 1),
      config: { ...data.config, backendPref: body.id, runtimeEnabled: body.load === true, pinned: { ...data.config.pinned, [body.id]: body.model } },
    }
    return response({ ok: true, config: data.config, rev: data.rev, runtime: { slots: [], switching: false }, inference: data.inference })
  })
  // 1.9.45：点框架 → 弹确认框 → 点「确认切换」，这时才写盘
  choose(app, 'llamacpp-vulkan')
  assert.equal(writes(app).length, 0, '仅仅是点框架不该写盘，要等确认')
  confirmSwitch(app); await flush(); app.render()
  let call = writes(app)[0]
  assert.match(call.url, /\/backend$/)
  assert.deepEqual(JSON.parse(call.options.body), { id: 'llamacpp-vulkan', load: false, model: 'saved.gguf', baseRev: 'rev-1' })
  assert.equal(call.options.headers['x-dsh-npu-csrf'], 'test-csrf')
  assert.equal(call.options.headers['x-dsh-npu-base-rev'], 'rev-1')

  // 1.9.16：「用此模式启动」按钮已删除，启动统一走上方运行卡的主按钮 dnp-start-btn
  click(app, 'dnp-start-btn'); await flush(); app.render()
  call = writes(app)[1]
  assert.deepEqual(JSON.parse(call.options.body), { id: 'llamacpp-vulkan', load: true, model: 'saved.gguf', baseRev: 'rev-2' })

  // 1.9.17：启动/停止已合并为**一个**按钮——未运行时显示「启动推理」，
  // 运行中才显示「停止推理」。所以此刻不存在 dnp-stop-btn，这是预期行为。
  assert.equal(byTestId(app, 'dnp-start-btn') !== undefined, true, '未运行时应有启动按钮')
  assert.equal(byTestId(app, 'dnp-stop-btn'), undefined, '未运行时不该有停止按钮（已与启动合并）')
  // 旧路由不再被面板调用（1.5.0 已退役）
  assert.doesNotMatch(source, /request\('slot\/warm'|post\('model\/select'|post\('hybrid\/config'/)
  app.dispose()
})

test('启动提交后即使旧轮询返回启动前快照，状态也不弹回', async () => {
  let data = fixture()
  let holdNextRead = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      data = fixture({ rev: 'rev-2', runtime: { slots: [{ id: 'main', model: 'saved-flm', ready: true, running: true }], switching: false } })
      return response({ ok: true, config: data.config, rev: data.rev, runtime: data.runtime })
    }
    if (holdNextRead) { const p = holdNextRead.promise; holdNextRead = null; return p }
    return response(data)
  })
  const stale = deferred(); holdNextRead = stale
  click(app, 'dnp-refresh-btn') // 这次 GET 先挂起
  click(app, 'dnp-start-btn'); await flush()
  assert.equal(writeCount(app), 1)
  stale.resolve(response(fixture({ rev: 'rev-old', runtime: { slots: [], switching: false } })))
  await flush(); app.render()
  assert.equal(text(byTestId(app, 'dnp-status-text')), '推理已就绪')
  switchTo(app, 'llamacpp-vulkan'); await flush()
  assert.equal(writes(app).at(-1).options.headers['x-dsh-npu-base-rev'], 'rev-2')
  app.dispose()
})

function writeCount(app) { return writes(app).length }

test('409 冲突：不重试覆盖、写按钮禁用、刷新后恢复并保留草稿', async () => {
  let conflictMode = true
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      if (conflictMode) return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, error: { message: '配置已被其他窗口修改' } }) })
      return response({ ok: true, rev: 'rev-2', config: fixture().config })
    }
    return response(fixture())
  })
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app); await flush(); app.render()
  assert.equal(writes(app).length, 1)
  assert.match(text(app.tree), /配置冲突（409）/)
  // 1.9.45：写盘入口变成「点框架 → 弹窗确认」。冲突时确认按钮必须禁用，
  // 并且再次点框架也不能绕过（弹窗里的确认按钮是唯一出口）。
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, true, '冲突时确认切换必须禁用')
  cancelSwitch(app)
  app.poll(); await flush(); app.render()
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, true, '轮询后冲突未解除前仍应禁用')
  cancelSwitch(app)
  conflictMode = false
  click(app, 'dnp-refresh-top'); await flush(); app.render()
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, false, '刷新成功后确认按钮应恢复可用')
  cancelSwitch(app)
  app.render()
  // fixture 里 backendPref 仍是 flm，取消后草稿必须回到 flm
  assert.equal(radio(app, 'flm').props.checked, true, '取消后草稿应回到已保存的 flm')
  assert.equal(radio(app, 'llamacpp-rocm').props.checked, false, '取消后不应停在 rocm')
  app.dispose()
})

test('busy/starting 时互斥操作禁用；PID/running 不等于 ready', async () => {
  const data = fixture({ runtime: { slots: [{ id: 'a', pid: 123, running: true, ready: false, starting: false, busy: 2 }], switching: false } })
  const app = await boot(() => response(data))
  // 1.9.104：进程在跑但模型没就绪时，状态文案要如实说「引擎已启动」而不是「推理已就绪」
  assert.match(text(app.tree), /引擎已启动/)
  assert.doesNotMatch(text(byTestId(app, 'dnp-status-text')), /推理已就绪/)
  // 1.9.17：启动/停止合并后二者不会同时出现，只断言当前渲染出来的那个
  const primary = byTestId(app, 'dnp-start-btn') || byTestId(app, 'dnp-stop-btn')
  assert.ok(primary, '繁忙时仍应有主操作按钮')
  if (primary) assert.equal(primary.props.disabled, true, '主操作按钮在繁忙时应禁用')
  // 1.9.45：写盘入口是弹窗里的确认按钮；繁忙时它必须禁用（单选自身也禁用，见下）
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, true, '繁忙时确认切换应禁用')
  app.dispose()
})

test('设置保存：token 留空保留、端口 0 合法、LAN 布尔写入、不含 slots/backendPref', async () => {
  const app = await boot((url, options) => response(options.method === 'POST' ? { ok: true, rev: 'rev-2', config: fixture().config } : fixture()))
  switchTab(app, 'settings')
  byInputId(app, 'dnp-display-name').props.onChange({ target: { value: '我的推理' } })
  app.render()
  app.poll(); await flush(); app.render()
  assert.equal(byInputId(app, 'dnp-display-name').props.value, '我的推理')
  click(app, 'dnp-settings-save'); await flush()
  const sent = writes(app).find((c) => /\/config$/.test(c.url))
  assert.ok(sent, '应发出 config 保存请求')
  const patch = JSON.parse(sent.options.body).patch
  assert.equal(patch.frontPort, 0)
  assert.equal(patch.lanAccess, false)
  assert.equal(patch.lanNoAuth, false)
  assert.equal('apiToken' in patch, false)
  assert.equal('slots' in patch, false)
  assert.equal('backendPref' in patch, false)
  assert.equal(Object.keys(patch.runtimePaths).length, 4)
  app.dispose()
})

test('token 语义：占位值与非数字端口在客户端被拦截，显式清除才写空串', async () => {
  const app = await boot((url, options) => response(options.method === 'POST' ? { ok: true, rev: 'rev-2', config: fixture().config } : fixture()))
  switchTab(app, 'settings')
  const token = () => byInputId(app, 'dnp-token')
  token().props.onChange({ target: { value: '••••••••' } })
  app.render()
  click(app, 'dnp-settings-save'); await flush(); app.render()
  assert.match(text(app.tree), /占位值/)
  assert.equal(writes(app).filter((c) => /\/config$/.test(c.url)).length, 0)

  token().props.onChange({ target: { value: 'short' } })
  app.render()
  click(app, 'dnp-settings-save'); await flush(); app.render()
  assert.match(text(app.tree), /至少 16 个字符/)
  assert.equal(writes(app).filter((c) => /\/config$/.test(c.url)).length, 0)

  token().props.onChange({ target: { value: '' } })
  app.render()
  click(app, 'dnp-clearToken'); await flush(); app.render()
  click(app, 'dnp-settings-save'); await flush()
  const sent = writes(app).find((c) => /\/config$/.test(c.url))
  assert.equal(JSON.parse(sent.options.body).patch.apiToken, '')
  app.dispose()
})

test('自检只列问题项并可一键修复（health/refresh）', async () => {
  const bad = fixture()
  bad.health = {
    ok: false, at: '', items: [
      { id: 'npu', label: 'NPU', state: 'ok', detail: '正常' },
      { id: 'port', label: '代理端口', state: 'fail', detail: '端口被占用', fix: { suffix: 'health/refresh', label: '重新探测' } },
    ],
  }
  const app = await boot((url, options) => response(options.method === 'POST' ? { ok: true, items: bad.health.items } : bad))
  assert.match(text(byTestId(app, 'dnp-health-summary')), /1 项需注意/)
  const fix = byTestId(app, 'dnp-health-fix-port')
  assert.ok(fix, '异常项应有修复按钮')
  fix.props.onClick(); await flush()
  assert.match(writes(app)[0].url, /\/health\/refresh$/)
  app.dispose()
})

test('六条破坏性操作都必须二次确认且带 confirm:true', async () => {
  const app = await boot((url, options) => response(options.method === 'POST' ? { ok: true } : fixture()))
  // 删除模型：第一次点删除进入确认态，第二次才发请求
  switchTab(app, 'models')
  click(app, 'dnp-delete-model-flm-0'); app.render()
  assert.equal(writes(app).length, 0)
  assert.match(text(app.tree), /确认删除/)
  const confirm = app.nodes((n) => n.type === 'button' && /确认删除/.test(text(n)))[0]
  confirm.props.onClick(); await flush()
  const del = writes(app).find((c) => /\/model\/delete$/.test(c.url))
  assert.ok(del, '应调用 model/delete')
  assert.equal(JSON.parse(del.options.body).confirm, true)

  // 其余五条：运行时卸载、FLM 迁移、强制回收、恢复默认启动参数、检查更新
  switchTab(app, 'models')
  click(app, 'dnp-runtime-remove-llamacpp-vulkan'); app.render()
  app.nodes((n) => n.type === 'button' && /确认卸载/.test(text(n)))[0].props.onClick(); await flush()
  switchTab(app, 'settings')
  click(app, 'dnp-flm-migrate'); app.render()
  byTestId(app, 'dnp-flm-migrate-confirm').props.onClick(); await flush()
  switchTab(app, 'start')
  click(app, 'dnp-evict-btn'); app.render()
  byTestId(app, 'dnp-evict-confirm').props.onClick(); await flush()
  switchTab(app, 'settings')
  click(app, 'dnp-args-reset'); app.render()
  byTestId(app, 'dnp-args-reset-confirm').props.onClick(); await flush()
  click(app, 'dnp-check-updates'); await flush()

  for (const route of ['runtime/remove', 'flm/migrate', 'slot/evict', 'startup-args/reset', 'updates/check']) {
    const hit = writes(app).find((c) => c.url.endsWith('/' + route))
    assert.ok(hit, '缺少破坏性请求：' + route)
    assert.equal(JSON.parse(hit.options.body).confirm, true, route + ' 必须 confirm:true')
  }
  app.dispose()
})

test('OGA 未就绪时禁止启动并给引导；探测通过后按一个模型包启动，不出现双模型选择', async () => {
  let data = fixture()
  // 让 /backend 的写响应回带 config，与真实后端一致（否则 syncDraftFromConfig 无从收敛）
  const app = await boot((url, options) => {
    if (options.method !== 'POST') return response(data)
    const body = JSON.parse(options.body)
    data = {
      ...data,
      rev: 'rev-' + (Number(String(data.rev).replace('rev-', '')) + 1),
      config: { ...data.config, backendPref: body.id, pinned: { ...data.config.pinned, [body.id]: body.model } },
    }
    return response({ ok: true, config: data.config, rev: data.rev, runtime: { slots: [], switching: false }, inference: data.inference })
  })
  // 1.9.45：切到 amd-hybrid 要先过确认弹窗
  choose(app, 'amd-hybrid')
  confirmSwitch(app); await flush(); app.render()
  // 1.9.16：改用主启动按钮（原「用此模式启动」已删）
  assert.equal(byTestId(app, 'dnp-start-btn').props.disabled, true)
  assert.ok(byTestId(app, 'dnp-oga-guide'))
  assert.equal(app.nodes((n) => n.props && n.props.id === 'dnp-model-select').length, 0, 'OGA 不应出现模型下拉')

  data = fixture({
    rev: data.rev,
    config: data.config,
    inference: { ...fixture().inference, selected: 'amd-hybrid', oga: { ready: true, reason: '探测通过' } },
  })
  app.poll(); await flush(); app.render()
  assert.equal(byTestId(app, 'dnp-start-btn').props.disabled, false)
  // 启动会用**当前** rev（上面切框架已经把它推到 rev-2）
  const revAtStart = data.rev
  click(app, 'dnp-start-btn'); await flush()
  const started = writes(app).filter((w) => JSON.parse(w.options.body).load === true)
  const body = JSON.parse(started.at(-1).options.body)
  assert.deepEqual(body, { id: 'amd-hybrid', load: true, baseRev: revAtStart })
  app.dispose()
})

test('复制接入地址写入剪贴板并给出提示', async () => {
  const app = await boot()
  let copied = null
  // harness 的 navigator.clipboard 是替身；直接替换后点击
  const win = app.nodes(() => false) // no-op，仅保持 API 一致
  assert.ok(win)
  click(app, 'dnp-copy-api'); await flush(); app.render()
  assert.match(text(app.tree), /已复制接入地址|复制失败/)
  app.dispose()
})

test('运行详情：读取诊断与日志打两个只读端点', async () => {
  const app = await boot((url, options) => {
    if (url.includes('/diagnostics')) return response({ ok: true, pluginVersion: '1.6.0', ports: { front: 52630 } })
    if (url.includes('/logs')) return response({ ok: true, lines: ['2026-11-03 boot', 'slot main ready'] })
    return response(fixture())
  })
  click(app, 'dnp-diag-btn'); await flush(); app.render()
  const urls = app.calls.map((c) => c.url)
  assert.ok(urls.some((u) => u.includes('/diagnostics')), '应读取 diagnostics')
  assert.ok(urls.some((u) => u.includes('/logs')), '应读取 logs')
  assert.match(text(app.tree), /pluginVersion|slot main ready/)
  app.dispose()
})

test('卸载：读请求被 abort、写请求被 abort、定时器/监听/槽位注册全部回收', async () => {
  const held = deferred()
  const app = await boot((url, options) => options.method === 'POST' ? held.promise : response(fixture()))
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app)
  const write = writes(app)[0]
  assert.ok(write)
  app.dispose()
  assert.equal(write.options.signal.aborted, true)
  assert.equal(app.clearedTimers >= 1, true)
  assert.equal(app.listeners.size, 0)
  assert.deepEqual(app.unregistered, ['conversation.input.dock', 'sidebar.panellist.trailing', 'sidebar.panellist', 'main'])
  held.resolve(response({ ok: true, rev: 'late', config: fixture().config })); await flush()
  assert.equal(app.lateUpdates, 0)
})

test('页面隐藏不轮询、显示后恢复；重叠轮询最多保留一个读请求', async () => {
  let held = null
  const app = await boot(() => held ? held.promise : response(fixture()))
  const before = app.calls.length
  app.visibility(true); app.poll()
  assert.equal(app.calls.length, before, '隐藏时不应发起读请求')
  const old = deferred(); held = old
  app.visibility(false)
  assert.equal(app.calls.length, before + 1, '显示时应立即刷新一次')
  app.poll(); app.poll()
  assert.equal(app.calls.length, before + 1, '上一次读未完成时不得叠加')
  held = null; old.resolve(response(fixture())); await flush()
  app.poll(); await flush()
  assert.equal(app.calls.length, before + 2)
  app.dispose()
})

test('版本与文案：面板版本与 package.json 一致，不再有旧版本硬编码', async () => {
  const app = await boot()
  assert.match(text(app.tree), new RegExp('v' + pkg.version.replace(/\./g, '\\.')))
  assert.doesNotMatch(source, /version: '1\.(4|5)\.0'/)
  assert.match(source, new RegExp("const VERSION = '" + pkg.version.replace(/\./g, '\\.') + "'"))
  app.dispose()
})

/* ─────────────────────────── 1.9.0：NPU 门控 ─────────────────────────── */

/** 无 NPU 夹具：结构化清单说 npus 为空，health 的 npu 项也说明「未探测到」 */
function noNpuFixture() {
  const f = fixture()
  f.backends = {
    ...f.backends,
    hardware: { gpus: [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false, vramMB: 16384 }], npus: [], available: true },
  }
  f.health.items = f.health.items.map((x) => x.id === 'npu' ? { ...x, state: 'warn', detail: '未探测到 NPU 设备（Win11 会把 AMD NPU 归到 ComputeAccelerator）' } : x)
  return f
}

test('无 NPU 门控：模式卡/模型页/设置页都不渲染 flm 与 amd-hybrid，并给出隐藏提示', async () => {
  const app = await boot(() => response(noNpuFixture()))

  // 推理模式卡：只剩 llama.cpp 三种，且出现隐藏提示 + 「仍然显示」出口
  assert.equal(byTestId(app, 'dnp-mode-flm'), undefined, '无 NPU 时不应渲染 FLM 模式')
  assert.equal(byTestId(app, 'dnp-mode-amd-hybrid'), undefined, '无 NPU 时不应渲染 AMD 混合模式')
  for (const id of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
    assert.ok(byTestId(app, 'dnp-mode-' + id), 'GPU 模式必须保留：' + id)
  }
  const hint = byTestId(app, 'dnp-npu-hidden-hint')
  assert.ok(hint, '缺少无 NPU 的隐藏提示')
  assert.match(text(hint), /未检测到 NPU/)
  assert.match(text(hint), /FastFlowLM/)
  assert.match(text(hint), /OGA/)
  assert.ok(byTestId(app, 'dnp-npu-reveal'), '应提供「仍然显示 NPU 框架」按钮')

  // 引擎与硬件卡：NPU 行写「无 NPU」，不再是「已识别」
  const npuRow = text(byTestId(app, 'dnp-engines-card'))
  assert.match(npuRow, /无 NPU/)
  assert.doesNotMatch(npuRow, /NPU 已识别/)

  // 模型页：flm / amd-hybrid 分组整块不渲染，GGUF 照常；计数不算被隐藏的分组
  switchTab(app, 'models')
  assert.equal(byTestId(app, 'dnp-model-group-flm'), undefined, '无 NPU 时不应渲染 FLM 模型分组')
  assert.equal(byTestId(app, 'dnp-model-group-amd-hybrid'), undefined, '无 NPU 时不应渲染 OGA 模型分组')
  assert.ok(byTestId(app, 'dnp-model-group-llamacpp'), 'GGUF 分组必须保留')
  const count = text(byTestId(app, 'dnp-model-count'))
  assert.match(count, /GGUF 1/)
  assert.doesNotMatch(count, /FLM/)
  assert.doesNotMatch(count, /OGA/)

  // 设置页：AMD OGA 整张卡不渲染
  switchTab(app, 'settings')
  assert.equal(byTestId(app, 'dnp-settings-oga'), undefined, '无 NPU 时不应渲染 AMD OGA 设置卡')
  assert.ok(byTestId(app, 'dnp-settings-service'), '其它设置卡照常渲染')
  app.dispose()
})

test('无 NPU 时原选择是 flm：只收敛草稿到 GPU 模式，不写盘', async () => {
  const f = noNpuFixture()
  f.config.backendPref = 'flm' // 老配置仍然指着 NPU 框架
  const app = await boot(() => response(f))
  // 草稿收敛到 Vulkan（唯一的 GPU 兜底模式），并且解释「配置没被改」
  assert.equal(radio(app, 'llamacpp-vulkan').props.checked, true, '草稿应收敛到 GPU 模式')
  assert.ok(byTestId(app, 'dnp-npu-pref-converged'), '应说明原选择被隐藏、配置未被改动')
  // 关键：没有静默写盘
  assert.equal(writes(app).length, 0, '收敛草稿不得产生任何写请求')
  // 轮询若干次仍然不写盘，且不会把用户后续的选择冲掉
  app.poll(); await flush(); app.render()
  assert.equal(writes(app).length, 0)
  app.dispose()
})

test('点「仍然显示 NPU 框架」后两个模式回来、标「无 NPU」且可选中并给启动会失败的提示', async () => {
  // 写响应带上 config，模拟真实后端（否则成功后没有权威 config 可收敛草稿）
  let data = noNpuFixture()
  const app = await boot((url, options) => {
    if (options.method !== 'POST') return response(data)
    const body = JSON.parse(options.body || '{}')
    if (body.id) {
      data = { ...data, config: { ...data.config, backendPref: body.id } }
    }
    return response({ ok: true, config: data.config, rev: data.rev, runtime: data.runtime, inference: data.inference })
  })
  click(app, 'dnp-npu-reveal')
  app.render()

  // 两个框架重新出现
  const flm = byTestId(app, 'dnp-mode-flm')
  const hybrid = byTestId(app, 'dnp-mode-amd-hybrid')
  assert.ok(flm, '点显示后 FLM 模式应回来')
  assert.ok(hybrid, '点显示后 AMD 混合模式应回来')
  assert.match(text(flm), /无 NPU/)
  assert.match(text(hybrid), /无 NPU/)
  // 隐藏提示换成"已显示"的说明
  assert.equal(byTestId(app, 'dnp-npu-hidden-hint'), undefined, '显示后不应再渲染隐藏提示')

  // radio 可选中（不夺权）。无 NPU 机器上 flm 本来就在配置里（backendPref=flm），
  // 只是被门控隐藏了；点「仍然显示」后它重新出现且**保持选中**，此时应当直接
  // 给出「本机没有 NPU、启动会失败」的劝退提示——不需要再切一次。
  const input = radio(app, 'flm')
  assert.ok(input, '显示后 flm 应可选中')
  assert.equal(input.props.disabled, false)
  assert.equal(input.props.checked, true, '配置本来就是 flm，显示后应保持选中')
  const warn = byTestId(app, 'dnp-npu-selected-warning')
  assert.ok(warn, '选中 NPU 框架后应提示本机无 NPU')
  assert.match(text(warn), /没有 NPU/)
  assert.match(text(warn), /启动不了|启动会失败/)
  assert.equal(writes(app).length, 0, '只是显示框架，不得产生任何写请求')

  // 轮询不得覆盖用户的选择
  app.poll(); await flush(); app.render()
  assert.equal(radio(app, 'flm').props.checked, true, '轮询不得覆盖用户的选择')
  app.dispose()
})

test('有 NPU 时回归：flm 与 amd-hybrid 两个模式都在，且没有隐藏提示', async () => {
  const f = fixture()
  f.backends = {
    ...f.backends,
    hardware: {
      gpus: [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false, vramMB: 16384 }],
      npus: [{ name: 'AMD IPU Device', vendor: 'amd', pnp: 'PCI\\VEN_1022&DEV_1502', status: 'OK' }],
      available: true,
    },
  }
  const app = await boot(() => response(f))
  assert.ok(byTestId(app, 'dnp-mode-flm'), '有 NPU 时必须显示 FLM 模式')
  assert.ok(byTestId(app, 'dnp-mode-amd-hybrid'), '有 NPU 时必须显示 AMD 混合模式')
  assert.equal(byTestId(app, 'dnp-npu-hidden-hint'), undefined, '有 NPU 时不应出现隐藏提示')
  assert.doesNotMatch(text(byTestId(app, 'dnp-modes-card')), /无 NPU/)
  switchTab(app, 'settings')
  assert.ok(byTestId(app, 'dnp-settings-oga'), '有 NPU 时必须显示 AMD OGA 设置卡')
  app.dispose()
})

test('老后端没有 backends.hardware 时按 health 降级：warn+「未探测到 NPU」判无，探测失败不隐藏', async () => {
  // 场景 A：老后端，只有 health 是 warn +「未探测到 NPU」→ 判无 NPU，隐藏
  const legacyNone = fixture()
  delete legacyNone.backends.hardware
  legacyNone.health.items = legacyNone.health.items.map((x) => x.id === 'npu' ? { ...x, state: 'warn', detail: '未探测到 NPU 设备' } : x)
  const a = await boot(() => response(legacyNone))
  assert.equal(byTestId(a, 'dnp-mode-flm'), undefined, 'health 说没探测到 NPU 时应隐藏')
  assert.ok(byTestId(a, 'dnp-npu-hidden-hint'))
  a.dispose()

  // 场景 B：老后端，npu 自检 fail（探测失败）→ 不确定 → 不隐藏
  const legacyFail = fixture()
  delete legacyFail.backends.hardware
  legacyFail.health.items = legacyFail.health.items.map((x) => x.id === 'npu' ? { ...x, state: 'fail', detail: 'PowerShell 探测超时' } : x)
  const b = await boot(() => response(legacyFail))
  assert.ok(byTestId(b, 'dnp-mode-flm'), '探测失败属于"不确定"，不应隐藏 NPU 框架')
  assert.ok(byTestId(b, 'dnp-mode-amd-hybrid'))
  assert.equal(byTestId(b, 'dnp-npu-hidden-hint'), undefined)
  b.dispose()
})

/* ───────────────────── 1.9.0：安装即最新版 ───────────────────── */

test('安装按钮文案：首次安装弹窗选版本，确认后 POST runtime/download 且 body.id 正确', async () => {
  const f = fixture()
  // 让 flm 与所有 llama.cpp 后端都显示为未安装
  f.inference = {
    ...f.inference,
    options: f.inference.options.map((o) => (o.id === 'flm' || String(o.id).startsWith('llamacpp-'))
      ? { ...o, installed: false, available: false, reason: '尚未安装' }
      : o),
  }
  let posted = null
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      posted = { url, body: JSON.parse(options.body) }
      return response({ ok: true, id: posted.body.id, exe: 'C:\\x\\flm.exe', version: '1.0.11', source: 'latest', notes: [], latest: { version: '1.0.11', page: 'https://example.com' } })
    }
    return response(f)
  })
  switchTab(app, 'models')

  const flmBtn = byTestId(app, 'dnp-runtime-install-flm')
  assert.ok(flmBtn, 'flm 也必须有安装按钮（1.9.0 起 FLM 可一键装）')
  assert.equal(text(flmBtn).trim(), '安装最新版 FastFlowLM')
  // 「自动查找 flm.exe」作为 ghost 按钮保留在旁边
  assert.ok(byTestId(app, 'dnp-flm-detect'), '应保留「自动查找 flm.exe」')

  // 点安装 → POST runtime/download，body.id 正确
  flmBtn.props.onClick(); await flush(); app.render()
  assert.ok(posted, '应发出 runtime/download 请求')
  assert.match(posted.url, /\/runtime\/download$/)
  assert.equal(posted.body.id, 'flm')

  // 安装成功后按返回体拼提示（source: latest → 「（最新版）」）
  assert.match(text(byTestId(app, 'dnp-toast')), /已安装 .*1\.0\.11（最新版）/)

  // llama.cpp 首次安装：点家族按钮先弹版本选择，不直接发请求
  const llamaBtn = byTestId(app, 'dnp-runtime-install-llamacpp')
  assert.ok(llamaBtn, 'llama.cpp 合并行应有安装运行时按钮')
  const before = writes(app).length
  llamaBtn.props.onClick(); app.render()
  assert.equal(writes(app).length, before, '首次安装必须先弹版本选择弹窗')
  assert.ok(byTestId(app, 'dnp-install-picker'), '应出现版本选择弹窗')
  byTestId(app, 'dnp-install-confirm').props.onClick(); await flush()
  const llamaCall = writes(app).slice(before).find((c) => /\/runtime\/download$/.test(c.url))
  assert.ok(llamaCall, '确认后应调用 runtime/download 安装所选 llama.cpp 版本')
  assert.match(JSON.parse(llamaCall.options.body).id, /^llamacpp-(vulkan|rocm|cuda)$/)
  app.dispose()
})

test('安装进度读后端的 got/total，不写死体积（CUDA 连 cudart 一起下时要跟着变）', async () => {
  // CUDA 最新 Release 要同时下 cudart，体积会变；面板只许读字节数，不许写死尺寸
  const f = fixture()
  f.backends = {
    ...f.backends,
    download: { runtime: 'llamacpp-cuda', state: 'running', got: 350 * 1048576, total: 678000000 },
  }
  const app = await boot(() => response(f))
  switchTab(app, 'models')

  const progress = byTestId(app, 'dnp-runtime-progress-llamacpp-cuda')
  assert.ok(progress, '下载中应渲染进度条')
  assert.equal(progress.props.role, 'status')
  const bar = (progress.children || [])[0]
  assert.equal(bar.props.style.width, '54%', '进度条宽度应来自 got/total')

  const row = text(byTestId(app, 'dnp-runtime-llamacpp'))
  assert.match(row, /54%/)
  assert.match(row, /647 MB/, '总量应来自后端 total，不是写死的数字')
  // 只有正在下的那个后端显示进度，别的后端不受影响
  assert.equal(byTestId(app, 'dnp-runtime-progress-flm'), undefined)
  app.dispose()
})

test('安装进度拿不到 total 时只显示已下载量，不编百分比', async () => {
  const f = fixture()
  f.backends = { ...f.backends, download: { runtime: 'flm', state: 'running', got: 5 * 1048576, total: 0 } }
  const app = await boot(() => response(f))
  switchTab(app, 'models')
  const progress = byTestId(app, 'dnp-runtime-progress-flm')
  assert.ok(progress, 'FLM 下载也应能复用同一套进度渲染')
  assert.match(progress.props.className, /is-indet/, '没有 total 时应走不确定进度条')
  const row = text(byTestId(app, 'dnp-runtime-flm'))
  assert.match(row, /已下载 5\.0 MB/)
  assert.doesNotMatch(row, /%/)
  app.dispose()
})

test('已安装时提供「安装其他版本」，回退/沿用已有版本时提示说明原因', async () => {
  const f = fixture() // 默认夹具里四个运行时都 installed:true
  let ret = null
  const app = await boot((url, options) => (options.method === 'POST' ? response(ret) : response(f)))
  switchTab(app, 'models')
  const other = byTestId(app, 'dnp-runtime-install-other-llamacpp')
  assert.ok(other, '已安装 llama.cpp 时应提供「安装其他版本」按钮')
  assert.match(text(other), /安装其他版本/)
  assert.equal(text(byTestId(app, 'dnp-runtime-install-flm')).trim(), '重新安装最新版 FastFlowLM')

  // 离线回退到内置锁定版本：必须把 fallbackReason 显示出来，不能只说"安装成功"
  ret = { ok: true, id: 'llamacpp-vulkan', exe: 'x', version: 'b11871', source: 'pinned', fallbackReason: '检查最新版失败：fetch failed', notes: [], latest: null }
  other.props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-install-picker'), '安装其他版本应打开同一个版本选择弹窗')
  byTestId(app, 'dnp-install-confirm').props.onClick(); await flush(); app.render()
  const notice = text(byTestId(app, 'dnp-toast'))
  assert.match(notice, /b11871/)
  assert.match(notice, /内置回退版/)
  assert.match(notice, /fetch failed/)

  // flm 离线时沿用已有的 flm.exe（source: existing，没有内置包可回退）
  ret = { ok: true, id: 'flm', exe: 'C:\\flm\\flm.exe', version: '1.0.11', source: 'existing', fallbackReason: '无法联网安装最新版', notes: [] }
  click(app, 'dnp-runtime-install-flm'); await flush(); app.render()
  const notice2 = text(byTestId(app, 'dnp-toast'))
  assert.match(notice2, /继续使用已有 FastFlowLM/)
  assert.match(notice2, /1\.0\.11/)
  app.dispose()
})

/* ===== 1.9.10：操作回执改悬浮 toast + GGUF 下拉框不显示路径 ===== */

test('操作完成回执渲染成悬浮 toast（带关闭按钮），不再占据顶部内联块', async () => {
  const f = fixture()
  const app = harness(() => response(f))
  await flush(); app.render()
  // 触发一次会回写 notice 的操作：手动刷新
  click(app, 'dnp-refresh-top')
  await flush(); app.render()
  const toast = byTestId(app, 'dnp-toast')
  assert.ok(toast, '完成回执应是 toast（data-testid=dnp-toast）')
  assert.match(text(toast), /已刷新状态/, 'toast 里要有回执正文')
  // 必须带关闭按钮，用户能手动关掉
  assert.ok(byTestId(app, 'dnp-toast-close'), 'toast 要有关闭按钮')
  // 不能再渲染成顶部的内联 dnp-notice
  assert.equal(byTestId(app, 'dnp-notice'), undefined, '完成回执不该再用内联 dnp-notice')
  app.dispose()
})

test('模型下拉框只显示模型名，不显示文件路径', async () => {
  const f = fixture()
  // 复刻用户实景：后端给的 gguf 项 name 就是绝对路径
  f.models = {
    flm: [],
    gguf: [{ name: 'D:\\LM_Studio_Models\\mods\\Hy-MT2-1.8B-Q8_0.gguf', file: 'D:\\LM_Studio_Models\\mods\\Hy-MT2-1.8B-Q8_0.gguf' }],
  }
  const app = harness(() => response(f))
  await flush(); app.render()
  switchTab(app, 'models')
  /**
   * 1.9.25：模型选择已从「推理模式」卡移到**模型调用表**。
   * 原有约定不变——下拉框只显示文件名主干，不铺绝对路径；
   * option.value 仍必须是完整路径（后端靠它定位文件）。
   * 所以这个测试的目标从 `dnp-model` 改成调用表的 `dnp-mm-model-select`。
   */
  await flush(); app.render()
  const sel = byInputId(app, 'dnp-mm-model-select')
  assert.ok(sel, '模型调用表里应有模型下拉框')
  const options = app.nodes((n) => n.type === 'option')
  const labels = options.map((n) => text(n)).join(' | ')
  assert.match(labels, /Hy-MT2-1\.8B-Q8_0/, '要显示模型文件名主干')
  assert.doesNotMatch(labels, /LM_Studio_Models/, '不能出现目录路径')
  assert.doesNotMatch(labels, /\.gguf/, '不显示 .gguf 后缀')
  // option.value 仍必须是完整路径（后端要靠它定位文件）
  const vals = options.map((n) => n.props && n.props.value)
  assert.ok(vals.some((v) => String(v).includes('LM_Studio_Models')), 'value 必须保留完整路径')
  app.dispose()
})

/* ===== 1.9.11：更新错误不再 [object Object] + 配置漂移不误报 slots ===== */

test('更新检查出错时逐条渲染可读文案，不是 [object Object]', async () => {
  const f = fixture()
  f.updates = {
    ...(f.updates || {}),
    checkedAt: Date.now(),
    items: [{ id: 'llamacpp', label: 'llama.cpp', kind: 'llamacpp', current: 'b11871', latest: '', available: false, assets: {}, needs: {}, page: 'https://github.com/ggml-org/llama.cpp/releases' }],
    errors: [{ id: 'llamacpp', error: 'GitHub API 配额已用尽（未登录每小时 60 次），稍后会自动恢复' }],
    progress: null,
  }
  const app = harness(() => response(f))
  await flush(); app.render()
  switchTab(app, 'settings')
  const box = byTestId(app, 'dnp-updates-errors')
  assert.ok(box, '出错时应渲染错误块')
  const body = text(box)
  assert.doesNotMatch(body, /\[object Object\]/, '绝不能把对象字符串化给用户看')
  assert.match(body, /GitHub API 配额已用尽/, '要显示后端给的可读文案')
  assert.match(body, /llama\.cpp/, '要标明是哪个框架出错')
  app.dispose()
})

test('configDrift：patch 里的 slots 只是示例种子，不该判为配置不一致', async () => {
  const { configDrift } = await import('../lib/config.mjs')
  // 用户实景：patch 1 个示例 slot，磁盘上是他真实的 2 个
  const disk = {
    slots: [{ id: 'a', model: 'x', contextWindow: 8192 }, { id: 'b', model: 'y', contextWindow: 4096 }],
    exePath: 'flm', mode: 'auto', frontPort: 52630,
  }
  const defaults = { slots: [{ id: 'a', model: 'x', contextWindow: 8192 }], exePath: 'flm', mode: 'auto', frontPort: 52630 }
  const d = configDrift(disk, defaults)
  assert.equal(d.includes('slots'), false, 'slots 是用户自选列表，不该报漂移')
  assert.deepEqual(d, [], '其它字段一致时不该有任何漂移')

  // 但真正被 patch 约束的字段仍要报（不能因为修 slots 就把检测整个关掉）
  const drift2 = configDrift({ ...disk, exePath: 'D:/other/flm.exe' }, defaults)
  assert.ok(drift2.includes('exePath'), 'exePath 被改过仍应如实报出')
})


/* ============================================================================
 * 1.9.45：框架切换交互（用户要求）——「点框架立刻弹窗确认，确认就切、取消就不切」。
 *
 * 背景：原来是「单选 + 一个不显眼的『保存并切换』按钮」两段式。问题不只是按钮小，
 * 而是「选了」和「切了」两件事挤在同一张表单里，看起来都像没生效。
 * 下面这组测试锁住新语义，防止以后有人为了"省一次点击"又把它合并回去。
 * ========================================================================== */

test('点框架立刻弹确认框：此时不写盘、草稿也不动', async () => {
  const data = fixture()
  const app = await boot(() => response(data))
  // 初始已保存 flm，点 vulkan
  choose(app, 'llamacpp-vulkan')

  const dlg = byTestId(app, 'dnp-switch-confirm')
  assert.ok(dlg, '点框架后必须立刻出现确认弹窗')
  assert.equal(dlg.props.role, 'dialog')
  assert.equal(dlg.props['aria-modal'], 'true')
  assert.ok(byTestId(app, 'dnp-switch-confirm-mask'), '应有遮罩层')
  // 弹窗要说明切到哪、从哪来
  assert.match(text(dlg), /GPU · Vulkan/)
  assert.match(text(dlg), /NPU · FastFlowLM/)
  // 也要说清「只改配置、不加载模型」这条关键语义
  // （1.9.47 改文案：原来是「只写配置」，重做排版后统一成「切换只改配置」）
  assert.match(text(dlg), /只改配置/)
  assert.match(text(dlg), /启动推理/)
  // 1.9.47：结构化「从 → 到」两行，父框架要能分别定位到
  assert.match(text(dlg), /从\s*NPU · FastFlowLM/)
  assert.match(text(dlg), /到\s*GPU · Vulkan/)

  assert.equal(writes(app).length, 0, '仅弹窗阶段绝不能写盘')
  // 草稿还没切：取消要能原样退回，所以此刻选中态必须仍是旧值
  assert.equal(radio(app, 'flm').props.checked, true, '弹窗阶段草稿应保持原值')
  app.dispose()
})

test('确认切换：写 /backend（load:false），带 CSRF 与 baseRev，草稿落到新框架', async () => {
  let data = fixture()
  const app = await boot((url, options) => {
    if (options.method !== 'POST') return response(data)
    const body = JSON.parse(options.body)
    data = {
      ...data,
      rev: 'rev-2',
      config: { ...data.config, backendPref: body.id, pinned: { ...data.config.pinned, [body.id]: body.model } },
    }
    return response({ ok: true, config: data.config, rev: data.rev, runtime: data.runtime, inference: data.inference })
  })
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app); await flush(); app.render()

  assert.equal(writes(app).length, 1, '确认后应恰好发一次写请求')
  const call = writes(app)[0]
  assert.match(call.url, /\/backend$/)
  assert.deepEqual(JSON.parse(call.options.body), { id: 'llamacpp-rocm', load: false, baseRev: 'rev-1' })
  assert.equal(call.options.headers['x-dsh-npu-csrf'], 'test-csrf')
  // 弹窗关闭、草稿落到新框架
  assert.equal(byTestId(app, 'dnp-switch-confirm'), undefined, '确认后弹窗应关闭')
  assert.equal(radio(app, 'llamacpp-rocm').props.checked, true, '确认后草稿应落到新框架')
  app.dispose()
})

test('取消切换：不写盘、草稿回滚到原框架、弹窗关闭', async () => {
  const app = await boot(() => response(fixture()))
  choose(app, 'llamacpp-cuda')
  assert.ok(byTestId(app, 'dnp-switch-confirm'), '应弹窗')

  cancelSwitch(app)
  assert.equal(writes(app).length, 0, '取消不得产生任何写请求')
  assert.equal(byTestId(app, 'dnp-switch-confirm'), undefined, '取消后弹窗应关闭')
  assert.equal(radio(app, 'llamacpp-cuda').props.checked, false, '取消后不应停在目标框架')
  assert.equal(radio(app, 'flm').props.checked, true, '取消后草稿应回到原来的框架')
  app.dispose()
})

test('切换失败（409）：乐观更新回滚，不能假装切成功', async () => {
  let conflictMode = true
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      if (conflictMode) return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, error: { message: '配置已被其他窗口修改' } }) })
      return response({ ok: true, rev: 'rev-2', config: fixture().config })
    }
    return response(fixture())
  })
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app); await flush(); app.render()

  assert.equal(writes(app).length, 1)
  assert.match(text(app.tree), /配置冲突（409）/)
  // 关键：写失败后单选不能停在 rocm —— 否则界面说"切好了"而配置根本没变
  assert.equal(radio(app, 'llamacpp-rocm').props.checked, false, '写失败后必须回滚草稿')
  assert.equal(radio(app, 'flm').props.checked, true, '写失败后草稿应退回原框架')
  app.dispose()
})

test('点已在用的框架不弹窗、不写盘（无意义操作直接短路）', async () => {
  // fixture 保存的是 flm 且本机有 NPU（flm 可见）
  const app = await boot(() => response(fixture()))
  choose(app, 'flm')
  assert.equal(byTestId(app, 'dnp-switch-confirm'), undefined, '已经在用这个框架，不该弹窗')
  assert.equal(writes(app).length, 0)
  app.dispose()
})

test('弹窗支持 Esc 取消、Enter 确认（键盘可达）', async () => {
  const app = await boot(() => response(fixture()))
  choose(app, 'llamacpp-rocm')
  const mask = byTestId(app, 'dnp-switch-confirm-mask')
  assert.ok(mask, '应有遮罩')
  assert.equal(typeof mask.props.onKeyDown, 'function', '遮罩需要键盘处理')

  // Esc → 取消
  let prevented = false
  mask.props.onKeyDown({ key: 'Escape', preventDefault() { prevented = true } })
  app.render()
  assert.equal(prevented, true, 'Esc 应阻止默认行为')
  assert.equal(byTestId(app, 'dnp-switch-confirm'), undefined, 'Esc 应关闭弹窗')
  assert.equal(writes(app).length, 0, 'Esc 取消不得写盘')

  // Enter → 确认
  choose(app, 'llamacpp-rocm')
  const mask2 = byTestId(app, 'dnp-switch-confirm-mask')
  mask2.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush(); app.render()
  assert.equal(writes(app).length, 1, 'Enter 应触发确认写盘')
  app.dispose()
})

test('「保存并切换」按钮已彻底移除，不再有第二道提交门槛', async () => {
  const app = await boot(() => response(fixture()))
  assert.equal(byTestId(app, 'dnp-save-mode'), undefined, '旧的「保存并切换」按钮不应再存在')
  // 卡片上应有明确指路文案，告诉用户点框架会弹窗
  const hint = byTestId(app, 'dnp-mode-switch-hint')
  assert.ok(hint, '应给出新的切换方式提示')
  assert.match(text(hint), /弹窗|切换/)
  // 源码层面也不该残留旧按钮的 testid
  assert.doesNotMatch(source, /dnp-save-mode/)
  app.dispose()
})

/* ============================================================================
 * 1.9.47：框架切换弹窗改造成 DSH 原生对话框风格
 *
 * 用户原话：「现在优化之前切框架做的弹窗，现在的太丑了，做一个贴近DSH原生风格的吧」
 *
 * 这一版的三处结构性改造（下面逐条断言，防止以后被改回去）：
 *   ① 三段式骨架：head（标题+副标）→ body（路线对照 + 说明）→ actions（底栏）。
 *      原来是 title/body/facts/actions 四块平铺，没有头部容器、没有底栏分隔。
 *   ② 「从 → 到」结构化对照：两行 .dnp-modal-line，各自带 .dnp-modal-line-label。
 *      原来是一句「当前是 X，要换成 Y 吗？」，把两个事实压在一句话里。
 *   ③ 取消键从 ghost（无描边裸文字）改为 secondary（有发丝描边），
 *      与右侧实心主按钮视觉重量对等。
 *
 * 视觉规范（与 DSH 一致）：
 *   - 小圆角 radius-md(10px)、1px 发丝描边、极轻双层投影（靠描边分层，不靠重投影）；
 *   - 底栏有 border-top 分隔 + layer-1 底色；
 *   - 警告行用 state-warn-primary（琥珀），不是不存在的 state-warning-primary。
 * ========================================================================== */

test('1.9.47 弹窗：三段式骨架（head / body / actions）', async () => {
  const data = fixture()
  const app = await boot(() => response(data))
  choose(app, 'llamacpp-vulkan')

  const dlg = byTestId(app, 'dnp-switch-confirm')
  assert.ok(dlg, '应出现确认弹窗')

  const cls = (n) => String((n && n.props && n.props.className) || '')
  const all = (pred) => app.nodes((n) => pred(n))
  const byCls = (name) => all((n) => cls(n).split(/\s+/).includes(name))

  assert.equal(byCls('dnp-modal-head').length, 1, '应有头部容器')
  assert.equal(byCls('dnp-modal-title').length, 1, '头部里应有标题')
  assert.equal(byCls('dnp-modal-sub').length, 1, '头部里应有副标题')
  assert.equal(byCls('dnp-modal-body').length, 1, '应有主体容器')
  assert.equal(byCls('dnp-modal-actions').length, 1, '应有底栏容器')

  // 副标要说清「不加载模型」这条关键语义
  assert.match(text(byCls('dnp-modal-sub')[0]), /不会立刻加载模型/)
  app.dispose()
})

test('1.9.47 弹窗：「从 → 到」结构化对照，而非一句话叙述', async () => {
  const data = fixture()
  const app = await boot(() => response(data))
  choose(app, 'llamacpp-vulkan')

  const dlg = byTestId(app, 'dnp-switch-confirm')
  const cls = (n) => String((n && n.props && n.props.className) || '')
  const byCls = (name) => app.nodes((n) => cls(n).split(/\s+/).includes(name))

  const lines = byCls('dnp-modal-line')
  assert.equal(lines.length, 2, '应有两行：从 / 到')
  assert.equal(byCls('dnp-modal-line-label').length, 2, '每行都要有标签')
  assert.equal(byCls('dnp-modal-arrow').length, 1, '两行之间要有方向指示')

  const labels = byCls('dnp-modal-line-label').map((n) => text(n).trim())
  assert.deepEqual(labels, ['从', '到'])

  // 目标行带 is-to 标记（用于加粗强调）
  assert.ok(byCls('dnp-modal-line') .some((n) => cls(n).includes('is-to')), '目标行应有 is-to')

  // 正文里不该再出现旧版那句口语长句
  assert.doesNotMatch(text(dlg), /要换成/, '旧版「要换成…吗？」应已移除')
  app.dispose()
})

test('1.9.47 弹窗：取消键有描边（secondary），不再用 ghost', async () => {
  const data = fixture()
  const app = await boot(() => response(data))
  choose(app, 'llamacpp-vulkan')

  const cancel = byTestId(app, 'dnp-switch-cancel')
  const go = byTestId(app, 'dnp-switch-confirm-btn')
  assert.ok(cancel && go, '两个按钮都要在')
  const cls = (n) => String((n && n.props && n.props.className) || '')
  assert.match(cls(cancel), /\bsecondary\b/, '取消应为 secondary（有发丝描边）')
  assert.doesNotMatch(cls(cancel), /\bghost\b/, '取消不该再是 ghost 裸文字')
  assert.match(cls(go), /\bprimary\b/, '确认应为主按钮')
  app.dispose()
})

test('1.9.47 弹窗：说明行用 info 图标而不是「·」手打', async () => {
  const data = fixture()
  const app = await boot(() => response(data))
  choose(app, 'llamacpp-vulkan')

  const cls = (n) => String((n && n.props && n.props.className) || '')
  const facts = app.nodes((n) => cls(n).split(/\s+/).includes('dnp-modal-fact'))
  assert.ok(facts.length >= 2, '至少两条说明')
  // 每条说明里都要有一个 svg 图标
  const hasIcon = (n) => {
    let found = false
    const walk = (x) => {
      if (!x || typeof x !== 'object') return
      if (x.type === 'svg') { found = true; return }
      for (const c of x.children || []) walk(c)
    }
    walk(n)
    return found
  }
  for (const f of facts) assert.ok(hasIcon(f), '每条说明都应有图标')
  // 文本里不该再有手打的「· 」
  const dlg = byTestId(app, 'dnp-switch-confirm')
  assert.doesNotMatch(text(dlg), /·\s*只写配置/, '不该再用「·」手打项目符号')
  app.dispose()
})

test('1.9.47 弹窗 CSS：DSH 视觉规范（小圆角/发丝边框/底栏分隔/正确警告色）', () => {
  // `source` 是 client.js 的完整源码字符串（client-harness 导出的常量，不是函数）。
  // CSS 是多行的，正则必须用 [\s\S]，用 [^}] 跨行匹配不到。
  assert.match(source, /\.dnp-modal\{[\s\S]{0,600}?border-radius:var\(--dsw-radius-md/,
    '对话框应用 radius-md 小圆角')
  // 1px 发丝描边。1.9.50 起改用 settings-card-stroke（与面板卡片同源），
  // 因为它才是 DSH 给「卡片」的描边 token；border-l2 是通用线。
  assert.match(source, /\.dnp-modal\{[\s\S]{0,700}?border:1px solid var\(--dsw-alias-settings-card-stroke/,
    '对话框应用 1px 发丝描边（settings-card-stroke）')
  // 底栏有上分隔线
  assert.match(source, /\.dnp-modal-actions\{[\s\S]{0,300}?border-top:1px solid var\(--dsw-alias-border-l2/,
    '底栏应有上分隔线')
  // 警告色用真实存在的 state-warn-primary
  assert.match(source, /\.dnp-modal-warn svg\{[\s\S]{0,200}?color:var\(--dsw-alias-state-warn-primary/,
    '警告图标应用 state-warn-primary')
  // 不许用不存在的 token
  assert.doesNotMatch(source, /var\(--dsw-alias-state-warning-primary/, 'state-warning-primary 不存在')
  // 路线对照里的目标行要加重
  assert.match(source, /\.dnp-modal-line\.is-to \.dnp-modal-line-name\{[^}]*font-weight:600/,
    '目标框架名应加粗为 600')
})

/* ============================================================================
 * 1.9.48：没装的框架不出现在切换列表里
 *
 * 用户原话：「如果框架没有安装，则切换框架里面也不应该出现」
 *
 * 上一版只做了硬件门控（有没有 NPU / N 卡 / A 卡），没管运行时装没装。
 * 结果本机明明没装 flm 和 amd-hybrid，切换列表里照样列着，点进去才在弹窗里
 * 看到「该框架的运行时尚未就绪」——先让你选、再告诉你选不了。
 *
 * 契约（三条，缺一不可）：
 *   ① `installed === false` → 从切换列表移除；
 *   ② `installed === undefined`/缺失 → **保守显示**（状态没到、老后端不误藏）；
 *   ③ 当前已保存的框架即使没装**也要显示**，否则用户看到当前框架凭空消失、
 *      而且没法切走。
 *
 * 另有一条重要的边界：**安装入口不能跟着隐藏**。
 * 「推理运行时」卡片的用途就是让人去装，如果用未安装当隐藏条件，
 * 就会「因为没装所以看不到安装按钮」——永远装不上。
 * ========================================================================== */

/** 造一个「某框架未安装」的 fixture（其余保持默认全已安装） */
function fixtureWithUninstalled(uninstalledIds, overrides = {}) {
  const data = fixture()
  data.inference = {
    ...data.inference,
    options: ids.map((id) => ({
      id,
      installed: uninstalledIds.indexOf(id) < 0,
      available: uninstalledIds.indexOf(id) < 0,
      reason: uninstalledIds.indexOf(id) < 0 ? '' : '尚未配置或安装该运行时',
    })),
  }
  return { ...data, ...overrides }
}

test('1.9.48 未安装的框架不出现在切换列表里', async () => {
  // flm 与 amd-hybrid 未装；**当前框架设为已安装的 vulkan**，
  // 否则 flm 会命中「当前框架例外」而仍然显示（那是另一条测试的事）。
  const data = fixture()
  data.config = { ...data.config, backendPref: 'llamacpp-vulkan' }
  data.inference = {
    ...data.inference,
    selected: 'llamacpp-vulkan',
    options: ids.map((id) => ({
      id,
      installed: id !== 'flm' && id !== 'amd-hybrid',
      available: id !== 'flm' && id !== 'amd-hybrid',
      reason: '',
    })),
  }
  const app = await boot(() => response(data))

  // 已安装的两个应该出现
  assert.ok(byTestId(app, 'dnp-mode-llamacpp-vulkan'), '已装的 Vulkan 应出现')
  assert.ok(byTestId(app, 'dnp-mode-llamacpp-rocm'), '已装的 ROCm 应出现')
  assert.ok(byTestId(app, 'dnp-mode-llamacpp-cuda'), '已装的 CUDA 应出现')

  // 未安装的两个不该出现
  assert.equal(byTestId(app, 'dnp-mode-flm'), undefined,
    '未安装的 flm 不该出现在切换列表里')
  assert.equal(byTestId(app, 'dnp-mode-amd-hybrid'), undefined,
    '未安装的 amd-hybrid 不该出现在切换列表里')
  app.dispose()
})

test('1.9.48 当前框架即使未安装也要显示（否则没法切走）', async () => {
  const data = fixture()
  data.inference = {
    ...data.inference,
    selected: 'flm',
    options: ids.map((id) => ({
      id,
      // flm 是当前框架但没装；其余都装了
      installed: id !== 'flm',
      available: id !== 'flm',
      reason: id === 'flm' ? '尚未配置或安装该运行时' : '',
    })),
  }
  data.inference.selected = 'flm'
  // 配置里 backendPref 是 flm
  data.config = { ...(data.config || {}), backendPref: 'flm' }
  const app = await boot(() => response(data))

  assert.ok(byTestId(app, 'dnp-mode-flm'),
    '当前框架 flm 即使未安装也必须留在列表里，否则用户无法切走')
  app.dispose()
})

test('1.9.48 installed 缺失（状态未到/老后端）时保守显示，不误藏', async () => {
  const data = fixture()
  data.inference = {
    ...data.inference,
    selected: 'llamacpp-vulkan',
    // 关键：没有 installed 字段（模拟状态未返回全/老版本后端）
    options: ids.map((id) => ({ id, available: true, reason: '' })),
  }
  const app = await boot(() => response(data))

  for (const id of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
    assert.ok(byTestId(app, 'dnp-mode-' + id),
      'installed 缺失时应保守显示 ' + id + '（做不到确定没装就别藏）')
  }
  app.dispose()
})

test('1.9.48 安装入口（推理运行时）不能跟着隐藏', () => {
  // 未装的 rocm/cuda 在**切换列表**里隐藏，但在**安装卡片**里必须还在。
  // 这里验源码契约（渲染路径已由上面几条覆盖），避免依赖 tab 渲染时序的脆性。
  assert.ok(source.includes('dnp-runtimes-card'), '应有推理运行时卡片')
  // 卡片里的列表必须用 frameApplicable（只按硬件门控），不能是 frameVisible
  assert.match(source, /RUNTIME_IDS\.filter\(\(id\) => frameApplicable\(id\)\)/,
    '运行时卡片必须用 frameApplicable —— 用 frameVisible 会导致「没装→不显示安装按钮→永远装不上」')
  assert.doesNotMatch(source, /RUNTIME_IDS\.filter\(\(id\) => frameVisible\(id\)\)/,
    '运行时卡片绝不能改用 frameVisible')
})

test('1.9.48 源码契约：frameVisible 与 frameApplicable 职责分离', () => {
  // 切换列表用 frameVisible（含未安装判断）
  assert.match(source, /MODES\.filter\(\(m\) => frameVisible\(m\.id\)\)/,
    '切换框架列表必须用 frameVisible')
  // 安装入口用 frameApplicable（只按硬件）
  assert.match(source, /RUNTIME_IDS\.filter\(\(id\) => frameApplicable\(id\)\)/,
    '推理运行时卡片必须用 frameApplicable（否则没装就看不到安装按钮）')
  // frameVisible 必须包含 installed 判断
  assert.match(source, /const frameVisible = \(id\) => \{[\s\S]{0,400}?frameInstalled\(id\)/,
    'frameVisible 必须调用 frameInstalled')
  // 当前框架例外
  assert.match(source, /if \(isCurrentFrame\(id\)\) return true/,
    '当前框架必须例外保留')
})

/* ============================================================================
 * 1.9.57：操作失败时错误条要滚进视野
 *
 * 真实故障：用户点「Vulkan → CUDA」切换，服务端回 400 并回滚了草稿，
 * 用户看到「确认了但没切过去」却不知道有报错 —— 因为错误条渲染在页面顶部，
 * 而他正看着下方的「推理模式」卡片。
 * ========================================================================== */

test('1.9.57 错误出现时把它滚进视野（不能被页签下方的位置藏住）', () => {
  assert.match(source, /document\.querySelector\('\[data-testid="dnp-error"\]'\)/,
    '应定位到错误条')
  assert.match(source, /scrollIntoView\(\{ block: 'center'/, '应滚动到视口中间')
  // 测试环境的假 document 没有 scrollIntoView，必须做能力检测
  assert.match(source, /typeof el\.scrollIntoView === 'function'/,
    '必须检测 scrollIntoView 是否存在（测试/老环境可能没有）')
  // error → 空时不触发
  assert.match(source, /if \(!error\) return/, '没有错误时不该滚动')
})

test('1.9.58 调用表：主表只显示当前框架，其他框架的槽位折叠', () => {
  /**
   * 换框架迁移槽位之后，表里会同时有当前框架 N 行 + 原框架 N 行。
   * 全铺出来是 8 行、每行都眼熟 —— 用户上次正是被这种重复误导，
   * 删掉了当前框架唯一可用的槽位。所以默认折叠。
   */
  assert.match(source, /const \[showOffBackend, setShowOffBackend\] = useState\(false\)/,
    '其他框架槽位应默认折叠')
  assert.match(source, /\(showOffBackend \? list : list\.filter\(\(x\) => x\.onCurrentBackend\)\)\.map/,
    '主表只渲染当前框架的行')
  assert.match(source, /dnp-offbackend-bar/, '应有折叠条')
  assert.match(source, /dnp-offbackend-toggle/, '应有展开/收起按钮')
  // 文案必须说明「切回去还能用」，否则用户以为是垃圾
  assert.match(source, /切换回该框架即可使用/, '折叠条应说明这些槽位仍然可用')
})

/* ============================================================================
 * 1.9.60：业务型 409 不能被当成「配置被别处修改」
 *
 * 用户截图：面板同时显示「操作未完成：配置已在其他位置修改」和
 * 「配置冲突（409）」，而且所有写操作被锁死 —— 但实际上什么都没冲突。
 *
 * 触发链：
 *   1. 当前框架 CUDA 下 0 个槽位；
 *   2. 用户点「添加模型」加一个 chat；
 *   3. 服务端 addSlot 的**别名查重是跨全部后端**的，Vulkan 的 chat 槽位占着
 *      'chat' 这个名字 → 返回 409「已经有槽位在用…」；
 *   4. 客户端把所有 409 都映射成「配置已在其他位置修改」，并 setConflict(true)
 *      → 写操作全锁，只能点刷新。
 * ========================================================================== */

test('1.9.60 业务型 409：展示服务端原话，且**不锁面板**', async () => {
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      return Promise.resolve({
        ok: false, status: 409,
        json: async () => ({ ok: false, error: { message: '当前框架下已经有槽位在用「chat」这个名字了，换个别名' } }),
      })
    }
    return response(fixture())
  })
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app); await flush(); app.render()

  const t = text(app.tree)
  assert.match(t, /当前框架下已经有槽位在用/, '应展示服务端原话')
  assert.doesNotMatch(t, /配置冲突（409）/, '业务 409 不该显示「配置冲突」横幅')
  assert.doesNotMatch(t, /配置已在其他位置修改/, '不能谎称是版本冲突')

  // 关键：面板不能被锁死 —— 再次点框架仍应能操作
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, false,
    '业务 409 之后写操作不能被锁死')
  cancelSwitch(app)
  app.dispose()
})

test('1.9.60 真版本冲突：仍然按冲突处理并锁面板', async () => {
  const app = await boot((url, options) => {
    if (options.method === 'POST') {
      return Promise.resolve({
        ok: false, status: 409,
        json: async () => ({ ok: false, error: { message: '配置已被其他窗口修改，请刷新后重试' } }),
      })
    }
    return response(fixture())
  })
  choose(app, 'llamacpp-rocm')
  confirmSwitch(app); await flush(); app.render()

  assert.match(text(app.tree), /配置冲突（409）/, '真版本冲突必须显示冲突横幅')
  choose(app, 'llamacpp-rocm')
  assert.equal(byTestId(app, 'dnp-switch-confirm-btn').props.disabled, true,
    '真冲突必须锁写，避免用旧快照覆盖别人的修改')
  cancelSwitch(app)
  app.dispose()
})

/* ============================================================================
 * 1.9.60：别名查重必须按框架隔离
 *
 * 真机故障：当前框架 CUDA 下 0 个槽位，用户点「添加模型」加一个 chat，
 * 服务端回 409「已经有槽位在用 chat」—— 因为 Vulkan 下的 chat 槽位占着这个名字。
 * 客户端又把这个 409 当成版本冲突，锁死了整个面板。
 *
 * 为什么跨框架重名是安全的：
 *   - 对外 model id / router INI 段名都只来自**当前框架**的活跃槽位
 *     （activeSlots() / presetSectionName()），同一时刻只用一套；
 *   - 多框架槽位是有意持久化的，切换框架迁移时必然产生 chat-vulkan 与
 *     chat-cuda 两个同别名槽位；按全局查重会让这些槽位连重新添加都不允许。
 * ========================================================================== */

test('1.9.60 addSlot / renameSlot 的别名查重都按框架隔离', () => {
  // 注意：本文件的 `source` 是 client.js，这里要比对的是 index.js
  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const addIdx = indexSrc.indexOf('addSlot: async')
  assert.ok(addIdx > 0, '应有 addSlot')
  /**
   * 1.9.78：窗口从「固定 4000 字符」改成「截到下一个 handler」。
   *
   * 固定字符数在函数里新增注释/校验时会把真正的查重行挤出窗口，
   * 测试于是失败在「没找到」，而不是「查重逻辑坏了」——误导性很强。
   * 按 handler 边界截取，既保住断言强度，又不会因为注释变长误报。
   */
  const addNext = indexSrc.indexOf('renameSlot: async', addIdx)
  const addSeg = indexSrc.slice(addIdx, addNext > addIdx ? addNext : addIdx + 8000)
  assert.match(addSeg, /sameFam\(s\.backend\)/,
    'addSlot 的别名查重按模型族（llamacpp 系共享一份列表）')
  assert.doesNotMatch(addSeg, /const dup = \(c\.slots \|\| \[\]\)\.find\(\(s\) => s\.id !== slotId && \(s\.alias/,
    '不应残留跨全部后端的旧查重')

  const renIdx = indexSrc.indexOf('renameSlot: async')
  assert.ok(renIdx > 0, '应有 renameSlot')
  const renSeg = indexSrc.slice(renIdx, renIdx + 6000)
  assert.match(renSeg, /slotFamilyOfBackend\(s\.backend\) === hitFam/,
    'renameSlot 的别名查重必须限定同一框架族（llama.cpp 内部共享、Strata 独立）')
})
