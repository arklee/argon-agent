# D40. Linux 桌面：打包格式、标题栏与托盘

状态：2026-12-06 决定，第一版实现中。沙箱（D15 的 Linux 部分）不在本决策范围内。

## 背景

backend 早已能在 Linux 上运行（远程 runtime，D25），PTY、ssh、shell 环境都是 POSIX 一套。缺的是桌面壳：打包、窗口外观、后台常驻和自动更新。Linux 桌面环境差异大：

- 托盘走 StatusNotifierItem（SNI，D-Bus）。KDE、Cinnamon、XFCE、Ubuntu 的 GNOME（自带 AppIndicator 扩展）都能显示；原版 GNOME 不装扩展就看不见。Electron 的 `Tray` 在 Linux 上也用 SNI。
- 托盘看不见时，多数应用照样"关窗即隐藏"，留下找不回的后台进程。主机是否能显示托盘可以查到：D-Bus 上 `org.kde.StatusNotifierWatcher` 的 `IsStatusNotifierHostRegistered`。
- 无边框窗口在 X11 / Wayland、各桌面上表现不一；KDE 用户普遍习惯系统标题栏。
- AppImage 自包含、能被 electron-updater 原地更新，但在 Ubuntu 22.04+ 依赖 libfuse2，24.04 的 AppArmor 限制非特权 userns，可能导致 Chromium 沙箱启动失败。deb / pacman 包能把 chrome-sandbox 设为 SUID、注册 .desktop，也能声明系统依赖。

## 决定

1. **打包格式**：AppImage、deb、pacman（`.pkg.tar.zst`）。先只出 x64。暂不上传 AUR，也不做 rpm / Flatpak / Snap（Flatpak 的沙箱与"执行任意 shell 命令"冲突）。
2. **系统依赖**：deb 和 pacman 包不内置 rg / fd，改为声明依赖（deb：`ripgrep`、`fd-find`；Arch：`ripgrep`、`fd`），另声明 `git`、ssh 客户端。pi 查找 fd 时已兼容 Debian 的 `fdfind`。AppImage 继续内置 rg / fd（D23）。Electron 本身、node-pty 等按 Electron ABI 编译的原生模块、Bun 在系统仓库里没有对应版本，仍随应用或按现有方式下载。
3. **自动更新**：AppImage 用 electron-updater 原地更新；deb / pacman 只走现有"下载安装包"流程（下载对应格式的包，由用户自己安装）。运行时靠打包时写进 `package.json` 的包类型区分。
4. **标题栏**：Linux 专属设置"使用系统标题栏"，默认开。开：系统边框，应用内不画窗口按钮。关：无边框窗口，web 端自己画最小化 / 最大化 / 关闭按钮，布局与 Windows 一致（右侧）。不用 Electron 的 `titleBarOverlay`（它在 Linux 上的按钮风格与 GNOME、KDE 都不搭）。切换后立即重建窗口。首次引导的外观页也提供同一个开关，并指向“设置 → 外观 → 窗口”；重建窗口后保留在外观页。
5. **托盘与后台**：启动时检测 SNI 主机。可用则建托盘，关窗即隐藏，与 macOS / Windows 一致；不可用则不建托盘，关闭最后一个窗口即退出。设置里提供"关闭窗口后保留在后台"，默认跟随检测结果；用户在托盘不可用时强行打开，提示只能通过再次启动应用唤回窗口（单实例会聚焦已有窗口）。
6. **Wayland 输入法**：Wayland 会话下默认加 `--enable-wayland-ime`，保证 fcitx5 / ibus 中文输入。
7. **CI**：桌面工作流加 linux-x64（ubuntu-22.04，保证较低的 glibc 下限），三种包都打，xvfb 下跑离线冒烟；发布流程纳入 Linux 安装包。

## 理由

- 三种格式覆盖主流发行版：AppImage 通用，deb 覆盖 Debian / Ubuntu，pacman 覆盖 Arch 系。electron-builder 都直接支持，成本低。
- 系统包管理器能装的工具交给系统，安全更新由发行版负责，安装包也更小。
- 检测 SNI 比"一律隐藏"或"一律退出"都好：KDE 用户得到常驻托盘，原版 GNOME 用户不会留下看不见的进程。
- 系统标题栏默认开最稳，不需要按桌面环境猜默认值。

## 考虑过的方案

- **用系统自带的 Electron（Arch 惯例）**：ABI 必须正好对上我们钉的版本，官方仓库的升级节奏不受控，否决。
- **默认 `--no-sandbox` 绕过 AppImage 的 userns 问题**：削弱 renderer 隔离，否决；遇到时建议改用 deb。
- **按桌面环境决定标题栏默认值**：猜测不可靠，收益小，否决。

## 何时重新评估

- 用户量起来后：arm64、rpm、AUR、Flatpak。
- Electron 在 Linux 上提供原生托盘可用性 API 时，去掉自己的 D-Bus 检测。
