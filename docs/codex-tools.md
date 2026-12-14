# Codex 预设：对齐 GPT 的工具调用方式

**状态：首版已接入，进阶功能仍为草案（2026-12-13）。** 已对照本地源码，用模拟模型驱动 pi 和实际 macOS 沙箱验证；尚未用真实模型对跑。本文只讨论 Codex 预设的编码路径；其他工具模式的比较和实验任务见[工具模式对比计划](tool-modes-comparison.md)。

**目标**：用户选择 Codex 预设后，GPT 能用与 Codex `code_mode_only` 相同的写法搜索、读文件、修改代码、看图、跑测试和续接长命令。验收看模型实际收到的工具声明、能否执行同一段脚本和任务完成情况，不以底层运行时相同为条件。

**建议**：保留 Argon 的 Node Worker、pi 工具执行管线、沙箱、审批和 GUI。不接入 Codex 的 code-mode host，不直接启动插件的 Rust `exec_bridge`。先对齐模型可见的工具和返回值，再评估运行时差异。首版按管道方案修订了 [D34](decisions/D34-no-pty-tools.md)，并遵守 [D35](decisions/D35-profiles-onboarding.md) 和 [D48](decisions/D48-codemode-sandbox-permissions.md)。

## 首版使用与限制

- 在设置里重新应用 **Codex 风格 v7**。不会静默覆盖 v6 或现有自定义配置。仅切换 VM 模式不会改 shell 或移除 `read`。后端宣告 `codex.exec` 时，预设选用 `exec_command` / `write_stdin`，支持图片输入的模型同时启用 `view_image`；目前在 macOS Seatbelt、Linux bwrap 和 Windows ACL 沙箱上开放。Linux 的命令在独立网络命名空间里运行，只能经沙箱内的转发进程（Unix socket）走 Argon 代理，直连失败；已在 Linux 容器里验证。Windows 对应 Codex 的 restricted-token 档：命令在 ACL 沙箱里运行，只限制写入，不隔离网络（设置里的 Shell 说明会写明）；输出边跑边读，进程放在 kill-on-close Job 里，停止时结束整个进程树；同一会话只在启动阶段排队；暂不支持 `tty: true`，也不支持 `require_escalated`（ACL 提权保不住 `readDeny`，需要时让用户切到完全访问）。
- 已实现普通管道、工作区内 `workdir`、单次提权审批、输出增量领取、主动终止和会话回收。进程按会话隔离，运行中和保留的进程合计最多 64 个，满了按最近使用保护 8 个，优先淘汰已退出的，再停止最久未用的运行中进程（不拒绝新命令）。不限运行时长，缓冲最近 1 MiB；手动领取窗口为 10 分钟，待自动通知的结果保留到投递边界。句柄不跨会话卸载或 backend 重启。空轮询等待 5–300 秒，写入后等待 0.25–30 秒。用 `write_stdin({ session_id, terminate: true })` 停止。`tty: true` 分配 PTY（默认仍是管道），与管道走同一层沙箱，输出去掉 ANSI 控制序列；只有 PTY 进程可以用 `chars` 写入。写入在进程以提权启动或权限模式已变化时询问，Plan Mode 下拒绝，只能单次放行（见 [D34](decisions/D34-no-pty-tools.md) 修订）。不支持指定解释器。
- 切换到 Minimal 或关闭预设时，一次性撤销预设对工具的改动，停止托管进程并作废句柄。显式终止等待进程收尾，2 秒超时则返回错误，仍可轮询；销毁会话最多等待 2 秒。终止范围为 Unix 进程组，主动脱离该组的后代不保证被终止。
- 已接入 grammar / JSON 双路径、`// @exec:`、字符串 patch、工具返回类型、`exec` 和 `wait` 默认 10 秒 / 10K tokens、`wait.max_tokens`。审批和 VM 内嵌套工具运行时继续暂停 cell 计时，命令自己管理返回时机；两者的输出预算上限均为 100,000 tokens；`exec` 等待最多 120 秒，`wait` 连同退避最多 30 分钟。`store` / `load` 由 backend 按会话保存在内存中（总量 1 MiB），新环境模式和 VM 重启后仍可读取，切换 VM 模式或关闭会话时清空。Codex VM 提供 `notify(value)`：立即显示在 `exec` 行上，并附在该 cell 下一次让出或结束的返回里（每条 16K 字符，每个 cell 保留最近 100 条），不占输出预算。
- 后台进程属于会话环境，不属于某一轮或某个分支（与 PCC 一致）。用户中止回复、模型报错、编辑消息、切换分支或在会话树中跳转都不会停止进程；只有命令退出、行上的停止按钮、模型显式终止、撤下 shell 工具（切换预设或进入 Plan Mode）、卸载或删除会话才会结束它。后台进程不计入侧栏的“运行中”和工作完成通知，但会阻止空闲卸载。
- 主会话后台命令退出时，backend 在 `turn_end` 或空闲时批量投递未领取的输出和退出码。空闲时自动唤醒模型，无须轮询。中止或报错后暂停自动唤醒，结果留到用户下一次发消息时的轮次边界投递。已被工具领取的结果、用户停止的命令不再唤醒；之后再轮询这些进程会说明原因（已投递、被用户停止或随工具撤下而停止）。子代理结束即回收进程，需要在结束前主动领取结果。
- 每轮开始时，如果有运行中或待投递的后台进程，向模型注入一份不显示的清单（`argon.exec_briefing`）。只在加载会话、切换分支、压缩后或清单变化时注入。
- 支持 `codex.process` 的 backend 通过 `exec_process` 更新原命令行。运行中可用 `sessions.stopProcess` 单独停止，未知进程返回 `not_found`；完成后可查看退出码、耗时和输出尾部。成功的关联轮询不另列，失败仍显示。历史只恢复已记录的最终状态，不恢复可操作的进程句柄；切换分支或重新加载时，仍在运行的进程按当前分支中的工具行恢复状态。
- 运行中的后台命令列在输入框上方的进程栏（`SessionState.processes`），包括工具行不在当前分支的进程，可在此单独停止。对话里的命令行不再钉在底部。
- 退出通知的输出超出预算时只带尾部，并标记 `truncated` 和取回方法；该进程在 10 分钟内可用 `write_stdin` 一次取回缓冲中的完整未读输出（最多 1 MiB）。
- Codex VM 里的 MCP 工具既可用折叠写法 `tools.mcp__服务器({ tool, args })`，也可用 Codex 的扁平名 `tools.mcp__服务器__工具(args)`；`ALL_TOOLS` 带 TypeScript 签名，`tools.tool_search({ query, limit })` 做只读的 BM25 搜索。`exec` 描述只列服务器名和简介，连接前后相同，工具清单只在运行时提供，不影响提示词缓存。
- 登录 shell 的环境由桌面版启动 backend 时统一抓取（`desktopShellEnvironment`），命令继承该环境。
- 命令退出后，Argon 会清理它的进程组；如果组里还有用 `&` / `nohup` 留下的进程，输出末尾会注明它们已被停止，并提示直接用 `exec_command` 运行长命令（否则模型只看到正常退出，会反复尝试）。Linux 上这类进程随沙箱的 PID 命名空间一起结束，没有这条提示。
- Codex VM 里写错 MCP 名字时：服务器名错了会列出已连接的服务器并指向 `tool_search`；工具名错了会提示列出该服务器的工具；cell 开始后才连上的工具按名字转给对应服务器。
- Codex VM 的 `exec` 描述只为 Codex 自带的工具（`exec_command`、`write_stdin`、`apply_patch`、`view_image`、`update_plan`、`read` / `bash`）写完整签名；其他工具的签名超过 400 字符（目前是浏览器和图片生成）只列名字和一句描述，模型先从 `ALL_TOOLS` 或 `tool_search` 取签名再调用，其使用准则照常列出。首个请求从约 14,100 字符降到约 11,600（约少 620 token）；对跑里浏览器任务 4/4 都先取签名再正确调用。
- `exec_command` 在 PATH 末尾追加 Argon 下载的 rg / fd 所在目录 `$ARGON_HOME/agent/bin`（用户自己的优先）。沙箱禁止读取整个 Argon 主目录，唯独这个目录可读不可写（`SandboxPolicy.readAllow`；Seatbelt 在读取禁止规则之后放行，bwrap 在遮蔽目录里只读挂载），`auth.json` 等仍读不到。
- 真实模型对跑：`scripts/codex-ab.ts` 用同一模型、同一组任务分别跑 Argon 和 pi + 对应扩展（结果见下文“对跑”）。
- 待做：Windows（含 ConPTY 实现 `tty`）、Linux 实机与跨版本验收、Seatbelt 下 PTY 的实机验收。

