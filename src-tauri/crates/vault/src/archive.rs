//! Inspect first, extract to a fresh private directory second. Archive names are
//! never passed to a decoder's filesystem extraction API. All formats share one
//! namespace validator and one byte budget, including Windows path semantics.
use crate::{paths::*, Progress, Request};
use anyhow::{ensure, Context, Result};
use rar_reader::{Archive as Rar, Limits};
use sevenz_rust2::{ArchiveReader, Password};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use zip::{CompressionMethod, ZipArchive};

// Local single-volume archives are streamed to private staging. This is
// independent of the member, expanded, metadata and network transfer limits.
pub const MAX_ARCHIVE_BYTES: u64 = 16 * 1024 * MIB;
const SINGLE: u64 = 8192 * MIB;
const EXPANDED: u64 = 32768 * MIB;
const METADATA: u64 = 24 * MIB;
const MEMORY: u64 = 256 * MIB;
const MAX_TIME: Duration = Duration::from_secs(30 * 60);
pub const ASSET_DIRS: &[&str] = &[
    "msg",
    "param",
    "chr",
    "cutscene",
    "other",
    "script",
    "sfx",
    "map",
    "parts",
    "menu",
    "movie",
    "sd",
    "event",
    "obj",
    "asset",
    "action",
    "gparam",
    "sound",
    "material",
    "font",
    "shader",
    "mtd",
    "mapstudio",
];
pub fn asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "regulation.bin"
        || matches!(
            lower.rsplit_once('.'),
            Some((
                _,
                "pak" | "bnd" | "bhd" | "bdt" | "dcx" | "emevd" | "tpf" | "hkx"
            ))
        )
}
/// Loader and runtime DLLs distributed beside a Mod are not independent
/// plugins. Keep their files, but never offer them for automatic activation.
pub fn dll(name: &str) -> bool {
    let s = name.to_ascii_lowercase();
    s.ends_with(".dll")
        && !matches!(
            s.as_str(),
            "libzstd.dll"
                | "oo2core_9_win64.dll"
                | "steam_api64.dll"
                | "dinput8.dll"
                | "modengine2.dll"
                | "mod_loader.dll"
                | "lua.dll"
                | "zlib1.dll"
                | "hooklibraryx64.dll"
                | "minhook.x64.dll"
                | "me3_mod_host.dll"
        )
}

#[derive(Debug, Clone)]
pub(crate) struct Item {
    pub path: String,
    pub dir: bool,
    pub bytes: u64,
    pub stamp: u128,
}
impl Item {
    fn new(raw: &str, dir: bool, bytes: u64, stamp: u128) -> Result<Self> {
        let normalized = raw.replace('\\', "/");
        let mut trimmed = normalized.as_str();
        while let Some(rest) = trimmed.strip_prefix("./") {
            trimmed = rest;
        }
        if dir {
            trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
        }
        ensure!(
            bytes <= SINGLE && (!dir || bytes == 0),
            "Invalid entry size / 文件大小超出限制"
        );
        Ok(Self {
            path: relative(trimmed)?,
            dir,
            bytes,
            stamp,
        })
    }
    pub fn protected(&self) -> bool {
        self.path.split('/').any(|part| {
            let name = part.to_ascii_lowercase();
            name.starts_with(".nmodm")
                || name == "__macosx"
                || name == "external_mods.json"
                || name.ends_with(".nmodm.bak")
        })
    }
}
pub(crate) fn validate(items: &[Item]) -> Result<u64> {
    ensure!(
        !items.is_empty() && items.len() <= MAX_FILES,
        "Invalid entry count / 包内文件为空或超过上限"
    );
    let (mut size, mut meta) = (0u64, 0u64);
    let mut seen = HashMap::new();
    let mut parents = HashSet::new();
    for item in items {
        size += item.bytes;
        meta += item.path.len() as u64 + 46;
        ensure!(
            size <= EXPANDED && meta <= METADATA,
            "Archive size or metadata limit exceeded / 整合包数据超出限制"
        );
        let key = item.path.to_lowercase();
        ensure!(
            seen.insert(key.clone(), item.dir).is_none() && (item.dir || !parents.contains(&key)),
            "Duplicate target / 包中有重复目标"
        );
        for (i, _) in key.match_indices('/') {
            let part = &key[..i];
            ensure!(
                seen.get(part) != Some(&false),
                "A file is used as a folder / 文件和目录冲突"
            );
            parents.insert(part.to_owned());
            ensure!(
                parents.len() <= MAX_FILES,
                "Directory limit exceeded / 目录数量超过上限"
            );
        }
    }
    Ok(size)
}

