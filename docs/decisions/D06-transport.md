# D6. 传输方式：先用 WebSocket，IPC 以后再说

到 Electron 阶段时有两种选择：

- **继续用本地 WebSocket（带 token）**：只需要一套传输，浏览器和 Electron 行为完全一致。
- **改用 MessagePort / IPC**：不占端口，也不需要 token，攻击面更小。

前端只依赖 `AgentClient`，所以这个决定可以推迟。默认倾向是先继续用 WebSocket，真有需要再加 IPC 实现。
