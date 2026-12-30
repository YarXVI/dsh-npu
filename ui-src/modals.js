    function renderDynamicFrameworkParams(backend, addDlg, setModals, isAddSdImg, isAddSdVid) {
      const bk = String(backend || '').toLowerCase()
      const ep = (addDlg && addDlg.extraParams && typeof addDlg.extraParams === 'object') ? addDlg.extraParams : {}
      const setEp = (k, v) => setModals((m) => {
        if (!m.addSlot) return m
        const next = { ...(m.addSlot.extraParams || {}) }
        if (v === '' || v == null) delete next[k]
        else next[k] = String(v)
        return { ...m, addSlot: { ...m.addSlot, extraParams: next } }
      })
      const renderGroups = (groups) => groups.map((grp) => h('div', { key: grp.id, style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 } },
        h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink-2)' } }, grp.title),
        (grp.items || []).map((item) => h('div', { key: item.key, className: 'hc-form-row' },
          h('div', null,
            h('div', { className: 'hc-form-label' }, item.label),
            item.hint ? h('div', { className: 'hc-form-hint' }, item.hint) : null),
          item.kind === 'select'
            ? h('select', {
              className: 'hc-select', value: ep[item.key] != null ? String(ep[item.key]) : '',
              onChange: (e) => setEp(item.key, e.target.value),
            }, (item.options || []).map((opt) => h('option', { key: String(opt), value: String(opt) }, opt === '' ? '默认' : String(opt))))
            : h('input', {
              type: item.kind === 'number' ? 'number' : 'text',
              className: 'hc-input is-mono',
              placeholder: item.placeholder || '',
              value: ep[item.key] != null ? String(ep[item.key]) : '',
              onChange: (e) => setEp(item.key, e.target.value),
            })))))

      let body = null
      let title = '高级框架参数（跟随当前框架）'
      if (bk.startsWith('llamacpp')) {
        title = 'llama.cpp 全量框架参数'
        body = h(React.Fragment, null, renderGroups([...PARAM_GROUPS, ...ADV_PARAM_GROUPS]))
      } else if (isStrataFramework(bk)) {
        title = 'Strata 全量框架参数'
        body = renderGroups(STRATA_PARAM_GROUPS)
      } else if (bk === 'flm') {
        title = 'FastFlowLM（NPU）框架参数'
        body = h('div', { className: 'hc-form-row' },
          h('div', null, h('div', { className: 'hc-form-label' }, '思考模式'), h('div', { className: 'hc-form-hint' }, '控制是否输出思维链')),
          h('select', { className: 'hc-select', value: ep.think || '', onChange: (e) => setEp('think', e.target.value) },
            h('option', { value: '' }, '默认'), h('option', { value: 'true' }, '开启'), h('option', { value: 'false' }, '关闭')))
      } else if (bk === 'amd-hybrid') {
        title = 'AMD OGA 混合推理参数'
        body = renderGroups(OGA_PARAM_GROUPS)
      } else if (bk === 'onnx-tts') {
        title = 'ONNX TTS 框架参数'
        body = h(React.Fragment, null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '采样率 (Hz)')),
            h('input', { type: 'number', className: 'hc-input is-mono', placeholder: '24000', value: ep.sampleRate || '', onChange: (e) => setEp('sampleRate', e.target.value) })))
      } else if (bk === 'sd-cpp' || isAddSdImg || isAddSdVid) {
        title = 'stable-diffusion.cpp 框架参数'
        body = h(React.Fragment, null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, 'CFG Scale')),
            h('input', { type: 'number', step: 0.5, className: 'hc-input is-mono', placeholder: '7.0', value: ep.cfg_scale || '', onChange: (e) => setEp('cfg_scale', e.target.value) })),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '反向提示词')),
            h('input', { type: 'text', className: 'hc-input', placeholder: '可选', value: ep.negative_prompt || '', onChange: (e) => setEp('negative_prompt', e.target.value) })))
      } else {
        title = (backend || '当前框架') + ' 自定义参数'
        body = h('div', { className: 'hc-form-hint' }, '当前框架使用下方自定义命令行参数传入。')
      }

      return h('div', {
        'data-testid': 'dnp-add-framework-params',
        style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--hc-line, rgba(255,255,255,.1))', display: 'flex', flexDirection: 'column', gap: 8 },
      },
      h('div', { style: { fontSize: 12.5, fontWeight: 700, color: 'var(--hc-accent)' } }, title),
      body,
      h('div', { className: 'hc-form-row' },
        h('div', null, h('div', { className: 'hc-form-label' }, '附加命令行参数'), h('div', { className: 'hc-form-hint' }, '直接追加给当前框架（空格分隔）')),
        h('input', {
          type: 'text', className: 'hc-input is-mono', placeholder: '例如 --no-mmap --threads 8',
          value: String(addDlg.extraArgsText || ''),
          onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, extraArgsText: e.target.value } })),
        })))
    }

    function BaseWizardModal(props) {
      const { open, physGpus, backends, c, busy, conflict, error, onClose, onConfirm } = props
      const choices = availableComputeBases(physGpus)
      const choicesKey = choices.join(',')
      const validInitBase = (c.computeBase && choices.includes(c.computeBase)) ? c.computeBase : (choices[0] || 'vulkan')
      const validInitGpu = c.preferredGpu != null ? String(c.preferredGpu) : ''
      const [pickBase, setPickBase] = useState(validInitBase)
      const [pickGpu, setPickGpu] = useState(validInitGpu)

      useEffect(() => {
        if (!open) return
        const nextChoices = availableComputeBases(physGpus)
        setPickBase((c.computeBase && nextChoices.includes(c.computeBase)) ? c.computeBase : (nextChoices[0] || 'vulkan'))
        setPickGpu(c.preferredGpu != null ? String(c.preferredGpu) : '')
      }, [open, c.computeBase, c.preferredGpu, choicesKey])

      const compats = physGpus.map((g) => evaluateGpuCompatibility(g, pickBase, backends, physGpus))
      const allGreen = compats.length > 0 && compats.every((x) => x.compatible)

      return h(Modal, {
        open,
        title: '选择计算基底与主显卡',
        sub: '选定后所有自动下载与框架选择严格锁定该基底，避免混装 CUDA / ROCm / Vulkan；之后可在「设置 → 显卡与设备」随时更改。',
        icon: 'cpu',
        testid: 'dnp-base-wizard-modal',
        onClose,
        footer: h(React.Fragment, null,
          h(Btn, { label: '稍后设置', kind: 'secondary', onClick: onClose }),
          h(Btn, {
            label: '确认并锁定基底', kind: 'primary', icon: 'check', 'data-testid': 'dnp-base-wizard-confirm',
            disabled: busy || conflict || !pickBase,
            onClick: () => onConfirm(pickBase, pickGpu),
          })),
        children: h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '计算 API 基底'), h('div', { className: 'hc-form-hint' }, '已根据探测到的显卡厂商动态列出可用基底')),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              choices.map((b) => h(Btn, {
                key: b,
                label: computeBaseLabel(b),
                kind: pickBase === b ? 'primary' : 'secondary',
                small: true,
                'data-testid': 'dnp-wizard-base-' + b,
                onClick: () => setPickBase(b),
              })))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            physGpus.map((g, i) => {
              const cm = compats[i]
              return h('div', {
                key: 'wb-' + (g.index ?? i),
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', borderRadius: 8, background: 'var(--hc-inset)' },
              },
              h('span', { style: { fontSize: 12.5 } }, formatGpuOption(g, i)),
              h(Pill, { tone: cm.tone, title: cm.reason || undefined }, cm.badge || '就绪'))
            }),
            physGpus.length >= 2
              ? h('div', { className: 'hc-form-hint', style: { color: allGreen ? 'var(--hc-ok, #16a34a)' : 'var(--hc-warn, #d97706)' } },
                allGreen ? '所有显卡均具备同一基底枚举，双卡可全绿协同。' : '部分显卡在当前基底下缺少枚举，将自动标注警告。')
              : null),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '首选主显卡')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-wizard-gpu',
              value: pickGpu,
              onChange: (e) => setPickGpu(e.target.value),
            },
            h('option', { value: '' }, '自动'),
            physGpus.map((g, i) => {
              const cm = compats[i]
              return h('option', { key: 'wg-' + (g.index ?? i), value: String(g.index ?? i) },
                formatGpuOption(g, i) + (cm && !cm.compatible ? ('（' + cm.badge + '）') : ''))
            })))),
      })
    }

    function AddSlotSpecialOptions(props) {
      const { addDlg, selectedAddBackend, setModals, postQuiet } = props
      const [rec, setRec] = useState(null)
      const model = (addDlg && addDlg.model) || ''
      const modelBackend = (addDlg && addDlg.modelBackend) || selectedAddBackend || ''
      const role = (addDlg && addDlg.role) || 'chat'

      useEffect(() => {
        setRec(null)
        if (!model) return
        let cancelled = false
        const reqBody = { model, modelBackend, backend: selectedAddBackend, role, modelLabel: addDlg.modelLabel || '' }
        const p = typeof postQuiet === 'function'
          ? postQuiet('omni/recommend', reqBody).then((r) => (r && r.ok ? r.data : null))
          : (typeof fetch === 'function'
            ? fetch(ROUTE + '/omni/recommend', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(reqBody),
            }).then((r) => (r && r.ok ? r.json() : null))
            : Promise.resolve(null))
        p.then((d) => {
          if (cancelled) return
          if (!d || !d.ok) { setRec(null); return }
          setRec(d)
        }).catch(() => { if (!cancelled) setRec(null) })
        return () => { cancelled = true }
      }, [model, modelBackend, selectedAddBackend, role])

      const special = (rec && Array.isArray(rec.specialOptions)) ? rec.specialOptions : []
      if (!special.length && !(rec && rec.defaults && rec.defaults.summary)) return null
      const tableOpt = special.find((o) => o && o.key === 'tablePlacement')
      const mtpOpt = special.find((o) => o && o.key === 'enableMtp')
      const mmprojOpt = special.find((o) => o && o.key === 'enableMmproj')

      return h(React.Fragment, null,
        tableOpt
          ? h('div', { className: 'hc-form-row', 'data-testid': 'dnp-add-table-placement-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, tableOpt.label || 'NGM / PLE 特殊表存放位置'),
              h('div', { className: 'hc-form-hint' }, tableOpt.sizeMB > 0
                ? ('探测到特殊查找表约 ' + (tableOpt.sizeMB >= 1024 ? (tableOpt.sizeMB / 1024).toFixed(1) + ' GB' : tableOpt.sizeMB + ' MB') + '，不参与自动调优覆盖')
                : '此类架构的查找表体积较大，请手动选择存放位置')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-table-placement',
              value: addDlg.tablePlacement || tableOpt.defaultValue || 'ram',
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, tablePlacement: e.target.value } })),
            }, (tableOpt.options || []).map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label))))
          : null,
        mtpOpt
          ? h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, mtpOpt.label || 'MTP 投机解码草稿'),
              h('div', { className: 'hc-form-hint' }, '已检测到：' + (mtpOpt.fileName || 'mtp.gguf'))),
            h('label', { className: 'hc-route-check' },
              h('input', {
                type: 'checkbox', 'data-testid': 'dnp-add-enable-mtp',
                checked: addDlg.enableMtp !== false,
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, enableMtp: e.target.checked } })),
              }),
              h('span', null, addDlg.enableMtp !== false ? '挂载启用' : '暂不挂载')))
          : null,
        mmprojOpt
          ? h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, mmprojOpt.label || '多模态视觉投影（mmproj）'),
              h('div', { className: 'hc-form-hint' }, '已检测到：' + (mmprojOpt.fileName || 'mmproj.gguf'))),
            h('label', { className: 'hc-route-check' },
              h('input', {
                type: 'checkbox', 'data-testid': 'dnp-add-enable-mmproj',
                checked: addDlg.enableMmproj !== false,
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, enableMmproj: e.target.checked } })),
              }),
              h('span', null, addDlg.enableMmproj !== false ? '挂载启用' : '暂不挂载')))
          : null,
        (rec && rec.defaults && rec.defaults.summary)
          ? h('div', { className: 'hc-form-hint', style: { marginTop: 2 } }, '自动探测（通用参数）：' + rec.defaults.summary)
          : null)
    }

    /* -------------------------------------------------- V4 Modals Suite --- */
    function renderV4Modals(ctx) {
      const {
        busy, conflict, error, setError, setNotice, modals, setModals, post, postQuiet, refresh, refreshMultiSlots,
        c, allModels, choicesForBackend, currentBackend, multiSlots, taskCatalog,
        visibleModes, backends, health, autoTune,
        pendingSwitch, confirmSwitch, cancelSwitch,
        installPicker, setInstallPicker, confirmInstallPicker, runtimeVariantList,
        hub, setHub, openHubRepo, hubDownload, hubBack, hubClose,
        searchHub, setHubQuery, setHubFilter,
        bootDlg, setBootDlg, confirmBootAction,
        baseWizardDismissed, setBaseWizardDismissed, setSettings,
      } = ctx
      const npuPresent = ctx.npuPresent !== undefined ? ctx.npuPresent : hasNpu(ctx.s)

      const closeModal = (k) => setModals((m) => ({ ...m, [k]: null }))

      // 1. 切换框架确认（结构化「从 → 到」对照，遵守 1.9.47 & 1.9.50）
      const fromMode = modeOf(c.backendPref)
      const toMode = pendingSwitch ? modeOf(pendingSwitch) : null
      const switchModal = h(Modal, {
        open: !!pendingSwitch,
        title: '切换推理框架',
        sub: '切换后由新框架接管后续请求，未运行的引擎不会立即强拉。',
        icon: 'zap',
        testid: 'dnp-switch-confirm',
        onClose: cancelSwitch,
        footer: h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', className: 'nui-btn secondary', 'data-testid': 'dnp-switch-cancel', disabled: busy, onClick: cancelSwitch }),
          h(Btn, { label: '确认切换', kind: 'primary', icon: 'check', 'data-testid': 'dnp-switch-ok', disabled: busy || conflict, onClick: confirmSwitch })),
        children: h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'dnp-modal-line' },
            h('span', { style: { color: 'var(--hc-ink-3)' } }, '当前框架'),
            h('strong', null, fromMode ? fromMode.label : (c.backendPref || '未设置'))),
          h('div', { style: { textAlign: 'center', color: 'var(--hc-ink-3)' } }, h(Icon, { name: 'arrowDown', size: 16 })),
          h('div', { className: 'dnp-modal-line is-to' },
            h('span', { style: { color: 'var(--hc-accent)', fontWeight: 600 } }, '目标框架'),
            h('strong', null, toMode ? toMode.label : String(pendingSwitch || ''))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--hc-ink-3)' } },
            h(Icon, { name: 'info', size: 13 }),
            '原框架的模型配置会完整保留，随时可以切回。')),
      })

      // 2. 添加模型到工作台（用途 → 运行框架 → 匹配模型 → 运行设备 GPU/CPU）
      const addDlg = modals.addSlot
      const roleOptions = [
        { id: 'chat', label: '工具对话' },
        { id: 'vision', label: '多模态识图' },
        { id: 'translate', label: '文本翻译' },
        { id: 'memory', label: '向量检索' },
        { id: 'organize', label: '文本整理' },
        { id: 'tts', label: '语音克隆（TTS）' },
        { id: 'image', label: '本地生图（Image）' },
        { id: 'video', label: '本地生视频（Video）' },
      ]
      const rawSelectedAddBackend = (addDlg && addDlg.backend) || currentBackend
      const matchesModelBackend = (fm, mb) => {
        if (mb === 'onnx-tts') return fm.id === 'onnx-tts'
        if (mb === 'sd-image' || mb === 'sd-video') return fm.id === 'sd-cpp'
        if (isStrataFramework(mb)) return isStrataFramework(fm.id)
        if (mb === 'flm' || mb === 'amd-hybrid') return fm.id === mb
        return String(fm.id || '').startsWith('llamacpp')
      }
      const extraMediaModes = [
        { id: 'onnx-tts', label: 'ONNX TTS · DirectML' },
        { id: 'sd-cpp', label: 'SD · 自动匹配 GPU' },
      ]
      const baseFrameList = (Array.isArray(visibleModes) && visibleModes.length ? visibleModes : MODES)
        .concat(extraMediaModes)
      const fullFrameList = MODES.filter((m) => npuPresent || NPU_FRAMEWORKS.indexOf(m.id) < 0)
        .concat(extraMediaModes)
      const filteredAddFrames = (addDlg && addDlg.lockedModel && addDlg.modelBackend)
        ? baseFrameList.filter((fm) => matchesModelBackend(fm, String(addDlg.modelBackend || '')))
        : baseFrameList
      const addFrameList = (addDlg && addDlg.lockedModel && addDlg.modelBackend && !filteredAddFrames.length)
        ? fullFrameList.filter((fm) => matchesModelBackend(fm, String(addDlg.modelBackend || '')))
        : filteredAddFrames
      const selectedAddBackend = (addFrameList.length && !addFrameList.some((fm) => fm.id === rawSelectedAddBackend))
        ? addFrameList[0].id
        : rawSelectedAddBackend
      const isAddStrata = isStrataFramework(selectedAddBackend)
      const isAddLlama = String(selectedAddBackend || '').startsWith('llamacpp')
      const isAddTts = selectedAddBackend === 'onnx-tts'
      const isAddSdImg = !!(addDlg && addDlg.modelBackend === 'sd-image')
      const isAddSdVid = !!(addDlg && addDlg.modelBackend === 'sd-video')
      const isAddSd = selectedAddBackend === 'sd-cpp' || isAddSdImg || isAddSdVid
      const addChoices = addDlg ? choicesForBackend(selectedAddBackend) : []
      const addPhysGpus = extractPhysGpus(health, backends)
      const addCpuModel = String(
        (backends && backends.hardware && backends.hardware.cpu && (backends.hardware.cpu.model || backends.hardware.cpu.name)) || ''
      ).trim()
      const addCpuLabel = addCpuModel ? ('CPU · ' + addCpuModel + '（-ngl 0）') : 'CPU（-ngl 0）'
      let addDeviceOptions = []
      if (isAddStrata || isAddTts || isAddSd) {
        addDeviceOptions = addPhysGpus.map((g, idx) => ({
          value: String(g.index ?? idx),
          label: formatGpuOption(g, idx),
        }))
      } else if (isAddLlama) {
        const inv = inventoryForBackend(backends, selectedAddBackend)
        const devs = inv && Array.isArray(inv.devices) ? inv.devices : []
        addDeviceOptions = devs.map((raw) => {
          const parsed = parseDeviceId(raw)
          const hit = findPhysGpuForDevice(selectedAddBackend, raw, addPhysGpus)
          return {
            value: parsed.id,
            physIndex: hit ? String(hit.gpu.index ?? hit.index) : '',
            label: hit
              ? (formatGpuOption(hit.gpu, hit.index) + '（' + parsed.id + '）')
              : (deviceShortName(raw) + '（' + parsed.id + '）'),
          }
        })
      }
      const prefGpuIdx = c.preferredGpu != null ? String(c.preferredGpu).trim().toLowerCase() : ''
      const isMultiGpuMode = /^\d+(?:,\d+)+$/.test(prefGpuIdx)
      const isCpuPrefMode = prefGpuIdx === 'cpu'
      if (isCpuPrefMode) {
        addDeviceOptions = []
      } else if (!isMultiGpuMode && addDeviceOptions.length > 1) {
        let singleOpt = null
        if (isAddStrata || isAddTts || isAddSd) {
          singleOpt = prefGpuIdx ? addDeviceOptions.find((d) => String(d.value) === prefGpuIdx) : null
        } else if (isAddLlama && prefGpuIdx) {
          const prefPhys = addPhysGpus.find((g, idx) => String(g.index ?? idx) === prefGpuIdx)
          singleOpt = addDeviceOptions.find((d) => d.physIndex === prefGpuIdx)
            || (prefPhys ? addDeviceOptions.find((d) => d.label.includes(prefPhys.name) || d.value === prefGpuIdx) : null)
        }
        addDeviceOptions = [singleOpt || addDeviceOptions[0]]
      } else if (isMultiGpuMode && isAddLlama && addDeviceOptions.length >= 2) {
        addDeviceOptions.push({
          value: addDeviceOptions.map((d) => d.value).join(','),
          label: '双卡均衡（' + addDeviceOptions.map((d) => d.label).join(' + ') + '）',
        })
      }
      const isSingleModelAdd = isAddStrata || selectedAddBackend === 'flm' || selectedAddBackend === 'amd-hybrid'
      const hasExistingSingle = isSingleModelAdd && (Array.isArray(c.slots) ? c.slots : []).some((sl) => {
        if (!sl) return false
        if (isAddStrata) return isStrataFramework(sl.backend)
        return sl.backend === selectedAddBackend
      })
      const addModal = h(Modal, {
        open: !!addDlg,
        title: hasExistingSingle ? '替换当前框架模型' : '添加模型到工作台',
        sub: hasExistingSingle ? '该框架为单模型引擎，确认后会原地替换现有模型并保留常用参数' : '选择用途、运行框架、匹配模型与运行设备（GPU / CPU）',
        icon: 'plus',
        testid: 'dnp-add-slot-modal',
        onClose: () => closeModal('addSlot'),
        footer: addDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('addSlot') }),
          h(Btn, {
            label: '添加并一键启动', kind: 'primary', icon: 'spark', 'data-testid': 'dnp-add-slot-autopilot',
            disabled: busy || conflict || !addDlg.model,
            onClick: () => {
              const payload = {
                model: addDlg.model,
                modelLabel: addDlg.modelLabel || modelLeaf(addDlg.model),
                modelBackend: addDlg.modelBackend || selectedAddBackend,
                backend: isAddSd ? '' : selectedAddBackend,
                role: addDlg.role,
                device: String(addDlg.device || ''),
                autoStart: true,
                ...(addDlg.contextWindow ? { contextWindow: Number(addDlg.contextWindow) } : {}),
                ...(addDlg.tablePlacement ? { tablePlacement: String(addDlg.tablePlacement) } : {}),
                ...(addDlg.enableMtp === false ? { enableMtp: false } : (addDlg.enableMtp === true ? { enableMtp: true } : {})),
                ...(addDlg.enableMmproj === false ? { enableMmproj: false } : (addDlg.enableMmproj === true ? { enableMmproj: true } : {})),
                ...(addDlg.steps ? { steps: Number(addDlg.steps) } : {}),
                ...(addDlg.size ? { size: String(addDlg.size) } : {}),
                ...(addDlg.speed ? { speed: Number(addDlg.speed) } : {}),
                ...(addDlg.extraParams && Object.keys(addDlg.extraParams).length ? { extraParams: addDlg.extraParams } : {}),
                ...(String(addDlg.extraArgsText || '').trim() ? { extraArgs: String(addDlg.extraArgsText).trim() } : {}),
              }
              closeModal('addSlot')
              post('omni/prepare-and-start', payload, '自动装框并启动', () => { refresh(true); refreshMultiSlots() })
            },
          }),
          h(Btn, {
            label: hasExistingSingle ? '替换当前模型' : '添加模型', kind: 'secondary', icon: hasExistingSingle ? 'refresh' : 'plus', 'data-testid': 'dnp-add-slot-confirm',
            disabled: busy || conflict || !addDlg.model,
            onClick: () => {
              const targetBackend = selectedAddBackend
              const chosenDev = String(addDlg.device || '')
              if (isAddSdImg || isAddSdVid) {
                const mediaKey = isAddSdImg ? 'image' : 'video'
                const mediaPatch = {
                  backend: 'sd-cpp',
                  model: addDlg.model,
                  steps: Number(addDlg.steps) || (isAddSdImg ? 20 : 12),
                  ...(isAddSdImg && addDlg.size ? { size: String(addDlg.size) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.cfg_scale ? { cfgScale: Number(addDlg.extraParams.cfg_scale) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.negative_prompt ? { negativePrompt: String(addDlg.extraParams.negative_prompt) } : {}),
                  ...(chosenDev === '__cpu__' ? { deviceId: 'cpu' } : (chosenDev ? { deviceId: chosenDev } : {})),
                }
                post('config', { patch: { media: { [mediaKey]: mediaPatch } } }, '加入媒体模型到工作台', () => { closeModal('addSlot'); refresh(true) })
                return
              }
              if (isAddTts) {
                const ttsPatch = {
                  ...(c.tts || {}),
                  enabled: true,
                  model: addDlg.model,
                  deviceId: chosenDev === '__cpu__' ? 'cpu' : chosenDev,
                  ...(addDlg.speed ? { speed: Number(addDlg.speed) } : {}),
                  ...(addDlg.extraParams && addDlg.extraParams.sampleRate ? { sampleRate: Number(addDlg.extraParams.sampleRate) } : {}),
                }
                post('config', { patch: { tts: ttsPatch } }, '加入语音模型到工作台', () => { closeModal('addSlot'); refresh(true) })
                return
              }
              const body = {
                role: addDlg.role,
                model: addDlg.model,
                backend: targetBackend,
                ...(addDlg.contextWindow ? { contextWindow: Number(addDlg.contextWindow) } : {}),
                ...(addDlg.tablePlacement ? { tablePlacement: String(addDlg.tablePlacement) } : {}),
                ...(addDlg.enableMtp === false ? { disableMtp: true } : (addDlg.enableMtp === true ? { disableMtp: false } : {})),
                ...(addDlg.enableMmproj === false ? { disableMmproj: true } : (addDlg.enableMmproj === true ? { disableMmproj: false } : {})),
                ...(addDlg.extraParams && Object.keys(addDlg.extraParams).length ? { extraParams: addDlg.extraParams } : {}),
                ...(String(addDlg.extraArgsText || '').trim() ? { extraArgs: String(addDlg.extraArgsText).trim() } : {}),
              }
              if (hasExistingSingle) body.replace = true
              post('slot/add', body, hasExistingSingle ? '替换模型' : '添加模型', (data) => {
                closeModal('addSlot')
                const slotId = (data && data.slot && data.slot.id) || (addDlg.role + '-' + targetBackend)
                if (chosenDev === '__cpu__' && isAddLlama) {
                  const basePreset = (data && data.slot && data.slot.preset && typeof data.slot.preset === 'object') ? data.slot.preset : {}
                  post('slot/args', { id: slotId, preset: { ...basePreset, 'n-gpu-layers': '0' } }, '设置 CPU 运行', () => { refresh(true); refreshMultiSlots() })
                } else if (chosenDev && chosenDev !== '__cpu__' && (isAddStrata || isAddLlama)) {
                  const bindKey = isAddStrata ? 'strata' : targetBackend
                  post('config', { patch: { deviceBinding: { ...(c.deviceBinding || {}), [bindKey]: chosenDev } } }, '绑定运行设备', () => { refresh(true); refreshMultiSlots() })
                } else {
                  refresh(true)
                  refreshMultiSlots()
                }
              })
            },
          })) : null,
        children: addDlg ? h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          addDlg.lockedModel
            ? h('div', { className: 'dnp-modal-line is-to', 'data-testid': 'dnp-add-locked-model' },
              h('span', { style: { fontSize: 12, color: 'var(--hc-accent)', fontWeight: 650 } }, '目标模型'),
              h('strong', { style: { overflowWrap: 'anywhere' } }, addDlg.modelLabel || modelLeaf(addDlg.model)))
            : null,
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '用途角色'), h('div', { className: 'hc-form-hint' }, '决定默认能力标签和卡片配色')),
            h('select', {
              className: 'hc-select', value: addDlg.role,
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, role: e.target.value } })),
            }, roleOptions.map((r) => h('option', { key: r.id, value: r.id }, r.label)))),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '运行框架'), h('div', { className: 'hc-form-hint' }, addDlg.lockedModel ? '已筛选出兼容该模型的框架' : '切换后自动刷新匹配的模型列表与设备')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-backend', value: selectedAddBackend,
              onChange: (e) => setModals((m) => ({
                ...m,
                addSlot: {
                  ...m.addSlot,
                  backend: e.target.value,
                  model: m.addSlot.lockedModel ? m.addSlot.model : '',
                  modelBackend: m.addSlot.lockedModel ? m.addSlot.modelBackend : '',
                  device: '',
                  extraParams: {},
                  extraArgsText: '',
                  tablePlacement: '',
                  enableMtp: undefined,
                  enableMmproj: undefined,
                },
              })),
            }, addFrameList.map((fm) => h('option', { key: fm.id, value: fm.id }, fm.label)))),
          addDlg.lockedModel ? null : h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '选择模型'), h('div', { className: 'hc-form-hint' }, '仅列出当前所选框架支持的本地模型')),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-model', value: addDlg.model,
              onChange: (e) => {
                const val = e.target.value
                const picked = addChoices.find((ch) => ch.value === val)
                setModals((m) => ({
                  ...m,
                  addSlot: {
                    ...m.addSlot,
                    model: val,
                    modelLabel: picked ? picked.label : '',
                    modelBackend: picked && picked.backend ? picked.backend : '',
                    tablePlacement: '',
                    enableMtp: undefined,
                    enableMmproj: undefined,
                  },
                }))
              },
            },
            h('option', { value: '' }, addChoices.length ? '请选择本地模型…' : '当前框架下暂无已安装模型'),
            addChoices.map((ch) => h('option', { key: ch.value, value: ch.value }, ch.label)))),
          h('div', { className: 'hc-form-row' },
            h('div', null, h('div', { className: 'hc-form-label' }, '运行设备'), h('div', { className: 'hc-form-hint' }, isMultiGpuMode ? '选择 GPU 显卡或 CPU（自动交给引擎决定）' : (isCpuPrefMode ? '当前为纯 CPU 模式，零显存占用' : '当前为单卡模式，仅列出首选主显卡与 CPU'))),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-add-device', value: addDlg.device || '',
              onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, device: e.target.value } })),
            },
            h('option', { value: '' }, isMultiGpuMode ? '自动（GPU）' : (isCpuPrefMode ? '自动（CPU）' : '自动（首选主卡）')),
            addDeviceOptions.map((d) => h('option', { key: d.value, value: d.value }, d.label)),
            (isAddLlama || isAddTts || isAddSd) ? h('option', { value: '__cpu__' }, isAddTts ? 'CPU（零显存占用）' : addCpuLabel) : null)),
          (!isAddTts && !isAddSd)
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '上下文大小'), h('div', { className: 'hc-form-hint' }, '留空由后台按显存自动探测最优值')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-ctx', value: String(addDlg.contextWindow || ''),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, contextWindow: e.target.value } })),
              },
              h('option', { value: '' }, '自动探测（推荐）'),
              h('option', { value: '4096' }, '4K (4096)'),
              h('option', { value: '8192' }, '8K (8192)'),
              h('option', { value: '16384' }, '16K (16384)'),
              h('option', { value: '32768' }, '32K (32768)'),
              h('option', { value: '65536' }, '64K (65536)'),
              h('option', { value: '131072' }, '128K (131072)'),
              h('option', { value: '262144' }, '256K (262144)'),
              h('option', { value: '524288' }, '512K (524288)'),
              h('option', { value: '1048576' }, '1M (1048576)')))
            : null,
          (!isAddTts && !isAddSd && addDlg && addDlg.model)
            ? h(AddSlotSpecialOptions, { addDlg, selectedAddBackend, setModals, postQuiet })
            : null,
          c.advancedHardwareMode === true
            ? renderDynamicFrameworkParams(selectedAddBackend, addDlg, setModals, isAddSdImg, isAddSdVid)
            : null,
          isAddSd
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '采样步数'), h('div', { className: 'hc-form-hint' }, 'Turbo/蒸馏模型建议 8 步，常规建议 20 步')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-steps', value: String(addDlg.steps || ''),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, steps: e.target.value } })),
              },
              h('option', { value: '' }, '自动推荐'),
              h('option', { value: '4' }, '4 步（极速）'),
              h('option', { value: '8' }, '8 步（Turbo）'),
              h('option', { value: '12' }, '12 步（均衡）'),
              h('option', { value: '20' }, '20 步（标准）'),
              h('option', { value: '30' }, '30 步（精细）')))
            : null,
          isAddSdImg
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认分辨率'), h('div', { className: 'hc-form-hint' }, '显存 ≤8G 推荐 768×768')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-size', value: String(addDlg.size || '1024x1024'),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, size: e.target.value } })),
              },
              h('option', { value: '512x512' }, '512×512'),
              h('option', { value: '768x768' }, '768×768'),
              h('option', { value: '1024x1024' }, '1024×1024'),
              h('option', { value: '1280x720' }, '1280×720')))
            : null,
          isAddTts
            ? h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认语速'), h('div', { className: 'hc-form-hint' }, '其余显存/设备参数由后台自动管理')),
              h('select', {
                className: 'hc-select', 'data-testid': 'dnp-add-speed', value: String(addDlg.speed || '1'),
                onChange: (e) => setModals((m) => ({ ...m, addSlot: { ...m.addSlot, speed: e.target.value } })),
              },
              h('option', { value: '0.85' }, '0.85x'),
              h('option', { value: '1' }, '1.0x（推荐）'),
              h('option', { value: '1.15' }, '1.15x'),
              h('option', { value: '1.3' }, '1.3x')))
            : null,
          h('div', { className: 'hc-form-hint', style: { marginTop: 4 } },
            '点击「添加并一键启动」时，后台会自动检查并安装缺失框架，按本机显存/内存探测最优底层参数（-ngl / MoE 分层 / Flash Attention），你只需关注上方关键值。')) : null,
      })

      // 3. 图形化启动参数弹窗（完整常用 / 高级 + 命令行 / Strata / ONNX TTS 自动切换）
      const argsDlg = modals.args
      const isArgsTts = !!(argsDlg && argsDlg.isTts)
      const isArgsStrata = !!(argsDlg && isStrataFramework(argsDlg.backend))
      const isArgsFlm = !!(argsDlg && !isArgsTts && argsDlg.backend === 'flm')
      const isArgsOga = !!(argsDlg && !isArgsTts && argsDlg.backend === 'amd-hybrid')
      const isArgsLlama = !!(argsDlg && !isArgsTts && !isArgsStrata && !isArgsFlm && !isArgsOga)
      const argsSlotObj = argsDlg ? ((Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id) || null) : null
      const strataFamily = (() => {
        if (!isArgsStrata || !argsDlg) return 'generic'
        const hint = [argsSlotObj && argsSlotObj.model, argsSlotObj && argsSlotObj.serveModel, argsSlotObj && argsSlotObj.name, argsDlg.name, argsDlg.id].filter(Boolean).join(' ')
        if (/qwen4|qwen-4|q4_lite/i.test(hint)) return 'qwen4'
        if (/ling[-_.\s]*3\.?2|ling32/i.test(hint)) return 'ling'
        if (/hy4[-_.\s]*flash|hy4/i.test(hint)) return 'hy4'
        if (/inkling/i.test(hint)) return 'inkling'
        if (/nemochonk/i.test(hint)) return 'nemochonk'
        if (/qwen3\.?8|qwen3\.?6|unsloth/i.test(hint)) return 'qwen3'
        return 'generic'
      })()
      const STRATA_FAMILY_LABELS = { qwen4: 'Qwen4', ling: 'Ling-3.2-Air', hy4: 'Hy4-Flash', inkling: 'Inkling', nemochonk: 'NemoChonk', qwen3: 'Qwen3', generic: '' }
      const LLAMA_MOE_ONLY_KEYS = new Set(['n-cpu-moe', 'cpu-moe', 'moe-cache-mib', 'moe-cache-fit', 'moe-cache-host-mib', 'moe-cache-cpu-share'])
      const LLAMA_DRAFT_ONLY_KEYS = new Set(['spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling', 'n-gpu-layers-draft', 'ctx-size-draft', 'cache-type-k-draft', 'cache-type-v-draft'])
      const isParamApplicable = (item, groupId = '') => {
        if (!item || !argsDlg) return false
        if (isArgsStrata) {
          if (strataFamily !== 'generic') {
            if (Array.isArray(item.families) && !item.families.includes(strataFamily)) return false
            if (Array.isArray(item.excludeFamilies) && item.excludeFamilies.includes(strataFamily)) return false
          }
          return true
        }
        if (isArgsLlama) {
          const isEmbed = !!(argsSlotObj && argsSlotObj.embed === true)
          if (isEmbed && (groupId === 'sampling' || groupId === 'adv-sampling' || groupId === 'adv-spec')) return false
          const ml = argsDlg.modelLimits || {}
          const confirmedDense = Number(ml.blockCount) > 0 && !(Number(ml.expertCount) > 1)
          if (confirmedDense && LLAMA_MOE_ONLY_KEYS.has(item.key)) return false
          if (item.key === 'no-mmproj-offload' && (!argsDlg.availableMmproj || argsDlg.disableMmproj)) return false
          if (LLAMA_DRAFT_ONLY_KEYS.has(item.key) && (!argsDlg.availableMtp || argsDlg.disableMtp)) return false
        }
        return true
      }
      const filterParamGroups = (groups) => (Array.isArray(groups) ? groups : [])
        .map((g) => ({ ...g, items: (g.items || []).filter((it) => isParamApplicable(it, g.id)) }))
        .filter((g) => g.items.length > 0)
      const setArgParam = (key, val) => setModals((m) => {
        if (!m.args) return m
        const next = { ...(m.args.params || {}) }
        if (val === '' || val == null) delete next[key]
        else next[key] = String(val)
        let nextChanged = m.args.changedKeys
        if (nextChanged && Object.prototype.hasOwnProperty.call(nextChanged, key)) {
          nextChanged = { ...nextChanged }
          delete nextChanged[key]
        }
        return { ...m, args: { ...m.args, params: next, changedKeys: nextChanged } }
      })
      const setTtsArg = (key, val) => setModals((m) => {
        if (!m.args) return m
        return { ...m, args: { ...m.args, ttsParams: { ...(m.args.ttsParams || {}), [key]: String(val) } } }
      })
      const saveArgs = () => {
        if (!argsDlg) return
        if (argsDlg.isTts) {
          const tp = argsDlg.ttsParams || {}
          const speedNum = Number(tp.speed)
          const srNum = Number(tp.sampleRate)
          post('config', {
            patch: {
              tts: {
                ...(c.tts || {}),
                speed: Number.isFinite(speedNum) ? Math.max(0.5, Math.min(2.0, speedNum)) : 1.0,
                sampleRate: Number.isFinite(srNum) ? srNum : 24000,
                provider: String(tp.provider || 'auto'),
                deviceId: String(tp.deviceId == null ? '' : tp.deviceId),
              },
            },
          }, '保存语音参数', () => { closeModal('args'); refresh(true) })
          return
        }
        const cleanPreset = {}
        const errs = []
        Object.entries(argsDlg.params || {}).forEach(([k, v]) => {
          if (v === '' || v == null) return
          const sv = String(v).trim()
          const lim = typeof NUMERIC_PARAM_LIMITS !== 'undefined' && NUMERIC_PARAM_LIMITS.get ? NUMERIC_PARAM_LIMITS.get(k) : null
          if (lim && !(k === 'n-gpu-layers' && /^(?:all|auto)$/i.test(sv))) {
            const n = Number(sv)
            if (!Number.isFinite(n) || (lim.min != null && n < lim.min) || (lim.max != null && n > lim.max)) {
              errs.push(`${k} 须在 ${lim.min ?? '-∞'}–${lim.max ?? '+∞'} 之间（当前 ${sv}）`)
            }
          }
          cleanPreset[k] = sv
        })
        if (errs.length) {
          setError('启动参数校验失败：' + errs.join('；'))
          return
        }
        const hasMmproj = !!argsDlg.availableMmproj
        const hasMtp = !!argsDlg.availableMtp
        const supportsAuxModules = isArgsLlama || isArgsStrata
        const body = {
          id: argsDlg.id,
          argsText: argsDlg.raw,
          preset: cleanPreset,
          ...(supportsAuxModules && (hasMmproj || argsDlg.disableMmproj) ? { disableMmproj: !!argsDlg.disableMmproj } : {}),
          ...(supportsAuxModules && (hasMtp || argsDlg.disableMtp) ? { disableMtp: !!argsDlg.disableMtp } : {}),
        }
        post('slot/args', body, '保存启动参数', (data) => {
          const rejected = data && Array.isArray(data.presetRejected) ? data.presetRejected : []
          const ignored = data && Array.isArray(data.ignored) ? data.ignored : []
          if (rejected.length || ignored.length) {
            const parts = []
            if (rejected.length) parts.push('拒绝 ' + rejected.map((r) => (r && (r.key || r)) || '').filter(Boolean).join('、'))
            if (ignored.length) parts.push('忽略 ' + ignored.join('、'))
            setNotice('已保存启动参数（部分项未生效：' + parts.join('；') + '）')
          }
          closeModal('args'); refresh(true); refreshMultiSlots()
        })
      }
      const normDiffVal = (v) => (v == null ? '' : String(v).trim())
      const changedMap = (argsDlg && argsDlg.changedKeys && typeof argsDlg.changedKeys === 'object') ? argsDlg.changedKeys : {}
      const changedKeysList = Object.keys(changedMap)
      const labelOfParamKey = (key) => {
        if (key === '__raw__') return '额外命令行'
        if (key === '__disableMmproj__') return isArgsStrata ? '视觉模块开关' : 'mmproj 开关'
        if (key === '__disableMtp__') return 'MTP 模块开关'
        const allGroups = [...STRATA_PARAM_GROUPS, { items: STRATA_MTP_PARAM_ITEMS }, ...PARAM_GROUPS, ...ADV_PARAM_GROUPS, ...FLM_PARAM_GROUPS, ...OGA_PARAM_GROUPS]
        for (const g of allGroups) {
          const hit = (g.items || []).find((it) => it && it.key === key)
          if (hit && hit.label) return hit.label
        }
        return key
      }
      const clearHighlightKey = (argsState, key) => {
        if (!argsState || !argsState.changedKeys || !Object.prototype.hasOwnProperty.call(argsState.changedKeys, key)) {
          return argsState && argsState.changedKeys
        }
        const next = { ...argsState.changedKeys }
        delete next[key]
        return next
      }
      const renderParamItem = (item) => {
        const curRaw = argsDlg && argsDlg.params ? argsDlg.params[item.key] : undefined
        const hasVal = curRaw !== undefined && curRaw !== '' && curRaw !== null
        const valStr = hasVal ? String(curRaw) : ''
        const diff = changedMap[item.key] || null
        const memTagBadge = item.memTag
          ? h('span', { className: 'hc-mem-tag', 'data-testid': 'dnp-param-memtag-' + item.key }, item.memTag)
          : null
        const diffBadge = diff
          ? h('span', { className: 'hc-change-badge', 'data-testid': 'dnp-param-diff-' + item.key }, '已更新 · 原 ' + (diff.before || '默认'))
          : null
        const clearBtn = hasVal
          ? h('button', { type: 'button', className: 'hc-param-clear', title: '恢复默认', onClick: () => setArgParam(item.key, '') }, '× 默认')
          : null
        if (item.kind === 'slider') {
          const hwCpu = backends && backends.hardware && backends.hardware.cpu ? backends.hardware.cpu : null
          const cpuMax = Math.max(4, Number((hwCpu && (hwCpu.physical || hwCpu.logical)) || 0) || 64)
          const ml = (argsDlg && argsDlg.modelLimits) || {}
          const modelCtxMax = Number(ml.contextLength) > 0 ? Number(ml.contextLength) : 0
          const modelBlockMax = Number(ml.blockCount) > 0 ? Number(ml.blockCount) : 0
          const formatCtxLabel = (n) => (n >= 1048576 && n % 1048576 === 0 ? (n / 1048576) + 'M' : (n >= 1024 && n % 1024 === 0 ? (n / 1024) + 'K' : String(n)))
          const max = item.key === 'ctx-size'
            ? (modelCtxMax > 0 ? modelCtxMax : 131072)
            : (item.key === 'n-gpu-layers' ? (modelBlockMax > 0 ? modelBlockMax : 99) : (item.key === 'threads' ? cpuMax : Math.min(Number(item.max) || 64, 64)))
          const min = item.key === 'ctx-size' ? Math.min(modelCtxMax > 0 ? Math.min(512, modelCtxMax) : 1024, max) : (Number(item.min) || 0)
          const step = item.key === 'ctx-size' ? (max >= 4096 ? 1024 : 128) : (Number(item.step) || 1)
          const isAll = item.allowAll && valStr === 'all'
          const numVal = isAll ? max : (hasVal ? Number(valStr) : (item.fallback === 'all' ? max : (Number(item.fallback) || min)))
          const ctxPresets = item.key === 'ctx-size' ? (() => {
            const base = [2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576].filter((v) => v >= min && v <= max)
            if (modelCtxMax > 0 && !base.includes(modelCtxMax)) base.push(modelCtxMax)
            return base
          })() : []
          return h('div', {
            key: item.key,
            className: 'hc-param-cell is-wide' + (diff ? ' is-changed' : ''),
            'data-param-key': item.key,
            'data-changed': diff ? 'true' : undefined,
          },
            h('div', { className: 'hc-param-cell-top' },
              h('span', { className: 'hc-param-label' }, item.label, ' ', h('span', { style: { fontSize: 10.5, color: 'var(--hc-ink-3)', fontWeight: 400 } }, '(' + item.key + ')'), memTagBadge),
              h('div', { className: 'hc-param-ctl' },
                diffBadge,
                item.allowAll ? h('button', {
                  type: 'button', className: 'hc-param-clear',
                  style: isAll ? { color: 'var(--hc-accent)', fontWeight: 700 } : undefined,
                  onClick: () => setArgParam(item.key, 'all'),
                }, '全部 GPU') : null,
                item.key === 'ctx-size'
                  ? h('input', {
                    type: 'number', className: 'hc-input is-mono', 'data-testid': 'dnp-param-ctx-size',
                    min: 128, max: Math.max(max, 1048576), step: 128,
                    style: { width: 96, padding: '2px 6px', height: 24, fontSize: 11.5 },
                    value: valStr, placeholder: '默认',
                    onChange: (e) => setArgParam(item.key, e.target.value),
                  })
                  : h('span', { className: 'hc-slider-val' }, hasVal ? (isAll ? 'all' : valStr) : '默认'),
                clearBtn)),
            h('input', {
              type: 'range', className: 'hc-range', min, max, step,
              'data-testid': item.key === 'ctx-size' ? 'dnp-slider-ctx-size' : undefined,
              value: Math.max(min, Math.min(max, Number.isFinite(numVal) ? numVal : min)),
              onChange: (e) => {
                const v = Number(e.target.value)
                setArgParam(item.key, item.allowAll && v >= max ? 'all' : v)
              },
            }),
            item.key === 'ctx-size' || (item.key === 'n-gpu-layers' && modelBlockMax > 0)
              ? h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--hc-ink-3)', marginTop: 2 } },
                h('span', null, item.key === 'ctx-size' ? formatCtxLabel(min) : String(min)),
                h('span', { 'data-testid': item.key === 'ctx-size' ? 'dnp-ctx-scale-max' : undefined },
                  item.key === 'ctx-size'
                    ? (modelCtxMax > 0 ? ('模型文件上限 ' + modelCtxMax + ' (' + formatCtxLabel(modelCtxMax) + ')') : ('参考上限 ' + formatCtxLabel(max) + '（未读到模型头）'))
                    : ('模型总层数 ' + modelBlockMax)))
              : null,
            ctxPresets.length
              ? h('div', { 'data-testid': 'dnp-ctx-presets', style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                ctxPresets.map((v) => {
                  const active = hasVal && Number(valStr) === v
                  const isModelMax = modelCtxMax > 0 && v === modelCtxMax
                  return h('button', {
                    key: v, type: 'button', className: 'hc-param-clear',
                    'data-testid': isModelMax ? 'dnp-ctx-preset-max' : ('dnp-ctx-preset-' + v),
                    style: active ? { color: 'var(--hc-accent)', borderColor: 'var(--hc-accent)', fontWeight: 700 } : undefined,
                    onClick: () => setArgParam('ctx-size', v),
                  }, isModelMax ? (formatCtxLabel(v) + ' 最大') : formatCtxLabel(v))
                }))
              : null,
            item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
        }
        if (item.kind === 'select') {
          return h('div', {
            key: item.key,
            className: 'hc-param-cell' + (diff ? ' is-changed' : ''),
            'data-param-key': item.key,
            'data-changed': diff ? 'true' : undefined,
          },
            h('div', { className: 'hc-param-cell-top' },
              h('span', { className: 'hc-param-label' }, item.label, memTagBadge),
              h('div', { className: 'hc-param-ctl' }, diffBadge, clearBtn)),
            h('select', {
              className: 'hc-select', style: { maxWidth: '100%' }, value: valStr,
              'data-testid': 'dnp-param-' + item.key,
              onChange: (e) => setArgParam(item.key, e.target.value),
            }, (item.options || []).map((opt) => h('option', { key: String(opt), value: String(opt) }, opt === '' ? '默认（无）' : String(opt)))),
            item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
        }
        return h('div', {
          key: item.key,
          className: 'hc-param-cell' + (diff ? ' is-changed' : ''),
          'data-param-key': item.key,
          'data-changed': diff ? 'true' : undefined,
        },
          h('div', { className: 'hc-param-cell-top' },
            h('span', { className: 'hc-param-label' }, item.label, memTagBadge),
            h('div', { className: 'hc-param-ctl' }, diffBadge, clearBtn)),
          h('input', {
            type: item.kind === 'text' ? 'text' : 'number', className: 'hc-input is-mono', style: { maxWidth: '100%' },
            value: valStr, placeholder: item.placeholder != null ? ('默认 ' + item.placeholder) : '默认',
            ...(item.kind === 'text' ? {} : { min: item.min, max: item.max }),
            'data-testid': 'dnp-param-' + item.key,
            onChange: (e) => setArgParam(item.key, e.target.value),
          }),
          item.hint ? h('div', { className: 'hc-param-hint' }, item.hint) : null)
      }
      const basicGroups = filterParamGroups(isArgsStrata ? STRATA_PARAM_GROUPS : (isArgsFlm ? FLM_PARAM_GROUPS : (isArgsOga ? OGA_PARAM_GROUPS : PARAM_GROUPS)))
      const advGroups = filterParamGroups(isArgsLlama ? ADV_PARAM_GROUPS : [])
      const canAutoTune = !!(argsDlg && !isArgsTts && !(argsSlotObj && argsSlotObj.embed === true) && !argsDlg.embed && (isArgsStrata || String(argsDlg.backend || '').startsWith('llamacpp')))
      const at = autoTune || { state: 'idle' }
      const atRunning = at.state === 'running'
      const atForThis = !!(argsDlg && at.slotId === argsDlg.id)
      const TUNE_PROFILES = [
        { id: 'speed', label: '速度最快', hint: isArgsStrata ? '接入 Strata 原生 --tune quick --tune-allow-small，优先压缩 KV 与激进投机，最大化生成速度' : '接入原生 llama-fit-params + MoE --moe-cache-fit 规划起点，并做去重实测；收紧显存余量、偏重生成速度' },
        { id: 'balanced', label: '能力均衡', hint: isArgsStrata ? '接入 Strata 原生 --tune quick 校准，在显存安全余量内平衡速度与输出精度' : '接入原生 llama-fit-params + MoE --moe-cache-fit 规划起点，在显存安全余量内平衡生成与预填充速度' },
        { id: 'quality', label: '质量最优', hint: isArgsStrata ? '接入 Strata 原生 --tune thorough 校准，优先无损 FP16 KV 与保守确定性设置' : '接入原生 llama-fit-params 规划起点，优先无损 F16 KV 缓存与保守投机深度' },
        { id: 'longctx', label: '长上下文', hint: isArgsStrata ? '接入 Strata 原生 --tune quick + --kv-grow 动态 KV，拉高上下文并偏重预填充吞吐' : '接入原生 llama-fit-params 规划长上下文起点，优先高压缩 KV 与预填充吞吐' },
        { id: 'custom', label: '当前配置', hint: '锁定已保存的上下文、KV 量化、思考/推理力度、投机等设定，仅对其余未锁定项做原生校准与稳态微调（修改参数后请先点「保存」）' },
      ]
      const curProfile = ['speed', 'balanced', 'quality', 'longctx', 'custom'].includes(String(argsDlg && argsDlg.tuneProfile || ''))
        ? argsDlg.tuneProfile
        : 'balanced'
      const curProfileMeta = TUNE_PROFILES.find((p) => p.id === curProfile) || TUNE_PROFILES[1]
      const runProfileMeta = TUNE_PROFILES.find((p) => p.id === at.profile) || null
      const atBar = canAutoTune ? h('div', { className: 'hc-autotune-bar', 'data-testid': 'dnp-args-autotune-bar' },
        atRunning
          ? h(React.Fragment, null,
            h('div', { className: 'hc-autotune-row' },
              h('span', { style: { fontSize: 12, fontWeight: 650, color: 'var(--hc-accent)', display: 'inline-flex', alignItems: 'center', gap: 6 } },
                h('span', { className: 'hc-spin' }),
                '正在实测寻优（' + (at.slotId || argsDlg.id) + (runProfileMeta ? ' · ' + runProfileMeta.label : '') + '）…'),
              h(Btn, {
                label: '取消寻优', kind: 'danger', small: true, 'data-testid': 'dnp-args-autotune-cancel',
                onClick: () => post('slot/auto-tune/cancel', {}, '取消自动寻优', () => refresh(true)),
              })),
            h('div', { className: 'hc-progress is-indet' }, h('i', null)),
            at.line ? h('div', { className: 'hc-autotune-log', title: at.line }, at.line) : null)
          : h(React.Fragment, null,
            h('div', { className: 'hc-autotune-row' },
              h('div', { style: { minWidth: 0 } },
                h('div', { style: { fontSize: 12, fontWeight: 680, color: 'var(--hc-ink)', display: 'inline-flex', alignItems: 'center', gap: 5 } },
                  h(Icon, { name: 'spark', size: 13 }), '自动最优参数'),
                h('div', { className: 'hc-param-hint' }, curProfileMeta.hint)),
              argsDlg.confirmTune
                ? h('div', { style: { display: 'inline-flex', gap: 6 } },
                  h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setModals((m) => ({ ...m, args: { ...m.args, confirmTune: false } })) }),
                  h(Btn, {
                    label: '确认开始', kind: 'primary', small: true, icon: 'zap', 'data-testid': 'dnp-args-autotune-confirm',
                    disabled: busy || conflict,
                    onClick: () => {
                      setModals((m) => ({ ...m, args: { ...m.args, confirmTune: false } }))
                      post('slot/auto-tune/start', { id: argsDlg.id, profile: curProfile }, '启动自动寻优（' + curProfileMeta.label + '）', () => refresh(true))
                    },
                  }))
                : h(Btn, {
                  label: '自动最优', kind: 'secondary', small: true, icon: 'zap', 'data-testid': 'dnp-args-autotune-btn',
                  disabled: busy || conflict,
                  onClick: () => setModals((m) => ({ ...m, args: { ...m.args, confirmTune: true } })),
                })),
            h('div', { className: 'hc-autotune-profiles', 'data-testid': 'dnp-args-autotune-profiles', style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 } },
              TUNE_PROFILES.map((p) => h('button', {
                key: p.id,
                type: 'button',
                'data-testid': 'dnp-args-autotune-profile-' + p.id,
                className: 'hc-btn hc-btn-sm ' + (curProfile === p.id ? 'hc-btn-primary' : 'hc-btn-ghost'),
                onClick: () => setModals((m) => ({ ...m, args: { ...m.args, tuneProfile: p.id } })),
              }, p.label))),
            argsDlg.confirmTune
              ? h('div', { className: 'hc-param-hint', style: { color: 'var(--hc-warn)' } }, '将先暂停当前推理引擎以释放显存，按「' + curProfileMeta.label + '」模式执行原生自举荐 + 实测寻优，完成后自动写回配置。')
              : null,
            atForThis && at.state === 'done'
              ? h('div', { className: 'hc-autotune-row', style: { color: 'var(--hc-ok)', fontSize: 11.5 } },
                h('span', null, '✓ ' + (at.line || '已完成自动寻优并写入配置')),
                h(Btn, {
                  label: '回填到表单', kind: 'ok', small: true, 'data-testid': 'dnp-args-autotune-fillback',
                  onClick: () => {
                    const latestSlot = (Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id)
                    if (!latestSlot) return
                    const oldParams = argsDlg.params || {}
                    const nextParams = { ...(latestSlot.preset || {}) }
                    const oldRaw = normDiffVal(argsDlg.raw)
                    const nextRaw = Array.isArray(latestSlot.extraArgs) ? latestSlot.extraArgs.join(' ').trim() : ''
                    const changed = {}
                    const keySet = new Set([...Object.keys(oldParams), ...Object.keys(nextParams)])
                    for (const k of keySet) {
                      const before = normDiffVal(oldParams[k])
                      const after = normDiffVal(nextParams[k])
                      if (before !== after) changed[k] = { before, after, label: labelOfParamKey(k) }
                    }
                    if (oldRaw !== nextRaw) changed.__raw__ = { before: oldRaw, after: nextRaw, label: labelOfParamKey('__raw__') }
                    if (!!argsDlg.disableMmproj !== !!latestSlot.disableMmproj) {
                      changed.__disableMmproj__ = {
                        before: argsDlg.disableMmproj ? '关闭' : '开启',
                        after: latestSlot.disableMmproj ? '关闭' : '开启',
                        label: labelOfParamKey('__disableMmproj__'),
                      }
                    }
                    if (!!argsDlg.disableMtp !== !!latestSlot.disableMtp) {
                      changed.__disableMtp__ = {
                        before: argsDlg.disableMtp ? '关闭' : '开启',
                        after: latestSlot.disableMtp ? '关闭' : '开启',
                        label: labelOfParamKey('__disableMtp__'),
                      }
                    }
                    const rawKeySet = new Set(['__raw__', ...advGroups.flatMap((g) => (g.items || []).map((it) => it.key))])
                    const cKeys = Object.keys(changed)
                    const hasRawChange = cKeys.some((k) => rawKeySet.has(k))
                    const hasGuiChange = cKeys.some((k) => !rawKeySet.has(k))
                    const nextMode = (!hasGuiChange && hasRawChange) ? 'raw' : argsDlg.mode
                    setModals((m) => ({
                      ...m,
                      args: {
                        ...m.args,
                        mode: nextMode,
                        disableMmproj: !!latestSlot.disableMmproj,
                        disableMtp: !!latestSlot.disableMtp,
                        mmproj: String(latestSlot.mmproj || ''),
                        mtp: String(latestSlot.mtp || ''),
                        availableMmproj: String(latestSlot.availableMmproj || latestSlot.mmproj || ''),
                        availableMtp: String(latestSlot.availableMtp || latestSlot.mtp || ''),
                        modelLimits: latestSlot.modelLimits && typeof latestSlot.modelLimits === 'object' ? { ...latestSlot.modelLimits } : m.args.modelLimits,
                        params: nextParams,
                        raw: nextRaw,
                        changedKeys: changed,
                        fillBackInfo: { count: cKeys.length, at: Date.now() },
                      },
                    }))
                  },
                }))
              : null,
            atForThis && at.state === 'failed'
              ? h('div', { className: 'hc-autotune-log', style: { color: 'var(--hc-err)' }, title: at.error || at.line }, '寻优失败：' + (at.error || at.line || '未知错误'))
              : null)) : null
      const footprintBar = (argsDlg && !isArgsTts) ? (() => {
        const p = argsDlg.params || {}
        const slotObj = (Array.isArray(c.slots) ? c.slots : []).find((sl) => sl && sl.id === argsDlg.id) || null
        const modList = Array.isArray(allModels) ? allModels : []
        const targetPath = String((slotObj && (slotObj.serveModel || slotObj.model)) || '').toLowerCase().replace(/\\/g, '/')
        const matchedMod = modList.find((m) => {
          const mp = String((m && (m.path || m.file || m.dir)) || '').toLowerCase().replace(/\\/g, '/')
          return mp && targetPath && (mp === targetPath || targetPath.startsWith(mp + '/') || mp.startsWith(targetPath + '/'))
        }) || null
        const rawBytes = Number((matchedMod && (matchedMod.sizeBytes || matchedMod.size)) || (slotObj && slotObj.sizeBytes) || 0)
        const modelMB = rawBytes > 0
          ? Math.round(rawBytes / (1024 * 1024))
          : (Number(matchedMod && matchedMod.sizeMB) > 0 ? Math.round(Number(matchedMod.sizeMB)) : (isArgsStrata ? 25000 : 12000))
        const ctxVal = Number(p['ctx-size']) || Number(slotObj && slotObj.contextWindow) || (isArgsStrata ? 32768 : 8192)
        const parVal = Math.max(1, Number(p.parallel) || 1)
        const visionMB = (argsDlg.availableMmproj && !argsDlg.disableMmproj) ? 880 : 0
        const mtpMB = (argsDlg.availableMtp && !argsDlg.disableMtp) ? 380 : 0
        const sched = (ctx.s && ctx.s.scheduler) || null
        const budgets = (sched && sched.budgets) || {}
        const schedGpus = Array.isArray(sched && sched.gpus) ? sched.gpus : []
        const prefGpu = String(c.preferredGpu || '').trim().toLowerCase()
        let activeGpus = schedGpus
        if (/^\d+(?:,\d+)*$/.test(prefGpu)) {
          const allow = new Set(prefGpu.split(',').map((x) => x.trim()))
          const f = schedGpus.filter((g) => g && g.index != null && allow.has(String(g.index)))
          if (f.length) activeGpus = f
        } else if (isArgsStrata || String(argsDlg.backend || '').endsWith('-cuda')) {
          const nv = schedGpus.filter((g) => g && /nvidia|tesla|rtx|gtx|quadro/i.test(String(g.name || '') + ' ' + String(g.vendor || '')))
          if (nv.length) activeGpus = nv
        }
        const gpuTotalMB = activeGpus.reduce((sum, g) => sum + (Number(g.vramTotalMB) || Number(g.vramBudgetMB) || 0), 0)
          || (Array.isArray(addPhysGpus) && addPhysGpus[0] ? (Number(addPhysGpus[0].vramMB) || 0) : 0)
        const sysRamTotalMB = Number(budgets.totalRamMB) || Number(backends && backends.hardware && backends.hardware.memory && backends.hardware.memory.totalMB) || 32768
        const sysRamFreeMB = Number(budgets.freeRamMB) || 0
        const userVramBudMB = Number(p['vram-budget-gib']) > 0 ? Math.round(Number(p['vram-budget-gib']) * 1024) : 0
        const userRamBudMB = Number(p['ram-budget-gib']) > 0 ? Math.round(Number(p['ram-budget-gib']) * 1024) : 0
        const vramDenomMB = userVramBudMB > 0 ? (gpuTotalMB > 0 ? Math.min(gpuTotalMB, userVramBudMB) : userVramBudMB) : (gpuTotalMB || 16384)
        const ramDenomMB = userRamBudMB > 0 ? userRamBudMB : (Number(budgets.ramBudgetMB) || sysRamTotalMB)

        let kvMB = 0
        let estVramMB = 0
        let estRamMB = 0
        let vramSub = ''
        let ramSub = ''
        if (isArgsStrata) {
          const kvKind = String(p['kv-quant'] || 'int8').trim().toLowerCase()
          const kvResident = String(p['kv-mode'] || '').trim().toLowerCase() === 'resident'
          const userReserveMB = Number(p['vram-reserve-mib']) >= 128 ? Math.floor(Number(p['vram-reserve-mib'])) : 700
          const ramKeepGib = Number(p['ram-keep-gib']) > 0 ? Number(p['ram-keep-gib']) : 0
          const pleIo = String(p['ple-io'] || 'direct').trim().toLowerCase()
          const pleRamMB = (pleIo === 'ram' || pleIo === 'anon') ? 11500 : 0
          const convCacheMB = (p['conversation-cache-mib'] != null && p['conversation-cache-mib'] !== '' && Number.isFinite(Number(p['conversation-cache-mib'])))
            ? Math.max(0, Math.round(Number(p['conversation-cache-mib'])))
            : 2048
          const bytesPerCell = kvKind === 'fp16' ? 2112 : (kvKind === 'q4_0' ? 544 : (kvKind === 'k8v4' ? 816 : 1056))
          kvMB = Math.round((ctxVal * parVal * bytesPerCell) / (1024 * 1024))
          const overheadMB = 950
          const gpuKvMB = kvResident ? 0 : kvMB
          const totalNeedMB = modelMB + gpuKvMB + visionMB + mtpMB + overheadMB
          const vramCapMB = Math.max(1024, vramDenomMB - userReserveMB)
          const fixedGpuMB = Math.round(gpuKvMB + visionMB + mtpMB + overheadMB + Math.min(modelMB, 4600))
          estVramMB = Math.min(totalNeedMB, Math.max(fixedGpuMB, vramCapMB))
          if (estVramMB > vramDenomMB) estVramMB = Math.min(totalNeedMB, vramDenomMB + Math.round((fixedGpuMB - vramDenomMB) * 0.5))
          const spillMB = Math.max(0, totalNeedMB - estVramMB)
          estRamMB = spillMB + (kvResident ? kvMB : 0) + pleRamMB + convCacheMB + 1200
          const effRamCapMB = ramKeepGib > 0 ? Math.max(4096, sysRamTotalMB - Math.round(ramKeepGib * 1024)) : ramDenomMB
          vramSub = (kvResident ? 'KV 常驻内存' : ('KV ' + fmtMb(kvMB) + '（' + kvKind + '）'))
            + ' · 预留 ' + userReserveMB + ' MB'
            + (visionMB ? ' · 视觉 ' + fmtMb(visionMB) : '')
            + (mtpMB ? ' · MTP ' + fmtMb(mtpMB) : '')
          ramSub = (pleRamMB ? ('PLE ' + fmtMb(pleRamMB) + ' · ') : '')
            + (kvResident ? ('KV 常驻 ' + fmtMb(kvMB) + ' · ') : '')
            + (convCacheMB ? ('对话缓存≤' + fmtMb(convCacheMB) + ' · ') : '')
            + (ramKeepGib > 0 ? ('保留系统 ' + ramKeepGib + 'G（限 ~' + fmtMb(effRamCapMB) + '）') : (sysRamFreeMB > 0 ? ('系统当前剩余 ' + fmtMb(sysRamFreeMB)) : ('内存池上限 ' + fmtMb(ramDenomMB))))
        } else if (isArgsLlama) {
          const ml = (argsDlg && argsDlg.modelLimits) || {}
          const blocks = Number(ml.blockCount) > 0 ? Number(ml.blockCount) : 32
          const kvFactor = (t) => (/q4/i.test(t) ? 0.56 : (/q8/i.test(t) ? 1.06 : 2.0))
          const tk = String(p['cache-type-k'] || 'q8_0')
          const tv = String(p['cache-type-v'] || 'q8_0')
          kvMB = Math.round((ctxVal * parVal / 1024) * (blocks / 32) * 16 * ((kvFactor(tk) + kvFactor(tv)) / 2))
          const nglRaw = String(p['n-gpu-layers'] ?? 'all').trim().toLowerCase()
          const isCpuOnly = nglRaw === '0'
          const gpuLayerFrac = isCpuOnly ? 0 : ((nglRaw === '' || nglRaw === 'all' || nglRaw === 'auto') ? 1 : Math.min(1, Math.max(0, Number(nglRaw) / blocks)))
          const nCpuMoe = Number(p['n-cpu-moe']) > 0 ? Math.min(blocks, Number(p['n-cpu-moe'])) : 0
          const moeOffloadFrac = nCpuMoe > 0 ? (nCpuMoe / blocks) * 0.78 : 0
          const gpuWeightMB = Math.round(modelMB * gpuLayerFrac * (1 - moeOffloadFrac))
          const ramWeightMB = Math.max(0, modelMB - gpuWeightMB)
          estVramMB = isCpuOnly ? 0 : (gpuWeightMB + kvMB + visionMB + mtpMB + 700)
          estRamMB = ramWeightMB + (isCpuOnly ? (kvMB + visionMB + mtpMB) : 0) + 900
          vramSub = isCpuOnly ? '纯 CPU 模式（零显存占用）' : ('权重 ' + fmtMb(gpuWeightMB) + ' + KV ' + fmtMb(kvMB) + (visionMB ? ' + 视觉' : '') + (mtpMB ? ' + MTP' : ''))
          ramSub = (ramWeightMB > 0 ? ('CPU 分担权重 ' + fmtMb(ramWeightMB) + ' · ') : '') + (sysRamFreeMB > 0 ? ('系统当前剩余 ' + fmtMb(sysRamFreeMB)) : ('内存上限 ' + fmtMb(ramDenomMB)))
        } else {
          kvMB = Math.round((ctxVal * parVal / 1024) * 18)
          estVramMB = 0
          estRamMB = modelMB + kvMB + 800
          vramSub = '统一共享内存 / NPU 模式'
          ramSub = '权重 ' + fmtMb(modelMB) + ' + KV ' + fmtMb(kvMB) + (sysRamFreeMB > 0 ? (' · 系统剩余 ' + fmtMb(sysRamFreeMB)) : '')
        }
        const vramPct = vramDenomMB > 0 ? Math.min(100, Math.round((estVramMB / vramDenomMB) * 100)) : 0
        const ramPct = ramDenomMB > 0 ? Math.min(100, Math.round((estRamMB / ramDenomMB) * 100)) : 0
        const vramOver = vramDenomMB > 0 && estVramMB > vramDenomMB
        const ramOver = ramDenomMB > 0 && estRamMB > ramDenomMB
        const ramTightSys = sysRamFreeMB > 0 && estRamMB > sysRamFreeMB * 1.15
        const overallTone = (vramOver || ramOver) ? 'err' : ((vramPct >= 88 || ramPct >= 85 || ramTightSys) ? 'warn' : 'ok')
        const overallText = (vramOver || ramOver) ? '可能超限' : ((vramPct >= 88 || ramPct >= 85 || ramTightSys) ? '占用偏紧' : '空间充裕')
        const vramFillStyle = { width: vramPct + '%', ...(vramOver ? { background: 'var(--hc-err)' } : (vramPct >= 88 ? { background: 'var(--hc-warn)' } : {})) }
        const ramFillStyle = { width: ramPct + '%', ...(ramOver ? { background: 'var(--hc-err)' } : (ramPct >= 85 ? { background: 'var(--hc-warn)' } : {})) }
        return h('div', { className: 'hc-autotune-bar', 'data-testid': 'dnp-args-footprint-preview', style: { marginTop: 8 } },
          h('div', { className: 'hc-autotune-row', style: { marginBottom: 8 } },
            h('div', { style: { fontSize: 12, fontWeight: 680, color: 'var(--hc-ink)', display: 'inline-flex', alignItems: 'center', gap: 6 } },
              h(Icon, { name: 'cpu', size: 13 }), '资源占用预览（按当前参数估算）'),
            h(Pill, { tone: overallTone, dot: true }, overallText)),
          h('div', { className: 'hc-gpu-grid' },
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '预估显存 VRAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(estVramMB) + ' / ' + fmtMb(vramDenomMB) + ' · ' + vramPct + '%')),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill', style: vramFillStyle })),
              h('div', { className: 'hc-meter-sub' }, vramSub)),
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '预估内存 RAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(estRamMB) + ' / ' + fmtMb(ramDenomMB) + ' · ' + ramPct + '%')),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill is-ram', style: ramFillStyle })),
              h('div', { className: 'hc-meter-sub' }, ramSub))))
      })() : null
      const rawTabKeySet = new Set(['__raw__', ...advGroups.flatMap((g) => (g.items || []).map((it) => it.key))])
      const guiChangedCount = changedKeysList.filter((k) => !rawTabKeySet.has(k)).length
      const rawChangedCount = changedKeysList.filter((k) => rawTabKeySet.has(k)).length
      const fillBackBanner = (argsDlg && argsDlg.fillBackInfo)
        ? h('div', { className: 'hc-fillback-summary', 'data-testid': 'dnp-args-fillback-summary' },
          h('div', { className: 'hc-autotune-row' },
            h('span', { className: 'hc-fillback-title' },
              argsDlg.fillBackInfo.count > 0
                ? ('✓ 已回填 ' + argsDlg.fillBackInfo.count + ' 项变更（绿色高亮标注）')
                : '已核对最新配置，当前表单无新增变更项'),
            argsDlg.fillBackInfo.count > 0 && changedKeysList.length > 0
              ? h(Btn, {
                label: '清除高亮', kind: 'ghost', small: true, 'data-testid': 'dnp-args-clear-highlights',
                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, changedKeys: {}, fillBackInfo: null } } : m)),
              })
              : h('button', {
                type: 'button', className: 'hc-param-clear',
                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, fillBackInfo: null } } : m)),
              }, '× 关闭')),
          changedKeysList.length > 0
            ? h('div', { className: 'hc-change-chips' },
              changedKeysList.map((k) => {
                const d = changedMap[k]
                const inRaw = rawTabKeySet.has(k)
                return h('button', {
                  key: k, type: 'button', className: 'hc-change-chip',
                  'data-testid': 'dnp-fillback-chip-' + k,
                  onClick: () => {
                    if (inRaw && argsDlg.mode !== 'raw') setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'raw' } } : m))
                    else if (!inRaw && argsDlg.mode === 'raw') setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'gui' } } : m))
                    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
                      setTimeout(() => {
                        const el = document.querySelector('[data-param-key="' + k + '"]')
                        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' })
                      }, 30)
                    }
                  },
                }, (d.label || k) + ': ' + (d.before || '默认') + ' → ' + (d.after || '默认'))
              }))
            : null)
        : null
      const argsModal = h(Modal, {
        open: !!argsDlg,
        title: '模型启动参数',
        sub: argsDlg ? (argsDlg.name + ' · ' + (isArgsTts ? 'ONNX TTS 引擎' : (isArgsStrata ? ('Strata 引擎' + (STRATA_FAMILY_LABELS[strataFamily] ? (' · ' + STRATA_FAMILY_LABELS[strataFamily] + '（已隐藏不适用项）') : '')) : (isArgsFlm ? 'FastFlowLM NPU 引擎' : (isArgsOga ? 'AMD OGA 混合引擎' : 'llama.cpp 引擎')))) + ' · 留空使用默认值') : '',
        icon: 'sliders',
        width: isArgsTts ? 520 : 660,
        testid: 'dnp-args-modal',
        onClose: () => closeModal('args'),
        footer: argsDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('args') }),
          h(Btn, { label: '保存参数', kind: 'primary', icon: 'check', 'data-testid': 'dnp-args-save', disabled: busy || conflict, onClick: saveArgs })) : null,
        children: argsDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          (isArgsTts
          ? h('div', { className: 'hc-form-rows' },
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '默认语速'), h('div', { className: 'hc-form-hint' }, '范围 0.5–2.0（默认 1.0）')),
              h('input', {
                type: 'number', min: 0.5, max: 2.0, step: 0.1,
                className: 'hc-input is-mono', style: { maxWidth: 140 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.speed) ?? '1.0',
                onChange: (e) => setTtsArg('speed', e.target.value),
              })),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '采样率'), h('div', { className: 'hc-form-hint' }, '与当前模型原生采样率匹配')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 180 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.sampleRate) || '24000',
                onChange: (e) => setTtsArg('sampleRate', e.target.value),
              },
              h('option', { value: '16000' }, '16000 Hz'),
              h('option', { value: '22050' }, '22050 Hz'),
              h('option', { value: '24000' }, '24000 Hz'))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '推理后端'), h('div', { className: 'hc-form-hint' }, '推荐自动或 DirectML')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 180 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.provider) || 'auto',
                onChange: (e) => setTtsArg('provider', e.target.value),
              },
              h('option', { value: 'auto' }, '自动'),
              h('option', { value: 'dml' }, 'DirectML'),
              h('option', { value: 'cuda' }, 'CUDA'),
              h('option', { value: 'cpu' }, '纯 CPU'))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '绑定设备'), h('div', { className: 'hc-form-hint' }, '双卡建议与主模型分开')),
              h('select', {
                className: 'hc-select', style: { maxWidth: 260 },
                value: (argsDlg.ttsParams && argsDlg.ttsParams.deviceId) || '',
                onChange: (e) => setTtsArg('deviceId', e.target.value),
              },
              h('option', { value: '' }, '自动分流'),
              h('option', { value: 'cpu' }, '纯 CPU（零显存占用）'),
              (Array.isArray(addPhysGpus) ? addPhysGpus : []).map((g, i) => {
                const idx = g.index != null ? g.index : i
                return h('option', { key: idx, value: String(idx) }, formatGpuOption(g, i))
              }))),
            h('div', { className: 'hc-form-row' },
              h('div', null, h('div', { className: 'hc-form-label' }, '模型目录'), h('div', { className: 'hc-form-hint' }, '打开 Mods/TTS 文件夹查看或放置模型包')),
              h(Btn, { label: '打开目录', kind: 'secondary', small: true, icon: 'folder', disabled: busy, onClick: () => post('tts/open-dir', {}, '打开 TTS 目录') })))
          : h(React.Fragment, null,
          atBar,
          fillBackBanner,
          footprintBar,
          h('div', { className: 'hc-subtabs' },
            h('button', { type: 'button', className: 'hc-subtab', 'data-testid': 'dnp-args-tab-gui', 'aria-pressed': argsDlg.mode !== 'raw', onClick: () => setModals((m) => ({ ...m, args: { ...m.args, mode: 'gui' } })) },
              '常用参数',
              guiChangedCount > 0 ? h('span', { className: 'hc-subtab-badge' }, String(guiChangedCount)) : null),
            h('button', { type: 'button', className: 'hc-subtab', 'data-testid': 'dnp-args-tab-raw', 'aria-pressed': argsDlg.mode === 'raw', onClick: () => setModals((m) => ({ ...m, args: { ...m.args, mode: 'raw' } })) },
              isArgsLlama ? '高级与命令行' : '高级命令行',
              rawChangedCount > 0 ? h('span', { className: 'hc-subtab-badge' }, String(rawChangedCount)) : null)),
          argsDlg.mode === 'raw'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
              advGroups.map((g) => h('div', { key: g.id, className: 'hc-param-group' },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, g.title),
                  g.desc ? h('span', { className: 'hc-param-group-desc' }, g.desc) : null),
                h('div', { className: 'hc-param-grid' }, g.items.map(renderParamItem)))),
              h('div', {
                className: 'hc-param-group' + (changedMap.__raw__ ? ' is-changed' : ''),
                'data-param-key': '__raw__',
                'data-changed': changedMap.__raw__ ? 'true' : undefined,
              },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, '额外命令行参数（extraArgs）'),
                  changedMap.__raw__
                    ? h('span', { className: 'hc-change-badge', 'data-testid': 'dnp-param-diff-__raw__' }, '已更新 · 原 ' + (changedMap.__raw__.before || '默认'))
                    : h('span', { className: 'hc-param-group-desc' }, '优先级高于上方图形化参数')),
                h('input', {
                  className: 'hc-input is-mono', style: { maxWidth: '100%' },
                  value: argsDlg.raw,
                  placeholder: isArgsStrata ? '空格分隔，例如：--effort high --parallel 2' : (isArgsFlm ? '空格分隔，例如：--pmode performance' : '空格分隔，例如：--flash-attn on --cache-type-k q8_0'),
                  onChange: (e) => setModals((m) => (m.args ? { ...m, args: { ...m.args, raw: e.target.value, changedKeys: clearHighlightKey(m.args, '__raw__') } } : m)),
                })))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
              (isArgsLlama || isArgsStrata) ? (() => {
                const hasMmprojModule = !!argsDlg.availableMmproj
                const hasMtpModule = !!argsDlg.availableMtp
                if (!hasMmprojModule && !hasMtpModule) return null
                const mmprojEnabled = !argsDlg.disableMmproj
                const mtpEnabled = !argsDlg.disableMtp
                const mmprojFile = String(argsDlg.availableMmproj || argsDlg.mmproj || '').split(/[\\/]/).pop()
                const mtpFile = String(argsDlg.availableMtp || argsDlg.mtp || '').split(/[\\/]/).pop()
                const activeMtpItems = (isArgsStrata ? STRATA_MTP_PARAM_ITEMS : MTP_PARAM_ITEMS).filter((it) => isParamApplicable(it, 'adv-spec'))
                const mtpSetCount = activeMtpItems.filter((it) => {
                  const v = argsDlg.params && argsDlg.params[it.key]
                  return v !== undefined && v !== null && String(v).trim() !== ''
                }).length
                const visionName = isArgsStrata ? 'Vision 视觉' : 'mmproj 视觉'
                const modTitle = hasMmprojModule && hasMtpModule
                  ? ('已检测到附加模块（' + visionName + ' / MTP 投机解码）')
                  : (hasMmprojModule ? ('已检测到附加模块（' + visionName + '投影）') : '已检测到附加模块（MTP 投机解码）')
                return h('div', { className: 'hc-param-group', 'data-testid': 'dnp-args-modules-group' },
                  h('div', { className: 'hc-param-group-head' },
                    h('span', { className: 'hc-param-group-title' }, modTitle),
                    h('span', { className: 'hc-param-group-desc' }, '仅在检测到同目录或已配置模块文件时展示对应开关与参数')),
                  h('div', { className: 'hc-form-rows' },
                    hasMmprojModule ? h(React.Fragment, null,
                      h('div', {
                        className: 'hc-form-row' + (changedMap.__disableMmproj__ ? ' is-changed' : ''),
                        'data-testid': 'dnp-args-mmproj-row',
                        'data-param-key': '__disableMmproj__',
                        'data-changed': changedMap.__disableMmproj__ ? 'true' : undefined,
                      },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, isArgsStrata ? '加载视觉模块（Vision / mmproj）' : '加载 mmproj 视觉投影模块',
                            changedMap.__disableMmproj__ ? h('span', { className: 'hc-change-badge', style: { marginLeft: 6 } }, '已更新 · 原 ' + changedMap.__disableMmproj__.before) : null),
                          h('div', { className: 'hc-form-hint' }, mmprojEnabled
                            ? ('模块文件：' + mmprojFile)
                            : ('已禁用：' + mmprojFile + '（关闭可省显存并禁用识图）'))),
                        h(Switch, {
                          id: 'dnp-args-enable-mmproj',
                          checked: mmprojEnabled,
                          disabled: busy,
                          onChange: (on) => setModals((m) => (m.args ? { ...m, args: { ...m.args, disableMmproj: !on, changedKeys: clearHighlightKey(m.args, '__disableMmproj__') } } : m)),
                        })),
                      !isArgsStrata && mmprojEnabled && MMPROJ_OFFLOAD_ITEM
                        ? h('div', { className: 'hc-param-grid', style: { paddingTop: 4 } }, renderParamItem(MMPROJ_OFFLOAD_ITEM))
                        : null) : null,
                    hasMtpModule ? h(React.Fragment, null,
                      h('div', {
                        className: 'hc-form-row' + (changedMap.__disableMtp__ ? ' is-changed' : ''),
                        'data-testid': 'dnp-args-mtp-row',
                        'data-param-key': '__disableMtp__',
                        'data-changed': changedMap.__disableMtp__ ? 'true' : undefined,
                      },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, '加载 MTP 投机解码模块',
                            changedMap.__disableMtp__ ? h('span', { className: 'hc-change-badge', style: { marginLeft: 6 } }, '已更新 · 原 ' + changedMap.__disableMtp__.before) : null),
                          h('div', { className: 'hc-form-hint' }, mtpEnabled
                            ? ('模块文件：' + mtpFile)
                            : ('已禁用：' + mtpFile + '（关闭后不挂载草稿模型及 MTP 参数）'))),
                        h(Switch, {
                          id: 'dnp-args-enable-mtp',
                          checked: mtpEnabled,
                          disabled: busy,
                          onChange: (on) => setModals((m) => (m.args ? {
                            ...m,
                            args: { ...m.args, disableMtp: !on, mtpParamsOpen: on ? true : false, changedKeys: clearHighlightKey(m.args, '__disableMtp__') },
                          } : m)),
                        })),
                      mtpEnabled
                        ? h('div', { className: 'hc-param-group', 'data-testid': 'dnp-args-mtp-entry', style: { marginTop: 4 } },
                          h('div', { className: 'hc-param-group-head', style: { alignItems: 'center', justifyContent: 'space-between' } },
                            h('div', null,
                              h('span', { className: 'hc-param-group-title' }, 'MTP 投机解码参数设置'),
                              h('span', { className: 'hc-param-group-desc', style: { marginLeft: 8 } }, mtpSetCount ? ('已自定义 ' + mtpSetCount + ' 项') : '当前使用默认 MTP 参数')),
                            h('div', { style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
                              h(Btn, {
                                label: argsDlg.mtpParamsOpen ? '收起 MTP 参数' : '配置 MTP 参数',
                                kind: argsDlg.mtpParamsOpen ? 'ghost' : 'secondary',
                                small: true,
                                'data-testid': 'dnp-args-mtp-toggle',
                                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, mtpParamsOpen: !m.args.mtpParamsOpen } } : m)),
                              }),
                              isArgsLlama ? h(Btn, {
                                label: '高级查找表',
                                kind: 'ghost',
                                small: true,
                                'data-testid': 'dnp-args-mtp-adv-jump',
                                onClick: () => setModals((m) => (m.args ? { ...m, args: { ...m.args, mode: 'raw' } } : m)),
                              }) : null)),
                          argsDlg.mtpParamsOpen
                            ? h('div', { className: 'hc-param-grid', 'data-testid': 'dnp-args-mtp-panel' }, activeMtpItems.map(renderParamItem))
                            : null)
                        : null) : null))
              })() : null,
              basicGroups.map((g) => h('div', { key: g.id, className: 'hc-param-group' },
                h('div', { className: 'hc-param-group-head' },
                  h('span', { className: 'hc-param-group-title' }, g.title),
                  g.desc ? h('span', { className: 'hc-param-group-desc' }, g.desc) : null),
                h('div', { className: 'hc-param-grid' }, g.items.map(renderParamItem)))))) )) : null,
      })

      // 4. 任务能力勾选器（严格遵守 1.9.76 自绘 SVG 勾选框契约）
      const taskDlg = modals.tasks
      const isTaskTts = !!(taskDlg && taskDlg.isTts)
      const taskList = isTaskTts
        ? [
          { id: 'tts', label: '语音合成' },
          { id: 'voice-clone', label: '原声克隆' },
          { id: 'cross-lingual', label: '跨语种配音' },
          { id: 'streaming', label: '实时流式' },
        ]
        : (Array.isArray(taskCatalog) && taskCatalog.length
          ? taskCatalog.flatMap((g) => g.tasks || [])
          : [
            { id: 'chat', label: '工具对话' },
            { id: 'vision', label: '图片理解' },
            { id: 'translate', label: '文字翻译' },
            { id: 'image-translate', label: '图片翻译' },
            { id: 'transcribe', label: '语音转写' },
            { id: 'embedding', label: '向量检索' },
            { id: 'ocr', label: '文字识别' },
            { id: 'layout', label: '版面解析' },
          ])
      const taskModal = h(Modal, {
        open: !!taskDlg,
        title: '配置模型能力',
        sub: taskDlg ? (taskDlg.name + ' · 决定其他插件何时路由到此模型') : '',
        icon: 'spark',
        testid: 'dnp-task-editor',
        onClose: () => closeModal('tasks'),
        footer: taskDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('tasks') }),
          h(Btn, {
            label: '保存能力', kind: 'primary', icon: 'check',
            disabled: busy || conflict,
            onClick: () => isTaskTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), tasks: taskDlg.tasks } } }, '保存语音能力', () => { closeModal('tasks'); refresh(true) })
              : post('slot/tasks', { id: taskDlg.id, tasks: taskDlg.tasks }, '保存模型能力', () => { closeModal('tasks'); refresh(); refreshMultiSlots() }),
          })) : null,
        children: taskDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'dnp-task-grid' },
          taskList.map((tk) => {
            const on = taskDlg.tasks.includes(tk.id)
            return h('label', { key: tk.id, className: 'dnp-task-chip' + (on ? ' is-on' : '') },
              h('input', {
                type: 'checkbox', checked: on, 'data-testid': 'dnp-task-input-' + tk.id,
                onChange: () => setModals((m) => {
                  const prev = m.tasks.tasks
                  const next = prev.includes(tk.id) ? prev.filter((x) => x !== tk.id) : prev.concat([tk.id])
                  return { ...m, tasks: { ...m.tasks, tasks: next } }
                }),
              }),
              h('span', { className: 'dnp-task-box', 'aria-hidden': 'true' },
                h(Icon, { name: on ? 'check' : 'square', size: 14 })),
              h('span', null, tk.label || tk.id))
          }))) : null,
      })

      // 5. 空闲 CD（冷却时间）预设弹窗
      const idleDlg = modals.idle
      const idlePresets = [0, 2, 5, 10, 30, 60]
      const idleModal = h(Modal, {
        open: !!idleDlg,
        title: '空闲冷却时间（CD）',
        sub: idleDlg ? (idleDlg.name + ' · 0 表示不自动按时间回收') : '',
        icon: 'clock',
        width: 440,
        testid: 'dnp-idle-modal',
        onClose: () => closeModal('idle'),
        footer: idleDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('idle') }),
          h(Btn, {
            label: '保存', kind: 'primary', icon: 'check', disabled: busy || conflict,
            onClick: () => idleDlg.isTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), idleSec: Math.max(0, Number(idleDlg.minutes) || 0) * 60 } } }, '保存语音冷却时间', () => { closeModal('idle'); refresh(true) })
              : post('slot/idle', { id: idleDlg.id, minutes: Math.max(0, Number(idleDlg.minutes) || 0) }, '设置空闲 CD', () => { closeModal('idle'); refresh(); refreshMultiSlots() }),
          })) : null,
        children: idleDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-preset-grid' },
            idlePresets.map((min) => h(Btn, {
              key: min, label: min === 0 ? '关闭 CD' : (min + ' 分钟'),
              kind: Number(idleDlg.minutes) === min ? 'primary' : 'secondary', small: true,
              onClick: () => setModals((m) => ({ ...m, idle: { ...m.idle, minutes: min } })),
            }))),
          h('div', { className: 'hc-form-row' },
            h('div', { className: 'hc-form-label' }, '自定义分钟'),
            h('input', {
              type: 'number', min: 0, max: IDLE_CD_MAX_MINUTES, className: 'hc-input is-mono', style: { maxWidth: 140 },
              value: idleDlg.minutes,
              onChange: (e) => setModals((m) => ({ ...m, idle: { ...m.idle, minutes: e.target.value } })),
            }))) : null,
      })

      // 6. 槽位改名弹窗
      const renameDlg = modals.rename
      const renameModal = h(Modal, {
        open: !!renameDlg,
        title: '设置调用别名',
        sub: '其他插件或 OpenAI 请求中通过 model 字段填写此名称。',
        icon: 'edit',
        width: 440,
        testid: 'dnp-rename-modal',
        onClose: () => closeModal('rename'),
        footer: renameDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('rename') }),
          h(Btn, {
            label: '保存别名', kind: 'primary', icon: 'check', disabled: busy || conflict || !String(renameDlg.alias || '').trim(),
            onClick: () => renameDlg.isTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), alias: String(renameDlg.alias || '').trim() || 'tts' } } }, '修改语音别名', () => { closeModal('rename'); refresh(true) })
              : post('slot/rename', { id: renameDlg.id, alias: String(renameDlg.alias || '').trim() }, '设置调用别名', () => { closeModal('rename'); refresh(true); refreshMultiSlots() }),
          })) : null,
        children: renameDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('input', {
            className: 'hc-input is-mono', style: { maxWidth: '100%' },
            value: renameDlg.alias, placeholder: '例如 chat / translate / vision',
            onChange: (e) => setModals((m) => ({ ...m, rename: { ...m.rename, alias: e.target.value } })),
          })) : null,
      })

      // 7. 运行时版本选择弹窗
      const installModal = h(Modal, {
        open: !!installPicker,
        title: '安装运行时版本',
        sub: installPicker ? ('选择要安装的 ' + installPicker.family + ' 后端变体') : '',
        icon: 'download',
        testid: 'dnp-install-picker',
        onClose: () => setInstallPicker(null),
        footer: installPicker ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => setInstallPicker(null) }),
          h(Btn, { label: '开始安装', kind: 'primary', icon: 'download', disabled: busy || conflict, onClick: confirmInstallPicker })) : null,
        children: installPicker ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          runtimeVariantList(installPicker.family).map((v) => h('button', {
            key: v.id, type: 'button',
            className: 'dnp-modal-line' + (installPicker.variant === v.id ? ' is-to' : ''),
            style: { cursor: 'pointer', width: '100%', textAlign: 'left' },
            onClick: () => setInstallPicker((p) => ({ ...p, variant: v.id })),
          },
          h('strong', null, v.label),
          h('span', { style: { fontSize: 11.5, color: 'var(--hc-ink-3)' } }, v.desc || v.id)))) : null,
      })

      // 8. HuggingFace GGUF 文件选择弹窗
      const hubModal = h(Modal, {
        open: !!(hub && hub.open),
        title: hub && hub.repo ? hub.repo : '选择模型文件',
        sub: (hub && (hub.files || []).some((f) => f && f.format === 'Strata'))
          ? 'Strata 仓库已按「主模型 / 配套 PLE 表 / 分词器 / 视觉 / MTP 草稿」分组，推荐直接整套下载主模型 + 配套 PLE + 分词器。'
          : '选择适合你显存容量的量化文件下载到本地 Mods 目录。',
        icon: 'download',
        width: 620,
        testid: 'dnp-hub-picker',
        onClose: hubClose,
        footer: h(Btn, { label: '关闭', kind: 'secondary', onClick: hubClose }),
        children: hub && hub.open ? (
          hub.loading ? h('div', { className: 'hc-empty' }, h('span', { className: 'hc-spin' }), '正在读取仓库文件清单…')
            : (hub.files || []).length
              ? (() => {
                const roleOf = (f) => f.role || (f.ple ? 'ple' : (f.tokenizer ? 'tokenizer' : (f.mmproj ? 'vision' : (f.mtp ? 'mtp' : 'main'))))
                const allFiles = hub.files || []
                const isStrataHub = allFiles.some((f) => f && f.format === 'Strata')
                const groups = [
                  { id: 'main', title: '主模型（必选其一）' },
                  { id: 'ple', title: '配套 PLE / Engram 嵌入表（Strata 必需）' },
                  { id: 'tokenizer', title: isStrataHub ? '配套分词器（Tokenizer，Strata 必需）' : '配套配置与词表（ONNX 必需）' },
                  { id: 'vision', title: '可选视觉模块（Vision / mmproj）' },
                  { id: 'mtp', title: '可选加速模块（MTP / DFlash / Loop，按需选 1 个）' },
                ]
                const pleFiles = allFiles.filter((f) => roleOf(f) === 'ple').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const tokenizerFiles = allFiles.filter((f) => roleOf(f) === 'tokenizer')
                const tokenizerPaths = tokenizerFiles.reduce((acc, t) => acc.concat(Array.isArray(t.paths) && t.paths.length ? t.paths : (t.path ? [t.path] : [])), [])
                const tokenizerSize = tokenizerFiles.reduce((sum, t) => sum + (Number(t.size) || 0), 0)
                const mtpFiles = allFiles.filter((f) => roleOf(f) === 'mtp').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const visionFiles = allFiles.filter((f) => roleOf(f) === 'vision').sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
                const defaultMtpFile = mtpFiles.find((m) => !/ptq/i.test(m.path)) || mtpFiles[0] || null
                const defaultVisionFile = visionFiles[0] || null
                const pleChoice = hub.pleChoice || 'auto'
                const includeMtp = hub.includeMtp !== false
                const includeVision = hub.includeVision === true
                const pickedMtpFile = includeMtp
                  ? (mtpFiles.find((m) => m.path === hub.mtpPath) || defaultMtpFile)
                  : null
                const pickedVisionFile = includeVision
                  ? (visionFiles.find((v) => v.path === hub.visionPath) || defaultVisionFile)
                  : null
                const presentGroups = groups.filter((g) => allFiles.some((f) => roleOf(f) === g.id))
                const showHeaders = presentGroups.length > 1
                const pleTagOf = (p) => {
                  const name = String(p.label || p.path || '')
                  if (/q8/i.test(name)) return 'Q8'
                  if (/q4/i.test(name)) return 'Q4'
                  return p.quant || name.replace(/^.*[\\/]/, '')
                }
                const bundleOptsPanel = (pleFiles.length > 0 || mtpFiles.length > 0 || visionFiles.length > 0)
                  ? h('div', {
                    'data-testid': 'dnp-hub-bundle-opts',
                    style: {
                      display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px',
                      border: '1px solid var(--hc-line)', borderRadius: 10, background: 'var(--hc-inset)',
                    },
                  },
                  h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink)' } }, '整套下载配置（点击主模型「整套下载」时生效）'),
                  pleFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
                    h('span', { style: { fontSize: 11.5, color: 'var(--hc-ink-2)', minWidth: 88 } }, 'NG / PLE 精度：'),
                    h('button', {
                      type: 'button',
                      className: 'hc-seg-btn' + (pleChoice === 'auto' ? ' is-active' : ''),
                      'data-testid': 'dnp-hub-ple-auto',
                      onClick: () => setHub && setHub((prev) => ({ ...prev, pleChoice: 'auto' })),
                    }, '自动推荐'),
                    pleFiles.map((p) => {
                      const tag = pleTagOf(p)
                      const tid = /q8/i.test(tag) ? 'dnp-hub-ple-q8' : (/q4/i.test(tag) ? 'dnp-hub-ple-q4' : undefined)
                      return h('button', {
                        key: p.path,
                        type: 'button',
                        className: 'hc-seg-btn' + (pleChoice === p.path ? ' is-active' : ''),
                        'data-testid': tid,
                        title: p.label || p.path,
                        onClick: () => setHub && setHub((prev) => ({ ...prev, pleChoice: p.path })),
                      }, tag + '（' + hubSizeText(p.size) + '）')
                    })) : null,
                  mtpFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
                    h('label', { className: 'hc-route-check', style: { fontSize: 12 } },
                      h('input', {
                        type: 'checkbox',
                        'data-testid': 'dnp-hub-include-mtp',
                        checked: includeMtp,
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, includeMtp: e.target.checked })),
                      }),
                      h('span', null, '默认包含 MTP 投机解码模块')),
                    (includeMtp && mtpFiles.length > 1)
                      ? h('select', {
                        className: 'hc-select hc-select-sm',
                        'data-testid': 'dnp-hub-mtp-select',
                        value: (pickedMtpFile && pickedMtpFile.path) || '',
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, mtpPath: e.target.value })),
                      }, mtpFiles.map((m) => h('option', { key: m.path, value: m.path }, (m.label || m.path) + '（' + hubSizeText(m.size) + '）')))
                      : (pickedMtpFile ? h('span', { style: { fontSize: 11, color: 'var(--hc-ink-3)' } }, (pickedMtpFile.label || pickedMtpFile.path) + '（' + hubSizeText(pickedMtpFile.size) + '）') : null)) : null,
                  visionFiles.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
                    h('label', { className: 'hc-route-check', style: { fontSize: 12 } },
                      h('input', {
                        type: 'checkbox',
                        'data-testid': 'dnp-hub-include-vision',
                        checked: includeVision,
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, includeVision: e.target.checked })),
                      }),
                      h('span', null, '同时包含 Vision 视觉模块（mmproj）')),
                    (includeVision && visionFiles.length > 1)
                      ? h('select', {
                        className: 'hc-select hc-select-sm',
                        'data-testid': 'dnp-hub-vision-select',
                        value: (pickedVisionFile && pickedVisionFile.path) || '',
                        onChange: (e) => setHub && setHub((prev) => ({ ...prev, visionPath: e.target.value })),
                      }, visionFiles.map((v) => h('option', { key: v.path, value: v.path }, (v.label || v.path) + '（' + hubSizeText(v.size) + '）')))
                      : (pickedVisionFile ? h('span', { style: { fontSize: 11, color: 'var(--hc-ink-3)' } }, (pickedVisionFile.label || pickedVisionFile.path) + '（' + hubSizeText(pickedVisionFile.size) + '）') : null)) : null)
                  : null

                const renderFileRow = (f) => {
                  const isMainRole = roleOf(f) === 'main'
                  const isStrataMain = f.format === 'Strata' && isMainRole
                  const pickedPleFile = isStrataMain
                    ? (pleChoice === 'auto'
                      ? (pleFiles.find((p) => p.path === f.recommendedPle) || null)
                      : (pleFiles.find((p) => p.path === pleChoice) || null))
                    : null
                  const bundlePaths = []
                  const seenP = new Set()
                  const addBundlePath = (p) => { if (p && !seenP.has(p)) { seenP.add(p); bundlePaths.push(p) } }
                  const includeTokenizer = (isStrataMain || (f.format === 'ONNX' && isMainRole)) && tokenizerPaths.length > 0
                  if (isMainRole) {
                    if (Array.isArray(f.paths) && f.paths.length > 1) {
                      f.paths.forEach(addBundlePath)
                    } else {
                      addBundlePath(f.path)
                    }
                    if (pickedPleFile) addBundlePath(pickedPleFile.path)
                    if (includeTokenizer) tokenizerPaths.forEach(addBundlePath)
                    if (pickedVisionFile) addBundlePath(pickedVisionFile.path)
                    if (pickedMtpFile) addBundlePath(pickedMtpFile.path)
                  }
                  const hasExtras = !!(pickedPleFile || includeTokenizer || pickedVisionFile || pickedMtpFile)
                  const showBundle = isMainRole && hasExtras && bundlePaths.length > 1
                  const bundleParts = []
                  if (pickedPleFile) bundleParts.push(pleTagOf(pickedPleFile))
                  if (includeTokenizer) bundleParts.push(isStrataMain ? 'Tokenizer' : '配套配置')
                  if (pickedVisionFile) bundleParts.push('Vision')
                  if (pickedMtpFile) bundleParts.push('MTP')
                  const bundleTotal = (Number(f.size) || 0)
                    + (pickedPleFile ? Number(pickedPleFile.size) || 0 : 0)
                    + (includeTokenizer ? tokenizerSize : 0)
                    + (pickedVisionFile ? Number(pickedVisionFile.size) || 0 : 0)
                    + (pickedMtpFile ? Number(pickedMtpFile.size) || 0 : 0)
                  const bundleLabelNames = [f.label || f.name || f.path]
                    .concat(pickedPleFile ? [pickedPleFile.label || pickedPleFile.path] : [])
                    .concat(includeTokenizer ? ['Tokenizer'] : [])
                    .concat(pickedVisionFile ? [pickedVisionFile.label || pickedVisionFile.path] : [])
                    .concat(pickedMtpFile ? [pickedMtpFile.label || pickedMtpFile.path] : [])
                    .join(' + ')

                  const isInstalled = !!f.installed
                  const isResumable = !isInstalled && (!!f.resumable || Number(f.partBytes) > 0)
                  return h('div', { key: f.path || f.label || f.name, className: 'dnp-modal-line' },
                    h('div', { style: { minWidth: 0, flex: 1 } },
                      h('div', { style: { fontWeight: 620, overflowWrap: 'anywhere' } }, f.label || f.name || f.path),
                      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4, fontSize: 11, color: 'var(--hc-ink-3)' } },
                        isInstalled ? h(Pill, { tone: 'ok' }, '已下载') : null,
                        isResumable ? h(Pill, { tone: 'warn' }, '未完成' + (Number(f.partBytes) > 0 ? (' · 已下 ' + hubSizeText(f.partBytes)) : '')) : null,
                        f.format === 'Strata' ? h(Pill, { tone: 'neutral' }, 'Strata') : null,
                        f.quant ? h(Pill, { tone: 'neutral' }, f.quant) : null,
                        f.ple ? h(Pill, { tone: 'warn' }, 'PLE 配套') : null,
                        f.tokenizer ? h(Pill, { tone: 'warn' }, f.roleLabel || 'Tokenizer 必需') : null,
                        f.mmproj ? h(Pill, { tone: 'info' }, f.roleLabel || '视觉 mmproj') : null,
                        f.mtp ? h(Pill, { tone: 'neutral' }, f.roleLabel || '草稿 MTP') : null,
                        h('span', null, hubSizeText(f.size) + (f.shards > 1 ? (' · ' + f.shards + (f.tokenizer ? ' 个文件' : ' 个分片')) : '')),
                        showBundle
                          ? h('span', { style: { color: 'var(--hc-accent)' } }, '整套含：' + bundleParts.join(' + ') + '（共 ' + hubSizeText(bundleTotal) + '）')
                          : null)),
                    showBundle
                      ? h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                        h(Btn, { label: isResumable ? '继续主模型' : '仅主模型', kind: 'secondary', small: true, disabled: busy, onClick: () => hubDownload(f) }),
                        h(Btn, {
                          label: isResumable ? '继续整套' : '整套下载', kind: 'primary', small: true, icon: isResumable ? 'play' : 'download', disabled: busy, 'data-testid': 'dnp-hub-bundle-dl',
                          title: '同时下载：' + bundleLabelNames + '（共 ' + hubSizeText(bundleTotal) + '）',
                          onClick: () => hubDownload({
                            ...f,
                            label: bundleLabelNames,
                            paths: bundlePaths,
                          }),
                        }))
                      : h(Btn, {
                        label: isResumable ? '继续下载' : (isInstalled ? '重新校验' : '下载'),
                        kind: isInstalled ? 'secondary' : 'primary',
                        small: true,
                        icon: isResumable ? 'play' : 'download',
                        disabled: busy,
                        onClick: () => hubDownload(f),
                      }))
                }
                const offlineBanner = hub.offlineFallback
                  ? h('div', {
                    'data-testid': 'dnp-hub-offline-banner',
                    style: {
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                      padding: '10px 12px', border: '1px solid var(--hc-warn, var(--hc-line))', borderRadius: 10,
                    },
                  },
                  h('div', { style: { fontSize: 12, color: 'var(--hc-ink-2)' } },
                    '远端仓库文件列表暂时读取失败' + (hub.remoteError ? ('（' + hub.remoteError + '）') : '') + '，已列出本地未完成文件供直接续传。'),
                  openHubRepo ? h(Btn, { label: '重试读取', kind: 'secondary', small: true, 'data-testid': 'dnp-hub-retry', onClick: () => openHubRepo(hub.repo) }) : null)
                  : null
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                  offlineBanner,
                  bundleOptsPanel,
                  presentGroups.map((g) => h('div', { key: g.id, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    showHeaders ? h('div', { style: { fontSize: 12, fontWeight: 700, color: 'var(--hc-ink-2)', paddingLeft: 2 } }, g.title) : null,
                    allFiles.filter((f) => roleOf(f) === g.id).map(renderFileRow))))
              })()
              : hub.error
                ? h('div', { className: 'hc-empty', 'data-testid': 'dnp-hub-error', style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 } },
                  h('div', { style: { color: 'var(--hc-err)' } }, '读取仓库文件列表失败：' + hub.error),
                  openHubRepo ? h(Btn, { label: '重试读取文件列表', kind: 'primary', small: true, 'data-testid': 'dnp-hub-retry', onClick: () => openHubRepo(hub.repo) }) : null)
                : (hub.skippedWeights && hub.skippedWeights.count > 0)
                  ? (() => {
                    const fmts = Array.isArray(hub.skippedWeights.formats) && hub.skippedWeights.formats.length
                      ? hub.skippedWeights.formats.join(' / ')
                      : 'safetensors'
                    const rawLeaf = String(hub.repo || '').split('/').pop() || String(hub.repo || '')
                    const cleanLeaf = rawLeaf.replace(/-(FP8|FP16|BF16|INT8|INT4|Instruct|Base)$/i, '') || rawLeaf
                    return h('div', { className: 'hc-empty', 'data-testid': 'dnp-hub-raw-weights' },
                      h('div', null, `该仓库仅包含 ${fmts} 原始权重（共 ${hub.skippedWeights.count} 个文件），不含本插件可直接运行的 GGUF / Strata / ONNX / FLM 模型文件。`),
                      (typeof searchHub === 'function' && cleanLeaf)
                        ? h(Btn, {
                          label: '搜索同名 GGUF 量化仓库',
                          kind: 'primary',
                          small: true,
                          icon: 'search',
                          'data-testid': 'dnp-hub-search-gguf',
                          onClick: () => {
                            if (typeof hubClose === 'function') hubClose()
                            if (typeof setHubFilter === 'function') setHubFilter('gguf')
                            if (typeof setHubQuery === 'function') setHubQuery(cleanLeaf)
                            searchHub(cleanLeaf, 'gguf')
                          },
                        })
                        : null)
                  })()
                  : h('div', { className: 'hc-empty' }, '该仓库没有可下载的模型文件。')
        ) : null,
      })

      // 9. 开机自启动两步安全确认弹窗
      const bootModal = h(Modal, {
        open: !!bootDlg,
        title: bootDlg && bootDlg.step === 'disable' ? '关闭开机自启动' : '开启开机自启动',
        sub: bootDlg && bootDlg.step === 'confirm' ? '第二步：最终安全确认' : '第一步：了解行为',
        icon: 'shield',
        testid: 'dnp-boot-modal',
        onClose: () => setBootDlg(null),
        footer: bootDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => setBootDlg(null) }),
          h(Btn, {
            label: bootDlg.step === 'disable' ? '确认关闭' : (bootDlg.step === 'confirm' ? '确认开启' : '继续'),
            kind: bootDlg.step === 'disable' ? 'danger' : 'primary',
            disabled: busy || conflict,
            onClick: confirmBootAction,
          })) : null,
        children: bootDlg ? h(React.Fragment, null,
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('p', { style: { margin: 0, fontSize: 13, color: 'var(--hc-ink-2)' } },
          bootDlg.step === 'disable'
            ? '关闭后服务将随 DSH 主进程启动和退出。'
            : bootDlg.step === 'confirm'
              ? '确认在当前 Windows 登录会话注册开机自启动任务？（需要已设置固定端口）'
              : '开启后每次登录 Windows 会按当前配置自动拉起推理引擎和已启用的模型。')) : null,
      })

      // 10. 首次启动 / 更改计算基底向导（仅在真实首次空数据无 backendPref 或用户主动点「打开向导」时弹出）
      const wizPhysGpus = extractPhysGpus(health, backends)
      const isTrueFirstRun = !!(ctx.state && !c.computeBase && !c.backendPref && !(Array.isArray(c.slots) && c.slots.length) && wizPhysGpus.length && !baseWizardDismissed)
      const baseWizardOpen = !!(modals.baseWizard || isTrueFirstRun)
      const baseWizardModal = h(BaseWizardModal, {
        open: baseWizardOpen,
        physGpus: wizPhysGpus,
        backends,
        c,
        busy,
        conflict,
        error,
        onClose: () => {
          if (typeof setBaseWizardDismissed === 'function') setBaseWizardDismissed(true)
          setModals((m) => ({ ...m, baseWizard: false }))
        },
        onConfirm: (nextBase, nextGpu) => {
          if (typeof setBaseWizardDismissed === 'function') setBaseWizardDismissed(true)
          setModals((m) => ({ ...m, baseWizard: false }))
          const patch = {
            computeBase: nextBase,
            preferredGpu: nextGpu,
          }
          if (typeof setSettings === 'function') {
            setSettings((prev) => (prev ? { ...prev, computeBase: nextBase, preferredGpu: nextGpu } : prev))
          }
          post('config', { patch }, '锁定计算基底为 ' + nextBase.toUpperCase(), () => refresh(true))
        },
      })

      const slotBackendDlg = modals.slotBackend
      const isSbTts = !!(slotBackendDlg && slotBackendDlg.isTts)
      const slotBackendCandidates = (() => {
        if (!slotBackendDlg) return []
        if (isSbTts) {
          return [
            { id: 'auto', label: 'ONNX TTS · 自动选择' },
            { id: 'dml', label: 'ONNX TTS · DirectML（AMD / Intel / NVIDIA）' },
            { id: 'cuda', label: 'ONNX TTS · CUDA（NVIDIA 专用）' },
            { id: 'cpu', label: 'ONNX TTS · 纯 CPU（零显存占用）' },
          ]
        }
        const mPath = String(slotBackendDlg.model || '').replace(/\\/g, '/').toLowerCase()
        const curBe = String(slotBackendDlg.backend || '').toLowerCase()
        if (mPath.endsWith('.strata') || mPath.includes('/mods/strata/') || isStrataFramework(curBe)) {
          return MODES.filter((m) => isStrataFramework(m.id))
        }
        if (/\.gguf$/i.test(mPath) || curBe.startsWith('llamacpp')) {
          return [{ id: 'llamacpp', label: '跟随当前框架（自动）' }].concat(MODES.filter((m) => String(m.id || '').startsWith('llamacpp-')))
        }
        return MODES
      })()
      const isSbInstalled = (id) => {
        if (isSbTts || id === 'llamacpp') return true
        if (isStrataFramework(id)) {
          const inst = Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []
          return !!(backends && backends.strata && backends.strata.available && (inst.length === 0 || inst.includes(id)))
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === id && b.installed)
      }
      const slotBackendModal = h(Modal, {
        open: !!slotBackendDlg,
        title: '设置运行框架',
        sub: slotBackendDlg ? (slotBackendDlg.name + ' · 切换后下次启动生效') : '',
        icon: 'cpu',
        width: 460,
        testid: 'dnp-slot-backend-modal',
        onClose: () => closeModal('slotBackend'),
        footer: slotBackendDlg ? h(React.Fragment, null,
          h(Btn, { label: '取消', kind: 'secondary', onClick: () => closeModal('slotBackend') }),
          h(Btn, {
            label: '保存', kind: 'primary', icon: 'check',
            'data-testid': 'dnp-slot-backend-save',
            disabled: busy || conflict || !slotBackendDlg.backend,
            onClick: () => isSbTts
              ? post('config', { patch: { tts: { ...(c.tts || {}), provider: slotBackendDlg.backend } } }, '设置语音运行框架', () => {
                closeModal('slotBackend')
                refresh(true)
              })
              : post('slot/backend', { id: slotBackendDlg.id, backend: slotBackendDlg.backend }, '设置运行框架', () => {
                closeModal('slotBackend')
                refresh(true)
                refreshMultiSlots()
              }),
          })) : null,
        children: slotBackendDlg ? h('div', { className: 'hc-form-rows' },
          error ? h(Banner, { tone: 'err', title: '操作未完成' }, error) : null,
          h('div', { className: 'hc-form-row' },
            h('div', null,
              h('div', { className: 'hc-form-label' }, '目标运行框架'),
              h('div', { className: 'hc-form-hint' }, isSbTts
                ? '选择 ONNX Runtime 推理后端（保存后下次启动 TTS 生效）'
                : (c.computeBase
                  ? ('当前已锁定计算基底：' + String(c.computeBase).toUpperCase() + '（手动指定仅影响此模型）')
                  : '仅影响此模型下次启动时拉起的运行框架'))),
            h('select', {
              className: 'hc-select', 'data-testid': 'dnp-slot-backend-select',
              value: String(slotBackendDlg.backend || ''),
              disabled: busy,
              onChange: (e) => setModals((m) => ({ ...m, slotBackend: { ...m.slotBackend, backend: e.target.value } })),
            },
            slotBackendCandidates.map((m) => h('option', { key: m.id, value: m.id }, m.label + ((isSbTts || m.id === 'llamacpp') ? '' : (isSbInstalled(m.id) ? '（已安装）' : '（未安装）')))),
            slotBackendDlg.backend && !slotBackendCandidates.some((m) => m.id === slotBackendDlg.backend)
              ? h('option', { value: slotBackendDlg.backend }, slotBackendDlg.backend + '（当前值）')
              : null))) : null,
      })

      return h(React.Fragment, null, switchModal, addModal, argsModal, taskModal, idleModal, renameModal, installModal, hubModal, bootModal, baseWizardModal, slotBackendModal)
    }
