import io

p = 'D:/工作区/dsh-npu/docs/ui-demo.html'
s = io.open(p, encoding='utf-8').read()

anchor = '  /* 手动切换（演示用） */\n  html[data-theme="dark"] {'
light = '''  /* 手动切换（演示用）：light 要显式覆盖，否则会被系统深色媒体查询盖掉 */
  html[data-theme="light"] {
    --bg: #f4f5f7; --card: #ffffff; --sub: #fafbfc;
    --line: #ececee; --line-soft: #f2f3f5;
    --title: #1a1a1a; --desc: #9a9ea6; --body: #3d4046;
    --accent: #2f6fed; --ok: #22a06b;
    --off-track: #e3e5e8;
    --input-bg: #ffffff; --input-border: #e2e4e8;
    --btn-bg: #ffffff; --btn-fg: #4a4d54;
    --primary-bg: #1a1a1a; --primary-fg: #ffffff;
    --tag-bg: #eef4ff; --tag-ok-bg: #e8f6ef;
    --tag-mute-bg: #f2f3f5; --tag-mute-fg: #8b9099;
    --model-bg: #ffffff;
    --shadow: 0 1px 2px rgba(16, 24, 40, .03);
    color-scheme: light;
  }
''' + anchor

assert anchor in s
s = s.replace(anchor, light, 1)

# dark 也标注 color-scheme，让原生控件（下拉、滚动条）跟着变
s = s.replace('''    --model-bg: #24262a;
    --shadow: 0 1px 2px rgba(0, 0, 0, .3);
  }

  * { box-sizing: border-box; }''', '''    --model-bg: #24262a;
    --shadow: 0 1px 2px rgba(0, 0, 0, .3);
    color-scheme: dark;
  }

  * { box-sizing: border-box; }''', 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('light override added')
