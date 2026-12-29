use crate::{location, BUSY};
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const PRIMARY: &str = "backup-config.json";
const MIRROR: &str = "backup_config.json";
const RECOVERY: &str = ".nmodm-config-recovery";
const STALE: &str =
    "Backup settings changed. Reload and try again. / 备份设置已变更，请重新读取后再试。";
const BAD_MIRROR: &str = "CDBAK/backup_config.json is damaged. The primary settings are in use. Repair the mirror before saving. / 旧版备份设置已损坏，正在使用主配置。请修复镜像后再保存。";
const UNSAFE: &str = "Check the backup settings and recovery folders. Links and non-regular files are not allowed. / 请检查备份设置及修复目录，不允许链接或特殊文件。";
const ROLLBACK: &str = "Could not verify rollback. Check both backup settings files before continuing. / 未能确认回滚完成，请先核对两份备份设置。";
const BAD_CONFIG: &str = "Invalid backup configuration. Check backup-config.json or CDBAK/backup_config.json. / 备份配置无效，请检查 backup-config.json 或 CDBAK/backup_config.json";
const TOO_LARGE: &str = "A backup settings file exceeds 64 KiB. Check it manually. / 备份设置文件超过 64 KiB，请手动检查。";
const CONFIG_LIMIT: u64 = 64 * 1024;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub backup_path: String,
    pub auto_backup_enabled: bool,
    pub keep_count: usize,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            backup_path: String::new(),
            auto_backup_enabled: false,
            keep_count: 5,
        }
    }
}

fn normalize(value: &Value, from_disk: bool) -> Result<Config> {
    let map = value.as_object().context(BAD_CONFIG)?;
    let field = |a: &str, b: &str| {
        map.get(a)
            .or_else(|| from_disk.then(|| map.get(b)).flatten())
    };
    let auto = match field("autoBackupEnabled", "auto_backup_enabled") {
        None if from_disk => false,
        Some(v) => v.as_bool().context(BAD_CONFIG)?,
        _ => anyhow::bail!(BAD_CONFIG),
    };
    // Some older CDBAK settings omit the path entirely until the first
    // manual selection. Never infer an enabled or damaged setting is off.
    let backup_path = match field("backupPath", "backup_path") {
        None if from_disk
            && field("autoBackupEnabled", "auto_backup_enabled") == Some(&Value::Bool(false)) =>
        {
            String::new()
        }
        Some(Value::String(path)) => path.trim().to_owned(),
        _ => anyhow::bail!(BAD_CONFIG),
    };
    let count = match field("keepCount", "keep_count") {
        None if from_disk => 5.0,
        Some(Value::String(s)) if from_disk => s.parse::<f64>().context(BAD_CONFIG)?,
        Some(v) => v.as_f64().context(BAD_CONFIG)?,
        _ => anyhow::bail!(BAD_CONFIG),
    };
    ensure!(
        count.is_finite() && backup_path.len() <= 8192 && !backup_path.contains('\0'),
        BAD_CONFIG
    );
    if !from_disk {
        ensure!(
            !auto || !backup_path.is_empty(),
            "Choose a save folder first / 请先选择存档目录"
        );
        if !backup_path.is_empty() {
            location::syntax(Path::new(&backup_path))?;
        }
    }
    Ok(Config {
        backup_path,
        auto_backup_enabled: auto,
        keep_count: count.trunc().clamp(1., 100.) as usize,
    })
}

