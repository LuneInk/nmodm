# 便携程序普通启动失败

用户反馈：双击交付的 exe 没有窗口。对交付文件普通启动复现：进程约数秒后以退出码 1 结束，没有 Nmodm 主窗口。

## 原因与修复

直接读取两个实际 exe 的 Windows manifest：便携启动器为 `asInvoker`，内部 Electron 为 `requireAdministrator`。electron-builder 的 portable.requestExecutionLevel 未设置时默认 user；便携模板使用 ExecWait 启动内部程序，没有补做权限提升。普通用户权限的启动器无法直接启动要求管理员权限的子程序。

上一轮冒烟验证通过 Start-Process -Verb RunAs 启动便携包，绕过了这个不一致，漏掉了普通启动场景。

package.json 增加 `build.portable.requestExecutionLevel = "admin"`，使外层启动器和内部 Electron 保持管理员权限要求。普通双击由 Windows 在启动入口显示 UAC 提示；这沿用原有管理员运行设计，不改变业务功能。

新增 `scripts/verify-portable-manifest.ps1`，使用 LoadLibraryExW 的 AS_DATAFILE 模式只读 exe 的 manifest，不执行文件。检查实际打包产物的外层/内层权限是否匹配。`npm run dist` 在打包完成后自动调用 `npm run verify:portable`，不再只检查 package.json 文本。

## 回归证据

- 修复前运行检查：`{"portable":"asInvoker","electron":"requireAdministrator"}`，检查退出码 1。
- 配置修复后运行 `npm test`：34 项通过。
- 上轮 DLL/路径/语言测试仍保留；此次仅调整便携启动权限与产物检查。
- `npm run dist` 完成，产物检查得到 `{"portable":"requireAdministrator","electron":"requireAdministrator"}`，退出码 0。
- 将原 outputs/nmodm-base-config/Nmodm-1.0.0-x64-portable.exe 替换为新包，使用普通 Start-Process（无 -Verb RunAs）启动成功。通过本机 CDP 验证实际主窗口显示首页及八个导航入口；随后关闭带调试端口的测试程序，正常无参数启动交付文件。
- 新产物大小 65,423,294 字节，SHA-256：`E9965A660547EDEA2B6E7DC082D61B0366CF7B126C533E15D8F35019A2F16098`。
