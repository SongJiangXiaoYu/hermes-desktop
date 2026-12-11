/**
 * 决策内核:特征提取、结论校验、规则兜底选型。
 *
 * 铁律:这个文件里不许有任何 IO(不读文件、不发请求、不读环境变量)。
 * 纯逻辑才能被两端共用、才能被单测覆盖 —— 决策层最容易出的错就是
 * 「AI 说什么都信」,而校验必须处处可测。
 */
import {
  tierAllowedFor,
  type Difficulty,
  type Role,
  type Tier
} from './types.js';
import {
  MAX_TOKENS_LIMIT,
  TEMPERATURE_MAX,
  TEMPERATURE_MIN
} from './request-validation.js';

/** 一条消息的最小形状 —— messages 载荷是 unknown,这里只取用得到的字段。 */
export interface RawMessage {
  role?: unknown;
  content?: unknown;
  [key: string]: unknown;
}

/** 从任务里量出来的信号。确定性、可复现 —— 同一份载荷永远量出同一组数。 */
export interface DecisionFeatures {
  /** 最后一条用户消息的字符数 */
  msgLen: number;
  /** 是否含代码块、文件路径、命令行、函数名等技术性内容 */
  hasCode: boolean;
  /** 是否含多步要求(序列词出现 ≥2 次,或 ≥3 个并列项) */
  multiStep: boolean;
  /** 已有上下文的估算 token 数(4 字符 ≈ 1 token) */
  ctxTokens: number;
  /** 历史里工具调用的次数 */
  toolCalls: number;
  /** 上一轮是否出现过失败 */
  prevFailed: boolean;
  /** 对话轮数(用户消息条数) */
  turn: number;
}

/** 候选模型 —— AI 只能在这里面挑。 */
export interface DecisionCandidate {
  id: string;
  provider: string;
  model: string;
  tier: Tier;
  ctxWindow: number;
  supportsTools: boolean;
  /** 一句属实的能力说明,给 AI 看;空串就当没有 */
  desc: string;
}

/**
 * 推理深度的合法取值 —— **这一份是真源**。
 *
 * 决策给的 effort 与 core 的 ProviderRequest.effort 是同一个词表:
 * 抄一份的话,两边会各自漂移(一边加了 'ultra',另一边认不出来,
 * 于是那个值被当成非法丢掉 —— 决策模型白填了)。
 */
export const DECISION_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 推理深度。 */
export type DecisionEffort = (typeof DECISION_EFFORTS)[number];

/**
 * 决策给的参数 —— **每一项都可以省掉**。
 *
 * 「不确定就别填」是硬要求:填了就会被用到上游请求上。
 * 三个字段各管各的,填一个就只影响那一个。
 */
export interface DecisionParams {
  /** 采样温度(0~2,与请求校验器同一份上下界) */
  temperature?: number;
  /** 输出上限(正整数) */
  maxTokens?: number;
  /** 推理深度 */
  effort?: DecisionEffort;
}

/**
 * 编排模式:单模型 / 并行 / 串行。
 *
 * - `single`  —— 只有总指挥,一件事它自己干完;
 * - `parallel` —— 几件活各自独立,可以**同时**做;
 * - `serial`  —— 几步要**按顺序**做,后一步的输入是前一步的结论。
 */
export type OrchestrationMode = 'single' | 'parallel' | 'serial';

/** AI 给的结论。 */
export interface DecisionOutput {
  difficulty: Difficulty;
  preferredModel: string;
  reason: string;
  confidence: number;
  /**
   * 参数填充(可省)。
   *
   * **不确定就别填** —— 填了就会被用在上游请求上。
   */
  params?: DecisionParams;
  /**
   * 编排模式(可省):单模型 / 并行 / 串行。
   */
  mode?: OrchestrationMode;
}

/**
 * 结论从哪来 —— **线上取值词表**:元数据行的 `decision_source` 可能出现的三个值。
 *
 * - `ai`           —— AI 判的;
 * - `rule_fallback` —— 规则兜底选的(降级,要如实告知);
 * - `pinned`       —— 客户端点名要这个模型(那一跳压根没有决策跳)。
 *
 * ⚠ **它只是把词表写下来,没有任何运行时校验**:
 * 线上那一侧(`decision_source` 字段、响应头)读到的**全是裸 `string`** ——
 * 没有任何运行时代码按这个类型校验过。它是给人看的词表,不是一道关。
 *
 * **这是线上词表,不是「一条决策」的来源类型**:'pinned' 不是一种决策 ——
 * 钉住的那一跳压根没发决策跳,它存的是 `PinnedDecisionRecord`(见下)。
 * 决策记录自己的来源类型是 `AiDecisionSource`,**与本表各写各的**(见下)。
 */
export type DecisionSource = 'ai' | 'rule_fallback' | 'pinned';