// Only for checking ownership of staged files within this transaction.
// Persistent versions intentionally depend on the content alone.
fn file_key(file: &File) -> Result<(u64, u64)> {
    // A hard link could refer to a save, ZIP or unrelated document.
    #[cfg(windows)]
    {
        let info = crate::retention::info(file)?;
        ensure!(info.nNumberOfLinks == 1, UNSAFE);
        Ok((
            u64::from(info.dwVolumeSerialNumber),
            u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let stamp = file.metadata().context(BUSY)?;
        ensure!(stamp.nlink() == 1, UNSAFE);
        Ok((stamp.dev(), stamp.ino()))
    }
    #[cfg(not(any(windows, unix)))]
    anyhow::bail!(UNSAFE)
}

fn guarded_read(path: &Path) -> Result<Option<(File, Vec<u8>)>> {
    let Some(meta) = location::inspect(path)? else {
        return Ok(None);
    };
    ensure!(meta.is_file(), UNSAFE);
    ensure!(meta.len() <= CONFIG_LIMIT, TOO_LARGE);
    let (file, stamp) = location::open(path)?;
    file_key(&file)?;
    let mut bytes = Vec::new();
    (&file)
        .take(CONFIG_LIMIT + 1)
        .read_to_end(&mut bytes)
        .context(BUSY)?;
    ensure!(
        bytes.len() as u64 == stamp.len()
            && stamp.len() <= CONFIG_LIMIT
            && location::inspect(path)?.is_some_and(|m| location::same(&m, &stamp)),
        STALE
    );
    Ok(Some((file, bytes)))
}

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    Ok(guarded_read(path)?.map(|(_, data)| data))
}

fn parse(raw: &[u8]) -> Result<Config> {
    let body = raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(raw);
    normalize(&serde_json::from_slice(body).context(BAD_CONFIG)?, true)
}

// Auto-backup uses only the effective source. A broken, unused CDBAK mirror
// must never disable a valid primary configuration.
pub fn load(root: &Path) -> Result<Config> {
    for path in [root.join(PRIMARY), root.join("CDBAK").join(MIRROR)] {
        if let Some(bytes) = read(&path)? {
            return parse(&bytes);
        }
    }
    Ok(Config::default())
}

#[derive(Debug, PartialEq)]
struct Pair {
    primary: Option<Vec<u8>>,
    mirror: Option<Vec<u8>>,
}

enum State {
    Healthy(Config),
    MirrorOnly(Config),
    Broken,
}

impl Pair {
    fn capture(root: &Path) -> Result<Self> {
        let primary = guarded_read(&root.join(PRIMARY))?;
        let mirror = guarded_read(&root.join("CDBAK").join(MIRROR))?;
        // Existing files remain locked through both reads on Windows.
        if primary.is_none() {
            ensure!(location::inspect(&root.join(PRIMARY))?.is_none(), STALE);
        }
        Ok(Self {
            primary: primary.map(|(_, bytes)| bytes),
            mirror: mirror.map(|(_, bytes)| bytes),
        })
    }

    fn state(&self) -> State {
        let primary = self.primary.as_deref().map(parse).transpose();
        let mirror = self.mirror.as_deref().map(parse).transpose();
        match (primary, mirror) {
            (Ok(Some(config)), Err(_)) => State::MirrorOnly(config),
            (Ok(Some(config)), _) | (Ok(None), Ok(Some(config))) => State::Healthy(config),
            (Ok(None), Ok(None)) => State::Healthy(Config::default()),
            _ => State::Broken,
        }
    }

    fn version(&self, repair: bool) -> String {
        // Distinguish absent and empty files, byte order and the intended action.
        // No path or hardware identifier is part of the token.
        let mut hash = Sha256::new();
        hash.update(b"nmodm-backup-settings-v1\0");
        hash.update([u8::from(repair)]);
        for data in [&self.primary, &self.mirror] {
            if let Some(bytes) = data {
                hash.update((bytes.len() as u64).to_le_bytes());
                hash.update(bytes);
            } else {
                hash.update(u64::MAX.to_le_bytes());
            }
        }
        format!("{:x}", hash.finalize())
    }

    fn encode(config: &Config) -> Result<Self> {
        let mirror = json!({"backup_path":config.backup_path, "auto_backup_enabled":config.auto_backup_enabled,"keep_count":config.keep_count});
        Ok(Self {
            primary: Some(serde_json::to_vec_pretty(config)?),
            mirror: Some(serde_json::to_vec_pretty(&mirror)?),
        })
    }

    fn success(&self, config: &Config) -> Value {
        json!({"success":true, "config":config, "version":self.version(false)})
    }
}

pub fn review(root: &Path) -> Result<Value> {
    let pair = Pair::capture(root)?;
    let mut out = match pair.state() {
        State::Healthy(config) => return Ok(pair.success(&config)),
        State::MirrorOnly(config) => {
            let mut response = pair.success(&config);
            response["warning"] = json!(BAD_MIRROR);
            response
        }
        State::Broken => {
            json!({"success":false,"config":Config::default(),"error":BAD_CONFIG,"message":BAD_CONFIG})
        }
    };
    // Never advertise recovery through a blocked, non-directory or linked path.
    match location::inspect(&root.join("CDBAK").join(RECOVERY)) {
        Ok(dir) if dir.as_ref().is_none_or(|m| m.is_dir()) => {
            out["repairVersion"] = json!(pair.version(true))
        }
        _ if out["success"] == true => out["warning"] = json!(UNSAFE),
        _ => anyhow::bail!(UNSAFE),
    }
    Ok(out)
}

fn stage(path: &Path, bytes: &[u8]) -> Result<NamedTempFile> {
    let mut temp = NamedTempFile::new_in(path.parent().context(BAD_CONFIG)?).context(BUSY)?;
    temp.write_all(bytes).context(BUSY)?;
    temp.as_file_mut().sync_all().context(BUSY)?;
    Ok(temp)
}

fn pin_dir(path: &Path) -> Result<File> {
    #[cfg(windows)]
    {
        crate::retention::pin(path, true)
    }
    #[cfg(not(windows))]
    {
        ensure!(location::inspect(path)?.is_some_and(|m| m.is_dir()), UNSAFE);
        let file = File::open(path).context(BUSY)?;
        ensure!(file.metadata().context(BUSY)?.is_dir(), UNSAFE);
        Ok(file)
    }
}

struct Recovery {
    path: PathBuf,
    // Keep every validated copy and its parents pinned until the transaction finishes.
    _pins: Vec<File>,
}

fn preserve(root: &Path, before: &Pair) -> Result<Recovery> {
    let parent = root.join("CDBAK");
    let recovery = parent.join(RECOVERY);
    let path = recovery.join(Uuid::new_v4().to_string());
    let mut pins = vec![pin_dir(root)?];
    for dir in [&parent, &recovery] {
        location::directory(dir)?;
        pins.push(pin_dir(dir)?);
    }
    location::syntax(&path)?;
    fs::create_dir(&path).context(BUSY)?; // Never reuse even an empty existing directory.
    pins.push(pin_dir(&path)?);
    ensure!(Pair::capture(root)? == *before, STALE);
    for (name, contents) in [(PRIMARY, &before.primary), (MIRROR, &before.mirror)] {
        let Some(data) = contents else { continue };
        let target = path.join(name);
        ensure!(location::inspect(&target)?.is_none(), UNSAFE);
        drop(
            stage(&target, data)?
                .persist_noclobber(&target)
                .context(BUSY)?,
        );
        let (file, verified) = guarded_read(&target)?.context(BUSY)?;
        ensure!(&verified == data, STALE);
        pins.push(file);
    }
    Ok(Recovery { path, _pins: pins })
}

// Prepare both replacement and rollback bytes on the same volume. Leave
// unchanged files untouched, including a healthy, hand-edited primary file.
struct Edit<'a> {
    path: PathBuf,
    original: Option<&'a [u8]>,
    updated: &'a [u8],
    replacement: Option<NamedTempFile>,
    rollback: Option<NamedTempFile>,
    written: Option<(u64, u64)>,
}

