# 桌面开发与打包

桌面壳使用 Electron 45.5.0 + electron-vite 6，renderer 直接构建 `packages/web`，backend 仍是纯 Node 包，在 utilityProcess 中运行。

```bash
npm run dev:desktop       # Electron + 前端热更新
npm run pack:desktop      # 当前平台的应用目录
npm run dist:desktop      # 安装包（macOS DMG / Windows NSIS / Linux AppImage）
npm run smoke:desktop     # 按当前平台 / 架构验证已打包应用
# 可显式传入其他平台的可执行文件路径：
node scripts/desktop-smoke.mjs /absolute/path/to/Argon
# 可选真实模型验证（读取现有 Argon 的 auth.json，复制到临时目录）：
ARGON_SMOKE_MODEL=openai-codex/gpt-6-luna npm run smoke:desktop
```

Electron 45.5.0 的 npm 包不再提供自动下载二进制的 `postinstall`。桌面的 `dev`、`pack`、`dist` 入口通过 npm 前置脚本调用官方安装器：已有匹配版本时直接跳过，缺失或版本不匹配时才下载（优先使用 Electron 下载缓存）。因此重装依赖后无需手动补装；首次启动需联网。若下载失败，检查网络，或设置 `ELECTRON_MIRROR` 后重试。CI 和其他绕过这些 npm 入口的流程仍需显式执行 `node node_modules/electron/install.js`。

## 运行与安全

main 生成每次启动独有的 token，backend 绑定 `127.0.0.1:0`，将系统分配的端口通过父子进程消息回报 main。main 将连接信息放入页面 fragment，web 既有逻辑会将其移入 sessionStorage 并清除地址栏中的值。连接与会话恢复仍全部经过 AgentClient / SessionMirror。

生产页面来自 `argon://app`，这是唯一允许的 WebSocket Origin；开发模式只允许 electron-vite 的 renderer 地址。不允许 `null` Origin，也不放宽 Host 和 token 校验。renderer 开启 sandbox、contextIsolation，禁用 Node integration。preload 暴露两组接口（类型见 `packages/shared/src/desktop-bridge.ts`），main 只接受来自本窗口主 frame 的调用：

- `setTheme(theme)`：让原生界面（Windows 标题栏按钮、macOS 菜单）跟随 web 的外观设置，只接受 `system` / `light` / `dark`，设置 `nativeTheme.themeSource`。
- `connections.list / switchTo / onLinkState`：列出环境、切换环境、接收远端链路状态（见下节）。只接受连接 id，不接受命令、路径或 token。

不提供其他原生能力；新增桥接前先确认它只是展示提示或环境选择，否则应走 backend 协议。外部 HTTP(S) 链接交给系统浏览器，不允许页面导航到外部来源。

## 环境切换与远端链路

设计见 [远程 backend 设计](remote.md)“已定方案”1、2。main 在启动时起一个本地网关（`backend/src/remote/gateway.ts`，监听 127.0.0.1 随机端口，精确校验 Host、Origin 和网关 token）。本机环境仍由 renderer 直连 utilityProcess backend；远端环境由 renderer 连网关，网关为每个 renderer 连接起一个 bridge 进程，在其 stdio 上建立到远端的 WebSocket，只改写 `hello` 的 token、就地回答 `ping`。

- 选中的环境存在 `<userData>/connections.json`（只有 `activeId`，0600，原子写入）。切换 = 保存后整页重载到新环境（URL 带 `?connection=<id>` 保证真正导航）；远端不可达时停留在该环境显示离线原因，不回退本机。
- 链路状态经 `argon:connections:link-state` 推给 renderer；断开原因取自 bridge 在 stderr 输出的单行 JSON（如 `unreachable: connect ENOENT …`），其他 stderr 不展示。
- SSH 连接（3.2，macOS / Linux 桌面）：侧栏环境菜单 →“SSH 连接…”列出 `~/.ssh/config` 里的 Host 别名，添加时用 `ssh -G` 解析并记录实际目标。每次建立连接先执行 `ssh <alias> .argon/current/bin/argon start`（拉起或复用远端服务、取 token），再执行 `… bridge`。ssh 始终带 `BatchMode=yes`、`ClearAllForwardings=yes`、关闭 ControlMaster 与 agent 转发；不保存密码、不接受新主机指纹。目标或远端环境 ID 变化时连接被拦下，需在失败页确认。开发时用 `ARGON_SSH_CONFIG=~/.argon-testbed/ssh_config` 指向测试机（`npm run ssh-testbed -- up`，部署用 `npm run remote:dev-deploy -- argon-testbed -F ~/.argon-testbed/ssh_config`）。
- 开发用的 `dev-socket` 连接（无需 SSH）：

