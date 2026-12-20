import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# ---------- 1) 样式：可读性 ----------
rep(""".dnp-page { padding: 18px 22px 40px; max-width: 940px; }""",
    """.dnp-page { padding: 20px 26px 48px; max-width: 1080px; }
  .dnp-sec { margin-top: 18px; }
  .dnp-sec > h2 {
    font-size: 12px; font-weight: 600; letter-spacing: .04em;
    text-transform: uppercase; opacity: .5; margin: 0 0 2px;
  }""",
    'page')

rep(""".dnp-label { width: 148px; flex: 0 0 148px; font-size: 12px; opacity: .72; padding-top: 7px; }""",
    """.dnp-label {
    width: 112px; flex: 0 0 112px; font-size: 12.5px; opacity: .62;
    padding-top: 8px; text-align: right; line-height: 1.5;
  }""",
    'label')

rep(""".dnp-row { display: flex; gap: 16px; align-items: flex-start; padding: 9px 0; border-top: 1px solid""",
    """.dnp-row { display: flex; gap: 14px; align-items: flex-start; padding: 10px 0; border-top: 1px solid""",
    'row')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('css tightened')
