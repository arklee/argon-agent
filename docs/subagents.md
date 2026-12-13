# 子代理（后台运行版）

设计依据见 [D47](decisions/D47-async-subagents.md)。本文是实现规格：协议、状态、持久化、送回、工具、UI。D33 的同步实现（`subagent` 工具、`tasks` 批量、文字摘要继承）整体替换；旧会话里的 `subagent` 工具卡片只读展示，不再产生。

## 1. 概念

- **子代理记录（`SubagentRecord`）**：父会话里一次委派的全部状态。属于父会话，随父会话的当前分支变化。
- **轮（round）**：一次运行。续跑（`steer_subagent` 对已结束的子代理、`resume`、`@handle` 续聊）开新的一轮，`round` 加 1，同一个子会话接着跑。
- **id 与称呼（handle）**：`id` 是父会话内唯一的短 id（6 位 base36）；`handle` 是给人和模型看的称呼：调用时给了 `name` 就用它，否则按类型编号（`explore`、`explore-2`，类型名小写）。所有工具、方法、`@` 提及都接受两者之一。
- **前台 / 后台**：前台运行阻塞 `Agent` 工具调用，结果作为工具结果返回；后台运行立即返回，结果经发件箱送回。前台可以转后台（单向）。

## 2. 协议

全部是新增，用能力 `"subagents.async"` 标识，不升 `PROTOCOL_VERSION`。backend 不再声明 `"subagents.steer"`（子会话的输入改走 `subagents.steer` 方法）。类型定义在 `shared/src/transcript.ts` 与 `protocol.ts`，以代码为准，这里只列要点。

**状态**：`SessionState.subagents?: SubagentRecord[]`，当前分支上的记录，按创建顺序。

**事件**：`{ type: "subagent_changed"; subagent: SubagentRecord }`，按 `id` 整条替换或追加。记录不会单独删除；分支切换、重载走 `reset`。运行中的 `activity` / 用量变化由 backend 节流（约 500ms 一次）。

**方法**（`sessionId` 都是父会话）：

