/**
 * 决策记录的**类型层**断言。
 *
 * 账本里 requests.decision 有两种形状:AI/规则兜底的 `DecisionRecord`
 * 与客户端钉住的 `PinnedDecisionRecord`,联合是 `AnyDecisionRecord`。
 *
 * **判别器必须是 source** —— 这条盯的就是它:
 *   - 收窄到 'pinned' 之后,difficulty 的类型**就是** ''(不是 '' | Difficulty);
 *   - 收窄之后 `latencyMs` **不可访问**(钉住记录压根没这个字段 ——
 *     照着写会渲染出「决策耗时:undefinedms」这种假话);
 *   - 「难度是 easy、来源是 pinned、有耗时」这种**不可能存在的记录编译不过**。
 *
 * 这些断言由 **npm run type-check** 验(type-check 把 tests 工程也编一遍);
 * vitest 那边只负责让这个文件是一个合法的测试文件 + 跑一遍运行时形状。
 *
 * **为什么不能只靠注释**:上一轮的注释写「判别器只有 source」,
 * 而类型层其实分不开(两个成员都接受 source:'pinned')——
 * 注释说的比类型允许的更宽,就是假话。所以这里把它钉成断言。
 */
import { describe, expect, it } from 'vitest';
import type {
  AiDecisionSource,
  AnyDecisionRecord,
  DecisionRecord,
  Difficulty,
  PinnedDecisionRecord
} from '@hermes/router-core';

/** 类型层断言:这一行编译不过就红。 */
type Expect<T extends true> = T;

/** 严格的类型相等(不是 extends 的宽松相等)。 */
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false;

/**
 * 收窄到 pinned 那一支之后,difficulty 的类型**就是** ''。
 *
 * ⚠ **这一条不守判别器**:把 `DecisionRecord.source` 放宽到含 'pinned',
 * `Extract` 仍然只挑中 `PinnedDecisionRecord`(它的 source 是字面量
 * 'pinned',整个成员都赋给 `{source:'pinned'}`;而 `DecisionRecord` 的
 * source 是个联合,赋不上去)—— 这条断言在那种变异下**照样是绿的**。
 *
 * 它守的是另一件事:**有人把钉住记录的 difficulty 改成了 Difficulty**。
 * 守判别器的是下面那三条(见 `narrowing` 与 `impossible`)。
 */
type PinnedDifficulty = Extract<AnyDecisionRecord, { source: 'pinned' }>['difficulty'];
export type _PinnedDifficultyIsEmpty = Expect<Equal<PinnedDifficulty, ''>>;

/**
 * 收窄到 AI 那一支之后,difficulty 是 Difficulty。
 *
 * 注意这里用 `AiDecisionSource`(= 'ai' | 'rule_fallback')而不是字面量 'ai':
 * `Extract` 是按「成员能不能赋给这个类型」挑的,而 `DecisionRecord.source`
 * 是那两者的联合 —— 拿 'ai' 去挑,DecisionRecord 整个会被挑掉(得到 never)。
 */
type AiDifficulty = Extract<AnyDecisionRecord, { source: AiDecisionSource }>['difficulty'];
export type _AiDifficultyIsDifficulty = Expect<Equal<AiDifficulty, Difficulty>>;

/** 钉住那一支没有 latencyMs —— 有的话消费方会照着渲染出假话。 */
type PinnedLatency = Extract<AnyDecisionRecord, { source: 'pinned' }> extends {
  latencyMs: unknown;
}
  ? true
  : false;
export type _PinnedHasNoLatency = Expect<Equal<PinnedLatency, false>>;

