# 扩展的 GUI 界面

本文介绍如何给 pi 扩展添加侧栏、设置和输入框入口，展示只读对话，自定义工具和消息的显示方式，以及与后端通信。完整示例在 [argon-ui-counter/](argon-ui-counter/index.ts)，类型见 [argon-extension.d.ts](argon-extension.d.ts)。

在终端里用 pi 时，这些代码什么也不做：Argon 不在时，没有人发 `argon:ui:hello`，扩展也就不会注册任何东西。所以同一个扩展可以同时支持 pi CLI 和 Argon。

## 整体结构

一个带界面的扩展分成两半：

- **后端部分**就是普通的 pi 扩展，运行在 backend 所在的机器上（本机、WSL 或 SSH 服务器）。它通过 `pi.events` 总线和 Argon 交换消息，GUI 频道以 `argon:ui:` 开头，系统通知用 `argon:notifications:`。
- **前端部分**是一个单独的文件，由 backend 读取后交给 Argon 的界面运行。它有两种形式：
  - **受信模块**（`module`，推荐）：一个 ES 模块，直接在应用的 React 树里运行，使用应用自己的组件，外观和内置功能一致。
  - **沙箱脚本**（`path`）：一个普通浏览器脚本，运行在隔离的 iframe 里，只能通过 `window.argon` 通信。

两者可以同时提供。连接开着"在应用内运行扩展界面"时（设置 → 扩展 → 已安装，按连接设置，默认开启），Argon 运行受信模块；关掉时，或者扩展只提供了脚本时，运行沙箱脚本。沙箱脚本不是安全保证，只是退路，也是不想打包 React 时的简单选择。

界面跟着会话走：只有会话加载了这个扩展，入口才会出现；扩展被禁用或会话重载时，入口会被撤掉，等扩展重新声明后再出现。

## 系统通知

会话和全局扩展都可以直接发请求，不必等待 hello、声明前端或打开会话界面。不要用浏览器通知 API。`ctx.ui.notify()`、GUI 的 `notify()` 和 `argon:ui:event` 不会发送系统通知。

~~~ts
const key = { namespace: "me.build", id: "build-result" };
pi.events.emit("argon:notifications:show", { ...key, title: "构建完成", body: "测试通过", level: "success" });
// 需要撤销时：
pi.events.emit("argon:notifications:close", key);
~~~

- 同一环境、同一会话（或全局）下用相同的 namespace 和 id 再次 show 会替换；close 必须带 id，可重复。省略 id 只适合一次性提醒。namespace 是自报的路由名，不验证身份，同名可能冲突。
- namespace、id 各 1–128 字符，title 1–120，body 可选、最多 500。用单行纯文本，不含控制字符，不要包含秘密。level 可选 info / success / warning / error；silent 可选布尔值，只能进一步静音。不要附加其他字段；点击只返回所属会话，全局通知只唤起应用，不能指定目标、URL 或操作。
- 请求无回执，旧端忽略，断线不补发。用户设置、前台状态、权限和隐私策略决定是否显示及显示哪些内容。每 60 秒每个 namespace 最多 5 次 show，整个环境最多 30 次；close 不限流。

可运行的[命令示例](argon-notifications/index.ts)：安装后依次执行 `/build-notice`、`/build-notice done`、`/build-notice close`。测试前允许 Argon 在前台显示通知。

## 后端：声明与通信

所有消息都带一个 `namespace`：由扩展自己选定的字符串，1–128 个字符，建议用 `作者.扩展名` 的形式，避免和别人冲突。同一个 namespace 下的状态、方法和前端代码属于同一个扩展。

### 等待 `argon:ui:hello`

绑定完成后，Argon 发出 `argon:ui:hello { version: 1, scope }`。每个会话的 `scope` 是 `"session"`（旧端未传时也按会话处理）；全局宿主另发 `"global"`，不要求打开会话。只做会话功能时忽略全局 hello。重载会清除原来的方法、状态和前端声明，再发一次 hello；把下面的注册都放在监听器内。不要用 hello 推断浏览器支持哪些功能。

```ts
export default function myExtension(pi: ExtensionAPI) {
	pi.events.on("argon:ui:hello", () => {
		// 在这里调用 serve / client / state
	});
}
```

### `argon:ui:serve`：提供方法

```ts
pi.events.emit("argon:ui:serve", {
	namespace: "me.todo",
	handle: async (method: string, params: unknown) => {
		if (method === "list") return { items };
		throw new Error(`Unknown method: ${method}`);
	},
});
```

