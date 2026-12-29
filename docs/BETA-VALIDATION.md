# Nmodm 2.0.0-beta.3 验收记录

2026-12-28，Windows x64，系统构建 26300，WebView2 159，Windows 缩放 150%。构建工具为 Node.js 26.15.1、npm 12.2.3 和 Rust MSVC 1.101.0。本轮使用隔离目录与模拟游戏文件。

**可以小范围试用管理器。** 本包未签名，未公开发布。真实游戏内加载、真实存档、线上授权和双机联机仍需独立验收。建议先按[试用指南](BETA-TESTING.md)用纯文本样本验证导入、回退和冲突。[原生版对照表](NATIVE-PARITY.md)列出功能范围和已知限制。[上一版验收记录](BETA-VALIDATION-2.0.0-beta.2.md)单独保留。

## 艾尔登法环安装专项复测

本地候选包沿用 beta.3 版本号。此次 ZIP 共 16,472,334 字节，SHA-256 为 `40e36b0a53d3b85d2f8dafe377a560c51cbca862db8b6fb39b9c8dc71c3e8a52`。实盘测试在隔离的便携目录中进行。游戏和存档目录不作为部署目标。

- 实测皮肤资源、Journey HUD、9.00 GB 的法魂原始目录和用相同文件创建的 ZIP64 与固实 7z。确认、取消、更新替换、备份、回退与重启复查见[安装与版本库](VAULT.md)。
- 新工作区默认选择艾尔登法环，已有排序和上次选择优先。五款游戏的 Steam 目录与程序逐一匹配，错放的占位文件不会被选中。
- 本地模拟 Nexus 记录，核对大小不符时拦截、取消时保留待处理记录、确认安装后写入来源。标准和 Premium 账户均使用模拟数据，未登录真实服务。
- 完整回归通过 714 项前端及共享测试、352 项常规 Rust 测试、2,657 项跨语言比对及 15 项打包测试。另已执行默认跳过的两个实盘压力用例。WebView2 回归覆盖 33 项布局测量、工作区、管理操作及重载竞争。

以下为较早构建的归档记录。其文件大小、校验值和测试数仅对应当时的包。

## 发行文件

| 项目 | 结果 |
| --- | --- |
| 主包 | `Nmodm-2.0.0-beta.3-windows-x64.zip`，16,437,105 字节，15.68 MiB |
| 解压后 | 38,421,028 字节，36.64 MiB。主程序 19,125,760 字节，18.24 MiB。首次使用后另有缓存与个人数据 |
| ZIP SHA-256 | `7c30aca1183cfe382704f7490e2ea5394e313bdf0f70042bb75b66404567432b` |
| 主程序 SHA-256 | `17feb12231378dcee1d63f745a14fa87a34f6e0ecf1a5269598cf7456cf153c1` |
| 包内 14 个文件 | 主程序 1 个，ME3 0.14.0 与 YAFSML 0.11.0 运行文件和许可 9 个，双语说明与第三方许可 4 个 |
| 独立构建 | 另将 Git 暂存源码导出到空目录，使用 `npm ci --offline --ignore-scripts` 和单独验证过的 9 个引擎文件，从空 Cargo 目标目录构建。两份主包、校验文件和试用目录里的 6 个文件逐一比对，SHA-256 均相同 |

[校验器](../scripts/verify-native.cjs)同时检查 ZIP 文件清单、本地头与中央目录、解压后内容、PE 版本与权限声明。SHA-256 用于核对副本一致性，不能代替发行者签名。发行目录与旧版分开，未覆盖旧包。

## 回归测试

