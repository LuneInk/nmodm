use crate::{
    codec::{object, profile_text},
    games::Game,
    storage::*,
};
use anyhow::{Context, Result, bail, ensure};
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub fn language(root: &Path) -> &'static str {
    if read(&root.join("nmodm-config.json"))
        .ok()
        .is_some_and(|x| x["language"] == "en_US")
    {
        "en_US"
    } else {
        "zh_CN"
    }
}
pub fn set_language(root: &Path, lang: &str) -> Result<Value> {
    ensure!(matches!(lang, "zh_CN" | "en_US"), "Unknown language");
    let file = root.join("nmodm-config.json");
    let before = file_revision(&file)?;
    let mut obj = read_or(&file, json!({}))?;
    object(&mut obj)?.insert("language".into(), json!(lang));
    commit_checked(root, vec![change(file.clone(), &obj)?], &[(&file, before)])?;
    Ok(json!({"success":true}))
}
fn defaults() -> Value {
    json!({
        "manager":{"source":"auto","me3Path":null,"steamPath":null,"startSteam":false,"startSteamOnOpen":false,
            "checkApp":false,"checkMe3":false,"checkMods":false,"zoom":100,"format":"v1"},
        "launch":{"config":null,"showLogos":false,"diagnostics":false,"noBootBoost":false}
    })
}
fn validate(prefs: &Value) -> Result<()> {
    let m = &prefs["manager"];
    let l = &prefs["launch"];
    for (scope, obj) in defaults().as_object().unwrap() {
        for (field, v) in obj.as_object().unwrap() {
            if v.is_boolean() {
                ensure!(prefs[scope][field].is_boolean(), "Invalid setting {field}")
            }
        }
    }
    ensure!(
        matches!(
            m["source"].as_str(),
            Some("auto" | "custom" | "full" | "portable")
        ) && matches!(m["format"].as_str(), Some("v1" | "v2"))
            && m["zoom"]
                .as_u64()
                .is_some_and(|n| (85..=125).contains(&n) && n % 5 == 0),
        "Invalid settings / 管理器选项无效"
    );
    if !m["steamPath"].is_null() {
        absolute(Path::new(strval(&m["steamPath"])?))?;
    }
    // Keep an offline ME3 selection editable. The picker and actual file
    // readers still check the volume, link policy, contents and identity.
    for v in [&m["me3Path"], &l["config"]] {
        if !v.is_null() {
            absolute_syntax(Path::new(strval(v)?))?;
        }
    }
    if m["source"] == "custom" || !m["me3Path"].is_null() {
        let exe = Path::new(strval(&m["me3Path"])?);
        ensure!(
            exe.file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("me3.exe")),
            "Select me3.exe"
        );
    }
    if let Some(file) = l["config"].as_str() {
        ensure!(
            file.to_lowercase().ends_with(".toml"),
            "Expected a TOML file"
        )
    }
    Ok(())
}
fn stored_settings(g: &Game) -> Result<Value> {
    let mut prefs = defaults();
    for (key, path) in [
        ("manager", g.root.join("manager-preferences.json")),
        ("launch", g.ws.join("launch-options.json")),
    ] {
        let v = read_or(&path, json!({}))?;
        for (k, val) in v
            .as_object()
            .context("Invalid setting file / 设置文件损坏")?
        {
            prefs[key][k] = val.clone()
        }
    }
    validate(&prefs)?;
    Ok(prefs)
}

