/**
 * 控制台样式保真样张（仅用于视觉核对，不参与测试）。
 * CSS 直接从 client.js 抽，不手抄，避免样张与真实面板漂移。
 *   node tools/console-sample.mjs <out.html> [dark]
 */
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const tokens = fs.readFileSync(new URL('../docs/tokens.css', import.meta.url), 'utf8')
const BT = String.fromCharCode(96)
const grab = (name) => {
  const mark = 'const ' + name + ' = String.raw' + BT
  const i = src.indexOf(mark)
  if (i < 0) return ''
  const start = i + mark.length
  let j = start
  while (j < src.length && !(src[j] === BT && src[j - 1] !== '\\')) j += 1
  return src.slice(start, j)
}
const css = grab('TOOLKIT_CSS') + grab('PANEL_CSS')

const dark = process.argv[3] === 'dark'
const out = process.argv[2] || 'console-sample.html'

// 一条 60 点的假曲线：利用率先扬后抑，显存缓慢爬升
const N = 60
const util = Array.from({ length: N }, (_, i) => Math.round(18 + 62 * Math.exp(-Math.pow((i - 34) / 13, 2)) + ((i * 7) % 9) - 4))
const vram = Array.from({ length: N }, (_, i) => Math.round(41 + i * 0.42 + ((i * 3) % 5) - 2))
const W = 320, H = 92, PAD = 5
const xAt = (i) => (W - ((N - 1 - i) / (N - 1)) * W).toFixed(1)
const yAt = (v) => (H - PAD - (Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2)).toFixed(1)
const pathOf = (arr) => arr.map((v, i) => (i ? 'L' : 'M') + xAt(i) + ' ' + yAt(v)).join(' ')
const grid = [25, 50, 75].map((g) => `<line class="dnp-chart-grid" x1="0" x2="${W}" y1="${yAt(g)}" y2="${yAt(g)}"/>`).join('')

const spark = (arr, tone) => {
  const max = Math.max(...arr), min = Math.min(...arr), span = (max - min) || 1
  const d = arr.map((v, i) => (i ? 'L' : 'M') + ((i / (arr.length - 1)) * 100).toFixed(1) + ' ' + (18 - ((v - min) / span) * 16).toFixed(1)).join(' ')
  return `<svg class="dnp-spark" viewBox="0 0 100 20" preserveAspectRatio="none" aria-hidden="true"><path class="dnp-spark-line" data-tone="${tone}" d="${d}"/></svg>`
}

const tile = (o) => `<div class="dnp-tile" data-tone="${o.tone || ''}">
  <div class="dnp-tile-top"><span class="dnp-tile-val${o.value == null ? ' is-empty' : ''}">${o.value == null ? '—' : o.value}</span>${o.value == null ? '' : `<span class="dnp-tile-unit">${o.unit || ''}</span>`}</div>
  <div class="dnp-tile-label">${o.label}</div>
  ${o.note ? `<div class="dnp-tile-note" title="${o.note}">${o.note}</div>` : ''}
  ${spark(o.spark, o.tone)}
</div>`

