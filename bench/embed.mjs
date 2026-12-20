import fs from "node:fs";
import path from "node:path";
import { NpuSupervisor } from "../lib/supervisor.mjs";

// 1.9.81：不写死某台机器的路径；FLM_EXE 优先，其次交给 PATH
const EXE = process.env.FLM_EXE || "flm.exe";
const OUT = path.join(import.meta.dirname, "out");
fs.mkdirSync(OUT, { recursive: true });

// 语义检索评测：同一主题的句子应该比不同主题更接近
const DOCS = [
  ["如何给 DSH 插件配置端口", "port"],
  ["插件监听的本地端口怎么改", "port"],
  ["NPU 模型加载很慢怎么办", "npu"],
  ["本地模型首次启动需要等待", "npu"],
  ["翻译模型的上下文只有一千 token", "mt"],
  ["专职翻译模型不支持长文本", "mt"],
  ["如何用 npm 安装这个插件", "npm"],
  ["把插件包发布到 npm 仓库", "npm"],
];
const QUERIES = [
  ["改端口", "port"],
  ["模型启动慢", "npu"],
  ["上下文长度限制", "mt"],
  ["安装插件", "npm"],
];

function cos(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

const sup = new NpuSupervisor({
  exePath: EXE, readyTimeoutSec: 300,
  slots: [{ id: "emb", model: "embed-gemma:300m", embed: true, idleSec: 0, args: ["serve", "qwen3.5:0.8b", "--port", "{port}", "--quiet"] }],
  log: () => {},
});
const front = await sup.start();
try {
  await sup.ensure("emb");
  const t0 = Date.now();
  const res = await fetch(`${front}/embeddings`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "embed-gemma:300m", input: DOCS.map(d => d[0]) }),
  });
  const j = await res.json();
  const vecs = (j.data || []).map(d => d.embedding);
  console.log("docs:", vecs.length, "dim:", vecs[0]?.length, "ms:", Date.now() - t0);

  let hit = 0, total = 0;
  for (const [q, topic] of QUERIES) {
    const r = await fetch(`${front}/embeddings`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "embed-gemma:300m", input: [q] }),
    });
    const qv = (await r.json()).data[0].embedding;
    const scored = vecs.map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s);
    const top = scored.slice(0, 2).map(x => DOCS[x.i][1]);
    const ok = top[0] === topic;
    hit += ok ? 1 : 0; total++;
    console.log(`q="${q}" top=${top.join(",")} ${ok ? "OK" : "MISS"} (sim ${scored[0].s.toFixed(3)})`);
  }
  console.log(`recall@1: ${hit}/${total}`);
  fs.writeFileSync(path.join(OUT, "embed.json"), JSON.stringify({ dim: vecs[0]?.length, hit, total }, null, 2));
} finally {
  sup.dispose();
}
