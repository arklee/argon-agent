# Oh My Pi（OMP）模型智能性与防呆机制调研

> 调研源码：`~/Code/oh-my-pi`；对照版本：Argon（基于 `@earendil-works/pi-coding-agent` 1.8.0）。
> 本文聚焦**提升模型改代码智能性、抑制 `bash` 滥用与按模型定制**，不涉及 OMP 的重型独有特性。

## 1. 背景与问题

在默认 Pi 提示词与工具配置下，部分模型（尤其是 DeepSeek）会严重依赖 `bash`，用 `cat` / `head` / `sed` / `echo >` 代替专用的 `read` / `edit` / `write` 工具。调研发现原因有两层：

1. **Pi 默认提示词对 `bash` 约束偏弱**
   - `read` 工具的 `promptGuidelines` 仅有一句 `"Use read to examine files instead of cat or sed."`，`edit` 的 `promptGuidelines` 未禁止 `sed -i` / `python` 改文件。
   - 默认工具集仅启用 `read / bash / edit / write`（未开启 `grep / find / ls`）时，Pi 的 `buildRules()` 会主动注入 `"Use bash for file operations like ls, rg, find"`，客观上强化了模型的 `bash` 惯性。
   - Pi 没有运行时 shell 命令拦截；只要 `cat`/`sed` 成功一次，上下文正反馈就会诱导模型全程走 `bash`。
2. **Argon 原有系统提示词管线的两个 Bug（本次已修复）**
   - **`customPrompt` 吞掉 `tools` 与 `rules`**：`preset-extension.ts` 将模板的 `preamble` 槽位写入 `event.systemPromptOptions.customPrompt`。而 Pi 的 `buildSystemPromptSections()` 一旦发现 `customPrompt` 非空就会跳过默认分支，导致 `<tools>` 摘要与 `<rules>`（含所有工具的 `promptGuidelines`）全部丢失。修复方式：在 `preset-extension.ts` 设置 `customPrompt` 时，同步把 `tools` 和 `rules` 补写到 `event.systemPromptOptions.sections`（若尚未被显式覆写）。
   - **`forceSystemPrompt` 锁死结构化提示词**：`file-link-prompt.ts` 与 `plan-mode.ts` 原先在 `before_agent_start` 返回 `{ systemPrompt }`，导致 Pi 设置 `forceSystemPrompt`，后续扩展对 `systemPromptOptions` 的修改、section 级增量 diff（`diffSystemPromptSections`）以及工具列表同步全部失效。修复方式：改为写入 `event.systemPromptOptions.sections.file_links` 与 `sections.plan_mode`；若提示词已被锁定（如预设的 `prompt.force`），则退回拼接到锁定文本之后，避免说明丢失。`buildToolsSection` / `buildRulesSection` 照抄 pi 未导出的默认分支，由对拍测试守住。

---

## 2. OMP 防止模型滥用 `bash` 的机制

OMP 采用**“强提示词约束 + 运行时硬拦截”**双重防线：

### 2.1 Bash 意图拦截器（`coding-agent/src/tools/tool-interceptor.ts` + `exec/settings.ts`）

在 `bash` 工具执行前对命令进行分词与段解析（跳过管道下游，例如 `git diff | head` 不拦截），命中以下模式直接拒绝执行并返回纠偏报错：

| 拦截模式                                                | 重定向目标工具      | 说明                                       |
| ------------------------------------------------------- | ------------------- | ------------------------------------------ |
| `cat` / `head` / `tail` / `less` / `more`（非写重定向） | `read`              | 提醒 `read` 提供更好上下文且支持二进制文件 |
| `grep` / `rg` / `ripgrep` / `ag` / `ack`                | `grep`              | 提醒 `grep` 遵守 `.gitignore` 且输出结构化 |
| `find` / `fd` / `locate`（带 `-name`/`-type` 等）       | `glob`              | 提醒 `glob` 更快且遵守 `.gitignore`        |
| `sed -i` / `perl -i` / `awk -i inplace`                 | `edit`              | 提醒 `edit` 支持 diff 预览与模糊匹配       |
| `echo` / `printf` / `cat <<` 重定向写文件               | `write`             | 提醒 `write` 覆盖整文件，追加应使用 `edit` |
| `nohup` / 尾随 `&` / `dev` server / `--watch`           | `bash`（带 `name`） | 引导使用托管后台进程而非野后台进程         |