## 1. 对照基线（实施前）

- **Codex**：`~/Code/codex`，提交 `3130843a53`。`codex-rs/models-manager/models.json` 中 GPT-6.2、6.1、6 和 5.6 系列的多款模型指定 `code_mode_only` 和 freeform patch，GPT-5.5 未指定 `tool_mode`。`core/src/tools/mod.rs` 的 `requested_tool_mode` 优先读模型配置，不能只看全局开关，也不能假定所有 GPT 都相同。
- **PCC**：`@howaboua/pi-codex-conversion` 5.4.1（对比计划中的 CX），本机在 `~/.pi/agent/npm/node_modules/`。下表取 VM Code，不是每次新建环境的 Code，也不是 TS Notebook。
- **Argon**：取[内置 Codex 预设 v6](../packages/backend/src/presets.ts)，不是所有选择 `codex_vm` 的配置。它已用 `apply_patch` 替代 `edit` / `write`，并显式选了 `per-call`。

| 模型可见行为                 | Argon Codex 预设 v6                             | PCC VM Code                          | Codex 官方对照版本                          |
| ---------------------------- | ----------------------------------------------- | ------------------------------------ | ------------------------------------------- |
| 编排入口                     | `exec` / `wait`                                 | `exec` / `wait`                      | `exec` / `wait`                             |
| 读取与执行                   | `read`、`bash`                                  | `exec_command`、`write_stdin`        | Unified Exec：`exec_command`、`write_stdin` |
| 本地图片                     | `read`                                          | 按模型能力提供 `view_image` 等       | `view_image`                                |
| VM 内编辑                    | `apply_patch({ input })`                        | `apply_patch(patch)`                 | freeform patch                              |
| `exec` 输入                  | JSON，含 `code` 和可选参数                      | 支持原始 JS、`// @exec:`             | 原始 JS、`// @exec:`                        |
| JS 绑定 / `store` 跨调用保留 | 都不保留                                        | 都保留                               | 仅显式 `store` 保留                         |
| 输出                         | `text`、`image`、`content`、console、顶层返回值 | 引导显式输出，支持 console、`notify` | 显式输出，支持 `notify`，无 console         |
| `exec` 默认让出 / 输出预算   | 未指定则不主动让出 / 约 16K tokens              | 30 秒 / 10K                          | 10 秒 / 10K                                 |
| `wait.max_tokens`            | 无                                              | 有                                   | 有                                          |
| 工具签名与发现               | `Promise<unknown>`，按 MCP 服务器折叠           | 核心工具定制契约，支持延迟发现       | 可提供结构化签名、扁平 MCP 名和延迟发现     |

