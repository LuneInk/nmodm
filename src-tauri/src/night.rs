//! Nightreign settings for the native desktop. Never start a game, load a DLL,
//! change the game directory, or expose the full contents of an installed Mod's INI.
use crate::{
    games::{self, Game, Profile},
    storage::{arg, bytes, digest, exists, safe, same},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    ops::Range,
    path::{Path, PathBuf},
};

const COOP: &str = "SeamlessCoop";
const INI: &str = "nrsc_settings.ini";
const MAX_INI: u64 = 512 * 1024;
const VERSION_MISMATCH: &str =
    "The profile or settings changed. Reopen the editor. / 方案或配置已变更，请重新打开编辑器";
const UNAVAILABLE: &str = "No installed NRSC settings found / 未找到已安装的 NRSC 配置";
const REJECTED: &str = "Only an installed Mod in the manager's local folder can be edited / 仅可编辑管理器本地目录中已安装的 Mod";
const INVALID: &str = "Invalid or ambiguous SCALING settings. The file is unchanged. / SCALING 配置有误或存在重复项，原文件未改动";
const FIELDS: [(&str, &str); 3] = [
    ("healthScaling", "health_scaling"),
    ("damageScaling", "damage_scaling"),
    ("postureScaling", "posture_scaling"),
];

pub fn dispatch(root: &Path, channel: &str, args: &[Value]) -> Result<Value> {
    let registry = games::registry(root)?;
    let game = Game::new(root, &registry, "nightreign")?;
    match channel {
        "config:get-game-info" => Ok(information(&game, &registry)),
        "mods:load-nrsc-settings" | "mods:save-nrsc-settings" => {
            let request = (channel == "mods:save-nrsc-settings").then(|| arg(args, 0));
            match scaling(&game, &registry, request) {
                Ok(v) => Ok(v),
                Err(err) => Ok(json!({"success":false,"error":err.to_string()})),
            }
        }
        _ => bail!("Unknown game options request / 未知游戏设置请求"),
    }
}

/// A read-only file version usable by every supported game. The caller still
/// checks the expected game filename. Missing resources remain unknown.
pub(crate) fn game_version(path: &Path) -> Option<String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        || !exists(path).ok()?
    {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 {
        return None;
    }
    let resolved = fs::canonicalize(path).ok()?;
    file_version(&resolved)
}

