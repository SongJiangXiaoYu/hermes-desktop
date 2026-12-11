import { openRouterDb } from './db.js';
import { createAccount } from './ledger.js';
import { runServe } from './serve.js';
import { parseBillingMode } from './billing.js';
import { parseArgs, parseQuota } from './args.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? 'serve';

  const parsed = parseArgs(argv.slice(1));
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error('可用参数: --db --label --quota --port --host');
    process.exit(1);
  }
  const args = parsed.args;

  if (cmd === 'token') {
    const quota = parseQuota(args.quota);
    if (!quota.ok) {
      console.error(quota.error);
      process.exit(1);
    }
    const dbFile = args.db ?? 'apps/router/data/router.db';
    const label = args.label ?? '内测用户';
    const db = openRouterDb(dbFile);
    const created = createAccount(db, { label, quotaUsd: quota.value });
    console.log('令牌（只显示这一次，请立刻复制）:');
    console.log(created.token);
    console.log('账号 id: ' + created.account.id);
    console.log('额度: ' + quota.value + ' USD');
    db.close();
    return;
  }

  if (cmd === 'serve') {
    const dbFile = args.db ?? 'apps/router/data/router.db';
    const port = Number(args.port ?? '8787');
    const host = args.host ?? '127.0.0.1';
    // 计费模式写错要报错退出:默默落到默认值上,
    // 可能让该由服务方承担的决策开销被算到用户头上。
    const billing = parseBillingMode(args.billingMode);
    if (!billing.ok) {
      console.error(billing.error);
      process.exit(1);
    }
    // 握手模式:stdout 只留一行 JSON(宿主进程读首行),
    // 人看的信息走 stderr —— 混进 stdout 会污染那一行。
    await runServe(
      {
        dbFile,
        port,
        host,
        handshake: args.handshake === true,
        label: args.label,
        billingMode: billing.value
      },
      {
        write: (line) => console.log(line),
        note: (line) => {
          if (args.handshake) console.error(line);
          else console.log(line);
        }
      }
    );
    return;
  }

  console.error('未知命令: ' + cmd + '（可用: serve / token）');
  process.exitCode = 1;
}

void main();
