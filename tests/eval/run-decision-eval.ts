/**
 * 决策质量评测:AI 判 vs 规则兜底,对着人工标注算判错矩阵。
 *
 * 跑法:
 *   npx tsx tests/eval/run-decision-eval.ts
 *
 * 需要一个**能用的上游**才能跑 AI 那一臂(AI 要真的去问一次):
 *   YUEYA_UPSTREAM_BASE_URL   上游端点(如 https://api.minimax.cn/v1)
 *   YUEYA_UPSTREAM_KEY       上游密钥
 *   没配 → 只跑规则兜底那一臂,并**明说** AI 臂没跑(不编数字)。
 *
 * 输出写进 tests/eval/report/ 下的 markdown 与 json。
 *
 * ── 最重要的一条纪律 ──────────────────────────────────────────────
 * 这份脚本**不许编数字**。
 *   跑不通的样本 → 记成「未跑通」,不进混淆矩阵;
 *   没配上游 → AI 臂整臂缺席,报告里写清楚「未运行」,不写 0 分;
 *   走了规则兜底的样本 → 不算 AI 的成绩(兜底的成绩归规则臂)。
 * 一个编出来的准确率比没有准确率更糟 —— 它会被当成结论用。
 *
 * ── 为什么直接调生产的 decideModel ────────────────────────────────
 * AI 那一臂走的是**线上那一份**决策代码(apps/router/src/decision.ts)。
 * 自己抄一份提示词来问,量到的就不是上线的东西 —— 提示词一改,评测就作废。
 * 规则那一臂同样走生产的 classifyDifficulty。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyDifficulty, extractFeatures, type Difficulty } from '@hermes/router-core';
import { decideModel, resetDecisionCache } from '../../apps/router/src/decision.js';
import { EVAL_CASES, type EvalCase } from './decision-eval-cases.js';
import {
  biasOf,
  formatMatrix,
  recallByDifficulty,
  score,
  type EvalOutcome,
} from './decision-eval-score.js';

const here = dirname(fileURLToPath(import.meta.url));
const reportDir = join(here, 'report');

/** 上游配置;没配就是 null(那一臂不跑)。 */
interface Upstream {
  baseUrl: string;
  key: string;
}

function readUpstream(): Upstream | null {
  const baseUrl = (process.env.YUEYA_UPSTREAM_BASE_URL ?? '').trim();
  const key = (process.env.YUEYA_UPSTREAM_KEY ?? '').trim();
  if (!baseUrl || !key) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), key };
}

/**
 * 问一次 AI(走生产的决策路径)。
 *
 * 返回 null 的三种情况:没配上游、请求失败、**走了规则兜底**。
 * 第三种最要紧:兜底的成绩属于规则臂,混进 AI 臂就把两臂的成绩搅在一起了。
 */
async function askAi(c: EvalCase, up: Upstream): Promise<Difficulty | null> {
  try {
    const out = await decideModel({
      role: c.role,
      messages: [{ role: 'user', content: c.task }],
      apiKey: up.key
    });
    // source !== 'ai' → 这一条没拿到 AI 的结论(超时/连不上/被规则否决)。
    if (out.record.source !== 'ai') return null;
    return out.record.difficulty;
  } catch {
    return null;
  }
}

/** 规则兜底那一臂:纯函数,永远跑得通。 */
function askRule(c: EvalCase): Difficulty {
  return classifyDifficulty(extractFeatures([{ role: 'user', content: c.task }]));
}

/** 一个臂跑完的结果。 */
interface ArmResult {
  name: string;
  ran: boolean;
  outcomes: EvalOutcome[];
  /** 没跑通的样本 id */
  missed: string[];
}

/**
 * 偏差方向的中文说明。
 *
 * 单独一个函数,不用嵌套三元 —— 嵌套三元里少一个逗号就是一个
 * 「Expected ':' but found ','」的编译错,难查。
 */
function biasHint(bias: string): string {
  if (bias === 'too_light') return '(整体判轻了 —— 该用旗舰的用了便宜档)';
  if (bias === 'too_heavy') return '(整体判重了 —— 该用便宜档的用了旗舰,多花钱)';
  return '';
}

