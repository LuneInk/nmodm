# Nmodm Electron 功能对齐与演进设计

## 背景

`nmodm` 是对 Python/PySide6 版 Nmodm v3.1.4 的 Electron、React 和 TypeScript 重构。当前仓库已经迁移了主要页面和大量业务逻辑，但仍存在依赖锁不一致、TypeScript 编译失败、部分业务行为错误以及主进程 IPC 过度集中的问题。

本项目先恢复并验证 Python 版的完整行为，再参考 `2Pz/me3-manager` 改进 Mod 管理能力。Python Nmodm 是兼容性与功能范围的基准；`me3-manager` 只作为后续架构和功能设计参考。

## 目标

1. 生成可重复构建的 Windows x64 单文件便携版。
2. 与 Python Nmodm v3.1.4 的用户功能和便携目录保持兼容。
3. 逐步拆分 Electron 主进程中的集中式 IPC，同时保持每一步可验证。
4. 完成 Python 功能对齐后，引入配置档案、Mod 冲突检测和 Mod 导入导出。

## 暂不包含的范围

- NSIS 或其他安装版。
- macOS 和 Linux 发行版。
- 多游戏支持。
- 在 Python 功能对齐完成前加入 Nexus Mods 集成。
- 对 Python 界面的像素级复刻。

## 兼容性基准

对齐以行为和数据兼容为准。Electron 版允许重新设计界面，但相同操作应产生与 Python 版兼容的文件、配置和外部效果。

现有 Python 便携目录应能直接用于 Electron 便携版，不要求用户搬迁数据。需要兼容的目录和文件包括：

```text
Nmodm/
├─ Nmodm-<version>-x64-portable.exe
├─ Mods/
├─ CDBAK/
├─ OnlineFix/
├─ ESR/
├─ ESL/
├─ me3p/
└─ 现有配置文件
```

2026-09-06 源码核对：Python v3.1.4 的备份目录是 `CDBAK`，设置文件是 `CDBAK/backup_config.json`。Electron 当前实现使用 `Backup` 和根目录 `backup-config.json`，这是待修复的兼容差异，不能要求用户改名或搬迁旧数据。其他旧配置路径及功能差异见 [Python 对齐审计](../../parity/2026-09-06-python-parity-audit.md)。此处修正文档基准，不代表运行时代码已经兼容。

打包运行时使用 `PORTABLE_EXECUTABLE_DIR` 定位单文件便携程序的真实目录，不能使用 Electron 临时解压目录。开发环境使用项目根目录。所有运行时路径由一个主进程路径模块提供，不允许各业务模块自行选择 AppData、当前工作目录或资源目录。

如果程序目录不可写，应用应显示可操作的错误信息，不能静默改用 AppData，否则会破坏便携语义。

## 分阶段交付

### 阶段 0：可构建基线

- 以现有 `package.json` 为依赖声明基准，同步 `package-lock.json`。
- 修复当前 TypeScript 编译错误和明显的返回值覆盖问题。
- 保持 `contextIsolation: true` 和 `nodeIntegration: false`。
- 将 electron-builder 的 Windows 目标改为 x64 `portable`，移除 NSIS 配置。
- 落实统一的便携根目录，并确认运行数据写在 exe 旁边。
- 暂不拆分业务模块，也不修复与构建无关的功能缺陷。

阶段完成条件：

- `npm ci` 成功。
- `npm run build` 成功。
- 能生成 Windows x64 单文件便携程序。
- 应用可以启动并打开现有八个页面。
- 首次运行能在 exe 旁创建所需目录，重启后仍能读取已有数据。

### 阶段 1：Python 功能对照

建立逐项对照记录，每项包含：

- Python 文件、类和入口函数。
- Electron 主进程实现和 IPC 通道。
- preload 暴露接口。
- React 页面入口。
- 当前状态：完整、部分、错误或缺失。
- 可重复执行的验收场景。

对照范围按依赖顺序划分：

