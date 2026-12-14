# D60. Windows 上模型命令的 Shell：自动 / Git Bash / PowerShell

**状态**：2026-12-14，已实施；未在 Windows 实机验证。

**背景**：pi 在 Windows 上默认只给模型 `bash` 工具，依赖 Git for Windows。用户机器上找不到 Git Bash 时，模型没有任何能执行命令的 shell（实际报告：让模型解压 zip，它只能请用户自己去 PowerShell 里跑）。pi 允许用 `defaultTools: ["-bash", "+powershell"]` 换成 PowerShell 工具，但 Argon 的工具集由预设的 `shellTool` 决定，这个开关在 Argon 里不起作用。同时发现 pi 1.8.0 起 Windows 上的 Git Bash 改为通过 `PI_BASH_COMMAND` 环境变量传命令（`ShellConfig.commandTransport: "env"`），Argon 的沙箱和 `exec_command` 自己拼 argv，没有跟上这个约定，装了 Git Bash 也会失败。

**决定**：

1. 新增全局设置 `ArgonSettings.windowsShell`：`auto`（默认）/ `bash` / `powershell`，只对 Windows backend 生效。`auto` 在找到 Git Bash（或设置了 `shellPath`）时用 bash，否则用 PowerShell；WSL 的 `bash.exe` 启动器不算。backend 读设置时返回只读的 `windowsShellResolved`，供界面显示自动模式选中了什么。
2. 这个设置和预设的 `shellTool` 互不干涉：`shellTool` 决定用哪类 shell 工具（`bash` 槽位或 `exec_command`），`windowsShell` 决定底下跑哪个 shell。`bash` 槽位在 PowerShell 下换成 pi 的 `powershell` 工具（同样经过沙箱）；`exec_command` 直接用 PowerShell 执行，并在提示词里加一条 PowerShell 语法提示。
3. 会话在建立工具时解析一次，之后保持不变；重新加载会话才会用上新设置。`shellPath` 只在 bash 下使用，界面上选 PowerShell 时置灰。用户的交互终端和 `!` 命令不受影响。
4. Argon 自己启动 shell 的地方一律通过 `backend/src/shell-spawn.ts` 按 `commandTransport` 生成 argv 和环境变量，和 pi 的 `createLocalShellOperations` 保持一致。

**理由与取舍**：默认“自动”让没装 Git 的用户无需任何设置就能用，装了 Git 的用户行为不变。不放进预设，是因为这是机器属性，而不是模型或风格的选择，所有预设都需要它。平台判断以 backend 为准（`EnvironmentInfo.platform`），Windows 桌面连接 WSL 或远程 Linux 时不显示这个选项。

**考虑过的方案**：

- _Windows 上一律用 PowerShell_：最简单，但会改变已装 Git Bash 用户的行为，扩展和 skill 自带的 `.sh` 脚本也会失效。
- _只有 Git Bash / PowerShell 两档_：默认值仍是 bash，没装 Git 的用户照样会遇到同样的问题。
- _给 `exec_command` 加 `shell` 参数，让模型自己选_：模型不知道机器上装了什么，失败后才会换，所以由 backend 统一决定。
