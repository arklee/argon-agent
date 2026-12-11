# D29. 用户自定义预设：模式 + 提示词 + 工具

**状态**：设计于 2026-12-02，第 1–7、9 条已实现，第 8 条只完成了旧记录迁移。2026-12-05 修订（见本节末尾，已实现）：编辑工具二选一，模型专属功能统一由预设调和。扩充 D13 第 1 条的"工具预设"，D13 关于显示的部分不变。

**背景**：

- **工具：** 除了 read / edit / write / bash，Argon 还提供子代理、浏览器等工具，以后会更多。read / edit / write 只是 pi 的默认组合，并不适合所有模型：GPT 用自己的 `apply_patch` 和 `exec_command`（目前靠 D17 按 provider 自动切换），也有模型更适合基于 hash line 的编辑工具。
- **提示词：** pi 的默认提示词很简陋，很多模型要在自己的提示词下才能正常工作。
- **模式：** 现在只有传统、codemode、codemode only 三种，以后可能实现 Code、TS Notebook、VM Code 等模式。

现有预设（`tool-presets.ts`）只是三个写死的 codemode 开关。用户希望在应用里自己创建预设：选一个模式，写提示词，挑工具；需要额外工具就通过扩展提供。也有用户只想用自己装的第三方扩展，整套替换掉 Argon 的做法。

**pi 1.7.0 提供的定制点**（预设全部映射到这些公开接口上，不需要改 pi）：

- **提示词，由粗到细：**
  - `SYSTEM.md` / `APPEND_SYSTEM.md`：基于文件，全局或按项目生效；
  - `DefaultResourceLoader` 的 `systemPromptOverride` / `appendSystemPromptOverride`：创建会话时固定；
  - 扩展钩子 `before_agent_start` 修改 `systemPromptOptions`：可改 `customPrompt`（替换开头那段）、`sections`、`promptGuidelines`、`toolSnippets` / `toolGuidelines`、`appendSystemPrompt`、`contextFiles`、`skills`。pi 只发送改动部分的补丁，缓存保留；
  - 同一钩子返回 `systemPrompt` 或设置 `forceSystemPrompt`：整段替换，缓存失效；
  - 更底层的 `context` / `context_with_system` / `before_provider_request`。

  注意 `customPrompt` 只替换开头那段，工具列表、规则、AGENTS.md、skills、cwd 仍由 pi 拼接。
- **工具：**
  - 内置工具由 `defaultTools`（支持 `+x` / `-x`）或 SDK 的 `tools` / `noTools` / `excludeTools` / `customTools` 选择；
  - 扩展用 `registerTool` 注册工具，注册同名工具即可覆盖内置工具；
  - `defaultActive: false` 只注册不启用，`setActiveTools()` 在运行时切换，提示词里的工具规则随之更新；
  - `exposure`（`direct` / `model-only` / `codemode` / `deferred` / `hidden`）和 `namespace` 控制模型怎么看到工具。
- **模式：** pi 没有"模式"这个概念。codemode 只是一个扩展，用到的是 `exposure`、`prepareLoadout`（改写声明的工具描述、隐藏其他工具的声明）、`reachesTools` 和 `executeTool`。第三方 Codex 风格扩展也一样：自己注册 `exec` / `wait` / `notebook` / `apply_patch`，自己决定接管哪些模型，还可以替换开头那段提示词。

**决定**：

1. **预设是 backend 里的数据，用户可在应用中增删改。** 结构草案：

   ```ts
   interface ModePromptSlot {
   	id: string;                 // 例如 "preamble" | "persona" | "append"
   	label: string;
   	description?: string;
   	target: "customPrompt" | "append" | "rules" | { section: string }; // "rules"：D46 2026-12-12 修订
   	defaultText?: string;       // 没设置时使用的文本，用户可在此基础上修改；存空字符串表示清空
   }

   interface AgentPreset {
   	id: string; name: string; description?: string;
   	mode: string;                 // "classic" | "codemode" | "codemode_only" | 扩展注册的模式 id
   	prompt?: {
   		slots?: Record<string, string>; // 按模式声明的 promptSlots 覆盖对应槽位
   	};
   	tools?: { include?: string[]; exclude?: string[] }; // 在基准工具集和模式必需工具之上增减
   	match?: { providers?: string[]; models?: string[] }; // 可选：新建会话时按模型自动匹配，中途切模型只提示
   }
   ```

   内置的三种预设变成只读的预设数据。选择的方式和优先级沿用 D13 和 D16：会话 > 项目 > 全局，按会话切换，存在会话文件里，本轮结束后生效。
