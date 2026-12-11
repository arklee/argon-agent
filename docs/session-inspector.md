# 会话洞察与轨迹视图（Session Inspector）

本文档记录 Argon 将原 2D「会话树导图」重构为「洞察（Insights）」面板的设计方案，包含 **Phase 1（侧栏 + 宽屏轨迹主视图）** 与 **Phase 2（零存盘上下文构成、KV Cache 增强、多预设适配、纯内存 HTTP Debug）**。

> 原 2D 脑图导图文档 [session-tree.md](session-tree.md) 已由本文档取代；后端 `sessions.getTree` 协议与 `projectSessionTree` 投影保留并复用。

---

## 一、重构动机

原 2D 会话树导图在窄侧栏中存在两个核心体验问题：

1. **2D 流程图与窄侧栏空间形态冲突**：右侧 `SidePanel` 宽度通常只有 320–420px，分支一旦增多就需要频繁缩放和平移，阅读与操作成本高。
2. **默认信息倒置**：用户打开面板时最先关心的是“当前上下文用了多少、钱和 token 花在哪、还剩多少触发压缩”，而不是先点击某个节点再看单轮详情。

---

## 二、Phase 1：新架构与交互设计

### 1. 入口与双视图布局

- **侧栏模式（默认）**：
  - Tab 注册在 `sidePanel.tab`（保持 `id: "tree"` 以兼容历史状态与快捷跳转），图标 `Activity`，标题「洞察 / Insights」。
  - **顶部：上下文卡片（`SessionContextCard`）**，只占三四行：
    - 第一行：已用百分比、`已用 / 窗口` token 数、`压缩` 按钮；
    - 分段进度条：按上下文构成分色，悬停显示各段名称和占比，点击展开构成明细；
    - 一行说明：距自动压缩还剩多少、上次压缩时间，右侧「明细」开关；
    - 一行会话概要：`轮次 · 请求 · 工具调用 · 缓存命中 · 费用 · 耗时`，悬停显示输入 / 输出 token。
    - 打开轮次或步骤详情时，卡片自动收成一行进度条，把高度让给详情。
  - **下方：轨迹列表（`TrajectoryList`）**：
    - 工具栏：筛选框、「当前分支 | 全树」分段切换、`⋯` 菜单（展开所有调用、跟随聊天滚动）、展开到主区。
    - 每轮一行，不加卡片边框，只在悬停和选中时加底色。第一行是轮次序号和用户提问；第二行是带标注的附加信息（`N 个工具 · 上下文 27K +5.4K · 缓存 81% · 38s`），只给异常值上色（缓存命中偏低用琥珀色）。
    - 当前所在轮次左侧有一条主色竖线，正在运行的轮次显示转圈。没有提问的续跑轮次显示为「↳ 助手回复预览」。
    - 压缩、分支摘要显示为一条带文字的分隔线。
    - 展开某轮后列出「请求 n」和它调用的工具；脚本类工具（`codemode` / `exec` / `run_code`）显示实际跑的工具名，后缀「经由 exec」。
  - **详情（`StepDetailDrawer`）**：点击轮次、请求或工具调用后替换列表，顶部是面包屑「洞察 › 3 提问 › 请求 2 › bash」，每一段可点；`Esc` 返回上一层。
    - 轮次层：时间和模型、主按钮（在活跃分支上是「在聊天中定位」，否则是「切换到此分支」）、`⋯` 菜单（从这里继续、编辑后重新发送、添加标签、复制为新会话）。「从这里继续」会把之后的轮次收进分支，先弹确认框说明影响几轮。
    - 请求层和工具层不显示这些操作。
- **展开到主区（宽屏）**：
  - 左侧主区展示 `SessionInspectorMainView`：顶部耗时概览条（`TimelineOverview`，按顺序排列请求和工具调用的耗时色块，悬停看名称和耗时，点击直达对应步骤）；下方是带列的轨迹列表：轮次、工具数、上下文、增量、缓存命中、耗时。
  - 右侧 `SidePanel` 转为常驻详情（`StepDetailDrawer mode="sidebar"`）：未选中时展示上下文卡片（构成明细默认展开），选中后展示详情；面包屑从轮次开始，右上角关闭。主区按 `Esc` 回到聊天。

### 2. 分支表达：分叉胶囊 + 可选纵向全树大纲

