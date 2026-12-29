//! Read-only validation of ZIP mounts. No archive members are unpacked or executed.
use crate::{files, Result};
use std::{
    collections::HashSet,
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    path::Path,
};
use zip::{CompressionMethod, ZipArchive};

const MAX_ENTRIES: u64 = 100_000;
const MAX_INDEX: u64 = 64 << 20;
const MAX_SIZE: u64 = 32 << 30;
const BAD: &str = "Unsupported, damaged or unsafe ZIP / ZIP 不受支持、已损坏或包含不安全的内容";

fn root_name(value: &str) -> Result<String> {
    let name = value.replace('\\', "/");
    if name.len() > 4096 || name.split('/').any(|p| !files::safe_name(p)) {
        return Err(BAD.into());
    }
    Ok(name)
}

pub(crate) fn split(value: &str) -> Result<(&str, Option<String>)> {
    if let Some(index) = value.to_ascii_lowercase().find(".zip:") {
        let root = value[index + 5..].trim_matches(['\\', '/']);
        return Ok((&value[..index + 4], Some(root_name(root)?)));
    }
    Ok((
        value,
        value
            .to_ascii_lowercase()
            .ends_with(".zip")
            .then(String::new),
    ))
}

// Bound memory *before* zip-rs reserves its directory. Support the ordinary and
// ZIP64 end records and reject split archives and ambiguous/truncated trailers.
fn check_directory(file: &mut File, len: u64) -> Result<usize> {
    let mut tail = vec![0u8; len.min(65_535 + 22) as usize];
    file.seek(SeekFrom::End(-(tail.len() as i64)))
        .and_then(|_| file.read_exact(&mut tail))
        .map_err(|_| BAD)?;
    let pos = tail
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or(BAD)?;
    let footer = &tail[pos..];
    if footer.len() < 22 {
        return Err(BAD.into());
    }
    let u16_at = |idx: usize| u16::from_le_bytes([footer[idx], footer[idx + 1]]);
    if 22 + usize::from(u16_at(20)) != footer.len()
        || u16_at(4) != 0
        || u16_at(6) != 0
        || u16_at(8) != u16_at(10)
    {
        return Err(BAD.into());
    }
    let count = u16_at(10);
    let size = u32::from_le_bytes(footer[12..16].try_into().unwrap());
    let offset = u32::from_le_bytes(footer[16..20].try_into().unwrap());
    let (entries, bytes) = if count == u16::MAX || size == u32::MAX || offset == u32::MAX {
        let end = len - footer.len() as u64;
        let mut locator = [0u8; 20];
        file.seek(SeekFrom::Start(end.checked_sub(20).ok_or(BAD)?))
            .and_then(|_| file.read_exact(&mut locator))
            .map_err(|_| BAD)?;
        if locator[..8] != *b"PK\x06\x07\0\0\0\0" || locator[16..] != 1u32.to_le_bytes() {
            return Err(BAD.into());
        }
        let start = u64::from_le_bytes(locator[8..16].try_into().unwrap());
        let mut record = [0u8; 56];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut record))
            .map_err(|_| BAD)?;
        if record[..4] != *b"PK\x06\x06"
            || record[16..24] != [0; 8]
            || record[24..32] != record[32..40]
        {
            return Err(BAD.into());
        }
        (
            u64::from_le_bytes(record[32..40].try_into().unwrap()),
            u64::from_le_bytes(record[40..48].try_into().unwrap()),
        )
    } else {
        (count as u64, size as u64)
    };
    if entries == 0
        || entries > MAX_ENTRIES
        || bytes > MAX_INDEX
        || bytes > len
        || bytes < 46 * entries
    {
        return Err(BAD.into());
    }
    Ok(entries as usize)
}

/// Returns true if the selected root also contains binaries which are only assets here.
pub(crate) fn check(path: &Path, root: &str) -> Result<bool> {
    let len = files::require_file(path)?;
    if !(22..=MAX_SIZE).contains(&len) {
        return Err(BAD.into());
    }
    let mut file = File::open(path).map_err(|_| files::missing(path))?;
    let entries = check_directory(&mut file, len)?;
    let mut zip = ZipArchive::new(BufReader::new(file)).map_err(|_| BAD)?;
    if zip.len() != entries || zip.has_overlapping_entries().map_err(|_| BAD)? {
        return Err(BAD.into());
    }
    let mut seen = HashSet::new();
    let mut declared = 0u64;
    let mut any = false;
    let mut binary = false;
    let prefix = if root.is_empty() {
        String::new()
    } else {
        format!("{}/", root.to_lowercase())
    };
    for i in 0..entries {
        let item = zip.by_index_data(i).map_err(|_| BAD)?;
        if item.is_symlink()
            || item.encrypted()
            || !matches!(
                item.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
            || item.size() > 8 << 30
            || item.compressed_size() > len
            || (item.size() > 128 << 20 && item.size() > item.compressed_size().saturating_mul(500))
        {
            return Err(BAD.into());
        }
        declared = declared.checked_add(item.size()).ok_or(BAD)?;
        if declared > 64 << 30 {
            return Err(BAD.into());
        }
        let name = item.name().map_err(|_| BAD)?;
        let name = root_name(name.trim_end_matches(['\\', '/']))?.to_lowercase();
        if item.is_file() && name.starts_with(&prefix) {
            any = true;
            binary |= name.ends_with(".exe") || name.ends_with(".dll");
        }
        if !seen.insert(name) {
            return Err(BAD.into());
        }
    }
    if !any {
        return Err(format!(
            "ZIP root is empty or missing: {root} / ZIP 内目录为空或不存在：{root}"
        ));
    }
    Ok(binary)
}
