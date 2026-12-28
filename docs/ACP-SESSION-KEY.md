# ACP 会话键：现在按什么认会话、撞在哪、怎么改

> 2026-12-28。依据：`lib/acp-chat.mjs`、`lib/context.mjs`、magpie 源码 `internal/gateway/plugin_session.go` 与 `internal/gateway/gateway.go`，以及 #52 / #46 的实际报告。

## 一句话

ACP 那条路现在按「CLI 账号 + 工作目录 + 模型」认会话，同一目录同一模型下的所有对话共用一条豆包会话。网页那条路早就是按「对话开头的哈希」认的，效果更好。

## 现在的键

`lib/acp-chat.mjs` 的 `acpSessionKey`：

- 客户端带 `x-magpie-session`：`new` 强制新建；`acp:<id>` 去 load 指定会话；`acp:list` 列表；其它值当 caller，键是 `session:<caller>[|sub:…]|<model>`。
- 不带：`<cliUid>|<cwd>[|sub:<id>]|<model>`。

`sub` 来自 `x-magpie-subagent`，这个头是 magpie 自己设的，用来把子代理的会话和主对话分开——这块是对的，不要动。

## magpie 实际会传什么（查过源码）

- `X-Magpie-Session` 只在**客户端自己声明了会话**时才转到插件上（Claude Code 的 `session_id`、Codex、OpenCode、Kilo 这些它都认）。
- 客户端不声明时，magpie 内部有一个 `affinityID`（按对话开头算哈希），但注释写得很明确：`It is magpie's own key and never goes upstream` ——插件拿不到。
- 所以：客户端不声明会话，插件只能自己算。

这也解释了一次实测数据：近两天 96 条 ACP 请求里 96 条都不带 `x-magpie-session`。

## 两个症状是两件相反的事

- **#52「每轮都带着第一次对话的内容」= 串话。** 同一目录同一模型开新对话，键一样，于是接到上一条豆包会话上，旧上下文全在。这是当前键太粗。
- **#46「一个简单问题多出一堆会话」= 爆炸。** 键每轮都不一样，每轮新建一条。网页路当年就是这么炸的：历史里塞着 `<system-reminder>`（时间、文件状态），每轮都变，哈希跟着变。剥掉提醒之后才稳定。

任何新方案都必须同时守住这两头：**对话内稳定，对话间隔离**。只看一头就会把另一头炸回来。

## 三个方案

### A. 前缀哈希 + 种子别名（推荐）

跟网页路用同一套定义：`settled` = 最后一条 assistant 之前的全部消息（不含 system / developer，消息内容先剥掉 `<system-reminder>`）。

- `settled` 非空 → `key = sha256(model + settled)`。
- `settled` 为空（这段对话的第一轮）→ `seed = sha256(model + "seed:" + 第一条 user 剥标签后的正文)`，没有 seed 就用现在那套 `<cliUid>|<cwd>|<model>`。
- 从第二轮起：算出的 `key` 查不到、但 `seed` 查得到 → 把 `key` 指向同一个 `sessionId`（别名写回），`seed` 那条也留着；否则第三轮又会去新建。
- 客户端只发当前这一条消息（`messages.length <= 1`）→ 判不出对话边界，直接退回现在的键，宁可串一点也不炸。
- 显式头永远优先：`x-magpie-session`、`x-magpie-subagent` 走原来的分支，不参与哈希。
- 清理：`seed` 别名加时间窗口（比如 30 分钟内有效），否则明天同一句「继续」会接到昨天的会话上。会话表现在只有 200 条上限、先进先出，别名会让条目变多，得顺手加 TTL。

代价：客户端中途改历史（编辑、重新生成、切分支）会换键 → 开新会话。网页路一直是这样，能接受。

### B. 首条消息哈希

PR #54 最初那版。简单，但两个坑都实测到了：

- 客户端只发当前一句时，「首条消息」就是当前这句，每轮一个新键，历史全丢、豆包那边每轮一条会话（正是 #46）。
- 两段对话的第一句都是「你好」「继续」时撞进同一条会话。

作者自己已经把它收成 `DOUBAO_ACP_TASK_KEY` 默认关了。留着当开关可以，不能当默认。

### C. 让 magpie 把会话 id 传下来（上游）

magpie 已经知道 `affinityID`，也已经认得 `thread_title` / `guardian` / `review` / `memory` 这些非对话请求的用途，只是这两样都没告诉插件。如果上游愿意加一个 `X-Magpie-Conversation`（或把 purpose 一起传），我们这边两套哈希都能退役，问题从根上没了。

现实一点：那是 magpie 的改动，我们能做的是提 issue 说明理由。

## 顺带一个洞：helper 请求

Codex 会发 `thread_title`、`guardian`、`review`、`memory` 这类请求，对插件来说它们和正常对话没区别，会各自建一条会话。前缀哈希法下它们的前缀不同，会各建一条，然后被 TTL 收掉——不至于污染主会话，但会白占会话数。

要不要在本地按「`max_tokens` 很小 + 只有一条短 user 消息」判成 helper、用完即弃，需要先看实际抓到的请求长什么样（用 `DOUBAO_ACP_RAW_DUMP`）。**这条先不做**，等抓到真实样本再定，别凭猜写规则。

## 改动清单（方案 A）

- `lib/acp-chat.mjs`：`acpSessionKey` 拆成「显式头分支」和「哈希分支」；新增 `settledPrefix()`（从 `lib/context.mjs` 抽出来共用，别写两份）。
- `lib/acp-session-store.mjs`：条目加 `at` 时间戳、`seed` 标记；`put` 时刷新顺序；超过 TTL 的读取时视为没有。
- 开关：`DOUBAO_ACP_SESSION_KEY=legacy` 可以退回现在的行为（出问题好回滚），默认走新算法。
- 版本：这是行为变化，按规范进第二位（0.6.1 或 0.7.0，看当时主线是哪个）。

## 怎么验证

1. 单测：同一段对话三轮 → 同一个 sessionId；两段不同对话 → 不同 sessionId；只发一条消息 → 退化到 `cwd|model`；`x-magpie-subagent` 仍然分开；`x-magpie-session: new` 仍然强制新建。
2. 真机：DSH 里连开三段对话，每段问一句不同的；`doubao --list --all` 看会话数应该是 3 而不是 1 或 3×轮数。
3. 串话回归：在三段对话之间来回切，确认互不串上下文。
4. 回滚演练：设 `DOUBAO_ACP_SESSION_KEY=legacy` 重启，确认回到旧行为。

## 还没定的

- `seed` 的时间窗口给多长（30 分钟？2 小时？）。太短会让「隔一会儿回来接着聊」断会话，太长会让同一句话误接。
- 要不要顺带把 helper 请求排除（等真实样本）。
- 是否值得给 magpie 提 issue 要 `X-Magpie-Conversation`。
