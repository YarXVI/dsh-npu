import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.16：失效 flm.exe 路径的处理 ===== */

test('配置加载：清掉指向不存在文件的绝对 flm.exe 路径（对端 E:\\Bonsai2-Lab 案例）', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const r = normalizeConfig({
    exePath: 'E:\\Bonsai2-Lab\\fastflowlm\\flm.exe',
    flmExe: '',
    dataRoot: 'D:\\LM_Studio_Models',
  })
  const cfg = r.config || r
  // 用户两次反馈「配置文件依旧有 E:\Bonsai2-Lab\fastflowlm\flm.exe 路径残留」。
  // 指向不存在文件的绝对路径没有任何功能价值，保留只会持续产生告警噪音 → 清掉。
  assert.equal(cfg.exePath, 'flm', '失效的绝对路径要清掉，回到默认相对名')
  const warns = (r.warnings || []).join('；')
  assert.match(warns, /已清除失效的 flm\.exe 路径/, '要留 warning，让用户知道配置被改过')
  assert.match(warns, /Bonsai2-Lab/, 'warning 里要写明删掉了哪个路径')
})

test('配置加载：失效的 flmExe 也一并清掉', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const r = normalizeConfig({ flmExe: 'E:\\Bonsai2-Lab\\fastflowlm\\flm.exe' })
  assert.equal((r.config || r).flmExe, '', '失效的 flmExe 要清空')
})

test('配置加载：相对名与真实存在的路径都不动（避免误删）', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  // 相对名 `flm` 的语义是「去 PATH 里找」，不是失效路径
  const a = normalizeConfig({ exePath: 'flm', flmExe: '' })
  assert.equal((a.config || a).exePath, 'flm', '相对名必须保留')
  assert.doesNotMatch((a.warnings || []).join('；'), /已清除/, '相对名不该被清')
  // 真实存在的可执行文件必须保留且不产生清除警告
  const b = normalizeConfig({ exePath: process.execPath, flmExe: process.execPath })
  assert.equal((b.config || b).exePath, process.execPath, '有效路径必须保留')
  assert.equal((b.config || b).flmExe, process.execPath, '有效 flmExe 必须保留')
  assert.doesNotMatch((b.warnings || []).join('；'), /已清除/, '有效路径不该报警')
})

test('界面契约：未安装时不展示 exe 路径', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const clientJs = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  /**
   * 1.9.79：判断条件从 `info.installed` 收敛成 `installedNow`（strata 走
   * `backends.strata.available`，其它仍是 `info.installed`），语义不变：
   * 未安装时 note 必须是空串，不能挂一行失效路径。
   */
  assert.match(
    clientJs,
    /installedNow\s*\?\s*exeNow\s*:\s*''/,
    '未安装时不能显示 exe 路径，否则「未安装」下面会挂一行死路径',
  )
})