/**
 * **一条决策记录**的来源:只有 AI 判的与规则兜底的两种。
 *
 * 为什么不用 `Exclude<DecisionSource,'pinned'>` 派生:**方向反了**。
 * 那写法是「线上词表减去 pinned」—— 下一个人往线上词表里加一个**非决策**取值
 * (比如 'manual'),它会**静默变成合法的 `DecisionRecord.source`**,
 * 一路混进账本与界面。所以这里是**显式联合**:两份词表彻底独立。
 *
 * 收窄它(而不是把 'pinned' 也塞进 `DecisionRecord`)有一个直接好处:
 * `AnyDecisionRecord` 才**真的能按 source 判别** ——
 *   if (rec.source === 'pinned') → `PinnedDecisionRecord`(没有 latencyMs)
 * 不收窄的话,两个联合成员都接受 source:'pinned',类型层就分不开:
 * 收窄之后,钉住记录里的 `latencyMs` 连访问都访问不到
 * (照着写会渲染出「决策耗时:undefinedms」这种假话)。
 */
export type AiDecisionSource = 'ai' | 'rule_fallback';

/**
 * 降级原因的取值清单 —— **这一份是真源**。
 *
 * 以前这个清单只存在于本文件的注释里,界面与测试各抄一份 ——
 * 抄的那份必然漂移(加一个原因忘了改界面,界面就显示裸标签)。
 *
 * 导出成常量之后:
 *   - 界面(settingsModel.ts)按它保证每个原因都有中文说法;
 *   - 测试按它逐条核对,少一个就会红。
 *
 * 「主动没发」的那几个(见 `DECISION_FALLBACK_NOT_SENT`)与「发了但没拿到
 * 可用结论」的那几个,代价方向不同:前者那一跳没有 token、没有钱,
 * 后者可能已经花了钱。界面要分开说。
 */
export const DECISION_FALLBACK_REASONS = [
  'ai_timeout',
  'ai_unreachable',
  'ai_unparseable',
  'ai_violated_pool',
  'ai_invalid_difficulty',
  'ai_invalid_confidence',
  'ai_tier_mismatch',
  'no_upstream_key',
  'no_decision_model',
  'no_candidates',
  'upstream_cooling',
  'model_not_found',
  'ai_invalid_workers',
  'ai_too_many_workers'
] as const;

/** 降级原因的类型。 */
export type DecisionFallbackReason = (typeof DECISION_FALLBACK_REASONS)[number];

/**
 * 「主动没发」的那一类:那一跳压根没发出去,没有 token、没有钱。
 *
 * 与「发了但没拿到可用结论」分开 —— 后者可能已经产生了费用。
 */
export const DECISION_FALLBACK_NOT_SENT = [
  'no_upstream_key',
  'no_decision_model',
  'no_candidates',
  'upstream_cooling'
] as const;

