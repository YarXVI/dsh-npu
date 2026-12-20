import io

# 1) runtimes.test.mjs：CUDA 现在是外挂，不再是「带 cudart 的内置包」
p = 'D:/工作区/dsh-npu/test/runtimes.test.mjs'
s = io.open(p, encoding='utf-8').read()
old = """  assert.deepEqual(RUNTIMES['llamacpp-vulkan'].needs, [])
  assert.ok(RUNTIMES['llamacpp-cuda'].needs.length > 0)
  assert.match(urlOf('llamacpp-vulkan', 'http://mirror.local/x/'), /^http:\\/\\/mirror\\.local\\/x\\/b\\d+\\//)"""
new = """  assert.deepEqual(RUNTIMES['llamacpp-vulkan'].needs, [])
  // CUDA 改成了用户自备的外挂包：不下载、不占体积，但仍可被选中
  assert.equal(RUNTIMES['llamacpp-cuda'].external, true, 'CUDA 应该是外挂运行时')
  assert.equal(RUNTIMES['llamacpp-cuda'].sizeMB, 0, 'CUDA 不再随插件下载')
  assert.ok(RUNTIMES['llamacpp-cuda'].hint, '要给用户安装提示')
  assert.match(urlOf('llamacpp-vulkan', 'http://mirror.local/x/'), /^http:\\/\\/mirror\\.local\\/x\\/b\\d+\\//)"""
assert old in s, 'runtimes anchor'
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('runtimes test updated')

# 2) select.test.mjs：把「CUDA 装不上」改成「内置包下载失败」的通用场景（用 rocm）
p2 = 'D:/工作区/dsh-npu/test/select.test.mjs'
t = io.open(p2, encoding='utf-8').read()
old2 = """test('CUDA 装不上（下载失败）→ 直接退到 Vulkan', async () => {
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
})"""
new2 = """test('内置包下载失败 → 直接退到 Vulkan', async () => {
  const plan = [
    { id: 'llamacpp-rocm', label: 'ROCm', reason: 'amd' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    install: async (id) => {
      if (id === 'llamacpp-rocm') throw new Error('下载失败 HTTP 404')
      return { exe: 'vk.exe' }
    },
    probe: async () => ({ devices: ['Vulkan0 RX 7800'], raw: '' }),
  })
  assert.equal(chosen.id, 'llamacpp-vulkan')
  assert.match(skipped[0].reason, /装不上.*404/)
})"""
assert old2 in t, 'select anchor'
t = t.replace(old2, new2, 1)
io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('select test updated')
