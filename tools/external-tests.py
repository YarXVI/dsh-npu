import io

p = 'D:/工作区/dsh-npu/test/select.test.mjs'
s = io.open(p, encoding='utf-8').read()

if '外挂运行时' not in s:
    s += """

test('外挂运行时（CUDA）：没自己装就跳过，并给出安装提示', async () => {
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
  assert.equal(skipped[0].needsExternal, true)
  assert.match(skipped[0].reason, /cuda|CUDA|extras/i, '提示要告诉用户放哪：' + skipped[0].reason)
})

test('外挂运行时：用户自己放了就用它，不下载', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const pathm = await import('node:path')
  const root = fs.mkdtempSync(pathm.join(os.tmpdir(), 'ext-'))
  const exeDir = pathm.join(root, '..', 'extras', 'llamacpp-cuda')
  fs.mkdirSync(exeDir, { recursive: true })
  fs.writeFileSync(pathm.join(exeDir, 'llama-server.exe'), 'MZ')

  let installCalls = 0
  try {
    const { chosen } = await pickBackend([{ id: 'llamacpp-cuda', label: 'CUDA', reason: 'nvidia' }], {
      root,
      install: async () => { installCalls++; return { exe: 'x' } },
      probe: async () => ({ devices: ['CUDA0 RTX 4070'], raw: '' }),
    })
    assert.equal(chosen.id, 'llamacpp-cuda')
    assert.equal(installCalls, 0, '外挂运行时不该触发下载')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
"""
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
    print('external runtime tests added')
