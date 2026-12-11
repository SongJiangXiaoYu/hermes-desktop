/**
 * 通过调度服务做一次答案验收。
 *
 * 为什么走调度服务、不在本地直接调模型:验收要用**验收档**的模型,
 * 而模型池、密钥、计价都在调度服务那边 —— 本地再抄一份就会漂移
 * (抄出来的模型名字对不上,验收就是拿另一个模型在验)。
 *
 * 没配调度服务 → 返回 null:这一轮没有验收,调用方要**如实说没验**,
 * 不能默认「验过了」。
 */

import { UID_HEADER } from '@hermes/router-core';
import type { CredentialStore } from '../credentials/store.js';

/** 验收结论(与 shared 的 verification 事件同一套字段)。 */
export interface VerificationOutcome {
  /** 有没有得出结论 */
  known: boolean;
  passed: boolean;
  issues: string[];
  summary: string;
  /** 没验成的原因 */
  reason: string;
  model: string;
  costUsd: number;
  /**
   * 这一跳的价**核对过官网没有**。
   *
   * false = 那个模型没核对过单价 —— 界面必须显示「未定价」,
   * 显示成 0 元等于告诉用户「这次是免费的」(那是骗人)。
   */
  priced: boolean;
}

/** 验收请求的超时。验收是配角,不该让用户等太久。 */
const VERIFY_TIMEOUT_MS = 25_000;

/**
 * 问调度服务要一次验收结论。
 *
 * 失败(连不上、超时、返回不是预期形状)→ 返回 known=false 的结论,
 * **不抛错**:验收是加分项,它自己出问题不该把用户的这一轮搞挂。
 */
export async function verifyViaRouter(
  credentials: CredentialStore,
  input: { requirement: string; answer: string; taskId: string; uid?: string }
): Promise<VerificationOutcome> {
  const blank = (reason: string): VerificationOutcome => ({
    known: false,
    passed: false,
    issues: [],
    summary: '',
    reason,
    model: '',
    costUsd: 0,
    // 没验成就没有费用可言 —— 标成「未定价」而不是 0 元。
    priced: false
  });

  const token = credentials.get('yueya');
  const rawBase = credentials.get('yueya:baseUrl');
  if (!token || !rawBase) {
    return blank('没有配置调度服务,这一轮没有验收');
  }
  // 凭据里存的是 OpenAI 兼容基址(带 /v1),调度服务的端点挂在服务根下 ——
  // 直接拼会打成 /v1/v1/verify(404)。先剥掉尾部的 /v1。
  const baseUrl = rawBase.replace(/\/+$/, '').replace(/\/v1$/, '');

  try {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    };
    // 任务 id:与编排那一跳、执行那一跳**同一个** ——
    // 同一轮的钱要能在账本里按任务查到一起(拆成两个 task_id 就查不全)。
    if (input.taskId) headers['x-yueya-task-id'] = input.taskId;
    // UID:平台侧按用户对账的凭据(与编排那一跳、执行那一跳同一个)。
    // 没有就不带 —— 宁可没有,也不发一个空的值充数。
    if (input.uid) headers[UID_HEADER] = input.uid;

    const res = await fetch(baseUrl + '/v1/verify', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        requirement: input.requirement,
        answer: input.answer
      }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    });
    if (!res.ok) {
      return blank('调度服务的验收接口返回 HTTP ' + res.status);
    }
    const payload = (await res.json()) as {
      ok?: boolean;
      data?: Record<string, unknown>;
    };
    const data = payload.data;
    if (!payload.ok || !data) {
      return blank('调度服务没有返回验收结论');
    }
    const known = data['known'] === true;
    const issuesRaw = data['issues'];
    const issues: string[] = [];
    if (Array.isArray(issuesRaw)) {
      for (const it of issuesRaw) {
        if (typeof it === 'string' && it.trim() !== '') issues.push(it.trim());
      }
    }
    return {
      known,
      passed: known && data['passed'] === true,
      issues,
      summary: typeof data['summary'] === 'string' ? data['summary'] : '',
      reason: known ? '' : (typeof data['reason'] === 'string' ? data['reason'] : '验收没有得出结论'),
      model: typeof data['model'] === 'string' ? data['model'] : '',
      costUsd: typeof data['costUsd'] === 'number' ? data['costUsd'] : 0,
      // 读不到就是「没核对过」—— 宁可说未定价,也不显示 0 元。
      priced: data['priced'] === true
    };
  } catch (err) {
    return blank('验收请求失败:' + (err instanceof Error ? err.message : String(err)));
  }
}
