import { MINIMAX_MODELS } from './minimax.js';

/**
 * 各 provider 的常用模型清单。
 *
 * 参考 Kimi / MiniMax Code / DeepSeek 的做法:把已知的模型 id 直接列出来供点选,
 * 而不是只留一个空输入框让人手打。没有清单的 provider 在界面上仍提供可自由输入
 * 的「自定义」入口,不猜名字(猜错的模型 id 会让用户以为是产品 bug)。
 */
export const PROVIDER_MODELS: Record<string, string[]> = {
  minimax: [...MINIMAX_MODELS],
  anthropic: [
    'claude-sonnet-4-20250514',
    'claude-3-7-sonnet-latest',
    'claude-3-5-sonnet-latest',
    'claude-3-5-haiku-latest',
    'claude-3-opus-latest',
    'claude-3-haiku-20240307'
  ],
  openai: [
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4.1-nano',
    'o3',
    'o3-mini',
    'o4-mini',
    'o1',
    'o1-mini'
  ],
  google: [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-1.5-pro'
  ],
  // DeepSeek:model id 已核对存在(deepseek-flash 是现行名,deepseek-v4-flash 是已退役的旧名)
  deepseek: [
    'deepseek-flash',
    'deepseek-v4-pro'
  ],
  // Kimi(Moonshot):K3 系列 1,048,576 上下文
  kimi: [
    'kimi-k3',
    'kimi-k3.1-pro'
  ],
  // 通义千问(阿里云百炼的 OpenAI 兼容端点)
  qwen: [
    'qwen-flash',
    'qwen-plus',
    'qwen3.8-max'
  ],
  // 智谱 GLM
  zhipu: [
    'glm-4.7-flash',
    'glm-5.3-flash',
    'glm-5.3'
  ],
  // OpenAI 兼容通道:硅基流动 / OpenRouter 等**不在上面那几家**的厂商走这一项
  compatible: [
    'deepseek-chat',
    'deepseek-reasoner',
    'kimi-k2-0711-preview',
    'kimi-k2-turbo-preview',
    'kimi-latest',
    'moonshot-v1-8k',
    'moonshot-v1-32k',
    'moonshot-v1-128k',
    'glm-4.5',
    'glm-4.5-air',
    'glm-4-plus',
    'qwen-max',
    'qwen-plus',
    'qwen-turbo',
    'qwen3-235b-a22b'
  ],
  // 月牙调度:模型名就是角色,服务端按前缀解析(commander/batch/escalate/judge)。
  // 必须带 yueya/ 前缀 —— 服务端只认这几个全名,少了前缀会直接 400。
  yueya: [
    'yueya/auto',
    'yueya/batch',
    'yueya/escalate',
    'yueya/judge'
  ]
};

export function modelsOf(providerId: string): string[] {
  return PROVIDER_MODELS[providerId] ?? [];
}

