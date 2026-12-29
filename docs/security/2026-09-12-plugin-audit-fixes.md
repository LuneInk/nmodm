# 安全插件审计结果修复

来源：Codex Security 深度扫描 `8259d281-008b-47b5-b6e0-c1e6884e10c1` 保留的 12 条结果，合并为 7 类。修复位于当时的项目工作区，保留第三阶段及此前已有改动。

结果：`fixed`。一次独立只读复核未发现可证实的阻断问题或修复旁路。复核指出的原生 COM 验证缺口已补充当前桌面会话的实机验证；管理员/UAC 场景的未覆盖范围见下文。

## 修复与兼容行为

| 问题 | 修复边界 | 验证与保留的行为 |
| --- | --- | --- |
| 分享房间静默关闭加密 | `ipcHandlers.ts` 在保存和启动前确认未加密模式；`VirtualLanPage.tsx` 重新读取有效配置 | 缺少 `e`、显式 `e=false` 默认取消且不改配置；明确同意后兼容旧房间；`e=true` 直接保持加密 |
| 旧 TOML 正则回溯 | `modManager.ts` 改用现有 `profileCodec`；`boundedText.ts` 以同一文件句柄最多读取 2 MiB + 1 字节 | 异常反斜杠输入在有截止时间的 Worker 中验证；内联数组、表数组、中文、转义、禁用项和依赖继续可用；损坏的活动配置不静默回退覆盖 |
| 网络 Mod 路径自动访问 | `modPathAccess.ts` / `windowsLocalDrives.ts` 在文件探测前检查本机盘符并逐级检查链接；接入管理扫描、预设、冲突检查、外部添加、启动检查 | UNC、设备命名空间、未知/网络盘符在文件探测前拒绝；禁用的导入项保留；本地外部 Mod 可继续使用，禁用后仍可重新启用 |
| 网络恢复 JSON 命令注入 | `networkOptimizer.ts` 先校验全部恢复值，再以绝对 `reg.exe` 路径及参数数组调用 | 四类字段的注入、类型错误和 DWORD 越界均在进程启动前拒绝；支持十进制、十六进制与“未设置”；恢复失败保留原值备份 |
| ZIP 资源耗尽 | `zipUtils.ts` 使用有数量/字节/时限预算的逐项流式解压；`saveBackup.ts` 复用同一检查，去除额外的同步整包读取 | 同时检查声明大小和实际输出，校验 CRC；先写临时文件再替换；异常解压释放流和句柄；原存档与失败回滚行为保持 |
| Steam 继承管理员权限 | `steamDesktopBroker.ts` / `.ps1` 先验证现有桌面 Explorer 的进程、会话、用户及非提升 token，再经其 COM 接口启动 | 预检成功后才终止 Steam；终止失败不会发启动请求；无直接执行注册表路径的回退；从桌面用户 SID 对应的注册表读取安装位置 |
| ME3 当前目录/PATH 劫持 | `me3Executable.ts` 统一管理安装目录及版本查询；状态、选择和卸载只使用已知目录中的绝对路径 | 不运行裸 `me3` / `where me3`；保留便携版、完整安装版及版本优先选择；卸载器限定在完整安装目录 |

ZIP 恢复预算：压缩包 64 MiB，单文件 64 MiB，累计展开 256 MiB，4096 项，60 秒。工具 ZIP 预算：512 MiB、512 MiB、2 GiB、20000 项、120 秒。解压按需流动并使用异步 zlib，资源上限不依赖可伪造的 ZIP 元数据。

网络盘和目录链接中的 Mod 不再自动探测或启动；其配置内容仍保留。完整安装版 ME3 从 `%LOCALAPPDATA%/Programs/garyttierney/me3` 识别，自定义 PATH 安装不会作为可执行候选。

## 验证

- `npx --no-install vitest run --threads false`：26 个测试文件、363 项通过。
- `npm run build`：TypeScript、前端、Electron 主进程及 preload 构建通过；保留既有前端体积提示。
- `node scripts/verify-steam-broker.cjs`：本机编译固定助手并经真实 Explorer 启动临时测试程序，确认子进程用户与桌面一致、`TokenElevation=0`、完整性级别 `8192`（Medium）。没有终止或启动 Steam。
- `git -c core.whitespace=cr-at-eol diff --check`：通过。

新增/扩展回归：`tests/auditFixes.test.ts`、`tests/zipSecurity.test.ts`、`tests/easyTierLifecycle.test.ts`、`tests/processLifecycle.test.ts`、`tests/dataRollback.test.ts`。测试初始化清除继承的便携程序数据目录，OS 盘符信息由测试替身提供，文件边界检查仍执行实际代码。

实机助手验证的父进程属于当前 Medium 桌面会话；尚未执行另一账户 UAC、管理员父进程或真实 Steam/游戏的端到端回归。自动测试验证了身份预检失败、启动失败与终止失败时的行为。

## 插件条目对应

| 类别 | Finding IDs |
| --- | --- |
| 房间加密 | `csf_94cbef0e57ce501ec5d0b773` |
| TOML | `csf_e260c87fc25fcfd616643367`、`csf_8d4730147d2519702573dd41`、`csf_1db08a29f84538cc95de5372` |
| 网络 Mod | `csf_cacf2a24193731b35ebfc9d9` |
| 网络恢复 | `csf_3ff65496d4371542e85d2a4e`、`csf_4e09c579f4fd614ee1f0a407`、`csf_c0e3bb6cd8a9091db4b25b2c` |
| ZIP | `csf_19ec37636ce349bb35866092`、`csf_6eb155c49f8e6209b9e77160` |
| Steam | `csf_859ddbb5902db4b3cc454f45` |
| ME3 | `csf_2f08a4b4f3f767638080c9f2` |

原扫描状态为 `canceled`；本次修复不修改插件扫描或条目的状态。此文件记录代码变更和验证证据，独立复核结论记录于扫描目录的 `artifacts/fix_report.md`。
