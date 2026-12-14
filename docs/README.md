# 文档目录

## 核心

- [decisions/](decisions/README.md)：技术选型与架构决策，每条一个文件，带索引
- [roadmap.md](roadmap.md)：没做完的事（TODO、待验收、技术债）
- [history.md](history.md)：已完成条目的归档

## 功能设计

决策文件只写"为什么"；实现细节、协议草案、实测记录写在这里。标注"草案"的还没定稿，定下后在 decisions/ 加一条。

| 文档                                                       | 内容                                                               | 相关决策      |
| ---------------------------------------------------------- | ------------------------------------------------------------------ | ------------- |
| [auto-title.md](auto-title.md)                             | 自动会话标题：触发、模型路由与失败恢复                             |               |
| [remote.md](remote.md)                                     | 远程 backend：连接、运行时、运行包、版本兼容                       | D25           |
| [ssh-onboarding.md](ssh-onboarding.md)                     | SSH 新增主机、密码与指纹交互                                       | D25           |
| [remote-lifecycle.md](remote-lifecycle.md)                 | 远端运行时的状态诊断、修复流程与统一界面                           | D52           |
| [server.md](server.md)                                     | 独立 server 模式（草案）                                           |               |
| [process-isolation.md](process-isolation.md)               | 会话进程隔离（草案）                                               |               |
| [sandbox.md](sandbox.md)                                   | 沙箱调研（macOS / Windows）                                        | D15           |
| [sandbox-v2-review.md](sandbox-v2-review.md)               | 沙箱第二版审查记录与待修清单                                       | D15           |
| [desktop.md](desktop.md)                                   | 桌面开发与打包                                                     | D14           |
| [system-notifications.md](system-notifications.md)         | 系统通知：平台能力、内置提醒、扩展 API 与验收状态                  |               |
| [auto-update.md](auto-update.md)                           | 桌面自动更新与签名                                                 |               |
| [floating-surfaces.md](floating-surfaces.md)               | 浮动界面（窗口内 / 桌面浮窗）、桌宠、提醒渠道与皮肤                | D59           |
| [extensions.md](extensions.md)                             | 全局扩展与包管理                                                   | D24           |
| [tui-compat.md](tui-compat.md)                             | pi 扩展的 TUI 兼容                                                 | D27           |
| [gui-plugins.md](gui-plugins.md)                           | GUI 插件架构：宿主、SDK、内置功能与 pi 扩展的边界                  | D57           |
| [gui-plugin-protocol.md](gui-plugin-protocol.md)           | GUI SDK 协议与实现规范：绑定、生命周期和兼容性                     | D28、D57      |
| [gui-plugin-migration.md](gui-plugin-migration.md)         | GUI 插件迁移与验收：从 Todo 到子代理                               | D57           |
| [gui-replaceable-features.md](gui-replaceable-features.md) | 可替换的内置功能：内置让位、交互原语、会话模式、托管子会话（草案） | D57、D50      |
| [side-panel.md](side-panel.md)                             | 右侧面板：文件、Git、终端                                          | D26           |
| [editor.md](editor.md)                                     | 右侧面板代码编辑（CodeMirror 6）与冲突处理                         | D42           |
| [git.md](git.md)                                           | Git 写操作、审查与 worktree（G1–G5 未实施）                        | D26、D54      |
| [session-tree.md](session-tree.md)                         | 会话树导图（已由 session-inspector.md 取代）                       |               |
| [session-inspector.md](session-inspector.md)               | 会话洞察与轨迹视图（含 Phase 2 计划）                              |               |
| [subagents.md](subagents.md)                               | 后台子代理：协议、状态、持久化、发件箱与 UI                        | D47           |
| [background-jobs.md](background-jobs.md)                   | 独立后台 Agent：定时任务、插件触发与记忆整理（草案）               |               |
| [onboarding-profiles.md](onboarding-profiles.md)           | 首次启动引导与 Profile（多 Profile 已被 D44 取消）                 | D35、D44      |
| [tool-modes-comparison.md](tool-modes-comparison.md)       | 工具模式对比计划                                                   | D13、D17      |
| [codex-tools.md](codex-tools.md)                           | Codex 预设：GPT 工具协议、进程续接、沙箱与验收                     | D34、D48      |
| [codex-vm-extension.md](codex-vm-extension.md)             | Codex VM 与命令工具外置：扩展接口、权限边界与迁移（草案）          | D29、D34、D48 |
| [prompt-rules.md](prompt-rules.md)                         | 系统提示词 rules 的现状与可编辑设计（草案）                        | D46           |
| [oh-my-pi-comparison.md](oh-my-pi-comparison.md)           | Oh My Pi 模型智能性与防呆机制调研                                  |               |
| [plan-mode.md](plan-mode.md)                               | Plan Mode：可用性、权限层只读、计划文件与审批                      | D50           |
| [plan-mode-comparison.md](plan-mode-comparison.md)         | 各家 Plan Mode 做法调研                                            | D50           |
| [folderless.md](folderless.md)                             | 无文件夹会话：目录、清单、删除流程、调研                           | D53           |
| [transcript-redesign.md](transcript-redesign.md)           | 对话界面重设计：展开规则、状态节流、行格式、实测                   | D51           |
| [package-size.md](package-size.md)                         | 安装包与运行包体积优化（草案）                                     |               |

扩展作者文档随 backend 发布，在 [packages/backend/skills/argon-extension/references/](../packages/backend/skills/argon-extension/references/extension-ui.md)（D28、D36）。

## 对外

- [privacy-policy.md](privacy-policy.md)、[code-signing-policy.md](code-signing-policy.md)：被 README 和签名服务引用，不要移动或改名。
