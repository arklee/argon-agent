# D25. 远程 backend：常驻服务与桌面连接管理

**日期与状态**：2026-11-29 设计确定；3.1–3.3（本机、SSH、WSL）已实现，进度见 [roadmap](../roadmap.md) 阶段 3。详细方案、Percho 源码对照及验收范围见 [远程 backend 设计](../remote.md)。

**决定**：首版支持本机、SSH 服务器和 Windows 上的 WSL，保存多个连接，每次展示一个环境。远端运行完整 Argon backend，模型、工具、MCP、扩展、文件与凭据均属于该环境。renderer 继续只通过 AgentClient 访问业务能力。

1. **常驻服务独立于连接**：SSH / WSL 命令负责探测、部署、启动和桥接，断开或退出桌面不停止远端任务。stdio 可以承载 bridge，但不直接承载依赖 SSH 存活的 agent。主机/backend 重启只恢复历史，不自动重做任务。
2. **保留 WebSocket 协议，走 stdio bridge + 远端 Unix socket**（D6）：远端 backend 监听私有 Unix socket（0700/0600），`ssh … bridge` 与 `wsl.exe … bridge` 只做 stdio ↔ socket 字节转发，main 用 `ws` 的 `createConnection` 让 WS 握手跑在这条流上，不另建业务 RPC，首版不做 TCP 端口隧道。原因：同机其他用户无法连接、无端口冲突、`AllowTcpForwarding no` 下可用、WSL 免去 NAT/mirrored 问题；浏览器到不了 Unix socket，该入口不需要 Host/Origin 检查，TCP 入口的 Host、Origin、token 检查不放宽。WSL 不要求 sshd。
3. **身份与状态隔离**：区分连接记录、持久环境 ID、服务实例 ID 和客户端连接代次；项目、草稿和设置缓存按环境隔离，迟到响应不能覆盖新环境，断线不能自动回退本机。
4. **独立运行包与所有权**：计划随包带 Node、生产依赖、worker/WASM 和 rg/fd，首版目标 glibc Linux x64/arm64。因此探测用纯 POSIX sh，安装分 sh 引导与 Node 安装器两阶段。私有目录、校验、不可变版本、原子安装、安装锁和服务生命周期锁（flock 传 fd）保证不覆盖在用版本；停止以进程退出收尾，必须核验真实退出后才能升级。`setsid` 不能脱离 SSH 的 session scope，`KillUserProcesses=yes` 时清理与 linger 无关；有 systemd 用户管理器且开了 linger 时用 `systemd-run --user` 启动，否则 setsid，条件不满足时明确不支持断线续跑。agent 执行环境复用 `shell-environment.ts`（`-ilc`）解析一次，不做按项目激活 nvm/conda。
5. **恢复语义明确**：沿用 SessionMirror / reducer / InteractionBroker，先同步后开放写操作；版本检查从严格相等改为兼容范围加 `capabilities`，`welcome` 带 `instanceId`；新增应用心跳（现有协议没有心跳；main ↔ 远端按任意字节计时，renderer ↔ main 与 RPC 超时分层独立；上传分块、背压，快照分页，避免大消息误判断线或会话打不开），丢失响应显示结果未知，有副作用操作不透明自动重放；clientMessageId 幂等只在 ManagedSession 实例内有效，且最多保留 200 条，未确认操作默认不自动重放。实现前须通过 WS over stdio、WSL 透明性、启动生命周期和快照切分四项原型门槛。认证沿用 auth 流程 API，OAuth 回调单独验证，不复制本机凭据。

**借鉴与取舍**：参考 Percho 的 detached 服务、stdio bridge + Unix socket、身份复核、锁、分块与心跳、未知结果及隔离验包。不采用其单控制者 BUSY、mutation 序号表、自定义 RPC 和“停服务再认证”。Argon 保留已有 WS 和事件恢复机制，先做单环境视图；多人控制租约/接管、混合侧栏、公网托管和手机访问后续再做。Linux 沙箱仍按 D15 单独推进。
