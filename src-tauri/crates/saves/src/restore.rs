use crate::{archive, backup::Inventory, location, BUSY, CHANGED};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
    time::Instant,
};
use uuid::Uuid;

const TARGET:&str="Choose a save folder. Unrelated folders cannot be replaced. / 请选择存档目录，不能替换无关目录";
const FAILED: &str = "Restore failed. Your original save is unchanged. / 恢复失败，原存档保持不变";

const LAYOUT: &str = "Save names or folders do not match. Nothing was replaced. Try an independent empty folder with the original backup folder name. / 存档文件名或目录层级不匹配，未替换原目录。请尝试在其他位置使用与备份源目录同名的空文件夹。";
const INCOMPLETE: &str = "The backup has no recognized save or contains an empty save. Nothing was replaced. / 备份缺少可识别的存档本体，或存档为空，未替换原目录。";

fn check_layout(current: Option<&Inventory>, staged: &Inventory, wrapped: bool) -> Result<()> {
    ensure!(staged.has_complete_slots(), INCOMPLETE);
    let key = |path: &str| {
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    };
    let slots = staged
        .slots()
        .map(|(name, _)| key(name))
        .collect::<BTreeSet<_>>();
    if let Some(existing) = current.filter(|v| !v.empty_folder()) {
        // Preserve each original save's relative directory, filename and type.
        // Companions such as .bak cannot stand in for an active save.
        ensure!(
            existing.slots().all(|(name, _)| slots.contains(&key(name))),
            LAYOUT
        );
    } else {
        // Without the original layout, never infer that a differently named
        // root is disposable or that a nested save belongs at this location.
        ensure!(
            wrapped || slots.iter().any(|name| !name.contains('/')),
            LAYOUT
        );
    }
    Ok(())
}

fn original_path(target: &Path) -> Result<PathBuf> {
    let name = location::basename(target)?;
    let first = format!("{name}_backup_before_restore");
    if location::valid_part(&first) {
        let path = target.with_file_name(&first);
        if location::inspect(&path)?.is_none() {
            return Ok(path);
        }
    }
    // A valid source folder can be close to the 255 UTF-16 unit limit.
    // Do not truncate a user name or split a non-BMP character.
    let id = Uuid::new_v4();
    let unique = format!("{first}_{id}");
    let next = if location::valid_part(&unique) {
        target.with_file_name(unique)
    } else {
        target.with_file_name(format!("nmodm_backup_before_restore_{id}"))
    };
    ensure!(location::inspect(&next)?.is_none(), CHANGED);
    Ok(next)
}

