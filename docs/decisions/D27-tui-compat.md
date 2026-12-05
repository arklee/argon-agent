# D27. pi 扩展的 TUI 兼容

**日期与状态**：2026-11-29，已实现（T0–T5），用 pi 自带示例扩展冒烟通过。详细方案、实测结果和任务拆分见 [TUI 兼容](../tui-compat.md)。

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
