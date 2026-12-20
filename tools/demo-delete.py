import io

p = 'D:/工作区/dsh-npu/docs/ui-demo.html'
s = io.open(p, encoding='utf-8').read()

# 1) 样式：删除按钮
s = s.replace("  .btn.primary { background: var(--primary-bg); color: var(--primary-fg); border-color: transparent; }",
"""  .btn.primary { background: var(--primary-bg); color: var(--primary-fg); border-color: transparent; }
  .btn.del { color: #c0453c; border-color: transparent; background: transparent; padding-left: 6px; padding-right: 6px; }
  .btn.del:hover { color: #e5534b; border-color: currentColor; }""", 1)

# 2) FLM 的三个模型行加删除
s = s.replace("""        <span class="tag ok">使用中</span>
      </div>""",
"""        <span class="tag ok">使用中</span>
        <button class="btn del">删除</button>
      </div>""", 1)

s = s.replace("""          <div class="model-meta">专职翻译 · 1K 上下文 · 数字日期保真最好</div>
        </div>
        <button class="btn">用这个</button>""",
"""          <div class="model-meta">专职翻译 · 1K 上下文 · 数字日期保真最好</div>
        </div>
        <button class="btn">用这个</button>
        <button class="btn del">删除</button>""", 1)

s = s.replace("""          <div class="model-meta">语义检索 · 768 维 · 挂在对话进程上</div>
        </div>
        <button class="btn">用这个</button>""",
"""          <div class="model-meta">语义检索 · 768 维 · 挂在对话进程上</div>
        </div>
        <button class="btn">用这个</button>
        <button class="btn del">删除</button>""", 1)

# 3) llama 的两个 gguf 行加删除
s = s.replace("""          <div class="model-meta">940 MB · Q4_K_M · 1.5B</div>
        </div>
        <button class="btn">用这个</button>""",
"""          <div class="model-meta">940 MB · Q4_K_M · 1.5B</div>
        </div>
        <button class="btn">用这个</button>
        <button class="btn del">删除</button>""", 1)

s = s.replace("""          <div class="model-meta">1.2 GB · Q8_0 · 1B</div>
        </div>
        <button class="btn">用这个</button>""",
"""          <div class="model-meta">1.2 GB · Q8_0 · 1B</div>
        </div>
        <button class="btn">用这个</button>
        <button class="btn del">删除</button>""", 1)

# 4) ROCm 改成「展开但空模型」的例子，只有导入按钮
s = s.replace("""    <div class="row">
      <div class="row-main">
        <div class="row-title">llama.cpp · ROCm</div>
        <div class="row-desc">AMD 显卡 · 252 MB · 核显通常识别不到</div>
      </div>
      <div class="row-ctl"><button class="btn">下载</button></div>
    </div>""",
"""    <div class="row">
      <div class="row-main">
        <div class="row-title">llama.cpp · ROCm</div>
        <div class="row-desc">已安装 · 252 MB · 还没有模型</div>
      </div>
      <div class="row-ctl"><span class="switch"></span><span class="chev">▴</span></div>
    </div>
    <div class="sub">
      <div class="sub-head">mods 目录 · D:\\dsh-npu-data\\mods</div>
      <div class="import">
        <span class="import-icon">＋</span>
        <div class="import-main">
          <div class="import-name">导入模型</div>
          <div class="import-meta">这个框架下还没有模型，放一个 .gguf 进来就会出现在上面</div>
        </div>
        <button class="btn">打开文件夹</button>
      </div>
    </div>""", 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('demo updated: delete + empty state')
