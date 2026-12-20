import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = "          h(Row, { label: '显卡 / NPU' },"
new = "          h('h2', { className: 'dnp-sec' }, '硬件与模型'),\n          h(Row, { label: '显卡 / NPU' },"
assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('section header added before hardware rows')
