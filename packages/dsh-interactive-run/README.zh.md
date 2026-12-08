# @gitsang/dsh-interactive-run

[English](README.md) | 中文

把交互式命令——需要 OTP 的 `npm publish`、`sudo`/`ssh` 密码提示、`gh auth login`、各种确认流程——放进一张**由用户点击启动的 GUI 卡片**里执行，让限时验证码再也不会被 agent 的延迟吃掉。

## 解决什么问题

agent 跑 `npm publish` 时，MFA 在三个环节卡死流程：

1. agent 在聊天里向你要 OTP，等你看到消息时码已过期；
2. agent 给你一个网页授权链接，5 分钟后你点开，链接已失效；
3. 你把新码发回去，模型思考+执行几十秒——30 秒的 TOTP 窗口死在半路。

## 怎么解决

agent 调用 `run_interactive_script({ argv, title?, cwd?, actions? })`，**此时什么都不会执行**。Web GUI 右下角弹出一张卡片，展示完整命令。你在场时点「开始」，宿主才在真实 PTY 上 spawn 该命令。输出实时流入卡片；命令要求输入时，你直接在卡片输入框里打字，**经 WebSocket 直达 PTY stdin——不经过模型**。调用方还可以通过 `actions` 声明输出触发按钮（见下），比如把授权 URL 一键打开——链接在产生的那一刻、你还在看着的时候就被打开。

工具调用阻塞等待（零 token 消耗）直到进程退出，然后把退出码和有界输出尾部返回给 agent。在卡片里输入的密钥不会进入模型上下文，也不会落会话日志。

## 卡片控件

- **开始 / 取消**：点「开始」命令才执行；取消可拒绝未启动的请求或终止运行中的进程。
- **输入框 + 发送**：回车提交；「密文」勾选可掩码显示。单次输入上限 16 KiB。
- **自定义动作按钮**：由调用方 `actions` 声明，输出命中即出现（见下节）。
- **中断 (Ctrl-C)**：向前台进程组发真实 SIGINT。
- **关闭**：隐藏已结束的卡片。

## 自定义动作（actions）

插件**不内置任何输出识别规则**——调用工具的一方（agent / 脚本包装者）最了解命令的输出含义，由它声明「匹配到什么就出什么按钮」。每条规则：

```jsonc
{
  "label": "打开授权链接",          // 按钮文字
  "match": "https://www\\.npmjs\\.com/(?:auth|login)\\S*",  // 正则源，对剥掉 ANSI 的累计输出全局匹配
  "type": "open-url",              // open-url: 新标签页打开命中文本（仅限 http/s）
                                   // send-input: 命中文本 + 换行直写 PTY stdin
  "group": 0                       // 取第几个捕获组作为载荷，默认 0=整个匹配
}
```

示例——npm web 授权 + 「Press ENTER」提示：

```jsonc
"actions": [
  { "label": "打开授权链接", "match": "https://www\\.npmjs\\.com/\\S+", "type": "open-url" },
  { "label": "回车继续", "match": "Press ENTER()", "type": "send-input", "group": 1 }
]
```

空捕获组（如上 `()`）让 send-input 只发一个换行，正好当「回车」用。每次命中出一个按钮，同规则同载荷去重，最多显示最近 8 个；每次调用最多 8 条规则，正则 ≤500 字符。非法正则在 host 校验时直接报错。

## 行为与限制

- 等待启动**无超时**——卡片放一夜也仍然有效；只有点「开始」、点「取消」，或 agent 回合本身被取消才结束。运行上限 60 分钟；已结束卡片保留 10 分钟供重连恢复。
- 每会话最多 4 个并发请求；每请求保留 256 KiB 输出，模型只看最后 8 KiB。
- 命令以**你自己的系统用户权限运行，在 agent 沙箱之外**（与内置侧栏终端同一权限模型）。卡片始终展示完整 argv 和 cwd——点「开始」即知情授权。
- 浏览器断线重连后，卡片与保留输出从宿主快照恢复。
- 只有 owner GUI 能看到并操作卡片；非 owner peer 被 Gateway 的会话资源策略拒绝。

## 组合

bundle 行同时挂载两半：

```yaml
- id: interactive-run
  name: '@gitsang/dsh-interactive-run'
```

host 半需要 `tools`、`subprocess`、`sessions`、`workingDirectory`（官方 Web profile 均已具备）。浏览器半自行挂载 `interactiveRun` Remote 命名空间并占据 `shell.overlay` 槽位；无需重建 DSH。

## 实现要点

- 一个 `TypertRemoteService`（`interactiveRun`），手写 Remote 标记——Gateway 的 SRC 回退反射形参名，因此 `src/index.js` 不可被 minify，`watch` 的 `signal` 必须保持末位。
- 推送走每浏览器一条长连 `watch` 流（snapshot + upsert/output/remove 帧），绕开唯一转发事件源的限制。
- PTY 经 `ctx.subprocess.spawnTerminal`（node-pty；Windows 用 ConPTY）。

## 测试

```sh
node --test test/*.test.mjs
```
