# D31. 号池：新会话自动挑账号

**状态**：设计于 2026-12-05，实现中。

**背景**：D30 之后同一供应商可以有多个账号，但每个会话要手动选具体账号。magpie 有号池，但它是网关，只能对每个请求挑账号（十几种策略）。Argon 是 agent，知道会话边界：一个会话中途换账号会丢提示缓存，有的供应商还把对话状态存在服务端，所以 **每个会话挑一次，之后一直用它**。

**决定**：

- **号池是基础供应商上的一项设置**：`{ enabled, strategy: "quota" | "rotate", exclude: string[] }`，存在 `accounts.json`。`exclude` 列出不参与的账号 provider id，默认全部参与（以后新加的账号自动加入）。少于 2 个可用账号时号池不生效，等同直接用那个账号。
- **引用号池**：`ModelRef` 加可选字段 `pool?: true`，此时 `provider` 是基础供应商 id。老 backend 不认识这个字段，会直接用默认账号，正好是合理的降级。
- **何时挑**：`sessions.setModel` 收到 `pool: true` 时，backend 当场挑一个账号，把具体的 `account/modelId` 设给 pi 会话。`SessionState.model` 始终是具体账号，另加可选的 `SessionState.modelPool`（基础供应商 id），用来在界面显示"号池 · 账号 B"。
- **新会话**：pi 会把最后用过的具体模型写成 `defaultModel`，号池信息会丢。所以 backend 在 `accounts.json` 里另记 `poolDefault: { provider, id }`：通过号池设模型时写入，设具体模型时清空。`sessions.create` 时，如果 pi 的默认模型属于 `poolDefault` 的供应商且模型 id 相同，就重新从号池挑一个账号。设置里的"默认模型"不支持号池（它写的是 pi 的 settings.json），以后需要再说。
- **恢复旧会话**：沿用会话原来的账号，不重新挑。
- **挑选（`quota`）**：先剔除没登录、登录过期、读用量出错、以及跟本模型相关的额度已用完的账号。剩下的按剩余比例从高到低排；钱包型（只有余额）只和同单位的钱包比余额；只能靠超额积分继续用的排在有套餐额度的后面；打平或读不到用量时挑最近最少被号池选中的那个。额度窗口的语义（`aside`、`credits`、`outlasts`、`models` / `notModels`、`balance`）由 magpie-pi 导出的纯函数 `remaining(usage, modelId)` 解释，Argon 不重复实现。非插件供应商读不到用量，只能 `rotate`。
- **`rotate`**：挑最近最少被号池选中的账号。选中时间存在内存里，backend 重启后从头来。
- **不阻塞**：用量缓存 60 秒，在后台刷新；挑选时只用缓存（过期的也用），没有缓存就按 `rotate` 挑，同时触发刷新。会话的一轮结束（`agent_settled`）后，把该账号的缓存标为过期。
- **协议**：能力 `providers.accountPool`；`ProviderInfo.pool`（基础供应商上）；方法 `accounts.setPool`；`ModelRef.pool`；`SessionState.modelPool`。全部是新增，不升 `PROTOCOL_VERSION`。

**暂不做**：额度用完时会话中途换账号（要先确认能从 pi 的错误和重试事件里可靠识别"额度用完"）；magpie 的其他策略；设置里"默认模型"选号池。

**2026-12-10 修订**：会话里切换模型时，backend 会把所选模型（号池模型按基础 provider）写成全局默认，见 D49。
