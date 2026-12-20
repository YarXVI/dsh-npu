import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

# 1) 把「访问 token / 配置文件」两行剪出来
start = s.index("          h(Row, { label: '访问 token' },")
end = s.index("        ),\n\n        h('div', { className: 'dnp-card' },\n          h('h2', null, '模型'),")
tail = s[start:end]
s = s[:start] + s[end:]

# 2) 插到「硬件与模型」之前（仍在第一张卡里）
anchor = "          h('h2', { className: 'dnp-sec' }, '硬件与模型'),"
assert anchor in s
s = s.replace(anchor, tail + anchor, 1)

# 3) 把「硬件与模型」拆成独立的卡片
s = s.replace(
    "          h('h2', { className: 'dnp-sec' }, '硬件与模型'),",
    "        ),\n\n        h('div', { className: 'dnp-card' },\n          h('h2', null, h('span', null, '硬件与模型'), h('span', { className: 'dnp-sub' }, '先选后端，再选模型')),",
    1)

# 4) 第一张卡去掉多余的「服务」小标题（卡片本身就是服务区）
s = s.replace("          h('h2', { className: 'dnp-sec' }, '服务'),\n", "", 1)

# 5) 页面居中
s = s.replace("  padding: 16px 0 40px; max-width: 980px;",
              "  padding: 16px 0 40px; max-width: 980px; margin: 0 auto;", 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('cards split, page centered')
