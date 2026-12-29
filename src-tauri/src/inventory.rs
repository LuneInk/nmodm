use crate::{codec::*, games::Profile, storage::*};
use anyhow::{Context, Result, ensure};
use nmodm_vault::{
    ASSET_DIRS, MAX_MOD_DEPTH, MAX_MOD_DIRS, MAX_MOD_ROWS, is_game_asset, is_mod_dll,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
    fs,
    path::Path,
};
use walkdir::WalkDir;

#[path = "night_inventory.rs"]
mod night_inventory;

pub fn empty() -> Value {
    json!({"packages":[],"natives":[]})
}
pub fn validate(state: &Value, p: &Profile) -> Result<()> {
    for kind in KINDS {
        let mut seen = HashSet::new();
        let rows = fields(state, kind)?;
        ensure!(rows.len() <= MAX_MOD_ROWS, "Too many mod entries");
        for item in rows {
            ensure!(
                item.is_object() && item["enabled"].is_boolean() && item["isExternal"].is_boolean(),
                "Invalid Mod flags / Mod 状态文件损坏"
            );
            ensure!(!identity(kind, item)?.trim().is_empty(), "Missing Mod ID");
            let path = path_for(&p.mods, kind, item)?;
            ensure!(
                seen.insert(path_key(&path)),
                "Duplicate path / 重复的 Mod 路径"
            );
            if kind == "natives" {
                for f in ["optional", "loadEarly"] {
                    ensure!(
                        item.get(f).is_none_or(Value::is_boolean),
                        "Invalid DLL flag"
                    )
                }
                ensure!(
                    item.get("finalizer").is_none_or(Value::is_string),
                    "Invalid DLL function"
                );
                initializer(item)?;
            }
            for (_, k) in RULES {
                rules(item, k)?;
            }
        }
    }
    Ok(())
}
pub fn blank(p: &Profile) -> String {
    blank_with_policy(p, p.base.id == "elden-ring")
}
fn blank_with_policy(p: &Profile, disable_patch: bool) -> String {
    let policy = if disable_patch {
        "mem_patch = false\n"
    } else {
        ""
    };
    format!(
        "profileVersion = \"v1\"\nstart_online = false\n{policy}\n[[supports]]\ngame = {}\n",
        json!(p.base.profile)
    )
}
/// Deliberately byte-compatible with 1.3.0. That release compares the entire
/// default TOML against its JSON state to avoid losing hand edits.
pub fn render_default(p: &Profile, state: &Value) -> Result<String> {
    validate(state, p)?;
    // A v1 default is validated byte for byte. Preserve the omitted key of
    // existing files even on later toggles, reorders, and installs.
    let legacy = p.base.id == "elden-ring"
        && exists(&p.path)?
        && profile_text(&p.path)?.starts_with(&blank_with_policy(p, false));
    let mut out = if legacy {
        blank_with_policy(p, false)
    } else {
        blank(p)
    };
    for kind in KINDS {
        let rows = fields(state, kind)?;
        let ids = rows
            .iter()
            .filter(|i| i["enabled"] == true)
            .map(|i| identity(kind, i))
            .collect::<Result<HashSet<_>>>()?;
        for item in rows.iter().filter(|x| x["enabled"] == true) {
            writeln!(out, "\n[[{kind}]]")?;
            if kind == "packages" {
                writeln!(out, "id = {}", item["id"])?
            }
            let value = strval(&item[key(kind)])?.replace('\\', "/");
            let location = if item["isExternal"] == true {
                value
            } else {
                format!(
                    "{}/{}",
                    p.default_mods
                        .file_name()
                        .context("Missing Mods")?
                        .to_string_lossy(),
                    value
                )
            };
            writeln!(out, "path = {}", json!(location))?;
            if kind == "natives" {
                for (name, field) in [("optional", "optional"), ("load_early", "loadEarly")] {
                    if let Some(v) = item.get(field) {
                        writeln!(out, "{name} = {v}")?
                    }
                }
                if let Some(init) = initializer(item)? {
                    if let Some(f) = init.get("function") {
                        writeln!(out, "initializer = {{ function = {f} }}")?
                    } else {
                        writeln!(
                            out,
                            "initializer = {{ delay = {{ ms = {} }} }}",
                            init["delay"]["ms"]
                        )?
                    }
                }
                if let Some(f) = item.get("finalizer") {
                    writeln!(out, "finalizer = {f}")?
                }
            }
            for (field, name) in RULES {
                let deps = rules(item, name)?
                    .into_iter()
                    .filter(|(id, _)| ids.contains(id.as_str()))
                    .map(|(id, opt)| format!("{{ id = {}, optional = {opt} }}", json!(id)))
                    .collect::<Vec<_>>();
                if !deps.is_empty() {
                    writeln!(out, "{field} = [{}]", deps.join(", "))?
                }
            }
        }
    }
    check_length(&out)?;
    Ok(out)
}
fn legacy_rules(items: &mut [Value]) -> Result<()> {
    for (first, last) in [
        ("dinput8.dll", "modengine2.dll"),
        ("modengine2.dll", "dxgi.dll"),
    ] {
        if !items
            .iter()
            .any(|item| identity("natives", item).ok() == Some(first))
            || !items
                .iter()
                .any(|item| identity("natives", item).ok() == Some(last))
        {
            continue;
        }
        for item in items.iter_mut() {
            let id = identity("natives", item)?;
            if id == first {
                if item.get("loadBefore").is_none() {
                    item["loadBefore"] = json!([])
                }
                let deps = list(&mut item["loadBefore"])?;
                if !deps.iter().any(|d| d["id"] == last) {
                    deps.push(json!({"id":last,"optional":false}))
                }
            } else if id == last
                && let Some(dep) = item.get_mut("loadBefore")
            {
                list(dep)?.retain(|x| x["id"] != first)
            }
        }
    }
    Ok(())
}
fn legacy_enabled(state: &Value) -> Result<Value> {
    let mut launch = empty();
    for kind in KINDS {
        let target = list(&mut launch[kind])?;
        target.extend(
            fields(state, kind)?
                .iter()
                .filter(|v| v["enabled"] == true)
                .cloned(),
        );
        if kind == "natives" {
            legacy_rules(target)?;
        }
        let ids = target
            .iter()
            .map(|row| identity(kind, row).map(String::from))
            .collect::<Result<HashSet<_>>>()?;
        for row in target.iter_mut() {
            for (_, name) in RULES {
                if let Some(r) = row.get_mut(name) {
                    list(r)?.retain(|d| d["id"].as_str().is_some_and(|id| ids.contains(id)));
                }
            }
        }
        order(kind, target, true)?;
    }
    Ok(launch)
}
pub fn legacy_doc(
    p: &Profile,
    state: &Value,
    original: Option<&str>,
    location: &Path,
) -> Result<Value> {
    let mut doc = if let Some(raw) = original {
        parse(raw, &p.game)?
    } else {
        parse("profileVersion = \"v1\"", &p.game)?
    };
    let launch = legacy_enabled(state)?;
    merge_document(&mut doc, &launch, location, &p.mods)?;
    for kind in KINDS {
        for (i, row) in list(&mut doc[kind])?.iter_mut().enumerate() {
            if launch[kind][i]["isExternal"] == true {
                row["path"] = launch[kind][i][key(kind)].clone()
            }
            remove_key(row, "enabled");
            if kind == "packages" {
                let path = remove_key(row, "path").context("Package has no path")?;
                row["source"] = path;
            }
        }
    }
    if location == p.mods && doc.get("supports").is_none() {
        doc["supports"] = json!([{"game":"nightreign"}])
    }
    Ok(doc)
}
fn normalize_legacy(doc: &mut Value, in_mods: bool) -> Result<()> {
    for kind in KINDS {
        for item in list(&mut doc[kind])? {
            let path = strval(&item["path"])?;
            if Path::new(path).is_absolute() {
                continue;
            }
            let s = path.replace('\\', "/");
            let clean = if s.to_lowercase().starts_with("../mods/") {
                &s[8..]
            } else if s.to_lowercase().starts_with("mods/") {
                &s[5..]
            } else {
                s.strip_prefix("./").unwrap_or(&s)
            };
            if !clean.starts_with("../") {
                item["path"] = json!(if in_mods {
                    clean.to_string()
                } else {
                    format!("../Mods/{clean}")
                })
            }
        }
    }
    Ok(())
}
/// Early Python writers used both "Mods/Name" and "Name" in Mods/current.me3.
/// Normalize before matching rows, so moving the document between its two
/// directories preserves per-item metadata as well as top-level settings.
fn current_mirror(p: &Profile, target: &Path) -> Result<Option<String>> {
    let mirror = p.mods.join("current.me3");
    if !exists(&mirror)? {
        return Ok(None);
    }
    let mut doc = parse(&profile_text(&mirror)?, &p.game)?;
    normalize_legacy(&mut doc, true)?;
    if target != p.mods {
        relocate(&mut doc, &p.mods, target)?;
        // A recovered JSON list is an offline default, not approval to go
        // online from an older, possibly stale secondary file.
        if exists(&p.state_file())? && doc["start_online"] == true {
            doc["start_online"] = json!(false);
        }
    }
    Ok(Some(render(&doc)?))
}

