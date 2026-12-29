//! All paths used for mutation are reconstructed from safe components. Reject junctions
//! on every existing ancestor before descending into the next one, including on read.
use crate::Request;
use anyhow::{bail, ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub(crate) const MIB: u64 = 1 << 20;
pub(crate) const MAX_TEXT: u64 = 2 * MIB;
pub(crate) const MAX_FILES: usize = 60_000;
/// The Mod directory is depth zero. Archive paths also count the file name.
pub const MAX_MOD_DEPTH: usize = 32;
pub const MAX_MOD_DIRS: usize = 60_000;
pub const MAX_MOD_ROWS: usize = 20_000;

pub(crate) fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(crate) fn modified(meta: &Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|t| t.as_millis() as u64)
        .unwrap_or(0)
}
pub(crate) fn nanos(meta: &Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|t| t.as_nanos())
        .unwrap_or(0)
}
pub(crate) fn uuid(s: &str) -> bool {
    Uuid::try_parse(s).is_ok_and(|x| x.to_string() == s)
}
pub(crate) fn leaf(s: &str) -> Result<()> {
    let lower = s.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap_or("").trim_end();
    let numbered = stem
        .strip_prefix("com")
        .or_else(|| stem.strip_prefix("lpt"))
        .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n));
    ensure!(
        !s.is_empty()
            && !s.ends_with([' ', '.'])
            && !s.starts_with(' ')
            && s.encode_utf16().count() <= 255
            && !s.chars().any(|c| c.is_control()
                || "<>:\"/\\|?*\u{fffd}".contains(c)
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
            && !numbered
            && !matches!(
                stem,
                "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$"
            ),
        "Invalid or reserved path / 无效或保留的文件名"
    );
    Ok(())
}
pub(crate) fn mod_name(s: &str) -> Result<&str> {
    leaf(s)?;
    let lower = s.to_ascii_lowercase();
    let k = lower.split('.').next().unwrap_or("");
    ensure!(
        !s.starts_with('.')
            && s.encode_utf16().count() <= 140
            && !matches!(
                k,
                "__pycache__"
                    | "__proto__"
                    | "prototype"
                    | "constructor"
                    | "list"
                    | "external_mods"
                    | "current"
                    | "nmodm"
            ),
        "Invalid Mod name / Mod 名称不可用"
    );
    Ok(s)
}
/// Keep legacy names readable for rollback, but never create an installation
/// that inventory discovery intentionally hides.
pub(crate) fn deployment_name(s: &str) -> Result<&str> {
    ensure!(
        !s.eq_ignore_ascii_case("__macosx"),
        "Hidden Mod name / 该目录名会被隐藏"
    );
    mod_name(s)
}

pub(crate) fn relative(s: &str) -> Result<String> {
    let name = s.replace('\\', "/");
    let parts = name.split('/');
    ensure!(
        name.encode_utf16().count() <= 1024 && parts.clone().count() <= MAX_MOD_DEPTH,
        "Path is too deep / 路径过长"
    );
    for part in parts {
        leaf(part)?;
    }
    Ok(name)
}
pub(crate) fn key(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/").to_lowercase()
}
pub(crate) fn inside(root: &Path, path: &Path) -> bool {
    let parent = key(root);
    let child = key(path);
    child == parent || child.starts_with(&(parent + "/"))
}
pub(crate) fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}
fn local_root(p: &Path) -> Result<()> {
    ensure!(
        p.is_absolute(),
        "Select an absolute local path / 请选择本机绝对路径"
    );
    #[cfg(windows)]
    {
        use std::path::Prefix;
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let Some(Component::Prefix(pre)) = p.components().next() else {
            bail!("Expected local drive")
        };
        let Prefix::Disk(letter) = pre.kind() else {
            bail!("Network/device paths are blocked / 不支持网络及设备路径")
        };
        let root = [u16::from(letter), 58, 92, 0];
        // SAFETY: root holds an ASCII drive letter, colon, slash and a NUL terminator.
        let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
        ensure!(
            matches!(kind, 2 | 3 | 5 | 6),
            "Use a local drive / 仅允许本机磁盘"
        );
    }
    #[cfg(not(windows))]
    ensure!(
        !p.to_string_lossy().starts_with("//"),
        "Network paths are blocked"
    );
    for c in p.components() {
        match c {
            Component::Normal(v) => leaf(v.to_str().context("Path must be UTF-8")?)?,
            Component::ParentDir | Component::CurDir => {
                bail!("Relative path rejected / 禁止路径回退")
            }
            _ => {}
        }
    }
    Ok(())
}

