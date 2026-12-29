//! Pure metadata preview followed by a fresh inspection and streaming commit.
//! A user-facing variant string is a key in the computed alternatives, never a path.
use crate::{
    archive::{asset, dll, validate, Input, Item, ASSET_DIRS},
    catalog::{self, Facts, Rule, Rules},
    config,
    paths::*,
    references::{references, References},
    transaction::{self, Change, Location, Movement, Record},
    Progress, Request,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs,
};
use uuid::Uuid;

type Selection = BTreeMap<usize, String>;
fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}
fn join(prefix: &str, leaf: &str) -> String {
    if prefix.is_empty() {
        leaf.to_string()
    } else {
        format!("{prefix}/{leaf}")
    }
}
fn is_typical(name: &str) -> bool {
    ASSET_DIRS.contains(&name.to_ascii_lowercase().as_str())
}
fn is_doc(path: &str) -> bool {
    matches!(
        path.to_ascii_lowercase().rsplit_once('.'),
        Some((_, "jpg" | "png" | "url" | "txt" | "md"))
    )
}
fn profile(items: &[Item]) -> Result<Option<String>> {
    let mut root = String::new();
    for _ in 0..16 {
        let mut dirs = BTreeSet::new();
        let mut docs = Vec::new();
        let mut other = false;
        for item in items.iter().filter(|s| !s.protected()) {
            let Some(rest) = item.path.strip_prefix(&root) else {
                continue;
            };
            if rest.starts_with('.') {
                continue;
            }
            if let Some((dir, _)) = rest.split_once('/') {
                dirs.insert(dir);
            } else if item.dir {
                dirs.insert(rest);
            } else if rest.to_ascii_lowercase().ends_with(".me3") {
                docs.push(&item.path);
            } else if !is_doc(rest) {
                other = true;
            }
        }
        let mods = dirs.iter().any(|p| p.eq_ignore_ascii_case("mods"));
        if !docs.is_empty() && (mods || (dirs.is_empty() && !other)) {
            ensure!(
                docs.len() == 1,
                "Choose a single .me3 file / 包中含有多个配置文件，请单独选择"
            );
            return Ok(Some(docs[0].clone()));
        }
        if other || mods || !docs.is_empty() || dirs.len() != 1 {
            break;
        }
        root.push_str(dirs.first().unwrap());
        root.push('/');
    }
    Ok(None)
}

/// Strip a "mod(s)" wrapper only when it directly holds game assets. Sibling
/// DLLs/configs are retained, and collisions are rejected before extraction.
fn normalized(items: &[Item]) -> Result<Selection> {
    let mut candidates = Selection::new();
    let mut wrappers = HashSet::new();
    for (i, item) in items.iter().enumerate().filter(|(_, v)| !v.protected()) {
        let path = &item.path;
        let (parent, name) = split(path);
        if !item.dir && asset(name) {
            wrappers.insert(parent);
        }
        for (index, _) in path.match_indices('/') {
            let (p, n) = split(&path[..index]);
            if is_typical(n) {
                wrappers.insert(p);
                break;
            }
        }
        if item.dir && is_typical(name) {
            wrappers.insert(parent);
        }
        candidates.insert(i, path.clone());
    }
    wrappers.retain(|&s| matches!(split(s).1.to_ascii_lowercase().as_str(), "mod" | "mods"));
    let mut transformed = Vec::new();
    candidates.retain(|i, path| {
        if items[*i].dir && wrappers.contains(path.as_str()) {
            return false;
        }
        let parts = path.split('/').collect::<Vec<_>>();
        let mut absolute = String::new();
        let mut output = String::new();
        for piece in parts {
            absolute = join(&absolute, piece);
            if !wrappers.contains(absolute.as_str()) {
                output = join(&output, piece);
            }
        }
        *path = output;
        transformed.push(Item {
            path: path.clone(),
            ..items[*i].clone()
        });
        true
    });
    validate(&transformed)?;
    Ok(candidates)
}

