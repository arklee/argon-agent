# 文档目录

## 核心

- [decisions/](decisions/README.md)：技术选型与架构决策，每条一个文件，带索引
- [roadmap.md](roadmap.md)：没做完的事（TODO、待验收、技术债）
- [history.md](history.md)：已完成条目的归档

## 功能设计

决策文件只写"为什么"；实现细节、协议草案、实测记录写在这里。标注"草案"的还没定稿，定下后在 decisions/ 加一条。

| 文档                                                         | 内容                                               | 相关决策 |
| ------------------------------------------------------------ | -------------------------------------------------- | -------- |
| [remote.md](remote.md)                                       | 远程 backend：连接、运行时、运行包、版本兼容       | D25      |
| [ssh-onboarding.md](ssh-onboarding.md)                       | SSH 新增主机、密码与指纹交互                       | D25      |
| [server.md](server.md)                                       | 独立 server 模式（草案）                           |          |
| [process-isolation.md](process-isolation.md)                 | 会话进程隔离（草案）                               |          |
| [sandbox.md](sandbox.md)                                     | 沙箱调研（macOS / Windows）                        | D15      |
| [desktop.md](desktop.md)                                     | 桌面开发与打包                                     | D14      |
| [auto-update.md](auto-update.md)                             | 桌面自动更新与签名                                 |          |
| [extensions.md](extensions.md)                               | 全局扩展与包管理                                   | D24      |
| [tui-compat.md](tui-compat.md)                               | pi 扩展的 TUI 兼容                                 | D27      |
| [side-panel.md](side-panel.md)                               | 右侧面板：文件、Git、终端                          | D26      |
| [editor.md](editor.md)                                       | 右侧面板代码编辑（CodeMirror 6）与冲突处理         | D42      |
| [git.md](git.md)                                             | Git 与 worktree（P2 起为草案）                     | D26      |
| [session-tree.md](session-tree.md)                           | 会话树导图与请求检查器                             |          |
| [onboarding-profiles.md](onboarding-profiles.md)             | 首次启动引导与 Profile（多 Profile 已被 D44 取消） | D35、D44 |
| [tool-modes-comparison.md](tool-modes-comparison.md)         | 工具模式对比计划                                   | D13、D17 |
| [oh-my-pi-comparison.md](oh-my-pi-comparison.md)             | Oh My Pi 模型智能性与防呆机制调研                  |          |
| [package-size.md](package-size.md)                           | 安装包与运行包体积优化（草案）                     |          |
| [electrobun-bun-evaluation.md](electrobun-bun-evaluation.md) | Electrobun + Bun 替代方案评估与实测（草案）        | D1、D14  |
| [bun-electrobun-migration.md](bun-electrobun-migration.md)   | Bun / Electrobun 迁移：实测结果与分阶段计划（草案） | D1、D14、D25、D40 |

扩展作者文档随 backend 发布，在 [packages/backend/skills/argon-extension/references/](../packages/backend/skills/argon-extension/references/extension-ui.md)（D28、D36）。

## 对外

- [privacy-policy.md](privacy-policy.md)、[code-signing-policy.md](code-signing-policy.md)：被 README 和签名服务引用，不要移动或改名。
