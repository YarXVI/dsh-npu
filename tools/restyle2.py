import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 后端链改成列表条目（标题 + 原因），当前选中的标绿
rep("""          h(Row, { label: '后端链' },
            plan.length
              ? h('div', null, plan.map((p, i) => h('div', {
                  key: p.id, className: 'dnp-hint', style: { marginTop: i ? 2 : 0 }
                }, `${i + 1}. ${p.label} — ${p.reason}`)))
              : h('div', { className: 'dnp-hint' }, '还没探测'),""",
    """          h(Row, { label: '后端链' },
            plan.length
              ? h('div', { className: 'dnp-list' }, plan.map((p, i) => h('div', {
                  key: p.id, className: 'dnp-item'
                },
                  h('div', { className: 'dnp-item-main' },
                    h('div', { className: 'dnp-item-title' },
                      (chosen && chosen.id === p.id ? '● ' : (i + 1) + '. ') + p.label),
                    h('div', { className: 'dnp-item-meta' }, p.reason)),
                  chosen && chosen.id === p.id
                    ? h('span', { className: 'dnp-pill on' }, h('i'), '使用中')
                    : null)))
              : h('div', { className: 'dnp-hint' }, '还没探测'),""",
    'plan list')

# 2) 模型目录改成列表条目：名字 + 元信息
rep("""            modsList.length
              ? h('div', { style: { marginTop: 6 } }, modsList.map((m) => h('div', {
                  key: m.path, className: 'dnp-hint'
                }, `· ${m.file}　${m.sizeMB} MB${m.quant ? '　' + m.quant : ''}${m.params ? '　' + m.params : ''}`)))
              : h('div', { className: 'dnp-hint', style: { marginTop: 6 } },
                  '还没有模型。把 .gguf 放进上面这个目录，或点下面的按钮从镜像下载。'),""",
    """            modsList.length
              ? h('div', { className: 'dnp-list' }, modsList.map((m) => h('div', {
                  key: m.path, className: 'dnp-item'
                },
                  h('div', { className: 'dnp-item-main' },
                    h('div', { className: 'dnp-item-title' }, m.file),
                    h('div', { className: 'dnp-item-meta' },
                      [m.sizeMB + ' MB', m.quant, m.params, m.family].filter(Boolean).join(' · '))))))
              : h('div', { className: 'dnp-hint', style: { marginTop: 6 } },
                  '还没有模型。把 .gguf 放进上面这个目录，或点下面的按钮从镜像下载。'),""",
    'mods list')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('markup restyled to list rows')
