# 交互式脚本执行器（OTP / MFA 场景）可行性调研

> 2026-12-07 · 调研目标：agent 执行 `npm publish` 等需要 MFA 的操作时，因「用户看到消息的延迟 + 模型思考执行延迟」导致 OTP / 授权链接过期。设想：agent 把包装好的脚本交给 GUI 右下角弹窗，用户在场点「开始」才真正执行，输出实时展示，需要输入时 GUI 直接给输入框，输入直达脚本 stdin，不经 LLM。

## 结论

**可行，且 DSH 已内置全部所需机制，一个 host+client 双半插件即可实现，无需改 DSH 本体。** 业界没有完全同形的通用产品，但每个组件都有成熟先例；最接近的既有实现是 [keybridge](https://github.com/tobiasstrebitzer/keybridge)（专为 agent 跑 npm publish 设计的本地 Touch ID 桥）。

「原子性」的关键在于把三个人类时延环节全部移出关键路径：

| 环节 | 现状（聊天流） | 弹窗方案 |
|---|---|---|
| 用户看到请求 | 可能延迟数分钟 → 链接过期 | 弹窗常驻 + 用户点「开始」时才 spawn，请求永不过期 |
| 授权链接 / OTP 提示产生 | agent 先执行再转述，时效已耗 | 点击瞬间才产生，GUI 可立即自动打开 authUrl |
| 用户输入 → 进程收到 | 发消息 → 模型思考 → 工具执行，≥10–60s，TOTP 30s 窗口必炸 | 输入框 → WebSocket → PTY stdin，毫秒级 |

额外安全红利：OTP 明文不进模型上下文、不落 session 日志。

## 一、问题本质与 npm 政策背景（外部调研）

### 为什么会过期（事实）
- TOTP 窗口约 30s；npm web-auth 会话约 **5 分钟**过期（[实测 issue](https://github.com/link-foundation/package-registry-manager/issues/17)，Verdaccio 为 2 分钟）。
- npm CLI `otplease`：**stdin/stdout 任一非 TTY 直接抛 EOTP、不弹提示**（[npm/cli auth.js](https://raw.githubusercontent.com/npm/cli/latest/lib/utils/auth.js)）。所以 agent 的一次性 bash 里 npm 根本不会交互式要码，只能报错或走 web 链接。
- npm CLI ≥11.9 在 `--json` 错误里机器可读地给出 `authUrl`/`doneUrl`（11.15 修复脱敏 bug），CLI 自己轮询 doneUrl 取一次性 token（[机制解析](https://marmelab.com/blog/2022/12/22/how-to-implement-web-login-in-a-private-npm-registry.html)）。

### 政策时间线（重要：问题形态正在变化）
- 2025-07-31：trusted publishing（OIDC）GA，CI 发布免 OTP（[changelog](https://blog.github.com/changelog/2025-09-29-strengthening-npm-security-important-changes-to-authentication-and-token-management)）。
- 2025-11-05：禁止新建 classic token；granular write token 默认强制 2FA、≤90 天。
- 2025-12-09：**classic token 全部吊销**，`npm login` 改 2 小时会话 token（[changelog](https://github.blog/changelog/2025-12-09-npm-classic-tokens-revoked-session-based-auth-and-cli-token-management-now-available)）。
- 官方宣布**新 TOTP 配置永久禁用、存量逐步淘汰，转向 WebAuthn/passkey**；bypass token 计划 2027-01 失去直接 publish 权限（[Socket](https://socket.dev/blog/npm-revokes-classic-tokens)、[Akeyless](https://www.akeyless.io/blog/npm-2fa-token-security)）。
- 2026-05-22：**staged publishing** GA——agent 只能 `npm stage publish` 入暂存队列，人类维护者之后用 2FA 批准才真正发布，官方把 proof-of-presence 制度化（[changelog](https://github.blog/changelog/2026-05-22-staged-publishing-and-new-install-time-controls-for-npm)）。

**推论**：未来主流形态不是「输 6 位码」而是「浏览器里按一下 passkey」。因此本插件不应只做 OTP 输入框，而应做成**通用交互式脚本执行器**：stdin 直输 + 检测到 authUrl 时自动在用户浏览器打开（点击「开始」的瞬间才产生链接，5 分钟窗口从那一刻起算，且用户必然在场）。这样对 TOTP 和 WebAuthn 两代流程都成立。

## 二、别人怎么解决（外部调研）

| 方案 | 消除延迟? | 评价 |
|---|---|---|
| OIDC trusted publishing | ✅ | 官方主推，但仅限 CI，本地 agent 发布不适用 |
| bypass token | ✅ | 2027-01 起失去直接发布权，弱化 2FA，不建议依赖 |
| `op item get --otp` 自动算码 | ✅ | 零延迟，但两个因子同机存放实质废掉 2FA；TOTP 本身被淘汰中 |
| 聊天里向用户要 OTP | ❌ | 本痛点本身 |
| MCP elicitation（form 模式） | ❌ | [规范](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation)明确禁止收集敏感信息；2025-11-25 新增 URL 模式即「给链接」的协议化，未解决时效 |
| Claude Code hooks / Codex approval | ❌ | 只是执行前审批，不是执行中喂 stdin；已知 issue [#47103](https://github.com/anthropics/claude-code/issues/47103)、[#50039](https://github.com/anthropics/claude-code/issues/50039)（诉求与本设想几乎一致）、[codex#3646](https://github.com/openai/codex/issues/3646) |
| **Gemini CLI 交互 shell** | ✅ | 内置 node-pty，用户按 Tab 聚焦真实终端直接输入，不经 LLM（[解析](https://dev.to/d-oit/gemini-cli-disable-interactive-shell-if-tab-keeps-jumping-into-the-shell-pane-j5d)）——主流 agent 中最接近的实现 |
| **keybridge** | ✅ | 接住 npm `--json` 的 authUrl/doneUrl，本地 WebView + Secure Enclave/Touch ID 完成 WebAuthn，拿码后自动重跑 `npm publish --otp=`（[repo](https://github.com/tobiasstrebitzer/keybridge)） |
| staged publishing | ✅ | 人类批准与执行在时间上彻底解耦，但要走 npm 网站流程 |

传统先例：`sudo -A`/`SSH_ASKPASS`（out-of-band GUI 密码框，已有[专文教 agent 用 Zenity 解决 sudo](https://xoofee.github.io/posts/2026/08/sudo-askpass-for-ai-agents)）、git credential helper GUI、VS Code `showInputBox`、expect/node-pty 伪终端。

**定位**：本设想 = 「Gemini 式 PTY 直输」+「askpass 式用户在场授权」+「keybridge 式 authUrl 本地交接」的组合，做成 DSH 插件在业界没有直接对应物，有差异化价值。

## 三、DSH 内部机制核验（一手代码证据）

安装根记 `$DSH = /home/sang/.local/share/fnm/node-versions/v26.5.0/installation/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`，lib 为带注释打包产物。

### 已具备的积木
1. **自定义 agent 工具**：`ctx.tools.register(defineTool({...}))`（`$DSH/dsh-tools/lib/index.js:838, 2974`）。`ask_user_question` 即此写法，execute 内 `ctx.userQuestions.ask()` 阻塞等人类，答案作为普通 tool result 返回（`$DSH/dsh-tool-ask-user/lib/index.js:223-321`）。**工具阻塞等人期间不耗 token**。
2. **server→GUI 推送**：cordis waterfall（`user-questions/request`、`approval/request`）→ `dsh-api-remotes` 白名单转发（lib/index.js:21-139）→ Gateway WebSocket 多路复用 → client `ctx.remote.$on(...)` 订阅、`$events/result` 回传。**白名单固定、`registerRemoteEvents` 只允许唯一 source**（`$DSH/dsh-api-gateway/lib/index.js:851-853`）——第三方插件不能加自己的转发事件，需用长连 stream 规避（见架构）。
3. **第三方自建 RPC 可行（SRC 回退）**：继承 `TypertRemoteService` + 原型上的 Remote 标记（`$DSH/dsh-typert-protocol/lib/index.js:441-472`，可手工 defineProperty，无需装饰器/codegen），Gateway 用 `Function.toString` 反射形参名动态合成 descriptor（`$DSH/dsh-api-gateway/lib/index.js:1224-1303, 1715-1735`）。**约束：host 代码不可 minify、末位 `signal` 参数为取消约定**。client 侧 `ctx.remote.$mount()` / `$stream()` 运行时挂载（client.browser.js:1658-1720）。
4. **PTY**：`ctx.subprocess.spawnTerminal(spec)` 接受**任意 argv**，node-pty 真 PTY（`$DSH/dsh-subprocess-local/lib/index.js:1618-1660`；Windows ConPTY）。返回 handle 带 `output`(Readable)/`write`/`resize`/`inspectForeground`(含 input-wait 事实)/`signalForeground`/`done`/`terminate`（`$DSH/dsh-subprocess/lib/types/types.d.ts:238-278`）。`inspectForeground` 的 **inputWaiting 可直接驱动「该显示输入框了」**。
5. **现成参照——浏览器侧栏终端**：`$DSH/dsh-api-terminal-controller/lib/index.js:626-891`，`remote.terminal.create/attach`，attach 为双向流（uplink 写 stdin、downlink 输出+断线屏幕恢复），headless xterm 做屏幕快照；client 端内嵌 @xterm/xterm 6.0.0。**限制：只能 spawn shell 不能任意 argv**，所以不能直接拿来跑包装脚本，但整套流协议/恢复语义可照抄。注意它按设计绕过 agent 沙箱（:818 注释），以系统用户权限运行——本插件同理，需在卡片上明示命令。
6. **右下角弹窗落点（修正子代理结论）**：GUI 有官方预留的 **`shell.overlay`** slot——frame 级浮动层、list 型、click-through、注释明确「a badge, a toast stack or a status pill all belong here」，第三方加新 id 即可（`$DSH/dsh-client-ui-layout/lib/types/client/index.d.ts:86-99`）。qol 现有 client 插件的 `ctx.slots.inject/register` 写法直接适用；primitives 还导出 `Toast` 组件可借样式。
7. **插件装载**：qol 的双半包模式（package.json `dsh.client` + `cordis.patch.yml` 一行）已验证可行，手写免构建 client.js 即可，Plugins 页可开关；client bundle 经 `/plugins` 路由动态装载，**无需重建 GUI**。备选简易通道：`ctx.webServer.register/registerUpgrade` 自建 HTTP/SSE/WebSocket 路由（sidebar-terminal-enhance、session-tree 已用）。
8. **agent 的一次性 bash 无交互能力**：stdin ignore（`$DSH/dsh-bash-local/lib/index.js:115-116`），印证「为什么现在必须聊天里要 OTP」。`terminal_send` 工具虽可交互但输入仍经 LLM，不解决延迟。

### 服务解析注意
Web profile 把部分服务隔离在 agent-preset realm，参考 [reset-terminals 的 serviceFor 模式](../packages/dsh-reset-terminals/src/index.js)（`ctx.agentPresets.serviceFor(agent, 'terminals')` 兜底链）。

## 四、推荐架构（`@gitsang/dsh-interactive-run`）

```
agent ──调用──▶ tool: run_interactive_script({argv, cwd, title, expectInput?})
                 │ execute 创建 pending 记录，阻塞等待
                 ▼
host 插件 TypertRemoteService "interactiveRun"（SRC，免 codegen）
   watch(sessionId, signal)   ← client 长连 stream：首帧起推送 pending 请求/输出帧/退出帧
   start(id) / write(id, data) / cancel(id)   ← client 上行 RPC
                 │ 用户点「开始」后才 ctx.subprocess.spawnTerminal({argv,...})
                 ▼
GUI client 插件：$mount("interactiveRun") + $stream(watch)
   → ctx.slots.inject('shell.overlay') 渲染右下角卡片
   → [开始] [取消]；输出区（<pre> 流式追加，或懒加载 xterm）
   → inspectForeground.inputWaiting / 提示行匹配 → 显示输入框
   → 检测到 authUrl → 卡片内给「打开授权页」按钮（可自动 window.open）
   → 进程退出 → 卡片显示结果；execute 把有界输出摘要返回给 agent 继续
```

要点：
- **推送用长连 `watch` stream**，绕开「唯一事件 source + 白名单」限制；断线重连由 `$stream` 的 generation 语义 + host 端保留输出缓冲兜底（可照抄 terminal-controller 的 headless-xterm 屏幕恢复，简化版用环形缓冲）。
- **输入路径**：输入框 submit → `remote.interactiveRun.write(id, text+'\n')` → `handle.write()` → PTY。全程毫秒级、不经 LLM、不进 session 日志。
- **工具返回值**只含脚本输出摘要与 exit code（可配置脱敏），OTP 不回流模型。
- **等待语义**：仿 `askTimed`——可设「等待用户点开始的超时」（超时返回 pending 给 agent，卡片仍可点，点了以后续 steer/新工具调用收尾），避免 agent 无限挂起。
- **通用性**：argv 任意 ⇒ 不止 npm，`gh auth login`、`sudo`、`ssh`、`terraform apply` 确认等全适用。可再配 skill/系统提示引导 agent「需要人类交互的命令用此工具」。

### 分期建议
1. **MVP**：pending 卡片 + 开始/取消 + `<pre>` 输出 + 手动常驻输入框（不做提示检测）+ 退出摘要回传。已完整解决 npm TOTP 场景。
2. **P2**：inputWaiting 驱动的智能输入框、authUrl 检测自动开页（覆盖 passkey 时代）、输出脱敏。
3. **P3**：xterm 渲染（支持 TUI）、断线屏幕恢复、pending 持久化（仿 userQuestions projection）、多请求队列。

### 风险与未知点
| 风险 | 程度 | 缓解 |
|---|---|---|
| client API（`__ModuleLoader__`/slots/`$mount`）无稳定性承诺 | 中 | qol 已多处依赖，升级回归即可；SRC 路径官方文档承认为开发回退，需盯版本 |
| SRC 反射依赖形参名 | 低 | host 半保持免构建明文 JS（qol 风格），不 minify |
| 唯一事件 source 限制 | 已规避 | 长连 watch stream |
| spawnTerminal 绕过 agent 沙箱/审批 | 设计取舍 | 与内置用户终端同权限模型；卡片明示完整 argv+cwd，用户点「开始」即知情授权；可加命令白名单配置 |
| 非 owner（远程只读）peer | 低 | 功能天然只对 owner GUI 开放 |
| 断线/刷新丢 pending | 中 | MVP 内存态+超时；P3 持久化 |
| 凭据环境被 scrub（`*TOKEN*` 等） | 低 | 与用户终端一致；必要时提供 env 白名单 |

## 五、总体判断

- 用户痛点真实且业界公认（Claude Code / Codex 均有对应 issue），现有解法各有硬伤。
- 「用户点击才执行 + stdin 直连」在原理上把过期问题消解为**不存在**：时效窗口从用户在场那一刻才开始计时，输入延迟从几十秒降到毫秒。
- DSH 的积木完备度超出预期（PTY、双向流、SRC RPC、overlay 槽位、双半插件范式全部现成），MVP 工作量估计集中在 host 服务 + client 卡片两块，无需动 DSH 本体。
- 面向未来应把 authUrl/passkey 交接纳入设计（npm 正在淘汰 TOTP），否则两年后 OTP 输入框会失去主要用途。
