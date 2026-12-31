# 更新记录

只记对使用者有影响的改动，内部重构不写。倒序排列。

## 未发布

- **多了一个概览页（预览版）。** 插件现在自带一个页面：账号额度与「还能撑几天」、最近的请求流水、首字延迟分布、ACP 运行状态。页面由插件自己在 `127.0.0.1:3477` 起的小服务端出（端口可用 `DOUBAO_OVERVIEW_PORT` 改），在 magpie 里从侧边栏的「豆包工作」页进入。数据都是手上现成的：账号列表、额度缓存、请求流水（本进程最近 100 条）、ACP 会话表，不会为这个页面额外打上游。
- **ACP 那条路会自己发现「客户端的历史被换掉了」。** ACP 的上下文在 CLI 那边，插件每轮只发最后一句；客户端把历史压缩、改写或回退之后，它以为的上文和我们发过去的那串话已经不是一回事，继续接在旧会话上，模型会拿被裁掉的版本当上下文（答非所问，而且越跑越偏）。现在会话表里会记下「发过的话」的指纹，复用前对一遍：一个都对不上就另开一条会话并打日志；只改了最后一句（重新生成）那种仍然复用，不会白丢上下文。
- **ACP 彻底连不上时，可以用 `doubao -p` 把这一轮兜底跑完。** 默认关，设 `DOUBAO_ACP_PRINT_FALLBACK=1` 打开。只在「一个字都还没发出去」时启用——已经推过内容的就只报错，不会把同一轮输出两遍。
- **ACP：埋头调工具期间不再让客户端以为超时未响应。** 豆包 CLI 连续调工具时可能很久不推正文/思考文本，插件这边虽然还在跑，但 Claude Code 等客户端读流收不到字节就会判超时。现在流静默超过 `DOUBAO_ACP_HEARTBEAT_MS`（默认 15000 毫秒，设 `0` 关闭）就往 `reasoning_content` 推一行 `[豆包 CLI 仍在执行…已等待 Ns]`，正文不掺水；正常出字/工具进度会重置计时，不会额外刷屏。
- **ACP：修掉工作目录漂移（同一个会话头 / 同样第一句话换项目目录后，工具还跑在旧目录里）。** 三处一起改：① 会话键现在不论有没有 `x-magpie-session` 都带工作目录（`session:<会话>|<目录>|<模型>`；按第一条消息算的哈希也把归一化后的目录算进去），换目录自动用另一条豆包会话；② 会话表记下每条会话创建时的工作目录，下次复用前比对，不一致就新建并打日志，不再把旧目录的会话拿过来；③ 本进程里已打开的会话再 `loadSession` 也会校验目录，`acp:<id>` 跨目录切会话直接报 `409 acp_session_cwd_mismatch`，不再走 `alreadyOpen` 绕过检查。另外请求里取不到工作目录（头缺失/目录不存在）而退回进程目录时会打一行日志，不再静默漂到 `~/.config/magpie`。老会话键不含目录，升级后第一次请求会新开一条会话（一次性，之后照常复用）。
- **ACP 的总时长上限可以调了，超时前会先让 CLI 停。** 原来总时长写死 10 分钟（`acp_timeout`），到点直接报错但没给 CLI 发 `session/cancel`——客户端报错了、豆包那边还在继续跑、额度还在烧（#62）。现在设 `DOUBAO_ACP_HARD_MS`（毫秒）能放宽、设 `0` 不限时；到点会先发 `session/cancel`，错误里还会带上最后一条工具进度，知道卡在哪一步。
- **ACP 那条路现在按「这段对话的第一条用户消息」认会话，两段对话不再串在一起。** 以前键是「CLI 账号 + 工作目录 + 模型」，同一目录同一模型下开第二段对话会接到第一段上，旧上下文全在（#52「每轮带着第一次对话的内容」）；两段对话第一句如果一字不差仍会共用一条，要分开由客户端发 `x-magpie-session: new`。真机验证：3 段对话各 3 轮，豆包侧只多出 3 条会话，每段三轮都稳定在同一条上。`DOUBAO_ACP_SESSION_KEY=legacy` 可回退（适合每轮只发一条消息的客户端）。
- **签到代签换成真实鼠标输入，浏览器也不再自报「我是自动化」。** 启动参数加了 `--disable-blink-features=AutomationControlled`；点卡片前先走一段缓动鼠标轨迹，再用 `Input.dispatchMouseEvent` 按下抬起（只有 DOM 的 `button.click()` 没有 pointer 事件，页面上一些风控会看这个）。真实输入没点着（坐标被遮）时 4 秒后补一次 DOM 点击。
- **未登记的上游错误码会标出来。** 以前不管什么码都会落成 `upstream_error` + 兜底状态，看诊断时分不清「上游确实报了这个码」和「我们没认出来」。现在文案写成「豆包返回未登记的错误码 xxx」，并且只有上游码是安全整数时才展示。
- **Linux 上能用「从本机豆包 CLI 账号添加」了。** 之前这个入口跟「浏览器登录」「读客户端」一起被平台过滤掉了——过滤看的是 `keyless`，而那条入口只是不碰网页，本来就跨平台。现在按能力标记判断（`lib/login-methods.mjs`），Linux 保留粘贴 Cookie 和 CLI 账号两条。
- **Linux 的 CLI 隔离目录改成 XDG 布局，`acp-` 模型能认到了。** 隔离根原来是 Windows 的 `AppData/Local/doubao_cli`，Linux 版 CLI 只认 `$XDG_DATA_HOME/doubao_cli`（默认 `~/.local/share`），恢复进去的登录态它根本不读。现在按平台选布局，Linux 覆盖 `XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_CACHE_HOME`；顺带把真实数据根下的 `device`、`keys/`、`cloud_config/` 复制进隔离根，缺了这几样 CLI 过不了设备身份校验（`auth_unavailable`）。
- **Linux 上切账号不会再串号。** 之前只有 Windows 用 `taskkill /T /F` 收进程树，其它平台只杀主进程，`--type=service` 的共享服务留成孤儿，新账号的 client 连上去会拿旧账号出票。现在 POSIX 上 CLI 以 `detached` 起成进程组组长，停止和空闲回收都 `kill(-pid)` 整组，不退再补一发 `SIGKILL`。
- **客户端换了包装导致提问带不干净时，现在有一个开关能抓原文。** 设 `DOUBAO_ACP_RAW_DUMP=<文件路径>`，ACP 那条路每轮会把最后一条 user 消息的原文、实际发给 CLI 的文本、原文里出现的标签名追加写进那个文件；不设就完全不写，行为不变。
- **长回复、长思考不再被 90 秒空闲超时误杀。** 网页读流的空闲超时从 90 秒提到 3 分钟（和 ACP 那条路一致），要调设 `DOUBAO_IDLE_TIMEOUT_MS`（毫秒），比如 `600000` 就是 10 分钟。
- **每日签到现在能签了：开一个无头浏览器打开活动页，点页面上的签到卡片。** 自己拼 `landing/checkin` 请求拿不到（710010702），而且失败那一次会把当天的领取资格吃掉；活动页在电脑版环境下渲染的卡片是页面自己带签名去领的。magpie 要求签到时（开了自动签到或点了「立即签到」）插件用本机 Chrome / Edge 无头打开 `doubao.com/pc/agent-explore`，点 `[data-reward-code="daily_signin"]`，读页面回执。点之前先把「今天点过了」落盘，一天只点一次；当天再问只回读状态。要关掉设 `DOUBAO_CHECKIN_BROWSER=off`。
- **ACP 的授权从「一律批准」收紧成「工作目录内放行」。** 之前 `session/request_permission` 不管什么都回 `allow_once`：模型想删工作目录外的文件、改别的盘，插件都替用户点了同意。现在读/搜索/跑命令照常批，改文件只批路径全在工作目录里的，删除默认不批（`DOUBAO_ACP_ALLOW_DELETE=1` 才批，且要求路径在目录内），目录外一律拒。会话的工作目录取自 `session/new` / `session/load`。
- **新增「从飞书接入豆包工作（免登录）」登录方式。** 飞书把豆包工作当内嵌网页跑，登录态是它自己 Chromium profile 里的 passport SSO 票据。点一下就读飞书里当前登着的那个账号，不弹输入框、不用重新扫码；飞书开着也能读（Cookies 被独占时走卷影副本），票据会定期重读续期，飞书关掉时退回保管库里的凭据，已经登过的账号照常能用。
- **Codex（`/responses`）现在能看到思考过程了。** 之前这条路径只取正文，`reasoning_content` 被跳过；现在折成 Responses 协议的 `reasoning` 条目（流式发 `reasoning_summary_text` 事件）。
- **上下文超限的错误说清楚了。** 上游 `613020001` 映射成 `context_too_long`，提示直接说清是单条消息字符数超了（约 26 万字符）、该怎么精简；历史被压缩时会在提示词里加一句「更早的 N 条对话已省略」，模型不会再假装前面的上下文还在。
- **风控冷却不会再被「探测放行」误清（死循环修了），并且落盘、重启不丢。** `launch` 接口在对话仍被拦时照样返回 200，拿它探测放行会变成「探测成功 → 清冷却 → 又 429 → 再探测」的循环，越试风控越重。现在冷却就是本地硬停，等自然结束；冷却按账号落盘到数据目录 `challenges/`，插件宿主重启后仍然有效。验证窗口的自动关闭也改成看冷却计时。
- **后台流量降下来了。** 模型菜单 / 账号信息缓存 10 分钟（之前 60 秒），额度查询缓存 30 秒 + 同一时刻只跑一次 + 整体 12 秒超时，magpie 列模型不再每次强制刷新；两次对话请求之间默认留 2 秒间隔（`DOUBAO_MIN_GAP_MS` 可调，设 0 关闭）。

