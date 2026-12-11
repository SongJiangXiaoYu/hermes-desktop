import type { Tool } from '../types.js';
import type { SubagentRunner, SubagentSpec } from '../../agent/subagent.js';
import {
  findWorkerForJob,
  orchestrationStore,
  planMode,
  type OrchestrationStore
} from '../../agent/orchestration.js';
import { PINNED_MODEL_PREFIX } from '@hermes/router-core';

export interface SubagentToolDeps {
  subagents: SubagentRunner;
  /**
   * 每会话一份的编排仓库;不传用默认共享的那一份。
   */
  orchestration?: OrchestrationStore;
}

/**
 * 没匹配到分工时的说明。
 *
 * 降级要**如实告知** —— 用户得知道这一段活没有按编排指定的模型跑。
 */
const NO_PLAN_NOTE = '(这次没匹配到编排里的分工,按默认模型执行)';

/**
 * spawn_subagent:派一个子代理去独立完成子任务。
 * 子代理有独立上下文与工作区,只把最终结论带回来(规格 §3.6)。
 *
 * **带 job 时按编排里的分工选模型**:这一轮的总指挥在系统提示里看到了那张
 * 分工表,把 job 原样填进来,这里就照着分工走 —— 而且走的是调度服务,
 * 子代理的花费也进调度服务的账本、也受熔断管。
 */
export function createSubagentTool(deps: SubagentToolDeps): Tool {
  const store = deps.orchestration ?? orchestrationStore;
  return {
    name: 'spawn_subagent',
    description:
      '派一个子代理去独立完成一个子任务:它有独立上下文与独立工作区,只把最终结论带回来。' +
      '适合"调研一类问题"这种不需要你全程盯着的活。' +
      '要按分工派活就填 job(照抄系统提示里那张分工表的 job),它就会走分工指定的那个模型。',
    defaultTier: 'ask',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '子代理的名字' },
        role: { type: 'string', description: '子代理的角色与约束(会成为它的系统提示)' },
        task: { type: 'string', description: '要它完成的具体事情' },
        job: { type: 'string', description: '这次分工的名称(照抄编排里给的,系统提示里有)' },
        allowedTools: {
          type: 'array',
          items: { type: 'string' },
          description: '限定它能用的工具;不填表示继承全部'
        }
      },
      required: ['name', 'role', 'task']
    },
    async execute(args, ctx) {
      const name = String(args['name'] ?? '').trim();
      const role = String(args['role'] ?? '').trim();
      const task = String(args['task'] ?? '').trim();
      if (!name || !role || !task) {
        return { ok: false, output: '', error: 'name / role / task 都要填' };
      }
      const rawTools = args['allowedTools'];
      const allowedTools = Array.isArray(rawTools)
        ? rawTools.map((t) => String(t))
        : undefined;

      // 派活的严格口径:job 原样命中 + 模型非空。
      // ⚠ 不能用 readWorkers 那种宽松读来派活 —— 它不校验模型是否还在候选池里,
      //    照着它派活可能派出一个必然失败的子代理(见 findWorkerForJob 的注释)。
      const job = String(args['job'] ?? '').trim();
      const plan = ctx.sessionId ? store.get(ctx.sessionId) : null;
      const worker = findWorkerForJob(plan, job);

      // 串行编排:这一步的输入来自上游那一步的结论 —— **工具输出里要带一句**。
      //
      // 只有「编排确实是串行」且「这一步确实指了上游」时才说:
      // 并行/单模型没有依赖,凭空说一句依赖就是编的。
      const depNote =
        plan && planMode(plan) === 'serial' && worker && worker.dependsOn
          ? '这一步的输入来自 ' + worker.dependsOn + ' 的结论。'
          : '';

      const spec: SubagentSpec = {
        id: 'sa-' + Date.now().toString(36),
        name,
        role,
        allowedTools,
        // 父会话 id:子代理这一跳的开销与回执都归到这一轮(会话 + 任务)下面。
        sessionId: ctx.sessionId
      };
      if (worker) {
        // 用分工里的模型时**走调度服务**:provider=yueya、model=yueya/model/<id>。
        // 不绕开调度服务直连上游 —— 绕开的话子代理的花费不进账本、也不受熔断管。
        spec.provider = 'yueya';
        spec.model = PINNED_MODEL_PREFIX + worker.model;
      }
      // 没命中(没传 job / job 对不上 / 没有编排)→ 沿用今天的行为:
      // provider 默认 'minimax'、model 默认 'MiniMax-M3.1-Flash'(由子代理运行器兜底)。

      const result = await deps.subagents.run(spec, task);

      // 输出的抬头:先说清这一步的依赖(串行才有),再说清有没有匹配到分工。
      const head: string[] = [];
      if (depNote) head.push(depNote);
      if (!worker) head.push(NO_PLAN_NOTE);
      const prefix = head.length ? head.join('\n') + '\n' : '';

      if (!result.ok) {
        return {
          ok: false,
          output: '',
          error:
            (worker ? '' : NO_PLAN_NOTE + ' ') +
            (depNote ? depNote + ' ' : '') +
            (result.error ?? '子代理执行失败')
        };
      }
      const conclusion = result.conclusion || '(子代理没有给出结论)';
      return {
        ok: true,
        output: prefix + conclusion
      };
    }
  };
}
