# 游戏封面与工作区缩略图

## 项目来源

[早期设计](archive/superpowers/specs/2026-09-05-nmodm-electron-parity-design.md)和[原始对照记录](archive/parity/2026-09-06-current-status.md)列出了两个不同的项目。

| 仓库 | 对照版本 | 用途 |
| --- | --- | --- |
| [QykXczj/Nmodm](https://github.com/QykXczj/Nmodm/tree/02c4c74119f226d1db73d6299b66a34aa6d84494) | Python / PySide6 v3.1.4，`02c4c74` | Electron 重构的功能与数据兼容基准。包括黑夜君临的预设、游戏配置、局域网、工具和存档。 |
| [2Pz/me3-manager](https://github.com/2Pz/me3-manager/tree/130c1b17d8335749a92bde5f0f2c1c8499ebada5) | `130c1b1` | 多游戏工作区、方案管理与 Mod 冲突检查。详见 [ME3 移植路线](ME3-MIGRATION.md)。 |

如果需要重现对照环境，可将两个版本分别放在项目同级的 `original-nmodm` 和 `me3-manager`。开发、测试和打包不依赖这些目录。

## 同类管理器对照

以下链接固定到阅读过的源码快照，供后续设计复查。界面使用本项目已有的 React、Radix 与 CSS 实现。

| 公开项目 | 观察到的做法 | 本次采用的细节 |
| --- | --- | --- |
| [EldenRing-Nightreign-ModManager 启动页](https://github.com/JWLuo0719/EldenRing-Nightreign-ModManager/blob/4a29d22cdd725153575de3bd4b5abf105a3e502d/app/src/pages/LaunchPage.tsx) | 启动前展示当前方案、准备情况与下一步操作 | 明确缺少程序、引擎或资源。ME3 启动后主操作改为查看控制台。 |
| [Gale 游戏切换项](https://github.com/Kesomannen/gale/blob/570d5217f532f2abfeeeb640f57793b4715eb902/src/lib/components/toolbar/GameSelectItem.svelte) | 用图像和游戏名辅助识别 | 左上角下拉框显示当前游戏，键盘和 Ctrl+K 也能切换。只为可见条目读取缩略图。 |
| [r2modman 游戏选择卡片](https://github.com/ebkr/r2modmanPlus/blob/0fea0b8cce303182daa0a3b003e8b0f30c5008e3/src/components/game-selection/GameSelectionCard.vue) | 统一裁切的游戏图与短过渡 | 游戏管理的照片采用固定尺寸，列表顺序和操作位置不随加载变化。 |
| [Duna 异步图片组件](https://github.com/dunarand/dunamodmanager/blob/1a4879a1a897c1bad1a2c75ba3c3daf1f9d24293/src/dunamodmanager/gui/components/artwork.py) | 使图片区域稳定，处理加载失败与取消 | 无图时沿用内置插画和图标，换页后丢弃旧响应。同一游戏回页跳过进场动画。 |

## 图片来源

[Steamworks 的 Library Hero 说明](https://partner.steamgames.com/doc/store/assets/libraryassets)将详情页横幅与游戏标志分开。设置页预览完整封面。游戏选择器、游戏管理和工作区标题使用缩略图，紧凑布局收起标题旁的图像。仓库和发行包里不存放第三方游戏宣传图。

| 游戏 | Steam App ID |
| --- | --- |
| 艾尔登法环 黑夜君临 | [2622380](https://store.steampowered.com/app/2622380/) |
| 艾尔登法环 | [1245620](https://store.steampowered.com/app/1245620/) |
| 只狼 | [814380](https://store.steampowered.com/app/814380/) |
| 黑暗之魂 3 | [374320](https://store.steampowered.com/app/374320/) |
| 装甲核心 6 | [1888160](https://store.steampowered.com/app/1888160/) |

[原生宿主](../src-tauri/src/covers.rs)和[旧版主进程](../src/main/utils/gameCovers.ts)按以下顺序查找图片。自定义游戏只继承基础游戏的 Steam 横幅，用户指定的图片按独立条目隔离。

1. 用户通过原生选择器选定的图片副本 `Covers/custom/<game-id>.jpg`。
2. 配置或检测到的 Steam 安装目录下的 `appcache/librarycache`。仅查当前候选游戏，兼容旧式平铺文件、按游戏编号分组和散列子目录。
3. 无可用本地图片时显示内置插画。封面加载完全在本地执行，不发起网络请求，也不占用游戏操作队列。

网页预览模式不读取本机 Steam、账号或便携数据，统一显示内置插画。日常开发使用 Tauri 和 WebView2，在原生宿主中验证本机 Steam 封面复用与自选图片。

## 回归检查

- `npm test` 覆盖路径匹配、尺寸检查、旧配置兼容、并发去重、自定义游戏与跨游戏操作隔离。
- `npm run test:desktop` 在临时目录验证无图回退和游戏切换。`npm run test:covers` 验证五款游戏的本机 Steam 图库读取、自选图片覆盖、优先级与恢复默认。旧版 PNG 选择框用例保留在 `npm run test:legacy`。这些流程不启动游戏。
- 实机验收时逐个查看五款游戏的横幅，检查工作区缩略图、窄窗口的标题与取景、快速切换后的游戏名和图片是否对应。用 1040 × 640 与 125% 界面缩放检查英文版。
