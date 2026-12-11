import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import {
  HttpGatewayAdapter, DISCORD_SPEC, SLACK_SPEC, FEISHU_SPEC, WECOM_SPEC
} from '@hermes/core/gateway/http';
import { EmailAdapter } from '@hermes/core/gateway/email';

interface Hit { method: string; path: string; headers: Record<string, unknown>; body: any }

function startFakeHttp(): Promise<{
  url: string; hits: Hit[]; close: () => void;
}> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = raw; }
      hits.push({
        method: req.method ?? 'GET',
        path: req.url ?? '',
        headers: req.headers as Record<string, unknown>,
        body
      });
      if (req.url?.includes('/messages?') || req.url?.includes('/conversations.history')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(
          req.url.includes('/messages?')
            ? [{ id: '9001', content: '来自 Discord 的消息', author: { id: '42', username: 'shou' } }]
            : { ok: true, messages: [{ ts: '1700.1', text: '来自 Slack 的消息', user: 'U42' }] }
        ));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({
        url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0),
        hits,
        close: () => server.close()
      });
    });
  });
}

describe('HTTP 类网关平台', () => {
  let fake: Awaited<ReturnType<typeof startFakeHttp>>;

  beforeAll(async () => { fake = await startFakeHttp(); });
  afterAll(() => fake.close());

  it('Discord:发送走 Bot 鉴权 + 正确的路径与体', async () => {
    const a = new HttpGatewayAdapter(DISCORD_SPEC, {
      token: 'bot-token', chatId: 'chan-1', baseUrl: fake.url
    });
    await a.sendMessage({ chatId: 'chan-1', text: '你好' });
    const hit = fake.hits[fake.hits.length - 1]!;
    expect(hit.method).toBe('POST');
    expect(hit.path).toBe('/channels/chan-1/messages');
    expect(hit.headers['authorization']).toBe('Bot bot-token');
    expect(hit.body.content).toBe('你好');
  });

  it('Discord:能轮询到新消息并解析出用户', async () => {
    const a = new HttpGatewayAdapter(DISCORD_SPEC, {
      token: 'bot-token', chatId: 'chan-1', baseUrl: fake.url
    });
    const ev = await a.receiveEvent();
    expect(ev?.kind).toBe('message');
    if (ev?.kind === 'message') {
      expect(ev.message.text).toBe('来自 Discord 的消息');
      expect(ev.message.userId).toBe('42');
    }
  });

  it('Slack:发送走 chat.postMessage', async () => {
    const a = new HttpGatewayAdapter(SLACK_SPEC, {
      token: 'xoxb-token', chatId: 'C123', baseUrl: fake.url
    });
    await a.sendMessage({ chatId: 'C123', text: 'hi slack' });
    const hit = fake.hits[fake.hits.length - 1]!;
    expect(hit.path).toBe('/chat.postMessage');
    expect(hit.headers['authorization']).toBe('Bearer xoxb-token');
    expect(hit.body.channel).toBe('C123');
    expect(hit.body.text).toBe('hi slack');
  });

  it('Slack:能轮询到消息', async () => {
    const a = new HttpGatewayAdapter(SLACK_SPEC, {
      token: 'xoxb-token', chatId: 'C123', baseUrl: fake.url
    });
    const ev = await a.receiveEvent();
    expect(ev?.kind).toBe('message');
  });

  it('飞书:发消息体是 receive_id + msg_type + content', async () => {
    const a = new HttpGatewayAdapter(FEISHU_SPEC, {
      token: 'fs-token', chatId: 'oc_123', baseUrl: fake.url
    });
    await a.sendMessage({ chatId: 'oc_123', text: '飞书消息' });
    const hit = fake.hits[fake.hits.length - 1]!;
    expect(hit.path).toContain('/im/v1/messages?receive_id_type=chat_id');
    expect(hit.headers['authorization']).toBe('Bearer fs-token');
    expect(hit.body.receive_id).toBe('oc_123');
    expect(hit.body.msg_type).toBe('text');
    expect(JSON.parse(hit.body.content).text).toBe('飞书消息');
  });

  it('企业微信:群机器人 webhook 的路径与体', async () => {
    const a = new HttpGatewayAdapter(WECOM_SPEC, {
      token: 'ignored', chatId: 'webhook-key', baseUrl: fake.url
    });
    await a.sendMessage({ chatId: 'webhook-key', text: '企微消息' });
    const hit = fake.hits[fake.hits.length - 1]!;
    expect(hit.path).toBe('/cgi-bin/webhook/send?key=webhook-key');
    expect(hit.body.msgtype).toBe('text');
    expect(hit.body.text.content).toBe('企微消息');
  });
});