2. **提示词由模式声明可定制的槽位，默认改结构化的 `systemPromptOptions`。** 模式在注册时通过 `promptSlots` 声明哪些部分允许用户定制（映射到 `customPrompt`、`appendSystemPrompt` 或某个具名 `sections[key]`），未暴露的核心协议段落由模式自己锁定；槽位为空等价于完全由模式接管提示词。由 Argon 的 inline extension 在 `before_agent_start` 里按槽位写入，这样 skills、AGENTS.md、其他扩展的工具规则和缓存都能保留。~~整段替换（`forceSystemPrompt`）只作为"高级"选项提供，并配上模板变量。~~ 2026-12-12 已删除，见末尾修订。不写 `SYSTEM.md` 文件，因为它是全局的，不跟会话走。
3. **工具选择以 `pi.getAllTools()` 为准，并约定基准与保底策略。** 返回结果里已有来源、`exposure` 和 `namespace`，设置页按来源分组展示；无活跃会话时由内置工具与已启用扩展快照兜底，保存预设时保留当前未加载的工具名（标为"当前未加载"），避免临时禁用扩展或切项目时丢失配置。基准约定：替代型工具（如 `apply_patch`、`exec_command`、hashline 编辑）注册时设为 `defaultActive: false`，能力型扩展与 MCP 工具保持 `defaultActive: true`，这样 `include` / `exclude` 默认继承新安装的扩展工具，不会静默屏蔽。额外的工具一律通过扩展提供，预设只做选择。
4. **模式可插拔，内置模式和第三方模式一视同仁。** 参照 `argon:mcp:*`，约定一条 `pi.events` 通道：扩展发送 `argon:mode:register { id, label, description, requiredTools, ownsTools, promptSlots }`，并实现 `activate` / `deactivate`。Argon 自带的传统模式和 codemode 也走这个接口注册。新模式（例如以后的 Code / Notebook）作为独立的 inline extension 实现，不改预设框架。
5. **每个会话只有一个工具和提示词的"所有者"。** 现在 Argon 自己会改启用的工具：codemode 预设的 `setActiveToolsByName` 校正，以及 D17 的 apply-patch 切换。第三方扩展也会改，两者在同一会话里会互相抢。模式声明了 `ownsTools`（或 `promptSlots` 为空）时，Argon 不再插手对应部分：不做预设校正，不做 apply-patch 切换，也不注入预设提示词。审批、`InteractionBroker`、工具显示（D13，不认识的工具退回通用卡片或 `script` 卡片）和会话状态仍由 Argon 负责。
6. **整套预设系统可开关，并保留"交给扩展"模式。**
   - **总开关**：用户可在全局设置里直接关闭内置预设系统（关闭后 Argon 不介入工具集与系统提示词，不触发 apply-patch 切换，前端隐藏预设切换器），彻底让位给 pi 原生配置与用户自装的第三方扩展。
   - **按会话/项目让权**：开启预设系统时，仍提供"由扩展接管"模式（效果等同于 `ownsTools: true` + `promptSlots: []`），方便在部分会话或项目里交给不认识这套约定的第三方扩展。扩展自己的细节设置（如 `/codex`）不由 Argon 代理，仍通过 D27 的 TUI 兼容层在扩展自己的界面里修改。
