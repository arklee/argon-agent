# GUI 插件协议与实现规范

**2026-12-12 · D57 实施基线。** [架构设计](gui-plugins.md)说明边界，[迁移清单](gui-plugin-migration.md)规定何时实现。UI0–UI1 的类型和行为是首批实现的验收依据；UI2–UI5 先固定语义和最小接口，随首个消费者补全类型和测试，再对外发布。当前公开契约见 [gui-sdk](../packages/gui-sdk/src/index.ts)，作者使用[随 backend 发布的声明](../packages/backend/skills/argon-extension/references/argon-extension.d.ts)；UI2 及以后仍不可用。

“必须”表示合入条件，“可”表示实现选择。下文的 TypeScript 是同一份工作区契约的节选，非外部模块要导入的运行时代码。

## 1. 三条边界、三个版本

| 边界                     | 格式                                                                                 | 本次处理                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| pi 扩展 ↔ backend 内的桥 | `pi.events`，`argon:ui:hello.version === 1`                                          | 不增加必需消息；函数只留在本进程                                           |
| Web ↔ backend            | `AgentClient` 的 JSON 方法和事件，现行 `PROTOCOL_VERSION = MIN_PROTOCOL_VERSION = 4` | UI0–UI1 零线协议变更；只使用对端声明的 capability                          |
| 受信模块 ↔ Web 宿主      | 同一 JS 环境，`host.version === 1`，React 由宿主提供                                 | 在原 host 上**新增可选** `gui`；实例、函数、组件、AbortSignal 只在前端传递 |

- 保持 `export default function activate(host)`。旧模块仍可用 `host.registerSlot/call/useExtensionState/useExtensionEvent/useHostContext`，旧参数、默认值、返回值和原有路由不变。不要把旧的自动寻址实现拿来实现新接口。新模块先判断 `host.gui`；不存在时走旧入口或不展示，不同时注册两套。按具体字段检测 `gui.views` 等后续能力，不能仅凭版本号推断。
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
| 输入框两类贡献         | 这个输入框的操作归属会话，不查前台窗口                   | 不显示                     |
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

```ts
interface Gui {
	readonly views?: Views;
}
type Placement = "main" | "side";
interface ViewHandle {
	readonly instanceId: string;
	moveTo(location: Placement): Promise<void>;
	close(): Promise<void>;
}
interface ViewProps<P extends Json> {
	readonly scope: SessionScope;
	readonly params: P;
	readonly location: Placement;
	readonly view: ViewHandle;
	readonly visible: boolean;
}
interface ViewSpec<P extends Json> {
	id: string;
	title: Label;
	locations: readonly Placement[];
	sideTab?: string; // 支持 side 时必填，引用本插件 sidePanel.tab 的局部 id
	partition: "session" | "workspace";
	parse(input: unknown): P;
	key(params: P): string;
	component: ComponentType<ViewProps<P>>;
}
interface Views {
	register<P extends Json>(
		spec: ViewSpec<P>,
	): {
		open(
			scope: SessionScope,
			params: P,
			options: {
				location: Placement;
				history?: "push" | "replace";
			},
		): Promise<ViewHandle>;
		dispose: Dispose;
	};
	back(scope: SessionScope): Promise<boolean>;
}
```

- `register` 只定义视图，不自动加入口。`locations` 不能为空；声明 side 时，激活提交前必须能在本插件的 `gui.add("sidePanel.tab", …)` 中找到 `sideTab`。打开侧栏详情时选中该 tab，宿主在 tab 内显示详情代替入口组件；移走或关闭详情时恢复入口。仅有按钮或简单 tab 的插件不需要注册视图。
- `open` 只能打开该定义，其他插件通过约定的服务请求打开，不接受任意注册表键或任意 sessionId。`parse` 失败、位置未声明、目标过期均不改布局。撤销定义时清理其全部实例；撤销 tab 时撤销依赖它的视图，不能留下不可返回的详情页。
- 逻辑实例键为 `(环境, pluginId, viewId, 分区键, key(params))`。session 分区键是 owner 会话，workspace 是该环境下宿主认定的 cwd；不能拿裸 cwd 在不同连接间共享。位置不进键。打开同键时聚焦已有实例并更新合法参数，不复制页面；重开已关闭实例发新句柄。`instanceId` 仅当前宿主有效。详情建议按实体 id 而非标题或数组索引取 key。
- 打开流程：检查来源和目标 → 校验参数 → 获取资源/引用 → 再验导航序号 → 一次提交布局、历史和焦点 → 释放不再需要的引用。返回的 Promise 在目标容器提交、可接收焦点时兑现，不等所有内容加载完。失败或被更新的导航抢先时释放暂存资源，保留原页；不能靠 `setTimeout` 猜测挂载完成。序号按被改动的导航区域管理。
- 第一版主区一个前台页面，默认是宿主对话。侧栏使用现有 tab 条和窄窗口覆盖规则。主区 `push`（默认）记录原页和触发位置；同一页重复打开不压栈。兄弟详情切换用 `replace`。打开侧栏不污染主区返回栈。`back` 只作用于当前工作会话，跳过已失效记录，栈空返回 false。切换工作会话不得把上个会话的页面挂到新目标上。
- `moveTo("main")` 记录原主区及侧栏位置，侧栏退到上级入口或可用 tab；`moveTo("side")` 恢复原主区并选中当前详情，消耗对应历史项。Back 恢复上一份布局；Close 不复活已关闭实例。恢复焦点优先原触发元素，其次当前标题/输入框。返回、缩回与关闭使用不同操作，不把用户从 C 错送回已关闭的 B。
- 视图移动保持实例、选中项、草稿、滚动锚点；不保证 React 不重挂。把需跨挂载的数据放入按 instanceId 管理的实例状态，禁止只依赖组件内 `useState`。不可见时暂停轮询、测量和昂贵订阅；关闭、卸载和环境切换释放资源。编辑器未保存内容沿用[草稿与冲突处理](editor.md)，不因布局恢复写文件。
- 需要显示会话时由宿主为 owner/display 配对取得、释放 [SessionRetention](../packages/web/src/lib/session-retention.ts) 引用；同一目标有多个消费者要计数。移动时先接后放，关闭最后一个视图只释放自己的保活，不直接 detach 或 unload。返回栈只存可重建定位信息；遵守 [D56](decisions/D56-idle-session-unload.md)。

