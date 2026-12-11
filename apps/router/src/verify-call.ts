/**
 * 答案验收的上游调用(IO 部分)。
 *
 * 纯逻辑(提示词与解析)在 verify.ts —— 这里只管发请求、收结果、记账。
 *
 * 验收这一跳是一次**真实的上游调用**:它花 token、它花钱,
 * 所以它进账本、它受熔断管、它受额度管 ——
 * 跟「账外开销」不是一回事。
 */

import type { DatabaseSync } from 'node:sqlite';
import { costOf } from '@hermes/router-core';
import { breakers } from './breaker.js';
import { checkQuota, isBillable, type BillingMode } from './billing.js';
import { LEDGER_KIND_VERIFICATION } from './constants.js';
import { recordRequest, type AccountRow } from './ledger.js';
import { isModelPriced, modelForTier, upstreamBaseUrl, upstreamKey } from './models.js';
import {
  parseVerdict,
  VERIFY_BREAKER_SCOPE,
  VERIFY_PROMPT,
  VERIFY_TIERS,
  type VerificationVerdict,
  type VerifyRequest
} from './verify.js';

/** 验收那一跳的超时。验收是配角,不该让用户等太久。 */
const VERIFY_TIMEOUT_MS = 20_000;

/** 验收的完整结果(账本 + 结论)。 */
export interface VerifyResult extends VerificationVerdict {
  /** 用了哪个模型验收(没验成时可能是空串) */
  provider: string;
  model: string;
  tier: string;
  /** 这次验收花了多少钱 */
  costUsd: number;
  /** 单价核没核对过官网 */
  priced: boolean;
  latencyMs: number;
}

/**
 * 跑一次验收。
 *
 * 任何一步走不通都返回 known=false 的结论,**不抛错** ——
 * 验收是加分项,它自己失败不该把用户的这一轮搞挂。
 */
export async function verifyAnswer(
  db: DatabaseSync,
  account: AccountRow,
  req: VerifyRequest,
  opts: { taskId: string; billingMode: BillingMode; uid?: string }
): Promise<VerifyResult> {
  const started = Date.now();
  const blank = (reason: string): VerifyResult => ({
    known: false,
    passed: false,
    issues: [],
    summary: '',
    reason,
    provider: '',
    model: '',
    tier: '',
    costUsd: 0,
    priced: true,
    latencyMs: Date.now() - started
  });

  // 额度:验收也花钱(本地模式是用户自己的钱)。
  // 托管模式下验收不计入用户账(见 isBillable),所以也不占用户额度。
  if (isBillable(LEDGER_KIND_VERIFICATION, opts.billingMode)) {
    const quota = checkQuota(account);
    if (!quota.ok) {
      return blank('额度已用完,没有做验收:' + quota.reason);
    }
  }

  // 验收模型:优先验收档,没有就退 balanced —— 拿旗舰去验收是浪费。
  // 验收用的模型也要过灰度:平台按账号放量,不在灰度里的模型这一跳不用。
  const spec = modelForTier(VERIFY_TIERS, account.id);
  if (!spec) {
    return blank('没有可用的验收模型(验收档与 balanced 档都需要配了 key)');
  }
  const key = upstreamKey(spec.provider);
  if (!key) {
    return blank('验收模型所在的厂商没有配密钥');
  }

  const userContent = JSON.stringify({
    requirement: req.requirement,
    answer: req.answer
  });

  let content = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let usageEstimated = false;
  let status = 'ok';
  let error = '';

  try {
    const res = await fetch(upstreamBaseUrl(spec) + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + key
      },
      body: JSON.stringify({
        model: spec.model,
        stream: false,
        temperature: 0,
        messages: [
          { role: 'system', content: VERIFY_PROMPT },
          { role: 'user', content: userContent }
        ]
      }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    });
    if (!res.ok) {
      status = 'error';
      error = '验收上游返回 HTTP ' + res.status;
      breakers.recordFailure(VERIFY_BREAKER_SCOPE, spec.provider);
    } else {
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const raw = payload.choices?.[0]?.message?.content;
      content = typeof raw === 'string' ? raw : '';
      const usage = payload.usage;
      if (typeof usage?.prompt_tokens === 'number') {
        inputTokens = usage.prompt_tokens;
        usageEstimated = false;
      } else {
        inputTokens = Math.ceil(userContent.length / 4);
        usageEstimated = true;
      }
      if (typeof usage?.completion_tokens === 'number') {
        outputTokens = usage.completion_tokens;
      } else {
        outputTokens = Math.ceil(content.length / 4);
        usageEstimated = true;
      }
      breakers.recordSuccess(VERIFY_BREAKER_SCOPE, spec.provider);
    }
  } catch (err) {
    status = 'error';
    error = '验收请求失败:' + (err instanceof Error ? err.message : String(err));
    breakers.recordFailure(VERIFY_BREAKER_SCOPE, spec.provider);
  }

  const costUsd = costOf(spec, { inputTokens, outputTokens });
  const priced = isModelPriced(spec.provider, spec.model);
  const latencyMs = Date.now() - started;

  // 记账:验收是一次真实调用,账上必须有它。
  try {
    recordRequest(db, account, {
      taskId: opts.taskId,
      // UID:验收这一跳也是同一个用户的那一跳 —— 与执行那一跳同一个。
      uid: opts.uid ?? '',
      role: 'judge',
      tier: spec.tier,
      provider: spec.provider,
      model: spec.model,
      inputTokens,
      outputTokens,
      costUsd,
      latencyMs,
      status,
      usageEstimated,
      kind: LEDGER_KIND_VERIFICATION,
      billToAccount: isBillable(LEDGER_KIND_VERIFICATION, opts.billingMode),
      error
    });
  } catch (err) {
    // 记账失败不该影响验收结论 —— 账本是账,验收是验收。
    console.error('[yueya-router] 验收记账失败(不影响结论): ' +
      (err instanceof Error ? err.message : String(err)));
  }

  if (status === 'error') {
    return {
      known: false,
      passed: false,
      issues: [],
      summary: '',
      reason: error,
      provider: spec.provider,
      model: spec.model,
      tier: spec.tier,
      costUsd,
      priced,
      latencyMs
    };
  }

  const verdict = parseVerdict(content);
  return {
    ...verdict,
    provider: spec.provider,
    model: spec.model,
    tier: spec.tier,
    costUsd,
    priced,
    latencyMs
  };
}
