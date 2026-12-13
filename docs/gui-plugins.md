# Argon GUI 插件架构

**UI0–UI5 已实现，UI2 和 UI3 仅供 Web 内部使用**。决策见 [D57](decisions/D57-gui-plugin-sdk.md)。[协议与实现规范](gui-plugin-protocol.md)和[迁移与验收](gui-plugin-migration.md)按阶段区分现有能力与计划。现在编写扩展仍以[随 backend 发布的文档](../packages/backend/skills/argon-extension/references/extension-ui.md)为准。

近期的主要收益是让宿主能独立重构。目标：**新增一个能从侧栏展开到主区的功能，不需要修改 ChatView；把这个功能换成第三方实现，也不需要访问 Argon 私有 store。** 默认安装的视觉、交互、数据和远程行为保持不变。

## 1. 从注册入口到迁移整个功能

[内置插槽](../packages/web/src/slots/builtin.tsx)与[插件清单](../packages/gui-plugins/src/catalog.ts)共用注册表。迁移后的布局和会话绑定分工如下。

- [ChatView](../packages/web/src/components/ChatView.tsx) 通过通用导航展示主区。会话洞察、文件编辑器和子代理详情使用[主区适配器](../packages/web/src/gui/adapters/main-pane.tsx)，不再有专用布局分支。
- [side-panel.ts](../packages/web/src/stores/side-panel.ts) 管理布局和主区历史。文件、终端和 Git 已各自管理工作区状态，跨功能跳转使用[工作区命令](../packages/web/src/gui/adapters/workspace-command.ts)。
- [host.tsx](../packages/web/src/slots/host.tsx) 的旧接口按当前会话或任一已加载会话寻找 namespace。侧栏显示子会话、两个项目加载同名模块、异步操作中途切换项目时，这个推断不能代表用户点击的对象。

新设计把三件事拆开：**插件声明能做什么，宿主在具体位置绑定目标，视图实例持有自己的展示状态。** 例如“文件”是一个插件，“编辑器”是它的一种视图，“在项目 P 打开的编辑器”是实例，“显示在右栏还是主区”只是实例的当前位置。

## 2. 宿主与插件的边界

```text
Web / Electron renderer（同一份）
  Shell：默认对话、侧栏容器、主区、设置容器、返回栈、必需交互
    ├─ GUI Runtime：装载、注册、绑定、视图、服务、错误隔离
    │    ├─ 同包内置 GUI 插件 ─────────┐
    │    └─ 受信 pi 扩展的浏览器模块 ────┴─ 同一份公开 GUI SDK
    ├─ D28 兼容层：旧 host、隔离 iframe
    └─ 宿主适配器：SessionMirror、SessionRetention、AgentClient
                              │ 已鉴权的 Argon 协议
Backend（始终按远程处理）       │
  SessionRegistry / InteractionBroker / 全局扩展宿主 / 文件、Git、PTY
    └─ 每会话 pi runtime：工具、扩展、argon:ui:*、可选的伴生扩展
```

| 归属        | 拥有什么                                                                              | 不做什么                                                      |
| ----------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Shell       | 窗口和布局、默认聊天入口、会话选择、通用返回/关闭、连接管理、扩展管理、信任和审批外壳 | 不判断某个业务插件的 id、工具名、tab 名或协议字段来布局       |
| GUI Runtime | 按窗口装载、注册表、目标绑定、焦点、历史、保活、可用性、撤销和诊断                    | 不持有第二份会话状态，不为每种插件造一个 store 字段           |
| GUI 插件    | 一个功能的入口、视图、设置、呈现、局部状态、跨插件契约实现                            | 不直接访问宿主 store、AgentClient、preload 或另一个插件的实现 |
| 宿主适配器  | 把公开操作映射到现有客户端、mirror 和桌面能力；只暴露所需的投影                       | 不把整个协议客户端或可变对象透传给插件                        |
| Backend     | 执行、会话权威状态、持久化、工具和权限、协议校验                                      | 不负责窗口、焦点、滚动和插件的 React 状态                     |

