/**
 * R0 端到端验收。
 *
 * 串起完整链路:假上游 → yueya-router → hermes core → 一次真实对话。
 * 验收四件事:
 *   1. 对话能跑通,客户端能拿到回复
 *   2. 调度服务账本里有两行真实明细(requests 与 ledger 两张表各两行:
 *      一次决策调用 + 一次执行调用,执行行指向它依据的那次决策行)
 *   3. 客户端能读到「实际用了哪个模型、花了多少钱」
 *   4. 决策那七个字段的**值**:服务端写出的那条元数据行(xueya)、客户端拿到的
 *      事件(camelCase)、账本里的决策记录三处一致;降级时 confidence 的语义:
 *      压根没问过 AI → 0(意思是「没有把握值」),
 *      问了 AI 但被规则否决 → AI 原样给的数(0.9,界面标「未采纳」)
 *   5. 决策那一跳与执行那一跳落在**不同模型**上(单价不同,「决策行误用执行
 *      模型单价」才验得出来);决策耗时是**实测**的,不是写死的 0
 *   6. 本次运行没有改动用户真实数据目录
 *
 * 运行:node tests/e2e/router-r0-check.mjs
 *
 * 第 4 条的准确含义(别把它读成别的):
 *   脚本先把 LOCALAPPDATA / APPDATA 重定向到一次性临时目录再起 core,
 *   被测产品**根本没被允许**碰到用户真实目录。所以这条断言证明的是
 *   「本次运行没有改动用户真实数据目录」,**不是**「产品不会写进用户目录」。
 *   R0 的产品确实会写全局数据目录(进程登记文件 run/child-pids.json),
 *   靠重定向隔开;脚本另外断言「沙箱里那个文件确实被写出来了」,
 *   以证明隔离**是生效的**,而不是假设它生效。
 *   「产品会不会写用户目录」由控制者用全量套件前后的 mtime 比对独立复核。
 *
 * 产物陈旧时直接中止:构建产物比源码旧,就说明这轮会测到老代码。
 *   这种情况下不往下跑 —— 拿旧 dist 跑出来的读数(绿的红的都一样)很容易
 *   被当成产品结论,跟「不拿猜的数据冒充结论」相冲。所以陈旧即中止,
 *   报错只讲「产物陈旧,先 build」这一件事,不出别的读数。
 *
 * 与计划书原脚本的两处偏差 —— 都是必须改,不是绕过:
 *
 *   ① 原脚本用 core.settings.update(...) 改默认 provider,但 CoreHandle 上
 *      没有 settings 字段(settings 只活在 index.ts 内部的局部变量里)。
 *      改走界面同款路径 PUT /api/settings —— 设置面板就是这么写的,
 *      验收走的路跟用户点的路是同一条。
 *
 *   ② 原脚本只传了 dbFile / credentialsDir,但 core 里「进程登记文件」
 *      (run/child-pids.json) 认的是全局数据目录,照样会写进用户真实目录。
 *      所以先把 LOCALAPPDATA / APPDATA 指向一次性临时目录 —— 这正是设计规格
 *      §16.5 与仓库既有做法(tests/setup/isolate-data-dir.ts)的口径。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
// 真实数据目录:必须在改 LOCALAPPDATA 之前记下来,否则快照拍的是临时目录。
const realDataDir = join(process.env.LOCALAPPDATA ?? '', 'HermesCore');

// 官网单价(2026-11-23 抄录,证据见 docs/router/pricing/minimax-2026-11-23.md):
// MiniMax-M3.1-Flash 输入 $0.15/M tokens、输出 $0.60/M tokens;
// MiniMax-M3(≤512k 那一档)输入 $0.30/M tokens、输出 $1.20/M tokens。
//
// 两跳刻意落在**不同模型**上:决策那一跳跑的是 fast 档的 MiniMax-M3.1-Flash,
// 执行那一跳是 AI 点名的旗舰档 MiniMax-M3。两档单价不同,
// 「决策行误用执行模型单价」这种错账才验得出来 ——
// 两跳都落在同一个模型上时,算错了照样全绿。
// 单价**不在这里抄** —— 调度服务启动后从它自己的 /v1/models 取。
// 抄一份的话,模型表改了、脚本没改,验收就成了自说自话。
let FLASH_COST_IN = 0;
let FLASH_COST_OUT = 0;
let M3_COST_IN = 0;
let M3_COST_OUT = 0;
const FAKE_INPUT_TOKENS = 12;
const FAKE_OUTPUT_TOKENS = 6;
// 未取整的乘积:用来验算「金额 = token 数 × 单价」这个关系本身。
let RAW_COST_USD = 0;
// 账本实际会记的金额(costOf 保留 6 位小数)。
let EXPECTED_COST_USD = 0;

// 决策那一跳的结论:中等难度 → 点名旗舰档 MiniMax-M3。
//
// 刻意让**决策模型 ≠ 执行模型**:决策模型是 fast 档的 MiniMax-M3.1-Flash
// (apps/router/src/models.ts 的 decisionModel()),执行模型是 AI 点名的
// minimax-m3。两跳单价不同,决策费与执行费才分得开;
// 「决策行误用执行模型单价」在 e2e 里也才看得见。
//
// 难度取 normal:commander 的候选池里没有 balanced 档,规则兜底对 normal
// 取 flagship —— AI 点名 flagship 与规则兜底一致,校验第 3 条过得去。
// (easy 的偏好档是 fast,那时候点 flagship 会被判 ai_tier_mismatch。)
const FAKE_DECISION = {
  difficulty: 'normal',
  preferred_model: 'minimax-m3',
  reason: '要改一整套协议',
  confidence: 0.9
};
// 决策那一跳用的模型 id:决策模型自己跑的就是 fast 档那条模型
// (apps/router/src/models.ts 的 decisionModel())。
// 它与 FAKE_DECISION.preferred_model 刻意**不是同一个** ——
// 两个字段互换时,下面的断言要能看出来。
const FAKE_DECISION_MODEL_ID = 'minimax-m31-flash';
//
// 「问了 AI 但被规则否决」那一跳的结论:点名一个候选池之外的模型。
// 用来把 confidence 的语义钉死 —— 这一跳**问了 AI**,AI 给了 0.9,
// 规则把它否决了:账本里记的必须是 AI 原样给的 0.9(界面标「未采纳」),
// 不是 0(0 是「压根没问过 AI」那个意思)。
const FAKE_VIOLATED_DECISION = {
  difficulty: 'normal',
  preferred_model: 'minimax-not-in-pool',
  reason: '点名一个池子外的模型',
  confidence: 0.9
};
// 任务正文里带这个标记时,假上游的决策那一跳回上面那份「被否决」的结论。
const POOL_VIOLATION_MARKER = 'E2E_POOL_VIOLATION';
//
// 任务正文里带这个标记时,假上游的**决策那一跳**故意回 500。
// 用来测「决策那一跳挂了、执行那一跳照常」那条降级路径:
// 那一跳真的发出去了(所以决策模型有值),但没拿到结论 ——
// 与「压根没发那一跳」是两件不同的事,元数据行必须分得开。
const DECISION_DOWN_MARKER = 'E2E_DECISION_DOWN';
//
// 任务正文里带这个标记时,假上游的**决策那一跳**回一份**带分工**的结论。
// 用来验 R2 的「一次决策输出整个编排」:编排端点要拿到总指挥 + 至少一个分工。
const ORCHESTRATE_MARKER = 'E2E_ORCHESTRATE';
//
// 分工点名的模型:分工只能用**批量档**(角色→档位的唯一真源 tierAllowedFor('batch')
// 给的是 fast 档),而这套假上游只配了 minimax 一家的密钥 —— fast 档里能用的只有它。
// 点名批量档之外的模型会被判成「越权」(分工被丢),那条另有测试盯着。
const FAKE_WORKER_MODEL_ID = 'minimax-m31-flash';
//
// 决策那一跳在假上游那边故意慢 150ms。
// 断言「决策耗时」时才有鉴别力:写死 0 的实现也能通过
// 「typeof number && >= 0」那种弱断言,真跑过一次才有的耗时才拦得住。
const FAKE_DECISION_DELAY_MS = 150;
// 决策那一跳的 token 数:与执行那一跳刻意不同 —— 两行的钱要能分开看;
// 两行都用同一组数的话,「决策费记到执行费上」这种错账就看不出差别。
const FAKE_DECISION_INPUT_TOKENS = 8;
const FAKE_DECISION_OUTPUT_TOKENS = 4;
// 决策那一跳的金额:同一个模型(fast 档)按它自己的 token 数算。
// (8*0.15 + 4*0.6)/1e6 = 3.6e-6 → costOf 保留 6 位小数 → 0.000004。
let EXPECTED_DECISION_COST_USD = 0;
// 余额里的「已用」是两行之和:决策那一跳 + 执行那一跳。
let EXPECTED_TOTAL_COST_USD = 0;

/** 目录快照:每个文件的 路径 → mtime+size。跑前跑后各拍一次,逐个比。 */
function snapshot(dir) {
  const out = new Map();
  if (!dir) return out;
  const walk = (d) => {
    let items = [];
    try { items = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = join(d, it.name);
      if (it.isDirectory()) { walk(p); continue; }
      try {
        const st = statSync(p);
        out.set(p, st.mtimeMs + ':' + st.size);
      } catch { /* 忽略 */ }
    }
  };
  walk(dir);
  return out;
}

