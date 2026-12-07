# 右侧面板

日期：2026-11-29。状态：**设计已定；R0–R3 已实现（2026-11-29），R4 未开始。** 决策摘要见 [D26](decisions/D26-side-panel.md)；本文保留细节、参考对照和剩余的待定项。标“草案”的协议在实现前还会细化。

## 目标

对话区右侧有一个可展开、可调宽度的面板，顶部用 tab 切换，形式上对标 Codex 和 Claude 桌面版。基础 tab：

| tab  | 内容                                                          | 依赖                             |
| ---- | ------------------------------------------------------------- | -------------------------------- |
| 文件 | 项目文件树；打开的文件（代码 / Markdown 预览）；该文件的 diff | 已有 `fs.listDir`、`fs.readFile` |
| Git  | 只读：当前分支、改动列表、diff、最近提交                      | [git.md](git.md) 的 P1           |
| 终端 | backend 机器上的交互式终端                                    | 新增 PTY（见下）                 |

以后可能增加：浏览器（预览 dev server）、side chat（不打断主对话的旁路提问）等。

## 实现前的状态（历史背景）

- `components/FilePanel.tsx` 加 `stores/file-panel.ts`，即 D22 的文件面板。只能从对话里的文件链接、工具行或改动列表打开；没有入口按钮，也没有文件树。
- 面板里有“文件 / 更改”两个内部 tab；宽度可拖动，存在 localStorage。
- `useFilePanel` 是全局单个 `file`，按 `sessionId` 判断是否显示，切换会话后就看不到了。
- backend 已有 `fs.listDir { path?, dirsOnly? }`（返回 `name / path / isDir`，目录在前），不过滤隐藏文件和 gitignore；`fs.readFile` 文本上限 1 MiB、图片 10 MiB。

## 结构草案

### 面板外壳

- 会话标题栏右侧加一个开关按钮和快捷键；面板在标题栏之下（沿用 D22，避开 Windows 的窗口按钮）。
- 面板顶部是 tab 栏，每个 tab 由一个注册项描述：`{ id, icon, title, available(env), component }`。backend 没有声明对应能力时（例如没有 git、没有 PTY），tab 不显示。
- 宽度可拖动，沿用现有 `ResizeHandle` 和最小宽度规则。窄屏（以后的手机端，见 [server.md](server.md)）改为覆盖在对话上方。
- `stores/file-panel.ts` 升级为 `stores/side-panel.ts`。
- **面板状态全局一份，内容跟着当前会话的 cwd**（2026-11-29 确定）：
  - 全局：是否展开、当前 tab、宽度。切换会话时面板保持原样，不跟着会话变。
  - 按 cwd：文件树的展开状态、打开的文件、Git 分组的折叠状态。切到另一个 cwd 的会话时，面板换成那个 cwd 的内容；切回来时恢复。
  - 没有会话（例如在欢迎页）时，面板不显示内容或整个隐藏。
  - 现在 `useFilePanel` 记录的 `sessionId` 改为记录 cwd。
- 对话里点文件链接时，展开面板并切到“文件”tab，现有 D22 行为不变。

### 文件 tab

