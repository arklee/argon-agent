# 右侧面板代码编辑

日期：2026-12-07。状态：**一期已实现（2026-12-07），二期未开始。** 决策背景见 [D42](decisions/D42-code-editor.md)；面板外壳与原有文件 tab 规范见 [side-panel.md](side-panel.md)。

## 目标与分期

在保持 Argon "伴随 agent 的轻中度编辑"定位的前提下，将右侧面板的文件 tab 从只读升级为可编辑：

- **一期（文件编辑基础）**：用 CodeMirror 6 替换 `FilePanel.tsx` 里的 `CodeLines`，支持编辑、手动保存、纯内存草稿、脏状态提示，以及外部/Agent 修改时的冲突处理；旧 backend 与大文件自动只读降级。
- **二期（Diff / 行内评论发给 Agent）**：基于 CM6 的 Gutter / Decoration（以及 Git tab 的 diff 视图），支持对单行或行范围写评论并汇总发给当前会话的 agent。
- **后续（独立收口任务）**：将输入框 `ComposerEditor` 从 Tiptap 迁到 CodeMirror 6，移除 `@tiptap/*` 依赖。

## 协议与后端（遵循 D4）

### 能力协商

- `Capability` 新增 `"fs.write"`（非破坏性，不升 `PROTOCOL_VERSION`）。
- 连接旧版 backend（未声明 `"fs.write"`）时，前端编辑器自动降级为只读，不显示保存入口。

### `fs.writeFile` 方法

在 `packages/shared/src/protocol.ts` 的 `Methods` 与 `packages/backend/src/server.ts` 新增：

```ts
"fs.writeFile": {
  params: {
    /** 必须是 fs.readFile 返回的解析后绝对路径 */
    path: string;
    text: string;
    /** 乐观锁：上次读取或保存时的基线。hash 有就以 hash 为准，没有才比 size + modifiedAt */
    expected?: { size: number; modifiedAt: number; hash?: string };
    /** 冲突后用户明确选择"覆盖保存"时传 true */
    force?: boolean;
  };
  result: {
    path: string;
    size: number;
    modifiedAt: number;
    /** 写入后内容的 sha256（hex） */
    hash: string;
  };
}
```

`FileContent` 新增可选字段 `hash?: string`（完整读取的文本文件才给，基于磁盘原始字节（含 BOM）计算 sha256；截断、图片、二进制不给），旧 backend 不给时前端退回用 `size + modifiedAt`。

### 后端实现要点（`packages/backend/src/fs-api.ts`）

- 路径校验复用 `validateFsPath`。
- 拒绝写入超过 `MAX_TEXT_BYTES`（1 MiB）的文本，与 `readFileForDisplay` 的读取上限对齐。
- 冲突检查（`expected` 存在且 `!force`）：有 `expected.hash` 时读出磁盘原始字节（含 BOM）算 sha256 比较；否则比 `size` 与 `mtimeMs`。不一致抛 `RequestError("conflict", ...)`，绝不静默覆盖。只比 mtime 不够：部分文件系统 mtime 精度粗，agent 同一时刻内改了且大小不变时测不出来。
- 检查和写入之间仍有很小的窗口，不追求严格原子（没有跨进程文件锁可依赖）；这一检查是最后一道防线，前端轮询发现变化只是提前提示。
- 写盘方式：目标是符号链接时先 `realpath` 解析到 `realTarget`，在 **`dirname(realTarget)`** 下创建临时文件再 `rename` 覆盖（避免跨文件系统 `EXDEV`），保留原文件权限位（`chmod` 为原 `mode`）；失败时清理临时文件，Windows 上 `rename` 覆盖偶发 `EPERM` 时做一次短重试。
- 目标文件已不存在（被删除）：无论是否带 `expected`，只要 `!force` 都返回 `not_found`（新建文件走 `fs.createFile`），前端提示"文件已被删除"并提供"另存为原路径重新创建"（`force: true` 时对父目录做 `realpath`，跳过 `chmod` 与 BOM 检测，按无 BOM UTF-8 新建）。
- **BOM 由后端保留**：`readFileForDisplay` 用默认 `TextDecoder` 解码，BOM 会被吞掉，前端看不到。所以写入时后端检查原文件开头是否有 `EF BB BF`，有就补回，前端不处理 BOM。
- 原样写入前端传来的字符串字节，不在后端擅自改写换行符，避免在 Windows 仓库里制造整文件 diff。
- 写入成功后返回最新的 `size`、`modifiedAt` 与 `hash`（基于写入磁盘的最终字节计算），前端据此更新本地基线。

