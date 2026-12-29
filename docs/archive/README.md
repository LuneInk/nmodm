# 历史归档

- [1.3.0-beta.2 的使用与开发说明](1.3.0-beta.2-README.md)保留 Electron 候选版的功能边界、数据布局及验证步骤。

这里保留 Python 对齐期间的审计、计划、证据快照和阶段修复记录。文档中的完成度、下一步、便携包哈希及临时文件路径以记录当时为准。当前入口是 [开发文档](../README.md)。

## 主要记录

- [法环预设与 Mod 操作入口整理](2026-09-07-er-presets.md)

- [启动日志与法环实测](2026-09-07-launch-logs.md)

- [ME3 第二阶段：法环完整管理与启动链路](2026-09-07-me3-phase2.md)

- [导航动画、手柄指南与状态闪动](2026-09-07-ui-stability.md)

- [Python 对齐审计](parity/2026-09-06-python-parity-audit.md)
- [Python 对齐状态快照](parity/2026-09-06-current-status.md)
- [进程生命周期修复](parity/2026-09-07-process-lifecycle-fixes.md)
- [数据操作回滚](parity/2026-09-07-data-rollback-fixes.md)
- [英文界面修复](parity/2026-09-07-english-ui-fixes.md)
- [首页工作台](parity/2026-09-07-home-workbench.md)
- [导航优化](parity/2026-09-07-sidebar-layout.md)
- [清理与移植准备](parity/2026-09-07-cleanup-me3-readiness.md)
- [早期设计](superpowers/specs/2026-09-05-nmodm-electron-parity-design.md)

其余阶段记录保留在 parity/；旧实施计划保留在 superpowers/plans/。这些计划不应自动作为新一轮实施指令。

## 审计脚本与原始证据

parity/ 中 JSON 为历史证据快照，未因归档重新生成。

- inventory.cjs：静态 IPC 清单，输出到标准输出。
- probe-electron.cjs：使用一次性 fixture 的旧对齐探针。
- probe-python.py：需要本机 Python 参考仓库路径。

脚本的项目根路径已适配归档目录；本次仅检查语法和清单生成，不重新运行历史行为探针或覆盖证据 JSON。