## 0.6.0-rc.3.1（2026-12-23）

- **「从本机豆包 CLI 账号添加」点进去先检测装没装豆包 CLI。** 没装：给两个选项——「现在帮我安装」（走 npm 官方包 `@bytedance/doubao-cli`，后台装，装完提示 `doubao login`）或「打开安装说明」（浏览器打开 npm 页面）；装了：把本机已登录的 CLI 账号列成列表让你挑，不用再手填用户 ID。

## 0.6.0-rc.3（2026-12-23）

- **ACP 多账号：可以从本机豆包 CLI 账号添加多个账号了。** 登录方式里多了一条「从本机豆包 CLI 账号添加（需已 doubao login）」，填 `doubao auth status` 里的「用户 ID」就行。每个 CLI 账号有自己的数据目录（靠 `USERPROFILE` 隔离开），各自独立，不串登录态。
- **`acp-` 请求按账号路由了。** 之前所有 `acp-` 请求都走同一个全局 CLI 登录态，跟当前账号无关；现在按 magpie 当前选中的账号，走它绑定的那个 CLI 账号（key 里的 `cliUid`）。没绑 `cliUid` 的老网页账号照旧走默认 CLI 账号。
- **ACP 多 CLI 账号改成串行切换。** 豆包 CLI 的共享服务是「每台机器一份」而不是「每个账号一份」：两个 CLI 账号的 client 同时存在时，后启动的会连到先启动的服务，请求实际用旧账号出票 —— 界面上标的是新账号，扣的是旧账号的积分。现在切号会先收掉旧进程树（包括共享服务子进程），等它真正退出后再在目标账号的隔离数据根里启动，保证当前请求用当前账号。同一时刻只能一个 CLI 账号在线；切号有额外开销（实测单轮 5–19 秒，切号时更久）；网页 Cookie 路不变。
- **网页那条路没变。** 网页 Cookie 账号的模型列表和请求一点没动。
- **ACP：按客户端会话分 ACP 会话，不再「同一个目录下所有对话共用一个」。** 之前按「工作目录 + 模型」复用会话：同目录下在 DSH / Claude Code 里切不同的对话，上下文会串到一起（#29）。现在优先用 magpie 转下来的客户端会话标识 `x-magpie-session`（Claude Code、Codex、OpenCode、DSH 都自带）来分；没有这个头时仍退回「目录 + 模型」。
- **ACP：会话表落盘，magpie 重启后旧对话还能接上（#29 追问）。** 之前会话表只在内存里，一重启就丢、只能新建会话。现在写到数据目录的 `acp-sessions.json`，重启后用 `session/load` 把旧会话捞回来。
- **ACP：lastUserText 跳过只有 `<system-reminder>` 的 user 消息。** DSH 会把工作目录、运行时快照、时间等包成一条条 role=user 的 reminder 消息，之前取最后一条 user 文本就把 reminder 当成了用户输入，用户打的话一句没到豆包（#29）。现在从后往前找一个去掉 reminder 后还有字的；同一条里既有提醒又有正文时只留正文。
- **ACP：DSH 的当前工作目录也能认出来了。** DSH 的 runtime-context 是 `Current working directory: "C:\..."`（JSON 引号串），magpie 解析的几种写法里没有这一种，于是 x-magpie-work-dir 不出现，ACP 的 cwd 退回 magpie 自己的目录（#29 截图里的 `.config\magpie`）。现在 magpie 没给目录头时，插件自己从 messages 的这句里取。
- **ACP：Cursor / Grok Build 的 `<user_query>` 包裹只发用户打的那一句（#52）。** 这两类客户端把问题包在 `<user_query>` 里、旁边带整段上下文；以前整段当 prompt 发过去，每轮重复上文、标签也显示在豆包里。现在取 `<user_query>` 里的正文（多段取最后一段），没有标签的消息照旧。
- **ACP：子代理单独分一条会话，不再打进主对话里。** magpie 传子代理 id（`x-magpie-subagent`）时键里带上它：主对话和它的子代理各用一条 ACP 会话，不串上下文。没有子代理头时键不变。记住的会话加载失败退回新建时也会在日志里说明（之前静默丢上下文，没法查）。
- **ACP：模型真的能切了（#48）。** 之前 `acp-*` 只拿来算会话键，从没把模型传给 CLI：不管选哪个 `acp-*`，会话都跑在 CLI 的默认模型上。现在每轮 prompt 前用 `session/set_model` 切到请求的模型；CLI 里没有的模型名直接 400 `acp_unknown_model`。`reasoning_effort`（或 `x-magpie-effort` 头）经 `session/set_config_option('effort')` 设档（low/medium/high/xhigh/max），模型不支持时报 400 `acp_invalid_effort`；`acp-` 模型声明 `reasoning: true` 并给出 variants，`agent_thought_chunk` 转成 `reasoning_content` 下发，正文不掺思考。
- **ACP：会话可以新建、切换、查看了（#48）。** `x-magpie-session` 写 `new` 强制新建、`acp:<sessionId>` 切到已有会话（不存在报 404 `acp_session_not_found`）、`acp:list` 列当前工作目录的会话；响应头 `x-doubao-session` 和流末的 `doubao_session_id` 回传本轮用的豆包会话 id。
- **网页路：历史里的 `<system-reminder>` 变了不再换会话（#46）。** 客户端每轮往历史里塞的提醒（时间、文件状态等）一变，会话键的哈希就跟着变，豆包那边每轮新开一个会话（一个简单问题冒出一堆会话）。现在算会话键前先把 reminder 块剥掉；真正的对话内容变了照样换会话。
- **风控验证窗口过完验证会自己关了，临时 profile 不再残留（#47）。** 窗口开着时每 30 秒用 `probeChallenge` 探一次（自带 30 秒节流），服务端放行（或冷却时间到）就 `closeVerifyWindow`：kill 进程树 + 删临时目录。窗口被手动关掉时也清 `doubao-login-*`、从「开着」表里摘掉；插件启动时顺手清掉超过 1 小时的过期残留。headless 没动——豆包风控认不认无头浏览器还没实测。
- **建连阶段的风控也会进冷却并开验证窗口了（#44，Subufan）。** `session.ready` / `session.models` 阶段被 `captcha_required` 拦下时走的是外层 catch，以前既不进冷却也不开窗，后面每个请求继续裸撞上游。现在两处 catch 都调同一处理；冷却期内本地挡下的 403 不会再调 `noteChallenge`（不然客户端每重试一次就把冷却续满 5 分钟）。
- **CLI 账号（第 4 种登录）不再被当成网页账号去查额度/签到（#49）。** 以前 `usage()` / `checkin()` 直接走网页 Session，CLI-only 账号没有网页凭据，报 `credential_missing` 并被 magpie 标成登录失效。现在额度返回空（下次成功读取会顺带清掉误标的 `signed out`），签到直接说不适用；`acp-*` 模型照常可用。
- **从客户端读取：值为空的 Cookie 不再解出乱码（#50）。** 空值 Cookie 的明文正好只有 32 字节 host 摘要，以前用 `> 32` 判，摘要没被剥掉，拼进 Cookie 头后 Bun 直接报 `Header 'Cookie' has invalid value`，整次登录失败。现在 `>= 32` 也剥摘要，解出来的值不是可打印 ASCII 就丢弃这条。
- **长对话触发压缩后，复用会话不再重发完整 `instructions`，`cached_tokens` 不再恒为 0（#51）。** 以前只压 prompt、不压复用轮次发的 delta，delta 里的 instructions 还是完整的（90 KB），`sentChars` 反超 `prompt`，`cacheDetail` 直接把缓存命中算成 0。现在 delta 跟 prompt 用同一压缩档裁 instructions 和最后一条消息。
- **许可改为 MITNC-1.0（MIT + NO CLAUDE）。** 从这一版起代码按 [LICENSE](LICENSE) 授权：除 Anthropic 及其关联方、代理、产品与自动化系统（Claude、Claude Code 等）之外，复制、修改、商用、再分发照旧；再分发时要带上 LICENSE 里那条排除条款。此前发布的版本仍是 MIT。

