import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = "await api.useModel(m.id, b.id === 'flm' ? 'flm' : undefined)"
new = "await api.useModel(m.name, b.id === 'flm' ? 'flm' : undefined)"
assert old in s, 'anchor missing'
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('useModel passes name')
