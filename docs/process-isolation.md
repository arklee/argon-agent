# 会话进程隔离（规划草案）

日期：2026-11-29。状态：**草案，尚未讨论定稿，也未开始实现。** 文末“待讨论”逐项定下后，结论写进 decisions.md 新的一节，本文再按定稿修订。

参考：howcode（本机 `~/Code/howcode`，提交 `194c132800f4d7b270215434f850c412735bbe89`）的 `desktop/runtime-host/broker/`。它的 desktop-service 为每个活跃会话 `spawn` 一个独立的 runtime-host 子进程（Node IPC），空闲时回收。

## 现状

Argon 的 backend 是一个进程，所有会话共享（D2、D3）：

- `SessionRegistry` 持有全部 `ManagedSession`，每个会话一个 `AgentSessionRuntime`。
- 共用一个 `ModelRuntime`（读写 `$ARGON_HOME/agent/auth.json`）。
- ~~backend 没有注册 `uncaughtException` / `unhandledRejection` 处理~~：2026-11-29 已加全局兜底（`backend/src/crash-guard.ts`），见下文“先做的低成本措施”第 1 条。desktop main 进程仍没有。
- desktop 在本机 backend 意外退出后会自动重启它：间隔 1 秒，最多 3 次，超过后退出应用（`packages/desktop/src/main.ts` 的 `worker.on("exit")`）。计数不会随时间清零。

## 每个会话一个子进程的好处

1. **崩溃隔离：** 一个会话或扩展崩了，不影响其他会话。
2. **事件循环互不干扰：** 加载大 JSONL、jiti 编译扩展、压缩、处理大段工具输出时，别的会话的流式输出不会卡。D3 把 backend 移出 Electron main 解决的是同类问题，现在问题转到了 backend 内部。
3. **扩展副作用隔离：** 用户扩展是任意代码，可能改 `process.env`、全局对象、留下定时器。会话结束时直接结束进程，比依赖 `session_shutdown` 清理更彻底，MCP 子进程也一并退出。
4. **内存真正释放：** V8 堆很难缩回，进程退出才完全释放。

## 成本与难点

- **有利条件：** `ManagedSession` 已把 pi 事件转换成可序列化的 Argon 事件，reducer 和 seq 回放已在。子进程运行 ManagedSession、经 IPC 转发事件，父进程的 registry 改成代理即可，协议和前端不用改。
- **backend 级单例：** `ManagedSession`（约 1600 行）依赖 `ModelRuntime`、`AuthFlows`、`MagpieHost`、`SearchTools`、MCP 和扩展配置、项目信任。要么每个子进程各建一份，要么改为经 RPC 访问父进程。
- **凭据并发写：** 多进程同时刷新 OAuth token 可能互相覆盖 `auth.json`。需要先确认 pi 是否有文件锁，或统一由父进程刷新。
- **资源：** 每个进程都要加载一遍 pi，内存多占约一两百 MB（未实测），冷启动更慢。
- **职责重新划分：** `InteractionBroker`、回放缓冲区、`clientMessageId` 去重放在父进程还是子进程。
- **空闲回收：** 需要可靠判断会话“真正空闲”，与 roadmap 阶段 4 的 `tryAcquireIdleLease` 问题相同。

## 先做的低成本措施

1. **全局兜底（已做，2026-11-29）：** 注册 `uncaughtException` / `unhandledRejection`，记日志并发 `backend_error` 事件，前端弹提示，backend 继续运行。60 秒内 5 次未捕获异常时视为进程已坏：先关闭 backend（最多等 5 秒），再以退出码 1 退出，由 desktop / systemd / 常驻服务重启。Promise 拒绝不计入，永不导致退出。错误归属到具体会话还没做：Node 在这两个事件里拿不到可靠的异步上下文，需要各会话入口自己 try/catch。
2. **完善自动重启：** desktop 已有重启（见“现状”），可考虑加退避、在稳定运行一段时间后清零计数，并在界面上提示“backend 已重启，运行中的任务已中断”。mirror 已能处理 backend 重启后 seq 从头计数的情况（边界 5）。远端常驻服务同样需要监督。

真的出现“一个会话拖慢或拖垮其他会话”的实际案例后，再按上面的方式做进程隔离。

## 待讨论

1. ~~全局兜底在无法归属会话时的策略~~ 已定（2026-11-29）：继续运行，短时间内连续出错才退出重启。
2. 本机重启是否加退避、计数何时清零；远端常驻服务由 systemd 重启还是 runtime 自己监督。
3. 如果将来做隔离，粒度按会话、按项目还是只隔离用户扩展。
4. 是否先做一次实测：多会话并发时的事件循环延迟和内存占用，作为是否需要隔离的依据。
