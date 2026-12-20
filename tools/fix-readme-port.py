import io

p = 'D:/工作区/dsh-npu/README.md'
s = io.open(p, encoding='utf-8').read()

old = """```
GET  /plugins/dsh-npu/panel          面板状态（配置 + 运行状态 + 已安装模型）
POST /plugins/dsh-npu/panel/config   保存并热更新

给外部软件用的仍在 52630 上：/npu/config、/npu/models、/npu/status
```"""
new = """```
GET  /plugins/dsh-npu/panel          面板状态（配置 + 运行状态 + 已安装模型）
POST /plugins/dsh-npu/panel/config   保存并热更新
POST /plugins/dsh-npu/panel/warm     立刻加载某个槽位（面板上的「预热」按钮）

给外部软件用的在代理端口上：/npu/config、/npu/models、/npu/status
```

### 端口是「偏好」不是「承诺」

`frontPort` 只是首选端口。**DSH 自己的 Web 端口是每次启动随机挑的**（实测这一晚见过
62535 / 58449 / 50104 / 52779 / 54119），随时可能正好压在 52630 上。所以：

- 端口被占用时插件**自动换一个系统端口**继续服务，不会失败、更不会影响 DSH 本体；
- 面板顶部显示「实际监听 :xxxxx」，配置里也会记下 `runtimePort`；
- adapter 每次请求都问实际监听地址，配置和现实不一致也不会转发到错的地方。

外部软件要连的话，以面板显示的「实际监听」为准（或读 `~/.dsh/dsh-npu.json` 的 `runtimePort`）。"""

assert old in s, 'anchor not found'
s = s.replace(old, new)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('README port section updated')