- 上面是文件树，下面或右边是打开的文件。**可以同时打开多个文件，用二级 tab 切换**（2026-11-29 确定）；打开的文件按 cwd 保存（见“面板外壳”）。
- 文件树按需逐层加载 `fs.listDir`。仅隐藏 `.git`；Git 忽略的文件和目录（包括 `node_modules`）仍显示，名称置灰。backend 通过 `fs.tree.includeIgnored` 能力声明支持可选 `includeIgnored` 参数，返回条目的 `ignored` 标记；旧客户端仍沿用原来的过滤行为。
- 打开文件后的查看沿用现有 FilePanelContent：行号、高亮、Markdown 预览、从改动处打开时显示 diff。
- **把文件交给 agent**（2026-11-29 确定）：文件树里的文件或目录可以直接拖进输入框，在光标处插入 `@path` 引用，格式和现在上传文件后插入的引用一致（`Attachments.tsx`，含空格时加引号）。文件本来就在 backend 机器上，不需要上传。路径相对会话 cwd。拖入图片时作为图片附件（2026-11-29 确定），和从本机上传的图片一样直接发给模型，需要 backend 读出图片内容（`fs.readFile` 已支持 10 MiB 以内的图片）。
- **预览保持只读**。右键菜单管理文件及目录。新建、重命名、复制、移动和永久删除在 backend 的项目范围内执行。同一连接可在项目间剪切或复制，遇到重名可保留两者。桌面本机可使用系统回收站、文件管理器和默认应用，回收失败时需要再次确认方可永久删除。
- `fs.mutations` 是增量能力（与旧版文件管理的 `fs.manage` 分开声明）。变更后发送 `fs_changed`，文件树和预览收到通知后重新查询。写操作带操作 ID，当前 backend 进程保留最近 256 条操作或在途结果，客户端断线后可查询。后端重启或记录已被淘汰时，客户端提示先刷新目录核实。

### Git tab

**本阶段只做查看，不做任何 git 操作**（2026-11-29 确定）。暂存、提交、切换分支和 worktree 都推后，见 [git.md](git.md)。

- 显示当前分支（或 detached 的提交）、upstream 以及领先 / 落后的提交数。
- 改动列表：已暂存、未暂存、未跟踪分组显示；点开一个文件看它的 diff，复用 `DiffView`。
- 所需的 backend 方法只有 git.md P1 的 `git.status`、`git.diff`，以及刷新用的 `git_changed` 事件；`git.branches` 只在切换分支时才用到，这一阶段不需要。
- 不是 git 仓库，或 backend 上没有 git 时，tab 显示说明或者直接隐藏。
- **显示最近的提交记录**（2026-11-29 已实现）：每个仓库显示最近若干条提交（哈希、标题、作者、时间），只读。点击提交展开改动文件和 diff。backend 使用 `git.log { repoRoot, limit?, before? }` 和 `git.commitDiff { repoRoot, hash }`。

#### 一个目录下有多个仓库

常见结构：会话的 cwd 是一个普通目录（本身不是仓库，或者是一个很薄的仓库），下面并列放着前端、后端、移动端、小程序等多个独立仓库。agent 只在这个根目录打开。

- **VS Code 的做法（据其文档，未在本机核实）：** 打开文件夹时自动扫描子目录里的仓库，在源代码管理视图里每个仓库单独一节。相关设置有 `git.autoRepositoryDetection`、`git.repositoryScanMaxDepth`（默认 1 层）、`git.repositoryScanIgnoredFolders`（默认忽略 `node_modules`）、`git.detectSubmodules`。
- **Argon 的处理草案：**
  1. backend 新增 `git.repositories { cwd }`。返回的列表包括两类仓库：
     - cwd 所在的仓库：cwd 可能是仓库的子目录，用 `rev-parse --show-toplevel` 找到仓库根；
     - cwd 下面的仓库：按层扫描含 `.git`（目录或文件）的子目录，默认扫描 2 层（2026-11-29 确定），跳过 `node_modules` 等目录，设数量上限。
       submodule 也作为单独的仓库列出。
  2. `git.status`、`git.diff`、`git_changed` 都以仓库根而不是 cwd 为键（见 git.md 协议草案）。
  3. Git tab：只有一个仓库时直接显示，不加分组标题；有多个时每个仓库一个可折叠的分组，标题是相对 cwd 的路径加分支名，分组里是它自己的改动列表。
  4. 仓库列表在 backend 缓存，打开面板时和手动刷新时重新扫描。
  5. **子仓库在父仓库里隐藏**（2026-11-29 确定）：cwd 自己是仓库、下面又有独立子仓库（未登记为 submodule）时，父仓库的改动列表不显示这些子目录（否则会显示成未跟踪），它们的改动只在各自的分组里出现。
