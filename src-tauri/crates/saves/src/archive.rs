//! A single format and validation path for backup read-back and restore.
//! Do not call ZipArchive::extract: materialize only verified, ordinary files in a private stage.
use crate::{location, BUSY};
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    time::{Duration, Instant},
};
use zip::{CompressionMethod, ZipArchive};

pub const MAX_ARCHIVE: u64 = 64 * 1024 * 1024;
pub const MAX_FILE: u64 = 64 * 1024 * 1024;
pub const MAX_TOTAL: u64 = 256 * 1024 * 1024;
pub const MAX_ENTRIES: usize = 4096;
pub const DEPTH: usize = 32;
pub const LIMIT: &str = "Backup exceeds the size or entry limit / 存档数量或体积超过可恢复的限制";
pub const INVALID: &str =
    "Unsafe or damaged ZIP. No saves were replaced. / 备份包损坏或含不安全内容，未替换存档";
pub const EMPTY: &str = "No save files found / 没有可用的存档文件";
pub type Hashes = BTreeMap<String, [u8; 32]>;

pub fn check(start: Instant) -> Result<()> {
    ensure!(
        start.elapsed() < Duration::from_secs(60),
        "Backup operation timed out / 备份操作超时"
    );
    Ok(())
}

fn passive(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    if matches!(name.as_str(), "desktop.ini" | "autorun.inf") {
        return false;
    }
    !matches!(
        name.rsplit('.').next().unwrap_or_default(),
        "exe"
            | "dll"
            | "com"
            | "cmd"
            | "cpl"
            | "bat"
            | "scr"
            | "sys"
            | "ocx"
            | "lnk"
            | "url"
            | "hta"
            | "js"
            | "jse"
            | "vbs"
            | "vbe"
            | "wsf"
            | "wsh"
            | "ps1"
            | "psm1"
            | "msc"
            | "msi"
            | "msp"
            | "reg"
            | "sh"
            | "bash"
            | "py"
            | "jar"
            | "appref-ms"
            | "scf"
            | "pif"
            | "sct"
            | "inf"
            | "chm"
            | "diagcab"
    )
}

fn safe_name(name: &str, dir: bool) -> Result<String> {
    ensure!(name.len() <= 1024, LIMIT);
    let normalized = name.replace('\\', "/");
    let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
    let normalized = if dir {
        normalized.strip_suffix('/').unwrap_or(normalized)
    } else {
        normalized
    };
    ensure!(
        normalized.split('/').count() <= DEPTH && normalized.split('/').all(location::valid_part),
        INVALID
    );
    ensure!(dir || passive(normalized.rsplit('/').next().context(INVALID)?),
        "Save archives cannot contain executable or system files / 存档包不能包含可执行文件或系统文件");
    Ok(normalized.to_owned())
}

pub fn check_source_name(name: &str) -> Result<()> {
    ensure!(safe_name(name, false)? == name, INVALID);
    Ok(())
}

pub fn transfer(
    reader: &mut impl Read,
    writer: &mut impl Write,
    size: u64,
    start: Instant,
    error: &'static str,
) -> Result<[u8; 32]> {
    ensure!(size <= MAX_FILE, LIMIT);
    let mut buf = [0u8; 64 * 1024];
    let mut hash = Sha256::new();
    let mut left = size;
    while left > 0 {
        check(start)?;
        let n = (buf.len() as u64).min(left) as usize;
        reader.read_exact(&mut buf[..n]).context(error)?;
        writer.write_all(&buf[..n]).context(BUSY)?;
        hash.update(&buf[..n]);
        left -= n as u64;
    }
    // Trigger the ZIP reader's CRC check. Reject extra output even if the header understated size.
    ensure!(reader.read(&mut [0u8]).context(error)? == 0, error);
    Ok(hash.finalize().into())
}

