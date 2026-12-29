//! A session owns a Child, never just a PID. Only a managed, verified installation can start.
//! Job handles terminate this application's own processes if the desktop host exits unexpectedly.
use crate::{
    config::Config,
    transport::{self, Managed, START_ERROR},
    Emitter, STORAGE,
};
use anyhow::{bail, ensure, Context, Result};
use nmodm_engines::files;
use serde_json::{json, Value};
use std::{
    io::Write,
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

const MISSING:&str="Install a verified EasyTier release from Tools. Saved rooms will be kept. / 请先在工具页安装可校验的 EasyTier 版本，已有房间将保留";
const BUSY: &str = "Stop the active EasyTier session first / 请先停止当前 EasyTier 会话";
const STOP_ERROR: &str =
    "Could not stop the managed EasyTier session / 无法停止本应用的 EasyTier 会话";
const STATE_ERROR: &str = "EasyTier status unavailable / 暂时无法读取 EasyTier 状态";
const STOPPED:&str="EasyTier exited. Check tool access, permissions and port availability. / EasyTier 已退出，请检查工具权限和端口占用";
const BLOCKED: &str = "EasyTier is busy or the manager is closing / 工具更新中或管理器正在关闭";

struct Session {
    serial: u64,
    process: Managed,
    emit: Emitter,
    cli: PathBuf,
    portal: String,
    _config: NamedTempFile,
}
struct Manager {
    active: Option<Session>,
    blocks: usize,
    serial: u64,
}
static MANAGER: Mutex<Manager> = Mutex::new(Manager {
    active: None,
    blocks: 0,
    serial: 0,
});
fn lock() -> MutexGuard<'static, Manager> {
    MANAGER.lock().unwrap_or_else(|e| e.into_inner())
}

#[must_use = "Keep this guard alive during shutdown and tool updates."]
pub struct StartBlock(());
pub fn block_starts() -> StartBlock {
    let mut manager = lock();
    manager.blocks += 1;
    StartBlock(())
}
impl Drop for StartBlock {
    fn drop(&mut self) {
        let mut manager = lock();
        manager.blocks = manager.blocks.saturating_sub(1);
    }
}

fn publish_end(session: Session, expected: bool) {
    let emit = session.emit.clone();
    drop(session);
    emit("easytier:status-changed", json!(false));
    if !expected {
        emit("easytier:log", json!(STOPPED));
    }
}

