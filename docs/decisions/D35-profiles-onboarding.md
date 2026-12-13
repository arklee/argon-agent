# D35. Profile、模板与首次启动引导

> **2026-12-08 修订**：多 Profile、模板与每会话/项目切换已由 [D44](D44-single-config-presets.md) 取消，改为内置预设 + 全局单一配置；首次启动引导与功能开关继续生效。

**状态**：2026-12-05 决定，实现中。设计细节见 [onboarding-profiles.md](../onboarding-profiles.md)。修订 D29：用户可见的概念从"预设"改为 **Profile**。

1. **Profile 与模板分开。** 会话 / 项目 / 全局选用的是用户的 Profile；内置的配置组合是只读的**模板**，只能"从模板新建"。Profile 记录 `templateId` / `templateVersion`，模板升级只提示，不覆盖。线上协议沿用 `presets.*` 和 `ToolPresetId`，新增 `presets.createFromTemplate`、`presets.list` 的 `templates`。旧的四个内置预设 id（classic / codemode / codemode_only / passthrough）继续可解析，保证已有会话和设置不失效，但界面上不再作为 Profile 列出（正在被使用时除外）。
2. **内置模板六个**：标准、Claude 风格、Codex 风格、Codemode（创建时选 codemode / codemode only）、轻量问答、由扩展接管（高级）。模板只是数据，不写死行为。
3. **工作方式三项（mode、`shellTool`、`editTool`）创建时选定，之后允许修改**，修改时提示工具集改变、下一轮生效、缓存失效。`shellTool` 目前只有 `bash` / `none`；`exec_command` 暂不恢复（D34 的条件满足后作为新取值加入）。`editTool` 新增 `none`（轻量问答用）。
4. **功能开关扩展到 Argon 核心能力**：子代理、todo、plan mode、ask、浏览器登记为 `category: "core"` 的功能，"自动"即开启；与 D29 修订的模型专属功能走同一个调和点。
5. **首次启动引导**：欢迎 → 外观 → 模型 → Profile → 权限 → 扩展 → 项目 → 完成。外观存前端（不跨设备同步）；其余存 backend，进度由 `onboarding.get` / `onboarding.update` 记录。连接已配置过的 backend 只走外观。模型放在 Profile 之前，以便按已登录的 provider 推荐模板。
6. **设置页的预设页面改为 Profile 管理**：列表 + 与引导共用组件的新建向导 + 深度编辑器（逐个工具开关）。

**协议**：全部新增（方法、可选字段、能力 `profiles.templates` / `onboarding`、枚举新值只在新能力下使用），不升 `PROTOCOL_VERSION`。

**2026-12-13 修订**：支持 `codex.exec` 的 backend 按 [D34 修订](D34-no-pty-tools.md) 增加 `shellTool: "exec_command"`，与 VM 模式、编辑工具独立。内置预设更新不覆盖已有配置。
