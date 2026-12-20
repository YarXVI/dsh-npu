import io, re

# ---- runtimes：替换第 43 行的清单测试 ----
p = 'D:/工作区/dsh-npu/test/runtimes.test.mjs'
s = io.open(p, encoding='utf-8').read()
start = s.index("test('清单：内置运行时都有 exe 和下载地址，外挂的只有提示'")
end = s.index("test('下载 + 校验 + 解压 + 找到 exe（本地假源）'")
new = """test('清单：三个 llama.cpp 附加包都可下载，都有直链', () => {
  assert.deepEqual(Object.keys(RUNTIMES).sort(), ['llamacpp-cuda', 'llamacpp-rocm', 'llamacpp-vulkan'])
  for (const [id, r] of Object.entries(RUNTIMES)) {
    assert.equal(r.id, id)
    assert.ok(r.exe, id + ' 缺 exe')
    assert.ok(r.file, id + ' 缺 file')
    assert.ok(r.sizeMB > 0, id + ' 缺体积')
    assert.ok(r.note, id + ' 缺说明文字')
    assert.match(urlOf(id), new RegExp(`/b\\\\d+/${r.file.replace(/\\./g, '\\\\.')}$`))
  }
  assert.deepEqual(RUNTIMES['llamacpp-vulkan'].needs, [])
  assert.ok(RUNTIMES['llamacpp-cuda'].needs.length > 0, 'CUDA 还要 cudart')
  assert.match(urlOf('llamacpp-vulkan', 'http://mirror.local/x/'), /^http:\\/\\/mirror\\.local\\/x\\/b\\d+\\//)
})

"""
s = s[:start] + new + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('runtimes test replaced')

# ---- select：删掉两条外挂测试 ----
p2 = 'D:/工作区/dsh-npu/test/select.test.mjs'
t = io.open(p2, encoding='utf-8').read()
i = t.index("test('外挂运行时（CUDA）：没自己装就跳过，并给出安装提示'")
j = t.index("test('真机 probeDevices")
t = t[:i] + t[j:]
io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('select external tests removed')

# ---- policy：摘要测试的期望改成 FLM 开头 ----
p3 = 'D:/工作区/dsh-npu/test/detect-policy.test.mjs'
u = io.open(p3, encoding='utf-8').read()
u = u.replace("assert.match(text, /^1\\. llama\\.cpp · CUDA/)", "assert.match(text, /^1\\. FastFlowLM/)")
u = u.replace("assert.match(text, /CUDA.*→.*Vulkan/s)", "assert.match(text, /CUDA.*→.*Vulkan/s)")
io.open(p3, 'w', encoding='utf-8', newline='\n').write(u)
print('policy summary expectation updated')
