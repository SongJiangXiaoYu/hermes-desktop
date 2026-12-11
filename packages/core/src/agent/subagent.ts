import type { DatabaseSync } from 'node:sqlite';
import type { EventBus } from '../server/events.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { ChatMessage } from '../providers/types.js';
import type { ToolRegistry } from '../tools/registry.js';
import { ApprovalManager } from './approvals.js';
import { classify } from '../sandbox/tiers.js';
import { summarizeToolCall } from './approval-summary.js';
import type { FileCredentialStore } from '../credentials/store.js';
import { resolveUid, type SettingsStore } from '../config/settings.js';
import { PARAMS } from '../config/params.js';
import { UID_HEADER } from '@hermes/router-core';
import { createYueyaAdapter } from '../providers/yueya.js';
import type { ProviderAdapter, ProviderEvent } from '../providers/types.js';

/**
 * 调度回执的形状 —— 与 core 的 route_info 事件同一份。
 *
 * 用 Omit 从事件类型推出来:手抄一份的话,协议加了字段这里不会报错,
 * 那个字段会被静默丢掉。
 */
type RouteInfo = Omit<Extract<ProviderEvent, { kind: 'route_info' }>, 'kind'>;

export interface SubagentSpec {
  id: string;
  name: string;
  /** 子代理的角色提示(独立上下文的一部分) */
  role: string;
  /** 收紧后的权限集:只允许这些工具;不填 = 继承全部 */
  allowedTools?: string[];
  /** 独立工作区;不填 = 继承父工作区 */
  workspaceRoot?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  maxIterations?: number;
  /**
   * 父会话 id。
   *
   * 子代理是这一轮的一部分:它那一跳的开销要归到同一个会话、
   * 同一个任务下(账本里查得到、界面上看得见)。
   */
  sessionId?: string;
}

export interface SubagentResult {
  id: string;
  ok: boolean;
  /** 只回传结论 —— 子代理的对话过程与工具流水不回灌父上下文 */
  conclusion: string;
  error?: string;
  durationMs: number;
  workspaceRoot: string;
}

export interface SubagentDeps {
  db: DatabaseSync;
  bus: EventBus;
  providers: ProviderRegistry;
  tools: ToolRegistry;
  approvals: ApprovalManager;
  /** 取 API Key 用;不传则只能在 spec.apiKey 里显式给 */
  credentials?: FileCredentialStore;
  /**
   * 应用级设置。子代理那一跳要从这里取 UID(平台侧按用户对账的凭据)。
   * 不传 = 那一跳不带 UID 头。
   */
  settings?: SettingsStore;
  workspaceRoot: string;
}

/**
 * 子代理(规格 §3.6):独立上下文 + 独立工作区,只把最终结论回传主代理。
 * 并发上限由 PARAMS.subagentConcurrency 控制。
 */
