//! ME3 v1 is the canonical runtime format. v2 is accepted only for lossless
//! interchange. All file paths are relative to the profile that contains them.
use crate::{games::Game, storage::*};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

pub const LIMIT: u64 = 2 * 1024 * 1024;
pub const KINDS: [&str; 2] = ["packages", "natives"];
pub const RULES: [(&str, &str); 2] = [("load_after", "loadAfter"), ("load_before", "loadBefore")];
pub const OPTIONS: [&str; 6] = [
    "savefile",
    "start_online",
    "mem_patch",
    "mem_patch_heap_size",
    "debug_properties",
    "supports",
];
pub fn profile_text(p: &Path) -> Result<String> {
    let data = String::from_utf8(bytes(p, LIMIT)?)?;
    Ok(data.trim_start_matches('\u{feff}').to_owned())
}
pub fn check_length(raw: &str) -> Result<()> {
    ensure!(
        raw.len() as u64 <= LIMIT && !raw.contains('\0'),
        "Profile must be valid and under 2 MiB / 配置超过 2 MiB 或格式错误"
    );
    Ok(())
}
pub fn object(v: &mut Value) -> Result<&mut Map<String, Value>> {
    v.as_object_mut().context("Expected a table / 应为配置表")
}
pub fn list(v: &mut Value) -> Result<&mut Vec<Value>> {
    v.as_array_mut().context("Expected a list / 应为列表")
}
pub fn remove_key(v: &mut Value, key: &str) -> Option<Value> {
    v.as_object_mut().and_then(|m| m.remove(key))
}
pub fn base_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}
pub fn key(kind: &str) -> &'static str {
    if kind == "packages" { "source" } else { "path" }
}
pub fn identity<'a>(kind: &str, v: &'a Value) -> Result<&'a str> {
    if kind == "packages" {
        strval(&v["id"])
    } else {
        Ok(base_name(strval(&v["path"])?))
    }
}
fn alias(v: &Value) -> Result<&'static str> {
    Ok(match strval(v)?.to_lowercase().as_str() {
        "nightreign" | "nightrein" | "nr" => "nightreign",
        "eldenring" | "er" | "elden-ring" => "elden-ring",
        "sekiro" | "sdt" => "sekiro",
        "darksouls3" | "ds3" => "ds3",
        "armoredcore6" | "ac6" => "armoredcore6",
        _ => bail!("Unknown game in profile / 配置中的游戏名称无效"),
    })
}
fn convert_v2(doc: &mut Value) -> Result<()> {
    for k in ["package", "native", "packages", "natives"] {
        ensure!(doc.get(k).is_none(), "Ambiguous mixed v1/v2 profile")
    }
    if let Some(mut table) = remove_key(doc, "game") {
        for (k, v) in object(&mut table)? {
            ensure!(
                !matches!(
                    k.as_str(),
                    "mods" | "natives" | "packages" | "profileVersion" | "native" | "package"
                ) && doc.get(k).is_none_or(|existing| existing == v),
                "Conflicting v2 game field: {k}"
            );
            doc[&k] = v.clone()
        }
    }
    let mut mods = remove_key(doc, "mods").unwrap_or(json!({}));
    let mut ids = HashMap::new();
    let mut dlls = HashMap::new();
    let mut packages = HashSet::new();
    for (name, item) in object(&mut mods)? {
        ensure!(
            item.is_object() && !name.is_empty() && item.get("id").is_none_or(|v| v == name),
            "Conflicting v2 id: {name}"
        );
        let id = remove_key(item, "nmodm_original_id").unwrap_or_else(|| json!(name));
        ensure!(!strval(&id)?.is_empty(), "Empty v2 id");
        item["id"] = id;
        let path = strval(&item["path"])?;
        let dll = path.to_lowercase().ends_with(".dll");
        let runtime = if dll {
            base_name(path)
        } else {
            strval(&item["id"])?
        }
        .to_owned();
        if dll {
            ensure!(
                dlls.insert(runtime.to_lowercase(), runtime.clone())
                    .is_none(),
                "Ambiguous DLL filename / DLL 文件名重复"
            )
        } else {
            ensure!(
                packages.insert(runtime.to_lowercase()),
                "Ambiguous v2 package ID"
            )
        }
        ids.insert(name.clone(), (dll, runtime));
    }
    doc["packages"] = json!([]);
    doc["natives"] = json!([]);
    for (name, item) in object(&mut mods)? {
        let dll = ids[name].0;
        for (k, _) in RULES {
            if let Some(rules) = item.get_mut(k) {
                for dep in list(rules)? {
                    let id = strval(&dep["id"])?;
                    let by_file = if dll {
                        dlls.get(&id.to_lowercase())
                    } else {
                        None
                    };
                    if let Some((kind, runtime)) = ids.get(id) {
                        ensure!(
                            *kind == dll && by_file.is_none_or(|x| x == runtime),
                            "Cross-kind or ambiguous dependency / 依赖类型不兼容"
                        );
                        dep["id"] = json!(runtime)
                    } else if let Some(file) = by_file {
                        dep["id"] = json!(file)
                    }
                }
            }
        }
        list(&mut doc[if dll { "natives" } else { "packages" }])?.push(item.take());
    }
    doc["profileVersion"] = json!("v1");
    Ok(())
}
pub fn parse(s: &str, game: &Game) -> Result<Value> {
    check_length(s)?;
    let mut doc: Value = toml::from_str(s).context("Invalid ME3 TOML / ME3 配置语法错误")?;
    ensure!(doc.is_object(), "Invalid profile");
    if doc["profileVersion"] == "v2" {
        convert_v2(&mut doc)?;
        if let Some(v) = doc.get("launch") {
            ensure!(alias(v)? == game.base.id, "Wrong v2 launch target")
        }
    } else {
        ensure!(
            doc.get("profileVersion").is_none_or(|x| x == "v1") && doc.get("mods").is_none(),
            "Unsupported or mixed Profile version / 不支持的配置版本"
        );
        doc["profileVersion"] = json!("v1");
    }
    for kind in KINDS {
        if let Some(items) = remove_key(&mut doc, kind.trim_end_matches('s')) {
            ensure!(doc.get(kind).is_none(), "Ambiguous profile section");
            doc[kind] = items;
        }
        if doc.get(kind).is_none() {
            doc[kind] = json!([])
        }
        for item in list(&mut doc[kind])? {
            if item.is_string() {
                *item = json!({"path":item.take()})
            }
            ensure!(item.is_object(), "Invalid {kind} entry");
            if kind == "packages"
                && let Some(source) = remove_key(item, "source")
            {
                ensure!(
                    item.get("path").is_none_or(|v| v == &source),
                    "Conflicting path and source"
                );
                item["path"] = source;
            }
            let path = strval(&item["path"])?;
            ensure!(
                !path.is_empty() && path.len() < 32768 && !path.contains(char::is_control),
                "Empty or invalid path"
            );
            if let Some(id) = item.get("id") {
                ensure!(id.is_string(), "Invalid package identifier")
            }
            for name in ["enabled", "optional", "load_early"] {
                ensure!(
                    item.get(name).is_none_or(Value::is_boolean),
                    "Invalid {kind}.{name}"
                )
            }
            if kind == "natives" {
                if let Some(init) = item.get_mut("initializer") {
                    if init.is_string() {
                        *init = json!({"function":init.take()})
                    }
                    ensure!(
                        object(init)?.len() == 1
                            && (init["function"].is_string()
                                || (init["delay"].as_object().is_some_and(|v| v.len() == 1)
                                    && init["delay"]["ms"].as_u64().is_some())),
                        "Invalid DLL initializer"
                    );
                }
                ensure!(
                    item.get("finalizer").is_none_or(Value::is_string),
                    "Invalid finalizer"
                )
            }
            for (field, _) in RULES {
                if let Some(values) = item.get_mut(field) {
                    for dep in list(values)? {
                        ensure!(!strval(&dep["id"])?.is_empty(), "Invalid dependency");
                        if dep.get("optional").is_none() {
                            dep["optional"] = json!(false)
                        }
                        ensure!(dep["optional"].is_boolean(), "Invalid optional flag")
                    }
                }
            }
        }
    }
    if let Some(supports) = doc.get("supports") {
        let supports = supports.as_array().context("Invalid supports")?;
        let mut matches = supports.is_empty();
        for item in supports {
            matches |= alias(&item["game"])? == game.base.id;
            ensure!(
                item.get("since").is_none_or(Value::is_string),
                "Invalid game version"
            );
        }
        ensure!(
            matches,
            "Profile belongs to another game / 方案与当前游戏不匹配"
        );
    }
    if let Some(save) = doc.get("savefile") {
        let name = strval(save)?;
        if !name.is_empty() {
            leaf(name)?;
            ensure!(
                !name.starts_with(['.', ' ']) && name.encode_utf16().count() <= 128,
                "Invalid save filename"
            )
        }
    }
    for f in ["start_online", "disable_arxan", "mem_patch"] {
        ensure!(doc.get(f).is_none_or(Value::is_boolean), "Invalid {f}")
    }
    ensure!(
        doc.get("mem_patch_heap_size")
            .is_none_or(|n| n.as_u64().is_some()),
        "Invalid memory size"
    );
    if let Some(debug) = doc.get("debug_properties") {
        fn valid(x: &Value) -> bool {
            x.is_boolean()
                || x.is_string()
                || x.is_number()
                || x.as_object().is_some_and(|m| m.values().all(valid))
        }
        ensure!(debug.is_object() && valid(debug), "Invalid debug settings")
    }
    Ok(doc)
}
pub fn render(v: &Value) -> Result<String> {
    let s = toml::to_string_pretty(v)?;
    check_length(&s)?;
    Ok(s)
}
pub fn v2(doc: &Value, game: &Game) -> Result<String> {
    let mut target = doc.clone();
    for k in ["profileVersion", "packages", "natives"] {
        remove_key(&mut target, k);
    }
    let mut table = json!({});
    let mut names = HashSet::new();
    let mut alias = HashMap::new();
    for k in KINDS {
        let native = k == "natives";
        for src in fields(doc, k)? {
            let mut item = src.clone();
            let file = base_name(strval(&src["path"])?);
            ensure!(
                file.to_lowercase().ends_with(".dll") == native,
                "Cannot translate entry to v2"
            );
            let original = src["id"].as_str().unwrap_or(file);
            let stem = if native && src.get("id").is_none() {
                &file[..file.len() - 4]
            } else {
                original
            };
            let base = stem.replace('.', "_");
            ensure!(
                !base.is_empty()
                    && !matches!(base.as_str(), "__proto__" | "prototype" | "constructor")
                    && src.get("nmodm_original_id").is_none(),
                "Reserved v2 identifier"
            );
            let mut name = base.clone();
            let mut n = 1;
            while !names.insert(name.to_lowercase()) {
                n += 1;
                name = format!("{base}_{n}")
            }
            if !native {
                ensure!(
                    alias.insert(original.to_owned(), name.clone()).is_none(),
                    "Ambiguous v2 key"
                )
            }
            if src.get("id").is_some() && original != name {
                remove_key(&mut item, "id");
                item["nmodm_original_id"] = json!(original);
            }
            table[&name] = item;
        }
    }
    for name in alias.values() {
        for (field, _) in RULES {
            if let Some(deps) = table[name].get_mut(field) {
                for d in list(deps)? {
                    if let Some(n) = alias.get(strval(&d["id"])?) {
                        d["id"] = json!(n)
                    }
                }
            }
        }
    }
    let output = render(&json!({"profileVersion":"v2","game":target,"mods":table}))?;
    let check = parse(&output, game)?;
    for k in KINDS {
        ensure!(
            fields(&check, k)?.len() == fields(doc, k)?.len(),
            "Lossy v2 translation"
        );
        for (a, b) in fields(doc, k)?.iter().zip(fields(&check, k)?) {
            let mut b = b.clone();
            if a.get("id").is_none() {
                remove_key(&mut b, "id");
            }
            ensure!(a == &b, "Lossy v2 translation / 转换会丢失设置");
        }
    }
    Ok(output)
}
pub fn resolve(base: &Path, s: &str) -> Result<PathBuf> {
    let p = Path::new(s);
    if p.is_absolute() {
        absolute(p)?;
        return Ok(p.to_path_buf());
    }
    let mut out = base.to_owned();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => ensure!(out.pop(), "Mod path escapes drive root"),
            Component::Normal(n) => out.push(leaf(n.to_str().context("Invalid file name")?)?),
            _ => bail!("Network and device paths are not supported"),
        }
    }
    absolute(&out)?;
    Ok(out)
}
pub fn relative_to(file: &Path, base: &Path) -> String {
    let diff = pathdiff::diff_paths(file, base).unwrap_or_else(|| file.to_owned());
    if diff.as_os_str().is_empty() {
        ".".into()
    } else {
        diff.to_string_lossy().replace('\\', "/")
    }
}
pub fn relocate(doc: &mut Value, from: &Path, to: &Path) -> Result<()> {
    for k in KINDS {
        for item in list(&mut doc[k])? {
            let s = strval(&item["path"])?;
            if Path::new(s).is_absolute() {
                absolute(Path::new(s))?;
                continue;
            }
            item["path"] = json!(relative_to(&resolve(from, s)?, to));
        }
    }
    Ok(())
}
pub fn path_for(mods: &Path, kind: &str, item: &Value) -> Result<PathBuf> {
    let s = strval(&item[key(kind)])?;
    if item["isExternal"].as_bool().context("Invalid mod origin")? {
        let p = PathBuf::from(s);
        absolute(&p)?;
        Ok(p)
    } else {
        Ok(mods.join(relative(s)?))
    }
}
pub fn rules(item: &Value, key: &str) -> Result<Vec<(String, bool)>> {
    let Some(array) = item.get(key) else {
        return Ok(vec![]);
    };
    array
        .as_array()
        .context("Invalid load rules")?
        .iter()
        .map(|d| {
            let name = strval(&d["id"])?;
            ensure!(
                !name.is_empty() && d.get("optional").is_none_or(Value::is_boolean),
                "Invalid dependency"
            );
            Ok((name.to_string(), d["optional"] == true))
        })
        .collect()
}
pub fn order<'a>(kind: &str, rows: &'a [Value], strict: bool) -> Result<Vec<&'a Value>> {
    let enabled: Vec<_> = rows.iter().filter(|x| x["enabled"] == true).collect();
    let ids = enabled
        .iter()
        .map(|x| identity(kind, x).map(String::from))
        .collect::<Result<Vec<_>>>()?;
    let names: HashSet<_> = ids.iter().map(|n| n.to_lowercase()).collect();
    ensure!(
        names.len() == ids.len(),
        "Duplicate active Mod / 已启用同名 Mod 或 DLL"
    );
    let exact: HashSet<_> = ids.iter().map(String::as_str).collect();
    let collect = |field: &str| -> Result<Vec<Vec<(String, bool)>>> {
        let mut all = vec![];
        for v in &enabled {
            let mut r = rules(v, field)?;
            if !strict {
                r.retain(|(id, _)| exact.contains(id.as_str()));
            }
            all.push(r);
        }
        Ok(all)
    };
    let indexes = nmodm_order::me3_order(&ids, &collect("loadAfter")?, &collect("loadBefore")?)
        .map_err(anyhow::Error::msg)?;
    Ok(indexes.into_iter().map(|i| enabled[i]).collect())
}
fn local_path<'a>(path: &'a Path, mods: &Path) -> Option<&'a Path> {
    let mut child = path.components();
    for ancestor in mods.components() {
        if ancestor.as_os_str().to_string_lossy().to_lowercase()
            != child.next()?.as_os_str().to_string_lossy().to_lowercase()
        {
            return None;
        }
    }
    let rel = child.as_path();
    (!rel.as_os_str().is_empty()).then_some(rel)
}
pub fn from_doc(doc: &Value, base: &Path, mods: &Path) -> Result<Value> {
    let mut state = json!({"packages":[],"natives":[]});
    for kind in KINDS {
        let mut seen = HashSet::new();
        for item in fields(doc, kind)? {
            let path = resolve(base, strval(&item["path"])?)?;
            ensure!(
                seen.insert(path_key(&path)),
                "Duplicate Mod path / 重复的 Mod 路径"
            );
            let local = local_path(&path, mods);
            let value = local
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|| path.display().to_string());
            let mut row = json!({"enabled":item["enabled"]!=false,"isExternal":local.is_none()});
            row[key(kind)] = json!(value);
            if kind == "packages" {
                row["id"] = item
                    .get("id")
                    .filter(|id| *id != "")
                    .cloned()
                    .unwrap_or(json!(path))
            } else {
                if let Some(v) = item["initializer"].get("function") {
                    row["initializer"] = v.clone()
                }
                if let Some(v) = item["initializer"]["delay"].get("ms") {
                    row["initializerDelayMs"] = v.clone()
                }
                for (k, name) in [
                    ("load_early", "loadEarly"),
                    ("optional", "optional"),
                    ("finalizer", "finalizer"),
                ] {
                    if let Some(v) = item.get(k) {
                        row[name] = v.clone()
                    }
                }
            }
            for (k, name) in RULES.into_iter().chain([("comment", "comment")]) {
                if let Some(v) = item.get(k) {
                    row[name] = v.clone()
                }
            }
            list(&mut state[kind])?.push(row);
        }
    }
    Ok(state)
}
pub fn initializer(item: &Value) -> Result<Option<Value>> {
    if let Some(ms) = item.get("initializerDelayMs") {
        ensure!(
            ms.as_u64().is_some() && item.get("initializer").is_none(),
            "Invalid initializer delay"
        );
        Ok(Some(json!({"delay":{"ms":ms}})))
    } else if let Some(func) = item.get("initializer") {
        Ok(Some(json!({"function":strval(func)?})))
    } else {
        Ok(None)
    }
}
pub fn merge_document(doc: &mut Value, state: &Value, base: &Path, mods: &Path) -> Result<()> {
    for kind in KINDS {
        let mut previous = HashMap::new();
        for item in fields(doc, kind)? {
            let path = resolve(base, strval(&item["path"])?)?;
            ensure!(
                previous.insert(path_key(&path), item.clone()).is_none(),
                "Duplicate Mod path / 重复的 Mod 路径"
            );
        }
        let mut next = vec![];
        for row in fields(state, kind)? {
            let path = path_for(mods, kind, row)?;
            let old = previous.remove(&path_key(&path));
            let mut item = old.clone().unwrap_or(json!({}));
            // An imported path can coincide with a local file. Matching is
            // explicit, and bindings::bind clears this marker when approved.
            ensure!(
                item["nmodm_pending"] != true || row["enabled"] != true,
                "Match this item under Profiles before enabling it / 请先在方案的资源匹配页确认此项"
            );
            item["path"] = json!(relative_to(&path, base));
            item["enabled"] = row["enabled"].clone();
            if kind == "packages" {
                if old.is_none() || item.get("id").is_some() {
                    item["id"] = row["id"].clone()
                }
            } else {
                if let Some(i) = initializer(row)? {
                    item["initializer"] = i
                } else {
                    remove_key(&mut item, "initializer");
                }
                for (key, name) in [
                    ("load_early", "loadEarly"),
                    ("optional", "optional"),
                    ("finalizer", "finalizer"),
                ] {
                    if let Some(v) = row.get(name) {
                        item[key] = v.clone()
                    } else {
                        remove_key(&mut item, key);
                    }
                }
            }
            for (k, name) in RULES {
                if row.get(name).is_none() {
                    remove_key(&mut item, k);
                    continue;
                }
                item[k] = Value::Array(
                    rules(row, name)?
                        .into_iter()
                        .map(|(id, optional)| json!({"id":id,"optional":optional}))
                        .collect(),
                );
            }
            if row.get("comment").is_some() {
                item["comment"] = row["comment"].clone()
            }
            next.push(item);
        }
        doc[kind] = Value::Array(next);
    }
    Ok(())
}
