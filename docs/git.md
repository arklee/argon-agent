# Git 与 worktree

决策见 [D54](decisions/D54-git-worktree.md)（为什么这样做、放弃了哪些方案）。本文写实现细节、协议草案和调研。

状态（2026-12-12）：**P1 只读已实现**（随右侧面板 R2，见 [side-panel.md](side-panel.md)）；**G1–G5 已定稿，未实施**。下文的方法名、字段名、设置项名都是草案，实现时可以调整，但语义按本文。

## worktree 是什么

一个 git 仓库由三部分组成：对象库和分支（`.git/objects`、`.git/refs`），一个工作目录，以及这个目录自己的 HEAD 和暂存区。`git worktree add <路径> -b <分支>` 会再建一个工作目录，它有自己的 HEAD 和暂存区，但和主目录共用对象库和分支。由此：

- 受版本管理的文件会完整检出一份，历史不复制，所以创建快、占用小。
- 被忽略的文件（`node_modules`、`.env`、构建产物）不会出现，新 worktree 往往要初始化才能跑。
- 在 worktree 里提交，主目录立刻能看到那条分支；“合并回来”就是一次普通的 merge。
- 同一条分支不能同时检出在两个 worktree 里。
- 只隔离文件，端口、数据库、凭据、远程仓库都是共用的，不是安全沙箱。

## 已实现：P1 只读

- 协议：`git.repositories`、`git.status`、`git.diff`、`git.log`（含单文件历史）、`git.commitDiff`，全局事件 `git_changed { repoRoot }`；能力 `git`、`git.commitDiff`。
- backend `git.ts`：仓库发现（cwd 所在仓库加 cwd 下的仓库）、`status --porcelain=v2`、diff 复用 `FileDiff`、能识别 linked worktree 的主仓库（`GitStatus.worktreeOf`）。
- 前端 `GitTab.tsx`：单仓库和多仓库分组、分支和上游、领先 / 落后、冲突 / 已暂存 / 未暂存 / 未跟踪分组、提交历史分页和展开、单文件历史；页面可见时 10 秒轮询兜底。

## 概念模型

```
项目（左栏一组）
 ├─ 主目录          ── 会话 A、会话 B
 ├─ ⑂ argon/oauth   ── 会话 C（实现）、会话 D（审查）
 └─ ⑂ argon/fix-ws  ── 会话 E
```

三层身份，不能混用：

- **逻辑项目**：左栏的一组，偏好的归属。一个项目目录下可能有多个仓库，所以项目不等于仓库。
- **仓库**：以规范化后的 `git rev-parse --git-common-dir` 识别，也是写锁的范围。不按目录父子关系或分支名猜。
- **工作区（检出目录）**：会话 cwd、文件面板、终端、git 状态的归属。主目录也是一个工作区。

**清单**：backend 在 `$ARGON_HOME/worktrees.json` 记录自己创建的 worktree：

```ts
interface WorktreeRecord {
	id: string;
	repo: string; // 规范化的 git common dir
	path: string;
	branch: string; // 创建时的分支
	base: { ref: string; commit: string }; // 起点
	createdAt: number;
	createdBy: "user" | "agent";
	port?: number; // ARGON_PORT 起始值，见“初始化”
	merges?: { target: string; sourceHead: string; result: string; mode: "merge" | "squash" | "ff"; at: number }[];
	hidden?: boolean;
}
```

当前 HEAD、分支、locked / prunable 等每次从 `git worktree list --porcelain` 重新读，不存。是否由 Argon 创建只看清单，不看路径在不在默认根目录下（同 D53 第 4 条）。`merges` 用来在 squash 合并后判断成果是否已合入：squash 之后原分支的提交不在目标分支的祖先里，`git branch --merged` 判断不了。

## backend 实现要点

