import { describe, expect, it } from 'vitest';
import {
  providerLabel, providerHint, validateApiKey, validateEndpoint, maskKey,
  parseTrustedKeys
} from '@hermes/ui/components/settingsModel';

describe('设置页纯逻辑', () => {
  it('已知 provider 显示中文名,未知则回落到 id', () => {
    expect(providerLabel('minimax')).toBe('MiniMax');
    expect(providerLabel('anthropic')).toBe('Anthropic');
    expect(providerLabel('whatever')).toBe('whatever');
  });

  it('每个 provider 都给得出 Key 的获取说明', () => {
    expect(providerHint('minimax')).toContain('platform.minimaxi.com');
    expect(providerHint('anthropic')).toContain('console.anthropic.com');
  });

  it('空 Key 报错', () => {
    expect(validateApiKey('')).toBeTruthy();
    expect(validateApiKey('    ')).toBeTruthy();
  });

  it('过短的 Key 报错', () => {
    expect(validateApiKey('sk-123')).toBeTruthy();
  });

  it('正常长度的 Key 通过校验', () => {
    expect(validateApiKey('sk-minimax-0123456789abcdef')).toBeNull();
  });

  it('Key 中间带空格视为粘贴错误', () => {
    expect(validateApiKey('sk-minimax 0123456789abcdef')).toBeTruthy();
  });

  it('掩码只露出头尾各 4 位', () => {
    const masked = maskKey('sk-minimax-0123456789abcdef');
    expect(masked.startsWith('sk-m')).toBe(true);
    expect(masked.endsWith('cdef')).toBe(true);
    expect(masked).toContain('*');
    expect(masked).not.toContain('0123456789abcdef');
  });
});

describe('自定义端点校验', () => {
  it('空端点是合法的(表示用官方端点)', () => {
    expect(validateEndpoint('')).toBeNull();
    expect(validateEndpoint('   ')).toBeNull();
  });

  it('缺协议的地址被拦下', () => {
    expect(validateEndpoint('api.deepseek.com/v1')).toBeTruthy();
    expect(validateEndpoint('ftp://example.com')).toBeTruthy();
  });

  it('合法 http/https 端点通过', () => {
    expect(validateEndpoint('https://api.deepseek.com/v1')).toBeNull();
    expect(validateEndpoint('http://127.0.0.1:8080/v1')).toBeNull();
  });

  it('带空格或残缺的地址被拦下', () => {
    expect(validateEndpoint('https://api.example.com /v1')).toBeTruthy();
    expect(validateEndpoint('https://')).toBeTruthy();
  });
});

describe('受信公钥解析', () => {
  it('能切出一把公钥', () => {
    const pem = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----';
    expect(parseTrustedKeys(pem)).toEqual([pem]);
  });

  it('能切出多把公钥', () => {
    const a = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----';
    const b = '-----BEGIN PUBLIC KEY-----\nBBBB\n-----END PUBLIC KEY-----';
    expect(parseTrustedKeys(a + '\n\n' + b)).toHaveLength(2);
  });

  it('没贴公钥就是空数组', () => {
    expect(parseTrustedKeys('')).toEqual([]);
    expect(parseTrustedKeys('随便一段文字')).toEqual([]);
  });

  it('贴了一半的不算一把', () => {
    expect(parseTrustedKeys('-----BEGIN PUBLIC KEY-----\nAAAA')).toEqual([]);
  });
});