enum Source {
    Local(Vec<PathBuf>),
    Zip(Box<ZipArchive<BufReader<File>>>),
    Seven(Box<ArchiveReader<BufReader<File>>>),
    Rar(Box<Rar<BufReader<File>>>),
}

pub(crate) struct Input {
    pub items: Vec<Item>,
    pub fingerprint: String,
    pub basename: String,
    pub suggested: String,
    pub archive: bool,
    reader: Source,
}

// Keep the ZIP parser from allocating a user-controlled central-directory table
// before the regular member limits run. Only a plain single-volume ZIP/ZIP64
// with an unambiguous end record is accepted.
fn bound_zip(f: &mut File, len: u64) -> Result<usize> {
    let window = len.min(65558);
    f.seek(SeekFrom::Start(len - window))?;
    let mut tail = vec![0; window as usize];
    f.read_exact(&mut tail)?;
    // A stored nested ZIP may itself contain an end marker within this window.
    // Only accept a marker whose own comment ends exactly at EOF.
    let mut pos = tail
        .windows(22)
        .enumerate()
        .filter(|(i, s)| {
            s.starts_with(b"PK\x05\x06")
                && *i + 22 + u16::from_le_bytes([s[20], s[21]]) as usize == tail.len()
        })
        .map(|(i, _)| i);
    let offset = pos
        .next()
        .context("Missing ZIP footer / ZIP 文件结构不完整")?;
    ensure!(
        pos.next().is_none() && offset + 22 <= tail.len(),
        "Ambiguous ZIP footer / ZIP 结束记录无效"
    );
    let end = &tail[offset..];
    let u16le = |s: &[u8]| u16::from_le_bytes([s[0], s[1]]) as u64;
    let u32le = |s: &[u8]| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as u64;
    let u64le = |s: &[u8]| u64::from_le_bytes(s[..8].try_into().unwrap());
    ensure!(
        end.len() == 22 + u16le(&end[20..]) as usize
            && u32le(&end[4..]) == 0
            && u16le(&end[8..]) == u16le(&end[10..]),
        "Split or malformed ZIP / 不支持分卷或无效 ZIP"
    );
    let end_pos = len - window + offset as u64;
    let mut count = u16le(&end[10..]);
    let mut bytes = u32le(&end[12..]);
    let mut start = u32le(&end[16..]);
    let mut bound = end_pos;
    if end_pos >= 20 {
        let mut locator = [0u8; 20];
        f.seek(SeekFrom::Start(end_pos - 20))?;
        f.read_exact(&mut locator)?;
        if locator.starts_with(b"PK\x06\x07") {
            let p = u64le(&locator[8..]);
            ensure!(
                u32le(&locator[4..]) == 0
                    && u32le(&locator[16..]) == 1
                    && p.checked_add(76) == Some(end_pos),
                "Unsupported ZIP64 footer"
            );
            let mut record = [0u8; 56];
            f.seek(SeekFrom::Start(p))?;
            f.read_exact(&mut record)?;
            ensure!(
                record.starts_with(b"PK\x06\x06")
                    && u64le(&record[4..]) == 44
                    && u64le(&record[16..]) == 0
                    && u64le(&record[24..]) == u64le(&record[32..]),
                "Invalid ZIP64 metadata"
            );
            let actual = (
                u64le(&record[32..]),
                u64le(&record[40..]),
                u64le(&record[48..]),
            );
            ensure!(
                (count == 65535 || count == actual.0)
                    && (bytes == u32::MAX as u64 || bytes == actual.1)
                    && (start == u32::MAX as u64 || start == actual.2),
                "Conflicting ZIP64 fields"
            );
            (count, bytes, start) = actual;
            bound = p;
        }
    }
    ensure!(
        (1..=MAX_FILES as u64).contains(&count)
            && bytes <= METADATA
            && bytes >= count * 46
            && start.checked_add(bytes) == Some(bound),
        "Invalid or oversized ZIP index / ZIP 目录或数量超过上限"
    );
    // Bound every variable-length central-directory field before handing it to
    // the ZIP library. Avoid trusting a small declared index with large records.
    let mut header = [0u8; 46];
    f.seek(SeekFrom::Start(start))?;
    let mut directory = BufReader::new(f.take(bytes));
    let mut consumed = 0;
    for _ in 0..count {
        directory.read_exact(&mut header)?;
        ensure!(
            header.starts_with(b"PK\x01\x02")
                && u16le(&header[34..]) == 0
                && u16le(&header[8..]) & 0x2041 == 0
                && u32le(&header[38..]) & 0x400 == 0,
            "Unsupported ZIP member / 不支持加密、分卷或链接条目"
        );
        let name = u16le(&header[28..]);
        ensure!(
            (1..=4096).contains(&name),
            "Invalid ZIP member name / ZIP 文件名长度无效"
        );
        let variable = name + u16le(&header[30..]) + u16le(&header[32..]);
        consumed += 46 + variable;
        ensure!(
            consumed <= bytes,
            "Invalid ZIP record length / ZIP 条目长度异常"
        );
        ensure!(
            io::copy(&mut directory.by_ref().take(variable), &mut io::sink())? == variable,
            "Truncated ZIP record"
        );
    }
    ensure!(
        consumed == bytes,
        "Unexpected ZIP metadata / ZIP 中存在未声明的目录信息"
    );
    f.rewind()?;
    Ok(count as usize)
}

