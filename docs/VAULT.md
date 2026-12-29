# Mod 版本库与原生安装

版本库按游戏和当前配置的 Mods 目录隔离。安装、切换、还原、卸载和重命名共用同一条 Rust 事务路径。新安装默认停用，旧版本更新保留既有的引用关系。

在工作区的「更多」菜单中打开「版本与备份」查看全部版本，也可以从「Mod 管理」详情进入单个安装目录的历史。「从方案移除」只清理当前方案中的配置和依赖。对整个安装目录执行「卸载」会把文件移到备份，需先停用当前方案中引用该目录的项目。还原文件不会自动勾选启用。

本地文件、文件夹、拖放、版本库和下载监控共用安装预览。单个 `regulation.bin` 也可命名后安装。界面列出文件数、体积、跳过的脚本、分支和识别出的 DLL 路径。改名或切换分支要重新预览，重新核对目标、引用和启用选项。勾选「记住」后，下次安装相同目标时可复用已保存的选择。

启用含 DLL 的新项目、替换已有 DLL 项目或更新被引用的 DLL 时，需要确认本轮预览的 DLL 清单。取消后不会提交。选择安装后启用时，宿主记录当前方案及修订号。文件提交后再次核对目录、文件签名、已确认的 DLL 和方案修订号，再单独写入启用项。若启用失败，会保留安装文件和原因，原方案不被这次启用覆盖。批量安装按项目分别确认。

## 宿主接入

`src-tauri/crates/vault` 是独立 crate `nmodm-vault`，没有 Node、Shell、外部解压程序或游戏进程依赖。发行包请带上 `NOTICES/rar-reader-LICENSE.txt` 与 `NOTICES/rar-reader-NOTICE.txt`，以及宿主使用的其他第三方许可。

```rust
pub fn dispatch(root: &Path, request: serde_json::Value)
    -> Result<serde_json::Value, String>

pub fn dispatch_with_progress(
    root: &Path,
    request: serde_json::Value,
    notify: &mut dyn FnMut(&str, &str, u64, u64) -> Result<(), String>,
) -> Result<serde_json::Value, String>
```

- `root` 是宿主解析的便携数据根目录。每个请求包含 `action` 和可信的 `gameId`，可附 `modsPath`、`defaultModsPath`、`profileFile`（只传文件名）、`nexusDomain`。只允许内置游戏或 `custom-<uuid>`。路径需在本机，拒绝网络、设备路径和重解析点。调用方必须校验自定义目录归属及主配置，禁止网页透传这些参数。
- 文件选择、拖放、下载目录、Nexus 来源和用户确认均由宿主管理。只接收宿主批准的绝对文件路径。`group` 每个成员都要批准，`group[0]` 必须等于 `source`。不要把 `extract`、`path` 或通用文件操作直接暴露给渲染进程。
- 宿主需串行化同一游戏的写入，游戏运行期间禁用改动。清单读取、切换当前配置、启动游戏前，对默认目录及当前配置的独立 Mods 目录分别执行 `recover`。非黑夜君临游戏若有默认状态，在改动前用宿主的 `inventory::read_state` 校验默认 TOML 与状态的一致性，保护手工编辑。版本库内部另有按目录的操作锁。
- 进度参数依次为阶段、当前条目、已处理量、总量。阶段有 `inspect`、`copy`、`extract`、`commit`。检查阶段可能以条目计数且总量未知，写入阶段以字节计数。回调返回 `Err("Cancelled / 已取消")` 即可取消。进入 `commit` 前最后检查一次。移动目录和更新引用期间禁止打断。后台任务执行这些同步函数，避免阻塞界面线程。
- `src/shared/vault.ts` 列出版本管理面板的请求。原生安装由 `game:job` 创建审核任务，宿主保留来源和路径。渲染端只能提交本轮操作需要的名称、版本、分支、合并和记忆选项，以及修订号和本轮授权。重新预览后旧的确认失效。下表是版本库内部接口，不能直接作为网页参数转发。