前端调用 `call(method, params)` 时，Argon 把请求转给这个函数。返回值必须能转成 JSON，否则调用失败。抛出的错误会把消息原样带回前端。超时时间是 60 秒。同一个 namespace 后注册的会替换先注册的。只读会话（例如子代理的会话记录）拒绝这类调用。

### `argon:ui:state`：发布状态

```ts
pi.events.emit("argon:ui:state", { namespace: "me.todo", state: { items } });
```

状态保存在会话状态里，前端断线重连后能恢复，适合放界面要显示的数据。省略 `state` 表示删除。值必须能转成 JSON，否则会被丢弃并记一条警告。

### `argon:ui:event`：推送事件

```ts
pi.events.emit("argon:ui:event", { namespace: "me.todo", name: "added", data: { id } });
```

一次性的通知，不进入会话状态，断线期间发出的事件不会补发。需要持久显示的内容请用 state。

### `argon:ui:client`：声明前端

```ts
import { fileURLToPath } from "node:url";

pi.events.emit("argon:ui:client", {
	namespace: "me.todo",
	module: fileURLToPath(new URL("./ui.mjs", import.meta.url)),
	path: fileURLToPath(new URL("./client.js", import.meta.url)),
	contributes: [
		{ slot: "sidePanel.tab", id: "todo", title: "Todo" },
		{ slot: "settings.section", id: "todo", title: "Todo", description: "Todo settings" },
	],
});
```

- `module` 和 `path` 都是 backend 所在机器上的绝对路径，至少要给一个。文件必须是 UTF-8，不超过 2 MiB。Argon 在收到消息时就会读取文件，之后修改文件需要重载扩展才会生效。
- **只提供 module 也必须发 `contributes: []`**，桥会检查数组。列表只决定沙箱脚本的位置，最多 16 项。`id` 以字母或数字开头，后续还可用 `.`、`_`、`-`，共 1–64 字符；`title` 最长 80 个字符，`description` 最长 200 个字符。受信模块自己在代码里注册。
- 标题按原样显示，Argon 不做翻译。

### 目录结构

pi 会把扩展目录下的每个 `.js` / `.ts` 文件都当作扩展加载，浏览器端代码放在旁边会被当成 Node 代码执行。所以带界面的扩展要做成一个目录：

```
~/.argon/agent/extensions/my-todo/
  index.ts     # pi 扩展入口，只有它会被加载
  ui.mjs       # 受信模块
  client.js    # 沙箱脚本（可选）
```

发布成 npm 包时同理：在 `package.json` 的 `pi.extensions` 里只列入口文件，前端文件随包一起分发。

## 前端：受信模块

受信模块是一个 ES 模块，默认导出 `activate(host)`，可以返回一个清理函数，在模块被卸载时调用。

### 推荐：显式绑定目标（可选的 `host.gui`）

保持 `host.version === 1`。先检查 `host.gui`，旧端可直接退出，或仅在缺少它时使用下方旧 API。**不要同时注册两份**。从 [ui.mjs](argon-ui-counter/ui.mjs) 迁移时，保留每个入口的 id，把注册及状态、事件、调用一起换掉。完整示例见 [scoped.mjs](argon-ui-counter/scoped.mjs)，在 `index.ts` 将 module 文件名改成它即可。

```js
export default function activate(host) {
  const { gui, React } = host;
  if (!gui) return;
  function Status({ scope }) {
    const state = scope.extension.useState();
    return Number.isSafeInteger(state?.count) ? React.createElement("span", null, state.count) : null;
  }
  return gui.add("composer.status", { id: "counter", component: Status });
}
```

