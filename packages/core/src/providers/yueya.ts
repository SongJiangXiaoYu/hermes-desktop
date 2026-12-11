import { createOpenAIAdapter } from './openai.js';
import {
  NO_ERROR_CODE_TEXT,
  ROUTER_META_FIELD,
  type RouterMeta
} from '@hermes/router-core';
import type { ProviderAdapter, ProviderEvent, ProviderRequest } from './types.js';

export interface YueyaOptions {
  apiKey: string;
  baseUrl?: string;
  id?: string;
  label?: string;
}

/** 调度服务默认在本机。远端部署时由凭据里的 yueya:baseUrl 覆盖。 */
export const YUEYA_BASE_URL = 'http://127.0.0.1:8787/v1';

/**
 * 月牙调度 provider。
 *
 * 复用 OpenAI 兼容适配器,只是多要一个 extraField: 调度服务在 SSE 末尾
 * 会补一条带 xueya 字段的元数据行,这里把它翻译成 route_info 事件,
 * 让上层知道「这次实际用了哪个模型、花了多少钱」。
 */
/**
 * 调度元数据。
 *
 * 形状直接从 ProviderEvent 推出来 —— types.ts 里那个 route_info 变体才是真源。
 * 手抄一份的话,以后给变体加字段这里不会报错,字段会被静默丢掉。
 *
 * 去掉 kind:它只是事件判别式,由 yield 那行补上;载荷本身没有这一项。
 */
type RouteInfo = Omit<Extract<ProviderEvent, { kind: 'route_info' }>, 'kind'>;

/**
 * 客户端从元数据载荷里读的字段。
 *
 * 键集合必须等于 RouterMeta 的键集合 —— 有测试钉住:
 * 协议加了字段而这里没读,那个字段的值就会被静默丢掉
 * (priced 读不到就成 false,界面把已定价的调用显示成「未定价」)。
 *
 * 返回 Partial<RouterMeta>:字段名必须出自共享契约 ——
 * 协议里改个名,这里就编译不过,而不是两边都编译通过、客户端静默降级。
 */
function readMetaFields(payload: Record<string, unknown>): Partial<RouterMeta> {
  const p = payload as Partial<RouterMeta>;
  return {
    request_id: p.request_id,
    provider: p.provider,
    model: p.model,
    tier: p.tier,
    cost_usd: p.cost_usd,
    priced: p.priced,
    usage_estimated: p.usage_estimated,
    // 决策那七个字段 —— 线上契约是 snake_case,这里读的就是契约里的名字。
    difficulty: p.difficulty,
    decision_source: p.decision_source,
    decision_model: p.decision_model,
    decision_preferred: p.decision_preferred,
    decision_reason: p.decision_reason,
    decision_confidence: p.decision_confidence,
    decision_latency_ms: p.decision_latency_ms,
    // 这一次的批量分工(JSON 数组字符串;没有分工就是 '[]')。
    decision_workers: p.decision_workers,
    // 分工被丢弃的原因(没有丢弃就是空串)。
    decision_workers_reason: p.decision_workers_reason,
    // 参数被丢弃的原因(没有丢弃就是空串)。
    decision_params_reason: p.decision_params_reason
  };
}

/**
 * 客户端实际读的字段名(运行时可见):防漂移测试拿它跟 RouterMeta 的键集合比。
 */
export const YUEYA_META_KEYS: string[] = Object.keys(readMetaFields({}));

/**
 * 从 extra 载荷里取出调度元数据。
 *
 * 必填字段读不到就整条作废(返回 null)—— 宁可没有,也不要拿猜的数据冒充结论。
 * 补零值会把「读不到」伪装成「真的是 0」:界面就会把已定价的调用显示成「未定价」。
 */
