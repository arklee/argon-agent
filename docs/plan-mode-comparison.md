# Plan Mode 调研

**状态**：调研（2026-12-10），为重写 `builtin:plan-mode` 做准备。结论确定后写成决策。

**资料**：Codex、OpenCode、oh-my-pi、DeepSeek Harness 读的是本机源码（`~/Code/<repo>`，2026-12 上旬的提交）；Claude Code、Gemini CLI 读的是官方文档；Cursor 只看到了搜索摘要，可信度低。

## 1. 各家做法

### Codex（`codex-rs`）

- **形态**：一种"协作模式"（`ModeKind::Plan`），与 Default 并列，用户在 TUI 里切换。模式本身就是一段 developer instructions（`collaboration-mode-templates/templates/plan.md`），外加默认思考档位 medium。
- **只读怎么保证**：几乎全靠提示词。提示词把"变更"定义为"改动仓库里受版本管理的状态"：允许跑会写缓存或构建产物的测试和构建，禁止格式化、codegen、打补丁。代码层面只拦了 `update_plan`（报错提示它是 TODO 工具，不是 Plan Mode）。沙箱和审批策略照旧，不因 Plan 改变。
- **计划怎么交出**：不用工具。模型在回复里输出 `<proposed_plan>…</proposed_plan>`，客户端在流式输出时解析并特殊渲染。修改计划时必须输出完整的新块。提示词要求不要问"要开始吗"。
- **提问**：`request_user_input` 只在 Plan 模式下阻塞等待，并且只给根线程用。提示词把未知分成两类：能查到的事实先查，偏好和取舍早问，给 2–4 个选项和推荐项。
- **批准**：弹窗三项："实施"（切回 Default 并发 "Implement the plan."）、"清空上下文后实施"（把计划写进 `approved-plan.md`，在新线程里发"读这个文件并实施"；读不到时把计划分块塞进上下文）、"留在 Plan 继续改"。
- **子代理**：自动触发的轮次（例如子代理结果送回）不能在 Plan 模式下开始，也不能切换模式；送回的结果推迟到下一轮。

### Claude Code

- **形态**：权限模式之一，Shift+Tab 在 default → acceptEdits → plan 之间轮换；`/plan` 前缀、`--permission-mode plan`、`defaultMode: plan` 都能进入。模型也能用 `EnterPlanMode` 工具进入。
- **只读怎么保证**：现在由权限层强制。编辑在批准前一律拦截，即使有匹配的 allow 规则（2.1.136 修过一次绕过）。shell：可用 auto 模式时由分类器判断，否则只读集合之外的命令要询问。早期版本主要靠提示词。
- **计划文件**：`~/.claude/plans/<名字>.md`（可用 `plansDirectory` 配置），是唯一允许编辑的文件。`ExitPlanMode` 不带参数，从磁盘读计划文件并弹出审批。
- **流程**：Plan 模式的提示词分四个阶段（理解 → 设计 → 审查 → 写出最终计划），在理解和设计阶段建议并行启动 Explore / Plan 子代理。内置的 Plan 子代理就是在这里使用的。
- **批准**：用 auto 模式实施（或自动接受编辑）、手动批准每次编辑、不批准并继续改（反馈作为工具结果返回）；可选"批准并清空上下文"。Ctrl+G 用编辑器打开计划，改完再批准。

### Gemini CLI

- **形态**：审批模式之一（Default → Auto-Edit → Plan），还有 `/plan [目标]`、`--approval-mode=plan`、可设为默认，模型可调用 `enter_plan_mode`。
- **只读怎么保证**：策略引擎里一份内置的 `plan.toml`，按工具白名单放行：读文件、列目录、glob、grep、网页搜索、`ask_user`、两个内置只读子代理、带 `readOnlyHint` 的 MCP 工具（默认仍要确认）。**shell 不在白名单里**，用户可以写策略按命令放行（例如 `git status`，`modes = ["plan"]`）。
- **计划文件**：只允许在计划目录（默认 `~/.gemini/tmp/<project>/<session>/plans/`）里写 `.md`。用户可以在外部编辑器里改，CLI 会检测到变化。
- **批准**：自动接受编辑 / 手动接受编辑 / 输入反馈继续改。
- **模型**：可以自动路由，规划用强推理模型，批准后实施换成快模型。
- **子代理**：其他自定义子代理要有 `modes = ["plan"]` 的策略规则才能用。

