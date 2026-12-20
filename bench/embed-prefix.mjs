import { NpuSupervisor } from "../lib/supervisor.mjs";
// 1.9.81：不写死某台机器的路径；FLM_EXE 优先，其次交给 PATH
const EXE = process.env.FLM_EXE || "flm.exe";
const DOCS = [
  ["如何给 DSH 插件配置端口", "port"], ["插件监听的本地端口怎么改", "port"],
  ["NPU 模型加载很慢怎么办", "npu"], ["本地模型首次启动需要等待", "npu"],
  ["翻译模型的上下文只有一千 token", "mt"], ["专职翻译模型不支持长文本", "mt"],
  ["如何用 npm 安装这个插件", "npm"], ["把插件包发布到 npm 仓库", "npm"],
];
const QUERIES = [["改端口", "port"], ["模型启动慢", "npu"], ["上下文长度限制", "mt"], ["安装插件", "npm"]];
const cos = (a, b) => { let d=0,na=0,nb=0; for (let i=0;i<a.length;i++){d+=a[i]*b[i];na+=a[i]*a[i];nb+=b[i]*b[i]} return d/(Math.sqrt(na)*Math.sqrt(nb)||1) };

const sup = new NpuSupervisor({ exePath: EXE, readyTimeoutSec: 300,
  slots: [{ id: "emb", model: "embed-gemma:300m", embed: true, idleSec: 0, args: ["serve","qwen3.5:0.8b","--port","{port}","--quiet"] }], log: () => {} });
const front = await sup.start();
const emb = async (inputs) => {
  const r = await fetch(`${front}/embeddings`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "embed-gemma:300m", input: inputs }) });
  return (await r.json()).data.map(d => d.embedding);
};
try {
  await sup.ensure("emb");
  for (const mode of ["plain", "prefixed"]) {
    const docTexts = DOCS.map(([t]) => mode === "prefixed" ? `title: none | text: ${t}` : t);
    const dv = await emb(docTexts);
    let hit = 0;
    const detail = [];
    for (const [q, topic] of QUERIES) {
      const qt = mode === "prefixed" ? `task: search result | query: ${q}` : q;
      const qv = (await emb([qt]))[0];
      const top = dv.map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s);
      const ok = DOCS[top[0].i][1] === topic;
      hit += ok ? 1 : 0;
      detail.push(`${q}->${DOCS[top[0].i][1]}${ok ? "" : " MISS"}`);
    }
    console.log(`${mode.padEnd(9)} recall@1 ${hit}/4 | ${detail.join(" | ")}`);
  }
} finally { sup.dispose(); }
