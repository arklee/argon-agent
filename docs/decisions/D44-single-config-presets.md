# D44. 取消多 Profile，改为内置预设 + 全局单一配置

**状态**：2026-12-08 决定，已实施。修订 [D29](D29-user-presets.md)、[D32](D32-first-message-project-settings.md)、[D35](D35-profiles-onboarding.md)。

**背景**：

此前（D29 / D35）把内置方案拆成只读“模板”，让用户创建多个可自由切换的 Profile，并支持按会话、按项目覆盖以及按模型 `match` 自动匹配。实际使用中，绝大多数用户只用一套固定配置（或一个常用模型），多 Profile 列表、聊天顶栏切换器、项目级预设覆盖与模型匹配规则带来了不必要的概念和界面复杂度。

**决定**：

1. **取消多 Profile，后端只保存一套全局 `AgentConfig`**（`$ARGON_HOME/agent-config.json`）。所有会话与项目统一使用这套配置；不再有聊天顶栏预设切换器、不再有项目级 `toolPreset` 覆盖（D32 只保留模型与思考级别写入项目设置）、不再有 `match` 自动匹配。
2. **保留内置预设（`PresetInfo`）作为只读起点**：`standard`、`traditional`、`codex`、`deepseek`、`minimal`（`deepseek` 于 2026-12-08 加入）。首次启动引导或设置页点击“套用其他预设”时，基于某个内置预设初始化或整套覆盖当前 `AgentConfig`（记录 `presetId` / `presetVersion`）。
3. **设置页直接平铺编辑当前配置**：在 设置 → 预设 里直接展示 工作方式 / 功能 / 工具 / 提示词 四个标签页，顶部显示当前基于的预设与“套用其他预设”弹窗入口，底部保留 `presetsEnabled` 总开关。
4. **清理协议并升级版本**：移除 `profiles.templates` 能力、`ToolPresetId` / `AgentPreset` / `ProfileTemplateInfo` / `ToolPresetInfo`、`tool_preset_changed`、`sessions.setToolPreset`、`toolPresets.list`、`presets.list`、`presets.createFromTemplate`、`presets.delete` 等多 Profile 字段与方法；新增 `AgentConfig`、`AgentConfigInfo`、`PresetInfo` 及 `presets.get` / `presets.save` / `presets.apply`。`PROTOCOL_VERSION` 与 `MIN_PROTOCOL_VERSION` 升至 `3`。
5. **旧数据迁移**：backend 启动时若无 `agent-config.json`，从旧的 `presets.json` 和 `settings.json` 的 `defaultToolPreset` 迁移出一条配置（找不到则回退到 `standard`）；`onboarding.json` 里已完成步骤中的 `"profiles"` 自动映射为 `"presets"`。