### OpenCode

- **形态**：不是模式，而是一个 primary agent，名叫 Plan，与 Build 并列，用 Tab 切换。没有"提交计划"工具，也没有审批关口：提示词让模型在对话里讨论计划；要实施，用户自己切回 Build。
- **只读怎么保证**：agent 权限：`edit` 一律 deny，只有 `~/.opencode/plan/` 例外。拦截后把报错改写成"Plan 模式下只能写计划目录"。shell 走正常审批；"不要让子代理去改"只写在提示词里。
- **提示词**：agent 同时有 `selected` 和 `unselected` 两段说明。切走以后注入"你已经不在 Plan 模式，之前的限制失效"，避免模型继续守着旧限制。最近修过一个 bug：每次压缩后都重新注入提醒，导致会话一直循环。

### oh-my-pi（Argon 现有扩展的来源）

- **形态**：默认启用的模式，可以设成每次新会话默认进入。有一个 `plan` 模型角色：进入时切到规划模型，退出时换回；流式输出中则推迟到本轮结束。
- **只读怎么保证**：写工具在落盘前检查，只允许写会话自己的 `local://` 沙箱目录；改名和删除一律拒绝。shell 不拦，靠提示词。Plan 模式下禁用子代理的隔离工作区和 eval 工具，子代理使用专门的只读提示词（`plan-mode-subagent.md`），要求最后列出关键文件。
- **计划文件**：模型自己选 slug，写 `local://<slug>-plan.md`，用编辑工具增量更新，提示词要求边查边写，不要全部攒到最后。批准后文件不改名，之后的子代理能拿到这份计划作为参考，压缩时保留对它的读取结果。
- **批准**：`propose <slug>` 工具。选项：批准并执行（只带计划，重新开始）、批准并压缩上下文（把规划过程蒸馏后接着做）、批准并保留上下文、继续修改。可选把批准的计划自动保存到 `.omp/plans/`。

### DeepSeek Harness

- **形态**：每个 agent 一份协作状态，记在会话日志里（`plan/mode` 事件），恢复和分叉时从日志重建。
- **只读怎么保证**：**明确不管**：源码注释写明，沙箱和审批策略各自独立执行限制，不读写 Plan 状态。Plan 模式只负责一段提示词和 `exit_plan_mode`。
- **缓存稳定**：`exit_plan_mode` 在第一次进入 Plan 后一直留在工具列表里（不在 Plan 时调用会被拒绝），这样切换模式只改变提示词里的一节，工具列表不变。状态变化在步骤边界生效。
- **批准**：通过"向用户提问"通道给出"批准 / 继续规划"，反馈作为工具结果返回。

### Cursor（未核实）

Shift+Tab 切到 Plan，先调研、提问，生成一份可编辑的计划（虚拟文件，可另存进仓库），点 Build 开始实施。论坛反映过计划和 todo 不同步、Build 后仍沿用规划模型等问题。

## 2. 关键设计点对比

