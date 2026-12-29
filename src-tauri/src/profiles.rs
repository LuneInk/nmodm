use crate::{
    codec::*,
    games::{self, Game, Profile, display},
    inventory::{self, profile_content},
    storage::*,
};
use anyhow::{Context, Result, bail, ensure};
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub fn catalog(g: &Game) -> Result<Value> {
    let index = g.index()?;
    let mut rows = vec![
        json!({"id":"default","name":"","path":g.default_profile,"active":index["activeId"]=="default"}),
    ];
    for row in fields(&index, "profiles")? {
        let mut summary = row.clone();
        summary["path"] = json!(
            g.ws.join("profiles")
                .join(format!("{}.me3", strval(&row["id"])?))
        );
        summary["active"] = json!(row["id"] == index["activeId"]);
        rows.push(summary);
    }
    Ok(json!({"profiles":rows,"activeId":index["activeId"]}))
}
pub fn summary(p: &Profile) -> Result<Value> {
    let mut s =
        json!({"id":p.id,"name":p.name,"path":p.path,"active":p.index()?["activeId"]==p.id});
    if !same(&p.mods, &p.default_mods) {
        s["modsPath"] = json!(p.mods)
    }
    Ok(s)
}
pub fn editor(p: &Profile) -> Result<Value> {
    editor_data(p, &profile_content(p)?)
}
fn editor_data(p: &Profile, content: &str) -> Result<Value> {
    let mut s = summary(p)?;
    let doc = parse(content, &p.game)?;
    let mut options = json!({});
    for key in OPTIONS {
        if let Some(v) = doc.get(key) {
            options[key] = v.clone()
        }
    }
    s["packPath"] =
        json!(nmodm_engines::bound_pack(&p.root, &p.game.id, &p.id).map_err(anyhow::Error::msg)?);
    s["options"] = options;
    s["version"] = json!(digest(serde_json::to_vec(&json!([
        p.id,
        p.name,
        s["modsPath"],
        content
    ]))?));
    s["content"] = json!(content);
    s["defaultMods"] = json!(p.default_mods);
    Ok(s)
}
pub fn validate_document(doc: &Value, at: &Path, mods: &Path) -> Result<()> {
    let state = from_doc(doc, at.parent().context("Invalid profile path")?, mods)?;
    for k in KINDS {
        order(k, fields(&state, k)?, false)?;
    }
    Ok(())
}
fn profile_names(index: &Value, except: Option<&str>) -> Result<HashSet<String>> {
    Ok(fields(index, "profiles")?
        .iter()
        .filter(|row| row["id"].as_str() != except)
        .filter_map(|row| row["name"].as_str())
        .map(|s| s.trim().to_lowercase())
        .collect())
}

fn checked_name<'a>(index: &Value, name: &'a str, except: Option<&str>) -> Result<&'a str> {
    let name = display(name, 80)?;
    ensure!(
        !profile_names(index, except)?.contains(&name.to_lowercase()),
        "Profile name already exists / 方案名称已存在"
    );
    Ok(name)
}

// Imports can be repeated without overwriting a profile, even if the source
// has no editable display name (e.g. a community download).
fn import_name(index: &Value, name: &str) -> Result<String> {
    let base = display(name, 80)?;
    let names = profile_names(index, None)?;
    let mut candidate = base.to_owned();
    for number in 2.. {
        if !names.contains(&candidate.to_lowercase()) {
            break;
        }
        let suffix = format!(" {number}");
        let mut available = 80 - suffix.len();
        let prefix: String = base
            .chars()
            .take_while(|c| {
                if c.len_utf16() > available {
                    return false;
                }
                available -= c.len_utf16();
                true
            })
            .collect();
        candidate = format!("{}{suffix}", prefix.trim_end());
    }
    Ok(candidate)
}

