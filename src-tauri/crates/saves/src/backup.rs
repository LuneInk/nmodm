use crate::{
    archive::{self, Hashes, LIMIT, MAX_ARCHIVE, MAX_ENTRIES, MAX_FILE, MAX_TOTAL},
    location, BUSY, CHANGED,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, Metadata},
    io::{self, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Instant,
};
use tempfile::NamedTempFile;
use time::{Duration, OffsetDateTime};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

pub enum Kind<'a> {
    Manual {
        name: Option<&'a str>,
        steam: &'a str,
    },
    Auto {
        keep: usize,
    },
}

fn manual_time() -> String {
    #[cfg(windows)]
    let (y, m, d, h, min) = {
        use windows_sys::Win32::{Foundation::SYSTEMTIME, System::SystemInformation::GetLocalTime};
        let mut t = SYSTEMTIME::default();
        // SAFETY: t is an initialized writable SYSTEMTIME.
        unsafe { GetLocalTime(&mut t) };
        (t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute)
    };
    #[cfg(not(windows))]
    let (y, m, d, h, min) = {
        let now = OffsetDateTime::now_utc();
        (
            now.year(),
            now.month() as u8,
            now.day(),
            now.hour(),
            now.minute(),
        )
    };
    format!("{:02}-{m:02}-{d:02}_{h:02}-{min:02}", y % 100)
}

fn auto_name(t: OffsetDateTime) -> String {
    format!(
        "auto-{:04}-{:02}-{:02}T{:02}-{:02}-{:02}-{:03}Z.zip",
        t.year(),
        t.month() as u8,
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

pub(crate) fn generated(name: &str) -> bool {
    const PATTERN: &[u8] = b"auto-0000-00-00T00-00-00-000Z.zip";
    name.len() == PATTERN.len()
        && name.bytes().zip(PATTERN).all(|(c, &mask)| {
            if mask == b'0' {
                c.is_ascii_digit()
            } else {
                c == mask
            }
        })
}

fn destination(root: &Path, kind: &Kind) -> Result<PathBuf> {
    const DUPLICATE: &str = "A backup with that name already exists / 同名备份已存在";
    let dir = root.join("Backup");
    let taken: HashSet<_> = location::list(root)?
        .into_iter()
        .map(|n| n.to_lowercase())
        .collect();
    let now = OffsetDateTime::now_utc();
    let time = manual_time();
    for n in 1..=16_384 {
        let name = match kind {
            Kind::Manual {
                name: Some(name), ..
            } => {
                ensure!(
                    location::valid_zip(name) && !generated(name),
                    location::ARCHIVE_NAME
                );
                ensure!(n == 1, DUPLICATE);
                (*name).to_string()
            }
            Kind::Manual { name: None, steam } => {
                ensure!(
                    steam.len() <= 32 && steam.bytes().all(|s| s.is_ascii_digit()),
                    location::ARCHIVE_NAME
                );
                let prefix = if steam.is_empty() {
                    String::new()
                } else {
                    format!("{steam}-")
                };
                let suffix = if n == 1 {
                    String::new()
                } else {
                    format!("-{n:03}")
                };
                format!("{prefix}backup-{time}{suffix}.zip")
            }
            Kind::Auto { .. } => auto_name(now + Duration::milliseconds(n - 1)),
        };
        let path = dir.join(&name);
        if !taken.contains(&name.to_lowercase()) && location::inspect(&path)?.is_none() {
            return Ok(path);
        }
    }
    bail!(DUPLICATE)
}

#[derive(Default)]
pub struct Inventory {
    pub files: BTreeMap<String, (PathBuf, Metadata)>,
    nodes: usize,
    bytes: u64,
}

// A matching stem alone is not sufficient: ER0000.txt, a .bak companion or a
// placeholder must never qualify a folder for automatic backup retention.
fn is_slot(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit('/').next().unwrap_or_default().rsplit_once('.') else {
        return false;
    };
    !stem.trim().is_empty()
        && matches!(
            ext.to_ascii_lowercase().as_str(),
            "sl2"
                | "co2"
                | "co3"
                | "sl3"
                | "sl1"
                | "sav"
                | "save"
                | "savegame"
                | "er0000"
                | "s1"
                | "s2"
        )
}

impl Inventory {
    pub fn empty_folder(&self) -> bool {
        self.nodes == 1 && self.files.is_empty()
    }

    pub fn slots(&self) -> impl Iterator<Item = (&str, u64)> {
        self.files
            .iter()
            .filter(|(name, _)| is_slot(name))
            .map(|(name, (_, meta))| {
                // Inventory keys begin with their scanned root. A manual single-file
                // backup has only a leaf and is already relative to the destination.
                (
                    name.split_once('/').map_or(name.as_str(), |(_, rel)| rel),
                    meta.len(),
                )
            })
    }

    pub fn has_complete_slots(&self) -> bool {
        let mut slots = self.slots().peekable();
        slots.peek().is_some() && slots.all(|(_, size)| size > 0)
    }

    fn add(&mut self, path: &Path, relative: String, depth: usize, start: Instant) -> Result<()> {
        archive::check(start)?;
        self.nodes += 1;
        ensure!(
            depth <= archive::DEPTH && relative.len() <= 1024 && self.nodes <= MAX_ENTRIES * 4,
            LIMIT
        );
        let info = fs::symlink_metadata(path).context(BUSY)?;
        location::reject_link(&info)?;
        if info.is_dir() {
            for result in fs::read_dir(path).context(BUSY)? {
                let child = result.context(BUSY)?.path();
                let name = location::basename(&child)?;
                self.add(&child, format!("{relative}/{name}"), depth + 1, start)?;
            }
        } else {
            ensure!(
                self.files.len() < MAX_ENTRIES && info.len() <= MAX_FILE,
                LIMIT
            );
            self.bytes += info.len();
            ensure!(self.bytes <= MAX_TOTAL, LIMIT);
            archive::check_source_name(&relative)?;
            self.files.insert(relative, (path.to_owned(), info));
        }
        Ok(())
    }
    pub fn scan(path: &Path, start: Instant) -> Result<Self> {
        let mut snapshot = Self::default();
        location::inspect(path)?.context("Save folder not found / 存档路径不存在")?;
        snapshot.add(path, location::basename(path)?.to_owned(), 1, start)?;
        Ok(snapshot)
    }
    pub fn unchanged(&self, path: &Path, start: Instant) -> Result<()> {
        let now = Self::scan(path, start)?;
        ensure!(
            self.nodes == now.nodes
                && self.files.len() == now.files.len()
                && self.files.iter().all(|(name, (_, m))| now
                    .files
                    .get(name)
                    .is_some_and(|(_, new)| location::same(m, new))),
            CHANGED
        );
        Ok(())
    }
}

// Bound actual disk writes as well as the declared archive metadata.
struct Capped<'a>(&'a mut File, u64);
impl Write for Capped<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.1.saturating_add(buf.len() as u64) > MAX_ARCHIVE {
            return Err(io::Error::other(LIMIT));
        }
        let written = self.0.write(buf)?;
        self.1 += written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
impl Seek for Capped<'_> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.1 = self.0.seek(pos)?;
        Ok(self.1)
    }
}

