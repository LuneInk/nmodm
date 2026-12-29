use crate::{BUSY, CHANGED};
use anyhow::{bail, ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, Metadata, OpenOptions},
    io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const REJECTED: &str =
    "Select a regular local save folder without links / 请选择本地普通存档目录，不能包含联接或链接";
pub const ARCHIVE_NAME: &str = "Enter a single ZIP file name / 备份名必须是单个有效的 ZIP 文件名";
const OVERLAP: &str = "Keep saves separate from backup folders / 存档目录与备份目录不能相互包含";
const NOT_FOUND: &str = "Backup archive not found / 备份文件不存在";
const MAX_LIST: usize = 16384;

pub fn valid_part(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with(['.', ' '])
        || part.encode_utf16().count() > 255
        || part.chars().any(|c| {
            c.is_control()
                || matches!(c,
            '\\'|'/'|':'|'"'|'<'|'>'|'|'|'?'|'*'|'\u{202A}'..='\u{202E}'|'\u{2066}'..='\u{2069}')
        })
    {
        return false;
    }
    let base = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
    ) && !["LPT", "COM"].iter().any(|s| {
        base.strip_prefix(s).is_some_and(|n| {
            (n.len() == 1 && n.as_bytes()[0].is_ascii_digit()) || matches!(n, "¹" | "²" | "³")
        })
    })
}

pub fn valid_zip(name: &str) -> bool {
    name.len() > 4 && valid_part(name) && name.to_ascii_lowercase().ends_with(".zip")
}

#[cfg(windows)]
fn local(s: &str) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let b = s.as_bytes();
    if b.len() < 4 || !b[0].is_ascii_alphabetic() || b[1] != b':' || !matches!(b[2], b'\\' | b'/') {
        return false;
    }
    let drive = [u16::from(b[0]), ':' as u16, '\\' as u16, 0];
    // SAFETY: a live NUL-terminated wide drive root.
    matches!(unsafe { GetDriveTypeW(drive.as_ptr()) }, 2 | 3 | 6)
        && s[3..]
            .trim_end_matches(['\\', '/'])
            .split(['\\', '/'])
            .all(valid_part)
}

#[cfg(not(windows))]
fn local(s: &str) -> bool {
    s.starts_with('/') && s[1..].trim_end_matches('/').split('/').all(valid_part)
}

pub fn syntax(path: &Path) -> Result<()> {
    let s = path.to_str().context(REJECTED)?;
    ensure!(
        s.len() <= 8192 && path.is_absolute() && path.components().count() <= 128 && local(s),
        REJECTED
    );
    Ok(())
}

pub fn reject_link(m: &Metadata) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(m.file_attributes() & 0x400 == 0, REJECTED);
    }
    ensure!(!m.is_symlink() && (m.is_file() || m.is_dir()), REJECTED);
    Ok(())
}

pub fn inspect(path: &Path) -> Result<Option<Metadata>> {
    syntax(path)?;
    let mut found = None;
    for p in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let m = match fs::symlink_metadata(p) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => bail!(BUSY),
        };
        reject_link(&m)?;
        ensure!(p == path || m.is_dir(), REJECTED);
        found = Some(m);
    }
    Ok(found)
}

pub fn same(a: &Metadata, b: &Metadata) -> bool {
    a.is_file() == b.is_file()
        && a.len() == b.len()
        && a.modified().ok() == b.modified().ok()
        && a.created().ok() == b.created().ok()
}

pub fn open(path: &Path) -> Result<(File, Metadata)> {
    let before = inspect(path)?.filter(Metadata::is_file).context(BUSY)?;
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let f = opts.open(path).context(BUSY)?;
    let after = f.metadata().context(BUSY)?;
    reject_link(&after)?;
    ensure!(same(&before, &after), CHANGED);
    Ok((f, after))
}

pub fn directory(path: &Path) -> Result<()> {
    if inspect(path)?.is_none() {
        fs::create_dir(path).context(BUSY)?;
    }
    ensure!(inspect(path)?.is_some_and(|m| m.is_dir()), REJECTED);
    Ok(())
}

pub fn basename(path: &Path) -> Result<&str> {
    path.file_name()
        .and_then(|s| s.to_str())
        .filter(|s| valid_part(s))
        .context(REJECTED)
}

// Resolve short-name aliases before comparing paths. Missing final components are allowed.
fn key(path: &Path) -> Result<PathBuf> {
    let mut cursor = path;
    let mut parts = Vec::new();
    while !cursor.try_exists().context(BUSY)? {
        parts.push(basename(cursor)?);
        cursor = cursor.parent().context(REJECTED)?;
    }
    let mut full = fs::canonicalize(cursor).context(BUSY)?;
    for part in parts.into_iter().rev() {
        full.push(part);
    }
    Ok(PathBuf::from(
        full.to_str().context(REJECTED)?.to_lowercase(),
    ))
}

