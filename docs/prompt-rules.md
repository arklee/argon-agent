# 系统提示词 rules（草案）

决策见 [D46](decisions/D46-editable-rules.md)。本文记录现状清单、协议草案、后端和 UI 设计以及实施步骤。还没开始实现。

## 现状（pi 1.10.0）

### pi 怎么拼 `<rules>`

`core/system-prompt.js` 的 `buildRules(selectedTools, toolGuidelines, promptGuidelines)` 按下面的顺序拼接，相同的文本只出现一次：

1. 条件规则：有 bash（或 PowerShell）、且 grep / find / ls 都没开时，加 "Use bash for file operations like ls, rg, find"（PowerShell 和两者都有时用对应的变体）。
2. 每个已声明工具的 `toolGuidelines[name]`，来自工具定义的 `promptGuidelines`。被 `hiddenDeclarations` 隐藏的工具不输出。
3. 全局 `promptGuidelines`。
4. 写死的两条："Be concise in your responses"、"Show file paths clearly when working with files"。Argon 启用预设时，这两条改由预设的“通用规则”槽位提供（默认相同，可改写或清空），见 D46 2026-12-12 修订。

`before_agent_start` 的所有 handler 都跑完以后，pi 才根据 `systemPromptOptions` 渲染（`runner.js` 的 `emitBeforeAgentStart`）。所以 handler 里改 `toolGuidelines` / `promptGuidelines` / `sections.rules` 都会生效；返回 `systemPrompt` 则会设置 `forceSystemPrompt`，替换整个提示词。

### 目前的规则来源

| 来源                                                      | 位置                      | 进 `<rules>` 还是独立 section                           |
| --------------------------------------------------------- | ------------------------- | ------------------------------------------------------- |
| pi read / edit / write / bash                             | pi 内置工具定义           | `<rules>`                                               |
| ask、update_plan、apply_patch、web_run、subagent、browser | 各自的 `promptGuidelines` | `<rules>`                                               |
| `file_links`                                              | `file-link-prompt.ts`     | 独立 section，只在主会话                                |
| `read_line_numbers`                                       | `read-enhance.ts`         | 独立 section；扩展默认关闭                              |
| `plan_mode`                                               | `plan-mode.ts`            | 独立 section；属于模式说明，不归 rules 管               |
| 预设提示词槽                                              | `preset-extension.ts`     | `customPrompt` / `append` / `rules` 末尾 / 指定 section |

Codex VM / PTC 模式下，被折叠工具的规则不进 `<rules>`，而是写进 exec / run_code 的描述：dialect 用 `collectToolContracts` 从 `pi.getAllTools()` 和 `loadout.getPromptGuidelines` 读取。此时 `<rules>` 里通常只剩“通用规则”槽位的内容（默认是 pi 写死的两条）。

### 写规则的原则

`<rules>` 只放行为策略：什么时候用、要不要用、和别的工具怎么配合。参数格式、ref 语法、返回值这类用法写在工具 description 或参数 schema 里。2026-12-09 已经按这个原则精简了 ask 和 browser（`87a292b`）。

## 协议草案

都是新增的可选字段，不升 `PROTOCOL_VERSION`。

```ts
/** 内置规则 id。开放字符串，新版 backend 可以加 */
type BuiltinRuleId = "concise" | "file-paths" | "bash-file-ops" | "file-links" | (string & {});

interface AgentPresetRules {
	/** 按工具名覆盖：数组表示替换该工具的规则，[] 表示删除。没写的工具沿用默认 */
	tools?: Record<string, string[]>;
	/** 内置规则开关；没写的表示开启 */
	builtin?: Record<BuiltinRuleId, boolean>;
	/** 追加的全局规则，排在工具规则之后、写死的规则之前 */
	add?: string[];
}

interface AgentPresetPrompt {
	slots?: Record<string, string>;
	rules?: AgentPresetRules; // 新增
}

/** 一条实际生效的规则，供 UI 展示（presets.get 返回，只读） */
interface EffectiveRule {
	/** "builtin:concise"、"tool:browser" 等 */
	key: string;
	source: "pi" | "argon" | "tool" | "user";
	tool?: string;
	/** 默认文本；用户追加的规则没有 */
	defaultText?: string[];
	/** 当前生效的文本；关闭或删除时为 [] */
	text: string[];
	modified: boolean;
}
```

