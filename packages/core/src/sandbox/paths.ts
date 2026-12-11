import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export interface ResolvedPath {
  ok: boolean;
  path?: string;
  error?: string;
}

/** 去掉 Windows 的 \\?\ 前缀,免得两条路径一个带前缀一个不带,relative 算出乱码 */
function normalizeReal(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

/**
 * 展开真实路径(符号链接 / Windows junction)。
 *
 * 目标可能还不存在(比如要新建的文件),所以从最深的存在祖先开始解析,
 * 再把剩下的一段接回去。
 */
function realpathOfNearest(target: string): string {
  let current = target;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = normalizeReal(realpathSync.native(current));
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return target;
      tail.push(basename(current));
      current = parent;
    }
  }
  return target;
}

/** Windows 保留设备名(不区分大小写);NUL.txt 这类带扩展名的同样是设备 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 相对路径是否越界(按路径段判断,免得把 ..foo 这种文件名误判成越界) */
function escapes(rel: string): boolean {
  if (isAbsolute(rel)) return true;
  const first = rel.split(/[\\/]/)[0];
  return first === '..';
}

/**
 * 把用户给的路径限制在工作目录内。
 * 越界一律拒绝,不做「提示后放行」。
 */
export function resolveInWorkspace(root: string, input: string): ResolvedPath {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, error: '路径不能为空' };

  const base = resolve(root);
  const abs = resolve(base, raw);

  // NTFS 备用数据流(ADS):ok.txt:hidden 能往正常文件里写隐藏流,
  // 主目录里看不见,读写的内容也和主文件对不上 —— 一律拒绝。
  // 分段看有没有 ':'(NTFS 备用数据流)。
  // 盘符本身带冒号,不是 ADS,要跳过 —— 否则每个 Windows 路径都会被误判。
  const segs = abs.split(/[\\/]/);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;   // 盘符
    if (seg.includes(':')) {
      return { ok: false, error: '路径不支持 NTFS 备用数据流(ADS):' + raw };
    }
  }

  // Windows 保留设备名:写 NUL 会"成功"但数据全丢,用户以为文件已保存
  const stem = basename(abs).split('.')[0] ?? '';
  if (WINDOWS_RESERVED.test(stem)) {
    return { ok: false, error: '拒绝使用 Windows 保留设备名:' + stem };
  }

  // 文本上落在目录内还不够:目录里可能有指向外部的符号链接或 junction。
  // 展开真实路径再判一次,否则 workspace/link -> C:\\Windows 这种能绕过去。
  const rel = relative(realpathOfNearest(base), realpathOfNearest(abs));
  if (escapes(rel)) {
    return { ok: false, error: '路径越界:只允许在工作目录(' + base + ')内操作' };
  }
  return { ok: true, path: abs };
}
