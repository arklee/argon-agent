# D22. 会话里的文件路径可点击，在应用内面板查看

**背景**：Codex、Claude Code 等工具里，改动或提到的文件可以直接点开。终端工具靠 OSC 8 超链接交给系统打开（pi 也是这样），GUI 靠结构化的工具参数和 Markdown 链接。Argon 的 backend 可能在远程，前端不能自己读文件，也不能假设系统能打开 backend 机器上的路径。参考了 percho（同为 pi 的 GUI）：它用 `shell.openPath` 交给系统默认程序，远程只能复制路径，并且丢弃行号。

**决定**：

1. **在应用内查看，内容经 backend 读取**：新增 `fs.readFile { target, cwd? } → FileContent`。`target` 是模型或工具写出来的原样路径，由 backend 解析：相对 cwd、`~`、`file://`、percent 编码、成对包裹符、行号锚点（`:12`、`:12:5`、`#L12-L20`）。文本最多 1 MiB（在换行处截断），图片最多 10 MiB，其余按二进制处理。远程 backend 也能用。
2. **路径解析借用 percho**：`vendor/percho-path-target`（MIT，D18）原样引入；percho 会丢掉行号，Argon 在自己的 `backend/src/path-target.ts` 里先取出行号再交给它。
3. **链接来源**：结构化路径优先（读取、单文件修改的工具行，多文件 diff 的文件名，轮次页脚的改动文件列表），再加上回答里的 Markdown 链接。Markdown 的 sanitize/harden 会丢掉 `a.ts:42`、`file://` 和不带 `./` 的相对路径，所以先用一个 rehype 插件把文件链接包成哨兵 https URL，再在 `a` 组件里拆开，打开面板而不是外部链接对话框。不从普通文字或行内代码里猜路径。
4. **面板**：在对话区右侧（会话标题栏之下，避开 Windows 的窗口按钮），按会话保存。行号、跳到并高亮锚点行、Shiki 高亮（超过 30 万字符不高亮）、虚拟列表；Markdown 可在预览和源码间切换，预览里的相对链接按该文件所在目录解析；从改动处打开时多一个"更改"标签显示 diff。
5. **不做的**：不用 `shell.openPath`（会执行 `.command`、`.app` 等文件）。"在编辑器中打开 / 在访达中显示"留给桌面版，并且只在 backend 是本机时提供，编辑器走 URL scheme 白名单。提示词里约定链接格式也留到后面再定。

2026-11-29：第 4 条的面板扩展为带文件、Git、终端 tab 的右侧面板，见 D26。

2026-12-07：通过内置 inline extension（`file-link-prompt.ts`）在主会话系统提示词中约定相对会话 cwd 的 Markdown 文件链接格式（含 `#L10` / `#L10-L20` 行号），并在前端 `Markdown.tsx` 中为文件链接增加前置文件类型图标（不加下划线，以颜色 `--file-link` 区分）、路径 Tooltip 和右键菜单（打开、加入对话、复制路径 / 文件名，本机桌面版另有系统打开 / 在文件管理器中显示）。文件面板 tab 支持拖拽排序、拖入输入框和同样的右键菜单。
