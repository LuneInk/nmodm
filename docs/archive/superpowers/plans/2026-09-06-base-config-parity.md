# 基础配置对齐 Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task in the existing isolated worktree. The user has authorized execution.

**Goal:** 修复审计中的路径校验、OnlineFix 检测、DLL 原文件保护和语言持久化四项问题。

**Architecture:** 保持现有 IPC 通道和页面结构；新增小型配置文件工具，承载路径验证和同目录临时写入后替换。真实 IPC handler 的回归测试使用临时文件目录，仅替换 Electron、外部进程及定点文件替换失败。

**Tech Stack:** Electron / TypeScript / React / fs-extra / Vitest。

**Spec:** docs/archive/parity/2026-09-06-python-parity-audit.md（CFG-03/07/08/09/10）。

## Global Constraints

- Windows x64 单文件便携版；不生成安装版。
- 所有运行时路径由主进程便携路径模块提供。
- 原数据不得因校验失败或写入失败丢失。
- Python 版只读；不操作真实游戏/Steam 数据。
- 原审计 JSON 保留为基线证据；修复验证单独记录。

## 文件与接口

- 新增 tests/baseConfig.test.ts：调用注册的真实 handler，临时目录覆盖便携根路径；用例独立。
- 新增 src/main/utils/configFiles.ts：`validateGamePath(value: unknown): Promise<string>` 返回规范路径或抛出可显示错误；`writeFileAtomically(file: string, data: string | Buffer): Promise<void>` 用同目录临时文件写入并 rename，失败清理临时文件。
- 修改 src/main/ipcHandlers.ts：调用上述函数，保留 IPC 返回 success/error 约定；语言保存改为显式失败。
- 修改 src/main/utils/crackManager.ts：只读完整性检测与已有修复逻辑共享核心四文件规则。
- 修改 App.tsx / ConfigPage.tsx / MiscPage.tsx / types.d.ts：规范路径、反馈主进程错误、语言落盘成功后才改变 UI。

## Task 1：路径校验与保存

- [x] 写失败用例：合法中文空格路径前后 trim；非字符串、空串、不存在路径、other.exe、eldenring.exe、名为 nightreign.exe 的目录拒绝且原配置不变。
- [x] 运行 `npm test -- tests/baseConfig.test.ts -t 路径`，确认错误输入误报 success 的断言失败。
- [x] 实现路径验证：`typeof value === 'string'`；`path.isAbsolute(value.trim())`；`path.basename(...).toLowerCase() === 'nightreign.exe'`；`(await fs.stat(...)).isFile()`。
- [x] 保存为 `"${normalized}"\n`；game-info 使用相同验证。配置通过临时文件替换，拒绝/替换失败保留旧字节。页面把主进程错误显示出来。
- [x] 重跑同组测试，确认通过。

## Task 2：OnlineFix 检测

- [x] 写失败用例：四文件齐全无需 steam_api64.dll；缺 dlllist.txt 不完整；同名目录不算文件；状态查询不触发解压。
- [x] 运行 `npm test -- tests/baseConfig.test.ts -t OnlineFix`，确认旧文件集合的两个断言失败。
- [x] 增加 `getMissingOnlineFixFiles(): Promise<string[]>`，按 OnlineFix.ini / OnlineFix64.dll / dlllist.txt / winmm.dll 的普通文件状态检测。handler 与 ensureOnlineFixAvailable 共用检测。
- [x] 重跑同组测试，确认通过。

## Task 3：DLL 恢复保护

- [x] 写失败用例：成功后 .bak 是原字节；替换源/目标缺失拒绝；旧 .bak 冲突保留所有文件；重复恢复成功且不覆盖备份；最终替换失败时原 DLL 保持可用。
- [x] 运行 `npm test -- tests/baseConfig.test.ts -t DLL`，确认旧实现无备份/覆盖冲突的断言失败。
- [x] 校验游戏路径和普通文件；读取替换源/原 DLL。两者相同直接成功。没有 .bak 时用独占创建写备份；存在时比较，内容不同返回失败。最后原子替换目标，失败不删除旧 DLL 或备份。
- [x] 重跑同组测试，确认通过。

## Task 4：语言持久化与交付验证

- [x] 写失败用例：保存 en_US 后重新注册读取 en_US；保留其他 JSON 字段；不支持语言/损坏配置/替换失败返回失败且原字节保留。
- [x] 运行 `npm test -- tests/baseConfig.test.ts -t 语言`，确认原实现假成功/未落盘的断言失败。
- [x] 语言仅支持 zh_CN/en_US；读取 JSON 对象，合并 language 后原子保存；捕获异常返回 `{ success: false, error }`。MiscPage 检查结果后才切换 i18n。
- [x] 运行完整 `npm test`、`npm run build` 和 `npm run dist`。记录失败到通过的测试结果及新便携文件哈希。
- [x] 自查 diff，更新修复记录；保留工作树供继续对齐，不合并或推送。