复核入口（相对于各自源码根目录）：

- Codex `codex-rs/`：`code-mode-protocol/src/{description,runtime}.rs`、`core/src/tools/{handlers/shell_spec,context}.rs`、`core/src/unified_exec/{mod,process_manager,stdin_approval}.rs`。
- PCC `src/`：`adapter/activation/tool-set.ts`、`adapter/code-mode.ts`、`tools/code-mode/{exec-contract,public-tools,wait-session-recovery}.ts`、`tools/exec/{session-manager,bridge-client,results,shell}.ts`。
- Argon：[工具调和](../packages/backend/src/model-family.ts)、[VM 方言](../packages/backend/src/vm-codemode/dialects/codex-vm.ts)、[工具签名](../packages/backend/src/vm-codemode/sdk-declarations.ts)、[结果转换](../packages/backend/src/vm-codemode/tool-bridge.ts)。

## 2. 预设与工具选择

`codex_vm` 决定如何编排工具，`shellTool` 决定如何执行命令，`editTool` 决定如何编辑。不要把三者硬编码成同一个开关，也不要只因切到 GPT 就覆盖用户配置。

建议的内置 Codex 预设变更（其余功能沿用原配置）：

```ts
{
    mode: "codex_vm",
    vmStateMode: "per-call",
    shellTool: "exec_command",
    editTool: "apply_patch",
    tools: { exclude: ["read"] },
}
```

