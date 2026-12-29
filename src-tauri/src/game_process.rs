//! A loader may hand off to the game and exit. Use a fresh, read-only process
//! snapshot before a restore, launch or in-place update, even after a restart.
use crate::{games, storage};
use anyhow::{Result, anyhow, ensure};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const RUNNING: &str = "Exit the game before continuing / 游戏仍在运行，请完全退出游戏后再继续";
const UNVERIFIED: &str = "Cannot verify that the game has exited. Close the game and retry / 无法确认游戏已退出，请完全关闭游戏后重试";

/// A missing path on a built-in title means its installation is not pinned
/// (e.g. Steam discovers it at launch). A matching name must then suffice.
#[derive(Default)]
struct Targets(BTreeMap<String, Vec<Option<String>>>);

fn image_key(path: &Path, name: &str) -> Option<String> {
    storage::absolute_syntax(path).ok()?;
    (path.file_name()?.to_str()?.to_lowercase() == name).then(|| storage::path_key(path))
}

impl Targets {
    fn load(root: &Path) -> Result<Self> {
        Self::load_for(root, None)
    }

    fn load_for(root: &Path, selected: Option<&str>) -> Result<Self> {
        let reg = games::registry(root)?;
        let mut targets = Self::default();
        let path = |id: &str| {
            reg["installations"][id]["executablePath"]
                .as_str()
                .map(Path::new)
        };
        for game in &games::GAMES {
            if selected.is_some_and(|id| id != game.id) {
                continue;
            }
            // A custom path left in the registry is not authoritative once
            // the user switches back to Steam discovery.
            let key = path(game.id)
                .and_then(|p| image_key(p, game.exe))
                .filter(|_| {
                    games::Game::new(root, &reg, game.id)
                        .and_then(|game| game.mode())
                        .is_ok_and(|mode| mode == "custom")
                });
            targets.0.entry(game.exe.into()).or_default().push(key);
        }
        if let Some(custom) = reg["customGames"].as_array() {
            for game in custom {
                let id = storage::strval(&game["id"])?;
                if selected.is_some_and(|wanted| wanted != id) {
                    continue;
                }
                let name = storage::strval(&game["executable"])?.to_lowercase();
                // An arbitrary custom filename alone does not authorize any
                // image query. Only registered game paths are considered.
                let key = path(id).and_then(|p| image_key(p, &name));
                // For a write to this particular title, an unbound matching
                // process is enough to refuse. Never query its image by name.
                if key.is_some() || selected.is_some() {
                    targets.0.entry(name).or_default().push(key);
                }
            }
        }
        ensure!(selected.is_none() || !targets.0.is_empty(), UNVERIFIED);
        Ok(targets)
    }

    fn inspect(&self, name: &str, image: impl FnOnce() -> Option<PathBuf>) -> Result<()> {
        let name = name.to_lowercase();
        let Some(registered) = self.0.get(&name) else {
            return Ok(());
        };
        ensure!(!registered.contains(&None), RUNNING);
        // Access denied, a process that exited during inspection, or a PID
        // reused for a different image cannot establish that it is safe.
        let key = image()
            .and_then(|p| image_key(&p, &name))
            .ok_or_else(|| anyhow!(UNVERIFIED))?;
        ensure!(!registered.contains(&Some(key)), RUNNING);
        Ok(())
    }
}

pub fn ensure_stopped(root: &Path) -> Result<()> {
    check_targets(Targets::load(root))
}

pub fn ensure_title_stopped(game: &games::Game) -> Result<()> {
    ensure_id_stopped(&game.root, &game.id)
}

pub(crate) fn ensure_id_stopped(root: &Path, id: &str) -> Result<()> {
    check_targets(Targets::load_for(root, Some(id)))
}

fn check_targets(targets: Result<Targets>) -> Result<()> {
    let targets = targets.map_err(|_| anyhow!(UNVERIFIED))?;
    snapshot(|name, image| targets.inspect(name, image))
}

// A user-requested status check lists only known base names. Never invoke
// the image lookup, return a PID, or treat a name as authority to stop it.
pub(super) fn running_names() -> Result<Vec<&'static str>> {
    const TOOLS: [&str; 6] = [
        "me3.exe",
        "me3-launcher.exe",
        "yafsml.exe",
        "winipbroadcast.exe",
        "easytier-core.exe",
        "steamclient_loader.exe",
    ];
    let mut names = Vec::new();
    snapshot(|name, _| {
        if let Some(known) = games::GAMES
            .iter()
            .map(|g| g.exe)
            .chain(TOOLS)
            .find(|item| item.eq_ignore_ascii_case(name))
            && !names.contains(&known)
        {
            names.push(known);
        }
        Ok(())
    })?;
    Ok(names)
}

#[cfg(not(any(windows, test)))]
fn snapshot(_visit: impl FnMut(&str, &dyn Fn() -> Option<PathBuf>) -> Result<()>) -> Result<()> {
    Err(anyhow!(UNVERIFIED))
}

#[cfg(all(windows, not(test)))]
use platform::snapshot;

#[cfg(all(windows, not(test)))]
mod platform {
    use super::*;
    use windows::{
        Win32::{
            Foundation::{CloseHandle, ERROR_NO_MORE_FILES, HANDLE},
            System::{
                Diagnostics::ToolHelp::{
                    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                    TH32CS_SNAPPROCESS,
                },
                Threading::{
                    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                    QueryFullProcessImageNameW,
                },
            },
        },
        core::PWSTR,
    };

    struct Owned(HANDLE);
    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: each successfully created or opened handle has one owner.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }

    fn image(pid: u32) -> Option<PathBuf> {
        // SAFETY: the handle is query-only, non-inherited and valid through
        // the call. The input length is the writable capacity in UTF-16 units.
        unsafe {
            let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
            let mut buffer = vec![0u16; 32_768];
            let mut len = buffer.len() as u32;
            QueryFullProcessImageNameW(
                process.0,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut len,
            )
            .ok()?;
            Some(String::from_utf16(buffer.get(..len as usize)?).ok()?.into())
        }
    }

    pub(super) fn snapshot(
        mut visit: impl FnMut(&str, &dyn Fn() -> Option<PathBuf>) -> Result<()>,
    ) -> Result<()> {
        // SAFETY: the owned snapshot lives through iteration and Windows
        // receives initialized storage sized for PROCESSENTRY32W.
        unsafe {
            let snapshot = Owned(
                CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).map_err(|_| anyhow!(UNVERIFIED))?,
            );
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            Process32FirstW(snapshot.0, &mut entry).map_err(|_| anyhow!(UNVERIFIED))?;
            loop {
                let name = entry
                    .szExeFile
                    .split(|c| *c == 0)
                    .next()
                    .unwrap_or_default();
                if let Ok(name) = String::from_utf16(name) {
                    visit(&name, &|| image(entry.th32ProcessID))?;
                }
                match Process32NextW(snapshot.0, &mut entry) {
                    Ok(()) => {}
                    Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => return Ok(()),
                    Err(_) => return Err(anyhow!(UNVERIFIED)),
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "game_process_tests.rs"]
mod tests;
#[cfg(test)]
pub(crate) use tests::queue_snapshot;
#[cfg(test)]
use tests::snapshot;
