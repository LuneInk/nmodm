//! Rebase by the resolved file location, never by a DLL basename alone. Edits
//! are planned alongside the swap and applied under its one rollback journal.
use crate::{
    catalog::Facts,
    paths::*,
    transaction::{Change, Record},
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Component, Path, PathBuf},
};
use toml_edit::{DocumentMut, Item};

#[derive(Default)]
pub(crate) struct References {
    pub labels: BTreeSet<String>,
    pub active: bool,
    pub changes: Vec<Change>,
    matched: bool,
    // Record identities, not display labels, distinguish same-name profiles.
    // Include disabled references and dependency edits in the original file.
    documents: BTreeSet<String>,
}

impl References {
    fn capture(&mut self, record: &Record, label: &str, active: bool, content: &str) -> Result<()> {
        if std::mem::take(&mut self.matched) {
            self.documents.insert(hash(serde_json::to_vec(&(
                record,
                label,
                active,
                hash(content),
            ))?));
        }
        Ok(())
    }
    pub fn any(&self) -> bool {
        !self.documents.is_empty()
    }
    pub fn check(&self, expected: Option<&str>) -> Result<()> {
        if let Some(expected) = expected {
            ensure!(
                self.revision()? == expected,
                "Profile references changed, review again / 方案引用已变更，请重新确认"
            );
        }
        Ok(())
    }
    pub fn revision(&self) -> Result<String> {
        Ok(crate::paths::hash(serde_json::to_vec(&(
            &self.labels,
            &self.documents,
            self.active,
        ))?))
    }
}

struct Source {
    record: Record,
    label: String,
    active: bool,
}
fn sources(l: &Layout) -> Result<Vec<Source>> {
    let mut list = Vec::new();
    let index = l.workspace.join("profiles/index.json");
    let mut default = true;
    if stat_local(&index)?.is_some() {
        let data: Value = serde_json::from_str(read_text(&index)?.trim_start_matches('\u{feff}'))?;
        ensure!(
            data["gameId"] == l.game && data["version"] == 1,
            "Invalid profile index / 配置索引无效"
        );
        let profiles = data["profiles"]
            .as_array()
            .context("Missing profile index")?;
        ensure!(profiles.len() <= 1024, "Too many profiles / 配置过多");
        let active = data["activeId"]
            .as_str()
            .context("Invalid active profile")?;
        default = active == "default";
        let mut seen = BTreeSet::new();
        for item in profiles {
            let id = item["id"].as_str().context("Invalid profile ID")?;
            ensure!(
                uuid(id) && seen.insert(id),
                "Invalid profile ID / 配置编号无效"
            );
            let label = item["name"]
                .as_str()
                .context("Invalid profile name")?
                .to_owned();
            list.push(Source {
                record: Record::Managed(id.to_owned()),
                label,
                active: active == id,
            });
        }
        ensure!(
            default || seen.contains(active),
            "Invalid active profile / 当前配置不存在"
        );
    }
    let night = l.game == "nightreign";
    let has_state = stat_local(&l.state)?.is_some();
    // Match inventory::read_state. The Nightreign TOML, when present, is
    // authoritative over the cached JSON and the generated mirror.
    let original = night && stat_local(&l.profile)?.is_some();
    let current = night && stat_local(&l.default_mods.join("current.me3"))?.is_some();
    for (record, selected) in [
        (Record::State, !original && has_state),
        (Record::Profile, original || (!has_state && !current)),
        (Record::Current, !original && !has_state && current),
    ] {
        if record == Record::Current && !night {
            continue;
        }
        list.push(Source {
            record,
            label: "Default".into(),
            active: default && selected,
        });
    }
    if night {
        // Preserve legacy journal targets at the default root. Profiles with a
        // custom Mods root keep an independent list/ tree next to their assets.
        let mut scan = |mods: &Path, record: fn(String) -> Record| -> Result<()> {
            let presets = mods.join("list");
            if stat_local(&presets)?.is_some_and(|m| m.is_dir()) {
                for file in entries(&presets, 2048)? {
                    if !file.starts_with('.') && file.to_ascii_lowercase().ends_with(".me3") {
                        list.push(Source {
                            record: record(file.clone()),
                            label: file,
                            active: false,
                        });
                    }
                }
            }
            Ok(())
        };
        scan(&l.default_mods, Record::Legacy)?;
        if key(&l.mods) != key(&l.default_mods) {
            scan(&l.mods, Record::ScopedLegacy)?;
        }
    } else {
        let presets = l.workspace.join("presets");
        if stat_local(&presets)?.is_some_and(|m| m.is_dir()) {
            for file in entries(&presets, 2048)? {
                if let Some(id) = file.strip_suffix(".json").filter(|id| uuid(id)) {
                    list.push(Source {
                        record: Record::Preset(id.into()),
                        label: file,
                        active: false,
                    });
                }
            }
        }
    }
    Ok(list)
}

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in p.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}
fn slash(s: &str) -> String {
    s.replace('\\', "/")
}
fn basename(s: &str) -> String {
    s.rsplit(['\\', '/']).next().unwrap_or(s).to_owned()
}
fn local_file(base: &Path, legacy: Option<&Path>, raw: &str) -> PathBuf {
    let portable = slash(raw);
    let path = Path::new(&portable);
    if path.is_absolute() {
        return normalize(path);
    }
    if let Some(mods) = legacy {
        let s = portable.strip_prefix("./").unwrap_or(&portable);
        if s.to_ascii_lowercase().starts_with("mods/") {
            return normalize(&mods.join(&s[5..]));
        }
        if s.to_ascii_lowercase().starts_with("../mods/") {
            return normalize(&mods.join(&s[8..]));
        }
        if !s.starts_with("../") {
            return normalize(&mods.join(s));
        }
    }
    normalize(&base.join(path))
}

