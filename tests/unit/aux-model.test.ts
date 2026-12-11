import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { FileCredentialStore } from '@hermes/core/credentials/store';
import { SettingsStore } from '@hermes/core/config/settings';
import { auxText, makeTitle, summarizeDropped, type AuxDeps } from '@hermes/core/agent/auxiliary';

/** 假 provider:按脚本回一段固定文本,或直接抛错 */
function fakeProviders(reply: string, fail = false): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register('minimax', () => ({
    id: 'minimax',
    label: 'MiniMax',
    supportsReasoning: false,
    supportsTools: false,
    async listModels() { return []; },
    async *stream() {
      if (fail) {
        yield { kind: 'error' as const, message: '上游炸了' };
        return;
      }
      yield { kind: 'text_delta' as const, text: reply };
    }
  }));
  return registry;
}

function deps(opts: {
  reply?: string; fail?: boolean;
  auxSummaryProvider?: string; auxSummaryModel?: string;
  auxTitleProvider?: string; auxTitleModel?: string;
} = {}): AuxDeps {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-aux-'));
  const credentials = new FileCredentialStore(join(dir, 'creds'));
  credentials.set('minimax', 'test-key');
  const settings = new SettingsStore(join(dir, 'cfg'));
  settings.update({
    auxSummaryProvider: opts.auxSummaryProvider ?? '',
    auxSummaryModel: opts.auxSummaryModel ?? '',
    auxTitleProvider: opts.auxTitleProvider ?? '',
    auxTitleModel: opts.auxTitleModel ?? ''
  });
  return { providers: fakeProviders(opts.reply ?? '辅助模型写的摘要', opts.fail), credentials, settings };
}

describe('辅助模型', () => {
  it('配了就用它写摘要', async () => {
    const d = deps({ reply: '这是辅助模型写的摘要', auxSummaryProvider: 'minimax', auxSummaryModel: 'cheap-model' });
    const text = await summarizeDropped(d, [{ role: 'user', content: '很长的第一轮' }], 1);
    expect(text).toContain('这是辅助模型写的摘要');
  });

  it('没配就退回字符串拼接', async () => {
    const d = deps({ reply: '不该被用到' });
    const text = await summarizeDropped(d, [{ role: 'user', content: '很长的第一轮' }], 1);
    expect(text).toContain('很长的第一轮');
    expect(text).not.toContain('不该被用到');
  });

  it('辅助模型报错也要退回,不把主流程带崩', async () => {
    const d = deps({ fail: true, auxSummaryProvider: 'minimax', auxSummaryModel: 'cheap-model' });
    const text = await summarizeDropped(d, [{ role: 'user', content: '很长的第一轮' }], 1);
    expect(text).toContain('很长的第一轮');
  });

  it('没配 Key 也不调用', async () => {
    const d = deps({ auxSummaryProvider: 'minimax', auxSummaryModel: 'cheap-model' });
    d.credentials.remove('minimax');
    expect(await auxText(d, 'summary', '提示词')).toBeNull();
  });

  it('标题去掉引号句号并限长', async () => {
    const d = deps({ reply: '"这是标题。"', auxTitleProvider: 'minimax', auxTitleModel: 'cheap-model' });
    const t = await makeTitle(d, '帮我看看这个文件');
    expect(t).toBe('这是标题');
  });

  it('没配标题模型时返回 null(调用方保留默认标题)', async () => {
    const d = deps({ reply: '不该被用到' });
    expect(await makeTitle(d, '随便一句')).toBeNull();
  });
});