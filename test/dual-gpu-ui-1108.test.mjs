/**
 * 1.9.108：设备绑定下拉里的「双卡均衡」。
 *
 * 场景：Vulkan 后端同时枚举到 AMD + NVIDIA 两张卡时，除了二选一还要能两张一起用
 * （llama.cpp Vulkan 多设备 + 默认 --split-mode layer 按显存比例切层）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, fixture, response, byTestId, flush, writes } from './client-harness.mjs'

const TWO_GPUS = {
  inventory: [
    {
      backend: 'llamacpp-vulkan',
      error: '',
      missing: [],
      devices: [
        'Vulkan0 AMD Radeon RX 9070 XT (16304 MiB, 15419 MiB free)',
        'Vulkan1 NVIDIA Tesla T10 (15360 MiB, 15000 MiB free)',
      ],
    },
    { backend: 'llamacpp-cuda', error: '', missing: [], devices: ['CUDA0 NVIDIA Tesla T10 (15360 MiB, 15000 MiB free)'] },
  ],
}

function withInventory(inventory) {
  const f = fixture()
  f.backends = { ...f.backends, deviceInventory: inventory }
  return f
}

function switchTab(app, id) { byTestId(app, 'dnp-tab-' + id).props.onClick(); app.render() }
function options(app, id) {
  const sel = byTestId(app, 'dnp-device-select-' + id)
  assert.ok(sel, '缺少设备下拉：' + id)
  return (sel.children || []).filter((o) => o && o.props && o.props.value !== undefined).map((o) => o)
}

test('1.9.108：枚举到两张卡时，下拉里多出「双卡均衡」选项', async () => {
  const app = await boot(() => response(withInventory(TWO_GPUS)))
  switchTab(app, 'settings')
  const opts = options(app, 'llamacpp-vulkan')
  const labels = opts.map((o) => String(o.props.children || ''))
  assert.ok(labels.some((l) => l.includes('双卡均衡')), '应有双卡均衡选项：' + labels.join(' / '))
  const all = opts.find((o) => String(o.props.value || '').includes(','))
  assert.ok(all, '双卡选项的 value 应是逗号列表')
  assert.equal(all.props.value, 'Vulkan0,Vulkan1')
  app.dispose()
})

test('1.9.108：只有一张卡时不会出现双卡选项（不制造不存在的选项）', async () => {
  const one = { inventory: [{ backend: 'llamacpp-vulkan', error: '', missing: [], devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB, 15419 MiB free)'] }] }
  const app = await boot(() => response(withInventory(one)))
  switchTab(app, 'settings')
  const labels = options(app, 'llamacpp-vulkan').map((o) => String(o.props.children || ''))
  assert.equal(labels.some((l) => l.includes('双卡均衡')), false, '单卡时不该出现：' + labels.join(' / '))
  app.dispose()
})

test('1.9.108：选中双卡均衡并保存，配置里落成逗号列表', async () => {
  const app = await boot(() => response(withInventory(TWO_GPUS)))
  switchTab(app, 'settings')
  const sel = byTestId(app, 'dnp-device-select-llamacpp-vulkan')
  sel.props.onChange({ target: { value: 'Vulkan0,Vulkan1' } })
  app.render()
  byTestId(app, 'dnp-settings-save').props.onClick()
  await flush()
  const call = writes(app).find((c) => /\/config$/.test(String(c.url)))
  assert.ok(call, '应发出保存请求')
  const body = JSON.parse(call.options.body)
  assert.equal(body.patch.deviceBinding['llamacpp-vulkan'], 'Vulkan0,Vulkan1', JSON.stringify(body.patch.deviceBinding))
  app.dispose()
})
