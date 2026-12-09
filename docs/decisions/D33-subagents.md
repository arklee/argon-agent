# D33. 子代理：自定义开关，以及向 tintinweb/pi-subagents 看齐的部分

**日期与状态**：2026-12-05，已实现。执行模型、`subagent` 工具、上下文继承和 `@` 提及已由 [D47](D47-async-subagents.md) 取代；自定义开关和 frontmatter 字段仍有效。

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
