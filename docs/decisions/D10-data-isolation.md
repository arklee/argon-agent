# D10. Argon 数据与 pi CLI 隔离

全局 SDK 数据放在 `$ARGON_HOME/agent`（默认 `~/.argon/agent`），项目配置目录使用 `.argon`。不自动迁移 pi 的配置、凭据或历史，移除 ARGON_PI_AGENT_DIR 覆盖。
入口在加载 SDK 前覆盖进程内的 PI_CODING_AGENT_DIR 和 PI_CODING_AGENT_SESSION_DIR，避免 SDK 内部会话创建、列举及扩展回退到 CLI 目录。
SDK 参数无法统一修改项目资源、MCP、信任记录的 CONFIG_DIR_NAME，故补丁增加 PI_CONFIG_DIR_NAME 覆盖；Argon 固定为 .argon，普通 pi 默认行为不变。升级 pi 时需验证此补丁。
