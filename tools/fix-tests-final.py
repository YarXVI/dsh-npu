import io, re

# ---------------- policy 测试：FLM 永远第一 ----------------
p = 'D:/工作区/dsh-npu/test/detect-policy.test.mjs'
s = io.open(p, encoding='utf-8').read()
start = s.index("test('AMD NPU + AMD 显卡")
end = s.index("test('后端链可读摘要'")
s = s[:start] + """test('FLM 永远排第一（默认框架）', () => {
  const p = plan([{ name: 'NVIDIA RTX 4070', vendor: 'nvidia', virtual: false }], [])
  assert.equal(ids(p)[0], 'flm', '没 NPU 也要先试 FLM')
})

test('AMD NPU + AMD 显卡：FLM → ROCm → Vulkan', () => {
  const p = plan(
    [{ name: 'AMD Radeon 8060S', vendor: 'amd', virtual: false }],
    [{ name: 'NPU Compute Accelerator Device', vendor: 'amd', status: 'OK' }]
  )
  assert.deepEqual(ids(p), ['flm', 'llamacpp-rocm', 'llamacpp-vulkan'])
})

test('NVIDIA 显卡：FLM → CUDA → Vulkan', () => {
  const p = plan([{ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', virtual: false }], [])
  assert.deepEqual(ids(p), ['flm', 'llamacpp-cuda', 'llamacpp-vulkan'])
})

test('AMD 显卡无 NPU：FLM → ROCm → Vulkan', () => {
  const p = plan([{ name: 'AMD Radeon RX 7800 XT', vendor: 'amd', virtual: false }], [])
  assert.deepEqual(ids(p), ['flm', 'llamacpp-rocm', 'llamacpp-vulkan'])
})

test('Intel 显卡：FLM → Vulkan（不排 CUDA/ROCm）', () => {
  const p = plan([{ name: 'Intel Arc B580', vendor: 'intel', virtual: false }], [])
  assert.deepEqual(ids(p), ['flm', 'llamacpp-vulkan'])
})

test('没有认出显卡：FLM → Vulkan', () => {
  assert.deepEqual(ids(plan([], [])), ['flm', 'llamacpp-vulkan'])
})

test('虚拟显卡被忽略', () => {
  const p = plan([{ name: 'MuMu Virtual Display Adapter', vendor: '', virtual: true }], [])
  assert.deepEqual(ids(p), ['flm', 'llamacpp-vulkan'])
})

""" + s[end:]

s = s.replace("assert.equal(p[p.length - 1].id, 'llamacpp-vulkan', '最后一项必须是 Vulkan 兜底')",
              "assert.equal(p[p.length - 1].id, 'llamacpp-vulkan', '最后一项必须是 Vulkan 兜底')\n  assert.equal(p[0].id, 'flm', '第一项必须是 FLM')")
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('policy tests rewritten')

# ---------------- runtimes 测试：三个都可下载 ----------------
p2 = 'D:/工作区/dsh-npu/test/runtimes.test.mjs'
t = io.open(p2, encoding='utf-8').read()
old = """test('清单：内置运行时都有 exe，外挂的只有提示', () => {
  for (const [id, r] of Object.entries(RUNTIMES)) {
    assert.equal(r.id, id)
    assert.ok(r.exe, id + ' 缺 exe')
    if (r.external) {
      // 外挂包不下载，没有 file/url，但必须告诉用户怎么装
      assert.ok(r.hint, id + ' 是外挂运行时，必须给安装提示')
      assert.equal(r.sizeMB, 0, id + ' 不该占插件体积')
      continue
    }
    assert.ok(r.file, id + ' 缺 file')
    assert.match(urlOf(id), new RegExp(`/b\\\\d+/${r.file.replace(/\\./g, '\\\\.')}$`))
  }
  assert.deepEqual(RUNTIMES['llamacpp-vulkan'].needs, [])
  assert.equal(RUNTIMES['llamacpp-cuda'].external, true, 'CUDA 应该是外挂运行时')
  assert.match(urlOf('llamacpp-vulkan', 'http://mirror.local/x/'), /^http:\\/\\/mirror\\.local\\/x\\/b\\d+\\//)
})"""
new = """test('清单：三个 llama.cpp 附加包都可下载，都有直链', () => {
  const ids = Object.keys(RUNTIMES).sort()
  assert.deepEqual(ids, ['llamacpp-cuda', 'llamacpp-rocm', 'llamacpp-vulkan'])
  for (const [id, r] of Object.entries(RUNTIMES)) {
    assert.equal(r.id, id)
    assert.ok(r.exe, id + ' 缺 exe')
    assert.ok(r.file, id + ' 缺 file')
    assert.ok(r.sizeMB > 0, id + ' 缺体积')
    assert.ok(r.note, id + ' 缺说明')
    assert.match(urlOf(id), new RegExp(`/b\\\\d+/${r.file.replace(/\\./g, '\\\\.')}$`))
  }
  assert.deepEqual(RUNTIMES['llamacpp-vulkan'].needs, [])
  assert.ok(RUNTIMES['llamacpp-cuda'].needs.length > 0, 'CUDA 还要 cudart')
  assert.match(urlOf('llamacpp-vulkan', 'http://mirror.local/x/'), /^http:\\/\\/mirror\\.local\\/x\\/b\\d+\\//)
})"""
assert old in t, 'runtimes test anchor'
t = t.replace(old, new, 1)
io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('runtimes test rewritten')

# ---------------- select 测试：去掉外挂相关两条 ----------------
p3 = 'D:/工作区/dsh-npu/test/select.test.mjs'
u = io.open(p3, encoding='utf-8').read()
u = re.sub(r"test\('外挂运行时（CUDA）.*?\n\}\)\n\n", '', u, flags=re.S)
u = re.sub(r"test\('外挂运行时：用户自己放了就用它.*?\n\}\)\n\n", '', u, flags=re.S)
u = u.replace("""test('CUDA 没自备 + Vulkan 可用 → 落到 Vulkan', async () => {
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
})""",
"""test('CUDA 没装 → 落到 Vulkan', async () => {
  const plan = [
    { id: 'llamacpp-cuda', label: 'CUDA', reason: 'nvidia' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    root: 'Z:\\\\no-such-root',
    install: async (id) => { if (id === 'llamacpp-cuda') throw new Error('下载失败 HTTP 404'); return { exe: 'vk.exe' } },
    probe: async () => ({ devices: ['Vulkan0 RTX 4070'], raw: '' }),
  })
  assert.equal(chosen.id, 'llamacpp-vulkan')
  assert.equal(skipped[0].id, 'llamacpp-cuda')
})""")
io.open(p3, 'w', encoding='utf-8', newline='\n').write(u)
print('select tests cleaned')
