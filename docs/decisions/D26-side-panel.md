# D26. 右侧面板：文件、Git、终端

**日期与状态**：2026-11-29，R0–R3 已实现，R4 未开始。（2026-12-07：第 3 条文件只读限制已由 [D42](D42-code-editor.md) 修订为支持 CodeMirror 6 编辑。）详细方案、howcode 对照、协议草案和待定项见 [右侧面板](../side-panel.md)；Git 的后续部分见 [Git 与 worktree](../git.md)。本节扩展 D22 第 4 条的文件面板。

**背景**：D22 的文件面板只能从对话里的文件链接打开，没有入口，也没有文件树。目标是对标 Codex 和 Claude 桌面版：对话区右侧有一个可展开的面板，顶部用 tab 切换，基础 tab 为文件、Git、终端，以后加浏览器、side chat。

**决定**：

1. **面板外壳**：会话标题栏右侧有开关按钮和快捷键，面板在标题栏之下（沿用 D22）。tab 由注册项描述，backend 没声明对应能力（例如 `git`、`terminal`）时不显示。`stores/file-panel.ts` 升级为 `stores/side-panel.ts`，对话里点文件链接时展开面板并切到文件 tab。
2. **状态全局一份，内容跟着当前会话的 cwd**：展开与否、当前 tab、宽度是全局的，切换会话时不变；文件树展开状态、打开的文件、Git 分组折叠状态按 cwd 保存。所有 tab 的作用范围都按 cwd：Argon 的项目本来就以 cwd 为键，不必先用 git 识别仓库；以后 worktree 会话的 cwd 不同，自然各有一份。
3. **文件 tab**（编辑能力见 D42）：文件树显示 Git 忽略的文件和目录（包括 `node_modules`），名称置灰而不是隐藏；仅隐藏 `.git` 元数据。新行为由 `fs.tree.includeIgnored` 能力与可选 `includeIgnored` 参数启用，旧客户端仍沿用过滤行为。多个打开的文件用二级 tab 切换，查看沿用 D22。文件或目录可拖进输入框或从右键菜单插入 `@path`（相对 cwd，不上传）；拖入图片作为图片附件，由 backend 读出内容。右键支持新建、重命名、复制、剪切粘贴、副本、删除、复制路径及打开终端。文件写操作由 backend 的 `fs.mutations` 能力提供，桌面本机额外提供系统回收站和原生打开。
4. **Git tab 只读**：当前分支、upstream 与领先/落后数、分组的改动列表和 diff、最近的提交记录。暂存、提交、切换分支和 worktree 推后（git.md P2 起）。git 只在 backend 执行，状态不进 reducer，用“查询 + `git_changed` 失效事件”同步。
5. **一个目录下有多个仓库**：backend 的 `git.repositories { cwd }` 返回 cwd 所在的仓库和 cwd 下面的仓库，默认往下扫描 2 层，跳过 `node_modules`，submodule 单独列出；`git.status` / `git.diff` / `git.log` / `git_changed` 以仓库根为键。多个仓库时每个一个可折叠分组。父仓库的改动列表里隐藏独立的子仓库目录。
6. **终端在 backend**：PTY（node-pty，Windows 用 ConPTY）在 backend 运行，前端用 xterm.js，本机、SSH、WSL 和以后的 server 模式同一套实现。终端按 cwd 归属，每个 cwd 可以开多个，用二级 tab 切换；生命周期独立于客户端和会话，重连时按 seq 补发输出，输出不进会话 reducer。backend 重启后进程无法保留，只保留每个终端最后一段输出记录，以只读方式显示并可在同一 cwd 新开 shell。终端是用户自己的操作，不走 agent 的审批和沙箱。
7. **agent 不能主动读终端**：用户可以把选中的终端输出拖进输入框或点“发送到对话”，作为附件随消息发出。给 agent 只读终端的工具、让 agent 在用户终端里执行命令，以后再议；后者若做，每次都必须审批。

**理由与取舍**：

- 终端放 backend 而不是桌面 main：backend 可能在远程（D4），终端必须和 agent 在同一台机器上才有意义。实现使用 `@lydell/node-pty` 的 N-API 预编译包，Node 和 Electron 共用，不需要分别构建两种 ABI。
- 面板状态全局而不是按会话：切换会话时布局不跳动；内容按 cwd 切换，已经能区分不同项目。
- Git 先只读：查看就能满足“看 agent 改了什么”的主要需求，写操作牵涉合并、hooks、worktree 等一串未定问题（git.md 待讨论 1–8）。
- 参考了 howcode（提交 `194c132`）的终端与 git 实现，只借鉴机制，未复制代码。与它的不同：howcode 的终端绑定到会话，Argon 按 cwd；howcode 删除 worktree 时用 `branch -D` 并删除会话记录，Argon 不照搬（留待 git.md 讨论）。

**后续待定**：tab 能否排序、隐藏以及扩展能否注册 tab；仓库数量上限和扫描深度能否按项目配置。历史提交文件列表与 diff 已在 R2 后续补齐，通过 `git.commitDiff` 能力协商。窄窗口已采用对话区内覆盖式面板（对话区与面板所在容器宽度不足 680px），关闭后恢复对话。
