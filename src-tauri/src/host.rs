//! The browser supplies operation names and user choices. Only the host can
//! resolve game roots, engine binaries, install sources and launch commands.
use crate::{
    covers,
    games::{self, Game, Profile},
    inventory,
    jobs::Jobs,
    launcher, library,
    logs::Sessions,
    profiles, settings,
    storage::*,
};
use anyhow::{Context, Result, bail, ensure};
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, atomic::AtomicBool},
    time::Instant,
};

#[path = "startup_updates.rs"]
mod startup_updates;
pub struct Runtime {
    pub root: PathBuf,
    pub resources: PathBuf,
    pub sessions: Sessions,
    pub events: crate::events::Events,
    pub guard: AtomicBool,
    pub jobs: Jobs,
    pub shortcuts: crate::shortcuts::Inbox,
    reviews: crate::review::Gate,
    seamless: crate::seamless::Updater,
    record_query: Mutex<()>,
    startup: startup_updates::Checker,
    watch: crate::watch::InventoryWatch,
    operation: Mutex<()>,
    picks: Mutex<HashMap<(String, PathBuf), Instant>>,
}
fn ok(data: Value) -> Value {
    json!({"success":true,"data":data})
}
fn browse_game(g: &Game) -> Result<Value> {
    let Some(path) = FileDialog::new()
        .set_title(&g.exe)
        .add_filter(&g.exe, &["exe"])
        .pick_file()
    else {
        return Ok(Value::Null);
    };
    ensure!(g.is_exe(&path), "Select / 请选择 {}", g.exe);
    Ok(json!(path))
}
impl Runtime {
    pub fn new(root: PathBuf, resources: PathBuf) -> Result<Self> {
        dir(&root)?;
        recover(&root)?;
        snapshot(&root)?;
        crate::runtime_files::expire(&root);
        Ok(Self {
            root,
            resources,
            sessions: Sessions::default(),
            events: Default::default(),
            guard: AtomicBool::new(false),
            jobs: Jobs::default(),
            shortcuts: Default::default(),
            reviews: Default::default(),
            seamless: Default::default(),
            record_query: Mutex::new(()),
            startup: Default::default(),
            watch: Default::default(),
            operation: Mutex::default(),
            picks: Mutex::default(),
        })
    }
    pub fn busy(&self) -> bool {
        self.jobs.busy()
            || matches!(
                self.operation.try_lock(),
                Err(std::sync::TryLockError::WouldBlock)
            )
    }
    pub fn can_reload(&self) -> bool {
        !self.guard.load(std::sync::atomic::Ordering::Acquire) && !self.busy()
    }
    fn reset_selection(&self) {
        self.reviews.reset();
        self.seamless.reset();
        self.picks.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
    pub fn document_started(&self) {
        self.jobs.disconnect();
        self.startup.disconnect();
        nmodm_tools::clear_installer_choice();
        self.shortcuts.reset_approval();
        self.reset_selection();
        self.watch.reset();
        self.guard
            .store(false, std::sync::atomic::Ordering::Release);
    }
    fn saves(&self, channel: &str, args: &[Value]) -> Result<Value> {
        if matches!(
            channel,
            "backup:run" | "misc:save-backup-config" | "misc:restore-backup" | "misc:review-backup"
        ) {
            let selected = match channel {
                "backup:run" => strval(&arg(args, 0)["sourcePath"])?,
                "misc:restore-backup" => strval(arg(args, 1))?,
                "misc:review-backup" => arg(args, 2).as_str().unwrap_or(""),
                _ => strval(&arg(args, 0)["backupPath"])?,
            }
            .trim();
            if !selected.is_empty() {
                let current = self.saves("misc:load-backup-config", &[])?;
                ensure!(
                    current["success"] == true,
                    "Backup settings damaged / 存档备份设置已损坏"
                );
                if current["config"]["backupPath"] != selected {
                    self.trusted("backup", Path::new(selected))?
                }
            }
        }
        if channel == "misc:restore-backup"
            || (channel == "misc:review-backup" && arg(args, 2).is_string())
        {
            crate::game_process::ensure_stopped(&self.root)?;
        }
        if matches!(channel, "misc:restore-backup" | "misc:delete-backup") {
            ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
            let count = if channel == "misc:restore-backup" {
                3
            } else {
                2
            };
            ensure!(
                args.len() == count && strval(arg(args, count - 1))?.len() == 64,
                "Review the backup again / 请重新确认备份"
            );
        }
        nmodm_saves::dispatch_checked(
            &self.root,
            channel,
            args,
            &mut |percent, msg| {
                let _ = self
                    .events
                    .emit("backup:progress", json!([{"percent":percent,"msg":msg}]));
            },
            &mut || {
                ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                crate::game_process::ensure_stopped(&self.root)
            },
        )
        .map_err(anyhow::Error::msg)
    }
    fn tools(&self, channel: &str, args: &[Value]) -> Result<Value> {
        nmodm_tools::dispatch(
            &self.root,
            &self.resources,
            channel,
            args,
            &mut |name, data| {
                let _ = self.events.emit(name, json!([data]));
            },
        )
        .map_err(anyhow::Error::msg)
    }
    pub fn permit(&self, purpose: &str, path: &Path) -> Result<()> {
        self.permit_batch(purpose, &[path.to_path_buf()])
    }
    fn permit_batch(&self, purpose: &str, paths: &[PathBuf]) -> Result<()> {
        for path in paths {
            safe(path)?;
            ensure!(
                path.is_dir() || path.is_file(),
                "Selection unavailable / 所选文件不可用"
            );
        }
        let mut picks = self.picks.lock().unwrap_or_else(|e| e.into_inner());
        picks.retain(|_, t| t.elapsed().as_secs() < 1800);
        let keys = paths
            .iter()
            .map(|p| (purpose.to_owned(), p.clone()))
            .collect::<std::collections::HashSet<_>>();
        let new_keys = keys.iter().filter(|k| !picks.contains_key(*k)).count();
        ensure!(
            picks.len() + new_keys <= 1500,
            "Too many selections. Reopen the app. / 选择项过多，请重新打开应用。"
        );
        let now = Instant::now();
        for key in keys {
            picks.insert(key, now);
        }
        Ok(())
    }
    pub fn trusted(&self, purpose: &str, path: &Path) -> Result<()> {
        safe(path)?;
        ensure!(
            self.picks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&(purpose.to_owned(), path.into()))
                .is_some_and(|t| t.elapsed().as_secs() < 1800),
            "Select the file again / 请重新选择该文件"
        );
        Ok(())
    }
    pub fn permit_drop(&self, paths: &[PathBuf]) -> Result<Vec<PathBuf>> {
        ensure!(
            !paths.is_empty() && paths.len() <= 500,
            "Select up to 500 files / 每批最多 500 项"
        );
        self.permit_batch("mod", paths)?;
        Ok(paths.to_vec())
    }
    fn game(&self, id: &str) -> Result<Game> {
        Game::new(&self.root, &games::registry(&self.root)?, id)
    }
    fn current(&self, id: &str) -> Result<Game> {
        let reg = games::registry(&self.root)?;
        ensure!(
            reg["activeGameId"] == id,
            "Game changed, reload / 当前游戏已改变，请刷新"
        );
        Game::new(&self.root, &reg, id)
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.operation.lock().map_err(|_| {
            anyhow::anyhow!(
                "Previous operation interrupted, restart to recover / 上次操作异常，请重启恢复"
            )
        })
    }
    pub fn handle(&self, channel: &str, args: &[Value]) -> Result<Value> {
        let v = arg(args, 0);
        let extra = arg(args, 1);
        let root = self.root.as_path();
        ensure!(args.len() <= 48 && channel.len() <= 80, "Invalid request");
        // Reads that can wait for the network, and job polling, must never
        // compete with a mutation or its confirmation dialog for the mutex.
        match channel {
            "app:version" => return Ok(json!(env!("CARGO_PKG_VERSION"))),
            "system:get-running-processes" => {
                ensure!(args.is_empty(), "Unexpected argument");
                return Ok(
                    json!({"success":true, "processes":crate::game_process::running_names()?}),
                );
            }
            "download:cancel"
            | "me3:get-status"
            | "me3:get-latest"
            | "easytier-tool:get-status"
            | "easytier-tool:get-latest" => return self.tools(channel, args),
            "i18n:get-language" => return Ok(json!({"language":settings::language(root)})),
            "misc:search-record" => {
                ensure!(args.len() == 1, "Invalid record query");
                let query = strval(v)?;
                let _search = self
                    .record_query
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("Search already running / 已有查询正在进行"))?;
                {
                    let _guard = self.lock()?;
                    self.current("nightreign")?;
                }
                return crate::records::search(query);
            }
            "games:invoke" => {
                let id = strval(v)?;
                let name = strval(extra)?;
                let a = arg(args, 2).as_array().context("Invalid request")?;
                ensure!(a.len() <= 48, "Invalid arguments");
                let op = arg(a, 0);
                if name == "game:library" && op == "nexus-check" && arg(a, 2) == true {
                    ensure!(a.len() == 3 && arg(a, 1).is_null(), "Invalid startup check");
                    return self.startup.run(self, id).map(ok);
                }
                if name == "game:job" && op != "run" {
                    return self.jobs.control(id, a).map(ok);
                }
                if name == "game:manager" && op == "unwatch-inventory" {
                    self.watch.stop(strval(arg(a, 1))?);
                    return Ok(ok(json!(true)));
                }
                if name == "game:cover"
                    && matches!(op.as_str(), Some("read" | "retry" | "thumbnail"))
                {
                    let active = self.current(id)?;
                    let g = if op == "thumbnail" {
                        self.game(strval(arg(a, 1))?)?
                    } else {
                        active
                    };
                    return covers::get(&g, op == "thumbnail").map(ok);
                }
                let _guard = self.lock()?;
                let g = self.current(id)?;
                return self.scoped(&g, name, a);
            }
            "launch:log" => return self.sessions.read(&self.game(strval(v)?)?, extra).map(ok),
            "launch:open-log" => {
                let data = self.sessions.read(&self.game(strval(v)?)?, &Value::Null)?;
                let path = Path::new(
                    data["logPath"]
                        .as_str()
                        .context("No launch log yet / 暂无启动日志")?,
                );
                let folder = extra.as_bool().context("Invalid log action")?;
                open::that(if folder { path.parent().unwrap() } else { path })?;
                return Ok(json!({"success":true}));
            }
            "shell:open-external" => return settings::open_web(strval(v)?),
            _ => {}
        }
        let _guard = self.lock()?;
        match channel {
            "i18n:set-language" => settings::set_language(root, strval(v)?),
            "config:check-system" | "config:get-software-paths" => {
                ensure!(args.is_empty(), "Unexpected argument");
                if channel == "config:check-system" {
                    Ok(crate::system_info::status(
                        settings::language(root) == "en_US",
                    ))
                } else {
                    let probe = self.tools("me3:get-status", &[])?;
                    Ok(crate::system_info::software(root, &probe))
                }
            }
            "config:fix-system" => {
                ensure!(
                    args.len() == 1 && v == "vcredist",
                    "Only the VC++ runtime page is available / 仅支持打开 VC++ 运行库页面"
                );
                let mut result = self.tools("vcredist:fix", &[])?;
                if result["success"] == true {
                    result["message"] =
                        json!("Microsoft runtime page opened / 已打开微软运行库页面");
                }
                Ok(result)
            }
            "system:cleanup-processes" => {
                ensure!(
                    args.len() == 2,
                    "Select a tracked launch / 请在控制台选择正在运行的加载器"
                );
                let game = self.current(strval(v)?)?;
                self.sessions.stop(
                    &game.id,
                    strval(extra)?,
                    settings::language(root) == "en_US",
                )
            }
            "me3:cancel-installer" => {
                ensure!(
                    args.len() == 1 && v.is_string(),
                    "Invalid installer selection"
                );
                nmodm_tools::clear_installer_choice();
                Ok(json!({"success":true}))
            }
            "me3:run-installer" | "me3:download-portable" => {
                ensure!(
                    args.len() == usize::from(channel == "me3:run-installer"),
                    "Invalid ME3 request"
                );
                ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                crate::game_process::ensure_stopped(root)?;
                self.tools(channel, args)
            }
            "network:status" | "network:optimize" | "network:restore" => {
                self.current("nightreign")?;
                if channel != "network:status" {
                    ensure!(
                        !self.sessions.any() && !nmodm_rooms::running(),
                        "Stop the game and leave the room first / 请先退出游戏并断开房间连接"
                    );
                    crate::game_process::ensure_stopped(root)?;
                }
                crate::network::dispatch(root, channel, args, settings::language(root) == "en_US")
            }
            "games:get" => games::registry(root).map(ok),
            "app:shortcut-review" => self.shortcuts.review(self, &self.resources).map(ok),
            "app:shortcut-launch" => {
                let (p, stamp) = self.shortcuts.approve(self, strval(v)?)?;
                self.launch(
                    &p,
                    launcher::Request {
                        approval: Some(&stamp),
                        ..Default::default()
                    },
                )
                .map(ok)
            }
            "app:shortcut-cancel" => {
                self.shortcuts.cancel(strval(v)?);
                Ok(ok(Value::Null))
            }
            "misc:repair-backup-config" => {
                self.current("nightreign")?;
                ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                ensure!(
                    args.len() == 1 && strval(v)?.len() == 64,
                    "Review settings again / 请重新检查备份设置"
                );
                self.saves(channel, args)
            }
            "backup:run"
            | "misc:load-backup-config"
            | "misc:save-backup-config"
            | "misc:list-backups"
            | "misc:review-backup"
            | "misc:delete-backup"
            | "misc:restore-backup"
            | "misc:convert-save" => self.saves(channel, args),
            "download:cleanup-incomplete" | "vcredist:fix" => self.tools(channel, args),
            "easytier-tool:download" => {
                let _lock = nmodm_rooms::block_starts();
                ensure!(
                    !nmodm_rooms::running(),
                    "Stop EasyTier before updating / 更新前请先退出组网"
                );
                self.tools(channel, args)
            }
            ch if ch.starts_with("easytier:") => {
                let events = self.events.clone();
                let notify: nmodm_rooms::Emitter = std::sync::Arc::new(move |name, data| {
                    let _ = events.emit(name, json!([data]));
                });
                nmodm_rooms::dispatch(root, ch, args, notify).map_err(anyhow::Error::msg)
            }
            ch if ch.starts_with("me3:") => self.tools(ch, args),
            "games:select" => {
                let updated = games::update(root, "select", v, extra)?;
                self.reset_selection();
                Ok(ok(updated))
            }
            "esl:locate-save" => {
                ensure!(args.is_empty(), "Unexpected argument");
                self.current("nightreign")?;
                Ok(crate::system_info::locate_id(
                    settings::language(root) == "en_US",
                ))
            }
            "misc:open-gamepad-guide" | "misc:fix-controller" => {
                ensure!(args.is_empty(), "Unexpected argument");
                self.current("nightreign")?;
                self.events.emit("desktop:gamepad-guide", json!([]))?;
                Ok(
                    json!({"success":true,"message":"Controller guide requested / 已请求显示手柄指南"}),
                )
            }
            "misc:check-seamless-update" | "misc:download-seamless-update" => {
                let p = self.current("nightreign")?.active()?;
                ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                library::recover_bound(&p, false, self.sessions.active(&p.game.id))?;
                self.seamless.action(&p, channel, args)
            }
            "games:save-path" => games::update(root, "save-path", v, extra).map(ok),
            "games:browse" => browse_game(&self.game(strval(v)?)?),
            "config:get-game-path" => Ok(json!(self.game("nightreign")?.game_path)),
            "nighter:is-installed"
            | "nighter:load-config"
            | "nighter:save-config"
            | "nighter:reset-config" => {
                let profile = self.current("nightreign")?.active()?;
                if matches!(channel, "nighter:save-config" | "nighter:reset-config") {
                    ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                    crate::game_process::ensure_title_stopped(&profile.game)?;
                }
                library::recover_bound(&profile, false, self.sessions.active(&profile.game.id))?;
                crate::nighter::dispatch(&profile, channel, args)
            }
            "config:get-game-info" | "mods:load-nrsc-settings" | "mods:save-nrsc-settings" => {
                let game = self.current("nightreign")?;
                if channel == "mods:save-nrsc-settings" {
                    ensure!(!self.sessions.any(), "Stop the game first / 请先退出游戏");
                    crate::game_process::ensure_title_stopped(&game)?;
                }
                crate::night::dispatch(root, channel, args)
            }
            "config:browse-game-path" => browse_game(&self.game("nightreign")?),
            "config:set-game-path" => {
                games::update(root, "save-path", &json!("nightreign"), v).map(ok)
            }
            "config:browse-save-file" | "misc:browse-backup-dir" => {
                let save = channel == "config:browse-save-file";
                let path = if save {
                    FileDialog::new()
                        .add_filter("Save", &["sl2", "bak"])
                        .pick_file()
                } else {
                    FileDialog::new().pick_folder()
                };
                if let Some(path) = &path {
                    self.permit(if save { "save" } else { "backup" }, path)?
                }
                Ok(json!({"success":true,"path":path}))
            }
            "quick-launch:run" | "quick-launch:launch-preset" => {
                let p = self.current("nightreign")?.active()?;
                library::recover_bound(&p, false, self.sessions.active(&p.game.id))?;
                self.legacy_launch(&p, channel, args)
            }
            "quick-launch:get-params" => {
                ensure!(args.is_empty(), "Invalid launch options request");
                self.current("nightreign")?;
                settings::flag_editor(root)
            }
            "quick-launch:save-params" => {
                ensure!(
                    args.len() == 2,
                    "Read launch options again / 请重新读取启动参数"
                );
                self.current("nightreign")?;
                settings::save_flag_editor(root, v, strval(extra)?)
            }
            "quick-launch:scan-presets"
            | "quick-launch:save-preset"
            | "quick-launch:delete-preset" => {
                let p = self.current("nightreign")?.active()?;
                library::recover_bound(&p, false, self.sessions.active(&p.game.id))?;
                if channel == "quick-launch:scan-presets" {
                    return crate::presets::legacy_list(&p);
                }
                ensure!(
                    !self.sessions.active(&p.game.id),
                    "Engine is running / 引擎运行中"
                );
                match channel {
                    "quick-launch:save-preset" => crate::presets::save_legacy(&p, v),
                    "quick-launch:delete-preset" => {
                        crate::presets::delete_legacy(&p, strval(v)?, extra)
                    }
                    _ => bail!("Unknown preset operation"),
                }
            }
            ch if ch.starts_with("mods:") => {
                let g = self.current("nightreign")?;
                self.scoped(&g, channel, args)
            }
            _ => bail!("Unavailable in this build / 此版本暂不支持 {channel}"),
        }
    }
    fn legacy_launch(&self, p: &Profile, channel: &str, args: &[Value]) -> Result<Value> {
        ensure!(
            !self.sessions.active(&p.game.id),
            "Engine is running / 引擎运行中"
        );
        let approved =
            crate::review::legacy(p, &self.resources, channel, args, |title, detail| {
                rfd::MessageDialog::new()
                    .set_title(title)
                    .set_description(detail)
                    .set_buttons(rfd::MessageButtons::YesNo)
                    .show()
                    == rfd::MessageDialogResult::Yes
            })?;
        let Some((target, stamp)) = approved else {
            return Ok(
                json!({"success":false,"cancelled":true,"error":"Launch cancelled / 已取消启动"}),
            );
        };
        let info = self.launch(
            &target.profile,
            launcher::Request {
                label: target.label.as_deref(),
                flags: target.flags.as_ref(),
                approval: Some(&stamp),
                selection: None,
            },
        )?;
        Ok(json!({"success":true,"data":info,"message":"Launch submitted / 已提交启动请求"}))
    }
    fn launch(&self, p: &Profile, request: launcher::Request<'_>) -> Result<Value> {
        let mut warning = None;
        let mut info = launcher::start(&self.sessions, p, &self.resources, request, || {
            let result = self.saves("backup:auto", &[])?;
            ensure!(
                result["success"] == true,
                "Automatic backup failed / 自动备份失败，已暂停启动。{}",
                result["error"].as_str().unwrap_or_default()
            );
            warning = result["warning"].as_str().map(str::to_owned);
            Ok(())
        })?;
        if let Some(note) = warning {
            let notes = info["warning"]
                .as_str()
                .map_or(note.clone(), |other| format!("{other}\n{note}"));
            info["warning"] = json!(notes);
        }
        Ok(info)
    }
    fn scoped(&self, g: &Game, ch: &str, a: &[Value]) -> Result<Value> {
        let v = arg(a, 0);
        let x = arg(a, 1);
        let root = g.root.as_path();
        if ch == "game:cover" {
            return covers::change(g, strval(v)?).map(ok);
        }
        if ch == "game:catalog" {
            let op = strval(v)?;
            if op == "modes" {
                let reg = games::registry(root)?;
                let mut map = json!({});
                for id in games::game_ids(&reg) {
                    map[&id] = json!(
                        Game::new(root, &reg, &id)
                            .and_then(|g| g.mode())
                            .unwrap_or_else(|_| "unknown".into())
                    )
                }
                return Ok(ok(map));
            }
            ensure!(
                matches!(op, "remove" | "add" | "restore" | "repair-cli"),
                "Unknown game edit"
            );
            return games::update(root, op, x, &Value::Null).map(ok);
        }
        if ch == "game:arrange" {
            return games::update(root, "arrange", v, x).map(ok);
        }
        if ch == "game:manager"
            && matches!(
                v.as_str(),
                Some("settings" | "preferences" | "settings-browse")
            )
        {
            let prefs = match strval(v)? {
                "settings" => settings::read_settings(g)?,
                "preferences" => settings::update(g, strval(x)?, arg(a, 2), false)?,
                _ => settings::browse(g, strval(x)?)?,
            };
            if let Some(zoom) = prefs["manager"]["zoom"].as_f64()
                && let Some(win) = self.events.window()
            {
                win.set_zoom(zoom / 100.0)?
            }
            return Ok(ok(prefs));
        }
        let p = g.active()?;
        let managing_binding = matches!(
            ch,
            "game:profiles-list" | "game:profiles-read" | "game:profiles-activate"
        ) || (ch == "game:manager"
            && matches!(
                v.as_str(),
                Some("profile" | "profile-reset" | "profile-folder")
            ));
        let running = self.sessions.active(&g.id);
        library::recover_bound(&p, managing_binding, running)?;
        if let Some(op) = ch.strip_prefix("game:profiles-") {
            ensure!(
                !running || matches!(op, "list" | "read" | "export"),
                "Engine is running / 引擎运行中"
            );
            if op == "activate" {
                library::recover_bound(&g.profile(strval(v)?)?, false, running)?
            }
            if matches!(op, "read" | "copy" | "export" | "delete") && v != &p.id {
                let selected = g.profile(strval(v)?)?;
                library::recover_bound(&selected, op == "read", running)?;
            }
            let result = profiles::action(g, op, a)?;
            if op == "activate" || (matches!(op, "create" | "copy") && result["active"] == true) {
                self.reset_selection();
            }
            if matches!(op, "export" | "import") && result.is_null() {
                return Ok(json!({"success":true,"canceled":true}));
            }
            return Ok(ok(result));
        }
        if ch.starts_with("mods:") {
            return mods(&p, ch, a, running);
        }
        if ch == "game:presets-launch" {
            return self.legacy_launch(&p, ch, a);
        }
        if let Some(op) = ch.strip_prefix("game:presets-") {
            ensure!(
                !running || matches!(op, "list" | "editor"),
                "Engine is running / 引擎运行中"
            );
            return crate::presets::action(&p, op, v, x).map(ok);
        }
        let out = match ch {
            "game:workspace" => p.workspace()?,
            "game:open-mods" => {
                dir(&p.mods)?;
                settings::reveal(&p.mods, true)?
            }
            "game:set-mode" => {
                ensure!(
                    !running && !g.night() && (v == "steam" || v == "custom"),
                    "Invalid launch mode / 启动模式不可用"
                );
                if a.len() == 1 {
                    write(&g.ws.join("launch-mode.json"), v)?;
                    json!(true)
                } else {
                    ensure!(
                        a.len() == 2 && v == "custom" && x.is_string(),
                        "Invalid game selection"
                    );
                    games::update(root, "use-executable", &json!(g.id), x)?
                }
            }
            "game:engine" | "game:diagnostics" | "game:trial" | "game:vault" => {
                ensure!(
                    v == &p.id,
                    "Active profile changed / 当前方案已改变，请刷新"
                );
                match ch {
                    "game:engine" => {
                        ensure!(
                            !running || x["op"] == "status",
                            "Engine is running / 引擎运行中"
                        );
                        launcher::engine(&p, &self.resources, x)?
                    }
                    "game:diagnostics" => {
                        launcher::diagnostics(&p, &self.resources, strval(x)?, arg(a, 2))?
                    }
                    "game:trial" => self.launch(
                        &p,
                        launcher::Request {
                            selection: Some(x),
                            ..Default::default()
                        },
                    )?,
                    _ => library::vault(self, &p, x, None)?,
                }
            }
            "game:launch-review" => {
                ensure!(
                    !running && v == &p.id,
                    "Active profile changed or running / 当前方案已改变或正在运行"
                );
                self.reviews.review(&p, &self.resources, x)?
            }
            "game:launch-cancel" => {
                self.reviews.cancel(strval(v)?);
                Value::Null
            }
            "game:launch" => {
                ensure!(
                    v == &p.id,
                    "Active profile changed / 当前方案已改变，请刷新"
                );
                let (target, stamp) = self.reviews.consume(&p, strval(x)?)?;
                self.launch(
                    &target.profile,
                    launcher::Request {
                        label: target.label.as_deref(),
                        flags: target.flags.as_ref(),
                        approval: Some(&stamp),
                        selection: None,
                    },
                )?
            }
            "game:manager" => self.manager(&p, a, running)?,
            "game:library" => library::action(self, &p, a, None)?,
            "game:job" => self.jobs.run(&g.id, strval(x)?, |job| {
                library::action(self, &p, a.get(2..).unwrap_or_default(), Some(job))
            })?,
            _ => bail!("Unknown game operation / 未知游戏操作 {ch}"),
        };
        Ok(ok(out))
    }
    fn manager(&self, p: &Profile, a: &[Value], running: bool) -> Result<Value> {
        let g = &p.game;
        let op = strval(arg(a, 0))?;
        let v = arg(a, 1);
        let extra = arg(a, 2);
        if v != &p.id {
            match op {
                "profile" | "profile-folder" | "profile-reset" => {
                    library::recover_bound(&g.profile(strval(v)?)?, true, running)?;
                }
                "profile-save" | "profile-preview" | "requirements" => {
                    library::recover_bound(&g.profile(strval(v)?)?, false, running)?;
                }
                _ => {}
            }
        }
        ensure!(
            !running
                || !matches!(
                    op,
                    "profile-save"
                        | "profile-reset"
                        | "profile-folder"
                        | "inventory-save"
                        | "inventory-prioritize"
                ),
            "Engine is running / 引擎运行中"
        );
        match op {
            "watch-inventory" => Ok(json!(if self.events.window().is_some() {
                self.watch
                    .start(&self.events, p, strval(v)?)
                    .unwrap_or(false)
            } else {
                false
            })),
            "reveal-item" => {
                ensure!(
                    v["profileId"] == p.id && inventory::revision(p)? == v["revision"],
                    "Profile changed / 方案已改变"
                );
                let kind = strval(&v["kind"])?;
                ensure!(matches!(kind, "packages" | "natives"), "Unknown Mod type");
                let state = inventory::scan(p)?;
                let field = if kind == "packages" { "source" } else { "path" };
                let row = fields(&state, kind)?
                    .iter()
                    .find(|item| item[field] == v["item"] && item["isExternal"] == v["external"])
                    .context("Mod missing / 找不到该 Mod")?;
                let path = crate::codec::path_for(&p.mods, kind, row)?;
                ensure!(exists(&path)?, "Mod missing / 找不到该 Mod");
                settings::reveal(&path, true)
            }
            "reveal-profile" => {
                inventory::ensure_profile(p)?;
                settings::reveal(&p.path, false)
            }
            "app-release" => settings::open_web("https://github.com/LuneInk/nmodm/releases"),
            "me3-status" | "me3-versions" | "app-latest" => self.tools("game:manager", a),
            "me3-version" => {
                ensure!(!self.sessions.any(), "Engine is running / 引擎运行中");
                crate::game_process::ensure_stopped(&p.root)?;
                let result = self.tools("game:manager", a)?;
                ensure!(
                    result["success"] == true,
                    "{}",
                    result["error"]
                        .as_str()
                        .unwrap_or("Download failed / 下载失败")
                );
                settings::update(g, "manager", &json!({"source":"portable"}), false)
            }
            "profile" => profiles::editor(&g.profile(strval(v)?)?),
            "requirements" => crate::bindings::requirements(&g.profile(strval(v)?)?),
            "bind" => {
                ensure!(
                    !running && v == &p.id,
                    "Activate this profile first / 请先启用此方案"
                );
                inventory::ensure_editable(p)?;
                crate::game_process::ensure_title_stopped(&p.game)?;
                crate::bindings::bind(p, extra)
            }
            "profile-save" | "profile-preview" => profiles::save_editor(
                &g.profile(strval(v)?)?,
                extra,
                arg(a, 3),
                op == "profile-preview",
            ),
            "profile-compare" => profiles::compare(g, strval(v)?, strval(extra)?),
            "profile-folder" | "profile-reset" => {
                let folder = if op == "profile-folder" {
                    let Some(folder) = FileDialog::new().pick_folder() else {
                        return Ok(Value::Null);
                    };
                    Some(folder)
                } else {
                    None
                };
                profiles::set_folder(&g.profile(strval(v)?)?, folder, extra)
            }
            "inventory-stamp" => inventory::stamp(p, &inventory::revision(p)?).map(Value::String),
            "inventory" => inventory::result(p),
            "inventory-prioritize" => inventory::prioritize(p, &self.resources, v),
            "inventory-save" => inventory::save_inventory(p, extra, strval(v)?),
            _ => bail!("Unknown manager operation / 未知管理操作 {op}"),
        }
    }
}
fn mods(p: &Profile, ch: &str, a: &[Value], running: bool) -> Result<Value> {
    let v = arg(a, 0);
    match ch {
        "mods:scan" => return Ok(json!({"success":true,"mods":inventory::scan(p)?["packages"]})),
        "mods:scan-natives" => {
            return Ok(json!({"success":true,"natives":inventory::scan(p)?["natives"]}));
        }
        "mods:scan-conflicts" => {
            return Ok(json!({"success":true,"result":inventory::conflicts(p)?}));
        }
        "mods:preview-config" => return Ok(json!({"content":inventory::profile_content(p)?})),
        _ => ensure!(!running, "Engine running / 引擎运行中"),
    }
    match ch {
        "mods:add-external" | "mods:add-native" => {
            let folder = ch == "mods:add-external";
            let selected = if folder {
                FileDialog::new().pick_folder()
            } else {
                FileDialog::new().add_filter("DLL", &["dll"]).pick_file()
            };
            let Some(path) = selected else {
                return Ok(json!({"success":false,"canceled":true}));
            };
            inventory::add_external(p, &path, folder)?;
        }
        "mods:remove-external-mod" => inventory::unlink(p, strval(v)?, "packages")?,
        "mods:remove-external-native" => inventory::unlink(p, strval(v)?, "natives")?,
        "mods:save-config" => {
            inventory::save_inventory(
                p,
                &json!({"packages":v["mods"],"natives":v["natives"]}),
                strval(&v["revision"])?,
            )?;
        }
        "mods:clear-config" => {
            let rev = inventory::revision(p)?;
            let mut state = inventory::scan(p)?;
            for k in crate::codec::KINDS {
                for item in crate::codec::list(&mut state[k])? {
                    item["enabled"] = json!(false);
                    if k == "natives" {
                        item["loadEarly"] = json!(false)
                    }
                    for (_, name) in crate::codec::RULES {
                        crate::codec::remove_key(item, name);
                    }
                }
            }
            inventory::save(p, &state, &rev)?;
        }
        _ => bail!("Unknown mod operation / 未知操作 {ch}"),
    }
    Ok(json!({"success":true}))
}