7. **说明能力边界。** 第三方执行类工具不在 `argon-sandbox` 内（D15）。选择由扩展接管的模式时，设置页和顶栏要明确标出"未隔离"，ask 模式下这类工具每次调用都会询问。
8. **与现有机制合并。**
   - 子代理预设（`SubagentPresetInput`）已有 `systemPrompt` 和 `tools`，两者共用同一套 schema：子代理预设等于主预设再加 model、maxTurns 等字段，且 `mode` 支持 `"inherit"`（跟随父会话模式，同时允许覆盖提示词和工具）。
   - D17 的 apply-patch 按 provider 自动切换，以后改写成内置 GPT 预设的 `match` 规则，不再作为单独的特例。`match` 仅在新建会话时按初始模型自动选中，会话中途切换模型时只提示推荐，不静默换预设以免清空缓存和中途改变工具集。
   - 迁移时现有的 `defaultToolPreset` / `argon.tool_preset` 记录要能对应到新预设的 id。
9. **协议。** `ToolPresetId` 本来就是开放字符串。新增 `presets.save` / `presets.delete` 方法，以及可选的 `ToolPresetInfo` 字段（`mode`、`owner`、`unsandboxed` 等），不升协议版本。

**待定**：

- 切换时扩展内部状态的处理：从扩展接管的模式切出时，扩展的 notebook 内核、后台 shell 可能还在，需要 `deactivate` 钩子约定清理方式。另外还要定：未声明约定、由用户手动接管的扩展怎么处理。
- 提示词模板变量的具体清单，以及模板是否允许按模型写条件分支。

**考虑过的方案**：

- 写 `SYSTEM.md` / 改 pi 的 `defaultTools` 设置：全局生效，不能按会话切换，reload 后还会丢（D13 实现时已遇到）。否决。
- Argon 代理第三方扩展的全部设置：耦合太深，扩展一升级就会坏。改为只决定会话由谁管理。
- 只提供整段替换的提示词：会丢掉 skills、AGENTS.md 和工具规则，并且每次切换都让缓存失效。保留为高级选项。

**2026-12-05 修订：编辑工具二选一，模型专属功能统一由预设调和。**

背景：实现后，会话的工具集由四个互不知情的机制决定：

| 机制                    | 管什么                                  | 怎么生效                                                  | 何时生效   |
| ----------------------- | --------------------------------------- | --------------------------------------------------------- | ---------- |
| 扩展开关                | 注册不注册                              | —                                                         | reload     |
| `openaiFeatures`（D20） | `web_run`、`codex_imagegen`、codex 压缩 | 扩展自己改 `exposure`，或自己决定压缩是否接管             | 立即       |
| apply-patch 切换（D17） | `apply_patch` ↔ `edit` / `write`        | `applyToolSet` 里的特例，还在读已迁移掉的 `gptApplyPatch` | 本轮结束后 |
| 预设                    | 模式、`include` / `exclude`             | `applyToolSet`                                            | 本轮结束后 |

由此产生的问题：

- 预设在 `tools` 里提到 `apply_patch` / `edit` / `write` 任何一个，D17 的切换就整体停掉（`presetTouchesPatch`），很容易出现 `apply_patch` 和 `edit` 同时启用，或者一个都没有。
- 预设对另外三个功能无效：`include: ["web_run"]` 会激活工具，但在非 OpenAI 模型上它是 `hidden`，等于没加，也没有提示。
- “由扩展接管”只停掉了 apply-patch 切换，`web_run`、生图、codex 压缩照常运行，与接管的扩展可能出现两套搜索、两套压缩。
- OpenAI 模型下 `web_search` 和 `web_run` 同时暴露。
- 切到 GPT 时，生图立刻出现，`apply_patch` 下一轮才出现。
- 第 8 条设想的“内置 GPT 预设的 `match` 规则”没有做，`match` 没有内置用途。

决定：