1. 路径与基础配置。
2. ME3、EasyTier 和 OnlineFix 工具管理。
3. Mod 扫描、类型识别、依赖排序和 `.me3` 配置生成。
4. 快速启动、启动预设、Nighter、自动备份和 DLL 隔离。
5. ESL 局域网与 EasyTier 虚拟局域网。
6. 存档转换、备份恢复、战绩查询、无缝联机更新、网络优化和手柄指南。

### 阶段 2：完成行为对齐

按阶段 1 的顺序逐个完成模块。每个模块先固定 Python 行为和测试样例，再修改 Electron 实现。一个模块通过验收后才进入下一个模块。

已知需要在本阶段处理的问题包括存档恢复目标路径错误、ME3 安装结果误报，以及 Python 版中混用 exe 目录、`__file__` 和当前工作目录造成的路径不一致。修复应保持原有便携目录结构。

### 阶段 3：参考 me3-manager 改进

完成 Python 功能对齐后，依次设计和实现：

1. 多配置档案与档案切换。
2. Mod 文件级冲突检测和冲突查看器。
3. Mod 与配置档案的导入导出。
4. Nexus Mods 搜索、下载和更新检测。

第一批改进仍只服务于《艾尔登法环：黑夜君临》。多游戏支持需要单独设计，不随上述功能自动引入。

## Electron 架构

目标结构如下：

```text
src/
├─ shared/
│  ├─ contracts/
│  └─ constants/
├─ main/
│  ├─ ipc/
│  └─ services/
├─ preload/
│  └─ index.ts
└─ renderer/
   └─ src/pages/
```

`shared/contracts` 定义 IPC 参数、返回值和公共数据类型。renderer 和主进程共享这些定义，避免用宽泛对象或 `any` 传递业务数据。

`main/services` 负责文件系统、配置、下载、解压、进程和系统操作。服务不依赖 React 页面，也不直接更新界面。

`main/ipc` 按领域注册处理器，包括 config、tools、mods、launch、lan 和 misc。处理器负责参数验证、调用服务并把结果转换成统一 IPC 响应。

`preload` 只暴露明确声明的能力。每个暴露接口必须有对应 handler，并通过自动契约检查防止遗漏。

renderer 只管理界面状态和用户交互，不直接接触 Node.js、文件系统或子进程。

现有 `ipcHandlers.ts` 不做一次性拆分。对齐某个模块时，只提取该模块使用的处理器和服务，使每次修改保持小范围且可验证。

## 数据流与错误处理

同步请求使用统一的成功或失败结果。预期业务失败由主进程返回明确错误，renderer 不解析任意异常对象。详细错误可以写入本地日志，界面显示适合用户采取行动的信息。

下载、解压和外部进程使用任务标识传递进度和取消请求。取消或失败后清理未完成文件，不把半成品识别为已安装工具。

所有外部输入在主进程边界校验，包括：

- 用户选择的游戏和存档路径。
- 预设名称和标识。
- Mod、DLL 和配置路径。
- 下载文件名和压缩包条目。
- 外部 URL 和启动参数。

压缩包解压继续执行路径越界检查。程序生成的批处理或命令参数必须使用集中式转义和允许列表。

## 验证策略

验证分为四层：

1. 纯函数测试：路径、配置解析、版本比较、Mod 类型识别、依赖顺序、存档格式和压缩路径校验。
2. IPC 契约测试：preload 接口、handler 通道和共享类型保持一致。
3. 构建检查：每次模块修改后运行干净依赖安装、TypeScript 构建和相关测试。
4. Windows 场景测试：使用便携构建验证工具下载、Mod 配置生成、游戏启动、局域网、备份恢复和重启持久化。

涉及游戏、Steam、ME3、EasyTier 或管理员权限的场景需要真实 Windows 环境验证。无法自动化的场景保留明确的测试步骤和预期结果。

## 完成标准

Python 功能对齐阶段完成需要同时满足：

- 所有对照项均为完整，或明确记录并经确认移除。
- 现有 Python 便携目录可以直接被 Electron 版读取。
- 核心配置文件和 `.me3` 输出与 Python 版兼容。
- 干净安装、测试、构建和便携打包通过。
- 关键 Windows 场景验证通过。
- 仓库中不存在已知的高影响数据丢失或成功状态误报问题。