pub fn read_settings(g: &Game) -> Result<Value> {
    let mut prefs = stored_settings(g)?;
    if g.night() {
        merge_night_flags(&g.root, &mut prefs["launch"])?;
    }
    Ok(prefs)
}
pub fn update(g: &Game, scope: &str, delta: &Value, picked: bool) -> Result<Value> {
    let writes_night_flags =
        g.night() && scope == "launch" && FLAGS.iter().any(|(_, key, _)| delta.get(*key).is_some());
    let flags_before = writes_night_flags
        .then(|| flag_revision(&g.root))
        .transpose()?;
    let path = match scope {
        "manager" => g.root.join("manager-preferences.json"),
        "launch" => g.ws.join("launch-options.json"),
        _ => bail!("Unknown settings page"),
    };
    let before = file_revision(&path)?;
    // A path-only edit must not import the effective switches from either
    // legacy mirror. Only an explicit switch edit synchronizes all sources.
    let path_only = g.night() && scope == "launch" && !writes_night_flags;
    let mut data = if path_only {
        stored_settings(g)?
    } else {
        read_settings(g)?
    };
    let template = defaults();
    for (k, v) in delta.as_object().context("Invalid preferences")? {
        ensure!(template[scope].get(k).is_some(), "Unrecognized setting");
        if matches!(k.as_str(), "config" | "steamPath" | "me3Path") && !v.is_null() {
            ensure!(picked, "Use the file picker / 请通过文件选择器设置");
            let file = Path::new(strval(v)?);
            safe(file)?;
            match k.as_str() {
                "config" => {
                    toml::from_str::<toml::Table>(&profile_text(file)?)?;
                }
                "me3Path" => {
                    ensure!(
                        file.file_name()
                            .is_some_and(|n| n.eq_ignore_ascii_case("me3.exe")),
                        "Select me3.exe / 请选择 me3.exe"
                    );
                    for name in ["me3.exe", "me3-launcher.exe", "me3_mod_host.dll"] {
                        let binary = file.with_file_name(name);
                        ensure!(
                            exists(&binary)? && binary.is_file() && binary.metadata()?.len() > 0,
                            "Incomplete ME3 installation / ME3 目录缺少有效的 {name}"
                        );
                    }
                }
                "steamPath" => ensure!(
                    exists(&file.join("steam.exe"))? && file.join("steam.exe").is_file(),
                    "Steam.exe not found"
                ),
                _ => unreachable!(),
            }
        }
        data[scope][k] = v.clone();
    }
    validate(&data)?;
    if picked && scope == "manager" && delta["me3Path"].is_string() {
        let exe = Path::new(strval(&delta["me3Path"])?);
        let pin_path = g.root.join(".nmodm").join("custom-me3.json");
        let pin_before = file_revision(&pin_path)?;
        let hashes = nmodm_tools::custom_me3_hashes(exe).map_err(anyhow::Error::msg)?;
        let pin = json!({"path":exe,"hashes":hashes});
        commit_checked(
            &g.root,
            vec![
                change(path.clone(), &data[scope])?,
                change(pin_path.clone(), &pin)?,
            ],
            &[(&path, before), (&pin_path, pin_before)],
        )?;
    } else if let Some(version) = flags_before {
        persist_night_flags(&g.root, &data["launch"], &version)?;
    } else {
        let write = change(path.clone(), &data[scope])?;
        if path_only {
            merge_night_flags(&g.root, &mut data["launch"])?;
        }
        commit_checked(&g.root, vec![write], &[(&path, before)])?;
    }
    Ok(data)
}
pub fn browse(g: &Game, key: &str) -> Result<Value> {
    let selected = match key {
        "steamPath" => FileDialog::new().set_title("Steam").pick_folder(),
        "me3Path" => FileDialog::new().add_filter("ME3", &["exe"]).pick_file(),
        "config" => FileDialog::new().add_filter("TOML", &["toml"]).pick_file(),
        _ => bail!("Invalid file selection"),
    };
    let Some(path) = selected else {
        return Ok(Value::Null);
    };
    let mut delta = json!({});
    delta[key] = json!(path);
    if key == "me3Path" {
        delta["source"] = json!("custom")
    }
    update(
        g,
        if key == "config" { "launch" } else { "manager" },
        &delta,
        true,
    )
}
pub fn steam_root(g: &Game) -> Result<PathBuf> {
    let s = read_settings(g)?;
    if let Some(path) = s["manager"]["steamPath"].as_str() {
        return Ok(PathBuf::from(path));
    }
    if let Ok(key) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Valve\Steam")
        && let Ok(path) = key.get_value::<String, _>("SteamPath")
    {
        let path = PathBuf::from(path.replace('/', "\\"));
        if absolute(&path).is_ok() {
            return Ok(path);
        }
    }
    Ok(PathBuf::from(
        std::env::var_os("ProgramFiles(x86)").unwrap_or_else(|| r"C:\Program Files (x86)".into()),
    )
    .join("Steam"))
}
pub fn discover(g: &Game) -> Result<Value> {
    let steam = steam_root(g)?;
    let mut roots = vec![steam.clone()];
    let cfg = steam.join("steamapps").join("libraryfolders.vdf");
    if exists(&cfg)? {
        let raw = profile_text(&cfg)?;
        let paths = regex::Regex::new(r#"(?i)"path"\s+"([^"\r\n]+)""#)?;
        for captures in paths.captures_iter(&raw).take(63) {
            roots.push(PathBuf::from(captures[1].replace("\\\\", "\\")))
        }
    }
    let mut result = json!({});
    for root in roots {
        for item in &crate::games::GAMES {
            let path = root
                .join("steamapps")
                .join("common")
                .join(item.steam_folder.replace('/', "\\"))
                .join(item.exe);
            if result.get(item.id).is_none() && safe(&path).is_ok() && path.is_file() {
                result[item.id] = json!(path)
            }
        }
    }
    Ok(result)
}
pub fn accounts(g: &Game) -> Result<Vec<String>> {
    let parent = steam_root(g)?.join("userdata");
    let mut ids = vec![];
    if exists(&parent)? {
        for item in fs::read_dir(&parent)? {
            let item = item?;
            let id = item.file_name().to_string_lossy().into_owned();
            if id.len() <= 18
                && id.chars().all(|c| c.is_ascii_digit())
                && item.file_type()?.is_dir()
                && safe(&item.path()).is_ok()
            {
                ids.push(id)
            }
        }
    }
    ids.sort();
    Ok(ids)
}
pub fn open_web(link: &str) -> Result<Value> {
    ensure!(
        link.len() <= 4096 && !link.contains(char::is_control),
        "Invalid URL"
    );
    let url = url::Url::parse(link)?;
    ensure!(
        matches!(url.scheme(), "https" | "http")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none(),
        "Only valid web links are allowed"
    );
    open::that(url.as_str())?;
    Ok(json!({"success":true}))
}
pub fn reveal(path: &Path, folder: bool) -> Result<Value> {
    safe(path)?;
    let destination = if folder || !path.is_file() {
        if path.is_dir() {
            path
        } else {
            path.parent().context("No parent folder")?
        }
    } else {
        path
    };
    ensure!(destination.exists(), "Path not found / 路径不存在");
    let mut cmd = std::process::Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").context("SystemRoot")?).join("explorer.exe"),
    );
    if destination.is_file() {
        cmd.arg("/select,");
    }
    cmd.env_remove("NMODM_SEAMLESS_TOKEN")
        .arg(destination)
        .spawn()?;
    Ok(json!(true))
}
// Legacy mirror field, per-game launch setting, CLI spelling.
const FLAGS: [(&str, &str, &str); 3] = [
    ("no_boot_boost", "noBootBoost", "--no-boot-boost"),
    ("show_logos", "showLogos", "--show-logos"),
    ("diagnostics", "diagnostics", "-d"),
];
/// Read-only compatibility. Never inject legacy-only flags into a new plan.
pub fn compatible_flags(v: &Value) -> Result<Vec<String>> {
    let mut list = v
        .as_array()
        .context("Expected a list of arguments")?
        .clone();
    list.retain(|item| {
        !matches!(
            item.as_str(),
            Some("--online" | "--disable-arxan" | "--skip-steam-init")
        )
    });
    flags(&Value::Array(list))
}
pub fn flags(v: &Value) -> Result<Vec<String>> {
    let mut out = vec![];
    for s in v.as_array().context("Expected a flag list")? {
        let mut flag = strval(s)?;
        if flag == "--diagnostics" {
            flag = "-d";
        }
        ensure!(
            FLAGS.iter().any(|(_, _, f)| *f == flag),
            "Unsupported engine flag / 不支持的引擎参数 {flag}"
        );
        if !out.iter().any(|v| v == flag) {
            out.push(flag.to_owned());
        }
    }
    Ok(out)
}
fn legacy_flags(root: &Path) -> Result<Vec<String>> {
    let file = root.join("launch-params.json");
    if exists(&file)? {
        return compatible_flags(&read(&file)?);
    }
    let old = read_or(
        &root.join("me3p").join("start").join("launch_params.json"),
        json!({}),
    )?;
    ensure!(old.is_object(), "Invalid legacy flags");
    let mut args = vec![];
    for (key, _, value) in FLAGS {
        ensure!(
            old.get(key).is_none_or(Value::is_boolean),
            "Invalid legacy flag"
        );
        if old[key] == true {
            args.push(value.to_string())
        }
    }
    Ok(args)
}
/// Previous launches used the union of the two screens' switches. Read that
/// effective state without migrating any file until the user edits a switch.
fn merge_night_flags(root: &Path, launch: &mut Value) -> Result<()> {
    ensure!(
        launch.is_object(),
        "Invalid launch options / 启动选项文件损坏"
    );
    let legacy = legacy_flags(root)?;
    for (_, key, flag) in FLAGS {
        ensure!(
            launch.get(key).is_none_or(Value::is_boolean),
            "Invalid setting {key}"
        );
        launch[key] = json!(launch[key] == true || legacy.iter().any(|s| s == flag));
    }
    Ok(())
}
pub(crate) fn launch_switches(launch: &Value) -> Vec<String> {
    FLAGS
        .into_iter()
        .filter(|(_, key, _)| launch[*key] == true)
        .map(|(_, _, flag)| flag.to_owned())
        .collect()
}
fn night_file(root: &Path) -> PathBuf {
    root.join("Games")
        .join("nightreign")
        .join("launch-options.json")
}
fn night_launch(root: &Path) -> Result<Value> {
    let mut launch = read_or(&night_file(root), json!({}))?;
    merge_night_flags(root, &mut launch)?;
    Ok(launch)
}
pub fn launch_flags(root: &Path) -> Result<Vec<String>> {
    Ok(launch_switches(&night_launch(root)?))
}
const CHANGED_FLAGS: &str =
    "Launch settings changed. Reopen the editor / 启动参数已变更，请重新打开设置";
