import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

old = """      if (req.method === 'GET' && (suffix === '' || suffix === 'state')) {
        json(200, {
          ok: true,
          config: publicConfig(),
          status: sup ? sup.status() : { slots: [] },
          runningPort: sup ? (() => { try { return Number(new URL(sup.frontURL).port) } catch { return null } })() : null,
          models: await listModels(cfg.exePath)
        })
        return
      }"""

new = """      if (req.method === 'GET' && (suffix === '' || suffix === 'state')) {
        // 四块数据各自兜底：模型清单或进程状态出错时，面板其余部分仍要能显示
        let status = { slots: [] }
        try { status = sup ? sup.status() : { slots: [] } } catch { /* 进程还没起来 */ }

        let runningPort = null
        try {
          if (sup && sup.frontURL) runningPort = Number(new URL(sup.frontURL).port) || null
        } catch { /* 端口还不确定 */ }

        let models = []
        try { models = await listModels(cfg.exePath) } catch { /* flm 不在就当没有 */ }

        json(200, { ok: true, config: publicConfig(), status, runningPort, models })
        return
      }"""

assert old in s, 'state block anchor'
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('state branch hardened')