#[cfg(windows)]
fn file_version(path: &Path) -> Option<String> {
    use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
    const NEUTRAL: u32 = 2;
    #[link(name = "version")]
    unsafe extern "system" {
        fn GetFileVersionInfoSizeExW(flags: u32, name: *const u16, handle: *mut u32) -> u32;
        fn GetFileVersionInfoExW(
            flags: u32,
            name: *const u16,
            handle: u32,
            len: u32,
            data: *mut c_void,
        ) -> i32;
        fn VerQueryValueW(
            block: *const c_void,
            key: *const u16,
            value: *mut *mut c_void,
            len: *mut u32,
        ) -> i32;
    }
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut unused = 0;
    // SAFETY: the validated local executable path is encoded as a live NUL-terminated wide string.
    let size = unsafe { GetFileVersionInfoSizeExW(NEUTRAL, name.as_ptr(), &mut unused) };
    if !(16..=2 * 1024 * 1024).contains(&size) {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    // SAFETY: the allocated output buffer is the exact size reported by the version API.
    if unsafe { GetFileVersionInfoExW(NEUTRAL, name.as_ptr(), 0, size, data.as_mut_ptr().cast()) }
        == 0
    {
        return None;
    }
    let key = [b'\\' as u16, 0];
    let mut block = ptr::null_mut();
    let mut len = 0;
    // SAFETY: query only the root fixed version record, then bounds-check the returned pointer.
    if unsafe { VerQueryValueW(data.as_ptr().cast(), key.as_ptr(), &mut block, &mut len) } == 0
        || len < 16
    {
        return None;
    }
    let offset = (block as usize).checked_sub(data.as_ptr() as usize)?;
    let bytes = data.get(offset..offset.checked_add(16)?)?;
    version_record(bytes)
}
#[cfg(not(windows))]
fn file_version(_: &Path) -> Option<String> {
    None
}
#[cfg(any(windows, test))]
fn version_record(record: &[u8]) -> Option<String> {
    let word = |n: usize| -> Option<u32> {
        Some(u32::from_le_bytes(record.get(n..n + 4)?.try_into().ok()?))
    };
    if word(0)? != 0xfeef04bd {
        return None;
    }
    let hi = word(8)?;
    let lo = word(12)?;
    if hi == 0 && lo == 0 {
        return None;
    }
    Some(format!(
        "{}.{}.{}.{}",
        hi >> 16,
        hi & 0xffff,
        lo >> 16,
        lo & 0xffff
    ))
}

fn information(game: &Game, registry: &Value) -> Value {
    let file = game.game_path.as_deref().filter(|path| game.is_exe(path));
    let path = game
        .game_path
        .as_deref()
        .and_then(Path::to_str)
        .unwrap_or("");
    let mut desktop = false;
    let mut cloud = false;
    for part in path.split(['\\', '/']) {
        let key = part.to_lowercase();
        desktop |= matches!(key.as_str(), "desktop" | "桌面");
        cloud |= key.starts_with("onedrive")
            || matches!(key.as_str(), "dropbox" | "icloud drive" | "google drive");
    }
    let mut residues = Vec::new();
    let mut skipped = false;
    if let Some(dir) = file.and_then(Path::parent) {
        for name in [
            "dinput8.dll",
            "dxgi.dll",
            "modengine2.dll",
            "modengine2_launcher.exe",
            "modengine.ini",
            "mod_loader_config.ini",
        ] {
            let candidate = dir.join(name);
            match exists(&candidate) {
                Ok(true) if candidate.is_file() => residues.push(name),
                Err(_) => skipped = true,
                _ => (),
            }
        }
    }
    let profile = game.active().ok();
    let installed = profile
        .as_ref()
        .is_some_and(|p| installed(p).unwrap_or(false));
    let editable = installed
        && profile
            .as_ref()
            .is_some_and(|p| target(p, registry).is_ok());
    json!({
        "gameVersion":file.and_then(game_version),"gamePathValid":file.is_some(),
        "pathDiagnostics":{"hasChinese":path.chars().any(|c|matches!(c,'\u{3400}'..='\u{9fff}')),
            "isDesktop":desktop,"isOneDriveDesktop":desktop&&cloud,"isCloudDrive":cloud,"issues":[]},
        "legacyLoaders":residues,"loaderCheckIncomplete":skipped,
        "nrscInstalled":installed,"nrscEditable":editable,"profileName":profile.as_ref().map(|p|&p.name)
    })
}
fn installed(p: &Profile) -> Result<bool> {
    let dll = p.mods.join(COOP).join("nrsc.dll");
    Ok(exists(&dll)? && dll.is_file())
}
fn key(path: &Path) -> Result<PathBuf> {
    safe(path)?;
    let canonical = fs::canonicalize(path).context(REJECTED)?;
    Ok(PathBuf::from(
        canonical.to_str().context(REJECTED)?.to_lowercase(),
    ))
}
/// A mod editor must never use a folder supplied by the renderer. The
/// directory must already exist and belong to this portable installation.
pub(crate) fn managed_mod_folder(p: &Profile, registry: &Value, folder: &str) -> Result<PathBuf> {
    let managed = p.mods.parent() == Some(p.ws.join("profile-mods").as_path()) && p.managed();
    ensure!(same(&p.mods, &p.default_mods) || managed, REJECTED);
    let path = p.mods.join(crate::storage::leaf(folder)?);
    let canonical = key(&path)?;
    ensure!(
        path.is_dir() && canonical.starts_with(key(&p.root)?),
        REJECTED
    );
    for item in registry["installations"]
        .as_object()
        .context(REJECTED)?
        .values()
    {
        let Some(raw) = item["executablePath"].as_str() else {
            continue;
        };
        let Some(dir) = Path::new(raw).parent() else {
            continue;
        };
        if safe(dir).is_ok() && dir.is_dir() {
            ensure!(!canonical.starts_with(key(dir)?), REJECTED);
        }
    }
    Ok(path)
}
fn target(p: &Profile, registry: &Value) -> Result<PathBuf> {
    ensure!(
        p.game_path.as_ref().is_some_and(|path| p.is_exe(path)),
        "Select the game executable first / 请先选择有效游戏程序"
    );
    ensure!(installed(p)?, UNAVAILABLE);
    let path = managed_mod_folder(p, registry, COOP)?.join(INI);
    ensure!(exists(&path)? && path.is_file(), UNAVAILABLE);
    Ok(path)
}

struct Setting {
    value: u16,
    span: Range<usize>,
}
struct Scaling {
    slots: [Option<Setting>; 3],
    insert: usize,
    add_header: bool,
}
impl Scaling {
    fn parse(source: &str) -> Result<Self> {
        ensure!(
            !source.contains(['\0', '\u{fffd}']) && !source.replace("\r\n", "\n").contains('\r'),
            INVALID
        );
        let text = source.strip_prefix('\u{feff}').unwrap_or(source);
        let mut sections = Vec::new();
        let mut offset = source.len() - text.len();
        for (i, line) in text.split_inclusive('\n').enumerate() {
            ensure!(i < 32768, INVALID);
            let trimmed = line.trim_start_matches([' ', '\t']);
            if let Some(header) = trimmed.strip_prefix('[') {
                let (name, tail) = header.split_once(']').context(INVALID)?;
                let extra = tail.trim();
                ensure!(extra.is_empty() || extra.starts_with([';', '#']), INVALID);
                sections.push((
                    offset,
                    offset + line.len(),
                    name.trim().eq_ignore_ascii_case("scaling"),
                ));
            }
            offset += line.len();
        }
        let mut matches = sections.iter().filter(|(_, _, active)| *active);
        let selected = matches.next();
        ensure!(matches.next().is_none(), INVALID);
        let begin = selected
            .map(|(_, end, _)| *end)
            .unwrap_or(source.len() - text.len());
        let end = sections
            .iter()
            .find(|(start, _, _)| *start >= begin)
            .map(|s| s.0)
            .unwrap_or(source.len());
        let mut slots: [Option<Setting>; 3] = [None, None, None];
        let mut offset = begin;
        for line in source[begin..end].split_inclusive('\n') {
            let start = offset;
            offset += line.len();
            let Some((name, value)) = line.split_once('=') else {
                continue;
            };
            let Some(index) = FIELDS
                .iter()
                .position(|(_, field)| name.trim().eq_ignore_ascii_case(field))
            else {
                continue;
            };
            ensure!(slots[index].is_none(), INVALID);
            let body = value.trim_start_matches([' ', '\t']);
            let digits = body.bytes().take_while(u8::is_ascii_digit).count();
            let tail = body[digits..].trim();
            ensure!(
                digits > 0 && (tail.is_empty() || tail.starts_with([';', '#'])),
                INVALID
            );
            let number = body[..digits].parse::<u16>().context(INVALID)?;
            ensure!((1..=1000).contains(&number), INVALID);
            let from = start + line.len() - body.len();
            slots[index] = Some(Setting {
                value: number,
                span: from..from + digits,
            });
        }
        let add_header = selected.is_none() && slots.iter().all(Option::is_none);
        Ok(Self {
            slots,
            insert: end,
            add_header,
        })
    }

    fn settings(&self) -> Value {
        let mut out = json!({});
        for (i, (key, _)) in FIELDS.iter().enumerate() {
            out[key] = json!(self.slots[i].as_ref().map_or(100, |s| s.value));
        }
        out
    }

    fn update(&self, source: &str, values: &Value) -> Result<String> {
        let newline = if source.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let mut edits = Vec::new();
        let mut insert = String::new();
        if self.add_header {
            insert.push_str("[SCALING]");
            insert.push_str(newline);
        }
        for (index, (key, field)) in FIELDS.iter().enumerate() {
            let number = values[key]
                .as_u64()
                .filter(|v| (1..=1000).contains(v))
                .context("Use whole numbers from 1 to 1000 / 请输入 1 到 1000 的整数")?;
            if let Some(slot) = &self.slots[index] {
                if number != u64::from(slot.value) {
                    edits.push((slot.span.clone(), number.to_string()));
                }
            } else {
                insert.push_str(&format!("{field}={number}{newline}"));
            }
        }
        if !insert.is_empty() {
            let before = source[..self.insert].trim_start_matches('\u{feff}');
            if !before.is_empty() && !before.ends_with('\n') {
                insert.insert_str(0, newline);
            }
            edits.push((self.insert..self.insert, insert));
        }
        edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
        let mut out = source.to_owned();
        for (span, replacement) in edits {
            out.replace_range(span, &replacement);
        }
        ensure!(out.len() as u64 <= MAX_INI, INVALID);
        let reparsed = Self::parse(&out)?.settings();
        ensure!(
            FIELDS.iter().all(|(key, _)| reparsed[key] == values[key]),
            INVALID
        );
        Ok(out)
    }
}

fn fingerprint(p: &Profile, path: &Path, raw: &str) -> String {
    digest(format!("{}\0{}\0{}", p.id, path.display(), raw))
}
fn scaling(game: &Game, registry: &Value, save: Option<&Value>) -> Result<Value> {
    let profile = game.active()?;
    let path = target(&profile, registry)?;
    let text = String::from_utf8(bytes(&path, MAX_INI).context(UNAVAILABLE)?).context(INVALID)?;
    let version = fingerprint(&profile, &path, &text);
    let parsed = Scaling::parse(&text)?;
    let Some(values) = save else {
        return Ok(json!({"success":true,"settings":parsed.settings(),"version":version}));
    };
    ensure!(values["version"] == version, VERSION_MISMATCH);
    let updated = parsed.update(&text, values)?;
    if updated != text {
        let parent = path.parent().context(REJECTED)?;
        let mut staged = tempfile::NamedTempFile::new_in(parent)?;
        staged.write_all(updated.as_bytes())?;
        staged.as_file_mut().sync_all()?;
        let current = games::registry(&game.root)?;
        let latest = Game::new(&game.root, &current, "nightreign")?.active()?;
        ensure!(
            latest.id == profile.id
                && target(&latest, &current)? == path
                && bytes(&path, MAX_INI)? == text.as_bytes(),
            VERSION_MISMATCH
        );
        staged
            .persist(&path)
            .context("Could not save settings. Original retained. / 无法保存配置，原文件已保留")?;
    }
    Ok(json!({"success":true,"version":fingerprint(&profile,&path,&updated)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{TempDir, tempdir};

    fn fixture() -> (TempDir, PathBuf, PathBuf) {
        let temp = tempdir().unwrap();
        let root = temp.path().join("manager");
        let dir = temp.path().join("fixture");
        fs::create_dir_all(root.join("Mods/SeamlessCoop")).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("nightreign.exe");
        fs::write(&exe, b"fixture only").unwrap();
        fs::write(root.join("Mods/SeamlessCoop/nrsc.dll"), b"fixture only").unwrap();
        let mut reg = games::registry(&root).unwrap();
        reg["installations"]["nightreign"]["executablePath"] = json!(exe);
        fs::write(root.join("games.json"), serde_json::to_vec(&reg).unwrap()).unwrap();
        (temp, root, dir)
    }

    #[test]
    fn version_metadata_is_bounded_and_does_not_require_binary_loading() {
        let bytes: [u8; 16] = [0xbd, 0x04, 0xef, 0xfe, 0, 0, 1, 0, 2, 0, 1, 0, 4, 0, 3, 0];
        assert_eq!(version_record(&bytes).as_deref(), Some("1.2.3.4"));
        assert_eq!(version_record(&bytes[..14]), None);
        assert_eq!(version_record(&[1; 16]), None);
        let mut empty = bytes;
        empty[8..].fill(0);
        assert_eq!(version_record(&empty), None);
        let (_tmp, root, dir) = fixture();
        fs::write(dir.join("dxgi.dll"), b"fixture").unwrap();
        fs::create_dir(dir.join("modengine2.dll")).unwrap();
        assert!(game_version(&dir.join("dxgi.dll")).is_none());
        assert!(game_version(&dir.join("unknown.exe")).is_none());
        assert!(game_version(&dir.join("nightreign.exe")).is_none());
        let info = dispatch(&root, "config:get-game-info", &[]).unwrap();
        assert_eq!(info["gamePathValid"], true);
        assert!(info["gameVersion"].is_null());
        assert_eq!(info["legacyLoaders"], json!(["dxgi.dll"]));
        assert_eq!(info["nrscEditable"], false);
        assert_eq!(fs::read(dir.join("dxgi.dll")).unwrap(), b"fixture");
        assert_eq!(fs::read_dir(dir).unwrap().count(), 3);
    }

    #[test]
    fn edit_only_scaling_section_and_preserve_unrelated_bytes_and_comments() {
        let (_tmp, root, _dir) = fixture();
        let ini = root.join("Mods/SeamlessCoop/nrsc_settings.ini");
        let input = "\u{feff}[General]\r\nhealth_scaling=999\r\nprivate=opaque\r\n[SCALING] ; keep\r\n  HEALTH_scaling = 25 ; x\r\nposture_scaling=103#y\r\n[Other]\r\nfoo=bar";
        fs::write(&ini, input).unwrap();
        let view = dispatch(&root, "mods:load-nrsc-settings", &[]).unwrap();
        assert_eq!(
            view["settings"],
            json!({"healthScaling":25,"postureScaling":103,"damageScaling":100})
        );
        assert!(!view.to_string().contains("opaque"));
        let mut next = view["settings"].clone();
        next["version"] = view["version"].clone();
        next["healthScaling"] = json!(140);
        let saved = dispatch(&root, "mods:save-nrsc-settings", &[next.clone()]).unwrap();
        assert_eq!(saved["success"], true, "{saved}");
        let expected = input
            .replace("25 ; x", "140 ; x")
            .replace("[Other]", "damage_scaling=100\r\n[Other]");
        assert_eq!(fs::read_to_string(&ini).unwrap(), expected);
        let stale = dispatch(&root, "mods:save-nrsc-settings", &[next]).unwrap();
        assert_eq!(stale["success"], false);
        assert_eq!(fs::read_to_string(ini).unwrap(), expected);
    }

    #[test]
    fn reject_ambiguous_files_and_out_of_range_data() {
        let values = json!({"healthScaling":250,"damageScaling":40,"postureScaling":64});
        for source in [
            "",
            "; comment\n[Other]\nhealth_scaling=900\n",
            "health_scaling=008\n",
            "[SCALING]",
        ] {
            let parsed = Scaling::parse(source).unwrap();
            let updated = parsed.update(source, &values).unwrap();
            assert_eq!(Scaling::parse(&updated).unwrap().settings(), values);
        }
        for raw in [
            "[scaling]\n[SCALING]\n",
            "damage_scaling=55\ndamage_scaling=35",
            "health_scaling=100.5",
            "[scaling]\nposture_scaling=-1",
            "invalid\0key",
        ] {
            assert!(Scaling::parse(raw).is_err());
        }
        for v in [json!(0), json!(1.1), json!(1001), json!("100"), json!(null)] {
            let mut invalid = values.clone();
            invalid["healthScaling"] = v;
            assert!(Scaling::parse("").unwrap().update("", &invalid).is_err());
        }
    }

    #[test]
    fn missing_or_game_local_ini_cannot_be_written() {
        let (_tmp, root, _dir) = fixture();
        let ini = root.join("Mods/SeamlessCoop/nrsc_settings.ini");
        assert_eq!(
            dispatch(&root, "mods:save-nrsc-settings", &[json!({})]).unwrap()["success"],
            false
        );
        assert!(!ini.exists());
        fs::write(&ini, "[SCALING]\nhealth_scaling=90\n").unwrap();
        let mut reg = games::registry(&root).unwrap();
        let simulated = root.join("nightreign.exe");
        fs::write(&simulated, b"inert").unwrap();
        reg["installations"]["nightreign"]["executablePath"] = json!(simulated);
        fs::write(root.join("games.json"), serde_json::to_vec(&reg).unwrap()).unwrap();
        assert_eq!(
            dispatch(&root, "mods:load-nrsc-settings", &[]).unwrap()["success"],
            false
        );
        assert_eq!(
            dispatch(&root, "mods:save-nrsc-settings", &[json!({})]).unwrap()["success"],
            false
        );
        assert_eq!(
            fs::read_to_string(ini).unwrap(),
            "[SCALING]\nhealth_scaling=90\n"
        );
    }
}
