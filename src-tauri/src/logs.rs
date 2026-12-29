use crate::{games::Game, storage::*};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use uuid::Uuid;

#[cfg(test)]
#[path = "log_stop_tests.rs"]
mod log_stop_tests;

#[derive(Default, Clone)]
pub struct Sessions(Arc<Mutex<HashMap<String, Run>>>);
const STALE: &str = "This loader is no longer running / 此次启动的加载器已退出或不再受跟踪";
struct Run {
    id: String,
    child: Option<Child>,
    engine: Option<&'static str>,
    confirming: bool,
    stopping: bool,
}
impl Run {
    fn running(&mut self) -> Result<&mut Child> {
        let child = self.child.as_mut().context(STALE)?;
        ensure!(!self.stopping && child.try_wait()?.is_none(), STALE);
        Ok(child)
    }
}
struct Log {
    sessions: Sessions,
    game: String,
    log: File,
    index: PathBuf,
    data: Value,
}
fn location(g: &Game) -> PathBuf {
    g.root.join("Logs").join("launch").join(&g.id)
}
fn logfile(folder: &Path, data: &Value) -> Result<PathBuf> {
    static NAME: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^\d{4}-[\dT-]+Z-[a-f0-9-]{36}\.log$").unwrap());
    let name = strval(&data["logName"])?;
    let id = uid(strval(&data["runId"])?)?;
    ensure!(
        NAME.is_match(name)
            && name.ends_with(&format!("-{id}.log"))
            && matches!(
                data["state"].as_str(),
                Some("preparing" | "running" | "exited" | "failed")
            ),
        "Invalid log index / 日志索引损坏"
    );
    let path = folder.join(name);
    safe(&path)?;
    Ok(path)
}
impl Sessions {
    pub fn active(&self, id: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id)
    }
    pub fn any(&self) -> bool {
        !self.0.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
    fn begin(&self, g: &Game, label: Option<&str>) -> Result<Log> {
        let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(
            !sessions.contains_key(&g.id),
            "Engine already running / 当前游戏引擎仍在运行，请先查看启动日志"
        );
        let id = Uuid::new_v4().to_string();
        let at = now();
        let name = format!("{}-{id}.log", at.replace([':', '.'], "-"));
        let folder = location(g);
        dir(&folder)?;
        let index = folder.join("latest.json");
        let path = folder.join(&name);
        safe(&path)?;
        let mut log = OpenOptions::new()
            .append(true)
            .create_new(true)
            .open(&path)?;
        writeln!(log, "[Nmodm] {at} {}\n[Nmodm] Preparing launch", g.id)?;
        let mut data = json!({"runId":id,"gameId":g.id,"startedAt":at,"endedAt":null,"state":"preparing","exitCode":null,"error":null,"logName":name,"logPath":path});
        if let Some(v) = label {
            data["presetName"] = json!(v)
        }
        write(&index, &data)?;
        sessions.insert(
            g.id.clone(),
            Run {
                id,
                child: None,
                engine: None,
                confirming: false,
                stopping: false,
            },
        );
        Ok(Log {
            sessions: self.clone(),
            game: g.id.clone(),
            log,
            index,
            data,
        })
    }
    /// Only called after an explicit launch. Child output has its own file handles
    /// so closing the manager will not invalidate stdout or stop the game.
    pub fn start(
        &self,
        g: &Game,
        label: Option<&str>,
        prepare: impl FnOnce() -> Result<Value>,
    ) -> Result<Value> {
        let mut log = self.begin(g, label)?;
        let result = prepare().and_then(|plan| log.spawn(&plan));
        match result {
            Err(err) => {
                log.finish(None, Some(err.to_string()));
                Err(err)
            }
            Ok(child) => {
                let id = log.data["runId"].clone();
                {
                    let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
                    let run = sessions.get_mut(&g.id).context(STALE)?;
                    run.engine = match log.data["engine"].as_str() {
                        Some("me3") => Some("ME3"),
                        Some("yafsml") => Some("YAFSML"),
                        _ => None,
                    };
                    run.child = Some(child);
                }
                log.data["state"] = json!("running");
                if let Err(e) = write(&log.index, &log.data) {
                    let _ = writeln!(log.log, "[Nmodm] Cannot update log index: {e}");
                }
                std::thread::spawn(move || log.observe());
                Ok(json!({"runId":id}))
            }
        }
    }
    pub fn stop(&self, game_id: &str, run_id: &str, en: bool) -> Result<Value> {
        self.stop_with(game_id, run_id, en, |engine| {
            let (title, detail) = if en {
                ("Stop this loader?", format!("Stop only the {engine} loader started by Nmodm for {game_id}? This may interrupt loading. The game may keep running."))
            } else {
                ("停止本次加载器？", format!("仅停止 Nmodm 为 {game_id} 启动的 {engine} 加载器。此操作可能中断加载，游戏仍可能继续运行。"))
            };
            rfd::MessageDialog::new()
                .set_title(title)
                .set_description(detail)
                .set_level(rfd::MessageLevel::Warning)
                .set_buttons(rfd::MessageButtons::YesNo)
                .show() == rfd::MessageDialogResult::Yes
        })
    }
    fn stop_with(
        &self,
        game_id: &str,
        run_id: &str,
        en: bool,
        confirm: impl FnOnce(&str) -> bool,
    ) -> Result<Value> {
        uid(run_id)?;
        let engine = {
            let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
            let run = sessions
                .get_mut(game_id)
                .filter(|r| r.id == run_id)
                .context(STALE)?;
            let engine = run.engine.context(STALE)?;
            ensure!(!run.confirming, "Confirmation pending / 正在等待确认");
            run.running()?;
            run.confirming = true;
            engine
        };
        // Never block the exit observer behind a dialog. The child may have
        // exited and another launch may have replaced it while the user read it.
        let accepted = confirm(engine);
        let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let run = sessions
            .get_mut(game_id)
            .filter(|r| r.id == run_id)
            .context(STALE)?;
        run.confirming = false;
        if !accepted {
            return Ok(
                json!({"success":false,"cancelled":true,"message":if en {"Cancelled"} else {"已取消"}}),
            );
        }
        // Child owns the original Windows process handle. Never reopen a PID,
        // walk descendants, parse a log for a target or look up a process name.
        run.running()?
            .kill()
            .context("Cannot stop loader / 无法停止加载器")?;
        run.stopping = true;
        let message = if en {
            "Stop requested. The game may keep running."
        } else {
            "已请求停止加载器，游戏可能仍在运行。"
        };
        Ok(json!({"success":true,"runId":run_id,"message":message}))
    }
    pub fn read(&self, g: &Game, cursor: &Value) -> Result<Value> {
        let folder = location(g);
        let mut data = read_or(&folder.join("latest.json"), Value::Null)?;
        if data.is_null() {
            return Ok(data);
        }
        ensure!(data["gameId"] == g.id, "Wrong log index");
        let path = logfile(&folder, &data)?;
        let mut file = File::open(&path)?;
        let meta = file.metadata()?;
        ensure!(meta.is_file() && !is_link(&meta), "Invalid log file");
        let len = meta.len();
        let cleared = if cursor.is_null() {
            0
        } else {
            let offset = cursor["offset"].as_u64().context("Invalid log cursor")?;
            if strval(&cursor["runId"])? == strval(&data["runId"])? && offset <= len {
                offset
            } else {
                0
            }
        };
        let start = cleared.max(len.saturating_sub(65536));
        file.seek(SeekFrom::Start(start))?;
        let mut output = vec![];
        file.take(len - start).read_to_end(&mut output)?;
        static ESC: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").unwrap());
        data["logPath"] = json!(path);
        data["outputBytes"] = json!(start + output.len() as u64);
        data["truncated"] = json!(start > cleared);
        data["text"] = json!(ESC.replace_all(&String::from_utf8_lossy(&output), ""));
        data.as_object_mut().unwrap().remove("logName");
        // Disk history, including an index from a previous app process, can
        // never grant a stop capability.
        data["canStop"] = json!(false);
        if matches!(data["state"].as_str(), Some("running" | "preparing")) {
            let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(run) = sessions.get_mut(&g.id).filter(|v| data["runId"] == v.id) {
                data["canStop"] = json!(
                    data["state"] == "running"
                        && run.engine.is_some()
                        && !run.confirming
                        && run.running().is_ok()
                );
            } else {
                data["state"] = json!("untracked");
            }
        }
        Ok(data)
    }
}
impl Log {
    fn observe(&mut self) {
        loop {
            let (result, stopped) = {
                let mut sessions = self.sessions.0.lock().unwrap_or_else(|e| e.into_inner());
                let Some(run) = sessions
                    .get_mut(&self.game)
                    .filter(|r| self.data["runId"] == r.id)
                else {
                    return;
                };
                let Some(child) = run.child.as_mut() else {
                    return;
                };
                (child.try_wait(), run.stopping)
            };
            match result {
                Ok(None) => std::thread::sleep(Duration::from_millis(150)),
                Ok(Some(status)) => {
                    if stopped {
                        self.data["stoppedByUser"] = json!(true);
                        let _ = writeln!(self.log, "[Nmodm] Loader stopped at user request");
                    }
                    self.finish(
                        status.code(),
                        (!stopped && !status.success())
                            .then(|| format!("Engine exited / 引擎退出 {status}")),
                    );
                    return;
                }
                Err(err) => {
                    self.finish(None, Some(err.to_string()));
                    return;
                }
            }
        }
    }
    fn spawn(&mut self, plan: &Value) -> Result<Child> {
        use std::os::windows::process::CommandExt;
        let exe = Path::new(strval(&plan["executable"])?);
        let cwd = Path::new(strval(&plan["cwd"])?);
        safe(exe)?;
        safe(cwd)?;
        ensure!(exe.is_file() && cwd.is_dir(), "Launch target unavailable");
        let args = fields(plan, "args")?
            .iter()
            .map(strval)
            .collect::<Result<Vec<_>>>()?;
        if args.len() > 100 {
            bail!("Too many arguments")
        }
        self.data["profilePath"] = plan["configPath"].clone();
        self.data["engine"] = plan["engine"].clone();
        // The engine still receives every argument. Avoid copying paths,
        // user-supplied flags or credentials into the manager's log header.
        let engine = match plan["engine"].as_str() {
            Some("me3") => "ME3",
            Some("yafsml") => "YAFSML",
            _ => "loader",
        };
        writeln!(
            self.log,
            "[Nmodm] engine={engine} argument_count={}\n",
            args.len()
        )?;
        for msg in fields(plan, "warnings")? {
            writeln!(self.log, "[Nmodm] {}", strval(msg)?)?;
        }
        Ok(Command::new(exe)
            .args(args)
            .current_dir(cwd)
            .env("NO_COLOR", "1")
            .env_remove("NMODM_SEAMLESS_TOKEN")
            .env_remove("YAFSML_CONFIG")
            .env_remove("YAFSML_HEAP_MAPPING_FILE")
            .env_remove("YAFSML_HEAP_MAPPING_NAME")
            .stdin(Stdio::null())
            .stdout(self.log.try_clone()?)
            .stderr(self.log.try_clone()?)
            .creation_flags(0x08000000)
            .spawn()?)
    }
    fn finish(&mut self, code: Option<i32>, error: Option<String>) {
        let state = if (code == Some(0) || self.data["stoppedByUser"] == true) && error.is_none() {
            "exited"
        } else {
            "failed"
        };
        let _ = writeln!(
            self.log,
            "\n[Nmodm] {state}, exit={code:?} {}",
            error.as_deref().unwrap_or("")
        );
        self.data["state"] = json!(state);
        self.data["exitCode"] = json!(code);
        self.data["endedAt"] = json!(now());
        self.data["error"] = json!(error);
        let _ = write(&self.index, &self.data);
    }
}
impl Drop for Log {
    fn drop(&mut self) {
        let mut sessions = self.sessions.0.lock().unwrap_or_else(|e| e.into_inner());
        if sessions
            .get(&self.game)
            .is_some_and(|run| self.data["runId"] == run.id)
        {
            sessions.remove(&self.game);
        }
    }
}
