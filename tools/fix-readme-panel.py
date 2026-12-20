import io

p = 'D:/工作区/dsh-npu/README.md'
s = io.open(p, encoding='utf-8').read()
a = s.index('## 设置面板')
b = s.index('## 怎么用')

block = '''## 设置面板

装好重启后，**左侧栏会多一个「NPU」入口**（和「陪伴记忆」「QQ 机器人」并排）。
点进去就是配置页，「← 返回对话」退回聊天。

挂载方式与那两个插件完全一致：`sidebar.panellist` 加入口 + `main` 承载面板，
数据走 Host 注册的**同源路由** `/plugins/dsh-npu/panel`（cookie 鉴权，不是跨端口请求）。

- **服务**：监听端口、Provider 名、显示名、flm.exe 路径、访问 token
- **模型**：每个槽位一行 —— 启用开关、模型下拉（读 `flm list --installed` 的真实清单）、
  上下文长度、空闲回收秒数、是否顺带 embedding
- 保存后模型改动**立即生效**（关掉的模型会被回收、不再出现在模型选择器里）；
  端口和 token 需要重启 DSH

```
GET  /plugins/dsh-npu/panel          面板状态（配置 + 运行状态 + 已安装模型）
POST /plugins/dsh-npu/panel/config   保存并热更新

给外部软件用的仍在 52630 上：/npu/config、/npu/models、/npu/status
```

配置优先级：**面板保存的 JSON > cordis.patch.yml 里的 config > 内置默认值**。
所以升级插件不会覆盖你在面板里改的东西。

'''

io.open(p, 'w', encoding='utf-8', newline='\n').write(s[:a] + block + s[b:])
print('rewritten ok')
