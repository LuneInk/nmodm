# 开发与测试文档

先看[项目首页](../README.md)、[当前开发状态](STATUS.md)和[2.0.0 发行说明与验收记录](releases/2.0.0.md)。发行包构建与验证使用项目根目录的 npm 命令。Rust 主机和 9 个组件共用 [Cargo 工作区](../src-tauri/Cargo.toml)与一个锁文件。

| 如果需要 | 阅读 |
| --- | --- |
| 不运行游戏，试用导入、排序与冲突检查 | [试用指南](BETA-TESTING.md) |
| 查看界面设计、上游参考和交互验收 | [2.0 前端设计记录](FRONTEND-2.md) |
| 核对 ME3、YAFSML、外部整合包和参数 | [双引擎](ENGINES.md) |
| 查看预检规则、排序、联机清单与二分排障 | [启动诊断](DIAGNOSTICS.md) |
| 检查大包上限、版本库、安装事务和方案分享 | [版本库与安装](VAULT.md) |
| 核对旧功能、Rust 实现、限制与交叉测试 | [原生版功能对照](NATIVE-PARITY.md) |
| 评估已有用户数据迁移 | [双向配置与回退](PROFILE-PARITY.md) |
| 核实工具下载、Nexus 权限与凭据 | [工具管理](TOOLS.md) |
| 排查封面和缓存 | [游戏封面与工作区缩略图](GAME-COVERS.md) |
| 复测启动、扫描、冲突与内存 | [性能测量](PERFORMANCE.md) |
| 核验发行内容 | [组件说明](NATIVE-NOTICE.txt)及[许可清单](NATIVE-LICENSES.txt) |

## 历史资料

[ME3 移植路线](ME3-MIGRATION.md)和[归档索引](archive/README.md)保留旧版设计、Python 对齐和 Electron 迁移记录。旧包结构、测试数字和限制以对应版本为准。
