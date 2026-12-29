# ME3 功能移植路线

> 本文保留 1.x 阶段的对照记录。2.0 已将默认桌面宿主迁到 Rust，当前实现见[开发状态](STATUS.md)、[双引擎](ENGINES.md)和[配置兼容性](PROFILE-PARITY.md)。

1.3.0-beta.2 本地候选版已接入五款游戏、方案和资源管理。当前功能对照见[第五阶段](#当前实现对照)，测试范围和待实机验收项目见[当前状态](STATUS.md)。前四阶段为早期实施记录。

## 参考基线

参考项目位于同级目录 ../me3-manager，提交 130c1b17d8335749a92bde5f0f2c1c8499ebada5。以下以该源码快照为准，不代表上游最新支持列表。

| 对方模块 | 可参考内容 | 本项目落点 |
|---|---|---|
| core/settings/game_registry.py | cli_id、executable、mods_dir、默认 profile、游戏顺序 | 新建游戏定义与用户游戏实例模型 |
| domain/models.py | GameConfig / Profile 的职责拆分 | shared 类型与主进程服务边界 |
| core/profiles/profile_manager.py、toml_profile_writer.py | Profile 读写和格式规范 | modManager 与 presetManager 拆分共享 Profile 层 |
| services/me3_service.py | ME3 版本与资源选择 | 复用现有 me3Manager / 下载事务 |
| ui/dialogs/game_management_dialog.py | 游戏管理流程 | 游戏选择与基础配置页面 |
| ui/dialogs/conflict_inspector_dialog.py | 冲突详情组织 | 保留现有 conflictScanner，补齐展示能力 |

参考项目采用 MIT License。实际移植源码或实质性改写时保留其版权及许可证声明；本轮没有复制其实现代码。

## 移植顺序与验收条件

### 1. 游戏模型和兼容迁移（已完成）

定义 GameDefinition（稳定 ID、ME3 cli_id、exe 名、能力标记）与 GameInstallation（用户路径、当前选择）。当前 gconfig.ini 兼容读取为 Nightreign 游戏实例，不自动移动 Mods、覆盖存档或清空旧配置。迁移使用版本号、预备文件和回滚；重复运行应幂等。

已落地：`src/shared/games.ts` 与主进程 `GameRegistry`。便携根目录的 `games.json` 使用 version 1，记录当前选择和每款游戏的 exe 路径。首次读取仅导入 gconfig.ini 中的 Nightreign 路径，不要求旧路径仍存在；之后保存新路径必须匹配游戏 exe 且文件存在。

新界面和旧路径保存 IPC 均通过 GameRegistry 写入；Nightreign 同时事务更新 gconfig.ini 兼容镜像。重复导入不覆盖 games.json，损坏或未知版本不会自动重置。不移动 Mods、预设或存档。事务处理捕获到的 I/O 失败并回滚，不保证断电时的跨文件原子提交。

第一阶段曾将 Elden Ring 限制为首页和配置；第二阶段已开放具备游戏上下文的 Mod 管理、启动以及共享工具。未适配的旧业务 IPC 仍在主进程拒绝。正在执行的旧 IPC 会阻止切换，避免操作途中变更上下文。第二阶段已补齐法环独立 Mod / Profile 目录。

验收：18 个套件、199 项测试通过，包括首次导入、幂等、空配置、损坏/未来版本、路径隔离、事务回滚和主进程能力限制。浏览器 mock 验证选择、保存、切回、英文、800/1000/1366 宽度及失败保留选择；不代表真实游戏启动验收。

### 2. 游戏上下文贯穿启动和配置生成（已完成）

新增请求级游戏上下文、独立 Profile 服务和启动服务。法环的 CLI 与 supports 标识从游戏定义生成，配置保存/扫描/启动均绑定游戏 ID。Nightreign 原启动分支和历史路径保留，避免改变旧配置语义；新增游戏不再进入该分支。

#### 法环链路源码核对（2026-09-07）

已核对上述本地提交，参考链路为 `GameRegistry → ConfigFacade / PathManager → ModManager / ProfileManager → GameLauncher`。以下是源码行为，不代表本机已完成法环实机启动。

| 环节 | me3-manager 源码依据（src/me3_manager 下） | 第二阶段落地要求 |
|---|---|---|
| 游戏定义 | core/settings/game_registry.py：Elden Ring 使用 cli_id=elden-ring、executable=eldenring.exe | 保留稳定 ID，增加独立的 Profile 游戏标识；不要拿 CLI 标识直接写 supports |
| 活动 Profile | core/config_facade.py 的 get_active_profile / set_active_profile | 每款游戏先接入一个默认活动 Profile，使导入、启用和启动指向同一文件；完整 CRUD 留第三阶段 |
| 目录解析 | core/paths/path_manager.py 的 get_mods_dir / get_profile_path | 参考默认 eldenring-mods 与 eldenring-default.me3 的隔离关系；本项目仍使用便携根目录，保留旧 Nightreign 路径 |
| Mod 状态 | core/mod_manager.py 的 get_all_mods / set_mod_enabled | 扫描目录、启用状态、外部 Mod 和写入目标都接收游戏上下文；相对路径必须按 Profile 所在位置解析 |
| Profile 格式 | core/profiles/toml_profile_writer.py / profile_converter.py | 对方默认 v1 的 supports.game 为 eldenring，包输出 path 并兼容旧 source 输入；本项目当前写 source，须用目标 ME3 版本的格式样例验证兼容，不能只替换游戏名 |
| 启动 | ui/game_page_components/game_launcher.py | 默认分支为 me3 launch -g elden-ring -p <profile>；自定义 exe 分支另加 --exe <exe> --skip-steam-init --game elden-ring。启动方式应显式区分，不因检测/填写路径而无条件跳过 Steam 初始化 |

第二阶段按“游戏路径上下文 → 默认 Profile 读写 → Mod/DLL 页面接入 → 启动”完成法环端到端闭环。共享 ME3 工具管理应从第一阶段的统一 Nightreign 限制中单独放行，专属功能继续受能力限制。

参考实现的 ProfileManager 会将读取异常转为空 Profile，writer 存在直接覆盖写入；本项目继续保留损坏时报错、原子替换与事务回滚。对方具备 v1/v2 转换代码，但第二阶段先验证现有目标格式，完整版本转换另行接入。实现复用了本项目扫描与事务工具，未直接复制 Python 源码。

验收：两种不同游戏 fixture 生成独立命令和 supports 字段，切换游戏不串配置；现有 Nightreign 启动和回滚测试继续通过。

实现与验证记录见 [第二阶段记录](archive/2026-09-07-me3-phase2.md)。新 Profile 格式对照 [ME3 官方配置参考](https://github.com/garyttierney/me3/blob/main/docs/configuration-reference.md) 和 [官方 schema](https://github.com/garyttierney/me3/blob/main/schemas/mod-profile.json)：包使用 path，初始化函数使用 initializer.function，依赖显式输出 optional。法环默认 start_online=false，不继承 Nightreign 的在线参数。

### 3. Profile 管理（已实现，待实机验收）

当前进展：法环 Mod 组合预设继续兼容已有 JSON 快照；另外新增双游戏完整 Profile 管理页，支持新建、复制、重命名、删除、导入导出、预览与活动配置切换。

在确定的游戏上下文内支持创建、复制、重命名、删除、导入与导出 Profile。保留现有预设导入兼容；明确活动 Profile、显示名称和文件路径不同职责。

验收：往返导入导出不丢失支持字段、加载规则和原生 DLL 选项；异常写入不损坏上一个可用 Profile。

实现使用 `smol-toml` 解析完整文档，命名配置位于 `Games/<game>/profiles/<id>.me3`，索引保存活动 ID 与显示名称。当前活动文件贯穿 Mod 扫描、编辑、预览和启动；默认文件及旧预设不迁移。导入相对路径按源文件定位，复制/导出时重定位到目标目录，不打包资源。

官方 schema 当前只列 v1，因此统一运行/导出 v1；参考管理器的 v2 只转换能完整保留含义的部分，不实现未经官方确认的 v2 运行输出。Native 依赖按 ME3 的 DLL 文件名映射；混合版本、启动游戏冲突、重复 DLL 标识、跨 native/package 依赖等歧义结构拒绝导入。原 TOML 注释及排版不保留。

本次参考仓库已克隆至同级目录 `../me3-manager`，确认仍为上述提交。实现与验证见 [第三阶段计划](superpowers/plans/2026-09-11-phase3-profiles.md)。

### 4. 界面接入与专属能力隔离（首批已实现）

首页和导航接入当前游戏选择，配置、Mods、预设跟随该上下文。Nighter、ESL、OnlineFix、战绩、专属存档操作按能力标记展示，避免错误应用到其他游戏。

2026-09-12 首批完成：Profile 预览与活动状态分开显示；法环组合预设按实际 Mod 配置比对应用状态；黑夜君临快速页主按钮跟随活动 Profile，旧预设保留单次启动。Mod 保存失败、连续保存以及预设应用后启动失败均有对应状态反馈。游戏专属导航与通用设置、共享下载工具分组，具体验证及实机验收边界见 [当前开发状态](STATUS.md)。

### 5. 五游戏与安装工具（1.3.0-beta.1）

#### 当前实现对照

下表按用户任务整理。参考列均在 `src/me3_manager` 下。本项目逻辑主要在 `src/main/utils`，操作入口在 `src/renderer/src`。

| 参考模块 | 本项目入口 | 已覆盖行为 |
| --- | --- | --- |
| game_registry、game_management_dialog | games.ts、gameRegistry.ts、GamesPage | 五款内置游戏、自定义条目、可见顺序、Steam 库扫描、路径清除与保留数据移除 |
| game_launcher、game_options_dialog、settings_dialog | gameLaunch.ts、managerSettings.ts、GameLaunchPage、SettingsPage | 按游戏选择启动方式、启动参数和 TOML，设置 Steam 位置、启动时机、语言、界面缩放和检查更新 |
| me3_service、me3_version_manager | me3Manager.ts、modManager.ts、Me3Page | 自动选择、安装版、便携版、自定义路径、查询版本及切换便携版 |
| profile_manager、profile_converter、profile_editor、profile_compare_dialog | profileManager.ts、profileCodec.ts、ProfilesPage、ProfileTools | 默认与命名方案、独立 Mod 根目录、预览、版本检查、备份、差异、v1 与 v2 交换 |
| mod_manager、advanced_mod_options、conflict_inspector_dialog、file_watcher | managedProfileMods.ts、modOrder.ts、inventoryWatcher.ts、ModsPage | 分组、搜索、分页、状态保存、冲突优先级、前后依赖、DLL 初始化、外部登记和目录变化提醒 |
| mod_installer、archive_utils、config_editor | modLibrary.ts、modFiles.ts、modReferences.ts、LibraryPage | 拖放、选择版本、散装资源合并、ZIP/7z/RAR、同名更新与配置合并、改名、卸载、还原、进度与取消 |
| download_watcher、nexus_service、nexus_sso、nexus_metadata | useDownloads.ts、downloadReadiness.ts、nexus*.ts、NexusPanel | 检查文件完整性、API 密钥及可选 SSO、搜索与详情、手动下载跟踪、权限下载、版本检查与关联 |
| community_service、export_service、config_applicator、user_prompts_dialog | community.ts、profileBundles.ts、profileDependencies.ts、profileBindings.ts | 社区筛选、关联本地资源、填写选项、预览覆盖值、打包内置资源、单独导入或合并为新方案 |
| steam_service、steam_shortcuts | steamLibrary.ts、ProfileTools | 识别 Steam 库、选择多个账号、检测 Steam 运行状态、避免重名冲突、备份和事务写入 |
| terminal、help_about_dialog、app_update_checker | LaunchLogPanel、SettingsPage、App | 可调控制台、搜索日志、离线帮助、版本和反馈入口、可选启动检查 |

**互操作约定**。实际启动使用 ME3 v1。v2 为参考管理器的交换格式。单文件只保存引用，ZIP 可带已启用的内部资源。来自社区和打包方案的新配置默认离线。安装、启用和启动分别需要明确操作。黑夜君临旧目录与专属联机、存档和预设入口继续保留。

**差异与边界**。目标平台为 Windows x64。不会加载社区附带的 Python 安装钩子。依赖使用可检查的配置值和显式资源匹配，用户确认文件和覆盖目标后安装。Nexus SSO 需要本项目自己的应用标识。保持原有便携目录模型，指定 Steam 位置时仅生成本程序的运行配置。文件事务可处理可捕获的 I/O 失败，跨文件写入无法保证断电原子性。

早期清理过程与证据见[归档记录](archive/parity/2026-09-07-cleanup-me3-readiness.md)。
