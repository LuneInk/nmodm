# 遗留清理与 ME3 移植准备

## 本轮清理

当前 Git origin 为 https://github.com/LuneInk/nmodm.git。

- 首页新增指向本人仓库的项目链接；运行时地址集中在 src/shared/projectInfo.ts，package.json 同步 repository / homepage / bugs。
- 中英文首页翻译只保留现用工作台文案和清理按钮。删除旧 Python 仓库、B 站、夸克链接及旧教程、QQ群、专属功能宣传资源。
- 删除未在 i18n 注册且全仓无调用的 config_manager、dialog、main_window、process_cleaner 中英文 JSON，共 8 个文件。
- 移除全仓无引用的 react-router-dom 与 jszip，同步锁文件；npm 共移除 11 个依赖包。实际 ZIP 操作使用 adm-zip，保留。
- 删除 App 重复 i18n 导入，ModsPage 空 effect 与仅用于该 effect 的 didInitialScanRef。
- TypeScript noUnusedLocals / noUnusedParameters 检查通过；未发现编译范围内未使用的局部符号。

保留事项：历史审计中的 Python 来源记录属于溯源证据；OnlineFix 下载地址仍指向原作者资源，这属于正在使用的依赖，不是废弃推广链接。mockElectronAPI 是浏览器预览所需；IPC、存档回滚和游戏专属功能仍被界面或测试使用，不能按名称当成冗余删除。其他页面翻译包含动态键，本轮未凭文本搜索批量删键。

## 参考基线

本机 D:/new/me3-manager，提交 130c1b17d8335749a92bde5f0f2c1c8499ebada5。以下以该源码快照为准，不代表上游最新支持列表。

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

### 1. 游戏模型和兼容迁移（下一批）

定义 GameDefinition（稳定 ID、ME3 cli_id、exe 名、能力标记）与 GameInstallation（用户路径、当前选择）。当前 gconfig.ini 兼容读取为 Nightreign 游戏实例，不自动移动 Mods、覆盖存档或清空旧配置。迁移使用版本号、预备文件和回滚；重复运行应幂等。

验收：首次旧数据导入、重复导入、无配置启动、损坏配置、写入失败回滚均有测试。新旧数据并存期间明确单一写入源。

### 2. 游戏上下文贯穿启动和配置生成

移除 ipcHandlers 中 --game nightreign 与 modManager 中 supports.game 的固定值，参数从已验证的游戏定义产生；隔离游戏 Mod、DLL、Profile 路径。IPC 传入游戏 ID 后在主进程验证，不能直接信任渲染进程路径。

验收：两种不同游戏 fixture 生成独立命令和 supports 字段，切换游戏不串配置；现有 Nightreign 启动和回滚测试继续通过。

### 3. Profile 管理

在确定的游戏上下文内支持创建、复制、重命名、删除、导入与导出 Profile。保留现有预设导入兼容；明确活动 Profile、显示名称和文件路径不同职责。

验收：往返导入导出不丢失支持字段、加载规则和原生 DLL 选项；异常写入不损坏上一个可用 Profile。

### 4. 界面接入与专属能力隔离

首页和导航接入当前游戏选择，配置、Mods、预设跟随该上下文。Nighter、ESL、OnlineFix、战绩、专属存档操作按能力标记展示，避免错误应用到其他游戏。

后续再考虑 Steam 自动发现、快捷方式、下载监控和 Nexus 集成；不作为第一批多游戏启动前置条件。

## 本轮验证与边界

npm test：17 套件、189 项通过；npm run build 通过。旧推广链接在 src 和依赖清单中检索无命中。清理没有执行上面的游戏模型或数据迁移；该文档是移植准备和验收边界，不等于多游戏功能已完成。

浏览器回归：Edge / Playwright，http://127.0.0.1:4173，Browser plugin not available，沿用已有回退。首页7类入口、导航8页、中英文切换、收起/展开、1366/1000/800宽度均通过；无运行异常或框架覆盖层。仓库链接已点击，拦截外网请求后确认弹出页 URL 为用户仓库。使用 mock IPC，未执行真实游戏和网络操作。

交付：npm run dist 与便携版管理员清单校验通过。release/Nmodm-1.0.0-x64-portable.exe，SHA256：0E442359039A641C1AFC08B061DA8B6C011E513AF819E3DC39E89D80980FA5CA。
