# Argon

Argon 是基于 pi coding agent（`@earendil-works/pi-coding-agent`）的 GUI agent。它不只是给 pi 套一个图形界面，必要时也会改动 pi 的行为。目标外观对标 ChatGPT / Claude 桌面应用。

- 文档总目录：[docs/README.md](docs/README.md)。
- 选型和架构决策：[docs/decisions/](docs/decisions/README.md)，每条一个文件，索引在 README。要推翻某条决定前，先读对应文件；新增决策按索引里的“写法”来。
- 路线图和 TODO：[docs/roadmap.md](docs/roadmap.md)，只放没做完的事。完成一项就从 roadmap 删掉，在 [docs/history.md](docs/history.md) 对应小节追加一行摘要；发现的新问题记到对应小节或"技术债"。

## 架构

```
packages/shared   协议类型、AgentClient 接口与 WebSocket 实现、SessionMirror、事件 reducer
                  —— 纯 TS，不依赖 Node / Electron / React
packages/backend  纯 Node：内嵌 pi SDK，每个会话对应一个 AgentSessionRuntime，经 WebSocket 提供 Argon 协议
packages/web      React 19 + Vite + Tailwind v4 + shadcn/ui（radix-nova）+ zustand + streamdown
```

规划中的后续阶段（还没开始）：

- `packages/desktop`：Electron 壳。只管窗口和原生能力，并负责拉起 backend（放在 utilityProcess），renderer 直接复用 `packages/web`。
- 远程 backend：经 SSH stdio 或 daemon + WebSocket 连接。协议已按远程来设计，但传输、部署、认证都还没做。

## 必须遵守的边界

以下规则保证本地和远程用的是同一套代码。如有违反，以后要大改。

1. **backend 一律视为远程。** 前端只能通过 `AgentClient` 访问后端。前端不准 import Node 模块，也不准自己做文件 IO。路径对前端来说是不透明字符串，属于 backend 所在机器，只能显示、不能拿来做 IO。需要文件能力就在 backend 加方法（参照 `fs.listDir`）。
2. **协议必须可序列化。** `packages/shared/src/protocol.ts` 里的类型只能用 JSON 能表示的值：不能有函数、class 实例、Date、Buffer。新增方法时：先在 `Methods` 里加类型，再在 `backend/src/server.ts` 的 handler 表里实现。改协议时先判断是否破坏兼容（远端 backend 不会和桌面同时升级）：新增方法、可选字段、事件类型或能力（`Capability`）都不升版本，对方没声明的能力就不用；修改或删除已有字段的含义、可选改必填、改变已有方法的语义或时序，必须升 `PROTOCOL_VERSION`；只有不再支持旧协议时才提高 `MIN_PROTOCOL_VERSION`。拿不准时按破坏性处理（见 docs/remote.md“版本兼容”）。
3. **pi 的类型不出 backend。** pi 的消息和事件统一在 `backend/src/translate.ts` 和 `backend/src/managed-session.ts` 里转换成 Argon 类型。shared 和 web 都不准 import `@earendil-works/*`。pi 升级时只改这两处。
4. **会话状态只有一个来源。** backend 用 `shared/src/reducer.ts` 对自己发出的事件求出权威的 `SessionState`，前端的 `SessionMirror` 对同样的事件跑同一个 reducer。所以 reducer 必须是纯函数且不可变更新（有测试保证）。不要在前端另造一套状态机。
5. **事件带序号，断线可恢复。** 每个会话的事件 `seq` 单调递增，backend 保留一个回放缓冲区。客户端用 `sessions.attach { sinceSeq }` 补发漏掉的事件，缓冲区不够时拿完整快照。backend 重启后 seq 会从头计数，此时 mirror 会按 sessionPath 重新打开会话，并强制采用新快照。
6. **agent 生命周期独立于客户端。** 客户端断开不影响任务继续运行。待决交互（工具审批、扩展弹窗）由 backend 的 `InteractionBroker` 持有，任何客户端重连后都能看到并回答，且只接受第一次回答。
7. **命令幂等。** `sessions.prompt` 必须带客户端生成的 `clientMessageId`，重发不会重复执行。
8. **改 pi 的优先级：** inline extension（例如 `backend/src/permissions.ts`）> SDK 参数 > patch-package > fork。能用扩展解决的，就不要打补丁。
9. **只用第三方代码的一部分时，放进 `packages/backend/vendor/`**（见 D18 和 `vendor/README.md`）：只取用到的文件，改动越少越好，用 `npm run vendor -- sync` 跟随上游。不要为了一个功能整包安装，也不要按 Argon 风格重写上游代码。

## pi SDK 注意事项（当前钉在 1.10.0）