| action | 业务参数 | 返回与约束 |
| --- | --- | --- |
| `recover` | 无 | `{ recovered: string[] }`。发现未完成事务时恢复原版本。其他入口也会先尝试恢复。 |
| `list` | 无 | `{ installed, backups, rules, revision, recovered }`。保留旧清单的 `name/kind/nexus`、`id/name/date`，补充版本标签、来源文件名、选项和签名。时间单位为毫秒。 |
| `inspect` | `source`，可选 `name, variant, group, nexus, version` | 返回 `VaultPreview`，包含目标、是否替换、文件数、字节数、DLL、可合并配置、引用、选项、记忆规则和预览修订号。`profile` 非空时交给配置导入。 |
| `install` | 同 `inspect`，并传 `revision, name, variant`，可选 `merge, remember, version` | 返回预览字段及实际合并文件数 `merged`。需与最后一次预览一致，多个选项时必须显式传选中的 `variant`。 |
| `impact` | `name` | 获取影响的方案、预设、当前启用状态和引用修订号。切换、还原或卸载前先展示影响，提交时携带 `impactRevision`，拒绝引用已变更的操作。 |
| `switch` 或 `restore` | `name, id, revision` | 取历史版本作为当前版本，已有版本保留为新备份。`id` 为本目录清单中的备份 UUID。 |
| `remove` | `name, revision` | 移到历史记录。当前配置中仍启用的 Mod 或 DLL 需先禁用。 |
| `forget` | `name, revision` | 只删除该 Mod 的记忆规则。详情弹窗保留在当前版本。 |
| `rename` | `name, nextName, revision` | 返回 `{ name, updated }`。更新活动目录、同名历史版本、规则、配置、预设和外部索引。 |
| `files` | `name` | `{ files: [{ name, size, config }], truncated }`，最多返回 5,000 个文件。 |
| `config`、`config-save` | `name` 为带 Mod 名的相对路径，保存另传 `version, content` | 读取返回 `{ content, version }`，保存返回新 `version`，保留原 BOM、CRLF 和上一份 `.nmodm.bak`，拒绝并发改写与无效 JSON/TOML。 |
| `path` | `name, folder` | 只允许在受控目录内定位已有文件或目录，由宿主负责系统展示。 |
| `extract` | `source, destination` | 仅限全新的 `Games/<gameId>/.profile-import-<小写 UUID>`，返回 `{ files: string[] }`。保留目录结构，供独立配置包导入使用。 |

`install` 的 `revision` 来自对应 `inspect`。修改名称或包内选项后必须重新预览。其他修改使用最新 `list.revision`。`config-save` 单独使用 `config.version`。文件时间与大小、目录项、包索引元数据等用于检测预览过期，不能据此认定资源可信。ZIP 解压时另校验 CRC 和实际输出长度。

`remember: true` 记录同名目标的包内选项和合并偏好。`false` 清除此规则。省略时保留原规则，兼容普通安装入口。匹配规则时 `remembered` 为真。原选项消失时 `drift` 为真，界面应提示重新选择。仅去除共同发行目录前缀，不猜测新版中改名的选项。合并仅考虑同名 UTF-8 配置的兼容键，单文件上限 2 MiB，总读取预算 16 MiB。未解析的配置保留新版默认内容，完整旧配置随历史版本保留。

## 方案分享与快捷方式

- 宿主由 `library::action` 调用 `sharing::action`。`profile-import` 接收已获授权的拖放路径，或由系统文件框选择。压缩包交给 `nmodm_vault::stage_profile(root, context, source, notify)`，返回 `ProfileStage`。读取 `path()` 和 `files()` 准备导入计划，取消或失败时自动清理本次私有暂存。用户确认后将包内 `mods` 移入 `Games/<gameId>/profile-mods/<uuid>`。单独导入和合并均创建新方案，保持原方案活动。社区配置只允许新建离线方案，所有条目禁用，跳过安装脚本。
- `profile-pack` 支持 v1 和 v2 的 ZIP 导出，展示跳过的外部或缺失条目。导出前需自行检查配置中的隐私内容和资源再分发许可。两代程序的互读与回退样本见[差分测试](PROFILE-PARITY.md)。
- `accounts` 和 `discover` 从宿主读取可选目标。`shortcut` 写入所选 Steam 账号的 `shortcuts.vdf`，修改前创建备份，操作前需退出 Steam。`desktop-shortcut` 写入 Windows 快捷方式。程序路径与工作目录取自宿主，参数固定为 `--game <gameId> --profile <profileId> --launch`，启动由宿主再次确认。

## 持久化与恢复

- 默认目录沿用 `Games/<gameId>/mod-backups/<uuid>/<Mod>`。黑夜君临游戏既有 `Mods`、`me3p` 及 `Mods/list` 布局保留。独立 Mods 根使用 `<Mods>/.nmodm/mod-backups`，让版本交换停留在同一卷。旧版目录没有 `.nmodm-version.json` 也能识别。
- 每个版本的 `.nmodm-version.json` 只记录来源文件名、标签和所选选项。`.nmodm-nexus.json` 由宿主校验后的来源或文件名推断生成。忽略压缩包自带的内部管理文件。
- `mod-vault/rules.json` 存储规则。先在临时目录解包和校验，再把完整候选版本移入独立备份。事务写入 `mod-vault/pending.json` 后才会移动活动版本。文件引用和规则与版本目录共同提交。新旧 DLL 能明确一一对应时同步引用和依赖。多重歧义或缺失必需内容时停止。
- 在移动前终止，原 Mod 保持不变。超过或等于 1,024 个条目的私有暂存目录通常由后台线程清理，最多同时处理两个任务。正常退出时宿主调用 `nmodm_vault::finish_cleanup()` 等待清理完成。强行终止时可能留下 `.install-*`、`.vault-extract-*`、`.profile-import-*` 暂存目录或完整候选备份。重启不按前缀猜测和删除残留。事务记录仍在时核验所有目录签名和配置内容，再反序恢复。记录损坏、第三方改动、目录冲突时保留原件和记录，暂停操作，需人工核对。
- 运行时不读取或运行包内安装脚本。工具不会检测恶意 DLL。所有新文件请按来源自行判断可信度。

