# 无文件夹会话

决策见 [D53](decisions/D53-folderless-sessions.md)。本文写协议草案、目录与清单格式、删除流程和调研记录。

## 目录

- 根目录：设置项 `folderless.root`；没设置时取 `ARGON_DOCUMENTS_DIR`（桌面版 main 用 `app.getPath("documents")` 设置），存在就用 `<文档>/Argon`，否则用 `$ARGON_HOME/workspaces`。
- 会话目录：`<根>/<YYYY-MM-DD>/<HHmm>`，按 backend 所在机器的本地时间。重名时加 `-2`、`-3`。用不带 `recursive` 的 `mkdir` 原子地占用名字，日期目录用 `recursive` 创建。
- 清单：`$ARGON_HOME/folderless.json`，记录 `{ dirs: { [realpath]: { createdAt } } }`。写入前加文件锁，先写临时文件再 rename。只有清单里的目录才会被识别为无文件夹会话、才可能被删除。
- macOS 上，backend 第一次访问 `~/Documents` 时会弹系统授权（TCC）。

## 协议草案

都是新增内容，不升 `PROTOCOL_VERSION`。只有声明了能力 `sessions.folderless` 的 backend，前端才使用下面这些。

```ts
// sessions.create：cwd 与 folderless 二选一
"sessions.create": { params: { cwd: string } | { folderless: true }; result: SessionSnapshot };

// 会话列表和状态里的标记，由 backend 用清单判断
interface SessionSummary { /* … */ folderless?: true }
interface SessionState { /* … */ folderless?: true }

// 删除前的确认信息
"sessions.folderlessInfo": {
	params: { sessionPath: string };
	result: { dir: string; files: number; bytes: number; sharedWith: number }; // sharedWith > 0 表示这次删除会话不会删除目录
};

// EnvironmentInfo
folderlessRoot?: string; // 只用于显示和设置页
```

`EnvironmentInfo.scratchDir` 不再提供。旧前端拿不到这个字段时，会隐藏“无文件夹”入口，这本来就是它能处理的情况，所以不算破坏兼容。旧前端连上新 backend 时，无文件夹会话会显示成按日期命名的普通项目，可以接受。

`folderlessInfo` 统计文件数和大小时设上限（例如最多遍历 10000 个文件或 2 秒），超出就返回下限，并带 `truncated: true`。

## 删除流程

在 `registry.delete()` 删除会话文件、清理上传文件之后：

1. 用清单判断会话的 cwd 是否是无文件夹目录，不是就结束。
2. 在 `sessionIndex.list()` 里查还有没有别的会话的 cwd 指向这个目录（子代理会话不算，它们跟着父会话），还有就结束。
3. 安全检查：`realpath` 之后，路径严格位于当前根目录或清单中的某个历史根目录之下，不等于根目录，也不是任何已登记项目的目录或其祖先。不满足就记日志并结束，不抛错（会话已经删掉了）。
4. `fs.rm(dir, { recursive: true })`（不跟随符号链接），然后从清单里移除这个目录；如果日期目录空了，就 `rmdir` 它。
5. 删除失败（例如文件被占用）时保留清单记录，交给启动时的孤儿回收重试。

还没发过消息的空会话被卸载或删除时，如果目录仍为空，就直接 `rmdir` 并移出清单。

孤儿回收在 backend 启动时运行：清单里没有会话引用、并且 mtime 超过 24 小时的目录，走第 3、4 步。目录已经不存在的记录直接移除。

## 前端

- 项目选择器和侧栏里显示一个“无文件夹”入口和分组，按 `folderless` 标记归组，不再用 `cwd === scratchDir` 判断。
- 新会话草稿的 key 固定为 `new:folderless`。
- 删除确认框：普通会话保持现在的文案；无文件夹会话额外显示“同时删除文件夹 `<dir>`（N 个文件，X MB）”，`sharedWith > 0` 时改为“文件夹仍被其他会话使用，不会删除”，并注明“写到此文件夹之外的文件不受影响”。
- 设置 → 通用：“无文件夹会话的位置”，显示根目录并可修改（远端环境也适用，路径属于 backend 所在机器）。

## 实施

不沿用旧的共用 scratch 目录逻辑，直接删掉重写：`config.scratchDir`、`EnvironmentInfo.scratchDir`、`registry.isScratchDir`，以及前端所有 `scratchDir` 判断。

### backend

- 新模块 `backend/src/folderless.ts`，`FolderlessDirs` 类，是唯一一处知道目录规则的代码：
  - `load()`：读清单；`$ARGON_HOME/scratch` 存在且没登记时，按旧会话登记（`root` 记为 `$ARGON_HOME`）。
  - `root()`：设置项 `ArgonSettings.folderlessRoot`（空字符串或没设置时取默认），默认值见“目录”。
  - `create()`：建日期目录和会话目录，登记后返回 realpath。
  - `has(cwd)`：按 realpath 查清单。
  - `info(dir)`：统计文件数和大小（`lstat`，不跟随链接，有上限）。
  - `remove(dir, { onlyIfEmpty })`：做完“删除流程”第 3 步的检查后删除，再清掉空的日期目录。
  - `sweep(referenced)`：启动时回收孤儿目录。
  - 清单写入按 promise 链串行执行，先写临时文件再 rename。
