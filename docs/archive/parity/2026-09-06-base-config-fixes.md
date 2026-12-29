# 基础配置修复与验证

本批完成 CFG-03/07/08/09/10，基于 `62af04922f4eed254c93c9a52f6d1613c36d868b`。仍是 Windows x64 便携版。原 [41 项审计](2026-09-06-python-parity-audit.md) 和 electron-evidence.json 保留为修复前快照；当前结果见 [修复后探针](electron-after-base-config.json)。

交付后发现普通双击启动失败：本记录中的管理员启动测试漏掉了外层启动器权限问题。该包已由 [普通启动修正版](2026-09-06-portable-startup-fix.md) 替换，下文大小和哈希仅标识本批原产物。

## 行为变化

- 游戏路径仅接受实际存在的 nightreign.exe 普通文件和绝对路径；保存时去掉首尾空格。错误输入或文件替换失败保留原配置，页面显示主进程错误。
- OnlineFix 状态和修复检查共用 OnlineFix.ini、OnlineFix64.dll、dlllist.txt、winmm.dll 四文件规则，同名目录不算文件。状态查询返回实际缺失项且不触发解压。工具下载页整包检查仍包含其所需其他资源，不能与核心四文件混为一谈。
- 基础配置页增加“恢复 Steam DLL”按钮。先保留原 DLL 到 .bak，再通过同目录临时文件替换；缺原文件/替换源或写入失败返回失败。已有不同 .bak 时停止，已有相同备份可继续；重复恢复不覆盖原备份。
- 语言只接受 zh_CN/en_US；保存保留其他 JSON 字段，成功落盘后才切换界面。损坏/非对象配置不覆盖，写入失败显示错误并保留原字节。

DLL 备份冲突处理比 Python 更保守：Python 会删除旧 .bak，本实现不自动删除旧备份。文件替换保护覆盖普通 I/O 失败，不声称具有断电事务保证。

## 自动验证

- 回归用例初次有效执行：27 项中 25 项失败，覆盖原代码的校验、备份、持久化缺陷；2 项原本通过（缺替换源、已有相同备份）。先纠正测试中 fs-extra 模块导出模拟问题，再确认上述失败来自生产行为。
- 增加“状态返回实际缺失项且不解压”用例，观察到旧响应 onlineFixMissing=undefined 导致失败后实现该字段。
- `npm test`：3 个文件、34 个测试全部通过，其中 28 项是新增基础配置回归测试。真实临时文件系统，替换 Electron/进程边界；定点注入 rename 的 EACCES 验证原文件保护。
- `npm run build`：TypeScript、renderer、main、preload 构建通过。
- `npm run dist`：portable x64 生成成功。electron-builder 仅提示 package.json 未填写 author。
- 原审计探针重新运行：无效路径 success=false、空格规范化=true、核心文件完整判断正确、.bak 存在、语言文件存在且重载为 en_US。旧启动参数、预设、EasyTier、备份设置、current.me3 的兼容问题仍待后续领域修复。

## 实际便携程序验证

新包复制到独立目录 `D:/Codex/2026-09-05/kan/work/nmodm-portable-smoke/base-config-20260906`，使用管理员模式启动。通过本机 CDP 操作实际 renderer 和 preload，验证以下场景；完成后关闭测试程序。

1. 在基础配置页输入不存在的路径并点击保存：显示失败，未写入路径。
2. 输入首尾空格、中文和空格目录中的 nightreign.exe 夹具：页面保存成功，读取到规范路径。
3. 点击恢复 Steam DLL：成功；磁盘目标为 replacement-smoke，.bak 为 original-smoke。
4. 将测试目录中的语言配置置为损坏 JSON，通过杂项工具切换 English：页面显示失败，保持中文，原损坏字节未变。
5. 恢复测试配置后切换 English：侧栏切为英文，配置保留自定义字段 custom.keep=1。
6. 正常退出，等待原便携启动进程退出，再从同一个便携 exe 重新启动：getGamePath 返回之前的规范路径，getLanguage=en_US，实际侧栏显示 Home。

以上使用人工构造的 exe/DLL 文本夹具，仅测试文件管理；未启动游戏或 Steam，也未验证 DLL 的游戏内兼容性。CDP 脚本保存在会话目录 outputs/nmodm-base-config，不作为产品依赖发布。

## 交付

- 文件：`outputs/nmodm-base-config/Nmodm-1.0.0-x64-portable.exe`（相对会话目录）。
- 大小：65,423,291 字节。
- SHA-256：`042EA83D94891DE29F299250E4C94841EDA066B1895724F0F2212E0DB3D87620`。
- 不包含安装版；本次不合并或推送。后续继续按功能矩阵完成 Python 行为与旧数据兼容，不提前引入 me3-manager 新功能。