function toRouteInfo(payload: Record<string, unknown>): RouteInfo | null {
  const m = readMetaFields(payload);
  const requestId = m.request_id;
  const provider = m.provider;
  const model = m.model;
  const tier = m.tier;
  const costUsd = m.cost_usd;
  const priced = m.priced;
  const usageEstimated = m.usage_estimated;
  // 少一个字段都不给:字段名对不上就是协议漂移,不是「这次调用恰好没花钱」。
  if (typeof requestId !== 'string') return null;
  if (typeof provider !== 'string') return null;
  if (typeof model !== 'string') return null;
  if (typeof tier !== 'string') return null;
  if (typeof costUsd !== 'number') return null;
  if (typeof priced !== 'boolean') return null;
  if (typeof usageEstimated !== 'boolean') return null;
  // 决策那七个字段同样是必填 —— 少一个就整条作废:
  // 决策结果必须完整(判了什么难度、为什么、把握多大、是不是兜底),
  // 缺一块就补零值的话,界面会把「没读到」显示成「真的是 0」。
  if (typeof m.difficulty !== 'string') return null;
  if (typeof m.decision_source !== 'string') return null;
  if (typeof m.decision_model !== 'string') return null;
  if (typeof m.decision_preferred !== 'string') return null;
  if (typeof m.decision_reason !== 'string') return null;
  if (typeof m.decision_confidence !== 'number' || !Number.isFinite(m.decision_confidence)) return null;
  if (typeof m.decision_latency_ms !== 'number' || !Number.isFinite(m.decision_latency_ms)) return null;
  // 分工那一份同样是必填:它是**字符串**(没有分工就是 '[]'),
  // 客户端读它不用做类型判断。缺了就整条作废 ——
  // 补一个空数组会把「没读到」伪装成「这次没有分工」。
  if (typeof m.decision_workers !== 'string') return null;
  // 分工被丢弃的原因同样是必填:它是**字符串**(没丢就是空串)。
  // 缺了就整条作废 —— 补一个空串会把「没读到」伪装成「这次没丢过分工」。
  if (typeof m.decision_workers_reason !== 'string') return null;
  // 参数被丢弃的原因同样是必填:它是**字符串**(没丢就是空串)。
  // 缺了就整条作废 —— 补一个空串会把「没读到」伪装成「这次没丢过参数」。
  if (typeof m.decision_params_reason !== 'string') return null;
  return {
    requestId,
    provider,
    model,
    tier,
    costUsd,
    priced,
    usageEstimated,
    // 这一段是**两套字段名的唯一转换点**:
    // 线上契约(snake_case,元数据行与响应头)→ core 内部事件(camelCase)。
    // 少写一个字母,界面就会静默显示成「未定价」之类的东西。
    difficulty: m.difficulty,
    decisionSource: m.decision_source,
    decisionModel: m.decision_model,
    decisionPreferred: m.decision_preferred,
    decisionReason: m.decision_reason,
    decisionConfidence: m.decision_confidence,
    decisionLatencyMs: m.decision_latency_ms,
    decisionWorkers: m.decision_workers,
    decisionWorkersReason: m.decision_workers_reason,
    decisionParamsReason: m.decision_params_reason
  };
}

export function createYueyaAdapter(opts: YueyaOptions): ProviderAdapter {
  const base = createOpenAIAdapter({
    id: opts.id ?? 'yueya',
    label: opts.label ?? '月牙调度',
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl ?? YUEYA_BASE_URL,
    // 字段名只有 @hermes/router-core 一处真源:改了一边另一边必须跟着改,
    // 不然客户端会静默读不到调度元数据。
    extraField: ROUTER_META_FIELD
  });

  return {
    id: base.id,
    label: base.label,
    supportsReasoning: base.supportsReasoning,
    supportsTools: base.supportsTools,
    listModels: () => base.listModels(),
    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      // 调度服务在流末尾补一条元数据行,但上游可能重复带同一个字段 ——
      // 每条都发出去会被当成多次调用,成本就重复记了。
      // 所以这里只留最后一条,等流结束再发出去。
      let latest: RouteInfo | null = null;
      for await (const ev of base.stream(req)) {
        if (ev.kind === 'extra') {
          const info = toRouteInfo(ev.payload);
          if (info) latest = info;
          continue;
        }
        if (ev.kind === 'error' && !ev.code) {
          // 调度服务**没有给错误码**(老版本的服务端就是这样)。
          //
          // 如实说明,不许瞎猜是哪一类错:按状态码猜的话,同一个 400 可能是
          // 「参数不对」也可能是「模型不存在」—— 猜错了用户会去改一个没坏的设置。
          yield { ...ev, message: NO_ERROR_CODE_TEXT + ':' + ev.message };
          continue;
        }
        yield ev;
      }
      if (latest) yield { kind: 'route_info', ...latest };
    }
  };
}
