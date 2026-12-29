# 局域网联机与虚拟组网：Python 双向对齐与数据安全修复

## 本批修改核心内容

### LAN-01 ESL 结构校验（新增 src/main/utils/eslManager.ts）

- 从 ipcHandlers 内联逻辑抽出为可测试模块 `validateEslStructure`。
- 对齐 Python `validate_esl_structure`：必需文件必须存在、非空、PE 头（MZ）完好；`steam_settings` 必须是目录。
- 返回 `missing` 与逐项 `issues`，部署与状态查询共用同一判定。

### LAN-02 ESL 配置读写（eslManager.ts）

- `parseEslIni` 完整解析 `[user::general]` 段全部键值（对应 Python parse_ini_config）。
- `updateEslIniConfig` 无损写回：保留注释、其他段落与未知字段，仅更新 `account_name` / `account_steamid`；后端强制校验玩家名非空与 Steam ID（76 开头 17 位数字）。
- 缺失文件时创建与 Python `create_default_config` 一致的默认内容（含注释、language、ip_country）。
- `esl:read-config` / `esl:write-config` 改用新模块；`getNightreignSaveDir` 统一 %APPDATA%/Nightreign 定位。

### LAN-03 ESL 启动与状态一致性

- `esl:launch-loader` 增加守卫：未保存 `configs.user.ini` 时拒绝启动并提示先保存配置（对齐 Python launch_lan_mode 的“先保存配置”检查）。
- 修复状态文件不一致：`esl:check-dll` 原先读取从不写入的 `.lan_mode_status`，现统一改用 `lanModeDetector.getLanModeStatus()`（ESL/lan_status.json，与 Python 同名同义）。

### LAN-04 (DATA-03) EasyTier 配置双路径兼容（新增 src/main/utils/easytierCompat.ts）

- 修复「Python 的 `ESR/easytier_config.json` 未被读取」的数据丢失问题。
- `pythonConfigToElectron` / `electronConfigToPython` 完成 snake_case ↔ camelCase 全字段转换（含 disable_encryption/disable_ipv6 反向语义、hostname↔machineId、network_optimization 子对象、peers 拆分）。
- 读取优先级固定为测试：新版根目录优先；仅旧文件存在时转换后写回新版，旧文件保留不删除。保存时双向镜像写两个路径。
- 未知公益服务器 URI 以 `customPeers` 保留，不再因格式差异静默丢失。

### LAN-06 房间码与房间双路径管理

- `parseEasyTierRoomCode` 完整支持 Python 极简分享格式全部字段：n/s/i/d/e/6/l/m/k/q/u/z/w/a/c（含城市名解析与 IP/DHCP 判定）；此前只解析 n/s。
- `buildShareRoomCode` 按 Python share_room_from_list 语义生成 `ESR://` 分享码。
- `listRoomsCompat` 合并新版 `easytier-rooms.json` 与旧 `ESR/rooms_config/*.json`，按 networkName 去重。
- `saveRoomCompat` / `deleteRoomCompat` 双向同步新版列表与旧房间文件；删除仅移除登记与房间配置，不触碰其他数据。
- 新增 IPC `easytier:delete-room`、`easytier:share-room`，前端房间列表补“分享/删除”按钮，分享码经 clipboardWrite 写入剪贴板。

### LAN-07 网络优化原值保护

- `applyNetworkOptimizations` 应用前先 `collectNetworkOriginals` 备份每个接口与全局参数的原始值到 `network-optimization-state.json`。
- `restoreNetworkDefaults` 优先还原备份的原值，无备份时回退默认值，恢复成功后清理备份；不再用硬编码默认值覆盖用户原有设置。
- 前端“网络优化工具”区域补“应用优化/恢复默认”按钮，接通此前仅有状态查询的 `network:optimize` / `network:restore` IPC。

## 验证

- 新增 `tests/lanNetworking.test.ts`（10 项）覆盖：ESL 结构校验（PE 头/空文件/目录）、INI 未知字段与注释无损往返、Steam ID/玩家名校验、默认配置创建、Python 配置转换与双路径迁移、房间码全字段解析与生成回读、房间列表合并与双路径删除同步、网络优化原值收集。
- 自动化测试全集：8 个测试套件，共 73 项测试全部通过；`tsc --noEmit` 与 `npm run build` 通过。

## 验证边界

- EasyTier 进程生命周期、WinTUN 驱动加载、ESL 真实 DLL 注入与 Steam 重启、注册表/网络栈修改属于管理员权限与真实 Windows 环境行为，本批未启动真实进程，也未修改本机注册表；LAN-05 进程启动与 LAN-07 应用/恢复仍需真实环境冒烟。
- 未启动游戏、Steam、EasyTier、ESL loader；所有文件管理测试使用临时目录与人工夹具。

## 便携交付

- `npm run dist` 通过，实际 manifest 校验：启动器与 Electron 均为 requireAdministrator。
- 会话文件：outputs/nmodm-lan/Nmodm-1.0.0-x64-portable.exe。
- 大小 65,427,185 字节；SHA-256：D21893B8852840FF51108DDAF08EBBE887598922D93819027F69D3639BF831C1。
