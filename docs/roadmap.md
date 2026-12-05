# 路线图与 TODO

完成一项就勾选，新发现的问题加到对应阶段或"技术债"一节。决策背景见 [decisions.md](decisions.md)。

## 阶段 0：骨架（已完成，提交 acff8c4）

- [x] npm workspaces 单仓：`shared` / `backend` / `web`，TypeScript strict，Biome，Vitest
- [x] Argon 协议：请求/响应、会话事件（带 seq）、全局事件、hello/welcome 握手和协议版本
- [x] `AgentClient` 接口和 WebSocket 实现（自动重连、请求超时、致命错误处理）
- [x] 纯 reducer 加 `SessionMirror`（按 seq 排序应用事件、发现缺口、重连后补齐、后端重启后按路径重新打开会话）
- [x] 后端内嵌 pi SDK：所有会话共用一个 `ModelRuntime`，每个会话一个 `AgentSessionRuntime`，pi 事件统一转成 Argon 事件
- [x] 回放缓冲区、prompt 幂等、`InteractionBroker`（审批和弹窗由后端持有）
- [x] 权限门扩展：只读工具直接放行，其余询问；可选"本会话总是允许"；codemode 嵌套调用随父调用一起审批
- [x] 扩展 UI 桥接：select / confirm / input / editor / notify / setStatus / 纯文本 widget
- [x] WebSocket 安全：只监听 loopback，校验 Host 和 Origin，校验 token
- [x] 前端：会话侧边栏（按项目分组）、新建会话的目录浏览、流式 Markdown、思考折叠、工具卡片、审批卡片、输入框（兼容输入法、steer / follow-up 排队、停止）、模型、思考级别、权限模式切换
- [x] `npm run dev` 一键启动，dev token 持久化
- [x] reducer 单元测试；CLAUDE.md

## 阶段 1：Web 版 MVP 打磨（当前阶段）

### 对话体验

- [x] 内置 ask 等待回答工具：多问题（每页一题，前后切换保留答案，末页统一提交）、单选/多选、自由输入与取消；“其他答案”和可折叠的补充说明独立保存并标注；复用 InteractionBroker，支持断线恢复、回答校验和旧客户端文本降级。问题和回答保留在工具历史中；不包含 steer 或 backend 重启后恢复待决工具。

- [x] 图片和附件：粘贴、拖拽、附件按钮。图片随 `prompt.images` 发送（pi 负责缩放）；其他文件经 `files.upload` 存到 backend 的 `$ARGON_HOME/uploads`，以 `@"路径"` 引用。用户消息和工具结果里的图片按需经 `sessions.getImages` 加载，不进 `SessionState`
- [x] 编辑重发和"重新生成"会丢掉原消息里的图片（新分支从原消息的父节点分出，图片随原消息离开模型上下文）：`editMessage` 先取出原消息的图片再随新文字重发；`npm run smoke` 的 "Edit keeps images" 覆盖
- [x] `$ARGON_HOME/uploads` 清理：删除会话时清理不再被任何会话引用的上传目录；每天扫描一次，清理超过 24 小时且未被引用的上传目录。仍被引用的文件不会因时间过久而删除
- [x] 斜杠命令：后端提供命令列表（扩展命令、prompt 模板、技能）和参数补全（`sessions.commands` / `sessions.completeCommand`），输入框里做补全；`/mcp` 直接打开 MCP 面板
- [x] pi TUI 的内置命令在 SDK 的 `prompt()` 里不会被处理：`/compact`、`/name`、`/new` 由 Argon 原生实现，其余在输入框里拦截并提示（`web/src/lib/builtin-commands.ts`，名单对应 pi 1.6.1）
- [x] `@文件` 补全：`sessions.completeFile` 直接复用 pi-tui 的 `CombinedAutocompleteProvider`（fd 搜索、引号、目录续补与 pi 编辑器一致）
- [x] edit / write 工具展示 diff 视图：审批卡片里显示预览（backend 读原文件生成，`diff-preview.ts`），执行后用 edit 返回的 `details.diff`；小 diff 默认展开
- [x] write 的 diff 持久化：独立的 inline extension `argon-write-diff`（`backend/src/write-diff.ts`）在 `tool_result` 里把执行前的预览 diff（审批后重新计算）写进 `details.diff`，重新打开会话后和 edit 一样显示。pi 的工具体系变化时整体删除即可；没有 write 工具、参数结构变了或 pi 自带 diff 时它不做任何事。`npm run smoke` 覆盖
- [x] 消息操作：复制；从某条用户消息开始编辑重发（`sessions.editMessage`，经 `navigateTree` 分支，旧分支保留）；重新生成最后一条回复
- [x] 排队消息的取消和编辑（`sessions.clearQueue`；pi 只能整体清空，所以"编辑"是把全部排队消息撤回输入框）
- [x] 上下文用量指示（占 context window 的百分比），提供手动压缩按钮（`sessions.compact`，后台执行；成功压缩的路径还没在真实长会话上验证）
- [x] 长会话的虚拟滚动（列表虚拟化）：virtua 自动测量行高，浏览器页内查找仅覆盖已渲染的行。
- [x] 错误和自动重试的展示优化；被中止的回合给出明确提示（失败卡片支持重试，自动重试显示次数和原因，中止回合显示标记。）
- [x] 键盘快捷键：新建会话、切换会话、停止、聚焦输入框（支持按键切换会话、在输入框内停止、直接打字聚焦，以及 ? 帮助。）
- [x] 粘贴大段文本时折叠显示（2026-11-29）：超过 10 行或 1000 字符的纯文本粘贴在光标处变成 `[粘贴 #1 +123 行]` 标记（单行长文本显示字符数），附件条出现卡片，可预览原文或删除；删卡片去掉标记，删标记卡片也消失；发送时在原位置展开，模型看到原文。草稿连同粘贴原文一起保存。编辑重发时：本页面发出的消息按发送时的标记精确还原，其他消息（刷新后、旧消息）把超过阈值的段落和代码块重新折叠；分叉带入的草稿、恢复的排队消息同样折叠。实现：`lib/pastes.ts`、`components/PasteChips.tsx`。只改前端，不改协议。

### 会话管理

- [x] 会话重命名、删除或归档，以及搜索（支持内联重命名、删除文件及侧栏搜索。归档用 `sessions.setArchived`，记在 `$ARGON_HOME/session-prefs.json`，pi 没有归档概念；已归档的会话不在侧栏显示，统一在“设置 → 已归档的会话”里按项目列出，可搜索、打开、取消归档或删除）
- [x] 会话树：分叉（fork）、在分支间导航（`navigateTree`）、克隆（用户消息可分叉并带入草稿，可切换同级分支或复制当前分支。）
- [x] 会话树导图（一期）：主内容区自上而下导图（Turn 折叠 + 分叉/里程碑拆开 + 步骤下钻）、路径高亮、右侧详情预览与跳转/分叉/书签/克隆操作，预留 Request Inspector 扩展口，见 [session-tree.md](session-tree.md)
- [x] 会话树请求检查器（二期）：按 `entryId` 旁路记录 `before_provider_request` / `after_provider_response` 载荷与上下文增量，接入详情面板 Request Tab
- [x] 会话树详情（三期）：步骤按 LLM 调用分组，工具调用与结果配对展示；工具调用详情含工具描述/参数 schema（优先取该次请求的 trace，缺失时用当前注册信息与注册来源）、调用参数、返回给模型的结果、结构化 details、嵌套调用；LLM 调用详情含思考、停止原因、耗时
- [x] 会话树详情面板拆为 概览 / 步骤 / 上下文 / 原始请求 四个 tab；上下文页仿 Claude Code：按窗口占比显示用量，分系统提示词、内置/扩展/MCP 工具、消息、本次新增、可用空间，可展开看每个工具和消息的估算 token，并列出未随请求发送的工具（token 按字符比例折算服务商报告的总量）
- [ ] 会话树上下文页二期：显示自动压缩阈值与预留；系统提示词按来源细分（基础 / AGENTS.md 等上下文文件 / Skills / 扩展追加），需要 backend 在组装时记录分段
- [ ] 会话树后续增强：带总结切回分支（Summarize & Jump，`sessions.navigateTree { summarize, customInstructions }`）、导图内节点筛选与搜索、Trace 多 Provider 实测与磁盘保留/清理策略、消息 `< 1/2 >` 分支切换器旁直达会话树并聚焦节点
- [x] 支持扩展发起的 `newSession` / `fork` / `switchSession`（当前会话收到扩展请求后自动打开目标会话。）
- [x] 自动生成会话标题（首轮结束后由后端生成标题。）
- [x] 自动标题失败恢复：后续正常结束的轮次允许重试，每次加载最多尝试 3 次；防止并发请求，失败记录 warn 日志，保留已有名称。
- [x] 项目列表管理：固定、移除、"最近项目"（侧栏支持固定、隐藏和恢复项目，新建会话对话框已有最近项目。）
- [x] 先添加项目再建会话：侧栏“Add project”选目录（`ProjectPrefs.addedAt`，没有会话的项目也列出），项目旁的 + 直接新建会话；“New session”/⌘⇧O 在当前项目新建，当前已是空会话时只聚焦输入框；还没发过消息的空会话不出现在侧栏，再次新建时复用它
- [x] 侧栏交互（D16）：会话行悬停时右侧显示归档按钮，原 `...` 菜单改为在鼠标位置弹出的右键菜单；项目标题的菜单也改为右键，增加“项目设置…”；每个项目默认显示 5 条会话，其余收进“显示更多”
- [x] 会话置顶（D16）：右键置顶/取消置顶，侧栏顶部独立的 Pinned 分区（`sessions.setPinned`，记在 `session-prefs.json`）
- [x] 项目别名与目录选择器优化（2026-11-30）：`ProjectPrefs.name` 支持项目显示名称（侧栏项目右键“重命名…”内联编辑或“项目设置…”填写，清空恢复原文件夹名，侧栏/置顶/归档/设置范围同步展示并参与搜索）；应用内 `AddProjectDialog` 升级为 VS Code 风格输入实时筛选与路径跳转、高亮匹配、键盘上下/Tab/回车导航及显示隐藏目录开关（`fs.listDir.includeHidden`）
  - [x] 目录选择器回归修复（2026-11-30）：确认时解析手输路径，保留加载期间的输入和失败提示，修复焦点导航与双击添加，按后端能力显示隐藏目录开关。

### 设置与账号