```bash
# 终端 1：以 socket 模式起一个“远端” backend（独立 home）
ARGON_HOME=~/.argon-dev-remote ARGON_SOCKET=<socket> ARGON_TOKEN=<token> npx tsx packages/backend/src/main.ts
# 终端 2：桌面开发版，侧栏底部环境菜单会多出 “Dev remote”
ARGON_DEV_REMOTE_SOCKET=<socket> ARGON_DEV_REMOTE_TOKEN=<token> npm run dev:desktop
```

`<socket>` 可用 `defaultSocketPath`（`backend/src/remote/paths.ts`）求得。打包版忽略这两个变量。不需要 Electron 时用 `npm run dev:remote`（浏览器经网关连 socket backend，`ARGON_REMOTE_THROTTLE_KBPS` 模拟慢链路）。

后端崩溃最多重启三次，复用原端口和 token；web 通过既有离线提示和重连逻辑恢复。正在执行的任务不能恢复。退出时发消息等待 backend 关闭服务并 dispose 会话，十秒后强制终止兜底。应用退出还有同步 kill 兜底。macOS / Windows 关闭窗口时隐藏到托盘，renderer 和后端任务继续运行；托盘退出及 macOS Cmd+Q / Dock 退出仍会真正退出。Linux 启动时检测 StatusNotifierItem 托盘主机：可用时与 macOS / Windows 一致，不可用时关闭最后一个窗口即退出；“关闭窗口后保留在后台”可手动覆盖（D40）。

## 打包布局与验证

desktop 只声明 `@argon/backend` 和 `@argon/shared` 运行时依赖；Vite 编译打包 `@argon/*`，外置所有其他裸导入（含 Node 内置模块和 Electron）。electron-builder 通过 workspace 收集 backend 的传递依赖，不再维护重复的第三方依赖清单。

main 与 renderer 在 app.asar 内。backend 入口、动态 chunk 与 node_modules 显式解包到 app.asar.unpacked，utilityProcess 从真实路径启动。这样 pi 的 ESM 相对引用、图像和 Codemode worker、Photon / QuickJS WASM、jiti 及需要真实 cwd 的子进程保持原有布局。不能把 pi 整体打进一个 JS bundle；缩减解包范围需要重新跑打包冒烟。

冒烟创建独立临时 ARGON_HOME，加载一个用户 TS 扩展、运行 Codemode 和图像 worker、启动 stdio MCP、检查 renderer 没有 Node 权限，并检查 session_shutdown 标记和 MCP PID 已退出。默认不联网调用模型；设置 ARGON_SMOKE_MODEL 后增加真实模型回复及 bash 审批，命令只在临时项目中写入测试文件。OAuth 刷新也只写入临时凭据副本。MCP 测试夹具使用运行测试脚本的 Node；这不代表用户配置的任意外部 MCP 命令都已随应用打包。

2026-11-26 验证：macOS arm64 `.app` / DMG、离线打包冒烟、`openai-codex/gpt-6-luna` 真实回复和 bash 审批均通过；typecheck、178 个测试及 lint 通过（lint 保留既有警告）。

rg / fd（D23）：`pack` / `dist` 先运行 `scripts/fetch-search-tools.mjs`，按本机平台从 GitHub（`ARGON_TOOLS_MIRROR=npmmirror` 时用 npmmirror）下载清单里固定的版本，校验 SHA-256 后放进 `packages/desktop/.search-tools/`，再由 `extraResources` 打进 `Resources/search-tools`（解压后约 7 MB）。backend 启动时校验并复制进 `$ARGON_HOME/agent/bin`；已有的文件不覆盖。打包冒烟断言两者都是 managed 且就绪。CI 每个平台在本机架构上打包，交叉打包时用 `--platform` / `--arch` 先取对应平台的文件。签名公证时这两个 Mach-O 也要一起签（尚未验证）。

