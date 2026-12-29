use super::{save_name, valid_symbol, Effective, Native};
use crate::{files, Game, Result};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::Path,
};

pub fn external(path: &Path, game: Game) -> Result<Effective> {
    files::require_file(path)?;
    let base = path.parent().ok_or_else(|| files::invalid_path(path))?;
    let mut out = Effective {
        pack_path: Some(path.to_owned()),
        pack_resolved: true,
        ..Default::default()
    };
    match files::extension(path).as_str() {
        "ini"=>ini(&mut out,base,&files::text(path)?,game)?,
        "toml"=>me2(&mut out,path,base,&files::text(path)?,game)?,
        "zip"=>out.package("archive".into(),base,files::as_str(path)?,true)?,
        _=>return Err("Choose a YAFSML INI, Mod Engine 2 TOML or ZIP / 请选择 YAFSML INI、Mod Engine 2 TOML 或 ZIP 资源包".into()),
    }
    if out.packages.is_empty() && out.natives.is_empty() {
        return Err(
            "This pack has no enabled resources or DLLs / 该整合包未启用任何资源或 DLL".into(),
        );
    }
    out.check_duplicates()?;
    order(&mut out.natives)?;
    out.ini(game)?;
    Ok(out)
}

fn unknown(key: &str) -> String {
    let key = key.chars().take(120).collect::<String>();
    format!("Unsupported pack setting: {key} / 整合包存在不支持的选项：{key}")
}

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 240
        && !name
            .chars()
            .any(|c| c.is_control() || "[]#;:=,|".contains(c))
}

fn ini(out: &mut Effective, base: &Path, text: &str, game: Game) -> Result<()> {
    let mut section = "";
    let mut seen = HashSet::new();
    for (line_no, raw) in text.lines().enumerate() {
        let fail = || {
            format!(
                "Invalid INI at line {0} / INI 第 {0} 行格式无效",
                line_no + 1
            )
        };
        let line = raw.trim();
        if line.is_empty() || line.starts_with([';', '#']) {
            continue;
        }
        let end = line
            .match_indices(';')
            .find(|(i, _)| line[..*i].ends_with(char::is_whitespace))
            .map(|(i, _)| i)
            .unwrap_or(line.len());
        let line = line[..end].trim_end();
        if let Some(key) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            if !matches!(key, "patch" | "tweak" | "log" | "dll" | "mod") {
                return Err(unknown(key));
            }
            section = key;
            continue;
        }
        let (key, value) = line.split_once('=').ok_or_else(fail)?;
        let (key, value) = (key.trim(), value.trim());
        if !name_ok(key) || !seen.insert((section, key.to_lowercase())) {
            return Err(fail());
        }
        match section {
            "" if key == "game" => {
                if !game.matches(value) {
                    return Err("Pack targets another game / 整合包指定了其他游戏".into());
                }
            }
            "dll" => out.natives.push(dll(base, key, value)?),
            "mod" => out.package(key.into(), base, value, true)?,
            "patch" | "tweak" | "log" => {
                let setting = match (section, key) {
                    ("patch", "replace_save_filename" | "replace_seamless_coop_save_filename") => {
                        if !value.is_empty() {
                            save_name(value, true)?;
                            if key == "replace_save_filename" {
                                out.savefile = Some(value.into())
                            }
                        }
                        value.to_string()
                    }
                    ("patch", "patch_mem_heap_size") => {
                        value.parse::<u32>().map_err(|_| fail())?.to_string()
                    }
                    ("tweak", "cpu_affinity") if matches!(value, "0" | "1" | "2" | "3" | "4") => {
                        if game.id == "elden-ring" && matches!(value, "2" | "3" | "4") {
                            out.warnings.push("Check CPU compatibility for this affinity setting / 请先确认处理器兼容该调度策略".into())
                        }
                        value.to_string()
                    }
                    ("log", "log_level")
                        if matches!(
                            value,
                            "trace" | "debug" | "info" | "warn" | "error" | "off"
                        ) =>
                    {
                        value.to_string()
                    }
                    ("log", "console" | "log_file")
                    | (
                        "patch",
                        "skip_intro"
                        | "prevent_regulation_save_write"
                        | "patch_mem"
                        | "patch_mem_dedicated_heap"
                        | "boot_boost"
                        | "disable_arxan"
                        | "enable_ime",
                    ) => match value {
                        "1" | "true" | "yes" | "on" => "1".into(),
                        "0" | "false" | "no" | "off" => "0".into(),
                        _ => return Err(fail()),
                    },
                    _ => return Err(unknown(key)),
                };
                let settings = match section {
                    "patch" => &mut out.patch,
                    "log" => &mut out.log,
                    _ => &mut out.tweak,
                };
                settings.insert(key.into(), setting);
            }
            _ => return Err(unknown(key)),
        }
    }
    Ok(())
}

fn dll(base: &Path, label: &str, raw: &str) -> Result<Native> {
    let mut parts = raw.split('|');
    let head = parts.next().unwrap_or_default();
    let (value, symbol) = if let Some((path, sym)) = head
        .rsplit_once(':')
        .filter(|(p, _)| p.to_ascii_lowercase().ends_with(".dll"))
    {
        if !valid_symbol(sym) {
            return Err("Invalid DLL initializer / DLL 初始化函数名无效".into());
        }
        (path, Some(sym.to_owned()))
    } else {
        (head, None)
    };
    let path = files::resolve(base, value)?;
    if files::extension(&path) != "dll" || files::require_file(&path)? == 0 {
        return Err(format!("Invalid DLL: {value} / DLL 文件无效：{value}"));
    }
    let mut native = Native {
        label: label.into(),
        path,
        enabled: true,
        is_external: true,
        initializer: symbol,
        ..Default::default()
    };
    let mut timed = false;
    for part in parts {
        if let Some(after) = part.strip_prefix("after,").filter(|name| name_ok(name)) {
            if native.after.iter().any(|n| n == after) {
                return Err(unknown(part));
            }
            native.after.push(after.into());
            continue;
        }
        if timed {
            return Err("Conflicting DLL load conditions / DLL 加载时机冲突".into());
        }
        timed = true;
        match part {
            "early" => native.load_early = true,
            "data_ready" => native.data_ready = true,
            _ => {
                native.initializer_delay_ms = Some(
                    part.strip_prefix("delay,")
                        .and_then(|v| v.parse().ok())
                        .ok_or_else(|| unknown(part))?,
                )
            }
        }
    }
    Ok(native)
}

