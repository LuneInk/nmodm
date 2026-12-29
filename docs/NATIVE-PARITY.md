# 2.0.0 与 Electron 1.3.0-beta.2 的功能对照

这份对照以迁移前留存的 1.3.0-beta.2 源码为基准。主程序使用 React 和 Rust，发行包不依赖旧版 Electron。先看[本轮验收记录](BETA-VALIDATION.md)了解哪些操作做了实测，哪些使用了模拟数据。

## 旧版入口如何核对

[固定清单](../tests/fixtures/desktop-parity.json)记录旧版的 100 个请求、4 个窗口指令、6 个事件，另列 36 个按游戏调用的入口，以及其中 40 个资源库操作和 20 个管理器操作。分层清单有重叠，不能相加当成功能数量。新版另有启动和取消 ME3 安装程序、修复备份设置三个桥接方法。

[接口测试](../tests/nativeParityContract.test.ts)实际调用共享桥接方法、检查参数和监听器注销，并检查 Rust 代码里是否存在对应分发项。旧版向界面开放的 100 个请求中有 14 个不接入 Rust，另有一个返回明确的不可用响应。剩余请求可能带有确认、版本检查或服务条件。清单用于发现遗漏，行为由下表中的测试另行核对。

再从[旧主进程](../src/main/ipcHandlers.ts)反查，直接注册了 104 个请求。其中 100 个与上述清单相同，另外 4 个旧版没有开放给界面。原生版把 `system:get-running-processes` 接入「设置 → 引擎与组件 → 高级维护 → 检查运行环境」。另外三个专用于旧版平台操作的请求（`config:ensure-onlinefix`、`dll:unload-steamclient`、`dll:restart-steam`）不提供，由[拒绝测试](../src-tauri/src/parity_tools_tests.rs)覆盖。

| 旧主进程的 104 个请求 | 原生版处理方式 |
| --- | --- |
| 86 个有对应入口或替代流程 | 包含增加确认的操作和受限替代。例如旧进程清理改为只停止本次受管理的加载器，VC++ 修复改为打开官方页面。 |
| 17 个未接入 | 旧界面的 14 个和仅后台的 3 个，涉及特殊联机组件、平台文件替换或 Steam 操作。 |
| 1 个明确禁用 | 存档身份转换调用返回不可用，不读取也不改写存档。 |

这个统计说明旧请求的去向。是否可用、是否做过真实环境验证，还要看以下工作流和[验收边界](BETA-VALIDATION.md)。

## 从旧版带过来的工作流

