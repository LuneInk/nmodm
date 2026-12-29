//! A version is immutable once published. Updating the active pointer is the sole commit.
//! Old ESR configuration, old portable profiles and the application's bundled binaries are never replaced.
use crate::{
    Result,
    releases::{self, Artifact, MAX_DOWNLOAD, Repo},
};
use nmodm_engines::files;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use tempfile::Builder;
use zip::ZipArchive;

const ME3: &[&str] = &[
    "bin/me3.exe",
    "bin/me3-launcher.exe",
    "bin/me3_mod_host.dll",
    "LICENSE-MIT",
    "LICENSE-APACHE",
];
const TIER: &[&str] = &[
    "easytier-core.exe",
    "easytier-cli.exe",
    "wintun.dll",
    "Packet.dll",
    "WinDivert64.sys",
];
const BAD: &str = "Damaged or incomplete tool package / 工具文件不完整或已更改，请重新下载";
const POINTER: &str = ".nmodm-active.json";
const RELEASES: &str = ".nmodm-releases";
const BUNDLE: &str = include_str!("../../engines/bundles.json");

fn home(root: &Path, repo: Repo) -> PathBuf {
    match repo {
        Repo::Me3 => root.join("me3p"),
        Repo::EasyTier => root.join("ESR"),
        Repo::App => unreachable!(),
    }
}
fn expected(repo: Repo) -> &'static [&'static str] {
    match repo {
        Repo::Me3 => ME3,
        Repo::EasyTier => TIER,
        Repo::App => unreachable!(),
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    tag: String,
    prerelease: bool,
    digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    files: BTreeMap<String, String>,
}
impl Record {
    fn directory(&self, base: &Path) -> Result<PathBuf> {
        if !releases::valid_hash(&self.digest) {
            return Err(BAD.into());
        }
        let name = match &self.revision {
            None => self.digest.clone(),
            Some(id) if id.len() == 12 && id.bytes().all(|c| c.is_ascii_alphanumeric()) => {
                format!("{}-{id}", self.digest)
            }
            _ => return Err(BAD.into()),
        };
        Ok(base.join(RELEASES).join(name))
    }
    fn verify(&self, dir: &Path, repo: Repo) -> Result<()> {
        if !releases::valid_tag(&self.tag)
            || !releases::valid_hash(&self.digest)
            || self.files.len() != expected(repo).len()
        {
            return Err(BAD.into());
        }
        for &name in expected(repo) {
            let hash = self.files.get(name).ok_or(BAD)?;
            if files::checked_sha(&dir.join(name), files::ENGINE_LIMIT)? != *hash {
                return Err(BAD.into());
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
struct Installation {
    exe: PathBuf,
    tag: Option<String>,
    prerelease: bool,
}
fn current(root: &Path, repo: Repo) -> Result<Option<Installation>> {
    let base = home(root, repo);
    let pointer = base.join(POINTER);
    if files::inspect(&pointer)?.is_none() {
        return Ok(None);
    }
    let value: Record = serde_json::from_str(&files::text(&pointer)?).map_err(|_| BAD)?;
    let path = value.directory(&base)?;
    value.verify(&path, repo)?;
    Ok(Some(Installation {
        exe: path.join(expected(repo)[0]),
        tag: Some(value.tag),
        prerelease: value.prerelease,
    }))
}
fn bytes_ok(path: &Path) -> bool {
    files::require_file(path).is_ok_and(|n| (1..=files::ENGINE_LIMIT).contains(&n))
}
fn complete(dir: &Path, repo: Repo) -> bool {
    let required = if repo == Repo::Me3 { 3 } else { 2 };
    expected(repo)
        .iter()
        .take(required)
        .all(|n| bytes_ok(&dir.join(n)))
}
fn legacy(dir: &Path, repo: Repo) -> Option<Installation> {
    if !complete(dir, repo) {
        return None;
    }
    let meta: Value = files::text(&dir.join("version.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let tag = meta["version"]
        .as_str()
        .or_else(|| meta["tag"].as_str())
        .filter(|t| releases::valid_tag(t))
        .map(str::to_owned);
    Some(Installation {
        exe: dir.join(expected(repo)[0]),
        tag,
        prerelease: meta["is_prerelease"].as_bool().unwrap_or(false),
    })
}
fn builtin(resources: &Path) -> Result<Installation> {
    let manifest: Value = serde_json::from_str(BUNDLE).map_err(|_| BAD)?;
    let path = resources.join("engines/me3");
    let record = Record {
        revision: None,
        tag: format!("v{}", manifest["me3"]["version"].as_str().ok_or(BAD)?),
        prerelease: false,
        digest: manifest["me3"]["sha256"].as_str().ok_or(BAD)?.to_owned(),
        files: serde_json::from_value(manifest["me3"]["files"].clone()).map_err(|_| BAD)?,
    };
    record.verify(&path, Repo::Me3)?;
    Ok(Installation {
        exe: path.join(ME3[0]),
        tag: Some(record.tag),
        prerelease: false,
    })
}
#[cfg(windows)]
fn installed_full() -> Option<Installation> {
    use winreg::{
        RegKey,
        enums::{
            HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
        },
    };
    let key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\me3";
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let Ok(item) = RegKey::predef(hive).open_subkey_with_flags(key, KEY_READ | view) else {
                continue;
            };
            if !item
                .get_value::<String, _>("DisplayName")
                .is_ok_and(|x| x.eq_ignore_ascii_case("me3"))
            {
                continue;
            }
            if let Ok(dir) = item.get_value::<String, _>("InstallLocation")
                && let Some(mut install) = legacy(Path::new(&dir), Repo::Me3)
            {
                if let Ok(version) = item.get_value::<String, _>("DisplayVersion")
                    && releases::valid_tag(&version)
                {
                    install.tag = Some(format!("v{}", releases::version(&version)));
                }
                return Some(install);
            }
        }
    }
    let dir = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("Programs/garyttierney/me3");
    legacy(&dir, Repo::Me3)
}
#[cfg(not(windows))]
fn installed_full() -> Option<Installation> {
    None
}
fn settings(root: &Path) -> Result<Value> {
    let path = root.join("manager-preferences.json");
    if files::inspect(&path)?.is_none() {
        return Ok(json!({}));
    }
    serde_json::from_str(&files::text(&path)?)
        .map_err(|_| "Invalid manager settings / 管理器设置损坏".into())
}
const RESELECT: &str = "Reselect the trusted me3.exe in Settings. Its files changed or have not been verified / 请在设置中重新选择可信的 me3.exe，程序文件已更新或尚未核验";

/// Use only on a path explicitly returned by the host's native file dialog.
/// The host commits the resulting trust record together with the user's selection.
pub fn custom_me3_hashes(path: &Path) -> Result<Value> {
    if !path
        .file_name()
        .is_some_and(|s| s.eq_ignore_ascii_case("me3.exe"))
    {
        return Err("Select me3.exe / 请选择 me3.exe".into());
    }
    let mut hashes = json!({});
    for name in ["me3.exe", "me3-launcher.exe", "me3_mod_host.dll"] {
        let file = if name == "me3.exe" {
            path.to_owned()
        } else {
            path.with_file_name(name)
        };
        hashes[name] = json!(files::checked_sha(&file, files::ENGINE_LIMIT)?);
    }
    Ok(hashes)
}
fn custom(root: &Path) -> Result<Installation> {
    let prefs = settings(root)?;
    if prefs["source"] != "custom" {
        return Err(RESELECT.into());
    }
    let path = PathBuf::from(
        prefs["me3Path"]
            .as_str()
            .ok_or("Select me3.exe / 请选择 me3.exe")?,
    );
    let pin = files::read(&root.join(".nmodm/custom-me3.json"), 8192).map_err(|_| RESELECT)?;
    let trusted: Value = serde_json::from_slice(&pin).map_err(|_| RESELECT)?;
    if trusted["path"] != prefs["me3Path"]
        || trusted["hashes"] != custom_me3_hashes(&path).map_err(|_| RESELECT)?
    {
        return Err(RESELECT.into());
    }
    Ok(Installation {
        exe: path,
        tag: None,
        prerelease: false,
    })
}
/// None means use the bundled ME3. An explicit full/custom path never falls back on failure.
pub fn installed_me3(root: &Path, source: &str) -> Result<Option<PathBuf>> {
    let found = match source {
        "auto" => current(root, Repo::Me3)?,
        "portable" => {
            current(root, Repo::Me3)?.or_else(|| legacy(&home(root, Repo::Me3), Repo::Me3))
        }
        "full" => Some(
            installed_full()
                .ok_or("Selected ME3 installation is missing / 未找到所选安装版 ME3")?,
        ),
        "custom" => Some(custom(root)?),
        _ => return Err("Invalid ME3 source / 无效 ME3 来源".into()),
    };
    Ok(found.map(|v| v.exe))
}
fn tier(root: &Path) -> Result<Option<Installation>> {
    Ok(current(root, Repo::EasyTier)?
        .or_else(|| legacy(&home(root, Repo::EasyTier), Repo::EasyTier)))
}
pub fn installed_easytier(root: &Path) -> Result<Option<PathBuf>> {
    Ok(tier(root)?.map(|x| x.exe))
}
pub fn tier_status(root: &Path) -> Value {
    let result = tier(root);
    let error = result.as_ref().err();
    let found = result.as_ref().ok().and_then(Option::as_ref);
    json!({"installed":found.is_some(),"version":found.and_then(|x|x.tag.as_deref()).map(releases::version),
        "isPrerelease":found.is_some_and(|x|x.prerelease),"error":error})
}
pub fn status(root: &Path, resources: &Path) -> Result<Value> {
    let prefs = settings(root)?;
    let source = prefs["source"].as_str().unwrap_or("auto");
    let active = current(root, Repo::Me3);
    let managed = active.as_ref().ok().is_some_and(Option::is_some);
    let portable = active.and_then(|v| match v {
        Some(i) => Ok(i),
        None if source == "portable" => {
            legacy(&home(root, Repo::Me3), Repo::Me3).map_or_else(|| builtin(resources), Ok)
        }
        None => builtin(resources),
    });
    let full = installed_full();
    let custom_result = if source == "custom" {
        Some(custom(root))
    } else {
        None
    };
    let chosen = match source {
        "auto" | "portable" => portable.as_ref().ok(),
        "full" => full.as_ref(),
        "custom" => custom_result.as_ref().and_then(|v| v.as_ref().ok()),
        _ => None,
    };
    let error = if chosen.is_none() {
        Some(
            custom_result
                .as_ref()
                .and_then(|v| v.as_ref().err())
                .or_else(|| portable.as_ref().err())
                .map(String::as_str)
                .unwrap_or("Selected ME3 is missing / 所选 ME3 不可用"),
        )
    } else {
        None
    };
    Ok(
        json!({"portableInstalled":portable.is_ok(),"portableVersion":portable.as_ref().ok().and_then(|v|v.tag.as_ref()),
        "fullInstalled":full.is_some(),"fullExecutable":full.as_ref().map(|v|&v.exe),"fullVersion":full.as_ref().and_then(|v|v.tag.as_ref()),
        "selected":chosen.map(|v|&v.exe),"version":chosen.and_then(|v|v.tag.as_ref()),"source":source,"managed":managed,
        "bundled":portable.as_ref().is_ok_and(|v|v.exe.starts_with(resources.join("engines/me3"))),"error":error}),
    )
}

pub fn ensure_dir(path: &Path) -> Result<()> {
    files::inspect(path)?;
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    if !files::inspect(path)?.is_some_and(|m| m.is_dir()) {
        return Err(files::invalid_path(path));
    }
    Ok(())
}
fn unzip(
    file: File,
    repo: Repo,
    stage: &Path,
    check: &dyn Fn() -> Result<()>,
) -> Result<BTreeMap<String, String>> {
    let mut archive = ZipArchive::new(file).map_err(|_| BAD)?;
    if archive.len() > 512 || archive.has_overlapping_entries().map_err(|_| BAD)? {
        return Err(BAD.into());
    }
    let mut hashes = BTreeMap::new();
    let mut total = 0;
    for i in 0..archive.len() {
        check()?;
        let mut entry = archive.by_index(i).map_err(|_| BAD)?;
        let raw = entry.name().map_err(|_| BAD)?;
        let source = match repo {
            Repo::Me3 => raw.as_ref(),
            Repo::EasyTier => raw.strip_prefix("easytier-windows-x86_64/").unwrap_or(""),
            _ => return Err(BAD.into()),
        };
        let Some(&name) = expected(repo).iter().find(|&&name| name == source) else {
            continue;
        };
        if hashes.contains_key(name)
            || entry.is_symlink()
            || !entry.is_file()
            || entry.encrypted()
            || !(1..=files::ENGINE_LIMIT).contains(&entry.size())
        {
            return Err(BAD.into());
        }
        total += entry.size();
        if total > MAX_DOWNLOAD {
            return Err(BAD.into());
        }
        // All destination names originate in the static manifest, never in the ZIP.
        let output = stage.join(name);
        ensure_dir(output.parent().ok_or(BAD)?)?;
        let mut dst = File::create_new(&output).map_err(|e| e.to_string())?;
        let limit = entry.size();
        let n = io::copy(&mut entry.by_ref().take(limit + 1), &mut dst).map_err(|_| BAD)?;
        if n != limit {
            return Err(BAD.into());
        }
        dst.sync_all().map_err(|e| e.to_string())?;
        drop(dst);
        hashes.insert(
            name.to_owned(),
            files::checked_sha(&output, files::ENGINE_LIMIT)?,
        );
    }
    if hashes.len() != expected(repo).len() {
        return Err(BAD.into());
    }
    Ok(hashes)
}

/// The caller retains the download file by open handle from verification through extraction.
pub fn activate(
    root: &Path,
    asset: &Artifact,
    file: File,
    check: &dyn Fn() -> Result<()>,
    commit: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let dir = home(root, asset.repo);
    let releases = dir.join(RELEASES);
    ensure_dir(&releases)?;
    if !releases::valid_hash(&asset.digest) || !releases::valid_tag(&asset.tag) {
        return Err(BAD.into());
    }
    let prefix = format!("{}-", asset.digest);
    let stage = Builder::new()
        .prefix(&prefix)
        .rand_bytes(12)
        .tempdir_in(&releases)
        .map_err(|e| e.to_string())?;
    let hashes = unzip(file, asset.repo, stage.path(), check)?;
    let mut record = Record {
        revision: None,
        tag: asset.tag.clone(),
        prerelease: asset.prerelease,
        digest: asset.digest.clone(),
        files: hashes,
    };
    let end = record.directory(&dir)?;
    let exists = files::inspect(&end)?.is_some();
    if exists && record.verify(&end, asset.repo).is_err() {
        // A damaged historical copy may contain user changes. Keep it intact
        // and atomically point to a fresh, verified revision of the same ZIP.
        let suffix = stage
            .path()
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix(&prefix))
            .ok_or(BAD)?;
        record.revision = Some(suffix.to_owned());
        if record.directory(&dir)? != stage.path() {
            return Err(BAD.into());
        }
    }
    commit()?;
    if !exists {
        fs::rename(stage.path(), &end).map_err(|e| e.to_string())?;
    }
    let data = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
    files::write_atomic(&dir.join(POINTER), &data, true)?;
    if record.revision.is_some() {
        let _ = stage.keep();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, Write};
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn package(id: &str, items: &[&str]) -> (Artifact, File) {
        let mut zip = ZipWriter::new(tempfile::tempfile().unwrap());
        for name in items {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(id.as_bytes()).unwrap();
        }
        let mut file = zip.finish().unwrap();
        file.rewind().unwrap();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        file.rewind().unwrap();
        (
            Artifact {
                repo: Repo::Me3,
                tag: id.into(),
                name: "me3-windows-amd64.zip".into(),
                digest: files::digest(&data),
                size: Some(data.len() as u64),
                prerelease: false,
            },
            file,
        )
    }
    fn ok() -> Result<()> {
        Ok(())
    }
    fn stop() -> Result<()> {
        Err("cancelled".into())
    }

    #[test]
    fn invalid_canceled_and_failed_updates_preserve_previous_release() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = home(root, Repo::Me3);
        ensure_dir(&base).unwrap();
        let user = base.join("config.toml");
        fs::write(&user, "retain").unwrap();
        let (v1, file) = package("v1.0.0", ME3);
        activate(root, &v1, file, &ok, &ok).unwrap();
        let old = installed_me3(root, "auto").unwrap().unwrap();
        let pointer = fs::read(base.join(POINTER)).unwrap();
        for (check, commit) in [
            (stop as fn() -> _, ok as fn() -> _),
            (ok as fn() -> _, stop as fn() -> _),
        ] {
            let (v2, file) = package("v2.0.0", ME3);
            assert!(activate(root, &v2, file, &check, &commit).is_err());
            assert_eq!(installed_me3(root, "auto").unwrap().unwrap(), old);
        }
        let (bad, file) = package("v2.0.0", &["bin/me3.exe", "../config.toml"]);
        assert!(activate(root, &bad, file, &ok, &ok).is_err());
        assert_eq!(fs::read(base.join(POINTER)).unwrap(), pointer);
        assert_eq!(fs::read_to_string(&user).unwrap(), "retain");
        let mut names = ME3.to_vec();
        names.extend(["../../bad.exe", "bin/unrelated.exe", "bin/extra.dll"]);
        let (good, file) = package("v2.0.0", &names);
        activate(root, &good, file, &ok, &ok).unwrap();
        let new = installed_me3(root, "portable").unwrap().unwrap();
        assert_ne!(old, new);
        assert_eq!(fs::read_to_string(old).unwrap(), "v1.0.0");
        assert_eq!(fs::read_to_string(&new).unwrap(), "v2.0.0");
        assert!(!new.with_file_name("extra.dll").exists());
        assert!(!base.join("bad.exe").exists());
        assert!(!new.with_file_name("unrelated.exe").exists());
    }

    #[test]
    fn damaged_version_can_be_repaired_without_overwriting_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (asset, file) = package("v1.0.0", ME3);
        activate(root, &asset, file, &ok, &ok).unwrap();
        let old = installed_me3(root, "auto").unwrap().unwrap();
        fs::write(&old, "changed").unwrap();
        assert!(installed_me3(root, "auto").is_err());
        let (_, file) = package("v1.0.0", ME3);
        activate(root, &asset, file, &ok, &ok).unwrap();
        let repaired = installed_me3(root, "auto").unwrap().unwrap();
        assert_eq!(fs::read_to_string(repaired).unwrap(), "v1.0.0");
        assert_eq!(fs::read_to_string(old).unwrap(), "changed");
        let ptr = home(root, Repo::Me3).join(POINTER);
        let mut value: Value = serde_json::from_slice(&fs::read(&ptr).unwrap()).unwrap();
        value["revision"] = json!("../../unsafe");
        fs::write(ptr, serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(installed_me3(root, "portable").is_err());
    }

    #[test]
    fn no_executable_is_launched_to_probe_legacy_or_custom_installations() {
        let root = tempfile::tempdir().unwrap();
        let dir = home(root.path(), Repo::Me3);
        ensure_dir(&dir.join("bin")).unwrap();
        for name in ME3.iter().take(3) {
            fs::write(dir.join(name), "data").unwrap()
        }
        let exe = dir.join("bin/me3.exe");
        assert_eq!(installed_me3(root.path(), "auto").unwrap(), None);
        assert_eq!(
            installed_me3(root.path(), "portable").unwrap(),
            Some(exe.clone())
        );
        fs::write(
            root.path().join("manager-preferences.json"),
            json!({"source":"custom","me3Path":exe}).to_string(),
        )
        .unwrap();
        // Legacy custom paths must be selected again. Even explicit portable
        // installations must never be executed merely for probing their version.
        assert_eq!(installed_me3(root.path(), "custom").unwrap_err(), RESELECT);
        let trust = root.path().join(".nmodm/custom-me3.json");
        let hashes = custom_me3_hashes(&exe).unwrap();
        files::write_atomic(
            &trust,
            json!({"path":exe,"hashes":hashes}).to_string().as_bytes(),
            false,
        )
        .unwrap();
        assert_eq!(
            installed_me3(root.path(), "custom").unwrap(),
            Some(exe.clone())
        );
        fs::write(dir.join("bin/me3_mod_host.dll"), "changed").unwrap();
        assert_eq!(installed_me3(root.path(), "custom").unwrap_err(), RESELECT);
        fs::write(dir.join("bin/me3_mod_host.dll"), "data").unwrap();
        fs::write(
            root.path().join("manager-preferences.json"),
            json!({"source":"auto","me3Path":exe}).to_string(),
        )
        .unwrap();
        assert_eq!(installed_me3(root.path(), "auto").unwrap(), None);
        assert_eq!(installed_me3(root.path(), "custom").unwrap_err(), RESELECT);
        fs::write(
            root.path().join("manager-preferences.json"),
            json!({"source":"custom","me3Path":exe}).to_string(),
        )
        .unwrap();
        fs::remove_file(dir.join("bin/me3-launcher.exe")).unwrap();
        assert!(installed_me3(root.path(), "custom").is_err());
        assert!(installed_me3(root.path(), "unrecognized").is_err());
        assert_eq!(installed_easytier(root.path()).unwrap(), None);
        let esr = home(root.path(), Repo::EasyTier);
        ensure_dir(&esr).unwrap();
        for name in TIER.iter().take(2) {
            fs::write(esr.join(name), "data").unwrap()
        }
        fs::write(
            esr.join("version.json"),
            r#"{"version":"v2.0.0-rc.1","is_prerelease":true}"#,
        )
        .unwrap();
        assert_eq!(tier_status(root.path())["version"], "2.0.0-rc.1");
        assert_eq!(tier_status(root.path())["isPrerelease"], true);
    }
}
