/**
 * 1.9.19：侧边栏实时负载。
 *
 * 用户需求：「看看插件一栏，能否做个负载体现，实时显示当前框架或者推理框架的负载压力」
 *
 * 这组测试锁住四件事：
 *   1. 数据源是真的（nvidia-smi / GPU 计数器解析正确，N/A 不能变 0）
 *   2. 拿不到数据时如实报未知，**绝不编造百分比**
 *   3. 全空闲时不起任何子进程（侧边栏常驻渲染，占 CPU 不可接受）
 *   4. 采集失败只降级不抛错（负载显示坏掉不该影响面板和自检）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseNvidiaSmi, parseNvidiaSmiAll, parseWindowsGpuSnapshots, aggregateGpuCounters, createLoadMonitor, LOAD_CACHE_MS,
} from '../lib/load-monitor.mjs'

/* ------------------------------------------------------------ 解析正确性 --- */

test('parseNvidiaSmi 解析对端真实输出', () => {
  // 对端实测：Tesla T10, `0, 0, 2309, 15360, 61, 46.26`
  const r = parseNvidiaSmi('0, 0, 2309, 15360, 61, 46.26')
  assert.deepEqual(r, {
    util: 0, memUtil: 0, memUsedMB: 2309, memTotalMB: 15360, tempC: 61, powerW: 46.26,
  })
})

test('parseNvidiaSmi 把 [N/A] 当 null 而不是 0', () => {
  // 消费级卡不支持温度/功耗，nvidia-smi 返回 [N/A]。
  // 若当成 0，界面会显示「温度 0°C」这种一眼假的数字。
  const r = parseNvidiaSmi('35, 12, 4096, 8192, [N/A], [Not Supported]')
  assert.equal(r.util, 35)
  assert.equal(r.tempC, null, '[N/A] 必须是 null')
  assert.equal(r.powerW, null, '[Not Supported] 必须是 null')
})

test('parseNvidiaSmi 对空/垃圾输入返回 null', () => {
  assert.equal(parseNvidiaSmi(''), null)
  assert.equal(parseNvidiaSmi('   '), null)
  assert.equal(parseNvidiaSmi('garbage'), null)
  assert.equal(parseNvidiaSmi(undefined), null)
})

test('parseNvidiaSmiAll 解析多卡输出', () => {
  const out = parseNvidiaSmiAll(
    '0, Tesla T10, 0, 0, 15660, 16384, 61, 46.5\n1, NVIDIA GeForce RTX 4090, 82, 40, 12288, 24576, 67, 290.1'
  )
  assert.equal(out.length, 2)
  assert.equal(out[0].nvIndex, 0)
  assert.equal(out[0].vramPct, 95.6)
  assert.equal(out[1].nvIndex, 1)
  assert.equal(out[1].util, 82)
  assert.equal(out[1].vramPct, 50)
})

test('parseWindowsGpuSnapshots 同时聚合多卡利用率与专用显存', () => {
  const raw = JSON.stringify({
    eng: [
      { InstanceName: 'pid_100_luid_0x0_0xaaa_phys_0_eng_0_engtype_3d', CookedValue: 12.5 },
      { InstanceName: 'pid_200_luid_0x0_0xaaa_phys_0_eng_0_engtype_3d', CookedValue: 7.5 },
      { InstanceName: 'pid_300_luid_0x0_0xbbb_phys_0_eng_0_engtype_compute', CookedValue: 64.2 },
    ],
    mem: [
      { InstanceName: 'luid_0x0_0xaaa_phys_0', CookedValue: 7 * 1024 * 1024 * 1024 },
      { InstanceName: 'luid_0x0_0xbbb_phys_0', CookedValue: 0 },
    ],
  })
  const list = parseWindowsGpuSnapshots(raw)
  assert.equal(list.length, 2)
  assert.equal(list[0].luid, '0x0_0xaaa')
  assert.equal(list[0].util, 20)
  assert.equal(list[0].vramUsedMB, 7168)
  assert.equal(list[1].luid, '0x0_0xbbb')
  assert.equal(list[1].util, 64.2)
  assert.equal(list[1].vramUsedMB, 0)
})

test('双卡无 hw.index 时分配唯一 index/id，避免两张卡数据混进同一条曲线', async () => {
  const m = createLoadMonitor({
    execFile: makeExec((k) => {
      if (k.includes('query-gpu=name')) return 'Tesla T10'
      if (k.includes('utilization.gpu')) return '0, Tesla T10, 0, 0, 10, 16384, 44, 10.5'
      if (k.includes('GPU Engine')) return JSON.stringify({
        eng: [{ InstanceName: 'pid_1_luid_0x0_0xaaa_phys_0_eng_0_engtype_3d', CookedValue: 7.0 }],
        mem: [{ InstanceName: 'luid_0x0_0xaaa_phys_0', CookedValue: 7000 * 1024 * 1024 }],
      })
      return ''
    }),
    log: () => {},
  })
  const r = await m.sample({
    backend: 'strata-cuda',
    running: true,
    busy: 1,
    gpus: [
      { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304 },
      { name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 16384 },
    ],
  })
  assert.equal(r.gpus.length, 2)
  assert.deepEqual(r.gpus.map((g) => g.index), [0, 1])
  assert.deepEqual(r.gpus.map((g) => g.id), ['gpu-0', 'gpu-1'])
  assert.equal(r.gpus[0].vendor, 'amd')
  assert.equal(r.gpus[1].vendor, 'nvidia')
  assert.equal(r.gpus[1].name, 'Tesla T10')
  assert.equal(r.source, 'multi-gpu')
})

