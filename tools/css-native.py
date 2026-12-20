import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

start = s.index('const css = `')
end = s.index('`\n\n    function ensureStyle()')

new_css = '''const css = `
/* DSH 原生设置面板风格：无卡片，整宽行 + 发丝分隔，右侧填充药丸。
   深浅色跟随系统；--dnp 前缀避免与外壳变量撞名。 */
.dnp-page {
  --hr: rgba(255, 255, 255, .07);
  --title: #e8e9ec; --desc: #8a8f98; --body: #d7dade;
  --pill-bg: #2b2d31; --pill-bg-hover: #33363b; --pill-fg: #d7dade;
  --track: #3a3d43; --ok: #2ea06b; --brand: #4d7cff;
  --danger: #e0645c; --badge: rgba(77, 124, 255, .16);
  --badge-ok: rgba(46, 160, 107, .16);
  color-scheme: dark;
}
@media (prefers-color-scheme: light) {
  .dnp-page {
    --hr: rgba(0, 0, 0, .08);
    --title: #1c1d20; --desc: #8b9099; --body: #33363b;
    --pill-bg: #f1f2f4; --pill-bg-hover: #e8e9ec; --pill-fg: #33363b;
    --track: #d8dade; --ok: #22a06b; --brand: #2f6fed;
    --danger: #c0453c; --badge: rgba(47, 111, 237, .12);
    --badge-ok: rgba(34, 160, 107, .12);
    color-scheme: light;
  }
}
html[data-dnp-theme="dark"] .dnp-page {
  --hr: rgba(255, 255, 255, .07);
  --title: #e8e9ec; --desc: #8a8f98; --body: #d7dade;
  --pill-bg: #2b2d31; --pill-bg-hover: #33363b; --pill-fg: #d7dade;
  --track: #3a3d43; --ok: #2ea06b; --brand: #4d7cff;
  --danger: #e0645c; --badge: rgba(77, 124, 255, .16);
  --badge-ok: rgba(46, 160, 107, .16); color-scheme: dark;
}
html[data-dnp-theme="light"] .dnp-page {
  --hr: rgba(0, 0, 0, .08);
  --title: #1c1d20; --desc: #8b9099; --body: #33363b;
  --pill-bg: #f1f2f4; --pill-bg-hover: #e8e9ec; --pill-fg: #33363b;
  --track: #d8dade; --ok: #22a06b; --brand: #2f6fed;
  --danger: #c0453c; --badge: rgba(47, 111, 237, .12);
  --badge-ok: rgba(34, 160, 107, .12); color-scheme: light;
}

.dnp-page {
  color: var(--body);
  padding: 14px 20px 40px; box-sizing: border-box;
  max-height: min(100%, 100dvh); overflow-y: auto; overscroll-behavior: contain;
  font-size: 14px; line-height: 1.55;
  background: transparent;
}
.dnp-wrap { max-width: 640px; margin: 0 auto; }

.dnp-h1 { margin: 4px 0 12px; font-size: 17px; font-weight: 600; color: var(--title); }
.dnp-h2 { margin: 20px 0 6px; padding: 0; font-size: 13px; font-weight: 600; color: var(--title); background: none; }

/* 无卡片：容器只是分组边界 */
.dnp-card { background: transparent; border: 0; border-radius: 0; overflow: visible; }

.dnp-row { display: flex; align-items: center; gap: 16px; padding: 13px 0; border-top: 1px solid var(--hr); }
.dnp-row-main { flex: 1; min-width: 0; }
.dnp-row-title { display: flex; align-items: center; gap: 7px; font-size: 13.5px; font-weight: 500; color: var(--title); line-height: 1.45; }
.dnp-row-desc { margin-top: 2px; font-size: 12px; color: var(--desc); line-height: 1.5; word-break: break-all; }
.dnp-row-ctl { flex: none; display: flex; align-items: center; gap: 8px; }

/* 开关：34x20 药丸 */
.dnp-switch { width: 34px; height: 20px; border-radius: 999px; background: var(--track); position: relative; flex: none; cursor: pointer; border: 0; padding: 0; }
.dnp-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25); }
.dnp-switch.on { background: var(--ok); }
.dnp-switch.on::after { left: auto; right: 2px; }
.dnp-switch:disabled { opacity: .45; cursor: default; }

/* 徽标 */
.dnp-tag { font-size: 11px; line-height: 17px; padding: 0 6px; border-radius: 5px; background: var(--badge); color: var(--brand); font-weight: 500; white-space: nowrap; }
.dnp-tag.ok { background: var(--badge-ok); color: var(--ok); }
.dnp-tag.mute { background: var(--pill-bg); color: var(--desc); }

/* 填充药丸按钮 */
.dnp-btn { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 13px; line-height: 1.5;
  padding: 5px 11px; border-radius: 8px; border: 0; background: var(--pill-bg); color: var(--pill-fg); cursor: pointer; white-space: nowrap; }
.dnp-btn:hover:not(:disabled) { background: var(--pill-bg-hover); }
.dnp-btn:disabled { opacity: .45; cursor: default; }
.dnp-btn.primary { background: var(--brand); color: #fff; }
.dnp-btn.small { padding: 3px 9px; font-size: 12px; border-radius: 7px; }
.dnp-btn.dnp-del { background: transparent; color: var(--danger); padding-left: 4px; padding-right: 4px; }
.dnp-btn.dnp-del:hover:not(:disabled) { background: transparent; color: var(--danger); text-decoration: underline; }

/* 输入：同药丸色调，聚焦才描边 */
.dnp-input, .dnp-select { font: inherit; font-size: 13px; color: var(--body);
  border: 1px solid transparent; border-radius: 8px; padding: 5px 10px; background: var(--pill-bg); box-sizing: border-box; }
.dnp-input:focus, .dnp-select:focus { outline: none; border-color: var(--brand); }
.dnp-select { appearance: none; padding-right: 24px;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='5'><path d='M1 1l3 3 3-3' stroke='%238a8f98' stroke-width='1.3' fill='none' stroke-linecap='round'/></svg>");
  background-repeat: no-repeat; background-position: right 9px center; }

.dnp-chev { color: var(--desc); font-size: 10px; width: 14px; text-align: center; cursor: pointer; user-select: none; }

/* 展开区：缩进 + 略深一档的小块 */
.dnp-sub { padding: 2px 0 10px 16px; }
.dnp-sub-head { font-size: 11.5px; color: var(--desc); padding: 2px 0 8px; word-break: break-all; }
.dnp-model { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 9px;
  background: var(--pill-bg); margin-bottom: 6px; }
.dnp-model-main { flex: 1; min-width: 0; }
.dnp-model-name { font-size: 13px; color: var(--title); word-break: break-all; }
.dnp-model-meta { font-size: 11.5px; color: var(--desc); margin-top: 1px; word-break: break-all; }
.dnp-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); flex: none; }
.dnp-dot.off { background: var(--track); }

.dnp-import { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 9px;
  border: 1px dashed var(--hr); cursor: pointer; margin-top: 2px; }
.dnp-import:hover { border-color: var(--brand); }
.dnp-import-icon { width: 18px; height: 18px; border-radius: 50%; background: var(--badge); color: var(--brand);
  display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 600; flex: none; }
.dnp-import-main { flex: 1; min-width: 0; }
.dnp-import-name { font-size: 13px; color: var(--title); }
.dnp-import-meta { font-size: 11.5px; color: var(--desc); }

.dnp-hint { margin: 10px 0 0; font-size: 12px; color: var(--desc); }
.dnp-err { margin: 10px 0 0; font-size: 12px; color: var(--danger); }
.dnp-note { margin: 10px 0 0; font-size: 12px; color: var(--desc); }
.dnp-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--desc); word-break: break-all; }
'''

s = s[:start] + new_css + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client css -> native style')
