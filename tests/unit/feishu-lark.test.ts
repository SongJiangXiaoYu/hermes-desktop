import { describe, expect, it } from 'vitest';
import { FeishuAdapter, extractText, type FeishuIncoming, type FeishuSdkFacade } from '@hermes/core/gateway/feishu-lark';

/** 假 SDK:不发网络,只把行为暴露给测试断言 */
function fakeSdk() {
  const sent: Array<{ chatId: string; text: string }> = [];
  let onMessage: ((ev: FeishuIncoming) => void) | null = null;
  let closed = false;
  let connectCalls = 0;
  const facade: FeishuSdkFacade = {
    async connect(cb) {
      connectCalls++;
      onMessage = cb;
    },
    async close() {
      closed = true;
    },
    async sendText(chatId, text) {
      sent.push({ chatId, text });
    }
  };
  return {
    facade,
    sent,
    get closed() { return closed; },
    get connectCalls() { return connectCalls; },
    push(ev: FeishuIncoming) { onMessage?.(ev); }
  };
}

describe('飞书长连接适配器', () => {
  it('没配任何凭据时不算已配置', () => {
    const a = new FeishuAdapter({});
    expect(a.isConfigured()).toBe(false);
  });

  it('只配 token/chatId 算已配置,但不走长连接', () => {
    const a = new FeishuAdapter({ token: 't', chatId: 'oc_1' });
    expect(a.isConfigured()).toBe(true);
    expect(a.longConn).toBe(false);
  });

  it('配了 appId/appSecret 走长连接', () => {
    const a = new FeishuAdapter({ appId: 'cli_x', appSecret: 's' });
    expect(a.longConn).toBe(true);
  });

  it('收到文本事件 → 网关消息(用消息自带的 chat_id 与发送人)', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', createSdk: async () => sdk.facade
    });
    await a.start();
    sdk.push({
      sender: { sender_id: { open_id: 'ou_1' } },
      message: {
        message_id: 'om_1',
        chat_id: 'oc_group',
        message_type: 'text',
        content: JSON.stringify({ text: '在吗' })
      }
    });
    const ev = await a.receiveEvent();
    expect(ev).toBeTruthy();
    if (ev?.kind !== 'message') throw new Error('不是消息事件');
    expect(ev.message.id).toBe('om_1');
    expect(ev.message.chatId).toBe('oc_group');
    expect(ev.message.userId).toBe('ou_1');
    expect(ev.message.text).toBe('在吗');
    expect(ev.message.platform).toBe('feishu');
  });

  it('图片等非文本消息不投递(宁可不给,也不给乱码)', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', createSdk: async () => sdk.facade
    });
    await a.start();
    sdk.push({
      message: { message_id: 'om_2', chat_id: 'oc_1', message_type: 'image', content: '{"image_key":"x"}' }
    });
    expect(await a.receiveEvent()).toBeNull();
  });

  it('队列取空后如实返回 null', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', createSdk: async () => sdk.facade
    });
    expect(await a.receiveEvent()).toBeNull();
  });

  it('长连接只建一次,不会每轮询都重连', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', createSdk: async () => sdk.facade
    });
    await a.receiveEvent();
    await a.receiveEvent();
    await a.receiveEvent();
    expect(sdk.connectCalls).toBe(1);
    expect(a.connectionState).toBe('connected');
  });

  it('发送走 SDK(长连接模式下)', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', chatId: 'oc_1', createSdk: async () => sdk.facade
    });
    await a.sendMessage({ chatId: 'oc_1', text: '收到' });
    expect(sdk.sent).toEqual([{ chatId: 'oc_1', text: '收到' }]);
  });

  it('没有 SDK 时退回老的 HTTP 发送', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const a = new FeishuAdapter({
      token: 't', chatId: 'oc_1',
      httpSend: async (t) => { sent.push(t); }
    });
    await a.sendMessage({ chatId: 'oc_1', text: '老路��' });
    expect(sent).toEqual([{ chatId: 'oc_1', text: '老路��' }]);
  });

  it('连接失败要报错,并且进入退避(不每 2 秒撞一次飞书)', async () => {
    let calls = 0;
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's',
      createSdk: async () => {
        calls++;
        throw new Error('鉴权失败');
      }
    });
    await expect(a.receiveEvent()).rejects.toThrow(/鉴权失败/);
    expect(a.connectionState).toBe('failed');
    expect(a.error).toContain('鉴权失败');
    // 退避期内不再重试
    await expect(a.receiveEvent()).rejects.toThrow(/退避/);
    expect(calls).toBe(1);
  });

  it('close 之后断开长连接并清空队列', async () => {
    const sdk = fakeSdk();
    const a = new FeishuAdapter({
      appId: 'cli_x', appSecret: 's', createSdk: async () => sdk.facade
    });
    await a.start();
    sdk.push({
      message: { message_id: 'om_3', chat_id: 'oc_1', message_type: 'text', content: '{"text":"x"}' }
    });
    await a.close();
    expect(sdk.closed).toBe(true);
    expect(await a.receiveEvent()).toBeNull();
  });
});

describe('飞书消息内容解析', () => {
  it('解析 JSON 里的 text', () => {
    expect(extractText('{"text":"你好"}')).toBe('你好');
  });

  it('不是 JSON 时当纯文本', () => {
    expect(extractText('直接一段话')).toBe('直接一段话');
  });

  it('空内容返回空串', () => {
    expect(extractText(undefined)).toBe('');
    expect(extractText('')).toBe('');
  });
});
