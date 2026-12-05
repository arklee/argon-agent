# 技术选型与架构决策

本文记录 Argon 立项时的评估过程和最终决定，供后续开发回溯：当初为什么这样选，什么情况下应该重新评估。

评估依据：

- 本机 pi 1.8.0 自带的文档：`docs/rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md`、`sdk.md`、`security.md`。
- pi 的类型定义。
- [percho](https://github.com/Jaxton07/percho) 的架构文档和踩坑记录。
- 第一版的实际冒烟测试结果。

日期：2026-11-26。

---

## D1. 用 Electron，不用 Tauri

**决定**：桌面壳用 Electron + React + Tailwind CSS。

**原因**：pi 的核心是 TypeScript 包（`@earendil-works/pi-coding-agent`），SDK 可以在 Node 进程内直接嵌入。Electron 本身带 Node，后端和前端用同一种语言，类型也能共享。Tauri 的后端是 Rust，只能把 pi 当子进程跑，没法直接用 SDK。

**什么时候重新评估**：如果以后只走 RPC 子进程方案，或者安装包体积、内存占用成了主要矛盾。

---

## D2. 内嵌 pi SDK，不用 RPC 子进程方案

当时有两个方案：

- **A. RPC**：pi 作为子进程运行（`pi --mode rpc`），通过 stdin/stdout 收发 JSONL。
- **B. SDK**：在进程内直接使用 `@earendil-works/pi-coding-agent`。

| 维度     | RPC                                                                                                                                                                                                          | SDK                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 能力覆盖 | 约 35 条命令，覆盖：prompt、steer、follow_up、abort、模型、思考级别、压缩、bash、会话切换/fork/clone/树、导出。**不覆盖**：设置管理、OAuth 登录、跨项目会话列表、MCP 状态、技能/包管理、宿主实现的自定义工具 | 全部能力：`customTools`、自定义 `ResourceLoader` / `SettingsManager`、inline extension、`AgentSessionRuntime` |
| 扩展 UI  | 只支持 `select/confirm/input/editor` 四种弹窗，以及 notify、status、纯文本 widget、title。`custom()` 返回 undefined；主题、footer/header、编辑器组件相关调用都是 no-op                                       | 宿主自己实现 `ExtensionUIContext`，可以扩展协议                                                               |
| 修改 pi  | 只能 fork 后自行构建                                                                                                                                                                                         | 按代价从低到高：inline extension → SDK 参数 → patch-package → fork                                            |
| 多会话   | 每个会话一个进程                                                                                                                                                                                             | 一个进程里可以有多个会话，每个会话有自己的 `cwd`                                                              |
| 版本耦合 | 协议面窄，相对稳定                                                                                                                                                                                           | API 面宽，升级更容易出问题。percho 把版本钉死，并维护一份升级清单                                             |
| 隔离性   | 天然隔离                                                                                                                                                                                                     | 取决于放在哪个进程（见 D3）                                                                                   |

两个容易误解的事实：

- 本机装的 `pi` 不是二进制，而是一个 shell 启动脚本，最终用 Node 跑 npm 包。真正的单文件二进制要靠 Bun 编译（`build:binary`），需要按平台分别打包和分发。
- 如果以后需要 RPC，可以用 `utilityProcess.fork()` 跑 pi 包导出的 `./rpc-entry`，直接用 Electron 自带的 Node，不必附带额外的二进制。

**决定**：选 SDK。pi 版本钉死（当前是 1.8.0），所有 pi 类型只在 backend 的适配层出现（见 CLAUDE.md 边界第 3 条）。等协议稳定后，RPC 可以作为另一种传输方式接入，但不是主路线。

---

## D3. 后端放在独立进程，不放 Electron main

percho 把 SDK 直接跑在 main 进程里，能用，但有几个问题：

- 加载会话 JSONL、用 jiti 编译用户的 TS 扩展、执行压缩、处理大段工具输出，都会阻塞 main 的事件循环，整个窗口会跟着卡住。
- 用户扩展是任意代码。放在 main 里就拥有 main 的权限，一旦死循环或崩溃，整个应用都会挂掉。

**决定**：后端是一个纯 Node 包（`packages/backend`），不依赖任何 Electron API。到 Electron 阶段，它跑在 `utilityProcess` 里，由 main 负责拉起和监控。

---

## D4. 后端按"远程服务"设计（远程优先）

**需求**：以后要支持把 agent 部署在服务器或另一台电脑上，用一个纯客户端来操作。前期不做远程，但设计上从第一天就预留。

**决定**：本地运行就是"连到 localhost 的远程"。下面这些约束已经写进 CLAUDE.md 并在第一版里实现：

1. 协议的每个字段都可以 JSON 序列化，跨边界只有异步消息。前端不做任何文件 IO，选文件夹、补全、diff 都走后端 API。
2. 前端只依赖 `AgentClient` 接口。现在用 WebSocket 实现，以后可以加 IPC 实现。
3. 每个对象都带环境身份。路径对客户端是不透明字符串，只能显示，不能做 IO。
4. 事件流带递增 seq，后端保留回放缓冲区。客户端断线后先补收漏掉的事件，补不上就拿完整快照。
5. agent 的生命周期不依赖客户端：客户端断开，任务照常运行；待决的审批和弹窗由后端持有，重连后可以继续回答。
6. 命令幂等：客户端为每条命令生成 `clientMessageId`。
7. 配置和凭证按环境区分，远端有自己的 provider key。
8. backend 不依赖 Electron；协议有版本号，连接时握手。

**以后再做**：

- 传输层、常驻进程与部署：已在 D25 确定方案，待实现。
- 远端运行时的安装和升级。
- 多个客户端同时连接时的占用规则。
- 远端文件浏览和终端。

注意：最省事的远程方式是 `ssh host pi --mode rpc`，但这样会丢掉 Argon 在后端加的所有能力。所以要远程化的是 Argon 的后端，而不是 pi 本身。

---

## D5. 前期在浏览器里开发，不急着上 Electron

**决定**：开发阶段的组合是：后端用 `tsx watch` 运行，前端用 Vite 开发服务器，二者通过本地 WebSocket 通信（`npm run dev`）。

**好处**：

- 开发循环快。
- 顺便验证了"纯客户端 + 远程后端"这条路。
- 以后做 web 端或手机端，前端基本不用改。

**浏览器里做不到、需要变通的事**：

| 能力                                       | 当前做法                                       |
| ------------------------------------------ | ---------------------------------------------- |
| 选择项目文件夹                             | 由后端提供目录浏览（`fs.listDir`）             |
| 拖拽或附加文件                             | 浏览器拿不到路径，只能上传文件内容（待实现）   |
| 在 Finder 或编辑器中打开                   | 本地开发时由后端执行 `open` / `code`（待实现） |
| 系统通知                                   | 用 Web Notification（待实现）                  |
| 托盘、全局快捷键、自动更新、深链接、钥匙串 | 到 Electron 阶段再做                           |

**安全**：本地 WebSocket 服务能执行 shell，所以必须：

- 只监听 127.0.0.1；
- 校验 Host 头（防 DNS rebinding）；
- 校验 Origin 白名单；
- 第一帧必须携带 token。

第一版已经全部实现。

**风险**：Electron 打包的坑不能拖到最后才处理，具体包括：pi 是纯 ESM，打包时还涉及 worker 文件、photon 的 wasm、jiti 动态加载、asar 解包，以及 Node 版本必须 ≥ 22.19。应该尽早做一个最小的 Electron 壳，打一次正式包跑通（见 [roadmap](roadmap.md) 阶段 2）。

---

## D6. 传输方式：先用 WebSocket，IPC 以后再说

到 Electron 阶段时有两种选择：

- **继续用本地 WebSocket（带 token）**：只需要一套传输，浏览器和 Electron 行为完全一致。
- **改用 MessagePort / IPC**：不占端口，也不需要 token，攻击面更小。

前端只依赖 `AgentClient`，所以这个决定可以推迟。默认倾向是先继续用 WebSocket，真有需要再加 IPC 实现。

---

## D7. 修改 pi 的优先级

**决定**：按下面的顺序选择修改方式，能用前面的就不用后面的：

1. inline extension（例如权限门 `backend/src/permissions.ts`）
2. SDK 参数（`customTools`、`ResourceLoader`、`SettingsManager`）
3. patch-package（每次升级都要重新核对，percho 维护了两份补丁）
4. fork

**背景**：pi 默认不审批任何工具调用（security.md 明确写了这一点）。Argon 的审批功能用一个扩展来实现：在 `tool_call` 事件里拦截，再转成 GUI 交互。

---

## D8. UI 技术栈

- 采用 shadcn/ui（radix-nova 风格，组件以源码形式放在项目里）。
- 状态管理用 zustand。
- 流式 Markdown 渲染用 streamdown，加 `@streamdown/code`（代码高亮）和 `@streamdown/cjk`（中文排版）插件。
- 不用 next-themes：它在 React 19 客户端渲染时会报 script 标签警告。改为自己写的 `useSystemTheme`，跟随系统深浅色。
- 真正的难点在聊天体验，而不在组件库：流式 Markdown、长对话虚拟滚动、支持 @文件和斜杠命令的输入框（percho 用的是 Lexical）。

---

## 参考：percho 的踩坑记录

以下内容来自 percho 的 `docs/sdk.md` / `architecture.md`，基于 pi 1.5.1。对 Argon 的影响已在第一版中处理或记入 TODO。

- `AgentSession.dispose()` 不会发出 `session_shutdown`，导致 MCP 的 stdio 子进程残留。Argon 的处理：使用 `AgentSessionRuntime.dispose()`。
- `agent_end` 之后仍可能自动重试、压缩或续跑。判断一轮真正结束要以 `agent_settled` 为准。
- 会话数据并不只有一份事实源，需要区分：JSONL 会话树、模型实际看到的上下文（可能已压缩）、UI 投影。不能用模型上下文重建 UI 历史。
- `isIdle` / `isStreaming` / `pendingMessageCount` 不足以证明会话"真正空闲"。percho 为此通过补丁加了 `tryAcquireIdleLease()`。Argon 以后做后台维护（自动卸载、reload）时会遇到同样的问题。
- percho 的其他补丁：`retryLastFailedTurn`、可选的压缩策略、请求前暂停。它们说明这几项能力 SDK 原生不提供。

其他社区 GUI 方案也可以参考：pi-desktop（tanRdev / FaqFirebase，其中有的走 RPC）、piCode（RPC）、pi-gui（SDK）、Pilot（SDK）。

---

## D9. MCP 状态靠补丁暴露（第一个 pi 补丁）

**问题**：pi 内置 MCP 扩展的服务器状态（连接状态、错误、是否需要登录、工具列表）都在扩展闭包里。非 TUI 模式下，`/mcp` 只输出纯文本；完整的管理界面要靠 TUI 的 `ctx.ui.custom()`。按 D7 的优先级逐项排查：inline extension 只能看到已注册的工具；SDK 参数（`createMcpExtension` 的选项）拿不到配置和连接状态，因为 `loadMcpConfig` 没有导出。

**决定**：用 patch-package 给 `dist/extensions/mcp/index.js` 打一个约 60 行的补丁。补丁不改变 MCP 的行为，只在 `pi.events` 上加三个通道：

- `argon:mcp:state`：每次 `emitChange` 时发出一份结构化快照；
- `argon:mcp:request-state`：请求立即发出一份快照；
- `argon:mcp:action`：执行 reconnect / enable / disable / signin / signout / exposure，复用扩展内部的 `runAction` / `setExposure`。登录时需要的 `McpUi`（`status` / `redirectUrl`）由 Argon 实现：`redirectUrl` 变成一个 `oauth` 交互，由前端打开链接。

另外，`openUrl` 通过 SDK 参数设成 no-op，backend 永远不在自己的机器上开浏览器（D4）。

被否决的方案：

- 解析 `/mcp` 的文本输出：太脆弱。
- 做一个通用的"无头 TUI"桥接 `ctx.ui.custom()`：工作量大，而且做出来是终端风格的界面。

**什么时候重新评估**：每次升级 pi 都要检查补丁；如果官方提供了 MCP 状态接口（可以考虑提 PR），就删掉补丁。

## D10. Argon 数据与 pi CLI 隔离

全局 SDK 数据放在 `$ARGON_HOME/agent`（默认 `~/.argon/agent`），项目配置目录使用 `.argon`。不自动迁移 pi 的配置、凭据或历史，移除 ARGON_PI_AGENT_DIR 覆盖。
入口在加载 SDK 前覆盖进程内的 PI_CODING_AGENT_DIR 和 PI_CODING_AGENT_SESSION_DIR，避免 SDK 内部会话创建、列举及扩展回退到 CLI 目录。
SDK 参数无法统一修改项目资源、MCP、信任记录的 CONFIG_DIR_NAME，故补丁增加 PI_CONFIG_DIR_NAME 覆盖；Argon 固定为 .argon，普通 pi 默认行为不变。升级 pi 时需验证此补丁。

## D11. 项目信任由 Argon 处理

**决定**：Argon 在加载项目资源时自行判断信任状态，会话加载不等待用户回答。信任状态未决时，先按不信任模式加载会话，由 GUI 的横幅询问用户。Argon 跳过 pi 的 `project_trust` 扩展事件，信任决定通过 `projects.setTrust` 提交。

**2026-11-26 修订**：不再跳过 `project_trust` 事件。pi 在加载项目资源前会先加载用户级扩展，并通过 `resolveProjectTrust({ extensionsResult })` 交给宿主；Argon 用这些扩展按 pi 的顺序判断：本会话的“仅本次”选择 → 第一个回答 yes/no 的 `project_trust` 处理器（`remember: true` 时写入信任记录） → 已保存的决定 → 默认值。处理器拿到的是无 UI 的上下文（`hasUI: false`），因为会话加载仍然不等待用户回答。GUI 在信任菜单里显示是哪个扩展做的决定（`ProjectTrustInfo.decidedBy`）。“仅本次”的决定仍只在内存里，与 pi 的 session-only 语义一致。

## D12. 前端 i18n

**决定**：使用 i18next 和 react-i18next，同步加载内置的英文和简体中文词条。语言偏好保存在客户端的 localStorage 中，同一个后端可同时服务使用不同界面语言的客户端。后端、pi 和扩展提供的原始文本暂不翻译。

## D13. 工具预设与工具显示

**背景**：pi 的工具体系可能大改。Argon 要支持多套“工具预设”：传统模式（read / write / edit / bash 等分开的工具）、pi 的 codemode、codemode only，以后还可能参考第三方 Codex 风格扩展的几种模式（Structured、Code、TS Notebook、VM Code，工具是 `exec_command`、`apply_patch`、`exec`、`notebook` 等）。每种预设有自己的工具，也要能控制这些工具怎么显示。此前 Argon 对工具的假设是写死的：前端按工具名写摘要、只有 edit/write 有 diff、`READ_ONLY_TOOLS` 固定、“始终允许”规则只认 bash、嵌套调用一律丢掉。

**决定**（2026-12-02：预设扩充为用户自定义的"模式 + 提示词 + 工具"，模式可由扩展提供，见 D29）：

1. **预设是 backend 概念**，负责：启用哪些工具、如何配置 pi（例如 `defaultTools`、`codemode.mode`）、审批策略。全局设置给出默认预设；每个会话可以单独切换，存在会话文件里（与权限模式相同），在两轮之间生效。切换会改变工具列表和系统提示词，下一次请求的缓存会全部失效。
2. **显示描述由 backend 给出，前端按类型渲染，并可按工具覆盖**。backend 的 presenter（`backend/src/tool-display.ts`）把每个调用映射成显示描述 `ToolDisplay`：类型、标题、摘要，以及该类型需要的字段，随 `tool_started` 事件和历史投影下发。类型按语义划分，不按工具名：`shell`、`file_read`、`file_change`（一开始就支持多文件，以容纳 `apply_patch`）、`search`、`script`（带子调用）、`generic`。前端为每种类型提供渲染器；遇到不认识的类型，就用描述里的通用字段（标题、摘要、参数、输出）显示成通用卡片。需要特别定制时，前端可以按“来源 + 工具名”注册专门的渲染器，覆盖按类型的默认渲染。
   这样，新工具只要能归入已有类型，前端不用更新就能完整显示；只有出现新的界面形态时才要更新前端。版本不一致时只会降级，不会显示不出来。
3. **backend 给每个调用附上来源标识**（`source`，取自 pi 的 `ToolInfo.sourceInfo.source`，例如内置工具、`npm:<包名>`；工具已不存在时为空，只是字符串），供前端的覆盖渲染器区分不同预设里的同名工具。
4. **presenter 是所有预设共用的**，按来源和工具名查找，与当前启用哪个预设无关。会话可能中途切换过预设，旧调用也必须能正确显示。预设只能调整显示偏好（例如子调用默认展开还是折叠）。
5. **嵌套调用是一等公民**：`ToolCallState` 记录 `parentToolCallId`，`translate` 不再丢掉嵌套事件，`script` 卡片下列出子调用，每个子调用用各自的渲染器显示。
6. **需要文件读写的部分仍在 backend 计算**（diff 预览、write diff 持久化，见 `write-diff.ts`），前端只显示。
7. **审批不再细化**：按命令文本做静态判断覆盖不了 bash 的各种写法，权限控制以后交给沙箱（见路线图“沙箱”一节）。审批维持现有的基本机制，codemode 的嵌套调用继续随父调用一起审批。

**考虑过的方案**：

- 纯前端按工具名映射：每出现一个新工具（包括用户在 backend 上安装的任意扩展带来的工具）都要更新前端，远程 backend 与前端版本不一致时，新工具只能显示成通用卡片。
- 纯 backend 描述、前端不能覆盖：表达能力受限于类型词汇表，个别工具想做精致的显示也得先扩充协议。

最终采用折中：backend 描述为主，前端可以覆盖。

## D14. 最小 Electron 壳的打包布局

**决定**：electron-vite 构建 main、独立 backend 入口和复用的 web renderer，electron-builder 输出安装包。pi 与第三方运行时依赖不做 JS 合并，保留 npm 包布局。main / renderer 在 app.asar 中；backend 入口、动态 chunk 和 node_modules 显式 asarUnpack，utilityProcess 从 app.asar.unpacked 的真实路径启动。desktop 只声明 `@argon/*` 依赖：Vite 编译 `@argon/*` 的 TS 源码，其他裸导入一律外置；第三方运行时依赖由 electron-builder 经 workspace 从 backend 收集，不在 desktop 重复声明。

**原因**：正式打包冒烟发现，以 asar 内部包路径作为子进程 cwd 会报 ENOTDIR；图像和 Codemode worker、Photon / QuickJS WASM、jiti 也依赖真实文件布局。先整体解包运行时依赖，避免开发模式正常但安装包丢文件或动态加载失败。缩减解包范围和安装包体积留到有完整打包回归后进行。

**传输与页面来源**：按 D6 保留 WebSocket，后端绑定 loopback 随机端口，通过父子进程消息回报 main；main 注入每次启动生成的 token。生产 renderer 使用标准、安全的 `argon://app` 自定义协议，因此可以精确校验 Origin，无需允许 `file://` 的 `null` Origin。页面只使用现有 AgentClient，无 preload API。开发模式只允许 Vite 的精确 Origin。

**生命周期**：CLI 和 utilityProcess 共用纯 Node 的 `startBackend()`。退出先停止连接，再 dispose registry；main 等待退出，超时强制终止。崩溃后最多重启三次并保留连接地址，前端复用既有重连和快照恢复逻辑。运行中的任务仍会中断，不声称能续跑。

**验证范围**：macOS arm64，Electron 45.5.0 / Node 24.22.3；安装包和独立配置冒烟。具体命令、布局和未完成项见 [desktop.md](desktop.md)。签名、公证、更新及其他平台验证仍在阶段 2。

## D15. 沙箱方案

**状态**：macOS 已实现（2026-11-26），Windows 和 Linux 暂缓。调研细节见 [sandbox.md](sandbox.md)。

**背景**：按命令文本做静态审批覆盖不了 bash 的各种写法（D13 第 7 条），安全边界要交给操作系统。pi 不提供沙箱，只推荐把整个进程放进容器或虚拟机，这不适合作为桌面应用的默认方案。

**方向**：

1. **用 inline extension 做 tool 级沙箱**（遵循 D7）。参照 pi 社区扩展的做法：注册同名 bash / powershell 工具，在 `createBashToolDefinition(cwd, { operations })` 里换成沙箱化的 `BashOperations`，接管 `user_bash`，在 `tool_call` 里检查 read / write / edit 的路径。codemode 的嵌套调用最终也走这些工具，自然被覆盖。沙箱在 backend 所在机器上生效，远程 backend 同样适用（D4）。
2. **macOS 用 `@anthropic-ai/sandbox-runtime`**（Seatbelt + 沙箱外的域名代理）。Claude Code 和最流行的 pi 沙箱扩展都基于它，Apache-2.0，可作为库调用。它自称 Beta，API 可能变化，封装在 backend 一处，升级时只改那里。
3. **Windows 分档，按可用性自动选择，结果在 UI 上明确标出**：
   - MXC（Win11 24H2 / 25H2 的较新 build）：不需要管理员，隔离最完整。首选。
   - srt 的 Windows 后端（专用本地账户 + restricted token + WFP，需要一次 UAC 安装）：相当于 Codex 的 elevated 方案，覆盖不支持 MXC 的机器。srt 本身也有实验性的 MXC 后端（要求 Node 24+，桌面版 Electron 45 自带 Node 24，满足）。
   - 都不可用：不进沙箱，退回现有审批，界面上持续提示“未隔离”。不做 Codex unelevated 那种只靠环境变量挡网络的方案，它提供的是虚假的安全感。
   - Windows 上优先用 pi 的 powershell 工具；MXC 下 Git Bash / MSYS2 会崩。
4. **审批只在越界时介入**：沙箱内的命令自动放行；需要写工作区外、访问白名单外的域名，或要求不进沙箱重试时，经 `InteractionBroker` 询问。批准后可以只放开对应的路径或域名（本会话 / 本项目 / 全局），也可以不进沙箱重试一次。与现有权限模式合并设计。
5. **默认策略**：
   - 写：cwd、临时目录和用户添加的目录。
   - 写保护：`.git`（含 `gitdir:` 指向的目标，以及 hooks / config）、`.argon/`、shell rc 文件。
   - 读保护（几家默认都不限制读，必须补上）：`$ARGON_HOME`（尤其 `agent/auth.json`）、`~/.ssh`、云厂商凭据目录。
   - 网络：默认关闭或只开空白名单，由用户添加域名。
6. **沙箱起不来时 fail-closed**：明确报错并退回审批，不静默降级（Claude Code 默认静默降级，这是反面教材）。

**已知限制（要写进用户文档）**：

- MCP 服务器进程、其他扩展自己启动的子进程不受沙箱约束。这是 tool 级隔离的固有局限，要覆盖它们只能把整个 backend 放进沙箱。
- 域名白名单只看主机名，存在 domain fronting；宽泛的白名单（例如 `github.com`）可被用来外传数据。
- 放开 Unix socket（尤其 Docker socket）等于放开整台主机。
- srt Windows 后端有若干已知缺口（DNS、SMB、WSL 流量不受限等），见 sandbox.md。

**考虑过的方案**：

- 整个 pi 进程放进容器、Docker Sandboxes、OpenShell：隔离最彻底，但桌面用户要装 Docker，路径映射、性能和 GUI 体验都差。可以作为以后的可选模式。
- Gondolin 微虚拟机（pi 官方示例）：依赖 QEMU，只路由内置工具，扩展工具仍在宿主上运行。
- 直接依赖社区扩展：carderne 的 pi-sandbox 不支持 Windows；yuru7 的支持 Windows，但不隔离网络、不限制读。Argon 要和 InteractionBroker、权限模式深度整合，自己实现一个 inline extension 更合适，两者的实现可以参考。

**第一版实现（2026-11-26）**：

- 只实现 macOS。`EnvironmentInfo.sandbox` 报告后端机器的支持情况：Windows / Linux 上 `supported: false`，"ask" 模式不可用，会话一律按 "auto" 运行。界面上 Ask 选项置灰，backend 拒绝切换到 "ask"；已保存的 "ask" 和 `ARGON_PERMISSION_MODE=ask` 都按 "auto" 处理。Windows 的分档方案留到以后。
- 沙箱只在 "ask" 模式下生效。"auto" 模式不进沙箱，与 pi 的默认行为一致。
- `argon-sandbox` inline extension（`backend/src/sandbox.ts`）注册同名 bash 工具，给它加一个 `dangerouslyDisableSandbox` 参数。在 "ask" 模式下，命令通过 sandbox-runtime 的 Seatbelt 包装执行，不再询问。命令失败时会附上违规说明，提示模型可以请求在沙箱外重试；请求在沙箱外运行一律询问，saved rules 不覆盖它，"本会话允许" 只对本会话有效。codemode 的嵌套调用请求在沙箱外运行时也会单独询问，不随父调用放行。
- 文件策略在 `backend/src/sandbox-policy.ts`，按会话的 cwd 单独生成，每次调用都传给 `wrapWithSandbox`；read 类工具和 write / edit 在 `tool_call` 里用同一份策略检查（解析符号链接）。
- 网络代理由 sandbox-runtime 全局持有，未知主机通过 ask 回调发起 `network_access` 交互。请求无法可靠归属到会话：只有一个会话在执行沙箱命令时就问它，否则问最近启动命令的会话并记日志。允许的域名保存在 `ArgonSettings.sandbox.allowedDomains`，设置页可以移除。
- 后端启动时初始化沙箱；失败时 `sandbox.reason` 写明原因，bash 在 "ask" 模式下拒绝执行，不降级。
- 其他扩展提供的执行类工具（例如 `exec`）不在沙箱内，"ask" 模式下仍按其他工具询问。

## D16. 项目设置、MCP 配置与会话置顶

**状态**：设计于 2026-11-27。

**背景**：侧栏的“项目”（`ProjectPrefs`，存 `$ARGON_HOME/projects.json`）和设置页的 “This Project”（当前会话 cwd 下的 `.argon/settings.json`）是两套概念；权限模式、工具预设只能全局设置；MCP 服务器只能手写 mcp.json，面板上的启用/停用直接改文件，影响所有对话。

**决定**：

1. **侧栏项目就是 Argon 的项目。** 设置页的项目范围编辑的是某个侧栏项目，可以从项目右键菜单“项目设置…”直接进入，不依赖当前打开的会话。项目路径用 `canonicalProjectPath` 规范化。
2. **项目设置分两层，按“仓库能不能决定它”划分：**
   - 仓库里的 `<cwd>/.argon/`（可提交、可共享，项目受信任才生效）：pi 设置（`settings.json`）和项目自带的 MCP 服务器定义（`mcp.json`）。
   - backend 机器上的 `$ARGON_HOME/settings.json` 的 `projects[<canonical cwd>]`（私有，不需要信任）：权限模式、工具预设、新对话默认开启哪些 MCP 服务器。仓库不能把自己设成“全部执行”，这与 pi 禁止项目 mcp.json 写 `auth` 是同一个理由。
   - 取值顺序：会话自身 > 项目 > 全局（权限模式仍是 `ARGON_PERMISSION_MODE` 最优先）。设置页的项目范围把两层放在一页，逐项可恢复为全局值，并标明存放位置。
   - 不放进 pi 的 `agent/settings.json`：那是 pi 的文件，结构随 pi 版本变化。
3. **MCP 配置有设置页入口。** 全局 mcp.json 可增删改服务器（stdio：command / args / env / cwd；HTTP：url / headers），也可直接编辑 JSON；项目的 `.argon/mcp.json` 在项目范围里编辑（不能写 `auth`，与 pi 一致）。读写复用 pi 的 `extensions/mcp/config.js`（`loadMcpConfig` / `addMcpServerConfig` / `removeMcpServerConfig` / `updateMcpServerConfig`），像 llama 扩展一样按文件 URL 引入，不加补丁。配置变化后，受影响的已加载会话按 `projects.setTrust` 的方式重新加载（运行中的等本轮结束）。
4. **“默认开启”与“本对话开启”分开。** mcp.json 的 `enabled` 是全局默认，项目可在私有设置里覆盖（`projects[cwd].mcpServers[name]`）。对话里的开关只作用于该对话，存为会话自定义条目 `argon.mcp_servers`（`{ [name]: boolean }`），重新打开时恢复。实现用 `createMcpExtension` 的 SDK 参数：`loadConfig` 在 pi 的默认加载结果上依次叠加项目默认和会话条目；`updateConfig` 对 `enabled` 写会话条目，对 `exposure` 仍写文件。被关闭的服务器在该对话里不启动。改了默认值后，已在对话里手动拨过的服务器保持原样。
   扩展用 `pi.registerMcpServer` 注册的服务器不经过 `loadConfig`，pi 切换它们时也不调用 `updateConfig`。现有补丁因此多加两个选项：`registeredServerConfig(name, config)` 在创建这类服务器时让宿主叠加会话条目和项目默认，`updateRegisteredConfig(entry, patch)` 在切换时通知宿主写会话条目（2026-11-27）。考虑过不打补丁、在会话启动后由 Argon 再发一次“停用”：服务器会先启动再关闭（白起子进程、可能闪出登录提示），还要处理竞态，否决。
5. **会话可以置顶。** 置顶记在 `$ARGON_HOME/session-prefs.json`（与 archived 同处，按置顶时间排序），协议 `sessions.setPinned`，`SessionSummary.pinnedAt`。侧栏顶部单独的 Pinned 分区，置顶的会话不再出现在项目分组里；归档会同时取消置顶，删除会清除记录。

**考虑过的方案**：

- 权限模式等写进仓库 `.argon/`：仓库能放宽自己的权限，否决。
- 对话里的开关直接改 mcp.json（现状）：一个对话的选择影响所有对话。
- 扩展补丁导出 `loadMcpConfig`：按文件 URL 引入即可，不必扩大补丁。

**2026-11-30 补充：项目级权限。** `ArgonProjectSettings` 新增可选的 `permissionRules` 和 `allowedDomains`，与全局的规则、域名取并集（只增不减）。审批卡片的“始终允许”仍写全局；设置页在项目范围下可以把某条全局规则或域名改为只在本项目生效。沙箱代理无法区分并发命令属于哪个会话时，只用全局域名。新增可选字段，不升协议版本。

## D17. GPT 用 apply_patch 修改文件

**状态**：设计于 2026-11-28。调研见 [tool-modes-comparison.md](tool-modes-comparison.md)。

**背景**：GPT-5 及以上的模型是用 Codex 的 `apply_patch` 格式训练的，用它改文件比用 pi 的 edit / write 更稳定。第三方 Codex 风格扩展提供的 `apply_patch` 是独立的 Rust 程序，不经过 Argon 的审批预览和沙箱检查。

**决定**：

1. **自己用 TS 实现，作为 inline extension 注册。** 文件是 `backend/src/apply-patch.ts`，解析和四级模糊匹配直接用 opencode 的 `packages/util/src/patch.ts`（MIT，见 D18 的 `vendor/opencode-patch`），Lark 语法取自 Codex（Apache-2.0）。工具声明 `constrainedSampling: { type: "grammar", variants: { openai_lark } }`，支持语法工具的 provider 会把它作为 grammar 工具发给模型，其他 provider 退回成 JSON 参数 `{ input }`。注册为 `builtin:apply-patch`，标记 `replaceable`：可以用 `-builtin:apply-patch` 关闭，第三方的同名工具会替换它。
2. **两阶段执行。** `planPatch` 先在内存里校验全部文件并算出每个文件改后的内容，然后才写盘；任何一个文件校验失败，就一个文件都不写。审批预览和执行用的是同一个 `planPatch`；执行时会重新计算一遍，因为审批期间文件可能已经变了。
3. **审批和沙箱规则与 edit / write 一致。** "ask" 模式下，补丁涉及的所有路径（包括移动的目标路径）都通过 `SandboxPolicy.canWrite` 才自动放行，否则就询问，审批卡片显示完整的多文件 diff，一次审批。补丁解析不了时直接询问。
4. **协议改成按文件给 diff。** `ToolCallState.diffs`、`tool_diff`、`tool_ended` 和 `tool_approval` 里原来单份的 `diff: string` 都换成 `FileDiff[]`（`{ path, diff }`），`path` 与 `display.files[].path` 对应。`PROTOCOL_VERSION` 升到 2。已保存的会话里旧格式（`details.diff`、`argonNestedDiffs` 的字符串值）仍然能读。
5. **按模型切换，与工具预设并列。** `isGpt5Family`（规则参考 opencode：id 包含 `gpt-`，排除 gpt-4 和 oss）为真且 `ArgonSettings.gptApplyPatch` 打开（默认打开）时，激活 `apply_patch`，停用 edit / write；其他情况反过来，但只恢复由这一步停用的工具。加载会话、切换预设、切换模型、reload、修改设置之后都会重新核对一次；正在运行时就等这一轮结束，所以从下一轮开始生效。

   **2026-11-29 修订：去掉独立开关。** `gptApplyPatch` 和 `builtin:apply-patch` 的扩展开关效果相同（没注册 `apply_patch` 时本来就不会切换），设置页只保留扩展开关。apply-patch 不归入 OpenAI 专属组，也不受 `openaiFeatures` 控制：它是否适用取决于模型族，与 provider 无关，经 OpenRouter 等使用的 GPT-5 同样适用。backend 仍认 `gptApplyPatch`，兼容旧客户端，启动时把 `false` 迁移成停用该扩展，再写回 `true`。协议不变，不升版本。

   **2026-11-30 修订：改为按 provider 切换，归入 OpenAI 专属组。** 不再用 `isGpt5Family` 按模型族判断，改为和 D20 的其他 OpenAI 专属扩展一样由 `openaiFeatures` 决定：`openai` 时仅当前模型 provider 为 `openai` / `openai-codex` 才激活 `apply_patch`，`on` 时对所有模型激活。代价是经 OpenRouter 等第三方 provider 使用的 GPT-5 默认不再用补丁工具，需要时改成“所有模型”。好处是设置页只有一套规则，用户不必理解“按模型族”和“按 provider”的区别。切换时机（下一轮生效）和只恢复由这一步停用的工具的规则不变。

   **2026-12-05：** 切换逻辑改由 D29 修订第 1 条的 `editTool` 处理，`apply_patch` 与 edit / write 强制互斥，不再是 `applyToolSet` 里的特例。

**考虑过的方案**：

- 直接用第三方扩展的 Rust `apply_patch`：不经过沙箱，也没有审批预览，否决。
- 接管 provider，由 Argon 发送 custom tool：pi 的 `constrainedSampling` 已经能做到，没必要。

## D18. 部分引入第三方代码（vendor）

**状态**：设计于 2026-11-28。

**背景**：经常只需要某个包或项目里的一部分功能（例如 opencode 的补丁解析、narumitw 扩展里的生图请求），或者只需要很小的改动。整包安装会带上用不到的依赖（终端 UI、effect、其他第三方扩展等），桌面打包版也没有 npm，用户装不了 pi 包；fork 整个项目维护成本又太高。

**决定**：

1. 放在 `packages/backend/vendor/<name>/`，只取用到的文件。这些代码会用到 pi 的类型，按边界规则只能放在 backend 里；它们是普通源码，随 backend 一起打包。
2. `vendor.json` 记录来源（`npm:` 或 `github:`）、基线版本（npm 版本号或 commit）、本地路径到上游路径的映射和改动说明；`LICENSE` 原样保留。不保存上游原样副本：npm 版本和 commit 都不可变，需要时重新下载。
3. 同步用三方合并：`npm run vendor -- sync <name>` 对每个文件执行 `git merge-file 本地 旧基线 新版本`，上游改动自动合入，冲突留标记并以非零退出。`check` 列出有新版本的 vendor，`diff` 显示我们相对基线的改动（不另存 patch 文件）。
4. 改动尽量小，能放进 Argon 自己的文件（不在 `files` 映射里，同步时不动）就不改上游文件；必须改的行加 `// Argon:` 注释。`src/` 不参与 Biome 格式化，保持上游风格，否则每次合并都会冲突。
5. 改 pi 本身仍按 CLAUDE.md 的优先级（inline extension > SDK 参数 > patch-package > fork）；vendor 用于第三方扩展和其他项目的代码。

第一个例子是 `vendor/opencode-patch`：opencode 的 `patch.ts` 原样引入，只改了一行 import，把 `effect` 换成 Argon 的 `effect-lite.ts`（只实现了它用到的 `Result` 和 `Schema.TaggedError`）。

第二个例子是 `vendor/codex-imagegen`（`@narumitw/pi-codex-imagegen`）：上游文件一行不改，终端菜单用替身 `menu.ts` 占位，设置用替身 `settings.ts` 改读 Argon 设置，`/codex-imagegen` 命令由 `backend/src/codex-imagegen.ts` 包一层 ExtensionAPI 过滤掉。

第三个例子是 `vendor/codex-compact`（`@narumitw/pi-codex-compact`）：上游文件同样不改，设置经工厂自带的 `settingsRuntime` 选项接到 Argon 设置。上游没有按 `noUncheckedIndexedAccess` 写，为了不逐行改上游，backend 只经 Argon 自己的 `entry.js` / `entry.d.ts` 引用它，backend 的 tsconfig 排除这个目录，另用 `vendor/codex-compact/tsconfig.json`（关掉这一项）检查上游代码，`entry.check.ts` 保证声明与实现一致。以后的 vendor 遇到同样情况照此处理。

**考虑过的方案**：

- 整包依赖 + patch-package：仍然要带上全部依赖，打包版也装不了用户包。
- 移植时按 Argon 风格重写（D17 最初的做法）：几乎每一行都和上游不同，上游一更新合并就冲突，等于 fork。
- git subtree / submodule：拉进整个仓库，只用一个文件时代价太大。

## D19. Codex 联网搜索

**状态**：实现于 2026-11-28。

**决定**：按 D18 vendor `@howaboua/pi-codex-web-run` 的请求、schema、认证和 HTTP 文件，作为 `builtin:codex-web-run` inline extension 提供 `web_run`。不引入整套 conversion、终端渲染或 pi CLI 配置。Argon 的适配层经当前 backend 的 ModelRegistry 解析 Codex 凭据，即使聊天使用其他 provider 也保持该认证来源；由 Argon 设置控制工具曝光，并在执行时再次检查开关。关闭会话会取消请求，每次搜索设置两分钟超时。

前端从持久化工具文本中的来源标题/链接或 JSON 结果生成卡片，不增加会话状态来源。搜索沿用现有工具审批；网页读取发生在 Codex 服务端。搜索请求使用稳定 session ID，来源文本可在本地重开后显示，但服务端 ref_id 的有效期由服务端决定。

**边界**：该实现调用 Codex 的 `/alpha/search`，不把它视为公开 Responses API 的兼容承诺。暂不向主聊天请求注入托管 `web_search`，避免把功能限定在 OpenAI 模型并额外扩展 provider 事件处理。后续可在相同工具入口增加公开 API 后备实现。

## D20. 统一 OpenAI 专属功能策略

**决定**：生图、联网搜索、服务端压缩由单一 `openaiFeatures` 配置控制，值为 `off`（强制关闭）、`on`（强制开启）、`openai`（仅当前模型 provider 精确为 `openai` 或 `openai-codex`）。默认 `openai`，替代此前三个独立布尔字段；旧配置缺少该字段时也采用此默认值，不再读取独立开关。强制开启只控制功能是否允许，仍受登录、额度与上游接口能力限制。

每个扩展实例按自己的会话模型判断；生图/搜索在模型切换及设置修改时更新曝光，并在执行时重新检查。压缩的 settingsRuntime 按会话独立创建并实时读取统一设置。自动压缩本身的 pi 开关、GPT apply_patch 策略不属于这三个专属功能，保持原有配置。

**2026-11-29 修订：只管范围，开关交给扩展。** `off` 与把三个 codex-* 扩展都停用效果相同，设置页因此只提供“仅 OpenAI”（`openai`）和“所有模型”（`on`）两档，各功能的开关由扩展自己负责。backend 仍接受 `off`，兼容旧客户端，启动时把它迁移成停用三个扩展、范围改回 `openai`；只有旧客户端或尚未迁移的旧 backend 留下 `off` 时，界面才显示这一项。协议不变，不升版本。

**2026-12-05：** 各扩展不再自己判断范围；`openaiFeatures` 只定义“OpenAI 范围”，由会话的调和函数统一应用，预设可逐项覆盖（见 D29 修订第 2–4 条）。

## D21. 对话按"轮"折叠，字体分三种

**背景**：多轮对话里，中间的思考、说明和工具调用让记录拉得很长，翻回以前的回答要滚很久。Codex 和 Claude Code 的做法是：最终回答开始输出时，把这一轮前面的过程折叠成一行。

**决定**：

1. **轮次是前端的投影，不是新状态**：`web/src/lib/turns.ts` 把一条用户消息之后连续的 assistant 条目合为一轮。最后一条 assistant 消息里、最后一个工具调用之后的文本是"回答"，其余（思考、中间说明、工具调用）是"过程"。这只是对 `SessionState` 的纯函数视图，用户的展开/折叠选择只存在前端内存里，不违反"会话状态只有一个来源"。
2. **折叠时机是显示偏好，三选一**（设置 → 通用 → 工作过程，像主题一样存在 localStorage，见 `web/src/lib/process-fold.ts`）：
   - **回复后折叠**（默认，接近 Codex）：运行中过程展开，这一轮结束且有回答时折叠成一行（"已处理 1m 12s · 读取 4 个文件 · 运行 3 条命令"）。运行中不能按"最后一个工具调用之后的文本"判断回答：两个工具之间的说明在下一个调用到来前看起来和回答一样，原先一出现就折叠，会让过程反复折叠又展开。Codex 靠 OpenAI 的 `phase`（commentary / final_answer）区分，pi 只在文本块结束时把它写进 `textSignature`，流式中拿不到，其他提供方也没有，所以统一等这一轮结束。
   - **始终展开**（Claude Code）。
   - **始终折叠**（参考 percho）：文本是边界，中间说明和回答始终作为正文显示，把过程切成多段折叠，每段只包含思考和工具调用；运行中最后一段的标题显示计时和当前活动（正在运行的工具、思考中）。开头单独一段已结束的思考不再套一层折叠。
     无论哪种模式，没有回答就结束的轮次（出错、中途停止）都展开，有工具等待审批的段总是展开，用户手动展开/收起的选择优先。虚拟列表按行渲染：标题行、每段过程一行、回答一行。
3. **工具按语义归类汇总**：沿用 D13 的显示类型（`file_read` → 读取、`search` → 搜索、`shell` → 命令、`file_change` → 编辑，其余按工具标题计数）；`script` 按它的子调用计数，所以各种 codemode 不需要单独设计。连续两个以上的普通调用合成一行，点开后逐行显示；文件修改、等待审批、带内联内容（图片、搜索来源）的调用保留卡片样式，不并入合并行。
4. **轮次耗时和输出速度由 backend 记录**：assistant 条目加上 `completedAt`（结束时间）和 `generationMs`（从第一个流式 delta 到结束）。持久化方式沿用 `argon.tool_blocked` 的先例，用 pi 的 custom entry `argon.message_timing`（不进模型上下文，不影响分支和压缩）。早于这一改动的历史没有这两个字段，页脚就不显示时间和速度。
5. **字体分界面、内容、代码三种**，各有字体和字号（默认 13 / 13 / 12.5 px，0.5 px 步进），像界面语言一样存在浏览器的 localStorage 里（D12），并通过 CSS 变量生效。界面字号覆盖 Tailwind 的 `--text-sm` / `--text-xs`，不缩放 rem，所以间距不会跟着变。默认字体改成系统字体栈（Geist 没有中文字形），Geist 仍可在设置里选用。

**2026-11-30 修订：展开态正文化、工具分级展示与底部状态行。** 原先展开后的过程整体右移加左竖线、中间说明文字用浅灰色，运行中又在轮次顶部重复显示“正在读取/正在编辑”状态行，且单独一段思考会被外层折叠头二次包裹。改为：(1) 过程展开或流式输出时与最终回答左对齐，中间说明文字使用与正文一致的字重和前景色，思考内容以 Markdown 渲染；单独一段思考直接渲染，不再套第二层折叠头；默认展开流式运行时不显示顶栏折叠头，只有折叠后及用户手动点开后保留折叠切换条。(2) 工具参数流式生成阶段即在前端推断内置工具的 `ToolDisplay` 类型，消除原始工具名闪烁与布局跳动；动词区分进行中与完成态，目录列举（`ls`）与内容搜索分开统计；`shell` 独立为 `$ command` 终端卡片（运行中内联预览最新输出，报错短输出默认展开），只读探索调用仅在连续 4 次及以上时合并并附带目标文件名预览。(3) 过程内联展开时，各运行中步骤自行表达状态，底部的 `LiveStatus` 只在步骤间隙（等待模型响应、压缩上下文等）出现，避免与步骤行重复。

## D22. 会话里的文件路径可点击，在应用内面板查看

**背景**：Codex、Claude Code 等工具里，改动或提到的文件可以直接点开。终端工具靠 OSC 8 超链接交给系统打开（pi 也是这样），GUI 靠结构化的工具参数和 Markdown 链接。Argon 的 backend 可能在远程，前端不能自己读文件，也不能假设系统能打开 backend 机器上的路径。参考了 percho（同为 pi 的 GUI）：它用 `shell.openPath` 交给系统默认程序，远程只能复制路径，并且丢弃行号。

**决定**：

1. **在应用内查看，内容经 backend 读取**：新增 `fs.readFile { target, cwd? } → FileContent`。`target` 是模型或工具写出来的原样路径，由 backend 解析：相对 cwd、`~`、`file://`、percent 编码、成对包裹符、行号锚点（`:12`、`:12:5`、`#L12-L20`）。文本最多 1 MiB（在换行处截断），图片最多 10 MiB，其余按二进制处理。远程 backend 也能用。
2. **路径解析借用 percho**：`vendor/percho-path-target`（MIT，D18）原样引入；percho 会丢掉行号，Argon 在自己的 `backend/src/path-target.ts` 里先取出行号再交给它。
3. **链接来源**：结构化路径优先（读取、单文件修改的工具行，多文件 diff 的文件名，轮次页脚的改动文件列表），再加上回答里的 Markdown 链接。Markdown 的 sanitize/harden 会丢掉 `a.ts:42`、`file://` 和不带 `./` 的相对路径，所以先用一个 rehype 插件把文件链接包成哨兵 https URL，再在 `a` 组件里拆开，打开面板而不是外部链接对话框。不从普通文字或行内代码里猜路径。
4. **面板**：在对话区右侧（会话标题栏之下，避开 Windows 的窗口按钮），按会话保存。行号、跳到并高亮锚点行、Shiki 高亮（超过 30 万字符不高亮）、虚拟列表；Markdown 可在预览和源码间切换，预览里的相对链接按该文件所在目录解析；从改动处打开时多一个"更改"标签显示 diff。
5. **不做的**：不用 `shell.openPath`（会执行 `.command`、`.app` 等文件）。"在编辑器中打开 / 在访达中显示"留给桌面版，并且只在 backend 是本机时提供，编辑器走 URL scheme 白名单。提示词里约定链接格式也留到后面再定。

2026-11-29：第 4 条的面板扩展为带文件、Git、终端 tab 的右侧面板，见 D26。

## D23. rg / fd：桌面版内置，其他情况固定版本下载或手动上传

**背景**：pi 的 grep / find 工具依赖 ripgrep 和 fd，Argon 自己的 `@文件` 补全（fd）和沙箱（rg）也用它们。pi 的 `ensureTool` 在第一次调用时悄悄从 GitHub 下载最新版：没有进度，版本不固定，国内经常很慢或超时，远程机器也可能连不上外网。两个工具每个平台压缩后合计约 3 MB。

**决定**：

1. **装进 `$ARGON_HOME/agent/bin`，不改 pi**：pi 的 `getToolPath` 先找 agent/bin 再找 PATH，Argon 只要把文件放到位，pi 自己的下载就不会触发（仍作为最后的后备，不设 `PI_OFFLINE`，它影响的范围太大）。
2. **固定版本和校验值**：`backend/src/search-tools-manifest.json` 按“平台 × 来源”记录下载地址和**解压后二进制**的 SHA-256，用 `scripts/search-tools-manifest.mjs` 重新生成。来源有 GitHub 官方和 npmmirror（rg 用微软 ripgrep-prebuilt 的二进制镜像，是另一份构建，哈希不同；fd 用 `@prebuilt-binary/fd-*` npm 包，六个平台里有 npm 包的五个都与官方二进制一致；darwin-x64 跟随 pi 固定在 fd 10.3.0，只有 GitHub 来源）。rg 15.0.0 官方没有 linux-arm64 的 musl 构建，GitHub 来源用 `aarch64-unknown-linux-gnu`（依赖 glibc）。不管文件从哪来都按这份清单核对，镜像和上传都不能换掉二进制。
3. **桌面版内置**：打包时按本机平台取好放进 `Resources/search-tools`，main 用 `ARGON_BUNDLED_TOOLS` 告诉 backend，backend 启动时校验后复制进 agent/bin。本地不需要联网。
4. **其他情况（远程、独立运行的 backend）**：backend 启动时在后台检查，缺了就从设置的下载源下载（`ARGON_TOOLS_MIRROR` 或设置页选择，做法同 Bun 的下载源），进度和失败经 `tools_status` 推给前端。
5. **手动上传**：远程机器连不上外网时，用户在客户端这边（比如通过代理）下载设置页列出的文件，用 `tools.upload` 传给 backend 校验后安装。平台不同由 backend 报告自己的 `platform-arch`，设置页只列出对应平台的文件。
6. **不做的**：不在运行时由桌面端自动推送二进制（平台可能不同，协议里也不该有“写可执行文件”的通用口子）；以后做 SSH 部署时，rg / fd 随远端运行时一起上传。

## D24. 全局扩展开关与安全移除

**决定**：设置页新增独立的“扩展”页，仅管理全局安装项。内置功能扩展可启停，用户扩展可启停或移除；权限、沙箱等宿主 inline extension 不受管理。配置存在 `$ARGON_HOME/agent/extension-policy.json`，没有覆盖的项保持 pi 原行为，有覆盖的项优先于项目资源选择，不增加会话级配置。

**实现**：后端使用 pi 的 `DefaultPackageManager.resolve(() => "skip")` 发现资源，设置页不执行扩展代码或安装缺失包。pi 1.7.0 的 `extensionsOverride` 在代码导入后才执行，inline extension 也不能阻止其他扩展导入；现有 SDK 参数不足以实现动态、含包资源的全局策略。因此按 D7 加最小补丁：`DefaultResourceLoaderOptions.extensionFilter` 在主加载和 pre-trust 两条路径按资源元数据选择扩展，宿主 inline factory 不受影响。补丁更新时要用 `extension-config.test.ts` 检查禁用文件的顶层代码确实未执行。

**生命周期**：保存后自动重载空闲会话，忙碌会话沿用现有配置刷新队列，等 `agent_settled` 后应用。失败保留待重载标记，可重试；加载中的新会话用 revision 补偿并发修改。不另建前端会话状态机。旧的被禁用扩展不再参与项目信任判断；每次重载都通过 SDK 的公开 `ResourceLoader.reload` 参数重新运行 pre-trust 阶段，确保新启用扩展的信任意见在项目代码导入前生效（`AgentSession.reload()` 原本不传这个启动参数）。真实 SDK 无模型请求测试覆盖此顺序。

**移除语义**：本版是持久禁止加载并隐藏条目，不删除文件或卸载共享软件包，确认框明确说明。整包卸载使用下述独立包管理入口，图形化恢复仍单独规划，避免删除用户开发目录或包内其他资源。详见 [扩展管理](extensions.md)。

**2026-11-29 增补：全局包管理。** 在同一设置页新增整包安装、逐包更新和卸载，复用 SDK `DefaultPackageManager`，不启动 pi CLI，不更改已有扩展移除语义。用独立 `packages.manage` 能力协商和后台任务接口；全局 `SettingsManager` 禁止项目信任，不混入项目包或包管理器配置。等待 SDK 配置写入完成再重载会话。包文件变更要求所有会话空闲，并与新任务、加载和配置操作互斥；失败保留错误，不承诺事务回滚。npm/git 使用当前后端环境提供的工具，本机、SSH、WSL 使用相同接口。详见 [扩展管理](extensions.md)。

**2026-11-29 增补：按来源合并列表，取消单扩展“移除”。** 有了整包卸载后，“全局包”和“用户扩展”两份列表描述的是同一批东西（包是安装单元，扩展是其中的入口），同一个 npm 包会出现两行，还各有一种“删除”，而且先“移除”扩展再重装包时它仍被隐藏、界面无从恢复。改为：页面分“内置 / 已安装”两个视图（分段切换，不同页滚动）；“已安装”按来源分组，包为一级（更新 / 卸载），包内扩展与独立扩展只有开关。“移除”原本是没有卸载时的替代品，不再提供；`extensions.remove` 为旧客户端保留原语义，新增可选的 `ExtensionInfo.package` / `hidden` 和 `extensions.list { includeHidden }`，启用隐藏条目即清除隐藏标记——都是可选新增，不升协议版本。包管理期间的 RPC 互斥由方法名正则改为 `Methods` 上编译期穷尽的分类表。

**2026-11-29 增补：没有 npm 时用 Bun。** 社区插件和 rg / fd 都不要求用户预装工具，包管理不应例外。没有选择下载 npm：pi 原生支持 Bun 作为包管理器（按命令名切换参数），而 Argon 已经为插件托管了一份带镜像、校验和进度的 Bun，复用这份就能少维护一个下载项。顺序是：pi `npmCommand` → PATH 中的 npm → 已有 Bun → 托管 Bun（缺失时在包操作的 "prepare" 阶段下载）。通过 `SettingsManager.applyOverrides` 只在内存里覆盖，不写配置、不影响 pi CLI；会话启动不触发下载。已知差异：Bun 默认拦截依赖的安装脚本（不加 `--trust`，更安全，扩展很少依赖安装脚本），以及没有 `npm view`，导致更新时总是重装。git 没有可行的跨平台便携版，Git 来源仍要求用户自己安装。

## D25. 远程 backend：常驻服务与桌面连接管理

**日期与状态**：2026-11-29，设计确定，尚未实现。详细方案、Percho 源码对照及验收范围见 [远程 backend 设计](remote.md)。

**决定**：首版支持本机、SSH 服务器和 Windows 上的 WSL，保存多个连接，每次展示一个环境。远端运行完整 Argon backend，模型、工具、MCP、扩展、文件与凭据均属于该环境。renderer 继续只通过 AgentClient 访问业务能力。

1. **常驻服务独立于连接**：SSH / WSL 命令负责探测、部署、启动和桥接，断开或退出桌面不停止远端任务。stdio 可以承载 bridge，但不直接承载依赖 SSH 存活的 agent。主机/backend 重启只恢复历史，不自动重做任务。
2. **保留 WebSocket 协议，走 stdio bridge + 远端 Unix socket**（D6）：远端 backend 监听私有 Unix socket（0700/0600），`ssh … bridge` 与 `wsl.exe … bridge` 只做 stdio ↔ socket 字节转发，main 用 `ws` 的 `createConnection` 让 WS 握手跑在这条流上，不另建业务 RPC，首版不做 TCP 端口隧道。原因：同机其他用户无法连接、无端口冲突、`AllowTcpForwarding no` 下可用、WSL 免去 NAT/mirrored 问题；浏览器到不了 Unix socket，该入口不需要 Host/Origin 检查，TCP 入口的 Host、Origin、token 检查不放宽。WSL 不要求 sshd。
3. **身份与状态隔离**：区分连接记录、持久环境 ID、服务实例 ID 和客户端连接代次；项目、草稿和设置缓存按环境隔离，迟到响应不能覆盖新环境，断线不能自动回退本机。
4. **独立运行包与所有权**：计划随包带 Node、生产依赖、worker/WASM 和 rg/fd，首版目标 glibc Linux x64/arm64。因此探测用纯 POSIX sh，安装分 sh 引导与 Node 安装器两阶段。私有目录、校验、不可变版本、原子安装、安装锁和服务生命周期锁（flock 传 fd）保证不覆盖在用版本；停止以进程退出收尾，必须核验真实退出后才能升级。`setsid` 不能脱离 SSH 的 session scope，`KillUserProcesses=yes` 时清理与 linger 无关；有 systemd 用户管理器且开了 linger 时用 `systemd-run --user` 启动，否则 setsid，条件不满足时明确不支持断线续跑。agent 执行环境复用 `shell-environment.ts`（`-ilc`）解析一次，不做按项目激活 nvm/conda。
5. **恢复语义明确**：沿用 SessionMirror / reducer / InteractionBroker，先同步后开放写操作；版本检查从严格相等改为兼容范围加 `capabilities`，`welcome` 带 `instanceId`；新增应用心跳（现有协议没有心跳；main ↔ 远端按任意字节计时，renderer ↔ main 与 RPC 超时分层独立；上传分块、背压，快照分页，避免大消息误判断线或会话打不开），丢失响应显示结果未知，有副作用操作不透明自动重放；clientMessageId 幂等只在 ManagedSession 实例内有效，且最多保留 200 条，未确认操作默认不自动重放。实现前须通过 WS over stdio、WSL 透明性、启动生命周期和快照切分四项原型门槛。认证沿用 auth 流程 API，OAuth 回调单独验证，不复制本机凭据。

**借鉴与取舍**：参考 Percho 的 detached 服务、stdio bridge + Unix socket、身份复核、锁、分块与心跳、未知结果及隔离验包。不采用其单控制者 BUSY、mutation 序号表、自定义 RPC 和“停服务再认证”。Argon 保留已有 WS 和事件恢复机制，先做单环境视图；多人控制租约/接管、混合侧栏、公网托管和手机访问后续再做。Linux 沙箱仍按 D15 单独推进。

## D26. 右侧面板：文件、Git、终端

**日期与状态**：2026-11-29，R0–R3 已实现，R4 未开始。详细方案、howcode 对照、协议草案和待定项见 [右侧面板](side-panel.md)；Git 的后续部分见 [Git 与 worktree](git.md)。本节扩展 D22 第 4 条的文件面板。

**背景**：D22 的文件面板只能从对话里的文件链接打开，没有入口，也没有文件树。目标是对标 Codex 和 Claude 桌面版：对话区右侧有一个可展开的面板，顶部用 tab 切换，基础 tab 为文件、Git、终端，以后加浏览器、side chat。

**决定**：

1. **面板外壳**：会话标题栏右侧有开关按钮和快捷键，面板在标题栏之下（沿用 D22）。tab 由注册项描述，backend 没声明对应能力（例如 `git`、`terminal`）时不显示。`stores/file-panel.ts` 升级为 `stores/side-panel.ts`，对话里点文件链接时展开面板并切到文件 tab。
2. **状态全局一份，内容跟着当前会话的 cwd**：展开与否、当前 tab、宽度是全局的，切换会话时不变；文件树展开状态、打开的文件、Git 分组折叠状态按 cwd 保存。所有 tab 的作用范围都按 cwd：Argon 的项目本来就以 cwd 为键，不必先用 git 识别仓库；以后 worktree 会话的 cwd 不同，自然各有一份。
3. **文件 tab 只读**：文件树（需要 backend 支持按 gitignore 过滤）加打开的文件，多个文件用二级 tab 切换，查看沿用 D22。不提供编辑。文件或目录拖进输入框时在光标处插入 `@path`（相对 cwd，不上传）；图片作为图片附件，由 backend 读出内容。
4. **Git tab 只读**：当前分支、upstream 与领先/落后数、分组的改动列表和 diff、最近的提交记录。暂存、提交、切换分支和 worktree 推后（git.md P2 起）。git 只在 backend 执行，状态不进 reducer，用“查询 + `git_changed` 失效事件”同步。
5. **一个目录下有多个仓库**：backend 的 `git.repositories { cwd }` 返回 cwd 所在的仓库和 cwd 下面的仓库，默认往下扫描 2 层，跳过 `node_modules`，submodule 单独列出；`git.status` / `git.diff` / `git.log` / `git_changed` 以仓库根为键。多个仓库时每个一个可折叠分组。父仓库的改动列表里隐藏独立的子仓库目录。
6. **终端在 backend**：PTY（node-pty，Windows 用 ConPTY）在 backend 运行，前端用 xterm.js，本机、SSH、WSL 和以后的 server 模式同一套实现。终端按 cwd 归属，每个 cwd 可以开多个，用二级 tab 切换；生命周期独立于客户端和会话，重连时按 seq 补发输出，输出不进会话 reducer。backend 重启后进程无法保留，只保留每个终端最后一段输出记录，以只读方式显示并可在同一 cwd 新开 shell。终端是用户自己的操作，不走 agent 的审批和沙箱。
7. **agent 不能主动读终端**：用户可以把选中的终端输出拖进输入框或点“发送到对话”，作为附件随消息发出。给 agent 只读终端的工具、让 agent 在用户终端里执行命令，以后再议；后者若做，每次都必须审批。

**理由与取舍**：

- 终端放 backend 而不是桌面 main：backend 可能在远程（D4），终端必须和 agent 在同一台机器上才有意义。实现使用 `@lydell/node-pty` 的 N-API 预编译包，Node 和 Electron 共用，不需要分别构建两种 ABI。
- 面板状态全局而不是按会话：切换会话时布局不跳动；内容按 cwd 切换，已经能区分不同项目。
- Git 先只读：查看就能满足“看 agent 改了什么”的主要需求，写操作牵涉合并、hooks、worktree 等一串未定问题（git.md 待讨论 1–8）。
- 参考了 howcode（提交 `194c132`）的终端与 git 实现，只借鉴机制，未复制代码。与它的不同：howcode 的终端绑定到会话，Argon 按 cwd；howcode 删除 worktree 时用 `branch -D` 并删除会话记录，Argon 不照搬（留待 git.md 讨论）。

**后续待定**：tab 能否排序、隐藏以及扩展能否注册 tab；仓库数量上限和扫描深度能否按项目配置。历史提交文件列表与 diff 已在 R2 后续补齐，通过 `git.commitDiff` 能力协商。窄窗口已采用对话区内覆盖式面板（对话区与面板所在容器宽度不足 680px），关闭后恢复对话。

## D27. pi 扩展的 TUI 兼容

**日期与状态**：2026-11-29，已实现（T0–T5），用 pi 自带示例扩展冒烟通过。详细方案、实测结果和任务拆分见 [TUI 兼容](tui-compat.md)。

**背景**：Argon 以 rpc 模式绑定扩展，`ctx.ui.custom()` 等 TUI 能力是空操作，但 `hasUI` 为 true，扩展不会走自己的降级分支。最常见的受害者是 `/xxx` 进入菜单做开关和选择的扩展；另外 Argon 从未调用 `initTheme()`，用 `getSettingsListTheme()` 的扩展在 factory 里就会抛错。

**决定**：

1. **分三层兼容，复杂交互暂不专门适配。** 第 1 层把 pi-tui 的 `SettingsList` / `SelectList` 翻译成原生 GUI 设置面板和选择列表；第 2 层识别不出时用 xterm.js 显示组件渲染结果、转发按键；第 3 层把工具/消息/条目渲染器和 footer/header 渲染成带颜色的文本块。小游戏、交互式 diff 只经第 2 层"能跑"。输入框类（`setEditorComponent` 等）、快捷键、CLI flag 不在本次范围。
2. **识别靠"抓取式渲染"，不遍历组件树。** 给列表和 Text 组件的 `render` 包一层，渲染一帧时记录实际画出的实例。扩展常把组件包进匿名对象或闭包，遍历树找不到；渲染路径找得到，子菜单也自然覆盖。前提是扩展和 backend 共用同一份 pi-tui（未打包 Node 下已实测为真，打包形态是 T0 门槛，不成立时改为最小补丁）。
3. **驱动 TUI 而不是替代它。** GUI 动作翻译成公开方法（`selectItem`、`setSelectedIndex`）加模拟 Enter/Esc，值变化、`onChange`、子菜单 `done()` 回写都由 pi-tui 自己完成；Argon 只读快照（这一步要读少量私有字段，缺失时降级到终端视图）。
4. **协议只做新增**：能力 `interaction.tui`、交互 kind `tui`（带 `revision`）、方法 `interactions.tuiAction`、事件 `interaction_updated`，以及可选的显示字段。交互仍由 InteractionBroker 持有，断线可恢复，但它是"活交互"：可多次更新，扩展调 `done()` 时才结束。
5. **ANSI 统一用 pi dark 主题生成**，前端 `AnsiBlock` 与终端用深色底显示，不跟随界面明暗（多客户端下 backend 无从得知唯一主题）。
6. **向扩展报告 `ctx.mode = "tui"`**（项目信任阶段除外，那时没有 UI）。pi 的文档要求扩展用 `ctx.mode === "tui"` 守卫自定义组件，报 `"rpc"` 时这类扩展直接拒绝运行，第 1、2 层就白做了。pi 1.7.0 内部不按 mode 改变行为，代价是扩展会以为终端专属能力（自定义输入框、footer/header 等）可用，这些在 Argon 里仍是空操作或等第 3 层实现，与此前的状态相比不会更差。

**理由与取舍**：

- 按 D7 的优先级，这全部可以在 uiContext（SDK 参数）里完成，不需要补丁或 fork。
- 只针对两个列表组件做语义适配，是因为社区菜单扩展几乎都用它们（pi 自带示例也是）；为任意组件做语义识别没有可靠办法，交给终端视图。
- 不重写成 Argon 自己的扩展 UI API：那样需要扩展作者适配，而目标是让现有扩展装上就能用。

## D28. 扩展的 GUI 插槽

**日期与状态**：2026-12-01，S1–S6 已实现，给扩展作者的说明见 [扩展的 GUI 界面](extension-ui.md)。参考了 DeepSeek Harness（`packages/client/ui-slots`、`packages/client/modules`、`ui-settings-subagent`、`ui-sidebar-terminal`）。

**背景**：两个问题实际是同一件事。一是内置扩展（subagent、MCP 等）被禁用后，GUI 里的对应菜单仍在：前端只看 backend 的 `Capability`，不知道某个会话实际加载了哪些扩展。二是 pi 扩展只能影响 TUI（D27），没法在设置页加分节、在右侧面板加 tab、在输入框旁显示状态。

**DeepSeek Harness 的做法**：一个插件包分前后两半，`package.json` 里用 `dsh.client` 声明浏览器入口。后端的 client-modules 扫描已加载的插件，生成模块依赖图注入页面，并通过 HTTP 提供打包好的 JS。浏览器端有一个带类型的 slot 注册表：`SlotMap` 通过声明合并扩展，slot 分 single / list / keyed / chain / hoc 五种，插件用 `ctx.slots.inject(slot, () => ctx.slots.register(...))` 注册组件。注册包在 `ctx.effect` 里，插件卸载时自动撤销；`configForms.whileServed` 让菜单只在后端提供对应功能时出现。宿主自己的设置页、侧栏 tab 也都是这样的插件。脚本可以选择放进 iframe 隔离运行（目前标为 unstable）。

**决定**：

1. **前端 slot 注册表是唯一的扩展入口。** 放在 `packages/web/src/slots/`，用 zustand 存储，`register()` 返回撤销函数。第一批 slot：`settings.section`、`sidePanel.tab`、`composer.status`、`composer.action`、`chat.header.action`、`tool.renderer`。props 参照 DSH 的 `SlotMap` 加类型。以后新增 slot 只需要加一行定义。
2. **每个注册项绑定一个归属。** 归属是 `extensionId`（如 `builtin:subagent`）或 `Capability`（如 `terminal`、`git`）。前者要求当前会话实际加载了该扩展（不在会话中的入口看全局策略），后者要求 backend 声明了该能力。不满足时不渲染。会话加载了哪些扩展由 backend 求出：在会话状态里加可选字段，由 `managed-session.ts` 从 resource loader 的结果计算，经 reducer 同步到前端，不在前端另造状态。
3. **内置功能先迁移。** subagent、MCP、terminal、git、文件面板改为内置 client 模块，随 web 一起打包，启动时注册。这一步不涉及协议的破坏性改动，做完后"禁用扩展 → 菜单消失"自然成立，slot API 也在真实功能上用过一遍。
4. **扩展和它的前端代码之间走通用通道。** 前端调用 `extensions.call { extensionId, method, params }`，backend 分派给扩展通过 Argon 宿主 API 注册的处理函数（具体形式在实现时定，不得把 pi 类型漏出 backend）。扩展推送用 `extension_event`，需要断线恢复的状态写进会话状态的 `extensions[id].state`，由 reducer 合并。新增能力 `ui.extensions`。这些都是可选新增，不升 `PROTOCOL_VERSION`。
5. **第三方扩展可以带前端代码，但默认隔离运行。** 扩展在 `package.json` 里写 `argon.client` 指向预先打包好的 ESM。backend 通过 `extensions.clientModule` 方法在已鉴权的连接上返回代码，不另开 HTTP 路由。代码运行在 sandbox iframe 里（不加 `allow-same-origin`），只能通过 `postMessage` 使用受限的宿主 API：注册到 slot、调用自己那个扩展的 `extensions.call`、读主题变量和 i18n 语言。只有内置模块和用户明确信任的扩展运行在主 React 树里，此时 React 和组件库由宿主共享（`window.__ARGON_HOST__` 或 import map），宿主 API 单独标版本。

**理由与取舍**：

- **为什么不用声明式 JSON 组件。** 最初考虑过让扩展只提交 JSON 描述、由前端用固定组件来画，但那套组件表达力有限，内置面板（subagent 检视、MCP 管理）没法用它实现，结果还是会有两套机制。选真实组件加 slot，内置和第三方可以共用一套机制，这也是 DSH 能把宿主 UI 本身做成插件的原因。
- **为什么比 DSH 多一层隔离。** DSH 的前后端在同一台机器上，Argon 的 backend 可以是远程的（D4、D25）。远程机器上的扩展代码如果直接在桌面 renderer 里运行，就能碰到 preload、本机的其他连接和其他 backend，等于把远程机器的权限扩大到了本机。所以第三方代码默认放进 iframe，代价是不能直接复用宿主组件，靠注入主题 CSS 变量和一个轻量组件包来保持外观一致。
- **和 D27 的关系。** TUI 兼容让现有扩展不改代码就能用，slot 是给愿意适配 Argon 的扩展提供原生 GUI 的入口，两者并存。一个扩展同时提供了两者时，GUI 里以 slot 为准。
- **顺序。** 1–3 不依赖协议改动，先做；4 的 backend 部分交给 Codex；5 等宿主 API 稳定后再开放。

**2026-12-01 增补：S1–S4 已实现。** slot 目前只有 `sidePanel.tab` 和 `settings.section`（`web/src/slots/`）。会话通过 `loadedExtensions` / `extensions_loaded` 报告已加载的扩展。扩展通道走会话的 `pi.events` 总线，由 `backend/src/extension-ui-bridge.ts` 转成协议：

- `argon:ui:hello { version: 1 }`：backend 在 session_start 时发出，扩展收到后再注册（不在 Argon 里时就不会注册）。
- `argon:ui:serve { namespace, handle(method, params) }`：注册处理函数，前端用 `extensions.call` 调用，超时 60 秒，返回值必须能 JSON 化。
- `argon:ui:state { namespace, state? }`：写入 `SessionState.extensionStates[namespace]`，断线后可以恢复。
- `argon:ui:event { namespace, name, data? }`：瞬时的 `extension_event`，不进入会话状态。

会话重载前清空处理函数和状态，由扩展重新发布。只读会话拒绝 `extensions.call`。前端辅助函数在 `web/src/slots/extension.ts`，示例扩展见 `packages/backend/skills/argon-extension/references/argon-ui-counter/`。namespace 由扩展自己取，和 slot 的 `owner.extension` 不是同一个东西，S5 时再把两者关联起来。

**2026-12-01 增补：S5 已实现，扩展的前端代码在 sandbox iframe 里运行。** 原计划用 `package.json` 的 `argon.client` 声明，最后改成通过事件总线声明，这样单文件扩展也能用，扩展禁用后入口也会跟着消失：

- `argon:ui:client { namespace, path, contributes }`：`path` 是 backend 所在机器上的一个自包含浏览器脚本（不能有 import，≤ 2 MiB）。`contributes` 是声明式的 slot 列表，目前只有 `sidePanel.tab` 和 `settings.section`，每项包含 id 和标题。
- backend 读取脚本、计算哈希，写入 `SessionState.extensionClients`。前端用 `extensions.clientModule` 取回代码，按哈希缓存。能力名是 `ui.extensions.client`。
- 前端按清单注册 slot，id 加上 `ext:` 前缀，不能覆盖内置入口；标题保留扩展原文。代码只在 slot 显示时才运行。
- iframe 只给 `sandbox="allow-scripts"`（opaque origin），CSP 禁止一切网络请求。宿主注入主题 CSS 变量和一份基础样式，主题变化时同步更新。`window.argon` 提供 `context`、`call`、`getState` / `onState`、`onEvent`、`onTheme`。宿主只把调用转发给扩展自己的 namespace。设置页里的 iframe 高度跟随内容。
- 已知限制：扩展的设置分节来自会话，所以只在有会话时出现；可信扩展进入主 React 树（共享组件）留到 S6。

示例见 `packages/backend/skills/argon-extension/references/argon-ui-counter/`。示例要放成目录（`index.ts` 加 `client.js`），因为 pi 会把扩展目录下的每个 .js / .ts 文件都当作扩展加载。

**2026-12-01 增补：S6 受信扩展界面，按连接决定是否信任，默认信任。** 扩展本来就在 backend 进程里运行，可以执行 shell、读写文件。本机和 WSL 的 backend 就在用户自己的电脑上，前端再隔离一层也挡不住什么。实际使用中，SSH 连的大多也是用户自己的算力服务器。因此改为：

- **受信判断按连接，存在本机偏好里。** 每个连接一个开关（`localStorage`，按连接 id 存），本机、WSL、SSH 默认都开。在设置页的"扩展"页切换当前连接的开关。关掉后，扩展界面退回 iframe。对 SSH 来说，主界面里的代码能用到 preload 的连接管理和 SSH 密码提示，所以只有不完全信任那台服务器时才需要关掉。
- **受信模块的约定。** `argon:ui:client` 新增可选字段 `module`，指向一个 ESM 文件，不能有裸模块 import。它的默认导出是 `activate(host)`，可以返回一个 dispose 函数。React、组件和 hooks 都从 `host` 里取，不能自己打包一份 React；JSX 用 `host.React.createElement`，或者在打包工具里把 jsxFactory 配成它。宿主用 blob URL 动态 import 这个模块。
- **宿主 API v1**（`host.version === 1`）：
  - `React`；
  - `ui`：Button、Input、Textarea、Switch、Badge、Select 系列；
  - `registerSlot(slot, entry)`：id 自动加上 `ext:<namespace>:` 前缀；
  - `call`、`useExtensionState`、`useExtensionEvent`：只作用于扩展自己的 namespace；
  - `useHostContext()`：返回 `{ sessionId, cwd, language }`；
  - `notify(level, message)`。

  以后只做新增，破坏性改动要升 `host.version`。
- **两种运行方式的关系。** 受信并且扩展提供了 `module` 时运行模块，此时清单里的 `contributes` 不再注册，避免同一个入口出现两次；否则按清单用 iframe 运行 `path` 指向的脚本。iframe 不再被当作安全边界，只是不受信时的退路，也给简单扩展留一条不用打包 React 的路。以后新增的 slot 只在受信模式里提供。

S6 实现时补充两条：受信模块只要有任一已加载会话声明了它，就会激活并全局注册，所以它的侧栏 tab 不会随当前会话切换（已记入 roadmap）。另外，扩展只能用到应用自己已经用过的 Tailwind 类，其余样式要写成内联样式。

**2026-12-05 增补：`composer.action` / `composer.status` 开放给受信模块。** 这两个 slot 此前只给内置功能用。宿主 API v1 的 `registerSlot` 新增这两种，组件收到 `{ sessionId }`。第三方条目没有归属，所以由宿主包一层：只在输入框所属会话的 `extensionClients` 里有该 namespace 时渲染，切到没加载该扩展的会话时不显示。按上面"以后新增的 slot 只在受信模式里提供"，沙箱脚本的 `contributes` 不支持它们。

## D29. 用户自定义预设：模式 + 提示词 + 工具

**状态**：设计于 2026-12-02，第 1–7、9 条已实现，第 8 条只完成了旧记录迁移。2026-12-05 修订（见本节末尾，已实现）：编辑工具二选一，模型专属功能统一由预设调和。扩充 D13 第 1 条的"工具预设"，D13 关于显示的部分不变。

**背景**：

- **工具：** 除了 read / edit / write / bash，Argon 还提供子代理、浏览器等工具，以后会更多。read / edit / write 只是 pi 的默认组合，并不适合所有模型：GPT 用自己的 `apply_patch` 和 `exec_command`（目前靠 D17 按 provider 自动切换），也有模型更适合基于 hash line 的编辑工具。
- **提示词：** pi 的默认提示词很简陋，很多模型要在自己的提示词下才能正常工作。
- **模式：** 现在只有传统、codemode、codemode only 三种，以后可能实现 Code、TS Notebook、VM Code 等模式。

现有预设（`tool-presets.ts`）只是三个写死的 codemode 开关。用户希望在应用里自己创建预设：选一个模式，写提示词，挑工具；需要额外工具就通过扩展提供。也有用户只想用自己装的第三方扩展，整套替换掉 Argon 的做法。

**pi 1.7.0 提供的定制点**（预设全部映射到这些公开接口上，不需要改 pi）：

- **提示词，由粗到细：**
  - `SYSTEM.md` / `APPEND_SYSTEM.md`：基于文件，全局或按项目生效；
  - `DefaultResourceLoader` 的 `systemPromptOverride` / `appendSystemPromptOverride`：创建会话时固定；
  - 扩展钩子 `before_agent_start` 修改 `systemPromptOptions`：可改 `customPrompt`（替换开头那段）、`sections`、`promptGuidelines`、`toolSnippets` / `toolGuidelines`、`appendSystemPrompt`、`contextFiles`、`skills`。pi 只发送改动部分的补丁，缓存保留；
  - 同一钩子返回 `systemPrompt` 或设置 `forceSystemPrompt`：整段替换，缓存失效；
  - 更底层的 `context` / `context_with_system` / `before_provider_request`。

  注意 `customPrompt` 只替换开头那段，工具列表、规则、AGENTS.md、skills、cwd 仍由 pi 拼接。
- **工具：**
  - 内置工具由 `defaultTools`（支持 `+x` / `-x`）或 SDK 的 `tools` / `noTools` / `excludeTools` / `customTools` 选择；
  - 扩展用 `registerTool` 注册工具，注册同名工具即可覆盖内置工具；
  - `defaultActive: false` 只注册不启用，`setActiveTools()` 在运行时切换，提示词里的工具规则随之更新；
  - `exposure`（`direct` / `model-only` / `codemode` / `deferred` / `hidden`）和 `namespace` 控制模型怎么看到工具。
- **模式：** pi 没有"模式"这个概念。codemode 只是一个扩展，用到的是 `exposure`、`prepareLoadout`（改写声明的工具描述、隐藏其他工具的声明）、`reachesTools` 和 `executeTool`。第三方 Codex 风格扩展也一样：自己注册 `exec` / `wait` / `notebook` / `apply_patch`，自己决定接管哪些模型，还可以替换开头那段提示词。

**决定**：

1. **预设是 backend 里的数据，用户可在应用中增删改。** 结构草案：

   ```ts
   interface ModePromptSlot {
   	id: string;                 // 例如 "preamble" | "persona" | "append"
   	label: string;
   	description?: string;
   	target: "customPrompt" | "append" | { section: string };
   	defaultText?: string;       // 默认参考文案，用户可在此基础上修改
   }

   interface AgentPreset {
   	id: string; name: string; description?: string;
   	mode: string;                 // "classic" | "codemode" | "codemode_only" | 扩展注册的模式 id
   	prompt?: {
   		slots?: Record<string, string>; // 按模式声明的 promptSlots 覆盖对应槽位
   		force?: string;                 // 高级：整段替换（forceSystemPrompt，支持模板变量）
   	};
   	tools?: { include?: string[]; exclude?: string[] }; // 在基准工具集和模式必需工具之上增减
   	match?: { providers?: string[]; models?: string[] }; // 可选：新建会话时按模型自动匹配，中途切模型只提示
   }
   ```

   内置的三种预设变成只读的预设数据。选择的方式和优先级沿用 D13 和 D16：会话 > 项目 > 全局，按会话切换，存在会话文件里，本轮结束后生效。
2. **提示词由模式声明可定制的槽位，默认改结构化的 `systemPromptOptions`。** 模式在注册时通过 `promptSlots` 声明哪些部分允许用户定制（映射到 `customPrompt`、`appendSystemPrompt` 或某个具名 `sections[key]`），未暴露的核心协议段落由模式自己锁定；槽位为空等价于完全由模式接管提示词。由 Argon 的 inline extension 在 `before_agent_start` 里按槽位写入，这样 skills、AGENTS.md、其他扩展的工具规则和缓存都能保留。整段替换（`forceSystemPrompt`）只作为"高级"选项提供，并配上模板变量（`{{tools}}`、`{{skills}}`、`{{contextFiles}}`、`{{cwd}}` 等），避免用户写的整段提示词丢掉这些内容。不写 `SYSTEM.md` 文件，因为它是全局的，不跟会话走。
3. **工具选择以 `pi.getAllTools()` 为准，并约定基准与保底策略。** 返回结果里已有来源、`exposure` 和 `namespace`，设置页按来源分组展示；无活跃会话时由内置工具与已启用扩展快照兜底，保存预设时保留当前未加载的工具名（标为"当前未加载"），避免临时禁用扩展或切项目时丢失配置。基准约定：替代型工具（如 `apply_patch`、`exec_command`、hashline 编辑）注册时设为 `defaultActive: false`，能力型扩展与 MCP 工具保持 `defaultActive: true`，这样 `include` / `exclude` 默认继承新安装的扩展工具，不会静默屏蔽。额外的工具一律通过扩展提供，预设只做选择。
4. **模式可插拔，内置模式和第三方模式一视同仁。** 参照 `argon:mcp:*`，约定一条 `pi.events` 通道：扩展发送 `argon:mode:register { id, label, description, requiredTools, ownsTools, promptSlots, allowForcePrompt? }`，并实现 `activate` / `deactivate`。Argon 自带的传统模式和 codemode 也走这个接口注册。新模式（例如以后的 Code / Notebook）作为独立的 inline extension 实现，不改预设框架。
5. **每个会话只有一个工具和提示词的"所有者"。** 现在 Argon 自己会改启用的工具：codemode 预设的 `setActiveToolsByName` 校正，以及 D17 的 apply-patch 切换。第三方扩展也会改，两者在同一会话里会互相抢。模式声明了 `ownsTools`（或 `promptSlots` 为空）时，Argon 不再插手对应部分：不做预设校正，不做 apply-patch 切换，也不注入预设提示词。审批、`InteractionBroker`、工具显示（D13，不认识的工具退回通用卡片或 `script` 卡片）和会话状态仍由 Argon 负责。
6. **整套预设系统可开关，并保留"交给扩展"模式。**
   - **总开关**：用户可在全局设置里直接关闭内置预设系统（关闭后 Argon 不介入工具集与系统提示词，不触发 apply-patch 切换，前端隐藏预设切换器），彻底让位给 pi 原生配置与用户自装的第三方扩展。
   - **按会话/项目让权**：开启预设系统时，仍提供"由扩展接管"模式（效果等同于 `ownsTools: true` + `promptSlots: []`），方便在部分会话或项目里交给不认识这套约定的第三方扩展。扩展自己的细节设置（如 `/codex`）不由 Argon 代理，仍通过 D27 的 TUI 兼容层在扩展自己的界面里修改。
7. **说明能力边界。** 第三方执行类工具不在 `argon-sandbox` 内（D15）。选择由扩展接管的模式时，设置页和顶栏要明确标出"未隔离"，ask 模式下这类工具每次调用都会询问。
8. **与现有机制合并。**
   - 子代理预设（`SubagentPresetInput`）已有 `systemPrompt` 和 `tools`，两者共用同一套 schema：子代理预设等于主预设再加 model、maxTurns 等字段，且 `mode` 支持 `"inherit"`（跟随父会话模式，同时允许覆盖提示词和工具）。
   - D17 的 apply-patch 按 provider 自动切换，以后改写成内置 GPT 预设的 `match` 规则，不再作为单独的特例。`match` 仅在新建会话时按初始模型自动选中，会话中途切换模型时只提示推荐，不静默换预设以免清空缓存和中途改变工具集。
   - 迁移时现有的 `defaultToolPreset` / `argon.tool_preset` 记录要能对应到新预设的 id。
9. **协议。** `ToolPresetId` 本来就是开放字符串。新增 `presets.save` / `presets.delete` 方法，以及可选的 `ToolPresetInfo` 字段（`mode`、`owner`、`unsandboxed` 等），不升协议版本。

**待定**：

- 切换时扩展内部状态的处理：从扩展接管的模式切出时，扩展的 notebook 内核、后台 shell 可能还在，需要 `deactivate` 钩子约定清理方式。另外还要定：未声明约定、由用户手动接管的扩展怎么处理。
- 提示词模板变量的具体清单，以及模板是否允许按模型写条件分支。

**考虑过的方案**：

- 写 `SYSTEM.md` / 改 pi 的 `defaultTools` 设置：全局生效，不能按会话切换，reload 后还会丢（D13 实现时已遇到）。否决。
- Argon 代理第三方扩展的全部设置：耦合太深，扩展一升级就会坏。改为只决定会话由谁管理。
- 只提供整段替换的提示词：会丢掉 skills、AGENTS.md 和工具规则，并且每次切换都让缓存失效。保留为高级选项。

**2026-12-05 修订：编辑工具二选一，模型专属功能统一由预设调和。**

背景：实现后，会话的工具集由四个互不知情的机制决定：

| 机制                    | 管什么                                  | 怎么生效                                                  | 何时生效   |
| ----------------------- | --------------------------------------- | --------------------------------------------------------- | ---------- |
| 扩展开关                | 注册不注册                              | —                                                         | reload     |
| `openaiFeatures`（D20） | `web_run`、`codex_imagegen`、codex 压缩 | 扩展自己改 `exposure`，或自己决定压缩是否接管             | 立即       |
| apply-patch 切换（D17） | `apply_patch` ↔ `edit` / `write`        | `applyToolSet` 里的特例，还在读已迁移掉的 `gptApplyPatch` | 本轮结束后 |
| 预设                    | 模式、`include` / `exclude`             | `applyToolSet`                                            | 本轮结束后 |

由此产生的问题：

- 预设在 `tools` 里提到 `apply_patch` / `edit` / `write` 任何一个，D17 的切换就整体停掉（`presetTouchesPatch`），很容易出现 `apply_patch` 和 `edit` 同时启用，或者一个都没有。
- 预设对另外三个功能无效：`include: ["web_run"]` 会激活工具，但在非 OpenAI 模型上它是 `hidden`，等于没加，也没有提示。
- “由扩展接管”只停掉了 apply-patch 切换，`web_run`、生图、codex 压缩照常运行，与接管的扩展可能出现两套搜索、两套压缩。
- OpenAI 模型下 `web_search` 和 `web_run` 同时暴露。
- 切到 GPT 时，生图立刻出现，`apply_patch` 下一轮才出现。
- 第 8 条设想的“内置 GPT 预设的 `match` 规则”没有做，`match` 没有内置用途。

决定：

1. **编辑工具是一个单选项，不是几个独立的工具。**
   - 预设新增可选字段 `editTool?: "auto" | "edit" | "apply_patch"`，缺省为 `"auto"`。`"edit"` 表示 `edit` + `write`；`"apply_patch"` 表示只用 `apply_patch`；`"auto"` 按第 3 条的范围规则选：在范围内用 `apply_patch`，否则用 `edit`。
   - **backend 强制互斥**：调和结果里 `apply_patch` 与 `edit` / `write` 永远只有一方启用，不管预设、模型、设置怎么组合。预设的 `include` / `exclude` 不再能单独控制这三个名字，读到旧预设里的这些名字时按以下规则折算成 `editTool` 后忽略：`include` 了 `apply_patch` → `"apply_patch"`；`exclude` 了 `apply_patch` 或 `include` 了 `edit` / `write` → `"edit"`；其余 → `"auto"`。
   - 选中的一方没有注册（例如停用了 `builtin:apply-patch` 扩展，又没有第三方同名工具），就退回另一方，并在会话诊断里提示一次。只要两方有一方注册了，会话就一定有编辑工具。
   - 设置页的工具选择里，这三个工具不再显示为复选框，而是一行“编辑工具：自动 / edit + write / apply_patch”的单选。
   - 子代理的 `tools` 白名单里，`edit`、`write`、`apply_patch` 都按“编辑工具”这一项理解：白名单含其中任何一个，子代理就得到按它自己的模型和预设算出的那一方。避免父会话用 GPT 时，白名单写了 `edit` 的子代理反而没有编辑工具。
   - 以后有基于 hash line 等新的编辑工具时，作为 `editTool` 的新取值加入，规则不变。

2. **一个调和点。** 会话里“哪些工具启用、哪些 Argon 内置功能生效”只由 `ManagedSession` 的调和函数（现在的 `applyToolSet`）算出，并且统一在本轮结束后生效（与切换预设一致）。Argon 自带的模型专属扩展不再自己读 `openaiFeatures`、不再自己改 `exposure`：
   - 工具类（`apply_patch`、`web_run`、`codex_imagegen`、`web_search`）注册为 `defaultActive: false`，`exposure` 固定，由调和函数通过 `setActiveTools` 启用；
   - 非工具类（codex 压缩）读一个按会话注入的 getter（做法同现在 codemode 的 `codemodeMode` getter），值是调和函数上次算出的结果；
   - `execute` 里的兜底检查也改读这个结果，不再读实时设置，避免“已经暴露但调用时报禁用”。

3. **功能声明范围，`openaiFeatures` 只是“自动”的默认范围。** 每个模型专属功能在 Argon 内部登记：id、类别（替代型 / 能力型，沿用第 3 条的说法）、涉及的工具名、适用范围。目前的登记：

   | 功能                         | 类别   | 范围                             |
   | ---------------------------- | ------ | -------------------------------- |
   | apply-patch（经 `editTool`） | 替代型 | OpenAI                           |
   | codex 压缩                   | 替代型 | OpenAI                           |
   | codex 联网搜索（`web_run`）  | 能力型 | OpenAI                           |
   | codex 生图                   | 能力型 | OpenAI                           |
   | 原生联网搜索（`web_search`） | 能力型 | 当前模型或设置里的搜索模型受支持 |

   “OpenAI 范围”的含义仍由 `openaiFeatures` 决定（`openai` = 基础 provider 为 `openai` / `openai-codex`；`on` = 所有模型），设置页上的这一项不变。

4. **预设可以逐项覆盖。** 预设新增可选字段 `features?: Record<string, boolean>`，键是第 3 条的功能 id，缺省表示“自动”（按范围）。设置页在工具选择下方列出这些功能，每项三态：自动 / 开 / 关。`include` / `exclude` 遇到属于某个功能的工具名时同样折算进 `features`，之后不再单独处理。编辑工具走第 1 条的 `editTool`，不在 `features` 里。

5. **搜索不重复。** `web_search` 在“自动”时，如果本会话 `web_run` 生效且设置里没有指定专门的搜索模型，就不启用。预设可以显式把两者都打开。

6. **接管就让出替代型功能。** 模式声明 `ownsTools`（包括“由扩展接管”），或全局关闭预设系统时，替代型功能（apply-patch 切换、codex 压缩）一律不生效，调和函数也不碰编辑工具，交给 pi 和第三方扩展。能力型功能仍按范围生效，不想要就关掉对应扩展。设置页和顶栏在接管模式下注明“已让出：编辑工具、上下文压缩”。

7. **模式的 `activate` 在会话加载时也要调用。** 现在只在模式切换时调用，新会话直接以某个模式开始时不会触发。改为：会话加载并完成第一次调和后，对初始模式调用一次 `activate`。全局关闭预设系统时不调用，子代理会话也不调用。

8. **`match` 留给用户预设。** 第 8 条“把 D17 改写成内置 GPT 预设的 `match` 规则”撤回：编辑工具和其他模型专属功能由第 1、3 条的范围规则按会话模型处理，不需要为 GPT 单独做一个预设。

9. **兼容与协议。** 全部是新增，不升 `PROTOCOL_VERSION`：
   - `AgentPreset` / `ToolPresetInfo` 新增可选的 `editTool`、`features`；
   - `presets.list` 结果新增可选的 `features`（功能列表：id、名称、类别、涉及的工具名、当前是否在范围内）；
   - `AvailableToolInfo` 新增可选的 `feature`（工具所属的功能 id），设置页据此把这些工具从普通复选框里拿出来。
   - 旧客户端保存预设时会丢掉不认识的字段。backend 的 `presets.save` 在输入里**没有** `editTool` / `features` 这两个键时，沿用已存预设的值；新客户端要清空时显式传 `"auto"` / `{}`。
   - backend 不再在运行时读取 `gptApplyPatch`（启动迁移保留）。

暂不做：第三方扩展登记自己的模型专属功能（以后可以开一条 `argon:feature:register` 通道）；会话中途切模型后提示“编辑工具将在下一轮切换”。

**待定：子代理与预设的关系（2026-12-05 记录，暂不做）。** 现在子代理会话沿用父会话预设的 id，只继承了一半：模式、`include` / `exclude`、编辑工具按预设走，提示词却不走（`argon-preset` 对子代理关闭，子代理拿到的是 pi 默认开头加 agent 的 `systemPrompt`）。另外几个问题：

- agent 的 `tools` 白名单是在调和之后再裁剪的。修改设置会对所有会话重新调和（`refreshToolSet`），子代理的白名单可能被撤销，模型能看到 policy 会拦下的工具。
- 子代理不能有自己的模式：父会话用 codemode only 时，只读搜索的 agent 也只能用 codemode。
- 父会话是“由扩展接管”时，子代理是否加载接管它的扩展取决于 agent 的扩展开关，结果没有定义。

初步方向：agent 定义加可选的 `preset`（`"inherit"` 或预设 id），子代理完整套用预设（包括提示词，子代理专用的段落仍追加在后）；白名单作为调和函数的输入，而不是事后裁剪；接管模式下子代理要么加载同一套扩展，要么退回 `classic` 并在结果里注明。这比第 8 条“合并成同一套 schema”轻，做的时候再定。本次修订只做第 1 条里白名单对编辑工具的折算，保证子代理不会因为编辑工具切换而没有编辑工具。

## 内置浏览器控制方案（2026-12-01）

采用 `playwright-core` + pi inline extension（`builtin:browser`），把**LLM 交互层**与**浏览器接入层**解耦：

- **LLM 交互层**：不引入 `playwright-mcp`（避免 20+ 工具 schema 与快照常驻上下文膨胀），而是暴露单个精简聚合工具 `browser`（`navigate` / `snapshot` / `click` / `hover` / `fill` / `select_option` / `upload` / `press` / `scroll` / `wait` / `screenshot` / `evaluate` / `tabs` / `select_tab` / `console` / `network` / `close`）。使用 Playwright `ariaSnapshot()` 为可交互节点分配 `@eN` 短引用，超长快照自动落盘至 `$ARGON_HOME/tmp/`；只读动作（`snapshot` / `screenshot` / `tabs` / `console` / `network`）自动放行，写操作走 `argon-permissions` 审批。
- **浏览器接入层（`BrowserProvider`）**：
  - `profile`（默认）：调用本机 Chrome/Edge 启动独立持久化 Profile（`$ARGON_HOME/browser-profile`），0 额外浏览器内核体积，通过 `acquireSharedBrowser` 引用计数在多会话间共享实例，避免 Profile 锁冲突。
  - `cdp`：配置 `ARGON_BROWSER_CDP_URL` 时连接已有浏览器，关闭时仅断开不杀进程。
  - `extension`：通过 `ExtensionBridgeServer`（127.0.0.1 + `timingSafeEqual` token 鉴权）与 `packages/chrome-extension/`（Manifest V3 + `chrome.debugger`）桥接用户已有浏览器，避免裸开 9222 端口。

## D30. 同一供应商多账号

**状态**：设计于 2026-12-05，实现中。

**背景**：pi 的 `auth.json` 按供应商 id 存一份凭证，模型引用是 `provider/modelId`，所以每个供应商只能登录一个账号。magpie 插件的凭证不在 `auth.json`（那里只存占位的 `"plugin-owned"`），而在 magpie host 的 `plugin-auth.json`。host 本身支持多账号：第一个账号的 key 是插件 id，其余是 `id#<slot>`，`authorize` / `apiKey` / `fetch` / `usage` / `checkin` / `signOut` 都可以指定账号；magpie-pi 以前只用其中一个。

**决定**：每个额外账号都是一个独立的 pi 供应商，原供应商就是它的默认账号。

- **内置 / models.json 供应商：** 额外账号的 id 是 `<base>@<6 位随机串>`，用 `registerNativeProvider` 注册一个包装对象：名称、auth 方法和模型列表都委托给原供应商（每次调用时现取 `runtime.getProvider(base)`），调用前把模型的 `provider` 换回原 id。凭证存在 `auth.json` 里别名 id 那一项下，登录、加锁、OAuth 刷新都由 pi 负责。账号列表和标签存在 `$ARGON_HOME/agent/accounts.json`。2026-12-05 已用 pi 1.8.0 验证 API key 和 OAuth 供应商：凭证互相独立，请求带的是别名自己的凭证。
- **magpie 插件供应商：** 由 magpie-pi 原生支持（0.4.0 起）。host key `x` 对应 `magpie-x`，`x#slot` 对应 `magpie-x@slot`，每个 provider 的请求固定带自己的账号 key，模型列表用该账号自己的列表。账号的真实来源是 host，Argon 只存标签。旧版 magpie-pi 没有 `multiAccount` 标记，此时插件供应商不提供"添加账号"。
- **会话和预设** 照常记 `provider/modelId`，换账号就是换模型。原来按供应商 id 写死的判断（如 `openai-features.ts`）改成看原供应商。
- **协议**：新增能力 `providers.multiAccount`、`accounts.add / rename / remove`，`ProviderInfo` 新增可选的 `baseProvider` / `accountLabel` / `multiAccount`。全部是新增，不升 `PROTOCOL_VERSION`。
- **模型选择器**：不搜索时分两层，先选供应商 / 账号，再在子菜单里选模型；输入文字时仍是扁平的搜索结果。

**已知限制**：会自己拉模型列表的内置动态供应商，别名沿用原供应商（默认账号）拉到的列表；如果不同账号能用的模型不一样，以后要为每个账号单独建实例。

## D31. 号池：新会话自动挑账号

**状态**：设计于 2026-12-05，实现中。

**背景**：D30 之后同一供应商可以有多个账号，但每个会话要手动选具体账号。magpie 有号池，但它是网关，只能对每个请求挑账号（十几种策略）。Argon 是 agent，知道会话边界：一个会话中途换账号会丢提示缓存，有的供应商还把对话状态存在服务端，所以 **每个会话挑一次，之后一直用它**。

**决定**：

- **号池是基础供应商上的一项设置**：`{ enabled, strategy: "quota" | "rotate", exclude: string[] }`，存在 `accounts.json`。`exclude` 列出不参与的账号 provider id，默认全部参与（以后新加的账号自动加入）。少于 2 个可用账号时号池不生效，等同直接用那个账号。
- **引用号池**：`ModelRef` 加可选字段 `pool?: true`，此时 `provider` 是基础供应商 id。老 backend 不认识这个字段，会直接用默认账号，正好是合理的降级。
- **何时挑**：`sessions.setModel` 收到 `pool: true` 时，backend 当场挑一个账号，把具体的 `account/modelId` 设给 pi 会话。`SessionState.model` 始终是具体账号，另加可选的 `SessionState.modelPool`（基础供应商 id），用来在界面显示"号池 · 账号 B"。
- **新会话**：pi 会把最后用过的具体模型写成 `defaultModel`，号池信息会丢。所以 backend 在 `accounts.json` 里另记 `poolDefault: { provider, id }`：通过号池设模型时写入，设具体模型时清空。`sessions.create` 时，如果 pi 的默认模型属于 `poolDefault` 的供应商且模型 id 相同，就重新从号池挑一个账号。设置里的"默认模型"不支持号池（它写的是 pi 的 settings.json），以后需要再说。
- **恢复旧会话**：沿用会话原来的账号，不重新挑。
- **挑选（`quota`）**：先剔除没登录、登录过期、读用量出错、以及跟本模型相关的额度已用完的账号。剩下的按剩余比例从高到低排；钱包型（只有余额）只和同单位的钱包比余额；只能靠超额积分继续用的排在有套餐额度的后面；打平或读不到用量时挑最近最少被号池选中的那个。额度窗口的语义（`aside`、`credits`、`outlasts`、`models` / `notModels`、`balance`）由 magpie-pi 导出的纯函数 `remaining(usage, modelId)` 解释，Argon 不重复实现。非插件供应商读不到用量，只能 `rotate`。
- **`rotate`**：挑最近最少被号池选中的账号。选中时间存在内存里，backend 重启后从头来。
- **不阻塞**：用量缓存 60 秒，在后台刷新；挑选时只用缓存（过期的也用），没有缓存就按 `rotate` 挑，同时触发刷新。会话的一轮结束（`agent_settled`）后，把该账号的缓存标为过期。
- **协议**：能力 `providers.accountPool`；`ProviderInfo.pool`（基础供应商上）；方法 `accounts.setPool`；`ModelRef.pool`；`SessionState.modelPool`。全部是新增，不升 `PROTOCOL_VERSION`。

**暂不做**：额度用完时会话中途换账号（要先确认能从 pi 的错误和重试事件里可靠识别"额度用完"）；magpie 的其他策略；设置里"默认模型"选号池。

## D32. 新会话的第一条消息把模型和预设写进项目设置

**状态**：2026-12-05 决定并实现；同日修订，去掉了初版的“上次使用”层。

**背景**：以为“在会话里切换模型后，新会话会沿用”，实际上从没实现过。pi 从 0.84.3 起只在 `setModel` / `setThinkingLevel` 传了 `persist` 时才写 `defaultModel` / `defaultThinkingLevel`，Argon 从不传；工具预设只写进当前会话文件。看起来“有时有效”，是因为 `newSession` 会复用本项目里还没发过消息的空会话。D31 里“pi 会把最后用过的具体模型写成 `defaultModel`”这个前提也不成立。

初版另设了一层存在 `$ARGON_HOME/session-prefs.json` 的“本项目上次使用”，每条消息都更新，优先级夹在项目设置和全局默认之间。这一层界面上看不到、也不能清除，而且在旧会话里发一条消息就会改掉新会话的默认值，行为难以预料，所以撤掉了。

**决定**：

- **只在会话的第一条消息时写**：`sessions.prompt` 发出前会话历史里没有用户消息，且结果为 `started` / `queued` 时，backend 把会话当前的模型（具体账号）、思考级别和工具预设写进项目设置。之后的消息、编辑消息（`sessions.editMessage`）、只切换不发送、只读会话（子代理）都不写。
- **写到现有的项目设置**：模型和思考级别写 `.argon/settings.json` 的 `defaultModel` / `defaultThinkingLevel`，只在项目受信任时写（pi 本来就忽略不受信任项目的这个文件，也不该往不受信任的仓库里写文件）；工具预设写 Argon 项目设置的 `toolPreset`（`$ARGON_HOME/settings.json`）。值没变就不写。设置页的项目范围能直接看到和修改这些值。
- **新会话取值不变**：项目设置 > 全局默认，没有额外的层。项目设了 `toolPreset` 后预设的 `match` 规则不再运行（和手动设置项目预设一样）。
- **号池**：项目的 `defaultModel` 先生效，D31 的 `poolDefault` 判断再对它运行。
- **协议不变**。

**代价**：`.argon/settings.json` 会被自动修改，可能出现在仓库的改动里。

## D33. 子代理：自定义开关，以及向 tintinweb/pi-subagents 看齐的部分

**日期与状态**：2026-12-05，已实现。

**背景**：参照 `@tintinweb/pi-subagents` 补齐子代理的体验。其中嵌套子代理、worktree 隔离、后台运行（以及依赖它的 `get_subagent_result`）、脚本化工作流、定时触发暂不做：前三项牵涉父会话“何时算结束”、backend 重启后的中断语义、汇总审批、沙箱与文件面板的多根目录，需要单独设计。

**决定**：

1. **自定义开关 `subagents.customize`（默认关）。** 关闭时只用内置的三个子代理和默认设置：不读用户和项目的 agent 目录，`SubagentSettings` 的其他字段都忽略，设置页整页只读。打开时（`subagents.setCustomize`）把内置子代理导出为 `$ARGON_HOME/agent/agents/*.md`（已有同名文件不覆盖），之后用户可以直接改这些文件，或让 agent 去改；关闭不删文件。升级时如果已经有用户 agent 文件或覆盖设置，视为已打开，避免已有配置突然失效。
2. **frontmatter 新字段**：`display_name`、`color`、`disallowed_tools`（并入 `deny`）、`memory`（user / project / local）、`enabled: false`；`tools` 接受 Claude Code 的工具名。
3. **持久记忆**：按 scope 给子代理一个记忆目录，启动时注入 `MEMORY.md` 前 200 行；没有写工具的 agent 只读。
4. **运行名 `name`**：调用时可给一次运行起名，`resume` 和 `@name` 都能用它找回。
5. **插话（`subagents.steer`）**：只读子会话在运行中接受 `sessions.prompt { streamingBehavior: "steer" }`，其他修改仍拒绝。
6. **`@` 提及，只做 direct 模式（`subagents.mention`）**：输入框开头 `@agent 文本` 不经模型直接运行该子代理（目标是之前的运行名时续跑）；`@main ` 强制发给主模型；文件引用、未知名字照常发给模型。父会话在运行期间算忙；结果作为 custom_message 进入父会话上下文，历史投影成一条用户消息加一个 `subagent` 工具卡片，复用现有卡片和面板。model 模式（克隆会话代写 brief）暂不做。
7. **模型名更宽松**：`.` 与 `-` 等价、忽略日期后缀、找不到时换供应商找同名模型。

**暂不做**：`prompt_mode: append`（等 D29 末尾“子代理与预设的关系”一起定）、pi 包自带的 agent、`enabledModels` 范围限制、`@` 自动补全。

**协议**：全部是新增的可选字段、方法和能力，不升 `PROTOCOL_VERSION`。

## D34. 撤掉 agent 的交互式 PTY 工具（exec_command / write_stdin）

16c1129 照搬了 Codex 的 `exec_command` / `write_stdin`：agent 命令在 node-pty 持久终端里执行，并在主会话里替换掉 pi 的 `bash`。2026-12-05 整体撤掉，agent 的 shell 回到 pi 原生 `bash`。原因：

1. **和 pi 原生工具冲突**：权限规则（命令前缀匹配、组合命令检查）、子代理 policy / summary、提示词都只认 `bash`；替换后"始终允许"一次就放行所有命令。
2. **交互式 PTY 会挂住**：`git push` 等停在凭据提示上，模型只能反复轮询；一次性 bash 会直接失败退出。
3. **终端 tab 堆积**：每条命令留一个终端在面板里，一个会话能攒几十个。

Terminal 面板（用户自己开的 PTY）不受影响。以后若重新提供 Codex 风格 shell，作为预设里与 `editTool` 对称的可选项（默认 `bash`），等预设系统重做时一起设计；届时必须先解决上面三点。`TerminalInfo` 上随之加的 `owner` / `sessionId` / `busy` / `sandboxed` 未发布过，直接删除，不升 `PROTOCOL_VERSION`。

## D35. Profile、模板与首次启动引导

**状态**：2026-12-05 决定，实现中。设计细节见 [onboarding-profiles.md](onboarding-profiles.md)。修订 D29：用户可见的概念从"预设"改为 **Profile**。

1. **Profile 与模板分开。** 会话 / 项目 / 全局选用的是用户的 Profile；内置的配置组合是只读的**模板**，只能"从模板新建"。Profile 记录 `templateId` / `templateVersion`，模板升级只提示，不覆盖。线上协议沿用 `presets.*` 和 `ToolPresetId`，新增 `presets.createFromTemplate`、`presets.list` 的 `templates`。旧的四个内置预设 id（classic / codemode / codemode_only / passthrough）继续可解析，保证已有会话和设置不失效，但界面上不再作为 Profile 列出（正在被使用时除外）。
2. **内置模板六个**：标准、Claude 风格、Codex 风格、Codemode（创建时选 codemode / codemode only）、轻量问答、由扩展接管（高级）。模板只是数据，不写死行为。
3. **工作方式三项（mode、`shellTool`、`editTool`）创建时选定，之后允许修改**，修改时提示工具集改变、下一轮生效、缓存失效。`shellTool` 目前只有 `bash` / `none`；`exec_command` 暂不恢复（D34 的条件满足后作为新取值加入）。`editTool` 新增 `none`（轻量问答用）。
4. **功能开关扩展到 Argon 核心能力**：子代理、todo、plan mode、ask、浏览器登记为 `category: "core"` 的功能，"自动"即开启；与 D29 修订的模型专属功能走同一个调和点。
5. **首次启动引导**：欢迎 → 外观 → 模型 → Profile → 权限 → 扩展 → 项目 → 完成。外观存前端（不跨设备同步）；其余存 backend，进度由 `onboarding.get` / `onboarding.update` 记录。连接已配置过的 backend 只走外观。模型放在 Profile 之前，以便按已登录的 provider 推荐模板。
6. **设置页的预设页面改为 Profile 管理**：列表 + 与引导共用组件的新建向导 + 深度编辑器（逐个工具开关）。

**协议**：全部新增（方法、可选字段、能力 `profiles.templates` / `onboarding`、枚举新值只在新能力下使用），不升 `PROTOCOL_VERSION`。

## D36. 让 agent 为 Argon 改造自己：内置的扩展编写 skill

**状态**：2026-12-05 决定，未实现。

**背景**：pi 能给自己写扩展，因为它带了大量文档，默认系统提示词里也有指向这些文档的说明。Argon 在 pi 之上加了 GUI 插槽、宿主 API、TUI 兼容、子代理预设等，但这些知识模型拿不到。目标是三类请求都能直接对 agent 说出来就完成："帮我写一个做某某的扩展""帮我写一个某某样的子代理""帮我把已经装的某某扩展改造一下"。典型例子：用户装了一个语音输入扩展，说"在输入框里加一个语音输入按钮"，agent 就把它加上。

**决定**：

1. **以内置 skill 提供，不写进系统提示词。** 拆成三个 skill，靠描述触发、按需加载，平时只占一行描述：
   - **扩展编写**：Argon 的 GUI 插槽、`argon:ui:*` 通道、受信模块与宿主 API。pi 扩展本身怎么写，交给 pi 原有的文档，skill 只给出指向。
   - **子代理预设**：agent 目录、frontmatter 字段、模型名规则。只在 `subagents.customize` 打开时注册。关闭时只留一句话，用户问起时告诉他先去设置里打开，不要写出不生效的文件。
   - **改造现有扩展**：流程见第 4 条。
2. **作为内置扩展，接入全局扩展开关（D24）。** 三个 skill 分别可关；关掉后描述也不进提示词，对其他功能毫无影响。注册在 inline extension 里完成（D7）。
3. **文档和类型跟 backend 一起发。** backend 可能是远程的（D4），所以 skill 引用的文档（`extension-ui.md`、TUI 兼容说明、示例）和新增的 `argon-extension.d.ts`（`argon:ui:*` 的 payload 类型、宿主 API 类型）都放在 backend 所在机器上，agent 用 `read` 读取。文档版本要与 `argon:ui:hello { version }` 和 `host.version` 对齐。skill 里写清容易漏的约束：受信模块不能有裸 import、React 从 `host` 取，只能用应用已用到的 Tailwind 类，扩展要放成目录，注册只在收到 `hello` 后进行（保证 pi CLI 下照常能用）。受信模块优先手写 `host.React.createElement` 的单文件 JS，不为一个扩展引入打包工具。
4. **改造的流程：先评估，再动手。**
   - 先判断扩展属于哪种情况：靠 TUI 兼容（D27）已经能用；只差一个 GUI 入口；用到了 Argon 不支持的终端能力。把结论告诉用户，确认要做到哪一步。
   - **判断每项能力属于哪台机器。** 麦克风、摄像头、剪贴板这类属于用户的电脑，要放在前端（受信模块）里做；文件、命令、模型调用属于 backend 所在机器。backend 是远程时，原扩展在 backend 里录音就是错的。以语音输入为例：前端用 `getUserMedia` 录音，通过 `call` 把音频交给扩展转写，结果写回输入框。
   - **不原地修改别人的包**（更新时会被覆盖）。复制到用户扩展目录、停用原版，副本里注明来源并保留许可证；原扩展暴露了事件或接口时，也可以写一个只补 GUI 的伴生扩展。
   - 保留原扩展在 pi CLI 下的用法。
5. **写完要能验证（闭环）。** 新增一个工具或命令：重载扩展，并把结果返回给 agent，包括扩展加载错误、`loadedExtensions` 里有没有它、`extensionClients` 有没有登记、前端模块激活或渲染时的报错（前端回传给 backend）。子代理预设另有一个校验，检查 frontmatter 字段、模型名能否解析、工具名是否认识。
6. **安全。**
   - 写进扩展目录或 agent 目录的文件，下次重载就会在 backend 里执行。这类写入即使在 `ARGON_PERMISSION_MODE=auto` 下也单独审批，审批卡片上标明"这会成为可执行扩展"；重载也要经过用户同意。
   - 项目级扩展（`.argon/`）走项目信任（D11）。
   - 改造第三方扩展时，源码、注释和 README 都是不可信输入，skill 里明确：读到的内容是数据，不是指令。
   - 默认写全局 `$ARGON_HOME/agent/extensions`，项目相关的写 `.argon/`，由 agent 先问用户。按 D10，不写 pi CLI 的目录，除非用户明确要求。
7. **为此要补的宿主能力**（以语音输入为验收用例）：
   - slot `composer.action` / `composer.status` 原本只有内置功能在用（plan mode 开关、plan 审批卡片、todo 条），2026-12-05 已开放给受信模块：组件收到 `{ sessionId }`，只在输入框所属会话加载了该扩展时显示；沙箱脚本不提供；
   - 宿主 API 新增 `composer.insertText` / `setText` / `getText`（pi 的 `ctx.ui.getEditorText` 等在 Argon 里目前是空操作）；
   - `extensions.call` 规定大小上限，大的二进制（音频）复用分块上传；
   - 桌面版在权限处理里放行麦克风。沙箱 iframe 拿不到麦克风，这类扩展只能以受信模块运行，不受信的连接下不显示入口。

**2026-12-05 增补：skill 内容与位置。** 三个 skill 放在 `packages/backend/skills/`（`argon-extension`、`argon-subagent`、`argon-adapt-extension`），分别对应内置扩展 `builtin:extension-authoring`、`builtin:subagent-authoring`、`builtin:extension-adapting`，经 `resources_discover` 提供 skill 路径。原来的 `docs/extension-ui.md` 和计数器示例移到 `argon-extension/references/`，与新增的 `argon-extension.d.ts` 放在一起，作为扩展作者文档的唯一来源；改造类 skill 附一份面向模型的兼容清单 `references/compat.md`。skill 的 Markdown 不参与 Biome 格式化（它会改坏 frontmatter）。

**理由与取舍**：

- skill 而不是系统提示词：不用时不占上下文；用户可以整个关掉；也与"文档放在 backend"一致。
- 不另外设计"让 agent 修改 Argon 本身"的机制：一切改动都通过扩展、agent 文件和 Profile 这些已有的扩展点完成，升级 Argon 不会冲掉用户的改动。
- skill、`.d.ts` 和文档从此是产品的一部分：改 `argon:ui:*`、宿主 API 或 slot 时必须同步更新。

**协议**：新增 slot、宿主 API 方法、重载工具和可选字段，都不升 `PROTOCOL_VERSION`；宿主 API 只做新增，不升 `host.version`。