- 用 `createAgentSessionRuntime`，不要直接用 `createAgentSession`。原因是 `runtime.dispose()` 会发出 `session_shutdown`，MCP 等扩展靠这个事件关闭子进程；单独调用 `session.dispose()` 不会发。
- 先 `subscribe` 再 `bindExtensions`，否则 `session_start` 阶段产生的事件会丢。
- `agent_end` 不代表一轮结束，后面还可能有重试、压缩或续跑。判断结束要以 `agent_settled` 为准。
- UI 里的历史从 `sessionManager.getBranch()` 投影得到（包含压缩之前的条目），不能用 `session.messages`，因为那是模型实际看到的、可能已被压缩的上下文。
- pi 默认不审批任何工具调用。Argon 用 `argon-permissions` inline extension 拦截 `tool_call`：只读工具（read/grep/find/ls）直接放行，其他都要询问。codemode 的嵌套调用（带 `parentToolCallId`）随父调用一起审批。
- 扩展以 `mode: "tui"` 绑定（pi 让扩展用 `ctx.mode === "tui"` 守卫自定义组件，见 D27）。`ctx.ui.custom()` 由 `backend/src/tui-host.ts` 在无界面的 TUI 里运行：识别出 pi-tui 的 `SettingsList` / `SelectList` 时翻译成 GUI 控件，否则以终端视图显示、转发按键；工具 / 消息 / 条目渲染器和 header / footer 渲染成带 ANSI 的行（`extension-render.ts`）。不为单个扩展的画法做专门组件。
- 所有会话共用同一个 `ModelRuntime`（由 `SessionRegistry` 创建），它读写 `$ARGON_HOME/agent/auth.json`，配置、登录状态、会话均与 pi CLI 隔离。项目配置使用 `.argon/`。
- `patches/` 里有 patch-package 补丁（`postinstall` 自动应用）：给内置 MCP 扩展加了 `argon:mcp:*` 事件通道（由 `backend/src/mcp-bridge.ts` 使用），以及 `registeredServerConfig` / `updateRegisteredConfig` 两个选项（扩展注册的服务器也能按会话启停，见 D16）。改 pi 文件后补丁要手动用 `git diff --no-index` 重新生成（patch-package 自己生成会失败）。
- MCP 扩展通过 `loadConfig` / `updateConfig` 实现会话级启停（见 D16）；MCP 配置辅助函数按文件 URL 导入，升级 pi 时需核对路径和接口。
- 升级 pi 时：同步 `AGENTS.md` 和 `CLAUDE.md` 的 SDK 版本；先看 CHANGELOG，确认补丁还能应用（或官方已提供等价接口，可以删掉补丁），再检查 `translate.ts` / `managed-session.ts` 依赖的事件结构，跑一遍真实会话冒烟（发消息、工具审批、重连）。TUI 兼容还要核对：`tui-host.ts` 的 `readList` 读到的 pi-tui 私有字段（`items`、`filteredItems`、`selectedIndex`、`searchEnabled`、`searchInput`、`submenuComponent`）、`keyData` 用的 keybinding id、按文件路径导入的 pi 主题模块、`ui-bridge.ts` 的 `toTerminalLine` 处理的光标标记（`\x1b_pi:…`），以及 `ToolRenderContext` 的字段；然后用 pi 自带的示例扩展冒烟（做法见 docs/tui-compat.md“冒烟”）。子代理（D47）还读写了 `AgentSession` 的私有字段：`_pendingNextTurnMessages`（切换分支时撤回暂存的结果通知）、`_runSystemPromptOptions` / `_baseSystemPromptOptions`、`_hiddenDeclarations`（分叉时复制父会话的提示词配置），并把分叉子会话的 `agent.sessionId` 设成父会话的（OpenAI 的 `prompt_cache_key` 和会话亲和头用它）；升级时核对这些字段，再跑 `test/subagent-fork-parity.test.ts`。Codex VM / PTC 模式靠删除 pi 的 `codemode` 和 `mcp_servers` 两个提示词段来避免错误指引（`vm-codemode/prompt-guard.ts`，排在 pi 的 `mcp` 扩展之后），升级时跑 `test/vm-prompt-sentinel.test.ts`：pi 新增引用 codemode / `api()` 的段落或改了段名，它会失败。Argon 自己启动 shell 的地方（沙箱、`exec_command`）都经 `shell-spawn.ts` 按 pi 的 `ShellConfig`（`commandTransport` 等字段）生成 argv 和环境变量，升级时核对 `ShellConfig` 的字段、`SHELL_COMMAND_ENV_VAR`，以及 powershell 工具本地执行时给命令加的前后缀（沙箱路径照抄了一份，有测试守住）。轮次净 diff（`turn-diff.ts`）包住了 `AgentSession._beforeToolCall`（顶层和嵌套调用共用的执行前边界，pi 用 `this._beforeToolCall(...)` 调用，实例上覆盖才生效），升级时核对它的签名和调用方式。系统提示词方面：`preset-extension.ts` 的 `buildToolsSection` / `buildRulesSection` 照抄了 pi `core/system-prompt.js` 默认分支（pi 未导出），由 `preset-extension.test.ts` 的对拍测试按文件路径导入守住；扩展在 `before_agent_start` 里优先写 `systemPromptOptions.sections`，只有已被 `forceSystemPrompt` 锁定时才返回 `systemPrompt`。`magpie-pi` 的 peer 依赖钉在旧的 pi 小版本上，根 `package.json` 的 `overrides` 要同步改成新版本；装完用 `npm ls @earendil-works/pi-coding-agent` 确认只有一份（有两份时补丁会打在旧的那份上）。直接 `npm install` 往往留下旧版本：先删掉 `package-lock.json` 里所有 `@earendil-works/pi-*` 条目再装。补丁文件名要跟着改版本号。patch-package 不接受行号偏移：即使 `patch --dry-run` 能打上，只要有偏移也会失败，此时同样用 `git diff --no-index` 重新生成。

