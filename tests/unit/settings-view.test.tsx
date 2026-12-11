import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingsView } from '@hermes/ui/components/SettingsView';
import { MODEL_OPTIONS, PATHS, SETTINGS, TOOLS } from './fixtures/settings.js';

const base = {
  modelOptions: MODEL_OPTIONS,
  tools: TOOLS,
  settings: SETTINGS,
  paths: PATHS
};

/**
 * 设置页渲染。
 *
 * 凭据(Key)已经收拢到首启向导了 —— 设置页只负责「选模型服务 / 路由 / 权限 / 工具 / 数据 / 外观」,
 * 并明确告诉用户 Key 去哪配(向导)。
 */
describe('设置页渲染', () => {
  it('没有 provider 时给出空状态,而不是空白页', () => {
    const html = renderToStaticMarkup(
      <SettingsView providers={[]} onSave={() => true} onDelete={() => true} {...base} />
    );
    expect(html).toContain('没有可用的模型服务');
  });

  it('列出模型服务的名字', () => {
    const html = renderToStaticMarkup(
      <SettingsView
        providers={[{ id: 'minimax', configured: false, encrypted: false }]}
        onSave={() => true}
        onDelete={() => true}
        {...base}
      />
    );
    expect(html).toContain('MiniMax');
  });

  it('凭据入口指向首启向导(设置页不再罗列 Key)', () => {
    const html = renderToStaticMarkup(
      <SettingsView
        providers={[{ id: 'minimax', configured: true, encrypted: true }]}
        onSave={() => true}
        onDelete={() => true}
        {...base}
        onRerunOnboarding={() => undefined}
      />
    );
    expect(html).toContain('首启向导');
    expect(html).toContain('打开首启向导');
  });

  it('工具清单按档位显示,关掉的工具也列出来', () => {
    const html = renderToStaticMarkup(
      <SettingsView
        providers={[{ id: 'minimax', configured: false, encrypted: false }]}
        onSave={() => true}
        onDelete={() => true}
        {...base}
      />
    );
    expect(html).toContain('read_file');
    expect(html).toContain('shell');
    expect(html).toContain('安全档');
    expect(html).toContain('需确认档');
  });

  it('模型、路由、数据、外观四组都在', () => {
    const html = renderToStaticMarkup(
      <SettingsView
        providers={[{ id: 'minimax', configured: false, encrypted: false }]}
        onSave={() => true}
        onDelete={() => true}
        {...base}
      />
    );
    expect(html).toContain('默认模型服务');
    expect(html).toContain('备用模型服务');
    expect(html).toContain('数据目录');
    expect(html).toContain('界面缩放');
    expect(html).toContain('当前版本');
  });
});
