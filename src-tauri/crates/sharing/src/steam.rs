//! Strict, bounded handling of binary KeyValues. Keep all unowned Steam data,
//! including byte strings we cannot decode, and patch only our four text fields.
use crate::Shortcut;
use anyhow::{Context, Result, bail, ensure};
use nmodm_vault::local;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    ops::Range,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

#[cfg(test)]
mod tests;

const HEADER: &[u8] = b"\x00shortcuts\x00";
const MAX_FILE: usize = 8 * 1024 * 1024;
const MAX_BATCH: usize = 64 * 1024 * 1024;
const INVALID: &str =
    "Unrecognized shortcuts.vdf, original preserved / 无法识别 shortcuts.vdf，已保留原件";

struct Cursor<'a> {
    data: &'a [u8],
    at: usize,
}
impl<'a> Cursor<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u8]> {
        let bytes = self.data.get(self.at..self.at + count).context(INVALID)?;
        self.at += count;
        Ok(bytes)
    }
    fn string(&mut self) -> Result<&'a [u8]> {
        let n = self
            .data
            .get(self.at..)
            .context(INVALID)?
            .iter()
            .position(|b| *b == 0)
            .context(INVALID)?;
        Ok(&self.take(n + 1)?[..n])
    }
    fn record(&mut self, depth: u8, fields: &mut Fields<'a>, ids: &mut HashSet<u32>) -> Result<()> {
        ensure!(depth < 9, INVALID);
        loop {
            let start = self.at;
            let kind = self.take(1)?[0];
            if kind == 8 {
                return Ok(());
            }
            let key = self.string()?;
            match kind {
                0 => self.record(depth + 1, fields, ids)?,
                1 => {
                    let value = self.string()?;
                    if depth == 0 {
                        for known in [
                            "appname",
                            "exe",
                            "launchoptions",
                            "startdir",
                            "nmodmprofile",
                        ] {
                            if key.eq_ignore_ascii_case(known.as_bytes()) {
                                ensure!(
                                    fields.insert(known, (value, start..self.at)).is_none(),
                                    INVALID
                                );
                            }
                        }
                    }
                }
                2 | 3 | 4 | 6 | 7 => {
                    let value = self.take(if kind == 7 { 8 } else { 4 })?;
                    if kind == 2 && depth == 0 && key.eq_ignore_ascii_case(b"appid") {
                        ids.insert(u32::from_le_bytes(value.try_into().unwrap()));
                    }
                }
                _ => bail!(INVALID),
            }
        }
    }
}
type Fields<'a> = HashMap<&'static str, (&'a [u8], Range<usize>)>;
fn field(out: &mut Vec<u8>, kind: u8, key: &str) {
    out.push(kind);
    out.extend_from_slice(key.as_bytes());
    out.push(0);
}
fn text(out: &mut Vec<u8>, key: &str, value: &str) {
    field(out, 1, key);
    out.extend_from_slice(value.as_bytes());
    out.push(0);
}
fn number(out: &mut Vec<u8>, key: &str, value: u32) {
    field(out, 2, key);
    out.extend_from_slice(&value.to_le_bytes());
}

fn update(input: Option<&[u8]>, shortcut: &Shortcut) -> Result<Option<Vec<u8>>> {
    let input = input.unwrap_or(b"\x00shortcuts\x00\x08\x08");
    ensure!(
        input.len() <= MAX_FILE && input.starts_with(HEADER),
        INVALID
    );
    let exe = format!("\"{}\"", shortcut.executable.display());
    let cwd = format!("\"{}\"", shortcut.cwd.display());
    let mut cursor = Cursor {
        data: input,
        at: HEADER.len(),
    };
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    let mut indexes = HashSet::new();
    let mut next = 0;
    let mut existing = None;
    let mut duplicate = false;
    while cursor.data.get(cursor.at) == Some(&0) {
        cursor.at += 1;
        let index = cursor.string()?;
        ensure!(
            (1..=8).contains(&index.len()) && index.iter().all(u8::is_ascii_digit),
            INVALID
        );
        let index = std::str::from_utf8(index)?.parse::<u32>()?;
        ensure!(indexes.insert(index) && indexes.len() <= 100_000, INVALID);
        next = next.max(index + 1);
        let mut fields = Fields::new();
        cursor.record(0, &mut fields, &mut ids)?;
        let get = |name: &str| fields.get(name).map(|item| item.0);
        if get("nmodmprofile") == Some(shortcut.profile_key.as_bytes()) {
            ensure!(
                existing.is_none(),
                "Duplicate profile shortcuts / 存在多个同一方案的快捷方式"
            );
            existing = Some(fields);
        } else {
            if let Some(name) = get("appname") {
                names.insert(String::from_utf8_lossy(name).to_lowercase());
            }
            if get("exe") == Some(exe.as_bytes())
                && get("launchoptions") == Some(shortcut.args.as_bytes())
            {
                duplicate = true;
            }
        }
    }
    ensure!(cursor.data.get(cursor.at..) == Some(&[8, 8]), INVALID);
    if duplicate {
        return Ok(None);
    }
    let mut chosen = None;
    for suffix in 1..=100_002 {
        let name = if suffix == 1 {
            shortcut.name.clone()
        } else {
            format!("{} ({suffix})", shortcut.name)
        };
        if names.contains(&name.to_lowercase()) {
            continue;
        }
        let appid = crc32fast::hash(format!("{exe}{name}").as_bytes()) | 0x80000000;
        if existing.is_some() || !ids.contains(&appid) {
            chosen = Some((name, appid));
            break;
        }
    }
    let (name, appid) = chosen.context("No free Steam shortcut ID")?;
    let mut output = Vec::with_capacity(input.len() + 1024);
    if let Some(fields) = existing {
        let mut patch = Vec::new();
        for (key, value) in [
            ("AppName", &name),
            ("Exe", &exe),
            ("StartDir", &cwd),
            ("LaunchOptions", &shortcut.args),
        ] {
            let (old, range) = fields
                .get(key.to_ascii_lowercase().as_str())
                .context(INVALID)?;
            if *old != value.as_bytes() {
                patch.push((range.clone(), key, value));
            }
        }
        if patch.is_empty() {
            return Ok(None);
        }
        patch.sort_unstable_by_key(|(range, _, _)| range.start);
        let mut position = 0;
        for (range, key, value) in patch {
            output.extend_from_slice(&input[position..range.start]);
            text(&mut output, key, value);
            position = range.end;
        }
        output.extend_from_slice(&input[position..]);
    } else {
        ensure!(
            next <= 99_999_999,
            "Steam shortcut limit exceeded / 快捷方式编号超限"
        );
        output.extend_from_slice(&input[..cursor.at]);
        field(&mut output, 0, &next.to_string());
        number(&mut output, "appid", appid);
        text(&mut output, "AppName", &name);
        text(&mut output, "Exe", &exe);
        text(&mut output, "NmodmProfile", &shortcut.profile_key);
        text(&mut output, "StartDir", &cwd);
        text(&mut output, "icon", "");
        text(&mut output, "ShortcutPath", "");
        text(&mut output, "LaunchOptions", &shortcut.args);
        number(&mut output, "IsHidden", 0);
        number(&mut output, "AllowDesktopConfig", 1);
        number(&mut output, "AllowOverlay", 1);
        field(&mut output, 0, "tags");
        text(&mut output, "0", "Nmodm");
        output.extend_from_slice(&[8, 8, 8, 8]);
    }
    ensure!(
        output.len() <= MAX_FILE,
        "Steam shortcut file exceeds 8 MiB / 快捷方式文件超过 8 MiB"
    );
    Ok(Some(output))
}

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let Some(meta) = local::inspect(path)? else {
        return Ok(None);
    };
    ensure!(meta.is_file() && meta.len() <= MAX_FILE as u64, INVALID);
    let mut data = Vec::with_capacity(meta.len() as usize);
    File::open(path)?
        .take(MAX_FILE as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() as u64 == meta.len(), INVALID);
    Ok(Some(data))
}
fn publish(path: &Path, expected: Option<&[u8]>, data: &[u8]) -> Result<()> {
    let parent = path.parent().context("Invalid output folder")?;
    ensure!(
        local::inspect(parent)?.is_some_and(|s| s.is_dir()),
        "Steam config missing / Steam 配置目录不存在"
    );
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    ensure!(
        read(path)?.as_deref() == expected,
        "Steam shortcuts changed on disk / Steam 快捷方式已变化，请重试"
    );
    if expected.is_none() {
        tmp.persist_noclobber(path)?;
    } else {
        tmp.persist(path)?;
    }
    Ok(())
}