fn zip_input(mut file: File, len: u64) -> Result<(Source, Vec<Item>)> {
    let count = bound_zip(&mut file, len)?;
    let mut archive = ZipArchive::new(BufReader::new(file))?;
    ensure!(
        archive.len() == count && !archive.has_duplicate_names() && archive.offset() == 0,
        "Duplicate or hidden ZIP entries / ZIP 条目重复或异常"
    );
    let mut items = Vec::with_capacity(count);
    for i in 0..count {
        let entry = archive.by_index_data(i)?;
        let mode = entry.unix_mode().unwrap_or(0) & 0xf000;
        ensure!(
            !entry.encrypted()
                && !entry.is_symlink()
                && matches!(mode, 0 | 0x4000 | 0x8000)
                && matches!(
                    entry.compression(),
                    CompressionMethod::Deflated | CompressionMethod::Stored
                ),
            "Unsupported ZIP member / 不支持链接、加密或该 ZIP 压缩方式"
        );
        let name = std::str::from_utf8(entry.name_raw())
            .context("ZIP names must be UTF-8 / ZIP 文件名需要为 UTF-8")?;
        ensure!(
            entry.size() <= 16 * MIB
                || entry.size() <= entry.compressed_size().saturating_mul(4096),
            "Unsafe compression ratio / 压缩率异常"
        );
        items.push(Item::new(
            name,
            entry.is_dir(),
            entry.size(),
            entry.crc32() as u128,
        )?);
    }
    validate(&items)?;
    archive
        .validate_header_consistency()
        .context("Invalid ZIP headers / ZIP 条目不一致")?;
    Ok((Source::Zip(Box::new(archive)), items))
}
fn seven_input(file: File) -> Result<(Source, Vec<Item>)> {
    let mut archive = ArchiveReader::new_with_memory_limit(
        BufReader::new(file),
        Password::empty(),
        (MEMORY / 1024) as usize,
    )?;
    archive.set_thread_count(1);
    let header = archive.archive();
    ensure!(
        header.files.len() <= MAX_FILES,
        "Too many 7z entries / 7z 条目过多"
    );
    let mut items = Vec::new();
    for (i, entry) in header.files.iter().enumerate() {
        let attr = entry.windows_attributes;
        let mode = (attr >> 16) & 0xf000;
        ensure!(
            !entry.is_anti_item
                && !header.is_file_encrypted(i)
                && (!entry.has_windows_attributes
                    || (attr & 0x400 == 0 && matches!(mode, 0 | 0x4000 | 0x8000))),
            "Unsupported 7z member / 不支持链接、删除标记或加密的 7z 文件"
        );
        items.push(Item::new(
            &entry.name,
            entry.is_directory,
            entry.size,
            entry.crc as u128,
        )?);
    }
    Ok((Source::Seven(Box::new(archive)), items))
}
fn rar_input(file: File) -> Result<(Source, Vec<Item>)> {
    let mut limits = Limits::default();
    limits.max_entries = MAX_FILES as u32;
    limits.max_entry_size = SINGLE;
    limits.max_total_size = EXPANDED;
    limits.max_memory = MEMORY;
    limits.max_volumes = 1;
    limits.sfx_search = 0;
    let archive = Rar::with_limits(BufReader::new(file), limits)?;
    ensure!(
        !archive.is_multi_volume() && archive.sfx_offset() == 0,
        "Unsupported RAR layout / 不支持分卷或自解压 RAR"
    );
    let mut items = Vec::new();
    for entry in archive.entries() {
        let point = entry.host_os == rar_reader::HostOs::Windows && entry.attributes & 0x400 != 0;
        ensure!(
            !entry.encrypted && !entry.is_link() && !point && (entry.is_dir() || entry.is_file()),
            "Unsupported RAR member / 不支持链接或加密 RAR"
        );
        let digest = Sha256::digest(format!("{:?}", entry.checksum));
        let stamp = u128::from_le_bytes(digest[..16].try_into().unwrap());
        items.push(Item::new(&entry.name, entry.is_dir(), entry.size, stamp)?);
    }
    Ok((Source::Rar(Box::new(archive)), items))
}

