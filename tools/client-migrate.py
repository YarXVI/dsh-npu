import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

rep("      openMods: (backend) => post('/mods/open', { backend }),",
    """      openMods: (backend) => post('/mods/open', { backend }),
      migrateFlm: () => post('/flm/migrate', {}),""",
    'api migrate')

# FLM 展开区底部：目录在 C 盘时给一个迁移入口
rep("""          h('div', { className: 'dnp-import', key: 'imp', onClick: () => importModels(b) },""",
    """          (b.id === 'flm' && /^C:/i.test(b.modelsDir || ''))
            ? h('div', { className: 'dnp-import', key: 'mig', style: { marginBottom: 6 }, onClick: () => {
                if (!confirm('把 FLM 的模型库搬到 D 盘？\\n\\n会复制到 ' + (state.config.dataRoot || 'D:') + '\\\\mods\\\\flm，原位置留一个目录联接。\\n迁移前需要先停掉 FLM 进程。')) return
                run('正在迁移 FLM 模型库（几 GB，请稍等）…', async () => {
                  await api.migrateFlm()
                  await load(false)
                  setNote('FLM 模型已迁到 D 盘')
                })
              } },
                h('span', { className: 'dnp-import-icon' }, '⇄'),
                h('div', { className: 'dnp-import-main' },
                  h('div', { className: 'dnp-import-name' }, '把 FLM 模型库搬到 D 盘'),
                  h('div', { className: 'dnp-import-meta' }, '现在在 C 盘；搬完后 FLM 照常读取，不用改配置')),
                h('button', { className: 'dnp-btn small', disabled: busy }, '迁移'))
            : null,
          h('div', { className: 'dnp-import', key: 'imp', onClick: () => importModels(b) },""",
    'migrate row')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client: migrate entry')
