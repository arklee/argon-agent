# Bun / Electrobun 迁移（草案）

状态：评估中（2026-12-09）。在 `bun-electrobun` 分支上维护，专门处理 backend / 远端改用 Bun、桌面壳改用 Electrobun 的工作。定下来后在 decisions/ 加一条，并修订 D1、D14、D40。

早期的思路和动机见 [electrobun-bun-evaluation.md](electrobun-bun-evaluation.md)；本文记录实测结果和分阶段计划，两者有出入时以本文为准。

## 目标

- backend（本机和远端）都跑在 Bun 上。
- 桌面壳改用 Electrobun：macOS 用 WKWebView、Windows 用 WebView2，不再打包 Chromium，大幅减小安装包；Linux 曾考虑提供不带 CEF 和带 CEF 两个版本（见下文，这个设想站不住）。

## 结论

- **backend 改用 Bun：可行，现在就可以开始。** 真实冒烟已经通过，不兼容点都定位到了具体位置。
- **桌面壳改用 Electrobun：暂不整体迁移。** 先只在 macOS 上做原型；Windows 和 Linux 的平台限制太硬。不打算长期同时维护 Electron 和 Electrobun 两套壳：Windows / Linux 没准备好时，宁可整体推迟换壳，也不按平台拆开。

## backend 在 Bun 下的实测（Bun 1.3.14，Linux / WSL2）

### 通过的部分

- **真实冒烟全部通过**：把 `scripts/smoke.ts` 改为用 `bun packages/backend/src/main.ts` 拉起 backend，用 `openai/gpt-6-luna` 跑，结果是握手、建会话、普通对话、幂等、Bash、Edit（保留图片）、Write diff、重连、重新打开会话、清理全部通过。前提是临时绕过下面第 1 条（改成命名空间导入，跑完已撤回）。
- **`@lydell/node-pty` 在 Linux 上可用**：能起 PTY、拿到输出、`tty` 正常、退出码正确。
- **单元测试**：`bun --bun vitest run` 共 915 个，通过 888 个、失败 25 个；同样的测试用 Node 全部通过。这个数字偏悲观：vitest 解析到的是 node_modules 里真正的 `ws` 包，而不是 Bun 内置的 `ws` 替代实现，所以多数 WebSocket 失败在真实运行时不存在（见第 2 条的单独验证）。
- pi 自己有 Bun 分支（`config.js` 的 `isBunRuntime` / `isBunBinary`）。

### 必须修改的不兼容点

1. **`node:module` 没有 `stripTypeScriptTypes`**：`vm-codemode/transform.ts` 是静态导入，导致 backend 启动时直接 SyntaxError。改为 Bun 下用 `Bun.Transpiler`（或别的只去类型的转换器），Node 下照旧。
2. **`ws` 在 Bun 下是内置的替代实现**（用单独脚本对比了 node / bun 的服务端和客户端组合）：
   - 基本的 `noServer` + `handleUpgrade` 收发正常。
   - **`createConnection` 选项被忽略**，客户端仍按 URL 去连。D25 的远程连接靠它让 WebSocket 跑在 `ssh … bridge` / `wsl.exe … bridge` 的 stdio 流上（`remote/gateway.ts` 和桌面 main），在 Bun 下行不通。需要改成：先把 stdio 转发到本地私有 socket，再正常建立 WS 连接。**这是改动最大的一处。**
   - upgrade 阶段手写 `HTTP/1.1 403` 拒绝时，客户端只看到连接断开（Bun 客户端报 "Connection ended"，Node 客户端报 "socket hang up"），`unexpected-response` 事件也未实现。拒绝本身仍然生效，Host / Origin / token 检查不受影响，只是客户端分不清是鉴权失败还是断线；相关测试和错误提示要按这一点调整。
