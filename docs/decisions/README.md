# 技术选型与架构决策

每条决策一个文件，记录当初为什么这样选、放弃了哪些方案、什么情况下应该重新评估。要推翻某条决定前，先读对应文件。

立项时（2026-11-26）的评估依据：pi 自带的文档（`docs/rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md`、`sdk.md`、`security.md`）和类型定义、[percho](https://github.com/Jaxton07/percho) 的架构文档和踩坑记录（摘要见 [ref-percho.md](ref-percho.md)）、第一版的实际冒烟测试结果。

## 写法

- 新决策取下一个编号，文件名 `Dnn-英文短名.md`，标题 `# Dn. 中文标题`，开头一行写状态（日期、是否实现）。然后在下表加一行。
- 只写背景、决定、理由和考虑过的方案。实现细节、协议草案、实测记录放到对应的功能文档（`docs/*.md`），这里只留链接。
- 修订直接写在原文件末尾，标上日期（“**2026-12-05 修订**：…”）。被后来的决策改变时，在表格的“关系”一栏注明，原文件开头也加一句指向新决策。
- 代码注释里引用决策写 `decisions Dn`，编号永不复用。

## 索引

| 编号                                         | 决策                                                     | 状态                                | 关系                                      |
| -------------------------------------------- | -------------------------------------------------------- | ----------------------------------- | ----------------------------------------- |
| [D1](D01-electron.md)                        | 用 Electron，不用 Tauri                                  | 已实施                              |                                           |
| [D2](D02-embed-pi-sdk.md)                    | 内嵌 pi SDK，不用 RPC 子进程方案                         | 已实施                              |                                           |
| [D3](D03-backend-process.md)                 | 后端放在独立进程，不放 Electron main                     | 已实施                              |                                           |
| [D4](D04-remote-first.md)                    | 后端按"远程服务"设计（远程优先）                         | 已实施                              | 传输与部署见 D25                          |
| [D5](D05-browser-first-dev.md)               | 前期在浏览器里开发，不急着上 Electron                    | 已实施                              |                                           |
| [D6](D06-transport.md)                       | 传输方式：先用 WebSocket，IPC 以后再说                   | 已实施                              |                                           |
| [D7](D07-modifying-pi.md)                    | 修改 pi 的优先级                                         | 生效                                |                                           |
| [D8](D08-ui-stack.md)                        | UI 技术栈                                                | 已实施                              |                                           |
| [D9](D09-mcp-state-patch.md)                 | MCP 状态靠补丁暴露（第一个 pi 补丁）                     | 已实施                              | D16 扩充补丁                              |
| [D10](D10-data-isolation.md)                 | Argon 数据与 pi CLI 隔离                                 | 已实施                              |                                           |
| [D11](D11-project-trust.md)                  | 项目信任由 Argon 处理                                    | 已实施（2026-11-26 修订）           |                                           |
| [D12](D12-i18n.md)                           | 前端 i18n                                                | 已实施                              |                                           |
| [D13](D13-tool-presets-display.md)           | 工具预设与工具显示                                       | 已实施                              | 预设部分被 D29 扩充                       |
| [D14](D14-electron-packaging.md)             | 最小 Electron 壳的打包布局                               | 已实施                              |                                           |
| [D15](D15-sandbox.md)                        | 沙箱方案                                                 | macOS 已实施；Windows / Linux 暂缓  |                                           |
| [D16](D16-project-settings-mcp.md)           | 项目设置、MCP 配置与会话置顶                             | 已实施                              |                                           |
| [D17](D17-apply-patch.md)                    | GPT 用 apply_patch 修改文件                              | 已实施（多次修订）                  | 切换逻辑由 D29 接管                       |
| [D18](D18-vendor.md)                         | 部分引入第三方代码（vendor）                             | 生效                                |                                           |
| [D19](D19-codex-web-search.md)               | Codex 联网搜索                                           | 已实施                              |                                           |
| [D20](D20-openai-features.md)                | 统一 OpenAI 专属功能策略                                 | 已实施（多次修订）                  | 应用方式由 D29 接管；12-09 取消专属范围   |
| [D21](D21-turn-folding-fonts.md)             | 对话按"轮"折叠，字体分三种                               | 已实施                              | 第 1–3 条被 D45 取代                      |
| [D22](D22-file-links.md)                     | 会话里的文件路径可点击，在应用内面板查看                 | 已实施                              | 面板并入 D26                              |
| [D23](D23-rg-fd.md)                          | rg / fd：桌面版内置，其他情况固定版本下载或手动上传      | 已实施                              |                                           |
| [D24](D24-extension-switches.md)             | 全局扩展开关与安全移除                                   | 已实施                              |                                           |
| [D25](D25-remote-backend.md)                 | 远程 backend：常驻服务与桌面连接管理                     | 本机 / SSH / WSL 已实施             |                                           |
| [D26](D26-side-panel.md)                     | 右侧面板：文件、Git、终端                                | R0–R3 已实施                        | 第 3 条被 D42、第 4 条被 D54 修订         |
| [D27](D27-tui-compat.md)                     | pi 扩展的 TUI 兼容                                       | 已实施                              |                                           |
| [D28](D28-gui-slots.md)                      | 扩展的 GUI 插槽                                          | S1–S6 已实施                        | 第 1 条由 D57 扩充                        |
| [D29](D29-user-presets.md)                   | 用户自定义预设：模式 + 提示词 + 工具                     | 大部分已实施                        | 被 D35、D44 修订                          |
| [D30](D30-multi-account.md)                  | 同一供应商多账号                                         | 实现中                              |                                           |
| [D31](D31-account-pool.md)                   | 号池：新会话自动挑账号                                   | 实现中                              | 依赖 D30                                  |
| [D32](D32-first-message-project-settings.md) | 新会话的第一条消息把模型和预设写进项目设置               | 已实施                              | 预设部分被 D44 移除                       |
| [D33](D33-subagents.md)                      | 子代理：自定义开关与新字段                               | 已实施                              | 执行模型与工具被 D47 取代                 |
| [D34](D34-no-pty-tools.md)                   | 撤掉 agent 的交互式 PTY 工具                             | 已实施                              |                                           |
| [D35](D35-profiles-onboarding.md)            | Profile、模板与首次启动引导                              | 实现中                              | 修订 D29；多 Profile 部分被 D44 取消      |
| [D36](D36-authoring-skill.md)                | 让 agent 为 Argon 改造自己：内置的扩展编写 skill         | 部分实施                            |                                           |
| [D37](D37-browser-control.md)                | 内置浏览器控制                                           | 已实施                              | 原文未编号，整理时补号                    |
| [D38](D38-voice-input.md)                    | 语音输入：前端录音，backend 转写                         | 第一版已实施                        |                                           |
| [D39](D39-web-search-services.md)            | 联网搜索：模型自带搜索与独立搜索服务共用一个入口         | 已实施                              | 扩充 D19 后的搜索入口                     |
| [D40](D40-linux-desktop.md)                  | Linux 桌面：打包格式、标题栏与托盘                       | 实现中                              | 沙箱仍见 D15                              |
| [D41](D41-browser-aria-ref.md)               | 浏览器元素引用改用 Playwright AI 快照                    | 实现中                              | 修订 D37                                  |
| [D42](D42-code-editor.md)                    | 右侧面板代码编辑采用 CodeMirror 6                        | 一期、二期已实施                    | 修订 D26                                  |
| [D43](D43-quick-open.md)                     | Quick Open：后端枚举文件并模糊打分（移植 VS Code）       | 已实施                              |                                           |
| [D44](D44-single-config-presets.md)          | 取消多 Profile，改为内置预设 + 全局单一配置              | 已实施                              | 修订 D29、D32、D35                        |
| [D45](D45-transcript-reading-model.md)       | 对话记录的阅读模型：文本分组、三层展开、两处状态         | 已实施                              | 取代 D21 第 1–3 条；第 4、5 条被 D51 修订 |
| [D46](D46-editable-rules.md)                 | 系统提示词的 rules 可由预设和用户修改                    | 未实施                              | 扩充 D29、D44 的提示词部分                |
| [D47](D47-async-subagents.md)                | 子代理重做：后台运行、Claude Code 式工具                 | 已实施                              | 取代 D33 的执行模型与工具                 |
| [D48](D48-codemode-sandbox-permissions.md)   | Codemode 统一沙箱权限与审批期间计时器暂停                | 已实施                              |                                           |
| [D49](D49-global-model-default.md)           | 全局默认模型、切换即保存；思考级别按模型记住             | 已实施                              | 补充 D31                                  |
| [D50](D50-plan-mode.md)                      | Plan Mode 重做：核心功能，权限层强制只读，计划成文件     | 已实施                              | 取代 builtin:plan-mode 扩展               |
| [D51](D51-steady-transcript.md)              | 对话记录不自己动：默认收起、折叠时机可选、状态少变       | 已实施                              | 修订 D45 第 4、5 条                       |
| [D52](D52-remote-lifecycle-ux.md)            | 远端运行时状态由 main 统一诊断，界面只给一个主操作       | 已实施                              | 补充 D25 的 UI 部分                       |
| [D53](D53-folderless-sessions.md)            | 无文件夹会话：每个会话一个目录，随会话删除               | 已实施                              | 取代共用 scratch 目录的临时做法           |
| [D54](D54-git-worktree.md)                   | Git 写操作与 worktree：工作区挂会话，提交由用户发起      | 未实施                              | 修订 D26 第 4 条                          |
| [D55](D55-turn-per-user-message.md)          | 子代理结果续跑并入同一轮，折叠只管已结束的段             | 已实施                              | 补充 D45、D51                             |
| [D56](D56-idle-session-unload.md)            | 无人查看的空闲会话由 backend 定时卸载                    | 已实施                              | 补充边界 6、D47                           |
| [D57](D57-gui-plugin-sdk.md)                 | 用统一的 GUI SDK 迁移内置功能                            | UI0–UI5 已实施                      | 修订 D28 第 1 条                          |
| [D58](D58-gui-primitives-and-yielding.md)    | GUI 交互原语、内置让位与 Goal 去特权                     | 已实施                              | 补充 D57                                  |
| [D59](D59-floating-surfaces.md)              | 浮动界面：窗口内浮层与桌面浮窗两个接口，内置桌宠不用特权 | 已实施，待 macOS / Windows 实机验收 | 补充 D57、D58                             |
| [D60](D60-windows-shell.md)                  | Windows 上模型命令的 Shell：自动 / Git Bash / PowerShell | 已实施，待 Windows 实机验证         |                                           |
| [D61](D61-browser-modes.md)                  | 外置浏览器收敛为三种模式：Chrome、无头、Chrome 扩展      | E1 实现中                           | 修订 D37 接入层                           |
