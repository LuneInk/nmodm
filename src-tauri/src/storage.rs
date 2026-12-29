//! File safety for the portable directory. A write is never an implicit repair.
//! Reads reject links and special devices, and recovery never trusts a journal path.
use anyhow::{Context, Result, bail, ensure};
use nmodm_vault::local::tempfile_path;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub const MAX_TEXT: u64 = 8 * 1024 * 1024;
pub fn arg(values: &[Value], index: usize) -> &Value {
    values.get(index).unwrap_or(&Value::Null)
}
pub fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}
pub fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}
pub fn leaf(s: &str) -> Result<&str> {
    let device = s.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let numbered = device
        .strip_prefix("COM")
        .or_else(|| device.strip_prefix("LPT"))
        .is_some_and(|n| {
            n.chars().count() == 1 && n.contains(|c: char| c.is_ascii_digit() || "¹²³".contains(c))
        });
    ensure!(
        !s.is_empty()
            && s.encode_utf16().count() <= 255
            && !s.ends_with([' ', '.'])
            && !s.contains(|ch: char| ch.is_control() || r#"\/:"<>|?*"#.contains(ch))
            && !matches!(
                device.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            )
            && !numbered,
        "Unsafe filename / 文件名无效: {s}"
    );
    Ok(s)
}
pub fn relative(s: &str) -> Result<PathBuf> {
    ensure!(!s.is_empty() && s.len() <= 8192, "Invalid relative path");
    let mut result = PathBuf::new();
    for part in s.split(['\\', '/']) {
        result.push(leaf(part)?);
    }
    Ok(result)
}
pub fn is_link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.is_symlink()
    }
}
/// Validate a stored location without touching the drive. A disconnected
/// disk must not prevent reading the other entries of a profile catalog.
/// Use safe()/absolute() for any actual access.
pub(crate) fn absolute_syntax(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute(),
        "Select a local absolute path / 请选择本地绝对路径"
    );
    #[cfg(windows)]
    {
        use std::path::Prefix;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            bail!("Not a local drive")
        };
        let Prefix::Disk(_) = prefix.kind() else {
            bail!("Network and device paths are not allowed / 不支持网络或设备路径")
        };
    }
    for c in path.components() {
        match c {
            Component::Normal(n) => {
                leaf(n.to_str().context("Non-Unicode filename")?)?;
            }
            Component::ParentDir | Component::CurDir => bail!("Path traversal denied / 路径越界"),
            _ => {}
        }
    }
    Ok(())
}
#[cfg(test)]
thread_local! {
    pub(crate) static DISCONNECTED: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}
/// Only a missing drive is recoverable through the profile directory picker.
/// A mapped network drive or an unknown device still fails closed.
pub(crate) fn volume_available(path: &Path) -> Result<bool> {
    absolute_syntax(path)?;
    #[cfg(test)]
    if DISCONNECTED.with_borrow(|root| root.as_ref().is_some_and(|p| path.starts_with(p))) {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            bail!("Not a local drive")
        };
        let std::path::Prefix::Disk(letter) = prefix.kind() else {
            bail!("Not a local drive")
        };
        let drive = [letter as u16, 58, 92, 0];
        #[link(name = "Kernel32")]
        unsafe extern "system" {
            fn GetDriveTypeW(root: *const u16) -> u32;
        }
        // SAFETY: drive is a nul-terminated volume name valid for the duration of this call.
        match unsafe { GetDriveTypeW(drive.as_ptr()) } {
            1 => Ok(false),
            2 | 3 | 6 => Ok(true),
            _ => bail!("Drive is not local / 需要可访问的本地磁盘"),
        }
    }
    #[cfg(not(windows))]
    Ok(true)
}
pub fn absolute(path: &Path) -> Result<()> {
    ensure!(
        volume_available(path)?,
        "Drive unavailable / 本地磁盘未连接"
    );
    Ok(())
}
pub fn safe(path: &Path) -> Result<()> {
    absolute(path)?;
    for ancestor in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => ensure!(
                !is_link(&meta),
                "Links and junctions are not supported / 拒绝链接或联接点: {}",
                ancestor.display()
            ),
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
pub fn exists(path: &Path) -> Result<bool> {
    safe(path)?;
    Ok(path.try_exists()?)
}
pub fn dir(path: &Path) -> Result<()> {
    safe(path)?;
    fs::create_dir_all(path)?;
    safe(path)?;
    ensure!(path.is_dir(), "Not a directory: {}", path.display());
    Ok(())
}
pub fn bytes(path: &Path, limit: u64) -> Result<Vec<u8>> {
    safe(path)?;
    let f =
        File::open(path).with_context(|| format!("Cannot open / 无法打开 {}", path.display()))?;
    let meta = f.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= limit,
        "Invalid file or over size limit / 文件过大: {}",
        path.display()
    );
    let mut buf = Vec::with_capacity(meta.len() as usize);
    f.take(limit + 1).read_to_end(&mut buf)?;
    ensure!(buf.len() as u64 <= limit, "File grew during read");
    Ok(buf)
}
pub fn text(path: &Path) -> Result<String> {
    Ok(String::from_utf8(bytes(path, MAX_TEXT)?)?
        .trim_start_matches('\u{feff}')
        .to_string())
}
pub fn read(path: &Path) -> Result<Value> {
    serde_json::from_str(&text(path)?).with_context(|| {
        format!(
            "Invalid JSON, original preserved / 配置损坏，已保留原文件 {}",
            path.display()
        )
    })
}
pub fn read_or(path: &Path, fallback: Value) -> Result<Value> {
    if exists(path)? {
        read(path)
    } else {
        Ok(fallback)
    }
}
pub fn encode(value: &Value) -> Result<Vec<u8>> {
    let data = serde_json::to_vec_pretty(value)?;
    ensure!(data.len() as u64 <= MAX_TEXT, "Configuration exceeds 8 MiB");
    Ok(data)
}
fn staged_write(path: &Path, data: &[u8]) -> Result<NamedTempFile> {
    safe(path)?;
    let parent = path.parent().context("No parent")?;
    dir(parent)?;
    let mut tmp = NamedTempFile::new_in(tempfile_path(parent)?)?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    safe(path)?;
    Ok(tmp)
}
pub fn atomic(path: &Path, data: impl AsRef<[u8]>) -> Result<()> {
    let tmp = staged_write(path, data.as_ref())?;
    tmp.persist(tempfile_path(path)?)
        .map_err(|e| e.error)
        .with_context(|| format!("Cannot write / 无法保存 {}", path.display()))?;
    Ok(())
}
pub fn write(path: &Path, data: &Value) -> Result<()> {
    atomic(path, encode(data)?)
}
pub fn remove(path: &Path) -> Result<()> {
    if exists(path)? {
        ensure!(path.is_file(), "Expected a regular file");
        fs::remove_file(path)?;
    }
    Ok(())
}
pub fn same(a: &Path, b: &Path) -> bool {
    path_key(a) == path_key(b)
}
pub fn strval(v: &Value) -> Result<&str> {
    v.as_str().context("Missing or invalid argument / 参数无效")
}
pub fn fields<'a>(v: &'a Value, key: &str) -> Result<&'a Vec<Value>> {
    v.get(key)
        .and_then(Value::as_array)
        .with_context(|| format!("Expected a list: {key}"))
}
pub fn uid(s: &str) -> Result<&str> {
    ensure!(
        Uuid::parse_str(s).is_ok_and(|id| id.hyphenated().to_string() == s),
        "Invalid ID / 标识符错误"
    );
    Ok(s)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    file: String,
    // Missing keys must not deserialize as an absent file. A null value
    // explicitly represents creation/deletion and changes rollback semantics.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    before: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    after: Option<String>,
}
const MAX_EDITS: usize = 128;
const MAX_TRANSACTION_BYTES: usize = 128 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u8,
    stage: String,
    records: Vec<Entry>,
    sha256: String,
}
fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
fn journal_hash(stage: &str, records: &[Entry]) -> Result<String> {
    Ok(digest(serde_json::to_vec(&(stage, records))?))
}
impl Journal {
    fn new(stage: String, records: Vec<Entry>) -> Result<Self> {
        let sha256 = journal_hash(&stage, &records)?;
        Ok(Self {
            version: 1,
            stage,
            records,
            sha256,
        })
    }
    fn marker(&self) -> Vec<u8> {
        format!("ok:{}", self.sha256).into_bytes()
    }
}