3. **VM codemode**：Bun 下 `Worker` 的 `resourceLimits`（堆上限）大概率不生效，`engine.test.ts` 也失败了（失败原因待确认，可能也是第 1 条导致的）。需要换一种限制 VM 内存的办法，或者接受没有堆上限并记录在案。
4. **远端常驻服务的生命周期**：`runtime-cli.test.ts` 三项失败，涉及转后台时 `closeSync(1/2)` 重定向日志、flock 锁传 fd、owner inode 变化后退出。远端服务的启动和锁要在 Bun 下逐项核对。
5. **代理**：Bun 的 `fetch` 不经过 undici 的 dispatcher，`http-proxy.ts` 和转写 WebSocket（`transcription-transport.test.ts` 断言传入了 dispatcher）都要改成 Bun 的代理方式（`fetch` 的 `proxy` 选项和环境变量）。

### 还没验证

- Windows：node-pty 的 ConPTY、`wsl.exe` 子进程、路径处理。
- `playwright-core`（D37 浏览器控制，Bun 下历来不稳，尤其是 pipe 传输）。
- `@anthropic-ai/sandbox-runtime`（D15）。
- 用户用 jiti 加载的 TS 扩展、MCP 子进程、magpie。
- Photon / QuickJS 的 WASM 加载。

### 远端运行包

- 体积几乎不变：Linux x64 的 Bun 二进制约 93 MB，官方 Node 24 约 110 MB（package-size.md）。
- 真正的好处是只剩一套运行时：magpie 不用再通过 `prepareBun` 单独下载一份 Bun；Bun 有 musl 版本，可以顺带支持 Alpine。
- 不用 `bun build --compile` 打成单文件：node-pty 原生模块、worker、WASM、jiti 都依赖真实的文件布局。保留“Bun 二进制 + app/node_modules”的结构。

## Electrobun 现状（v2.0.8，2026-12-01）

### 体积预估

当前 Linux 解包后 388 MiB，其中 Electron 壳约 274 MiB。去掉 Electron 后，Bun 约 90 MB，`app.asar` 内容（pi、各家模型 SDK、前端）约 80 MiB，再加 rg / fd 和 Electrobun 自身，**解包后约 180–200 MB，压缩包大约是现在的一半**。这之后最大头变成 backend 的 JS 依赖，继续缩减要按 package-size.md 的思路做。

### 各平台

Safari 上的测试只能代表 macOS（WKWebView）；Windows 的 WebView2 本来就是 Chromium，显示风险最小；没测到的是 Linux 的 WebKitGTK。

| 平台 | 状况 |
| --- | --- |
| macOS 14+ | 最成熟。Hutch 负责签名、公证和 staple；增量更新（bsdiff）失败会自动回滚。麦克风权限没有文档：WKWebView 需要原生代码实现 `requestMediaCapturePermissionForOrigin` 回调，自定义协议页面上 getUserMedia 不弹授权框是常见问题，D38 语音输入有风险（录音走 AudioWorklet 采 PCM，格式本身没问题）。 |
| Windows | 官方只支持 **Windows 11+**（ARM64 是 beta）。**WebView2 被强制加上 `--disable-web-security`，无法关闭**（#611）。Authenticode 签名是实验性的。托盘点击没有事件（#570），PNG 托盘图标被忽略（#565），关掉任意窗口会销毁共享的应用菜单（#630）。 |
| Linux | 官方只支持 Ubuntu 24.04+，22.04 有 glibc 不兼容（#626），而 D40 的 glibc 下限是 22.04。**强制 `GDK_BACKEND=x11`，不支持原生 Wayland**（#568）。**带 CEF 的构建仍然链接 GTK3、WebKitGTK 4.1 和 AppIndicator**（#634），所以“带 CEF 版”去不掉 WebKitGTK 依赖，体积又接近 Electron，意义不大。打包只有自解压 tar.gz，没有 AppImage / deb / pacman，D40 的打包格式和系统依赖声明要自己做。 |

