import http from 'node:http';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AuthGuard } from './auth.js';
import { EventBus } from './events.js';
import { Router, listSessions, createSession, getSession, deleteSession, renameSession } from './routes.js';
import { appendMessage } from '../db/database.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { FileCredentialStore } from '../credentials/store.js';
import type { AgentRunner } from '../agent/runner.js';
import type { ApprovalManager } from '../agent/approvals.js';
import { listFacts, rememberFact, searchFacts, deleteFact } from '../memory/store.js';
import { readNotes, writeNote, type NoteKind } from '../memory/notes.js';
import {
  listSkills, getSkill, saveSkill, deleteSkill, setSkillEnabled, searchSkills, syncSkillsFromDisk
} from '../skills/store.js';
import { listCronTasks, getCronTask, createCronTask, updateCronTask, deleteCronTask } from '../cron/store.js';
import { parseCron, describeCron } from '../cron/expression.js';
import type { PushManager } from '../push/channels.js';
import type { CronScheduler } from '../cron/scheduler.js';
import { TelegramAdapter } from '../gateway/telegram.js';
import type { GatewayManager } from '../gateway/manager.js';
import type { SubagentRunner } from '../agent/subagent.js';
import {
  GATEWAY_PLATFORM_SPECS, findPlatformSpec, filledFields, isPlatformConfigured
} from '../gateway/platforms.js';
import { checkForUpdate, downloadAndVerify, fetchManifest, installDownloadedUpdate } from '../app/update.js';
import {
  fetchSkillIndex, verifySkillIndexSignature, verifySkillEntrySignature, importSkillFromMarket
} from '../skills/market.js';
import { modelsOf } from '../providers/models.js';
import { YUEYA_BASE_URL } from '../providers/yueya.js';
import { writeUninstallMode, type SettingsStore, type AppSettings } from '../config/settings.js';
import { rolePreset } from '../config/permissions.js';
import { detectEnvironment } from '../system/environment.js';
import {
  saveBackgroundImage, readBackgroundImage, removeBackgroundImage,
  saveAvatarImage, readAvatarImage, removeAvatarImage
} from '../config/appearance.js';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { cleanData, exportData, type CleanLevel } from '../data/manage.js';
import type { McpManager } from '../tools/mcpManager.js';
import type { McpServerConfig } from '../tools/builtin/mcp.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolTier } from '../sandbox/tiers.js';
import { resolveInWorkspace } from '../sandbox/paths.js';

