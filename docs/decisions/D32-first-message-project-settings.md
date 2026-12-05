# D32. 新会话的第一条消息把模型和预设写进项目设置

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