| 维度         | 主要做法                                                                         | 代表                                                |
| ------------ | -------------------------------------------------------------------------------- | --------------------------------------------------- |
| 模式归属     | 权限 / 审批模式之一                                                              | Claude Code、Gemini CLI                             |
|              | 独立的协作模式（提示词 + 设置）                                                  | Codex、DeepSeek Harness                             |
|              | 一个 primary agent                                                               | OpenCode                                            |
| 只读执行     | 权限 / 策略层强制，shell 默认不放行或要询问                                      | Gemini CLI、Claude Code（现在）                     |
|              | 只拦写文件工具，shell 靠提示词                                                   | oh-my-pi、OpenCode                                  |
|              | 只靠提示词，沙箱照旧                                                             | Codex、DeepSeek Harness                             |
| 计划载体     | 磁盘上的 Markdown 文件，模型增量编辑，用户可在编辑器里改                         | Claude Code、Gemini CLI、oh-my-pi、OpenCode         |
|              | 回复里的标记块 / 工具参数                                                        | Codex、Argon 现状（`propose_plan`）                 |
| 退出 / 审批  | 专门的工具，审批结果作为工具结果返回                                             | Claude Code、Gemini CLI、oh-my-pi、DeepSeek Harness |
|              | 客户端解析输出后弹窗                                                             | Codex                                               |
|              | 没有审批，用户手动切换                                                           | OpenCode                                            |
| 批准选项     | 继续当前上下文 / 清空上下文 / （压缩上下文）/ 继续修改；有的还按编辑审批方式细分 | 各家大同小异                                        |
| 子代理       | 只放行只读子代理（Explore / Plan 类），并给专门的只读提示词                      | Claude Code、Gemini CLI、oh-my-pi                   |
|              | 自动轮次不在 Plan 模式里开始                                                     | Codex                                               |
| 模型切换     | 规划和实施用不同模型                                                             | oh-my-pi、Gemini CLI                                |
| 模型主动进入 | `enter_plan_mode` / `EnterPlanMode`                                              | Claude Code、Gemini CLI                             |

## 3. 对 Argon 的启示

Argon 现在已有的条件：

- `PermissionMode = "read-only" | "workspace-write" | "full-access"`（`shared/protocol.ts`），沙箱也有 `read-only` 档；
- 子代理的权限不会超过父会话（`subagentPermissionMode`），角色也可以有 `tools` / `deny` 边界；
- 工具策略集中在 `tool-policy.ts` 的 `evaluateToolCall`。

现有 `plan-mode.ts` 的问题，对照上面就很清楚了：自己写了一套 bash 白名单，和沙箱、权限层重复；只拦了几个写文件工具，漏掉 `Agent`、MCP 和 codemode；计划只是工具参数，不是文件，用户没法在编辑器里改，压缩以后也容易丢。

几条可以直接借鉴的做法：

1. **执行交给权限层，不在扩展里另判断**（Gemini CLI、Claude Code、DeepSeek Harness）。Plan 打开时，把有效权限压到 `read-only`，并把升级请求从"询问"改成"拒绝"；唯一的例外是计划目录可写。这样 shell 自动走只读沙箱，子代理因为不能超过父会话也自动只读，MCP 和 codemode 都经过同一个 `evaluateToolCall`。
2. **计划写成文件**（Claude Code、Gemini CLI、oh-my-pi）。放在 `$ARGON_HOME` 下按会话分目录（backend 一侧的路径，符合"backend 一律视为远程"）。模型用 edit/write 增量维护；前端通过现有的编辑器面板（D42）查看和修改；退出工具从文件读取计划。压缩时保留计划，"清空上下文后实施"时只把文件路径或内容带过去。
3. **退出工具 + 审批卡片，反馈作为工具结果返回**（几乎所有家）。选项：继续当前上下文 / 清空上下文 / 继续修改（附反馈）。可以考虑加"压缩后实施"（oh-my-pi）。
4. **规划阶段使用 Explore / Plan 子代理**（Claude Code、oh-my-pi）。提示词建议并行调研；Plan 模式下只放行只读角色。
5. **工具列表保持稳定**（DeepSeek Harness）。退出工具在会话里第一次进入 Plan 后就一直保留，模式切换只改提示词里的一节，不让 prompt cache 失效。这和 D47 对缓存的要求一致。
6. **提示词**：采用 Codex 的"两类未知"和"决策完备"标准，用 `ask` 提出带推荐项的选择题；不要问"要开始吗"。切出 Plan 时注入一句"限制已解除"（OpenCode）。
7. **后台子代理的结果在 Plan 模式下不自动开新的一轮**（Codex）。可以复用 D47 第 4 条的 `nextTurn` 投递方式。
8. **以后再说**：规划 / 实施用不同模型（可以复用 D49 的模型设置）、模型主动进入 Plan、设为新会话默认模式。
