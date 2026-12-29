/**
 * Hearthcore 4.0（从零重构版）前端核心交互回归测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, byTestId, text, writes } from './client-harness.mjs'

function richFixture() {
  const f = fixture()
  f.config.backendPref = 'llamacpp-cuda'
  f.config.slots = [
    { id: 'chat', role: 'chat', model: 'D:/models/Qwen3-8B.gguf', backend: 'llamacpp-cuda', alias: 'chat', keepLoaded: false, idleSec: 300 },
    { id: 'vision', role: 'vision', model: 'D:/models/LFM3-Omni.gguf', backend: 'llamacpp-cuda', alias: 'vision', keepLoaded: true, idleSec: 0 },
  ]
  f.runtime.slots = [
    { id: 'chat', role: 'chat', model: 'D:/models/Qwen3-8B.gguf', backend: 'llamacpp-cuda', ready: true, running: true, busy: 1, keepLoaded: false, via: 'router' },
    { id: 'vision', role: 'vision', model: 'D:/models/LFM3-Omni.gguf', backend: 'llamacpp-cuda', ready: false, running: false, busy: 0, keepLoaded: true },
  ]
  f.inference.selected = 'llamacpp-cuda'
  return f
}

test('V4 概览首屏：顶部融合指挥舱（状态+管线+实时遥测，无冗余启动按钮）+ 统一分层运行池 + 统一模型卡片', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  const deck = byTestId(app, 'dnp-start-card')
  assert.ok(deck, '顶部融合指挥舱')
  assert.ok(byTestId(app, 'dnp-scheduler-strip'), '指挥舱下方统一分层运行池')
  assert.equal(byTestId(app, 'dnp-hero-hud'), undefined, '已移除右侧圆圈实时负载 HUD')
  assert.equal(byTestId(app, 'dnp-hero-gauge'), undefined, '已移除大号仪表环')
  assert.equal(byTestId(app, 'dnp-start-btn'), undefined, '按需架构下不再显示冗余的启动推理按钮')
  assert.equal(byTestId(app, 'dnp-start-more'), undefined, '不再显示冗余的预热其余模型按钮')
  assert.ok(byTestId(app, 'dnp-console-card'), '实时遥测控制台已融合进顶部指挥舱')
  assert.ok(byTestId(app, 'dnp-slot-chat'), '统一模型卡 chat')
  assert.ok(byTestId(app, 'dnp-slot-vision'), '统一模型卡 vision')
  assert.ok(byTestId(app, 'dnp-open-add-slot'), '添加模型按钮')
  assert.equal(byTestId(app, 'dnp-mode-llamacpp-cuda'), undefined, '统一工作台不再显示框架切换条')
  assert.equal(byTestId(app, 'dnp-plugin-hint'), undefined, '已移除重复的插件接入指引折叠块')
  app.dispose()
})

test('V4 统一分层运行池：CUDA 基底仅显示兼容的 T10 与内存池（隐藏 RX 9070 XT）', async () => {
  const f = richFixture()
  f.config.computeBase = 'cuda'
  f.scheduler = {
    budgets: { vramBudgetMB: 16384, ramBudgetMB: 32768, totalRamMB: 65536, freeRamMB: 40000 },
    pool: { totalPoolMB: 65536, usedPoolMB: 8192, warmBudgetMB: 32768, warmUsedMB: 4096 },
    gpus: [
      { id: 'gpu-0', index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramTotalMB: 16384, vramBudgetMB: 16384, realVramUsedMB: 512 },
      { id: 'gpu-1', index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramTotalMB: 16384, vramBudgetMB: 16384, realVramUsedMB: 2048 },
    ],
    queue: [],
    engines: [],
    drivers: [],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  const stripTxt = text(byTestId(app, 'dnp-scheduler-strip'))
  assert.match(stripTxt, /Tesla T10/)
  assert.match(stripTxt, /内存池 RAM/)
  assert.equal(stripTxt.includes('RX 9070 XT'), false, 'CUDA 基底下不应显示 AMD RX 9070 XT')
  app.dispose()
})

test('V4 统一分层运行池：按当前后端与已选显卡严格过滤（无硬件/未选中不显示）', async () => {
  const mkSched = () => ({
    budgets: { vramBudgetMB: 32768, ramBudgetMB: 32768, totalRamMB: 65536, freeRamMB: 40000 },
    pool: { totalPoolMB: 81920, usedPoolMB: 8192, warmBudgetMB: 32768, warmUsedMB: 4096, npuActive: true },
    gpus: [
      { id: 'gpu-0', index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramTotalMB: 16384, vramBudgetMB: 16384, realVramUsedMB: 512 },
      { id: 'gpu-1', index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramTotalMB: 16384, vramBudgetMB: 16384, realVramUsedMB: 2048 },
    ],
    queue: [],
    engines: [],
    drivers: [],
  })

  // 1) 未锁定 computeBase，但当前后端为 llamacpp-cuda → 仅显示 NVIDIA CUDA 卡，隐藏 AMD 与未装的 NPU
  const f1 = richFixture()
  f1.config.computeBase = ''
  f1.config.backendPref = 'llamacpp-cuda'
  f1.inference = { ...(f1.inference || {}), selected: 'llamacpp-cuda' }
  f1.backends = { ...(f1.backends || {}), hardware: { available: true, gpus: mkSched().gpus, npus: [] } }
  f1.scheduler = mkSched()
  const app1 = harness(() => response(f1))
  await flush(6); app1.render()
  const t1 = text(byTestId(app1, 'dnp-scheduler-strip'))
  assert.match(t1, /Tesla T10/)
  assert.equal(t1.includes('RX 9070 XT'), false)
  assert.equal(t1.includes('NPU 通道活跃'), false)
  app1.dispose()

  // 2) Vulkan 下指定单卡 preferredGpu='1' → 仅显示 GPU1
  const f2 = richFixture()
  f2.config.computeBase = 'vulkan'
  f2.config.preferredGpu = '1'
  f2.scheduler = mkSched()
  const app2 = harness(() => response(f2))
  await flush(6); app2.render()
  const t2 = text(byTestId(app2, 'dnp-scheduler-strip'))
  assert.match(t2, /Tesla T10/)
  assert.equal(t2.includes('RX 9070 XT'), false)
  app2.dispose()

  // 3) CUDA 双卡（未锁单卡）→ 显示两张 NVIDIA 卡
  const f3 = richFixture()
  f3.config.computeBase = 'cuda'
  f3.config.preferredGpu = ''
  f3.scheduler = {
    ...mkSched(),
    gpus: [
      { id: 'gpu-0', index: 0, name: 'NVIDIA RTX 4090', vendor: 'nvidia', vramTotalMB: 24576, vramBudgetMB: 24576, realVramUsedMB: 1024 },
      { id: 'gpu-1', index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramTotalMB: 16384, vramBudgetMB: 16384, realVramUsedMB: 2048 },
    ],
  }
  const app3 = harness(() => response(f3))
  await flush(6); app3.render()
  const t3 = text(byTestId(app3, 'dnp-scheduler-strip'))
  assert.match(t3, /RTX 4090/)
  assert.match(t3, /Tesla T10/)
  app3.dispose()
})

test('V4 统一工作台：合并配置槽位与运行态槽位（停机也展示全部模型）', async () => {
  const f = richFixture()
  f.config.slots.push({ id: 'strata-moe', role: 'chat', model: 'D:/models/Qwen4.strata', backend: 'strata-hip', alias: 'qwen4', keepLoaded: false, idleSec: 300 })
  const app = harness(() => response(f))
  await flush(6); app.render()
  assert.ok(byTestId(app, 'dnp-slot-chat'), 'llama.cpp 槽位')
  assert.ok(byTestId(app, 'dnp-slot-strata-moe'), 'Strata 槽位在同一工作台展示')
  app.dispose()
})

test('V4 统一模型卡片：一键切换常驻 ON/OFF', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  byTestId(app, 'dnp-slot-pin-chat').props.onClick(); await flush(6); app.render()
  const w = writes(app)
  assert.equal(w.length, 1)
  assert.match(w[0].url, /\/slot\/keep$/)
  assert.deepEqual(JSON.parse(w[0].options.body), { id: 'chat', on: true })
  app.dispose()
})

test('V4 统一模型卡片：手动设置单模型运行框架', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  byTestId(app, 'dnp-slot-backend-chat').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-slot-backend-modal'), '应弹出设置运行框架弹窗')
  byTestId(app, 'dnp-slot-backend-select').props.onChange({ target: { value: 'llamacpp-vulkan' } }); app.render()
  byTestId(app, 'dnp-slot-backend-save').props.onClick(); await flush(6); app.render()
  const w = writes(app)
  assert.equal(w.length, 1)
  assert.match(w[0].url, /\/slot\/backend$/)
  assert.deepEqual(JSON.parse(w[0].options.body), { id: 'chat', backend: 'llamacpp-vulkan' })
  app.dispose()
})

test('V4 设置页：左侧栏 4 分组切换不丢草稿，改值弹出悬浮保存 Dock', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  const nameInput = app.nodes((n) => n.props && n.props.id === 'dnp-display-name')[0]
  nameInput.props.onChange({ target: { value: '我的燧心 4.0' } }); app.render()
  assert.match(text(app.tree), /有未保存的修改/, '应出现悬浮保存 Dock')
  byTestId(app, 'dnp-settings-pane-performance').props.onClick(); app.render()
  byTestId(app, 'dnp-settings-pane-connect').props.onClick(); app.render()
  const after = app.nodes((n) => n.props && n.props.id === 'dnp-display-name')[0]
  assert.equal(after.props.value, '我的燧心 4.0', '切换分组不应丢草稿')
  app.dispose()
})

test('V4 诊断页：统计卡 + 健康自检 + 终端日志台', async () => {
  const app = harness((u) => {
    if (String(u).includes('/diagnostics')) return response({ ok: true, mode: 'llamacpp-cuda' })
    if (String(u).includes('/logs')) return response({ ok: true, lines: ['boot ok', 'ready'] })
    return response(richFixture())
  })
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-diag').props.onClick(); app.render()
  byTestId(app, 'dnp-diag-btn').props.onClick(); await flush(6); app.render()
  assert.ok(byTestId(app, 'dnp-diag-pre'))
  assert.ok(byTestId(app, 'dnp-logs-pre'))
  assert.match(text(byTestId(app, 'dnp-logs-pre')), /boot ok/)
  app.dispose()
})

test('V4 卸载清理：定时器与监听全部回收', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  app.dispose()
  assert.ok(app.clearedTimers >= 1, '定时器已清理')
  assert.equal(app.listeners.size, 0, 'visibilitychange 已移除')
  assert.ok(app.unregistered.length >= 1, '插槽已注销')
})

test('V4 按需待命与暂停恢复防白屏：默认无启动按钮、暂停时可恢复按需服务、运行中可停止', async () => {
  let state = richFixture()
  state.config.runtimeEnabled = false
  state.runtime.slots = state.runtime.slots.map((s) => ({ ...s, ready: false, running: false, busy: 0 }))
  let resolvePost
  const app = harness((url, options) => {
    if (options.method === 'POST' && String(url).endsWith('/runtime/start')) {
      return new Promise((r) => { resolvePost = r })
    }
    if (options.method === 'POST' && String(url).endsWith('/runtime/stop')) {
      state = { ...state, runtime: { ...state.runtime, slots: state.runtime.slots.map((s) => ({ ...s, ready: false, running: false })) } }
      return response({ ok: true, runtime: state.runtime, config: state.config, rev: 'rev-3' })
    }
    return response(state)
  })
  await flush(6); app.render()
  assert.equal(byTestId(app, 'dnp-start-btn'), undefined, '不再渲染启动推理按钮')
  const resumeBtn = byTestId(app, 'dnp-resume-btn')
  assert.ok(resumeBtn && !resumeBtn.props.disabled, 'runtimeEnabled=false 时应显示恢复按需服务按钮')
  resumeBtn.props.onClick()
  app.render()
  assert.ok(byTestId(app, 'dnp-notice'), 'pending 期间显示进行中横幅')
  state = {
    ...state,
    config: { ...state.config, runtimeEnabled: true },
    runtime: { ...state.runtime, slots: state.runtime.slots.map((s) => ({ ...s, ready: true, running: true })) },
  }
  resolvePost(response({ ok: true, runtime: state.runtime, config: state.config, rev: 'rev-2' }))
  await flush(8); app.render()
  assert.equal(byTestId(app, 'dnp-resume-btn'), undefined, '恢复后隐藏恢复按需服务按钮')
  assert.ok(byTestId(app, 'dnp-stop-btn'), '模型运行中时出现停止服务按钮')
  byTestId(app, 'dnp-stop-btn').props.onClick()
  await flush(6); app.render()
  assert.equal(byTestId(app, 'dnp-start-btn'), undefined, '停止后回到按需待命，不再显示启动推理按钮')
  assert.equal(byTestId(app, 'dnp-stop-btn'), undefined, '停止后隐藏停止服务按钮')
  app.dispose()
})

test('V4 弹窗防崩溃：添加模型、参数、能力、CD、改名按钮都能正常打开与关闭', async () => {
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  // 添加模型
  byTestId(app, 'dnp-open-add-slot').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-add-slot-modal'))
  // 能力编辑
  byTestId(app, 'dnp-role-edit-chat').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-task-editor'))
  // 卡片其他操作按钮（参数 / CD / 改名）
  const card = byTestId(app, 'dnp-slot-chat')
  const btns = app.nodes((n) => n.type === 'button' && n.props && typeof n.props.onClick === 'function')
  for (const label of ['参数', 'CD 5m', '改名']) {
    const b = btns.find((n) => text(n).includes(label))
    assert.ok(b, '缺少按钮：' + label)
    b.props.onClick()
    app.render()
  }
  assert.ok(card)
  app.dispose()
})

test('V4 全路由契约对齐：slot/args 发 preset、model/search 发 q、非法端口不崩溃、mods/tidy 带 confirm', async () => {
  const f = richFixture()
  f.download = { state: 'running', file: 'test.gguf', got: 50 * 1024 * 1024, total: 100 * 1024 * 1024 }
  const app = harness((url, options) => {
    if (String(url).endsWith('/model/search')) return response({ ok: true, items: [] })
    return response(f)
  })
  await flush(6); app.render()
  // 1. slot/args 发 preset（而非 params）
  const argBtn = app.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0]
  argBtn.props.onClick(); app.render()
  byTestId(app, 'dnp-args-save').props.onClick(); await flush(6); app.render()
  const argCall = writes(app).find((c) => String(c.url).endsWith('/slot/args'))
  assert.ok(argCall, '应发送 slot/args')
  assert.ok(Object.hasOwn(JSON.parse(argCall.options.body), 'preset'), '应携带 preset 字段')

  // 2. 模型库：实时下载进度条可见 + model/search 发 q + mods/tidy 带 confirm:true
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-download-progress'), '应显示实时下载进度条')
  const searchInput = app.nodes((n) => n.type === 'input' && n.props && String(n.props.placeholder || '').includes('模型仓库'))[0]
  searchInput.props.onChange({ target: { value: 'Qwen3' } }); app.render()
  const searchBtn = app.nodes((n) => n.type === 'button' && text(n).trim() === '搜索')[0]
  searchBtn.props.onClick(); await flush(6); app.render()
  const searchCall = writes(app).find((c) => String(c.url).endsWith('/model/search'))
  assert.ok(searchCall, '应发送 model/search')
  assert.equal(JSON.parse(searchCall.options.body).q, 'Qwen3', '应传 q 字段')
  const tidyBtn = app.nodes((n) => n.type === 'button' && text(n).includes('整理目录'))[0]
  tidyBtn.props.onClick(); await flush(6); app.render()
  const tidyCall = writes(app).find((c) => String(c.url).endsWith('/mods/tidy'))
  assert.ok(tidyCall && JSON.parse(tidyCall.options.body).confirm === true, 'mods/tidy 应带 confirm:true')

  // 3. 设置页非法端口不抛未捕获异常
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  const portInput = app.nodes((n) => n.props && n.props.id === 'dnp-port')[0]
  portInput.props.onChange({ target: { value: 'not-a-port' } }); app.render()
  const saveBtn = app.nodes((n) => n.type === 'button' && text(n).includes('保存并生效'))[0]
  saveBtn.props.onClick(); await flush(4); app.render()
  assert.ok(byTestId(app, 'dnp-error'), '非法端口应显示错误横幅而非崩溃')
  app.dispose()
})

test('V4 设置 → 显卡与设备：显示已探测显卡卡片并渲染下拉选择器（含双卡均衡）', async () => {
  const f = richFixture()
  f.config.advancedHardwareMode = true
  f.health = {
    ok: true,
    items: [{
      id: 'gpu', state: 'ok',
      gpus: [
        { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, vramGB: 16 },
        { index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 15359, vramGB: 16, ecc: true },
      ],
    }],
  }
  f.backends.deviceInventory = {
    'llamacpp-vulkan': { devices: ['Vulkan0: AMD Radeon RX 9070 XT (16304 MiB)', 'Vulkan1: NVIDIA Tesla T10 (15359 MiB)'] },
    'llamacpp-cuda': { devices: ['CUDA0: NVIDIA Tesla T10 (15359 MiB)'] },
    'llamacpp-rocm': { devices: [], error: '未安装 ROCm 运行时' },
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  byTestId(app, 'dnp-settings-pane-devices').props.onClick(); app.render()
  const cards = byTestId(app, 'dnp-gpu-cards')
  assert.ok(cards, '应展示已探测显卡卡片')
  assert.match(text(cards), /9070 XT/)
  assert.match(text(cards), /T10/)
  const vkSel = byTestId(app, 'dnp-device-bind-llamacpp-vulkan')
  assert.equal(vkSel.type, 'select', '应是下拉选择框')
  assert.match(text(vkSel), /双卡均衡/, '两张卡应出现双卡均衡选项')
  const stSel = byTestId(app, 'dnp-device-bind-strata')
  assert.equal(stSel.type, 'select', 'Strata 也应是下拉选择框')
  assert.match(text(stSel), /9070 XT/)
  assert.match(text(stSel), /T10/)
  app.dispose()
})

test('V4 宿主插槽：不再注册会话输入框状态条 conversation.input.dock', async () => {
  const app = harness(() => response(richFixture()))
  await flush(4); app.render()
  const names = app.registrations.map((r) => r.name)
  assert.equal(names.includes('conversation.input.dock'), false, '不应再向会话输入框注入状态条')
  assert.equal(names.includes('sidebar.panellist.trailing'), true, '应保留侧边栏实时状态胶囊')
  app.dispose()
})

test('V4 添加模型弹窗：Strata 只列 Strata 模型，切到 llama.cpp 列 GGUF 且含 CPU / 真实显卡', async () => {
  const f = richFixture()
  f.config.backendPref = 'strata-cuda'
  f.inference.selected = 'strata-cuda'
  f.models = [
    { backend: 'strata-cuda', id: 'qwen4-35b-a3b', name: 'Qwen4-35B-A3B · Balanced', path: 'D:\\DSHQK\\SuiXin\\Mods\\Strata\\models\\qwen4-35b-a3b', installed: true },
    { backend: 'llamacpp', file: 'LFM3-Omni.gguf', name: 'LFM3-Omni-2B-GGUF', installed: true },
  ]
  f.health = {
    ok: true,
    items: [{
      id: 'gpu', state: 'ok',
      gpus: [
        { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, vramGB: 16 },
        { index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 15359, vramGB: 16, ecc: true },
      ],
    }],
  }
  f.backends.deviceInventory = {
    'llamacpp-cuda': { devices: ['CUDA0: NVIDIA Tesla T10 (15359 MiB)'] },
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-open-add-slot').props.onClick(); app.render()
  // Strata 框架下只显示 Strata 模型，不能串显 GGUF；且 option.value 必须是真实路径而非展示名
  const modelSelStrata = byTestId(app, 'dnp-add-model')
  assert.match(text(modelSelStrata), /Qwen4-35B-A3B · Balanced/)
  assert.doesNotMatch(text(modelSelStrata), /LFM3-Omni-2B-GGUF/)
  const strataOpt = app.nodes((n) => n.type === 'option' && n.props && String(n.props.value || '').includes('qwen4-35b-a3b'))[0]
  assert.ok(strataOpt && strataOpt.props.value === 'D:\\DSHQK\\SuiXin\\Mods\\Strata\\models\\qwen4-35b-a3b', 'Strata option.value 应为真实路径')
  // 切换运行框架为 llamacpp-cuda
  byTestId(app, 'dnp-add-backend').props.onChange({ target: { value: 'llamacpp-cuda' } }); app.render()
  const modelSelLlama = byTestId(app, 'dnp-add-model')
  assert.match(text(modelSelLlama), /LFM3-Omni-2B-GGUF/)
  assert.doesNotMatch(text(modelSelLlama), /qwen4-35b-a3b/)
  const devSel = byTestId(app, 'dnp-add-device')
  assert.match(text(devSel), /CPU（-ngl 0）/)
  assert.match(text(devSel), /T10/)
  app.dispose()
})

test('V4 单模型替换：Strata 已有槽位时弹窗显示「替换当前模型」并提交 replace:true', async () => {
  const f = richFixture()
  f.config.backendPref = 'strata-cuda'
  f.config.slots = [
    { id: 'main-strata', backend: 'strata-cuda', model: 'D:\\models\\old-strata', role: 'chat', alias: 'old' },
  ]
  f.models = [
    { backend: 'strata-cuda', id: 'qwen4-35b-a3b', name: 'Qwen4-35B-A3B · Balanced', path: 'D:\\models\\qwen4-35b-a3b', installed: true },
  ]
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-open-add-slot').props.onClick(); app.render()
  const btn = byTestId(app, 'dnp-add-slot-confirm')
  assert.match(text(btn), /替换当前模型/, '单模型框架已有槽位时应提示替换')
  byTestId(app, 'dnp-add-model').props.onChange({ target: { value: 'D:\\models\\qwen4-35b-a3b' } }); app.render()
  byTestId(app, 'dnp-add-slot-confirm').props.onClick(); await flush(6); app.render()
  const addCall = writes(app).find((c) => String(c.url).endsWith('/slot/add'))
  assert.ok(addCall, '应发送 slot/add')
  assert.equal(JSON.parse(addCall.options.body).replace, true, '应携带 replace:true 原地替换')
  app.dispose()
})

test('V4 遮罩铺满全屏 + 完整启动参数（GGUF 常用/高级 + Strata 专属）', async () => {
  const f = richFixture()
  f.config.slots = [
    { id: 'chat', role: 'chat', model: 'D:/models/Qwen3-8B.gguf', backend: 'llamacpp-cuda', alias: 'chat' },
    { id: 'main-strata', role: 'chat', model: 'D:/models/qwen4-35b-a3b', backend: 'strata-cuda', alias: 'qwen4' },
  ]
  f.runtime.slots = [
    { id: 'chat', role: 'chat', model: 'D:/models/Qwen3-8B.gguf', backend: 'llamacpp-cuda', ready: false, running: false },
    { id: 'main-strata', role: 'chat', model: 'D:/models/qwen4-35b-a3b', backend: 'strata-cuda', ready: false, running: false },
  ]
  const app = harness(() => response(f))
  await flush(6); app.render()
  // 1. 遮罩 CSS 豁免版心限制
  const css = app.styles.get('dsh-npu-panel-style')?.textContent || ''
  assert.match(css, /\.nui-page\s*>\s*\.hc-modal-mask[\s\S]*?width:100vw[\s\S]*?max-width:none/)
  // 2. GGUF 模型参数弹窗：常用参数与高级参数
  const chatArgBtn = byTestId(app, 'dnp-slot-chat')
  const openBtn = app.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0]
  openBtn.props.onClick(); app.render()
  assert.ok(chatArgBtn)
  assert.ok(byTestId(app, 'dnp-param-flash-attn'), '缺少 flash-attn')
  assert.ok(byTestId(app, 'dnp-param-cache-type-k'), '缺少 cache-type-k')
  assert.ok(byTestId(app, 'dnp-param-temp'), '缺少 temp')
  byTestId(app, 'dnp-args-tab-raw').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-param-n-cpu-moe'), '缺少高级参数 n-cpu-moe')
  assert.ok(byTestId(app, 'dnp-param-split-mode'), '缺少高级参数 split-mode')
  // 3. Strata 模型参数弹窗：自动切换为 Strata 参数表
  const strataArgBtn = app.nodes((n) => n.type === 'button' && text(n).includes('参数'))[1]
  strataArgBtn.props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-param-thinking'), 'Strata 弹窗应包含 thinking 参数')
  app.dispose()
})

test('V4 自动最优：参数弹窗内联确认启动并支持运行态取消', async () => {
  const f = richFixture()
  const app = harness(() => response(f))
  await flush(6); app.render()
  const openBtn = app.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0]
  openBtn.props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-args-autotune-bar'), '应展示自动最优操作栏')
  byTestId(app, 'dnp-args-autotune-btn').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-args-autotune-confirm'), '点击后应先内联确认')
  byTestId(app, 'dnp-args-autotune-confirm').props.onClick(); await flush(6); app.render()
  const startCall = writes(app).find((c) => String(c.url).endsWith('/slot/auto-tune/start'))
  assert.ok(startCall, '应发送 slot/auto-tune/start')
  assert.equal(JSON.parse(startCall.options.body).id, 'chat')
  app.dispose()

  const running = richFixture()
  running.autoTune = { state: 'running', slotId: 'chat', backend: 'llamacpp-cuda', line: 'testing batch-size 1024...' }
  const app2 = harness(() => response(running))
  await flush(6); app2.render()
  app2.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0].props.onClick(); app2.render()
  assert.match(text(byTestId(app2, 'dnp-args-autotune-bar')), /testing batch-size 1024/)
  byTestId(app2, 'dnp-args-autotune-cancel').props.onClick(); await flush(6); app2.render()
  const cancelCall = writes(app2).find((c) => String(c.url).endsWith('/slot/auto-tune/cancel'))
  assert.ok(cancelCall, '应发送 slot/auto-tune/cancel')
  app2.dispose()
})

test('V4 真实 deviceInventory.inventory 形状 + 模型库加入工作台锁定目标模型', async () => {
  const f = richFixture()
  f.config.preferredGpu = '0,1'
  f.models = [
    { backend: 'llamacpp', file: 'Index-Translate.gguf', name: 'Index-Translate-omni-2B-GGUF', installed: true },
  ]
  f.health = {
    ok: true,
    items: [{
      id: 'gpu', state: 'ok',
      gpus: [
        { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, vramGB: 16 },
        { index: 1, name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 15359, vramGB: 16, ecc: true },
      ],
    }],
  }
  f.backends.hardware = {
    cpu: { logical: 32, physical: 32, model: 'AMD Ryzen 9 9950X3D' },
    gpus: f.health.items[0].gpus,
  }
  f.backends.deviceInventory = {
    inventory: [
      { backend: 'llamacpp-cuda', devices: ['CUDA0: NVIDIA Tesla T10 (15359 MiB)'] },
      { backend: 'llamacpp-vulkan', devices: ['Vulkan0: AMD Radeon RX 9070 XT (16304 MiB)', 'Vulkan1: NVIDIA Tesla T10 (15359 MiB)'] },
    ],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  // 从模型库卡片点「加入工作台」
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  const joinBtn = app.nodes((n) => n.type === 'button' && text(n).includes('加入工作台'))[0]
  assert.ok(joinBtn, '应有加入工作台按钮')
  joinBtn.props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-add-locked-model'), '应显示只读目标模型')
  assert.equal(byTestId(app, 'dnp-add-model'), undefined, '不应再重复弹出选择模型下拉框')
  assert.match(text(byTestId(app, 'dnp-add-device')), /CPU · AMD Ryzen 9 9950X3D（-ngl 0）/, '应显示真实 CPU 型号')
  assert.match(text(byTestId(app, 'dnp-add-device')), /T10.*CUDA0/, '应列出真实显卡名与设备号 CUDA0')
  // 切到 Vulkan 应列出 9070 XT (Vulkan0) 与 T10 (Vulkan1)
  byTestId(app, 'dnp-add-backend').props.onChange({ target: { value: 'llamacpp-vulkan' } }); app.render()
  assert.ok(byTestId(app, 'dnp-add-locked-model'), '切兼容框架不应丢失已选模型')
  assert.match(text(byTestId(app, 'dnp-add-device')), /9070 XT.*Vulkan0/)
  assert.match(text(byTestId(app, 'dnp-add-device')), /T10.*Vulkan1/)
  app.dispose()
})

test('V4 侧边栏模型名映射：映射为官方大小写并用空格分隔', async () => {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const bundle = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = bundle.indexOf('const MODEL_BRAND_EXACT =')
  const end = bundle.indexOf('function currentModelOf(')
  assert.ok(start > 0 && end > start, 'client.js 中应包含 compactModelLabel 实现')
  const compactModelLabel = vm.runInNewContext(bundle.slice(start, end) + '\ncompactModelLabel', {})
  const cases = [
    ['qwen4-35b-a3b · Balanced', 'Qwen4 35B A3B'],
    ['LFM3-Omni-2B-Q4_K_M', 'LFM3 Omni 2B'],
    ['Index-Translate-omni-2B.Q4_K_S.gguf', 'Index Translate Omni 2B'.slice(0, 21) + '…'],
    ['WeMM-Embedding-2B-Q4_K_M', 'WeMM Embedding 2B'],
    ['surya-2', 'Surya 2'],
    ['deepseek-r1-distill-qwen-14b-q4_k_m', 'DeepSeek R1 Distill Q…'],
  ]
  for (const [raw, expected] of cases) {
    assert.equal(compactModelLabel(raw), expected, `期望 "${raw}" 映射为 "${expected}"`)
  }
})

test('V4 设置 → 已移除双引擎协同 UI 入口（统一抽象层下推理框架退化为驱动）', async () => {
  const f = richFixture()
  f.config.advancedHardwareMode = true
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  byTestId(app, 'dnp-settings-pane-devices').props.onClick(); app.render()
  assert.doesNotMatch(text(byTestId(app, 'dnp-advanced-hw-card')), /双引擎协同/, '高级功能文案不应再提及双引擎协同')
  byTestId(app, 'dnp-settings-pane-performance').props.onClick(); app.render()
  assert.equal(byTestId(app, 'dnp-dual-engine-settings'), undefined, '显存与调度页不应再渲染双引擎协同设置区')
  app.dispose()
})

test('V4 内置 ONNX TTS：概览状态卡 + 设置页单/双卡设备配置与提交', async () => {
  const f = richFixture()
  f.config.tts = { enabled: true, provider: 'auto', deviceId: '', model: '', idleSec: 300, sampleRate: 24000, speed: 1 }
  f.tts = {
    enabled: true,
    state: 'needs-runtime',
    provider: 'auto',
    deviceId: '',
    resolvedDevice: { provider: 'dml', deviceId: 0, label: 'GPU0', reason: '双卡自动分流至副卡' },
    models: [{ id: 'CosyVoice2-ONNX', name: 'CosyVoice2 0.5B', backend: 'onnx-tts', cloneSupported: true }],
    activeModel: { id: 'CosyVoice2-ONNX', name: 'CosyVoice2 0.5B', cloneSupported: true },
    modelsDir: 'D:\\Mods\\TTS',
    runtime: { available: false, kind: 'none' },
    running: false,
  }
  f.models = {
    flm: [], gguf: [], strata: [],
    tts: [{ id: 'IndexTTS-2.5-ONNX', name: 'IndexTTS-2.5 ONNX', backend: 'onnx-tts', size: 1024 * 1024 * 100 }],
  }
  f.health = {
    ok: true,
    items: [{
      id: 'gpu', state: 'ok',
      gpus: [
        { index: 0, name: 'GPU Zero', vendor: 'amd', vramMB: 16304 },
        { index: 1, name: 'GPU One', vendor: 'nvidia', vramMB: 16384 },
      ],
    }],
  }
  f.config.preferredGpu = '0,1'
  const app = harness(() => response(f))
  await flush(6); app.render()
  assert.ok(byTestId(app, 'dnp-tts-workbench-card'), '启用 TTS 时概览工作台应以统一模型卡片展示语音模型')
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  assert.match(text(app.tree), /IndexTTS-2\.5 ONNX/, '本地模型库应列出 TTS 模型')
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  byTestId(app, 'dnp-settings-pane-media').props.onClick(); app.render()
  assert.ok(byTestId(app, 'dnp-tts-settings'), '设置页应渲染内置 TTS 配置区')
  assert.equal(byTestId(app, 'dnp-tts-model'), undefined, '设置页不应再放默认语音模型下拉框')
  assert.match(text(byTestId(app, 'dnp-tts-device')), /GPU0/)
  assert.match(text(byTestId(app, 'dnp-tts-device')), /GPU1/)
  byTestId(app, 'dnp-tts-device').props.onChange({ target: { value: '0' } }); app.render()
  byTestId(app, 'dnp-tts-provider').props.onChange({ target: { value: 'dml' } }); app.render()
  const saveBtn = app.nodes((n) => n.type === 'button' && text(n).includes('保存并生效'))[0]
  assert.ok(saveBtn, '修改 TTS 设置后应弹出保存按钮')
  saveBtn.props.onClick(); await flush(6); app.render()
  const cfgCall = app.calls.find((c) => String(c.url).includes('/config') && c.options && c.options.method === 'POST')
  assert.ok(cfgCall, '应提交 POST /config')
  const body = JSON.parse(cfgCall.options.body)
  assert.equal(body.patch.tts.deviceId, '0')
  assert.equal(body.patch.tts.provider, 'dml')
  app.dispose()
})

test('V4 首选主显卡与单卡联动：Vulkan 下提供单卡/双卡/CPU，选单卡后其他位置仅显该单卡与 CPU', async () => {
  const f = richFixture()
  f.config.computeBase = 'vulkan'
  f.config.preferredGpu = '1'
  f.config.tts = { enabled: true, provider: 'auto', deviceId: '1', model: '', idleSec: 300, sampleRate: 24000, speed: 1 }
  f.tts = {
    enabled: true, state: 'ready', provider: 'auto', deviceId: '1',
    resolvedDevice: { provider: 'cuda', deviceId: 1, label: 'GPU1', reason: '手动绑定' },
    models: [], runtime: { available: true, kind: 'venv' }, running: false,
  }
  f.health = {
    ok: true,
    items: [{
      id: 'gpu', state: 'ok',
      gpus: [
        { index: 0, name: 'GPU Zero', vendor: 'amd', vramMB: 16304 },
        { index: 1, name: 'GPU One', vendor: 'nvidia', vramMB: 16384 },
      ],
    }],
  }
  const app = harness(() => response(f))
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick(); app.render()
  byTestId(app, 'dnp-settings-pane-devices').props.onClick(); app.render()
  const prefText = text(byTestId(app, 'dnp-preferred-gpu-select'))
  assert.match(prefText, /GPU0/)
  assert.match(prefText, /GPU1/)
  assert.match(prefText, /双卡/)
  assert.match(prefText, /CPU/)
  byTestId(app, 'dnp-settings-pane-media').props.onClick(); app.render()
  const ttsDevText = text(byTestId(app, 'dnp-tts-device'))
  assert.match(ttsDevText, /GPU1/)
  assert.match(ttsDevText, /CPU/)
  assert.doesNotMatch(ttsDevText, /GPU0/, '单卡模式下 TTS 设备列表不应出现未选中的 GPU0')
  byTestId(app, 'dnp-settings-pane-performance').props.onClick(); app.render()
  const schedDevText = text(byTestId(app, 'dnp-sched-target-gpu'))
  assert.match(schedDevText, /GPU1/)
  assert.doesNotMatch(schedDevText, /GPU0/, '单卡模式下调度基准显卡不应出现未选中的 GPU0')
  app.dispose()
})

test('V4 明日方舟 / PRTS 工业主题：CSS 令牌、切角与警示条纹、编号页签均已合入', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const appCss = readFileSync(new URL('../ui-src/styles/app.css', import.meta.url), 'utf8')
  for (const snippet of ['--hc-hazard:var(--dsw-alias-state-warn-primary)', '.hc-sys-strip', '.hc-tab-num', 'repeating-linear-gradient(-45deg', 'clip-path:polygon(']) {
    assert.ok(appCss.includes(snippet), `app.css 缺少工业主题规则: ${snippet}`)
    assert.ok(src.includes(snippet), `client.js 缺少工业主题规则: ${snippet}`)
  }
  const app = harness(() => response(richFixture()))
  await flush(6); app.render()
  assert.ok(app.nodes((n) => n.props && n.props.className === 'hc-sys-strip').length === 1, '顶部应渲染 PRTS 工业遥测条')
  const tabNums = app.nodes((n) => n.props && String(n.props.className || '').includes('hc-tab-num'))
  assert.equal(tabNums.length, 5, '5 个主导航页签均应带有编号徽标')
  assert.deepEqual(tabNums.map((n) => text(n)), ['01', '02', '03', '04', '05'])
  app.dispose()
})

test('V4 模型搜索魔搭空仓库引导：展示原始权重提示并提供一键搜索 GGUF 量化仓库按钮', async () => {
  const f = richFixture()
  f.config.download = { ...(f.config.download || {}), mirror: 'modelscope' }
  const calls = []
  const app = harness((url, init) => {
    const u = String(url)
    const body = init && init.body ? JSON.parse(init.body) : {}
    if (u.endsWith('/model/search')) {
      calls.push({ route: 'search', body })
      return response({ ok: true, mirror: 'modelscope', items: [{ id: 'Qwen/Qwen3-8B', downloads: 100, likes: 10 }] })
    }
    if (u.endsWith('/model/files')) {
      calls.push({ route: 'files', body })
      return response({
        ok: true,
        repo: body.repo,
        mirror: 'modelscope',
        revision: 'master',
        files: [],
        skippedWeights: { count: 5, formats: ['safetensors'] },
      })
    }
    return response(f)
  })
  await flush(6); app.render()
  byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
  const qInput = app.nodes((n) => n.type === 'input' && n.props && String(n.props.placeholder || '').includes('ModelScope'))[0]
  assert.ok(qInput, '搜索框 placeholder 应反映当前 ModelScope 镜像源')
  qInput.props.onChange({ target: { value: 'Qwen3' } }); app.render()
  const searchBtn = app.nodes((n) => n.type === 'button' && text(n).trim() === '搜索')[0]
  await searchBtn.props.onClick(); await flush(4); app.render()
  assert.equal(calls[0].body.filter, 'all', '前端默认搜索应显式传 filter: all')
  const pickBtn = app.nodes((n) => n.type === 'button' && text(n).includes('选择文件下载'))[0]
  await pickBtn.props.onClick(); await flush(4); app.render()
  assert.equal(calls[1].body.mirror, 'modelscope', '打开仓库文件列表应透传 mirror')
  const rawHint = byTestId(app, 'dnp-hub-raw-weights')
  assert.ok(rawHint, '应渲染纯原始权重提示')
  assert.match(text(rawHint), /safetensors.*5 个文件/)
  const ggufBtn = byTestId(app, 'dnp-hub-search-gguf')
  assert.ok(ggufBtn, '应提供一键搜索同名 GGUF 量化仓库按钮')
  await ggufBtn.props.onClick(); await flush(4); app.render()
  assert.equal(calls[2].route, 'search')
  assert.equal(calls[2].body.filter, 'gguf')
  app.dispose()
})
