# D56. 无人查看的空闲会话由 backend 定时卸载

2026-12-12，已实施。补充 CLAUDE.md 边界 6（agent 生命周期独立于客户端）。

**背景**：前端的 `SessionRetention`（`packages/web/src/lib/session-retention.ts`）只保留最近 10 个空闲后台会话的订阅（估算上限 128 MiB），超出的只 `sessions.detach`。backend 这边 `SessionRegistry` 从不卸载顶层会话：每打开一个会话，pi runtime、MCP 子进程和完整历史就一直留到进程退出。长时间运行的 backend（桌面常驻、远程 daemon）内存和子进程数只增不减。此前只有用完的子代理会在最后一个客户端离开时卸载（D47）。

**决定**：

1. **条件**：顶层（非只读）会话同时满足以下各项，持续 `idleUnloadMs`（默认 5 分钟，`ARGON_SESSION_IDLE_UNLOAD_MS`，0 关闭）后由 backend 卸载：没有客户端订阅；不在运行、流式输出、压缩、重载扩展或提示词预检中，也没有进行中的信任刷新；没有待决交互；steer / follow-up 队列为空；不在重试；没有运行中或排队的子代理；已有会话文件。
2. **走正常卸载路径**：调用 `registry.unload(sessionId)`（非强制），让 `runtime.dispose()` 发出 `session_shutdown`，MCP 等扩展据此关闭子进程；随后广播 `session_unloaded`。
3. **计时**：会话变得符合条件时开始计时（最后一个客户端离开，或某个事件让它重新符合条件）；客户端重新订阅、或事件让它不再符合条件时取消。已在计时的会话不因无关事件重新计时。到点时再检查一遍，仍符合才卸载；正在管理包或重载扩展时顺延。
4. **不改协议**：客户端已经能处理 `session_unloaded`：`SessionMirror` 把它标记为已卸载，下次激活时按 `sessionPath` 重新 `sessions.open`；`attach(sessionId, sessionPath)` 遇到 not_found 也会退回 `sessions.open`。会话 id 来自会话文件，重开后不变。
5. **扩展宿主**：前端 `SessionRetention` 一直订阅着为扩展提供设置页或客户端模块的会话，所以有客户端连接时它们永远不符合条件；所有客户端都断开后它们也会被卸载，重连时按路径重开。

**理由**：只有 backend 知道会话是否真的空闲（客户端看到的是可能过时的镜像），而且只有它持有 pi runtime 和子进程。以“没有客户端 + 空闲 + 宽限期”为条件，不会打断任何正在进行的工作（边界 6），用户回到会话时只多一次从文件加载。

**考虑过的方案**：

- _前端 detach 时请求 `sessions.unload`_：多个客户端（桌面 + 浏览器、远程）各自的判断不一致；客户端崩溃或断网时不会发请求；而 backend 本来就能自己判断。
- _按 LRU 数量上限卸载_：数量和资源占用关系不大（一个会话可能带十几个 MCP 子进程），而且仍要定义“空闲”；时间条件更简单，也不会因为打开一个新会话而卸掉刚离开的会话。
- _detach 时立即卸载_：切换会话来回看会反复加载、重启 MCP 子进程。宽限期吸收这类短暂离开。

**已知代价**：扩展在空闲会话里自己安排的进程内定时任务（例如定时发提示词）会随卸载一起停止。需要时把 `ARGON_SESSION_IDLE_UNLOAD_MS` 设为 0。未投递的通知（toast）随会话丢弃，它们本来就有过期时间。