/** 落账与回传用的决策记录。 */
export interface DecisionRecord {
  difficulty: Difficulty;
  /**
   * 结论来源:**只有 AI 判的与规则兜底的**。
   *
   * 钉住的那一跳不是决策记录(它压根没有决策跳)——
   * 见 `PinnedDecisionRecord`。
   */
  source: AiDecisionSource;
  /** AI 点名的首选模型(被规则否决时也如实记着) */
  preferredModel: string;
  reason: string;
  confidence: number;
  promptVersion: string;
  /**
   * 降级原因;没降级就是空串。
   *
   * 取值清单见 `DECISION_FALLBACK_REASONS`(这一份是真源,别处再抄一遍就会漂):
   *   ai_timeout            决策那一跳超时
   *   ai_unreachable        决策那一跳连不上上游,或上游返回了非 2xx
   *   ai_unparseable        决策输出不是对象 / 缺必填字段
   *   ai_violated_pool      AI 点名了候选池之外的模型
   *   ai_invalid_difficulty AI 给的难度不合法
   *   ai_invalid_confidence AI 给的置信度不合法
   *   ai_tier_mismatch      池里有相容档位,AI 却选了别的档位
   *   no_upstream_key       没有上游密钥,那一跳压根没发出去(不是失败)
   *   no_decision_model     没有可用的决策模型,那一跳没发
   *   no_candidates         这个角色一个候选模型都没有,那一跳没发
   *                         —— 决策记录**会落进账本**(chat.ts 先记账再 503),
   *                            界面上能看到「这一跳压根没发出去」。
   *   upstream_cooling      所有已配密钥的上游都在熔断冷却中,这一跳没发
   *                         —— 端点连着挂了,熔断器把它临时踢出了候选池。
   *                            冷却期结束就自动恢复,不需要用户做任何事。
   *   model_not_found       校验过了,但选中的模型在模型表里找不到
   *   ai_invalid_workers    AI 给的分工不合法(不是数组、job 是空的,
   *                         或点名了批量档之外的模型)
   *   ai_too_many_workers   AI 给的分工超过上限(MAX_WORKERS)——
   *                         每个分工都是一次真实的子代理调用,超了就是烧钱
   *
   * 界面的中文文案要覆盖全部 14 个 —— 少一个就有一类降级显示成裸标签。
   * 注意区分两类:
   *   no_upstream_key / no_decision_model / no_candidates / upstream_cooling
   *     —— 「主动没发」,不是「决策失败」。那一跳没有 token、没有钱。
   *     (其中 no_candidates 只出现在内存态,见上。)
   *   其余十个 —— 「发了但没拿到可用结论」,那一跳可能已经花了钱。
   */
  fallbackReason: string;
  /**
   * 批量分工。空数组 = 这次没有分工(只有总指挥)。
   *
   * 记在决策记录里,是为了账本上能看见「这次派了哪几活」。
   */
  workers: RoleAssignment[];
  /**
   * 分工被丢弃的原因;没丢就是空串。
   *
   * 丢了必须记下来 —— 分工被无声地扔掉,用户会以为编排生效了。
   *
   * **它与 fallbackReason 是两件事,不能并成一个**:
   *   fallbackReason = 这次决策**整体**退化了(退回规则兜底);
   *   workersReason = 总指挥**仍然被采纳**,只是**分工那部分**被丢弃。
   * 分工写坏了不该把总指挥一起丢掉 —— 总指挥的选择是独立成立的。
   */
  workersReason: string;
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * 与 workersReason 同一个口径:**丢了必须记下来** ——
   * 参数被无声地扔掉,用户会以为决策给的那份参数生效了
   * (界面上看不出「填了但没用上」这件事)。
   *
   * 它与另外两个原因是**三件事**,不能并成一个:
   *   fallbackReason = 这次决策**整体**退化了(退回规则兜底);
   *   workersReason  = **分工**那部分被丢弃,总指挥仍然被采纳;
   *   paramsReason   = **参数**那部分被丢弃,其余照旧。
   */
  paramsReason: string;
  /**
   * 决策填的参数(已校验:越界的那些已经被丢掉,不在这里)。
   *
   * 缺 = 这次决策没有填任何参数。
   */
  params?: DecisionParams;
  /**
   * 编排模式:单模型 / 并行 / 串行。
   *
   * 缺 = 这一跳没有模式(规则兜底,或者压根没有分工)。
   */
  mode?: OrchestrationMode;
  /** 决策那一跳耗时(毫秒) */
  latencyMs: number;
  /**
   * 这次没有再调模型 —— 结论是复用缓存里的上一次判断。
   *
   * 有它才说得清「为什么这一行没有决策模型、没有 token、却有一条结论」:
   * 那一跳压根没发出去(钱是上一次付的)。
   */
  cached?: boolean;
}

/**
 * 钉住那一跳的记录形状:客户端点名要这个模型,那一跳压根没有决策跳。
 *
 * 与 `DecisionRecord` 的差别**类型层有 6 处**,每一处都是**事实**:
 *   1. `difficulty` 是空串 —— 压根没判过难度(填 'easy' 那是编一个结论出来);
 *   2. `promptVersion` 是空串 —— 压根没发决策跳,没有提示词版本;
 *   3. `fallbackReason` 是空串 —— 没降级(那一跳压根没发,谈不上降级);
 *   4. `workers` 是空数组 —— 没有分工;
 *   5. **没有 latencyMs** —— 那一跳压根没发,写 0 会被读成「判了一次、用了 0 秒」;
 *   6. **没有 cached** —— 没有「复用上一次的结论」这回事(那一跳压根没发)。
 *
 * **不要给它补 latencyMs**:界面是「有这一项就显示『决策耗时:Nms』」,
 * 补 0 会显示「决策耗时:0ms」,与「未发起决策」的真实口径冲突
 * (界面那一句原话:缺就是缺,不补 0 —— 补零值会把「读不到」伪装成「真的是 0ms」)。
 */
export interface PinnedDecisionRecord {
  difficulty: '';
  source: 'pinned';
  preferredModel: string;
  reason: string;
  confidence: number;
  promptVersion: '';
  fallbackReason: '';
  workers: [];
  workersReason: string;
  paramsReason: string;
}

/**
 * 账本 requests.decision 列里可能出现的两种形状。
 *
 * **判别器只有 `source`**,而且**类型层也真能按它判别**
 * (`DecisionRecord.source` 不含 'pinned',两个成员互斥):
 *   if (rec.source === 'pinned') → `PinnedDecisionRecord`(难度是空串、没有 latencyMs)
 *   否则                        → `DecisionRecord`
 *
 * 这条断言有类型层测试盯着:
 * `tests/unit/router-decision-record-types.test.ts`(由 npm run type-check 验)。
 */
export type AnyDecisionRecord = DecisionRecord | PinnedDecisionRecord;

/** 难度对应的档位偏好,按顺序取第一个可用的。 */
export const DIFFICULTY_TIER_PREFERENCE: Record<Difficulty, Tier[]> = {
  easy: ['fast', 'balanced', 'flagship'],
  normal: ['balanced', 'flagship', 'fast'],
  hard: ['flagship', 'balanced', 'fast']
};

