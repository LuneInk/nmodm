//! The download ledger is scoped by the selected game and Mod root. Normalization also
//! drops unexpected metadata before anything is returned to the renderer or written back.
use crate::{Context, Result, account, http, nexus, now};
use nmodm_engines::files;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

const RECORD: &str = ".nmodm-nexus.json";
const RECORD_LIMIT: u64 = 8192;
const BAD: &str = "Invalid Nexus metadata / Nexus 来源信息无效";
const CHANGED: &str = "Mod source changed. Refresh the library / Mod 来源已变更，请刷新列表";
const WEEK: u64 = 7 * 86400 * 1000;
static DATA: Mutex<()> = Mutex::new(());
static CHECKING: Mutex<()> = Mutex::new(());
const AUTO_LIMIT: usize = 4;
const AUTO_BUDGET: Duration = Duration::from_secs(2);
fn root_text(path: &Path) -> Result<String> {
    let path: PathBuf = path.components().collect();
    Ok(files::as_str(&path)?.to_owned())
}
fn journal(ctx: &Context) -> Result<PathBuf> {
    let hash = files::digest(root_text(ctx.mods)?.to_lowercase().as_bytes());
    Ok(ctx
        .workspace
        .join(format!("pending-downloads-{}.json", &hash[..16])))
}
fn normalize(value: &Value, domain: &str) -> Result<Value> {
    if value["domain"] != domain {
        return Err(BAD.into());
    }
    let id = nexus::id(&value["id"], domain)?;
    let mut out = json!({"domain":domain,"id":id,"version":nexus::clean(&value["version"],80)});
    for key in ["fileId", "checked"] {
        if let Some(v) = value[key].as_u64().filter(|x| *x <= 9_007_199_254_740_991) {
            out[key] = json!(v)
        }
    }
    for (key, max) in [("latest", 80), ("filename", 160)] {
        if value[key].is_string() {
            out[key] = json!(nexus::clean(&value[key], max))
        }
    }
    if value["inferred"] == true {
        out["inferred"] = json!(true)
    }
    Ok(out)
}
fn rows(ctx: &Context) -> Result<Vec<Value>> {
    let file = journal(ctx)?;
    if files::inspect(&file)?.is_none() {
        return Ok(Vec::new());
    }
    let data: Vec<Value> = serde_json::from_str(&files::text(&file)?).map_err(|_| BAD)?;
    let current = now();
    let root = root_text(ctx.mods)?;
    let mut out = Vec::new();
    for value in data.iter().take(100) {
        let Some(started) = value["started"].as_u64() else {
            continue;
        };
        if started <= current.saturating_sub(WEEK) || started > current.saturating_add(300_000) {
            continue;
        }
        let Some(name) = value["filename"]
            .as_str()
            .filter(|n| nexus::extension(n).is_some())
        else {
            continue;
        };
        let Some(dir) = value["root"].as_str() else {
            continue;
        };
        if root_text(Path::new(dir))?.to_lowercase() != root.to_lowercase() {
            continue;
        }
        let mut clean = normalize(value, ctx.domain)?;
        clean["filename"] = json!(name);
        if let Some(size) = value.get("expectedBytes") {
            if !size
                .as_u64()
                .is_some_and(|v| (1..=nexus::MAX_BROWSER_BYTES).contains(&v))
            {
                continue;
            }
            clean["expectedBytes"] = size.clone();
        }
        clean["started"] = json!(started);
        clean["root"] = json!(root);
        out.push(clean);
    }
    Ok(out)
}
pub fn pending(ctx: &Context) -> Result<Vec<Value>> {
    crate::validate(ctx)?;
    let _guard = DATA.lock().map_err(|_| BAD)?;
    rows(ctx)
}
fn normalized(name: &str) -> String {
    static DUPLICATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r" \([0-9]+\)(\.[^.]+)$").unwrap());
    DUPLICATE.replace(&name.to_lowercase(), "$1").into_owned()
}
pub fn matching_download(rows: &[Value], name: &str, date_ms: u64) -> Option<Value> {
    nexus::extension(name)?;
    let base = normalized(name);
    let mut matches = rows.iter().filter(|item| {
        item["filename"]
            .as_str()
            .is_some_and(|v| normalized(v) == base)
            && item["started"]
                .as_u64()
                .is_some_and(|v| date_ms >= v.saturating_sub(3000))
    });
    let first = matches.next()?;
    matches.next().is_none().then(|| first.clone())
}
fn write_rows(ctx: &Context, rows: Vec<Value>) -> Result<()> {
    files::write_atomic(
        &journal(ctx)?,
        &serde_json::to_vec(&rows).map_err(|_| BAD)?,
        true,
    )
}
pub fn untrack(ctx: &Context, name: &str) -> Result<()> {
    crate::validate(ctx)?;
    if nexus::extension(name).is_none() {
        return Err(BAD.into());
    }
    let _guard = DATA.lock().map_err(|_| BAD)?;
    let mut current = rows(ctx)?;
    let count = current.len();
    current.retain(|r| r["filename"] != name);
    if current.len() != count {
        write_rows(ctx, current)?
    }
    Ok(())
}
pub fn track(
    ctx: &Context,
    id: &str,
    item: &Value,
    open: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let _guard = DATA.lock().map_err(|_| BAD)?;
    let name = item["name"]
        .as_str()
        .filter(|s| nexus::extension(s).is_some())
        .ok_or(BAD)?;
    let mut current = rows(ctx)?;
    let mut record = normalize(
        &json!({"id":id,"domain":ctx.domain,"version":item["version"],"fileId":item["id"],"filename":name}),
        ctx.domain,
    )?;
    record["root"] = json!(root_text(ctx.mods)?);
    record["started"] = json!(now());
    if let Some(size) = item.get("size") {
        record["expectedBytes"] = size.clone();
    }
    let key = normalized(name);
    // A browser's "name (1).zip" can refer to "name.zip". Never label the
    // wrong mod just because a second pending download uses a similar name.
    for previous in &current {
        if previous["filename"]
            .as_str()
            .is_some_and(|v| normalized(v) == key)
        {
            if previous["id"] != record["id"] || previous["fileId"] != record["fileId"] {
                return Err("Another download uses this name. Resolve the pending item first / 同名下载尚未处理，请先在下载监控中完成或移除旧记录".into());
            }
            record["started"] = previous["started"].clone();
        }
    }
    current.retain(|r| {
        r["filename"]
            .as_str()
            .is_some_and(|value| normalized(value) != key)
    });
    current.insert(0, record);
    current.truncate(100);
    open()?;
    write_rows(ctx, current)
}

