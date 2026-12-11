/**
 * 辅助模型(规格 `4.6 模型组「每类任务的辅助模型」)。
 *
 * 用途:把**不重要的活**交给便宜的小模型 —— 上下文摘要、会话标题。
 * 主模型专心回答。
 *
 * 铁律:辅助模型是锦上添花。它挂了、没配、没 Key,一律返回 null,
 * 调用方必须有自己的退路(摘要退回字符串拼接,标题保留默认值)。
 */
import type { ProviderRegistry } from '../providers/registry.js';
import type { FileCredentialStore } from '../credentials/store.js';
import type { SettingsStore } from '../config/settings.js';
import type { ChatMessage } from '../providers/types.js';

/**
 * 辅助模型的三个用途。
 *
 * 'skill' = 技能自生成:它也是**后台的活**(用户早就拿到答案了),
 * 不该占用主链路那一跳,更不该触发一次决策调用。
 */
export type AuxKind = 'summary' | 'title' | 'skill';

export interface AuxDeps {
  providers: ProviderRegistry;
  credentials: FileCredentialStore;
  settings: SettingsStore;
}

/** 这个用途配的 provider 与模型;没配返回 null */
export function auxConfig(deps: AuxDeps, kind: AuxKind): { providerId: string; model: string } | null {
  const st = deps.settings.get();
  // 三档各对应设置里的两个字段 —— 这里**只有一份**映射,
  // 别在别处再抄一遍字段名(抄错了编译不过,抄对了改字段名会漏)。
  const fields =
    kind === 'summary'
      ? { provider: st.auxSummaryProvider, model: st.auxSummaryModel }
      : kind === 'title'
        ? { provider: st.auxTitleProvider, model: st.auxTitleModel }
        : { provider: st.auxSkillProvider, model: st.auxSkillModel };
  const providerId = fields.provider.trim();
  const model = fields.model.trim();
  if (!providerId || !model) return null;
  return { providerId, model };
}

/** 调一次辅助模型;任何失败都当没配 */
export async function auxText(
  deps: AuxDeps,
  kind: AuxKind,
  prompt: string,
  maxTokens = 600
): Promise<string | null> {
  const cfg = auxConfig(deps, kind);
  if (!cfg) return null;
  const apiKey = deps.credentials.get(cfg.providerId);
  if (!apiKey) return null;
  try {
    const adapter = deps.providers.get(cfg.providerId, { id: cfg.providerId, apiKey });
    let out = '';
    for await (const ev of adapter.stream({
      model: cfg.model,
      maxTokens,
      messages: [{ role: 'user', content: prompt }]
    })) {
      if (ev.kind === 'text_delta') out += ev.text;
      else if (ev.kind === 'error') return null;
    }
    const text = out.trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * 上下文压缩的摘要。
 *
 * 配了辅助模型就用它写;没配或失败,退回字符串拼接(老行为)。
 */
export async function summarizeDropped(
  deps: AuxDeps,
  dropped: ChatMessage[],
  rounds: number
): Promise<string> {
  const generated = await auxText(deps, 'summary', [
    '把下面这些早期对话压缩成一段简短摘要(中文,200 字以内)。',
    '保留:已经得出的结论、做过的事、还没解决的待办、用户明确表达的偏好。',
    '不要编造,不要寒暄,只输出摘要本身。',
    '',
    dropped.map((m) => (m.role === 'user' ? '用户:' : '助手:') + m.content.slice(0, 300)).join('\n')
  ].join('\n'));
  if (generated) {
    return '[上下文压缩] 早期 ' + rounds + ' 轮对话已摘要:' + generated;
  }
  return [
    '[上下文压缩] 早期 ' + rounds + ' 轮对话已摘要:「' +
    dropped.map((m) => m.content.slice(0, 40)).join(' / ').slice(0, 600) + '」'
  ].join('');
}

/** 会话标题;失败返回 null,调用方保留默认标题 */
export async function makeTitle(deps: AuxDeps, firstUserText: string): Promise<string | null> {
  const raw = await auxText(deps, 'title', [
    '给下面这段对话起一个标题,不超过 12 个字。只输出标题本身,不要引号、不要句号、不要解释。',
    '',
    firstUserText.slice(0, 400)
  ].join('\n'), 64);
  if (!raw) return null;
  const clean = raw.replace(/[\r\n"'。.,!！?？]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  return clean || null;
}