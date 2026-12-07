# D41. 浏览器元素引用改用 Playwright AI 快照

**状态**：2026-12-07 决定，实现中。修订 [D37](D37-browser-control.md) 的引用机制。

## 背景

D37 的做法是：先跑 `ariaSnapshot()`，给 16 种交互角色编上 `@eN` 号，执行动作时再用 `page.getByRole(role, { name }).nth(n)` 找回元素。拿 playwright-cli 0.1.25 实测对比，暴露出三个问题：

- **iframe 里的元素点不到**：`page.getByRole` 不会进入 iframe。
- **伪按钮没有 ref**：用 `div` / `span` 加 onclick 做成的按钮不属于这 16 种角色，拿不到 ref；`row`、`cell`、`img` 等也一样，无法按 ref 截图或 eval。
- **静默错位**：快照之后 DOM 一变（例如同名按钮被删掉一个），`nth` 会指到另一个元素上，而且不报错。

## 决定

- 快照改用 `page.ariaSnapshot({ mode: "ai" })` / `locator.ariaSnapshot({ mode: "ai" })`。从 playwright-core 1.65 起这是公开 API，带 `depth` / `boxes` 选项。输出里每个节点都带 `[ref=eN]`，iframe 里的节点是 `[ref=f1eN]`，可点的非语义元素标 `[cursor=pointer]`。
- 执行动作时用 `page.locator("aria-ref=<ref>")` 找元素，跨 iframe 也能用。ref 绑定在 DOM 节点上：节点还在时，重新快照也不会变号；节点没了就失效。Argon 不再自己维护 ref 表。
- 引用格式改成 Playwright 原样的 `e3` / `f1e2`，参数里也接受带 `@` 的写法。
- 失效的 ref 先用 `count()` 检查、立即报错，提示重新快照，不等 locator 超时。
- 顺带补三项：处理下载（保存到 `$ARGON_HOME/agent/tmp/downloads/`）；动作结果里附带增量事件（新的 console 错误、弹出的对话框、下载、新标签页），但**不**附整页快照，以免 token 翻倍；`evaluate` 支持传 `ref`，按元素执行。

## 理由

- `aria-ref` 是 playwright-cli / playwright-mcp 共用的机制，iframe、伪按钮和节点绑定都已经由上游解决了。
- `mode: "ai"` 已写进公开类型。`aria-ref=` 选择器虽然没写进文档，但 playwright-cli 依赖它，升级时一起核对即可。相关调用都集中在 `backend/src/browser/snapshot.ts`，并有真实浏览器的测试兜底。

## 考虑过的方案

- **保留 getByRole + nth，自己补 iframe 遍历和 cursor 检测**：等于重写上游已有的逻辑，错位问题也解决不了。
- **每个动作后返回整页快照（playwright-cli 的做法）**：上下文消耗太大。模型需要时自己调 `snapshot` / `find`。
- **对齐 playwright-cli 全部命令**（cookie / storage 增删改查、底层键鼠、tracing / video / recording、多种浏览器）：不做。偶尔读写存储用 `evaluate` 或 `state_save` 就够了；复杂手势和等待以后考虑加一个需要审批的 `run_code` 兜底。

## 何时重新评估

- playwright-core 升级后，`mode: "ai"` 的输出格式或 `aria-ref=` 选择器有变化。