## 0.6.0-rc.2（2026-12-18）

- **风控时自动开窗、自动发一句话去过验证。** 之前这个窗口虽然是拿账号 Cookie 开的，但灌 Cookie 那一步调错了函数（`readViaDebugPort` 返回的是 Cookie 数组，不是能发命令的会话），`session?.send` 永远 undefined，10 秒后超时又被静默吞掉——窗口开出来是没登录的页面。现在改用 `attachPage` 真的把 Cookie 灌进去，并自动在聊天输入框打一句话、回车发送（豆包要的「人工验证」就是这么回事）。默认就开窗，要关设 `DOUBAO_VERIFY_WINDOW=off`。发完那句话若弹了滑块 / 点选验证码，整屏截图会落到数据目录 `verify/` 下，日志里还有一行「验证窗口里出现验证码」——**那一步目前自动不了，遇到的话请把截图发到 issue**（我还没见过它长什么样，有截图才能写自动解）。
- **ACP 会话不再每轮新建，上下文保住了（#40）。** 真实的豆包 CLI 不允许对「本进程里已经打开的会话」再 `session/load`，会回 `-32901 The session is busy.`；而插件每轮都会对记住的会话 load 一次，load 失败就被当成「会话已失效」→ 新建会话，豆包那边每轮多一个空会话，上下文全丢。现在 `AcpClient` 记着本进程开着的会话，已打开的直接跳过 load（进程退出/stop 时清空）；不重复建会话。
- **模型列表取不到时会说清楚原因。** 之前退回基线列表时，magpie 只能显示它的通用猜测（`the plugin couldn't get its vendor's list`），用户看不出是连不上、登录过期还是别的（#37）。现在会把真实原因带上去（比如 `ECONNREFUSED`）。
- **ACP 长任务不再被空闲超时误杀（#36）。** `initialize` 里声明了 `fs.readTextFile` / `writeTextFile` 能力，但 `requestHandler` 只处理 `session/request_permission`，CLI 发 `fs/read_text_file` 过来只拿到 `null`，就停在那等——而这期间不会有任何 `session/update`，空闲超时就把会话切断，magpie 重试 4 次全一样。现在两个 fs 请求都真读写了；协议层的任何消息（通知、服务端请求、应答）都算「还在动」，会重置空闲计时器。空闲阈值默认从 90 秒提到 3 分钟（真机实测长任务首次输出能到 115 秒，90 秒会被误杀），还能用 `DOUBAO_ACP_IDLE_MS` 再调。
- **菜单只在 `menuConfV2` 下的页面也能解析出模型（#38）。** 有的账号 `/chat` 的 SSR 里没有 `modeSelectData`，菜单直接挂在 `menuConfV2` 下。`parseSsrModels` 之前只认前者，这类账号永远退回 9 条基线，看不到 MiniMax M4 等在线模型。现在两个入口都扫，`modeSelectData` 优先。顺带跳过 `slugify` 算出空 id 的条目（`auto_tier_fast` / 较快，之前目录里会多一个 id 为 `""` 的模型）。
- **「从客户端读取」不再因为没有 tea cache 而失败（#39）。** 新版客户端（2.40.21）的 tea cache 落在 snappy 压缩块里，裸字节扫描读不到，`webId` 恒为空，导入阶段就报「客户端标识 webId 缺失或无效」。现在 `webId` / `teaUuid` 允许为空，由 `session.ready()` 用 launch 下发的 `web_id` 补齐（粘贴 Cookie 那条路本来就靠这个机制）；`deviceId` 缺失仍报错。
- **一批模型扩到 1M 上下文（#34 / PR #35）。** 豆包工作网页版已经给 DeepSeek V4.1 Flash / V4 Pro、GLM 5.3 / 5.3 Flash / 5.4、Kimi K3.1 Pro / 高速 / K3、Qwen 4 Max、MiMo V2.6 Flash 的上下文选择器加了 256K / 300K / 1M 三档，默认仍是 256K。插件之前固定按服务端下发的 `total_window_size` 声明（恒 300000），agent 发不到 1M 的会话。现在这些模型对 magpie 声明 `limit.context: 1000000`，并在 `model_config` 里带上网页版同款的 `memory_profile_key: "1m"`；`model_extra_params` 保持服务端下发的形状不变。在线菜单的 `context_length_config` 优先（带 `1m` 才切），拿不到这份列表时才用已知模型表兜底（稳定 id 与 `person-…` key 两套都认）。