// Stable ordering plus YAFSML's three scheduling phases. Retain named "after"
// constraints in the INI and only move an entry when its prerequisites require it.
fn order(rows: &mut Vec<Native>) -> Result<()> {
    let by_name: HashMap<_, _> = rows
        .iter()
        .enumerate()
        .map(|(i, n)| (n.label.clone(), i))
        .collect();
    let mut dependents = vec![vec![]; rows.len()];
    let mut deps = vec![vec![]; rows.len()];
    let mut indegree = vec![0usize; rows.len()];
    for (i, item) in rows.iter().enumerate() {
        for key in &item.after {
            let j = *by_name
                .get(key)
                .ok_or_else(|| format!("Missing DLL dependency: {key} / 缺少 DLL 依赖：{key}"))?;
            dependents[j].push(i);
            deps[i].push(j);
            indegree[i] += 1;
        }
    }
    let mut ready: BTreeSet<usize> = (0..rows.len()).filter(|&i| indegree[i] == 0).collect();
    let mut result = Vec::new();
    while let Some(i) = ready.pop_first() {
        result.push(i);
        for &j in &dependents[i] {
            indegree[j] -= 1;
            if indegree[j] == 0 {
                ready.insert(j);
            }
        }
    }
    if result.len() != rows.len() {
        return Err("Cyclic DLL dependency / DLL 整合包存在循环依赖".into());
    }
    let mut phase = rows
        .iter()
        .map(|n| {
            if n.load_early {
                0
            } else if n.data_ready || n.initializer_delay_ms.is_some() {
                2
            } else {
                1
            }
        })
        .collect::<Vec<u8>>();
    for &i in result.iter().rev() {
        if phase[i] == 0 {
            for &j in &deps[i] {
                if phase[j] == 2 {
                    return Err(
                        "Early DLL requires a delayed DLL / 提前加载的 DLL 依赖延迟加载的 DLL"
                            .into(),
                    );
                }
                phase[j] = 0;
                rows[j].load_early = true;
            }
        }
    }
    for &i in &result {
        if phase[i] == 2 {
            for &j in &dependents[i] {
                phase[j] = 2;
            }
        }
    }
    result.sort_by_key(|&i| phase[i]);
    *rows = result
        .into_iter()
        .map(|i| std::mem::take(&mut rows[i]))
        .collect();
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct ModEngine2 {
    modengine: Options,
    extension: Extensions,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Options {
    debug: bool,
    disable_arxan: Option<bool>,
    log_level: Option<String>,
    external_dlls: Vec<String>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Extensions {
    mod_loader: Loader,
    #[serde(flatten)]
    extra: BTreeMap<String, toml::Value>,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Loader {
    enabled: bool,
    loose_params: bool,
    mods: Vec<Mod>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mod {
    name: Option<String>,
    path: String,
    enabled: Option<bool>,
}

fn me2(out: &mut Effective, path: &Path, base: &Path, text: &str, game: Game) -> Result<()> {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_lowercase();
    if let Some(name) = stem.strip_prefix("config_") {
        if !game.matches(name) && crate::GAMES.iter().any(|g| g.matches(name)) {
            return Err(
                "Mod Engine 2 file targets another game / Mod Engine 2 文件与当前游戏不匹配".into(),
            );
        }
    }
    let pack: ModEngine2 = toml::from_str(text).map_err(|e| {
        format!(
            "Invalid Mod Engine 2 TOML / Mod Engine 2 配置无效：{}",
            e.message()
        )
    })?;
    for (name, value) in pack.extension.extra {
        if value.get("enabled").and_then(|v| v.as_bool()) != Some(false) {
            return Err(unknown(&name));
        }
    }
    if pack.modengine.debug {
        out.log.insert("console".into(), "1".into());
    }
    if let Some(level) = pack.modengine.log_level {
        if !matches!(
            level.as_str(),
            "trace" | "debug" | "info" | "warn" | "error" | "off"
        ) {
            return Err(unknown("log_level"));
        }
        out.log.insert("log_level".into(), level);
    }
    if let Some(value) = pack.modengine.disable_arxan {
        out.patch
            .insert("disable_arxan".into(), u8::from(value).to_string());
    }
    for (i, path) in pack.modengine.external_dlls.into_iter().enumerate() {
        if !path.to_ascii_lowercase().ends_with(".dll") || path.contains('|') {
            return Err(unknown("external_dlls"));
        }
        out.natives.push(dll(base, &format!("dll{i}"), &path)?);
    }
    if pack.extension.mod_loader.enabled {
        if pack.extension.mod_loader.loose_params {
            return Err(unknown("loose_params"));
        }
        for (i, item) in pack.extension.mod_loader.mods.into_iter().enumerate() {
            if item.enabled == Some(false) {
                continue;
            }
            let name = item
                .name
                .filter(|name| name_ok(name))
                .unwrap_or_else(|| format!("mod{i}"));
            out.package(name, base, &item.path, true)?;
        }
    }
    Ok(())
}
