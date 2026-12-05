# D3. 后端放在独立进程，不放 Electron main

percho 把 SDK 直接跑在 main 进程里，能用，但有几个问题：

- 加载会话 JSONL、用 jiti 编译用户的 TS 扩展、执行压缩、处理大段工具输出，都会阻塞 main 的事件循环，整个窗口会跟着卡住。
- 用户扩展是任意代码。放在 main 里就拥有 main 的权限，一旦死循环或崩溃，整个应用都会挂掉。

**决定**：后端是一个纯 Node 包（`packages/backend`），不依赖任何 Electron API。到 Electron 阶段，它跑在 `utilityProcess` 里，由 main 负责拉起和监控。