#[cfg(windows)]
fn move_once(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let wide = |path: &Path| {
        // The raw Win32 call needs the extended prefix for long paths.
        // Construct it here only after validating a local drive path.
        location::syntax(path).map_err(|_| io::ErrorKind::InvalidInput)?;
        let path = path.to_str().ok_or(io::ErrorKind::InvalidInput)?;
        let normalized = path.trim_end_matches(['\\', '/']).replace('/', "\\");
        Ok::<_, io::Error>(
            r"\\?\"
                .encode_utf16()
                .chain(normalized.encode_utf16())
                .chain([0])
                .collect::<Vec<_>>(),
        )
    };
    let (src, dst) = (wide(from)?, wide(to)?);
    // SAFETY: both paths are local, validated and NUL terminated. No replacement or copy flags.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
#[cfg(target_os = "linux")]
fn move_once(from: &Path, to: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let src = CString::new(from.as_os_str().as_bytes())?;
    let dst = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: validated local C paths live for this call.
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            src.as_ptr(),
            libc::AT_FDCWD,
            dst.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
#[cfg(not(any(windows, target_os = "linux")))]
fn move_once(from: &Path, to: &Path) -> io::Result<()> {
    if to.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(from, to)
}

fn commit(
    candidate: &Path,
    target: &Path,
    existing: bool,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<Option<PathBuf>> {
    let recovery = if existing {
        let backup = original_path(target)?;
        rename(target, &backup).context(FAILED)?;
        Some(backup)
    } else {
        None
    };
    if rename(candidate, target).is_err() {
        if let Some(original) = &recovery {
            if rename(original, target).is_err() {
                bail!(
                    "Restore interrupted. Original retained at {}\n恢复中断，原存档保留在 {}",
                    original.display(),
                    original.display()
                );
            }
        }
        bail!(FAILED);
    }
    Ok(recovery)
}

pub fn restore(
    root: &Path,
    archive_path: &Path,
    target: &Path,
    approval: Option<&str>,
    progress: &mut dyn FnMut(u64, &str),
    before_restore: &mut dyn FnMut() -> Result<()>,
) -> Result<Value> {
    let start = Instant::now();
    let previous = location::check_save(root, target)?;
    let parent = target.parent().context(TARGET)?;
    location::syntax(parent)?;
    let name = location::basename(target)?;
    progress(10, "Checking the destination / 正在检查恢复目录");
    let snapshot = if let Some(ref meta) = previous {
        ensure!(meta.is_dir(), TARGET);
        let contents = Inventory::scan(target, start)?;
        ensure!(
            contents.empty_folder() || contents.slots().next().is_some(),
            TARGET
        );
        Some(contents)
    } else {
        None
    };
    let (mut file, stamp) = location::open(archive_path)?;
    #[cfg(windows)]
    let reviewed = crate::retention::destination_stamp(root, target, start)?;
    #[cfg(windows)]
    crate::retention::verify_restore(
        archive_path,
        &mut file,
        target,
        reviewed,
        approval.context(CHANGED)?,
    )?;
    #[cfg(not(windows))]
    ensure!(approval.is_none(), CHANGED);
    if location::inspect(parent)?.is_none() {
        fs::create_dir_all(parent).context(BUSY)?;
    }
    ensure!(
        location::inspect(parent)?.is_some_and(|m| m.is_dir()),
        TARGET
    );
    let temp = tempfile::Builder::new()
        .prefix(".nmodm-restore-")
        .tempdir_in(parent)
        .context(BUSY)?;
    let candidate = temp.path().join("saves");
    fs::create_dir(&candidate).context(BUSY)?;
    progress(
        30,
        "Verifying and staging the archive / 正在校验并暂存备份内容",
    );
    let restored = archive::decode(&mut file, Some((&candidate, name)), start)?;
    ensure!(
        location::same(&stamp, &file.metadata().context(BUSY)?),
        CHANGED
    );
    let staged = Inventory::scan(&candidate, start)?;
    ensure!(staged.files.len() == restored.len(), CHANGED);
    let wrapped = archive::matching_wrapper(name, restored.keys().map(String::as_str));
    check_layout(snapshot.as_ref(), &staged, wrapped)?;
    progress(80, "Preserving the current save / 正在保留现有存档");
    staged.unchanged(&candidate, start)?;
    match (previous, location::check_save(root, target)?) {
        (Some(before), Some(now)) if location::same(&before, &now) => {
            snapshot
                .as_ref()
                .context(CHANGED)?
                .unchanged(target, start)?;
        }
        (None, None) => (),
        _ => bail!(CHANGED),
    }
    #[cfg(windows)]
    ensure!(
        crate::retention::destination_stamp(root, target, start)? == reviewed,
        CHANGED
    );
    before_restore()?;
    archive::check(start)?;
    let recovery = commit(&candidate, target, snapshot.is_some(), move_once)?;
    let message = if recovery.is_some() {
        "Restore complete. Original retained in the same parent folder. / 已恢复，原存档保留在同级目录"
    } else {
        "Restore complete / 恢复完成"
    };
    progress(100, message);
    Ok(json!({"success":true,"message":message,"recoveryPath":recovery,"files":restored.len()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_commit_rolls_back_or_returns_the_retained_path() {
        for rollback in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let source = tmp.path().join("saves");
            let candidate = tmp.path().join("stage");
            fs::create_dir(&source).unwrap();
            fs::write(source.join("old.sl2"), b"saved").unwrap();
            let error = commit(&candidate, &source, true, |a, b| {
                if a == source || rollback {
                    move_once(a, b)
                } else {
                    Err(io::ErrorKind::PermissionDenied.into())
                }
            })
            .unwrap_err()
            .to_string();
            let retained = if rollback {
                source
            } else {
                tmp.path().join("saves_backup_before_restore")
            };
            assert_eq!(fs::read(retained.join("old.sl2")).unwrap(), b"saved");
            if !rollback {
                assert!(error.contains(&retained.to_string_lossy().to_string()));
            }
        }
    }
}
