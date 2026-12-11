import type { DatabaseSync } from 'node:sqlite';
import type { Tool } from '../types.js';
import { rememberFact, searchFacts } from '../../memory/store.js';

export function createMemoryTools(deps: { db: DatabaseSync }): Tool[] {
  const remember: Tool = {
    name: 'remember',
    description: '把一条重要的事实、偏好或项目上下文记进语义记忆,以后跨会话都能检索到',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        body: { type: 'string', description: '要记住的内容,一句话说清事实' },
        kind: { type: 'string', description: '分类:fact / preference / project / person' },
        tags: { type: 'string', description: '逗号分隔的标签,便于以后检索' }
      },
      required: ['body']
    },
    async execute(args) {
      const body = String(args['body'] ?? '').trim();
      if (!body) return { ok: false, output: '', error: 'body 不能为空' };
      const id = rememberFact(deps.db, {
        body,
        kind: String(args['kind'] ?? 'fact'),
        tags: String(args['tags'] ?? '')
      });
      return { ok: true, output: '已记住(id=' + id + ')' };
    }
  };

  const recall: Tool = {
    name: 'recall',
    description: '按关键词检索语义记忆,返回相关度最高的几条',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词' },
        topK: { type: 'number', description: '返回条数,默认 8' }
      },
      required: ['query']
    },
    async execute(args, ctx) {
      const q = String(args['query'] ?? '').trim();
      if (!q) return { ok: false, output: '', error: 'query 不能为空' };
      // topK 必须夹到合法区间:负数传到 SQLite 的 LIMIT -1 是"不限制",
      // 整张记忆表会被灌进上下文
      const raw = Number(args['topK']);
      const topK = Number.isFinite(raw) ? Math.min(100, Math.max(1, Math.round(raw))) : 8;
      const hits = searchFacts(deps.db, q, topK);
      if (hits.length === 0) return { ok: true, output: '(没有匹配的记忆)' };
      const text = hits.map((h) => '- ' + h.body + '(相关度 ' + h.percent + '%)').join('\n');
      const clipped = text.length > ctx.outputLimit
        ? text.slice(0, ctx.outputLimit) + '\n...[输出已截断]'
        : text;
      return { ok: true, output: clipped, truncated: clipped.length < text.length };
    }
  };

  return [remember, recall];
}