async function main(): Promise<void> {
  const up = readUpstream();

  const ruleOutcomes: EvalOutcome[] = EVAL_CASES.map((c) => ({
    id: c.id,
    expected: c.expected,
    actual: askRule(c)
  }));
  const ruleArm: ArmResult = {
    name: '规则兜底',
    ran: true,
    outcomes: ruleOutcomes,
    missed: []
  };

  const aiOutcomes: EvalOutcome[] = [];
  const aiMissed: string[] = [];
  if (up) {
    for (const c of EVAL_CASES) {
      // 决策缓存是模块级的:上一个用例的结论会把下一个「命中」掉,
      // 命中时压根没问模型 —— 那条就不是 AI 的成绩。
      resetDecisionCache();
      const d = await askAi(c, up);
      if (d === null) {
        aiMissed.push(c.id);
        continue;
      }
      aiOutcomes.push({ id: c.id, expected: c.expected, actual: d });
    }
  }
  const aiArm: ArmResult = {
    name: 'AI 决策',
    ran: up !== null && aiOutcomes.length > 0,
    outcomes: aiOutcomes,
    missed: aiMissed
  };

  // ── 报告 ────────────────────────────────────────────────────────
  const md: string[] = [];
  md.push('# 决策质量评测报告');
  md.push('');
  md.push('生成时间:' + new Date().toISOString());
  md.push('评测集:' + EVAL_CASES.length + ' 条,人工标注难度(标注口径见 tests/eval/decision-eval-cases.ts)');
  md.push('');

  function writeArm(arm: ArmResult): void {
    if (!arm.ran) {
      md.push('## ' + arm.name + ' —— **未运行**');
      md.push('');
      if (!up) {
        md.push('没有配置上游( YUEYA_UPSTREAM_BASE_URL / YUEYA_UPSTREAM_KEY ),这一臂没跑。');
        md.push('**不写准确率** —— 没跑过的臂没有成绩,写 0 分是编数字。');
      } else {
        md.push('上游配了,但一条都没跑通(未跑通 ' + arm.missed.length + ' 条)。');
        md.push('');
        md.push('未跑通的样本:' + (arm.missed.join(', ') || '(无)'));
      }
      md.push('');
      return;
    }
    const s = score(arm.outcomes);
    md.push('## ' + arm.name);
    md.push('');
    md.push('- 跑通:' + s.total + ' / ' + EVAL_CASES.length + ' 条');
    if (arm.missed.length > 0) {
      md.push('- 未跑通:' + arm.missed.length + ' 条(' + arm.missed.join(', ') + ')');
      md.push('  —— 未跑通的**不进矩阵**,它们的分母里没有。');
    }
    md.push('- 判对:' + s.correct + ' 条,准确率 ' + (s.accuracy * 100).toFixed(1) + '%');
    md.push('');
    md.push('混淆矩阵(行 = 人工标注,列 = 实际判定;对角线是判对的):');
    md.push('');
    md.push('```');
    md.push(formatMatrix(s.matrix));
    md.push('```');
    md.push('');
    md.push('分档召回率:');
    const recall = recallByDifficulty(s.matrix);
    for (const k of Object.keys(recall) as Array<keyof typeof recall>) {
      md.push('- ' + k + ': ' + (recall[k] * 100).toFixed(1) + '%');
    }
    md.push('');
    const bias = biasOf(s.matrix);
    md.push('偏差方向:' + bias + biasHint(bias));
    md.push('');
    if (s.wrong.length > 0) {
      md.push('判错的样本:');
      md.push('');
      md.push('| 样本 | 人工标注 | 实际判定 |');
      md.push('|---|---|---|');
      for (const w of s.wrong) {
        md.push('| ' + w.id + ' | ' + w.expected + ' | ' + w.actual + ' |');
      }
      md.push('');
      const byId = new Map(EVAL_CASES.map((c) => [c.id, c]));
      md.push('逐条说明:');
      for (const w of s.wrong) {
        const c = byId.get(w.id);
        if (!c) continue;
        md.push('- **' + w.id + '** 标注 ' + w.expected + ',判成 ' + w.actual + ' —— ' + c.why);
      }
      md.push('');
    }
  }

  writeArm(ruleArm);
  writeArm(aiArm);

  mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(join(reportDir, 'decision-eval-' + stamp + '.md'), md.join('\n'), 'utf8');
  writeFileSync(join(reportDir, 'decision-eval-latest.md'), md.join('\n'), 'utf8');
  writeFileSync(
    join(reportDir, 'decision-eval-latest.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        caseCount: EVAL_CASES.length,
        arms: [ruleArm, aiArm].map((a) => ({
          name: a.name,
          ran: a.ran,
          missed: a.missed,
          score: a.ran ? score(a.outcomes) : null
        }))
      },
      null,
      2
    ),
    'utf8'
  );

  console.log(md.join('\n'));
  console.log('');
  console.log('报告已写到 ' + reportDir);
}

await main();