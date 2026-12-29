/**
 * 全模态极简编排器（下载 → 添加 → 启动）。
 *
 * 把「选运行框架、装缺失运行时、探测最佳底层参数（-ngl / --n-cpu-moe / flash-attn / q8_0 KV）」
 * 全部收口到后台自动完成，前端只需要让用户选择关键体验参数（上下文大小 / 采样步数 / 分辨率 / 语速）。
 */
import path from 'node:path'
import { planMoeOffload, planDenseOffload } from './moe-plan.mjs'
import { DIFFUSION_ARCH_RE } from './gguf-meta.mjs'

const VALID_MODALITIES = new Set(['llm', 'vision', 'tts', 'image', 'video'])
const VALID_COMPUTE_BASES = new Set(['vulkan', 'cuda', 'rocm'])

const gpuIsNvidia = (g) => /nvidia|tesla|rtx|gtx|quadro/i.test(`${(g && g.vendor) || ''} ${(g && g.name) || ''}`)
const gpuIsAmd = (g) => /amd|radeon|instinct|firepro/i.test(`${(g && g.vendor) || ''} ${(g && g.name) || ''}`)

/**
 * 根据本机物理显卡探测结果返回可选的计算基底列表：
 *   - 纯 AMD → ['vulkan', 'rocm']
 *   - 纯 NVIDIA → ['cuda', 'vulkan']
 *   - 混插多卡（NVIDIA + AMD）→ ['vulkan', 'cuda', 'rocm']
 *   - 其它（核显 / Intel / 未探测到独显）→ ['vulkan']
 */
export function availableComputeBases(hardware = {}) {
  const gpus = Array.isArray(hardware)
    ? hardware.filter((g) => g && !g.virtual)
    : (Array.isArray(hardware && hardware.gpus) ? hardware.gpus.filter((g) => g && !g.virtual) : [])
  const hasNv = gpus.some(gpuIsNvidia)
  const hasAmd = gpus.some(gpuIsAmd)
  if (hasNv && hasAmd) return ['vulkan', 'cuda', 'rocm']
  if (hasNv) return ['cuda', 'vulkan']
  if (hasAmd) return ['vulkan', 'rocm']
  return ['vulkan']
}

function gpuMatchesEnumEntry(gpu, entry) {
  const gName = String((gpu && gpu.name) || '').toLowerCase()
  const eText = String(entry || '').toLowerCase()
  if (!gName || !eText) return false
  if (eText.includes(gName)) return true
  const tokens = gName
    .replace(/nvidia|amd|intel|radeon|geforce|corporation|inc\.?|graphics/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)
  if (!tokens.length) {
    if (gpuIsNvidia(gpu) && /nvidia|tesla|rtx|gtx|quadro/.test(eText)) return true
    if (gpuIsAmd(gpu) && /amd|radeon|instinct/.test(eText)) return true
    return false
  }
  return tokens.every((t) => eText.includes(t))
}

/**
 * 校验单张物理显卡在指定计算基底下的排他兼容性与枚举状态。
 */
