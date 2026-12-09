# Plan Mode

决策见 [D50](decisions/D50-plan-mode.md)，各家做法调研见 [plan-mode-comparison.md](plan-mode-comparison.md)。

## 可用性

- 全局设置 `ArgonSettings.planMode.enabled`，默认 `true`。
- **只在会话创建时读一次**：新建会话（不包括打开已有会话，也不包括子代理会话）时写一条 custom entry `argon.plan_mode_available { available: boolean }`。打开会话时：有这条记录就按记录；没有（旧会话）就按当时的设置，不回写。
- 子代理会话（包括分叉的）自己没有 Plan Mode：`SessionState.planMode` 不出现，`sessions.setPlanMode` 被拒绝，`/plan` 不可用。分叉子代理为了和父会话的请求前缀一字不差（D47 第 8 条），在父会话可用时照样注册 `exit_plan_mode`，但调用一律被拒绝。
- 不可用的会话：不注册 `exit_plan_mode` 和 `/plan`，`SessionState.planMode` 不出现，策略层不做 Plan 判断。

## 状态

- `SessionState.planMode = { active, planPath }`，只在可用时出现；变化时发 `plan_mode_changed`。
- 开关记录沿用旧扩展的 custom entry `argon.plan_mode { active: boolean }`，从当前分支（`getBranch()`）取最后一条；`session_start` 和切换分支时重新读取。
- 计划文件：`$ARGON_HOME/plans/<sessionId>.md`，进入 Plan 时不预先创建。
- 入口：`sessions.setPlanMode { active }`、`/plan`（切换）、输入框旁边的开关。

## 执行（`tool-policy.ts`）

Plan 打开时（本会话打开，或者子代理的父会话打开）：

1. `effectivePermissionMode()` 返回 `read-only`：bash 在只读沙箱里跑，子代理的权限上限随之降低。父会话传给子代理的 `getParentPermissionMode` 也要用这个有效值。
2. `evaluateToolCall` 新增参数 `planMode?: { planPath: string }`，在子代理边界检查之后、其他所有规则之前判断：

| 工具                                                                     | Plan 期间                                                                                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `read` / `grep` / `find` / `ls`、只读浏览器调用                          | 照常                                                                                                              |
| `write` / `edit` / `codex_imagegen`                                      | 所有目标都等于计划文件（按规范化路径比较）才放行，否则拒绝                                                        |
| `apply_patch`                                                            | 只允许更新或新建计划文件；删除、移动、改其他文件一律拒绝                                                          |
| `bash`                                                                   | 平台不支持沙箱：每次询问（`unsandboxed`，不提供会话授权和规则建议）；请求升级：拒绝；其他：放行（在只读沙箱里跑） |
| `ask`、`Agent`、`get_subagent_result`、`steer_subagent`、`stop_subagent` | 放行                                                                                                              |
| `exit_plan_mode`                                                         | 顶层会话放行；子代理里拒绝                                                                                        |
| `update_plan`                                                            | 拒绝（"Plan 期间把计划写进计划文件"）                                                                             |
| 其他（MCP、第三方扩展、有副作用的浏览器调用）                            | 每次询问，不提供会话授权和规则建议                                                                                |

Plan 期间不看 `full-access`、会话授权（`sessionWritableRoots`、`sessionEscalationMode`、`sessionAllowedTools`）和已保存的规则。拒绝的理由要写清楚，例如："Plan Mode: the working tree is read-only. Only the plan file <path> can be written."

codemode 的嵌套调用本来就逐个走 `evaluateToolCall`（D48），不用单独处理。

另外，`$ARGON_HOME/plans/` 从 `SandboxPolicy.readDeny` 中豁免（所有会话都能读，`clear context` 之后的新会话也能读到旧计划）。写入仍然只能按上表进行。

## `exit_plan_mode`

- 参数：`{ title?: string }`。
- 不在 Plan 期间调用：报错 "Not in Plan Mode."。计划文件不存在或为空：报错，提示先写入 `<planPath>`。
- 否则通过 `InteractionBroker` 发起 `plan_approval { toolCallId, title?, plan, planPath }`，按回答处理：
  - `implement`：关闭 Plan，工具结果为 "The user approved the plan. Plan Mode is off; implement it now."，模型在同一轮里接着做；
  - `implement_fresh`：关闭 Plan；照旧逻辑（`startFreshWithPlan`）新建会话，复制模型、思考档位、权限模式，并调用 `host.announce`。新会话第一条消息带上计划全文和 `planPath`。本会话的工具结果告诉模型"实施在新会话里进行，这里简短回复一句后停止"；
  - `revise` 或取消：保持 Plan，工具结果带上反馈："The user wants changes: <feedback>. Stay in Plan Mode, update the plan file, then call exit_plan_mode again."。

## 提示词注入

不改系统提示词，也不用 `before_agent_start`。通过 pi 的隐藏 custom message 注入（`display: false`）：正在运行时用 `steer`，空闲时用 `nextTurn`。

- 打开 Plan：注入下面的规则（`<planPath>` 替换成实际路径）。
- 关闭 Plan：注入 "Plan Mode is off. The earlier read-only restrictions no longer apply."。
- 压缩后，如果 Plan 还开着，补注入一次规则。只在压缩后补一次，不要每轮都注入。

规则原文：

```
<plan_mode>
Plan Mode is on. The user wants a plan before any change is made.

- The working tree and system are read-only for you. Edits, writes and mutating commands are blocked by the harness; do not try to work around this. The one writable file is the plan file: <planPath>.
- Explore first. Answer discoverable facts (where code lives, how it behaves, configs, signatures) yourself with read-only tools. For broad searches, run Explore or Plan subagents in parallel.
- Ask only about preferences and tradeoffs that exploration cannot settle. Use the ask tool with 2-4 concrete options and a recommended default. If a question stays unanswered, take the default and record it as an assumption.
- Write the plan into the plan file as you learn, and keep it current with edits rather than writing everything at the end.
- The plan must be decision-complete: an engineer who has not seen this conversation can implement it without making design decisions. Keep it concise: summary, key changes (grouped by behavior, naming files only where needed), tests, assumptions.
- When the plan is complete, call exit_plan_mode. Do not ask "should I proceed?" in prose; the approval happens through exit_plan_mode. If the user asks for changes, update the plan file and call exit_plan_mode again.
- If the user asks you to implement while Plan Mode is on, treat it as a request to plan the implementation.
- If your tools run through a code runtime (codemode, exec, run_code), call exit_plan_mode, ask, subagents and file tools from your script through the SDK bindings; the same rules apply there.
</plan_mode>
```

## 移除

- `builtin:plan-mode` 扩展：从 `BUILTIN_EXTENSION_NAMES`、`DEFAULT_DISABLED_BUILTINS`、扩展页中移除。扩展策略里残留的 `builtin:plan-mode` 条目直接忽略。
- 预设 feature `plan-mode`：从 `MODEL_FEATURES` 和内置预设的 `features` 中移除；用户配置里残留的 `features["plan-mode"]` 忽略。
- 旧的 bash 白名单（`isReadOnlyPlanCommand`）、`propose_plan`、`argon:ui:serve` / `argon:ui:state` 的 `builtin:plan-mode` 命名空间。
- 前端：审批改由 `InteractionCard` 渲染 `plan_approval`，开关插槽改为按能力 `planMode` 显示，读 `SessionState.planMode`；全局开关在 设置 → 预设 的 "Plan Mode" 组里。Profile / 引导里的 `plan-mode` 功能行保留给旧 backend 用（新 backend 不再列出这个 feature，该行自动隐藏）。