test('aggregateGpuCounters 同引擎多 pid 相加、多引擎取最忙', () => {
  // Windows 的 GPU Engine 按 pid+engine 分实例。实测本机 354 个样本，
  // 直接把所有行加起来会远超 100%，必须按引擎聚合。
  const raw = JSON.stringify({
    CounterSamples: [
      { InstanceName: 'pid_29272_luid_0x0_0x10d1d_phys_0_eng_0_engtype_3d', CookedValue: 5.1 },
      { InstanceName: 'pid_23100_luid_0x0_0x10d1d_phys_0_eng_0_engtype_3d', CookedValue: 1.8 },
      { InstanceName: 'pid_4_luid_0x0_0x10d1d_phys_0_eng_1_engtype_copy', CookedValue: 0.1 },
    ],
  })
  const r = aggregateGpuCounters(raw)
  assert.equal(r.util, 6.9, '3d 引擎两个 pid 相加 = 6.9，且比 copy 大')
  assert.ok(r.byEngine['3d'] > 6.8)
})

test('aggregateGpuCounters 超过 100% 要截断', () => {
  const raw = JSON.stringify({
    CounterSamples: [
      { InstanceName: 'pid_1_luid_a_phys_0_eng_0_engtype_3d', CookedValue: 80 },
      { InstanceName: 'pid_2_luid_a_phys_0_eng_0_engtype_3d', CookedValue: 70 },
    ],
  })
  assert.equal(aggregateGpuCounters(raw).util, 100)
})

test('aggregateGpuCounters 对损坏输入不抛错', () => {
  assert.doesNotThrow(() => aggregateGpuCounters(''))
  assert.doesNotThrow(() => aggregateGpuCounters('not json'))
  assert.equal(aggregateGpuCounters('not json').util, null)
})

/* ------------------------------------------------------- 行为 / 成本约束 --- */

/** 造一个可控的假 execFile */
function makeExec(handler) {
  return (cmd, args, opts, cb) => {
    const key = cmd + ' ' + (args || []).join(' ')
    setTimeout(() => {
      const out = handler(key)
      cb(null, out == null ? '' : out)
    }, 0)
  }
}

test('全空闲时不起任何子进程', async () => {
  // 侧边栏是常驻渲染的，空闲期每 2 秒起一个 nvidia-smi 是不可接受的成本。
  let calls = 0
  const m = createLoadMonitor({
    execFile: (c, a, o, cb) => { calls++; setTimeout(() => cb(null, ''), 0) },
  })
  const r = await m.sample({ backend: 'llamacpp-cuda', running: false, busy: 0 })
  assert.equal(calls, 0, '空闲期不能起子进程')
  assert.equal(r.source, 'idle')
  assert.equal(r.util, 0)
  assert.equal(r.running, false)
})

test('NPU 不编造百分比：util 必须是 null', async () => {
  // AMD NPU 没有公开利用率接口。编一个数字会让用户误判「是不是卡住了」。
  const m = createLoadMonitor({ execFile: makeExec(() => ''), log: () => {} })
  const r = await m.sample({ backend: 'flm', running: true, busy: 2 })
  assert.equal(r.util, null, 'NPU 不能给出假的 util')
  assert.equal(r.source, 'busy-only', '要如实标注数据源')
  assert.equal(r.running, true)
  assert.ok(r.note && r.note.includes('NPU'), '要说明为什么没有百分比')
})

test('NVIDIA 有负载时给出真实指标', async () => {
  const m = createLoadMonitor({
    execFile: makeExec((k) => {
      if (k.includes('query-gpu=name')) return 'Tesla T10'
      if (k.includes('utilization.gpu')) return '72, 31, 4200, 15360, 68, 88.5'
      return ''
    }),
    log: () => {},
  })
  const r = await m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 })
  assert.equal(r.util, 72)
  assert.equal(r.tempC, 68)
  assert.equal(r.source, 'nvidia-smi')
  assert.equal(r.vramPct, 27.3, '显存占用 = 4200/15360')
})

