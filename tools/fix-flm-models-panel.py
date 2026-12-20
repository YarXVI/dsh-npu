import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 面板路由的 /backends 也要填 FLM 模型（之前只补了管理员端口那条）
rep("""      if (req.method === 'GET' && suffix === 'backends') {
        const svc = backendService()
        const info = await svc.inspect()""",
    """      if (req.method === 'GET' && suffix === 'backends') {
        const svc = backendService()
        const info = await svc.inspect()
        let flmList = []
        try { flmList = await listModels(cfg.exePath) } catch { /* 没装就没有 */ }
        const flmModels = flmList.map((m) => ({
          id: m.id,
          name: m.id,
          meta: [m.ctx ? m.ctx + ' 上下文' : '', (m.labels || []).join(' ')].filter(Boolean).join(' · '),
          kind: 'flm'
        }))""",
    'panel flm models')

rep("""          backends: svc.backendStates()""",
    """          backends: svc.backendStates().map((b) => (b.id === 'flm' ? { ...b, models: flmModels } : b))""",
    'panel flm inject')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index: panel /backends now carries FLM models')
