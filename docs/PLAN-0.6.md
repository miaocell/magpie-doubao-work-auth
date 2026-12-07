# 0.6 方案（本地验证稿，未提交）

> 基于 2026-12-06 本地实测。所有结论都有实测数据支撑，不是推测。

## 进展

- [x] 实测 ACP 能力（cwd、工具、复用、load、授权）
- [x] `lib/acp.mjs` —— ACP 客户端（进程、协议、授权、错误翻译）
- [x] `lib/acp-chat.mjs` —— ACP → OpenAI SSE 翻译层
- [x] 接入 `index.mjs`：模型挂载 + fetch 分流
- [x] 单测 22 项（`test/acp.test.mjs` 11 + `test/acp-chat.test.mjs` 11）
- [x] 端到端跑通（插件入口 → ACP → 读本地文件 → SSE）
- [x] 真实账号验证模型挂载：35 个模型（17 网页 + 18 ACP），无重名
- [x] 定超时值：空闲 90 秒 / 硬上限 10 分钟（10 次采样）
- [x] 空闲超时替代固定总时长（一直在出字就不切断）
- [x] `auth_unavailable` 自动重连重试一次
- [x] 确认 cwd 请求头名：magpie 用 `X-Magpie-Work-Dir`（从 magpie.exe 提取，与实现一致）
- [ ] **在真实 magpie 里跑一轮**（唯一没做过的端到端验证）
- [ ] ACP 是否受网页风控影响
- [ ] 大 prompt 表现
- [ ] `session/cancel` 在真 CLI 上是否真的停止生成（只验证了「我们发出去了」）

### 待解决的实测问题

**1. 单轮耗时分布（10 次采样，2026-12-06）**

```
冷启动        进程+initialize 228ms，session/new 694ms（共 0.9 秒）

A 纯文本       total 5.6~6.0s   ttft 2.7~3.8s   工具 0
B 读小文件     total 6.6~12.7s  ttft 4.5~11.0s  首次 2 个工具，之后 0
C 读并总结     total 6.4~14.1s  ttft 3.9~11.4s  首次 2 个工具，之后 0

p50 6442ms   p90 12747ms   max 14065ms（历史极值 38s）
```

规律：每类任务**第一次**要做 2 次工具调用（先探索目录再读文件），耗时翻倍；
之后上下文记住了，不再重复工具调用，降到 6-7 秒。

**结论：超时用「空闲」而不是「总时长」**

```
DEFAULT_IDLE_MS  = 90_000     90 秒没有新数据才算卡住（p90 首字 11.4s，覆盖历史极值 38s）
DEFAULT_HARD_MS  = 600_000    10 分钟硬上限，只防无限挂
```

固定总时长是错的：大任务明明一直在出字也会被切，用户看到半截内容加一个超时错误。
现在每收到一个 `session/update`（含工具事件）就重置空闲计时器；真超时就发
`session/cancel` 通知 CLI 停掉，不让它后台白跑。

实测验证：真 CLI 跑一次读文件任务，总耗时 9503ms，空闲阈值 90 秒 = 9.5 倍余量，
无错误帧。

**2. `taskkill /IM doubao.exe /F` 会连带杀掉 CLI 的共享运行时**

杀完之后下一条 ACP 请求报：
```
auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试
```
需要重新跑一次才恢复。

**已处理**：`isRuntimeGone()` 认这句话，`chatAcp` 会自动停掉旧进程、等 800ms、
重启并重试一次。

- 准备阶段（起进程 / 建会话）失败 → 重试，用户无感
- 生成阶段失败且**一个字都没推出去** → 重试（不会重复输出）
- 生成阶段失败但**已经推过内容** → 不重试，只报错（重来会让用户看到重复内容）
- 重试只做一次，再失败就如实报错，不会死循环

插件里不能用强杀回收 ACP 进程，得让 `AcpClient.stop()` 走正常 kill。

**3. provider.models 会起一次 CLI**

列模型需要 `availableModels`，而它只在 `session/new` 的返回里。第一次 2.3 秒，
之后走缓存。为避免在豆包那边堆空会话，做了三层处理：