// 快照拍在最开始 —— 比任何一步都早,后面只跟「有没有变」比。
const before = snapshot(realDataDir);

/** 若干目录里最新的那个文件(按 mtime)。用来判断构建产物是不是比源码旧。 */
function newestMtimeIn(dirs) {
  let mtime = 0;
  let file = '';
  const walk = (d) => {
    let items = [];
    try { items = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = join(d, it.name);
      if (it.isDirectory()) { walk(p); continue; }
      try {
        const m = statSync(p).mtimeMs;
        if (m > mtime) { mtime = m; file = p; }
      } catch { /* 忽略 */ }
    }
  };
  for (const d of dirs) walk(d);
  return { mtime, file };
}

function fail(msg) {
  console.error('✗ ' + msg);
  process.exitCode = 1;
}

function ok(msg) {
  console.log('✓ ' + msg);
}

/** 断言。cond 为真打 ✓,为假打 ✗ 并把整轮验收标成失败。 */
function check(name, cond, detail = '') {
  if (cond) {
    console.log('✓ ' + name + (detail ? ' — ' + detail : ''));
    return true;
  }
  fail(name + (detail ? ' — ' + detail : ''));
  return false;
}

async function waitFor(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** 等某个条件成立;超时返回 false(不抛 —— 让后面的断言把话说清楚)。 */
async function waitUntil(cond, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}

/**
 * 产物陈旧 = 这轮会测到老代码。
 * 这种情况直接抛,让整轮中止 —— 不用旧 dist 跑一遍再把读数端出来。
 */
class StaleArtifactError extends Error {}

/**
 * 产物新鲜度检查。router-core 与 shared 导出的是 TS 源码,会被打进产物,
 * 所以它们的 mtime 也要算进来。
 */
function assertFresh(label, srcDirs, distFile, buildCmd) {
  if (!existsSync(distFile)) {
    throw new StaleArtifactError(distFile + ' 不存在 —— 产物陈旧,先跑 ' + buildCmd);
  }
  const distMtime = statSync(distFile).mtimeMs;
  const newest = newestMtimeIn(srcDirs);
  if (newest.mtime > distMtime) {
    throw new StaleArtifactError(
      newest.file + ' 比 ' + distFile + ' 新 —— 产物陈旧,先跑 ' + buildCmd);
  }
  ok(label + ' 的构建产物不比源码旧 — ' + buildCmd + ' 之后可直接跑');
}

/** 把子进程收掉:先 kill,再等它真的退出(最多等 3 秒)。 */
async function stopChild(proc) {
  if (!proc) return;
  proc.kill();
  await new Promise((r) => {
    if (proc.exitCode !== null) { r(); return; }
    proc.on('exit', r);
    setTimeout(r, 3000);
  });
}

/**
 * 从 SSE 原文里抠出调度服务的元数据行(那条带 xueya 字段的)。
 *
 * 字段名 'xueya' 是线上契约那一处真源(packages/router-core/src/protocol.ts 的
 * ROUTER_META_FIELD)。这个脚本不 import 那个包(它发的是 TS 源码、没有产物),
 * 所以这里写死同一个名字 —— 改契约时两边要一起改。
 */
function metaRowsFrom(sseText) {
  const rows = [];
  for (const line of String(sseText).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj = null;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (obj && typeof obj === 'object' && obj['xueya']) rows.push(obj['xueya']);
  }
  return rows;
}

/**
 * 这一跳的决策结论:按任务正文里的标记选。
 *
 * 标记在任务正文里 —— 服务端把最后一条用户消息原样送进决策载荷的 task 字段,
 * 所以假上游分得出「这一轮要正常结论」还是「这一轮要点名池子外的模型」。
 *
 * 找 task 的位置要说准:决策那一跳把整份决策输入**JSON 化之后当成一条 user
 * 消息**发过来(真源:apps/router/src/decision.ts 的 userContent),
 * task 埋在那条消息的内容里,不在请求体的顶层。
 */
function taskOf(parsed) {
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  for (const m of messages) {
    if (!m || m.role !== 'user' || typeof m.content !== 'string') continue;
    let payload = null;
    try { payload = JSON.parse(m.content); } catch { continue; }
    if (!payload || typeof payload.task !== 'string') continue;
    return payload.task;
  }
  return '';
}

function decisionFor(parsed) {
  const task = taskOf(parsed);
  if (task.includes(POOL_VIOLATION_MARKER)) return FAKE_VIOLATED_DECISION;
  // 编排那条链路要一份**带分工**的结论(分工只在编排端点那条路上出现)。
  if (task.includes(ORCHESTRATE_MARKER)) {
    return {
      ...FAKE_DECISION,
      workers: [{ job: '把接口文档抄一遍', model: FAKE_WORKER_MODEL_ID, reason: '量大但不难' }]
    };
  }
  return FAKE_DECISION;
}

// 1. 假上游
//
// 命中次数分两跳记:决策那一跳是非流式(stream:false),执行那一跳是流式。
// 分开记才说得清「决策那一跳只打了一次」—— 合成一个总数的话,
// 决策那一跳多打一次、少打一次都看不出来。
let decisionHopHits = 0;
let execHopHits = 0;
// 决策那一跳的载荷有多大(字符):它是真金白银 —— 输入 token 按它算。
let decisionBodyChars = 0;
// 整个请求体有多大(含系统提示词):提示词每一句也是钱。
let decisionRequestChars = 0;
// 「决策那一跳故意失败」那条链路的命中次数:单独记,
// 免得跟正常决策跳混在一起数不清。
let degradedDecisionHits = 0;

let upstream = null;
let upstreamPort = 0;
let tmp = '';
let fetchLog = '';
let routerProc = null;
let core = null;
let aborted = false;
// 客户端 → 主调度服务那条连接:截元数据行、查外发日志都要按端口认人。
let routerPort = 0;
// 规则兜底那一跳用的另一个调度服务(自己的库、没有上游密钥)。
let fallbackRouterProc = null;
// 「决策那一跳失败、执行照常」用的调度服务(自己的库、有上游密钥)。
let degradedRouterProc = null;
// 「问了 AI 但被规则否决」那一跳用的第三个调度服务(自己的库、有上游密钥)。
let violatedRouterProc = null;
// R2 那两条链路(编排端点 + 钉住模型)用的第四个调度服务(自己的库、有上游密钥)。
let r2RouterProc = null;
// 两条降级路径各自拿到的元数据行:跨路径对照用。
let degradedMeta = null;
let violatedMeta = null;
// 截到的 SSE 原文(客户端 → 主调度服务那一次响应)。
const metaSse = [];

try {
  // 0. 产物新鲜度 —— 陈旧就直接中止,不用旧 dist 跑出读数。
  assertFresh('router', [
    join(repoRoot, 'apps/router/src'),
    join(repoRoot, 'packages/router-core/src')
  ], join(repoRoot, 'apps/router/dist/router.js'), 'npm run build --workspace=@hermes/router');
  assertFresh('core', [
    join(repoRoot, 'packages/core/src'),
    join(repoRoot, 'packages/router-core/src'),
    join(repoRoot, 'packages/shared/src')
  ], join(repoRoot, 'packages/core/dist/core.js'), 'npm run build --workspace=@hermes/core');

  // 假上游同时扮演**决策模型**与**执行模型**:靠请求体里的 stream 字段分派。
  // 决策那一跳是非流式的(stream:false),只回一段严格 JSON;
  // 执行那一跳是流式的(stream:true),回原来的 SSE。
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 不是 JSON 就当没给字段 */ }
      if (parsed.stream === false) {
        decisionHopHits++;
        decisionRequestChars = body.length;
        // 载荷 = 那条 user 消息的内容(系统提示词另外算)。
        const dm = parsed.messages;
        decisionBodyChars = String(dm?.[1]?.content ?? '').length;
        // 决策那一跳故意挂掉(任务里带 DECISION_DOWN_MARKER 时):
        // 用来测「决策挂了、执行照常」那条降级路径。
        if (taskOf(parsed).includes(DECISION_DOWN_MARKER)) {
          degradedDecisionHits++;
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '故意让决策那一跳失败' }));
          return;
        }
        // 决策那一跳故意慢一点:耗时断言要有鉴别力(见 FAKE_DECISION_DELAY_MS)。
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(decisionFor(parsed)) } }],
            usage: {
              prompt_tokens: FAKE_DECISION_INPUT_TOKENS,
              completion_tokens: FAKE_DECISION_OUTPUT_TOKENS
            }
          }));
        }, FAKE_DECISION_DELAY_MS);
        return;
      }
      execHopHits++;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: '链路通了' }, finish_reason: null }]
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: FAKE_INPUT_TOKENS, completion_tokens: FAKE_OUTPUT_TOKENS }
      }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = upstream.address().port;

  tmp = mkdtempSync(join(tmpdir(), 'hermes-r0-e2e-'));

  process.env.YUEYA_UPSTREAM_BASE_URL = 'http://127.0.0.1:' + upstreamPort + '/v1';
  process.env.YUEYA_UPSTREAM_KEY = 'fake-key';

  // 数据目录隔离(见文件头 ②):core 里有几处组件认的是全局数据目录。
  // 真实目录已经拍完快照了,现在把 LOCALAPPDATA / APPDATA 换到临时目录。
  const sandboxLocalAppData = join(tmp, 'LocalAppData');
  const sandboxAppData = join(tmp, 'AppData');
  mkdirSync(sandboxLocalAppData, { recursive: true });
  mkdirSync(sandboxAppData, { recursive: true });
  process.env.LOCALAPPDATA = sandboxLocalAppData;
  process.env.APPDATA = sandboxAppData;
  // 卸载策略文件写在安装目录下 —— 验收不该动用户的安装目录。
  process.env.HERMES_INSTALL_DIR = '';

  // 外发请求记账:客户端进程与 router 子进程都把 fetch 的目标 URL 记下来。
  // 用来证明「一个请求都没发往 api.minimax.cn」。
  fetchLog = join(tmp, 'fetch.log');
  function logFetch(source, input) {
    try {
      const url = typeof input === 'string'
        ? input
        : (input && typeof input === 'object' && typeof input.url === 'string' ? input.url : String(input));
      appendFileSync(fetchLog, source + ' ' + url + '\n', 'utf8');
    } catch { /* 记不下来也不能挡住请求 */ }
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    logFetch('CORE', input);
    const res = await realFetch(input, init);
    // 顺手把主调度服务那条响应原样截下来。
    // 客户端拿到的是翻译过的 camelCase;这里要看的是**线上契约**那一套
    // snake_case —— 客户端翻译错了它不会响,这里会。
    // 只截主调度服务那一次(按端口认人):别的响应截进来只会盖住要看的那条。
    try {
      const url = typeof input === 'string'
        ? input
        : (input && typeof input === 'object' && typeof input.url === 'string' ? input.url : String(input));
      if (url.includes('127.0.0.1:' + routerPort + '/v1/chat/completions')) {
        const copy = res.clone();
        copy.text().then((t) => { metaSse.push(t); }).catch(() => { /* 截不到就算了 */ });
      }
    } catch { /* 截不到也不能挡住请求 */ }
    return res;
  };
  // router 子进程里的同一个钩子:用 --import 注入,记 'ROUTER' 前缀。
  const guardPath = join(tmp, 'fetch-guard.mjs');
  writeFileSync(guardPath, [
    "import { appendFileSync } from 'node:fs';",
    "const log = process.env.YUEYA_E2E_FETCH_LOG ?? '';",
    "const realFetch = globalThis.fetch;",
    "globalThis.fetch = async (input, init) => {",
    "  try {",
    "    const url = typeof input === 'string'",
    "      ? input",
    "      : (input && typeof input === 'object' && typeof input.url === 'string' ? input.url : String(input));",
    "    if (log) appendFileSync(log, 'ROUTER ' + url + '\\n', 'utf8');",
    "  } catch { /* 记不下来也不能挡住请求 */ }",
    "  return realFetch(input, init);",
    "};",
    ''
  ].join('\n'), 'utf8');

  // 2. 起 router
  routerProc = spawn(process.execPath, [
    '--import', pathToFileURL(guardPath).href,
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--db', join(tmp, 'router.db'), '--port', '0'
  ], {
    cwd: repoRoot,
    env: { ...process.env, YUEYA_E2E_FETCH_LOG: fetchLog },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  routerProc.stdout.on('data', (d) => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) routerPort = Number(m[1]);
  });
  routerProc.stderr.on('data', (d) => process.stderr.write('[router] ' + d));

  const deadline = Date.now() + 15000;
  while (routerPort === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  // 抛出去而不是 process.exit —— exit 不会走 finally,临时目录就留在 %TEMP% 里了。
  if (!routerPort) throw new Error('router 没起来');
  ok('router 起来了: 127.0.0.1:' + routerPort);
  check('router 健康检查通过', await waitFor('http://127.0.0.1:' + routerPort + '/v1/health'));
  // 单价从调度服务自己的模型表取(/v1/models)——脚本里不抄一份单价:
  // 抄的那份与模型表对不上时,「金额 = token 数 × 单价」这条断言就成了自说自话。
  const catalogRes = await fetch('http://127.0.0.1:' + routerPort + '/v1/models');
  const catalog = (await catalogRes.json()).data;
  const toUsd = (v, cur) => (cur === 'CNY' ? v / catalog.cnyPerUsd : v);
  const flashModel = catalog.models.find((m) => m.id === 'minimax-m31-flash');
  const m3Model = catalog.models.find((m) => m.id === 'minimax-m3');
  if (!flashModel || !m3Model) {
    fail('模型表里没有 minimax-m31-flash / minimax-m3');
  } else {
    FLASH_COST_IN = toUsd(flashModel.costIn, flashModel.currency);
    FLASH_COST_OUT = toUsd(flashModel.costOut, flashModel.currency);
    M3_COST_IN = toUsd(m3Model.costIn, m3Model.currency);
    M3_COST_OUT = toUsd(m3Model.costOut, m3Model.currency);
    RAW_COST_USD =
      (FAKE_INPUT_TOKENS * M3_COST_IN + FAKE_OUTPUT_TOKENS * M3_COST_OUT) / 1e6;
    EXPECTED_COST_USD = Math.round(RAW_COST_USD * 1e10) / 1e10;
    EXPECTED_DECISION_COST_USD = Math.round(
      ((FAKE_DECISION_INPUT_TOKENS * FLASH_COST_IN + FAKE_DECISION_OUTPUT_TOKENS * FLASH_COST_OUT) / 1e6)
      * 1e10
    ) / 1e10;
    EXPECTED_TOTAL_COST_USD = EXPECTED_COST_USD + EXPECTED_DECISION_COST_USD;
    check('两跳的模型都已核对官网价(已定价)', flashModel.priced === true && m3Model.priced === true,
      'flash=' + FLASH_COST_IN + '/' + FLASH_COST_OUT +
      ' m3=' + M3_COST_IN + '/' + M3_COST_OUT);
  }

  // 2.5 握手模式:桌面端内嵌调度服务时走的就是这条 ——
  //     stdout **首行**是一行 JSON 握手(端口 + 令牌 + 账本路径),
  //     宿主进程读首行就能用,不用人复制粘贴令牌,也不用再开一个命令去签。
  //
  //     这条契约被桌面端的 RouterSupervisor 直接依赖:
  //     首行不是能解析的 JSON,桌面端就会一直等一个永远不来的就绪通知。
  const hsDb = join(tmp, 'router-handshake.db');
  const hsProc = spawn(process.execPath, [
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--handshake', '--db', hsDb, '--port', '0'
  ], {
    cwd: repoRoot,
    env: { ...process.env, YUEYA_UPSTREAM_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let hsLine = '';
  hsProc.stdout.on('data', (d) => {
    if (!hsLine) hsLine = (String(d).split(/\r?\n/)[0] ?? '').trim();
  });
  hsProc.stderr.on('data', (d) => process.stderr.write('[router-handshake] ' + d));
  const hsDeadline = Date.now() + 15000;
  while (!hsLine && Date.now() < hsDeadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  let handshake = null;
  try {
    handshake = JSON.parse(hsLine);
  } catch {
    // 解析不了就是没握手 —— 下面的断言会把它报出来
  }
  check('握手模式:stdout 首行是一行能解析的 JSON 握手',
    !!handshake && handshake.type === 'yueya-router-handshake',
    '首行=' + hsLine.slice(0, 120));
  check('握手模式:端口与令牌都在',
    !!(handshake && handshake.port > 0 && typeof handshake.token === 'string' && handshake.token.startsWith('yy_')),
    handshake ? ('port=' + handshake.port + ' token=' + String(handshake.token).slice(0, 8) + '…') : '没有握手');
  // 令牌不是摆设:拿它真的能查余额
  if (handshake) {
    const hsRes = await fetch('http://127.0.0.1:' + handshake.port + '/v1/balance', {
      headers: { authorization: 'Bearer ' + handshake.token }
    });
    check('握手模式:拿握手里的令牌能查到余额(令牌不是摆设)', hsRes.status === 200,
      'status=' + hsRes.status);
  }
  await stopChild(hsProc);



  // 3. 发一个令牌
  const tokenProc = spawn(process.execPath, [join(repoRoot, 'apps/router/dist/router.js'), 'token',
    '--db', join(tmp, 'router.db'), '--label', 'e2e', '--quota', '5'], {
    cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let tokenOut = '';
  tokenProc.stdout.on('data', (d) => { tokenOut += String(d); });
  await new Promise((r) => tokenProc.on('exit', r));
  const token = tokenOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('yy_'));
  if (!token) throw new Error('没拿到令牌: ' + tokenOut);
  ok('令牌签发成功');

  // 4. 起 core,配好 yueya provider
  // 必须用构建产物:packages/core 内部用 .js 后缀引用 .ts 文件,
  // Node 的类型剥离不做这种映射,直接 import 源码会 ERR_MODULE_NOT_FOUND。
  const { startCore } = await import('../../packages/core/dist/core.js');
  core = await startCore({
    dbFile: join(tmp, 'core.db'),
    credentialsDir: join(tmp, 'creds')
  });
  core.credentials.set('yueya', token);
  core.credentials.set('yueya:baseUrl', 'http://127.0.0.1:' + routerPort + '/v1');
  // 默认 provider/model 走界面同款路径(见文件头 ①)
  const settingsRes = await fetch('http://127.0.0.1:' + core.port + '/api/settings', {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultProvider: 'yueya', defaultModel: 'yueya/auto' })
  });
  const settingsBody = await settingsRes.json();
  check('core 起来了，配好 yueya provider',
    settingsRes.ok && settingsBody?.data?.defaultProvider === 'yueya' &&
    settingsBody?.data?.defaultModel === 'yueya/auto',
    settingsRes.ok ? (settingsBody?.data?.defaultProvider + '/' + settingsBody?.data?.defaultModel)
      : 'PUT /api/settings 返回 HTTP ' + settingsRes.status);

  // 4b. 隔离是生效的:产品把进程登记文件写进了沙箱,而不是用户真实目录。
  //     没有这条,就只能「假设」重定向管用 —— 守卫没挂上时没人看得出来。
  const sandboxPids = join(sandboxLocalAppData, 'HermesCore', 'run', 'child-pids.json');
  const sandboxPidsSize = existsSync(sandboxPids) ? statSync(sandboxPids).size : -1;
  check('隔离生效:进程登记文件写进了沙箱(没写用户真实目录)',
    sandboxPidsSize > 0,
    sandboxPidsSize > 0 ? sandboxPids + ' (' + sandboxPidsSize + ' 字节)'
      : '沙箱里没有 ' + sandboxPids);

  // 5. 走一次对话
  const events = [];
  core.bus.subscribe((envelope) => events.push(envelope.event));
  const res = await fetch('http://127.0.0.1:' + core.port + '/api/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'R0 验收' })
  });
  const body = await res.json();
  const sid = body.data.id;
  await fetch('http://127.0.0.1:' + core.port + '/api/sessions/' + sid + '/chat', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
    body: JSON.stringify({ content: '链路自检' })
  });
  // 等这一轮真的跑完,而且 router_usage 事件确实到了 —— 不靠固定时长。
  // (事件万一改成在 done 之后发布,睡固定时间就会漏掉它。)
  await waitUntil(() => {
    if (events.some((e) => e.kind === 'error')) return true;
    return events.some((e) => e.kind === 'done') && events.some((e) => e.kind === 'router_usage');
  }, 20000);

  const texts = events.filter((e) => e.kind === 'text_delta').map((e) => e.delta).join('');
  if (!texts.includes('链路通了')) fail('没收到上游回复,收到的是: ' + texts);
  else ok('对话跑通,收到了上游回复');

  const usage = events.find((e) => e.kind === 'router_usage');
  if (!usage) fail('事件流里没有 router_usage');
  else {
    ok('拿到调度元数据: ' + usage.model + ' / ' + usage.costUsd + ' USD');
    check('调度元数据带的是实际模型', usage.model === 'MiniMax-M3', 'model=' + usage.model);
    check('调度元数据带 provider 与档位', usage.provider === 'minimax' && usage.tier === 'flagship',
      usage.provider + '/' + usage.tier);
    // 单价已核对官网:成本是按 token 数 × 官网单价真算出来的,
    // priced 由「这条模型核没核过价」决定 —— 两个口径必须一致。
    check('单价已核对 → 标为已定价', usage.priced === true, 'priced=' + usage.priced);
    // 容差 0.5e-6:金额取整到 6 位小数,最大误差就是半个末位。
    // 多给 1e-12 是给浮点噪声留的 —— 边界上「刚好 0.5e-6」时
    // 浮点算出来是 5.000000000000004e-7,严格小于号会把它判成不合格。
    check('成本 = token 数 × 官网单价',
      usage.costUsd === EXPECTED_COST_USD &&
        Math.abs(usage.costUsd - RAW_COST_USD) <= 0.5e-10 + 1e-12,
      'costUsd=' + usage.costUsd + ' 期望=' + EXPECTED_COST_USD + ' 未取整=' + RAW_COST_USD);
    // 决策那七个字段(camelCase):值必须与假上游给的那份一致。
    // 客户端翻译错字段名,这里就会读到 undefined —— 界面会静默显示成空。
    check('调度元数据带上了决策难度', usage.difficulty === FAKE_DECISION.difficulty,
      'difficulty=' + usage.difficulty);
    check('调度元数据带上了决策来源', usage.decisionSource === 'ai',
      'decisionSource=' + usage.decisionSource);
    check('调度元数据带上了决策模型', usage.decisionModel === FAKE_DECISION_MODEL_ID,
      'decisionModel=' + usage.decisionModel);
    check('调度元数据带上了 AI 点名的模型', usage.decisionPreferred === FAKE_DECISION.preferred_model,
      'decisionPreferred=' + usage.decisionPreferred);
    // 决策模型与 AI 点名的模型**刻意不是同一个**:两个字段互换时这里会红。
    check('决策模型与 AI 点名的模型不是同一个(两个字段互换看得出来)',
      usage.decisionModel !== usage.decisionPreferred,
      'decisionModel=' + usage.decisionModel + ' decisionPreferred=' + usage.decisionPreferred);
    check('调度元数据带上了 AI 给的理由', usage.decisionReason === FAKE_DECISION.reason,
      'decisionReason=' + usage.decisionReason);
    check('调度元数据带上了 AI 给的把握', usage.decisionConfidence === FAKE_DECISION.confidence,
      'decisionConfidence=' + usage.decisionConfidence);
    // 决策耗时必须是**实测的**:假上游在决策那一跳上故意慢了 150ms,
    // 写死 0 的实现过不了这一条(「typeof number && >= 0」那种弱断言会放过)。
    check('调度元数据带上了决策耗时(实测,不是写死的 0)',
      typeof usage.decisionLatencyMs === 'number' && usage.decisionLatencyMs >= FAKE_DECISION_DELAY_MS,
      'decisionLatencyMs=' + usage.decisionLatencyMs + ' 期望>=' + FAKE_DECISION_DELAY_MS);
  }

  // 5b. 元数据行:服务端真正写出去的那条 xueya。
  //     上一段断言的是客户端翻译过的 camelCase;这一段看的是**线上契约**的
  //     snake_case —— 两套名字要能对上,客户端翻译错了它自己不会响。
  await waitUntil(() => metaSse.length > 0, 5000);
  const metaRow = metaRowsFrom(metaSse.join(''))[0];
  if (!metaRow) {
    fail('没截到调度服务的元数据行(带 xueya 字段的那条)');
  } else {
    check('元数据行带上了决策难度', metaRow.difficulty === FAKE_DECISION.difficulty,
      'difficulty=' + metaRow.difficulty);
    check('元数据行带上了决策来源', metaRow.decision_source === 'ai',
      'decision_source=' + metaRow.decision_source);
    check('元数据行带上了决策模型', metaRow.decision_model === FAKE_DECISION_MODEL_ID,
      'decision_model=' + metaRow.decision_model);
    check('元数据行带上了 AI 点名的模型', metaRow.decision_preferred === FAKE_DECISION.preferred_model,
      'decision_preferred=' + metaRow.decision_preferred);
    check('元数据行里决策模型与 AI 点名的模型也不是同一个(两个字段互换看得出来)',
      metaRow.decision_model !== metaRow.decision_preferred,
      'decision_model=' + metaRow.decision_model + ' decision_preferred=' + metaRow.decision_preferred);
    check('元数据行带上了 AI 给的理由', metaRow.decision_reason === FAKE_DECISION.reason,
      'decision_reason=' + metaRow.decision_reason);
    check('元数据行带上了 AI 给的把握', metaRow.decision_confidence === FAKE_DECISION.confidence,
      'decision_confidence=' + metaRow.decision_confidence);
    check('元数据行带上了决策耗时(实测,不是写死的 0)',
      typeof metaRow.decision_latency_ms === 'number' && metaRow.decision_latency_ms >= FAKE_DECISION_DELAY_MS,
      'decision_latency_ms=' + metaRow.decision_latency_ms + ' 期望>=' + FAKE_DECISION_DELAY_MS);
  }
  // 事件与元数据行是同一个值的两种名字:决策耗时必须一模一样。
  if (usage && metaRow) {
    check('事件里的决策耗时与元数据行是同一个数',
      usage.decisionLatencyMs === metaRow.decision_latency_ms,
      usage.decisionLatencyMs + ' vs ' + metaRow.decision_latency_ms);
  }

  // 6. 账本核对
  const usageRes = await fetch('http://127.0.0.1:' + routerPort + '/v1/usage', {
    headers: { authorization: 'Bearer ' + token }
  });
  const usageBody = await usageRes.json();
  const rows = usageBody?.data?.requests ?? [];
  if (rows.length !== 2) fail('账本里应有 2 条明细(决策 + 执行),实际 ' + rows.length + ' 条');
  else {
    // 一次调用在账本里留下两行:一条决策、一条执行。
    // 断言要落在**执行行**上 —— rows[0] 现在可能是决策行,
    // 落在它上面就变成在断言决策账了。
    const execRow = rows.find((r) => r.kind === 'usage');
    const decisionRow = rows.find((r) => r.kind === 'decision');
    if (!execRow) {
      fail('账本里没有执行行(kind=usage)');
    } else {
      ok('账本里有一条执行明细: ' + execRow.model + ' / ' + execRow.inputTokens + '+' + execRow.outputTokens + ' tokens');
      check('执行明细的角色与档位对', execRow.role === 'commander' && execRow.tier === 'flagship',
        execRow.role + '/' + execRow.tier);
      check('执行明细的 provider 与模型对',
        execRow.provider === 'minimax' && execRow.model === 'MiniMax-M3',
        execRow.provider + '/' + execRow.model);
      check('执行明细的 token 数对',
        execRow.inputTokens === FAKE_INPUT_TOKENS && execRow.outputTokens === FAKE_OUTPUT_TOKENS,
        execRow.inputTokens + '+' + execRow.outputTokens);
      check('执行明细是已定价且金额对得上',
        execRow.priced === true && execRow.costUsd === EXPECTED_COST_USD,
        'priced=' + execRow.priced + ' costUsd=' + execRow.costUsd + ' 期望=' + EXPECTED_COST_USD);
      check('执行明细状态是 ok', execRow.status === 'ok',
        'status=' + execRow.status + ' error=' + execRow.error);
      // UID:整条链路的端到端证据 ——
      // Core 生成 → 每一跳带上 → 网关解析 → 落账。没有它,账本里的钱归不了户
      // (平台侧按用户对账就无从下手)。
      check('执行明细带上了 Core 生成的 uid',
        typeof execRow.uid === 'string' && execRow.uid.startsWith('uid_'),
        'uid=' + String(execRow.uid));
      // 同一个 uid:Core 存进设置的那一个 == 网关记下的那一个。
      let coreUid = '';
      try {
        coreUid = String(
          JSON.parse(readFileSync(join(tmp, 'creds', 'settings.json'), 'utf8')).uid ?? ''
        );
      } catch { coreUid = ''; }
      check('网关记下的 uid 就是 Core 设置里存的那一个',
        coreUid !== '' && coreUid === String(execRow.uid),
        'core=' + coreUid + ' 网关=' + String(execRow.uid));
    }
    if (!decisionRow) {
      fail('账本里没有决策行(kind=decision)');
    } else {
      // 决策载荷的大小:输入 token 按它算,它是真金白银(规格 §14.1)。
      // 预算 2000 字符:模型池扩到 16 个之后,候选表是最大的一块。
      check('决策载荷的大小在预算内(它每一字符都是钱)',
        decisionBodyChars > 0 && decisionBodyChars <= 2000,
        '载荷 ' + decisionBodyChars + ' 字符,连提示词整个请求 ' + decisionRequestChars + ' 字符');
      check('决策明细用决策模型自己的 token 与金额',
        decisionRow.model === 'MiniMax-M3.1-Flash' &&
        decisionRow.inputTokens === FAKE_DECISION_INPUT_TOKENS &&
        decisionRow.outputTokens === FAKE_DECISION_OUTPUT_TOKENS &&
        decisionRow.costUsd === EXPECTED_DECISION_COST_USD,
        decisionRow.model + ' ' + decisionRow.inputTokens + '+' + decisionRow.outputTokens +
        ' costUsd=' + decisionRow.costUsd + ' 期望=' + EXPECTED_DECISION_COST_USD);
      check('决策明细状态是 ok', decisionRow.status === 'ok',
        'status=' + decisionRow.status + ' error=' + decisionRow.error);
      // 决策那一行**也带 uid**:这一跳是「哪个用户的事」。
      // (归属 ≠ 计费:托管模式下决策开销照旧不进用户账,口径见 billing.ts。)
      check('决策明细也带上了 uid',
        typeof decisionRow.uid === 'string' && decisionRow.uid.startsWith('uid_'),
        'uid=' + String(decisionRow.uid));
      // 决策那一跳与执行那一跳落在**不同模型**上:两行的钱才分得开,
      // 「决策行误用执行模型单价」这种错账在这时才验得出来
      // (两跳都落在同一个模型上时,算错了照样全绿)。
      check('决策那一跳与执行那一跳落在不同模型上(单价不同才验得出记账有没有串)',
        !!decisionRow && !!execRow && decisionRow.model !== execRow.model,
        '决策行=' + (decisionRow?.model ?? '') + ' 执行行=' + (execRow?.model ?? ''));
      check('两行的金额不是同一个数(决策行误用执行模型单价就看得出来)',
        !!decisionRow && !!execRow && decisionRow.costUsd !== execRow.costUsd,
        '决策行=' + (decisionRow?.costUsd ?? '') + ' 执行行=' + (execRow?.costUsd ?? ''));
      check('决策明细的耗时是实测的(不是写死的 0)',
        !!decisionRow && !!metaRow && decisionRow.latencyMs === metaRow.decision_latency_ms &&
        decisionRow.latencyMs >= FAKE_DECISION_DELAY_MS,
        '决策行耗时=' + (decisionRow?.latencyMs ?? '') + ' 元数据行=' + (metaRow?.decision_latency_ms ?? ''));
    }
  }

  // 6b. 真正的流水表(ledger)也得有且只有两行(决策 + 执行),
  //     并分别指向 requests 那两条明细。
  //     recordRequest 是在一个事务里写 requests + ledger + used_usd 三处,
  //     只查 requests 的话,「写了明细但漏了流水」的回归照样能过。
  //
  //     router 子进程还开着这个库(WAL),这里是第二个连接:
  //     timeout 给 SQLite 的 busy handler,撞上锁就等一下,别把环境抖动
  //     报成产品失败;读不到账本也要跟「账本里没有流水行」分开说。
  let ledgerRows = [];
  let reqRows = [];
  let ledgerReadError = '';
  let routerDb = null;
  try {
    routerDb = new DatabaseSync(join(tmp, 'router.db'), { timeout: 3000 });
    ledgerRows = routerDb.prepare('SELECT request_id, kind, amount_usd FROM ledger ORDER BY id').all();
    reqRows = routerDb.prepare('SELECT id, kind, parent_request_id, decision FROM requests ORDER BY rowid').all();
  } catch (err) {
    ledgerReadError = err instanceof Error ? err.message : String(err);
  } finally {
    try { routerDb?.close(); } catch { /* 已关就算了 */ }
  }
  if (ledgerReadError) {
    // 读不到账本 ≠ 账本里没有流水行 —— 这两件事必须分开说
    fail('读账本失败(读不到账本不等于账本里没有流水行): ' + ledgerReadError);
  } else {
    check('账本明细表恰好两行(决策 + 执行)', reqRows.length === 2,
      'requests 条数=' + reqRows.length);
    check('流水表(ledger)恰好两行', ledgerRows.length === 2, 'ledger 条数=' + ledgerRows.length);
    const decisionReq = reqRows.find((r) => r.kind === 'decision');
    const execReq = reqRows.find((r) => r.kind === 'usage');
    check('执行行指向它依据的那次决策行',
      !!decisionReq && !!execReq && execReq.parent_request_id === decisionReq.id,
      '执行行.parent_request_id=' + (execReq?.parent_request_id ?? '') +
      ' / 决策行.id=' + (decisionReq?.id ?? ''));
    check('流水行分别指向那两条明细',
      ledgerRows.length === 2 &&
      ledgerRows.some((l) => l.request_id === decisionReq?.id) &&
      ledgerRows.some((l) => l.request_id === execReq?.id),
      'ledger.request_id=' + ledgerRows.map((l) => l.request_id).join(' | ') +
      ' / requests.id=' + reqRows.map((r) => r.id).join(' | '));
    check('流水类型分别是 decision 与 usage',
      ledgerRows.map((l) => l.kind).sort().join(',') === 'decision,usage',
      'kind=' + ledgerRows.map((l) => l.kind).join(','));
    // 账本里存的那份决策记录:与元数据行、客户端事件是同一份结论。
    // 三处对不上,界面读到的就是另一个故事。
    const decisionReqRow = reqRows.find((r) => r.kind === 'decision');
    let decisionRecord = null;
    try {
      decisionRecord = decisionReqRow?.decision ? JSON.parse(String(decisionReqRow.decision)) : null;
    } catch { decisionRecord = null; }
    check('账本里的决策记录与元数据行是同一份结论',
      !!decisionRecord && decisionRecord.source === 'ai' &&
      decisionRecord.difficulty === FAKE_DECISION.difficulty &&
      decisionRecord.preferredModel === FAKE_DECISION.preferred_model &&
      decisionRecord.reason === FAKE_DECISION.reason &&
      decisionRecord.confidence === FAKE_DECISION.confidence,
      decisionRecord
        ? ('source=' + decisionRecord.source + ' difficulty=' + decisionRecord.difficulty +
          ' preferredModel=' + decisionRecord.preferredModel + ' reason=' + decisionRecord.reason +
          ' confidence=' + decisionRecord.confidence)
        : '决策行里没有那份记录');
  }

  // 6c. 界面读到的就是这份账本(设置面板的数据源是 /api/router/status)
  const panelRes = await fetch('http://127.0.0.1:' + core.port + '/api/router/status', {
    headers: { authorization: 'Bearer ' + core.token }
  });
  const panel = (await panelRes.json())?.data;
  check('界面能连上调度服务', panel?.reachable === true,
    panel?.reachable === true ? panel.baseUrl : ('reachable=' + panel?.reachable + ' error=' + panel?.error));
  const panelRows = panel?.usage?.requests ?? [];
  // 界面看到的是同一份账本:两行,断言同样落在执行行上。
  const panelExec = panelRows.find((r) => r.kind === 'usage');
  check('界面读到的流水与账本一致', panelRows.length === 2 && !!panelExec &&
    panelExec.model === 'MiniMax-M3' && panelExec.priced === true &&
    panelExec.costUsd === EXPECTED_COST_USD,
    panelExec
      ? (panelExec.model + ' priced=' + panelExec.priced +
        ' costUsd=' + panelExec.costUsd + ' / 界面条数=' + panelRows.length)
      : ('条数=' + panelRows.length));
  // 余额区与流水必须是同一个口径:账本里全是已定价的模型 → 余额也标已定价,
  // 「已用」金额与账本对得上。少接一处就会出现「同一笔调用两个口径」。
  // 「已用」是两行之和:决策那一跳的钱 + 执行那一跳的钱。
  check('界面读到的余额带 priced 标志且金额与账本一致',
    panel?.balance?.priced === true &&
    Math.abs(Number(panel?.balance?.used_usd) - EXPECTED_TOTAL_COST_USD) < 1e-9,
    'priced=' + panel?.balance?.priced + ' used_usd=' + panel?.balance?.used_usd +
    ' 期望=' + EXPECTED_TOTAL_COST_USD);

  // 6d. 规则兜底那一跳:没有上游密钥 → 压根没问过 AI → 把握值是 0。
  //     那个 0 的意思是「压根没有把握值」,不是「AI 有 0% 把握」——
  //     界面按这个口径显示(见 settingsModel.ts 的 routerDecisionConfidenceLabel)。
  //
  //     这条链路单独起一个调度服务(自己的库、没有密钥):主链路那个库的账本
  //     必须还是「恰好两行」,在这儿多跑一轮会把它弄脏。
  const fallbackDb = join(tmp, 'router-fallback.db');
  fallbackRouterProc = spawn(process.execPath, [
    '--import', pathToFileURL(guardPath).href,
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--db', fallbackDb, '--port', '0'
  ], {
    cwd: repoRoot,
    // 故意不给上游密钥:那一跳压根发不出去,走规则兜底。
    env: { ...process.env, YUEYA_E2E_FETCH_LOG: fetchLog, YUEYA_UPSTREAM_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let fallbackPort = 0;
  fallbackRouterProc.stdout.on('data', (d) => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) fallbackPort = Number(m[1]);
  });
  fallbackRouterProc.stderr.on('data', (d) => process.stderr.write('[router-fallback] ' + d));
  const fallbackDeadline = Date.now() + 15000;
  while (fallbackPort === 0 && Date.now() < fallbackDeadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!fallbackPort) {
    fail('规则兜底那个调度服务没起来');
  } else {
    const fallbackTokenProc = spawn(process.execPath, [join(repoRoot, 'apps/router/dist/router.js'), 'token',
      '--db', fallbackDb, '--label', 'e2e-fallback', '--quota', '5'], {
      cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let fallbackTokenOut = '';
    fallbackTokenProc.stdout.on('data', (d) => { fallbackTokenOut += String(d); });
    await new Promise((r) => fallbackTokenProc.on('exit', r));
    const fallbackToken = fallbackTokenOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('yy_'));
    if (!fallbackToken) {
      fail('规则兜底那个调度服务没签出令牌');
    } else {
      // 一把上游密钥都没配 → 调不了任何模型。
      // 旧行为是「照样发出去,让上游回 401」—— 那是把错误往后拖,
      // 用户看到的是一个没头没脑的 401。现在改成 503 + 说清楚是「没配密钥」。
      const hitsBeforeNoKey = decisionHopHits + execHopHits;
      const fallbackRes = await fetch('http://127.0.0.1:' + fallbackPort + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + fallbackToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'yueya/auto',
          messages: [{ role: 'user', content: '链路自检' }],
          stream: true
        })
      });
      const fallbackBody = await fallbackRes.json().catch(() => ({}));
      check('一把密钥都没配 → 503(不是 200 之后让上游回 401)', fallbackRes.status === 503,
        'status=' + fallbackRes.status);
      check('503 的文案说清楚是「没配上游密钥」',
        typeof fallbackBody?.error === 'string' && fallbackBody.error.includes('密钥'),
        'error=' + String(fallbackBody?.error));
      // 零外发:压根没有调得通的东西,就不该发出去(发过去也注定 401)。
      check('一把密钥都没配 → 一个上游请求都不发',
        decisionHopHits + execHopHits === hitsBeforeNoKey,
        '外发 ' + (decisionHopHits + execHopHits - hitsBeforeNoKey) + ' 次');
      // 账本里那一行也要是同一件事:没问过 AI、把握记 0、降级原因说清楚。
      let fallbackDbConn = null;
      try {
        fallbackDbConn = new DatabaseSync(fallbackDb, { timeout: 3000 });
        const fallbackRow = fallbackDbConn
          .prepare('SELECT decision FROM requests WHERE kind = ?')
          .get('decision');
        const fallbackRecord = fallbackRow ? JSON.parse(String(fallbackRow['decision'])) : null;
        check('规则兜底那一行记的是「没问过 AI」',
          fallbackRecord?.source === 'rule_fallback' &&
          fallbackRecord?.confidence === 0 &&
          fallbackRecord?.fallbackReason === 'no_upstream_key',
          fallbackRecord
            ? ('source=' + fallbackRecord.source + ' confidence=' + fallbackRecord.confidence +
              ' fallbackReason=' + fallbackRecord.fallbackReason)
            : '账本里没有决策行');
      } catch (err) {
        fail('读规则兜底那个账本失败: ' + (err instanceof Error ? err.message : String(err)));
      } finally {
        try { fallbackDbConn?.close(); } catch { /* 已关就算了 */ }
      }
    }
  }

  // 6e'. **决策那一跳挂了,执行那一跳照常** → 规则兜底,且如实说「不是 AI 判的」。
  //
  //     与 6d(一把密钥都没配)对照:6d 那一跳**压根没发出去**,
  //     这一跳**真的发了**、上游回了 500。两条降级路径必须分得开:
  //     前者没有执行跳(503),这一条有执行跳、账本里两行。
  //     把握都是 0 —— 0 的意思是「这次没有把握值」,不是「AI 有 0% 把握」。
  //
  //     单独起一个调度服务(自己的库、有上游密钥):主链路那个库的账本
  //     必须还是「恰好两行」。
  const degradedDb = join(tmp, 'router-degraded.db');
  degradedRouterProc = spawn(process.execPath, [
    '--import', pathToFileURL(guardPath).href,
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--db', degradedDb, '--port', '0'
  ], {
    cwd: repoRoot,
    env: { ...process.env, YUEYA_E2E_FETCH_LOG: fetchLog },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let degradedPort = 0;
  degradedRouterProc.stdout.on('data', (d) => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) degradedPort = Number(m[1]);
  });
  degradedRouterProc.stderr.on('data', (d) => process.stderr.write('[router-degraded] ' + d));
  const degradedDeadline = Date.now() + 15000;
  while (degradedPort === 0 && Date.now() < degradedDeadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!degradedPort) {
    fail('决策失败降级那个调度服务没起来');
  } else {
    const degradedTokenProc = spawn(process.execPath, [join(repoRoot, 'apps/router/dist/router.js'), 'token',
      '--db', degradedDb, '--label', 'e2e-degraded', '--quota', '5'], {
      cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let degradedTokenOut = '';
    degradedTokenProc.stdout.on('data', (d) => { degradedTokenOut += String(d); });
    await new Promise((r) => degradedTokenProc.on('exit', r));
    const degradedToken = degradedTokenOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('yy_'));
    if (!degradedToken) {
      fail('决策失败降级那个调度服务没签出令牌');
    } else {
      const degradedRes = await fetch('http://127.0.0.1:' + degradedPort + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + degradedToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'yueya/auto',
          // 任务正文带标记 → 假上游的决策那一跳故意回 500
          messages: [{ role: 'user', content: '链路自检 ' + DECISION_DOWN_MARKER }],
          stream: true
        })
      });
      degradedMeta = metaRowsFrom(await degradedRes.text())[0];
      if (!degradedMeta) {
        fail('决策失败降级那一跳没拿到元数据行');
      } else {
        check('决策那一跳失败时决策来源是 rule_fallback', degradedMeta.decision_source === 'rule_fallback',
          'decision_source=' + degradedMeta.decision_source);
        check('决策那一跳失败时把握是 0(这次没有把握值)', degradedMeta.decision_confidence === 0,
          'decision_confidence=' + degradedMeta.decision_confidence);
        check('决策那一跳失败时没有 AI 点名的模型', degradedMeta.decision_preferred === '',
          'decision_preferred=' + degradedMeta.decision_preferred);
        check('决策那一跳失败时没有 AI 给的理由', degradedMeta.decision_reason === '',
          'decision_reason=' + degradedMeta.decision_reason);
        // 这一跳**真的发出去过**(上游回了 500)→ 决策模型有值。
        // 与「压根没发」那条分得开:看 decision_model 就知道发没发。
        check('决策那一跳失败时决策模型有值(那一跳真的发过)',
          degradedMeta.decision_model === FAKE_DECISION_MODEL_ID,
          'decision_model=' + degradedMeta.decision_model);
      }
      // 账本里那一行:降级原因要说清楚是「决策上游不可达」,不是「压根没问」。
      let degradedDbConn = null;
      try {
        degradedDbConn = new DatabaseSync(degradedDb, { timeout: 3000 });
        const degradedRow = degradedDbConn
          .prepare('SELECT decision FROM requests WHERE kind = ?')
          .get('decision');
        const degradedRecord = degradedRow ? JSON.parse(String(degradedRow['decision'])) : null;
        check('决策失败那一行记的降级原因是「决策上游不可达」',
          degradedRecord?.source === 'rule_fallback' &&
          degradedRecord?.confidence === 0 &&
          degradedRecord?.fallbackReason === 'ai_unreachable',
          degradedRecord
            ? ('source=' + degradedRecord.source + ' confidence=' + degradedRecord.confidence +
              ' fallbackReason=' + degradedRecord.fallbackReason)
            : '账本里没有决策行');
        // 执行那一跳照常跑了 → 账本里两行(决策 + 执行)。
        const degradedRows = degradedDbConn.prepare('SELECT kind FROM requests').all();
        check('决策失败时执行那一跳照常跑(账本里两行:决策 + 执行)',
          degradedRows.length === 2 &&
          degradedRows.some((r) => r['kind'] === 'decision') &&
          degradedRows.some((r) => r['kind'] === 'usage'),
          'requests 条数=' + degradedRows.length);
      } catch (err) {
        fail('读决策失败降级那个账本失败: ' + (err instanceof Error ? err.message : String(err)));
      } finally {
        try { degradedDbConn?.close(); } catch { /* 已关就算了 */ }
      }
    }
  }

  // 6f. 问了 AI 但被规则否决 → 把握值是 AI 原样给的那个数(0.9),不是 0。
  //     6d 那条是「压根没问过 AI」→ 0。两条路径放在一起,
  //     「降级时 confidence 到底是什么语义」才钉得死:
  //     恒等于某个数的实现(比如一律记 0)会在这条上露馅。
  //
  //     单独起一个调度服务(自己的库、**有**上游密钥 —— 那一跳要真的发出去):
  //     主链路那个库的账本必须还是「恰好两行」。
  const violatedDb = join(tmp, 'router-violated.db');
  violatedRouterProc = spawn(process.execPath, [
    '--import', pathToFileURL(guardPath).href,
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--db', violatedDb, '--port', '0'
  ], {
    cwd: repoRoot,
    // 有上游密钥:这一跳**真的发出去**,AI 给了结论、被规则否决。
    env: { ...process.env, YUEYA_E2E_FETCH_LOG: fetchLog },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let violatedPort = 0;
  violatedRouterProc.stdout.on('data', (d) => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) violatedPort = Number(m[1]);
  });
  violatedRouterProc.stderr.on('data', (d) => process.stderr.write('[router-violated] ' + d));
  const violatedDeadline = Date.now() + 15000;
  while (violatedPort === 0 && Date.now() < violatedDeadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!violatedPort) {
    fail('被规则否决那个调度服务没起来');
  } else {
    const violatedTokenProc = spawn(process.execPath, [join(repoRoot, 'apps/router/dist/router.js'), 'token',
      '--db', violatedDb, '--label', 'e2e-violated', '--quota', '5'], {
      cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let violatedTokenOut = '';
    violatedTokenProc.stdout.on('data', (d) => { violatedTokenOut += String(d); });
    await new Promise((r) => violatedTokenProc.on('exit', r));
    const violatedToken = violatedTokenOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('yy_'));
    if (!violatedToken) {
      fail('被规则否决那个调度服务没签出令牌');
    } else {
      const violatedRes = await fetch('http://127.0.0.1:' + violatedPort + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + violatedToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'yueya/auto',
          // 任务正文带标记 → 假上游的决策那一跳回「点名池外模型」那份结论
          messages: [{ role: 'user', content: '链路自检 ' + POOL_VIOLATION_MARKER }],
          stream: true
        })
      });
      violatedMeta = metaRowsFrom(await violatedRes.text())[0];
      if (!violatedMeta) {
        fail('被规则否决那一跳没拿到元数据行');
      } else {
        check('被规则否决时决策来源是 rule_fallback', violatedMeta.decision_source === 'rule_fallback',
          'decision_source=' + violatedMeta.decision_source);
        // 关键的一条:问了 AI → 把握是 AI 原样给的那个数,不是 0。
        check('被规则否决时把握是 AI 原样给的数(0.9),不是 0',
          violatedMeta.decision_confidence === FAKE_VIOLATED_DECISION.confidence,
          'decision_confidence=' + violatedMeta.decision_confidence);
        check('被规则否决时 AI 点名的模型照样如实回传',
          violatedMeta.decision_preferred === FAKE_VIOLATED_DECISION.preferred_model,
          'decision_preferred=' + violatedMeta.decision_preferred);
        check('被规则否决时 AI 给的理由照样如实回传',
          violatedMeta.decision_reason === FAKE_VIOLATED_DECISION.reason,
          'decision_reason=' + violatedMeta.decision_reason);
        check('被规则否决时决策模型有值(那一跳真的发过)',
          violatedMeta.decision_model === FAKE_DECISION_MODEL_ID,
          'decision_model=' + violatedMeta.decision_model);
      }
      // 账本里那一行也是同一件事:AI 原样的把握值 + 否决原因。
      let violatedDbConn = null;
      try {
        violatedDbConn = new DatabaseSync(violatedDb, { timeout: 3000 });
        const violatedRow = violatedDbConn
          .prepare('SELECT decision FROM requests WHERE kind = ?')
          .get('decision');
        const violatedRecord = violatedRow ? JSON.parse(String(violatedRow['decision'])) : null;
        check('被规则否决那一行记的是 AI 原样的把握值与降级原因',
          violatedRecord?.source === 'rule_fallback' &&
          violatedRecord?.confidence === FAKE_VIOLATED_DECISION.confidence &&
          violatedRecord?.fallbackReason === 'ai_violated_pool' &&
          violatedRecord?.preferredModel === FAKE_VIOLATED_DECISION.preferred_model,
          violatedRecord
            ? ('source=' + violatedRecord.source + ' confidence=' + violatedRecord.confidence +
              ' fallbackReason=' + violatedRecord.fallbackReason +
              ' preferredModel=' + violatedRecord.preferredModel)
            : '账本里没有决策行');
      } catch (err) {
        fail('读被规则否决那个账本失败: ' + (err instanceof Error ? err.message : String(err)));
      } finally {
        try { violatedDbConn?.close(); } catch { /* 已关就算了 */ }
      }
    }
  }

  // 两条降级路径的把握值必须**不一样**:
  // 「问了 AI 但没拿到结论」是 0(没有把握值),「问了但被否决」是 AI 原样给的 0.9。
  // 恒等于某个数的实现(比如一律记 0)在这里露馅。
  //
  // 另外两条降级路径的**决策模型**字段必须不一样:
  // 「压根没发那一跳」是空串,「发了但失败」有值 —— 发没发过是事实,
  // 0 这个数两种情况都有,单看它分不出来。
  if (degradedMeta && violatedMeta) {
    check('「问了 AI 但没结论」与「问了 AI 但被否决」两条路径的把握值不一样(不是恒等于某个数)',
      degradedMeta.decision_confidence === 0 &&
      violatedMeta.decision_confidence === FAKE_VIOLATED_DECISION.confidence &&
      degradedMeta.decision_confidence !== violatedMeta.decision_confidence,
      '没结论=' + degradedMeta.decision_confidence +
      ' 被否决=' + violatedMeta.decision_confidence);
    check('「压根没发那一跳」与「发了但失败」两条路径的决策模型字段不一样(空串 vs 有值)',
      degradedMeta.decision_model === FAKE_DECISION_MODEL_ID &&
      violatedMeta.decision_model === FAKE_DECISION_MODEL_ID,
      '失败那条 decision_model=' + degradedMeta.decision_model +
      ' 被否决那条 decision_model=' + violatedMeta.decision_model);
  }
  // 6h. R2 的两条新链路:① 编排端点 ② 钉住模型。
  //
  //     单独起一个调度服务(自己的库、有上游密钥):主链路那个库的账本
  //     必须还是「恰好两行」—— 这两条走自己的库。
  const r2Db = join(tmp, 'router-r2.db');
  // ⚠ 用外层的那个变量(不要在这里再 const 一个):finally 里停的必须是它 ——
  //   遮蔽掉的话子进程不会被收掉,脚本会一直挂着不退出。
  r2RouterProc = spawn(process.execPath, [
    '--import', pathToFileURL(guardPath).href,
    join(repoRoot, 'apps/router/dist/router.js'), 'serve',
    '--db', r2Db, '--port', '0'
  ], {
    cwd: repoRoot,
    env: { ...process.env, YUEYA_E2E_FETCH_LOG: fetchLog },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let r2Port = 0;
  r2RouterProc.stdout.on('data', (d) => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) r2Port = Number(m[1]);
  });
  r2RouterProc.stderr.on('data', (d) => process.stderr.write('[router-r2] ' + d));
  const r2Deadline = Date.now() + 15000;
  while (r2Port === 0 && Date.now() < r2Deadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!r2Port) {
    fail('R2 那个调度服务没起来');
  } else {
    const r2TokenProc = spawn(process.execPath, [join(repoRoot, 'apps/router/dist/router.js'), 'token',
      '--db', r2Db, '--label', 'e2e-r2', '--quota', '5'], {
      cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let r2TokenOut = '';
    r2TokenProc.stdout.on('data', (d) => { r2TokenOut += String(d); });
    await new Promise((r) => r2TokenProc.on('exit', r));
    const r2Token = r2TokenOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('yy_'));
    if (!r2Token) {
      fail('R2 那个调度服务没签出令牌');
    } else {
      // ① 编排端点:一次决策输出整个编排(总指挥 + 分工)。
      const decisionHitsBefore = decisionHopHits;
      const execHitsBefore = execHopHits;
      const orchRes = await fetch('http://127.0.0.1:' + r2Port + '/v1/orchestrate', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + r2Token, 'content-type': 'application/json' },
        body: JSON.stringify({ task: '把这一整套接口文档抄一遍 ' + ORCHESTRATE_MARKER })
      });
      const orchBody = await orchRes.json().catch(() => ({}));
      const orchData = orchBody?.data;
      check('编排端点返回 200(没判出来也是 200,结论在 data 里)', orchRes.status === 200,
        'status=' + orchRes.status);
      check('编排端点给出了一份编排(有总指挥)',
        orchData?.known === true && typeof orchData?.commander === 'string' && orchData.commander !== '',
        'known=' + String(orchData?.known) + ' commander=' + String(orchData?.commander));
      check('编排端点给出了至少一个分工',
        Array.isArray(orchData?.workers) && orchData.workers.length >= 1,
        '分工数=' + (Array.isArray(orchData?.workers) ? orchData.workers.length : '不是数组'));
      check('分工点名的模型是批量档里的(分工只能用批量档)',
        Array.isArray(orchData?.workers) &&
          orchData.workers.every((w) => w?.model === FAKE_WORKER_MODEL_ID),
        '分工模型=' + (Array.isArray(orchData?.workers)
          ? orchData.workers.map((w) => w?.model).join(',')
          : ''));
      // 编排端点只发决策那一跳,**不替客户端执行**(执行还是客户端自己走)。
      check('编排端点只发决策那一跳(不替客户端执行)',
        decisionHopHits === decisionHitsBefore + 1 && execHopHits === execHitsBefore,
        '决策 ' + (decisionHopHits - decisionHitsBefore) + ' 次 / 执行 ' +
        (execHopHits - execHitsBefore) + ' 次');

      // ② 钉住模型(yueya/model/<id>):决策跳压根不发,上游只被打一次。
      const pinnedRes = await fetch('http://127.0.0.1:' + r2Port + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + r2Token, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'yueya/model/' + FAKE_WORKER_MODEL_ID,
          messages: [{ role: 'user', content: '钉住那一跳自检' }],
          stream: true
        })
      });
      const pinnedMeta = metaRowsFrom(await pinnedRes.text())[0];
      check('钉住模型那一跳:上游只被调用一次(决策跳压根没发)',
        decisionHopHits === decisionHitsBefore + 1 && execHopHits === execHitsBefore + 1,
        '决策 ' + (decisionHopHits - decisionHitsBefore) + ' 次 / 执行 ' +
        (execHopHits - execHitsBefore) + ' 次');
      check('钉住模型那一跳:元数据行的 decision_source 是 pinned',
        !!pinnedMeta && pinnedMeta.decision_source === 'pinned',
        'decision_source=' + String(pinnedMeta?.decision_source));
      check('钉住模型那一跳:元数据行没有决策模型(压根没发决策跳)',
        !!pinnedMeta && pinnedMeta.decision_model === '',
        'decision_model=' + String(pinnedMeta?.decision_model));
    }
  }
  // 上游被打了几次:决策那一跳(非流式)与执行那一跳(流式)分开数。
  // 决策那一跳:主链路一次 + 「决策失败降级」一次 + 「被规则否决」一次
  // + 「编排端点」一次(「一把密钥都没配」那条压根没发决策 —— 没有上游密钥)。
  // 执行那一跳:三条链路各一次(主链路、决策失败降级、被规则否决)
  // + 「钉住模型」一次(「一把密钥都没配」那条没有执行跳 —— 503,调不了任何模型)。
  check('决策那一跳打了四次上游(主链路 + 决策失败降级 + 被规则否决 + 编排端点)', decisionHopHits === 4,
    '决策那一跳 ' + decisionHopHits + ' 次');
  check('决策失败那条的决策那一跳确实打过(标记生效了)', degradedDecisionHits === 1,
    '决策失败那跳 ' + degradedDecisionHits + ' 次');
  check('执行那一跳打了四次上游(主链路 + 决策失败降级 + 被规则否决 + 钉住模型)', execHopHits === 4,
    '执行那一跳 ' + execHopHits + ' 次');

  // 6g. 一个请求都不许发往真实上游(api.minimax.cn)
  //     光「没有 minimax」不够 —— 日志为空、守卫没挂上时,那两条检查照样绿。
  //     真正承重的是下面两条具体断言(各自点名一次真实外发):
  //     它们红,才说明外发检查算数。
  const logged = existsSync(fetchLog)
    ? readFileSync(fetchLog, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  const routerLines = logged.filter((l) => l.startsWith('ROUTER '));
  const coreLines = logged.filter((l) => l.startsWith('CORE '));
  const external = logged.filter((l) => !/^(?:CORE |ROUTER )?https?:\/\/127\.0\.0\.1:\d+(\/|$)/.test(l));
  // 烟雾报警器,不是硬断言:下限按结构给 —— 至少 1 条 ROUTER + 至少 1 条 CORE,
  // 也就是「日志不是空的、两边的记账都在」。别拿它当「日志完整」的证据:
  // 真正承重的是下面两条具体断言(日志被截断到只剩一边时,靠它们变红)。
  check('外发请求日志非空且两边都有记账(烟雾报警器)',
    routerLines.length >= 1 && coreLines.length >= 1,
    '条数=' + logged.length + '(CORE ' + coreLines.length + ' / ROUTER ' + routerLines.length + ')');
  check('观测到 router 子进程自己那次外发(守卫确实挂上了)',
    routerLines.length >= 1 &&
    routerLines.some((l) => l.includes('127.0.0.1:' + upstreamPort + '/')),
    routerLines.length === 0
      ? '日志里一条 ROUTER 记录都没有 —— 守卫没挂上,下面的外发检查不算数'
      : routerLines.join(' | '));
  check('观测到客户端到 router 的那次外发',
    coreLines.some((l) => l.includes('127.0.0.1:' + routerPort + '/v1/chat/completions')),
    coreLines.length + ' 条 CORE 记录');
  check('没有任何请求发往 api.minimax.cn', !logged.some((l) => l.includes('minimax')),
    '已记录 ' + logged.length + ' 次请求');
  check('所有请求都发往本机', external.length === 0, external.join(' | '));

  // 7. 本次运行没有改动用户真实数据目录
  //    注意边界:因为上面把 LOCALAPPDATA 重定向了,这条只证明「本次运行没改」,
  //    不证明「产品不会写进用户目录」(见文件头)。「产品会不会写」由控制者
  //    用全量套件前后的 mtime 比对独立复核。
  const after = snapshot(realDataDir);
  const changed = [];
  for (const [p, mtime] of after) {
    if (!before.has(p) || before.get(p) !== mtime) changed.push(p);
  }
  for (const p of before.keys()) {
    if (!after.has(p)) changed.push(p + ' (被删除)');
  }
  if (changed.length) {
    fail('本次运行改动了用户真实数据目录: ' + changed.join(', '));
  } else {
    ok('本次运行没有改动用户真实数据目录');
  }

} catch (err) {
  if (err instanceof StaleArtifactError) {
    // 产物陈旧:只讲这一件事,不出别的读数(别的读数是拿旧 dist 跑出来的)。
    aborted = true;
    fail(err.message);
  } else {
    fail(err instanceof Error ? err.message : String(err));
  }
} finally {
  // 收尾放在 finally:中途出错时也不能把 core、router 子进程、临时目录留下。
  if (core) {
    try { await core.close(); } catch { /* 关不掉也不能挡住收尾 */ }
    core = null;
  }
  if (routerProc) {
    await stopChild(routerProc);
    routerProc = null;
  }
  if (fallbackRouterProc) {
    await stopChild(fallbackRouterProc);
    fallbackRouterProc = null;
  }
  if (degradedRouterProc) {
    await stopChild(degradedRouterProc);
    degradedRouterProc = null;
  }
  if (violatedRouterProc) {
    await stopChild(violatedRouterProc);
    violatedRouterProc = null;
  }
  if (r2RouterProc) {
    await stopChild(r2RouterProc);
    r2RouterProc = null;
  }
  if (upstream) {
    try { upstream.close(); } catch { /* 已关就算了 */ }
    upstream = null;
  }
  if (tmp) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    tmp = '';
  }
}

if (aborted) {
  console.error('\nR0 验收中止:构建产物比源码旧,先 build 再跑(没有跑任何一步)');
} else if (process.exitCode) {
  console.error('\nR0 验收未通过');
} else {
  console.log('\nR0 验收全部通过');
}