fn read_journal(stage: &Path, id: &str) -> Result<(Vec<Entry>, Vec<u8>)> {
    let source = bytes(&stage.join("journal.json"), MAX_TEXT)?;
    // Previously written array journals had a two-byte completion marker.
    // New writes bind the completion marker to this stage and exact records.
    let (records, marker) = if source.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b'[') {
        (
            serde_json::from_slice::<Vec<Entry>>(&source)?,
            b"ok".to_vec(),
        )
    } else {
        let journal: Journal = serde_json::from_slice(&source)?;
        ensure!(
            journal.version == 1
                && journal.stage == id
                && journal.sha256 == journal_hash(id, &journal.records)?,
            "Damaged transaction record / 事务校验失败，已保留备份"
        );
        let marker = journal.marker();
        (journal.records, marker)
    };
    ensure!(
        !records.is_empty() && records.len() <= MAX_EDITS,
        "Invalid recovery journal"
    );
    for record in &records {
        ensure!(
            record.before.as_deref().is_none_or(valid_hash)
                && record.after.as_deref().is_none_or(valid_hash),
            "Invalid rollback digest"
        );
    }
    Ok((records, marker))
}

pub type Edit = (PathBuf, Option<Vec<u8>>);
pub fn change(path: PathBuf, v: &Value) -> Result<Edit> {
    Ok((path, Some(encode(v)?)))
}
pub fn content(path: PathBuf, data: impl Into<Vec<u8>>) -> Edit {
    (path, Some(data.into()))
}