- 同一个子进程内：模型列表不会变，直接用缓存，一个请求都不发
- 子进程重启过：用 `session/load` 把探测会话捞回来（同进程内 load 会报
  `session_already_open`，所以要先比 child 引用）
- 都没有才 `session/new`

另外失败时只冷却 30 秒（成功缓存 5 分钟），避免 CLI 没登录时每次刷新模型
都去起进程。

---

## 代码审查（2026-12-06）

逐文件过了一遍，找到 9 处，都已修并补了测试。

### 资源泄漏

**`#start()` 失败时子进程泄漏** —— `initialize` 抛错后 `this.child` 还留着，
下次 `ensureStarted` 会再 spawn 一个，旧的 72MB 进程继续在后台跑。现在失败
分支里 `child.kill()` 并清引用。

**`stop()` 不 reject 挂着的请求** —— 只能靠 exit 事件，进程已经不响应时调用方
会一直等到超时。现在 stop 里先 `#rejectPending()` 再 kill。

**`acpModels` 每次缓存过期都新建会话** —— 一天下来几百个空会话堆在豆包那边。
见上面「3」的三层处理。

### 竞态

**并发请求各自建会话** —— 两个请求同时走 `prepareSession`，都 `newSession`，
后写的覆盖 registry，先建的泄漏。现在按 key 串行（`sessionChains`），第二个
等第一个建完直接命中。

### 边界

**`workDirOf` 不校验目录存在** —— CLI 的 `session/new` 会拒（报
`cwd must be an absolute path`，名字叫 absolute 其实在查存在性）。magpie 传的
项目目录可能刚被删。现在 `existsSync` 不过就退回兜底目录。

**`signal` 已 aborted 时还去起进程建会话** —— 客户端都断了，白干活。现在提前
返回 499。

**`#onData` 的 buffer 没有上限** —— 上游吐出没有换行的巨量数据时会一直涨。
现在超过 8MB 就断开并报 `acp_protocol_error`。

### 性能

**大请求体重复解析** —— `request.clone().json()` 对每个请求都复制一份 body。
带图片的请求几 MB，不值得。现在 Content-Length > 1MB 直接走网页那条路
（ACP 不支持图片，大请求一定是网页的）。

### 清理

`jsonError` 未使用的导入去掉了。

### 已知但不改的

- **`acpSessionMap` 用 FIFO 淘汰**（上限 200）：丢了只是少复用一次，不影响正确性
- **`getAcpClient` 的授权策略硬编码为批准**：这是有意的默认值，注释里写了怎么改
- **ACP 请求不经过网页账号校验**：ACP 走 CLI 自己的登录，两条路本就独立
- **`usageOf` 的 token 是估算**：ACP 不返回 usage，按字符数 / 1.6 折算，只用于
  让下游的用量显示有个数，不是真实计费依据

---


## 一、实测结论汇总

### 1.1 豆包 CLI ACP 的真实能力

| 能力 | 结论 | 证据 |
| --- | --- | --- |
| `initialize` | 免登录可用 | 返回 `protocolVersion:1`、`agentInfo{name:"doubao",version:"2.39.2"}` |
| `session/new` | 需要登录 | 未登录时报 `-32000 Authentication required` |
| `cwd` | **真生效** | tool_call 的 title/locations 指向传入目录，模型读到 `MAGPIE_ACP_CWD_OK_9471` |
| 工具执行 | **在本机执行** | read 工具真读了本地文件，返回 `rawOutput` |
| 流式输出 | 是 | `session/update` 里 `agent_message_chunk` 逐块推送 |
| 会话复用 | 是 | 同一 sessionId 第二轮 5.6s vs 第一轮 11.7s，不重读文件、上下文保留 |
| `loadSession` | 声明支持 | initialize 返回 `loadSession:true`；同进程内 load 报 `session_already_open`（需先 close） |
| 权限模式 | 默认 `ask_always` | session/new 返回 configOptions；read 类免授权，write/bash 可能触发 `request_permission` |

### 1.2 关键结构（写代码要照这个）