struct Change {
    file: PathBuf,
    previous: Option<Vec<u8>>,
    updated: Vec<u8>,
}
impl Change {
    fn rollback(&self) -> Result<()> {
        if let Some(original) = &self.previous {
            publish(&self.file, Some(&self.updated), original)?;
        } else {
            ensure!(
                read(&self.file)?.as_ref() == Some(&self.updated),
                "Steam changed after commit"
            );
            fs::remove_file(&self.file)?;
        }
        Ok(())
    }
}

pub struct SteamBatch {
    changes: Vec<Change>,
}
impl SteamBatch {
    pub fn prepare(steam: &Path, ids: &[String], shortcut: &Shortcut) -> Result<Self> {
        ensure!(
            (1..=100).contains(&ids.len()),
            "Select Steam accounts / 请选择 Steam 账号"
        );
        let mut seen = HashSet::new();
        let mut changes = Vec::new();
        let mut used = 0;
        for id in ids {
            ensure!(
                (1..=18).contains(&id.len())
                    && id.bytes().all(|b| b.is_ascii_digit())
                    && seen.insert(id),
                "Invalid Steam account / Steam 账号错误或重复"
            );
            let folder = steam.join("userdata").join(id).join("config");
            ensure!(
                local::inspect(&folder)?.is_some_and(|m| m.is_dir()),
                "Steam config missing / Steam 配置文件夹不存在"
            );
            let file = folder.join("shortcuts.vdf");
            let previous = read(&file)?;
            if let Some(updated) = update(previous.as_deref(), shortcut)? {
                used += previous.as_ref().map_or(0, Vec::len) + updated.len();
                ensure!(
                    used <= MAX_BATCH,
                    "Select fewer Steam accounts / 请减少同时写入的账号数量"
                );
                changes.push(Change {
                    file,
                    previous,
                    updated,
                });
            }
        }
        Ok(Self { changes })
    }