fn write_zip(out: &mut File, inventory: &Inventory, start: Instant) -> Result<Hashes> {
    let mut zip = ZipWriter::new(Capped(out, 0));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut result = Hashes::new();
    for (name, (path, initial)) in &inventory.files {
        archive::check(start)?;
        let (mut input, stamp) = location::open(path)?;
        ensure!(location::same(initial, &stamp), CHANGED);
        zip.start_file(name, options).context(BUSY)?;
        let digest = archive::transfer(&mut input, &mut zip, stamp.len(), start, CHANGED)?;
        ensure!(
            location::same(&stamp, &input.metadata().context(BUSY)?),
            CHANGED
        );
        result.insert(name.clone(), digest);
    }
    zip.finish().context("Cannot finish ZIP. Check disk space and size limits. / 备份包写入失败，请检查剩余空间和大小限制")?;
    out.sync_all().context(BUSY)?;
    Ok(result)
}

pub fn create(
    root: &Path,
    source: &Path,
    kind: Kind,
    progress: &mut dyn FnMut(u64, &str),
) -> Result<Value> {
    let start = Instant::now();
    location::check_save(root, source)?.context("Save folder not found / 存档路径不存在")?;
    let dest = destination(root, &kind)?;
    progress(10, "Inspecting saves / 正在检查存档");
    let inventory = Inventory::scan(source, start)?;
    ensure!(!inventory.files.is_empty(), archive::EMPTY);
    let recognized = inventory.has_complete_slots();
    if matches!(kind, Kind::Auto { .. }) {
        ensure!(recognized, "No recognized save or an empty save file. Check the source folder. No older backups were removed. / 未找到可识别的存档本体，或存档为空。请检查源目录，旧备份均已保留。");
    }
    let dir = root.join("Backup");
    location::directory(&dir)?;
    let mut temp = NamedTempFile::new_in(&dir).context(BUSY)?;
    progress(30, "Compressing saves / 正在压缩存档");
    let expected = write_zip(temp.as_file_mut(), &inventory, start)?;
    progress(70, "Verifying the archive / 正在回读校验备份包");
    let actual = archive::decode(temp.as_file_mut(), None, start)?;
    ensure!(expected == actual, archive::INVALID);
    #[cfg(windows)]
    let evidence = matches!(kind, Kind::Auto { .. })
        .then(|| crate::retention::capture(&dir, source, &inventory, temp.as_file_mut(), start));
    inventory.unchanged(source, start)?;
    ensure!(location::inspect(&dest)?.is_none(), CHANGED);
    temp.persist_noclobber(&dest).context(BUSY)?;
    let mut outcome = json!({"success":true,"backupPath":dest,"files":actual.len()});
    // Retention failure cannot turn a successful and verified backup into a failed backup.
    if let Kind::Auto { keep } = kind {
        #[cfg(windows)]
        let rotation = evidence
            .context(BUSY)?
            .and_then(|proof| crate::retention::rotate(root, source, &dest, keep, &proof, start));
        #[cfg(not(windows))]
        let rotation: Result<(usize, usize)> = {
            let _ = keep;
            Err(anyhow::anyhow!(
                "No machine-bound backup proof on this platform"
            ))
        };
        match rotation {
            Ok((count, skipped)) => {
                outcome["pruned"] = json!(count);
                if skipped != 0 {
                    outcome["warning"] = json!(format!("Kept {skipped} older backups with a different source or save layout, or without a verified local receipt. / 因来源或存档槽位不同，或无法核验本机创建凭据，已保留 {skipped} 个旧自动备份。"));
                }
            }
            Err(_) => {
                outcome["pruned"] = json!(0);
                outcome["warning"] = json!("Backup saved. Could not verify local ownership, so older backups were retained. / 已保存备份。无法确认本机创建凭据，已保留旧自动备份。");
            }
        }
    }
    if recognized {
        progress(100, "Backup verified / 备份已校验");
    } else {
        let message = "ZIP verified. Save layout not confirmed. Restore may be unavailable. / 压缩包已校验，但未能确认有效存档，可能无法通过管理器恢复。";
        outcome["warning"] = json!(message);
        progress(100, message);
    }
    Ok(outcome)
}
