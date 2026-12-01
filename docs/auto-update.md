# 桌面应用无缝自动更新与签名方案

> **状态**：待实施（等待 Apple Developer Program 证书到位后一起落地）

## 1. 背景与目标

当前桌面端的更新机制（`packages/desktop/src/updater.ts`）只是“检查版本 + 下载完整安装包（`.dmg` / `.exe`）+ 打开安装包”，用户仍需手动点击安装。同时，目前尚未配置 macOS / Windows 代码签名与公证，下载和首次运行会遇到系统安全拦截。

目标体验：

- **免手动点安装包**：后台静默检查并下载更新（支持差分更新，只下变动部分），就绪后由用户点击“重启并更新”（或在退出应用时自动安装），完成后自动重启到新版本。
- **消除系统安全警告**：macOS 通过 Apple 公证，Windows 通过代码签名解决 SmartScreen 拦截并降低杀毒软件误报。
- **兼容现有双下载源**：继续同时支持 GitHub 官方 Release 与腾讯 CNB 国内镜像（中文环境默认 CNB）。

---

## 2. 总体选型

采用 **`electron-updater`（`electron-builder` 官方配套）+ Generic 双源**，一套代码同时覆盖 Windows 和 macOS（后续若开放 Linux AppImage 也可直接复用）：

| 平台        | 更新引擎（底层）                   | 更新产物                                                            | 证书方案                                                                                                        |
| :---------- | :--------------------------------- | :------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------- |
| **macOS**   | `electron-updater` → Squirrel.Mac  | `.zip` + `.blockmap` + `latest-mac.yml`（另保留 `.dmg` 供首次安装） | Apple Developer Program（\$99/年）Developer ID 签名 + Apple 公证                                                |
| **Windows** | `electron-updater` → NSIS 静默覆盖 | `.exe` + `.blockmap` + `latest.yml`                                 | 早期用 **SignPath Foundation** 开源免费签名（或过渡期先无签名跑通自动更新，后续补签名 / Azure Trusted Signing） |

### 为什么选 `electron-updater`？

1. **与现有打包栈零冲突**：桌面端已使用 `electron-builder`（`packages/desktop/package.json`）打 NSIS 与 DMG，直接配套 `electron-updater` 无需改安装格式（不像 Electron 内置 `autoUpdater` 强绑 Squirrel.Windows，不支持自选安装目录）。
2. **原生支持差分更新**：依赖 `.blockmap` 只下载变更块，避免每次更新拉取 100MB+ 完整安装包。
3. **支持双源切换**：使用 `generic` provider，把 `latest.yml` / `latest-mac.yml` 与 `.blockmap` 同步上传到 GitHub Release 和 CNB Release，客户端按用户选择的源调用 `autoUpdater.setFeedURL(...)` 即可。

---

## 3. 证书与信任体系准备

### 3.1 macOS：Apple Developer 签名与公证（\$99 / 年）

macOS 的 Squirrel.Mac **硬性要求应用经过 Developer ID 签名**，未签名应用调用 `electron-updater` 会直接报错拒绝安装。

有了个人或企业的 Apple Developer Program 账号后，首次安装警告和自动更新会一次性全部解决。接入 CI 需准备以下 GitHub Actions Secrets：

- `CSC_LINK`：导出的 `Developer ID Application` 证书（`.p12` 的 Base64 内容）
- `CSC_KEY_PASSWORD`：`.p12` 证书导出密码
- `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`（或使用 App Store Connect API Key：`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`）供 `notarytool` 自动公证

### 3.2 Windows：SmartScreen 与杀毒误报治理

Windows 上 `electron-updater`（NSIS 静默覆盖）**无签名技术上也能跑通**，但未签名的 `.exe` 从 GitHub 下载会触发 SmartScreen 蓝屏警告，后台自下载执行也容易被 Defender / 360 / 火绒拦截。

- **当前阶段首选：SignPath Foundation（开源免费）**
  - 无硬性 GitHub Star 数量要求，适合早期公开开源项目。
  - 核心条件：公开仓库 + OSI 认可的开源协议（非商业双许可）、已有公开 Release 和清晰 README、持续活跃维护、免费分发、通过公开 CI（GitHub Actions）自动签名并在仓库声明代码签名政策。
  - 注意：签出的发布者名称会显示为 `SignPath Foundation`。
