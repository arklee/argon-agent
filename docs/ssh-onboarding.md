# SSH 新增主机与密码/指纹交互设计（规划草案）

日期：2026-11-30。状态：**方案草案，暂未实施。** 文末“待确认项”定稿后可写进 [decisions.md](decisions.md) 并进入实现。

## 背景与目标

[远程 backend 设计](remote.md)（3.2 首版）固定使用 `-oBatchMode=yes`，要求用户事先手动编辑 `~/.ssh/config` 并在终端完成首次主机指纹确认与免密密钥配置。实际使用中存在两类高频阻碍：

1. **习惯裸连、未写 `config`**：用户已配好默认公钥或 `ssh-agent`，平时直接敲 `ssh user@1.2.3.4`，打开 Argon 的 SSH 连接弹窗却看不到任何主机。
2. **纯密码新主机 / 云算力容器**：新购云服务器、实验室机器或 AutoDL / RunPod 等算力实例只给一条 `ssh -p 38192 root@host` 命令加登录密码，既没有配过 SSH Key，也未在本地确认过主机指纹。

**设计目标**：在不引入第三方 SSH 协议库、不改动 `packages/backend` 和 Argon 业务协议的前提下，让用户从粘贴一条 `ssh` 命令到完成指纹确认、密码认证（及免密化）和运行包安装，**全程在桌面端 GUI 内闭环完成，无需打开系统终端**。

## 基本原则与边界

1. **只动桌面壳与连接界面**。改动收敛在 `packages/desktop`、`packages/shared/src/desktop-bridge.ts`（preload 窄接口类型）和 `packages/web` 的连接弹窗；`packages/backend`、`AgentClient` 与会话状态机保持零改动（遵守边界 1–4）。
2. **继续使用系统 OpenSSH**。通过 `~/.ssh/config`、`ControlMaster` 和 `SSH_ASKPASS` 驱动系统 `ssh` / `ssh-keygen`，完整保留 `ProxyJump`、`Include`、`ssh-agent` 等原生能力。
3. **不做“不保存的临时连接”**。连接远端伴随运行包部署（`~/.argon/`）、常驻服务拉起、按 `environmentId` 隔离草稿与项目，以及目标身份防篡改核验（`connectionId` ↔ `ssh -G` ↔ `environmentId`），本质上依赖持久化的连接条目。低频机器用完点击现有「移除」即可（不删远端文件）。
4. **preload 维持窄接口**。renderer 只提交用户输入的目标字符串或回答待决认证请求，不在前端拼装 shell 命令或直接读写本地路径。

---

## 1. 单行命令新增主机（写入 `~/.ssh/config`）

参考 VS Code Remote-SSH 的 `Add New SSH Host`，不堆砌多字段表单，而是在 `SshConnectionsDialog` 顶部提供单行输入框（处理 Enter 时检查 `isComposing`）。

### 支持的输入格式

- 简写目标：`[user@]host[:port]`（兼容 IPv4、域名及带括号的 IPv6 如 `root@[2001:db8::1]:2222`）
- 粘贴完整命令：`[ssh] [-p port] [-l user] [-i identity_file] [-J proxy_jump] [user@]host`
- 可选自定义别名：解析后在输入框下方实时预览将创建的别名与目标摘要（如 `connect.westb.seetacloud.com-38192 → root@connect.westb.seetacloud.com:38192`），允许用户在提交前手改别名。

### 默认别名生成与去重

- 默认以 `host` 为基础生成别名；**当端口非 22 时默认生成 `<host>-<port>`**（算力容器平台同一区域的实例往往共用同一个域名，仅靠端口区分，只取 `host` 会直接撞名）。
- 若生成的别名已存在于 `~/.ssh/config`：
  - 若目标（`hostname` / `user` / `port`）完全一致，直接复用该别名加入 Argon 连接列表，不重复写文件；
  - 若目标不同（常见于容器关机重启后分配了新端口），提示用户选择「新建为 `<alias>-2`」或「更新原别名配置」（更新后连接会走既有 `identity_changed` 确认流程）。

### 安全白名单（防配置注入）

main 进程对输入做纯词法切分（不经过 shell），**仅接受上述白名单参数**（`-p`、`-l`、`-i`、`-J` 及目标地址）：

