import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

anchor = """      if (req.method === 'POST' && suffix === 'warm') {"""
assert anchor in s

block = """      // ---- 面板专用的后端 / 模型接口（同源，走 DSH 的 webServer）----
      if (req.method === 'GET' && suffix === 'backends') {
        const svc = backendService()
        const info = await svc.inspect()
        json(200, {
          ok: true,
          ...info,
          chosen: svc.chosen ? { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason } : null,
          exe: svc.exe,
          skipped: svc.skipped || [],
          devices: svc.devices || [],
          download: svc.download || null
        })
        return
      }
      if (req.method === 'POST' && suffix === 'resolve') {
        const svc = backendService()
        const r = await svc.resolve(true)
        json(200, {
          ok: !!r.chosen,
          chosen: r.chosen ? { id: r.chosen.id, label: r.chosen.label, reason: r.chosen.reason } : null,
          exe: r.exe,
          devices: r.devices || [],
          skipped: r.skipped || []
        })
        return
      }
      if (req.method === 'GET' && suffix === 'mods') {
        const svc = backendService()
        json(200, { ok: true, dir: svc.modsDir(), models: svc.listModels() })
        return
      }
      if (req.method === 'POST' && suffix === 'mods/download') {
        const svc = backendService()
        const body = await readBody(req)
        try {
          const r = await svc.downloadModel(body || {})
          json(200, { ok: true, ...r })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }
      if (req.method === 'POST' && suffix === 'model') {
        const svc = backendService()
        const body = await readBody(req)
        const name = body && body.name
        const found = name ? svc.find(name) : svc.listModels()[0]
        if (!found) { json(404, { ok: false, error: 'mods 里没有这个模型' }); return }
        const r = await svc.resolve()
        if (!r.chosen) {
          json(503, { ok: false, error: '没有可用后端：' + (r.skipped || []).map((x) => x.id + '（' + x.reason + '）').join('；') })
          return
        }
        if (!r.chosen.id.startsWith('llamacpp')) {
          json(400, { ok: false, error: `当前后端是 ${r.chosen.label}，它用自己的模型目录，不读 mods` })
          return
        }
        const slot = svc.slotFor(r.chosen.id, found.path, { contextWindow: Number(cfg.contextWindow) || 8192 })
        cfg.exePath = r.exe
        cfg.slots = [slot]
        try { fs.writeFileSync(cfg.configFile, JSON.stringify({ ...cfg, slots: [slot], exePath: r.exe }, null, 2)) } catch { /* ignore */ }
        if (sup) { sup.opts.exePath = r.exe; sup.updateSlots([slot]) }
        json(200, { ok: true, backend: r.chosen.id, model: found.file, slot })
        return
      }

"""

s = s.replace(anchor, block + anchor, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('panel sub-routes added')
