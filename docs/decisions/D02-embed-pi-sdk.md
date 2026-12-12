# D2. 内嵌 pi SDK，不用 RPC 子进程方案

当时有两个方案：

- **A. RPC**：pi 作为子进程运行（`pi --mode rpc`），通过 stdin/stdout 收发 JSONL。
- **B. SDK**：在进程内直接使用 `@earendil-works/pi-coding-agent`。

| 维度     | RPC                                                                                                                                                                                                          | SDK                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 能力覆盖 | 约 35 条命令，覆盖：prompt、steer、follow_up、abort、模型、思考级别、压缩、bash、会话切换/fork/clone/树、导出。**不覆盖**：设置管理、OAuth 登录、跨项目会话列表、MCP 状态、技能/包管理、宿主实现的自定义工具 | 全部能力：`customTools`、自定义 `ResourceLoader` / `SettingsManager`、inline extension、`AgentSessionRuntime` |
| 扩展 UI  | 只支持 `select/confirm/input/editor` 四种弹窗，以及 notify、status、纯文本 widget、title。`custom()` 返回 undefined；主题、footer/header、编辑器组件相关调用都是 no-op                                       | 宿主自己实现 `ExtensionUIContext`，可以扩展协议                                                               |
| 修改 pi  | 只能 fork 后自行构建                                                                                                                                                                                         | 按代价从低到高：inline extension → SDK 参数 → patch-package → fork                                            |
| 多会话   | 每个会话一个进程                                                                                                                                                                                             | 一个进程里可以有多个会话，每个会话有自己的 `cwd`                                                              |
| 版本耦合 | 协议面窄，相对稳定                                                                                                                                                                                           | API 面宽，升级更容易出问题。percho 把版本钉死，并维护一份升级清单                                             |
| 隔离性   | 天然隔离                                                                                                                                                                                                     | 取决于放在哪个进程（见 D3）                                                                                   |

两个容易误解的事实：

- 本机装的 `pi` 不是二进制，而是一个 shell 启动脚本，最终用 Node 跑 npm 包。真正的单文件二进制要靠 Bun 编译（`build:binary`），需要按平台分别打包和分发。
- 如果以后需要 RPC，可以用 `utilityProcess.fork()` 跑 pi 包导出的 `./rpc-entry`，直接用 Electron 自带的 Node，不必附带额外的二进制。

**决定**：选 SDK。pi 版本钉死（当前是 1.10.0），所有 pi 类型只在 backend 的适配层出现（见 CLAUDE.md 边界第 3 条）。等协议稳定后，RPC 可以作为另一种传输方式接入，但不是主路线。
