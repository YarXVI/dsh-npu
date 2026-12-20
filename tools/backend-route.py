import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# /model 覆盖 slots 前，先把 FLM 的槽位存一份，方便切回去
rep("""        const slot = svc.slotFor(r.chosen.id, found.path, { contextWindow: Number(cfg.contextWindow) || 8192 })
        cfg.exePath = r.exe""",
    """        if (!Array.isArray(cfg.flmSlots) && (cfg.slots || []).some((x) => (x.args || [])[0] === 'serve')) {
          cfg.flmSlots = cfg.slots          // 切到 llama.cpp 前，记住 FLM 的槽位
        }
        const slot = svc.slotFor(r.chosen.id, found.path, { contextWindow: Number(cfg.contextWindow) || 8192 })
        cfg.exePath = r.exe""",
    'remember flm slots')

# 新增：面板里手动选后端
rep("""      if (req.method === 'POST' && suffix === 'resolve') {""",
    """      if (req.method === 'POST' && suffix === 'backend') {
        const body = await readBody(req)
        const id = (body && body.id) || 'auto'
        try {
          cfg.backendPref = id
          saveConfig({ backendPref: id })
          const svc = backendService()
          svc.setPref(id)
          const r = await svc.resolve(true)

          // 切回 FLM 时把原来的 FLM 槽位还回去
          if (r.chosen && r.chosen.id === 'flm' && Array.isArray(cfg.flmSlots)) {
            cfg.slots = cfg.flmSlots
            cfg.exePath = r.exe
            if (sup) { sup.opts.exePath = r.exe; sup.updateSlots(cfg.slots) }
          } else if (r.chosen) {
            if (sup) sup.opts.exePath = r.exe
          }

          json(200, {
            ok: !!r.chosen,
            pref: id,
            chosen: r.chosen ? { id: r.chosen.id, label: r.chosen.label } : null,
            devices: r.devices || [],
            skipped: r.skipped || []
          })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }

      if (req.method === 'POST' && suffix === 'resolve') {""",
    'backend route')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend route added')
