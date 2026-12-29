/**
 * paths.mjs —— dsh-npu 数据根下所有目录/状态文件的**唯一事实来源**。
 *
 * 背景：此前更新、安装、存储、展示各写一套 `path.join(dataRoot, '...')`，
 * 导致同一种模型/运行时在不同通道落到不同目录名（如 OGA 说明写 mods/oga、
 * 迁移器却会把 oga 当旧模型目录搬进 GGUF；面板显示 mods/flm 而实际是 Mods/FLM），
 * 并让路径迁移/下载/扫描难以一起推理。所有模块统一从这里取目录，不再各自拼字面量。
 *
 * 约定：
 *   - 所有 `*Dir(dataRoot)` / `*File(dataRoot)` 都是纯函数（不建目录、不读写盘）；
 *   - 统一使用 Windows 线上真实大小写：`Mods` / `GGUF` / `FLM` / `ONNX` / `Strata` / `OGA` / `runtimes` / `frameworks` / `.cache`；
 *   - 遗留旧布局（旧的 `Mods/llamacpp`、`runtimes/Strata/Strata-data`、`<dataRoot>/models` 等）
 *     只在明确命名的 `legacy*` / `*ScanDirs` 辅助里出现，供迁移/读兼容使用，不用于新写入与展示。
 *
 * 通道分工：
 *   - 更新（update）：`runtimesDir` / `frameworksDir` / `frameworkUpdatesStateFile` / `strataCacheDir`
 *   - 安装（install）：`runtimeDir` / `strataInstallRoot` / `ogaRoot` / `ogaDownloadsDir` / `modsFormatDir`
 *   - 存储（storage）：`modsDir` / `cacheDir` / `logsDir` / `mailboxDir` / `trashDir` / `kvCacheDir`
 *   - 展示（display）：`displayPath` 与上述规范目录；API/提示文字只展示这些路径
 */
import path from 'node:path'

/** 数据根下的固定目录名（规范大小写） */
export const DIR_NAMES = Object.freeze({
  mods: 'Mods',
  runtimes: 'runtimes',
  frameworks: 'frameworks',
  cache: '.cache',
  logs: 'logs',
  mailbox: 'mailbox',
  trash: 'trash',
  flmLinkHome: 'flm-home',
  oga: 'oga',
})

export const MODS_DIRNAME = DIR_NAMES.mods
/**
 * Mods 下保留的格式目录。
 * 1.9.131 之后加入 OGA：OGA 模型包（genai_config.json）放进 `Mods/OGA`，
 * 迁移器 `migrateModsLayout` / 扫描器 / tidy 都要把它当格式容器跳过，不能再搬进 GGUF。
 */
export const MODS_FORMAT_DIRS = Object.freeze(['GGUF', 'FLM', 'ONNX', 'Strata', 'OGA'])
/** Mods 下非 LLM 通用扫描/迁移的保留子目录（小写匹配） */
export const MODS_RESERVED_SUBDIRS = Object.freeze(['tts', 'asr', 'runtimes', 'image', 'video'])

/** 运行时 id → 固定目录名（一个框架一个文件夹；见 runtimes.mjs 历史注释） */
export const RUNTIME_DIR_NAMES = Object.freeze({
  'llamacpp-cuda': 'llama-cuda',
  'llamacpp-rocm': 'llama-rocm',
  'llamacpp-vulkan': 'llama-vulkan',
  'sd-cpp-cuda': 'sd-cuda',
  'sd-cpp-vulkan': 'sd-vulkan',
  'sd-cpp-rocm': 'sd-rocm',
  'sd-cpp-cpu': 'sd-cpu',
})

/** 旧布局兼容目录名（只读/迁移，不再新建） */
export const LEGACY_NAMES = Object.freeze({
  llamacppMods: 'llamacpp',
  strataData: 'Strata-data',
  localOgaModels: 'models',
})

export function dataPath(dataRoot, ...parts) {
  return path.join(String(dataRoot == null ? '' : dataRoot), ...parts)
}

/* ------------------------------------------------ Mods / 模型存储 */

export function modsDir(dataRoot) {
  return dataPath(dataRoot, MODS_DIRNAME)
}

/** 规范格式目录：GGUF / FLM / ONNX / Strata / OGA（大小写不敏感匹配后返回规范拼写） */
export function modsFormatDir(dataRoot, format) {
  const raw = String(format == null ? '' : format).trim()
  const canonical = MODS_FORMAT_DIRS.find((f) => f.toLowerCase() === raw.toLowerCase()) || raw
  return path.join(modsDir(dataRoot), canonical)
}

