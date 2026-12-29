//! No desktop interaction, real game or loader. Both processes use the
//! repository's inert test program in private temporary directories only.
use super::*;
use crate::games;
use std::{fs, os::windows::process::CommandExt, time::Instant};
use tempfile::tempdir;

fn reject_without_prompt(sessions: &Sessions, game: &str, id: &str) {
    assert!(
        sessions
            .stop_with(game, id, false, |_| panic!("unexpected confirmation"))
            .is_err()
    );
}

#[test]
fn stale_preparing_or_forged_log_never_grants_control() -> Result<()> {
    let root = tempdir()?;
    let game = Game::new(root.path(), &games::registry(root.path())?, "nightreign")?;
    let sessions = Sessions::default();
    let log = sessions.begin(&game, None)?;
    let id = strval(&log.data["runId"])?;
    reject_without_prompt(&sessions, &game.id, id);
    reject_without_prompt(&sessions, &game.id, "123");
    let mut forged = log.data.clone();
    forged["state"] = json!("running");
    forged["engine"] = json!("me3");
    forged["canStop"] = json!(true);
    write(&log.index, &forged)?;
    assert_eq!(sessions.read(&game, &Value::Null)?["canStop"], false);
    reject_without_prompt(&sessions, &game.id, id);
    let other = Sessions::default();
    let view = other.read(&game, &Value::Null)?;
    assert_eq!(view["state"], "untracked");
    assert_eq!(view["canStop"], false);
    reject_without_prompt(&other, &game.id, id);
    Ok(())
}

fn wait_for(ready: impl Fn() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "fixture timed out"
        );
        std::thread::sleep(Duration::from_millis(12));
    }
}

struct Probe<'a> {
    sessions: &'a Sessions,
    game: &'a Game,
    folder: PathBuf,
}
impl<'a> Probe<'a> {
    fn start(
        sessions: &'a Sessions,
        game: &'a Game,
        label: &str,
        engine: &str,
        probe: &Path,
    ) -> Result<Self> {
        let folder = game.root.join(label);
        dir(&folder)?;
        // Identical executable names deliberately exercise handle isolation.
        let exe = folder.join("inert-probe.exe");
        fs::copy(probe, &exe)?;
        atomic(&folder.join("nmodm-fixture"), b"fixture")?;
        sessions.start(game, None, || {
            Ok(json!({
                "engine":engine, "executable":exe, "cwd":folder, "args":[], "warnings":[]
            }))
        })?;
        let child = Self {
            sessions,
            game,
            folder,
        };
        wait_for(|| child.folder.join("observed").is_file() || !sessions.active(&game.id));
        ensure!(sessions.active(&game.id), "inert probe failed");
        Ok(child)
    }
    fn log(&self) -> Value {
        self.sessions.read(self.game, &Value::Null).unwrap()
    }
    fn id(&self) -> String {
        self.log()["runId"].as_str().unwrap().to_owned()
    }
    fn release(&self) {
        fs::write(self.folder.join("release"), b"done").unwrap();
        wait_for(|| !self.sessions.active(&self.game.id));
    }
}
impl Drop for Probe<'_> {
    fn drop(&mut self) {
        // An unsuccessful assertion must not leave a test child running.
        let _ = fs::write(self.folder.join("release"), b"done");
    }
}

#[test]
fn only_the_confirmed_live_child_can_stop_and_a_replayed_request_is_inert() -> Result<()> {
    let root = tempdir()?;
    let probe = root.path().join("inert-probe.exe");
    let compiled = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .arg("--edition=2024")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/engine_probe.rs"))
        .arg("-o")
        .arg(&probe)
        .current_dir(root.path())
        .creation_flags(0x08000000)
        .output()?;
    ensure!(
        compiled.status.success(),
        "{}",
        String::from_utf8_lossy(&compiled.stderr)
    );
    let reg = games::registry(root.path())?;
    let game = Game::new(root.path(), &reg, "nightreign")?;
    let other = Game::new(root.path(), &reg, "elden-ring")?;
    let sessions = Sessions::default();
    let first = Probe::start(&sessions, &game, "第一轮 临时", "me3", &probe)?;
    let unrelated = Probe::start(&sessions, &other, "其他游戏", "yafsml", &probe)?;
    let original = first.id();
    assert_eq!(first.log()["canStop"], true);
    reject_without_prompt(&sessions, &other.id, &original);
    reject_without_prompt(&sessions, &game.id, &unrelated.id());
    let cancelled = sessions.stop_with(&game.id, &original, false, |engine| {
        assert_eq!(engine, "ME3");
        assert_eq!(first.log()["canStop"], false);
        reject_without_prompt(&sessions, &game.id, &original);
        false
    })?;
    assert_eq!(cancelled["cancelled"], true);
    assert_eq!(first.log()["canStop"], true);

    // Let the original exit normally, then start another launch while its old
    // confirmation dialog is still pending. Approval must not reach that run.
    let mut replacement = None;
    let stale = sessions.stop_with(&game.id, &original, false, |_| {
        first.release();
        assert_eq!(first.log()["exitCode"], 0);
        replacement =
            Some(Probe::start(&sessions, &game, "第二轮 临时", "yafsml", &probe).unwrap());
        true
    });
    assert!(stale.is_err());
    let replacement = replacement.unwrap();
    let new_id = replacement.id();
    assert_ne!(original, new_id);
    reject_without_prompt(&sessions, &game.id, &original);
    assert_eq!(replacement.log()["canStop"], true);

    let accepted = sessions.stop_with(&game.id, &new_id, true, |engine| {
        assert_eq!(engine, "YAFSML");
        true
    })?;
    assert_eq!(accepted["success"], true);
    assert_eq!(accepted["runId"], new_id);
    reject_without_prompt(&sessions, &game.id, &new_id);
    wait_for(|| !sessions.active(&game.id));
    let stopped = replacement.log();
    assert_eq!(stopped["state"], "exited");
    assert_eq!(stopped["stoppedByUser"], true);
    assert_eq!(stopped["canStop"], false);
    assert!(stopped["error"].is_null());
    reject_without_prompt(&sessions, &game.id, &new_id);
    assert_eq!(unrelated.log()["canStop"], true);
    unrelated.release();
    assert_eq!(unrelated.log()["exitCode"], 0);
    assert!(unrelated.log()["stoppedByUser"].is_null());
    assert!(!sessions.any());
    Ok(())
}