/// Two old formats and the manager's current settings are committed together.
/// Include the old mirror even when it is not the effective source of flags.
fn flag_paths(root: &Path) -> [PathBuf; 3] {
    [
        night_file(root),
        root.join("launch-params.json"),
        root.join("me3p/start/launch_params.json"),
    ]
}
fn flag_snapshot(files: &[PathBuf; 3]) -> Result<[Option<String>; 3]> {
    Ok([
        file_revision(&files[0])?,
        file_revision(&files[1])?,
        file_revision(&files[2])?,
    ])
}
fn flag_stamp(snapshot: &[Option<String>; 3]) -> String {
    let mut state = String::new();
    for hash in snapshot {
        state.push_str(hash.as_deref().unwrap_or_default());
        state.push('\0');
    }
    digest(state)
}
fn flag_revision(root: &Path) -> Result<String> {
    Ok(flag_stamp(&flag_snapshot(&flag_paths(root))?))
}
pub fn flag_editor(root: &Path) -> Result<Value> {
    let version = flag_revision(root)?;
    let params = launch_flags(root)?;
    // The launch plan drops obsolete switches. Still warn before replacing a file
    // containing them, without passing the unsupported values to the renderer.
    let legacy = read_or(&root.join("launch-params.json"), json!([]))?;
    let legacy_options = legacy
        .as_array()
        .is_some_and(|args| args.iter().any(|arg| flags(&json!([arg])).is_err()));
    ensure!(version == flag_revision(root)?, CHANGED_FLAGS);
    Ok(json!({"params":params,"version":version,"legacyOptions":legacy_options}))
}
fn persist_night_flags(root: &Path, launch: &Value, expected: &str) -> Result<()> {
    let files = flag_paths(root);
    let mut old = read_or(&files[2], json!({}))?;
    for (k, key, _) in FLAGS {
        ensure!(
            old.get(k).is_none_or(Value::is_boolean),
            "Invalid legacy flag"
        );
        object(&mut old)?.insert(k.into(), launch[key].clone());
    }
    // Pin the transaction itself to the three byte sequences the user saw.
    // A concurrent writer after this point must not become our rollback base.
    let snapshot = flag_snapshot(&files)?;
    ensure!(flag_stamp(&snapshot) == expected, CHANGED_FLAGS);
    commit_checked(
        root,
        vec![
            change(files[0].clone(), launch)?,
            change(files[1].clone(), &json!(launch_switches(launch)))?,
            change(files[2].clone(), &old)?,
        ],
        &files
            .iter()
            .map(PathBuf::as_path)
            .zip(snapshot)
            .collect::<Vec<_>>(),
    )
}
#[cfg(test)]
fn save_flags(root: &Path, values: &Value) -> Result<Value> {
    save_flag_editor(root, values, &flag_revision(root)?)
}
pub fn save_flag_editor(root: &Path, values: &Value, expected: &str) -> Result<Value> {
    ensure!(
        expected.len() == 64 && flag_revision(root)? == expected,
        CHANGED_FLAGS
    );
    ensure!(
        values.as_array().is_some_and(|a| a.len() <= 12),
        "Invalid launch options"
    );
    let args = flags(values)?;
    let mut launch = night_launch(root)?;
    for (_, key, flag) in FLAGS {
        launch[key] = json!(args.iter().any(|s| s == flag));
    }
    persist_night_flags(root, &launch, expected)?;
    let mut editor = flag_editor(root)?;
    ensure!(
        editor["params"] == json!(launch_switches(&launch)),
        CHANGED_FLAGS
    );
    editor["success"] = json!(true);
    Ok(editor)
}

#[cfg(test)]
#[path = "night_flags_tests.rs"]
mod night_flags_tests;
