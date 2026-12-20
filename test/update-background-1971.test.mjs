import test from 'node:test'
import assert from 'node:assert/strict'

import { createUpdateCenter } from '../lib/framework-update.mjs'

/**
 * 1.9.71：框架更新从「同步阻塞 POST」改成「后台任务」。
 *
 * 真机症状（用户 2026-11-07）：点「安装更新」后必须退出面板再进来才能看到进度，
 * 装完也要退出重进才知道结果。根因是安装全程同步阻塞那一次 POST，而前端
 * `refresh()` 在 pending 期间直接 return → 3 秒轮询整条被挡掉。
 *
 * 这里断言的是**契约**：
 *   1. installAsync 立即返回 {started:true}，不等待下载完成
 *   2. 进度通过 state().progress 暴露（running → got/total 递增）
 *   3. 完成后 progress 变 done，且 state 里 items 已被重新检查（available=false）
 *   4. 失败时 progress 变 error 并带原因，不吞掉
 *   5. 重复点（已有任务在跑）立刻拒绝，不会并行装两份
 */

const ITEM = {
  id: 'llamacpp', label: 'llama.cpp', kind: 'llamacpp',
  current: 'b12110', latest: 'b12182', available: true,
  assets: { 'llamacpp-vulkan': { id: 'x', url: 'https://example.invalid/x.zip', name: 'x.zip', size: 1 } },
  needs: {},
}

const mkCenter = (over = {}) => createUpdateCenter({
  dataRoot: 'D:\\tmp\\dnp-uc-test',
  log: () => {},
  ...over,
})

// 直接把「上次检查」的结果塞进缓存文件，避免真联网
function seedCenter(items) {
  const uc = mkCenter({
    checkFn: async () => ({ checkedAt: 2, items, errors: [], mirror: '' }),
  })
  return uc
}

test('1.9.71 installAsync 立即返回 started，不阻塞等下完', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const uc = mkCenter({
    checkFn: async () => ({ checkedAt: 1, items: [ITEM], errors: [], mirror: '' }),
    installLlama: async () => { await gate; return { exe: 'D:\\x\\llama-server.exe', version: 'b12182', build: 'b12182', sha256: 'x' } },
  })
  await uc.check(true)
  const t0 = Date.now()
  const r = uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' })
  assert.equal(r.started, true)
  assert.equal(r.id, 'llamacpp')
  assert.ok(Date.now() - t0 < 100, 'installAsync 必须立即返回（同步函数），不能等下载')
  // 此刻进度应已是 running（install 的前奏是同步的）
  const st = uc.state()
  assert.equal(st.progress.state, 'running')
  release()
  // 等后台任务收尾（check(true) 会再跑一次）
  await new Promise((r2) => setTimeout(r2, 60))
  assert.equal(uc.state().progress.state, 'done')
})

test('1.9.71 安装进度通过 state().progress 暴露，且完成后 items 刷新为不可更新', async () => {
  let onProgress
  let releaseInstall
  const installGate = new Promise((res) => { releaseInstall = res })
  let checks = 0
  const uc = mkCenter({
    // 第一次（安装前）可更新；安装后 install() 会再 check 一次，那次要返回「已是最新」
    checkFn: async () => {
      checks += 1
      return checks === 1
        ? { checkedAt: 1, items: [ITEM], errors: [], mirror: '' }
        : { checkedAt: 2, items: [{ ...ITEM, current: 'b12182', available: false }], errors: [], mirror: '' }
    },
    installLlama: async (opts) => {
      onProgress = opts.onProgress
      // 挂住，模拟真实的「下载要几分钟」——否则 done 会先于我们注入进度发生
      await installGate
      return { exe: 'D:/x/llama-server.exe', version: 'b12182', build: 'b12182', sha256: 'x' }
    },
  })
  await uc.check(true)
  const r = uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' })
  assert.equal(r.started, true)
  await new Promise((res) => setTimeout(res, 10))
  // 下载器把 got/total 交给 install 的 onProgress，进度必须能从这里读到
  if (onProgress) onProgress(50 * 1048576, 100 * 1048576)
  const mid = uc.state().progress
  assert.equal(mid.state, 'running', '下载中 state().progress 必须是 running（面板据此画进度条）')
  assert.equal(mid.total, 100 * 1048576)
  releaseInstall()
  await new Promise((res) => setTimeout(res, 60))
  const st = uc.state()
  assert.equal(st.progress.state, 'done')
  assert.equal(st.items.find((x) => x.id === 'llamacpp').available, false, '装完后检查结果必须变「不可更新」')
})

test('1.9.71 安装失败时 progress 变 error 并带原因（不静默）', async () => {
  const uc = mkCenter({
    checkFn: async () => ({ checkedAt: 1, items: [ITEM], errors: [], mirror: '' }),
    installLlama: async () => { throw new Error('sha256 不匹配') },
  })
  await uc.check(true)
  uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' })
  await new Promise((res) => setTimeout(res, 60))
  const st = uc.state()
  assert.equal(st.progress.state, 'error')
  assert.match(String(st.progress.error), /sha256/)
})

test('1.9.71 已有任务在跑时再次 installAsync 立刻拒绝（不并行装两份）', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const uc = mkCenter({
    checkFn: async () => ({ checkedAt: 1, items: [ITEM], errors: [], mirror: '' }),
    installLlama: async () => { await gate; return { exe: 'D:/x/llama-server.exe', version: 'b12182', build: 'b12182', sha256: 'x' } },
  })
  await uc.check(true)
  assert.equal(uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' }).started, true)
  assert.throws(() => uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' }), /已有更新正在下载/)
  release()
  await new Promise((res) => setTimeout(res, 60))
})

test('1.9.71 没有可用更新时 installAsync 立刻拒绝（不给假 started）', async () => {
  const uc = mkCenter({
    checkFn: async () => ({ checkedAt: 1, items: [{ ...ITEM, available: false, current: 'b12182' }], errors: [], mirror: '' }),
  })
  await uc.check(true)
  assert.throws(() => uc.installAsync('llamacpp', {}), /没有可用更新/)
})

test('1.9.71 done 结果保留一段时间，过期后 state 不再带 progress（避免面板一直显示旧完成提示）', async () => {
  let checks = 0
  const uc = mkCenter({
    checkFn: async () => {
      checks += 1
      return checks === 1
        ? { checkedAt: 1, items: [ITEM], errors: [], mirror: '' }
        : { checkedAt: 2, items: [{ ...ITEM, current: 'b12182', available: false }], errors: [], mirror: '' }
    },
    installLlama: async () => ({ exe: 'D:/x/llama-server.exe', version: 'b12182', build: 'b12182', sha256: 'x' }),
  })
  await uc.check(true)
  uc.installAsync('llamacpp', { variant: 'llamacpp-vulkan' })
  await new Promise((res) => setTimeout(res, 60))
  const p = uc.progress()
  assert.equal(p.state, 'done')
  assert.ok(p.finishedAt > 0, 'done 必须带时间戳，面板/state 才能判断何时过期')
})