fn record_path(ctx: &Context, name: &str) -> Result<PathBuf> {
    if !files::safe_name(name) || name.starts_with('.') || name.trim() != name {
        return Err(BAD.into());
    }
    let dir = ctx.mods.join(name);
    if !files::inspect(&dir)?.is_some_and(|meta| meta.is_dir()) {
        return Err(CHANGED.into());
    }
    let path = dir.join(RECORD);
    if files::inspect(&path)?.is_some_and(|info| !info.is_file()) {
        return Err(BAD.into());
    }
    Ok(path)
}
fn store(path: &Path, value: &Value) -> Result<()> {
    let data = serde_json::to_vec(value).map_err(|_| BAD)?;
    if data.len() as u64 > RECORD_LIMIT {
        return Err(BAD.into());
    }
    files::write_atomic(path, &data, true)
}
pub fn link(ctx: &Context, value: &Value, id: &Value, version: &Value) -> Result<Value> {
    let _guard = DATA.lock().map_err(|_| BAD)?;
    let file = record_path(ctx, value.as_str().ok_or(BAD)?)?;
    if id.is_null() || id == "" {
        if files::inspect(&file)?.is_some() {
            fs::remove_file(file).map_err(|e| e.to_string())?
        }
        return Ok(Value::Null);
    }
    let record = normalize(
        &json!({"domain":ctx.domain,"id":id,"version":version}),
        ctx.domain,
    )?;
    store(&file, &record)?;
    Ok(record)
}
fn same_record(ctx: &Context, name: &str, expected: &Value) -> Result<PathBuf> {
    let file = record_path(ctx, name)?;
    let actual: Value =
        serde_json::from_slice(&files::read(&file, RECORD_LIMIT)?).map_err(|_| BAD)?;
    if &normalize(&actual, ctx.domain)? != expected {
        return Err(CHANGED.into());
    }
    Ok(file)
}

