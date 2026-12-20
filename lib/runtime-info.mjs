/**
 * 1.9.119：运行态端点文件的单一事实来源（插件写、MCP 读）。
 *
 * 文件名与位置只在这里定义，避免 index.js 与 mcp-server.mjs 各写一份字符串；
 * 文件放在配置文件同目录，独立进程可凭已知 configFile 直接发现回退/自动分配后的端口。
 */
import path from 'node:path'

export const RUNTIME_INFO_FILE = 'dsh-npu.runtime.json'

/** 与 configFile 同目录的 runtime 文件路径。 */
export function runtimeInfoPath(configFile) {
  return path.join(path.dirname(path.resolve(String(configFile || ''))), RUNTIME_INFO_FILE)
}
