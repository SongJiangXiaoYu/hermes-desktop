// Electron 主进程用 CommonJS 输出(.cjs)最稳:require('electron') 能直接拿到
// app / BrowserWindow / ipcMain。ESM 具名导入会被 Node 的 cjs-module-lexer
// 静态识别不了 getter 导出而报错。esbuild 以 --format=cjs 编译本文件。
import {
  app, BrowserWindow, ipcMain, net, Menu, Notification, Tray, nativeImage, shell, dialog
} from 'electron';
import { dirname, join } from 'node:path';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { request as httpRequest } from 'node:http';
import { CoreSupervisor } from './core-supervisor.js';
import { RouterSupervisor } from './router-supervisor.js';
import { APP_NAME } from '@hermes/shared';
// 只引需要的那几块,不引 @hermes/core 的桶文件 ——
// 桶文件会把整个 Core 拖进主进程(实测 13MB),而这里只需要凭据库、路径与一行翻译。
import { FileCredentialStore } from '@hermes/core/credentials';
import { dataDir } from '@hermes/core/paths';
import { routerEnvFromCredentials } from '@hermes/core/router-env';
import type { RouterHandshake } from '@hermes/router-core';

// 编译后本文件位于 apps/desktop/dist/electron/main.js
const here = __dirname + '/';
const distRoot = join(here, '..');            // apps/desktop/dist
const appRoot = join(here, '..', '..');       // apps/desktop
/**
 * Core 编译产物(esbuild 由 packages/core 的 build 脚本生成)的路径。
 *
 * 打包后 Core 已被复制到应用自己的 dist/core/core.js;
 * 开发期它还在 monorepo 的 packages/core/dist/core.js。
 * 不能指向 src/*.ts —— Electron 内置的 Node 不做类型剥离,跑 .ts 会直接失败。
 */
function resolveCoreEntry(): string {
  const packaged = join(distRoot, 'core', 'core.js');
  if (existsSync(packaged)) return packaged;
  return join(appRoot, '..', '..', 'packages', 'core', 'dist', 'core.js');
}
const CORE_ENTRY = resolveCoreEntry();

/**
 * 内嵌调度服务(yueya-router)的产物路径。
 *
 * 打包后它已被复制到应用自己的 dist/router/router.js;
 * 开发期它还在 monorepo 的 apps/router/dist/router.js。
 * 与 Core 同一套路 —— 指向 src/*.ts 是不行的,Electron 内置的 Node 不做类型剥离。
 */
function resolveRouterEntry(): string {
  const packaged = join(distRoot, 'router', 'router.js');
  if (existsSync(packaged)) return packaged;
  return join(appRoot, '..', 'router', 'dist', 'router.js');
}
const ROUTER_ENTRY = resolveRouterEntry();

/** 调度服务的账本:放在桌面端自己的数据目录下。 */
const ROUTER_DB_FILE = join(dataDir(), 'router', 'router.db');

/** 用户凭据文件的位置(用它发现「用户改了上游密钥」)。 */
const CREDENTIALS_FILE = join(dataDir(), 'credentials.enc');

let mainWindow: BrowserWindow | null = null;
let supervisor: CoreSupervisor | null = null;
let ws: WebSocket | null = null;
let connection: { port: number; token: string } | null = null;

/* ── 产品化(M7):托盘常驻 / 开机自启 / Core 崩溃自动恢复 ── */
let tray: Tray | null = null;
let quitting = false;
/** 关闭窗口时最小化到托盘(而不是退出) */
let closeToTray = true;
/** Core 连续崩溃的重启次数 */
let coreRestarts = 0;
// 图标放在 apps/desktop/resources/ —— 开发期与安装后用的是**同一个相对路径**:
// 开发期 appRoot = <repo>/apps/desktop,打包后 appRoot = <install>/resources/app。
// 以前指向 <repo>/build/icon.png,打包后那个目录根本不存在,托盘图标是空的。
const ICON_PATH = join(appRoot, 'resources', 'icon.png');

