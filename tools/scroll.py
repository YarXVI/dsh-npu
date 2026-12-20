import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

old = """.dnp-page {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px 0 40px; max-width: 980px; margin: 0 auto;
  color: var(--dsw-alias-label-primary, #e6e6e6);
  font-size: 13px; line-height: 1.6;
}"""

new = """.dnp-page {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px 0 40px; max-width: 980px; margin: 0 auto;
  color: var(--dsw-alias-label-primary, #e6e6e6);
  font-size: 13px; line-height: 1.6;
  /* 自己管滚动：外壳不一定给面板一个可滚动的容器，
     内容一长就停在视口下面滚不动。min() 同时受父容器和视口约束，
     不会把底部按钮顶到窗口外面。 */
  box-sizing: border-box;
  max-height: min(100%, 100dvh);
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}"""

assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('panel scroll enabled')
