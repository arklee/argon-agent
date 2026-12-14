# 已完成

从 [roadmap.md](roadmap.md) 移出的已完成条目，按原来的阶段和功能线归档，供回溯“当时做到了哪一步”。更细的过程看 git 历史和对应的功能文档；决策背景见 [decisions/](decisions/README.md)。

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

## 阶段 1：Web 版 MVP 打磨

### 对话体验

- [x] 后端测试隔离 Argon 和 pi 存储目录，校验 Goal 测试会话写入临时目录，避免侧栏反复出现 `argon-goal-*` 项目。

- [x] Goal：修复启动期取消、图片丢失、过期操作和中断后用量回退；每次模型回复记录非缓存 Token 和运行时间，连续三轮结果重复或为空才自动判定停滞。支持运行中编辑、完成后重新开启、目标栏提高总预算并继续；区分「仅继续本轮」与「继续目标」，展示中断、错误、服务额度等原因。恢复历史分支不会自动发请求。

- [x] 长期目标：`/goal [--tokens N] <目标>` 启动，`/goal` 查看，支持 `pause`、`resume`、`edit`、`complete`、`clear`。内置扩展在 pi 处理完重试、压缩和队列后续跑，目标栏随会话分支恢复；手动停止、出错、连续 3 轮没有成功执行任务工具或单次运行满 20 轮时停止续跑。可选预算累计输入、缓存写入和输出，不含缓存读取，按模型回合检查，允许单次超出；`/goal resume --tokens N` 可提高总预算。
- [x] 修复 D45 对话重构后生图预览丢失：生成结果接入 pinned 卡片的内联区域，兼容扩展渲染视图，收起过程仍可见；增加回归测试。
- [x] 生成图片作为独立 artifact 展示在过程折叠之外；工具过程保留提示词和运行状态，不重复展示大图。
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
- [x] 输入框的缓存命中率以会话累计为主，另列上次请求；输入框和洞察仅在全部命中时显示 100%（见 [统计口径](session-inspector.md#2-kv-cache-命中率增强)）。
- [x] 长会话的虚拟滚动（列表虚拟化）：virtua 自动测量行高，浏览器页内查找仅覆盖已渲染的行。
- [x] 主对话按会话在内存中记住阅读位置（可见行和行内偏移）。切换会话或隐藏窗口后可接着读，原本贴底则继续跟随新消息；退出应用、切换后端或删除会话时清除，不写入会话文件。
- [x] 长会话里的嵌套工具调用按父调用建立索引，同一份工具状态下构建对话、取行数据和计算改动共用索引，避免流式输出时每个脚本都扫描全部工具。
- [x] 流式文字按受影响的轮次增量构建对话和行，复用未变化的历史；工具按新旧父链失效，历史替换回退到全量构建。折叠选择和行高共用最近 20 个会话的缓存。
- [x] 错误和自动重试的展示优化；被中止的回合给出明确提示（失败卡片支持重试，自动重试显示次数和原因，中止回合显示标记。）
- [x] 失败或被停止的回合原地继续（2026-12-08）：原先失败卡片的“重试”等于重新生成，会把本轮已做的工具调用丢到旧分支，模型不知道文件已改过。新增 `sessions.continue`（能力 `sessions.continue`）：在当前分支追加隐藏的 `argon.continue` 自定义消息（`sendCustomMessage` + `triggerTurn`，不改 pi），报错/中止的 assistant 消息由 pi-ai 回放时跳过，所有模型可用。失败卡片给“继续”和需确认的“重新生成”（确认文案说明文件改动不会撤销），被停止的回合旁也有“继续”；旧 backend 只显示重新生成。
- [x] 键盘快捷键：新建会话、切换会话、停止、聚焦输入框（支持按键切换会话、在输入框内停止、直接打字聚焦，以及 ? 帮助。）
- [x] 粘贴大段文本时折叠显示（2026-11-29）：超过 10 行或 1000 字符的纯文本粘贴在光标处变成 `[粘贴 #1 +123 行]` 标记（单行长文本显示字符数），附件条出现卡片，可预览原文或删除；删卡片去掉标记，删标记卡片也消失；发送时在原位置展开，模型看到原文。草稿连同粘贴原文一起保存。编辑重发时：本页面发出的消息按发送时的标记精确还原，其他消息（刷新后、旧消息）把超过阈值的段落和代码块重新折叠；分叉带入的草稿、恢复的排队消息同样折叠。实现：`lib/pastes.ts`、`components/PasteChips.tsx`。只改前端，不改协议。

### 会话管理

- [x] 会话重命名、删除或归档，以及搜索（支持内联重命名、删除文件及侧栏搜索。归档用 `sessions.setArchived`，记在 `$ARGON_HOME/session-prefs.json`，pi 没有归档概念；已归档的会话不在侧栏显示，统一在“设置 → 已归档的会话”里按项目列出，可搜索、打开、取消归档或删除）
- [x] 会话树：分叉（fork）、在分支间导航（`navigateTree`）、克隆（用户消息可分叉并带入草稿，可切换同级分支或复制当前分支。）
- [x] 会话树导图（一期）：主内容区自上而下导图（Turn 折叠 + 分叉/里程碑拆开 + 步骤下钻）、路径高亮、右侧详情预览与跳转/分叉/书签/克隆操作，预留 Request Inspector 扩展口，见 [session-tree.md](session-tree.md)
- [x] 会话树请求检查器（二期）：按 `entryId` 旁路记录 `before_provider_request` / `after_provider_response` 载荷与上下文增量，接入详情面板 Request Tab
- [x] 会话树详情（三期）：步骤按 LLM 调用分组，工具调用与结果配对展示；工具调用详情含工具描述/参数 schema（优先取该次请求的 trace，缺失时用当前注册信息与注册来源）、调用参数、返回给模型的结果、结构化 details、嵌套调用；LLM 调用详情含思考、停止原因、耗时
- [x] 会话树详情面板拆为 概览 / 步骤 / 上下文 / 原始请求 四个 tab；上下文页仿 Claude Code：按窗口占比显示用量，分系统提示词、内置/扩展/MCP 工具、消息、本次新增、可用空间，可展开看每个工具和消息的估算 token，并列出未随请求发送的工具（token 按字符比例折算服务商报告的总量）
- [x] 移除请求追踪（2026-12-11）：每次请求都完整保存上下文，追踪文件约为会话文件的 16 倍；删除 `trace-capture` / `trace-store`、`sessions.trace` 能力与 `sessions.getEntryTrace`，详情面板只留概览 / 步骤，工具定义只显示当前注册信息；backend 启动时删除旧的 `traces/` 目录
- [x] 支持扩展发起的 `newSession` / `fork` / `switchSession`（当前会话收到扩展请求后自动打开目标会话。）
- [x] 自动生成会话标题（首轮结束后由后端生成标题。）
- [x] 自动标题失败恢复：后续正常结束的轮次允许重试，每次加载最多尝试 3 次；防止并发请求，失败记录 warn 日志，保留已有名称。
- [x] [自动会话标题](auto-title.md)：首条有效用户消息入历史后异步生成，按消息绑定模型路由，限时重试一次，丢弃过期结果。
- [x] 项目列表管理：固定、移除、"最近项目"（侧栏支持固定、隐藏和恢复项目，新建会话对话框已有最近项目。）
- [x] 先添加项目再建会话：侧栏“Add project”选目录（`ProjectPrefs.addedAt`，没有会话的项目也列出），项目旁的 + 直接新建会话；“New session”/⌘⇧O 在当前项目新建，当前已是空会话时只聚焦输入框；还没发过消息的空会话不出现在侧栏，再次新建时复用它
- [x] 侧栏交互（D16）：会话行悬停时右侧显示归档按钮，原 `...` 菜单改为在鼠标位置弹出的右键菜单；项目标题的菜单也改为右键，增加“项目设置…”；每个项目默认显示 5 条会话，其余收进“显示更多”
- [x] 侧栏按项目每次再显示最多 20 个会话，支持直接收起，当前会话始终可见；置顶区和各组搜索结果从 20 个起分批显示，清除搜索恢复原展开范围。
- [x] 项目菜单的“隐藏项目”改为“从侧栏移除”（不删会话，重新添加该文件夹或在其中新建会话即恢复，去掉“显示隐藏项目”开关），另加“删除所有会话…”：确认框列出数量（含归档和置顶）与正在运行的会话，逐个调用 `sessions.delete`，全部成功后项目随之消失，不动项目文件。`projects.update` 只在添加（`addedAt` 非 0）时检查目录存在，文件夹已删的项目也能移除。
- [x] 列表变更通知按连接合并（100 ms），显式刷新不等窗口。会话镜像只保留最近 10 个可恢复的空闲后台会话，估算上限 128 MiB；当前、运行中、待交互、同步中及必要的子任务和扩展宿主等不计入。回收只取消前端订阅，保留未读和草稿，重访取新快照，不停止后台任务。
- [x] backend 卸载空闲会话（D56，2026-12-12）：顶层会话没有客户端订阅、空闲（不在运行 / 压缩 / 重试，无待决交互、排队消息和运行中的子代理）且已有会话文件，持续 5 分钟后经 `registry.unload` 卸载，释放 pi runtime 和 MCP 子进程；重新订阅或有新活动时取消计时；`ARGON_SESSION_IDLE_UNLOAD_MS` 可调，0 关闭。客户端按路径重开，协议不变
- [x] 会话索引增量解析（2026-12-12）：会话文件变长时只解析新增的完整行，续读前比对文件开头和上次读到位置前各 256 字节，不一致（pi 原地重写）、inode 变化或变短时整份重读；未写完的末行只计入本次结果、不推进进度。`firstMessage` 截到 2000 个 UTF-16 码元（不拆代理对），索引和已加载会话都截。合成的 21.6 MB 会话追加一条后重列由约 14 ms 降到 0.2 ms
- [x] 侧栏会话状态点（2026-12-09）：有待处理交互（ask、工具审批、扩展弹窗、tui 等）的后台会话显示琥珀色呼吸点，交互处理完自动消失（`SessionSummary.awaitingInput`，交互出现或结束时广播 `sessions_changed`）；运行中被卸载（backend 崩溃、dispose）的会话记为中断，显示红点，不再误显示为完成的蓝点
- [x] 会话置顶（D16）：右键置顶/取消置顶，侧栏顶部独立的 Pinned 分区（`sessions.setPinned`，记在 `session-prefs.json`）
- [x] 项目别名与目录选择器优化（2026-11-30）：`ProjectPrefs.name` 支持项目显示名称（侧栏项目右键“重命名…”内联编辑或“项目设置…”填写，清空恢复原文件夹名，侧栏/置顶/归档/设置范围同步展示并参与搜索）；应用内 `AddProjectDialog` 升级为 VS Code 风格输入实时筛选与路径跳转、高亮匹配、键盘上下/Tab/回车导航及显示隐藏目录开关（`fs.listDir.includeHidden`）
  - [x] 目录选择器回归修复（2026-11-30）：确认时解析手输路径，保留加载期间的输入和失败提示，修复焦点导航与双击添加，按后端能力显示隐藏目录开关。
- [x] 无文件夹会话重做（D53，[folderless.md](folderless.md)）：每个会话由 backend 在可配置的根目录下建自己的目录（默认 `<文档>/Argon/<日期>/<HHmm>`），清单 `$ARGON_HOME/folderless.json` 记录建过的目录；删除最后一个使用它的会话时删目录（只删清单里、根目录之内、不是项目的目录），空会话卸载时删空目录，启动时回收一天以上无人引用的目录；能力 `sessions.folderless`（`sessions.create { folderless }`、`sessions.folderlessInfo`），删除确认框显示目录、文件数和大小；侧栏 / 项目选择器按 `folderless` 标记归组；设置 → 通用可改根目录。取代旧的共用 `$ARGON_HOME/scratch`

### 设置与账号

- [x] 设置页：侧栏齿轮或 ⌘/Ctrl+, 打开，分 General / Providers / Permissions / Plugins / Resources。pi settings 只编辑全局一级的常用子集；资源列表（全局 + 当前项目）只读
- [x] 设置页：项目级 settings 编辑（通用页顶部切换“所有项目 / 当前项目”，`settings.updateProject` 在 pi 的文件锁下改写 `<cwd>/.argon/settings.json`，可逐项恢复为全局值；项目未信任时提示设置不生效）；`enabledModels` 编辑器（勾选模型或填写匹配模式），模型选择器优先列出已启用的模型（`models.list { cwd }` 返回 `scoped`），模式里的思考级别（如 `:high`）选模型时一并应用
- [x] Provider 与登录：`auth.*` 协议，登录流程由 backend 持有（`AuthFlows`），任何客户端可应答；设置页里加/换/删 API key、OAuth 登录登出，模型选择器里有“Manage providers…”入口；magpie 社区插件的安装/移除（需二次确认）
- [x] 社区提供方插件更新：搜索结果版本高于已安装版本时显示“更新”，二次确认后安装指定版本；不覆盖手动配置的插件。
- [x] 自定义 provider / 模型：设置页“提供方”可添加兼容 OpenAI / Anthropic / Google 的端点（模板：Ollama、LM Studio、vLLM），填写 Base URL、API 协议、密钥（字面量 / `$ENV` / `!command`）、请求头和模型列表，OpenAI 兼容端点可一键获取模型列表；内置 provider 可设自定义端点（Base URL、请求头）并手动追加或覆盖模型（含可选 API 协议覆盖）。都写入 `$ARGON_HOME/agent/models.json`（`ModelsConfigStore`：先用临时 ModelRuntime 按 pi 的 schema 校验，再原子写入并 `refresh`；表单只改它管的字段，其余字段保留）。另有“编辑 JSON”直接编辑整个 models.json（带版本号防覆盖）。结构化保存会丢掉文件里的注释
- [x] 内置模型目录刷新：提供方设置页“更多”菜单的“刷新模型列表”调用 `models.refreshCatalog`（能力 `models.catalogRefresh`），等同 `pi update --models`：跳过 pi 的 4 小时新鲜度窗口立即拉取，登录过期的供应商单独提示重新登录。backend 启动后及每 4 小时在后台做一次不强制的刷新（受窗口约束，`PI_OFFLINE` 时跳过），上游新增模型无需手动也能跟上
- [x] 权限设置持久化：默认权限模式、"总是允许"的规则（`$ARGON_HOME/settings.json`；bash 规则按命令前缀，含管道/重定向等的命令永远询问），审批卡片上可直接添加，设置页里可删除
- [x] 每个会话的模型、思考级别、权限模式，重新打开会话时恢复（模型和思考级别由 pi 从会话文件恢复，权限模式存为 `argon.permission_mode` 自定义条目；恢复失败时作为 model 诊断显示；`npm run smoke` 覆盖）
- [x] 模型选择器支持输入搜索模型和 provider
- [x] 模型选择器两层浏览：不搜索时先选供应商 / 账号，右侧显示其模型（悬停 120ms 切换，← → 键在两栏间移动）；输入文字仍是扁平搜索
- [x] 默认模型和思考级别只保留全局一份（D49）：去掉项目级默认和首条消息自动写入；会话里切换模型即保存为全局默认；思考级别按模型记住（`model-prefs.json`）
- [x] 设置页与新会话统一读取全局模型及默认思考级别；额外账号的回复保留账号标识，重开旧会话时按当前分支的明确选择恢复账号，不改写历史消息。
- [x] Windows 命令 Shell 设置（D60）：自动 / Git Bash / PowerShell，默认自动（没有 Git Bash 时用 PowerShell），`bash` 槽位和 `exec_command` 都随之切换；同时修复沙箱和 `exec_command` 没有按 pi 1.8 的 `commandTransport` 传命令、Windows 上 Git Bash 调用全部失败的问题。

### pi 能力接入

- [x] SDK 会话加载内置扩展：MCP、codemode、tool-search 按 CLI 的方式以 `builtin` + `replaceable` 注册（`backend/src/builtin-extensions.ts`），可用 `-builtin:<name>` 关闭；`bindExtensions` 之后（以及扩展触发 reload 后）再上报一次 diagnostics
- [x] 全局扩展管理：设置 → 扩展，内置功能只能启停，用户扩展可启停（后由按来源合并的“已安装”视图取代单扩展移除）；加载前策略覆盖项目设置，自动／延迟重载、失败重试和多客户端通知。权限与沙箱等宿主组件不开放普通开关，见 D24 和 [扩展管理](extensions.md)。Argon 自带扩展的设置跟着扩展走：三个 codex-* 扩展归入“OpenAI 专属”组，组头只选生效范围（仅 OpenAI / 所有模型），开关由各扩展负责；apply-patch 按模型族生效，放在普通内置扩展里，不再有单独的“GPT 模型使用 apply_patch”（旧值启动时迁移，见 D17、D20 修订）。用户扩展的移除确认在该行内展开
- [x] 全局包管理第一版：设置 → 扩展支持 npm/Git/后端本地路径安装、逐包更新与整包卸载，复用 pi SDK；本机/SSH/WSL 同一协议，旧后端能力协商；后端依赖探测、进度与重连查询、幂等、空闲互斥和配置落盘后重载。见 [扩展管理](extensions.md)。
- [x] 没有 npm 时用 Bun 安装 npm 包：优先 pi npmCommand / npm / 已有 Bun，否则自动下载与社区插件共用的托管 Bun；只在内存覆盖 npmCommand。见 D24 增补和 [扩展管理](extensions.md)
- [x] 扩展页按来源合并：“内置 / 已安装”分段切换，包为一级（更新 / 卸载），包内与独立扩展只有开关；取消单扩展“移除”，旧的隐藏条目以停用显示、可恢复
- [x] 扩展包画廊：设置 → 扩展 → 发现，按 pi.dev 的数据源（npm `pi-package` 关键字）搜索、看 README、一键安装，支持按下载量 / 最近发布 / 名称排序（在 npm 前 1000 个热门包或搜索结果内排序，不做类型筛选，避免后端建索引；`packages.search` / `packages.detail`）
- [x] MCP 状态面板：连接状态、工具列表、错误信息；重连、启用/禁用、exposure 切换、OAuth 登录/登出（pi 的 MCP 状态是私有的，靠 `patches/` 里的小补丁经 `pi.events` 暴露，见 decisions D9）
- [x] MCP 配置入口（D16）：设置页 MCP 分区，全局 mcp.json 和项目 `.argon/mcp.json` 的服务器增删改、编辑 JSON，“新对话默认开启”开关（全局写 mcp.json，项目写私有设置）
- [x] 对话级 MCP 开关（D16）：输入框工具栏的 MCP 弹层，开关只作用于当前对话（会话条目 `argon.mcp_servers`），MCP 面板的启用/停用也改为对话级
- [x] 会话顶栏的“技能”菜单：搜索、逐项开关技能，选择随会话保存（`argon.skills`），同步更新 `/skill:` 补全与下一轮模型提示词，不改全局或项目默认值；旧后端未声明 `sessions.skills` 时隐藏入口
- [x] 顶栏“技能 → 重载会话资源”（`sessions.reloadResources`）：重新读取当前会话的技能、提示词模板、扩展和 MCP，保留技能开关和对话历史。运行中点击会等到会话空闲再重载。
- [x] 项目设置（D16）：设置页项目范围对应侧栏项目，可从项目菜单进入；权限模式、工具预设、MCP 默认开启存在 `$ARGON_HOME/settings.json` 的 `projects` 里，新会话按 会话 > 项目 > 全局 取值
- [x] 新会话的第一条消息把模型、思考级别和工具预设写进项目设置（D32），之后的新会话按项目设置取值
- [x] 项目信任（project trust）流程：信任未决的项目先按不信任加载，对话区顶部横幅询问（信任 / 信任上级目录 / 仅本次 / 不信任），顶栏盾牌图标可随时更改；`projects.setTrust` 会重新加载受影响的会话（运行中的等本轮结束）。见 decisions D11
- [x] 在 GUI 中展示扩展加载诊断（diagnostics）和扩展错误：`SessionState.diagnostics`，顶栏警告图标显示数量，弹层列出来源、信息和路径
- [x] 更丰富地渲染扩展 widget：`SessionState.widgets` 记录 key、行和位置（输入框上方或下方），组件型 widget 由 backend 以 100 列无头渲染成文本（剥离 ANSI，`requestRender` 时重绘）；`setWorkingMessage` 替换“正在处理”提示
- [x] pi 原生资源管理（设置 → 技能与资源）：支持全局（`$ARGON_HOME/agent`）与项目（`<cwd>`）作用域下 `AGENTS.md` / `CLAUDE.md` 上下文文件链查看、创建、编辑与删除（上级目录只读），Skills（含 `.agents/skills` 与扩展包来源）和 Prompt Templates 的新建、编辑、启停（写 pi `settings.json`）与删除，变更后自动重载受影响会话并支持按后端 `resources.manage` 能力协商降级
- [x] 借鉴 oh-my-pi 的六个内置扩展（bash-interceptor、edit-guard、edit-fuzzy、read-enhance、read-supersede、turn-recovery），连同 plan-mode 默认关闭、需在扩展页手动开启；拦截/改写参数的扩展排在权限审批之前。Profile / 引导里的功能开关在对应内置扩展全局关闭时隐藏。见 [oh-my-pi 对比](oh-my-pi-comparison.md) 第 5 节

### 质量

- [x] [性能回归基准](../scripts/perf/README.md)：用临时 JSONL、模拟 AgentClient 和 Chromium 跑索引、长对话、输入、面板及切换场景；检查读取次数、挂载行数及缓存上限，记录时延、帧率与 GC 后堆用量。

- [x] backend 测试：用 fake session 测 `translate.ts` 和 `managed-session.ts` 的事件转换
- [x] `SessionMirror` 测试：缺口、重复事件、重连、后端重启
- [x] 带真实会话的端到端冒烟脚本：`npm run smoke`（自带 backend，默认 openai/gpt-6-luna，可用 `ARGON_SMOKE_MODEL=provider/id` 换模型；覆盖发消息、幂等、bash 审批、sinceSeq 重连、重新打开后设置恢复）。注意：冒烟读取 `ARGON_HOME` 的全部配置，装了改变工具集的第三方包时 bash 审批一步会失败，可另建只含 `agent/auth.json` 和 `environment.json` 的 `ARGON_HOME` 来跑
- [x] CI：typecheck、test、lint
- [x] 修复 CI / 发版前置检查：Ubuntu Runner 显式安装搜索测试依赖 ripgrep；VM 后台 cell 中止测试等待工具注册 abort 监听，消除 Worker 启动耗时引发的竞态。
- [x] i18n（中文 / 英文）：内置简体中文和英文，可在通用设置中即时切换。

## 阶段 2：Electron 桌面壳

- [x] Windows 打包同时生成 NSIS 安装包和 x64 / arm64 ZIP 免安装包，沿用现有 CI、GitHub Release 和 CNB 镜像上传流程；ZIP 完整解压即可运行，配置目录保持不变。Windows 实机解压启动待验证。

- [x] Linux 打包命名回归保护：保留显式 `linux.executableName: "argon"`，避免 scoped npm 包名触发 AppImage 路径校验失败；补齐 `desktopName: "argon.desktop"` 和 `linux.syncDesktopName`，统一 Electron 窗口身份与桌面启动项文件名。
- [x] 新增 Linux arm64 与 Windows arm64 桌面打包、CI、自动更新清单解析及发布产物 `latest.yml` 合并支持（macOS 仍仅保留 arm64）。
- [x] 桌面 dev / pack / dist 入口自动运行 Electron 幂等安装器，修复 Electron 45 npm 包不含 postinstall 导致重装依赖后反复缺失二进制的问题。
- [x] 修复 Ubuntu 安装 `.deb` 后显示默认图标：将 Linux 应用图标装入 `hicolor/scalable/apps`，并统一 Electron 窗口标识与 `argon.desktop`。

- [x] **打包冒烟**：`packages/desktop`（electron-vite + electron-builder），main 拉起 utilityProcess backend，renderer 复用 web；已产出 macOS arm64 `.app` / DMG。`npm run smoke:desktop` 覆盖 ESM、Codemode / 图像 worker、QuickJS / Photon WASM、jiti 用户 TS 扩展、MCP 子进程及退出清理。backend 和依赖显式 asarUnpack，见 [桌面开发与打包](desktop.md) 和 D14
- [x] 确认 Electron 自带的 Node 版本 ≥ 22.19：Electron 45.5.0 的实际 utilityProcess 为 Node 24.22.3
- [x] backend 基础生命周期：崩溃最多重启三次，复用原端口/token，由前端既有离线提示和 SessionMirror 重连；退出等待 dispose，十秒超时 kill，加应用退出同步兜底。冒烟验证 session_shutdown 和 MCP 清理
- [x] 传输选型（D6）：本地 WebSocket，系统分配随机端口，main 注入 token；`argon://app` 独立 Origin，保留 Host/Origin/token 校验
- [x] 托盘：macOS / Windows 关闭窗口时隐藏，保留 renderer 和后端任务；提供显示 / 退出菜单（打包冒烟覆盖隐藏与恢复，实机验证待完成）
- [x] 原生文件夹选择（2026-11-30）：desktop 本机环境（`activeId === "local"`）添加项目时直接通过 `argonDesktop.pickDirectory` 打开系统原生文件夹选择对话框；Web 端及 SSH / WSL 远端环境自动使用应用内目录选择器
- [x] 窗口标题栏：macOS 隐藏系统标题栏，红绿灯融入侧栏顶行；Windows 使用原生 Window Controls Overlay，按钮融入应用右上角并跟随系统主题；应用顶栏可拖拽，交互控件排除拖拽，Windows 控件区留白
- [x] 右侧面板展开/收起使用与左侧一致的 200ms 滑动动画，内容宽度保持稳定；拖动调宽时停用动画，并尊重减少动态效果设置
- [x] 跨启动记忆窗口大小、位置和最大化状态；按当前显示器工作区恢复，显示器断开或缩放变化后修正普通窗口位置和大小
- [x] 应用内检查更新与下载安装包 + 腾讯 CNB 镜像源（设置 → 通用 → 应用更新：支持启动时自动检查、手动检查、直接下载当前平台安装包到下载目录并打开/定位；桌面更新与 Linux 远程 Runtime 共用 GitHub / 腾讯 CNB 下载源切换，中文环境默认 CNB；`release.yml` 打包发布后经 `scripts/cnb-release.mjs` 自动同步 tag、Release 与全部附件到 `cnb.cool/ark1ee/argon`）
- [x] GitHub Actions 自动发版：普通推送和 PR 只运行 CI；推送版本 tag 后通过 CI，再打包 Windows x64 / macOS arm64，通过冒烟后发布 Release，预发布 tag 标记为 prerelease（工作流已配置，待 GitHub 实跑验收）
- [x] CNB Release 同步请求使用单一 `Accept: application/json`，修复组合媒体类型导致的 HTTP 406；补充请求头回归断言，待重新发版验证。
- [x] 安全：renderer 开启 sandbox + contextIsolation，禁用 Node integration；没有 preload API，外链交给系统浏览器
- [x] 内置 rg / fd（D23）：打包时按平台取固定版本，backend 启动时校验后放进 `agent/bin`；状态显示在设置 → 资源页底部（desktop 自带，通常只有一行“就绪”）；缺失或下载失败时展开到页首，可换下载源或手动上传
- [x] 系统通知（2026-12-13）：任务完成、出错和等待回答 / 审批时提醒，点击回到对应会话；会话级和全局扩展可经 `argon:notifications:show` / `close` 主动发送、替换和撤销（带校验和限流）。backend 只发实时全局事件（能力 `system.notifications`），由 Web 按设置 → 通用 → 系统通知的开关、时机和预览级别决定是否展示；桌面经 preload 桥调用 Electron 通知，浏览器用 Notification API。打包版跨平台实机验收未做，见 [系统通知](system-notifications.md) 第 7 节

## 沙箱（权限控制的主要手段）

- [x] 调研与方案（macOS / Windows）：Codex、Claude Code（sandbox-runtime）、pi 社区扩展，见 [sandbox.md](sandbox.md)；方向见 decisions D15
- [x] `argon-sandbox` inline extension：替换 bash 的 `BashOperations`，在 `tool_call` 里检查文件工具路径；codemode 嵌套调用随之覆盖（Argon 没有 `!` 命令，`user_bash` 暂不涉及）
- [x] macOS：接入 `@anthropic-ai/sandbox-runtime` 0.0.83（Seatbelt + 域名代理），默认读写策略按 D15 第 5 条（含 `$ARGON_HOME` 读保护）
- [x] 非 macOS：Ask 模式置灰，只能用 Run everything（D15 第一版实现）
- [x] 桌面模型冒烟断言工作区内 bash 不询问，并检查实际写入内容；macOS 使用 Ask 模式验证沙箱
- [x] 审批改为只在越出沙箱边界时介入（例如需要写工作区外、需要网络）；批准可放开域名（本次 / 本会话 / 全局）或不进沙箱重试
- [x] 沙箱起不来时 fail-closed 并明确提示，不静默降级
- [x] 沙箱说明改为写 `sandbox` 提示词段（2026-12-12）：原来在只读 / 工作区可写模式下返回 `systemPrompt`，等于整段替换提示词，一轮中途 pi 更新的 `codemode` / `mcp_servers` 段送不到模型，任何段落变化都会重写整个系统提示词、打掉缓存。完全访问模式删除该段；已被其他扩展锁定提示词时仍追加到锁定文本后
- [x] Windows 开放 `exec_command` / `write_stdin`（2026-12-15）：对齐 Codex 的 restricted-token 档，在 ACL 沙箱里运行，只限制写入、不隔离网络；ACL 路径改为流式输出、kill-on-close Job 结束进程树、同会话只在启动阶段排队；`tty` 与 `require_escalated` 暂不支持

## 阶段 3：远程 agent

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
- [x] 两阶段安装：`bootstrap.sh`（锁、校验、只解出 node 与安装器）→ `installer.mjs`（流式安全解包，拒绝链接与越界路径，候选检查，原子切换 `current`，旧版本清理）；基础命令 tar/gzip/sha256sum/flock；`probe.sh` 无副作用探测
- [x] 发行清单 + Ed25519 签名（`runtime:keygen` / `runtime:manifest`）、desktop 下载缓存与签名 / 大小 / SHA-256 校验、可续传上传、安装锁、同版本不同摘要拒绝、不可变版本与原子切换；开发用 `ARGON_RUNTIME_DIST` + `ARGON_RUNTIME_PUBKEY`
- [x] 生成正式签名密钥：已配置 GitHub secret `ARGON_RUNTIME_SIGNING_KEY`，公钥写入 `packages/desktop/src/runtime-keys.ts`；本地密钥匹配及签名验签通过，CI 签名仍待发布验证
- [x] CI：`runtime.yml` 增加手动触发；2026-11-29 [首次运行](https://github.com/arklee/argon-agent/actions/runs/46190948695) 的 x64 `ubuntu-latest`、arm64 `ubuntu-24.04-arm` 构建与离线冒烟均通过，两份 artifact 已生成；正式 release 签名与附件发布仍待发布验证
- [x] 升级：安装立即切换 `current` 但不打断运行中的服务；界面提示“有新版本”→ 安装 →“重启远端服务”（确认框列出将被中断的任务数）；重启 = stop + wait-stopped（未确认则不继续）+ 重连拉起新版本；已在测试机实测安装与重启
- [x] 模型/MCP OAuth 远端回调方案：核查 pi 1.7.0，内置 provider 均有手动粘贴（Anthropic、OpenAI ChatGPT/Codex、OpenRouter、Radius）或设备码（Copilot、xAI、Kimi、Meta、Codex）路径，MCP 登录也有粘贴重定向 URL；远端环境里两处输入框显示“localhost 页面打不开属正常，复制地址栏完整网址”的提示
- [x] 测试环境：`npm run ssh-testbed -- up|down`（Docker Debian sshd，`AllowTcpForwarding no`、精简 PATH、独立密钥与 known_hosts、可选 `--throttle`）+ `npm run remote:dev-deploy`（rsync 源码，`current` 指向 dev 启动器）；desktop 开发版用 `ARGON_SSH_CONFIG` 指定 ssh 配置
- [x] 注销后存活在完整 systemd/PAM 的 VM 上验收（2026-11-29，Ubuntu 26.04 arm64，见 remote.md 18）
- [x] 同机本机桌面与常驻服务共用 ARGON_HOME：main 先取所有者锁，取到则内嵌 backend 并持锁到退出；锁被占且 socket 可连则经网关连接常驻服务（`localMode: "service"`，环境菜单显示“常驻服务”）；锁被占但不可达则显示失败页、不起第二份；常驻服务停掉后自动改为内嵌并重载。2026-11-29 在 macOS 开发版实测连接、回退和 `start` 拒绝（提示可能被桌面占用）
- [x] 验收 `npm run smoke:ssh`（Docker 测试机，2026-11-29 全部通过）：并发冷启动 5 路只起一个服务（修复了并发 `start` 在服务启动中误报 unreachable 的问题）、经 SSH bridge 的 token 拒绝/接受、停止超时（exit 6）与重启、真实运行包两阶段安装、损坏包（exit 7，现有服务不受影响）、并发安装（一个 exit 5）、同版本重装复用；另见目标身份变化（3.2 第一阶段已实测）、Host/Origin 拒绝（网关单测）、注销后存活（VM）、离线运行包（`runtime:smoke`）
- [x] 经 SSH 的慢链路大上传：2026-11-29 在 OrbStack 测试容器中使用 ingress → IFB + 双向 tbf（256 kbit/s），256 KiB 独立上传测速 8.6 s，4 MiB 分块上传 138.7 s，SHA-256 一致；经实际 gateway 验证心跳没有误断线。`npm run smoke:ssh -- --slow-link-only` 可单独重测，结束后关闭限速并恢复 dev 服务

- 远端状态统一诊断与修复（D52，2026-12-10）：main 用 `diagnose()` 得出问题和唯一主操作，`fix()` 一条流程完成探测、下载、上传、安装、停止 / 强制停止、启动、重连；协议不兼容单独归为 `incompatible`；运行时 CLI 增加 `stop --force` 和同版本重装；界面合并为中间卡片 + 顶部横幅，删除原来四处各自判断的按钮

### 3.3 WSL

- [x] Windows 桌面列出并选择 WSL 2 发行版/用户，保存/移除连接；通过 wsl.exe 流式部署和启动同一 Linux runtime，复用签名验证、续传、安装进度与重启流程
- [x] 原型门槛：`wsl.exe` stdio 二进制透明性：2026-11-29 Windows 11 + WSL 2.7.1 / Arch x64 实测，Windows Node 直接 spawn `wsl.exe`，约 16 MiB 全字节值/随机数据往返逐字节一致，慢读背压通过；实际 runtime bridge 的 WS 握手和 `fs.listDir` 通过（见 remote.md“WSL 实机原型”）
- [x] 复用 stdio bridge（`wsl.exe -d … -u … -- … bridge`）、网关、身份确认和重连；显示发行版/Linux 用户、Linux 路径与真实权限能力
- [x] Windows 实机验收（2026-11-29）：Windows 11 Electron 开发构建 + Arch（systemd）/临时 Debian（无 systemd）；二进制透明性、默认空闲退出与独立保活、多发行版、桌面点击安装/停止、重启、主动 terminate 后自动重连；强制退出 Electron 后 150 秒 pi 扩展后台命令完成，187 秒后检查 PID/instanceId 不变且事件回放包含完成消息。没有调用外部模型；真实 provider/MCP OAuth 仍按 3.2 单独验收
- [x] WSL 后台存活原型：2026-11-29 Windows 独立进程入口启动 detached `wsl.exe` 等待 backend 所有者锁；启动者正常退出后 144 秒、强制结束后 135 秒，发行版仍运行且 backend instanceId 不变，stop 后持有者自动退出。无持有者的 systemd + linger 基线会空闲停止。复测脚本 `scripts/wsl-lifecycle-prototype.mjs`，见 remote.md“WSL 后台保活方案”
- [x] 保活正式接入 Windows 桌面：并发 start 合并、Linux flock 去重、PID/实例/锁就绪核验、独立 WMI/PowerShell 启动、停止/升级联动；就绪后才报告 persistent=true，失败显示 WSL 专属提示。环境菜单“停止服务”确认后返回本机并抑制重新拉起
- [x] 提交前审查修复后的 Windows 实机复测（2026-11-29）：名称前缀、helper 并发原子安装/中断残留恢复、锁错误拒绝、WSL 错误提示通过；四路并发启动后启动器退出，158 秒不访问 WSL，backend PID/startedAt 与 keeper PID 不变；停止清理、再次启动，以及修复后的 Electron 连接/菜单停止并返回本机通过

### 后续扩展

- [x] SSH 新增主机、GUI 指纹确认与密码登录（2026-11-30）：单行地址/命令解析写入 `~/.ssh/config`（置于通配 `Host` / `Match` 前，`ssh -G` 自检回滚）、私有 `ControlMaster` 复用、`SSH_ASKPASS` 交互弹窗（主机指纹、密码、私钥口令、OTP），默认自动部署 `~/.ssh/argon_ed25519` 免密公钥并提供 `safeStorage` 钥匙串存密兜底（单次失败熔断防 `fail2ban`）。同时修复远程重连横幅交替闪烁、主动重启误报 `Stop not confirmed` 死锁、一站式「更新并重启」与磁盘已装版本识别，以及网关 `perMessageDeflate` 下子进程 stdio 丢字节导致的高频闪断。见 [ssh-onboarding.md](ssh-onboarding.md)
- [x] WSL / SSH 环境菜单常驻 backend 版本、安装与重启入口；运行版本不一致时显示提示

## 工具预设与工具显示（设计见 decisions D13）

- [x] [Codex 预设 v7](codex-tools.md)（2026-12-13）：支持的 backend 提供管道式 `exec_command` / `write_stdin`、`view_image`、单次提权和跨 cell 进程续接；Codex VM 支持原始 JS、`@exec`、字符串 patch、返回类型与分段输出预算。
- [x] [Codex 后台命令](codex-tools.md)（2026-12-14）：主会话在命令退出时自动收到结果并可从空闲恢复；命令行显示进程状态、耗时与停止按钮，合并关联的 `write_stdin` 轮询；进程生命周期按 PCC 对齐：中止、切换分支不停止进程，中止后暂停唤醒，每轮注入后台进程清单，取消 1 小时上限。
- [x] [Codex VM 运行时补齐](codex-tools.md)（2026-12-14）：输入框上方的进程栏列出全部后台命令（含其他分支）；`store` / `load` 跨新环境保留；新增 `notify()`；截断的退出通知可用 `write_stdin` 取回完整输出。
- [x] [Codex 执行层与 MCP 对齐](codex-tools.md)（2026-12-14）：`exec_command` 可选 PTY 与 `write_stdin` 写入（审批规则见 D34 修订）；进程上限 64，满了按最近使用淘汰；空轮询最长 300 秒；Codex VM 支持 MCP 扁平名、带签名的 `ALL_TOOLS` 和 `tool_search`。
- [x] [Codex 工具：Linux 与对跑](codex-tools.md)（2026-12-14）：Linux bwrap 网络隔离后开放 `exec_command`；Codex VM 写错 MCP 名字时给出指引；`&` 留下的进程被清理时提示模型；新增真实模型对跑脚本 `scripts/codex-ab.ts`；沙箱里放开 `$ARGON_HOME/agent/bin` 的只读访问，命令能用 Argon 下载的 rg / fd。
- [x] Codex v7 审查修复：切换 Minimal 或关闭预设时还原工具并清理进程，终止和销毁限时等待；Linux 如实报告部分隔离，保留 bash 代理审批，暂不开放后台命令；限制 VM 预算并补齐进程树、图片和模型切换测试。

- [x] Codemode、Codemode Only、Codex VM 和 PTC 的嵌套 read 文本随会话恢复，可在过程行和会话树详情展开；Codex VM 让出后新发起的工具调用排队到下一次 wait，由该次 wait 分配子调用 ID 并记录结果。
- [x] read 内容、Shell 命令、工具参数、会话树详情和 diff 使用当前明暗主题做语法高亮；diff 按变更块分别处理，超限或未知语言显示纯文本。
- [x] Codex VM 和 PTC 按工具声明确定 MCP 命名空间，仍以 `ctx.tools` 限制可调用范围；用真实 stdio 服务覆盖服务器名、工具名含 `__` 时的折叠、调用和等待。

- [x] pi 1.10 待定命名空间：Codex VM 和 PTC 的 `reachesTools` 改为 `[]`，只等脚本实际调用的 MCP 服务（Codex VM 为连接中的服务器预建折叠绑定；PTC 只对声明过的待定命名空间做动态绑定，按声明的命名空间校验、一律视为写操作）；等待中的服务显示在工具行和折叠组标题，支持并发、取消和 yield 后恢复；等待标签只认 Argon 内置的 VM 入口工具，折叠组只汇总本组调用。加入原生 codemode 与 VM 的受控 stdio MCP 回归测试。

- [x] 1. 显示层：协议加 `ToolDisplay` 和 `source`；backend presenter（`backend/src/tool-display.ts`，pi 内置工具名和参数结构只在这里出现）；前端 `web/src/tools/` 按类型划分的渲染器，查找顺序为“来源 + 工具名”覆盖 → 工具名覆盖 → 类型 → 通用；审批卡片使用渲染器的预览
- [x] 2. 嵌套调用：嵌套事件带上父 id、显示描述和来源，`script` 卡片在源码（语法高亮）和输出之间列出子调用，折叠时显示调用次数；嵌套调用仍随父调用审批，但有 diff 预览；pi 不记录嵌套结果，独立的 inline extension `argon-nested-diffs` 把子调用的 diff 存进父结果的 details，重新打开时从 pi 的 `nestedCalls` 记录恢复子调用（输出不可恢复，状态、参数、错误、耗时、diff 可以）
- [x] 3. 预设选择：传统 / Codemode / 仅 Codemode（`backend/src/tool-presets.ts`），设置里选默认，顶栏按会话切换（存为 `argon.tool_preset` 记录，运行中切换则本轮结束后生效）。实现上不用 pi 的配置覆盖（reload 会丢）：用 `setActiveToolsByName` 增减 `codemode` 工具，codemode 的 on/only 通过 Argon 注册扩展时传入的 `mode` getter 每轮读取；加载和 reload 后都会按预设校正
- [ ] ~~4. 审批策略按显示类型~~：不做。权限控制交给沙箱（见下一节），审批维持现有的基本机制（只读工具放行、其余询问、本会话允许、简单的命令前缀规则），不再细化；codemode 的嵌套调用继续随父调用一起审批
- [x] 多文件 diff：`ToolCallState.diffs` 按文件给出 diff（`FileDiff[]`，协议版本 2），卡片和审批按文件分别显示；旧会话里的单份 diff 仍能读取
- [x] GPT 用 `apply_patch` 代替 edit / write（inline extension，TS 实现，不引入 Rust 程序；调研见 [tool-modes-comparison.md](tool-modes-comparison.md)，决定见 D17）：
  - 解析和匹配移植 opencode 的 `packages/util/src/patch.ts`（MIT，注明出处）：四级匹配（完全一致 / 忽略行尾空白 / 忽略首尾空白 / Unicode 归一化）、BOM、CRLF；测试补上 Codex `codex-rs/apply-patch` 的用例
  - 用 pi 的 `constrainedSampling`（`openai_lark`）声明 Codex 的 Lark 语法，作为 grammar 工具发出，不接管 provider；工具名用 `apply_patch`
  - 两阶段执行（参考 opencode `plugin/patch.ts`）：先在内存里校验全部文件并算出多文件 diff，校验失败不写任何文件；审批卡片显示完整多文件 diff，一次审批；通过后再写盘
  - 写路径走与 edit / write 相同的沙箱检查；工作区外路径按沙箱越界处理
  - 按模型切换（参考 opencode `tool/model-policy.ts`）：GPT-5 及以上（排除 gpt-4、oss）隐藏 edit / write、启用 `apply_patch`，其他模型反之；与预设并列，可在设置里关闭，切换模型后下一轮生效
  - presenter 把它映射为 `file_change`，子调用（codemode 里调用）同样显示 diff
  - [x] opencode 的解析器改为 vendor（D18），只改一行 import，可用 `npm run vendor -- sync opencode-patch` 跟随上游
- [x] 生图：vendor `@narumitw/pi-codex-imagegen`（D18，上游文件不改），工具 `codex_imagegen`；去掉终端菜单和 `/codex-imagegen` 命令，由统一的“OpenAI 专属功能”三态设置控制；输出路径按 write 走沙箱写检查；卡片在标题下直接显示生成的图片。需要 ChatGPT 登录并消耗额度；已用 GPT-6 Astra 在干净的 `ARGON_HOME` 实测（生成、自动放行、重新加载后图片仍在）
- [x] Codex 远程压缩：vendor `@narumitw/pi-codex-compact`（D18，上游文件不改）；去掉 `settings-menu.ts`、pi-tui-kit 和 `/codex-compact` 命令，经工厂的 `settingsRuntime` 读取统一的“OpenAI 专属功能”三态设置；上游未按 `noUncheckedIndexedAccess` 写，backend 经 `entry.js` / `entry.d.ts` 引用，单独的 tsconfig 检查上游代码；压缩卡片对服务端 checkpoint 显示"已在服务端压缩上下文"和说明。已用 GPT-6 Astra 实测：两次连续远程压缩、压缩掉的内容能被模型回忆、重新加载后卡片正确
- [x] 独立联网搜索服务（D39）：Brave、Tavily、博查共用 `web_search` / `url_context`，独立安全密钥存储与环境变量、服务能力发现及运行中会话可用性刷新；Tavily 支持网页提取。
- [x] 联网搜索：vendor `@howaboua/pi-codex-web-run` 0.0.14 的请求、认证和 HTTP 核心（D18），工具 `web_run`；复用 Argon ModelRegistry 的 Codex 登录，支持其他聊天模型调用。由系统设置 → 常规 → 工具的“OpenAI 专属功能”统一控制；来源卡片提供可点击链接和完整检索内容，沿用工具输出保存历史。离线测试覆盖认证路由、开关、取消、失败和历史投影；真实账号搜索及服务端 ref_id 跨重启有效期尚未实测。
- [x] OpenAI 专属功能统一配置：生图、联网搜索、服务端压缩共用“强制关闭 / 强制开启 / 仅 OpenAI”三态，默认仅 OpenAI（精确匹配 `openai` / `openai-codex`）。模型切换和设置修改即时生效，各会话独立判断；移除原来的三个布尔开关，旧配置缺少新字段时采用新默认值。
- [x] VM codemode（2026-12-09）：内置 inline extension `vm-codemode`，用 `worker_threads` + `node:vm` 跑持久的 JS/TS 上下文（顶层绑定跨调用保留，堆上限 256 MiB，超时 / 中止时终止 worker 并清空状态）。两种模式：`codex_vm`（Codex 风格的 `exec` / `wait`，可 yield 后续跑，MCP 服务器折叠成一个 `tools.mcp__<server>` 入口）和 `ptc`（单一 `run_code` 入口，生成 SDK 声明，只读调用可并发、写调用串行）。`codex` 预设可选 `codex_vm`。VM 不是隔离边界；审批暂沿用"嵌套调用随父调用"，改法见 roadmap 沙箱一节
- [x] Codemode 统一沙箱权限与审批计时器暂停（2026-12-10，[D48](decisions/D48-codemode-sandbox-permissions.md)）：`codemode` / `exec` / `wait` / `run_code` 收入 `codemode-registry.ts`，校验内置 `sourceInfo` 后入口自动放行；移除 `permissions.ts` 嵌套调用旁路，所有嵌套调用逐个走 `evaluateToolCall`；等待归属会话交互弹窗期间暂停 VM 超时与 `yield_time_ms` 计时；`ManagedSession.abort()` 同步终止 yielded cell；`WindowsAclHost` 按 `sessionId` 串行排队

- [x] 通用设置的生图模型固定列表补充 Image 2.5 / 2.6（flare、sunburst 及反代的 `gpt-image-2.6` 别名），供 OpenAI API Key 通道选择；默认仍为 `gpt-image-2`，Codex OAuth 通道仍固定使用 `gpt-image-2`。

- [x] 生图模型选择移除 Image 1 / 1.5 预设，新增“自定义…”模型 ID 输入，失焦或非输入法组合态 Enter 保存；已有非预设模型仍可编辑，Codex OAuth 保持固定模型。

## 用户自定义预设（设计见 decisions D29）

- [x] Codex VM / PTC 新增共享的 VM 状态选项：默认“保留状态”，也可选择“每次调用全新环境”（`vmStateMode: "per-call"`）；复用内置 Node Worker，不下载外置后端。一次性调用隔离变量、globalThis、store/load 与原型修改，Codex `wait` 继续原 cell；切换选项清除旧内存，工具外部效果不回滚，模型指引随配置更新。
- [x] 内置风格预设默认模式调整：Codex 默认 Codex VM，DeepSeek 默认 PTC，并从 DeepSeek 的可选模式中移除“由扩展接管”；同步中英文说明与回归测试。
- [x] VM codemode 补回被折叠工具的提示词（2026-12-09）：`codex_vm` / `ptc` 把其他工具都放进 `hiddenDeclarations`，pi 的 `<rules>` 只取未隐藏工具，导致 read/edit/ask/todo 等的 `promptGuidelines` 全部丢失、描述被截断。现在两个方言共用 `collectToolContracts`（完整描述 + `loadout.getPromptGuidelines`）：PTC 写进每个工具的多行 JSDoc，Codex VM 在摘要后附 "Tool guidelines:"；`ALL_TOOLS` 带 `guidelines`；`exec` / `run_code` 补 `promptSnippet`

- [x] Profile 模板新增“传统”（与标准配置相同，仅改用传统工具模式）；Codex 风格默认改为“仅 Codemode”，已有 Profile 不变；新建 Profile 和首次启动引导不再用首个可选模式覆盖模板默认模式
- [x] 1. 协议：`AgentPreset` / `ModePromptSlot` 类型，`presets.save` / `presets.delete`，预设系统总开关，`ToolPresetInfo` 加可选的 `mode` / `owner` / `unsandboxed`（不升版本）；旧的 `defaultToolPreset` / `argon.tool_preset` 迁移到新 id
- [x] 2. backend 预设存储：内置预设只读，用户预设存 `$ARGON_HOME`；优先级沿用会话 > 项目 > 全局；全局关闭时跳过预设管理并隐藏前端切换器
- [x] 3. 模式注册：`argon:mode:register` 事件通道（含 `promptSlots`）和 `activate` / `deactivate`；传统 / codemode / codemode only 改走这个接口
- [x] 4. 单一所有者：模式声明 `ownsTools`（或 `promptSlots` 为空）时，跳过预设校正和 apply-patch 切换；"由扩展接管"选项供未声明约定的扩展使用
- [x] 5. 提示词：Argon inline extension 在 `before_agent_start` 按模式声明的 `promptSlots` 修改 `systemPromptOptions`（`customPrompt` / `appendSystemPrompt` / `sections`）；高级模式用 `forceSystemPrompt` 加模板变量
- [x] 6. 工具选择与设置页：按来源分组选工具（替代型工具 `defaultActive: false`，无会话时兜底并保留未加载工具名），按模式渲染提示词槽位，扩展接管的模式标"未隔离"
- [x] 8. 编辑工具二选一（D29 修订第 1 条）：预设 `editTool`，backend 强制 `apply_patch` 与 edit / write 互斥，旧 `include` / `exclude` 折算；子代理白名单按“编辑工具”理解；设置页改成单选
- [x] 9. 模型专属功能统一调和（D29 修订第 2–6 条）：codex-* 扩展不再自己读 `openaiFeatures` / 改 `exposure`，由 `applyToolSet` 统一启用、本轮结束后生效；预设 `features` 逐项覆盖；`web_search` 与 `web_run` 去重；接管模式让出替代型功能；不再运行时读 `gptApplyPatch`
- [x] 10. 会话加载时对初始模式调用 `activate`（D29 修订第 7 条）
- [x] 顶栏的预设切换器和设置页在接管模式下注明编辑工具、上下文压缩已交给扩展（D29 修订第 6 条）；关闭预设系统时不调用初始模式的 `activate`
- [x] 取消“OpenAI 专属”范围（D20 2026-12-09 修订）：编辑工具只看预设，`auto` 按 edit；生图按凭证自动开启；Codex `web_run` 成为联网搜索来源 `webSearch.mode = "codex"`，与 `web_search` / `url_context` 二选一；远程压缩按模型 API 自动开启；扩展页去掉 OpenAI 分组和“生效范围”
- [x] D47 子代理重做：默认后台运行、`Agent` / `get_subagent_result` / `steer_subagent` / `stop_subagent` 工具、结果发件箱（停止后暂存、手动交付）、状态存进父会话并可恢复、分叉继承上下文（复用父会话 prompt cache）、输入框上方运行条与 `@` 补全
- [x] 子代理 UI 去重（2026-12-10）：完整列表和详情只在右侧面板；侧栏去掉上下拖动的分栏，选中后用 tab 条切换；输入框上方收成一行计数；结果通知改成 chip；称呼与描述相同时只显示一个
- [x] D33 子代理：自定义开关、新 frontmatter 字段（display_name / color / disallowed_tools / memory / enabled）、持久记忆、运行名、插话、`@agent` direct 提及、宽松模型名
- [x] 删除整段替换提示词（D29 2026-12-12 修订）：去掉预设 `prompt.force`、模式 `allowForcePrompt`、`renderForcePromptTemplate` 和设置页的“高级：整段替换系统提示词”；原因是 `forceSystemPrompt` 会丢掉 `mcp_servers` 以及 pi 1.9 的 `codemode` / `model` 段。已存的 `force` 读取时丢弃，不升协议版本
- [x] “通用规则”提示词槽位（D46 2026-12-12 修订）：内置模式新增 `rules` 槽位，每行一条，默认是 pi 写死的两条（"Be concise…"、"Show file paths…"），渲染在 `<rules>` 末尾，可改写或清空（存空字符串）。槽位没设置时回退到 `defaultText`，修复在编辑器里保存“标准”预设会丢掉 Argon 开场白的问题。已写过附加指令的预设不受影响；`ModePromptSlot.target` 新增 `"rules"`，不升协议版本

## 对话界面打磨（设计见 decisions D21）

- [x] 暗色主题输入框使用独立的深灰背景，与聊天区域区分；浅色主题保持不变
- [x] 按轮折叠：回答开始时把过程折叠成一行汇总；运行中显示实时计时
- [x] 折叠方式可选（D21 第 2 条）：回复后折叠 / 始终展开 / 始终折叠（以正文为边界分段，标题显示当前活动）；修复运行中说明文字被误判为回答导致过程反复折叠
- [x] 工具行：连续调用合并、codemode 按子调用汇总、文件修改和待审批的调用保留卡片样式
- [x] 轮次页脚：耗时、输出速度、改动文件（点开看各文件 diff）；backend 记录 `completedAt` / `generationMs`（`argon.message_timing`）
- [x] 字体：界面、内容、代码分开设置字体和字号
- [x] 文件链接（D22）：工具行、改动文件、Markdown 链接可点开，在右侧面板查看（`fs.readFile`，行号锚点、高亮、Markdown 预览、diff 标签）
- [x] 修复 Markdown 文件链接悬浮提示和右键菜单未解码中文、空格等路径，导致 Windows 系统应用打开失败的问题。
- [x] 配色方案改为由种子色推导（`lib/scheme-derive.ts`）：底色保留色相、压低 chroma，按默认方案的明度阶梯分层；primary 改为接近中性、带强调色调的墨色，强调色本身只用于 focus ring 和侧栏 primary；测试保证正文 ≥ 10:1、次要文字 ≥ 4.5:1。导入的 Base16 / 三色种子格式也走同一套推导。桌面版只有默认方案的侧栏保留半透明
- [x] 运行状态合并成一行（`lib/activity.ts`）：整轮常驻，只换文字（等待模型 / 思考中 + 思考摘要标题 / 写工具参数 / 执行工具 / 回复中 / 压缩），带计时；轮次标题不再计时。发送后立即显示用户消息和状态（`sendingPrompt`），不等 backend 回包；流式工具参数从不完整 JSON 里取出命令/路径，不再显示原始 JSON
- [x] 对话只留概要（D21 2026-12-07 修订）：去掉“工作过程”设置；编辑和命令改为单行，codemode 子调用平铺、外壳缩成“以上 N 项经由…”一行；探索调用连续 2 次即合并；细节在会话树里看
- [x] 流式正文平滑延迟降到 0.5s，流结束后 0.2s 内补完；Markdown 和每一行转录加 error boundary（懒加载 chunk 失败不再整页白屏）
- [x] 重写对话记录的排版（D45，取代 D21 第 1–3 条）：文本是分组边界，思考和工具调用按段成组；三层展开（整轮 → 组 → 单条），只有正常结束的轮整轮折叠；运行状态只在组标题和末尾计时两处；codemode 在最上游展开。规则集中在 `web/src/lib/transcript/`（`build.ts`、`rows.ts` 和表驱动测试），删除 `turns.ts`、`activity.ts`、`process-fold.ts`、`ToolRun.tsx` 和“工作过程”设置
- [x] 图片复制和保存（2026-12-09）：缩略图、大图预览、文件面板和 Markdown 图片都有右键菜单"复制图片 / 保存图片…"，大图预览另有按钮和 Cmd/Ctrl+C；复制统一转成 PNG（`createImageBitmap` 失败时退回 `<img>` 解码，SVG 也能复制），跨域图片取不到时在新窗口打开，不让页面跳走
- [x] 字体设置合并为“界面与正文”和“代码”两项（2026-12-08，取代“界面、内容、代码分开设置”）：界面字号跟随正文字号减 1px，字号改为整数 px（10–24），默认正文 14 / 代码 13；旧的 ui / content / code 存储自动迁移，等于旧默认值的字号视为未设置，改用新默认
- [x] 深色配色推导调整（2026-12-08）：底色明度收到 0.14–0.26（Nord、Dracula 等中灰方案变深但仍可区分），边框和输入框改为半透明 oklch；深色 primary 保留较明显的强调色（按钮、选区、链接都带方案的强调色，浅色方案仍是近中性墨色）；侧栏明暗方向与默认方案一致。新增 Obsidian Warm；Catppuccin Mocha / Tokyo Night / Gruvbox Dark 换了更亮的强调色
- [x] 去掉桌面版窗口材质（macOS vibrancy / Windows Mica，2026-12-08）：侧栏一律不透明，此前“默认方案的侧栏保留半透明”不再成立。材质会染上壁纸的色相，与有色方案冲突，只为默认方案保留又让两类方案表现不一致
- [x] 对话记录"不自己动"（D51，2026-12-10，设计与实测见 transcript-redesign.md）：组和单条一律默认收起，展开选择存在组件外；codemode 不再重挂载组；整轮折叠时机可选（不折叠 / 发下一条消息时 / 完成时）并带折叠动画；运行中组标题用完成后的同一套说法、类别按首次出现排序，活动文字至少停留 800 ms；底部状态行只留计时和组外状态，空闲 400 ms 内续跑不闪；过程行统一 28 px 单目标格式；错误按类别说人话（`lib/errors.ts`）；正文长 URL 断行；滚动条预留位置。同一任务实测非末行高度变化 150+ 次 → 2 次
- [x] 侧栏排序只随用户自己的发送变化（2026-12-10）：会话按最后一条用户消息的时间排（`SessionSummary.lastPromptAt`，backend 从会话文件末尾倒读，按文件大小和 mtime 缓存），agent 回复不再让会话上跳；项目位置取该目录全部会话（含归档、置顶）的最大值，归档、置顶、搜索不再让整组跳动；时间相同时按 id 排。参考了 Codex 的 `recency_at`（只在用户开始一轮时推进）
- [x] pinned 调用去掉卡片框（2026-12-10）：子代理、联网搜索、生图和其他过程一样都是一行，“钉住”只决定折叠后是否可见。子代理的标题行和记录行合成一行（状态、类型、描述、用量，箭头打开子会话，运行中加淡边框和“转后台”）；联网搜索在行尾显示来源首字母和数量，点开列出来源和原文；生图只在行下直接放图。渲染器新增 `pinned` / `Line` / `Trailing`（`tools/registry.ts`）
- [x] 统一新建会话界面（2026-12-10，参考 Codex）：去掉“欢迎页”，没有打开的会话时直接进入空白会话；空会话里标题、输入框居中，项目选择（`ProjectPicker`）放在输入框下方，可切换项目 / 无文件夹 / 添加项目，切换时带走未发送的文字。空会话的草稿按目录存（`new:<cwd>`），后端卸载或重建空会话、重启后都还在；不指定目录的“新建会话”优先回到有草稿的目录。切换空会话不闪：空会话里的项目信任提示浮在顶部、不推动居中内容；输入框按会话重挂载时，思考级别显式给出文字（Radix `SelectValue` 晚一帧才填）、麦克风可用性沿用上次结果、边框阴影的过渡在挂载 300 ms 后才启用
- [x] 轮次改动改为净 diff（2026-12-11，参考 Codex CLI 的 `TurnDiffTracker`）：backend 的 `turn-diff.ts` 在每个 file_change 调用执行前（包住 pi 私有的 `_beforeToolCall`，审批和其他扩展都放行后）读一次基线、结束后读当前内容，按轮（连续的 assistant 条目，遇到非 assistant 条目或 `run_settled` 截断）算出“基线 → 最终内容”的 diff，经 `turn_diff` 事件进入 `SessionState.turnDiffs`，并以 `argon.turn_diff` custom entry 持久化、按分支恢复。前端 `turnDiffFor` 只在净 diff 覆盖整轮带 diff 的调用时采用，否则（旧会话、旧 backend、二进制或超过 2 MiB 的文件）退回逐调用 diff 拼接。页脚点改动直接在侧栏的“改动”标签打开（`OpenFile.view`），多文件弹窗只列文件，不再内嵌 diff。已知限制：bash 改动不计入；一轮中途被 steer 截断时，custom entry 会写在 steer 消息之后，编辑那条 steer 消息时前一段的净 diff 会退回逐调用显示
- [x] 子代理结果续跑并入同一轮（D55，2026-12-12）：子代理结果通知不再切断轮次，一次请求只有一个“已处理 · N 个子代理”标题和一个页脚，每个完成的子代理是轮内一行；折叠只作用于已正常结束的段，续跑开始时已画出的内容不变；每段的最终回答保留；时间按工作时间算；页脚合并多份净 diff
- [x] 洞察面板列表重做（2026-12-12）：轮次一行（附加信息进悬停提示），一个请求一行并带瀑布耗时条，去掉“请求 n”和“经由 codemode”；最新一轮默认展开；详情在列表下方打开、不再替换列表，轮次详情不再重复列请求；子代理结果画成分隔线。修复“在聊天中定位”的请求残留在 store 里、每次切回会话都会再滚动一次

## 右侧面板（设计见 decisions D26）

- [x] 右栏不随主对话的文字增量重绘；文件树、洞察轨迹 / 大纲、子代理列表按可见范围创建行，洞察按索引跨屏定位；Git 轮询结果不变时复用工作区改动列表。
- [x] 洞察按可见性合并树与上下文请求，流式更新间隔 350 ms，缓存 5 个会话、每个最多 10 份节点详情。新能力 `sessions.treeSummary` 只先取摘要，选中节点后校验条目序列取详情，旧后端走完整树。
- [x] 文件树按目录失效，折叠目录推迟到展开再取，跳过已确认的内置只读工具调用，未知写入范围合并刷新；文件树和 Git 各限制 4 个并发请求，隐藏时暂停自动刷新。

- [x] 文件树保留 Git 忽略的文件和目录（如 `.env`、`node_modules`），名称置灰、仍可打开和展开；仅隐藏 `.git`。通过新增 `fs.tree.includeIgnored` 能力和可选参数兼容旧客户端 / backend。

- [x] R0 外壳：开关按钮（⌘⌥B / Ctrl+Alt+B）、tab 栏、`side-panel` store，现有文件面板（D22）迁入“文件”tab
- [x] R1 文件（只读）：文件树（`fs.listDir` 的 `tree` 模式：显示点文件，隐藏 `.git`、`node_modules` 和 gitignore 的条目）、多个打开的文件用二级 tab 切换、文件拖进输入框插入 `@path`（图片作为附件）
- [x] R2 Git（只读）：当前分支、改动列表、diff、最近提交记录，cwd 下有多个仓库时分组显示；即下一节的 P1。刷新靠 `git_changed`（`.git` 目录 watch + 一轮结束）加前端 10 秒轮询
- [x] R3 终端：backend PTY（@lydell/node-pty，Node / Electron 共用 N-API 预编译包，已在两者下实测）、`terminal.*` 协议、xterm.js、按 seq 断线补发；每个 cwd 多个终端（二级 tab）、重启后保留输出记录（`$ARGON_HOME/terminals/`）、选中输出发进对话
  - [x] 历史按终端串行异步写盘，关闭时等待最终保存，删除与在途写入串行；POSIX 启动前检查 shell 可执行性，修复无效 `$SHELL` 的回退
- [x] 文件树自动刷新：工具/整轮结束、重连和页面恢复触发，10 秒可见轮询覆盖外部变化；合并事件、按目录去重请求，刷新保留展开状态
- [x] 文件树空白处右键菜单增加“在文件管理器中显示”，定位当前项目目录，空项目也可使用；仅本地桌面端显示。
- [x] 已打开文件自动刷新：代码、Markdown、图片沿用事件与可见轮询，去重在途读取并忽略过期响应；未变内容保留，内容变化不重复跳回行号锚点，删除后显示错误并继续尝试恢复
- [x] 历史提交详情：点击提交展开文件列表和 diff；新增 `git.commitDiff` 方法及同名能力，旧 backend 仍显示只读列表；初始提交对空树、合并提交对第一父提交，HEAD 未变时刷新保留已加载的历史页
- [x] 实际界面验收（2026-11-29）：隔离 backend + 浏览器，验证 Markdown/代码/图片自动更新、文件删除恢复、代码滚动不回跳、历史分页与展开状态、初始/合并提交、二进制与纯重命名；修复窄窗口面板挤出视口，剩余对话宽度不足 680px 时覆盖对话区，隐藏被覆盖的输入区和宽度拖动柄
- [x] 文件树管理：右键菜单新建文件 / 文件夹、剪切 / 复制 / 粘贴（重名时加“副本”后缀）、重命名、删除（同 VS Code：本地桌面移到系统回收站，远程 backend 和浏览器版确认后永久删除；backend 和 desktop 都拒绝删除根目录和 home）、复制绝对 / 相对路径；本地桌面可用系统程序打开或在文件管理器中显示（可执行文件只显示不运行），其余情况可下载（20 MiB 以内）；新增 `fs.createFile` / `createDir` / `rename` / `delete` / `copy` / `downloadFile` 和 `fs.manage` 能力，重命名 / 删除后同步已打开的 tab 和展开状态
- [x] 代码编辑一期（D42，2026-12-07）：文件 tab 换用 CodeMirror 6（语言包按需加载、主题绑定 CSS 变量、查找替换 / 跳行 / 换行沿用），新增 `fs.writeFile` 与 `fs.write` 能力（sha256 乐观锁、临时文件 + rename、保留权限位 / BOM、穿透符号链接）；内存草稿 store 保留整个 `EditorState`（撤销历史、选区、滚动），⌘S / 保存按钮、撤销全部、脏 tab 圆点与关闭确认；外部修改：干净时跟随，脏时冲突横幅（重新加载 / 并排比较 / 覆盖），删除后可重新创建；CRLF 与 BOM 往返不变；旧 backend 与截断文件只读并写明原因。已在浏览器实测保存、冲突、比较、重新加载、删除重建、切 tab 恢复撤销
  - [x] 修补：冲突检查不再整读大文件（超过 1 MiB 直接判冲突，补 BOM 后复查上限）；滚动位置移出 store；冲突比较视图加载语言包；删除后重新挂载仍保留未保存修改；冲突时"撤销全部"改为重新加载；文件在外部超过 1 MiB 时不再覆盖未保存修改而是进入冲突
- [x] 代码编辑二期（D42，2026-12-07）：编辑器评论栏和 Git diff 行号上的 "+" 可评论单行或行范围（选区 / Shift 点击），评论框内嵌在行下方，可编辑删除；编辑器里的评论随编辑和磁盘重新加载移动行号；面板底部汇总栏列出评论、可跳回、清空可撤销，"发送到对话"格式化成 Markdown（相对路径:行号 + 代码块 + 正文）插入输入框。纯前端，不改协议。已在浏览器实测编辑器评论、行号跟随、diff 单行 / 范围评论、发送
- [x] 输入框迁到 CodeMirror 6（D42，2026-12-07）：`ComposerEditor` 的文档直接就是带标记的文本，粘贴 / 文件标签由随编辑映射的 range set 记录，画成原子 widget；撤销重做连带恢复标签，复制粘贴经自定义 MIME 保留标签；移除 `@tiptap/*`。对外接口不变。已在浏览器实测大段粘贴、删除与撤销标签、Shift+Enter、斜杠补全
- [x] 文件 Git 历史：文件右键“查看 Git 历史”，`git.log { path }` 跟随重命名，每条提交带当时的路径，`git.commitDiff { path }` 在重命名提交里显示为重命名；绝对路径由 backend 经 realpath 换算；`git.repositories` 默认只找包含 cwd 的仓库，子目录扫描改为按需
- [x] 文件树管理补强（2026-12-07，借鉴外部 PR #3）：只改大小写的重命名、跨卷移动（复制、确认源未变再删除）、拒绝把目录移入/复制进自身、先占位再 rename 防覆盖、目录复制先放临时目录；`uniqueSuffix` 由 backend 选副本名，`operationId` 让重试只执行一次，成功后广播 `fs_changed`；`isValidFileName` 前后端共用（含 Windows 保留名），拒绝改动 `.git` 内的路径；`fs.readFile { literal }`（文件树打开时不解析 `:行号`）；`DirEntry.isSymlink` 标记；右键“添加到对话”和“在终端中打开”（`terminal.create { startDir }`，能力 `terminal.startDir`）
- [x] Quick Open（2026-12-08，Cmd/Ctrl+P，D43）：新增 `fs.findFiles`，backend 用 `rg --files` 枚举文件，并按 VS Code fuzzyScorer 的规则打分；前端支持命中高亮、`:行号` 跳转，空查询时列出已打开的文件。
- [x] 右侧栏终端与文件管理补强（2026-12-09）：终端接入 `@xterm/addon-search`（macOS `⌘F`，其他平台 `Ctrl+Shift+F`，不占用 shell 的 Ctrl+F/K）、`@xterm/addon-web-links` 与 `file:line:col` 路径点击跳转、`terminal.rename` 能力与双击重命名、状态圆点/OSC 标题回退、已退出横幅一键重启、右键菜单与快捷键（`⌘K` / `Ctrl+Shift+K` 清屏、复制粘贴、发送最近 50 行输出）；文件树支持当前文件高亮与定位、键盘导航、树内拖拽移动、`createFile`/`createDir` 多级路径自动建父目录、重命名默认选中主干、过滤框与 gitignore 开关；新增 `fs.search`（`rg` 全文搜索）与 `GlobalSearch` 弹窗、文件 tab 右键菜单（关闭其他/右侧/已保存/全部）、「全部保存」及 `beforeunload` 未保存草稿拦截（桌面版经 `will-prevent-unload` 弹原生确认框，退出前在 `before-quit` 里先确认再停 backend）。

## Git 与 worktree

- [x] 虚拟化工作区变更、提交和文件历史列表，分开刷新状态与日志；新能力 `git.commitFiles` 提供提交文件清单和增删统计，选中文件才加载 diff，旧后端保留整份 diff 回退。

- [x] P1 只读：`git.repositories`（多仓库目录）/ `git.status` / `git.diff` / `git.log`、`git_changed` 事件（右侧面板 R2）

## pi 扩展的 TUI 兼容（设计见 decisions D27）

- [x] T0 门槛：`initTheme("dark")`；pi 示例 `tools.ts` / `preset.ts` 的真实 SDK 测试；桌面构建把 pi / pi-tui 作为外部依赖，去重后只有一份，无需补丁（安装后的应用未实测）
- [x] T1 backend `tui-host.ts`：抓取式渲染识别 SettingsList / SelectList，动作翻译，终端视图兜底，活交互与 `interactions.tuiAction`、`interaction_updated`
- [x] T2 前端 `TuiCard`：设置面板 / 选择列表 / 面包屑返回，xterm 终端视图（2026-11-29 浏览器实测：开关、分段、下拉、子菜单、选择、关闭、终端按键与宽度）
- [x] `ctx.mode` 改报 `"tui"`：pi 文档让扩展用 `ctx.mode === "tui"` 守卫自定义组件，报 `"rpc"` 时 pi 示例 `tools.ts` / `todo.ts` / `qna.ts` 直接拒绝运行；集成测试改用未修改的 `tools.ts`。项目信任阶段（无 UI）仍报 `"rpc"`
- [x] 用已安装的第三方扩展实测（2026-11-29）。修复：根标题在子菜单中保持不变、去掉框线和重复的子菜单标题、单值条目作为可点击的操作行（新增 `activate` 动作）、pi-tui 光标标记（APC 序列）转成反显（否则 xterm 会吞掉整行，输入框的值不可见）、xterm 在 resize 后写入时崩溃并拖垮整个页面
- [x] T3 backend 显示类：工具 `renderCall` / `renderResult`（含 `registerToolRenderer`，内置工具除非被扩展覆盖否则不走）、消息与条目渲染器、footer / header，历史投影缓存；新增 `tool_view`、`extension_chrome_changed` 事件
- [x] T4 前端 `AnsiBlock`：工具卡片扩展视图（可切回原始输出）、notice、header / footer（2026-11-29 用 pi-ai 的 faux 模型 + 测试扩展实测，含 backend 重启后的历史投影）
- [x] T5 用 pi 自带的 12 个示例扩展冒烟（结果见 tui-compat.md“冒烟”）；CLAUDE.md 的 pi 升级检查清单加上 pi-tui 私有字段、keybinding id、主题模块、光标标记和 ToolRenderContext 的核对

## 扩展的 GUI 插槽（设计见 decisions D28、D57）

- [x] UI0：新增 [GUI SDK](../packages/gui-sdk/src/index.ts)、[运行时](../packages/web/src/gui/runtime/lifecycle.ts)和内置清单，四种插槽共用按会话/全局绑定的注册表。保留 v1 和 iframe，补充[旧侧栏迁移示例](../packages/backend/skills/argon-extension/references/argon-ui-counter/scoped.mjs)。
  - [R1–R8](gui-plugin-migration.md#ui0-测试矩阵) 中的浏览器测试指 [`npm run smoke:gui`](../scripts/gui-smoke.mjs)：Chrome + Vite，依次连接两个隔离的本地 backend，使用真实 WebSocket，不跑模型、SSH、Electron。
  - R1：[host.test.tsx](../packages/web/src/slots/host.test.tsx) 和浏览器测 v1 四个入口、撤销信任后只用 iframe、无脚本不显示、新示例遇旧 host 退出；未启动独立 pi CLI。
  - R2：浏览器测同版本 A → B → A 只激活一次、状态和事件隔离、旧句柄失效，切到缺声明的会话隐藏入口。
  - R3：[bindings.test.ts](../packages/web/src/gui/adapters/bindings.test.ts) 和浏览器测不同 hash、无会话的全局设置、全局调用不带 sessionId、快照期间的事件补齐。
  - R4：[definitions.test.ts](../packages/web/src/gui/definitions.test.ts) 模拟取代码期间撤销信任、换环境、替换版本、撤销声明和重连；[lifecycle.test.ts](../packages/web/src/gui/runtime/lifecycle.test.ts) 测迟到激活和重复清理。浏览器测 StrictMode、切换信任与环境、故障隔离。
  - R5：[bindings.test.ts](../packages/web/src/gui/adapters/bindings.test.ts) 测同名隔离、重复 id、反序提交和旧排序；浏览器预置旧 `tree` 偏好，验证加载后仍选中洞察。
  - R6：[绑定](../packages/web/src/gui/adapters/bindings.test.ts)和[提示](../packages/gui-plugins/src/common/report-error.test.ts)测只读、同步、缺能力及结果未知不重发；浏览器测断线拒写和缺 handler。
  - R7：浏览器断开再连接同一 backend，并切环境；[绑定](../packages/web/src/gui/adapters/bindings.test.ts)测同 id 跨连接和重启后的迟到结果，[镜像](../packages/shared/test/session-store.test.ts)用假客户端测追平和重启后按路径恢复。未在 Chrome 中重启同一 daemon。
  - R8：浏览器注入连续 `assistant_delta`，核对无关组件渲染次数、中英文切换、渲染异常隔离；卸下全部插槽后检查聊天记录、输入框、拒绝测试审批和扩展管理开关。未向模型发送普通消息。
- [x] UI1：[Todo、Goal、Plan Mode 按钮](../packages/gui-plugins/src/catalog.ts)迁出 web，移除对应旧注册和隐式寻址辅助函数。Todo 仅使用公开接口；Goal 和 Plan Mode 分别沿用命令和权限接口。浏览器验证扩展重载和三个入口的实际 RPC 目标。
- [x] UI0–UI1 收尾：三个入口共用[错误提示](../packages/gui-plugins/src/common/report-error.ts)，保留后端原文，忽略失效操作。标签异常回退到局部 id；内置激活失败在重连后重试，不随流式更新重试。
- [x] UI2a：洞察接入 [Web 主区导航](../packages/web/src/gui/adapters/main-pane.tsx)，删除 ChatView 和侧栏 store 的洞察专用分支。浏览器测返回、缩回、焦点、标签草稿、聊天定位、返回编辑器及窄屏；[导航](../packages/web/src/gui/runtime/navigation.test.ts)、[侧栏](../packages/web/src/stores/side-panel.test.ts)和[洞察](../packages/web/src/stores/tree-view.test.ts)测历史隔离、撤销和迟到结果。未新增公开 API。
- [x] UI2a 收尾：[侧栏组件](../packages/web/src/components/SidePanel.tsx)挂载时提供当前会话和实际布局，侧栏 store 不再反向导入 app 或按 CSS 类名查找面板。测试覆盖重挂后的迟到清理和卸载后的导航。
- [x] UI2b：[文件编辑器](editor.md#主区放大模式)接入[工作区导航](gui-plugin-protocol.md#5-ui2视图与导航)，移除 ChatView 的编辑器分支。同环境同目录共享选择；[双后端 Chrome 冒烟](../scripts/gui-smoke.mjs)覆盖相同路径隔离、切会话、从洞察返回、光标、草稿、评论、冲突、窄屏、迟到读取和保存快捷键。未新增公开 API。
- [x] UI2b 收尾：冲突重载只作用于点击时的草稿，断线不排队保存或文件树写操作，保存失败给出提示，文件评论等源码挂载后定位。补充离线、重连、慢读取期间编辑及跨标签评论定位回归。
- [x] UI3a：文件链接、Quick Open、全局搜索、Git、终端和评论通过同一份[文件定位契约](gui-plugin-protocol.md#6-ui3服务命令和存储)打开文件；切换目标或撤销注册使旧操作失效。补充版本与迟到结果测试、Chrome 链接及快捷键定位回归。未新增公开 API。
- [x] UI3b：文件、终端和 Git 状态移出侧栏 store，按环境和目录隔离；[文件树命令](gui-plugin-protocol.md#6-ui3服务命令和存储)复用可撤销绑定。Chrome 验证旧换行偏好、Git 历史和 diff、真实 PTY 选择、隐藏输出及重连回放。未新增公开 API。
- [x] UI3c：[终端、Review、文件和语音插入](../packages/web/src/lib/composer-insert.ts)按输入框实例撤销，MCP 和诊断改用[内置标题栏](../packages/web/src/gui/adapters/header.tsx)，配置与会话操作分开。Chrome 验证终端选区、批注返回、只读多仓库、linked worktree、诊断清空和真实 MCP 启停及断线草稿恢复，语音用模拟媒体流覆盖撤销。Git 写操作确认归入尚未实施的 G1。
- [x] UI4：[工具与消息渲染器、只读对话](gui-plugin-protocol.md#7-ui4渲染器与只读对话)支持受信模块。记录外部工具执行来源，搜索和生图随内置清单装卸。同步作者声明和示例。
- [x] UI5：[子代理数据源](gui-plugin-protocol.md#8-ui5子代理数据源)共用运行条、列表和详情，删除聊天和侧栏 store 的专用布局逻辑。只读子会话、审批和内置操作仍由宿主控制。[Chrome 冒烟](../scripts/gui-subagents-smoke.mjs)验证兄弟切换、草稿、父子会话 TUI 操作、断线审批、停止、同 id 续聊、暂存结果手动交付和[独立模块](../scripts/fixtures/gui-smoke/agents.mjs)接管，模型执行用测试替身。旧 backend 按扩展加载情况显示内置入口，已验证归属的运行中子会话按旧能力保留停止和插话。

- [x] [宿主交互原语](../packages/gui-sdk/src/primitives.ts)：受信模块可注册输入框胶囊和 `@` 补全、读写绑定草稿、使用宿主弹窗与文件定位、复用 UI 组件、样式表和静态 SVG。[Chrome 冒烟](../scripts/gui-primitives-smoke.mjs)覆盖补全并发与撤销、折叠粘贴、分组选择、图标和文件行范围。
- [x] 内置让位与 Goal 去特权（[D58](decisions/D58-gui-primitives-and-yielding.md)）：`SessionState.yieldedBuiltins` 统一报告已让位的可替换内置扩展（保留 `builtinSubagentTools` 兼容），扩展页显示让位状态；`builtin:goal` 通过 `argon:ui:serve` 提供 `pause`/`resume`/`complete`/`clear`/`edit` 方法，Goal 插件改为只用公开 `GuiHost`（`scope.extension.call` + `gui.dialogs.prompt`），删除 `BuiltinHost.goal` 并补齐替换夹具 [goal.mjs](../scripts/fixtures/gui-smoke/goal.mjs)。
- [x] [Goal 替换冒烟](../scripts/gui-smoke.mjs)：关闭内置 Goal 后，独立的[测试扩展](../scripts/fixtures/gui-smoke/goal.ts)通过公开接口完成编辑、恢复、暂停、完成和清除；旧后端只展示目标，过期编辑不会覆盖新目标。
- [x] 扩展读写输入框（D38 前置）：`ctx.ui.setEditorText` / `pasteToEditor` / `getEditorText` 接到 GUI 输入框，`editor_text` 事件 + `sessions.reportEditorText`，能力 `editor.text`
- [x] 语音输入第一版（D38）：输入框麦克风按钮（录音、音量条、计时、Esc 放弃），`audio.*` 方法经 OpenAI Realtime 转写（ChatGPT 登录优先，其次 OpenAI API key），桌面版只对主窗口放行音频权限并补上 macOS 麦克风说明与 entitlement
- [x] 修复语音音量条随上传积压改变刷新频率的问题：显示按独立的 100ms 音频窗口采样，避免开头粗、后面细
- [x] 语音输入加上 xAI、Gemini 转写来源和"语音转文字"来源设置（D38 修订）
- [x] S1 前端 slot 注册表（`packages/web/src/slots/`）。已实现 `sidePanel.tab`、`settings.section`、`composer.status`、`composer.action`；D28 规划的 `chat.header.action`、`tool.renderer` 还没做
- [x] `composer.action` / `composer.status` 开放给受信模块（宿主 API v1 新增，组件收到 `{ sessionId }`，只在加载了该扩展的会话里显示）
- [x] S2 backend 在会话状态里报告已加载的扩展 id（`loadedExtensions` / `extensions_loaded`，经 reducer 同步）
- [x] S3 内置功能迁移为内置 client 模块并绑定归属：右侧面板四个 tab、设置页 MCP / Subagents 分节（`web/src/slots/builtin.tsx`）；2026-12-01 浏览器实测隐藏与排序。目前只实现了 `sidePanel.tab` / `settings.section` 两个 slot，其余随 S4 按需加
- [x] S4 扩展通道：`extensions.call`、`extension_event`、`extensionStates`、能力 `ui.extensions`
- [x] S5 第三方扩展的前端代码：`argon:ui:client` 声明、`extensions.clientModule`、sandbox iframe 宿主 API（`window.argon`），2026-12-01 用 `packages/backend/skills/argon-extension/references/argon-ui-counter/` 浏览器实测侧栏 tab 与设置页
- [x] S6 受信扩展在主 React 树运行：按连接的开关（默认开），`argon:ui:client.module` + `activate(host)`，宿主 API v1（`web/src/slots/host.tsx`）；2026-12-01 浏览器实测受信 / iframe 切换
- [x] 侧栏 tab 栏放不下时切换为紧凑模式（只显示图标，选中的 tab 保留标题，悬停显示名称）
- [x] 扩展的设置页由任一已加载会话提供（优先当前会话）；完全没有已加载会话时仍不显示，以后考虑全局声明
- [x] 输入框“+”菜单与 `composer.menu` 插槽（2026-12-14，参考 Claude Code / Codex）：回形针换成“+”菜单，宿主自带附件（⌘U）、斜杠命令、技能三行，插件经 `gui.add("composer.menu", { useMenuItem })` 追加行（标签 + 说明、开关勾选、`command` 由宿主插到草稿开头并替换已有命令）。Goal 和 Plan 改为由各自插件登记菜单行，web 不再写死；Plan 的工具栏胶囊只在开启时显示。“斜杠命令”遇到已有草稿时在前面插 “/ ” 并把光标放进命令名，补全支持光标在命令名里时只补名字、保留后面的参数

## 扩展编写 skill（设计见 decisions D36）

- [x] `composer.action` / `composer.status` 开放给第三方扩展（见上一节）
- [x] `argon-extension.d.ts`（`argon:ui:*` payload 与宿主 API 类型），随 backend 发布
- [x] 三个 skill 的内容（`packages/backend/skills/`）
- [x] 三个 skill 注册为内置扩展（`authoring-skills.ts`），接入全局扩展开关；子代理预设 skill 按 `subagents.customize` 提供；"技能与资源"页显示"内置"分组（只读，可查看）

## 阶段 4：对 pi 的深度定制（按需）

- [x] 子代理（subagent）的可视化（内置 `builtin:subagent` 扩展、单任务/有界并行、`general-purpose`/`Explore`/`Plan` 预置角色、自定义 Markdown、上下文继承、`resume` 续聊、实时卡片与只读检视、设置页配置）
- [x] 放宽子代理额外权限：Explore/Plan 支持只读 bash；移除子代理专属 Git/状态路径硬拦截；不再硬禁嵌套委派，改用提示词约束，保留角色工具范围、显式 deny 与正常审批/沙箱
- [x] Plan Mode 重做（D50，2026-12-10）：从默认关闭的 `builtin:plan-mode` 扩展改为核心功能，全局开关 `planMode.enabled` 只在会话创建时读取；只读由 `evaluateToolCall` 在所有放行规则之前强制（压过 `full-access`、会话授权和已保存规则；bash 走只读沙箱；子代理继承父会话的限制）；计划写进 `$ARGON_HOME/plans/<sessionId>.md`；`exit_plan_mode` 经 `InteractionBroker` 的 `plan_approval` 审批（实施 / 新会话实施 / 继续规划附反馈）；进出 Plan 用隐藏消息注入，不改系统提示词。浏览器实测：完全访问下 bash 和 apply_patch 被拦，计划写入、反馈修改、打开文件、批准实施都正常

## Profile 与首次启动引导（设计见 decisions D35，细节见 onboarding-profiles.md）

- [x] Linux 桌面首次引导的外观页加入“使用系统标题栏”试用开关，默认仍开启；切换重建窗口后恢复到外观页，沿用设置 → 外观 → 窗口中的设备偏好。

- [x] backend：六个模板、`presets.createFromTemplate`、`shellTool` / `editTool: "none"`、核心功能开关（子代理、todo、plan mode、ask、浏览器）、onboarding 状态与老用户迁移
- [x] web：设置页 Profile 列表 / 新建向导 / 分标签编辑器（逐个工具开关、与模板差异标记）
- [x] web：首次启动引导（欢迎、外观带预览、模型、Profile、权限、扩展、项目、完成），设置 → 关于 可重新运行
- [x] 浏览器实测（2026-12-05，新 `ARGON_HOME`）：引导全流程、断点续走、创建两个 Profile 并设默认、编辑器工具开关保存、向导按模板限制模式
- [x] 取消多 Profile（D44，2026-12-08）：全局单一 `AgentConfig`（`agent-config.json`）+ 四个只读内置预设（`presets.get` / `save` / `apply`），删掉顶栏切换器、项目级预设、`match` 自动匹配；协议升到 3；旧 `presets.json` / `defaultToolPreset` 启动时迁移；配置变更在空闲时生效并触发模式的 activate / deactivate；重新运行引导不再重置已改过的配置
- [x] 新增内置预设 `deepseek`（2026-12-08）：默认 Codemode（不限制模式），额外开启 `grep` / `find`，提示词要求用专用的 read / find / grep 而不是 shell 命令（背景见 oh-my-pi-comparison.md）；`codex` 预设的提示词改为分节写法（自主执行、编辑与 git 安全、验证、审查、汇报），版本升到 3
- [x] 修复套用预设时选别的模式报错（D44 引入）：没写 `modeChoices` 的预设，`defaults.mode` 只是默认选中，可以改选任意已注册模式；只有写了 `modeChoices`（目前只有 `codex`）才限制。`presets.apply` 仍拒绝未知模式。协议注释同步改为“缺省 = 不限制”，前端本来就按这个理解，不升协议版本

## 浮动界面与桌宠（设计见 decisions D59、floating-surfaces.md）

- [x] 桌面浮窗按实际窗口数限额，贴边后按实际坐标起拖，macOS 保留 Dock 图标；大皮肤等比缩放并预留面板空间，普通气泡不再挤掉待处理提醒。
- 内置 argon-pet 指导从描述或图片制作 .argonpet 皮肤；浮窗和自定义交互由 argon-extension 指导。

- [x] S0–S2（2026-12-14）：`overlay.window` / `overlay.desktop` 两个接口与宿主（窗口内浮层；桌面版同一 renderer 的透明置顶浮窗、点击穿透、位置记忆）；`gui.activity`；提醒渠道与通知设置里的“提醒方式”（看不见时补发系统通知）；宿主渲染的审批卡片；内置桌宠（默认关闭、原创 SVG 形象、面板内审批、气泡、右键菜单）；“浮动界面”设置
- [x] S3（2026-12-14）：`.argonpet` 皮肤导入导出（单图、sprite sheet + Aseprite JSON），逐状态试播；勿扰、双击唤起、`gui.openSettings`；托盘“显示浮动界面”、桌面浮窗贴边
- [x] S4（2026-12-14）：`pet.skin` 注册项与 `gui.petSkins`；扩展文档与示例 `argon-floating`；后端通道与浏览器 PiP 评估后不做

## 技术债与已知问题

- [x] 新增 `models.maxThinking` 能力：连接未声明该能力的 backend 时，不允许新选 `max`，已保存的偏好保留并提示升级。

- [x] pi 1.10 思考等级：保存并恢复 `max`，统一子代理等级校验；模型目录返回可选的思考等级，设置按模型能力展示或提示，不改写用户偏好。
- [x] pi 1.10 子代理分叉：空闲分叉经公开接口获取当前模型的提示词配置；运行中保留父会话扩展覆盖，增加切换模型与恢复测试。
- [x] pi 1.10 收尾：离线对照后保留 Anthropic OAuth 默认名称映射；同步两份项目指令的 SDK 版本与检查清单，补扩展延迟注册和子代理思考等级说明。

- [x] 远程 / WSL 运行时旧版本从不清理（2026-12-11，实测 15 个版本共 5.1 GB）：`systemd --user` 不可转储，读它的 `/proc/<pid>/exe` 得到 EACCES，GC 整体放弃；改为读不到 exe 时看 `cmdline`，两者都读不到才放弃。另外遗留的 `owner.lock` 文件不再阻止 GC，改为检查锁是否被持有
- [x] Todo 任务中断后仍转圈：折叠栏和展开列表的动画仅在会话运行时启用，停止后保留未完成进度并显示静态图标；补充停止、恢复运行及无活动会话的回归测试。
- [x] 浏览器 controller 每次工具使用检测连接配置变化，等待旧操作完成并关闭后重建；配置不变复用，关闭与会话 shutdown 串行清理（含针对性生命周期测试）。
- [x] Linux CI 的真实 PTY 测试退出码丢失：忽略 POSIX PTY 正常关闭的 EIO 和暂时不可读的 EAGAIN，等待 onExit 提供真实退出码；补充正常/非零退出码、尾部输出和暂时不可读的回归测试。
- [x] backend 全局异常兜底（2026-11-29，`crash-guard.ts`，装在 `startBackend` 里，dev、桌面、远程常驻服务都覆盖）：未捕获异常和未处理的 Promise 拒绝只记日志并发 `backend_error` 事件给前端提示，backend 继续运行；60 秒内 5 次未捕获异常才认为进程已坏，先尝试关闭（最多 5 秒）再以 1 退出，交给上层重启。未做：把错误归属到具体会话（只让那个会话失败）；desktop 重启计数不清零、无退避（见 [process-isolation.md](process-isolation.md) 待讨论第 2 条）
- [x] v0.1.4 的 CI / Release 被 Markdown 格式检查阻断：修正 decisions D21 列表段落缩进；Release 的打包任务此前尚未执行。
- [x] v0.1.2 macOS Release 的主题冒烟偶发失败：原生主题更新后固定等待 200ms，未等待 Chromium 媒体查询和页面颜色同步；改为在 5 秒内等待三者持续一致 200ms，覆盖从浅色/深色返回系统主题，超时输出完整状态
- [x] 压缩成功后对话里不出现压缩卡片（要重新打开会话才有）：pi 1.6.1 手动和自动压缩写入 compaction 条目时不发 `entry_appended`；改为在 `compaction_end` 带结果时补发
- [x] 添加项目对话框：路径很长时底部路径不换行，对话框被撑出视口，"添加项目"按钮点不到。对话框网格列改为 `minmax(0,1fr)`，路径可收缩并截断
- [x] 首次 Release 三平台冒烟在备份空剪贴板时失败：Electron 可返回 `types` 为空的条目，构造 `ClipboardItem` 会报错；备份时过滤空条目，保留复制、读取权限和恢复检查。修复后仍需 GitHub 三平台重验
- [x] 扩展自己注册的 MCP 服务器（`registerMcpServer`，不在 mcp.json 里）在对话里关闭只在本次运行时有效：pi 对 `scope: "extension"` 的条目不调用 `updateConfig`。已在补丁里加 `registeredServerConfig` / `updateRegisteredConfig` 两个选项解决（D16）
- [x] Windows 安装 Magpie 插件报 `spawn npm ENOENT`：根因是 magpie-pi 抽取时去掉了上游的 Bun 下载，改成依赖系统 npm 和 Bun。magpie-pi 0.3.0 改为首次使用时下载钉住的 Bun 1.4.2 并用 `bun add` 安装，backend 已升级；`plugins.change` 请求超时放宽到 10 分钟以容纳首次下载。Linux 端到端已验证，Windows 打包版仍待实机验收安装和运行插件
- [x] Windows 打包版安装社区插件后弹出关不掉的终端窗口：magpie-pi 启动插件 supervisor（控制台程序）时没加 `windowsHide`，而 backend 所在的 utilityProcess 没有控制台，Windows 就给它新建了可见窗口，插件启用期间一直存在。magpie-pi 0.3.3 修复，backend 已升级；仅影响 Windows，尚待实机验证
- [x] backend 的 fetch 不认 `HTTP(S)_PROXY`：SDK 嵌入不经过 pi CLI 的 `configureHttpDispatcher`，`http-proxy.ts` 按 pi 的参数装全局 `EnvHttpProxyAgent`
- [x] 只认环境变量代理：Windows / macOS 的系统代理设置（不导出环境变量的代理客户端）目前不生效，可在 desktop 里用 `session.resolveProxy` 查到后传给 backend；已增加按环境独立的内置 HTTP(S) 代理设置（`auto` / `manual` / `direct`），覆盖全局 fetch、Bun 与搜索工具下载、沙箱上游代理及桌面端远程 runtime 下载，WSL 在 `auto` 模式下经 `WSLENV` 继承宿主机代理而 SSH 保持独立
- [x] 系统设置“常规 → 工具”集中展示默认工具模式和默认沙箱模式，保存后用于新会话
- [x] 递归 grep / find 检查受保护路径的父目录，避免从上层目录搜索绕过凭据读保护
- [x] 桌面消息复制被统一拒绝权限的策略拦截：仅向 Argon 主页面开放 `clipboard-sanitized-write`，继续拒绝读取及子框架权限；桌面冒烟覆盖中文、多行复制和读取拒绝
- [x] 其他客户端（或 API）卸载会话时，正在查看该会话的标签页会退回首页：`SessionMirror` 现在保留已保存会话的状态并标为已卸载，任何操作前先 `reopen`（经 `sessions.open`，强制采用新快照）；会话文件已被删除时才退回首页
- [x] 被拒绝的工具调用在历史回放中显示为 error：拒绝时追加 `argon.tool_blocked` 自定义条目，`projectHistory` 回放为 blocked
- [x] 某些机器上 `os.hostname()` 返回 IP：环境名改用 `scutil --get ComputerName`（macOS）/ `hostnamectl --pretty`（Linux），否则去掉 `.local` 的主机名
- [x] 每次 `sessions.list` 都全量解析会话文件：`SessionIndex` 缓存 pi 的列表，以会话目录的指纹（路径、大小、mtime）判断是否失效，只做 stat 不再逐个解析
- [x] 会话索引改为按文件增量更新：Argon 后端只解析新增或变化的 JSONL，一次读取生成轻量摘要和最后发言时间，删除只移除对应缓存；不缓存全文，不改 pi 和会话文件格式。后端重启后首次列举重建内存索引。
- [x] 上传清理无法扫描 pi 会话目录之外的未加载会话：现在也扫描已知项目的 `sessionDir`，以及 Argon 打开过的目录外会话文件（记在 `session-prefs.json`）
- [x] 还没写入文件的新会话，在列表里的 createdAt 用的是当前时间：改用会话头的时间戳
- [x] 任一工具事件都会让所有消息组件重新渲染：按消息比较其工具调用引用，只更新关联行。
- [x] "本会话总是允许"只保存在内存中：现在写成 `argon.session_allow` 自定义条目，重新打开会话后恢复
- [x] 扩展 `newSession({ withSession })` 回调里发出的通知会丢失：没有客户端订阅时发出的通知暂存（最多 20 条、60 秒内），随第一个客户端拿到的快照（`SessionSnapshot.notifications`）补发一次
- [x] pi 没有导出 `builtin:llama.cpp`：按文件路径从已安装的 pi 包动态导入（`exports` 只限制裸模块名），失败时记警告并跳过。升级 pi 时要确认路径仍然存在
- [x] 扩展调用 `ctx.shutdown()`：CLI 会退出进程，Argon 只卸载该会话（等本轮结束），其他会话不受影响
- [x] 编辑重发后，侧栏标题仍取会话文件里的第一条用户消息（pi `SessionInfo.firstMessage`），而不是当前分支的（已加载会话取当前分支的首条消息，并优先显示自动生成的标题。）
- [x] 后端没启动或连接断开时，只在侧边栏底部显示一个黄点，没有明显的离线提示；断线期间点击发送会一直等到请求超时（主区域显示重连倒计时，离线时禁止发送并保留草稿。）
- [x] 项目信任跳过了 pi 的 `project_trust` 扩展事件：现在按 pi 的顺序先问用户级扩展（`remember` 时保存），GUI 显示由哪个扩展决定（decisions D11）。"仅本次"的决定仍只在内存中，backend 重启后失效，这与 pi 的 session-only 语义一致，作为设计保留
- [x] 诊断只能看不能清除：问题面板可清除扩展和模型问题（`sessions.clearDiagnostics`，加载问题保留到修复为止）；同样的错误合并计数，不再刷满 100 条上限
- [x] Argon 全局配置、凭据、会话和项目配置目录与 pi CLI 隔离（D10）
- [x] 外观设置（浅色/深色/跟随系统）只在 web 端生效，Windows 标题栏按钮底色仍跟随系统：desktop 加了只暴露 `argonDesktop.setTheme` 的 preload，main 设置 `nativeTheme.themeSource`，标题栏覆盖随 `updated` 事件重绘；桌面冒烟验证该通道
- [x] Windows 桌面基础适配：按平台/架构定位冒烟可执行文件，动态 ESM 导入使用 file URL；fd 补全支持 Windows PATH 与 .exe；Web dev runner 通过 Node 启动 npm JS 入口，避免直接 spawn npm.cmd；NSIS 按用户安装；补充 PowerShell 使用说明和 Windows 打包冒烟 CI
- [x] Windows 桌面冒烟剪贴板换行兼容：读回文本将 CRLF 归一化为 LF 后比较，修复 v0.1.1 发布中复制断言失败；待 Windows CI 复验
- [x] 桌面主题冒烟反馈竞争：Windows / macOS x64 发布日志中直接设置原生深色主题被前端 system 偏好重置；改经前端 storage 同步路径更新偏好，等待原生同步并验证 light / dark / system 与页面颜色一致（Windows CI 待复验）
- [x] 社区插件开关：设置 → 插件 里启用/停用，首次启用时下载 Bun（进度、失败 URL、换源重试）；下载源可选 GitHub / npmmirror / npmmirror CDN / 自定义 HTTPS 地址，`ARGON_BUN_MIRROR` 可在 backend 固定；保留 SHA-256 校验。可选用 backend 机器上已安装的兼容 Bun（≥ 1.3.14）而不下载。依赖 magpie-pi 0.3.2（`prepareBun` / `bunReady` / `findBun`）。
- [x] 社区插件账号详情与签到：magpie-pi 0.3.4 暴露插件的 `auth.usage` / `auth.checkin`（嵌入接口 + `/magpie-account` 命令，无需本地补丁）；Argon 增加 `providers.account` 能力与 `providers.accountUsage` / `providers.checkin`，设置 → 提供方 对已登录插件提供方展示套餐、额度窗口/进度、重置倒计时、积分余额及每日签到按钮（退出登录后即拒绝访问，不绕过 pi 登录态）。
- [x] 升级 pi 到 1.8.0（2026-12-04）：补丁涉及的文件与 1.7.0 逐字节相同，只改文件名；pi-agent-core 与 pi-tui 的 SettingsList / SelectList 未变。1.8.0 的 `SessionManager.open(path)` 不传 `sessionDir` 时，`/new`、`/fork`、`/clone` 改用 cwd 的默认目录，`managed-session.ts` 的三处 `open` 显式传入原文件目录（subagent 传它的 sessionDir），保持新文件与源文件同目录。lockfile 需先删掉旧的 pi 条目，否则会留下 1.7.0。`npm run smoke`（openai-codex/gpt-6-luna，临时 ARGON_HOME）与 TUI 示例冒烟通过
- [x] 升级 pi 到 1.9.1（2026-12-12）：补丁内容不变，但行号偏移导致 patch-package 拒绝，用 `git diff --no-index` 重新生成；pi-tui 的 SettingsList / SelectList、pi-agent-core、`_beforeToolCall` 与子代理用到的私有字段未变，`buildToolsSection` / `buildRulesSection` 对拍通过。1.9 起 codemode 工具清单移入 `codemode` 段、新增 `model` 段，MCP 每轮都会自动启用 `codemode`。Codex VM / PTC 为此新增两个守卫：`argon-vm-prompt-guard`（排在 `mcp` 之后，删除 `codemode` 和 `mcp_servers` 段，MCP 工具仍由入口工具描述列出）和 `argon-vm-call-guard`（排在权限扩展之前，拦截顶层的非入口工具调用）；`test/vm-prompt-sentinel.test.ts` 用真实 stdio MCP server 守住。`npm run smoke`（openai/gpt-6-luna）全部通过，smoke 脚本顺带改用新的权限模式名（`workspace-write` / `full-access`，原来的 `ask` 会被规范成 `workspace-write` 而断言失败）；TUI 示例冒烟待跑
- [x] 升级 pi 到 1.10.0（2026-12-12）：补丁内容不变，行号偏移再次导致 patch-package 拒绝，用 `git diff --no-index` 重新生成；pi-agent-core、pi-tui 的 SettingsList / SelectList、`core/system-prompt.js`、`_beforeToolCall` 与子代理用到的私有字段未变（pi-tui 只重构了光标标记处理）。1.10 新增 `pi.registerPendingNamespace()`：MCP 服务器连接中时成为待定命名空间，原生 codemode 的 `reachesTools` 改为 `[]`，脚本不再等全部服务器，调用到才等（最多 1 分钟）；Codex VM / PTC 仍返回 `"all"`，行为不变（接入见 roadmap）。`before_agent_start` 的 `systemPromptOptions.model` 改为跟随当前模型，预设锁定 `forceSystemPrompt` 时不再把旧模型名发给新模型。三个守卫测试与 `npm run smoke` 通过；`fs-search.test.ts` 因本机无 rg 失败，与升级无关；TUI 示例冒烟待跑
- [x] VM codemode 输出与工具结果修复（2026-12-12，对照外部同类实现审查后）：Codex VM 的返回值计入输出预算，超出时保留前缀；脚本错误文本单独限 8000 字符；超预算时保留当前文本项能放下的前缀并关闭本段输出，图片整张丢弃，可见输出不再出现中间缺口；截断提示改为说明工具调用已执行、不要为取回输出重跑有副作用的调用；含图片的工具结果把原始图文顺序作为 `inspectBlocks` 传给 worker，未修改的结果经 `inspect()` / `content()` 按原序输出图文（值结构不变，`text()` 只输出文字，单图结果不再打出 base64）；连接中的 MCP 服务器在入口工具描述里带上服务器摘要（最多 250 字符）。遗留项见 roadmap 技术债
- [x] 升级 pi 到 1.7.0：补丁原样可用；`magpie-pi` 的 peer 依赖钉在 `~1.6.0`，会让 npm 再装一份 1.6.1 并把补丁打在旧的那份上，根 `package.json` 用 `overrides` 统一到 1.7.0
- [x] `npm run smoke` 的 "Write diff" 步骤还在读 D17 之前的 `ToolCallState.diff`，GPT 模型下也不会用 write：改为检查 `diffs`，并接受 write 或 apply_patch
- [x] 常规 CI 的两项远程测试失败已修复（2026-11-29，[通过记录](https://github.com/arklee/argon-agent/actions/runs/46192749813)）：5 MiB bridge 校验改用 `Buffer.equals()`，CI 耗时 318 ms；清理失败诊断确认为同用户 systemd 的 `/proc/<pid>/exe` 返回 EACCES，触发保守跳过清理。清理规则测试改用可控 procfs 夹具，增加权限不足时保留全部版本、活动旧运行包保留及退出后回收测试；不放宽生产清理保护，保留 stderr 诊断。全量 typecheck、lint、tests 通过。
- [x] 内置浏览器控制（`builtin:browser`）：基于 `playwright-core` 实现 ARIA 快照 + `@eN` 引用、多会话共享连接池、读写分级审批、`tool-display` 摘要、超长快照落盘，以及 `ExtensionBridgeServer` + `packages/chrome-extension/`（Manifest V3）扩展桥接骨架
- [x] 浏览器元素引用改用 Playwright AI 快照和 aria-ref（支持 iframe、cursor:pointer、节点绑定，D41），新增下载保存、动作结果附带增量事件、按元素 evaluate 和 snapshot depth。
- [x] 浏览器设置 UI：在通用设置页暴露浏览器模式切换（独立 Profile / Chrome 扩展 / CDP）、headless 开关、自定义浏览器路径和 CDP 地址，动态生效
- [x] CDP 地址留空时默认连接 `http://127.0.0.1:9222`，保留显式地址和 `ARGON_BROWSER_CDP_URL` 的优先级，同步连接池键与设置说明