| 测试 | 本轮结果 |
| --- | --- |
| 完整检查 | `npm.cmd run test:all` 通过。TypeScript 类型检查、52 个 Vitest 文件共 705 项、Rust 工作区默认 335 项、打包 15 项均通过。另行运行全部 3 项默认跳过的测试，分别是跨语言样本和两项磁盘压力测试 |
| 编译与依赖 | Cargo 格式检查与整个工作区所有目标的 Clippy 零警告检查通过。内置加载器二进制与许可证按项目固定值校验通过 |
| [跨语言比对](PROFILE-PARITY.md) | 五款游戏、81 个配置样例、45 组顺序样例，共 2,657 个比较点，未发现预期外差异。检查 21 个旧配置快照条目并复制到第二个测试目录，用旧代码读回 |
| 真实旧程序往返 | 本机保留的 1.3.0-beta.2 Electron 建档，解压后的 2.0.0-beta.3 编辑，再由旧程序读回。三个独立进程均正常退出。覆盖黑夜君临的 2 个方案、3 个 Mod 和 10 个文件，保留原始目录 |
| [启动与进程](../src-tauri/src/launch_tests.rs) | 五款内置游戏和双引擎以无加载能力的参数记录器核对工作目录、参数、日志和退出状态。用模拟进程快照检查游戏已在运行、加载器先退出、备份或更新期间重新启动等情况 |
| [存档](../src-tauri/crates/saves/README.md) | 7 项单元测试和 39 项集成测试。核对变更目标、同内容替换、同名归档、文件锁、轮替、保留原件和失败回滚。没有读取个人存档或写入真实游戏目录 |
| [版本库](VAULT.md) | 1,076,150,662 字节的 ZIP 展开 10,002 项，两轮安装分别用时 24.53 秒和 33.09 秒。另两轮在 10,001 个文件中的第 10,000 个取消，分别在 1.84 和 2.14 毫秒返回，后台清理分别耗时约 1.39 秒和 1.68 秒。均为此机独立临时目录的单次观测 |
| 桌面兼容性 | 开发版 WebView2 流程通过。旧 Electron 兼容构建的 9 组界面操作通过。两套流程均使用独立数据 |

## 从实际 ZIP 启动后的操作

- 先核对 ZIP，再将验证过的 14 个文件写到临时中文路径。检查 13 个页面和 4 个诊断面板、5 款游戏切换、引擎选择、启动确认取消、配置与外置路径、冲突、版本回退、二分排障、备份恢复、日志以及进程重启。
- 在独立的 Windows 进程中运行 6 个只等待退出的测试程序，其中一个无关，两个同名。中英文环境检查都只列出四个不同的相关名称，这些进程退出后再查，结果已清空。没有运行真实游戏、加载器或 EasyTier。
- 另将仓库里的[测试程序](../src-tauri/fixtures/engine_probe.rs)编译到临时目录，命名为 `nightreign.exe`。实测 Windows 进程检查能拦下 Nighter 设置重置、设置保存和存档恢复请求。配置原始字节未变，测试程序自行退出后可正常编辑。恢复请求使用不存在的示例包和无效确认值，断言必须先得到“游戏仍在运行”，没有对真实存档执行恢复。
- 在中英文界面核对启动参数、Nighter、手柄说明、战绩搜索框、运行库标记和网络设置按钮。领主列表接受中英文逗号，非法编号不能提交，取消保留原文，保存与重启保留顺序和重复项。检查主配置损坏和仅镜像损坏两种修复，核对原件路径和备份字节。
- 在 1040×640 和应用缩放 125% 叠加的 832×512 有效区域检查布局。设计流程共 15 次布局测量，覆盖键盘焦点、草稿拦截、窄窗、亮图文字对比度和减少动态效果。运行日志读取与 16 次连续刷新重叠，核对新窗口状态和输入取消。
- 操作真实 Windows 文件选择框，先取消，再选择临时中文文件名 PNG。验证 930×300 封面、JPEG 副本、重启与恢复默认。原 PNG 保留。
- 操作真实 Windows 拖放，先取消一次，再各拖入一份纯文本示例包。确认新安装项默认停用，启用后报告一处冲突。键盘重排更改生效文件，重启后启用状态、顺序、冲突结果和两份原 ZIP 保持一致。
- 开启在线封面后核对五款游戏的 1920×620 Steam 图片和缩略图。关闭在线封面后五款均能从缓存加载。用测试目录验证自定义图优先于本地 Steam 图，重置后恢复本地图。白色背景下宽窄窗口的最低文字对比分别为 5.65∶1 和 5.03∶1。
- 从新解压的包运行三轮 [1,000 项 Mod 列表测试](PERFORMANCE.md)。100 项首屏中位数为 577 毫秒。验证筛选、末页、键盘焦点、显示全部，以及指向第 1,000 项的规则保存。