pub fn profile_content(p: &Profile) -> Result<String> {
    if exists(&p.path)? {
        let s = profile_text(&p.path)?;
        let mut doc = parse(&s, &p.game)?;
        if !p.managed()
            && p.night()
            && s.lines().any(|l| {
                l.split_once('=').is_some_and(|(key, value)| {
                    matches!(key.trim(), "packages" | "natives")
                        && value.trim_start().starts_with('[')
                })
            })
        {
            let old = doc.clone();
            normalize_legacy(&mut doc, false)?;
            if old != doc {
                return render(&doc);
            }
        }
        return Ok(s);
    }
    ensure!(!p.managed(), "Profile not found / 方案文件丢失");
    if p.night() {
        let base = p.path.parent().context("Invalid Nightreign profile")?;
        let mirror = current_mirror(p, base)?;
        if exists(&p.state_file())? {
            let state = read(&p.state_file())?;
            validate(&state, p)?;
            return render(&legacy_doc(p, &state, mirror.as_deref(), base)?);
        }
        if let Some(source) = mirror {
            return Ok(source);
        }
    } else {
        ensure!(
            !exists(&p.state_file())?,
            "Default profile is missing; original state preserved / 默认方案丢失，保留现有状态"
        )
    }
    Ok(blank(p))
}
pub fn read_state(p: &Profile) -> Result<Value> {
    if p.managed() {
        return from_doc(
            &parse(&profile_text(&p.path)?, &p.game)?,
            p.path.parent().unwrap(),
            &p.mods,
        );
    }
    if exists(&p.state_file())? {
        let state: Value = serde_json::from_str(&profile_text(&p.state_file())?)?;
        validate(&state, p)?;
        if !p.night() {
            ensure!(
                profile_text(&p.path)? == render_default(p, &state)?,
                "Default Profile changed on disk. Import it as a named profile. / 默认方案已被外部修改，请在配置页导入为独立方案，原文件已保留"
            );
        } else if exists(&p.path)? {
            return night_inventory::reconcile(p, state);
        }
        return Ok(state);
    }
    if p.night() {
        let doc = parse(&profile_content(p)?, &p.game)?;
        return from_doc(
            &doc,
            p.path.parent().context("Invalid Nightreign profile")?,
            &p.mods,
        );
    } else {
        ensure!(
            !exists(&p.path)?,
            "Default Profile has no state; import it first / 请导入现有默认方案"
        );
    }
    Ok(empty())
}
pub fn ensure_profile(p: &Profile) -> Result<()> {
    let state = read_state(p)?;
    if !exists(&p.path)? {
        ensure!(!p.managed(), "Missing profile");
        crate::game_process::ensure_title_stopped(&p.game)?;
        let mut writes = vec![content(p.path.clone(), profile_content(p)?)];
        if !p.night() {
            writes.push(change(p.state_file(), &state)?)
        }
        dir(&p.mods)?;
        let missing = writes
            .iter()
            .map(|(path, _)| path.clone())
            .collect::<Vec<_>>();
        let expected = missing
            .iter()
            .map(|path| (path.as_path(), None))
            .collect::<Vec<_>>();
        commit_checked(&p.root, writes, &expected)?
    }
    Ok(())
}
fn hidden(n: &str) -> bool {
    n.starts_with('.') || matches!(n.to_lowercase().as_str(), "__macosx" | "__pycache__")
}
fn children_limited(dir: &Path) -> Result<Option<Vec<fs::DirEntry>>> {
    let mut items = fs::read_dir(dir)?
        .take(100_001)
        .collect::<std::io::Result<Vec<_>>>()?;
    if items.len() > 100_000 {
        return Ok(None);
    }
    items.sort_unstable_by_key(|x| x.file_name());
    Ok(Some(items))
}

