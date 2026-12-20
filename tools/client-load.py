import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = """        try {
          const s = await api.state()
          setState(s)"""
new = """        try {
          // 三份数据并行拉：状态（进程/端口）、后端选型、模型目录
          const [s, be, md] = await Promise.all([
            api.state(),
            api.backends().catch(() => null),
            api.mods().catch(() => null),
          ])
          s.backends = be
          s.mods = md
          setState(s)"""
assert old in s, 'load anchor'
s = s.replace(old, new, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('load fetches backends + mods')
