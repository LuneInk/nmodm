# 原生 EasyTier 房间管理

宿主通过 `nmodm_rooms::dispatch(root, channel, args, emit)` 调用原有 `easytier:*` 通道。root 来自管理器，args 使用桌面桥接接口的位置参数。Emitter 是线程安全回调，事件只有 `easytier:status-changed` 的布尔值和 `easytier:log` 的固定提示。不要将请求、完整配置、房间码、节点列表或进程原始输出记入日志。

## 用户可见行为

原生宿主的 `easytier:join-room` 接收房间码、玩家名以及可选布尔值 `allowStart`。只有在用户确认保存并启动后才传 true。省略或传 false 时只保存房间，即使用户确认期间工具刚好安装完成也不会启动。Electron 仍使用原来的两个参数。

- 房间设置兼容 `easytier-config.json` 和 `ESR/easytier_config.json`，列表同时读取 `easytier-rooms.json` 和 `ESR/rooms_config`。只读查询不改配置。保存更新新旧格式，出现部分写入失败时尝试恢复原件。删除某房间时还会清空当前配置中匹配该房间的名称和密码，其他房间不变。
- 密码按旧格式保存在本地配置中，未加密。请保管好便携目录。ESR 房间码使用 Base64 编码，拥有房间码的人可读取其中的密码。分享前请确认接收人。房间码不包含本机名、静态 IP 或自定义节点网址。旧客户端读取原有城市字段，原生客户端另外识别 `nmodmRelays` 内的内置服务器 ID，以区分同城节点。
- 原生连接仅支持加密房间。未声明加密的旧房间码会被拒绝，旧配置仍可加载后手动开启加密。未安装工具时可先保存房间。启动只允许工具管理器已核验的版本，旧版 ESR 下未经核验的可执行程序需重新安装。连接房间不会自动提权、安装驱动或修改系统网络设置。Windows 设置的检查、确认、备份与还原由[独立模块](../../src/network.rs)负责，调整前需退出游戏并断开房间。
- 列表不自动探测远端。用户点击测速才向该已保存的内置公网节点发起一次 TCP 连接，结果表示建立连接的时间。不会将用户提供的任意地址或端口作为测速目标。
- TOML 预览隐藏密码，不写磁盘。正式启动使用独立临时配置和本机回环控制端口，子进程原始输出会被丢弃。管理器运行状态只说明进程存活，队友是否在同一房间需查看对端列表。

## 进程与验证

Windows 使用私有作业对象管理新建的子进程。停止只对本次启动保留的 Child 句柄操作。退出或升级工具时先保存 `block_starts()` 返回的守卫，再检查 `running()` 或调用 `stop()`。守卫放开前拒绝新启动。

根据上游 [命令行入口](https://github.com/EasyTier/EasyTier/blob/main/easytier/src/core.rs) 传递本地 RPC 控制地址。查询对端时使用 [EasyTier CLI](https://github.com/EasyTier/EasyTier/blob/main/easytier/src/easytier-cli.rs) 的 JSON 输出，兼容新旧字段，最多 1 MiB 和 512 个条目。

运行 `cargo test --offline` 和 `cargo clippy --offline --all-targets -- -D warnings`。测试仅使用临时目录、无效域名和测试程序本身启动的空子进程，不调用 EasyTier、不加载驱动、不访问外网。真实网络连接与驱动兼容性需在授权环境另行验收。
