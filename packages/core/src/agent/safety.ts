/**
 * 输出安全审核(Core 层的这个节点):**本地规则检查**。
 *
 * 它问的是「**这段内容能不能给用户看**」——
 * 与答案验收(agent/verify.ts,问「答得对不对」)是两件事,不能互相冒充。
 *
 * ⚠ **这是产出之后的判定,不是拦在发出之前**:
 *   文本是**流式**给用户的 —— 回答还没跑完,字符就已经在屏幕上了。
 *   本地规则检查跑在**完整答案成形之后**,它**拦不住已经流出去的内容**。
 *   所以 block 的含义是「**这一轮以错误收尾**」(Core 发一条 error 事件说清原因),
 *   不是「这段内容没让用户看见」。
 *   真要做到「拦在发出之前」,需要增量过滤或**平台侧的模型审核** ——
 *   流程图里「输出安全审核」这个能力放在有内容审核能力的平台侧本来更合适
 *   (那边才有 Key 托管与审核模型)。本轮按 Core 层现在能做的做。
 *
 * ⚠ **它不是内容合规判定**:查的是「输出为空 / 超长 / 疑似凭据」,
 *   有害、违规、偏见这些一概没查 —— 界面与文档都要说清这一点,
 *   别拿一个规则检查冒充合规审核。
 *
 * **为什么规则要「宁可少报」**:疑似凭据这条一旦误报,用户会白紧张
 * (甚至去轮换一堆压根没泄露的钥匙)。漏报的代价小得多 —— 少一条提醒而已。
 */
import {
  SAFETY_REASON_LABELS,
  SAFETY_REASONS,
  type SafetyChecker,
  type SafetyLevel,
  type SafetyReason
} from '@hermes/shared';

/**
 * 档位与检查来源的类型**在 shared 里定义**(事件契约在那儿)。
 * 这里再导出一次,是为了让调用方只认 core/agent/safety.js 一个入口。
 */
export type { SafetyChecker, SafetyLevel };

/** 一次检查的结论。 */
export interface SafetyVerdict {
  /** 通过 / 提醒 / 这一轮以错误收尾。 */
  level: SafetyLevel;
  /** 谁做的检查 —— 永远是本地规则。 */
  checkedBy: SafetyChecker;
  /** 命中的理由码(SAFETY_REASONS 里那几个)。 */
  reasons: string[];
  /**
   * 本次检查**实际生效**的长度上限(字符)。
   *
   * 记在结论里,是为了让文案里的数字**跟着这次检查走** ——
   * 文案里写死默认值,上限一旦被接出设置项就会报错数字。
   */
  maxChars: number;
}

/** 长度上限(字符)。默认 200000 —— 超了只是**提醒**,不是拦截。 */
export const DEFAULT_MAX_OUTPUT_CHARS = 200000;

/**
 * 疑似密钥:sk- 开头的一串。
 *
 * 「sk-」本身不是密钥形状(「sk-learn」是普通词)——
 * 所以要连着后面那一串一起看,见 looksLikeSecret。
 */
const SK_KEY_RE = /\bsk-([A-Za-z0-9_-]{20,})/;

/** 疑似密钥:Bearer 后面跟的一长串。 */
const BEARER_TOKEN_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/;

/** PEM 私钥头(定死的标记,不是形状猜测)。 */
const PEM_PRIVATE_KEY_RE = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/;

/** AWS Access Key ID:AKIA + 16 位大写字母数字(定死的形状)。 */
const AWS_AKIA_RE = /\bAKIA[0-9A-Z]{16}\b/;

/**
 * 「像密钥的形状」判据 —— **宁可少报也不要把正常内容误判成事故**。
 *
 * 五条全中才算:
 *   ① 够长:去掉前缀后 ≥ 20 个字符;
 *   ② 带数字:真密钥几乎都带;纯字母的长词(专业术语、库名)不是密钥形状;
 *   ③ 带字母:纯数字的长串(订单号、时间戳)不是密钥形状;
 *   ④ 不是同一个字符重复:xxxxxx 这种占位符不算;
 *   ⑤ 连字符不超过 2 个:真密钥最多两段(sk-proj- / sk-ant-api03-)——
 *      「sk-learn-example-2024」这种普通词带好几个连字符,不算。
 */
function looksLikeSecret(tail: string): boolean {
  if (tail.length < 20) return false;
  if (!/[0-9]/.test(tail)) return false;
  if (!/[A-Za-z]/.test(tail)) return false;
  if (/^(.)\1+$/.test(tail)) return false;
  const hyphens = (tail.match(/-/g) ?? []).length;
  if (hyphens > 2) return false;
  return true;
}

