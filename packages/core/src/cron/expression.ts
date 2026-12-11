/** cron 表达式解析与下一次触发时间计算(5 段式,标准 cron 语义)。 */

export interface CronSpec {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
}

interface FieldDef {
  key: keyof CronSpec;
  min: number;
  max: number;
  label: string;
}

const FIELDS: FieldDef[] = [
  { key: 'minute', min: 0, max: 59, label: '分钟' },
  { key: 'hour', min: 0, max: 23, label: '小时' },
  { key: 'dayOfMonth', min: 1, max: 31, label: '日' },
  { key: 'month', min: 1, max: 12, label: '月' },
  { key: 'dayOfWeek', min: 0, max: 6, label: '星期' }
];

function parseField(raw: string, def: FieldDef): number[] {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error('cron ' + def.label + '字段为空');
    const slash = seg.indexOf('/');
    const rangePart = slash >= 0 ? seg.slice(0, slash) : seg;
    const step = slash >= 0 ? Number(seg.slice(slash + 1)) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error('cron ' + def.label + '步进值非法:' + seg);
    }
    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = def.min;
      end = def.max;
    } else if (rangePart.includes('-')) {
      const parts = rangePart.split('-').map((s) => Number(s.trim()));
      if (parts.length !== 2 || parts.some((n) => !Number.isInteger(n))) {
        throw new Error('cron ' + def.label + '区间非法:' + seg);
      }
      start = parts[0]!;
      end = parts[1]!;
    } else {
      start = Number(rangePart);
      if (!Number.isInteger(start)) throw new Error('cron ' + def.label + '非法:' + seg);
      end = slash >= 0 ? def.max : start;
    }
    if (start < def.min || end > def.max || start > end) {
      throw new Error('cron ' + def.label + '越界:' + seg);
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

export function parseCron(expression: string): CronSpec {
  const parts = String(expression ?? '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error('cron 表达式必须是 5 段(分 时 日 月 周):' + expression);
  }
  const out = {} as CronSpec;
  FIELDS.forEach((def, i) => {
    out[def.key] = parseField(parts[i]!, def);
  });
  return out;
}

function matches(spec: CronSpec, d: Date): boolean {
  if (!spec.minute.includes(d.getMinutes())) return false;
  if (!spec.hour.includes(d.getHours())) return false;
  if (!spec.month.includes(d.getMonth() + 1)) return false;

  const domAll = spec.dayOfMonth.length === 31;
  const dowAll = spec.dayOfWeek.length === 7;
  const dom = spec.dayOfMonth.includes(d.getDate());
  const dow = spec.dayOfWeek.includes(d.getDay());

  // 标准 cron:日与周都受限时取并集,只有一方受限时取那一方
  if (domAll && dowAll) return true;
  if (domAll) return dow;
  if (dowAll) return dom;
  return dom || dow;
}

/** 严格晚于 from 的下一次触发时间 */
export function nextRunAfter(spec: CronSpec, from: Date): Date {
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  const limit = new Date(from.getTime());
  limit.setFullYear(limit.getFullYear() + 4);

  while (d.getTime() <= limit.getTime()) {
    if (!spec.hour.includes(d.getHours())) {
      // 整点不匹配:直接跳到下一个整点
      d.setMinutes(0);
      d.setHours(d.getHours() + 1);
      continue;
    }
    if (matches(spec, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error('cron 表达式在未来 4 年内没有匹配时间');
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

const WEEK_LABEL = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 把 cron 表达式翻成人话(设置页展示用) */
export function describeCron(expression: string): string {
  const spec = parseCron(expression);
  const everyMinute = spec.minute.length === 60 && spec.hour.length === 24;
  const time = everyMinute
    ? '每分钟'
    : pad2(spec.hour[0] ?? 0) + ':' + pad2(spec.minute[0] ?? 0);

  const days: string[] = [];
  if (spec.dayOfWeek.length === 7) {
    days.push('每天');
  } else if (spec.dayOfWeek.length === 5 && spec.dayOfWeek[0] === 1 && spec.dayOfWeek[4] === 5) {
    days.push('周一至周五');
  } else {
    days.push(spec.dayOfWeek.map((d) => WEEK_LABEL[d]).join('、'));
  }
  if (!everyMinute && spec.dayOfMonth.length !== 31) {
    days.push('每月 ' + spec.dayOfMonth.join('、') + ' 日');
  }
  return time + ' · ' + days.join(' · ');
}
