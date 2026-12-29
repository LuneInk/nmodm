//! One cancellable transfer per tool. Use immutable verified handles, never execute download paths.
use crate::{
    Result, install,
    releases::{self, Artifact, MAX_DOWNLOAD, Repo},
};
use nmodm_engines::files;
use reqwest::{
    StatusCode,
    blocking::Client,
    header::{CONTENT_RANGE, RANGE},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

pub const ME3: &str = "me3-portable";
pub const INSTALLER: &str = "me3-installer";
pub const EASYTIER: &str = "easytier";
const IDS: [&str; 3] = [ME3, INSTALLER, EASYTIER];
const RUNNING: u8 = 0;
const CANCELED: u8 = 1;
const COMMITTING: u8 = 2;
const CANCEL: &str = "Download cancelled / 已取消下载";
const INTEGRITY: &str = "Invalid download SHA-256 / 官方文件校验未通过，请重新下载";
const TRANSFER: &str = "Incomplete download / 下载中断，请重试";
type Jobs = HashMap<&'static str, Arc<AtomicU8>>;
static TASKS: LazyLock<Mutex<Jobs>> = LazyLock::new(|| Mutex::new(HashMap::new()));
fn jobs() -> std::sync::MutexGuard<'static, Jobs> {
    TASKS.lock().unwrap_or_else(|p| p.into_inner())
}

struct Task {
    id: &'static str,
    state: Arc<AtomicU8>,
}
impl Task {
    fn start(id: &'static str) -> Result<Self> {
        let state = Arc::new(AtomicU8::new(RUNNING));
        let mut active = jobs();
        if active.contains_key(id) {
            return Err("Already downloading / 该任务已在进行中".into());
        }
        active.insert(id, state.clone());
        Ok(Self { id, state })
    }
    fn check(&self) -> Result<()> {
        if self.state.load(Ordering::Acquire) == CANCELED {
            Err(CANCEL.into())
        } else {
            Ok(())
        }
    }
    fn commit(&self) -> Result<()> {
        self.state
            .compare_exchange(RUNNING, COMMITTING, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| CANCEL.into())
    }
}
impl Drop for Task {
    fn drop(&mut self) {
        jobs().remove(self.id);
    }
}
pub fn cancel(id: &str) -> Result<Value> {
    let active = jobs();
    let state = active
        .get(id)
        .ok_or("No active download / 当前没有该下载任务")?;
    state
        .compare_exchange(RUNNING, CANCELED, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "Download is finishing / 下载已进入提交阶段")?;
    Ok(json!({"success":true}))
}

fn cache(root: &Path) -> PathBuf {
    root.join(".nmodm-downloads")
}
fn remove(path: &Path) -> Result<bool> {
    match files::inspect(path)? {
        None => Ok(false),
        Some(info) if info.is_file() => {
            fs::remove_file(path).map_err(|e| e.to_string())?;
            Ok(true)
        }
        _ => Err(files::invalid_path(path)),
    }
}
pub fn cleanup(root: &Path) -> Result<Value> {
    let mut removed = Vec::new();
    let dir = cache(root);
    let active = jobs();
    for id in IDS {
        if active.contains_key(id) {
            continue;
        }
        for ext in ["part", "source"] {
            let p = dir.join(format!("{id}.{ext}"));
            if remove(&p)? && ext == "part" {
                removed.push(p)
            }
        }
    }
    Ok(json!({"success":true,"removed":removed}))
}