#[derive(Default)]
struct Node {
    own: bool,
    content: bool,
    has_dll: bool,
    children: BTreeSet<String>,
}
/// Pick a single package root or present a stable set of sibling variants. A
/// release-name wrapper is not part of a saved rule, so v1/High and v2/High match.
fn variants(items: &[Item], paths: &Selection) -> Result<BTreeMap<String, String>> {
    let mut nodes: BTreeMap<String, Node> = BTreeMap::new();
    let mut targets = BTreeSet::new();
    for (&index, path) in paths {
        let item = &items[index];
        if item.dir || path.split('/').any(|p| p.starts_with('.')) {
            continue;
        }
        let (parent, name) = split(path);
        let d = dll(name);
        if !is_doc(name) {
            nodes.entry(parent.into()).or_default().content = true
        }
        let mut folder = None;
        for (idx, _) in path.match_indices('/') {
            let (before, segment) = split(&path[..idx]);
            if is_typical(segment) {
                folder = Some(before);
                break;
            }
        }
        if folder.is_none() && (asset(name) || d) {
            folder = Some(parent);
        }
        if let Some(target) = folder {
            let mut cursor = target;
            nodes.entry(cursor.into()).or_default().own = true;
            loop {
                nodes.entry(cursor.into()).or_default().has_dll |= d;
                if cursor.is_empty() {
                    break;
                }
                let (parent, _) = split(cursor);
                nodes
                    .entry(parent.into())
                    .or_default()
                    .children
                    .insert(cursor.to_string());
                cursor = parent;
            }
        }
    }
    let mut todo = vec![String::new()];
    while let Some(key) = todo.pop() {
        let Some(node) = nodes.get(&key) else {
            continue;
        };
        if node.own || (node.content && node.has_dll && node.children.len() == 1) {
            targets.insert(key);
        } else {
            todo.extend(node.children.iter().cloned());
        }
    }
    ensure!(
        !targets.is_empty(),
        "No game assets or DLL found / 未找到游戏资源或 DLL"
    );
    ensure!(
        targets.len() <= 200,
        "Too many choices, select a single Mod folder / 可选版本过多，请单独选择 Mod 目录"
    );
    if targets.len() == 1 {
        return Ok(BTreeMap::from([(
            String::new(),
            targets.pop_first().unwrap(),
        )]));
    }
    let first = targets.first().unwrap();
    let mut common = String::new();
    for (i, _) in first.match_indices('/') {
        let prefix = &first[..=i];
        if !targets.iter().all(|s| s.starts_with(prefix)) {
            break;
        }
        common = prefix.to_owned();
    }
    Ok(targets
        .into_iter()
        .map(|s| (s[common.len()..].to_owned(), s))
        .collect())
}

