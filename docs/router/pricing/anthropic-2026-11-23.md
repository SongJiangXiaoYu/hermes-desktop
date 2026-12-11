# Anthropic 价目与型号状态(2026-11-23)

抄录人:MCode(自动调研)　抄录时间:2026-11-24T00:15+08:00

## 取证方式

官方定价页 `https://platform.claude.com/docs/en/about-claude/pricing` 直连本机 IP 会返回
地区限制壳页("App unavailable — Claude is only available in certain regions right now."),
抓不到价目表正文。

**同一官方域名的语料 `https://docs.anthropic.com/llms-full.txt` 可读**,
其中包含该定价页与型号退役表的完整原文 —— 下面的摘录出自该语料。
引用页仍是定价页本身。

## 结论先说

**我们模型表里的三个 Anthropic 型号,官方全部已退役** ——
在第一方 API(api.anthropic.com)上调它们会直接报错。

| model id | 官方退役日 | 官方停用日 | 定价页上还有价目行吗 |
|---|---|---|---|
| `claude-sonnet-4-20250514` | 2026-04-14 | 2026-06-15 | 有($3 / $15 / 缓存命中 $0.30),但行尾标着「retired, except on Claude Models on Google Cloud (Google managed) and Bedrock」 |
| `claude-3-7-sonnet-latest` | 2025-10-28 | 2026-02-19 | **没有** |
| `claude-3-5-haiku-latest` | 2025-12-19 | 2026-02-19 | **没有** |

## 原文摘录(定价表,逐字)

```
| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| Claude Sonnet 4 ([retired, except on Claude Models on Google Cloud (Google managed) and Bedrock](https://platform.claude.com/docs/en/about-claude/model-deprecations)) | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |

| Model | Context window | Max output | Input | Output |
| Claude Sonnet 4 ([retired, ...]) | 200K tokens | 64K tokens | $3 / MTok | $15 / MTok |
```

## 原文摘录(型号退役表,逐字)

```
| claude-sonnet-4-20250514 | Retired | April 14, 2026 | June 15, 2026 |
| claude-3-7-sonnet-20250219 | Retired | October 28, 2025 | February 19, 2026 |
| claude-3-5-haiku-20241022 | Retired | December 19, 2025 | February 19, 2026 |
* We've retired the Claude Sonnet 3.7 model (`claude-3-7-sonnet-20250219`) and the Claude Haiku 3.5 model (`claude-3-5-haiku-20241022`). All requests to Claude 3.7 will now return an error. Requests to Haiku 3.5 on the Claude API will now return an error; it remains available on Amazon Bedrock and Google Cloud.
```


## 现行在售型号(2026-11-24 取价)

官方状态口径取自退役表的 **Current state** 三列:Active = 完全支持;
Deprecated = 仍可用但不推荐;Retired = 已不可用,请求会失败。

我们这一档放的是**三个在售型号**(覆盖 fast / balanced / flagship 三档):

| 型号 | model id(填 `model` 字段) | 状态 | 上下文 | 最大输出 | 输入 | 输出 | 缓存命中 |
|---|---|---|---|---|---|---|---|
| Claude Haiku 5.5 | `claude-haiku-5-5` | Active | 1M | 128K | $0.10 | $0.50 | $0.01 |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | Active | 1M | 128K | $2 | $10 | $0.10 |
| Claude Opus 5.5 | `claude-opus-5-5` | Active | 1M | 128K | $4 | $20 | $0.20 |

(每百万 tokens,美元。取价时间 2026-11-24 00:44-00:52 GMT+8。)

**长上下文分档:官方只对 Haiku 5.5 做了 <=100k / >100k 两档** ——
输入 <=100k 按 $0.10 / $0.50 / 缓存 $0.01;超过 100k 按 $0.50 / $2.50 / 缓存 $0.05。

官方原文(定价页,逐字):

```
| Claude Haiku 5.5 | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
```

其余型号没有分档 —— 官方原文明确「Claude 4.6 and later models (except Claude Haiku 5.5)
… include the full 1M token context window at standard pricing」,即 1M 窗口不涨价。
所以模型表里只给 Haiku 5.5 填 `priceTiers`,其余留空。

## 查不到的条目

| model id | 原因 |
|---|---|
| `claude-3-7-sonnet-latest` | 官方定价表**没有这一行** |
| `claude-3-5-haiku-latest` | 官方定价表**没有这一行** |

## 模型表里怎么体现

1. **三个型号全部停用(`enabled: false`)** —— 它们在第一方 API 上会报错,
   留着可选等于让 AI 点一个必然失败的模型,用户拿到的是错误而不是回答。
   适配层(请求翻译 + 事件翻译)保留:它是**对的**,只是这几个型号下线了。
2. **`claude-sonnet-4` 的单价补上**(官方定价表上有行):输入 $3、输出 $15、
   缓存命中 $0.30 每百万 tokens。停用的型号价格也是真的 —— 留着不亏。
3. **另两个仍是未定价** —— 官方表上就没有行,留空 = 未定价(不是 0 元)。

## 还没做到的

**Anthropic 官方在售型号里,本轮只取了三个**(覆盖 fast / balanced / flagship 三档)。
其余在售型号(Opus 4.6/4.7/4.8/5、Sonnet 4.5/4.6/5、Haiku 4.5 等)的价目也拿到了,
但型号池不需要全世界的模型 —— 先把三档配齐,不够再说。

## 没有用过的来源

全程**没有使用任何第三方转录源**。