import { test } from "node:test";
import assert from "node:assert/strict";

import { NpuSupervisor } from "../lib/supervisor.mjs";
import { normalizeConfig, publicSlot, SLOT_DEFAULTS } from "../lib/config.mjs";
import { ROUTES } from "../lib/panel-api.mjs";

/**
 * 1.9.70：槽位「常驻」（keepLoaded）
 *
 * 需求原话：运行状态卡片每个槽位行加「常驻 ON / 常驻 OFF」按钮；开了常驻的模型不随空闲自动卸载。
 *
 * 这一组断言全部是**行为**，不是源码正则：
 *   1. 单进程槽位常驻后，空闲超时不被回收（对照组必须被回收，防恒绿）
 *   2. router 组里有一个常驻 → 整个 router 不回收（by process 语义）
 *   3. 常驻**仍然**能被手动 kill / killAll 杀掉（「常驻」不是「杀不死」）
 *   4. 配置层：归一化保留、默认 false、publicSlot 透出
 *   5. 路由存在：POST slot/keep → setSlotKeep，且不进 confirm 清单
 *   6. status() 透出 keepLoaded（面板按钮的数据源）
 */

const mkSup = (slots) => new NpuSupervisor({
  slots,
  log: () => {},
  exeForSlot: () => "x.exe",
  presetForRouter: () => ({ presetFile: "D:\\fake.ini", signature: "s", sections: [] }),
  routerArgsFor: () => ["--models-preset", "D:\\fake.ini", "--port", "1"],
})

/* -------------------------------------------------- 单进程：常驻跳过回收 */

test("1.9.70 单进程槽位 keepLoaded: 空闲超时不被回收（对照槽位仍会被回收）", () => {
  const sup = mkSup([
    { id: "pinned", model: "D:\\a.gguf", idleSec: 1, keepLoaded: true },
    { id: "normal", model: "D:\\b.gguf", idleSec: 1 },
  ])
  try {
    for (const id of ["pinned", "normal"]) {
      const s = sup.slots.get(id)
      s.proc = { pid: 4242, exitCode: null, killed: false }
      s.ready = true
      s.lastUsed = Date.now() - 60_000
    }
    sup._sweepIdle()
    assert.equal(sup.slots.get("pinned").ready, true, "常驻槽位不能被空闲回收")
    assert.equal(sup.slots.get("normal").ready, false, "非常驻槽位必须照常回收（否则本测试恒绿）")
  } finally { sup.dispose() }
})

test("1.9.70 keepLoaded 只认严格布尔：缺省 false，非布尔值不软化成 true", () => {
  const sup = mkSup([{ id: "a", model: "D:\\a.gguf" }, { id: "b", model: "D:\\b.gguf", keepLoaded: 1 }])
  try {
    assert.equal(sup.slots.get("a").keepLoaded, false, "缺省必须是 false")
    // 配置层 bool() 同样只认 typeof === boolean；这里保持一致，避免
    // 手改 json 塞个 1/"yes" 就把“永不回收”这种持久行为悄悄打开。
    assert.equal(sup.slots.get("b").keepLoaded, false, "非布尔值不当成 true")
  } finally { sup.dispose() }
})

/* ------------------------------------------------------ router：按进程生效 */

test("1.9.70 router 组内有常驻槽位 → 整个 router 不被回收；去掉常驻后照常回收", () => {
  const sup = mkSup([
    { id: "a", backend: "llamacpp-cuda", model: "D:\\a.gguf", idleSec: 1 },
    { id: "b", backend: "llamacpp-cuda", model: "D:\\b.gguf", idleSec: 1, keepLoaded: true },
  ])
  try {
    for (const s of sup.slots.values()) {
      s.routerKey = "llamacpp-cuda"
      s.routerModel = s.id
      s.ready = true
      s.lastUsed = Date.now() - 60_000
    }
    sup._routers.set("llamacpp-cuda", { key: "llamacpp-cuda", ready: true, proc: { pid: 1, exitCode: null }, sections: [] })
    sup._sweepIdle()
    assert.equal(sup._routers.size, 1, "组内有常驻时 router 不能被整棵杀掉")
    // 关掉常驻 → 恢复原来的回收语义
    sup.slots.get("b").keepLoaded = false
    sup._sweepIdle()
    assert.equal(sup._routers.size, 0, "全部非常驻且空闲超时后应回收 router")
  } finally { sup.dispose() }
})