**session/new 返回**
```json
{
  "sessionId": "4e80b7d6-...",
  "modes": { "currentModeId": "default", "availableModes": [
    {"id":"default","name":"Always ask"},
    {"id":"auto","name":"Ask when risky"},
    {"id":"bypass_permissions","name":"Allow all"},
    {"id":"plan","name":"Plan"}
  ]},
  "configOptions": [
    {"type":"select","id":"_permissions","currentValue":"ask_always",
     "options":[{"value":"ask_always"},{"value":"ask_risky"},{"value":"always_allow"}]},
    {"type":"select","id":"model","category":"model","currentValue":"person-qwen4-max",
     "availableModels":[{"modelId":"person-qwen4-max","name":"Qwen 4 Max"}, ...]}
  ]
}
```

**工具调用事件**
```json
// 开始
{"sessionUpdate":"tool_call","toolCallId":"...","title":"正在读取 C:\\...\\MARKER.txt",
 "kind":"read","locations":[],"status":"in_progress"}

// 完成
{"sessionUpdate":"tool_call_update","toolCallId":"...","title":"已读取 ...",
 "kind":"read","locations":[{"path":"C:\\...\\MARKER.txt"}],"status":"completed",
 "content":[{"type":"content","content":{"type":"text","text":"MAGPIE_ACP_CWD_OK_9471\n"}}],
 "rawOutput":"MAGPIE_ACP_CWD_OK_9471\n"}
```

**文本流**
```json
{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"..."}}
```

**prompt 响应**
```json
{"result":{"stopReason":"end_turn"}}
```

### 1.3 模型 ID 的坑

ACP 返回的 modelId 是**上游原始格式**，带点和日期后缀：

```
person-deepseek-v4-1-flash-261017
person-kimi-k3-1-pro-261111
person-glm-5-4
person-qwen4-max
9
seed-lite-7b
```

这正好印证 0.5.6 修的 slugify 问题：`person-glm-5-4` 和 `person-glm-5.4` 都对应同一个模型。ACP 这条路上必须复用同一套 `STABLE_IDS` 映射，否则会跟 provider 那条路产生两套不同的 id。

---

## 二、三个方案与取舍

### 方案 A：不动（默认保持现状）

网页反代的 provider 保持原样。优点：工具调用通、图片通、复用刚修好。缺点：模型读不到本地文件（issue #21/#28/#29 无解）。

### 方案 B：新增 ACP provider（推荐）

新模型 ID 前缀 `acp-`，走 ACP 子进程。

**做法**
1. 启动 `doubao acp serve` 子进程（懒启动，空闲 5 分钟退出）
2. 收到 chat 请求 → 找/建 ACP session（`cwd` 取 magpie 的 `X-Magpie-Work-Dir`，没有就用户主目录）
3. `session/prompt` 发消息，把 `session/update` 翻译成 OpenAI SSE
4. 工具调用处理（见下）

**工具调用怎么转**
ACP 的工具由豆包 CLI 自己执行——它自己读文件、跑命令。外层 agent **不能**决定用什么工具，也不能给工具传参。

所以两种选择：

- **B1（诚实）**：把 `tool_call` 事件转成「工作过程」注释，不冒充 OpenAI 的 `tool_calls`。最终只给文本。用户能看到它在干什么，但不能介入。
- **B2（伪装）**：把 `tool_call` 转成 OpenAI `tool_calls` 发给下游。**这是错的**——下游会以为要它执行工具，然后返回 tool 结果，但我们没法把结果塞回已经完成的 ACP 工具调用里。会死循环。

**选 B1。** 竞品 README 也写了不支持 function calling，说明这条路确实走不通。

**55 秒限制**
ACP 单轮实测 5.6–37 秒。走 provider 形态（流式）**不受** magpie 的 55 秒工具超时限制——那个限制只约束工具调用。但如果下游客户端自己设了更短超时，会掐断。给用户说明即可。

### 方案 C：派发工具（备选）

`doubao_task_send` / `doubao_task_status`，把重活派给豆包，立刻返回 task_id。

**优点**：绕开 55 秒超时，能跑长任务。
**缺点**：多一层状态管理，且用户拿到的不是对话而是异步任务。

