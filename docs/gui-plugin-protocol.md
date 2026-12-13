# GUI 插件协议与实现规范

**D57 实施基线。** 第 1–4 节是 UI0–UI1 规范。当前公开契约见 [gui-sdk](../packages/gui-sdk/src/index.ts)，作者使用[随 backend 发布的声明](../packages/backend/skills/argon-extension/references/argon-extension.d.ts)。第 5–6 节仅供 Web 内部使用，第 7–8 节是可选的公开接口。后续新增的[交互原语](../packages/gui-sdk/src/primitives.ts)见[扩展作者指南](../packages/backend/skills/argon-extension/references/extension-ui.md#宿主交互原语)。见[迁移清单](gui-plugin-migration.md)和[架构设计](gui-plugins.md)。

“必须”表示合入条件，“可”表示实现选择。下文的 TypeScript 是同一份工作区契约的节选，非外部模块要导入的运行时代码。

## 1. 三条边界、三个版本

| 边界                     | 格式                                                                                 | 本次处理                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| pi 扩展 ↔ backend 内的桥 | `pi.events`，`argon:ui:hello.version === 1`                                          | 不增加必需消息；函数只留在本进程                                           |
| Web ↔ backend            | `AgentClient` 的 JSON 方法和事件，现行 `PROTOCOL_VERSION = MIN_PROTOCOL_VERSION = 4` | UI0–UI1 零线协议变更；只使用对端声明的 capability                          |
| 受信模块 ↔ Web 宿主      | 同一 JS 环境，`host.version === 1`，React 由宿主提供                                 | 在原 host 上**新增可选** `gui`；实例、函数、组件、AbortSignal 只在前端传递 |

- 保持 `export default function activate(host)`。旧模块仍可用 `host.registerSlot/call/useExtensionState/useExtensionEvent/useHostContext`，旧参数、默认值、返回值和原有路由不变。不要把旧的自动寻址实现拿来实现新接口。新模块先判断 `host.gui`；不存在时走旧入口或不展示，不同时注册两套。后续能力按具体字段检测，不能仅凭版本号推断。
- 新 SDK 的 `gui.add` 和旧 `registerSlot` 写入同一个实际出图的注册表，兼容适配层负责 props、命名和清理。新规则只约束新入口；修改旧接口语义须升对应版本并保留旧适配器。后端的 `hello` 不是浏览器版本协商：同一 backend 可以有不同版本的客户端。
- 线协议按[远程兼容规则](remote.md#5-版本兼容)：新方法、可选字段、事件、能力为增量；改变含义、时序或改必填必须升 `PROTOCOL_VERSION`，放弃旧协议才升 `MIN_PROTOCOL_VERSION`。新增 RPC 先写 `shared/src/protocol.ts` 的 `Methods`，再补 server handler、包管理互斥分类、能力和新旧端测试。没有需求不预留 RPC。

## 2. 现有传输映射（不另造一套协议）

依据：[桥](../packages/backend/src/extension-ui-bridge.ts)、[全局宿主](../packages/backend/src/global-extension-host.ts)、[协议](../packages/shared/src/protocol.ts)、[服务端](../packages/backend/src/server.ts)。

| 操作     | 实际通道与参数                                                                                                                        | 实现要求                                                                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 发现     | `argon:ui:hello { version: 1, scope }`，scope 为 `session` 或 `global`                                                                | 新 pi 扩展收到后注册，重载时重新发布；兼容无 scope 的旧 hello，按 session 处理。普通 pi CLI 不要求 GUI                                                          |
| 声明     | `argon:ui:client { namespace, module?, path?, contributes }` → `extensionClients[namespace]`                                          | module 是受信 ESM，path 是 iframe 脚本，二者至少一个有效。**只提供 module 也发 `contributes: []`**；当前桥检查数组，不能只看旧 .d.ts 的可选标记                 |
| 取代码   | `ui.extensions.client` → `extensions.clientModule { sessionId?, namespace, kind: "module" 或 "script" }` → `{ hash, code }`           | 只从该声明的来源取，不访问 backend 路径。每文件 ≤ 2 MiB；返回 hash、代码 UTF-8 的 SHA-256 与声明的 moduleHash 或 hash 必须一致才执行。hash 判断版本，不证明可信 |
| 调用     | `ui.extensions` → `extensions.call { sessionId?, namespace, method, params? }` → `{ result }` → 插件拿到 result                       | 分派到该目标的 `argon:ui:serve.handle`，现有桥超时 60 秒。只读会话拒绝，超时不代表操作未执行，不自动重发                                                        |
| 会话状态 | `argon:ui:state` → `extension_state_changed` → reducer 的 `extensionStates[namespace]`                                                | 整份替换，省略 state 表示删除；从镜像读，不能靠订阅事件拼一份平行状态                                                                                           |
| 会话通知 | `argon:ui:event` → `extension_event`                                                                                                  | 按连接、会话和 namespace 过滤；不承诺重连后补齐或仅一次，不能用来恢复状态或触发不可重复的写入                                                                   |
| 全局     | `ui.extensions.global` → `extensions.globalUi {}` 返回 `{ clients, states }`；`global_extension_{client_changed,state_changed,event}` | 只有绑定 global 时，取代码和调用才省略 sessionId；还须具备对应的 client 或 call 能力。订阅后拉快照，按接收顺序补上等待期间的变更，旧连接返回不得覆盖新连接      |

namespace 为 1–128 字符。iframe 沿用 `sidePanel.tab`、`settings.section` 两种声明（最多 16 项、标题 ≤ 80 字符、描述 ≤ 200 字符）及原 postMessage/CSP 限制，不注入 GUI SDK。不受信连接绝不 import 远端模块；无有效脚本则不显示该 GUI。受信时有 module 则不另挂同份 iframe，模块失败报告诊断，不同时运行两套。TUI/通用显示保留。

跨线的参数、结果、状态、事件数据只能是 JSON。拒绝循环、非有限数、函数、BigInt、类实例等，不把 undefined 当作 JSON 值；可选字段缺省时省略。外部返回一律按不可信数据校验，类型断言不算校验。`argon:ui:serve` 的 handle、插件间本地函数和 React 组件不属于 JSON。

## 3. UI0–UI1 的公开契约

```ts
import type { ComponentType } from "react";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type Dispose = () => void;
type Text = (key: string, values?: Record<string, string | number>) => string;
type Label = string | ((t: Text) => string);

interface ExtensionPort {
	useState(): unknown; // 自己 namespace 的只读快照；无值返回 undefined
	useEvent(name: string | undefined, listener: (data: unknown, name: string) => void): void;
	call(method: string, params?: Json): Promise<unknown>;
}
interface BoundScope {
	readonly key: string; // 宿主签发的本次绑定标识，不自行构造或持久化
	readonly signal: AbortSignal;
	readonly extension?: ExtensionPort; // 仅绑定了业务 namespace 才有
}
interface SessionRef {
	readonly id: string;
	readonly cwd: string; // backend 路径，仅展示或原样交还给绑定的服务
	readonly readOnly: boolean;
}
interface SessionScope extends BoundScope {
	readonly kind: "session";
	readonly owner: SessionRef;
	readonly display: SessionRef; // 默认等于 owner，外部数据源不冒充 SessionRef
	useOwnerStatus(): "idle" | "running";
}
interface GlobalScope extends BoundScope {
	readonly kind: "global";
}
type Scope = SessionScope | GlobalScope;
type SlotProps<S extends Scope> = { readonly scope: S };
type Item<S extends Scope> = {
	id: string;
	order?: number;
	component: ComponentType<SlotProps<S>>;
};
interface SlotMap {
	"composer.status": Item<SessionScope>;
	"composer.action": Item<SessionScope>;
	"sidePanel.tab": Item<SessionScope> & { title: Label };
	"settings.section": { title: Label; description?: Label } & (
		| ({ scope: "global" } & Item<GlobalScope>)
		| ({ scope: "session" } & Item<SessionScope>)
	);
}
interface Gui {
	readonly signal: AbortSignal; // 本次激活，不是某个组件的 signal
	add<K extends keyof SlotMap>(slot: K, item: SlotMap[K]): Dispose;
	onDispose(cleanup: Dispose): Dispose;
	useT(): Text;
}
```

- `ExtensionHost` 的**增量**是 `readonly gui?: Gui`。内置入口形态相同，类型只给 `React / ui / notify / gui`，其中 gui 必有，不把旧的隐式 call 等挂给迁移后的插件。受限能力通过单独的内置类型和清单注入，不能通过对外的 `Gui` 取到。
- `scope` 由实际的挂载容器传入，非函数参数中的任意 sessionId。宿主私下保存身份与目标映射，不能信任外部对象里自报的字段；伪造、跨实例转交、旧代际的引用均无效。`owner` / `display` 只含只读元数据，不能用它们任意读取其他会话。`extension` 的存在性在同一绑定内固定。
- `useT`、`useOwnerStatus`、`useState`、`useEvent` 是 React hook，只在组件或 hook 顶层按固定顺序调用。按实际字段订阅，快照未变化复用引用，不能让一条文本增量导致所有 tab 重绘。监听器更新不丢事件，不重复订阅；切换 scope 时旧监听停止。内置可见文案走 i18next、en/zh-CN 两份词条；第三方自带文字原样保留。
- `add` 返回仅撤销此次注册的函数；`onDispose(fn)` 返回的函数立即执行并移除这份清理。二者都幂等、由激活实例兜底清理。`activate` 可返回自己的清理函数；新入口同步完成注册，把耗时操作放到按需加载或组件中。D28 已有异步加载/返回的兼容路径仍需检查过期结果。

### 一个最小受信模块

```js
export default function activate(host) {
	const gui = host.gui;
	if (!gui) return; // 旧宿主保留原 pi 命令；也可以在这个分支注册旧版入口
	function Status({ scope }) {
		const status = scope.useOwnerStatus();
		return host.React.createElement("span", null, status);
	}
	return gui.add("composer.status", { id: "status", component: Status });
}
```

该模块是外部 pi 扩展的 module，不 import 任何运行时模块。内置 Todo 的区别是从 `scope.extension` 读取并校验任务列表，点击完成后的清除按钮调用 `scope.extension.call("clear", {})`，而不是换用旧的 `host.call`。

## 4. 身份、装载和目标绑定

### 4.1 三种标识不能混用

| 标识                | 谁决定                                                                                 | 用途                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 插件来源和 pluginId | 本地清单的内置 id；外部由宿主按来源种类和 namespace 分配                               | 注册、清理、诊断和偏好隔离；外部即使声明 `builtin:todo` 也不是内置                           |
| 业务归属            | 内置清单的 `extensionId?`、`capabilities?` 和 `namespace?`；外部来自实际的 client 声明 | extensionId 判定是否加载，capabilities 判定后端能力，namespace 路由 UI 通道，三者不能互推    |
| 贡献 id             | 插件在每种注册表内声明的局部名                                                         | 字母或数字开头，后续字母、数字、点、下划线、连字符，总长 1–64；不以文案、路径、数组下标作 id |

内部用结构化元组，不靠拆冒号还原 namespace。逻辑键为 `(pluginId, registry, localId)`；外部旧显示键 `ext:<namespace>:<id>` 不变。保留旧内置 tab/设置/排序键的映射只在清单或一次性迁移中做，不能让插件认领别人的旧键。模块 hash 不进入用户偏好键。

内置清单最小输入示意（仅宿主消费）：

```ts
const todo = {
	id: "todo",
	extensionId: "builtin:todo",
	namespace: "builtin:todo",
	capabilities: ["ui.extensions"],
	load: () => import("./todo/index.tsx"),
};
```

清单不是 pi 的 `argon:ui:client`。例如 Todo 不要求 `extensionClients`；Git 只依赖对应 capability，可以没有 extensionId 和 namespace。内置受限服务由另外的宿主白名单核对，不能从第三方脚本提交同样的对象获取。

### 4.2 代码装载不选择调用目标

1. 每个窗口有自己的宿主。随包内置代码按清单加载；外部发现复用 [extension-clients.tsx](../packages/web/src/slots/extension-clients.tsx) 的 D28 选择规则：每 namespace 一份，优先全局声明，然后当前会话，再取已加载会话的首个声明。**这只是选代码**。不因为代码已加载就全局显示贡献。
2. 激活缓存键为 `(window, connectionEpoch, pluginId, revision)`；revision 为内置构建版本或外部 moduleHash。同一键至多有一次有效激活，每次激活都分配新的实例标识。connectionEpoch 在更换连接/客户端、backend 实例变化时更新；同一连接普通掉线进入暂停态，重新验证前不得写入。撤销信任只停用相应远端模块，不停用随包内置插件。禁用、模块替换时旧实例立即失效，即使后来换回同一 hash 也不能复用旧句柄。
3. 外部新 SDK 只在目标实际声明了**该 namespace 和相同 moduleHash** 时绑定。如果多会话声明了不同版本，不让 A 的代码访问 B 的方法；未选中版本的贡献不显示，给出版本冲突诊断。第一版不并行运行同 namespace 的多个版本。D28 旧模块、iframe 仍按旧协议选择，不借新 API 改变旧语义。
4. 内置按已声明 capability 全部满足、会话 `loadedExtensions` 或全局启用策略判断；已知未加载优先于全局启用。老端不报告 loadedExtensions 时沿用 [isOwnerAvailable](../packages/web/src/slots/registry.ts) 的展示兼容，不据此推断已授权或拥有方法。无所需 capability 必须隐藏或降级。对没有业务 namespace 的纯 UI 插件，`extension` 为空。
5. 业务状态、事件和调用使用**同一份绑定**。session 固定附带 owner.id；global 只走全局宿主；两者互不回退。没有目标就不挂载，不能用 `hostSessionId()` 或 `getState().activeSessionId` 代替。对内置无会话的设置页，可用清单授权的设置服务，不把普通 session handler 当全局使用。

| 挂载位置               | 绑定谁                                                   | 没有有效绑定时             |
| ---------------------- | -------------------------------------------------------- | -------------------------- |
| 输入框插槽和补全来源   | 这个输入框的操作归属会话，不查前台窗口                   | 不显示                     |
| 侧栏 tab、主区附属入口 | 当前工作会话；检视子会话时仍为父，display 可不同         | 不显示，临时回退到可见 tab |
| 新版设置项 `global`    | 全局声明或内置全局设置服务                               | 不显示，不能借已加载会话   |
| 新版设置项 `session`   | 打开设置时的工作会话，切换目标必须重绑并丢弃旧表单动作   | 不显示，不能退到全局       |
| 已打开的视图           | 打开时绑定的 owner；工作区视图切换所属会话时显式重新绑定 | 暂停或关闭，旧句柄失效     |

### 4.3 生命周期和并发

- 激活：`loading → activating → active → disposed`。失败走 `failed` 并释放所有已取得资源。激活时先暂存注册，成功后一起发布；新接口在同一次激活内重复注册同一个逻辑键报 `conflict`，不得覆盖其他插件。旧注册入口维持原有替换规则。顺序按 order 升序，同值按稳定的注册顺序，异步模块使用预分配的清单/发现顺序，不按网络返回顺序。默认侧栏/输入框 100、设置 1000。
- 每次执行异步步骤后（包括取代码、import、等待旧激活、打开资源）检查代际、绑定和 signal。失效的结果丢弃，迟到的 disposer 仍执行。旧实例的撤销不得删掉同键的新注册。React StrictMode 重挂、快速开关和重复注销都只留下一个有效实例。
- 绑定的寿命短于或等于激活。会话卸载、声明撤销、重载重绑、挂载点换目标或销毁时废弃旧 scope，触发其 signal，退订监听；模块若仍被其他会话使用，不销毁它。视图有自己独立的绑定，不能借用已卸载入口的 signal。只改变运行标志或状态值不更换绑定。
- 卸载：先使实例失效、触发 signal、停止新调用，移除贡献和服务，关闭失效视图并恢复宿主页面；再逆序执行清理和释放引用。单个清理抛错不影响其余清理。对只在后台延迟重载的扩展，以实际声明/策略生效时刻为准。移除 UI 不发 abort、stop、PTY close、审批答复或删除业务数据。
- 每个挂载点有错误边界。渲染异常只让这个贡献回退，保留通用消息、默认界面与宿主返回入口。异步操作由调用者捕获。记录插件、贡献、阶段、错误码和可重试性，不记录凭据、消息正文、完整参数或源码；同一故障不随每个流式增量重复弹窗。

### 4.4 操作结果

新 SDK 的异步写操作返回 Promise，失败以带 `code` 的错误拒绝；参数/注册错误同步抛出。错误码属于 GUI SDK，不通过更改已有 RPC 错误语义实现。

| code                        | 判定                                              | 调用方处理                               |
| --------------------------- | ------------------------------------------------- | ---------------------------------------- |
| `invalid` / `conflict`      | 非法 id、参数、重复注册                           | 修改声明或参数，不重试                   |
| `unavailable` / `forbidden` | 无提供者/能力，或只读、无权限、目标不属于该作用域 | 隐藏或禁用相关动作，不寻找替代会话       |
| `offline` / `syncing`       | 连接未就绪、mirror 尚未追平                       | 保留可读内容，写入失败，不排队自动执行   |
| `stale`                     | 操作前目标或实例已失效、过期导航                  | 放弃本次结果，不改变新页面               |
| `unknown_outcome`           | 已发出后超时或连接中断，无法确定是否生效          | 查询权威状态，不能当作“未执行”再发       |
| `failed`                    | 其他明确失败，包括扩展方法抛错                    | 展示可理解的错误，不猜测错误文本决定权限 |

写入前校验作用域、有效性、连接、同步、能力与只读属性；backend 仍做最终校验。已经发出的操作不会因为切换视图而转移或撤销，迟到响应不得更新新绑定。状态事件仍由原 reducer 正常处理。`extensions.call` 没有通用幂等保证；普通用户消息仍走原有 `sessions.prompt` 和稳定的 `clientMessageId`，不能通过 GUI SDK 另造发送通道。

## 5. UI2：视图与导航

**UI2 仅供 Web 内部使用。** 原 `sidePanel.tab` 注册项可提供 [main](../packages/web/src/slots/registry.ts)，声明 `scope` 和主区组件。组件接收当前显示的 `session`、`back` 和 `restore`。这不是 `host.gui.add` 的参数，不向外部模块提供完整会话。旧 tab、设置、输入框入口和线协议不变。

- [主区适配器](../packages/web/src/gui/adapters/main-pane.tsx)沿用侧栏过滤后的注册项。ChatView 不判断具体 tab；页面抛错时仍可返回，没有可用页面时显示原生对话。
- [导航顺序](../packages/web/src/gui/runtime/navigation.ts)是当前会话的页面栈 → 当前工作区的主区页面 → 对话。`session` 页面（[洞察](session-inspector.md)，`tree`）按显示会话隔离，同一 tab 不重复入栈。`workspace` 页面（[编辑器](editor.md)，`files`）在同环境、同 cwd 的会话间共享，切换时接收新会话的状态和操作。展开编辑器退出当前会话的页面栈，不动其他会话的栈。
- 返回或主区 Esc 退一层，不拦截编辑器、输入框或弹窗的 Esc。缩回还会打开对应侧栏。窄屏展开时暂时收起覆盖主区的侧栏；洞察返回会恢复被收起的面板，编辑器的「返回对话」则让聊天保持可见。显式定位到聊天或发送评论直接退出两层。
- 历史不保存镜像、组件或插件句柄。可见会话已有 [D56](decisions/D56-idle-session-unload.md) 保活，不额外持有引用。卸载会话只移除其页面，关闭或删除最后一个文件移除该工作区的编辑器。撤销注册清理对应页面，切换连接或 backend 实例变化清空导航。

**恢复与隔离**：洞察用自己的有界缓存恢复选中项、筛选和列表位置。[工作区适配器](../packages/web/src/gui/adapters/workspaces.ts)在同一页面内按 `environment.id` 切换侧栏目录状态和评论，短暂断线不切换。文件顺序、选中项和预览模式跟随工作区；[草稿](../packages/web/src/stores/editor-drafts.ts)按环境、cwd 和 backend 解析的文件路径隔离，移动视图不会重置光标、覆盖未保存编辑或消除冲突。刷新或关闭页面不恢复内存草稿。

## 6. UI3：服务、命令和存储

**UI3a 仅供 Web 内部使用。** [文件定位](../packages/web/src/gui/adapters/file-navigation.ts)随内置 `files` 标签注册，按 `files.open`、主版本 1 匹配。调用者取得已绑定的 `open` 和撤销信号，提交不透明的文件目标或评论位置。`relativeTo` 只指定 backend 解析基准，不改变工作区。没有读写方法，也不改变外部插槽、SDK 或线协议。

绑定随连接、环境、显示会话、工作会话、目录和标签注册变化而撤销。即使立刻切回，旧句柄也不能再次定位。[Quick Open](../packages/web/src/stores/quick-open.ts) 的按钮和快捷键使用同一命令；搜索额外要求 `fs.findFiles`，最近文件单独投影。撤销时关闭选择器，不把旧查询带到新目标。

**UI3b 同样仅供 Web 内部使用。** 内置标签在 `commands` 上按 id 声明[工作区命令](../packages/web/src/gui/adapters/workspace-command.ts)。文件树请求 `git.history` 或 `terminal.open`（均为主版本 1），与 `files.open` 共用上面的绑定规则。调用方可附加撤销信号；`open` 返回是否接受，不承诺异步完成。创建终端要求 `terminal` 和 `terminal.startDir`，启动目录不改变终端归属。撤销只阻止后续 UI 动作，不关闭 PTY。

文件、Git 和终端各自持有[按 cwd 的状态](../packages/web/src/stores/workspace.ts)。[工作区适配器](../packages/web/src/gui/adapters/workspaces.ts)负责按环境切换、移动或删除路径时通知相关功能、最后一个文件关闭时退出工作区页面。编辑器通过 `main.canExpand` 声明可否展开，面板外壳不再读取文件列表。

**UI3c 仍为内部接口。** [输入框](../packages/web/src/lib/composer-insert.ts)只接收绑定在当前环境、连接、目录和可写会话上的操作。切换、离线、同步、卸载均撤销旧目标。终端和文件菜单使用已挂载的输入框，语音从请求权限到转写完成持有同一实例。Review 从主区返回时可等原目标挂载，成功插入后只删除已交付的评论。所有插入都保留为草稿。

[标题栏](../packages/web/src/gui/adapters/header.tsx)按清单注册诊断和 MCP。诊断清空、MCP 启停发往所属会话，只有已挂载的对应面板才拦截 `/mcp`。[配置服务](../packages/web/src/gui/adapters/mcp-settings.tsx)随全局设置挂载，项目操作绑定设置页选择的目录。未向第三方开放标题栏或管理权限。

[跨功能协作](gui-plugin-migration.md#ui3)遵守以下原则：

- 服务按 `(id, major)` 区分契约，不依赖对象引用相等。不兼容时更换主版本；缺失、版本不匹配或卸载后，不再调用旧实现。
- 服务和命令只在绑定的目标上执行，不转移调用方的权限，不代理任意 RPC。请求定位文件不授予内容读写权，插入文字不等于发送消息。
- 偏好不能跨环境或插件串用，不能用来保存凭据或复制会话状态。

**待定**：哪些操作需要公用命令？哪些状态需要持久化，如何分区、迁移旧偏好并支持回退？

## 7. UI4：渲染器与只读对话

受信模块按属性检测 `gui.renderers`、`gui.Conversation`。旧模块和 iframe 继续使用原入口。宿主始终持有原文、附件、折叠、消息定位和审批区。关闭或替换可选 UI 不代答待决交互。

- [渲染器](../packages/gui-sdk/src/renderers.ts)只在激活期间注册。按展示会话的有效声明和 hash 过滤，遇到冲突、离线、同步中、pi 自绘、撤销或组件出错时回到原生展示。仅给组件当前记录的副本。自定义消息的 `customType` 必须等于模块 namespace 或使用其加冒号的前缀。此规则仅用于选择接收模块，不能认证发送者。
- 外部工具按 `npm:` 或 `git:` 的完整来源和工具名匹配。保留字面前缀与版本或 ref，不接收裸 HTTPS、SSH 地址和带凭据的来源。[后端](../packages/backend/src/managed-session.ts)在工具选择和审批通过后确认包来源。顶层调用核对请求快照与当前实现，嵌套调用在出队时核对来源。将调用关联到实际结果条目，保存为 `argon.tool_sources`。[回放](../packages/backend/src/translate.ts)校验条目、调用 id 和工具名。事件及快照新增可选 `recordedSource`，协议版本不变。仅有工具表推断的来源、缺字段、来源冲突或嵌套调用无法关联到同一结果时，不交给外部组件。
- 搜索和图片卡片由内置清单激活，使用 [builtin 来源和工具名](../packages/web/src/tools/registry.ts)匹配。保留宿主的过程分组，插件撤销或旧记录无法确认内置来源时，展开通用卡片仍可查看结果和图片。
- [对话组件](../packages/gui-sdk/src/conversation.ts)接受本次激活签发的会话 scope 和稳定的数据源。宿主先订阅再读不可变快照，按 id 投影带时间的用户、助手和通知文本。替换数据源、撤销 scope 或卸载时停止订阅。无效快照可重试或等待下一次通知。复用原生轮次、虚拟列表和流式显示，不接收外部文件路径、工具或会话操作。可写原生会话的输入、草稿、编辑和分叉仍由宿主管理。

## 8. UI5：子代理数据源

受信模块在激活时最多调用一次 [`gui.subagents?.register(source)`](../packages/gui-sdk/src/subagents.ts)。它返回撤销函数。每个挂载点用当前会话中本模块发布的状态和绑定的 `SessionScope` 调用纯函数 `source(state, scope)`。投影失败时侧栏提示错误。旧宿主缺少此接口时保留原有文本或 TUI。

- 每条提供会话内稳定且唯一的 `id`、`handle`、`agent`、`description` 和 `status`，可附 `activity`、`resultPreview`、`error`、[只读对话源](#7-ui4渲染器与只读对话)、`stop()` 和 `steer(text)`。只提供摘要时就展示摘要，缺少动作时隐藏相应入口。外部动作自行调用 `scope.extension.call`，不转成普通 prompt。
- [Web 适配器](../packages/web/src/gui/adapters/subagents.tsx)优先使用当前会话的内置工具。除加载声明和能力外，新 backend 用 `extensions_loaded` 和快照的可选 `builtinSubagentTools` 表示内置扩展是否实际注册了 `Agent`。同名工具接管时内置入口与提及让位，旧 backend 缺字段时沿用原加载判断。外部来源按 namespace 和模块 hash 匹配，标签 id 为 `subagents:<namespace>`。
- 选择和插话草稿按激活实例、父会话和记录隔离。展开和缩回共用选择，父会话始终是工作会话。只读、离线、同步中或失效的目标不能写。卸载撤销入口和导航，不停止后台任务。
- 只有[内置数据适配器](../packages/web/src/gui/adapters/subagent-source.ts)可将父记录映射到只读子会话和 `subagents.*` 操作。支持 `subagents.async` 时插话和续聊只向父会话发送 `subagents.steer`。外部路径不授予会话访问权，审批始终由宿主处理。验收见 [UI5](gui-plugin-migration.md#ui5)。
- 旧版同步后端按[原协议](../packages/shared/src/protocol.ts)保留控制。只有父记录、路径和实际运行中的只读子会话匹配，才可向子会话发送 `sessions.abort`。仅在明确声明旧能力 `subagents.steer` 且无 `subagents.async` 时允许 `sessions.prompt` 的 `streamingBehavior: "steer"` 形式。不能续聊、发送普通 prompt 或在失败后改用旧接口。