export function modsFormatSubdir(dataRoot, format, ...parts) {
  return path.join(modsFormatDir(dataRoot, format), ...parts)
}

export function ggufDir(dataRoot) { return modsFormatDir(dataRoot, 'GGUF') }
export function flmModelsDir(dataRoot) { return modsFormatDir(dataRoot, 'FLM') }
export function onnxModelsDir(dataRoot) { return modsFormatDir(dataRoot, 'ONNX') }
export function strataModsDir(dataRoot) { return modsFormatDir(dataRoot, 'Strata') }
export function strataModelsDir(dataRoot) { return modsFormatSubdir(dataRoot, 'Strata', 'models') }
export function ogaModelsDir(dataRoot) { return modsFormatDir(dataRoot, 'OGA') }

/** 旧布局：Mods 根下的散装模型文件夹（只在扫描兼容时读） */
export function legacyLlamacppModsDir(dataRoot) { return path.join(modsDir(dataRoot), LEGACY_NAMES.llamacppMods) }
/** 旧版 FLM 可执行文件可能放在数据根下 flm/ 或 bin/（只供 flmCandidates 兼容探测） */
export function legacyFlmDataDirs(dataRoot) {
  return [dataPath(dataRoot, 'flm'), dataPath(dataRoot, 'bin')]
}

/* ------------------------------------------------------- 运行时更新/安装 */

export function runtimesDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.runtimes) }

export function runtimeDirName(id) {
  const key = String(id == null ? '' : id)
  return Object.hasOwn(RUNTIME_DIR_NAMES, key) ? RUNTIME_DIR_NAMES[key] : key
}

/** `<runtimeRoot>/llama-cuda`；第一个参数是 runtimes 根（如 runtimesDir(dataRoot)） */
export function runtimeDir(runtimeRoot, id) {
  return path.join(String(runtimeRoot == null ? '' : runtimeRoot), runtimeDirName(id))
}

/** `<dataRoot>/runtimes/<固定目录>` */
export function managedRuntimeDir(dataRoot, id) {
  return runtimeDir(runtimesDir(dataRoot), id)
}

/* ------------------------------------------------------------ 框架更新/安装 */

export function frameworksDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.frameworks) }
export function frameworkInstallDir(dataRoot, folderName) {
  return path.join(frameworksDir(dataRoot), String(folderName == null ? '' : folderName))
}
export function flmFrameworkInstallDir(dataRoot, version) {
  return frameworkInstallDir(dataRoot, 'flm-' + String(version == null ? '' : version))
}
/** 框架更新进度/错误状态文件（更新通道） */
export function frameworkUpdatesStateFile(dataRoot) {
  return dataPath(dataRoot, 'framework-updates.json')
}
/** llama.cpp router 的模型 INI（启动/展示/路由共用这一份） */
export function routerPresetFile(dataRoot) {
  return dataPath(dataRoot, 'router-models.ini')
}

/* --------------------------------------------------------------- Strata */

/** Strata Terminal 安装根（更新/安装/探测/探测缓存共用） */
export function strataInstallRoot(dataRoot) { return path.join(runtimesDir(dataRoot), 'Strata') }
export function strataTerminalDir(dataRoot) { return path.join(strataInstallRoot(dataRoot), 'terminal') }
export function strataComponentsDir(dataRoot) { return path.join(strataInstallRoot(dataRoot), 'components') }
export function strataCacheDir(dataRoot) { return path.join(cacheDir(dataRoot), 'strata') }
/** 旧布局：Strata 自带数据根在 runtimes/Strata/Strata-data；只用于迁移与兼容扫描 */
export function legacyStrataDataDir(dataRoot) {
  return path.join(strataInstallRoot(dataRoot), LEGACY_NAMES.strataData)
}
export function legacyStrataModelsDir(dataRoot) {
  return path.join(legacyStrataDataDir(dataRoot), 'models')
}
/** 旧布局：%LOCALAPPDATA%\Strata\Strata-data\models（仅环境探测兼容） */
export function legacyLocalStrataModelsDir(localAppData) {
  return path.join(String(localAppData == null ? '' : localAppData), 'Strata', LEGACY_NAMES.strataData, 'models')
}

