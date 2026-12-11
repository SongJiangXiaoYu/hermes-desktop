export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface CreateSessionRequest {
  title?: string;
}

export interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** Core 启动时通过 stdout 首行 JSON 交给 Electron 主进程的握手信息 */
export interface CoreHandshake {
  type: 'hermes-core-handshake';
  port: number;
  token: string;
  pid: number;
  version: string;
}
