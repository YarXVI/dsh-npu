import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 提示字再放大一点、状态徽标样式
rep(""".dnp-hint { font-size: 11.5px; opacity: .55; margin-top: 5px; line-height: 1.5; }""",
    """.dnp-hint { font-size: 12px; opacity: .58; margin-top: 5px; line-height: 1.6; }
  .dnp-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 10px; border-radius: 999px; font-size: 12px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  }
  .dnp-pill i { width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: .45; }
  .dnp-pill.on { color: #2ea043; border-color: color-mix(in srgb, #2ea043 45%, transparent); }
  .dnp-pill.on i { opacity: 1; }
  .dnp-pill.off { color: #d29922; border-color: color-mix(in srgb, #d29922 45%, transparent); }
  .dnp-summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 2px; }
  .dnp-kv { font-size: 13px; line-height: 1.7; }
  .dnp-kv b { font-weight: 600; opacity: .9; }
  .dnp-empty {
    padding: 12px 14px; border-radius: 8px; font-size: 12.5px; line-height: 1.6;
    border: 1px dashed color-mix(in srgb, currentColor 25%, transparent); opacity: .75;
  }""",
    'hint')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('pill + empty styles added')