- 用 `execFile("git", ["-C", cwd, ...])`，不经过 shell；`GIT_TERMINAL_PROMPT=0`；删掉继承来的 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR`、`GIT_INDEX_FILE`。
- 轮询类读操作加 `--no-optional-locks`，不和用户自己的 git 抢 `index.lock`。
- 用户给的路径前加 `--`；分支名先过 `git check-ref-format --branch`。
- 同一仓库的写操作（包括 worktree 增删、合并、切分支）走一个按仓库分键的互斥锁串行执行。
- 超时：读 10 秒，worktree 增删 30 秒，合并和推拉 60 秒；输出上限 4 MiB，单个文本文件 diff 超过 4 MiB 不显示，含 NUL 视为二进制。界面要说明哪些没显示，不能把缺失的统计显示成 0。
- `git merge-tree --write-tree` 需要 git ≥ 2.38。低于这个版本时不声明合并预检能力，合并入口只提供开 PR。
- 写操作结束后主动发 `git_changed`；会话里改文件的工具结束时也发一次。worktree 列表变化同样用 `git_changed { repoRoot }`（主仓库的根）。

## 设置（草案）

全局 `ArgonSettings.git`：

| 字段                     | 默认                 | 说明                                                                                |
| ------------------------ | -------------------- | ----------------------------------------------------------------------------------- |
| `worktrees.enabled`      | `true`               | 总开关。关闭时不显示任何 worktree 界面，backend 不扫描 worktree，agent 工具也不加载 |
| `worktrees.agentTool`    | `false`              | 允许 agent 创建 worktree，见“agent 工具”                                            |
| `worktrees.root`         | `~/.argon-worktrees` | worktree 根目录                                                                     |
| `worktrees.branchPrefix` | `argon/`             | 新分支前缀                                                                          |

项目私有设置 `ArgonProjectSettings.worktree`：`root?`、`branchPrefix?`（覆盖全局）、`setup?: string`（setup 命令）、`include?: string[]`（补充复制的文件模式，和 `.worktreeinclude` 取并集）、`mergeMode?: "merge" | "squash"`（上次选择的合并方式）。

根目录校验：拒绝 `$ARGON_HOME` 及其子目录、路径中含 `PROTECTED_NAMES`（`.git`、`.argon`、`.pi`）的位置、已登记项目目录及其内部、`/` 和 home 本身。

## 协议草案

全部是新增方法、可选字段、新能力，不升 `PROTOCOL_VERSION`。旧 backend 没声明的能力，前端隐藏对应入口，保持只读体验。

| 阶段 | 能力            | 方法                                                                                          | 说明                                                                                         |
| ---- | --------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| G1   | `git.write`     | `git.stage` / `git.unstage { repoRoot, paths }`                                               |                                                                                              |
| G1   | `git.write`     | `git.discard { repoRoot, paths }`                                                             | 破坏性，前端必须二次确认；未跟踪文件移进系统废纸篓（做不到时明确说永久删除）                 |
| G1   | `git.write`     | `git.commit { repoRoot, message, amend?, noVerify? }`                                         | 默认只提交暂存区；有 `MERGE_HEAD` 时完成合并提交；未信任项目且未传 `noVerify` 时返回需要确认 |
| G1   | `git.write`     | `git.commitMessage { repoRoot }`                                                              | backend 用当前模型基于**已暂存**内容生成说明，不送未选中的文件                               |
| G1   | `git.write`     | `git.branches { repoRoot }`                                                                   | 本地和远程分支，标出已被哪个 worktree 检出                                                   |
| G1   | `git.write`     | `git.checkout { repoRoot, branch }` / `git.createBranch { repoRoot, name, from?, checkout? }` | 工作区不干净时拒绝，返回 `dirty`，前端给“在新 worktree 中打开”                               |
| G1   | `git.remote`    | `git.fetch` / `git.pull` / `git.push { repoRoot }`                                            | pull 只做 `--ff-only`，不能快进时报告，不自动 merge 或 rebase                                |
| G2   | `git.compare`   | `git.compare { repoRoot, target? }`                                                           | 默认目标是上游的默认分支或 `base.ref`；返回共同祖先、领先 / 落后提交数、文件统计             |
| G2   | `git.compare`   | `git.compareDiff { repoRoot, target, path? }`                                                 | 共同祖先 → 当前 HEAD 的 diff，返回 `FileDiff[]`                                              |
| G3   | `git.worktrees` | `git.worktrees.list { repoRoot }`                                                             | 含外部创建的；每项带 `managed`（是否在清单里）、分支、HEAD、是否脏、`hidden`                 |
| G3   | `git.worktrees` | `git.worktrees.create { repoRoot, requestId, name?, branch?, base? }`                         | 返回 `WorktreeRecord`；同一 `requestId` 重复调用返回同一结果                                 |
| G3   | `git.worktrees` | `git.worktrees.inspect { path }`                                                              | 移除前检查，见“移除”                                                                         |
| G3   | `git.worktrees` | `git.worktrees.remove { path, deleteBranch?, discard? }`                                      | 只对 `managed` 的有效                                                                        |
| G3   | `git.worktrees` | `git.worktrees.setHidden { path, hidden }`                                                    | 只影响显示                                                                                   |
| G4   | `git.merge`     | `git.mergePreview { source, target }`                                                         | 返回提交数、文件统计、是否冲突及冲突文件、两端 HEAD                                          |
| G4   | `git.merge`     | `git.merge { source, target, mode, expect }`                                                  | `expect` 是预览时的两端 HEAD，不一致就拒绝，要求重新预览                                     |
| G4   | `git.merge`     | `git.syncFromTarget { path, target }`                                                         | 在 worktree 里把目标分支合进来（反向合并）                                                   |
| G4   | `git.merge`     | `git.abortMerge { path }`                                                                     |                                                                                              |
| G4   | `git.pr`        | `git.pr.create { path, title, body, base, draft? }`                                           | 需要 `gh` 已安装并登录                                                                       |

`source` / `target` 用 `{ path, branch }` 表示：哪个工作区、哪条分支。会话本身不需要新方法，`sessions.create { cwd }` 传 worktree 路径即可。

初始化进度用全局事件 `worktree_setup { path, state: "running" | "done" | "failed" | "skipped", terminalId? }`。

## Git 面板（G1、G2）

```text
 文件    Git    终端
 ───────────────────────────────────────
 ⑂ argon/oauth ▾              ↑2 ↓1  ↻ ···
 ┌─────────────────────────────────────┐
 │ → main · 3 个提交 · 12 个文件 +310 −82 │
 │                       [审查] [合并] │
 └─────────────────────────────────────┘
 更改 6       历史
 ━━━━━━
 ┌────────────────────────────────────┐
 │ 提交说明…                    ✧ 生成 │
 └────────────────────────────────────┘
 [           提交已暂存的 2 个文件   ▾ ]
 ⌄ 已暂存                         2  −
   app.ts                      +8 −2 M
 ⌄ 更改                           3  ＋
   GitTab.tsx                 +42 −9 M
 ⌄ 未跟踪                         1  ＋
   worktree.ts                       U