/** 代码块。 */
const CODE_FENCE = /```/;
/** 文件路径:含斜杠且带扩展名,或 Windows 盘符路径。 */
const FILE_PATH = /(?:[A-Za-z]:\\|\.{0,2}\/)?[\w.\-]+\/[\w.\-]+\.\w{1,6}\b/;
/** 命令行:行首是常见命令。 */
const SHELL_CMD = /^\s*(?:npm|pnpm|yarn|git|ls|cd|cp|mv|rm|python3?|node|deno|curl|wget|docker|docker-compose|kubectl|make|cargo|go|java|mvn|gradle|psql|mysql|redis-cli)\s+/m;
/** 函数调用:标识符后跟左括号。 */
const FUNCTION_CALL = /\b[A-Za-z_][\w]*\s*\(/;
/**
 * 多步序列词(全局正则:要数的是「出现几次」,不是「有没有」)。
 *
 * 「最后」这类词本身是常见词 —— 单个出现说明不了多步:
 * 「最后的结果是什么」只是一句问句,按「出现过就算」会被判成多步,
 * 难度于是直接上 hard,任务被路由到更贵的档位。
 * 所以判据是「出现 ≥2 次」(见 sequenceWordCount)。
 */
const SEQUENCE_WORD = /首先|然后|接着|最后|第[一二三四五六七八九十]|依次|再然后|之后先/g;
/** 失败标记 —— 工具输出或助手回复里出现即算失败。 */
const ERROR_MARK = /(?:^|[\s(])(?:Error|ERROR|Traceback|ENOENT|EACCES|failed|Failed|失败|报错|异常)/;
/** 助手的认输措辞。 */
const APOLOGY_MARK = /抱歉|无法完成|没能|未成功|做不到/;
/**
 * 用户表达否定 / 要求返工的措辞(规格 §7.2 的「或用户表达了否定」)。
 *
 * **收窄的判据(2026-11-23,R1)**:否定词必须**独立成句** ——
 * 前面是句首或标点(可以带一个「这/那/它/你」),后面是标点、空白或句末。
 *
 * 为什么收窄:宽松的子串匹配会把「把不对的地方改好」「写错了文档」
 * 「这个方案不行吗?」当成否定反馈 —— 那会让难度直接上 hard,
 * 任务被路由到旗舰档,**一次多收一倍旗舰价**(实测)。
 *
 * 宁可漏判也不能误判:漏判只是这一轮又走便宜档(可能白错一轮),
 * 误判是直接多收用户的钱 —— 这一轮的口径与 R0 相反,是用户定的。
 */
/** 否定词的前边界:句首或标点/空白之后。 */
const NEGATION_PREFIX = '(?:^|[，,。!！?？;；\\s])(?:这|那|它|你)?';
/** 否定词的后边界:标点/空白之后或句末 —— 后面跟着「的/了/吗」就不是否定反馈。 */
const NEGATION_SUFFIX = '(?:[，,。!！?？;；\\s]|$)';
/** 独立成句的否定:不对 / 不行 / 错了 / 不能用。 */
const USER_NEGATION_STANDALONE = new RegExp(
  NEGATION_PREFIX + '(?:不对|不行|错了|不能用)' + NEGATION_SUFFIX
);
/**
 * 明确要求返工的措辞:本身就是独立动词,没有歧义,不需要边界。
 * 「重来」「重做」「再改」「不是这个」「不是我要的」照旧认。
 */
const USER_REWORK = /重来|重做|再改|不是这个|不是我要的/;

/** 这次的消息是不是在否定上一轮? */
function isNegation(task: string): boolean {
  return USER_NEGATION_STANDALONE.test(task) || USER_REWORK.test(task);
}

/** 把消息内容压成纯文本 —— content 可能是字符串,也可能是多模态分片数组。 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const t = (part as { text?: unknown }).text;
          if (typeof t === 'string') return t;
        }
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * 序列词出现次数。
 *
 * 用全局 match 而不是 test:match 每次都把 lastIndex 归零,重复调用安全;
 * 带 /g 的 test 会留下 lastIndex,第二次调用会漏词。
 */
function sequenceWordCount(text: string): number {
  return (text.match(SEQUENCE_WORD) ?? []).length;
}

/** 并列项个数:中文顿号数 +1,或列表行数。 */
function parallelItems(text: string): number {
  const dun = (text.match(/、/g) ?? []).length;
  const lines = text
    .split(/\r?\n/)
    .filter((l) => /^\s*(?:[-*·]|\d+[.、)]|[（(]\d+[）)]|[a-zA-Z][.)])\s+\S/.test(l));
  return Math.max(dun + 1, lines.length);
}

/**
 * 从 messages 载荷里量出决策信号。
 *
 * 载荷形状不确定(可能是 undefined、可能不是数组)时给零值,不抛错 ——
 * 决策失败应该走兜底,不该把整个请求打挂。
 */
export function extractFeatures(messages: unknown): DecisionFeatures {
  const list = Array.isArray(messages) ? (messages as RawMessage[]) : [];
  const norm = list.map((m) => ({
    role: typeof m?.role === 'string' ? m.role : '',
    content: messageText(m?.content)
  }));

  let lastUserIdx = -1;
  for (let i = norm.length - 1; i >= 0; i--) {
    const m = norm[i];
    if (m && m.role === 'user') { lastUserIdx = i; break; }
  }
  const lastUser = lastUserIdx >= 0 ? norm[lastUserIdx] : undefined;
  const task = lastUser ? lastUser.content : '';

  // 已有上下文 = 最后一条用户消息之前的全部内容
  const ctxChars = norm
    .slice(0, lastUserIdx >= 0 ? lastUserIdx : norm.length)
    .reduce((sum, m) => sum + m.content.length, 0);

  const toolMessages = norm.filter((m) => m.role === 'tool');
  const toolFailed = toolMessages.some((m) => ERROR_MARK.test(m.content));
  const lastAssistant = [...norm].reverse().find((m) => m.role === 'assistant');
  const assistantFailed = lastAssistant
    ? ERROR_MARK.test(lastAssistant.content) || APOLOGY_MARK.test(lastAssistant.content)
    : false;
  // 规格 §7.2:prevFailed = 工具报错 / 助手认输 / 用户表达了否定。
  // 用户的否定落在最后一条用户消息里(「不对,重来」正是在否定上一轮的结果)。
  const userNegated = isNegation(task);

  return {
    msgLen: task.trim().length,
    hasCode:
      CODE_FENCE.test(task) ||
      FILE_PATH.test(task) ||
      SHELL_CMD.test(task) ||
      FUNCTION_CALL.test(task),
    multiStep: sequenceWordCount(task) >= 2 || parallelItems(task) >= 3,
    ctxTokens: Math.ceil(ctxChars / 4),
    toolCalls: toolMessages.length,
    prevFailed: toolFailed || assistantFailed || userNegated,
    turn: norm.filter((m) => m.role === 'user').length
  };
}

/**
 * 规则兜底的难度判定 —— 纯函数,永远可用。
 *
 * 判据沿用 R0 设计规格 §7.2 那一套信号:
 *   hard   ← 含代码 / 多步 / 上下文 > 30000 / 上一轮失败
 *   easy   ← 消息短、无代码、无多步、上下文 < 4000
 *   normal ← 其余
 *
 * 注意:这里**不实现**「只升不降」—— 那条规则需要会话状态,
 * 而 router 是无状态的(客户端每轮重发完整 messages)。
 * 「上轮失败」通过 prevFailed 这个输入信号体现,不靠服务端记状态。
 */
export function classifyDifficulty(f: DecisionFeatures): Difficulty {
  if (f.hasCode || f.multiStep || f.ctxTokens > 30000 || f.prevFailed) return 'hard';
  if (f.msgLen < 200 && !f.hasCode && !f.multiStep && f.ctxTokens < 4000) return 'easy';
  return 'normal';
}

/**
 * 规则兜底的档位选择。
 *
 * batch / escalate / judge 三个角色档位是固定的 —— 角色本身就是硬规则。
 * commander 才按难度挑。normal 在没有 balanced 档时宁可用 flagship:
 * normal 是「不是简单任务」,用 flash 容易做不好;用旗舰只是贵一点,做砸了更贵。
 *
 * 「固定」这件事不另抄一张角色→档位表:判据只用 tierAllowedFor 这一份
 * (角色→档位映射的唯一真源)—— 它给那三个角色只返回一个档位,它们就天然固定。
 */
export function tierForDifficulty(
  role: Role,
  difficulty: Difficulty,
  available: Tier[]
): Tier | null {
  const allowed = tierAllowedFor(role);
  // 角色只允许一个档位 → 难度不参与选择(角色本身就是硬规则)
  if (allowed.length === 1) {
    const only = allowed[0];
    return only !== undefined && available.includes(only) ? only : null;
  }
  for (const t of DIFFICULTY_TIER_PREFERENCE[difficulty]) {
    if (allowed.includes(t) && available.includes(t)) return t;
  }
  for (const t of allowed) {
    if (available.includes(t)) return t;
  }
  return null;
}

/** 结论校验的结果。ok=false 时 reason 是降级原因。 */
export type DecisionValidation =
  | { ok: true; value: DecisionOutput }
  | { ok: false; reason: string };

/**
 * 首选模型的档位与难度相容吗?
 *
 * 池里根本没有与该难度相容的档位时**不算违规**(例如池里只有 flagship,
 * AI 判 easy —— 那不是它判错,是池子就这一个选择)。
 *
 * 池里**有**相容档位时,必须选最好的那个:按 DIFFICULTY_TIER_PREFERENCE 的
 * 顺序取池里第一个相容档位,选中的档位必须等于它。
 * 「easy 却挑 flagship」算违规 —— 那是在用贵模型干简单活。
 */
export function tierCompatible(
  difficulty: Difficulty,
  tier: Tier,
  candidates: DecisionCandidate[]
): boolean {
  const present = new Set(candidates.map((c) => c.tier));
  const want = DIFFICULTY_TIER_PREFERENCE[difficulty];
  const best = want.find((t) => present.has(t));
  if (!best) return true;
  return tier === best;
}

/**
 * 校验 AI 的结论。
 *
 * 四条硬校验,任一不过就退回规则兜底,reason 是降级原因:
 *   ai_invalid_difficulty  难度不是合法枚举
 *   ai_violated_pool       点名了候选清单之外的模型
 *   ai_invalid_confidence  置信度不是 [0,1] 内的有限数
 *   ai_tier_mismatch       池里有相容档位却选了别的档位
 *   ai_unparseable         不是对象 / 缺必填字段
 */
export function validateDecision(
  raw: unknown,
  candidates: DecisionCandidate[]
): DecisionValidation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'ai_unparseable' };
  }
  const o = raw as Record<string, unknown>;

  const difficulty = o['difficulty'];
  if (difficulty !== 'easy' && difficulty !== 'normal' && difficulty !== 'hard') {
    return { ok: false, reason: 'ai_invalid_difficulty' };
  }

  const preferredModel = o['preferred_model'];
  if (typeof preferredModel !== 'string') {
    return { ok: false, reason: 'ai_unparseable' };
  }
  const hit = candidates.find((c) => c.id === preferredModel);
  if (!hit) return { ok: false, reason: 'ai_violated_pool' };

  const confidence = o['confidence'];
  if (
    typeof confidence !== 'number' ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    return { ok: false, reason: 'ai_invalid_confidence' };
  }

  if (!tierCompatible(difficulty, hit.tier, candidates)) {
    return { ok: false, reason: 'ai_tier_mismatch' };
  }

  const reason = typeof o['reason'] === 'string' ? o['reason'] : '';
  return { ok: true, value: { difficulty, preferredModel, reason, confidence } };
}

/**
 * 参数被丢弃的原因 —— **这一份是真源**。
 *
 * 与 DECISION_FALLBACK_REASONS 分开:那一份说的是「整轮决策退化了」,
 * 这一份说的是「参数这一项被丢了,其余照旧」—— 代价方向不同,修的地方也不同。
 */
export const DECISION_PARAM_REASONS = [
  'params_invalid',
  'temperature_invalid',
  'temperature_out_of_range',
  'max_tokens_invalid',
  'effort_invalid'
] as const;

/** 参数被丢弃的原因。 */
export type DecisionParamReason = (typeof DECISION_PARAM_REASONS)[number];

/** 参数解析的结果。 */
export interface ParamsParse {
  /** 合规的参数(越界的那些已经被丢掉,绝不留在里面) */
  params: DecisionParams;
  /** 被丢弃的原因;没丢就是空串(多项用 ';' 连开) */
  reason: string;
}

/**
 * 解析决策给的参数 —— **越界的丢掉并记原因**。
 *
 * 和「分工不合规只丢分工」是**同一个口径**:一项坏了只丢那一项,
 * 不把整份结论一起丢掉(总指挥与分工都还要用)。
 *
 * **绝不许把越界的值带到上游请求上** —— 被丢的值绝不进 params。
 * 上下界用请求校验器那一份(TEMPERATURE_MIN/MAX、MAX_TOKENS_LIMIT):
 * 调用方能填的,决策填的也该守同一道闸。
 */
export function parseParams(raw: unknown): ParamsParse {
  if (raw === undefined || raw === null) return { params: {}, reason: '' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { params: {}, reason: 'params_invalid' };
  }
  const o = raw as Record<string, unknown>;
  const params: DecisionParams = {};
  const reasons: string[] = [];

  const rawTemperature = o['temperature'];
  if (rawTemperature !== undefined && rawTemperature !== null) {
    if (typeof rawTemperature !== 'number' || !Number.isFinite(rawTemperature)) {
      reasons.push('temperature_invalid');
    } else if (rawTemperature < TEMPERATURE_MIN || rawTemperature > TEMPERATURE_MAX) {
      reasons.push('temperature_out_of_range');
    } else {
      params.temperature = rawTemperature;
    }
  }

  const rawMaxTokens = o['max_tokens'];
  if (rawMaxTokens !== undefined && rawMaxTokens !== null) {
    if (
      typeof rawMaxTokens !== 'number' ||
      !Number.isInteger(rawMaxTokens) ||
      rawMaxTokens <= 0 ||
      rawMaxTokens > MAX_TOKENS_LIMIT
    ) {
      reasons.push('max_tokens_invalid');
    } else {
      params.maxTokens = rawMaxTokens;
    }
  }

  const rawEffort = o['effort'];
  if (rawEffort !== undefined && rawEffort !== null) {
    if (
      typeof rawEffort !== 'string' ||
      !(DECISION_EFFORTS as readonly string[]).includes(rawEffort)
    ) {
      reasons.push('effort_invalid');
    } else {
      params.effort = rawEffort as DecisionEffort;
    }
  }

  return { params, reason: reasons.join(';') };
}

/**
 * 编排模式怎么定下来。
 *
 * AI 给的 mode 只在**与分工不矛盾**时照用:
 *   · 没有分工 → 只能是 single(没有可并、可串的活);
 *   · 有分工且 AI 说 serial → serial;
 *   · 有分工,AI 说 parallel / single / 说不清 → parallel。
 *
 * 最后一档为什么不是照抄 AI 的 single:AI 说单模型却又给了分工 —— 两者矛盾,
 * **以分工为准**(分工本身合法,不能因为它多就扔掉);真要单模型,下一轮
 * 不给分工就是了。
 *
 * 这么定的理由:**报出来的模式必须等于实际会怎么跑**。
 * 报 single 却照样并行派活,界面与总指挥都会被误导。
 */
export function resolveMode(raw: unknown, hasWorkers: boolean): OrchestrationMode {
  if (!hasWorkers) return 'single';
  return raw === 'serial' ? 'serial' : 'parallel';
}

/**
 * 上游请求体里参数那三个字段的名字 —— **一份真源**。
 *
 * 决策内部叫 effort,线上(OpenAI 兼容协议)叫 reasoning_effort ——
 * 两套名字只在这里对一次。
 */
const PARAM_BODY_FIELDS = {
  temperature: 'temperature',
  maxTokens: 'max_tokens',
  effort: 'reasoning_effort'
} as const;

/**
 * 参数填充:决策填的**只补调用方没给的**。
 *
 * 调用方显式给了的以**调用方**为准 —— 客户端的显式意图优先
 * (客户端点名要 temperature=0,决策不该把它改成 1)。
 *
 * 返回要写进上游请求体的那几个字段;一个都不用填就是空对象。
 */
export function fillParams(
  caller: { temperature?: unknown; max_tokens?: unknown; reasoning_effort?: unknown },
  decided: DecisionParams
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // null 与 undefined 都算「没给」—— 与请求校验器同一口径
  // (null 的意思是「这一项我不要」,不是「这一项我给了 null」)。
  const given = (v: unknown): boolean => v !== undefined && v !== null;
  if (decided.temperature !== undefined && !given(caller.temperature)) {
    out[PARAM_BODY_FIELDS.temperature] = decided.temperature;
  }
  if (decided.maxTokens !== undefined && !given(caller.max_tokens)) {
    out[PARAM_BODY_FIELDS.maxTokens] = decided.maxTokens;
  }
  if (decided.effort !== undefined && !given(caller.reasoning_effort)) {
    out[PARAM_BODY_FIELDS.effort] = decided.effort;
  }
  return out;
}

/**
 * 一次分工:干什么活、用哪个模型、为什么。
 *
 * 「分工」是批量档的活 —— 量大但不难。难的活留给总指挥。
 * 这条约束来自 tierAllowedFor('batch')(唯一真源),不在这里另抄一份映射。
 */
export interface RoleAssignment {
  /** 这一段活叫什么(人话,给总指挥看) */
  job: string;
  /** 干这个活的模型 id(模型表里的 id,不是上游 model 名) */
  model: string;
  /** 一句理由 */
  reason: string;
  /**
   * 串行时:这一步的输入来自哪一步(**那一段的 job 原文**)。
   *
   * 第一步没有上游 —— 空串或干脆没有这个字段。
   *
   * 指向的必须是**同一个编排里已存在**的 job:指向不存在的 → 那一条非法。
   */
  dependsOn?: string;
}

/**
 * 一次决策给出的完整编排:一个总指挥 + 若干批量分工。
 *
 * 数量不限(5~6 个是常态)—— 上限见 MAX_WORKERS。
 */
export interface Orchestration {
  /** 总指挥的模型 id */
  commander: string;
  /** 批量分工 */
  workers: RoleAssignment[];
  /** 整体理由 */
  reason: string;
}

/**
 * 分工数量上限。
 *
 * 每个分工都是一次真实的子代理调用 —— 上限是省钱,不是限制能力。
 */
export const MAX_WORKERS = 8;

/** 校验分工的结果。 */
export type WorkersValidation =
  | { ok: true; workers: RoleAssignment[] }
  | { ok: false; reason: 'ai_invalid_workers' | 'ai_too_many_workers' };

/**
 * 严格校验 AI 给的分工。
 *
 * workerPool 是批量档候选模型的 id 清单(来自 candidatesFor('batch'))——
 * 分工点名了清单外的模型,就是它越权了,不能照单全收。
 *
 * 「没有分工」是合法结果:简单任务就该只有总指挥。
 */
export function parseWorkers(
  raw: unknown,
  workerPool: string[],
  /**
   * 编排模式。串行时多一条校验:dependsOn 必须指向**在它自己之前**的那一步
   * (顺序有意义,指向前面的才是「上游」)。
   *
   * 默认 'parallel':不传模式时不按顺序校验(客户端读展示元数据走的就是这条路)。
   */
  mode: OrchestrationMode = 'parallel'
): WorkersValidation {
  if (raw === undefined || raw === null) return { ok: true, workers: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'ai_invalid_workers' };
  if (raw.length > MAX_WORKERS) return { ok: false, reason: 'ai_too_many_workers' };
  const workers: RoleAssignment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: 'ai_invalid_workers' };
    }
    const o = item as Record<string, unknown>;
    const job = typeof o['job'] === 'string' ? o['job'].trim() : '';
    const model = typeof o['model'] === 'string' ? o['model'].trim() : '';
    if (!job || !model || !workerPool.includes(model)) {
      return { ok: false, reason: 'ai_invalid_workers' };
    }
    const reason = typeof o['reason'] === 'string' ? o['reason'].trim() : '';
    // 依赖:**两个拼法都认** ——
    //   depends_on  : 模型给的那份原始输出(线上字段名,与 preferred_model 一样是 snake_case);
    //   dependsOn   : 内部形状(缓存里存的、元数据行 JSON 里带的都是这一份)。
    // 只认一个的话,另一条路上依赖会被**悄悄丢掉** —— 串行编排就变成了并行。
    const rawDependsOn = o['depends_on'] ?? o['dependsOn'];
    const dependsOn = typeof rawDependsOn === 'string' ? rawDependsOn.trim() : '';
    workers.push({ job, model, reason, ...(dependsOn ? { dependsOn } : {}) });
  }
  // dependsOn 的校验放在**第二遍**:它指向的是**别的**那一条的 job,
  // 第一遍没读完整个列表,判不了。
  //
  // 两条规则:
  //   ① 只能指向**同一个编排里已存在**的 job(指向不存在的 → 那一条非法);
  //   ② 串行模式下还必须指向**在它自己之前**的那一步(顺序有意义)。
  //
  // 一条非法就让**整份分工**作废 —— 与 parseWorkers 既有口径一致:
  // 宁可少给,也不能派一个必然失败的子代理(总指挥照旧被采纳,
  // 原因记在 workersReason 里)。
  for (let i = 0; i < workers.length; i++) {
    const current = workers[i];
    if (!current) continue;
    const dep = current.dependsOn;
    if (!dep) continue;
    const idx = workers.findIndex((w) => w.job === dep);
    if (idx < 0) return { ok: false, reason: 'ai_invalid_workers' };
    if (mode === 'serial' && idx >= i) return { ok: false, reason: 'ai_invalid_workers' };
  }
  return { ok: true, workers };
}

/**
 * 宽松读分工 —— 客户端读元数据行时用。
 *
 * 坏的条目跳过而不是整份作废:元数据是给人看的,一条读不出来不该把整份编排都抹掉。
 *
 * **它不校验模型是否还在候选池里** —— 这是设计如此:元数据行是**上一次**
 * 决策的结果,候选池可能已经变了(换了模型、撤了密钥)。
 *
 * **边界:它只用于「展示」,界面不得据此派活。**
 * 派活要走严格口径(parseWorkers):宽松读到的那个模型可能已经调不通了,
 * 照着派活就是派了一个必然失败的子代理。
 */
export function readWorkers(raw: unknown): RoleAssignment[] {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(data)) return [];
  const out: RoleAssignment[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const job = typeof o['job'] === 'string' ? o['job'].trim() : '';
    const model = typeof o['model'] === 'string' ? o['model'].trim() : '';
    if (!job || !model) continue;
    const reason = typeof o['reason'] === 'string' ? o['reason'].trim() : '';
    // 依赖:两个拼法都认(depends_on 是模型给的原始拼法,dependsOn 是内部形状)——
    // 少认一个,那一路的依赖就会被悄悄丢掉。
    const rawDependsOn = o['depends_on'] ?? o['dependsOn'];
    const dependsOn = typeof rawDependsOn === 'string' ? rawDependsOn.trim() : '';
    out.push({ job, model, reason, ...(dependsOn ? { dependsOn } : {}) });
  }
  return out;
}

/**
 * 长任务的字符数门槛。
 */
export const LONG_TASK_CHARS = 800;

/**
 * 验收门控:只对复杂/长任务验。
 *
 * 规则(三条,按顺序):
 *   1. 难任务(hard)一律验;
 *   2. 长任务(用户这一条消息 ≥ LONG_TASK_CHARS 字)一律验;
 *   3. 其余按难度:normal 验,easy 不验。
 *
 * 为什么不验 easy:一次验收是一次真实的上游调用,而「简单的一问一答」最不划算。
 */
export function shouldVerify(input: { difficulty: Difficulty; taskChars: number }): boolean {
  if (input.difficulty === 'hard') return true;
  if (input.taskChars >= LONG_TASK_CHARS) return true;
  return input.difficulty === 'normal';
}
