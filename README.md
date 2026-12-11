# 月牙桥边 Agent

从零自研的自主 AI 智能体桌面产品。Windows 10/11 优先,后续扩 macOS / Linux / 移动端。

**当前状态:M0 – M7 全部实现并通过验收(真实模型端到端仍需有效 API Key)。**
**数据目录固定为 `%LOCALAPPDATA%\HermesCore`,与显示名解耦 —— 改名不会让用户丢历史。**
**界面:深色 / 浅色双主题,两套都走玻璃质感;启动页按 MiniMax Code 的版式做(氛围背景 + 居中大输入框 + 快捷入口)。**

## 这是什么

一个具备**持久记忆、自动技能生成、子代理编排、危险操作拦截、多消息平台接入**的自主 Agent,
以可安装、可分发的产品形态交付。

与「官方 Hermes Desktop 换皮」不同:Agent 内核到 UI 全部自建,不依赖
`NousResearch/hermes-agent` 的任何代码。

## 技术栈

| 层 | 选型 |
|----|------|
| 渲染层 | React + TypeScript + Vite |
| 桌面壳 | Electron 45(只做壳,不含业务逻辑) |
| Agent 内核 | 纯 Node.js 24,零 Electron 依赖,可脱离 GUI 独立运行 |
| 存储 | `node:sqlite`(FTS5 + JSON1),WAL 模式 |
| 打包 | electron-builder + NSIS(安装包)+ zip(免安装) |

**零原生模块编译,零 Python 运行时依赖** —— 用户装完即用,不需要预装编译工具链。

## 安装

| 包 | 文件 | 说明 |
|----|------|------|
| 安装包 | `YueyaQiaobian-Agent-<版本>-setup.exe` | NSIS,可选安装目录,自动建桌面与开始菜单快捷方式 |
| 免安装 | `YueyaQiaobian-Agent-<版本>-x64.zip` | 解压即用,不写注册表 |

安装与卸载都由 `apps/desktop/package.json` 的 `build` 段配置,产物在 `apps/desktop/release/`。

### SmartScreen 提示怎么办

**本产品暂未做代码签名**,Windows SmartScreen 会对未签名的下载程序弹蓝窗:

1. 点「更多信息」→「仍要运行」,即可正常安装。
2. 或在「Windows 安全中心 → 病毒和威胁防护 → 管理设置 → 排除项」里加信任。

SmartScreen 依据的是**发布者签名**,不是文件是否安全。正式分发建议买一张代码签名证书(OV/EV),
把 `build.win.sign` 与证书路径配好,重新打包即可消除提示。

### 卸载后数据还在吗

看「设置 → 数据 → 卸载时保留什么」怎么选(卸载时按该策略执行):

| 选项 | 效果 |
|------|------|
| 保留全部(默认) | 只删程序,会话 / 记忆 / 技能 / 凭据全留,重装即恢复 |
| 只保留凭据 | 清掉会话库与技能目录,保留 `credentials.enc`(API Key 还在) |
| 完全清除 | 连凭据一起删,等于全新安装 |

策略写在**安装目录**下的 `uninstall-mode.ini`,卸载器从 `$INSTDIR` 读,
所以数据目录将来搬家了,卸载依然跟着走。

卸载过程会在 `%TEMP%\hermes-uninstall.log` 留一行记录(读到的模式与路径),
卸载出问题时先看这行。

## 设置页有什么

设置页是左栏最后一个入口,按规格 §4.6 分了组:

| 分组 | 内容 |
|------|------|
| **模型** | 每家服务的 API Key(DPAPI 加密)、自定义上游端点、默认模型服务、默认模型 |
| **路由** | 备用模型服务 —— 主服务连续失败触发熔断后自动切过去 |
| **权限** | 默认安全模式、危险命令预授权、工作目录(所有文件与命令工具都被限制在其中) |
| **工具** | 内置工具逐个启停 —— 关掉的工具不进给模型的工具清单,模型无从调用 |
| **数据** | 数据目录 / 技能目录位置,一键在文件管理器里打开 |
| **外观** | 主题(跟随系统 / 深色 / 浅色)、界面缩放、对话背景图(自选图片 + 自动模糊/遮罩) |
| **应用** | 托盘常驻、开机自启、当前版本、更新检查 |

设置落在 `%LOCALAPPDATA%\HermesCore\settings.json`(明文,不含机密)。

