# 会话树导图与请求检查器设计（Session Tree & Request Inspector）

> 第二至五节（导图、列表 / 树切换、节点折叠规则、画布）将被 [D54](decisions/D54-trajectory.md) 与 [trajectory.md](trajectory.md) 取代；第六节请求检查器的存储与重建继续有效。

本文档记录 Argon 会话树导图（第一期）与面向开发者的模型请求检查器（第二期预留接口）的设计方案。

## 一、设计目标

pi 的 `SessionManager` 原生以树形结构保存会话（支持 `navigateTree` 与节点书签 `label`）。Argon 此前仅能通过消息上的 `< 1/2 >` 按钮在同级分支间切换，用户无法感知整棵会话树的分支拓扑。

会话树导图的目标是：

1. **全局拓扑可见**：以自上而下的脑图形式展示会话全貌，高亮当前所处路径与活动叶子。
2. **两级信息密度**：默认按“回合（Turn）”聚合成小巧卡片；需要深入排查时，可直接在卡片内或右侧详情里下钻查看单个内部步骤（User / LLM 调用 / 工具结果）。
3. **先预览、再操作**：单击节点只在右侧滑出详情与动作栏，避免误点直接截断或切换当前上下文。
4. **为请求检查器留口**：每一个展开后的 `llm_call` 步骤天然 1:1 对应一次发给模型的 HTTP 请求，一期就在数据结构和右侧详情 Tab 栏为二期“请求检查器”预留插槽。

---

## 二、入口与布局

- **列表 / 树两种视图**（[D53](decisions/D53-request-records.md)）：默认是列表，按当前分支从上到下，每轮一组，展开后是这一轮的模型请求；有分支的节点下方提示"此处有 N 个分支 · 在树中查看"。切换按钮在两种视图的左上角，选择记在 `localStorage`。下面说的导图、rail 模式只适用于树视图；两种视图共用选中状态和详情面板。

- **入口**：作为内置 Tab 注册在右侧 `SidePanel` 的 `sidePanel.tab` 插槽中（图标 + “会话树”标题，位于文件 / Git / 终端 / 子代理旁边）。
- **侧栏模式（默认）**：
  - 导图直接展示在右侧 `SidePanel` 内，与左侧真实聊天区实时联动。
  - 详情抽屉支持三种停靠模式：**自动**（按容器宽度自动在底部 / 右侧间切换，阈值 `672px`）、**停靠底部**、**停靠右侧**，且导图与详情之间可通过拖拽分隔条调整高度或宽度（偏好持久化在 `localStorage`）。
- **展开主视图模式**：
  - 点击导图工具栏「展开到主视图」后，导图铺满左侧主区域；右侧 `SidePanel` 的「会话树」Tab 直接转为详情检查器（Inspector），复用 `SidePanel` 原生的调宽和收起/展开能力，不出现双层侧栏。
  - 选中节点、展开的内部步骤与当前 Tab 状态在两种模式间共享，切换不丢失；在展开态点击节点会自动打开并切到「会话树」Tab；按 `Esc`、点击「收回到侧栏」或在展开态完成跳转/分叉后还原回聊天视图。

---

## 三、节点粒度与折叠规则

后端（`packages/backend/src/session-tree.ts`）将 pi 原始 `SessionTreeNode[]` 投影为面向 UI 的 `SessionTreeSnapshot`，所有 `@earendil-works/pi-coding-agent` 类型均留在后端：

1. **跳过纯元数据节点**：`model_change`、`thinking_level_change`、`custom`、`label`、`session_info`、`usage`、`context_edit` 不占独立卡片，将其子节点直接挂接到最近的可视父节点（若当前 `activeLeafId` 落在被跳过节点上，则将其最近的可视祖先标记为活动节点）。
2. **里程碑节点不折叠**：`compaction`（上下文压缩）和 `branch_summary`（分支总结）始终作为独立紧凑节点展示。
3. **Turn 聚合**：一个 `user` 消息开启一个 `turn` 节点，后续线性相连的 `assistant` / `toolResult` 自动折叠进该 `turn` 的 `steps[]` 中。
4. **三个强制拆开规则**（保证拓扑完全真实、不错过任何分叉或标记）：
   - **分叉点**：只要某条目有超过 1 个可见子节点（`children.length > 1`），立即结束当前 `turn`，哪怕分叉发生在多步工具调用的中间。
   - **新回合或里程碑**：遇到下一条 `user`、`compaction`、`branch_summary` 时断开。
   - **带标签条目**：若子条目本身带有 `label` 书签，强制拆为独立节点，避免书签被折叠隐藏。