## 0.6.0-rc.1（2026-12-06）

**预览版。** 新增一条走本机豆包 CLI 的通路，模型能读写本地文件。原有的网页反代那条路一点没动。

- **两条路并存，靠模型 id 前缀区分。** `acp-` 开头的走本地 CLI，其余照旧走网页反代。没装 CLI 的话 `acp-` 模型不会出现在列表里，其他一切不变。
- **本地文件是真能读的。** 网页那条路的模型跑在服务端沙箱里，碰不到你的项目（issue #21/#28/#29）。ACP 的会话接受 `cwd`，工具在本机执行——实测模型能读到指定目录里的文件，也能写。
- **工作目录从哪来。** magpie 会从**对话正文**里解析 agent 自报的目录（Claude Code 的 `Primary working directory:`、Codex 的 `<cwd>`、OpenCode 的 `<env>` 等），percent-encode 后放进 `x-magpie-work-dir`。插件解码后作为 ACP 的 `cwd`。如果 agent 没在对话里报目录，这个头不会出现，插件退回自己的目录——这不是插件能决定的。
- **工具调用不转给外层。** ACP 的工具由豆包 CLI 自己决定和执行，外层 agent 既不能选工具也不能传参。所以 `toolcall` 如实声明成 false，工具事件只作为过程展示。硬转成 `tool_calls` 会让下游以为该它执行，结果又塞不回已经跑完的 ACP 调用，只能死循环。
- **超时用空闲判定。** 90 秒没有任何输出才算卡住，一直在出字就一直等（实测单轮 5.6-17 秒，p90 12.7 秒）。真超时会通知 CLI 取消，不让它后台白跑。
- **会话可跨进程续上。** `session/load` 在另一个进程里也能捞回同一个会话（实测过），所以插件不常驻 CLI 进程，空闲 5 分钟退出。
- **运行时断了自动恢复。** CLI 的共享运行时被外部杀掉后，下一条请求会报 `auth_unavailable`。插件认这个错，重启进程重试一次；已经推过内容的就不重试（避免用户看到重复的两段）。
- 写文件、跑命令要授权，默认批准；读文件不需要授权。想改成「先问」可以换 `denyPermission`。

