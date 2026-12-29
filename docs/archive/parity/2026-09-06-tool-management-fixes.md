# 工具管理：检测、安装结果与下载恢复

## 本批修改

- ME3 需要非空普通文件 bin/me3.exe 和 bin/me3-launcher.exe；EasyTier 需要 easytier-core.exe 和 easytier-cli.exe。残缺安装不再显示遗留 version.json 的版本。
- OnlineFix 整包检测不再把同名目录当成有效文件。
- 三类工具包先在便携目录旁的独立临时目录解压、校验，再写入正式目录。残缺包不覆盖旧安装；推广文件中途失败时恢复已替换文件，恢复失败保留恢复目录并报告位置。
- EasyTier 支持带 easytier-* 外层目录，保留嵌套资源。更新时保留已有 gconfig.ini、easytier_config.json、mirrors.json、config.toml、mods-state.json。
- ME3 安装程序等待退出码和目标 bin 核心文件检查；非零退出、缺文件和超时不再报告成功。页面使用“安装已完成”文案。未修改安装路径及 /S、/D 参数，与 Python 对应入口保持一致。
- 下载请求初始化时即可取消；相同任务或目标不并发写同一个 .part。完成最终文件写入期间明确拒绝取消，避免取消后仍报告成功。
- 206 响应必须匹配本地续传偏移和最终长度；不同下载源/版本 URL 或无来源记录的旧 .part 从头重下。取消仍保留可用残片，同源重试可续传。
- 不完整下载清理覆盖 me3p、ESR、OnlineFix、me3p/tools 的闲置 .part 和来源记录，不删除完整包，也不删除当前活动下载。页面取消操作不提前解除正在执行的任务状态。

## 验证

- 初始工具测试 7 项中 6 项失败，复现错误检测、残缺更新覆盖和安装结果误报；修改后通过。
- 使用本机 HTTP 服务复现错误 Content-Range、立即取消失败、跨 URL 拼接旧残片，逐项修复。还验证正常续传、服务端忽略 Range、清理残片保留完整文件。
- 额外覆盖更新失败回滚、EasyTier 嵌套资源、OnlineFix 更新保留用户路径配置。
- 完整测试：50 项通过；其中本批新增 16 项。TypeScript 与 renderer/main/preload 构建通过。

## 验证边界

网络传输测试使用真实本机 HTTP 服务；解压/安装文件管理使用真实临时文件、人工 ZIP 包。版本接口和安装器进程边界使用测试替身，没有安装真实 ME3、EasyTier、OnlineFix 或运行库，也未启动游戏。不能将这批测试描述为全部工具在真实网络下已完成端到端验收。

当前取消接口覆盖实际传输阶段，版本查询/镜像连通性检测和文件解压仍等待完成；后续可把整条工具任务统一为可取消生命周期。ME3 完整安装的 PATH 刷新、实际上游资源变化、安装器长时间运行及真实游戏启动仍需 Windows 场景验收。

当前工作目录的 Git HEAD 不可解析，进入本批时所有原有文件已暂存。本批未重新初始化 Git、未重置暂存区、未创建提交或推送，保留原状态供恢复历史后处理。

## 便携交付

- `npm run dist` 通过，实际 manifest 校验：启动器与 Electron 均为 requireAdministrator。
- 会话文件：outputs/nmodm-tools/Nmodm-1.0.0-x64-portable.exe。
- 大小 65,424,705 字节；SHA-256：38EA2E90318CE96ADE4A975412D5E6A8CCA9FEE3445F3546B7CF7BE363760B15。
- 普通启动已发起，但当前 Windows consent 进程显示“用户账户控制(UAC)”，等待交互确认；本批尚不能报告主窗口冒烟验证通过。
