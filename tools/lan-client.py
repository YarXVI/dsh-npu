import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS: ' + name
    s = s.replace(old, new, 1)

# draft 里带上 bindHost
rep("""            frontPort: s.config.frontPort,""",
    """            frontPort: s.config.frontPort,
            bindHost: s.config.bindHost || '127.0.0.1',""",
    'draft')

# 把「偏好端口」那一行换成「API 地址」
old_row = """          h(Row, { label: '偏好端口' },
            h('input', {
              className: 'dnp-input', style: { maxWidth: 160 }, type: 'number',
              value: draft.frontPort,
              onChange: (e) => patch((d) => { d.frontPort = Number(e.target.value) || 0 })
            }),
            h('div', { className: 'dnp-hint' },
              state.runningPort ? `实际监听 :${state.runningPort}` : '代理未启动',
              state.runningPort && Number(draft.frontPort) !== Number(state.runningPort)
                ? '（被占用了，已自动换端口；改回这里要重启 DSH）'
                : '')),"""

new_row = """          h(Row, { label: 'API 地址' },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                className: 'dnp-input', style: { maxWidth: 190 }, value: draft.bindHost,
                placeholder: '127.0.0.1 或 0.0.0.0',
                onChange: (e) => patch((d) => { d.bindHost = e.target.value.trim() })
              }),
              h('span', { style: { opacity: .5 } }, ':'),
              h('input', {
                className: 'dnp-input', style: { maxWidth: 120 }, type: 'number', value: draft.frontPort,
                onChange: (e) => patch((d) => { d.frontPort = Number(e.target.value) || 0 })
              }),
              (state.config.lanAddresses || []).length
                ? h('button', {
                    className: 'dnp-btn', style: { padding: '5px 10px', fontSize: 12 },
                    onClick: () => patch((d) => { d.bindHost = '0.0.0.0' })
                  }, '开放到局域网')
                : null
            ),
            h('div', { className: 'dnp-hint' },
              '当前地址：',
              h('code', null, (draft.bindHost === '0.0.0.0'
                ? 'http://' + ((state.config.lanAddresses || [])[0] || '127.0.0.1') + ':' + draft.frontPort
                : 'http://' + draft.bindHost + ':' + draft.frontPort)),
              state.runningPort ? `（正在监听 :${state.runningPort}）` : '（代理未启动）'),
            h('div', { className: 'dnp-hint' },
              '127.0.0.1 = 只允许本机；0.0.0.0 = 局域网内其他设备也能调用。',
              (state.config.lanAddresses || []).length
                ? ' 本机局域网地址：' + state.config.lanAddresses.join(' / ')
                : ' 没检测到局域网地址（可能没联网）。'),
            draft.bindHost && draft.bindHost !== '127.0.0.1' && !state.config.hasApiToken
              ? h('div', { className: 'dnp-err', style: { paddingTop: 4 } },
                  '已开放到局域网但没有设 token：外部设备会被 403 拒绝。请在下面「访问 token」里填一个。')
              : null,
            h('div', { className: 'dnp-hint' }, '改绑定地址需要重启 DSH 才生效。')),"""

rep(old_row, new_row, 'api row')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client.js patched')