- **分叉胶囊（`BranchPill`）**：90% 的时间用户只看当前活跃分支。当轨迹中某节点存在多个子分支时，在该行展示紧凑胶囊（如 `⑂ 2/3`），点击弹出分支列表（预览文本、时间、后续轮数、书签、当前高亮），点击即可调用 `sessions.navigateTree` 切换分支。
- **全树大纲（`outline` 模式）**：通过工具栏「全树」开关切换为纯纵向缩进树：只有在分叉点之下才增加一级缩进，没有分支的对话保持平铺；使用 CSS 细线绘制层级引导线，高亮活跃路径与当前叶子，彻底摆脱横向缩放与拖拽。

---

## 三、Phase 2：增强能力

以下四项需求均建立在“**零额外磁盘存储**（或纯内存环缓冲）”原则之上，避免重蹈早期 `traces/` 占满 16× 磁盘空间的覆辙：

### 1. 上下文构成细分（零存盘）

新增只读方法 `sessions.getContextBreakdown`（能力 `sessions.contextBreakdown`，后端没声明时前端不调用）：

- **数据来源**（全部直接读取 pi SDK 运行时与当前分支，不额外落盘）：
  - 总量与窗口：`session.getContextUsage()`
  - 系统提示词：`session.systemPrompt`
  - 记忆/规则文件：`resourceLoader.getAgentsFiles()`
  - Skills：`resourceLoader.getSkills()`
  - 系统工具与 MCP 工具：`session.getAllTools()`、`session.getActiveToolNames()`
  - 自动压缩缓冲区：`settingsManager.getCompactionSettings(model).reserveTokens`
  - 对话消息：与 pi 的 `buildContextEntries` 一致——最近一次 `compaction` 条目，加上它的 `firstKeptEntryId` 起保留的条目（位于压缩条目之前），再加上压缩之后的所有条目
- **计算方式**：后端对各分项按启发式 token 估算求占比，再按真实 `contextUsage.tokens` 归一化（前端标 `~`）。用量超过压缩阈值时，自动压缩缓冲区只显示窗口里剩下的部分，各项合计不超过 100%。
- **前端展示**：`SessionContextCard` 的分段进度条和「明细」展开后的分项列表（各项可再展开看具体文件、Skill、工具），未激活或已折叠的工具单独列出。
- **已知取舍**：冷打开历史会话时，系统提示词与工具目录反映当前配置而非历史某一轮的瞬时快照。

### 2. KV Cache 命中率增强

- **精确统计**：每条 `assistant` 消息的 `usage` 已持久化 `input`、`cacheRead`、`cacheWrite`、`output`，直接得出单步、单轮与全会话累计缓存命中率，并在输入框 `ContextMeter` 补充最近一次请求的缓存命中摘要。
- **缓存命中偏低提示**：对输入较大（`>= 4000`）但命中率低于 `20%` 的轮次和请求，把缓存数字标成琥珀色并提示提示词前缀可能变了（不做前缀估算水位线）。

### 3. 多预设模式适配（`classic` / `codemode` / `codemode_only` / `codex_vm` / `ptc`）

- **上下文统计**：在 `codemode_only`、`codex_vm`（`exec` / `wait` 折叠 MCP 工具）、`ptc`（单 `run_code` + 生成 TypeScript SDK）下，将折叠进容器工具描述或生成 SDK 的工具数与估算体积单独标注，避免误解为“仅加载 1 个工具”。
- **轨迹与详情**：把 `codemode`、`exec`、`run_code` 统一识别为代码执行容器调用，行内展示源码摘要与子调用计数，工具详情用语法高亮显示脚本源码（复用聊天里的代码块渲染），并列出 `nestedCalls` 嵌套子调用。

### 4. 纯内存 HTTP 请求 Debug（不存盘）

- **后端实现**：在 `ManagedSession` 中通过 `before_provider_request` / `after_provider_response` 钩子记录每次模型请求的 payload 和响应状态、响应头，写入会话级固定容量内存环形缓冲区（最近 20 次请求）。钩子所在的内联扩展排在所有扩展之后，记录的是其他扩展改写后的最终 payload。`authorization` / `x-api-key` 等敏感键只在值为标量时脱敏（工具 schema 里同名的属性定义保留原样），超大字段截断。能力 `sessions.liveHttp`。**零磁盘写入**，会话卸载或 backend 重启自动销毁。
- **前端展示**：后端声明了 `sessions.liveHttp`、且该请求在本进程的缓冲区里有记录（`SessionTreeStep.hasLiveHttp`）时，请求详情顶部出现「详情 | HTTP」切换，HTTP 页显示状态码、响应头和实际发往 provider 的 JSON payload。历史请求不显示这个切换。
