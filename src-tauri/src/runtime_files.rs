//! Generated profiles are content-addressed and private. Never overwrite an
//! edited file or delete a recent copy that a detached loader might still use.
use crate::{codec::LIMIT, storage::*};
use anyhow::{Context, Result, ensure};
use nmodm_vault::local::tempfile_path;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::NamedTempFile;

const EXPIRE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

fn generated(file: &Path) -> Result<bool> {
    let Some(name) = file.file_name().and_then(|s| s.to_str()) else {
        return Ok(false);
    };
    let Some((base, ext)) = name.rsplit_once('.') else {
        return Ok(false);
    };
    let Some((prefix, hash)) = base.rsplit_once('-') else {
        return Ok(false);
    };
    if hash.len() != 24 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Ok(false);
    }
    let parent = file
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str());
    let id = match (parent, ext) {
        (Some(".nmodm-engines"), "ini") => prefix,
        (Some(".nmodm-runtime"), "toml") => prefix.strip_suffix("-steam").unwrap_or(""),
        (Some(".nmodm-runtime"), "me3") => prefix
            .strip_suffix("-trial")
            .or_else(|| prefix.strip_suffix("-run"))
            .unwrap_or(""),
        _ => return Ok(false),
    };
    if id != "default" && uid(id).is_err() {
        return Ok(false);
    }
    Ok(digest(bytes(file, LIMIT)?).starts_with(hash))
}

fn remove_intact(path: &Path) {
    if matches!(generated(path), Ok(true)) {
        let _ = remove(path);
    }
}

#[derive(Default)]
pub struct Staging(Vec<PathBuf>);
impl Staging {
    pub fn track(&mut self, path: &Path) -> Result<()> {
        if !exists(path)? {
            self.0.push(path.to_owned())
        }
        Ok(())
    }
    pub fn create(&mut self, file: &Path, data: &str) -> Result<()> {
        ensure!(
            data.len() as u64 <= LIMIT,
            "Runtime configuration too large / 运行配置过大"
        );
        let parent = file.parent().context("Invalid runtime file")?;
        dir(parent)?;
        safe(file)?;
        let mut tmp = NamedTempFile::new_in(tempfile_path(parent)?)?;
        tmp.write_all(data.as_bytes())?;
        tmp.as_file().sync_all()?;
        safe(file)?;
        tmp.persist_noclobber(tempfile_path(file)?)
            .map_err(|e| e.error)?;
        self.0.push(file.to_owned());
        Ok(())
    }
    pub fn retain(&mut self) {
        self.0.clear()
    }
}
impl Drop for Staging {
    fn drop(&mut self) {
        for path in &self.0 {
            remove_intact(path)
        }
    }
}

pub fn expire(root: &Path) {
    let games = root.join("Games");
    if safe(&games).is_err() {
        return;
    }
    let Ok(dirs) = fs::read_dir(&games) else {
        return;
    };
    for game in dirs.take(512).flatten() {
        let dir = game.path();
        if !valid_game_id(&game.file_name().to_string_lossy()) || safe(&dir).is_err() {
            continue;
        }
        for child in [".nmodm-runtime", ".nmodm-engines"] {
            let folder = dir.join(child);
            if safe(&folder).is_err() {
                continue;
            }
            let Ok(entries) = fs::read_dir(&folder) else {
                continue;
            };
            for entry in entries.take(4096).flatten() {
                let Ok(info) = entry.metadata() else { continue };
                if !info.is_file()
                    || is_link(&info)
                    || info.len() > LIMIT
                    || info.permissions().readonly()
                {
                    continue;
                }
                if info
                    .modified()
                    .ok()
                    .and_then(|m| m.elapsed().ok())
                    .is_some_and(|age| age >= EXPIRE)
                {
                    remove_intact(&entry.path())
                }
            }
        }
    }
}

#[cfg(all(test, windows))]
#[test]
fn long_runtime_profile_is_exclusive_and_cleaned_on_cancel() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let base = temp.path().join("a".repeat(110)).join("模".repeat(94));
    let dir = base.join("Games/elden-ring/.nmodm-runtime");
    let body = "# isolated launch test\n";
    let file = dir.join(format!("default-run-{}.me3", &digest(body)[..24]));
    assert!(file.to_string_lossy().encode_utf16().count() > 260);
    let mut stage = Staging::default();
    stage.create(&file, body)?;
    assert!(Staging::default().create(&file, "# other").is_err());
    assert_eq!(fs::read_to_string(&file)?, body);
    drop(stage);
    assert!(!file.try_exists()?);
    Ok(())
}