- 以后做 worktree 时，这种结构意味着一个“任务”可能横跨多个仓库，每个仓库各需一个 worktree。git.md 推后的部分要考虑这一点。
- 沙箱已经用 `/**/.git` 保护所有层级的 `.git`（`sandbox.ts`），子仓库的 `.git` 同样禁止 agent 写入，不需要额外处理。

### 终端 tab

- **PTY 在 backend 运行**，前端用 xterm.js 显示。本机、SSH、WSL、server 模式都是同一套实现。
- **生命周期独立于客户端**（CLAUDE.md 边界 6）：客户端断开后终端继续运行；backend 为每个终端保留一段输出缓冲，重连时补发。可以复用会话事件的 seq 思路，但终端输出不进会话的 reducer。
- **协议草案**（全部新增，加能力 `terminal`）：
  - `terminal.create { cwd, cols, rows } → { terminalId }`
  - `terminal.write { terminalId, data }`、`terminal.resize { terminalId, cols, rows }`、`terminal.close { terminalId }`
  - `terminal.list`、`terminal.attach { terminalId, sinceSeq? }`
  - 事件 `terminal_output { terminalId, seq, data }`、`terminal_exit { terminalId, code }`
- **原生依赖：** 实现使用 `@lydell/node-pty` 的 N-API 预编译包，桌面 Electron utilityProcess 和远程 Node 共用，不需要分别构建两种 ABI。远程运行包构建时检查原生模块加载；Windows 用 ConPTY。
- **权限：** 终端是用户自己在敲命令，不走 agent 的审批和沙箱。shell 用的环境和 agent 一致（`shell-environment.ts`）。
- **数量**（2026-11-29 确定）：每个 cwd 可以开多个终端，用二级 tab 切换。第一次切到终端 tab 时自动开一个，用“+”新建；backend 设总数上限。终端在用户关闭或 backend 退出之前一直存在，不随会话结束。
- **backend 重启**（2026-11-29 确定）：PTY 进程会随 backend 结束，无法保留，只保留输出记录。每个终端在 `$ARGON_HOME` 下保存最后一段输出（有上限，参考 howcode 的 20 万字符）。重启后以只读、置灰的方式显示并标注“已结束”，提供按钮在同一个 cwd 新开 shell。
- **agent 能否看到终端**（2026-11-29 确定，先做 B）：agent 不能主动读取终端。用户可以选中一段终端输出，拖进输入框或点“发送到对话”，作为附件随消息发出（发送时附上所在 cwd）。以后可能增加的两档：
  - C：给 agent 一个只读工具，读当前 cwd 下终端的最近输出。要先想清楚输出里有密钥时怎么办。
  - D：agent 在用户终端里执行命令。终端不在沙箱里，每次都必须审批。
- **大输出：** 输出按时间或字节合并后再发，避免慢链路上帧数过多；缓冲区有上限，超出后丢弃最旧的部分。
- **howcode 的做法（`desktop/terminal/`，提交 `194c132`）：** 用 node-pty，每个终端绑定到项目，打开会话后再绑定到该会话。输出记录保留最后 20 万字符并写到磁盘，应用重启后还能看到。另有 `pi-session` 启动模式，在终端里直接运行原版 pi TUI。没有发现让 agent 读取终端的工具。

### 以后的 tab

- **浏览器：** 只在桌面端可用（Electron `WebContentsView`）。backend 在远程时，要能访问远端 dev server，依赖 roadmap“远端 dev server 按需端口转发”。
- **side chat：** 不打断主对话的旁路提问。可能的做法：从当前会话 fork 一个临时会话，在面板里对话，不写回主会话。需要单独设计。

## 分阶段

