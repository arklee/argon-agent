# D37. 内置浏览器控制

**状态**：2026-12-01 决定并实现（原文未编号，整理文档时补为 D37）。元素引用机制已被 [D41](D41-browser-aria-ref.md) 修订；浏览器接入层已被 [D61](D61-browser-modes.md) 收敛为 Chrome / 无头 / Chrome 扩展三种模式。

采用 `playwright-core` + pi inline extension（`builtin:browser`），把**LLM 交互层**与**浏览器接入层**解耦：

- **LLM 交互层**：不引入 `playwright-mcp`（避免 20+ 工具 schema 与快照常驻上下文膨胀），而是暴露单个精简聚合工具 `browser`（`navigate` / `snapshot` / `click` / `hover` / `fill` / `select_option` / `upload` / `press` / `scroll` / `wait` / `screenshot` / `evaluate` / `tabs` / `select_tab` / `console` / `network` / `close`）。使用 Playwright `ariaSnapshot()` 为可交互节点分配 `@eN` 短引用，超长快照自动落盘至 `$ARGON_HOME/tmp/`；只读动作（`snapshot` / `screenshot` / `tabs` / `console` / `network`）自动放行，写操作走 `argon-permissions` 审批。
- **浏览器接入层（`BrowserProvider`）**：
  - `profile`（默认）：调用本机 Chrome/Edge 启动独立持久化 Profile（`$ARGON_HOME/browser-profile`），0 额外浏览器内核体积，通过 `acquireSharedBrowser` 引用计数在多会话间共享实例，避免 Profile 锁冲突。
  - `cdp`：配置 `ARGON_BROWSER_CDP_URL` 时连接已有浏览器，关闭时仅断开不杀进程。
  - `extension`：通过 `ExtensionBridgeServer`（127.0.0.1 + `timingSafeEqual` token 鉴权）与 `packages/chrome-extension/`（Manifest V3 + `chrome.debugger`）桥接用户已有浏览器，避免裸开 9222 端口。
