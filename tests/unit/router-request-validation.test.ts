/**
 * 输入审核 · 参数校验(纯函数)。
 *
 * 这一层是主链路上的「④携带参数 → **输入审核 · 参数校验** → ⑤调用上游」那一道:
 * 请求体在发出去之前**集中过一遍**,一次报全所有问题。
 *
 * 纯函数(不读文件、不发请求):路由器拿它当闸门,客户端拿它做本地预检 ——
 * 两边各写一遍,改了一边另一边就会静默失配。
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_TOKENS_LIMIT,
  MODEL_FORMAT_MESSAGE,
  VALIDATION_CODES,
  formatValidationIssues,
  validateChatRequest,
  type ValidationCode,
  type ValidationIssue,
  type ValidatedChatRequest
} from '@hermes/router-core';

/** 校验没过时把问题取出来(顺便断言确实没过)。 */
function errorsOf(res: ReturnType<typeof validateChatRequest>): ValidationIssue[] {
  expect(res.ok).toBe(false);
  return res.ok ? [] : res.errors;
}

/** 校验过了就把归一化后的值取出来。 */
function valueOf(res: ReturnType<typeof validateChatRequest>): ValidatedChatRequest {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error('这一份本来该通过');
  return res.value;
}

/** 一份最小可用的请求体(每个用例只改自己关心的那一处)。 */
function bodyOf(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'yueya/auto',
    messages: [{ role: 'user', content: '你好' }],
    ...patch
  };
}

/**
 * 一组**坏请求体**:校验器每一条会发 code 的分支,都要被它踩到。
 *
 * 它是下面那条「校验器发出的每一个 code 都登记在清单里」的语料:
 * 少踩一个分支,那条断言就可能因为「压根没跑到那一支」而空转 ——
 * 看着是绿的,其实没在防漂移。
 */
const BAD_BODIES: unknown[] = [
  // body_not_object
  null,
  '不是对象',
  [],
  // model_invalid
  bodyOf({ model: 'gpt-4o' }),
  // messages_invalid(空数组 / role 不认识 / content 不像样)
  bodyOf({ messages: [] }),
  bodyOf({ messages: [{ role: 'boss', content: '你好' }] }),
  bodyOf({ messages: [{ role: 'user', content: 42 }] }),
  // messages_no_user(一条用户消息都没有)
  bodyOf({ messages: [{ role: 'assistant', content: '你好' }] }),
  // max_tokens_invalid
  bodyOf({ max_tokens: 0 }),
  // temperature_invalid
  bodyOf({ temperature: 9 }),
  // stream_invalid
  bodyOf({ stream: 'yes' }),
  // tools_invalid
  bodyOf({ tools: 'nope' }),
  // 一份「每个字段都给上、值都踩在边界上」的请求体:
  // 将来给哪个字段加校验,这一条就会踩到它(而不是让下面那条断言空转)。
  bodyOf({
    reasoning_effort: 42,
    max_tokens: 1.5,
    temperature: NaN,
    stream: 'yes',
    tools: [{ name: '', inputSchema: '不是对象' }],
    messages: [{ role: 'user', content: 42 }]
  })
];

