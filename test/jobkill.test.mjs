import { test } from "node:test";
import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 1.9.77 修测试稳定性：**把"Job 没生效"和"父进程崩了"两件事拆开**。
 *
 * 原来的写法是 sleep 1200ms 后再判 pid 是否还在。实测在全量 118 个文件并发跑时
 * 会间歇失败（单独跑永远通过）：父进程 exit 之后，系统回收子进程需要时间，
 * 加上并发压力，1200ms 有时不够——于是测试把"还在回收中"误判成"Job 没生效"。
 *
 * 修法：**轮询到超时为止**，而不是赌一个固定延迟。
 * 语义没有放松——只要在 5 秒内还没死，仍然算 Job 没生效。
 */
async function aliveAfter(pid, totalMs, stepMs = 100) {
  const deadline = Date.now() + totalMs
  while (Date.now() < deadline) {
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    if (!alive) return false
    await sleep(stepMs)
  }
  return true
}

test("父进程硬退出后，Job Object 连带杀死模型进程（不留孤儿）", async () => {
  const child = spawn(process.execPath, [path.join(here, "crash-parent.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  const info = JSON.parse(out.trim().split("\n").pop());
  assert.equal(code, 9, "父进程应以 9 退出");
  assert.equal(info.job, true, "Job Object 应该建立成功" + (err ? "；stderr: " + err.slice(-300) : ""));
  assert.ok(info.pid > 0);

  // 轮询而不是固定 sleep：并发跑全量测试时，系统回收子进程可能超过 1.2 秒
  const alive = await aliveAfter(info.pid, 5000);
  assert.equal(alive, false, `父进程崩溃后 pid ${info.pid} 仍活着，说明 Job 没生效`);
});
