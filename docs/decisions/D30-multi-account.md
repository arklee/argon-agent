# D30. 同一供应商多账号

**状态**：设计于 2026-12-05，实现中。

**背景**：pi 的 `auth.json` 按供应商 id 存一份凭证，模型引用是 `provider/modelId`，所以每个供应商只能登录一个账号。magpie 插件的凭证不在 `auth.json`（那里只存占位的 `"plugin-owned"`），而在 magpie host 的 `plugin-auth.json`。host 本身支持多账号：第一个账号的 key 是插件 id，其余是 `id#<slot>`，`authorize` / `apiKey` / `fetch` / `usage` / `checkin` / `signOut` 都可以指定账号；magpie-pi 以前只用其中一个。

**决定**：每个额外账号都是一个独立的 pi 供应商，原供应商就是它的默认账号。

- **内置 / models.json 供应商：** 额外账号的 id 是 `<base>@<6 位随机串>`，用 `registerNativeProvider` 注册一个包装对象：名称、auth 方法和模型列表都委托给原供应商（每次调用时现取 `runtime.getProvider(base)`），调用前把模型的 `provider` 换回原 id。凭证存在 `auth.json` 里别名 id 那一项下，登录、加锁、OAuth 刷新都由 pi 负责。账号列表和标签存在 `$ARGON_HOME/agent/accounts.json`。2026-12-05 已用 pi 1.8.0 验证 API key 和 OAuth 供应商：凭证互相独立，请求带的是别名自己的凭证。
- **magpie 插件供应商：** 由 magpie-pi 原生支持（0.4.0 起）。host key `x` 对应 `magpie-x`，`x#slot` 对应 `magpie-x@slot`，每个 provider 的请求固定带自己的账号 key，模型列表用该账号自己的列表。账号的真实来源是 host，Argon 只存标签。旧版 magpie-pi 没有 `multiAccount` 标记，此时插件供应商不提供"添加账号"。
- **会话和预设** 照常记 `provider/modelId`，换账号就是换模型。原来按供应商 id 写死的判断（如 `openai-features.ts`）改成看原供应商。
- **协议**：新增能力 `providers.multiAccount`、`accounts.add / rename / remove`，`ProviderInfo` 新增可选的 `baseProvider` / `accountLabel` / `multiAccount`。全部是新增，不升 `PROTOCOL_VERSION`。
- **模型选择器**：不搜索时分两层，先选供应商 / 账号，再在子菜单里选模型；输入文字时仍是扁平的搜索结果。

**已知限制**：会自己拉模型列表的内置动态供应商，别名沿用原供应商（默认账号）拉到的列表；如果不同账号能用的模型不一样，以后要为每个账号单独建实例。
