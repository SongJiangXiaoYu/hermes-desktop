/**
 * 进程级异常兜底。
 *
 * Node 15 起,未处理的 promise rejection 默认会**终止进程**。
 * 对一个后台守护进程来说,一次网络抖动或数据库瞬时错误就能把整个 Core 打死,
 * 用户的会话上下文全丢,而且主进程的自动重启次数有限(最多 5 次)。
 * 所以这里兜住:
 * - unhandledRejection:记日志,继续跑(常见成因是可恢复的单点失败);
 * - uncaughtException:进程状态可能已经不可信,记日志后退出,
 *   交给主进程按指数退避拉起一个干净的 Core。
 */

let installed = false;

/** 把任意异常值描述成一行可读文本 */
function describe(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? (value.name + ': ' + value.message);
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 安装进程级兜底。重复调用只生效一次(避免监听器叠加触发告警)。
 * @param log 写日志的函数,默认写 stderr(主进程会把它收进 core.log)
 */
export function installProcessGuard(log?: (msg: string) => void): void {
  if (installed) return;
  // 排查时可以用 HERMES_CORE_GUARD=0 关掉,回到 Node 默认的'直接终止进程'
  if (process.env.HERMES_CORE_GUARD === '0') return;
  installed = true;

  const write = log ?? ((msg: string) => {
    try {
      process.stderr.write(msg + '\n');
    } catch {
      // stderr 都写不出去时只能放弃,别在这里再抛
    }
  });

  process.on('unhandledRejection', (reason) => {
    write('[core] 未处理的 Promise 拒绝:' + describe(reason));
  });

  process.on('uncaughtException', (err) => {
    write('[core] 未捕获异常:' + describe(err));
    // 状态不可信,交给主进程拉起一个干净的
    process.exit(1);
  });
}