export interface HttpDeps {
  db: DatabaseSync;
  auth: AuthGuard;
  bus: EventBus;
  version: string;
  providers: ProviderRegistry;
  credentials: FileCredentialStore;
  runner: AgentRunner;
  /** 工具注册表(启停用) */
  tools: ToolRegistry;
  /** 工具档位表(tiers.ts 唯一真源) */
  tiers: Record<string, ToolTier>;
  approvals: ApprovalManager;
  /** 长期笔记目录 */
  notesDir: string;
  /** 技能目录 */
  skillsDir: string;
  push: PushManager;
  cron: CronScheduler;
  gateway: GatewayManager;
  subagents: SubagentRunner;
  /** 改了 provider 配置(端点等)时回调 */
  onProviderChanged?: (providerId: string) => void;
  /** 应用级设置(非机密) */
  settings: SettingsStore;
  /** MCP server 管理(规格 §4.6 工具组) */
  mcp: McpManager;
  /** 数据目录位置 */
  paths: { dataDir: string };
  /** 工作区根目录:文件浏览与工具操作都限制在它里面 */
  workspaceRoot: string;
  /** 网关凭据变更后重新注册适配器 */
  onGatewayChanged?: () => void;
  /** 桌面端应用版本(用于比对更新);没传就退回 Core 版本 */
  appVersion?: string;
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

export function createHttpServer(deps: HttpDeps): http.Server {
  const router = new Router();
  /** 本地账户登录态(运行时内存):未注册账户时恒为可用,不影响老用户 */
  let loggedIn = !deps.settings.get().accountRegistered;

  /**
   * 网关平台清单 + 各平台配置状态。
   * 只回显"填了哪些字段",不回显字段的值 —— 密钥不该从接口里再流一遍。
   */
  const gatewayPlatformRows = () =>
    GATEWAY_PLATFORM_SPECS.map((spec) => ({
      id: spec.id,
      label: spec.label,
      desc: spec.desc,
      devNote: spec.devNote ?? '',
      inbound: spec.inbound,
      needsRestart: spec.needsRestart ?? false,
      configured: isPlatformConfigured(deps.credentials, spec),
      filled: filledFields(deps.credentials, spec),
      fields: spec.fields.map((f) => ({
        key: f.key,
        label: f.label,
        placeholder: f.placeholder ?? '',
        secret: f.secret ?? false,
        required: f.required ?? false,
        hint: f.hint ?? ''
      }))
    }));

  router.get('/api/health', () => ({
    status: 200,
    body: { ok: true, data: { status: 'ready', version: deps.version } }
  }));

  /**
   * 当前生效的工作区根目录:用启动时算好的根作兜底,设置改过就跟随设置。
   * 之前 deps.workspaceRoot 是启动时的快照,用户在设置里改工作目录后,
   * 文件浏览和工具沙箱仍然用旧的 —— 这里每次都重算,让设置即时生效。
   */
  const effectiveWorkspace = (): string => {
    const fromSettings = (deps.settings.get().workspaceRoot ?? '').trim();
    if (fromSettings) return resolve(fromSettings);
    return deps.workspaceRoot;
  };

  /**
   * 环境检测:探 node / python / git / chromium,如实告诉用户缺什么、怎么补。
   * 首启向导与设置页的「环境」都靠它。探测是只读的,有 4 秒超时兜底。
   */
  router.get('/api/system/environment', () => ({
    status: 200,
    body: { ok: true, data: detectEnvironment() }
  }));

  router.get('/api/sessions', () => ({
    status: 200,
    body: { ok: true, data: listSessions(deps.db) }
  }));

  router.post('/api/sessions', (req) => {
    const s = createSession(deps.db, (req.body ?? {}) as { title?: string });
    return { status: 201, body: { ok: true, data: s } };
  });

  router.get('/api/sessions/:id', (req) => {
    const id = req.params?.id ?? '';
    const s = getSession(deps.db, id);
    if (!s) return { status: 404, body: { ok: false, error: 'session not found' } };
    return { status: 200, body: { ok: true, data: s } };
  });

  /** 重命名会话 */
  router.put('/api/sessions/:id', (req) => {
    const id = req.params?.id ?? '';
    const body = (req.body ?? {}) as { title?: unknown };
    const title = String(body.title ?? '');
    const updated = renameSession(deps.db, id, title);
    if (!updated) return { status: 400, body: { ok: false, error: '会话不存在或标题为空' } };
    return { status: 200, body: { ok: true, data: updated } };
  });

  router.delete('/api/sessions/:id', (req) => {
    const id = req.params?.id ?? '';
    const ok = deleteSession(deps.db, id);
    if (!ok) return { status: 404, body: { ok: false, error: 'session not found' } };
    return { status: 200, body: { ok: true, data: { id } } };
  });

  router.get('/api/sessions/:id/messages', (req) => {
    const id = req.params?.id ?? '';
    if (!getSession(deps.db, id)) {
      return { status: 404, body: { ok: false, error: 'session not found' } };
    }
    const rows = deps.db.prepare(
      'SELECT id, seq, role, content, tool_name, tool_call_id, tool_ok, created_at' +
      ' FROM messages WHERE session_id = ? ORDER BY seq'
    ).all(id) as unknown as Array<{
      id: number; seq: number; role: string; content: string;
      tool_name: string | null; tool_call_id: string | null; tool_ok: number | null;
      created_at: number;
    }>;
    return {
      status: 200,
      body: {
        ok: true,
        data: rows.map((r) => ({
          id: r.id, seq: r.seq, role: r.role, content: r.content,
          toolName: r.tool_name || undefined,
          toolCallId: r.tool_call_id || undefined,
          toolOk: r.tool_ok !== 0,
          createdAt: r.created_at
        }))
      }
    };
  });

/** 把界面传来的 MCP 配置收拾干净:只认认识的字段,别把任意对象塞进去 */
function normalizeMcpServers(raw: unknown): McpServerConfig[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = String(o['id'] ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const transport = o['transport'] === 'http' ? 'http' : 'stdio';
    const args = Array.isArray(o['args'])
      ? o['args'].filter((x): x is string => typeof x === 'string')
      : [];
    const env: Record<string, string> = {};
    if (o['env'] && typeof o['env'] === 'object') {
      for (const [k, v] of Object.entries(o['env'] as Record<string, unknown>)) {
        if (typeof v === 'string') env[k] = v;
      }
    }
    const timeout = Number(o['timeoutMs']);
    out.push({
      id,
      label: String(o['label'] ?? id).trim() || id,
      transport,
      command: typeof o['command'] === 'string' ? o['command'].trim() : undefined,
      args,
      env,
      cwd: typeof o['cwd'] === 'string' ? o['cwd'].trim() : undefined,
      url: typeof o['url'] === 'string' ? o['url'].trim() : undefined,
      timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
      enabled: o['enabled'] !== false
    });
  }
  return out;
}

/** MCP server 列表(配置 + 当前连接状态) */
router.get('/api/mcp/servers', () => ({
  status: 200,
  body: { ok: true, data: { servers: deps.mcp.configs(), status: deps.mcp.list() } }
}));

/** 保存 MCP server 配置并热重载 */
router.put('/api/mcp/servers', async (req) => {
  const body = (req.body ?? {}) as { servers?: unknown };
  const servers = normalizeMcpServers(body.servers);
  const status = await deps.mcp.save(servers);
  return { status: 200, body: { ok: true, data: { servers, status } } };
});

/** 删掉一个 MCP server 并热重载 */
router.delete('/api/mcp/servers/:id', async (req) => {
  const id = req.params?.id ?? '';
  const status = await deps.mcp.remove(id);
  return { status: 200, body: { ok: true, data: { servers: deps.mcp.configs(), status } } };
});

  /**
   * 工作区文件浏览(供界面的 @ 引用选择器用)。
   *
   * 只读、且限制在工作区内 —— 和文件工具走同一套路径解析,
   * 别开一个能列任意目录的口子。
   */
  router.get('/api/fs/list', (req) => {
    const rel = String(req.query?.['path'] ?? '.').trim() || '.';
    const resolved = resolveInWorkspace(effectiveWorkspace(), rel);
    if (!resolved.ok || !resolved.path) {
      return { status: 400, body: { ok: false, error: resolved.error ?? '路径不合法' } };
    }
    let names: string[];
    try {
      names = readdirSync(resolved.path);
    } catch (err) {
      return {
        status: 400,
        body: { ok: false, error: '目录读不了:' + (err instanceof Error ? err.message : String(err)) }
      };
    }
    const entries: Array<{ name: string; type: 'file' | 'dir'; path: string }> = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;                 // 隐藏的
      if (name === 'node_modules' || name === 'target') continue;
      let st;
      try { st = statSync(join(resolved.path, name)); } catch { continue; }
      const abs = join(resolved.path, name);
      entries.push({
        name,
        type: st.isDirectory() ? 'dir' : 'file',
        path: relative(effectiveWorkspace(), abs).replace(/\\/g, '/')
      });
    }
    // 目录排前面,同名按名字排 —— 找文件时目录在前更好用
    entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1
    );
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          path: rel === '.' ? '' : rel.replace(/\\/g, '/'),
          entries
        }
      }
    };
  });

  /**
   * 下载并校验之后:启动安装器(静默),桌面端随后退出。
   *
   * 安装前把清单签名与本地文件的 sha256 都再验一遍 ——
   * 下载和安装之间隔着一段时间,中间什么都能被换掉。
   */
  router.post('/api/app/update-install', async (req) => {
    const body = (req.body ?? {}) as { version?: string };
    const s = deps.settings.get();
    const manifestUrl = deps.credentials.get('app:updateManifestUrl') ?? '';
    if (!manifestUrl) {
      return { status: 400, body: { ok: false, error: '还没配置更新源' } };
    }
    let manifest;
    try {
      manifest = await fetchManifest(manifestUrl);
    } catch (err) {
      return {
        status: 200,
        body: { ok: false, error: '取不到更新清单:' + (err instanceof Error ? err.message : String(err)) }
      };
    }
    const version = String(body.version ?? manifest.version ?? '').trim();
    const safe = version.replace(/[^\w.-]/g, '_');
    const file = join(deps.paths.dataDir, 'downloads', 'yueya-agent-' + safe + '.exe');
    const result = await installDownloadedUpdate({
      manifest,
      file,
      installDir: process.env.HERMES_INSTALL_DIR,
      publicKey: s.updatePublicKey
    });
    return { status: 200, body: { ok: result.ok, error: result.reason } };
  });

  /** 数据导出(规格 §4.6「数据」组):导出一个 zip */
  router.post('/api/data/export', (req) => {
    const body = (req.body ?? {}) as { targetPath?: string; includeCredentials?: boolean };
    const result = exportData({
      dataDir: deps.paths.dataDir,
      db: deps.db,
      targetPath: body.targetPath,
      includeCredentials: Boolean(body.includeCredentials)
    });
    if (!result.ok) {
      return { status: 500, body: { ok: false, error: result.reason ?? '导出失败' } };
    }
    return { status: 200, body: { ok: true, data: result } };
  });

  /** 数据清理(规格 §4.6「数据」组):两档,都是破坏性的,界面上要有二次确认 */
  router.post('/api/data/clean', (req) => {
    const body = (req.body ?? {}) as { level?: CleanLevel };
    const level: CleanLevel = body.level === 'sessions' ? 'sessions' : 'junk';
    const result = cleanData({ dataDir: deps.paths.dataDir, db: deps.db, level });
    if (!result.ok) {
      return { status: 500, body: { ok: false, error: result.reason ?? '清理失败' } };
    }
    return { status: 200, body: { ok: true, data: result } };
  });

  /** 追加一条消息到会话 */
  router.post('/api/sessions/:id/messages', (req) => {
    const id = req.params?.id ?? '';
    if (!getSession(deps.db, id)) {
      return { status: 404, body: { ok: false, error: 'session not found' } };
    }
    const body = (req.body ?? {}) as { role?: string; content?: string };
    const role = body.role ?? 'user';
    const content = body.content ?? '';
    if (!content) {
      return { status: 400, body: { ok: false, error: 'content required' } };
    }
    const seq = (deps.db.prepare(
      'SELECT count(*) AS c FROM messages WHERE session_id = ?'
    ).get(id) as { c: number }).c + 1;
    appendMessage(deps.db, { sessionId: id, seq, role, content });
    const s = getSession(deps.db, id)!;
    return { status: 201, body: { ok: true, data: s } };
  });

  /** 发起一轮对话(流式结果通过 WS 事件推送) */
  router.post('/api/sessions/:id/chat', async (req) => {
    const id = req.params?.id ?? '';
    if (!getSession(deps.db, id)) {
      return { status: 404, body: { ok: false, error: 'session not found' } };
    }
    const body = (req.body ?? {}) as {
      content?: string; provider?: string; model?: string; fallback?: string;
      effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      /** 会话级放行:只放行 ask 档,dangerous 仍需逐次确认 */
      yolo?: boolean;
      /** 会话级权限级别:主动询问 / 智能授权 / 始终授权 */
      permission?: 'ask' | 'smart' | 'allow';
    };
    const text = (body.content ?? '').trim();
    if (!text) return { status: 400, body: { ok: false, error: 'content required' } };

    const appSettings = deps.settings.get();
    const providerId = body.provider ?? appSettings.defaultProvider;
    const apiKey = deps.credentials.get(providerId);
    if (!apiKey) {
      return {
        status: 401,
        body: { ok: false, error: 'provider ' + providerId + ' 未配置 API Key,请先在设置中填写' }
      };
    }

    // 落库用户消息
    const seq = (deps.db.prepare(
      'SELECT count(*) AS c FROM messages WHERE session_id = ?'
    ).get(id) as { c: number }).c + 1;
    appendMessage(deps.db, { sessionId: id, seq, role: 'user', content: text });

    // 后台跑模型,结果经事件总线推给 UI
    const fallbackId = body.fallback ?? (appSettings.fallbackProvider || undefined);
    const fallbackKey = fallbackId ? deps.credentials.get(fallbackId) : undefined;
    void deps.runner.run({
      sessionId: id,
      primary: { id: providerId, apiKey, model: body.model ?? appSettings.defaultModel },
      fallback: fallbackId && fallbackKey
        ? { id: fallbackId, apiKey: fallbackKey }
        : undefined,
      effort: body.effort,
      yolo: body.yolo,
      permission: body.permission,
    }).catch((err) => {
      deps.bus.publish({
        kind: 'error', sessionId: id,
        message: err instanceof Error ? err.message : String(err)
      });
    });

    return { status: 202, body: { ok: true, data: { accepted: true } } };
  });

  /** 停止某个会话正在运行的一轮(供"停止生成"按钮) */
  router.post('/api/sessions/:id/abort', (req) => {
    const id = req.params?.id ?? '';
    const stopped = deps.runner.cancel(id);
    return {
      status: 200,
      body: { ok: true, data: { stopped } }
    };
  });

  /** 已配置的 provider 列表(不返回 key 本身) */
  router.get('/api/providers', () => {
    const ids = deps.providers.list();
    const data = ids.map((id) => ({
      id,
      configured: Boolean(deps.credentials.get(id)),
      encrypted: deps.credentials.isEncrypted(),
      // 用户自定义的上游端点(没配就是空串,表示用官方端点)
      baseUrl: deps.credentials.get(id + ':baseUrl') ?? ''
    }));
    return { status: 200, body: { ok: true, data } };
  });

  /** 保存 provider 的 API Key(加密落盘),可选带自定义端点 */
  router.post('/api/credentials/:provider', (req) => {
    const providerId = req.params?.provider ?? '';
    const body = (req.body ?? {}) as { apiKey?: string; baseUrl?: string };
    const key = (body.apiKey ?? '').trim();
    if (!key) return { status: 400, body: { ok: false, error: 'apiKey required' } };
    if (!deps.providers.has(providerId)) {
      return { status: 404, body: { ok: false, error: 'unknown provider: ' + providerId } };
    }
    deps.credentials.set(providerId, key);
    if (body.baseUrl !== undefined) {
      deps.credentials.set(providerId + ':baseUrl', body.baseUrl.trim());
      deps.onProviderChanged?.(providerId);
    }
    return {
      status: 200,
      body: { ok: true, data: { provider: providerId, encrypted: deps.credentials.isEncrypted() } }
    };
  });

  /** 单独保存自定义端点 */
  router.put('/api/credentials/:provider/endpoint', (req) => {
    const providerId = req.params?.provider ?? '';
    const body = (req.body ?? {}) as { baseUrl?: string };
    if (!deps.providers.has(providerId)) {
      return { status: 404, body: { ok: false, error: 'unknown provider: ' + providerId } };
    }
    deps.credentials.set(providerId + ':baseUrl', (body.baseUrl ?? '').trim());
    deps.onProviderChanged?.(providerId);
    return { status: 200, body: { ok: true, data: { provider: providerId } } };
  });

  /** 直接派一个子代理(M5) */
  router.post('/api/subagents/run', async (req) => {
    const body = (req.body ?? {}) as {
      name?: string; role?: string; task?: string; allowedTools?: string[];
    };
    const name = (body.name ?? '').trim();
    const role = (body.role ?? '').trim();
    const task = (body.task ?? '').trim();
    if (!name || !role || !task) {
      return { status: 400, body: { ok: false, error: 'name / role / task 都要填' } };
    }
    const r = await deps.subagents.run({
      id: 'sa-' + Date.now().toString(36),
      name, role,
      allowedTools: Array.isArray(body.allowedTools) ? body.allowedTools : undefined
    }, task);
    return { status: 200, body: { ok: true, data: r } };
  });

  router.delete('/api/credentials/:provider', (req) => {
    const providerId = req.params?.provider ?? '';
    deps.credentials.remove(providerId);
    return { status: 200, body: { ok: true, data: { provider: providerId } } };
  });

  /** 网关状态:已注册通道、远程审批配置、已映射会话 */
  router.get('/api/gateway', () => ({
    status: 200,
    body: {
      ok: true,
      data: {
        adapters: deps.gateway.list().map((a) => ({
          id: a.id, label: a.label, configured: a.isConfigured()
        })),
        config: deps.gateway.getConfig(),
        sessions: deps.gateway.sessions(),
        telegramConfigured: Boolean(deps.credentials.get('telegram:botToken')),
        platforms: gatewayPlatformRows()
      }
    }
  }));

  /** 保存 Telegram Bot Token(存进 DPAPI 加密的凭据文件) */
  router.post('/api/gateway/telegram', (req) => {
    const body = (req.body ?? {}) as { token?: string };
    const token = (body.token ?? '').trim();
    if (!token) return { status: 400, body: { ok: false, error: 'token required' } };
    deps.credentials.set('telegram:botToken', token);
    deps.gateway.register(new TelegramAdapter({
      token,
      baseUrl: process.env.HERMES_TELEGRAM_BASE_URL
    }));
    deps.gateway.start();
    return { status: 200, body: { ok: true, data: { configured: true } } };
  });

  /** 移除 Telegram 通道 */
  router.delete('/api/gateway/telegram', () => {
    deps.credentials.remove('telegram:botToken');
    // 只删凭据不够:适配器还在轮询,机器人会继续收发
    deps.gateway.unregister('telegram');
    deps.onGatewayChanged?.();
    return { status: 200, body: { ok: true, data: { configured: false } } };
  });

  /** 网关平台清单(独立路由,便于单独刷新) */
  router.get('/api/gateway/platforms', () => ({
    status: 200,
    body: { ok: true, data: gatewayPlatformRows() }
  }));

  /**
   * 保存某个网关平台的配置。
   * 只接受规格里声明过的字段;fields 里空字符串表示"不改这一项",
   * 清掉某一项要放进 clear 列表 —— 否则用户只想改端口却会把密码清空。
   */
  router.post('/api/gateway/platforms/:platform', (req) => {
    const platformId = req.params?.platform ?? '';
    const spec = findPlatformSpec(platformId);
    if (!spec) {
      return { status: 404, body: { ok: false, error: 'unknown platform: ' + platformId } };
    }
    const body = (req.body ?? {}) as { fields?: Record<string, unknown>; clear?: string[] };
    const known = new Set(spec.fields.map((f) => f.key));
    const saved: string[] = [];
    const cleared: string[] = [];

    const fields = body.fields ?? {};
    const toWrite: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!known.has(k)) continue;
      const value = String(v ?? '').trim();
      if (!value) continue;
      toWrite[platformId + ':' + k] = value;
      saved.push(k);
    }
    // 一次加密落盘:DPAPI 每次都要拉 PowerShell,逐条写会慢到界面像卡住
    if (Object.keys(toWrite).length) deps.credentials.setMany(toWrite);

    const clear = Array.isArray(body.clear) ? body.clear : [];
    const toRemove: string[] = [];
    for (const k of clear) {
      if (!known.has(k)) continue;
      toRemove.push(platformId + ':' + k);
      cleared.push(k);
    }
    if (toRemove.length) deps.credentials.removeMany(toRemove);

    deps.onGatewayChanged?.();
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          platform: platformId,
          saved,
          cleared,
          configured: isPlatformConfigured(deps.credentials, spec),
          filled: filledFields(deps.credentials, spec)
        }
      }
    };
  });

  /** 清掉某个平台的全部配置(凭据与适配器一起摘掉) */
  router.delete('/api/gateway/platforms/:platform', (req) => {
    const platformId = req.params?.platform ?? '';
    const spec = findPlatformSpec(platformId);
    if (!spec) {
      return { status: 404, body: { ok: false, error: 'unknown platform: ' + platformId } };
    }
    deps.credentials.removeMany(spec.fields.map((f) => platformId + ':' + f.key));
    deps.onGatewayChanged?.();
    return {
      status: 200,
      body: { ok: true, data: { platform: platformId, configured: false } }
    };
  });

  /** 应用版本与更新源 */
  router.get('/api/app/version', () => ({
    status: 200,
    body: {
      ok: true,
      data: {
        version: deps.appVersion ?? deps.version,
        coreVersion: deps.version,
        updateManifestUrl: deps.credentials.get('app:updateManifestUrl') ?? ''
      }
    }
  }));

  /**
   * 设置更新源地址。
   *
   * 一个独立的、显式的设置项 —— 绝不由 update-check 这类查询接口的请求体
   * 顺手改写。改更新源是敏感操作,必须是用户/界面明确发起的。
   */
  router.put('/api/app/update-source', (req) => {
    const body = (req.body ?? {}) as { manifestUrl?: string };
    const url = String(body.manifestUrl ?? '').trim();
    if (!url) {
      deps.credentials.set('app:updateManifestUrl', '');
      return { status: 200, body: { ok: true, data: { manifestUrl: '' } } };
    }
    // 协议校验:只接受 https(开发期 loopback 除外)。不做网络请求,纯本地判断。
    if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(url)) {
      return { status: 400, body: { ok: false, error: '更新源必须是 https(开发期本地回环可用 http)' } };
    }
    deps.credentials.set('app:updateManifestUrl', url);
    return { status: 200, body: { ok: true, data: { manifestUrl: url } } };
  });

  /** 检查更新。没配更新源就如实说"没配",不假装已是最新 */
  router.post('/api/app/update-check', async (req) => {
    // 不因请求体改写已存更新源 —— 改源必须走独立的、需确认的设置项。
    // 否则任意能调到本接口的代码都能把更新源换成攻击者自己的清单。
    const url = (deps.credentials.get('app:updateManifestUrl') ?? '').trim();
    const result = await checkForUpdate(deps.appVersion ?? deps.version, url, {
      publicKey: deps.settings.get().updatePublicKey
    });
    return { status: 200, body: { ok: true, data: result } };
  });

  /**
   * 下载新版本并校验 sha256(规格 §8)。
   * 哈希对不上就删文件 —— 不能把坏包留给用户。
   */
  router.post('/api/app/update-download', async (req) => {
    // 同 update-check:只认已存更新源,请求体不得改写。
    const url = (deps.credentials.get('app:updateManifestUrl') ?? '').trim();
    if (!url) {
      return { status: 400, body: { ok: false, error: '还没配置更新源' } };
    }
    let manifest;
    try {
      manifest = await fetchManifest(url);
    } catch (err) {
      return {
        status: 200,
        body: { ok: false, error: err instanceof Error ? err.message : String(err) }
      };
    }
    const verdict = await downloadAndVerify(manifest, {
      dir: join(deps.paths.dataDir, 'downloads'),
      publicKey: deps.settings.get().updatePublicKey
    });
    return { status: 200, body: { ok: true, data: verdict } };
  });

  /** 内置工具清单与启停状态 */
  router.get('/api/tools', () => ({
    status: 200,
    body: {
      ok: true,
      data: deps.tools.list().map((t) => ({
        name: t.name,
        description: t.description,
        tier: deps.tiers[t.name] ?? t.defaultTier,
        enabled: deps.tools.isEnabled(t.name)
      }))
    }
  }));

  /** 启停某个工具 */
  router.put('/api/tools/:name', (req) => {
    const name = req.params?.name ?? '';
    if (!deps.tools.has(name)) {
      return { status: 404, body: { ok: false, error: 'unknown tool: ' + name } };
    }
    const body = (req.body ?? {}) as { enabled?: boolean };
    const enabled = body.enabled !== false;
    deps.tools.setEnabled(name, enabled);
    const disabled = deps.tools.list()
      .filter((t) => !deps.tools.isEnabled(t.name))
      .map((t) => t.name);
    deps.settings.update({ disabledTools: disabled });
    return { status: 200, body: { ok: true, data: { name, enabled, disabledTools: disabled } } };
  });

  /** 可选模型:有清单的给清单,没清单的让用户手填 */
  router.get('/api/models', () => ({
    status: 200,
    body: {
      ok: true,
      data: deps.providers.list().map((id) => ({ id, models: modelsOf(id) }))
    }
  }));

  /**
   * 应用权限角色(参考 MiniMax Code 的权限模型)。
   * 一个角色一次性落地到 safeMode + 默认工具可见性;危险档仍由内核强制。
   */
  router.put('/api/permissions', (req) => {
    const body = (req.body ?? {}) as { role?: string };
    const preset = rolePreset(body.role ?? '');
    // 1) 角色落到设置
    deps.settings.update({ permissionRole: preset.id, safeMode: preset.safeMode });
    // 2) 工具可见性:该角色默认隐藏的关掉,其余开启
    for (const t of deps.tools.list()) {
      const want = !preset.disable.includes(t.name);
      if (deps.tools.isEnabled(t.name) !== want) deps.tools.setEnabled(t.name, want);
    }
    const disabled = deps.tools.list()
      .filter((t) => !deps.tools.isEnabled(t.name))
      .map((t) => t.name);
    deps.settings.update({ disabledTools: disabled });
    return {
      status: 200,
      body: { ok: true, data: { role: preset.id, safeMode: preset.safeMode, disabledTools: disabled } }
    };
  });

  /** 应用设置(非机密):模型 / 路由 / 权限 / 工具 / 外观 / 数据 */
  router.get('/api/settings', () => ({
    status: 200,
    body: { ok: true, data: deps.settings.get() }
  }));

  /** 局部更新应用设置 */
  router.put('/api/settings', (req) => {
    const body = (req.body ?? {}) as Partial<AppSettings>;
    // 账户安全字段不允许从这里改(否则能绕过登录直接写口令摘要)
    const { accountRegistered, accountSalt, accountPasswordHash, ...safeBody } = body;
    void accountRegistered; void accountSalt; void accountPasswordHash;
    const next = deps.settings.update(safeBody);
    // 卸载策略写进安装目录,卸载器 $INSTDIR 读得到
    writeUninstallMode(
      next.uninstallMode,
      process.env.HERMES_INSTALL_DIR,
      deps.paths.dataDir
    );
    return { status: 200, body: { ok: true, data: next } };
  });

  /**
   * 调度服务状态:Core 代问调度服务,拿余额与最近流水。
   *
   * 界面不直接连调度服务 —— 令牌在凭据里,不该再流到前端去。
   *
   * 返回体是三态联合,消费方得按「键可能不在」来处理:
   *   没配令牌   { configured: false, baseUrl }
   *   调不通     { configured: true, baseUrl, reachable: false, error }
   *   调得通     { configured: true, baseUrl, reachable: true, balance, usage }
   * balance = /v1/balance 的 data(quota_usd / used_usd / remaining_usd / priced)
 *           priced=false 表示账本里有没核对过官网单价的模型 —— 余额区要显示「未定价」。
   * usage   = /v1/usage 的 data 原样透传,流水行在 usage.requests 里;
   *           行内字段名一个不改(id / taskId / role / tier / provider /
   *           model / modelId / inputTokens / outputTokens / costUsd / priced /
   *           latencyMs / usageEstimated / status / error / kind /
   *           parentRequestId / decision / createdAt),
   *           下一个任务的面板直接吃这份数据。
   *           (kind = 这一行是决策调用还是执行调用;parentRequestId = 执行行指向
   *            它依据的那次决策行;decision = 账本里存的那份决策记录 JSON 字符串;
   *            modelId = 这一行实际用的模型的 id —— 与 model(上游模型名)不是一套
   *            命名,决策记录里的 preferredModel 是模型 id,要比「AI 原本想用谁
   *            vs 实际用了谁」得拿 modelId 去比)
   */
  router.get('/api/router/status', async () => {
    const token = deps.credentials.get('yueya');
    // 默认端点用 providers/yueya.ts 里的 YUEYA_BASE_URL,别再写一份端口字面量。
    // 用 || 而不是 ??:端点存空串时 provider 自己会回落到默认端点(index.ts 的 endpointOf
    // 就是这个口径),状态接口得跟它一致,不然会拼出 '/v1/balance' 这种非法地址。
    const rawBase = deps.credentials.get('yueya:baseUrl') || YUEYA_BASE_URL;
    // 凭据里存的是 OpenAI 兼容基址(带 /v1),而调度服务的余额/流水挂在服务根下 ——
    // 直接拼会打成 /v1/v1/balance(404)。先剥掉尾部的 /v1。
    const baseUrl = rawBase.replace(/\/+$/, '').replace(/\/v1$/, '');
    if (!token) {
      return {
        status: 200,
        body: { ok: true, data: { configured: false, baseUrl } }
      };
    }
    try {
      // 超时必须有:调度服务挂住时,这个请求会无限期挂着,界面就一直转。
      const init = {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(3000)
      };
      const res = await fetch(baseUrl + '/v1/balance', init);
      const usageRes = await fetch(baseUrl + '/v1/usage', init);
      // 上游的 401/404 必须原样带出来 —— 令牌错或地址错时,
      // 不能伪装成「已连接、没有数据」:那种情况下消费方只看到空列表,
      // 最典型的真实故障会被呈现成一切正常。
      if (!res.ok || !usageRes.ok) {
        const bad = !res.ok ? res : usageRes;
        const body = await bad.json().catch(() => null) as { error?: string } | null;
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              configured: true,
              baseUrl,
              reachable: false,
              error: body?.error ?? ('调度服务返回 HTTP ' + bad.status)
            }
          }
        };
      }
      const balance = await res.json() as { data?: unknown };
      const usage = await usageRes.json() as { data?: unknown };
      // 计费模式从余额那边带过来(调度服务是唯一知道的地方)。
      const balanceData = balance.data as { billing_mode?: string } | null;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            configured: true,
            baseUrl,
            reachable: true,
            billingMode: balanceData?.billing_mode ?? 'local',
            balance: balance.data ?? null,
            usage: usage.data ?? null
          }
        }
      };
    } catch (err) {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            configured: true,
            baseUrl,
            reachable: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      };
    }
  });

  /** 数据目录位置(界面里显示 / 打开用) */
  router.get('/api/app/paths', () => ({
    status: 200,
    body: {
      ok: true,
      data: {
        dataDir: deps.paths.dataDir,
        skillsDir: deps.skillsDir,
        notesDir: deps.notesDir,
        workspaceRoot: effectiveWorkspace()
      }
    }
  }));

  /**
   * 对话背景图:上传(界面用 canvas 缩好之后以 data URL 传上来)。
   *
   * 亮度 / 繁简度是界面在 canvas 里量出来的,原样存下来 ——
   * 之后换主题、换机器都不用重新量,自动模糊度能直接算出来。
   */
  router.post('/api/appearance/background', (req) => {
    const body = (req.body ?? {}) as { dataUrl?: string; luma?: number; contrast?: number };
    const saved = saveBackgroundImage(String(body.dataUrl ?? ''));
    if (!saved) {
      return {
        status: 400,
        body: { ok: false, error: '图片格式不对(只收 png / jpeg / webp)或超过 8MB' }
      };
    }
    const num = (v: unknown, dflt: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : dflt;
    };
    const next = deps.settings.update({
      backgroundImage: saved.file,
      backgroundLuma: num(body.luma, 0),
      backgroundContrast: num(body.contrast, 0)
    });
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          file: saved.file,
          bytes: saved.bytes,
          mime: saved.mime,
          luma: next.backgroundLuma,
          contrast: next.backgroundContrast
        }
      }
    };
  });

  /** 取背景图本体(界面拿去做 blob URL) */
  router.get('/api/appearance/background', () => {
    const file = deps.settings.get().backgroundImage;
    const img = readBackgroundImage(file);
    if (!img) {
      return { status: 404, body: { ok: false, error: '还没设置背景图' } };
    }
    return {
      status: 200,
      body: null,
      raw: new Uint8Array(img.bytes),
      headers: {
        'content-type': img.mime,
        'cache-control': 'no-store'
      }
    };
  });

  /** 换掉 / 清除背景图 */
  router.delete('/api/appearance/background', () => {
    removeBackgroundImage();
    const next = deps.settings.update({
      backgroundImage: '',
      backgroundLuma: 0,
      backgroundContrast: 0
    });
    return { status: 200, body: { ok: true, data: { backgroundImage: next.backgroundImage } } };
  });

  /* ────────── 用户头像 ────────── */
  /** 上传头像:只收 png/jpeg/webp,上限 2MB,落盘数据目录 */
  router.post('/api/appearance/avatar', (req) => {
    const body = (req.body ?? {}) as { dataUrl?: string };
    const saved = saveAvatarImage(String(body.dataUrl ?? ''));
    if (!saved) {
      return { status: 400, body: { ok: false, error: '头像格式不对(只收 png / jpeg / webp)或超过 2MB' } };
    }
    const next = deps.settings.update({ avatarImage: saved.file });
    return {
      status: 200,
      body: { ok: true, data: { file: next.avatarImage, bytes: saved.bytes, mime: saved.mime } }
    };
  });

  /** 取头像本体 */
  router.get('/api/appearance/avatar', () => {
    const img = readAvatarImage(deps.settings.get().avatarImage);
    if (!img) return { status: 404, body: { ok: false, error: '还没设置头像' } };
    return {
      status: 200,
      body: null,
      raw: new Uint8Array(img.bytes),
      headers: { 'content-type': img.mime, 'cache-control': 'no-store' }
    };
  });

  /** 清除头像 */
  router.delete('/api/appearance/avatar', () => {
    removeAvatarImage();
    const next = deps.settings.update({ avatarImage: '' });
    return { status: 200, body: { ok: true, data: { avatarImage: next.avatarImage } } };
  });

  /* ────────── 本地账户(注册 / 登录) ──────────
   * 纯本地口令,scrypt 加盐摘要,不上传、不进日志。
   * 登录态是运行时内存状态:Core 重启后需重新登录。
   * 未注册时无需登录(向后兼容老用户)。
   */
  const hashPassword = (password: string, salt: string): string =>
    scryptSync(password, salt, 64).toString('hex');

  router.get('/api/account/status', () => ({
    status: 200,
    body: {
      ok: true,
      data: {
        registered: deps.settings.get().accountRegistered,
        loggedIn,
        userName: deps.settings.get().userName
      }
    }
  }));

  router.post('/api/account/register', (req) => {
    const body = (req.body ?? {}) as { userName?: string; password?: string };
    const name = String(body.userName ?? '').trim().slice(0, 40);
    const password = String(body.password ?? '');
    if (!name) return { status: 400, body: { ok: false, error: '请填写显示名' } };
    if (password.length < 6) return { status: 400, body: { ok: false, error: '口令至少 6 位' } };
    const salt = randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    deps.settings.update({
      userName: name,
      accountRegistered: true,
      accountSalt: salt,
      accountPasswordHash: hash
    });
    loggedIn = true;
    return { status: 200, body: { ok: true, data: { registered: true, loggedIn: true, userName: name } } };
  });

  router.post('/api/account/login', (req) => {
    const body = (req.body ?? {}) as { password?: string };
    const s = deps.settings.get();
    if (!s.accountRegistered) {
      return { status: 400, body: { ok: false, error: '还没有注册本地账户' } };
    }
    const attempt = Buffer.from(hashPassword(String(body.password ?? ''), s.accountSalt), 'hex');
    const real = Buffer.from(s.accountPasswordHash, 'hex');
    const ok = attempt.length === real.length && timingSafeEqual(attempt, real);
    if (!ok) return { status: 401, body: { ok: false, error: '口令不正确' } };
    loggedIn = true;
    return { status: 200, body: { ok: true, data: { loggedIn: true, userName: s.userName } } };
  });

  router.post('/api/account/logout', () => {
    loggedIn = false;
    return { status: 200, body: { ok: true, data: { loggedIn: false } } };
  });

  /** 远程审批配置(默认关) + 用户白名单 */
  router.put('/api/gateway/config', (req) => {
    const body = (req.body ?? {}) as { remoteApproval?: boolean; allowlist?: string[] };
    const cfg = deps.gateway.setConfig({
      remoteApproval: body.remoteApproval,
      allowlist: body.allowlist
    });
    return { status: 200, body: { ok: true, data: cfg } };
  });

  /** 手动触发一次轮询(调试 / 验收用) */
  router.post('/api/gateway/poll', async () => {
    const handled = await deps.gateway.pollOnce();
    return { status: 200, body: { ok: true, data: { handled } } };
  });

  /** 定时任务:列表 */
  router.get('/api/cron', () => {
    const withDesc = (t: ReturnType<typeof listCronTasks>[number]) => {
      let description = t.expression;
      try {
        description = describeCron(t.expression);
      } catch {
        // 表达式非法时原样显示,等用户改
      }
      return { ...t, description };
    };
    return {
      status: 200,
      body: { ok: true, data: listCronTasks(deps.db).map(withDesc) }
    };
  });

  /** 新建定时任务 */
  router.post('/api/cron', (req) => {
    const body = (req.body ?? {}) as {
      name?: string; expression?: string; prompt?: string;
      provider?: string; model?: string; channel?: string; enabled?: boolean;
    };
    const name = (body.name ?? '').trim();
    const expression = (body.expression ?? '').trim();
    const prompt = (body.prompt ?? '').trim();
    if (!name) return { status: 400, body: { ok: false, error: 'name required' } };
    if (!prompt) return { status: 400, body: { ok: false, error: 'prompt required' } };
    try {
      parseCron(expression);
    } catch (err) {
      return {
        status: 400,
        body: { ok: false, error: err instanceof Error ? err.message : 'cron 表达式非法' }
      };
    }
    const task = createCronTask(deps.db, {
      name,
      expression,
      prompt,
      provider: body.provider,
      model: body.model,
      channel: (body.channel as never) ?? undefined,
      enabled: body.enabled
    });
    return { status: 201, body: { ok: true, data: task } };
  });

  /** 修改定时任务 */
  router.put('/api/cron/:id', (req) => {
    const id = req.params?.id ?? '';
    const body = (req.body ?? {}) as {
      name?: string; expression?: string; prompt?: string;
      provider?: string; model?: string; channel?: string; enabled?: boolean;
    };
    if (body.expression !== undefined) {
      try {
        parseCron(body.expression);
      } catch (err) {
        return {
          status: 400,
          body: { ok: false, error: err instanceof Error ? err.message : 'cron 表达式非法' }
        };
      }
    }
    const task = updateCronTask(deps.db, id, {
      name: body.name,
      expression: body.expression,
      prompt: body.prompt,
      provider: body.provider,
      model: body.model,
      channel: body.channel as never,
      enabled: body.enabled
    });
    if (!task) return { status: 404, body: { ok: false, error: 'task not found' } };
    return { status: 200, body: { ok: true, data: task } };
  });

  /** 删除定时任务 */
  router.delete('/api/cron/:id', (req) => {
    const id = req.params?.id ?? '';
    const ok = deleteCronTask(deps.db, id);
    if (!ok) return { status: 404, body: { ok: false, error: 'task not found' } };
    return { status: 200, body: { ok: true, data: { id } } };
  });

  /** 立即执行一次 */
  router.post('/api/cron/:id/run', async (req) => {
    const id = req.params?.id ?? '';
    const task = getCronTask(deps.db, id);
    if (!task) return { status: 404, body: { ok: false, error: 'task not found' } };
    const result = await deps.cron.runNow(task);
    return { status: 200, body: { ok: true, data: result } };
  });

  /** 可用推送通道 */
  router.get('/api/push/channels', () => ({
    status: 200,
    body: {
      ok: true,
      data: deps.push.list().map((a) => ({
        id: a.id, label: a.label, available: a.available()
      }))
    }
  }));

  /** 技能:列表 / 检索 */
  router.get('/api/skills', (req) => {
    syncSkillsFromDisk(deps.db, deps.skillsDir);
    const q = String(req.query?.['q'] ?? '').trim();
    const data = q
      ? searchSkills(deps.db, q, Number(req.query?.['limit']) || 20)
      : listSkills(deps.db);
    return { status: 200, body: { ok: true, data } };
  });

  /** 手动新增技能 */
  router.post('/api/skills', (req) => {
    const body = (req.body ?? {}) as {
      name?: string; description?: string; tags?: string[];
      tools?: string[]; body?: string;
    };
    const name = (body.name ?? '').trim();
    if (!name) return { status: 400, body: { ok: false, error: 'name required' } };
    const s = saveSkill(deps.db, deps.skillsDir, {
      name,
      description: body.description ?? '',
      tags: body.tags ?? [],
      tools: body.tools ?? [],
      body: body.body ?? '',
      auto: false
    });
    return { status: 201, body: { ok: true, data: s } };
  });

  /** 编辑 / 启用禁用技能 */
  router.put('/api/skills/:id', (req) => {
    const id = Number(req.params?.id ?? '');
    const existing = getSkill(deps.db, id);
    if (!existing) return { status: 404, body: { ok: false, error: 'skill not found' } };
    const body = (req.body ?? {}) as {
      name?: string; description?: string; tags?: string[];
      tools?: string[]; body?: string; enabled?: boolean;
    };
    const hasContent =
      body.name !== undefined || body.description !== undefined ||
      body.body !== undefined || body.tags !== undefined || body.tools !== undefined;
    if (hasContent) {
      saveSkill(deps.db, deps.skillsDir, {
        name: body.name ?? existing.name,
        description: body.description ?? existing.description,
        tags: body.tags ?? existing.tags,
        tools: body.tools ?? existing.tools,
        body: body.body ?? existing.body,
        auto: existing.auto
      });
    }
    // 启禁用放在内容更新之后,避免 saveSkill 把 enabled 覆盖回去
    if (body.enabled !== undefined) {
      setSkillEnabled(deps.db, id, body.enabled, deps.skillsDir);
    }
    const s = getSkill(deps.db, id);
    return { status: 200, body: { ok: true, data: s } };
  });

  /** 删除技能 */
  router.delete('/api/skills/:id', (req) => {
    const id = Number(req.params?.id ?? '');
    const ok = deleteSkill(deps.db, deps.skillsDir, id);
    if (!ok) return { status: 404, body: { ok: false, error: 'skill not found' } };
    return { status: 200, body: { ok: true, data: { id } } };
  });
  /** 技能市场:拉索引并验签(只用户点时才请求,不做后台自动检查) */
  router.get('/api/skill-market/index', async () => {
    const s = deps.settings.get();
    const url = (s.skillMarketUrl ?? '').trim();
    if (!url) {
      return { status: 200, body: { ok: false, error: '还没配置技能市场地址' } };
    }
    try {
      const index = await fetchSkillIndex(url);
      const sig = verifySkillIndexSignature(index, s.skillTrustedKeys ?? []);
      const existing = new Map(listSkills(deps.db).map((x) => [x.name, x]));
      const skills = index.skills.map((e) => {
        const own = e.signature ? verifySkillEntrySignature(e, s.skillTrustedKeys ?? []) : null;
        const trusted = sig.verified || own?.verified === true;
        return {
          id: e.id,
          name: e.name,
          description: e.description ?? '',
          version: e.version ?? '',
          sha256: e.sha256,
          trusted,
          trust: sig.verified
            ? '索引签名有效'
            : own?.verified
              ? '作者签名有效'
              : '未签名',
          imported: existing.has(e.name)
        };
      });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            index: { version: index.version, publisher: index.publisher ?? '', signature: sig },
            skills
          }
        }
      };
    } catch (err) {
      return {
        status: 200,
        body: { ok: false, error: err instanceof Error ? err.message : String(err) }
      };
    }
  });

  /**
   * 技能市场:导入一个技能。
   *
   * 导入时**重新拉一次索引**再验签,而不是复用面板上那份缓存 ——
   * 中间索引可能被换掉(TOCTOU),重新拉 + 重新验签才是导入那一刻的真实依据。
   */
  router.post('/api/skill-market/import', async (req) => {
    const body = (req.body ?? {}) as { id?: string };
    const id = String(body.id ?? '').trim();
    if (!id) return { status: 400, body: { ok: false, error: 'id required' } };
    const s = deps.settings.get();
    const url = (s.skillMarketUrl ?? '').trim();
    if (!url) {
      return { status: 400, body: { ok: false, error: '还没配置技能市场地址' } };
    }
    let index;
    try {
      index = await fetchSkillIndex(url);
    } catch (err) {
      return {
        status: 200,
        body: { ok: false, error: err instanceof Error ? err.message : String(err) }
      };
    }
    const entry = index.skills.find((e) => e.id === id);
    if (!entry) return { status: 404, body: { ok: false, error: '市场里没有这个技能' } };
    const sig = verifySkillIndexSignature(index, s.skillTrustedKeys ?? []);
    const result = await importSkillFromMarket(entry, {
      skillsDir: deps.skillsDir,
      indexVerified: sig.verified,
      trustedKeys: s.skillTrustedKeys ?? []
    });
    if (result.ok) syncSkillsFromDisk(deps.db, deps.skillsDir);
    return { status: 200, body: { ok: result.ok, data: result, error: result.reason } };
  });


  /** 语义记忆:列表 / 检索 */
  router.get('/api/memory/facts', (req) => {
    const q = String(req.query?.['q'] ?? '').trim();
    const limit = Number(req.query?.['limit']) || 200;
    const data = q ? searchFacts(deps.db, q, limit) : listFacts(deps.db, limit);
    return { status: 200, body: { ok: true, data } };
  });

  /** 新增一条语义记忆 */
  router.post('/api/memory/facts', (req) => {
    const body = (req.body ?? {}) as { body?: string; kind?: string; tags?: string };
    const text = (body.body ?? '').trim();
    if (!text) return { status: 400, body: { ok: false, error: 'body required' } };
    const id = rememberFact(deps.db, {
      body: text,
      kind: body.kind ?? 'fact',
      tags: body.tags ?? ''
    });
    return { status: 201, body: { ok: true, data: { id } } };
  });

  /** 删除一条语义记忆 */
  router.delete('/api/memory/facts/:id', (req) => {
    const id = Number(req.params?.id ?? '');
    if (!Number.isFinite(id)) {
      return { status: 400, body: { ok: false, error: 'invalid id' } };
    }
    const ok = deleteFact(deps.db, id);
    if (!ok) return { status: 404, body: { ok: false, error: 'fact not found' } };
    return { status: 200, body: { ok: true, data: { id } } };
  });

  /** 长期笔记(MEMORY.md / USER.md) */
  router.get('/api/memory/notes', () => ({
    status: 200,
    body: { ok: true, data: readNotes(deps.notesDir) }
  }));

  router.put('/api/memory/notes/:kind', (req) => {
    const kind = String(req.params?.kind ?? '').toUpperCase();
    if (kind !== 'MEMORY' && kind !== 'USER') {
      return { status: 400, body: { ok: false, error: 'kind 必须是 MEMORY 或 USER' } };
    }
    const body = (req.body ?? {}) as { content?: string };
    writeNote(deps.notesDir, kind as NoteKind, body.content ?? '');
    return { status: 200, body: { ok: true, data: { kind } } };
  });

  /** 待审批列表(UI 弹窗用) */
  router.get('/api/approvals', () => ({
    status: 200,
    body: { ok: true, data: deps.approvals.list() }
  }));

  /** 审批裁决:批准 / 拒绝 / 改写参数 */
  router.post('/api/approvals/:id', (req) => {
    const id = req.params?.id ?? '';
    const body = (req.body ?? {}) as {
      decision?: string; args?: Record<string, unknown>; reason?: string;
    };
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'modify') {
      return {
        status: 400,
        body: { ok: false, error: 'decision 必须是 approve / reject / modify' }
      };
    }
    const ok = deps.approvals.resolve(id, {
      decision,
      args: body.args,
      reason: body.reason
    });
    if (!ok) {
      return { status: 404, body: { ok: false, error: 'approval not found: ' + id } };
    }
    return { status: 200, body: { ok: true, data: { id, decision } } };
  });

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (process.env.HERMES_HTTP_LOG) {
      console.error('[core-http]', req.method, req.url);
    }
    const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? '127.0.0.1'));
    const headers = req.headers as Record<string, string | string[] | undefined>;

    const verdict = deps.auth.checkHttp(headers);
    if (!verdict.ok) {
      res.writeHead(verdict.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: verdict.reason }));
      return;
    }

    const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    const body = hasBody ? await readBody(req) : {};
    const result = await router.handle({
      method: req.method ?? 'GET',
      path: url.pathname,
      body,
      query: Object.fromEntries(url.searchParams.entries())
    });

    // 二进制响应(背景图):原样写出去,不进 JSON
    if (result.raw) {
      res.writeHead(result.status, {
        'content-type': 'application/octet-stream',
        ...(result.headers ?? {})
      });
      res.end(Buffer.from(result.raw));
      return;
    }
    res.writeHead(result.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  };

  const server = http.createServer((req, res) => {
    // 路由内部抛异常时必须回一个响应:否则请求一直挂着,
    // 客户端只能等到超时,而且异常还会变成未处理的 rejection。
    void handle(req, res).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ ok: false, error: message }));
      } catch {
        // 连接已经断了就没什么可做的
      }
    });
  });

  return server;
}