impl<'a> Edit<'a> {
    fn prepare(
        path: PathBuf,
        original: Option<&'a [u8]>,
        updated: Option<&'a [u8]>,
    ) -> Result<Self> {
        let updated = updated.context(BAD_CONFIG)?;
        ensure!(updated.len() as u64 <= CONFIG_LIMIT, BAD_CONFIG);
        let changed = original != Some(updated);
        let replacement = changed.then(|| stage(&path, updated)).transpose()?;
        let rollback = original
            .filter(|_| changed)
            .map(|bytes| stage(&path, bytes))
            .transpose()?;
        Ok(Self {
            path,
            original,
            updated,
            replacement,
            rollback,
            written: None,
        })
    }

    fn publish(&mut self) -> Result<()> {
        ensure!(read(&self.path)?.as_deref() == self.original, STALE);
        if let Some(temp) = self.replacement.take() {
            let key = file_key(temp.as_file())?;
            if self.original.is_none() {
                temp.persist_noclobber(&self.path).context(STALE)?;
            } else {
                temp.persist(&self.path).context(BUSY)?;
            }
            self.written = Some(key);
        }
        Ok(())
    }

    fn undo(self) -> Result<()> {
        let Some(key) = self.written else {
            return Ok(());
        };
        // A concurrent replacement with identical bytes does not belong to us.
        #[cfg(windows)]
        let file = crate::retention::candidate(&self.path)?;
        #[cfg(not(windows))]
        let (file, _) = location::open(&self.path)?;
        ensure!(file_key(&file)? == key, STALE);
        let mut bytes = Vec::new();
        (&file)
            .take(CONFIG_LIMIT + 1)
            .read_to_end(&mut bytes)
            .context(BUSY)?;
        ensure!(bytes == self.updated, STALE);
        if let Some(original) = self.rollback {
            drop(file);
            original.persist(&self.path).context(BUSY)?;
        } else {
            #[cfg(windows)]
            crate::retention::dispose(file)?;
            #[cfg(not(windows))]
            fs::remove_file(&self.path).context(BUSY)?;
        }
        ensure!(read(&self.path)?.as_deref() == self.original, STALE);
        Ok(())
    }
}

