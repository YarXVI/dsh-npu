/**
 * Strata 安装/更新：只测不需要真的下载几十 MB / 执行安装脚本的分支。
 * 真装留给用户点面板按钮（或手动跑一次），单测不碰网络与用户安装。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installStrata, updateStrata } from '../lib/strata-install.mjs'

test('1.9.79 installStrata：缺数据根直接拒绝', async () => {
  await assert.rejects(() => installStrata({}), /缺数据根/)
})

test('1.9.79 installStrata：下载全失败时抛错，且不会去执行脚本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-inst-'))
  try {
    const fetchImpl = async () => ({ ok: false, status: 503 })
    await assert.rejects(
      () => installStrata({ dataRoot: root, fetchImpl }),
      /下载 Strata 安装脚本失败/, 
    )
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.79 updateStrata：没装 Strata 时返回明确原因，不抛', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-upd-'))
  try {
    // 空数据根 → 探测不到 launcher
    const r = await updateStrata({ dataRoot: root })
    assert.equal(r.ok, false)
    assert.match(r.reason, /没有找到 Strata/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
