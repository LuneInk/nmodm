use crate::model::{Context, Item, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

const PATH_REJECTED:&str="Use a regular local path with no junctions or links / 仅可使用本地普通路径，不能包含联接或链接";
pub const CHANGED: &str = "File changed during inspection. Try again. / 检查期间文件已更改，请重试";
pub const TOO_LARGE: &str = "Diagnostic scan limit exceeded / 超过诊断扫描上限";
pub const UNREADABLE: &str =
    "Cannot read a file. Close programs using it and retry. / 读取文件失败，请关闭占用程序后重试";
pub const MAX_ENTRIES: usize = 250_000;
pub const MAX_BYTES: u64 = 128 * 1024 * 1024 * 1024;
pub const MAX_FILE: u64 = 32 * 1024 * 1024 * 1024;
pub const MAX_REGULATION: u64 = 1024 * 1024 * 1024;

pub fn valid_part(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.len() > 1024
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '\\' | '/' | ':' | '"' | '<' | '>' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !(["COM", "LPT"].iter().any(|p| {
        base.strip_prefix(p).is_some_and(|s| {
            s.len() == 1 && s.as_bytes()[0].is_ascii_digit() || matches!(s, "¹" | "²" | "³")
        })
    }))
}

#[cfg(windows)]
fn local_path(s: &str) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let b = s.as_bytes();
    if b.len() < 4 || !b[0].is_ascii_alphabetic() || b[1] != b':' || !matches!(b[2], b'\\' | b'/') {
        return false;
    }
    // Query the root type before touching any path on the drive. No UNC, SUBST to SMB, devices or ADS.
    let root = [b[0] as u16, ':' as u16, '\\' as u16, 0];
    // SAFETY: root holds a valid NUL-terminated absolute UTF-16 drive root.
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6)
        && s[3..]
            .trim_end_matches(['\\', '/'])
            .split(['\\', '/'])
            .all(valid_part)
}
#[cfg(not(windows))]
fn local_path(s: &str) -> bool {
    s.starts_with('/')
        && !s.starts_with("//")
        && s[1..].trim_end_matches('/').split('/').all(valid_part)
}

fn check_syntax(path: &Path) -> Result<()> {
    let s = path.to_str().ok_or(PATH_REJECTED)?;
    if s.len() > 8192
        || !path.is_absolute()
        || !local_path(s)
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        Err(PATH_REJECTED.into())
    } else {
        Ok(())
    }
}

pub fn location(ctx: &Context, item: &Item, native: bool) -> Result<PathBuf> {
    let s = item.location(native);
    let path = if item.is_external {
        PathBuf::from(s)
    } else {
        check_syntax(&ctx.mods_path)?;
        let mut path = ctx.mods_path.clone();
        for part in s.split(['\\', '/']) {
            if !valid_part(part) {
                return Err(PATH_REJECTED.into());
            }
            path.push(part);
        }
        path
    };
    check_syntax(&path)?;
    Ok(path)
}

pub fn reject_link(meta: &Metadata) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(PATH_REJECTED.into());
        }
    }
    if meta.is_symlink() || !(meta.is_file() || meta.is_dir()) {
        return Err(PATH_REJECTED.into());
    }
    Ok(())
}

/// Missing files are distinct from inaccessible paths. Never label a denied file as optional.
pub fn inspect(path: &Path) -> Result<Option<Metadata>> {
    check_syntax(path)?;
    let mut out = None;
    for current in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let meta = match fs::symlink_metadata(current) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(UNREADABLE.into()),
        };
        reject_link(&meta)?;
        if current != path && !meta.is_dir() {
            return Err(PATH_REJECTED.into());
        }
        out = Some(meta);
    }
    Ok(out)
}

pub fn open_checked(path: &Path) -> Result<(File, Metadata)> {
    let info = inspect(path)?.filter(Metadata::is_file).ok_or(UNREADABLE)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|_| UNREADABLE)?;
    let current = file.metadata().map_err(|_| UNREADABLE)?;
    reject_link(&current)?;
    if !current.is_file() || !same_stamp(&info, &current) {
        return Err(CHANGED.into());
    }
    Ok((file, current))
}
pub fn same_stamp(a: &Metadata, b: &Metadata) -> bool {
    a.len() == b.len()
        && a.modified().ok() == b.modified().ok()
        && a.created().ok() == b.created().ok()
}

pub fn read_small(path: &Path, max: u64) -> Result<Vec<u8>> {
    let (file, meta) = open_checked(path)?;
    if meta.len() > max {
        return Err(TOO_LARGE.into());
    }
    let mut out = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut out)
        .map_err(|_| UNREADABLE)?;
    if out.len() as u64 != meta.len() {
        return Err(CHANGED.into());
    }
    Ok(out)
}

pub fn digest_file(path: &Path, budget: u64, buffer: &mut [u8]) -> Result<(u64, String)> {
    let (mut file, meta) = open_checked(path)?;
    if meta.len() > budget.min(MAX_FILE) {
        return Err(TOO_LARGE.into());
    }
    let mut hash = Sha256::new();
    let mut left = meta.len();
    while left > 0 {
        let len = left.min(buffer.len() as u64) as usize;
        let read = file.read(&mut buffer[..len]).map_err(|_| UNREADABLE)?;
        if read == 0 {
            return Err(CHANGED.into());
        }
        hash.update(&buffer[..read]);
        left -= read as u64;
    }
    if file.read(&mut [0]).map_err(|_| UNREADABLE)? != 0
        || !same_stamp(&meta, &file.metadata().map_err(|_| UNREADABLE)?)
    {
        return Err(CHANGED.into());
    }
    Ok((meta.len(), format!("{:x}", hash.finalize())))
}

pub fn key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}