- [x] 设置页：侧栏齿轮或 ⌘/Ctrl+, 打开，分 General / Providers / Permissions / Plugins / Resources。pi settings 只编辑全局一级的常用子集；资源列表（全局 + 当前项目）只读
- [x] 设置页：项目级 settings 编辑（通用页顶部切换“所有项目 / 当前项目”，`settings.updateProject` 在 pi 的文件锁下改写 `<cwd>/.argon/settings.json`，可逐项恢复为全局值；项目未信任时提示设置不生效）；`enabledModels` 编辑器（勾选模型或填写匹配模式），模型选择器优先列出已启用的模型（`models.list { cwd }` 返回 `scoped`），模式里的思考级别（如 `:high`）选模型时一并应用
- [x] Provider 与登录：`auth.*` 协议，登录流程由 backend 持有（`AuthFlows`），任何客户端可应答；设置页里加/换/删 API key、OAuth 登录登出，模型选择器里有“Manage providers…”入口；magpie 社区插件的安装/移除（需二次确认）
- [x] 社区提供方插件更新：搜索结果版本高于已安装版本时显示“更新”，二次确认后安装指定版本；不覆盖手动配置的插件。
- [x] 自定义 provider / 模型：设置页“提供方”可添加兼容 OpenAI / Anthropic / Google 的端点（模板：Ollama、LM Studio、vLLM），填写 Base URL、API 协议、密钥（字面量 / `$ENV` / `!command`）、请求头和模型列表，OpenAI 兼容端点可一键获取模型列表；内置 provider 可设自定义端点（Base URL、请求头）。都写入 `$ARGON_HOME/agent/models.json`（`ModelsConfigStore`：先用临时 ModelRuntime 按 pi 的 schema 校验，再原子写入并 `refresh`；表单只改它管的字段，其余字段保留）。另有“编辑 JSON”直接编辑整个 models.json（带版本号防覆盖）。结构化保存会丢掉文件里的注释
- [ ] 用真实浏览器 OAuth（auth_url 回调、device code）完整走一遍登录；2026-11-29 OpenAI Codex 浏览器登录已在 SSH 环境通过，模型请求、客户端重连、backend 重启后请求均成功；device code 仍待验收
- [x] 权限设置持久化：默认权限模式、"总是允许"的规则（`$ARGON_HOME/settings.json`；bash 规则按命令前缀，含管道/重定向等的命令永远询问），审批卡片上可直接添加，设置页里可删除
- [x] 每个会话的模型、思考级别、权限模式，重新打开会话时恢复（模型和思考级别由 pi 从会话文件恢复，权限模式存为 `argon.permission_mode` 自定义条目；恢复失败时作为 model 诊断显示；`npm run smoke` 覆盖）
- [x] 模型选择器支持输入搜索模型和 provider
- [ ] 同一供应商多账号（设计见 decisions D30）：内置 / 自定义供应商用别名包装（`AccountRegistry`、`accounts.json`），magpie 插件靠 magpie-pi 0.4.0 原生多账号；`accounts.add / rename / remove`；设置页账号嵌在供应商下面。待办：发布 magpie-pi 0.4.0 并升级依赖；真实登录验收（API key、OAuth、magpie 插件各一个）
- [x] 模型选择器两层浏览：不搜索时先选供应商 / 账号，右侧显示其模型（悬停 120ms 切换，← → 键在两栏间移动）；输入文字仍是扁平搜索

### pi 能力接入

- [x] SDK 会话加载内置扩展：MCP、codemode、tool-search 按 CLI 的方式以 `builtin` + `replaceable` 注册（`backend/src/builtin-extensions.ts`），可用 `-builtin:<name>` 关闭；`bindExtensions` 之后（以及扩展触发 reload 后）再上报一次 diagnostics
- [x] 全局扩展管理：设置 → 扩展，内置功能只能启停，用户扩展可启停（后由按来源合并的“已安装”视图取代单扩展移除）；加载前策略覆盖项目设置，自动／延迟重载、失败重试和多客户端通知。权限与沙箱等宿主组件不开放普通开关，见 D24 和 [扩展管理](extensions.md)。Argon 自带扩展的设置跟着扩展走：三个 codex-* 扩展归入“OpenAI 专属”组，组头只选生效范围（仅 OpenAI / 所有模型），开关由各扩展负责；apply-patch 按模型族生效，放在普通内置扩展里，不再有单独的“GPT 模型使用 apply_patch”（旧值启动时迁移，见 D17、D20 修订）。用户扩展的移除确认在该行内展开
- [x] 全局包管理第一版：设置 → 扩展支持 npm/Git/后端本地路径安装、逐包更新与整包卸载，复用 pi SDK；本机/SSH/WSL 同一协议，旧后端能力协商；后端依赖探测、进度与重连查询、幂等、空闲互斥和配置落盘后重载。见 [扩展管理](extensions.md)。
- [x] 没有 npm 时用 Bun 安装 npm 包：优先 pi npmCommand / npm / 已有 Bun，否则自动下载与社区插件共用的托管 Bun；只在内存覆盖 npmCommand。见 D24 增补和 [扩展管理](extensions.md)
- [ ] 全局包管理后续：可取消任务、失败事务回滚、后端重启后的操作恢复；Windows/SSH/WSL 实机安装 npm/Git 包验收（当前覆盖真实 SDK 本地包、WebSocket 断线查询和已有远程传输测试）。
- [x] 扩展页按来源合并：“内置 / 已安装”分段切换，包为一级（更新 / 卸载），包内与独立扩展只有开关；取消单扩展“移除”，旧的隐藏条目以停用显示、可恢复
- [x] 扩展包画廊：设置 → 扩展 → 发现，按 pi.dev 的数据源（npm `pi-package` 关键字）搜索、看 README、一键安装，支持按下载量 / 最近发布 / 名称排序（在 npm 前 1000 个热门包或搜索结果内排序，不做类型筛选，避免后端建索引；`packages.search` / `packages.detail`）
- [ ] 扩展管理后续：独立扩展的磁盘清理
- [x] MCP 状态面板：连接状态、工具列表、错误信息；重连、启用/禁用、exposure 切换、OAuth 登录/登出（pi 的 MCP 状态是私有的，靠 `patches/` 里的小补丁经 `pi.events` 暴露，见 decisions D9）
- [ ] MCP 面板：用真实 OAuth 服务器走一遍登录（目前只验证了 stdio 服务器和失败状态）
- [x] MCP 配置入口（D16）：设置页 MCP 分区，全局 mcp.json 和项目 `.argon/mcp.json` 的服务器增删改、编辑 JSON，“新对话默认开启”开关（全局写 mcp.json，项目写私有设置）
- [x] 对话级 MCP 开关（D16）：输入框工具栏的 MCP 弹层，开关只作用于当前对话（会话条目 `argon.mcp_servers`），MCP 面板的启用/停用也改为对话级
- [x] 项目设置（D16）：设置页项目范围对应侧栏项目，可从项目菜单进入；权限模式、工具预设、MCP 默认开启存在 `$ARGON_HOME/settings.json` 的 `projects` 里，新会话按 会话 > 项目 > 全局 取值
- [x] 新会话的第一条消息把模型、思考级别和工具预设写进项目设置（D32），之后的新会话按项目设置取值
- [x] 项目信任（project trust）流程：信任未决的项目先按不信任加载，对话区顶部横幅询问（信任 / 信任上级目录 / 仅本次 / 不信任），顶栏盾牌图标可随时更改；`projects.setTrust` 会重新加载受影响的会话（运行中的等本轮结束）。见 decisions D11
- [x] 在 GUI 中展示扩展加载诊断（diagnostics）和扩展错误：`SessionState.diagnostics`，顶栏警告图标显示数量，弹层列出来源、信息和路径
- [x] 更丰富地渲染扩展 widget：`SessionState.widgets` 记录 key、行和位置（输入框上方或下方），组件型 widget 由 backend 以 100 列无头渲染成文本（剥离 ANSI，`requestRender` 时重绘）；`setWorkingMessage` 替换“正在处理”提示
- [x] pi 原生资源管理（设置 → 技能与资源）：支持全局（`$ARGON_HOME/agent`）与项目（`<cwd>`）作用域下 `AGENTS.md` / `CLAUDE.md` 上下文文件链查看、创建、编辑与删除（上级目录只读），Skills（含 `.agents/skills` 与扩展包来源）和 Prompt Templates 的新建、编辑、启停（写 pi `settings.json`）与删除，变更后自动重载受影响会话并支持按后端 `resources.manage` 能力协商降级

### 质量

- [x] backend 测试：用 fake session 测 `translate.ts` 和 `managed-session.ts` 的事件转换
- [x] `SessionMirror` 测试：缺口、重复事件、重连、后端重启
- [x] 带真实会话的端到端冒烟脚本：`npm run smoke`（自带 backend，默认 openai/gpt-6-luna，可用 `ARGON_SMOKE_MODEL=provider/id` 换模型；覆盖发消息、幂等、bash 审批、sinceSeq 重连、重新打开后设置恢复）。注意：冒烟读取 `ARGON_HOME` 的全部配置，装了改变工具集的第三方包时 bash 审批一步会失败，可另建只含 `agent/auth.json` 和 `environment.json` 的 `ARGON_HOME` 来跑
- [x] CI：typecheck、test、lint
- [x] i18n（中文 / 英文）：内置简体中文和英文，可在通用设置中即时切换。

## 阶段 2：Electron 桌面壳

建议尽早做第 1 项的冒烟验证，不必等阶段 1 全部完成。

