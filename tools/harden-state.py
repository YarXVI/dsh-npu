import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

# 面板出错时把堆栈写进日志，并给前端一句人话（原来的 500 只有 message，排障很痛苦）
old = """    } catch (e) {
      json(500, { ok: false, error: { message: String((e && e.message) || e) } })
    }
  }"""
new = """    } catch (e) {
      log(`面板接口出错：${(e && e.stack) || e}`)
      json(500, { ok: false, error: { message: String((e && e.message) || e) } })
    }
  }"""
assert old in s, 'catch anchor'
s = s.replace(old, new, 1)

# /state 里模型清单失败不该拖垮整个状态
old2 = """          models: await listModels(cfg.exePath)"""
new2 = """          models: await listModels(cfg.exePath).catch(() => [])"""
assert old2 in s, 'models anchor'
s = s.replace(old2, new2, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('state hardened + error logging')
