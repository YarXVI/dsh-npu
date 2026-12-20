import io

# 1) DEFAULTS 里加 dataRoot
p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()
old = "  bindHost: '127.0.0.1',   // 想给局域网用就改成 0.0.0.0（或某个具体网卡地址）"
new = """  bindHost: '127.0.0.1',   // 想给局域网用就改成 0.0.0.0（或某个具体网卡地址）
  dataRoot: '',            // 运行时的 mods/runtimes 放哪；留空 = 配置文件所在目录"""
assert old in s
s = s.replace(old, new, 1)

# publicConfig 里带上
old2 = "      bindHost: cfg.bindHost || '127.0.0.1',"
new2 = """      bindHost: cfg.bindHost || '127.0.0.1',
      dataRoot: cfg.dataRoot || '',"""
assert old2 in s
s = s.replace(old2, new2, 1)

# saveConfig 允许写
old3 = "    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'bindHost', 'readyTimeoutSec', 'apiToken']) {"
new3 = "    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'bindHost', 'dataRoot', 'readyTimeoutSec', 'apiToken']) {"
assert old3 in s
s = s.replace(old3, new3, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('dataRoot added to config')
