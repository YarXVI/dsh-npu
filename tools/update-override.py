import io, yaml
p = r"C:\Users\shens\.dsh\profiles\desktop\cordis.patch.yml"
lines = io.open(p, encoding="utf-8").read().split("\n")
cut = next(i for i, l in enumerate(lines) if l.startswith("# ---- 本机 NPU 运行时"))
head = lines[:cut]
while head and head[-1].strip() == "":
    head.pop()

block = """
# ---- 本机 NPU 运行时（dsh-npu）：只覆盖这台机器相关的项 ----
# 其余默认值在 node_modules/dsh-npu/cordis.patch.yml 里，升级插件不会被这里覆盖。
- id: npu-runtime
  name: 'dsh-npu'
  config:
    provider: npu-local
    exePath: 'E:\\Bonsai2-Lab\\fastflowlm\\flm.exe'
    frontPort: 52630
    slots:
      - id: chat
        model: 'qwen3.5:0.8b'
        name: Qwen3.5 0.8B (NPU)
        contextWindow: 8192
        think: false
        embed: true
        alsoServes: ['embed-gemma:300m']
        idleSec: 180
        args: ['serve', '{model}', '--port', '{port}', '--quiet']
      - id: mt
        model: 'hy-mt2-flash:1.8b'
        name: Hy-MT2 1.8B (NPU)
        contextWindow: 1024
        think: false
        idleSec: 60
        args: ['serve', '{model}', '--port', '{port}', '--quiet']
""".split("\n")

io.open(p, "w", encoding="utf-8", newline="\n").write("\n".join(head + block))
d = yaml.safe_load(io.open(p, encoding="utf-8"))
last = d[-1]
print("id:", last["id"], "| exe:", last["config"]["exePath"])
print("slots:", [(s["id"], s["model"], s.get("alsoServes")) for s in last["config"]["slots"]])