function showMain(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  if (tray) return;
  try {
    const image = nativeImage.createFromPath(ICON_PATH);
    tray = new Tray(image.isEmpty() ? image : image.resize({ width: 16, height: 16 }));
    tray.setToolTip('月牙桥边 Agent');
    refreshTrayMenu();
    tray.on('click', () => showMain());
  } catch {
    // 托盘建不起来也不影响主流程
    tray = null;
  }
}

function refreshTrayMenu(): void {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => showMain() },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } }
  ]));
}

/** 设置开机自启(Windows 走登录项注册表) */
function setAutoStart(enabled: boolean): boolean {
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: ['--hidden']
    });
    return true;
  } catch {
    return false;
  }
}

// 打包时带了浏览器内核就用它(可选,体积大)
const browserDir = join(distRoot, 'browser');
if (existsSync(browserDir)) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = browserDir;
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    backgroundColor: '#070910',
    title: APP_NAME,
    // 去掉 Windows 原生标题栏:内容顶到最上,窗口按钮以 overlay 形式浮在右上角,
    // 顶栏自己留出按钮宽度并用 -webkit-app-region: drag 承担拖动。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#9A9BA0',
      height: 44
    },
    icon: ICON_PATH,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => { mainWindow?.show(); });
  mainWindow.on('close', (e) => {
    // 关闭到托盘:默认不退出,后台继续跑定时任务与网关
    if (!quitting && closeToTray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(join(distRoot, 'index.html'));
  }
}

function connectEvents(port: number, token: string): void {
  ws = new WebSocket('ws://127.0.0.1:' + port + '/?token=' + token, {
    headers: { origin: 'app://hermes' }
  });
  ws.on('message', (data: Buffer) => {
    let envelope: unknown;
    try {
      envelope = JSON.parse(data.toString());
    } catch {
      return;
    }
    // 桌面通知通道(§5.2):Core 只发事件,系统通知由主进程弹
    const ev = (envelope as { event?: { kind?: string; title?: string; body?: string } } | null)?.event;
    // 托盘角标:待办数量直接显示在托盘图标上
    if (ev?.kind === 'tray_badge') {
      const n = Number((ev as { count?: number }).count ?? 0);
      try { tray?.setTitle(n > 0 ? String(n) : ''); } catch { /* 忽略 */ }
      refreshTrayMenu();
    }
    if (ev?.kind === 'desktop_notify' && Notification.isSupported()) {
      new Notification({
        title: ev.title ?? '月牙桥边 Agent',
        body: ev.body ?? ''
      }).show();
    }
    mainWindow?.webContents.send('hermes:core-event', envelope);
  });
  ws.on('close', () => { ws = null; });
}

ipcMain.handle('hermes:get-connection', () => connection);

/**
 * 更新安装器已经起来了 —— 退出应用,让安装器接手。
 * (安装器是静默的,装完用户再打开就是新版)
 */
ipcMain.handle('hermes:quit-for-update', () => {
  quitting = true;
  setTimeout(() => { app.quit(); }, 300);
  return { ok: true };
});

/** 首启向导与设置页选择工作目录:使用系统原生目录选择器。 */
ipcMain.handle('hermes:select-directory', async () => {
  if (!mainWindow) return { ok: false, path: '' };
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择 Agent 工作目录',
    properties: ['openDirectory', 'createDirectory']
  });
  return { ok: true, path: result.canceled ? '' : (result.filePaths[0] ?? '') };
});

/** 在系统文件管理器里打开一个目录(设置页的「打开数据目录」) */
ipcMain.handle('hermes:open-path', (_e, target: string) => {
  if (typeof target !== 'string' || !target) return { ok: false };
  shell.openPath(target).then(
    (err) => ({ ok: !err, error: err }),
    (err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) })
  );
  return { ok: true };
});

/**
 * 用系统默认浏览器打开外部链接(充值入口那种)。
 *
 * **只放行 http/https**:渲染进程给什么就打开什么的话,
 * 一个坏链接(file:、自定义 scheme)就能在用户机器上做别的事。
 */