## 6. UI3：服务、命令和存储

```ts
interface Gui {
	readonly services?: Services;
}
interface Contract<T> {
	readonly id: string;
	readonly major: number;
	readonly methods: readonly (keyof T & string)[];
}
interface Services {
	provide<T>(contract: Contract<T>, bind: (scope: SessionScope) => T): Dispose;
	useService<T>(contract: Contract<T>, scope: SessionScope): T | undefined;
}
interface Files {
	open(target: { path: string; line?: number; column?: number }): Promise<void>;
}
const filesContract: Contract<Files> = { id: "argon.files", major: 1, methods: ["open"] };
```

1. 契约键是 `(id, major)`，跨 bundle 不靠对象引用相等。类型和运行时方法清单由契约定义方维护；实现方校验调用参数。每个作用域同一键只允许一个生效实现。`argon.*` 由清单指定提供者，第三方契约按自己的 namespace 命名；冲突拒绝并诊断，不后注册覆盖。签名不兼容时另开 major。
2. `useService` 是响应式 hook，缺失返回 undefined，消费方禁用对应动作。实现变化后旧引用失效，不能调用卸载代码。宿主只转发已声明方法，校验双方在目标上的可用性，给 `bind` 的是**提供方自己的绑定**，不把调用方的 extension port、私有状态或内置权限交给对方。服务不代理任意 RPC。执行时不得隐式转到前台会话。
3. 命令注册要求局部 id、翻译标题、可用条件、绑定目标的执行函数；菜单与快捷键引用同一条命令。执行时重检条件，冲突不得覆盖宿主保留键。输入法组合期间不拦截 Enter。`composer.insertText` 只操作明确绑定且已挂载的可写输入框，不发送消息、不盲写下个聚焦框。读取或替换完整草稿不是插入能力的附带权限。
4. 存储按 `(环境, pluginId, 作用域, 局部键, schemaVersion)` 分区，区分窗口偏好、工作区、会话和临时实例。只有显式声明的 JSON 偏好才落盘；迁移旧键先读、校验、转换，成功再提交。损坏值回默认，保留旧格式供回退。不要把 token、消息、运行句柄、服务实例或整个 SessionState 写入插件偏好。

## 7. UI4–UI5：渲染器与对话数据源

**工具和消息。** 以[现有工具注册表](../packages/web/src/tools/registry.ts)为桥，不复制工具分类。工具按明确的 `source + name` 匹配，消息按稳定类型匹配；匹配条件和可见性绑定到记录所属上下文，不分析模型文字或 DOM。已知内置展示类型可由清单迁移。第三方不能单凭同名工具覆盖其他来源；来源不可验证时不自动接管，需要用户明确选择或保留旧呈现。

- 对同一记录只选一个 GUI 实现。优先显式选定的匹配实现，再选唯一可用的精确贡献；歧义、异常或卸载时退回原 `rendererFor`（含 pi 的 extensionView、已有工具/类型/通用回退）。回退不重新进入故障插件。无贡献时旧顺序不变。
- 插件负责卡片内容和操作，宿主负责过程分组、折叠、消息定位、工具嵌套、审批与错误边界。保持 [D51](decisions/D51-steady-transcript.md) 和 [D55](decisions/D55-turn-per-user-message.md) 的阅读规则，热卸载时旧记录也能读。

**对话。** 组件由宿主提供，数据源和允许的动作分离。最小接入形状如下，具体消息投影以 UI4 的真实渲染用例定型：

```ts
interface ConversationSource<Snapshot> {
	readonly key: string;
	getSnapshot(): Snapshot;
	subscribe(changed: () => void): Dispose;
}
interface ConversationActions {
	send?(text: string): Promise<void>;
	stop?(): Promise<void>;
}
```

- 原生会话：宿主从已授权的会话引用构造只读投影，使用现有 mirror，不把可写 SessionState 交给插件。外部源：插件从自己的状态构造有限的展示数据，不能伪造原生工具权限、宿主审批或会话身份。`getSnapshot` 不变时返回同一引用；`subscribe` 卸载可重复清理。key 随显示目标变化，按 key 隔离草稿和滚动。
- 无 send/stop 就没有对应入口；不得自动降级到普通 prompt。子代理的控制依赖父 owner 和稳定的代理 id，display 可以是只读会话。续跑换了子会话时，重新绑定数据源，旧流不能再更新新页面。父会话待决交互由宿主呈现，即使插件失败或视图关闭也能处理；插件只能贡献来源标识，不接收审批凭据或通用答复函数。
- 现有第三方只有摘要时不用虚构消息流。新的数据需求优先通过扩展自己的 state/call 表达，不能用 `sessions.open` 猜测第三方路径是只读的。具体迁移用例见[UI5](gui-plugin-migration.md#ui5)。
