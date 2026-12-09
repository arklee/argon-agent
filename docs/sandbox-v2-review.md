# 沙箱第二版审查记录（2026-12-09）

审查对象：替换 `@anthropic-ai/sandbox-runtime` 的自建平台驱动（`sandbox-macos.ts` / `sandbox-linux.ts` / `sandbox-windows.ts` / `sandbox-proxy.ts` / `sandbox-driver.ts`）、`tool-policy.ts`（`ToolPolicyEngine`）、三模式权限（`read-only` / `workspace-write` / `full-access`，协议 v4）及前端配套改动。设计见 [D15](decisions/D15-sandbox.md)。

代码按原样提交，下列问题留待后续修复。修完一条就在这里勾掉，并在 [history.md](history.md) 记一行。只读审查，未跑 typecheck / test / lint。

## 必须修（前三条是安全边界）

- [ ] **1. Linux 没有网络隔离**（`sandbox-linux.ts:119`）
      `buildBwrapArgs` 只有 `offline` 时才加 `--unshare-net`，调用方从不传；代理只靠 `HTTP(S)_PROXY` 环境变量，`curl --noproxy '*'` 或直接开 socket 即可绕过，没有 network_access 询问也不受域名白名单约束。但 `sandboxSupport()` 报告 `networkIsolation: true`。
      修法：`--unshare-net` 后经 unix socket 桥接到代理（类似 srt 的做法）；做不到之前先报 `networkIsolation: false`。

- [ ] **2. "本会话允许写入某目录"会绕过 readDeny 和受保护路径**（`tool-policy.ts:199`，`managed-session.ts` 的 `extraWritableRoots` 合并处）
      授权的是目标文件的 `dirname`，存入 `sessionWritableRoots` 后作为 `extraWritableRoots` 传给沙箱。Seatbelt / bwrap 把 extra roots 作为最后一条 `allow file-read* file-write*` / `--bind` 放在 deny 之后；`SandboxPolicy.canRead` / `canWrite` 对 extra roots 也直接返回 true。
      场景：批准写 `~/notes.txt`（"Allow writes in /Users/x for this session"）后，沙箱 bash 可读 `~/.ssh`、`$ARGON_HOME/agent/auth.json`，可写 `~/.zshrc`、`.git/hooks`；文件工具写 `.git/config` 也不再询问。
      修法：会话授权目录和子代理自有目录（memory）分开处理，前者仍受 readDeny / writeDeny / `PROTECTED_NAMES` 约束；拒绝会包含 deny 路径的授权目录。

- [ ] **3. Linux 只保护"已存在"且位于可写根下一层的受保护路径**（`sandbox-linux.ts:90`）
      writeDeny 只对 `existingPathKind` 能找到的路径加 `--ro-bind`；不存在的 `.mcp.json` / `.argon` / `.pi` 可以直接创建，嵌套的 `sub/repo/.git` 也不受保护。macOS 用正则在任意层级拒绝。
      修法：对缺失的受保护路径用只读空占位阻止创建并覆盖嵌套名称；做不到就在支持信息里标 `enforcement: "partial"`。

- [ ] **4. Windows：同会话并发调用会拆掉正在用的沙箱**（`sandbox-windows.ts:50`、`:103`）
      每个会话只缓存一个 ACL 沙箱且按 mode 区分，两个模式不同的并发 bash（例如 read-only 会话里一条带 `sandboxPermissions: "workspace-write"`）会让后者 dispose 前者并 `rmSync` 其临时目录。另外 spawn 前后改写的是整个进程的 `process.env.TMP` / `TEMP`，和其他异步代码竞争。
      修法：按 (session, mode) 缓存并引用计数；TMP / TEMP 通过 spawn 的 env 传。

- [ ] **5. Windows：沙箱命令拿不到 `options.env`**（`sandbox-windows.ts:112`）
      `entry.sandbox.spawn` 没传 env，pi bash 工具和 shell 环境设置提供的 PATH 等全部丢失，BASH_ENV / ENV 的清理也无从谈起；输出等进程结束才一次性给出，不流式。
      修法：把 env 传给 vendor 的 spawn；vendor API 允许的话改成流式输出。

- [ ] **6. bash 升权的"始终允许"规则存了但从不生效**（`tool-policy.ts:240`）
      `requestedMode !== "full-access"` 时 managed-session 会保存规则，卡片也提供该选项，但沙箱内 bash 分支从不查 `settings.allows`，新会话每次都再问。
      修法：`requestedMode === "workspace-write"` 时先查 `settings?.allows(...)`；或者不再提供规则。

- [ ] **7. Linux：`--tmpfs /tmp` 让 bash 看不到真实 /tmp**（`sandbox-linux.ts:79`）
      文件工具写入的 /tmp（`canWrite` 放行）在 bash 里不可见，bash 两次调用之间 /tmp 也不保留（`write /tmp/patch.diff` 后 `git apply /tmp/patch.diff` 失败）。
      修法：bind 真实 tmp 目录，或用每会话临时目录并同步给文件工具和 `TMPDIR`。

## 次要

- [ ] **8. bwrap 失败判定会误伤用户输出**（`sandbox-linux.ts:12`）
      `BWRAP_RUNNER_FAILURE_RULES` 没有 `allowedExitCodes`，任何非零退出且输出含 `bwrap: ` 都抛 "Sandbox runner failed"，模型看不到真实输出。Seatbelt 版限定了 64 / 65 / 71。
      修法：限定 bwrap 自身退出码（1），且只匹配以 `bwrap:` 开头的行。

- [ ] **9. 沙箱提示词违反 CLAUDE.md**（`sandbox.ts:311`）
      `before_agent_start` 直接返回 `{ systemPrompt }`；CLAUDE.md 要求优先写 `systemPromptOptions.sections`，只有已被 `forceSystemPrompt` 锁定时才返回 `systemPrompt`。另外无 OS 沙箱时也会注入这段提示，且"read-only 下网络被阻断"在 Windows 和经代理时都不成立。
      修法：改走 sections；`!support.supported` 时不注入；网络措辞按 `networkIsolation` 区分。

- [ ] **10. `MIN_PROTOCOL_VERSION` 一起升到了 4**（`protocol.ts:26`）
      新桌面端会拒绝连接未升级的 v3 远程 backend。CLAUDE.md："只有不再支持旧协议时才提高 `MIN_PROTOCOL_VERSION`"。`normalizePermissionMode` 已能映射 `ask` / `auto`，v4 客户端兼容 v3 应可行。
      修法：MIN 保持 3，在客户端边界映射旧值；若确定放弃 v3，在 D15 或 remote.md 记录这一决定。
