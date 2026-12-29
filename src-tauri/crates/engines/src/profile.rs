//! ME3 v1 profile validation. The selected source profile is never rewritten.
use crate::{
    files,
    packs::{save_name, valid_symbol, Effective, Native},
    zip_source, Engine, Game, Result,
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
struct Profile {
    #[serde(rename = "profileVersion")]
    version: String,
    #[serde(default)]
    supports: Vec<Support>,
    #[serde(default, alias = "native")]
    natives: Vec<Entry>,
    #[serde(default, alias = "package")]
    packages: Vec<Entry>,
    savefile: Option<String>,
    #[serde(default)]
    savefile_exts: Vec<String>,
    start_online: Option<bool>,
    disable_arxan: Option<bool>,
    #[serde(alias = "patch_mem")]
    mem_patch: Option<bool>,
    mem_patch_heap_size: Option<u32>,
    #[serde(default)]
    debug_properties: BTreeMap<String, toml::Value>,
    #[serde(flatten)]
    extra: BTreeMap<String, toml::Value>,
}
#[derive(Deserialize)]
struct Support {
    game: String,
    since: Option<String>,
}

#[derive(Deserialize)]
struct Rule {
    id: String,
    optional: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Initializer {
    Function(String),
    Delay { ms: u32 },
}

#[derive(Deserialize)]
struct Entry {
    id: Option<String>,
    #[serde(alias = "source")]
    path: String,
    enabled: Option<bool>,
    optional: Option<bool>,
    load_early: Option<bool>,
    initializer: Option<Initializer>,
    finalizer: Option<String>,
    #[serde(default)]
    load_after: Vec<Rule>,
    #[serde(default)]
    load_before: Vec<Rule>,
    #[serde(flatten)]
    extra: BTreeMap<String, toml::Value>,
}

fn incompatible(name: &str) -> String {
    let name = name.chars().take(100).collect::<String>();
    format!("Keep ME3 for this option: {name} / 该选项无法转换，请改用 ME3：{name}")
}

struct Row {
    id: String,
    item: Entry,
    path: PathBuf,
}

impl Row {
    fn phase(&self, yaf: bool) -> u8 {
        if self.item.load_early == Some(true) {
            0
        } else if yaf && matches!(self.item.initializer, Some(Initializer::Delay { .. })) {
            2
        } else {
            1
        }
    }
}

fn sorted(
    items: Vec<Entry>,
    base: &Path,
    native: bool,
    yaf: bool,
    out: &mut Effective,
) -> Result<Vec<Row>> {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let enabled = item.enabled != Some(false);
        let (raw, zip) = if native {
            (item.path.as_str(), None)
        } else {
            zip_source::split(&item.path)?
        };
        let path = files::resolve(base, raw)?;
        let info = files::inspect(&path)?;
        if info.is_none() {
            if !enabled {
                continue;
            }
            if native && item.optional == Some(true) {
                out.warnings.push(format!(
                    "Optional DLL not installed: {0} / 已跳过未安装的可选 DLL：{0}",
                    path.display()
                ));
                continue;
            }
            return Err(files::missing(&path));
        }
        if enabled {
            if let Some(key) = item.extra.keys().next().filter(|_| yaf) {
                return Err(incompatible(key));
            }
            if native
                && (files::extension(&path) != "dll"
                    || !info.is_some_and(|s| s.is_file() && s.len() > 0))
            {
                return Err(format!("Invalid DLL / DLL 文件无效：{}", path.display()));
            }
            if !native && zip.is_some() && !yaf {
                return Err("ZIP mounts require YAFSML / 直接加载 ZIP 资源请选用 YAFSML".into());
            }
            if !native
                && (item.initializer.is_some()
                    || item.finalizer.is_some()
                    || item.load_early.is_some())
            {
                return Err("DLL options on an asset directory / 资源目录上配置了 DLL 选项".into());
            }
        }
        let id = if native {
            path.file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| files::invalid_path(&path))?
                .to_string()
        } else {
            item.id.clone().unwrap_or_else(|| item.path.clone())
        };
        if !seen.insert(id.to_lowercase()) {
            return Err(format!("Duplicate profile entry / 配置项重复：{id}"));
        }
        rows.push(Row { id, item, path });
    }
    let extract = |rules: &[Rule]| {
        rules
            .iter()
            .map(|d| (d.id.clone(), d.optional))
            .collect::<Vec<_>>()
    };
    let ids = rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>();
    let after = rows
        .iter()
        .map(|row| extract(&row.item.load_after))
        .collect::<Vec<_>>();
    let before = rows
        .iter()
        .map(|row| extract(&row.item.load_before))
        .collect::<Vec<_>>();
    let order = nmodm_order::me3_order(&ids, &after, &before)?;
    let by_id: HashMap<_, _> = rows.iter().map(|row| (row.id.as_str(), row)).collect();
    for row in rows.iter().filter(|r| r.item.enabled != Some(false)) {
        for (edge, after) in row
            .item
            .load_after
            .iter()
            .map(|d| (d, true))
            .chain(row.item.load_before.iter().map(|d| (d, false)))
        {
            if let Some(other) = by_id.get(edge.id.as_str()) {
                if other.item.enabled == Some(false) {
                    if edge.optional {
                        continue;
                    }
                    return Err(format!(
                        "Required mod disabled / 需要先启用依赖：{}",
                        edge.id
                    ));
                }
                let (a, b) = if after { (*other, row) } else { (row, *other) };
                if native && a.phase(yaf) > b.phase(yaf) {
                    return Err(format!(
                        "Conflicting DLL order / DLL 加载时机与依赖冲突：{} → {}",
                        a.id, b.id
                    ));
                }
            }
        }
    }
    let mut rows = rows.into_iter().map(Some).collect::<Vec<_>>();
    let mut ordered = order
        .into_iter()
        .filter_map(|i| rows[i].take())
        .filter(|row| row.item.enabled != Some(false))
        .collect::<Vec<_>>();
    if native {
        ordered.sort_by_key(|row| row.phase(yaf));
    }
    Ok(ordered)
}

