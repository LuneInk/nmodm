//! Local-only paths. Check every ancestor before opening files, including Windows junctions.
use crate::Result;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use tempfile::NamedTempFile;

pub const TEXT_LIMIT: u64 = 2 * 1024 * 1024;
pub const ENGINE_LIMIT: u64 = 128 * 1024 * 1024;

pub fn invalid_path(path: &Path) -> String {
    format!(
        "Choose a local path without links: {0} / 请选择不含链接的本机路径：{0}",
        path.display()
    )
}

pub fn safe_name(name: &str) -> bool {
    let first = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        first.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((first.starts_with("COM") || first.starts_with("LPT"))
        && first.chars().count() == 4
        && first.ends_with(|c: char| c.is_ascii_digit() || "¹²³".contains(c)));
    !name.is_empty()
        && !name.ends_with([' ', '.'])
        && !name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !reserved
}

#[cfg(windows)]
fn local_drive(path: &Path) -> bool {
    use std::path::Prefix;
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a valid, null-terminated, drive-qualified UTF-16 path.
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 6)
}

#[cfg(not(windows))]
fn local_drive(path: &Path) -> bool {
    !path.to_string_lossy().starts_with("//") && !path.to_string_lossy().contains('\\')
}

fn link(info: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        info.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        info.is_symlink()
    }
}

/// A missing final path is distinct from an inaccessible or non-local one.
pub fn inspect(path: &Path) -> Result<Option<Metadata>> {
    if !path.is_absolute() || !local_drive(path) {
        return Err(invalid_path(path));
    }
    let mut current = PathBuf::new();
    let mut info = None;
    let mut missing = false;
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => {
                current.push(component);
                continue;
            }
            Component::Normal(name) if name.to_str().is_some_and(safe_name) => {
                current.push(component)
            }
            _ => return Err(invalid_path(path)),
        }
        if missing {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(m) if link(&m) => return Err(invalid_path(&current)),
            Ok(m) => info = Some(m),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                missing = true;
                info = None;
            }
            Err(err) => return Err(format!("{} ({err})", current.display())),
        }
    }
    Ok(info)
}

pub fn as_str(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(|| invalid_path(path))
}

pub fn resolve(base: &Path, value: &str) -> Result<PathBuf> {
    if value.is_empty() || value.trim() != value || value.chars().any(char::is_control) {
        return Err(invalid_path(Path::new(value)));
    }
    let normalized = value.replace('\\', "/");
    let raw = Path::new(&normalized);
    let mut result = if raw.is_absolute() {
        PathBuf::new()
    } else {
        base.to_owned()
    };
    if normalized.starts_with("//") || (raw.has_root() && !raw.is_absolute()) {
        return Err(invalid_path(raw));
    }
    for part in raw.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !result.pop() {
                    return Err(invalid_path(raw));
                }
            }
            Component::Prefix(_) if !raw.is_absolute() => return Err(invalid_path(raw)),
            Component::Normal(name) if !name.to_str().is_some_and(safe_name) => {
                return Err(invalid_path(raw))
            }
            _ => result.push(part),
        }
    }
    if result.parent().is_none() || !result.is_absolute() || !local_drive(&result) {
        return Err(invalid_path(raw));
    }
    Ok(result)
}

pub fn missing(path: &Path) -> String {
    format!(
        "File or folder missing: {0} / 找不到文件或文件夹：{0}",
        path.display()
    )
}

pub fn require_file(path: &Path) -> Result<u64> {
    inspect(path)?
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .ok_or_else(|| missing(path))
}

pub fn read(path: &Path, max: u64) -> Result<Vec<u8>> {
    let len = require_file(path)?;
    let too_big = || format!("File too large: {0} / 文件过大：{0}", path.display());
    if len > max {
        return Err(too_big());
    }
    let mut data = Vec::with_capacity(len as usize);
    File::open(path)
        .and_then(|file| file.take(max + 1).read_to_end(&mut data))
        .map_err(|e| format!("{} ({e})", path.display()))?;
    if data.len() as u64 > max {
        return Err(too_big());
    }
    Ok(data)
}

pub fn text(path: &Path) -> Result<String> {
    let bytes = read(path, TEXT_LIMIT)?;
    let text =
        String::from_utf8(bytes).map_err(|_| "Expected UTF-8 / 请选择 UTF-8 编码的配置文件")?;
    if text.contains('\0') {
        return Err("Invalid null character / 配置文件含空字符".into());
    }
    Ok(text.trim_start_matches('\u{feff}').to_owned())
}

pub fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

pub fn checked_sha(path: &Path, max: u64) -> Result<String> {
    let n = require_file(path)?;
    if n == 0 || n > max {
        return Err(format!(
            "Invalid file size / 文件大小异常：{}",
            path.display()
        ));
    }
    let mut hash = Sha256::new();
    let total = File::open(path)
        .and_then(|f| io::copy(&mut f.take(max + 1), &mut hash))
        .map_err(|e| format!("{} ({e})", path.display()))?;
    if total != n {
        return Err("File changed during verification / 校验期间文件已更改".into());
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// Only called for private manager-generated files under the checked game workspace.
/// All operations leave the original intact if staging or the atomic replacement fails.
pub fn write_atomic(path: &Path, body: &[u8], replace: bool) -> Result<()> {
    if body.len() as u64 > TEXT_LIMIT {
        return Err("Generated data exceeds 2 MiB / 生成的数据超过 2 MiB".into());
    }
    let dir = path.parent().ok_or_else(|| invalid_path(path))?;
    if let Some(info) = inspect(path)? {
        if !info.is_file() {
            return Err(invalid_path(path));
        }
        if !replace {
            if read(path, TEXT_LIMIT)? == body {
                return Ok(());
            }
            return Err(format!(
                "Runtime file changed: {0} / 运行副本已更改：{0}",
                path.display()
            ));
        }
    }
    let failed =
        |e: io::Error| format!("Cannot write {0}: {e} / 无法写入 {0}：{e}", path.display());
    fs::create_dir_all(dir).map_err(failed)?;
    inspect(dir)?;
    let mut temp = NamedTempFile::new_in(dir).map_err(failed)?;
    temp.write_all(body).map_err(failed)?;
    temp.as_file().sync_all().map_err(failed)?;
    if replace {
        temp.persist(path)
    } else {
        temp.persist_noclobber(path)
    }
    .map_err(|e| failed(e.error))?;
    Ok(())
}

pub fn extension(p: &Path) -> String {
    p.extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}
