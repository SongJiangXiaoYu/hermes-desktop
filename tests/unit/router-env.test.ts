import { describe, expect, it } from 'vitest';
import { routerEnvFromCredentials } from '../../packages/core/src/providers/router-env.js';

/**
 * 凭据 → 调度服务环境变量的翻译。
 *
 * 这层翻译错了,症状是「用户明明配了 key,调度服务却说没配密钥」或者
 *「拿 A 家的 key 去调 B 家,401」—— 都很难从界面看出来,所以在这里钉死。
 */

function creds(map: Record<string, string>): { get(id: string): string | undefined } {
  return { get: (id: string) => map[id] };
}

describe('凭据翻译成调度服务的环境变量', () => {
  it('MiniMax / OpenAI / Google 各自一把 key,互不串味', () => {
    const { env } = routerEnvFromCredentials(creds({
      minimax: 'mm-key',
      openai: 'oa-key',
      google: 'gg-key'
    }));
    expect(env['YUEYA_UPSTREAM_KEY_MINIMAX']).toBe('mm-key');
    expect(env['YUEYA_UPSTREAM_KEY_OPENAI']).toBe('oa-key');
    expect(env['YUEYA_UPSTREAM_KEY_GOOGLE']).toBe('gg-key');
  });

  it('四家各有独立槽位,不用靠端点主机名去猜', () => {
    const { env } = routerEnvFromCredentials(creds({
      deepseek: 'ds-key',
      kimi: 'kimi-key',
      qwen: 'qwen-key',
      zhipu: 'zhipu-key'
    }));
    expect(env['YUEYA_UPSTREAM_KEY_DEEPSEEK']).toBe('ds-key');
    expect(env['YUEYA_UPSTREAM_KEY_KIMI']).toBe('kimi-key');
    expect(env['YUEYA_UPSTREAM_KEY_QWEN']).toBe('qwen-key');
    expect(env['YUEYA_UPSTREAM_KEY_ZHIPU']).toBe('zhipu-key');
  });

  it('独立槽位不配端点也能接上(用模型表里的官方端点)', () => {
    const { env, skipped } = routerEnvFromCredentials(creds({ kimi: 'kimi-key' }));
    expect(env['YUEYA_UPSTREAM_KEY_KIMI']).toBe('kimi-key');
    // 没端点不是「认不出厂商」—— 不该被当成要解释的事
    expect(skipped).toHaveLength(0);
  });

  it('「OpenAI 兼容」那一个槽位按端点主机名认厂商(给旧配置留的路)', () => {
    const { env } = routerEnvFromCredentials(creds({
      compatible: 'ds-key',
      'compatible:baseUrl': 'https://api.deepseek.com/v1'
    }));
    expect(env['YUEYA_UPSTREAM_KEY_DEEPSEEK']).toBe('ds-key');
    // 端点也照搬:用户配了自定义端点,调度服务就得用那个
    expect(env['YUEYA_UPSTREAM_BASE_URL_DEEPSEEK']).toBe('https://api.deepseek.com/v1');
  });

  it('认不出来的端点不硬塞给某一家(塞错了就是拿一把 key 去调错家)', () => {
    const { env, skipped } = routerEnvFromCredentials(creds({
      compatible: 'xx-key',
      'compatible:baseUrl': 'https://my-proxy.example.com/v1'
    }));
    expect(Object.keys(env)).toHaveLength(0);
    expect(skipped.length).toBe(1);
    expect(skipped[0]!.slot).toBe('compatible');
    expect(skipped[0]!.reason).toContain('认不出');
  });

  it('Anthropic 有自己的槽位(原生 API 由调度服务的适配层翻译)', () => {
    const { env, skipped } = routerEnvFromCredentials(creds({ anthropic: 'an-key' }));
    expect(env['YUEYA_UPSTREAM_KEY_ANTHROPIC']).toBe('an-key');
    expect(skipped).toHaveLength(0);
  });

  it('一把 key 都没有 → 没有环境变量,也没有要解释的事', () => {
    const { env, skipped } = routerEnvFromCredentials(creds({}));
    expect(Object.keys(env)).toHaveLength(0);
    expect(skipped).toHaveLength(0);
  });

  it('空白的 key 当作没配(不传空串下去)', () => {
    const { env } = routerEnvFromCredentials(creds({ minimax: '   ' }));
    expect(Object.keys(env)).toHaveLength(0);
  });
});
