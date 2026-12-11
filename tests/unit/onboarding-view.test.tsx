import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Onboarding } from '@hermes/ui/components/Onboarding';
import { MODEL_OPTIONS, SETTINGS } from './fixtures/settings.js';

/**
 * 首启向导的「模型授权」那一步。
 *
 * 凭据(Key)的入口现在在这里 —— 设置页不再罗列。
 * 所以「Key 输入框不能是明文」「已配置的 provider 要能删」这两条,钉在这里。
 *
 * 渲染的是**默认那条路径**(月牙调度 + 本机内置的调度服务):
 * 用户在这条路径上填的是厂商的 Key。
 */

const LOCAL_ROUTER_STATUS = {
  configured: true,
  baseUrl: 'http://127.0.0.1:8787/v1',
  reachable: true
};

function renderStep3(opts: {
  providers: Array<{ id: string; configured: boolean; encrypted: boolean; baseUrl?: string }>;
  onDeleteKey?: (providerId: string) => boolean;
}): string {
  return renderToStaticMarkup(
    <Onboarding
      settings={SETTINGS}
      providers={opts.providers}
      modelOptions={MODEL_OPTIONS}
      onSaveKey={async () => true}
      onSaveEndpoint={async () => true}
      onSaveRouterToken={async () => true}
      onRouterStatus={async () => LOCAL_ROUTER_STATUS}
      onSaveSettings={async () => undefined}
      onPickDirectory={async () => null}
      onFinish={async () => undefined}
      initialStep={3}
      {...(opts.onDeleteKey ? { onDeleteKey: opts.onDeleteKey } : {})}
    />
  );
}

describe('首启向导的模型授权', () => {
  it('Key 输入框使用 password 类型,避免明文外泄', () => {
    const html = renderStep3({
      providers: [
        { id: 'yueya', configured: true, encrypted: true, baseUrl: LOCAL_ROUTER_STATUS.baseUrl },
        { id: 'minimax', configured: false, encrypted: false }
      ]
    });
    expect(html).toContain('type="password"');
  });

  it('已配置的 provider 显示已配置状态与删除入口', () => {
    const html = renderStep3({
      providers: [
        { id: 'yueya', configured: true, encrypted: true, baseUrl: LOCAL_ROUTER_STATUS.baseUrl },
        { id: 'minimax', configured: true, encrypted: true }
      ],
      onDeleteKey: () => true
    });
    expect(html).toContain('已配置');
    expect(html).toContain('删除这个 Key');
  });

  it('没配置的 provider 不给删除入口(没东西可删)', () => {
    const html = renderStep3({
      providers: [
        { id: 'yueya', configured: true, encrypted: true, baseUrl: LOCAL_ROUTER_STATUS.baseUrl },
        { id: 'minimax', configured: false, encrypted: false }
      ],
      onDeleteKey: () => true
    });
    expect(html).not.toContain('删除这个 Key');
  });
});
