/**
 * 进程兜底探针:触发一次未处理的 Promise 拒绝,然后看进程是不是还活着。
 * 配合 HERMES_CORE_GUARD=0 可以跑出"不装兜底"的对照组。
 */
import { installProcessGuard } from '../../packages/core/src/util/process-guard.js';

installProcessGuard();

Promise.reject(new Error('guard-probe-unhandled-rejection'));

setTimeout(() => {
  console.log('ALIVE');
  process.exit(0);
}, 500);
