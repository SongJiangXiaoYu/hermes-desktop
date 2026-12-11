/**
 * 错误响应的形状 —— **只有这一份**。
 *
 * 三种 400(请求体不是合法 JSON / 请求体必须是 JSON 对象 / 参数校验不过)
 * 之前是三处各写一遍,顶层字段各不相同:客户端拿到 400 时分不清
 * 「服务端连错误格式都没统一」还是「这一类错另有含义」。
 *
 * 现在统一成:
 *   { ok:false, code:'<错误码>', error:'<一句话>', errors?:[...] }
 *
 * · 顶层 `code` **恒定**来自 @hermes/router-core 的错误码清单(唯一真源);
 * · `error` 是这一次的**具体**说法(额度用了多少、哪个字段不对);
 * · `errors[]` 是**字段级**明细(能带就带:「一次报全所有问题」是校验层的口径)。
 *
 * ⚠ `errors[]` 里的 code 是**字段级校验码**(VALIDATION_CODES 那个命名空间),
 *   与顶层的响应级错误码是两回事 —— `bad_request` 是响应级,
 *   `model_invalid` 是字段级。**不许互相重声明**。
 */
import type { ServerResponse } from 'node:http';
import { errorText, type ErrorCode, type ValidationIssue } from '@hermes/router-core';

/** 错误响应体(顶层三件 + 可选的字段级明细 + 端点自己要的额外字段)。 */
export interface RouterErrorBody {
  ok: false;
  /** 响应级错误码(唯一真源:@hermes/router-core) */
  code: ErrorCode;
  /** 这一次的具体说法 */
  error: string;
  /** 字段级明细(能带就带) */
  errors?: ValidationIssue[];
  [key: string]: unknown;
}

/**
 * 造一个错误响应体。
 *
 * extra 放端点自己要的额外字段(402 的额度三个数、502 的上游原文)。
 */
export function errorBody(
  code: ErrorCode,
  message: string,
  extra?: { errors?: ValidationIssue[] } & Record<string, unknown>
): RouterErrorBody {
  return {
    ok: false,
    code,
    error: message,
    ...(extra ?? {})
  };
}

/**
 * 发一个错误响应。
 *
 * 响应头已经发出去了就发不了 JSON 错误体 —— 但响应必须结束:
 * 什么都不做的话,客户端会一直挂着等这个响应结束(见 chat.ts 的断流处理)。
 */
export function sendError(
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  extra?: { errors?: ValidationIssue[] } & Record<string, unknown>
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(errorBody(code, message, extra));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

/**
 * 400 的统一形状:**三种 400 一模一样**。
 *
 * 请求体不是合法 JSON、请求体不是对象、参数校验不过 —— 都是
 * 「请求参数有问题」,差别只在 errors[] 里那一条明细。
 */
export function sendBadRequest(
  res: ServerResponse,
  errors: ValidationIssue[],
  extra?: Record<string, unknown>
): void {
  // 那句中文**不在这里另写一份**:它由 @hermes/router-core 的 errorText 给出
  // (界面显示的也是同一句 —— 两边说法不会打架)。
  sendError(res, 400, 'bad_request', errorText('bad_request'), { errors, ...(extra ?? {}) });
}
