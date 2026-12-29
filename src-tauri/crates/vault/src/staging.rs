//! Staging directories have a single owner. Only that owner may discard a
//! failed extraction. Cleanup never enumerates, guesses or reuses a stale path.
use crate::paths::{file_name, stat_local, uuid};
use anyhow::{ensure, Context, Result};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    thread::{self, JoinHandle},
    time::SystemTime,
};

const BACKGROUND_THRESHOLD: usize = 1024;
static WORKERS: Mutex<Vec<JoinHandle<()>>> = Mutex::new(Vec::new());

// Creation times can be reused on Windows when an object is replaced at
// the same path. Compare the volume and file ID as well before discarding.
#[cfg(windows)]
fn identity(path: &Path) -> Result<(u64, u64)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let folder = fs::OpenOptions::new()
        .read(true)
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: folder stays open for this call, with a valid writable output.
    if unsafe { GetFileInformationByHandle(folder.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    ensure!(
        info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
            == FILE_ATTRIBUTE_DIRECTORY,
        "Unexpected staging type"
    );
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[cfg(unix)]
fn identity(path: &Path) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::symlink_metadata(path)?;
    Ok((metadata.dev(), metadata.ino()))
}

#[derive(Clone)]
struct Pending {
    parent: PathBuf,
    path: PathBuf,
    created: Option<SystemTime>,
    #[cfg(any(windows, unix))]
    id: (u64, u64),
    entries: usize,
}

impl Pending {
    fn discard(self) -> Result<()> {
        ensure!(
            self.parent.is_absolute() && self.path.parent() == Some(self.parent.as_path()),
            "Unexpected staging root"
        );
        let metadata = stat_local(&self.path)?.context("Staging no longer present")?;
        ensure!(
            metadata.is_dir() && metadata.created().ok() == self.created,
            "Staging directory changed"
        );
        #[cfg(any(windows, unix))]
        ensure!(
            identity(&self.path)? == self.id,
            "Staging directory replaced"
        );
        // The path was created by this invocation. No production version or
        // backup is ever inside the private stage. Do not follow junctions.
        fs::remove_dir_all(self.path)?;
        Ok(())
    }

    fn clean(self) {
        if let Err(err) = self.discard() {
            eprintln!("Private staging cleanup paused / 暂存文件清理暂停 · {err}");
        }
    }

    fn schedule(self) {
        if self.entries >= BACKGROUND_THRESHOLD {
            let mut workers = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
            workers.retain(|task| !task.is_finished());
            // Bound concurrency and never evict an unfinished task. Tiny
            // operations and exceptional queue pressure clean up synchronously.
            if workers.len() < 2 {
                let pending = self.clone();
                if let Ok(task) = thread::Builder::new()
                    .name("nmodm-discard".into())
                    .spawn(move || pending.clean())
                {
                    workers.push(task);
                    return;
                }
            }
        }
        self.clean();
    }
}

/// Call once the host stops accepting new jobs, before normal process exit.
/// Forced termination may leave an unpublished hidden folder. It is deliberately
/// excluded from later catalogs and recovery, not deleted by a prefix scan.
pub fn finish_cleanup() {
    let workers = {
        let mut guard = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    };
    for task in workers {
        let _ = task.join();
    }
}

pub(crate) struct Stage(Option<Pending>);
impl Stage {
    pub fn new(parent: &Path, prefix: &'static str, entries: usize) -> Result<Self> {
        ensure!(
            matches!(prefix, ".install-" | ".vault-extract-")
                && stat_local(parent)?.is_some_and(|s| s.is_dir()),
            "Invalid staging parent"
        );
        let temp = tempfile::Builder::new()
            .prefix(prefix)
            .rand_bytes(24)
            .tempdir_in(parent)?;
        let stage = Self::owned(parent, temp.path(), entries)?;
        let _ = temp.keep();
        Ok(stage)
    }
    fn owned(parent: &Path, path: &Path, entries: usize) -> Result<Self> {
        let meta = stat_local(path)?.context("Missing staging directory")?;
        ensure!(
            meta.is_dir() && path.parent() == Some(parent),
            "Unexpected staging folder"
        );
        Ok(Self(Some(Pending {
            parent: parent.into(),
            path: path.into(),
            created: meta.created().ok(),
            #[cfg(any(windows, unix))]
            id: identity(path)?,
            entries,
        })))
    }
    pub fn path(&self) -> &Path {
        &self.0.as_ref().expect("Unpublished stage").path
    }
    /// Disarm cleanup only after a successful same-volume move.
    pub fn published(mut self) {
        self.0.take();
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        if let Some(pending) = self.0.take() {
            pending.schedule()
        }
    }
}

/// A profile bundle stays staged until the caller reviews and commits it.
/// Only vault-generated fresh destinations can create a lease.
pub struct ProfileStage {
    stage: Stage,
    files: Vec<String>,
}
impl ProfileStage {
    pub(crate) fn new(workspace: &Path, destination: &Path, files: Vec<String>) -> Result<Self> {
        ensure!(
            file_name(destination)?
                .strip_prefix(".profile-import-")
                .is_some_and(uuid),
            "Invalid profile stage"
        );
        Ok(Self {
            stage: Stage::owned(workspace, destination, files.len())?,
            files,
        })
    }
    pub fn path(&self) -> &Path {
        self.stage.path()
    }
    pub fn files(&self) -> &[String] {
        &self.files
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(any(windows, unix))]
    fn a_replaced_directory_is_retained_even_with_matching_times() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut original = Stage::new(root.path(), ".install-", 1500)?;
        let path = original.path().to_path_buf();
        let old = root.path().join("moved-by-user");
        fs::rename(&path, &old)?;
        fs::create_dir(&path)?;
        fs::write(path.join("preserve"), b"user")?;
        let mut pending = original.0.take().unwrap();
        pending.created = fs::metadata(&path)?.created().ok();
        assert!(pending.discard().is_err());
        assert_eq!(fs::read(path.join("preserve"))?, b"user");
        assert!(old.exists());
        Ok(())
    }

    #[test]
    fn cleanup_never_touches_another_stage_or_stale_residue() -> Result<()> {
        let root = tempfile::tempdir()?;
        let residue = root.path().join(".install-abandoned");
        fs::create_dir(&residue)?;
        fs::write(residue.join("keep"), b"stale")?;
        let discard = Stage::new(root.path(), ".install-", 2000)?;
        let gone = discard.path().to_owned();
        fs::write(gone.join("scratch"), b"discard")?;
        let next = Stage::new(root.path(), ".install-", 2000)?;
        let live = root.path().join("published");
        fs::write(next.path().join("file"), b"keep")?;
        drop(discard);
        fs::rename(next.path(), &live)?;
        next.published();
        finish_cleanup();
        ensure!(
            !gone.exists()
                && fs::read(live.join("file"))? == b"keep"
                && fs::read(residue.join("keep"))? == b"stale",
            "Incorrect staging cleanup"
        );
        Ok(())
    }
}
