/**
 * 网关平台配置规格(M6)。
 *
 * 单一真源:Core 的路由、UI 的表单都从这里取字段定义,
 * 避免"后端认得的键"和"界面能填的键"各写一份、各改各的。
 *
 * 凭据键约定:`<平台 id>:<字段 key>`,落进 DPAPI 加密的 credentials.enc。
 * 注意 telegram 用的是历史键 `telegram:botToken`,保持不变以免老用户丢配置。
 */

export interface GatewayFieldSpec {
  /** 凭据键的后缀,完整键为 `<平台 id>:<key>` */
  key: string;
  label: string;
  placeholder?: string;
  /** 密码型输入(界面不回显) */
  secret?: boolean;
  /** 必填 */
  required?: boolean;
  /** 补充说明 */
  hint?: string;
}

export interface GatewayPlatformSpec {
  id: string;
  label: string;
  /** 一句话说明这个平台怎么用 */
  desc: string;
  /** 是否支持"从外面发消息进来"(入方向) */
  inbound: boolean;
  /** 需要用户填的字段 */
  fields: GatewayFieldSpec[];
  /** 改完是否需要重启应用才生效 */
  needsRestart?: boolean;
  /**
   * 还在开发中的部分(要用户去申请什么 / 需要公网地址)。
   * 界面上直接显示出来 —— 别让用户以为「配了就能用」。
   */
  devNote?: string;
}

export const GATEWAY_PLATFORM_SPECS: GatewayPlatformSpec[] = [
  {
    id: 'telegram',
    label: 'Telegram',
    desc: 'BotFather 给的 bot token。Core 后台轮询,收发都能走,是唯一做完双向闭环的平台。',
    inbound: true,
    fields: [
      {
        key: 'botToken',
        label: 'Bot Token',
        placeholder: '123456789:AAH...',
        secret: true,
        required: true
      }
    ]
  },
  {
    id: 'discord',
    label: 'Discord',
    desc: '机器人 token + 频道 id。收消息靠频道历史轮询,不需要公网回调。',
    inbound: true,
    fields: [
      { key: 'token', label: 'Bot Token', secret: true, required: true },
      { key: 'chatId', label: '频道 ID', required: true, hint: '开启开发者模式后右键频道可以复制 ID' }
    ]
  },
  {
    id: 'slack',
    label: 'Slack',
    desc: 'Bot token + 频道 id。收消息走 conversations.history 轮询。',
    inbound: true,
    fields: [
      { key: 'token', label: 'Bot Token', secret: true, required: true },
      { key: 'chatId', label: '频道 ID', required: true }
    ]
  },
  {
    id: 'feishu',
    label: '飞书',
    desc: '填 App ID + App Secret 走长连接:收发都行,不需要公网地址(桌面端在 NAT 后面也能收信)。只填 token + chat id 是老方式,只发不收。',
    devNote: '正在开发中~ —— 长连接已经能跑,但要你去飞书开放平台申请:建应用 → 开 im.message.receive_v1 → 发布版本 → 把 App ID/Secret 填进来。',
    inbound: true,
    fields: [
      {
        key: 'appId',
        label: 'App ID',
        placeholder: 'cli_xxx',
        required: true,
        hint: '飞书开放平台 → 你的应用 → 凭证与基础信息'
      },
      {
        key: 'appSecret',
        label: 'App Secret',
        secret: true,
        required: true,
        hint: '同一页。长连接靠它换 token,别填到别的地方'
      },
      {
        key: 'token',
        label: 'App 凭证 Token(老方式)',
        secret: true,
        hint: '只填这对 + chat id = 只发不收'
      },
      { key: 'chatId', label: '群 chat id', placeholder: 'oc_xxx' }
    ]
  },
  {
    id: 'wecom',
    label: '企业微信',
    desc: '群机器人 webhook key + 发送目标。webhook 只能发不能收。',
    devNote: '收信方向正在开发中~ —— 需要你自建一个公网回调地址(隧道或公网服务器)才能收信。',
    inbound: false,
    fields: [
      { key: 'token', label: 'Webhook Key', secret: true, required: true },
      { key: 'chatId', label: 'Webhook 地址', required: true, hint: '整条 webhook 地址,Core 会从里面取 key' }
    ]
  },
  {
    id: 'email',
    label: 'Email(SMTP)',
    desc: '把邮件发给智能体,回复也回这个邮箱。填了 POP3 服务器才收信,否则只发不收。',
    devNote: '公网邮箱(授权码/端口/反垃圾策略)还在验收中,正在开发中~ —— 收发链路已用本地服务器验通。',
    inbound: true,
    fields: [
      { key: 'host', label: 'SMTP 服务器', placeholder: 'smtp.example.com', required: true },
      { key: 'port', label: 'SMTP 端口', placeholder: '465' },
      { key: 'user', label: '账号' },
      { key: 'password', label: '密码 / 授权码', secret: true },
      { key: 'from', label: '发件人', required: true },
      { key: 'to', label: '收件人', required: true, hint: '发给这个地址,Core 才收得到信' },
      { key: 'popHost', label: 'POP3 服务器', hint: '留空则只发不收' },
      { key: 'popPort', label: 'POP3 端口', placeholder: '110' }
    ]
  },
  {
    id: 'ws',
    label: 'WebSocket 通用口',
    desc: '本机 WS 服务,端口与 token 写在数据目录 run\\gateway-ws.json,手机脚本或任意客户端都能连。',
    inbound: true,
    needsRestart: true,
    fields: [
      {
        key: 'token',
        label: '握手 Token',
        secret: true,
        hint: '留空则自动生成。改完要重启应用才生效。'
      }
    ]
  }
];

export function findPlatformSpec(id: string): GatewayPlatformSpec | undefined {
  return GATEWAY_PLATFORM_SPECS.find((p) => p.id === id);
}

/** 只要能读凭据就行,不关心具体实现 */
export interface CredentialReader {
  get(id: string): string | undefined;
}

/** 该平台已经填了哪些字段(只返回字段名,不回显值) */
export function filledFields(
  cred: CredentialReader,
  spec: GatewayPlatformSpec
): string[] {
  return spec.fields
    .filter((f) => Boolean(cred.get(spec.id + ':' + f.key)))
    .map((f) => f.key);
}

/**
 * 平台算不算"配好了"。
 * 判定口径与 index.ts 里注册适配器的条件保持一致,
 * 否则界面会显示"已配置"但后台其实没在跑。
 */
export function isPlatformConfigured(
  cred: CredentialReader,
  spec: GatewayPlatformSpec
): boolean {
  const has = (k: string): boolean => Boolean(cred.get(spec.id + ':' + k));
  switch (spec.id) {
    case 'ws':
      // WS 通用口由 Core 自己起服务,不需要用户填东西
      return true;
    case 'email':
      return has('host') && has('from') && has('to');
    case 'telegram':
      return has('botToken');
    case 'feishu':
      // 长连接(appId/appSecret)能收发;老方式(token/chatId)只发
      return (has('appId') && has('appSecret')) || (has('token') && has('chatId'));
    default:
      return has('token') && has('chatId');
  }
}