## 安全

backend 能执行 shell 命令，所以：默认只监听 127.0.0.1；WebSocket upgrade 时校验 Host（防 DNS rebinding）和 Origin 白名单（`ARGON_ALLOWED_ORIGINS`）；第一帧必须带 token，校验用 timingSafeEqual。这几项检查都不要放宽。日志写 stderr，stdout 留给将来的 stdio 传输。

## 常用命令

```bash
npm run dev          # backend (tsx watch, :7878) + web (vite, :5173)，就绪后自动打开带 token 的链接（--no-open / ARGON_NO_OPEN=1 关闭）
npm run typecheck    # 所有包
npm test             # vitest
npm run smoke        # 端到端冒烟（真实 backend 和模型）
npm run lint         # biome；npm run format 自动修复
npm run vendor -- check   # vendor 是否有上游更新；sync / diff / add 见 packages/backend/vendor/README.md
```

环境变量（backend）：`ARGON_HOME`（默认 `~/.argon`）、`ARGON_PORT`、`ARGON_HOST`、`ARGON_TOKEN`、`ARGON_ALLOWED_ORIGINS`、`ARGON_PERMISSION_MODE=ask|auto`、`ARGON_LOG_LEVEL`、`ARGON_SESSION_IDLE_UNLOAD_MS`（无人查看的空闲会话多久后卸载，默认 5 分钟，0 关闭，见 D56）、`ARGON_BUN_MIRROR`（magpie 下载 Bun 的来源，见 docs/desktop.md）、`ARGON_TOOLS_MIRROR`（rg / fd 的下载源，见 D23）、`ARGON_BUNDLED_TOOLS`（桌面版内置 rg / fd 的目录，由 main 设置）。dev token 保存在 `$ARGON_HOME/dev-token`。

## 分工：Claude 设计与审查，Codex 实现

本项目里 Claude 负责设计、规划和审查，具体的非 UI 代码实现交给 Codex（经 codex-plugin-cc 的 `codex:codex-rescue` agent）。GPT 额度更宽裕，且更擅长忠实执行明确的指令；但不擅长 UI，所以 UI 仍由 Claude 来写。

- **Claude 自己做：** 需求分析、方案与架构设计、协议/接口契约（`protocol.ts` 的类型、方法签名）、拆分任务、UI 设计与实现（`packages/web` 的组件、布局、样式、交互、i18n 文案）、审查 Codex 的改动、更新 `docs/`。
- **交给 Codex：** backend 逻辑、shared 里的 reducer/客户端实现、vendor 同步、测试、脚本、机械性重构、按已定方案修 bug。
- **小改动不委托：** 几行就能改完、或者写 brief 比直接改还费事的，Claude 直接改。
- **brief 要自包含：** Codex 看不到本次对话。写清目标、确切的接口契约、允许改和禁止改的文件（避免和 Claude 并行改 UI 时冲突）、要遵守的 CLAUDE.md 边界、"不要 commit"，以及验收命令（`npm run typecheck`、`npm test`、`npm run lint`）。
- **后台运行，先审后用：** Codex 任务放后台，Claude 期间可以并行写 UI。完成后 Claude 必须读 diff、跑验收命令，确认符合设计和上面的边界规则；有问题就把具体意见发回给 Codex 修，而不是自己大段重写。
- **大改动加一道独立审查：** 较大的 diff 可以再起一个只读的 Codex 任务做交叉审查，Claude 汇总后再判断。
- Codex CLI 由用户自行安装管理（`~/.local/bin`），不要用 npm 安装或升级。

## 约定

- TypeScript strict（开了 `noUncheckedIndexedAccess`）；ESM；包之间直接引用 TS 源码（`exports` 指向 `src/index.ts`）。
- Biome 负责格式化和 lint（tab 缩进，行宽 120）。`packages/web/src/components/ui` 是 shadcn 生成的代码，不参与 lint，需要时用 `npx shadcn add` 更新。
- 前端输入框处理 Enter 时必须检查 `isComposing`（中文输入法）。
- 界面文字统一使用 i18next。以 `en.ts` 为源，新增词条时同步更新 `en.ts` 和 `zh-CN.ts`。后端、pi 和扩展提供的文本保留原文。
