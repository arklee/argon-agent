# GUI 插件迁移与验收

**2026-12-12 · 分批实施与验收**。依据 [D57](decisions/D57-gui-plugin-sdk.md)、[架构设计](gui-plugins.md)和[协议与实现规范](gui-plugin-protocol.md)。此处定义各批的输入、输出和验收，不跟踪完成状态；进度只记在[路线图](roadmap.md#gui-插件迁移)和[历史](history.md)。

**实施顺序：UI0 → UI1 → UI2。** 先跑现有用例、固定兼容样例，再搭最小运行时。第一条能合入的完整功能是 UI1 的 Todo。UI0–UI1 不改 backend 行为、shared 线协议、右栏布局或子代理逻辑，不提前实现通用工作台。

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

**依赖检查**：在仓库测试或 lint 中解析 import、re-export、动态 import（含路径别名和相对路径），禁止 SDK → 插件、SDK/插件 → web 私有模块、插件 → 其他插件实现、公开 SDK → builtin。前端一律不引入 Node、Electron、pi 包或后台源码。只允许宿主装配点引用内置清单。禁止把 `getClient` 或 store 包装成同名透传服务来绕过检查。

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

- [Goal](../packages/gui-plugins/src/goal/index.tsx) 读所属会话发布的状态，操作仅允许五个既有 /goal 子命令，经原 sendPrompt 发给绑定的会话，保留消息去重和断线提示。不会提供任意发送消息的 API。
- [Plan Mode](../packages/gui-plugins/src/plan-mode/index.tsx) 只读取开关并调用 sessions.setPlanMode。没有能力、没有开关或会话只读时隐藏；策略与审批仍在后端。两个接口均不对外发布。

## UI2

### 先迁移“显示在哪里”，再迁移业务实现

1. 用纯函数测试主区/侧栏的打开、聚焦、移动、返回、关闭、失效和历史裁剪。把 [ChatView](../packages/web/src/components/ChatView.tsx) 的主内容选择改成宿主视图容器，默认仍是原生对话。现有 [SidePanel](../packages/web/src/components/SidePanel.tsx) 继续管宽度、覆盖式窄屏和 tab 溢出，不引入第二个路由器。
2. 第一位消费者是[会话洞察](../packages/web/src/components/inspector/SessionInspectorPanel.tsx)，按 session 分区，保留旧 tab id `tree`、轨迹/大纲选中项和“在聊天中定位”。第二位是[文件编辑器](../packages/web/src/components/FilePanel.tsx)，按 workspace 分区，保留 `files`、打开文件顺序、未保存编辑、冲突和光标状态。先允许 **web 内的过渡适配器** 引用尚未迁走的原组件，不允许新插件反向 import web。适配器列出删除阶段。
3. 替换 [side-panel.ts](../packages/web/src/stores/side-panel.ts) 的 `treeExpandedSessionId`、`editorExpandedCwd` 专用互斥字段及所有读写点。保留共享布局偏好，不在原字段和新导航栈间做双向同步。洞察依赖的 session 投影、定位操作须通过受控接口接入；文件内容和工作区服务在 UI3 接完。

**验收**：详情侧栏 → 展开 → Back，展开 → 缩回，文件 → 洞察 → Back，A → B → A，同 cwd 不同会话，同路径不同环境，窄窗口、快捷键、旧偏好、后台加载中关闭及卸载插件。增加测试视图不改 ChatView；过期导航不抢焦点，状态不串，草稿不丢，保活引用平衡。

## UI3

### 迁移跨功能协作

| 顺序 | 迁移对象                                                                                                      | 必须切断的依赖和验收                                                                                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | 文件、Quick Open、聊天文件链接                                                                                | 提供 `argon.files@1`；[文件链接](decisions/D22-file-links.md)和 [Quick Open](decisions/D43-quick-open.md) 只请求定位，不直接修改侧栏。读写仍在 backend；保存冲突、移动、删除、草稿与切环境按 [editor.md](editor.md) 回归 |
| 2    | [终端](../packages/web/src/components/TerminalTab.tsx)                                                        | 按 cwd 恢复终端选择；路径点击走文件服务，选中文本走明确目标的输入框操作。隐藏/关闭视图不结束 PTY，不把输出交给 agent；重连按 seq 恢复                                                                                    |
| 3    | [Git](../packages/web/src/components/GitTab.tsx)、[Review](../packages/web/src/components/ReviewComments.tsx) | 保留多仓库、文件历史、diff、批注、写操作确认和已有 worktree 行为。后台标签暂停刷新，切换连接后旧结果丢弃；文件插件不可用时仍能看变更                                                                                     |
| 4    | 诊断、MCP、语音输入                                                                                           | 按真实需求增加 header action、设置与命令，复用 scope。语音只向发起录音的输入框插入；MCP 全局设置与会话启停分开；无 capability 有明确退路                                                                                 |

**出口**：移除 UI2 的文件过渡适配器。布局 store 不再保存业务内部选择；宿主没有“如果 tab 是 git/terminal 就……”的新增逻辑。至少两个真实调用者共用同一文件契约；禁用、热重载、服务版本不匹配和迟到调用都有测试。内置受限 API 逐项记录消费者、权限依据、能否公开，不允许导出整套协议。

## UI4

### 提取原生展示能力

- 把 [工具注册表](../packages/web/src/tools/registry.ts) 接到可撤销的 GUI renderer 契约。先迁移联网搜索和图片结果，测试相同工具名不同来源、参数流式未完成、嵌套调用、历史缺字段、pi 自绘、回放和卸载回退。不能丢原有附件、链接或折叠策略。
- 从 [Transcript](../packages/web/src/components/Transcript.tsx) 和 [Composer](../packages/web/src/components/Composer.tsx) 提取受控的 Conversation 组合。先对照原会话和只读样例，确认滚动锚点、消息定位、IME、草稿切换、流式性能、错误回退和原有轮次模型。宿主的审批区域不得被 renderer 遮蔽或替换。
- 用最小第三方只读源验证不需要伪造 SessionState，不需要直接调用 AgentClient。数据源的读、订阅、释放和允许的操作分别测。完整替换 Transcript/Composer 不是这一批的交付条件。

## UI5

### 子代理：验证公开 SDK 是否够用

以 [D47](decisions/D47-async-subagents.md)、[子代理 UI](subagents.md) 和 [D55](decisions/D55-turn-per-user-message.md) 为回归基线。保留后端工具、权限、分叉、发件箱、交付和持久化语义。

1. 先把内置管理操作包成受限数据适配器；列表、状态、动作与对话源由契约连接，展示代码只依赖公开 SDK 和这份业务契约。迁移设置、卡片、通知 chip、运行条、列表、详情、兄弟 tab、插话和停止。`@` 提及沿用原路由与冲突规则，不能抢普通用户消息。
2. 从 [ChatView](../packages/web/src/components/ChatView.tsx)、[slots/hooks.ts](../packages/web/src/slots/hooks.ts)、[侧栏 store](../packages/web/src/stores/side-panel.ts) 移除子代理专用布局判断。把 [app.ts](../packages/web/src/stores/app.ts) 的父子导航和 [SessionRetention](../packages/web/src/lib/session-retention.ts) 的可见详情保活改接通用绑定/视图引用。不要删除保护运行中任务、正在应答的审批或后台宿主的原有规则。
3. 用独立的测试伴生扩展接 [pi-subagents 0.26.3 RPC](https://github.com/tintinweb/pi-subagents/blob/3ebbb5ff04600191ed0ce5438a8a2836aca7b36f/docs/rpc.md)。通过 ping 检测版本、list/get 补初始状态、事件更新、stop/steer 控制允许的对象；只把 JSON 投影发给界面。先用夹具，再在隔离的 ARGON_HOME 实测，记录版本和未覆盖项。不修改上游包，不把适配逻辑放进宿主。

| 用例                                                       | 通过条件                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A、D 两个父会话都加载插件，B、C 为 A 的子代理              | A 打开 B 时显示 B 历史，入口归属 A；同时打开 D 不串状态。B → C 使用 replace；Back 回 A，缩回时侧栏是当前详情 |
| 运行、排队、结束续聊、子代理换 sessionId                   | 目标始终是正确的父和代理 id；只读子会话不发普通 prompt，旧流不串到新目标；父会话的未读、队列和草稿正常       |
| 待审批时关视图、双客户端同时答、父被中断                   | 宿主仍能答，首次回答生效；保留 held 结果及手动交付，关闭 UI 不主动触发下一轮                                 |
| 会话卸载、断线、backend 重启、撤销信任、第三方同名工具接管 | 能恢复时按镜像重绑，不能恢复时回父页/默认对话且说明原因；无重复控制、不遗留悬空视图                          |
| 第三方只有列表和结果，无完整实时流或已结束续聊             | 展示摘要，按实际支持的动作启用；不宣称完整等价。不走任意 sessionFile 打开，不要求改 Argon 核心               |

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
   ```

2. 浏览器验证本机和一个远端连接（可用[本地双 backend](remote.md#6-无-ssh-时的联调)），分别测受信和 iframe。涉及桌面能力再测 Electron 打包版。真实会话按需跑 `npm run smoke`，报告未跑的环境，不把单测等同于真实验收。
3. 迁移单位是一个可独立回退的功能。切换点在清单/旧装配处，同一个入口只能有一个提供者。不双写状态、不同时订阅两份业务事件；回退只恢复旧装配和可读偏好，不要求降级远端或改写会话文件。已发布 SDK 的消费者不能随内置功能回退而失去兼容。
4. 每批记录：删掉的宿主分支、剩余受限接口及理由、失败退路、测试结果。对外 API 同步 D36 资料；按实际完成情况从 roadmap 移到 history，不提前把设计当成已交付功能。
