/**
 * 1.9.119：发布前清理硬编码的回归。
 *
 * 锁住四件事：
 *   ① 版本号只以 package.json 为准（UA / MCP / diagnostics 共用 PLUGIN_VERSION，
 *      不再把 1.9.0 / 1.7 / 1.0.0 写死在各个模块）；
 *   ② router 默认值（--models-max 4 / 显存余量 1536）只有 lib/router-agent.mjs 一处；
 *   ③ OGA 的 Python 安装器版本只有 PYTHON_INSTALLER_VERSION 一处；
 *   ④ cordis.patch.yml 不再重复 lib/config.mjs DEFAULTS 的字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { PLUGIN_VERSION } from '../lib/plugin-version.mjs'

const root = new URL('../', import.meta.url)
const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('1.9.119 插件版本单一来源：PLUGIN_VERSION === package.json version', () => {
  assert.equal(PLUGIN_VERSION, pkg.version)
  assert.match(PLUGIN_VERSION, /^\d+\.\d+\.\d+(?:\.\d+)?$/)
})

test('1.9.119 UA / MCP 版本 / diagnostics 共用 PLUGIN_VERSION，不再写死旧版本', () => {
  for (const rel of ['lib/framework-update.mjs', 'lib/oga-install.mjs']) {
    const src = read(rel)
    assert.match(src, /plugin-version\.mjs/, rel + ' 应引用 plugin-version')
    assert.match(src, /PLUGIN_VERSION/, rel + ' 应使用 PLUGIN_VERSION')
    assert.doesNotMatch(src, /['"`]dsh-npu\/\d+\.\d+/, rel + ' 不应再写死 UA 版本')
  }
  const mcp = read('mcp-server.mjs')
  assert.match(mcp, /const SERVER_VERSION = PLUGIN_VERSION/)
  assert.doesNotMatch(mcp, /SERVER_VERSION = ['"]\d+\.\d+\.\d+['"]/)
  const index = read('index.js')
  assert.match(index, /import \{ PLUGIN_VERSION \} from '\.\/lib\/plugin-version\.mjs'/)
  assert.doesNotMatch(index, /function pluginVersion\(/, 'index 里不应再有第二套读 package.json 的版本函数')
  assert.doesNotMatch(index, /dsh-npu\/\d+\.\d+/, 'index 不应写死插件版本')
})

test('1.9.119 router 默认值单一来源（--models-max 4 / 显存余量 1536）', () => {
  const ra = read('lib/router-agent.mjs')
  const sup = read('lib/supervisor.mjs')
  const idx = read('index.js')
  assert.match(ra, /export const DEFAULT_MODELS_MAX = 4/)
  assert.match(ra, /export const DEFAULT_ROUTER_MEMORY_MARGIN_MB = 1536/)
  assert.match(ra, /modelsMax = DEFAULT_MODELS_MAX/)
  assert.match(ra, /modelsMax > 0 \? modelsMax : DEFAULT_MODELS_MAX/)
  assert.match(sup, /import \{ DEFAULT_MODELS_MAX \} from '\.\/router-agent\.mjs'/)
  assert.match(sup, /'--models-max', String\(DEFAULT_MODELS_MAX\)/)
  assert.doesNotMatch(sup, /'--models-max', '4'/, 'supervisor 兜底路径不应再写死 4')
  assert.match(idx, /DEFAULT_ROUTER_MEMORY_MARGIN_MB/)
  assert.doesNotMatch(idx, /DEFAULT_MARGIN_MB = 1536/, 'index 不应再保留本地副本')
})

test('1.9.119 OGA Python 安装器版本只写一处，由常量派生包名与 URL', () => {
  const src = read('lib/oga-install.mjs')
  assert.equal((src.match(/3\.12\.10/g) || []).length, 1, '3.12.10 只应出现一次（PYTHON_INSTALLER_VERSION）')
  assert.match(src, /const PYTHON_INSTALLER_VERSION = '3\.12\.10'/)
  assert.match(src, /export const OGA_PYTHON = PYTHON_INSTALLER_VERSION\.split\('\.'\)\.slice\(0, 2\)\.join\('\.'\)/)
  assert.match(src, /python-\$\{PYTHON_INSTALLER_VERSION\}-amd64\.exe/)
})

test('1.9.119 cordis.patch.yml 不再重复 config.mjs DEFAULTS 与无效 hybrid 字段', () => {
  const yml = read('cordis.patch.yml')
  for (const key of ['provider', 'displayName', 'exePath', 'dataRoot', 'mode', 'frontPort', 'lanAccess', 'bindHost', 'readyTimeoutSec', 'apiToken', 'updateCheck', 'hybrid', 'draftModel', 'verifyModel']) {
    assert.doesNotMatch(yml, new RegExp('^\\s*' + key + ':', 'm'), 'cordis.patch.yml 不应再写死 ' + key)
  }
  assert.match(yml, /^\s*schema: 2/m, 'schema 仍要明确给出，避免首次加载走旧版迁移分支')
  assert.match(yml, /^\s*slots:/m, '保留出厂示例槽位')
})
