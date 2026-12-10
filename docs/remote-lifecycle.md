# 远端运行时的状态与修复（统一界面）

日期：2026-12-10。状态：**设计已定，未实施。** 决策见 [D52](decisions/D52-remote-lifecycle-ux.md)。总体设计见 [remote.md](remote.md)，SSH 认证见 [ssh-onboarding.md](ssh-onboarding.md)。

## 背景

远端（SSH / WSL）出问题时，界面上有四处各自判断状态、各自给按钮：

| 界面                                        | 判断依据                                     | 按钮                         |
| ------------------------------------------- | -------------------------------------------- | ---------------------------- |
| 中间失败页 `ConnectionFailed`               | `link.failure`                               | 重试、安装、切回本机         |
| 顶部断线横幅 `OfflineBanner`                | `link.failure` / `lastFailure` + `install`   | 立即重试、重新安装、切回本机 |
| 顶部更新横幅 `RuntimeUpdateBanner`          | `runtime.status` + `install`                 | 更新并重启、重启             |
| 左下角菜单 `EnvironmentSwitcher`            | `runtime.status`                             | 更新、重新安装、重启、停止   |

按钮是手段（安装 / 重装 / 重启 / 重试），用户得自己判断哪个手段对症，而且有几处并不对症。2026-12-10 实际遇到的情况：

1. 远端还在跑旧版服务，协议已不兼容。`ssh start` 复用旧服务，返回的协议范围不符，被归为 `unsupported`。
2. 失败页把 `unsupported` 当作“缺运行包”，只给“安装”。`installRuntime` 按设计**从不停止在跑的服务**，装完重载，`start` 又复用旧服务，回到原页面。
3. “重试”只清暂停标志、再跑一次 `start`，仍然复用旧服务。
4. 只有左下角菜单的“重启远端服务”执行了 `stop` + `wait-stopped`，才真正换上新版。

同类问题：断线横幅在 `unreachable` / `start_timeout` 时给“重新安装”，同样不停服务；服务收到 SIGTERM 后 30 s 不退出时进入“停止未确认”，此后没有任何按钮能强制结束它，运行时 CLI 也没有强制停止命令。

## 原则

1. **“连接”本身负责修好。** 用户的意图只有“用这台机器”。main 判断状态、执行修复；界面只显示“正在做什么”，以及必须由用户决定时的一个问题。
2. **需要用户决定的只有这几类**：下载运行包（要选下载源）、中断远端任务、强制结束服务、输入凭据 / 信任指纹（沿用 ssh-onboarding）、无法修复（只说明原因）。其余都自动做。
3. **状态只在 main 判断一次。** main 给出“问题是什么、该怎么修”，renderer 只渲染，不再组合 `link` / `runtime` / `install` 自己推断。
4. **所有修复走同一条流程**，按钮只决定给这条流程什么权限。
5. **阻塞的问题只出现在中间卡片，不阻塞的只出现在顶部横幅**，菜单只放状态和高级维护项。远端错误不用 toast。

## 状态与处理

| 问题（`issue`）     | 依据                                                                     | 自动处理                                                                                       | 需要用户                       | 主操作（`remedy`）         |
| ------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------ | -------------------------- |
| `ssh`               | 认证、指纹、网络等（沿用现有 `DesktopLinkFailure`）                      | 网络问题自动退避重试；认证 / 指纹走 `SshAuthDialog`                                           | 输入凭据、信任指纹             | `retry`                    |
| `not_installed`     | `runtime_missing`                                                        | 本次是**用户主动连接**且本机已有运行包 → 直接安装并连接                                        | 需要下载时确认并选源；冷启动时 | `install`                  |
| `incompatible`      | `start` 返回的协议范围与桌面不兼容（今天归在 `unsupported`）             | 本机已有包时先装好新版（不停服务）                                                             | 确认中断远端任务（及下载）     | `update_restart`           |
| `incompatible`（桌面旧） | 远端协议比桌面新                                                    | —                                                                                              | 更新桌面应用                   | `update_app`               |
| `stuck`             | `unreachable`、`start_timeout`、`stop_unconfirmed`                       | —                                                                                              | 确认强制结束                   | `force_restart`            |
| `broken`            | `service_failed`、`start` 输出无效、包校验失败                           | —                                                                                              | 确认（会中断）                 | `repair`                   |
| `unsupported`       | 探测不通过：OS、架构、glibc、缺命令                                      | —                                                                                              | 无法修复，只说明原因           | 无（只有“切回本机”）       |
| `update_available`  | 已连上，桌面带的版本更新（不阻塞）                                       | —                                                                                              | 顶部横幅                       | `update_restart`           |
| `restart_required`  | 已连上，新版已装、服务仍是旧版（不阻塞）                                 | —                                                                                              | 顶部横幅                       | `restart`                  |

