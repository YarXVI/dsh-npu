import io

p = 'D:/工作区/dsh-npu/test/select.test.mjs'
s = io.open(p, encoding='utf-8').read()

start = s.index("test('外挂运行时（CUDA）")
s = s[:start].rstrip() + '\n'
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('trimmed tail, bytes:', len(s))