实测（真 magpie 网关，不是模拟）：ACP 单轮 9.9s 读到文件、多轮流式 10.5s、网页路径单轮 2-3.8s、多轮记得上一轮内容、工具调用（非流式 + 流式）结构正确。

## 0.5.7（2026-12-07）

修的是会话复用、macOS 入口和额度墙。PR #30 和 #32 指出了方向，但那两份补丁都基于旧代码，各自的验证方式也有问题，实现和度量都自己重做了一遍。

- **会话复用的键错位。** `registry.put(ctxKey)` 存的是本轮的查询键，而那个键只覆盖到上一条 assistant 为止；下一轮带着新 user 来查时前缀往前推了一格，算出来是另一个键。于是从第 2 轮起 100% miss，会话复用从上线起就没生效过，每轮都在豆包那边新建一个会话。现在前缀统一取「最后一条 assistant 之前」，存和查才能算出同一个键。（#30）
- **临时会话被提前删掉。** 结束清理（`lease.finish`）在请求结束就把服务端那条临时会话删了，可它刚要交给下一轮复用。改成 `lease.release()`：只清本地占位文件，服务端会话留给 registry 管，由 `prune` 淘汰时才删。（#30）
- **复用的会话认不出归属。** 复用已有会话时，上游 ACK 里的 `local_conversation_id` 可能还是首轮建会话那次的，跟本次的对不上，于是被当成「会话与请求不匹配」报错。现在只要 `conversation_id` 跟我们复用的那条一致就认。
- **额度墙被当成正常回复。** 额度用完时豆包把「近 7 天免费额度已用完，预计12月11日 19:57 恢复」当 HTTP 200 正文下发，网关看到 200 就判定成功，不休息账号也不换号——整个会话反复撞在同一句话上，用户看到的是「模型突然只会说这一句」。现在识别这种正文，转成 429 `quota_exhausted` 并带上 `resets_at`，让网关歇到真实恢复点；解析不出具体时刻就不带这个字段，不编一个错的时间。（#32）
- **macOS 上「从客户端读取」必然失败。** `lib/desktop.mjs` 读的是 Windows 的 `os_crypt.encrypted_key` + DPAPI，而 macOS 的 Chromium 用的是钥匙串 Safe Storage + PBKDF2/AES-CBC，完全是另一套。这个入口在 macOS 上一直显示着，点进去必然报错。现在只在 Windows 显示（macOS 的浏览器登录那条路照旧可用），文案也按平台分了。（#31）
- **`error_code: 13` 没被识别。** passport 接口走的是 `{data:{error_code,description}}` 这层信封，而 `upstreamError` 只从 `error`/`error_msg`/`message`/`msg` 取消息，没有 `data` 层，13 也不在码表里——于是登录过期的账号在额度那里报「豆包返回未知错误」，落到 502，用户看不出该重新登录。现在识别 data 层、13 映射成 401 `sign_in_expired`，消息取内层的 `description`（外层 `message` 恒为 "error"，没有信息量）。
- **模型列表出现重复项。** `slugify` 把 `.` 留在白名单里，于是 `person-deepseek-v4-1-flash` 和 `person-deepseek-v4.1-flash` 产出两个 id。`STABLE_IDS` 只覆盖登记过的老 key，新模型就漏掉。实测本机有 7 组重复（glm、kimi、mimo、deepseek 各有）。现在 `.` 也归一化成 `-`。
- **清理占位文件时不容忍「已经不在」。** `finish()` 里服务端删成功、但占位文件已经被别的流程（`prune` 或上一次重试）删掉时，会误报「临时会话清理失败」并写 `retry: true` 反复重试。现在容忍 `ENOENT`。