- [x] **打包冒烟**：`packages/desktop`（electron-vite + electron-builder），main 拉起 utilityProcess backend，renderer 复用 web；已产出 macOS arm64 `.app` / DMG。`npm run smoke:desktop` 覆盖 ESM、Codemode / 图像 worker、QuickJS / Photon WASM、jiti 用户 TS 扩展、MCP 子进程及退出清理。backend 和依赖显式 asarUnpack，见 [桌面开发与打包](desktop.md) 和 D14
- [x] 确认 Electron 自带的 Node 版本 ≥ 22.19：Electron 45.5.0 的实际 utilityProcess 为 Node 24.22.3
- [x] backend 基础生命周期：崩溃最多重启三次，复用原端口/token，由前端既有离线提示和 SessionMirror 重连；退出等待 dispose，十秒超时 kill，加应用退出同步兜底。冒烟验证 session_shutdown 和 MCP 清理
- [ ] 桌面异常恢复验证：真实运行中 backend 崩溃、连续启动失败、退出超时；启动失败后的原生错误提示与重试入口
- [x] 传输选型（D6）：本地 WebSocket，系统分配随机端口，main 注入 token；`argon://app` 独立 Origin，保留 Host/Origin/token 校验
- [x] 托盘：macOS / Windows 关闭窗口时隐藏，保留 renderer 和后端任务；提供显示 / 退出菜单（打包冒烟覆盖隐藏与恢复，实机验证待完成）
- [x] 原生文件夹选择（2026-11-30）：desktop 本机环境（`activeId === "local"`）添加项目时直接通过 `argonDesktop.pickDirectory` 打开系统原生文件夹选择对话框；Web 端及 SSH / WSL 远端环境自动使用应用内目录选择器
- [ ] 原生能力：系统通知（任务完成、等待审批）、全局快捷键、在 Finder / 编辑器中打开
- [x] 窗口标题栏：macOS 隐藏系统标题栏，红绿灯融入侧栏顶行；Windows 使用原生 Window Controls Overlay，按钮融入应用右上角并跟随系统主题；应用顶栏可拖拽，交互控件排除拖拽，Windows 控件区留白
- [x] 右侧面板展开/收起使用与左侧一致的 200ms 滑动动画，内容宽度保持稳定；拖动调宽时停用动画，并尊重减少动态效果设置
- [x] 跨启动记忆窗口大小、位置和最大化状态；按当前显示器工作区恢复，显示器断开或缩放变化后修正普通窗口位置和大小
- [ ] 窗口：多窗口；Windows 标题栏覆盖、DPI 缩放和系统贴靠行为实机验证
- [ ] 自动更新、代码签名和公证（macOS / Windows）
- [x] 应用内检查更新与下载安装包 + 腾讯 CNB 镜像源（设置 → 通用 → 应用更新：支持启动时自动检查、手动检查、直接下载当前平台安装包到下载目录并打开/定位；桌面更新与 Linux 远程 Runtime 共用 GitHub / 腾讯 CNB 下载源切换，中文环境默认 CNB；`release.yml` 打包发布后经 `scripts/cnb-release.mjs` 自动同步 tag、Release 与全部附件到 `cnb.cool/ark1ee/argon`）
- [x] GitHub Actions 自动发版：普通推送和 PR 只运行 CI；推送版本 tag 后通过 CI，再打包 Windows x64 / macOS arm64，通过冒烟后发布 Release，预发布 tag 标记为 prerelease（工作流已配置，待 GitHub 实跑验收）
- [x] CNB Release 同步请求使用单一 `Accept: application/json`，修复组合媒体类型导致的 HTTP 406；补充请求头回归断言，待重新发版验证。
- [x] 安全：renderer 开启 sandbox + contextIsolation，禁用 Node integration；没有 preload API，外链交给系统浏览器
- [x] 内置 rg / fd（D23）：打包时按平台取固定版本，backend 启动时校验后放进 `agent/bin`；状态显示在设置 → 资源页底部（desktop 自带，通常只有一行“就绪”）；缺失或下载失败时展开到页首，可换下载源或手动上传

## 沙箱（权限控制的主要手段）

按命令文本做静态审批无法覆盖 bash 的各种写法（管道、子 shell、eval、脚本文件），安全边界交给操作系统。Codex CLI（Seatbelt / Landlock + seccomp，按沙箱模式和审批策略组合）和 Claude Code（沙箱化的 bash）都是这个思路；pi 的 security.md 也明确把隔离交给容器或沙箱。

- [x] 调研与方案（macOS / Windows）：Codex、Claude Code（sandbox-runtime）、pi 社区扩展，见 [sandbox.md](sandbox.md)；方向见 decisions D15
- [x] `argon-sandbox` inline extension：替换 bash 的 `BashOperations`，在 `tool_call` 里检查文件工具路径；codemode 嵌套调用随之覆盖（Argon 没有 `!` 命令，`user_bash` 暂不涉及）
- [x] macOS：接入 `@anthropic-ai/sandbox-runtime` 0.0.83（Seatbelt + 域名代理），默认读写策略按 D15 第 5 条（含 `$ARGON_HOME` 读保护）
- [x] 非 macOS：Ask 模式置灰，只能用 Run everything（D15 第一版实现）
- [x] 桌面模型冒烟断言工作区内 bash 不询问，并检查实际写入内容；macOS 使用 Ask 模式验证沙箱
- [ ] 沙箱命令卡片显示“沙箱内 / 沙箱外”；设置页手动添加允许的域名
- [ ] Windows：可用性探测和分档（MXC → srt Windows 后端 → 不隔离），首次安装 srt 后端的 UAC 引导，UI 显示当前隔离级别
- [ ] Windows 实机验证：MXC 的系统 build 要求、Git Bash 与 powershell 工具、Schannel 工具（`Invoke-WebRequest`）在沙箱内失败
- [x] 审批改为只在越出沙箱边界时介入（例如需要写工作区外、需要网络）；批准可放开域名（本次 / 本会话 / 全局）或不进沙箱重试
- [ ] 按路径放开写权限（目前写工作区外只能单次批准 write / edit，或让命令在沙箱外运行）
- [x] 沙箱起不来时 fail-closed 并明确提示，不静默降级
- [ ] 已知限制写进用户文档：MCP 服务器和扩展自启的子进程不受约束、domain fronting、Unix socket
- [ ] Linux（bubblewrap + seccomp，sandbox-runtime 已支持）：暂缓

## 阶段 3：远程 agent

