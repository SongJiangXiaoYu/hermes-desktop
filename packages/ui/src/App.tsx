import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { TopBar } from './components/TopBar.js';
import { Rail, type ViewKey } from './components/Rail.js';
import { SessionList, type SessionRow } from './components/SessionList.js';
import { Composer } from './components/Composer.js';
import { StatusBar } from './components/StatusBar.js';
import { Inspector, type ToolActivity } from './components/Inspector.js';
import {
  appendWarning,
  EMPTY_STREAM,
  streamErrorView,
  type StreamState
} from './components/streamModel.js';
import { SettingsView } from './components/SettingsView.js';
import { ProfileView } from './components/ProfileView.js';
import { Onboarding } from './components/Onboarding.js';
import type { RouterStatus } from './components/RouterPanel.js';
import { LoginView } from './components/LoginView.js';
import type { PermissionLevel } from './components/PermissionPicker.js';
import { ModelPicker, type ModelOption } from './components/ModelPicker.js';
import { PlaceholderView } from './components/PlaceholderView.js';
import { ApprovalModal, type ApprovalInfo } from './components/ApprovalModal.js';
import { ToolTrace } from './components/ToolTrace.js';
import { MemoryView, type MemoryFactRow, type NoteRow } from './components/MemoryView.js';
import { SkillsView, type SkillRow, type MarketState, type MarketSkillRow } from './components/SkillsView.js';
import type { MentionFile } from './components/MentionPicker.js';
import type { McpServerRow, McpStatusRow } from './components/McpServers.js';
import { CronView, type CronTaskRow, type PushChannelRow } from './components/CronView.js';
import {
  GatewayView, type GatewayConfigRow,
  type GatewayPlatformRow, type GatewaySessionRow
} from './components/GatewayView.js';
import { IconSpark, IconCode, IconTerminal, IconChat } from './components/Icons.js';
import {
  applyTheme, resolveTheme, THEME_STORAGE_KEY, type ThemeName
} from './theme.js';
import { autoBlurFor, autoScrimFor, clampBlur, clampScrim } from './components/background.js';
import { prepareBackground } from './components/backgroundDom.js';
import appIcon from './assets/icon/icon-128.png';
import {
  providerLabel,
  routerUsageAfterEvent
} from './components/settingsModel.js';
import {
  splitStreamText,
  verificationFromEvent,
  type VerificationReceipt
} from './components/verificationModel.js';
import { orchestrationFromEvent, type OrchestrationReceipt } from './components/orchestrationModel.js';
import { safetyFromEvent, type SafetyReceipt } from './components/safetyModel.js';
import type {
  AppPaths, AppSettings, DataCleanResult, DataExportResult, ProviderInfo, RouterReceipt, ToolRow, UpdateResult
} from './components/settingsModel.js';
import { REDO_STARTED_MARKER, type CoreEvent } from '@hermes/shared';

declare global {
  interface Window {
    hermes?: {
      getConnection(): Promise<{ port: number; token: string } | null>;
      setSymbolColor(color: string): Promise<{ ok: boolean }>;
      getAutoStart(): Promise<{ ok: boolean; enabled: boolean }>;
      setAutoStart(enabled: boolean): Promise<{ ok: boolean; enabled: boolean }>;
      getCloseToTray(): Promise<{ ok: boolean; enabled: boolean }>;
      setCloseToTray(enabled: boolean): Promise<{ ok: boolean; enabled: boolean }>;
      getAppVersion(): Promise<{ ok: boolean; version: string }>;
      openPath(target: string): Promise<{ ok: boolean }>;
      /** 用系统默认浏览器打开外部链接(充值入口那种) */
      openExternal(target: string): Promise<{ ok: boolean }>;
      selectDirectory(): Promise<{ ok: boolean; path: string }>;
      quitForUpdate(): Promise<{ ok: boolean }>;
      request(path: string, init?: RequestInit): Promise<unknown>;
      requestDirect(path: string, init?: RequestInit): Promise<unknown>;
      onCoreEvent(cb: (envelope: unknown) => void): () => void;
      onCoreStatus(cb: (status: { state: 'crashed' | 'restarted'; code?: number }) => void): () => void;
    };
  }
}

interface ApiResult<T> { ok: boolean; data?: T; error?: string }

interface MessageRow {
  role: string;
  content: string;
  toolName?: string;
  toolOk?: boolean;
}

// 流式气泡的状态与纯逻辑在 streamModel.ts(组件模块不当纯逻辑的落脚点)。


/** 未交付模块的说明:明确归属里程碑 */
const VIEW_META: Record<string, { title: string; milestone: string; desc: string }> = {};

const QUICK_ACTIONS: Array<{ label: string; prompt: string; Icon: (p: { size?: number }) => JSX.Element }> = [
  { label: '图片生成', prompt: '帮我生成一张图片:', Icon: IconSpark },
  { label: '视频生成', prompt: '帮我做一段视频:', Icon: IconSpark },
  { label: '编程开发', prompt: '帮我实现一个功能:', Icon: IconCode },
  { label: 'Vibe Coding', prompt: '帮我把这个项目跑起来:', Icon: IconTerminal },
  { label: '问问月牙桥边', prompt: '帮我梳理一下现在的状态:', Icon: IconChat }
];

