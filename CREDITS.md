# 致谢

这个插件的很多改进来自别人的反馈和代码。按贡献类型列出，时间倒序。

## 代码贡献

| 贡献者 | 内容 | 相关链接 |
| --- | --- | --- |
| [@CGAdmin544](https://github.com/CGAdmin544) | 大 payload 的分级压缩、400 诊断落盘、风控冷却提前解除。诊断那部分尤其有用——之前 400 只能看到「参数错误」，完全不知道是哪部分撑大的 | [PR #11](https://github.com/miaocell/magpie-doubao-work-auth/pull/11) |
| [@GuiXunTaiYi](https://github.com/GuiXunTaiYi) | 「`brief_list` 拿不到菜单时改为解析 SSR」这个方向，括号配对和多处 `modeSelectData` 的处理也参考了他的实现。Linux 支持那三条阻塞点也是他提的 | [PR #6](https://github.com/miaocell/magpie-doubao-work-auth/pull/6) · [#7](https://github.com/miaocell/magpie-doubao-work-auth/issues/7) |
| [@MrUncleXiang](https://github.com/MrUncleXiang) | 工具回复被截断导致整轮 502 的诊断；他 PR 里兼容 Markdown 围栏和前后解释的 `extractToolJson` 已经合进主线 | [PR #5](https://github.com/miaocell/magpie-doubao-work-auth/pull/5) · [#4](https://github.com/miaocell/magpie-doubao-work-auth/issues/4) |
<<<<<<< HEAD
=======
| [@MengBad](https://github.com/MengBad) | ACP 多 CLI 账号、账号隔离和串行切换实现 | [PR #43](https://github.com/miaocell/magpie-doubao-work-auth/pull/43) |
| [@Subufan](https://github.com/Subufan) | 建连阶段（`session.ready` / `session.models`）被风控时也进冷却、开验证窗口（落到 next 时补了「冷却期内不续期」的守卫） | [PR #44](https://github.com/miaocell/magpie-doubao-work-auth/pull/44) |
>>>>>>> f274b7f (建连阶段风控进冷却并开窗（PR #44 by @Subufan，落在 next）+ 冷却期内不续期守卫)

## 问题定位

| 贡献者 | 内容 | 相关链接 |
| --- | --- | --- |
| [@kunxiang1](https://github.com/kunxiang1) | 「从客户端读取」失效的三个根因，都定位到了具体行：SQLite 内部页的子页号读错、profile 路径不认识 `aha/users/<hash>/profile_explorer`、v10 Cookie 的 host 摘要算错。这三处让那个登录方式一直是坏的 | [#16](https://github.com/miaocell/magpie-doubao-work-auth/issues/16) |
| [@WeeZHnMin](https://github.com/WeeZHnMin) | 指出流式判定窗口对短回复是净损失，并给了「按首字符分流」的改法。还发现 `/responses` 那条路径没经过 `decodeReply`，工具调用会以裸 JSON 出现在正文里 | [#17](https://github.com/miaocell/magpie-doubao-work-auth/issues/17) |
| [@codetin](https://github.com/codetin) | 「首字 15-25 秒」的详细现象和日志，包括缓存全未命中的观察 | [#9](https://github.com/miaocell/magpie-doubao-work-auth/issues/9) |
| [@yufeng-liang](https://github.com/yufeng-liang) | 大 payload 触发 400 的完整体积拆解（会话 31KB + 工具 2.3KB + 系统提示词 257KB），比只说「400 了」好查太多 | [#8](https://github.com/miaocell/magpie-doubao-work-auth/issues/8) |
| [@notbesttime](https://github.com/notbesttime) | 上下文实际可用量和识图能力的实测数据 | [#10](https://github.com/miaocell/magpie-doubao-work-auth/issues/10) |
| [@hzw190](https://github.com/hzw190) | 指出 zcode 下看不到工作过程 | [#14](https://github.com/miaocell/magpie-doubao-work-auth/issues/14) |
| [@Andrew0767](https://github.com/Andrew0767) | 客户端登录识别不到、签到失败的反馈 | [#12](https://github.com/miaocell/magpie-doubao-work-auth/issues/12) |
| [@Leezaixian-Ctrl](https://github.com/Leezaixian-Ctrl) | 把「模型自认为在 `/home/user/Doubao/chats/<id>`」挖出来，还写清了后果：模型拿真实路径去跟自己记忆里的假路径比对，然后否掉真实结果。这个误判很难自己想到是路径注入导致的 | [#21](https://github.com/miaocell/magpie-doubao-work-auth/issues/21) |
| [@xmb910715](https://github.com/xmb910715) | 沙箱现象的截图和复现条件 | [#28](https://github.com/miaocell/magpie-doubao-work-auth/issues/28) |
| [@fu827707013](https://github.com/fu827707013) | 同上，并给出了具体会话 id | [#29](https://github.com/miaocell/magpie-doubao-work-auth/issues/29) |
| [@sabercomo](https://github.com/sabercomo) | macOS 上「从客户端读取」必然失败，连 macOS 的 OSCrypt 细节都给出来了（钥匙串 Safe Storage、PBKDF2-SHA1 saltysalt 1003 次、AES-128-CBC IV 16 空格、明文前 32 字节是 host_key 的 SHA-256），还给了最小改动方案 | [#31](https://github.com/miaocell/magpie-doubao-work-auth/issues/31) |
| [@pigman18](https://github.com/pigman18) | 发现豆包工作已经给一批模型开放了 1M 上下文，并给出了网页版切档时 `model_config.memory_profile_key` 的正确用法；`estimate` 一版的 PR 也是他提的。1M 这事的起点 | [PR #35](https://github.com/miaocell/magpie-doubao-work-auth/pull/35) |
| [@bibibiu-84](https://github.com/bibibiu-84) | 定位到 `parseSsrModels` 只认 `modeSelectData`、页面把菜单放在 `menuConfV2` 下时整份菜单丢失，还给了两个入口的对照和最小修法 | [#38](https://github.com/miaocell/magpie-doubao-work-auth/issues/38) |
| [@zhushihao](https://github.com/zhushihao) | 新版客户端（2.40.21）的 tea cache 落在 snappy 压缩块里导致 `webId` 恒为空——把 hex 里 snappy copy 标签和键前缀压缩的布局都扒出来了，还给出了「webId 先留空、交给 ready() 补齐」的改法 | [#39](https://github.com/miaocell/magpie-doubao-work-auth/issues/39) |
| [@haleaa](https://github.com/haleaa) | ACP 通路长任务 90 秒被空闲超时误杀的问题，附了 CLI 原生日志；还指出 `initialize` 声明了 fs 能力却没实现 | [#36](https://github.com/miaocell/magpie-doubao-work-auth/issues/36) |
| [@LFZY-WE](https://github.com/LFZY-WE) | 「无法获取模型 ECONNREFUSED」的完整环境信息和 bun 直连测试，把范围缩到代理设置 | [#37](https://github.com/miaocell/magpie-doubao-work-auth/issues/37) |
| [@strange2000](https://github.com/strange2000) | 工具调用里出现 `name` 为 `undefined` 的坏调用导致整轮 502 的反馈 | [#27](https://github.com/miaocell/magpie-doubao-work-auth/issues/27) |
| [@huazhisong](https://github.com/huazhisong) | macOS M 芯片上调 DeepSeek 4.1 报「空的函数名」的反馈 | [#33](https://github.com/miaocell/magpie-doubao-work-auth/issues/33) |

## 代码贡献（续）

| 贡献者 | 内容 | 相关链接 |
| --- | --- | --- |
| [@bsbofmusic](https://github.com/bsbofmusic) | 把会话复用从没生效过的根因定位到「存的键和下一轮查的键差一层」，以及临时会话被提前删掉。这两处都在 0.5.7 修了 | [PR #30](https://github.com/miaocell/magpie-doubao-work-auth/pull/30) |
| [@shaco-4](https://github.com/shaco-4) | 发现额度墙被当成正常回复，会话会反复卡在同一句话上。给出了保守匹配、转 429、`resets_at`、流式不拖首字这套完整思路，0.5.7 的 `lib/quota-wall.mjs` 是按这个思路实现的 | [PR #32](https://github.com/miaocell/magpie-doubao-work-auth/pull/32) |

## 其他反馈

| 贡献者 | 内容 | 相关链接 |
| --- | --- | --- |
| [@arsnyeon](https://github.com/arsnyeon) | 对话模式的需求；也提供了「这个接口是通的」这一关键信息 | [#3](https://github.com/miaocell/magpie-doubao-work-auth/issues/3) |
| [@weigram](https://github.com/weigram) | 测试报错反馈 | [#1](https://github.com/miaocell/magpie-doubao-work-auth/issues/1) |
| [@larchsis](https://github.com/larchsis) | 更新后登录被退出的反馈 | [#13](https://github.com/miaocell/magpie-doubao-work-auth/issues/13) |
| [@gan115](https://github.com/gan115) | 浏览器登录报错 | [#2](https://github.com/miaocell/magpie-doubao-work-auth/issues/2) |

## 同类项目参考

排查过程中参考了两个同类项目的公开记录，有些结论（比如签到只能电脑版做、device_id 的作用、SSE 的几种缺陷）是从它们的 issue 和文档里先看到的：

- [3294798852/magpie-doubao-work](https://github.com/3294798852/magpie-doubao-work)
- [245678000000/magpie-doubaowork-auth](https://github.com/245678000000/magpie-doubaowork-auth)

## 思路来源（没有复用代码）

ACP 这条路是看到别人先做才知道可行的。`0.6.0-rc.1` 里 `acp-` 那套是独立实现的，只借了「豆包 CLI 有个 acp serve、会话能带 cwd、工具在本机跑」这个认知：

- [Souitou-iop/magpie-plugin-doubao-cli-acp](https://github.com/Souitou-iop/magpie-plugin-doubao-cli-acp) —— 它的做法是让 agent 直接拿工具驱动 CLI；我们选的是把 CLI 接成 magpie 的一个 provider，两条路的取舍完全相反（它能跑长任务但没有 function calling 转换，我们保留 provider 形态但工具归 CLI 管）。

---

如果漏了谁，或者上面的描述不准确，欢迎指出。
