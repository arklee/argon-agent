# Electrobun + Bun 替代方案评估与实测（草案）

状态：调研 / 草案（2026-12-09）

## 背景与动机

目前 Argon 桌面端基于 **Electron 45 + Node.js 24**（[D1](decisions/D01-electron.md)、[D14](decisions/D14-electron-packaging.md)）。考虑改用 **Electrobun + Bun** 的主要动机：

1. **减小应用体积**：macOS（WKWebView）与 Windows（WebView2）复用系统 WebView，不再强行打包 Chromium/CEF，安装包体积可从 ~100–150 MB 降至 ~15–30 MB；Linux 可评估提供“不带 CEF（WebKitGTK）”和“带 CEF”两个版本。
2. **统一运行时**：`pi` 本身支持 Bun 驱动，且社区插件 `magpie-pi` 已经需要 Bun（当前通过 `prepareBun` 单独下载 30–40 MB 二进制）。若桌面与远端统一使用 Bun，有望省掉重复下载与双运行时维护成本。

## 架构优势

- **业务层解耦度高**：Argon 遵循远程优先（[D4](decisions/D04-remote-first.md)）与 WebSocket 传输（[D6](decisions/D06-transport.md)），前端仅通过极薄的 bridge（`setTheme`、`connections`、`windowChrome`）与桌面壳通信，不依赖 Electron IPC 生态，换壳对业务代码影响小。
- **冷启动更快**：Bun 进程冷启动快于 Node，对需要频繁拉起 `argon start` / `argon bridge` 的远端连接尤其有利。

## 核心风险与缺口

### 1. 后端切 Bun 的依赖风险

`pi` 本身支持 Bun，但 `packages/backend/package.json` 存在多个依赖 Node 底层行为的重型包：

- `@lydell/node-pty`（右侧面板终端）：原生 N-API addon，需实测 Bun 下的 spawn / resize / 退出行为（尤其 Windows ConPTY）。
- `playwright-core`（内置浏览器控制，D37/D41）：需实测 Bun 下子进程管道通信与浏览器启动。
- `undici`（全局代理 `HTTP(S)_PROXY`）：Bun 内置自己的 `fetch`，`undici` 的 `setGlobalDispatcher(ProxyAgent)` 未必能拦截 Bun 的全局 `fetch`。
- 动态加载与补丁：`jiti`、QuickJS / Photon WASM、`@anthropic-ai/sandbox-runtime`，以及 `patch-package` 补丁流程。

### 2. WebView 差异（Safari 正常 ≠ 三端 WebView 正常）

- **语音输入（D38）**：`MediaRecorder` 与麦克风权限在 macOS WKWebView 需原生权限回调，Linux 无 CEF 的 WebKitGTK 对 `MediaRecorder` 支持较弱。
- **Linux WebKitGTK 体验**：Tailwind v4 现代 CSS、CodeMirror 6、终端（Canvas/WebGL）与 Wayland 中文输入法在 WebKitGTK 下与 Chromium 存在差异，无 CEF 版可能长期处于高 bug 维护状态。
- **自定义协议与 `Origin` 校验**：Argon 依赖 `argon://app` 做严格的 WebSocket `Origin` 校验（不放宽 `null` Origin）。需确认 Electrobun 的 `views://` 在三端发出的 `Origin` header 是否一致，以及是否触发本地 `ws://127.0.0.1` 的混合内容限制。

### 3. Electrobun 成熟度 vs 现有桌面工程化能力

对照 [desktop.md](desktop.md)，以下已落地的 Electron 能力切到 Electrobun 后需要重写或重新踩坑：

- **集成窗口按钮**：macOS `titleBarStyle: hidden`、Windows `titleBarOverlay`（WCO 安全区 + 跟随主题）、Linux 无边框自绘按钮（D40）。
- **托盘与生命周期**：关闭隐藏到托盘、Linux StatusNotifierItem 检测、退出时优雅 dispose backend + 10s 超时兜底。
- **打包、签名与更新体系**：现有 DMG / NSIS / AppImage / deb / pacman、`Argon.icon`、`rg`/`fd` 随包内置、GitHub + 腾讯 CNB 双源更新与 `electron-updater` 不兼容，CI 与发布流水线需重写。
- **Linux 双版本维护成本**：Linux 已有 `AppImage / deb / pacman` × `x64 / arm64`，若再拆“带 CEF / 不带 CEF”，产物数量、CI 耗时与更新器匹配逻辑都会翻倍。

## 远端 Runtime 同步切 Bun 的评估

远端 Runtime（[scripts/runtime/build.mjs](../scripts/runtime/build.mjs)）本身是自包含的 Linux `.tar.gz`（内置运行时 + backend + `node_modules`），不依赖目标机预装 Node，因此在打包结构上可以平替为 Bun：

