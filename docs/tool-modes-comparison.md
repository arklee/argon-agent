# 工具模式对比计划

**状态**：已完成 Codex 预设核心编码路径的源码对照，见 [Codex 预设工具对齐方案](codex-tools.md)（首版已接入）。其他模式的完整对比和真实模型实验尚未完成。

**目的**：Argon 定位为通用 agent，同时对 GPT 单独优化。在实现新预设之前，先系统对比 pi 现有模式和 一个第三方 Codex 风格扩展（下称 CX）的模式，弄清各自的提示词设计、工具框架、引擎实现，以及对模型行为的影响。不照搬实现，只借鉴做法。

## 对比对象

| 对象                         | 说明                                                                               | 主要资料                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| pi 传统模式                  | read / bash / edit / write 等分开的工具                                            | pi `dist/core/system-prompt.js`、各内置工具定义                                    |
| pi codemode（`on` / `only`） | 一个 `codemode` 工具，QuickJS 里写 JS 调用其他工具                                 | pi `docs/codemode.md`、`docs/settings.md`                                          |
| CX Structured                | `exec_command`、`write_stdin`、`apply_patch`、`view_image` 直接作为顶层工具        | CX `src/tools/exec`、`src/tools/apply-patch`、`src/adapter/activation/tool-set.ts` |
| CX Code                      | `exec` + `wait`，每个 cell 是全新 JS 环境，运行时为 openai/codex 的 code-mode host | CX `src/tools/code-mode`                                                           |
| CX VM Code                   | `exec` + `wait`，会话内保留绑定，有内存上限                                        | CX `src/tools/vm-mode`                                                             |
| CX TS Notebook               | `exec` + `wait` + `notebook`，持久 TS 笔记本，执行前 tsrs 类型检查                 | CX `src/tools/ts-mode`                                                             |
| Codex 官方 CLI               | 行为基准，不接入                                                                   | openai/codex 仓库                                                                  |

CX 源码可以看本机 pi 安装的扩展目录（`~/.pi/agent/npm/node_modules/`）。

## Argon 当前的状态选项

Codex VM 与 PTC 共用内置 Node Worker 引擎，均可在配置编辑器中选择 VM 状态：

- **保留状态**（默认，`vmStateMode: "persistent"` 或省略）：会话内使用 `scoped-repl`，顶层变量和辅助函数可跨调用复用；不保存到磁盘。
- **每次调用全新环境**（`vmStateMode: "per-call"`）：参考 DSH `per-call` 的生命周期，每个新的 `exec` / `run_code` 使用全新 Worker 与 JS 上下文；变量、`globalThis`、`store/load`、内建原型修改不跨调用保留。不引入 CX Code 的外置 host，也不照搬其 API。

Codex 的 `wait` 继续等待同一个 cell，不创建新环境。PTC 仍使用 `inspect()` 显式输出且禁止顶层 `return`；Codex 仍沿用原有输出、返回值与 MCP 发现协议。切换工具模式或状态选项会清除旧 VM 内存，不会回滚文件修改、shell 或其他工具的外部效果。一次性环境增加了每次 Worker 启动的开销，但避免历史 JS 状态污染；它不是新的安全沙箱。

## 对比维度

### A. 提示词设计

- 系统提示结构与按模型家族的差异：pi 默认提示、CX Heavy system prompt overwrite 开 / 关（`src/prompt/`、`src/adapter/prompt/`）、Codex 官方 prompt
- 工具描述与使用指引的写法，各模式给模型的"怎么用工具"说明
- 工具声明如何进入提示：顶层 schema、codemode 描述内联（pi 有 3000 token 预算，`codemode.inlineBudget`）、deferred 暴露、按需 help 调用
- 提示稳定性与缓存：MCP 连接中、切换模式、工具增减时前缀是否变化

### B. 工具框架