| 方法                                                           | 作用                                                                                                                                                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagents.steer { sessionId, target, text, clientMessageId }` | 与 `steer_subagent` 同语义：运行中插话、排队中暂存、已结束续跑一轮。返回 `disposition: "steered" \| "queued" \| "resumed"`。按 `clientMessageId` 幂等                                   |
| `subagents.stop { sessionId, target? }`                        | 停止一个；不给 `target` 停止全部活动的子代理。返回 `stopped` 数量                                                                                                                       |
| `subagents.background { sessionId, target? }`                  | 把前台运行转到后台；不给 `target` 转全部                                                                                                                                                |
| `subagents.deliver { sessionId }`                              | 把暂存（held）的结果送给模型并开一轮。父会话运行中时拒绝（conflict）                                                                                                                    |
| `subagents.mention`（已有，语义改）                            | `@类型 文本` 由用户直接启动一个后台子代理（不经模型）；`@handle 文本` 等同 `subagents.steer`。`@main` 仍由前端处理。返回 `disposition: "started" \| "steered" \| "queued" \| "resumed"` |

**审批**：`InteractionBase.subagent?: { id; handle }`，子代理发起的交互带上它，前端据此标注来源。子代理有待决交互时，记录的 `waitingApproval` 为 true。

**设置**：`SubagentSettings` 增加 `maxConcurrent`（后台池上限，默认 8）、`inheritContext`（`"model"` 默认 / `"always"` / `"never"`）。

**对话记录**：

- `Agent` 工具调用的 `ToolDisplay` 为 `{ kind: "agent"; subagentId; agent; description }`，卡片从 `state.subagents` 按 id 取实时数据。
- 送回给模型的通知、用户经 `@` 启动的记录，投影为 `notice` 项，`variant: "subagent"`，带 `subagent: { event: "started" | "results"; subagentIds; held? }`。
- 旧的 `kind: "subagent"` 只出现在旧会话里。

## 3. 状态与持久化

backend 是唯一来源：`SubagentManager`（每个父会话一个）持有活动的执行，每次关键状态变化发 `subagent_changed`，并在下面这些时机把整条记录写成父会话的 custom entry（`customType: "argon.subagent"`，`data: { record, result? }`）：

- 受理（queued）、开始（running）、每轮结束（completed / failed / stopped）；
- 送回状态变化（pending → delivered / held / read）。

活动中的 `activity`、用量只发事件，不落盘。

**重建**：打开会话或分支切换时，沿当前分支折叠 `argon.subagent` 条目，每个 id 取最后一条。若 manager 里没有它的活动执行，`queued` / `running` 一律改成 `interrupted`（不自动恢复，可以用 steer 续跑）。`delivery: "held"` 的结果重新排进下一轮（见第 4 节）。

**完整结果**：最终报告全文写在该轮结束的条目的 `result` 里，`get_subagent_result` 从这里读；状态里只放 `resultPreview`（前 300 字符）。子会话的对话记录照旧存在 `sessions-subagents/` 下。

**会话生命周期**：

- 有活动子代理的父会话不卸载（即使没有客户端）。
- 父会话被删除或 backend 退出时停止它的全部子代理。
- 会话列表的"运行中"标记同时看父会话和它的活动子代理。

## 4. 送回（发件箱）

每个父会话一个发件箱，参照 pi-subagents 的 `CompletionOutbox`：

- 子代理一轮结束且是后台运行：记录 `delivery: "pending"`，放进发件箱。
- **父会话运行中**：在下一个 `turn_end` 把发件箱里的全部合成一条 custom message（`customType: "argon.subagent_notice"`），`deliverAs: "steer"`。
- **父会话空闲**：等 200ms 合并同时完成的，再 `triggerTurn: true` 发送。
- **父会话最后一次运行被用户中断或出错**（`lastRunOutcome` 不是正常结束）：不开新的一轮，改为 `deliverAs: "nextTurn"`，记录改成 `delivery: "held"`。前端显示"有 N 个子代理结果待处理"，并给出 `subagents.deliver` 按钮；用户发下一条消息时它们自然进入上下文，随后改为 `delivered`。
- 发送前已被 `get_subagent_result` 读过的，从发件箱撤掉并标为 `read`。
- 前台运行的结果直接作为工具结果返回，标为 `inline`，不进发件箱。

**通知格式**：系统口吻的头，加上引用的报告，归属分开。

```
<subagent_notification>
The following subagents finished. This notice is written by Argon; each <report> is the subagent's own final answer.
<agent id="k3f9a1" handle="explore" type="Explore" status="completed" round="1" duration_ms="48211" tokens="31204" tool_uses="17">
<changed_files>src/a.ts (+12/-3)</changed_files>
<commands run="4" failed="0"/>
<report>…子代理的最终报告，超过上限（默认 8000 字符）截断，并注明用 get_subagent_result 取全文…</report>
</agent>
</subagent_notification>
```

## 5. 给模型的工具

内置扩展 `builtin:subagent`，可替换：已有扩展注册了同名工具（例如 pi-subagents）时，内置的这一套整组不注册。子代理拿不到这组工具（不嵌套）。

- **`Agent`**：`prompt`、`description`（3–5 个词）、`subagent_type`（不区分大小写，默认 `general-purpose`）、`name`、`model`、`thinking`、`max_turns`、`run_in_background`（默认 true）、`resume`（id 或 handle；等同对已结束的子代理 steer）、`inherit_context`。
  - 后台：立即返回 `Launched <handle> (id …) in the background. You will be notified when it finishes — do not poll, and never guess its result.`
  - 前台：阻塞到这一轮结束，返回报告和事实；父会话的这次工具调用被中止时，前台子代理一起停止。
- **`get_subagent_result`**：`agent_id`、`wait?`（等到这一轮结束）、`verbose?`（附上子会话里的工具调用摘要）。返回状态和完整报告，并把该轮标为 `read`。
- **`steer_subagent`**：`agent_id`、`message`。语义同 `subagents.steer`，返回实际动作。
- **`stop_subagent`**：`agent_id`。停止当前这一轮，已经写入的文件不回滚，可以再续跑。

工具描述沿用 pi-subagents / Claude Code 的结构，加上 D47 第 12 条的指引（关键路径与旁支、写入集不重叠、不轮询、不编造结果、核实改动、子代理的结果用户看不到）。

## 6. 运行

**并发**：后台池每个父会话 `maxConcurrent` 个，满了排队（`queued`），有空位按受理顺序启动；续跑一轮也占后台名额。前台不占名额。

**轮次上限**：`max_turns`（调用参数 > agent 定义 > 默认 60）。到达上限时插一条消息要求收尾，再给 3 轮宽限，超出才停止，状态记为 `completed`，并在事实里注明"因轮次上限停止"。

**插话**：

- 运行中：`session.steer`。
- 排队中：存进记录（不落盘），启动后作为第一条 steer 发出。
- 已结束：在同一个子会话里开新的一轮，按并发规则排队。
- 状态为 `interrupted`（backend 重启前在跑）：重新打开子会话再续。

**审批**：子代理的审批经父会话的 `InteractionBroker`（沿用现有路径），并附上 `subagent: { id, handle }`。权限模式不能超过父会话；agent 定义的 `tools` / `deny` 在 `tool_call` 时拦截。

**子代理守则**（追加在角色提示词之后）：沿用现有的 `buildSubagentCore` / `describeBoundaries` / `REPORT_GUIDE`，并补充：权限范围已固定，被拒的操作不要换个说法重试，在报告里说明；仓库里可能还有别人在改；不要再派子代理。

## 7. 继承上下文（分叉）

是否继承：`settings.inheritContext` 为 `always` / `never` 时以它为准；为 `model` 时，调用参数 > agent 定义的 `inherit_context` > 不继承。

**新开**（不继承）：与现在一致，角色提示词和守则加进系统提示词，按 agent 定义过滤工具、扩展、MCP、技能，不应用用户预设。

**分叉**：目标是子代理的第一个请求命中父会话的 prompt cache，所以请求开头（系统提示词、工具定义、已有消息）必须与父会话一字不差。

- 子会话由父会话当前分支上**已完成**的轮次复制而来，截到发起这次 `Agent` 调用的那条助手消息之前。正在进行的那一轮不复制。
- 沿用父会话的模型、思考档位、预设、扩展和 MCP 配置，不追加系统提示词，不过滤工具。
- 子会话发请求时用父会话的 provider 会话 id（`agent.sessionId`）：OpenAI 按它定 `prompt_cache_key` 和会话亲和，用子会话自己的 id 会落到别的缓存分片。
- 角色提示词、子代理守则和任务合成分叉后的第一条用户消息。
- 角色的 `tools` / `deny` 和"不嵌套"都在 `tool_call` 时拦截。
- 分叉时传了 `model` / `thinking` 直接报错，提示改用新开上下文；agent 定义里的模型、思考档位、扩展开关忽略，并在结果里注明。
- 测试：同一预设下，父会话与分叉子会话的 provider 请求里的系统提示词和工具定义相等（用 `before_provider_request` 截获比对）。冒烟时看子代理首个请求的 `cacheRead`。

## 8. UI

[UI5](gui-plugin-protocol.md#8-ui5子代理数据源) 让内置和外部来源复用运行条、侧栏和主区详情。以下说明内置来源。

- **`Agent` 工具卡片**：显示类型徽标、描述、状态、当前活动、用量与耗时，点开在侧栏查看子会话；前台运行中显示"转到后台"按钮。
- **通知项**：`notice` 的 `subagent` 变体，一行：汇总（"2 个子代理已完成"）后面跟每个子代理的 chip（状态图标 + 称呼），点 chip 在侧栏打开它；报告预览放在 chip 的悬停提示里。
- **输入框上方的运行条**：只有一行，不列出子代理：计数（只有一个时显示它的称呼和描述）、等待审批数、"查看"（一个时直接在侧栏打开它，多个时打开侧栏的子代理页）、停止。有 held 结果时多一行"N 个结果待处理"和"交给 agent 处理"按钮（`subagents.deliver`）。完整列表只在侧栏。
- **子会话详情**：展示只读历史，工作会话保持为父会话。插话、排队和已结束续聊走父会话的 `subagents.steer`，草稿按父会话和代理 id 保存。展开后可返回之前的页面，缩回时侧栏显示当前详情。关闭详情不停止任务或代答审批。
- **旧版同步子代理**：已结束的记录只读。旧 backend 上已核对父子关系且仍在运行的子会话支持停止，声明旧 `subagents.steer` 能力时还可插话。新版 backend 上的旧历史不会被计入运行中的任务。
- **审批卡**：来自子代理的显示它的称呼和颜色徽标。宿主将回答发往持有交互的会话，兼容旧版子会话自己的扩展弹窗。TUI 控件也由持有交互的 broker 将动作送回创建控件的运行时。
- **右侧面板"子代理"页**：读 `state.subagents`，列出全部子代理并可打开详情。两种模式：没选中时是分组列表（运行中 / 已结束）；选中后顶部是 tab 条（最左是"全部 N"，回到列表；每个 tab 是状态图标 + 称呼，运行中的在前，放不下横向滚动），下面是详情：表头写类型和描述（不再重复称呼和状态），带展开到主视图和停止按钮，再下面是对话记录和输入框。子代理展开到主视图时，主视图标题下面显示同一套 tab 条（兄弟子代理，点击直接在主视图切换，"全部"打开侧栏子代理页），侧栏子代理页照常显示列表并高亮当前这个；侧栏和输入框的扩展判断按父会话来（子代理自己不加载子代理扩展）。
- **设置页**：增加后台并发上限、继承上下文的方式。
- **`@` 提及**：补全运行中、可续跑的称呼和可启动的类型。
