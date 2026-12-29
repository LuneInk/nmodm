use crate::{
    codec::*,
    games::{Profile, display},
    inventory, settings,
    storage::*,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn path(p: &Profile, id: &str) -> Result<PathBuf> {
    Ok(p.ws.join("presets").join(format!("{}.json", uid(id)?)))
}
fn read_preset(p: &Profile, id: &str, listing: bool) -> Result<Value> {
    let raw = profile_text(&path(p, id)?)?;
    let mut v: Value = serde_json::from_str(&raw)?;
    ensure!(
        v["version"] == 1
            && v["gameId"] == p.game.id
            && v["id"] == id
            && v["name"].is_string()
            && v["createdAt"].is_string()
            && v.get("description").is_none_or(Value::is_string),
        "Invalid preset, original preserved / 预设无效，原文件已保留"
    );
    if let Some(folder) = v.get("modsRoot") {
        absolute(Path::new(strval(folder)?))?
    } else {
        v["modsRoot"] = json!(p.default_mods)
    }
    let other = !same(Path::new(strval(&v["modsRoot"])?), &p.mods);
    ensure!(
        listing || !other,
        "Change to the matching Mods directory / 请先切换到预设对应的 Mod 目录"
    );
    inventory::validate(&v["state"], p)?;
    v["differentRoot"] = json!(other);
    v["revision"] = json!(digest(raw));
    if v.get("description").is_none() {
        v["description"] = json!("")
    }
    for k in KINDS {
        v[k] = json!(
            fields(&v["state"], k)?
                .iter()
                .filter(|e| e["enabled"] == true)
                .count()
        )
    }
    Ok(v)
}
fn summary(mut v: Value) -> Value {
    remove_key(&mut v, "state");
    v
}
fn names(folder: &Path, ext: &str) -> Result<Vec<String>> {
    if !exists(folder)? {
        return Ok(vec![]);
    }
    let mut out = vec![];
    for file in fs::read_dir(folder)?.take(20000) {
        let f = file?;
        if !f.file_type()?.is_file() || is_link(&f.metadata()?) {
            continue;
        }
        let name = f.file_name().to_string_lossy().to_string();
        if leaf(&name).is_ok() && name.to_ascii_lowercase().ends_with(ext) {
            ensure!(out.len() < 2048, "Too many presets / 预设过多");
            out.push(name[..name.len() - ext.len()].to_owned());
        }
    }
    out.sort();
    Ok(out)
}
fn listing(p: &Profile) -> Result<Value> {
    let mut presets = vec![];
    for id in names(&p.ws.join("presets"), ".json")? {
        if uid(&id).is_err() {
            continue;
        }
        presets.push(read_preset(p,&id,true).map(summary).unwrap_or_else(|_|json!({"id":id,"name":format!("{id}.json"),"createdAt":"","packages":0,"natives":0,"unreadable":true})));
    }
    presets.sort_by(|a, b| b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
    Ok(json!(presets))
}
fn fingerprint(state: &Value) -> Result<Value> {
    let mut out = inventory::empty();
    for k in KINDS {
        let items: Vec<_> = fields(state, k)?
            .iter()
            .filter(|e| e["enabled"] == true)
            .collect();
        let ids = items
            .iter()
            .map(|e| identity(k, e))
            .collect::<Result<HashSet<_>>>()?;
        for e in items {
            let mut row = json!([strval(&e[key(k)])?.replace('\\', "/"), e["isExternal"]]);
            if k == "packages" {
                list(&mut row)?.push(e["id"].clone())
            } else {
                list(&mut row)?.extend([
                    json!(e["optional"] == true),
                    json!(e["loadEarly"] == true),
                    json!(e["initializer"].as_str().unwrap_or_default()),
                    e["initializerDelayMs"].clone(),
                    json!(e["finalizer"].as_str().unwrap_or_default()),
                ])
            }
            for (_, name) in RULES {
                let mut deps = rules(e, name)?;
                deps.retain(|(id, _)| ids.contains(id.as_str()));
                deps.sort();
                deps.dedup();
                list(&mut row)?.push(json!(deps));
            }
            list(&mut out[k])?.push(row);
        }
    }
    Ok(out)
}
fn editor(p: &Profile, id: &Value) -> Result<Value> {
    let saved = if id.is_null() {
        json!({"name":"","description":"","state":inventory::empty()})
    } else {
        read_preset(p, strval(id)?, false)?
    };
    let current = inventory::scan(p)?;
    let mut additions = vec![];
    for k in KINDS {
        for row in fields(&current, k)? {
            let mut entry = row.clone();
            entry["enabled"] = json!(false);
            additions.push((k, entry));
        }
    }
    let state = inventory::combine(p, &saved["state"], additions)?;
    let matches =
        !id.is_null() && fingerprint(&saved["state"])? == fingerprint(&inventory::read_state(p)?)?;
    Ok(
        json!({"id":id,"name":saved["name"],"description":saved["description"],"revision":saved["revision"],"state":state,"matchesActiveProfile":matches}),
    )
}
fn clean(p: &Profile, state: &Value, old: &Value) -> Result<Value> {
    inventory::validate(state, p)?;
    let mut result = state.clone();
    let inv = inventory::scan(p)?;
    for k in KINDS {
        let mut known = HashSet::new();
        for v in fields(&inv, k)?
            .iter()
            .chain(old[k].as_array().into_iter().flatten())
        {
            known.insert(inventory::fullkey(p, k, v)?);
        }
        for item in list(&mut result[k])? {
            ensure!(
                known.contains(&inventory::fullkey(p, k, item)?),
                "Use the local library to add files / 请先在 Mod 管理中添加文件"
            );
            remove_key(item, "missing");
        }
        order(k, fields(&result, k)?, false)?;
    }
    Ok(result)
}
fn store(p: &Profile, draft: &Value) -> Result<Value> {
    let name = display(strval(&draft["name"])?.trim(), 80)?;
    let description = strval(&draft["description"])?;
    ensure!(description.chars().count() <= 2000, "Description too long");
    let existing = !draft["id"].is_null();
    let prior = if existing {
        read_preset(p, strval(&draft["id"])?, false)?
    } else {
        json!({"id":Uuid::new_v4(),"createdAt":now()})
    };
    if existing {
        ensure!(
            draft["revision"] == prior["revision"],
            "Preset changed / 预设已变更，请刷新"
        )
    }
    let id = strval(&prior["id"])?;
    let data = clean(p, &draft["state"], &prior["state"])?;
    let mut v = json!({"version":1,"gameId":p.game.id,"id":id,"createdAt":prior["createdAt"],"name":name,"description":description.trim(),"state":data});
    if !same(&p.mods, &p.default_mods) {
        v["modsRoot"] = json!(p.mods)
    }
    let file = path(p, id)?;
    let bytes = encode(&v)?;
    ensure!(bytes.len() <= LIMIT as usize, "Preset exceeds 2 MiB");
    if existing {
        ensure!(
            prior["revision"] == digest(profile_text(&file)?),
            "Preset changed / 预设已变更"
        )
    } else {
        ensure!(!exists(&file)?, "File already exists")
    }
    commit(&p.root, vec![content(file, bytes)])?;
    Ok(summary(read_preset(p, id, false)?))
}
pub fn action(p: &Profile, op: &str, value: &Value, revision: &Value) -> Result<Value> {
    ensure!(!p.night(), "Use Nightreign presets");
    match op {
        "list" => listing(p),
        "editor" => editor(p, value),
        "write" => store(p, value),
        "save" => store(
            p,
            &json!({"name":value,"description":"","state":inventory::read_state(p)?}),
        ),
        "delete" | "apply" => {
            let id = strval(value)?;
            let rev = inventory::revision(p)?;
            let draft = editor(p, value)?;
            ensure!(
                revision == &draft["revision"],
                "Preset changed / 预设已变更，请刷新"
            );
            if op == "delete" {
                commit(&p.root, vec![(path(p, id)?, None)])?;
                return Ok(Value::Null);
            }
            inventory::save(p, &draft["state"], &rev)?;
            Ok(draft["name"].clone())
        }
        _ => bail!("Invalid preset operation"),
    }
}

/// Launching is deliberately separate from applying a preset. Neither an
/// unsuccessful launch nor a successful one should replace the active profile.
pub fn prepare(p: &mut Profile, id: &str, revision: &str) -> Result<(String, Option<Value>)> {
    let preset = if p.night() {
        legacy(p, id)?
    } else {
        read_preset(p, id, false)?
    };
    ensure!(
        preset["revision"] == revision,
        "Preset changed / 预设已改变，请刷新"
    );
    let name = strval(&preset["name"])?.to_owned();
    if p.night() {
        ensure!(
            preset["available"] == true,
            "Missing dependencies / 缺少依赖 {}",
            preset["missingDeps"]
        );
        if preset["filename"].is_string() {
            p.path = PathBuf::from(strval(&preset["filePath"])?);
            ensure!(
                digest(bytes(&p.path, LIMIT)?) == revision,
                "Preset changed / 预设已改变，请刷新"
            );
        } else {
            // A 1.x JSON preset only stores metadata and launch switches.
            // Select its original default TOML for this launch, never the active named profile.
            *p = p.game.profile("default")?;
        }
        return Ok((name, preset.get("params").cloned()));
    }
    let state = &preset["state"];
    p.launch_source = Some(if p.managed() {
        let mut doc = parse(&profile_text(&p.path)?, p)?;
        merge_document(
            &mut doc,
            state,
            p.path.parent().context("Missing profile folder")?,
            &p.mods,
        )?;
        render(&doc)?
    } else {
        inventory::read_state(p)?;
        inventory::render_default(p, state)?
    });
    Ok((name, None))
}

pub fn revision(p: &Profile, id: &str) -> Result<String> {
    let data = if p.night() {
        legacy(p, id)?
    } else {
        read_preset(p, id, false)?
    };
    Ok(strval(&data["revision"])?.to_owned())
}

fn legacy_file(p: &Profile, id: &str) -> Result<PathBuf> {
    ensure!(
        !id.contains("..") && !id.starts_with('.'),
        "Invalid preset name"
    );
    Ok(p.mods.join("list").join(format!("{}.me3", leaf(id)?)))
}
fn old_file(p: &Profile, id: &str) -> Result<PathBuf> {
    Ok(p.root.join("presets").join(format!("{}.json", leaf(id)?)))
}
const STALE: &str = "The preset or its default profile changed. Refresh and try again. / 预设或其默认方案已改变，请刷新后重试。";
const SHADOWED: &str = "A .me3 and a 1.x JSON preset share this name. Move or rename the JSON file in presets before renaming or deleting the .me3. / 同时存在同名 .me3 和旧版 JSON 预设。请先移动或重命名 presets 目录中的 JSON 文件，再改名或删除 .me3。";

fn legacy_version(p: &Profile, modern: bool, hash: &str) -> Result<String> {
    if modern {
        return Ok(hash.to_owned());
    }
    let default = p.game.profile("default")?;
    let stamp = inventory::revision(&default)?;
    Ok(digest(format!("nightreign-json-v1\0{hash}\0{stamp}")))
}
fn metadata<'a>(raw: &'a str, key: &str) -> Option<&'a str> {
    raw.lines()
        .filter_map(|l| l.trim_start().strip_prefix('#'))
        .filter_map(|l| l.trim_start().strip_prefix(key))
        .find_map(|l| l.trim_start().strip_prefix(':').map(str::trim))
        .filter(|s| !s.is_empty())
}
pub fn preset_doc(p: &Profile, raw: &str) -> Result<Value> {
    let mut doc = parse(raw, p)?;
    for k in KINDS {
        for item in list(&mut doc[k])? {
            let s = strval(&item["path"])?.replace('\\', "/");
            if !Path::new(&s).is_absolute() && !s.starts_with("../") {
                item["path"] = json!(format!("../{}", s.trim_start_matches("./")));
            }
        }
    }
    Ok(doc)
}
pub fn legacy(p: &Profile, id: &str) -> Result<Value> {
    let primary = legacy_file(p, id)?;
    let modern = exists(&primary)?;
    let file = if modern {
        primary
    } else {
        ensure!(same(&p.mods, &p.default_mods), "Unknown preset");
        old_file(p, id)?
    };
    let original = bytes(&file, LIMIT)?;
    let hash = digest(&original);
    let raw = std::str::from_utf8(&original)?.trim_start_matches('\u{feff}');
    let revision = legacy_version(p, modern, &hash)?;
    let mut out = json!({"id":id,"filePath":file,"revision":revision});
    let default = (!modern).then(|| p.game.profile("default")).transpose()?;
    let source = default.as_ref().unwrap_or(p);
    let state = if modern {
        out["name"] = json!(metadata(raw, "方案名称").unwrap_or(id));
        out["description"] = json!(metadata(raw, "描述").unwrap_or_default());
        out["icon"] = json!(metadata(raw, "图标").unwrap_or("🎮"));
        out["filename"] = json!(file.file_name().unwrap().to_string_lossy());
        if let Some(s) = metadata(raw, "启动参数") {
            out["params"] = json!(settings::compatible_flags(&serde_json::from_str(s)?)?)
        }
        from_doc(&preset_doc(p, raw)?, file.parent().unwrap(), &p.mods)?
    } else {
        let data: Value = serde_json::from_str(raw)?;
        out["name"] = json!(data["name"].as_str().unwrap_or(id));
        out["description"] = json!(data["description"].as_str().unwrap_or_default());
        out["icon"] = json!(data["icon"].as_str().unwrap_or("🎮"));
        if !data["params"].is_null() {
            out["params"] = json!(settings::compatible_flags(&data["params"])?)
        }
        let state = inventory::read_state(source)?;
        ensure!(legacy_version(p, false, &hash)? == revision, STALE);
        state
    };
    let rows = inventory::combine(source, &state, vec![])?;
    let mut missing = vec![];
    for k in KINDS {
        let mut deps = vec![];
        order(k, fields(&rows, k)?, false)?;
        for row in fields(&rows, k)?.iter().filter(|v| v["enabled"] == true) {
            let name = strval(&row[key(k)])?;
            deps.push(json!(name));
            if row["missing"] == true && !(k == "natives" && row["optional"] == true) {
                missing.push(base_name(name))
            }
        }
        out[k] = rows[k].clone();
        out["dependencies"][k] = json!(deps);
    }
    out["missingDeps"] = json!(missing);
    out["available"] = json!(missing.is_empty());
    Ok(out)
}
pub fn legacy_list(p: &Profile) -> Result<Value> {
    let mut ids = names(&p.mods.join("list"), ".me3")?;
    if same(&p.mods, &p.default_mods) {
        ids.extend(names(&p.root.join("presets"), ".json")?)
    }
    let mut presets = vec![];
    let mut seen = HashSet::new();
    let mut errors = vec![];
    let mut total = 0;
    for id in ids {
        if !seen.insert(id.to_lowercase()) {
            errors.push(format!("{id} · {SHADOWED}"));
            continue;
        }
        match legacy(p, &id) {
            Ok(v) => {
                total += serde_json::to_vec(&v)?.len();
                ensure!(
                    total <= 32 * 1024 * 1024,
                    "Preset library too large / 预设库过大"
                );
                presets.push(v)
            }
            Err(e) => errors.push(format!("{id} · {e}")),
        }
    }
    Ok(json!({"success":true,"presets":presets,"errors":errors}))
}
// Check the logical ID in both locations. A normal in-place edit of the
// preferred .me3 is safe, but removing it could silently select a hidden JSON.
fn commit_legacy(
    p: &Profile,
    previous: Option<&Value>,
    replacement: Option<(&str, String)>,
) -> Result<()> {
    let shared = same(&p.mods, &p.default_mods);
    let prior = previous
        .map(|item| strval(&item["filePath"]).map(Path::new))
        .transpose()?;
    let target = replacement
        .as_ref()
        .map(|(id, _)| legacy_file(p, id))
        .transpose()?;
    let in_place = prior
        .zip(target.as_deref())
        .is_some_and(|(old, new)| same(old, new));
    let mut changes = vec![];
    let mut expected = vec![];
    if let (Some((id, text)), Some(file)) = (replacement, target.as_ref()) {
        if !in_place {
            ensure!(
                !exists(file)?,
                "Preset name already exists / 同名预设已存在"
            );
            if shared {
                let json = old_file(p, id)?;
                ensure!(
                    prior.is_some_and(|old| same(old, &json)) || !exists(&json)?,
                    "A 1.x JSON preset already uses this name. Choose another filename. / 旧版 JSON 预设已使用此名称，请选择其他文件名。"
                );
            }
            expected.push((file.as_path(), None));
        }
        changes.push(content(file.clone(), text));
    }
    if let (Some(item), Some(old)) = (previous, prior) {
        let id = strval(&item["id"])?;
        let modern = item["filename"].is_string();
        if !in_place && shared && modern {
            ensure!(!exists(&old_file(p, id)?)?, SHADOWED);
        } else if !modern {
            ensure!(!exists(&legacy_file(p, id)?)?, STALE);
        }
        let hash = digest(bytes(old, LIMIT)?);
        ensure!(item["revision"] == legacy_version(p, modern, &hash)?, STALE);
        if in_place {
            expected.push((target.as_deref().context(STALE)?, Some(hash)));
        } else {
            expected.push((old, Some(hash)));
            changes.push((old.to_owned(), None));
        }
    }
    if shared {
        commit_checked(&p.root, changes, &expected)
    } else {
        commit_binding_checked(p, changes, &expected)
    }
}
pub fn delete_legacy(p: &Profile, id: &str, revision: &Value) -> Result<Value> {
    let saved = legacy(p, id)?;
    ensure!(saved["revision"] == *revision, STALE);
    commit_legacy(p, Some(&saved), None)?;
    Ok(json!({"success":true}))
}
pub fn save_legacy(p: &Profile, v: &Value) -> Result<Value> {
    let name = display(strval(&v["name"])?.trim(), 80)?;
    let previous = if let Some(id) = v["id"].as_str() {
        let prior = legacy(p, id)?;
        ensure!(prior["revision"] == v["revision"], STALE);
        Some(prior)
    } else {
        None
    };
    let generated = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    let id = if let Some(file) = v["filename"].as_str() {
        leaf(file)?;
        ensure!(
            file.to_ascii_lowercase().ends_with(".me3"),
            "Select a .me3 filename"
        );
        &file[..file.len() - 4]
    } else {
        v["id"].as_str().unwrap_or(&generated)
    };
    let file = legacy_file(p, id)?;
    let input = json!({"packages":v["packages"],"natives":v["natives"]});
    // The editor can add disabled candidates from the active library alongside
    // the default entries already reviewed in the JSON preset.
    let state = clean(p, &input, previous.as_ref().unwrap_or(&Value::Null))?;
    let plain = |s: &str| s.replace(['\r', '\n'], " ");
    let description = plain(v["description"].as_str().unwrap_or_default());
    let icon = plain(v["icon"].as_str().unwrap_or("🎮"));
    ensure!(
        description.len() <= 8192 && icon.len() <= 128,
        "Invalid preset details"
    );
    let mut raw = format!("# 方案名称: {name}\n# 描述: {description}\n# 图标: {icon}\n");
    if !v["params"].is_null() {
        raw.push_str(&format!(
            "# 启动参数: {}\n",
            json!(settings::flags(&v["params"])?)
        ))
    }
    let mut doc = match previous.as_ref() {
        Some(item) if item["filename"].is_string() => {
            parse(&profile_text(Path::new(strval(&item["filePath"])?))?, p)?
        }
        Some(_) => {
            let source = p.game.profile("default")?;
            let mut doc = parse(&inventory::profile_content(&source)?, &source)?;
            relocate(
                &mut doc,
                source.path.parent().context(STALE)?,
                file.parent().context(STALE)?,
            )?;
            doc
        }
        None => parse(&inventory::blank(p), p)?,
    };
    merge_document(&mut doc, &state, file.parent().unwrap(), &p.mods)?;
    for k in KINDS {
        list(&mut doc[k])?.retain(|row| row["enabled"] == true);
        for row in list(&mut doc[k])? {
            remove_key(row, "enabled");
            if k == "packages" {
                row["source"] = remove_key(row, "path").context("Missing source")?
            }
        }
    }
    raw.push_str(&render(&doc)?);
    check_length(&raw)?;
    preset_doc(p, &raw)?;
    commit_legacy(p, previous.as_ref(), Some((id, raw)))?;
    Ok(json!({"success":true,"id":id}))
}

#[cfg(test)]
#[path = "presets_compat_tests.rs"]
mod compat_tests;
