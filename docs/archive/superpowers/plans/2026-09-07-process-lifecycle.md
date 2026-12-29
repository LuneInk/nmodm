# 进程生命周期收尾

目标：EasyTier 启动/停止/异常退出返回真实状态；首页进程查询与清理失败可见；退出 LAN 与关闭窗口等待停止确认。

沿用 `codex/parity-closeout` 分支，保留上一批未提交改动。所有进程测试替换操作系统边界，不启动或终止真实游戏、Steam、EasyTier。

- [x] 新增 `tests/processCleanup.test.ts`：查询失败、部分失败、强杀后仍存活、正常退出、无目标、PID 范围；先复现错误，再修改 `processCleaner.ts`。新增 `windowsProcesses.ts` 共用严格查询与按 PID 终止。
- [x] 新增 `tests/easyTierLifecycle.test.ts`：异步启动错误、等待 exit、kill=false/超时保留状态、旧 close 事件、重复启动/启动停止竞争、外部进程；新增 `easyTierProcess.ts` 共用生命周期管理。
- [x] `ipcHandlers.ts` 的启动/加入复用管理器，停止/LAN 退出等待结果，查询失败明确返回；前端状态未知可见，失败不切换为已停止。
- [x] `index.ts` 关闭窗口立即阻止默认关闭，等待查询、确认及停止成功；before-quit 走相同关闭流程，失败保留窗口。
- [x] 验证 IPC、关闭流程和页面交互；完整测试、构建、便携打包/manifest 校验；更新 41 项状态表与本批记录。

参考：Python `src/utils/easytier_manager.py::stop_network` 会提前清状态并异步清理残留；本轮明确改进为确认退出后才成功，不照搬其误报行为。
