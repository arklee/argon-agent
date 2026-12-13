# GUI 插件迁移与验收

**2026-12-12 · 分批实施与验收**。依据 [D57](decisions/D57-gui-plugin-sdk.md)、[架构设计](gui-plugins.md)和[协议与实现规范](gui-plugin-protocol.md)。此处定义各批的输入、输出和验收，不跟踪完成状态；各批结果见[历史](history.md#扩展的-gui-插槽设计见-decisions-d28d57)。

**实施顺序：UI0 → UI1 → UI2。** 先跑现有用例、固定兼容样例，再搭最小运行时。第一条能合入的完整功能是 UI1 的 Todo。UI0–UI1 不改 backend 行为、shared 线协议、右栏布局或子代理逻辑，不提前实现通用工作台。

UI2–UI5 按真实功能做行为验收；内部实现边界与待定问题见[协议第 5–8 节](gui-plugin-protocol.md#5-ui2视图与导航)。

## UI0

### 基线和最小运行时

按下列顺序拆改动，每一步都应可合入、可单独验证。

| 步骤            | 主要落点                                                                                                                                                                                                                          | 输出与验收                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 0a 固定旧行为   | [registry.test.ts](../packages/web/src/slots/registry.test.ts)、[extension-clients.tsx](../packages/web/src/slots/extension-clients.tsx)、[计数器](../packages/backend/skills/argon-extension/references/argon-ui-counter/ui.mjs) | 在现有行为上先补测试。保留一份不使用 gui 的 v1 测试样例；记录 Todo 的文案、位置、清除、切换和重载行为                                    |
| 0b 定义依赖边界 | `packages/gui-sdk`、`packages/gui-plugins`、[web package](../packages/web/package.json)                                                                                                                                           | 私有 npm workspaces、ESM、strict TS、exports 指向源码，更新锁文件。SDK 类型与反例编译测试先行。仅创建本批要用的入口/清单，不新建空功能包 |
| 0c 实例和撤销   | `packages/web/src/gui/runtime/`、[registry.ts](../packages/web/src/slots/registry.ts)、[main.tsx](../packages/web/src/main.tsx)                                                                                                   | 一个窗口一个运行时；新清单和旧 `registerBuiltinSlots` 并行接同一注册表，清单初始为空。不挂载 React 也能测试激活事务、撤销和过期加载      |
| 0d 绑定和适配   | `packages/web/src/gui/adapters/`、[host.tsx](../packages/web/src/slots/host.tsx)、[hooks.ts](../packages/web/src/slots/hooks.ts)、[extension-clients.tsx](../packages/web/src/slots/extension-clients.tsx)                        | 以注入的连接、mirror 投影和生效声明创建 scope；全局与会话分开。复用已鉴权加载器，不在新接口中调用旧的隐式目标选择函数                    |
| 0e 接入挂载点   | [Composer](../packages/web/src/components/Composer.tsx)、[SidePanel](../packages/web/src/components/SidePanel.tsx)、[SettingsDialog](../packages/web/src/components/settings/SettingsDialog.tsx)                                  | 四个位置用同一套归属、过滤和排序；尤其 Composer 当前直接读注册表。旧组件 props 不变。通过下表 R1–R8，再把可选 `host.gui` 提供给受信模块  |

**依赖检查**：在仓库测试或 lint 中解析 import、re-export、动态 import（含路径别名和相对路径），禁止 SDK → 插件、SDK/插件 → web 私有模块、插件 → 其他插件实现、公开 SDK → builtin。内置插件可以导入 `common/`，反向依赖由[边界测试](../packages/gui-sdk/test/boundaries.test.ts)禁止。前端一律不引入 Node、Electron、pi 包或后台源码。只允许宿主装配点引用内置清单。禁止把 `getClient` 或 store 包装成同名透传服务来绕过检查。

**发布检查**：外部可调用的 API 与 [extension-ui.md](../packages/backend/skills/argon-extension/references/extension-ui.md)、[argon-extension.d.ts](../packages/backend/skills/argon-extension/references/argon-extension.d.ts)、示例、[编写 skill](../packages/backend/skills/argon-extension/SKILL.md) 和[适配清单](../packages/backend/skills/argon-adapt-extension/references/compat.md) 一起改。补充实际 hello.scope、显式 `contributes: []` 用法及旧宿主回退；不把现有可选字段暗改成必填。加声明与实现的兼容性测试，确认无 React 类型依赖的作者资料仍可单独使用。若分批合入，未完成的模块先留在内部，不提前声称支持。

### UI0 测试矩阵

使用可控的假 AgentClient、可延迟的模块加载/请求、真实 reducer 产出的快照，记录 RPC 的目标和次数。每个用例清理后检查注册项、监听器、引用计数，不以“页面还能打开”代替断言。

| 编号 | 操作                                                                         | 必须观察到                                                                                                    |
| ---- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| R1   | v1 计数器分别在受信、关闭信任、无脚本时启动；新模块放到无 gui 的旧 host      | v1 四类入口仍可用；iframe 只有原两类；不受信不执行远端 ESM；无可用入口时 TUI 不受影响；新模块能退出或走旧分支 |
| R2   | A、B 声明同 namespace 同 hash，C 未声明；从 A 切 B 再切 C                    | 代码只激活一次；状态和事件不串；新版侧栏在 C 消失；旧 A 绑定不能向 B/C 发 RPC                                 |
| R3   | A 和 B 同名但不同 hash；同名含 global；仅全局设置，无打开会话                | 未选中 hash 不借用另一份代码；全局操作无 sessionId；没有会话的 session 设置不出现；快照等待期间的更新不丢     |
| R4   | 取模块时关闭信任、换环境、替换 hash 或撤销声明；激活抛错、重复 dispose、重挂 | 过期代码不再激活，无孤儿入口或双注册；旧清理不影响新实例；一个故障不阻塞其他模块                              |
| R5   | 同名内置与外部 id；重复局部 id；相同 order 的模块反序返回；旧偏好键          | 外部无内置权限；新接口重复注册失败且清理；顺序稳定；旧选中项仍可恢复                                          |
| R6   | 只读、离线、同步中、缺少 capability、无 handler；发出后断线                  | 不可写时不发；无 handler 明确失败；未知结果不自动重发；不回退任意会话                                         |
| R7   | 同环境重连、backend 重启、切换到同名会话的另一环境                           | 追平前拒绝写；按原 mirror 恢复；旧连接/实例的延迟结果不能更新新目标                                           |
| R8   | 消息连续流式更新、切语言、插件组件抛错；禁用所有可选 GUI                     | 无关入口不随每个增量重绘；标签跟随语言；错误局部回退；基础聊天、审批和扩展管理仍可用                          |

## UI1

### 首个纵向验收：Todo

1. 将原 TodoBar 提取到 [todo/index.tsx](../packages/gui-plugins/src/todo/index.tsx)。在 `catalog.ts` 按协议示例注册内置来源；`composer.status` 局部 id 仍为 `todo`，order 仍为 10。切换到清单时删掉 [builtin.tsx](../packages/web/src/slots/builtin.tsx) 中这一项和旧 import，其他条目顺序不动。
2. 通过 `scope.useOwnerStatus()`、`scope.extension.useState()` 和 `gui.useT()` 获取所需数据。不得 import `useApp`、`@/lib/utils` 或旧的隐式 call helper。把 [TodoBar 测试](../packages/gui-plugins/src/todo/index.test.tsx) 随组件迁走，改用假 scope 代替 store mock，保留运行结束后停止动画、下次运行恢复的断言。UI 沿用现有颜色、展开、计数、完成按钮、翻译和无障碍行为。确认 [index.css](../packages/web/src/index.css) 扫描迁移后的工作区源码，检查生产构建下图标和样式，不重复打包 React。
3. 明确测试以下请求和结果。方向是 **A 的状态 → A 的输入框 → A 的清除请求 → A 的状态事件**。业务实现仍在 [todo.ts](../packages/backend/src/todo.ts)，不要求它声明浏览器模块或增加 RPC。

```json
{
	"method": "extensions.call",
	"params": { "sessionId": "A", "namespace": "builtin:todo", "method": "clear", "params": {} }
}
```

这是给 AgentClient 的方法和参数，不是完整 WebSocket 帧。一次点击只发送一次；收到 `{ result: { ok: true } }` 不自行清空镜像，以 `extension_state_changed` 删除状态为准，事件可先于响应。清除过程中跳到 B，B 的列表不受影响。空、未完成、运行中、全完成、失败、同名工具替换、扩展禁用和旧 backend 缺能力都要覆盖。

**UI1 出口**：删除旧 Todo 注册后，原功能和旧扩展示例同时通过；没有引入只供 Todo 使用的宿主 API。后续可按同一模式迁移其他状态条。Plan 按钮只迁 UI，不能把 [D50](decisions/D50-plan-mode.md) 的权限策略变回可禁用扩展。

### UI1 同批迁移

[内置清单](../packages/gui-plugins/src/catalog.ts)是三个入口的唯一装配点。Todo 用公开通道；另两个只在[内置适配器](../packages/web/src/gui/adapters/builtin.ts)注入白名单操作，不按第三方 namespace 授权：

- [Goal](../packages/gui-plugins/src/goal/index.tsx) 的后端功能独立交付，UI1 只迁移入口。读所属会话发布的状态，操作仅允许五个既有 /goal 子命令，经原 sendPrompt 发给绑定的会话，保留消息去重和断线提示。不会提供任意发送消息的 API。
- [Plan Mode](../packages/gui-plugins/src/plan-mode/index.tsx) 只读取开关并调用 sessions.setPlanMode。没有能力、没有开关或会话只读时隐藏；策略与审批仍在后端。两个接口均不对外发布。

## UI2

### 先用会话洞察验证最小导航

1. **UI2a**：[会话洞察](../packages/web/src/components/inspector/SessionInspectorPanel.tsx)从侧栏展开到主区，分别测试返回和缩回。保留原 tab（`tree`）、轨迹与大纲选中项和“在聊天中定位”。在 A → B → A 间切换，各会话恢复自己的页面和焦点。
2. **UI2b**：[文件编辑器](../packages/web/src/components/FilePanel.tsx)测试文件 → 洞察 → 返回，保留原 tab（`files`）、文件顺序、光标、未保存编辑和冲突提示。同一工作区的会话共享文件选择，不同环境的相同路径互不影响。

**共同验收**：窄窗口、快捷键和旧偏好仍可用。加载中关闭或卸载后，迟到结果不抢焦点，保活引用平衡。新增测试视图不改 [ChatView](../packages/web/src/components/ChatView.tsx)。先验证行为，不为洞察或编辑器预先承诺公开 API。

## UI3

### UI3a：文件定位

至少两个真实入口通过同一契约定位文件，不再直接修改侧栏状态。禁用、热重载、版本不匹配和请求迟到时，其他功能仍可用，操作不转到别的目标。

- [文件链接](decisions/D22-file-links.md)和 [Quick Open](decisions/D43-quick-open.md) 能打开并定位文件。读写仍在 backend；按[编辑器行为](editor.md)回归保存冲突、移动、删除、草稿和切换环境。
- [契约测试](../packages/web/src/gui/adapters/file-navigation.test.ts)覆盖版本、刷新、撤销、同目录切会话和迟到结果。Chrome 通过聊天链接和按钮、快捷键打开 Markdown 源码，检查行范围、最近文件、换查询和撤销时关闭弹窗。

### UI3b：工作区状态和侧栏命令

- [工作区测试](../packages/web/src/gui/adapters/workspaces.test.ts)验证同路径跨环境隔离、同环境恢复、移动和删除。侧栏不持有文件列表、目录展开、终端选择或 Git 分组和历史。
- 文件树请求查看 Git 历史或在目录中启动终端，能力缺失和迟到结果见[命令测试](../packages/web/src/gui/adapters/panel-commands.test.ts)。Chrome 用临时 Git 仓库验证历史和 diff；支持 PTY 的 POSIX 主机还要验证终端选择、隐藏后的输出和重连回放。

### UI3c：输入框、标题栏与设置

- [终端](../packages/web/src/components/TerminalTab.tsx)按工作区恢复选择，点击路径能定位文件，选中文本只插入指定输入框。隐藏或关闭视图不结束 PTY，不把输出交给 agent；重连能恢复输出。
- [Git](../packages/web/src/components/GitTab.tsx) 和 [Review](../packages/web/src/components/ReviewComments.tsx) 保留多仓库、文件历史、diff、批注和 linked worktree 行为。当前 [Git P1](git.md#已实现p1-只读) 只提供读取，测试需断言不发写请求。写操作确认与目标切换随 [D54 G1](roadmap.md#右侧面板与-git) 一起验收。后台标签暂停刷新，切换连接后不显示旧结果，文件插件不可用时仍能看变更。
- 语音只向发起录音的输入框插入；MCP 全局设置与会话启停分开；诊断等入口缺少对应能力时有明确退路。

## UI4

### 复用原生展示

- 用联网搜索和图片结果验证[工具展示](../packages/web/src/tools/registry.ts)。覆盖不同来源的同名工具、参数尚未传完、嵌套调用、历史缺字段、pi 自绘、回放和卸载回退。附件、链接、折叠和消息定位仍可用。
- 对照原会话和第三方只读数据源，检查滚动锚点、轮次、流式更新、错误回退和卸载后停止更新。可写会话还要验证输入法和草稿切换。第三方无需伪造 SessionState 或直接访问 AgentClient，审批区始终由宿主控制。
- [独立模块](../scripts/fixtures/gui-smoke/probe.mjs)在 [Chrome 测试](../scripts/gui-conversation-smoke.mjs)里同时注册渲染器和只读会话。卸载恢复原文，订阅数回到零。旧 backend 不提供执行来源时，第三方工具渲染器不接管。

## UI5

### 子代理展示能换用独立第三方数据源

以 [D47](decisions/D47-async-subagents.md)、[子代理 UI](subagents.md) 和 [D55](decisions/D55-turn-per-user-message.md) 为回归基线。保留后端工具、权限、分叉、发件箱、交付和持久化语义。两项都要通过：

1. **内置迁移**：设置、卡片、通知、运行条、列表、详情、兄弟 tab、插话和停止仍可用，`@` 提及不抢普通消息。[ChatView](../packages/web/src/components/ChatView.tsx) 和[侧栏 store](../packages/web/src/stores/side-panel.ts) 不再为子代理判断布局。关闭详情不影响运行中的任务和待决审批。
2. **替换数据源的契约测试**：[Chrome 冒烟](../scripts/gui-subagents-smoke.mjs)让[独立测试扩展](../scripts/fixtures/gui-smoke/agents.mjs)只用[公开契约](gui-plugin-protocol.md#8-ui5子代理数据源)提供列表、状态更新和可用动作。不改宿主和展示代码，验证详情能打开、更新可见、操作发往正确目标、缺少能力时隐藏对应入口。无需交付第三方伴生扩展；有实际需求时再适配 [pi-subagents 实包](https://github.com/tintinweb/pi-subagents/blob/3ebbb5ff04600191ed0ce5438a8a2836aca7b36f/docs/rpc.md)。

| 用例                                                       | 通过条件                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| A、D 两个父会话都加载插件，B、C 为 A 的子代理              | A 打开 B 时显示 B 历史，入口归属 A；同时打开 D 不串状态。B 切到 C 后返回 A，缩回时侧栏是当前详情       |
| 运行、排队、结束续聊、子代理换 sessionId                   | 目标始终是正确的父和代理 id；只读子会话不发普通 prompt，旧流不串到新目标；父会话的未读、队列和草稿正常 |
| 旧版同步后端与新版读取的同步历史                           | 仅可停止已确认归属且仍在运行的旧子会话，旧能力显式允许时可插话。历史记录不发起续聊                     |
| 待审批时关视图、双客户端同时答、父被中断                   | 宿主仍能答，首次回答生效；保留 held 结果及手动交付，关闭 UI 不主动触发下一轮                           |
| 会话卸载、断线、backend 重启、撤销信任、第三方同名工具接管 | 能恢复时回到原目标，不能恢复时回父页/默认对话且说明原因；无重复控制、不遗留悬空视图                    |
| 第三方只有列表和结果，无完整实时流或已结束续聊             | 展示摘要，按实际支持的动作启用；不宣称完整等价。不按外部路径擅自打开会话，不要求改 Argon 核心          |

## 每批的交付与回退

1. 先测受影响的契约，再扩大到工作区。以下从仓库根运行，首组是已有基线；每批另跑新增 workspace、runtime 和消费者测试，不允许只跑旧基线。

   ```bash
   npm test -w @argon/web -- src/slots/registry.test.ts src/lib/session-retention.test.ts src/stores/side-panel.test.ts src/gui
   npm test -w @argon/gui-sdk -w @argon/gui-plugins
   npm test -w @argon/backend -- src/todo.test.ts test/extension-ui-rpc.test.ts
   npm run typecheck
   npm test
   npm run lint
   npm run build
   npm run smoke:gui
   ```

2. [smoke:gui](../scripts/gui-smoke.mjs) 需要已安装的 Chrome，使用 Vite 和两个独立 `ARGON_HOME` 的[本地 backend](remote.md#6-无-ssh-时的联调)，测受信模块、iframe 和主区导航。两端故意打开同一个临时目录，验证相同路径的编辑器状态按环境隔离。不调用模型，不依赖用户的 Argon 配置。涉及桌面能力再测 Electron 打包版。真实会话按需跑 `npm run smoke`，报告未跑的环境，不把单测等同于真实验收。
3. 迁移单位是一个可独立回退的功能。切换点在清单/旧装配处，同一个入口只能有一个提供者。不双写状态、不同时订阅两份业务事件；回退只恢复旧装配和可读偏好，不要求降级远端或改写会话文件。已发布 SDK 的消费者不能随内置功能回退而失去兼容。
4. 每批记录：删掉的宿主分支、剩余受限接口及理由、失败退路、测试结果。对外 API 同步 D36 资料；按实际完成情况从 roadmap 移到 history，不提前把设计当成已交付功能。
