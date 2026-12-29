//! Bounded compatibility reads and rollback-safe updates. All path errors are
//! replaced with fixed messages before they can reach the renderer or logs.
use crate::{
    config::{room_name, Config},
    INVALID, STORAGE,
};
use anyhow::{ensure, Context, Result};
use nmodm_engines::files;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

const SETTINGS: &str = "easytier-config.json";
const LEGACY_SETTINGS: &str = "ESR/easytier_config.json";
const ROOMS: &str = "easytier-rooms.json";
const LEGACY_ROOMS: &str = "ESR/rooms_config";
const COUNT: usize = 512;
const MAX_CONFIG: u64 = 128 * 1024;
const COLLISION: &str = "Room names conflict. Check your saved rooms. / 房间名冲突，请检查已有房间";
const MISSING: &str = "Room not found / 未找到该房间";
const CHANGED: &str = "Room settings changed. Reload and retry. / 房间配置已更改，请刷新后重试";

fn read(path: &Path, limit: u64) -> Result<Option<Vec<u8>>> {
    let Some(m) = files::inspect(path).ok().context(STORAGE)? else {
        return Ok(None);
    };
    ensure!(m.is_file() && m.len() <= limit, STORAGE);
    let bytes = files::read(path, limit).ok().context(STORAGE)?;
    ensure!(bytes.len() as u64 == m.len(), CHANGED);
    Ok(Some(bytes))
}
fn decode(bytes: &[u8]) -> Result<Value> {
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)).context(INVALID)
}
pub fn load(root: &Path) -> Result<Config> {
    if let Some(new) = read(&root.join(SETTINGS), MAX_CONFIG)? {
        return Config::load(&decode(&new)?);
    }
    if let Some(old) = read(&root.join(LEGACY_SETTINGS), MAX_CONFIG)? {
        return Config::legacy(&decode(&old)?);
    }
    Ok(Config::default())
}

struct Book {
    rows: Vec<Value>,
    configs: Vec<Config>,
    legacy: HashMap<String, PathBuf>,
}
fn key(value: &str) -> String {
    value.to_lowercase()
}

fn from_entry(entry: &Value) -> Result<Config> {
    let name = entry
        .get("networkName")
        .or_else(|| entry.get("name"))
        .and_then(Value::as_str)
        .context(INVALID)?;
    room_name(name)?;
    let mut config = match entry.get("settings") {
        Some(value) => Config::load(value)?,
        None => Config::default(),
    };
    config.network_name = name.into();
    config.network_secret = entry["networkSecret"].as_str().unwrap_or_default().into();
    config.validate(false)?;
    Ok(config)
}

fn as_entry(config: &Config) -> Value {
    let mut settings = json!(config);
    if let Some(obj) = settings.as_object_mut() {
        for private in [
            "machineId",
            "networkName",
            "networkSecret",
            "peerIp",
            "useDhcp",
        ] {
            obj.remove(private);
        }
    }
    json!({"name":config.network_name,"networkName":config.network_name,
        "networkSecret":config.network_secret,"settings":settings})
}

fn book(root: &Path) -> Result<Book> {
    let rows = match read(&root.join(ROOMS), files::TEXT_LIMIT)? {
        None => Vec::new(),
        Some(bytes) => serde_json::from_value::<Vec<Value>>(decode(&bytes)?).context(INVALID)?,
    };
    ensure!(rows.len() <= COUNT, STORAGE);
    let mut configs = Vec::new();
    let mut names = HashMap::new();
    let mut legacy = HashMap::new();
    for row in &rows {
        let config = from_entry(row)?;
        ensure!(
            names
                .insert(key(&config.network_name), config.network_name.clone())
                .is_none(),
            COLLISION
        );
        configs.push(config);
    }
    let dir = root.join(LEGACY_ROOMS);
    if let Some(m) = files::inspect(&dir).ok().context(STORAGE)? {
        ensure!(m.is_dir(), STORAGE);
        let mut paths = Vec::new();
        for (i, result) in fs::read_dir(&dir).context(STORAGE)?.enumerate() {
            ensure!(i < COUNT * 2, STORAGE);
            let path = result.context(STORAGE)?.path();
            if files::extension(&path) == "json" {
                paths.push(path);
            }
        }
        paths.sort();
        let mut budget = 2 * files::TEXT_LIMIT;
        for path in paths {
            let bytes = read(&path, MAX_CONFIG.min(budget))?.context(CHANGED)?;
            budget -= bytes.len() as u64;
            let raw = decode(&bytes)?;
            let name = raw
                .get("network_name")
                .or_else(|| raw.get("networkName"))
                .and_then(Value::as_str)
                .context(INVALID)?;
            room_name(name)?;
            let id = key(name);
            ensure!(legacy.insert(id.clone(), path).is_none(), COLLISION);
            let config = Config::legacy(&raw)?;
            if let Some(existing) = names.get(&id) {
                // A legacy Alpha file and a modern alpha record may belong
                // to different networks. Neither may replace/delete the other.
                ensure!(existing == name, COLLISION);
            } else {
                ensure!(configs.len() < COUNT, STORAGE);
                configs.push(config);
            }
        }
    }
    Ok(Book {
        rows,
        configs,
        legacy,
    })
}
pub fn list(root: &Path) -> Result<Vec<Value>> {
    Ok(book(root)?.configs.iter().map(as_entry).collect())
}