```

- **工具栏**：分支名打开分支选择器（切换、新建、“在新 worktree 中打开”）；上游领先 / 落后和刷新常驻；fetch / pull / push、新建 worktree 放进菜单。合并进行中时优先显示合并状态和可用操作（完成提交、中止）。
- **成果条**：当前分支相对目标分支的累计变化，工作区干净时也显示。它和“相对上游的同步状态”是两组信息，不混用。主目录在默认分支上时不显示。
- **更改 / 历史分成两个标签**，各自保留筛选、滚动位置和当前文件。状态刷新不重拉历史首页；HEAD 或 refs 变化时才刷新历史。
- **文件行**：悬浮或键盘聚焦时显示暂存 / 取消暂存 / 丢弃；支持多选和批量操作。同一文件可能同时出现在已暂存和未暂存两组，总数按路径去重。差异块级暂存后做。
- **提交框**：默认只提交暂存区；暂存区为空时询问“暂存全部并提交？”，列出影响范围，不静默执行。
- **审查视图**：从成果条或会话标题栏的 `+N −M` 进入。多文件连续滚动，可折叠、标记已查看、跳到下一个文件；评论跨文件累积后一次发给 agent（复用 [editor.md](editor.md) 二期的行评论）。范围：

| 范围         | 比较                          | 备注                           |
| ------------ | ----------------------------- | ------------------------------ |
| 未提交       | HEAD → 工作区，另列未跟踪     |                                |
| 已暂存       | HEAD → 暂存区                 | 首次提交以空树为基线           |
| 相对目标分支 | 共同祖先 → HEAD               | 未提交的另列，不冒充已提交成果 |
| 本轮         | 复用 `turn-diff.ts` 的净 diff | bash 的改动不计入，界面注明    |

- 先按职责拆分 `GitTab.tsx`（工具栏、更改、历史、审查、共享查询），再加功能。

## worktree 生命周期（G3、G4）

### 创建

```text
 ┌──────────────────────────────────────────┐
 │ 帮我实现 OAuth 登录…                      │
 │ ＋   模型 ▾    思考强度 ▾              ↑ │
 └──────────────────────────────────────────┘
   Argon ▾       当前目录 ▾
                 ┌──────────────────────────┐
                 │ ✓ 当前目录               │
                 │   新 worktree            │
                 │     从 main @ 943cb45    │
                 │     分支 argon/oauth-login│
                 │ ── 已有 worktree ─────── │
                 │   argon/fix-ws           │
                 └──────────────────────────┘