- 调用形式：JSON 函数、grammar freeform（`constrainedSampling`）、原始 JS / TS 源码
- 嵌套调用语义：返回值形状、错误如何抛出、`Promise.allSettled`、取消、超时后的行为
- 工具发现：`searchTools` / `describeTool` / `describeNamespace` / `ALL_TOOLS`、CX 的 help 调用
- 结果形态：截断策略、完整输出落盘、图片、结构化结果（如 bash 的 `output` / `exit_code`）
- 状态：`store` / `load`、跨 cell 保留绑定、checkpoint；会话分支、恢复、压缩后的表现
- shell 会话：前台 / 后台 / 交互式，后台完成通知（CX 的唤醒机制）
- MCP 和其他扩展工具的暴露方式

### C. 引擎实现

- 运行时：QuickJS（pi）、codex code-mode host（下载）、Node worker / Bun 子进程（VM Code）、tsrs（TS Notebook）
- 隔离强度、内存与超时上限、取消方式、并发
- 首次启动成本：下载内容、体积、离线可用性
- 平台支持：macOS / Linux / Windows，Node 与 Bun 的差异

### D. 对 LLM 行为的影响

- 每个任务的轮数、工具调用次数
- 输入 token（schema、描述）、输出 token（脚本、结果）、缓存命中率
- 编辑正确率、出错后的自我恢复
- 并行程度；是否把简单的事也写成脚本（过度脚本化）
- 模型家族差异：GPT（Luna / Sol）、Claude、一个开源模型

### E. 接入 Argon 的成本

- 审批：按 [D48](decisions/D48-codemode-sandbox-permissions.md) 对每次嵌套调用独立执行权限检查，不能随入口工具一并放行
- 沙箱覆盖：CX 的 `exec_command` / `apply_patch` 是独立 Rust 程序，不经过 `argon-sandbox`（只替换了 pi 的 bash），需要单独处理（D15）
- 显示：`script` 卡片与子调用、多文件 diff、shell 退出码
- 协议与 reducer 是否要改；远程 backend 下是否可用（D4）
- 与上下文压缩的相互影响

## 步骤

1. **读源码整理 A–C**：每个对象一列，填对比表；摘录关键提示词原文（注明出处和许可）。
2. **准备任务集**（8–10 个，固定仓库和起始状态）：
   - 多文件重构
   - 大仓库中搜索并汇总
   - 跑测试、定位并修复失败
   - 启动长时间运行的进程（dev server）并与之交互
   - 调用 MCP 工具
   - 读取 / 处理图片
   - 产生大量输出的命令（日志、构建）
   - 需要多步依赖调用的数据处理
3. **跑实验测 D**：用 `ARGON_SMOKE_MODEL=provider/id` 或 pi 会话文件记录；指标为轮数、调用数、token、缓存命中、成功率、耗时。CX 仓库有 `bench:code-modes`（`scripts/bench-code-modes.ts`），可参考或复用。
4. **评估 E**，形成结论：写回本文件，更新 decisions D13，决定 Argon 要实现哪些预设、默认用哪个、是否按模型家族切换。

## 已知的相关结论（来自前期调研）

- `apply_patch` 不需要接管 provider：pi 1.6.1 的工具定义支持 `constrainedSampling: { type: "grammar", variants: { openai_lark } }`，GPT 能拿到原生 grammar 工具。实现上倾向 TS 版本，不引入 Rust 程序：解析和匹配参考 opencode 的 `packages/util/src/patch.ts`（MIT，约 380 行），流程参考 opencode 的 `packages/core/src/tool/plugin/patch.ts`（先在内存里校验全部文件并算出多文件 diff，一次审批后再写盘，校验失败不写任何文件）；按模型切换 edit/write 与 apply_patch 的规则参考 opencode 的 `tool/model-policy.ts`。[pi-apply-patch](https://github.com/code-yeongyu/pi-apply-patch)（MIT）可作为 pi 扩展写法的参考。写路径要走与 edit/write 相同的沙箱检查。
- 上下文压缩候选：[@narumitw/pi-codex-compact](https://www.npmjs.com/package/@narumitw/pi-codex-compact)，只用 pi 公开扩展接口，不替换 provider。其 `docs/codex-compaction-mechanism.md` 可作为研究资料。
- pi 已有图片模型接口（`ctx.modelRegistry.generateImages()`、codemode 的 `models.generateImages`），图片生成可考虑注册进这个接口，而不是单独加工具。