fn destination(root: &Path, s: &str) -> Result<PathBuf> {
    let rel = relative(s)?;
    let parts = s.split(['\\', '/']).collect::<Vec<_>>();
    // Cross-volume edits are limited to the active profile's selected local
    // config. A journal cannot specify an absolute pathname or redirect after
    // the user changes a Mod root. No operation here changes that root.
    if let ["@mods", id, profile_id, folder_hash, name, tail @ ..] = parts.as_slice() {
        ensure!(
            valid_game_id(id) && uid(profile_id).is_ok() && !tail.is_empty(),
            "Invalid binding record"
        );
        let reg = crate::games::registry(root)?;
        let g = crate::games::Game::new(root, &reg, id)?;
        let p = g.profile(profile_id)?;
        ensure!(
            &digest(p.mods.as_os_str().as_encoded_bytes()) == folder_hash,
            "Mod folder changed during recovery / 目标 Mod 目录已改变，暂停恢复"
        );
        let file = Path::new(name).join(tail.iter().collect::<PathBuf>());
        return checked_config(&p, &file);
    }
    // Only data owned by the app may be addressed by a recovered transaction.
    let allowed = match parts.as_slice() {
        [".nmodm", "custom-me3.json" | "nightreign-mirrors.json"] => true,
        [
            ".nmodm",
            "nightreign-originals",
            hash,
            "config.toml.bak"
            | "current.me3.bak"
            | "mods-state.json.bak"
            | "external_mods.json.bak",
        ] => hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        [
            "games.json"
            | "nmodm-config.json"
            | "manager-preferences.json"
            | "backup-config.json"
            | "easytier-rooms.json"
            | "easytier-config.json"
            | "launch-params.json",
        ] => true,
        ["OnlineFix", "gconfig.ini"]
        | ["me3p", "config.toml" | "mods-state.json"]
        | ["me3p", "start", "launch_params.json"]
        | ["Mods", "current.me3" | "external_mods.json"] => true,
        ["Mods", "list", name] => {
            name.to_lowercase().ends_with(".me3")
                || name.ends_with(".json")
                || name.ends_with(".toml")
        }
        ["presets", name] => name.ends_with(".json"),
        ["Games", id, tail @ ..] if valid_game_id(id) => match tail {
            ["profiles", "index.json"] => true,
            ["profiles", name] => name
                .strip_suffix(".me3")
                .or_else(|| name.strip_suffix(".me3.bak"))
                .is_some_and(|s| uid(s).is_ok()),
            ["presets", name] => name.ends_with(".json"),
            [dir, "external_mods.json"] => !dir.starts_with('.'),
            [name] => {
                name.ends_with(".me3")
                    || matches!(
                        *name,
                        "mods-state.json"
                            | "launch-options.json"
                            | "launch-mode.json"
                            | "engine-options.json"
                            | "runtime-options.toml"
                    )
            }
            _ => false,
        },
        _ => false,
    };
    ensure!(allowed, "Unexpected journal path / 事务文件路径无效");
    let p = root.join(rel);
    safe(&p)?;
    Ok(p)
}
pub fn valid_game_id(id: &str) -> bool {
    matches!(
        id,
        "nightreign" | "elden-ring" | "ds3" | "sekiro" | "armoredcore6"
    ) || id.strip_prefix("custom-").is_some_and(|v| uid(v).is_ok())
}
fn checked_config(p: &crate::games::Profile, rel: &Path) -> Result<PathBuf> {
    let s = rel.to_str().context("Invalid config path")?;
    let rel = relative(s)?;
    ensure!(
        rel.components().count() >= 2
            && !rel
                .components()
                .any(|part| part.as_os_str().to_string_lossy().starts_with('.')),
        "Hidden files are protected"
    );
    let name = rel
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_ascii_lowercase();
    if p.night() && rel.parent() == Some(Path::new("list")) && name.ends_with(".me3") {
        if !same(&p.mods, &p.default_mods) {
            crate::profiles::check_folder(p, &p.mods)?
        }
        let file = p.mods.join(rel);
        safe(&file)?;
        return Ok(file);
    }
    let name = name.strip_suffix(".nmodm.bak").unwrap_or(&name);
    ensure!(
        !matches!(name, "nmodm.json" | "external_mods.json")
            && matches!(
                name.rsplit_once('.'),
                Some((_, "ini" | "cfg" | "conf" | "json" | "toml"))
            ),
        "Invalid Mod config"
    );
    if !same(&p.mods, &p.default_mods) {
        crate::profiles::check_folder(p, &p.mods)?
    }
    let file = p.mods.join(rel);
    safe(&file)?;
    Ok(file)
}
fn existing(p: &Path) -> Result<Option<Vec<u8>>> {
    if exists(p)? {
        Ok(Some(bytes(p, MAX_TEXT)?))
    } else {
        Ok(None)
    }
}
pub(crate) fn file_revision(path: &Path) -> Result<Option<String>> {
    Ok(existing(path)?.map(digest))
}
/// A profile may use '/' inside a Windows absolute path. Compare components
/// so repeated/trailing separators and interior '.' do not create aliases.
pub(crate) fn path_key(file: &Path) -> String {
    file.components()
        .collect::<PathBuf>()
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase()
}

/// Flush the replacement first and check the expected state again immediately
/// before publishing, including on rollback. A create may never replace a file.
fn replace_record(file: &Path, expected: &Option<String>, next: Option<&[u8]>) -> Result<()> {
    let tmp = next.map(|data| staged_write(file, data)).transpose()?;
    ensure!(
        file_revision(file)? == *expected,
        "File changed while saving / 文件已被其他程序修改 {}",
        file.display()
    );
    match (tmp, expected) {
        (Some(t), None) => {
            t.persist_noclobber(tempfile_path(file)?)
                .map_err(|e| e.error)?;
        }
        (Some(t), Some(_)) => {
            t.persist(tempfile_path(file)?).map_err(|e| e.error)?;
        }
        (None, Some(_)) => remove(file)?,
        (None, None) => {}
    }
    Ok(())
}
/// Resolve titles from the same relative records validated by destination().
/// Manager-only preferences can be edited while a game is running.
fn guard_records(root: &Path, records: &[Entry], recovery: bool) -> Result<()> {
    let mut titles = HashSet::new();
    for record in records {
        let parts = record.file.split(['/', '\\']).collect::<Vec<_>>();
        let title = match parts.as_slice() {
            ["@mods", id, ..] if valid_game_id(id) => *id,
            ["Games", id, tail @ ..]
                if valid_game_id(id)
                    && (recovery
                        || matches!(tail,
                            [file] if file.ends_with(".me3") || *file == "mods-state.json"
                        )
                        || matches!(tail, ["profiles", file] if file.ends_with(".me3"))
                        || matches!(tail, [_, "external_mods.json"])) =>
            {
                *id
            }
            // This one legacy mirror only stores switches for the next launch.
            // Recovery still checks every title and a mixed transaction still
            // checks all other records (including me3p/config.toml).
            ["me3p", "start", "launch_params.json"] if !recovery => continue,
            ["Mods" | "me3p", ..] | ["OnlineFix", "gconfig.ini"] => "nightreign",
            ["presets", ..] if recovery => "nightreign",
            _ => continue,
        };
        titles.insert(title);
    }
    for title in titles {
        crate::game_process::ensure_id_stopped(root, title)?;
    }
    Ok(())
}

