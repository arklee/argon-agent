# 路线图与 TODO

这里只放还没做的事。完成一项就把它从这里删掉，用一行摘要追加到 [history.md](history.md) 对应小节（细节留在 commit 和功能文档里）。新发现的问题记到对应小节或"技术债"。决策背景见 [decisions/](decisions/README.md)。

已完成：阶段 0（骨架）、阶段 1 的大部分、阶段 2 的打包与基础桌面能力、阶段 3 的 3.1–3.3（本机、SSH、WSL），以及沙箱 macOS、右侧面板 R0–R3、TUI 兼容 T0–T5、GUI 插槽 S1–S6 等。见 [history.md](history.md)。

## 会话与对话

- [ ] 对话过程行展开后的详情里加"在会话树中查看"，直达对应节点（[transcript-redesign.md](transcript-redesign.md) 第三节第 3 条）
- [ ] 会话洞察后续：带总结切回分支（Summarize & Jump，`sessions.navigateTree { summarize, customInstructions }`）、消息 `< 1/2 >` 分支切换器旁直达洞察面板并聚焦节点
- [ ] 语义色 token（`--warning` / `--success` / `--info`），替换组件里写死的 amber / emerald / red / sky（约 35 个文件），并让每个方案给出协调的值
- [ ] 文件链接后续（D22）：桌面版"在编辑器中打开 / 在访达中显示"（仅本机 backend，URL scheme 白名单）；提示词约定链接格式；agent 改了正在看的文件时提示刷新
- [ ] 运行中说明文字先显示在回答位置、模型接着调用工具时又挪进过程区，布局会跳；考虑流式中的尾部文字先留在原位，确认是最终回答再归位
- [ ] 便捷功能（待选）：跳到上一条/下一条用户消息、回到底部按钮、长用户消息折叠、一键展开/折叠所有过程
- [ ] Markdown 排版细节（等用户给出具体问题）
- [ ] 语音输入后续（D38）：用真实凭据实测 xAI / Gemini；语言设置；更多供应商（Groq 等 OpenAI 兼容的 `/v1/audio/transcriptions`）；录音中实时预览（xAI / Gemini 已有中间结果）；桌面安装包上实测 macOS 麦克风授权

## 账号与 provider

- [ ] 同一供应商多账号（D30）：发布 magpie-pi 0.4.0 并升级依赖；真实登录验收（API key、OAuth、magpie 插件各一个）
- [ ] 号池（D31）：实现中
- [ ] Codex 额度显示（`/wham/usage`），参考 `@narumitw/pi-usage`
- [ ] GPT 的 Fast / verbosity：在 `before_provider_request` 改写 `service_tier`、`text.verbosity`，参考 `@narumitw/pi-usage`

## 工具与预设

设计见 D13、D29、D44（取代 D35 的多 Profile）。

