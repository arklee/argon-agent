# Git 与 worktree（规划草案）

日期：2026-11-29。状态：**P1 只读已实现；P2–P4 仍为草案，尚未讨论定稿或实现。** 文末“待讨论”逐项定下后，结论写成 decisions/ 下新的一条，本文再按定稿修订。

**优先级（2026-11-29）：** 先做 [右侧面板](side-panel.md)，其中的 Git tab 只做查看（即下面的 P1，不含 `git.branches`）。P2–P4 和 worktree 推后，文末的待讨论问题到那时再定，P1 只涉及第 6、8 项。

参考：howcode（本机 `~/Code/howcode`，提交 `194c132800f4d7b270215434f850c412735bbe89`）的 `desktop/project-git/`、`desktop/project-worktrees/`、`desktop/pi-threads/worktree-*.ts`。只借鉴机制，不复制代码。

## 目标

- 在会话旁边直接看到当前仓库的分支和改动，能查看 diff、暂存、提交。
- 可以在一个新 worktree 里开会话，让 agent 在隔离的分支上干活，做完后合并回来或删掉。
- 本机、SSH、WSL 以及以后的独立 server（见 [server.md](server.md)）用同一套实现。

## 基本原则

1. **git 只在 backend 执行。** 前端只调协议方法；路径对前端是不透明字符串（CLAUDE.md 边界 1）。这样各种环境自动一致。
2. **git 状态不是会话状态。** 它从文件系统推导，不进 reducer，用“查询 + 失效事件”的方式同步，不违反边界 4。
3. **写操作由用户在界面上发起，backend 在沙箱外执行。** 沙箱已禁止 agent 写 `.git` 和 worktree 的 gitdir（`sandbox-policy.ts`，`PROTECTED_NAMES`），agent 在沙箱里不能自己 commit。这条分工保留：提交、合并、删除 worktree 都是 GUI 操作。

## 后端：`backend/src/git.ts`

