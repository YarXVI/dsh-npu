import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 引入
rep("import { NpuSupervisor } from './lib/supervisor.mjs'",
    "import { NpuSupervisor } from './lib/supervisor.mjs'\nimport { BackendService } from './lib/backend-service.mjs'",
    'import')

# 2) 实例：数据根目录跟着配置文件走
rep("  /** 只拉起代理，不加载模型；重复调用复用同一个实例 */",
    """  /**
   * 后端服务：探测硬件、排链、选后端、管 mods 目录。
   * 数据根目录默认在配置文件旁边，允许用户在面板里改。
   */
  let backend = null
  function backendService() {
    if (backend) return backend
    const root = (cfg.dataRoot && String(cfg.dataRoot)) ||
      (cfg.configFile ? path.dirname(cfg.configFile) : path.join(os.homedir(), '.dsh'))
    backend = new BackendService({ root, log })
    return backend
  }

  /** 只拉起代理，不加载模型；重复调用复用同一个实例 */""",
    'service')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index: backend service wired')
