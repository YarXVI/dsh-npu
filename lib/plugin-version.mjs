/**
 * 1.9.119：插件版本的单一来源。
 *
 * 发布升版本只改 package.json；HTTP User-Agent、MCP serverInfo、diagnostics
 * 都从这里取，不再各写一个（历史上 UA 停在 1.9.0 / 1.7，MCP 停在 1.0.0）。
 * client.js 是浏览器单文件无法 import 本模块，它的 VERSION 仍由现有测试
 * 与 package.json 锁一致。
 */
import fs from 'node:fs'

export const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return '0.0.0'
  }
})()
