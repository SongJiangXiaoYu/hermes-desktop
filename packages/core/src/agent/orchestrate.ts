/**
 * 向调度服务要一份编排。
 *
 * 为什么走调度服务、不在本地自己分工:模型池、候选口径、决策提示词、
 * 计价都在调度服务那边 —— 本地再抄一份就会漂移(抄出来的模型 id 对不上,
 * 派出去的子代理就是拿一个调不通的模型干活)。
 *
 * 拿不到编排 → 返回 known=false,**不抛错**:编排是加分项,
 * 它自己出问题不该把用户的这一轮搞挂。
 */
import {
  errorText as errorTextFor,
  isErrorCode,
  parseWorkers,
  UID_HEADER,
  type OrchestrationMode,
  type RoleAssignment
} from '@hermes/router-core';
import type { CredentialStore } from '../credentials/store.js';
import type { OrchestrationPlan } from './orchestration.js';

/** 要一份编排的结果。 */
export interface OrchestrationResult {
  /** 有没有选出总指挥 —— false = 这一份编排没法用 */
  known: boolean;
  /** 编排本体;拿不到就是 null */
  plan: OrchestrationPlan | null;
  /** 没拿到的原因(知道了就直接说给用户听) */
  reason: string;
}

/**
 * 编排请求的超时:**8 秒**。
 *
 * 为什么不是 25 秒:编排端点内部自己要发一次决策模型调用(它自己有 3 秒超时),
 * 8 秒足够跑完;再久就是端点卡死了 —— 早失败早走兜底路径,
 * 不然用户要先白等 25 秒才看到这一轮开始。
 *
 * (验收那个 25 秒**不动**:验收是答完之后的事,不阻塞主路径。)
 */
const ORCHESTRATE_TIMEOUT_MS = 8_000;

/**
 * 问调度服务要一份编排。
 *
 * 失败(没配调度服务、连不上、超时、返回不是预期形状)→ known=false,
 * **不抛错**。
 */
export async function orchestrateViaRouter(
  credentials: CredentialStore,
  input: { messages: unknown; taskId: string; uid?: string }
): Promise<OrchestrationResult> {
  const blank = (reason: string): OrchestrationResult => ({
    known: false,
    plan: null,
    reason
  });

  const token = credentials.get('yueya');
  const rawBase = credentials.get('yueya:baseUrl');
  if (!token || !rawBase) {
    return blank('没有配置调度服务,这一轮没有编排');
  }
  // 凭据里存的是 OpenAI 兼容基址(带 /v1),调度服务的端点挂在服务根下 ——
  // 直接拼会打成 /v1/v1/orchestrate(404)。先剥掉尾部的 /v1。
  const baseUrl = rawBase.replace(/\/+$/, '').replace(/\/v1$/, '');

  try {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    };
    // 任务 id:调度服务靠它把决策那一行记到这次任务下面(与执行那一跳同一个头)。
    if (input.taskId) headers['x-yueya-task-id'] = input.taskId;
    // UID:平台侧按用户对账的凭据(与执行那一跳、验收跳同一个)。
    // 没有就不带 —— 宁可没有,也不发一个空的值充数。
    if (input.uid) headers[UID_HEADER] = input.uid;

    const res = await fetch(baseUrl + '/v1/orchestrate', {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: input.messages }),
      signal: AbortSignal.timeout(ORCHESTRATE_TIMEOUT_MS)
    });
    if (!res.ok) {
      return blank('调度服务的编排接口返回 ' + (await errorText(res)));
    }
    const payload = (await res.json()) as {
      ok?: boolean;
      data?: Record<string, unknown>;
    };
    const data = payload.data;
    if (!payload.ok || !data) {
      return blank('调度服务没有返回编排');
    }

    // known = **有没有选出总指挥**(与调度服务同一口径):
    // 规则兜底选出来的总指挥也是真实可用的模型,不能因为「不是 AI 判的」
    // 就把整份编排丢掉 —— 用户已经付过钱的那一跳决策 token 就白付了。
    const known = data['known'] === true;
    const commander = typeof data['commander'] === 'string' ? data['commander'].trim() : '';
    if (!known || !commander) {
      const why = typeof data['fallbackReason'] === 'string' && data['fallbackReason']
        ? data['fallbackReason']
        : '调度服务没有选出总指挥';
      return blank(why);
    }

    // 编排模式:single / parallel / serial(服务端给的)。
    // 读不到就缺着 —— planMode 会按分工数推(有分工就是并行)。
    const rawMode = data['mode'];
    const mode: OrchestrationMode | undefined =
      rawMode === 'single' || rawMode === 'parallel' || rawMode === 'serial'
        ? rawMode
        : undefined;
    const workers = workersByShape(data['workers'], mode);
    const difficulty = typeof data['difficulty'] === 'string' ? data['difficulty'] : '';
    const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
    const source = typeof data['source'] === 'string' ? data['source'] : '';
    // 两个降级原因服务端**专门**返回了(apps/router/src/orchestrate.ts):
    // 分工不合规 → 只丢分工、总指挥照旧采纳(reason 记在 workersReason);
    // 整轮退到规则兜底 → reason 记在 fallbackReason。
    // 不读它们的话,界面分不清「没分工」与「分工被丢」。
    const workersReason = typeof data['workersReason'] === 'string' ? data['workersReason'] : '';
    const fallbackReason = typeof data['fallbackReason'] === 'string' ? data['fallbackReason'] : '';
    // 参数被丢弃的原因:与服务端同一口径(它返回什么就是什么,不猜)。
    //
    // 不读它的话,界面会说成「决策给的参数生效了」——
    // 实际是「填了但没用上」(与 workersReason 同一类破口)。
    const paramsReason = typeof data['paramsReason'] === 'string' ? data['paramsReason'] : '';
    // 决策那一跳自己的费用:那一跳是真实的上游调用,账本里有一行 kind='decision'。
    //
    // 读不到就是「没读到」→ priced=false → 界面显示「未定价」,不显示 0 元。
    const decisionCostUsd = typeof data['decisionCostUsd'] === 'number' &&
      Number.isFinite(data['decisionCostUsd']) ? data['decisionCostUsd'] : 0;
    const decisionPriced = data['decisionPriced'] === true;
    // 金额算不出来(那一跳真的发出去了,但没拿到用量):那个 0 不是「免费」,是「不知道」。
    // 服务端没给这个字段(老版本)时按 false 处理 —— 老服务端分不出这两种 0,
    // 它给的数就照旧显示(那一版本来就是这么显示的);新服务端一定给这个标志。
    const decisionCostUnknown = data['decisionCostUnknown'] === true;
    // 用量是估的(上游没报 usage):界面要标「(用量为估算)」,别让估的数看着像实测的。
    const decisionUsageEstimated = data['decisionUsageEstimated'] === true;
    return {
      known: true,
      plan: {
        commander,
        workers,
        reason,
        difficulty,
        source,
        workersReason,
        fallbackReason,
        paramsReason,
        decisionCostUsd,
        decisionPriced,
        decisionCostUnknown,
        decisionUsageEstimated,
        // 编排模式:读到了就带上(读不到就缺着,planMode 会按分工数推)。
        ...(mode ? { mode } : {})
      },
      reason
    };
  } catch (err) {
    return blank('编排请求失败:' + (err instanceof Error ? err.message : String(err)));
  }
}

