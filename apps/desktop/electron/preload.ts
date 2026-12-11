import { contextBridge, ipcRenderer } from 'electron';

const api = {
  getConnection: () => ipcRenderer.invoke('hermes:get-connection'),
  setSymbolColor: (color: string) => ipcRenderer.invoke('hermes:set-symbol-color', color),
  getAutoStart: () => ipcRenderer.invoke('hermes:get-auto-start'),
  setAutoStart: (enabled: boolean) => ipcRenderer.invoke('hermes:set-auto-start', enabled),
  getCloseToTray: () => ipcRenderer.invoke('hermes:get-close-to-tray'),
  getAppVersion: () => ipcRenderer.invoke('hermes:get-app-version'),
  openPath: (target: string) => ipcRenderer.invoke('hermes:open-path', target),
  /** 用系统默认浏览器打开外部链接(充值入口那种) */
  openExternal: (target: string) => ipcRenderer.invoke('hermes:open-external', target),
  selectDirectory: () => ipcRenderer.invoke('hermes:select-directory'),
  quitForUpdate: () => ipcRenderer.invoke('hermes:quit-for-update'),
  setCloseToTray: (enabled: boolean) => ipcRenderer.invoke('hermes:set-close-to-tray', enabled),
  request: (path: string, init?: RequestInit) => ipcRenderer.invoke('hermes:request', path, init),
  /**
   * 在渲染进程直接请求 Core。
   * Chromium 只拦截跨源请求,对 127.0.0.1 的直连是允许的(已实测);
   * 而主进程转发会因 Chromium 网络栈策略出现 ECONNRESET。
   */
  requestDirect: async (path: string, init?: RequestInit) => {
    const conn = await ipcRenderer.invoke('hermes:get-connection');
    if (!conn) return { ok: false, error: 'core not ready' };
    try {
      const res = await fetch('http://127.0.0.1:' + conn.port + path, {
        ...init,
        headers: {
          authorization: 'Bearer ' + conn.token,
          ...(init?.headers ?? {})
        }
      });
      return await res.json();
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  /** Core 崩溃 / 重启通知(状态栏要如实反映后端生死) */
  onCoreStatus: (cb: (status: { state: 'crashed' | 'restarted'; code?: number }) => void) => {
    const crashed = (_e: unknown, payload: { code?: number }) => cb({ state: 'crashed', ...payload });
    const restarted = (_e: unknown, payload: { port?: number }) => cb({ state: 'restarted', ...payload });
    ipcRenderer.on('hermes:core-crashed', crashed);
    ipcRenderer.on('hermes:core-restarted', restarted);
    return () => {
      ipcRenderer.removeListener('hermes:core-crashed', crashed);
      ipcRenderer.removeListener('hermes:core-restarted', restarted);
    };
  },
  onCoreEvent: (cb: (envelope: unknown) => void) => {
    const handler = (_e: unknown, envelope: unknown) => cb(envelope);
    ipcRenderer.on('hermes:core-event', handler);
    return () => { ipcRenderer.removeListener('hermes:core-event', handler); };
  }
};

contextBridge.exposeInMainWorld('hermes', api);
