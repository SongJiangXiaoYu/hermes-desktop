import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
  type Dirent
} from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { Tool, ToolContext, ToolResult } from '../types.js';
import { resolveInWorkspace } from '../../sandbox/paths.js';

/** 遍历时跳过的目录(体积大且对 Agent 基本无用) */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'release',
  '.next', '.cache', 'coverage', '.venv', '__pycache__', '.idea'
]);

const MAX_GREP_FILE = 1024 * 1024;

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return '';
  return String(v);
}

function clip(s: string, limit: number): { text: string; truncated: boolean } {
  if (s.length <= limit) return { text: s, truncated: false };
  return {
    text: s.slice(0, limit) + '\n...[输出已截断,原始长度 ' + s.length + ' 字符]',
    truncated: true
  };
}

/** 递归收集文件(相对 base 的路径) */
function walk(base: string, acc: string[], depth = 0): void {
  if (depth > 12 || acc.length > 20000) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.') {
      if (e.isDirectory()) continue;
    }
    const full = resolve(base, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, acc, depth + 1);
    } else if (e.isFile()) {
      acc.push(full);
    }
  }
}

/** glob 模式转正则(双星号表示任意深度) */
function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/' || pattern[i + 1] === '\\') {
          i++;
          re += '(?:.*[/\\\\])?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/\\\\]*';
      }
    } else if (c === '?') {
      re += '[^/\\\\]';
    } else if ('\\^$+.()|{}[]'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp('^' + re + '$', 'i');
}

function relTo(base: string, full: string): string {
  return relative(base, full).replace(/\\/g, '/');
}

