/**
 * 逐后端设备清单（BackendService.deviceInventory）回归。
 *
 * 面板要支持多显卡（例如 AMD Radeon RX 9070 XT + NVIDIA Tesla T4）：只有知道
 * 「每个已安装的 llama.cpp 后端分别能看到哪些 GPU 设备」，才能展示
 * 「哪张卡在哪个后端下可用」并让用户指定用哪张卡。
 *
 * 本文件全部用注入的 fake probe / installed，绝不 spawn 真进程、不联网、不装运行时
 * （本会话沙箱里裸 spawn 会 EPERM，这也是测试要走注入的原因）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'
import { pickBackend } from '../lib/select.mjs'

/** 固定顺序：vulkan → rocm → cuda */
const IDS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']

const EXE = {
  'llamacpp-vulkan': 'D:/fake/llamacpp-vulkan/llama-server.exe',
  'llamacpp-rocm': 'D:/fake/llamacpp-rocm/llama-server.exe',
  'llamacpp-cuda': 'D:/fake/llamacpp-cuda/llama-server.exe',
}

/** 一份混合设备的 `--list-devices` 输出（未过滤，含 CPU / RPC 干扰项） */
const RAW_DEVICES = [
  'Vulkan0 AMD Radeon RX 9070 XT (16368 MiB)',
  'Vulkan1 NVIDIA Tesla T4 (15360 MiB)',
  'HIP0 AMD Radeon RX 9070 XT (16368 MiB)',
  'ROCm1 AMD Radeon 8060S (512 MiB)',
  'CUDA0 NVIDIA Tesla T4 (15360 MiB)',
  'CPU0 AMD Ryzen 9 (32 threads)',
  'RPC0 远端设备',
]

const EXPECTED = {
  'llamacpp-vulkan': ['Vulkan0 AMD Radeon RX 9070 XT (16368 MiB)', 'Vulkan1 NVIDIA Tesla T4 (15360 MiB)'],
  'llamacpp-rocm': ['HIP0 AMD Radeon RX 9070 XT (16368 MiB)', 'ROCm1 AMD Radeon 8060S (512 MiB)'],
  'llamacpp-cuda': ['CUDA0 NVIDIA Tesla T4 (15360 MiB)'],
}

const HW = {
  gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 9070 XT' }, { vendor: 'nvidia', name: 'NVIDIA Tesla T4' }],
  npus: [],
  available: true,
}

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-device-inventory-'))
  // 只删自己造的临时目录（不碰任何真实数据目录）
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

/** 组装注入项；calls 记录每次 probe 的 (exe, opts) */
function injection(overrides = {}) {
  const calls = []
  const inject = {
    detectHardware: async () => HW,
    installed: (_root, id) => EXE[id] || null,
    isFile: () => true,
    install: async () => assert.fail('设备清单探测不允许安装运行时'),
    probeDevices: async (exe, opts) => {
      calls.push({ exe, opts })
      return { ok: true, devices: RAW_DEVICES.slice() }
    },
    ...overrides,
  }
  return { inject, calls }
}

const byBackend = (out) => Object.fromEntries(out.inventory.map((entry) => [entry.backend, entry]))
const deviceCacheFile = (root) => path.join(root, '.cache', 'devices.json')

test('三个后端都装了：每个 exe 各 probe 一次，devices 按各自前缀过滤', async (t) => {
  const { inject, calls } = injection()
  const svc = new BackendService({ root: temp(t), inject })
  const out = await svc.deviceInventory()

  assert.equal(out.cached, false)
  assert.equal(typeof out.at, 'number')
  assert.ok(out.at > 0)
  assert.deepEqual(out.inventory.map((entry) => entry.backend), IDS, '固定 vulkan → rocm → cuda')
  for (const entry of out.inventory) {
    // 面板直接消费这些字段名，形状不能变
    // 1.9.2 起多一个 missing（该后端装了、但没枚举到的物理卡，探测设备时还不知道物理卡，故为空数组）
    assert.deepEqual(Object.keys(entry), ['backend', 'label', 'exe', 'devices', 'error', 'missing'])
    assert.deepEqual(entry.missing, [], '单后端探测阶段不与物理卡比对，missing 恒为空')
    assert.equal(entry.exe, EXE[entry.backend])
    assert.equal(entry.error, '')
    assert.deepEqual(entry.devices, EXPECTED[entry.backend], `${entry.backend} 只保留自己的设备前缀`)
  }
  assert.equal(out.inventory[0].label, 'llama.cpp · Vulkan')
  assert.match(out.inventory[1].label, /ROCm/)
  assert.match(out.inventory[2].label, /CUDA/)

  assert.equal(calls.length, 3, '每个已安装后端各调用一次 probe')
  assert.deepEqual(calls.map((call) => call.exe), IDS.map((id) => EXE[id]))
  assert.ok(calls.every((call) => call.opts && call.opts.timeoutMs === 20000), 'probe 必须带 20s 超时')

  // 同一份原始设备串，pickBackend 的过滤结果必须与这里逐后端一致（防两份 DEVICE_PATTERNS 漂移）
  for (const id of IDS) {
    const picked = await pickBackend([{ id, label: id, reason: '测试候选' }], {
      root: 'D:/fake/runtimes',
      installed: () => EXE[id],
      install: async () => assert.fail('不应安装'),
      probe: async () => ({ ok: true, devices: RAW_DEVICES.slice() }),
    })
    assert.equal(picked.chosen.id, id)
    assert.deepEqual(picked.devices, EXPECTED[id], `${id} 与 pickBackend 过滤结果不一致`)
  }
})

