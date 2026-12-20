/**
 * 1.8.0 多显卡面板行为测试（真实 client.js + vm 渲染工装）。
 *
 * 覆盖用户截图里的问题：两台/多张显卡（AMD Radeon RX 9070 XT + NVIDIA Tesla T4）被拼成
 * 「AMD ... / NVIDIA ...」一行、只有一个「可用」标记。1.8.0 之后应改为：
 *   - 每张卡一行（厂商 / 显存 / 驱动），并标出它在各 llama.cpp 后端下的设备号；
 *   - 混合厂商给「一次只用一张、不能切分」的显式提示；
 *   - 设置页按后端指定用哪张卡（写 deviceBinding），启动后显示实际落卡。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  fixture, response, flush, harness, text, byTestId, writes,
} from './client-harness.mjs'

function withGpus(over = {}) {
  const f = fixture()
  const gpus = [
    { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', driver: '32.0.32015.7029', vramMB: 16384, virtual: false, devices: [{ backend: 'llamacpp-vulkan', id: 'Vulkan0', ordinal: 0, matched: true }] },
    { index: 1, name: 'NVIDIA Tesla T4', vendor: 'nvidia', driver: '31.0.15.3699', vramMB: 15360, virtual: false, devices: [{ backend: 'llamacpp-cuda', id: 'CUDA0', ordinal: 0, matched: true }, { backend: 'llamacpp-vulkan', id: 'Vulkan1', ordinal: 1, matched: true }] },
    { index: 2, name: 'MuMu Virtual Display Adapter', vendor: '', driver: '', vramMB: 0, virtual: true, devices: [] },
  ]
  f.health.items.unshift({
    id: 'gpu', label: 'GPU', state: 'ok',
    detail: 'AMD Radeon RX 9070 XT（Vulkan0） · NVIDIA Tesla T4（CUDA0 / Vulkan1）；跨厂商：一次推理只用其中一张卡',
    gpus,
    backends: [
      { backend: 'llamacpp-vulkan', label: 'llama.cpp · Vulkan', devices: [{ id: 'Vulkan0', ordinal: 0, name: 'AMD Radeon RX 9070 XT', gpuIndex: 0, matched: true }, { id: 'Vulkan1', ordinal: 1, name: 'NVIDIA Tesla T4', gpuIndex: 1, matched: true }], error: '' },
      { backend: 'llamacpp-rocm', label: 'llama.cpp · ROCm', devices: [], error: '' },
      { backend: 'llamacpp-cuda', label: 'llama.cpp · CUDA', devices: [{ id: 'CUDA0', ordinal: 0, name: 'NVIDIA Tesla T4', gpuIndex: 1, matched: true }], error: '' },
    ],
    multiVendor: true,
    vendors: ['amd', 'nvidia'],
    deviceWarnings: ['检测到 AMD 与 NVIDIA 两种显卡：一次推理只会占用其中一张卡，跨厂商不能切分同一模型'],
  })
  f.backends = {
    ...f.backends,
    deviceInventory: {
      at: 1, cached: false,
      inventory: [
        { backend: 'llamacpp-vulkan', label: 'llama.cpp · Vulkan', exe: 'vulkan\\llama-server.exe', devices: ['Vulkan0 AMD Radeon RX 9070 XT', 'Vulkan1 NVIDIA Tesla T4'], error: '' },
        { backend: 'llamacpp-rocm', label: 'llama.cpp · ROCm', exe: '', devices: [], error: '该后端运行时未安装' },
        { backend: 'llamacpp-cuda', label: 'llama.cpp · CUDA', exe: 'cuda\\llama-server.exe', devices: ['CUDA0 NVIDIA Tesla T4'], error: '' },
      ],
    },
  }
  f.config.deviceBinding = { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': 'CUDA0' }
  f.runtime.slots = [{
    id: 'main', backend: 'llamacpp-cuda', model: 'Qwen2.5-1.5B.gguf', ready: true, running: true, port: 52640,
    device: { backend: 'llamacpp-cuda', deviceId: 'CUDA0', deviceName: 'NVIDIA Tesla T4', onGpu: true, offloaded: 33, total: 33, evidence: [] },
  }]
  return { ...f, ...over }
}

async function boot(f) {
  const app = harness(() => response(f))
  await flush()
  app.render()
  return app
}

test('多显卡分卡展示：不再拼成一行，每张卡一行并标出后端设备号', async () => {
  const app = await boot(withGpus())
  const row0 = byTestId(app, 'dnp-gpu-0')
  const row1 = byTestId(app, 'dnp-gpu-1')
  assert.ok(row0, '缺少第一张卡的独立行')
  assert.ok(row1, '缺少第二张卡的独立行')
  assert.match(text(row0), /AMD Radeon RX 9070 XT/)
  assert.match(text(row0), /Vulkan0/)
  assert.match(text(row0), /Vulkan/)           // 后端中文标签
  assert.match(text(row0), /16 GB/)            // 显存（注册表 INT64，不再被 uint32 截断）
  assert.match(text(row1), /NVIDIA Tesla T4/)
  assert.match(text(row1), /CUDA0/)
  // 概览只给「2 张」，不再把名字拼成一行
  assert.match(text(byTestId(app, 'dnp-engines-card')), /2 张/)
  app.dispose()
})

test('混合厂商显式提示：一次只用一张卡、不能切分同一模型', async () => {
  const app = await boot(withGpus())
  const note = byTestId(app, 'dnp-gpu-multivendor')
  assert.ok(note, '缺少多厂商提示')
  assert.match(text(note), /CUDA 只认 NVIDIA/)
  assert.match(text(note), /一次推理只会占用其中一张卡/)
  assert.match(text(note), /不能把同一个模型切开/)
  app.dispose()
})

test('虚拟显示适配器单独折叠，不混进真实显卡计数', async () => {
  const app = await boot(withGpus())
  const virtual = byTestId(app, 'dnp-gpu-virtual')
  assert.ok(virtual, '虚拟适配器应折叠显示')
  assert.match(text(virtual), /MuMu/)
  assert.equal(byTestId(app, 'dnp-gpu-2'), undefined, '虚拟卡不应出现在真实卡行里')
  app.dispose()
})

test('运行中槽位显示实际落卡（CUDA0）', async () => {
  const app = await boot(withGpus())
  const tag = byTestId(app, 'dnp-slot-device-main')
  assert.ok(tag, '缺少实际落卡标记')
  assert.match(text(tag), /实际 CUDA0/)
  app.dispose()
})

test('实际跑在 CPU 上时落卡标记变告警（onGpu=false）', async () => {
  const f = withGpus()
  f.runtime.slots[0].device = { backend: 'llamacpp-cuda', deviceId: '', deviceName: '', onGpu: false, offloaded: 0, total: 33, evidence: [] }
  const app = await boot(f)
  const tag = byTestId(app, 'dnp-slot-device-main')
  assert.match(text(tag), /CPU/)
  assert.match(String(tag.props.className), /warn/, 'CPU 回落必须是告警色，不能和正常落卡一个样式')
  app.dispose()
})

test('设置页：按后端列出设备并回显绑定，未安装的后端禁用', async () => {
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const card = byTestId(app, 'dnp-settings-device')
  assert.ok(card, '缺少 GPU 设备绑定卡片')

  const vulkan = byTestId(app, 'dnp-device-select-llamacpp-vulkan')
  const rocm = byTestId(app, 'dnp-device-select-llamacpp-rocm')
  const cuda = byTestId(app, 'dnp-device-select-llamacpp-cuda')
  assert.ok(vulkan && rocm && cuda, '三个后端都要有选择器')
  assert.equal(vulkan.props.value, '', '空 = 自动')
  assert.equal(cuda.props.value, 'CUDA0', '应回显已保存的绑定')
  assert.equal(rocm.props.disabled, true, '未安装/无设备的后端应禁用')
  assert.match(text(byTestId(app, 'dnp-device-row-llamacpp-rocm')), /未安装/)
  // 选项里能看到具体设备名
  const options = app.nodes((n) => n.type === 'option' && n.props && n.props.value === 'Vulkan1')
  assert.ok(options.length >= 1, '缺少 Vulkan1 选项')
  app.dispose()
})

test('改绑定后保存：POST config 带 deviceBinding 补丁', async () => {
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const vulkan = byTestId(app, 'dnp-device-select-llamacpp-vulkan')
  vulkan.props.onChange({ target: { value: 'Vulkan1' } })
  app.render()
  // 找到该卡片里的「保存设置」
  const save = app.nodes((n) => n.type === 'button' && text(n).trim() === '保存设置').pop()
  assert.ok(save, '缺少保存按钮')
  save.props.onClick()
  await flush()
  const post = writes(app).find((c) => /\/config$/.test(c.url))
  assert.ok(post, '缺少 POST config')
  const body = JSON.parse(post.options.body)
  assert.deepEqual(body.patch.deviceBinding, { 'llamacpp-vulkan': 'Vulkan1', 'llamacpp-rocm': '', 'llamacpp-cuda': 'CUDA0', strata: '' })
  app.dispose()
})

test('设置页：未安装的后端给出「安装最新版」入口，并说明哪张卡需要它', async () => {
  // 用户实际问的：已装 Vulkan，但绑定里没有 Tesla T4。
  // T4 属于 NVIDIA，只有对应厂商的后端能报出它；本 fixture 里 ROCm（认 AMD 卡）未安装。
  // 没装时下拉框空着很正常，但必须告诉用户「装哪个后端才能选到哪张卡」。
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()

  const row = text(byTestId(app, 'dnp-device-row-llamacpp-rocm'))
  assert.match(row, /未安装/, '未安装状态要保留')
  assert.match(row, /AMD Radeon RX 9070 XT/, '要指名哪张卡需要这个后端')

  const install = byTestId(app, 'dnp-device-install-llamacpp-rocm')
  assert.ok(install, '未安装的后端应给出一键安装入口')
  install.props.onClick()
  await flush()
  const posted = writes(app).filter((w) => /\/runtime\/download$/.test(w.url))
  assert.equal(posted.length, 1)
  const sent = typeof posted[0].options.body === 'string' ? JSON.parse(posted[0].options.body) : posted[0].options.body
  assert.equal(sent.id, 'llamacpp-rocm', '装的是这个后端的官方最新版')
  app.dispose()
})

/* ===== 1.9.2：下拉选项文案精简 + 宽度统一 + 缺卡说明 ===== */

