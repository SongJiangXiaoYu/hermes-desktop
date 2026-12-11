import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCredentialStore } from '@hermes/core/credentials/store';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'hermes-cred-'));
}

describe('凭据存储 FileCredentialStore', () => {
  it('未配置过的 provider 返回 undefined', () => {
    const store = new FileCredentialStore(tempDir());
    expect(store.get('minimax')).toBeUndefined();
  });

  it('写入后可立即读回', () => {
    const store = new FileCredentialStore(tempDir());
    store.set('minimax', 'sk-unit-123');
    expect(store.get('minimax')).toBe('sk-unit-123');
  });

  it('新实例(模拟重启)仍能读回,说明确实落盘', () => {
    const dir = tempDir();
    new FileCredentialStore(dir).set('anthropic', 'sk-ant-456');
    expect(new FileCredentialStore(dir).get('anthropic')).toBe('sk-ant-456');
  });

  it('多个 provider 互不覆盖', () => {
    const store = new FileCredentialStore(tempDir());
    store.set('minimax', 'sk-a');
    store.set('anthropic', 'sk-b');
    expect(store.get('minimax')).toBe('sk-a');
    expect(store.get('anthropic')).toBe('sk-b');
  });

  it('Windows 下用 DPAPI 加密,磁盘文件里看不到明文 key', () => {
    const dir = tempDir();
    const store = new FileCredentialStore(dir);
    store.set('minimax', 'sk-plaintext-marker');
    expect(store.isEncrypted()).toBe(true);
    const raw = readFileSync(join(dir, 'credentials.enc'), 'utf8');
    expect(raw).not.toContain('sk-plaintext-marker');
    expect(raw).not.toContain('minimax');
  });

  it('删除后读不到,且不影响其他 provider', () => {
    const store = new FileCredentialStore(tempDir());
    store.set('minimax', 'sk-a');
    store.set('anthropic', 'sk-b');
    store.remove('minimax');
    expect(store.get('minimax')).toBeUndefined();
    expect(store.get('anthropic')).toBe('sk-b');
  });

  it('删除不存在的 provider 不抛错', () => {
    const store = new FileCredentialStore(tempDir());
    expect(() => store.remove('nope')).not.toThrow();
  });
});