```

1. 选择器只在总开关打开且当前项目是 git 仓库时出现；无文件夹会话不出现。多仓库项目先选目标仓库，新会话只看得到这个仓库的 worktree（限制，见“以后再定”）。
2. 选“新 worktree”只记意图。分支名在草稿阶段由提示词前几个词生成 slug，可编辑；重名时加 `-2`。
3. 发送时前端调 `git.worktrees.create`（带 `requestId`），backend：`git worktree add -b <分支> <路径> <起点>` → 复制文件 → 写清单 → 启动 setup（不等它结束）。前端再用返回的路径 `sessions.create`，然后发消息（带 `clientMessageId`）。
4. 失败时保留草稿；已建好的 worktree 保留，重试用同一个 `requestId`，backend 返回已有结果。
5. 目标分支已被别的工作区检出时，引导打开那个工作区，不重复检出。
6. 同一目录已有会话在运行时，在选择器旁轻提示“该目录有会话在运行”，不阻止。

### 初始化

- **复制文件**：读主目录的 `.worktreeinclude` 和项目设置的 `include`，只复制**被 git 忽略且匹配**的文件；跳过符号链接，不覆盖已存在的文件。不默认复制任何文件。
- **setup 命令**：只用项目私有设置里的 `setup`。仓库里有 `.codex/`、`.paradev/config.json`、`conductor` 一类配置时，项目设置页可以显示“发现 setup 配置，导入？”，由用户确认后写进私有设置。setup 在该工作区新开的终端标签里运行，环境变量带 `ARGON_ROOT_PATH`（主目录）、`ARGON_WORKSPACE_PATH`、`ARGON_PORT`。agent 不等 setup 结束就开始；setup 失败时在会话顶部提示，可看日志、重试、跳过。
- **端口**：每个 Argon 创建的 worktree 分配 10 个端口（`ARGON_PORT` 到 `ARGON_PORT+9`），记进清单，注入该工作区的终端和 bash 工具环境。分配范围和冲突检测在 G4 实现时定。

### 提交

agent 只改文件（沙箱禁止写 `.git`，worktree 的提交会写主仓库的 `.git/objects`，同样被禁止）。提交由用户在 Git 面板完成。仓库 hooks：已信任项目照常执行；未信任项目弹确认，可选“跳过 hooks 提交”（`--no-verify`）。

### 合并

```text
 合并工作区
 argon/oauth  →  main（主目录）
 3 个提交 · 12 个文件 · +310 −82
 ✓ 来源没有未提交的改动
 ✓ 主目录干净且在 main 上
 ✗ 预检发现 2 个文件冲突
   [在 worktree 里解决冲突]
 合并方式  [ Merge commit ▾ ]
 ☐ 合并后移除工作区   ☐ 同时删除分支
                         [取消] [合并]
```

1. `git.mergePreview`：检查来源没有未提交改动；找到检出目标分支的工作区（通常是主目录），检查它干净；用 `git merge-tree --write-tree <target> <source>` 预检冲突。
2. 无冲突：在目标工作区执行合并。默认 `merge --no-ff`，可选 squash（`merge --squash` 后由 backend 提交，说明默认取来源分支的提交标题列表），能快进时可选 fast-forward。上次的选择记进项目设置。执行前用 `expect` 复核两端 HEAD，变了就要求重新预览。成功后在清单的 `merges` 里记一条。
3. 有冲突：按钮变为“在 worktree 里解决冲突”，调用 `git.syncFromTarget`，在 worktree 里执行 `git merge <target>`。worktree 进入合并中状态，Git 面板显示冲突文件，并提供“让 agent 解决冲突”：在该工作区的会话（没有就新开一个）发一条预设消息，列出冲突文件。agent 改完文件后，用户在 Git 面板提交以完成合并，然后回到第 1 步，这次一定没有冲突。随时可以“中止合并”（`git merge --abort`，只影响 worktree）。
4. 合并和清理分开报告。合并成功、清理失败时，保留现场，重试清理不会重新合并。
5. 有远程仓库和 `gh` 时，菜单里另有“推送并创建 PR”，标题和描述可由模型生成。

### 移除

关闭会话、归档会话、隐藏工作区、移除目录、删除分支是五个独立动作。归档会话不碰目录。“移除工作区”时 `git.worktrees.inspect` 返回检查结果，前端展示路径、分支、未提交文件、未合并提交、受影响的会话和终端：

| 检查结果                                           | 行为                                                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 主目录，或不在清单里（外部创建）                   | 不能移除，只能隐藏                                                                                         |
| 有会话在运行、子代理在后台写、待决审批             | 拒绝；不能只看当前客户端是否在线                                                                           |
| 有打开的终端或未保存的编辑                         | 先关闭或处理，再复核                                                                                       |
| 有未提交或未跟踪文件                               | 拒绝普通移除，要用户明确选“放弃这些改动”（`discard`）；另提示被忽略的文件（如复制进来的 `.env`）也会一起删 |
| 有未合并的提交（按祖先关系和清单的 `merges` 判断） | 提示；默认保留分支                                                                                         |
| 干净、空闲、已合并或无新提交                       | 可移除，删分支单独勾选                                                                                     |

执行顺序：卸载该目录下的会话 → 复核（分支、HEAD、状态没变）→ `git worktree remove`（只有 `discard` 时加 `--force`）→ 按选择 `git branch -d`（已合并）或 `-D`（用户确认过未合并）→ 删清单条目。

移除后聊天记录保留；打开时 cwd 不存在，只读查看。分支还在时提供“重新创建工作区并继续”，说明未提交的文件无法恢复。

## 左栏

```text
 ⌄ Argon                            ＋
     修复消息渲染
     ⌄ ⑂ argon/oauth                ＋
         ● 实现 OAuth 登录
           审查登录流程
     › ⑂ argon/fix-ws               2
 ⌄ Other Project                    ＋