## 首次使用

1. 启动「月牙桥边 Agent」。
2. 打开左栏「设置」,填一家模型服务的 API Key(DeepSeek / Kimi / 智谱 / 硅基流动等国内厂商
   请选 **OpenAI 兼容**,并把「自定义端点」填成厂商的完整地址)。
3. 回左栏「对话」直接开聊。

API Key 用 Windows DPAPI(CurrentUser)加密后落在 `%LOCALAPPDATA%\HermesCore\credentials.enc`,
不上传、不进日志、不走环境变量。

## 数据都在哪

| 内容 | 位置 |
|------|------|
| 会话 / 消息 / 记忆 / 技能 / 定时任务 | `%LOCALAPPDATA%\HermesCore\hermes.db` |
| 加密凭据 | `%LOCALAPPDATA%\HermesCore\credentials.enc` |
| 技能文件(SKILL.md) | `%LOCALAPPDATA%\HermesCore\skills\` |
| WebSocket 网关的端口与 token | `%LOCALAPPDATA%\HermesCore\run\gateway-ws.json` |
| 内核日志 | `%LOCALAPPDATA%\HermesCore\logs\core.log` |
| Electron 界面配置(主题等) | `%APPDATA%\月牙桥边 Agent\` |

## 里程碑

| # | 里程碑 | 状态 |
|---|--------|------|
| M0 | 地基:Core 守护进程 + SQLite + Electron 壳 + 本地字体 | ✅ 完成 |
| M1 | 对话闭环:5 家 provider、流式、上下文压缩、熔断主备 | ✅ 完成 |
| M2 | 工具与权限:权限分类器、审批流、进程回收、web/浏览器/MCP | ✅ 完成 |
| M3 | 记忆:FTS5 三层记忆、注入策略、记忆面板、库损坏自恢复 | ✅ 完成 |
| M4 | 技能自生成:SKILL.md、触发判定式、查重、技能面板 | ✅ 完成 |
| M5 | 子代理与定时:隔离子代理、cron 调度、三种推送通道 | ✅ 完成 |
| M6 | 网关:统一适配器 + 7 平台 + §6.6 审批路由 + 面板配置 | ✅ 完成 |
| M7 | 产品化:NSIS 安装包、快捷方式、开机自启、崩溃恢复、更新检查、卸载保留数据 | ✅ 完成 |
| M8 | 分发与信任:更新清单签名校验 + sha256 校验 + 下载并校验、卸载三选项、可选打包浏览器内核、进程回收加固 | ✅ 完成 |
| M9.1 | 技能市场:签名索引(Ed25519)+ 单文件 SKILL.md 导入 + 来源标记 | ✅ 完成 |
| M9.2 | 形态扩展(移动端 PWA / macOS·Linux 打包) | 规划中 |
| M10 | 规格缺口补齐:数据导出/清理、MCP server 管理、辅助模型、路由超时与重试可配 | ✅ 完成 |

### 已落地的东西

**M1 对话闭环**:Provider 统一接口 + Registry;Anthropic SSE 协议适配器(tool_use / thinking / usage);
MiniMax 走 Anthropic 兼容端点(M3.1-Flash 始终思考,用 `output_config.effort` 调深度);凭据用 Windows DPAPI
(CurrentUser)加密落盘;AgentRunner 含上下文压缩与 provider 熔断主备;设置页可直接填 API Key 与自定义端点。
五家 provider(MiniMax / Anthropic / OpenAI / OpenAI 兼容 / Google)走同一套「自定义端点优先」的口径。

**M2 工具与权限**:
- `packages/core/src/sandbox/tiers.ts` —— 权限分类器唯一真源,判定顺序严格按规格 §3.3.2:
  工具自声明档位 → 参数级升档 → 参数级降档;**YOLO 只放行 ask 档,dangerous 永不被批量放行(内核层强制)**。
- 内置工具:`read_file / write_file / edit_file / list_dir / glob / grep / shell`、`web_fetch / web_search`、
  `browser_*`、MCP 客户端,全部限制在工作目录内(路径越界直接拒绝)。
- 阻塞式审批流:Core 发 `approval_request` → 工具调用挂起 → UI 批准 / 拒绝 → 决策回传恢复执行;
  超时(默认 5 分钟)自动拒绝,保证「无桌面端时不悬挂」。
- 进程回收:纯 Node 看门狗 + `taskkill /T /F` 收掉残留子进程树(规格 §3.3.4 的 procguard.exe 需 C++ 预编译,
  本机无 C++/Rust 工具链,改用等效的纯 Node 实现,端到端实测通过)。

**M3 记忆**:三层记忆(情景 / 语义 / 长期笔记),注入顺序与冲突优先级严格按规格 §3.4.1(长期记忆 > 语义记忆 > 情景记忆);
语义记忆用 FTS5 + bigram 分词,bm25 分数按绝对值归一化成百分制;长期笔记超预算时从最旧开始丢弃并标注省略行数;
记忆面板可搜索 / 新增 / 删除 / 编辑;库损坏时自动备份并重建。

**M4 技能自生成**:SKILL.md(agentskills.io 兼容:frontmatter + 正文)落 skills 目录并索引进 skills_fts;
触发判定式严格按规格 §3.5.1(任务成功 + 非平凡 + 此前未被记录,失败任务一律不写技能);
查重同时看工具组合覆盖与相似度阈值(skillDedupThreshold 可调);技能按相关度注入上下文。

**M5 子代理与定时**:子代理独立上下文 + 独立工作区,只把最终结论回传主代理,并发上限 4,可收紧权限集;
cron 调度器常驻 Core,触发时间由「上次运行时间 + cron 表达式」推出来,重启不漏触发不重复触发;
推送通道三选一(托盘角标 / 桌面通知 / 网关通道),默认走托盘角标。

**M6 网关**:统一 GatewayAdapter 接口(sendMessage / receiveEvent)。Telegram 走真实 Bot API
(sendMessage / getUpdates 长轮询 / inline_keyup 回调),是唯一做完双向闭环的平台;Discord、Slack 靠历史接口轮询收信;
飞书走**长连接**(官方 SDK,应用主动外连,**不需要公网地址**,收发都能做);企业微信是 webhook 出方向
(收信需公网回调,规格允许留插件位);另有 Email(SMTP 发 / POP3 收)与
**WebSocket 通用口**(Core 自己起 WS 服务,客户端带 token 就能连上收发,端口写到数据目录供发现)。
**七个平台的凭据都在「网关」面板里配**,Core 读到就自动注册并轮询;改动即时生效。

**M7 产品化**:
- 托盘常驻:关闭窗口默认最小化到托盘,后台继续跑定时任务与网关;托盘角标显示待办数。
- 开机自启:设置页一键开关(Windows 登录项注册表,带 `--hidden` 参数静默驻留)。
- 崩溃恢复:Core 意外退出后主进程指数退避(1/2/4/8 秒,最多 5 次)自动拉起。
- 更新检查:设置页填更新源地址(一个 JSON 清单),点「检查更新」比对版本号。
  没配更新源时如实提示「还没配置更新源」,不会谎称已是最新。
- 安装包:NSIS 安装包 + 免安装 zip;桌面/开始菜单快捷方式;卸载保留用户数据。

## 更新源(manifest)格式

更新检查读的是一个 JSON 文件,托管在你自己的域名或国内镜像上即可:

```json
{
  "version": "0.2.0",
  "url": "https://your.cdn/YueyaQiaobian-Agent-0.2.0-setup.exe",
  "notes": "这次修了什么",
  "channel": "stable"
}
```

只有 `version` 是必填。Core 会按语义化版本比较,预发布版(如 `0.2.0-beta.1`)排在正式版之前。

### 清单签名(不签名也能防篡改)

安装包本身不签名,但**清单由发布私钥签名**,应用用内置公钥验证 —— 清单被改过(换了下载地址)
就验不过,应用会拒绝下载。

```bash
# 1) 生成发布密钥对(私钥在 %LOCALAPPDATA%\HermesRelease\,绝不进仓库)
node scripts/make-update-manifest.mjs --genkey

