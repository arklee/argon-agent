# D34. 撤掉 agent 的交互式 PTY 工具（exec_command / write_stdin）

16c1129 照搬了 Codex 的 `exec_command` / `write_stdin`：agent 命令在 node-pty 持久终端里执行，并在主会话里替换掉 pi 的 `bash`。2026-12-05 整体撤掉，agent 的 shell 回到 pi 原生 `bash`。原因：

1. **和 pi 原生工具冲突**：权限规则（命令前缀匹配、组合命令检查）、子代理 policy / summary、提示词都只认 `bash`；替换后"始终允许"一次就放行所有命令。
2. **交互式 PTY 会挂住**：`git push` 等停在凭据提示上，模型只能反复轮询；一次性 bash 会直接失败退出。
3. **终端 tab 堆积**：每条命令留一个终端在面板里，一个会话能攒几十个。

Terminal 面板（用户自己开的 PTY）不受影响。以后若重新提供 Codex 风格 shell，作为预设里与 `editTool` 对称的可选项（默认 `bash`），等预设系统重做时一起设计；届时必须先解决上面三点。`TerminalInfo` 上随之加的 `owner` / `sessionId` / `busy` / `sandboxed` 未发布过，直接删除，不升 `PROTOCOL_VERSION`。

**2026-12-13 修订**：[Codex 预设 v7](../codex-tools.md) 恢复同名工具，但不恢复旧 PTY 实现。仅在可用且提供网络隔离的 macOS Seatbelt 上用管道（Linux bwrap 暂时只有代理环境变量），进程由会话独立管理，不进入 Terminal 面板。命令提权仅单次审批，旧 bash 拒绝规则覆盖新工具，允许规则不自动继承。交互输入仍未开放。
