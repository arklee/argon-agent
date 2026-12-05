# D7. 修改 pi 的优先级

**决定**：按下面的顺序选择修改方式，能用前面的就不用后面的：

1. inline extension（例如权限门 `backend/src/permissions.ts`）
2. SDK 参数（`customTools`、`ResourceLoader`、`SettingsManager`）
3. patch-package（每次升级都要重新核对，percho 维护了两份补丁）
4. fork

**背景**：pi 默认不审批任何工具调用（security.md 明确写了这一点）。Argon 的审批功能用一个扩展来实现：在 `tool_call` 事件里拦截，再转成 GUI 交互。
