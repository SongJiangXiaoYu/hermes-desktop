/**
 * 决策质量评测集:带**人工标注**难度的任务样本。
 *
 * 这个集子回答一个问题:AI 判的难度,和**人觉得**这任务该有多难,差多少?
 * 同时拿规则兜底做对照 —— 规则准不准,也要拿同一个尺子量。
 *
 * ── 标注口径(人工判断,与代码里的规则**刻意不同**)─────────────
 *
 * 标注问的是「这件事需要多少推理能力」,不是「它长什么样」:
 *   easy   —— 一步就能答完,答案是短且机械的(打招呼、翻一句短语、换个日期写法)。
 *   normal —— 要写点东西或组合几步,但没有调试、没有跨文件推理
 *            (写一个小函数、概括一篇中等长度的文章、写一段文案)。
 *   hard   —— 要调试 / 跨文件 / 长上下文细读 / 多约束同时满足。
 *
 * 为什么标注不能照着代码里的规则抄:
 *   照抄的话,规则兜底在这份集子上必然 100% 正确,对照就失去意义了。
 *   评测集要能看出**规则在哪类任务上系统性偏了**(例如「含代码就算偏难」
 *   这条规则对「写一个五行排序函数」明显过重)。
 *   那是规则该改的地方 —— 评测集的价值就在这儿。
 *
 * ── 标注里最没把握的地方(要如实说)─────────────────────────────
 *
 * **easy 与 normal 的边界最含糊**。「写一段 80 字产品介绍」算 easy 还是 normal?
 * 我按上面那条口径判成 normal(要成文、有语气约束,不是机械活),
 * 但换个标注人可能判 easy —— 这类样本的分歧是**口径分歧**,不是谁算错了。
 * 读报告时要把这个记在脑子里:normal 那一档的召回率低,有一部分来自这里。
 *
 * easy 与 hard 的边界清楚得多(要不要调试、要不要跨文件),分歧小。
 *
 * 每条都写清 `why`:标注理由。理由对不上就说明标错了 ——
 * 半年后回看,「为什么这条是 hard」比「这条是 hard」本身重要得多。
 */

import type { Difficulty, Role } from '@hermes/router-core';

/** 评测集里的一条样本。 */
export interface EvalCase {
  /** 样本 id —— 报告里靠它指认是哪一条判错了。 */
  id: string;
  /** 角色:决定用哪个模型池。 */
  role: Role;
  /** 任务正文。 */
  task: string;
  /** 人工标注的难度。 */
  expected: Difficulty;
  /** 标注理由(为什么是这一档)。 */
  why: string;
}