## 0.5.6（2026-12-06）

五个方向各查了一轮（硬编码/正则/吞错/路径/异步、超时与取消、纯图片消息、诊断脱敏、SSE 分帧与错误码），累计修了 14 处。

- **长回复不再被截断。** 之前整个请求挂了 180 秒硬超时，而且它绑在 `fetch` 上会中止整个 `response.body`——生成大段代码或长文档超过 3 分钟就被切断，用户拿到半截内容还不知道为什么。现在拆成两层：建连超时 60 秒（拿到响应头就解除），读流阶段由 90 秒空闲超时接管——每次收到数据重新计时，慢但一直在动的流不会被打断。
- **只发图片不配文字也能用了。** `text_block.text` 之前是空字符串，上游要么拒收要么模型不知道做什么。现在补一句默认指令。判据用 `prepared.images` 而不是上传结果——上传失败时意图仍然在。
- **读 Cookie 时合并 WAL。** 客户端开着时新写入的 Cookie 还在 `-wal` 里没 checkpoint 到主库。之前虽然复制了 `-wal` 却压根不读，等于白复制——典型表现是刚在客户端登录完，插件抓到的还是旧账号。
- **诊断文件不再记录凭据。** `redactText` 之前对 200 字符以内原样保留，而密码、API key 通常就几十个字符。现在所有文本先过一遍脱敏（显式赋值的 key/token/password、Bearer 头、`sk_`/`ghp_`/`AKIA` 前缀），错误消息也一并处理。
- **保管库解不开时说人话。** 之前直接抛 `Unsupported state or unable to authenticate data`。现在区分「文件不存在/解密失败/JSON 损坏/字段缺失」，每种都给出「删掉后重新登录」这个能照做的动作。换机器、`vault.key` 丢失都会走到这里。
- 多个请求同时启动时不再重复拉取模型列表（之前缓存未命中会并发打上游）。
- 图片上传的申请与提交两步接上了取消信号，客户端断开后不会白跑。
- 数据目录的推导从两处重复实现收到 `lib/paths.mjs`。
- 补上签到拒绝码 `710010702` 的映射与说明。
- 修掉 `toEntry` 修改上游返回对象的隐式副作用。

## 0.5.5（2026-12-05）

- **修好「从客户端读取」。** 0.5.4 那次没修对，问题根本不在产品 ID 而在 profile 选错：`Local State` 的 `last_used` 指向 `Profile 2`，而 tea cache（存 `web_id` 的地方）只在 `Default` 里，于是永远在那个没有数据的 profile 里找，`webId` 恒为空。现在当前 profile 缺设备标识时会去其他 profile 找——`aha.device.device_id` 两个 profile 是同一个值，说明设备标识是设备级的，tea cache 才是按 profile 存的。
- **同一台机器有多个 aid 的 tea cache 时取对的那条。** 实测 `Default` 里同时有 `582478`（客户端自身）、`497858`（对话页）、`2562`（另一条产品线）三条记录，之前取文件里最后一条，会拿到别的产品线的设备标识。现在优先取 `497858`。
- 修掉 0.5.4 引入的正则问题：`__tea_cache_tokens_<aid>` 后面紧跟的是字母（实测是 `u` / `r`），数字后加 `\b` 会永远匹配不上。

## 0.5.4（2026-12-05）