- [ ] 预设控制显示偏好（D13 第 4 条）：例如"仅 Codemode"下脚本卡片的子调用默认展开；现在所有预设一样，默认折叠
- [ ] shell 显示退出码：`ToolDisplay` 的 shell 类型加退出码（以及是否后台运行），卡片标题和输出区显示
- [ ] 各类型的显示细节（按需）：search 结果做成列表；MCP 工具标题带上服务器名；按需注册第一个"来源 + 工具名"覆盖渲染器
- [ ] 第三方扩展注册同名 `apply_patch`，或装了独立 Rust 程序的 `exec_command` / `write_stdin` / `apply_patch` 时，检测到不受沙箱覆盖的工具并在界面上标"未隔离"
- [ ] apply_patch：补齐 Codex `codex-rs/apply-patch` 的场景用例（目前只移植了一个）
- [ ] Codex 风格模式的预设（Structured、Code、TS Notebook、VM Code）：先按 [tool-modes-comparison.md](tool-modes-comparison.md) 做对比；做时把旧会话里的 `exec` / `wait` 在 presenter 里映射成 `script`
- [ ] GPT 专用提示词：等工具模式对比做完再定
- [ ] 子代理预设与主预设合并成同一套 schema（支持 `mode: "inherit"`）；agent 定义引用预设、提示词也继承；白名单作为调和输入而不是事后裁剪；接管模式下的行为（D29 修订末尾"待定"）
- [ ] 子代理后续（D47 未做）：嵌套子代理、worktree 隔离、`@` 提及的 model 模式、`prompt_mode: append`、pi 包自带 agent；`@类型` 与同名已有子代理冲突时总是发给已有的那个（想新开得让模型派），考虑让 `@类型` 总是新开
- [ ] 预设和用户可编辑 rules（D46，[prompt-rules.md](prompt-rules.md)；写死的两条和追加规则已由“通用规则”槽位实现，见 D46 修订）：按工具覆盖规则、`bash-file-ops` / `file-links` 开关；解析器统一供 `<rules>` 和 VM dialect 使用；设置页规则编辑区
- [ ] 待定：`deactivate` 的清理约定；提示词模板变量清单
- [ ] 预设：实测老用户升级后不弹引导、旧 `presets.json` / `defaultToolPreset` 迁移结果
- [ ] 预设升级的"查看差异并合并"界面（目前只显示"预设有更新"）
- [ ] [Codex 预设工具对齐](codex-tools.md)：Linux 需先实现网络隔离再开放并实机验证、跨版本及真实 GPT 对跑；Seatbelt 下 PTY 实机验收；Windows 实机验收（流式输出、Job 结束进程树、同会话并发、Git Bash / PowerShell 下的 `exec_command`），以及用 ConPTY 支持 `tty`

已知限制：重新打开会话后，嵌套调用可恢复已记录的 read 文本和 diff，其他输出、图片及旧会话未保存的内容无法恢复；Codex 远程压缩已有服务端 checkpoint 时换成非 Responses 模型，本地压缩会被取消（上游设计）。

## 扩展

设计见 D24、D27、D28、D36，细节见 [extensions.md](extensions.md)、[tui-compat.md](tui-compat.md)。

- [ ] 全局包管理后续：可取消任务、失败事务回滚、后端重启后的操作恢复；Windows/SSH/WSL 实机安装 npm/Git 包验收
- [ ] 独立扩展的磁盘清理
- [ ] 可替换的内置功能（[草案](gui-replaceable-features.md)），剩余顺序：会话模式原语（Plan 作为内置模式，修订 D50）；公开主区视图、`gui.layout`、命令、菜单项、`gui.storage`；扩展可用的托管子会话。定稿前先拆成决策
- [ ] Plan 的替换夹具：关掉内置后，用只依赖公开接口的测试扩展跑同一套冒烟（同 UI5 子代理）
- [ ] TUI：语义视图里用不了的扩展自有交互（如 Tab 切换标签页）走通用手段，候选：说明文字保留 ANSI 样式、卡片获得焦点时把控件不处理的按键转发给扩展。不为单个扩展做专门组件
- [ ] TUI 以后：输入框类（`setEditorText` 等）、`registerShortcut` 入口、小游戏与交互式 diff 的适配
- [ ] `extensions.call` 大小上限，大的二进制复用分块上传
- [ ] 桌面版放行麦克风权限；iframe 模式下不显示需要麦克风的入口
- [ ] 重载扩展并返回结果的工具：加载错误、`loadedExtensions` / `extensionClients` 登记情况、前端激活与渲染报错回传
- [ ] 子代理预设校验（frontmatter、模型名、工具名）
- [ ] 写入扩展 / agent 目录时单独审批（auto 模式下也一样），重载需用户同意
- [ ] 切换 `subagents.customize` 时发 `resources_changed`，让"技能与资源"页刷新
- [ ] 自动发现从 Argon 外部新增、修改或删除的技能：先支持仅刷新技能，避免保存文件时连带重启扩展和 MCP。当前可用顶栏“技能 → 重载会话资源”。
- [ ] 扩展编写 skill 验收冒烟：计数器侧栏 tab；给用 SettingsList 的示例扩展加设置页；只读审查子代理；给语音输入扩展加输入框按钮（含远程 backend）；桌面打包和远程容器里能找到 skills 目录
- [ ] CLAUDE.md 加规则：改 `argon:ui:*` / 宿主 API / slot 时同步更新 skill、`.d.ts` 和文档
- [ ] 外置浏览器三种模式（D61）E1：Chrome 模式（自动 / 手动启动同一条命令、断线重连、连不上时在对话里询问）、无头模式共用 Profile、配置迁移、`browser.status` / `browser.launch` 与设置页（含检测已装的 Chromium 系浏览器供选择、输入框“+”菜单快捷打开）
- [ ] 外置浏览器 E2：Chrome 扩展模式（D61 第 3 条）：vendor playwright-mcp 的 CDP relay、扩展配对与自动重连、“Argon”标签组、bridge 按需启动、设置页连接状态、桌面打包扩展目录，经扩展的实机验证

