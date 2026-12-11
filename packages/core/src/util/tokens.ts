/** 粗略 token 估算:中文按 1 token/字,其余按 0.25 token/字。 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const ch of text) {
    n += /[\u3400-\u4DBF\u4E00-\u9FFF]/.test(ch) ? 1 : 0.25;
  }
  return n;
}