所有可选 GUI 都不可用时，仍能连接、选会话、读写普通对话、处理审批和重新启用扩展。不可用的渲染器回到原生通用展示。禁用 UI 不等于禁用后端功能；如用户操作的是 [D24 扩展开关](decisions/D24-extension-switches.md)，仍以 backend 实际重载结果为准。

## 3. 代码组织与依赖方向

目标目录（UI0 起逐步创建，不要求一次搬完）：

```text
packages/gui-sdk/src/                @argon/gui-sdk：浏览器契约，不依赖 web
  index.ts                           公开类型、注册表类型、稳定服务契约
  builtin.ts                         仅工作区内置插件可用的受限适配接口
packages/gui-plugins/src/            @argon/gui-plugins：随应用发布
  catalog.ts                         唯一内置清单：身份、约束、加载器、旧 id 映射
  common/                            内置插件共享的无业务归属的辅助函数
  todo/  files/  git/  ...           各自的入口、组件、状态、测试
packages/web/src/gui/                仅宿主可以引用
  runtime/                           实例、注册、撤销、视图和导航
  adapters/                          连接、会话、业务服务、UI 组件的实现
packages/web/src/slots/              D28 注册表和旧入口；迁移期复用，逐项收窄
packages/shared/src/                 仍只有跨端 JSON 协议和现有共享逻辑
```

依赖方向：`web → gui-plugins → gui-sdk`，`web → gui-sdk`。插件和 SDK 都不能反向依赖 web，插件不能导入其他插件的实现。内置插件可以共享 `gui-plugins/src/common/` 下的辅助函数（如[错误提示](../packages/gui-plugins/src/common/report-error.ts)）；`common/` 不能反向导入插件、清单或 web。见[依赖边界测试](../packages/gui-sdk/test/boundaries.test.ts)。

SDK 公开入口不导出 `builtin`。React、i18next 和通用组件共用宿主实例；内置代码可用构建时依赖，外部 ESM 仍自包含、从 host 取运行时值。不要为了给外部模块提供类型就要求用户安装 npm 包或在浏览器解析裸模块。第一版不发布独立 npm SDK。

内置与受信第三方共享 UI 契约，不共享所有特权。下表说明三种能力的边界，例子含未来草案：

| 级别     | 例子                                                             | 约束                                                                       |
| -------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 公开     | 注册入口、观察所绑定会话的运行状态、调用自己扩展的方法、展示消息 | 只在宿主发出的有效作用域内使用；不接受调用者指定的任意目标                 |
| 内置受限 | Goal 命令、Plan Mode 开关、文件内容读写、终端 I/O                | 宿主按内置清单和 backend capability 注入窄接口；不把这些方法注册为公开服务 |
| 宿主私有 | 连接凭据、SSH 交互、AgentClient、mirror 挂接、审批响应、插件授权 | 不进入 SDK，不能通过命令、服务或任意请求代理间接开放                       |

按 [D57](decisions/D57-gui-plugin-sdk.md)，每项专用接口都要在 [BuiltinHost](../packages/gui-sdk/src/builtin.ts) 的注释里记录消费者、权限理由和将来能否公开。

即使将来允许第三方请求“在界面打开这个文件”，也不等于允许它读取文件内容或执行任意终端命令。受信模块与宿主同一 JS 环境，分层是 API 约束，不是恶意代码沙箱。保持 [D28](decisions/D28-gui-slots.md) 按连接的信任开关；不受信时不执行远端模块，只有已有 iframe 声明可用。内置清单由本地构建产物提供，不从 backend 自报的 namespace 推断特权。

## 4. 怎样选扩展点