当前只验证 macOS arm64。签名、公证、自动更新和 Windows/Linux 实机验证仍待完成。

应用图标（氩原子 2·8·8 电子壳层画成霓虹分段环，薰衣草紫）由 `packages/desktop/scripts/icons.mjs` 参数化生成：`npm run icons -w @argon/desktop` 会重写 `build/Argon.icon`、`build/icon.{svg,icns,ico,png}`、`resources/tray*.png` 以及 web 的 `favicon.svg` / `apple-touch-icon.png`。不要手改这些产物，改脚本里的 `themes` 等参数后重新生成。≤32px 用只保留最外层 8 个电子的简化版。

- macOS 用 Icon Composer 文档 `build/Argon.icon`（`mac.icon`）：系统按图标外观切换浅色/深色版，染色和透明模式由深色版派生；旧版 macOS 用的 `.icns` 由 electron-builder 从同一文件生成。编译需要 Xcode 26+ 的 `actool`：本机 `xcode-select` 指向 Command Line Tools 时，打包前设 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`；CI 用 `macos-26` runner。可以用 Icon Composer 自带的 `ictool --export-image --rendition Default|Dark|TintedLight|…` 预览各模式。
- Windows / Linux 和 apple-touch-icon 用深色版；favicon 是同时包含两套的 SVG，跟随 `prefers-color-scheme` 切换。
- Linux 显式打包 `build/icon-full.svg`，安装到 `hicolor/scalable/apps/argon.svg`。不要改回单张 1024px PNG：Ubuntu 的 hicolor 主题没有注册 `1024x1024/apps`。`desktopName` 保留 `argon.desktop`，让运行窗口的标识与已安装的启动器匹配，也保留已有 Dock 固定项的桌面文件名。

## Windows（原生桌面）

开发环境安装 Node.js 24 LTS 和 Git for Windows。在 PowerShell 中进入项目目录：

```powershell
npm ci
npm run dev:desktop
```

打包和验证也使用相同命令，不需要 Bash 执行 npm 脚本：

```powershell
npm run dist:desktop
npm run smoke:desktop
# 或只生成应用目录后直接运行：
npm run pack:desktop
& ".\packages\desktop\dist\win-unpacked\Argon.exe"
```

x64 的安装程序位于 `packages/desktop/dist/*.exe`，同时生成免安装 ZIP `Argon-<版本>-win-x64.zip`（ARM64 为 `Argon-<版本>-win-arm64.zip`）。ZIP 完整解压后直接运行其中的 `Argon.exe`，无需安装；不要只取出 EXE，旁边的资源目录也必须保留。这里使用 electron-builder 的 `zip` 目标，而非生成自解压 EXE 的 `portable` 目标。免安装版仍使用下文的默认配置目录，不会自动把数据放到解压目录。

未压缩的应用位于 `win-unpacked/Argon.exe`。NSIS 安装器默认按用户安装，可选择安装目录。ARM64 输出目录为 `win-arm64-unpacked`，尚待验证。最终用户运行安装包或免安装版无需另外安装 Node.js；使用 pi 的 bash 工具需要 Git for Windows，外部 MCP 命令需要它们各自的运行环境。

Magpie 社区插件不需要用户安装 Node.js、npm 或 Bun：magpie-pi（0.3.0 起）首次安装或启动插件时会下载钉住版本的 Bun（一次性约 25–40 MB，校验 SHA-256），既用来 `bun add` 安装插件，也用来运行插件。backend 启动时按 `HTTP(S)_PROXY` / `NO_PROXY` 设置全局 fetch 代理（与 pi CLI 相同），所以这次下载和模型请求都会走代理。

默认配置目录是 `%USERPROFILE%\.argon`，与 macOS 一样和 pi CLI 隔离。需要自定义位置时在启动前设置环境变量：

```powershell
$env:ARGON_HOME = "D:\Argon Data"
npm run dev:desktop
# 可选真实模型冒烟；模型需已在这个 ARGON_HOME 登录
$env:ARGON_SMOKE_MODEL = "openai-codex/gpt-6-luna"
npm run smoke:desktop
```

模型命令用哪个 Shell 由设置“命令 Shell”决定（D60）：默认“自动”，找到 Git for Windows 提供的 Bash 就用它，否则用 PowerShell；也可以固定为 Git Bash 或 PowerShell。Git Bash 装在非默认位置、无法自动识别时，可配置“Git Bash 路径”（`shellPath`），例如 `C:\Program Files\Git\bin\bash.exe`。不要把 WSL 项目路径直接当作 Windows backend 的项目路径：本机 backend 运行在原生 Windows；WSL 2 项目请从环境菜单 →“WSL 连接…”选择发行版和 Linux 用户。桌面可安装 Linux runtime、保持后台运行，并提供“停止服务”。Windows 首版仍不支持 SSH 连接。

`.github/workflows/desktop.yml` 在 Windows x64 / arm64、Linux x64 / arm64、macOS arm64 runner 上生成 NSIS / AppImage / deb / pacman / DMG 安装包及 ZIP 免安装包、运行安全与路径测试以及无凭据的桌面冒烟，再上传产物。该工作流仅由版本发布流程或 desktop 改动触发；普通分支推送只运行 CI，不打包，也不发布 Release。工作流已配置，仍需 GitHub 实跑及实机验收。

## 自动发布 Release

`.github/workflows/release.yml` 只在推送 `v*` tag 时运行：校验 tag 与 `packages/desktop/package.json` 的版本一致 → 完整 CI → 各平台（Linux x64/arm64、Windows x64/arm64、macOS arm64）打包及离线冒烟 → 合并各平台产物与 Windows `latest.yml` → 创建 Release、生成更新说明并附上安装包。任何前置任务失败都不会发布。macOS 仅发布 Apple Silicon（arm64）版本，暂不支持 x64。

例如发布 0.1.1（先确保工作区干净）：

```bash
npm version 0.1.1 -w @argon/desktop --no-git-tag-version
git add packages/desktop/package.json package-lock.json
git commit -m "chore(desktop): release 0.1.1"
git push origin main
git tag -a v0.1.1 -m "Release v0.1.1"
git push origin v0.1.1
```

`v0.1.1-beta.1` 之类的 tag 自动标记为预发布，桌面版本也应为 `0.1.1-beta.1`。不要移动已经发布的标签；修复后使用新版本号。仅推送 main 不会发版。

发布使用 GitHub 自动提供的 `GITHUB_TOKEN`，仅发布 job 授予 `contents: write`，无需个人 token；仓库/组织需允许 Actions 创建 Release。构建显式使用 `--publish never`，防止 electron-builder 在冒烟通过前发布。

安装包文件名包含版本、系统与架构，便于区分各平台产物；macOS 仅发布 Apple Silicon（arm64）版本。当前没有配置开发者证书和 Apple 公证，下载后可能遇到系统安全提示；自动发版不等于应用内自动更新。若发布步骤因网络等原因失败且已创建 Release，先检查并删除该次不完整 Release（保留 tag），再重跑失败 job。

配置了 GitHub Actions 密钥 `CNB_TOKEN`（需具备 CNB 仓库的 `repo-code:rw` 与 `repo-release:rw` 权限）后，`release.yml` 会在 GitHub Release 发布成功后执行 `scripts/cnb-release.mjs`，自动将源码 tag 以及桌面安装包（`.exe` / `.dmg`）、ZIP 免安装包（`.zip`）、Linux Runtime（`.tar.gz`）和签名清单（`argon-runtime-manifest.json` / `.sig`）同步上传到腾讯 CNB 镜像源 `https://cnb.cool/ark1ee/argon`。

桌面应用在“设置 → 通用 → 应用更新”（以及远程环境缺少 Runtime 时的安装卡片）中提供“更新与 Runtime 下载源”切换（GitHub 官方 / 腾讯 CNB 国内镜像，中文环境默认选腾讯 CNB）、“启动时自动检查更新”开关，以及手动检查、直接下载对应系统的安装包到系统“下载”目录、一键打开安装包或在文件夹中显示的能力。配置保存在 `<userData>/updates.json`。

## 集成窗口按钮

macOS 和 Windows 使用 `titleBarStyle: hidden`，去掉独立系统标题栏。macOS 红黄绿按钮位于侧栏顶行，左侧预留 88px；Windows 用 `titleBarOverlay` 保留系统窗口按钮，颜色跟随系统主题，右侧按 Window Controls Overlay 的安全区留白。窄窗口下工具栏可横向滚动，不进入系统按钮区域。Linux 默认使用系统标题栏；在“设置 → 通用”关闭“使用系统标题栏”后改为无边框窗口，最小化 / 最大化 / 关闭按钮由 web 端绘制在右侧（D40）。

main 通过页面查询参数 `windowChrome` 传递纯显示提示，不暴露原生能力。普通浏览器没有该参数，布局保持原样。顶栏使用 CSS 拖拽区域，按钮、链接和输入框标记 no-drag；连接页顶部也保留拖拽带。实现参考 [Electron 自定义标题栏](https://www.electronjs.org/docs/latest/tutorial/custom-title-bar)。

修改窗口创建选项后需重启桌面应用，单独刷新前端不会更新原生窗口配置。macOS 打包冒烟和内容截图已验证，Windows 原生按钮、DPI 与贴靠行为仍需 Windows CI / 实机验收。

### 社区插件与 Bun 下载源

社区插件（magpie）默认关闭，在 设置 → 插件 里启用。插件宿主需要 Bun：第一次启用时，
backend 在**它所在的机器**上下载 Bun（约 30–40 MB），面板显示进度；下载失败会显示失败的 URL，
可以换下载源后重试。关闭后 backend 不启动插件宿主，插件提供的模型也会消失。
如果 backend 机器上已经装了 Bun（在 PATH、`$BUN_INSTALL/bin` 或 `~/.bun/bin` 里找到，且版本为
1.x、不低于 1.3.14），启用时可以选择直接使用它，不必下载。选择不会自动切换：已安装的 Bun 之后被删掉或
降级到不兼容的版本时，面板显示原因，由用户决定改为下载。backend 设置了 `MAGPIE_PI_BUN` 时以它为准。
开关、Bun 来源和下载源保存在 `$ARGON_HOME/plugins.json`。升级前就装过插件的用户没有这个文件，
此时视为已启用。

下载源（面板里选择，或用环境变量 `ARGON_BUN_MIRROR` 在 backend 上固定，后者优先，
面板只显示不可改）：

| 值               | 下载源                                                       |
| ---------------- | ------------------------------------------------------------ |
| `github`（默认） | GitHub 官方 releases                                         |
| `npmmirror`      | npmmirror 二进制镜像入口                                     |
| `npmmirror-cdn`  | npmmirror CDN 直连（与上一项为同一镜像服务，不是独立备用源） |
| 自定义 HTTPS URL | 自建或可信镜像的基础地址                                     |

PowerShell 持久化设置环境变量（设置后彻底退出并重新启动 Argon）：

```powershell
[Environment]::SetEnvironmentVariable("ARGON_BUN_MIRROR", "npmmirror", "User")
```

自定义地址会拼接 `/bun-v1.4.2/<平台文件名>.zip`；不要填写压缩包完整地址。
地址不能包含凭证、query 或 fragment。无自动回退，不会静默访问其他第三方源。
所有来源均使用 magpie-pi 内置的固定 SHA-256 校验，镜像不能替换二进制。
已有缓存或设置了 `MAGPIE_PI_BUN` 时不会重新下载；magpie 升级 Bun 版本后，已启用的用户会在
backend 启动时自动重新下载（同样显示在面板里）。
npmmirror 两个入口已检查 Windows x64 baseline 1.4.2 文件的 HEAD 可访问性，
不代表所有版本和平台均可用，也不代表已验证 Windows 运行。
实现依赖 magpie-pi ≥ 0.3.2 的嵌入接口 `prepareBun` / `bunReady` / `findBun`（`backend/src/magpie-host.ts`）。
Windows 上需要 ≥ 0.3.3：更早的版本启动插件宿主时会弹出一个控制台窗口。

## Linux

设计见 D40。安装包：AppImage（内置 rg / fd，electron-updater 原地更新）、deb 和 pacman（`.pkg.tar.zst`，rg / fd、git、ssh 作为系统依赖，更新走“下载安装包”）。三种包分开打，打包时通过 `extraMetadata.argonLinuxPackage` 写入包类型。Wayland 会话默认开启 `--enable-wayland-ime`。Ubuntu 24.04+ 上 AppImage 可能因 AppArmor 限制非特权 userns 而无法启动 Chromium 沙箱，此时建议安装 deb；不默认加 `--no-sandbox`。
