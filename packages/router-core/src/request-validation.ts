/**
 * 输入审核 · 参数校验 —— 主链路上的那一道关。
 *
 * 位置(商业化流程图 ④→⑤):④携带 UID + 参数 → **输入审核 · 参数校验** → ⑤调用上游。
 * 这一层就是 ④ 与 ⑤ 之间那一道:请求体在发出去之前**集中过一遍**,
 * 一次把所有不对的地方都指出来 —— 不用「改一个报一个」来回试。
 *
 * 铁律:router-core 里不许有任何 IO(不读文件、不发请求、不读环境变量)。
 * 纯函数才能被两端共用:路由器拿它当闸门,客户端拿它做本地预检。
 *
 * ── 这一层管什么、不管什么(别把这两件事混起来)────────────────────────
 *   · **形状**(这一层管):模型名的**形式**对不对、消息形状对不对、
 *     max_tokens / temperature / stream / tools 的取值范围对不对。
 *   · **存在**(这一层管不了):「这个模型 id 在不在模型表里」——模型表在
 *     apps/router,客户端本地没有,查不了。
 *     **模型存不存在由调度服务判(权威在 pinned-errors.ts),本模块只查形状。**
 *     客户端的本地预检是**优化**(形状问题不往返),**不是权威**。
 *     形式合法 ≠ 这个模型存在 —— 这两件事被混为一谈时,用户会以为
 *     「模型名对」就等于「能用这个模型」。
 *
 * ── 与既有真源的关系(别另抄一份)──────────────────────────────────────
 *   · 模型名的解析只有 parseRole / parsePinnedModel(types.ts)——**调用它们**,
 *     这里不自己再写一套「哪些名字算合法」。
 *   · **校验 code 的真源只有 VALIDATION_CODES**(就在本文件里):问题的分类
 *     由它推导成 ValidationCode,ValidationIssue.code 用的就是那个类型 ——
 *     写一个清单上没有的 code,连编译都过不去。
 *   · 「请求级错优先于资源级错」是 R2 定下的口径:请求本身不合法是**请求级**错,
 *     额度用完是**资源级**错 —— 所以路由器把这一关放在额度闸门**之前**。
 */
import { parsePinnedModel, parseRole } from './types.js';

/**
 * 一条问题:哪个字段、哪一类问题、给人看的话。
 *
 * field 是**字段名**(messages 里带序号:messages[2])——
 * 客户端要靠它指出「改哪儿」,所以要能定位到具体那一条,不能只说「messages 不对」。
 */
export interface ValidationIssue {
  /** 出问题的字段(带序号时形如 messages[2]) */
  field: string;
  /**
   * 机器可读的分类。
   *
   * ⚠ **类型是 ValidationCode,不是 string** —— 写一个清单上没有的 code
   * 就是**编译错误**(类型是从 VALIDATION_CODES 推导出来的联合类型)。
   *
   * 为什么非得收着:客户端按 code 分辨「哪一类错」,界面按 code 给中文说法。
   * 少写一个 code,那一类错在用户眼前就**显示成裸字段名** —— 那是真实的
   * 用户可见缺陷。所以「忘了登记」必须在**编译期**就红,不能留到线上才发现。
   *
   * (类型定义在下面:ValidationCode —— 它从 VALIDATION_CODES 推导,不是手写一遍。)
   */
  code: ValidationCode;
  /** 给人看的话 */
  message: string;
}

/** 校验通过的请求(归一化之后的形状)。 */
export interface ValidatedChatRequest {
  /** 模型名(原样:角色形式或钉住形式) */
  model: string;
  /** 消息数组(原样) */
  messages: unknown[];
  /** max_tokens(没给就是 undefined) */
  maxTokens?: number;
  /** temperature(没给就是 undefined) */
  temperature?: number;
  /**
   * 推理深度(没给就是 undefined)。
   *
   * ⚠ **线上叫 `reasoning_effort`,这里归一化叫 `effort`**:校验器从线上那个
   * 字段读(见下面 effort 那一段),归一化之后放在这一个键上(内部形状)。
   */
  effort?: string;
  /** 是不是流式(没给就是 false) */
  stream: boolean;
  /** 工具清单(没给就是空数组) */
  tools: unknown[];
}

