# D20. 统一 OpenAI 专属功能策略

**决定**：生图、联网搜索、服务端压缩由单一 `openaiFeatures` 配置控制，值为 `off`（强制关闭）、`on`（强制开启）、`openai`（仅当前模型 provider 精确为 `openai` 或 `openai-codex`）。默认 `openai`，替代此前三个独立布尔字段；旧配置缺少该字段时也采用此默认值，不再读取独立开关。强制开启只控制功能是否允许，仍受登录、额度与上游接口能力限制。

每个扩展实例按自己的会话模型判断；生图/搜索在模型切换及设置修改时更新曝光，并在执行时重新检查。压缩的 settingsRuntime 按会话独立创建并实时读取统一设置。自动压缩本身的 pi 开关、GPT apply_patch 策略不属于这三个专属功能，保持原有配置。

**2026-11-29 修订：只管范围，开关交给扩展。** `off` 与把三个 codex-* 扩展都停用效果相同，设置页因此只提供“仅 OpenAI”（`openai`）和“所有模型”（`on`）两档，各功能的开关由扩展自己负责。backend 仍接受 `off`，兼容旧客户端，启动时把它迁移成停用三个扩展、范围改回 `openai`；只有旧客户端或尚未迁移的旧 backend 留下 `off` 时，界面才显示这一项。协议不变，不升版本。

**2026-12-05：** 各扩展不再自己判断范围；`openaiFeatures` 只定义“OpenAI 范围”，由会话的调和函数统一应用，预设可逐项覆盖（见 D29 修订第 2–4 条）。

**2026-12-09 修订：取消“OpenAI 专属”这一层，各功能按自己的依赖决定是否可用。** 原来四项被捆在一个范围里，但它们依赖的东西其实不同：

- **apply_patch** 是本地工具，任何模型都能用。编辑工具完全由预设的 `editTool` 决定；`auto` 废弃，按 `edit` 处理（界面不再提供）。
- **生图**（`codex_imagegen`）只依赖凭证：backend 上有 ChatGPT 登录或 OpenAI API key（按 `imageGen.provider`）时“自动”开启，与对话模型无关。
- **Codex 联网搜索**（`web_run`）同样只依赖 ChatGPT 登录。它不再是独立功能，而是联网搜索的一个来源：`webSearch.mode = "codex"`（能力 `webSearch.codex`）。联网搜索功能只暴露 `web_run` 或 `web_search` / `url_context` 中的一组，二者互斥；原来的去重逻辑随之删除。存量配置里的 `codex-web-run` 覆盖在启动时并入 `web-search`，原值为开时把搜索来源改成 `codex`。
- **远程压缩**是唯一真正绑定模型的：压缩结果是只能由同一服务读取的加密 checkpoint。它的“自动”按当前模型的 API 判断（`openai-codex-responses` / `openai-responses` / `azure-openai-responses`，与 vendor 的路由一致）。

`openaiFeatures` 不再起作用，backend 仍接受并返回它，兼容旧客户端；`off` 的启动迁移保留。扩展页不再分“OpenAI 专属”组，四个扩展并入普通内置扩展。协议只新增可选值和能力，不升版本。