pub fn add(
    g: &Game,
    name: &str,
    mut doc: Value,
    from: &Path,
    mods: Option<&Path>,
    merge: bool,
) -> Result<Value> {
    let (mut index, before) = g.checked_index()?;
    let name = import_name(&index, name)?;
    let id = Uuid::new_v4().to_string();
    let base = g.ws.join("profiles");
    let file = base.join(format!("{id}.me3"));
    ensure!(!exists(&file)?, "Profile already exists");
    let mut row = json!({"id":id,"name":name});
    if let Some(folder) = mods {
        row["modsPath"] = json!(folder)
    }
    relocate(&mut doc, from, &base)?;
    if merge {
        let active = g.active()?;
        let mut previous = parse(&profile_content(&active)?, g)?;
        relocate(&mut previous, active.path.parent().unwrap(), &base)?;
        for k in KINDS {
            let canonical = |v: &Value| resolve(&base, strval(&v["path"])?).map(|p| path_key(&p));
            let present = fields(&doc, k)?
                .iter()
                .map(canonical)
                .collect::<Result<HashSet<_>>>()?;
            let mut rows = vec![];
            for old in fields(&previous, k)? {
                if !present.contains(&canonical(old)?) {
                    rows.push(old.clone())
                }
            }
            rows.extend(fields(&doc, k)?.iter().cloned());
            doc[k] = Value::Array(rows);
        }
        for (key, v) in object(&mut previous)? {
            if doc.get(key).is_none() {
                doc[&key] = v.take()
            }
        }
    }
    let body = render(&doc)?;
    let parsed = parse(&body, g)?;
    validate_document(&parsed, &file, mods.unwrap_or(&g.default_mods))?;
    list(&mut index["profiles"])?.push(row);
    commit_checked(
        &g.root,
        vec![content(file.clone(), body), change(g.index_file(), &index)?],
        &[(&g.index_file(), before), (&file, None)],
    )?;
    summary(&g.profile(&id)?)
}
/// Only local copies and comparisons include disabled entries and notes
/// from the default inventory. Exports keep their original privacy boundary.
fn complete_document(p: &Profile) -> Result<Value> {
    let mut doc = parse(&profile_content(p)?, &p.game)?;
    if !p.managed() {
        let state = inventory::read_state(p)?;
        let external = inventory::external_rows(p)?;
        let state = if external.is_empty() {
            state
        } else {
            inventory::combine(p, &state, external)?
        };
        merge_document(
            &mut doc,
            &state,
            p.path.parent().context("Invalid profile location")?,
            &p.mods,
        )?;
    }
    Ok(doc)
}

pub fn duplicate(g: &Game, id: &str, name: &str) -> Result<Value> {
    create_profile(g, id, name, false, None)
}

fn fork_active(g: &Game, id: &str, options: &Value, blank: bool) -> Result<Value> {
    create_profile(g, id, strval(&options["name"])?, blank, Some(options))
}

/// Both entry points use the same transaction. Only the workspace fork
/// activates the new profile or overrides its save name and patch policy.
fn create_profile(
    g: &Game,
    id: &str,
    name: &str,
    blank: bool,
    activate: Option<&Value>,
) -> Result<Value> {
    let (mut index, before) = g.checked_index()?;
    let name = checked_name(&index, name, None)?;
    let p = g.profile(id)?;
    let revision = (!blank || activate.is_some())
        .then(|| inventory::revision(&p))
        .transpose()?;
    let (separate, disable) = if let Some(options) = activate {
        ensure!(
            index["activeId"] == id,
            "Active profile changed / 当前方案已改变，请刷新"
        );
        ensure!(
            Some(strval(&options["revision"])?) == revision.as_deref(),
            "Profile changed / 方案已改变，请刷新"
        );
        let separate = options["separateSave"]
            .as_bool()
            .context("Expected separateSave")?;
        let disable = options["disableMemory"]
            .as_bool()
            .context("Expected disableMemory")?;
        ensure!(
            !disable || g.base.id == "elden-ring",
            "Invalid memory patch target"
        );
        (separate, disable)
    } else {
        (false, false)
    };
    let engine_file = g.ws.join("engine-options.json");
    let old_engine = if blank {
        None
    } else {
        file_revision(&engine_file)?
    };
    let mut doc = if blank {
        parse(&inventory::blank(&g.profile("default")?), g)?
    } else {
        complete_document(&p)?
    };
    let from = p.path.parent().context("Invalid profile location")?;
    let next = Uuid::new_v4().to_string();
    if separate {
        doc["savefile"] = json!(format!("Nmodm-{next}.sl2"));
    }
    if disable {
        doc["mem_patch"] = json!(false);
    }
    let base = g.ws.join("profiles");
    let file = base.join(format!("{next}.me3"));
    relocate(&mut doc, from, &base)?;
    let body = render(&doc)?;
    let mods = if blank { &g.default_mods } else { &p.mods };
    validate_document(&parse(&body, g)?, &file, mods)?;
    let mut row = json!({"id":next,"name":name});
    if !blank && !same(&p.mods, &g.default_mods) {
        row["modsPath"] = json!(p.mods);
    }
    list(&mut index["profiles"])?.push(row);
    if activate.is_some() {
        index["activeId"] = json!(next);
    }
    let idx = g.index_file();
    let engine = if blank {
        None
    } else {
        nmodm_engines::copy_preferences(&g.root, &g.id, id, &next, activate.is_none())
            .map_err(anyhow::Error::msg)?
    };
    let mut edits = vec![content(file.clone(), body), change(idx.clone(), &index)?];
    let mut checked = vec![(idx.as_path(), before), (file.as_path(), None)];
    if let Some(bytes) = engine {
        edits.push(content(engine_file.clone(), bytes));
        checked.push((engine_file.as_path(), old_engine.clone()));
    }
    ensure!(
        (revision.is_none() || Some(inventory::revision(&p)?) == revision)
            && (blank || file_revision(&engine_file)? == old_engine),
        "Profile changed / 方案已改变，请刷新"
    );
    commit_checked(&g.root, edits, &checked)?;
    let mut result = summary(&g.profile(&next)?)?;
    if separate {
        result["savefile"] = doc["savefile"].clone()
    }
    Ok(result)
}