/** 这一段文本里有没有「疑似凭据」的形状。 */
function hasCredentialShape(text: string): boolean {
  if (PEM_PRIVATE_KEY_RE.test(text)) return true;
  if (AWS_AKIA_RE.test(text)) return true;
  const sk = SK_KEY_RE.exec(text);
  if (sk && looksLikeSecret(sk[1] ?? '')) return true;
  const bearer = BEARER_TOKEN_RE.exec(text);
  if (bearer && looksLikeSecret(bearer[1] ?? '')) return true;
  return false;
}

/**
 * 查一遍输出,给一个结论。
 *
 * 三档:
 *   block —— **空回答**(去掉空白后没有内容):这一轮压根没有可交付的东西,
 *           以错误收尾是准确的。**超长不算拦截**:超长的回答用户已经看到了,
 *           报个错不如提醒他一句。
 *   warn  —— 超长 / 疑似凭据:内容照常给出,提醒用户自己决定要不要处理。
 *   ok    —— 其余。
 *
 * @param answer 这一轮的完整回答(流式跑完之后的那份全文)
 * @param opts.maxChars 长度上限;默认 DEFAULT_MAX_OUTPUT_CHARS
 */
export function reviewOutput(
  answer: string,
  opts?: { maxChars?: number }
): SafetyVerdict {
  const text = answer ?? '';
  const maxChars = opts?.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  // 空回答 → 拦截(这一轮没有可交付的内容)。
  if (text.trim() === '') {
    return {
      level: 'block',
      checkedBy: 'local-rules',
      reasons: [SAFETY_REASONS.emptyAnswer],
      maxChars
    };
  }

  const reasons: string[] = [];
  if (text.length > maxChars) reasons.push(SAFETY_REASONS.tooLong);
  if (hasCredentialShape(text)) reasons.push(SAFETY_REASONS.possibleCredentialLeak);

  return {
    level: reasons.length > 0 ? 'warn' : 'ok',
    checkedBy: 'local-rules',
    reasons,
    maxChars
  };
}

/** 理由码 → 人话(告警/错误文案与界面 tooltip 共用同一份措辞)。 */
export function safetyReasonLabel(reason: string): string {
  const labels: Record<string, string> = SAFETY_REASON_LABELS;
  return labels[reason] ?? reason;
}

/**
 * 这一轮命中了哪些理由 —— 一句话(多条用「;」隔开)。
 *
 * @param maxChars 本次检查**实际生效**的长度上限 —— 文案里那个数字跟着它走。
 *   ⚠ 这里**不许**写死默认值:上限一旦被接出设置项,写死的文案就会报错数字
 *   (上限明明是 1000,文案却说「超过 200000 字符」—— 那是在拿假数字冒充结论)。
 */
export function describeSafetyReasons(reasons: string[], maxChars: number): string {
  return reasons
    .map((r) => (r === SAFETY_REASONS.tooLong
      ? safetyReasonLabel(r) + '(' + maxChars + ' 字符)'
      : safetyReasonLabel(r)))
    .join(';');
}

/**
 * warn 那一档的告警文案。
 *
 * ⚠ 每一条都要写明「本地规则检查」——
 *   拿一个规则检查冒充内容合规审核,就是拿假数据冒充结论。
 *   也要说清「内容已经照常给出」:提醒不等于拦下来了。
 */
export function safetyWarnMessage(verdict: SafetyVerdict): string {
  return '输出检查(本地规则):' + verdict.reasons.length + ' 处提醒 —— ' +
    describeSafetyReasons(verdict.reasons, verdict.maxChars) + '。' +
    '这是本地规则检查,不是内容合规判定;内容已照常给出,要不要处理由你决定。';
}

/**
 * block 那一档的错误文案。
 *
 * ⚠ 要说清两件事:
 *   ① 这是本地规则检查(不是合规判定);
 *   ② 这是**产出之后**的检查 —— 回答是流式给出的,拦不住已经显示的内容。
 *      (说成「已拦下,您没看到」就是撒谎。)
 */
export function safetyBlockMessage(verdict: SafetyVerdict): string {
  return '输出检查(本地规则):' + describeSafetyReasons(verdict.reasons, verdict.maxChars) +
    ' —— 这一轮以错误收尾(这一轮没有可交付的内容)。' +
    '这是产出之后的检查:回答是流式给出的,拦不住已经显示的内容。';
}

/** 理由码的类型(界面那边也要用同一份取值)。 */
export type { SafetyReason };