export function evaluateGpuCompatibility(gpu, computeBase, deviceInventory = {}) {
  const base = String(computeBase || '').trim().toLowerCase()
  if (!VALID_COMPUTE_BASES.has(base)) {
    return { compatible: true, tone: 'ok', badge: '', reason: '' }
  }
  const invKey = `llamacpp-${base}`
  let devs = null
  if (deviceInventory && typeof deviceInventory === 'object') {
    if (Array.isArray(deviceInventory.inventory)) {
      const hit = deviceInventory.inventory.find((x) => x && x.backend === invKey)
      if (hit && Array.isArray(hit.devices)) devs = hit.devices
    } else if (deviceInventory[invKey] && Array.isArray(deviceInventory[invKey].devices)) {
      devs = deviceInventory[invKey].devices
    }
  }
  const isNv = gpuIsNvidia(gpu)
  const isAmd = gpuIsAmd(gpu)

  if (base === 'cuda') {
    if (!isNv) {
      return { compatible: false, tone: 'warn', badge: '无法调用 CUDA', reason: '非 NVIDIA 显卡不支持 CUDA 计算基底' }
    }
    if (devs && devs.length > 0 && !devs.some((d) => gpuMatchesEnumEntry(gpu, d))) {
      return { compatible: false, tone: 'warn', badge: '无 CUDA 枚举', reason: 'CUDA 运行时未枚举到该显卡' }
    }
    return { compatible: true, tone: 'ok', badge: 'CUDA 可用', reason: '' }
  }

  if (base === 'rocm') {
    if (!isAmd) {
      return { compatible: false, tone: 'warn', badge: '无法调用 ROCm', reason: '非 AMD 显卡不支持 ROCm 计算基底' }
    }
    if (devs && devs.length > 0 && !devs.some((d) => gpuMatchesEnumEntry(gpu, d))) {
      return { compatible: false, tone: 'warn', badge: '无 ROCm 枚举', reason: 'ROCm 运行时未枚举到该显卡' }
    }
    return { compatible: true, tone: 'ok', badge: 'ROCm 可用', reason: '' }
  }

  // vulkan：TCC 数据中心模式必然无 Vulkan；否则需实际存在于 Vulkan 枚举（llama-server 或系统 vulkaninfo）中
  if (String((gpu && gpu.driverModel) || '').toUpperCase() === 'TCC') {
    return {
      compatible: false,
      tone: 'warn',
      badge: '无 Vulkan 枚举',
      reason: '当前为 TCC 数据中心驱动模式，不暴露 Vulkan 枚举（更换含 Vulkan 的驱动/切 WDDM 后可用）',
    }
  }
  const vkDevs = (devs && devs.length > 0)
    ? devs
    : (deviceInventory && Array.isArray(deviceInventory.vulkanDevices) && deviceInventory.vulkanDevices.length > 0
      ? deviceInventory.vulkanDevices
      : null)
  if (vkDevs && vkDevs.length > 0 && !vkDevs.some((d) => gpuMatchesEnumEntry(gpu, d))) {
    return {
      compatible: false,
      tone: 'warn',
      badge: '无 Vulkan 枚举',
      reason: '当前驱动未暴露 Vulkan 枚举（数据中心驱动需更换含 Vulkan 的驱动）',
    }
  }
  return { compatible: true, tone: 'ok', badge: 'Vulkan 可用', reason: '' }
}

/** 根据模型元数据 / GGUF 架构 / 后端标签 / 路径识别模态 */
export function detectModelModality(modelInfo = {}) {
  const explicit = String(modelInfo.modality || '').trim().toLowerCase()
  if (VALID_MODALITIES.has(explicit)) return explicit

  const backend = String(modelInfo.backend || modelInfo.modelBackend || '').trim().toLowerCase()
  const modelPath = String(modelInfo.model || modelInfo.path || modelInfo.file || '').replace(/\\/g, '/').toLowerCase()
  const name = String(modelInfo.name || modelInfo.label || modelInfo.model || '').toLowerCase()
  const role = String(modelInfo.role || '').trim().toLowerCase()
  const ggufArch = String(modelInfo.ggufArch || (modelInfo.ggufMeta && modelInfo.ggufMeta.architecture) || '').trim().toLowerCase()

  if (ggufArch && DIFFUSION_ARCH_RE.test(ggufArch)) {
    return /^(wan|hunyuan_video|ltxv|cogvideo)/i.test(ggufArch) ? 'video' : 'image'
  }
  if (backend === 'onnx-tts' || backend === 'tts' || modelPath.includes('/mods/tts/') || role === 'tts') return 'tts'
  if (backend === 'sd-image' || modelPath.includes('/mods/image/')) return 'image'
  if (backend === 'sd-video' || modelPath.includes('/mods/video/')) return 'video'
  if (role === 'vision' || !!modelInfo.mmproj || /\b(vl|vision|omni|llava)\b|qwen2\.5-vl|qwen3-vl/i.test(name)) return 'vision'
  return 'llm'
}

