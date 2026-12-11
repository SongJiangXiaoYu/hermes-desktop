import type { DatabaseSync } from 'node:sqlite';
import type { EventBus } from '../server/events.js';
import type { ProviderRegistry, ProviderConfig } from '../providers/registry.js';
import type { ChatMessage } from '../providers/types.js';
import type { ToolRegistry } from '../tools/registry.js';
import { ApprovalManager } from './approvals.js';
import { summarizeToolCall } from './approval-summary.js';
import { classify, type TierVerdict, type PermissionLevel } from '../sandbox/tiers.js';
import type { ApprovalDecision } from './approvals.js';
import { PARAMS } from '../config/params.js';
import { appendMessage } from '../db/database.js';
import { readNotes } from '../memory/notes.js';
import { searchFacts } from '../memory/store.js';
import { buildMemoryInjection } from '../memory/injection.js';
import { evaluateTrigger, type TaskToolCall } from '../skills/trigger.js';
import { generateSkillDraft } from '../skills/generator.js';
import { maybeAutoRemember } from '../memory/auto-memory.js';
import { verifyViaRouter, type VerificationOutcome } from './verify.js';
import { reviewOutput, safetyBlockMessage, safetyWarnMessage } from './safety.js';
import { orchestrateViaRouter } from './orchestrate.js';
import { isPinnedFailureStuckThisRound, pinnedFailureText } from './pinned-failure.js';
import {
  formatFallbackPlanBlock,
  formatPlanBlock,
  orchestrationStore,
  planMode,
  type OrchestrationPlan,
  type OrchestrationStore
} from './orchestration.js';
import {
  PINNED_MODEL_PREFIX,
  UID_HEADER,
  classifyDifficulty,
  extractFeatures,
  formatValidationIssues,
  parseRole,
  shouldVerify,
  validateChatRequest,
  type RoleAssignment
} from '@hermes/router-core';
import { REDO_STARTED_MARKER } from '@hermes/shared';
import { buildSkillInjection } from '../skills/injection.js';
import { listSkills, saveSkill, searchSkills, recordSkillHit } from '../skills/store.js';
import type { FileCredentialStore } from '../credentials/store.js';
import { resolveUid, type SettingsStore } from '../config/settings.js';
import { auxConfig, makeTitle, summarizeDropped, type AuxDeps } from './auxiliary.js';
import { resolve } from 'node:path';

/**
 * provider 配置里没写模型时用的那一个。
 *
 * 只此一处:执行那一跳、备用那一跳、给用户看的模型名,都要是同一个 ——
 * 三处各写一份,迟早有一处显示的模型名跟实际跑的不一样。
 */
const DEFAULT_MODEL = 'MiniMax-M3.1-Flash';

/**
 * @ 引用说明(只有用户真的用了 @ 才注入)。
 *
 * 界面上插进消息的是「@相对路径」或「@技能:名字」——
 * 不说清楚的话,模型会把它们当成普通文本。
 */
const MENTION_HINT = [
  '## 用户用 @ 引用了东西',
  '- @相对路径:工作区里的文件或文件夹。需要时用 read_file / list_dir 读它,别猜内容。',
  '- @技能:名字:用户点名要按这个技能做事 —— 用 search_skills 找到它并照着做。'
].join('\n');

export interface AgentDeps {
  db: DatabaseSync;
  bus: EventBus;
  providers: ProviderRegistry;
  tools: ToolRegistry;
  approvals: ApprovalManager;
  /** 工作区根目录,所有工具的路径操作都限制在其内 */
  workspaceRoot: string;
  /** 长期笔记目录(MEMORY.md / USER.md) */
  notesDir: string;
  /** 技能目录(SKILL.md 文件) */
  skillsDir: string;
  /** 凭据(辅助模型要用它的 Key) */
  credentials?: FileCredentialStore;
  /** 应用级设置(辅助模型配在哪) */
  settings?: SettingsStore;
  /**
   * 每会话一份的编排仓库。
   *
   * 编排是这一轮的总指挥与分工表:跑这一轮之前写进去,派子代理时按 job 取模型,
   * 跑完清掉。不传就用默认共享的那一份。
   */
  orchestration?: OrchestrationStore;
}

/** 网关来源的运行上下文(§6.6 审批路由) */
export interface GatewayContext {
  platform: string;
  chatId: string;
  userId: string;
  /** 是否开启远程审批(默认关) */
  remoteApproval: boolean;
  /** 允许远程批准的平台用户 id 白名单 */
  allowlist: string[];
}

/** 网关侧远程审批处理器(由 GatewayManager 提供) */
export type GatewayApprovalHandler = (input: {
  approvalId: string;
  toolId: string;
  tier: string;
  summary: string;
  reason: string;
  platform: string;
  chatId: string;
  userId: string;
}) => Promise<boolean>;

export interface RunOptions {
  sessionId: string;
  /** 主 provider 配置 */
  primary: ProviderConfig;
  /** 备用 provider 配置(熔断时切换) */
  fallback?: ProviderConfig;
  system?: string;
  maxTokens?: number;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  signal?: AbortSignal;
  /** 会话级 YOLO:只放行 ask 档,dangerous 仍需逐次确认 */
  yolo?: boolean;
  /** 会话级权限级别:主动询问 / 智能授权 / 始终授权(缺省退回 yolo/智能授权) */
  permission?: PermissionLevel;
  /** 是否允许自动生成技能(M4)。默认开启 */
  autoSkills?: boolean;
  /** 是否允许自动记忆沉淀(自进化)。默认开启 */
  autoMemory?: boolean;
  /** 来源是网关时带上,审批走网关路由 */
  gatewayContext?: GatewayContext;
  maxIterations?: number;
}

/** 单个 provider 的熔断状态 */
interface BreakerState {
  failures: number;
  openUntil: number;
}

interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

/**
 * 跑完一个 provider 的结果。
 *
 * 重做时要**原样再跑一遍**这条路径,所以它得是完整的一份:
 * 答案、工具调用、轨迹、失败原因一个都不能少。
 */
interface ProviderAttempt {
  /** 这一跳跑出来的回答全文 */
  answerText: string;
  /** 这一跳失败了吗 */
  failed: boolean;
  /** 撞到迭代上限了吗 */
  hitIterationLimit: boolean;
  /** 这一跳的工具调用 */
  taskCalls: TaskToolCall[];
  /** 这一跳的工具轨迹 */
  transcript: string[];
  /** 失败原因(失败时非空) */
  error: string;
  /**
   * 这一跳失败的**稳定错误码**(服务端给的;唯一真源在 @hermes/router-core 的 error-codes)。
   *
   * 拿不到就是空串 —— 不猜。界面靠它显示该显示的话。
   */
  errorCode?: string;
  /** 用户中止了 */
  aborted: boolean;
  /** 这一跳是不是「钉住的那一跳」 */
  pinnedAttempt: boolean;
  /** 钉住的那一跳是不是本轮内不会变好 */
  pinnedFailureStuck: boolean;
  /** 这一跳走的是哪个 provider(配置 id) */
  providerId: string;
  /** 这一跳请求的模型(可能是角色形式 yueya/auto,也可能是钉住形式) */
  model: string;
  /**
   * 这一跳用的端点(baseUrl)。
   *
   * **换适配器时必须带上它**:provider 注册表按 id+apiKey+baseUrl+model 缓存实例,
   * 少传 baseUrl 就会拿一个新的适配器去打**默认端点** ——
   * 用户配的自定义端点(测试里的假上游也是)会被悄悄丢掉。
   */
  baseUrl?: string;
  /**
   * 调度服务**实际用的那个模型 id**(走调度服务时才有)。
   *
   * 空串 = 这一跳没走调度服务,或者调度服务没回元数据行。
   * 它的用处:后台的活(技能自生成)可以**钉住这个模型**再发一次 ——
   * 钉住形式不发决策跳,拿它去发就不会多出一次决策调用(见 skillGenTarget)。
   */
  routeModel: string;
}

/**
 * 一轮验收的结果(验收事件要发的内容都在这里)。
 *
 * **凡是跑出了答案的轮次都有一条** —— 连「这一轮不需要验」也有一条:
 * 不发的话,状态栏会留着上一轮的「验收通过」。
 *
 * ⚠ **有两条路跑不出结论**:第一跳就被用户中止、所有 provider 都失败。
 * 那两种轮次压根没有答案可验 —— 但**照样要发一条 known=false 的事件**
 * (见 publishNoVerification):不发的话,状态栏会留着上一轮的验收结论,
 * 那是拿上一轮的结论冒充这一轮的。
 * 但那条事件**不能**一律报成「不需要验」—— 门控命中了就是要验,
 * 说成「本来就不用验」是把故障说成「没这个需求」。needed 用同一个判据算。
 */
interface VerificationResult {
  /** 最终交付的答案(重做失败时是答案 A) */
  attempt: ProviderAttempt;
  /** 最终结论(没验成时 known=false,reason 是原因) */
  outcome: VerificationOutcome;
  /** 这一轮该不该验(false = 本来就不需要) */
  needed: boolean;
  /** 重做到哪一步了:none=没重做 / done=重做过了 / failed=试过但失败 */
  redoState: 'none' | 'done' | 'failed';
  /** 触发重做的那几条意见 */
  firstIssues: string[];
  /** 本轮所有验收调用之和(费用口径见 events.ts) */
  totalCostUsd: number;
  /**
   * 本轮**每一次**验收调用的价都核对过官网没有。
   *
   * false → 总额显示「未定价」。显示成 0 元等于告诉用户「这次是免费的」——
   * 没核对过价钱的模型不能这么说。
   */
  priced: boolean;
  /** 用户中止了重做(这一轮要以 aborted 收尾) */
  aborted: boolean;
}

/**
 * 验收不通过时给模型的重做反馈。
 *
 * 语气与内容都要对:
 *   - 说清是「上一版没通过自动验收」(不是「你错了」);
 *   - 一条一条列出来(模型要能逐条对上);
 *   - 明确不要复述上一版(否则用户会看到两遍同样的答案)。
 */
export function buildRedoFeedback(issues: string[]): string {
  const lines = ['[上一版回答没通过自动验收,请按下面几点重做]'];
  issues.forEach((it, i) => { lines.push((i + 1) + '. ' + it); });
  lines.push('');
  lines.push('重做时请直接给出改好的完整回答,不要复述上一版。');
  return lines.join('\n');
}

