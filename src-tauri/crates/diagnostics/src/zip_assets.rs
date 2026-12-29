//! Read the selected YAFSML ZIP sub-root without extracting anything. The
//! compatibility manifest fingerprints the entire archive plus the selected root.
use crate::{
    files::{self, CHANGED, MAX_ENTRIES, MAX_FILE, TOO_LARGE},
    model::Result,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use zip::{CompressionMethod, ZipArchive};

const INVALID: &str = "Invalid or unsupported ZIP root / ZIP 根目录无效或不受支持";

fn word(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}
fn dword(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(
        bytes[offset..offset + 4]
            .try_into()
            .expect("fixed header bounds"),
    )
}
fn qword(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(
        bytes[offset..offset + 8]
            .try_into()
            .expect("fixed header bounds"),
    )
}

/// Bound the central directory and its entry count *before* allocating zip-rs metadata.
fn directory_budget(file: &mut File, len: u64) -> Result<usize> {
    if !(22..=MAX_FILE).contains(&len) {
        return Err(TOO_LARGE.into());
    }
    let mut tail = vec![0u8; len.min(22 + 65535 + 20) as usize];
    file.seek(SeekFrom::End(-(tail.len() as i64)))
        .map_err(|_| INVALID)?;
    file.read_exact(&mut tail).map_err(|_| INVALID)?;
    let end = tail
        .windows(4)
        .rposition(|m| m == b"PK\x05\x06")
        .ok_or(INVALID)?;
    if tail.len() - end < 22
        || end + 22 + word(&tail, end + 20) as usize != tail.len()
        || dword(&tail, end + 4) != 0
    {
        return Err(INVALID.into());
    }
    let mut entries = word(&tail, end + 10) as u64;
    let mut size = dword(&tail, end + 12) as u64;
    if end >= 20 && &tail[end - 20..end - 16] == b"PK\x06\x07" {
        let mut header = [0u8; 56];
        let offset = qword(&tail, end - 12);
        file.seek(SeekFrom::Start(offset)).map_err(|_| INVALID)?;
        file.read_exact(&mut header).map_err(|_| INVALID)?;
        if &header[..4] != b"PK\x06\x06" || qword(&header, 4) != 44 || qword(&header, 16) != 0 {
            return Err(INVALID.into());
        }
        entries = qword(&header, 32);
        size = qword(&header, 40);
    }
    if entries == 0
        || entries > MAX_ENTRIES as u64
        || size > 32 * 1024 * 1024
        || size > len
        || size < entries * 46
    {
        return Err(TOO_LARGE.into());
    }
    file.rewind().map_err(|_| INVALID)?;
    Ok(entries as usize)
}

pub fn normalized_root(root: &str) -> Result<String> {
    if root.is_empty() {
        return Ok(String::new());
    }
    if root.len() > 4096 || !root.split(['\\', '/']).all(files::valid_part) {
        return Err(INVALID.into());
    }
    Ok(format!("{}/", root.replace('\\', "/").to_lowercase()))
}

pub fn regulation(
    path: &Path,
    root: &str,
    budget: u64,
    buffer: &mut [u8],
) -> Result<Option<(u64, String)>> {
    let prefix = normalized_root(root)?;
    let (mut file, meta) = files::open_checked(path)?;
    let expected = directory_budget(&mut file, meta.len())?;
    let mut archive = ZipArchive::new(file).map_err(|_| INVALID)?;
    if archive.len() != expected || archive.has_duplicate_names() {
        return Err(INVALID.into());
    }
    let mut names = HashSet::new();
    let mut gameplay = None;
    for idx in 0..archive.len() {
        let info = archive.by_index_data(idx).map_err(|_| INVALID)?;
        if info.is_symlink()
            || info.encrypted()
            || !matches!(
                info.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
        {
            return Err(INVALID.into());
        }
        if info.is_dir() {
            continue;
        }
        let name = info
            .name()
            .map_err(|_| INVALID)?
            .replace('\\', "/")
            .to_lowercase();
        if name.len() > 4096 || !name.split('/').all(files::valid_part) {
            return Err(INVALID.into());
        }
        let Some(rel) = name.strip_prefix(&prefix) else {
            continue;
        };
        if !names.insert(rel.to_owned()) {
            return Err(INVALID.into());
        }
        if rel == "regulation.bin" {
            if info.size() > budget || info.compressed_size() > files::MAX_REGULATION {
                return Err(TOO_LARGE.into());
            }
            gameplay = Some((idx, info.size()));
        }
    }
    if names.is_empty() {
        return Err(INVALID.into());
    }
    let Some((index, size)) = gameplay else {
        return Ok(None);
    };
    let digest = {
        let mut entry = archive.by_index(index).map_err(|_| INVALID)?;
        let mut remaining = size;
        let mut sha = Sha256::new();
        while remaining > 0 {
            let bytes = buffer.len().min(remaining as usize);
            entry
                .read_exact(&mut buffer[..bytes])
                .map_err(|_| INVALID)?;
            sha.update(&buffer[..bytes]);
            remaining -= bytes as u64;
        }
        if entry.read(&mut [0]).map_err(|_| INVALID)? != 0 {
            return Err(INVALID.into());
        }
        format!("{:x}", sha.finalize())
    };
    if !files::same_stamp(
        &meta,
        &archive.into_inner().metadata().map_err(|_| INVALID)?,
    ) {
        return Err(CHANGED.into());
    }
    Ok(Some((size, digest)))
}
