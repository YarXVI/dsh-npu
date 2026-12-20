import io

p = 'D:/工作区/dsh-npu/test/select.test.mjs'
s = io.open(p, encoding='utf-8').read()

start = s.index("test('内置包下载失败")
end = s.index("test('FLM 不是内置运行时")

new = """test('内置包下载失败 → 退到下一个候选，全挂就返回 null', async () => {
  const plan = [
    { id: 'flm', label: 'FLM', reason: 'amd npu' },
    { id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'fallback' },
  ]
  const { chosen, skipped } = await pickBackend(plan, {
    install: async (id) => {
      if (id === 'llamacpp-vulkan') throw new Error('下载失败 HTTP 404')
      return { exe: 'flm.exe' }
    },
    probe: async () => ({ devices: ['Vulkan0 RX 7800'], raw: '' }),
  })
  assert.equal(chosen, null, '两个都不行时应返回 null')
  assert.equal(skipped[0].id, 'flm')
  assert.match(skipped[1].reason, /404|装不上/)
})

"""

s = s[:start] + new + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('select test rewritten')