## 换行符与 BOM 策略（避坑设计）

参考 VS Code、JetBrains 与 Zed 的主流做法，避免混合换行符或偏移量错位：

1. **读入归一化**：BOM 已在后端解码时去掉、写入时由后端补回（见上节），前端只处理换行符。统计 `\r\n` 与独立 `\n` 的出现次数以确定主 EOL（`\r\n` 多则记为 `"crlf"`，否则 `"lf"`；无换行符默认为 `"lf"`）。将文本统一归一化为 `\n` 后交给 CodeMirror 6。
2. **不启用 CM6 的 `EditorState.lineSeparator`**：若开启自定义分隔符，会导致 `doc.length` 与 `doc.toString().length` 不一致，容易在选区、跳行、评论区间映射上埋下偏移 bug；内部统一 `\n` 最稳妥。
3. **脏比较与写回还原**：
   - 脏状态比较基于归一化后的 `\n` 文本，避免无谓触发脏标记。
   - 保存写回前，按读入时记录的 `eol` 还原换行符再传给 `fs.writeFile`。
   - 混合换行符文件若未编辑不触碰；一旦编辑并保存，统一按主 EOL 写回。

## 前端组件与扩展（`packages/web`）

新增 `CodeEditor.tsx`，替换 `FilePanel.tsx` 中手写的 `CodeLines`（含虚拟列表、行号、Shiki 高亮与手写查找栏）。

- **核心依赖**：`@codemirror/state`、`@codemirror/view`、`@codemirror/commands`、`@codemirror/language`、`@codemirror/search`。
- **内置基础能力**：行号、当前行高亮、括号匹配、代码折叠、Tab/Shift+Tab 缩进、撤销/重做、查找与替换（`Cmd/Ctrl+F`、`Cmd/Ctrl+Alt+F`）。
- **语言包按需懒加载**：按文件后缀动态 `import()` 对应语言包（JS/TS/JSX/TSX、JSON、CSS、HTML、Markdown、Python、Rust、Go、YAML、SQL、XML、C/C++、Java、Shell 等），未命中则回退纯文本，不拖慢首屏体积。
- **视觉与主题**：通过 `EditorView.theme` + `HighlightStyle` 绑定 Argon 现有 CSS 变量（`--background`、`--foreground`、`--muted`、`--border`、`--primary` 等）和 `.fs-code` 字体，自动适配明暗模式与主题方案。
- **保留既有交互**：
  - **跳行高亮（D22）**：带 `line` / `endLine` 打开文件时自动滚动到目标行并高亮。
  - **自动换行**：用 CM6 `Compartment` 动态开关 `EditorView.lineWrapping`，复用 `useSidePanel.wordWrap`。
  - **Markdown**：保留「预览 / 源码」切换；在「源码」模式下用 CM6 编辑，切回「预览」直接渲染当前内存草稿（未保存也能实时预览）。
  - **只读降级**：backend 未声明 `"fs.write"`，或 `content.truncated === true`（超过 1 MiB 的截断文本，禁止写回以免截断原文件）时只读；图片与二进制文件保持现有分支不变。

## 草稿、脏状态与并发冲突

### 纯内存草稿 Store

- 新增 `stores/editor-drafts.ts`（纯内存，不写 `localStorage`），按文件 tab 键维护：`{ state: EditorState, baseText, baseStat: { size, modifiedAt, hash? }, eol, diskContent?, saving, error? }`。
- 存整个 `EditorState` 而不只是文本：切换文件树、其他文件 tab 或其他会话 cwd 时，草稿、撤销历史、选区都保留；滚动位置另存 `scrollTop`。干净且不可见的 tab 可以丢弃 state，下次打开重读。从草稿恢复挂载到 `EditorView` 时，需用 `Compartment.reconfigure` 同步当前的全局设置（`wordWrap`、明暗主题、只读状态）。
- 与 `side-panel.ts` 的 `closeFile` / `pathMoved` / `pathRemoved` 联动：重命名或移动文件时同步迁移草稿 key，关闭或删除时清理对应条目。
- 脏文件在二级 tab 标题旁显示小圆点 `•`；关闭脏 tab 时弹窗确认（保存 / 丢弃 / 取消）。