// The primary file is the commit point. Recheck the reviewed pair after any
// backup or staging work, and verify both publications before reporting success.
fn replace_pair(
    root: &Path,
    before: &Pair,
    after: &Pair,
    between: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let _root = pin_dir(root)?;
    let dir = root.join("CDBAK");
    location::directory(&dir)?;
    let _dir = pin_dir(&dir)?;
    let mut mirror = Edit::prepare(
        dir.join(MIRROR),
        before.mirror.as_deref(),
        after.mirror.as_deref(),
    )?;
    let mut primary = Edit::prepare(
        root.join(PRIMARY),
        before.primary.as_deref(),
        after.primary.as_deref(),
    )?;
    ensure!(Pair::capture(root)? == *before, STALE);
    mirror.publish()?;
    let result = (|| {
        between()?;
        ensure!(
            read(&mirror.path)?.as_deref() == Some(mirror.updated),
            STALE
        );
        primary.publish()?;
        ensure!(Pair::capture(root)? == *after, STALE);
        Ok(())
    })();
    if let Err(error) = result {
        let a = primary.undo();
        let b = mirror.undo();
        ensure!(a.is_ok() && b.is_ok(), ROLLBACK);
        return Err(error);
    }
    Ok(())
}

pub fn save(root: &Path, raw: &Value, version: Option<&str>) -> Result<Value> {
    let before = Pair::capture(root)?;
    if let Some(stamp) = version {
        ensure!(stamp == before.version(false), STALE);
    }
    match before.state() {
        State::Healthy(_) => (),
        State::MirrorOnly(_) => anyhow::bail!(BAD_MIRROR),
        State::Broken => anyhow::bail!(BAD_CONFIG),
    }
    let config = normalize(raw, false)?;
    if config.auto_backup_enabled {
        location::check_save(root, Path::new(&config.backup_path))?;
    }
    let after = Pair::encode(&config)?;
    replace_pair(root, &before, &after, || Ok(()))?;
    Ok(after.success(&config))
}