- 用 `execFile("git", ["-C", cwd, ...])` 调用，不经过 shell；环境设 `GIT_TERMINAL_PROMPT=0`，避免卡在凭据提示。
- 删掉继承来的 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR`、`GIT_INDEX_FILE` 等变量，让 cwd 唯一决定操作哪个仓库（percho 和 howcode 都这样做）。
- 轮询状态时加 `--no-optional-locks`，不和用户自己的 git 操作抢 `index.lock`。
- 用户提供的路径前一律加 `--`；分支名先用 `git check-ref-format --branch` 校验。
- 状态用 `status --porcelain=v2 -z --branch` 解析。diff 复用 `transcript.ts` 的 `FileDiff`，前端复用 `DiffView`。
- 同一仓库（以 `git rev-parse --git-common-dir` 规范化后为键）的写操作走一个 keyed mutex 串行执行。howcode 的经验是创建、删除、合并、切分支并发时最容易把状态弄坏。
- backend 机器上找不到 git 时不声明 `git` 能力，前端隐藏相关界面。

## 协议草案

全部是新增方法、可选字段和新事件，不升 `PROTOCOL_VERSION`，新增能力 `git`（见 CLAUDE.md 边界 2）。

| 类别     | 方法                                                       | 说明                                                                                      |
| -------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 读       | `git.repositories { cwd }`                                 | cwd 所在的仓库加上 cwd 下面的仓库（多仓库目录，见 side-panel.md）                         |
| 读       | `git.status { repoRoot }`                                  | 仓库根、当前分支 / detached、upstream、ahead / behind、文件列表、是否 worktree 及其主仓库 |
| 读       | `git.diff { repoRoot, path?, staged? }`                    | 返回 `FileDiff[]`                                                                         |
| 读       | `git.log { repoRoot, limit?, before? }`                    | 最近的提交：哈希、标题、作者、时间（右侧面板 Git tab 用）                                 |
| 读       | `git.branches { cwd }`                                     | 本地和远程分支                                                                            |
| 写       | `git.stage` / `git.unstage` / `git.discard { cwd, paths }` | `discard` 是破坏性操作，前端必须二次确认                                                  |
| 写       | `git.commit { cwd, message, amend? }`                      |                                                                                           |
| 写       | `git.checkout` / `git.createBranch`                        | 工作区不干净时的处理待讨论                                                                |
| worktree | `git.worktrees.list { cwd }`                               | 包括不是 Argon 建的 worktree                                                              |
| worktree | `git.worktrees.create { cwd, branch, base? }`              | 返回新 worktree 的路径                                                                    |
| worktree | `git.worktrees.remove { path, force? }`                    | 有未提交或未合并改动时默认拒绝                                                            |
| worktree | `git.merge { cwd, branch }`                                | 在主 worktree 里把分支合回                                                                |
| 事件     | 全局事件 `git_changed { repoRoot }`                        | 前端收到后重新拉 `git.status`                                                             |

`git_changed` 的触发来源：backend 对 `.git` 下的 HEAD、index、refs 做 fs.watch 并去抖；会话里改文件的工具（write / edit / apply_patch / bash）执行结束时主动触发一次。

`projects.list` 返回的 `ProjectPrefs` 增加可选字段 `git?: { repoRoot; worktreeOf?; branch? }`，侧栏据此把 worktree 挂到主项目下面。

## worktree 模型

- **存放位置（候选）：** `$ARGON_HOME/worktrees/<仓库 hash>/<分支名>`。放在仓库外面：不污染 `.gitignore`，rg / fd 不会把它扫进主项目。
- **元数据：** backend 记录 `{ path, repoRoot, branch, baseBranch, baseCommit, createdAt }`。一个 worktree 是否由 Argon 创建只看元数据，不看它在哪个目录（howcode 的经验）。只有 Argon 建的 worktree 才提供“删除时连分支一起删”。
- **会话：** 会话的 `cwd` 就是 worktree 路径。现有的按 cwd 分组、项目设置、MCP 配置、项目信任都按 cwd 生效，不需要改。
- **新建会话：** 输入框提供“在新 worktree 中运行”。前端先调 `git.worktrees.create`，再用返回的路径调 `sessions.create`；第二步失败时由前端提示，worktree 保留。
- **初始化：** 新 worktree 没有 `node_modules`、`.env` 等。可在项目私有设置（`ArgonProjectSettings`）里配置 setup 脚本；仓库本身不能决定执行什么命令，与 D16 的思路一致。
- **合并：** 主 worktree 必须干净；有冲突时 abort 并报告，或者把冲突交给 agent 处理（待讨论）。
- **删除：** 先卸载这个 worktree 下的会话。会话正在运行时拒绝，这里会再次遇到“会话什么时候才算真正空闲”的问题（roadmap 阶段 4）。

## UI 草案

- 会话顶栏显示当前分支，点击可切换或新建。
- 右侧面板（见 [side-panel.md](side-panel.md)）的 Git tab：文件列表、暂存勾选框、`DiffView`、提交输入框。
- 侧栏在主项目下显示其 worktree 及各自的会话。
- 在 diff 上写评论，作为一条消息发给 agent：已随代码编辑二期实现（见 [editor.md](editor.md)"二期"）。

## 分阶段

- **P1 只读（随右侧面板 R2 做，2026-11-29 已完成）：** `git.repositories`、`git.status`、`git.diff`、`git.log`、`git_changed`；右侧面板的 Git tab（只看）。
- **P1 后续补齐（2026-11-29）：** 新增 `git.commitDiff { repoRoot, hash }` 和同名能力，点击历史提交查看改动文件及 diff；初始提交对空树、合并提交对第一父提交。新增方法与能力不升协议版本，旧 backend 保留只读提交列表。
- **以下推后。**
- **P2 提交类：** 暂存、取消暂存、丢弃、提交、切换和新建分支。
- **P3 worktree：** 创建、在其中开会话、侧栏层级、合并、删除。
- **P4 增强：** setup 脚本、用模型生成 commit message、创建 PR（gh）。

## 待讨论

1. worktree 放在 `$ARGON_HOME/worktrees/` 还是仓库内（如 `<repo>/.argon/worktrees/`）或仓库同级目录。
2. 切换分支时工作区不干净怎么办：拒绝、自动 stash，还是让用户选。
3. 合并方式：`merge --no-ff`、squash 还是 rebase；冲突时 abort 报告，还是交给 agent 解决。
4. 删除 worktree 时是否连分支一起删；分支未合并时的默认行为。
5. git hooks：提交时会执行仓库里的 hooks（任意代码）。未信任的项目是否禁止提交，或用 `--no-verify` 并提示。
6. 状态刷新：fs.watch 加工具结束触发是否足够，要不要加定时轮询兜底（远端文件系统上 fs.watch 不一定可靠）。
7. 是否允许 agent 自己执行 git 写操作（例如在 auto 模式下），还是一律只由 GUI 发起。
8. 大仓库的性能：`status` 和 `diff` 的超时、文件数上限、二进制和超大文件的处理。

## 参考实现对照（2026-11-29 源码审阅）

对照对象：howcode `194c132`，percho `e45824b`。只读源码，未运行。

percho 的 git 功能很少：`backend/src/git.ts`（67 行）只有显示当前分支、列出本地分支和 `checkout`。没有改动面板、提交、worktree 或合并。另外，它给子代理的 bash 加了硬限制：git 只允许 status / diff / log / show / blame / rev-parse / ls-files / shortlog / grep（`docs/sdk.md`“子代理开发能力与边界”）。

| #   | howcode                                                                                                                                                                                                                                                                     | percho                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 默认 `<repo>/.worktrees`，可按项目改成任意路径。位于仓库内时，把该目录写进 `.git/info/exclude`（不改 `.gitignore`），删除时再移除这条规则。目录名由分支名清洗得到，重名时自动避让                                                                                           | 无 worktree 功能                                                                                                               |
| 2   | 工作区不干净直接拒绝（“Commit first”），不 stash。目标分支按本地、远程（`switch --track`）、新建（`switch --create`）的顺序决定                                                                                                                                             | 不自己检查，交给 git 拒绝；`checkout --no-guess`，注释写明“不猜测、不 reset、不 clean、不删锁”。分支名先做格式校验且必须已存在 |
| 3   | 只有 `merge --no-ff --no-edit`，在主 worktree 执行。前置条件：主 worktree 干净；主 worktree 当前分支必须等于创建时记录的父分支，否则提示先切过去。冲突时**不 abort**，合并停在进行中，只返回 git 的报错                                                                     | 无                                                                                                                             |
| 4   | 删除前先停掉该 worktree 的全部会话和终端，再复核分支没变；`git worktree remove` 不加 `--force`（有改动时由 git 拒绝）。删除时总是连分支一起删，而且用的是 `branch -D`（强制，不检查是否已合并）。**同时删除该 worktree 下的会话记录。** 另有“清理已完成的 worktree”批量操作 | 无                                                                                                                             |
| 5   | 不处理：`commit -m` 直接执行，仓库 hooks 照常运行，没有 `--no-verify` 选项，也不看项目信任                                                                                                                                                                                  | 无提交功能                                                                                                                     |
| 6   | 不 watch `.git`，也不轮询。刷新时机：GUI 的 git 操作完成后；会话一轮结束（`thread-update` 的 `end`）或会话文件被外部改动（`external`）时让 git 相关查询失效                                                                                                                 | 无改动面板                                                                                                                     |
| 7   | 默认 YOLO，不审批任何工具，agent 可以随意执行 git。chat 模式关掉 pi 的原生工具。提交可以由模型生成 commit message，并可选择提交后 push                                                                                                                                      | 主会话走正常审批；子代理的 git 只允许只读子命令（文本级匹配，文档承认不是可靠隔离）                                            |
| 8   | git 调用一般 10 秒超时，worktree 增删 30 秒，合并 60 秒；输出上限多为 1–4 MiB。diff 单个文本文件超过 4 MiB 不显示，内容含 NUL 字节视为二进制                                                                                                                                | 5 秒超时，输出上限 1 MiB；checkout 15 秒                                                                                       |