struct Plan {
    view: Value,
    selection: Selection,
    name: String,
    variant: String,
    previous: Option<Facts>,
    impact: String,
    rule: Option<Rule>,
    check_backups: bool,
    linked: Option<Value>,
}
fn existing(l: &Layout, name: &str) -> Result<Option<Facts>> {
    let p = l.mods.join(name);
    if stat_local(&p)?.is_none() {
        return Ok(None);
    }
    Ok(Some(catalog::scan(&p)?.recognized()?))
}
fn linked(l: &Layout, req: &Request, input: &Input, name: &str) -> Result<Option<Value>> {
    if let Some(nexus) = &req.nexus {
        return Ok(Some(catalog::source_record(&l.domain, nexus)?));
    }
    let inferred = if input.archive {
        catalog::infer(&l.domain, &input.basename)
    } else {
        None
    };
    if let Some(old) = catalog::nexus(&l.mods.join(name), &l.domain) {
        if inferred.as_ref().is_none_or(|x| x["id"] != old["id"]) {
            return Ok(Some(json!({"domain":l.domain,"id":old["id"],"version":""})));
        }
    }
    Ok(inferred)
}
/// An invalid inferred stem must not prevent the user reaching review.
fn suggestion(
    l: &Layout,
    input: &Input,
    rules: &Rules,
    backups: &BTreeSet<String>,
) -> Result<String> {
    let mut units = 0;
    let stem: String = input
        .suggested
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 112
        })
        .collect();
    let digest = hash(&input.basename);
    let base = format!("Mod-{stem}-{}", &digest[..8]);
    let mut occupied = backups.clone();
    occupied.extend(rules.keys().cloned());
    if stat_local(&l.mods)?.is_some() {
        occupied.extend(
            entries(&l.mods, MAX_FILES)?
                .into_iter()
                .map(|n| n.to_lowercase()),
        );
    }
    let mut checked = 0;
    for n in 1..=occupied.len() + 8 {
        let name = if n == 1 {
            base.clone()
        } else {
            format!("{base}-{n}")
        };
        if occupied.contains(&name.to_lowercase()) || stat_local(&l.mods.join(&name))?.is_some() {
            continue;
        }
        mod_name(&name)?;
        // A disconnected or disabled profile may still point at this name.
        if !references(l, &name, &name, None)?.any() {
            return Ok(name);
        }
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    bail!("No unused Mod name found / 未找到可用名称，请重命名源文件")
}
fn plan(l: &Layout, req: &Request, input: &Input) -> Result<Plan> {
    let rules = catalog::rules(l)?;
    let invalid_stem = deployment_name(&input.suggested).is_err();
    let backups = if invalid_stem {
        catalog::backup_names(l)?
    } else {
        BTreeSet::new()
    };
    let name = match req.name.as_deref() {
        Some(explicit) => actual_name(&l.mods, deployment_name(explicit)?)?,
        None if invalid_stem => suggestion(l, input, &rules, &backups)?,
        None => actual_name(&l.mods, &input.suggested)?,
    };
    let check_backups = invalid_stem && !backups.contains(&name.to_lowercase());
    let previous = existing(l, &name)?;
    let all = normalized(&input.items)?;
    let choices = variants(&input.items, &all)?;
    let saved = rules.get(&name.to_lowercase());
    let remembered = saved.filter(|r| choices.contains_key(&r.variant));
    let variant = req
        .variant
        .as_ref()
        .or(remembered.map(|r| &r.variant))
        .unwrap_or_else(|| choices.keys().next().unwrap())
        .clone();
    let root = choices
        .get(&variant)
        .context("Unknown variant / 所选版本不存在")?;
    let prefix = if root.is_empty() {
        String::new()
    } else {
        format!("{root}/")
    };
    let mut selection = Selection::new();
    let mut bytes = 0u64;
    let mut count = 0;
    let mut skipped_scripts = 0;
    let mut dlls = Vec::new();
    let mut regulations = Vec::new();
    let mut configs = Vec::new();
    let mut assets = false;
    let mut old_configs = HashSet::new();
    if let Some(prev) = &previous {
        for (file, size) in &prev.files {
            if *size <= MAX_TEXT && config::editable(file) {
                old_configs.insert(file.to_lowercase());
            }
        }
    }
    for (i, path) in all {
        let Some(rel) = path.strip_prefix(&prefix) else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }
        let item = &input.items[i];
        if !item.dir {
            // Outer Windows launch scripts belong to a standalone distribution,
            // not to the game overlay. Keep nested game scripts untouched.
            if !rel.contains('/')
                && rel.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(ext.to_ascii_lowercase().as_str(), "bat" | "cmd" | "ps1")
                })
            {
                skipped_scripts += 1;
                continue;
            }
            bytes += item.bytes;
            count += 1;
            let (_, file) = split(rel);
            if catalog::is_package_regulation(rel) {
                regulations.push(rel.to_owned());
            }
            if dll(file) && !rel.split('/').any(|s| s.starts_with('.')) {
                dlls.push(join(&name, rel));
            }
            if asset(file) || rel.split('/').any(is_typical) {
                assets = true;
            }
            if item.bytes <= MAX_TEXT
                && config::editable(rel)
                && old_configs.contains(&rel.to_lowercase())
            {
                configs.push(rel.to_owned());
            }
        }
        selection.insert(i, rel.to_owned());
    }
    let kind = match (assets, dlls.is_empty()) {
        (true, true) => "folder",
        (true, false) => "mixed",
        (false, false) => "dll",
        _ => bail!("No Mod files / 所选版本不含 Mod"),
    };
    dlls.sort();
    configs.sort();
    let refs = references(l, &name, &name, None)?;
    let previous_stamp = previous.as_ref().map(|p| &p.signature);
    let linked = linked(l, req, input, &name)?;
    let impact = refs.revision()?;
    let revision = hash(serde_json::to_vec(&(
        &l.game,
        &l.mods,
        &input.fingerprint,
        &name,
        previous_stamp,
        &variant,
        saved,
        &linked,
        &impact,
        check_backups,
    ))?);
    let version = req
        .version
        .as_deref()
        .or_else(|| linked.as_ref().and_then(|v| v["version"].as_str()))
        .unwrap_or("");
    let version = catalog::label(version, 80)?;
    let variants: Vec<_> = choices.keys().filter(|s| !s.is_empty()).collect();
    let mut view = json!({"name":name,"source":req.source,"replaces":previous.is_some(),"kind":kind,
        "revision":revision,"bytes":bytes,"files":count,"skippedScripts":skipped_scripts,"dlls":dlls,"configs":configs,"references":refs.labels,
        "variant":variant,"variants":variants,"remembered":remembered.is_some(),"merge":remembered.is_some_and(|r|r.merge),
        "version":version,"drift":saved.is_some()&&remembered.is_none()});
    if invalid_stem && req.name.is_none() {
        view["suggestedName"] = json!(true);
    }
    // A shared asset root can make a bundle look like one variant. Keep
    // common files and all branches, but never offer to load both rule sets.
    if regulations.len() > 1 {
        regulations.sort();
        view["conflictingRegulations"] = json!(regulations);
    }
    Ok(Plan {
        view,
        selection,
        name,
        variant,
        previous,
        impact,
        rule: saved.cloned(),
        check_backups,
        linked,
    })
}

