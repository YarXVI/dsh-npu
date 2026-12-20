import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) /backends：给每个后端填上自己的模型清单（FLM 走 flm list）
rep("""        const info = await svc.inspect()""",
    """        const info = await svc.inspect()
        // FLM 的模型来自它自己的清单（flm list -j），llama.cpp 的来自 mods 扫描
        let flmModels = []
        try { flmModels = await listModels(cfg.exePath) } catch { /* 没装就没有 */ }
        info.flmModels = flmModels.map((m) => ({
          id: m.id,
          name: m.id,
          meta: [m.ctx ? m.ctx + ' 上下文' : '', (m.labels || []).join(' ')].filter(Boolean).join(' · '),
          kind: 'flm'
        }))""",
    'flm models')

rep("""          backends: svc.backendStates()""",
    """          backends: svc.backendStates().map((b) => (b.id === 'flm' ? { ...b, models: info.flmModels } : b))""",
    'inject flm models')

# 2) 导入模型：打开对应后端的模型目录
rep("""      if (req.method === 'POST' && suffix === 'runtime/download') {""",
    """      if (req.method === 'POST' && suffix === 'mods/open') {
        const body = await readBody(req)
        const id = (body && body.backend) || 'llamacpp-vulkan'
        try {
          const dir = backendService().openModelsDir(id)
          json(200, { ok: true, dir })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }
      if (req.method === 'POST' && suffix === 'runtime/download') {""",
    'open route')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index: flm models + open route')