## 支持范围与实测

ZIP 支持 Store、Deflate 和标准单卷 ZIP64，文件名要求 UTF-8。支持常见 7z 和 RAR4/5 单卷格式，拒绝加密、分卷、链接及特殊设备。RAR4 持续固实流、RAR7 新压缩方式等不受支持。本地安装时跳过所选 Mod 根目录的 Windows 启动脚本（.bat、.cmd、.ps1），确认框显示跳过数量，子目录内的游戏脚本保留。限制包括本地压缩包 16 GiB、单文件 8 GiB、展开总计 32 GiB、60,000 个条目、32 层目录、ZIP 目录与路径元数据各 24 MiB、7z/RAR 解码器内存参数 256 MiB、写入阶段 30 分钟。超过 16 MiB 的异常高压缩比另有限制。解码器参数并非进程总内存承诺，取消响应也受当前磁盘操作和解码步骤影响。

```powershell
cargo test --manifest-path src-tauri/crates/vault/Cargo.toml --all-targets
cargo clippy --manifest-path src-tauri/crates/vault/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml -p nmodm-vault --test archives -- --ignored --nocapture --test-threads=1
cargo test --locked --manifest-path src-tauri/crates/sharing/Cargo.toml --all-targets
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib tests::library_checks
npm.cmd test -- tests/vaultView.test.ts
```

- 2026-12-29 在 Windows 临时目录用 Store 条目实测。8.5 GiB 的 ZIP64 归档为 9,128,286,050 字节，部署 10,003 个文件、9,126,845,508 字节，安装耗时 62.42 秒。测试逐块核对两个大文件。另一次在写入 128 MiB 后取消，5.48 毫秒返回。1 GiB 样本部署 10,002 个文件，耗时 37.96 秒。Deflate 由功能测试覆盖。
- 写入第 10,000 个小文件时取消，3.93 毫秒返回，后台在 9.93 秒内清理完毕。已确认原版内容和备份不受影响。结果只代表该测试机和样本。
- 测试通过独立子进程在写日志、移动旧版、移入新版、写状态、写规则五个位置强行退出，验证二次启动恢复和人工改动保护。另测真实 Windows 目录联接、ZIP 路径越界、链接、重复目标、异常压缩比、损坏 CRC、加密标志、分卷元数据，以及 7z、RAR4/5 压缩样本。所有样本均由测试生成，没有操作用户资料或启动游戏。
- 前端独立测试覆盖双语初始渲染、历史版本与规则检索、强制重新预览和规则选择。它不代替桌面界面的实际点击测试。
- 宿主联调在临时目录调用实际 `Runtime.handle`，覆盖拖放授权、`game:job` 进度和确认、过期答复、中途取消、变体变化和配置合并、`game:vault` 版本恢复与删除、黑夜君临旧版入口和方案 ZIP 导入。快捷方式测试使用隔离的 Steam 账号目录与临时 `.lnk` 文件，未打开 Steam 或启动游戏。

### Windows 真实整合包回归

`scripts/smoke-native-local.cjs` 通过系统选择器安装单根目录的艾尔登法环 Mod。先构建原生发行版，再设置 `NMODM_TEST_MOD_FOLDER` 指向作为比对基准的原始目录，执行 `node scripts/smoke-native.cjs --release --local-install`。出现系统选择器时选取该目录。仅在自建临时工作区中写入和启用，不配置游戏路径，也不执行游戏、启动脚本或 Mod DLL。

- 基准目录可包含一层 `mod` 或 `mods` 外壳。根目录 Windows 启动脚本不参与部署。测试核对游戏资源和常规插件的相对路径、每个文件的 SHA-256、方案引用和进程重启后的状态。该用例针对单一资源包及其插件，不适用于需要选择可选版本、包含独立加载器或多个子包的分发目录。
- `NMODM_TEST_MOD_ARCHIVE` 可指向与目录同名同内容的 ZIP 或 7z。选择该压缩包，校验标准仍为原始目录。大于 1 GiB 的样本可加 `--cancel-install` 检查中途取消和清理。
- `--watch-install` 配合压缩包使用。测试会把归档复制到临时下载目录，创建一条离线模拟的 Nexus 跟踪记录，在下载监控中点安装，并核对来源。取消时保留记录，安装成功后清除。此模式多占用一份归档的磁盘空间，无需账户或网络。
- `NMODM_TEST_MOD_REPLACEMENT` 可指向另一种编码的同内容归档。第二次在系统窗口选取该文件，测试会在临时安装副本写入标记，核对替换、自动备份与版本切换后标记消失再恢复，分别校验各版内容。请为两份部署和归档留出磁盘空间。
- 实盘样本含 4,091 个文件，原始大小 9,003,801,130 字节。原目录、9,004,544,222 字节的 ZIP64 与 8,378,465,856 字节的固实 7z 均部署了 4,089 个文件，跳过外层两个批处理文件。核对了 1 个资源包和 6 条 DLL 引用。`cutscene`、`other` 属于同一资源包，不能重复加入加载顺序。测试未验证游戏内兼容性。
