# pi 扩展的 TUI 兼容

决策见 [decisions D27](decisions.md#d27-pi-扩展的-tui-兼容)。日期与状态：2026-11-29，T0–T5 已实现并实测。下文“协议草案”是设计时的版本，以 `packages/shared/src/protocol.ts` 为准（实现中新增了 `activate` 动作，方法名为 `interactions.tuiAction`）。

## 背景

Argon 用 `mode: "rpc"` 绑定扩展，`ui-bridge.ts` 提供的 `ExtensionUIContext` 只接通了对话框（select / confirm / input / editor）、notify、status、文本 widget 和 working message，其余 TUI 能力是空操作。又因为传入的是真实 uiContext，`ctx.hasUI === true`，扩展不会走自己的"无 UI"分支。

现状下扩展失效的几类（按本方案的处理）：

| 类别                         | 例子                                                                                                                                      | 本方案                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `/xxx` 进入菜单做开关、选择  | pi 示例 `tools.ts`（SettingsList）、`preset.ts`（SelectList）                                                                             | **第 1 层：翻译成原生 GUI**                 |
| 其他 `ui.custom()` 交互组件  | 自写列表、问答、计划审阅                                                                                                                  | **第 2 层：终端面板兜底**                   |
| 小游戏、交互式 diff、overlay | `snake.ts`、`doom-overlay`                                                                                                                | 第 2 层"能跑"，不保证好用；专门适配以后再说 |
| 显示类                       | 工具 `renderCall` / `renderResult`、`registerToolRenderer`、`registerMessageRenderer`、`registerEntryRenderer`、`setFooter` / `setHeader` | **第 3 层：渲染成带颜色的文本块**           |
| 输入框类                     | `setEditorComponent`、`getEditorText`、`addAutocompleteProvider`                                                                          | 不在本方案内                                |
| 快捷键 / CLI flag            | `registerShortcut`、`registerFlag`                                                                                                        | 不在本方案内（见末尾"以后"）                |

另一个障碍：Argon 以 `mode: "rpc"` 绑定扩展，而 pi 让扩展用 `ctx.mode === "tui"` 守卫自定义组件（pi 示例 `tools.ts`、`todo.ts`、`qna.ts` 都这么做），所以即使实现了 `custom()`，这些扩展也会拒绝运行。决定改报 `"tui"`，见 D27 第 6 条。

额外发现的现存 bug：Argon 从未调用 pi 的 `initTheme()`。pi 的全局 `theme` 是一个 Proxy，没初始化时任何访问都抛 `Theme not initialized`，所以 `getSettingsListTheme()`、`getSelectListTheme()`、`DynamicBorder` 一类在 factory 里就会抛错。T0 先修掉。

## 关键事实（已核对 pi 1.7.0）

1. **菜单扩展的写法很固定。** `ctx.ui.custom((tui, theme, kb, done) => …)` 里 new 一个 pi-tui 的 `SettingsList` 或 `SelectList`，外面用 `Container` 加标题 `Text` / `DynamicBorder` 包一层（tools.ts 还包了一个匿名对象，从根组件遍历不到列表）。
2. **扩展和 Argon 共用同一份 pi-tui。** 未打包的 Node 下，loader 用 jiti alias 指向 `pi-tui/dist/index.js`；实测扩展里 import 的 `SettingsList` 与 backend 直接 import 的是同一个 class。打包形态（Bun/SEA 的 virtual modules，`bundledPiTui` 也是 pi 自己 import 的那份）需要在桌面构建里再确认一次（T0 门槛）。
3. **`SettingsList` 的公开面足够驱动它：** `selectItem(id)`、`handleInput(data)`（Enter 触发 activateItem：有 `submenu` 就打开，有 `values` 就循环到下一个值并调 `onChange`）、`updateValue`、`render`。子菜单打开后 `render` 和 `handleInput` 都转给子菜单组件。
4. **`SelectList`：** `setSelectedIndex(i)`、`handleInput`（Enter → `onSelect`，Esc → `onCancel`）、`getSelectedItem()`、`render`。
5. 读列表内容只能读 TS 层面 private 的字段：`SettingsList.items` / `filteredItems` / `searchEnabled`，`SelectList.items` / `filteredItems`。只读，不写，**动作一律走公开方法加模拟按键**。

## 第 1 层：语义适配

新文件 `backend/src/tui-host.ts`（pi 类型不出 backend，CLAUDE.md 规则 3）。`ui-bridge.ts` 的 `custom()` 改为委托给它。

### 识别：抓取式渲染

backend 启动时（只做一次）给 `SettingsList.prototype.render`、`SelectList.prototype.render`、`Text.prototype.render`、`TruncatedText.prototype.render` 包一层：当全局的"抓取上下文"存在时把 `this` 记录下来，然后照常调用原方法。识别一次 = 打开抓取上下文 → `root.render(columns)` → 关闭。

- 记录到的实例是**这一帧实际画出来的东西**，所以包装对象、闭包都不影响；子菜单打开时自然抓到的是子菜单里的列表。
- 一帧里恰好一个 `SettingsList` 或一个 `SelectList`（Text 之类不算）→ 语义视图；零个或多个 → 终端视图（第 2 层）。
- `Text` 记录下来的文字（去 ANSI，去空行）作为视图的 `text`，第一行当 `title`。抓不到 Text 时（tools.ts 的匿名标题组件）用 root 渲染结果里列表之前的非空行。
- 每次组件 `requestRender()`（节流 50ms，沿用 widget）和每次动作之后都重新识别一次，生成新快照，`revision + 1`。

### 动作翻译

| GUI 动作                                                 | backend 执行                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `set { id, value }`（SettingsList，`values` 里的值）     | `selectItem(id)`，然后发 Enter，直到 `currentValue === value`，最多 `values.length` 次；找不到就报错 |
| `open { id }`（SettingsList，有 `submenu`）              | `selectItem(id)` + Enter                                                                             |
| `pick { index }`（SelectList，index 指 `filteredItems`） | `setSelectedIndex(index)` + Enter                                                                    |
| `filter { query }`（可搜索的列表）                       | 先发足量退格清空，再逐字符发送                                                                       |
| `back`                                                   | 发 Esc：子菜单里是返回上一级，根上一般就是扩展自己调 `done()` 关闭                                   |
| `dismiss`                                                | 不经过扩展，直接 `custom()` resolve `undefined` 并 dispose（用户关窗、扩展不响应 Esc 时的兜底）      |

按键用 pi-tui 当前 keybindings 里 `tui.select.confirm` / `tui.select.cancel` 的第一个绑定，不写死 `\r` / `\x1b`。

做法的核心是"驱动 TUI 而不是替代它"：值怎么变、`onChange` 何时调用、子菜单的 `done()` 怎么回写，都由 pi-tui 自己的代码完成，Argon 只读快照。这样扩展在回调里调 `updateValue`、`selectItem`、`navigateTo` 等都照常生效。

### 生命周期

- `custom()` 调 factory（可能返回 Promise），factory 抛错 → 记日志、通知，resolve `undefined`（和现在一致，但扩展有了真实主题，抛错会少很多）。
- 扩展调 `done(result)` → resolve `custom()`、dispose 组件、`interaction_resolved`。
- 组件实例由 broker 持有到 resolve 为止。客户端断线不影响，重连后从快照里看到同一个交互继续操作。会话 dispose / `cancelAll` 时对 tui 交互执行 dismiss。
- `options.overlay` / `overlayOptions` 忽略（同样显示成对话框）；`onHandle` 给一个 no-op 的 `OverlayHandle`。
- `keybindings` 参数传 pi-tui 的 `getKeybindings()`。
- 主题：`initTheme("dark")` 后，`custom()` 和第 3 层都传 pi 的真实 `theme`。语义视图去掉 ANSI，终端视图和第 3 层保留 ANSI。widget 暂时保持 plain theme，不改现有行为。

## 第 2 层：终端视图

识别不出语义视图时，交互的 `view.mode = "terminal"`：

- backend 以客户端上报的列数渲染（默认 100，夹在 40–200），`lines` 保留 ANSI，最多 200 行（取最后 200 行，pi 的组件通常把关键信息放在底部）。
- 前端用 xterm.js 只读模式显示，每次快照整屏重画；xterm 的 `onData` 原样发 `keys { data }`，backend 转给 `root.handleInput(data)`。`resize { columns }` 改渲染宽度。
- 语义视图的对话框上也有"以终端显示"切换（`mode { mode: "terminal" | "auto" }`），用于识别得不好时用户自救。
- 鼠标、kitty 键盘协议、图片都不支持。

刷新频率：游戏类组件会频繁 `requestRender`。`interaction_updated` 节流到最多 20 次/秒；回放缓冲区里同一交互的旧 `interaction_updated` 可以被新的替代（实现时评估，至少不能挤掉其他事件）。

## 第 3 层：显示类

统一做法：在 backend 用 headless TUI 调用扩展的渲染函数，拿到 `string[]`（保留 ANSI，宽度 100，最多 200 行），作为可选字段放进状态；前端一个通用的 `AnsiBlock` 组件把 SGR 颜色、粗体、斜体、下划线转成 span，丢弃其他控制序列，OSC 8 超链接转成链接。ANSI 用 pi dark 主题生成，`AnsiBlock` 固定用深色底（和终端 tab 一致），两种界面主题下都可读。任何渲染抛错 → 记一次日志，退回现在的通用显示。

| 来源                                                      | 何时渲染                                                        | 放在哪                                             |
| --------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------- |
| 工具的 `renderCall`（含 `registerToolRenderer` 解析结果） | 参数完整后（`tool_execution_start`）                            | `ToolCallState.extensionView.call`                 |
| 工具的 `renderResult`                                     | 结束时；`tool_execution_update` 时以 `isPartial: true` 节流渲染 | `ToolCallState.extensionView.result`               |
| `registerMessageRenderer(customType)`                     | 自定义消息进入 transcript 时                                    | notice 条目的 `lines`                              |
| `registerEntryRenderer(customType)`                       | 投影历史时                                                      | 同上（目前不显示的自定义条目，有 renderer 才显示） |
| `setFooter` / `setHeader`                                 | 和组件 widget 一样挂载，requestRender 时重画                    | `SessionState.extensionChrome.footer` / `.header`  |

细节：

- `ToolRenderContext` 按 pi 的字段提供：`args`、`toolCallId`、`cwd`、`executionStarted`、每个 toolCallId 一份的 `state` 对象、`lastComponent`、`invalidate`（触发重新渲染）、keybinding 提示。`expanded` 固定为 `true`（GUI 卡片自己管折叠）。实现时以 pi 的 `tool-execution.ts` 为准核对字段。
- 历史投影（`getBranch()`）时同样渲染，按 toolCallId / entryId 缓存；重载扩展后清缓存。渲染跑在 managed-session 的投影步骤里，不放进 `translate.ts`（它保持纯转换）。
- footer 的第三个参数 `ReadonlyFooterDataProvider` 先给一个最小实现（cwd、git 分支取不到就返回 `undefined`、扩展 status 列表），实现时按类型补齐。
- 有 `extensionView` 的工具卡片：默认显示扩展视图，可切回 Argon 的通用视图；Argon 已有专门显示的内置工具（edit/write 的 diff、bash 等）不使用扩展视图，除非是扩展覆盖了同名工具。

## 协议草案

全部是新增，不升 `PROTOCOL_VERSION`（CLAUDE.md 规则 2）。新能力 `"interaction.tui"`。

```ts
export type Capability = ... | "interaction.tui";

export type InteractionKind = ... | "tui";

| (InteractionBase & {
		kind: "tui";
		/** Extension that opened it, e.g. its package or file name (display only). */
		source?: string;
		/** Bumped on every snapshot; actions carry it so stale clicks are rejected. */
		revision: number;
		view: TuiView;
  })

export type TuiView =
	| {
			mode: "settings";
			title?: string;
			text: string[];
			items: TuiSettingItem[];
			/** Index into `items` of the highlighted row. */
			selected?: number;
			/** Present when the list has search enabled. */
			query?: string;
			/** Labels of the submenus opened above this view, outermost first. */
			breadcrumb: string[];
	  }
	| {
			mode: "select";
			title?: string;
			text: string[];
			options: { label: string; description?: string }[];
			selected?: number;
			query?: string;
			breadcrumb: string[];
	  }
	| {
			mode: "terminal";
			columns: number;
			/** Rendered lines with ANSI SGR sequences. */
			lines: string[];
			/** True when the user switched to the terminal view from a semantic one. */
			forced?: boolean;
	  };

export interface TuiSettingItem {
	id: string;
	label: string;
	description?: string;
	value: string;
	/** Choices Enter cycles through; the GUI shows them as a toggle (2 values) or a dropdown. */
	values?: string[];
	hasSubmenu: boolean;
}

export type TuiAction =
	| { type: "set"; id: string; value: string }
	| { type: "open"; id: string }
	| { type: "pick"; index: number }
	| { type: "filter"; query: string }
	| { type: "back" }
	| { type: "dismiss" }
	| { type: "keys"; data: string }
	| { type: "resize"; columns: number }
	| { type: "mode"; mode: "terminal" | "auto" };

// Methods
"interactions.tuiAction": {
	params: { sessionId: string; interactionId: string; revision: number; action: TuiAction };
	/** stale: revision mismatch (the client should wait for the next snapshot); gone: no longer pending. */
	result: { ok: true } | { ok: false; reason: "stale" | "gone" | "invalid"; message?: string };
};

// Events
| { type: "interaction_updated"; interaction: Interaction }   // reducer: replace by id, ignore if absent

// Display (第 3 层)
interface ToolCallState { ...; extensionView?: { call?: string[]; result?: string[] } }
// notice transcript item: optional `lines?: string[]` (ANSI)
interface SessionState { ...; extensionChrome?: { header?: string[]; footer?: string[] } }
| { type: "extension_chrome_changed"; header?: string[]; footer?: string[] }
```

`keys`、`resize` 不要求 revision 匹配（终端输入不应被丢弃），backend 对它们忽略 revision。

**兼容性：** 交互属于会话状态，所有客户端都能看到。旧客户端遇到 `kind: "tui"` 时不显示（现有 `InteractionCard` 的 switch 对未知 kind 返回空，已核对），也就无法在旧客户端上操作；新客户端照常可以。旧 reducer 遇到未知事件 `interaction_updated` 应原样返回状态，T1 用测试确认。旧 backend 不声明能力，新前端不发 `interactions.tuiAction`。

## 前端（Claude 实现）

- **`TuiDialog`**：和现有扩展对话框同一位置、同一外观。
  - settings：每行 label + 描述；2 个值 → Switch（值本身作为提示文字，因为扩展的值不一定是 on/off）；多个值 → 下拉；有子菜单 → 右箭头行，点击 `open`。改动立即生效（扩展本来就是即时应用的），没有"保存"按钮。
  - select：列表，单击 `pick`。
  - 有 `query` 时显示搜索框（输入法 `isComposing` 检查）。
  - 顶部面包屑 + 返回按钮（`back`），关闭按钮（`back`，扩展 300ms 内没关就再发 `dismiss`）。角落"以终端显示"。
  - 点击后乐观地禁用控件，等下一个 revision 再解锁；收到 `stale` 不提示，等快照。
- **终端视图**：xterm.js，复用右侧面板终端的主题和字体；获得焦点时提示"按键直接发给扩展"；Esc 也转发，关闭只能点按钮。
- **`AnsiBlock`**：第 3 层通用组件，工具卡片、notice、header/footer 共用。
- i18n：新词条同时加 `en.ts` 和 `zh-CN.ts`。

## 任务拆分

| #   | 内容                                                                                                                                                                                                                                                                                                           | 谁     | 依赖      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------- |
| T0  | 门槛：`initTheme("dark")`；用 pi 的 `tools.ts` / `preset.ts` 写真实 SDK 测试，确认 factory 不再抛错；在打包的桌面应用里确认 pi-tui 是同一份（不是的话改为一个最小 patch：在两个列表组件的 `render` 开头调用 `globalThis[Symbol.for("argon.tui.capture")]?.(this)`）                                            | Codex  | —         |
| T1  | 协议类型（Claude 先写进 `protocol.ts`）→ `tui-host.ts`：抓取、快照、动作翻译、终端视图、broker 的"活交互"（可多次 update、最后 resolve）、`interactions.tuiAction`、reducer 的 `interaction_updated`；测试覆盖 tools.ts、preset.ts、带子菜单和 search 的 SettingsList、无法识别时的终端视图、dismiss、断线重连 | Codex  | T0        |
| T2  | `TuiDialog` 语义视图 + 终端视图                                                                                                                                                                                                                                                                                | Claude | T1 的协议 |
| T3  | 第 3 层 backend：工具 / 消息 / 条目渲染、footer / header、历史投影缓存                                                                                                                                                                                                                                         | Codex  | T0        |
| T4  | `AnsiBlock`，工具卡片扩展视图，notice 行，header/footer 显示                                                                                                                                                                                                                                                   | Claude | T3 的协议 |
| T5  | 真实冒烟：装几个社区扩展各走一遍；更新 CLAUDE.md 的 pi 升级检查清单（核对 SettingsList/SelectList 的私有字段名和 keybinding id）                                                                                                                                                                               | Claude | T1–T4     |

T1/T3 都改 `ui-bridge.ts`，交给 Codex 时串行，或者在 brief 里划清文件。

## 冒烟

pi 自带的示例扩展（`node_modules/@earendil-works/pi-coding-agent/examples/extensions/`）覆盖了常见写法，随依赖安装，不用下载第三方代码。做法：

1. 新建一个临时 `ARGON_HOME`，把要测的示例复制到 `$ARGON_HOME/agent/extensions/`，用 `ARGON_HOME=… ARGON_PORT=7879 npm run dev -- --no-open` 启动。
2. 测工具需要模型。不要复制真实凭据：在同一目录放一个小扩展，用 pi-ai 的 `fauxProvider` 注册假模型，按用户消息里的关键词返回对应的 `fauxToolCall`，工具结果之后回一句文字。

2026-12-04 用 pi 1.8.0 复测 custom-header、widget-placement、status-line、todo（工具渲染器）、question（终端视图键盘选择）、tools（原生开关）、timed-confirm（倒计时）、snake，结果与下表一致；会话分支（fork）文件仍写在源文件旁边。`question` 示例在工具被拒绝后 `renderResult` 读 `details.options` 报错，这是示例自身的问题（1.7.0 同样存在），Argon 的 guard 捕获后只记一条 warn。

2026-11-29 的结果（pi 1.7.0）：

| 示例                                                                   | 用到的能力                                                  | 结果                                                                                                 |
| ---------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `custom-header` / `custom-footer` / `status-line` / `widget-placement` | setHeader、setFooter（读 footerData）、setStatus、setWidget | 正常，footer 随 token 统计实时更新                                                                   |
| `message-renderer` / `entry-renderer`                                  | 消息 / 条目渲染器（Box 带背景色）                           | 正常；修了背景色条纹和 Box 补齐撑宽                                                                  |
| `todo`                                                                 | 工具渲染器 + `/todos` 自定义组件                            | 正常，`/todos` 走终端视图                                                                            |
| `question` / `questionnaire`                                           | 工具执行中的自绘选择 UI（含自绘 tab 栏）                    | 终端视图里可用键盘完成，结果正确                                                                     |
| `built-in-tool-renderer`                                               | 覆盖内置工具的渲染器                                        | `read` 正常显示扩展视图；覆盖 `bash` 与 Argon 的沙箱 bash 冲突，加载时报错、保留沙箱版本（预期行为） |
| `snake`                                                                | 动画组件                                                    | 终端视图里可玩                                                                                       |
| `timed-confirm`                                                        | 带超时的 confirm                                            | 正常；新增卡片倒计时（按 `expiresAt - createdAt` 从卡片出现时倒数，不依赖远端时钟）                  |
| `tools`（之前单独测）                                                  | SettingsList 菜单                                           | 原生控件，未修改的示例即可运行                                                                       |

## 风险

- **依赖 pi-tui 私有字段名**（`items`、`filteredItems`、`searchEnabled`）。集中在 `tui-host.ts` 的一个读取函数里，字段缺失时降级到终端视图，不会崩；测试锁住；列入升级检查清单。
- **扩展用自己写的列表组件**：落到终端视图，能用但不好看。这是预期结果。
- **`requestRender` 风暴**：节流和回放缓冲区合并处理；终端视图长期打开的游戏仍然会产生较多事件，可以接受。
- **主题固定为 dark**：扩展里用 `theme.fg` 硬编码的颜色在 `AnsiBlock` 的深色底上可读；跟随界面明暗需要 backend 知道客户端主题，多客户端下没有唯一答案，以后再议。

## 以后

- 输入框类：`setEditorText` / `pasteToEditor` 可以做成"往当前客户端输入框插入文字"的事件；`getEditorText` 需要客户端上报草稿，涉及多客户端，先不做。
- `registerShortcut`：在 `/` 菜单里列出快捷键对应的动作，点击执行 handler。
- 小游戏、交互式 diff 的专门适配。
- `registerMarkdownTransformer`：对 GUI 的 Markdown 渲染意义不大，暂不做。