- 新增 `shellTool: "exec_command"`，成对启用 `exec_command` / `write_stdin`，与 `bash` / `powershell` 互斥。`none` 关闭全部 shell 入口。新替代工具默认不激活；切换预设时恢复原工具选择。
- **仅 Codex 预设**默认移除 `read`，用 shell 读文本；为支持视觉输入的模型配套启用 `view_image`，沿用图片读取、路径权限与大小限制。不能因为别的预设换了 shell 就移除其 `read`。
- 保留 Classic + `exec_command`、Codex VM + `bash`、持久 VM 等组合。既有自定义预设不静默改写；按内置预设版本更新机制交付。同步检查设置编辑器、无会话时的工具清单、子代理白名单和切换后的实际可调用集合。
- 顶层只声明 VM 入口，内部通过 `tools.*` 调用已授权的工具。保留 Argon 的计划、子代理、浏览器、MCP 等能力，不为追求同名而移除。

## 3. 模型看到的接口

### 一段脚本完成并行检查

支持 Grammar Tools 的 provider 通过 pi `constrainedSampling` / `openai_lark` 接收原始 JS，可选首行 `// @exec:`。不支持时保留 JSON `{ code, yield_time_ms?, max_output_tokens? }`。两种输入归一化后进入同一执行路径。

```js
// @exec: {"yield_time_ms": 10000, "max_output_tokens": 2000}
const results = await Promise.all([
	tools.exec_command({ cmd: "git status --short" }),
	tools.exec_command({ cmd: "rg --files src" }),
	tools.exec_command({ cmd: "cat package.json" }),
]);
for (const r of results) text(r.output);
```

VM 内支持 `tools.apply_patch(patch)`。仅对已验证的内置 patch 工具，在进入 pi 校验、审批和执行之前转成 `{ input: patch }`，兼容旧对象写法，保留[原有 diff、路径检查和写入队列](../packages/backend/src/apply-patch.ts)。看图用 `image(await tools.view_image({ path: "screenshot.png" }))`。

### 命令与进程

以下为目标签名。第一阶段只声明实际实现的选项；不支持的能力不能静默忽略。`terminate` 是借鉴 PCC 的扩展，不是官方 `write_stdin` 参数。

```ts
type ExecResult = {
	output: string;
	wall_time_seconds: number;
	exit_code?: number; // 已退出
	session_id?: number; // 仍运行，供 write_stdin 使用
	chunk_id?: string;
	original_token_count?: number; // 截断前的估算
};

declare function exec_command(args: {
	cmd: string;
	workdir?: string;
	shell?: string;
	login?: boolean;
	tty?: boolean;
	yield_time_ms?: number;
	max_output_tokens?: number;
	sandbox_permissions?: "use_default" | "require_escalated";
	justification?: string;
}): Promise<ExecResult>;

declare function write_stdin(
	args:
		| {
				session_id: number;
				chars?: string;
				yield_time_ms?: number;
				max_output_tokens?: number;
		  }
		| { session_id: number; terminate: true },
): Promise<ExecResult>;
```

