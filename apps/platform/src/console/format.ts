/**
 * 显示口径。
 *
 * 一条铁律:**读不到的值不显示成 0**。
 * 没核对过官网单价的模型显示「未定价」,缺的值显示「—」,
 * 拿 $0.00 冒充真实值比空着更坏 —— 读的人会以为真没收钱。
 */

/** 美元金额。priced=false 时是「未定价」,不是 $0.00。 */
export function usd(value: number | null | undefined, priced = true): string {
  if (!priced) return '未定价';
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs === 0 ? 2 : abs < 0.01 ? 6 : abs < 1 ? 4 : 2;
  return '$' + value.toFixed(digits);
}

/** 比率(0.1234 → 12.34%)。 */
export function pct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return (value * 100).toFixed(digits) + '%';
}

/** 整数。 */
export function count(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

/** 毫秒。 */
export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1000) return (value / 1000).toFixed(2) + 's';
  return Math.round(value) + 'ms';
}

/** 时间戳 → 2026-11-24 22:08。 */
export function stamp(value: number | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  const p = (n: number): string => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 时间戳 → 11-24。 */
export function day(value: number | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  const p = (n: number): string => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 相对时间。 */
export function ago(value: number | null | undefined): string {
  if (!value) return '从未';
  const diff = Date.now() - value;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
  return Math.floor(diff / 86_400_000) + ' 天前';
}
