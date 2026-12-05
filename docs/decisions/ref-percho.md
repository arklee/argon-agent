# 参考：percho 的踩坑记录

以下内容来自 percho 的 `docs/sdk.md` / `architecture.md`，基于 pi 1.5.1。对 Argon 的影响已在第一版中处理或记入 TODO。

- `AgentSession.dispose()` 不会发出 `session_shutdown`，导致 MCP 的 stdio 子进程残留。Argon 的处理：使用 `AgentSessionRuntime.dispose()`。
- `agent_end` 之后仍可能自动重试、压缩或续跑。判断一轮真正结束要以 `agent_settled` 为准。
- 会话数据并不只有一份事实源，需要区分：JSONL 会话树、模型实际看到的上下文（可能已压缩）、UI 投影。不能用模型上下文重建 UI 历史。
- `isIdle` / `isStreaming` / `pendingMessageCount` 不足以证明会话"真正空闲"。percho 为此通过补丁加了 `tryAcquireIdleLease()`。Argon 以后做后台维护（自动卸载、reload）时会遇到同样的问题。
- percho 的其他补丁：`retryLastFailedTurn`、可选的压缩策略、请求前暂停。它们说明这几项能力 SDK 原生不提供。

其他社区 GUI 方案也可以参考：pi-desktop（tanRdev / FaqFirebase，其中有的走 RPC）、piCode（RPC）、pi-gui（SDK）、Pilot（SDK）。
