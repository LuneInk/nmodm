//! The startup preference covers all visible games. The renderer never sends
//! directory names or a credential and no game needs to become active.
use super::{Game, Profile, Runtime, games, library, profiles};
use crate::storage::{exists, read_or, same, volume_available};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct Checker {
    running: Mutex<()>,
    document: AtomicU64,
}
fn inventory_ids(reg: &Value) -> Vec<String> {
    reg["visibleGames"]
        .as_array()
        .map(|games| {
            games
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_else(|| games::game_ids(reg))
}

fn enabled(root: &Path) -> bool {
    read_or(&root.join("manager-preferences.json"), json!({}))
        .is_ok_and(|settings| settings["checkMods"] == true)
}

/// A background lookup is read-only until the approved metadata commit. Don't
/// run recovery on a disconnected disk or inside an interrupted installation.
fn candidate(root: &Path, id: &str) -> Result<Profile> {
    let reg = games::registry(root)?;
    ensure!(
        inventory_ids(&reg).iter().any(|item| item == id),
        "Game no longer visible"
    );
    let p = Game::new(root, &reg, id)?.active()?;
    ensure!(
        volume_available(&p.mods)? && exists(&p.mods)? && p.mods.is_dir(),
        "Unavailable library"
    );
    if !same(&p.mods, &p.default_mods) {
        profiles::check_folder(&p, &p.mods)?
    }
    ensure!(
        !exists(&p.ws.join("mod-vault/pending.json"))?
            && !exists(&p.mods.join(".nmodm/mod-vault/pending.json"))?,
        "Library busy"
    );
    Ok(p)
}
fn unchanged(root: &Path, expected: &Profile) -> bool {
    candidate(root, &expected.game.id).is_ok_and(|p| {
        p.id == expected.id && p.nexus == expected.nexus && same(&p.mods, &expected.mods)
    })
}

#[cfg(test)]
#[path = "startup_updates_tests.rs"]
mod tests;

type Progress<'a> = dyn FnMut(u64, u64) -> std::result::Result<(), String> + 'a;

impl Checker {
    pub(super) fn disconnect(&self) {
        self.document.fetch_add(1, Ordering::SeqCst);
    }
    pub(super) fn run(&self, host: &Runtime, id: &str) -> Result<Value> {
        self.run_with(
            host,
            id,
            || nmodm_community::account_generation(&host.root),
            |profile, progress| {
                let entries =
                    nmodm_community::startup_entries(&library::community(profile, &[], false))?;
                if entries.is_empty() {
                    return Ok(json!({"checked":0,"changed":[]}));
                }
                nmodm_community::check_updates(
                    &library::community(profile, &entries, false),
                    &Value::Null,
                    true,
                    progress,
                )
            },
        )
    }

    fn run_with<T: PartialEq>(
        &self,
        host: &Runtime,
        id: &str,
        generation: impl Fn() -> Option<T>,
        mut lookup: impl FnMut(&Profile, &mut Progress<'_>) -> std::result::Result<Value, String>,
    ) -> Result<Value> {
        let empty = || json!({"checked":0,"changed":[]});
        let Ok(_one) = self.running.try_lock() else {
            return Ok(empty());
        };
        let root = &host.root;
        let epoch = self.document.load(Ordering::SeqCst);
        let ids = {
            let _read = host.lock()?;
            host.current(id)?;
            if !enabled(root) {
                return Ok(empty());
            }
            inventory_ids(&games::registry(root)?)
        };
        let Some(account) = generation() else {
            return Ok(empty());
        };
        let active = || {
            self.document.load(Ordering::SeqCst) == epoch
                && enabled(root)
                && generation().as_ref() == Some(&account)
        };
        let mut changed = Vec::new();
        let mut checked = 0u64;
        for game in ids {
            if !active() {
                break;
            }
            let Ok(profile) = candidate(root, &game) else {
                continue;
            };
            let mut locked = None;
            let mut last = None::<Instant>;
            // HTTP reads and the shallow scan run outside the host mutex.
            // Serialize the small final publication with profile edits. The
            // provider then rechecks each binding while holding its own lock.
            let result = lookup(&profile, &mut |done, total| {
                let final_step = done == total;
                if !final_step && last.is_some_and(|t| t.elapsed() < Duration::from_millis(100)) {
                    return Ok(());
                }
                if final_step && locked.is_none() {
                    locked = Some(
                        host.operation
                            .try_lock()
                            .map_err(|_| "Library in use".to_owned())?,
                    );
                }
                if !active() || !unchanged(root, &profile) {
                    return Err("Startup check cancelled".into());
                }
                last = Some(Instant::now());
                Ok(())
            });
            drop(locked);
            match result {
                Ok(data) => {
                    checked = checked.saturating_add(data["checked"].as_u64().unwrap_or(0));
                    if let Some(names) = data["changed"].as_array() {
                        changed.extend(
                            names
                                .iter()
                                .filter_map(|v| v.as_str())
                                .map(|name| format!("{game}/{name}")),
                        );
                    }
                }
                Err(e)
                    if ["HTTP 401", "HTTP 403", "HTTP 429"]
                        .iter()
                        .any(|code| e.contains(code)) =>
                {
                    break;
                }
                Err(_) => continue,
            }
        }
        Ok(json!({"checked":checked,"changed":changed}))
    }
}