“已停止”（装了但没在跑）不是一种问题：`start` 本来就会拉起服务。

**用户主动连接**：在环境菜单里切换、在 SSH 弹窗里“添加并连接”，或在卡片上点主按钮。main 在 `switchTo` / `retry` / `fix` 时给该连接记一个一次性的意图标记，重载后的第一次连接消费它。应用冷启动自动连上次的环境、断线自动重连，都不算主动（remote.md：“不能后台自动安装”）。

**下载**：运行包不在本机缓存（且没有 `ARGON_RUNTIME_DIST`）时，任何会安装的操作都要先确认下载，并在同一处选择下载源（GitHub / CNB，沿用 `DesktopUpdateState.source`）。已缓存时安装不再询问。

**中断与强制只各确认一次**：`update_restart` / `repair` / `restart` 的确认文字写明会中断远端任务（已连上时写出运行中的任务数；连不上时写“如有正在运行的任务会被中断”）。需要下载时和中断合并成一个确认。正常停止 30 s 没退出时，流程停在 `stuck`，再确认一次才强制结束，不自动升级为强制。

## 修复流程（main）

一个入口 `fix(id, remedy, consent)`，内部一条流程，按状态跳过不需要的步骤：

```text
probing      探测远端（probe.sh），刷新已装版本、架构
downloading  需要且已获准时，从所选源下载并校验
uploading    上传（可续传）
installing   bootstrap 安装；repair 时同版本重装（见下）
stopping     有在跑的旧 / 卡住服务且已获准中断：stop + wait-stopped（30 s）
force_stopping  仅 force_restart / repair：SIGTERM 后仍未退出则强杀，再确认所有者锁已释放
starting     start
connecting   重载窗口，建立连接
```

- 流程在 main 里串行执行（沿用 `serialize`），进度写进状态，窗口重载后卡片仍能接着显示。
- 任一步失败：流程停下，状态里记下失败的步骤和固定的短消息（沿用 `safeMessage`），诊断重新计算，卡片给出新的主操作。
- 正常停止超时不报错退出，而是把问题变成 `stuck`。

### 运行时 CLI 补充

- `stop --force [--timeout s]`：先 SIGTERM，等到超时仍持锁则强杀整组进程（detached 模式杀进程组；systemd 模式 `systemctl --user kill --signal=SIGKILL <unit>` 或 `stop`），最后像 `wait-stopped` 一样以拿到所有者锁为准。`version` 的输出加 `features: ["stop-force", …]`。
- 先装后停：流程总是先安装（`current` 指向新版）再停服务，所以新版 CLI 可以停掉旧版服务。远端 CLI 没有 `stop-force` 时，`force_restart` 先补装桌面自带的版本。
- 同版本重装：bootstrap 增加重装参数。只在所有者锁空闲（服务已停）时允许，把原 `releases/<version>` 移到回收目录后重新解包，再原子切换 `current`。

## 诊断状态（desktop-bridge，仅桌面窄接口）

`DesktopConnections` 新增 `remote?: DesktopRemoteStatus`，由 main 计算，经 `onRemoteStatus` 推送。renderer 不再读 `link.failure` / `runtime.status` 推断按钮。