1. **编辑工具是一个单选项，不是几个独立的工具。**
   - 预设新增可选字段 `editTool?: "auto" | "edit" | "apply_patch"`，缺省为 `"auto"`。`"edit"` 表示 `edit` + `write`；`"apply_patch"` 表示只用 `apply_patch`；`"auto"` 按第 3 条的范围规则选：在范围内用 `apply_patch`，否则用 `edit`。
   - **backend 强制互斥**：调和结果里 `apply_patch` 与 `edit` / `write` 永远只有一方启用，不管预设、模型、设置怎么组合。预设的 `include` / `exclude` 不再能单独控制这三个名字，读到旧预设里的这些名字时按以下规则折算成 `editTool` 后忽略：`include` 了 `apply_patch` → `"apply_patch"`；`exclude` 了 `apply_patch` 或 `include` 了 `edit` / `write` → `"edit"`；其余 → `"auto"`。
   - 选中的一方没有注册（例如停用了 `builtin:apply-patch` 扩展，又没有第三方同名工具），就退回另一方，并在会话诊断里提示一次。只要两方有一方注册了，会话就一定有编辑工具。
   - 设置页的工具选择里，这三个工具不再显示为复选框，而是一行“编辑工具：自动 / edit + write / apply_patch”的单选。
   - 子代理的 `tools` 白名单里，`edit`、`write`、`apply_patch` 都按“编辑工具”这一项理解：白名单含其中任何一个，子代理就得到按它自己的模型和预设算出的那一方。避免父会话用 GPT 时，白名单写了 `edit` 的子代理反而没有编辑工具。
   - 以后有基于 hash line 等新的编辑工具时，作为 `editTool` 的新取值加入，规则不变。

2. **一个调和点。** 会话里“哪些工具启用、哪些 Argon 内置功能生效”只由 `ManagedSession` 的调和函数（现在的 `applyToolSet`）算出，并且统一在本轮结束后生效（与切换预设一致）。Argon 自带的模型专属扩展不再自己读 `openaiFeatures`、不再自己改 `exposure`：
   - 工具类（`apply_patch`、`web_run`、`codex_imagegen`、`web_search`）注册为 `defaultActive: false`，`exposure` 固定，由调和函数通过 `setActiveTools` 启用；
   - 非工具类（codex 压缩）读一个按会话注入的 getter（做法同现在 codemode 的 `codemodeMode` getter），值是调和函数上次算出的结果；
   - `execute` 里的兜底检查也改读这个结果，不再读实时设置，避免“已经暴露但调用时报禁用”。

3. **功能声明范围，`openaiFeatures` 只是“自动”的默认范围。** 每个模型专属功能在 Argon 内部登记：id、类别（替代型 / 能力型，沿用第 3 条的说法）、涉及的工具名、适用范围。目前的登记：

   | 功能                         | 类别   | 范围                             |
   | ---------------------------- | ------ | -------------------------------- |
   | apply-patch（经 `editTool`） | 替代型 | OpenAI                           |
   | codex 压缩                   | 替代型 | OpenAI                           |
   | codex 联网搜索（`web_run`）  | 能力型 | OpenAI                           |
   | codex 生图                   | 能力型 | OpenAI                           |
   | 原生联网搜索（`web_search`） | 能力型 | 当前模型或设置里的搜索模型受支持 |

   “OpenAI 范围”的含义仍由 `openaiFeatures` 决定（`openai` = 基础 provider 为 `openai` / `openai-codex`；`on` = 所有模型），设置页上的这一项不变。

4. **预设可以逐项覆盖。** 预设新增可选字段 `features?: Record<string, boolean>`，键是第 3 条的功能 id，缺省表示“自动”（按范围）。设置页在工具选择下方列出这些功能，每项三态：自动 / 开 / 关。`include` / `exclude` 遇到属于某个功能的工具名时同样折算进 `features`，之后不再单独处理。编辑工具走第 1 条的 `editTool`，不在 `features` 里。

5. **搜索不重复。** `web_search` 在“自动”时，如果本会话 `web_run` 生效且设置里没有指定专门的搜索模型，就不启用。预设可以显式把两者都打开。

6. **接管就让出替代型功能。** 模式声明 `ownsTools`（包括“由扩展接管”），或全局关闭预设系统时，替代型功能（apply-patch 切换、codex 压缩）一律不生效，调和函数也不碰编辑工具，交给 pi 和第三方扩展。能力型功能仍按范围生效，不想要就关掉对应扩展。设置页和顶栏在接管模式下注明“已让出：编辑工具、上下文压缩”。

