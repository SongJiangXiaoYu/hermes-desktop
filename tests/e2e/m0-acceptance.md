# M0 验收记录

> 每次验收更新此文件,附实拍截图路径。

## 环境

- 操作系统:Windows 11 x64
- Node:v26.7.0
- Electron:45.3.3
- 执行时间:2026-11-17 16:10
- 分支:`feature/m0-foundation`

## 验收项

### 1. Core 握手

- [x] stdout 首行输出 `{"type":"hermes-core-handshake",...}`
- [x] 端口在 1024-65535 之间
- [x] token 为 64 位十六进制
- 证据:E2E 输出 `core connected: YES port=51946`

### 2. 鉴权(硬性)

- [x] 无 token 请求 `/api/sessions` → 401
- [x] 错误 token → 401
- [x] 正确 token → 200
- [x] 恶意 Origin 的 WS 握手 → 连接被关闭
- [x] 无 Origin 的 WS 握手 → 连接被关闭
- 证据:`tests/integration/core.test.ts` + `tests/integration/ws.test.ts` + `tests/unit/auth.test.ts`

### 3. 界面(2026-11-17 重做)

- [x] 窗口标题「月牙桥边 Agent」,左上角显示应用图标
- [x] 应用图标加载成功(`naturalWidth=128`),非占位图
- [x] 顶栏通栏:品牌 + 模型选择器 + 检视栏开关 + 新建
- [x] 左侧图标栏 56px(对话/技能/记忆/定时/网关/设置)
- [x] 会话侧栏 216px,按今天/昨天/更早分组
- [x] 聊天列 720px 居中(几何实测 x=489,w=720)
- [x] 用户消息为柔和蓝底 + 非对称圆角,右对齐
- [x] 助手消息无气泡全宽,带模型名标识
- [x] 推理过程为凹陷面板 + 2px 蓝色左条 + 斜体暗灰,可折叠
- [x] 工具活动为凹陷面板内的细行(工具名/参数/耗时/状态)
- [x] 输入区:胶囊 toggle 行(安全模式/深度思考)+ 圆角输入胶囊 + 圆形发送键
- [x] 右侧检视栏可折叠,默认收起
- [x] 底部状态栏单行:连接状态/工作目录/沙箱/上下文占用
- 证据:`docs/mockups/m0-workbench.png`(设计态)、`docs/mockups/m0-app-real.png`(真实运行)

### 4. 字体本地化

- [x] `npm run verify:fonts` 通过(7 个 woff2 / 7 条 @font-face 引用)
- [x] 页面零 http(s) 外部请求
- 证据:E2E 输出 `external requests: none`

### 5. 数据持久化

- [x] `%LOCALAPPDATA%\HermesCore\hermes.db` 存在
- [x] 会话与消息写入 SQLite,`messageCount` 随消息递增
- [x] 消息写入后可在界面读回

### 6. 类型检查

- [x] `npm run type-check` 通过(tsc -b,0 错误)

### 7. 中文全文检索

- [x] FTS5 中文 2 字子串可命中
- [x] 3 字及以上、英文查询命中,无关查询不命中
- 证据:`tests/unit/tokenize.test.ts` + `tests/unit/database.test.ts`

## 实施中发现并修复的缺陷

| 缺陷 | 影响 | 修复 |
|------|------|------|
| FTS5 默认分词器不切分 CJK | 中文记忆检索永远查不到结果 | 新增 `memory/tokenize.ts`,写入前切 bigram |
| FTS5 外部内容表不支持 UPDATE | 消息写入直接失败 | tokens 列移到 messages 表,由触发器维护 |
| JSX 中 `<br>` 非自闭合 | UI 构建失败 | 改为 div 列表 |
| `schema.sql` 运行时读取 | 打包后找不到文件 | esbuild `--loader:.sql=text` 内联 |
| `loadFile` 路径基于编译位置 | 渲染层白屏 | 改用 `distRoot` 解析 |
| Node 类型剥离不做 .js→.ts 映射 | Core 入口跑不起来 | 统一走 esbuild 预编译产物 |
| `vite build` 的 `emptyOutDir` 清空 dist | 覆盖 electron 产物 | 构建顺序改为 ui → electron |
| React 19 不自带类型 | 全部 JSX 报 TS7026(286 个) | 显式安装 `@types/react` |
| Vite 不处理 `<img src=\"字符串\">` | 图标未进产物,naturalWidth=0 | 改用 `import appIcon from '...'` |

## 已知遗留

- 未做代码签名与安装包(M7 范围)
- 应用名商标问题待评估(显示名已定为「月牙桥边 Agent」,内部标识保持不变)