- **好处**：本地与远端运行时统一；SSH 建连时 `argon start` / `argon bridge` 冷启动更快；远端 `magpie-pi` 可通过 `MAGPIE_PI_BUN` 直接复用 Runtime 自带的 Bun。
- **Linux 远端特有注意点**：
  1. x64 必须选用 **`bun-linux-x64-baseline`**（避免老服务器无 AVX2 报 `Illegal instruction`）；
  2. 核对 Bun 二进制的最低 glibc 要求，保持与现有 `--allow-glibc` 基线一致；
  3. 实测 Linux Bun 下 `ws` 在 Unix Domain Socket（`ARGON_SOCKET`）上的监听、连接与半关闭行为。

## 分步验证计划

1. **第一步：验证 Bun 驱动 `packages/backend`**（不碰桌面壳，低成本排除后端 80% 不确定性）。
2. **第二步：最小 Electrobun 壳 POC**（仅在第一步通过后开展，重点验证 `Origin` + WS、语音输入、CodeMirror 6 / 终端 / IME、自定义标题栏与托盘）。

## 第一步实测记录：Bun 驱动 backend

- **测试环境**：Linux x64（WSL2 `6.6.114.1-microsoft-standard-WSL2`），Bun `1.3.14`

| 测试项                                              | 结果                 | 关键现象与结论                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Backend 启动与 TCP WebSocket                     | **通过（已适配）**   | 在 `packages/backend/src/http-proxy.ts` 增加 Bun 检测（跳过 `undici` 全局 dispatcher，由 Bun 原生 `fetch` 读取 `process.env` 代理变量）后，`bun packages/backend/src/main.ts` 可正常启动监听、加载 `magpie-pi`（1.4.2），并响应 WebSocket 协议握手（`4401 unauthorized` 校验正常触发）。 |
| 2. Unix Domain Socket（`ARGON_SOCKET`）             | **已解除阻断**       | 与第 1 项同一启动路径，已可通过 `http-proxy.ts` 初始化；本地新增 `npm run dev:bun`（`scripts/dev.mjs --bun`）用于直接联调。                                                                                                                                                              |
| 3. `@lydell/node-pty`                               | **通过**             | `spawn("/bin/sh")`、写入命令读取输出、`resize(100, 30)` 及退出（`exitCode=0`）均正常。                                                                                                                                                                                                   |
| 4. `undici` 全局代理与 `fetch`                      | **不兼容（需改造）** | `undici.setGlobalDispatcher(ProxyAgent)` **无法拦截** Bun 内置的全局 `fetch`（测试指向不可达代理 `127.0.0.1:59999`，Bun `fetch` 仍直接绕过并发出请求）。若切 Bun，代理注入需改为按 Bun `fetch({ proxy })` 或环境变量/自定义封装处理，不能沿用 `undici.setGlobalDispatcher`。             |
| 5. `playwright-core`                                | **基础导入通过**     | `require("playwright-core")` 正常，`chromium.launch` 存在（未在无桌面环境下实测拉起完整浏览器）。                                                                                                                                                                                        |
| 6. `pi` SDK + WASM + `magpie-pi`                    | **部分通过**         | `@earendil-works/pi-coding-agent`、`quickjs-wasi`、`@silvia-odwyer/photon-node` 在 Bun 下均正常导入；`magpie-pi` 报 `Cannot find package 'magpie-pi'`（需确认工作区依赖安装或 `exports` 解析）。                                                                                         |
| 7. 后端 Vitest 测试套件（`bun --bun x vitest run`） | **96/105 文件通过**  | 共 105 个测试文件、894 个用例：**96 文件 / 867 用例通过**，**9 文件 / 25 用例失败**（2 skipped，10 errors），耗时 33.46s。典型失败集中在 `ws` 错误事件处理（如 `test/remote.test.ts`、`test/transcription-transport.test.ts` 中的 `ERR_UNHANDLED_ERROR` / `Unhandled Rejection`）。      |

### 第一步结论

1. **核心难点不在 `pi` 或 `node-pty`**：`pi-coding-agent`、WASM（`quickjs-wasi` / `photon-node`）以及原生 N-API 模块 `@lydell/node-pty` 在 Bun `1.3.14` 下均可正常工作，后端 91% 的测试文件（96/105）也能直接跑通。
2. **当前阻断项与必须改造的点**：
   - **启动阻断**：`packages/backend/src/http-proxy.ts` 假设了 Node + `undici` 的 `getGlobalDispatcher().close()` 语义，在 Bun 下直接崩溃，且 Bun 的全局 `fetch` 不受 `undici.setGlobalDispatcher` 控制，需要为 Bun 单独适配代理逻辑。
   - **`ws` 行为差异**：部分测试（`remote.test.ts`、`transcription-transport.test.ts` 等）在 Bun 的 `ws` / `node:events` 兼容层下出现未捕获错误差异，需逐一排查。
   - **后续建议**：若继续推进 Bun 驱动 backend，下一步应先做最小兼容修复（适配 `http-proxy.ts` 跳过/替换 `undici` 全局 dispatcher），再跑通 `ARGON_SOCKET` 与 `npm run smoke` 真实会话冒烟。