- 在激活期间同步调用 `gui.add(slot, { id, order?, component, ... })`，成功后一起发布。每种位置的局部 id 不得重复，默认排序同旧版。返回值只撤销本项；`gui.onDispose(fn)` 的返回值会立即执行并移除此清理，两者均可重复调用。模块卸载时 `gui.signal` 中止并自动清理。
- 四种组件都接收 `{ scope }`。输入框绑定该输入框所属会话，侧栏绑定工作会话。侧栏和设置须提供 `title`，设置可带 `description`，两者可为字符串或 `(t) => string`。组件内的翻译用 `gui.useT()`。设置还必须指定 `scope: "session"`（跟随工作会话）或 `scope: "global"`（全局宿主需独立声明模块并注册方法）。只有目标声明了相同 namespace、相同版本的模块才显示；不会借用其他会话。
- `scope.kind === "session"` 时，`owner`、`display` 均有只读的 `id/cwd/readOnly`，分别是操作目标和当前查看的会话；`scope.useOwnerStatus()` 返回 `idle` 或 `running`。全局没有这些字段。不要持久化 `scope.key`，换目标、卸载时 `scope.signal` 中止；丢弃旧结果并停止录音、计时器等工作。
- `scope.extension.useState()` 返回自己的最新快照；`useEvent(name, (data, name) => ...)` 只收临时事件，name 可为 undefined。所有 hook 放在组件顶层。调用 `scope.extension.call(method, params?)` 得到结果；入参限 JSON，校验结果和状态再用。不要混用旧版的自动选目标方法。
- 捕获失败并检查 `error.code`：`stale` 丢弃；`forbidden/unavailable/offline/syncing` 不换目标；`unknown_outcome` 表示可能已经生效，先核对状态，不能自动重试。`invalid/conflict` 检查参数和注册，`failed` 报告失败。

### 只读对话

受信模块可以在会话插槽里用 `gui.Conversation` 展示自己的文本记录。即使已有 `host.gui`，也要先检查这个组件是否存在。旧端可以显示简短摘要。组件只展示数据源提交的内容，不能发送消息、控制审批或按路径打开会话。

在[计数器示例](argon-ui-counter/index.ts)中把 `module` 指向 [conversation.mjs](argon-ui-counter/conversation.mjs)，即可查看可运行的例子。计数来自 `scope.extension.useState()`，点击按钮会更新同一条回答。按钮通过扩展自己的方法操作计数器。

```js
// 在会话插槽的组件中，scope 由宿主传入，source 由扩展提供。
return gui.Conversation
  ? React.createElement(gui.Conversation, { scope, source, compact: true })
  : React.createElement("p", null, summary);
```

- 传入当前组件收到的会话 `scope`，不要自己拼一个对象或借用全局设置的作用域。容器应有明确高度，窄侧栏可以设置 `compact: true`。
- 保持同一份数据源对象，例如用 `React.useMemo` 按作用域创建。换到另一段对话时更换数据源，宿主会重置视图。对象中的函数只在前端使用，跨端传输仍只传 JSON。
- `source.getSnapshot()` 同步返回 `{ messages, running? }`。消息按显示顺序排列，每条包含唯一的非空字符串 `id`、`role`（`"user"`、`"assistant"` 或 `"notice"`）、`text` 和毫秒时间戳 `timestamp`。流式回答保持 id 和时间戳不变，用 `streaming: true` 更新全文。结束时清除回答的 `streaming` 和快照的 `running`。
- 数据未变时返回同一个快照。更新时替换变动的消息对象、消息列表和快照，再逐个调用监听函数。用 `source.subscribe(listener)` 添加监听并同步返回取消订阅的函数。允许宿主重复挂载和卸载。切换会话、卸载或 `scope.signal` 中止时停止相关监听和定时器。

### 子代理数据源

受信模块可在激活时注册一次 `gui.subagents.register`。当前会话的内置子代理工具未启用或让位时，Argon 用该数据源展示运行条、列表、详情和兄弟标签。缺少接口的宿主保留原有工具文本或 TUI。返回的函数可撤销注册，模块卸载时自动清理。

下面假定扩展后端通过 `argon:ui:state` 发布 `{ jobs: [{ id, name, task, done, result }] }`，通过 `argon:ui:serve` 提供 `stop` 方法。停止后由后端重新发布状态。

```js
export default function activate({ gui }) {
  return gui?.subagents?.register((state, scope) =>
    (state?.jobs ?? []).map((job) => ({
      id: job.id,
      handle: job.name,
      agent: "Reviewer",
      description: job.task,
      status: job.done ? "completed" : "running",
      resultPreview: job.result,
      stop: job.done ? undefined : async () => {
        await scope.extension.call("stop", { id: job.id });
      },
    })),
  );
}
```

- 投影函数可能多次运行。只根据本会话的状态返回数组，不在投影中请求数据、订阅或调用 Hook。`id` 须为稳定且不重复的非空字符串。`handle`、`agent`、`description` 为字符串。`status` 可用 `queued`、`running`、`completed`、`failed`、`stopped`、`interrupted`。
- 摘要字段 `activity`、`resultPreview`、`error` 可省略。有实时对话时可传 `conversation`，格式同上面的只读对话源。路径不能用来打开 Argon 会话。审批始终由宿主处理。
- 仅为支持的操作提供 `stop()` 或 `steer(text)`，都返回 Promise。停止只用于排队或运行中的任务。已结束且不能续聊时省略 `steer`。操作绑定此处的 `scope.extension.call`，不要转发给当前聊天输入框。