除已发布的插槽外，下表是设计方向。会话洞察和文件编辑器使用 [UI2 内部导航](gui-plugin-protocol.md#5-ui2视图与导航)，文件定位、Git 历史和新建终端使用 [UI3 内部命令](gui-plugin-protocol.md#6-ui3服务命令和存储)，都尚未迁出 Web。诊断和 MCP 在同一个内置清单声明，使用 Web 的内部标题栏插槽。受信模块可使用四种公开插槽，并按需使用 [UI4 消息和工具渲染器、只读对话](gui-plugin-protocol.md#7-ui4渲染器与只读对话)以及 [UI5 子代理数据源](gui-plugin-protocol.md#8-ui5子代理数据源)。

| 要做的事                   | 使用的机制                       | Argon 的例子                            |
| -------------------------- | -------------------------------- | --------------------------------------- |
| 向已有区域加内容           | 有类型的有序注册表，沿用 slot 名 | Todo、Plan 开关、MCP 设置页、诊断入口   |
| 一个页面要打开、移动、返回 | 视图和宿主导航                   | 洞察、文件编辑器、子代理详情            |
| 多个入口发起同一动作       | 命令，调用时带目标上下文         | Quick Open、聚焦对应输入框              |
| 跨功能协作                 | 有版本的服务契约                 | 终端、Git、聊天文件链接请求文件插件定位 |
| 显示特定消息或工具         | 有匹配条件的渲染器               | 搜索结果、生图、子代理卡片和通知        |
| 复用整段聊天体验           | 宿主对话组件和受控数据源         | 子会话、只读回放、第三方工作流详情      |

优先用最小机制。比如状态条不必创建视图，给自有工具加卡片不必替换 Transcript。有独立页面时，slot 只提供入口，页面不嵌套一份侧栏和导航器。暂不开放 App 替换、任意组件包裹、全局 CSS、DOM 选择器或可覆盖权限流程的钩子。以后有真实需求再逐个评估命名组件的替换规则。

## 5. 状态与作用域

**模块实例、会话和视图不是一一对应的。** 同一段模块代码可以为同一连接下的多个会话渲染入口；同一会话可以同时出现在主区和侧栏。不能在模块顶层缓存“当前会话”。

| 状态                                           | 唯一来源或归属                                            | 恢复策略                                                                          |
| ---------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 会话历史、运行状态、队列、审批、内置子代理记录 | backend → 共享 reducer → SessionMirror                    | 原有 seq 回放/快照，重启后按路径重新打开；插件只读投影                            |
| pi 扩展发布的状态                              | 会话的 `extensionStates[namespace]`，或独立的全局宿主快照 | 重连后重新绑定；状态删除就显示空，不回退到另一个同名状态                          |
| 侧栏开关、宽度、首选 tab                       | 窗口布局，沿用 [D26](decisions/D26-side-panel.md)         | 保持旧偏好；当前不可用时临时选可见项                                              |
| 文件、终端、Git 的选择和折叠                   | 插件按环境和 cwd 管理；Git 仓库数据另按 repoRoot 区分     | 同 cwd 的会话共享工作区选择；不同环境相同路径不共享；PTY 和文件草稿沿用原恢复路径 |
| 子代理选中项、洞察定位、视图滚动、返回焦点     | 会话/视图实例                                             | 返回或移动时按稳定标识恢复；历史不永久保活会话                                    |
| 后端任务、终端进程、草稿冲突                   | 各自现有服务                                              | 不能随 React 卸载丢失、重启、自动提交或取消                                       |

作用域分三问：**谁提供操作（owner）？显示谁（display）？显示在哪里（location）？** 普通对话前两者相同；从父会话 A 打开只读子会话 B 时，owner=A、display=B。后台任务的操作经 A 执行，B 的消息取自 B，自身权限不会因 A 可写而变为可写。全局设置没有会话，不允许借任意后台会话代办。

## 6. 三条必须能跑通的路径

### Todo：没有浏览器模块也能绑定

[内置 Todo](../packages/backend/src/todo.ts) 通过 `builtin:todo` 发布状态和 `clear`，并没有声明 `argon:ui:client`。清单负责把随包 UI 与这个 namespace 关联。插件按输入框所属会话订阅状态和运行标志，Clear 发给同一会话；操作完成后由状态事件移除条目。没有任务时不显示，不能读到另一个项目的 Todo。这个例子检验 SDK 是否把代码发现和业务归属分开。

### 文件：一个服务，多个调用者（Web 内部）

Git、终端、对话链接、Quick Open、全局搜索和文件评论通过同一份[文件定位契约](../packages/web/src/gui/adapters/file-navigation.ts)请求打开文件。工作区在发起操作前绑定；复用哪个标签、怎么定位评论由提供方决定。文件服务不可用时，定位入口隐藏或禁用，Git 仍能看变更，链接仍可复制，不改用本机文件系统。

### 子代理：让内置和外部数据源共用列表、详情和运行条

1. 父 A 的卡片或运行条打开 B 的详情。[Web 适配器](../packages/web/src/gui/adapters/subagents.tsx)将数据源接入同一套展示组件，宿主管理导航和会话引用。
2. 在侧栏显示 B 的原生对话。展开后在主区恢复选择和草稿，侧栏恢复列表并高亮 B；切到兄弟 C 不改变 owner。缩回侧栏显示当前详情，返回则恢复先前页面及焦点。子会话本身不需要加载子代理扩展。
3. 内置适配器将插话和续聊都发往 A 上的 `subagents.steer`。审批始终由父会话的 InteractionBroker 持有，宿主根据来源展示且只答一次，插件关闭也能处理。
4. 换用独立第三方数据适配器后，列表、详情和可用动作随新数据源更新。没有消息流就只展示摘要；没有续聊就不显示续聊。不能把外部 `sessionFile` 当作已获授权的 Argon 只读子会话。

[独立模块](../scripts/fixtures/gui-smoke/agents.mjs)仅凭公开接口提供数据和动作。原生会话、审批和后端管理操作仍由宿主掌握。详见[子代理现有语义](subagents.md)和[迁移 UI5](gui-plugin-migration.md#ui5)。

## 7. 参考与范围

- 主要参考 OpenCode 在 [7428af37 的 GUI 插件](https://github.com/anomalyco/opencode/blob/7428af37baff33dc91af538473214bcab81c28b7/packages/gui-plugins/README.md)、[注册表](https://github.com/anomalyco/opencode/blob/7428af37baff33dc91af538473214bcab81c28b7/packages/plugin/src/gui/registries.ts)和[会话/屏幕分离](https://github.com/anomalyco/opencode/blob/7428af37baff33dc91af538473214bcab81c28b7/packages/plugin/src/gui/host-apis.ts#L751-L825)。借鉴分层，不照搬 Solid、Electron main 插件、发布格式或 SDK 名称。
- [P4 的组件组合](https://github.com/earendil-works/pi/blob/48187a1594389a8be936aa0f9229c82962ae3258/apps/p4/docs/recipes.md#L876-L955)仅用于设计高级组件复用；不切换到 Durable。[Percho 的 store 导出](https://github.com/Jaxton07/percho/blob/3297ae97a596eb3b667270725c65e9913cf88e50/packages/desktop/src/renderer/src/plugins/host-api.ts#L28-L59)是本方案刻意避开的边界。
- UI5 验证的是展示层能否替换数据源，用独立测试扩展即可。交付第三方伴生扩展、适配 `pi-subagents` 等实际包，等有真实需求再做。
- 让用户关掉 Goal、Plan、子代理等内置功能并换成自己的扩展，以及开放更多界面位置，见[可替换的内置功能（草案）](gui-replaceable-features.md)。
- 不新增插件商店、第二个后端扩展加载器、第三方主进程插件、独立 GUI 包安装器或任意多窗格工作台。外部 GUI 的分发、TUI 回退和项目信任分别沿用 [D28](decisions/D28-gui-slots.md)、[D27](decisions/D27-tui-compat.md) 和 [D11](decisions/D11-project-trust.md)。