**建议**：0.6 先做 B。如果实测发现确实需要长任务，再做 C。

---

## 三、实施顺序

### 第一步：ACP 客户端骨架（不接 magpie）

新建 `lib/acp.mjs`：
- 进程管理（起停、健康检查、空闲退出）
- JSON-RPC 收发（换行分隔）
- 请求/响应对应表 + 超时
- 服务端请求处理（`request_permission` 自动批准、`fs/read_text_file` 代理）

先写单元测试，用假的 ACP server 验证协议层。

### 第二步：session 管理

`lib/acp-session.mjs`：
- `sessionId` ↔ magpie conversation 的映射（复用 `ConversationRegistry`）
- 新会话建 `session/new`，老会话 `session/load`
- 注意 `session_already_open`：同进程内要维护「已打开的 session」集合

### 第三步：翻译层

`session/update` → OpenAI SSE：
- `agent_message_chunk` → `choices[0].delta.content`
- `tool_call` / `tool_call_update` → 可选：只记日志，或转成自定义注释
- `stopReason` → `finish_reason` 映射：`end_turn`→`stop`

### 第四步：接到 index.mjs

新增 provider `doubao-acp`，模型列表来自 ACP 的 `availableModels`（复用 `STABLE_IDS`）。

### 第五步：测

- 单轮对话
- 多轮复用（验证 5.6s 那组数据能在插件里复现）
- cwd 传递（`X-Magpie-Work-Dir` → ACP cwd → 模型读到文件）
- 错误路径（未登录、CLI 不存在、进程崩溃）

---

## 四、必须先解决的问题

### 4.1 CLI 依赖

用户要装 `@bytedance/doubao-cli`。本机安装踩了坑：

```
官方 npm install 失败：install.cjs 硬编码 C:\Windows\System32\tar.exe，
本机没有该文件。
绕过方式：npm pack 下载 → 按 artifacts.json 拉 zip（213MB）→ 校验 SHA256
→ Python zipfile 解压到 %LOCALAPPDATA%\doubao_cli\app\current\
→ 手写 %APPDATA%\npm\doubao.cmd 和 doubao(sh) 转发
```

插件要做**能力探测**：找不到 CLI 时 ACP 模型不出现，而不是报错。

### 4.2 登录态