```

- 项目下面有 worktree 时才多一层；主目录的会话仍直接放在项目下。
- 归组依据：会话 cwd 等于 `git.worktrees.list` 返回的某个路径，就挂到那个 worktree 分组。只做相等比较，不对路径做前缀判断或拼接（边界规则 1）。
- 分组上显示分支名、运行中 / 等待审批 / 有待审查改动的状态；菜单：在此新建会话、打开终端、在编辑器中打开（远程 backend 时隐藏）、审查、合并、复制分支名 / 路径、隐藏、移除。
- 外部创建、还没有会话的 worktree 不自动出现在左栏，只在输入框的“已有 worktree”里列出。

## agent 工具（G3 之后，默认关闭）

以 inline extension `argon-worktree` 实现，只在 `worktrees.enabled && worktrees.agentTool` 时加载；关闭时工具不注册，系统提示词里不出现 worktree。开关切换对新会话生效。

- `start_worktree_session { task, name?, base? }`：新建 worktree（`createdBy: "agent"`），在其中开一个新会话，把 `task` 作为第一条消息发出。返回 `{ path, branch, sessionPath }`。新会话出现在左栏，用户可以点进去接手。不切换当前会话的 cwd。
- `list_worktrees {}`：只读，列出当前仓库的 worktree 和各自的分支、是否脏。
- 不提供提交、合并、移除。
- 审批：`start_worktree_session` 走 `argon-permissions` 正常询问，auto 模式下放行；`list_worktrees` 视为只读工具。
- 工具说明限定：只在用户要求并行或隔离工作、或项目指令要求时调用；用户只说“建个分支”“修个 bug”时不用。
- 子会话结束时是否通知父会话，G5 随子代理隔离一起定。

## 远程 backend

所有 git 操作都在 backend，路径属于 backend 所在机器，本机、SSH、WSL 用同一套实现。worktree 根目录默认是 backend 机器上的 `~/.argon-worktrees`。远程时隐藏“在 Finder / 编辑器中打开”。

## 分阶段

| 阶段               | 范围                                                                                                           | 验收场景                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| G1 写操作          | 拆分 GitTab；暂存 / 取消 / 丢弃、提交、AI 说明、分支切换和新建、fetch / pull / push、hooks 与信任              | 同一文件部分暂存，只提交选中的内容；工作区不干净时切分支被拒绝并给出出口；旧 backend 仍是只读面板                                        |
| G2 审查            | 成果条、`git.compare`、连续审查、标题栏 `+N −M` 进入审查、本轮范围                                             | 分支已提交且工作区干净时仍能审查全部成果；评论跨文件累积后一次发出                                                                       |
| G3 worktree 最小版 | 两个开关、输入框选择器、发送时创建、`.worktreeinclude`、清单、左栏分组、同一工作区多会话、安全移除、agent 工具 | 两个任务在两个 worktree 并行；断线重试不重复创建也不重复发消息；有未提交改动时移除被拒绝；移除后聊天记录可读；总开关关闭时界面与现在一致 |
| G4 交付            | setup 命令和导入、端口、合并预检、合并、反向合并与让 agent 解冲突、开 PR                                       | 目标分支变化后旧预览无法执行；冲突在 worktree 里由 agent 解决后合并成功，主目录从未进入合并中状态；合并成功清理失败可单独重试            |
| G5 进阶            | 子代理在 worktree 里隔离运行（D47 后续）、Handoff、带入未提交改动、快照与回收、模型起分支名                    | 同一任务多个子代理独立尝试，只合入选定方案，其余不会被误删                                                                               |

## 以后再定

- 多仓库项目：一次为多个仓库各建一个 worktree，会话 cwd 指向哪里。
- Handoff：把运行中的会话连同代码在主目录和 worktree 之间迁移，要处理分支占用、未提交改动、终端和 pi 运行时的 cwd。
- 快照与自动回收：先有可靠的恢复，才考虑按数量或时间回收。
- 端口分配的范围、和系统已占用端口的冲突检测。
- 子会话结束时如何通知创建它的会话。
- 大仓库下 `status`、`compare` 的性能和文件数上限。

## 调研（2026-12-12）

依据官方文档，未逐一实机验收。Codex、Claude Code 桌面版有部分页面内容是摘要，细节可能有偏差。Vibe Kanban 已宣布停止维护，Crystal 已废弃（改名 Nimbalyst），Superset 已改名 Paradev。

| 产品        | 单位               | 位置                                   | 分支                                      | 初始化                                                                 | 成果回流                                                      | 清理                                                           |
| ----------- | ------------------ | -------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------- |
| Codex       | 对话               | `$CODEX_HOME/worktrees`                | detached HEAD，需要时“Create branch here” | 新 worktree 自动跑 setup；`.worktreeinclude`                           | Handoff（对话和代码在本地 / worktree 间迁移）；提交、推送、PR | 保留最近 15 个，删前存快照可恢复                               |
| Claude Code | 会话               | `<仓库>/.claude/worktrees/<名字>`      | `worktree-<名字>`，桌面可设前缀           | 不提供，`.worktreeinclude`；可用 hook 接管创建                         | 桌面：diff 评论、PR、CI 自动修复、自动合并                    | 退出时判断：干净且未命名直接删，有成果询问，别的会话在用就保留 |
| Conductor   | 工作区（= 分支）   | `~/conductor/workspaces/<仓库>/<名字>` | 新分支，agent 第一轮后起名                | setup / run / archive 脚本存本机；默认复制 `.env*`；每工作区 10 个端口 | diff → PR → 合并 → 归档                                       | 归档前跑 archive 脚本                                          |
| Paradev     | 工作区             | `<根>/<项目>/<分支>`                   | 从提示词或 issue 生成                     | 仓库内 `.paradev/config.json` 加本地覆盖                               | diff 选行发给 agent；应用内合并 PR                            | “已删除”列可恢复已提交内容                                     |
| Vibe Kanban | 工作区（可多仓库） | 系统临时目录                           | `vk/<id>-<slug>`                          | setup / cleanup 脚本                                                   | PR、rebase、“Merge”是把目标分支合进工作分支                   | 删除时保留分支                                                 |
| Pane        | Pane（一个功能）   | 未写明                                 | 一功能一分支                              | 默认复制 `.env`；每 Pane 10 个端口                                     | 快捷键提交、rebase、合并                                      | 归档保留分支；目录分批删除，失败可重试                         |
| GitButler   | 分支               | 不用 worktree                          | 一个目录叠加多条分支                      | 不需要                                                                 | 提交时选改动归属的分支                                        | —                                                              |

Claude Code 的 agent 工具：`EnterWorktree` 建 worktree 并把**当前会话**的 cwd 切过去，`ExitWorktree` 切回并可选删除；工具说明限定只在用户或项目指令明确提到 worktree 时使用。子代理可在定义里写 `isolation: worktree`。Argon 不切当前会话 cwd 的理由见 D54 第 11 条。

来源：[Codex worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)、[Codex local environment](https://learn.chatgpt.com/docs/environments/local-environment)、[Claude Code worktrees](https://code.claude.com/docs/en/worktrees)、[Claude Code desktop](https://code.claude.com/docs/en/desktop)、[Conductor](https://www.conductor.build/docs/)、[Paradev](https://docs.paradev.com/workspaces)、[Vibe Kanban](https://vibekanban.com/docs/workspaces/git-operations.md)、[Pane](https://github.com/greenfield-inc/Pane)、[Claude Squad](https://github.com/smtg-ai/claude-squad)、[GitButler](https://docs.gitbutler.com/parallel-branches)。
