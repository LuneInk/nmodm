# Nmodm 2.0 界面规范与设计记录

默认页面是当前游戏的 Mod 工作区，旁边是方案管理。下载监控从右侧展开，版本与备份、启动诊断按需打开。关闭工具后回到原列表。黑夜君临以外的游戏隐藏专属工具。已安装的自定义游戏跟随可见列表排列。所有页面继续使用现有数据、权限和退出前的草稿保护。

## 公开项目参考

| 直接查看的实现 | 在这里的取舍 |
| --- | --- |
| [Heroic 游戏页布局](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/d26d71887bd3425605fd7ff4b5ea6c315b3c806d/src/frontend/screens/Game/GamePage/index.css#L1-L55)及[操作区](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/d26d71887bd3425605fd7ff4b5ea6c315b3c806d/src/frontend/screens/Game/GamePage/index.tsx#L760-L806) | 初版曾尝试通栏封面。工作区将游戏封面缩到标题旁，给列表留出高度，主启动操作固定在底栏。 |
| [Gale 列表](https://github.com/Kesomannen/gale/blob/570d5217f532f2abfeeeb640f57793b4715eb902/src/lib/components/mod-list/ModList.svelte)、[拖动排序](https://github.com/Kesomannen/gale/blob/570d5217f532f2abfeeeb640f57793b4715eb902/src/lib/components/profile/ReorderableList.svelte)与[短动效](https://github.com/Kesomannen/gale/blob/570d5217f532f2abfeeeb640f57793b4715eb902/src/lib/transitions.ts) | 参考列表与排序的独立职责、短距离弹层。保留按组分页、排序手柄和键盘上下移，不用动画改变真实顺序。 |
| [Modrinth 游戏库侧栏](https://github.com/modrinth/code/blob/40db6f53103793ff08b8b725e09094a7091bba91/apps/app-frontend/src/app/shell/sidebar/index.vue)、[宽度处理](https://github.com/modrinth/code/blob/40db6f53103793ff08b8b725e09094a7091bba91/apps/app-frontend/src/app/shell/sidebar/sidebar-size.ts)和[页面切换](https://github.com/modrinth/code/blob/40db6f53103793ff08b8b725e09094a7091bba91/packages/ui/src/composables/route-transitions.ts#L30-L55) | 根据窗口宽度为主要操作保留空间，焦点与当前项独立标记。系统要求减少动态效果时去掉位置动画。 |

只参考布局和交互思路。未复制上游代码、图像或主题。Gemini 指出独立标题栏和多层导航会占用小窗口，建议保留游戏短名、按分组寻找工具，并为频繁切换提供键盘入口。

## 设计基线

- 深炭色底 #101112，操作区 #161718，象牙白正文 #f3f0eb，香槟金 #e8c381 只强调主操作、选择与焦点。状态另有文字和图标，成功用低饱和绿，注意用琥珀色，失败用珊瑚红。
- 中文大标题优先用系统的 Noto Serif SC 或华文中宋，英文用 Georgia。品牌与标题沿用衬线体，正文和操作使用 Segoe UI 与微软雅黑。控件 13–14px，导航 14–16px，分区标题 16–18px，页面标题 24–28px，游戏标题按窗口宽度变化。列表序号使用等宽数字。
- 左上角保留文字品牌和游戏下拉框。「游戏管理」放在下拉菜单底部。全新安装默认选中艾尔登法环，升级保留已有游戏选择和手动排序。顶部、左侧和窄窗菜单都先列出 Mod 管理和方案管理，黑夜君临另有专属工具。设置从齿轮进入。
- 工作区保留本地 Mod、Nexus Mods 和社区方案三种来源，可直接打开版本与备份、下载监控。下载抽屉打开时立即刷新，背景列表保留选中项和滚动位置，按 Esc 返回。搜索旧名称也可直达新位置。切换游戏清除上一游戏的目录和请求。
- 标题处的方案选择器支持新建、复制并切换。工作区「游戏选项」直接展示启动参数和路径，引擎管理指向全局设置。底栏保留启用数、保存状态、引擎、整合包、预检和启动按钮。绑定整合包时，工作区展示实际解析的只读清单，解绑后恢复原方案和引擎选择。
- 控件沿用 Lucide 线性图标，工具 15–18px，方案栏 20–24px。操作按钮 5–7px 圆角，浮层约 10px，选项与工作区用细线连接。游戏管理和游戏下拉菜单使用封面缩略图。工作区和表单使用深色底及细分隔线。
- 切换标签时移动指示线，页面和游戏封面短暂淡入，按钮按下提供即时反馈，菜单和抽屉从对应方向出现。动画以 120–200ms 为主。搜索、拖动和连续切换不等待动画结束。
- 目录和加载顺序视图均支持拖动手柄、键盘排序。普通排列用 P、D 区分资源包和 DLL，有显式规则时用 `#` 标示实际顺序。筛选隐藏部分子项时禁止整组切换。禁用整组会按方案记住原来勾选的子项。冲突页可预览并确认「设为优先」。
- 行菜单支持右键和 Shift+F10。单个可编辑配置直接打开，多个配置先选文件。显示别名按游戏、Mod 目录和条目路径保存在本机，搜索可同时匹配别名与原路径。
- Ctrl+K 查找页面或游戏，搜索词兼容中英文及游戏短名。方向键改变选中项，回车执行，Esc 关闭。导航复用实际页面与当前游戏的能力清单。打开浮层不应抛弃草稿或抢走其他弹窗的焦点。
- 小窗口保留主操作，用紧凑游戏区、导航折叠和局部滚动适配。主检尺寸 1320×860，另测 1040×640 和有效 832×512。桌面工具的核心操作以鼠标和键盘为主。

## 对照 me3-manager 的工作流

对照同级源码 `me3-manager` 的 `130c1b1`，下表中的参考路径均相对 `src/me3_manager/ui`。

| 参考实现 | Nmodm 的落点 | 需要保持的行为 |
| --- | --- | --- |
| `main_window.py`、`game_page.py` | `App.tsx`、`WorkspaceResources.tsx` | 一个游戏对应一个 Mod 工作区。打开工具保留本地列表和浏览面板，切游戏重新读数据，避免把旧路径带到下一款游戏 |
| `game_page_components/ui_builder.py`、`profile_handler.py` | `WorkspaceHeader.tsx`、`ProfilePicker.tsx`、`LaunchDock.tsx` | 方案选择、安装和启动都在工作区内。单次预设先预览，应用到方案需确认 |
| `game_page_components/mod_list_handler.py`、`mod_action_handler.py` | `modList.ts`、`ModsPage.tsx`、`DirectoryActions.tsx` | 分组与启停针对可加载条目。版本、替换和卸载以整个安装目录为单位。外部引用没有目录卸载权限 |
| `game_page_components/drag_drop_handler.py` | `useModInstall.tsx`、`LibraryPage.tsx` | 拖放和选文件复用确认流程，批量报告保留失败原因。新项目默认停用 |
| `game_page_components/game_launcher.py` | `useInventory.ts`、`useLaunchInspection.ts`、`useLaunch.ts` | 离开或启动前提交草稿，预检以已保存版本为准。实际启动前由原生宿主重新核对输入 |

## 已落地的交互与审查记录

| 使用情境 | 最终处理 | 验证方式 |
| --- | --- | --- |
| 窗口标题栏与页面导航 | 品牌、主导航、查找、语言和系统按钮共用一行。导航根据可用宽度显示常用入口或统一收进菜单，收起的页面仍可用键盘查找。 | 双语页面逐个切换，验证窄窗、应用缩放和标题切换，核对不支持的工具没有出现在搜索结果里。 |
| Mod 工作区 | 使用小幅游戏图、本地化游戏名和方案下拉框。按当前状态展示选择路径、选择引擎、修复或启动操作。| 检查小窗、英文、离线、图库和自定义缩略图，核对按钮实际命中位置。 |
| 第一款游戏尚未设置 | 针对 Gemini 指出的误关场景，在「文件位置」旁保留恢复引导的入口。换游戏后仍可直接选择程序或安装 Mod。 | 在 832×512 关闭引导、切换未配置游戏，仅用鼠标重新打开引导并定位安装按钮。 |
| 编辑 Mod | 右侧显示详情、冲突和 TOML。内容区宽度 930px 及以下使用可关闭的抽屉，选中项保持可见。冲突提示能跳转到具体覆盖关系。只开放已有权限的目录操作。 | 验证同名文件、胜出方和被覆盖方、跨页重排、取消离开、Esc 返回和焦点恢复。 |
| 一千个资源包 | 新用户默认每页 100 项，沿用已有的每页数量。折叠时不构造规则选择器，展开后按需筛选，搜索范围含所有分页。 | 从第一页搜索第 1,000 项并把它设为加载规则目标，重新读取规则。再设为显示全部并复查用户偏好。 |
| 快捷搜索 | 支持中英文别名、全角字符、组合词和短码。内置条目与自定义缩写重名时优先显示可见的内置条目。弹窗和输入法组合期间避免抢占按键。 | 导航单元测试及真实窗口键盘测试。取消转场后原输入框和未保存文字都保留。 |
| 运行控制台 | 面板收起且无活动会话时停止轮询，运行时保持状态更新。窗口再次可见、展开或收到启动结果后主动刷新。 | 核对展开与收起状态下的日志请求数量，并让页面刷新与真实日志读取交错。 |

切换来源时保留已打开的浏览面板。从工具页返回后重新读取方案和安装目录，再应用筛选或引擎选择请求。后台扫描不可覆盖未保存的编辑。Windows 程序图标保留字标，窗口内使用文字品牌。启用减少动态效果时仍会呈现焦点、选择和状态变化。

## 开发者复查

在 Windows 上先执行 `npm.cmd run test:all`。其中 `test:workspace` 和 `test:design` 使用原生窗口、临时目录与合成数据。要检查实际便携包，先生成并验证 ZIP，再分别运行以下命令。指定空的 `NMODM_TEST_OUTPUT` 目录可保存截图和 `ui-metrics.json`，每次请使用不同目录。

```powershell
node scripts/smoke-native.cjs --release --zip --workspace
node scripts/smoke-native.cjs --release --zip --design
node scripts/smoke-native.cjs --release --zip --design --covers
node scripts/smoke-native.cjs --release --zip --design --large-list
node scripts/smoke-native.cjs --release --zip --parity
node scripts/smoke-native.cjs --release --zip --reload-race
```

`--parity` 的三个可选场景互斥。`--fixture-game` 在临时安装目录用不可执行的占位文件验证 Nighter 配置保存和重置。`--running-game` 仅在《黑夜君临》已运行时使用，核对拒绝写入和重启后的字节一致性。`--process-guard` 在游戏关闭时使用独立的测试进程核对保护逻辑。以上测试均不启动游戏。

`--covers` 需要联网。界面观察与游戏实际运行的验收范围见[发行版记录](BETA-VALIDATION.md)，列表数据与计时口径见[性能记录](PERFORMANCE.md)。
