import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = """        const body = {
          bindHost: draft.bindHost,
          frontPort: Number(draft.frontPort) || 52630
        }"""
new = """        const body = {
          bindHost: draft.bindHost,
          frontPort: Number(draft.frontPort) || 52630,
          // 空闲回收是槽位级的，跟着一起提交，否则这一项改了不生效
          slots: (cfg.slots || []).map((x) => ({ ...x, idleSec: Number(draft.idleSec) }))
        }"""
assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('idleSec persisted')