#[derive(Default)]
struct Progress {
    filename: String,
    downloaded: u64,
    total: u64,
    speed: String,
}
impl Progress {
    fn emit(
        &self,
        task: &Task,
        emit: &mut dyn FnMut(&str, Value),
        state: &str,
        error: Option<&str>,
    ) {
        let pct = if state == "completed" {
            100
        } else {
            (self.downloaded * 100)
                .checked_div(self.total)
                .unwrap_or(0)
                .min(99)
        };
        emit(
            "download:progress",
            json!({"taskId":task.id,"filename":self.filename,"downloaded":self.downloaded,"total":self.total,
            "percent":pct,"speed":self.speed,"status":state,"error":error}),
        );
    }
}
fn content_range(header: &str, offset: u64, expected: Option<u64>) -> Option<u64> {
    let (range, full) = header.strip_prefix("bytes ")?.split_once('/')?;
    let (a, b) = range.split_once('-')?;
    let full = full.parse::<u64>().ok()?;
    let from = a.parse::<u64>().ok()?;
    let through = b.parse::<u64>().ok()?;
    (from == offset
        && through.checked_add(1) == Some(full)
        && offset < full
        && full <= MAX_DOWNLOAD
        && expected.is_none_or(|n| n == full))
    .then_some(full)
}
fn verify(file: &mut File, asset: &Artifact, task: &Task) -> Result<()> {
    file.rewind().map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut n = 0u64;
    let mut buf = [0; 65536];
    loop {
        task.check()?;
        let len = file.read(&mut buf).map_err(|e| e.to_string())?;
        if len == 0 {
            break;
        }
        n += len as u64;
        if n > MAX_DOWNLOAD {
            return Err(INTEGRITY.into());
        }
        hash.update(&buf[..len]);
    }
    if n == 0
        || asset.size.is_some_and(|l| l != n)
        || format!("{:x}", hash.finalize()) != asset.digest
    {
        return Err(INTEGRITY.into());
    }
    file.rewind().map_err(|e| e.to_string())
}

/// A damaged installer must never displace a newly verified download. Keep
/// existing files intact, including possible hard links, and reuse the first
/// verified alternative on later downloads. Bound the number of hashes.
fn store_installer(
    root: &Path,
    asset: &Artifact,
    temp: NamedTempFile,
    task: &Task,
) -> Result<PathBuf> {
    let installers = cache(root).join("installers");
    let size = temp.as_file().metadata().map_err(|e| e.to_string())?.len();
    for slot in 0..8 {
        task.check()?;
        let folder = if slot == 0 {
            asset.digest.clone()
        } else {
            format!("{}-{slot}", asset.digest)
        };
        let dir = installers.join(folder);
        let path = dir.join("me3_installer.exe");
        if let Some(meta) = files::inspect(&path)? {
            if meta.is_file()
                && meta.len() == size
                && File::open(&path).is_ok_and(|mut f| verify(&mut f, asset, task).is_ok())
            {
                task.commit()?;
                return Ok(path);
            }
            continue;
        }
        install::ensure_dir(&dir)?;
        task.commit()?;
        temp.persist_noclobber(&path)
            .map_err(|e| e.error.to_string())?;
        // Recheck the published file before passing its path to the installer
        // selection gate, which also verifies the copy used for submission.
        if files::checked_sha(&path, MAX_DOWNLOAD)? != asset.digest {
            return Err(INTEGRITY.into());
        }
        return Ok(path);
    }
    task.check()?;
    Err(format!(
        "Move damaged installer caches out of this folder and retry / 请将损坏的安装包缓存移出此目录后重试：{}",
        installers.display()
    ))
}

struct Partial {
    part: PathBuf,
    source: PathBuf,
}
impl Partial {
    fn new(root: &Path, id: &str) -> Result<Self> {
        let dir = cache(root);
        install::ensure_dir(&dir)?;
        Ok(Self {
            part: dir.join(format!("{id}.part")),
            source: dir.join(format!("{id}.source")),
        })
    }
    fn clear(&self) -> Result<()> {
        remove(&self.part)?;
        remove(&self.source)?;
        Ok(())
    }
    fn restore(&self, temp: &mut File, asset: &Artifact) -> Result<u64> {
        let Some(meta) = files::inspect(&self.part)? else {
            return Ok(0);
        };
        if !meta.is_file()
            || meta.len() > MAX_DOWNLOAD
            || asset.size.is_some_and(|n| meta.len() > n)
            || files::text(&self.source).ok().as_deref() != Some(&asset.digest)
        {
            self.clear()?;
            return Ok(0);
        }
        // Never append to an existing path (it may be a hard link). Copy into a fresh handle.
        let input = File::open(&self.part).map_err(|e| e.to_string())?;
        io::copy(&mut input.take(meta.len()), temp).map_err(|e| e.to_string())
    }
    fn keep(&self, temp: NamedTempFile, asset: &Artifact) -> Result<()> {
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        self.clear()?;
        files::write_atomic(&self.source, asset.digest.as_bytes(), false)?;
        temp.persist(&self.part).map_err(|e| e.error.to_string())?;
        Ok(())
    }
}

