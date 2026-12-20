import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# api：下载 / 删除附加包
rep("      async setBackend(id) {",
    """      async downloadRuntime(id) {
        const r = await fetch(`${ROUTE}/runtime/download`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id })
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`)
        return j
      },
      async removeRuntime(id) {
        const r = await fetch(`${ROUTE}/runtime/remove`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id })
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`)
        return j
      },
      async setBackend(id) {""",
    'api runtime')

# 后端区：改成「框架 + 附加包」列表，每行带下载按钮
old_list = s[s.index("          h(Row, { label: '后端链' },"):s.index("          /* ---------------- 模型目录（mods） ---------------- */")]

new_list = """          h(Row, { label: '后端' },
            h('div', { className: 'dnp-list' }, beList.map((b) => h('div', {
              key: b.id, className: 'dnp-item'
            },
              h('div', { className: 'dnp-item-main' },
                h('div', { className: 'dnp-item-title' },
                  (chosen && chosen.id === b.id ? '● ' : '') + b.label +
                  (b.kind === 'builtin' ? '' : '  ' + b.sizeMB + ' MB')),
                h('div', { className: 'dnp-item-meta' },
                  b.kind === 'builtin'
                    ? (b.installed ? '默认框架 · 已就绪' : '默认框架 · 没找到 flm.exe，先填对路径')
                    : (b.note || '') + (b.sizeNote ? ' · ' + b.sizeNote : ''))),
              chosen && chosen.id === b.id
                ? h('span', { className: 'dnp-pill on' }, h('i'), '使用中')
                : (b.installed
                    ? h('button', {
                        className: 'dnp-btn', style: { padding: '3px 10px', fontSize: 12 }, disabled: busy,
                        onClick: async () => {
                          setBusy(true); setNote('正在切到 ' + b.label + '…'); setError('')
                          try {
                            const r = await api.setBackend(b.id)
                            setNote(r.ok ? '已切换到 ' + r.chosen.label : '切换失败：' + ((r.skipped[0] || {}).reason || ''))
                            await load(false)
                          } catch (e) { setError('切换失败：' + e.message) } finally { setBusy(false) }
                        }
                      }, '使用')
                    : (b.kind === 'builtin'
                        ? h('span', { className: 'dnp-pill off' }, h('i'), '未安装')
                        : h('button', {
                            className: 'dnp-btn', style: { padding: '3px 10px', fontSize: 12 }, disabled: busy,
                            onClick: async () => {
                              setBusy(true); setNote('正在下载 ' + b.label + '（' + b.sizeMB + ' MB）…'); setError('')
                              try {
                                await api.downloadRuntime(b.id)
                                await load(false)
                                setNote(b.label + ' 已就绪')
                              } catch (e) { setError('下载失败：' + e.message) } finally { setBusy(false) }
                            }
                          }, '下载'))) ))),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dnp-hint', style: { margin: 0 } },
                'FLM 是默认框架，llama.cpp 的三个包按需下载；当前偏好：' +
                ((state.config.backendPref && state.config.backendPref !== 'auto') ? state.config.backendPref : '自动')),
              h('button', {
                className: 'dnp-btn', style: { padding: '3px 10px', fontSize: 12 }, disabled: busy,
                onClick: async () => {
                  setBusy(true); setNote('正在恢复自动选择…'); setError('')
                  try { await api.setBackend('auto'); await load(false); setNote('已恢复自动选择') }
                  catch (e) { setError('失败：' + e.message) } finally { setBusy(false) }
                }
              }, '改回自动'))),

"""
s = s.replace(old_list, new_list, 1)

# beList 派生
rep("      const skippedBe = be.skipped || []",
    "      const skippedBe = be.skipped || []\n      const beList = be.backends || []",
    'beList')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client: addon list with download buttons')