7. **模式的 `activate` 在会话加载时也要调用。** 现在只在模式切换时调用，新会话直接以某个模式开始时不会触发。改为：会话加载并完成第一次调和后，对初始模式调用一次 `activate`。全局关闭预设系统时不调用，子代理会话也不调用。

8. **`match` 留给用户预设。** 第 8 条“把 D17 改写成内置 GPT 预设的 `match` 规则”撤回：编辑工具和其他模型专属功能由第 1、3 条的范围规则按会话模型处理，不需要为 GPT 单独做一个预设。

9. **兼容与协议。** 全部是新增，不升 `PROTOCOL_VERSION`：
   - `AgentPreset` / `ToolPresetInfo` 新增可选的 `editTool`、`features`；
   - `presets.list` 结果新增可选的 `features`（功能列表：id、名称、类别、涉及的工具名、当前是否在范围内）；
   - `AvailableToolInfo` 新增可选的 `feature`（工具所属的功能 id），设置页据此把这些工具从普通复选框里拿出来。
   - 旧客户端保存预设时会丢掉不认识的字段。backend 的 `presets.save` 在输入里**没有** `editTool` / `features` 这两个键时，沿用已存预设的值；新客户端要清空时显式传 `"auto"` / `{}`。
   - backend 不再在运行时读取 `gptApplyPatch`（启动迁移保留）。

暂不做：第三方扩展登记自己的模型专属功能（以后可以开一条 `argon:feature:register` 通道）；会话中途切模型后提示“编辑工具将在下一轮切换”。

**待定：子代理与预设的关系（2026-12-05 记录，暂不做）。** 现在子代理会话沿用父会话预设的 id，只继承了一半：模式、`include` / `exclude`、编辑工具按预设走，提示词却不走（`argon-preset` 对子代理关闭，子代理拿到的是 pi 默认开头加 agent 的 `systemPrompt`）。另外几个问题：

- agent 的 `tools` 白名单是在调和之后再裁剪的。修改设置会对所有会话重新调和（`refreshToolSet`），子代理的白名单可能被撤销，模型能看到 policy 会拦下的工具。
- 子代理不能有自己的模式：父会话用 codemode only 时，只读搜索的 agent 也只能用 codemode。
- 父会话是“由扩展接管”时，子代理是否加载接管它的扩展取决于 agent 的扩展开关，结果没有定义。

初步方向：agent 定义加可选的 `preset`（`"inherit"` 或预设 id），子代理完整套用预设（包括提示词，子代理专用的段落仍追加在后）；白名单作为调和函数的输入，而不是事后裁剪；接管模式下子代理要么加载同一套扩展，要么退回 `classic` 并在结果里注明。这比第 8 条“合并成同一套 schema”轻，做的时候再定。本次修订只做第 1 条里白名单对编辑工具的折算，保证子代理不会因为编辑工具切换而没有编辑工具。

**修订（2026-12-12）：删除整段替换提示词（`prompt.force`）。** 预设的 `prompt.force` 和模式的 `allowForcePrompt` 一并删除，预设只能通过模式声明的槽位修改提示词。原因：整段替换走 pi 的 `forceSystemPrompt`，pi 发请求时只保留这段文本，丢掉所有动态段落。pi 1.8 已经会丢 `mcp_servers`；pi 1.9 把 codemode 可调用的工具清单移到 `codemode` 段，还加了 `model` 段，整段替换下这些也都会丢。模板变量补不全这些段落，而且文本每次变化都会让整段缓存失效。协议上两个字段都是可选的：旧前端在模式没有 `allowForcePrompt` 时本来就隐藏这个选项，所以不升 `PROTOCOL_VERSION`。已存预设里的 `force` 在读取时直接丢弃。`file-link-prompt` / `read-enhance` 对 `forceSystemPrompt` 的兜底保留，因为第三方扩展仍可能锁定提示词。