// With a 64 MiB archive limit and 4096 entries no ZIP64 or multi-volume records are needed.
// Check both size and count before zip-rs allocates central directory metadata.
fn directory_count(file: &mut File) -> Result<usize> {
    let len = file.metadata().context(BUSY)?.len();
    ensure!(len <= MAX_ARCHIVE, LIMIT);
    ensure!(len >= 22, INVALID);
    let mut tail = vec![0u8; len.min(22 + 65535 + 20) as usize];
    file.seek(SeekFrom::End(-(tail.len() as i64)))
        .context(BUSY)?;
    file.read_exact(&mut tail).context(INVALID)?;
    let end = tail
        .windows(4)
        .rposition(|p| p == b"PK\x05\x06")
        .context(INVALID)?;
    ensure!(
        tail.len() - end >= 22 && (end < 20 || &tail[end - 20..end - 16] != b"PK\x06\x07"),
        INVALID
    );
    let word =
        |offset: usize| u16::from_le_bytes([tail[end + offset], tail[end + offset + 1]]) as usize;
    let dword = |offset| word(offset) | (word(offset + 2) << 16);
    ensure!(
        word(20) + end + 22 == tail.len() && dword(4) == 0 && word(8) == word(10),
        INVALID
    );
    let count = word(10);
    let size = dword(12);
    let offset = dword(16);
    ensure!(
        (1..=MAX_ENTRIES).contains(&count) && size <= 6 * 1024 * 1024,
        LIMIT
    );
    ensure!(
        size >= count * 46 && offset.checked_add(size) == Some(len as usize - tail.len() + end),
        INVALID
    );
    file.rewind().context(BUSY)?;
    Ok(count)
}

struct Entry {
    index: usize,
    path: String,
    size: u64,
}

pub(crate) fn matching_wrapper<'a>(top: &str, mut paths: impl Iterator<Item = &'a str>) -> bool {
    let top = top.to_lowercase();
    paths.all(|path| {
        path.split_once('/')
            .is_some_and(|(first, _)| first.to_lowercase() == top)
    })
}

pub fn decode(file: &mut File, output: Option<(&Path, &str)>, start: Instant) -> Result<Hashes> {
    let expected = directory_count(file)?;
    let mut zip = ZipArchive::new(file).context(INVALID)?;
    ensure!(
        zip.len() == expected
            && !zip.has_duplicate_names()
            && !zip.has_overlapping_entries().context(INVALID)?,
        INVALID
    );
    let mut total = 0;
    let mut explicit = HashSet::new();
    let mut kinds = HashMap::new();
    let mut files = Vec::new();
    for index in 0..zip.len() {
        check(start)?;
        let info = zip.by_index_data(index).context(INVALID)?;
        let dir = info.is_dir();
        let mode = info.unix_mode().unwrap_or_default() & 0o170000;
        ensure!(
            !info.encrypted()
                && !info.is_symlink()
                && (mode == 0 || mode == if dir { 0o040000 } else { 0o100000 })
                && matches!(
                    info.compression(),
                    CompressionMethod::Deflated | CompressionMethod::Stored
                ),
            INVALID
        );
        ensure!(
            info.size() <= MAX_FILE && info.compressed_size() <= MAX_ARCHIVE,
            LIMIT
        );
        ensure!(!dir || info.size() == 0, INVALID);
        total += info.size();
        ensure!(total <= MAX_TOTAL, LIMIT);
        ensure!(
            info.name_raw().len() <= 1024 && !info.name_raw().contains(&0),
            INVALID
        );
        let name = safe_name(&info.name().context(INVALID)?, dir)?;
        let folded = name.to_lowercase();
        ensure!(explicit.insert(folded.clone()), INVALID);
        let mut parts = folded.split('/').peekable();
        let mut prefix = String::new();
        while let Some(part) = parts.next() {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            let folder = dir || parts.peek().is_some();
            ensure!(
                *kinds.entry(prefix.clone()).or_insert(folder) == folder,
                INVALID
            );
            ensure!(kinds.len() <= MAX_ENTRIES * 4, LIMIT);
        }
        if !dir {
            files.push(Entry {
                index,
                path: name,
                size: info.size(),
            });
        }
    }
    ensure!(!files.is_empty(), EMPTY);
    let wrapped =
        output.is_some_and(|(_, top)| matching_wrapper(top, files.iter().map(|e| e.path.as_str())));
    let mut hashes = Hashes::new();
    for e in files {
        check(start)?;
        let mut entry = zip.by_index(e.index).context(INVALID)?;
        let hash = if let Some((stage, _)) = output {
            let rel = if wrapped {
                e.path.split_once('/').context(INVALID)?.1
            } else {
                &e.path
            };
            let target = stage.join(rel);
            let parent = target.parent().context(INVALID)?;
            // Create only beneath the private stage. No ZIP entry can create links.
            location::inspect(parent)?;
            fs::create_dir_all(parent).context(BUSY)?;
            ensure!(location::inspect(&target)?.is_none(), INVALID);
            let mut out = File::create_new(&target).context(BUSY)?;
            let hash = transfer(&mut entry, &mut out, e.size, start, INVALID)?;
            out.sync_all().context(BUSY)?;
            hash
        } else {
            transfer(&mut entry, &mut io::sink(), e.size, start, INVALID)?
        };
        hashes.insert(e.path, hash);
    }
    check(start)?;
    Ok(hashes)
}