test('未安装的后端：不 spawn、不报错，error 说明未安装', async (t) => {
  const { inject, calls } = injection({
    installed: (_root, id) => (id === 'llamacpp-vulkan' ? EXE[id] : null),
  })
  const out = await new BackendService({ root: temp(t), inject }).deviceInventory()
  const by = byBackend(out)

  assert.equal(calls.length, 1, '未安装的后端不得探测')
  assert.equal(calls[0].exe, EXE['llamacpp-vulkan'])
  for (const id of ['llamacpp-rocm', 'llamacpp-cuda']) {
    assert.equal(by[id].exe, '')
    assert.deepEqual(by[id].devices, [])
    assert.match(by[id].error, /未安装/)
  }
  assert.equal(by['llamacpp-vulkan'].error, '')
  assert.deepEqual(by['llamacpp-vulkan'].devices, EXPECTED['llamacpp-vulkan'])
})

test('内存缓存：第二次 cached:true 且不再 probe；force:true 强制重探', async (t) => {
  const { inject, calls } = injection()
  const svc = new BackendService({ root: temp(t), inject })

  const first = await svc.deviceInventory()
  assert.equal(calls.length, 3)
  const second = await svc.deviceInventory()
  assert.equal(second.cached, true)
  assert.equal(second.at, first.at)
  assert.deepEqual(second.inventory, first.inventory)
  assert.equal(calls.length, 3, '内存命中不得再 spawn')

  const forced = await svc.deviceInventory({ force: true })
  assert.equal(forced.cached, false)
  assert.equal(calls.length, 6, 'force 必须每个后端重探一次')
  assert.equal(forced.inventory.length, 3)
  assert.ok(forced.at >= first.at)
})

test('落盘缓存：新实例（模拟 DSH 重启）未过期直接复用，不再 probe', async (t) => {
  const root = temp(t)
  const first = injection()
  const out1 = await new BackendService({ root, inject: first.inject }).deviceInventory()
  assert.equal(first.calls.length, 3)

  const file = deviceCacheFile(root)
  assert.ok(fs.existsSync(file), '应写出 .cache/devices.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.format, 1)
  assert.equal(saved.at, out1.at)
  assert.equal(saved.inventory.length, 3)

  const second = injection()
  const out2 = await new BackendService({ root, inject: second.inject }).deviceInventory()
  assert.equal(second.calls.length, 0, '落盘命中不得 spawn')
  assert.equal(out2.cached, true)
  assert.equal(out2.at, out1.at)
  assert.deepEqual(out2.inventory, out1.inventory)
})

test('TTL 过期后重探：改写落盘 at 模拟 11 分钟前；TTL 参数化可强制过期', async (t) => {
  const root = temp(t)
  const first = injection()
  await new BackendService({ root, inject: first.inject }).deviceInventory()

  const file = deviceCacheFile(root)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  const stale = Date.now() - 11 * 60 * 1000
  fs.writeFileSync(file, JSON.stringify({ ...saved, at: stale }))

  const second = injection()
  const out = await new BackendService({ root, inject: second.inject }).deviceInventory()
  assert.equal(second.calls.length, 3, '落盘超过 10 分钟必须重探')
  assert.equal(out.cached, false)
  assert.ok(out.at > stale)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).at, out.at, '重探后应刷新落盘 at')

  // 内存 TTL 也真的生效：TTL=0 时连续两次调用都必须重探（磁盘同样 0 TTL，不兜底）
  const third = injection()
  const svc = new BackendService({
    root, inject: third.inject, deviceTtlMs: 0, deviceDiskTtlMs: 0,
  })
  await svc.deviceInventory()
  const again = await svc.deviceInventory()
  assert.equal(again.cached, false)
  assert.equal(third.calls.length, 6)
})