# 2) 给安装包生成并签名清单
node scripts/make-update-manifest.mjs \
  --setup apps/desktop/release/YueyaQiaobian-Agent-0.1.0-setup.exe \
  --url https://你的域名/YueyaQiaobian-Agent-0.1.0-setup.exe \
  --notes "这次修了什么"
```

然后把输出的公钥贴进应用「设置 → 应用 → 发布公钥」。之后:
- 「检查更新」会显示**清单签名是否有效**与安装包的 **sha256**;
- 「下载并校验」会把新版本拉到 `%LOCALAPPDATA%\HermesCore\downloads\` 并核对哈希,
  **对不上就把文件删掉**,不会把坏包留在你机器上。


## 技能市场(签名索引 + 可信导入)

技能不是代码,是**注入模型上下文的 markdown**。所以社区技能的风险点是内容被改写 ——
安装包坏了会报错,技能被改写只会让 Agent 悄悄做错事。这个市场用签名解决这件事。

### 怎么信

两级信任,和更新通道同一套 Ed25519 原语:

| 层 | 判定 |
|----|------|
| 索引签名有效 | 整份索引里的条目默认可信(条目只查 sha256) |
| 索引没签名 | 只有**自带作者签名**的条目能导入,其余标「未签名」不可导入 |

**sha256 永远是第二道闸**:对不上就拒绝导入,并且把下载的文件删掉。

### 怎么配

「设置 → 应用 → 技能市场」:

- **市场索引地址**:一份静态 JSON(放 CDN 或本地 HTTP 服务都行),留空 = 不启用市场
- **受信公钥**:可以贴多把,按 PEM 边界自动切分 —— 官方市场用官方钥匙,朋友自己写的技能用朋友自己的钥匙

市场请求**只在你自己点的时候才发**,不做后台自动检查。

### 怎么用

技能面板 → 「从市场导入」→ 看到条目、信任依据、是否已导入 → 点「导入」。

导入的技能**默认是禁用的**:技能正文会进模型上下文,等于给它指挥 Agent 的能力,
先读一遍再启用。技能卡片上会带「来自市场」标记。

同名但不是从市场导入的技能不会被覆盖 —— 导入会直接拒绝并说明,你自己写的东西不会被悄悄顶掉。

### 怎么发一个技能

```bash
# 给写好的 SKILL.md 生成市场条目并签名索引
node scripts/make-skill-index.mjs \
  --skill path/to/技能名/SKILL.md \
  --url https://你的域名/skills/技能名.md
