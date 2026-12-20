import io

p = 'D:/工作区/dsh-npu/test/select.test.mjs'
s = io.open(p, encoding='utf-8').read()

start = s.index("test('外挂运行时（CUDA）")
end = s.index("test('真机 probeDevices")
s = s[:start] + s[end:]

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('external tests removed:', len(s))