fn children(dir: &Path) -> Result<Vec<fs::DirEntry>> {
    children_limited(dir)?.context("Too many directory entries")
}

struct Discovery {
    remaining: usize,
    rows: Vec<(&'static str, Value)>,
    regulations: Vec<String>,
    skipped: Vec<String>,
    limit_at: Option<String>,
}

impl Discovery {
    fn new() -> Self {
        Self {
            remaining: MAX_MOD_DIRS,
            rows: vec![],
            regulations: vec![],
            skipped: vec![],
            limit_at: None,
        }
    }

    /// False means a budget was exhausted. Never expose partial DLL or
    /// regulation selections from the installation that exceeded it.
    fn walk(&mut self, dir: &Path, rel: &str, depth: usize, assets: bool) -> Result<bool> {
        if depth > MAX_MOD_DEPTH {
            if self.skipped.len() < 10 {
                self.skipped.push(rel.to_owned());
            }
            return Ok(true);
        }
        if self.remaining == 0 {
            return Ok(false);
        }
        self.remaining -= 1;
        let Some(children) = children_limited(dir)? else {
            return Ok(false);
        };
        let mut nested = vec![];
        let mut found = false;
        for entry in children {
            let n = entry.file_name().to_string_lossy().to_string();
            let lower = n.to_lowercase();
            if hidden(&lower) || leaf(&n).is_err() {
                continue;
            }
            let metadata = entry.metadata()?;
            if is_link(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                let game_assets = ASSET_DIRS.contains(&lower.as_str());
                found |= game_assets;
                nested.push((entry.path(), format!("{rel}/{n}"), !game_assets));
            } else if metadata.is_file() {
                found |= is_game_asset(&n);
                if assets && lower == "regulation.bin" {
                    self.regulations.push(rel.to_owned());
                }
                if is_mod_dll(&n) {
                    self.rows.push((
                        "natives",
                        json!({"path":format!("{rel}/{n}"),"isExternal":false,"enabled":false}),
                    ));
                    if self.rows.len() > MAX_MOD_ROWS {
                        return Ok(false);
                    }
                }
            }
        }
        if assets && found {
            self.rows.push((
                "packages",
                json!({"id":rel,"source":rel,"isExternal":false,"enabled":false}),
            ));
        }
        if self.rows.len() > MAX_MOD_ROWS {
            return Ok(false);
        }
        for (path, sub, probe) in nested {
            if !self.walk(&path, &sub, depth + 1, assets && probe)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn discover(&mut self, mods: &Path) -> Result<()> {
        if !exists(mods)? {
            return Ok(());
        }
        for entry in children(mods)? {
            let n = entry.file_name().to_string_lossy().to_string();
            if hidden(&n) || n.eq_ignore_ascii_case("list") || leaf(&n).is_err() {
                continue;
            }
            let metadata = entry.metadata()?;
            if is_link(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                let start = self.rows.len();
                let prior = self.regulations.len();
                if !self.walk(&entry.path(), &n, 0, true)? {
                    self.rows.truncate(start);
                    self.regulations.truncate(prior);
                    self.limit_at = Some(n);
                    break;
                }
            } else if metadata.is_file() && is_mod_dll(&n) {
                if self.rows.len() == MAX_MOD_ROWS {
                    self.limit_at = Some(n);
                    break;
                }
                self.rows.push((
                    "natives",
                    json!({"path":n,"enabled":false,"isExternal":false}),
                ));
            }
        }
        Ok(())
    }
}

/// Reuse the normal discovery rules without walking unrelated installations.
pub(crate) fn installed_rows(p: &Profile, name: &str) -> Result<Vec<(&'static str, Value)>> {
    let dir = p.mods.join(leaf(name)?);
    ensure!(
        !hidden(name) && !name.eq_ignore_ascii_case("list"),
        "Invalid installation"
    );
    safe(&dir)?;
    let mut scan = Discovery::new();
    ensure!(
        scan.walk(&dir, name, 0, true)? && scan.skipped.is_empty(),
        "Mod exceeds workspace limits / Mod 目录超过工作区限制"
    );
    Ok(scan.rows)
}

fn external(p: &Profile) -> Result<Value> {
    let default = json!({"packages":{},"natives":{},"mod_comments":{},"native_comments":{}});
    if p.managed() {
        return Ok(default);
    }
    let mut data = read_or(&p.registry_file(), default)?;
    for field in ["packages", "natives", "mod_comments", "native_comments"] {
        if data.get(field).is_none() && p.night() && data.is_object() {
            data[field] = json!({});
        }
        ensure!(
            data[field]
                .as_object()
                .is_some_and(|m| m.values().all(Value::is_string)),
            "Invalid external registry / 外部登记损坏，原文件已保留"
        )
    }
    Ok(data)
}
pub fn fullkey(p: &Profile, kind: &str, row: &Value) -> Result<String> {
    Ok(format!(
        "{kind}:{}",
        path_for(&p.mods, kind, row)?
            .to_string_lossy()
            .replace('/', "\\")
            .to_lowercase()
    ))
}
pub fn combine(p: &Profile, saved: &Value, new_rows: Vec<(&str, Value)>) -> Result<Value> {
    validate(saved, p)?;
    let mut output = empty();
    let mut sources = HashSet::new();
    let mut ids = HashSet::new();
    for (kind, mut row) in KINDS
        .into_iter()
        .flat_map(|k| {
            saved[k]
                .as_array()
                .into_iter()
                .flatten()
                .cloned()
                .map(move |r| (k, r))
        })
        .chain(new_rows)
    {
        let path = path_for(&p.mods, kind, &row)?;
        if !sources.insert(fullkey(p, kind, &row)?) {
            continue;
        }
        if !(p.managed() && row["isExternal"] == true && row["enabled"] == false) {
            let ok = safe(&path).is_ok()
                && if kind == "packages" {
                    path.is_dir()
                } else {
                    path.is_file()
                };
            row["missing"] = json!(!ok);
        }
        if kind == "packages" {
            let id = strval(&row["id"])?.to_string();
            let mut name = id.clone();
            let mut i = 1;
            while !ids.insert(name.to_lowercase()) {
                i += 1;
                name = format!("{id} ({i})")
            }
            row["id"] = json!(name)
        }
        list(&mut output[kind])?.push(row)
    }
    Ok(output)
}
pub fn scan(p: &Profile) -> Result<Value> {
    scan_from(p, &read_state(p)?)
}
/// Disabled external links can live only in the legacy registry. Profile
/// writes that rebuild that registry must also preserve these rows.
pub(crate) fn external_rows(p: &Profile) -> Result<Vec<(&'static str, Value)>> {
    let ext = external(p)?;
    let mut extras = vec![];
    for (kind, comments) in [("packages", "mod_comments"), ("natives", "native_comments")] {
        for (name, path) in ext[kind].as_object().context("Bad external data")? {
            let mut x = json!({"enabled":false,"isExternal":true,"comment":ext[comments][name].as_str().unwrap_or("")});
            x[key(kind)] = path.clone();
            if kind == "packages" {
                x["id"] = json!(name)
            }
            extras.push((kind, x));
        }
    }
    Ok(extras)
}

fn scan_from(p: &Profile, state: &Value) -> Result<Value> {
    let mut extras = external_rows(p)?;
    let mut scan = Discovery::new();
    scan.discover(&p.mods)?;
    extras.extend(scan.rows);
    let mut rows = combine(p, state, extras)?;
    // Keep discovery-only fields outside package rows and saved profiles.
    if !scan.skipped.is_empty() {
        rows["skippedFolders"] = json!(scan.skipped);
    }
    if let Some(name) = scan.limit_at {
        rows["scanLimitAt"] = json!(name);
    }
    if !scan.regulations.is_empty() {
        rows["regulationSources"] = json!(scan.regulations);
    }
    Ok(rows)
}
pub fn revision(p: &Profile) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(p.mods.as_os_str().as_encoded_bytes());
    let mut docs = vec![p.path.clone(), p.index_file()];
    if !p.managed() {
        docs.extend([p.state_file(), p.registry_file()]);
        if p.night() {
            docs.push(p.mods.join("current.me3"));
        }
    }
    for path in docs {
        hash.update(b"\0");
        hash.update(path.as_os_str().as_encoded_bytes());
        if exists(&path)? {
            hash.update(b"\x001");
            hash.update(bytes(&path, LIMIT)?)
        } else {
            hash.update(b"\x000")
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn stamp(p: &Profile, rev: &str) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(rev.as_bytes());
    if exists(&p.mods)? {
        for entry in children(&p.mods)? {
            if hidden(&entry.file_name().to_string_lossy()) {
                continue;
            }
            let m = entry.metadata()?;
            if is_link(&m) {
                continue;
            }
            hash.update(entry.file_name().as_encoded_bytes());
            hash.update(m.len().to_le_bytes());
            hash.update(format!("{:?}", m.modified().ok()))
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn result(p: &Profile) -> Result<Value> {
    let rev = revision(p)?;
    let selected = read_state(p)?;
    let mut state = scan_from(p, &selected)?;
    if p.night() && !p.managed() && exists(&p.path)? && exists(&p.state_file())? {
        let cache = read(&p.state_file())?;
        state["reconciled"] = json!(KINDS.iter().any(|kind| cache[*kind] != selected[*kind]));
    }
    ensure!(
        revision(p)? == rev,
        "Inventory changed / 扫描期间配置已变更"
    );
    state["revision"] = json!(rev);
    state["stamp"] = json!(stamp(p, &rev)?);
    state["catalog"] = crate::profiles::catalog(&p.game)?;
    state["modsPath"] = json!(p.mods);
    state["profilePath"] = json!(p.path);
    state["packPath"] =
        json!(nmodm_engines::bound_pack(&p.root, &p.game.id, &p.id).map_err(anyhow::Error::msg)?);
    Ok(state)
}
pub fn ensure_editable(p: &Profile) -> Result<()> {
    ensure!(
        nmodm_engines::bound_pack(&p.root, &p.game.id, &p.id)
            .map_err(anyhow::Error::msg)?
            .is_none(),
        "Unlink the pack before editing the profile / 请先解除整合包绑定，原方案保持不变"
    );
    Ok(())
}
pub fn save(p: &Profile, state: &Value, expected: &str) -> Result<Value> {
    ensure_editable(p)?;
    validate(state, p)?;
    ensure!(
        revision(p)? == expected,
        "Profile changed, reload before saving / 配置已变更，请先刷新再保存"
    );
    for k in KINDS {
        order(k, fields(state, k)?, false)?;
    }
    let mut clean = empty();
    for k in KINDS {
        for row in fields(state, k)? {
            let mut item = row.clone();
            remove_key(&mut item, "missing");
            list(&mut clean[k])?.push(item);
        }
    }
    let mut changes = vec![];
    if p.managed() {
        let mut doc = parse(&profile_text(&p.path)?, &p.game)?;
        merge_document(&mut doc, &clean, p.path.parent().unwrap(), &p.mods)?;
        let data = render(&doc)?;
        parse(&data, &p.game)?;
        changes.push(content(p.path.clone(), data));
    } else {
        read_state(p)?;
        external(p)?;
        let mut ext = json!({"packages":{},"natives":{},"mod_comments":{},"native_comments":{}});
        for (kind, comments) in [("packages", "mod_comments"), ("natives", "native_comments")] {
            for item in fields(&clean, kind)?
                .iter()
                .filter(|v| v["isExternal"] == true)
            {
                let id = identity(kind, item)?;
                ensure!(ext[kind].get(id).is_none(), "Duplicate external name");
                ext[kind][id] = item[key(kind)].clone();
                ext[comments][id] = json!(item["comment"].as_str().unwrap_or(""));
            }
        }
        for (path, value) in [(p.state_file(), &clean), (p.registry_file(), &ext)] {
            let bytes = encode(value)?;
            ensure!(bytes.len() as u64 <= LIMIT, "Profile exceeds 2 MiB");
            changes.push(content(path, bytes))
        }
        if p.night() {
            let mirrors = [p.path.clone(), p.mods.join("current.me3")];
            for (i, path) in mirrors.iter().enumerate() {
                let base = path.parent().context("Invalid Nightreign profile")?;
                let original = if i == 0 && exists(path)? {
                    Some(profile_content(p)?)
                } else {
                    current_mirror(p, base)?
                };
                let doc = legacy_doc(p, &clean, original.as_deref(), base)?;
                let raw = render(&doc)?;
                parse(&raw, &p.game)?;
                changes.push(content(path.clone(), raw));
            }
        } else {
            let body = render_default(p, &clean)?;
            parse(&body, &p.game)?;
            changes.push(content(p.path.clone(), body));
        }
    }
    crate::game_process::ensure_title_stopped(&p.game)?;
    if p.night() && !p.managed() {
        night_inventory::commit_mirrors(p, changes, expected)?;
    } else {
        // Capture the exact rollback inputs before the final inventory check.
        let originals = changes
            .iter()
            .map(|(path, _)| Ok((path.clone(), file_revision(path)?)))
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            revision(p)? == expected,
            "Concurrent edit / 方案已被其他程序改动"
        );
        let checked = originals
            .iter()
            .map(|(path, hash)| (path.as_path(), hash.clone()))
            .collect::<Vec<_>>();
        commit_checked(&p.root, changes, &checked)?;
    }
    let rev = revision(p)?;
    Ok(json!({"revision":rev,"stamp":stamp(p,&rev)?,"reconciled":false}))
}
/// Renderer edits can change options/order but cannot grant arbitrary paths.
pub fn save_inventory(p: &Profile, state: &Value, rev: &str) -> Result<Value> {
    let current = scan(p)?;
    let mut known = HashSet::new();
    for k in KINDS {
        for item in fields(&current, k)? {
            known.insert(fullkey(p, k, item)?);
        }
        for item in fields(state, k)? {
            ensure!(
                known.contains(&fullkey(p, k, item)?),
                "New paths require a file picker / 添加路径请使用文件选择器"
            )
        }
    }
    let mut result = save(p, state, rev)?;
    result["regulationSources"] = current["regulationSources"].clone();
    Ok(result)
}
pub fn add_external(p: &Profile, path: &Path, folder: bool) -> Result<()> {
    safe(path)?;
    ensure!(
        if folder {
            path.is_dir()
        } else {
            path.is_file()
                && path
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("dll"))
        },
        "Select a local mod folder or DLL"
    );
    let rev = revision(p)?;
    let mut state = scan(p)?;
    let kind = if folder { "packages" } else { "natives" };
    let mut row = json!({"enabled":false,"isExternal":true});
    row[key(kind)] = json!(path);
    let id = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("Invalid path")?;
    if folder {
        row["id"] = json!(id)
    }
    for old in fields(&state, kind)? {
        ensure!(
            fullkey(p, kind, old)? != fullkey(p, kind, &row)?
                && !identity(kind, old)?.eq_ignore_ascii_case(id),
            "Mod already registered / 已有同名 Mod"
        );
    }
    list(&mut state[kind])?.push(row);
    save(p, &state, &rev)?;
    Ok(())
}
pub fn unlink(p: &Profile, id: &str, kind: &str) -> Result<()> {
    let rev = revision(p)?;
    let mut state = scan(p)?;
    let previous = fields(&state, kind)?.len();
    let rows = list(&mut state[kind])?;
    rows.retain(|row| row["isExternal"] != true || identity(kind, row).ok() != Some(id));
    ensure!(
        rows.len() + 1 == previous,
        "External mod not found / 未找到该外部项"
    );
    save(p, &state, &rev)?;
    Ok(())
}
fn ignored(n: &str) -> bool {
    let lower = n.to_lowercase();
    lower.starts_with(".nmodm")
        || matches!(
            lower.as_str(),
            ".nexus_metadata.json"
                | ".ds_store"
                | "thumbs.db"
                | "desktop.ini"
                | "me3.toml"
                | ".gitignore"
                | ".git"
        )
        || [".bak", ".tmp", ".old"].iter().any(|s| lower.ends_with(s))
}
pub fn conflicts(p: &Profile) -> Result<Value> {
    // A full discovery adds unrelated disabled folders and traverses all
    // files a second time. Only the persisted entries can affect conflicts.
    let state = read_state(p)?;
    let packages = crate::ordering::active_packages(p, fields(&state, "packages")?)?;
    let mut files: HashMap<String, Vec<(usize, String, u64)>> = HashMap::new();
    let mut result = json!({"hasConflicts":false,"totalConflicts":0,"conflicts":[],"conflictsByCategory":{},"conflictsByMod":{},"winningModsCount":{},"overwrittenModsCount":{}});
    let mut count = 0;
    for (rank, m) in packages.iter().enumerate() {
        if m["missing"] == true {
            continue;
        }
        let dir = path_for(&p.mods, "packages", m)?;
        safe(&dir)?;
        if !dir.is_dir() {
            continue;
        }
        let source = strval(&m["source"])?;
        result["conflictsByMod"][source] = json!({"modName":m["id"],"modPath":source,"priorityRank":packages.len()-rank-1,"overwritesCount":0,"overwrittenByCount":0});
        let walk = WalkDir::new(&dir)
            .follow_links(false)
            .max_depth(64)
            .into_iter()
            .filter_entry(|e| {
                !ignored(&e.file_name().to_string_lossy())
                    && fs::symlink_metadata(e.path()).is_ok_and(|m| !is_link(&m))
            });
        for entry in walk {
            let entry = entry?;
            if !entry.file_type().is_file() {
                continue;
            }
            count += 1;
            ensure!(
                count <= 500_000,
                "Too many files to compare / 文件超过 50 万"
            );
            let path = entry
                .path()
                .strip_prefix(&dir)?
                .to_string_lossy()
                .replace('\\', "/");
            files.entry(path.to_lowercase()).or_default().push((
                rank,
                path,
                entry.metadata()?.len(),
            ));
        }
    }
    let mut collisions: Vec<_> = files
        .into_iter()
        .filter(|(_, items)| items.len() > 1)
        .collect();
    let group = |key: &str| {
        if key.starts_with("regulation.bin") {
            0
        } else if key.contains('/') {
            1
        } else {
            2
        }
    };
    collisions.sort_by(|a, b| (group(&a.0), &a.0).cmp(&(group(&b.0), &b.0)));
    ensure!(
        collisions.len() <= 50_000,
        "Too many conflicts to display safely / 冲突超过 5 万条"
    );
    let add = |v: &mut Value| *v = json!(v.as_u64().unwrap_or(0) + 1);
    for (key, mut records) in collisions {
        // ME3 v0.14 and YAFSML map a later provider over an earlier one.
        let (rank, path, size) = records.pop().unwrap();
        let winner = packages[rank];
        let w = strval(&winner["source"])?;
        let category = if key.starts_with("regulation.bin") {
            "regulation.bin"
        } else {
            key.split_once('/').map(|p| p.0).unwrap_or("other")
        };
        add(&mut result["conflictsByMod"][w]["overwritesCount"]);
        add(&mut result["winningModsCount"][strval(&winner["id"])?]);
        let mut overwritten = vec![];
        for (pos, _, size) in records.into_iter().rev() {
            let loser = packages[pos];
            let l = strval(&loser["source"])?;
            add(&mut result["conflictsByMod"][l]["overwrittenByCount"]);
            add(&mut result["overwrittenModsCount"][strval(&loser["id"])?]);
            overwritten.push(json!({"modName":loser["id"],"modPath":l,"sizeBytes":size}));
        }
        let row = json!({"relativePath":path,"category":category,"winningModName":winner["id"],"winningModPath":w,"winningFileSize":size,"winningPriorityRank":packages.len()-rank-1,"overwrittenMods":overwritten});
        if result["conflictsByCategory"].get(category).is_none() {
            result["conflictsByCategory"][category] = json!([])
        }
        list(&mut result["conflictsByCategory"][category])?.push(row.clone());
        list(&mut result["conflicts"])?.push(row);
    }
    let size = fields(&result, "conflicts")?.len();
    result["totalConflicts"] = json!(size);
    result["hasConflicts"] = json!(size != 0);
    Ok(result)
}

/// Re-resolve the providers from disk instead of accepting renderer-supplied
/// dependencies. A location is only a key into the current conflict report.
pub fn prioritize(p: &Profile, resources: &Path, request: &Value) -> Result<Value> {
    ensure_editable(p)?;
    let revision_before = strval(&request["revision"])?;
    let stale = "Conflict changed, refresh first / 冲突已改变，请先刷新";
    ensure!(
        request["profileId"] == p.id && revision(p)? == revision_before,
        "{stale}"
    );
    let scan = conflicts(p)?;
    let conflict = fields(&scan, "conflicts")?
        .iter()
        .find(|row| {
            row["relativePath"] == request["file"] && row["winningModPath"] == request["winner"]
        })
        .context(stale)?;
    let losers = fields(conflict, "overwrittenMods")?;
    let selected = losers
        .iter()
        .find(|row| row["modPath"] == request["source"])
        .context(stale)?;
    let id = strval(&selected["modName"])?;
    let mut providers = vec![strval(&conflict["winningModName"])?.to_owned()];
    for row in losers {
        providers.push(strval(&row["modName"])?.to_owned());
    }
    let mut state = read_state(p)?;
    let rows = list(&mut state["packages"])?;
    let index = rows
        .iter()
        .position(|row| row["enabled"] == true && row["source"] == request["source"])
        .context(stale)?;
    let mut moving = rows.remove(index);
    let destination = rows
        .iter()
        .position(|row| row["enabled"] == true && row["source"] == request["winner"])
        .context(stale)?;
    let rules_present = rows.iter().chain([&moving]).any(|row| {
        ["loadBefore", "loadAfter"]
            .iter()
            .any(|field| row[*field].as_array().is_some_and(|v| !v.is_empty()))
    });
    if rules_present {
        // Never silently delete an opposing rule. The planner will reject a
        // cycle. Optional edges do not require retaining a removed provider.
        if moving.get("loadAfter").is_none() {
            moving["loadAfter"] = json!([]);
        }
        let deps = list(&mut moving["loadAfter"])?;
        for other in &providers {
            if other != id && !deps.iter().any(|d| d["id"] == *other) {
                deps.push(json!({"id":other,"optional":true}));
            }
        }
        rows.insert(index, moving);
    } else {
        rows.insert(destination + 1, moving);
    }
    let body = if !p.managed() && !p.night() {
        render_default(p, &state)?
    } else {
        let base = p.path.parent().context("Missing profile folder")?;
        let original = profile_content(p)?;
        if p.managed() {
            let mut doc = parse(&original, p)?;
            merge_document(&mut doc, &state, base, &p.mods)?;
            render(&doc)?
        } else {
            render(&legacy_doc(p, &state, Some(&original), base)?)?
        }
    };
    crate::launcher::check_priority(p, resources, body, id, &providers)?;
    save(p, &state, revision_before)?;
    Ok(json!({"rules":rules_present}))
}

#[cfg(test)]
mod discovery_tests {
    use super::*;
    #[test]
    fn a_shared_limit_keeps_complete_roots_and_discards_the_partial_one() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        for name in ["A", "B"] {
            atomic(&root.join(name).join("regulation.bin"), b"fixture")?;
            atomic(&root.join(name).join("parts/a.dcx"), b"fixture")?;
        }
        let mut scan = Discovery::new();
        scan.remaining = 3;
        scan.discover(root)?;
        assert_eq!(scan.limit_at.as_deref(), Some("B"));
        assert_eq!(scan.regulations, ["A"]);
        assert_eq!(scan.rows.len(), 1);
        assert_eq!(scan.rows[0].1["source"], "A");
        Ok(())
    }
}