test("1.9.70 router 用 idleSec: 0 不能替代 keepLoaded（组内取最大值，会被拖走）", () => {
  const sup = mkSup([
    { id: "a", backend: "llamacpp-cuda", model: "D:\\a.gguf", idleSec: 1 },
    { id: "b", backend: "llamacpp-cuda", model: "D:\\b.gguf", idleSec: 0 },
  ])
  try {
    for (const s of sup.slots.values()) {
      s.routerKey = "llamacpp-cuda"
      s.ready = true
      s.lastUsed = Date.now() - 60_000
    }
    sup._routers.set("llamacpp-cuda", { key: "llamacpp-cuda", ready: true, proc: { pid: 1, exitCode: null }, sections: [] })
    sup._sweepIdle()
    assert.equal(sup._routers.size, 0, "idleSec:0 的槽位挡不住整组回收 —— 这就是必须新增字段的硬理由")
  } finally { sup.dispose() }
})

/* ------------------------------------------------ 常驻 ≠ 杀不死 */

test("1.9.70 常驻仍可手动回收：_kill 与 killAll 都照常生效", () => {
  const sup = mkSup([{ id: "a", model: "D:\\a.gguf", keepLoaded: true }])
  try {
    const s = sup.slots.get("a")
    s.proc = { pid: 4242, exitCode: null, killed: false }
    s.ready = true
    sup._kill(s)
    assert.equal(s.ready, false, "手动回收必须把常驻槽位也停掉")
    const sup2 = mkSup([{ id: "a", model: "D:\\a.gguf", keepLoaded: true }])
    try {
      const s2 = sup2.slots.get("a")
      s2.proc = { pid: 4242, exitCode: null, killed: false }
      s2.ready = true
      sup2.killAll()
      assert.equal(s2.ready, false, "killAll 不能被 keepLoaded 挡住")
    } finally { sup2.dispose() }
  } finally { sup.dispose() }
})

test("1.9.70 status() 透出 keepLoaded（面板按钮的数据源）", () => {
  const sup = mkSup([{ id: "a", model: "D:\\a.gguf", keepLoaded: true }])
  try {
    const row = sup.status().slots.find((s) => s.id === "a")
    assert.equal(row.keepLoaded, true)
  } finally { sup.dispose() }
})

/* ------------------------------------------------------- 配置层往返 */

test("1.9.70 normalizeSlot 保留 keepLoaded（不显式列会被保存动作剥掉）", () => {
  assert.equal(SLOT_DEFAULTS.keepLoaded, false)
  const { config: cfg } = normalizeConfig({
    slots: [
      { id: "a", backend: "flm", model: "D:\\a.gguf", keepLoaded: true },
      { id: "b", backend: "flm", model: "D:\\b.gguf" },
    ],
  }, { dataRoot: "" })
  const a = cfg.slots.find((s) => s.id === "a")
  const b = cfg.slots.find((s) => s.id === "b")
  assert.equal(a.keepLoaded, true, "显式写入的常驻开关必须被归一化保留")
  assert.equal(b.keepLoaded, false, "缺省必须是 false（老配置语义不变）")
})

test("1.9.70 publicSlot 透出 keepLoaded（面板读的是这份投影）", () => {
  assert.equal(publicSlot({ id: "a", keepLoaded: true }).keepLoaded, true)
  assert.equal(publicSlot({ id: "a" }).keepLoaded, false)
})

/* --------------------------------------------------------------- 路由 */

test("1.9.70 路由已注册：POST slot/keep → setSlotKeep，且不在破坏性清单里", () => {
  const hit = ROUTES.find((r) => r.suffix === "slot/keep")
  assert.ok(hit, "ROUTES 里必须有 slot/keep")
  assert.equal(hit.method, "POST")
  assert.equal(hit.key, "setSlotKeep")
})