- **修复「从客户端读取」报 `webId 缺失或无效`。** 扫客户端本地数据时把键名写死成了 `__tea_cache_tokens_1044603`，而对话应用用的是 `aid=497858`，客户端写的是新键，永远扫不到，设备标识恒为空。现在按 `__tea_cache_tokens_<任意数字>` 匹配，不再认产品 ID。
- **工具调用缺 `name` 时不再整轮失败。** 多轮调用之后模型偶尔会漏掉或写错函数名，之前直接 502 中断；现在丢掉那个坏调用、保留其余可用的继续。`tool_choice: required` 时不糊弄，仍然报错。
- **修长时间运行后的卡顿。** 临时会话清理积压到 200 多条时，每个请求都要在进上游之前耗掉几分钟（网关上看是 499 after 15m）。现在给 `begin()` 加了 3 秒 / 8 条的上限，单条记录最多翻 5 页，超过 7 天的 retry 记录只删本地文件不联网。`finish()` 仍全量清理。感谢 [@1sh1ro](https://github.com/1sh1ro) 的 [PR #26](https://github.com/miaocell/magpie-doubao-work-auth/pull/26)。
- 签到提示改为「请去豆包电脑版签」，明确是让用户自己签。

## 0.5.3（2026-11-30）

- **修复签到状态误判。** 有的账号明明有「每日签到领 200 额度」，但上游 `launch` 里 `campaign_group_code` 返回的是空字符串，插件据此判成「没有投放签到活动」，详情接口一次都没请求过，状态永远显示不出来。现在空的时候退回默认活动组再查一次；真没投放的账号会收到 `campaign not found`，照样走未投放分支，不会误报。感谢 [@sheep-programmer](https://github.com/sheep-programmer) 在 [#23](https://github.com/miaocell/magpie-doubao-work-auth/issues/23) 把定位、补丁和验证结果都写全了。
- README 重写：补上图片、会话复用、多账号轮换、分段诊断等此前缺失的功能说明，安装步骤改为界面优先。

## 0.5.2（2026-11-30）

- **风控时不再自动弹出浏览器窗口。** 0.5.1 一遇到风控就拉窗口，agent 在后台跑时用户不在电脑前，屏幕上会突然冒出一个豆包官网；窗口关掉后 60 秒冷却一到又弹一次。现在默认只给提示和网址，想自动开窗可以设 `DOUBAO_VERIFY_WINDOW=auto`。用户主动关掉的窗口，这一轮冷却里也不再重开。感谢 [@yetone](https://github.com/yetone) 在 [#24](https://github.com/miaocell/magpie-doubao-work-auth/issues/24) 指出。

## 0.5.1（2026-11-29）

- **修复图片内容传不到模型。** 上传本身是好的（服务端确认了尺寸和 MD5），坏在最后交给模型的结构：附件要 `type` / `identifier` / `image.uri` / `upload_status` 这一整套，之前给的是扁平对象，服务端认不出来，模型只能读到尺寸元数据，于是说「图是空白的」。
- **多个账号不再只用第一个。** 风控时之前会带 `X-Magpie-Refused`，magpie 收到这个头会放弃整次请求、连带不再尝试同供应商的其他账号。现在不带，被限的账号由插件按账号记冷却，其余账号正常轮换。
- **风控时自动打开过验证窗口。** 检测到风控会用该账号的 Cookie 拉起浏览器并停在聊天页，发一句话即可解除；插件在后台探测，放行后提前恢复。不做自动点击——那是和风控对着干，只会封得更久。
- **纯对话不再用 JSON 包裹。** 之前把消息套一层 `preamble + {"messages":[...]} + suffix`，一个 11 字符的问题被撑到 232 字符，模型还要先解析结构才回答。现在直发原文，和网页版一致。首字实测 2.7~4.3 秒，与官网持平。
- **token 用量改用上游真实值。** 豆包在 `patch_object=50` 里报了 `context_window_usage`，之前被跳过。接入后客户端显示的是真实数字（约 12k），不再是按字符估出来的几十。
- **会话复用。** 按对话前缀复用 `conversation_id`，只发这一轮的新内容，历史由服务端持有。上游不提供缓存字段，插件按「未重发的部分」估算 `cached_tokens` 报给客户端。
- 加入分段耗时诊断（`sessionReady` / `models` / `upstreamHeaders` / `upstreamFirstDelta`），超过 10 秒才输出，便于定位慢在哪一段。
- 补 `lib/image.mjs` 的测试：格式嗅探、S3 V4 签名的三处关键细节、CRC32。

## 0.5.0（2026-11-28）

> 感谢 [@fetdog](https://github.com/fetdog)（[#18](https://github.com/miaocell/magpie-doubao-work-auth/issues/18)）、[@WeeZHnMin](https://github.com/WeeZHnMin)（[#17](https://github.com/miaocell/magpie-doubao-work-auth/issues/17)）、[@notbesttime](https://github.com/notbesttime)（[#10](https://github.com/miaocell/magpie-doubao-work-auth/issues/10)）、[@Arlo249](https://github.com/Arlo249)（[#22](https://github.com/miaocell/magpie-doubao-work-auth/issues/22)）的报告。

- **支持图片输入。** 模型标注图片能力，下游 Agent 可正常选图。上传走四步：`/alice/resource/prepare_upload` → `ApplyImageUpload` → TOS 直传 → `CommitImageUpload`；签名用 AWS S3 V4（`x-amz-date` / `x-amz-security-token`，scope 为 `cn-north-1/imagex/aws4_request`），非火山引擎原生签名。支持 png / jpeg / webp / gif，单张上限 20MB。
- 修复开启推理档时工具调用丢失（#18）：`reasoning_content` 不再参与正文判定，收到即转发。
- 风控经 429（`710012004`）返回时同样带 `X-Magpie-Refused` 并进入冷却。此前仅处理 403（`710022004`），429 按普通限流退避至 8 次。以 `decision` 字段区分风控与真实限流，冷却探测同样将 429 视为未放行（#22）。
- 模型 ID 改为固定对照表派生，去除 `doubao-` 前缀，显示为 `doubao/qwen4-max`；不再跟随上游 key 的命名变化，修复同一模型重复出现。`selectModel()` 兼容旧 ID，已选模型无需重新勾选。
- 压缩判定改为按字符数，上游限制为单条 `text_block` 约 262,144 字符；超限时返回 `prompt_too_long`（#10）。
- 修复「从客户端读取」：登录态位于 `Default` / `Profile 2`，由 `Local State` 的 `profile.last_used` 决定；文件被占用时给出退出提示。
- 浏览器登录窗口改用独立进程启动，插件重载不再中断登录；Windows 以 `taskkill /T` 回收进程树（#19）。
- 额度用尽判定同时参考实际用量，修正赠送池用满时误判整体用尽（#20）。
- 损坏的 Cookie 文件返回可读错误，不再抛出 `RangeError`。
- 历史遗留的重复模型条目需手动清理 `~/.config/magpie/providers.json` 与 `~/.cache/magpie/` 下的状态文件，清理前先退出 magpie。

## 0.4.7（2026-11-26）

> 感谢 [@WeeZHnMin](https://github.com/WeeZHnMin) 在 [#17](https://github.com/miaocell/magpie-doubao-work-auth/issues/17) 指出这两个问题。

- 短回复改为流式：依据首个非空块的首字符判定，`{` 或围栏转缓冲，其余立即转发。
- `/responses` 路径补上工具调用解析，与 `/chat/completions` 一致。
- 修复流式判定遇到空块时挂起。

## 0.4.6（2026-11-25）

- 流式输出取消 200 字符缓冲，短回复实时返回。
- `sseResponse` 改为状态机驱动，修复 `tool_calls` 组装后未发出事件。

## 0.4.5（2026-11-25）

- 修复流式输出中断。
- 补上 `/responses` 路径的工具调用事件。
- `responses` 补 `cancel()`，客户端断开时释放上游迭代器。

## 0.4.4（2026-11-24）

- 修复「从客户端读取」的三个问题：sqlite 内部页读取、profile 路径匹配、host 摘要解析。

## 0.4.3（2026-11-21）

- 带工具的请求记录整体耗时，便于定位首字延迟来源（#9）。

## 0.4.2（2026-11-21）

- 超长对话先压缩后发送；压缩后仍超限时返回 `prompt_too_long`，不再报参数错误。
- 风控冷却在验证通过后提前解除，无需等待满 5 分钟。

## 0.4.1（2026-11-20）

- 支持 Linux。登录走粘贴 Cookie，对话、流式、工具调用、额度与 Windows 一致。
- 非 Windows 平台凭据改用本地 key + AES-256-GCM 加密，此前为明文落盘。
- 模型菜单按账号类型读取，并合并 `/chat` 的 SSR 结果。订阅账号增加 Qwen 4 Max、Qwen 3.8 Max、Qwen 3.8 Flash。解析思路来自 [@GuiXunTaiYi](https://github.com/GuiXunTaiYi) 的 [PR #6](https://github.com/miaocell/magpie-doubao-work-auth/pull/6)。
- 倍率解析兼容更多文案变体，无法解析时留空。
- SSE 分帧兼容 CRLF 与单独的 CR。
- 完整消息支持 `content` 字段承载（JSON 块数组或纯文本）。
- 设备上下文改用 Cookie 中的 `s_v_web_id` 与 `launch` 返回的 `ttwid`。
- 额度区分赠送订阅（`is_membership_gift`）与活动卡（`/alice/commerce/marketing/card/list/`）。
- 额度上限改为按 `total_amount` / `used_amount` 计算，修正赠送套餐百分比恒为 0 的问题。
- 风控提示按 `decision.subtype` 区分：缺设备标识提示重新登录，频次限制提示稍后重试，语义验证提示完成验证码。
- 「从客户端读取」自动探测 Local / Roaming 下的 `Doubao` 与 `DoubaoWork`，失败时列出尝试过的路径。
- 签到仅读取状态，不代为领取。曾经尝试 Web 会话领取，失败时会消耗当日额度且不可回滚。

## 0.3.4（2026-11-18）

- 工具回复解析兼容 Markdown 围栏与前后说明文字。

## 0.3.3（2026-11-18）

- 工具回复被截断时保留可用部分，不再作废整轮（#4）。

## 0.3.2（2026-11-18）

- 风控拦截带 `X-Magpie-Refused`，magpie 不再换账号重试；同时加 5 分钟冷却。

## 0.3.1（2026-11-16）

- 支持 Codex 的 Responses API，补上 `usage` 字段。
- 错误提示改为可操作的处理步骤。

## 0.3.0（2026-11-15）

- 补上插件图标，`package.json` 与 `registry-entry.json` 均内联 SVG。
- 倍率改用 magpie 原生 `rate` 字段渲染，不再拼入模型名。
- 模型结构对齐社区约定：`cost.cache` 改为嵌套结构，补 `capabilities.interleaved` 与 `release_date`。
- 上下文写入 `limit.context`。magpie 供应商页对低于 1M 的上下文不显示徽章（[magpie#6635](https://github.com/yetone/magpie/issues/6635)）。

## 0.2.0

- 签到改为只读。领取接口返回 `biz_error.code = 3`，任务状态不变，且失败会消耗当日额度。

## 0.1.x 及更早

- 模型从 `action_bar` 的 office 模式 `model_list` 现取，不再写死。
- 三种登录方式：粘贴 Cookie、浏览器扫码、读取桌面客户端。
- 凭据按账号 DPAPI 分别加密。
- 同账号对话请求串行化，避免并发触发风控。
- 临时会话（`conversation_type = 3`）请求结束即删。
- 设备标识取自 `launch.config` 的 `web_id` / `ttwid`。
