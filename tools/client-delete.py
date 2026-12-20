import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) api.deleteModel
rep("      openMods: (backend) => post('/mods/open', { backend })",
    """      openMods: (backend) => post('/mods/open', { backend }),
      deleteModel: (backend, name) => post('/model/delete', { backend, name })""",
    'api delete')

# 2) 删除动作
rep("""      const download = (b) => run(`正在下载 ${b.label}（${b.sizeMB} MB）…`, async () => {""",
    """      const removeModel = (b, m) => {
        if (!confirm(`删除模型「${m.name}」？\\n\\n这会真的删掉磁盘上的文件，不能撤销。`)) return
        run('正在删除…', async () => {
          await api.deleteModel(b.id, m.name)
          await load(false)
          setNote('已删除 ' + m.name)
        })
      }

      const download = (b) => run(`正在下载 ${b.label}（${b.sizeMB} MB）…`, async () => {""",
    'removeModel')

# 3) 模型行加删除按钮；空状态只留导入按钮
rep("""          models.length
            ? models.map((m) => h('div', { className: 'dnp-model', key: 'm-' + m.id },
                h('span', { className: 'dnp-dot' + (isCurrent(m) ? '' : ' off') }),
                h('div', { className: 'dnp-model-main' },
                  h('div', { className: 'dnp-model-name' }, m.name),
                  m.meta ? h('div', { className: 'dnp-model-meta' }, m.meta) : null),
                isCurrent(m)
                  ? h('span', { className: 'dnp-tag ok' }, '使用中')
                  : h('button', {
                      className: 'dnp-btn', disabled: busy || !isActive,
                      onClick: () => pickModel(b, m)
                    }, '用这个')))
            : h('div', { className: 'dnp-model', key: 'empty' },
                h('span', { className: 'dnp-dot off' }),
                h('div', { className: 'dnp-model-main' },
                  h('div', { className: 'dnp-model-name' }, '还没有模型'),
                  h('div', { className: 'dnp-model-meta' }, '点下面的「导入模型」打开目录'))),""",
    """          models.length
            ? models.map((m) => h('div', { className: 'dnp-model', key: 'm-' + m.id },
                h('span', { className: 'dnp-dot' + (isCurrent(m) ? '' : ' off') }),
                h('div', { className: 'dnp-model-main' },
                  h('div', { className: 'dnp-model-name' }, m.name),
                  m.meta ? h('div', { className: 'dnp-model-meta' }, m.meta) : null),
                isCurrent(m)
                  ? h('span', { className: 'dnp-tag ok' }, '使用中')
                  : h('button', {
                      className: 'dnp-btn', disabled: busy || !isActive,
                      onClick: () => pickModel(b, m)
                    }, '用这个'),
                h('button', {
                  className: 'dnp-btn dnp-del', disabled: busy,
                  title: '从磁盘删除这个模型',
                  onClick: () => removeModel(b, m)
                }, '删除')))
            : null,""",
    'model rows')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client: delete button + empty state')