pub fn check_save(root: &Path, path: &Path) -> Result<Option<Metadata>> {
    let meta = inspect(path)?;
    let absolute = key(path)?;
    for protected in [
        root.join("Backup"),
        root.join("CDBAK"),
        root.join("backup-config.json"),
    ] {
        inspect(&protected)?;
        let other = key(&protected)?;
        ensure!(
            !absolute.starts_with(&other) && !other.starts_with(&absolute),
            OVERLAP
        );
    }
    #[cfg(windows)]
    for var in [
        "SystemRoot",
        "ProgramData",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "PUBLIC",
    ] {
        if let Some(dir) = std::env::var_os(var).map(PathBuf::from) {
            if let Ok(blocked) = key(&dir) {
                ensure!(!blocked.starts_with(&absolute), REJECTED);
                if matches!(var, "SystemRoot" | "ProgramData") {
                    ensure!(!absolute.starts_with(&blocked), REJECTED);
                }
                if var == "APPDATA" {
                    ensure!(
                        !absolute.starts_with(blocked.join("microsoft/windows/start menu")),
                        REJECTED
                    );
                }
            }
        }
    }
    Ok(meta)
}

fn archive_files(dir: &Path) -> Result<Vec<(String, Metadata)>> {
    let Some(m) = inspect(dir)? else {
        return Ok(Vec::new());
    };
    ensure!(m.is_dir(), REJECTED);
    let mut files = Vec::new();
    for (number, entry) in fs::read_dir(dir).context(BUSY)?.enumerate() {
        ensure!(
            number < MAX_LIST,
            "Too many backup files / 备份目录文件过多，请先归档"
        );
        let entry = entry.context(BUSY)?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !valid_zip(&name) {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path()).context(BUSY)?;
        if metadata.is_file() && reject_link(&metadata).is_ok() {
            files.push((name, metadata));
        }
    }
    Ok(files)
}

pub fn archives(dir: &Path) -> Result<Vec<String>> {
    Ok(archive_files(dir)?
        .into_iter()
        .map(|(name, _)| name)
        .collect())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveRow {
    pub name: String,
    pub source: &'static str,
    pub bytes: u64,
    pub modified_ms: Option<u64>,
    pub revision: String,
    #[serde(skip)]
    modified: Option<SystemTime>,
}

impl ArchiveRow {
    pub fn new(name: String, source: &'static str, meta: &Metadata) -> Self {
        let modified = meta.modified().ok();
        let modified_ms = modified
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .and_then(|time| u64::try_from(time.as_millis()).ok());
        // A list refresh needs metadata only. Hash the selected ZIP when
        // presenting its confirmation, not every archive on every visit.
        let mut hash = Sha256::new();
        hash.update(source);
        hash.update([0]);
        hash.update(name.as_bytes());
        hash.update(meta.len().to_le_bytes());
        for time in [meta.created().ok(), modified] {
            hash.update(
                time.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(u128::MAX, |d| d.as_nanos())
                    .to_le_bytes(),
            );
        }
        Self {
            name,
            source,
            bytes: meta.len(),
            modified_ms,
            revision: format!("{:x}", hash.finalize()),
            modified,
        }
    }
}

pub fn catalog(root: &Path) -> Result<Vec<ArchiveRow>> {
    let mut names = BTreeMap::new();
    for source in ["Backup", "CDBAK"] {
        for (name, meta) in archive_files(&root.join(source))? {
            names
                .entry(name.to_lowercase())
                .or_insert_with(|| ArchiveRow::new(name, source, &meta));
        }
    }
    let mut rows = names.into_values().collect::<Vec<_>>();
    // Exclude the extension from the tie-breaker. On low-resolution file
    // systems a same-minute "-002.zip" must appear before its unsuffixed ZIP.
    rows.sort_by(|a, b| {
        b.modified.cmp(&a.modified).then_with(|| {
            b.name[..b.name.len() - 4]
                .to_lowercase()
                .cmp(&a.name[..a.name.len() - 4].to_lowercase())
        })
    });
    Ok(rows)
}

pub fn list(root: &Path) -> Result<Vec<String>> {
    Ok(catalog(root)?.into_iter().map(|row| row.name).collect())
}

pub fn resolve(root: &Path, name: &str) -> Result<PathBuf> {
    ensure!(valid_zip(name), ARCHIVE_NAME);
    for dir in [root.join("Backup"), root.join("CDBAK")] {
        // Resolve only a visible entry. Reject DOS short-path aliases and any links.
        if let Some(canonical) = archives(&dir)?
            .into_iter()
            .find(|n| n.to_lowercase() == name.to_lowercase())
        {
            let file = dir.join(canonical);
            ensure!(inspect(&file)?.is_some_and(|m| m.is_file()), NOT_FOUND);
            return Ok(file);
        }
    }
    bail!(NOT_FOUND)
}