export class AgentRunner {
  private readonly breakers = new Map<string, BreakerState>();
  /** 已经起过标题的会话(只起一次) */
  private readonly titledSessions = new Set<string>();
  /**
   * 每个会话**最近一份**编排。
   *
   * 里面的难度是**调度服务在编排响应里自己判的那个值** —— 供展示与日志参考。
   * ⚠ **它不是验收门控的判据**:门控用**本地**难度
   *   (extractFeatures + classifyDifficulty,与路由器同一份代码,见 runRound)。
   *
   * ⚠ **不许留过期的值**:上一轮的编排留在这里,下一轮就可能读到上一轮的编排 ——
   *   界面会把上一轮的分工挂在本轮上。所以门控没命中 / 没拿到编排时
   *   都要清掉它(见 forgetPlan)。
   */
  private readonly lastPlans = new Map<string, OrchestrationPlan>();
  private gatewayApproval?: GatewayApprovalHandler;
  /** 每个会话正在跑的那一轮的 AbortController(供"停止生成"用) */
  private readonly activeRuns = new Map<string, AbortController>();
  /** 最近一轮的用户原话(技能生成的素材) */

  constructor(private readonly deps: AgentDeps) {}

  /** 停止某个会话正在运行的一轮(供"停止生成"按钮调用)。没有正在跑的轮次则返回 false。 */
  cancel(sessionId: string): boolean {
    const ctrl = this.activeRuns.get(sessionId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /** 注入网关侧远程审批处理器(M6) */
  setGatewayApproval(handler: GatewayApprovalHandler): void {
    this.gatewayApproval = handler;
  }

  /**
   * 跑一轮对话:读历史 → 调 provider → 流式推送事件 → 落库。
   *
   * 工具闭环(规格 §3.2 ReAct 骨架):
   *   模型发起 tool_calls → 权限判定 → 审批(ask/dangerous) → 执行
   *   → 结果回填 → 继续下一轮,直到模型不再要工具。
   */
  /**
   * 会话级串行化。
   *
   * 同一会话同时跑两轮会让历史交错(两个提问挤一起、两个回答挤一起),
   * 事件也没有 run 标识,界面会把两个回复粘进同一个气泡。
   * 这里让同一会话的请求排队,而不是并发跑。
   */
  private readonly sessionLocks = new Map<string, Promise<void>>();

  private async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => mine);
    this.sessionLocks.set(sessionId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === chained) this.sessionLocks.delete(sessionId);
    }
  }

  async run(opts: RunOptions): Promise<void> {
    // 每轮挂一个 AbortController:cancel(sessionId) 能中断正在进行的模型调用/工具执行。
    // 与外部传入的 signal 合并 —— 外部 signal 也要能中断。
    const ctrl = new AbortController();
    this.activeRuns.set(opts.sessionId, ctrl);
    const merged = opts.signal
      ? AbortSignal.any([opts.signal, ctrl.signal])
      : ctrl.signal;
    try {
      await this.withSessionLock(opts.sessionId, () => this.runLocked({ ...opts, signal: merged }));
    } finally {
      if (this.activeRuns.get(opts.sessionId) === ctrl) {
        this.activeRuns.delete(opts.sessionId);
      }
    }
  }

  private async runLocked(opts: RunOptions): Promise<void> {
    try {
      await this.runRound(opts);
    } finally {
      // 这一轮跑完(跑成了、跑挂了、被中止了)就把编排清掉 ——
      // 编排只对这一轮有效:留着会让下一轮派活时捡到过期的分工。
      this.orchestration.clear(opts.sessionId);
    }
  }

  /**
   * 编排仓库(没传就用默认共享的那一份)。
   */
  private get orchestration(): OrchestrationStore {
    return this.deps.orchestration ?? orchestrationStore;
  }

  /**
   * 最近一轮的编排(展示与日志用);这一轮没有就是 null。
   */
  lastOrchestration(sessionId: string): OrchestrationPlan | null {
    return this.lastPlans.get(sessionId) ?? null;
  }

  /**
   * 把这个会话的编排状态清掉(仓库 + runner 手里的那份)。
   *
   * 编排与难度**只对当前这一轮有效** —— 留着过期的值,下一轮就会拿它
   * 当成本轮的难度,门控跟着上一轮走。
   */
  private forgetPlan(sessionId: string): void {
    this.orchestration.clear(sessionId);
    this.lastPlans.delete(sessionId);
  }

  /**
   * 跑一轮对话(真正的实现)。
   *
   * 编排要在**构造 system 之前**就要好 —— 它要拼进给总指挥的系统提示里。
   */
  private async runRound(opts: RunOptions): Promise<void> {
    const sessionId = opts.sessionId;
    const db = this.deps.db;
    const bus = this.deps.bus;

    const history = this.loadHistory(sessionId);
    const userText = [...history].reverse().find((m) => m.role === 'user')?.content ?? '';

    // 上下文压缩:超阈值时把最早轮次摘要成一条 summary 消息
    const { messages, compressed } = await this.compressIfNeeded(sessionId, history);
    if (compressed > 0) {
      bus.publish({
        kind: 'text_delta',
        sessionId,
        delta: '\n[上下文压缩] 已把最早的 ' + compressed + ' 轮对话摘要成一条记忆。\n'
      });
    }

    // ── 这一轮要不要编排?要不要验收? ────────────────────────────────
    //
    // 门控用 router-core 已有的纯函数(与路由器**同一份代码**,Core 不另抄一份判据):
    //   难度   = extractFeatures(messages) + classifyDifficulty(features)
    //   长任务 = 最后一条用户消息的字符数 ≥ LONG_TASK_CHARS
    //   门槛   = 与 shouldVerify 同口径(难任务 / 长任务要,简单的短问答不要)
    //
    // ⚠ **三处难度,两个角色,别混**:
    //   · **本地难度**(上面这个)—— 门控的判据:这一轮要不要编排/要不要验收;
    //   · **编排响应里的难度** —— 调度服务在 /v1/orchestrate 里自己判的,
    //     供界面与日志参考(主请求钉住模型之后,元数据行里的难度是空串);
    //   · **元数据行里的难度** —— 执行那一跳自己那一跳的决策结论(钉住形式是空串)。
    //   门控**只看本地那个**;编排那个不参与门控。
    //
    // **一次判定,两个用途**:编排与验收用同一把尺子(难任务 / 长任务才花那份钱)。
    //
    // 难度**只看本轮**:上一轮留下的编排/难度不许漏进这一轮 —— 门控没命中时
    // 本轮的编排状态要清干净(见 maybeOrchestrate),否则会读到上一轮的难度。
    //
    // 注:本地难度下 easy 必然短(classifyDifficulty 的 easy 要 msgLen < 200),
    // 所以「easy 但很长」在这条链路上走不到;taskChars 是策略层的兜底判据,
    // 不影响结论。**不改 classifyDifficulty** —— 那是路由器与客户端共用的判据,
    // 改它会动到路由器的选型。
    const features = extractFeatures(messages);
    const difficulty = classifyDifficulty(features);
    const worth = shouldVerify({ difficulty, taskChars: features.msgLen });
    const plan = await this.maybeOrchestrate(sessionId, messages, opts, worth);
    // 编排块拼进 system:总指挥得看见这张分工表,才知道能派什么活。
    //
    // 这里是 let:钉住那一跳失败、决定退回自动选型时,这一块要**改写成如实的话**
    // (原来那句「总指挥:用 <模型 id> 统筹全局」在退回之后就是假话)。
    let planBlock = plan ? formatPlanBlock(plan) : '';

    const providers = this.providerList(opts, plan);
    let lastError = '';
    /** 最后一跳的错误码(服务端给的;没有就是空串) */
    let lastErrorCode = '';

    // 索引循环(不是 for...of):钉住那一跳**确定性**失败、要退回自动选型时,
    // 要往这个列表里**追加**一个落点 —— for...of 在这种场景下太隐蔽。
    for (let pi = 0; pi < providers.length; pi++) {
      const cfg = providers[pi]!;

      // 熔断:这一跳被跳过 —— **要说出来**。
      // 静默跳过 = 用户只看到下一个 provider 的答案,不知道这一跳被丢了。
      if (this.isOpen(cfg.id)) {
        lastError = 'provider ' + cfg.id + ' 处于熔断状态';
        bus.publish({
          kind: 'warning',
          sessionId,
          message: 'provider ' + cfg.id + ' 处于熔断状态,这一跳被跳过'
        });
        continue;
      }

      const attempt = await this.attemptProvider(cfg, {
        sessionId,
        opts,
        messages,
        planBlock,
        userText,
        pinnedModel: plan ? PINNED_MODEL_PREFIX + plan.commander : null
      });

      // 用户点了「停止」:不算失败,安静地结束这一轮
      if (attempt.aborted) {
        // 这一轮压根没跑出答案 → 没有验收结论。
        // 但**要发那条「没结论」的事件**:不发,状态栏会继续挂着**上一轮**的
        // 「验收通过」/「N 条待确认」—— 那是拿上一轮的结论冒充这一轮的。
        this.publishNoVerification(sessionId, worth, '这一轮被中止,没有跑出答案');
        bus.publish({ kind: 'done', sessionId, reason: 'aborted' });
        return;
      }
      lastError = attempt.error;
      lastErrorCode = attempt.errorCode ?? '';

      if (attempt.failed) {
        // 这一跳失败 → **说清下一跳落在哪**(不静默换模型)。
        //
        // 落点按实际来:下一跳是用户配的备用就说备用、是自动选型就说自动选型。
        // 「备用也失败 → auto 接上」这一段以前一声不吭:上一跳说了改用备用,
        // 备用挂了之后悄悄换成自动选型,用户完全不知道。
        //
        // 钉住那一跳失败 → 按**实际落点**继续。
        //
        // ⚠ **两类失败用同一套策略**:确定性失败(模型没了/没密钥/在冷却)与
        //   非确定性失败(500/超时/401)落到同一处 —— 下一跳是谁就说是谁。
        //   以前是两套相反的策略(一个退回自动选型、一个直接失败),而后者那句
        //   「本轮没有可用的下一跳」是**假话**:用户其实配了备用,只是备用
        //   也是调度服务,被丢弃了。
        //
        // 退回自动选型会**多发一次决策跳**(角色形式本身就要先问一次 AI)——
        // 那是失败路径上的代价,不是常态(见规格 §23.4)。
        const auto = attempt.pinnedAttempt && plan ? this.autoFallbackConfig(opts) : null;
        const landing = this.nextLanding(providers, pi, opts, auto !== null);
        if (attempt.pinnedAttempt && plan) {
          // 先发一条人话 warning(模型 id + 具体原因 + 改用什么),**再**换路 ——
          // 没有那条 warning,就不许换(绝不静默换模型)。
          bus.publish({
            kind: 'warning',
            sessionId,
            message: this.pinnedFallbackNotice(plan, attempt.error, landing)
          });
          // 换路时,系统提示里那句「总指挥:用 <模型 id> 统筹全局」必须改成如实的话
          if (landing) {
            planBlock = formatFallbackPlanBlock(
              plan, pinnedFailureText(attempt.error), landing.block
            );
          }
          // auto 仍然留在末尾当兜底:备用也不可用时,还有最后一条路。
          if (auto) providers.push(auto);
        } else if (landing) {
          // 别的失败(备用也不可用、auto 顶上等):同样要说清下一跳是谁。
          bus.publish({ kind: 'warning', sessionId, message: landing.notice });
        }
        continue; // 切备用 provider
      }

      this.recordSuccess(cfg.id);

      // ── 答案验收(门控命中才做)+ 不通过时自动重做一次 ────────────────
      //
      // 三条纪律:
      //   ① 没验成(known=false)≠ 不通过(passed=false)—— 没验成**不重做**;
      //   ② issues 是「待确认」,不是「回答错了」;
      //   ③ 验收自己也要记账(它是一次真实的上游调用,费用在事件里)。
      //
      // 门控没命中的轮次**不验**:简单的一问一答最不划算。
      // 门控命中才**等**验收结论(要重做就得先有结论)—— 这一轮的 done 会晚一点。
      const verified = await this.verifyAndRedo(sessionId, cfg, {
        opts,
        messages,
        planBlock,
        userText,
        pinnedModel: plan ? PINNED_MODEL_PREFIX + plan.commander : null,
        attempt,
        worth
      });
      const final = verified.attempt;

      // 技能自生成(规格 §3.5.1):成功 + 非平凡 + 未被记录 才写
      //
      // **不 await**:它是后台的活,用户早就拿到答案了 ——
      // 把它挡在 verification / done 事件前面,界面就会一直显示「生成中」。
      if (opts.autoSkills !== false) {
        void this.maybeGenerateSkill(sessionId, opts, plan, final, userText).catch(() => {
          /* 技能生成失败不影响主流程 */
        });
      }

      // 自动记忆沉淀(自进化):从本轮对话提炼长期事实,去重后写库。
      // 用辅助模型,没配就跳过;失败不影响主对话。
      if (this.deps.credentials && this.deps.settings && final.answerText.trim()) {
        void maybeAutoRemember({
          db,
          aux: {
            providers: this.deps.providers,
            credentials: this.deps.credentials,
            settings: this.deps.settings
          },
          userText,
          assistantText: final.answerText,
          enabled: opts.autoMemory !== false
        }).catch(() => { /* 自动记忆是锦上添花,失败静默 */ });
      }

      // 验收结论:**一条**事件(最终结论 + 该不该验 + 重做到哪一步 + 触发重做的意见)。
      {
        const v = verified.outcome;
        bus.publish({
          kind: 'verification',
          sessionId,
          known: v.known,
          needed: verified.needed,
          passed: v.passed,
          issues: v.issues,
          summary: v.summary,
          reason: v.reason,
          model: v.model,
          costUsd: v.costUsd,
          totalCostUsd: verified.totalCostUsd,
          // 计价口径:本轮**每一次**验收调用的价都核对过官网,总额才算数。
          priced: verified.priced,
          redoState: verified.redoState,
          firstIssues: verified.firstIssues
        });
      }

      // ── 输出安全审核(Core 层的这个节点)────────────────────────────
      //
      // 它问的是「**这段内容能不能给用户看**」——
      // 与答案验收(问「答得对不对」)是两件事,不能互相冒充。
      //
      // ⚠ **这是产出之后的判定,不是拦在发出之前**:
      //   文本是**流式**给用户的 —— 回答还没跑完,字符就已经在屏幕上了。
      //   本地规则检查跑在**完整答案成形之后**,它**拦不住已经流出去的内容**。
      //   所以 block 的含义是「**这一轮以错误收尾**」(发一条 error 事件说清原因),
      //   不是「这段内容没让用户看见」。
      //   真要做到「拦在发出之前」,得靠增量过滤或**平台侧的模型审核** ——
      //   流程图里「输出安全审核」这个能力放在有内容审核能力的平台侧本来更合适
      //   (那边才有 Key 托管与审核模型)。本轮按 Core 层现在能做的做。
      //
      // ⚠ 它是**本地规则检查**,不是内容合规判定:查的是空回答 / 超长 / 疑似凭据。
      //
      // 设置项关掉 → 不检查、**不发事件**(别在关掉后还显示「通过」)。
      if (this.outputSafetyEnabled()) {
        const verdict = reviewOutput(final.answerText);
        bus.publish({
          kind: 'output_safety',
          sessionId,
          level: verdict.level,
          checkedBy: verdict.checkedBy,
          reasons: verdict.reasons,
          // 本次检查**实际生效**的长度上限:界面要靠它说得出「超过多少算超长」。
          // 界面自己写死一个数字,就是在报一个没核对过的数。
          maxChars: verdict.maxChars
        });
        if (verdict.level === 'warn') {
          // 提醒**不是拦截**:内容照常给出,要不要处理由用户自己决定。
          bus.publish({
            kind: 'warning',
            sessionId,
            message: safetyWarnMessage(verdict)
          });
        }
        if (verdict.level === 'block') {
          // 这一轮**以错误收尾**:不发 done(与「所有 provider 都失败」那条路一样)。
          // 如实说清「拦不住已经流出去的内容」——说成「您没看到」就是撒谎。
          bus.publish({ kind: 'error', sessionId, message: safetyBlockMessage(verdict) });
          return;
        }
      }

      bus.publish({
        kind: 'done',
        sessionId,
        // 重做被用户中止 → 这一轮是「被中止」,不是「完成」。
        reason: verified.aborted
          ? 'aborted'
          : (final.hitIterationLimit ? 'max_iterations' : 'completed')
      });
      return;
    }

    // 所有 provider 都失败 → 这一轮没跑出答案 → 没有验收结论。
    // 同样**要发那条「没结论」的事件**(理由见 publishNoVerification)。
    this.publishNoVerification(sessionId, worth, '所有 provider 都失败,没有跑出答案');
    bus.publish({
      kind: 'error',
      sessionId,
      message: lastError || '所有 provider 均不可用',
      // 错误码:界面靠它显示该显示的话;没有就是没有(不猜)。
      ...(lastErrorCode ? { code: lastErrorCode } : {})
    });
  }

  /**
   * 跑一个 provider 的完整 agent 循环(工具闭环、重试、落库、事件顺序都在里面)。
   *
   * 从 runRound 里抽出来的:验收不通过时要**原样再跑一遍**这条路径 ——
   * 同一个 provider、同一个模型、同一份编排(重做不换更强的模型:
   * 换模型是「升级」角色的事,不在这一轮)。
   *
   * 抽出来的唯一理由:**别把两遍跑的逻辑写成两份** —— 写成两份,第二遍
   * 迟早漏掉工具闭环或落库。
   */
  private async attemptProvider(
    cfg: ProviderConfig,
    ctx: {
      sessionId: string;
      opts: RunOptions;
      messages: ChatMessage[];
      /** 拼进系统提示的编排块 */
      planBlock: string;
      /** 这一轮用户说的话(验收的需求 / 起标题的素材) */
      userText: string;
      /** 钉住模型 id(这一跳是不是「钉住的那一跳」就看它) */
      pinnedModel: string | null;
      /** 重做时带的验收反馈(**不进会话历史**) */
      extraFeedback?: string;
      /** 重做时带上的**上一版回答**(进上下文,也不进会话历史) */
      previousAnswer?: string;
    }
  ): Promise<ProviderAttempt> {
    const sessionId = ctx.sessionId;
    const opts = ctx.opts;
    const bus = this.deps.bus;
    const db = this.deps.db;
    const maxTokens = opts.maxTokens ?? 4096;
    const maxIterations = opts.maxIterations ?? PARAMS.maxIterations;

    const adapter = this.deps.providers.get(cfg.id, cfg);
    const model = cfg.model ?? DEFAULT_MODEL;
    const toolSpecs = this.deps.tools.specs();
    // UID:平台侧按用户对账的凭据。走调度服务的那一跳都带它(见 resolveUid)。
    // 别家上游不带 —— 那不是调度服务要认的东西,不该发出去。
    const uid = cfg.id === 'yueya' ? resolveUid(this.deps.settings) : '';

    /** 这一跳是不是「钉住的那一跳」(编排指定了总指挥模型的那一跳) */
    const pinnedAttempt = ctx.pinnedModel !== null && model === ctx.pinnedModel;
    /**
     * 钉住的那一跳是不是**本轮内不会变好**(重试也不会变好)。
     * 见 isPinnedFailureStuckThisRound 的说明。
     */
    let pinnedFailureStuck = false;

    let working: ChatMessage[] = ctx.messages.slice();
    // 重做时把**上一版回答**作为上一条 assistant 消息带进来:
    // 模型得看见上一版说了什么,「按这几点改好」「不要复述上一版」才成立 ——
    // 看不见就只是盲答一次,B 可能和 A 几乎一样。
    // **不写进 DB**(上一版照常落过库了)—— 只是让这一跳看得到。
    if (ctx.previousAnswer) {
      working = working.concat([{ role: 'assistant', content: ctx.previousAnswer }]);
    }
    // 重做反馈**只进这一次调用**,不进会话历史(它是系统生成的,不是用户说的话)。
    if (ctx.extraFeedback) {
      working = working.concat([{ role: 'user', content: ctx.extraFeedback }]);
    }
    let failed = false;
    let hitIterationLimit = false;
    let aborted = false;
    let error = '';
    /** 这一跳失败的错误码(服务端给的;没有就是空串) */
    let errorCode = '';
    const taskCalls: TaskToolCall[] = [];
    const transcript: string[] = [];
    /** 本轮助手回复全文(自动记忆沉淀用) */
    let answerText = '';
    /** 调度服务实际用的那个模型 id(走调度服务时才有) */
    let routeModel = '';

    for (let iteration = 0; iteration < maxIterations; iteration++) {
      let text = '';
      let reasoning = '';
      const toolCalls: ToolCall[] = [];
      // 本次模型调用的重试次数(同一轮内重试,不消耗迭代次数)
      let attempt = 0;

      // 每轮请求前注入三层记忆(规格 §3.4.1)+ 可复用技能(规格 §3.5.2)
      const injection = this.buildInjection(sessionId, working);
      const skillBlock = this.buildSkillBlock(sessionId, injection.query);
      // mention 提示看的是**用户那一条**消息:重做时 working 末尾多了一条
      // 系统生成的反馈,拿它判断就把用户原本的 @ 引用丢了。
      const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const mentionHint = lastUser.includes('@') ? MENTION_HINT : '';
      const system = [opts.system, ctx.planBlock, injection.systemBlock, skillBlock, mentionHint]
        .filter(Boolean).join('\n\n');

      // ── 输入审核 · 参数校验(本地预检)──────────────────────────────
      //
      // 走调度服务的那一跳,**发出去之前**先把请求体过一遍
      // (router-core 的 validateChatRequest —— 同一个函数,不是抄一份)。
      //
      // **这是优化,不是权威**:本地没有模型表,查不了「这个模型 id 在不在表里」;
      // 权威永远是调度服务那一份(它会回 400)。但形状问题在本地就能拦下来 ——
      // 省一次往返,也让用户立刻知道改哪儿。
      //
      // 合成的那份 body 用的是**线上字段名**(reasoning_effort,不是 effort)——
      // 预检必须与线上那一跳是同一个形状:用一个人造的字段名,预检检查的就是
      // 一个线上压根不存在的字段(校验器读不到,那一项恒为 undefined)。
      //
      // 只对走调度服务的那一跳做:别家上游的模型名是它自己的(如 MiniMax-M3.1-Flash),
      // 用调度服务那套「角色形式」去判它,会把好端端的请求判成不合法。
      if (cfg.id === 'yueya') {
        const checked = validateChatRequest({
          model,
          messages: working,
          max_tokens: maxTokens,
          // 线上字段名:reasoning_effort(校验器读的就是它)
          reasoning_effort: opts.effort,
          stream: true,
          tools: toolSpecs
        });
        if (!checked.ok) {
          // **不发请求**:这一次调用压根没发出去 —— 如实说,别装作发过。
          //
          // 不记熔断失败:这不是上游挂了,是请求本身不合法 ——
          // 记进去会把那家上游踢出候选池,那是**冤**。
          error = '请求参数有问题,这一跳没有发出去 —— ' +
            formatValidationIssues(checked.errors);
          bus.publish({ kind: 'warning', sessionId, message: error });
          failed = true;
          break;
        }
      }

      // 模型调用:429/5xx 在同一轮内退避重试(规格 §6.2)
      for (;;) {
      try {
        // 每次尝试都带自己的超时:一次卡死的上游请求不能把整轮拖死
        const timeout = AbortSignal.timeout(this.requestTimeoutMs());
        const attemptSignal = opts.signal
          ? AbortSignal.any([opts.signal, timeout])
          : timeout;
        for await (const ev of adapter.stream({
          model,
          system,
          messages: working,
          maxTokens,
          effort: opts.effort,
          tools: toolSpecs,
          signal: attemptSignal,
          // 任务 id:这一跳与编排那一跳、验收那一跳**同一个** id ——
          // 同一轮的钱要能在账本里按任务查到一起(拆成两个 task_id 就查不全)。
          //
          // UID:同一轮带的是**同一个** UID —— 平台侧要能按用户把这一轮的钱查到一起。
          headers: cfg.id === 'yueya'
            ? {
              'x-yueya-task-id': sessionId,
              ...(uid ? { [UID_HEADER]: uid } : {})
            }
            : undefined
        })) {
          if (ev.kind === 'text_delta') {
            text += ev.text;
            bus.publish({ kind: 'text_delta', sessionId, delta: ev.text });
          } else if (ev.kind === 'reasoning_delta') {
            reasoning += ev.text;
            bus.publish({ kind: 'reasoning_delta', sessionId, delta: ev.text });
          } else if (ev.kind === 'tool_call_start') {
            bus.publish({ kind: 'tool_call_start', sessionId, callId: ev.id, name: ev.name });
          } else if (ev.kind === 'tool_call_end') {
            toolCalls.push({ id: ev.id, name: ev.name, input: ev.input });
          } else if (ev.kind === 'usage') {
            bus.publish({
              kind: 'usage', sessionId,
              inputTokens: ev.inputTokens, outputTokens: ev.outputTokens
            });
          } else if (ev.kind === 'route_info') {
            // 调度服务**实际用的那个模型**:后台的活(技能自生成)可以钉住它再发一次,
            // 钉住形式不发决策跳(见 skillGenTarget)。
            routeModel = ev.model;
            bus.publish({
              kind: 'router_usage', sessionId,
              requestId: ev.requestId, provider: ev.provider, model: ev.model,
              tier: ev.tier, costUsd: ev.costUsd,
              priced: ev.priced, usageEstimated: ev.usageEstimated,
              // 决策那七个字段原样带上去 —— 界面要靠它们讲清楚「这次怎么选的」
              difficulty: ev.difficulty, decisionSource: ev.decisionSource,
              decisionModel: ev.decisionModel, decisionPreferred: ev.decisionPreferred,
              decisionReason: ev.decisionReason, decisionConfidence: ev.decisionConfidence,
              decisionLatencyMs: ev.decisionLatencyMs,
              // 这一次的批量分工(JSON 字符串)—— 界面靠它把编排显示出来。
              decisionWorkers: ev.decisionWorkers,
              // 分工被丢弃的原因(没有丢弃就是空串)—— 降级要如实告知。
              decisionWorkersReason: ev.decisionWorkersReason,
              // 参数被丢弃的原因(没有丢弃就是空串)—— 与分工同一口径。
              decisionParamsReason: ev.decisionParamsReason
            });
          } else if (ev.kind === 'error') {
            // 把状态码带上:内核要靠它区分"该重试"和"该报错"
            // 错误码也带上:界面靠它显示该显示的话(不许自己另抄一份码表)。
            const e = new Error(ev.message) as Error & { status?: number; code?: string };
            e.status = ev.status;
            e.code = ev.code;
            throw e;
          }
        }
      } catch (err) {
        // 用户点了"停止":不算失败也不重试,安静地结束这一轮
        const abortedByUser =
          opts.signal?.aborted ||
          (err as { name?: string } | null)?.name === 'AbortError';
        if (abortedByUser) {
          // 用户点了"停止":不算失败也不重试,安静地结束这一轮
          aborted = true;
          break;
        }
        // 超时要给人话,别把 "The operation was aborted due to timeout" 甩给用户
        const timedOut = (err as { name?: string } | null)?.name === 'TimeoutError';
        error = timedOut
          ? '请求超时(' + Math.round(this.requestTimeoutMs() / 1000) + ' 秒)'
          : (err instanceof Error ? err.message : String(err));
        const status = (err as { status?: number }).status;
        // 错误码:服务端给的,没有就是没有 —— 不猜(猜错了用户会去改一个没坏的设置)。
        errorCode = (err as { code?: string }).code ?? '';
        // 401/403 是鉴权问题:重试没有意义,也不该计入熔断
        // (以前错误的 Key 会变成 60 秒"熔断中",真正的 401 原因被盖住)
        const authError = status === 401 || status === 403;
        // 钉住那一跳的失败**本轮内不会变好** → 不做退避重试:
        // 模型不存在/已停用、那家没配密钥、那家在冷却 —— 重试都不会变好,
        // 只是把同一个错误再读几遍(退避 500/1000/2000ms,白等 3.5 秒)。
        //
        // 判据在 agent/pinned-failure.ts:状态码与文案都要对得上
        // (一个 500 里恰好出现「没配密钥」不算数)。
        pinnedFailureStuck =
          pinnedAttempt && isPinnedFailureStuckThisRound(status, error);
        // 429/5xx 才值得退避重试(规格 §6.2)
        const retryable = !authError && !pinnedFailureStuck &&
          (status === undefined || status === 429 || status >= 500);
        // 已经吐出过内容就不重试:重试会把同一段话发两遍
        const published = text.length > 0 || reasoning.length > 0;
        if (retryable && !published && attempt < this.modelRetryCount()) {
          attempt++;
          toolCalls.length = 0;
          const wait = 500 * Math.pow(2, attempt - 1);
          bus.publish({
            kind: 'warning',
            sessionId,
            message: '第 ' + attempt + ' 次重试:' + error
          });
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, wait);
            if (typeof t.unref === 'function') t.unref();
          });
          continue;
        }
        if (!authError) this.recordFailure(cfg.id);
        // 中间的失败不是终止态:备用 provider 可能还能顶上,
        // 终止性的 error 只在所有 provider 都失败后发一次
        bus.publish({ kind: 'warning', sessionId, message: error });
        failed = true;
        break;
      }
      // 成功了就退出重试循环 —— 少了这一句会无限重复同一个模型调用
      break;
      }
      if (failed || aborted) break;

      // 落库助手文本(带 reasoning 保留推理连续性)
      if (text || reasoning) {
        if (text) answerText += (answerText ? '\n' : '') + text;
        const seq = this.nextSeq(sessionId);
        appendMessage(db, { sessionId, seq, role: 'assistant', content: text, reasoning });
        // 第一轮结束:用辅助模型起个标题(不阻塞这一轮的回答)
        if (!this.titledSessions.has(sessionId)) {
          this.titledSessions.add(sessionId);
          const firstUserText = ctx.userText;
          void this.generateTitle(sessionId, firstUserText).catch(() => { /* 失败就保留默认标题 */ });
        }
      }

      // 没有工具调用 → 本轮结束
      if (toolCalls.length === 0) {
        break;
      }

      // 工具调用:落库 → 判定 → 审批 → 执行 → 结果回填
      const turn: ChatMessage[] = [];
      if (text) turn.push({ role: 'assistant', content: text, reasoning });

      for (const tc of toolCalls) {
        const seq = this.nextSeq(sessionId);
        appendMessage(db, {
          sessionId, seq, role: 'assistant', content: '',
          toolName: tc.name, toolInput: tc.input, toolCallId: tc.id
        });
        turn.push({
          role: 'assistant', content: '',
          toolName: tc.name, toolInput: tc.input, toolCallId: tc.id
        });

        const outcome = await this.runTool(sessionId, tc, opts);
        taskCalls.push({ name: tc.name, args: tc.input as Record<string, unknown>, ok: outcome.ok });
        transcript.push(tc.name + ' → ' + (outcome.ok ? '完成' : '失败') + ': ' + outcome.text.slice(0, 200));
        const seq2 = this.nextSeq(sessionId);
        appendMessage(db, {
          sessionId, seq: seq2, role: 'tool',
          content: outcome.text, toolName: tc.name, toolCallId: tc.id,
          toolOk: outcome.ok
        });
        turn.push({
          role: 'tool', content: outcome.text,
          toolName: tc.name, toolCallId: tc.id
        });
      }

      working = working.concat(turn);
      if (iteration === maxIterations - 1) hitIterationLimit = true;
    }

    return {
      answerText,
      failed,
      hitIterationLimit,
      taskCalls,
      transcript,
      error,
      errorCode,
      aborted,
      pinnedAttempt,
      pinnedFailureStuck,
      providerId: cfg.id,
      model,
      baseUrl: cfg.baseUrl,
      routeModel
    };
  }

  /**
   * 这一轮的答案验收(门控命中才做)+ 不通过时自动重做一次。
   *
   * 三条纪律:
   *   ① 没验成(known=false)≠ 不通过(passed=false):没验成**不重做** ——
   *      没有可据以重做的意见,重做只是白跑一遍模型;
   *   ② issues 是「待确认」,不是「回答错了」;
   *   ③ 验收自己也要记账:它是一次真实的上游调用,费用记在事件里。
   *
   * 只重做一次:重做后仍不合格就如实报「重做后仍未通过」,不许再循环。
   * 重做沿用这一轮已经定好的路径(同一个 provider、同一个模型、同一份编排)。
   *
   * **跑出了答案的轮次都返回一条结论**(连「这一轮不需要验」也有):
   * 不发的话,状态栏会留着上一轮的「验收通过」。
   *
   * ⚠ 两条路**没有结论**:第一跳就被用户中止、所有 provider 都失败 ——
   * 那一轮压根没有答案可验,也就没有事件(见 VerificationResult 的说明)。
   */
  private async verifyAndRedo(
    sessionId: string,
    cfg: ProviderConfig,
    ctx: {
      opts: RunOptions;
      messages: ChatMessage[];
      planBlock: string;
      userText: string;
      pinnedModel: string | null;
      attempt: ProviderAttempt;
      /** 门控有没有命中 */
      worth: boolean;
    }
  ): Promise<VerificationResult> {
    const blank = (needed: boolean, reason: string): VerificationResult => ({
      attempt: ctx.attempt,
      outcome: {
        known: false, passed: false, issues: [], summary: '',
        reason, model: '', costUsd: 0, priced: false
      },
      needed,
      redoState: 'none',
      firstIssues: [],
      totalCostUsd: 0,
      priced: false,
      aborted: false
    });

    // 用户显式关掉 → 这一轮不验(但**要发事件**:界面据此把上一轮的结论清掉)。
    if (!this.verificationEnabled()) return blank(false, '验收已关闭');

    // 门控没命中 → 这一轮不需要验。
    //
    // **顺序即语义:开关 > 门控 > 凭据。**
    // 门控是「这一轮该不该验」的决定性判据 —— 没配调度服务的用户做简单问答时,
    // 报「要验但没验成」等于把「本来就不用验」**误报成故障**
    // (而「没配服务 + 简单问答」恰恰是最常见的组合)。
    if (!ctx.worth) return blank(false, '任务简单,无需验收');

    // 没配调度服务 → 要验但没验成(门控命中了:是真的想验,而验不了)。
    const credentials = this.deps.credentials;
    if (!credentials) return blank(true, '没有配置调度服务,这一轮没有验收');

    // 没有可验的内容 → 要验但没验成(不是「通过」)。
    if (!ctx.attempt.answerText.trim() || !ctx.userText.trim()) {
      return blank(true, '这一轮没有可验收的内容');
    }

    const first = await verifyViaRouter(credentials, {
      requirement: ctx.userText,
      answer: ctx.attempt.answerText,
      // 任务 id:与编排那一跳、执行那一跳**同一个** ——
      // 同一轮的钱要能在账本里按任务查到一起。
      taskId: sessionId,
      // UID:与编排那一跳、执行那一跳**同一个** —— 平台侧按用户对账的凭据。
      uid: resolveUid(this.deps.settings)
    });
    let totalCostUsd = first.costUsd;
    // 计价口径:**每一次**验收调用的价都核对过官网,总额才算数。
    // 有一个没核对过 → 总额标「未定价」(宁可说不知道,也不显示 0 元)。
    let pricedAll = first.priced;

    // 没验成 ≠ 不通过:没验成就不重做(也没有可据以重做的意见)。
    if (!first.known) {
      return {
        attempt: ctx.attempt, outcome: first, needed: true,
        redoState: 'none', firstIssues: [], totalCostUsd, priced: pricedAll, aborted: false
      };
    }
    // 验收通过 → 没有重做。
    if (first.passed) {
      return {
        attempt: ctx.attempt, outcome: first, needed: true,
        redoState: 'none', firstIssues: [], totalCostUsd, priced: pricedAll, aborted: false
      };
    }
    // **issues 为空就没有可依据的东西** → 不重做,按原结论报。
    // (否则反馈模板会写着「请按下面几点重做」,却一条都没有。)
    if (first.issues.length === 0) {
      return {
        attempt: ctx.attempt, outcome: first, needed: true,
        redoState: 'none', firstIssues: [], totalCostUsd, priced: pricedAll, aborted: false
      };
    }

    // 不通过 → 重做一次(只一次)。
    //
    // ① 先说一声:界面靠这条 warning 把当前流式气泡收尾,重做后的回答
    //    另起一个气泡 —— 库里是两个助手消息,界面对得上。
    this.deps.bus.publish({
      kind: 'warning',
      sessionId,
      message: '自动验收发现 ' + first.issues.length + ' 处待确认,' + REDO_STARTED_MARKER
    });

    const redo = await this.attemptProvider(cfg, {
      sessionId,
      opts: ctx.opts,
      messages: ctx.messages,
      planBlock: ctx.planBlock,
      userText: ctx.userText,
      pinnedModel: ctx.pinnedModel,
      // 上一版回答作为**上一条 assistant 消息**进重做上下文:
      // 模型得看见上一版说了什么,「按这几点改好」「不要复述上一版」才成立 ——
      // 看不见就只是盲答一次,B 可能和 A 几乎一样。
      // **不写进 DB**(答案 A 照常落过库了),只是让这一跳看得到。
      previousAnswer: ctx.attempt.answerText,
      extraFeedback: buildRedoFeedback(first.issues)
    });

    if (redo.aborted) {
      // 用户中止了重做:保留答案 A,如实说一声(这一轮以 aborted 收尾)。
      this.deps.bus.publish({
        kind: 'warning', sessionId, message: '自动重做被中止,保留上一版回答'
      });
      return {
        attempt: ctx.attempt, outcome: first, needed: true,
        redoState: 'failed', firstIssues: first.issues, totalCostUsd, priced: pricedAll, aborted: true
      };
    }
    if (redo.failed) {
      // 重做失败 → 不崩:保留答案 A,如实报「重做失败」。
      this.deps.bus.publish({
        kind: 'warning', sessionId,
        message: '自动重做失败,保留上一版回答:' + (redo.error || '未知错误')
      });
      return {
        attempt: ctx.attempt, outcome: first, needed: true,
        redoState: 'failed', firstIssues: first.issues, totalCostUsd, priced: pricedAll, aborted: false
      };
    }

    // 再验一次答案 B → 最终结论。
    const second = await verifyViaRouter(credentials, {
      requirement: ctx.userText,
      answer: redo.answerText,
      taskId: sessionId,
      // UID:与第一次验收同一个 —— 同一轮的钱要能按用户查到一起。
      uid: resolveUid(this.deps.settings)
    });
    totalCostUsd += second.costUsd;
    pricedAll = pricedAll && second.priced;
    return {
      attempt: redo, outcome: second, needed: true,
      redoState: 'done', firstIssues: first.issues, totalCostUsd, priced: pricedAll, aborted: false
    };
  }

  /**
   * 这一轮**没有结论**时发的那条验收事件。
   *
   * 两条路走得到这里:第一跳就被用户中止、所有 provider 都失败。
   * 那两种轮次压根没有答案可验 —— 但**不能不发**:
   * 不发的话,状态栏会继续挂着**上一轮**的「验收通过」/「N 条待确认」,
   * 那是拿上一轮的结论冒充这一轮的。
   *
   * needed 用**同一个判据**算(开关 > 门控),与 verifyAndRedo 完全一致:
   *   needed=false → 这一轮本来就不需要验 → 界面把上一轮的结论清掉,不挂胶囊;
   *   needed=true  → 要验但没验成(这一轮压根没跑出东西可验)→ 如实说。
   *
   * ⚠ 绝不能为了「好说」而一律报成「不需要验」:门控命中了就是要验,
   *   说成「本来就不用验」是把故障说成「没这个需求」。
   */
  private publishNoVerification(
    sessionId: string,
    worth: boolean,
    reason: string
  ): void {
    this.deps.bus.publish({
      kind: 'verification',
      sessionId,
      known: false,
      needed: this.verificationEnabled() && worth,
      passed: false,
      issues: [],
      summary: '',
      reason,
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      // 没验成 → 没有「验过」的价可说。界面显示「未验收,没有费用」,
      // 不显示 0 元(那会被读成「验收是免费的」)。
      priced: false,
      redoState: 'none',
      firstIssues: []
    });
  }

  /**
   * 下一跳落在哪 —— 按**实际落点**说话。
   *
   * 下一跳是用户配的备用就说备用、是自动选型就说自动选型:
   * 一律说「自动选型」是在告诉用户一件没有发生的事。
   *
   * @param autoNext 下一跳会不会是自动选型(钉住那一跳失败时 auto 会接在末尾)
   * @returns 没有下一跳时返回 null(这一轮就此结束,界面会收到一条 error)
   */
  private nextLanding(
    providers: ProviderConfig[],
    pi: number,
    opts: RunOptions,
    autoNext: boolean
  ): { notice: string; block: string } | null {
    const nextCfg = providers[pi + 1];
    if (!nextCfg) {
      if (!autoNext) return null;
      return { notice: '本轮改用自动选型', block: '本轮总指挥由自动选型决定' };
    }
    // 用户自己配的备用 → 说备用;autoFallbackConfig 复制出来的那一跳是自动选型。
    if (opts.fallback && nextCfg === opts.fallback) {
      return {
        notice: '本轮改用备用模型 ' + (nextCfg.model ?? DEFAULT_MODEL),
        block: '本轮总指挥用备用模型 ' + (nextCfg.model ?? DEFAULT_MODEL)
      };
    }
    return { notice: '本轮改用自动选型', block: '本轮总指挥由自动选型决定' };
  }

  /**
   * 验收开关(设置里可以关掉)。
   *
   * 没配设置对象(老配置/测试) → 默认开着;
   * 配置文件里没有这个字段 → 归一化时已经填成默认 true。
   */
  private verificationEnabled(): boolean {
    const s = this.deps.settings?.get();
    if (!s) return true;
    return s.verificationEnabled !== false;
  }

  /**
   * 输出检查开关(设置里可以关掉)。
   *
   * 没配设置对象(老配置/测试)→ 默认开着;
   * 配置文件里没有这个字段 → 归一化时已经填成默认 true。
   *
   * 关掉 = **不检查、不发事件**:界面上不许再显示「通过」——
   * 没检查过的东西不能说它通过了。
   */
  private outputSafetyEnabled(): boolean {
    const s = this.deps.settings?.get();
    if (!s) return true;
    return s.outputSafetyEnabled !== false;
  }

  /**
   * 这一轮要不要一份编排?要的话去问调度服务要一份。
   *
   * 返回 null = 这一轮没有编排(不值得问 / 没配调度服务 / 问不到 /
   * 主请求不走调度服务)。**问不到不是错误**:编排是加分项,
   * 它自己失败不该把用户的这一轮搞挂。
   */
  private async maybeOrchestrate(
    sessionId: string,
    messages: ChatMessage[],
    opts: RunOptions,
    worth: boolean
  ): Promise<OrchestrationPlan | null> {
    // 门控没命中 → 这一轮不需要编排。
    // 照样发事件(known=false、needed=false):状态栏**永远不许显示过期一轮的编排** ——
    // 这一轮没有编排,就得有一条事件把上一轮那条顶掉。
    if (!worth) {
      // 门控没命中 → 本轮不需要编排。
      // **本轮的编排状态要清干净**:上一轮留下的编排/难度不许漏进这一轮
      // (取难度时读到上一轮的值,门控就会跟着上一轮走)。
      this.forgetPlan(sessionId);
      this.publishOrchestration(sessionId, {
        known: false,
        needed: false,
        reason: '这一轮任务简单,不需要编排'
      });
      return null;
    }
    const credentials = this.deps.credentials;
    if (!credentials) {
      this.forgetPlan(sessionId);
      this.publishOrchestration(sessionId, {
        known: false,
        needed: true,
        reason: '没有凭据,这一轮没有编排'
      });
      return null;
    }
    // 只有「主请求走调度服务、而且走的是 auto(会触发决策跳)」才有编排:
    // 编排里的总指挥就是这一轮**真正执行**的那个模型 —— 主请求不走调度服务的话,
    // 那份总指挥就是假话,不能写进系统提示。
    if (!this.usesRouterAuto(opts.primary)) {
      this.forgetPlan(sessionId);
      this.publishOrchestration(sessionId, {
        known: false,
        needed: false,
        reason: '这一轮不走调度服务,没有编排'
      });
      return null;
    }

    const res = await orchestrateViaRouter(credentials, {
      messages,
      taskId: sessionId,
      // UID:与执行那一跳同一个 —— 同一轮的钱要能按用户查到一起。
      uid: resolveUid(this.deps.settings)
    });
    if (!res.known || !res.plan) {
      // 没拿到编排 → 上一轮的那份不许留着(它是过期的)。
      this.forgetPlan(sessionId);
      // 拿不到编排也要**说出去**。
      //
      // 原因被丢掉的话,「调度服务配错」这种最常见的故障就是**静默**降级成
      // 「没有编排」—— 用户只看到一个正常回答,排障的人一点线索都没有。
      this.publishOrchestration(sessionId, {
        known: false,
        needed: true,
        reason: res.reason
      });
      return null;
    }

    this.orchestration.set(sessionId, res.plan);
    // 编排里的难度(**调度服务自己判的那个**)留在 runner 手里 —— 展示与日志用它。
    // ⚠ 验收门控**不用**它:门控用本地难度(见 runRound 的说明)。
    this.lastPlans.set(sessionId, res.plan);
    this.publishOrchestration(sessionId, {
      known: true,
      needed: true,
      reason: res.plan.reason,
      difficulty: res.plan.difficulty,
      commander: res.plan.commander,
      workers: res.plan.workers,
      source: res.plan.source,
      // 服务端专门回报的降级原因 —— 不带出来,界面分不清
      // 「没分工」与「分工被丢」、「AI 判的」与「规则兜底」、
      // 「参数生效了」与「参数填了但没用上」。
      workersReason: res.plan.workersReason,
      fallbackReason: res.plan.fallbackReason,
      paramsReason: res.plan.paramsReason,
      // 决策那一跳自己的费用:那一跳是真实的上游调用(账本里有一行 kind='decision')。
      // 不报出来,界面给出的这一轮的钱就是少一笔的。
      decisionCostUsd: res.plan.decisionCostUsd,
      decisionPriced: res.plan.decisionPriced,
      // 金额算不出来 → 界面写「金额未知」,不许写 0 元。
      decisionCostUnknown: res.plan.decisionCostUnknown,
      // 用量是估的 → 界面标「(用量为估算)」。
      decisionUsageEstimated: res.plan.decisionUsageEstimated,
      // 编排模式:服务端给的(single / parallel / serial)。
      // 服务端没给就按 planMode 兜底(有分工就是并行)—— 那一跳确实没有模式可读。
      mode: planMode(res.plan)
    });
    return res.plan;
  }

  /**
   * 发一个编排事件。
   *
   * **每一轮都发** —— 状态栏永远不许显示过期一轮的编排:
   * 这一轮没有编排,也得有一条事件把上一轮那条顶掉(界面据此清空)。
   *
   * known = 有没有拿到编排;needed = 这一轮**该不该**有编排(门控有没有命中)。
   * 两者分开,界面才知道「没拿到」是「要而不得」还是「本来就不要」。
   */
  private publishOrchestration(
    sessionId: string,
    payload: {
      known: boolean;
      needed: boolean;
      reason: string;
      difficulty?: string;
      commander?: string;
      workers?: RoleAssignment[];
      source?: string;
      workersReason?: string;
      fallbackReason?: string;
      /** 参数被丢弃的原因(降级要如实告知) */
      paramsReason?: string;
      /** 决策那一跳自己的费用(美元) */
      decisionCostUsd?: number;
      /** 决策那一跳的价核对过官网没有(false → 界面显示「未定价」) */
      decisionPriced?: boolean;
      /** 金额算不出来(那一跳发出去了但没拿到用量)→ 界面显示「金额未知」 */
      decisionCostUnknown?: boolean;
      /** 用量是估的 → 界面标「(用量为估算)」 */
      decisionUsageEstimated?: boolean;
      /** 编排模式(single / parallel / serial):界面要显示「怎么分工」 */
      mode?: string;
    }
  ): void {
    this.deps.bus.publish({
      kind: 'orchestration',
      sessionId,
      known: payload.known,
      needed: payload.needed,
      difficulty: payload.difficulty ?? '',
      commander: payload.commander ?? '',
      workers: payload.workers ?? [],
      reason: payload.reason,
      source: payload.source ?? '',
      workersReason: payload.workersReason ?? '',
      fallbackReason: payload.fallbackReason ?? '',
      paramsReason: payload.paramsReason ?? '',
      decisionCostUsd: payload.decisionCostUsd ?? 0,
      decisionPriced: payload.decisionPriced ?? false,
      decisionCostUnknown: payload.decisionCostUnknown ?? false,
      decisionUsageEstimated: payload.decisionUsageEstimated ?? false,
      mode: payload.mode ?? ''
    });
  }

  /**
   * 主请求走不走调度服务的 auto(也就是会不会触发一次决策跳)?
   *
   * 只有 'yueya' + 'yueya/auto' 会:别的角色(yueya/batch 等)档位是死的,
   * 钉住形式(yueya/model/<id>)压根不发决策跳 —— 那几路都不必再要一份编排。
   */
  private usesRouterAuto(cfg: ProviderConfig): boolean {
    return cfg.id === 'yueya' && parseRole(cfg.model ?? '') === 'commander';
  }

  /**
   * 这一轮要用的 provider 列表。
   *
   * 拿到编排之后,**主请求钉住总指挥**(yueya/model/<id>):
   * 编排已经定好了谁总指挥,再让路由器为同一轮重判一次就是白花钱 ——
   * 决策跳是真实的上游调用。钉住之后执行跳不再触发决策跳,正常一轮只剩一次决策调用
   * (钉住失败退回自动选型那条失败路径会再发一次 —— 见 pinnedFallbackNotice)。
   *
   * 备用那条**也是调度服务**时,这一轮**不**把它放进列表:
   * 不打招呼就再走一次调度服务 = 悄悄换模型重跑一遍。
   *
   * 钉住那一跳**确定性**失败(模型被停用/没密钥/在冷却)时走的是另一条路:
   * 先发一条人话 warning,再退回自动选型 —— 见 pinnedFallbackNotice。
   */
  private providerList(opts: RunOptions, plan: OrchestrationPlan | null): ProviderConfig[] {
    const list = [opts.primary, opts.fallback].filter(Boolean) as ProviderConfig[];
    if (!plan) return list;
    const pinned = PINNED_MODEL_PREFIX + plan.commander;
    const out: ProviderConfig[] = [];
    for (const cfg of list) {
      if (cfg.id !== 'yueya') {
        // 另一个上游:真正的备用(不是「再判一次」)
        out.push(cfg);
        continue;
      }
      if (cfg === opts.primary) {
        out.push({ ...cfg, model: pinned });
        continue;
      }
      // 备用也是调度服务:钉住的那一跳失败后**不再走调度服务** ——
      // 再走一次要么多一次执行调用,要么让路由器重判一次(两次决策调用)。
      // 诚实做法:把路由器的错误透给用户;确定性的失败另有 autoFallbackConfig 那条路。
    }
    return out;
  }

  /**
   * 钉住那一跳失败时的告知文案。
   *
   * 三样都要有:① 编排指定的模型 id;② 具体原因(哪家、为什么);
   * ③ 这一轮改用什么(备用模型还是自动选型)—— 不说这一句,用户只看到一个
   * "正常"回答,不知道自己的模型被换掉了。
   *
   * ⚠ **不许说假话**:落点是「用户配的备用」就说备用,是「自动选型」就说
   *   自动选型。真的没有下一跳时要说清是**真的没有** ——
   *   不能写「本轮没有可用的下一跳」,而用户其实配了备用
   *   (只是备用也是调度服务,按设计不走那条路)。
   */
  private pinnedFallbackNotice(
    plan: OrchestrationPlan,
    error: string,
    landing: { notice: string; block: string } | null
  ): string {
    const head = '编排指定的模型 ' + plan.commander + ' 暂时用不了(' +
      pinnedFailureText(error) + ')';
    if (!landing) return head + ',这一轮到此为止。';
    return head + ',' + landing.notice + '。';
  }

  /**
   * 退回自动选型时用哪一条。
   *
   * 落点必须是调度服务的 **auto**:别的 provider 不是「自动选型」。
   * 备用是调度服务就用它;没有备用(或备用是别的上游)就把未钉住的主 provider 接上。
   *
   * model 一律取主 provider 的那个 —— 能走到这里就说明主 provider 走的是 auto
   * (usesRouterAuto 判定过),所以它就是 auto:不另抄一份字符串。
   */
  private autoFallbackConfig(opts: RunOptions): ProviderConfig | null {
    const autoModel = opts.primary.model;
    if (!autoModel) return null;
    const fb = opts.fallback;
    // 备用配置常常没有 model,缺省会落到上游模型名 —— 调度服务不认那个名字(400)
    if (fb && fb.id === 'yueya') return { ...fb, model: autoModel };
    if (opts.primary.id === 'yueya') return { ...opts.primary, model: autoModel };
    return null;
  }

  /**
   * 执行一次工具调用:权限判定 → 审批 → 执行 → 回填结果。
   * 拒绝时返回明确的拒绝文案,让模型能改道。
   */
  private async runTool(
    sessionId: string,
    tc: ToolCall,
    opts: RunOptions
  ): Promise<{ text: string; ok: boolean }> {
    const bus = this.deps.bus;
    const tool = this.deps.tools.get(tc.name);
    if (!tool) {
      bus.publish({ kind: 'tool_call_end', sessionId, callId: tc.id, ok: false });
      return { text: '未知工具:' + tc.name + ',请改用已有工具。', ok: false };
    }

    const args = (tc.input && typeof tc.input === 'object' ? tc.input : {}) as Record<string, unknown>;

    // 权限判定:内核唯一口径(sandbox/tiers.ts)
    const verdict = classify({
      toolId: tc.name,
      args,
      yolo: opts.yolo,
      level: opts.permission,
      declaredTiers: this.deps.tools.tiers()
    });
    let finalArgs = args;

    if (verdict.tier !== 'safe') {
      const decision = await this.resolveApproval(sessionId, tc, verdict, args, opts);
      if (decision.decision === 'reject') {
        bus.publish({ kind: 'tool_call_end', sessionId, callId: tc.id, ok: false });
        return {
          text: '用户拒绝执行此操作(' + tc.name + '):' +
            (decision.reason ?? '未说明原因') + '。请改用其它方式。',
          ok: false
        };
      }
      if (decision.decision === 'modify' && decision.args) {
        finalArgs = decision.args;
        // 改写后的参数必须重新判定档位 —— 审批卡片上显示的是旧参数,
        // 实际执行的是新参数。否则"批准 + 改写"能塞进任意危险命令。
        const recheck = classify({
          toolId: tc.name,
          args: finalArgs,
          yolo: opts.yolo,
          level: opts.permission,
          declaredTiers: this.deps.tools.tiers()
        });
        // 档位升高(尤其升到 dangerous)必须重新走一次审批,用新参数重绘摘要
        if (recheck.tier === 'dangerous') {
          const again = await this.resolveApproval(sessionId, tc, recheck, finalArgs, opts);
          if (again.decision !== 'approve') {
            bus.publish({ kind: 'tool_call_end', sessionId, callId: tc.id, ok: false });
            return {
              text: '改写后的命令命中危险模式(' + recheck.reason + '),用户未批准,已中止。',
              ok: false
            };
          }
        }
      }
    }

    let result: { ok: boolean; output: string; error?: string; truncated?: boolean };
    try {
      // 工作区跟随当前设置,而不是启动时的快照 —— 用户在向导/设置里改了工作目录后,
      // 新的一轮工具调用就立刻受新目录约束。
      const fromSettings = (this.deps.settings?.get().workspaceRoot ?? '').trim();
      const ws = fromSettings ? resolve(fromSettings) : this.deps.workspaceRoot;
      result = await tool.execute(finalArgs, {
        workspaceRoot: ws,
        outputLimit: PARAMS.toolOutputLimit,
        signal: opts.signal,
        // 会话 id:工具靠它找得到这一轮的编排(spawn_subagent 按 job 取模型就靠它)
        sessionId
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bus.publish({ kind: 'tool_call_end', sessionId, callId: tc.id, ok: false });
      return { text: '[工具异常] ' + message, ok: false };
    }

    const text = result.ok
      ? result.output
      : ('[执行失败] ' + (result.error ?? '未知错误') + (result.output ? '\n' + result.output : ''));

    bus.publish({ kind: 'tool_call_end', sessionId, callId: tc.id, ok: result.ok });
    return { text, ok: result.ok };
  }

  /**
   * 审批路由(规格 §6.6)。
   *
   * 桌面来源:走核心审批流,UI 弹窗。
   * 网关来源:ask 档默认自动拒绝(让 Agent 改用只读路径);开启远程审批后按用户白名单放行;
   * dangerous 档任何情况下都不在网关侧批准,只能拒绝或等桌面端处理。
   */
  private async resolveApproval(
    sessionId: string,
    tc: ToolCall,
    verdict: TierVerdict,
    args: Record<string, unknown>,
    opts: RunOptions
  ): Promise<ApprovalDecision> {
    const gw = opts.gatewayContext;
    if (!gw) {
      return await this.deps.approvals.request({
        id: ApprovalManager.newId(),
        sessionId,
        toolId: tc.name,
        tier: verdict.tier,
        args,
        reason: verdict.reason,
        summary: summarizeToolCall(tc.name, args),
        createdAt: Date.now()
      });
    }

    if (verdict.tier === 'dangerous') {
      return {
        decision: 'reject',
        reason: '危险操作必须在桌面端确认,网关侧不提供远程批准入口'
      };
    }

    if (!gw.remoteApproval) {
      return {
        decision: 'reject',
        reason: '此操作需要桌面端批准(网关侧默认自动拒绝)'
      };
    }

    const approvalId = ApprovalManager.newId();
    const approved = await (this.gatewayApproval
      ? this.gatewayApproval({
          approvalId,
          toolId: tc.name,
          tier: verdict.tier,
          summary: summarizeToolCall(tc.name, args),
          reason: verdict.reason,
          platform: gw.platform,
          chatId: gw.chatId,
          userId: gw.userId
        })
      : Promise.resolve(false));

    return approved
      ? { decision: 'approve' }
      : { decision: 'reject', reason: '用户在网关侧拒绝了该操作' };
  }

  /**
   * 组装本轮的记忆注入:长期笔记 + 语义记忆 + 情景记忆。
   * 冲突优先级由 buildMemoryInjection 统一写明,这里不再重复判断。
   */
  private buildInjection(sessionId: string, messages: ChatMessage[]) {
    const query = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const notes = readNotes(this.deps.notesDir);
    const facts = query ? searchFacts(this.deps.db, query, PARAMS.memoryTopK) : [];
    const turns = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .map((m) => ({ role: m.role, content: m.content }));
    const injection = buildMemoryInjection({ notes, facts, turns });

    this.deps.bus.publish({
      kind: 'memory_hit',
      sessionId,
      facts: injection.facts.map((f) => ({ body: f.body, percent: f.percent })),
      noteCount: injection.notes.length,
      turnCount: injection.recentTurns.length
    });
    return { ...injection, query };
  }

  /** 检索可复用技能并拼成注入块 */
  private buildSkillBlock(sessionId: string, query: string): string {
    if (!query) return '';
    const hits = searchSkills(this.deps.db, query, 3);
    if (hits.length === 0) return '';
    for (const h of hits) recordSkillHit(this.deps.db, h.id);
    return buildSkillInjection(
      hits.map((h) => ({
        name: h.name,
        description: h.description,
        body: h.body,
        percent: h.percent
      }))
    );
  }

  /**
   * 任务结束后评估是否生成技能(规格 §3.5.1 判定式)。
   * 失败任务一律不写技能;写文件失败也不影响主流程。
   *
   * **用哪个模型**:见 skillGenTarget —— **绝不是 opts.primary.model**。
   */
  private async maybeGenerateSkill(
    sessionId: string,
    opts: RunOptions,
    plan: OrchestrationPlan | null,
    attempt: ProviderAttempt,
    userText: string
  ): Promise<void> {
    const taskCalls = attempt.taskCalls;
    const transcript = attempt.transcript;
    try {
      const existing = listSkills(this.deps.db);
      const verdict = evaluateTrigger(
        // 工具失败也要算失败:之前这里写死 false,失败任务照样被固化成"经验"
      { toolCalls: taskCalls, userText, hadError: taskCalls.some((c) => !c.ok) },
        existing
      );
      if (!verdict.shouldGenerate) return;

      const target = this.skillGenTarget(opts, plan, attempt);
      if (!target) return;
      const apiKey = target.providerId === 'yueya'
        ? opts.primary.apiKey
        : (this.deps.credentials?.get(target.providerId) ?? '');
      if (!apiKey) return;
      const adapter = this.deps.providers.get(target.providerId, {
        id: target.providerId,
        apiKey,
        model: target.model,
        // 端点:用户配的自定义端点不能丢(丢了会打到默认端点)
        baseUrl: target.baseUrl
      });
      const model = target.model;
      // 这一跳走调度服务时**会在路由器落一行账** —— 必须带上 uid 与 task-id,
      // 否则就是「花用户的钱却查不到用户」(那一行的 uid 与 task_id 都是空的)。
      const skillUid = target.providerId === 'yueya'
        ? resolveUid(this.deps.settings)
        : '';
      const draft = await generateSkillDraft({
        adapter,
        model,
        // 任务 id:与这一轮的其他跳同一个;UID:同一个用户的那一个。
        headers: target.providerId === 'yueya'
          ? {
            'x-yueya-task-id': sessionId,
            ...(skillUid ? { [UID_HEADER]: skillUid } : {})
          }
          : undefined,
        task: {
          toolCalls: taskCalls,
          userText,
          hadError: taskCalls.some((c) => !c.ok)
        },
        transcript: transcript.join('\n')
      });
      if (!draft) return;

      const tools = draft.tools.length > 0 ? draft.tools : verdict.toolCombo;
      const tags = [...new Set([...draft.tags, ...tools.map((t) => 'tools:' + t)])];
      const skill = saveSkill(this.deps.db, this.deps.skillsDir, {
        name: draft.name,
        description: draft.description,
        tags,
        tools,
        body: draft.body,
        auto: true
      });

      this.deps.bus.publish({
        kind: 'skill_generated',
        sessionId,
        skillId: skill.id,
        name: skill.name,
        description: skill.description
      });
    } catch {
      // 技能生成失败不影响主流程
    }
  }

  /**
   * 技能自生成那一跳用哪个模型 —— **绝不用 opts.primary.model**。
   *
   * 为什么:主 provider 是调度服务时,那个 model 是 `yueya/auto` ——
   * 角色形式**每发一次就要先问一次 AI 判难度**(一次真实的决策调用)。
   * 技能自生成是后台的活,让它再触发一次决策跳就是白花钱;
   * 而且触发条件恰恰是「工具调用 ≥3 次且 ≥2 种类型」——
   * 正是派了子代理、工具调用够多的重任务轮次(编排最该发挥作用的那些)。
   *
   * 三档,按优先级:
   *   ① **辅助模型**(用户专门给技能自生成配的那一档)—— 后台的活该用便宜的;
   *   ② **这一轮真正用的那个模型**:走调度服务时**钉住**它
   *      (`yueya/model/<那个 id>`)—— 钉住形式**不发决策跳**;
   *      不走调度服务时直接用那个 provider 与它的模型(本来就不经调度服务);
   *   ③ 兜底:连具体模型都拿不到(调度服务没回元数据行)时,才用主 provider
   *      的角色形式 —— **那一次会多发一次决策跳**,这是兜底的代价
   *      (规格 §23.4 如实写了这个例外)。
   */
  private skillGenTarget(
    opts: RunOptions,
    plan: OrchestrationPlan | null,
    attempt: ProviderAttempt
  ): { providerId: string; model: string; baseUrl?: string } | null {
    // ① 辅助模型(配了但没配密钥 → 当它没配,往下走下一档)
    if (this.deps.credentials && this.deps.settings) {
      const aux = auxConfig({
        providers: this.deps.providers,
        credentials: this.deps.credentials,
        settings: this.deps.settings
      }, 'skill');
      if (aux && this.deps.credentials.get(aux.providerId)) {
        return { providerId: aux.providerId, model: aux.model };
      }
    }
    // ② 这一轮真正用的那个模型
    // (端点也要带上:用户配的自定义端点不能在这一跳丢掉)
    if (attempt.providerId !== 'yueya') {
      return {
        providerId: attempt.providerId,
        model: attempt.model,
        baseUrl: attempt.baseUrl
      };
    }
    // 走调度服务:钉住那个**具体**模型 —— 钉住形式不发决策跳。
    if (attempt.routeModel) {
      return { providerId: 'yueya', model: PINNED_MODEL_PREFIX + attempt.routeModel };
    }
    if (plan) {
      return { providerId: 'yueya', model: PINNED_MODEL_PREFIX + plan.commander };
    }
    // ③ 兜底:只有这一种情况还会再发一次决策跳。
    return { providerId: opts.primary.id, model: opts.primary.model ?? DEFAULT_MODEL };
  }

  /** 读取会话历史(按 seq 升序) */
  private loadHistory(sessionId: string): ChatMessage[] {
    const rows = this.deps.db.prepare(
      'SELECT seq, role, content, reasoning, tool_name, tool_input, tool_call_id, tool_ok FROM messages' +
      ' WHERE session_id = ? ORDER BY seq'
    ).all(sessionId) as unknown as Array<{
      seq: number; role: string; content: string; reasoning: string | null;
      tool_name: string | null; tool_input: string | null; tool_call_id: string | null;
      tool_ok: number | null;
    }>;
    const out: ChatMessage[] = [];
    for (const r of rows) {
      if (r.role === 'tool') {
        out.push({
          role: 'tool',
          content: r.content,
          toolName: r.tool_name ?? undefined,
          toolCallId: r.tool_call_id ?? undefined,
          toolOk: r.tool_ok !== 0
        });
        continue;
      }
      if (r.tool_name) {
        let input: unknown = {};
        if (r.tool_input) {
          try { input = JSON.parse(r.tool_input); } catch { input = { _raw: r.tool_input }; }
        }
        out.push({
          role: 'assistant',
          content: '',
          toolName: r.tool_name,
          toolInput: input,
          toolCallId: r.tool_call_id ?? undefined
        });
        continue;
      }
      if (r.content) {
        out.push({
          role: r.role === 'assistant' ? 'assistant' : 'user',
          content: r.content,
          reasoning: r.reasoning ?? undefined
        });
      }
    }
    return out;
  }

  private nextSeq(sessionId: string): number {
    const row = this.deps.db.prepare(
      'SELECT count(*) AS c FROM messages WHERE session_id = ?'
    ).get(sessionId) as { c: number };
    return row.c + 1;
  }

  /**
   * 上下文压缩:估算 token 数,超阈值时把最早的消息替换成一条摘要。
   * 估算按「中文字符 ≈ 1 token,英文 ≈ 0.25 token」的粗略规则,足够触发阈值。
   */
  private async compressIfNeeded(
    sessionId: string,
    history: ChatMessage[]
  ): Promise<{ messages: ChatMessage[]; compressed: number }> {
    const limit = PARAMS.tokenBudget * PARAMS.compressionRatio;
    const estimate = (m: ChatMessage): number => {
      let n = 0;
      for (const ch of m.content) {
        n += /[一-鿿]/.test(ch) ? 1 : 0.25;
      }
      return n;
    };

    let total = history.reduce((sum, m) => sum + estimate(m), 0);
    if (total <= limit) return { messages: history, compressed: 0 };

    // 从最早开始丢弃,直到降到阈值的 70%
    const target = limit * 0.7;
    let start = 0;
    while (start < history.length && total > target) {
      total -= estimate(history[start]!);
      start++;
    }

    const dropped = history.slice(0, start);
    const kept = history.slice(start);
    // 轮数按 user 消息算:dropped.length 是消息条数,报成"轮"会把数量夸大近一倍
    const rounds = dropped.filter((m) => m.role === 'user').length;
    // 配了辅助模型就用它写摘要;没配或调用失败,退回字符串拼接
    const aux = this.auxDeps();
    const summaryText = aux
      ? await summarizeDropped(aux, dropped, rounds)
      : [
        '[上下文压缩] 早期 ' + rounds + ' 轮对话已摘要:「' +
        dropped.map((m) => m.content.slice(0, 40)).join(' / ').slice(0, 600) + '」'
      ].join('');

    return {
      messages: [{ role: 'user', content: summaryText }, ...kept],
      compressed: rounds
    };
  }

  /**
   * 用户可配的数值(设置里没配就用 PARAMS 的默认值)。
   *
   * PARAMS 仍是默认值的唯一真源(规格 §6.2),设置只是覆盖层。
   */
  private numSetting(key: 'requestTimeoutMs' | 'modelRetryCount' | 'circuitBreakerThreshold', fallback: number): number {
    const v = Number(this.deps.settings?.get()[key]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  }

  /** 单次模型请求超时(毫秒) */
  private requestTimeoutMs(): number {
    return this.numSetting('requestTimeoutMs', PARAMS.requestTimeoutMs);
  }

  /** 模型失败后的重试次数 */
  private modelRetryCount(): number {
    return this.numSetting('modelRetryCount', PARAMS.modelRetryCount);
  }

  /** 连续失败多少次熔断 */
  private circuitBreakerThreshold(): number {
    return this.numSetting('circuitBreakerThreshold', PARAMS.circuitBreakerThreshold);
  }

  /** 辅助模型要用的依赖(没配凭据/设置就退化成没有辅助模型) */
  private auxDeps(): AuxDeps | null {
    const credentials = this.deps.credentials;
    const settings = this.deps.settings;
    if (!credentials || !settings) return null;
    return { providers: this.deps.providers, credentials, settings };
  }

  /** 会话标题:第一轮结束后用辅助模型起一个;失败保留默认标题 */
  private async generateTitle(sessionId: string, firstUserText: string): Promise<void> {
    const deps = this.auxDeps();
    if (!deps) return;
    const title = await makeTitle(deps, firstUserText);
    if (!title) return;
    try {
      this.deps.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, sessionId);
    } catch {
      // 写不回标题不影响会话
    }
  }

  private isOpen(providerId: string): boolean {
    const st = this.breakers.get(providerId);
    if (!st) return false;
    if (st.openUntil > Date.now()) return true;
    if (st.openUntil > 0 && st.openUntil <= Date.now()) {
      // 半开:清零失败计数,放一次试探请求
      st.openUntil = 0;
      st.failures = 0;
    }
    return false;
  }

  private recordFailure(providerId: string): void {
    const st = this.breakers.get(providerId) ?? { failures: 0, openUntil: 0 };
    st.failures++;
    if (st.failures >= this.circuitBreakerThreshold()) {
      // 熔断 60 秒
      st.openUntil = Date.now() + 60_000;
    }
    this.breakers.set(providerId, st);
  }

  private recordSuccess(providerId: string): void {
    this.breakers.set(providerId, { failures: 0, openUntil: 0 });
  }

  /** 供测试用:查询某 provider 的熔断状态 */
  breakerState(providerId: string): BreakerState | undefined {
    return this.breakers.get(providerId);
  }
}