## 后台任务与自动化

- [ ] [独立后台 Agent（草案）](background-jobs.md)：先支持后端扩展发起无父会话的任务，再考虑持久化调度、自动化管理和收件箱

## 右侧面板与 Git

设计见 D26、D54，细节见 [side-panel.md](side-panel.md)、[git.md](git.md)。

- [ ] R4 浏览器、side chat
- [ ] Git G1 写操作：拆分 GitTab，暂存 / 取消 / 丢弃、提交与 AI 说明、分支切换和新建、fetch / pull / push、hooks 与项目信任。按 UI3 验收写操作确认、取消以及切换工作区后的目标隔离
- [ ] Git G2 审查：成果条、相对目标分支的 diff（`git.compare`）、连续审查、标题栏改动摘要进入审查、本轮范围
- [ ] Git G3 worktree 最小版：两个开关、输入框选择器、发送时创建、`.worktreeinclude`、清单、左栏分组、安全移除、agent 工具 `start_worktree_session`
- [ ] Git G4 交付：setup 命令与导入、端口、合并预检与合并、冲突在 worktree 里解决、创建 PR
- [ ] Git G5 进阶：子代理 worktree 隔离、Handoff、带入未提交改动、快照与回收

## 沙箱

设计见 D15，调研见 [sandbox.md](sandbox.md)。

- [ ] 修复第二版沙箱审查发现的 10 个问题（Linux 无网络隔离、会话目录授权绕过 readDeny 等），清单见 [sandbox-v2-review.md](sandbox-v2-review.md)
- [ ] 沙箱命令卡片显示"沙箱内 / 沙箱外"；设置页手动添加允许的域名
- [ ] 按路径放开写权限（目前写工作区外只能单次批准 write / edit，或让命令在沙箱外运行）
- [ ] 已知限制写进用户文档：MCP 服务器和扩展自启的子进程不受约束、domain fronting、Unix socket
- [ ] Windows：可用性探测和分档（MXC → srt Windows 后端 → 不隔离），首次安装 srt 后端的 UAC 引导，UI 显示当前隔离级别
- [ ] Windows 实机验证：MXC 的系统 build 要求、Git Bash 与 powershell 工具、Schannel 工具（`Invoke-WebRequest`）在沙箱内失败；D60 的命令 Shell 设置（自动选择、Git Bash 经 `PI_BASH_COMMAND` 传命令、PowerShell 5.1 / 7 在 ACL 沙箱内执行、`exec_command`）
- [ ] Linux（bubblewrap + seccomp，sandbox-runtime 已支持）：暂缓

## 桌面

设计见 D14，细节见 [desktop.md](desktop.md)、[auto-update.md](auto-update.md)。