test('下拉选项只显示卡名（厂商+型号+容量），不带设备号前缀', async () => {
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const opts = app.nodes((n) => n.type === 'option' && n.props && /^Vulkan\d$/.test(String(n.props.value || '')))
  assert.ok(opts.length >= 1, '应有 Vulkan 设备选项')
  for (const o of opts) {
    const label = text(o)
    // 这一行标题已经写着「GGUF · Vulkan 用哪张卡」，选项里再缀 Vulkan0 是废话
    assert.doesNotMatch(label, /^Vulkan\d/, '选项文案不该以设备号开头：' + label)
    assert.doesNotMatch(label, /MiB|free/i, '选项不该带冗长显存明细：' + label)
  }
  // 设备号必须仍在 value 里（绑定靠它生效）
  assert.ok(app.nodes((n) => n.type === 'option' && n.props && n.props.value === 'Vulkan1').length >= 1,
    '设备号必须保留在 option value 中用于绑定')
  app.dispose()
})

test('下拉框容器带定宽类，四行宽度一致（宽度不一致的回归）', async () => {
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const wraps = app.nodes((n) => n.props && typeof n.props.className === 'string' &&
    n.props.className.includes('nui-select-wrap') && n.props.className.includes('dnp-device-select-wrap'))
  // 1.9.79：strata 也加进了绑定行（它用 --gpu 物理序号），所以是四行
  assert.equal(wraps.length, 4, '四个框架行都要用定宽容器，否则框宽随选项文字变化')
  app.dispose()
})

