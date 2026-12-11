/**
 * 进程回收入口(实现见 watchdog.ts)。
 * 规格 §3.3.4 的 procguard 主方案需要 C++ 预编译产物,
 * 本机没有 C++/Rust 工具链,改用纯 Node 看门狗达成同样的验收效果:
 * Core 被强杀时,子进程树依然归零。
 */
export { ProcessRegistry, isAlive, runWatchdog } from './watchdog.js';
