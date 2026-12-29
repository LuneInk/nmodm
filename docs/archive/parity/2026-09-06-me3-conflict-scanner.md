# 参考 me3-manager 改进：Mod 文件冲突检测

后续核查说明：下文“Python 版对齐完成”是当批开发阶段描述，不代表全功能验收完成。剩余实现与实机验证边界以 [当前状态表](2026-09-06-current-status.md) 为准。

## 背景与来源

Python 版对齐完成后，按既定路线参考 [2Pz/me3-manager](https://github.com/2Pz/me3-manager)（本地基线 `work/me3-manager`，release 1.5.2）引入新能力。本批移植其 `core/conflict_scanner.py` 的文件级冲突检测，作为「依赖与冲突可视化提示」改进的第一项。

## 新增功能

### Mod 文件冲突扫描（新增 src/main/utils/conflictScanner.ts）

- 递归扫描所有已启用 Mod 包的资产文件。
- 同一相对路径（不区分大小写）由多个 Mod 提供时判定为冲突；加载顺序靠前（priorityRank 小）的 Mod 为生效方，其余列为被覆盖方。
- 按 `regulation.bin` / 目录名（chr、parts、msg 等）/ other 分类排序展示。
- 忽略 `.bak`、`.tmp`、`.old` 及 `.nexus_metadata.json`、`thumbs.db`、`desktop.ini`、`me3.toml` 等元数据文件。
- 汇总每个 Mod 的「覆盖 N 个文件 / 被覆盖 N 个文件」统计。

### IPC 与前端

- 新增 `mods:scan-conflicts` IPC，读取当前启用 Mod（内部 + 外部），按扫描顺序赋予优先级，返回完整冲突报告。
- preload / types / mock API 同步补齐 `scanModConflicts`。
- Mods 页面：
  - 头部新增「检查冲突」按钮；
  - 底部新增「Mod 冲突检测」区块：冲突总数、逐条显示相对路径、分类、生效 Mod 与被覆盖 Mod；
  - 每个 Mod 卡片显示「覆盖 N 个文件 / 被覆盖 N 个文件」徽标；
  - 重新扫描 Mod 列表后自动使冲突缓存失效，避免过期结果。

## 验证

- 新增 `tests/conflictScanner.test.ts`（6 项）：路径分类、加载顺序判定胜者、大小写不敏感匹配、忽略文件、无重叠与缺失目录安全、IPC 端到端冲突报告。
- 自动化测试全集：10 个测试套件，共 93 项测试全部通过；`tsc --noEmit`、`npm run build`、`npm run dist` 通过。

## 说明与边界

- 冲突「生效方」依据当前 Mod 扫描顺序（即写入 config.toml 的 packages 数组顺序），与 me3-manager 的 rank 语义一致；扫描顺序本身由目录枚举决定。
- 冲突检测只读文件元数据，不修改任何 Mod 或配置；真实大型 Mod 集下的扫描性能与内存未在真实游戏目录压测。
- 未启动游戏、Steam 或任何外部进程。

## 便携交付

- `npm run dist` 通过，manifest 校验：启动器与 Electron 均为 requireAdministrator。
- 会话文件：outputs/nmodm-conflict/Nmodm-1.0.0-x64-portable.exe。
- 大小 65,429,316 字节；SHA-256：F5232ABB2C473C00DE89C5044D31219E2FE0C00312EB55DD5DADCD93E45B9E67。
