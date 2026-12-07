# 安装包与运行包体积优化（草案）

记录 Desktop 安装包与 Runtime 运行包体积构成的现状分析、可行优化方向、参考对比及后续落地顺序。

## 现状与体积构成

- **Desktop 压缩包**：约 150 MB。
  - 本地 `linux-unpacked` 解压后约 380 MiB：
    - Electron 等壳层文件（除 `resources`）：约 274 MiB
    - `app.asar`：约 80 MiB（其中前端 renderer 15.7 MiB、`pi-coding-agent` 16 MiB、OpenAI SDK 9.7 MiB、Google GenAI SDK 6.9 MiB、Anthropic SDK 3.8 MiB）
    - `app.asar.unpacked`：约 17 MiB
    - `rg` / `fd`：约 9.5 MiB
- **Runtime 压缩包**：约 90 MB（`.tar.gz`）。
  - 核心大头为内嵌的 Node 24 二进制（解压约 110 MB，gzip 后约 35–45 MB），其次为 `rg` / `fd` 与 `app/node_modules`。

## 压缩与裁剪优化方向（按性价比排序）

1. **Desktop 开启极限压缩**：在 `packages/desktop/package.json` 的 `build` 顶层开启 `"compression": "maximum"`（当前默认 `normal`），预计可直接省下 10–20 MB，代价仅是构建耗时略增。同时需检查 `deb` / `pacman` 已在系统依赖中声明 `ripgrep`、`fd-find`/`fd`，却仍通过 `extraResources` 打包 `.search-tools`（9.5 MiB）的重复问题。
2. **Runtime 评估更高压缩比算法**：从 `.tar.gz` 切换为 `.tar.xz` 或 `.tar.zst`。对内嵌 Node 24 与 `rg`/`fd` 等大二进制，`.tar.xz` / `.tar.zst` 收益明显（预计可将 90 MB 压至 60–70 MB），但需结合 `installer.ts` 验证远端解压工具可用性与解压耗时；若保持 `.tar.gz`，可先试 `gzip -9`（小幅收益）。
3. **Runtime 同步非运行文件排除规则**：将 Desktop 已有的排除规则（`.map`、`.d.ts`/`.d.cts`/`.d.mts`、`.tsbuildinfo`、`test`/`tests`/`__tests__`/`example`/`examples`）同步到 `scripts/runtime/build-container.mjs`。注意保留许可证，且**不能粗暴删除所有 `.ts`**（pi、扩展加载与 `jiti` 可能依赖其中部分源码）。
4. **依赖体积审计与低优先级项**：按目录/包输出体积排行，排查第三方包重复产物（ESM/CJS 双份、renderer 中 `shiki`/`mermaid` 资源等）。Electron `locales` 裁剪（未压缩 7.8 MiB，压缩后不足 2 MB）收益有限，作为低优先级项。

## 参考对比

- **VS Code**：实际安装包约 100–145 MB（与 Argon 差距仅 20–40 MB），主要靠 LZMA2 / `xz` 极限压缩、核心零重依赖并全量 bundle、重功能通过扩展按需下载，以及自编译 Electron。
- **pi-coding-agent 官方分发**：独立二进制采用 `bun build --compile`（打包 CLI + 两个 worker + Bun 运行时，约 40–55 MB）。Argon Runtime 依赖 Node 24、`@lydell/node-pty` 原生模块、`jiti` 动态扩展与 `patches/` 补丁，切 Bun 兼容风险高，Node SEA 也不省体积，暂不采用。

## Linux 发行版拆分系统依赖

- **Arch Linux（可行且成熟）**：官方源维护带版本号的 `electronXX` 包。通过 `PKGBUILD` 依赖系统 `electron45`、`ripgrep`、`fd` 等，包内仅放 `app.asar` + `app.asar.unpacked` + 启动脚本，Desktop 安装包可降至 **~35 MB**。
  - 注意事项：原生模块（如 `node-pty`）绑定 Electron 的 Node ABI，依赖必须钉住主版本；同时需关闭应用内自动更新（交由 `pacman` 管理）。
- **Ubuntu / Debian（拆 Electron 不可行）**：官方源没有 `electron` 包，`.deb` 无法拆掉 Electron（Flatpak 仅靠 OSTree 底层去重，维护成本高）。
- **Runtime 拆 Node**：可在 Arch、Ubuntu 26.04 等自带 Node `>= 22.19` 的发行版提供可选的“无 Node 精简版”（约 20–30 MB），但不取代自包含版。

## 不建议优先做的方向

- 迁移 Tauri / 系统 WebView（属于架构迁移，需重新解决本地 backend 运行时、进程管理与平台兼容）。
- UPX 压缩 Electron / Node 二进制（存在启动、兼容性与杀软误报风险）。
- 强行整包 bundle `pi`（容易破坏 worker、动态导入、WASM 与扩展加载）。
- 删减模型 SDK（会影响多模型支持）。

## 合理预期与落地顺序

- **合理预期**：不换架构的前提下，Desktop 下限约 **120–135 MB**（Arch 系统 Electron 版除外）；Runtime 换用 `xz`/`zstd` 压缩后约 **60–70 MB**。
- **落地顺序**：
  1. Desktop 开启 `"compression": "maximum"`，对比各平台安装包体积。
  2. Runtime 对比 `gzip -9` / `xz` / `zstd` 的体积与解压耗时，确认远端解压约束。
  3. Runtime 同步非运行文件排除规则并输出依赖体积审计报告。
  4. 评估 Arch Linux `PKGBUILD`（系统 Electron）与无 Node 轻量版 Runtime。