- **后续可选升级**：若将来需要以自有主体名称签名或商业分发，可切换至微软官方 **Azure Trusted Signing**（约 \$9.99/月起，云签名无需硬件狗、SmartScreen 信誉建立极快，需核对当时支持的国家/地区与主体资质）或传统 OV/EV 云 HSM 证书。
- **减少杀软误报的辅助措施**：
  - 发版后若遇到误报，向 Microsoft Security Intelligence 提交误报申诉（已签名包审核快）；
  - 国内常用杀软（360、火绒、腾讯电脑管家）可走开发者白名单认证；
  - 保持标准 `electron-builder` 产物结构，不做 UPX 加壳或混淆。

---

## 4. Argon 架构适配与双平台难点

Argon 的 `backend` 打包在应用内部（`app.asar.unpacked`），由主进程通过 `utilityProcess` 拉起，并非独立系统服务。更新时 `electron-updater` 会整体替换 `Argon.app` 或 Windows 安装目录，**`main`、`renderer`、`backend` 与内置的 `rg`/`fd` 会原子性地一起升级，没有架构冲突**。

需要重点处理以下平台细节：

### 4.1 macOS 细节

1. **内部原生二进制一并签名与 Hardened Runtime**：
   - `asarUnpack` 和 `extraResources` 包含 `rg`、`fd`、`node-pty`、`quickjs-wasi`、`photon-node` 等 Mach-O / `.node` / `.dylib` 文件。
   - 公证要求开启 `hardenedRuntime: true` 并提供 `packages/desktop/build/entitlements.mac.plist`（包含 Electron / V8 / QuickJS / node-pty 常见的 `allow-jit`、`allow-unsigned-executable-memory`、`disable-library-validation` 等权限），确保所有内置二进制都被 `electron-builder` 正确签名并通过公证。
2. **App Translocation 与只读路径**：
   - 若用户未把 `Argon.app` 拖入 `/Applications`，而是直接在“下载”目录或 `.dmg` 卷内运行，系统会挂载为只读路径，原地替换必然失败。
   - 需在触发自动更新前检测运行路径是否可写 / 是否处于 `AppTranslocation`，若不可写则提示用户将应用移至 `/Applications`，或降级回手动打开 `.dmg`。

### 4.2 Windows 细节

1. **文件占用锁（最关键）**：
   - Windows 不允许覆盖正在被占用的 `.exe` / `.dll` / `.node`。
   - 调用 `autoUpdater.quitAndInstall(true, true)`（静默安装 + 安装后自动重启）前，必须：
     - 设置正在更新的退出标志，**绕过“关闭窗口隐藏到托盘”的拦截**；
     - 完整执行现有优雅退出流程，等待 `utilityProcess` backend 关闭服务、dispose 会话，并确保其拉起的 **MCP 子进程、`node-pty`、`wsl-keeper`** 全部退出（保留超时强杀兜底），防止安装器因文件锁失败。
2. **安装目录权限（UAC）**：
   - 当前 NSIS 配置为 `perMachine: false`（默认安装到 `%LOCALAPPDATA%\Programs\Argon`），无需管理员权限，静默更新不会弹 UAC。
   - 因允许用户自定义安装目录（`allowToChangeInstallationDirectory: true`），若用户手动安装到了 `C:\Program Files\Argon`，静默覆盖可能触发 UAC 弹窗或失败，需做好错误捕获与降级提示（提供“打开安装包手动更新”兜底）。

### 4.3 双平台通用细节

- **不打断正在运行的 Agent 任务**：设置 `autoUpdater.autoInstallOnAppQuit = true`，下载完成后只展示“新版本已就绪，重启并更新”按钮；点击前若当前仍有运行中的会话任务，给出确认提示，避免中途强杀正在执行的工具或代码修改。
- **与远端 / WSL Runtime 独立**：`electron-updater` 仅负责本机桌面端更新；远端 SSH 与 WSL 的独立 Linux Runtime 仍沿用现有签名清单（`argon-runtime-manifest.json` + `.sig`）机制，互不影响。

---

## 5. 待落地实施清单

等 Apple 开发者证书准备就绪后，按以下顺序改造：

### 第一步：打包与签名配置

