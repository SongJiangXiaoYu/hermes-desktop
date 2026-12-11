/**
 * 全局兜底:把 LOCALAPPDATA / APPDATA 换成一次性临时目录。
 *
 * 为什么需要这一层:hermes 的存储组件在「目录参数可选」时会退回用户真实数据目录
 * (%LOCALAPPDATA%\HermesCore)。某个测试只要漏传一个目录参数,就会把测试值写进
 * 用户的真实凭据文件 —— 而真实凭据没有备份,覆盖后无法恢复。
 *
 * 单个测试自己传隔离目录是第一道防线;这里是第二道,保证漏了也不会出事。
 *
 * 临时目录必须自己收走:vitest 每个测试文件起一个 worker,一个文件一个
 * hermes-test-* 根目录;不删就会在 %TEMP% 里越堆越多。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach } from 'vitest';
import { resetBreakers } from '../../apps/router/src/breaker.js';

const root = mkdtempSync(join(tmpdir(), 'hermes-test-'));
const realLocalAppData = process.env.LOCALAPPDATA ?? '';
const presetPlaywrightPath = process.env.PLAYWRIGHT_BROWSERS_PATH ?? '';

/**
 * 收走这个测试文件自己的临时根目录。
 * 收不掉也不能把测试搞红 —— 残留留给 %TEMP% 自己清,不能因为收尾失败让 CI 变红。
 */
function cleanup(): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // 收不掉就算了,别把测试搞红
  }
}

// 立刻登记:后面任何一行抛错,worker 被杀之前也还有机会收尾
process.on('exit', cleanup);

process.env.HERMES_TEST_ROOT = root;
process.env.HERMES_TEST_REAL_LOCALAPPDATA = realLocalAppData;
process.env.HERMES_TEST_REAL_PLAYWRIGHT_BROWSERS_PATH = presetPlaywrightPath;

// Chromium 装在 %LOCALAPPDATA%\ms-playwright。换掉 LOCALAPPDATA 后 playwright
// 会找不到浏览器 —— 先把原路径钉住,浏览器类测试才跑得起来。
// 本机自己设过就别覆盖(别的机器可能指向自定义的浏览器目录)。
if (realLocalAppData) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(realLocalAppData, 'ms-playwright');
}

const localAppDataDir = join(root, 'LocalAppData');
const appDataDir = join(root, 'AppData');
process.env.LOCALAPPDATA = localAppDataDir;
process.env.APPDATA = appDataDir;

// 两个目录先建好:不建的话,不 mkdir 的写入方(比如 mcpConfig 写 mcp.json)
// 会 ENOENT 报错 —— 报错比安静写进真实目录好,但这里的失败应该是设计好的。
mkdirSync(localAppDataDir, { recursive: true });
mkdirSync(appDataDir, { recursive: true });

/**
 * 网关平台的默认基址是**生产端点**(Slack/Discord/飞书/企业微信的官方 API)。
 * 测试里一旦存了某个平台的凭据,适配器就被注册,网关每 2 秒去轮询一次 ——
 * 于是每次跑测试都真的在问 Slack 要消息。
 *
 * 这里把基址钉到本机一个**不存在的端口**:连不出去。
 * 要真测网关的用例自己覆盖成自己的假服务
 * (见 tests/integration/gateway-platform-api.test.ts)。
 * 外部已经显式设了就不动 —— 那是有意的安排。
 */
process.env.HERMES_GATEWAY_BASE_URL ??= 'http://127.0.0.1:1';

// 两条兜底:测试文件跑完(afterAll)就删;worker 异常退出时(exit)再删一次。
afterAll(cleanup);

/**
 * 熔断状态是**模块级**的:它记的是「这家厂商现在连不上」这件事。
 *
 * 同一个文件里,前一个用例让某家连着挂了两次 → 它被踢出候选池 →
 * 后一个用例的候选池就少一家,断言全乱(而且乱的形态取决于用例顺序,
 * 这种失败最难查)。
 *
 * 所以每个用例开始前清一次 —— 与决策缓存同一个道理。
 * 放在这里而不是各测试文件里:熔断是**所有**用到调度服务的测试都会碰到的
 * 共享状态,漏一处就有一处随机红。
 */
beforeEach(() => {
  resetBreakers();
});