pub fn status() -> Result<bool> {
    let mut guard = lock();
    let Some(active) = guard.active.as_mut() else {
        return Ok(false);
    };
    if active
        .process
        .child
        .try_wait()
        .context(STATE_ERROR)?
        .is_none()
    {
        return Ok(true);
    }
    let ended = guard.active.take();
    drop(guard);
    if let Some(old) = ended {
        publish_end(old, false);
    }
    Ok(false)
}
pub fn running() -> bool {
    status().unwrap_or(true)
}
pub fn stop() -> std::result::Result<(), String> {
    let mut guard = lock();
    let Some(active) = guard.active.as_mut() else {
        return Ok(());
    };
    let child = &mut active.process.child;
    if child.try_wait().map_err(|_| STOP_ERROR)?.is_none() {
        if child.kill().is_err() && !matches!(child.try_wait(), Ok(Some(_))) {
            return Err(STOP_ERROR.into());
        }
        let start = Instant::now();
        while child.try_wait().map_err(|_| STOP_ERROR)?.is_none() {
            if start.elapsed() > Duration::from_secs(4) {
                return Err(STOP_ERROR.into());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    let ended = guard.active.take();
    drop(guard);
    if let Some(old) = ended {
        publish_end(old, true);
    }
    Ok(())
}

pub fn install_status(root: &Path) -> Result<Value> {
    let info = nmodm_tools::dispatch(root, root, "easytier-tool:get-status", &[], &mut |_, _| {})
        .ok()
        .context(MISSING)?;
    let has_release = files::inspect(&root.join("ESR/.nmodm-active.json"))
        .ok()
        .context(MISSING)?
        .is_some_and(|m| m.is_file());
    let installed = info["installed"] == true && has_release;
    let warning = if info["error"].is_string() || (info["installed"] == true && !has_release) {
        Some(MISSING)
    } else {
        None
    };
    Ok(
        json!({"success":true,"installed":installed,"version":if installed{info["version"].clone()}else{Value::Null},"error":warning}),
    )
}
fn verified_tool(root: &Path) -> Result<Option<PathBuf>> {
    let path = nmodm_tools::installed_easytier(root)
        .ok()
        .context(MISSING)?;
    let Some(exe) = path else { return Ok(None) };
    if !exe.starts_with(root.join("ESR/.nmodm-releases")) {
        return Ok(None);
    }
    ensure!(
        exe.file_name().is_some_and(|s| s == "easytier-core.exe"),
        MISSING
    );
    Ok(Some(exe))
}

fn watch(serial: u64) {
    loop {
        thread::sleep(Duration::from_millis(350));
        if !lock()
            .active
            .as_ref()
            .is_some_and(|current| current.serial == serial)
        {
            break;
        }
        if matches!(status(), Ok(false)) {
            break;
        }
    }
}

fn register(
    manager: &mut Manager,
    process: Managed,
    config: NamedTempFile,
    cli: PathBuf,
    portal: String,
    emit: Emitter,
) -> Result<()> {
    manager.serial = manager.serial.wrapping_add(1);
    let serial = manager.serial;
    thread::Builder::new()
        .name("managed-room".into())
        .spawn(move || watch(serial))
        .context(START_ERROR)?;
    manager.active = Some(Session {
        serial,
        process,
        emit,
        cli,
        portal,
        _config: config,
    });
    Ok(())
}

pub enum Intent {
    Start,
    ImportOnly,
    ImportAndStart,
}

pub fn start(
    root: &Path,
    config: &Config,
    emit: Emitter,
    persist: impl FnOnce() -> Result<()>,
    intent: Intent,
) -> Result<Value> {
    config.validate(true)?;
    ensure!(!status()?, BUSY);
    let mut manager = lock();
    ensure!(manager.blocks == 0, BLOCKED);
    ensure!(manager.active.is_none(), BUSY);
    // The UI can show a save-only prompt before an installation finishes.
    // Never silently upgrade that consent into starting a process.
    if matches!(intent, Intent::ImportOnly) {
        persist()?;
        return Ok(json!({"success":true,"saved":true,"running":false,
            "message":"Room saved. Start it manually when ready. / 房间已保存，可在准备好后手动启动"}));
    }
    let tool = verified_tool(root)?;
    persist()?;
    let Some(exe) = tool else {
        if matches!(intent, Intent::ImportAndStart) {
            return Ok(json!({"success":true,"saved":true,"running":false,
            "message":"Room saved. Install EasyTier from Tools before starting. / 房间已保存，请先在工具页安装 EasyTier"}));
        }
        bail!(MISSING);
    };
    // A fresh local portal for each session prevents accidental queries to an unrelated default instance.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).context(START_ERROR)?;
    let port = listener.local_addr().context(START_ERROR)?.port();
    let portal = format!("127.0.0.1:{port}");
    let mut file = tempfile::Builder::new()
        .prefix(".room-")
        .suffix(".toml")
        .tempfile_in(root.join("ESR"))
        .context(STORAGE)?;
    file.write_all(config.toml(port)?.as_bytes())
        .context(STORAGE)?;
    file.as_file_mut().sync_all().context(STORAGE)?;
    let mut cmd = transport::command(&exe)?;
    cmd.arg("--config-file")
        .arg(file.path())
        .args(["--rpc-portal", &portal]);
    drop(listener);
    let mut process = Managed::spawn(&mut cmd)?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(350) {
        ensure!(
            process.child.try_wait().context(START_ERROR)?.is_none(),
            START_ERROR
        );
        thread::sleep(Duration::from_millis(35));
    }
    register(
        &mut manager,
        process,
        file,
        exe.with_file_name("easytier-cli.exe"),
        portal,
        emit.clone(),
    )?;
    drop(manager);
    emit("easytier:status-changed", json!(true));
    Ok(
        json!({"success":true,"running":true,"message":"EasyTier process started / EasyTier 进程已启动"}),
    )
}

pub fn peers(root: &Path) -> Result<Vec<Value>> {
    if !status()? {
        return Ok(Vec::new());
    }
    let (serial, cli, portal) = {
        let guard = lock();
        let active = guard.active.as_ref().context(STATE_ERROR)?;
        (active.serial, active.cli.clone(), active.portal.clone())
    };
    let core = verified_tool(root)?.context(MISSING)?;
    ensure!(cli == core.with_file_name("easytier-cli.exe"), MISSING);
    let peers = transport::peer_snapshot(&cli, &portal)?;
    ensure!(
        status()? && lock().active.as_ref().is_some_and(|s| s.serial == serial),
        STATE_ERROR
    );
    Ok(peers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    // Only the unit-test harness itself can be used as a child in these fixtures.
    // No game, EasyTier binary, shell, driver or network is invoked.
    #[test]
    fn inert_child() {
        if let Ok(ms) = std::env::var("NMODM_TEST_HOLD") {
            thread::sleep(Duration::from_millis(ms.parse::<u64>().unwrap().min(5000)));
        }
    }
    fn child(ms: u64) -> Managed {
        let mut cmd = transport::command(&std::env::current_exe().unwrap()).unwrap();
        cmd.args(["--exact", "runtime::tests::inert_child"])
            .env("NMODM_TEST_HOLD", ms.to_string());
        Managed::spawn(&mut cmd).unwrap()
    }
    #[test]
    fn only_the_registered_child_stops_and_natural_exit_emits_safe_events() {
        let dir = tempfile::tempdir().unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let capture = events.clone();
        let emit: Emitter =
            Arc::new(move |key, payload| capture.lock().unwrap().push((key.to_owned(), payload)));
        let mut outside = child(5000);
        let add = |ms| {
            let tmp = NamedTempFile::new_in(dir.path()).unwrap();
            let path = tmp.path().to_owned();
            register(
                &mut lock(),
                child(ms),
                tmp,
                PathBuf::new(),
                String::new(),
                emit.clone(),
            )
            .unwrap();
            path
        };
        let first = add(5000);
        assert!(running());
        stop().unwrap();
        stop().unwrap();
        assert!(!first.exists());
        assert!(!running());
        assert!(outside.child.try_wait().unwrap().is_none());
        assert_eq!(events.lock().unwrap().len(), 1);
        let second = add(15);
        let start = Instant::now();
        while events.lock().unwrap().len() < 3 && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!running());
        assert!(!second.exists());
        let events = events.lock().unwrap();
        assert_eq!(events[0], ("easytier:status-changed".into(), json!(false)));
        assert_eq!(events[1], events[0]);
        assert_eq!(events[2], ("easytier:log".into(), json!(STOPPED)));
    }
}
