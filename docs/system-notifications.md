# 系统通知实施方案

状态：已实现，已从 roadmap 移入 history。打包版及跨平台端到端验收未完成，见第 7 节“待验收”。

## 1. 首版目标

用户离开 Argon 后，仍能知道任务什么时候结束、什么时候需要自己操作；点击系统通知能回到对应的会话。会话级和全局 pi 扩展也可以主动发送、替换和撤销通知，不需要注册 GUI 模块。

| 发生的事                                                          | 默认行为                     | 点击目标                     |
| ----------------------------------------------------------------- | ---------------------------- | ---------------------------- |
| Ask、工具审批、网络访问审批、计划审批（包括子代理转交给父会话的） | 提醒需要回答或批准           | 承载交互的会话               |
| 扩展的 select、confirm、input、editor、TUI 等待输入，或需要登录   | 提醒需要操作，不展示登录链接 | 承载交互的会话               |
| 一次请求的工作全部完成（会话真正空闲，见第 3 节）                 | 提醒任务完成                 | 所属会话                     |
| 工作以出错结束                                                    | 提醒失败                     | 所属会话                     |
| 被中止（用户停止、goal 控制、删除会话等）、正常空闲卸载、网络断开 | 不发通知                     | —                            |
| 扩展主动发送                                                      | 遵循扩展开关、隐私和前台策略 | 所属会话；全局扩展只唤起应用 |

首版只覆盖**客户端在运行且已连接**的情况，包括没打开、没 attach 的后台会话。应用退出、浏览器关闭、设备休眠或断线期间不保证送达。暂不做：推送服务、通知历史、在通知里直接审批、自动切换环境、Dock 跳动，以及“意外中断”提醒（backend 无法可靠区分，宁可漏报）。

## 2. 事件来源与职责

```text
SessionRegistry 的会话事件 ─┐
会话 / 全局扩展通知桥 ──────┴─ GlobalEvent → AgentClient → Web 通知服务
                                                       ├─ Desktop Bridge → Electron Main
                                                       └─ Web Notification API
```

- **Backend 只报告事实**，不调用操作系统 API，也不决定用户的通知偏好。复用 `SessionRegistry.register`（[registry.ts](../packages/backend/src/registry.ts)）里已有的会话订阅，以及连接上的全局事件广播（[server.ts](../packages/backend/src/server.ts) 的 `onAuthenticated`）。只读子代理会话在 `register` 中提前返回，本身不通知；子代理的交互经 `parentBroker` 挂到父会话的 `InteractionBroker` 上，会作为父会话的 `interaction_requested` 出现，按父会话处理一次。
- **Web 决定是否展示**，负责本地化、隐私、去重、关闭和跳转。只通过 `AgentClient` 接收实时事件，不另建会话状态机。系统通知不是审批队列，实际待办仍以 `InteractionBroker` 和 `SessionMirror` 为准。
- **平台只负责投递和回传点击**。远程任务也在用户本机提醒。系统拒绝或延迟通知不能影响任务执行。

不从[未读标记](../packages/web/src/lib/unseen-sessions.ts)推断通知，原因有三：列表刷新可能跳过很短的回合；`ManagedSession.isListedRunning` 还包含活跃子代理；reducer 把取消和错误合并成了同一个 `lastRunOutcome`。原有的列表、未读和 Toast 逻辑保持不变，也不要在 `applyList`、`applyMirrorState` 里再发一次通知。

## 3. 协议与工作单元判定

在 [protocol.ts](../packages/shared/src/protocol.ts) 新增能力 `system.notifications` 和一类临时 `GlobalEvent`。只由 backend 在欢迎帧里单向声明：现有客户端处理全局事件时会忽略不认识的类型（[app.ts](../packages/web/src/stores/app.ts) 的 `global_event` 分支），所以不需要像 `interaction.ask` 那样在 hello 里双向声明，也不需要按连接区分。按[版本兼容规则](remote.md)不升协议版本，不改变既有字段、方法或事件的语义。

```ts
// 只携带展示和定位所需的最少信息。
type Target = { sessionId: string; sessionPath?: string };
type Notice =
	| (Target & { kind: "work_started"; workId: string })
	| (Target & { kind: "work_ended"; workId: string; result: "completed" | "error" | "stopped" })
	| (Target & { kind: "input_requested"; interactionId: string; inputKind: Interaction["kind"] })
	| (Target & { kind: "input_resolved"; interactionId: string })
	| ({ kind: "extension"; namespace: string; id: string } & ({ scope: "global" } | ({ scope: "session" } & Target)) &
			({ op: "show"; content: NotificationContent } | { op: "close" }));

type SystemNotificationEvent = { type: "system_notification"; eventId: string; notice: Notice };
```