describe('输入审核 · 参数校验', () => {
  it('请求体不是对象 → body_not_object(只报这一条,别的查不了)', () => {
    for (const bad of [null, undefined, [], 'x', 42, true]) {
      const errs = errorsOf(validateChatRequest(bad));
      expect(errs.map((e) => e.code)).toEqual(['body_not_object']);
      expect(errs[0]!.field).toBe('body');
    }
  });

  it('四种角色形式都合法', () => {
    for (const m of ['yueya/auto', 'yueya/batch', 'yueya/escalate', 'yueya/judge']) {
      const v = valueOf(validateChatRequest(bodyOf({ model: m })));
      expect(v.model).toBe(m);
    }
  });

  it('钉住形式也合法(yueya/model/<id>)', () => {
    const v = valueOf(validateChatRequest(bodyOf({ model: 'yueya/model/minimax-m31-flash' })));
    expect(v.model).toBe('yueya/model/minimax-m31-flash');
  });

  it('模型名不合法 → model_invalid', () => {
    for (const m of ['', 'gpt-4o', 'yueya/auto/x', 'yueya/model/', 'yueya/model/a/b', 'MiniMax-M3']) {
      const errs = errorsOf(validateChatRequest(bodyOf({ model: m })));
      expect(errs.map((e) => e.code)).toContain('model_invalid');
      expect(errs[0]!.message).toBe(MODEL_FORMAT_MESSAGE);
    }
  });

  it('model 不是字符串 → 也是 model_invalid', () => {
    const errs = errorsOf(validateChatRequest(bodyOf({ model: 42 })));
    expect(errs.map((e) => e.code)).toEqual(['model_invalid']);
  });

  it('形式合法 ≠ 这个模型存在:这一层只查形式,不查存在性', () => {
    // 本地没有模型表 —— 查不了「这个 id 在不在表里」。
    // 模型存不存在由调度服务判(权威在 router-core/pinned-errors.ts):
    // 那边有它自己的判定,也有客户端要匹配的文案契约 —— 这边不抄第二份
    // (抄一份,客户端的匹配器就会静默失配:多退避重试、不报错)。
    const v = valueOf(validateChatRequest(bodyOf({ model: 'yueya/model/压根没有这个模型' })));
    expect(v.model).toBe('yueya/model/压根没有这个模型');
  });

  it('messages 不是数组或为空 → messages_invalid', () => {
    for (const m of [undefined, null, 'x', {}, []]) {
      const errs = errorsOf(validateChatRequest(bodyOf({ messages: m })));
      expect(errs.map((e) => e.code)).toContain('messages_invalid');
    }
  });

  it('每一条消息都得是对象、role 得认识、content 得像样', () => {
    // 不是对象
    expect(errorsOf(validateChatRequest(bodyOf({ messages: ['x'] })))
      .map((e) => e.code)).toContain('messages_invalid');
    // role 不认识
    const badRole = errorsOf(validateChatRequest(bodyOf({ messages: [{ role: 'boss', content: 'x' }] })));
    expect(badRole.map((e) => e.code)).toContain('messages_invalid');
    expect(badRole[0]!.field).toBe('messages[0]');
    // content 不是字符串也不是分段数组
    expect(errorsOf(validateChatRequest(bodyOf({ messages: [{ role: 'user', content: 42 }] })))
      .map((e) => e.code)).toContain('messages_invalid');
  });

  it('content 是分段数组 → 合法(多模态)', () => {
    const v = valueOf(validateChatRequest(bodyOf({
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }]
    })));
    expect(v.messages).toHaveLength(1);
  });

  it('content 为 null 但带 tool_calls → 合法(只带工具调用的助手消息)', () => {
    const v = valueOf(validateChatRequest(bodyOf({
      messages: [
        { role: 'user', content: '跑一下' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] },
        { role: 'tool', content: '跑完了' }
      ]
    })));
    expect(v.messages).toHaveLength(3);
  });

  it('末条是「只有工具调用、没有工具结果」的助手消息 → 请求是断的', () => {
    const errs = errorsOf(validateChatRequest(bodyOf({
      messages: [
        { role: 'user', content: '跑一下' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] }
      ]
    })));
    expect(errs.map((e) => e.code)).toContain('messages_no_user');
  });

  it('content 为 null 又没有 tool_calls → messages_invalid', () => {
    expect(errorsOf(validateChatRequest(bodyOf({ messages: [{ role: 'user', content: null }] })))
      .map((e) => e.code)).toContain('messages_invalid');
  });

  it('role=system 合法(客户端适配器把系统提示放在第一条)', () => {
    const v = valueOf(validateChatRequest(bodyOf({
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' }
      ]
    })));
    expect(v.messages).toHaveLength(2);
  });

  it('一条用户消息都没有 → messages_no_user(没有用户输入就没法干活)', () => {
    const errs = errorsOf(validateChatRequest(bodyOf({
      messages: [{ role: 'assistant', content: '你好' }]
    })));
    expect(errs.map((e) => e.code)).toEqual(['messages_no_user']);
  });

  it('末条是工具结果 → 合法(工具闭环的第二轮就是这么发的)', () => {
    const v = valueOf(validateChatRequest(bodyOf({
      messages: [
        { role: 'user', content: '跑一下' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] },
        { role: 'tool', content: '跑完了' }
      ]
    })));
    expect(v.messages).toHaveLength(3);
  });

  it('末条是助手消息(悬着) → messages_no_user', () => {
    const errs = errorsOf(validateChatRequest(bodyOf({
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好' }
      ]
    })));
    expect(errs.map((e) => e.code)).toEqual(['messages_no_user']);
  });

  it('max_tokens:正整数且不超过上限 → 合法', () => {
    expect(valueOf(validateChatRequest(bodyOf({ max_tokens: 1 }))).maxTokens).toBe(1);
    expect(valueOf(validateChatRequest(bodyOf({ max_tokens: MAX_TOKENS_LIMIT }))).maxTokens)
      .toBe(MAX_TOKENS_LIMIT);
    // 没给就是没给
    expect(valueOf(validateChatRequest(bodyOf())).maxTokens).toBeUndefined();
  });

  it('max_tokens 不合法 → max_tokens_invalid', () => {
    for (const v of [0, -1, 1.5, MAX_TOKENS_LIMIT + 1, '100', {}]) {
      const errs = errorsOf(validateChatRequest(bodyOf({ max_tokens: v })));
      expect(errs.map((e) => e.code)).toEqual(['max_tokens_invalid']);
    }
  });

  it('temperature 在 [0,2] 里 → 合法', () => {
    expect(valueOf(validateChatRequest(bodyOf({ temperature: 0 }))).temperature).toBe(0);
    expect(valueOf(validateChatRequest(bodyOf({ temperature: 2 }))).temperature).toBe(2);
    expect(valueOf(validateChatRequest(bodyOf({ temperature: 0.7 }))).temperature).toBe(0.7);
  });

  it('temperature 不合法 → temperature_invalid', () => {
    for (const v of [-0.1, 2.1, '0.5', NaN, Infinity]) {
      const errs = errorsOf(validateChatRequest(bodyOf({ temperature: v })));
      expect(errs.map((e) => e.code)).toEqual(['temperature_invalid']);
    }
  });

  it('stream 得是布尔 → stream_invalid', () => {
    expect(valueOf(validateChatRequest(bodyOf({ stream: true }))).stream).toBe(true);
    expect(valueOf(validateChatRequest(bodyOf({ stream: false }))).stream).toBe(false);
    // 没给就是没给
    expect(valueOf(validateChatRequest(bodyOf())).stream).toBe(false);
    for (const v of ['true', 1, {}]) {
      const errs = errorsOf(validateChatRequest(bodyOf({ stream: v })));
      expect(errs.map((e) => e.code)).toEqual(['stream_invalid']);
    }
  });

  it('reasoning_effort(线上字段名)→ 归一化成 effort', () => {
    // 线上那一跳发出去的是 reasoning_effort(见 packages/core/src/providers/openai.ts:
    // if (req.effort) body['reasoning_effort'] = req.effort;)。
    // 校验器读的就是它 —— 读 'effort' 的话这一项恒为 undefined
    // (那个键在线上压根不存在,读它等于查了一个不存在的字段)。
    const v = valueOf(validateChatRequest(bodyOf({ reasoning_effort: 'high' })));
    expect(v.effort).toBe('high');
    // 没给就是没给
    expect(valueOf(validateChatRequest(bodyOf())).effort).toBeUndefined();
    // 人造的那个键(effort)不是线上字段:它不该被读进来
    expect(valueOf(validateChatRequest(bodyOf({ effort: 'high' }))).effort).toBeUndefined();
  });

  it('tools:内部形状与线上形状都认', () => {
    const v = valueOf(validateChatRequest(bodyOf({
      tools: [
        { name: 'read_file', description: '读文件', inputSchema: { type: 'object' } },
        { type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }
      ]
    })));
    expect(v.tools).toHaveLength(2);
  });

  it('tools 不合法 → tools_invalid', () => {
    expect(errorsOf(validateChatRequest(bodyOf({ tools: 'x' })))
      .map((e) => e.code)).toEqual(['tools_invalid']);
    // 缺 name
    expect(errorsOf(validateChatRequest(bodyOf({ tools: [{ inputSchema: {} }] })))
      .map((e) => e.code)).toEqual(['tools_invalid']);
    // name 是空串
    expect(errorsOf(validateChatRequest(bodyOf({ tools: [{ name: '  ', inputSchema: {} }] })))
      .map((e) => e.code)).toEqual(['tools_invalid']);
    // inputSchema 不是对象
    expect(errorsOf(validateChatRequest(bodyOf({ tools: [{ name: 'x', inputSchema: 'y' }] })))
      .map((e) => e.code)).toEqual(['tools_invalid']);
  });

  it('一次报全所有问题(不是遇到第一个就停)', () => {
    const errs = errorsOf(validateChatRequest({
      model: '不是角色形式',
      messages: [{ role: 'boss', content: 42 }],
      max_tokens: -1,
      temperature: 9,
      stream: 'yes',
      tools: 'nope'
    }));
    const got = new Set(errs.map((e) => e.code));
    // 显式标成 ValidationCode[]:code 的类型收窄之后,这里写宽了就会编不过
    // (那条断言本来就在说「这些**分类**都得出现」,不是「这些字符串」)。
    const expected: ValidationCode[] = [
      'model_invalid', 'messages_invalid', 'messages_no_user',
      'max_tokens_invalid', 'temperature_invalid', 'stream_invalid', 'tools_invalid'
    ];
    for (const code of expected) {
      expect(got.has(code)).toBe(true);
    }
  });

  it('校验器发出的每一个 code 都登记在清单里(新加 code 忘了登记 → 这里会红)', () => {
    // ⚠ **别写成「清单 == 它自己的一份手抄副本」** —— 那样新加一个没登记的
    // code 它照样绿,而它声称防的正是这件事。
    //
    // 这里改成:**用一组坏请求体收集校验器实际发出的 code**,断言它们
    // 全部在 VALIDATION_CODES 里 —— 往校验器里加一个新 code 但不登记清单,
    // 这条测试必须失败。
    //
    // ⚠ **为什么类型收紧之后还留这条**:类型那道网(ValidationCode)管的是
    // 「写出来的 code 在不在清单里」;这条管的是另外两件类型管不了的事:
    //   · 方向一:**实际发出的** code ⊆ 清单;
    //   · 方向二:清单里没有**死代码**(登记了却压根发不出来)。
    const emitted = new Set<string>();
    for (const body of BAD_BODIES) {
      const res = validateChatRequest(body);
      if (res.ok) continue;
      for (const e of res.errors) emitted.add(e.code);
    }
    const known = new Set<string>(VALIDATION_CODES);
    // 方向一:校验器发了清单上没有的 code → 那一类错在客户端会显示成裸字段名
    expect([...emitted].filter((c) => !known.has(c))).toEqual([]);
    // 方向二:清单上的每一种都得被这组坏请求体踩到 —— 否则方向一可能因为
    // 「压根没跑到那一支」而空转(看着绿,其实没在防漂移)。
    //
    // ⚠ **方向二是有意的 fail-closed**:合法新增一个 code 时,必须**同批**
    // 补语料(否则这里红)。这是设计,不是缺陷。
    expect([...emitted].sort()).toEqual([...known].sort());
  });

  it('未登记的 code 是编译错误(去掉 @ts-expect-error 就编不过)', () => {
    // 这条是**类型层**的断言:下面那行必须是编译错误,否则 tsc 会报
    // 「Unused '@ts-expect-error' directive」——
    // 也就是说「忘了登记 code 会被编译期拦住」这件事本身被钉住了。
    //
    // ⚠ 运行期验不了类型(类型在编译后就没了):它由
    // `npm run type-check`(tsc -b,含 tests 工程)把关。
    //
    // 双引号写法与运行时拼接也一样被拦住:前者是字面量类型不匹配,
    // 后者拼出来是 string,同样不匹配那个联合类型。
    // @ts-expect-error 'zzz_not_registered' 不在 VALIDATION_CODES 里 —— 未登记的 code 必须是编译错误
    const bad: ValidationIssue = { field: 'model', code: 'zzz_not_registered', message: '故意造一个未登记的分类' };
    expect(bad.code).toBe('zzz_not_registered');
  });
});

describe('把问题拼成人话', () => {
  it('每个问题都要带上字段名(用户要能照着改)', () => {
    const text = formatValidationIssues([
      { field: 'model', code: 'model_invalid', message: '模型名必须是 …' },
      { field: 'messages[2]', code: 'messages_invalid', message: '这一条必须是对象' }
    ]);
    expect(text).toContain('model:');
    expect(text).toContain('messages[2]:');
    expect(text).toContain(';');
  });

  it('没有问题时是空串', () => {
    expect(formatValidationIssues([])).toBe('');
  });
});