test('无 N 卡时退回 Windows GPU 计数器', async () => {
  const counters = JSON.stringify([
    { InstanceName: 'pid_1_luid_0x0_0x10d1d_phys_0_eng_0_engtype_3d', CookedValue: 44.5 },
    { InstanceName: 'pid_2_luid_0x0_0x10d1d_phys_0_eng_0_engtype_3d', CookedValue: 10.0 },
  ])
  const m = createLoadMonitor({
    execFile: makeExec((k) => {
      if (k.includes('nvidia-smi')) return ''          // 没有 N 卡
      if (k.includes('GPU Engine')) return counters
      return ''
    }),
    log: () => {},
  })
  const r = await m.sample({ backend: 'llamacpp-vulkan', running: true, busy: 1 })
  assert.equal(r.source, 'gpu-counter')
  assert.equal(r.util, 54.5)
})

test('采集全失败时降级为 available:false 且不抛错', async () => {
  const m = createLoadMonitor({
    execFile: (c, a, o, cb) => setTimeout(() => cb(new Error('boom'), ''), 0),
    log: () => {},
  })
  const r = await m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 })
  assert.equal(r.available, false)
  assert.equal(r.util, null)
})

test('2 秒内命中缓存不重复采集', async () => {
  let calls = 0
  const m = createLoadMonitor({
    execFile: (c, a, o, cb) => {
      calls++
      const k = c + ' ' + (a || []).join(' ')
      const out = k.includes('query-gpu=name') ? 'Tesla'
        : k.includes('utilization.gpu') ? '50, 10, 100, 1000, 60, 20' : ''
      setTimeout(() => cb(null, out), 0)
    },
    log: () => {},
  })
  await m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 })
  const first = calls
  await m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 })
  assert.equal(calls, first, '第二次应命中缓存')
  assert.ok(LOAD_CACHE_MS >= 1000 && LOAD_CACHE_MS <= 5000, '缓存窗口应是秒级')
})

test('并发调用合并成一次采集（单飞）', async () => {
  let calls = 0
  const m = createLoadMonitor({
    execFile: (c, a, o, cb) => {
      calls++
      const k = c + ' ' + (a || []).join(' ')
      setTimeout(() => cb(null, k.includes('query-gpu=name') ? 'Tesla' : (k.includes('utilization.gpu') ? '10, 5, 100, 1000, 50, 10' : '')), 10)
    },
    log: () => {},
  })
  const [a, b, c] = await Promise.all([
    m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 }),
    m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 }),
    m.sample({ backend: 'llamacpp-cuda', running: true, busy: 1 }),
  ])
  assert.equal(a.util, b.util)
  assert.equal(b.util, c.util)
  // 三并发只应有一轮采集（最多 2 次子进程：name + 指标）
  assert.ok(calls <= 3, `并发应合并，实际起了 ${calls} 次`)
})

/* -------------------------------------------------- 前端接入（源码断言）--- */

test('侧边栏图标已换成负载圆环，且保留 NPU 名称', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 注册处必须用新组件
  assert.match(src, /sidebar\.panellist[\s\S]{0,200}NpuSidebarGlyph/, '侧边栏注册应使用 NpuSidebarGlyph')
  // label 保持静态纯文本（动态百分比会让读屏器每 2 秒播报）
  assert.match(src, /label: \(\) => 'NPU'/, 'label 应保持静态文本')
  // 圆环组件与轮询都在
  assert.match(src, /function LoadRing/, '缺少 LoadRing')
  assert.match(src, /function useLoad/, '缺少 useLoad')
  assert.match(src, /LOAD_POLL_MS/, '缺少轮询间隔')
  // 旋转动画 + reduced-motion 尊重
  assert.match(src, /dnp-load-spin/, '缺少旋转动画')
  assert.match(src, /prefers-reduced-motion/, '应尊重 reduced-motion')
  // 不能有 !important（构建铁律）。
  // 注意：文件开头的注释和 CSS 注释里都出现过「不写 !important」这种说明文字，
  // 所以必须只匹配**真实的声明形态**（!important 紧跟分号或右括号），
  // 全文匹配裸 !important 会误报注释。
  const cssStart = src.indexOf('const PANEL_CSS = String.raw`')
  assert.ok(cssStart > 0, '找不到 PANEL_CSS 定义')
  const cssEnd = src.indexOf('`', cssStart + 'const PANEL_CSS = String.raw`'.length)
  assert.ok(cssEnd > cssStart, '找不到 PANEL_CSS 结尾')
  const cssBody = src.slice(cssStart, cssEnd)
  assert.doesNotMatch(cssBody, /!\s*important\s*[;}]/, 'CSS 里禁止真实的 !important 声明')
  assert.ok(cssBody.includes('dnp-load-spin'), 'CSS 应含负载圆环动画')
})

test('前端轮询在页面隐藏时暂停', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const hook = src.slice(src.indexOf('function useLoad'))
  const body = hook.slice(0, hook.indexOf('function NpuSidebarGlyph'))
  assert.match(body, /document\.hidden/, '页面隐藏时不应继续请求')
  assert.match(body, /visibilitychange/, '应监听可见性变化')
})