const html = `<!doctype html><meta charset="utf-8"><title>控制台样张</title>
<style>${tokens}</style>
<style>${css}</style>
<style>body{margin:0;padding:18px;background:var(--dsw-alias-bg-base);font-family:var(--dsw-font-family)}</style>
<body${dark ? ' data-ds-dark-theme' : ''}>
<div class="nui-page" style="max-width:860px;margin:0 auto">
  <section class="nui-card" data-testid="dnp-console-card">
    <div class="nui-card-head">实时遥测<span class="nui-spacer"></span><span class="dnp-console-src">数据源：nvidia-smi · 每 2 秒采样</span></div>
    <div class="nui-card-body">
      <div class="dnp-tele">
        ${tile({ label: '利用率', value: '73', unit: '%', tone: 'warn', spark: util })}
        ${tile({ label: '显存占用', value: '64.2', unit: '%', note: '10272 / 16384 MiB', tone: 'ok', spark: vram })}
        ${tile({ label: '温度', value: '71', unit: '°C', tone: 'ok', spark: util.map((v) => v - 6) })}
        ${tile({ label: '功耗', value: '248.5', unit: 'W', tone: '', spark: util.map((v) => v * 3) })}
        ${tile({ label: '并发请求', value: '3', unit: '', note: '正在处理', tone: 'info', spark: util.map((v) => v % 7) })}
      </div>
      <div class="dnp-flow is-live" data-testid="dnp-flow">
        <div class="dnp-flow-node is-on"><span class="dnp-flow-name">模型</span><span class="dnp-flow-sub">3 / 5 已加载</span></div>
        <span class="dnp-flow-link" aria-hidden="true"><i></i></span>
        <div class="dnp-flow-node is-on" data-tone="ok"><span class="dnp-flow-name">CUDA</span><span class="dnp-flow-sub">NVIDIA GPU</span></div>
        <span class="dnp-flow-link" aria-hidden="true"><i></i></span>
        <div class="dnp-flow-node is-on" data-tone="ok"><span class="dnp-flow-name">OpenAI 端点</span><span class="dnp-flow-sub">127.0.0.1:47300</span></div>
      </div>
      <div class="dnp-chart-head">
        <span class="dnp-chart-key is-util"><i></i>利用率 <b>73%</b></span>
        <span class="dnp-chart-key is-vram"><i></i>显存 <b>64%</b></span>
        <span>最近 60 次采样</span>
      </div>
      <svg class="dnp-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="曲线">
        ${grid}
        <path class="dnp-chart-line is-util" d="${pathOf(util)}"/>
        <path class="dnp-chart-line is-vram" d="${pathOf(vram)}"/>
      </svg>
    </div>
  </section>

  <section class="nui-card" style="margin-top:14px">
    <div class="nui-card-head">槽位行 · 忙碌态</div>
    <div class="nui-card-body">
      <div class="dnp-slot is-busy"><span class="nui-dot info is-live"></span><span class="dnp-slot-name"><span class="dnp-slot-role">chat</span><span class="dnp-slot-name-text">Ling-3.0-tiny-abliterated-APEX-I</span><span class="dnp-slot-state-inline"> · 已就绪</span></span><span class="dnp-slot-frame">CUDA</span></div>
      <div class="dnp-slot"><span class="nui-dot ok is-live"></span><span class="dnp-slot-name"><span class="dnp-slot-role">translate</span><span class="dnp-slot-name-text">Index-Translate-omni-2B.Q4_K_S</span><span class="dnp-slot-state-inline"> · 已就绪</span></span><span class="dnp-slot-frame">CUDA</span></div>
    </div>
  </section>

  <section class="nui-card" style="margin-top:14px">
    <div class="nui-card-head">阶段灯带</div>
    <div class="nui-card-body">
      <div class="dnp-hero"><div class="dnp-lamp"><div class="dnp-lamp-track"><span class="dnp-lamp-seg is-on info"></span><span class="dnp-lamp-seg is-on info is-active"></span><span class="dnp-lamp-seg"></span></div></div><span class="dnp-hero-text">模型正在加载</span></div>
    </div>
  </section>

  <section class="nui-card" style="margin-top:14px">
    <div class="nui-card-head">空态 · NPU 无利用率</div>
    <div class="nui-card-body">
      <div class="dnp-tele">
        ${tile({ label: '利用率', value: null, note: 'NPU 无公开接口', tone: '', spark: [] })}
        ${tile({ label: '显存占用', value: null, note: '此框架不提供', tone: '', spark: [] })}
        ${tile({ label: '温度', value: null, note: '此框架不提供', tone: '', spark: [] })}
        ${tile({ label: '并发请求', value: '0', note: '空闲', tone: '', spark: [0, 0] })}
      </div>
      <div class="dnp-flow">
        <div class="dnp-flow-node"><span class="dnp-flow-name">模型</span><span class="dnp-flow-sub">尚未挂载</span></div>
        <span class="dnp-flow-link" aria-hidden="true"><i></i></span>
        <div class="dnp-flow-node"><span class="dnp-flow-name">FLM</span><span class="dnp-flow-sub">NPU</span></div>
        <span class="dnp-flow-link" aria-hidden="true"><i></i></span>
        <div class="dnp-flow-node"><span class="dnp-flow-name">OpenAI 端点</span><span class="dnp-flow-sub">未监听</span></div>
      </div>
      <div class="dnp-chart-empty" style="margin-top:10px">正在采集，首次读数到达后开始绘制曲线。</div>
    </div>
  </section>
</div>
</body>`

fs.writeFileSync(out, html)
console.log('written', out)