### 手动保存

- 仅支持手动保存：`Cmd/Ctrl+S` 与工具栏「保存」按钮（仅脏状态高亮/可用），请求携带 `expected: baseStat`。保存成功后用返回的 `size / modifiedAt / hash` 更新基线，避免下一次轮询把自己刚写的内容当成外部修改。
- 脏状态下同时提供「撤销全部更改（恢复磁盘版本）」操作。

### 外部 / Agent 修改冲突处理

复用现有 `watchFileTree` + `fs.readFile({ ifChanged })` 轮询与事件刷新机制（有延迟，所以保存时后端的 `conflict` 检查才是兜底）：

- **文件干净（无未保存修改）**：静默更新编辑器内容与基线，尽量保留当前光标与滚动位置。
- **文件脏（有未保存修改）且磁盘内容已变**（或保存时收到后端 `conflict` 错误）：绝不覆盖用户草稿，在编辑器顶部显示冲突横幅，提供三个动作：
  1. **重新加载**：放弃本地草稿，采用磁盘最新内容。
  2. **查看差异**：展示「磁盘最新 vs 本地草稿」的 diff（复用 `DiffView` 或 `@codemirror/merge`）。
  3. **覆盖保存**：带 `force: true` 强行写回磁盘。

### 与 agent 的关系

- 用户保存是用户自己的操作，不走 `argon-permissions` 工具审批。
- 不主动通知 agent：agent 下次 `read` / `edit` 时自然读到新内容（pi 的 edit 工具按磁盘内容匹配）。可选增强：下一条用户消息自动附一句"用户在面板中修改了 X"，二期再定。
- 当前会话这一轮正在运行，且本轮工具调用改过该文件时（路径比对统一用解析后的绝对路径 `resolved`），保存前提示"agent 正在修改此文件"，仍允许保存。
  - 一期实现简化为：同 cwd 下有会话正在运行就提示（toast，不拦截），不逐个比对本轮工具改过的文件。精确到文件留作改进。

### 不可编辑的情况（界面要写明原因）

- backend 未声明 `"fs.write"`。
- 文件被截断（> 1 MiB）：写回会截掉原文件。
- 非合法 UTF-8 / 含 NUL：`fs.readFile` 归为 `binary`，不进编辑器。

## 实施分工

按 CLAUDE.md：协议类型（`protocol.ts` 的 `fs.writeFile`、`hash` 字段、`"fs.write"` 能力）由 Claude 定；`fs-api.ts` 写入实现、`hash` 计算与测试交给 Codex；`CodeEditor.tsx`、`editor-drafts.ts`、冲突横幅与 i18n 由 Claude 写。

## 二期预留：Diff / 行内评论发给 Agent

一期在 `CodeEditor` 预留行号区扩展位后，二期可平滑补齐：

- 在代码编辑器行号旁（以及 Git tab 的 diff 视图）点击或框选行范围添加行内评论。
- 评论列表按 `cwd` 暂存在前端（`{ path, startLine, endLine, snippet, comment }`），支持编辑与删除。
- 一键「发送到对话」，将待发评论格式化后插入 `ComposerEditor`（或直接发送），让 agent 按行精确修改。

## 验收要点

- 基本编辑与保存：`Cmd/Ctrl+S` 与保存按钮写回成功，脏标记清除，关闭干净 tab 无提示。
- 切 tab / 切 cwd：未保存草稿保留，关闭脏 tab 触发保存/丢弃/取消确认。
- 并发冲突：agent 或外部终端修改已打开的脏文件后，不丢失草稿并正确弹出冲突横幅，支持重新加载、查看差异、覆盖保存。
- 换行符与 BOM：CRLF 文件及带 BOM 的 UTF-8 文件编辑保存后格式不变（BOM 由后端测试覆盖）。
- 同大小、同 mtime 粒度内的外部修改也能被 hash 检出为冲突；保存后不误报外部修改。
- 符号链接写到目标文件、权限位不变；文件被删后保存给出提示。
- 切换 tab 再回来，撤销历史与光标仍在。
- 只读降级：旧 backend（无 `"fs.write"`）或 > 1 MiB 截断文件保持只读，不提供保存入口。
