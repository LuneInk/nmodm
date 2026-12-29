# 房间、工具下载与存档转换安全修复

日期：2026-09-11。用户提供的重复报告归并为三组，修复位于 `codex/phase3-profiles` 工作目录；未发布新版本。

结果：`fixed`。独立调查与一轮补丁复核完成；复核发现的长房间名回归经修订和定向验证关闭，最终没有待处理的具体绕过或回归问题。

## 房间加入与删除

原路径：ESR 分享码 `n` / `network_name` → `parseEasyTierRoomCode` → `saveRoomCompat` → 用房间名拼接 `ESR/rooms_config/<name>.json`。直接删除和根列表中的历史名称也能进入同一路径。

在解析、保存、删除共用文件名约束，拒绝路径分隔符、盘符/ADS、设备名、控制字符和尾部点/空格，不将恶意名称清洗成另一个房间。保存前验证目标为直接子文件，并拒绝 ESR/房间目录的链接和文件目标的链接/目录。加入 IPC 在首次配置写入前完成预检；根列表和旧版单文件镜像复用锁与文件事务。

回归验证越界 JSON 与现有列表保持原样，目录不会被递归删除，恶意分享码不会启动进程或改写配置；中文、内部空格、标点、旧房间合并与双路径保存/删除仍可使用。

独立复核发现事务备份名会使合法长房间名超出 Windows 文件名上限。已将 `fileTransaction.ts` 的临时/恢复文件改为同目录短名，并通过 250 字符房间名的更新、删除、重新创建及原事务回滚测试。

文件：`src/main/utils/easytierCompat.ts`、`src/main/ipcHandlers.ts`、`src/main/utils/fileTransaction.ts`；测试：`tests/lanNetworking.test.ts`、`tests/easyTierLifecycle.test.ts`、`tests/dataRollback.test.ts`。

## 工具下载来源

原路径：第三方镜像可替换发布元数据或 ZIP/EXE → 下载仅检查非空 → 工具包安装、版本查询或运行库修复执行替换程序。影响 ME3 便携版/安装器、EasyTier、OnlineFix 和 VC++ 运行库。

移除这些工具的自动镜像回退及镜像元数据读取；保留原始发布 URL，逐跳检查 HTTPS 与 GitHub/Microsoft 精确主机名，拒绝凭据 URL、非标准端口和第三方/HTTP 重定向。下载策略随重定向保留；断点来源加入策略标识，旧版未验证重定向留下的部分文件不会被续用。继续支持同策略的断点续传、取消和安装失败回滚。原始源不可达时返回失败，不改用镜像。

攻击夹具先复现五类工具接受镜像替换、VC++ 直接执行替换路径；修复后这些路径失败，原有工具文件保持不变，未触发执行。正常 GitHub CDN 解压、Microsoft CDN 下载后执行以及 EasyTier 预发布元数据通过模拟网络和真实文件操作验证。执行边界使用进程替身，不运行夹具里的程序。

2026-09-11 使用 `curl.exe --head --location` 实时核对 ME3 v0.13.0 资源跳转到 `release-assets.githubusercontent.com`，VC++ 入口跳转到 `download.visualstudio.microsoft.com`，最终均返回 200；仅请求响应头。GitHub 的 `browser_download_url` 与重定向约定见 [官方 Release assets 文档](https://docs.github.com/en/rest/releases/assets)。

文件：`src/main/utils/me3Manager.ts`、`src/main/utils/downloadManager.ts`；测试：新增 `tests/toolSourceSecurity.test.ts`，保留 `tests/toolManagement.test.ts` 与 `tests/toolDownload.test.ts` 回归。

## 存档转换资源边界

原路径：未限量读取 BND4 → 立即逐条解密并保留全部明文。多个条目重复引用同一有效密文会放大内存，越界长度还会被 `subarray` 静默截短。

改为同一文件句柄按固定长度读取，应用资源预算为 64 MiB / 1024 条目，并拒绝并发转换。先验证整个条目表、64 位 size、AES 块长度、数据边界、与表的交叠及条目间重叠，再进行解密。逐条完成解密/校验和/加密并让出事件循环；只对索引 10 替换 Steam ID，保留其他条目索引语义。校验失败不修改原件或生成备份；成功前备份已验证的原始字节，已有 `.bak` 保留。

回归覆盖完整/部分重叠、越界长度、高位 size、表内数据、未对齐密文、超量条目、65 MiB 稀疏文件、并发转换、正常乱序条目和原备份保护。size 与 dataOffset 的宽度区别参考 [SoulsTemplates BND4 定义](https://raw.githubusercontent.com/JKAnderson/SoulsTemplates/master/BND4.bt)。64 MiB / 1024 是应用资源预算，不是 BND4 格式本身的限制。

文件：`src/main/utils/saveBackup.ts`；测试：`tests/saveMisc.test.ts`。

## 验证记录与边界

1. 类型检查：`npx tsc --noEmit` 通过。
2. 攻击触发与正常对照：六个相关套件最初共 104 项通过；复核新增长名回归后，房间/事务/Profile 三个相关套件共 60 项通过。
3. 仓库回归：`npm test` 共 24 个套件、324 项通过；`npm run build` 通过。仍有已有的渲染包超过 500 kB 提示。
4. `git -c core.safecrlf=false diff --check` 通过。

未用用户真实存档执行转换，未运行真实安装器或启动真实游戏，未打包发布。修复不追溯认证升级前已经安装的工具。工具下载继续信任原始发布方及 HTTPS 证书链，不将文件非空检查描述为密码学认证。
