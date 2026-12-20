/**
 * 1.7.0「一键部署 OGA 环境」面板行为测试。
 *
 * 位置契约（用户截图里的红框）：选中「AMD 混合 · ONNX Runtime GenAI」后，
 * 「OGA 环境尚未就绪」提示卡的操作行里，紧挨「配置 OGA 环境」必须有「一键部署 OGA 环境」。
 * 这里用 test/client-harness.mjs 的真实渲染树验证：按钮出现、二次确认、POST 契约、
 * 进度/人工步骤/日志渲染、取消入口，以及设置页的状态回显。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  fixture, response, flush, harness, text, byTestId, writes,
} from './client-harness.mjs'

function radio(app, id) {
  return app.nodes((n) => n.type === 'input' && n.props && n.props.type === 'radio' && n.props.value === id)[0]
}
/**
 * 1.9.45：点框架单选不再直接改草稿，而是弹出确认框（用户要求「点框架立刻弹窗确认，
 * 确认就切、取消就不切」）。这些用例关心的是「切到 AMD 混合之后」的界面，
 * 所以这里连确认一起点掉，并**等写请求落定**——切换还是进行中时 `perform()`
 * 的互斥门禁会挡掉后续的 OGA 部署请求（那是正确行为，测试必须跟上节奏）。
 */
async function choose(app, id) {
  radio(app, id).props.onChange()
  app.render()
  const confirm = byTestId(app, 'dnp-switch-confirm-btn')
  if (confirm) {
    confirm.props.onClick()
    app.render()
    await flush()
    app.render()
  }
}
async function bootWith(setup) {
  const initial = fixture()
  if (setup !== undefined) initial.ogaSetup = setup
  /**
   * 1.9.45：切换框架现在是一次真实的 `/backend` 写请求。如果 fetcher 永远回同一份
   * fixture（backendPref 一直是 flm），写成功后紧跟着的轮询会用旧快照把草稿冲回 flm，
   * 于是「切到 AMD 混合」在这组用例里永远不生效。
   * 所以这里让 fetcher 记住写进去的 backendPref，模拟真实后端的持久化行为。
   */
  let data = initial
  const app = harness((url, options) => {
    if (options.method !== 'POST') return response(data)
    const body = JSON.parse(options.body || '{}')
    if (body.id) data = { ...data, config: { ...data.config, backendPref: body.id } }
    return response({ ok: true, config: data.config, rev: data.rev, runtime: data.runtime, inference: data.inference })
  })
  await flush()
  app.render()
  return { app, initial }
}
function idleSetup(over = {}) {
  return {
    status: 'idle', revision: 0, current: '', startedAt: null, finishedAt: null,
    steps: [], nextActions: [], tail: [], applied: {}, error: '',
    detected: { python: { found: false }, sdk: { found: false }, model: { found: false } },
    ...over,
  }
}
const runningSetup = idleSetup({
  status: 'running', revision: 3, current: 'venv', startedAt: 1762268000000,
  steps: [
    { id: 'python', title: '定位 Python 3.12', state: 'ok', detail: 'D:\\dsh-npu-data\\oga\\python312\\python.exe', startedAt: 1, finishedAt: 2 },
    { id: 'venv', title: '创建隔离虚拟环境', state: 'running', detail: '正在创建 D:\\dsh-npu-data\\oga\\venv', startedAt: 3, finishedAt: null },
    { id: 'wheel', title: '安装 AMD OGA wheel', state: 'pending', detail: '', startedAt: null, finishedAt: null },
  ],
})

test('红框位置：选中 AMD 混合后提示卡里出现「一键部署 OGA 环境」且与「配置 OGA 环境」同排', async () => {
  const { app } = await bootWith()
  await choose(app, 'amd-hybrid')
  const guide = byTestId(app, 'dnp-oga-guide')
  assert.ok(guide, '缺少 OGA 提示卡')
  const deploy = byTestId(app, 'dnp-oga-deploy')
  assert.ok(deploy, '红框位置缺少一键部署按钮')
  assert.match(text(deploy), /一键部署 OGA 环境/)
  // 同一个操作行（dnp-actions）里还有「配置 OGA 环境」
  const row = app.nodes((n) => n.props && n.props.className === 'dnp-actions' && (n.children || []).some((c) => c && c.props && c.props['data-testid'] === 'dnp-oga-deploy'))[0]
  assert.ok(row, '一键部署按钮不在 dnp-actions 操作行里')
  assert.match(text(row), /配置 OGA 环境/)
  app.dispose()
})