/** 校验结果:要么通过并给出归一化后的值,要么一次报全所有问题。 */
export type ChatRequestValidation =
  | { ok: true; value: ValidatedChatRequest }
  | { ok: false; errors: ValidationIssue[] };

/**
 * 问题的分类清单 —— **这一份是真源**。
 *
 * 客户端按 code 分辨「哪一类错」(要不要换路、要不要提示用户改哪儿),
 * 界面按 code 给中文说法。少写一个 code,那一类错就显示成裸字段名。
 *
 * ⚠ **它同时是类型的真源**:ValidationCode 由这份清单推导,
 * ValidationIssue.code 用的就是那个类型。于是:
 *   · 往清单里加一个 code = 给类型加一个取值(合法新增,同批补语料);
 *   · 在别处写一个清单上没有的 code = **编译错误** —— 双引号写法照样是
 *     字面量类型不匹配,运行时拼接出来是 string,同样不匹配那个联合类型。
 */
export const VALIDATION_CODES = [
  'body_not_object',
  'model_invalid',
  'messages_invalid',
  'messages_no_user',
  'max_tokens_invalid',
  'temperature_invalid',
  'stream_invalid',
  'tools_invalid'
] as const;

/**
 * 问题的分类 —— **从 VALIDATION_CODES 推导**,不是手写一遍。
 *
 * 手写一遍的话,清单与类型各说各话(加了一边忘了另一边),
 * 那时「未登记的 code」又能溜进来 —— 那正是这个类型要堵的洞。
 */
export type ValidationCode = (typeof VALIDATION_CODES)[number];

/**
 * max_tokens 的上限:131072(128K)。
 *
 * 再大就是别家的上下文窗口口径了 —— 这一层只管「取值合不合理」,
 * 不替模型表决定「这个模型最多能吃多少」。
 */
export const MAX_TOKENS_LIMIT = 131072;

/** temperature 的下界。 */
export const TEMPERATURE_MIN = 0;

/** temperature 的上界。 */
export const TEMPERATURE_MAX = 2;

/**
 * 模型名不合法时的那句提示 —— **唯一真源**。
 *
 * 路由器那一条兜底分支与这一层共用它:同一类错两处各写一遍,
 * 用户就会看到两种说法(还以为它们是两种错)。
 */
export const MODEL_FORMAT_MESSAGE =
  '模型名必须是 yueya/auto、yueya/batch、yueya/escalate、yueya/judge 或 yueya/model/<模型 id>';

/**
 * 消息里允许的 role。
 *
 * ⚠ **含 system**:OpenAI 兼容协议把系统提示放在 messages 的第一条
 * (role:'system')—— 客户端的 OpenAI 适配器就是这么发的
 * (packages/core/src/providers/openai.ts)。只认 user/assistant/tool 的话,
 * 每一个带系统提示的正常请求都会被判成不合法。
 */
const MESSAGE_ROLES = ['system', 'user', 'assistant', 'tool'] as const;

/** 是不是一个普通对象(排除 null 与数组)。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 这条消息的 content 合不合法。
 *
 * 三种合法形态:
 *   · 字符串 —— 最常见的那种;
 *   · 数组 —— 多模态分片(每片是对象或字符串);
 *   · null / undefined —— **只有带工具调用的助手消息**允许这样:
 *     OpenAI 协议里「这条消息只有 tool_calls、没有正文」就是这么写的
 *     (客户端的适配器也是这么转的:content: null + tool_calls)。
 */
function contentOk(m: Record<string, unknown>): boolean {
  const content = m['content'];
  if (typeof content === 'string') return true;
  if (Array.isArray(content)) {
    // 分片数组:每片得是个对象或字符串 —— 别的(数字、null)不是分片。
    return content.every((part) => typeof part === 'string' || isPlainObject(part));
  }
  if (content === null || content === undefined) {
    const calls = m['tool_calls'];
    return Array.isArray(calls) && calls.length > 0;
  }
  return false;
}

/**
 * 这个工具项合不合法 —— **两种形状都认**。
 *
 *   · 内部形状:{ name, inputSchema } —— 客户端内部用的形状
 *     (packages/core/src/providers/types.ts 的 ToolSpec);
 *   · 线上形状:{ type:'function', function:{ name, parameters } } ——
 *     OpenAI 兼容协议在**线上**传的就是它(适配器转出来的那一版)。
 *
 * 只认一种的话,另一半永远会被判成不合法 —— 而线上收到的是另一种。
 */
