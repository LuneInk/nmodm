# Mod 管理与预设系统：Python 双向对齐与健壮性修复

## 本批修改核心内容

1. **MOD-01 智能检测与扫描对齐**：
   - 严格识别 `folder`（含 regulation.bin / msg / param / chr 等典型文件夹 / 特征扩展名）、`dll`、`mixed` 与 `unknown` 类型；
   - 过滤 `libzstd.dll`、`oo2core_9_win64.dll`、`steam_api64.dll` 等系统/引擎 DLL；
   - 支持递归 1 层子目录 DLL 扫描（格式为 `modName/sub/xxx.dll`）；
   - 扫描排除 `__pycache__`、`.git`、`list` 等保留目录。

2. **MOD-02 & MOD-03 外部 Mod 注册管理**：
   - 严格校验外部添加路径：不存在路径拒绝、位于内部 Mods 目录内的路径拒绝、重复路径/同名项拒绝；
   - 外部 Mod 注销/移除仅清理 `external_mods.json` 登记，绝不删除外部物理文件；保存后再次扫描不会再误添加。

3. **MOD-04 IPC 接口无损往返**：
   - 修复 `src/preload/index.ts` 中 `ModItemPayload` 和 `NativeItemPayload` 丢失字段问题；
   - 修复 `ipcHandlers.ts` 中 `mods:save-config` 硬编码 `isExternal: false` 导致外部项被全量误清空以及丢失 `comment`、`loadAfter`、`loadBefore` 的严重缺陷；
   - 保存后重新读取保证字段完整一致。

4. **MOD-05 (DATA-05) Python current.me3 双向无损兼容**：
   - 增强 TOML 解析器，同时无损支持 ME3 内联格式（`packages = [...] `）与 Python 表数组格式（`[[packages]]`、`[[natives]]`、`[[supports]]`）；
   - 读取 Mod 状态时，若无 `mods-state.json` 则优先读取 Python 原版的 `Mods/current.me3`，平滑迁移旧版配置；
   - 保存 Mod 配置时，同时生成并落盘 `me3p/config.toml`（ME3 启动）、`me3p/mods-state.json`（UI 状态）以及 `Mods/current.me3`（Python 原版格式），实现双向无缝。

5. **RUN-03 (DATA-02) 预设方案扫描、保存、启动全面对齐**：
   - 实现 `src/main/utils/presetManager.ts`；
   - 优先扫描并解析 `Mods/list/*.me3` 预设文件，解析注释元数据（`# 方案名称`、`# 描述`、`# 图标`）；
   - 预设依赖检查（支持 `../` 相对路径、内部相对路径与绝对路径校验，缺失时提示并标记 `available: false`）；
   - 保存预设时规范写入 `Mods/list/{name}.me3`，附带元数据注释；
   - 启动预设时原生指定 `-p "{profilePath}"`，实现零拷贝、原生 profile 启动；
   - 兼容平滑读取历史 `presets/*.json`。

6. **MOD-06 清空配置与 NRSC**：
   - 清空配置时同步重置 `me3p/config.toml` 和 `Mods/current.me3` 为默认空列表，绝不删除实际 Mod 文件夹；
   - NRSC 设置强化 1~1000 范围约束与异常回退。

## 验证与测试证据

- 新增 `tests/modManagement.test.ts`（9 项测试通过）：覆盖类型识别、扫描排除、外部注册校验、删除不删源文件、IPC 字段无损往返、Python TOML 双向兼容、清空与 NRSC。
- 新增 `tests/presetManagement.test.ts`（4 项测试通过）：覆盖 Python 预设扫描、依赖可用性检测、保存带有元数据的 `.me3`、删除防路径穿越、旧版 JSON 兼容。
- 自动化测试全集：7 个测试套件，共 63 项测试全部通过。
- `npm run build` 与 `npm run dist` 通过，产物 manifest 校验外层与内层均为 requireAdministrator。

## 交付产物

- 交付文件：`outputs/nmodm-mods/Nmodm-1.0.0-x64-portable.exe`
- 大小：65,424,970 字节
- SHA-256：`6D4E223466DEA6EF1DFAAFFBDB8571901F48387ED7F7BC146E037E5CFFB8D39F`
