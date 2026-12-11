/**
 * 真模型验收的凭据判定 —— **纯函数,只认显式环境变量**。
 *
 * 为什么不再"自动找凭据":
 *   旧实现在没有 HERMES_REAL_MODEL_TOKEN 时会**回退去读 MiniMax Code 自己的登录态**
 *   (用户主目录下的 .minimax 登录文件)。后果是每一次 `npx vitest run` 都会
 *   ① 打生产端点 ② 烧用户账号额度 ③ 占住约 31 秒把并行池饿死,
 *   表现成几个**随机**转红的文件 —— 病灶不在它们身上,它们只是被饿死的受害者。
 *
 * 所以这里只认**人显式给的**环境变量:
 *   HERMES_REAL_MODEL_TOKEN —— 平台 Key(sk- 开头)或 OAuth 令牌,给什么用什么
 *   HERMES_REAL_MODEL       —— 显式开关:1/true/on/yes = "我知道这组用例会打生产端点";
 *                              0/false/off/no = "即便有 Key 也不跑"
 *
 * 判定规则(为什么是这三条):
 *   1. 没有显式 token ⇒ **一律不跑**。没凭据就没有真验收,不许拿假 provider 冒充。
 *   2. 有显式 token ⇒ 跑 —— "设一个 Key"本身就是显式要求跑真模型的动作。
 *   3. HERMES_REAL_MODEL=0 ⇒ 显式关闭优先于一切(CI 里关掉这组用例最省事)。
 *
 * 这个模块**不许**读文件、不许读登录态:它必须是纯函数,才能被单测钉死。
 * tests/unit/test-hygiene.test.ts 里有一条源码级断言专门盯这条。
 */

/** 只认这两个环境变量;别的键一律不看。 */
export interface RealModelEnv {
  HERMES_REAL_MODEL?: string | undefined;
  HERMES_REAL_MODEL_TOKEN?: string | undefined;
}

/**
 * 凭据的最小长度。
 *
 * 平台 Key 与 OAuth 令牌都远长于这个数;短于此的(空串、占位符、误抄的一两字符)
 * 一律当"没给" —— 拿它去打生产端点只会换来一个看不懂的 401,
 * 还会白白让这组用例占着并行池。
 */
export const MIN_REAL_MODEL_TOKEN_LENGTH = 20;

/** 显式关闭用的取值:HERMES_REAL_MODEL=0 / false / off / no */
const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);

/** 显式开启用的取值:HERMES_REAL_MODEL=1 / true / on / yes */
const ENABLED_VALUES = new Set(['1', 'true', 'on', 'yes']);

/** 开关的取值(去空白、小写);没设就是空串。 */
function flagValue(env: RealModelEnv): string {
  return (env.HERMES_REAL_MODEL ?? '').trim().toLowerCase();
}

/** HERMES_REAL_MODEL 是不是显式关闭。 */
export function isRealModelDisabled(env: RealModelEnv = process.env): boolean {
  return DISABLED_VALUES.has(flagValue(env));
}

/**
 * 取显式给的凭据;没给(或给的是空白、过短的占位符)返回空串。
 *
 * 纯函数:只读传进来的 env —— 不碰文件系统、不碰登录态、也不读全局 process.env
 * (除非调用方明确把 process.env 传进来)。
 */
export function resolveRealModelToken(env: RealModelEnv = process.env): string {
  const raw = (env.HERMES_REAL_MODEL_TOKEN ?? '').trim();
  if (raw.length < MIN_REAL_MODEL_TOKEN_LENGTH) return '';
  return raw;
}

/** 这次到底跑不跑真模型那组用例。 */
export function shouldRunRealModel(env: RealModelEnv = process.env): boolean {
  if (isRealModelDisabled(env)) return false;
  return resolveRealModelToken(env).length > 0;
}

/**
 * 跳过的理由 —— **必须说清楚是"没显式要求跑真模型"**,不能只留一句含糊的"跳过"。
 *
 * 「降级必须如实告知」这条底线在测试里同样适用:跳过也要说清楚为什么跳。
 */
export function realModelSkipReason(env: RealModelEnv = process.env): string {
  if (isRealModelDisabled(env)) {
    return 'HERMES_REAL_MODEL=0:已显式关闭真模型验收';
  }
  const flag = flagValue(env);
  if (ENABLED_VALUES.has(flag) && resolveRealModelToken(env).length === 0) {
    return '已显式要求跑真模型(HERMES_REAL_MODEL=' + flag +
      '),但没给 HERMES_REAL_MODEL_TOKEN —— 没有凭据就没有真验收';
  }
  return '没显式要求跑真模型(未设 HERMES_REAL_MODEL_TOKEN):' +
    '真模型验收默认不跑,以免日常测试打生产端点、烧账号额度';
}