fn folder_items(
    root: &Path,
    prefix: &str,
    items: &mut Vec<Item>,
    files: &mut Vec<PathBuf>,
    notify: &mut Progress<'_>,
) -> Result<()> {
    for name in entries(root, MAX_FILES)? {
        ensure!(
            items.len() < MAX_FILES,
            "Folder entry limit exceeded / 目录中条目过多"
        );
        leaf(&name)?;
        let path = root.join(&name);
        let m = stat_child(&path)?.context("Mod changed / 源文件已变化")?;
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        items.push(Item::new(
            &rel,
            m.is_dir(),
            if m.is_dir() { 0 } else { m.len() },
            nanos(&m),
        )?);
        files.push(path.clone());
        if items.len() % 128 == 0 {
            notify("inspect", &rel, items.len() as u64, 0).map_err(anyhow::Error::msg)?;
        }
        if m.is_dir() {
            folder_items(&path, &rel, items, files, notify)?;
        }
    }
    Ok(())
}
impl Input {
    pub fn open(layout: &Layout, req: &Request, notify: &mut Progress<'_>) -> Result<Self> {
        let path = req
            .source
            .as_deref()
            .context("Select a Mod source / 请选择 Mod")?;
        let m = stat_local(path)?.context("Mod source not found / 来源文件不存在")?;
        let basename = file_name(path)?;
        notify("inspect", &basename, 0, 0).map_err(anyhow::Error::msg)?;
        let suggested = if m.is_dir() {
            basename.clone()
        } else {
            path.file_stem()
                .and_then(|s| s.to_str())
                .context("Invalid basename")?
                .to_owned()
        };
        let ext = path
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase();
        let archive = m.is_file() && matches!(ext.as_str(), "zip" | "7z" | "rar");
        let (reader, items) = if archive {
            ensure!(
                req.group.is_none() && m.len() <= MAX_ARCHIVE_BYTES,
                "Archive must be a single file up to 16 GiB / 整合包必须是单个不超过 16 GiB 的文件"
            );
            if let Some(size) = req.nexus.as_ref().and_then(|v| v["expectedBytes"].as_u64()) {
                ensure!(
                    m.len() == size,
                    "Nexus file size mismatch / 文件大小与 Nexus 不符"
                );
            }
            let mut opts = OpenOptions::new();
            opts.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                opts.share_mode(1);
            }
            let f = opts
                .open(path)
                .context("File is busy or incomplete / 文件被占用或尚未下载完成")?;
            ensure!(
                f.metadata()?.len() == m.len(),
                "Source changed / 来源文件已更改"
            );
            match ext.as_str() {
                "zip" => zip_input(f, m.len())?,
                "7z" => seven_input(f)?,
                _ => rar_input(f)?,
            }
        } else if m.is_dir() {
            ensure!(
                req.group.is_none()
                    && !inside(path, &layout.mods)
                    && !inside(path, &layout.vault)
                    && !inside(path, &layout.workspace),
                "Select one Mod, not its parent / 请选择单个 Mod 目录"
            );
            let mut items = Vec::new();
            let mut files = Vec::new();
            let prefix = if ASSET_DIRS.contains(&basename.to_ascii_lowercase().as_str()) {
                basename.as_str()
            } else {
                ""
            };
            folder_items(path, prefix, &mut items, &mut files, notify)?;
            (Source::Local(files), items)
        } else {
            let paths = req.group.clone().unwrap_or_else(|| vec![path.to_owned()]);
            ensure!(
                paths.len() <= 500 && paths.first().is_some_and(|p| p == path),
                "Invalid loose file group / 散装文件选择无效"
            );
            let mut items = Vec::new();
            for p in &paths {
                let name = file_name(p)?;
                let info = stat_local(p)?.context("File not found / 找不到文件")?;
                ensure!(
                    info.is_file() && (asset(&name) || dll(&name)),
                    "Unsupported loose file / 不支持此散装文件"
                );
                items.push(Item::new(&name, false, info.len(), nanos(&info))?);
            }
            (Source::Local(paths), items)
        };
        let size = validate(&items)?;
        ensure!(
            !archive || size <= 16 * MIB || size <= m.len().saturating_mul(4096),
            "Unsafe archive compression ratio / 整合包压缩率异常"
        );
        let mut digest = Sha256::new();
        digest.update(format!(
            "{:?}:{:?}:{}:{}",
            path,
            req.group,
            m.len(),
            nanos(&m)
        ));
        for i in &items {
            digest.update(format!("\0{}:{}:{}:{}", i.path, i.dir, i.bytes, i.stamp));
        }
        Ok(Self {
            reader,
            items,
            fingerprint: format!("{:x}", digest.finalize()),
            basename,
            suggested,
            archive,
        })
    }

    pub fn extract(
        self,
        root: &Path,
        selection: &BTreeMap<usize, String>,
        notify: &mut Progress<'_>,
    ) -> Result<()> {
        let files: Vec<_> = selection
            .iter()
            .map(|(i, name)| {
                let item = self.items.get(*i).context("Invalid archive selection")?;
                Ok(Item {
                    path: relative(name)?,
                    ..item.clone()
                })
            })
            .collect::<Result<_>>()?;
        let total = validate(&files)?;
        ensure!(
            stat_local(root)?.is_some_and(|x| x.is_dir()) && fs::read_dir(root)?.next().is_none(),
            "Staging area not empty / 暂存目录必须为空"
        );
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
            let path: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
            let mut available = 0u64;
            // SAFETY: path is NUL terminated and available points to an initialized u64.
            if unsafe {
                GetDiskFreeSpaceExW(
                    path.as_ptr(),
                    &mut available,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            } != 0
            {
                ensure!(
                    available > total + 32 * MIB,
                    "Insufficient free space / 可用磁盘空间不足"
                );
            }
        }
        let phase = if self.archive { "extract" } else { "copy" };
        let mut tracker = Tracker {
            started: Instant::now(),
            total,
            done: 0,
            phase,
            notify,
            root,
        };
        let mut reader = self.reader;
        match &mut reader {
            Source::Seven(seven) => {
                let mut members: HashMap<String, usize> = self
                    .items
                    .iter()
                    .enumerate()
                    .map(|(i, item)| (item.path.clone(), i))
                    .collect();
                seven.for_each_entries(|entry, stream| {
                    let run = || -> Result<()> {
                        let item = Item::new(
                            &entry.name,
                            entry.is_directory,
                            entry.size,
                            entry.crc as u128,
                        )?;
                        let id = members.remove(&item.path).context("Unlisted 7z member")?;
                        if let Some(name) = selection.get(&id) {
                            tracker.unpack(&item, name, |out| copy_stream(stream, out))?;
                        } else if !item.dir {
                            // Solid blocks must be consumed in order. Check cancellation even in skipped variants.
                            let mut discard = Discard {
                                tracker: &mut tracker,
                                remaining: item.bytes,
                            };
                            copy_stream(stream, &mut discard)?;
                            ensure!(discard.remaining == 0, "Truncated 7z stream");
                        }
                        Ok(())
                    };
                    let mut run = run;
                    run()
                        .map_err(|e| sevenz_rust2::Error::from(io::Error::other(e.to_string())))?;
                    Ok(true)
                })?;
                ensure!(members.is_empty(), "Missing 7z entries / 7z 条目缺失");
            }
            _ => {
                for (&id, name) in selection {
                    let item = &self.items[id];
                    tracker.unpack(item, name, |out| {
                        match &mut reader {
                            Source::Zip(zip) => copy_stream(&mut zip.by_index(id)?, out)?,
                            Source::Rar(rar) => {
                                rar.extract(id, out)?;
                            }
                            Source::Local(paths) => {
                                let info =
                                    stat_local(&paths[id])?.context("Source file missing")?;
                                ensure!(
                                    info.is_file()
                                        && info.len() == item.bytes
                                        && nanos(&info) == item.stamp,
                                    "File changed / 文件已更改"
                                );
                                let mut local = File::open(&paths[id])?;
                                copy_stream(&mut local, out)?;
                                ensure!(
                                    nanos(&local.metadata()?) == item.stamp,
                                    "File changed / 文件已更改"
                                );
                            }
                            Source::Seven(_) => unreachable!(),
                        }
                        Ok(())
                    })?;
                }
            }
        }
        ensure!(tracker.done == total, "Truncated archive / 解压不完整");
        Ok(())
    }
}

