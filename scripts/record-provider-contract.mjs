/**
 * 录制 provider 契约快照(规格 `7 的第三层测试:契约测试)。
 *
 * 上游改版(改了字段名、换了流式事件格式)是这类产品最容易中招的坑 ——
 * 代码不报错,只是模型开始胡说。把真实请求/响应录下来,以后每次跑测试
 * 都回放一遍,上游一改就红。
 *
 * 用法:
 *   HERMES_CONTRACT_KEY=<key> HERMES_CONTRACT_BASE=<baseUrl> \
 *   node scripts/record-provider-contract.mjs minimax
 *
 * 凭据不落盘:快照里的 key 一律写成 <REDACTED>。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const provider = args[0] ?? 'minimax';

const TARGETS = {
  minimax: {
    protocol: 'anthropic',
    base: process.env.HERMES_CONTRACT_BASE ?? 'https://api.minimax.cn/anthropic',
    model: process.env.HERMES_CONTRACT_MODEL ?? 'MiniMax-M3.1-Flash'
  }
};

const target = TARGETS[provider];
if (!target) {
  console.error('未知的 provider:' + provider);
  process.exit(1);
}

const key = process.env.HERMES_CONTRACT_KEY;
if (!key) {
  console.error('缺 HERMES_CONTRACT_KEY(该厂商的 API Key)');
  process.exit(1);
}

const body = {
  model: target.model,
  max_tokens: 64,
  messages: [{ role: 'user', content: [{ type: 'text', text: '契约录制:回复两个字:收到' }] }],
  stream: true,
  output_config: { effort: 'low' }
};

const res = await fetch(target.base.replace(/\/$/, '') + '/v1/messages', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-api-key': key,
    'authorization': 'Bearer ' + key,
    'anthropic-version': '2023-06-01'
  },
  body: JSON.stringify(body)
});

const text = await res.text();
if (!res.ok) {
  console.error('录制失败 HTTP ' + res.status + ':' + text.slice(0, 300));
  process.exit(1);
}

const fixture = {
  provider,
  protocol: target.protocol,
  recordedAt: new Date().toISOString(),
  model: target.model,
  request: {
    method: 'POST',
    path: '/v1/messages',
    headers: {
      'content-type': 'application/json',
      'x-api-key': '<REDACTED>',
      'authorization': 'Bearer <REDACTED>',
      'anthropic-version': '2023-06-01'
    },
    body
  },
  response: {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? '' },
    body: text
  }
};

const dir = resolve('tests', 'contract', 'fixtures');
mkdirSync(dir, { recursive: true });
const file = join(dir, provider + '-' + target.protocol + '.json');
writeFileSync(file, JSON.stringify(fixture, null, 2), 'utf8');
console.log('已录制:' + file);
console.log('响应字节:' + text.length);