- **R0 外壳（已完成）：** 面板开关按钮（⌘⌥B / Ctrl+Alt+B）、tab 栏、`side-panel` store，把现有文件面板迁进“文件”tab，行为不变。实现：`components/SidePanel.tsx`（tab 注册表 `sidePanelTabs`）、`stores/side-panel.ts`（全局 `open / tab / width` 存 localStorage 的 `argon.sidePanel`，按 cwd 的内容在 `byCwd`：打开的文件、展开的目录、Git 分组折叠、当前终端）。面板内按 Esc 收起面板。
- **R1 文件（只读，已完成）：** 文件树（Git 忽略条目可见并置灰）、多个打开的文件用二级 tab 切换、拖进输入框。实现：`components/FileTree.tsx`、`FilePanel.tsx` 的 `FilesTab`、`lib/file-drag.ts`；backend 为 `fs.listDir` 的 `tree` 参数（能力 `fs.tree`）。
- **R2 Git（只读，已完成）：** 对应 git.md 的 P1，含多仓库分组、最近提交及点击提交展开文件列表和 diff。实现：`components/GitTab.tsx`、`lib/unified-diff.ts`（统一 diff 转成 DiffView 的格式）；backend `git.ts`。历史详情用 `git.commitDiff` 能力独立协商。
- **R3 终端（已完成）：** backend PTY、协议、xterm.js、断线补发、原生模块打包；每个 cwd 多个终端、重启后保留输出记录、选中输出发进对话。实现：`components/TerminalTab.tsx`、`lib/composer-insert.ts`；backend `terminals.ts`。用 `@lydell/node-pty`，一份 N-API 预编译包同时适用于 Node 和 Electron，不存在两种 ABI 的问题。
- **R4：** 浏览器、side chat。

R1、R2、R3 之间没有依赖，R0 完成后可以并行。

## 收尾（2026-11-29）

- 已打开的代码、Markdown 和图片按同一机制自动刷新：同 cwd 活动、重连和可见轮询；读取去重，组件切换/断线后的过期响应不再更新视图。内容未变时保留原状态；内容变化不重复跳回原行号锚点。文件删除时显示错误，后续刷新可恢复。消息附带的更改快照仍保留原来的 diff。
- 历史提交详情：新增 `git.commitDiff { repoRoot, hash }` 与同名能力，返回提交 hash、可选第一父提交及统一 diff。只接受十六进制提交 hash；初始提交对空树，合并提交对第一父提交，不读取工作区或暂存区。结果沿用 4 MiB 输出、单文件 1 MiB 上限与截断提示，二进制/纯重命名/模式变更保留说明。前端逐个展开文件，旧 backend 不显示详情入口。HEAD 未变时刷新保留已加载的历史页。
- 文件树自动刷新：挂载或重连、同 cwd 会话工具结束或整轮结束时，合并触发根目录和已展开目录刷新；可见时每 10 秒轮询，返回页面时安排刷新，覆盖终端与外部编辑。并发请求按目录去重，保留展开状态和刷新期间已有条目；卸载后清理订阅和定时器。不新增协议或 backend watcher。
- 历史写盘：每终端串行异步原子替换，删除排在已有写入之后，关闭 backend 时等待最终保存；避免阻塞事件循环或关闭后历史被在途写入恢复。
- POSIX shell：spawn 前检查 shell 是可执行文件，跳过不存在或不可执行的 `$SHELL`，再尝试 `/bin/bash`、`/bin/sh`，不再依赖 node-pty 的异步启动错误触发回退。
- Git tab 改版（对标 VS Code）：列表与详情分开，点文件进入整页 diff（← 返回、上一个/下一个、Alt+↑/↓、Esc 先回列表），列表保持挂载，展开状态和上次查看的文件保留；工作区改动和提交里的文件共用同一种文件行（文件名、灰色目录、`+n −m`、状态字母，提交文件的 A/D/R 从 diff 头解析）；提交行改为提交图样式（圆点和竖线，HEAD 实心），标题在前，ref 精简为标签：远端同名分支并进本地分支（云图标），`<remote>/HEAD` 隐藏，超过两个折叠为 `+n`。远端名按 `<remote>/HEAD`、upstream 和 origin/upstream 推断（`lib/git-display.ts`），未做真正的多分支连线，需要时给 `git.log` 加可选的 `parents`。
- 刷新修正：文件树展开或收起不再触发全量刷新（`refresh` 经 ref 读取已展开目录）；请求进行中到达的刷新不再丢弃，而是结束后补跑一次（`coalescer`）。`fs.readFile` 新增可选 `ifChanged { size, modifiedAt }`，未变时只返回 `FileUnchanged`，轮询打开的文件（尤其图片）只花一次 stat；旧 backend 忽略该字段、照常返回内容，不升协议版本。
- 验证：全套测试 678 通过、4 跳过；类型检查、Biome 和桌面构建通过。终端测试包含本机真实 PTY 无效 `$SHELL` 回退、退出保存及写盘中关闭；刷新调度测试覆盖事件合并、cwd 隔离、可见轮询和清理；历史提交测试覆盖初始/合并/空提交、重命名、删除、二进制、超大 diff、无效 hash 及工作区隔离。实际点击验收已完成（隔离 backend、浏览器 1280×900 与 531×804）：Markdown/代码/图片自动更新，删除后重建恢复，代码内容变化不回跳锚点，历史第二页和展开状态跨轮询保留，初始提交内容不混入工作区，合并提交仅显示第一父提交之后的改动，二进制与纯重命名说明正确。backend 重启会丢弃未保存空会话；重新在同 cwd 建会话后文件 tab 恢复并读到最新内容。未验收打包后的应用、Linux / Windows 实机终端或真实远程连接。

