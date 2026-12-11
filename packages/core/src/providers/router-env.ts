/**
 * 把 Core 凭据里的各家 API Key 翻译成调度服务认识的环境变量。
 *
 * 为什么要有这一层翻译:调度服务(apps/router)不读凭据文件,只认环境变量
 * (YUEYA_UPSTREAM_KEY_<厂商>)。桌面端是唯一同时知道两边的人 ——
 * 它读 Core 的凭据库,算出该往调度服务那儿传什么。
 *
 * 槽位 → 厂商的对应关系:
 *   minimax    → minimax   同一把 key(Core 走 Anthropic 兼容端点、调度服务走
 *                            OpenAI 兼容端点,key 是同一把)
 *   openai     → openai
 *   google     → google    同一把 Gemini key
 *   deepseek   → deepseek
 *   kimi       → kimi
 *   qwen       → qwen
 *   zhipu      → zhipu
 *   compatible → 按端点主机名认(给还没拆槽位的旧配置留条路)
 *   anthropic  → anthropic  (原生 API 那一档由调度服务的适配层翻译)
 *
 * 认不出来的槽位**不硬塞给某一家**:塞错了,用户填的是 A 家的 key,
 * 调度服务拿着它去调 B 家,拿到的就是 401。宁可没有,也不要错。
 *
 * 那四家(2026-11-23,R1)各自有了独立槽位:以前它们全挤在「OpenAI 兼容」那一个槽里,
 * 只能靠端点主机名去猜是哪一家 —— 猜错了就是拿一把 key 去调错家。
 */
import { routerBaseUrlEnv, routerKeyEnv } from '@hermes/router-core';

/** 凭据读取器(Core 的 CredentialStore 就是这个形状) */
export interface CredentialReader {
  get(id: string): string | undefined;
}

export interface RouterEnvResult {
  /** 要传给调度服务子进程的环境变量 */
  env: Record<string, string>;
  /** 没映射上去的槽位(附原因)—— 桌面端要如实告诉用户,不能默默丢掉 */
  skipped: Array<{ slot: string; reason: string }>;
}

/** 槽位 id 与厂商 id 一一对应的那些。 */
const DIRECT_SLOTS: Array<[string, string]> = [
  ['minimax', 'minimax'],
  ['openai', 'openai'],
  ['google', 'google'],
  ['deepseek', 'deepseek'],
  ['kimi', 'kimi'],
  ['qwen', 'qwen'],
  ['zhipu', 'zhipu'],
  ['anthropic', 'anthropic']
];

/**
 * 「OpenAI 兼容」那一个槽位可能指向多家 —— 按端点主机名认。
 *
 * 这条是给**还没拆槽位的旧配置**留的路:用户以前在「OpenAI 兼容」里填了
 * DeepSeek 的端点,现在有独立槽位了,但旧配置还在 —— 认得出来就照样接上,
 * 认不出来就不映射(见文件头):宁可没有,也不要拿一把 key 去调错家。
 */
const COMPATIBLE_HOSTS: Array<[string, string]> = [
  ['api.deepseek.com', 'deepseek'],
  ['api.moonshot.cn', 'kimi'],
  ['dashscope.aliyuncs.com', 'qwen'],
  ['open.bigmodel.cn', 'zhipu']
];

/**
 * 算出调度服务要用的环境变量。
 *
 * 纯函数,不读文件、不发请求 —— 桌面端拿它去拼子进程的 env。
 */
export function routerEnvFromCredentials(creds: CredentialReader): RouterEnvResult {
  const env: Record<string, string> = {};
  const skipped: Array<{ slot: string; reason: string }> = [];

  const put = (provider: string, key: string, baseUrl: string): void => {
    if (!key) return;
    env[routerKeyEnv(provider)] = key;
    // 用户自己配了端点就照他的来(代理、兼容网关都靠这条)。
    if (baseUrl) env[routerBaseUrlEnv(provider)] = baseUrl;
  };

  for (const [slot, provider] of DIRECT_SLOTS) {
    put(
      provider,
      (creds.get(slot) ?? '').trim(),
      (creds.get(slot + ':baseUrl') ?? '').trim()
    );
  }

  const compatKey = (creds.get('compatible') ?? '').trim();
  const compatBase = (creds.get('compatible:baseUrl') ?? '').trim();
  if (compatKey) {
    const hit = COMPATIBLE_HOSTS.find(([host]) => compatBase.includes(host));
    if (hit) {
      put(hit[1], compatKey, compatBase);
    } else {
      skipped.push({
        slot: 'compatible',
        reason: '认不出这个端点是哪一家的厂商:' + (compatBase || '(没配端点)') +
          ' —— 调度服务的模型池里只有 DeepSeek / Kimi / 通义 / 智谱这几家'
      });
    }
  }


  return { env, skipped };
}