fn rule_edit(original: Option<String>, rules: Rules, changes: &mut Vec<Change>) -> Result<()> {
    if rules.is_empty() && original.is_none() {
        return Ok(());
    }
    let next = serde_json::to_string_pretty(&rules)?;
    changes.push(Change {
        record: Record::Rules,
        original,
        next,
    });
    Ok(())
}

fn swap_steps(
    l: &Layout,
    name: &str,
    previous: Option<Facts>,
    incoming: &Facts,
    source: Location,
) -> Result<Vec<Movement>> {
    let active = Location::Active(name.into());
    let mut moves = Vec::new();
    if let Some(old) = previous {
        let backup = Uuid::new_v4().to_string();
        ensure!(
            stat_local(&l.backup_dir(&backup)?)?.is_none(),
            "Backup ID collision"
        );
        moves.push(Movement {
            from: active.clone(),
            to: Location::Backup(backup, name.into()),
            stamp: old.signature,
        });
    }
    moves.push(Movement {
        from: source,
        to: active,
        stamp: incoming.signature.clone(),
    });
    Ok(moves)
}

pub(crate) fn install(l: &Layout, req: &Request, notify: &mut Progress<'_>) -> Result<Value> {
    let input = Input::open(l, req, notify)?;
    if input.archive {
        if let Some(file) = profile(&input.items)? {
            ensure!(
                req.action == "inspect",
                "Use Profile Import for this bundle / 请通过配置导入安装此整合包"
            );
            return Ok(
                json!({"profile":file,"name":file,"source":req.source,"kind":"profile","replaces":false,
                "bytes":0,"files":0,"dlls":[],"configs":[],"references":[],"revision":input.fingerprint,
                "variant":"","variants":[],"remembered":false,"merge":false,"version":""}),
            );
        }
    }
    let Plan {
        mut view,
        selection,
        name,
        variant,
        previous,
        impact,
        rule,
        check_backups,
        linked,
    } = plan(l, req, &input)?;
    if req.action == "inspect" {
        return Ok(view);
    }
    req.check(view["revision"].as_str().context("Missing revision")?)?;
    ensure!(
        variant.is_empty() || req.variant.as_deref() == Some(&variant),
        "Choose a variant first / 请先选择版本"
    );
    ensure_dir(&l.mods)?;
    ensure_dir(&l.backup)?;
    // The private staging area shares the backup volume but is never listed
    // as an install or a backup, even during a large asynchronous discard.
    let stage = crate::staging::Stage::new(&l.vault, ".install-", selection.len())?;
    let incoming = stage.path().join(&name);
    fs::create_dir(&incoming)?;
    let origin = input.basename.clone();
    input.extract(&incoming, &selection, notify)?;
    let merge = req.merge.unwrap_or(view["merge"] == true);
    let configs: Vec<String> = serde_json::from_value(view["configs"].clone())?;
    if merge && !configs.is_empty() {
        view["merged"] = json!(config::merge(&l.mods.join(&name), &incoming, &configs)?);
    }
    let version = view["version"].as_str().unwrap_or_default();
    catalog::annotate(&incoming, &origin, &variant, version, linked.as_ref())?;
    let next = catalog::scan(&incoming)?.deployable()?;
    view["installedStamp"] = json!(next.signature);
    let mut refs = references(l, &name, &name, previous.as_ref().map(|p| (p, &next)))?;
    refs.check(Some(&impact))?;
    ensure!(
        previous.is_some() || !refs.active,
        "Disable the existing reference before installing / 请先禁用配置中已存在的同名引用"
    );
    ensure!(
        !check_backups || !catalog::backup_names(l)?.contains(&name.to_lowercase()),
        "A backup now uses this name, review again / 此名称已被新备份占用，请重新确认"
    );
    let (mut rules, original) = catalog::rule_snapshot(l)?;
    ensure!(
        rules.get(&name.to_lowercase()) == rule.as_ref(),
        "Install rule changed, review again / 安装规则已变更，请重新确认"
    );
    if let Some(remember) = req.remember {
        if remember {
            rules.insert(
                name.to_lowercase(),
                Rule {
                    name: name.clone(),
                    variant,
                    merge,
                },
            );
        } else {
            rules.remove(&name.to_lowercase());
        }
        rule_edit(original, rules, &mut refs.changes)?;
    }
    let id = Uuid::new_v4().to_string();
    let moves = swap_steps(
        l,
        &name,
        previous,
        &next,
        Location::Backup(id.clone(), name.clone()),
    )?;
    notify("commit", &name, 0, 0).map_err(anyhow::Error::msg)?;
    // Publish first to a valid backup slot. If interrupted even before the
    // journal is created, the old Mod remains live and this version is usable.
    transaction::rename_directory(stage.path(), &l.backup_dir(&id)?)?;
    stage.published();
    transaction::commit(l, moves, refs.changes, || {
        // A refusal here leaves the original live and the staged version
        // in its valid backup slot, with no partially committed journal.
        let mut check = || -> Result<()> {
            references(l, &name, &name, None)?.check(Some(&impact))?;
            // Even a read-only rule can determine the chosen variant and merge
            // options. It may not have a corresponding journal edit.
            ensure!(
                catalog::rules(l)?.get(&name.to_lowercase()) == rule.as_ref(),
                "Install rule changed, review again / 安装规则已变更，请重新确认"
            );
            notify("publish", &name, 0, 0).map_err(anyhow::Error::msg)
        };
        check().map_err(|e| anyhow::anyhow!("{e:#} · Original unchanged. New version retained in backups / 原版未改动，新版本已保留在备份中 · {name} · {id}"))
    })?;
    Ok(view)
}

