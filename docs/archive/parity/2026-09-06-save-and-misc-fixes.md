# 存档备份/恢复/转换与 MISC：阻断项修复与旧数据兼容

## 本批修改核心内容

### SAVE-01 旧备份目录兼容（CDBAK）

- 修复「Python 的 CDBAK 归档在 Electron 中不可见」的问题。
- 新增 `listBackupsCompat`：合并新版 `Backup/*.zip` 与旧版 `CDBAK/*.zip`，按名称去重、倒序排列。
- 新增 `resolveBackupPath`：恢复/删除时先查新版目录，再查旧版 CDBAK，两者均可操作。
- 路径助手新增 `getLegacyBackupDir()` 与 `getLegacyBackupConfigPath()`（以 exe 旁目录为兼容目标，不搬迁用户数据）。

### SAVE-02 恢复目标修复（阻断项）

- 修复「恢复进备份目录本身」的严重错误：`misc:restore-backup` 现在接收用户指定的目标路径（前端传入已配置的存档目录），并拒绝恢复到备份目录内部。
- `restoreSaveFile` 结构感知解压：压缩包所有条目共享与目标同名的顶层目录时，按 Python 语义解压到目标的父目录（重建顶层文件夹）；旧版扁平结构仍直接解压到目标，保持向后兼容。
- 恢复前把已有目标搬移为 `{name}_backup_before_restore` 再解压（与 Python 一致），保留可回退数据。

### SAVE-03 (DATA-04) 备份配置双路径

- 修复「旧 CDBAK/backup_config.json 被忽略导致自动备份变 false、源路径为空」的问题。
- `loadBackupConfigCompat`：新版根目录 `backup-config.json` 优先，否则读取旧版 `CDBAK/backup_config.json`（snake_case 字段）。
- `saveBackupConfigCompat`：保存时双向镜像两个路径，Python 与 Electron 互不丢失设置。
- 启动自动备份 `runAutoBackupIfEnabled` 改用兼容读取，并按保留数跨新旧目录清理旧备份。

### SAVE-04 BND4 存档转换

- 修复「每个解密条目都在偏移 0x8 写入 Steam ID」的数据损坏风险：现在仅替换索引 10 的 USERDATA 条目（对齐 Python `entry.index == 10`）。
- 全部已解密条目重算 MD5 校验和（对齐 Python 对每个条目调用 patch_checksum）。
- 已有 `.bak` 不再被覆盖；缺少 USERDATA（索引 10）或 BND4 校验失败时明确报错且不写坏原文件。
- `DS2_KEY` 导出供测试构造可核验夹具。

### MISC-01 战绩查询

- 用 mock HTTPS 验证：17 位纯数字直接按 Steam ID 查询；用户名先 searchUser 再 getRunHistory；胜负统计与玩家名提取；无记录与 HTTP 错误返回明确失败信息。实现本身与 Python 一致，未改动生产逻辑。

### MISC-02 无缝联机更新

- 导出 `compareVersions` 并验证版本比较语义；验证本地 `Mods/SeamlessCoop/version.json` 读取。下载流程已含「解压失败回滚原安装」逻辑（保留原有实现）。

### MISC-03 手柄指南

- 现有实现已对齐：图片存在时用系统默认程序打开，缺失时返回明确提示；无生产逻辑改动。

## 验证

- 新增 `tests/saveMisc.test.ts`（14 项）覆盖：CDBAK 合并与解析、恢复到明确目标与备份目录防护、父目录结构解压语义、IPC 恢复目标、旧配置读取与双向镜像、BND4 转换（仅索引 10、校验和、损坏拒绝、原文件不变、.bak 不覆盖）、战绩查询、版本比较与本地版本读取。
- 自动化测试全集：9 个测试套件，共 87 项测试全部通过；`tsc --noEmit` 与 `npm run build` 通过。

## 验证边界

- BND4 加解密使用代码中的固定密钥与合成夹具验证，未使用真实 .sl2 存档；真实游戏存档转换仍需 Windows 环境用副本实测。
- 战绩查询与无缝联机更新为 mock 网络验证，未真实联网；真实 API 响应结构变化仍需线上确认。
- 未启动游戏、Steam 或任何真实工具进程。

## 便携交付

- `npm run dist` 通过，实际 manifest 校验：启动器与 Electron 均为 requireAdministrator。
- 会话文件：outputs/nmodm-save/Nmodm-1.0.0-x64-portable.exe。
- 大小 65,427,737 字节；SHA-256：AEAB43CAE741471A105962A7CC4004CDFC046B23CD57DF8AE0AEDAEEF94C4DE3。
