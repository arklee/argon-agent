# 远程 backend 设计

日期：2026-11-29。状态：3.1 已完成并通过验收；3.2 的 SSH 连接、运行时管理、运行包与安装已实现并在 Docker 测试机上实测，systemd VM 验证与正式签名待完成。决策摘要见 [D25](decisions.md#d25-远程-backend常驻服务与桌面连接管理)。

## 目标与范围

同一个 Argon 桌面客户端操作本机、SSH 服务器或 Windows 上的 WSL 发行版。模型请求、工具、Git、MCP、扩展、项目文件和凭据均在所选 backend 环境内；远程运行的是完整 Argon backend，保留其 pi 适配、权限和历史投影能力。

第一版每次展示一个环境，允许保存多条连接。关闭桌面、切换环境或连接断开不停止远端任务。主机重启、WSL 关闭或 backend 崩溃后只恢复已保存的历史，不承诺恢复执行中的工具，也不自动重发上一条指令。公网托管、手机访问、多环境混合侧栏及多人接管/旁观留到后续。

## 结构与职责

```text
renderer → AgentClient / WebSocket
             ├─ 本机 utilityProcess backend（现有方式）
             └─ 桌面 main 提供的受控本地 WS 入口
                  ├─ ssh <alias> <runtime> bridge（stdio）→ 远端私有 Unix socket → 常驻 backend
                  └─ wsl.exe -d <distro> -u <user> -- <runtime> bridge（stdio）→ 同上
```

- `packages/shared` 保留纯 TS 的 Argon 协议、AgentClient、SessionMirror 和 reducer。新业务方法仍先定义在 Methods，随后在 backend handler 中实现。
- `packages/backend` 增加不依赖 Electron 的运行时管理入口，支持探测、启动、状态、停止和等待退出。会话、审批和扩展仍由原有 backend 持有。
- 桌面层管理连接配置、SSH / WSL 子进程、部署和通道。preload 仅暴露列出连接、连接、断开等窄接口，不接受任意 shell 命令或文件 IO。下载、解包等重工作放辅助进程，不能阻塞 main。
- renderer 的会话、文件和设置访问全部走 AgentClient。纯 web 客户端可以手动连接已部署的 WS/WSS 服务，不承担 SSH / WSL 启动工作。

### 常驻服务与桥接分离

`start` 负责启动或复用独立服务，返回就绪信息后退出；`bridge` 只转发数据。不能把承载会话的 backend 直接作为 SSH stdio 子进程，并依赖 SSH 生命周期维持任务。服务由独立进程持有，stdio 指向私有日志，关闭桥接只释放连接。

`setsid` 只新建进程会话，不会把进程移出 SSH 登录对应的 systemd session scope；logind 开启 `KillUserProcesses=yes` 时，登录会话结束会清理整个 scope，与 linger 无关。linger 保活的是用户服务管理器（`user@.service`），只有由它启动的进程才能在注销后存活。因此 start 按探测结果选择启动方式，首版就要包含最小的 systemd 适配：

| 探测结果                                             | 启动方式                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 有可用的 `systemctl --user` 且已开 linger            | `systemd-run --user --unit=argon-<hash>` 启动 transient unit（不写 unit 文件），首选 |
| 无 systemd 用户管理器，或 `KillUserProcesses=no`     | detached + `setsid`                                                                  |
| `KillUserProcesses=yes` 且未开 linger / 无用户管理器 | 明确提示该配置下不支持断线续跑，引导 `loginctl enable-linger`；不显示“已常驻”        |

transient unit 的停止仍走 stop / wait-stopped 和所有者锁核验，不以 `systemctl stop` 的返回作为退出证明。持久的 unit 文件、开机自启等系统服务集成另行增加。

### 传输：stdio bridge + 远端 Unix socket

保留 WebSocket 作为业务协议，不另造业务 RPC。远程模式下 backend 额外（或改为）监听私有 Unix socket：所在目录 0700、socket 0600，路径由 uid 和规范化 ARGON_HOME 派生，注意 108 字节长度上限。`bridge` 子命令只做 stdio ↔ socket 的字节转发，不解析帧。SSH 与 WSL 用同一条路径，首版不做 TCP 端口隧道（SSH 参数使用 `-oClearAllForwardings=yes`）。选择理由：

- **多用户主机**：远端 loopback TCP 端口对同机所有用户可达，只剩 token 一道防线；多个用户或多个 ARGON_HOME 还会争抢端口。Unix socket 由文件权限隔离。
- **Host 校验**：DNS rebinding 的前提是浏览器能连到监听地址，Unix socket 不存在这个前提，因此该入口不做 Host/Origin 检查；TCP 入口的 Host、Origin、token 检查保持原样，不放宽。token 仍作为纵深防御保留在 Unix socket 入口上。
- **加固 sshd**：常见的 `AllowTcpForwarding no` 会让端口隧道不可用，stdio 不受影响。
- **WSL**：`wsl.exe` 的 stdio 直接接入，免去 NAT / mirrored 网络模式、Windows→WSL localhost 转发和多发行版端口冲突问题。

main 端把 SSH / wsl.exe 子进程的 stdio 包成 Duplex，用 `ws` 的 `createConnection` 选项让 WS 客户端握手直接跑在这条流上；远端 backend 的 http server 对 Unix socket 收到的是标准 WS upgrade，复用现有 handler、事件回放和 InteractionBroker。renderer 连接 main 提供的受控本地 WS 入口，该入口精确校验本地 Host、Origin 和临时 token，并把消息转发给对应的远端连接；token 不出现在日志或进程命令行中。直连 WS/WSS 的显式部署（daemon 模式）单独配置精确入口和认证，属于后续扩展。

### 大消息与心跳

现有 WS `maxPayload` 为 64 MiB，`files.upload` 和 `tools.upload` 以单帧 base64 发送，会话快照、`fs.readFile`、`sessions.getImages` 也可能很大。慢速 SSH 上一个大帧会堵住其后的事件和心跳，导致误判半开连接（Percho 为此做了 48 KiB 分块和控制帧优先队列）。Argon 首版要求：

- **分层存活检测**：三层各自独立，不能互相替代。**现状：协议和 `WsAgentClient` 目前都没有任何心跳**，只有请求超时（默认 60s）和 `onclose` 后的退避重连；半开连接要等 TCP 自己超时才会发现。因此心跳需要新做，不是沿用。
  - main ↔ 远端 backend（经 SSH / WSL stdio）：main 用 `ws` 的 ping 帧（Node 端可见），超时以“最近收到任意字节”计算，而不是只看 pong；阈值考虑链路吞吐。浏览器 WebSocket 看不到 ping 帧，也看不到未完成消息的字节进度，所以这一层只能放在 Node 端。
  - renderer ↔ main 本地入口（以及本机 / 纯 web 直连 backend）：新增应用层控制帧 `ClientFrame { kind: "ping"; nonce }` / `ServerFrame { kind: "pong"; nonce }`，由客户端发起（建议 15s 间隔、连续 3 次无响应判定断线，主动 close 后走现有重连）。收到任何帧都重置计时，避免大帧传输期间误判。backend 侧同时用 ws ping 清理死连接，但这只影响连接资源，不影响会话和待决交互（边界 6）。远端链路状态由 main 作为连接状态事件上报，不靠 renderer 的心跳推断。
  - 单个 RPC：保留现有请求超时，传输存活不代表某个请求会返回。
- `files.upload` 改为分块上传；发送端按 `bufferedAmount` 做背压，避免在 main 或 backend 无界堆积。
- 为单条消息设上限，但不能让超限导致会话打不开或无法重连：会话快照与历史要支持分页或分块加载（图片已经由 `sessions.getImages` 按需获取），`fs.readFile` 等结果超限时返回“过大”。具体切分方式在 3.1 原型中确定，并保证 reducer 和 SessionMirror 的语义不变。

## 连接与环境身份

连接资料属于桌面端，与 backend 数据分开保存。至少区分：

- `connectionId`：本机收藏记录，包含 SSH alias 或 WSL 发行版、用户及显示名。
- `environmentId`：backend 在 ARGON_HOME 持久化的身份；同一服务经不同入口连接仍是同一环境。
- `instanceId`：每次 backend 启动生成，用于识别进程重启和失效回执。**协议里目前没有**，现在只能靠 seq 归零间接判断 backend 重启（边界 5）。新增到 `welcome` 帧（不放 `EnvironmentInfo`，后者描述环境而不是进程），mirror 重开会话的判断改为以 instanceId 变化为准，seq 归零作为兜底。
- `generation`：每次客户端连接/切换递增，用于丢弃旧连接的事件和异步返回。

连接记录绑定已核验的目标地址/用户及环境身份。SSH alias 被改指向另一台机器、发行版重建或 ARGON_HOME 替换时，不把新环境当作旧项目的所有者；显示身份变化并要求用户重新确认归属。删除收藏不删除远端文件或会话。环境 ID 是归属标识，不代替 SSH 主机认证或 token。

握手校验协议版本及所需能力，不需要照搬 Percho 的 IPC 方法表。**现状**：`server.ts` 要求 `protocolVersion` 严格相等（当前为 2），不等就发 `fatal`，客户端进入 failed。本机桌面同包发布，这样没问题；远端则意味着桌面每次协议升级都必须升级远端，而升级又要先停服务、等任务结束，和“兼容版本直接复用”矛盾。版本策略改为：

- **向后兼容的改动不升版本**：新增方法、新增可选字段、新增事件类型。客户端必须容忍未知事件和字段（reducer 对未知事件保持状态不变，这一点要有测试）。
- **能力声明**：`welcome` 增加 `capabilities: string[]`（例如 `upload.chunked`、`snapshot.paged`），客户端按能力启用功能，缺失时降级或提示“远端版本过旧，升级后可用”，不靠比较 argonVersion。
- **破坏性改动才升 `PROTOCOL_VERSION`**：backend 声明 `minProtocolVersion`，接受 `[min, current]` 范围内的客户端；桌面至少支持上一个协议版本的 backend。超出范围时返回带两边版本号的专用错误（不是笼统的 `fatal`），UI 显示“需要升级远端”，由用户决定何时升级，忙碌时不强制。
- 本机 backend 与桌面同版本，不受此影响；纯 web 客户端同样遵守上述规则。

## SSH 与 WSL

### SSH

使用系统 OpenSSH 和已有 Host alias，复用密钥/ssh-agent 认证及 ProxyJump 等配置。用 `ssh -G <alias>` 解析实际生效的 hostname/user/port 作为身份绑定依据。Percho 固定 `-oControlMaster=no -oControlPath=none` 以隔离连接；Argon 可以考虑沿用用户自己的 ControlMaster 以加快重连，但需在原型中确认复用连接被关闭时 bridge 的行为，再决定默认值。第一版要求用户事先在终端完成主机指纹确认和非交互认证；不保存 SSH 密码、不跳过主机校验、不默认转发 agent（后续 GUI 内新增主机、指纹确认与密码引导免密方案草案见 [ssh-onboarding.md](ssh-onboarding.md)）。别名发现只读配置，不为列出候选执行 Match exec 或连接服务器；实际连接使用用户选中的配置。

探测目标 OS、CPU、libc、私有安装目录和已有服务；安装前再次核验目标身份。由于随包带 Node，探测不能像 Percho 那样用 `node -e`：探测脚本必须是纯 POSIX sh（`uname -s/-m`、`getconf GNU_LIBC_VERSION`、`command -v`、`$HOME` 的 realpath、已安装版本、socket 是否可达、logind linger 状态），且不创建目录、不启动 runtime。设置 SSH 超时/保活，同时做应用握手与心跳，不能把 SSH 进程仍在运行当成 backend 可用。失败区分网络、认证、主机密钥、平台不支持、版本不兼容和服务占用。

### WSL

仅 Windows 桌面提供专门入口。通过 `wsl.exe` 列出发行版，显式选择发行版和 Linux 用户，在其中启动同一 Linux runtime；不要求发行版安装 sshd。路径全部按 Linux 解释，不能把 Windows 路径或 UNC 路径直接当作项目路径。

传输与 SSH 相同：`wsl.exe -d <distro> -u <user> -- <runtime> bridge` 的 stdio 接远端 Unix socket，不依赖 Windows → WSL 的 localhost 转发，因此 NAT / mirrored 模式和多发行版端口冲突不影响连接。仍需实机验收：wsl.exe 的 stdio 二进制透明性（换行、编码，属于原型门槛）、发行版空闲自动关闭（`vmIdleTimeout`）对常驻服务的影响、WSL 停止/重启。WSL 停止属于主机停止，不属于普通客户端断线。

## 安装、升级与进程所有权

初版运行包目标为 glibc Linux x64/arm64，覆盖服务器与常见 WSL；其他远端平台和 musl 支持后续扩展。最低 glibc 和系统库版本需根据实际 Node、原生依赖及打包验收确定，不能直接照搬 Percho 的 2.35。

运行包计划包含固定版本 Node、backend/shared、生产依赖、pi 补丁、worker/WASM、必要资源及 rg/fd。Bun 等按需运行时也要纳入离线验收：若仍需下载，则明确为未满足离线能力，不能宣称全部功能离线就绪。构建使用目标平台依赖和锁文件，不复制 macOS/Windows 桌面的 node_modules；bootstrap 不能依赖目标预装 Node。

安装分两阶段：第一阶段是随桌面分发的 POSIX sh 脚本，取得安装锁后把 Node 归档写入私有暂存目录，用 `sha256sum` 校验大小和摘要再解包；第二阶段用这份 Node 运行安装器，完成运行包的安全解包、候选离线检查和原子发布。远端必须具备的基础命令：`sh`、`tar`、`gzip`、`sha256sum`、`flock`、`setsid`（util-linux / coreutils）；缺失时探测阶段就报“环境不满足”，不自动安装系统包。

桌面下载固定发行清单对应的包并核验版本、大小、SHA-256，再上传目标私有目录。沿用 ARGON_HOME 的 agent 和配置布局，新增 releases、staging、run、logs 等运行时目录；不改写项目文件，也不复制本机 provider 凭据。

- releases 使用不可变版本目录；相同版本不同摘要拒绝覆盖。安全解包到临时目录，拒绝路径穿越、危险链接及超限内容，候选检查通过后原子切换启动指针。
- 同一规范化 ARGON_HOME 只允许一个 backend 所有者；启动和安装要有竞争保护。使用操作系统生命周期锁或等价机制，不能只相信 PID 文件或 socket 存在与否。Node 没有 flock，可参照 Percho：打开锁文件后 spawn `flock -n 3` 并把 fd 传给它，锁挂在共享的 open file description 上，进程退出由内核释放。打开锁文件用 `O_NOFOLLOW` 并校验属主和权限；只有持锁进程可以删除残留 socket。
- 服务心跳时核对锁文件 inode 未被替换（Percho 的 `ownerIsCurrent`），被替换即自停。
- stop 收尾直接退出进程，而不是只关闭 server：pi 扩展可能留下计时器或子进程，不能在所有者锁释放后继续运行。
- 已有服务不可达且所有权未释放时，不启动第二份、不清理其运行目录。
- 连接、断开、停止服务是不同动作。升级不自动中断任务；停止需等 runtime.dispose()、MCP 等子进程清理和真实进程退出，随后重新获取安装/所有者锁才能切换。
- 停止 ACK、SSH 退出或 socket 消失不足以证明服务停止。超时显示“停止未确认”；失败保留旧包和数据，不自动降级重放任务。跨版本数据兼容性未确认时也不能盲目回滚。

## UI、恢复与操作结果

环境选择入口展示本机/WSL/服务器和连接状态。首版只有一个活动环境视图，切换释放旧连接但不停止旧服务；不承诺未连接环境的实时通知。手动断开抑制本轮自动重连，重启时至多尝试最后选择的环境，不能遍历收藏或后台自动安装。

项目、草稿、最后会话、文件面板、模型和设置缓存按环境隔离。切换时取消或隔离旧请求，所有异步结果校验 generation，不能只在 session 事件处过滤。界面语言、字体等客户端偏好仍属于本机。断线显示原环境和重连状态，不自动回退到本机。

重连顺序是身份/实例核验、会话回放或快照、待决交互同步，再允许新的写操作。InteractionBroker 继续保证首次回答有效；过期审批不能作为新请求重发。增加应用级心跳以识别半开连接，旧连接失效不应影响远端任务。

网络中断可能发生在服务已经执行但客户端尚未收到响应之间。保留 prompt 的 clientMessageId 幂等机制，但要清楚它的寿命：`promptResults` 存在每个 `ManagedSession` 实例的内存里（`managed-session.ts`），会话 unload、backend 重启后即丢失；prompt 失败时条目被删除，允许重发；同一实例内也只保留最近 200 条（`IDEMPOTENCY_CACHE_SIZE`），超出后淘汰最早的条目。因此“实例和会话都没变”不等于幂等记录仍在：未确认的 prompt 默认不自动重放，只在短时间内的传输层重发（同一连接、请求刚发出）依赖去重。其他有副作用的方法也要明确重试语义。第一版至少展示“结果未知”、提供状态核对，并禁止透明自动重放；可查询操作回执作为后续增强。回执缺失/过期不代表未执行，不宣称跨崩溃 exactly-once。

多人控制租约、接管和只读旁观暂缓。保留现有多客户端语义，明确 UI 的单环境视图不代表服务排他锁；首版必须保证重复审批不重复生效，服务停止/升级有真实所有权校验。若以后引入控制租约，需同时处理旧连接 fencing 和半开连接释放。

## 执行环境与本机边界

常驻服务由非交互 SSH 启动，拿不到用户登录 shell 的 PATH 和环境（nvm、pyenv、conda、`~/.profile` 中的导出），agent 的 bash 工具会找不到项目自己的 node / python。`$SHELL -lc` 不够：非交互 login shell 不保证执行交互初始化，常见的 `.bashrc` 在非交互时会提前返回。复用现有 `backend/src/shell-environment.ts` 的机制：`-ilc` 启动、输出分隔符、超时、过滤 `ARGON_` / `PI_` / `NODE_OPTIONS` 等启动配置变量，诊断中不包含 shell 输出（可能含凭据）。它目前只给桌面启动用，远程 start 时同样调用一次，失败回退并在连接详情中提示，允许按环境覆盖。

边界：启动时读取一次环境，不等于进入每个项目时自动激活该项目的 nvm / conda / venv（例如 `.nvmrc`、`environment.yml`）。首版不做按项目激活；需要时由用户在项目设置中指定，或在后续单独设计。Percho 只保证它自己的 Node 在非交互环境可执行，也没有解决这一问题。

远端模式下本机与远端的边界：

- 输入框附件、粘贴和拖拽的本地文件一律通过 `files.upload` 以字节上传，不能把本机路径当作远端路径传给 agent。
- 对话中的文件路径属于远端，只能显示或经 `fs.readFile` 读取，不能用本机 `shell.openPath` 打开。
- 对话里的 `http://localhost:<port>` 指向远端的 dev server，点开会打开本机的 localhost。首版至少提示该链接属于远端；按需端口转发列入后续扩展。

## 凭据、OAuth 与权限

provider、MCP、扩展和项目设置由所属 backend 保存；桌面只保存连接资料，持久化 token 使用平台安全存储，避免普通配置明文落盘。运行时发现信息和认证材料分开处理。

API key 沿用环境内配置。Argon 已有 `auth.login / auth.respond` 流程 API，认证在 backend 内在线完成，不照搬 Percho“先停服务、再跑同版 auth CLI”的做法；远程只需额外解决回调地址问题。模型与 MCP OAuth 逐项检查回调监听位置：本机浏览器的 localhost 不等于远端 localhost；按 provider 支持情况选择回调隧道、设备码或手动授权，不假定所有 provider 通用。需要离线 CLI 维护凭据时，必须避免与运行中的 ModelRuntime 并发写入。

权限能力以远端 `EnvironmentInfo.sandbox`（`SandboxSupport`）为准。当前 Linux/WSL 仍只有 Run everything，远程支持本身不等于新增 Linux 沙箱；界面必须显示实际能力，Linux 沙箱沿用单独路线图。

## Percho 对照与借鉴

检查对象：本机 `~/Code/percho`，提交 `e45824bd8974043fc573c9fcc219bf97756936cc`，2026-11-29 工作树干净。以下为源码和文档审阅，未运行其远程验收。源码链接固定到该提交。

| 主题           | Percho 当前实现                                                           | Argon 采用方式                                                          |
| -------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 进程与传输     | start 拉起 detached 服务；SSH bridge 在 stdio 与私有 Unix socket 间转发   | 采用 stdio bridge + Unix socket；WS 握手跑在 stdio 上，不迁移其业务 RPC |
| 大消息         | 48 KiB 分块，控制帧优先队列，64 MiB 上限                                  | 心跳按任意字节计时，上传分块，背压                                      |
| 锁             | spawn `flock -n 3` 传 fd；心跳核对锁 inode；stop 后退出进程               | 照搬机制                                                                |
| 身份与迟到事件 | connectionId、environmentId、instanceId、epoch/generation，预检后再次核验 | 纳入连接身份和切换隔离设计                                              |
| 停止与升级     | 生命周期 owner lock、install lock、wait-stopped，拒绝覆盖在用运行包       | 纳入首版，避免双实例及停止误判                                          |
| 结果不确定     | 内存 MutationBook 回执和序号高水位；过期回执不重放                        | 首版明确未知结果与禁止盲目重试，再按需要扩展回执                        |
| 半开连接       | 应用 ping/pong，单控制者与 epoch fencing                                  | 采用心跳；控制租约及接管暂缓                                            |
| 环境 UI        | 本机与一台服务器同时在线并混合展示                                        | 首版采用单个活动环境视图，降低缓存与路由复杂度                          |
| 运行包         | glibc Linux x64/arm64；外置 Node；隔离构建、仓库外离线验包                | 借鉴验包方式；计划随包带 Node，降低服务器/WSL 安装门槛                  |
| 登录与 WSL     | 远端 auth CLI 要求先停服务；未发现专门 WSL 接入实现                       | 用现有 auth 流程 API 在线认证；WSL 复用 stdio bridge                    |
| 控制者         | 第二个连接 attach 直接返回 BUSY；每个 epoch 的 mutation 序号表            | 不采用：保留多客户端，首版用 clientMessageId + 结果未知                 |
| 探测/安装      | `node -e` 探测，远端 Node 运行内联安装器                                  | 改为 sh 探测 + 两阶段安装（因随包带 Node）                              |

依据：

- [SSH 行为说明](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/docs/ssh-remote.md)、[运行包构建与安装](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/docs/build-release.md)。
- [start / bridge / wait-stopped](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/cli.ts)、[SSH 连接及身份检查](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/ssh.ts)。
- [服务所有权与心跳](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/server.ts)、[锁实现](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/paths.ts)、[安装器](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/install-script.ts)。
- [操作回执](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/backend/src/runtime/mutations.ts)、[连接类型](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/shared/src/remote-runtime.ts)、[迟到事件过滤](https://github.com/Jaxton07/percho/blob/e45824bd8974043fc573c9fcc219bf97756936cc/packages/desktop/src/preload/remote-event-gate.ts)。

本次只借鉴机制，未复制 Percho 代码。未来部分引入第三方代码仍遵守 D18。

## 已定方案（2026-11-29）

原“待定问题”一节的结论如下，正文与此冲突时以本节为准。

### 参照 VS Code Remote

审阅对象：`microsoft/vscode` 的 `src/vs/base/parts/ipc/common/ipc.net.ts`（`PersistentProtocol`）及 Remote-SSH 排障文档。

| 主题     | VS Code 做法                                                                                        | Argon 取舍                                                                                             |
| -------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 心跳     | 双方每 5s 发 KeepAlive；20s 内**没收到任何数据**才算超时；事件循环高负载（LoadEstimator）时跳过判定 | 照搬 5s / 20s 和“任何数据都算”；浏览器端用“计时器自身是否迟到”代替负载估计（休眠、后台节流时不判超时） |
| 断线恢复 | 消息带 id/ack，重连后重发未确认消息；宽限 3 小时后关闭扩展宿主                                      | 会话事件已有 seq 回放（边界 5），不另加 ack；远端任务不随宽限期结束，常驻服务独立于连接                |
| 大消息   | 协议层不分块，一条消息一帧；文件读写在上层按流分块；无优先级、无按缓冲区大小的背压                  | 同样不在帧层分块：上传改为分块方法；main ↔ 远端开 permessage-deflate；快照分页改为“实测需要再做”       |
| 传输     | 默认远端 127.0.0.1 随机端口 + SSH 端口转发 + 连接 token；可选改为 Unix socket                       | 用 stdio bridge + Unix socket：`AllowTcpForwarding no` 下仍可用，同机其他用户连不上                    |
| 版本     | 客户端与 server 按 commit 严格一致，不同版本并排安装在 `~/.vscode-server/bin/<commit>`              | 不能并排：一个 ARGON_HOME 只有一个持有会话的 backend。改为兼容范围 + 能力声明（见下）                  |
| 安装     | 默认远端自己下载 server（需要远端联网），可改为本机下载后上传                                       | 本机按需下载、校验后经 SSH stdin 上传；远端无需联网。远端直接下载作为后续优化                          |

### 1. main 本地入口

- main **终结 WS**，且**每个 renderer 连接对应一条独立的远端连接**：renderer 连上本地入口时，main 新起一个 bridge 进程（3.2 起为 `ssh … bridge`），在其 stdio 上建立到远端的 WS，再逐帧转发。只改写 `hello` 的 token；`ping` 由 main 直接回 `pong`（只代表本地链路），不转发。
- renderer 断开时 main 关闭对应的远端 WS 和 bridge 进程；远端链路失效（按任意字节计时 5s / 20s）时 main 关闭 renderer 连接，renderer 走现有重连逻辑，从而建立一条新的远端连接。旧连接的数据不可能串到新连接上，代次隔离由连接本身保证，不需要在帧里加 generation。代价是每次重连都要重新握手 SSH（约 1–3 秒），ControlMaster 复用作为后续优化。
- 本地入口监听 127.0.0.1 随机端口，精确校验 Host、Origin，并校验 main 生成的临时 token；路径 `/c/<connectionId>` 指定连接。
- 远端 token 由远端 `start` 生成并写入远端私有目录（0600），`start` 的 JSON 输出带回给 main，只保存在 main 内存中，本机不落盘。
- 本机 utilityProcess backend 保持直连，不经过本地入口。
- main 侧的 bridge 客户端、本地入口和链路心跳写成**不依赖 Electron 的 Node 模块**（`packages/backend/src/remote/`），desktop 只负责调用；`npm run dev` 和测试可以直接使用。
- main ↔ 远端 WS 启用 permessage-deflate（阈值 1 KiB）。会话快照和工具输出都是 JSON 文本，压缩后通常只剩几分之一，可以缓解慢链路上的大消息问题。

### 2. 切换环境

整页重载：main 为目标环境准备本地入口和临时 token，然后用新的 `#token=…&backend=…` 重新 loadURL。renderer 的全部状态随页面丢弃。切换之前必须持久化的只有输入框草稿：改为按 `environmentId + sessionPath` 存入 localStorage（新会话还没有路径时按 `environmentId + cwd`）。侧栏宽度、主题、字体、折叠方式、语言属于客户端偏好，不按环境区分。

### 3. 大消息

- **上传**：`files.uploadBegin / uploadChunk / uploadCommit / uploadAbort`（能力 `upload.chunked`）。backend 决定块大小（512 KiB），客户端按顺序一次发一块并等待响应，以此作为背压，不需要读 `bufferedAmount`。offset 不匹配时返回 `conflict` 和已收到的字节数，客户端据此续传。空闲 10 分钟的上传会被丢弃。旧的 `files.upload` 保留，供不支持该能力的 backend 使用。
- **`tools.upload`**：远端运行包自带 rg/fd，所以不做分块。
- **快照分页**：先不做。3.2 原型时用慢链路（`tc` 限速）加真实长会话，实测“快照大小（压缩后）/ 打开时间”；超过 2 MB 或打开超过 5 秒，再按原设计做 `sessions.history` 分页。

### 4. 心跳与超时参数

| 链路                           | 机制                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| renderer ↔ main / 直连 backend | 应用层 `ping`/`pong`（能力 `heartbeat`），每 5s 一次，20s 内没收到任何帧就以 4000 关闭并重连；计时器迟到超过 10s 时本轮不判定 |
| main ↔ 远端                    | ws ping，每 5s 一次，按收到的任意字节计时，20s 判定失效                                                                       |
| backend 清理                   | 每 30s 发一次 ws ping，两轮没有回应就 terminate。只释放连接资源，不影响会话和待决交互                                         |
| 单个 RPC                       | 沿用现有请求超时                                                                                                              |

### 5. 版本兼容

- `PROTOCOL_VERSION` + `MIN_PROTOCOL_VERSION`，两端的 `[min, version]` 区间有交集即可连接。不兼容时返回 `protocol_mismatch` 及 `mismatch`（双方版本号和应升级的一方），UI 提示“需要升级远端”或“需要升级桌面”。
- `welcome` 增加 `instanceId` 和 `capabilities`。客户端只在对方声明了某项能力时才使用该功能。mirror 发现 instanceId 变化时，按 sessionPath 重新打开会话。
- reducer 遇到未知事件保持原状态，客户端忽略未知帧和未知字段。
- **改协议时的判断规则**（已写入 CLAUDE.md 边界 2）：新增方法、可选字段、事件类型或能力，不升版本。修改或删除已有字段的含义、把可选字段改为必填、改变已有方法的语义或时序，就必须升 `PROTOCOL_VERSION`；只有不再兼容旧协议时才提高 `MIN_PROTOCOL_VERSION`。拿不准时按破坏性改动处理。

### 6. 无 SSH 时的联调

backend 增加 Unix socket 监听模式，运行时 CLI 先实现 `bridge` 子命令。开发时 main 或独立的开发脚本在本地运行 `<runtime> bridge --socket <path>`，走与 SSH 完全相同的链路。开发入口只通过环境变量开启，preload 不接受任意命令。

### 7. runtime CLI 约定（3.2 前细化）

- 子命令：`start`、`status`、`stop`、`wait-stopped`、`bridge`；探测用纯 sh，不作为子命令。
- 公共参数：`--home <ARGON_HOME>`，socket 路径由 home 和 uid 派生，`bridge` 额外允许 `--socket` 覆盖。
- 输出：除 `bridge` 外，stdout 只输出一行 JSON（`{ ok, … }` 或 `{ ok: false, code, message }`），日志写 stderr 或私有日志文件；`bridge` 的 stdout 就是数据通道。
- 退出码：0 成功；2 参数错误；3 已有服务不可达且锁未释放；4 版本或平台不兼容；5 锁冲突；6 超时；1 其他错误。

### 8. 运行包与安装

- 按需下载：CI 按 x64/arm64 构建，发布地址为 GitHub Releases。清单（版本、文件、大小、SHA-256）用 Ed25519 签名，公钥随桌面发布；桌面下载后校验并缓存在本机。
- 上传：`ssh … sh -c 'cat > staging/…'` 经 stdin 传输，支持断点续传（先查询已有字节数）。WSL 同样经 stdin 流式传输桌面缓存，复用背压与断点续传，不依赖 `/mnt/<drive>` 自动挂载。
- 开发模式：`npm run remote:dev-deploy <alias>` 用 rsync 同步源码，远端已装 Node 后用 tsx 运行。仅供开发，不进发行流程。

### 9. 同机共用 ARGON_HOME

本机桌面启动 utilityProcess 之前，先探测所有者锁和 socket：socket 可连就作为“本机”环境连接现有服务；锁被占用但 socket 不可达时，按“已有服务不可达”处理，不另起一份。这部分在 3.2 实现，3.1 阶段本机路径不变。

### 10. OAuth

首版统一使用手动粘贴回调 URL 或授权码（auth 流程 API 已有 prompt/respond）。3.2 验收前核查 pi 各 provider 的实现，确认都能走手动输入；不支持的 provider 在远端环境里标为“暂不支持登录，请改用 API key”。回调隧道作为后续增强。

核查结论（2026-11-29，pi 1.7.0）：pi-ai 的 OAuth 统一经 `callback-server.js` 让本地回调与手动输入竞争（`manual_code` prompt），远端 backend 上回调监听在远端 localhost、浏览器跳转失败，用户粘贴地址栏 URL 即可完成。Anthropic 另有 copy-code 回调页；OpenAI Codex、GitHub Copilot、xAI、Kimi、Meta、Radius 有设备码流程，不依赖回调。MCP 登录（pi-mcp `waitForLoopbackSignIn`）同样支持粘贴重定向 URL，Argon 经 `oauth` 交互卡片收集。因此内置 provider 都无需标“暂不支持”；magpie 插件 provider 由插件实现，需逐个实测。界面上，远端环境的 `manual_code` 输入和 MCP `oauth` 卡片会说明“localhost 页面打不开属正常，复制地址栏完整网址”。2026-11-29 已完成 OpenAI Codex 浏览器 OAuth 的真实账号验收，详见第 18 节；其他 provider、设备码与 MCP 仍待验收。

### 11. Windows

Windows 首版只支持 WSL，不支持通过 SSH 连接服务器（Windows 自带 `ssh.exe` 的差异较多）。

### 12. 其他小项

- backend 监听模式二选一：本机用 TCP（保持现状），远程常驻服务只监听 Unix socket，不同时开两个入口。
- SSH ControlMaster：首版固定 `-oControlMaster=no -oControlPath=none`，复用连接作为后续优化，先用原型验证。
- 有副作用的请求断线后不自动重发；prompt 在发出后连接断开的，界面标记为“结果未知”，提供“刷新状态”入口，由用户决定是否重发。

### 13. 3.1 实施中的补充结论

- 验收中发现切换模型后 backend 直接改写自己的 `availableThinkingLevels` 而不发事件（违反边界 4），客户端的思考等级选项会停留在旧值。已改为 `thinking_level_changed` 携带可选的 `availableLevels`（兼容新增，不升协议版本）。
- 网关把 bridge 在 stderr 输出的单行 JSON 作为断线原因（例如 `unreachable: connect ENOENT …`）推给界面；其他 stderr（ssh 横幅等）只写日志，不展示。远端 WebSocket 通常先于 bridge 进程发现断开，所以网关最多等 1 秒 bridge 退出，再取原因。
- 目标身份变化检测（SSH alias 改指向另一台机器、发行版重建）放到 3.2，与 `ssh -G` 解析出的目标一起绑定到连接记录。

### 14. 3.2 远端布局与运行时 CLI 契约

3.2 分两个里程碑：先用源码开发部署打通“经 SSH 连上远端”的整条链路（运行时 CLI、Docker sshd 测试机、desktop SSH 连接），再做带 Node 的运行包、签名清单与两阶段安装。两者共用下面的布局和 CLI，开发部署只是把 `current` 指向一个用源码运行的启动器。

**远端目录**（`ARGON_HOME`，默认 `~/.argon`；首版只支持默认位置）：

| 路径                           | 内容                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `releases/<version>/bin/argon` | 启动器（POSIX sh），运行该版本自带的 Node 和 backend；开发部署为 `releases/dev/bin/argon`，用远端已装 Node + tsx 跑源码 |
| `current`                      | 指向 `releases/<version>` 的符号链接，以“新建临时链接再 rename”原子切换                                                 |
| `run/`（0700）                 | `owner.lock`（所有者锁）、`token`（0600）、`service.json`（pid、version、mode、persistent、socket、startedAt）          |
| `logs/backend.log`             | 服务的 stdout/stderr；超过 10 MB 时轮转为 `backend.log.1`，只保留一份                                                   |
| socket                         | `defaultSocketPath(ARGON_HOME, uid)`（`$XDG_RUNTIME_DIR/argon/` 或 `$TMPDIR/argon-<uid>/`）                             |

desktop 一律以 `.argon/current/bin/argon <命令>` 调用（ssh 的初始目录就是 `$HOME`，不依赖远端 shell 的变量展开）。

**CLI**：除 `bridge` 外，stdout 只输出一行 JSON：成功 `{ "ok": true, … }`，失败 `{ "ok": false, "code", "message" }`。日志写 stderr。退出码：0 成功；1 其他错误；2 参数错误；3 已有服务不可达且锁未释放（`unreachable`）；4 平台或版本不兼容（`unsupported`）；5 锁冲突（`locked`）；6 超时（`timeout`）。

| 命令                         | 行为与输出                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                    | `{ ok, version, protocolVersion, minProtocolVersion, platform, arch }`；不碰锁和服务，用于连接前的兼容检查                                                                                                                                                                                                                                                                  |
| `start`                      | 有可达服务就复用；否则按探测结果以 systemd transient unit 或 detached 进程启动 `serve`，等 socket 可连且 `service.json` 写好（30 s 超时）。输出 `{ ok, reused, token, socket, pid, version, protocolVersion, minProtocolVersion, mode: "systemd" \| "detached", persistent, warning? }`。`persistent: false` + `warning: "kill-user-processes"` 表示断开 SSH 后服务会被清理 |
| `serve`（内部）              | 持有所有者锁直到退出；拿不到锁退出 5。启动时用 `shell-environment.ts` 解析一次登录 shell 环境；每次启动生成新 token 写入 `run/token`；以 socket 模式运行 backend；每 5 s 核对锁文件 inode，被替换即自停；SIGTERM 时 `runtime.dispose()` 后退出进程                                                                                                                          |
| `status`                     | `{ ok, running, reachable, pid?, version?, mode?, persistent? }`，只读                                                                                                                                                                                                                                                                                                      |
| `stop`                       | 核对服务确实持锁后向其 pid 发 SIGTERM，输出 `{ ok, stopping }`；不等待                                                                                                                                                                                                                                                                                                      |
| `wait-stopped [--timeout s]` | 等到能拿到所有者锁（即服务进程真正退出），`{ ok, stopped: true }`；超时退出 6                                                                                                                                                                                                                                                                                               |
| `bridge`                     | 已实现（3.1）                                                                                                                                                                                                                                                                                                                                                               |

**token 获取**：desktop 每次建立远端连接（含重连）都先执行一次 `ssh <alias> .argon/current/bin/argon start`，用返回的 token 再起 `bridge`。这样服务在主机重启后会被自动拉起，token 随服务实例更换也不会过期；代价是每次重连多一次 SSH 握手，ControlMaster 复用作为后续优化。token 只在 main 内存中。

**所有者锁**：Linux 用 util-linux `flock -n 3`（把锁文件 fd 传给子进程，锁挂在共享的 open file description 上，进程退出由内核释放）；没有 `flock` 时退回 `perl -e 'flock'`（macOS 开发与测试用）。锁文件以 `O_NOFOLLOW` 打开并校验属主与权限。

**启动方式探测**（Linux）：`systemctl --user` 可用且 `loginctl show-user $USER -p Linger` 为 yes → `systemd-run --user --unit=argon-<home hash> --collect`；否则读 `loginctl show-session`/logind 配置判断 `KillUserProcesses`：为 no 或无法判断 → detached（`setsid`）；为 yes → 仍以 detached 启动，但 `persistent: false` 并给出 `warning`。macOS（仅开发）→ detached。

**开发部署**：`npm run remote:dev-deploy -- <alias>` 用 rsync 同步源码到远端 `~/.argon-dev/repo`（排除 node_modules、.git、构建产物），`package-lock.json` 变化时在远端 `npm ci`，写入 `releases/dev/bin/argon` 并把 `current` 指向它。只供开发，要求远端已装 Node 24+。

**测试机**：`npm run ssh-testbed -- up|down` 用 Docker 起 Debian + sshd（`AllowTcpForwarding no`、精简 PATH、util-linux、Node 24 仅供开发部署），生成独立密钥和 `~/.argon-testbed/ssh_config`（Host `argon-testbed`），不改用户的 `~/.ssh/config`。desktop 开发版读取 `ARGON_SSH_CONFIG` 时给 ssh 加 `-F`（打包版忽略）。

### 15. 3.2 第一阶段（经 SSH 连通）实测结论

2026-11-29 在 Docker sshd 测试机（Debian bookworm arm64，`AllowTcpForwarding no`）上用开发部署实测：

- 每次连接先 `start` 再 `bridge`：服务在 SSH 会话结束后继续运行（父进程为 1、自成会话）；第二次 `start` 复用同一服务和 token；`stop` + `wait-stopped` 后，desktop 的自动重连会经 `start` 拉起新服务并连回。
- 服务以登录 shell 环境运行：测试机上 node 只在 `/etc/profile.d` 加入的 PATH 里，非交互 ssh 看不到，服务的环境里有。`/proc/<pid>/environ` 只反映启动时的环境，不能用来核对。
- 失败分类在界面上可用：远端没有 `current/bin/argon` → runtime_missing（给出部署命令）；HostName 改为 `localhost` → identity_changed（显示之前 / 现在的目标，需确认）；确认后因 known_hosts 里没有 `localhost` 的指纹 → host_key，Argon 不会自行接受。
- 测试机脚本踩到的坑：OpenSSH 10.5 的 `ssh-keyscan` 会把 `# host SSH-2.0-…` 注释行也输出到 stdout，比对指纹前要过滤。
- 未验证：systemd transient unit 与 `KillUserProcesses=yes` 下的行为（需要完整 systemd VM）；限速选项；真实模型经 SSH 的长任务（`smoke:remote` 目前走本机 socket）。

### 16. 运行包、发行清单与安装契约（3.2 第二阶段）

**版本**：运行包版本 = desktop 的 `package.json` 版本（Release 流程以它打 tag）。构建时注入 `ARGON_VERSION`；源码直接运行（含开发部署）时为 `dev`。远端版本为 `dev` 时 desktop 不提示更新。

**运行包** `argon-runtime-<version>-linux-<x64|arm64>.tar.gz`，唯一顶层目录 `argon-<version>/`：

| 路径                   | 内容                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bin/argon`            | POSIX sh 启动器：`exec "$dir/node/bin/node" "$dir/app/main.mjs" "$@"`，并设置 `ARGON_BUNDLED_TOOLS="$dir/tools"`                                                                   |
| `node/bin/node`        | 固定版本的官方 Node 24 linux 二进制（只取 `bin/node`，不含 npm / corepack / 头文件）                                                                                               |
| `app/`                 | backend + shared 编译出的 ESM（工作区代码打包，第三方依赖外置，与 desktop 的 backend 构建方式一致）、`node_modules`（目标平台 `npm ci` 后打补丁再 prune 掉 dev 依赖，去掉 `.bin`） |
| `tools/rg`、`tools/fd` | 按清单固定版本、校验过的目标平台二进制（D23）                                                                                                                                      |
| `installer.mjs`        | 第二阶段安装器：单文件，只用 Node 内置模块（源码在 `backend/src/remote/install/`）                                                                                                 |
| `BUILD.json`           | version、platform、arch、nodeVersion、glibcMin、gitCommit、builtAt                                                                                                                 |

包内**不允许任何符号链接或硬链接**（构建时校验），安装器遇到链接直接拒绝。`glibcMin` 取 Node 二进制和所有 `.node` 原生模块所需 GLIBC 符号版本的最大值（构建时用 `objdump -T` 统计，目标是不高于 2.28）。在对应架构的 `node:24-bookworm` 容器里构建，不复用 macOS / Windows 的 node_modules。Bun（magpie）仍需联网下载，不属于离线能力。

**发行清单** `argon-runtime-manifest.json` + `argon-runtime-manifest.json.sig`（对清单原始字节的 Ed25519 签名，base64）：

```json
{
	"schema": 1,
	"version": "0.1.5",
	"protocolVersion": 2,
	"minProtocolVersion": 2,
	"artifacts": [
		{
			"platform": "linux",
			"arch": "x64",
			"file": "argon-runtime-0.1.5-linux-x64.tar.gz",
			"size": 0,
			"sha256": "…",
			"glibcMin": "2.28",
			"nodeVersion": "24.x.y"
		}
	]
}
```

desktop 内置受信公钥列表（`packages/desktop/src/runtime-keys.ts`）。正式签名私钥只放在 CI secret（`ARGON_RUNTIME_SIGNING_KEY`）。开发版可用 `ARGON_RUNTIME_DIST=<目录>`（含清单、签名和包）和 `ARGON_RUNTIME_PUBKEY` 测试本地构建的包，打包版忽略这两个变量。正式版从 `https://github.com/arklee/argon-agent/releases/download/v<version>/` 下载，缓存在 `<userData>/runtime-cache/<version>/`。签名、大小或 SHA-256 任一不符就删除缓存、拒绝使用。

**安装流程**（desktop main 驱动，全部经 `ssh <alias>`，不依赖 scp/sftp）：

1. **探测**：`ssh <alias> sh -s` 执行随 desktop 分发的纯 POSIX sh 探测脚本（不创建目录、不启动任何东西），输出 `key=value` 行：`os`、`arch`、`glibc`、缺失的基础命令（`tar gzip sha256sum flock`）、`home`（realpath）、`current` 版本、已安装版本、服务 `status`（若 `current` 可运行）。不是 linux x64/arm64、glibc 低于 `glibcMin`、缺命令 → `unsupported`，给出原因，不上传。
2. **取包**：从缓存或下载，校验签名与摘要。
3. **上传（可续传）**：先查询远端 `~/.argon/staging/<file>.part` 的已有字节数，再 `ssh <alias> sh -c 'cat >> …part'` 从该偏移发送剩余字节，按字节报告进度。
4. **第一阶段（sh）**：`ssh <alias> sh -s -- <version> <file> <sha256> <size>` 执行引导脚本：`umask 077`；取 `run/install.lock`（`flock -n`，冲突退出 5）；校验大小和 `sha256sum`（失败删除 .part，退出 7 `corrupt`）；只解出 `argon-<v>/node/bin/node` 和 `argon-<v>/installer.mjs` 到 `staging/<v>.boot/`，确认两者都是普通文件；`exec` 第二阶段并把锁 fd 继承下去。
5. **第二阶段（Node 安装器）**：流式读取 tar.gz，安全解包到 `releases/.tmp-<v>-<随机>/`：拒绝绝对路径、`..`、前缀不是 `argon-<v>/` 的条目、任何链接或设备文件；限制总大小（≤ 2 GiB）和条目数（≤ 300k）；权限只保留可执行位（0755 / 0644）。然后做候选检查：运行 `<tmp>/bin/argon version`，版本须与清单一致。目标 `releases/<v>` 已存在时，如果 `.sha256` 相同就直接复用，不同就拒绝（退出 8 `conflict`，同版本不同摘要）。最后 rename 到 `releases/<v>`、写 `.sha256`，原子切换 `current`，清理 staging，输出一行 JSON `{ ok, version, activated, reused }`。
6. **旧版本清理**：只保留 `current` 指向的版本、上一个版本和正在运行的服务所用的版本（`service.json`）。

**升级与重启**：切换 `current` 不影响正在运行的服务（它继续使用自己的 `releases/<旧版本>`，安装器不会删除它），所以安装总是立即切换。新版本在服务下次启动时生效。desktop 发现远端服务版本旧于可用版本时，提示“有新版本”；用户确认后先“安装”，再“重启远端服务”（`stop` → `wait-stopped` → 重连，重连时 `start` 拉起新版本）。重启前提示会中断正在运行的任务，desktop 从不自动重启。`wait-stopped` 超时显示“停止未确认”，不切换、不重试。

### 17. 3.2 第二阶段（运行包与安装）实测结论

2026-11-29，本机（macOS arm64 + OrbStack）：

- **arm64 运行包**：86 MB，glibcMin 2.28，构建约 30 秒（有缓存）。pi-tui 自带全平台预编译模块，构建时只保留目标机器的 ELF（按 e_machine 判断），否则 `objdump` 读不了 Mach-O / PE，包也会更大。
- **离线冒烟**（`runtime:smoke`，`--network none` 的 debian:bookworm-slim、非 root）：探测 70 ms、安装 5.2 s、start 0.4 s，WebSocket 握手 + `sessions.create` + `fs.listDir` 通过；同包重装复用，篡改包被拒（退出 7）。
- **桌面端到端**（SSH 测试机，开发签名）：全新主机显示“未安装”与安装按钮；安装全程 6.2 s（本机上传快），完成后自动连上并报告版本；“重启远端服务”真实停掉旧进程并由重连拉起新进程，staging 已清理。
- 修正：还不知道远端架构时，desktop 原本只找 x64 的包，导致只有 arm64 包时不显示安装按钮；改为架构未知时任取一个包显示提示，探测后再选对应架构。
- 未验证：x64 包与 CI；慢链路下的续传（逻辑有单元测试）；真实的新旧版本升级（需要两个版本的包）；正式签名密钥尚未生成。

### 18. 3.2 第三阶段实测结论

2026-11-29：

- **注销后存活**（VMPal Ubuntu 26.04 arm64、systemd 259，`systemctl isolate multi-user.target` 去掉图形会话，经真实 sshd/PAM 登录，运行包经 `bootstrap.sh` 两阶段安装）：
  - 默认（`KillUserProcesses=no`、无 linger）→ detached，`persistent: true`。SSH 断开后会话进入 `closing`，logind 因 scope 内仍有进程而保留用户和 `/run/user/<uid>`，socket 一直可达；重新连接 `start` 复用同一服务。
  - `KillUserProcesses=yes`、无 linger → detached，`persistent: false` + `warning: "kill-user-processes"`；断开后服务被清理，下次连接重新拉起。
  - `KillUserProcesses=yes` + linger → `systemd-run --user` transient unit（`user@<uid>.service/app.slice/argon-<hash>.service`），断开后存活；`stop` + `wait-stopped` 正常收尾，unit 消失。
  - 注意：有图形登录会话时用户管理器和运行时目录一直存在，会掩盖无 linger 时的问题，验收必须在无其他会话的环境下做。
- **探测脚本**在 dash 下输出新增的 `linger`、`systemd_user`；desktop 目前只记日志，启动方式仍由 `start` 时的 `launch-mode` 决定。
- **同机共用 ARGON_HOME**（macOS 开发版，临时 ARGON_HOME）：先起常驻服务再开桌面 → 桌面经网关连接服务（`localMode: "service"`，不起内嵌 backend）；停掉服务 → 桌面拿到锁、起内嵌 backend 并重载；此时远端 `start` 返回 `unreachable`，提示可能被桌面占用。
- **执行环境覆盖**：`ArgonSettings.shellEnvironment` 只在服务启动时读取（`serve` 在加载 pi 之前用独立的宽松读取器）；状态经 `EnvironmentInfo.shellEnvironment` 上报，内嵌 backend 不上报。

- **SSH 测试机验收**（`npm run smoke:ssh`）：发现并修复并发 `start` 的竞态：服务启动期间锁已被持有而 `service.json` 未写出，另一个 `start` 原先立即返回 3（unreachable）；现在无 `service.json` 时视为“正在启动”，在同一 30 s 窗口内等待，有 `service.json` 但不可达才立即返回 3。桌面内嵌 backend 持锁时不写 `service.json`，所以远端 `start` 会等满 30 s 再报 unreachable。
- **ControlMaster**（`npm run smoke:ssh -- --controlmaster`，本机 Docker）：冷连接 `start` 约 140 ms，复用 master 约 43 ms；`ssh -O exit` 或 SIGKILL master 后 bridge 在 10 ms 内以 255 退出、stderr 为空，`-O stop` 不影响已有 bridge；服务始终存活；容器重启后旧 master 立即失败（connection refused），不会挂起。结论：首版维持关闭，收益随 RTT 增大，以后可做成按连接的选项。

- **SSH 双向慢链路**（OrbStack，`npm run smoke:ssh -- --slow-link-only`）：测试机现在用 ingress → IFB 对入方向整形，并保留出方向 tbf；`npm run ssh-testbed -- throttle 256|off` 可在部署后切换。256 kbit/s 下独立上传 256 KiB 耗时 8614 ms；经生产 gateway 上传 4 MiB 随机数据耗时 138724 ms，SHA-256 一致，没有 link lost。测试强制检查测速和上传耗时下限，避免只检查 qdisc 存在而误报通过；收尾关闭限速、恢复 dev 服务。测试容器需 NET_ADMIN，Docker 内核需支持 IFB。
- **运行包 CI**：[首次手动运行](https://github.com/arklee/argon-agent/actions/runs/46190948695) 的 linux-x64、linux-arm64 均完成构建和仓库外离线冒烟，并上传对应 artifact。该 workflow 不执行 release 清单签名或正式发布。

- **真实 OAuth**（2026-11-29，OrbStack SSH 测试机）：用户在浏览器完成 OpenAI Codex 授权，远端 `auth.flows` 返回 succeeded，`providers.list` 返回 `openai-codex` 的 stored OAuth。使用独立空目录和 `openai-codex/gpt-6-luna`，三次无工具的固定文本请求分别在 2220 / 1012 / 2240 ms 内成功：首次登录后、关闭客户端并重新连接后、`stop` → `wait-stopped` → `start` 后。普通重连保持同一 PID/instanceId；重启从 PID 612 变为 994，instanceId 改变，现有客户端自动重连，重新打开原 sessionPath 后恢复前两轮历史，凭据仍可用于新请求，无需再次登录。测试没有读取或复制凭据内容。设备码、其他 provider、MCP、magpie 插件以及过期刷新不在本次验收范围内。

## 实施顺序与验收

1. 连接基础：连接配置、单环境切换、身份/代次隔离、手动连接已有 backend、心跳与未知结果展示。
2. SSH：独立运行包、常驻进程管理（含 systemd transient unit 适配）、stdio bridge 与 Unix socket 入口、安装升级、版本检查、错误诊断。
3. WSL：发行版/用户选择、复用 Linux runtime 和 stdio bridge、启动适配。

### 原型门槛

以下几项在对应阶段正式实现前先做最小原型并通过，否则回到本文档修改设计：

- **WS over stdio**：main 用 `ws` 的 `createConnection` 把 SSH 子进程 stdio 包成的 Duplex 作为底层连接，远端 backend 的 Unix socket 入口收到标准 upgrade；验证握手、大消息、背压、子进程退出时的关闭与错误传播。
- **WSL stdio 透明性**：经 `wsl.exe` 的 stdio 传输任意二进制不被改写（换行、编码、控制字符），并验证 `vmIdleTimeout` 对常驻服务的影响。
- **启动生命周期**：在有完整 systemd / PAM 的 VM 上，按上表三种情况验证注销 SSH 后服务是否存活、提示是否正确。
- **快照大小实测**：慢链路上用真实长会话测量压缩后快照大小和打开时间；超过阈值（2 MB / 5 秒）再做分页，分页后 reducer 结果须与整份快照一致。

### 测试环境

- **Docker sshd 容器**：覆盖 SSH 认证与主机校验、`AllowTcpForwarding no`、精简 PATH、慢链路（`tc` 限速）。供 3.1/3.2 端到端验收和 Codex 任务使用。普通容器没有 systemd/logind，也不经 PAM 创建 session scope，不能用来验证注销后的进程清理，不能据此宣称该项通过。
- **完整 systemd VM**：验证 `KillUserProcesses`、linger、`systemd-run --user` 的注销后存活；arm64 和真实服务器同样用 VM 补测。

每阶段完成对应路线图后再勾选。最低验收覆盖：切换后迟到响应不污染状态；断网/退出桌面任务继续；半开连接被识别；审批重连后可回答且只生效一次；响应丢失不重复提交；backend 重启按新实例恢复；SSH 目标变化不串环境；慢链路上传大文件不触发误判断线；超大会话可打开和重连；三种启动方式下注销后的存活行为符合预期（VM 实测）；Host/Origin/token 负向测试；并发启动/安装、停止超时及损坏包不会覆盖已有服务；Linux x64/arm64 仓库外离线运行 worker/WASM、扩展、MCP 和搜索工具；Windows 上 WSL stdio 透明性、空闲关机与多发行版实测。模型及 MCP OAuth 另有真实服务验收，不能用离线测试替代。

### WSL 实机原型（2026-11-29）

测试环境为 Windows 11（build 26300.9974）、WSL 2.7.1.0、内核 6.6.114.1、Arch Linux x64 / glibc 2.43，systemd 已启用、测试用户 linger=yes。Windows Node 22.19.0 通过 `spawn("wsl.exe", …)` 直接连接 Linux 进程；SSH 仅用于远程启动 Windows 测试脚本，不替代被测通道。现有 `.wslconfig` 为 mirrored 网络，未设置 `vmIdleTimeout`；测试没有修改该配置。

- 二进制通道：每次 16,777,487 字节，包含 0–255 全部字节、CR/LF、NUL、中文、emoji、控制字符和 16 MiB 随机数据，经 Linux `cat` 返回后逐字节一致。正常读取约 3.34 秒；每次输出暂停 5 ms 的慢读约 4.06 秒，写入端均观察到背压，stderr 为空。
- `wsl --list --verbose` 输出需按 UTF-16LE 解码；不能把列表的编码处理套到二进制 bridge 上。
- 使用 CI run 46190948695 的 x64 0.1.5 runtime，在独立的 `/home/arkli/.argon-wsl-prototype/.argon` 安装（两阶段安装器校验大小及 SHA-256），没有复制模型凭据或调用模型。Windows Node 的 `ws.createConnection` 接 wsl.exe stdio，真实 Unix socket bridge 的 token 认证、welcome 和 `fs.listDir` 成功。
- **生命周期未通过**：runtime 选择 systemd 并报告 `persistent: true`，但测试进程和 SSH 连接退出后约一分钟，Windows 侧 `wsl --list --verbose` 显示发行版 Stopped。重新进入后 runtime status 为 running=false / reachable=false；start 能拉起新服务，WS/RPC 再次通过，但 PID、instanceId 均改变、reused=false。因此 Linux 的 systemd/linger 判断不足以对 WSL 承诺断开后续跑。该观察未单独区分发行版空闲退出与 VM 空闲回收，不能据此断言只改 `vmIdleTimeout` 就能解决。
- 结束时已 stop + wait-stopped 确认测试服务退出；保留隔离运行包和测试脚本供复测。此轮未验证独立保活方案；后续验证见下一节。多发行版、主动停止/重启、真实任务续跑和 Windows 桌面 UI 仍未验收，WSL 整体验收保持未完成。

### WSL 后台保活方案（2026-11-29）

微软明确说明 [systemd 服务不会保持 WSL 实例存活](https://learn.microsoft.com/en-us/windows/wsl/systemd/)。因此保留 Linux 常驻服务，但增加 Windows 侧独立的 `wsl.exe` 生命周期持有者；bridge 仍只负责客户端数据传输。

候选流程：先 `argon start` 确认服务已持有所有者锁，再独立启动 `wsl.exe -d <distro> -u <user> -- flock --shared <ARGON_HOME>/run/owner.lock true`。该命令阻塞等待 backend 的独占锁；等待期间 WSL 有一个前台命令，backend 释放锁时命令取得共享锁并立即退出。它不轮询业务接口，不传 token，不自行重启 backend，不改变系统的 WSL 空闲配置。升级仍须 stop + wait-stopped，并为新实例重新建立持有者。

Windows 的进程启动上下文也是验收的一部分：在本机 Windows OpenSSH 会话中直接用 Node `detached: true` / `stdio: ignore` / `unref()`，SSH 退出后子进程也消失；因此这些选项不能被当作脱离 Windows Job 的保证。原型通过 `Win32_Process.Create` 从 SSH 启动独立 Windows Node 启动者，再由它创建 detached wsl.exe，分开验证启动者退出与 WSL 存活。正式接入时必须验证实际 Electron main 的启动上下文，必要时使用同类独立启动入口，不能从随窗口销毁的 utilityProcess 托管保活。

可复测脚本：`scripts/wsl-lifecycle-prototype.mjs`，运行在 Windows，依赖 Node 和 ws，使用已安装的隔离 runtime：

```text
node wsl-lifecycle-prototype.mjs start DISTRO USER ARGON_HOME STATE_FILE [--hold]
# 让启动者退出（或 --hold 后只终止启动者），至少 120 秒不进入 WSL
node wsl-lifecycle-prototype.mjs check DISTRO USER ARGON_HOME STATE_FILE
node wsl-lifecycle-prototype.mjs stop DISTRO USER ARGON_HOME STATE_FILE
```

`start` 应从独立 Windows 进程入口启动；`check` 先从 Windows 观察发行版状态，再调用 status 和 WS 认证/RPC，**不调用 start**，避免把自动拉起的新实例当作存活。状态文件只记录进程和实例标识，不保存 token。原型的 flock 等待有 600 秒安全上限，不是正式长期托管实现。stop 核对原实例、停止服务并验证持有者自动退出。

正式实现仍需处理：每个 Windows 用户/发行版/Linux 用户/规范化 ARGON_HOME 的持有者去重与就绪确认；启动失败和持有者意外退出；WSL 专属 persistence 能力报告（不能仅凭 Linux systemd/linger 返回 true）；安装升级与停止流程集成。Windows 注销/重启、用户主动终止发行版属于环境停止，不自动拉起或重做任务。保活会延长 WSL 的资源占用，后续界面需要提供明确的停止服务操作。

本机实测结果（同一 Windows 11 + Arch WSL2，未修改 `.wslconfig`，未注册计划任务或 Windows 服务）：

| 场景                                                         | 等待与观察                                     | 结果                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 启动者正常退出，SSH 连接也结束                               | 状态记录后 144,499 ms，期间不进入 WSL          | 启动者已退出，持有者仍在；发行版 Running，backend instanceId 不变，WS 认证和 fs.listDir 成功 |
| `--hold` 启动者被 `taskkill /PID … /F` 强制结束（不使用 /T） | 强制结束后 135,300 ms；状态记录后约 140,591 ms | 持有者仍在；发行版 Running，backend instanceId 不变，WS/RPC 成功                             |
| 两轮结束时主动 stop                                          | stop + wait-stopped 后检查 Windows 进程        | backend 确认停止，持有者自动退出，无需杀保活进程                                             |

结论：独立 Windows 进程持有 WSL 前台命令的方案在这台机器上可行，解决了已观察到的空闲退出问题。验证覆盖正常退出和仅启动者崩溃，不覆盖整棵进程树被终止、Windows 注销/睡眠/重启、持有者崩溃或其他发行版。没有调用模型，也没有验证真实 agent 工具任务；同一 instanceId 与真实 RPC 用于证明 backend 没有被重新启动。两轮测试均已停止服务并确认持有者退出。

### WSL 桌面接入（2026-11-29）

Windows 的环境菜单现在提供“WSL 连接…”：列出发行版版本，选择 Linux 用户，添加/移除收藏，切换时整页重载。首版要求 WSL 2，WSL 1 显示在列表中但不可选择。连接按发行版和用户保存，欢迎帧的 environmentId 沿用现有身份变化确认；renderer 仍只通过 AgentClient 访问 Linux 路径、文件、权限和会话。

安装/升级复用已签名的 Linux x64/arm64 runtime 和安装器。桌面流式传输缓存包到发行版内的 staging（支持续传），不依赖盘符映射或系统 Node。运行时命令明确使用该 Linux 用户的 `.argon`；Linux/WSL 沙箱能力仍由 backend 报告，没有新增 Linux 沙箱。

保活由 `desktop/src/wsl.ts` 和随桌面发布的 `wsl-keeper.mjs` 实现：

- 启动期间暂时保留一条 stdin 未关闭的 WSL 命令，避免探测/独立进程启动期间空闲退出。同一目标的并发 start 共用一个 Promise。
- WMI/CIM 创建独立、隐藏的 PowerShell 持有者，使用 .NET Process 给 wsl.exe 提供有效标准句柄并排空输出。它不随 Electron 或 SSH 会话退出，不注册计划任务，不修改系统配置。
- Linux 持有者使用私有目录和独立 flock 去重；就绪文件包含 keeper PID、backend PID 和 startedAt，桌面检查进程、锁与服务实例一致后才报告 persistent=true。helper 按内容摘要安装，不需要修改已发布的 runtime。
- backend 释放所有者锁后，Linux helper 和 Windows 持有者退出。停止/升级先禁止重连，确认服务退出并等待 keeper 锁释放；“停止服务”确认中断任务后返回本机，不立即重新拉起，重新选择环境才会启动。失败时保持自动 start 禁用，允许明确重试。
- 持有者不自行重启 backend。Windows 注销/重启或主动停止发行版属于环境停止；仍打开的桌面可按现有重连机制重新启动服务，但不会重发上一条消息。

实机调试发现 `wsl.exe` 的选项解析与普通 argv 不完全相同：不要无条件把 `-d` 等选项加双引号；仅对需要引号的参数执行 Windows 转义。列表按 UTF-16LE 解码，发行版名来自 quiet 列表，再匹配 verbose 中的版本，避免本地化状态词含空格时误识别名称。Windows Node 仅用于验收；正式持有者使用系统 PowerShell 和 runtime 自带的 Linux Node。

#### 桌面验收结果

2026-11-29，在同一 Windows 11 x64 笔记本运行当前代码的 Electron 开发构建（隔离 userData / ARGON_HOME），经实际 preload IPC、桌面网关和 renderer 验收。额外导入一次性 Debian bookworm WSL2（无 systemd），与原有 Arch WSL2（systemd + linger）共同验证；只终止/注销一次性发行版，没有终止用户的 Arch。

- 发行版/用户发现、保存与移除、重启桌面后恢复收藏、Linux 用户/发行版菜单、两环境切换通过。已截图检查实际对话框布局。
- 从桌面缺少 runtime 的失败页点击 Install Argon，完成开发测试密钥签名清单验证、86.7 MB x64 包缓存/流式上传、两阶段安装和自动连接。使用 CI 的 0.1.5 包，未发布新 release；同版本运行包复用与重启通过，版本比较/升级排序由运行时管理器单测覆盖。
- 四路并发 start 返回同一服务 token 且 keeper ready，连接解析成功；WS 认证、environment.info、fs.listDir、sessions.create 通过。Debian 中 rg/fd 均为 managed/ready，sandbox.supported=false，与当前 Linux 能力一致。
- 在一次性 Debian 注册不调用模型的 `wsl-survival` pi 扩展命令：等待 150 秒、写入完成标记并发送自定义消息。提交后断开测试客户端并强制结束 Electron 主进程；187 秒后再检查，backend 仍为 PID 569、instanceId `5b56ff92-6091-4dbe-9b1c-0259487219af`，标记时间间隔 150,003 ms；重新 attach 得到完成消息。检查前没有调用 start，避免掩盖后台被重启的问题。
- 重新打开 Electron，主动 `wsl --terminate` 一次性发行版，桌面自动重新连接到同一保存环境，未重发命令（原完成标记未变）。这验证环境重启恢复连接；不承诺恢复已终止的执行中工具。
- 实际点击环境菜单 Stop service，显示确认框，完成 stop + wait-stopped + keeper 锁释放后返回本机；检查 running=false/reachable=false 且 wsl-keeper.json 已清理。Arch 也通过该入口停止。
- 一次性 Debian 连接和发行版已移除。Arch 运行包保留、服务已停止；没有复制模型凭据或修改 `.wslconfig`。验收用 Windows 工作目录和脚本保留供复测。

本地检查：typecheck、lint、桌面构建通过；596 项测试通过，4 项平台/环境相关测试跳过。新增的 Linux keeper 锁生命周期单测在 macOS 跳过，keeper 行为由上述真实 WSL 验收覆盖。未在此轮重做真实模型/MCP OAuth，也未发布 Windows 安装包。

#### 提交前审查

修复发行版名称互为前缀时版本可能匹配错行的问题；保活 helper 改为唯一临时文件写完后原子替换，避免并发读取半截文件，也能修复旧的中断写入；owner flock 必须明确返回锁冲突才允许报告就绪。WSL 传输失败不再套用 SSH 诊断。增加名称前缀、并发安装/残留恢复、WSL 参数及错误提示回归测试。

本轮完整检查通过（598 项测试通过、4 项跳过），随后新增 WSL 传输回归测试并通过 desktop 测试（62 项通过、1 项跳过）；typecheck、lint、桌面构建通过。Linux 容器补测保活去重、停止后清理和 flock 错误拒绝通过。原有 Windows 实机验收结果见上；本轮再次连接笔记本时 SSH 超时，尚未在 Windows 复测审查后的修复。

#### 审查修复后的 Windows 复测

2026-11-29 笔记本唤醒后，对提交 `ce044e6` 的源码重新构建并复测（同一 Windows 11 + Arch WSL2）：

- Windows 端 UTF-16 列表名称前缀回归通过。经真实 wsl.exe 调用 Linux Node，四路并发原子安装及半截 helper 文件恢复通过；隔离临时目录中的 keeper 去重、owner flock 报错时拒绝就绪、停止后清理通过。WSL 非零退出显示 WSL 专属错误。
- 四路并发启动返回同一服务 token 和 persistent=true。启动脚本和 SSH 会话退出后，158,677 ms 不访问 WSL；随后先查询 status 而不调用 start，服务仍运行，backend PID 365、startedAt 与 keeper PID 444 均保持不变。
- stop + wait-stopped + keeper 锁释放与就绪文件清理通过；再次启动得到新服务实例，随后停止通过。
- 用修复后的 Electron 开发构建，通过真实 preload 切换 Arch，连接状态为 connected/persistent=true。实际点击环境菜单 Stop service 并确认后返回本机；独立检查 running=false、就绪文件已清理。
- 测试 Electron 已关闭，Arch 服务保持停止，运行包保留。没有修改 `.wslconfig`、终止用户发行版或调用外部模型。本轮复测完成，解除此前 SSH 超时导致的验收待办。