fn restore(root: &Path, stage: &Path, records: &[Entry], recovering: bool) -> Result<()> {
    let mut work = vec![];
    let mut paths = HashSet::new();
    let mut total = 0usize;
    // Preflight *all* destinations and backups before undoing the first write.
    for (i, rec) in records.iter().enumerate() {
        let file = destination(root, &rec.file)?;
        ensure!(
            paths.insert(path_key(&file)),
            "Duplicate transaction target / 事务目标重复"
        );
        let current = existing(&file)?.as_ref().map(digest);
        ensure!(
            current == rec.before || current == rec.after,
            "New external changes detected, recovery paused / 发现外部修改，已暂停恢复 {}",
            file.display()
        );
        let prior = if let Some(hash) = &rec.before {
            let data = bytes(&stage.join(i.to_string()), MAX_TEXT)?;
            total += data.len();
            ensure!(
                total <= MAX_TRANSACTION_BYTES,
                "Recovery exceeds size limit / 恢复数据超过限制"
            );
            ensure!(
                digest(&data) == *hash,
                "Damaged rollback file / 备份校验失败"
            );
            Some(data)
        } else {
            None
        };
        if current != rec.before {
            work.push((file, rec, prior));
        }
    }
    // Never interrupt a rollback of writes already made by this process.
    if recovering {
        guard_records(root, records, true)?;
    }
    for (file, rec, data) in work.into_iter().rev() {
        ensure!(
            destination(root, &rec.file)? == file,
            "Profile target changed during recovery"
        );
        replace_record(&file, &rec.after, data.as_deref())?;
        crash_point("restoring");
    }
    Ok(())
}
fn stage_files(stage: &Path, records: &[Entry]) -> Result<Vec<PathBuf>> {
    let mut files = vec![];
    for entry in fs::read_dir(stage)? {
        let e = entry?;
        let n = e
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("Invalid transaction filename"))?;
        // NamedTempFile may leave an unfinished same-directory temp after a
        // forced process exit. Accept its exact shape, not arbitrary .tmp* files.
        let temporary = n
            .strip_prefix(".tmp")
            .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_alphanumeric()));
        let backup = n.parse::<usize>().is_ok_and(|index| {
            n == index.to_string() && records.get(index).is_some_and(|r| r.before.is_some())
        });
        ensure!(
            files.len() < MAX_EDITS + 4
                && (n == "journal.json" || n == "complete" || backup || temporary),
            "Unexpected file in metadata transaction / 事务目录包含未知文件"
        );
        let m = fs::symlink_metadata(e.path())?;
        ensure!(!is_link(&m) && m.is_file(), "Unsafe transaction directory");
        files.push(e.path());
    }
    Ok(files)
}
fn clean_stage(stage: &Path, records: &[Entry]) -> Result<()> {
    let entries = stage_files(stage, records)?;
    // Removing the journal first makes interrupted cleanup unambiguous. Never
    // replay a partially cleaned transaction or recursively delete a directory.
    let journal = stage.join("journal.json");
    remove(&journal)?;
    for file in entries {
        if file != journal {
            remove(&file)?
        }
    }
    fs::remove_dir(stage)?;
    Ok(())
}
pub fn recover(root: &Path) -> Result<usize> {
    let tx = root.join(".nmodm/transactions");
    if !exists(&tx)? {
        return Ok(0);
    }
    let mut n = 0;
    for entry in fs::read_dir(&tx)? {
        let item = entry?;
        let name = item.file_name();
        let id = uid(name.to_str().context("Invalid transaction")?)?;
        let stage = item.path();
        safe(&stage)?;
        ensure!(item.file_type()?.is_dir(), "Invalid transaction directory");
        let journal = stage.join("journal.json");
        if !exists(&journal)? {
            // Either termination before the journal was published, interrupted
            // cleanup or a missing journal. Never discard unattested backups.
            if fs::read_dir(&stage)?.next().transpose()?.is_none() {
                fs::remove_dir(&stage)?;
            } else {
                let hold = root.join(".nmodm/recovery-hold");
                dir(&hold)?;
                let retained = hold.join(id);
                ensure!(!exists(&retained)?, "Recovery folder already exists");
                fs::rename(&stage, retained)?;
            }
            continue;
        }
        let (records, marker) = read_journal(&stage, id)
            .with_context(|| format!("Recovery paused / 已暂停恢复 {}", stage.display()))?;
        stage_files(&stage, &records)?;
        let done = stage.join("complete");
        if exists(&done)? {
            ensure!(
                bytes(&done, marker.len() as u64)? == marker,
                "Invalid commit marker, originals retained / 完成记录损坏，保留全部备份 {}",
                stage.display()
            );
        } else {
            restore(root, &stage, &records, true)?;
            n += 1;
        }
        clean_stage(&stage, &records)?;
    }
    Ok(n)
}
fn crash_point(_phase: &str) {
    #[cfg(test)]
    if std::env::var("NMODM_TEST_ABORT").as_deref() == Ok(_phase) {
        std::process::exit(73)
    }
}
pub fn commit(root: &Path, edits: Vec<Edit>) -> Result<()> {
    commit_inner(root, None, edits, &[])
}
/// Bind a user-reviewed profile or index to the exact bytes captured in the
/// rollback records. In particular, an external edit between the last UI
/// revision check and transaction preparation must never become our baseline.
pub(crate) fn commit_checked(
    root: &Path,
    edits: Vec<Edit>,
    expected: &[(&Path, Option<String>)],
) -> Result<()> {
    commit_inner(root, None, edits, expected)
}
#[cfg(test)]
pub fn commit_binding(p: &crate::games::Profile, edits: Vec<Edit>) -> Result<()> {
    commit_binding_checked(p, edits, &[])
}
pub(crate) fn commit_binding_checked(
    p: &crate::games::Profile,
    edits: Vec<Edit>,
    expected: &[(&Path, Option<String>)],
) -> Result<()> {
    ensure!(
        p.managed()
            && p.index()?["activeId"] == p.id
            && same(&p.game.profile(&p.id)?.mods, &p.mods),
        "Stale profile"
    );
    commit_inner(&p.root, Some(p), edits, expected)
}
fn commit_inner(
    root: &Path,
    profile: Option<&crate::games::Profile>,
    edits: Vec<Edit>,
    expected: &[(&Path, Option<String>)],
) -> Result<()> {
    ensure!(
        !edits.is_empty() && edits.len() <= MAX_EDITS,
        "Invalid transaction size"
    );
    // Do not stack a second transaction on a failed rollback. If recovery
    // changed any files the caller has to re-read its input before retrying.
    ensure!(
        recover(root)? == 0,
        "A previous save was recovered, reload before saving / 上次保存已回滚，请刷新后再保存"
    );
    let mut records = vec![];
    let mut paths = HashSet::new();
    let mut originals = vec![];
    let mut size = 0;
    for (file, data) in &edits {
        let rel = if let Some(p) = profile
            && let Ok(config) = file.strip_prefix(&p.mods)
        {
            ensure!(
                checked_config(p, config)? == *file,
                "Invalid Mod config path"
            );
            format!(
                "@mods/{}/{}/{}/{}",
                p.game.id,
                p.id,
                digest(p.mods.as_os_str().as_encoded_bytes()),
                config.display()
            )
        } else {
            file.strip_prefix(root)?
                .to_str()
                .context("Invalid transaction path")?
                .to_string()
        };
        ensure!(
            destination(root, &rel)? == *file && paths.insert(path_key(file)),
            "Duplicate or invalid transaction path"
        );
        let old = existing(file)?;
        if old.is_some() {
            ensure!(
                !fs::metadata(file)?.permissions().readonly(),
                "Read-only file / 文件只读，未写入 {}",
                file.display()
            );
        }
        if let Some(d) = data {
            ensure!(d.len() as u64 <= MAX_TEXT, "File too large")
        }
        size += old.as_ref().map_or(0, Vec::len) + data.as_ref().map_or(0, Vec::len);
        ensure!(size <= MAX_TRANSACTION_BYTES, "Transaction is too large");
        records.push(Entry {
            file: rel,
            before: old.as_ref().map(digest),
            after: data.as_ref().map(digest),
        });
        originals.push(old);
    }
    for (file, before) in expected {
        let i = edits
            .iter()
            .position(|(p, _)| p == file)
            .context("Missing checked transaction target")?;
        ensure!(
            &records[i].before == before,
            "Profile changed, reload before saving / 方案已被其他程序修改，请先刷新"
        );
    }
    let journal = Journal::new(Uuid::new_v4().to_string(), records)?;
    let tx = root.join(".nmodm/transactions");
    dir(&tx)?;
    let stage = tx.join(&journal.stage);
    fs::create_dir(&stage)?;
    safe(&stage)?;
    for (i, old) in originals.iter().enumerate() {
        if let Some(b) = old {
            atomic(&stage.join(i.to_string()), b)?
        }
    }
    write(
        &stage.join("journal.json"),
        &serde_json::to_value(&journal)?,
    )?;
    crash_point("prepared");
    // Backups may take time. Check after preparation, immediately before
    // writing the first destination. No rollback is needed on refusal.
    if let Err(error) = guard_records(root, &journal.records, false) {
        clean_stage(&stage, &journal.records)?;
        return Err(error);
    }
    let result: Result<()> = (|| {
        #[cfg(test)]
        let mut step = 0;
        for ((file, data), rec) in edits.iter().zip(&journal.records) {
            ensure!(
                destination(root, &rec.file)? == *file,
                "Profile target changed while saving"
            );
            replace_record(file, &rec.before, data.as_deref())?;
            crash_point("committing");
            #[cfg(test)]
            {
                step += 1;
                crash_point(&format!("committing-{step}"));
            }
        }
        for (file, rec) in edits.iter().map(|e| &e.0).zip(&journal.records) {
            ensure!(
                existing(file)?.as_ref().map(digest) == rec.after,
                "Concurrent edit / 文件在保存时已被修改"
            );
        }
        replace_record(&stage.join("complete"), &None, Some(&journal.marker()))?;
        crash_point("complete");
        Ok(())
    })();
    if let Err(e) = result {
        restore(root, &stage, &journal.records, false)
            .with_context(|| format!("Recovery paused / 已暂停恢复 {}", stage.display()))?;
        clean_stage(&stage, &journal.records)?;
        return Err(e);
    }
    // On successful commit, cleanup can safely be retried on the next startup.
    let _ = clean_stage(&stage, &journal.records);
    Ok(())
}

