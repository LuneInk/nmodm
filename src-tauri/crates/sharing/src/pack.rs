//! Export only the files reached from this profile under its own Mods root.
//! Inspection owns the manifest. Writing reopens its exact members with bounded
//! streaming reads and publishes the finished ZIP in one same-folder rename.
use crate::{Progress, label, notify};
use anyhow::{Context, Result, bail, ensure};
use nmodm_vault::local;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::SystemTime,
};
use tempfile::NamedTempFile;
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const MIB: u64 = 1 << 20;
// Leave room for deflate overhead, both directories, and profile metadata.
// Exports retain their own 8 GiB cap, below the vault's local import limit.
const MAX_DATA: u64 = (8192 - 128) * MIB;
const MAX_MEMBERS: usize = 59_999;
const MAX_INDEX: usize = 22 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp {
    size: u64,
    modified: SystemTime,
}
fn stamp(file: &Path) -> Result<Option<Stamp>> {
    local::inspect(file)?
        .map(|m| {
            ensure!(m.is_file(), "Expected a regular file / 需要普通文件");
            Ok(Stamp {
                size: m.len(),
                modified: m.modified()?,
            })
        })
        .transpose()
}

struct Entry {
    file: PathBuf,
    name: String,
    stamp: Stamp,
}

#[derive(Default)]
struct Manifest {
    entries: BTreeMap<String, Entry>,
    visited: HashSet<String>,
    total: u64,
    scanned: usize,
    index_bytes: usize,
    skipped: Vec<String>,
}

