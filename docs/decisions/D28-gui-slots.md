# D28. 扩展的 GUI 插槽

**2026-12-12**：[D57](D57-gui-plugin-sdk.md) 将第 1 条的“唯一入口”扩展为 GUI SDK；UI0–UI1 已落地，与以下 S1–S6 兼容。

**日期与状态**：2026-12-01，S1–S6 已实现，给扩展作者的说明见 [扩展的 GUI 界面](../../packages/backend/skills/argon-extension/references/extension-ui.md)。参考了 DeepSeek Harness（`packages/client/ui-slots`、`packages/client/modules`、`ui-settings-subagent`、`ui-sidebar-terminal`）。

**背景**：两个问题实际是同一件事。一是内置扩展（subagent、MCP 等）被禁用后，GUI 里的对应菜单仍在：前端只看 backend 的 `Capability`，不知道某个会话实际加载了哪些扩展。二是 pi 扩展只能影响 TUI（D27），没法在设置页加分节、在右侧面板加 tab、在输入框旁显示状态。

**DeepSeek Harness 的做法**：一个插件包分前后两半，`package.json` 里用 `dsh.client` 声明浏览器入口。后端的 client-modules 扫描已加载的插件，生成模块依赖图注入页面，并通过 HTTP 提供打包好的 JS。浏览器端有一个带类型的 slot 注册表：`SlotMap` 通过声明合并扩展，slot 分 single / list / keyed / chain / hoc 五种，插件用 `ctx.slots.inject(slot, () => ctx.slots.register(...))` 注册组件。注册包在 `ctx.effect` 里，插件卸载时自动撤销；`configForms.whileServed` 让菜单只在后端提供对应功能时出现。宿主自己的设置页、侧栏 tab 也都是这样的插件。脚本可以选择放进 iframe 隔离运行（目前标为 unstable）。

**决定**：

1. **前端 slot 注册表是唯一的扩展入口。** 放在 `packages/web/src/slots/`，用 zustand 存储，`register()` 返回撤销函数。第一批 slot：`settings.section`、`sidePanel.tab`、`composer.status`、`composer.action`、`chat.header.action`、`tool.renderer`。props 参照 DSH 的 `SlotMap` 加类型。以后新增 slot 只需要加一行定义。
2. **每个注册项绑定一个归属。** 归属是 `extensionId`（如 `builtin:subagent`）或 `Capability`（如 `terminal`、`git`）。前者要求当前会话实际加载了该扩展（不在会话中的入口看全局策略），后者要求 backend 声明了该能力。不满足时不渲染。会话加载了哪些扩展由 backend 求出：在会话状态里加可选字段，由 `managed-session.ts` 从 resource loader 的结果计算，经 reducer 同步到前端，不在前端另造状态。
3. **内置功能先迁移。** subagent、MCP、terminal、git、文件面板改为内置 client 模块，随 web 一起打包，启动时注册。这一步不涉及协议的破坏性改动，做完后"禁用扩展 → 菜单消失"自然成立，slot API 也在真实功能上用过一遍。
4. **扩展和它的前端代码之间走通用通道。** 前端调用 `extensions.call { extensionId, method, params }`，backend 分派给扩展通过 Argon 宿主 API 注册的处理函数（具体形式在实现时定，不得把 pi 类型漏出 backend）。扩展推送用 `extension_event`，需要断线恢复的状态写进会话状态的 `extensions[id].state`，由 reducer 合并。新增能力 `ui.extensions`。这些都是可选新增，不升 `PROTOCOL_VERSION`。
5. **第三方扩展可以带前端代码，但默认隔离运行。** 扩展在 `package.json` 里写 `argon.client` 指向预先打包好的 ESM。backend 通过 `extensions.clientModule` 方法在已鉴权的连接上返回代码，不另开 HTTP 路由。代码运行在 sandbox iframe 里（不加 `allow-same-origin`），只能通过 `postMessage` 使用受限的宿主 API：注册到 slot、调用自己那个扩展的 `extensions.call`、读主题变量和 i18n 语言。只有内置模块和用户明确信任的扩展运行在主 React 树里，此时 React 和组件库由宿主共享（`window.__ARGON_HOST__` 或 import map），宿主 API 单独标版本。

**理由与取舍**：

- **为什么不用声明式 JSON 组件。** 最初考虑过让扩展只提交 JSON 描述、由前端用固定组件来画，但那套组件表达力有限，内置面板（subagent 检视、MCP 管理）没法用它实现，结果还是会有两套机制。选真实组件加 slot，内置和第三方可以共用一套机制，这也是 DSH 能把宿主 UI 本身做成插件的原因。
- **为什么比 DSH 多一层隔离。** DSH 的前后端在同一台机器上，Argon 的 backend 可以是远程的（D4、D25）。远程机器上的扩展代码如果直接在桌面 renderer 里运行，就能碰到 preload、本机的其他连接和其他 backend，等于把远程机器的权限扩大到了本机。所以第三方代码默认放进 iframe，代价是不能直接复用宿主组件，靠注入主题 CSS 变量和一个轻量组件包来保持外观一致。
- **和 D27 的关系。** TUI 兼容让现有扩展不改代码就能用，slot 是给愿意适配 Argon 的扩展提供原生 GUI 的入口，两者并存。一个扩展同时提供了两者时，GUI 里以 slot 为准。
- **顺序。** 1–3 不依赖协议改动，先做；4 的 backend 部分交给 Codex；5 等宿主 API 稳定后再开放。

**2026-12-01 增补：S1–S4 已实现。** slot 目前只有 `sidePanel.tab` 和 `settings.section`（`web/src/slots/`）。会话通过 `loadedExtensions` / `extensions_loaded` 报告已加载的扩展。扩展通道走会话的 `pi.events` 总线，由 `backend/src/extension-ui-bridge.ts` 转成协议：

