import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

# 行内小按钮统一用 small 尺寸，跟原生面板的紧凑控件一致
pairs = [
    ("className: 'dnp-btn', disabled: busy, onClick: () => load(true) }, '刷新'",
     "className: 'dnp-btn small', disabled: busy, onClick: () => load(true) }, '刷新'"),
    ("className: 'dnp-btn', disabled: busy, onClick: () => load(true) }, '重新探测'",
     "className: 'dnp-btn small', disabled: busy, onClick: () => load(true) }, '重新探测'"),
    ("className: 'dnp-btn', disabled: busy, onClick: () => download(b) }, '下载'",
     "className: 'dnp-btn small', disabled: busy, onClick: () => download(b) }, '下载'"),
    ("className: 'dnp-btn', disabled: busy || !isActive,",
     "className: 'dnp-btn small', disabled: busy || !isActive,"),
    ("className: 'dnp-btn dnp-del', disabled: busy,",
     "className: 'dnp-btn dnp-del small', disabled: busy,")
]
n = 0
for a, b in pairs:
    if a in s:
        s = s.replace(a, b)
        n += 1

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('button size updates:', n)