### 工具与自定义消息的渲染器

在受信模块的 `activate(host)` 中检查 `host.gui?.renderers`，在激活期间同步注册。两个注册方法分别返回撤销函数，卸载模块时也会自动撤销。只需一种时只注册那一种。

```js
export default function activate(host) {
  const renderers = host.gui?.renderers;
  if (!renderers) return;
  const h = host.React.createElement;
  renderers.tool({
    source: "npm:example-catalog",
    name: "catalog__search",
    component: ({ tool }) => h("pre", null, tool.output ?? tool.argsText ?? tool.status),
  });
  renderers.message({
    customType: host.namespace + ":result",
    component: ({ message }) => h("p", null, message.text ?? message.customType),
  });
}
```

- 工具按 pi 的 `sourceInfo.source` 和工具名精确匹配。将示例中的来源换成实际包的 `npm:…` 或 `git:…` 标识，保留原字符串的版本或 ref，例如 `npm:example-catalog@1` 只匹配这个版本。无 `git:` 前缀的 HTTPS、SSH 等地址不参与匹配。不要使用含凭据、查询参数或片段的 URL，这些来源不会记录。宿主还要求后端提供调用时记录的来源 `recordedSource`。旧后端或旧历史缺少这份记录时回退为通用展示，不能从现在安装的同名工具反推历史来源。
- 传参过程中由宿主预览。开始执行并确认来源后，组件才可能收到单次调用的 `tool`。嵌套调用可以带 `parentToolCallId`，`argsText` 是可选的兼容字段。原始记录、附件和审批仍由宿主管理。
- 消息按 pi 自定义消息的 `customType` 精确匹配。可用本扩展的 namespace 或以 `namespace:` 开头的子类型，不能使用旧记录占位名 `Extension`。宿主校验接收模块的声明，无法验证自定义消息的发送者。请将 `message.text` 视为不可信文本。`argon:ui:event` 是临时通知，不会生成这样的会话记录。
- 宿主核对显示会话里的模块声明和版本。原生内容可以展开查看。来源不明、匹配冲突、渲染异常或插件卸载时保留原生显示。已有 pi 自绘内容时优先使用 pi 的输出。给旧版或未开启界面信任的连接保留可读的文本。

### 宿主交互原语

除上述插槽和渲染器外，受信模块可在检查对应字段存在后使用以下可选原语。旧宿主可能已有 `gui.add` 但不支持 `composer.pill`，可用同期加入的 `gui.composer` 判断。

- **`composer.pill`**：在输入框上方注册状态胶囊。`gui.add("composer.pill", { id, order?, usePill(scope) })`；`usePill` 返回 `null`/`undefined` 时隐藏，否则返回 `{ label, title?, icon?, tone?, active?, items?, popover?, onClick? }`（`tone` 支持 `"default" | "accent" | "success" | "warning" | "danger"`；`items` 渲染宿主下拉菜单，`popover` 渲染 `{ scope, close }` 弹层，`onClick` 直接响应点击）。
- **`composer.menu`**：在输入框左下角的“+”菜单里加一行，排在宿主自带的行（附件、斜杠命令、技能）之后。`gui.add("composer.menu", { id, order?, useMenuItem(scope) })`；`useMenuItem` 是 hook，只在菜单打开时调用，返回 `null`/`undefined` 时隐藏，否则返回 `{ label, description?, icon?, checked?, disabled?, command?, onSelect? }`。`description` 显示在标签后面，宜写成“选中后会做什么”；开关类的行给 `checked`。`command` 是不带 `/` 的命令名：宿主把 `/<command> ` 放到草稿开头（替换已有的命令，其余草稿作为参数），此时不调用 `onSelect`。菜单关闭后焦点回到输入框。这个插槽比 `composer.pill` 晚加入，旧宿主上 `gui.add` 会抛出 `invalid`，注册时用 `try/catch` 包住。
- **`gui.dialogs`**：按队列展示宿主模态弹窗，并在 `scope.signal` 中止时自动关闭（`confirm` 返回 `false`，`prompt`/`select` 返回 `undefined`）：
  - `confirm(scope, { title, description?, confirmLabel?, cancelLabel?, danger? })`
  - `prompt(scope, { title, description?, placeholder?, defaultValue?, multiline?, secret?, submitLabel?, cancelLabel? })`。密码框只能单行；同时启用 `secret` 和 `multiline` 会抛出 `invalid`。
  - `select(scope, { title, description?, placeholder?, options: [{ value, label, description?, group? }], current? })`