### API 缺口（对照 `packages/desktop/src` 当前用到的 Electron API）

- 有：窗口 `titleBarStyle: hidden` 和红绿灯位置、多窗口、托盘、应用菜单和右键菜单、打开文件 / 目录对话框、消息框、`openExternal` / `openPath` / `showItemInFolder` / `moveToTrash`、剪贴板（含图片）、通知、全局快捷键、`executeJavascript`、更新器。
- 没有：单实例锁（#465）、safeStorage（SSH 密码存储，考虑用 `Bun.secrets`，需确认）、保存文件对话框（#633）、权限请求 / 检查回调（D38 只放行主窗口的音频）、自定义协议处理（现在用 `argon://app`）、`session.resolveProxy`、页面截图（`capturePage`）、系统主题读写（`nativeTheme`）。
- **Origin 待实测**：打包后页面来自 `views://`。WKWebView / WebView2 / WebKitGTK 连本机 WebSocket 时带的 Origin 可能是 `null`，这关系到 Origin 白名单能否原样保留（CLAUDE.md 安全一节，不能放宽）。

### 迁移工作量

- `packages/desktop/src` 约 5.9k 行：29 个 `ipcMain.handle` 和 preload 接口改为 Electrobun 的 RPC；`utilityProcess.fork` 改为用同一个 Bun 二进制起子进程；`updater.ts`（625 行，electron-updater）重写；`scripts/dist*.mjs`、`desktop-smoke.mjs` 重写。
- 需要修订的决策：D1（Electron）、D14（打包布局）、D40（Linux 桌面）；D25 的 stdio 桥接方式受上面 `ws` 第 2 条影响。

## 分阶段计划

1. **让 backend 同时支持 Node 和 Bun。** 修上面 5 处；CI 里用两种运行时分别跑测试和冒烟（单测换成能在 Bun 下用真实运行时语义的方式，或者只用冒烟 / 集成测试守 Bun）。这一步不依赖 Electrobun，Node 一直可以兜底。适合写成 brief 交给 Codex。
2. **远端运行包加一个可选的 Bun 版本**，跑 SSH / WSL 验收（`npm run smoke:ssh`、`smoke:remote`）后再决定是否默认使用。
3. **macOS 上的 Electrobun 原型**（约 2–3 天）。验收项：`views://` 页面连本机 WS 时的 Origin、麦克风授权、中文输入法、隐藏标题栏和红绿灯、签名 + 公证 + 增量更新、实际安装包大小、单实例和 SSH 密码存储的替代方案。
4. **Windows / Linux 等 Electrobun 补齐后再做**：支持 Windows 10、可以关闭 `--disable-web-security`、Linux 支持 Wayland 和 22.04 的 glibc。到时如果还没准备好，就整体推迟换壳。

## 参考

- Electrobun：[GitHub](https://github.com/blackboardsh/electrobun)、[v2.0.8 changelog](https://docs.electrobun.dev/electrobun/guides/changelog/v2-0-8/)、[跨平台](https://docs.electrobun.dev/electrobun/guides/cross-platform-development/)、[打包 CEF](https://docs.electrobun.dev/electrobun/apis/bundling-cef/)、[BrowserWindow](https://docs.electrobun.dev/electrobun/apis/browser-window/)、[Utils](https://docs.electrobun.dev/electrobun/apis/utils/)、[Tray](https://docs.electrobun.dev/electrobun/apis/tray/)、[Updater](https://docs.electrobun.dev/electrobun/apis/updater/)、[打包与分发](https://docs.electrobun.dev/electrobun/guides/bundling-and-distribution/)、[代码签名](https://docs.electrobun.dev/electrobun/guides/code-signing/)
- WKWebView 麦克风：[WebKit Bugzilla 259304](https://onbugs.webkit.org/show_bug.cgi?id=259304)、[Apple 论坛](https://developer.apple.com/forums/thread/736193)
