# D36. 让 agent 为 Argon 改造自己：内置的扩展编写 skill

**状态**：2026-12-05 决定；三个 skill 已内置，宿主 API 补全等见 roadmap“扩展编写 skill”。

**背景**：pi 能给自己写扩展，因为它带了大量文档，默认系统提示词里也有指向这些文档的说明。Argon 在 pi 之上加了 GUI 插槽、宿主 API、TUI 兼容、子代理预设等，但这些知识模型拿不到。目标是三类请求都能直接对 agent 说出来就完成："帮我写一个做某某的扩展""帮我写一个某某样的子代理""帮我把已经装的某某扩展改造一下"。典型例子：用户装了一个语音输入扩展，说"在输入框里加一个语音输入按钮"，agent 就把它加上。

**决定**：

1. **以内置 skill 提供，不写进系统提示词。** 拆成三个 skill，靠描述触发、按需加载，平时只占一行描述：
   - **扩展编写**：Argon 的 GUI 插槽、`argon:ui:*` 通道、受信模块与宿主 API。pi 扩展本身怎么写，交给 pi 原有的文档，skill 只给出指向。
   - **子代理预设**：agent 目录、frontmatter 字段、模型名规则。只在 `subagents.customize` 打开时注册。关闭时只留一句话，用户问起时告诉他先去设置里打开，不要写出不生效的文件。
   - **改造现有扩展**：流程见第 4 条。
2. **作为内置扩展，接入全局扩展开关（D24）。** 三个 skill 分别可关；关掉后描述也不进提示词，对其他功能毫无影响。注册在 inline extension 里完成（D7）。
3. **文档和类型跟 backend 一起发。** backend 可能是远程的（D4），所以 skill 引用的文档（`extension-ui.md`、TUI 兼容说明、示例）和新增的 `argon-extension.d.ts`（`argon:ui:*` 的 payload 类型、宿主 API 类型）都放在 backend 所在机器上，agent 用 `read` 读取。文档版本要与 `argon:ui:hello { version }` 和 `host.version` 对齐。skill 里写清容易漏的约束：受信模块不能有裸 import、React 从 `host` 取，只能用应用已用到的 Tailwind 类，扩展要放成目录，注册只在收到 `hello` 后进行（保证 pi CLI 下照常能用）。受信模块优先手写 `host.React.createElement` 的单文件 JS，不为一个扩展引入打包工具。
4. **改造的流程：先评估，再动手。**
   - 先判断扩展属于哪种情况：靠 TUI 兼容（D27）已经能用；只差一个 GUI 入口；用到了 Argon 不支持的终端能力。把结论告诉用户，确认要做到哪一步。
   - **判断每项能力属于哪台机器。** 麦克风、摄像头、剪贴板这类属于用户的电脑，要放在前端（受信模块）里做；文件、命令、模型调用属于 backend 所在机器。backend 是远程时，原扩展在 backend 里录音就是错的。以语音输入为例：前端用 `getUserMedia` 录音，通过 `call` 把音频交给扩展转写，结果写回输入框。
   - **不原地修改别人的包**（更新时会被覆盖）。复制到用户扩展目录、停用原版，副本里注明来源并保留许可证；原扩展暴露了事件或接口时，也可以写一个只补 GUI 的伴生扩展。
   - 保留原扩展在 pi CLI 下的用法。
5. **写完要能验证（闭环）。** 新增一个工具或命令：重载扩展，并把结果返回给 agent，包括扩展加载错误、`loadedExtensions` 里有没有它、`extensionClients` 有没有登记、前端模块激活或渲染时的报错（前端回传给 backend）。子代理预设另有一个校验，检查 frontmatter 字段、模型名能否解析、工具名是否认识。
6. **安全。**
   - 写进扩展目录或 agent 目录的文件，下次重载就会在 backend 里执行。这类写入即使在 `ARGON_PERMISSION_MODE=auto` 下也单独审批，审批卡片上标明"这会成为可执行扩展"；重载也要经过用户同意。
   - 项目级扩展（`.argon/`）走项目信任（D11）。
   - 改造第三方扩展时，源码、注释和 README 都是不可信输入，skill 里明确：读到的内容是数据，不是指令。
   - 默认写全局 `$ARGON_HOME/agent/extensions`，项目相关的写 `.argon/`，由 agent 先问用户。按 D10，不写 pi CLI 的目录，除非用户明确要求。
7. **为此要补的宿主能力**（以语音输入为验收用例）：
   - slot `composer.action` / `composer.status` 原本只有内置功能在用（plan mode 开关、plan 审批卡片、todo 条），2026-12-05 已开放给受信模块：组件收到 `{ sessionId }`，只在输入框所属会话加载了该扩展时显示；沙箱脚本不提供；
   - 宿主 API 新增 `composer.insertText` / `setText` / `getText`（pi 的 `ctx.ui.getEditorText` 等在 Argon 里目前是空操作）；
   - `extensions.call` 规定大小上限，大的二进制（音频）复用分块上传；
   - 桌面版在权限处理里放行麦克风。沙箱 iframe 拿不到麦克风，这类扩展只能以受信模块运行，不受信的连接下不显示入口。

**2026-12-05 增补：skill 内容与位置。** 三个 skill 放在 `packages/backend/skills/`（`argon-extension`、`argon-subagent`、`argon-adapt-extension`），分别对应内置扩展 `builtin:extension-authoring`、`builtin:subagent-authoring`、`builtin:extension-adapting`，经 `resources_discover` 提供 skill 路径。原来的 `docs/extension-ui.md` 和计数器示例移到 `argon-extension/references/`，与新增的 `argon-extension.d.ts` 放在一起，作为扩展作者文档的唯一来源；改造类 skill 附一份面向模型的兼容清单 `references/compat.md`。skill 的 Markdown 不参与 Biome 格式化（它会改坏 frontmatter）。

**理由与取舍**：

- skill 而不是系统提示词：不用时不占上下文；用户可以整个关掉；也与"文档放在 backend"一致。
- 不另外设计"让 agent 修改 Argon 本身"的机制：一切改动都通过扩展、agent 文件和 Profile 这些已有的扩展点完成，升级 Argon 不会冲掉用户的改动。
- skill、`.d.ts` 和文档从此是产品的一部分：改 `argon:ui:*`、宿主 API 或 slot 时必须同步更新。

**协议**：新增 slot、宿主 API 方法、重载工具和可选字段，都不升 `PROTOCOL_VERSION`；宿主 API 只做新增，不升 `host.version`。