/** 依据模态、模型来源、本机硬件、锁定计算基底与已安装状态自动挑选最优框架 */
export function selectOptimalBackend({ modality, modelBackend = '', modelPath = '', ggufArch = '', hardware = {}, installed = {}, computeBase = '' } = {}) {
  const mod = detectModelModality({ modality, modelBackend, model: modelPath, ggufArch })
  const mb = String(modelBackend || '').trim().toLowerCase()
  const normPath = String(modelPath || '').replace(/\\/g, '/').toLowerCase()
  const looksStrata = mb.startsWith('strata') || normPath.includes('/mods/strata/') || normPath.endsWith('.strata')
  const gpus = Array.isArray(hardware && hardware.gpus) ? hardware.gpus.filter((g) => g && !g.virtual) : []
  const hasNvidia = gpus.some(gpuIsNvidia)
  const hasAmd = gpus.some(gpuIsAmd)
  const hasNpu = !!(hardware && hardware.npu && hardware.npu.present)
  const lockedBase = VALID_COMPUTE_BASES.has(String(computeBase || '').trim().toLowerCase())
    ? String(computeBase).trim().toLowerCase()
    : ''

  const llamaBackends = Array.isArray(installed.llamaBackends) ? installed.llamaBackends : []
  const strataInstalled = installed.strataInstalled === true
  const sdAvailable = installed.sdAvailable === true
  const ttsAvailable = installed.ttsAvailable === true

  if (mod === 'tts') {
    return {
      modality: 'tts',
      backend: 'onnx-tts',
      variant: 'onnx-tts',
      label: 'ONNX TTS · DirectML/CPU',
      installer: 'tts',
      needsInstall: !ttsAvailable,
      reason: ttsAvailable ? '已检测到内置 ONNX TTS 运行时' : '将自动安装内置 ONNX TTS 运行时',
    }
  }

  if (mod === 'image' || mod === 'video') {
    const base = lockedBase || (hasNvidia ? 'cuda' : 'vulkan')
    const variant = `sd-cpp-${base}`
    const baseLabel = base === 'cuda' ? 'CUDA' : (base === 'rocm' ? 'ROCm' : 'Vulkan')
    return {
      modality: mod,
      backend: 'sd-cpp',
      variant,
      label: `stable-diffusion.cpp · ${baseLabel}`,
      installer: 'sd',
      needsInstall: !sdAvailable,
      reason: sdAvailable
        ? `已检测到本地 stable-diffusion.cpp 运行时${lockedBase ? `（已锁定基底 ${baseLabel}）` : ''}`
        : `将自动安装 ${variant}${lockedBase ? `（严格遵循已锁定基底 ${baseLabel}）` : `（${hasNvidia ? '检测到 NVIDIA 显卡' : '通用 GPU 加速'}）`}`,
    }
  }

  if (looksStrata) {
    const backend = lockedBase === 'cuda'
      ? 'strata-cuda'
      : lockedBase === 'rocm'
        ? 'strata-hip'
        : lockedBase === 'vulkan'
          ? 'strata-hip'
          : (hasNvidia ? 'strata-cuda' : (hasAmd ? 'strata-hip' : 'strata-sycl'))
    return {
      modality: mod,
      backend,
      variant: backend,
      label: `Strata · ${backend.replace('strata-', '').toUpperCase()}`,
      installer: 'strata',
      needsInstall: lockedBase === 'vulkan' ? false : !strataInstalled,
      reason: lockedBase === 'vulkan'
        ? '当前锁定 Vulkan 基底：不自动跨基底下载 CUDA/ROCm 版 Strata'
        : (strataInstalled
          ? '已检测到本地 Strata 运行时'
          : `将自动安装 Strata（${backend.replace('strata-', '').toUpperCase()}）`),
    }
  }

  if (mb === 'flm') {
    return {
      modality: mod,
      backend: 'flm',
      variant: 'flm',
      label: 'FLM · NPU',
      installer: 'flm',
      needsInstall: false,
      reason: hasNpu ? '检测到 AMD NPU，使用 FLM 原生加速' : '沿用 FLM NPU 后端',
    }
  }

  if (mb === 'amd-hybrid') {
    return {
      modality: mod,
      backend: 'amd-hybrid',
      variant: 'amd-hybrid',
      label: 'ONNX · AMD OGA 混合',
      installer: 'oga',
      needsInstall: false,
      reason: '使用 AMD OGA 混合推理后端',
    }
  }

  // 默认 GGUF / llama.cpp：若已锁定计算基底，严格只选该基底，绝不跨基底错下
  const labelMap = {
    'llamacpp-cuda': 'llama.cpp · CUDA',
    'llamacpp-rocm': 'llama.cpp · ROCm',
    'llamacpp-vulkan': 'llama.cpp · Vulkan',
  }
  if (lockedBase) {
    const chosen = `llamacpp-${lockedBase}`
    const isInstalled = llamaBackends.includes(chosen)
    return {
      modality: mod,
      backend: chosen,
      variant: chosen,
      label: labelMap[chosen] || chosen,
      installer: 'llamacpp',
      needsInstall: !isInstalled,
      reason: isInstalled
        ? `使用已锁定的 ${labelMap[chosen] || chosen}`
        : `严格遵循已锁定基底，将自动安装 ${labelMap[chosen] || chosen}`,
    }
  }
  const preferredOrder = hasNvidia
    ? ['llamacpp-cuda', 'llamacpp-vulkan', 'llamacpp-rocm']
    : hasAmd
      ? ['llamacpp-rocm', 'llamacpp-vulkan', 'llamacpp-cuda']
      : ['llamacpp-vulkan', 'llamacpp-cuda', 'llamacpp-rocm']
  const installedPick = preferredOrder.find((b) => llamaBackends.includes(b))
  const chosen = installedPick || preferredOrder[0]
  return {
    modality: mod,
    backend: chosen,
    variant: chosen,
    label: labelMap[chosen] || chosen,
    installer: 'llamacpp',
    needsInstall: !installedPick,
    reason: installedPick
      ? `优先复用已安装的 ${labelMap[chosen] || chosen}`
      : `将自动安装 ${labelMap[chosen] || chosen}（${hasNvidia ? 'NVIDIA 显卡' : hasAmd ? 'AMD 显卡' : '通用 Vulkan'}）`,
  }
}

