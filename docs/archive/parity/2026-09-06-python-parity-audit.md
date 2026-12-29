# Python v3.1.4 → Electron 功能对齐审计

日期：2026-09-06。结论：Electron 已有主要页面和 IPC，但尚不能直接接替 Python 便携目录。当前完成的是阶段 1 的功能清单与基础配置探针，不是全功能验收或修复。

**阅读当前进度请先看 [41 项当前状态表](2026-09-06-current-status.md)**。本文件是历史审计，后续各领域修复不回写到下表。

后续进展：CFG-03/07/08/09/10 已在基础配置批次修复并完成便携重启验证，见 [修复记录](2026-09-06-base-config-fixes.md)。下表及原 evidence JSON 保留审计时状态，不作为修复后的状态清单。

## 基准与证据范围

- Python：`original-nmodm`，v3.1.4，`02c4c74119f226d1db73d6299b66a34aa6d84494`。
- Electron：`codex/portable-build-baseline`，`62af04922f4eed254c93c9a52f6d1613c36d868b`。
- 产品范围：Windows x64 便携版；先对齐 Python，再参考 `2Pz/me3-manager` 改进。
- [Electron 探针结果](electron-evidence.json)：真实主进程 handler、真实临时文件系统；替换 Electron、进程及 HTTP 模块。没有启动游戏、Steam、EasyTier 或安装工具。
- [Python 探针结果](python-evidence.json)：原始 ConfigManager；DLL 恢复使用 AST 提取的原始页面方法，替换 UI 提示。没有启动 Qt。
- [IPC 清单](ipc-inventory.json)：96 个 preload 属性；静态识别到的 invoke/send 均有对应 handler。这不证明参数、响应类型或行为兼容。事件监听不要求同名 handler，clipboardWrite 不走 IPC。
- renderer 检索范围为 App.tsx 和 pages/*.tsx 的直接 `window.electronAPI` 属性访问；“未发现调用”只表示此范围内未发现，不等于全程序不存在调用。

状态：**完整**仅用于表内限定且已验证的场景；**部分**表示已有实现但验收不完整；**错误**表示探针复现或代码直接证明的行为差异；**缺失**表示限定入口未接通。不会以接口存在推算功能完成率。

## 逐项功能矩阵

表中 Python 路径以 `src/` 为根：`C`=config/config_manager.py；`MC`=config/mod_config_manager.py；`CP`=ui/pages/config_page.py；`QL`=ui/pages/quick_launch_page.py；`MP`=ui/pages/misc_page.py；`ET`=utils/easytier_manager.py；`VL`=ui/pages/virtual_lan_page.py；`LP`=ui/pages/lan_gaming_page.py；`TP`=ui/pages/me3_page.py。

Electron `H:行号` 指 src/main/ipcHandlers.ts；utils 指 src/main/utils。每项 preload API 的完整行号、通道和 React 调用行号见 IPC 清单的同名 `apis` 条目。表中页面均在 src/renderer/src/pages，App 在其父目录。

### 1. 路径与基础配置

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| CFG-01 读取游戏路径 | C:28 ConfigManager.get_game_path | H:375 config:get-game-path → getGamePath → App | 完整（探针限定）：中文、空格路径，UTF-8 引号包裹、CRLF，读取相同路径。 |
| CFG-02 空配置 | C:28 get_game_path | H:375 → getGamePath → App | 部分：Python None，EL 空字符串；均可表达未配置，需验证空态界面和禁止启动。 |
| CFG-03 路径校验 | C:40 set_game_path、:60 validate_game_path | H:385 config:set-game-path → setGamePath → App/ConfigPage | 错误（探针）：不存在路径、其他 exe、目录全部保存成功；目录还被 get-game-info 判为有效。三类输入应拒绝且保留原配置。对应探针 CFG-03/04/05。 |
| CFG-06 保存后读取 | C:40 set_game_path | H:385/375 → setGamePath/getGamePath → App/ConfigPage | 完整（探针限定）：合法路径写为引号包裹的一行；清空 handler 并重新注册后可读。未模拟进程重启。 |
| CFG-07 输入规范化 | CP:1037 ConfigPage.save_game_path | ConfigPage.handleSave → App → H:385 | 错误（探针+静态）：Python UI strip，EL 仅检查 trim 是否为空，却传入原字符串。输入首尾空格后应保存规范路径。 |
| CFG-08 OnlineFix 完整性 | C:78 ensure_onlinefix_available；CP:851 check_onlinefix_files | H:432 config:get-game-info → getGameInfo → ConfigPage | 错误（探针）：Python 核心四文件齐全被 EL 判不完整；删除 dlllist.txt、加入 steam_api64.dll 后反而判完整。应统一核心文件集合。 |
| CFG-09 恢复 Steam DLL | CP:651 restore_steam_api_dll | H:474 config:restore-steam-api → restoreSteamApiDll；页面直接调用未发现 | 错误（探针）：EL 覆盖原 DLL 无 .bak，Python 保留原内容。验收需覆盖原文件、已有备份、缺少替换源与写入失败；入口也需补齐。 |
| CFG-10 语言持久化 | i18n/manager.py:300 set_language；MP 语言切换 | H:347/1328/1329 i18n:set-language/get-language → setLanguage/getLanguage → MiscPage/App | 错误（探针）：保存 en_US 返回成功，文件不存在，重新注册后仍为 zh_CN；ensureFileSync 被用于目录且异常被吞。应落盘后才成功。 |
| CFG-11 软件路径诊断 | C:571 check_nmodm_path_chinese、:651 get_nmodm_info；CP:778 | H:457 config:get-software-paths → getSoftwarePaths → ConfigPage | 部分（静态）：EL 返回工具位置，未覆盖 Python 自身程序目录诊断。中文、空格、不可写便携根目录应给可操作提示。 |
| CFG-12 应用/移除 OnlineFix | C:171 apply_crack、:245 remove_crack、:310 is_crack_applied | H:466/470/500 → applyCrack/removeCrack/getCrackStatus → ConfigPage；utils/crackManager.ts | 部分：用游戏目录副本验证文件备份、覆盖、移除、缺文件及重复操作，再做真实 Windows 场景。 |
| CFG-13 修复与系统检测入口 | CP:693 repair_onlinefix_files、:772 check_system_status | H:487/511/532 → repairOnlineFixFiles/checkSystemStatus/fixSystem；页面直接调用未发现 | 缺失（页面入口）；且 Python check_system_status 检查游戏/OnlineFix/DLL，EL 同名接口检查运行库，不能按名称认定对齐。验收含带子目录压缩包与失败提示。 |

### 2. 工具管理

Nmodm 只发行便携版，并不自动意味着删除已有“安装 ME3 工具”的用户功能；两者应分别评估。

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| TOOL-01 ME3 状态/版本 | TP:634 ToolDownloadPage.check_current_status、:791 check_me3_updates | H:1137/1138 me3:get-status/get-latest → getMe3Status/getMe3Latest → Me3Page；utils/me3Manager.ts | 部分：缺失、完整、残缺目录与版本接口失败应显示不同结果。未实际联网下载。 |
| TOOL-02 ME3 下载/安装/卸载 | TP:846 start_me3_download、:1752 install_me3_now、:1941 uninstall_me3_full | H:1139/1169/1170/1303 → downloadMe3Portable/installMe3Installer/uninstallMe3Full/downloadMe3Installer → Me3Page | 部分：隔离目录验证便携下载、安装退出码、取消、重试、卸载边界；阶段 0 已修改结果合并，但不等于外部安装全流程验证。 |
| TOOL-03 进度/取消/残留清理 | TP:924 cancel_me3_download、:951 cleanup_incomplete_installer | H:1141/1142 download:cancel/cleanup-incomplete → cancelDownload/cleanupIncompleteDownloads/onDownloadProgress → Me3Page；utils/downloadManager.ts | 部分：下载中取消，仅清本任务半成品；重试后应正确识别完成状态。 |
| TOOL-04 EasyTier 工具 | TP:821 check_easytier_updates、:1532 download_easytier | H:1171–1173 easytier-tool:* → getEasyTierToolStatus/getEasyTierLatest/downloadEasyTierTool → Me3Page | 部分：验证 ESR 可执行文件检测、下载失败与重复安装，不仅检查目录存在。 |
| TOOL-05 OnlineFix/VC 运行库 | TP:1804 download_onlinefix、:1849 check_onlinefix_status、:988 fix_vcredist | H:1174–1176 → getOnlineFixStatus/downloadOnlineFix/fixVcredist → Me3Page | 部分：完整性应与 CFG-08 同源；失败/取消不能提示完成，管理员安装需真实场景。 |

### 3. Mod 与配置生成

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| MOD-01 扫描与类型 | MC:74 scan_mods_directory、:125 detect_mod_type | H:896/928 mods:scan/scan-natives → scanMods/scanNatives → ModsPage/QuickLaunchPage；utils/modManager.ts | 部分：目录 Mod、DLL、混合目录、嵌套 DLL、缺路径、重复 ID 建成同一夹具比较。 |
| MOD-02 外部登记读取 | MC:615 load_external_mods | utils/modManager.ts:386 loadExternalMods；mods:scan → scanMods → ModsPage | 完整（探针限定）：Mods/external_mods.json 的 packages 和 mod_comments 被保留读取。natives 及全部字段另验。 |
| MOD-03 添加/移除外部项 | MC:655/729 add_external*、:788/798 remove_external* | H:935/946 → addExternalMod/addExternalNative；ModsPage 删除通过 saveModsConfig | 部分（静态疑点）：页面删除未见外部登记移除接口。验收添加→删列表项→重新扫描，确认不回出现且不删除源文件。 |
| MOD-04 顺序与注释传递 | MC:808/820 注释、:832/1036 强制顺序、:1280 update_load_dependencies | H:903 mods:save-config → saveModsConfig → ModsPage；utils/modManager.ts:637–931 | 错误（静态）：handler 重建 packages 时固定 isExternal=false，丢 comment/loadBefore/loadAfter；native 也不传依赖字段。需从 UI 保存到配置再重载逐字段比较。自动排序是否掩盖差异尚待探针。 |
| MOD-05 当前 .me3 读取/写入 | MC:243 load_config、:314 save_config、:1528 write_custom_config | H:903/966 → saveModsConfig/getModsConfigPreview → ModsPage；utils/modManager.ts:574/589 | 错误（DATA-05）：Python Mods/current.me3 未读取，EL 使用 me3p/config.toml 及 mods-state.json。验收旧配置启用状态/路径/依赖无损往返。 |
| MOD-06 清空与 NRSC | MC 配置保存；ui/pages/mods_page.py:1550 ModsPage.configure_nrsc_settings | H:957/972/984 → clearModsConfig/loadNrscSettings/saveNrscSettings → ModsPage | 部分：清配置不删除 Mod 源文件；NRSC 保存、损坏 JSON、重启持久化需独立验收。 |

### 4. 启动、预设与 Nighter

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| RUN-01 普通启动 | QL:21 GameLaunchThread；:1338 create_launch_bat_script | H:995 quick-launch:run → quickLaunch → QuickLaunchPage/ModsPage；utils/dllManager.ts:112 safeLaunchGame | 部分：路径含空格、ME3 缺失、游戏进程已存在、启动失败、选中 Mod 生效需真实环境验证。 |
| RUN-02 启动参数兼容 | QL:1782/1811/1841 LaunchParamsConfigDialog 配置、:1872 get_launch_params | H:1023/1030 → getLaunchParams/saveLaunchParams → QuickLaunchPage | 错误（DATA-01）：忽略 me3p/start/launch_params.json 布尔配置；EL 读根目录 launch-params.json 数组，旧 online=false 回到默认 --online。 |
| RUN-03 预设扫描/CRUD/启动 | QL:180 PresetManager、:192 scan_presets、:2961 save_preset、:3699 delete_preset | H:1054/1068/1100/1113 → scanPresets/launchPreset/savePreset/deletePreset → QuickLaunchPage | 错误（DATA-02）：Mods/list/*.me3 未扫描，EL 读 presets/*.json。验收名称/注释元数据、相对路径及旧预设启动。 |
| RUN-04 Nighter 设置 | QL:826 配置读取、:1131 save_nighter_config | H:1036–1049 nighter:* → nighterIsInstalled/nighterLoadConfig/nighterSaveConfig/nighterResetConfig → QuickLaunchPage；utils/nighterManager.ts | 部分：DATA-07 确认旧 Mods/nighter/nighter.json 夹具字段可读；保存、重置、损坏值以及游戏内效果未验证。 |
| RUN-05 DLL 隔离/进程清理 | utils/dll_manager.py:90 force_unload_steamclient、:121 restart_steam_processes、:287 环境清理 | utils/dllManager.ts、processCleaner.ts；H:539 system:cleanup-processes → cleanupProcesses → App；H:1319/1323 未直接暴露 preload | 部分：检查启动环境无污染、退出 LAN 后可恢复正常启动；不因缺独立按钮判定内部能力缺失。未杀真实进程。 |

### 5. ESL 与虚拟局域网

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| LAN-01 ESL 部署与检测 | LP:624 initialize_esl_sync、:690 validate_esl_structure、:902 extract_esl_package | H:550/563/654 esl:* → eslDeploy/eslGetStatus/eslCheckDll → LanGamingPage | 部分：完整/缺 DLL/压缩包损坏/部分解压夹具，验证成功判断与恢复路径。 |
| LAN-02 ESL 配置/存档位置 | LP:1018 parse_ini_config、:1050 save_config、:1086 update_ini_config、:1173 locate_save_folder | H:569/583/678 → eslReadConfig/eslWriteConfig/eslLocateSave → LanGamingPage | 部分：Steam ID、中文玩家名、旧 INI 未知字段往返，实际存档目录定位。 |
| LAN-03 启动/退出 LAN | LP:1210 launch_lan_mode、:1400 exit_lan_mode | H:623/633 → eslLaunchLoader/eslExitLan → LanGamingPage；utils/lanModeDetector.ts、dllManager.ts | 部分：进入→退出→普通启动及失败中断清理，需要真实 Windows/Steam 验证。 |
| LAN-04 EasyTier 配置 | ET:122 load_config、:160 save_config | H:865/874/882 → saveEasyTierConfig/loadEasyTierConfig/getEasyTierConfigFile → VirtualLanPage | 错误（DATA-03）：ESR/easytier_config.json 未读取，EL 使用根目录 easytier-config.json，且界面字段命名不同。旧房间、主机名、密钥、DHCP 应原样载入。 |
| LAN-05 EasyTier 生命周期 | ET:189/314 启动、:477 stop、:560 get_status | H:700/756/765/849 → startEasyTier/stopEasyTier/getEasyTierStatus/easytierGetPeers + 日志事件 → VirtualLanPage | 部分：生成参数/TOML、启动失败、非零退出、停止、重连、peer 刷新需隔离进程测试及双机实测。 |
| LAN-06 房间管理 | VL:1854 share_room_from_list、:2021 delete_room_from_list、:2139 create_room、:2228 join_room | H:781/793 → easytierListRooms/easytierJoinRoom → VirtualLanPage | 错误（静态数据路径）：Python ESR/rooms_config 独立文件，EL 根目录 easytier-rooms.json。旧房间加载、创建、分享、加入、删除逐项验收；具体交互覆盖仍待查验。 |
| LAN-07 网络状态/优化 | VL:2908 create_optimization_tools_group；config/network_optimization_config.py | H:1132–1134 → getNetworkStatus/optimizeNetwork/restoreNetwork；utils/networkOptimizer.ts；VirtualLanPage 仅发现状态调用 | 部分：状态已接通，优化/恢复无页面直接调用证据。保存原设置、应用、失败回滚、恢复需管理员环境验证。 |

### 6. 存档与其他工具

| ID / 功能 | Python 入口 | Electron 实现 / IPC / preload / React | 状态与可重复验收 |
|---|---|---|---|
| SAVE-01 手动备份/列表/删除 | MP:78 SaveBackupWorker、:2108 create_backup、:2243 delete_backup、:2286 refresh_backup_list | H:1124/1228/1248 → runBackup/listBackups/deleteBackup → MiscPage；utils/saveBackup.ts | 错误（静态路径）：Python CDBAK，EL Backup；旧归档不可见。用存档副本验证归档完整性、列表、删除边界，不能搬迁用户数据作为前提。 |
| SAVE-02 恢复目标 | MP:155 SaveRestoreWorker、:2161 restore_backup | H:1235 misc:restore-backup → restoreBackup → MiscPage；utils/saveBackup.ts:282 | 错误（静态）：targetPath=getBackupDir()，恢复进备份目录；Python 使用用户选择目标。应恢复到明确的存档目标，并保护已有文件。 |
| SAVE-03 自动备份设置/保留数 | MP:2319/2325/2362 配置、:2423 check_auto_backup、:2466 cleanup_old_backups | H:1268/1281 → loadBackupConfig/saveBackupConfig → MiscPage；启动触发需另验 | 错误（DATA-04）：旧 CDBAK/backup_config.json 被忽略，自动备份变 false，源路径为空。EL 已接受部分 snake_case 字段，缺的是旧文件路径支持，不能只改键名。 |
| SAVE-04 存档转换 | MP:211 SaveConverterWorker、:2634 start_conversion | H:1184 misc:convert-save → convertSave → MiscPage；utils/saveBackup.ts:111 | 部分：合法/损坏 BND4、Steam ID、加解密、校验和及原文件不变；必须用副本和可核验样本，未验证真实存档。 |
| MISC-01 战绩查询 | MP:531 PlayerSearchWorker、:1192 search_player | H:1179 misc:search-record → searchRecord → MiscPage；utils/recordSearcher.ts | 部分：昵称/Steam ID/无结果/超时/服务返回异常，核对转换后的字段。未联网验证。 |
| MISC-02 无缝联机更新 | MP:314 SeamlessModChecker、:406 SeamlessModDownloader | H:1188/1200 → checkSeamlessUpdate/downloadSeamlessUpdate → MiscPage；utils/seamlessModUpdater.ts | 部分：本地/远端版本、损坏压缩包、备份与回滚，不能以下载成功代替安装成功。 |
| MISC-03 手柄指南 | MP:2923 open_gamepad_fix_guide | H:1294 misc:open-gamepad-guide → openGamepadFixGuide → MiscPage | 部分：图片存在时可打开，缺失时明确提示；壳层调用未在探针中执行。 |

## 旧数据兼容性汇总

以下路径均相对便携根目录；Python 的 CDBAK 等部分代码实际上依赖当前工作目录，此历史问题不应在 EL 中照搬，应以 exe 旁旧目录作为兼容目标。

| Python 文件 | 当前 Electron 文件 | 证据 / 处理要求 |
|---|---|---|
| OnlineFix/gconfig.ini | 相同 | CFG-01/06 已通过限定读写；补主进程校验。 |
| me3p/start/launch_params.json | launch-params.json | DATA-01：布尔选项到参数数组需明确映射，保留 false。 |
| Mods/list/*.me3 | presets/*.json | DATA-02：解析旧 TOML 和注释元数据，不能只改扩展名。 |
| Mods/current.me3 | me3p/config.toml + me3p/mods-state.json | DATA-05：启用状态/顺序/路径需语义兼容。 |
| ESR/easytier_config.json | easytier-config.json | DATA-03：旧路径与字段转换均需处理。 |
| ESR/rooms_config/* | easytier-rooms.json | 静态：独立文件到列表的兼容读取。 |
| CDBAK/backup_config.json | backup-config.json | DATA-04：旧路径支持；现 handler 已兼容部分旧字段名。 |
| CDBAK 下归档 | Backup 下归档 | 静态：先保证可见与可恢复，不移动/删除原档。 |
| Mods/external_mods.json | 相同 | DATA-06：packages/comment 读取通过；删除与重载另验。 |
| Mods/nighter/nighter.json | 相同 | DATA-07：本次夹具读取通过；未知字段与保存另验。 |

旧、新文件同时存在时的优先级、写回路径与迁移备份规则仍需在各模块修复前固定为测试，禁止静默覆盖任一套数据。

## 下一批修复边界与顺序

第一批只处理基础配置：CFG-03/07 路径校验与规范化、CFG-08 完整性规则、CFG-09 原 DLL 保护、CFG-10 语言真实落盘和失败反馈；再补 CFG-13 修复入口。先以当前探针场景写成失败回归测试，再改对应实现。DLL/配置写入失败必须保留旧文件；已有 .bak 不得随意覆盖。

后续按领域完成工具管理、Mod、启动、LAN、存档，分别补旧数据读取。SAVE-02 恢复错误与 SAVE-01/03 旧备份兼容是正式交付前的阻断项，未修复前不建议用现版本操作唯一存档。所有验收先用副本。

当前不启动主进程大拆分，不引入 me3-manager 新功能，不重打安装版。本审计未改生产逻辑，也未重新打便携包。

## 复跑

在 Electron 工作树根目录执行（Node 依赖使用项目现有 node_modules）：

```powershell
node docs/archive/parity/inventory.cjs
node docs/archive/parity/probe-electron.cjs
python docs/archive/parity/probe-python.py D:\Codex\2026-09-05\kan\work\original-nmodm
```

探针输出是行为证据，退出码 0 只表示探针执行完成，不表示 Python 对齐通过。Electron 的 blockedProcessCalls 是被阻止的进程尝试数；“重新注册读取”也不等价于真实应用重启。下一阶段应将预期行为写入断言，并补便携程序实际重启验收。