- **进程退出不等于工具失败**。如 `rg` 无匹配时保留 `exit_code: 1` 和输出，让脚本判断。启动失败、审批拒绝、会话不存在等才走工具错误。通过 `structuredContent` 交给 VM，不让模型解析终端展示文本。
- **等待到期不等于杀进程**。短命令返回退出码；长命令先返回当前输出和 `session_id`。后续省略 `chars` 或传空串只读新增输出；非空输入只允许给可交互的进程。结束后保留尚未消费的尾部输出，再回收记录。
- 默认普通管道，不分配 PTY。参考官方默认等待 10 秒，通常限制在 250 ms–30 秒（Windows 官方下限 10 秒）；空轮询至少 5 秒，非空输入默认 250 ms。命令输出默认 10K tokens；参考官方 1 MiB 级缓冲与 64 个进程上限，Argon 的具体额度可更保守。明确标记截断，不能为取回输出自动重跑有副作用的命令。
- `shell`、`login` 和提权参数须映射到实际支持的 backend 能力。官方还可按配置提供额外权限与环境选择；首版不承诺实现。`require_escalated` 是审批请求，不是授权，也不等于跳过 Argon 的 `readDeny`。

### 两种续接不可混用

| 等待对象           | 标识         | 续接方式                                           | 结束含义                                   |
| ------------------ | ------------ | -------------------------------------------------- | ------------------------------------------ |
| 正在运行的 JS cell | `cell_id`    | 顶层 `wait`，支持 `max_tokens` / `terminate`       | 结束该脚本，不代表所有已交付的后台进程退出 |
| backend 子进程     | `session_id` | 主会话自动收到退出结果，按需用 `tools.write_stdin` | 获取新增输出和最终退出码，或显式停止进程   |

例如 `text(await tools.exec_command({ cmd: "npm test", yield_time_ms: 1000 }))` 返回 `session_id: 42137` 后，当前 JS 可以结束。主会话继续其他工作或结束本轮，退出时自动收到结果。如果异常缓慢，可在新的 `exec` 中用 `text(await tools.write_stdin({ session_id: 42137 }))` 查看增量输出，不需要原 Worker。模型把进程号传给 `wait` 时提示正确调用方式，不将两种 ID 自动互换。

## 4. 后端、沙箱和生命周期

[D34](decisions/D34-no-pty-tools.md) 撤回过基于用户终端的实现。恢复前须解决三件事：不能一次授权所有命令，不能默认等待交互输入，不能让每条命令留下一个 Terminal tab。

1. **会话持有进程**。建议 `ManagedSession` 持有 `ExecSessionManager`，与 `VmEngine` 并列。只在 backend 启动和管理进程，不注册到用户 Terminal。界面通过现有工具行展示命令、运行状态、退出码和停止操作。客户端断开不杀任务；backend 重启不复用已失效的进程 ID。
2. **复用沙箱执行层**。从 [sandbox.ts](../packages/backend/src/sandbox.ts) 和 [sandbox-driver.ts](../packages/backend/src/sandbox-driver.ts) 提取共用启动逻辑，保留 Seatbelt、bwrap、Windows ACL、代理归属、环境清理和进程树终止。代理凭据和沙箱资源跟随进程，而非首次 yield 的工具调用。验证 Windows 同会话串行队列不会被长进程无限占用；不满足时限制能力，不退回无沙箱执行。
3. **工作目录不是授权根**。当前 `SandboxPolicy` 用传入的 `cwd` 建立可写根。必须先分离会话工作区和进程 `workdir`：后者只决定进程启动位置，不能扩大工作区权限、改变项目授权来源或绕过敏感路径限制。
4. **统一命令识别**。校验内置来源后，把 `bash.command`、`powershell.command`、`exec_command.cmd` 和各自权限字段归一化。同步处理[始终允许规则](../packages/backend/src/settings.ts)、[权限与 Plan Mode](../packages/backend/src/tool-policy.ts)、[提权](../packages/backend/src/permissions.ts)、[子代理策略](../packages/backend/src/subagent/policy.ts)、[命令摘要](../packages/backend/src/tool-display.ts)和[文件操作引导](../packages/backend/src/bash-interceptor.ts)。保持命令前缀与组合命令检查，不能生成整工具放行规则。只读子代理的 `read` 白名单不能自动换成任意 shell 权限。
5. **续接也有权限边界**。进程 ID 不是授权凭据。校验会话、子代理归属和当前策略；区分空轮询、非空写入与终止。非空输入结合启动时权限和当前权限重新判断是否需要审批。切换 Plan Mode、权限或预设时不能让旧进程继续提供已撤销的权限。
6. **非交互优先**。默认关闭分页和凭证提示（如 `PAGER=cat`、`GIT_PAGER=cat`、`GIT_TERMINAL_PROMPT=0`），确需输入才显式 `tty: true`。提供超时、取消、输出限额与回收。会话停止、卸载、销毁及后台进程的保留规则要分别测试；不能留孤儿进程。
7. **分开计时**。沿用 D48，待审批期间暂停 VM 计时。普通命令等待由进程层的 yield 控制，JS 等待由 cell 的 yield 控制。当前 VM 在嵌套调用时也会暂停计时，修改前须验证并发、取消、审批和 `wait` 恢复不会互相卡住。