/**
 * 按**形状与上限**校验调度服务给的分工。
 *
 * 这里真正生效的只有四条:是数组、条数 ≤ MAX_WORKERS、每条是对象、
 * job 与 model 都非空。**一条坏条目会让整份分工被丢成 []**(宁可少给,
 * 也不能把半份分工当成真的分工派出去)。
 *
 * ⚠ 名字与注释要说清:那个「池」是从**被校验的数据自己**派生的,
 *   所以「模型在池子里」这一条在这里**恒真** —— 它不提供任何保证。
 *   真正的候选池校验在**服务端**做(模型表的真源在
 *   apps/router/src/models.ts,客户端不抄第二份)。
 *   客户端这一层只是**纵深防御**:形状不对就别往下传。
 */
function workersByShape(raw: unknown, mode?: OrchestrationMode): RoleAssignment[] {
  if (!Array.isArray(raw)) return [];
  const pool: string[] = [];
  for (const item of raw) {
    const o = (item && typeof item === 'object' && !Array.isArray(item))
      ? (item as Record<string, unknown>)
      : {};
    const model = typeof o['model'] === 'string' ? o['model'].trim() : '';
    if (model && !pool.includes(model)) pool.push(model);
  }
  // 模式一起传过去:串行时 dependsOn 必须指向前面那一步,
  // 这一层与服务端是同一道校验(同一份 parseWorkers)。
  const parsed = parseWorkers(raw, pool, mode ?? 'parallel');
  return parsed.ok ? parsed.workers : [];
}

/**
 * 把错误响应读成一句人话。
 *
 * 调度服务的错误体是 { ok:false, error:'...' }(error 是**字符串**,
 * 不是 { message }),所以这里两种形状都认 ——
 * 报错要如实透给用户,不能只剩一个状态码。
 */
async function errorText(res: { status: number; text(): Promise<string> }): Promise<string> {
  const text = await res.text().catch(() => '');
  let msg = 'HTTP ' + res.status;
  try {
    const j = JSON.parse(text) as { error?: unknown; code?: unknown };
    // 有错误码 → 这一类错是什么已经知道了(唯一真源在 router-core);
    // 具体说法仍用服务端那句(它带着额度用了多少这类数字)。
    if (isErrorCode(j.code)) {
      if (typeof j.error === 'string' && j.error) return j.error;
      return errorTextFor(j.code);
    }
    if (typeof j.error === 'string' && j.error) return msg + ': ' + j.error;
    if (j.error && typeof j.error === 'object') {
      const m = (j.error as { message?: unknown }).message;
      if (typeof m === 'string' && m) return msg + ': ' + m;
    }
  } catch { /* 不是 JSON 就用原文 */ }
  return text ? msg + ': ' + text.slice(0, 200) : msg;
}