- 遇到 `-o`（如 `ProxyCommand`、`LocalCommand`）、`-F`、远端命令参数或其他未知选项时，直接拒绝并在界面提示原因，防止粘贴恶意 `ssh` 命令向 `~/.ssh/config` 注入持久化命令执行。
- 校验别名仅含 `[A-Za-z0-9._-]` 且不以 `-` 开头；校验所有字段不含换行符、控制字符或空白（含空格的 `IdentityFile` 路径以双引号包裹并拒绝内部双引号）。

### 配置文件写入策略

- 目标文件：开发版若设置了 `ARGON_SSH_CONFIG` 则写该文件，否则写 `~/.ssh/config`（`~/.ssh` 不存在时以 `0700` 创建，新文件权限 `0600`；若 `~/.ssh/config` 是指向 dotfiles 仓库的符号链接，解析 `realpath` 后原子写入目标文件，不破坏软链本身）。
- **遵循 OpenSSH first-match-wins 规则**：许多用户在 `~/.ssh/config` 末尾写有兜底的 `Host *` 或 `Match` 块。新生成的 `Host` 块**插入在首个顶层 `Host *` / `Match` 块之前**（若无则追加到文件末尾），附 `# Added by Argon` 注释，保留原文件其余内容与注释不变。
- **解析自检与回滚**：写入临时文件并替换前/后执行一次 `ssh -G <alias>` 校验语法与目标解析；若 `ssh -G` 报错则立即回滚原文件内容并返回错误。
- 写入成功后自动调用 `addSsh(alias)`，主按钮为 **「添加并连接」**（一键完成保存 + `switchTo`）。

---

## 2. `ControlMaster` 连接复用

在开放交互式指纹确认和密码输入之前，必须先为 SSH 连接开启多路复用。

### 原因

连接一台尚未安装运行包的新主机时，桌面端会依次发起：`ssh start`（发现缺包）→ `probe` → 查询远端续传偏移 → 流式上传运行包 → `bootstrap.sh` → `ssh start` → `ssh bridge`，共计 **6–7 次独立 SSH 会话**。若保持首版的 `-oControlMaster=no`，密码或二次验证（OTP）用户完成一次初始化需要连续弹窗输入 6–7 次凭证。

### 隔离方案

- **独立私有 `ControlPath`**：不复用用户终端自己的 `ControlMaster`，避免终端执行 `ssh -O exit` 误断 Argon 或参数互相污染。
  - 目录：本机私有运行目录（如 `$TMPDIR/argon-ssh-<uid>/`，权限 `0700`）。
  - 参数：`-oControlMaster=auto`、`-oControlPath=<dir>/cm-%C`（`%C` 为 OpenSSH 对 `%l%h%p%r` 的定长哈希，总路径约 65 字节，低于 Unix socket 108 字节上限）、`-oControlPersist=600`（空闲 10 分钟自动回收）。
  - `ssh -G` 仅做本地配置展开，不传 `ControlMaster` 参数。
