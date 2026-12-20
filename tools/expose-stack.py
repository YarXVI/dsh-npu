import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

old = """    } catch (e) {
      log(`面板接口出错：${(e && e.stack) || e}`)
      json(500, { ok: false, error: { message: String((e && e.message) || e) } })
    }"""
new = """    } catch (e) {
      log(`面板接口出错：${(e && e.stack) || e}`)
      json(500, {
        ok: false,
        error: { message: String((e && e.message) || e) },
        stack: String((e && e.stack) || '').split('\\n').slice(0, 6)
      })
    }"""
assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('stack exposed in error payload (debug)')
