import io

p = 'D:/工作区/dsh-npu/README.md'
s = io.open(p, encoding='utf-8').read()

anchor = '## 怎么用'
assert anchor in s

block = '''## 对外暴露：只给本机，还是整个局域网

设置面板里的「API 地址」= **绑定地址 + 端口**：

| 绑定地址 | 谁能访问 | 典型场景 |
|---|---|---|
| `127.0.0.1` | 只有本机 | 默认值，最安全 |
| `0.0.0.0` | 局域网内任何设备 | 手机、平板、另一台电脑调这个 NPU |
| `192.168.x.x` | 只绑某块网卡 | 机器有多个网段时 |

面板会显示当前地址（例如 `http://192.168.0.136:52630`）和本机所有局域网 IPv4。

**鉴权规则（重要）**：

- **本机来源（127.0.0.1 / ::1）永远免 token** —— 浏览器扩展、本地脚本不用改。
- **局域网来源必须带 token**：`Authorization: Bearer <apiToken>`。
- 绑到 `0.0.0.0` 但没有设 token 时，局域网请求直接 **403** 并提示先设 token，
  不会出现「NPU 裸奔到整个局域网」。

```bash
# 从另一台设备
curl http://192.168.0.136:52630/v1/models \\
  -H "Authorization: Bearer <你的 token>"

curl http://192.168.0.136:52630/v1/chat/completions \\
  -H "Authorization: Bearer <你的 token>" \\
  -H "content-type: application/json" \\
  -d '{"model":"hy-mt2-flash:1.8b","messages":[{"role":"user","content":"Hello"}]}'
```

> Windows 防火墙默认可能挡住外部设备的入站连接。第一次没反应时，用管理员 PowerShell 放行：
> `New-NetFirewallRule -DisplayName "dsh-npu" -Direction Inbound -LocalPort 52630 -Protocol TCP -Action Allow -Profile Private`

'''

s = s.replace(anchor, block + anchor, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('README: LAN section added')