- `validateFolderlessRoot(path, { home, argonHome, projects })`：必须是绝对路径；不能是文件系统根、home 或 home 的祖先，不能是 `$ARGON_HOME` 本身或其祖先，也不能是已登记项目本身或其祖先。`settings.update` 修改 `folderlessRoot` 时用它校验，不合格返回 `bad_request`。删除时再用其中的根目录检查（不含 `$ARGON_HOME` 这一条，旧目录的根就是它）校验每条记录的 `root`。
- `SessionRegistry`：
  - 持有 `FolderlessDirs`，启动后异步执行 `sweep`。如果会话列表读取失败，这次就跳过，不回收。
  - 信任判断和 `loadWithResources` 改用 `folderless.has(cwd)`：判定为不需要信任。
  - `list()` 给无文件夹会话加 `folderless: true`。
  - `delete()`：删除会话文件后调用 `releaseFolderless(cwd)`，引用数为 0 时删除目录；失败只记日志。
  - `unload()`：没有会话文件的空会话卸载后，调用 `releaseFolderless(cwd, { onlyIfEmpty: true })`。
  - 引用数 = `sessionIndex.list()` 里 cwd 相同的会话（不含子代理会话）+ 已加载、还没有会话文件、cwd 相同的会话。
- `ManagedSessionDeps.isFolderless(cwd)`：构造时写入 `SessionState.folderless`。
- server：`sessions.create` 接受 `{ folderless: true }`；新增 `sessions.folderlessInfo`；能力 `sessions.folderless`；`EnvironmentInfo.folderlessDefaultRoot`。
- desktop main：给 backend 传 `ARGON_DOCUMENTS_DIR = app.getPath("documents")`。

### 前端

- `lib/folderless.ts`：常量 `FOLDERLESS`（新会话目标和侧栏分组的 key，不是路径），`targetOf(session)` 对无文件夹会话返回 `FOLDERLESS`，否则返回 cwd。
- `SessionMirror.create(params)` 直接透传 `sessions.create` 的参数。
- `newSession(target)` / `createSession(target)` 的目标可以是 `FOLDERLESS`；`currentProject()`、Composer 的 `/new`、`draftKey` 改用 `targetOf`。
- `groupByProject` 按 `targetOf` 分组；侧栏在有能力时固定显示“无文件夹”分组，右键菜单只保留“新会话”。
- `ProjectPicker`、`Welcome`、`projectTitle` 改用 `folderless` 标记和能力判断。
- 删除确认框：会话是无文件夹会话时，调用 `sessions.folderlessInfo` 显示目录信息。
- 打开设置时，当前会话是无文件夹会话就不带项目范围。
- 设置 → 通用：“无文件夹会话的位置”输入框，placeholder 显示默认根目录。

### 测试

- `folderless.test.ts`：命名和重名处理、清单读写、`remove` 的各项拒绝条件（根目录本身、根目录之外、符号链接、项目目录、清单外目录）、空目录模式、日期目录清理、`sweep` 的引用和时间条件、旧目录登记。
- registry：删除最后一个引用时删目录、仍有 fork 引用时保留、空会话卸载后删除空目录、`folderless` 标记。
- `validateFolderlessRoot` 的各种拒绝情况。

## 调研（2026-12-12）

|            | Codex 桌面版                             | Claude 桌面版（Code 页签）                                                           |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| 入口       | “This computer” / New chat               | “No folder”                                                                          |
| 粒度       | 每个对话一个目录                         | 每个会话一个目录                                                                     |
| 位置       | `~/Documents/Codex/<日期>/<prompt 首词>` | `~/Library/Application Support/Claude/scratch-workspaces/<id>/scratch-<日期>-<hash>` |
| 配置       | `[desktop] projectlessWorkspaceRoot`     | 无                                                                                   |
| 清理       | 未见                                     | 会话结束或删除时删除                                                                 |
| 项目上下文 | AGENTS.md 等只从项目主目录读取           | CLAUDE.md、agents、`.mcp.json` 都不加载                                              |
| 产物       | 目录本身可见                             | 应用内预览网页、图片、PDF                                                            |

以上大多来自用户提交的 issue，不是官方文档：

- [openai/codex#52386](https://github.com/openai/codex/issues/52386)
- [openai/codex#50709](https://github.com/openai/codex/issues/50709)
- [Projects and chats](https://learn.chatgpt.com/docs/projects)
- [anthropics/claude-code#95485](https://github.com/anthropics/claude-code/issues/95485)
- [anthropics/claude-code#105076](https://github.com/anthropics/claude-code/issues/105076)
- [anthropics/claude-code#101075](https://github.com/anthropics/claude-code/issues/101075)