test('后端装了但没枚举到某张卡时，优先显示后端给出的具体原因与修法', async () => {
  const f = withGpus()
  // 模拟实测场景：Vulkan 只报 AMD，Tesla 那块在 Vulkan 下系统层不存在（TCC 模式）
  f.backends.deviceInventory.inventory = f.backends.deviceInventory.inventory.map((e) => (
    e.backend === 'llamacpp-vulkan'
      ? {
        ...e,
        devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'],
        missing: [{
          name: 'NVIDIA Tesla T4',
          vendor: 'nvidia',
          driverModel: 'TCC',
          reason: '这张卡当前处于 TCC 模式（Tesla 计算卡默认如此），TCC 下不出现在显示适配器栈里，所以 Vulkan 枚举不到它；走 CUDA 不受影响。这不是插件漏列。',
        }],
      }
      : e
  ))
  const app = await boot(f)
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const note = byTestId(app, 'dnp-device-missing-llamacpp-vulkan')
  assert.ok(note, '缺少缺卡说明')
  const line = text(note)
  assert.match(line, /TCC/, '要点明 TCC 是原因')
  assert.match(line, /CUDA 不受影响/, '要说明 CUDA 还能用')
  assert.match(line, /不是插件漏列/, '要明确不是插件的问题')
  app.dispose()
})