- `eventId` 由 backend 在广播前生成一次，所有连接收到的值相同。`workId` 每个工作单元唯一，不能用会话 seq 代替（重载后会重置）。环境和连接身份由客户端根据当前连接补上，不信任扩展传入的目标。

### 工作单元

“任务完成”的单位是**一次请求的全部工作**，与 [D55](decisions/D55-turn-per-user-message.md) 的轮次定义一致，不是 pi 的单个 run。原因是父会话派出异步子代理后，每个子代理的结果都会经 outbox 以 `triggerTurn: true` 唤醒父会话续跑，一次请求会产生多个 `run_started` / `run_settled`。如果按 `run_settled` 通知，父会话第一段结束时子代理还在跑（误报），之后每次续跑结束还会再报一次。

- **开始**：会话从空闲（`isListedRunning` 为假）进入运行时开一个工作单元，发 `work_started`。已有打开的工作单元时，续跑或排队消息引起的新 run 不再开新单元，也不发事件，客户端不会撤销已有的结果槽。
- **结束**：
  - 某个 `run_settled` 带 `aborted: true` 时立即结束，结果为 `stopped`；
  - `outcome: "error"` 时立即结束，结果为 `error`。D55 规定出错或停止后子代理结果会被扣下（`held`），不会自动续跑，所以无需等待子代理；
  - 其余情况在 `isListedRunning` 由真变假时结束，结果为 `completed`。这一条覆盖了“父会话结束、子代理全部回来并续跑完”，以及“子代理被单独取消、没有续跑”。
- 已结束的单元之后再出现 `isListedRunning` 由真变假（例如出错后剩余子代理陆续结束），直接忽略。
- 子代理先发布终态，再在同一调用栈中将报告加入 outbox。后端在微任务中检查空闲，跨过 outbox 的 200 ms 批处理和异步启动间隙时，分别跟踪待交付的结果和正在唤醒父会话的请求，而不是按固定时长猜测完成。goal 的自动续跑在同一 run 内进行。
- **中止一律不通知**，不区分来源。除了 `sessions.abort`，goal（`goal.ts` 的 `host.abort()` / `ctx.abort()`）、删除会话、关闭时停止子代理也会中止 run，backend 无法可靠判断哪些是用户的意图。`stopped` 只用于客户端清理结果槽。goal 这类内置扩展需要提醒（例如预算耗尽）时，走第 4 节的扩展 API。原有的 `SessionRunOutcome` 和 `run_settled` 保持不变。

### 交互与回放

- 只转发交互请求和解决时的 ID 与种类，不广播完整交互、命令、计划、OAuth URL 或 TUI 内容。同一个 TUI 更新时不再提醒。
- 通知事件不写入会话历史、快照或 seq 回放缓冲区，重连也不补发旧通知。重连后用现有镜像和列表核销已过期的待办，但不据此新建提醒。旧 backend 没有声明该能力时，保留应用内提示，设置页说明自动通知需要升级 backend；测试通知仍然可用。

## 4. 扩展 API

沿用[扩展消息约定](../packages/backend/skills/argon-extension/references/extension-ui.md)：在[扩展桥](../packages/backend/src/extension-ui-bridge.ts)监听独立的 pi 事件，同时接入会话和[全局宿主](../packages/backend/src/global-extension-host.ts)。走专用的实时出口，不借用可回放的会话通知。现有 `ctx.ui.notify()`、GUI 的 `notify()` 和 `argon:ui:event` 的行为不变。

```ts
interface NotificationContent {
	title: string;
	body?: string;
	level?: "info" | "success" | "warning" | "error";
	silent?: boolean;
}

const key = { namespace: "me.build", id: "build-result" };
pi.events.emit("argon:notifications:show", {
	...key,
	title: "构建完成",
	body: "所有测试通过",
	level: "success",
});
// 用同一个 key 再次 show 即替换；撤销：
pi.events.emit("argon:notifications:close", key);
```