export function App() {
  const [view, setView] = useState<ViewKey>('chat');
  /** 用户中心里的子页:概览(个人中心) / 设置 */
  const [profileTab, setProfileTab] = useState<'overview' | 'settings'>('overview');
  const [connected, setConnected] = useState(false);
  const [coreVersion, setCoreVersion] = useState<string | undefined>();
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [stream, setStream] = useState<StreamState>(EMPTY_STREAM);
  const [input, setInput] = useState('');
  const [safeMode, setSafeMode] = useState(true);
  /** 会话级权限级别:主动询问 / 智能授权 / 始终授权 */
  const [permission, setPermission] = useState<PermissionLevel>('smart');
  // 设置页的「默认安全模式」要真的影响对话:之前两边各存各的,改设置没用
  const safeModeSynced = useRef(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  /** 发送在途锁 */
  const sendingRef = useRef(false);
  const [approval, setApproval] = useState<ApprovalInfo | null>(null);
  const [facts, setFacts] = useState<MemoryFactRow[]>([]);
  const [notes, setNotes] = useState<NoteRow[]>([]);
  const [memoryHits, setMemoryHits] = useState<Array<{ text: string; score: number }>>([]);
  const [skills, setSkills] = useState<SkillRow[]>([]);
  /** 技能市场(M9.1) */
  const [market, setMarket] = useState<MarketState>({
    open: false, busy: false, error: '', skills: []
  });
  /** MCP server 管理(M10) */
  const [mcpServers, setMcpServers] = useState<McpServerRow[]>([]);
  const [mcpStatus, setMcpStatus] = useState<McpStatusRow[]>([]);
  const [mcpBusy, setMcpBusy] = useState(false);
  /** 更新安装器启动失败的原因 */
  const [installError, setInstallError] = useState('');
  /** 对话背景图的 blob URL(从 Core 取回本体后本地生成) */
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  /** 用户头像的 blob URL */
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  /** 本地账户状态 */
  const [accountStatus, setAccountStatus] = useState<{
    registered: boolean; loggedIn: boolean; userName: string;
  } | null>(null);
  /** 个人中心登录门:登录 / 注册 切换 */
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [cronTasks, setCronTasks] = useState<CronTaskRow[]>([]);
  const [pushChannels, setPushChannels] = useState<PushChannelRow[]>([]);
  const [badge, setBadge] = useState(0);
  /** 调度回执:最近一次调度实际用了哪个模型、花了多少钱(没有回执就不显示) */
  const [routerUsage, setRouterUsage] = useState<RouterReceipt | null>(null);
  /** 答案验收回执:这一轮的回答有没有满足用户提的要求(没有回执就不显示) */
  const [verification, setVerification] = useState<VerificationReceipt | null>(null);
  /** 编排回执:这一轮是怎么分工的(没有回执就不显示) */
  const [orchestration, setOrchestration] = useState<OrchestrationReceipt | null>(null);
  /** 输出检查回执(Core 那个「输出安全审核」节点;没有回执就不显示) */
  const [safety, setSafety] = useState<SafetyReceipt | null>(null);
  /** 调度服务状态(余额 / 流水),设置页的调度面板用 */
  const [routerStatus, setRouterStatus] = useState<RouterStatus | null>(null);
  const [gwConfig, setGwConfig] = useState<GatewayConfigRow>({ remoteApproval: false, allowlist: [] });
  const [gwSessions, setGwSessions] = useState<GatewaySessionRow[]>([]);
  const [gwPlatforms, setGwPlatforms] = useState<GatewayPlatformRow[]>([]);
  const [appVersion, setAppVersion] = useState('');
  const [updateManifestUrl, setUpdateManifestUrl] = useState('');
  const [closeToTray, setCloseToTray] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  // 主题最终由应用设置决定(跟随系统 / 深色 / 浅色);
  // 本地存储只作首次启动、Core 设置还没回来之前的兜底。
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [themePrefLocal, setThemePrefLocal] = useState<'dark' | 'light'>(() =>
    resolveTheme(localStorage.getItem(THEME_STORAGE_KEY))
  );
  const [systemDark, setSystemDark] = useState(true);
  const themePref = appSettings?.theme ?? themePrefLocal;
  const theme: ThemeName =
    themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;

  // 跟随系统时,系统主题变了要跟着变
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => setSystemDark(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);
  /** 功能区导航折叠(顶栏左侧按钮控制):对话/技能/记忆/定时/网关 */
  const [navCollapsed, setNavCollapsed] = useState(false);
  /** 会话列表折叠(会话列表自己的按钮控制) */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [model, setModel] = useState('MiniMax-M3.1-Flash');
  const [provider, setProvider] = useState('minimax');
  const [toolRows, setToolRows] = useState<ToolRow[]>([]);
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [appPaths, setAppPaths] = useState<AppPaths | null>(null);
  /** 会话搜索聚焦信号(顶栏搜索按钮 → 侧栏搜索框) */
  const [searchPing, setSearchPing] = useState(0);

  // 主题写到根元素,整套界面靠 CSS 变量换肤;localStorage 记住选择
  useEffect(() => {
    applyTheme(theme, document.documentElement);
    try { localStorage.setItem(THEME_STORAGE_KEY, theme); } catch { /* 忽略 */ }
    // 原生窗口按钮跟着主题换色
    void window.hermes?.setSymbolColor(theme === 'dark' ? '#9A9BA0' : '#4A5468');
  }, [theme]);

  const refresh = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/sessions');
      const body = res as ApiResult<SessionRow[]>;
      if (body?.ok && Array.isArray(body.data)) setSessions(body.data);
    } catch {
      // Core 未就绪时静默 —— 状态栏会显示未连接
    }
  }, []);

  const refreshProviders = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/providers');
      const body = res as ApiResult<ProviderInfo[]>;
      if (body?.ok && Array.isArray(body.data)) setProviders(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);
  /** 载入应用设置(模型 / 路由 / 权限 / 工具 / 外观) */
  const loadSettings = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/settings');
      const body = res as ApiResult<AppSettings>;
      if (body?.ok && body.data) setAppSettings(body.data);
    } catch {
      // Core 未就绪时保持空
    }
  }, []);

  /** 载入工具清单 */
  const loadTools = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/tools');
      const body = res as ApiResult<ToolRow[]>;
      if (body?.ok && Array.isArray(body.data)) setToolRows(body.data);
    } catch {
      // Core 未就绪时保持空
    }
  }, []);

  /** 载入可选模型 */
  const loadModels = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/models');
      const body = res as ApiResult<Array<{ id: string; models: string[] }>>;
      if (body?.ok && Array.isArray(body.data)) {
        setModelOptions(body.data.map((m) => ({
          id: m.id,
          label: providerLabel(m.id),
          models: m.models ?? []
        })));
      }
    } catch {
      // Core 未就绪时保持空
    }
  }, []);

  /** 载入数据目录位置 */
  const loadPaths = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/app/paths');
      const body = res as ApiResult<AppPaths>;
      if (body?.ok && body.data) setAppPaths(body.data);
    } catch {
      // Core 未就绪时保持空
    }
  }, []);

  /** 局部更新应用设置 */
  const saveSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const res = await window.hermes?.requestDirect('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const body = res as ApiResult<AppSettings>;
    if (!body?.ok || !body.data) throw new Error(body?.error ?? '设置保存失败');
    setAppSettings(body.data);
  }, []);

  /**
   * 对话背景图:Core 只存文件,界面取回来自己生成 blob URL。
   *
   * 走渲染进程直连 127.0.0.1(和 @ 引用那个探测一样,已实测可行),
   * 免得为一个图片再开一条主进程转发通道。
   */
  useEffect(() => {
    const file = appSettings?.backgroundImage ?? '';
    if (!file) {
      setBgUrl(null);
      return;
    }
    let disposed = false;
    let objectUrl: string | null = null;
    void (async () => {
      try {
        const conn = await window.hermes?.getConnection();
        if (!conn) return;
        const res = await fetch(`http://127.0.0.1:${conn.port}/api/appearance/background`, {
          headers: { authorization: 'Bearer ' + conn.token }
        });
        if (!res.ok) {
          if (!disposed) setBgUrl(null);
          return;
        }
        const blob = await res.blob();
        objectUrl = URL.createObjectURL(blob);
        if (disposed) {
          URL.revokeObjectURL(objectUrl);
          return;
        }
        setBgUrl(objectUrl);
      } catch {
        if (!disposed) setBgUrl(null);
      }
    })();
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [appSettings?.backgroundImage]);

  /**
   * 用户头像:和背景图一样从 Core 取回本体做 blob URL。
   */
  useEffect(() => {
    const file = appSettings?.avatarImage ?? '';
    if (!file) {
      setAvatarUrl(null);
      return;
    }
    let disposed = false;
    let objectUrl: string | null = null;
    void (async () => {
      try {
        const conn = await window.hermes?.getConnection();
        if (!conn) return;
        const res = await fetch(`http://127.0.0.1:${conn.port}/api/appearance/avatar`, {
          headers: { authorization: 'Bearer ' + conn.token }
        });
        if (!res.ok) { if (!disposed) setAvatarUrl(null); return; }
        const blob = await res.blob();
        objectUrl = URL.createObjectURL(blob);
        if (disposed) { URL.revokeObjectURL(objectUrl); return; }
        setAvatarUrl(objectUrl);
      } catch {
        if (!disposed) setAvatarUrl(null);
      }
    })();
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [appSettings?.avatarImage]);

  /** 载入本地账户状态 */
  const loadAccount = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/account/status');
      const body = res as ApiResult<{ registered: boolean; loggedIn: boolean; userName: string }>;
      if (body?.ok && body.data) setAccountStatus(body.data);
    } catch { /* Core 未就绪 */ }
  }, []);

  /**
   * 有背景图时给根节点打个标记:直接压在图上的文字要加阴影才看得清。
   */
  useEffect(() => {
    if (bgUrl) document.documentElement.dataset.bg = 'on';
    else delete document.documentElement.dataset.bg;
  }, [bgUrl]);

  /**
   * 背景图的模糊与遮罩。
   *
   * 自动模式按图片算(亮度 → 遮罩,繁简度 → 模糊);
   * 手动模式用用户填的值。两者都在这里算,界面上显示的就是真在用的值。
   */
  const bgAdjust = appSettings?.backgroundAdjust ?? 'auto';
  const bgBlur = bgAdjust === 'manual'
    ? clampBlur(appSettings?.backgroundBlur ?? 3)
    : autoBlurFor(appSettings?.backgroundLuma ?? 0, appSettings?.backgroundContrast ?? 0, theme);
  const bgScrim = bgAdjust === 'manual'
    ? clampScrim(appSettings?.backgroundScrim ?? 0.28)
    : autoScrimFor(appSettings?.backgroundLuma ?? 0, theme);
  /** 自动模式下会取到的值(设置页如实显示,别让人猜) */
  const bgAuto = useMemo(
    () => ({
      blur: autoBlurFor(appSettings?.backgroundLuma ?? 0, appSettings?.backgroundContrast ?? 0, theme),
      scrim: autoScrimFor(appSettings?.backgroundLuma ?? 0, theme)
    }),
    [appSettings?.backgroundLuma, appSettings?.backgroundContrast, theme]
  );

  /** 换对话背景图:canvas 量好亮度与繁简度 → Core 落盘 */
  const uploadBackground = useCallback(async (
    file: File
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const { dataUrl, metrics } = await prepareBackground(file);
      const res = await window.hermes?.requestDirect('/api/appearance/background', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          dataUrl,
          luma: metrics.luma,
          contrast: metrics.contrast
        })
      });
      const body = res as { ok?: boolean; error?: string };
      if (!body?.ok) return { ok: false, error: body?.error ?? '保存失败' };
      await loadSettings();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [loadSettings]);

  /** 恢复默认背景(删文件 + 清设置) */
  const clearBackground = useCallback(async () => {
    await window.hermes?.requestDirect('/api/appearance/background', { method: 'DELETE' });
    await loadSettings();
  }, [loadSettings]);

  /** 上传用户头像:canvas 缩到 256px 见方再传,省带宽也省 Core 限额 */
  const uploadAvatar = useCallback(async (
    file: File
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.onload = () => {
          const img = new Image();
          img.onerror = () => reject(new Error('图片格式不支持'));
          img.onload = () => {
            const size = 256;
            const canvas = document.createElement('canvas');
            canvas.width = size; canvas.height = size;
            const ctx = canvas.getContext('2d');
            if (!ctx) { reject(new Error('无法处理图片')); return; }
            // 居中裁成正方形
            const side = Math.min(img.width, img.height);
            const sx = (img.width - side) / 2;
            const sy = (img.height - side) / 2;
            ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
            resolve(canvas.toDataURL('image/jpeg', 0.86));
          };
          img.src = String(reader.result);
        };
        reader.readAsDataURL(file);
      });
      const res = await window.hermes?.requestDirect('/api/appearance/avatar', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dataUrl })
      });
      const body = res as { ok?: boolean; error?: string };
      if (!body?.ok) return { ok: false, error: body?.error ?? '保存失败' };
      await loadSettings();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [loadSettings]);

  /** 清除用户头像 */
  const clearAvatar = useCallback(async () => {
    await window.hermes?.requestDirect('/api/appearance/avatar', { method: 'DELETE' });
    await loadSettings();
  }, [loadSettings]);

  /** 账户操作:注册 / 登录 / 退出 */
  const accountAction = useCallback(async (
    action: 'register' | 'login' | 'logout',
    fields: { userName?: string; password?: string } = {}
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await window.hermes?.requestDirect(`/api/account/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(fields)
      });
      const body = res as { ok?: boolean; error?: string };
      await loadAccount();
      if (action !== 'logout') await loadSettings();
      if (!body?.ok) return { ok: false, error: body?.error ?? '操作失败' };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [loadAccount, loadSettings]);

  /** MCP server 列表 */
  const loadMcp = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/mcp/servers');
      const body = res as ApiResult<{ servers: McpServerRow[]; status: McpStatusRow[] }>;
      if (body?.ok && body.data) {
        setMcpServers(body.data.servers ?? []);
        setMcpStatus(body.data.status ?? []);
      }
    } catch {
      // Core 未就绪时保持空
    }
  }, []);

  /** 保存 MCP server 配置(Core 会热重载:断开旧的、重连、重新注册工具) */
  const saveMcp = useCallback(async (servers: McpServerRow[]) => {
    setMcpBusy(true);
    try {
      const res = await window.hermes?.requestDirect('/api/mcp/servers', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ servers })
      });
      const body = res as ApiResult<{ servers: McpServerRow[]; status: McpStatusRow[] }>;
      if (body?.ok && body.data) {
        setMcpServers(body.data.servers ?? []);
        setMcpStatus(body.data.status ?? []);
      }
    } finally {
      setMcpBusy(false);
    }
  }, []);

  /** 删掉一个 MCP server */
  const deleteMcp = useCallback(async (id: string) => {
    if (!window.confirm('删除这个 MCP server 配置?')) return;
    setMcpBusy(true);
    try {
      const res = await window.hermes?.requestDirect('/api/mcp/servers/' + encodeURIComponent(id), {
        method: 'DELETE'
      });
      const body = res as ApiResult<{ servers: McpServerRow[]; status: McpStatusRow[] }>;
      if (body?.ok && body.data) {
        setMcpServers(body.data.servers ?? []);
        setMcpStatus(body.data.status ?? []);
      }
    } finally {
      setMcpBusy(false);
    }
  }, []);

  /** 导出数据(规格 §4.6 数据组) */
  const exportDataFile = useCallback(async (
    opts: { targetPath?: string; includeCredentials?: boolean }
  ): Promise<DataExportResult> => {
    try {
      const res = await window.hermes?.requestDirect('/api/data/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(opts)
      });
      const body = res as { ok: boolean; data?: DataExportResult; error?: string };
      if (body?.ok && body.data) return body.data;
      return { ok: false, reason: body?.error ?? '导出失败' };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }, []);

  /** 清理数据 */
  const cleanDataFiles = useCallback(async (
    level: 'junk' | 'sessions'
  ): Promise<DataCleanResult> => {
    try {
      const res = await window.hermes?.requestDirect('/api/data/clean', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ level })
      });
      const body = res as { ok: boolean; data?: DataCleanResult; error?: string };
      if (body?.ok && body.data) return body.data;
      return { ok: false, reason: body?.error ?? '清理失败' };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }, []);

  /** 启停某个工具 */
  const toggleTool = useCallback(async (name: string, enabled: boolean) => {
    await window.hermes?.requestDirect('/api/tools/' + name, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    await loadTools();
  }, [loadTools]);

  /**
   * Core 崩溃 / 重启:状态栏要如实反映后端生死。
   * 以前这两个 IPC 没人接收,Core 挂了界面还显示"核心已连接"。
   */
  useEffect(() => {
    const off = window.hermes?.onCoreStatus?.((status) => {
      if (status.state === 'crashed') {
        setConnected(false);
        setStream((s) => ({
          ...s, done: true,
          warns: [...s.warns, '内核崩溃了(退出码 ' + (status.code ?? '?') + '),正在重启…']
        }));
      } else {
        setConnected(true);
        setStream((s) => ({ ...s, done: true, warns: [...s.warns, '内核已重启'] }));
      }
    });
    return () => { off?.(); };
  }, []);

  // 设置里的安全模式要能改到对话上。
  // 对话里的开关是本地状态,不会写回设置,所以这里同步不会互相打架。
  useEffect(() => {
    const want = appSettings?.safeMode;
    if (want === undefined) return;
    setSafeMode(want);
  }, [appSettings?.safeMode]);

  // 全局权限角色 → 会话级权限级别(主动询问 / 智能授权 / 始终授权)
  useEffect(() => {
    const role = appSettings?.permissionRole;
    if (!role) return;
    setPermission(role === 'careful' ? 'ask' : role === 'developer' ? 'allow' : 'smart');
  }, [appSettings?.permissionRole]);

  /** 在文件管理器里打开数据目录 */
  const openDataDir = useCallback(() => {
    if (appPaths?.dataDir) void window.hermes?.openPath(appPaths.dataDir);
  }, [appPaths]);

  // 界面缩放
  useEffect(() => {
    const scale = appSettings?.fontScale ?? 1;
    document.documentElement.style.zoom = scale === 1 ? '' : String(scale);
  }, [appSettings?.fontScale]);

  const loadMessages = useCallback(async (sessionId: string) => {
    try {
      const res = await window.hermes?.requestDirect('/api/sessions/' + sessionId + '/messages');
      const body = res as ApiResult<MessageRow[]>;
      if (body?.ok && Array.isArray(body.data)) setMessages(body.data);
    } catch {
      // 会话不存在时静默
    }
  }, []);

  /**
   * 当前会话 id(事件回调里要用,但不想让回调随它重建 ——
   * 回调重建会重订阅,可能漏掉中间那几条事件)。
   */
  const activeIdRef = useRef<string | null>(null);
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  /** 当前流式气泡的文本(重做收尾时用它切掉上一段) */
  const streamTextRef = useRef('');
  useEffect(() => { streamTextRef.current = stream.text; }, [stream.text]);

  /** 把 Core 事件合并进流式状态 */
  const applyEvent = useCallback((ev: CoreEvent) => {
    // 「自动重做开始了」:把当前流式气泡收尾 ——
    // 库里此时已经有上一版回答了,重读一遍消息,再把流式文本切掉,
    // 重做后的回答就另起一个气泡(界面对上库里那两个助手消息)。
    if (ev.kind === 'warning' && ev.message.includes(REDO_STARTED_MARKER)) {
      const sid = activeIdRef.current;
      const before = streamTextRef.current;
      if (sid) {
        void loadMessages(sid).then(() => {
          setStream((s) => {
            // 切分是**纯函数**(verificationModel.splitStreamText):
            // 剥掉上一版、保留重做后新吐的字;对不上就**不切**
            // (A+B 挤在一个气泡,但一个字都不丢)。
            const split = splitStreamText(s.text, before);
            if (!split.newBubble) return s;
            return { ...s, text: split.text, reasoning: '', tools: [] };
          });
        });
      }
    }
    setStream((prev) => {
      // 列表也要**复制**一份:直接沿用 prev 的数组,往里 push 会改到旧状态。
      const next: StreamState = { ...prev, tools: [...prev.tools], warns: [...prev.warns] };
      switch (ev.kind) {
        case 'text_delta':
          next.text += ev.delta;
          break;
        case 'reasoning_delta':
          next.reasoning += ev.delta;
          break;
        case 'tool_call_start':
          next.tools.push({ callId: ev.callId, name: ev.name, state: 'run' });
          break;
        case 'tool_call_end': {
          // 按 callId 匹配,而不是"取最后一项" —— 一轮里并发多个工具时,
          // 取最后一项会把状态写到错误的行上。同时按 ok 决定成败,不能一律写成 ok。
          const t = next.tools.find((x) => x.callId === ev.callId) ??
            next.tools[next.tools.length - 1];
          if (t) {
            t.state = ev.ok ? 'ok' : 'err';
            t.duration = ev.ok ? 'ok' : 'err';
          }
          break;
        }
        case 'done':
          next.done = true;
          break;
        case 'warning':
          // 非终止:备用 provider 可能顶上,不要当成错误弹红框
          // **一条一条往列表里加** —— 覆盖式写法会把前面几条降级说明吃掉。
          next.warns = appendWarning(next.warns, ev.message);
          break;
        case 'error':
          next.error = ev.message;
          // 错误码:界面按它显示该显示的话(唯一真源在 @hermes/router-core);
          // 服务端没给就是没给 —— 不猜。
          next.errorCode = ev.code ?? '';
          next.done = true;
          break;
        default:
          break;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      const conn = await window.hermes?.getConnection();
      if (disposed) return;
      if (conn) {
        setConnected(true);
        void refresh();
        void refreshProviders();
        void loadSettings();
        void loadTools();
        void loadModels();
        void loadPaths();
        void loadAccount();
      }
    })();
    const off = window.hermes?.onCoreEvent((envelope) => {
      const env = envelope as { event?: CoreEvent };
      const ev = env.event;
      if (!ev) return;
      if (ev.kind === 'core.ready') {
        setCoreVersion(ev.version);
        setConnected(true);
        void refresh();
        void refreshProviders();
        void loadAccount();
        return;
      }
      if (ev.kind === 'approval_request') {
        setApproval({
          approvalId: ev.approvalId,
          toolId: ev.toolId,
          tier: ev.tier,
          summary: ev.summary,
          reason: ev.reason
        });
        return;
      }
      if (ev.kind === 'skill_generated') {
        if (view === 'skills') void loadSkills();
        return;
      }
      if (ev.kind === 'tray_badge') {
        setBadge(Number(ev.count) || 0);
        return;
      }
      if (ev.kind === 'memory_hit') {
        setMemoryHits(ev.facts.map((f) => ({ text: f.body, score: f.percent })));
        return;
      }
      if (ev.kind === 'approval_resolved') {
        setApproval((cur) => (cur && cur.approvalId === ev.approvalId ? null : cur));
        return;
      }
      if (ev.kind === 'router_usage') {
        // 调度回执记下来给状态栏。放在会话过滤之前:
        // 状态栏是全局的,真实发生的开销不应因为切了会话就看不见。
        setRouterUsage((prev) => routerUsageAfterEvent(prev, ev));
        return;
      }
      if (ev.kind === 'verification') {
        // 验收结论也放在会话过滤之前 —— 它是全局状态栏上的一行。
        setVerification(verificationFromEvent(ev));
        return;
      }
      if (ev.kind === 'orchestration') {
        // 编排同样放在会话过滤之前 —— 状态栏是全局的。
        //
        // 编排事件**每一轮都发** ⇒ 它也是「新一轮开始了」的标记:
        // 调度回执跟着清 —— 这一轮不走调度服务时,状态栏不能继续显示
        // **上一轮**的模型与金额。
        setRouterUsage((prev) => routerUsageAfterEvent(prev, ev));
        setOrchestration(orchestrationFromEvent(ev));
        return;
      }
      if (ev.kind === 'output_safety') {
        // 输出检查结论也是全局状态栏上的一行(放在会话过滤之前)。
        //
        // 检查被关掉时 Core **压根不发这条事件** —— 那一栏就该是空的,
        // 不能留着上一轮的结果继续显示「通过」。
        setSafety(safetyFromEvent(ev));
        return;
      }
      if ('sessionId' in ev && ev.sessionId !== activeId) return;
      applyEvent(ev);
    });
    return () => { disposed = true; off?.(); };
  }, [refresh, refreshProviders, loadSettings, loadTools, loadModels, loadPaths, loadAccount, activeId, applyEvent, view]);

  /** 创建会话,返回新会话 id(失败返回 null) */
  const create = useCallback(async (): Promise<string | null> => {
    const res = await window.hermes?.requestDirect('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '新会话' })
    });
    const body = res as ApiResult<SessionRow>;
    if (body?.ok && body.data) {
      setActiveId(body.data.id);
      setMessages([]);
      setStream(EMPTY_STREAM);
      void refresh();
      return body.data.id;
    }
    return null;
  }, [refresh]);

  /** 重命名会话 */
  const renameSession = useCallback(async (sessionId: string, title: string): Promise<void> => {
    const res = await window.hermes?.requestDirect('/api/sessions/' + sessionId, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title })
    });
    const body = res as ApiResult<SessionRow>;
    if (body?.ok) void refresh();
  }, [refresh]);

  /** 删除会话 */
  const deleteSession = useCallback(async (sessionId: string): Promise<void> => {
    const res = await window.hermes?.requestDirect('/api/sessions/' + sessionId, { method: 'DELETE' });
    const body = res as ApiResult<unknown>;
    if (body?.ok) {
      if (activeId === sessionId) {
        setActiveId(null);
        setMessages([]);
        setStream(EMPTY_STREAM);
      }
      void refresh();
    }
  }, [refresh, activeId]);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text) return;
    // 在途锁:建会话的往返期间再按一次 Enter,会多建一个会话、
    // 把同一句话发给模型两遍(双倍费用,还多出一个用户看不到的孤儿会话)
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
    // 会话可能还没建好(用户点了发送但 create 还没回来)——先确保有会话
    let sid = activeId;
    if (!sid) {
      sid = await create();
      if (!sid) {
        setStream({ ...EMPTY_STREAM, error: '创建会话失败', done: true });
        return;
      }
    }
    setInput('');
    setMessages((m) => [...m, { role: 'user', content: text }]);
    setStream(EMPTY_STREAM);
    // 调度回执**每一轮重新开始**:这一轮不走调度服务(或者回执丢了)时,
    // 状态栏不能继续挂着**上一轮**的模型与金额 —— 那是在显示别人的账。
    setRouterUsage(null);
    // 验收回执与输出检查回执**同样每一轮重新开始**:
    //   · 验收:这一轮压根没跑出答案(被中止 / 所有 provider 都失败)时,
    //     Core 压根不发 verification 事件 —— 不复位的话,状态栏会继续挂着
    //     **上一轮**的「验收通过」/「N 条待确认」;
    //   · 输出检查:**检查被关掉时 Core 压根不发 output_safety 事件**
    //     (没检查过的东西不能说它通过了)—— 不复位的话,胶囊会一直挂着
    //     「通过」,而那一轮压根没检查。
    setVerification(null);
    setSafety(null);

    const res = await window.hermes?.requestDirect('/api/sessions/' + sid + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: text,
        provider,
        model,
        effort: 'low',
        yolo: permission === 'allow',
        permission
      })
    });
    const body = res as ApiResult<unknown>;
    if (!body?.ok) {
      setStream({ ...EMPTY_STREAM, error: body?.error ?? '请求失败', done: true });
    }
    } finally {
      sendingRef.current = false;
    }
  }, [activeId, input, provider, model, permission, create]);

  /** 是否正在生成(供"停止"按钮显示) */
  const running = !stream.done && Boolean(activeId) &&
    (stream.text.length > 0 || stream.reasoning.length > 0 || stream.tools.length > 0);

  /** 停止生成 */
  const abort = useCallback(async () => {
    if (!activeId) return;
    try {
      await window.hermes?.requestDirect('/api/sessions/' + activeId + '/abort', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
    } catch {
      // 忽略:失败也把 UI 置为完成,别让按钮卡在"停止"
    }
    setStream((s) => ({ ...s, done: true }));
  }, [activeId]);

  /** 审批裁决:批准 / 拒绝 */
  const decide = useCallback(async (
    approvalId: string,
    decision: 'approve' | 'reject'
  ) => {
    setApproval(null);
    try {
      await window.hermes?.requestDirect('/api/approvals/' + approvalId, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision,
          reason: decision === 'reject' ? '用户拒绝执行' : '用户批准'
        })
      });
    } catch {
      // 裁决失败时 Core 侧会超时自动拒绝,UI 不必额外处理
    }
  }, []);

  /** 载入语义记忆列表 / 检索 */
  /** 搜索请求序号:后发先至时,旧结果不能覆盖新结果 */
  const factsSeq = useRef(0);

  const loadFacts = useCallback(async (query = '') => {
    lastFactsQuery.current = query;
    const seq = ++factsSeq.current;
    try {
      const res = await window.hermes?.requestDirect(
        '/api/memory/facts' + (query ? '?q=' + encodeURIComponent(query) : '')
      );
      if (seq !== factsSeq.current) return;
      const body = res as ApiResult<MemoryFactRow[]>;
      if (body?.ok && Array.isArray(body.data)) setFacts(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 载入长期笔记 */
  const loadNotes = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/memory/notes');
      const body = res as ApiResult<NoteRow[]>;
      if (body?.ok && Array.isArray(body.data)) setNotes(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 最近一次记忆搜索词(删除后要沿用) */
  const lastFactsQuery = useRef('');

  /** 新增一条语义记忆 */
  const addFact = useCallback(async (body: string, kind: string) => {
    await window.hermes?.requestDirect('/api/memory/facts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, kind })
    });
    await loadFacts();
  }, [loadFacts]);

  /** 删除一条语义记忆 */
  const removeFact = useCallback(async (id: number) => {
    if (!window.confirm('删除这条记忆?此操作不可撤销。')) return;
    await window.hermes?.requestDirect('/api/memory/facts/' + id, { method: 'DELETE' });
    // 沿用当前搜索词:否则列表变全量,搜索框里还显示着旧关键词
    await loadFacts(lastFactsQuery.current);
  }, [loadFacts]);

  /** 保存长期笔记 */
  const saveNote = useCallback(async (kind: 'MEMORY' | 'USER', content: string) => {
    await window.hermes?.requestDirect('/api/memory/notes/' + kind, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content })
    });
    await loadNotes();
  }, [loadNotes]);

  // 进入记忆面板时拉一次数据
  useEffect(() => {
    if (view !== 'memory') return;
    void loadFacts();
    void loadNotes();
  }, [view, loadFacts, loadNotes]);

  /** 列工作区文件(供 @ 引用选择器用) */
  const listFiles = useCallback(async (dir: string): Promise<MentionFile[]> => {
    const res = await window.hermes?.requestDirect(
      '/api/fs/list' + (dir ? '?path=' + encodeURIComponent(dir) : '')
    );
    const body = res as ApiResult<{ entries: MentionFile[] }>;
    return body?.ok && body.data ? body.data.entries : [];
  }, []);

  /** 安装更新:重新校验 → 静默启动安装器 → 退出应用 */
  const installUpdate = useCallback(async (): Promise<boolean> => {
    try {
      const res = await window.hermes?.requestDirect('/api/app/update-install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      const body = res as { ok: boolean; error?: string };
      if (!body?.ok) {
        setInstallError(body?.error ?? '启动安装器失败');
        return false;
      }
      await window.hermes?.quitForUpdate?.();
      return true;
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, []);

  /** 载入技能列表 / 检索 */
  const skillsSeq = useRef(0);

  const loadSkills = useCallback(async (query = '') => {
    const seq = ++skillsSeq.current;
    try {
      const res = await window.hermes?.requestDirect(
        '/api/skills' + (query ? '?q=' + encodeURIComponent(query) : '')
      );
      if (seq !== skillsSeq.current) return;
      const body = res as ApiResult<SkillRow[]>;
      if (body?.ok && Array.isArray(body.data)) setSkills(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 保存技能(新建或编辑) */
  const saveSkillRow = useCallback(async (skill: {
    id?: number; name: string; description: string; body: string; enabled: boolean;
  }) => {
    if (skill.id === undefined) {
      await window.hermes?.requestDirect('/api/skills', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: skill.name, description: skill.description, body: skill.body
        })
      });
    } else {
      await window.hermes?.requestDirect('/api/skills/' + skill.id, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: skill.name, description: skill.description,
          body: skill.body, enabled: skill.enabled
        })
      });
    }
    await loadSkills();
  }, [loadSkills]);

  /** 删除技能 */
  const removeSkill = useCallback(async (id: number) => {
    if (!window.confirm('删除这个技能?此操作不可撤销。')) return;
    await window.hermes?.requestDirect('/api/skills/' + id, { method: 'DELETE' });
    await loadSkills();
  }, [loadSkills]);

  /** 技能市场:拉索引并验签。只在用户点了才请求 —— 不做后台自动检查 */
  const loadMarket = useCallback(async () => {
    setMarket((m) => ({ ...m, busy: true, error: '' }));
    try {
      const res = await window.hermes?.requestDirect('/api/skill-market/index');
      const body = res as {
        ok: boolean;
        error?: string;
        data?: {
          index: {
            version: string;
            publisher: string;
            signature: { verified: boolean; reason: string };
          };
          skills: MarketSkillRow[];
        };
      };
      if (body?.ok && body.data) {
        setMarket((m) => ({
          ...m,
          busy: false,
          open: true,
          skills: body.data!.skills,
          publisher: body.data!.index.publisher,
          indexSignature: body.data!.index.signature
        }));
      } else {
        setMarket((m) => ({
          ...m, busy: false, open: true, error: body?.error ?? '读取技能市场失败'
        }));
      }
    } catch {
      setMarket((m) => ({ ...m, busy: false, open: true, error: '读取技能市场失败' }));
    }
  }, []);

  /** 从市场导入一个技能。导入后是禁用态,用户看过内容再启用 */
  const importMarketSkill = useCallback(async (id: string) => {
    setMarket((m) => ({ ...m, busy: true, error: '' }));
    try {
      const res = await window.hermes?.requestDirect('/api/skill-market/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id })
      });
      const body = res as {
        ok: boolean;
        error?: string;
        data?: { ok: boolean; reason?: string; name?: string };
      };
      if (body?.ok && body.data?.ok) {
        setMarket((m) => ({
          ...m,
          busy: false,
          error: '',
          skills: m.skills.map((x) => (x.id === id ? { ...x, imported: true } : x))
        }));
        await loadSkills();
      } else {
        setMarket((m) => ({
          ...m,
          busy: false,
          error: body?.data?.reason ?? body?.error ?? '导入失败'
        }));
      }
    } catch {
      setMarket((m) => ({ ...m, busy: false, error: '导入失败' }));
    }
  }, [loadSkills]);

  /** 载入定时任务 */
  const loadCronTasks = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/cron');
      const body = res as ApiResult<CronTaskRow[]>;
      if (body?.ok && Array.isArray(body.data)) setCronTasks(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 载入可用推送通道 */
  const loadPushChannels = useCallback(async () => {
    try {
      const res = await window.hermes?.requestDirect('/api/push/channels');
      const body = res as ApiResult<PushChannelRow[]>;
      if (body?.ok && Array.isArray(body.data)) setPushChannels(body.data);
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 新建定时任务 */
  const createCron = useCallback(async (input: {
    name: string; expression: string; prompt: string; channel: string;
  }) => {
    await window.hermes?.requestDirect('/api/cron', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    });
    await loadCronTasks();
  }, [loadCronTasks]);

  /** 启用 / 停用 */
  const toggleCron = useCallback(async (id: string, enabled: boolean) => {
    await window.hermes?.requestDirect('/api/cron/' + id, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    await loadCronTasks();
  }, [loadCronTasks]);

  /** 立即执行一次 */
  const runCron = useCallback(async (id: string) => {
    await window.hermes?.requestDirect('/api/cron/' + id + '/run', { method: 'POST' });
    await loadCronTasks();
  }, [loadCronTasks]);

  /** 删除定时任务 */
  const removeCron = useCallback(async (id: string) => {
    if (!window.confirm('删除这个定时任务?此操作不可撤销。')) return;
    await window.hermes?.requestDirect('/api/cron/' + id, { method: 'DELETE' });
    await loadCronTasks();
  }, [loadCronTasks]);

  /**
   * 网关状态请求的序号。
   * 面板每 5 秒轮询一次,旧响应晚到会把新状态盖回去 —— 只认最后一次。
   */
  const gwReqSeq = useRef(0);

  /** 载入网关状态 */
  const loadGateway = useCallback(async () => {
    const seq = ++gwReqSeq.current;
    try {
      const res = await window.hermes?.requestDirect('/api/gateway');
      if (seq !== gwReqSeq.current) return;
      const body = res as ApiResult<{
        config: GatewayConfigRow;
        sessions: GatewaySessionRow[];
        platforms: GatewayPlatformRow[];
      }>;
      if (body?.ok && body.data) {
        setGwConfig(body.data.config);
        setGwSessions(body.data.sessions);
        setGwPlatforms(body.data.platforms ?? []);
      }
    } catch {
      // Core 未就绪时保持空列表
    }
  }, []);

  /** 保存某个网关平台的配置;clear 里的字段会被清空 */
  const saveGatewayPlatform = useCallback(async (
    platformId: string,
    fields: Record<string, string>,
    clear: string[]
  ): Promise<boolean> => {
    const res = await window.hermes?.requestDirect('/api/gateway/platforms/' + platformId, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields, clear })
    });
    const body = res as ApiResult<unknown>;
    await loadGateway();
    // 失败要如实返回:界面据此保留草稿,不然用户输入的密钥会被清掉
    return body?.ok !== false;
  }, [loadGateway]);

  /** 移除某个网关平台 */
  const removeGatewayPlatform = useCallback(async (platformId: string) => {
    if (!window.confirm('移除这个网关平台?')) return;
    await window.hermes?.requestDirect('/api/gateway/platforms/' + platformId, {
      method: 'DELETE'
    });
    await loadGateway();
  }, [loadGateway]);

  /** 读取应用级开关(托盘 / 开机自启) */
  useEffect(() => {
    void window.hermes?.getCloseToTray().then((r) => {
      if (r?.ok) setCloseToTray(r.enabled);
    }).catch(() => { /* 主进程没起来就用默认值 */ });
    void window.hermes?.getAutoStart().then((r) => {
      if (r?.ok) setAutoStart(r.enabled);
    }).catch(() => { /* 忽略 */ });
    void window.hermes?.getAppVersion?.().then((r) => {
      if (r?.ok) setAppVersion(r.version);
    }).catch(() => { /* 忽略 */ });
    // 更新源存在 Core 侧(跟着凭据走),从 /api/app/version 读
    void window.hermes?.requestDirect('/api/app/version').then((res) => {
      const body = res as ApiResult<{ updateManifestUrl: string }>;
      if (body?.ok && body.data) setUpdateManifestUrl(body.data.updateManifestUrl ?? '');
    }).catch(() => { /* 忽略 */ });
  }, []);

  const toggleCloseToTray = useCallback((enabled: boolean) => {
    setCloseToTray(enabled);
    void window.hermes?.setCloseToTray(enabled);
  }, []);

  const toggleAutoStart = useCallback((enabled: boolean) => {
    setAutoStart(enabled);
    void window.hermes?.setAutoStart(enabled);
  }, []);

  /** 保存远程审批配置 */
  const saveGatewayConfig = useCallback(async (cfg: {
    remoteApproval: boolean; allowlist: string[];
  }) => {
    await window.hermes?.requestDirect('/api/gateway/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cfg)
    });
    await loadGateway();
  }, [loadGateway]);

  // 网关面板开着的时候定时刷新(会话映射、远程审批配置会变)
  useEffect(() => {
    if (view !== 'gateway') return;
    void loadGateway();
    const timer = setInterval(() => { void loadGateway(); }, 5000);
    return () => clearInterval(timer);
  }, [view, loadGateway]);

  // 进入定时面板时拉一次数据
  useEffect(() => {
    if (view !== 'cron') return;
    void loadCronTasks();
    void loadPushChannels();
  }, [view, loadCronTasks, loadPushChannels]);

  // 进入技能面板时拉一次列表
  useEffect(() => {
    if (view !== 'skills') return;
    void loadSkills();
  }, [view, loadSkills]);

  // 进入设置(用户中心里的「设置」子页)时拉一次设置 / 工具 / 模型
  useEffect(() => {
    if (view !== 'profile' || profileTab !== 'settings') return;
    void loadSettings();
    void loadTools();
    void loadModels();
    void loadPaths();
    void loadMcp();
  }, [view, profileTab, loadSettings, loadTools, loadModels, loadPaths, loadMcp]);

  /** 保存 API Key */
  const saveKey = useCallback(async (providerId: string, apiKey: string): Promise<boolean> => {
    try {
      const res = await window.hermes?.requestDirect('/api/credentials/' + providerId, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey })
      });
      const body = res as ApiResult<unknown>;
      if (!body?.ok) return false;
      await refreshProviders();
      return true;
    } catch {
      return false;
    }
  }, [refreshProviders]);

  /** 保存自定义上游端点(留空表示回到官方端点) */
  const saveEndpoint = useCallback(async (
    providerId: string,
    baseUrl: string
  ): Promise<boolean> => {
    try {
      const res = await window.hermes?.requestDirect(
        '/api/credentials/' + providerId + '/endpoint',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ baseUrl })
        }
      );
      const body = res as ApiResult<unknown>;
      if (!body?.ok) return false;
      await refreshProviders();
      return true;
    } catch {
      return false;
    }
  }, [refreshProviders]);

  /**
   * 读调度服务状态(余额 / 流水)。
   *
   * 失败不能吞:吞了面板就会永远停在「正在读取调度状态…」上,
   * 看着像还在加载,实际早就失败了。这里把原因抛出去,
   * 让面板能区分「还没加载完」与「加载失败」。
   */
  const loadRouterStatus = useCallback(async (): Promise<RouterStatus | null> => {
    const res = await window.hermes?.requestDirect('/api/router/status');
    const body = res as ApiResult<RouterStatus>;
    if (!body?.ok || !body.data) {
      throw new Error(body?.error ?? 'Core 没有返回调度状态');
    }
    setRouterStatus(body.data);
    return body.data;
  }, []);

  /** 存月牙调度令牌(存进本机加密凭据库) */
  const saveRouterToken = useCallback(async (token: string): Promise<boolean> => {
    try {
      const res = await window.hermes?.requestDirect('/api/credentials/yueya', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: token })
      });
      const body = res as ApiResult<unknown>;
      if (!body?.ok) return false;
      // 存完令牌要让 provider 列表刷新 —— 不然设置页还会显示 yueya 未配置,直到重启
      await refreshProviders();
      return true;
    } catch {
      return false;
    }
  }, [refreshProviders]);

  /** 重新打开首启向导(凭据入口在那里,设置页不罗列凭据) */
  // 重开时直接落到「模型授权」那一步 —— 用户点这个按钮就是要改 Key / 令牌,
  // 让他从「欢迎」一步步点过来是绕路。
  const [wizardStartStep, setWizardStartStep] = useState(0);
  const rerunOnboarding = useCallback(async (): Promise<void> => {
    setWizardStartStep(3);
    await saveSettings({ onboarded: false });
  }, [saveSettings]);

  /** 下载新版本并校验 sha256 */
  const downloadUpdate = useCallback(async (_manifestUrl: string) => {
    const res = await window.hermes?.requestDirect('/api/app/update-download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    const body = res as ApiResult<UpdateResult['download']>;
    return body?.data ?? { ok: false, reason: body?.error ?? '下载失败' };
  }, []);

  /** 显式保存更新源(P0 修复后不再允许检查请求顺手改写它) */
  const saveUpdateSource = useCallback(async (manifestUrl: string): Promise<boolean> => {
    const res = await window.hermes?.requestDirect('/api/app/update-source', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifestUrl })
    });
    const body = res as ApiResult<{ manifestUrl: string }>;
    if (body?.ok && body.data) {
      setUpdateManifestUrl(body.data.manifestUrl);
      return true;
    }
    return false;
  }, []);

  /** 检查更新 */
  const checkUpdate = useCallback(async (_manifestUrl: string): Promise<UpdateResult> => {
    try {
      const res = await window.hermes?.requestDirect('/api/app/update-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      const body = res as ApiResult<UpdateResult>;
      if (body?.ok && body.data) return body.data;
      return {
        ok: false,
        current: appVersion,
        hasUpdate: false,
        checkedAt: Date.now(),
        error: body?.error ?? '请求失败'
      };
    } catch (err) {
      return {
        ok: false,
        current: appVersion,
        hasUpdate: false,
        checkedAt: Date.now(),
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }, [appVersion]);

  /** 清除 API Key */
  const deleteKey = useCallback(async (providerId: string): Promise<boolean> => {
    if (!window.confirm('删除这个 API Key?删除后需要重新到控制台复制。')) return false;
    try {
      const res = await window.hermes?.requestDirect('/api/credentials/' + providerId, {
        method: 'DELETE'
      });
      const body = res as ApiResult<unknown>;
      if (!body?.ok) return false;
      await refreshProviders();
      return true;
    } catch {
      return false;
    }
  }, [refreshProviders]);

  // 流式结束后:把最终回复落到历史消息里,并清空流式气泡(否则同一段内容会渲染两次)
  useEffect(() => {
    if (!stream.done || !activeId || !stream.text) return;
    const t = setTimeout(() => {
      void loadMessages(activeId).then(() => {
        setStream(EMPTY_STREAM);
      });
      void refresh();
    }, 120);
    return () => clearTimeout(t);
  }, [stream.done, stream.text, activeId, loadMessages, refresh]);

  /** 把消息整理成可渲染条目:工具调用与它的结果合并成一条 */
  const items = useMemo(() => {
    const list: Array<{
      key: string;
      kind: 'user' | 'assistant' | 'tool';
      content: string;
      toolName?: string;
      toolOk?: boolean;
    }> = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === 'assistant' && m.toolName) {
        const nxt = messages[i + 1];
        const res = nxt && nxt.role === 'tool' ? nxt : undefined;
        list.push({
          key: 'm' + i,
          kind: 'tool',
          content: res?.content ?? '',
          toolName: m.toolName,
          toolOk: res?.toolOk
        });
        if (res) i++;
        continue;
      }
      if (m.role === 'tool') {
        list.push({
          key: 'm' + i,
          kind: 'tool',
          content: m.content,
          toolName: m.toolName,
          toolOk: m.toolOk
        });
        continue;
      }
      list.push({
        key: 'm' + i,
        kind: m.role === 'user' ? 'user' : 'assistant',
        content: m.content
      });
    }
    return list;
  }, [messages]);

  const active = sessions.find((s) => s.id === activeId);
  // 空会话 = 启动页:问候语 + 居中大输入框 + 快捷入口
  const isEmpty = messages.length === 0 && !stream.text && !stream.reasoning && view === 'chat';
  const meta = VIEW_META[view] ?? { title: view, milestone: '规划中', desc: '' };

  // 只列「已配置」的 provider 及其模型 —— 模型选择放在对话框里,不能选没配 Key 的服务。
  const configuredModelOptions = useMemo(() => {
    const configured = new Set(providers.filter((p) => p.configured).map((p) => p.id));
    return modelOptions.filter((o) => configured.has(o.id));
  }, [modelOptions, providers]);

  // 首启向导:Core 已连接、设置已回来、且还没走过向导时显示。
  // 已完成(onboarded=true)就不再弹;设置页里可以手动重新触发。
  const showOnboarding = connected && Boolean(appSettings) && !appSettings?.onboarded;

  const pickDirectory = useCallback(async (): Promise<string | null> => {
    const res = await window.hermes?.selectDirectory();
    if (res?.ok && res.path) return res.path;
    return null;
  }, []);

  /** 从对话框选择项目文件夹:选完立即写回工作区,Core 侧同步生效 */
  const pickWorkDir = useCallback(async (): Promise<string | null> => {
    const path = await pickDirectory();
    if (!path) return null;
    await saveSettings({ workspaceRoot: path });
    await loadPaths();
    return path;
  }, [pickDirectory, saveSettings, loadPaths]);

  const finishOnboarding = useCallback(async () => {
    await loadSettings();
    await refreshProviders();
  }, [loadSettings, refreshProviders]);

  /**
   * 用系统默认浏览器打开外部链接(充值入口那种)。
   *
   * 桌面端**不能**直接用 <a href>:那会在应用里开一个新窗口,
   * 用户点了像跳出了应用。用系统的浏览器才是「点开充值页」该有的样子。
   */
  const openExternal = useCallback(async (url: string): Promise<void> => {
    const hermes = window.hermes;
    if (hermes?.openExternal) {
      await hermes.openExternal(url);
      return;
    }
    // 没有桌面外壳时(浏览器里跑的开发版):退回新标签页。
    window.open(url, '_blank', 'noopener');
  }, []);

  // 错误框要显示的三件套:标题(按错误码说的那句话)、细节(服务端原文)、充值引导。
  const errView = streamErrorView(
    stream.errorCode,
    stream.error,
    appSettings?.rechargeUrl ?? ''
  );

  return (
    <div className='app'>
      {showOnboarding && appSettings ? (
        <Onboarding
          settings={appSettings}
          providers={providers}
          modelOptions={modelOptions}
          onSaveKey={saveKey}
          onDeleteKey={deleteKey}
          initialStep={wizardStartStep}
          onSaveEndpoint={saveEndpoint}
          onSaveRouterToken={saveRouterToken}
          onRouterStatus={loadRouterStatus}
          onSaveSettings={saveSettings}
          onPickDirectory={pickDirectory}
          onFinish={finishOnboarding}
        />
      ) : null}
      <TopBar
        onToggleInspector={() => setInspectorOpen((v) => !v)}
        inspectorOpen={inspectorOpen}
        onToggleSidebar={() => setNavCollapsed((v) => !v)}
        sidebarOpen={!navCollapsed}
        onSearch={() => setSearchPing((p) => p + 1)}
        onToggleTheme={() => {
          const next = theme === 'dark' ? 'light' : 'dark';
          setThemePrefLocal(next);
          void saveSettings({ theme: next });
        }}
        theme={theme}
      />
      <div className='body'>
        <Rail
          active={view}
          onSelect={setView}
          userName={appSettings?.userName}
          avatarUrl={avatarUrl}
          onUser={() => { setProfileTab('overview'); setView('profile'); }}
          navCollapsed={navCollapsed}
        >
          {view === 'chat' ? (
            <SessionList
              sessions={sessions}
              activeId={activeId}
              onSelect={(id) => { setActiveId(id); setStream(EMPTY_STREAM); void loadMessages(id); }}
              onCreate={() => { void create(); }}
              searchPing={searchPing}
              collapsed={!sidebarOpen}
              onToggleCollapse={() => setSidebarOpen((v) => !v)}
              onRename={(id, title) => { void renameSession(id, title); }}
              onDelete={(id) => { void deleteSession(id); }}
            />
          ) : null}
        </Rail>

        <div className='main'>
          {bgUrl ? (
            <div className='bgwall' aria-hidden='true'>
              <img src={bgUrl} alt='' style={{ filter: `blur(${bgBlur}px)` }} />
              <div className='bgscrim' style={{ opacity: bgScrim }} />
            </div>
          ) : null}
          {view === 'chat' ? (isEmpty ? (
            <>
              <div className='stage'>
                <div className='hero'>
                  <div className='hero-title'>月牙橋邊</div>
                  <div className='hero-sub'>
                    {(appSettings?.userName ?? '').trim()
                      ? `你好，${appSettings!.userName.trim()}。读写文件、跑命令、查资料都行；危险操作会先问你一句。`
                      : '读写文件、跑命令、查资料都行；危险操作会先问你一句。'}
                  </div>
                </div>
                <Composer
                  value={input}
                  onChange={setInput}
                  onSend={() => { void send(); }}
                  running={running}
                  onAbort={() => { void abort(); }}
                  permission={permission}
                  onChangePermission={(l) => { setPermission(l); setSafeMode(l !== 'allow'); }}
                  modelSlot={
                    <ModelPicker
                      options={configuredModelOptions}
                      provider={provider}
                      model={model}
                      isDefault={provider === appSettings?.defaultProvider && model === appSettings?.defaultModel}
                      onChange={(p, m) => { setProvider(p); setModel(m); }}
                    />
                  }
                  centered
                  workDir={appPaths?.workspaceRoot
                    ? appPaths.workspaceRoot.replace(/^.*[\\/]/, '')
                    : (appSettings?.workspaceRoot || '用户主目录')}
                  onPickWorkDir={pickWorkDir}
                  onListFiles={listFiles}
                  skills={skills.map((s) => ({ name: s.name, description: s.description }))}
                />
                <div className='quickrow'>
                  {QUICK_ACTIONS.map((q) => (
                    <button
                      className='qbtn'
                      key={q.label}
                      onClick={() => { setInput(q.prompt); }}
                    >
                      <q.Icon size={13} />
                      {q.label}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className='stream'>
                <div className='chat'>
                  {messages.length === 0 && !stream.text ? (
                    <div style={{ margin: 'auto 0', textAlign: 'center', padding: '48px 0', color: 'var(--text-3)' }}>
                      <div style={{ fontSize: 22, fontWeight: 600, color: 'var(--text-2)', marginBottom: 8 }}>
                        月牙桥边 Agent
                      </div>
                      <div style={{ fontSize: 13.5 }}>
                        {activeId ? '在设置里填入 API Key 后即可开始对话。' : '从左侧选择或新建一个会话开始。'}
                      </div>
                    </div>
                  ) : null}

                  {items.map((it) => (
                    it.kind === 'user' ? (
                      <div className='user' key={it.key}>{it.content}</div>
                    ) : it.kind === 'tool' ? (
                      <ToolTrace
                        key={it.key}
                        name={it.toolName ?? 'tool'}
                        ok={it.toolOk}
                        output={it.content}
                      />
                    ) : (
                      <div className='bot' key={it.key}>
                        <div className='face'>
                          <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor'
                            strokeWidth='1.9' strokeLinecap='round' strokeLinejoin='round'>
                            <path d='M12 3l1.9 5.4L19 10l-5.1 1.6L12 17l-1.9-5.4L5 10l5.1-1.6z'/>
                          </svg>
                        </div>
                        <div className='bwrap'>
                          <div className='bhead'>月牙桥边 · {model}</div>
                          <p>{it.content}</p>
                        </div>
                      </div>
                    )
                  ))}

                  {(stream.text || stream.reasoning || stream.tools.length > 0 || stream.error) ? (
                    <div className='bot'>
                      <div className='face'>
                        <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor'
                          strokeWidth='1.9' strokeLinecap='round' strokeLinejoin='round'>
                          <path d='M12 3l1.9 5.4L19 10l-5.1 1.6L12 17l-1.9-5.4L5 10l5.1-1.6z'/>
                        </svg>
                      </div>
                      <div className='bwrap'>
                        <div className='bhead'>月牙桥边 · {model}</div>

                        {stream.reasoning ? (
                          <div className='reasoning'>
                            <div className='rhead'>
                              <svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor'
                                strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
                                <path d='M12 4a4 4 0 014 4v1a4 4 0 01-4 4H9a3 3 0 01-3-3V7a3 3 0 013-3z'/>
                                <path d='M9 13v2a4 4 0 004 4h1'/>
                              </svg>
                              <span>思考中…</span>
                            </div>
                            <div className='rbody'>{stream.reasoning}</div>
                          </div>
                        ) : null}

                        {stream.tools.length > 0 ? (
                          <div className='tools'>
                            {stream.tools.map((t, i) => (
                              <div className='tl' key={i}>
                                <span className='tname'>{t.name}</span>
                                <span className='targ'>{t.duration ?? ''}</span>
                                <span className={'st ' + t.state}>
                                  {t.state === 'ok' ? (
                                    <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor'
                                      strokeWidth='2.2' strokeLinecap='round' strokeLinejoin='round'>
                                      <path d='M4 12.5l5 5L20 6.5'/>
                                    </svg>
                                  ) : (
                                    <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor'
                                      strokeWidth='2.2' strokeLinecap='round' strokeLinejoin='round'>
                                      <path d='M12 3a9 9 0 109 9'/>
                                      <path d='M21 3v6h-6'/>
                                    </svg>
                                  )}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {stream.text ? <p>{stream.text}</p> : null}

                        {stream.warns.length > 0 ? (
                          <div className='warnbox'>
                            {stream.warns.map((w, i) => (
                              <div key={i}>{w}</div>
                            ))}
                          </div>
                        ) : null}
                        {stream.error ? (
                          <div className='errbox'>
                            <div>{errView.headline}</div>
                            {errView.detail ? <div className='errdetail'>{errView.detail}</div> : null}
                            {errView.rechargeLabel ? (
                              <div className='errrecharge'>
                                {errView.rechargeLabel}
                                {errView.rechargeUrl ? (
                                  <a
                                    className='errlink'
                                    href={errView.rechargeUrl}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      void openExternal(errView.rechargeUrl);
                                    }}
                                  >{errView.rechargeUrl}</a>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              <Composer
                value={input}
                onChange={setInput}
                onSend={() => { void send(); }}
                running={running}
                onAbort={() => { void abort(); }}
                permission={permission}
                onChangePermission={(l) => { setPermission(l); setSafeMode(l !== 'allow'); }}
                modelSlot={
                  <ModelPicker
                    options={configuredModelOptions}
                    provider={provider}
                    model={model}
                    isDefault={provider === appSettings?.defaultProvider && model === appSettings?.defaultModel}
                    onChange={(p, m) => { setProvider(p); setModel(m); }}
                  />
                }
                workDir={appPaths?.workspaceRoot
                  ? appPaths.workspaceRoot.replace(/^.*[\\/]/, '')
                  : (appSettings?.workspaceRoot || '用户主目录')}
                onPickWorkDir={pickWorkDir}
                onListFiles={listFiles}
                skills={skills.map((s) => ({ name: s.name, description: s.description }))}
              />
            </>
          ) ) : view === 'profile' ? (
            appSettings ? (
              accountStatus && !accountStatus.loggedIn ? (
                // 个人中心门禁:未登录(或未注册)先走登录/注册,不直接弹编辑页
                <LoginView
                  mode={authMode}
                  userName={accountStatus.userName || appSettings.userName || ''}
                  avatarUrl={avatarUrl}
                  onLogin={(password) => accountAction('login', { password })}
                  onRegister={(userName, password) => accountAction('register', { userName, password })}
                  onSwitchMode={() => setAuthMode((m) => (m === 'login' ? 'register' : 'login'))}
                />
              ) : (
              <>
                <div className='uctabs'>
                  <button
                    className={'uctab' + (profileTab === 'overview' ? ' on' : '')}
                    onClick={() => setProfileTab('overview')}
                  >
                    个人中心
                  </button>
                  <button
                    className={'uctab' + (profileTab === 'settings' ? ' on' : '')}
                    onClick={() => setProfileTab('settings')}
                  >
                    设置
                  </button>
                </div>
                {profileTab === 'overview' ? (
                  <ProfileView
                    settings={appSettings}
                    paths={appPaths}
                    stats={{ sessions: sessions.length, facts: facts.length, skills: skills.length }}
                    onSaveSettings={saveSettings}
                    onPickDirectory={pickDirectory}
                    onOpenDataDir={openDataDir}
                    onOpenSettings={() => setProfileTab('settings')}
                    onRerunOnboarding={() => { void saveSettings({ onboarded: false }); }}
                    avatarUrl={avatarUrl}
                    onUploadAvatar={uploadAvatar}
                    onClearAvatar={clearAvatar}
                    account={accountStatus}
                    onAccount={accountAction}
                  />
                ) : (
                  <SettingsView
                    providers={providers}
                    modelOptions={modelOptions}
                    tools={toolRows}
                    settings={appSettings}
                    paths={appPaths}
                    onSave={saveKey}
                    onDelete={deleteKey}
                    onExportData={(o) => exportDataFile(o)}
                    onCleanData={(l) => cleanDataFiles(l)}
                    mcpServers={mcpServers}
                    mcpStatus={mcpStatus}
                    mcpBusy={mcpBusy}
                    onSaveMcp={(list) => { void saveMcp(list); }}
                    onDeleteMcp={(id) => { void deleteMcp(id); }}
                    onSaveEndpoint={saveEndpoint}
                    routerStatus={routerStatus}
                    onRouterStatus={loadRouterStatus}
                    onSaveSettings={saveSettings}
                    onToggleTool={toggleTool}
                    onOpenDataDir={openDataDir}
                    closeToTray={closeToTray}
                    onCloseToTray={toggleCloseToTray}
                    autoStart={autoStart}
                    onAutoStart={toggleAutoStart}
                    appVersion={appVersion}
                    updateManifestUrl={updateManifestUrl}
                    onCheckUpdate={checkUpdate}
                    onDownloadUpdate={downloadUpdate}
                    onSaveUpdateSource={saveUpdateSource}
                    onRerunOnboarding={rerunOnboarding}
                    onInstallUpdate={() => installUpdate()}
                    backgroundImage={appSettings?.backgroundImage ?? ''}
                    backgroundPreviewUrl={bgUrl}
                    backgroundAdjust={bgAdjust}
                    backgroundBlur={appSettings?.backgroundBlur ?? 3}
                    backgroundScrim={appSettings?.backgroundScrim ?? 0.28}
                    backgroundAuto={bgAuto}
                    onUploadBackground={uploadBackground}
                    onClearBackground={clearBackground}
                  />
                )}
              </>
              )
            ) : (
              <div className='view'><div className='vempty'>正在加载个人中心…</div></div>
            )
          ) : view === 'gateway' ? (
            <GatewayView
              platforms={gwPlatforms}
              config={gwConfig}
              sessions={gwSessions}
              onSavePlatform={(id, fields, clear) => saveGatewayPlatform(id, fields, clear)}
              onRemovePlatform={(id) => { void removeGatewayPlatform(id); }}
              onSaveConfig={(c) => { void saveGatewayConfig(c); }}
            />
          ) : view === 'cron' ? (
            <CronView
              tasks={cronTasks}
              channels={pushChannels}
              onCreate={(i) => { void createCron(i); }}
              onToggle={(id, e) => { void toggleCron(id, e); }}
              onRun={(id) => { void runCron(id); }}
              onDelete={(id) => { void removeCron(id); }}
            />
          ) : view === 'skills' ? (
            <SkillsView
              skills={skills}
              onSearch={(q) => { void loadSkills(q); }}
              onSave={(s) => { void saveSkillRow(s); }}
              onDelete={(id) => { void removeSkill(id); }}
              market={market}
              onOpenMarket={() => { void loadMarket(); }}
              onImportMarket={(id) => { void importMarketSkill(id); }}
            />
          ) : view === 'memory' ? (
            <MemoryView
              facts={facts}
              notes={notes}
              skillCount={skills.length}
              onSearch={(q) => { void loadFacts(q); }}
              onAdd={(body, kind) => { void addFact(body, kind); }}
              onDelete={(id) => { void removeFact(id); }}
              onSaveNote={(kind, content) => { void saveNote(kind, content); }}
            />
          ) : (
            <PlaceholderView
              title={meta.title}
              milestone={meta.milestone}
              desc={meta.desc}
            />
          )}

          <StatusBar
            connected={connected}
            coreVersion={coreVersion}
            workDir={appPaths?.workspaceRoot
              ? appPaths.workspaceRoot.replace(/^.*[\\/]/, '')
              : (appSettings?.workspaceRoot || '用户主目录')}
            sandbox={safeMode ? '本地隔离' : '宽松模式'}
            badge={badge}
            routerUsage={routerUsage ?? undefined}
            verification={verification ?? undefined}
            orchestration={orchestration ?? undefined}
            // 检查被关掉 → 那一栏不显示(没检查过的东西不能说它通过了)
            safety={appSettings?.outputSafetyEnabled === false ? undefined : (safety ?? undefined)}
          />
        </div>

        {view === 'chat' ? (
          <Inspector
            tools={stream.tools}
            memoryHits={memoryHits}
            collapsed={!inspectorOpen}
          />
        ) : null}
      </div>

      <ApprovalModal approval={approval} onDecide={(id, d) => { void decide(id, d); }} />
    </div>
  );
}