## 5. VM 状态与提示词

- 将 JS 绑定与显式 JSON 存储分开。目标是 Codex 预设每个 `exec` 使用新环境，但 `store/load` 在会话内跨 cell 可用，受大小和总量限制；`wait` 始终续接原 cell。保留持久 VM 选项，不静默改变现有 `per-call` 或 PTC 的隔离语义。具体配置形式待定。
- `exec` 默认让出时间、输出预算先向官方 10 秒 / 10K tokens 对齐；`wait` 支持 `max_tokens`，只返回新增内容。评估 `notify()`、`yield_control()`，不把它们当作首版依赖。
- 复用 PTC 从 `outputSchema` 生成返回类型的能力，优先补齐 shell、patch、图片的实际入参和结果。保持摘要、`ALL_TOOLS`、运行时适配一致。检查最终发送给 provider 的声明，而不只测试工具注册对象。
- 替换 VM 里硬编码的 `tools.read` 示例，按实际工具集生成 shell、补丁和提权指引。说明 `rg` / `rg --files`、定向修改用 patch、显式 `text` / `image` 输出及两种 ID。不再要求使用已移除的工具。保留项目和扩展指令；MCP 折叠与延迟发现先测量再改。

## 6. 阶段 0：实施前约束（审查修订）

以下约束在第一阶段启用工具前验收，优先于上面的目标签名。首版限 backend 可安全管理进程组的本地管道命令，交互输入与 PTY 后续再做。

- **授权与执行环境**：固定 backend 的解释器与启动配置，不接受任意 `shell` / `login`。命令文本相同不代表不同项目中的脚本相同。非默认 `workdir` 不复用默认目录的前缀授权；不支持安全分离工作区和启动目录时拒绝该目录。禁止为 `exec_command` / `write_stdin` 生成整工具授权。旧 `bash` 拒绝规则也约束新命令，允许规则不自动扩大；直接和 VM 内调用各测一次。
- **平台限制**：Windows ACL 不支持提权后保留 `readDeny`，不得复用现有 bash 回退到原生执行的分支。Windows 上 `require_escalated` 一律拒绝；流式输出、进程树清理（Job）和同会话并发已实现（2026-12-15），实机验收见 roadmap。其他平台也不能因沙箱不可用而静默放行。
- **取消与资源归属**：`VmEngine` 在 cell 正常完成时也会 abort。进程使用独立控制器，启动和首次等待期间监听调用取消，交付 `session_id` 后解绑；结束 JS 不结束已交付进程。后续取消轮询只停止等待，显式终止才停止进程。用户停止会话、切换到更严格的权限或撤下工具时取消相关进程；子代理释放、删除会话和退出 backend 时回收进程及其资源。
- **空闲卸载**：按 [D56](decisions/D56-idle-session-unload.md)，客户端断开不停止进程。存活命令阻止普通空闲卸载，但不应让用户无法发下一轮；最后一个进程退出时重新评估并启动空闲计时。用模拟时钟验证断连超过五分钟后仍可续接；子代理结束时主动清理，不依赖空闲计时。
- **版本兼容**：仅在 backend 明确宣告支持时开放新选项。新前端连接旧 backend 仍可选 bash / none；无法识别的已存值不能在无关编辑时被误写成 bash。旧前端可能把新值显示成 bash，升级或回滚时须检查实际生效的工具集。缺少配套工具时不可移除唯一的读取路径。

