# 完整链路:桌面端 ↔ Core ↔ 模型集成平台 ↔ 上游

## 零、启动期(用户还没说话)

```
桌面端 main.ts
  │  ① spawn Core            (CoreSupervisor,Node 子进程)
  │     Core 打印首行 JSON 握手 → 端口 + 令牌
  │  ② spawn 内嵌调度服务     (RouterSupervisor,握手同样机制)
  │     把 Core 凭据翻译成环境变量传给调度服务
  │       (router-env.ts:minimax/openai/google/deepseek/kimi/qwen/zhipu)
  │  ③ 建 BrowserWindow,渲染 UI(React)
  │  ④ 接上事件流(WebSocket)—— core.ready 若在连接前已发,要补发
  ▼
此刻:桌面端 + Core + 调度服务 三个进程都在跑
```

⚠ **本机模式下第 ② 步是桌面端内嵌的调度服务**(用户的 key、花用户自己的钱)。
托管模式下这一步不启 —— Core 连的是你服务器上的平台。

## 一、用户说一句话

```
用户在输入框敲字、回车
  │  UI(App.tsx:896)
  │  window.hermes.requestDirect('/api/sessions/<id>/chat', { body })
  │  ← 走 Electron IPC → main.ts 的 ipcMain.handle('hermes:request')
  │  ← main 代理成 HTTP 请求打给 Core 的端口
  ▼
Core(agent/runner.ts)
  │  读会话历史、注入记忆/技能、构造 system 提示
  │  判断这一轮要不要编排
  ▼
Core 向平台要编排(如果这轮需要)
  │  POST /v1/orchestrate   8 秒超时
  │  x-yueya-task-id / x-yueya-uid
  ▼
平台决策跳:决策模型判难度 → 输出「总指挥 + 分工表」
  │  (超时/失败 → 规则兜底,known=false 时 Core 继续走单模型路径)
  │  这一跳是真金白银:kind=decision,自己记账
  ▼
编排表回 Core
  │  Core 把它拼进总指挥的 system 提示
  │  (总指挥得看见这张表才知道能派什么活)
  ▼
Core 执行:
  │  总指挥跳  POST /v1/chat/completions  model=yueya/model/<commander>
  │  子代理跳  POST /v1/chat/completions  model=yueya/model/<各分工点名的模型>
  │  (子代理并发跑,受并发上限约束)
  │  总指挥在 system 提示里派活 → Core 起子代理 → 各自发请求
  │  工具调用:Core 在本地执行(fs/shell/memory),不经过平台
  │  需要审批的工具 → Core 挂起 → 弹审批框 → 用户点 → 继续
  │  验收:Core 对答案做 judge(可选,kind=verification)
  ▼
平台每次转发:
  │  authenticate() 验令牌 → 查账号
  │  checkQuota() 查额度(不够 → 402,一次上游都不发)
  │  选型(钉住时直接用指定模型)
  │  转发上游,原样透传 SSE
  │  记账:requests.cost_usd=成本 / ledger.amount_usd=成本×倍率
  │  流末尾补一条 xueya 元数据行
  ▼
Core 收到:
  │  答案流 → 边收边通过 WS 事件流推给 UI
  │  元数据行 → 翻译成 route_info 事件 → router_usage 事件
  │  (子代理那一跳也发,否则界面看不到花了多少)
  ▼
桌面端 UI 渲染:流式显示 + 状态栏显示实际模型/成本 + 决策详情
```

## 二、几个容易搞混的点

### ① 编排是平台给的,执行是 Core 做的

| 环节 | 谁做 |
|---|---|
| 判难度、定总指挥、拆分 | **平台**(决策模型 + 规则兜底) |
| 派子代理、跑工具、汇总答案 | **Core** |
| 转发、记账、回执 | **平台** |
| 渲染、审批交互 | **桌面端** |

Core 那边没有模型池、没有候选口径、没有决策提示词 —— 本地抄一份必然漂移,
抄出来的模型 id 对不上,派出去的子代理就是拿一个调不通的模型干活。

### ② 平台一次任务会被调很多次

| 跳 | 发起方 | 模型 | 账本 kind |
|---|---|---|---|
| 编排跳 | Core → 平台 | 决策模型(fast 档最便宜) | decision |
| 总指挥跳 | Core → 平台 | 编排点名 | usage |
| 子代理跳 × N | Core → 平台 | 各分工点名 | usage |
| 验收跳 | Core → 平台 | judge 档 | verification |

**每个分工都是一次真实子代理调用 = 一笔钱**。所以分工数有上限(MAX_WORKERS)。

### ③ 工具调用不走平台

文件读写、shell、记忆、MCP —— 这些在 **Core 本地**执行。
只有**模型推理**才过平台。所以平台的负载是「模型调用次数」,不是「用户消息数」。

### ④ 三条通道各自的作用

| 通道 | 方向 | 用途 |
|---|---|---|
| HTTP | UI → Core | 指令与数据(发消息、读会话、改设置) |
| HTTP | Core → 平台 | 模型调用、编排 |
| WebSocket | Core → UI | **流式回推**(token 一个个出来) |

渲染之所以能「一个字一个字出现」,靠的是第三条,不是轮询。

## 三、托管模式与本机模式的差别

```
本机模式(现在):
  桌面端 spawn 内嵌调度服务 → 用户自己的 key → 花用户自己的钱

托管模式(商业化):
  桌面端不 spawn 调度服务
  Core 连 yueya:baseUrl(你的服务器)→ 用平台发的 yy_ 令牌
  → 平台用托管的 key → 花平台的钱 → 记平台的账 → 控制台看得到
```

代码里的判据(`Onboarding.tsx:92`):
只认回环地址的是本地内嵌;配了远程 yueya:baseUrl 的走「用户填管理员给的令牌」。

## 四、一次完整交互的账本痕迹

一轮复杂任务在控制台上会看到:

```
1 行 decision      编排跳的钱
N 行 usage         总指挥 + 每个子代理
0~1 行 verification 验收
每行的 requests.cost_usd = 上游实收
每行的 ledger.amount_usd = 实收 × 售价倍率
同一 task_id 串起来(x-yueya-task-id 头)
```

同一轮的所有跳都带同一个 task_id —— 平台据此能把一笔业务的钱归到一起。
