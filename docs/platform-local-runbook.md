# 模型集成平台 · 本机全链路演练

把商业化三件套全部跑在**你自己这台电脑上**,完整链路当场可见。

## 一、跑起来

```powershell
# 1. 构建(首次)
npm run build --workspace=@hermes/router
node apps/platform/scripts/build.mjs

# 2. 起三件套
powershell -ExecutionPolicy Bypass -File scripts\start-local-stack.ps1
```

脚本会打印:

- **控制台地址** —— 管理员可视化后台,浏览器打开就行
- **桌面端要连的调度服务地址** —— 填进桌面端「月牙调度」槽位
- **平台管理令牌** —— 进控制台要填它
- **账本文件路径** —— 桌面端与平台共用同一份,是唯一真源

## 二、完整链路

```
月牙桥边 Hermes(桌面端)
   │  填平台发的令牌(yy_ 开头)
   ▼
Hermes Core(调度中枢)
   │  yueya/auto 等角色模型名
   ▼
调度服务 apps/router        ← 你电脑上,端口 8787
   │  选型 · 熔断 · 计费(乘售价倍率)
   ▼
模型集成平台 apps/platform  ← 你电脑上,端口 8788
   │  同一个 SQLite 账本
   ▼
控制台 http://127.0.0.1:8788/   ← 管理员看这里
```

**闭环怎么验**:在控制台改某个模型的售价倍率 → 桌面端发一次对话 → 
控制台「模型池」看应收价变了、「账户与计费」看流水记的是应收、「监控看板」看毛利。

## 三、桌面端怎么连到本机的调度服务

桌面端设置 → 模型来源选「月牙调度」→ 填:

| 字段 | 填什么 |
|---|---|
| 调度地址 | `http://127.0.0.1:8787/v1` |
| 令牌 | 平台发的 `yy_...` 令牌 |

> 注意:桌面端**自己也会内嵌一个调度服务**(127.0.0.1:8787)。
> 两边同端口会撞 —— 要么把桌面端那个停掉,要么把本机调度服务换成别的端口
> (脚本的 `-RouterPort` 参数),桌面端填你改的那个端口。

## 四、令牌从哪来

控制台 →「账户与计费」→ 新建账户 → 令牌**只显示一次**,复制走。
或者用 API 建(见下)。

## 五、平台管理 API(带令牌调)

```powershell
$h = @{ Authorization = 'Bearer 你的平台管理令牌'; 'content-type' = 'application/json' }

# 看模型池与策略
Invoke-RestMethod -Uri 'http://127.0.0.1:8788/api/v1/models' -Headers $h

# 改售价倍率(只改应收,不动成本)
Invoke-RestMethod -Uri 'http://127.0.0.1:8788/api/v1/models/minimax-m3' `
  -Method PATCH -Headers $h -Body '{"saleMultiplier":1.6}'

# 建账户并发令牌
Invoke-RestMethod -Uri 'http://127.0.0.1:8788/api/v1/accounts' `
  -Method POST -Headers $h -Body '{"label":"内测用户A","quotaUsd":20}'
```

⚠ **中文标签要用 UTF-8 发**。PowerShell 5.1 的 `Invoke-RestMethod` 默认按 ANSI 编码发 body,
中文会变成 `????`。改法:

```powershell
$body = [System.Text.Encoding]::UTF8.GetBytes('{"label":"中文标签"}')
Invoke-RestMethod -Uri '...' -Method POST -Headers $h -Body $body
```

(浏览器控制台走的是 fetch,自带 UTF-8,不受这个坑影响。)

## 六、两个令牌别搞混

| 环境变量 | 给谁用 | 干什么 |
|---|---|---|
| `YUEYA_PLATFORM_TOKEN` | 你 | 进平台管理 API 与控制台 |
| `YUEYA_ROUTER_TOKEN` | 平台进程 | 读调度服务运行态(熔断状态) |
| `YUEYA_PLATFORM_SECRET` | 平台进程 | 派生托管密钥的加密主密钥 |

调度服务还有**账号令牌**(`yy_` 开头)——那是发给终端用户的,用户填进桌面端。
三种令牌用途完全不同。

## 七、停止

```powershell
Get-Process node | Where-Object { $_.CommandLine -like '*router.js*' -or $_.CommandLine -like '*platform.js*' } | Stop-Process
```

或者启动脚本的输出里那行 `Stop-Process -Id <pid>,<pid>`。

## 八、这台电脑上还差什么

本机演练能跑通全链路,但**真正上架**还差三样:

1. **上游 key** —— 本机没配 `YUEYA_UPSTREAM_KEY_MINIMAX` 时,界面显示「没有密钥」、
   调用如实返回 503。这是**如实**,不是故障。要真跑通对话,把 key 配到环境变量
   或在控制台「Key 托管与熔断」里设置。
2. **支付** —— 充值回调进账户账本(流程图的运营与支撑层),代码里还没有。
3. **境外服务器** —— 真上架要迁到新加坡/香港,带 nginx + TLS,见设计规格 §13。

## 九、已知的坑

- **PowerShell 脚本要存成 UTF-8 with BOM**。没有 BOM 的话 PowerShell 5.1 按 ANSI 读,
  中文字符会把语法截断(报「意外的标记 }」)。`start-local-stack.ps1` 已经带 BOM。
- **端口冲突**:桌面端内嵌的调度服务也占 8787。
- **策略生效有 ≤2 秒延迟**:调度服务侧有 TTL 缓存,控制台显示「已下发」而不是「已生效」。