```ts
export type DesktopRemoteIssue =
	| "ssh" | "not_installed" | "incompatible" | "stuck" | "broken" | "unsupported"
	| "update_available" | "restart_required";
export type DesktopRemedy =
	| "retry" | "install" | "update_restart" | "restart" | "force_restart" | "repair" | "update_app";
export type DesktopFixStep =
	| "probing" | "downloading" | "uploading" | "installing" | "stopping" | "force_stopping" | "starting" | "connecting";

export interface DesktopRemoteStatus {
	connectionId: string;
	issue?: DesktopRemoteIssue;
	/** true：中间卡片，窗口不可用；false：顶部横幅。 */
	blocking: boolean;
	remedy?: DesktopRemedy;
	/** 主操作需要先下载运行包（本机没有缓存）：界面确认并让用户选源。 */
	download?: { version: string; size: number };
	/** 主操作会停止在跑的服务：界面确认一次。 */
	interrupts: boolean;
	/** issue 为 ssh / unsupported / stuck 等时的细分原因，用于文案。 */
	failure?: DesktopLinkFailure;
	/** incompatible 时哪一边需要升级。 */
	upgrade?: "remote" | "desktop";
	versions: { desktop?: string; running?: string; installed?: string };
	/** 一行已清洗的原因，放在“详情”里。 */
	detail?: string;
	/** 正在执行的修复。 */
	progress?: { remedy: DesktopRemedy; step: DesktopFixStep; done?: number; total?: number };
	/** 上一次修复失败在哪一步。 */
	failed?: { step: DesktopFixStep; message: string };
}

interface DesktopConnectionsBridge {
	// 新增
	fix?(id: string, remedy: DesktopRemedy, consent: { download?: boolean; interrupt?: boolean; force?: boolean }): Promise<void>;
	onRemoteStatus?(listener: (status: DesktopRemoteStatus) => void): () => void;
	/** 远端 logs/backend.log 末尾若干行（只读，经 ssh / wsl 执行 tail）。 */
	remoteLog?(id: string): Promise<string>;
}
```

- 诊断是纯函数 `diagnose(input) → DesktopRemoteStatus`（`packages/desktop/src/runtime/diagnose.ts`），输入是链路失败、运行时信息、缓存情况、进行中的修复和意图标记，单测覆盖上表每一行。
- `consent` 不足时 `fix` 拒绝执行并返回固定错误，界面以 `download` / `interrupts` 决定要不要先确认，不靠 main 弹窗。
- `start` 的协议不兼容从 `unsupported` 拆出，新增 `DesktopLinkFailure` 值 `incompatible`（桌面窄接口，不涉及 Argon 协议版本）。
- 每次诊断变化和每个修复步骤写一行 main 日志（connectionId、issue、remedy、step、耗时），排查时只看这一处。“详情”里提供“复制诊断信息”（状态 JSON + 版本），不含 token 和路径以外的凭据。
- 迁移完成后删掉 `installRuntime` / `updateAndRestartRuntime` / `restartRuntime` 及 `onInstallState`（renderer 和 desktop 同版本发布，窄接口不需要兼容旧版）。`stopRuntime`（WSL 停止服务）保留。

## 界面

**中间卡片 `RemoteStatusCard`**（`blocking: true`，取代 `ConnectionFailed` 的远端部分；本机和浏览器构建仍用 `ConnectionFailed`）：

- 标题说情况，用用户的话：“<主机> 上的 Argon 版本过旧”“<主机> 上还没有安装 Argon”“<主机> 上的 Argon 没有响应”。
- 一句话说点了会发生什么：“将更新到 0.1.38 并重启远端服务，如有正在运行的任务会被中断。”需要下载时同一处显示大小和下载源下拉框。
- 一个主按钮（文字由 `remedy` 决定）+“切回本机”。
- 修复进行中，卡片变成步骤列表（上面流程里实际要走的步骤），当前步骤带进度；失败时停在那一步，显示原因，主按钮变成新的主操作。
- 可展开的“详情”：两边版本、原因原文、查看远端日志、复制诊断信息，以及高级操作“强制重启”“重新安装”（同样走 `fix`，同样确认）。

**顶部横幅 `StatusBanner`**（合并 `OfflineBanner` 与 `RuntimeUpdateBanner`）：只显示不阻塞的状态——连接中 / 重连中（沿用现有稳定文案和倒计时）、`update_available`、`restart_required`、修复进行中。一个主按钮，同样走 `fix`。

**左下角菜单**：一行状态（版本）、“重启远端服务”“重新安装”“查看日志”、WSL 的“停止服务”，全部走 `fix` 和同一套确认。

## 实施

1. **临时修复**（已做，2026-12-10）：失败页对协议不兼容给“更新并重启”，对 `stop_unconfirmed` / `unreachable` / `start_timeout` 给“重启远端服务”；断线横幅的“重新安装”改为“重启远端服务”。
2. **main 与运行时 CLI**（Codex）：`diagnose`、意图标记、`fix` 流程、`incompatible` 拆分、`stop --force`、同版本重装、`remoteLog`、日志；单测。
3. **界面**（Claude）：`RemoteStatusCard`、`StatusBanner`、菜单改造、文案；删除旧组件和旧接口。
4. **验收**：testbed 上逐项制造上表各状态（删 `current`、装旧版并保持运行、让服务忽略 SIGTERM、损坏 release、缓存有无运行包），确认每种只有一个主按钮且一次点击能修好。
