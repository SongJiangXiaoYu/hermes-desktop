import { describe, expect, it } from 'vitest';
import { isPrivateAddress, assertPublicUrl } from '@hermes/core/sandbox/net';

describe('内网地址判定(P0-4 SSRF)', () => {
  it('常规内网地址', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '169.254.169.254', '0.0.0.0']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it('公网地址放行', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('十六进制形式的 IPv4 映射 IPv6 要识别为内网', () => {
    // ::ffff:7f00:1 == ::ffff:127.0.0.1
    for (const ip of ['::ffff:7f00:1', '::ffff:0:7f00:1', '::ffff:a00:1', '::ffff:c0a8:101']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it('点分十进制 IPv4 映射 IPv6', () => {
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:192.168.1.1')).toBe(true);
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('IPv4 兼容 / NAT64 / 6to4 内嵌的私网地址', () => {
    expect(isPrivateAddress('::127.0.0.1')).toBe(true);
    expect(isPrivateAddress('64:ff9b::127.0.0.1')).toBe(true);
    expect(isPrivateAddress('2002:7f00:1::')).toBe(true); // 6to4 embeds 127.0.0.1
    expect(isPrivateAddress('64:ff9b::8.8.8.8')).toBe(false);
  });

  it('IPv6 环回 / 唯一本地 / 链路本地', () => {
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::')).toBe(true);
    expect(isPrivateAddress('fc00::1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('2001:db8::1')).toBe(false); // 文档用,非内网
  });

  it('解析不了的当内网处理(fail closed)', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('')).toBe(true);
  });
});

describe('assertPublicUrl', () => {
  it('拒绝内网 URL', async () => {
    await expect(assertPublicUrl('http://127.0.0.1/x')).rejects.toThrow();
    await expect(assertPublicUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow();
    await expect(assertPublicUrl('http://[::ffff:7f00:1]/x')).rejects.toThrow();
  });

  it('拒绝非 http 协议', async () => {
    await expect(assertPublicUrl('file:///C:/Windows/win.ini')).rejects.toThrow();
    await expect(assertPublicUrl('ftp://example.com')).rejects.toThrow();
  });
});
