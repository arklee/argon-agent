# D58. GUI 交互原语、内置让位与 Goal 去特权

**状态**：2026-12-13，已实施。接在 [D57](D57-gui-plugin-sdk.md) 之后，落实 [可替换的内置功能](../gui-replaceable-features.md) 第 1–2 步（交互原语、`yieldedBuiltins` 与 Goal 去特权）。

**背景**：UI0–UI5 完成后，内置功能与第三方扩展仍存在两层不平等：一是公开 SDK 缺少输入框胶囊、弹窗、输入框读写、`@` 补全、只读文件定位、扩展样式表与静态 SVG 图标等交互原语；二是 `BuiltinHost.goal` 依赖宿主的“以用户身份发送 `/goal` 消息”特权，且后端仅通过 `builtinSubagentTools` 布尔值报告内置子代理是否让位，无法统一处理 `builtin:todo`、`builtin:goal` 等其他可替换内置扩展的让位。

**决定**：

1. **开放宿主交互原语**：在 `@argon/gui-sdk` 公开 `composer.pill`、`gui.dialogs`、`gui.composer`（含 `registerMention`）、`gui.files.open`、`gui.styles`、`gui.icons` 以及扩充后的 `host.ui` 组件。所有原语均严格绑定宿主签发的 `Scope` 与 `scope.signal`，不授予跨会话、文件内容读写或替用户发送消息的权限。
2. **内置让位由 backend 统一报告，不做固定提供者表**：
   - 将 `builtinSubagentTools` 泛化为 `SessionState.yieldedBuiltins?: string[]`（随 `extensions_loaded` 下发，保留 `builtinSubagentTools` 兼容旧端）。当已加载的可替换内置扩展因同名扩展顶替而未注册其工具或命令时，由 backend 报告它已让位。
   - 宿主槽位过滤与 `@` 补全检查统一依据 `loadedExtensions` 和 `yieldedBuiltins` 隐藏已让位的内置 UI；第三方扩展启用后自行通过公开 SDK 注册贡献，不在 backend 维护写死的功能名枚举表。
3. **Goal 去特权**：`builtin:goal` 在 backend 通过 `argon:ui:serve` 提供 `pause`、`resume`、`complete`、`clear`、`edit` 五个扩展方法；前端 Goal 插件改为只使用公开的 `GuiHost`（`scope.extension.call` + `gui.dialogs.prompt`），删除 `BuiltinHost.goal` 与对应的内置适配器。

**理由与取舍**：相比维护一张“功能名 → 提供者”的中心化映射表，让内置扩展自行报告让位、第三方自行注册贡献能自然支持不同工具名/命令名以及多个模式或状态条共存。接受 `SessionState` 与 `extensions_loaded` 增加可选字段的微调（不升 `PROTOCOL_VERSION`），换取所有可替换内置功能与第三方扩展遵循同一套激活与隐藏规则。

**考虑过的方案**：

- _在 backend 维护 `featureProviders` 映射表_：当第三方扩展改用不同工具名或命令名时难以推断归属，且会与多模式共存冲突。
- _Goal 的 `edit` 保留发送 `/goal edit` 命令_：仍需要保留 `BuiltinHost.goal`；改为前端 `gui.dialogs.prompt` 收集后直接调用扩展方法，彻底消除 `BuiltinHost.goal`。