pub fn convert(text: &str, base: &Path, game: Game, engine: Engine) -> Result<Effective> {
    let profile: Profile = toml::from_str(text)
        .map_err(|e| format!("Invalid ME3 profile / ME3 配置无效：{}", e.message()))?;
    if profile.version != "v1" || profile.extra.contains_key("mods") {
        return Err("Import this profile as ME3 v1 first / 请先将方案导入为 ME3 v1 格式".into());
    }
    if (!profile.supports.is_empty() && !profile.supports.iter().any(|s| game.matches(&s.game)))
        || profile
            .supports
            .iter()
            .any(|s| !crate::GAMES.iter().any(|g| g.matches(&s.game)))
    {
        return Err("Profile targets a different game / 该配置方案与当前游戏不匹配".into());
    }
    let yaf = engine == Engine::Yafsml;
    let mut out = Effective {
        savefile: profile.savefile,
        start_online: profile.start_online,
        mem_patch: profile.mem_patch,
        mem_patch_heap_size: profile.mem_patch_heap_size,
        ..Default::default()
    };
    if let Some(name) = &out.savefile {
        save_name(name, yaf)?;
        if name.starts_with('.') || name.encode_utf16().count() > 128 {
            return Err("Invalid ME3 save filename / ME3 存档文件名无效".into());
        }
        out.patch
            .insert("replace_save_filename".into(), name.clone());
    }
    if yaf {
        if let Some(k) = profile.extra.keys().next() {
            return Err(incompatible(k));
        }
        if profile.start_online == Some(true) {
            return Err(incompatible("start_online"));
        }
        if !profile.savefile_exts.is_empty() {
            return Err(incompatible("savefile_exts"));
        }
        if !profile.debug_properties.is_empty() {
            return Err(incompatible("debug_properties"));
        }
        if profile
            .supports
            .iter()
            .any(|s| game.matches(&s.game) && s.since.is_some())
        {
            out.warnings.push(
                "Check the minimum game version before launch / 请确认游戏满足配置中的最低版本要求"
                    .into(),
            );
        }
        for (key, val) in [
            ("patch_mem", profile.mem_patch),
            ("disable_arxan", profile.disable_arxan),
        ] {
            if let Some(flag) = val {
                out.patch.insert(key.into(), u8::from(flag).to_string());
            }
        }
        if let Some(size) = profile.mem_patch_heap_size {
            out.patch
                .insert("patch_mem_heap_size".into(), size.to_string());
        }
    }
    for row in sorted(profile.packages, base, false, yaf, &mut out)? {
        out.package(row.id, base, &row.item.path, yaf)?;
    }
    for (i, row) in sorted(profile.natives, base, true, yaf, &mut out)?
        .into_iter()
        .enumerate()
    {
        if yaf && row.item.finalizer.is_some() {
            return Err(incompatible("finalizer"));
        }
        let mut native = Native {
            label: format!("dll{i}"),
            path: row.path,
            enabled: true,
            is_external: true,
            load_early: row.item.load_early.unwrap_or_default(),
            optional: row.item.optional.unwrap_or_default(),
            finalizer: row.item.finalizer,
            ..Default::default()
        };
        match row.item.initializer {
            Some(Initializer::Function(name)) => {
                if yaf && !valid_symbol(&name) {
                    return Err(incompatible("initializer.function"));
                }
                native.initializer = Some(name);
            }
            Some(Initializer::Delay { ms }) => {
                if yaf && native.load_early {
                    return Err(incompatible("load_early + delay"));
                }
                native.initializer_delay_ms = Some(ms);
            }
            None => {}
        }
        out.natives.push(native);
    }
    out.check_duplicates()?;
    Ok(out)
}
