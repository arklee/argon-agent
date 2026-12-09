# D48. Codemode 统一沙箱权限与审批期间计时器暂停

2026-12-10，已实施。

**背景**：Argon 目前有内置 `codemode`、VM codemode（`codex_vm` 的 `exec` / `wait`、`ptc` 的 `run_code`），后续还可能引入更多脚本编排模式。此前存在两个设计割裂：

1. `permissions.ts` 对带 `parentToolCallId` 的嵌套调用默认直接放行（仅排除显式提权的 `bash`），且 `exec` / `wait` / `run_code` 不在 `BUILTIN_AUTO_ALLOW` 中。结果是：入口工具每次都要问用户，而一旦用户点允许，脚本内的 `write` / `edit` / `apply_patch` / `read` / 非沙箱 `bash` / MCP 调用全部绕过 `evaluateToolCall` 的沙箱策略检查。
2. VM codemode 在脚本执行期间有硬超时（`120s`）与 `yield_time_ms` 倒计时。一旦嵌套调用触发工具审批或网络审批（最长 10 分钟），等待用户操作期间计时器仍继续走，超时会直接杀掉 worker 并重置 REPL 状态。

**决定**：

1. **编排入口与副作用工具解耦（单一注册表）**：
   - 在 `packages/backend/src/codemode-registry.ts` 集中登记所有内置 codemode 入口（`codemode` → `builtin:codemode`，`exec` / `wait` / `run_code` → `builtin:vm-codemode`）。
   - 后续新增内置脚本编排方言只需在此登记一行，自动联动 `tool-policy.ts` 的 `BUILTIN_AUTO_ALLOW`、`subagent/policy.ts` 的包装工具豁免以及各 VM 方言的递归自调用过滤。
   - **入口工具经 `isVerifiedBuiltin(toolName, expectedPath)` 校验来源后自动放行**；若被第三方扩展注册同名工具覆盖，则仍走用户审批。
2. **取消嵌套调用审批旁路**：
   - 移除 `permissions.ts` 中 `parentToolCallId` 的放行分支。无论直接调用还是脚本嵌套调用，一律经过 `ManagedSession.checkToolCall()` → `evaluateToolCall()`：
     - 沙箱策略内（非 `readDeny` 读、`workspace-write` 下工作区内写、普通沙箱 `bash`、内置 meta-tool）自动放行，不增加额外弹窗；
     - 越界操作（`read-only` 写盘、`workspace-write` 写工作区外或禁写区、`readDeny` 敏感路径、`bash` 提权、无沙箱环境下的 `bash`、MCP / 第三方扩展）、子代理边界与 `write` diff 预览统一生效。
3. **等待交互期间暂停 VM 计时器**：
   - `InteractionBroker.subscribeWaiting(filter, listener)` 按归属会话过滤挂起交互（主会话过滤 `!interaction.subagent`，子代理按 `subagent.id` 过滤，避免后台子代理弹窗冻结主会话 VM）。
   - 当归属当前会话有挂起交互（工具审批、网络审批、`ask` 弹窗等）时，暂停 `VmEngine` 的 `timeoutMs` 与 `yield_time_ms` 倒计时，交互全部结束后恢复。
4. **生命周期与 Windows 并发保护**：
   - `ManagedSession.abort()` 同步调用 `VmEngine.abortActive()`，确保用户点停止时能终止已 yield 在后台运行的 cell。
   - `WindowsAclHost.exec()` 按 `sessionId` 串行排队，避免同会话内并发 `bash`（如 `codex_vm` 并行调用）与 `AclSandbox` / `TMP` 环境变量竞态。
5. **边界声明**：`node:vm` 与 `worker_threads` **不是** OS 级安全隔离边界；真正的安全边界由 `evaluateToolCall`（进程内工具策略）与 `argon-sandbox`（Seatbelt / bwrap / Windows ACL + 代理）共同承担。