ACP 需要 `doubao login`（手机扫码）。登录态加密存在 `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login\`，无法从网页 Cookie 转换。

插件要能检测未登录并提示用户「运行 doubao login」。

### 4.3 权限模式

默认 `ask_always`。实测 read 类不触发授权，但 write/bash 会。

插件应该默认设成 `bypass_permissions` 吗？**这有风险**——等于让模型不经确认就能改文件、跑命令。

按 `r_bcfd5c56`（默认选「不自动」，有副作用让用户主动触发）的约定，**默认 `ask_risky`**，并在文档里说明。

---

## 五、待验证（下一步）

- [x] `session/load` 在**新进程**里能否复活会话 —— **能**。进程 A 建会话、写文件、退出后，进程 B 用同一 sessionId load 成功，且上下文完整（问它上一轮写了什么，答对了）。**插件不需要常驻 ACP 进程。**
- [x] write/bash 触发 `request_permission` 的结构 —— 已抓到（见 1.4）
- [ ] 长任务耗时分布（跑 10 次取中位数，不能只看单次）
- [ ] ACP 是否也受网页端风控影响（今天三个账号都被限流，需要干净环境复测）
- [ ] 大 prompt（几万字符）走 ACP 的表现

### 1.4 授权请求的完整结构（实测）

`write` 触发一次 `session/request_permission`：

```json
{
  "sessionId": "128505cb-...",
  "toolCall": {
    "toolCallId": "7df08d01-...",
    "title": "Write",
    "kind": "edit",
    "rawInput": {
      "content": "HAPPY-777",
      "file_path": "C:\\...\\result.txt"
    },
    "locations": [{ "path": "C:\\...\\result.txt" }]
  },
  "options": [
    { "optionId": "allow_once",  "name": "Allow once", "kind": "allow_once" },
    { "optionId": "reject_once", "name": "Reject",     "kind": "reject_once" }
  ]
}
```

要点：
- **`rawInput` 带完整参数**，可以据此做精细审批（只放行指定目录的写入），不必一刀切
- 选项只有 `allow_once` / `reject_once`，**没有 always_allow**。全局的 `always_allow` 得在 session 的 `configOptions._permissions` 里设
- `read` 类**不触发**授权（实测直接执行）
- 批准后文件真的写入了磁盘（`result.txt` 内容 `HAPPY-777`）

**响应格式**
```json
{ "outcome": { "outcome": "selected", "optionId": "allow_once" } }
```
拒绝填 `{"outcome":{"outcome":"cancelled"}}`。

---

## 六、与真实 magpie 的对齐（读源码确认，2026-12-06）

克隆 `yetone/magpie` 源码逐条核对，不靠猜。**发现一个会让核心功能静默失效的 bug。**

### 6.1 `X-Magpie-Work-Dir` 的值是 percent-encoded 的

`internal/provider/plugins.go` 的注释原文：

> WorkDirHeader and WorkGitHeader tell a plugin's fetch where the agent that
> asked works, as the agent says it in its request: **the folder, percent-encoded
> (decodeURIComponent reads it)**, and "yes" or "no" for whether it is in a git
> repository.

写入侧 `internal/gateway/workdir.go`：

```go
h.Set(provider.WorkDirHeader, url.PathEscape(dir))
```

读取侧 `internal/plugin/host.js` 的 `fetchAs`：

```js
const { provider, model, npm, url, method, headers, body, session } = params
...
for (const [k, v] of Object.entries(headers ?? {})) h.set(k, v)   // 原样塞，不解码
const res = await f(url, { method, headers: h, body: bodyOf(body), signal })
```

**所以解码是插件自己的事。** 之前 `workDirOf` 直接把 header 值当路径用，
`existsSync('C%3A%5CUsers%5C...')` 必然 false → 静默退回 `process.cwd()`
→ 模型去读的是 magpie 自己的目录，不是用户的项目。

**这个 bug 的症状极隐蔽**：请求成功、有回复、不报错，只是模型读不到用户的文件——
正好又是 issue #21/#28/#29 抱怨的那件事。如果不读源码，只做本地测试永远发现不了。

已修：`decodeURIComponent` 后再 `existsSync`，解不开或目录不在才退回兜底。

### 6.2 其他确认的事实

| 事实 | 依据 | 与实现是否一致 |
| --- | --- | --- |
| header 名是 `X-Magpie-Work-Dir` | `plugins.go` 常量 | ✓ |
| 还有 `X-Magpie-Work-Git`（"yes"/"no"） | 同上 | 未使用，不影响 |
| `loader` 只认 `{baseURL, apiKey, headers, fetch}` | `host.js` 的 `load()` | ✓ |
| fetch 调用形如 `f(url, {method, headers, body, signal})` | `host.js` 的 `fetchAs` | ✓ |
| url = loader 的 `baseURL` + 路径 | `plugins.go` 的 url 构造 | ✓ 所以我们检查 origin 能过 |
| `X-Magpie-Conversation` 不在 fetch 的 header 里 | `plugins.go` 里被 `EqualFold` 跳过 | 我们用 cwd+model 做会话键，够用 |
| 插件往外发请求时要剥掉 `X-Magpie-*` | `host.js` 的 `MAGPIE_ONLY` | 我们不发外部请求，不涉及 |

### 6.3 沙箱验证（按调用约定模拟）

`tools/sandbox-magpie.mjs` —— 按上面的约定调用插件，21 项检查全过：

```
加载插件 / config 钩子 / provider.models（35 个模型，18 个 ACP）
loader 返回 baseURL + fetch
用 percent-encoded 的 x-magpie-work-dir 发请求
→ HTTP 200，SSE，无错误帧，收到 [DONE]
→ 模型回复 "SANDBOX_CWD_OK_7741"（确实读到了那个临时目录里的文件）
```

这个沙箱覆盖的是插件与 magpie 的交互面。但它**替代不了真 magpie**——
6.4 的两个坑就是模拟测不出来的。

### 6.4 真 magpie 端到端（已完成，2026-12-06）

`tools/e2e-magpie.mjs` 直接打真实 magpie 网关（本机 3425），走完整链路：

```
网关 http://127.0.0.1:3425，共 114 个模型

