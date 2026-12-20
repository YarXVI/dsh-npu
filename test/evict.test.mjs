import { test } from "node:test";
import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NpuSupervisor } from "../lib/supervisor.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, "fake-flm.mjs");

test("加载中的模型不会被空闲回收误杀", async () => {
  // 假模型故意延迟 2.5s 才监听，idleSec 只有 1s：
  // 旧实现会在加载期间把 lastUsed=0 当成「空闲太久」直接 kill
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, readyTimeoutSec: 30,
    slots: [{ id: "slow", model: "qwen3.5:0.8b", idleSec: 1,
              args: [fake, "--model", "{model}", "--port", "{port}", "--delay", "2500"] }],
  });
  const front = await sup.start();
  try {
    const r = await fetch(`${front}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      // 1.9.103：空 messages 现在会被代理层挡成 400（空对话会让模型自行续写），
      // 本用例验的是「加载期间不被回收」，给一条真实消息即可。
      body: JSON.stringify({ model: "qwen3.5:0.8b", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(r.status, 200, "加载期间不该被杀");
    assert.equal((await r.json()).choices[0].message.content, "pong:qwen3.5:0.8b");
    assert.equal(sup.status().slots[0].running, true);

    /**
     * 1.9.79：这里原来是「睡 2.2 秒再断言」，在 `node --test` 并行跑 8 个文件时**偶发失败**：
     * 假模型加载 2.5s 的窗口 + 回收器 2s 一轮的相位，CPU 一争抢就漂出 2.2s，
     * 于是断言时回收器还没轮到。测试的意图是「空闲后最终会被回收」，不是「2.2 秒整」。
     * 改成轮询等待（上限 8 秒），既保留原意又不跟调度器赛跑。
     */
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && sup.status().slots[0].running) {
      await new Promise((res) => setTimeout(res, 100))
    }
    assert.equal(sup.status().slots[0].running, false, "空闲后应被回收（等了 8 秒仍未回收）");
  } finally { sup.dispose() }
});
