# D61. 外置浏览器收敛为三种模式：Chrome、无头、Chrome 扩展

**状态**：2026-12-14 决定。E1（Chrome / 无头）实现中，E2（Chrome 扩展）未开始。修订 [D37](D37-browser-control.md) 的浏览器接入层。

## 背景

D37 的接入层有三种 provider：独立 Profile、CDP 端口、Chrome 扩展。实际用得最多的是 CDP 9222，暴露出几个问题：

- **独立 Profile 由 Playwright 托管进程**（`launchPersistentContext`）：第一次调用工具才启动，最后一个会话释放后跟着关掉，用户没法自己控制开关；带自动化标记，Google 等站点拒绝在里面登录，所以连“在 Argon 的 Profile 里登录一次”都做不到。
- **CDP 模式要用户自己会启动带调试端口的 Chrome**。而且 Chrome 136 起，`--remote-debugging-port` 在默认用户数据目录上不再生效，必须同时给一个非默认的 `--user-data-dir`，“开 9222 连日常用的 Chrome”已经走不通。
- **独立 Profile 和 CDP 本质上是一回事**：都是“一个带调试端口的 Chrome”，区别只是谁去启动它。
- **Chrome 扩展只是原型**：`ExtensionBridgeServer` 原样转发帧，没有把浏览器级 CDP（Target 域、sessionId）映射到 `chrome.debugger` 的单标签页调试，Playwright 连不上；bridge 也没被启动。

## 决定

对用户只暴露三种模式（`BrowserSettings.mode`）：

| 模式             | 是什么                                                   | 登录状态                                                                |
| ---------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| `chrome`（默认） | 一个窗口可见、带调试端口的 Chrome，用户和 agent 都能操作 | Argon 自己的 Profile（`$ARGON_HOME/browser-profile`），登录一次一直保留 |
| `headless`       | agent 在后台操作，不弹窗口                               | 与 `chrome` 共用同一个 Profile                                          |
| `extension`      | 用户日常用的 Chrome，经扩展接入                          | 用户自己的登录状态                                                      |

1. **`chrome` 模式：自动启动和手动启动走同一条命令。** backend 按自己所在平台生成启动命令：`<chrome> --remote-debugging-port=<port> --user-data-dir=$ARGON_HOME/browser-profile --no-first-run --no-default-browser-check`。连接时先探测地址（默认 `http://127.0.0.1:9222`），能连上就直接用，不管是谁启动的。连不上时：
   - 地址在本机且 `autoLaunch`（默认开）：backend 以独立进程（detached）执行这条命令，等端口就绪后接上。不经 Playwright 启动，所以没有自动化标记；浏览器不随会话或 backend 退出而关闭。
   - 否则（自动启动关、地址不在本机、找不到 Chrome）：工具通过 `ctx.ui.select` 在对话里问用户，消息里带上启动命令；选项是“Launch it for me”（能启动时才有）、“I started it, retry”、“Cancel”。走现有的扩展交互通道，断线重连后其他客户端也能回答。
   - 连接断开（用户关了窗口）后，下一次工具调用重新走上面的流程，而不是一直报旧连接的错。
2. **`headless` 模式**：仍用 Playwright `launchPersistentContext({ headless: true })`，Profile 与 `chrome` 共用，登录状态互通。代价是同一个 Profile 同时只能被一个 Chrome 使用：`chrome` 模式的窗口还开着时启动会失败，错误里提示先关掉那个窗口。
3. **`extension` 模式（E2）**：中继层按 D18 vendor playwright-mcp 扩展模式的 CDP relay（Apache-2.0），不自己重写；扩展配对一次后自动重连，agent 打开的标签页放进“Argon”标签组；bridge 在选中该模式时按需启动。细节到 E2 再定。
4. **协议**：`BrowserSettings` 新增 `mode` 和 `autoLaunch`，旧的 `provider` / `headless` 保留并标为废弃。backend 读配置时 `mode` 优先，没有 `mode` 时从旧字段推出：`profile`+`headless` → `headless`，`profile` → `chrome`（自动启动），`cdp` → `chrome`（保留地址，自动启动关），`extension` → `extension`。旧客户端只改旧字段时，backend 丢掉已存的 `mode`，让旧客户端的修改生效。新增能力 `browser.modes` 和方法 `browser.status` / `browser.launch`。全部是新增，不升 `PROTOCOL_VERSION`；没有该能力的 backend，前端仍显示旧的设置项。

## 理由

- 用户只需要回答“agent 用哪个浏览器”，不必理解 Profile 和 CDP 的区别。
- 自动启动和给用户的命令是同一条，用户自己启动和 Argon 启动得到的是同一个 Profile、同样的登录状态。
- 用 `--remote-debugging-port` 自己启动 Chrome，绕开了 Playwright 的自动化标记，独立 Profile 里也能正常登录。
- 路径、可执行文件、命令都属于 backend 所在机器（边界 1），所以由 backend 生成，前端只显示。

## 考虑过的方案

- **保留独立 Profile 与 CDP 两种模式，分别完善**：两者行为高度重合，设置项多、心智负担重。
- **`headless` 用单独的 Profile**：不会和窗口争 Profile 锁，但登录状态不通，失去了“在窗口里登录一次，后台也能用”的价值。
- **把 Chrome 144 起的“连接正在使用的 Chrome”（`chrome://inspect` 开关 + `DevToolsActivePort`）单列为一种模式**：暂不做，以后作为 `chrome` 模式地址的一个选项加入。
- **直接改 `provider` 的取值**：改变了已有字段的含义，需要升协议版本；新增 `mode` 字段可以避免。

## 何时重新评估

- Chrome 再次收紧 `--remote-debugging-port`（例如对非默认目录也加限制）。
- 远程 backend 需要操作本机浏览器时（要由桌面端把本机 Chrome 通过隧道接给远端 backend）。