pub(crate) fn mutate(l: &Layout, req: &Request, notify: &mut Progress<'_>) -> Result<Value> {
    let requested = mod_name(req.name()?)?;
    let resolved = actual_name(&l.mods, requested)?;
    let name = resolved.as_str();
    let family = name.to_lowercase();
    let list = catalog::catalog(l, vec![])?;
    req.check(&list.revision)?;
    let item = list.installed.iter().find(|v| v.name == name);
    let expected = req.impact_revision.as_deref();
    let active = Location::Active(name.into());
    let commit = |moves, changes, notify: &mut Progress<'_>| -> Result<()> {
        transaction::commit(l, moves, changes, || {
            if expected.is_some() {
                references(l, name, name, None)?.check(expected)?;
            }
            if req.action == "rename" {
                ensure!(
                    catalog::rules(l)?.values().eq(list.rules.iter()),
                    "Install rules changed / 安装规则已改变，请刷新"
                );
            }
            notify("commit", name, 0, 0).map_err(anyhow::Error::msg)
        })
    };
    match req.action.as_str() {
        "forget" => {
            let (mut rules, original) = catalog::rule_snapshot(l)?;
            ensure!(
                rules.values().eq(list.rules.iter()),
                "Install rules changed / 安装规则已改变，请刷新"
            );
            ensure!(
                rules.remove(&name.to_lowercase()).is_some(),
                "No rule saved / 没有已保存的规则"
            );
            notify("commit", name, 0, 0).map_err(anyhow::Error::msg)?;
            ensure!(
                Record::Rules.read(l)? == original,
                "Install rules changed / 安装规则已改变，请刷新"
            );
            atomic_write(
                &Record::Rules.path(l)?,
                &serde_json::to_vec_pretty(&rules)?,
                false,
            )?;
            Ok(json!(true))
        }
        "remove" => {
            let live = item.context("Mod not installed / 未安装此 Mod")?;
            let refs = references(l, name, name, None)?;
            refs.check(expected)?;
            ensure!(
                !refs.active,
                "Disable this Mod and its DLLs first / 请先在 Mod 管理中禁用此 Mod 及其 DLL"
            );
            let id = Uuid::new_v4().to_string();
            let moves = vec![Movement {
                from: active,
                to: Location::Backup(id, name.into()),
                stamp: live.stamp.clone(),
            }];
            commit(moves, vec![], notify)?;
            Ok(json!(true))
        }
        "switch" | "restore" => {
            deployment_name(name)?;
            let id = req.id.as_deref().context("Missing version ID")?;
            let backup = list
                .backups
                .iter()
                .find(|v| v.id.as_deref() == Some(id) && v.name.to_lowercase() == family)
                .context("Version not found / 未找到该版本")?;
            // A user can uninstall Foo, then install foo. Keep both exact
            // spellings in the journal so a rollback restores the original paths.
            let next = catalog::scan(&l.backup_dir(id)?.join(&backup.name))?.deployable()?;
            ensure!(
                next.signature == backup.stamp,
                "Version changed / 版本已更改"
            );
            let previous = existing(l, name)?;
            ensure!(
                previous.as_ref().map(|p| &p.signature) == item.map(|v| &v.stamp),
                "Mod changed / Mod 已更改"
            );
            let refs = references(l, name, name, previous.as_ref().map(|p| (p, &next)))?;
            refs.check(expected)?;
            let moves = swap_steps(
                l,
                name,
                previous,
                &next,
                Location::Backup(id.into(), backup.name.clone()),
            )?;
            commit(moves, refs.changes, notify)?;
            Ok(json!(true))
        }
        "rename" => {
            let live = item.context("Mod not installed / 未安装此 Mod")?;
            let next = deployment_name(req.next_name.as_deref().context("Missing new Mod name")?)?;
            let next_family = next.to_lowercase();
            ensure!(
                !list.skipped.iter().any(|v| {
                    let key = v.name.to_lowercase();
                    key == family || key == next_family
                }),
                "Folder too deep to rename all versions / 部分版本目录过深，请整理后再重命名"
            );
            ensure!(
                stat_local(&l.mods.join(next))?.is_none()
                    && !list
                        .backups
                        .iter()
                        .any(|x| x.name.to_lowercase() == next.to_lowercase()),
                "A Mod or version already uses this name / 名称已被其他 Mod 或备份占用"
            );
            let refs = references(l, name, next, None)?;
            refs.check(expected)?;
            let References { mut changes, .. } = refs;
            let updated = changes.len();
            let (mut rules, original) = catalog::rule_snapshot(l)?;
            ensure!(
                rules.values().eq(list.rules.iter()),
                "Install rules changed / 安装规则已改变，请刷新"
            );
            ensure!(
                !rules.contains_key(&next.to_lowercase()),
                "A saved rule already uses this name / 名称已被其他规则占用"
            );
            if let Some(mut rule) = rules.remove(&name.to_lowercase()) {
                rule.name = next.into();
                rules.insert(next.to_lowercase(), rule);
                rule_edit(original, rules, &mut changes)?;
            }
            let mut moves = vec![Movement {
                from: active,
                to: Location::Active(next.into()),
                stamp: live.stamp.clone(),
            }];
            for old in &list.backups {
                if old.name.to_lowercase() == family {
                    let id = old.id.as_ref().context("Missing backup ID")?;
                    moves.push(Movement {
                        from: Location::Backup(id.clone(), old.name.clone()),
                        to: Location::Backup(id.clone(), next.into()),
                        stamp: old.stamp.clone(),
                    });
                }
            }
            commit(moves, changes, notify)?;
            Ok(json!({"name":next,"updated":updated}))
        }
        _ => bail!("Invalid vault operation"),
    }
}
