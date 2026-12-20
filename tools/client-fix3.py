import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) API 地址：显示真实可达地址（0.0.0.0 时显示局域网 IP）
rep("""            setDraft({
              bindHost: s.config.bindHost || '127.0.0.1',""",
    """            const bind = s.config.bindHost || '127.0.0.1'
            const lan = (s.config.lanAddresses || [])[0] || ''
            setDraft({
              // 不显示 0.0.0.0：它只是"监听所有网卡"的写法，用户要看的是真正能连的地址
              bindHost: bind === '0.0.0.0' ? (lan || '0.0.0.0') : bind,
              rawBindHost: bind,""",
    'draft bind')

rep("""      const saveService = () => run('正在保存…', async () => {
        const body = {
          bindHost: draft.bindHost,""",
    """      const saveService = () => run('正在保存…', async () => {
        // 填局域网 IP 等价于"监听所有网卡"，内部仍存 0.0.0.0，避免换网段后失效
        const isLan = /^\\d{1,3}(\\.\\d{1,3}){3}$/.test(draft.bindHost) && !draft.bindHost.startsWith('127.')
        const body = {
          bindHost: isLan ? '0.0.0.0' : draft.bindHost,""",
    'save bind')

# 2) 「用这个」→「加载」，且后端未激活时先切后端再加载
rep("""      const pickModel = (b, m) => run('正在切换模型…', async () => {
        await api.useModel(m.name, b.id === 'flm' ? 'flm' : undefined)
        await load(false)
        setNote('已切到 ' + m.name)
      })""",
    """      const pickModel = (b, m) => run('正在加载 ' + m.name + '…', async () => {
        // 点哪个后端的模型就切到那个后端再加载，不再要求先手动切框架
        if (!(chosen && chosen.id === b.id)) await api.setBackend(b.id)
        await api.useModel(m.name, b.id === 'flm' ? 'flm' : undefined)
        await load(false)
        setNote('已加载 ' + m.name)
      })""",
    'pickModel')

rep("""                  : h('button', {
                      className: 'dnp-btn small', disabled: busy || !isActive,
                      onClick: () => pickModel(b, m)
                    }, '用这个'),""",
    """                  : h('button', {
                      className: 'dnp-btn small', disabled: busy,
                      onClick: () => pickModel(b, m)
                    }, '加载'),""",
    'button label')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client: effective IP + load button')
