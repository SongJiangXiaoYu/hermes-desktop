import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** 把 IPv6 文本解析成 16 字节;解析不了返回 null。 */
function ipv6ToBytes(input: string): Uint8Array | null {
  let v = String(input ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!v || !v.includes(':')) return null;
  // 去掉可能的 zone id(%eth0)
  v = v.split('%')[0] ?? '';
  // 尾部内嵌 IPv4(::ffff:127.0.0.1、64:ff9b::8.8.8.8)先换成两个十六进制组,
  // 这样后面就能按纯 hex 的 IPv6 来展开 `::`,不用再管 IPv4 的分隔。
  const v4m = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v);
  if (v4m) {
    const parts = v4m[1]!.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n > 255)) return null;
    const g1 = ((parts[0]! << 8) | parts[1]!).toString(16);
    const g2 = ((parts[2]! << 8) | parts[3]!).toString(16);
    v = v.slice(0, v4m.index) + g1 + ':' + g2;
  }
  // 展开 `::`
  const groups: string[] = [];
  const [head = '', tail] = v.split('::') as [string, string | undefined];
  const headGroups = head ? head.split(':').filter((x) => x !== '') : [];
  const tailGroups = tail === undefined ? [] : tail.split(':').filter((x) => x !== '');
  if (tail === undefined && headGroups.length !== 8) return null;
  const fill = 8 - headGroups.length - tailGroups.length;
  if (tail !== undefined && fill < 0) return null;
  groups.push(...headGroups);
  if (tail !== undefined) for (let i = 0; i < fill; i++) groups.push('0');
  groups.push(...tailGroups);
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const n = Number.parseInt(groups[i]!, 16);
    if (!Number.isFinite(n) || n > 0xffff) return null;
    bytes[i * 2] = (n >> 8) & 0xff;
    bytes[i * 2 + 1] = n & 0xff;
  }
  return bytes;
}

function ipv4FromBytes(b: Uint8Array): string {
  return [b[0], b[1], b[2], b[3]].join('.');
}

/**
 * 内网地址判定。
 *
 * web_fetch / browser_navigate 都是 safe 档(不弹窗自动执行),
 * 不挡内网就等于给了模型一把"读本机服务"的钥匙。
 *
 * IPv6 这里必须做归一化:十六进制形式的 IPv4 映射(::ffff:7f00:1)、
 * IPv4 兼容(::127.0.0.1)、NAT64(64:ff9b::/96)、6to4(2002::/16)
 * 都能嵌入一个 IPv4,不解析出来就会被当成公网地址放行。
 */
export function isPrivateAddress(ip: string): boolean {
  const v = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!v) return true;

  if (v.includes(':')) {
    const bytes = ipv6ToBytes(v);
    if (!bytes) return true; // 解析不了的一律按内网处理
    // :: 未指定 / ::1 环回
    if (bytes.every((x) => x === 0)) return true;
    if (bytes.slice(0, 15).every((x) => x === 0) && bytes[15] === 1) return true;
    // fc00::/7 唯一本地
    if ((bytes[0]! & 0xfe) === 0xfc) return true;
    // fe80::/10 链路本地
    if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true;
    // IPv4 映射(::ffff:a.b.c.d,含十六进制形式)与类似变体。
    // 标准映射把 ffff 放在字节 10-11;一些写法会塞进一个额外的 0 组(ffff 在 8-9)。
    // 两种都当成"低 32 位嵌着一个 IPv4",递归判它 —— 宁可保守也不能漏过。
    const zeroHi = bytes.slice(0, 8).every((x) => x === 0);
    const ffffAt10 = bytes[10] === 0xff && bytes[11] === 0xff;
    const ffffAt8 = bytes[8] === 0xff && bytes[9] === 0xff;
    if (zeroHi && (ffffAt10 || ffffAt8)) {
      return isPrivateAddress(ipv4FromBytes(bytes.subarray(12)));
    }
    // ::a.b.c.d IPv4 兼容(已废弃,但攻击者能用)
    const isCompat = bytes.slice(0, 12).every((x) => x === 0);
    if (isCompat) return isPrivateAddress(ipv4FromBytes(bytes.subarray(12)));
    // 64:ff9b::/96 NAT64 前缀
    const isNat64 =
      bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b &&
      bytes.slice(4, 12).every((x) => x === 0);
    if (isNat64) return isPrivateAddress(ipv4FromBytes(bytes.subarray(12)));
    // 2002::/16 6to4,内嵌 IPv4 在字节 2..5
    if (bytes[0] === 0x20 && bytes[1] === 0x02) {
      return isPrivateAddress(ipv4FromBytes(bytes.subarray(2, 6)));
    }
    return false;
  }

  const parts = v.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    // 认不出来的地址一律当内网处理
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;            // 链路本地(云元数据)
  if (a === 172 && b >= 16 && b <= 31) return true;   // 私网
  if (a === 192 && b === 168) return true;            // 私网
  if (a === 192 && b === 0) return true;              // IETF 协议保留
  if (a === 100 && b >= 64 && b <= 127) return true;   // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true;// 基准测试网
  if (a >= 224) return true;                          // 组播 + 保留 + 广播
  return false;
}

/**
 * 校验一个要访问的网址:只允许 http/https,且不能指向本机或内网。
 *
 * 局限:DNS 解析与实际连接之间存在时间差(DNS rebinding)。
 * 这里做的是"绝大多数情况挡住",不是网络层隔离。
 */
export async function assertPublicUrl(url: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('不是合法 URL:' + url);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('只允许 http / https 地址');
  }
  // 显式开关:自建服务与自动化测试需要访问本机地址。
  // 默认关闭 —— 否则 safe 档的抓取工具等于给模型开了内网后门。
  if (process.env.HERMES_ALLOW_LOCAL_NETWORK === '1') return u;

  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => []);
  if (!ips.length) throw new Error('域名解析失败:' + host);
  for (const ip of ips) {
    if (isPrivateAddress(ip.address)) {
      throw new Error('拒绝访问内网地址:' + ip.address);
    }
  }
  return u;
}