## 文件树右键审查（2026-12-07）

对照 VS Code 源码，参考提交 [`190bbc94`](https://github.com/microsoft/vscode/tree/190bbc94cb50093fa94488884ad93e8fdd3fd3b8)：[内联命名](https://github.com/microsoft/vscode/blob/190bbc94cb50093fa94488884ad93e8fdd3fd3b8/src/vs/workbench/browser/parts/views/inlineEditInputBox.ts)、[新建 / 重命名 / 粘贴](https://github.com/microsoft/vscode/blob/190bbc94cb50093fa94488884ad93e8fdd3fd3b8/src/vs/workbench/contrib/files/browser/fileActions.ts)、[菜单可见条件](https://github.com/microsoft/vscode/blob/190bbc94cb50093fa94488884ad93e8fdd3fd3b8/src/vs/workbench/contrib/files/browser/fileActions.contribution.ts)。仅参考行为，未引入其代码。

| 操作                  | 审查结果                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新建文件 / 文件夹     | 修复只处理重命名 blur 导致空占位行不退出的问题。DOM 焦点离开时，空白或非法名称取消，有效名称提交；Enter 校验失败留在输入框，Escape 取消。                 |
| 命名焦点              | 窗口失焦保留输入；输入框自己的文字右键菜单不触发文件菜单；输入法 Enter 不提交；提交去重。连续点工具栏不会丢掉已输入的名称，后端报错可原地修改重试。       |
| 工具栏新建            | 使用当前选中目录或文件的父目录；无选中条目时使用项目根目录。                                                                                              |
| 重命名                | 文件初始只选主名；名称未变直接结束；成功后等待目录刷新再恢复到对应行的焦点。切换 cwd 清理旧编辑状态。                                                     |
| 复制 / 副本           | 复制粘贴自动生成不冲突的名称；选中目录向自身粘贴会在父目录建立副本；成功后展开目的目录。                                                                  |
| 剪切 / 移动           | Escape 清除剪切状态；同名仍需确认保留两者；取消或失败保留源文件，成功后清空剪贴板。父目录重命名 / 删除也清除受影响的子条目剪贴板，避免使用旧路径。        |
| 删除                  | 保持版本检查和确认；浏览器 / 远程永久删除，桌面本机优先回收站，失败后再次确认永久删除。                                                                   |
| 默认应用 / 文件管理器 | 默认应用改用 `projectFiles.open(cwd, path)`，由 main 验证项目范围和文件类型；可执行文件、符号链接和应用包不显示默认应用入口；文件管理器显示仍走专用接口。 |
| 其余菜单              | 复制路径、相对路径、添加到对话、下载、目录刷新及终端入口沿用现有协议；Git 历史入口增加 `git` 能力检查。                                                   |

回归：先启动 `npm run dev`，再运行 `npm run smoke:file-tree`。脚本连接本机开发 backend，在独立浏览器 profile 和临时项目中验证真实文件树及文件 IO，不创建会话或调用模型；默认 Windows Edge、其他平台 Chrome，可用 `ARGON_BROWSER_EXECUTABLE` 指定浏览器。Windows 本机已实测；桌面默认应用的路径限制由 `project-files.test.ts` 覆盖，未实测系统应用启动或回收站。shared 文件名测试同时覆盖 Windows / POSIX 规则，校验按 backend 的平台执行。

与 VS Code 的能力差距（多选、系统文件剪贴板、跨层级路径命名、文件操作撤销 / 重做等）记在 roadmap“文件操作进阶”。当前协议仍只接收单条目名称，写操作和本机能力的边界不变。

2026-12-07 合并上游 `d2223dd`：保留 `fs.tree.includeIgnored` 的能力协商、目录参数和 `ignored` 标记，新版与兼容文件树均显示并置灰 Git 忽略条目；文件管理协议、`isSymlink`、`literal` 及右键行为同时保留。新增 backend 回归验证忽略条目的创建 / 重命名及 `ignored`、`isSymlink` 共存；浏览器冒烟扩充为 21 组，覆盖忽略文件的显示、创建、重命名、复制粘贴及兼容文件树显示。Windows 本机类型检查和相关测试通过；上游 `git.test.ts` 的 worktree 路径分隔符断言和大 diff 清理目录 EBUSY 仍失败，已记入 roadmap。

## 待讨论（已定项保留作记录）

1. ~~面板状态按会话保存还是全局一份~~ 已定：全局一份，内容跟着当前会话的 cwd（见“面板外壳”）。
2. ~~文件树、Git、终端的作用范围~~ 已定：按 cwd（2026-11-29）。以下是当时的分析。
   - 分析：Argon 的“项目”本来就以 cwd 为键（`ProjectPrefs.cwd`，侧栏按 cwd 分组），没有 worktree 时，同一项目的会话 cwd 都相同，“按 cwd”和“按项目”是一回事。只有把“项目”定义成“同一仓库的所有 worktree”时才会更复杂，因为那需要先通过 git 识别仓库。
   - 结论：一律按 cwd 作为键。文件树和 Git 的内容、展开状态都按 cwd 保存；终端在 backend 也按 cwd 归属，同一 cwd 的会话看到同一组终端，不绑定到某个会话。以后的 worktree 会话 cwd 不同，自然各有一份。
3. ~~终端数量、backend 重启后是否恢复~~ 已定：每个 cwd 可以开多个，用二级 tab 切换；重启后只保留输出记录。
4. ~~agent 能不能看到终端~~ 已定：先只支持用户手动把选中的输出发进对话（B）；只读工具（C）和在终端执行命令（D）以后再议。文件树同样支持拖进输入框。
5. ~~文件 tab 是否允许编辑和保存~~ 已定：预览只读，目录和文件条目可通过右键管理。
6. ~~打开多个文件时用二级 tab 还是只保留一个~~ 已定：可以同时打开多个，用二级 tab 切换。
7. ~~窄屏下的展示方式~~ 已实现：对话区和面板所在的容器宽度不足 680px（42.5rem）时，面板覆盖对话区，标题栏开关仍可关闭；被覆盖的对话和拖动柄隐藏，tab 栏可横向滚动。
8. tab 栏是否允许用户调整顺序、隐藏不用的 tab，以及扩展能否注册自己的 tab（pi 扩展 UI 目前只有 widget）。
9. ~~Git tab 是否显示最近的提交记录~~ 已定：显示，点击提交查看文件列表和 diff 也已实现。
10. 多仓库目录：仓库数量上限的默认值，以及扫描深度是否允许按项目配置。（已定：默认扫描 2 层；子仓库在父仓库里隐藏。）
11. ~~从文件树拖入图片时插入 `@path` 还是作为附件~~ 已定：作为图片附件。