协议按 D4 设计；实施方案见 [D25](decisions.md#d25-远程-backend常驻服务与桌面连接管理) 和 [远程 backend 设计](remote.md)。首版为本机 + SSH + WSL、单个活动环境视图。3.1 已完成；3.2 除真实 OAuth 登录和部分验收外已完成；3.3 已完成 WSL 2 桌面接入与 Windows 实机验收（见下）。

### 3.1 连接基础

- [x] 单环境切换和状态指示；断线不回退本机（3.1 只有本机 + 开发用 dev-socket，SSH 连接的保存在 3.2）
- [x] 区分 connectionId / environmentId / instanceId；代次隔离靠“每个 renderer 连接一条远端连接”+ 整页重载。目标身份变化检测（SSH alias 指向别的机器）移到 3.2：要和 `ssh -G` 解析出的目标一起绑定，3.1 只有本机和 dev-socket，没有可变的目标
- [x] 草稿按 environmentId + sessionPath 持久化（切换会话或重载都不丢）
- [x] 切换环境整页重载；远端 token 只在 main 内存
- [x] backend Unix socket 监听模式（`ARGON_SOCKET`，0700/0600，permessage-deflate）+ `bridge` 子命令 + Node 网关（`backend/src/remote/gateway.ts`）+ `npm run dev:remote`（`ARGON_REMOTE_THROTTLE_KBPS` 模拟慢链路）；已实测断开 bridge 自动重连、冻结 bridge 约 18s 判定断线
- [x] desktop 接入网关：`connections.list / switchTo / onLinkState` 窄接口、侧栏底部环境菜单、断线原因提示、版本不兼容时的失败页（指明升级哪一边）；已用 CDP 驱动 Electron 实测切换、远端不可达时停留并显示原因、远端恢复后自动重连、切回本机
- [x] 重连后先同步会话和待决交互再开放写操作：`SessionMirror.isSyncing`，同步期间输入框和审批卡片禁用，`respond` 也拒绝
- [x] 定案原“待定问题”（见 remote.md“已定方案”，含与 VS Code Remote 的对照）
- [x] 分层存活检测（5s / 20s，任意数据都算）：renderer ↔ backend 应用层 `ping`/`pong`（计时器迟到不判超时）、backend 30s ws ping 清理；main ↔ 远端 ws ping 按任意字节计时
- [x] 协议版本策略：兼容改动不升版本、`welcome` 增加 `capabilities` 与 `instanceId`、backend 接受 `[minProtocolVersion, current]`、版本不符时返回专用错误（现在是严格相等后 `fatal`）；reducer 容忍未知事件
- [x] `files.upload` 分块（逐块等待响应即背压，offset 续传）；`tools.upload` 不分块；main ↔ 远端启用 permessage-deflate
- [x] 快照大小实测（2026-11-29，`npm run smoke:remote` 第 7 步）：最大会话磁盘 1.3 MB、快照 944 KB、压缩后 220 KB，1 MB/s 链路约 0.2 s 打开，远低于门槛，暂不做分页；会话更长后重测
- [x] 发消息时连接断开 / 超时显示“结果未知”提示，不自动重发（prompt 幂等仅在 ManagedSession 实例内有效且最多 200 条）；其他有副作用请求的重试语义待逐个梳理
- [x] 本机/远端边界：附件和拖拽走 `files.upload`（分块）；远端路径只在应用内文件面板打开（renderer 本就无法用本机打开路径）；远端环境里点 localhost / 127.x / ::1 链接先提示“指向远端机器”，可选仍然打开
- [x] 验收：`npm run smoke:remote`（真实模型，`ARGON_SMOKE_MODEL` 选模型）覆盖断线续跑 + 重同步后状态与快照一致、半开连接（约 24 s 判定）、审批跨重连且两个客户端只生效一次、backend 重启按新 instanceId 重开、256 KB/s 慢链路上传 4 MB 不误判断线；2026-11-29 本机全部通过。切换竞态由整页重载 + 每连接独立 bridge 从结构上避免，已在 Electron 中实测切换

### 3.2 SSH 与常驻运行时

- [x] 定案 3.2 前的各项（见 remote.md“已定方案”7–11、14）
- [x] 系统 SSH Host alias 发现（只读配置文本，跟随 Include，跳过模式与 Match）、`ssh -G` 解析实际目标、BatchMode 非交互认证、不接受新主机指纹、错误分类（auth / host_key / network / runtime_missing / unsupported / unreachable）；侧栏“SSH 连接…”对话框添加与移除；目标或环境 ID 变化时拦截并要求确认
- [x] 纯 POSIX sh 探测（OS/CPU/glibc、基础命令、已装版本、服务状态含 socket 可达、`linger`、`systemd_user`），不创建目录、不启动 runtime；2026-11-29 在 Ubuntu 26.04（dash）上实跑
- [x] version / start / serve / status / stop / wait-stopped / bridge（`backend/src/remote/runtime/`）；detached（Node detached = setsid），所有者锁 flock（无 flock 时 perl，macOS 开发用），传 fd、核对 inode，stop 以进程退出收尾；每次连接先 `start`（自动拉起、取 token）
- [x] 原型门槛：`ws` `createConnection` + SSH stdio Duplex：2026-11-29 在 Docker sshd 测试机上实测握手、断开重连、服务被停后自动重启；大消息与背压由网关测试覆盖
- [x] backend 监听私有 Unix socket；main 受控本地 WS 入口接 SSH stdio；TCP 入口检查不放宽
- [x] 原型门槛（完整 systemd VM）：启动方式按探测选择，有用户管理器且开 linger 用 `systemd-run --user`，否则 setsid，`KillUserProcesses=yes` 且无 linger 时提示不支持断线续跑；2026-11-29 在 VMPal Ubuntu 26.04 VM（无图形会话）上三种情况均符合预期，见 remote.md 18
- [x] 复用 `shell-environment.ts`（`-ilc`）解析 agent 执行环境（测试机上 node 只在登录 shell 的 PATH 里，服务能取到）
- [x] 按环境覆盖 shell 环境：`ArgonSettings.shellEnvironment`（登录 shell / 启动环境，可指定 shell 路径），服务启动时读取；`EnvironmentInfo.shellEnvironment` 报告来源与失败原因（不含 shell 输出）；设置 → 通用 → 命令解释器中显示，改动后提示并可直接重启远端服务
- [x] ControlMaster 复用的原型验证（2026-11-29，`npm run smoke:ssh -- --controlmaster`，见 remote.md 18）：本机测试机上复用省约 100 ms/次，master 退出或被杀时 bridge 立即以 255 退出、服务不受影响，失效的 master 立即失败不挂起。收益只和往返延迟成正比，首版维持固定关闭，高延迟链路再考虑做成选项
- [x] Linux x64/arm64 运行包（`npm run runtime:build -- --arch …`，在对应架构的 node:24-bookworm 容器中构建）：Node 24.11.1、生产依赖（补丁已应用、去掉 `.bin`、无链接）、rg/fd、单文件安装器；只保留目标机器的原生模块；glibc 基线 2.28。arm64 包 86 MB，2026-11-29 本机构建并离线冒烟通过；x64/arm64 已于 2026-11-29 在 CI 中构建并通过离线冒烟
- [ ] Bun（magpie）仍需联网下载，不属于离线能力
- [x] 两阶段安装：`bootstrap.sh`（锁、校验、只解出 node 与安装器）→ `installer.mjs`（流式安全解包，拒绝链接与越界路径，候选检查，原子切换 `current`，旧版本清理）；基础命令 tar/gzip/sha256sum/flock；`probe.sh` 无副作用探测
- [x] 发行清单 + Ed25519 签名（`runtime:keygen` / `runtime:manifest`）、desktop 下载缓存与签名 / 大小 / SHA-256 校验、可续传上传、安装锁、同版本不同摘要拒绝、不可变版本与原子切换；开发用 `ARGON_RUNTIME_DIST` + `ARGON_RUNTIME_PUBKEY`
- [x] 生成正式签名密钥：已配置 GitHub secret `ARGON_RUNTIME_SIGNING_KEY`，公钥写入 `packages/desktop/src/runtime-keys.ts`；本地密钥匹配及签名验签通过，CI 签名仍待发布验证
- [x] CI：`runtime.yml` 增加手动触发；2026-11-29 [首次运行](https://github.com/arklee/argon-agent/actions/runs/46190948695) 的 x64 `ubuntu-latest`、arm64 `ubuntu-24.04-arm` 构建与离线冒烟均通过，两份 artifact 已生成；正式 release 签名与附件发布仍待发布验证
- [x] 升级：安装立即切换 `current` 但不打断运行中的服务；界面提示“有新版本”→ 安装 →“重启远端服务”（确认框列出将被中断的任务数）；重启 = stop + wait-stopped（未确认则不继续）+ 重连拉起新版本；已在测试机实测安装与重启
- [x] 模型/MCP OAuth 远端回调方案：核查 pi 1.7.0，内置 provider 均有手动粘贴（Anthropic、OpenAI ChatGPT/Codex、OpenRouter、Radius）或设备码（Copilot、xAI、Kimi、Meta、Codex）路径，MCP 登录也有粘贴重定向 URL；远端环境里两处输入框显示“localhost 页面打不开属正常，复制地址栏完整网址”的提示
- [ ] 模型/MCP OAuth 真实登录验收：2026-11-29 OpenAI Codex 浏览器 OAuth 已通过，`gpt-6-luna` 首次请求、客户端重连后请求、backend 重启后请求均成功，远端凭据与会话历史保留；其他 provider、设备码、MCP 和 magpie 插件仍待逐个验收
- [x] 测试环境：`npm run ssh-testbed -- up|down`（Docker Debian sshd，`AllowTcpForwarding no`、精简 PATH、独立密钥与 known_hosts、可选 `--throttle`）+ `npm run remote:dev-deploy`（rsync 源码，`current` 指向 dev 启动器）；desktop 开发版用 `ARGON_SSH_CONFIG` 指定 ssh 配置
- [x] 注销后存活在完整 systemd/PAM 的 VM 上验收（2026-11-29，Ubuntu 26.04 arm64，见 remote.md 18）
- [x] 同机本机桌面与常驻服务共用 ARGON_HOME：main 先取所有者锁，取到则内嵌 backend 并持锁到退出；锁被占且 socket 可连则经网关连接常驻服务（`localMode: "service"`，环境菜单显示“常驻服务”）；锁被占但不可达则显示失败页、不起第二份；常驻服务停掉后自动改为内嵌并重载。2026-11-29 在 macOS 开发版实测连接、回退和 `start` 拒绝（提示可能被桌面占用）
- [x] 验收 `npm run smoke:ssh`（Docker 测试机，2026-11-29 全部通过）：并发冷启动 5 路只起一个服务（修复了并发 `start` 在服务启动中误报 unreachable 的问题）、经 SSH bridge 的 token 拒绝/接受、停止超时（exit 6）与重启、真实运行包两阶段安装、损坏包（exit 7，现有服务不受影响）、并发安装（一个 exit 5）、同版本重装复用；另见目标身份变化（3.2 第一阶段已实测）、Host/Origin 拒绝（网关单测）、注销后存活（VM）、离线运行包（`runtime:smoke`）
- [x] 经 SSH 的慢链路大上传：2026-11-29 在 OrbStack 测试容器中使用 ingress → IFB + 双向 tbf（256 kbit/s），256 KiB 独立上传测速 8.6 s，4 MiB 分块上传 138.7 s，SHA-256 一致；经实际 gateway 验证心跳没有误断线。`npm run smoke:ssh -- --slow-link-only` 可单独重测，结束后关闭限速并恢复 dev 服务

### 3.3 WSL

- [x] Windows 桌面列出并选择 WSL 2 发行版/用户，保存/移除连接；通过 wsl.exe 流式部署和启动同一 Linux runtime，复用签名验证、续传、安装进度与重启流程
- [x] 原型门槛：`wsl.exe` stdio 二进制透明性：2026-11-29 Windows 11 + WSL 2.7.1 / Arch x64 实测，Windows Node 直接 spawn `wsl.exe`，约 16 MiB 全字节值/随机数据往返逐字节一致，慢读背压通过；实际 runtime bridge 的 WS 握手和 `fs.listDir` 通过（见 remote.md“WSL 实机原型”）
- [x] 复用 stdio bridge（`wsl.exe -d … -u … -- … bridge`）、网关、身份确认和重连；显示发行版/Linux 用户、Linux 路径与真实权限能力
- [x] Windows 实机验收（2026-11-29）：Windows 11 Electron 开发构建 + Arch（systemd）/临时 Debian（无 systemd）；二进制透明性、默认空闲退出与独立保活、多发行版、桌面点击安装/停止、重启、主动 terminate 后自动重连；强制退出 Electron 后 150 秒 pi 扩展后台命令完成，187 秒后检查 PID/instanceId 不变且事件回放包含完成消息。没有调用外部模型；真实 provider/MCP OAuth 仍按 3.2 单独验收
- [x] WSL 后台存活原型：2026-11-29 Windows 独立进程入口启动 detached `wsl.exe` 等待 backend 所有者锁；启动者正常退出后 144 秒、强制结束后 135 秒，发行版仍运行且 backend instanceId 不变，stop 后持有者自动退出。无持有者的 systemd + linger 基线会空闲停止。复测脚本 `scripts/wsl-lifecycle-prototype.mjs`，见 remote.md“WSL 后台保活方案”
- [x] 保活正式接入 Windows 桌面：并发 start 合并、Linux flock 去重、PID/实例/锁就绪核验、独立 WMI/PowerShell 启动、停止/升级联动；就绪后才报告 persistent=true，失败显示 WSL 专属提示。环境菜单“停止服务”确认后返回本机并抑制重新拉起

- [x] 提交前审查修复后的 Windows 实机复测（2026-11-29）：名称前缀、helper 并发原子安装/中断残留恢复、锁错误拒绝、WSL 错误提示通过；四路并发启动后启动器退出，158 秒不访问 WSL，backend PID/startedAt 与 keeper PID 不变；停止清理、再次启动，以及修复后的 Electron 连接/菜单停止并返回本机通过

### 后续扩展

独立 server 模式（backend 常驻在服务器上，桌面、浏览器、手机直连）的规划草案见 [server.md](server.md)，待逐项讨论。

- [x] SSH 新增主机、GUI 指纹确认与密码登录（2026-11-30）：单行地址/命令解析写入 `~/.ssh/config`（置于通配 `Host` / `Match` 前，`ssh -G` 自检回滚）、私有 `ControlMaster` 复用、`SSH_ASKPASS` 交互弹窗（主机指纹、密码、私钥口令、OTP），默认自动部署 `~/.ssh/argon_ed25519` 免密公钥并提供 `safeStorage` 钥匙串存密兜底（单次失败熔断防 `fail2ban`）。同时修复远程重连横幅交替闪烁、主动重启误报 `Stop not confirmed` 死锁、一站式「更新并重启」与磁盘已装版本识别，以及网关 `perMessageDeflate` 下子进程 stdio 丢字节导致的高频闪断。见 [ssh-onboarding.md](ssh-onboarding.md)
- [ ] 操作回执查询；过期/缺失回执不等于未执行，不自动重放
- [ ] 多客户端控制租约、接管、只读旁观及旧连接 fencing
- [ ] 多环境同时在线、混合侧栏与后台通知
- [x] WSL / SSH 环境菜单常驻 backend 版本、安装与重启入口；运行版本不一致时显示提示
- [ ] 远端 dev server 按需端口转发
- [ ] 公网/私网 daemon 部署文档、TLS/反向代理、token 管理与系统服务集成
- [ ] 托管纯 web 客户端（浏览器或手机直接访问 daemon）
- [ ] 其他远端平台及 musl 运行包

## 工具预设与工具显示（设计见 decisions D13）

本轮只实现传统模式、codemode、codemode only 三个预设，第三方 Codex 风格扩展的模式只在设计上预留。

- [x] 1. 显示层：协议加 `ToolDisplay` 和 `source`；backend presenter（`backend/src/tool-display.ts`，pi 内置工具名和参数结构只在这里出现）；前端 `web/src/tools/` 按类型划分的渲染器，查找顺序为“来源 + 工具名”覆盖 → 工具名覆盖 → 类型 → 通用；审批卡片使用渲染器的预览
- [x] 2. 嵌套调用：嵌套事件带上父 id、显示描述和来源，`script` 卡片在源码（语法高亮）和输出之间列出子调用，折叠时显示调用次数；嵌套调用仍随父调用审批，但有 diff 预览；pi 不记录嵌套结果，独立的 inline extension `argon-nested-diffs` 把子调用的 diff 存进父结果的 details，重新打开时从 pi 的 `nestedCalls` 记录恢复子调用（输出不可恢复，状态、参数、错误、耗时、diff 可以）
- [x] 3. 预设选择：传统 / Codemode / 仅 Codemode（`backend/src/tool-presets.ts`），设置里选默认，顶栏按会话切换（存为 `argon.tool_preset` 记录，运行中切换则本轮结束后生效）。实现上不用 pi 的配置覆盖（reload 会丢）：用 `setActiveToolsByName` 增减 `codemode` 工具，codemode 的 on/only 通过 Argon 注册扩展时传入的 `mode` getter 每轮读取；加载和 reload 后都会按预设校正
- [ ] ~~4. 审批策略按显示类型~~：不做。权限控制交给沙箱（见下一节），审批维持现有的基本机制（只读工具放行、其余询问、本会话允许、简单的命令前缀规则），不再细化；codemode 的嵌套调用继续随父调用一起审批

后续待办（按优先级）：

- [ ] 预设控制显示偏好（D13 第 4 条）：例如“仅 Codemode”下脚本卡片的子调用默认展开；现在所有预设一样，默认折叠、标题显示“N 次调用”
- [ ] shell 显示退出码：`ToolDisplay` 的 shell 类型加退出码（以及是否后台运行），卡片标题和输出区显示
- [x] 多文件 diff：`ToolCallState.diffs` 按文件给出 diff（`FileDiff[]`，协议版本 2），卡片和审批按文件分别显示；旧会话里的单份 diff 仍能读取
- [x] GPT 用 `apply_patch` 代替 edit / write（inline extension，TS 实现，不引入 Rust 程序；调研见 [tool-modes-comparison.md](tool-modes-comparison.md)，决定见 D17）：
  - 解析和匹配移植 opencode 的 `packages/util/src/patch.ts`（MIT，注明出处）：四级匹配（完全一致 / 忽略行尾空白 / 忽略首尾空白 / Unicode 归一化）、BOM、CRLF；测试补上 Codex `codex-rs/apply-patch` 的用例
  - 用 pi 的 `constrainedSampling`（`openai_lark`）声明 Codex 的 Lark 语法，作为 grammar 工具发出，不接管 provider；工具名用 `apply_patch`
  - 两阶段执行（参考 opencode `plugin/patch.ts`）：先在内存里校验全部文件并算出多文件 diff，校验失败不写任何文件；审批卡片显示完整多文件 diff，一次审批；通过后再写盘
  - 写路径走与 edit / write 相同的沙箱检查；工作区外路径按沙箱越界处理
  - 按模型切换（参考 opencode `tool/model-policy.ts`）：GPT-5 及以上（排除 gpt-4、oss）隐藏 edit / write、启用 `apply_patch`，其他模型反之；与预设并列，可在设置里关闭，切换模型后下一轮生效
  - presenter 把它映射为 `file_change`，子调用（codemode 里调用）同样显示 diff
  - 待补：Codex `codex-rs/apply-patch` 的场景用例只移植了一个（当时连不上 GitHub），其余用例待补
  - [x] opencode 的解析器改为 vendor（D18），只改一行 import，可用 `npm run vendor -- sync opencode-patch` 跟随上游
  - 已知：用户装的扩展若注册同名 `apply_patch`，会替换内置实现，两阶段、审批预览和沙箱检查都不再适用
- [x] 生图：vendor `@narumitw/pi-codex-imagegen`（D18，上游文件不改），工具 `codex_imagegen`；去掉终端菜单和 `/codex-imagegen` 命令，由统一的“OpenAI 专属功能”三态设置控制；输出路径按 write 走沙箱写检查；卡片在标题下直接显示生成的图片。需要 ChatGPT 登录并消耗额度；已用 GPT-6 Astra 在干净的 `ARGON_HOME` 实测（生成、自动放行、重新加载后图片仍在）
- [x] Codex 远程压缩：vendor `@narumitw/pi-codex-compact`（D18，上游文件不改）；去掉 `settings-menu.ts`、pi-tui-kit 和 `/codex-compact` 命令，经工厂的 `settingsRuntime` 读取统一的“OpenAI 专属功能”三态设置；上游未按 `noUncheckedIndexedAccess` 写，backend 经 `entry.js` / `entry.d.ts` 引用，单独的 tsconfig 检查上游代码；压缩卡片对服务端 checkpoint 显示"已在服务端压缩上下文"和说明。已用 GPT-6 Astra 实测：两次连续远程压缩、压缩掉的内容能被模型回忆、重新加载后卡片正确
  - 已知（上游设计）：已有服务端 checkpoint 时换成非 Responses 模型，本地压缩会被取消（避免丢失 checkpoint）；上下文仍会经签发方转换为明文 checkpoint
- [x] 联网搜索：vendor `@howaboua/pi-codex-web-run` 0.0.14 的请求、认证和 HTTP 核心（D18），工具 `web_run`；复用 Argon ModelRegistry 的 Codex 登录，支持其他聊天模型调用。由系统设置 → 常规 → 工具的“OpenAI 专属功能”统一控制；来源卡片提供可点击链接和完整检索内容，沿用工具输出保存历史。离线测试覆盖认证路由、开关、取消、失败和历史投影；真实账号搜索及服务端 ref_id 跨重启有效期尚未实测。
- [x] OpenAI 专属功能统一配置：生图、联网搜索、服务端压缩共用“强制关闭 / 强制开启 / 仅 OpenAI”三态，默认仅 OpenAI（精确匹配 `openai` / `openai-codex`）。模型切换和设置修改即时生效，各会话独立判断；移除原来的三个布尔开关，旧配置缺少新字段时采用新默认值。
- [ ] Codex 额度显示（`/wham/usage`），参考 `@narumitw/pi-usage`
- [ ] GPT 的 Fast / verbosity：在 `before_provider_request` 改写 `service_tier`、`text.verbosity`，参考 `@narumitw/pi-usage`
- [ ] GPT 专用提示词：等工具模式对比（[tool-modes-comparison.md](tool-modes-comparison.md)）做完再定
- [ ] 语音输入：放在最后
- [ ] 第三方扩展注册同名 `apply_patch` 替换内置实现时，在界面上标"未隔离"
- [ ] 已知风险：第三方 Codex 风格扩展的 `exec_command` / `write_stdin` / `apply_patch` 是独立 Rust 程序，不经过 `argon-sandbox`；用户在 `ARGON_HOME` 装了它时沙箱失效。至少要检测到不受沙箱覆盖的工具并在界面上标"未隔离"
- [ ] 各类型的显示细节（按需）：read 内容语法高亮；search 结果做成列表；MCP 工具标题带上服务器名（可用 `source` 或命名空间）；按需注册第一个“来源 + 工具名”覆盖渲染器
- [ ] Codex 风格模式的预设（Structured、Code、TS Notebook、VM Code）：设计上已预留，暂不实现；先按 [tool-modes-comparison.md](tool-modes-comparison.md) 的计划与 pi 传统模式、codemode 做对比
- 已知限制：重新打开会话后看不到子调用的输出（pi 只记录名字、参数、状态、耗时，不记录结果）；diff 已由 `argon-nested-diffs` 保存

## 用户自定义预设（设计见 decisions D29）

- [x] 1. 协议：`AgentPreset` / `ModePromptSlot` 类型，`presets.save` / `presets.delete`，预设系统总开关，`ToolPresetInfo` 加可选的 `mode` / `owner` / `unsandboxed`（不升版本）；旧的 `defaultToolPreset` / `argon.tool_preset` 迁移到新 id
- [x] 2. backend 预设存储：内置预设只读，用户预设存 `$ARGON_HOME`；优先级沿用会话 > 项目 > 全局；全局关闭时跳过预设管理并隐藏前端切换器
- [x] 3. 模式注册：`argon:mode:register` 事件通道（含 `promptSlots`）和 `activate` / `deactivate`；传统 / codemode / codemode only 改走这个接口
- [x] 4. 单一所有者：模式声明 `ownsTools`（或 `promptSlots` 为空）时，跳过预设校正和 apply-patch 切换；"由扩展接管"选项供未声明约定的扩展使用
- [x] 5. 提示词：Argon inline extension 在 `before_agent_start` 按模式声明的 `promptSlots` 修改 `systemPromptOptions`（`customPrompt` / `appendSystemPrompt` / `sections`）；高级模式用 `forceSystemPrompt` 加模板变量
- [x] 6. 工具选择与设置页：按来源分组选工具（替代型工具 `defaultActive: false`，无会话时兜底并保留未加载工具名），按模式渲染提示词槽位，扩展接管的模式标"未隔离"
- [ ] 7. 子代理预设与主预设合并成同一套 schema（支持 `mode: "inherit"`）
- [x] 8. 编辑工具二选一（D29 修订第 1 条）：预设 `editTool`，backend 强制 `apply_patch` 与 edit / write 互斥，旧 `include` / `exclude` 折算；子代理白名单按“编辑工具”理解；设置页改成单选
- [x] 9. 模型专属功能统一调和（D29 修订第 2–6 条）：codex-* 扩展不再自己读 `openaiFeatures` / 改 `exposure`，由 `applyToolSet` 统一启用、本轮结束后生效；预设 `features` 逐项覆盖；`web_search` 与 `web_run` 去重；接管模式让出替代型功能；不再运行时读 `gptApplyPatch`
- [x] 10. 会话加载时对初始模式调用 `activate`（D29 修订第 7 条）
- [x] 顶栏的预设切换器和设置页在接管模式下注明编辑工具、上下文压缩已交给扩展（D29 修订第 6 条）；关闭预设系统时不调用初始模式的 `activate`
- [ ] 子代理与预设的关系（D29 修订末尾“待定”，暂不做）：agent 定义引用预设、提示词也继承；白名单作为调和输入而不是事后裁剪；子代理自己的模式；接管模式下的行为
- [x] D33 子代理：自定义开关、新 frontmatter 字段（display_name / color / disallowed_tools / memory / enabled）、持久记忆、运行名、插话、`@agent` direct 提及、宽松模型名
- [ ] 子代理后续（D33 暂不做）：后台运行与 `get_subagent_result`、嵌套子代理、worktree 隔离、`@` 提及的 model 模式与自动补全、`prompt_mode: append`、pi 包自带 agent
- [ ] 待定：`deactivate` 的清理约定；提示词模板变量清单

## 对话界面打磨（设计见 decisions D21）

- [x] 暗色主题输入框使用独立的深灰背景，与聊天区域区分；浅色主题保持不变
- [x] 按轮折叠：回答开始时把过程折叠成一行汇总；运行中显示实时计时
- [x] 折叠方式可选（D21 第 2 条）：回复后折叠 / 始终展开 / 始终折叠（以正文为边界分段，标题显示当前活动）；修复运行中说明文字被误判为回答导致过程反复折叠
- [x] 工具行：连续调用合并、codemode 按子调用汇总、文件修改和待审批的调用保留卡片样式
- [x] 轮次页脚：耗时、输出速度、改动文件（点开看各文件 diff）；backend 记录 `completedAt` / `generationMs`（`argon.message_timing`）
- [x] 字体：界面、内容、代码分开设置字体和字号
- [x] 文件链接（D22）：工具行、改动文件、Markdown 链接可点开，在右侧面板查看（`fs.readFile`，行号锚点、高亮、Markdown 预览、diff 标签）
- [x] 配色方案改为由种子色推导（`lib/scheme-derive.ts`）：底色保留色相、压低 chroma，按默认方案的明度阶梯分层；primary 改为接近中性、带强调色调的墨色，强调色本身只用于 focus ring 和侧栏 primary；测试保证正文 ≥ 10:1、次要文字 ≥ 4.5:1。导入的 Base16 / 三色种子格式也走同一套推导。桌面版只有默认方案的侧栏保留半透明
- [ ] 语义色 token（`--warning` / `--success` / `--info`），替换组件里写死的 amber / emerald / red / sky（约 35 个文件），并让每个方案给出协调的值
- [ ] 文件链接后续：桌面版"在编辑器中打开 / 在访达中显示"（仅本机 backend，URL scheme 白名单）；提示词约定链接格式；面板宽度可拖动；agent 改了正在看的文件时提示刷新
- [ ] Markdown 排版细节（等用户给出具体问题）
- [ ] 便捷功能（待选）：跳到上一条/下一条用户消息、回到底部按钮、长用户消息折叠、一键展开/折叠所有过程
- [x] 运行状态合并成一行（`lib/activity.ts`）：整轮常驻，只换文字（等待模型 / 思考中 + 思考摘要标题 / 写工具参数 / 执行工具 / 回复中 / 压缩），带计时；轮次标题不再计时。发送后立即显示用户消息和状态（`sendingPrompt`），不等 backend 回包；流式工具参数从不完整 JSON 里取出命令/路径，不再显示原始 JSON
- [x] 流式正文平滑延迟降到 0.5s，流结束后 0.2s 内补完；Markdown 和每一行转录加 error boundary（懒加载 chunk 失败不再整页白屏）
- [ ] 运行中说明文字先显示在回答位置、模型接着调用工具时又挪进过程区，布局会跳；考虑流式中的尾部文字先留在原位，确认是最终回答再归位
- [ ] 第三方 Codex 风格扩展的 `exec` / `wait`（旧会话里有）目前按通用工具显示；做那个预设时在 presenter 里映射成 `script`

## 右侧面板（设计见 decisions D26；当前优先）

决策见 [D26](decisions.md#d26-右侧面板文件git终端)，细节见 [side-panel.md](side-panel.md)：对话区右侧可展开的面板，顶部 tab 切换文件、Git、终端，以后加浏览器、side chat。

- [x] R0 外壳：开关按钮（⌘⌥B / Ctrl+Alt+B）、tab 栏、`side-panel` store，现有文件面板（D22）迁入“文件”tab
- [x] R1 文件（只读）：文件树（`fs.listDir` 的 `tree` 模式：显示点文件，隐藏 `.git`、`node_modules` 和 gitignore 的条目）、多个打开的文件用二级 tab 切换、文件拖进输入框插入 `@path`（图片作为附件）
- [x] R2 Git（只读）：当前分支、改动列表、diff、最近提交记录，cwd 下有多个仓库时分组显示；即下一节的 P1。刷新靠 `git_changed`（`.git` 目录 watch + 一轮结束）加前端 10 秒轮询
- [x] R3 终端：backend PTY（@lydell/node-pty，Node / Electron 共用 N-API 预编译包，已在两者下实测）、`terminal.*` 协议、xterm.js、按 seq 断线补发；每个 cwd 多个终端（二级 tab）、重启后保留输出记录（`$ARGON_HOME/terminals/`）、选中输出发进对话
  - 待验证：打包后的桌面应用、Linux / Windows 实机终端（远程运行包构建时会做一次加载检查）
  - [x] 历史按终端串行异步写盘，关闭时等待最终保存，删除与在途写入串行；POSIX 启动前检查 shell 可执行性，修复无效 `$SHELL` 的回退
- [x] 文件树自动刷新：工具/整轮结束、重连和页面恢复触发，10 秒可见轮询覆盖外部变化；合并事件、按目录去重请求，刷新保留展开状态
- [x] 已打开文件自动刷新：代码、Markdown、图片沿用事件与可见轮询，去重在途读取并忽略过期响应；未变内容保留，内容变化不重复跳回行号锚点，删除后显示错误并继续尝试恢复
- [x] 历史提交详情：点击提交展开文件列表和 diff；新增 `git.commitDiff` 方法及同名能力，旧 backend 仍显示只读列表；初始提交对空树、合并提交对第一父提交，HEAD 未变时刷新保留已加载的历史页
- [x] 实际界面验收（2026-11-29）：隔离 backend + 浏览器，验证 Markdown/代码/图片自动更新、文件删除恢复、代码滚动不回跳、历史分页与展开状态、初始/合并提交、二进制与纯重命名；修复窄窗口面板挤出视口，剩余对话宽度不足 680px 时覆盖对话区，隐藏被覆盖的输入区和宽度拖动柄
- [ ] R4 浏览器、side chat

## Git 与 worktree（规划草案，P2 起推后）

方案草案见 [git.md](git.md)。P1 随右侧面板 R2 一起做；P2–P4 推后，文末“待讨论”到时再定稿。

- [x] P1 只读：`git.repositories`（多仓库目录）/ `git.status` / `git.diff` / `git.log`、`git_changed` 事件（右侧面板 R2）
  - 待验证：受限环境下 `fs.watch` 报 EMFILE，测试里跳过了原生通知；实机靠前端轮询兜底
- [ ] P2 提交类：暂存、取消暂存、丢弃、提交、切换和新建分支
- [ ] P3 worktree：创建、在其中开会话、侧栏层级、合并、删除
- [ ] P4 增强：setup 脚本、生成 commit message、创建 PR、diff 评论发给 agent

## pi 扩展的 TUI 兼容（设计见 decisions D27）

决策见 [D27](decisions.md#d27-pi-扩展的-tui-兼容)，细节见 [tui-compat.md](tui-compat.md)。后端交给 Codex，前端由 Claude 实现。

- [x] T0 门槛：`initTheme("dark")`；pi 示例 `tools.ts` / `preset.ts` 的真实 SDK 测试；桌面构建把 pi / pi-tui 作为外部依赖，去重后只有一份，无需补丁（安装后的应用未实测）
- [x] T1 backend `tui-host.ts`：抓取式渲染识别 SettingsList / SelectList，动作翻译，终端视图兜底，活交互与 `interactions.tuiAction`、`interaction_updated`
- [x] T2 前端 `TuiCard`：设置面板 / 选择列表 / 面包屑返回，xterm 终端视图（2026-11-29 浏览器实测：开关、分段、下拉、子菜单、选择、关闭、终端按键与宽度）
- [x] `ctx.mode` 改报 `"tui"`：pi 文档让扩展用 `ctx.mode === "tui"` 守卫自定义组件，报 `"rpc"` 时 pi 示例 `tools.ts` / `todo.ts` / `qna.ts` 直接拒绝运行；集成测试改用未修改的 `tools.ts`。项目信任阶段（无 UI）仍报 `"rpc"`
- [x] 用已安装的第三方扩展实测（2026-11-29）。修复：根标题在子菜单中保持不变、去掉框线和重复的子菜单标题、单值条目作为可点击的操作行（新增 `activate` 动作）、pi-tui 光标标记（APC 序列）转成反显（否则 xterm 会吞掉整行，输入框的值不可见）、xterm 在 resize 后写入时崩溃并拖垮整个页面
- [ ] 语义视图里用不了的扩展自有交互（如 `/codex` 用 Tab 切换标签页）：不为单个扩展的画法做专门组件（2026-11-29 决定，已撤回标签页识别），改用通用的 TUI 兼容手段，候选：语义视图的说明文字保留 ANSI 样式、卡片获得焦点时把控件不处理的按键转发给扩展
- [x] T3 backend 显示类：工具 `renderCall` / `renderResult`（含 `registerToolRenderer`，内置工具除非被扩展覆盖否则不走）、消息与条目渲染器、footer / header，历史投影缓存；新增 `tool_view`、`extension_chrome_changed` 事件
- [x] T4 前端 `AnsiBlock`：工具卡片扩展视图（可切回原始输出）、notice、header / footer（2026-11-29 用 pi-ai 的 faux 模型 + 测试扩展实测，含 backend 重启后的历史投影）
- [x] T5 用 pi 自带的 12 个示例扩展冒烟（结果见 tui-compat.md“冒烟”）；CLAUDE.md 的 pi 升级检查清单加上 pi-tui 私有字段、keybinding id、主题模块、光标标记和 ToolRenderContext 的核对
- [ ] 以后：输入框类（`setEditorText` 等）、`registerShortcut` 入口、小游戏与交互式 diff 的专门适配

## 扩展的 GUI 插槽（设计见 decisions D28，作者文档见 extension-ui.md）

- [x] S1 前端 slot 注册表（`packages/web/src/slots/`）。已实现 `sidePanel.tab`、`settings.section`、`composer.status`、`composer.action`；D28 规划的 `chat.header.action`、`tool.renderer` 还没做
- [x] `composer.action` / `composer.status` 开放给受信模块（宿主 API v1 新增，组件收到 `{ sessionId }`，只在加载了该扩展的会话里显示）
- [x] S2 backend 在会话状态里报告已加载的扩展 id（`loadedExtensions` / `extensions_loaded`，经 reducer 同步）
- [x] S3 内置功能迁移为内置 client 模块并绑定归属：右侧面板四个 tab、设置页 MCP / Subagents 分节（`web/src/slots/builtin.tsx`）；2026-12-01 浏览器实测隐藏与排序。目前只实现了 `sidePanel.tab` / `settings.section` 两个 slot，其余随 S4 按需加
- [x] S4 扩展通道：`extensions.call`、`extension_event`、`extensionStates`、能力 `ui.extensions`
- [x] S5 第三方扩展的前端代码：`argon:ui:client` 声明、`extensions.clientModule`、sandbox iframe 宿主 API（`window.argon`），2026-12-01 用 `packages/backend/skills/argon-extension/references/argon-ui-counter/` 浏览器实测侧栏 tab 与设置页
- [x] S6 受信扩展在主 React 树运行：按连接的开关（默认开），`argon:ui:client.module` + `activate(host)`，宿主 API v1（`web/src/slots/host.tsx`）；2026-12-01 浏览器实测受信 / iframe 切换
- [ ] 受信模块的侧栏 tab 不随当前会话切换（模块只要任一会话加载了就注册），以后让 `registerSlot` 支持按会话归属
- [ ] 扩展只能使用应用已用到的 Tailwind 类；以后考虑给宿主 API 提供样式原语或允许扩展注入 CSS
- [x] 侧栏 tab 栏放不下时切换为紧凑模式（只显示图标，选中的 tab 保留标题，悬停显示名称）
- [x] 扩展的设置页由任一已加载会话提供（优先当前会话）；完全没有已加载会话时仍不显示，以后考虑全局声明

## 扩展编写 skill（设计见 decisions D36）

- [x] `composer.action` / `composer.status` 开放给第三方扩展（见上一节）
- [ ] 宿主 API `composer.insertText` / `setText` / `getText`
- [ ] `extensions.call` 大小上限，大的二进制复用分块上传
- [ ] 桌面版放行麦克风权限；iframe 模式下不显示需要麦克风的入口
- [x] `argon-extension.d.ts`（`argon:ui:*` payload 与宿主 API 类型），随 backend 发布
- [ ] 重载扩展并返回结果的工具：加载错误、`loadedExtensions` / `extensionClients` 登记情况、前端激活与渲染报错回传
- [ ] 子代理预设校验（frontmatter、模型名、工具名）
- [ ] 写入扩展 / agent 目录时单独审批（auto 模式下也一样），重载需用户同意
- [x] 三个 skill 的内容（`packages/backend/skills/`）
- [x] 三个 skill 注册为内置扩展（`authoring-skills.ts`），接入全局扩展开关；子代理预设 skill 按 `subagents.customize` 提供；"技能与资源"页显示"内置"分组（只读，可查看）
- [ ] 实测桌面打包和远程容器里能找到 skills 目录
- [ ] 切换 `subagents.customize` 时发 `resources_changed`，让"技能与资源"页刷新；会话仍需重载才生效
- [ ] 验收冒烟：写一个计数器侧栏 tab；给一个用 SettingsList 的示例扩展加设置页；写一个只读审查子代理；给语音输入扩展加输入框按钮（含远程 backend）
- [ ] CLAUDE.md 加规则：改 `argon:ui:*` / 宿主 API / slot 时同步更新 skill、`.d.ts` 和文档

## 阶段 4：对 pi 的深度定制（按需）

按 D7 的优先级处理，先确认官方是否已有等价入口。

- [ ] 重试上一次失败的回合（percho 用补丁实现了 `retryLastFailedTurn`）
- [ ] 判断会话"真正空闲"的可靠接口（percho 补丁中的 `tryAcquireIdleLease`），后台卸载、reload 时需要
- [x] 子代理（subagent）的可视化（内置 `builtin:subagent` 扩展、单任务/有界并行、`general-purpose`/`Explore`/`Plan` 预置角色、自定义 Markdown、上下文继承、`resume` 续聊、实时卡片与只读检视、设置页配置）
- [x] 放宽子代理额外权限：Explore/Plan 支持只读 bash；移除子代理专属 Git/状态路径硬拦截；不再硬禁嵌套委派，改用提示词约束，保留角色工具范围、显式 deny 与正常审批/沙箱
- [ ] Argon 专属工具（customTools）：例如在 GUI 中预览文件、打开浏览器预览

## Profile 与首次启动引导（设计见 decisions D35，细节见 onboarding-profiles.md）

- [x] backend：六个模板、`presets.createFromTemplate`、`shellTool` / `editTool: "none"`、核心功能开关（子代理、todo、plan mode、ask、浏览器）、onboarding 状态与老用户迁移
- [x] web：设置页 Profile 列表 / 新建向导 / 分标签编辑器（逐个工具开关、与模板差异标记）
- [x] web：首次启动引导（欢迎、外观带预览、模型、Profile、权限、扩展、项目、完成），设置 → 关于 可重新运行
- [x] 浏览器实测（2026-12-05，新 `ARGON_HOME`）：引导全流程、断点续走、创建两个 Profile 并设默认、编辑器工具开关保存、向导按模板限制模式
- [ ] 实测老用户升级后不弹引导；实测模型登录后的模板推荐
- [ ] 模板升级的"查看差异并合并"界面（目前只显示"模板有更新"）
- [ ] `exec_command` 作为 `shellTool` 新取值恢复（先满足 D34 的条件）

## 技术债与已知问题

- [x] Todo 任务中断后仍转圈：折叠栏和展开列表的动画仅在会话运行时启用，停止后保留未完成进度并显示静态图标；补充停止、恢复运行及无活动会话的回归测试。

- [x] 浏览器 controller 每次工具使用检测连接配置变化，等待旧操作完成并关闭后重建；配置不变复用，关闭与会话 shutdown 串行清理（含针对性生命周期测试）。

- [x] Linux CI 的真实 PTY 测试退出码丢失：忽略 POSIX PTY 正常关闭的 EIO 和暂时不可读的 EAGAIN，等待 onExit 提供真实退出码；补充正常/非零退出码、尾部输出和暂时不可读的回归测试。

- [x] backend 全局异常兜底（2026-11-29，`crash-guard.ts`，装在 `startBackend` 里，dev、桌面、远程常驻服务都覆盖）：未捕获异常和未处理的 Promise 拒绝只记日志并发 `backend_error` 事件给前端提示，backend 继续运行；60 秒内 5 次未捕获异常才认为进程已坏，先尝试关闭（最多 5 秒）再以 1 退出，交给上层重启。未做：把错误归属到具体会话（只让那个会话失败）；desktop 重启计数不清零、无退避（见 [process-isolation.md](process-isolation.md) 待讨论第 2 条）
- [ ] `apply-patch.test.ts` 的 “replans inside pi's mutation queue” 在整套测试并发运行时偶发失败（`Failed to find expected lines in a: two`），单独运行稳定通过；2026-11-29 远程改动期间观察到两次，与远程代码无关，待查是否共用临时文件或依赖时序
- [x] v0.1.4 的 CI / Release 被 Markdown 格式检查阻断：修正 decisions D21 列表段落缩进；Release 的打包任务此前尚未执行。
- [ ] 排查 `apply-patch.test.ts` 的 mutation queue 用例偶发失败：扩展管理回归时一次全量运行报 `Failed to find expected lines in a: two`，单独重跑及随后两次全量均通过；尚未确定触发条件。

- [x] v0.1.2 macOS Release 的主题冒烟偶发失败：原生主题更新后固定等待 200ms，未等待 Chromium 媒体查询和页面颜色同步；改为在 5 秒内等待三者持续一致 200ms，覆盖从浅色/深色返回系统主题，超时输出完整状态
- [ ] 本地桌面冒烟偶发在剪贴板检查前未获得焦点（`Document is not focused`，重跑通过）；应等待页面实际获得焦点，避免依赖固定 200ms 延迟

- [x] 压缩成功后对话里不出现压缩卡片（要重新打开会话才有）：pi 1.6.1 手动和自动压缩写入 compaction 条目时不发 `entry_appended`；改为在 `compaction_end` 带结果时补发
- [x] 添加项目对话框：路径很长时底部路径不换行，对话框被撑出视口，"添加项目"按钮点不到。对话框网格列改为 `minmax(0,1fr)`，路径可收缩并截断
- [x] 首次 Release 三平台冒烟在备份空剪贴板时失败：Electron 可返回 `types` 为空的条目，构造 `ClipboardItem` 会报错；备份时过滤空条目，保留复制、读取权限和恢复检查。修复后仍需 GitHub 三平台重验

- [x] 扩展自己注册的 MCP 服务器（`registerMcpServer`，不在 mcp.json 里）在对话里关闭只在本次运行时有效：pi 对 `scope: "extension"` 的条目不调用 `updateConfig`。已在补丁里加 `registeredServerConfig` / `updateRegisteredConfig` 两个选项解决（D16）
- [x] Windows 安装 Magpie 插件报 `spawn npm ENOENT`：根因是 magpie-pi 抽取时去掉了上游的 Bun 下载，改成依赖系统 npm 和 Bun。magpie-pi 0.3.0 改为首次使用时下载钉住的 Bun 1.4.2 并用 `bun add` 安装，backend 已升级；`plugins.change` 请求超时放宽到 10 分钟以容纳首次下载。Linux 端到端已验证，Windows 打包版仍待实机验收安装和运行插件
- [x] Windows 打包版安装社区插件后弹出关不掉的终端窗口：magpie-pi 启动插件 supervisor（控制台程序）时没加 `windowsHide`，而 backend 所在的 utilityProcess 没有控制台，Windows 就给它新建了可见窗口，插件启用期间一直存在。magpie-pi 0.3.3 修复，backend 已升级；仅影响 Windows，尚待实机验证
- [x] backend 的 fetch 不认 `HTTP(S)_PROXY`：SDK 嵌入不经过 pi CLI 的 `configureHttpDispatcher`，`http-proxy.ts` 按 pi 的参数装全局 `EnvHttpProxyAgent`
- [x] 只认环境变量代理：Windows / macOS 的系统代理设置（不导出环境变量的代理客户端）目前不生效，可在 desktop 里用 `session.resolveProxy` 查到后传给 backend；已增加按环境独立的内置 HTTP(S) 代理设置（`auto` / `manual` / `direct`），覆盖全局 fetch、Bun 与搜索工具下载、沙箱上游代理及桌面端远程 runtime 下载，WSL 在 `auto` 模式下经 `WSLENV` 继承宿主机代理而 SSH 保持独立
- [ ] Windows backend 全量测试适配：本机运行发现 models-config 的 POSIX mode 断言、sandbox / uploads-gc 的 symlink 权限、session-prefs 的 ENOTDIR 预期失败，并出现文件替换 rename EPERM 日志；需区分平台语义、权限前提和实际文件替换问题

- [x] 系统设置“常规 → 工具”集中展示默认工具模式和默认沙箱模式，保存后用于新会话

- [x] 递归 grep / find 检查受保护路径的父目录，避免从上层目录搜索绕过凭据读保护

- [x] 桌面消息复制被统一拒绝权限的策略拦截：仅向 Argon 主页面开放 `clipboard-sanitized-write`，继续拒绝读取及子框架权限；桌面冒烟覆盖中文、多行复制和读取拒绝

- [x] 其他客户端（或 API）卸载会话时，正在查看该会话的标签页会退回首页：`SessionMirror` 现在保留已保存会话的状态并标为已卸载，任何操作前先 `reopen`（经 `sessions.open`，强制采用新快照）；会话文件已被删除时才退回首页
- [x] 被拒绝的工具调用在历史回放中显示为 error：拒绝时追加 `argon.tool_blocked` 自定义条目，`projectHistory` 回放为 blocked
- [x] 某些机器上 `os.hostname()` 返回 IP：环境名改用 `scutil --get ComputerName`（macOS）/ `hostnamectl --pretty`（Linux），否则去掉 `.local` 的主机名
- [x] 每次 `sessions.list` 都全量解析会话文件：`SessionIndex` 缓存 pi 的列表，以会话目录的指纹（路径、大小、mtime）判断是否失效，只做 stat 不再逐个解析
- [x] 上传清理无法扫描 pi 会话目录之外的未加载会话：现在也扫描已知项目的 `sessionDir`，以及 Argon 打开过的目录外会话文件（记在 `session-prefs.json`）
- [x] 还没写入文件的新会话，在列表里的 createdAt 用的是当前时间：改用会话头的时间戳
- [x] 任一工具事件都会让所有消息组件重新渲染：按消息比较其工具调用引用，只更新关联行。
- [ ] 后端重启会中断正在运行的任务（目前符合预期）。远程 daemon 阶段需要考虑任务能否恢复
- [x] "本会话总是允许"只保存在内存中：现在写成 `argon.session_allow` 自定义条目，重新打开会话后恢复
- [ ] 虚拟滚动：第一次跳到未测量的区域（拖滚动条到顶、按 Home）会因估算高度停在离目标还有一段的位置。已缓解：按会话缓存各行实测高度（最多 20 个会话，切回时恢复），Home / End 改用 `scrollToIndex`。首次打开长会话时拖滚动条仍可能不准，未在真实长会话上验证
- [ ] 虚拟滚动：曾观察到一次流式输出时上滚后被拉回约 470px，之后 3 次复现未再出现，需要继续留意
- [x] 扩展 `newSession({ withSession })` 回调里发出的通知会丢失：没有客户端订阅时发出的通知暂存（最多 20 条、60 秒内），随第一个客户端拿到的快照（`SessionSnapshot.notifications`）补发一次
- [x] pi 没有导出 `builtin:llama.cpp`：按文件路径从已安装的 pi 包动态导入（`exports` 只限制裸模块名），失败时记警告并跳过。升级 pi 时要确认路径仍然存在
- [x] 扩展调用 `ctx.shutdown()`：CLI 会退出进程，Argon 只卸载该会话（等本轮结束），其他会话不受影响
- [x] 编辑重发后，侧栏标题仍取会话文件里的第一条用户消息（pi `SessionInfo.firstMessage`），而不是当前分支的（已加载会话取当前分支的首条消息，并优先显示自动生成的标题。）
- [x] 后端没启动或连接断开时，只在侧边栏底部显示一个黄点，没有明显的离线提示；断线期间点击发送会一直等到请求超时（主区域显示重连倒计时，离线时禁止发送并保留草稿。）

- [x] 项目信任跳过了 pi 的 `project_trust` 扩展事件：现在按 pi 的顺序先问用户级扩展（`remember` 时保存），GUI 显示由哪个扩展决定（decisions D11）。"仅本次"的决定仍只在内存中，backend 重启后失效，这与 pi 的 session-only 语义一致，作为设计保留
- [x] 诊断只能看不能清除：问题面板可清除扩展和模型问题（`sessions.clearDiagnostics`，加载问题保留到修复为止）；同样的错误合并计数，不再刷满 100 条上限

- [x] Argon 全局配置、凭据、会话和项目配置目录与 pi CLI 隔离（D10）
- [ ] 两个 backend 共用同一个 `ARGON_HOME` 时（例如 `npm run dev` 和 `npm run smoke` 同时跑），启动时会并发安装 settings 里的 pi 包，npm 报 `ENOTEMPTY`。可考虑给包安装加锁，或冒烟默认用独立的 `ARGON_HOME`
- [ ] 已卸载且不是当前查看的会话被删除后，前端 mirror 里仍保留它的旧状态，直到刷新页面（不影响显示，只占内存）

- [x] 外观设置（浅色/深色/跟随系统）只在 web 端生效，Windows 标题栏按钮底色仍跟随系统：desktop 加了只暴露 `argonDesktop.setTheme` 的 preload，main 设置 `nativeTheme.themeSource`，标题栏覆盖随 `updated` 事件重绘；桌面冒烟验证该通道
- [ ] 桌面打包：Windows/Linux 尚未实机验证；当前全部运行时依赖解包，后续缩减体积时需保留 worker、WASM、动态扩展及子进程路径兼容性（D14）

- [x] Windows 桌面基础适配：按平台/架构定位冒烟可执行文件，动态 ESM 导入使用 file URL；fd 补全支持 Windows PATH 与 .exe；Web dev runner 通过 Node 启动 npm JS 入口，避免直接 spawn npm.cmd；NSIS 按用户安装；补充 PowerShell 使用说明和 Windows 打包冒烟 CI
- [x] Windows 桌面冒烟剪贴板换行兼容：读回文本将 CRLF 归一化为 LF 后比较，修复 v0.1.1 发布中复制断言失败；待 Windows CI 复验
- [x] 桌面主题冒烟反馈竞争：Windows / macOS x64 发布日志中直接设置原生深色主题被前端 system 偏好重置；改经前端 storage 同步路径更新偏好，等待原生同步并验证 light / dark / system 与页面颜色一致（Windows CI 待复验）
- [ ] Windows 验收：运行新增 CI，并实机验证中文/空格路径、Git Bash 工具审批、OAuth 回调、MCP 子进程退出、安装/卸载、托盘点击切换及关机/注销时不阻塞（`session-end`）；Windows CI 尚未在本轮运行

- [x] 社区插件开关：设置 → 插件 里启用/停用，首次启用时下载 Bun（进度、失败 URL、换源重试）；下载源可选 GitHub / npmmirror / npmmirror CDN / 自定义 HTTPS 地址，`ARGON_BUN_MIRROR` 可在 backend 固定；保留 SHA-256 校验。可选用 backend 机器上已安装的兼容 Bun（≥ 1.3.14）而不下载。依赖 magpie-pi 0.3.2（`prepareBun` / `bunReady` / `findBun`）。
- [x] 社区插件账号详情与签到：magpie-pi 0.3.4 暴露插件的 `auth.usage` / `auth.checkin`（嵌入接口 + `/magpie-account` 命令，无需本地补丁）；Argon 增加 `providers.account` 能力与 `providers.accountUsage` / `providers.checkin`，设置 → 提供方 对已登录插件提供方展示套餐、额度窗口/进度、重置倒计时、积分余额及每日签到按钮（退出登录后即拒绝访问，不绕过 pi 登录态）。

- [x] 升级 pi 到 1.8.0（2026-12-04）：补丁涉及的文件与 1.7.0 逐字节相同，只改文件名；pi-agent-core 与 pi-tui 的 SettingsList / SelectList 未变。1.8.0 的 `SessionManager.open(path)` 不传 `sessionDir` 时，`/new`、`/fork`、`/clone` 改用 cwd 的默认目录，`managed-session.ts` 的三处 `open` 显式传入原文件目录（subagent 传它的 sessionDir），保持新文件与源文件同目录。lockfile 需先删掉旧的 pi 条目，否则会留下 1.7.0。`npm run smoke`（openai-codex/gpt-6-luna，临时 ARGON_HOME）与 TUI 示例冒烟通过
- [x] 升级 pi 到 1.7.0：补丁原样可用；`magpie-pi` 的 peer 依赖钉在 `~1.6.0`，会让 npm 再装一份 1.6.1 并把补丁打在旧的那份上，根 `package.json` 用 `overrides` 统一到 1.7.0
- [x] `npm run smoke` 的 "Write diff" 步骤还在读 D17 之前的 `ToolCallState.diff`，GPT 模型下也不会用 write：改为检查 `diffs`，并接受 write 或 apply_patch
- [ ] `scripts/*.ts` 不在任何 typecheck 里（tsx 直接运行），协议改字段时冒烟脚本不会报错，上面的 `diff` → `diffs` 就是这样漏掉的
- [ ] `npm run smoke` 直接使用真实的 `~/.argon`，会继承用户设置（例如默认工具预设为 codemode_only 时 "Sandboxed bash" 会失败）；可以让冒烟使用临时 `ARGON_HOME`，只复制凭据和 environment.json

- [x] 常规 CI 的两项远程测试失败已修复（2026-11-29，[通过记录](https://github.com/arklee/argon-agent/actions/runs/46192749813)）：5 MiB bridge 校验改用 `Buffer.equals()`，CI 耗时 318 ms；清理失败诊断确认为同用户 systemd 的 `/proc/<pid>/exe` 返回 EACCES，触发保守跳过清理。清理规则测试改用可控 procfs 夹具，增加权限不足时保留全部版本、活动旧运行包保留及退出后回收测试；不放宽生产清理保护，保留 stderr 诊断。全量 typecheck、lint、tests 通过。

- [x] 内置浏览器控制（`builtin:browser`）：基于 `playwright-core` 实现 ARIA 快照 + `@eN` 引用、多会话共享连接池、读写分级审批、`tool-display` 摘要、超长快照落盘，以及 `ExtensionBridgeServer` + `packages/chrome-extension/`（Manifest V3）扩展桥接骨架
- [x] 浏览器设置 UI：在通用设置页暴露浏览器模式切换（独立 Profile / Chrome 扩展 / CDP）、headless 开关、自定义浏览器路径和 CDP 地址，动态生效
- [x] CDP 地址留空时默认连接 `http://127.0.0.1:9222`，保留显式地址和 `ARGON_BROWSER_CDP_URL` 的优先级，同步连接池键与设置说明
- [ ] Chrome 扩展模式运行时串联：backend 启动时自动拉起 `ExtensionBridgeServer`、设置页展示桥接端口/Token 与连接状态，以及 `playwright-core` 经扩展桥接的浏览器级 CDP 握手实机验证
