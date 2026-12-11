/**
 * 决策质量的评测口径与打分(纯函数,零 IO)。
 *
 * 评测回答两个问题:
 *   ① AI 判的难度,和人工标注差多少(混淆矩阵 + 准确率);
 *   ② 规则兜底在同一把尺子下差多少(对照)。
 *
 * 没有 ② 就没意义:一个准确率 60% 的模型,可能比规则的 55% 好,
 * 也可能比规则的 80% 差 —— 不知道规则的成绩,数字就没法读。
 */

import type { Difficulty } from '@hermes/router-core';

/** 难度的三种取值,按由易到难排 —— 报告里矩阵的行列顺序用它。 */
export const DIFFICULTIES: Difficulty[] = ['easy', 'normal', 'hard'];

/** 一条评测结果:某个策略在一条样本上的判定。 */
export interface EvalOutcome {
  id: string;
  /** 人工标注的难度 */
  expected: Difficulty;
  /** 实际判出来的难度 */
  actual: Difficulty;
}

/**
 * 混淆矩阵。
 *
 * `matrix[expected][actual]` = 人工标注是 expected、实际判成 actual 的条数。
 * 对角线是判对的,非对角线是判错的。
 */
export type ConfusionMatrix = Record<Difficulty, Record<Difficulty, number>>;

/** 一个空的混淆矩阵(全 0)。 */
export function emptyMatrix(): ConfusionMatrix {
  const out = {} as ConfusionMatrix;
  for (const e of DIFFICULTIES) {
    out[e] = {} as Record<Difficulty, number>;
    for (const a of DIFFICULTIES) out[e][a] = 0;
  }
  return out;
}

/** 把结果填进矩阵。 */
export function fillMatrix(outcomes: EvalOutcome[]): ConfusionMatrix {
  const m = emptyMatrix();
  for (const o of outcomes) {
    if (!(o.expected in m) || !(o.actual in m)) continue;
    m[o.expected][o.actual]++;
  }
  return m;
}

/** 打分结果。 */
export interface EvalScore {
  total: number;
  correct: number;
  /** 准确率(0~1);一条样本都没有时是 0 */
  accuracy: number;
  matrix: ConfusionMatrix;
  /** 判错的那些(按样本顺序) */
  wrong: EvalOutcome[];
}

/**
 * 给一批结果打分。
 *
 * 准确率保留 4 位小数 —— 30 条样本时最小刻度是 3.3%,
 * 多给几位小数只是看着像更精确。
 */
export function score(outcomes: EvalOutcome[]): EvalScore {
  const matrix = fillMatrix(outcomes);
  let correct = 0;
  const wrong: EvalOutcome[] = [];
  for (const o of outcomes) {
    if (o.expected === o.actual) {
      correct++;
    } else {
      wrong.push(o);
    }
  }
  const total = outcomes.length;
  return {
    total,
    correct,
    accuracy: total === 0 ? 0 : Math.round((correct / total) * 1e4) / 1e4,
    matrix,
    wrong
  };
}

/**
 * 把混淆矩阵排成一张文本表。
 *
 * 行 = 人工标注,列 = 实际判定。对角线是判对的。
 * 只看总准确率看不出「偏轻」还是「偏重」——
 * 偏轻(标 hard 判成 normal/easy)与偏重是两种不同的病,治法不一样。
 */
export function formatMatrix(matrix: ConfusionMatrix): string {
  const label: Record<Difficulty, string> = {
    easy: 'easy  ',
    normal: 'normal',
    hard: 'hard  '
  };
  const head =
    '  人工标注\\实际判定 | ' +
    DIFFICULTIES.map((d) => label[d].padStart(6)).join('');
  const lines = [head];
  for (const e of DIFFICULTIES) {
    const cells = DIFFICULTIES.map((a) => String(matrix[e][a]).padStart(6)).join('');
    lines.push('  ' + label[e].padEnd(15) + ' | ' + cells);
  }
  return lines.join('\n');
}

/**
 * 偏差方向:判出来的难度整体偏轻还是偏重。
 *
 * 偏轻 = 该用旗舰的用了便宜档(省钱,但活干不好);
 * 偏重 = 该用便宜档的用了旗舰(多花钱)。
 * 两者的代价方向相反,所以要分开说。
 */
export type BiasDirection = 'too_light' | 'too_heavy' | 'balanced' | 'none';

export function biasOf(matrix: ConfusionMatrix): BiasDirection {
  let light = 0;
  let heavy = 0;
  for (const e of DIFFICULTIES) {
    for (const a of DIFFICULTIES) {
      if (e === a) continue;
      const n = matrix[e][a];
      const ei = DIFFICULTIES.indexOf(e);
      const ai = DIFFICULTIES.indexOf(a);
      if (ai < ei) light += n;
      else heavy += n;
    }
  }
  if (light === 0 && heavy === 0) return 'none';
  if (light === 0) return 'too_heavy';
  if (heavy === 0) return 'too_light';
  return light > heavy ? 'too_light' : 'too_heavy';
}

/**
 * 每一档的召回率:标成这一档的样本里,有多少判对了。
 *
 * 总准确率会被样本分布带偏( easy 占多数时,全判 easy 也能拿高准确率)。
 * 分档召回率才看得出「难的那一档是不是系统性判不对」。
 */
export function recallByDifficulty(matrix: ConfusionMatrix): Record<Difficulty, number> {
  const out = {} as Record<Difficulty, number>;
  for (const e of DIFFICULTIES) {
    let total = 0;
    for (const a of DIFFICULTIES) total += matrix[e][a];
    out[e] = total === 0 ? 0 : Math.round((matrix[e][e] / total) * 1e4) / 1e4;
  }
  return out;
}