# Python 对齐收尾 Implementation Plan

**Goal:** 核查原审计 41 项，修复本轮确认的启动参数、Nighter、OnlineFix 修复入口和 LAN 退出错误，并区分自动验证与实机待验。

**Architecture:** 沿用现有 IPC 和页面；新增 launchParams 配置模块，复用原子写入和工具包暂存回滚机制；外部进程只在测试边界替换。

**Tech Stack:** Electron / TypeScript / React / Vitest。

**Spec:** ../specs/2026-09-05-nmodm-electron-parity-design.md；../../parity/2026-09-06-python-parity-audit.md。

## 约束与基线

- Python：D:/new/original-nmodm，02c4c74119f226d1db73d6299b66a34aa6d84494。
- me3-manager：D:/new/me3-manager，130c1b17d8335749a92bde5f0f2c1c8499ebada5。
- 在 codex/parity-closeout 分支完成修复，不改变参考仓库，不启动游戏、Steam 或修改真实存档/网络。
- 不以自动测试代替实机验收；保留历史审计快照。

## 1. 启动参数 (RUN-01/02/03)

文件：新增 src/main/utils/launchParams.ts、tests/launchParity.test.ts；修改 ipcHandlers.ts、dllManager.ts、QuickLaunchPage.tsx。

- [x] 用真实 IPC 与临时文件复现旧 online=false 被忽略、-d 被过滤、空数组回退默认值。
- [x] 实现 `loadLaunchParams(): Promise<string[]>`：新版数组优先；仅旧 JSON 时按 Python 六布尔键转换，始终添加 skip-steam-init，诊断为 -d；新旧均缺失才用默认值。损坏文件明确失败，防止意外开启在线。
- [x] 实现 `saveLaunchParams(params: unknown): Promise<void>`：校验参数数组，保留旧 JSON 未知字段，双路径写入；写入失败恢复先前文件并报告失败。
- [x] 普通启动未显式传参、原生 .me3 预设均读取保存参数，显式 [] 保持为空；UI 处理保存失败并恢复自定义参数。
- [x] `npm test -- tests/launchParity.test.ts`，检查失败→通过。

## 2. Nighter (RUN-04)

文件：nighterManager.ts、QuickLaunchPage.tsx、preload/index.ts、renderer/src/types.d.ts、tests/launchParity.test.ts。

- [x] 测试保存保留未知键/嵌套键/领主列表，非法难度拒绝，损坏文件及替换失败不改变原字节。
- [x] 保存合并已有配置，仅修改界面管理字段；主进程校验布尔值与整数等级 1–5，原子写入。
- [x] 对齐 Python：页面重置仅重置可见控件，点击保存才落盘；后台已有 reset IPC 也保留未知键。
- [x] 测试默认值为独立对象，非法读取值回退到有效默认值。

## 3. OnlineFix 修复 (CFG-13)

文件：crackManager.ts、toolArchive.ts、ipcHandlers.ts、ConfigPage.tsx、tests/baseConfig.test.ts。

- [x] 夹具验证子目录包修复到根目录、残缺包不覆盖旧安装、用户路径配置保留。
- [x] 共用暂存校验和失败回滚，提供 OnlineFix 的文件扁平化选项并拒绝重名歧义。
- [x] 页面补“修复 OnlineFix”操作，沿用 runConfigAction 失败提示与刷新；Python 系统检测已由 refreshAll/状态汇总覆盖，无需再把运行库检测当作等价实现。

## 4. 进程结果与 LAN 退出 (RUN-05/LAN-03)

文件：dllManager.ts、ipcHandlers.ts、tests/processLifecycle.test.ts、tests/launchParity.test.ts。

- [x] 模拟注册表安装目录、spawn/error、进程查询/终止失败，复现目录被当作 exe 和失败误报。
- [x] SteamPath 解析到 steam.exe，启动前确认普通文件；spawn 事件后才成功，error 返回失败。
- [x] 终止失败不吞错，LAN 退出失败保留状态且不重启应用，删除状态失败明确报错。
- [x] 普通启动与 ESL 启动捕获异步启动错误；用替身验证，不启动真实进程。

## 5. 验证与状态表

- [x] 完整 `npm test`、`npm run build`、`git diff --check`；页面验证保存失败、参数回显、修复入口。
- [x] 更新 docs/parity 当前 41 项状态表与本批证据，保留未实测项；不声称全功能对齐完成。