    pub fn count(&self) -> usize {
        self.changes.len()
    }

    #[cfg(windows)]
    pub fn save(self) -> Result<usize> {
        self.save_checked(crate::platform::steam_stopped)
    }

    fn save_checked(self, mut stopped: impl FnMut() -> Result<()>) -> Result<usize> {
        if self.changes.is_empty() {
            return Ok(0);
        }
        stopped()?;
        // Validate every target and write all backups before replacing any VDF.
        for change in &self.changes {
            ensure!(
                read(&change.file)? == change.previous,
                "Steam shortcuts changed / Steam 快捷方式已改变"
            );
            if let Some(bytes) = &change.previous {
                let dest = change
                    .file
                    .with_file_name(format!("shortcuts.vdf.nmodm-{}.bak", Uuid::new_v4()));
                publish(&dest, None, bytes)?;
            }
        }
        for (i, change) in self.changes.iter().enumerate() {
            if let Err(error) = stopped()
                .and_then(|()| publish(&change.file, change.previous.as_deref(), &change.updated))
            {
                let mut failed = vec![];
                for previous in self.changes[..i].iter().rev() {
                    if previous.rollback().is_err() {
                        failed.push(previous.file.display().to_string())
                    }
                }
                ensure!(
                    failed.is_empty(),
                    "Rollback paused. Keep the backups / 回滚暂停，请保留备份 · {} · {error:#}",
                    failed.join(", ")
                );
                return Err(error
                    .context("Unfinished account changes rolled back / 已撤回未完成的账号更改"));
            }
        }
        Ok(self.changes.len())
    }
}