## 7. 实施顺序与验收

| 阶段              | 交付                                                                        | 通过条件                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 0. 实施前约束     | 执行环境、平台能力、跨版本协商、授权和生命周期                              | 上节约束有明确处理路径，不支持的能力不暴露                                                                                           |
| 1. 工具与安全边界 | pipes、后台续接、取消回收、空闲卸载与子代理释放、`view_image`、预设和工具行 | 断连可续接，收紧权限或销毁后无残留；同一脚本能读文本、看图、跑测试、增量收尾；非零退出码可处理；无多余终端 tab；切回其他预设工具恢复 |
| 2. GPT 调用协议   | 原始 JS 与 JSON 回退、`@exec`、字符串 patch、结构化签名、预算与提示词       | 在支持和不支持 grammar 的 provider 上检查请求；多行 patch、转义、并行命令、截断和 `wait` 都有回归用例                                |
| 3. 运行时补齐     | 独立 store、按需 PTY、后台完成通知、ID 误用提示与清理策略                   | 变量不跨新 cell、显式存储可复用；停止、断连重连、权限收紧、卸载和后台收尾可预测                                                      |
| 4. 实测优化       | 精简提示词、评估 MCP 发现和缓存                                             | 固定同一模型、仓库起点和任务，对跑 Argon、PCC、Codex；记录成功率、轮数、耗时、token、缓存命中和错误恢复                              |

**启用前的安全回归**：覆盖只读与工作区写入、外部 `workdir`、敏感路径、提权审批、复合命令、同名扩展、子代理越权、跨会话续接、审批期间超时、后台网络请求归属，以及 macOS / Linux / Windows 的进程树清理。任何平台缺少所需隔离时，不得用无提示的非沙箱执行代替。

阶段 1、2 是核心编码路径。阶段 3 的 PTY 和通知不是启用普通管道的前提。源码对齐不能证明模型效果相同；阶段 4 的实测结果另行记录。

## 对跑（2026-12-14）

`npx tsx scripts/codex-ab.ts [--only 场景] [--side argon|pi|both] [--repeat N]`，模型默认 `openai-codex/gpt-6-luna`（`AB_MODEL` 可改）。`AB_TRACE=1` 时把 Argon 一侧的事件和工具调用写到 `scripts/.ab-results/traces/`。pi 一侧用临时 agent 目录，凭据取自 Argon（避免在临时副本里刷新 OAuth，令原登录失效）。

首轮（各 2 次）：交互输入、大输出取值、VM 存取两边都通过，耗时相近；停止常驻进程 Argon 通过，pi 一侧两次都超时：对应扩展给非 PTY 命令的最长等待是 30 分钟，等待按“5 秒内没有新输出”结束，每秒打印心跳的命令一直不静默，`exec_command` 便不返回，VM 的 cell 又要等嵌套调用返回，模型拿不到会话 ID，无从停止（已脱离模型单独复现）。Argon 按 Codex 的固定让出时间返回，不受影响。

输入 token：Argon 每个请求比 pi 多约 1,450 token，来自 `exec` 描述里所有工具的完整 TypeScript 签名（系统提示词本身反而比 pi 短），其中仅浏览器工具就约 550 token；改为延迟列出后约少 620 token。`AB_BASE_URL=http://127.0.0.1:端口` 可把两边的模型请求发到本地服务器，直接比较请求内容。各次运行之间未缓存输入的大幅波动主要取决于缓存是否命中，不是两边的差异。等待后台命令 Argon 明显更慢（96–152 秒，pi 约 40 秒）：模型有时用 `&` 自行放到后台，进程随即被进程组清理杀掉，而输出只显示正常退出，模型于是换着法子重试。加了上面的停止提示后，同样的情况约 57 秒恢复；不用 `&` 时约 42 秒，与 pi 相当。另有一次多余调用来自模型先用 `rg`，而沙箱里找不到；已在沙箱里放开 Argon 的 rg / fd 目录。
