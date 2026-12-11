/**
 * UID:终端用户的凭据 —— 平台侧按用户对账的唯一依据。
 *
 * 没有它,账本只能按账户聚合:一个账号服务多个用户时,「谁花了多少」算不出来。
 *
 * **UID 格式的真源**:平台侧以后要校验 UID 格式时,只有这一处要改 ——
 * 前缀、长度上限、生成的格式、归一化的口径都在这个文件里。
 *
 * 铁律:router-core 里不许出现任何 IO(不读文件、不发请求、不读环境变量)。
 * 这里只有常量与纯函数 —— 唯一的例外是 newUid:它取系统熵,上面那三样一样不碰。
 */
import { randomBytes } from 'node:crypto';

/** 携带 UID 的请求头。客户端每一跳都带它,网关解析后记进账本行。 */
export const UID_HEADER = 'x-yueya-uid';

/**
 * UID 的长度上限。
 *
 * 超过就是非法 —— **不截断**:截断出来的不是用户给的那一个,记下来就成了假账。
 */
export const UID_MAX_LENGTH = 64;

/** 控制字符(C0 与 C1)。带它们的 UID 一律当空串。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * 生成本机 UID:`uid_` + 32 位十六进制。
 *
 * 32 位十六进制 = 16 字节随机数。用系统熵,不用 Math.random ——
 * 这个值是平台侧认账的凭据,猜得出来就等于没有。
 */
export function newUid(): string {
  return 'uid_' + randomBytes(16).toString('hex');
}

/**
 * 把任意输入收成一个合法的 UID;不合法一律返回空串。
 *
 * 规则只有这几条(**不猜、不修补**):
 *   · 不是字符串     → 空串;
 *   · 两端空白       → 去掉;
 *   · 超过 64 字符   → 空串(不截断);
 *   · 含控制字符     → 空串(不替换);
 *   · 其余           → 去空白后原样返回。
 *
 * 空串的意思是「这一跳没有 UID」,不是「UID 是空字符串」。
 */
export function normalizeUid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > UID_MAX_LENGTH) return '';
  if (CONTROL_CHARS.test(trimmed)) return '';
  return trimmed;
}