fn copy_stream(reader: &mut dyn Read, writer: &mut dyn Write) -> Result<()> {
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            return Ok(());
        }
        writer.write_all(&buf[..n])?;
    }
}

struct Tracker<'a, 'b> {
    started: Instant,
    total: u64,
    done: u64,
    phase: &'static str,
    notify: &'a mut Progress<'b>,
    root: &'a Path,
}
impl Tracker<'_, '_> {
    fn check(&mut self, name: &str) -> io::Result<()> {
        if self.started.elapsed() > MAX_TIME {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Extraction timed out / 解压超时",
            ));
        }
        (self.notify)(self.phase, name, self.done, self.total).map_err(io::Error::other)
    }
    fn unpack(
        &mut self,
        item: &Item,
        name: &str,
        decode: impl FnOnce(&mut dyn Write) -> Result<()>,
    ) -> Result<()> {
        self.check(name)?;
        let path = self.root.join(name);
        let mut parent = self.root.to_path_buf();
        let mut it = name.split('/').peekable();
        while let Some(part) = it.next() {
            if it.peek().is_none() && !item.dir {
                break;
            }
            parent.push(part);
            if let Some(info) = stat_child(&parent)? {
                ensure!(info.is_dir(), "Folder collision / 目录冲突");
            } else {
                fs::create_dir(&parent)?;
            }
        }
        if item.dir {
            return Ok(());
        }
        let mut output = Bounded {
            file: File::create_new(&path)?,
            tracker: self,
            name,
            remaining: item.bytes,
        };
        decode(&mut output)?;
        ensure!(
            output.remaining == 0,
            "File size mismatch / 解压文件长度不符"
        );
        output.file.sync_all()?;
        Ok(())
    }
}
struct Bounded<'a, 'b, 'c> {
    file: File,
    tracker: &'a mut Tracker<'b, 'c>,
    name: &'a str,
    remaining: u64,
}
impl Write for Bounded<'_, '_, '_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.remaining {
            return Err(io::Error::other(
                "File exceeds declared size / 实际文件超出声明大小",
            ));
        }
        let n = self.file.write(bytes)?;
        self.remaining -= n as u64;
        self.tracker.done += n as u64;
        self.tracker.check(self.name)?;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}
struct Discard<'a, 'b, 'c> {
    tracker: &'a mut Tracker<'b, 'c>,
    remaining: u64,
}
impl Write for Discard<'_, '_, '_> {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        if b.len() as u64 > self.remaining {
            return Err(io::Error::other("7z size mismatch"));
        }
        self.remaining -= b.len() as u64;
        self.tracker.check("")?;
        Ok(b.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