fn startup_record(ctx: &Context, entry: fs::DirEntry) -> Option<Value> {
    use std::io::Read;
    if !entry.file_type().ok()?.is_dir() {
        return None;
    }
    let name = entry.file_name().into_string().ok()?;
    if !files::safe_name(&name) || name.starts_with('.') || name.trim() != name {
        return None;
    }
    let metadata = entry.path().join(RECORD);
    // Check every parent, including Windows junctions, before opening the file.
    if !files::inspect(&metadata).ok()??.is_file() {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(metadata).ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.len() > RECORD_LIMIT {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
        };
        let mut stamp = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the borrowed handle remains live and stamp is writable throughout the call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut stamp) } == 0
            || stamp.nNumberOfLinks != 1
            || stamp.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return None;
        }
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&info) != 1 {
        return None;
    }
    let mut data = Vec::with_capacity(info.len() as usize);
    file.take(RECORD_LIMIT + 1).read_to_end(&mut data).ok()?;
    if data.len() as u64 != info.len() {
        return None;
    }
    let raw: Value = serde_json::from_slice(&data).ok()?;
    if raw.get("inferred").is_some_and(|flag| flag != false) {
        return None;
    }
    let source = normalize(&raw, ctx.domain).ok()?;
    Some(json!({"name":name,"nexus":source}))
}

