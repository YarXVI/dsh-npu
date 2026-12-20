import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = """            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dnp-hint', style: { margin: 0 } },
                '当前偏好：' + ((state.config.backendPref && state.config.backendPref !== 'auto') ? state.config.backendPref : '自动跟着硬件走')),"""

new = """            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dnp-hint', style: { margin: 0 } },
                '当前偏好：' + ((state.config.backendPref && state.config.backendPref !== 'auto') ? state.config.backendPref : '自动跟着硬件走')),
              chosen && chosen.id === 'flm'
                ? h('span', { className: 'dnp-hint', style: { margin: 0 } },
                    '用 FLM 时模型来自它自己的目录（下表是给 llama.cpp 用的，切到 Vulkan 才会读）')
                : null,"""

assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('flm hint added')
