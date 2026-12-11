/**
 * serve 命令的实现。
 *
 * 单独拆出来(而不是全塞在 cli.ts 里)是为了能测:
 * 握手那一行 JSON 是宿主进程(桌面应用)与调度服务之间的契约,
 * 必须能被单测钉住 —— 「首行是一行能解析的 JSON、类型对、令牌真能用」
 * 这三条,不能只靠手点。
 */
import { ROUTER_HANDSHAKE_TYPE, type RouterHandshake } from '@hermes/router-core';
import { startRouter, type RouterServer } from './server.js';
import { ensureLocalAccount } from './local.js';
import { ROUTER_VERSION } from './constants.js';
import type { BillingMode } from './billing.js';

export interface ServeIo {
  /** 写一行给宿主进程读(握手那一行走这里) */
  write: (line: string) => void;
  /** 写一行给人看(日志/终端),不影响宿主解析 */
  note: (line: string) => void;
}

export interface ServeOptions {
  dbFile: string;
  port: number;
  host: string;
  /** 握手模式:首行输出一行 JSON 握手 */
  handshake: boolean;
  /** 本地账号的标签(握手模式用) */
  label?: string;
  /** 计费模式:决定决策开销算不算进用户的账 */
  billingMode?: BillingMode;
}

export interface ServeResult {
  router: RouterServer;
  /** 握手模式下才有;普通模式是 null */
  handshake: RouterHandshake | null;
}

export async function runServe(opts: ServeOptions, io: ServeIo): Promise<ServeResult> {
  const router = await startRouter({
    dbFile: opts.dbFile,
    port: opts.port,
    host: opts.host,
    billingMode: opts.billingMode
  });

  if (!opts.handshake) {
    // 普通模式:还是老样子写 stdout(有人靠这一行拿端口)。
    io.write('yueya-router 已启动: http://' + opts.host + ':' + router.port);
    io.write('账本文件: ' + opts.dbFile);
    return { router, handshake: null };
  }

  // 握手模式:本地账号 + 轮换后的令牌。
  const local = ensureLocalAccount(router.db, { label: opts.label });
  const hs: RouterHandshake = {
    type: ROUTER_HANDSHAKE_TYPE,
    host: connectHost(opts.host),
    port: router.port,
    token: local.token,
    db: opts.dbFile,
    version: ROUTER_VERSION
  };
  // stdout **只留这一行**:宿主进程读首行就拿到端口与令牌。
  io.write(JSON.stringify(hs));
  io.note('yueya-router 已启动: http://' + opts.host + ':' + router.port);
  io.note('账本文件: ' + opts.dbFile);
  return { router, handshake: hs };
}

/**
 * 监听地址 ≠ 客户端该连的地址。
 *
 * 监听 0.0.0.0 / :: 时,客户端连的是本机回环地址 ——
 * 把 0.0.0.0 交给客户端当 baseUrl,那边连不上(而且那是个「所有网卡」的地址,
 * 不是一个能连的目标)。
 */
export function connectHost(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '[::]') return '127.0.0.1';
  return host;
}