/**
 * 探测模型的特殊独立选项（这些不由自动调优越权决定，而是按需弹出给用户显式选择）。
 */
export function detectSpecialOptions({
  modality = 'llm',
  modelPath = '',
  modelName = '',
  ggufMeta = null,
  breakdown = null,
  siblingMtp = '',
  siblingMmproj = '',
} = {}) {
  if (modality === 'tts' || modality === 'image' || modality === 'video') return []
  const out = []
  const arch = String((ggufMeta && ggufMeta.architecture) || '').toLowerCase()
  const label = `${modelName || ''} ${modelPath || ''} ${arch}`
  const cpuOnlyMB = Number(breakdown && breakdown.cpuOnlyMB) || 0
  const hasSpecialTables = cpuOnlyMB > 0 || /\b(qwen4|gemma4|ple|ngm|ngram)\b/i.test(label)

  if (hasSpecialTables) {
    out.push({
      key: 'tablePlacement',
      label: 'NGM / PLE 特殊表存放位置',
      defaultValue: 'ram',
      sizeMB: cpuOnlyMB,
      options: [
        { value: 'ram', label: '内存 RAM（推荐，省显存）' },
        { value: 'vram', label: '显存 VRAM（最快，占大显存）' },
        { value: 'disk', label: '硬盘按需映射 SSD/mmap（省内存）' },
      ],
    })
  }
  if (siblingMtp) {
    out.push({
      key: 'enableMtp',
      label: 'MTP 投机解码草稿',
      defaultValue: true,
      fileName: path.basename(String(siblingMtp)),
      filePath: String(siblingMtp),
    })
  }
  if (siblingMmproj) {
    out.push({
      key: 'enableMmproj',
      label: '多模态视觉投影（mmproj）',
      defaultValue: true,
      fileName: path.basename(String(siblingMmproj)),
      filePath: String(siblingMmproj),
    })
  }
  return out
}

/**
 * 根据显式指定的后端 id 重算安装元数据（needsInstall / installer / variant / label），
 * 避免用户覆盖 req.backend 时复用旧 plan 的过期字段。
 */