```

密钥对与更新清单共用(`%LOCALAPPDATA%\HermesRelease\`),私钥绝不进仓库。
把输出的公钥贴进「受信公钥」即可。



### 飞书长连接怎么配

飞书的收信有两条路:事件订阅(要公网回调地址)和**长连接**(应用主动外连飞书的 WS 服务)。
桌面端在用户机器上,后面多半是 NAT / 校园网 / 公司防火墙,**没有公网地址** ——
所以走长连接。

1. 飞书开放平台 → 建应用 → 「凭证与基础信息」拿 **App ID** 与 **App Secret**;
2. 「事件与回调」→ 订阅方式选**长连接** → 添加事件 `im.message.receive_v1` → 发布版本;
3. 应用「网关」面板填 App ID / App Secret(以及要发消息的群 `chat id`)。

长连接是**常驻**的:应用启动就连上,收到消息直接投给 Agent;连接失败会退避重试,
不会每 2 秒去撞一次飞书。改了凭据会重连,旧的连接会被主动断开。

只填「App 凭证 Token + chat id」是老方式,能发不能收。

## 设置页现在能管什么

规格 §4.6 里点名的四组,以前有几项是没做的,M10 补齐了:

| 分组 | 能力 |
|------|------|
| 数据 | **导出**:一个 zip(会话库/记忆/技能/设置/MCP 配置);库用 `VACUUM INTO` 做一致性快照,**凭据默认不带** |
| 数据 | **清理**:两档 —— 清垃圾(日志/旧备份/下载包)、清会话历史。都是破坏性的,界面上二次确认;凭据/设置/技能/记忆任何情况下都不动 |
| 工具 | **MCP server 管理**:增删改启停,保存即热重载(断开旧的、摘掉旧工具、重连、重新注册)。连不上的直接写明原因 |
| 模型 | **辅助模型**:上下文摘要、会话标题各配一个便宜的小模型;没配就退回默认行为,辅助模型挂了不影响主流程 |
| 路由 | **超时与重试**:请求超时、模型重试次数、熔断阈值都可配(留 0 = 用默认值);`PARAMS` 仍是默认值的唯一真源 |
| 外观 | **对话背景图**:自选图片铺在对话区;模糊度与遮罩按图片自动算,也能切手动自己调 |

### 输入框里的 @ 引用

输入 `@` 弹出选择器,能引用**工作区文件/文件夹**(可上下钻)与**技能**,插进消息的是
`@相对路径` / `@技能:名字`。系统提示词里会告诉模型这两类引用的含义(要用 read_file 读,
别猜内容)。

「+」按钮打开同一个选择器 —— 附件就是引用工作区里的文件。

### 对话背景图

**设置 → 外观 → 对话背景图**,选一张自己的图铺在对话区。

模糊度和遮罩是**按这张图算出来的**,不是随手给个默认值:

- **模糊度管细节** —— 图越花(繁简度越高)越要糊,不然正文压在高对比细节上读不了;
- **遮罩管明暗** —— 按图片亮度反推该盖多厚,盖到正文看得清为止
  (深色主题压到够暗、浅色主题提到够亮,方向正好反过来)。

选图时界面用 canvas 量出平均亮度与繁简度,结果存在 Core 里 —— 换主题、换机器
都不用重新量。自动模式下界面上会**如实显示算出来的值**(模糊多少 px、遮罩多少 %),
想自己拿主意就切到「手动」,两个滑块都能调。

图片存在数据目录的 `appearance/` 下(设置里只记文件名,不记绝对路径),
换掉时旧文件自动删掉,不留两份。

### 语音输入

**没做,按钮已摘掉**:Electron 的 Chromium 不带可用的语音识别(浏览器端 STT 需要
Google 的服务与密钥),挂一个按不动的按钮比没有更糟。要做的话得接本地 STT 引擎。

### 「正在开发中~」的约定

需要你去申请什么、或者需要公网地址的功能,界面上会直接标「正在开发中~」并写清
缺什么 —— 不做成看起来能配、其实用不了的假功能。当前标的:

| 在哪 | 缺什么 |
|------|-------|
| 网关 · 企业微信收信 | 需要自建公网回调地址 |
| 网关 · 飞书 | 需要在开放平台建应用、开 `im.message.receive_v1`、发版本 |
| 网关 · Email | 公网邮箱的授权码/端口/反垃圾策略待验收 |
| 设置 · Nous Portal | 需要注册应用拿 client id/secret |
| 设置 · 代码签名 | 需要买 OV/EV 证书 |
| 技能 · 市场服务端 | 发布/托管/评论还没做(只有导入端) |

导出与清理的接口:`POST /api/data/export`、`POST /api/data/clean`。

## 浏览器工具需要额外装一次内核

> 想要开箱即用?把浏览器内核一起打进安装包(120MB → 约 860MB):
>
> ```bash
> npm run build:full --workspace=@hermes/desktop       # 构建 + 拷 Chromium 到 dist/browser(约 740MB)
> npm run package --workspace=@hermes/desktop -- --with-browser
> ```
>
> ⚠️ **顺序不能反**:`vite build` 会清空 `apps/desktop/dist`,单独跑 `build:browser` 再跑 `build` 会把内核冲掉。
> 用 `build:full` 一步到位就没事。
>
> 默认**不带**内核:产物必须只由仓库状态决定,不能取决于本机有没有跑过 `build:browser`。

`browser_*` 工具依赖 Playwright 的 Chromium,**安装包不带浏览器内核**(约 150 MB,单独下载更划算)。
干净机器上首次使用浏览器工具会明确提示,照着做即可:

```bash
npx playwright install chromium
```

国内下载走 `https://registry.npmmirror.com/-/binary/playwright/` 更快。