- **`gui.composer`**：读写绑定会话的输入框文本（仅前端草稿，不能替用户发送消息），并注册 `@` 补全来源：
  - `getText(scope)`、`setText(scope, text)`、`insertText(scope, text)`
  - 激活时调用 `registerMention((scope, { query, atStart, signal }) => MentionItem[])`（`id`、`name`、`label?`、`description?`、`badge?`），也可返回 Promise。`atStart` 表示 `@` 是草稿首字符。查询失效时 `signal` 中止；各来源独立返回，按发现和注册顺序显示。
- **`gui.files`**：`open(scope, { path, line?, endLine? })` 请求在文件面板打开或定位文件；`path` 为 backend 上的不透明字符串（相对或绝对路径），行号从 1 开始，范围含首尾行。只确认导航请求已接受，不返回文件内容。
- **`gui.styles`**：`add(css)` 在激活期间注入扩展样式表（≤ 256 KiB，禁止 `@import` 与不匹配的花括号），宿主会包进 `@layer argon-extensions` 并在卸载时自动移除。可直接使用宿主主题 CSS 变量：`--background`、`--foreground`、`--card`、`--popover`、`--primary`、`--secondary`、`--muted`、`--muted-foreground`、`--accent`、`--destructive`、`--border`、`--input`、`--ring`、`--radius`、`--ui-font`、`--content-font`、`--code-font`、`--ui-font-size`、`--content-font-size`、`--code-font-size`。
- **`gui.icons` 与 `host.ui`**：`gui.icons.register(name, svg)` 注册静态 SVG（≤ 32 KiB，禁止 `<script>`、`<foreignObject>`、`<image>`、`<use>`、`<animate*>`、`on*` 及外部引用），可用于 `sidePanel.tab.icon`、`settings.section.icon`、`composer.pill` 及 `host.ui.Icon`。`host.ui` 还提供 `Badge`、`Button`、`Input`、`Textarea`、`Switch`、`Select*`、`Dialog*`、`DropdownMenu*`、`Popover*`、`Tooltip*`、`Tabs*`、`Collapsible*`、`ScrollArea`、`Icon`。

```js
export default function activate(host) {
	const { gui } = host;
	if (!gui) return;

	gui.icons?.register(
		"ext-flag",
		'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 2v12M3 3h8l-1.5 3L11 9H3"/></svg>',
	);
	gui.styles?.add(".my-ext-note { color: var(--muted-foreground); font-size: var(--ui-font-size); }");

	gui.add("composer.pill", {
		id: "flag",
		usePill(scope) {
			const state = scope.extension?.useState();
			if (!state?.label) return null;
			return {
				label: state.label,
				icon: "ext-flag",
				tone: "accent",
				items: [
					{
						id: "edit",
						label: "Edit note",
						onSelect: async () => {
							const text = await gui.dialogs?.prompt(scope, { title: "Update note", defaultValue: state.label });
							if (text !== undefined) await scope.extension?.call("setLabel", { text });
						},
					},
					{
						id: "open-file",
						label: "Open plan file",
						onSelect: () => {
							if (state.filePath) void gui.files?.open(scope, { path: state.filePath, line: 1 });
						},
					},
					{
						id: "insert",
						label: "Insert summary",
						onSelect: () => gui.composer?.insertText(scope, `[${state.label}] `),
					},
				],
			};
		},
	});

	gui.composer?.registerMention(async (scope, { query, signal }) => {
		if (signal.aborted) return [];
		const items = await scope.extension?.call("searchItems", { query });
		if (signal.aborted || !Array.isArray(items)) return [];
		return items.map((item) => ({ id: item.id, name: item.name, description: item.summary }));
	});
}
```

### 浮动界面

浮动界面（D59）是不属于任何面板的小窗口，比如桌宠、计时器、状态雷达。有两个接口，由扩展自己选，可以只做一个，也可以两个都做；宿主不会把一个回退成另一个。完整示例见 [argon-floating/](argon-floating/)。

| slot             | 显示在哪                                     | 可用环境                                 |
| ---------------- | -------------------------------------------- | ---------------------------------------- |
| `overlay.window` | 主窗口内的浮层                               | Web 和桌面版                             |
| `overlay.desktop` | 主窗口之外的透明置顶小窗（可选点击穿透）     | 只有 `gui.desktopWindows` 存在时（macOS / Windows 桌面版）；否则 `add` 抛 `unavailable` |

