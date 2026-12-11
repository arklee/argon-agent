# D46. 系统提示词的 rules 可由预设和用户修改

**状态**：2026-12-09 决定，未实施。扩充 [D29](D29-user-presets.md)、[D44](D44-single-config-presets.md) 的提示词部分。设计细节见 [prompt-rules.md](../prompt-rules.md)。

**背景**：

pi 系统提示词里的 `<rules>` 由 `buildRules` 拼出来：一条条件规则（有 bash 而没有 grep/find/ls 时，提示用 bash 做文件操作），加上每个已启用工具的 `promptGuidelines`、全局 `promptGuidelines`，最后是写死的两条（"Be concise in your responses"、"Show file paths clearly when working with files"）。规则没有 ID，pi 也没有专门修改 rules 的 API。扩展能用的入口只有三个：`before_agent_start` 里修改 `systemPromptOptions.toolGuidelines` / `promptGuidelines`，用 `sections.rules` 整段接管，或者返回 `systemPrompt` 替换整个提示词。

现状的问题：写死的两条可能和预设自己的风格提示冲突，但删不掉；工具规则只能改源码；Argon 自己加的规则（`file_links`）用户也关不掉。Codex VM / PTC 模式下，被折叠工具的规则写在 exec / run_code 的描述里，读的是工具定义，不经过 `before_agent_start`。只在钩子里改，VM 模式不会跟着变。

**决定**：

1. **预设和用户共用一套机制。** D44 之后只有一份全局 `AgentConfig`，内置预设是模板。`AgentPresetPrompt` 加一个可选字段 `rules`：模板里写的是默认值，用户在自己的配置里覆盖。不另做"预设规则"和"用户规则"两套。
2. **按 key 定位，只存修改过的部分。** 按工具名覆盖该工具的规则（`[]` 表示删除）；内置规则用稳定 id 开关（`concise`、`file-paths`、`bash-file-ops`、`file-links`）；另有追加的全局规则。不按原文匹配，因为 pi 一升级改了措辞，原文匹配就会悄悄失效。没改过的条目继续跟随 pi 和 Argon 的默认文本。
3. **Argon 接管 `<rules>` 的渲染。** 预设系统开启、并且配置了 `rules` 时，`preset-extension` 用已有的 `buildRulesSection`（pi 默认分支的照抄，有对拍测试守着）生成 `sections.rules`。这是在 inline extension 层面删掉写死规则的唯一办法，符合 D7 的优先级，不需要打补丁。没配置 `rules` 或 `presetsEnabled: false` 时不接管，提示词和现在一样。
4. **一个解析器，两处共用。** 普通模式的 `<rules>` 和两个 VM dialect 的工具描述都从同一个解析结果取规则（原有的 `prompt.force` 已在 2026-12-12 删除，见 D29 修订）。这样各模式看到的规则一致。
5. **范围**：
   - 只做全局一层，不做项目级覆盖（`.argon/`）。以后要加的话，按 key 逐层覆盖，结构不用改。
   - 子代理继承工具规则和追加的全局规则，不继承只对主会话有意义的 `file-links`。
   - pi 内置工具（read / edit / write / bash）的规则也可以改。UI 上提示：改了可能影响模型表现。

**理由**：

- 按 key 存稀疏覆盖，用户改动的范围最小，升级 pi 时不会大面积失效，"恢复默认"也很直接。
- 只接管 `sections.rules`，preamble、tools、docs 这些段落仍然由 pi 生成，接管面最小。
- 规则的来源只有一个，避免出现"普通模式改了、VM 模式没变"这类不一致。

**考虑过的方案**：

- **按原文匹配来删改规则**：实现简单，但依赖 pi 和工具的措辞。一次升级就可能静默失效，放弃。
- **只在钩子里改 `toolGuidelines` / `promptGuidelines`，不接管 `sections.rules`**：删不掉写死的两条，VM 模式也不生效，放弃。
- **给 pi 打补丁，加 rules API**：违反 D7，放弃。扩展已经能做到的事，不改 pi。
- **让用户直接编辑整段 `<rules>` 文本**：最灵活，但会把工具规则固定成旧文本，工具启用或停用后内容也对不上。（整段替换的 `prompt.force` 已删除，见 D29 修订。）

**重新评估的时机**：pi 提供正式的 rules API 或规则 ID 时；或者 pi 调整了 `buildRules` 的结构，对拍测试失败时。

**修订（2026-12-12）：pi 写死的两条改由“通用规则”槽位管理。** 内置模式的提示词槽位新增 `rules`（目标 `"rules"`），排在“系统提示词”和“附加指令”之间。槽位内容每行一条规则，默认就是 pi 写死的两条，渲染在 `<rules>` 末尾、各工具规则之后，位置和措辞与 pi 原样一致。槽位不设置时跟随默认；改写后用用户的文本；清空时存空字符串，表示一条都不加。这样第 2 条里的 `concise`、`file-paths` 两个开关和“追加的全局规则”（`add`）由这个槽位代替，不再单独实现。原因：用户直接看到并编辑原文比开关更直观，也能顺手加自己的全局规则。代价是用户改写过的文本固定下来，不再跟随 pi 的措辞，这正是用户想要的；没改过的继续跟随默认（Argon 照抄的常量，由对拍测试守住）。顺带修正了槽位语义：没设置的槽位一律回退到 `defaultText`。之前后端遇到没设置的槽位直接跳过，前端又会把等于默认值的文本当成没设置而不保存，结果在编辑器里保存“标准”预设会丢掉 Argon 的开场白。第 2 条剩下的部分（按工具覆盖规则、`bash-file-ops`、`file-links` 开关）以及第 4 条的共用解析器仍未实施。
