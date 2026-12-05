# D8. UI 技术栈

- 采用 shadcn/ui（radix-nova 风格，组件以源码形式放在项目里）。
- 状态管理用 zustand。
- 流式 Markdown 渲染用 streamdown，加 `@streamdown/code`（代码高亮）和 `@streamdown/cjk`（中文排版）插件。
- 不用 next-themes：它在 React 19 客户端渲染时会报 script 标签警告。改为自己写的 `useSystemTheme`，跟随系统深浅色。
- 真正的难点在聊天体验，而不在组件库：流式 Markdown、长对话虚拟滚动、支持 @文件和斜杠命令的输入框（percho 用的是 Lexical）。