describe('Email(SMTP 发送)', () => {
  let server: net.Server;
  let port = 0;
  let transcript: string[] = [];

  beforeAll(async () => {
    server = net.createServer((socket) => {
      socket.write('220 smtp.test ESMTP ready\r\n');
      let buf = '';
      let inData = false;
      socket.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          transcript.push(line);
          // DATA 阶段:正文逐行不应答,收到单独一行 '.' 才算结束
          if (inData) {
            if (line === '.') { inData = false; socket.write('250 Queued\r\n'); }
            continue;
          }
          const cmd = line.split(' ')[0]!.toUpperCase();
          if (cmd === 'EHLO') socket.write('250-mail.test\r\n250 OK\r\n');
          else if (cmd === 'AUTH') socket.write('334 VXNlcm5hbWU6\r\n');
          else if (cmd === 'MAIL' || cmd === 'RCPT') socket.write('250 OK\r\n');
          else if (cmd === 'DATA') { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
          else if (cmd === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    port = typeof a === 'object' && a ? a.port : 0;
  });

  afterAll(() => server.close());

  it('走完整 SMTP 会话把邮件发出去', async () => {
    transcript = [];
    const a = new EmailAdapter({
      host: '127.0.0.1', port,
      from: 'bot@test.local', to: 'me@test.local'
    });
    await a.sendMessage({ chatId: 'me@test.local', text: '邮件正文内容' });
    const log = transcript.join('\n');
    expect(log, 'transcript=' + log).toContain('EHLO');

    expect(log, 'transcript=' + log).toContain('MAIL FROM:<bot@test.local>');
    expect(log, 'transcript=' + log).toContain('RCPT TO:<me@test.local>');
    expect(log, 'transcript=' + log).toContain('DATA');
    expect(log, 'transcript=' + log).toContain('邮件正文内容');
    expect(log, 'transcript=' + log).toContain('QUIT');
  });
});

describe('Email(POP3 收信)', () => {
  let server: net.Server;
  let port = 0;
  let mailBody = '';
  let transcript: string[] = [];

  beforeAll(async () => {
    server = net.createServer((socket) => {
      socket.write('+OK pop3.test ready\r\n');
      let buf = '';
      let inRetr = false;
      socket.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (inRetr) {
            // POP3 正文以单独一行 "." 结束
            if (line === '.') {
              inRetr = false;
              socket.write('250 OK\r\n');
            }
            continue;
          }
          transcript.push(line);
          const cmd = line.split(' ')[0]!.toUpperCase();
          if (cmd === 'STAT') {
            const count = mailBody ? 1 : 0;
            socket.write('+OK ' + count + ' ' + (mailBody.length || 0) + '\r\n');
          } else if (cmd === 'RETR') {
            inRetr = true;
            socket.write('+OK\r\n');
            socket.write(mailBody + '\r\n.\r\n');
          } else if (cmd === 'QUIT') {
            socket.write('+OK bye\r\n');
            socket.end();
          } else {
            socket.write('+OK\r\n');
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    port = typeof a === 'object' && a ? a.port : 0;
  });

  afterAll(() => server.close());

  it('邮箱里没信时如实说没信', async () => {
    mailBody = '';
    transcript = [];
    const a = new EmailAdapter({
      host: '127.0.0.1', port, from: 'bot@test.local', to: 'me@test.local',
      pop: { host: '127.0.0.1', port, user: 'me', password: 'pw' }
    });
    const ev = await a.receiveEvent();
    expect(ev).toBeNull();
  });

  it('POP3 收到一封信,内容原样取出', async () => {
    mailBody = [
      'From: someone@test.local',
      'To: me@test.local',
      'Subject: 问候',
      '',
      '帮我看看这个文件'
    ].join('\r\n');
    transcript = [];
    const a = new EmailAdapter({
      host: '127.0.0.1', port, from: 'bot@test.local', to: 'me@test.local',
      pop: { host: '127.0.0.1', port, user: 'me', password: 'pw' }
    });
    const ev = await a.receiveEvent();
    expect(ev).toBeTruthy();
    expect(ev!.kind).toBe('message');
    if (ev!.kind !== 'message') return;
    expect(ev!.message.text).toContain('帮我看看这个文件');
    expect(ev!.message.chatId).toBe('me@test.local');
    expect(transcript.join('\n')).toContain('STAT');
    expect(transcript.join('\n')).toContain('RETR');
  });
});