- `show` 必须带 namespace 和非空 title；省略 id 时由桥生成，只适合一次性提醒。`close` 必须带 id，重复关闭没有副作用。事件只表达请求，不保证送达，也不回传用户权限或系统状态。
- 宿主负责绑定 scope、会话和点击目标，拒绝扩展自选的路径、URL、脚本、系统操作或强制显示。通知按 `(环境, scope, 会话或全局, namespace, id)` 隔离，不能替换内置通知。`pi.events` 不带发送者身份，namespace 是扩展自报的路由名，不是身份认证：同一会话里两个扩展用了相同的 namespace 和 id 会互相覆盖，也不能据此授予任何权限。
- 桥和客户端都校验纯文本、枚举和长度。建议 namespace / id 各不超过 128 字符，标题不超过 120 字符，正文不超过 500 字符。无效请求直接忽略，只记录脱敏后的诊断。按 namespace 和环境总量做双重限流，关闭操作不受限流。扩展只能额外要求静音，不能绕过用户设置。

## 5. 客户端服务与系统适配

### Web 服务

在 `packages/web/src/lib/notifications/` 下拆成 `service.ts`（生命周期）、`policy.ts`（纯函数）、`preferences.ts` 和 `platform.ts`。在 [app.ts](../packages/web/src/stores/app.ts) 里随连接注册和释放监听器。只保存投递需要的短期记录，不复制会话状态。

1. 按连接代次丢弃旧的异步结果；按环境和 eventId 做有界去重。先处理关闭、解决、结束等清理动作，再过滤新的展示请求。断开连接时清理旧连接的临时记录和仍显示着的提醒。
2. 区分事件 ID 和展示键。每个会话一个结果槽，`work_started` 时撤销上一条结果。按 interactionId 跟踪并发待办，可以合并成一条展示，但解决其中一项不清空其他项。已解决、已查看或已关闭的提醒，不能被延迟到达的 show 重新打开。
3. 前台抑制按设置的“通知时机”判断（见第 6 节），默认在窗口可见且有焦点时不发系统通知，交给侧栏的未读标记和应用内 Toast。全局扩展没有目标会话，只看应用是否在前台。切换会话、focus、visibilitychange 时都要重新判断；只是成为 activeSession 不算已读。
4. 点击时：先恢复窗口，等客户端就绪，核对连接和环境，再按 sessionId（必要时用不透明的 sessionPath）复用现有的打开流程。只在此次校验中传入 `sessions.list { includeEmptyId }`，让尚未产生消息的扩展会话也能被定位，不改变普通列表。目标已删除、已换环境或无法验证时，只唤起应用并给出提示，不向当前 backend 发送旧路径。点击不代表批准。

### Desktop 与浏览器

- [desktop-bridge.ts](../packages/shared/src/desktop-bridge.ts) 增加可选的 `notifications`：`isSupported / show / close / onClick`。IPC 只传可 JSON 序列化的展示字段、受限 ID 和不透明的定位信息。[preload.ts](../packages/desktop/src/preload.ts) 和主进程两侧都要校验；主进程沿用主窗口 mainFrame 的校验，不开放通用 IPC。
- 新建 `packages/desktop/src/notifications.ts` 管理 Electron Notification，[main.ts](../packages/desktop/src/main.ts) 只负责接线。Windows 要在 ready 之前设置与 `build.appId` 一致的 AUMID。限制实例数量；替换后，旧实例的 click / close / failed 回调要先确认自己仍是当前实例。退出时清理。
- 点击通知时会调用 `focusWindow`。窗口已不存在、渲染进程崩溃或页面为空时，它会重新加载页面，其余情况只恢复窗口。因此点击目标要先暂存，等渲染进程的监听器就绪后再交付，并且只交付一次，两种情况都要覆盖。
- 纯浏览器只在安全上下文中、API 可用且用户已授权时创建通知，用 tag 替换，并保存实例以便关闭。只在用户操作时请求权限，被拒绝后给出去系统设置开启的指引。首版不做同源多标签页之间的协调：相同 tag 尽力替换，不保证跨标签页或跨设备去重。
- 没有这个桥的旧桌面壳，明确提示升级。桌面投递失败时不再改用浏览器 API，避免重复弹出。捕获平台异常和异步失败；API 可用不代表系统允许展示。测试按钮只报告请求是否发出，不说用户已经看到。

### 桌宠渠道