fn check_manifest(manifest: &Value) -> Result<()> {
    let rows = fields(manifest, "files")?;
    ensure!(
        manifest["version"] == 1 && rows.len() <= 8192 && manifest["created"].is_string(),
        "Invalid migration snapshot / 迁移快照清单损坏，已保留原文件"
    );
    let mut seen = HashSet::new();
    for row in rows {
        let rel = relative(strval(&row["path"])?)?;
        ensure!(
            seen.insert(path_key(&rel)) && valid_hash(strval(&row["sha256"])?),
            "Invalid snapshot record / 迁移快照记录无效"
        );
    }
    Ok(())
}

/// Preserve the pre-upgrade settings once, without recursing through user mods or saves.
pub fn snapshot(root: &Path) -> Result<()> {
    let base = root.join(".nmodm/pre-v2");
    let manifest = base.join("manifest.json");
    if exists(&manifest)? {
        // No snapshot files are rewritten or followed from a stored manifest.
        // Full byte verification happens when creating the snapshot.
        return check_manifest(&read(&manifest)?);
    }
    let mut candidates = vec![];
    for name in [
        "games.json",
        "nmodm-config.json",
        "OnlineFix/gconfig.ini",
        "me3p/config.toml",
        "me3p/mods-state.json",
        "Mods/current.me3",
        "Mods/external_mods.json",
        "manager-preferences.json",
        "backup-config.json",
        "easytier-rooms.json",
        "easytier-config.json",
        "launch-params.json",
        "CDBAK/backup_config.json",
        "ESR/easytier_config.json",
    ] {
        let path = root.join(name);
        if exists(&path)? {
            candidates.push(path)
        }
    }
    let games = root.join("Games");
    if exists(&games)? {
        for e in fs::read_dir(games)? {
            let e = e?;
            if !valid_game_id(&e.file_name().to_string_lossy()) {
                continue;
            }
            let path = e.path();
            safe(&path)?;
            for child in ["", "profiles", "presets", "Mods"] {
                let p = path.join(child);
                if !exists(&p)? {
                    continue;
                }
                for f in fs::read_dir(&p)? {
                    let f = f?;
                    if !f.file_type()?.is_file() {
                        continue;
                    }
                    let name = f.file_name().to_string_lossy().to_string();
                    if child == "Mods" && name != "external_mods.json" {
                        continue;
                    }
                    let lower = name.to_ascii_lowercase();
                    if lower.ends_with(".json")
                        || lower.ends_with(".me3")
                        || lower.ends_with(".toml")
                    {
                        ensure!(candidates.len() < 8192, "Too many files to snapshot");
                        candidates.push(f.path())
                    }
                }
            }
        }
    }
    for presets in [
        root.join("Mods/list"),
        root.join("presets"),
        root.join("me3p/start"),
    ] {
        if exists(&presets)? {
            for f in fs::read_dir(presets)? {
                let f = f?;
                if f.file_type()?.is_file()
                    && f.path().extension().is_some_and(|ext| {
                        ["me3", "json", "toml"]
                            .iter()
                            .any(|e| ext.eq_ignore_ascii_case(e))
                    })
                {
                    ensure!(candidates.len() < 8192, "Too many files to snapshot");
                    candidates.push(f.path())
                }
            }
        }
    }
    let mut entries = Vec::new();
    let mut size = 0;
    ensure!(candidates.len() <= 8192, "Too many files to snapshot");
    for path in candidates {
        let data = bytes(&path, MAX_TEXT)?;
        size += data.len();
        ensure!(
            size <= 256 * 1024 * 1024,
            "Old configuration snapshot too large"
        );
        let rel = path.strip_prefix(root)?;
        let target = base.join(rel);
        if !exists(&target)? {
            replace_record(&target, &None, Some(&data))?
        }
        ensure!(
            bytes(&target, MAX_TEXT)? == data,
            "An unfinished upgrade snapshot differs from the old data / 未完成的迁移快照与原数据不同"
        );
        entries.push(json!({"path":rel,"sha256":digest(data)}));
    }
    let metadata = json!({"version":1,"created":now(),"files":entries});
    check_manifest(&metadata)?;
    replace_record(&manifest, &None, Some(&encode(&metadata)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::games::{self, Game, Profile};
    use std::{env, process::Command};
    use tempfile::{TempDir, tempdir};

    const CHILD: &str = "NMODM_TEST_STORAGE_CHILD";
    const TOKEN: &str = "NMODM_TEST_STORAGE_TOKEN";
    const ID: &str = "e5aed1c8-7847-4930-bf97-a2135e733cfb";
    const CONFIG: &str = "春庭/setting.ini";
    const BACKUP: &str = "春庭/setting.ini.nmodm.bak";
    const OLD: &[u8] = b"\xef\xbb\xbfsetting=old\r\n";
    const NEXT: &[u8] = b"setting=new\n";

    #[cfg(windows)]
    #[test]
    fn long_mod_paths_keep_atomic_replacements_and_no_clobber_checks() -> Result<()> {
        let temp = tempdir()?;
        let dir = temp.path().join("n".repeat(120)).join("模".repeat(120));
        let file = dir.join("settings.ini");
        assert!(file.to_string_lossy().encode_utf16().count() > 260);
        replace_record(&file, &None, Some(OLD))?;
        assert!(replace_record(&file, &None, Some(NEXT)).is_err());
        assert_eq!(fs::read(&file)?, OLD);
        replace_record(&file, &Some(digest(OLD)), Some(NEXT))?;
        assert_eq!(fs::read(&file)?, NEXT);
        atomic(&file, OLD)?;
        assert_eq!(fs::read(&file)?, OLD);
        assert_eq!(fs::read_dir(&dir)?.count(), 1);
        Ok(())
    }

    fn profile(fixture: &Path) -> Result<Profile> {
        let root = fixture.join("portable");
        Game::new(&root, &games::registry(&root)?, "elden-ring")?.profile(ID)
    }
    fn fixture() -> Result<(TempDir, Profile)> {
        let temp = tempfile::Builder::new()
            .prefix("nmodm-storage-")
            .tempdir()?;
        let workspace = temp.path().join("portable/Games/elden-ring");
        let mods = temp.path().join("selected-mods");
        atomic(&temp.path().join("owner"), Uuid::new_v4().to_string())?;
        write(
            &workspace.join("profiles/index.json"),
            &json!({
                "gameId":"elden-ring","version":1,"activeId":ID,
                "profiles":[{"id":ID,"name":"测试","modsPath":mods}]
            }),
        )?;
        let p = profile(temp.path())?;
        atomic(&p.path, b"old-profile")?;
        atomic(&p.path.with_extension("me3.bak"), b"previous-backup")?;
        atomic(&p.mods.join(CONFIG), OLD)?;
        Ok((temp, p))
    }
    fn changes(p: &Profile) -> Vec<Edit> {
        vec![
            content(p.mods.join(BACKUP), OLD),
            content(p.mods.join(CONFIG), NEXT),
            content(p.path.with_extension("me3.bak"), b"old-profile"),
            content(p.path.clone(), b"new-profile"),
        ]
    }
    fn verify(p: &Profile, published: bool) -> Result<()> {
        assert_eq!(
            bytes(&p.mods.join(CONFIG), 256)?,
            if published { NEXT } else { OLD }
        );
        assert_eq!(
            existing(&p.mods.join(BACKUP))?,
            published.then(|| OLD.to_vec())
        );
        assert_eq!(
            text(&p.path)?,
            if published {
                "new-profile"
            } else {
                "old-profile"
            }
        );
        assert_eq!(
            text(&p.path.with_extension("me3.bak"))?,
            if published {
                "old-profile"
            } else {
                "previous-backup"
            }
        );
        Ok(())
    }
    #[test]
    fn game_guard_leaves_prepared_profile_and_binding_untouched() -> Result<()> {
        let (_tmp, p) = fixture()?;
        crate::game_process::queue_snapshot(Some(&p.root.join("eldenring.exe")));
        let err = commit_binding(&p, changes(&p)).unwrap_err();
        assert!(err.to_string().contains("Exit the game"), "{err:#}");
        verify(&p, false)?;
        assert_eq!(recover(&p.root)?, 0);
        Ok(())
    }

    fn interrupt(temp: &TempDir, phase: &str) -> Result<()> {
        let output = Command::new(env::current_exe()?)
            .args(["--exact", "storage::tests::binding_restart_is_atomic"])
            .env(CHILD, temp.path())
            .env(TOKEN, text(&temp.path().join("owner"))?)
            .env("NMODM_TEST_ABORT", phase)
            .output()?;
        ensure!(
            output.status.code() == Some(73),
            "Child did not reach {phase}: {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }
    fn stage(p: &Profile) -> Result<PathBuf> {
        let dirs =
            fs::read_dir(p.root.join(".nmodm/transactions"))?.collect::<io::Result<Vec<_>>>()?;
        assert_eq!(dirs.len(), 1);
        Ok(dirs[0].path())
    }

    #[test]
    fn binding_restart_is_atomic() -> Result<()> {
        if let Some(root) = env::var_os(CHILD) {
            let fixture = PathBuf::from(root);
            safe(&fixture)?;
            ensure!(
                fixture.parent().context("No parent")?.canonicalize()?
                    == env::temp_dir().canonicalize()?
                    && fixture
                        .file_name()
                        .and_then(|v| v.to_str())
                        .is_some_and(|v| v.starts_with("nmodm-storage-"))
                    && uid(&env::var(TOKEN)?)? == text(&fixture.join("owner"))?,
                "Not a test root"
            );
            let p = profile(&fixture)?;
            ensure!(
                p.mods == fixture.join("selected-mods"),
                "Invalid fixture Mod path"
            );
            if env::var("NMODM_TEST_ABORT")? == "restoring" {
                recover(&p.root)?;
            } else {
                commit_binding(&p, changes(&p))?;
            }
            bail!("Expected an interrupted transaction");
        }
        for phase in [
            "prepared",
            "committing-1",
            "committing-2",
            "committing-3",
            "committing-4",
            "restoring",
            "complete",
        ] {
            let (temp, p) = fixture()?;
            if phase == "restoring" {
                interrupt(&temp, "committing-4")?;
            }
            interrupt(&temp, phase)?;
            let done = phase == "complete";
            assert_eq!(recover(&p.root)?, usize::from(!done), "{phase}");
            verify(&p, done)?;
            assert_eq!(recover(&p.root)?, 0);
        }
        Ok(())
    }

    #[test]
    fn damaged_journal_and_complete_marker_never_discard_the_backup() -> Result<()> {
        let (temp, p) = fixture()?;
        interrupt(&temp, "committing-4")?;
        let dir = stage(&p)?;
        let marker = dir.join("complete");
        for invalid in [
            b"".as_slice(),
            b"ok",
            b"partial",
            format!("ok:{}", "0".repeat(64)).as_bytes(),
            &[0; 128],
        ] {
            atomic(&marker, invalid)?;
            assert!(recover(&p.root).is_err());
            verify(&p, true)?;
            assert_eq!(bytes(&dir.join("1"), 256)?, OLD);
        }
        remove(&marker)?;
        let journal = dir.join("journal.json");
        let original = read(&journal)?;
        let mut damaged = original.clone();
        damaged["records"][1]["before"] = Value::Null;
        write(&journal, &damaged)?;
        assert!(recover(&p.root).is_err());
        write(&journal, &original)?;
        atomic(&dir.join("1"), b"damaged")?;
        assert!(recover(&p.root).is_err());
        verify(&p, true)?;
        atomic(&dir.join("1"), OLD)?;
        let extra = dir.join(".tmp-personal-notes");
        atomic(&extra, b"keep")?;
        assert!(recover(&p.root).is_err());
        assert_eq!(text(&extra)?, "keep");
        verify(&p, true)?;
        remove(&extra)?;
        assert_eq!(recover(&p.root)?, 1);
        verify(&p, false)
    }

    #[test]
    fn changed_binding_folder_or_manual_edits_pause_recovery() -> Result<()> {
        let (temp, p) = fixture()?;
        interrupt(&temp, "committing-4")?;
        crate::game_process::queue_snapshot(Some(&p.root.join("eldenring.exe")));
        assert!(
            recover(&p.root)
                .unwrap_err()
                .to_string()
                .contains("Exit the game")
        );
        verify(&p, true)?;
        let original = p.index()?;
        let mut changed = original.clone();
        let other = temp.path().join("other-mods");
        atomic(&other.join(CONFIG), NEXT)?;
        changed["profiles"][0]["modsPath"] = json!(other);
        write(&p.index_file(), &changed)?;
        assert!(recover(&p.root).is_err());
        verify(&p, true)?;
        assert_eq!(bytes(&other.join(CONFIG), 256)?, NEXT);
        write(&p.index_file(), &original)?;
        atomic(&p.mods.join(CONFIG), b"manual")?;
        assert!(recover(&p.root).is_err());
        assert!(commit(&p.root, vec![content(p.root.join("games.json"), b"stale")]).is_err());
        assert!(!p.root.join("games.json").exists());
        assert_eq!(text(&p.mods.join(CONFIG))?, "manual");
        assert_eq!(text(&p.path)?, "new-profile");
        atomic(&p.mods.join(CONFIG), NEXT)?;
        assert_eq!(recover(&p.root)?, 1);
        verify(&p, false)
    }

    #[test]
    fn legacy_journals_reject_redirects_missing_fields_and_aliases() -> Result<()> {
        let temp = tempdir()?;
        let root = temp.path();
        let dir = root
            .join(".nmodm/transactions")
            .join(Uuid::new_v4().to_string());
        let journal = dir.join("journal.json");
        let file = root.join("Games/ds3/profiles/index.json");
        atomic(&file, NEXT)?;
        atomic(&dir.join("0"), OLD)?;
        let good = json!({"file":"Games/ds3/profiles/index.json","before":digest(OLD),"after":digest(NEXT)});
        for bad in [
            json!({"file":"Games/ds3/profiles/index.json","after":digest(NEXT)}),
            json!({"file":"../games.json","after":digest(NEXT),"before":digest(OLD)}),
            json!({"file":"Games/ds3/profiles/index.json","after":digest(NEXT),"before":"bad"}),
            json!({"file":"Games/ds3/profiles/index.json","after":digest(NEXT),"before":digest(OLD),"extra":true}),
        ] {
            write(&journal, &json!([bad]))?;
            assert!(recover(root).is_err());
            assert_eq!(bytes(&file, 256)?, NEXT);
        }
        let mut alias = good.clone();
        alias["file"] = json!("Games\\ds3\\profiles\\index.json");
        atomic(&dir.join("1"), OLD)?;
        write(&journal, &json!([good, alias]))?;
        assert!(recover(root).is_err());
        assert_eq!(bytes(&file, 256)?, NEXT);
        remove(&dir.join("1"))?;
        write(&journal, &json!([good]))?;
        assert_eq!(recover(root)?, 1);
        assert_eq!(bytes(&file, 256)?, OLD);
        atomic(&file, NEXT)?;
        atomic(&dir.join("0"), OLD)?;
        write(&journal, &json!([good]))?;
        atomic(&dir.join("complete"), b"ok")?;
        assert_eq!(recover(root)?, 0);
        assert_eq!(bytes(&file, 256)?, NEXT);
        Ok(())
    }

    #[test]
    fn orphan_data_is_retained_and_only_exact_pin_is_writable() -> Result<()> {
        let temp = tempdir()?;
        let root = temp.path();
        let id = Uuid::new_v4().to_string();
        atomic(&root.join(".nmodm/transactions").join(&id).join("0"), OLD)?;
        assert_eq!(recover(root)?, 0);
        assert_eq!(
            bytes(&root.join(".nmodm/recovery-hold").join(id).join("0"), 256)?,
            OLD
        );
        let pin = root.join(".nmodm/custom-me3.json");
        let prefs = root.join("manager-preferences.json");
        commit(
            root,
            vec![
                change(pin.clone(), &json!({"test":1}))?,
                change(prefs.clone(), &json!({"source":"custom"}))?,
            ],
        )?;
        for bad in [
            ".nmodm/other.json",
            ".nmodm/pre-v2/manifest.json",
            ".nmodm/Custom-me3.json",
            ".nmodm/custom-me3.json:stream",
        ] {
            assert!(
                commit(
                    root,
                    vec![
                        content(prefs.clone(), b"stale"),
                        content(root.join(bad), b"invalid")
                    ]
                )
                .is_err()
            );
        }
        assert_eq!(read(&pin)?["test"], 1);
        assert_eq!(read(&prefs)?["source"], "custom");
        Ok(())
    }

    #[test]
    fn partial_snapshot_is_never_overwritten() -> Result<()> {
        let temp = tempdir()?;
        let root = temp.path();
        let backup = root.join(".nmodm/pre-v2");
        let legacy = "Mods/list/中文.ME3";
        atomic(&root.join(legacy), OLD)?;
        atomic(&backup.join(legacy), NEXT)?;
        assert!(snapshot(root).is_err());
        assert!(!backup.join("manifest.json").exists());
        assert_eq!(bytes(&backup.join(legacy), 256)?, NEXT);
        assert_eq!(bytes(&root.join(legacy), 256)?, OLD);
        atomic(&backup.join(legacy), OLD)?;
        snapshot(root)?;
        let file = backup.join("manifest.json");
        let mut invalid = read(&file)?;
        assert_eq!(fields(&invalid, "files")?.len(), 1);
        invalid["files"][0]["path"] = json!("../games.json");
        write(&file, &invalid)?;
        assert!(snapshot(root).is_err());
        assert_eq!(read(&file)?, invalid);
        assert_eq!(bytes(&backup.join(legacy), 256)?, OLD);
        Ok(())
    }
}