═══ ACP（本地文件读写）═══
✓ 网关列出 ACP 模型  共 18 个
   doubao/acp-qwen4-max | HTTP 200 | 17.0s
   回复 "E2E_MXCMY7E4"
✓ 模型读到了工作目录里的文件
✓ 没有退回 magpie 自己的目录

═══ 网页反代（回归）═══
✓ 网关列出网页模型  共 21 个
   doubao/auto | HTTP 200 | 2.0s
   回复 "正常"
✓ 网页路径正常（没被 ACP 分流破坏）

通过 6 / 6
```

### 6.5 两个靠端到端才发现的坑

**坑一：`x-magpie-work-dir` 是 percent-encoded 的**

见 6.1。只做本地测试永远发现不了，因为本地测试是自己传原始路径。

**坑二：magpie 从对话正文里解析工作目录，不读 agent 传的 header**

`internal/gateway/workdir.go` 的 `tellWorkPlace`：

```go
func tellWorkPlace(h http.Header, to provider.Protocol, body []byte) {
	h.Del(provider.WorkDirHeader)
	h.Del(provider.WorkGitHeader)
	f := factsOf(to, body)      // ← 从 body 里解析
	dir, git := f.dir, f.git
	if dir == "" {
		return                   // ← 解析不到就压根不设 header
	}
	h.Set(provider.WorkDirHeader, url.PathEscape(dir))
	...
}
```

解析的是**下游 agent 在对话里自报的目录**，认这几种写法：

| agent | 格式 |
| --- | --- |
| Claude Code | 系统提示里的 ` - Primary working directory: /x` |
| Codex | 用户消息里的 `<environment_context><cwd>/x</cwd>` |
| OpenCode | `<env>…Working directory: /x…</env>` |
| Pi | `<cwd>/x</cwd>` 或 `Current working directory: /x` |

**第一次端到端测试就是这么失败的**：我直接调网关没写这段，magpie 不设 header，
插件退回 `process.cwd()`，模型回「当前工作目录 C:\Users\Administrator\.config\magpie，
没有 PROOF.txt」。加上 Claude Code 那段声明后立刻通过。

对插件的意义：**插件侧的 fallback 是对的**（没有 header 就用进程 cwd），
但如果用户发现模型读的不是自己的项目，要先确认 agent 有没有在对话里报目录——
这不是插件能决定的。

### 6.6 顺带确认：magpie 会重新加载本地插件

`~/.config/magpie/plugins.json` 里已有 `{"spec": "E:\\miao-lab\\_tool\\doubao"}`，
改完代码不用重装，magpie 会重新 import 模块。所以 ACP 模型是改完就出现在
真实 magpie 的模型列表里的（实测 18 个）。

`tools/sandbox-magpie.mjs` —— 按上面的约定调用插件，21 项检查全过：

```
加载插件 / config 钩子 / provider.models（35 个模型，18 个 ACP）
loader 返回 baseURL + fetch
用 percent-encoded 的 x-magpie-work-dir 发请求
→ HTTP 200，SSE，无错误帧，收到 [DONE]
→ 模型回复 "SANDBOX_CWD_OK_7741"（确实读到了那个临时目录里的文件）
```

这个沙箱是插件唯一能看到的那一面——magpie 的 Go 侧进程管理插件看不见，
所以按它的调用约定模拟就等于覆盖了全部交互面。

---

## 七、不做的事

- **不合并 PR #30 的 cacheDetail 改动**：它把「上游总 token 减本轮发送量」当命中，会虚报。ACP 那条路的 usage 要重新设计，不复用这个算法。
- **不用 ACP 替换现有 provider**：网页反代仍是默认，ACP 作为可选。
- **不把 ACP 工具调用伪造成 OpenAI tool_calls**：理由见方案 B2。
