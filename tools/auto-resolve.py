import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

# /backends：运行时已经装好时顺手把后端定下来，面板就不用显示「未选定」
old = """      if (req.method === 'GET' && suffix === 'backends') {
        const svc = backendService()
        const info = await svc.inspect()"""
new = """      if (req.method === 'GET' && suffix === 'backends') {
        const svc = backendService()
        const info = await svc.inspect()
        // 已经装了 Vulkan 运行时的话，这里顺手定下来（只查设备，不下载），
        // 否则面板会一直显示「后端未选定」，用户还以为没配好。
        if (!svc.chosen) {
          try {
            const { installed } = await import('./lib/runtimes.mjs')
            if (installed(svc.runtimeRoot, 'llamacpp-vulkan')) await svc.resolve()
          } catch { /* 选不出来就保持未选定 */ }
        }"""
assert old in s, 'backends route'
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backends auto-resolves when runtime present')