- **生命周期清理**：桌面应用退出、用户在界面点击「移除」连接或「停止远端服务」时，main 主动执行 `ssh -O exit -oControlPath=… <alias>` 关闭对应 master 进程。
- **故障隔离**：[remote.md 第 18 节](remote.md#18-32-第三阶段实测结论) 已通过 `smoke:ssh -- --controlmaster` 实测确认：master 进程退出或远端重启时，`bridge` 在 10 ms 内以退出码 255 结束，不会挂死，远端常驻 backend 也不受影响。

---

## 3. `SSH_ASKPASS` 交互桥接（指纹、私钥口令、密码 / OTP）

用 OpenSSH 原生的 `SSH_ASKPASS` 机制替代死板的 `-oBatchMode=yes`，把首次连接所需的终端交互安全转发到 Argon 界面。

### 调用链路

```text
ssh 子进程（BatchMode=no, StrictHostKeyChecking=ask, NumberOfPasswordPrompts=1）
  └─ 触发认证/指纹提问 → execve(askpass.sh, [prompt])
       └─ ELECTRON_RUN_AS_NODE=1 Electron 二进制运行 askpass.js
            └─ 经本机私有 Unix socket (0600) + 一次性随机 token 请求 main
                 └─ main 暂停子进程超时，通知 renderer 弹出 SshAuthDialog
                      └─ 用户确认/输入 → main 回传 askpass.js → 写入 stdout (exit 0)
```

### 工程细节

1. **打包环境下的可执行包装**：
   OpenSSH 直接对 `SSH_ASKPASS` 调 `execvp`，**不支持带空格的参数**，且用户机器不一定装有全局 `node`。main 启动时在 `$TMPDIR/argon-ssh-<uid>/`（`0700`）生成可执行的 POSIX sh 脚本 `askpass.sh`（`0700`）：

   ```sh
   #!/bin/sh
   ELECTRON_RUN_AS_NODE=1 exec "$ARGON_ELECTRON_EXEC" "$ARGON_ASKPASS_ENTRY" "$@"
   ```

   每次 spawn `ssh` 时注入环境变量：
   - `SSH_ASKPASS=<dir>/askpass.sh`
   - `SSH_ASKPASS_REQUIRE=force`（OpenSSH 8.4+ 强制走 askpass，不看 TTY / DISPLAY）
   - `DISPLAY=argon:0`（兼容旧版 OpenSSH）
   - `ARGON_ASKPASS_SOCKET=<dir>/askpass.sock`
   - `ARGON_ASKPASS_TOKEN=<每次子进程独立生成的 32 字节随机 token>`（绑定特定 `connectionId`，防同机其他进程伪造弹窗）
2. **提问分类与安全红线**：
   main 根据 `prompt` 文本与环境变量 `SSH_ASKPASS_PROMPT` 精确分类：
   - **首次主机指纹确认（`host_key`）**：识别 OpenSSH 的首次连接指纹提示，提取主机、算法（如 `ED25519`）与 `SHA256:…` 指纹，弹窗展示后由用户点击「信任并继续」（返回 `"yes"`，由 OpenSSH 写入 `~/.ssh/known_hosts`）或「取消」（退出码 1）。
     - **红线**：若远端主机密钥**发生变化**（`REMOTE HOST IDENTIFICATION HAS CHANGED`），OpenSSH 在 `StrictHostKeyChecking=ask` 下会直接报错退出而不会询问 `yes/no`；Argon 维持现有 `host_key` 失败页强告警，**绝不提供“一键删除旧 `known_hosts` 记录”的绕过按钮**，防止中间人攻击下误点。
   - **私钥解锁口令（`passphrase`）**：匹配 `Enter passphrase for key …`，弹出密码框解锁私钥。
   - **登录密码（`password`）**：匹配 `… password:`，弹出密码框并提供免密化/记住密码选项（见第 4 节）。
   - **动态验证码 / 键盘交互（`otp`）**：匹配 `Verification code`、`OTP`、`One-time` 等二次验证提示，仅弹出单次输入框，**不展示“记住密码”或“自动配密钥”选项**。
3. **超时协同**：
   `ssh.ts` 和 `runtime/transport.ts` 现有的 60s 命令超时在 main 收到 askpass 请求、等待用户操作期间**暂停计时**，单独受 5 分钟交互超时保护；用户提交后重新恢复 60s 命令计时，避免用户翻找密码时后台强杀 `ssh` 进程。
4. **跨页面重载不丢弹窗**：
   `switchTo` 会整页重载 renderer（[remote.md 已定方案 2](remote.md#2-切换环境)），且 `runtime_missing` 等场景渲染在 `ConnectionFailed` 分支（`App.tsx`）。待决的认证提问由 main 集中持有，包含在 `connections.list()` 返回快照中并通过 `onAuthPrompt` 增量广播；前端 `<SshAuthDialog />` 挂载在 `App` 顶层（高于 `Shell` 分支判断），保证任何阶段均可见且只接受第一次回答。

---

## 4. 纯密码用户的两种持久化方案

每次重连都弹密码框不可接受，但明文存密码又不安全。针对密码登录，提供**“默认转免密密钥 + 钥匙串存密兜底”**双轨方案：

```text
用户输入服务器密码
  ├─ [默认勾选] 自动配置 SSH 免密密钥（推荐）
  │    └─ 密码仅本次内存使用 → 建好 ControlMaster 后自动部署 ~/.ssh/argon_ed25519.pub
  │         ├─ 验证免密成功 → 写入 IdentityFile，后续永久走公钥免密（本机零密码存储）
  │         └─ 远端禁用公钥 / 权限受限 → 当前会话继续可用，提示是否改用系统钥匙串记住密码
  │
  └─ [备选勾选] 在系统钥匙串中记住密码
       └─ Electron safeStorage 加密落盘 → ControlMaster 断开重建时自动填入 1 次
```

### 方案 A（默认推荐）：首次密码引导，自动部署专属公钥

把 `ssh-copy-id` 做成首次密码登录后的无感步骤：

1. **专用密钥隔离**：若本机尚无 `~/.ssh/argon_ed25519`，调用 `ssh-keygen -t ed25519 -N "" -f ~/.ssh/argon_ed25519 -C "argon-desktop"` 生成专用密钥对（权限 `0600`），**绝不读取或修改用户原有的 `id_ed25519` / `id_rsa`**。
2. **复用已连通通道部署**：用户刚输入的密码先完成当前 `ssh` 握手并建立 `ControlMaster`；随后立即复用该主通道在远端执行一段纯 POSIX sh 幂等脚本：
   - `umask 077 && mkdir -p ~/.ssh && chmod 700 ~/.ssh`
   - 检查 `~/.ssh/authorized_keys` 是否已存在完全相同的公钥行；不存在则确保文件末尾有换行后追加公钥，并 `chmod 600 ~/.ssh/authorized_keys`。
3. **写配置与免密自检**：在本地 `~/.ssh/config` 对应 `Host` 块补入 `IdentityFile ~/.ssh/argon_ed25519`（若尚未指定），随即用 `-oControlMaster=no -oBatchMode=yes` 跑一次最小空命令验证公钥确实被远端 `sshd` 接受。
4. **失败平滑降级**：密码在内存中立即销毁。若远端配置了 `PubkeyAuthentication no` 或家目录权限过宽导致 `sshd` 拒认公钥，不打断当前已连上的 `ControlMaster` 会话，仅弹出提示告知“服务器未开启公钥登录”，询问是否改为保存在系统钥匙串。

### 方案 B（兜底）：系统钥匙串加密保存密码

供禁用了公钥认证的内网机器、跳板环境，或主动取消方案 A 的用户使用：

1. **平台安全存储**：通过 Electron `safeStorage.encryptString()`（macOS Keychain / Linux `libsecret`）加密密码，按 `connectionId` 存在 `<userData>/ssh-secrets.json`（`0600`）。若当前 Linux 环境无可用 keyring（`safeStorage.isEncryptionAvailable() === false`），界面置灰该勾选项并说明原因，**严禁退回明文或自制混淆落盘**。
2. **防封号熔断（防 `fail2ban`）**：
   - 后台断线重连重建 `ControlMaster` 时，`SSH_ASKPASS` 最多自动使用钥匙串密码尝试 **1 次**（配合 `-oNumberOfPasswordPrompts=1`）。
   - 一旦该次 `ssh` 仍返回 `Permission denied`，立即将该连接的钥匙串密码标记为**待重验（暂停后台自动重连自动喂密）**，弹出密码框请用户核对，彻底避免服务器改密后退避重连循环刷爆失败次数导致 IP 被封禁。
3. **身份变更拦截（防骗密）**：
   - 当 `ssh -G` 发现目标 `hostname` / `user` / `port` 发生变化（触发 `identity_changed`）时，**在用户明确点击确认新目标归属之前，严禁向新目标自动发送已保存的钥匙串密码**。
   - 用户在连接列表中「移除」某条连接时，同步清除对应的钥匙串密文记录。

---

## 5. Preload 窄接口扩展草案（`desktop-bridge.ts`）

仅在桌面端 preload bridge 上新增以下结构（不影响 Argon WebSocket 协议）：

```ts
export interface CreateSshHostInput {
	/** 用户输入的简写 `user@host:port` 或 `ssh -p ... user@host` 命令 */
	spec: string;
	/** 可选显式别名；省略时由 main 按规则推导 */
	alias?: string;
	/** 当同名别名已存在且目标不同时，是否允许更新原 Host 块 */
	overwriteExisting?: boolean;
}

export interface ParsedSshHostPreview {
	alias: string;
	hostname: string;
	user?: string;
	port?: number;
	identityFile?: string;
	proxyJump?: string;
	/** `~/.ssh/config` 中是否已有同名 Host，及其冲突状态 */
	conflict?: "same_target" | "different_target";
}

export type DesktopSshPrompt =
	| {
			id: string;
			connectionId: string;
			kind: "host_key";
			alias: string;
			prompt: string;
			fingerprint?: string;
			keyType?: string;
	  }
	| {
			id: string;
			connectionId: string;
			kind: "password" | "passphrase" | "otp";
			alias: string;
			prompt: string;
			/** kind === "password" 时可用 */
			canInstallKey?: boolean;
			/** safeStorage 可用且 kind === "password" 时为 true */
			canSavePassword?: boolean;
	  };

export type DesktopSshPromptReply =
	| { accept: false }
	| {
			accept: true;
			/** host_key 确认无需 secret；其余类型传入用户输入 */
			secret?: string;
			persistence?: "install_key" | "save_password" | "none";
	  };
```

`DesktopConnectionsBridge` 新增方法：

- `previewSshCommand?(spec: string): Promise<ParsedSshHostPreview>`（前端输入防抖预览与即时错误提示）
- `createSshHost?(input: CreateSshHostInput): Promise<DesktopConnection>`（写入 `config` + `addSsh`）
- `respondSshPrompt?(id: string, reply: DesktopSshPromptReply): Promise<void>`
- `onSshPrompt?(listener: (prompt: DesktopSshPrompt | undefined) => void): () => void`（同步挂进 `DesktopConnections.sshPrompt` 供重载初始化）

---

## 6. 分阶段实施与验收计划

建议拆成三个独立可验收的小阶段推进：

### 阶段 A：单行命令新增主机（无 `askpass`，改动最小）

- 实现 `ssh` 命令安全白名单解析器、`<host>-<port>` 别名推导、`~/.ssh/config` 插入（置于 `Host *` / `Match` 之前）与 `ssh -G` 校验回滚。
- 更新 `SshConnectionsDialog.tsx`：顶部新增输入框、解析预览、冲突处理与「添加并连接」，同步更新 `en.ts` / `zh-CN.ts`。
- **验收**：单测覆盖 IPv4/IPv6、端口、`-i`/`-J`、恶意 `-oProxyCommand` 拒绝、`Host *` 顺序保留、软链 `config` 写入；桌面端实测粘贴 `user@host -p ...` 后一键连入已免密测试机。

### 阶段 B：`ControlMaster` + `SSH_ASKPASS`（GUI 指纹与交互输入）

- 启用 Argon 私有 `ControlPath` 与退出清理。
- 实现 `askpass.sh` + `askpass.js` + main Unix socket 鉴权通道、子进程超时暂停，以及顶层 `<SshAuthDialog />`。
- **验收**：清空测试机 `known_hosts` 与免密公钥，在 GUI 内完成“粘贴命令 → 弹窗确认主机指纹 → 输入密码建立 `ControlMaster` → 一键安装 86 MB 运行包（全程不再二次弹密码）→ 进入会话”；验证 `REMOTE HOST IDENTIFICATION HAS CHANGED` 仍走强告警拦截。

### 阶段 C：自动部署免密密钥 + 钥匙串记住密码

- 实现 `~/.ssh/argon_ed25519` 按需生成、远端 `authorized_keys` 幂等部署与免密验证。
- 实现 `safeStorage` 密码加密存储、`identity_changed` 喂密拦截，以及单次 `Permission denied` 熔断（防 `fail2ban`）。
- **验收**：在密码测试机测试勾选「自动配置免密密钥」，断开 `ControlMaster` 后验证无感重连且本机未保存密码；在 `PubkeyAuthentication no` 的测试容器验证自动降级提示、钥匙串存密重连，以及服务端改密后最多失败 1 次即停下弹窗。

---

## 待确认项

进入开发前只需拍板以下 3 个细节：

1. **写入位置**：新增主机是直接写进用户的 `~/.ssh/config`（好处：用户在系统终端敲 `ssh <别名>` 也能直接用），还是单独写 `~/.ssh/argon_config` 并在 `~/.ssh/config` 顶部确保一行 `Include ~/.ssh/argon_config`（好处：完全不碰用户的原文件排版，清理更干净）？
2. **私钥 `passphrase` 记忆**：当用户自己的私钥设了口令（`Enter passphrase for key`）时，是否在弹窗提供「添加到系统 `ssh-agent`（`ssh-add`）」勾选项，还是首版仅本次 `ControlMaster` 周期内有效？
3. **Windows SSH 支持边界**：当前 Windows 桌面仅开放 WSL（[remote.md 已定方案 11](remote.md#11-windows)），本方案是否维持仅 macOS / Linux 桌面启用，Windows SSH 留待后续单独评估（Windows OpenSSH 无 Unix domain socket 版 `ControlMaster`）？