export function buildPlanForBackend(backend, modality, installed = {}, basePlan = null) {
  const b = String(backend || '').trim().toLowerCase()
  const mod = modality || (basePlan && basePlan.modality) || 'llm'
  const llamaBackends = Array.isArray(installed.llamaBackends) ? installed.llamaBackends : []
  const strataInstalled = installed.strataInstalled === true
  const sdAvailable = installed.sdAvailable === true
  const ttsAvailable = installed.ttsAvailable === true
  const labelMap = {
    'llamacpp-cuda': 'llama.cpp · CUDA',
    'llamacpp-rocm': 'llama.cpp · ROCm',
    'llamacpp-vulkan': 'llama.cpp · Vulkan',
  }
  if (b === 'onnx-tts') {
    return { modality: mod, backend: 'onnx-tts', variant: 'onnx-tts', label: 'ONNX TTS · DirectML/CPU', installer: 'tts', needsInstall: !ttsAvailable, reason: '用户指定 ONNX TTS' }
  }
  if (b === 'sd-cpp') {
    return {
      modality: mod,
      backend: 'sd-cpp',
      variant: (basePlan && basePlan.variant) || 'sd-cpp-vulkan',
      label: (basePlan && basePlan.label) || 'stable-diffusion.cpp',
      installer: 'sd',
      needsInstall: !sdAvailable,
      reason: '用户指定 stable-diffusion.cpp',
    }
  }
  if (b.startsWith('strata')) {
    return {
      modality: mod,
      backend: b,
      variant: b,
      label: `Strata · ${b.replace('strata-', '').toUpperCase()}`,
      installer: 'strata',
      needsInstall: !strataInstalled,
      reason: `用户指定 ${b}`,
    }
  }
  if (b === 'flm') {
    return { modality: mod, backend: 'flm', variant: 'flm', label: 'FLM · NPU', installer: 'flm', needsInstall: false, reason: '用户指定 FLM' }
  }
  if (b === 'amd-hybrid') {
    return { modality: mod, backend: 'amd-hybrid', variant: 'amd-hybrid', label: 'ONNX · AMD OGA 混合', installer: 'oga', needsInstall: false, reason: '用户指定 AMD OGA' }
  }
  if (b.startsWith('llamacpp-')) {
    return {
      modality: mod,
      backend: b,
      variant: b,
      label: labelMap[b] || b,
      installer: 'llamacpp',
      needsInstall: !llamaBackends.includes(b),
      reason: `用户指定 ${labelMap[b] || b}`,
    }
  }
  return basePlan ? { ...basePlan, backend: b } : { modality: mod, backend: b, variant: b, label: b, installer: '', needsInstall: false, reason: '' }
}

