# Argon 性能基准

在仓库根目录安装工作区依赖后运行。浏览器场景使用 playwright-core 和本机 Google Chrome（无头模式），也可设置 CHROME_PATH 指向 Chromium 可执行文件。无需启动 dev server、登录或配置模型。

```sh
npm run perf -- --out /tmp/argon-before.json
# 修改应用后，保持基准代码、机器、浏览器和电源状态一致
npm run perf -- --before /tmp/argon-before.json --out /tmp/argon-after.json
npm run perf -- --stress       # 额外跑压力档
npm run perf -- --index-only   # 不构建 web，不启动 Chrome，可与 --stress 组合
npx tsc -p scripts/perf
npx biome check scripts/perf package.json
```

测试的是**当前工作树**，不读取 Git 历史或个人会话。索引数据和 Vite 生产构建放在系统临时目录，退出时删除；只有指定 --out 才保留 JSON 报告。每档用新的浏览器上下文、1440×900 视口和仅监听回环地址的 Vite preview。仅在基准构建中替换 app store 的 WebSocket 客户端构造、插入 Transcript 计时点；组件重构时需同步检查 run.ts 中的定位串和 scenario.tsx 的 DOM 选择器。

| 档位   |   会话 | 主会话轮次 |   工具 |   文件 | Git 路径 | 子任务 |
| ------ | -----: | ---------: | -----: | -----: | -------: | -----: |
| normal |    100 |         30 |    100 |  1,000 |       50 |     10 |
| large  |  1,000 |        300 |  3,000 | 10,000 |      500 |    100 |
| stress | 10,000 |      1,000 | 10,000 | 50,000 |    2,000 |    500 |

## 读数与验证

summary 总结样本数 n、中位数和 p95（毫秒，最近秩）；--before 在控制台显示同档同名指标的差值（本次减上次）。单次结果受 JIT、系统负载、计时精度和刷新率影响，建议空闲时重复运行。large 参考目标：输入、展开 p95 ≤50 ms，切换 ≤100 ms，投影 ≤5 ms，滚动 60 fps。**耗时不是通过条件**，但数据路径错误、缺失渲染或行数超限会失败。

- cold / hot / changed：真实 SessionIndex，10 个项目，每个 JSONL 起始 4 对消息。每档重复 7 组新建索引、原样刷新、追加一条消息后刷新；断言解析数分别为 N、0、1。冷建不清 OS 页缓存，也不包含造数据时间；7 个样本的 p95 即最大值。
- 浏览器挂载实际 Transcript、Composer 和侧栏各面板，走 app store、SessionMirror 与 reducer。模拟 AgentClient 只生成合成响应，不测网络、真实 Git/文件 IO、完整桌面壳或后端树投影。requests 是全场景按方法累计，包含连接初始化、50 条列表变更通知及面板重挂载。
- projection：40 个 assistant_delta，记录 Transcript 渲染中投影相关同步代码段（含附近的 hooks，不含 DOM 提交）；低于浏览器时钟精度时可能为 0。input：向真实编辑区插入 24 个字符，分别计到下一动画帧并核对文本。expand：点击 10 个目录各两次，计到子项挂载。不是系统按键到屏幕出光的延迟。
- fullBuild / incrementalBuild：在界面与内存采样后，对同一批文字增量分别运行当前版本的全量与增量分组、行构建，预热 5 次、统计 40 次，校验行键和顺序。只比较算法，不包含 React 渲染，也不是两个历史版本间的整机提速。
- frame / fps：60 帧程序化滚动的帧间隔和平均帧率。peak 是聊天挂载行数峰值（上限 150）；fileRows、agents、treeRows、gitRows、commitRows 分别采样文件、子任务、洞察、工作区变更和提交文件的挂载行数（每项上限 80，为固定视口和预渲染留余量）。文件树每目录 100 个文件，展开全部、滚到底部，再验证单目录刷新。洞察区分摘要和选中节点详情；Git 展开提交只取清单，点击路径才取单文件 diff。
- switchLong：20 次重挂主会话（仍在运行，受保护）。switch：按 1…99、0 顺序切换两轮，计到目标会话的聊天行已挂载。其余会话均为 30 轮、100 工具，按需创建快照。每轮结束检查 retained（当前主会话 + 最多 10 个空闲会话），待稳定后用 CDP 强制 GC。heapMiB 是两次页面 JS 堆用量，heapDeltaMiB 为第二次减第一次，不代表进程 RSS，也不能单凭它判断泄漏。