export function createFileTools(): Tool[] {
  const readFile: Tool = {
    name: 'read_file',
    description: '读取工作目录内某个文本文件的内容',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径' },
        offset: { type: 'number', description: '起始行(1 起)' },
        limit: { type: 'number', description: '最多返回多少行' }
      },
      required: ['path']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']));
      if (!p.ok) return { ok: false, output: '', error: p.error };
      if (!existsSync(p.path!)) {
        return { ok: false, output: '', error: '文件不存在:' + textOf(args['path']) };
      }
      let content: string;
      try {
        content = readFileSync(p.path!, 'utf8');
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
      let lines = content.split(/\r?\n/);
      const offset = Math.max(1, Number(args['offset']) || 1);
      const limit = Number(args['limit']) || 0;
      if (offset > 1 || limit > 0) {
        lines = lines.slice(offset - 1, limit > 0 ? offset - 1 + limit : undefined);
      }
      const clipped = clip(lines.join('\n'), ctx.outputLimit);
      return { ok: true, output: clipped.text, truncated: clipped.truncated };
    }
  };

  const writeFile: Tool = {
    name: 'write_file',
    description: '写入(或覆盖)工作目录内的一个文本文件,会自动创建父目录',
    defaultTier: 'ask',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径' },
        content: { type: 'string', description: '要写入的完整内容' }
      },
      required: ['path', 'content']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']));
      if (!p.ok) return { ok: false, output: '', error: p.error };
      const content = textOf(args['content']);
      try {
        mkdirSync(dirname(p.path!), { recursive: true });
        writeFileSync(p.path!, content, 'utf8');
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
      return {
        ok: true,
        output: '已写入 ' + relTo(ctx.workspaceRoot, p.path!) + '(' + Buffer.byteLength(content, 'utf8') + ' 字节)'
      };
    }
  };

  const editFile: Tool = {
    name: 'edit_file',
    description: '在文件里精确替换一段文本;找不到目标文本则不做任何修改并报错',
    defaultTier: 'ask',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径' },
        oldText: { type: 'string', description: '要被替换的原文' },
        newText: { type: 'string', description: '替换成的新文本' }
      },
      required: ['path', 'oldText', 'newText']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']));
      if (!p.ok) return { ok: false, output: '', error: p.error };
      if (!existsSync(p.path!)) {
        return { ok: false, output: '', error: '文件不存在:' + textOf(args['path']) };
      }
      const oldText = textOf(args['oldText']);
      const newText = textOf(args['newText']);
      if (!oldText) return { ok: false, output: '', error: 'oldText 不能为空' };
      let content: string;
      try {
        content = readFileSync(p.path!, 'utf8');
      } catch (err) {
        // 目录、无权限、编码问题都要变成"工具失败",不能抛出去把整个任务带崩
        return {
          ok: false,
          output: '',
          error: '读取文件失败:' + (err instanceof Error ? err.message : String(err))
        };
      }
      if (!content.includes(oldText)) {
        return { ok: false, output: '', error: '未找到要替换的文本,文件未做修改' };
      }
      const count = content.split(oldText).length - 1;
      const next = content.split(oldText).join(newText);
      writeFileSync(p.path!, next, 'utf8');
      return {
        ok: true,
        output: '已替换 ' + count + ' 处(' + relTo(ctx.workspaceRoot, p.path!) + ')'
      };
    }
  };

  const listDir: Tool = {
    name: 'list_dir',
    description: '列出工作目录内某个目录的内容',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对工作目录的目录,默认根目录' } },
      required: []
    },
    async execute(args, ctx): Promise<ToolResult> {
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']) || '.');
      if (!p.ok) return { ok: false, output: '', error: p.error };
      if (!existsSync(p.path!)) {
        return { ok: false, output: '', error: '目录不存在:' + textOf(args['path']) };
      }
      let entries: Dirent[];
      try {
        entries = readdirSync(p.path!, { withFileTypes: true });
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
      const lines = entries
        .map((e) => (e.isDirectory() ? e.name + '/' : e.name))
        .sort((a, b) => (a.endsWith('/') ? -1 : 1) - (b.endsWith('/') ? -1 : 1) || a.localeCompare(b));
      if (lines.length === 0) return { ok: true, output: '(空目录)' };
      const clipped = clip(lines.join('\n'), ctx.outputLimit);
      return { ok: true, output: clipped.text, truncated: clipped.truncated };
    }
  };

  const glob: Tool = {
    name: 'glob',
    description: '按 glob 模式查找工作目录内的文件,例如 **/*.ts',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 模式,如 **/*.ts' },
        path: { type: 'string', description: '起始目录,默认工作区根' }
      },
      required: ['pattern']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const pattern = textOf(args['pattern']).trim();
      if (!pattern) return { ok: false, output: '', error: 'pattern 不能为空' };
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']) || '.');
      if (!p.ok) return { ok: false, output: '', error: p.error };
      const base = p.path!;
      const files: string[] = [];
      walk(base, files);
      const re = globToRegExp(pattern.replace(/^\.\//, ''));
      const hits = files
        .map((f) => relTo(base, f))
        .filter((r) => re.test(r))
        .sort();
      if (hits.length === 0) return { ok: true, output: '(没有匹配的文件)' };
      const clipped = clip(hits.join('\n'), ctx.outputLimit);
      return { ok: true, output: clipped.text, truncated: clipped.truncated };
    }
  };

  const grep: Tool = {
    name: 'grep',
    description: '在工作目录内按正则搜索文件内容,返回 文件:行号: 内容',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { type: 'string', description: '起始目录,默认工作区根' },
        maxMatches: { type: 'number', description: '最多返回多少条,默认 100' }
      },
      required: ['pattern']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const pattern = textOf(args['pattern']);
      if (!pattern) return { ok: false, output: '', error: 'pattern 不能为空' };
      let re: RegExp;
      try {
        re = new RegExp(pattern, 'i');
      } catch (err) {
        return { ok: false, output: '', error: '正则无效:' + (err instanceof Error ? err.message : String(err)) };
      }
      const p = resolveInWorkspace(ctx.workspaceRoot, textOf(args['path']) || '.');
      if (!p.ok) return { ok: false, output: '', error: p.error };
      const base = p.path!;
      const files: string[] = [];
      walk(base, files);
      const max = Number(args['maxMatches']) || 100;
      const out: string[] = [];
      for (const f of files) {
        if (out.length >= max) break;
        try {
          if (statSync(f).size > MAX_GREP_FILE) continue;
        } catch {
          continue;
        }
        let content: string;
        try {
          content = readFileSync(f, 'utf8');
        } catch {
          continue;
        }
        if (content.includes('\u0000')) continue;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < max; i++) {
          const line = lines[i]!;
          if (re.test(line)) {
            out.push(relTo(base, f) + ':' + (i + 1) + ': ' + line.trim().slice(0, 300));
          }
        }
      }
      if (out.length === 0) return { ok: true, output: '(没有匹配)' };
      const clipped = clip(out.join('\n'), ctx.outputLimit);
      return { ok: true, output: clipped.text, truncated: clipped.truncated };
    }
  };

  return [readFile, writeFile, editFile, listDir, glob, grep];
}