function toolOk(tool: unknown): boolean {
  if (!isPlainObject(tool)) return false;
  // 线上形状
  const fn = tool['function'];
  if (isPlainObject(fn)) {
    const name = fn['name'];
    if (typeof name !== 'string' || name.trim() === '') return false;
    const params = fn['parameters'];
    // parameters 可以缺(没有参数的工具就是空的),但不能是别的东西。
    if (params === undefined) return true;
    return isPlainObject(params);
  }
  // 内部形状
  const name = tool['name'];
  if (typeof name !== 'string' || name.trim() === '') return false;
  return isPlainObject(tool['inputSchema']);
}

/**
 * 校验一次聊天请求。
 *
 * **一次报全所有问题**(errors[]):输入审核的价值就在「一次告诉你哪里都不对」。
 * 遇到第一个就停的话,用户改一个发一次、来回好几趟 —— 那不是审核,是刁难。
 *
 * @param body 请求体(unknown —— 客户端发来的东西什么形状都可能)
 *
 * ⚠ **不判「模型存不存在」**:「钉住的模型不存在或已停用」在调度服务那边有
 * 它自己的权威判定与**文案契约**(见 router-core/pinned-errors)——
 * 两边各判一次,客户端的匹配器就会**静默失配**(多退避重试、不报错)。
 * 所以这里**没有** opts.pinnedModelIds 那一档:
 * **模型存不存在由调度服务判(权威在 pinned-errors.ts),本模块只查形状。**
 */