/** 自动探测最佳运行参数（只负责通用参数，不越权改写特殊独立选项） */
export function computeSmartDefaults({
  modality = 'llm',
  modelName = '',
  modelSizeMB = 0,
  ggufMeta = null,
  breakdown = null,
  extraMB = 0,
  tablePlacement = 'ram',
  contextWindow: requestedCtx = null,
  freeVramMB = 0,
  totalVramMB = 0,
  freeRamMB = 0,
} = {}) {
  const mod = detectModelModality({ modality, name: modelName })
  const nameLower = String(modelName || '').toLowerCase()
  const vramFree = Math.max(0, Number(freeVramMB) || 0)
  const vramTotal = Math.max(0, Number(totalVramMB) || 0)
  const sizeMB = Math.max(0, Number(modelSizeMB) || 0)

  if (mod === 'image') {
    const isFast = /turbo|lightning|lcm|hyper|distill/i.test(nameLower)
    const steps = isFast ? 8 : 20
    const size = vramTotal > 0 && vramTotal < 8192 ? '768x768' : '1024x1024'
    return {
      modality: 'image',
      steps,
      stepOptions: [4, 8, 12, 20, 30],
      size,
      sizeOptions: ['512x512', '768x768', '1024x1024', '1280x720'],
      summary: `${isFast ? '检测到快速/蒸馏模型，' : ''}推荐 ${steps} 步 · ${size}`,
    }
  }

  if (mod === 'video') {
    const steps = vramTotal >= 16384 ? 20 : 12
    return {
      modality: 'video',
      steps,
      stepOptions: [8, 12, 20, 30],
      fps: 16,
      durationSec: 4,
      summary: `根据显存容量推荐 ${steps} 步`,
    }
  }

  if (mod === 'tts') {
    return {
      modality: 'tts',
      speed: 1.0,
      speedOptions: [0.85, 1.0, 1.15, 1.3],
      summary: '推荐默认语速 1.0x（热层繁忙时自动降级温层 CPU）',
    }
  }

  // LLM / Vision
  const refVram = vramFree > 0 ? vramFree : vramTotal
  const rawCpuOnlyMB = Number(breakdown && breakdown.cpuOnlyMB) || 0
  const effectiveCpuOnlyMB = tablePlacement === 'vram' ? 0 : rawCpuOnlyMB
  const effectiveExtraMB = Math.max(0, Number(extraMB) || 0)
  const effectiveSizeMB = Math.max(0, sizeMB - effectiveCpuOnlyMB) + effectiveExtraMB
  const headroomMB = refVram > 0 ? (refVram - effectiveSizeMB) : 4096
  const autoCtx = headroomMB >= 8192
    ? 32768
    : headroomMB >= 4096
      ? 16384
      : headroomMB >= 1536
        ? 8192
        : 4096
  const reqCtxNum = Number(requestedCtx)
  const contextWindow = (Number.isFinite(reqCtxNum) && reqCtxNum >= 512)
    ? Math.round(reqCtxNum)
    : autoCtx

  const preset = {}
  const notes = []
  if (vramTotal > 0) {
    preset['flash-attn'] = 'on'
    notes.push('Flash Attention')
  }
  if (refVram > 0 && headroomMB < 3072) {
    preset['cache-type-k'] = 'q8_0'
    preset['cache-type-v'] = 'q8_0'
    notes.push('KV Cache q8_0 省显存')
  }

  const meta = ggufMeta && typeof ggufMeta === 'object' ? ggufMeta : null
  const expertCount = Number(meta && (meta.expertCount ?? meta.expert_count)) || 0
  const blockCount = Number(meta && (meta.blockCount ?? meta.block_count)) || 0
  const effBreakdown = breakdown
    ? (tablePlacement === 'vram'
      ? { ...breakdown, denseMB: breakdown.denseMB + rawCpuOnlyMB, cpuOnlyMB: 0 }
      : breakdown)
    : null
  if (expertCount > 1 && sizeMB > 0 && vramFree > 0 && blockCount > 0) {
    const moe = planMoeOffload({
      modelMB: sizeMB,
      blockCount,
      expertCount,
      freeMB: vramFree,
      totalMB: vramTotal || vramFree,
      contextWindow,
      extraMB: effectiveExtraMB,
      ...(effBreakdown ? { expertMB: effBreakdown.expertMB, denseMB: effBreakdown.denseMB, cpuOnlyMB: effBreakdown.cpuOnlyMB } : {}),
    })
    if (moe.cpuMoe) {
      preset['cpu-moe'] = 'true'
      notes.push('全部专家卸载 CPU')
    } else if (moe.nCpuMoe > 0) {
      preset['n-cpu-moe'] = String(moe.nCpuMoe)
      notes.push(`前 ${moe.nCpuMoe} 层专家卸载 CPU`)
    }
  } else if (sizeMB > 0 && vramFree > 0 && blockCount > 0) {
    const dense = planDenseOffload({
      modelMB: sizeMB,
      cpuOnlyMB: effectiveCpuOnlyMB,
      blockCount,
      freeMB: vramFree,
      totalMB: vramTotal || vramFree,
      contextWindow,
      extraMB: effectiveExtraMB,
      warmBudgetMB: Math.max(0, Number(freeRamMB) || 0),
    })
    if (dense.gpuLayers != null) {
      preset['n-gpu-layers'] = String(dense.gpuLayers)
      notes.push(`自动分层 -ngl ${dense.gpuLayers}`)
    }
  }

  const maxOptCtx = Number(meta && meta.contextLength) > 131072 ? Number(meta.contextLength) : 131072
  const contextOptions = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576].filter((v) => v <= maxOptCtx)
  return {
    modality: mod,
    contextWindow,
    contextOptions,
    preset,
    summary: `推荐上下文 ${Math.round(contextWindow / 1024)}K${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
  }
}

/**
 * 全模态后台自动编排器：
 *   prepareAndStart() 串行完成：识别模态 → 自动选框架 → 装缺失运行时 → 探测最优参数 → 加入工作台 → 预热启动。
 */
export function createOmniAutopilot(deps = {}) {
  const getHardware = typeof deps.getHardware === 'function' ? deps.getHardware : () => ({})
  const getInstalled = typeof deps.getInstalled === 'function' ? deps.getInstalled : () => ({})
  const getComputeBase = typeof deps.getComputeBase === 'function' ? deps.getComputeBase : () => ''
  const getMemoryBudget = typeof deps.getMemoryBudget === 'function' ? deps.getMemoryBudget : () => ({})
  const readModelMeta = typeof deps.readModelMeta === 'function' ? deps.readModelMeta : async () => null
  const installFramework = typeof deps.installFramework === 'function' ? deps.installFramework : async () => ({ ok: true })
  const applyModelConfig = typeof deps.applyModelConfig === 'function' ? deps.applyModelConfig : async () => ({ ok: true })
  const startModel = typeof deps.startModel === 'function' ? deps.startModel : async () => ({ ok: true })
  const log = typeof deps.log === 'function' ? deps.log : () => {}

  let state = {
    running: false,
    state: 'idle',
    phase: 'idle',
    phaseLabel: '',
    percent: null,
    model: '',
    modality: '',
    backend: '',
    installedFramework: false,
    defaults: null,
    error: '',
    updatedAt: 0,
  }

  function setState(patch) {
    state = { ...state, ...patch, updatedAt: Date.now() }
  }

  function status() {
    return { ...state }
  }

  async function recommend(req = {}) {
    const model = String(req.model || '').trim()
    const modelBackend = String(req.modelBackend || req.backend || '').trim()
    const meta = model ? await readModelMeta({ model, backend: modelBackend }).catch(() => null) : null
    const resolvedPath = (meta && meta.absPath) || model
    const ggufMeta = (meta && meta.ggufMeta) || null
    const ggufArch = (ggufMeta && ggufMeta.architecture) || ''
    const modality = detectModelModality({
      modality: req.modality,
      backend: modelBackend,
      model: resolvedPath,
      name: req.modelLabel || model,
      role: req.role,
      mmproj: req.mmproj || (meta && meta.siblingMmproj) || '',
      ggufArch,
    })
    const hardware = await getHardware()
    const installed = await getInstalled()
    const computeBase = String(req.computeBase || getComputeBase() || '').trim().toLowerCase()
    const autoPlan = selectOptimalBackend({ modality, modelBackend, modelPath: resolvedPath, ggufArch, hardware, installed, computeBase })
    const reqBe = String(req.backend || '').trim()
    const plan = (reqBe && reqBe !== autoPlan.backend)
      ? buildPlanForBackend(reqBe, modality, installed, autoPlan)
      : autoPlan
    const mem = await getMemoryBudget({ modality, backend: plan.backend, hardware, req })
    const specialOptions = detectSpecialOptions({
      modality,
      modelPath: resolvedPath,
      modelName: req.modelLabel || model,
      ggufMeta,
      breakdown: (meta && meta.breakdown) || null,
      siblingMtp: (meta && meta.siblingMtp) || '',
      siblingMmproj: (meta && meta.siblingMmproj) || '',
    })
    const tablePlacement = /^(vram|ram|disk)$/.test(String(req.tablePlacement || '').trim().toLowerCase())
      ? String(req.tablePlacement).trim().toLowerCase()
      : 'ram'
    let extraMB = 0
    if (meta && meta.siblingMmproj && req.enableMmproj !== false) extraMB += Number(meta.mmprojSizeMB) || 0
    if (meta && meta.siblingMtp && req.enableMtp !== false) extraMB += Number(meta.mtpSizeMB) || 0
    const defaults = computeSmartDefaults({
      modality,
      modelName: req.modelLabel || model,
      modelSizeMB: Number(req.modelSizeMB || (meta && meta.sizeMB)) || 0,
      ggufMeta,
      breakdown: (meta && meta.breakdown) || null,
      extraMB,
      tablePlacement,
      contextWindow: req.contextWindow,
      freeVramMB: Number(mem && mem.freeVramMB) || 0,
      totalVramMB: Number(mem && mem.totalVramMB) || 0,
      freeRamMB: Number(mem && mem.freeRamMB) || 0,
    })
    return { ok: true, modality, plan, defaults, specialOptions, meta, installed }
  }

  async function prepareAndStart(req = {}) {
    if (state.running) {
      const e = new Error('已有模型正在自动准备中，请等待当前任务完成')
      e.status = 409
      throw e
    }
    const model = String(req.model || '').trim()
    if (!model) {
      const e = new Error('缺少目标模型 model')
      e.status = 400
      throw e
    }

    setState({
      running: true,
      state: 'running',
      phase: 'detecting',
      phaseLabel: '正在识别模型与匹配最佳框架…',
      percent: 10,
      model,
      modality: '',
      backend: '',
      installedFramework: false,
      defaults: null,
      error: '',
    })

    try {
      const rec = await recommend(req)
      const { modality, plan, defaults, meta, installed } = rec
      const effectiveBackend = String(req.backend || '').trim() || plan.backend
      const effectivePlan = effectiveBackend === plan.backend
        ? plan
        : buildPlanForBackend(effectiveBackend, modality, installed, plan)
      setState({ modality, backend: effectivePlan.backend, defaults })

      let installedFramework = false
      if (effectivePlan.needsInstall) {
        setState({
          phase: 'installing',
          phaseLabel: `正在自动安装 ${effectivePlan.label} 运行时…`,
          percent: 25,
        })
        log(`[autopilot] 自动安装运行时：${effectivePlan.label} (${effectivePlan.variant})`)
        await installFramework(effectivePlan, (p) => {
          const pct = p && typeof p.percent === 'number' && Number.isFinite(p.percent)
            ? Math.max(25, Math.min(75, Math.round(25 + (p.percent * 0.5))))
            : state.percent
          setState({
            phase: 'installing',
            phaseLabel: (p && p.phaseLabel) || `正在安装 ${effectivePlan.label}…`,
            percent: pct,
          })
        })
        installedFramework = true
      }

      setState({
        phase: 'optimizing',
        phaseLabel: '正在计算本机最佳运行参数…',
        percent: 80,
        installedFramework,
      })

      // 合并用户指定的少量关键数值（上下文大小 / 采样步数 / 分辨率 / 语速）
      const finalParams = { ...defaults }
      if (modality === 'llm' || modality === 'vision') {
        const userCtx = Number(req.contextWindow)
        if (Number.isFinite(userCtx) && userCtx >= 512) finalParams.contextWindow = Math.round(userCtx)
      } else if (modality === 'image') {
        const userSteps = Number(req.steps)
        if (Number.isFinite(userSteps) && userSteps >= 1 && userSteps <= 100) finalParams.steps = Math.round(userSteps)
        if (req.size && /^\d+x\d+$/.test(String(req.size))) finalParams.size = String(req.size)
      } else if (modality === 'video') {
        const userSteps = Number(req.steps)
        if (Number.isFinite(userSteps) && userSteps >= 1 && userSteps <= 100) finalParams.steps = Math.round(userSteps)
      } else if (modality === 'tts') {
        const userSpeed = Number(req.speed)
        if (Number.isFinite(userSpeed) && userSpeed >= 0.5 && userSpeed <= 2.5) finalParams.speed = userSpeed
      }

      setState({
        phase: 'adding',
        phaseLabel: '正在加入工作台并写入优化参数…',
        percent: 88,
        defaults: finalParams,
      })
      const applied = await applyModelConfig({
        req,
        modality,
        plan: effectivePlan,
        params: finalParams,
        meta,
      })

      if (req.autoStart !== false) {
        setState({
          phase: 'starting',
          phaseLabel: '正在后台预热启动…',
          percent: 95,
        })
        await startModel({
          req,
          modality,
          plan: effectivePlan,
          params: finalParams,
          applied,
        })
      }

      setState({
        running: false,
        state: 'done',
        phase: 'done',
        phaseLabel: req.autoStart !== false ? '已就绪，正在后台启动' : '已添加并完成最优配置',
        percent: 100,
      })
      return {
        ok: true,
        modality,
        plan: effectivePlan,
        installedFramework,
        params: finalParams,
        applied,
        state: status(),
      }
    } catch (e) {
      const msg = String((e && e.message) || e)
      setState({
        running: false,
        state: 'error',
        phase: 'error',
        phaseLabel: '自动准备失败',
        error: msg,
      })
      throw e
    }
  }

  return { recommend, status, prepareAndStart }
}