pub fn find(root: &Path, name: &str) -> Result<Config> {
    room_name(name)?;
    book(root)?
        .configs
        .into_iter()
        .find(|c| c.network_name == name)
        .context(MISSING)
}

struct Change {
    path: PathBuf,
    old: Option<Vec<u8>>,
    new: Option<Vec<u8>>,
}
impl Change {
    fn prepare(path: PathBuf, next: Option<&Value>) -> Result<Self> {
        let old = read(&path, files::TEXT_LIMIT)?;
        let new = next
            .map(serde_json::to_vec_pretty)
            .transpose()
            .context(STORAGE)?;
        ensure!(
            new.as_ref()
                .is_none_or(|v| v.len() as u64 <= files::TEXT_LIMIT),
            STORAGE
        );
        Ok(Self { path, old, new })
    }
    fn write(&self, rollback: bool) -> Result<()> {
        let (expected, replacement) = if rollback {
            (&self.new, &self.old)
        } else {
            (&self.old, &self.new)
        };
        ensure!(read(&self.path, files::TEXT_LIMIT)? == *expected, CHANGED);
        if replacement == expected {
            return Ok(());
        }
        if let Some(bytes) = replacement {
            files::write_atomic(&self.path, bytes, expected.is_some())
                .ok()
                .context(STORAGE)
        } else {
            fs::remove_file(&self.path).context(STORAGE)
        }
    }
}

fn commit(changes: &[Change]) -> Result<()> {
    for (i, change) in changes.iter().enumerate() {
        if let Err(err) = change.write(false) {
            let mut succeeded = true;
            for old in changes[..i].iter().rev() {
                succeeded &= old.write(true).is_ok();
            }
            ensure!(succeeded,"Check both EasyTier settings files. Rollback was incomplete. / 回滚未完成，请检查新旧 EasyTier 配置");
            return Err(err);
        }
    }
    Ok(())
}

pub fn save(root: &Path, config: &Config) -> Result<()> {
    config.validate(true)?;
    // Malformed existing settings are never silently replaced.
    load(root)?;
    if let Some(bytes) = read(&root.join(LEGACY_SETTINGS), MAX_CONFIG)? {
        Config::legacy(&decode(&bytes)?)?;
    }
    let mut book = book(root)?;
    let id = key(&config.network_name);
    let mut owned = None;
    for current in &book.configs {
        if key(&current.network_name) == id {
            ensure!(current.network_name == config.network_name, COLLISION);
            owned = Some(current);
        }
    }
    ensure!(owned.is_some() || book.configs.len() < COUNT, STORAGE);
    let path = if let Some(existing) = book.legacy.remove(&id) {
        existing
    } else {
        let new_path = root
            .join(LEGACY_ROOMS)
            .join(format!("{}.json", config.network_name));
        ensure!(
            files::inspect(&new_path).ok().context(STORAGE)?.is_none(),
            COLLISION
        );
        new_path
    };
    book.rows
        .retain(|row| !matches!(from_entry(row),Ok(old) if old.network_name==config.network_name));
    book.rows.insert(0, as_entry(config));
    let mirror = config.mirror();
    let changes = [
        Change::prepare(path, Some(&mirror))?,
        Change::prepare(root.join(ROOMS), Some(&json!(book.rows)))?,
        Change::prepare(root.join(LEGACY_SETTINGS), Some(&mirror))?,
        Change::prepare(root.join(SETTINGS), Some(&json!(config)))?,
    ];
    commit(&changes)
}

pub fn delete(root: &Path, name: &str) -> Result<()> {
    room_name(name)?;
    let mut book = book(root)?;
    ensure!(book.configs.iter().any(|c| c.network_name == name), MISSING);
    let len = book.rows.len();
    book.rows
        .retain(|row| !matches!(from_entry(row),Ok(old) if old.network_name==name));
    let mut changes = Vec::new();
    if len != book.rows.len() {
        changes.push(Change::prepare(root.join(ROOMS), Some(&json!(book.rows)))?);
    }
    if let Some(legacy) = book.legacy.remove(&key(name)) {
        changes.push(Change::prepare(legacy, None)?);
    }
    // Remove the deleted room's credentials from the two active settings
    // mirrors as well. Keep the player's other preferences and unrelated rooms.
    for settings in [LEGACY_SETTINGS, SETTINGS] {
        let path = root.join(settings);
        let Some(bytes) = read(&path, MAX_CONFIG)? else {
            continue;
        };
        let mut current = decode(&bytes)?;
        if current["networkName"] != name && current["network_name"] != name {
            continue;
        }
        for field in [
            "networkName",
            "network_name",
            "networkSecret",
            "network_secret",
        ] {
            if let Some(value) = current.get_mut(field) {
                *value = json!("");
            }
        }
        changes.push(Change::prepare(path, Some(&current))?);
    }
    commit(&changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_keeps_prior_bytes_and_does_not_overwrite_external_changes() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a.json");
        let b = root.path().join("b.json");
        fs::write(&a, b"{ }").unwrap();
        let changes = [
            Change::prepare(a.clone(), Some(&json!({"a":1}))).unwrap(),
            Change::prepare(b.clone(), Some(&json!({}))).unwrap(),
        ];
        fs::write(&b, b"changed").unwrap();
        assert!(commit(&changes).is_err());
        assert_eq!(fs::read(a).unwrap(), b"{ }");
        assert_eq!(fs::read(b).unwrap(), b"changed");
    }
}