| 操作 | 原生版行为 | 验证入口 |
| --- | --- | --- |
| 游戏和 Mod | 五款内置游戏按游戏及当前方案定位目录。资源冲突、依赖和默认方案按实际加载配置核对。切换游戏、切换方案或刷新时撤销旧的文件选择与启动确认。 | [宿主](../src-tauri/src/host.rs) · [迁移测试](PROFILE-PARITY.md) |
| 黑夜君临默认配置 | 以 `me3p/config.toml` 的生效项为准，从 `me3p/mods-state.json` 补回停用项、备注与指向停用项的规则。主文件缺失时可结合 JSON 与 `Mods/current.me3` 在内存恢复，保留自定义存档名。两份备用文件同时存在时不会仅凭旧镜像启用在线模式。 | [三份配置测试](../src-tauri/src/night_mirrors_tests.rs) |
| 保存与回退 | 扫描发现配置分歧时提示核对。用户保存前，外部修改过、将被覆盖的旧文件原文会留在 `.nmodm/nightreign-originals/<摘要>/`。仅查看、预览不会主动同步三份配置。 | [合并与原件保存](../src-tauri/src/night_inventory.rs) · [事务](../src-tauri/src/storage.rs) |
| 预设和启动 | 旧 JSON 预设使用它自己的默认方案。与同名 .me3 冲突的操作会受到限制。兼容启动也要预检、明确确认、启动前备份和复核。普通预设启动不覆盖当前组合。参数编辑会检查新版配置和两份旧配置的内容版本。 | [预设测试](../src-tauri/src/presets_compat_tests.rs) · [启动测试](../src-tauri/src/launch_tests.rs) |
| 进程和日志 | 手动检查只列出五款游戏和已知工具的进程名，不返回进程号、目录或其他程序。控制台只允许停止本次由管理器持有的加载器，需原生确认。加载器退出后游戏可能仍在运行。再次启动、还原存档和部分原地写入前会另行只读检查游戏进程。无法确认时中止操作。 | [子进程测试](../src-tauri/src/log_stop_tests.rs) · [进程测试](../src-tauri/src/game_process_tests.rs) |
| Nighter 和无缝 Mod 参数 | 只编辑当前黑夜君临方案内已安装的 Mod。支持深夜模式、等级 1 至 5、领主编号列表及无缝难度参数。读写时核对来源和修订，保留已有的未知字段。重置难度保留已有领主列表。 | [设置测试](../src-tauri/src/parity_tools_tests.rs) · [窗口测试](../scripts/smoke-native-parity.cjs) |
| 本地存档 | 手动与启动前备份、轮替、旧包列表、恢复和删除。恢复前核对压缩包、目标目录、存档内容及文件身份，切换前再查游戏进程。修复配置前保留原件，主配置正常而镜像损坏时只重建镜像。 | [存档模块](../src-tauri/crates/saves/README.md) |
| 战绩和手柄 | 可选择本地数字命名的存档目录填入 Steam ID。只有用户提交检索才将检索内容交给第三方战绩站。无可用时长时显示空值。两个旧手柄入口都打开包内说明图。 | [响应测试](../src-tauri/src/records.rs) · [本地目录](../src-tauri/src/system_info.rs) |
| 工具与运行库 | 探测 ME3 来源和 VC++、DirectX、.NET 注册标记。标记仅供判断环境，不能证明组件完整。可打开官方运行库页面、系统应用管理或已验证的安装包目录。执行 ME3 安装程序还需单独确认并再次验包。 | [工具说明](TOOLS.md) · [安装程序](../src-tauri/crates/tools/src/installer.rs) |
| 社区和 Nexus | 公共方案、手动浏览器下载、授权直下、更新检查和任务取消。启用自动检查后会检查可见游戏的当前目录。退出账号、切换方案或页面刷新会中止过期结果的写入。 | [自动检查](../src-tauri/src/startup_updates_tests.rs) · [社区模块](../src-tauri/crates/community/src/lib.rs) |
| 无缝 Mod 更新 | 仅在有授权的情况下检查固定服务，按当前方案、目标目录和版本确认。安装前重新核对来源、配置和进程，使用版本库留存旧版，不自动启用 Mod。 | [离线更新与回滚测试](../src-tauri/src/seamless_tests.rs) |
| 局域网和系统设置 | EasyTier 房间和 Windows 参数独立。检查只读。调整或恢复需先退出游戏并断开房间，另行确认原生对话框。 | [房间说明](../src-tauri/crates/rooms/README.md) · [网络设置测试](../src-tauri/src/network_tests.rs) |

## 有条件的功能和保留范围

- **账号**。旧的 `nexus.account` 留在原处。个人 API 密钥可只供本次会话使用。选择记住账号时使用当前 Windows 用户的 DPAPI。浏览器授权需要为本应用注册的 `NMODM_NEXUS_APPLICATION`。没有标识时仍可使用个人密钥。
- **专用服务**。无缝 Mod 更新需要服务方授权的 `NMODM_SEAMLESS_TOKEN`。构建不会内置这两项设置。服务不可用或授权缺失时不安装。测试使用模拟响应，不保证外部服务持续可用。
- **网络设置**。调整涉及网卡的 `TcpAckFrequency`、`TCPNoDelay` 和多媒体调度的 `NetworkThrottlingIndex`、`SystemResponsiveness`、`GPU Priority`、`Priority`。会影响其他应用，效果取决于实际网络。新备份 `network-optimization-state.json` 由 DPAPI 保护。恢复会跳过用户后来改过的值和已不存在的网卡。1.x 旧备份只接受能够验证的字段，保留需人工处理的部分。不自动提权、安装驱动或改全局 TCP 参数。
- **启动边界**。黑夜君临快捷参数可选 `--no-boot-boost`、`--show-logos` 和 `-d`。保留正版游戏、正常加载器与受邀房间流程。14 个旧接口涉及旧版 ESL 部署与运行、OnlineFix 或平台文件替换。原生版不提供这些操作，也不开放绕过验证的开关。`misc:convert-save` 不读取或改写存档，不迁移账号身份转换。
- **迁移前先备份**。先退出旧版并使用完整副本，复核其中的外置目录。设置信息和恢复副本可能含本地路径，不要把整个便携目录作为反馈发送。保留 `.nmodm`、`CDBAK` 和 Mod 版本库直到确认可以回退。