1. **`packages/desktop/package.json`**
   - 添加运行时依赖 `electron-updater`。
   - `build.mac.target` 从 `["dmg"]` 改为 `["dmg", "zip"]`（保留 `.dmg` 供首次安装，新增 `.zip` 供 Squirrel.Mac 自动更新）。
   - `build.mac` 增加 `hardenedRuntime: true`、`gatekeeperAssess: false`、`entitlements` 与 `entitlementsInherit` 指向 `build/entitlements.mac.plist`。
   - `build.publish` 配置为 `generic` provider（占位 URL，实际由运行时按用户选择的 GitHub / CNB 源动态设置），确保打包时生成 `latest.yml`、`latest-mac.yml` 与 `.blockmap`。
2. **`packages/desktop/build/entitlements.mac.plist`**
   - 新增 macOS Hardened Runtime 权限清单文件。

### 第二步：CI 与双源发版改造

3. **`.github/workflows/desktop.yml`**
   - macOS job 移除 `CSC_IDENTITY_AUTO_DISCOVERY: "false"`（仅在未配置证书的 PR/本地构建时关闭），注入 Apple 签名和公证 Secrets。
   - Windows job 后续接入 SignPath（或在未配签名 Secrets 时保持无签名打包，不阻塞发版）。
   - `upload-artifact` 产物路径补齐：
     - `packages/desktop/dist/*.zip`
     - `packages/desktop/dist/*.blockmap`
     - `packages/desktop/dist/latest*.yml`
4. **`.github/workflows/release.yml`**
   - GitHub Release 上传和 `scripts/cnb-release.mjs` 同步的 `assets` 列表同步补齐 `artifacts/*.zip`、`artifacts/*.blockmap`、`artifacts/latest*.yml`。
   - 确认 GitHub Release 与 CNB Release 的直链结构均能被 `electron-updater` 的 `generic` provider 正确解析 `latest*.yml` 及同目录下引用的 `.exe`/`.zip`/`.blockmap`。

### 第三步：桌面主进程与前端交互改造

5. **`packages/desktop/src/updater.ts` 与 `packages/desktop/src/main.ts`**
   - 接入 `electron-updater` 的 `autoUpdater`，保留现有的 `updates.json` 偏好配置（`autoCheck`、`source: "github" | "cnb"`）。
   - 根据 `source` 动态拼接 Feed URL 并调用 `autoUpdater.setFeedURL({ provider: "generic", url })`。
   - 将 `checking-for-update`、`update-available`、`download-progress`、`update-downloaded`、`error` 事件映射到现有的 `DesktopUpdateState`（按需扩展“已下载，待重启安装”状态）。
   - 在 `installAndRestart()` 中标记“允许真正退出”，走完 backend 与子进程清理后再调用 `autoUpdater.quitAndInstall(true, true)`。
   - 保留降级路径：在开发模式、未签名 macOS 或只读目录场景下，仍可退回到打开 Release 页面或下载安装包。
6. **`packages/web`（设置 → 通用 → 应用更新）**
   - 补充“重启并更新”按钮、下载百分比进度条、以及“当前有任务运行中”的二次确认提示。
   - 同步更新 `en.ts` 与 `zh-CN.ts` 文案。

---

## 6. 验收清单

- [ ] **macOS 签名与公证校验**：对打出的 `.app` 与 `.dmg` 分别执行 `codesign --verify --deep --strict`、`spctl --assess --type execute -vv`、`xcrun stapler validate` 全部通过；确认内置的 `rg`/`fd` 与 `.node` 原生模块均已签名。
- [ ] **macOS 端到端自动更新**：安装旧版本 `.app` 到 `/Applications`，发布新版本（或指向测试 Release），验证检查 → 静默差分下载 → 点击“重启并更新” → 自动替换为新版本并正常拉起 backend。
- [ ] **Windows 端到端自动更新**：安装旧版本 NSIS，启动并运行过会话/MCP/终端，验证检查 → 静默差分下载 → 点击“重启并更新” → 所有子进程无残留、无文件占用报错、静默覆盖并自动重启。
- [ ] **双源切换验证**：分别在 GitHub 源和腾讯 CNB 源下验证检查更新与下载成功。
- [ ] **异常降级验证**：在 macOS `.dmg` 只读卷内直接运行时，验证自动更新能识别只读环境并给出清晰提示，而非静默报错。
- [ ] **CI 回归**：`npm run typecheck`、`npm test`、`npm run lint` 与 `npm run smoke:desktop` 全部通过。
