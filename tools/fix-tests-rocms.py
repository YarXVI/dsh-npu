import io

# ---------------- detect-policy.test.mjs ----------------
p = 'D:/工作区/dsh-npu/test/detect-policy.test.mjs'
s = io.open(p, encoding='utf-8').read()

old = s[s.index("test('AMD NPU + AMD 显卡"):s.index("test('后端链可读摘要'")]
new = """test('AMD NPU + AMD 显卡：FLM → Vulkan（不再有 ROCm/CPU）', () => {
  const p = plan(
    [{ name: 'AMD Radeon 8060S', vendor: 'amd', virtual: false }],
    [{ name: 'NPU Compute Accelerator Device', vendor: 'amd', status: 'OK' }]
  )
  assert.deepEqual(ids(p), ['flm', 'llamacpp-vulkan'])
})

test('NVIDIA 显卡、无 NPU：CUDA → Vulkan', () => {
  const p = plan([{ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-cuda', 'llamacpp-vulkan'])
  assert.match(p[0].reason, /NVIDIA/)
})

test('AMD 显卡、无 NPU：直接 Vulkan（ROCm 已移除）', () => {
  const p = plan([{ name: 'AMD Radeon RX 7800 XT', vendor: 'amd', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

test('Intel 显卡：直接 Vulkan', () => {
  const p = plan([{ name: 'Intel Arc B580', vendor: 'intel', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
  assert.match(p[0].reason, /Intel/)
})

test('只有 Intel NPU：不排 FLM，退到 Vulkan', () => {
  const p = plan(
    [{ name: 'Intel UHD Graphics', vendor: 'intel', virtual: false }],
    [{ name: 'Intel(R) AI Boost', vendor: 'intel', status: 'OK' }]
  )
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

test('没有认出显卡：仍然给 Vulkan', () => {
  const p = plan([], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

test('虚拟显卡被忽略', () => {
  const p = plan([{ name: 'MuMu Virtual Display Adapter', vendor: '', virtual: true }], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

"""
s = s.replace(old, new, 1)

s = s.replace("""  const p = planBackends(hw)
  assert.ok(p.length >= 2)
  assert.equal(p[p.length - 1].id, 'llamacpp-cpu', '最后一项必须是 CPU 兜底')""",
"""  const p = planBackends(hw)
  assert.ok(p.length >= 1)
  assert.equal(p[p.length - 1].id, 'llamacpp-vulkan', '最后一项必须是 Vulkan 兜底')""")

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('policy tests updated')

# ---------------- select.test.mjs ----------------
p2 = 'D:/工作区/dsh-npu/test/select.test.mjs'
t = io.open(p2, encoding='utf-8').read()

t = t.replace("""test('ROCm 没设备 → 跳过，落到 Vulkan', async () => {
  const plan = [
    { id: 'llamacpp-rocm', label: 'ROCm', reason: 'amd gpu' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
    { id: 'llamacpp-cpu', label: 'CPU', reason: 'last' },
  ]
  const { chosen, skipped, devices } = await pickBackend(plan, {
    install: fakeInstall({ 'llamacpp-rocm': 'rocm.exe', 'llamacpp-vulkan': 'vk.exe', 'llamacpp-cpu': 'cpu.exe' }),
    probe: async (exe) => (exe === 'vk.exe'
      ? { devices: ['Vulkan0 AMD Radeon 8060S'], raw: '' }
      : { devices: [], raw: 'Available devices:\\n  (none)\\n' }),
  })
  assert.equal(chosen.id, 'llamacpp-vulkan')
  assert.deepEqual(skipped.map((s) => s.id), ['llamacpp-rocm'])
  assert.match(skipped[0].reason, /没有可用设备/)
  assert.deepEqual(devices, ['Vulkan0 AMD Radeon 8060S'])
})""",
"""test('某个后端没有可用设备 → 跳过（不静默降级到 CPU）', async () => {
  const plan = [
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'only' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    install: fakeInstall({ 'llamacpp-vulkan': 'vk.exe' }),
    probe: async () => ({ devices: [], raw: 'Available devices:\\n  (none)\\n' }),
  })
  assert.equal(chosen, null, '没设备就不该选中，宁可报错也不静默跑 CPU')
  assert.match(skipped[0].reason, /没有可用设备/)
})""")

t = t.replace("""test('CUDA 装不上（下载失败）→ 直接退到 Vulkan', async () => {
  const plan = [
    { id: 'llamacpp-cuda', label: 'CUDA', reason: 'nvidia' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    install: async (id) => {
      if (id === 'llamacpp-cuda') throw new Error('下载失败 HTTP 404')
      return { exe: 'vk.exe' }
    },
    probe: async () => ({ devices: ['Vulkan0 RTX 4070'], raw: '' }),
  })
  assert.equal(chosen.id, 'llamacpp-vulkan')
  assert.match(skipped[0].reason, /装不上.*404/)
})""",
"""test('CUDA 没自备 + Vulkan 可用 → 落到 Vulkan', async () => {
  const plan = [
    { id: 'llamacpp-cuda', label: 'CUDA', reason: 'nvidia' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    root: 'Z:\\\\no-such-root',
    install: fakeInstall({ 'llamacpp-vulkan': 'vk.exe' }),
    probe: async () => ({ devices: ['Vulkan0 RTX 4070'], raw: '' }),
  })
  assert.equal(chosen.id, 'llamacpp-vulkan')
  assert.equal(skipped[0].id, 'llamacpp-cuda')
})""")

# 去掉 CPU 专项测试
import re
m = re.search(r"test\('CPU 后端不做设备检查，直接可用'.*?\n\}\)\n\n", t, re.S)
if m:
    t = t[:m.start()] + t[m.end():]

# 全不可用用例里把 rocm 换成 cuda（外部包）
t = t.replace("""  const plan = [
    { id: 'llamacpp-rocm', label: 'ROCm', reason: 'amd' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    install: fakeInstall({ 'llamacpp-rocm': 'rocm.exe', 'llamacpp-vulkan': 'vk.exe' }),
    probe: async () => ({ devices: [], raw: '(none)' }),
  })""",
"""  const plan = [
    { id: 'llamacpp-cuda', label: 'CUDA', reason: 'nvidia' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    root: 'Z:\\\\no-such-root',
    install: fakeInstall({ 'llamacpp-vulkan': 'vk.exe' }),
    probe: async () => ({ devices: [], raw: '(none)' }),
  })""")

io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('select tests updated')
