# D42. 右侧面板代码编辑采用 CodeMirror 6

**状态**：2026-12-07 决定，一期、二期已实现。修订 [D26](D26-side-panel.md) 第 3 条（文件 tab 由只读改为可编辑）。详细设计与协议草案见 [editor.md](../editor.md)。

## 背景

[D26](D26-side-panel.md) 的文件 tab 最初定为只读。随着日常使用，需要在应用内顺手修改少量代码、配置或 Markdown，并在后续支持对 diff 或代码行加评论发给 agent；但不打算把 Argon 做成完整 IDE。此前 `FilePanel.tsx` 里手写了虚拟滚动 + Shiki 高亮 + 查找栏（`CodeLines`），继续在上面叠加编辑、撤销、多光标和行内评论成本很高。

## 决定

1. **用 CodeMirror 6（`@codemirror/*`）替换 `FilePanel.tsx` 里手写的 `CodeLines`**，支持在文件 tab 内直接编辑与查看。
2. **只做手动保存**（`Cmd/Ctrl+S` 和工具栏保存按钮），不做失焦或定时自动保存，避免半成品写盘触发外部 dev server 报错或与正在运行的 agent 撞车。
3. **协议新增能力 `"fs.write"` 和方法 `fs.writeFile`**（不升 `PROTOCOL_VERSION`），带乐观锁防覆盖（优先比内容 sha256，旧 backend 退回 `{ size, modifiedAt }`）；写盘用临时文件 + rename，保留权限位并穿透符号链接；旧 backend 或被截断的大文件（> 1 MiB）自动降级为只读。
4. **换行符与 BOM 遵循主流编辑器做法**：编辑器内部统一 `\n`，前端记录原文件主 EOL（CRLF / LF）并在写回时还原；UTF-8 BOM 由后端在写入时按原文件补回（读取时解码已去掉 BOM，前端看不到）。
5. **分阶段实施**：一期做文件编辑与冲突处理；二期做行内/Diff 评论发给 agent；后续单独将 `ComposerEditor` 从 Tiptap 迁到 CodeMirror 6，以收口前端编辑器依赖（2026-12-07 已完成）。

## 理由

- 体积轻、纯 ESM 按需加载，Vite 与 Electron 打包无需折腾复杂的 Web Worker 路径。
- 样式与高亮可绑定 Argon 现有的 CSS 变量和 `.fs-code` 字体，视觉上能融入聊天应用而非像在侧栏硬嵌一个 VS Code。
- 支持窄屏与移动端触控，契合未来纯 Web / 手机端访问（[server.md](../server.md)）。
- 不可变状态 + Decoration + Gutter 架构天然适合后续的行内评论与可编辑 merge/diff。

## 考虑过的方案

- **Monaco Editor**：开箱即用接近 VS Code，但打包体积大、需处理 Worker 路径、视觉偏重、不支持移动端，且在编辑器内嵌自定义 React 评论 UI 较别扭，超出"顺手改几行 + 评论 diff"的定位。
- **完整 VS Code 方案（`monaco-vscode-api` / `code-server`）**：过重，会割裂 Argon 的远程协议、主题与交互一致性。
- **保留 Shiki + 叠加 `<textarea>` / Ace**：前者在大文件和编辑体验上很快撞墙，后者已被 CodeMirror 6 / Monaco 取代。

## 何时重新评估

- 未来如果产品定位转向完整 IDE（需要深度多文件重构、内置调试器或完整 VS Code 扩展生态），再重新评估 Monaco 或外部编辑器方案。
