# 更新记录

只记对使用者有影响的改动，内部重构不写。倒序排列。

## 0.5.9（2026-12-29）

- **飞书登录：一个输入框都不用填。** 飞书把豆包工作当内嵌页面跑，登录态是 passport SSO 票据、存在飞书自己的 profile 里。插件直接读那份票据换成 Cookie，之后额度、签到、调模型都跟手工登录一样。飞书这条每次都要回读盘续期，所以单独一个会话类，TTL 和「读不到怎么办」的策略跟从豆包客户端读那条不同。
- **每日签到：现在真的会替你签。** 以前只读状态——能看到今天能领，但不会动手。现在开一个无头浏览器打开活动页，等卡片变成可领，再点那张卡片上的按钮；签名（`a_bogus` / `msToken`）由页面自己生成。**纯 HTTP 去领是错的**：实测自己发一次 `POST .../landing/checkin`，返回的错误码看着像「没签到」，但当天那一次额度已经被吃掉，而且不可回滚，所以这条路坚决不走。点之前先在本地落一条「今天已预约」，当天不再点第二次。要关掉设 `DOUBAO_CHECKIN_BROWSER=off`，回到只看状态。
- **浏览器指纹：不再自报「我是自动化」。** 启动参数加 `--disable-blink-features=AutomationControlled`；点卡片改成走一段缓动鼠标轨迹，再用 `Input.dispatchMouseEvent` 按下抬起（只有 DOM 的 `button.click()` 没有 pointer 事件，页面上一些风控会看这个）。真实输入没点着时，4 秒后补一次 DOM 点击。
- **空闲超时：90 秒提到 3 分钟。** 长回复、长思考不再被误杀。要改设 `DOUBAO_IDLE_TIMEOUT_MS`（毫秒，比如 `600000` 是 10 分钟）。
- **验证窗口：冷却结束自己关，临时目录一并清。** 风控时开的那个窗口以前验证通过后一直留着、临时 profile 也不清（#47）。现在冷却一结束就关窗、清目录；插件启动时还会顺手清掉过期的 `doubao-login-*` 临时 profile（每个 170–200MB）。冷却期内改成真正的本地硬停，不再拿只读接口去「探测放没放行」——实测对话接口还被拦着时它照样返回 200，会把冷却误清掉。
- **会话键：先剥掉 `system-reminder` 再算。** 客户端塞进历史里的 `<system-reminder>`（时间、文件状态…）每轮都在变，以前参与会话键计算，于是每轮算出来都是新键、豆包里每轮新开一条会话（#46）。现在算键之前先把它剥掉。
- **三级压缩：delta 按同一档裁，不再整段重发。** 提示词压到某一档时，复用会话发的 delta 也按同一档裁 `instructions` 和最后一条消息。以前只压 prompt，delta 里仍是完整的 90 KB，既每轮重发系统提示词，又把 `sentChars` 顶到上限（#51）。
- **Codex：走 `/responses` 带上思考过程。** 之前 `reasoning_content` 在那条路上被直接丢掉，现在按 Responses 的约定折成 `reasoning` 条目排在正文前面流出去。
- **诊断：未登记的上游码单独标出来。** 文案写成「豆包返回未登记的错误码 xxx」，不再跟「我们没认出来、按 502 兜底」混在一起；只有上游码是安全整数时才展示。
- **Cookie：空值不再拼进请求头。** 值为空的项（比如 `.doubao.com` 的 `locale`）以前原样发出去，上游判 `Header 'Cookie' has invalid value`；现在空值过滤掉，那 32 字节的 host 摘要也一并剥掉（#50）。
- **风控：建连阶段被拦也进冷却开窗。** 以前只有对话请求被拦才进冷却，建连（ready / models）被拦时会一路重试（#44）。
- **许可：MITNC-1.0（MIT + NO CLAUDE）。** 从这一版起代码按 [LICENSE](LICENSE) 授权：除 Anthropic 及其关联方、代理、产品与自动化系统（Claude、Claude Code 等）之外，复制、修改、商用、再分发照旧；再分发时要带上 LICENSE 里那条排除条款。早先发布的版本仍是 MIT。
- **CI：三个平台各跑一遍测试。** 每次推 `main` / `next` 都在 ubuntu、windows、macos 上跑。

## 0.5.8（2026-12-18）

- **风控时自动开窗、自动发一句话去过验证。** 之前这个窗口虽然是拿账号 Cookie 开的，但灌 Cookie 那一步调错了函数（`readViaDebugPort` 返回的是 Cookie 数组，不是能发命令的会话），`session?.send` 永远 undefined，10 秒后超时又被静默吞掉——窗口开出来是没登录的页面。现在改用 `attachPage` 真的把 Cookie 灌进去，并自动在聊天输入框打一句话、回车发送（豆包要的「人工验证」就是这么回事）。默认就开窗，要关设 `DOUBAO_VERIFY_WINDOW=off`。发完那句话若弹了滑块 / 点选验证码，整屏截图会落到数据目录 `verify/` 下，日志里还有一行「验证窗口里出现验证码」——**那一步目前自动不了，遇到的话请把截图发到 issue**（我还没见过它长什么样，有截图才能写自动解）。
- **模型列表取不到时会说清楚原因。** 之前退回基线列表时，magpie 只能显示它的通用猜测（`the plugin couldn't get its vendor's list`），用户看不出是连不上、登录过期还是别的（#37）。现在会把真实原因带上去（比如 `ECONNREFUSED`）。
- **菜单只在 `menuConfV2` 下的页面也能解析出模型（#38）。** 有的账号 `/chat` 的 SSR 里没有 `modeSelectData`，菜单直接挂在 `menuConfV2` 下。`parseSsrModels` 之前只认前者，这类账号永远退回 9 条基线，看不到 MiniMax M4 等在线模型。现在两个入口都扫，`modeSelectData` 优先。顺带跳过 `slugify` 算出空 id 的条目（`auto_tier_fast` / 较快，之前目录里会多一个 id 为 "" 的模型）。
- **「从客户端读取」不再因为没有 tea cache 而失败（#39）。** 新版客户端（2.40.21）的 tea cache 落在 snappy 压缩块里，裸字节扫描读不到，`webId` 恒为空，导入阶段就报「客户端标识 webId 缺失或无效」。现在 `webId` / `teaUuid` 允许为空，由 `session.ready()` 用 launch 下发的 `web_id` 补齐（粘贴 Cookie 那条路本来就靠这个机制）；`deviceId` 缺失仍报错。
- **一批模型扩到 1M 上下文（#34 / PR #35）。** 豆包工作网页版已经给 DeepSeek V4.1 Flash / V4 Pro、GLM 5.3 / 5.3 Flash / 5.4、Kimi K3.1 Pro / 高速 / K3、Qwen 4 Max、MiMo V2.6 Flash 的上下文选择器加了 256K / 300K / 1M 三档，默认仍是 256K。插件之前固定按服务端下发的 `total_window_size` 声明（恒 300000），agent 发不到 1M 的会话。现在这些模型对 magpie 声明 `limit.context: 1000000`，并在 `model_config` 里带上网页版同款的 `memory_profile_key: "1m"`；`model_extra_params` 保持服务端下发的形状不变。在线菜单的 `context_length_config` 优先（带 `1m` 才切），拿不到这份列表时才用已知模型表兜底（稳定 id 与 `person-…` key 两套都认）。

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