/// Read only explicit bindings at mods/<name>/.nmodm-nexus.json. Do not scan
/// payloads, infer links, create directories, reconcile indexes or contact Nexus.
pub fn startup_entries(ctx: &Context) -> Result<Vec<Value>> {
    crate::validate(ctx)?;
    if !files::inspect(ctx.mods)?.is_some_and(|meta| meta.is_dir()) {
        return Ok(Vec::new());
    }
    let mut entries: Vec<_> = fs::read_dir(ctx.mods)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| startup_record(ctx, entry))
        .collect();
    entries.sort_unstable_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(entries)
}
fn check_with(
    ctx: &Context,
    value: &Value,
    automatic: bool,
    mut progress: impl FnMut(u64, u64) -> Result<()>,
    mut version_for: impl FnMut(&str, &mut dyn FnMut() -> Result<()>) -> Result<String>,
) -> Result<Value> {
    let mut versions = HashMap::<String, Result<String>>::new();
    let target = if value.is_null() {
        None
    } else {
        Some(value.as_str().filter(|s| !s.is_empty()).ok_or(BAD)?)
    };
    let mut checked = 0;
    let mut failed = Vec::new();
    let mut changed = Vec::new();
    let mut candidates = Vec::new();
    let start = Instant::now();
    let current = now();
    for item in ctx.installed {
        let Some(name) = item["name"].as_str() else {
            continue;
        };
        if target.is_some_and(|t| t != name) || !item["nexus"].is_object() {
            continue;
        }
        let source = normalize(&item["nexus"], ctx.domain)?;
        if automatic
            && (source["inferred"] == true
                || source["checked"]
                    .as_u64()
                    .is_some_and(|v| v > current.saturating_sub(3_600_000)))
        {
            continue;
        }
        candidates.push((name, source));
    }
    if automatic && !candidates.is_empty() {
        // Prefer the least recently checked. Rotate ties so a set of removed
        // mods at the start of the list cannot starve other unqueried IDs.
        let offset = (current / 3_600_000) as usize % candidates.len();
        candidates.rotate_left(offset);
        candidates.sort_by_key(|(_, source)| source["checked"].as_u64().unwrap_or(0));
    }
    let total = candidates.len() as u64;
    let mut staged = Vec::new();
    for (index, (name, source)) in candidates.into_iter().enumerate() {
        let done = index as u64;
        progress(done, total)?;
        let id = source["id"].as_str().ok_or(BAD)?;
        if automatic
            && (start.elapsed() >= AUTO_BUDGET
                || (versions.len() >= AUTO_LIMIT && !versions.contains_key(id)))
        {
            // Do not reopen skipped metadata files on large installations.
            continue;
        }
        if same_record(ctx, name, &source).is_err() {
            failed.push(name);
            continue;
        }
        let latest = if let Some(result) = versions.get(id) {
            result.clone()
        } else {
            if automatic && start.elapsed() >= AUTO_BUDGET {
                continue;
            }
            progress(done, total)?;
            let mut continuation = Ok(());
            let result = version_for(id, &mut || {
                continuation = progress(done, total);
                continuation.clone()
            });
            // A progress error during an in-flight query aborts the batch.
            // Never classify it as a missing version for this one mod.
            continuation?;
            // A cancellation received during I/O wins even if the HTTP call failed.
            progress(done, total)?;
            if let Err(error) = &result
                && (error == http::TRANSPORT
                    || ["HTTP 401", "HTTP 403", "HTTP 408", "HTTP 429", "HTTP 5"]
                        .iter()
                        .any(|prefix| error.starts_with(prefix)))
            {
                return Err(error.clone());
            }
            versions.insert(id.to_owned(), result.clone());
            result
        };
        match latest {
            Ok(latest) => staged.push((name, source, latest)),
            Err(_) => failed.push(name),
        }
    }
    // Acknowledge cancellation and enter the host's non-cancellable commit
    // phase before touching any files. Re-check every original binding.
    progress(total, total)?;
    let _guard = DATA.lock().map_err(|_| BAD)?;
    for (name, source, latest) in staged {
        let result = (|| -> Result<()> {
            let mut meta = source.clone();
            meta["latest"] = json!(latest);
            meta["checked"] = json!(now());
            let file = same_record(ctx, name, &source)?;
            store(&file, &meta)?;
            if source["version"]
                .as_str()
                .is_some_and(|v| !v.is_empty() && !v.eq_ignore_ascii_case(&latest))
            {
                changed.push(name)
            }
            checked += 1;
            Ok(())
        })();
        if result.is_err() {
            failed.push(name);
        }
    }
    Ok(json!({"checked":checked,"changed":changed,"failed":failed}))
}
/// Calls progress(total, total) immediately before committing the staged
/// results. All earlier progress errors discard the entire batch.
pub fn check_updates(
    ctx: &Context,
    value: &Value,
    automatic: bool,
    progress: &mut dyn FnMut(u64, u64) -> Result<()>,
) -> Result<Value> {
    crate::validate(ctx)?;
    let _guard = CHECKING
        .try_lock()
        .map_err(|_| "Another Nexus check is in progress / 正在检查其他 Nexus 更新")?;
    let key = account::key(ctx.root, &Value::Null)?;
    let timeout = if automatic {
        AUTO_BUDGET
    } else {
        Duration::from_secs(8)
    };
    http::with_worker(timeout, |worker| {
        check_with(ctx, value, automatic, progress, |id, check| {
            nexus::latest(worker, ctx.domain, id, &key, check)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(root: &Path) -> Context<'_> {
        Context {
            root,
            workspace: root,
            mods: root,
            profile_game: "eldenring",
            domain: "eldenring",
            installed: &[],
            has_downloads: true,
        }
    }
    #[test]
    fn startup_shallow_scan_accepts_only_valid_explicit_bindings_without_mutations() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let mods = temp.path().join("mods");
        let workspace = temp.path().join("workspace");
        ctx.mods = &mods;
        ctx.workspace = &workspace;
        assert!(startup_entries(&ctx).unwrap().is_empty());
        assert!(!mods.exists());
        let write = |name: &str, content: &str| {
            let path = mods.join(name);
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join(RECORD), content).unwrap();
        };
        let valid = json!({"domain":"eldenring","id":"31","version":"1.0","latest":"1.2","unknown":"drop-me"});
        let mut inferred = valid.clone();
        inferred["inferred"] = json!(true);
        write("中文 模组", &valid.to_string());
        write(
            "alpha",
            r#"{"domain":"eldenring","id":"42","version":"","inferred":false}"#,
        );
        write(".cache", &valid.to_string());
        write(" leading-space", &valid.to_string());
        write("sub/deeper", &valid.to_string());
        write("inferred", &inferred.to_string());
        write("damaged", "{");
        write("too-large", &format!("{valid}{}", " ".repeat(8192)));
        write("invalid-id", r#"{"domain":"eldenring","id":"0"}"#);
        write("wrong-game", r#"{"domain":"sekiro","id":"10"}"#);
        write(
            "inferred-malformed",
            r#"{"domain":"eldenring","id":"11","inferred":"true"}"#,
        );
        fs::create_dir(mods.join("name-123-1-1234567890.zip")).unwrap();
        fs::write(mods.join("file"), "ignore").unwrap();
        let external = temp.path().join("external");
        fs::write(&external, valid.to_string()).unwrap();
        fs::create_dir(mods.join("linked")).unwrap();
        fs::hard_link(&external, mods.join("linked").join(RECORD)).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(mods.join("alpha"), mods.join("symlink")).unwrap();
        let entries = startup_entries(&ctx).unwrap();
        assert_eq!(
            entries,
            vec![
                json!({"name":"alpha","nexus":{"domain":"eldenring","id":"42","version":""}}),
                json!({"name":"中文 模组","nexus":{"domain":"eldenring","id":"31","version":"1.0","latest":"1.2"}}),
            ]
        );
        assert_eq!(
            fs::read_to_string(mods.join("中文 模组").join(RECORD)).unwrap(),
            valid.to_string()
        );
        assert_eq!(fs::read_to_string(external).unwrap(), valid.to_string());
        assert!(!workspace.exists());
        ctx.installed = &entries;
        let result = check_with(
            &ctx,
            &Value::Null,
            true,
            |_, _| Ok(()),
            |_, _| Ok("1.2".into()),
        )
        .unwrap();
        assert_eq!(result["checked"], 2);
        assert_eq!(result["changed"], json!(["中文 模组"]));
        assert_eq!(
            fs::read_to_string(mods.join("inferred").join(RECORD)).unwrap(),
            inferred.to_string()
        );
    }
    #[test]
    fn manual_history_is_scoped_and_expired_or_ambiguous_downloads_do_not_link() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let file = json!({"id":42,"name":"Mod.7z","version":"1.2","size":9_004_544_222u64});
        track(&ctx, "123", &file, || Ok(())).unwrap();
        let items = pending(&ctx).unwrap();
        assert_eq!(items[0]["expectedBytes"], 9_004_544_222u64);
        let time = items[0]["started"].as_u64().unwrap();
        assert_eq!(
            matching_download(&items, "mod (1).7Z", time).unwrap()["id"],
            "123"
        );
        assert!(matching_download(&items, "mod.7z", time - 3001).is_none());
        assert!(matching_download(&items, "../mod.7z", time).is_none());
        let mut duplicate = items[0].clone();
        duplicate["filename"] = json!("mod (1).7Z");
        duplicate["id"] = json!("234");
        assert!(matching_download(&[items[0].clone(), duplicate], "mod.7z", time).is_none());
        assert!(
            track(
                &ctx,
                "234",
                &json!({"id":43,"name":"mod (2).7z"}),
                || panic!("ambiguous file should not open the browser")
            )
            .is_err()
        );
        assert!(
            track(&ctx, "234", &json!({"id":43,"name":"other.zip"}), || Err(
                "browser unavailable".into()
            ))
            .is_err()
        );
        assert_eq!(pending(&ctx).unwrap(), items);
        let child = temp.path().join("else");
        ctx.mods = &child;
        assert!(pending(&ctx).unwrap().is_empty());
        ctx.mods = temp.path();
        untrack(&ctx, "Mod.7z").unwrap();
        assert!(pending(&ctx).unwrap().is_empty());
        let mut old = items;
        old[0]["started"] = json!(time - WEEK - 1);
        write_rows(&ctx, old).unwrap();
        assert!(pending(&ctx).unwrap().is_empty())
    }
    fn records(ctx: &Context, count: usize) -> Vec<Value> {
        (1..=count)
            .map(|index| {
                let name = format!("mod-{index}");
                fs::create_dir(ctx.mods.join(&name)).unwrap();
                let record =
                    link(ctx, &json!(name), &json!(index.to_string()), &json!("1.0")).unwrap();
                json!({"name":name,"nexus":record})
            })
            .collect()
    }
    fn snapshot(ctx: &Context) -> Vec<Vec<u8>> {
        ctx.installed
            .iter()
            .map(|item| {
                fs::read(record_path(ctx, item["name"].as_str().unwrap()).unwrap()).unwrap()
            })
            .collect()
    }
    #[test]
    fn cancelled_updates_discard_staged_data_and_make_no_further_requests() {
        use std::cell::Cell;
        for cancel_after in 0..=3 {
            let temp = tempfile::tempdir().unwrap();
            let mut ctx = fixture(temp.path());
            let items = records(&ctx, 3);
            ctx.installed = &items;
            let before = snapshot(&ctx);
            let requests = Cell::new(0);
            let result = check_with(
                &ctx,
                &Value::Null,
                false,
                |_, total| {
                    assert_eq!(total, 3);
                    if requests.get() == cancel_after {
                        Err("Cancelled".into())
                    } else {
                        Ok(())
                    }
                },
                |_, _| {
                    requests.set(requests.get() + 1);
                    Ok("2.0".into())
                },
            );
            assert_eq!(result.unwrap_err(), "Cancelled");
            assert_eq!(requests.get(), cancel_after);
            assert_eq!(snapshot(&ctx), before);
        }
    }
    #[test]
    fn cancellation_while_awaiting_second_response_discards_staged_metadata() {
        use std::cell::Cell;
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let items = records(&ctx, 3);
        ctx.installed = &items;
        let before = snapshot(&ctx);
        let requests = Cell::new(0);
        let mut cancelled = false;
        let outcome = http::isolated(Duration::from_secs(2), |worker| {
            check_with(
                &ctx,
                &Value::Null,
                false,
                |done, total| {
                    assert_ne!(done, total, "commit after cancellation");
                    if requests.get() == 2 && !cancelled {
                        cancelled = true;
                        Err("Cancelled / 已取消".into())
                    } else {
                        Ok(())
                    }
                },
                |_, check| {
                    requests.set(requests.get() + 1);
                    if requests.get() == 1 {
                        return Ok("2.0".into());
                    }
                    worker.wait(check, async {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        panic!("stalled request was not cancelled")
                    })
                },
            )
        });
        assert_eq!(outcome.unwrap_err(), "Cancelled / 已取消");
        assert_eq!(requests.get(), 2);
        assert_eq!(snapshot(&ctx), before);
    }

    #[test]
    fn final_cancellation_and_offline_failures_do_not_overwrite_any_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let items = records(&ctx, 3);
        ctx.installed = &items;
        let before = snapshot(&ctx);
        let result = check_with(
            &ctx,
            &Value::Null,
            false,
            |done, total| {
                if done == total {
                    Err("Cancelled".into())
                } else {
                    Ok(())
                }
            },
            |_, _| Ok("2.0".into()),
        );
        assert_eq!(result.unwrap_err(), "Cancelled");
        for failure in [
            http::TRANSPORT,
            "HTTP 401",
            "HTTP 403",
            "HTTP 429",
            "HTTP 503",
        ] {
            for automatic in [true, false] {
                let mut count = 0;
                let result = check_with(
                    &ctx,
                    &Value::Null,
                    automatic,
                    |_, _| Ok(()),
                    |_, _| {
                        count += 1;
                        if count == 1 {
                            Ok("2.0".into())
                        } else {
                            Err(failure.into())
                        }
                    },
                );
                assert_eq!(result.unwrap_err(), failure);
                assert_eq!(count, 2);
                assert_eq!(snapshot(&ctx), before);
            }
        }
    }
    #[test]
    fn automatic_checks_bound_distinct_network_calls_and_later_checks_finish_the_rest() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let items = records(&ctx, AUTO_LIMIT + 3);
        ctx.installed = &items;
        let mut count = 0;
        let result = check_with(
            &ctx,
            &Value::Null,
            true,
            |_, _| Ok(()),
            |_, _| {
                count += 1;
                Ok("2.0".into())
            },
        )
        .unwrap();
        assert_eq!(count, AUTO_LIMIT);
        assert_eq!(result["checked"], AUTO_LIMIT);
        let bytes = snapshot(&ctx);
        let mut items = items.clone();
        for (item, data) in items.iter_mut().zip(bytes) {
            item["nexus"] = serde_json::from_slice(&data).unwrap();
        }
        ctx.installed = &items;
        let result = check_with(
            &ctx,
            &Value::Null,
            true,
            |_, _| Ok(()),
            |_, _| Ok("2.0".into()),
        )
        .unwrap();
        assert_eq!(result["checked"], 3);
        let result = check_with(
            &ctx,
            &json!(32),
            false,
            |_, _| Ok(()),
            |_, _| panic!("invalid target"),
        );
        assert!(result.is_err());
    }
    #[test]
    fn another_game_check_is_rejected_before_looking_for_account_data() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = fixture(temp.path());
        let _other = CHECKING.lock().unwrap();
        let result = check_updates(&ctx, &Value::Null, false, &mut |_, _| {
            panic!("unexpected progress")
        });
        assert!(result.unwrap_err().contains("Another Nexus check"));
        assert!(fs::read_dir(temp.path()).unwrap().next().is_none());
    }
    #[test]
    fn checks_cache_ids_reject_stale_records_and_respect_the_automatic_window() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = fixture(temp.path());
        let mut items = Vec::new();
        for name in ["one", "two"] {
            fs::create_dir(temp.path().join(name)).unwrap();
            let record = link(&ctx, &json!(name), &json!("12"), &json!("1.0")).unwrap();
            items.push(json!({"name":name,"nexus":record}));
        }
        assert!(link(&ctx, &json!("../one"), &json!("12"), &Value::Null).is_err());
        ctx.installed = &items;
        let mut calls = 0;
        let result = check_with(
            &ctx,
            &Value::Null,
            false,
            |_, _| Ok(()),
            |_, _| {
                calls += 1;
                Ok("2.0".into())
            },
        )
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(result["changed"], json!(["one", "two"]));
        let result = check_with(
            &ctx,
            &json!("one"),
            false,
            |_, _| Ok(()),
            |_, _| panic!("stale record"),
        )
        .unwrap();
        assert_eq!(result["failed"], json!(["one"]));
        let new = link(&ctx, &json!("one"), &json!("15"), &json!("2.0")).unwrap();
        let items = [json!({"name":"one","nexus":new})];
        ctx.installed = &items;
        let outcome = check_with(
            &ctx,
            &Value::Null,
            false,
            |_, _| Ok(()),
            |_, _| {
                link(&ctx, &json!("one"), &json!("19"), &json!("3.0"))?;
                Ok("3.0".to_owned())
            },
        )
        .unwrap();
        assert_eq!(outcome["failed"], json!(["one"]));
        let items = [
            json!({"name":"one","nexus":{"id":"19","domain":"eldenring","version":"3.0","checked":now()}}),
        ];
        ctx.installed = &items;
        let result = check_with(
            &ctx,
            &Value::Null,
            true,
            |_, _| Ok(()),
            |_, _| panic!("cached"),
        )
        .unwrap();
        assert_eq!(result["checked"], 0);
    }
}
