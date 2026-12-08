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
- **Argon 可行做法**：按模型 id 推断 pi-ai 的 `compat`（`thinkingFormat`、`requiresReasoningContentOnAssistantMessages`、`maxTokensField` 等），在 `models-config.ts` 生成模型配置时填入（SDK 参数，无需补丁）。`magpie` 插件经 `MagpieHost` 调用 `runtime.registerNativeProvider` 注册，不经过 `models.json`，因此需将 `inferModelCompat` 抽成公共函数，在 `magpie-host.ts` 注册原生 provider 时对 `api === "openai-completions"` 且未显式声明 `compat` 的模型同步补全。落地前先用请求检查器确认常用国产模型经中转时实际发出的请求体。
- **排期**：P0 中的 `compat` 推断与预设推荐暂缓，待后续预设重构时一并落地。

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
4. **其他模型的专属调整（`packages/catalog/src/compat/rules/classes/*.kdl`）**
   - **Qwen**：`thinking-format "qwen"`、`supports-developer-role: false`（部分平台）、部分纯文本版本 `strip-image-input: true`、特定版本（如 `qwen 3.8.0`）编辑模式回退 `replace`。
   - **GLM**：`supports-developer-role: false`（部分平台）、GLM 5+ 流空闲超时加长（600s）、GLM 5.2+ Z.AI 方言（`zai-reasoning-effort-dialect`）与输出上限钳制、特定版本（`flash 5.3.0`）编辑模式回退 `replace`。
   - **Kimi**：`supports-developer-role: false`、流式内容可能回改（`stream-revision: possible`）、K2.6/K2.7/K3 流空闲超时加长（300s）、编辑模式回退 `replace`。
   - **MiniMax**：`supports-developer-role: false`、推理增量可能为累积式（`reasoning-deltas-may-be-cumulative: true`）、M2 强制推理、M2/M3/M4 走 Anthropic Messages 时用 `anthropic-adaptive`、开启 `thinking-loop-guard: semantic`、编辑模式回退 `replace`。
   - **MiMo**：`thinking-format "zai"`、编辑模式回退 `replace`。
   - **Gemini**：`inline-tool-descriptors`（`auto` 模式下仅对 Gemini 将工具描述内联到 system prompt）、开启 `thinking-loop-guard: semantic`。
   - **Grok（xAI）**：开启 `thinking-loop-guard: semantic`。
   - **Claude（Anthropic）**：显式关闭 `thinking-loop-guard: off`。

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

结合 Argon 边界原则（`inline extension > SDK 参数 > patch-package > fork`），将吸收项拆分为两层：

### 第一层：提示词 + 扩展层（当前优先落地）

采用内置扩展（`builtin:<name>`，全局可开关）+ 预设开关配合，零 patch，升级 pi 零冲突：

以下六个扩展连同 `builtin:plan-mode` **默认关闭**（`builtin-extensions.ts` 的 `DEFAULT_DISABLED_BUILTINS`，扩展策略里没有条目时生效），用户在设置 → 扩展里手动开启。会拦截或改写参数的 bash-interceptor、edit-guard、read-enhance、edit-fuzzy 排在权限审批之前（`createPreApprovalExtensions`），用户批准的就是实际执行的参数。

- **`builtin:bash-interceptor`**（已落地）：基于 `tool_call` 拦截 `cat/head/tail/less/more`、`grep/rg`、`find/fd`、`sed -i/perl -i/awk -i inplace`、`echo/printf/cat <<` 重定向写文件等，管道两端的读/搜/查找都放行（如 `git diff | head`、`cat a.json | jq`），跳过 heredoc 正文，`find -delete/-exec` 等工具做不到的用法放行，命令带 `# argon:allow-bash` 注释时不拦；按当前会话可用工具动态过滤。
- **轻量运行时纠偏（`builtin:turn-recovery`）**（已落地）：两层检测：同一调用（按路径，或 bash 的命令文本）在一轮内连续失败 3 次时，在工具结果末尾追加提示；跨轮次的循环检测移植自 OMP 的 `ToolCallLoopGuard`（`tool-call-loop-guard.ts`），连续 5 轮调用指纹相同（规整时抹掉数字，路径与 offset/cursor 等翻页参数保留原样；仅数字不同时还要求助手文字也相同），或连续几轮都在调不存在的工具时，以隐藏的 custom message 用 steer 方式注入下一轮。
- **读文件上下文去重（`builtin:read-supersede`）**（已落地）：通过 `context` 事件裁掉已被完整读取或同范围读取覆盖的旧 `read` 结果。参照 OMP 做了缓存感知：只有该结果之后的消息不超过约 8000 token，或距上一条助手消息超过 90 分钟（缓存已冷）时才裁；裁过的保持裁掉，并写进会话条目 `argon.read_supersede`，会话恢复和切分支后照样还原，保持缓存前缀稳定。
- **`edit` 未读先改防护（`builtin:edit-guard`）**（已落地）：记录已读/已写（含 apply_patch）的文件，按 pi 的规则解析路径，拦截未读先改；会话恢复或切分支时从历史重建记录。
- **`edit` 缩进模糊对齐（`builtin:edit-fuzzy`）**（已落地）：当 `oldText` 因缩进/空格差异未精确命中时，基于去首尾空白的唯一行匹配自动重对齐，按两边的缩进单位换算 `newText` 每行的缩进层级；相对缩进对不上时放弃改写。
- **`read` 行号增强（`builtin:read-enhance`）**（已落地）：为 `read` 输出自动加上 `行号| ` 前缀，保留 pi 的截断/续读提示和图片结果；系统提示说明前缀不属于文件，`edit` 时若 oldText 带前缀且原样找不到则自动剥掉。
- **按模型强约束提示词与推荐预设**：待后续预设重构时一并接入（利用 `PresetStore.matchForModel` 提供 DeepSeek 等推荐预设）。

### 第二层：`pi-ai` / 服务商协议层（暂缓，按需维护）

- **按模型 id 补全 `compat`**：不打 patch，走 SDK 参数（`models-config.ts` + `magpie-host.ts` 共享 `inferModelCompat`），待预设重构时一并评估；落地前先用请求检查器验证中转场景下的请求体。
- **流式事件后处理**（如思考死循环截断）：优先包装 `ApiProvider`，不打 patch。
- **必须改 `pi-ai` 内部解析的**（如 DSML 泄漏还原、MiniMax 累积式 reasoning delta）：不提前迁移、不追求与 OMP 完全一致；真实高频踩坑时，将核心逻辑放在 Argon 仓库或 `packages/backend/vendor/`，配合 2–3 行薄 patch 接入，待上游支持后删除。
- **编辑后即时 LSP 诊断 & `hashline`**：成本高或对国产模型收益有限，暂不引入。