### 2.2 System Prompt 强约束（`prompts/system/system-prompt.md`）

- 使用 `<critical>` 标签显式强约束：`Content-addressed file edits: MUST use edit; NEVER sed/perl/python for them.`（仅允许跨文件机械批量替换或编码转换使用脚本）。
- 明确禁止探索性 `ls` / `find` / `cat` / `git log`，要求直接读已知文件或并行搜符号。

---

## 3. OMP 的按模型定制策略（重点：DeepSeek）

### 3.0 按模型身份而非接口地址识别兼容性（对国产模型影响最大）

- **OMP**：`packages/catalog/src/compat/rules/classes/*.kdl` 为每个模型系列（deepseek、qwen、glm、kimi、minimax、mimo、stepfun 等）声明兼容规则，从模型 id 推出系列和版本，**无论经哪个服务商转发都生效**。规则涵盖：开启思考的格式（`thinking-format`）、推理强度映射（`reasoning-effort-map` / `thinking-efforts`）、是否支持 developer 角色、思考内容能否跨服务商回放（`portable-reasoning`，见 `reasoning-carry.ts`）、是否开启思考死循环检测（`thinking-loop-guard`）等。
- **pi 1.8**：`pi-ai` 的 `openai-completions.js` 只按 `provider` 名或 baseUrl 是否含 `deepseek.com`、`api.moonshot.`、`bigmodel.cn` 等识别。经硅基流动、百炼、自建 vLLM 或其他中转使用 DeepSeek / Kimi / GLM 时会被当作普通 OpenAI 接口：`thinkingFormat` 退回 `"openai"`，可能发错开启思考的参数；DeepSeek 要求的助手消息 `reasoning_content` 字段不会补上；`max_tokens` 字段也可能选错。这会直接影响多轮工具调用质量，且比提示词问题更隐蔽。
- **Argon 可行做法**：按模型 id 推断 pi-ai 的 `compat`（`thinkingFormat`、`requiresReasoningContentOnAssistantMessages`、`maxTokensField` 等），在 `models-config.ts` 生成模型配置时填入（SDK 参数，无需补丁）。落地前先用请求检查器确认常用国产模型经中转时实际发出的请求体。

OMP 在 `packages/catalog/src/compat/` 中维护了模型分类与兼容规则，并在多个环节对模型做差异化处理：

1. **按模型选择编辑模式（`utils/edit-mode.ts`）**
   - OMP 默认编辑模式为自研的 `hashline`（`read` 输出带短内容哈希锚点，编辑时用 `PUT N.=M:` / `CUT` 按行号+哈希定位）。
   - 但对 **`deepseek`、`kimi`、`mimo`、`minimax`、`stepfun`、`codex-spark`**，以及特定版本的 `glm`（`flash` `5.3.0`）和 `qwen`（`3.8.0`），在未显式强制时**自动回退到传统 `replace`（搜索替换）**，避免模型因不适应复杂 patch 语法而频繁失败或退回 `bash`。
2. **按模型决定工具描述位置（`config/inline-tool-descriptors-mode.ts`）**
   - `auto` 模式下仅对 **Gemini** 将完整工具描述内联进 system prompt 并精简 tool schema；其他模型保持在标准 tool schema 中。
3. **DeepSeek 专属协议与流式自愈（`classes/deepseek.kdl`、`dialect/deepseek.ts`、`dsml-leak.ts`）**
   - **DSML / 模板 token 泄漏自愈**：DeepSeek 在部分中转或自托管端会把 `<｜DSML｜invoke>` 或 `<｜tool▁call▁begin｜>` 吐进正文。OMP 在 `StreamMarkupHealing` 中将完整泄漏块流式还原为标准 tool call，残缺块则从历史消息中剥离，防止污染上下文后模型持续模仿文本调工具。
   - **特殊 token 中和**：对输入中的 `<｜…｜>` 控制符做中和（`neutralize-deepseek-special-tokens`），防止服务端 tokenizer 报错。
   - **思考死循环守卫（`packages/ai/src/utils/thinking-loop.ts`）**：针对 **DeepSeek、Gemini、Grok** 开启 `semantic` 级别检测（Claude 关闭），识别重复词三元组与无实质进展的套话循环，命中后截断并提示立即调用工具。
   - **接口能力标记**：标注 `supports-developer-role: false`、`requires-reasoning-content-for-tool-calls: true`。