pub(crate) fn stat_local(p: &Path) -> Result<Option<Metadata>> {
    local_root(p)?;
    let mut result = None;
    for parent in p.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if parent.as_os_str().is_empty() {
            continue;
        }
        let Some(m) = stat_child(parent)? else {
            return Ok(None);
        };
        ensure!(parent == p || m.is_dir(), "Expected folder / 需要目录");
        result = Some(m);
    }
    Ok(result)
}
/// Only for direct children of an already checked directory.
pub(crate) fn stat_child(p: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(p) {
        Ok(m) => {
            ensure!(
                !is_link(&m) && (m.is_file() || m.is_dir()),
                "Linked or special paths are blocked / 禁止链接及特殊文件"
            );
            Ok(Some(m))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub(crate) fn ensure_dir(p: &Path) -> Result<()> {
    if let Some(info) = stat_local(p)? {
        ensure!(info.is_dir(), "Expected directory");
        return Ok(());
    }
    let parent = p.parent().context("Missing drive")?;
    ensure_dir(parent)?;
    fs::create_dir(p)?;
    ensure!(
        stat_local(p)?.is_some_and(|m| m.is_dir()),
        "Invalid directory"
    );
    Ok(())
}
pub(crate) fn read_limited(p: &Path, limit: u64) -> Result<Vec<u8>> {
    let m = stat_local(p)?.context("File not found / 找不到文件")?;
    ensure!(m.is_file() && m.len() <= limit, "File too large / 文件过大");
    let mut bytes = Vec::with_capacity(m.len() as usize);
    File::open(p)?.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == m.len(),
        "File changed while reading / 读取时文件发生变化"
    );
    Ok(bytes)
}
pub(crate) fn read_text(p: &Path) -> Result<String> {
    let text = String::from_utf8(read_limited(p, MAX_TEXT)?)
        .context("Only UTF-8 is supported / 仅支持 UTF-8 文件")?;
    ensure!(
        !text.contains(['\0', '\u{fffd}']),
        "Invalid text / 文本格式无效"
    );
    Ok(text)
}
/// Used only after validating the original local path. tempfile publishes
/// with Win32 APIs directly, so both the temporary name and the final name
/// need the extended form when the directory approaches MAX_PATH.
pub fn tempfile_path(path: &Path) -> Result<std::borrow::Cow<'_, Path>> {
    #[cfg(windows)]
    if path.as_os_str().len() >= 240 {
        local_root(path)?;
        let normalized: PathBuf = path.components().collect();
        let raw = normalized.to_str().context("Path must be UTF-8")?;
        return Ok(std::borrow::Cow::Owned(PathBuf::from(format!(
            r"\\?\{}",
            raw.replace('/', "\\")
        ))));
    }
    Ok(std::borrow::Cow::Borrowed(path))
}

pub(crate) fn atomic_write(p: &Path, contents: &[u8], must_be_new: bool) -> Result<()> {
    let parent = p.parent().context("Missing parent")?;
    ensure_dir(parent)?;
    if let Some(m) = stat_local(p)? {
        ensure!(
            m.is_file() && !must_be_new,
            "Destination exists / 目标已存在"
        );
    }
    let target = tempfile_path(p)?;
    let mut tmp = NamedTempFile::new_in(tempfile_path(parent)?)?;
    tmp.write_all(contents)?;
    tmp.as_file().sync_all()?;
    if must_be_new {
        tmp.persist_noclobber(target)?;
    } else {
        tmp.persist(target)?;
    }
    sync_dir(parent)
}
pub(crate) fn sync_dir(p: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        File::open(p)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = p;
    Ok(())
}

pub(crate) fn file_name(p: &Path) -> Result<String> {
    Ok(p.file_name()
        .and_then(|s| s.to_str())
        .context("Missing local file name")?
        .to_string())
}
pub(crate) fn entries(p: &Path, limit: usize) -> Result<Vec<String>> {
    let mut result = Vec::new();
    for e in fs::read_dir(p)? {
        ensure!(result.len() < limit, "Too many entries / 文件或目录过多");
        result.push(file_name(&e?.path())?);
    }
    result.sort_unstable();
    Ok(result)
}

/// An NTFS short-name alias can address a different (even hidden) entry than
/// its spelling suggests. Require a real long-name match for requested paths.
pub(crate) fn actual_name(parent: &Path, requested: &str) -> Result<String> {
    leaf(requested)?;
    if stat_local(&parent.join(requested))?.is_none() {
        return Ok(requested.to_string());
    }
    let key = requested.to_lowercase();
    let mut found = None;
    for e in fs::read_dir(parent)?.take(MAX_FILES + 1) {
        let name = file_name(&e?.path())?;
        if name.to_lowercase() == key {
            ensure!(found.is_none(), "Ambiguous Mod path / Mod 路径不唯一");
            found = Some(name);
        }
    }
    found.context("Path alias refused / 已拒绝使用路径别名")
}

#[derive(Debug)]
pub(crate) struct Layout {
    pub game: String,
    pub domain: String,
    pub workspace: PathBuf,
    pub default_mods: PathBuf,
    pub mods: PathBuf,
    pub backup: PathBuf,
    pub vault: PathBuf,
    pub state: PathBuf,
    pub profile: PathBuf,
}

impl Layout {
    pub fn new(root: &Path, req: &Request) -> Result<Self> {
        let game = &req.game_id;
        let builtin = match game.as_str() {
            "nightreign" => "eldenringnightreign",
            "elden-ring" => "eldenring",
            "sekiro" => "sekiro",
            "ds3" => "darksouls3",
            "armoredcore6" => "armoredcore6firesofrubicon",
            _ if game.strip_prefix("custom-").is_some_and(uuid) => "",
            _ => bail!("Invalid game / 游戏编号无效"),
        };
        ensure!(
            stat_local(root)?.is_some_and(|m| m.is_dir()),
            "Invalid data root"
        );
        let domain = if builtin.is_empty() {
            req.nexus_domain.as_deref().unwrap_or("")
        } else {
            builtin
        };
        ensure!(
            domain.len() <= 64 && domain.bytes().all(|c| c.is_ascii_alphanumeric()),
            "Invalid Nexus domain"
        );
        let workspace = root.join("Games").join(game);
        let night = game == "nightreign";
        let standard = if night {
            root.join("Mods")
        } else {
            workspace.join("Mods")
        };
        let default_mods = req.default_mods_path.as_ref().unwrap_or(&standard).clone();
        if key(&default_mods) != key(&standard) {
            ensure!(
                builtin.is_empty() && default_mods.parent() == Some(&workspace),
                "Unexpected default Mods folder"
            );
            let name = file_name(&default_mods)?.to_ascii_lowercase();
            mod_name(&name)?;
            ensure!(
                !matches!(
                    name.as_str(),
                    "mod-vault"
                        | "mod-backups"
                        | "profiles"
                        | "profile-mods"
                        | "presets"
                        | "logs"
                        | "downloads"
                        | "backups"
                ),
                "Reserved folder"
            );
        }
        let mods = req.mods_path.as_ref().unwrap_or(&default_mods).clone();
        ensure!(
            mods.parent().is_some() && !inside(&mods, root) && !inside(&mods, &workspace),
            "Invalid Mods root / Mod 目录不可用"
        );
        let external = key(&mods) != key(&default_mods);
        if external {
            ensure!(
                stat_local(&mods)?.is_some_and(|m| m.is_dir()),
                "Custom Mod folder unavailable / 自定义 Mod 目录已丢失"
            );
        }
        let assets = if external {
            mods.join(".nmodm")
        } else {
            workspace.clone()
        };
        let backup = assets.join("mod-backups");
        let vault = assets.join("mod-vault");
        let state = if night {
            root.join("me3p")
        } else {
            workspace.clone()
        }
        .join("mods-state.json");
        let profile = if night {
            root.join("me3p/config.toml")
        } else {
            let name = req.profile_file.as_deref().unwrap_or("default.me3");
            leaf(name)?;
            ensure!(
                !name.starts_with('.') && name.to_ascii_lowercase().ends_with(".me3"),
                "Invalid profile filename"
            );
            workspace.join(name)
        };
        for p in [&workspace, &mods, &vault, &backup] {
            if let Some(m) = stat_local(p)? {
                ensure!(m.is_dir(), "Invalid directory / 无效的目录");
            }
        }
        Ok(Self {
            game: game.clone(),
            domain: domain.into(),
            workspace,
            default_mods,
            mods,
            backup,
            vault,
            state,
            profile,
        })
    }
    pub fn lock(&self) -> Result<File> {
        ensure_dir(&self.vault)?;
        let path = self.vault.join("operation.lock");
        if let Some(m) = stat_local(&path)? {
            ensure!(m.is_file(), "Invalid vault lock");
        }
        let lock = OpenOptions::new()
            .write(true)
            .read(true)
            .create(true)
            .truncate(false)
            .open(&path)?;
        lock.try_lock().map_err(|_| {
            anyhow::anyhow!("Another Mod operation is active / 已有操作进行中，请稍后重试")
        })?;
        Ok(lock)
    }
    pub fn backup_dir(&self, id: &str) -> Result<PathBuf> {
        ensure!(uuid(id), "Invalid version ID / 版本编号无效");
        Ok(self.backup.join(id))
    }
    pub fn edit_path(&self, input: &str, folder: bool) -> Result<PathBuf> {
        // The first component is the separately validated installation name.
        // Archive depth and length apply to the path *inside* that directory.
        let rel = input.replace('\\', "/");
        let (root, rest) = rel
            .split_once('/')
            .map_or((rel.as_str(), None), |(a, b)| (a, Some(b)));
        mod_name(root)?;
        if let Some(rest) = rest {
            relative(rest)?;
        }
        ensure!(
            !rel.split('/').any(|p| p.starts_with('.')),
            "Hidden files are protected / 隐藏文件受保护"
        );
        let mut target = self.mods.clone();
        for component in rel.split('/') {
            let actual = actual_name(&target, component)?;
            target.push(actual);
        }
        let meta = stat_local(&target)?.context("Mod file missing / Mod 文件已丢失")?;
        ensure!(
            meta.is_dir() == folder,
            "File type mismatch / 文件类型不匹配"
        );
        Ok(target)
    }
}