## 从源码构建

```bash
npm run setup          # 装依赖 + 拉 Electron 二进制 + 复制本地字体
npm run build          # 构建 Core 与桌面端
npm test               # 全量测试
npm run type-check     # 类型检查
npm run verify:fonts   # 字体本地化校验

# 打安装包(镜像已在脚本里设好 —— 国内直连 GitHub 会超时)
npm run package --workspace=@hermes/desktop
# 等价于 node scripts/package-desktop.mjs,想加参数直接传:
# node scripts/package-desktop.mjs --publish never
```

安装器资源(NSIS 自定义卸载宏 + 托盘图标)放在 `apps/desktop/resources/`,**必须进版本库**。
早先放在被 `.gitignore` 忽略的 `build/` 里,后果是:干净克隆打出来的包没有自定义卸载逻辑,
托盘图标也指向一个打包后根本不存在的目录(装完托盘是空白的)。

真机验收脚本(驱动真实 Electron 窗口,跑完出截图):

```bash
node tests/e2e/m7-product-check.mjs
```

## 安全边界

这个 Agent 能读文件、跑命令、访问网络,所以边界必须写清楚:

| 边界 | 规则 |
|------|------|
| 文件与命令 | 全部限制在工作目录内;路径会展开符号链接 / junction,拒绝 `..` 上级、Windows 保留设备名(NUL/CON)、NTFS 备用数据流 |
| 权限三档 | 安全档自动执行;需确认档弹窗;危险档**永远**逐次确认,YOLO 批量放行也碰不到它 |
| 子代理 | 走**同一道**审批闸门 —— 派个子代理不等于绕过确认 |
| 联网 | `web_fetch` / `browser_navigate` 默认**拒绝访问本机与内网地址**(防止读本机服务);需要时用 `HERMES_ALLOW_LOCAL_NETWORK=1` 放开 |
| 本地服务 | Core 只绑 127.0.0.1,HTTP 与 WS 都要校验 token,WS 另校验 Origin 白名单 |
| 凭据 | Windows DPAPI(CurrentUser)加密落盘,原子写入;文件读不出来时**拒绝写入**,不会把其余凭据抹掉 |
| 数据 | 库打开前做 integrity_check,每天自动备份一份;检测到损坏先从备份恢复,恢复不了才重建并留损坏原件 |

