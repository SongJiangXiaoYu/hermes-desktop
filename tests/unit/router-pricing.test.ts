import { describe, expect, it } from 'vitest';
import {
  costOf, isPriced, parseRole, tierAllowedFor,
  type ModelSpec
} from '@hermes/router-core';
import { areModelsPriced, candidatesFor, decisionModel, ROUTER_MODELS } from '../../apps/router/src/models.js';
import { DECISION_MODEL_UNAVAILABLE } from '../../apps/router/src/constants.js';

const priced: ModelSpec = {
  id: 'test-model',
  provider: 'minimax',
  model: 'MiniMax-M3.1-Flash',
  tier: 'fast',
  currency: 'USD',
  costIn: 0.1,
  costOut: 0.2,
  ctxWindow: 200000,
  supportsTools: true,
  desc: '',
  source: 'https://example.invalid/pricing (2026-11-22)',
  enabled: true
};

describe('角色解析', () => {
  it('yueya/auto 是 commander', () => {
    expect(parseRole('yueya/auto')).toBe('commander');
  });
  it('yueya/batch 是 batch', () => {
    expect(parseRole('yueya/batch')).toBe('batch');
  });
  it('yueya/escalate 是 escalate', () => {
    expect(parseRole('yueya/escalate')).toBe('escalate');
  });
  it('yueya/judge 是 judge', () => {
    expect(parseRole('yueya/judge')).toBe('judge');
  });
  it('不是 yueya 前缀的模型名返回 null', () => {
    expect(parseRole('gpt-4o')).toBeNull();
    expect(parseRole('')).toBeNull();
  });
});

describe('角色可用档位', () => {
  it('commander 可以用 fast / balanced / flagship', () => {
    expect(tierAllowedFor('commander')).toEqual(['fast', 'balanced', 'flagship']);
  });
  /**
   * 三个「恒定角色」只用一档 —— 难度不参与。
   *
   * batch(批量)恒定用 fast 档:量大但不难的活,难度再高也不该烧旗舰的钱;
   * judge(验收)恒定用 balanced 档:判断力要够,拿旗舰去验收是浪费;
   * escalate(升级)恒定用 flagship 档。
   *
   * commander 是唯一由难度决定档位的角色。
   */
  it('batch 恒定用 fast 档', () => {
    expect(tierAllowedFor('batch')).toEqual(['fast']);
  });
  it('escalate 只能用 flagship 档', () => {
    expect(tierAllowedFor('escalate')).toEqual(['flagship']);
  });
  it('judge 恒定用 balanced 档', () => {
    expect(tierAllowedFor('judge')).toEqual(['balanced']);
  });
});