- [ ] 原生能力：全局快捷键、在 Finder / 编辑器中打开
- [ ] 多窗口
- [ ] 浮动界面与桌宠：macOS / Windows 实机验收（桌面浮窗的透明与点击穿透、托盘“显示浮动界面”、贴边、主窗口隐藏后的节流、多显示器；清单见 [floating-surfaces.md](floating-surfaces.md) 第 10 节，D59）
- [ ] 未来：Linux 桌面浮窗（X11 / Wayland 分别实机测试后决定，D59）
- [ ] 自动更新、代码签名和公证（macOS / Windows）
- [ ] Linux 桌面第一版（D40）：AppImage / deb / pacman 打包与 CI、deb / pacman 声明系统依赖、AppImage 自动更新、"使用系统标题栏"设置与应用内窗口按钮、SNI 托盘检测与"关闭窗口后保留在后台"、Wayland 输入法
- [ ] Linux 实机验收：Ubuntu 24.04 GNOME（含 AppImage 的 userns 问题）、KDE Plasma（X11 / Wayland）、Arch；fcitx5 中文输入、麦克风、SSH 密码存储（无 keyring 时）
- [ ] Linux 后续：arm64、rpm、AUR、Flatpak
- [ ] 缩减安装包体积：当前全部运行时依赖解包，缩减时需保留 worker、WASM、动态扩展及子进程路径兼容性

## 远程与 server 模式

设计见 D25，细节见 [remote.md](remote.md)、[ssh-onboarding.md](ssh-onboarding.md)；独立 server 模式的草案见 [server.md](server.md)，待逐项讨论。

- [ ] 操作回执查询；过期/缺失回执不等于未执行，不自动重放
- [ ] 多客户端控制租约、接管、只读旁观及旧连接 fencing
- [ ] 多环境同时在线、混合侧栏与后台通知
- [ ] 远端 dev server 按需端口转发
- [ ] 公网/私网 daemon 部署文档、TLS/反向代理、token 管理与系统服务集成
- [ ] 托管纯 web 客户端（浏览器或手机直接访问 daemon）
- [ ] 其他远端平台及 musl 运行包
- [ ] Bun（magpie）仍需联网下载，不属于离线能力
- [ ] 后端重启会中断正在运行的任务（目前符合预期）；daemon 阶段考虑任务能否恢复

## 对 pi 的深度定制（按需）

按 D7 的优先级处理，先确认官方是否已有等价入口。

- [ ] 重试上一次失败的回合（percho 用补丁实现了 `retryLastFailedTurn`）
- [ ] 判断会话"真正空闲"的可靠接口（percho 补丁中的 `tryAcquireIdleLease`），后台卸载、reload、进程隔离（[process-isolation.md](process-isolation.md)）都需要
- [ ] Argon 专属工具（customTools）：例如在 GUI 中预览文件、打开浏览器预览

## 待实机验收

功能已实现，只差真实环境走一遍。

- [ ] 远端状态统一修复（D52）：testbed 上逐项制造各状态（删 `current`、旧版服务协议不兼容且仍在运行、服务忽略 SIGTERM、release 损坏、本机有无缓存运行包），确认每种只有一个主按钮、一次点击修好；主动连接未安装主机时自动安装，冷启动不装
- [ ] OAuth：device code 登录；其他 provider、MCP 真实 OAuth 服务器、magpie 插件逐个验收（OpenAI Codex 浏览器 OAuth 已在本机和 SSH 通过）
- [ ] 桌面异常恢复：真实运行中 backend 崩溃、连续启动失败、退出超时；启动失败后的原生错误提示与重试入口
- [ ] Windows：中文/空格路径、Git Bash 工具审批、OAuth 回调、MCP 子进程退出、安装/卸载、托盘点击切换、关机/注销时不阻塞（`session-end`）；标题栏覆盖、DPI 缩放和系统贴靠；Magpie 插件安装与运行；Windows CI
- [ ] Windows 上的终端（PTY）与打包后的桌面应用
- [ ] 受限环境下 `fs.watch` 报 EMFILE 时 Git 面板靠轮询兜底
- [ ] pi 1.10 收尾：接一个启动慢的 MCP 服务器，在 Codex VM / PTC 预设下看工具行和折叠组的"等待 MCP 连接"及连上后的切换；用 pi 示例扩展跑 TUI 冒烟（1.9.1 起未跑，见 tui-compat.md“冒烟”）

## 技术债与已知问题

