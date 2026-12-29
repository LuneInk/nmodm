//! A version swap consists of non-replacing directory moves on one volume and
//! bounded text edits. Before the first move we persist the original records and
//! expected tree identities. A journal that still exists always means rollback.
use crate::{catalog::scan, paths::*};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

const JOURNAL: &str = "pending.json";
const MAX_JOURNAL: u64 = 64 * MIB;
const MAX_CHANGES: usize = 2048;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub(crate) enum Record {
    Rules,
    State,
    Profile,
    Current,
    Managed(String),
    Preset(String),
    Legacy(String),
    ScopedLegacy(String),
    External,
}
impl Record {
    pub fn path(&self, l: &Layout) -> Result<PathBuf> {
        let night = l.game == "nightreign";
        Ok(match self {
            Self::Rules => l.vault.join("rules.json"),
            Self::State => l.state.clone(),
            Self::Profile => l.profile.clone(),
            Self::Current if night => l.default_mods.join("current.me3"),
            Self::Managed(id) if uuid(id) => l.workspace.join("profiles").join(format!("{id}.me3")),
            Self::Preset(id) if uuid(id) && !night => {
                l.workspace.join("presets").join(format!("{id}.json"))
            }
            Self::Legacy(name) | Self::ScopedLegacy(name)
                if night
                    && !name.starts_with('.')
                    && name.to_ascii_lowercase().ends_with(".me3") =>
            {
                leaf(name)?;
                let mods = if matches!(self, Self::ScopedLegacy(_)) {
                    ensure!(key(&l.mods) != key(&l.default_mods), "Invalid preset scope");
                    &l.mods
                } else {
                    &l.default_mods
                };
                mods.join("list").join(name)
            }
            Self::External => l.default_mods.join("external_mods.json"),
            _ => bail!("Invalid reference target / 引用目标无效"),
        })
    }
    pub fn read(&self, l: &Layout) -> Result<Option<String>> {
        let p = self.path(l)?;
        if stat_local(&p)?.is_none() {
            return Ok(None);
        }
        Ok(Some(read_text(&p)?))
    }
}