ipcMain.handle('hermes:open-external', async (_e, target: string) => {
  if (typeof target !== 'string' || !target) return { ok: false };
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { ok: false, error: '不是合法的链接' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '只允许打开 http/https 链接' };
  }
  await shell.openExternal(url.toString());
  return { ok: true };
});

/** 桌面端应用版本(更新检查要比对的是这个,不是 Core 版本) */
ipcMain.handle('hermes:get-app-version', () => ({
  ok: true,
  version: app.getVersion()
}));

/** 开机自启开关 */
ipcMain.handle('hermes:get-auto-start', () => ({
  ok: true,
  enabled: app.getLoginItemSettings().openAtLogin
}));
ipcMain.handle('hermes:set-auto-start', (_e, enabled: boolean) => ({
  ok: setAutoStart(Boolean(enabled)),
  enabled: app.getLoginItemSettings().openAtLogin
}));

/** 关闭到托盘开关 */
ipcMain.handle('hermes:get-close-to-tray', () => ({ ok: true, enabled: closeToTray }));
ipcMain.handle('hermes:set-close-to-tray', (_e, enabled: boolean) => {
  closeToTray = Boolean(enabled);
  return { ok: true, enabled: closeToTray };
});

/** 主题切换时同步窗口按钮图标颜色(深色主题浅灰,浅色主题深灰) */
ipcMain.handle('hermes:set-symbol-color', (_e, color: string) => {
  if (!mainWindow || typeof color !== 'string') return { ok: false };
  try {
    mainWindow.setTitleBarOverlay({ symbolColor: color });
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// 开发期截图钩子:通过 IPC 触发 BrowserWindow.capturePage(),
// 用于产出实拍渲染图做视觉验收(比屏幕捕获可靠,不受遮挡影响)。
ipcMain.handle('hermes:capture', async (_e, targetPath: string) => {
  if (!mainWindow) return { ok: false, error: 'no window' };
  const image = await mainWindow.webContents.capturePage();
  writeFileSync(targetPath, image.toPNG());
  const size = image.getSize();
  return { ok: true, path: targetPath, width: size.width, height: size.height };
});

/**
 * 用 Node 的 http 模块而不是 Chromium 的 fetch。
 * Chromium 的 fetch 出于 SSRF 防护会拒绝到 127.0.0.1 的请求,导致 IPC 转发全部失败。
 */
/**
 * 用 Electron 的 net 模块转发请求到本地 Core。
 * 不用 Chromium 的 fetch —— 它出于 SSRF 防护会拒绝到 127.0.0.1 的请求;
 * 也不用 node:http —— 在 Electron 主进程里连本地端口会 ECONNRESET。
 * net 模块正是为访问 localhost 设计的。
 */
/**
 * 转发请求到本地 Core。
 * 用 Node 的 http 模块(不是 Chromium 的 net/fetch —— 后者对 localhost 有拦截策略),
 * 每次新建连接并带 Connection: close,避免 keep-alive 复用导致的 ECONNRESET。
 */
function coreFetch(
  port: number,
  path: string,
  init?: RequestInit
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + connection!.token,
      ...(init?.headers as Record<string, string> ?? {})
    };
    const method = init?.method ?? 'GET';
    const hasBody = method !== 'GET' && method !== 'HEAD' && init?.body !== undefined;
    const body = hasBody ? Buffer.from(String(init!.body), 'utf8') : undefined;
    if (body && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
    if (body) headers['content-length'] = String(body.length);

    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try { resolve(JSON.parse(text)); } catch { resolve({ ok: false, error: text.slice(0, 300) }); }
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

ipcMain.handle('hermes:request', async (_e, path: string, init?: RequestInit) => {
  if (!connection) return { ok: false, error: 'core not ready' };
  try {
    return await coreFetch(connection.port, path, init);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/** 启动(或重启)Core,并接上事件流 */
async function startCore(isRestart = false): Promise<void> {
  // 应用版本透传给 Core:更新检查要比对桌面端版本
  supervisor = new CoreSupervisor(CORE_ENTRY, {
    HERMES_APP_VERSION: app.getVersion(),
    // 安装目录:Core 把卸载策略写在这里,卸载器 $INSTDIR 读得到
    HERMES_INSTALL_DIR: dirname(app.getPath('exe'))
  });

  // 监听必须挂在**每一个** supervisor 实例上:
  // CoreSupervisor 的 handlers 是实例字段,只绑第一个实例的话,
  // Core 第二次崩溃就没人管了 —— 状态栏还显示"核心已连接",消息全部石沉大海。
  // 放在 start() 之前,还能覆盖"Core 启动即失败"这种情况。
  supervisor.on('core-exit', (code) => {
    if (quitting) return;
    coreRestarts++;
    if (coreRestarts > 5) {
      console.error('[hermes] Core 连续崩溃 5 次,放弃自动拉起');
      mainWindow?.webContents.send('hermes:core-crashed', { code, restarts: coreRestarts });
      return;
    }
    const delay = Math.min(1000 * Math.pow(2, coreRestarts - 1), 8000);
    console.error('[hermes] Core 退出(' + code + '),' + delay + 'ms 后重启');
    setTimeout(() => { void startCore(true); }, delay);
  });

  try {
    connection = await supervisor.start();
    connectEvents(connection.port, connection.token);
    coreRestarts = 0;   // 正常起来了就把计数清零
    if (isRestart) {
      mainWindow?.webContents.send('hermes:core-restarted', { port: connection.port });
    }
  } catch (err) {
    console.error('[hermes] Core 启动失败:', err);
  }
}

/** ── 内嵌调度服务(成品 C) ───────────────────────────────────────────── */
let routerSupervisor: RouterSupervisor | null = null;
/** 内嵌调度服务当前的信息(端口与令牌) */
let routerInfo: RouterHandshake | null = null;
/** 调度服务连续崩溃的重启次数 */
let routerRestarts = 0;
/** 正在主动关掉它(这时退出事件不该触发自动重启) */
let routerStopping = false;
/** 凭据文件上次的修改时间 */
let credentialsMtime = 0;
/** 盯凭据的定时器 */
let keyWatchTimer: NodeJS.Timeout | null = null;

/**
 * 用户是不是自己配了**远程**调度服务。
 *
 * 配了就别用内嵌的:那是用户自己的选择(远程调度有自己的地址与令牌),
 * 内嵌的调度服务不该覆盖它。
 */
function hasRemoteRouter(creds: FileCredentialStore): boolean {
  const base = (creds.get('yueya:baseUrl') ?? '').trim();
  if (!base) return false;
  return !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(base);
}

/**
 * 把调度服务的地址与令牌写进 Core 的凭据库。
 *
 * 走 Core 的 API 而不是直接改凭据文件:Core 改完会重注册月牙调度适配器,
 * 界面与对话立刻就能用;而且不会出现两个进程抢着写同一个文件。
 */
async function wireRouterToCore(hs: RouterHandshake): Promise<void> {
  if (!connection) return;
  const baseUrl = 'http://' + hs.host + ':' + hs.port + '/v1';
  try {
    const res = (await coreFetch(connection.port, '/api/credentials/yueya', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: hs.token, baseUrl })
    })) as { ok?: boolean; error?: string } | null;
    if (res && res.ok === false) {
      console.error('[hermes] 调度服务没能接进 Core:' + (res.error ?? '未知原因'));
      return;
    }
    console.log('[hermes] 内嵌调度服务已接上:' + baseUrl);
  } catch (err) {
    console.error('[hermes] 写调度服务凭据失败:', err);
  }
}

/**
 * 起内嵌的调度服务,并接进 Core。
 *
 * 三步:
 * 1. 读 Core 凭据库里用户自己的各家上游 key → 翻译成调度服务的环境变量;
 * 2. 起调度服务(它自己签发本地账号的令牌),从握手里拿到端口与令牌;
 * 3. 把「地址 + 令牌」写进 Core 的 yueya 凭据 ——
 *    Core 的月牙调度 provider 与界面里的调度面板都靠这两个值。
 *
 * 第 3 步走 Core 自己的 API(不是直接改凭据文件):Core 改完会重注册适配器,
 * 而且不会出现两个进程抢着写同一个文件。
 */
async function startRouter(): Promise<void> {
  const creds = new FileCredentialStore();
  if (hasRemoteRouter(creds)) {
    console.log('[hermes] 用户配了远程调度服务,不用内嵌的这一个');
    return;
  }
  const { env, skipped } = routerEnvFromCredentials(creds);
  for (const s of skipped) {
    console.warn('[hermes] 这家的密钥没能接进调度服务:' + s.slot + ' —— ' + s.reason);
  }

  const supervisor = new RouterSupervisor(ROUTER_ENTRY, ROUTER_DB_FILE, env);
  routerSupervisor = supervisor;
  supervisor.on('router-exit', (code) => {
    if (quitting || routerStopping) return;
    routerRestarts++;
    if (routerRestarts > 5) {
      console.error('[hermes] 内嵌调度服务连续崩溃 5 次,放弃自动拉起');
      return;
    }
    const delay = Math.min(1000 * Math.pow(2, routerRestarts - 1), 8000);
    console.error('[hermes] 调度服务退出(' + code + '),' + delay + 'ms 后重启');
    setTimeout(() => { void startRouter(); }, delay);
  });

  try {
    const hs = await supervisor.start();
    routerInfo = hs;
    routerRestarts = 0;
    await wireRouterToCore(hs);
  } catch (err) {
    console.error('[hermes] 内嵌调度服务启动失败:', err);
  }
}

/** 凭据文件的修改时间(读不出来就当没改过)。 */
function credentialMtime(): number {
  try {
    return statSync(CREDENTIALS_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

/** 重启调度服务(换上游密钥时用)。 */
async function restartRouter(): Promise<void> {
  routerStopping = true;
  try {
    await routerSupervisor?.stop();
  } finally {
    routerStopping = false;
  }
  routerSupervisor = null;
  routerInfo = null;
  await startRouter();
}

/**
 * 盯着用户的上游密钥:改了就把调度服务重启一下,让它用上新密钥。
 *
 * 调度服务在启动时读环境变量 —— 密钥变了不重启,它手里还是旧的那把,
 * 用户会看到「明明配了密钥,调度服务却说没配」。
 *
 * 只看凭据文件的修改时间:文件没动就不去解密那把密钥 ——
 * DPAPI 解密要拉起 PowerShell(一次半秒),每秒解密会把 CPU 烧起来。
 */
function watchUpstreamKeys(): void {
  if (keyWatchTimer) return;
  credentialsMtime = credentialMtime();
  keyWatchTimer = setInterval(() => {
    const mtime = credentialMtime();
    if (mtime === credentialsMtime) return;
    credentialsMtime = mtime;
    console.log('[hermes] 上游密钥有变动,重启内嵌调度服务');
    void restartRouter();
  }, 5000);
  keyWatchTimer.unref?.();
}
app.whenReady().then(async () => {
  // 不显示 Electron 默认菜单栏(File / Edit / View / Window 那一栏)
  Menu.setApplicationMenu(null);
  createTray();

  await startCore();
  // 内嵌调度服务要在 Core 之后起:接线的最后一步要往 Core 的凭据库里写,
  // 那时 Core 得已经能应答了。
  await startRouter();
  watchUpstreamKeys();
  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) { void createWindow(); }
  });
});

app.on('window-all-closed', async () => {
  // 有托盘时常驻,不退出
  if (tray && !quitting) return;
  await supervisor?.stop();
  routerStopping = true;
  await routerSupervisor?.stop();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async () => {
  quitting = true;
  ws?.close();
  await supervisor?.stop();
  // 调度服务也要收掉 —— 它是本应用起的子进程,留着就是留了个孤儿。
  routerStopping = true;
  await routerSupervisor?.stop();
  tray?.destroy();
  tray = null;
});