struct Transfer<'a> {
    task: &'a Task,
    progress: &'a mut Progress,
    emit: &'a mut dyn FnMut(&str, Value),
}
impl Transfer<'_> {
    fn request(
        &mut self,
        client: &Client,
        asset: &Artifact,
        temp: &mut File,
        offset: u64,
    ) -> Result<()> {
        self.task.check()?;
        let mut req = client.get(asset.url()).timeout(Duration::from_secs(240));
        if offset > 0 {
            req = req.header(RANGE, format!("bytes={offset}-"))
        }
        let mut response = req
            .send()
            .map_err(|e| format!("GitHub: {}", e.without_url()))?;
        let (start, total) = match response.status() {
            StatusCode::OK => {
                temp.set_len(0)
                    .and_then(|_| temp.rewind())
                    .map_err(|e| e.to_string())?;
                (0, response.content_length().or(asset.size).unwrap_or(0))
            }
            StatusCode::PARTIAL_CONTENT if offset > 0 => {
                let full = response
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|h| h.to_str().ok())
                    .and_then(|h| content_range(h, offset, asset.size))
                    .ok_or(INTEGRITY)?;
                (offset, full)
            }
            StatusCode::RANGE_NOT_SATISFIABLE => return Err(INTEGRITY.into()),
            code => return Err(format!("GitHub HTTP {code}")),
        };
        if total > MAX_DOWNLOAD || asset.size.is_some_and(|l| l != total) {
            return Err(INTEGRITY.into());
        }
        self.progress.downloaded = start;
        self.progress.total = total;
        self.progress
            .emit(self.task, self.emit, "downloading", None);
        let start_time = Instant::now();
        let mut last = start_time;
        let mut bytes = [0u8; 65536];
        loop {
            self.task.check()?;
            let n = response.read(&mut bytes).map_err(|_| TRANSFER)?;
            if n == 0 {
                break;
            }
            let count = self.progress.downloaded + n as u64;
            if count > MAX_DOWNLOAD || (total > 0 && count > total) {
                return Err(INTEGRITY.into());
            }
            temp.write_all(&bytes[..n]).map_err(|e| e.to_string())?;
            self.progress.downloaded = count;
            if last.elapsed() >= Duration::from_millis(120) {
                let kb = (count - start) as f64 / start_time.elapsed().as_secs_f64() / 1024.;
                self.progress.speed = if kb >= 1024. {
                    format!("{:.1} MiB/s", kb / 1024.)
                } else {
                    format!("{kb:.0} KiB/s")
                };
                self.progress
                    .emit(self.task, self.emit, "downloading", None);
                last = Instant::now();
            }
        }
        if total > 0 && self.progress.downloaded != total {
            return Err(TRANSFER.into());
        }
        self.progress.total = self.progress.downloaded;
        temp.sync_all().map_err(|e| e.to_string())?;
        verify(temp, asset, self.task)
    }
    fn fetch(&mut self, root: &Path, client: &Client, asset: &Artifact) -> Result<NamedTempFile> {
        let partial = Partial::new(root, self.task.id)?;
        let mut temp = NamedTempFile::new_in(cache(root)).map_err(|e| e.to_string())?;
        let offset = partial.restore(temp.as_file_mut(), asset)?;
        if offset > 0 && (asset.size == Some(offset) || asset.size.is_none()) {
            if verify(temp.as_file_mut(), asset, self.task).is_ok() {
                self.progress.total = offset;
                self.progress.downloaded = offset;
                partial.clear()?;
                return Ok(temp);
            }
            temp.as_file_mut()
                .seek(io::SeekFrom::End(0))
                .map_err(|e| e.to_string())?;
        }
        let mut result = self.request(client, asset, temp.as_file_mut(), offset);
        if offset > 0 && result.as_ref().err().map(String::as_str) == Some(INTEGRITY) {
            partial.clear()?;
            temp.as_file_mut()
                .set_len(0)
                .and_then(|_| temp.as_file_mut().rewind())
                .map_err(|e| e.to_string())?;
            result = self.request(client, asset, temp.as_file_mut(), 0);
        }
        if let Err(e) = result {
            if e == INTEGRITY {
                partial.clear()?
            } else if temp.as_file().metadata().is_ok_and(|m| m.len() > 0) {
                partial.keep(temp, asset)?
            }
            self.task.check()?;
            return Err(e);
        }
        partial.clear()?;
        Ok(temp)
    }
    fn run(&mut self, root: &Path, tag: Option<&str>, pre: bool) -> Result<Value> {
        let client = releases::client()?;
        self.task.check()?;
        let repo = if self.task.id == EASYTIER {
            Repo::EasyTier
        } else {
            Repo::Me3
        };
        let installer = self.task.id == INSTALLER;
        let release = releases::release(&client, repo, tag, pre)?;
        self.task.check()?;
        let asset = release.artifact(repo, installer)?;
        self.progress.filename = asset.name.clone();
        let temp = self.fetch(root, &client, &asset)?;
        self.task.check()?;
        if installer {
            let path = store_installer(root, &asset, temp, self.task)?;
            crate::installer::authorize(&path, &asset.digest);
            Ok(json!({"success":true,"installerPath":path,"version":asset.tag}))
        } else {
            let file = temp.as_file().try_clone().map_err(|e| e.to_string())?;
            install::activate(root, &asset, file, &|| self.task.check(), &|| {
                self.task.commit()
            })?;
            Ok(json!({"success":true,"version":asset.tag,"source":"portable"}))
        }
    }
}
pub fn run(
    root: &Path,
    id: &'static str,
    tag: Option<&str>,
    pre: bool,
    emit: &mut dyn FnMut(&str, Value),
) -> Result<Value> {
    let task = Task::start(id)?;
    let mut progress = Progress {
        filename: id.into(),
        ..Progress::default()
    };
    progress.emit(&task, emit, "downloading", None);
    let result = Transfer {
        task: &task,
        progress: &mut progress,
        emit,
    }
    .run(root, tag, pre);
    let result = task.check().and(result);
    match &result {
        Ok(_) => progress.emit(&task, emit, "completed", None),
        Err(e) => progress.emit(&task, emit, "error", Some(e)),
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Artifact {
        Artifact {
            repo: Repo::Me3,
            tag: "v0.14.0".into(),
            name: "me3-windows-amd64.zip".into(),
            digest: files::digest(b"abcdef"),
            size: Some(6),
            prerelease: false,
        }
    }

    fn inert_installer(root: &Path) -> NamedTempFile {
        install::ensure_dir(&cache(root)).unwrap();
        let mut file = NamedTempFile::new_in(cache(root)).unwrap();
        file.write_all(b"abcdef").unwrap();
        file
    }

    #[test]
    fn corrupt_installer_cache_keeps_original_and_reuses_verified_repair() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let asset = fixture();
        let store = || {
            let task = Task::start("fixture-install-repair").unwrap();
            store_installer(root, &asset, inert_installer(root), &task).unwrap()
        };
        let first = store();
        assert_eq!(first, store());
        assert_eq!(fs::read(&first).unwrap(), b"abcdef");
        fs::remove_file(&first).unwrap();
        let unrelated = root.join("original.txt");
        fs::write(&unrelated, b"broken").unwrap();
        fs::hard_link(&unrelated, &first).unwrap();
        let repaired = store();
        assert_ne!(first.parent(), repaired.parent());
        assert_eq!(repaired, store());
        assert_eq!(fs::read(&repaired).unwrap(), b"abcdef");
        assert_eq!(fs::read(&first).unwrap(), b"broken");
        assert_eq!(fs::read(&unrelated).unwrap(), b"broken");
        fs::write(&repaired, b"").unwrap();
        let retry = store();
        assert_ne!(repaired.parent(), retry.parent());
        assert_eq!(fs::read(&retry).unwrap(), b"abcdef");
        assert_eq!(fs::metadata(&repaired).unwrap().len(), 0);
    }

    #[test]
    fn installer_repair_stops_on_cancel_and_limits_damaged_cache_retries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let asset = fixture();
        let installers = cache(root).join("installers");
        let id = "fixture-install-limit";
        let task = Task::start(id).unwrap();
        cancel(id).unwrap();
        assert_eq!(
            store_installer(root, &asset, inert_installer(root), &task).unwrap_err(),
            CANCEL
        );
        assert!(!installers.exists());
        drop(task);
        for _ in 0..8 {
            let task = Task::start(id).unwrap();
            let path = store_installer(root, &asset, inert_installer(root), &task).unwrap();
            fs::write(path, b"broken").unwrap();
        }
        let task = Task::start(id).unwrap();
        let error = store_installer(root, &asset, inert_installer(root), &task).unwrap_err();
        assert!(error.contains(installers.to_str().unwrap()));
        assert!(task.commit().is_ok());
        for dir in fs::read_dir(installers).unwrap() {
            let path = dir.unwrap().path().join("me3_installer.exe");
            assert_eq!(fs::read(path).unwrap(), b"broken");
        }
    }
    #[test]
    fn cancellation_prevents_commit_and_never_claims_it_was_stopped_after_commit() {
        let id = "fixture-cancellation";
        let task = Task::start(id).unwrap();
        assert!(Task::start(id).is_err());
        cancel(id).unwrap();
        assert_eq!(task.check().unwrap_err(), CANCEL);
        assert!(task.commit().is_err());
        drop(task);
        let task = Task::start(id).unwrap();
        task.commit().unwrap();
        assert!(cancel(id).is_err());
        assert!(task.check().is_ok());
    }
    #[test]
    fn partial_download_is_scoped_by_digest_and_resumes_into_a_fresh_handle() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let partial = Partial::new(root, "fixture-resume").unwrap();
        let asset = fixture();
        let task = Task::start("fixture-resume").unwrap();
        let mut blob = NamedTempFile::new_in(cache(root)).unwrap();
        blob.write_all(b"abc").unwrap();
        partial.keep(blob, &asset).unwrap();
        let mut next = NamedTempFile::new_in(cache(root)).unwrap();
        assert_eq!(partial.restore(next.as_file_mut(), &asset).unwrap(), 3);
        next.write_all(b"def").unwrap();
        assert_eq!(files::read(&partial.part, 64).unwrap(), b"abc");
        verify(next.as_file_mut(), &asset, &task).unwrap();
        let bad = Artifact {
            digest: files::digest(b"oops"),
            ..asset
        };
        assert!(verify(next.as_file_mut(), &bad, &task).is_err());
        let mut retry = NamedTempFile::new_in(cache(root)).unwrap();
        assert_eq!(partial.restore(retry.as_file_mut(), &bad).unwrap(), 0);
        assert!(!partial.part.exists());
        assert!(!partial.source.exists());
    }
    #[test]
    fn cleanup_skips_active_downloads_and_unknown_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let partial = Partial::new(root, EASYTIER).unwrap();
        fs::write(&partial.part, "test").unwrap();
        let other = cache(root).join("user.part");
        fs::write(&other, "keep").unwrap();
        let task = Task::start(EASYTIER).unwrap();
        assert_eq!(cleanup(root).unwrap()["removed"], json!([]));
        assert!(partial.part.exists());
        drop(task);
        assert_eq!(cleanup(root).unwrap()["removed"], json!([partial.part]));
        assert_eq!(fs::read_to_string(other).unwrap(), "keep");
    }
    #[test]
    fn reject_spliced_or_mismatched_ranges() {
        assert_eq!(
            content_range("bytes 100-199/200", 100, Some(200)),
            Some(200)
        );
        for h in [
            "bytes 101-199/200",
            "bytes 0-199/200",
            "bytes 100-180/200",
            "bytes 100-199/*",
            "bytes 100-199/220",
        ] {
            assert!(content_range(h, 100, Some(200)).is_none())
        }
    }
    #[test]
    fn dispatch_cancel_during_first_progress_callback_has_no_side_effects() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let mut events = Vec::new();
        let result = crate::dispatch(
            root,
            root,
            "me3:download-portable",
            &[],
            &mut |name, item| {
                assert_eq!(name, "download:progress");
                if events.is_empty() {
                    let result = crate::dispatch(
                        root,
                        root,
                        "download:cancel",
                        &[json!(ME3)],
                        &mut |_, _| {},
                    )
                    .unwrap();
                    assert_eq!(result["success"], true);
                }
                events.push(item["status"].clone())
            },
        )
        .unwrap();
        assert_eq!(result["error"], CANCEL);
        assert_eq!(events, vec![json!("downloading"), json!("error")]);
        assert!(!cache(root).exists());
    }
}