export function validateChatRequest(body: unknown): ChatRequestValidation {
  // 请求体不是对象就什么也查不了 —— 只报这一条。
  if (!isPlainObject(body)) {
    return {
      ok: false,
      errors: [
        { field: 'body', code: 'body_not_object', message: '请求体必须是一个对象' }
      ]
    };
  }
  const b = body as Record<string, unknown>;
  const errors: ValidationIssue[] = [];

  // ── model ────────────────────────────────────────────────────────────
  // 形式合法 ≠ 这个模型存在:这里只判**形式**(四种角色形式之一,或钉住形式)。
  const model = typeof b['model'] === 'string' ? b['model'] : '';
  // 模型名的解析只有 types.ts 那一份(唯一真源)—— 这里调用它,不自己再写一套。
  const role = model === '' ? null : parseRole(model);
  const pinnedId = model === '' ? null : parsePinnedModel(model);
  if (!role && !pinnedId) {
    errors.push({ field: 'model', code: 'model_invalid', message: MODEL_FORMAT_MESSAGE });
  }

  // ── messages ─────────────────────────────────────────────────────────
  const rawMessages = b['messages'];
  let messages: unknown[] = [];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    errors.push({
      field: 'messages',
      code: 'messages_invalid',
      message: 'messages 必须是非空数组'
    });
  } else {
    messages = rawMessages;
    let sawUser = false;
    rawMessages.forEach((m, i) => {
      const field = 'messages[' + i + ']';
      if (!isPlainObject(m)) {
        errors.push({ field, code: 'messages_invalid', message: '这一条必须是对象' });
        return;
      }
      const r = m['role'];
      if (typeof r !== 'string' || !(MESSAGE_ROLES as readonly string[]).includes(r)) {
        errors.push({
          field,
          code: 'messages_invalid',
          message: 'role 只能是 system、user、assistant、tool'
        });
        return;
      }
      if (r === 'user') sawUser = true;
      if (!contentOk(m)) {
        errors.push({
          field,
          code: 'messages_invalid',
          message: 'content 必须是字符串或分段数组(只带工具调用的助手消息可以没有正文)'
        });
      }
    });
    // 末条:必须是用户消息,或者工具结果。
    //
    // ⚠ **为什么工具结果也算**:工具闭环的第二轮开始,消息列表的末尾是
    // 工具结果(不是用户消息)—— 那是一次**合法**的请求
    // (客户端的 agent 循环就是这么发的)。只认「末条必须是 user」的话,
    // 每一个用得上工具的对话都会在第二轮被判成不合法。
    //
    // 真正要拦的是「没有用户输入」—— 那才是没法干活。
    const last = rawMessages[rawMessages.length - 1];
    const lastRole = isPlainObject(last) ? last['role'] : undefined;
    const lastRoleOk =
      typeof lastRole === 'string' && (MESSAGE_ROLES as readonly string[]).includes(lastRole);
    if (!sawUser) {
      errors.push({
        field: 'messages',
        code: 'messages_no_user',
        message: '消息里没有用户输入,没法干活'
      });
    } else if (lastRoleOk && lastRole !== 'user' && lastRole !== 'tool') {
      errors.push({
        field: 'messages',
        code: 'messages_no_user',
        message: '最后一条必须是用户消息(或工具结果),现在是 ' + String(lastRole)
      });
    }
  }

  // ── max_tokens ───────────────────────────────────────────────────────
  const rawMax = b['max_tokens'];
  let maxTokens: number | undefined;
  if (rawMax !== undefined && rawMax !== null) {
    if (
      typeof rawMax === 'number' &&
      Number.isInteger(rawMax) &&
      rawMax > 0 &&
      rawMax <= MAX_TOKENS_LIMIT
    ) {
      maxTokens = rawMax;
    } else {
      errors.push({
        field: 'max_tokens',
        code: 'max_tokens_invalid',
        message: 'max_tokens 必须是 1 到 ' + MAX_TOKENS_LIMIT + ' 之间的整数'
      });
    }
  }

  // ── temperature ──────────────────────────────────────────────────────
  const rawTemp = b['temperature'];
  let temperature: number | undefined;
  if (rawTemp !== undefined && rawTemp !== null) {
    if (
      typeof rawTemp === 'number' &&
      Number.isFinite(rawTemp) &&
      rawTemp >= TEMPERATURE_MIN &&
      rawTemp <= TEMPERATURE_MAX
    ) {
      temperature = rawTemp;
    } else {
      errors.push({
        field: 'temperature',
        code: 'temperature_invalid',
        message: 'temperature 必须是 ' + TEMPERATURE_MIN + ' 到 ' + TEMPERATURE_MAX + ' 之间的数'
      });
    }
  }

  // ── stream ───────────────────────────────────────────────────────────
  const rawStream = b['stream'];
  let stream = false;
  if (rawStream !== undefined && rawStream !== null) {
    if (typeof rawStream === 'boolean') {
      stream = rawStream;
    } else {
      errors.push({
        field: 'stream',
        code: 'stream_invalid',
        message: 'stream 必须是布尔值'
      });
    }
  }

  // ── effort ───────────────────────────────────────────────────────────
  // **线上字段叫 reasoning_effort,这里归一化叫 effort** —— 读的是线上那个
  // 字段(见 packages/core/src/providers/openai.ts:
  // if (req.effort) body['reasoning_effort'] = req.effort;),
  // 归一化之后放在 value.effort 上(内部形状)。
  //
  // 没有单独的 code(取值范围那一份清单里没有这一项),所以只带字符串形态;
  // 别的形态不在这儿报错 —— 它原样转发给上游,由上游自己拒。
  const rawEffort = b['reasoning_effort'];
  const effort = typeof rawEffort === 'string' ? rawEffort : undefined;

  // ── tools ────────────────────────────────────────────────────────────
  const rawTools = b['tools'];
  const tools: unknown[] = [];
  if (rawTools !== undefined && rawTools !== null) {
    if (!Array.isArray(rawTools)) {
      errors.push({ field: 'tools', code: 'tools_invalid', message: 'tools 必须是数组' });
    } else {
      rawTools.forEach((t, i) => {
        if (!toolOk(t)) {
          errors.push({
            field: 'tools[' + i + ']',
            code: 'tools_invalid',
            message: '每个工具都要有非空的 name 与对象形态的 inputSchema'
          });
        }
      });
      tools.push(...rawTools);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      model,
      messages,
      maxTokens,
      temperature,
      effort,
      stream,
      tools
    }
  };
}

/**
 * 把一堆问题拼成一句人话 —— 客户端本地预检与界面都用它。
 *
 * 「哪个字段不对」要写在明面上:用户要能照着改。
 * 一次列全:比「改一个发一次」省事得多。
 */
export function formatValidationIssues(errors: ValidationIssue[]): string {
  if (errors.length === 0) return '';
  return errors.map((e) => e.field + ':' + e.message).join(';');
}