---

## 4. OMP 提升改代码成功率的通用工程手段

1. **编辑容错与防呆（`edit/`）**
   - **模糊匹配**：`edit.fuzzyMatch` 默认开启（阈值 `0.95`），容忍空白与缩进微小差异，降低连续失败逼模型切回 `sed` 的概率。
   - **Seen-Line Guard**：默认拒绝编辑从未在先前 `read`/`grep` 中完整展示过的行。
   - **Inline Edit Recovery**：模型将编辑载荷以纯文本输出时，自动恢复为 `edit` 工具调用。
   - **AST 语法回归检测与 Auto-Repair（`edit/auto-repair.ts`）**：编辑后若 tree-sitter 解析失败，定位最小破坏区间并交给小模型修复。
2. **编辑后即时 LSP 诊断（`edit/index.ts` `writethrough`）**
   - `edit` / `write` 落盘后通过 LSP 返回当前文件的类型/语法错误，让模型在当轮立即发现并修复问题，减少额外运行检查命令的轮次。
3. **运行时异常恢复（`session/turn-recovery.ts`）**
   - **工具死循环重定向（`tool-call-loop-redirect.md`）**：连续重复同类工具调用时注入 `<system-interrupt>` 强制换策略。
   - **畸形函数调用重试（`malformed-function-call-retry.md`）**：模型把工具调用写成文本或代码块时提示改用原生 function calling 重发。
   - **意外停止续跑（`unexpected-stop-retry.md`）**：模型声明将要调用工具却直接结束回合时自动轻推继续。
4. **读文件上下文去重（`tools/read-supersede.ts`）**
   - 完整读取某文件后，裁掉历史中更早的同文件分段读取结果，减少陈旧片段对模型注意力的干扰。

---

## 5. Argon 吸收建议与优先级

结合 Argon 边界原则（`inline extension > SDK 参数 > patch-package > fork`）：

- **P0（低成本、高收益，优先落地）**
  - **按模型 id 补全 pi-ai `compat`**（见 3.0）：先用请求检查器验证中转场景下的请求体，再在 `models-config.ts` 填入推断结果。优先于 bash 拦截器。
  - **修复系统提示词管线**（已完成）：`preset-extension.ts` 保留 `tools`/`rules`，`file-link-prompt.ts` 与 `plan-mode.ts` 改用 `sections`。
  - **新增 `argon-bash-interceptor` inline extension**：基于 `tool_call` 拦截 `cat/head/tail/sed -i/perl -i/echo >`（放行管道下游），返回明确的工具替代提示；可作为 preset 开关，对 DeepSeek 等模型默认开启。
  - **利用 `PresetStore.matchForModel` 提供 DeepSeek 推荐预设**：结合 `classic` 模式、`edit` 工具、强约束提示词与 bash 拦截，改善开箱体验。
- **P1（进一步提升改代码稳定性）**
  - **轻量运行时纠偏 inline extension**：检测连续重复失败的 `tool_call` 循环并注入换策略提示；处理“说了要做但未调工具就结束”的续跑。
  - **增强 `edit` 容错**：在合适层引入高阈值空白模糊匹配与“未读先改”提示。
- **P2（按需评估，成本较高）**
  - **编辑后 LSP 诊断**：需引入 language server 生命周期管理。
  - **`hashline` 编辑模式**：OMP 本身已对 DeepSeek 回退到 `replace`，若核心痛点在 DeepSeek 暂无需优先引入。
  - **DSML 流式自愈与思考死循环检测**：更适合沉淀在 `@earendil-works/pi-ai` 层，视上游演进或中转兼容性按需考虑。