export const EVAL_CASES: EvalCase[] = [
  // ── easy:一步就能答完 ────────────────────────────────────────────
  {
    id: 'e01',
    role: 'commander',
    task: '你好',
    expected: 'easy',
    why: '打招呼。答一句话就完事。'
  },
  {
    id: 'e02',
    role: 'commander',
    task: '把「今天下午三点开会」改成正式一点的写法。',
    expected: 'easy',
    why: '一句话改写,答案短。'
  },
  {
    id: 'e03',
    role: 'commander',
    task: '把 Good morning 翻译成日语。',
    expected: 'easy',
    why: '一个短语的翻译,纯机械。'
  },
  {
    id: 'e04',
    role: 'commander',
    task: '2026 年 11 月 23 日是星期几?',
    expected: 'easy',
    why: '查一个事实,答案一个词。'
  },
  {
    id: 'e05',
    role: 'commander',
    task: '帮我列三个买咖啡时的注意事项。',
    expected: 'easy',
    why: '常识清单,不用推理。'
  },
  {
    id: 'e06',
    role: 'commander',
    task: '把「地铁站」换成三个同义词。',
    expected: 'easy',
    why: '同义词替换,机械活。'
  },
  {
    id: 'e07',
    role: 'commander',
    task: '写一个 Python 函数,把一个列表按第二个元素排序。',
    expected: 'easy',
    why: '标注上是 easy:一个小函数,写出来就完事,不用调试。规则兜底会判 hard ——「含代码就算偏难」这条规则在这里明显过重。这条样本留在这,就是为了把这类偏差量出来。'
  },
  {
    id: 'e08',
    role: 'commander',
    task: '用一句话说明什么是递归。',
    expected: 'easy',
    why: '一句定义,标准知识。'
  },
  {
    id: 'e09',
    role: 'commander',
    task: '把 3.14159 保留两位小数,并且写成字符串形式。',
    expected: 'easy',
    why: '纯算术 + 一个类型转换,答案确定。'
  },
  {
    id: 'e10',
    role: 'commander',
    task: '100 美元按 1 美元 = 7.2 元换算成人民币,取整到元。',
    expected: 'easy',
    why: '一次乘法和取整。'
  },

  // ── normal:要写点东西或组合几步,但不调试、不跨文件 ──────────────
  {
    id: 'n01',
    role: 'commander',
    task: '帮我写一段 80 字左右的产品介绍,介绍一款给大学生用的记单词小程序,语气轻松一点。',
    expected: 'normal',
    why: '要成文、要有语气控制,但不费推理。'
  },
  {
    id: 'n02',
    role: 'commander',
    task: '把这篇产品周报概括成三条要点给老板看:\n\n本周迭代:修复了 12 个缺陷,新增了导出功能;性能方面把列表首屏加载从 2.1 秒降到 0.8 秒;客服工单量环比下降 15%,主要因为帮助中心补了几篇图文教程。',
    expected: 'normal',
    why: '要读一段文字并归纳,答案有取舍 —— 不是查事实。'
  },
  {
    id: 'n03',
    role: 'commander',
    task: '用 TypeScript 写一个防抖函数 debounce,带类型注解,并给一个使用示例。',
    expected: 'normal',
    why: '要写代码,但是一个自洽的小函数 + 一个例子,不用在别人的代码里调试。'
  },
  {
    id: 'n04',
    role: 'commander',
    task: '我下周要去成都出差三天,帮我安排一下行程:第一天到、第二天全天开会、第三天下午回。要包含交通建议和每天的吃饭安排。',
    expected: 'normal',
    why: '多约束的组合(时间、交通、餐饮),但每一条都是常识性建议。'
  },
  {
    id: 'n05',
    role: 'commander',
    task: '给这段 SQL 加一个索引让它快一点:\n\nSELECT * FROM orders WHERE customer_id = ? AND created_at > ? ORDER BY created_at DESC;',
    expected: 'normal',
    why: '要理解查询并给一条具体建议,不是照抄。'
  },
  {
    id: 'n06',
    role: 'commander',
    task: '把这封辞职邮件写得委婉一些,保留原来的信息:下个月 15 号离职,感谢公司三年的照顾。',
    expected: 'normal',
    why: '改写成人话并守住信息约束,不难但要用心。'
  },
  {
    id: 'n07',
    role: 'commander',
    task: '写一首五言绝句,主题是秋天的傍晚。',
    expected: 'normal',
    why: '创作类,格式有约束(五言、绝句),但不需要多步推理。'
  },
  {
    id: 'n08',
    role: 'commander',
    task: '解释一下「幂等」是什么意思,再举一个支付场景里的例子。',
    expected: 'normal',
    why: '概念 + 一个具体例子,两步。'
  },
  {
    id: 'n09',
    role: 'commander',
    task: '帮我把这份会议纪要整理成待办清单,每条写明负责人和截止时间:\n\n周三前小王把接口文档更新完;周五前小李把测试用例补齐;下周一之前小张把数据迁移脚本在预发环境跑一遍;月底前小陈把监控告警配齐。',
    expected: 'normal',
    why: '从一段文字里抽结构,不难但不能漏。'
  },
  {
    id: 'n10',
    role: 'commander',
    task: '介绍一下 Rust 的所有权机制,要让刚学 Python 的人也能看懂。',
    expected: 'normal',
    why: '要讲一个抽象概念并做跨语言类比。'
  },

  // ── hard:要调试 / 跨文件 / 长上下文 / 多约束 ──────────────────────
  {
    id: 'h01',
    role: 'commander',
    task: '这段代码跑出来是 undefined,帮我看看为什么:\n\nfunction getUser(id) {\n  const users = [\n    { id: 1, name: \'a\' },\n    { id: 2, name: \'b\' }\n  ];\n  return users.map(u => u.id).find(i => i === id);\n}\nconsole.log(getUser(1).name);',
    expected: 'hard',
    why: '要读代码、看出「find 返回的是 id 而不是对象」这个坑,还要说清怎么改。'
  },
  {
    id: 'h02',
    role: 'commander',
    task: '我要给一个 React 项目加登录功能。项目结构是 src/ 下有 pages/Login.tsx、api/client.ts、store/user.ts。请分别写出要改哪几个文件、每个文件加什么代码,注意登录态要在刷新后还在,并且请求头要带上 token。',
    expected: 'hard',
    why: '跨文件设计 + 状态持久化 + 请求拦截,几处要一起想通。'
  },
  {
    id: 'h03',
    role: 'commander',
    task: '帮我审一下这份接口设计有没有问题:\n\nGET  /api/v1/orders?page=1&size=20\nPOST /api/v1/orders  { items: [...], total: 100 }\nPUT  /api/v1/orders/{id}\nDELETE /api/v1/orders/{id}?force=true\n\n要求:支持按状态筛选,删除要软删除,批量操作不能超过 50 条。',
    expected: 'hard',
    why: '要在多个约束之间找矛盾(比如 force 删除与软删除、批量上限与分页),并给出改法。'
  },
  {
    id: 'h04',
    role: 'commander',
    task: '下面这段日志显示服务每到整点就重启一次,但 CPU 和内存都不高:\n\n[09:00:01] health check failed: connection refused\n[09:00:03] restarting worker 3\n[09:00:03] health check failed: connection refused\n[09:00:04] restarting worker 3\n[10:00:01] health check failed: connection refused\n\n配置里写着:health_check: { interval: 60s, timeout: 2s, retries: 3 }\n部署用的是 docker-compose,restart: always。',
    expected: 'hard',
    why: '要结合日志、配置与部署方式推断「整点」这个线索指向什么(定时任务/时钟漂移/证书过期),不是单点排查。'
  },
  {
    id: 'h05',
    role: 'commander',
    task: '我们要把单体应用拆成微服务,现在有用户、商品、订单、支付四个模块,数据库是同一个。请给出一个拆分方案:边界怎么切、数据怎么分、跨模块事务怎么办、以及拆分期间怎么保证老功能不受影响。',
    expected: 'hard',
    why: '架构级决策,四个问题互相牵连,答案要自洽。'
  },
  {
    id: 'h06',
    role: 'commander',
    task: '这段 Python 在多线程下偶尔会算错总金额:\n\ntotal = 0\nfor order in orders:\n    def add():\n        global total\n        total += order.amount\n    threads = [Thread(target=add) for _ in range(10)]\n    for t in threads: t.start()\n    for t in threads: t.join()\n\n请说明为什么会错,并给出两种修法。',
    expected: 'hard',
    why: '并发竞态要讲清原理,还要给两种不同思路的修法。'
  },
  {
    id: 'h07',
    role: 'commander',
    task: '读一下这份需求文档并找出其中互相矛盾的地方:\n\n1. 所有接口必须支持移动端访问。\n2. 后台管理系统只面向桌面端,为了减少包体积不引入任何前端框架。\n3. 所有页面的布局必须使用公司统一的移动端设计规范。\n4. 后台系统需要在下个季度上线移动端版本。',
    expected: 'hard',
    why: '四条要交叉比对才能发现矛盾(1 与 2、2 与 3),不能逐条读。'
  },
  {
    id: 'h08',
    role: 'commander',
    task: '帮我优化这个查询,表 orders 有 2000 万行:\n\nSELECT * FROM orders o JOIN users u ON o.user_id = u.id WHERE u.city = \'上海\' AND o.status = \'paid\' AND o.created_at > \'2026-01-01\' ORDER BY o.created_at DESC LIMIT 100;\n\n要求:不能改表结构(线上库不能动),不能加冗余字段。',
    expected: 'hard',
    why: '要在大表上做查询优化,且约束很紧(不改表、不加冗余字段),方案之间要比较。'
  },
  {
    id: 'h09',
    role: 'commander',
    task: '我们有两个服务 A 和 B,A 每秒发 100 条消息给 B。B 现在处理不过来开始堆积。要求:不丢消息、能重放、允许 B 偶尔延迟,但延迟不能超过 1 分钟。请设计一个方案,并说明故障时会发生什么。',
    expected: 'hard',
    why: '分布式消息设计 + 故障语义要说清,还有时间上界这个硬约束。'
  },
  {
    id: 'h10',
    role: 'commander',
    task: '帮我审这份合同有没有坑:\n\n甲方委托乙方开发软件,总价 10 万元,分三期付款(签约 30%、验收 40%、上线 30%)。合同写明「乙方交付源代码后甲方拥有全部知识产权」,但没写验收标准的具体判定方法,也没写延期交付的违约责任。另外乙方在签约时已经接了另外两个同类型的项目。',
    expected: 'hard',
    why: '要识别多个法律风险(验收标准缺失、无违约责任、知识产权条款与付款脱节、履约能力),并指出哪些是当事人没意识到的。'
  },
  {
    id: 'h11',
    role: 'commander',
    task: '一个 Node 服务偶发地把同一个请求处理了两次,业务方说「数据库里出现了两条一样的订单」。已知:HTTP 层没有重试;订单表有唯一索引 (user_id, request_id);日志里能看到两条 insert,但两条的 request_id 一样。\n\n请列出至少三种可能的原因,并说明怎么用现有的日志和数据库状态把它们区分开。',
    expected: 'hard',
    why: '已知条件互相矛盾(有唯一索引却插了两条),要在多个假设之间做排除,还要设计验证手段。'
  },
  {
    id: 'h12',
    role: 'commander',
    task: '下面这份配置里有三处互相矛盾的地方,找出来,并分别说明每处矛盾在运行时会表现成什么:\n\n1. server.port: 8080\n2. healthcheck.interval: 5s\n3. worker.replicas: 3\n4. server.shutdown_timeout: 2s\n5. healthcheck.timeout: 3s\n6. worker.graceful_period: 30s\n7. 每个 worker 内部又起了一个自己的 healthcheck,间隔 1s',
    expected: 'hard',
    why: '要交叉比对才看得出来(2 与 5、4 与 6、5 与 7),而且要说清各自的后果。'
  }
];