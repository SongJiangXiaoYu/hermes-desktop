import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase, appendMessage } from './db/database.js';
import { AuthGuard } from './server/auth.js';
import { EventBus } from './server/events.js';
import { createHttpServer } from './server/http.js';
import { attachWebSocket } from './server/ws.js';
import { generateToken } from './util/token.js';
import { installProcessGuard } from './util/process-guard.js';
import { APP_VERSION } from '@hermes/shared';
import type { CoreHandshake } from '@hermes/shared';
import { ProviderRegistry } from './providers/registry.js';
import {
  createMiniMaxAdapter, MINIMAX_MODELS, MINIMAX_BASE_URL
} from './providers/minimax.js';
import { AnthropicAdapter } from './providers/anthropic.js';
import { createOpenAIAdapter } from './providers/openai.js';
import { createYueyaAdapter, YUEYA_BASE_URL } from './providers/yueya.js';
import { createGoogleAdapter } from './providers/google.js';
import { createSubagentTool } from './tools/builtin/subagent.js';
import { AgentRunner } from './agent/runner.js';
import { OrchestrationStore } from './agent/orchestration.js';
import { FileCredentialStore } from './credentials/store.js';
import { ToolRegistry } from './tools/registry.js';
import { createFileTools } from './tools/builtin/fs.js';
import { createShellTool } from './tools/builtin/shell.js';
import { createMemoryTools } from './tools/builtin/memory.js';
import {
  createWebFetchTool, createWebSearchTool, createDuckDuckGoBackend, SearchRegistry
} from './tools/builtin/web.js';
import { BrowserSession, createBrowserTools } from './tools/builtin/browser.js';
import { McpManager } from './tools/mcpManager.js';
import { HttpGatewayAdapter, HTTP_PLATFORM_SPECS, FEISHU_SPEC } from './gateway/http.js';
import { FeishuAdapter } from './gateway/feishu-lark.js';
import { EmailAdapter } from './gateway/email.js';
import { WsGatewayAdapter, WsGatewayServer } from './gateway/ws.js';
import { dataDir, memoryDir, skillsDir } from './config/paths.js';
import { SettingsStore, writeUninstallMode } from './config/settings.js';
import { PushManager, createTrayAdapter, createDesktopAdapter, createGatewayAdapter } from './push/channels.js';
import { CronScheduler } from './cron/scheduler.js';
import { SubagentRunner } from './agent/subagent.js';
import { GatewayManager } from './gateway/manager.js';
import { TelegramAdapter } from './gateway/telegram.js';
import { ApprovalManager } from './agent/approvals.js';
import { ProcessRegistry } from './sandbox/procguard.js';
import { runWatchdog } from './sandbox/watchdog.js';
import { TOOL_DEFAULT_TIERS } from './sandbox/tiers.js';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const CORE_VERSION = APP_VERSION;
export { FileCredentialStore } from './credentials/store.js';
export { dataDir } from './config/paths.js';
export { routerEnvFromCredentials, type RouterEnvResult } from './providers/router-env.js';
export { ProviderRegistry } from './providers/registry.js';
export { AnthropicAdapter } from './providers/anthropic.js';
export { AgentRunner } from './agent/runner.js';
export {
  OrchestrationStore,
  orchestrationStore,
  formatPlanBlock,
  findWorkerForJob,
  type OrchestrationPlan
} from './agent/orchestration.js';
export { orchestrateViaRouter, type OrchestrationResult } from './agent/orchestrate.js';

/**
 * 按当前凭据重新注册所有网关适配器。
 *
 * 凭据是唯一真源,适配器只是它的投影 —— 配置改了重跑这个函数即可。
 * WS 通用口不在这里:它的服务在启动时已经起了,不能重复注册。
 */
