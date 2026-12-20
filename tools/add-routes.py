import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

anchor = """    if (url === '/npu/status' && req.method === 'GET') {"""
assert anchor in s

block = '''    // ---- 硬件与后端选型 ----
    if (url === '/npu/backends' && req.method === 'GET') {
      const svc = backendService()
      ;(async () => {
        try {
          const info = await svc.inspect()
          sendJson(res, 200, {
            ...info,
            chosen: svc.chosen ? { id: svc.chosen.id, label: svc.chosen.label, reason: svc.chosen.reason } : null,
            exe: svc.exe,
            skipped: svc.skipped,
            devices: svc.devices,
            download: svc.download,
          })
        } catch (e) {
          sendJson(res, 500, { error: String(e && e.message || e) })
        }
      })()
      return true
    }

    // 真的去选一个（必要时下载 Vulkan 运行时；CUDA 不打磨，用户自备）
    if (url === '/npu/backends/resolve' && req.method === 'POST') {
      const svc = backendService()
      ;(async () => {
        try {
          const r = await svc.resolve(true)
          sendJson(res, 200, {
            ok: !!r.chosen,
            chosen: r.chosen ? { id: r.chosen.id, label: r.chosen.label, reason: r.chosen.reason } : null,
            exe: r.exe,
            devices: r.devices,
            skipped: r.skipped,
          })
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      })()
      return true
    }

    // ---- mods 目录里的模型 ----
    if (url === '/npu/mods' && req.method === 'GET') {
      const svc = backendService()
      sendJson(res, 200, { dir: svc.modsDir(), models: svc.listModels() })
      return true
    }

    // 从镜像下载一个模型（后台跑，进度看 /npu/backends 的 download 字段）
    if (url === '/npu/mods/download' && req.method === 'POST') {
      const svc = backendService()
      readBody(req).then(async (body) => {
        try {
          const r = await svc.downloadModel(body || {})
          sendJson(res, 200, r)
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      })
      return true
    }

    // 选中某个模型：切到 llama.cpp 后端并落到配置里
    if (url === '/npu/model' && req.method === 'POST') {
      const svc = backendService()
      readBody(req).then(async (body) => {
        try {
          const name = body && body.name
          const found = name ? svc.find(name) : svc.listModels()[0]
          if (!found) { sendJson(res, 404, { ok: false, error: 'mods 里没有这个模型' }); return }

          const r = await svc.resolve()
          if (!r.chosen) {
            sendJson(res, 503, { ok: false, error: '没有可用后端：' + r.skipped.map((x) => x.id + '(' + x.reason + ')').join('; ') })
            return
          }
          if (!r.chosen.id.startsWith('llamacpp')) {
            sendJson(res, 400, { ok: false, error: `当前后端是 ${r.chosen.label}，它用自己的模型目录，不读 mods` })
            return
          }

          const slot = svc.slotFor(r.chosen.id, found.path, { contextWindow: Number(cfg.contextWindow) || 8192 })
          cfg.exePath = r.exe
          cfg.slots = [slot]
          try { fs.writeFileSync(cfg.configFile, JSON.stringify({ ...cfg, slots: [slot], exePath: r.exe }, null, 2)) } catch { /* 配置只读就算了 */ }
          if (sup) { sup.opts.exePath = r.exe; sup.updateSlots([slot]) }
          sendJson(res, 200, { ok: true, backend: r.chosen.id, model: found.file, slot })
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      })
      return true
    }

    if (url === '/npu/status' && req.method === 'GET') {'''

s = s.replace(anchor, block, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('routes added')
