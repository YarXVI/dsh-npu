import io, yaml
p = r"C:\Users\shens\.dsh\profiles\desktop\cordis.patch.yml"
lines = io.open(p, encoding="utf-8").read().split("\n")

# 1) 删掉手工插进 llm-pi-ai 的 npu-local provider（第 33 行到 opencode-go: 之前）
start = next(i for i, l in enumerate(lines) if "本机 NPU（dsh-npu 插件代理到 52630" in l)
end = next(i for i, l in enumerate(lines) if l.strip() == "opencode-go:")
del lines[start:end]

# 2) 替换末尾的 npu-runtime 覆盖块
cut = next(i for i, l in enumerate(lines) if l.startswith("# ---- 本机 NPU 运行时"))
head = lines[:cut]
while head and head[-1].strip() == "":
    head.pop()

new_block = """
# ---- 本机 NPU 运行时（dsh-npu）：只覆盖这台机器相关的项 ----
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
        idleSec: 180
        reusePort: 52625
        args: ['serve', '{model}', '--port', '{port}', '--quiet']
      - id: mt
        model: 'hy-mt2-flash:1.8b'
        name: Hy-MT2 1.8B (NPU)
        contextWindow: 1024
        think: false
        idleSec: 60
        args: ['serve', '{model}', '--port', '{port}', '--quiet']
""".split("\n")

io.open(p, "w", encoding="utf-8", newline="\n").write("\n".join(head + new_block))

d = yaml.safe_load(io.open(p, encoding="utf-8"))
pi = [e for e in d if e.get("id") == "llm-pi-ai"][0]
print("providers:", list(pi["config"]["providers"].keys()))
print("last id:", d[-1]["id"], "| name:", d[-1]["name"])
print("slots:", [s["model"] for s in d[-1]["config"]["slots"]])
