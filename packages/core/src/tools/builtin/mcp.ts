import { spawn, type ChildProcess } from 'node:child_process';
import type { Tool } from '../types.js';
import type { ToolTier } from '../../sandbox/tiers.js';
import type { ToolRegistry } from '../registry.js';
import type { ProcessRegistry } from '../../sandbox/procguard.js';

export interface McpServerConfig {
  id: string;
  label: string;
  transport: 'stdio' | 'http';
  /** stdio:可执行命令与参数 */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** http:JSON-RPC 服务地址 */
  url?: string;
  /** 单次请求超时毫秒,默认 20000 */
  timeoutMs?: number;
  /** 停用的 server 不连接,但配置留着 */
  enabled?: boolean;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** server 声明的能力元数据,决定档位 */
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** MCP 工具的档位由 server 声明的能力元数据决定;未声明的按 ask(规格 §3.3.2) */
export function tierOfMcpTool(tool: McpToolInfo): ToolTier {
  if (tool.annotations?.readOnlyHint === true) return 'safe';
  return 'ask';
}

/** MCP 客户端:JSON-RPC 2.0,支持 stdio 与 http 两种传输 */
export class McpClient {
  private proc: ChildProcess | null = null;
  private buffer = '';
  private readonly pending = new Map<number, (r: JsonRpcResponse) => void>();
  private nextId = 1;
  private tools: McpToolInfo[] = [];
  /** server 进程是否已经退出 */
  private dead = false;

  constructor(
    private readonly cfg: McpServerConfig,
    /** 进程登记表:MCP server 也要被看门狗回收 */
    private readonly runtime: { processes?: ProcessRegistry } = {}
  ) {}

  get id(): string { return this.cfg.id; }
  get label(): string { return this.cfg.label; }
  get serverTools(): McpToolInfo[] { return this.tools; }

  async connect(): Promise<void> {
    if (this.cfg.transport === 'stdio') {
      if (!this.cfg.command) throw new Error('stdio 传输必须给 command');
      this.proc = spawn(this.cfg.command, this.cfg.args ?? [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(this.cfg.env ?? {}) },
        cwd: this.cfg.cwd,
        windowsHide: true
      });
      // MCP server 是 Core 的子进程,登记进去,Core 被强杀时看门狗能收掉它
      if (this.proc.pid) this.runtime.processes?.add(this.proc.pid);
      this.proc.stdout?.on('data', (chunk: Buffer) => this.onData(chunk.toString('utf8')));
      this.proc.stderr?.on('data', () => { /* 忽略 stderr */ });
      this.proc.on('error', (err) => {
        this.dead = true;
        for (const [, resolve] of this.pending) resolve({ error: { message: err.message } });
        this.pending.clear();
      });
      // server 进程死了要立刻让在途请求失败,
      // 否则每次调用都要等满超时才报错(表现为"每次都卡 5 秒")
      this.proc.on('exit', (code) => {
        this.dead = true;
        if (this.proc?.pid) this.runtime.processes?.remove(this.proc.pid);
        for (const [, resolve] of this.pending) {
          resolve({ error: { message: 'MCP 服务器已退出(退出码 ' + code + ')' } });
        }
        this.pending.clear();
      });
    }

    try {
      const init = await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hermes-agent', version: '0.1.2' }
      });
      if (init.error) throw new Error('MCP initialize 失败:' + (init.error.message ?? '未知错误'));
      await this.notify('notifications/initialized', {});

      const list = await this.request('tools/list', {});
      if (list.error) throw new Error('MCP tools/list 失败:' + (list.error.message ?? '未知错误'));
      const result = list.result as { tools?: McpToolInfo[] } | undefined;
      this.tools = result?.tools ?? [];
    } catch (err) {
      // 连接失败要收拾干净:否则 spawn 出来的 server 进程被遗忘,
      // 一直占着内存/CPU(可能还在监听端口)
      await this.close().catch(() => {});
      throw err;
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.request('tools/call', { name, arguments: args });
    if (res.error) throw new Error(res.error.message ?? 'MCP 调用失败');
    const result = res.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
    const parts = (result?.content ?? [])
      .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
      .filter(Boolean);
    return parts.join('\n') || '(无输出)';
  }

  async close(): Promise<void> {
    try { this.proc?.kill(); } catch { /* 忽略 */ }
    this.proc = null;
    for (const [, resolve] of this.pending) resolve({ error: { message: '已关闭' } });
    this.pending.clear();
  }

  private onData(text: string): void {
    this.buffer += text;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: JsonRpcResponse;
      try { msg = JSON.parse(line) as JsonRpcResponse; } catch { continue; }
      if (typeof msg.id !== 'number') continue;
      const resolve = this.pending.get(msg.id);
      if (resolve) {
        this.pending.delete(msg.id);
        resolve(msg);
      }
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.cfg.transport === 'stdio') {
      if (!this.proc?.stdin) throw new Error('MCP stdio 未连接');
      this.proc.stdin.write(JSON.stringify(payload) + '\n');
      return;
    }
    if (!this.cfg.url) throw new Error('http 传输必须给 url');
    void fetch(this.cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(async (res) => {
      const data = await res.json().catch(() => ({})) as JsonRpcResponse;
      if (typeof data.id === 'number') {
        const resolve = this.pending.get(data.id);
        if (resolve) { this.pending.delete(data.id); resolve(data); }
      }
    }).catch(() => { /* 由超时兜底 */ });
  }

  private request(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    if (this.dead) {
      return Promise.resolve({ error: { message: 'MCP 服务器已断开' } });
    }
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise<JsonRpcResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) resolve({ error: { message: 'MCP 请求超时:' + method } });
      }, this.cfg.timeoutMs ?? 20_000);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
      try {
        this.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ error: { message: err instanceof Error ? err.message : String(err) } });
      }
    });
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    this.send({ jsonrpc: '2.0', method, params });
  }
}

/** 把 MCP server 声明的工具注册进工具表,档位按 server 声明的能力元数据 */
export async function registerMcpTools(
  registry: ToolRegistry,
  clients: McpClient[]
): Promise<Tool[]> {
  const created: Tool[] = [];
  for (const client of clients) {
    for (const info of await client.listTools()) {
      const name = registry.has(info.name) ? client.id + '__' + info.name : info.name;
      const tier = tierOfMcpTool(info);
      const tool: Tool = {
        name,
        description: (info.description ?? '') + '(MCP:' + client.label + ')',
        inputSchema: info.inputSchema ?? { type: 'object', properties: {} },
        defaultTier: tier,
        async execute(args) {
          try {
            const output = await client.callTool(info.name, args);
            return { ok: true, output };
          } catch (err) {
            return {
              ok: false,
              output: '',
              error: err instanceof Error ? err.message : String(err)
            };
          }
        }
      };
      registry.register(tool);
      created.push(tool);
    }
  }
  return created;
}