fn exclude(name: &str) -> bool {
    name.split('/').any(|part| {
        let part = part.to_ascii_lowercase();
        part.starts_with('.')
            || matches!(
                part.as_str(),
                "external_mods.json" | "current.me3" | "desktop.ini" | "thumbs.db" | "__macosx"
            )
            || matches!(
                part.rsplit_once('.'),
                Some((_, "bak" | "old" | "tmp" | "log" | "dmp" | "lnk" | "url"))
            )
    })
}
fn portable(name: &str) -> bool {
    !name.starts_with(['/', '\\']) && !matches!(name.as_bytes().get(1), Some(b':'))
}
pub(crate) fn reject_absolute(data: &Value) -> Result<()> {
    match data {
        Value::String(s) => ensure!(
            portable(s),
            "Remove absolute local paths from the profile before sharing / 请先移除配置中的本机绝对路径"
        ),
        Value::Array(rows) => {
            for row in rows {
                reject_absolute(row)?
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                ensure!(portable(k), "Absolute profile key / 配置键中含本机路径");
                reject_absolute(v)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn resolve(base: &Path, raw: &str) -> Result<PathBuf> {
    let portable = raw.replace('\\', "/");
    let path = Path::new(&portable);
    let mut result = if path.is_absolute() {
        PathBuf::new()
    } else {
        base.to_owned()
    };
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => ensure!(result.pop(), "Invalid profile path / 配置路径越界"),
            Component::Normal(s) => {
                local::leaf(s.to_str().context("Non-Unicode profile path")?)?;
                result.push(s);
            }
            Component::Prefix(_) | Component::RootDir if path.is_absolute() => {
                result.push(c.as_os_str())
            }
            _ => bail!("Invalid Mod path / Mod 路径无效"),
        }
    }
    Ok(result)
}

fn under(root: &Path, path: &Path) -> Result<Option<String>> {
    if !local::inside(root, path) {
        return Ok(None);
    }
    let suffix = path
        .components()
        .skip(root.components().count())
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    if suffix.is_empty() || exclude(&suffix) {
        return Ok(None);
    }
    // Include "mods/" in the archive path budget.
    local::relative(&format!("mods/{suffix}"))?;
    Ok(Some(suffix))
}

impl Manifest {
    fn include(&mut self, root: &Path, file: &Path) -> Result<()> {
        let Some(relative) = under(root, file)? else {
            return Ok(());
        };
        let key = relative.to_lowercase();
        if self.entries.contains_key(&key) {
            return Ok(());
        }
        let stamp = stamp(file)?.context("Mod file missing during export / 导出期间文件丢失")?;
        self.total = self
            .total
            .checked_add(stamp.size)
            .context("Export size overflow")?;
        let name = format!("mods/{relative}");
        self.index_bytes += name.len() + 96;
        ensure!(
            self.total <= MAX_DATA
                && self.entries.len() < MAX_MEMBERS
                && self.index_bytes <= MAX_INDEX,
            "Bundle exceeds the file or size limit / 整合包文件数量或体积过大"
        );
        self.entries.insert(
            key,
            Entry {
                file: file.to_owned(),
                name,
                stamp,
            },
        );
        Ok(())
    }
    fn tree(&mut self, root: &Path, dir: &Path, progress: &mut Progress<'_>) -> Result<()> {
        let mut todo = vec![dir.to_owned()];
        while let Some(current) = todo.pop() {
            let key = current.to_string_lossy().replace('\\', "/").to_lowercase();
            if !self.visited.insert(key) {
                continue;
            }
            ensure!(
                local::inspect(&current)?.is_some_and(|m| m.is_dir()),
                "Mod directory changed / Mod 目录已改变"
            );
            for entry in fs::read_dir(&current)? {
                self.scanned += 1;
                ensure!(
                    self.scanned <= 120_000,
                    "Too many files or folders / 目录条目过多"
                );
                let path = entry?.path();
                let Some(relative) = under(root, &path)? else {
                    continue;
                };
                if self.scanned.is_multiple_of(64) {
                    notify(progress, "inspect", &relative, self.scanned as u64, 0)?;
                }
                let metadata = local::inspect(&path)?.context("Missing Mod file")?;
                if metadata.is_dir() {
                    todo.push(path)
                } else {
                    self.include(root, &path)?;
                }
            }
        }
        Ok(())
    }
    fn native(&mut self, root: &Path, file: &Path, progress: &mut Progress<'_>) -> Result<()> {
        self.include(root, file)?;
        let stem = file.with_extension("");
        if local::inspect(&stem)?.is_some_and(|m| m.is_dir()) {
            self.tree(root, &stem, progress)?;
        }
        for ext in ["ini", "toml", "cfg", "json", "conf"] {
            let sibling = file.with_extension(ext);
            if local::inspect(&sibling)?.is_some_and(|m| m.is_file()) {
                self.include(root, &sibling)?;
            }
        }
        Ok(())
    }
}

pub struct Export {
    document: Value,
    filename: String,
    target: PathBuf,
    previous: Option<Stamp>,
    manifest: Manifest,
}

impl Export {
    /// The document has already been normalized by the host's ME3 codec.
    pub fn inspect(
        mut document: Value,
        name: &str,
        profile: &Path,
        mods: &Path,
        target: &Path,
        progress: &mut Progress<'_>,
    ) -> Result<Self> {
        ensure!(
            target
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("zip"))
                && !local::inside(mods, target),
            "Choose a ZIP outside Mods / 请选择 Mod 目录以外的 ZIP 文件"
        );
        let previous = stamp(target)?;
        ensure!(
            local::inspect(target.parent().context("No target folder")?)?
                .is_some_and(|m| m.is_dir()),
            "Output folder missing / 输出目录不存在"
        );
        let base = profile.parent().context("No profile folder")?;
        local::inspect(profile)?;
        local::inspect(mods)?;
        let mut manifest = Manifest::default();
        for group in ["packages", "natives"] {
            let native = group == "natives";
            let rows = document[group]
                .as_array_mut()
                .context("Invalid profile entries")?;
            ensure!(
                rows.len() <= 20_000,
                "Too many profile entries / 配置条目过多"
            );
            let original = std::mem::take(rows);
            for mut row in original {
                let pending = row["nmodm_pending"] == true;
                if row["enabled"] == false && !pending {
                    continue;
                }
                let raw = row["path"].as_str().context("Missing Mod path")?;
                let file = resolve(base, raw)?;
                let relative = under(mods, &file)?;
                let available = if !pending && relative.is_some() {
                    local::inspect(&file)?
                        .is_some_and(|m| if native { m.is_file() } else { m.is_dir() })
                } else {
                    false
                };
                if available {
                    let relative = relative.context("Missing local Mod path")?;
                    notify(
                        progress,
                        "inspect",
                        &relative,
                        manifest.entries.len() as u64,
                        0,
                    )?;
                    if native {
                        ensure!(
                            relative.to_lowercase().ends_with(".dll"),
                            "A native Mod must be a DLL / 原生 Mod 需要 DLL 文件"
                        );
                        manifest.native(mods, &file, progress)?;
                    } else {
                        manifest.tree(mods, &file, progress)?;
                    }
                    row["path"] = json!(format!("mods/{relative}"));
                } else {
                    let base = file
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("external");
                    manifest.skipped.push(base.to_owned());
                    if !row["nexus_link"].is_string() {
                        continue;
                    }
                    let id = format!("Nexus-{}", manifest.skipped.len());
                    row["path"] = json!(if native {
                        format!("mods/{id}/{id}.dll")
                    } else {
                        format!("mods/{id}")
                    });
                    row["enabled"] = json!(false);
                    row["nmodm_pending"] = json!(true);
                }
                if row["id"].as_str().is_some_and(|s| !portable(s)) {
                    row.as_object_mut()
                        .context("Invalid profile row")?
                        .remove("id");
                }
                rows.push(row);
            }
        }
        if let Some(meta) = document.get_mut("metadata").and_then(Value::as_object_mut) {
            meta.remove("install_script");
        }
        reject_absolute(&document)?;
        Ok(Self {
            document,
            filename: format!("{}.me3", label(name)),
            target: target.to_owned(),
            previous,
            manifest,
        })
    }
    pub fn document(&self) -> &Value {
        &self.document
    }
    pub fn summary(&self) -> Value {
        json!({"target":self.target,"files":self.manifest.entries.len(),"bytes":self.manifest.total,"skipped":self.manifest.skipped})
    }
    pub fn write(self, rendered: &str, progress: &mut Progress<'_>) -> Result<Value> {
        ensure!(
            !rendered.is_empty() && rendered.len() <= 2 * MIB as usize,
            "Invalid profile size / 配置文件大小无效"
        );
        let parent = self.target.parent().context("Missing output folder")?;
        ensure!(
            stamp(&self.target)? == self.previous,
            "ZIP destination changed / ZIP 目标已更改"
        );
        let mut tmp = NamedTempFile::new_in(local::tempfile_path(parent)?)?;
        let mut zip = ZipWriter::new(tmp.as_file_mut());
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file(&self.filename, options)?;
        zip.write_all(rendered.as_bytes())?;
        if self.manifest.entries.is_empty() {
            zip.add_directory("mods/", options)?;
        }
        let mut bytes = 0u64;
        let total = self.manifest.total;
        let mut buf = vec![0; 128 * 1024];
        for entry in self.manifest.entries.values() {
            notify(progress, "pack", &entry.name, bytes, total)?;
            ensure!(
                stamp(&entry.file)?.as_ref() == Some(&entry.stamp),
                "Mod changed during export / 导出时 Mod 文件已更改"
            );
            let mut opts = OpenOptions::new();
            opts.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                opts.share_mode(1);
            }
            let mut input = opts.open(&entry.file)?;
            zip.start_file(
                &entry.name,
                options.large_file(entry.stamp.size >= u32::MAX as u64 - 64 * MIB),
            )?;
            let mut left = entry.stamp.size;
            while left != 0 {
                let length = left.min(buf.len() as u64) as usize;
                input.read_exact(&mut buf[..length])?;
                zip.write_all(&buf[..length])?;
                left -= length as u64;
                bytes += length as u64;
                notify(progress, "pack", &entry.name, bytes, total)?;
            }
            ensure!(
                input.metadata()?.len() == entry.stamp.size
                    && input.metadata()?.modified()? == entry.stamp.modified,
                "Mod changed during export / 导出时 Mod 文件已更改"
            );
        }
        zip.finish()?;
        tmp.as_file().sync_all()?;
        ensure!(
            tmp.as_file().metadata()?.len() <= 8192 * MIB && total == bytes,
            "Export exceeds 8 GiB / 导出文件超出 8 GiB"
        );
        notify(progress, "commit", &self.filename, bytes, total)?;
        ensure!(
            stamp(&self.target)? == self.previous,
            "ZIP destination changed / ZIP 目标已更改"
        );
        let target = local::tempfile_path(&self.target)?;
        if self.previous.is_some() {
            tmp.persist(target)?;
        } else {
            tmp.persist_noclobber(target)?;
        }
        Ok(self.summary())
    }
}
