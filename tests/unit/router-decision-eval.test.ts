import { describe, expect, it } from 'vitest';
import { EVAL_CASES } from '../eval/decision-eval-cases.js';
import {
  biasOf,
  DIFFICULTIES,
  emptyMatrix,
  fillMatrix,
  formatMatrix,
  recallByDifficulty,
  score,
  type EvalOutcome
} from '../eval/decision-eval-score.js';
import { classifyDifficulty, extractFeatures } from '@hermes/router-core';

/**
 * 评测集本身的质量。
 *
 * 评测集是**其他所有数字的地基** —— 它错了,后面跑出来的准确率全是错的。
 * 所以先钉住它的形状:条数、标注合法性、三档分布、id 唯一。
 */
describe('决策质量评测集', () => {
  it('有 30 条上下的样本(够量才有意义,太少统计上没话说)', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(30);
    expect(EVAL_CASES.length).toBeLessThanOrEqual(40);
  });

  it('每条的标注都是合法难度', () => {
    for (const c of EVAL_CASES) {
      expect(DIFFICULTIES).toContain(c.expected);
    }
  });

  it('id 唯一(报告里靠它指认是哪一条判错了)', () => {
    const ids = EVAL_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('三档都有样本(某一档空了,那一档的召回率没有意义)', () => {
    for (const d of DIFFICULTIES) {
      const n = EVAL_CASES.filter((c) => c.expected === d).length;
      expect(n, '难度 ' + d + ' 的样本数').toBeGreaterThan(0);
    }
  });

  it('每条都写了标注理由(理由对不上就说明标错了)', () => {
    for (const c of EVAL_CASES) {
      expect(c.why.trim().length, c.id).toBeGreaterThan(0);
      expect(c.task.trim().length, c.id).toBeGreaterThan(0);
    }
  });

  it('角色都是合法角色', () => {
    for (const c of EVAL_CASES) {
      expect(['commander', 'batch', 'escalate', 'judge']).toContain(c.role);
    }
  });
});

describe('评测打分', () => {
  it('准确率 = 判对数 / 总数', () => {
    const outcomes: EvalOutcome[] = [
      { id: 'a', expected: 'easy', actual: 'easy' },
      { id: 'b', expected: 'easy', actual: 'normal' },
      { id: 'c', expected: 'hard', actual: 'hard' },
      { id: 'd', expected: 'hard', actual: 'hard' }
    ];
    const s = score(outcomes);
    expect(s.total).toBe(4);
    expect(s.correct).toBe(3);
    expect(s.accuracy).toBe(0.75);
  });

  it('一条样本都没有时准确率是 0,不是 NaN', () => {
    const s = score([]);
    expect(s.total).toBe(0);
    expect(s.accuracy).toBe(0);
    expect(Number.isNaN(s.accuracy)).toBe(false);
  });

  it('混淆矩阵:行是标注,列是实际判定,对角线是判对的', () => {
    const m = fillMatrix([
      { id: 'a', expected: 'easy', actual: 'easy' },
      { id: 'b', expected: 'easy', actual: 'hard' },
      { id: 'c', expected: 'hard', actual: 'normal' }
    ]);
    expect(m.easy.easy).toBe(1);
    expect(m.easy.hard).toBe(1);
    expect(m.hard.normal).toBe(1);
    expect(m.hard.hard).toBe(0);
  });

  it('分档召回率:标成这一档的样本里有多少判对了', () => {
    const m = fillMatrix([
      { id: 'a', expected: 'normal', actual: 'normal' },
      { id: 'b', expected: 'normal', actual: 'easy' },
      { id: 'c', expected: 'normal', actual: 'easy' }
    ]);
    const recall = recallByDifficulty(m);
    expect(recall.normal).toBeCloseTo(1 / 3, 4);
    expect(recall.easy).toBe(0);
  });

  it('偏差方向:判轻与判重是两回事(治法不一样)', () => {
    const light = fillMatrix([
      { id: 'a', expected: 'hard', actual: 'easy' }
    ]);
    expect(biasOf(light)).toBe('too_light');
    const heavy = fillMatrix([
      { id: 'a', expected: 'easy', actual: 'hard' }
    ]);
    expect(biasOf(heavy)).toBe('too_heavy');
    const none = fillMatrix([
      { id: 'a', expected: 'easy', actual: 'easy' }
    ]);
    expect(biasOf(none)).toBe('none');
  });

  it('矩阵排版出来是三行三列', () => {
    const text = formatMatrix(emptyMatrix());
    const lines = text.split('\n');
    expect(lines.length).toBe(4); // 一行表头 + 三行数据
    expect(lines[1]).toContain('easy');
    expect(lines[3]).toContain('hard');
  });
});

/**
 * 规则兜底在评测集上的**真实**成绩。
 *
 * 这条断言钉的是「现状」,不是「理想」:
 * 规则兜底现在确实判不准中间那一档(normal 的召回率是 0)。
 * 哪天规则改好了,这条会红 —— 那时该更新的是**期望值**,并在报告里说明改了什么。
 *
 * 写成钉死数字(而不是「大于 0」)是有意的:
 * 「大于 0」这种断言,规则烂到只判 easy 也能过 —— 那种断言挡不住任何回归。
 */
describe('规则兜底在评测集上的现状(真实跑出来的数)', () => {
  it('normal 那一档目前一条都判不对(规则把中间档判空了)', () => {
    const outcomes: EvalOutcome[] = EVAL_CASES.map((c) => ({
      id: c.id,
      expected: c.expected,
      actual: classifyDifficulty(extractFeatures([{ role: 'user', content: c.task }]))
    }));
    const s = score(outcomes);
    const recall = recallByDifficulty(s.matrix);
    expect(recall.normal).toBe(0);
    // 整体偏向「判轻」—— 该用旗舰的用了便宜档。
    expect(biasOf(s.matrix)).toBe('too_light');
  });
});