test('缺卡提示没有 reason 时，退回通用说明（不渲染空文案）', async () => {
  const f = withGpus()
  f.backends.deviceInventory.inventory = f.backends.deviceInventory.inventory.map((e) => (
    e.backend === 'llamacpp-vulkan'
      ? { ...e, devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], missing: [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia' }] }
      : e
  ))
  const app = await boot(f)
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const line = text(byTestId(app, 'dnp-device-missing-llamacpp-vulkan'))
  assert.match(line, /Tesla T4/, '要点名是哪张卡')
  assert.match(line, /不是插件漏列/)
  app.dispose()
})

/* ===== 1.9.4：显存容量归一（ECC 开着的 Tesla 不得显示 15G）===== */

test('GPU 行显示归一后的标称容量：Tesla T10 开 ECC 报 15359 MiB → 「显存 16 GB」', async () => {
  const f = withGpus()
  const item = f.health.items.find((x) => x && x.id === 'gpu')
  const nv = item.gpus.find((g) => g && g.vendor === 'nvidia')
  // 模拟后端归一后的字段（ECC 吃掉 1/16）
  nv.vramMB = 15359
  nv.vramGB = 16
  const app = await boot(f)
  const line = text(byTestId(app, 'dnp-gpu-' + nv.index))
  assert.match(line, /显存 16 GB/, '应显示 16 GB')
  assert.doesNotMatch(line, /15\s*G/, '绝不该出现 15G（没有这种规格的卡）')
  app.dispose()
})

test('GPU 行即便后端没给 vramGB，也只有 vramMB 时同样归一到 16 GB', async () => {
  const f = withGpus()
  const item = f.health.items.find((x) => x && x.id === 'gpu')
  const nv = item.gpus.find((g) => g && g.vendor === 'nvidia')
  delete nv.vramGB           // 模拟旧缓存/旧后端只有 vramMB
  nv.vramMB = 15359
  const app = await boot(f)
  const line = text(byTestId(app, 'dnp-gpu-' + nv.index))
  assert.match(line, /显存 16 GB/)
  assert.doesNotMatch(line, /15\s*G/)
  app.dispose()
})

/* ===== 1.9.9：用户截图反馈的三个小问题 ===== */

test('问题2：有设备号的卡只显示设备号，不再铺长解释（Tesla 与 9070XT 一致）', async () => {
  const app = await boot(withGpus())
  const body = text(byTestId(app, 'dnp-gpu-1'))
  assert.match(body, /设备号：CUDA0/, 'Tesla 要显示自己的设备号')
  assert.doesNotMatch(body, /当前已装后端没有把这张卡报成设备/, '有设备号就不该再说没被报成设备')
  assert.doesNotMatch(body, /已识别的设备是/, '不该列举别的设备的冗长解释')
  // 两张卡结构一致（都以「设备号：」开头）
  assert.match(text(byTestId(app, 'dnp-gpu-0')), /设备号：Vulkan0/, '9070XT 仍显示设备号')
  app.dispose()
})

test('问题3：无 NPU 时「引擎与硬件」也不显示 AMD 混合（与推理模式一致）', async () => {
  const f = withGpus()
  // 明确告诉客户端：本机没有 NPU
  f.backends = {
    ...f.backends,
    hardware: { known: true, available: true, npus: [], gpus: [{ index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }] },
  }
  const app = await boot(f)
  const body = text(byTestId(app, 'dnp-engines-card'))
  assert.doesNotMatch(body, /AMD 混合/, '无 NPU 时引擎卡里不该再出现 AMD 混合')
  assert.doesNotMatch(body, /ONNX Runtime GenAI/, 'OGA 相关的行整行隐藏')
  assert.match(body, /无 NPU/, 'NPU 行保留并标「无 NPU」')
  app.dispose()
})

test('问题3：有 NPU 时 AMD 混合回来（不能被误藏）', async () => {
  const f = withGpus()
  f.backends = {
    ...f.backends,
    hardware: { known: true, available: true, npus: [{ name: 'NPU Compute Accelerator Device', vendor: 'amd' }], gpus: [] },
  }
  const app = await boot(f)
  assert.match(text(byTestId(app, 'dnp-engines-card')), /AMD 混合/, '有 NPU 时必须显示 AMD 混合')
  app.dispose()
})

test('1.9.79 Strata 绑定选项名与其它行统一（带显存，用户要求「把名字统一」）', async () => {
  const app = await boot(withGpus())
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  const sel = byTestId(app, 'dnp-device-select-strata')
  assert.ok(sel, '设置页应有 strata 绑定下拉')
  // 上面三行显示成「AMD Radeon RX 9070 XT 16G」；strata 选项不能只有卡名
  const opts = app.nodes((n) => n.type === 'option')
  const hit = opts.find((n) => /AMD Radeon RX 9070 XT 16G/.test(text(n)))
  assert.ok(hit, 'strata 选项应带显存：' + opts.map((n) => text(n)).join(' | '))
  app.dispose()
})

/* ===== 1.9.80：用户截图（AMD RX 9070 XT + Tesla T10）里的两条 =====
 *   1.「9070 哪来的 ECC」——AMD 卡被贴上了 Tesla 的 ECC OFF；
 *   2.「名称不统一」——同一张卡在同一张卡片里有「AMD RX 9070 XT」/
 *      「AMD Radeon RX 9070 XT」/「Tesla T10」/「NVIDIA Tesla T10」四种写法。
 */

/** 真实机型：AMD Radeon RX 9070 XT（无 ECC）+ NVIDIA Tesla T10（支持 ECC，当前关闭）。 */
function realMachine() {
  const f = withGpus()
  const item = f.health.items.find((x) => x && x.id === 'gpu')
  item.gpus = [
    {
      index: 0, name: 'AMD Radeon RX 9070 XT', displayName: 'AMD Radeon RX 9070 XT',
      vendor: 'amd', driver: '32.0.32015.7029', vramMB: 16304, vramGB: 16, virtual: false,
      eccSupported: null, eccEnabled: null, eccPending: null,
      devices: [{ backend: 'llamacpp-vulkan', id: 'Vulkan0', ordinal: 0, matched: true }, { backend: 'llamacpp-rocm', id: 'ROCm0', ordinal: 0, matched: true }],
    },
    {
      index: 1, name: 'NVIDIA Tesla T4', displayName: 'Tesla T10',
      vendor: 'nvidia', driver: '32.0.16.1692', vramMB: 15360, vramGB: 16, virtual: false,
      eccSupported: true, eccEnabled: false, eccPending: false,
      devices: [{ backend: 'llamacpp-cuda', id: 'CUDA0', ordinal: 0, matched: true }],
    },
  ]
  // 后端按 --list-devices 的原样上报（名字里没有 ECC，容量是观测值 16304 MiB）
  f.backends = {
    ...f.backends,
    deviceInventory: {
      at: 1, cached: false,
      inventory: [
        { backend: 'llamacpp-vulkan', label: 'llama.cpp · Vulkan', exe: 'vulkan/llama-server.exe', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB, 15419 MiB free)'], error: '', missing: [] },
        { backend: 'llamacpp-rocm', label: 'llama.cpp · ROCm 10.0', exe: 'rocm/llama-server.exe', devices: ['ROCm0 AMD Radeon RX 9070 XT (16304 MiB, 16152 MiB free)'], error: '', missing: [] },
        { backend: 'llamacpp-cuda', label: 'llama.cpp · CUDA 12.4', exe: 'cuda/llama-server.exe', devices: ['CUDA0 Tesla T10 (16210 MiB, 16069 MiB free)'], error: '', missing: [] },
      ],
    },
  }
  f.config.deviceBinding = { 'llamacpp-vulkan': 'Vulkan0', 'llamacpp-rocm': 'ROCm0', 'llamacpp-cuda': 'CUDA0', strata: '' }
  return f
}

async function settingsOf(f) {
  const app = await boot(f)
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  return app
}

const optionLabels = (app) => app.nodes((n) => n.type === 'option').map((n) => text(n).trim())

test('1.9.80：AMD 卡不带 ECC —— 唯一一张 ECC 卡的 ON/OFF 不许跨厂商贴过去', async () => {
  const app = await settingsOf(realMachine())
  const labels = optionLabels(app)
  const amd = labels.filter((l) => /9070/.test(l))
  assert.ok(amd.length >= 2, '应有 Vulkan / ROCm 两个 AMD 选项：' + labels.join(' | '))
  for (const l of amd) assert.doesNotMatch(l, /ECC/, '9070 没有 ECC 概念，不该出现 ECC 标记：' + l)
  // Tesla 仍然要显示 ECC OFF（这是它少 1G 显存的原因，不能一起删掉）
  assert.ok(labels.includes('NVIDIA Tesla T10 16G · ECC OFF'), 'Tesla 的 ECC OFF 要保留：' + labels.join(' | '))
  app.dispose()
})

test('1.9.80：同一张卡在四行里只有一个名字（Radeon 不丢、NVIDIA 前缀不缺）', async () => {
  const app = await settingsOf(realMachine())
  const labels = optionLabels(app)
  assert.ok(labels.includes('AMD Radeon RX 9070 XT 16G'), 'Vulkan/ROCm 选项：' + labels.join(' | '))
  assert.ok(labels.includes('NVIDIA Tesla T10 16G · ECC OFF'), 'CUDA 选项：' + labels.join(' | '))
  // 同一张卡不能再出现「少了 Radeon」的缩写写法
  assert.equal(labels.filter((l) => /^AMD RX /.test(l)).length, 0, '不该再有 AMD RX ... 的缩写：' + labels.join(' | '))
  // 行描述（下拉左边那句）与选项用同一个名字
  const row = text(byTestId(app, 'dnp-device-row-llamacpp-vulkan'))
  assert.match(row, /AMD Radeon RX 9070 XT 16G/)
  app.dispose()
})

test('1.9.80：下拉文案里不出现物理卡序号（用户：「怎么还保留 0 和 1」）', async () => {
  const app = await settingsOf(realMachine())
  const labels = optionLabels(app)
  for (const l of labels) assert.doesNotMatch(l, /^\d+\s/, '选项不该以序号开头：' + l)
  const strataOptions = app.nodes((n) => n.type === 'option' && ['0', '1'].includes(String(n.props && n.props.value)))
  assert.equal(strataOptions.length, 2, 'strata 两个选项都还在')
  const texts = strataOptions.map((n) => text(n).trim()).sort()
  assert.deepEqual(texts, ['AMD Radeon RX 9070 XT 16G', 'NVIDIA Tesla T10 16G · ECC OFF'], '文案与其它行完全一致：' + texts.join(' | '))
  // 序号仍在 value 里（绑定要用），只是不进显示文案
  assert.deepEqual(strataOptions.map((n) => String(n.props.value)).sort(), ['0', '1'])
  app.dispose()
})

test('1.9.80：只有同名同容量的卡才缀「（卡 N）」，否则两个选项没法区分', async () => {
  const f = realMachine()
  const item = f.health.items.find((x) => x && x.id === 'gpu')
  // 双 4090：名字、容量、ECC 全一样，只能靠卡号区分
  const twin = (index) => ({
    index, name: 'NVIDIA GeForce RTX 4090', displayName: 'NVIDIA GeForce RTX 4090',
    vendor: 'nvidia', driver: '32.0.16.1692', vramMB: 24564, vramGB: 24, virtual: false,
    eccSupported: null, eccEnabled: null, eccPending: null,
    devices: [{ backend: 'llamacpp-cuda', id: 'CUDA' + index, ordinal: index, matched: true }],
  })
  item.gpus = [twin(0), twin(1)]
  const app = await settingsOf(f)
  const opts = app.nodes((n) => n.type === 'option' && ['0', '1'].includes(String(n.props && n.props.value)))
  assert.deepEqual(opts.map((n) => text(n).trim()).sort(), [
    'NVIDIA GeForce RTX 4090 24G（卡 0）',
    'NVIDIA GeForce RTX 4090 24G（卡 1）',
  ])
  app.dispose()
})
test('1.9.80：Strata 绑定写物理卡序号（不是整串选项文案），保存后能落到配置里', async () => {
  const app = await settingsOf(realMachine())
  const sel = byTestId(app, 'dnp-device-select-strata')
  assert.ok(sel, '设置页应有 strata 绑定下拉')
  assert.equal(sel.props.disabled, false, 'strata 有卡可选，下拉不该禁用')
  // 选项的 value 必须是序号：文案里带显存/ECC，拿它当值会在 ECC 状态变化后失配
  for (const v of ['0', '1']) assert.ok(app.nodes((n) => n.type === 'option' && n.props && n.props.value === v).length >= 1, '缺少 value=' + v + ' 的选项')
  sel.props.onChange({ target: { value: '1' } })
  app.render()
  const save = app.nodes((n) => n.type === 'button' && text(n).trim() === '保存设置').pop()
  save.props.onClick()
  await flush()
  const post = writes(app).find((c) => /\/config$/.test(c.url))
  assert.ok(post, '缺少 POST config')
  const body = JSON.parse(post.options.body)
  assert.equal(body.patch.deviceBinding.strata, '1', '绑定的值应是物理卡序号')
  app.dispose()
})