- [ ] 大量会话：`sessions.list` 热刷新仍要检查所有文件的元数据并传输全量摘要。评估远程连接下的实际传输成本，再决定是否按版本增量返回。索引仍只放内存。
- [ ] 洞察面板靠 backend 写给模型的 `<subagent_notification>` 文字识别子代理结果（`inspector/labels.ts` 的 `subagentResultHandles`），对话里用的是结构化的 `SubagentNoticeInfo`。改成 session tree 的步骤带上结构化字段（可选字段，不升协议版本），前端就不依赖这段文字
- [ ] 子代理续跑并入一轮后（D55），同一文件在几段里都改过时页脚是各段 diff 拼接，增删行数可能偏大；要准确的净 diff，需要 backend 不在续跑通知处切断 `TurnDiff`
- [ ] Windows ACL 沙箱不转发命令的环境变量：`AclSandbox.spawn` 没有 env 参数，子进程继承 `process.env`，`sandbox-windows.ts` 只临时设置 TMP/TEMP 和 shell 传命令用的变量；`options.env` 里的其他变量（会话变量、代理、PATH 补充）在这条路径上丢失
- [ ] 发版前依赖审计：`npm audit` 报告 23 项漏洞（7 low / 15 moderate / 1 high）；高危项为 electron-builder / node-gyp 间接依赖的 `tar@7.5.23`（仅开发依赖，0.1.40 已存在），需升级构建工具链并回归各平台打包

- [ ] PTC 在 MCP 服务器连接期间无法发现真实工具名：提示只有 `tools.mcp__<server>__<tool>`，`ALL_TOOLS` 在运行开始时冻结，同一轮内只能猜名字或等下一轮。可选方案：等待命名空间后刷新 `ALL_TOOLS`，或新增按服务器列工具的入口（会改变 PTC 的扁平接口，需先定设计）
- [ ] VM 预设删掉 pi 的 `mcp_servers` 段后，连接失败或需要登录的 MCP 服务器不再出现在提示里（连接中和已连接的服务器有摘要）；需要从 MCP 状态里补一行说明
- [ ] VM 输出预算按 4 字符 ≈ 1 token 计，中文约 1 字 1 token，实际可达预算的数倍；需要更贴近 token 的估算

- [ ] `apply-patch.test.ts` 的 "replans inside pi's mutation queue" 在全量并发运行时偶发失败（`Failed to find expected lines in a: two`），单独运行稳定通过；待查是否共用临时文件或依赖时序
- [ ] 本地桌面冒烟偶发在剪贴板检查前未获得焦点（`Document is not focused`）；应等待页面实际获得焦点，而不是固定 200ms 延迟
- [ ] Windows backend 全量测试适配：models-config 的 POSIX mode 断言、sandbox / uploads-gc 的 symlink 权限、session-prefs 的 ENOTDIR 预期失败，以及文件替换 rename EPERM 日志
- [ ] 虚拟滚动：首次打开长会话时拖滚动条到未测量区域仍可能停不准（已按会话缓存行高缓解）；曾观察到一次流式输出时上滚后被拉回约 470px，未再复现
- [ ] 两个 backend 共用同一个 `ARGON_HOME` 时（例如 `npm run dev` 和 `npm run smoke` 同时跑），启动时并发安装 pi 包，npm 报 `ENOTEMPTY`；可给包安装加锁
- [ ] `npm run smoke` 直接使用真实的 `~/.argon`，会继承用户设置（例如默认预设为 codemode_only 时 "Sandboxed bash" 会失败）；可改用临时 `ARGON_HOME`，只复制凭据和 environment.json
- [ ] `scripts/*.ts` 不在任何 typecheck 里，协议改字段时冒烟脚本不会报错
- [ ] 已卸载且不是当前查看的会话被删除后，前端 mirror 里仍保留它的旧状态，直到刷新页面（只占内存）
- [ ] backend 全局异常兜底未做：把错误归属到具体会话；desktop 重启计数不清零、无退避（见 [process-isolation.md](process-isolation.md)）
- [ ] 0.1.40 起 backend 启动时会删除旧的 `$ARGON_HOME/traces/`（请求追踪已移除），几个版本后删掉这段清理代码（`registry.ts`）
- [ ] 编辑器保存前的 agent 提示只按 cwd 判断是否有会话在运行，没精确到本轮工具改过的文件（见 [editor.md](editor.md)“与 agent 的关系”）
