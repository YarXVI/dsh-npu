import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# /backends 带上每个附加包的状态
rep("""          chosen: svc.chosen ? { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason } : null,
          exe: svc.exe,
          skipped: svc.skipped || [],
          devices: svc.devices || [],
          download: svc.download || null
        })
        return""",
    """          chosen: svc.chosen ? { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason } : null,
          exe: svc.exe,
          skipped: svc.skipped || [],
          devices: svc.devices || [],
          download: svc.download || null,
          backends: svc.backendStates()
        })
        return""",
    'backends states')

# 下载 / 删除附加包
rep("""      if (req.method === 'POST' && suffix === 'backend') {""",
    """      if (req.method === 'POST' && suffix === 'runtime/download') {
        const body = await readBody(req)
        const id = body && body.id
        try {
          const out = await backendService().downloadRuntime(id)
          json(200, { ok: true, id, exe: out.exe })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }
      if (req.method === 'POST' && suffix === 'runtime/remove') {
        const body = await readBody(req)
        try {
          await backendService().removeAddon(body && body.id)
          json(200, { ok: true })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }
      if (req.method === 'POST' && suffix === 'backend') {""",
    'runtime routes')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('routes: runtime download/remove')