/**
 * 控制流收窄也要成立 —— 这才是消费方真正写的代码。
 *
 * **整个文件里守判别器的就是这三条**(判别器失效时各自变红):
 *   1. `_AiDifficultyIsDifficulty`(上面那条类型别名)——
 *      `DecisionRecord.source` 一旦含 'pinned',它就整个被挑掉,结论变 never;
 *   2. **这个函数**:收窄成 ''(失效时是 '' | Difficulty,赋给 '' 编译不过);
 *      `latencyMs` 在 pinned 分支里不可访问(@ts-expect-error 变「未使用」);
 *      另一支仍能拿到 Difficulty 与 number。
 *   3. 下面那个 `impossible` 记录(@ts-expect-error 变「未使用」)。
 *
 * ⚠ **另外两条守的是别类改动,别把它们算进判别器的账上** ——
 * 它们在判别器失效时**照样是绿的**:
 *   - `_PinnedDifficultyIsEmpty`:有人把钉住记录的 difficulty 扩成 Difficulty;
 *   - `_PinnedHasNoLatency`:有人给 `PinnedDecisionRecord` 补了 latencyMs。
 */
function narrowing(rec: AnyDecisionRecord): void {
  if (rec.source === 'pinned') {
    const difficulty: '' = rec.difficulty;
    // @ts-expect-error 钉住那一跳压根没有决策跳:账本记录里没有 latencyMs 这个字段
    rec.latencyMs;
    void difficulty;
  } else {
    const difficulty: Difficulty = rec.difficulty;
    const latencyMs: number = rec.latencyMs;
    void difficulty;
    void latencyMs;
  }
}

/**
 * 不可能存在的记录:钉住的那一跳难度是空串、也没有耗时。
 *
 * 这一条在判别器失效时反而会**编译通过**(DecisionSource 含 'pinned'),
 * 于是上面的 @ts-expect-error 变成「未使用」→ 编译报错 → 测试红。
 */
const impossible: DecisionRecord = {
  difficulty: 'easy',
  // @ts-expect-error 钉住不是一种决策来源 —— 这一条记录不可能存在
  source: 'pinned',
  preferredModel: 'minimax-m31-flash',
  reason: '客户端指定模型',
  confidence: 0.9,
  promptVersion: 'decision-prompt/v5',
  fallbackReason: '',
  workers: [],
  workersReason: '',
  paramsReason: '',
  latencyMs: 12
};

/** 运行时的那一份钉住记录:字段与 PinnedDecisionRecord 一一对应。 */
const pinnedRecord: PinnedDecisionRecord = {
  difficulty: '',
  source: 'pinned',
  preferredModel: 'minimax-m31-flash',
  reason: '客户端指定模型',
  confidence: 0,
  promptVersion: '',
  fallbackReason: '',
  workers: [],
  workersReason: '',
  paramsReason: ''
};

describe('决策记录的类型层契约', () => {
  it('两种形状按 source 分得开(运行时)', () => {
    // 运行时没什么好断言的 —— 这条的价值在**编译期**:
    // 上面的类型注解与 @ts-expect-error 由 npm run type-check 盯着。
    // 这里只保证:这个文件确实是一个测试文件,且两种形状都跑得起来。
    narrowing(pinnedRecord);
    narrowing({
      difficulty: 'easy',
      source: 'ai',
      preferredModel: 'minimax-m31-flash',
      reason: '任务简单',
      confidence: 0.9,
      promptVersion: 'decision-prompt/v5',
      fallbackReason: '',
      workers: [],
      workersReason: '',
      paramsReason: '',
      latencyMs: 12
    });
    expect(typeof narrowing).toBe('function');
  });

  it('钉住的那一份记录里没有耗时这个字段', () => {
    // 与类型层的断言是同一件事的运行时一面:
    // 钉住记录**没有** latencyMs —— 界面读不到就整项不显示,
    // 补一个 0 会显示「决策耗时:0ms」(读着像「判了一次、用了 0 秒」)。
    expect('latencyMs' in pinnedRecord).toBe(false);
    expect(pinnedRecord.difficulty).toBe('');
    expect(pinnedRecord.source).toBe('pinned');
  });
});
