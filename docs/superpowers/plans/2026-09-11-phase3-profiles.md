# 第三阶段：完整 Profile 管理

依据：`docs/ME3-MIGRATION.md` 第三阶段；用户已要求开始实施。

## 设计与约束

- 两款游戏使用同一套 Profile 管理入口，新建、复制、重命名、删除、导入、导出和切换活动配置。
- 每款游戏的 `Games/<game>/profiles/index.json` 保存稳定 ID、显示名称和活动 ID；`.me3` 文件名使用 ID。默认配置保留原路径，可随时切回，不删除默认配置。
- 命名 Profile 是完整 TOML 文档。扫描、保存、预览和启动遵循活动 Profile；保留 supports、全局选项、依赖 optional、DLL 初始化条件及未知扩展字段。
- 导入相对路径按源文件目录解析；复制与导出重新定位路径，保证引用同一 Mod，不复制或删除 Mod 文件。显式拒绝无法可靠转换的结构和未来版本。
- 运行输出采用官方 v1；参考管理器 v2 的可表达部分导入为 v1。不得因转换默默丢失字段或改变依赖目标。
- 索引和文件写入复用文件事务与游戏请求串行机制。损坏文件报错保留，I/O 失败回滚，取消文件对话框不改变数据。
- 保留法环 JSON 组合预设与黑夜君临旧预设。黑夜君临命名 Profile 通过统一 ME3 启动，旧预设启动仍使用旧分支与旧配置。

## 实施事项

- [x] TOML 编解码及转换：`src/main/utils/profileCodec.ts`、`tests/profileCodec.test.ts`。真实 TOML 解析器；往返、路径、版本、字段和依赖测试。
- [x] Profile 服务与活动配置：`profilePaths.ts`、`profileManager.ts`、`gameProfile.ts`、`paths.ts`。新建/复制/改名/删除/导入/导出、事务失败与双游戏隔离测试。
- [x] IPC、Mod 与启动集成：`ipcHandlers.ts`、`modManager.ts`、`gameLaunch.ts`、`shared/gameApi.ts`。活动文件用于实际启动参数；旧链路回归测试。
- [x] 双语 Profile 页面、导航和浏览器模拟接口，检查操作完成状态、取消、错误、游戏切换与窄窗口。
- [x] 全量测试、生产构建、代码复核；更新 STATUS、路线与 README。保留真实游戏验收边界。

## 验证重点

1. 手写 v1 fixture 含多 supports、since、禁用项、optional 依赖、initializer.delay、DLL 与全局扩展字段，导入/复制/导出与 Mod 保存后字段仍存在。
2. 导入、复制、导出到不同目录，资源路径解析到同一文件。
3. 切换后 Mod 列表、预览和启动 -p 指向相同活动配置，另一个游戏与默认配置不变。
4. 拒绝错误游戏、损坏 TOML、未来版本、非法 ID；失败和取消保留前一份可用配置。
5. 活动 Profile 删除前需切回默认或其他配置；删除非活动 Profile 不删除资源文件。

## 进展记录

- 参考仓库已克隆：`D:/new/me3-manager`，提交 `130c1b17d8335749a92bde5f0f2c1c8499ebada5`。
- 实施分支：`codex/phase3-profiles`，在当前用户工作目录内保留改动以便直接查看和运行。
- 最终验证：`npm test` 为 23 个套件、275 项通过；`npm run build` 通过；`git -c core.safecrlf=false diff --check` 通过。构建仅有渲染包超过 500 kB 的体积提示。
- 浏览器验证：中文/英文、1280×720 与 800×680；新建、复制、改名、删除确认、活动项保护、未保存时导航锁定、双游戏隔离、启用并管理 Mod、首页活动配置、浏览器导入限制提示。A/B 各自启用不同 Mod 后切回，列表与两处配置预览一致，控制台无警告或错误。窗口尺寸覆盖已恢复。
- 代码复核及回归覆盖：v1/v2 混合结构、游戏约束、DLL 依赖标识歧义、旧 NR 初始化函数/依赖格式、浏览器 Profile 状态及 DLL 私有选项隔离。
- 主进程 fixture 验证了文件取消/失败回滚、跨游戏拒绝、实际命令参数中的活动 Profile 路径和 NR 启动环境。没有运行真实游戏或原生桌面文件对话框，也未重新打包；这些仍须实机验收。
