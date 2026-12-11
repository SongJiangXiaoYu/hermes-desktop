import { randomBytes, timingSafeEqual } from 'node:crypto';

/** 生成 256 位随机 token,返回 64 位十六进制字符串 */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** 时间安全比较两个等长字符串,不等长直接返回 false */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