test('一键部署必须二次确认：先出确认按钮，确认后才 POST oga/setup/start 且带 confirm:true + CSRF', async () => {
  const { app } = await bootWith()
  await choose(app, 'amd-hybrid')
  /**
   * 1.9.45：`choose()` 现在会顺带发一次 `/backend` 切换请求（点框架→弹窗确认）。
   * 所以不能再断言「writes 总数为 0」，要**按路由**判断 OGA 部署有没有被提前触发。
   */
  const ogaPosts = () => writes(app).filter((c) => /\/oga\/setup\/(start|cancel)$/.test(c.url))
  assert.equal(ogaPosts().length, 0, '切到 AMD 混合本身不该触发 OGA 部署')
  byTestId(app, 'dnp-oga-deploy').props.onClick()
  app.render()
  assert.equal(ogaPosts().length, 0, '点第一下不能直接发 OGA 部署写请求')
  const confirm = byTestId(app, 'dnp-oga-deploy-confirm')
  assert.ok(confirm, '缺少确认按钮')
  confirm.props.onClick()
  await flush()
  const post = writes(app).find((c) => /\/oga\/setup\/start$/.test(c.url))
  assert.ok(post, '缺少 POST oga/setup/start')
  const body = JSON.parse(post.options.body)
  assert.equal(body.confirm, true)
  assert.ok(post.options.headers['x-dsh-npu-csrf'], '写请求必须带 CSRF 头')
  assert.ok(post.options.headers['x-dsh-npu-base-rev'], '写请求必须带 baseRev 头')
  app.dispose()
})

test('部署中：渲染步骤进度、当前步、取消入口，并可用取消按钮 POST cancel', async () => {
  const { app } = await bootWith(runningSetup)
  await choose(app, 'amd-hybrid')
  assert.equal(text(byTestId(app, 'dnp-oga-setup-progress')), '1/3 步完成 · 正在：创建隔离虚拟环境')
  assert.ok(byTestId(app, 'dnp-oga-step-python'))
  assert.equal(byTestId(app, 'dnp-oga-step-venv').props['data-state'], 'running')
  assert.match(text(byTestId(app, 'dnp-oga-setup')), /正在创建 D:\\dsh-npu-data\\oga\\venv/)
  // 运行中按钮变「部署中…」且禁用，避免重复触发
  const deploy = byTestId(app, 'dnp-oga-deploy')
  assert.match(text(deploy), /部署中/)
  assert.equal(deploy.props.disabled, true)
  byTestId(app, 'dnp-oga-deploy-cancel').props.onClick()
  await flush()
  assert.ok(writes(app).some((c) => /\/oga\/setup\/cancel$/.test(c.url)), '缺少 POST oga/setup/cancel')
  app.dispose()
})

test('部署完成但缺人工步骤：明确列出 SDK / hybrid 模型包，不谎报装完', async () => {
  const done = idleSetup({
    status: 'done', revision: 9, finishedAt: 1762268100000,
    steps: [
      { id: 'python', title: '定位 Python 3.12', state: 'ok', detail: '3.12.10 · 64 位' },
      { id: 'venv', title: '创建隔离虚拟环境', state: 'ok', detail: 'D:\\dsh-npu-data\\oga\\venv' },
      { id: 'sdk', title: '定位 AMD Ryzen AI SDK', state: 'manual', detail: '未找到 SDK' },
    ],
    nextActions: [
      { id: 'sdk', title: '安装 AMD Ryzen AI SDK 1.8', detail: '需要 AMD 账号，从官方页面下载安装器', url: 'https://ryzenai.docs.amd.com/' },
      { id: 'model', title: '准备 hybrid ONNX 模型包', detail: '同一个模型图 NPU prefill + iGPU decode' },
    ],
    applied: { pythonExe: 'D:\\dsh-npu-data\\oga\\venv\\Scripts\\python.exe', sdkRoot: '', modelDir: '' },
  })
  const { app } = await bootWith(done)
  await choose(app, 'amd-hybrid')
  assert.match(text(byTestId(app, 'dnp-oga-setup')), /部署完成/)
  const actions = byTestId(app, 'dnp-oga-next-actions')
  assert.ok(actions, '缺少人工步骤提示')
  assert.match(text(actions), /AMD Ryzen AI SDK/)
  assert.match(text(actions), /hybrid ONNX 模型包/)
  const link = app.nodes((n) => n.type === 'a' && n.props && n.props.href === 'https://ryzenai.docs.amd.com/')[0]
  assert.ok(link, '官方下载页链接必须是可点的 a 标签')
  assert.equal(link.props.rel, 'noreferrer noopener')
  app.dispose()
})

test('部署失败：显示失败原因与折叠日志，按钮可重新部署', async () => {
  const failed = idleSetup({
    status: 'failed', revision: 12, error: 'venv 创建失败：python.exe 不可用', tail: ['[python] 未找到 3.12', '[venv] exit 1'],
    steps: [{ id: 'python', title: '定位 Python 3.12', state: 'failed', detail: '未找到 3.12' }],
  })
  const { app } = await bootWith(failed)
  await choose(app, 'amd-hybrid')
  assert.match(text(byTestId(app, 'dnp-oga-setup-error')), /venv 创建失败/)
  assert.match(text(byTestId(app, 'dnp-oga-setup-log')), /exit 1/)
  assert.match(text(byTestId(app, 'dnp-oga-deploy')), /重新部署 OGA 环境/)
  assert.equal(byTestId(app, 'dnp-oga-deploy').props.disabled, false)
  app.dispose()
})

test('设置页回显部署状态，并把「到启动页选择混合模式」换成「去启动页一键部署」', async () => {
  const { app } = await bootWith(runningSetup)
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const state = byTestId(app, 'dnp-settings-oga-setup-state')
  assert.ok(state, '设置页缺少部署状态行')
  assert.match(text(state), /一键部署：部署中（1\/3 步）/)
  assert.match(text(app.tree), /去启动页一键部署/)
  app.dispose()
})