- 条目字段：`id`、`title`、`size`（初始尺寸，最大 480 × 560）、`component`、`useEnabled?`、`icon?`、`order?`；`overlay.desktop` 另有 `clickThrough?`（默认 true）。两个接口用同一个 `id` 时，宿主把它们当成同一个界面的两种形态（设置里只列一次，提醒渠道也是同一个）。
- 注册只能在激活时进行，所以“显示在哪”由 `useEnabled` 决定：它是组件外的 hook，返回 false 时不打开。两个都注册的扩展让两边的 `useEnabled` 互斥。
- 只在全局宿主上注册：后端只响应 `scope: "global"` 的 hello，浮动界面不依赖打开的会话。
- 组件里用 `gui.useOverlay()` 拿到 `{ kind, window, document, resize(size), openSession(id), showMain? }`。桌面浮窗是另一个 window，监听事件要用 `overlay.document`，不要用全局 `document`。
- 可点击的元素加 `data-overlay-hit`；能拖动窗口的区域加 `data-overlay-drag`（宿主负责拖动、记住位置、拖到屏幕边缘时贴边）。开了点击穿透时，没有这两个标记的区域点击会落到下面的应用。不要自己改窗口坐标。
- 尺寸变化用 `overlay.resize`，宿主保持底边中点不动。
- 桌面浮窗最多同时 3 个。用户可以在“设置 → 通用 → 浮动界面”里逐个关掉，或用托盘一次关掉全部；用户关掉的界面，扩展重新注册也不会显示。
- 子窗口里的 Radix 弹出层（Select、Popover）会挂到主窗口上：浮窗里需要菜单时自己在组件内画。

**读取活动。** `gui.activity.useSessions()` 返回运行中、等待操作和刚结束（用户还没看过）的会话：`{ id, title, status, cwd }`，`status` 是 `awaiting | running | completed | error`。它只告诉你哪些会话在等，不含命令或路径。

**提醒渠道。** 在浮动界面组件里调用 `gui.reminders.useChannel({ show(reminder), close(key) })`，就能出现在“设置 → 通用 → 通知 → 提醒方式”里。用户选中后，宿主按通知规则把提醒交给你；看不见你的界面时（浮层所在的主窗口失去焦点、组件卸载）自动改发系统通知。`Reminder` 是 `{ key, sessionId?, kind, title, body?, source? }`，已经按用户的内容预览级别裁剪过。`close(key)` 表示这条提醒已经处理或撤销。组件卸载即退出渠道，用来实现“勿扰”。

**审批卡片。** 把 `h(gui.ApprovalCard, { sessionId })` 放进界面里，宿主会显示这个会话的第一项待处理请求并负责回答：普通工具调用和网络访问可以允许一次、本会话允许或拒绝；沙箱外执行、提权、提问、计划审批只给“在 Argon 中查看”。卡片只响应用户真实的点击，出现后约 0.5 秒内点击无效；扩展拿不到回答的函数，也不能替用户点。

**桌宠皮肤。** `gui.add("pet.skin", { id, title, size?, states })` 给内置桌宠（和任何读 `gui.petSkins` 的界面）提供一套形象，用户在“设置 → 桌宠”里选。`states` 至少要有 `idle`，其余状态（`sleep`、`working`、`attention`、`done`、`error`、`drag`、`poke`）缺失时用 `idle`。每个状态是一张图，或 `{ sheet, frames: [{ x, y, w, h, duration }], direction? }` 的 sprite sheet。图片只能是 `data:image/png|gif|webp|svg+xml` URL，不能是远程地址；每套最多 16 MB、每个状态最多 512 帧。

```js
gui.add("overlay.window", { id: "radar", title: "Radar", size: { width: 260, height: 120 }, component: Radar,
	useEnabled: () => usePlacement() === "window" || !gui.desktopWindows });
if (gui.desktopWindows)
	gui.add("overlay.desktop", { id: "radar", title: "Radar", size: { width: 260, height: 120 }, component: Radar,
		useEnabled: () => usePlacement() === "desktop" });
```