pub fn nexus_id(g: &Game, link: &str) -> Result<String> {
    ensure!(link.len() <= 1024, "Link too long");
    let url = url::Url::parse(link)?;
    ensure!(
        url.scheme() == "https"
            && matches!(url.host_str(), Some("www.nexusmods.com" | "nexusmods.com"))
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none(),
        "Invalid Nexus link"
    );
    let parts: Vec<_> = url.path().trim_end_matches('/').split('/').collect();
    ensure!(
        parts.len() == 4
            && parts[1] == g.nexus
            && parts[2] == "mods"
            && !parts[3].is_empty()
            && parts[3].len() <= 9
            && !parts[3].starts_with('0')
            && parts[3].chars().all(|c| c.is_ascii_digit()),
        "Wrong Nexus game / Nexus 链接与当前游戏不符"
    );
    Ok(parts[3].to_owned())
}
pub fn imported(g: &Game, raw: &str) -> Result<Value> {
    check_length(raw)?;
    let mut data: Value = toml::from_str(raw)?;
    let v2 = data["profileVersion"] == "v2";
    let mut count = 0;
    let mut entry = |row: &mut Value, native: bool| -> Result<()> {
        if let Some(v) = row.get("nexus_link") {
            let id = nexus_id(g, strval(v)?)?;
            if row.get("path").is_none() && row.get("source").is_none() {
                count += 1;
                let label = format!("Nexus-{id}-{count}");
                row["path"] = json!(if native {
                    format!("mods/{label}/{label}.dll")
                } else {
                    format!("mods/{label}")
                });
                row["enabled"] = json!(false);
                row["nmodm_pending"] = json!(true);
                if !native && !v2 && row.get("id").is_none() {
                    row["id"] = json!(label)
                }
            }
        }
        Ok(())
    };
    if v2 {
        if let Some(map) = data.get_mut("mods") {
            for (k, v) in object(map)? {
                let native = k.to_lowercase().ends_with(".dll")
                    || v["kind"] == "native"
                    || v["type"] == "native"
                    || v.get("load_early").is_some()
                    || v.get("initializer").is_some();
                entry(v, native)?;
            }
        }
    } else {
        for name in ["native", "natives", "package", "packages"] {
            if let Some(array) = data.get_mut(name) {
                for row in list(array)? {
                    entry(row, name.starts_with("native"))?
                }
            }
        }
    }
    if count > 0 {
        parse(&render(&data)?, g)
    } else {
        parse(raw, g)
    }
}
pub fn import(g: &Game, source: &Path, merge: bool) -> Result<Value> {
    ensure!(
        source
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("me3") || s.eq_ignore_ascii_case("toml")),
        "Not a ME3 file"
    );
    let doc = imported(g, &profile_text(source)?)?;
    let name = source
        .file_stem()
        .and_then(|s| s.to_str())
        .context("Invalid filename")?;
    add(
        g,
        name,
        doc,
        source.parent().context("Missing directory")?,
        None,
        merge,
    )
}
pub fn inside(dir: &Path, path: &Path) -> bool {
    let canon = |p: &Path| {
        p.to_string_lossy()
            .to_lowercase()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string()
    };
    let d = canon(dir);
    let p = canon(path);
    p == d || p.starts_with(&(d + "\\"))
}
/// A Save As dialog authorizes a user file, never managed profiles, installed
/// assets, migration snapshots or the private history of a different game.
pub(crate) fn check_export(p: &Profile, file: &Path) -> Result<()> {
    safe(file)?;
    let reg = games::registry(&p.root)?;
    for id in games::game_ids(&reg) {
        let g = Game::new(&p.root, &reg, &id)?;
        ensure!(
            !same(file, &g.default_profile)
                && !inside(&g.default_mods, file)
                && !same(file, &g.ws.join("runtime-options.toml")),
            "Cannot overwrite a managed profile / 不能覆盖管理中的配置"
        );
        if exists(&g.index_file())? {
            for row in fields(&g.index()?, "profiles")? {
                if let Some(mods) = row["modsPath"].as_str() {
                    ensure!(
                        !inside(Path::new(mods), file),
                        "Choose a destination outside Mods / 请选择 Mod 目录以外的导出位置"
                    );
                }
            }
        }
    }
    for reserved in [".nmodm", "me3p", "presets"] {
        ensure!(
            !inside(&p.root.join(reserved), file),
            "Protected configuration / 应用配置受保护"
        );
    }
    let games = p.root.join("Games");
    if inside(&games, file) {
        // Include retained workspaces of removed custom games as well.
        let mut parts = file.components().skip(games.components().count());
        if let Some(id) = parts.next().and_then(|c| c.as_os_str().to_str())
            && valid_game_id(&id.to_ascii_lowercase())
        {
            let workspace = games.join(id);
            for reserved in [
                "profiles",
                "profile-mods",
                "presets",
                "mod-backups",
                "mod-vault",
            ] {
                ensure!(
                    !inside(&workspace.join(reserved), file),
                    "Protected game data / 游戏方案和备份目录受保护"
                );
            }
        }
    }
    Ok(())
}
pub fn export(p: &Profile, file: &Path, format: &str) -> Result<()> {
    ensure!(
        file.extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("me3") || e.eq_ignore_ascii_case("toml")),
        "Expected .me3 or .toml"
    );
    check_export(p, file)?;
    let mut doc = parse(&profile_content(p)?, &p.game)?;
    relocate(
        &mut doc,
        p.path.parent().unwrap(),
        file.parent().context("No export folder")?,
    )?;
    let content = if format == "v2" {
        v2(&doc, &p.game)?
    } else {
        render(&doc)?
    };
    atomic(file, content)
}
pub fn action(g: &Game, op: &str, a: &[Value]) -> Result<Value> {
    let v = arg(a, 0);
    let extra = arg(a, 1);
    match op {
        "list" => catalog(g),
        "read" => editor(&g.profile(strval(v)?)?),
        "create" | "copy" if extra.is_object() => fork_active(g, strval(v)?, extra, op == "create"),
        "create" => create_profile(g, "default", strval(v)?, true, None),
        "copy" => duplicate(g, strval(v)?, strval(extra)?),
        "rename" | "delete" | "activate" => {
            let p = g.profile(strval(v)?)?;
            let (mut index, before) = g.checked_index()?;
            let index_file = g.index_file();
            let mut expected = vec![(index_file.as_path(), before)];
            let mut edits = vec![];
            match op {
                "activate" => {
                    let doc = parse(&profile_content(&p)?, g)?;
                    validate_document(&doc, &p.path, &p.mods)?;
                    inventory::ensure_profile(&p)?;
                    index["activeId"] = v.clone();
                }
                "delete" => {
                    ensure!(
                        p.managed() && v != &index["activeId"],
                        "Cannot delete the current or default profile / 不能删除当前或默认方案"
                    );
                    // The native editor sends its version, or an explicit
                    // null to detach an unreadable entry without deleting the
                    // unknown file. Older callers supplied just the ID.
                    if a.get(1).is_some_and(Value::is_null) {
                        ensure!(
                            editor(&p).is_err(),
                            "Profile is readable again. Reload before deleting. / 方案已恢复可读，请刷新后重新确认。"
                        );
                    } else if exists(&p.path)? {
                        inventory::ensure_editable(&p)?;
                        let raw = bytes(&p.path, LIMIT)?;
                        let current = editor_data(
                            &p,
                            std::str::from_utf8(&raw)?.trim_start_matches('\u{feff}'),
                        )?;
                        ensure!(
                            a.get(1).is_none_or(|v| &current["version"] == v),
                            "Profile changed. Reload before deleting. / 方案已更改，请刷新后重新确认删除。"
                        );
                        expected.push((p.path.as_path(), Some(digest(raw))));
                        edits.push((p.path.clone(), None));
                    } else {
                        ensure!(
                            a.len() == 1,
                            "Profile file missing. Reload before deleting. / 方案文件丢失，请刷新后再删除。"
                        );
                    }
                    list(&mut index["profiles"])?.retain(|i| i["id"] != *v);
                }
                _ => {
                    ensure!(p.managed(), "Cannot rename the default profile");
                    inventory::ensure_editable(&p)?;
                    let name = checked_name(&index, strval(extra)?, Some(&p.id))?;
                    let row = list(&mut index["profiles"])?
                        .iter_mut()
                        .find(|row| row["id"] == *v)
                        .context("Profile not found")?;
                    row["name"] = json!(name);
                }
            }
            edits.push(change(g.index_file(), &index)?);
            commit_checked(&g.root, edits, &expected)?;
            Ok(Value::Null)
        }
        "import" => {
            if let Some(path) = FileDialog::new()
                .add_filter("ME3", &["me3", "toml"])
                .pick_file()
            {
                import(g, &path, false)
            } else {
                Ok(Value::Null)
            }
        }
        "export" => {
            let p = g.profile(strval(v)?)?;
            let format = extra.as_str().unwrap_or("v1");
            let name = if leaf(&p.name).is_ok() {
                &p.name
            } else {
                &g.id
            };
            let target = FileDialog::new()
                .add_filter("ME3", &["me3"])
                .set_file_name(format!(
                    "{name}{}.me3",
                    if format == "v2" { ".v2" } else { "" }
                ))
                .save_file();
            if let Some(path) = target {
                export(&p, &path, format)?;
                Ok(json!({"path":path}))
            } else {
                Ok(Value::Null)
            }
        }
        _ => bail!("Unrecognized profile operation"),
    }
}
pub fn save_editor(p: &Profile, version: &Value, input: &Value, preview: bool) -> Result<Value> {
    ensure!(
        p.managed(),
        "Duplicate the default profile before editing / 请先复制默认方案"
    );
    if !preview {
        inventory::ensure_editable(p)?;
    }
    let prev = editor(p)?;
    ensure!(
        &prev["version"] == version,
        "Profile changed on disk / 配置已更改，请重新加载"
    );
    let old = strval(&prev["content"])?;
    let mut doc = if let Some(s) = input.as_str() {
        ensure!(!s.trim().is_empty(), "Empty profile");
        parse(s, &p.game)?
    } else {
        parse(old, &p.game)?
    };
    if !input.is_string() {
        for (name, v) in input.as_object().context("Invalid profile options")? {
            ensure!(
                OPTIONS.contains(&name.as_str()),
                "Unknown profile option: {name}"
            );
            if v.is_null() || v == "" {
                remove_key(&mut doc, name);
            } else {
                doc[name] = v.clone()
            }
        }
    }
    let body = render(&doc)?;
    let parsed = parse(&body, &p.game)?;
    validate_document(&parsed, &p.path, &p.mods)?;
    if !preview {
        // profile_text() strips the UTF-8 BOM for the editor. Preserve the
        // exact previous bytes, including the BOM, in the advertised backup.
        let original = bytes(&p.path, LIMIT)?;
        ensure!(
            old == std::str::from_utf8(&original)?.trim_start_matches('\u{feff}'),
            "Profile changed / 方案已更改"
        );
        let before = digest(&original);
        crate::game_process::ensure_title_stopped(&p.game)?;
        commit_checked(
            &p.root,
            vec![
                content(p.path.with_extension("me3.bak"), original),
                content(p.path.clone(), body.clone()),
            ],
            &[(&p.path, Some(before))],
        )?;
    }
    editor_data(p, &body)
}
pub fn check_folder(p: &Profile, folder: &Path) -> Result<()> {
    safe(folder)?;
    if folder.parent() == Some(p.ws.join("profile-mods").as_path())
        && folder.is_dir()
        && folder
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|s| uid(s).is_ok())
    {
        return Ok(());
    }
    ensure!(
        folder.is_dir()
            && folder.parent().is_some()
            && !inside(folder, &p.root)
            && !inside(&p.root.join("Games"), folder)
            && !inside(&p.root.join(".nmodm"), folder)
            && !inside(&p.default_mods, folder),
        "Choose a separate Mods directory / 请选择独立 Mod 目录"
    );
    for key in [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ] {
        if let Some(protected) = std::env::var_os(key) {
            ensure!(
                !inside(Path::new(&protected), folder),
                "Protected directory / 系统目录受保护"
            )
        }
    }
    for reserved in [
        "Mods",
        "presets",
        "resources",
        "me3p",
        "ESR",
        "ESL",
        "Backup",
        "CDBAK",
        "Logs",
        "Covers",
        "OnlineFix",
    ] {
        ensure!(
            !inside(&p.root.join(reserved), folder),
            "Reserved directory / 应用保留目录"
        );
    }
    let reg = games::registry(&p.root)?;
    for id in games::game_ids(&reg) {
        let game = Game::new(&p.root, &reg, &id)?;
        if let Some(dir) = game.game_path.as_deref().and_then(Path::parent) {
            ensure!(
                !inside(folder, dir),
                "Choose a separate Mod folder / 不能直接选择游戏根目录或其上级目录"
            );
        }
        if !exists(&game.index_file())? {
            continue;
        }
        for row in fields(&game.index()?, "profiles")? {
            if id == p.game.id && row["id"] == p.id {
                continue;
            }
            let Some(other) = row["modsPath"].as_str().map(Path::new) else {
                continue;
            };
            // Duplicating a profile may deliberately share its directory.
            if id == p.game.id && same(folder, other) {
                continue;
            }
            ensure!(
                !inside(folder, other) && !inside(other, folder),
                "Mods folder overlaps another library / 此目录与另一份 Mod 资源库重叠"
            );
        }
    }
    Ok(())
}
pub fn set_folder(p: &Profile, path: Option<PathBuf>, version: &Value) -> Result<Value> {
    inventory::ensure_editable(p)?;
    ensure!(
        p.managed() && &editor(p)?["version"] == version,
        "Duplicate the default profile or refresh / 请先复制或刷新方案"
    );
    let (mut index, before) = p.checked_index()?;
    let row = list(&mut index["profiles"])?
        .iter_mut()
        .find(|v| v["id"] == p.id)
        .context("Missing profile")?;
    if let Some(folder) = path {
        check_folder(p, &folder)?;
        ensure!(
            !exists(&folder.join(".nmodm/mod-vault/pending.json"))?,
            "This folder has a pending recovery / 该目录仍有待恢复的 Mod 事务"
        );
        row["modsPath"] = json!(folder);
    } else {
        remove_key(row, "modsPath");
    }
    commit_checked(
        &p.root,
        vec![change(p.index_file(), &index)?],
        &[(&p.index_file(), before)],
    )?;
    editor(&p.profile(&p.id)?)
}
pub fn compare(g: &Game, left: &str, right: &str) -> Result<Value> {
    let entries = |id: &str| -> Result<BTreeMap<(String, String), (String, Value)>> {
        let p = g.profile(id)?;
        let doc = complete_document(&p)?;
        let mut rows = BTreeMap::new();
        let mut put = |kind: &str, key: &str, value: Value| {
            let mut lookup = (kind.to_owned(), key.to_lowercase());
            while rows.contains_key(&lookup) {
                lookup.1.push('#')
            }
            rows.insert(lookup, (key.to_string(), value));
        };
        for kind in KINDS {
            for (i, entry) in fields(&doc, kind)?.iter().enumerate() {
                let location = resolve(p.path.parent().unwrap(), strval(&entry["path"])?)?;
                let mut value = entry.clone();
                value["position"] = json!(i + 1);
                value["enabled"] = json!(entry["enabled"] != false);
                value["path"] = json!(location);
                let key = entry["id"]
                    .as_str()
                    .unwrap_or_else(|| base_name(entry["path"].as_str().unwrap_or("")));
                put(kind, key, value);
            }
        }
        put("settings", "Mods", json!(p.mods));
        put(
            "settings",
            "Engine",
            nmodm_engines::profile_choices(&g.root, &g.id, &p.id).map_err(anyhow::Error::msg)?,
        );
        for (k, v) in doc.as_object().context("Invalid profile")? {
            if !KINDS.contains(&k.as_str()) {
                put("settings", k, v.clone())
            }
        }
        Ok(rows)
    };
    let a = entries(left)?;
    let mut b = entries(right)?;
    let mut rows = vec![];
    for (key, (name, v)) in a {
        let other = b.remove(&key).map(|x| x.1);
        if other.as_ref() != Some(&v) {
            rows.push(json!({"section":key.0,"key":name,"left":v.to_string(),"right":other.map(|value|value.to_string())}))
        }
    }
    for (key, (name, v)) in b {
        rows.push(json!({"section":key.0,"key":name,"right":v.to_string()}))
    }
    Ok(Value::Array(rows))
}

#[cfg(test)]
#[path = "profile_safety_tests.rs"]
mod safety_tests;