export function syncGatewayAdapters(
  gateway: GatewayManager,
  credentials: FileCredentialStore
): void {
  // HTTP 类平台:凭据里存 '<平台>:token' 与 '<平台>:chatId'
  for (const spec of HTTP_PLATFORM_SPECS) {
    const token = credentials.get(spec.id + ':token');
    const chatId = credentials.get(spec.id + ':chatId');
    if (token && chatId) {
      gateway.register(new HttpGatewayAdapter(spec, {
        token,
        chatId,
        baseUrl: process.env['HERMES_GATEWAY_BASE_URL']
      }));
    } else {
      gateway.unregister(spec.id);
    }
  }

  // 飞书:有 App ID + App Secret 走**长连接**(收发都行,不需要公网地址);
  // 只有 token + chat id 就退回老的 HTTP 发送(只发不收)。
  const fsAppId = credentials.get('feishu:appId');
  const fsAppSecret = credentials.get('feishu:appSecret');
  const fsToken = credentials.get('feishu:token');
  const fsChatId = credentials.get('feishu:chatId');
  if ((fsAppId && fsAppSecret) || (fsToken && fsChatId)) {
    const httpSend = fsToken && fsChatId
      ? async (t: { chatId: string; text: string }) => {
        await new HttpGatewayAdapter(FEISHU_SPEC, {
          token: fsToken,
          chatId: fsChatId,
          baseUrl: process.env['HERMES_GATEWAY_BASE_URL']
        }).sendMessage(t);
      }
      : undefined;
    const feishu = new FeishuAdapter({
      appId: fsAppId,
      appSecret: fsAppSecret,
      token: fsToken,
      chatId: fsChatId,
      httpSend
    });
    gateway.register(feishu);
    // 立刻把长连接建起来:等第一次轮询才连的话,中间进来的消息会漏。
    // 失败不致命 —— 适配器内部有退避,下一轮轮询会重试。
    void feishu.start().catch(() => { /* 失败原因记在 adapter.error 上 */ });
  } else {
    gateway.unregister('feishu');
  }

  // Email(SMTP 发 / POP3 收)
  const mailHost = credentials.get('email:host');
  if (mailHost) {
    gateway.register(new EmailAdapter({
      host: mailHost,
      port: Number(credentials.get('email:port') ?? '') || 25,
      user: credentials.get('email:user') ?? undefined,
      password: credentials.get('email:password') ?? undefined,
      from: credentials.get('email:from') ?? '',
      to: credentials.get('email:to') ?? '',
      pop: credentials.get('email:popHost')
        ? {
            host: credentials.get('email:popHost')!,
            port: Number(credentials.get('email:popPort') ?? '') || 110,
            user: credentials.get('email:user') ?? undefined,
            password: credentials.get('email:password') ?? undefined
          }
        : undefined
    }));
  } else {
    gateway.unregister('email');
  }

  // Telegram
  const telegramToken = credentials.get('telegram:botToken');
  if (telegramToken) {
    gateway.register(new TelegramAdapter({
      token: telegramToken,
      baseUrl: process.env.HERMES_TELEGRAM_BASE_URL
    }));
  } else {
    gateway.unregister('telegram');
  }

  // 有平台配了才起轮询(没配就别空转)
  if (gateway.list().some((a) => a.isConfigured())) {
    gateway.start();
  }
}

export interface CoreHandle {
  port: number;
  token: string;
  pid: number;
  db: DatabaseSync;
  bus: EventBus;
  providers: ProviderRegistry;
  runner: AgentRunner;
  credentials: FileCredentialStore;
  tools: ToolRegistry;
  approvals: ApprovalManager;
  processes: ProcessRegistry;
  push: PushManager;
  cron: CronScheduler;
  subagents: SubagentRunner;
  gateway: GatewayManager;
  close(): Promise<void>;
}

export interface StartCoreOptions {
  dbFile?: string;
  /** 是否把握手信息写到 stdout 首行。仅独立进程模式需要。 */
  announce?: boolean;
  /** 凭据文件目录;默认数据目录,测试可注入隔离目录避免污染真实数据。 */
  credentialsDir?: string;
  /** 工作区根目录:所有工具的路径操作都限制在其内。默认用户主目录。 */
  workspaceRoot?: string;
  /** 技能目录(SKILL.md);默认数据目录,测试可注入隔离目录。 */
  skillsDir?: string;
  /**
   * 是否为独立 Core 进程(桌面端拉起的那种)。
   * 只有独立进程才起看门狗与 WS 网关服务 —— 库模式(测试/嵌入式)下不能起,
   * 否则会误 spawn 当前进程入口。
   */
  standalone?: boolean;
}