```bash
# 自建服务需要访问本机地址时(默认禁止)
HERMES_ALLOW_LOCAL_NETWORK=1 npm run dev
```

## 国内网络说明

本机实测 GitHub 直连超时。构建期所有二进制依赖走 npmmirror:

| 资源 | 地址 |
|------|------|
| npm registry | `https://registry.npmmirror.com` |
| Electron 二进制 | `https://cdn.npmmirror.com/binaries/electron/` |
| electron-builder 二进制 | `https://npmmirror.com/mirrors/electron-builder-binaries/` |
| Playwright 浏览器 | `https://registry.npmmirror.com/-/binary/playwright/` |
| Node 运行时 | `https://registry.npmmirror.com/-/binary/node/` |

运行时零外部请求:字体本地打包成 woff2,模型端点默认走国内可达的 OpenAI 兼容协议。

## 已知限制

| 项 | 现状 |
|----|------|
| 真实模型端到端 | **已跑通**:真模型对话、真工具调用、错凭据如实报错(Core 级 3 项)+ 界面级真机对话 1 项。凭据用 `HERMES_REAL_MODEL_TOKEN` 环境变量,没给就整组跳过 |
| 卸载三选项 | 已实现:设置 → 数据 → 卸载时保留什么(保留全部 / 只保留凭据 / 完全清除),卸载器按该策略执行 |
| 更新清单签名 | 已实现:Ed25519 清单签名 + sha256 校验 + 下载并校验(不符即删文件);公钥需在设置里填入 |
| Email 通道 | 收发两侧都跑通了:SMTP 发送 + POP3 收信,本地假服务器端到端自动化验收(9 项)。真实公网邮箱(授权码/端口/反垃圾策略)仍需你用自己的邮箱跑一次 |
| 飞书收信 | **已实现**:官方长连接 SDK(应用主动外连,不需要公网地址),填 App ID + App Secret 即可收发。需在飞书开放平台建应用并开 `im.message.receive_v1` 权限 |
| 企业微信收信 | 只做出方向:群机器人 webhook 只能发,收信需自建公网回调(规格允许留插件位) |
| 代码签名 | 暂未签名,见上文 SmartScreen 说明 |
| 浏览器内核 | 不随默认包分发,需单独 `npx playwright install chromium`;要用 `npm run build:full` 把它一起打进安装包 |
| 语音输入 | 未开放(见上) |
| 跨平台产物 | macOS / Linux 的打包配置已就绪,但只能在对应系统上构建产物 |

## 许可

MIT

---

## 关于本仓库

本仓库是**个人独立开发**项目的公开发布版本（作者：张越，GitHub：@SongJiangXiaoYu）。

发布版本相对本地开发仓做了收敛，便于他人复现与审阅：剔除模型权重、原始数据集、依赖与构建产物、
本机绝对路径与任何凭据私钥；不保留历史提交，仅提供当前可验证快照。

- 产品主页：https://a8chcdl4jka39.space.mcode.cn
- 许可证：MIT（见 [LICENSE](LICENSE)）