test('probe 抛错或报告失败：该后端 error 有原因、其余后端不受影响、不向外抛', async (t) => {
  const { inject } = injection({
    probeDevices: async (exe) => {
      if (exe.includes('llamacpp-cuda')) throw new Error('模拟 CUDA 探测崩溃：设备初始化失败')
      if (exe.includes('llamacpp-rocm')) return { ok: false, error: 'ROCm 运行库缺失：' + 'x'.repeat(400) }
      return { ok: true, devices: RAW_DEVICES.slice() }
    },
  })
  const out = await new BackendService({ root: temp(t), inject }).deviceInventory()
  const by = byBackend(out)

  assert.match(by['llamacpp-cuda'].error, /CUDA 探测崩溃/)
  assert.deepEqual(by['llamacpp-cuda'].devices, [])
  assert.equal(by['llamacpp-cuda'].exe, EXE['llamacpp-cuda'])

  assert.match(by['llamacpp-rocm'].error, /ROCm 运行库缺失/)
  assert.ok(by['llamacpp-rocm'].error.length <= 200, '错误文案必须截断到 200 字符内')
  assert.deepEqual(by['llamacpp-rocm'].devices, [])

  assert.equal(by['llamacpp-vulkan'].error, '', '后端之间互不影响')
  assert.deepEqual(by['llamacpp-vulkan'].devices, EXPECTED['llamacpp-vulkan'])
})

test('过滤后没有设备：error 说明「没有可用 GPU 设备」', async (t) => {
  const { inject } = injection({
    probeDevices: async () => ({ ok: true, devices: ['CPU0 AMD Ryzen 9 (32 threads)', 'RPC0 远端设备', 'GPU0 通用设备'] }),
  })
  const out = await new BackendService({ root: temp(t), inject }).deviceInventory()
  assert.equal(out.inventory.length, 3)
  for (const entry of out.inventory) {
    assert.deepEqual(entry.devices, [])
    assert.match(entry.error, /没有可用 GPU 设备/)
  }
})

test('inspect() 带 deviceInventory，既有字段与 this.devices 语义不变', async (t) => {
  const { inject } = injection()
  const svc = new BackendService({ root: temp(t), pref: 'llamacpp-vulkan', inject })
  const resolved = await svc.resolve(true)
  assert.equal(resolved.chosen.id, 'llamacpp-vulkan')
  assert.deepEqual(resolved.devices, EXPECTED['llamacpp-vulkan'])

  const report = await svc.inspect()
  for (const key of ['hardware', 'plan', 'summary', 'modsDir', 'cached', 'probedAt']) {
    assert.ok(Object.hasOwn(report, key), `inspect() 既有字段不能丢：${key}`)
  }
  assert.equal(report.hardware, HW)
  assert.equal(typeof report.summary, 'string')
  assert.ok(Array.isArray(report.plan))
  assert.deepEqual(report.deviceInventory.inventory.map((entry) => entry.backend), IDS)
  assert.deepEqual(report.deviceInventory.inventory[0].devices, EXPECTED['llamacpp-vulkan'])

  // this.devices 仍是 pickBackend 的结果，不会被设备清单覆盖
  assert.equal(svc.chosen.id, 'llamacpp-vulkan')
  assert.deepEqual(svc.devices, resolved.devices)
})

test('失败隔离：探测整体崩掉时 inspect() 不抛错，三个后端都带原因', async (t) => {
  const { inject } = injection({
    installed: () => { throw new Error('模拟 installed 崩溃') },
  })
  const svc = new BackendService({ root: temp(t), inject })
  const out = await svc.deviceInventory()
  assert.equal(out.cached, false)
  assert.ok(out.at > 0)
  assert.equal(out.inventory.length, 3)
  for (const entry of out.inventory) {
    assert.deepEqual(entry.devices, [])
    assert.match(entry.error, /设备清单探测失败/)
    assert.match(entry.error, /模拟 installed 崩溃/)
  }

  const report = await svc.inspect()
  assert.ok(report.hardware)
  assert.equal(report.deviceInventory.inventory.length, 3)
  assert.equal(svc.devices.length, 0)
})

test('invalidateHardware() 作废设备清单内存缓存，但保留落盘 at（不再 spawn）', async (t) => {
  const { inject, calls } = injection()
  const svc = new BackendService({ root: temp(t), inject })
  const first = await svc.deviceInventory()
  assert.equal(calls.length, 3)

  svc.invalidateHardware()
  const after = await svc.deviceInventory()
  assert.equal(after.cached, true, '内存已作废，应回落到未过期的落盘缓存')
  assert.equal(after.at, first.at)
  assert.equal(calls.length, 3)
})