export class SubagentRunner {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: SubagentDeps) {}

  private get limit(): number {
    return Math.max(1, PARAMS.subagentConcurrency);
  }

  private async acquire(): Promise<void> {
    if (this.running < this.limit) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => { this.waiting.push(resolve); });
    this.running++;
  }

  private release(): void {
    this.running--;
    const next = this.waiting.shift();
    if (next) next();
  }

  async run(spec: SubagentSpec, task: string): Promise<SubagentResult> {
    await this.acquire();
    const started = Date.now();
    const workspaceRoot = spec.workspaceRoot ?? this.deps.workspaceRoot;
    try {
      const conclusion = await this.execute(spec, task, workspaceRoot);
      return {
        id: spec.id,
        ok: true,
        conclusion,
        durationMs: Date.now() - started,
        workspaceRoot
      };
    } catch (err) {
      return {
        id: spec.id,
        ok: false,
        conclusion: '',
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
        workspaceRoot
      };
    } finally {
      this.release();
    }
  }

  /** 并发跑一批子代理(受并发上限约束) */
  async runAll(specs: SubagentSpec[], task: string): Promise<SubagentResult[]> {
    return await Promise.all(specs.map((s) => this.run(s, task)));
  }

  /**
   * 把子代理那一跳的调度回执发成 router_usage 事件。
   *
   * 为什么必须发:子代理按分工走调度服务(`yueya/model/<id>`)⇒ 这一跳的钱
   * 进了调度账本。不发事件的话,界面既看不到花了多少、也看不到用了哪个模型。
   *
   * 会话 id 用**父会话**的:子代理是这一轮的一部分,归到同一个会话下。
   */
  private publishUsage(spec: SubagentSpec, info: RouteInfo): void {
    this.deps.bus.publish({
      kind: 'router_usage',
      sessionId: spec.sessionId ?? '',
      requestId: info.requestId,
      provider: info.provider,
      model: info.model,
      tier: info.tier,
      costUsd: info.costUsd,
      priced: info.priced,
      usageEstimated: info.usageEstimated,
      difficulty: info.difficulty,
      decisionSource: info.decisionSource,
      decisionModel: info.decisionModel,
      decisionPreferred: info.decisionPreferred,
      decisionReason: info.decisionReason,
      decisionConfidence: info.decisionConfidence,
      decisionLatencyMs: info.decisionLatencyMs,
      decisionWorkers: info.decisionWorkers,
      decisionWorkersReason: info.decisionWorkersReason,
      decisionParamsReason: info.decisionParamsReason
    });
  }

  /**
   * 执行一次工具调用:权限判定 → 审批 → 执行。
   *
   * 子代理必须和主 Agent 走同一道闸门 —— 否则"派个子代理"就等于
   * 绕开了 dangerous 档的逐次确认(父 Agent 只需过一次 ask 级审批)。
   * 子代理一律不继承 YOLO:ask 与 dangerous 都要逐次确认。
   */
  private async executeTool(
    spec: SubagentSpec,
    call: { id: string; name: string; input: unknown },
    args: Record<string, unknown>,
    workspaceRoot: string
  ): Promise<string> {
    const verdict = classify({
      toolId: call.name,
      args,
      declaredTiers: this.deps.tools.tiers()
    });

    let finalArgs = args;
    if (verdict.tier !== 'safe') {
      const decision = await this.deps.approvals.request({
        id: ApprovalManager.newId(),
        sessionId: 'subagent:' + spec.id,
        toolId: call.name,
        tier: verdict.tier,
        args,
        reason: verdict.reason,
        summary: summarizeToolCall(call.name, args),
        createdAt: Date.now()
      });
      if (decision.decision === 'reject') {
        return '用户拒绝执行此操作(' + call.name + '):' +
          (decision.reason ?? '未说明原因') + '。请改用其它方式。';
      }
      if (decision.decision === 'modify' && decision.args) finalArgs = decision.args;
    }

    const tool = this.deps.tools.get(call.name);
    if (!tool) return '未知工具:' + call.name;
    try {
      const r = await tool.execute(finalArgs, {
        workspaceRoot,
        outputLimit: PARAMS.toolOutputLimit
      });
      return r.ok ? r.output : ('[失败] ' + (r.error ?? '未知错误') + '\n' + r.output);
    } catch (err) {
      // 工具抛异常不能把整个子代理带崩:转成工具错误文本,让模型自己换路子
      return '[工具异常] ' + (err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * 拿适配器。
   *
   * 'yueya'(调度服务)**不一定注册过** —— 注册表里没有就现造一个:
   * 子代理按分工干活时走的就是调度服务(花费进账本、也受熔断管),
   * 不能假设它一定在注册表里。
   *
   * 凭据与端点从凭据里取(yueya / yueya:baseUrl);没配端点就用调度服务的默认地址。
   */
  private resolveAdapter(
    providerId: string,
    apiKey: string,
    model: string | undefined
  ): ProviderAdapter {
    if (providerId === 'yueya' && !this.deps.providers.has(providerId)) {
      return createYueyaAdapter({
        id: 'yueya',
        apiKey,
        baseUrl: this.deps.credentials?.get('yueya:baseUrl') ?? undefined
      });
    }
    return this.deps.providers.get(providerId, {
      id: providerId,
      apiKey,
      model
    });
  }

  private async execute(
    spec: SubagentSpec,
    task: string,
    workspaceRoot: string
  ): Promise<string> {
    const providerId = spec.provider ?? 'minimax';
    const apiKey = spec.apiKey ?? this.deps.credentials?.get(providerId) ?? '';
    const adapter = this.resolveAdapter(providerId, apiKey, spec.model);
    // UID:平台侧按用户对账的凭据 —— 与主链路那一轮是同一个。
    // 只有走调度服务的那一跳才带:别家上游不认这个东西,不该发出去。
    const uid = providerId === 'yueya' ? resolveUid(this.deps.settings) : '';
    const model = spec.model ?? 'MiniMax-M3.1-Flash';
    const maxIterations = spec.maxIterations ?? 12;

    const allowed = spec.allowedTools;
    const toolSpecs = this.deps.tools
      .list()
      .filter((t) => !allowed || allowed.includes(t.name))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));

    // 独立上下文:只有角色 + 这一件任务,不带父会话任何历史
    const messages: ChatMessage[] = [{ role: 'user', content: task }];
    let conclusion = '';

    for (let i = 0; i < maxIterations; i++) {
      let text = '';
      const calls: Array<{ id: string; name: string; input: unknown }> = [];

      for await (const ev of adapter.stream({
        model,
        system: spec.role,
        messages,
        maxTokens: 2048,
        tools: toolSpecs,
        // 任务 id:子代理这一跳与主链路同属一次任务 ——
        // 账本里要能按同一个 task id 查到一起。
        //
        // UID:平台侧按用户对账的凭据 —— 与主链路那一轮同一个。
        headers: providerId === 'yueya'
          ? {
            ...(spec.sessionId ? { 'x-yueya-task-id': spec.sessionId } : {}),
            ...(uid ? { [UID_HEADER]: uid } : {})
          }
          : undefined
      })) {
        if (ev.kind === 'text_delta') text += ev.text;
        else if (ev.kind === 'tool_call_end') {
          calls.push({ id: ev.id, name: ev.name, input: ev.input });
        } else if (ev.kind === 'route_info') {
          // 子代理这一跳的开销**要回到界面**。
          // 以前 route_info 在这里被直接丢掉:子代理的钱进了调度账本,
          // 界面却一条回执都收不到 —— 状态栏与本轮费用对不上账。
          this.publishUsage(spec, ev);
        } else if (ev.kind === 'error') {
          throw new Error(ev.message);
        }
      }

      // 只有工具调用、没说话的那一轮不该把已有结论清空
      if (text.trim()) conclusion = text.trim();
      if (calls.length === 0) break;

      for (const c of calls) {
        let output: string;
        if (allowed && !allowed.includes(c.name)) {
          output = '工具 ' + c.name + ' 不在本代理的授权范围内,已拒绝';
        } else {
          const tool = this.deps.tools.get(c.name);
          if (!tool) {
            output = '未知工具:' + c.name;
          } else {
            const args = (c.input && typeof c.input === 'object' ? c.input : {}) as Record<string, unknown>;
            output = await this.executeTool(spec, c, args, workspaceRoot);
          }
        }
        messages.push({
          role: 'assistant', content: '',
          toolName: c.name, toolInput: c.input, toolCallId: c.id
        });
        messages.push({
          role: 'tool', content: output,
          toolName: c.name, toolCallId: c.id
        });
      }
    }

    return conclusion;
  }
}