5. **分支起点无 user 消息**：若某条分支直接从 `assistant` 或 `toolResult` 分叉出来，同样按上述规则聚合成一个可读节点并保留全部 `steps[]`。

---

## 四、画布与渲染栈（轻量自绘）

选用**自研树布局 + SVG 贝塞尔连线 + Tailwind/shadcn 卡片**：

- **固定高度档位（`packages/web/src/lib/tree-layout.ts`）**：紧凑 Turn 卡片 `220×68`、展开后按 `steps.length` 精确增加高度、里程碑 `188×34`，避免先渲染再测量的布局闪烁。
- **视口操控**：空白处指针拖拽平移；`Ctrl/Cmd + 滚轮` 以光标为中心缩放（`0.35x`–`1.5x`）；普通滚轮（含 macOS 触控板双指滑动）平移画布；提供缩放、适应画布、聚焦当前节点快捷按钮。
- **路径高亮**：当前 `activeLeafId` 的祖先路径以主色实线高亮；Hover 任意节点时临时高亮从根到该节点的路径。

---

## 五、预览与分支操作

点击节点只选中预览，右侧详情顶部固定操作栏提供明确动作（会话运行中或只读子代理会话禁用写操作）：

- **跳转到此（Jump here）**：
  - 选中的是非活动分支的中间节点时，默认跳到该支线的 `latestLeaf`（完整看到该分支末尾），切回对话视图。
  - 选中的是叶子或当前路径上的节点时，直接切到该节点 `tailEntryId`。
- **从此创建分支（Branch from here）**：将上下文指针停在选中节点的 `tailEntryId`，切回对话视图并聚焦输入框，下一条发送的消息会从该节点长出新分支。
- **改写此提问并分叉（Edit & branch）**：当节点包含 `userEntryId` 时可用，调用 `navigateTree(userEntryId)` 把原提问填回输入框草稿后返回对话视图。
- **书签标签（Label）**：为节点或选中的内部步骤设置/清除书签（调用 `sessionManager.appendLabelChange`），在导图卡片上直接展示徽章。
- **克隆为新会话（Clone branch）**：基于选中节点的 `tailEntryId` 调用 `sessions.clone { sessionId, leafId }` 生成独立会话文件并打开。

---

## 六、请求检查器（Request Inspector）

每个 `llm_call` 步骤对应一次模型请求。存储方式见 [D53](decisions/D53-request-records.md)：

1. **采集（`packages/backend/src/trace-capture.ts`）**：内置被动扩展 `argon-trace-capture` 监听 pi 的 `context_with_system`、`before_provider_request` 与 `after_provider_response`，不改消息和载荷。采到的内容只在内存里停留到这次请求结束，原始请求体不保存。
2. **存储（`packages/backend/src/request-records.ts`）**：assistant 消息写入后，在同一个微任务里往会话文件追加一条 `argon.request` custom 条目（紧挨着 `argon.message_timing`），记录 `headerHash`（系统提示词和工具定义的 sha256）、思考级别和 HTTP 状态。系统提示词全文和工具定义只在这条分支上第一次请求或者内容变了的时候内联一份。条目挂在树上，fork / clone / 删除时自动跟着走。
3. **重建**：`sessions.getEntryTrace` 从会话文件现算：header 沿祖先找最近一份哈希相同的内联快照；消息用 pi 的 `buildSessionContext` 以 assistant 条目的父节点为 leaf 算出（会处理压缩），`isNew` 是相对上一次请求新增的部分；`header` 字段给出和上一次请求相比的变化（系统提示词前后两版、新增 / 移除的工具）。已知偏差：扩展在 `context` 事件里临时改写的内容不会体现。
4. **展示**：详情面板的「请求」页显示上下文构成、状态 / 思考级别 / 首 token / 生成 / 总耗时，有变化时列出改动并可查看系统提示词的行级 diff。列表视图里，header 有变化的请求前面会多一行"系统提示词或工具有变化"。