## 本轮发现并修复的回归

1. 旧默认配置与运行时 TOML 不一致时，预览和实际加载可能指向不同资源。现在依据生效配置合并停用项、备注和规则，写回前保存外部改动的原件。连续保存也会保留旧 JSON 字段顺序，避免无实际改动时产生新版本号。
2. 游戏或方案切走再切回时，旧启动确认仍可能生效。切换和刷新现在撤销旧确认，旧回复也不能消费新的确认。
3. 仅依赖加载器退出状态会漏掉仍在运行的游戏。还原目录切换、启动和部分原地更新增加进程复核。宿主不会根据窗口或可执行文件名批量结束进程。
4. 备份目标被同名替换或原文件在确认后改变时，旧批准不能继续用于还原。配置修复支持先保留原件，再按损坏范围处理。

## 尚未覆盖的实际环境

- 五款游戏在真实安装目录进入菜单、验证 Mod 生效、真实存档恢复和手柄硬件，仍需有相应游戏和备份的测试环境。
- Nexus 连接、SSO、权限下载、战绩站和无缝更新的响应、错误与取消使用测试数据。没有登录真实账号，没有修改真实 Steam 快捷方式，没有将测试凭据写入发布包。
- 对安装程序的验证、取消和提交使用隔离文件及替代执行器。真实安装、提权、写入机器网络参数、驱动、双机 EasyTier 和联机体验未测试。网络设置只在模拟数据中验证备份与回滚。
- 不提供旧版授权绕过、平台文件替换和存档身份转换。数字签名和对外发布另行安排。不能据此推断已通过硬件断电或全部第三方 Mod 的兼容性测试。

## 复测

在仓库根目录使用 PowerShell。`test:all` 会重建发行程序。`dist` 要求使用没有同名输出的构建目录。已有包可以直接从验证步骤开始。

~~~powershell
npm.cmd run check:engines
cargo fmt --manifest-path src-tauri/Cargo.toml --all --check
cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets --locked -- -D warnings
npm.cmd run test:all
npm.cmd run test:dev
npm.cmd run test:legacy
cargo test --manifest-path src-tauri/Cargo.toml --locked -p nmodm-vault --test archives many_files_late_cancellation -- --ignored --nocapture
cargo test --manifest-path src-tauri/Cargo.toml --release --locked -p nmodm-vault --test archives large_zip_real_disk_stress -- --ignored --nocapture
npm.cmd run dist
npm.cmd run verify:portable
node scripts/stage-beta.cjs
node scripts/stage-beta.cjs --check
npm.cmd run test:portable
node scripts/smoke-native.cjs --release --zip --parity
# 下面的检查需要 Rust 编译器，运行前请退出黑夜君临
node scripts/smoke-native.cjs --release --zip --parity --process-guard
node scripts/smoke-native.cjs --release --zip --design
node scripts/smoke-native.cjs --release --zip --reload-race
node scripts/smoke-native.cjs --release --zip --design --large-list
# 以下两项会访问 Steam 公共图片服务
node scripts/smoke-native.cjs --release --zip --covers
node scripts/smoke-native.cjs --release --zip --design --covers
~~~

`test:versions` 另需保留旧版 `release/win-unpacked/resources/app.asar`，并将 `NMODM_TEST_PACKAGE` 临时指向解压后的原生目录。`--zip` 测试不使用此变量。交互复测可在 `node scripts/smoke-native.cjs --release --zip` 后添加 `--picker` 或 `--drop`，前者只选择脚本给出的示例图，后者只向临时管理器窗口拖动三次示例。
