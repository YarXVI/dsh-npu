import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = "          h('div', { className: 'dnp-sec' }, h('h2', null, '服务'),"
new = "          h('h2', { className: 'dnp-sec' }, '服务'),"
assert old in s, 'anchor'
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('section header flattened')
