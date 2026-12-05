# D18. 部分引入第三方代码（vendor）

**状态**：设计于 2026-11-28。

**背景**：经常只需要某个包或项目里的一部分功能（例如 opencode 的补丁解析、narumitw 扩展里的生图请求），或者只需要很小的改动。整包安装会带上用不到的依赖（终端 UI、effect、其他第三方扩展等），桌面打包版也没有 npm，用户装不了 pi 包；fork 整个项目维护成本又太高。

**决定**：

1. 放在 `packages/backend/vendor/<name>/`，只取用到的文件。这些代码会用到 pi 的类型，按边界规则只能放在 backend 里；它们是普通源码，随 backend 一起打包。
2. `vendor.json` 记录来源（`npm:` 或 `github:`）、基线版本（npm 版本号或 commit）、本地路径到上游路径的映射和改动说明；`LICENSE` 原样保留。不保存上游原样副本：npm 版本和 commit 都不可变，需要时重新下载。
3. 同步用三方合并：`npm run vendor -- sync <name>` 对每个文件执行 `git merge-file 本地 旧基线 新版本`，上游改动自动合入，冲突留标记并以非零退出。`check` 列出有新版本的 vendor，`diff` 显示我们相对基线的改动（不另存 patch 文件）。
4. 改动尽量小，能放进 Argon 自己的文件（不在 `files` 映射里，同步时不动）就不改上游文件；必须改的行加 `// Argon:` 注释。`src/` 不参与 Biome 格式化，保持上游风格，否则每次合并都会冲突。
5. 改 pi 本身仍按 CLAUDE.md 的优先级（inline extension > SDK 参数 > patch-package > fork）；vendor 用于第三方扩展和其他项目的代码。

第一个例子是 `vendor/opencode-patch`：opencode 的 `patch.ts` 原样引入，只改了一行 import，把 `effect` 换成 Argon 的 `effect-lite.ts`（只实现了它用到的 `Result` 和 `Schema.TaggedError`）。

第二个例子是 `vendor/codex-imagegen`（`@narumitw/pi-codex-imagegen`）：上游文件一行不改，终端菜单用替身 `menu.ts` 占位，设置用替身 `settings.ts` 改读 Argon 设置，`/codex-imagegen` 命令由 `backend/src/codex-imagegen.ts` 包一层 ExtensionAPI 过滤掉。

第三个例子是 `vendor/codex-compact`（`@narumitw/pi-codex-compact`）：上游文件同样不改，设置经工厂自带的 `settingsRuntime` 选项接到 Argon 设置。上游没有按 `noUncheckedIndexedAccess` 写，为了不逐行改上游，backend 只经 Argon 自己的 `entry.js` / `entry.d.ts` 引用它，backend 的 tsconfig 排除这个目录，另用 `vendor/codex-compact/tsconfig.json`（关掉这一项）检查上游代码，`entry.check.ts` 保证声明与实现一致。以后的 vendor 遇到同样情况照此处理。

**考虑过的方案**：

- 整包依赖 + patch-package：仍然要带上全部依赖，打包版也装不了用户包。
- 移植时按 Argon 风格重写（D17 最初的做法）：几乎每一行都和上游不同，上游一更新合并就冲突，等于 fork。
- git subtree / submodule：拉进整个仓库，只用一个文件时代价太大。
