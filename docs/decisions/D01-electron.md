# D1. 用 Electron，不用 Tauri

**决定**：桌面壳用 Electron + React + Tailwind CSS。

**原因**：pi 的核心是 TypeScript 包（`@earendil-works/pi-coding-agent`），SDK 可以在 Node 进程内直接嵌入。Electron 本身带 Node，后端和前端用同一种语言，类型也能共享。Tauri 的后端是 Rust，只能把 pi 当子进程跑，没法直接用 SDK。

**什么时候重新评估**：如果以后只走 RPC 子进程方案，或者安装包体积、内存占用成了主要矛盾。