export async function startCore(opts: StartCoreOptions = {}): Promise<CoreHandle> {
  const db = openDatabase(opts.dbFile);
  const token = generateToken();
  const auth = new AuthGuard(token);
  const bus = new EventBus();

  const providers = new ProviderRegistry();

  const credentials = new FileCredentialStore(opts.credentialsDir);
  // 应用级设置(非机密):模型、路由、权限、工具、外观
  const settings = new SettingsStore(opts.credentialsDir);

  // 自定义端点:凭据里存 '<provider>:baseUrl'。
  // 兼容厂商(DeepSeek/Kimi/智谱/硅基流动…)与 Anthropic 兼容端点都靠这个换上游,
  // 所以五家必须走同一个口径:调用方给的 baseUrl 优先,其次用户配的端点,最后官方端点。
  const endpointOf = (id: string, fallback?: string): string | undefined =>
    credentials.get(id + ':baseUrl') || fallback;

  /** 注册全部 provider。改完端点重跑一次,新端点立刻生效。 */
  const registerProviders = (): void => {
    providers.register('minimax', (cfg) => createMiniMaxAdapter({
      ...cfg,
      baseUrl:
        cfg.baseUrl ?? endpointOf('minimax') ??
        process.env.HERMES_FAKE_PROVIDER_URL ?? MINIMAX_BASE_URL
    }));
    providers.register('anthropic', (cfg) =>
      new AnthropicAdapter('anthropic', 'Anthropic', {
        baseUrl: cfg.baseUrl ?? endpointOf('anthropic') ?? 'https://api.anthropic.com',
        apiKey: cfg.apiKey
      })
    );
    providers.register('openai', (cfg) => createOpenAIAdapter({
      id: 'openai', label: 'OpenAI', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('openai') ?? 'https://api.openai.com/v1'
    }));
    providers.register('compatible', (cfg) => createOpenAIAdapter({
      id: 'compatible', label: 'OpenAI 兼容', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('compatible') ?? 'https://api.openai.com/v1'
    }));
    // 这四家各有自己的槽位(2026-11-23,R1):以前它们全挤在「OpenAI 兼容」那一个槽里,
    // 桌面端只能靠端点主机名去猜是哪一家 —— 猜错了就是拿一把 key 去调错家(401)。
    // 各自一个槽位之后,调度服务那边也一家一把,不用猜。
    providers.register('deepseek', (cfg) => createOpenAIAdapter({
      id: 'deepseek', label: 'DeepSeek', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('deepseek') ?? 'https://api.deepseek.com/v1'
    }));
    providers.register('kimi', (cfg) => createOpenAIAdapter({
      id: 'kimi', label: 'Kimi', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('kimi') ?? 'https://api.moonshot.cn/v1'
    }));
    providers.register('qwen', (cfg) => createOpenAIAdapter({
      id: 'qwen', label: '通义千问', apiKey: cfg.apiKey,
      baseUrl:
        cfg.baseUrl ?? endpointOf('qwen') ??
        'https://dashscope.aliyuncs.com/compatible-mode/v1'
    }));
    providers.register('zhipu', (cfg) => createOpenAIAdapter({
      id: 'zhipu', label: '智谱 GLM', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('zhipu') ?? 'https://open.bigmodel.cn/api/paas/v4'
    }));
    providers.register('yueya', (cfg) => createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('yueya') ?? YUEYA_BASE_URL
    }));
    providers.register('google', (cfg) => createGoogleAdapter({
      id: 'google', label: 'Google Gemini', apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? endpointOf('google')
    }));
  };
  registerProviders();

  // 开发/自动化测试:指定了假 provider 时自动放一个测试 key,免去手工配置
  if (process.env.HERMES_FAKE_PROVIDER_URL && !credentials.get('minimax')) {
    credentials.set('minimax', 'test-key');
  }
  // 工具与权限(M2)
  // 进程登记文件:看门狗据此回收(规格 §3.3.4)
  const pidsFile = join(dataDir(), 'run', 'child-pids.json');
  const processes = new ProcessRegistry(pidsFile);
  const tools = new ToolRegistry();
  tools.registerAll(createFileTools());
  tools.register(createShellTool({ processes }));
  tools.registerAll(createMemoryTools({ db }));

  // web / 浏览器 / MCP(M2 补全)
  const searchRegistry = new SearchRegistry();
  searchRegistry.register(createDuckDuckGoBackend());
  tools.register(createWebFetchTool());
  tools.register(createWebSearchTool(searchRegistry));
  const browserSession = new BrowserSession();
  tools.registerAll(createBrowserTools(browserSession));
  const approvals = new ApprovalManager(bus);
  // 沙箱根:设置页的「工作目录」必须真的生效(之前它没有任何消费者,写了等于没写)。
  //
  // 这里不能用 `??` 链 —— `??` 只对 null/undefined 生效,而 workspaceRoot 的
  // 出厂默认是空串 ""。空串会一路穿透 ?? 链传下去,最终 resolve("") 落到进程 CWD
  // (即安装目录),于是 Agent 被锁在安装目录里,还能覆盖自己的 exe。
  // 正确行为:空白一律视为"未设置",回退到用户主目录 —— 与界面上"留空则用用户主目录"一致。
  const pickRoot = (...candidates: Array<string | undefined>): string => {
    for (const c of candidates) {
      const v = (c ?? '').trim();
      if (v) return resolve(v);
    }
    return homedir();
  };
  const workspaceRoot = pickRoot(
    opts.workspaceRoot,
    process.env.HERMES_WORKSPACE,
    settings.get().workspaceRoot
  );

  const notesDir = memoryDir();
  const skillDir = opts.skillsDir ?? skillsDir();
  // 每会话一份的编排仓库:runner 跑这一轮前写进去,子代理工具按 job 取模型时读它。
  const orchestration = new OrchestrationStore();
  const runner = new AgentRunner({
    db, bus, providers, tools, approvals, workspaceRoot, notesDir, skillsDir: skillDir,
    credentials, settings, orchestration
  });

  // 推送通道(§5.2):默认托盘角标,Core 独立可推,不要求 GUI 常驻
  const push = new PushManager();
  push.register(createTrayAdapter(bus));
  push.register(createDesktopAdapter(bus));
  push.register(createGatewayAdapter(bus));

  // MCP server(配置在 <数据目录>/mcp.json),连不上就跳过,不影响启动。
  // 由 McpManager 统一管:设置页改完配置能热重载(§4.6 工具组「MCP server 管理」)。
  const mcp = new McpManager({ registry: tools, processes, dataDir: dataDir() });
  for (const st of await mcp.reload()) {
    if (!st.ok && st.error !== '已停用') {
      console.error('[core] MCP 服务器连接失败:' + st.id + ' — ' + st.error);
    }
  }

  const cron = new CronScheduler({ db, bus, providers, credentials, push });
  const subagents = new SubagentRunner({
    db, bus, providers, tools, approvals, credentials, workspaceRoot, settings
  });
  // 子代理入口(M5):主 Agent 通过这个工具派活
  tools.register(createSubagentTool({ subagents, orchestration }));

  // 网关(M6):Telegram 通道,凭据存在 DPAPI 加密的凭据文件里
  const gateway = new GatewayManager({
    db, bus, providers, credentials, runner, tools, approvals, settings
  });
  runner.setGatewayApproval((input) => gateway.requestApproval(input));

  // WebSocket 通用口:我们自己起服务,端口写到数据目录供外部客户端发现
  let wsServer: WsGatewayServer | null = null;
  if (opts.standalone) {
    // 没配 token 就生成一个落盘 —— 空 token 等于本机任何进程都能连上来驱动 Agent
    let wsToken = credentials.get('ws:token');
    if (!wsToken) {
      wsToken = generateToken();
      credentials.set('ws:token', wsToken);
    }
    wsServer = new WsGatewayServer({
      port: Number(process.env['HERMES_WS_PORT'] ?? '') || 0,
      token: wsToken
    });
    const wsPort = await wsServer.start();
    gateway.register(new WsGatewayAdapter(wsServer));
    try {
      mkdirSync(join(dataDir(), 'run'), { recursive: true });
      writeFileSync(
        join(dataDir(), 'run', 'gateway-ws.json'),
        JSON.stringify({ port: wsPort, token: wsToken }),
        'utf8'
      );
    } catch {
      // 写不出去不影响主流程
    }
  }

  // 卸载策略:启动时写一份到安装目录,卸载器据此决定删多少
  writeUninstallMode(
    settings.get().uninstallMode,
    process.env.HERMES_INSTALL_DIR,
    dataDir()
  );

  // 工具启停:启动时先把用户关掉的工具应用上
  for (const name of settings.get().disabledTools) {
    tools.setEnabled(name, false);
  }

  // 按当前凭据注册所有网关适配器(改配置时会再调一次)
  syncGatewayAdapters(gateway, credentials);

  const server = createHttpServer({
    db, auth, bus, version: CORE_VERSION, providers, credentials, runner, approvals,
    notesDir, skillsDir: skillDir, push, cron, gateway, subagents,
    settings, mcp,
    paths: { dataDir: dataDir() },
    workspaceRoot,
    tools,
    tiers: { ...TOOL_DEFAULT_TIERS, ...tools.tiers() },
    // 网关凭据一改就重新注册适配器,配置立刻生效
    onGatewayChanged: () => syncGatewayAdapters(gateway, credentials),
    // 桌面端应用版本(用于更新检查);Electron 拉起 Core 时会通过环境变量传进来
    appVersion: process.env['HERMES_APP_VERSION'] || CORE_VERSION,
    // 改了端点就重新注册全部 provider,让新端点立刻生效
    onProviderChanged: () => {
      registerProviders();
    }
  });
  const wss = attachWebSocket(server, { auth, bus });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('无法获取 Core 监听端口');
  }
  const port = address.port;

  bus.publish({ kind: 'core.ready', version: CORE_VERSION });

  // 起看门狗:Core 被强杀时它负责收掉子进程树(仅独立进程模式)
  try {
    if (!opts.standalone) throw new Error('skip');
    const watchdog = spawn(process.execPath, [...process.execArgv, process.argv[1] ?? ''], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HERMES_WATCHDOG: '1',
        HERMES_WATCHDOG_CORE_PID: String(process.pid),
        HERMES_WATCHDOG_PIDS: pidsFile
      },
      stdio: 'ignore',
      windowsHide: true
    });
    watchdog.unref();
  } catch {
    // 看门狗起不来不影响主流程(有 taskkill 兜底)
  }

  // 定时调度器常驻(§3.6)
  cron.start();

  const handshake: CoreHandshake = {
    type: 'hermes-core-handshake',
    port,
    token,
    pid: process.pid,
    version: CORE_VERSION
  };
  if (opts.announce) {
    process.stdout.write(JSON.stringify(handshake) + '\n');
  }

  return {
    port, token, pid: process.pid, db, bus, providers, runner, credentials,
    tools, approvals, processes, push, cron, subagents, gateway,
    close: async () => {
      cron.stop();
      gateway.stop();
      await mcp.closeAll();
      await browserSession.close();
      wsServer?.stop();
      // 兜底回收:Core 退出时把残留的子进程树收干净(规格 §3.3.4)
      processes.reapAll();
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDatabase(db);
    }
  };
}

// 看门狗模式:盯着 Core,Core 一死就回收子进程树(同一份产物,不额外分发文件)
if (process.env.HERMES_WATCHDOG === '1') {
  installProcessGuard();
  runWatchdog(
    Number(process.env.HERMES_WATCHDOG_CORE_PID ?? '0'),
    process.env.HERMES_WATCHDOG_PIDS ?? ''
  );
} else if (process.env.HERMES_CORE_STANDALONE === '1') {
  // 未处理的 rejection 不能把守护进程打死(见 util/process-guard.ts)
  installProcessGuard();
  startCore({ announce: true, standalone: true }).catch((err) => {
    process.stderr.write('[core] 启动失败: ' + (err instanceof Error ? err.message : String(err)) + '\n');
    process.exit(1);
  });
}