pub fn repair(root: &Path, stamp: &str) -> Result<Value> {
    let before = Pair::capture(root)?;
    ensure!(stamp == before.version(true), STALE);
    let (config, mirror_only) = match before.state() {
        State::Healthy(_) => anyhow::bail!(STALE),
        State::MirrorOnly(config) => (config, true),
        State::Broken => (Config::default(), false),
    };
    let mut after = Pair::encode(&config)?;
    if mirror_only {
        after.primary.clone_from(&before.primary);
    }
    let copies = preserve(root, &before)?;
    replace_pair(root, &before, &after, || Ok(()))?;
    let mut response = after.success(&config);
    response["recoveryPath"] = json!(copies.path);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_pair(
        legacy: Option<&[u8]>,
        hook: impl FnOnce(&Path) -> Result<()>,
    ) -> (tempfile::TempDir, Result<()>) {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("CDBAK");
        fs::create_dir(&directory).unwrap();
        if let Some(bytes) = legacy {
            fs::write(directory.join(MIRROR), bytes).unwrap();
        }
        fs::write(root.path().join(PRIMARY), b"current").unwrap();
        let before = Pair::capture(root.path()).unwrap();
        let after = Pair::encode(&Config::default()).unwrap();
        let outcome = replace_pair(root.path(), &before, &after, || hook(root.path()));
        (root, outcome)
    }

    #[test]
    fn failure_on_second_commit_restores_the_legacy_bytes() {
        for previous in [None, Some(b"old".as_slice())] {
            let (root, result) = run_pair(previous, |_| anyhow::bail!("test failure"));
            assert!(result.is_err());
            let actual = Pair::capture(root.path()).unwrap();
            assert_eq!(actual.primary.unwrap(), b"current");
            assert_eq!(actual.mirror.as_deref(), previous);
        }
    }

    #[test]
    fn a_concurrent_primary_change_survives_and_rolls_back_only_our_mirror() {
        let (root, result) = run_pair(Some(b"old"), |root| {
            fs::write(root.join(PRIMARY), b"external")?;
            Ok(())
        });
        assert!(result.is_err());
        let actual = Pair::capture(root.path()).unwrap();
        assert_eq!(actual.primary.unwrap(), b"external");
        assert_eq!(actual.mirror.unwrap(), b"old");
    }

    #[test]
    fn a_concurrent_mirror_change_is_never_rolled_over_or_deleted() {
        for previous in [None, Some(b"old".as_slice())] {
            let (root, result) = run_pair(previous, |root| {
                fs::write(root.join("CDBAK").join(MIRROR), b"external")?;
                Ok(())
            });
            assert!(result.is_err());
            let actual = Pair::capture(root.path()).unwrap();
            assert_eq!(actual.primary.unwrap(), b"current");
            assert_eq!(actual.mirror.unwrap(), b"external");
        }
    }

    #[test]
    fn rollback_preserves_a_new_file_with_identical_content() {
        for previous in [None, Some(b"old".as_slice())] {
            let (root, result) = run_pair(previous, |root| {
                let mirror = root.join("CDBAK").join(MIRROR);
                let copy = fs::read(&mirror)?;
                stage(&mirror, &copy)?.persist(&mirror)?;
                anyhow::bail!("test interruption")
            });
            assert_eq!(result.unwrap_err().to_string(), ROLLBACK);
            let actual = Pair::capture(root.path()).unwrap();
            assert_eq!(actual.primary.unwrap(), b"current");
            assert_eq!(
                actual.mirror,
                Pair::encode(&Config::default()).unwrap().mirror
            );
        }
    }
}
