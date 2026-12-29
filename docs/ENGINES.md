# 双引擎与便携资料

Nmodm 2 的 Windows x64 便携包包含 [ME3 0.14.0](https://github.com/garyttierney/me3/releases/tag/v0.14.0) 与 [YAFSML 0.11.0](https://github.com/soarqin/YAFSML/releases/tag/v0.11.0)。新用户无需单独安装加载器。准备工具与 Steam 游戏授权彼此独立。切换引擎或玩法前请先备份存档，并在游戏中确认离线模式。YAFSML 不沿用 ME3 官方联机偏好，黑暗之魂 3 在该引擎中仍属实验支持。

## 选择加载方式

点工作区底栏的引擎名称查看当前方案的选择。「游戏选项 → 管理引擎」直达「设置 → 引擎与组件」，可配置 ME3 默认来源、选择便携版本、查看内置 YAFSML 和维护现有组件。「设置 → 更新管理」统一检查应用和 ME3 的公开版本。当前游戏的 `me3.toml` 和启动开关可在「游戏选项」直接修改。

「游戏选项」显示当前启动方式实际使用的游戏程序。在这里或「游戏管理」中为当前游戏手选程序，确认后会一起保存路径和「指定游戏程序」启动方式。取消或写入失败会保留之前的设置。切回 Steam 后仍保留手选路径供以后使用。

启动时控制台跟踪加载器的状态。管理器记录引擎名称和参数数量，加载器与 Mod 的原始输出可能包含个人信息。向他人反馈时可以「遮盖并复制」，再检查文字和截图是否仍有账号、路径或凭据。清空视图只改变阅读位置。

| 工作区选项 | 生效方式 |
|---|---|
| 跟随全局 ME3 | 使用全局设置指向的 ME3。显式指定的来源失效时会提示修复，也可手动切换至内置 ME3 |
| 内置 ME3 | 固定使用随程序提供的版本，保留原始 TOML 与高级参数。全局来源的变化不会改变此方案 |
| 内置 YAFSML | 从 v1 方案生成自有的运行配置，或读取绑定的整合包 |
| 本机引擎 | 通过系统文件选择器指定可信的 me3.exe 或 YAFSML.exe。首次选择记录执行文件及配套文件的 SHA-256，文件改变后须重新选择 |

仅从信任的来源选取本机程序。哈希可以发现选择后发生的变更，无法鉴别首次选取的第三方程序是否安全。切换现有方案时，原有方案文件、DLL 和存档保持原样。游戏及配置方案的偏好保存在 `Games/<gameId>/engine-options.json`。使用旧版工具打开同一目录时，请不要与新版同时运行。

### 艾尔登法环的内存补丁和独立存档

新生成的《艾尔登法环》方案默认关闭内存补丁。旧方案保留原值，复制时沿用原设置，也可以在副本中显式关闭。预检依据实际引擎和最终启动参数显示状态。无法确定时会提示未确认。开启补丁时的退出异常提醒只用于排查，不能据此判定崩溃原因。

共用存档提醒可直接复制并切换到新方案。选中「使用独立存档名」后，管理器只在新方案中写入随机文件名，游戏首次使用时可能需要新建角色。已有存档不会被读取、复制或改写。

## 绑定外部整合包

系统文件选择器支持 YAFSML INI、Mod Engine 2 TOML 和资源 ZIP。绑定后使用内置 YAFSML，原先指定了本机 YAFSML 的方案仍使用该程序。工作区只读展示外部包的资源、DLL 和存档映射。遇到无效配置会明确提示无法读取。解绑后恢复原方案及其引擎偏好，本机程序仍需通过原有校验。加载 DLL 会运行外部程序，请先核实来源。

- 当原包的配置与原加载器放在同一目录时，保留包的目录结构。导入时以所选配置所在目录解析相对路径，将结果作为绝对路径写入本机运行副本。YAFSML 本身会以加载器 DLL 目录解析相对路径。[上游说明](https://github.com/soarqin/YAFSML/blob/v0.11.0/README.zhCN.md)
- ZIP 直接挂载根目录，仅提供资源。若资源实际在内部子目录，可以在 INI 的 `[mod]` 段使用 `base=pack.zip:mod`。支持 Stored 与 Deflate、普通 ZIP 与 ZIP64。归档文件最多 32 GiB，中央目录最多 64 MiB 和 100,000 条，单条声明解压大小最多 8 GiB，总声明大小最多 64 GiB。预检拒绝加密、路径穿越、链接、重叠条目、大小异常与不兼容压缩方式。预检只读目录结构，未逐条解压校验内容。
- 支持 YAFSML 中的启动与日志设置、资源目录、存档文件名、DLL 的函数、提前、延迟、数据就绪与命名依赖。识别 Mod Engine 2 的 `modengine.external_dlls` 及开启的 `extension.mod_loader.mods`。无法转换的活动扩展、混用加载时机、循环或缺失依赖、未知选项会阻止继续，保留原文件。ME3 的终止函数、附加存档扩展名、专属联机或调试属性等需继续用 ME3。
- 已选择的 INI 或 TOML 改变后，后续预检会按当前内容重新解析。启动前请重新确认所引用的文件，外部包更新后建议重做双方清单对比。
- 同名资源以依赖排序后**最后生效的目录**为准。ME3 0.14.0 的 [方案编译器](https://github.com/garyttierney/me3/blob/v0.14.0/crates/cli/src/db/profile.rs) 排序后，将资源顺序传给 [加载器](https://github.com/garyttierney/me3/blob/v0.14.0/crates/mod-host/src/lib.rs)，再由 [路径映射表](https://github.com/garyttierney/me3/blob/v0.14.0/crates/mod-host-assets/src/mapping.rs) 逐项写入。YAFSML 同样后者优先。转换时保持该有效顺序，DLL 加载时机单独校验。
- 生成的 INI 按配置方案和内容摘要分开保存在 `Games/<gameId>/.nmodm-engines/`。内置 YAFSML 的运行 DLL 也使用这里经校验的副本，避免缓存与日志写到静态软件资源。新方案无源文件时仅在确认没有旧 Mod 状态的情况下生成空白默认配置。显式指定但不存在的文件会报错。

## 可复现准备与验收

以下命令在仓库根目录执行。首次准备需要访问 GitHub 官方发布页的 ZIP 资源。已有完整资源时不会联网。构建时的 [固定清单](../src-tauri/crates/engines/bundles.json) 保存发布 ZIP 与保留文件的 SHA-256，脚本只读写清单中的文件，发现未知文件或不一致的哈希会中止。更新时应核对上游版本、包名、源码行为、单文件哈希与许可，一并更新清单和兼容测试，在全新构建目录准备资源。

```powershell
node scripts/prepare-engines.cjs
node scripts/prepare-engines.cjs --verify
cargo test --manifest-path src-tauri/crates/engines/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/crates/engines/Cargo.toml --locked --all-targets -- -D warnings
cargo run --manifest-path src-tauri/crates/engines/Cargo.toml --locked --example verify_cli
```

Windows x64 的最后一条测试会校验随包 ME3，使用独立临时目录运行版本、帮助和只读的 `profile show --file`，覆盖五款游戏。其余测试在临时目录中对照 Steam 模式、自定义游戏路径、双引擎、错误输入及原文件不变性。测试不启动游戏，不调用 YAFSML 游戏入口。游戏实际运行、DLL 的游戏内效果、联网和存档兼容性需要另作实机验收。

## 预览与排序

宿主可用 preview 加 profilePath 和 profileText 模拟尚未写盘的方案。相对资源从方案文件的父目录解析。plan 只接受已落盘的实际方案，避免准备启动时文本和文件不一致。临时内容限制为 2 MiB。

自选 Steam 路径会合成一份 ME3 TOML。预检可传 configText，首个参数必须是 --config-file，后接 Games/{gameId}/.nmodm-runtime/{profileId}-steam-{摘要前 24 位}.toml 的绝对路径。摘要使用完整 UTF-8 字节的 SHA-256 小写十六进制。预检检查 TOML 与路径，不创建文件，发现同名文件内容不一致时会停止。启动计划只读磁盘并再次核对摘要。普通路径的选项文件始终从磁盘读取。

### ME3 0.14.0 的参数差异

「Mod 管理 → 游戏选项」中选择的 `me3.toml` 只在使用 ME3 时生效。切到 YAFSML 或绑定由它加载的整合包后，管理器保留该选择，预检和启动计划会跳过这个文件。切回 ME3 后重新校验。若文件已移动、内容无效或含不支持的选项，可从预检的「游戏选项」进入，重新选择或清除该路径。

旧版在 `src/main/utils/managerSettings.ts` 中把选项文件路径传给 `--config-file`。ME3 0.14.0 的 [CLI 入口](https://github.com/garyttierney/me3/blob/v0.14.0/crates/cli/src/main.rs#L101-L121) 接受这个参数，却只合并[已知目录中的 me3.toml](https://github.com/garyttierney/me3/blob/v0.14.0/crates/cli/src/config/known_paths.rs#L195-L208)和显式命令行参数。独立示例使用包含空格及中文字符的隔离目录，A 与 B 具有同名方案。工作目录的 me3.toml 指向 A，自选配置指向 B。在官方 0.14.0 上运行 `profile show` 时，仅带 `--config-file` 读到 A，补充 `--profile-dir` 后读到 B。此测试只读取方案，不运行游戏。

当三个运行文件与官方 0.14.0 指纹一致时，Nmodm 保留配置文件参数，并将已选择配置中的受支持值转成下列显式选项。启动预览和实际计划使用同一套转换。内置和相同字节的其他副本都适用。

| 配置 | 处理 |
| --- | --- |
| steam_dir、profile_dir | 使用 `--steam-dir`、`--profile-dir`，检查本机目录。指定 Steam 时另检查 steam.exe。未指定时不替用户选择 Steam 实例 |
| crash_reporting | 显式布尔值写入 `--crash-reporting` |
| windows_binaries_dir | 始终通过 `--windows-binaries-dir` 固定为校验过的程序目录。指定其他目录时阻止启动，防止改用其他启动器 |
| game 下当前游戏的 boot_boost、skip_logos、skip_steam_init | 转成 `--no-boot-boost`、`--show-logos`、`--skip-steam-init`，前两项反转布尔值。游戏启动参数的显式设置优先 |
| game 下当前游戏的 exe | 仅允许与「游戏选项」中已选的自定义游戏程序一致。Steam 自动模式不会采纳此路径 |

未支持的字段或取值会在预检中报错。其他 ME3 版本沿用原始命令行，并在使用选项文件时提示核对版本兼容性。ME3 仍可能读取它管理的其他全局配置，本工具不会改写这些文件。

ME3 v0.14.0 的 [profile show](https://github.com/garyttierney/me3/blob/v0.14.0/crates/cli/src/commands/profile.rs) 只显示输入顺序。[编译阶段](https://github.com/garyttierney/me3/blob/v0.14.0/crates/cli/src/db/profile.rs) 先处理路径并过滤不存在的来源，再计算包和 DLL 的依赖顺序，随后剔除禁用项，最后检查早期 DLL 分组。预检还会阻止缺失的必需资源和被禁用的必需依赖。

命令行示例覆盖 A、B 都声明在 C 之后加载的六种排列。实际读取命令只用来确认解析和显示，排序对照依据是[上游依赖算法](https://github.com/garyttierney/me3/blob/v0.14.0/crates/mod-protocol/src/dependency.rs)及其独立兼容实现。这个版本在分支依赖下可能破坏声明顺序。仅调整输入顺序有时仍会被再次重排，使用修正后的副本时须同时处理排序规则。

## 再分发

- ME3 在 `resources/engines/me3` 随包保留 [MIT](https://github.com/garyttierney/me3/blob/v0.14.0/LICENSE-MIT) 与 [Apache 2.0](https://github.com/garyttierney/me3/blob/v0.14.0/LICENSE-APACHE) 原文。Nmodm 未取用其单独许可的品牌标志。
- YAFSML 在 `resources/engines/yafsml` 随包保留 [MIT](https://github.com/soarqin/YAFSML/blob/v0.11.0/LICENSE) 和 [第三方许可](https://github.com/soarqin/YAFSML/blob/v0.11.0/THIRD_PARTY_NOTICES.md)。