pub(crate) struct Change {
    pub record: Record,
    pub original: Option<String>,
    pub next: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    record: Record,
    // "null" is meaningful for a newly created rule file. Never infer it
    // from a missing key in an interrupted or otherwise damaged journal.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    original: Option<String>,
    after: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Location {
    Active(String),
    Backup(String, String),
}
impl Location {
    fn path(&self, l: &Layout) -> Result<PathBuf> {
        Ok(match self {
            Self::Active(name) => l.mods.join(mod_name(name)?),
            Self::Backup(id, name) => l.backup_dir(id)?.join(mod_name(name)?),
        })
    }
    fn name(&self) -> &str {
        match self {
            Self::Active(s) | Self::Backup(_, s) => s,
        }
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Movement {
    pub from: Location,
    pub to: Location,
    pub stamp: String,
}
impl Movement {
    fn validate(&self, l: &Layout) -> Result<()> {
        self.from.path(l)?;
        self.to.path(l)?;
        ensure!(
            self.stamp.len() == 64 && self.stamp.bytes().all(|x| x.is_ascii_hexdigit()),
            "Invalid tree identity"
        );
        use Location::*;
        match (&self.from, &self.to) {
            (Active(a), Active(b)) if a.to_lowercase() != b.to_lowercase() => {}
            (Backup(id, a), Backup(other, b))
                if id == other && a.to_lowercase() != b.to_lowercase() => {}
            (Active(a), Backup(_, b)) if a == b => {}
            (Backup(_, a), Active(b)) if a.to_lowercase() == b.to_lowercase() => {}
            _ => bail!("Invalid transaction path pair / 事务路径无效"),
        }
        Ok(())
    }
    fn rename(&self, l: &Layout, rollback: bool) -> Result<()> {
        self.validate(l)?;
        let (source, target) = if rollback {
            (&self.to, &self.from)
        } else {
            (&self.from, &self.to)
        };
        let from = source.path(l)?;
        let to = target.path(l)?;
        let parent = to.parent().context("Invalid destination")?;
        ensure_dir(parent)?;
        ensure!(
            stat_local(&to)?.is_none() && scan(&from)?.recognized()?.signature == self.stamp,
            "Mod content changed, preserving both versions / Mod 内容已变化，保留两个版本"
        );
        rename_directory(&from, &to)?;
        sync_dir(parent)?;
        sync_dir(from.parent().context("Missing source parent")?)?;
        Ok(())
    }
}

pub(crate) fn rename_directory(from: &Path, to: &Path) -> Result<()> {
    ensure!(
        stat_local(from)?.is_some_and(|m| m.is_dir()) && stat_local(to)?.is_none(),
        "Directory changed / 目标目录发生变化"
    );
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
        let wide = |p: &Path| {
            let mut v: Vec<u16> = r"\\?\".encode_utf16().collect();
            v.extend(
                p.as_os_str()
                    .encode_wide()
                    .map(|c| if c == 47 { 92 } else { c }),
            );
            v.push(0);
            v
        };
        let a = wide(from);
        let b = wide(to);
        // SAFETY: both are checked local absolute paths, NUL terminated. No
        // REPLACE_EXISTING or COPY_ALLOWED means neither overwrite nor copy.
        if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    #[cfg(not(windows))]
    fs::rename(from, to)?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    schema: u8,
    scope: String,
    moves: Vec<Movement>,
    edits: Vec<Edit>,
}
fn scope(l: &Layout) -> String {
    hash(format!(
        "{}\0{}\0{}",
        l.game,
        key(&l.workspace),
        key(&l.mods)
    ))
}
// Schema 1 bound the journal to the portable root. Also bind the exact
// instructions and original profile text so corruption can't change rollback.
fn sealed_scope(l: &Layout, moves: &[Movement], edits: &[Edit]) -> Result<String> {
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, &(2u8, scope(l), moves, edits))?;
    Ok(format!("{:x}", digest.finalize()))
}
impl Journal {
    fn validate(&self, l: &Layout) -> Result<()> {
        ensure!(
            !self.moves.is_empty()
                && self.moves.len() <= MAX_CHANGES
                && self.edits.len() <= MAX_CHANGES
                && match self.schema {
                    1 => self.scope == scope(l),
                    2 => self.scope == sealed_scope(l, &self.moves, &self.edits)?,
                    _ => false,
                },
            "Invalid recovery scope / 事务目录或版本不匹配"
        );
        for m in &self.moves {
            m.validate(l)?;
        }
        let mut unique = HashSet::new();
        for edit in &self.edits {
            ensure!(
                unique.insert(key(&edit.record.path(l)?))
                    && edit.after.len() == 64
                    && edit.after.bytes().all(|b| b.is_ascii_hexdigit())
                    && edit
                        .original
                        .as_ref()
                        .map_or(edit.record == Record::Rules, |s| s.len() as u64 <= MAX_TEXT),
                "Invalid recovery edit / 事务内容无效"
            );
        }
        Ok(())
    }
    /// Reconstruct the only prefix of completed moves whose complete set of
    /// source/target signatures still matches. Never guess from a missing folder.
    fn completed(&self, l: &Layout) -> Result<usize> {
        let mut observed = BTreeMap::new();
        let mut expected = BTreeMap::new();
        for m in &self.moves {
            for loc in [&m.from, &m.to] {
                if !observed.contains_key(loc) {
                    let p = loc.path(l)?;
                    let signature = if stat_local(&p)?.is_some() {
                        Some(scan(&p)?.recognized()?.signature)
                    } else {
                        None
                    };
                    observed.insert(loc, signature);
                }
            }
            ensure!(
                expected.insert(&m.from, Some(m.stamp.clone())).is_none(),
                "Duplicate transaction source"
            );
            expected.entry(&m.to).or_insert(None);
        }
        let mut prefix = if observed == expected { Some(0) } else { None };
        for (i, m) in self.moves.iter().enumerate() {
            ensure!(
                expected[&m.to].is_none(),
                "Transaction target already present"
            );
            expected.insert(&m.from, None);
            expected.insert(&m.to, Some(m.stamp.clone()));
            if observed == expected {
                ensure!(prefix.is_none(), "Ambiguous rollback");
                prefix = Some(i + 1);
            }
        }
        prefix.context("Mod folders changed during recovery. Originals retained / 目录已更改，已保留事务和全部文件，请手动核对")
    }
    fn rollback(&self, l: &Layout, before_write: impl FnOnce() -> Result<()>) -> Result<()> {
        self.validate(l)?;
        let completed = self.completed(l)?;
        // Refuse a partially manual recovery before touching any file.
        let mut restore = Vec::new();
        for edit in self.edits.iter().rev() {
            let current = edit.record.read(l)?;
            if current == edit.original {
                continue;
            }
            ensure!(current.is_some_and(|s|hash(s)==edit.after),"Profile changed during recovery, originals retained / 配置已被手动修改，已保留原件");
            restore.push(edit);
        }
        before_write()?;
        for edit in restore {
            let p = edit.record.path(l)?;
            ensure!(
                edit.record.read(l)?.is_some_and(|s| hash(s) == edit.after),
                "Profile changed during recovery"
            );
            if let Some(text) = &edit.original {
                atomic_write(&p, text.as_bytes(), false)?;
            } else {
                ensure!(edit.record == Record::Rules, "Invalid recovery file");
                fs::remove_file(p)?;
            }
        }
        for step in self.moves[..completed].iter().rev() {
            step.rename(l, true)?;
        }
        clear(l)
    }
}
fn clear(l: &Layout) -> Result<()> {
    let p = l.vault.join(JOURNAL);
    ensure!(
        stat_local(&p)?.is_some_and(|m| m.is_file()),
        "Transaction journal missing"
    );
    fs::remove_file(p)?;
    let _ = sync_dir(&l.vault);
    Ok(())
}
pub(crate) fn recover(l: &Layout, notify: &mut crate::Progress<'_>) -> Result<Vec<String>> {
    let p = l.vault.join(JOURNAL);
    if stat_local(&p)?.is_none() {
        return Ok(vec![]);
    }
    // A read request can encounter a pending transaction. Ask the host
    // before even opening that journal; refusing leaves both versions intact.
    notify("recover", "", 0, 0).map_err(anyhow::Error::msg)?;
    let journal: Journal = serde_json::from_slice(&read_limited(&p, MAX_JOURNAL)?)
        .context("Invalid rollback journal, original retained / 恢复记录损坏，已保留原件")?;
    journal
        .rollback(l, || {
            notify("recover", "", 0, 0).map_err(anyhow::Error::msg)
        })
        .with_context(|| format!("Recovery paused / 恢复暂停 · {}", p.display()))?;
    Ok(vec![journal.moves[0].from.name().to_string()])
}

/// Validate the final tree before the host's last check. After the journal
/// is written there are no callbacks, even when undoing a failed exchange.
pub(crate) fn commit(
    l: &Layout,
    moves: Vec<Movement>,
    changes: Vec<Change>,
    before_write: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut edits = Vec::new();
    let mut lines = Vec::new();
    let mut size = 0;
    for change in changes {
        if change.original.as_ref() == Some(&change.next) {
            continue;
        }
        size += change.original.as_ref().map_or(0, String::len) + change.next.len();
        ensure!(
            size <= 32 * MIB as usize && change.next.len() as u64 <= MAX_TEXT,
            "Too many edited profiles / 受影响的配置文件过多"
        );
        ensure!(
            change.record.read(l)? == change.original,
            "Profile changed, please retry / 配置已更改，请重试"
        );
        edits.push(Edit {
            record: change.record,
            original: change.original,
            after: hash(&change.next),
        });
        lines.push(change.next);
    }
    let journal = Journal {
        schema: 2,
        scope: sealed_scope(l, &moves, &edits)?,
        moves,
        edits,
    };
    journal.validate(l)?;
    ensure!(
        journal.completed(l)? == 0,
        "Unexpected Mod state / Mod 状态已更改"
    );
    let payload = serde_json::to_vec(&journal)?;
    ensure!(
        payload.len() as u64 <= MAX_JOURNAL,
        "Journal too large / 事务记录过大"
    );
    before_write()?;
    for edit in &journal.edits {
        ensure!(
            edit.record.read(l)? == edit.original,
            "Profile or rules changed, review again / 方案或规则已变更，请重新确认"
        );
    }
    atomic_write(&l.vault.join(JOURNAL), &payload, true)?;
    let result = (|| -> Result<()> {
        #[cfg(test)]
        tests::checkpoint();
        for m in &journal.moves {
            m.rename(l, false)?;
            #[cfg(test)]
            tests::checkpoint();
        }
        for (edit, next) in journal.edits.iter().zip(lines) {
            ensure!(
                edit.record.read(l)? == edit.original,
                "Profile changed while switching / 切换时配置已更改"
            );
            atomic_write(
                &edit.record.path(l)?,
                next.as_bytes(),
                edit.original.is_none(),
            )?;
            #[cfg(test)]
            tests::checkpoint();
        }
        for edit in &journal.edits {
            ensure!(
                edit.record.read(l)?.is_some_and(|s| hash(s) == edit.after),
                "Profile changed while switching / 切换时配置已更改"
            );
        }
        clear(l)
    })();
    if let Err(error) = result {
        if let Err(undo) = journal.rollback(l, || Ok(())) {
            bail!("Rollback paused. Keep both versions and journal / 回滚暂停，已保留两个版本和恢复记录 · {} · {error:#} · {undo:#}",l.vault.join(JOURNAL).display());
        }
        return Err(error.context("Changes rolled back / 已回滚更改"));
    }
    for m in &journal.moves {
        if let Location::Backup(id, _) = &m.from {
            // Only remove a consumed, now empty backup container.
            if let Ok(dir) = l.backup_dir(id) {
                if stat_local(&dir).is_ok_and(|m| m.is_some_and(|m| m.is_dir())) {
                    let _ = fs::remove_dir(dir);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dispatch, Request};
    use serde_json::json;
    use std::{cell::Cell, process::Command};

    // This hook exists only in the unit-test binary and only on its test thread.
    // Exit without stack unwinding, just as a terminated process leaves the disk.
    thread_local! { static INTERRUPT:Cell<Option<u8>> = const { Cell::new(None) }; }
    pub(super) fn checkpoint() {
        if let Some(steps) = INTERRUPT.get() {
            if steps == 0 {
                std::process::exit(73)
            }
            INTERRUPT.set(Some(steps - 1));
        }
    }

    const GAME: &str = "elden-ring";
    const OLD: &str = "d18b8d11-3ab3-4507-bf12-fa184dd3b089";
    const NEW: &str = "592e596b-136b-4729-8e88-e0155cb3a188";
    const MOD: &str = "防中断测试-v2";
    const SAVED: &str = "防中断测试-V2";
    const ENV: &str = "NMODM_VAULT_PRIVATE_INTERRUPT_TEST";
    const BEFORE: &str = "{\"packages\":[],\"natives\":[]}";
    const AFTER: &str = "{\"packages\":[],\"natives\":[],\"updated\":true}";
    fn layout(root: &Path) -> Layout {
        let req: Request =
            serde_json::from_value(json!({"gameId":GAME,"action":"recover"})).unwrap();
        Layout::new(root, &req).unwrap()
    }
    fn dirs(l: &Layout) -> [PathBuf; 3] {
        [
            l.mods.join(MOD),
            l.backup.join(NEW).join(SAVED),
            l.backup.join(OLD).join(MOD),
        ]
    }
    fn interrupt(root: &Path, point: u8) {
        let l = layout(root);
        let _lock = l.lock().unwrap();
        let [live, incoming, _] = dirs(&l);
        let active = Location::Active(MOD.to_owned());
        let moves = vec![
            Movement {
                from: active.clone(),
                to: Location::Backup(OLD.into(), MOD.into()),
                stamp: scan(&live).unwrap().signature,
            },
            Movement {
                from: Location::Backup(NEW.into(), SAVED.into()),
                to: active,
                stamp: scan(&incoming).unwrap().signature,
            },
        ];
        let edits = vec![
            Change {
                record: Record::State,
                original: Some(BEFORE.to_owned()),
                next: AFTER.to_owned(),
            },
            Change {
                record: Record::Rules,
                original: None,
                next: "{}".into(),
            },
        ];
        INTERRUPT.set(Some(point));
        commit(&l, moves, edits, || Ok(())).unwrap();
        panic!("Fault hook was not reached");
    }

    #[test]
    fn terminated_process_recovers_at_each_boundary() {
        if let Ok(token) = std::env::var(ENV) {
            let (point, nonce) = token.split_once('-').unwrap();
            assert!(uuid(nonce));
            let root = std::env::current_dir().unwrap();
            assert_eq!(
                fs::read_to_string(root.join("fixture-marker")).unwrap(),
                nonce
            );
            return interrupt(&root, point.parse().unwrap());
        }
        for point in 0..=4 {
            let root = tempfile::tempdir().unwrap();
            let l = layout(root.path());
            let [live, incoming, backup] = dirs(&l);
            for (path, data) in [(&live, b"original".as_slice()), (&incoming, b"update")] {
                fs::create_dir_all(path).unwrap();
                fs::write(path.join("fixture.dll"), data).unwrap();
            }
            fs::write(&l.state, BEFORE).unwrap();
            let nonce = uuid::Uuid::new_v4().to_string();
            fs::write(root.path().join("fixture-marker"), &nonce).unwrap();
            let result = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "transaction::tests::terminated_process_recovers_at_each_boundary",
                    "--nocapture",
                ])
                .current_dir(root.path())
                .env(ENV, format!("{point}-{nonce}"))
                .output()
                .unwrap();
            assert_eq!(
                result.status.code(),
                Some(73),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            let pending = l.vault.join(JOURNAL);
            assert!(pending.exists());
            assert_eq!(live.exists(), point != 1);
            assert_eq!(incoming.exists(), point < 2);
            assert_eq!(backup.exists(), point >= 1);
            assert_eq!(
                read_text(&l.state).unwrap(),
                if point >= 3 { AFTER } else { BEFORE }
            );
            let recover = || dispatch(root.path(), json!({"gameId":GAME,"action":"recover"}));
            if point == 4 {
                let journal = fs::read(&pending).unwrap();
                let mut probes = 0;
                let denied = crate::dispatch_with_progress(
                    root.path(),
                    json!({"gameId":GAME,"action":"list"}),
                    &mut |phase, _, _, _| {
                        assert_eq!(phase, "recover");
                        probes += 1;
                        if probes == 2 {
                            return Err("game started".into());
                        }
                        Ok(())
                    },
                );
                assert!(denied.unwrap_err().contains("game started"));
                assert_eq!(probes, 2);
                assert_eq!(fs::read(&pending).unwrap(), journal);
                assert_eq!(read_text(&live.join("fixture.dll")).unwrap(), "update");
                assert_eq!(read_text(&l.state).unwrap(), AFTER);
                let mut damaged: serde_json::Value = serde_json::from_slice(&journal).unwrap();
                damaged["edits"][0]["original"] = json!("corrupted backup text");
                fs::write(&pending, serde_json::to_vec(&damaged).unwrap()).unwrap();
                assert!(recover().is_err());
                assert!(pending.exists() && backup.exists() && l.vault.join("rules.json").exists());
                assert_eq!(read_text(&l.state).unwrap(), AFTER);
                assert_eq!(read_text(&live.join("fixture.dll")).unwrap(), "update");
                fs::write(&pending, journal).unwrap();
                // Do not erase a third-party edit made after the interrupted commit.
                fs::write(&l.state, "manual change").unwrap();
                assert!(recover().is_err());
                assert_eq!(read_text(&l.state).unwrap(), "manual change");
                assert!(pending.exists() && backup.exists());
                fs::write(&l.state, AFTER).unwrap();
            }
            assert_eq!(recover().unwrap()["recovered"], json!([MOD]));
            assert_eq!(read_text(&l.state).unwrap(), BEFORE);
            assert_eq!(read_text(&live.join("fixture.dll")).unwrap(), "original");
            assert_eq!(read_text(&incoming.join("fixture.dll")).unwrap(), "update");
            assert!(!pending.exists() && !backup.exists() && !l.vault.join("rules.json").exists());
            assert_eq!(recover().unwrap()["recovered"], json!([]));
        }
    }
}
