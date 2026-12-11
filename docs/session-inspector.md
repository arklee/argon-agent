# 会话洞察与轨迹视图（Session Inspector）

本文档记录 Argon 将原 2D「会话树导图」重构为「洞察（Insights）」面板的设计方案，包含已实施的 **Phase 1（上下同屏侧栏 + 宽屏轨迹主视图）** 与待实施的 **Phase 2（零存盘上下文构成、KV Cache 水位线、多预设适配、纯内存 HTTP Debug）**。

> 原 2D 脑图导图文档 [session-tree.md](session-tree.md) 已由本文档取代；后端 `sessions.getTree` 协议与 `projectSessionTree` 投影保留并复用。

---

## 一、重构动机

原 2D 会话树导图在窄侧栏中存在两个核心体验问题：

1. **2D 流程图与窄侧栏空间形态冲突**：右侧 `SidePanel` 宽度通常只有 320–420px，分支一旦增多就需要频繁缩放和平移，阅读与操作成本高。
2. **默认信息倒置**：用户打开面板时最先关心的是“当前上下文用了多少、钱和 token 花在哪、还剩多少触发压缩”，而不是先点击某个节点再看单轮详情。

---

## 二、Phase 1：新架构与交互设计（已实施）

### 1. 入口与双视图布局

- **侧栏模式（默认，上下同屏）**：
  - Tab 注册在 `sidePanel.tab`（保持 `id: "tree"` 以兼容历史状态与快捷跳转），图标改为 `Activity`，标题改为「洞察 / Insights」。
  - **顶部：上下文与累计统计卡片（`SessionContextCard`）**——默认展开展示当前上下文窗口进度条、已用/总量、`压缩会话` 按钮、最近压缩时间，以及 2×2 累计统计网格（轮次/请求/工具、输入/输出 Token、缓存命中率、累计费用与耗时）。点击标题栏可折叠为单行紧凑进度条，保证在半屏或较矮窗口下依然有充足空间看轨迹。
  - **下方：纵向轨迹列表（`TrajectoryList`）**——默认展示从根到当前活跃叶子的纵向轮次流；支持搜索过滤、展开/折叠所有请求与工具调用、与聊天滚动双向同步，以及切换「轨迹 / 全树」视图。
  - **二级详情抽屉（`StepDetailDrawer`）**：点击任意轮次、请求或工具调用后，在侧栏内滑入详情视图（带返回栏、节点分支操作栏、`Summary / Args / Result / Thinking / Timing` 等信息），看完点返回回到列表。
- **展开到主屏模式（宽屏开发者视图）**：
  - 点击右上角「展开到主屏」后，左侧主区展示 `SessionInspectorMainView`：
    - 顶部迷你耗时概览条（`TimelineOverview`，参考 DeepSeek Harness `TrajectoryTimeline`），横向按时间顺序投影 `LLM` 与 `Tool` 耗时色块，悬停查看详情、点击直达对应步骤。
    - 下方为宽版多列表格形态的 `TrajectoryList`，同时展示序号/触发文本、执行摘要、上下文及增量、缓存命中率、耗时。
  - 右侧 `SidePanel` 自动转为常驻检查器（`StepDetailDrawer mode="sidebar"`）：未选中任何步骤时展示完整上下文与会话累计统计，选中后展示该步骤详情，按 `Esc` 或点击收起返回聊天视图。

### 2. 分支表达：分叉胶囊 + 可选纵向全树大纲

- **分叉胶囊（`BranchPill`）**：90% 的时间用户只看当前活跃分支。当轨迹中某节点存在多个子分支时，在该行展示紧凑胶囊（如 `⑂ 2/3`），点击弹出分支列表（预览文本、时间、后续轮数、书签、当前高亮），点击即可调用 `sessions.navigateTree` 切换分支。
- **全树大纲（`outline` 模式）**：通过工具栏「全树」开关切换为纯纵向缩进树，使用 CSS 细线绘制层级引导线，高亮活跃路径与当前叶子，彻底摆脱横向缩放与拖拽。

---

## 三、Phase 2：后续增强计划（待实施）

以下四项需求均建立在“**零额外磁盘存储**（或纯内存环缓冲）”原则之上，避免重蹈早期 `traces/` 占满 16× 磁盘空间的覆辙：

### 1. 上下文构成细分（零存盘）

对标 Claude / DeepSeek 的上下文明细面板，新增只读方法 `sessions.getContextBreakdown`：

- **数据来源**（全部直接读取 pi SDK 运行时与当前分支，不额外落盘）：
  - 总量与窗口：`session.getContextUsage()`
  - 系统提示词：`session.systemPrompt`
  - 记忆/规则文件：`resourceLoader.getAgentsFiles()`
  - Skills：`resourceLoader.getSkills()`
  - 系统工具与 MCP 工具：`session.getAllTools()`、`session.getActiveToolNames()`
  - 自动压缩缓冲区：`settingsManager.getCompactionSettings(model).reserveTokens`
  - 对话消息：当前活跃分支最近一次 `compaction` 之后的 `user` / `assistant` / `toolResult`
- **计算方式**：后端对各分项按启发式 token 估算求占比，再按真实 `contextUsage.tokens` 归一化（前端标 `~`）。
- **前端展示**：在 `SessionContextCard` 中增加彩色分段进度条、自动压缩剩余空间提示，以及可展开查看具体名称/数量的明细列表。
- **已知取舍**：冷打开历史会话时，系统提示词与工具目录反映当前配置而非历史某一轮的瞬时快照。

### 2. KV Cache 命中率与前缀水位线

- **精确统计**：每条 `assistant` 消息的 `usage` 已持久化 `input`、`cacheRead`、`cacheWrite`、`output`，直接得出单步、单轮与全会话累计缓存命中率，并在输入框 `ContextMeter` 补充缓存命中摘要。
- **前缀命中水位线**：利用 KV Cache 严格前缀匹配的特性（固定顺序：`Tools → System Prompt → 历史消息从旧到新 → 最新消息`），从前往后累加各段估算 token，在累计值达到最近一次请求 `cacheRead` 的位置在轨迹列表中绘制估算的 **KV Cache 边界线**，并在命中率骤降的请求上标色提示 Cache Bust。

### 3. 多预设模式适配（`classic` / `codemode` / `codemode_only` / `codex_vm` / `ptc`）

- **上下文统计**：在 `codemode_only`、`codex_vm`（`exec` / `wait` 折叠 MCP 工具）、`ptc`（单 `run_code` + 生成 TypeScript SDK）下，将折叠进容器工具描述或生成 SDK 的工具数与估算体积单独标注，避免误解为“仅加载 1 个工具”。
- **轨迹与详情**：把 `codemode`、`exec`、`run_code` 统一识别为代码执行容器调用，行内展示源码摘要与子调用计数，详情抽屉提供语法高亮源码与 `nestedCalls` 嵌套子调用列表。

### 4. 纯内存 HTTP 请求 Debug（不存盘）

- **后端实现**：在 `ManagedSession` 中通过 pi 的 `onPayload` 钩子拦截每次模型请求的实际 HTTP payload，写入会话级固定容量内存环形缓冲区（例如最近 20 次请求），并对 `authorization` / `x-api-key` 等敏感请求头脱敏、对超大字段做长度截断。**零磁盘写入**，会话卸载或 backend 重启自动销毁。
- **前端展示**：仅当内存缓冲区中存在该次请求的记录时，在 `REQ` 步骤详情中展示 `HTTP` 标签页（查看实际发往 provider 的 JSON payload）；历史或已卸载会话显示“仅当前运行期间可查看”。