开启内置桌宠后，桌宠气泡作为第二个投递渠道，与系统通知共用本节的 policy、展示键和撤销逻辑；通知设置里多出“提醒方式”。设计见 [floating-surfaces.md](floating-surfaces.md#与系统通知的组合)。

## 6. 本地设置与隐私

在常规设置里增加通知组，沿用客户端本地偏好存储：校验旧值，并与默认值合并。新增的界面文案同步更新 `en.ts` 和 `zh-CN.ts`，扩展原文不翻译。

| 设置         | 默认值与约束                                                                         |
| ------------ | ------------------------------------------------------------------------------------ |
| 系统通知     | 桌面支持时开启，浏览器默认关闭；关闭后撤销仍显示着的通知                             |
| 通知时机     | 应用在后台时（窗口隐藏、最小化或失去焦点）；可改为“未查看该会话时”或“始终”           |
| 分类开关     | 任务完成、需要操作、出错、扩展主动通知，默认都开启                                   |
| 通知声音     | 默认开启；用户静音优先于扩展设置                                                     |
| 内容预览     | 默认显示会话名称，隐藏交互摘要和扩展正文；可改为“完整”或“隐藏全部”                   |
| 发送测试通知 | 用户主动触发，内容是固定的、不含敏感信息的示例；不受前台抑制影响，但仍受系统权限约束 |

会话名称来自客户端已有的列表数据，不需要为通知额外 attach 会话；没有名称时用通用文案。“完整”预览也只用简短的交互摘要和扩展纯文本，不自动取首条消息、命令参数、私有路径、凭据、完整错误或模型回复。降低预览级别时，撤销仍显示着的、含更多细节的通知。

## 7. 实施顺序与验收

每个阶段都包含对应测试，完成后再勾选。前两个阶段合起来就能交付 roadmap 里的“系统通知（任务完成、等待审批）”。

- [x] **一：平台与服务。** 接通 Desktop Bridge、浏览器适配、偏好设置的基础部分、点击路由和测试入口。不需要真实模型就能验证发送、替换、撤销、权限被拒和渲染进程重载。
- [x] **二：协议与内置触发器。** 声明能力、加实时全局事件，实现第 3 节的工作单元判定和交互转发。验证主会话、异步子代理续跑、子代理转交的审批、另一客户端停止任务或解决审批、并发交互、快速连续请求和重连。
- [x] **三：扩展 API。** 两个扩展宿主都实现 show / close 和限流。同步更新[扩展文档](../packages/backend/skills/argon-extension/references/extension-ui.md)、[类型声明](../packages/backend/skills/argon-extension/references/argon-extension.d.ts)和可运行的示例。验证没有 GUI 模块、没有 attach 也能提醒，旧端不受影响。
- [x] **四：完整设置与发布。** 补齐分类开关、预览级别、授权指引和国际化。实测后更新 [desktop.md](desktop.md)；真正完成后才从 [roadmap.md](roadmap.md) 移除对应项并写入 [history.md](history.md)。多环境同时在线仍单独跟踪。

### 验收记录

- 自动化：后端及协议、Web 服务、桌面 IPC 和通知生命周期均有回归测试。原生通知测试使用替身，不能证明系统实际展示或回传点击。
- 浏览器：在隔离的本地后端和无头 Chrome 中验证了默认关闭、设置开关，以及无 GUI 的 `/build-notice` 示例在未通过镜像打开会话时发送、替换和撤销。浏览器预授予通知权限，两次构造请求均成功；未验证系统弹窗和点击。
- 待验收：macOS、Windows、Linux 打包版，有界面浏览器的实际授权与点击，真实模型和远程 backend 的端到端流程。实测后更新 [desktop.md](desktop.md)。

### 回归清单

| 层               | 必测场景                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend / Shared | 新旧 backend 与客户端组合；同一事件只广播一次；不进入快照和回放；派出 N 个异步子代理的请求只产生一对 `work_started` / `work_ended`；子代理还在跑时父会话的一段结束不算完成；出错、停止、goal 中止、删除会话；停止与结束的竞态；扩展的非法负载和限流 |
| Web              | 应用在前台、在后台、最小化；三种通知时机；通知开关与预览级别；两次请求快速完成；并发待办部分解决；断线、重连、切环境、点击旧通知                                                                                                                    |
| Desktop          | 非主 frame 和畸形 IPC 被拒；同 ID 替换后的迟到回调；平台失败；窗口恢复与页面重载两种情况下点击都只交付一次                                                                                                                                          |
| 手工端到端       | 在 macOS、Windows、Linux 打包版和浏览器上分别记录结果：会话 A 运行时切到其他应用，触发 Ask 或审批，点击通知回到 A；隐藏窗口后让一个派出异步子代理的任务完成，确认只提醒一次；主动停止一次，确认没有误报。再用远程 backend 验证通知只在客户端弹出    |

先跑各层新增的定向测试，再执行 `npm run typecheck`、`npm test`、`npm run lint`。没实测过的平台标为待验收，原生权限和点击行为的验证不能用 mock 代替。
