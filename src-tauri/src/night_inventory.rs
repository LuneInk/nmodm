//! The Nightreign default is the only profile mirrored across three formats.
//! The TOML describes what actually starts. JSON also keeps disabled items,
//! references to those items, and notes omitted by older writers.
use super::*;
use std::path::PathBuf;

pub(super) fn reconcile(p: &Profile, cache: Value) -> Result<Value> {
    let source = profile_content(p)?;
    let doc = parse(&source, p)?;
    let actual = from_doc(&doc, p.path.parent().context("Invalid profile")?, &p.mods)?;
    validate(&actual, p)?;
    // Compare the same filtered rules the old writer emitted. Do not drop
    // disabled edges just because they aren't in the runtime file.
    let expected = legacy_enabled(&cache)?;
    let mut result = empty();
    for kind in KINDS {
        let prior = fields(&cache, kind)?;
        let mut saved = HashMap::new();
        for (index, row) in prior.iter().enumerate() {
            saved.insert(fullkey(p, kind, row)?, index);
        }
        let mut projected = HashMap::new();
        for row in fields(&expected, kind)? {
            projected.insert(fullkey(p, kind, row)?, row);
        }
        let mut by_slot = Vec::with_capacity(prior.len());
        let mut edited = Vec::new();
        for (position, row) in fields(&actual, kind)?.iter().enumerate() {
            let path = fullkey(p, kind, row)?;
            let index = saved.remove(&path);
            let mut next = row.clone();
            if let Some(i) = index {
                let previous = &prior[i];
                if next.get("comment").is_none()
                    && let Some(comment) = previous.get("comment")
                {
                    next["comment"] = comment.clone();
                }
                if kind == "packages" && doc[kind][position].get("id").is_none() {
                    next["id"] = previous["id"].clone();
                }
                if let Some(runtime) = projected.get(&path) {
                    for (_, key) in RULES {
                        if rules(runtime, key)? == rules(&next, key)? {
                            if let Some(value) = previous.get(key) {
                                next[key] = value.clone()
                            } else {
                                remove_key(&mut next, key);
                            }
                        }
                    }
                    for key in ["optional", "loadEarly"] {
                        if kind == "natives" && next.get(key).is_none() && previous[key] == false {
                            next[key] = json!(false)
                        }
                    }
                }
                // Retain display-only metadata from previous versions. A new
                // path must never inherit an old DLL's execution settings.
                for (key, value) in previous.as_object().context("Invalid row")? {
                    if !matches!(
                        key.as_str(),
                        "enabled"
                            | "path"
                            | "source"
                            | "isExternal"
                            | "id"
                            | "loadAfter"
                            | "loadBefore"
                            | "optional"
                            | "loadEarly"
                            | "initializer"
                            | "initializerDelayMs"
                            | "finalizer"
                            | "missing"
                            | "comment"
                    ) {
                        next[key] = value.clone();
                    }
                }
                // serde_json preserves insertion order when writing the cache.
                // A projection with the same values must keep the user's field
                // order, otherwise a no-op save changes the inventory revision.
                if next == *previous {
                    next.clone_from(previous);
                }
            }
            by_slot.push(index);
            edited.push(next);
        }
        // Keep disabled rows at their chosen positions if the TOML's active
        // rows didn't move. A changed TOML order always takes precedence.
        let mut rows = Vec::new();
        if by_slot.iter().all(Option::is_some) && by_slot.windows(2).all(|w| w[0] < w[1]) {
            rows.extend_from_slice(prior);
            for (i, value) in by_slot.into_iter().flatten().zip(edited) {
                rows[i] = value
            }
            for &i in saved.values() {
                rows[i]["enabled"] = json!(false)
            }
        } else {
            rows = edited;
            let mut rest = saved.into_values().collect::<Vec<_>>();
            rest.sort_unstable();
            for index in rest {
                let mut inactive = prior[index].clone();
                inactive["enabled"] = json!(false);
                rows.push(inactive);
            }
        }
        result[kind] = Value::Array(rows);
    }
    validate(&result, p)?;
    Ok(result)
}

/// Before overwriting a mirror we did not produce, preserve its original bytes.
/// The manifest tracks our own last writes so ordinary toggle operations don't
/// generate redundant history. These copies are data only and never loaded.
pub(super) fn commit_mirrors(p: &Profile, mut changes: Vec<Edit>, revision_id: &str) -> Result<()> {
    let manifest = p.root.join(".nmodm/nightreign-mirrors.json");
    let last = if exists(&manifest)? {
        Some(bytes(&manifest, MAX_TEXT)?)
    } else {
        None
    };
    let previous = last
        .as_ref()
        .and_then(|v| serde_json::from_slice::<Value>(v).ok())
        .unwrap_or(Value::Null);
    let mut entries = json!({});
    let mut expected: Vec<(PathBuf, Option<String>)> =
        vec![(manifest.clone(), last.as_ref().map(digest))];
    let mut originals = Vec::new();
    for (file, next) in &changes {
        let name = file
            .file_name()
            .and_then(|v| v.to_str())
            .context("Invalid Nightreign mirror")?;
        let hash = digest(next.as_ref().context("Cannot erase a Nightreign mirror")?);
        if exists(file)? {
            let old = bytes(file, LIMIT)?;
            let before = digest(&old);
            if before != hash && previous[name] != before {
                let backup = p
                    .root
                    .join(".nmodm/nightreign-originals")
                    .join(&before)
                    .join(format!("{name}.bak"));
                if exists(&backup)? {
                    ensure!(
                        bytes(&backup, LIMIT)? == old,
                        "Original copy changed / 旧版配置副本已被修改，未覆盖原文件"
                    );
                } else {
                    expected.push((backup.clone(), None));
                    originals.push(content(backup, old));
                }
            }
            expected.push((file.clone(), Some(before)));
        } else {
            expected.push((file.clone(), None));
        }
        entries[name] = json!(hash);
    }
    changes.extend(originals);
    changes.push(change(manifest, &entries)?);
    ensure!(
        revision(p)? == revision_id,
        "Profile changed, reload / 配置已变更，请刷新"
    );
    commit_checked(
        &p.root,
        changes,
        &expected
            .iter()
            .map(|(file, hash)| (file.as_path(), hash.clone()))
            .collect::<Vec<_>>(),
    )
}