describe('调度成本计算', () => {
  it('输入与输出分开计价', () => {
    expect(costOf(priced, { inputTokens: 1000000, outputTokens: 0 })).toBeCloseTo(0.1, 6);
    expect(costOf(priced, { inputTokens: 0, outputTokens: 1000000 })).toBeCloseTo(0.2, 6);
  });

  it('零用量不花钱', () => {
    expect(costOf(priced, { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it('保留 10 位小数(一次决策才 $0.0000033,6 位会差 9%)', () => {
    // (1234*0.1 + 567*0.2)/1e6 = 0.0002368 —— 保留到 10 位就是它本身。
    expect(costOf(priced, { inputTokens: 1234, outputTokens: 567 })).toBe(0.0002368);
  });

  /**
   * 账本只有一个币种:美元。国内厂商官网价目用元,记账时折成美元。
   * 汇率写在 router-core 的 CNY_PER_USD(带出处),折算只在这一处做。
   */
  it('人民币价目折成美元(账本只有一个币种)', () => {
    const cny: ModelSpec = { ...priced, currency: 'CNY', costIn: 7.2, costOut: 0 };
    // 7.2 元/M tokens,按 1 美元 = 7.2 元 → 1 美元
    expect(costOf(cny, { inputTokens: 1000000, outputTokens: 0 })).toBeCloseTo(1, 6);
  });
});

describe('模型表与官网价目一致', () => {

  it('M3.1-Flash 填了真实单价并留了出处', () => {
    const m = ROUTER_MODELS.find((x) => x.model === 'MiniMax-M3.1-Flash');
    expect(m).toBeTruthy();
    expect(m!.costIn).toBeGreaterThan(0);
    expect(m!.costOut).toBeGreaterThan(0);
    expect(m!.source).toContain('minimax');
  });

  it('旗舰档里没有官方不存在的模型(不能是不存在的 M3.1-Pro)', () => {
    const flagship = ROUTER_MODELS.filter((x) => x.tier === 'flagship' && x.enabled);
    expect(flagship.length).toBeGreaterThan(0);
    for (const m of flagship) {
      expect(m.model).not.toBe('MiniMax-M3.1-Pro');
    }
    // 换成已发布的旗舰:官网价目表与模型清单页上都有 MiniMax-M3
    // (证据见 docs/router/pricing/minimax-2026-11-23.md)。
    expect(flagship.map((m) => m.model)).toContain('MiniMax-M3');
  });

  /**
   * 单价口径:核对过的写数字,没核对过的写 0。
   *
   * **未定价 ≠ 免费** —— 所以「没 source」和「真免费」必须分得开:
   * 真免费的模型(智谱 GLM-4.7-Flash)照样有 source,注明官方标着免费;
   * 没 source 的是「还没核对官网」,costIn/costOut 必须是 0,
   * 而且界面要显示「未定价」而不是 0 元。
   */
  it('核对过价的写数字,没核对过的写 0 —— 两者靠 source 分得开', () => {
    const enabled = ROUTER_MODELS.filter((x) => x.enabled);
    expect(enabled.length).toBeGreaterThan(0);
    for (const m of enabled) {
      if (m.source.trim() === '') {
        expect(m.costIn).toBe(0);
        expect(m.costOut).toBe(0);
      } else {
        // 真免费的模型:单价是 0,但必须有 source 说明它是免费的
        expect(m.source).toMatch(/https?:\/\//);
      }
      expect(m.currency === 'USD' || m.currency === 'CNY').toBe(true);
      expect(m.model).not.toBe('');
      expect(m.baseUrl).not.toBe('');
    }
  });

  /**
   * 官方已退役的型号**不能留在候选池里**。
   *
   * 留着可选 = 让 AI 点一个必然失败的模型:用户拿到的是错误,不是回答。
   * 退役日与停用日逐条记在 docs/router/pricing/anthropic-2026-11-23.md。
   */
  it('官方已退役的 Anthropic 型号不进候选池', () => {
    const retired = [
      { id: 'claude-sonnet-4', until: '2026-06-15' },
      { id: 'claude-3-7-sonnet', until: '2026-02-19' },
      { id: 'claude-3-5-haiku', until: '2026-02-19' }
    ];
    for (const r of retired) {
      const m = ROUTER_MODELS.find((x) => x.id === r.id);
      expect(m, r.id).toBeTruthy();
      expect(m!.enabled, r.id + ' 官方 ' + r.until + ' 就停用了,不该再可选').toBe(false);
    }
  });

  /**
   * 停用的型号,单价该填还是填。
   *
   * Sonnet 4 官方定价表上还有那一行($3 / $15 / 缓存 $0.30)—— 填上是**真的**。
   * 「停用」与「未定价」是两件不同的事:前者是官方下架了,后者是我们没查到价。
   */
  it('退役的 Sonnet 4 单价照抄官方表(停用 ≠ 未定价)', () => {
    const m = ROUTER_MODELS.find((x) => x.id === 'claude-sonnet-4');
    expect(m).toBeTruthy();
    expect(m!.costIn).toBeCloseTo(3, 10);
    expect(m!.costOut).toBeCloseTo(15, 10);
    expect(m!.cacheReadIn).toBeCloseTo(0.3, 10);
    expect(m!.source).toContain('platform.claude.com');
  });

  /**
   * 官方定价表上**没有行**的型号,仍然是未定价。
   *
   * 这两个是退役表里有、定价表里没有 —— 数字取不到就留空,不拿别的型号的价格代替。
   */
  it('官方表上没有价目行的退役型号仍是未定价(不是 0 元)', () => {
    for (const id of ['claude-3-7-sonnet', 'claude-3-5-haiku']) {
      const m = ROUTER_MODELS.find((x) => x.id === id);
      expect(m, id).toBeTruthy();
      expect(m!.source, id).toBe('');
      expect(m!.costIn, id).toBe(0);
      expect(m!.costOut, id).toBe(0);
    }
  });

  /**
   * Anthropic 现行在售型号的官方价目(2026-11-24 抄录)。
   *
   * 逐字原文在 docs/router/pricing/anthropic-2026-11-23.md。
   * 写死数字不是「不许改」—— 官网调价了就改这里,并把证据文档一起更新。
   */
  it('Anthropic 在售型号的价目与官网一致(2026-11-24 抄录)', () => {
    const haiku = ROUTER_MODELS.find((m) => m.id === 'claude-haiku-5-5');
    expect(haiku).toBeTruthy();
    expect(haiku!.enabled).toBe(true);
    expect(haiku!.costIn).toBeCloseTo(0.1, 10);
    expect(haiku!.costOut).toBeCloseTo(0.5, 10);
    expect(haiku!.cacheReadIn).toBeCloseTo(0.01, 10);
    expect(haiku!.source).toContain('platform.claude.com');

    const sonnet = ROUTER_MODELS.find((m) => m.id === 'claude-sonnet-5-5');
    expect(sonnet).toBeTruthy();
    expect(sonnet!.enabled).toBe(true);
    expect(sonnet!.costIn).toBeCloseTo(2, 10);
    expect(sonnet!.costOut).toBeCloseTo(10, 10);
    expect(sonnet!.cacheReadIn).toBeCloseTo(0.1, 10);

    const opus = ROUTER_MODELS.find((m) => m.id === 'claude-opus-5-5');
    expect(opus).toBeTruthy();
    expect(opus!.enabled).toBe(true);
    expect(opus!.costIn).toBeCloseTo(4, 10);
    expect(opus!.costOut).toBeCloseTo(20, 10);
    expect(opus!.cacheReadIn).toBeCloseTo(0.2, 10);
  });

  /**
   * Anthropic 只对 Haiku 5.5 做了长上下文分档(≤100k / >100k);
   * 其余 1M 窗口的型号都按标准价(官方原文:4.6 代及以后除 Haiku 5.5 外
   * 都含完整 1M 窗口且不涨价)。
   *
   * 给不存在的档位填价 = 按不存在的规则多收用户的钱。
   */
  it('只有 Haiku 5.5 有长上下文档位,别的 Anthropic 型号不填', () => {
    const haiku = ROUTER_MODELS.find((m) => m.id === 'claude-haiku-5-5');
    expect(haiku!.priceTiers).toHaveLength(1);
    expect(haiku!.priceTiers![0]!.minInputTokens).toBe(100001);
    expect(haiku!.priceTiers![0]!.costIn).toBeCloseTo(0.5, 10);
    expect(haiku!.priceTiers![0]!.costOut).toBeCloseTo(2.5, 10);
    expect(haiku!.priceTiers![0]!.cacheReadIn).toBeCloseTo(0.05, 10);

    for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
      const m = ROUTER_MODELS.find((x) => x.id === id);
      expect(m, id).toBeTruthy();
      expect(m!.priceTiers, id).toBeUndefined();
    }
  });

  /**
   * 单价不是唯一一档时(按空闲/高峰时段分档),口径要写出来。
   *
   * 金额是按那一档算的,不写出来的话,读的人会以为那就是厂商的实收 ——
   * 而高峰时段实收是它的两倍。
   */
  it('DeepSeek 的空闲时段价要标出口径(高峰翻倍)', () => {
    for (const id of ['deepseek-flash', 'deepseek-v4-pro']) {
      const m = ROUTER_MODELS.find((x) => x.id === id);
      expect(m, id).toBeTruthy();
      expect(m!.priceNote, id).toBe('空闲时段价,高峰时段翻倍');
    }
  });

  it('池里至少有一个已定价的模型(否则决策费算不出来)', () => {
    const priced = ROUTER_MODELS.filter((x) => x.enabled && x.source.trim() !== '');
    expect(priced.length).toBeGreaterThan(0);
    expect(priced.map((m) => m.model)).toContain('MiniMax-M3.1-Flash');
  });
});

/**
 * 候选池只放**调得通**的模型。
 *
 * AI 点名一个没有密钥的模型,用户拿到的就是 401 —— 宁可候选少,
 * 也不能让 AI 挑一个用不了的。
 */
describe('候选池只看调得通的模型', () => {
  it('全局那把 key 只归主厂商 —— 别的厂商没 key 就进不了候选', () => {
    process.env.YUEYA_UPSTREAM_KEY = 'k';
    try {
      const cands = candidatesFor('commander');
      expect(cands.length).toBeGreaterThan(0);
      expect(cands.every((c) => c.provider === 'minimax')).toBe(true);
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('按 provider 配的 key 只让那家的模型进候选', () => {
    process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK = 'k';
    try {
      const cands = candidatesFor('commander');
      expect(cands.length).toBeGreaterThan(0);
      expect(cands.every((c) => c.provider === 'deepseek')).toBe(true);
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK;
    }
  });

  it('一把 key 都没有 → 一个候选都没有(不挑调不通的)', () => {
    delete process.env.YUEYA_UPSTREAM_KEY;
    expect(candidatesFor('commander')).toHaveLength(0);
  });
});

/**
 * 决策模型挑哪一档:比价必须先折成同一币种。
 *
 * 拿「¥1.65/M」和「$0.75/M」直接比大小,会以为美元那家更便宜(0.75 < 1.65),
 * 于是永远挑中 minimax —— 但 ¥1.65 其实只合 $0.229,通义才是真的更便宜。
 * 币种不折,跨厂商比价就是错的。
 */
describe('决策模型怎么挑', () => {
  it('跨币种比价:人民币的模型按汇率折成美元再比', () => {
    process.env.YUEYA_UPSTREAM_KEY_MINIMAX = 'k';
    process.env.YUEYA_UPSTREAM_KEY_QWEN = 'k';
    try {
      const d = decisionModel();
      expect(d).toBeTruthy();
      // qwen-flash:¥0.15 + ¥1.5 = ¥1.65 ≈ $0.229
      // minimax-m31-flash:$0.15 + $0.60 = $0.75
      // 折成美元后 qwen 更便宜,不该挑 minimax。
      expect(d!.id).toBe('qwen-flash');
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY_MINIMAX;
      delete process.env.YUEYA_UPSTREAM_KEY_QWEN;
    }
  });

  /**
   * 旗舰档**不参与**决策。
   *
   * 拿旗舰价去判一个可能只用 fast 价执行的任务,决策费比执行费还贵,
   * 这一跳就白花钱了(规格 §11「决策模型自己被决策」)。
   */
  it('只配了旗舰档时没有决策模型(旗舰档不参与决策)', () => {
    // 把所有便宜档临时关掉,只留旗舰 —— 模拟「用户只买了一个旗舰模型」。
    const cheapOnes = ROUTER_MODELS.filter((m) => m.enabled && (m.tier === 'fast' || m.tier === 'balanced'));
    const saved = cheapOnes.map((m) => m.enabled);
    process.env.YUEYA_UPSTREAM_KEY_MINIMAX = 'k';
    try {
      for (const m of cheapOnes) m.enabled = false;
      expect(decisionModel()).toBeNull();
    } finally {
      cheapOnes.forEach((m, i) => { m.enabled = saved[i]!; });
      delete process.env.YUEYA_UPSTREAM_KEY_MINIMAX;
    }
  });

  /**
   * 厂商池里只有 balanced 档时仍然能判。
   *
   * Kimi 在池里只有 balanced 与 flagship,没有 fast —— 只配了 Kimi 一把 key 的用户
   * 不该因此彻底失去 AI 决策(退规则兜底虽然也能用,但那就不是这个成品了)。
   */
  it('厂商池里只有 balanced 档时仍能判(单厂商用户不该失去 AI 决策)', () => {
    process.env.YUEYA_UPSTREAM_KEY_KIMI = 'k';
    try {
      const d = decisionModel();
      expect(d).toBeTruthy();
      expect(d!.tier).toBe('balanced');
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY_KIMI;
    }
  });

  it('一把 key 都没有 → 没有决策模型(那就不发决策那一跳)', () => {
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_KEY_MINIMAX;
    delete process.env.YUEYA_UPSTREAM_KEY_QWEN;
    delete process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK;
    delete process.env.YUEYA_UPSTREAM_KEY_KIMI;
    delete process.env.YUEYA_UPSTREAM_KEY_ZHIPU;
    delete process.env.YUEYA_UPSTREAM_KEY_OPENAI;
    delete process.env.YUEYA_UPSTREAM_KEY_GOOGLE;
    expect(decisionModel()).toBeNull();
  });
});

describe('余额口径(账本里出现过的模型)', () => {
  it('全是已定价的模型 → 余额可信', () => {
    expect(areModelsPriced([{ provider: 'minimax', model: 'MiniMax-M3.1-Flash' }])).toBe(true);
  });

  it('空账本 → 没有少算的东西,余额可信', () => {
    expect(areModelsPriced([])).toBe(true);
  });

  it('只要有一个模型没核对过单价 → 余额标未定价(不能显示 0 USD)', () => {
    // 价目表里查不到的模型按没定价算 —— 判据只有 isModelPriced 这一份,
    // 这里不自己再看一遍 source。
    expect(areModelsPriced([
      { provider: 'minimax', model: 'MiniMax-M3.1-Flash' },
      { provider: 'minimax', model: 'MiniMax-没核对过单价的模型' }
    ])).toBe(false);
  });

  /**
   * 决策那一跳的占位名不参与「余额算不算已定价」的判断。
   *
   * 占位名(那一跳压根没发)不是真实模型,单价表里查不到它 ——
   * 把它算进去,整个账户的余额会被标成「未定价」,而同一账户的执行行
   * 其实是已定价的真实用量。那时的「已用」是按官网价算出来的,
   * 标「未定价」就是冤枉它。
   */
  it('账本里只有决策那一跳的占位名 → 余额仍算已定价(那一跳压根没发)', () => {
    expect(areModelsPriced([
      { provider: 'minimax', model: DECISION_MODEL_UNAVAILABLE }
    ])).toBe(true);
    // 与真实模型混在一起也一样:占位名不参与判断
    expect(areModelsPriced([
      { provider: 'minimax', model: DECISION_MODEL_UNAVAILABLE },
      { provider: 'minimax', model: 'MiniMax-M3.1-Flash' }
    ])).toBe(true);
  });

  /**
   * 但真的用过某个没核对过单价的模型,照样要标未定价 ——
   * 「占位名不算」与「真模型算」这两件事必须分得开。
   */
  it('真的用过没核对过单价的模型 → 余额标未定价(占位名不算,真模型算)', () => {
    expect(areModelsPriced([
      { provider: 'minimax', model: DECISION_MODEL_UNAVAILABLE },
      { provider: 'minimax', model: 'MiniMax-没核对过单价的模型' }
    ])).toBe(false);
  });
});


describe('三处计价口径(规格 §14.2)', () => {
  /** 造一个带分档与缓存价的模型条目。 */
  const spec = (over: Partial<ModelSpec>): ModelSpec => ({ ...priced, ...over });

  it('长上下文分档:输入超过门槛就换那一档的价', () => {
    const s = spec({
      costIn: 2.1,
      costOut: 8.4,
      cacheReadIn: 0.42,
      currency: 'CNY',
      priceTiers: [{ minInputTokens: 512001, costIn: 4.2, costOut: 16.8, cacheReadIn: 0.84 }]
    });
    // 比的是**单价**(每 token),不是总额 —— 总额还带着 token 数,比不出价翻倍。
    // 「小」的那次必须真的在门槛以下(100000 < 512001),否则两次都走翻倍档,比出来是 1。
    const rateSmall = costOf(s, { inputTokens: 100000, outputTokens: 0 }) / 100000;
    const rateBig = costOf(s, { inputTokens: 600000, outputTokens: 0 }) / 600000;
    // ≤512k 走基础档,>512k 走翻倍档
    expect(rateBig / rateSmall).toBeCloseTo(2, 6);
  });

  it('缓存命中的输入按缓存价记(不是标准输入价)', () => {
    const s = spec({ costIn: 8, costOut: 28, cacheReadIn: 2, currency: 'CNY' });
    // 100 万输入,全部命中缓存 → 按缓存价 ¥2/M
    const cached = costOf(s, { inputTokens: 1000000, outputTokens: 0, cacheReadTokens: 1000000 });
    // 同样 100 万输入,没命中缓存 → 按标准输入价 ¥8/M
    const fresh = costOf(s, { inputTokens: 1000000, outputTokens: 0 });
    expect(cached).toBeLessThan(fresh);
    expect(cached / fresh).toBeCloseTo(0.25, 6);
  });

  it('没核对过缓存价 → 命中部分按输入价记(现状:会多收,但 token 数留着能重算)', () => {
    const s = spec({ costIn: 1, costOut: 1, currency: 'USD', source: 'https://example.invalid/p (x)' });
    delete (s as { cacheReadIn?: number }).cacheReadIn;
    const cached = costOf(s, { inputTokens: 1000000, outputTokens: 0, cacheReadTokens: 1000000 });
    const fresh = costOf(s, { inputTokens: 1000000, outputTokens: 0 });
    expect(cached).toBeCloseTo(fresh, 6);
  });

  it('优先服务按模型表声明的倍率算(倍率不由调用方自报)', () => {
    const s = spec({ costIn: 1, costOut: 1, currency: 'USD', priorityMultiplier: 1.5 });
    const standard = costOf(s, { inputTokens: 1000000, outputTokens: 0 });
    const priority = costOf(s, { inputTokens: 1000000, outputTokens: 0, priority: true });
    expect(priority).toBeCloseTo(standard * 1.5, 6);
    // 没用优先服务就不能乘
    expect(standard).toBeCloseTo(1, 6);
  });

  it('模型没声明优先倍率时,优先服务也按标准价算(与上游实收一致)', () => {
    const s = spec({ costIn: 1, costOut: 1, currency: 'USD' });
    expect(costOf(s, { inputTokens: 1000000, outputTokens: 0, priority: true })).toBeCloseTo(1, 6);
  });
});

describe('模型表里的分档与缓存价', () => {
  it('MiniMax-M3 有长上下文分档、缓存价与优先服务倍率', () => {
    const m = ROUTER_MODELS.find((x) => x.id === 'minimax-m3');
    expect(m).toBeTruthy();
    expect(m!.priceTiers?.length).toBe(1);
    expect(m!.priceTiers?.[0]?.minInputTokens).toBe(512001);
    // 分档那一档的价格是基础档的两倍(官网:>512k 价翻倍)
    expect(m!.priceTiers?.[0]?.costIn).toBeCloseTo((m!.costIn ?? 0) * 2, 6);
    expect(m!.cacheReadIn).toBeGreaterThan(0);
    expect(m!.priorityMultiplier).toBe(1.5);
  });

  it('核对过价的那几家都填了缓存命中价(命中部分按输入价记就是多收)', () => {
    for (const id of ['minimax-m31-flash', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3', 'kimi-k3.1-pro', 'qwen3.8-max', 'deepseek-flash', 'deepseek-v4-pro']) {
      const m = ROUTER_MODELS.find((x) => x.id === id);
      expect(m, id).toBeTruthy();
      expect(m!.cacheReadIn, id).not.toBeUndefined();
    }
  });

  /**
   * DeepSeek 的价目:官方数字钉在这儿,证据在
   * docs/router/pricing/deepseek-2026-11-23.md。
   *
   * 写死数字不是「不许改」—— 官网调价了就改这里,并把证据文档一起更新。
   * 但**不能悄悄改成 0**:那会把「已定价」变成「未定价」,
   * 界面开始显示「未定价」而金额还按 0 记 —— 看着没事,账已经错了。
   */
  it('DeepSeek 的价目与官网一致(2026-11-23 抄录,空闲时段)', () => {
    const flash = ROUTER_MODELS.find((m) => m.id === 'deepseek-flash');
    expect(flash).toBeTruthy();
    expect(flash!.costIn).toBeCloseTo(0.15, 10);
    expect(flash!.costOut).toBeCloseTo(0.6, 10);
    expect(flash!.cacheReadIn).toBeCloseTo(0.003, 10);
    expect(flash!.currency).toBe('USD');
    expect(flash!.source).toContain('api-docs.deepseek.com');

    const pro = ROUTER_MODELS.find((m) => m.id === 'deepseek-v4-pro');
    expect(pro).toBeTruthy();
    expect(pro!.costIn).toBeCloseTo(0.66, 10);
    expect(pro!.costOut).toBeCloseTo(1.98, 10);
    expect(pro!.cacheReadIn).toBeCloseTo(0.022, 10);
    expect(pro!.currency).toBe('USD');
    expect(pro!.source).toContain('api-docs.deepseek.com');
  });

  /**
   * DeepSeek 的分档是**时段**(空闲/高峰),不是上下文长度 ——
   * 不能塞进 priceTiers(那个是输入 token 越长越贵)。
   *
   * 塞错了的后果:价目表长上下文档位会按「输入很长」去取价,
   * 而 DeepSeek 的长上下文档位根本不存在 —— 取到的是基价,
   * 于是「长输入更贵」这条规则对 DeepSeek 静默失效。
   */
  it('DeepSeek 不填长上下文档位(它的分档是时段,不是输入长度)', () => {
    for (const id of ['deepseek-flash', 'deepseek-v4-pro']) {
      const m = ROUTER_MODELS.find((x) => x.id === id);
      expect(m, id).toBeTruthy();
      expect(m!.priceTiers, id).toBeUndefined();
    }
  });
});
describe('是否已定价', () => {
  it('source 非空算已定价', () => {
    expect(isPriced(priced)).toBe(true);
  });
  it('source 为空算未定价(没核过价不等于 0 元)', () => {
    expect(isPriced({ ...priced, source: '' })).toBe(false);
  });
  it('source 只有空白符也算未定价', () => {
    expect(isPriced({ ...priced, source: '   ' })).toBe(false);
  });
  it('未定价的模型不产出金额(未定价 ≠ 0 元)', () => {
    // 这条底线不能因为现在全都已定价就没人测:
    // source 为空时 costOf 必须是 0 —— 不能拿一个没核对过的价去算钱。
    const unpriced: ModelSpec = { ...priced, source: '' };
    expect(costOf(unpriced, { inputTokens: 1000000, outputTokens: 1000000 })).toBe(0);
  });
});
