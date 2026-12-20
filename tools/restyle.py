import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

start = s.index('const css = `')
end = s.index('`\n\n    function ensureStyle()')

new_css = '''const css = `
/* 版式照 dsh-connect-workbuddy 的设计语言：DSH 的 --dsw-alias-* 令牌、
   10px 卡片圆角、1px 边框、行内发丝分隔、小标题 + 右侧操作。 */
.dnp-page {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px 0 40px; max-width: 980px;
  color: var(--dsw-alias-label-primary, #e6e6e6);
  font-size: 13px; line-height: 1.6;
}

.dnp-head h1 { font-size: 16px; font-weight: 600; margin: 0 0 4px; line-height: 22px; }
.dnp-head p { margin: 0 0 4px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #999); }

.dnp-card {
  border: 1px solid var(--dsw-alias-border-l2, #36373b);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dnp-card > h2 {
  margin: 0 0 2px; font-size: 14px; font-weight: 600; line-height: 20px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.dnp-card > h2 .dnp-sub {
  font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-tertiary, #999);
}

.dnp-sec {
  margin: 14px 0 0; padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2, #36373b);
  font-size: 12px; font-weight: 600; letter-spacing: .02em;
  color: var(--dsw-alias-label-tertiary, #999);
  text-transform: none;
}

.dnp-row {
  display: flex; gap: 14px; align-items: flex-start;
  padding: 9px 0;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16));
}
.dnp-row:first-of-type { border-top: none; padding-top: 4px; }
.dnp-label {
  width: 104px; flex: 0 0 104px; padding-top: 6px; text-align: right;
  font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #999);
}
.dnp-body { flex: 1; min-width: 0; }

.dnp-input {
  width: 100%; box-sizing: border-box; padding: 6px 9px;
  font: inherit; font-size: 13px; line-height: 20px;
  color: var(--dsw-alias-label-primary, #e6e6e6);
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06));
  border: 1px solid var(--dsw-alias-border-l2, #36373b);
  border-radius: 8px;
}
.dnp-input:focus {
  outline: none;
  border-color: var(--dsw-alias-brand-primary, #5686fe);
}

.dnp-hint {
  margin-top: 5px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #999);
}

.dnp-btn {
  padding: 5px 14px; font: inherit; font-size: 13px; line-height: 1.5;
  border-radius: 8px; cursor: pointer;
  color: var(--dsw-alias-label-secondary, #c6c9d0);
  border: 1px solid var(--dsw-alias-border-l2, #36373b);
  background: transparent; white-space: nowrap;
}
.dnp-btn:hover:not(:disabled) { color: var(--dsw-alias-label-primary, #e6e6e6); }
.dnp-btn:disabled { opacity: .4; cursor: default; }
.dnp-btn[data-primary] {
  background: var(--dsw-alias-label-primary, #e6e6e6);
  color: var(--dsw-alias-bg-layer-3, #1b1d22);
  border-color: transparent;
}

.dnp-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 2px 10px; border-radius: 999px; font-size: 12px; line-height: 20px;
  border: 1px solid var(--dsw-alias-border-l2, #36373b);
  color: var(--dsw-alias-label-secondary, #c6c9d0);
}
.dnp-pill i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .4; }
.dnp-pill.on { color: #2ea043; border-color: rgba(46,160,67,.45); }
.dnp-pill.on i { opacity: 1; }
.dnp-pill.off { color: var(--dsw-alias-state-warn-primary, #f59e0b); border-color: rgba(245,158,11,.4); }
.dnp-summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 2px; }

.dnp-list {
  margin-top: 10px; border: 1px solid var(--dsw-alias-border-l2, #36373b);
  border-radius: 10px; overflow: hidden;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.05));
}
.dnp-item {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-top: 1px solid var(--dsw-alias-border-l2, #36373b);
}
.dnp-item:first-child { border-top: none; }
.dnp-item-main { flex: 1; min-width: 0; }
.dnp-item-title { font-size: 13px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dnp-item-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #999); }

.dnp-slot { padding: 12px 0; border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16)); }
.dnp-slot:first-of-type { border-top: none; }
.dnp-slot-head { display: flex; align-items: center; gap: 10px; margin-bottom: 9px; font-size: 13px; }
.dnp-slot-head strong { font-weight: 600; }

.dnp-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #999); }
.dnp-dot { font-size: 12px; color: var(--dsw-alias-label-tertiary, #999); }
.dnp-grid { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.dnp-field { display: flex; flex-direction: column; gap: 4px; }
.dnp-field > span { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #999); }
.dnp-check { display: flex; align-items: center; gap: 6px; font-size: 12.5px; padding-bottom: 7px; }

.dnp-actions {
  display: flex; align-items: center; gap: 10px; margin-top: 4px;
  padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2, #36373b);
}
.dnp-note { font-size: 12px; color: var(--dsw-alias-label-tertiary, #999); }
.dnp-err { font-size: 12px; color: #e5534b; }
'''

s = s[:start] + new_css + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('stylesheet replaced with dsm design language')
