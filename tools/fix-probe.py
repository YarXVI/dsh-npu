import io

p = 'D:/工作区/dsh-npu/tools/probe-panel.mjs'
s = io.open(p, encoding='utf-8').read()

old = "else if (u.endsWith('/state')) brief = JSON.stringify({ ok: j.ok, hasConfig: !!j.config })"
new = "else if (u.endsWith('/state')) brief = JSON.stringify(j).slice(0, 260)"
assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('probe output improved')
