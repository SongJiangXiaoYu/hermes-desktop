/**
 * 中文友好的 FTS5 分词器。
 *
 * 背景:SQLite FTS5 的默认分词器 unicode61 不切分 CJK —— 一整句中文被当作
 * 单个 token,导致 MATCH '识别' 这类子串查询永远匹配不到。实测:
 *   MATCH '识别' => 0 / MATCH '设备识别' => 0 / MATCH '乱报' => 0
 * trigram 分词器要求 token 长度 >= 3,2 字中文同样查不到。
 *
 * 方案:写入 FTS 前把文本切成 bigram(相邻两字的组合),中文即"设备识"、
 * "备识别"、"识别在"…;英文与数字按原样保留。这样任意 2 字中文子串
 * 都能命中,且仍是纯 FTS5 + bm25 排序,无需外部搜索引擎。
 */

/** CJK 统一表意文字区段(含扩展 A 与兼容区) */
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

function isCjk(ch: string): boolean {
  return CJK.test(ch);
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

/**
 * 把一段文本切成 FTS 可索引的 token 序列。
 * - 连续 CJK 文本 → 相邻两字的 bigram(单字则保留原字)
 * - 连续英文/数字 → 原样保留为一个 token
 * - 其余字符(标点、空白)→ 丢弃,作为分隔符
 */
export function tokenizeForFts(text: string): string[] {
  const tokens: string[] = [];
  let cjkRun: string[] = [];
  let wordRun = '';

  const flushCjk = (): void => {
    if (cjkRun.length === 1) {
      tokens.push(cjkRun[0]!);
    } else {
      for (let i = 0; i < cjkRun.length - 1; i++) {
        tokens.push(cjkRun[i]! + cjkRun[i + 1]!);
      }
    }
    cjkRun = [];
  };
  const flushWord = (): void => {
    if (wordRun) tokens.push(wordRun);
    wordRun = '';
  };

  for (const ch of text) {
    if (isCjk(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (isWordChar(ch)) {
      flushCjk();
      wordRun += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return tokens;
}

/** 生成可直接写入 FTS5 索引列的字符串 */
export function ftsIndexText(text: string): string {
  return tokenizeForFts(text).join(' ');
}

/**
 * 把用户查询转成 FTS5 MATCH 表达式。
 * 中文查询按 bigram 拆开后用 OR 连接(任一命中即召回),再由 bm25 排序;
 * 英文/数字保持原样。空查询返回空串。
 */
export function buildMatchQuery(query: string): string {
  const tokens = tokenizeForFts(query);
  if (tokens.length === 0) return '';
  return tokens.map((t) => '"' + t + '"').join(' OR ');
}