后端扩展不需要专门的通道：`argon:notifications:show` 发出的通知走同一套提醒规则，用户选了浮动界面当提醒渠道时自然会显示在那里（见[系统通知](#系统通知)）。

### 替换内置功能

Todo、Goal、子代理等可替换的内置功能在“设置 → 扩展”里被用户禁用，或被同名扩展顶替时，backend 会通过 `yieldedBuiltins` 报告让位，宿主自动隐藏对应的内置 GUI。

第三方扩展不需要向 backend 声明“我是哪项内置功能的替代品”，只需按公开 SDK 正常注册自己的 `composer.status`、`composer.pill`、`gui.subagents` 等入口即可。如果用户希望用你的扩展替代内置功能，提醒用户在“设置 → 扩展”中关闭对应的内置项（或启用同名替换）并重载。

### 兼容：旧版注册示例

```js
export default function activate(host) {
	const { React, ui } = host;
	const h = React.createElement;

	function TodoTab({ cwd }) {
		const state = host.useExtensionState();
		return h(
			"div",
			{ className: "p-4" },
			h(ui.Button, { size: "sm", onClick: () => host.call("add", { text: "new" }) }, "Add"),
		);
	}

	host.registerSlot("sidePanel.tab", { id: "todo", title: "Todo", component: TodoTab });
}
```

约束：

- **不能有 import 语句。** 模块通过 blob URL 加载，裸模块名和相对路径都无法解析。需要第三方库就打包进去，但 React 不能自己打包一份，必须用 `host.React`，否则 hooks 会失效。
- **JSX** 要编译成 `host.React.createElement`。用打包工具时，把 jsxFactory 配成一个局部变量，例如 esbuild 的 `--jsx-factory=h`，再在 `activate` 里写 `const h = host.React.createElement`。
- **样式**：只有应用自己已经用到的 Tailwind 类才有样式。拿不准时用内联 `style`。
- 模块在应用里运行，权限和应用本身相同，所以只在信任对方机器时才打开受信开关。

### 宿主 API（`host.version === 1`）

| 成员                                | 说明                                                                                                                                                                                                                             |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                           | `1`。以后只做新增，破坏性改动会提升版本号。                                                                                                                                                                                      |
| `namespace`                         | 当前扩展的 namespace。                                                                                                                                                                                                           |
| `gui?`                              | 绑定作用域的插槽、生命周期与可选能力接口。按需检查 `gui.Conversation`、`gui.renderers`、`gui.subagents`、`gui.dialogs`、`gui.composer`、`gui.files`、`gui.icons`、`gui.styles`。 |
| `React`                             | 应用使用的 React。                                                                                                                                                                                                               |
| `ui`                                | 应用的组件：`Badge`、`Button`、`Input`、`Textarea`、`Switch`、`Select` / `SelectTrigger` / `SelectValue` / `SelectContent` / `SelectItem` / `SelectGroup` / `SelectLabel` / `SelectSeparator`、`Dialog*`、`DropdownMenu*`、`Popover*`、`Tooltip*`、`Tabs*`、`Collapsible*`、`ScrollArea`、`Icon`。属性和应用里的 shadcn/ui 组件一致。 |
| `registerSlot(slot, entry)`         | 注册入口，返回撤销函数。模块卸载时会自动撤销。见下文的 slot 表。                                                                                                                                                                 |
| `call(method, params?)`             | 调用后端用 `argon:ui:serve` 提供的方法，返回 Promise。                                                                                                                                                                           |
| `useExtensionState()`               | Hook，返回后端最近一次用 `argon:ui:state` 发布的状态。                                                                                                                                                                           |
| `useExtensionEvent(name, listener)` | Hook，`name` 为 `undefined` 时监听所有事件。                                                                                                                                                                                     |
| `useHostContext()`                  | Hook，返回 `{ sessionId, cwd, language }`。                                                                                                                                                                                      |
| `notify(level, message)`            | 显示一条提示，`level` 是 `info` / `success` / `warning` / `error`。                                                                                                                                                              |

`call` 和这几个 hook 都作用于"为这个扩展服务的会话"：优先用当前打开的会话；当前会话没有加载这个扩展时，用其他任一已加载的会话。

### Slot

| slot               | entry 字段                                                                | 组件收到的 props                                               |
| ------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `sidePanel.tab`    | `id`、`title`、`component`、`order?`、`icon?`                             | `gui.add` 传 `{ scope }`；旧 `registerSlot` 传 `{ cwd }`       |
| `settings.section` | `id`、`title`、`description?`、`component`、`order?`、`icon?`、`scope`（`gui.add` 必填 `"session"` 或 `"global"`） | `gui.add` 传 `{ scope }`；旧 `registerSlot` 无 props           |
| `composer.action`  | `id`、`component`、`order?`                                               | `gui.add` 传 `{ scope }`；旧 `registerSlot` 传 `{ sessionId }` |
| `composer.status`  | `id`、`component`、`order?`                                               | `gui.add` 传 `{ scope }`；旧 `registerSlot` 传 `{ sessionId }` |
| `composer.pill`    | `id`、`order?`、`usePill(scope)`（仅 `host.gui.add` 可用）                 | `usePill` 接收 `SessionScope`；`popover` 接收 `{ scope, close }` |
| `composer.menu`    | `id`、`order?`、`useMenuItem(scope)`（仅 `host.gui.add` 可用）             | `useMenuItem` 接收 `SessionScope`                               |
| `overlay.window` / `overlay.desktop` | `id`、`title`、`size`、`component`、`useEnabled?`、`order?`、`icon?`；桌面另有 `clickThrough?`（仅 `host.gui.add`） | 无 props，用 `gui.useOverlay()`；见[浮动界面](#浮动界面) |
| `pet.skin`         | `id`、`title`、`states`、`size?`、`order?`（只有数据，没有组件）            | —                                                               |

`composer.action` 是输入框左侧工具栏里的按钮，建议用 `ui.Button` 的 `variant: "ghost"`、`size: "xs"`，和内置的 plan mode 开关保持一致。`composer.status` 显示在输入框正上方，适合状态条或待处理的卡片，没有内容时返回 `null`。这两个 slot 只在输入框所属的会话加载了这个扩展时才显示，并且只在受信模块里提供，沙箱脚本的 `contributes` 不支持。

`id` 的规则和 `contributes` 相同，Argon 会自动加上 `ext:<namespace>:` 前缀，所以不会和内置入口或其他扩展冲突。`order` 决定排序：输入框的两个 slot 默认 100，排在内置条目之后；侧栏 tab 默认 100，排在内置 tab 之后；设置分节默认 1000，排在左栏“能力”分组的末尾（内置分节的 order 决定分组，见 `SettingsDialog.tsx` 的 `groupOf`）。

旧 `registerSlot` 的侧栏 tab 不随当前会话切换；旧 `host.call` 仍按当前或其他已加载会话自动选择，不会自动改成全局调用。需要精确目标时使用上面的 `gui.add`。

## 前端：沙箱脚本

沙箱脚本是一个普通的浏览器脚本，同样不能有 import。它运行在 `sandbox="allow-scripts"` 的 iframe 里，网络请求被 CSP 全部禁止。页面已经注入了应用的主题变量和一份基础样式：`button`、`button.primary`、`input`、`.card`、`.muted` 可以直接使用，主题变量包括 `var(--background)`、`var(--foreground)`、`var(--border)` 等。

脚本按 `contributes` 里的每一项各运行一次，通过 `argon.context.slot` 和 `argon.context.id` 判断当前在哪个位置：

```js
(() => {
	if (argon.context.slot === "settings.section") {
		document.body.textContent = "Settings";
		return;
	}
	const button = document.createElement("button");
	button.textContent = "Add";
	button.onclick = () => argon.call("add", { text: "new" });
	document.body.append(button);
	argon.onState((state) => {
		/* 重新渲染 */
	});
})();
```

`window.argon`：

| 成员                         | 说明                                                          |
| ---------------------------- | ------------------------------------------------------------- |
| `version`                    | `1`                                                           |
| `context`                    | `{ namespace, slot, id, cwd?, language }`                     |
| `call(method, params?)`      | 同受信模块。                                                  |
| `getState()` / `onState(cb)` | 读取当前状态 / 订阅变化。`onState` 返回取消订阅的函数，下同。 |
| `onEvent(name, cb)`          | 订阅事件，`name` 为 `undefined` 时订阅全部。                  |
| `onTheme(cb)`                | 主题变化时调用。主题变量会自动更新，一般不需要处理。          |

放在设置页里时，iframe 的高度跟随 `body` 的高度。放在侧栏 tab 里时，iframe 填满整个面板。

## 调试

- 安装：把扩展目录放进 `~/.argon/agent/extensions/`（或项目的 `.argon/extensions/`，项目受信后才会加载），然后在 设置 → 扩展 里点"重载 / 重试"。
- backend 读不了前端文件、或者消息格式不对时，会在 backend 日志里打出 `argon:ui:client` 相关的警告。
- 受信模块加载失败时，应用会弹出提示，控制台记录模块 id 和错误码；沙箱脚本的错误会以 `[extension <namespace>]` 为前缀输出到控制台。
- 想对比两种运行方式，切换 设置 → 扩展 → 已安装 里的"在应用内运行扩展界面"即可，不需要重载。