struct Rewrite<'a> {
    old: &'a str,
    next: &'a str,
    root: PathBuf,
    removed: BTreeSet<String>,
    replacement: Option<String>,
    missing_packages: BTreeSet<String>,
}
impl<'a> Rewrite<'a> {
    fn new(
        layout: &'a Layout,
        old: &'a str,
        next: &'a str,
        swapping: Option<(&Facts, &Facts)>,
    ) -> Self {
        let mut result = Self {
            old,
            next,
            root: layout.mods.join(old),
            removed: BTreeSet::new(),
            replacement: None,
            missing_packages: BTreeSet::new(),
        };
        if let Some((previous, incoming)) = swapping {
            let difference = |a: &BTreeSet<String>, b: &BTreeSet<String>| {
                let keys: BTreeSet<_> = b.iter().map(|s| s.to_lowercase()).collect();
                a.iter()
                    .filter(|f| !keys.contains(&f.to_lowercase()))
                    .cloned()
                    .collect::<BTreeSet<_>>()
            };
            result.removed = difference(&previous.dlls, &incoming.dlls)
                .into_iter()
                .map(|s| s.to_lowercase())
                .collect();
            let mut added = difference(&incoming.dlls, &previous.dlls);
            if result.removed.len() == 1 && added.len() == 1 {
                result.replacement = added.pop_first();
            }
            result.missing_packages = difference(&previous.packages, &incoming.packages)
                .into_iter()
                .map(|s| s.to_lowercase())
                .collect();
        }
        result
    }
    fn rebase(&self, file: &Path, raw: &str, native: bool, required: bool) -> Result<String> {
        let tail = file
            .components()
            .skip(self.root.components().count())
            .map(|p| p.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<String>>();
        let suffix = tail.join("/");
        let mut updated = &suffix;
        if native && self.removed.contains(&suffix.to_lowercase()) {
            if let Some(new) = &self.replacement {
                updated = new;
            } else if required {
                bail!("Disable the missing DLL first / 请先禁用将缺失的 DLL · {raw}");
            }
        }
        if !native && required && self.missing_packages.contains(&suffix.to_lowercase()) {
            bail!("Disable the missing package first / 请先禁用将缺失的 Mod · {raw}");
        }
        if self.old == self.next && updated == &suffix {
            return Ok(raw.to_owned());
        }
        let cleaned = slash(raw);
        let mut parts = cleaned.trim_end_matches('/').split('/').collect::<Vec<_>>();
        ensure!(
            parts.len() > tail.len(),
            "Cannot rebase profile path / 无法更新配置路径"
        );
        parts.truncate(parts.len() - tail.len());
        let replaced = parts.pop().context("Missing source component")?;
        ensure!(
            replaced.to_lowercase() == self.old.to_lowercase(),
            "Ambiguous reference, preserved / 存在歧义引用，已保留原件"
        );
        parts.push(self.next);
        if !updated.is_empty() {
            parts.push(updated);
        }
        let new = parts.join("/");
        if raw.contains('\\') && !raw.contains('/') {
            Ok(new.replace('/', "\\"))
        } else {
            Ok(new)
        }
    }
    // Scanned packages use their Mods-relative path as the ID, including
    // subfolders. A user-defined ID may share the prefix without naming this
    // package. Only rebase it when the entire ID matches the resolved path.
    fn renamed_package_id(&self, file: &Path, id: &str) -> Option<String> {
        let suffix = id.strip_prefix(self.old)?;
        if self.old == self.next || key(file) != key(&self.root) + &slash(suffix).to_lowercase() {
            return None;
        }
        Some(format!("{}{suffix}", self.next))
    }
    fn group(
        &self,
        rows: &mut [Value],
        native: bool,
        base: &Path,
        legacy: Option<&Path>,
        source: &Source,
        result: &mut References,
    ) -> Result<()> {
        let mut renamed = BTreeMap::new();
        let mut originals = BTreeMap::<String, usize>::new();
        let mut changed = false;
        let mut paths = BTreeSet::new();
        let mut identities = BTreeSet::new();
        let mut duplicates = false;
        for row in rows.iter_mut() {
            let field = if native || row.get("source").is_none() {
                "path"
            } else {
                "source"
            };
            let Some(raw) = row[field].as_str().map(str::to_owned) else {
                // ME3 v1 also accepts a string path in legacy presets.
                if let Some(raw) = row.as_str().map(str::to_owned) {
                    let file = local_file(base, legacy, &raw);
                    if inside(&self.root, &file) {
                        result.matched = true;
                        result.labels.insert(source.label.clone());
                        result.active |= source.active;
                        let new = self.rebase(&file, &raw, native, true)?;
                        changed |= new != raw;
                        *row = Value::String(new);
                    }
                    continue;
                }
                bail!("Invalid Mod entry / 配置中有无效条目 · {}", source.label)
            };
            let enabled = row.get("enabled").is_none_or(|v| v != false);
            let id = if native {
                Some(basename(&raw))
            } else {
                row["id"].as_str().map(str::to_owned)
            };
            if let Some(id) = &id {
                *originals.entry(id.clone()).or_default() += 1;
            }
            let file = local_file(base, legacy, &raw);
            if inside(&self.root, &file) {
                result.matched = true;
                if enabled {
                    result.labels.insert(source.label.clone());
                    result.active |= source.active;
                }
                let new = self.rebase(&file, &raw, native, enabled && row["optional"] != true)?;
                if new != raw {
                    row[field] = Value::String(new.clone());
                    if let Some(m) = row.as_object_mut() {
                        m.remove("missing");
                    }
                    if native {
                        let old_id = basename(&raw);
                        let new_id = basename(&new);
                        if old_id != new_id {
                            renamed.insert(old_id, new_id);
                        }
                    } else if let Some(old_id) = id {
                        if let Some(new_id) = self.renamed_package_id(&file, &old_id) {
                            row["id"] = Value::String(new_id.clone());
                            renamed.insert(old_id, new_id);
                        }
                    }
                    changed = true;
                }
            }
            let new = row[field].as_str().context("Invalid Mod path")?;
            duplicates |= !paths.insert(key(&local_file(base, legacy, new)));
            let id = if native {
                Some(basename(new))
            } else {
                row["id"].as_str().map(str::to_owned)
            };
            if let Some(id) = id.filter(|_| enabled) {
                duplicates |= !identities.insert(id.to_lowercase());
            }
        }
        if !changed {
            return Ok(());
        }
        ensure!(
            !duplicates,
            "Update would duplicate a Mod path or ID / 更新后路径或标识将重复 · {}",
            source.label
        );
        for row in rows.iter_mut() {
            for field in ["loadBefore", "loadAfter", "load_before", "load_after"] {
                if let Some(deps) = row.get_mut(field).and_then(Value::as_array_mut) {
                    for dep in deps {
                        let Some(id) = dep.as_str().or_else(|| dep["id"].as_str()) else {
                            continue;
                        };
                        if let Some(value) = renamed.get(id) {
                            ensure!(
                                originals.get(id) == Some(&1),
                                "Ambiguous dependency / 依赖关系不明确 · {id}"
                            );
                            if dep.is_string() {
                                *dep = Value::String(value.clone());
                            } else {
                                dep["id"] = Value::String(value.clone());
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }
    fn document(
        &self,
        doc: &mut Value,
        base: &Path,
        legacy: Option<&Path>,
        source: &Source,
        result: &mut References,
    ) -> Result<()> {
        for (field, native) in [
            ("packages", false),
            ("package", false),
            ("natives", true),
            ("native", true),
        ] {
            if let Some(group) = doc.get_mut(field) {
                let rows = group
                    .as_array_mut()
                    .context("Invalid profile Mod list / 配置中的 Mod 列表无效")?;
                self.group(rows, native, base, legacy, source, result)?;
            }
        }
        if let Some(group) = doc.get_mut("mods").and_then(Value::as_object_mut) {
            for item in group.values_mut() {
                let raw = item["path"].as_str().context("Invalid v2 path")?.to_owned();
                let file = local_file(base, legacy, &raw);
                if inside(&self.root, &file) {
                    result.matched = true;
                    let enabled = item["enabled"] != false;
                    if enabled {
                        result.labels.insert(source.label.clone());
                        result.active |= source.active
                    }
                    let new = self.rebase(
                        &file,
                        &raw,
                        raw.to_ascii_lowercase().ends_with(".dll"),
                        enabled && item["optional"] != true,
                    )?;
                    item["path"] = Value::String(new);
                }
            }
        }
        Ok(())
    }
}

// Only replace changed text nodes in the parsed original. Re-serializing a
// generated default profile from a generic map would invalidate its ownership
// check and lose comments in named profiles.
fn toml_delta(node: &mut Item, before: &Value, after: &Value) -> Result<()> {
    if before == after {
        return Ok(());
    }
    match (before, after) {
        (Value::Object(a), Value::Object(b)) => {
            ensure!(a.len() == b.len(), "Unexpected TOML edit");
            for (k, v) in a {
                let next = b.get(k).context("TOML structure changed")?;
                if v != next {
                    toml_delta(node.get_mut(k).context("Missing TOML field")?, v, next)?;
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            ensure!(a.len() == b.len(), "Unexpected TOML list change");
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                if x != y {
                    toml_delta(node.get_mut(i).context("Missing TOML row")?, x, y)?;
                }
            }
        }
        (Value::String(a), Value::String(b)) => {
            ensure!(node.as_str() == Some(a.as_str()), "Unexpected TOML value");
            let old = node.as_value_mut().context("Invalid TOML value")?;
            let decor = old.decor().clone();
            *old = toml_edit::Value::from(b.as_str());
            *old.decor_mut() = decor;
        }
        _ => bail!("Unsupported profile edit / 配置格式无法无损更新"),
    }
    Ok(())
}

fn reencode(text: &str, before: &Value, after: &Value, is_json: bool) -> Result<String> {
    let mut output = if is_json {
        serde_json::to_string_pretty(after)?
    } else {
        let mut doc = text.trim_start_matches('\u{feff}').parse::<DocumentMut>()?;
        toml_delta(doc.as_item_mut(), before, after)?;
        let out = doc.to_string();
        ensure!(
            toml::from_str::<Value>(&out)? == *after,
            "TOML verification failed / 配置校验失败"
        );
        out
    };
    if text.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    if text.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    Ok(output)
}

pub(crate) fn references(
    l: &Layout,
    old: &str,
    next: &str,
    swap: Option<(&Facts, &Facts)>,
) -> Result<References> {
    let rewrite = Rewrite::new(l, old, next, swap);
    let mut refs = References::default();
    let mut budget = 64 * MIB;
    for mut src in sources(l)? {
        let Some(content) = src.record.read(l)? else {
            ensure!(
                !matches!(
                    src.record,
                    Record::Managed(_)
                        | Record::Preset(_)
                        | Record::Legacy(_)
                        | Record::ScopedLegacy(_)
                ),
                "Profile missing / 配置丢失，请先检查 · {}",
                src.label
            );
            continue;
        };
        budget = budget
            .checked_sub(content.len() as u64)
            .context("Reference scan limit / 配置文件总量过大")?;
        let raw = content.trim_start_matches('\u{feff}');
        let is_json = matches!(src.record, Record::State | Record::Preset(_));
        let before: Value = if is_json {
            serde_json::from_str(raw)?
        } else {
            toml::from_str(raw)?
        };
        let mut after = before.clone();
        let legacy = match &src.record {
            Record::ScopedLegacy(_) => Some(l.mods.as_path()),
            Record::Profile | Record::Current | Record::Legacy(_) if l.game == "nightreign" => {
                Some(l.default_mods.as_path())
            }
            _ => None,
        };
        let mut base = if is_json {
            l.default_mods.clone()
        } else {
            src.record
                .path(l)?
                .parent()
                .context("Missing profile parent")?
                .to_owned()
        };
        let doc = if matches!(src.record, Record::Preset(_)) {
            if let Some(root) = after["modsRoot"].as_str() {
                base = PathBuf::from(root);
            }
            if let Some(name) = after["name"].as_str() {
                src.label = name.to_owned();
            }
            after.get_mut("state").context("Invalid preset")?
        } else {
            &mut after
        };
        ensure!(doc.is_object(), "Invalid profile document / 无效的配置");
        if is_json {
            ensure!(
                doc["packages"].is_array() && doc["natives"].is_array(),
                "Invalid Mod state / Mod 状态无效"
            );
        }
        rewrite
            .document(doc, &base, legacy, &src, &mut refs)
            .with_context(|| format!("Profile / 配置 · {}", src.label))?;
        refs.capture(&src.record, &src.label, src.active, &content)?;
        if before != after {
            let output = reencode(&content, &before, &after, is_json)?;
            refs.changes.push(Change {
                record: src.record,
                original: Some(content),
                next: output,
            });
        }
    }
    if let Some(content) = Record::External.read(l)? {
        let before: Value = serde_json::from_str(content.trim_start_matches('\u{feff}'))?;
        let mut after = before.clone();
        for (field, native) in [("packages", false), ("natives", true)] {
            if let Some(group) = after.get_mut(field).and_then(Value::as_object_mut) {
                let mut remap = Vec::new();
                for (name, path) in group.iter_mut() {
                    let Some(raw) = path.as_str() else { continue };
                    let file = local_file(&l.default_mods, None, raw);
                    if !inside(&rewrite.root, &file) {
                        continue;
                    }
                    refs.matched = true;
                    let updated = rewrite.rebase(&file, raw, native, false)?;
                    if native && basename(raw) == *name && basename(&updated) != *name {
                        remap.push((name.clone(), basename(&updated)));
                    }
                    *path = Value::String(updated);
                }
                for (old, new) in remap {
                    for group in [field, "native_comments"] {
                        if let Some(m) = after.get_mut(group).and_then(Value::as_object_mut) {
                            if let Some(data) = m.remove(&old) {
                                ensure!(
                                    m.insert(new.clone(), data).is_none(),
                                    "Duplicate external Mod ID"
                                );
                            }
                        }
                    }
                }
            }
        }
        refs.capture(&Record::External, "", false, &content)?;
        if before != after {
            let next = reencode(&content, &before, &after, true)?;
            refs.changes.push(Change {
                record: Record::External,
                original: Some(content),
                next,
            });
        }
    }
    Ok(refs)
}