- `argon:ui:hello { version: 1 }`：backend 在 session_start 时发出，扩展收到后再注册（不在 Argon 里时就不会注册）。
- `argon:ui:serve { namespace, handle(method, params) }`：注册处理函数，前端用 `extensions.call` 调用，超时 60 秒，返回值必须能 JSON 化。
- `argon:ui:state { namespace, state? }`：写入 `SessionState.extensionStates[namespace]`，断线后可以恢复。
- `argon:ui:event { namespace, name, data? }`：瞬时的 `extension_event`，不进入会话状态。

会话重载前清空处理函数和状态，由扩展重新发布。只读会话拒绝 `extensions.call`。新版绑定在 `web/src/gui/adapters/bindings.ts`，旧版 API 在 `web/src/slots/host.tsx`，示例扩展见 `packages/backend/skills/argon-extension/references/argon-ui-counter/`。namespace 由扩展自己取，和 slot 的 `owner.extension` 不是同一个东西，S5 时再把两者关联起来。

**2026-12-01 增补：S5 已实现，扩展的前端代码在 sandbox iframe 里运行。** 原计划用 `package.json` 的 `argon.client` 声明，最后改成通过事件总线声明，这样单文件扩展也能用，扩展禁用后入口也会跟着消失：

- `argon:ui:client { namespace, path, contributes }`：`path` 是 backend 所在机器上的一个自包含浏览器脚本（不能有 import，≤ 2 MiB）。`contributes` 是声明式的 slot 列表，目前只有 `sidePanel.tab` 和 `settings.section`，每项包含 id 和标题。
- backend 读取脚本、计算哈希，写入 `SessionState.extensionClients`。前端用 `extensions.clientModule` 取回代码，按哈希缓存。能力名是 `ui.extensions.client`。
- 前端按清单注册 slot，id 加上 `ext:` 前缀，不能覆盖内置入口；标题保留扩展原文。代码只在 slot 显示时才运行。
- iframe 只给 `sandbox="allow-scripts"`（opaque origin），CSP 禁止一切网络请求。宿主注入主题 CSS 变量和一份基础样式，主题变化时同步更新。`window.argon` 提供 `context`、`call`、`getState` / `onState`、`onEvent`、`onTheme`。宿主只把调用转发给扩展自己的 namespace。设置页里的 iframe 高度跟随内容。
- 已知限制：扩展的设置分节来自会话，所以只在有会话时出现；可信扩展进入主 React 树（共享组件）留到 S6。

示例见 `packages/backend/skills/argon-extension/references/argon-ui-counter/`。示例要放成目录（`index.ts` 加 `client.js`），因为 pi 会把扩展目录下的每个 .js / .ts 文件都当作扩展加载。

**2026-12-01 增补：S6 受信扩展界面，按连接决定是否信任，默认信任。** 扩展本来就在 backend 进程里运行，可以执行 shell、读写文件。本机和 WSL 的 backend 就在用户自己的电脑上，前端再隔离一层也挡不住什么。实际使用中，SSH 连的大多也是用户自己的算力服务器。因此改为：

- **受信判断按连接，存在本机偏好里。** 每个连接一个开关（`localStorage`，按连接 id 存），本机、WSL、SSH 默认都开。在设置页的"扩展"页切换当前连接的开关。关掉后，扩展界面退回 iframe。对 SSH 来说，主界面里的代码能用到 preload 的连接管理和 SSH 密码提示，所以只有不完全信任那台服务器时才需要关掉。
- **受信模块的约定。** `argon:ui:client` 新增可选字段 `module`，指向一个 ESM 文件，不能有裸模块 import。它的默认导出是 `activate(host)`，可以返回一个 dispose 函数。React、组件和 hooks 都从 `host` 里取，不能自己打包一份 React；JSX 用 `host.React.createElement`，或者在打包工具里把 jsxFactory 配成它。宿主用 blob URL 动态 import 这个模块。
- **宿主 API v1**（`host.version === 1`）：
  - `React`；
  - `ui`：Button、Input、Textarea、Switch、Badge、Select 系列；
  - `registerSlot(slot, entry)`：id 自动加上 `ext:<namespace>:` 前缀；
  - `call`、`useExtensionState`、`useExtensionEvent`：只作用于扩展自己的 namespace；
  - `useHostContext()`：返回 `{ sessionId, cwd, language }`；
  - `notify(level, message)`。

  以后只做新增，破坏性改动要升 `host.version`。
- **两种运行方式的关系。** 受信并且扩展提供了 `module` 时运行模块，此时清单里的 `contributes` 不再注册，避免同一个入口出现两次；否则按清单用 iframe 运行 `path` 指向的脚本。iframe 不再被当作安全边界，只是不受信时的退路，也给简单扩展留一条不用打包 React 的路。以后新增的 slot 只在受信模式里提供。

S6 实现时补充两条：受信模块只要有任一已加载会话声明了它，就会激活并全局注册，所以它的侧栏 tab 不会随当前会话切换（已记入 roadmap）。另外，扩展只能用到应用自己已经用过的 Tailwind 类，其余样式要写成内联样式。

**2026-12-05 增补：`composer.action` / `composer.status` 开放给受信模块。** 这两个 slot 此前只给内置功能用。宿主 API v1 的 `registerSlot` 新增这两种，组件收到 `{ sessionId }`。第三方条目没有归属，所以由宿主包一层：只在输入框所属会话的 `extensionClients` 里有该 namespace 时渲染，切到没加载该扩展的会话时不显示。按上面"以后新增的 slot 只在受信模式里提供"，沙箱脚本的 `contributes` 不支持它们。
