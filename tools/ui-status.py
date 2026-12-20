import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 在「服务」卡片前面插一个状态总览
rep("""        h('div', { className: 'dnp-card' },
          h('h2', null, '服务'),""",
    """        h('div', { className: 'dnp-card' },
          h('h2', null, '状态'),
          h('div', { className: 'dnp-summary' },
            chosen
              ? h('span', { className: 'dnp-pill on' }, h('i'), '后端：' + chosen.label)
              : h('span', { className: 'dnp-pill off' }, h('i'), plan.length ? '后端未选定' : '未探测'),
            h('span', { className: 'dnp-pill' + (modsList.length ? ' on' : ' off') }, h('i'),
              modsList.length ? ('模型 ' + modsList.length + ' 个') : '还没有模型'),
            h('span', { className: 'dnp-pill' + (status.slots || []).some((x) => x.ready) ? ' on' : '' }, h('i'),
              (status.slots || []).some((x) => x.ready) ? ('代理 :' + (state.runningPort || '?')) : '代理未启动')),
          h('div', { className: 'dnp-hint' },
            '显卡：' + (gpuLabel || '未探到') + (npuLabel ? '　NPU：' + npuLabel : '')),

          h('div', { className: 'dnp-sec' }, h('h2', null, '服务'),
          h(Row, { label: 'API 地址' },""",
    'status card')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('status summary inserted')