`AgentConfigInfo`（`presets.get` 的返回值）加 `effectiveRules?: EffectiveRule[]`，按当前会话的已启用工具计算。没有会话时按配置推算。

内置规则 id 对应关系：

| id              | 内容                                                     | 来源                         |
| --------------- | -------------------------------------------------------- | ---------------------------- |
| `concise`       | Be concise in your responses                             | pi 写死                      |
| `file-paths`    | Show file paths clearly when working with files          | pi 写死                      |
| `bash-file-ops` | Use bash for file operations like ls, rg, find（及变体） | pi 条件规则                  |
| `file-links`    | 文件链接格式（`FILE_LINK_PROMPT`）                       | Argon，仍以独立 section 输出 |

## 后端设计

### 解析器 `prompt-rules.ts`

```ts
resolveRules(input: {
	activeTools: string[];                         // 已声明（选中且未隐藏）的工具
	defaults: Record<string, readonly string[]>;   // 工具定义里的 promptGuidelines
	rules: AgentPresetRules | undefined;
	subagent: boolean;
}): {
	toolGuidelines: Record<string, string[]>;      // 已解析、只含 activeTools
	global: string[];                              // add
	builtin: (id: BuiltinRuleId) => boolean;
}
```

- 覆盖了一个当前没启用的工具，不报错，也不输出。
- 子会话（`subagent: true`）时，`file-links` 一律视为关闭。
- 同一份解析结果还用来生成 `EffectiveRule[]`。

### 三个调用点

1. **`preset-extension`**（`before_agent_start`）：
   - 只在预设系统开启、并且 `rules` 有内容时才接管。这样没改过 rules 的用户，提示词和现在完全一样。
   - 接管时把解析结果写回 `systemPromptOptions.toolGuidelines` / `promptGuidelines`，再用 `buildRulesSection` 生成 `sections.rules`。
   - `buildRulesSection` 增加参数，按 `builtin` 开关决定是否输出 `bash-file-ops`、`concise`、`file-paths`。全部开启时，输出必须和 pi 逐字一致（对拍测试继续守着）。
   - 已有的 `customPrompt` 槽也走同一条路径。
2. **VM dialect**（`codex-vm.ts`、`ptc.ts`、`sdk-declarations.ts` 的 `collectToolContracts`）：工具规则改为从解析器取，不再直接读 `pi.getAllTools()` / `loadout.getPromptGuidelines`。拿到 `AgentConfig` 的方式和 `preset-extension` 一样，由 `managed-session` 注入一个 getter。

`file-link-prompt.ts` 读取 `builtin["file-links"]`，为 false 时不注入。

### 校验

`settings` / 配置保存时做校验：`tools` 的值必须是字符串数组，`builtin` 的值必须是布尔，`add` 必须是字符串数组。逐条 trim，去掉空串。单条长度和总条数设上限（比如单条 2000 字符、总共 100 条），防止配置文件把提示词撑爆。

## UI 设计

设置 → 预设 → 提示词 标签页，新增一个"规则"区：

- **通用**：`concise`、`file-paths`、`bash-file-ops` 三个开关，加上"追加规则"列表（增、删、改）。
- **工具**：按 `effectiveRules` 列出已启用工具的规则。默认文本可以编辑或删除；改过的标"已修改"，有"恢复默认"。pi 内置工具的条目下提示"修改可能影响模型表现"。
- **Argon**：`file-links` 开关。

界面文字走 i18n（`en.ts` / `zh-CN.ts`）；规则正文是给模型的，保留英文原文。

## 实施步骤

1. **后端（Codex）**：协议字段、`prompt-rules.ts`、三个调用点、`file-links` 开关、配置校验、`effectiveRules`。测试要覆盖：
   - 没有 rules 时提示词不变；
   - 普通模式和两个 VM 模式看到的工具规则一致；
   - 子会话不带 `file-links`；
   - `{{rules}}` 渲染正确；
   - 内置开关全开时和 pi 对拍一致。
2. **UI（Claude）**：规则编辑区。
3. **可选**：内置预设模板带默认 rules（比如 `deepseek` 关掉 `concise`），同时提高该模板的 `presetVersion`。
