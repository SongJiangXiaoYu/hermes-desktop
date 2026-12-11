import { describe, expect, it } from 'vitest';
import {
  canonicalPaymentPayload,
  payCallbackPath,
  paymentChannels,
  paymentSignatureVectors,
  signPaymentPayload,
  verifyPaymentSignature
} from '@hermes/platform-core';

/**
 * 支付回调验签口径 —— **真源测试**。
 *
 * 口径(契约文档、Mock、平台实现三处必须一致):
 *   1. 取回调请求体,**去掉 signature 字段**;
 *   2. 剩余字段做规范化 JSON(键按字典序递归排序、数组保序、无空白);
 *   3. HMAC-SHA256(渠道密钥) 取小写 hex;
 *   4. 与请求体里的 signature 定长比较。
 *
 * 下面的 hex 是**写死的规格值**,不是从实现里算出来的 ——
 * 实现改了而这里没改,这里就红。
 */
const SECRET = 'demo-pay-secret';

const BASE_BODY = {
  orderId: 'ord-20261125-001',
  amount: 990,
  channel: 'wechat',
  channelTradeNo: 'wx-20261125-0001',
  paidAt: 1764000000000
};

const BASE_PAYLOAD =
  '{"amount":990,"channel":"wechat","channelTradeNo":"wx-20261125-0001","orderId":"ord-20261125-001","paidAt":1764000000000}';
const BASE_SIG = '0c6341dcf4a184ab53d5140ec75c3e49b5ffe87e72d73ab3a6c388c7f60e5e52';

const NESTED_BODY = {
  orderId: 'ord-2',
  amount: 4900,
  channel: 'alipay',
  channelTradeNo: 'ali-2',
  paidAt: 1764000000000,
  extra: { b: 2, a: [3, 1], s: 'x' }
};
const NESTED_PAYLOAD =
  '{"amount":4900,"channel":"alipay","channelTradeNo":"ali-2","extra":{"a":[3,1],"b":2,"s":"x"},"orderId":"ord-2","paidAt":1764000000000}';
const NESTED_SIG = 'fe2c75eb33cb52b8f134c2ee7107393f9c65845d83a98d27aea0aa8e27293f7f';

describe('支付回调验签口径', () => {
  it('回调路径与渠道清单是定死的(契约里的那两个)', () => {
    expect(payCallbackPath()).toBe('/platform/v1/pay/callback');
    expect(paymentChannels()).toContain('wechat');
    expect(paymentChannels()).toContain('alipay');
  });

  it('规范化请求体:去掉 signature、键按字典序、无空白', () => {
    expect(canonicalPaymentPayload(BASE_BODY)).toBe(BASE_PAYLOAD);
    expect(canonicalPaymentPayload({ ...BASE_BODY, signature: 'whatever' })).toBe(BASE_PAYLOAD);
  });

  it('嵌套对象/数组也按同一口径规范化', () => {
    expect(canonicalPaymentPayload(NESTED_BODY)).toBe(NESTED_PAYLOAD);
  });

  it('字段顺序不同、内容相同 → 规范化结果与签名都相同', () => {
    const reordered = {
      paidAt: 1764000000000,
      channelTradeNo: 'wx-20261125-0001',
      channel: 'wechat',
      amount: 990,
      orderId: 'ord-20261125-001'
    };
    expect(canonicalPaymentPayload(reordered)).toBe(BASE_PAYLOAD);
    expect(signPaymentPayload(reordered, SECRET)).toBe(BASE_SIG);
  });

  it('固定测试向量:签名与写死的规格值一致', () => {
    expect(signPaymentPayload(BASE_BODY, SECRET)).toBe(BASE_SIG);
    expect(signPaymentPayload(NESTED_BODY, SECRET)).toBe(NESTED_SIG);
  });

  it('signature 字段本身不参与签名(去掉它才等于规格值)', () => {
    const withSig = { ...BASE_BODY, signature: 'PLACEHOLDER' };
    expect(canonicalPaymentPayload(withSig)).toBe(BASE_PAYLOAD);
    expect(signPaymentPayload(withSig, SECRET)).toBe(BASE_SIG);
  });

  it('包里的向量清单与这里写死的规格值一致(Mock/契约/平台三处对表用)', () => {
    const base = paymentSignatureVectors().find((v) => v.name === 'base');
    const nested = paymentSignatureVectors().find((v) => v.name === 'nested');
    expect(base?.payload).toBe(BASE_PAYLOAD);
    expect(base?.signature).toBe(BASE_SIG);
    expect(nested?.payload).toBe(NESTED_PAYLOAD);
    expect(nested?.signature).toBe(NESTED_SIG);
  });

  it('验签:正确签名通过', () => {
    expect(verifyPaymentSignature(BASE_BODY, SECRET, BASE_SIG)).toBe(true);
    expect(verifyPaymentSignature({ ...BASE_BODY, signature: BASE_SIG }, SECRET, BASE_SIG)).toBe(true);
  });

  it('验签:改任何一个字段都过不了', () => {
    expect(verifyPaymentSignature({ ...BASE_BODY, amount: 991 }, SECRET, BASE_SIG)).toBe(false);
    expect(verifyPaymentSignature({ ...BASE_BODY, orderId: 'ord-x' }, SECRET, BASE_SIG)).toBe(false);
    expect(verifyPaymentSignature({ ...BASE_BODY, paidAt: 1764000000001 }, SECRET, BASE_SIG)).toBe(false);
  });

  it('验签:密钥不对 → 不通过', () => {
    expect(verifyPaymentSignature(BASE_BODY, 'wrong-secret', BASE_SIG)).toBe(false);
  });

  it('验签:空签名 / 缺签名 → 不通过', () => {
    expect(verifyPaymentSignature(BASE_BODY, SECRET, '')).toBe(false);
    expect(verifyPaymentSignature(BASE_BODY, SECRET, undefined as unknown as string)).toBe(false);
  });

  it('验签:大写 hex 也认(渠道发的有的带大写)', () => {
    expect(verifyPaymentSignature(BASE_BODY, SECRET, BASE_SIG.toUpperCase())).toBe(true);
  });
});