/* ----------------------------------------------------------------- OGA */

/** OGA 环境根（venv / 下载 / python / 安装缓存）；与 ogaRoot 旧导出保持同值 */
export function ogaRoot(dataRoot) {
  return path.resolve(String(dataRoot == null ? '' : dataRoot), DIR_NAMES.oga)
}
export function ogaSubdir(ogaRootDir, ...parts) {
  return path.join(String(ogaRootDir == null ? '' : ogaRootDir), ...parts)
}
export function ogaDownloadsDir(dataRoot) { return ogaSubdir(ogaRoot(dataRoot), 'downloads') }
export function ogaVenvDir(dataRoot) { return ogaSubdir(ogaRoot(dataRoot), 'venv') }
export function ogaPythonDir(dataRoot) { return ogaSubdir(ogaRoot(dataRoot), 'python312') }

/**
 * OGA 模型包的扫描起点：规范位置 `Mods/OGA` 优先，其后保留旧版 oga/models 与 <dataRoot>/models 兼容读取。
 * 展示/人工放置提示只用 `ogaModelsDir(dataRoot)`（规范位置）。
 */
export function ogaModelScanDirs(dataRoot, ogaRootDir) {
  const out = []
  if (dataRoot) {
    out.push(ogaModelsDir(dataRoot))
    if (ogaRootDir) out.push(path.join(String(ogaRootDir), LEGACY_NAMES.localOgaModels))
    out.push(path.join(String(dataRoot), 'models'))
  } else if (ogaRootDir) {
    out.push(path.join(String(ogaRootDir), LEGACY_NAMES.localOgaModels))
  }
  return [...new Set(out)]
}

/* ------------------------------------------------------------ 缓存/日志/邮箱/回收站 */

export function cacheDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.cache) }
export function cacheFile(dataRoot, ...parts) { return path.join(cacheDir(dataRoot), ...parts) }
export function hardwareCacheFile(dataRoot) { return cacheFile(dataRoot, 'hardware.json') }
export function devicesCacheFile(dataRoot) { return cacheFile(dataRoot, 'devices.json') }
export function kvCacheDir(dataRoot) { return cacheFile(dataRoot, 'kv') }
export function logsDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.logs) }
export function logFile(dataRoot) { return path.join(logsDir(dataRoot), 'dsh-npu.log') }
export function mailboxDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.mailbox) }
export function trashDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.trash) }
/** FLM 目录联接的插件侧 home（`<dataRoot>/flm-home`，models 联到 Mods/FLM） */
export function flmLinkHomeDir(dataRoot) { return dataPath(dataRoot, DIR_NAMES.flmLinkHome) }

/* --------------------------------------------------- 启动参数文件 / 展示辅助 */

export function startupArgsFile(dataRoot) {
  return dataPath(dataRoot, DIR_NAMES.frameworks, 'startup-args.json')
}

/**
 * 展示用相对路径：把数据根内的绝对路径显示成 `<dataRoot>/...` 风格仍由调用方决定；
 * 这里提供稳定的 POSIX 斜杠显示，避免同一路径在不同日志/面板里混用 `\` 和 `/`。
 */
export function displayPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/')
}

export default Object.freeze({
  DIR_NAMES, MODS_DIRNAME, MODS_FORMAT_DIRS, RUNTIME_DIR_NAMES, LEGACY_NAMES,
  dataPath, modsDir, modsFormatDir, modsFormatSubdir, ggufDir, flmModelsDir, onnxModelsDir,
  strataModsDir, strataModelsDir, ogaModelsDir, legacyLlamacppModsDir, runtimesDir,
  legacyFlmDataDirs,
  runtimeDirName, runtimeDir, managedRuntimeDir, frameworksDir, frameworkInstallDir,
  flmFrameworkInstallDir, frameworkUpdatesStateFile, routerPresetFile, strataInstallRoot,
  strataTerminalDir, strataComponentsDir, strataCacheDir, legacyStrataDataDir, legacyStrataModelsDir,
  legacyLocalStrataModelsDir, ogaRoot, ogaSubdir, ogaDownloadsDir, ogaVenvDir, ogaPythonDir,
  ogaModelScanDirs, cacheDir, cacheFile, hardwareCacheFile, devicesCacheFile, kvCacheDir,
  logsDir, logFile, mailboxDir, trashDir, flmLinkHomeDir, startupArgsFile, displayPath,
})
