import net from 'node:net';
import type { GatewayAdapter, GatewayEvent, GatewayMessage } from './types.js';

export interface EmailOptions {
  host: string;
  port?: number;
  user?: string;
  password?: string;
  /** 发件人地址 */
  from: string;
  /** 收件人地址(也是会话标识) */
  to: string;
  /** POP3 收信配置(不填则只发不收) */
  pop?: { host: string; port?: number; user?: string; password?: string };
}

/**
 * 读一行 SMTP / POP3 应答。
 *
 * - SMTP:三位数字开头;多行应答以 "code-" 开头、以 "code " 结束
 * - POP3:+OK / -ERR 开头
 *
 * 必须带超时:遇到半死不活的服务器,没有超时会永远挂着 ——
 * 网关轮询是顺序 await 的,一个适配器卡住,所有平台的消息都停摆。
 */
function readReply(socket: net.Socket, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const lines: string[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (err: Error): void => { cleanup(); reject(err); };
    const onError = (err: Error): void => fail(err);
    const onClose = (): void => fail(new Error('连接被关闭'));
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? '';   // 最后一段可能还没收全
      for (const line of parts) {
        lines.push(line);
        const smtp = /^(\d{3})([ -])/.exec(line);
        if (smtp) {
          if (smtp[2] === ' ') { cleanup(); resolve(lines.join('\n')); return; }
          continue;              // "code-" 后面还有
        }
        if (/^[+-]OK\b/.test(line) || /^-ERR\b/.test(line)) {
          cleanup();
          resolve(lines.join('\n'));
          return;
        }
      }
    };

    timer = setTimeout(() => fail(new Error('读取应答超时(' + timeoutMs + 'ms)')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/** 读 POP3 的多行正文(以单独一行 "." 结束) */
function readPopBody(socket: net.Socket, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const lines: string[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (err: Error): void => { cleanup(); reject(err); };
    const onError = (err: Error): void => fail(err);
    const onClose = (): void => fail(new Error('连接被关闭'));
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? '';
      for (const line of parts) {
        if (line === '.') { cleanup(); resolve(lines.join('\n')); return; }
        lines.push(line);
      }
    };

    timer = setTimeout(() => fail(new Error('读取邮件正文超时(' + timeoutMs + 'ms)')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/** 检查 SMTP 应答码:>=400 一律算失败(认证失败、拒收等) */
function assertSmtpOk(reply: string, what: string): void {
  const code = Number((reply ?? '').trim().slice(0, 3));
  if (!Number.isFinite(code)) {
    throw new Error(what + ':无法识别的应答 ' + String(reply).slice(0, 60));
  }
  if (code >= 400) {
    throw new Error(what + ' 失败:' + String(reply).trim().slice(0, 120));
  }
}

function write(socket: net.Socket, line: string): void {
  socket.write(line + '\r\n');
}

/** 极简 SMTP 客户端(够发纯文本邮件) */
export class EmailAdapter implements GatewayAdapter {
  readonly id = 'email';
  readonly label = 'Email';

  constructor(private readonly opts: EmailOptions) {}

  isConfigured(): boolean {
    return Boolean(this.opts.host && this.opts.from && this.opts.to);
  }

  async sendMessage(target: { chatId: string; text: string }): Promise<void> {
    const port = this.opts.port ?? 25;
    const socket = net.connect({ host: this.opts.host, port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });

    try {
      assertSmtpOk(await readReply(socket), 'SMTP 欢迎'); // 220
      write(socket, 'EHLO hermes-agent');
      await readReply(socket);
      if (this.opts.user && this.opts.password) {
        // AUTH PLAIN 一次往返,避免多轮握手的时序问题
        const cred = Buffer.from(
          '\u0000' + this.opts.user + '\u0000' + this.opts.password, 'utf8'
        ).toString('base64');
        write(socket, 'AUTH PLAIN ' + cred);
        // 认证失败必须报错:以前这里不检查状态码,密码错了也"发送成功",用户收不到邮件
        assertSmtpOk(await readReply(socket), 'SMTP 认证');
      }
      write(socket, 'MAIL FROM:<' + this.opts.from + '>');
      assertSmtpOk(await readReply(socket), 'SMTP MAIL FROM');
      write(socket, 'RCPT TO:<' + (target.chatId || this.opts.to) + '>');
      assertSmtpOk(await readReply(socket), 'SMTP RCPT TO');
      write(socket, 'DATA');
      assertSmtpOk(await readReply(socket), 'SMTP DATA');
      const body = [
        'From: ' + this.opts.from,
        'To: ' + (target.chatId || this.opts.to),
        'Subject: 月牙桥边 Agent',
        'Date: ' + new Date().toUTCString(),
        '',
        target.text,
        '.'
      ].join('\r\n');
      socket.write(body + '\r\n');
      assertSmtpOk(await readReply(socket), 'SMTP 发送正文');
      // 会话收尾:发 QUIT 之后要把服务端的 221 读回来再断链。
      // 以前发完 QUIT 直接 socket.end() —— 半关闭的 FIN 会跟 QUIT 抢在同一条流上,
      // 服务端可能只收到 FIN 没收到 QUIT(会话看起来是被掐断的),
      // 而且调用方在 221 到达前就认为发完了。
      // 邮件在 250 Queued 那一步已经确认送达,所以 221 读不到也不该判失败。
      write(socket, 'QUIT');
      await readReply(socket, 5000).catch(() => '');
    } finally {
      socket.end();
    }
  }

  /** POP3 收信:取最后一封未读的纯文本邮件 */
  async receiveEvent(): Promise<GatewayEvent | null> {
    const pop = this.opts.pop;
    if (!pop) return null;
    const socket = net.connect({ host: pop.host, port: pop.port ?? 110 });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });

    try {
      await readReply(socket); // +OK
      if (pop.user) { write(socket, 'USER ' + pop.user); await readReply(socket); }
      if (pop.password) { write(socket, 'PASS ' + pop.password); await readReply(socket); }
      write(socket, 'STAT');
      const stat = await readReply(socket);
      const count = Number(stat.trim().split(/\s+/)[1] ?? '0');
      if (count <= 0) return null;
      write(socket, 'RETR ' + count);
      // POP3 的正文是多行,以单独一行 "." 结束 —— 用 SMTP 那套读法会永远等不到
      const raw = await readPopBody(socket);
      write(socket, 'QUIT');
      const text = raw.split(/\r?\n/).slice(1).join('\n').trim();
      if (!text) return null;
      const message: GatewayMessage = {
        id: 'mail-' + count,
        chatId: this.opts.to,
        userId: this.opts.from,
        text,
        platform: this.id
      };
      return { kind: 'message', message };
    } finally {
      socket.end();
    }
  }
}
