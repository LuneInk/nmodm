//! Run by scripts/test-profile-parity.cjs. The old TypeScript implementation
//! prepares files, this test exercises the native host, then TypeScript reads
//! back the Rust outputs. No calls to production UI or production data roots.
use crate::{
    codec,
    games::{self, Game, Profile},
    inventory, ordering, profiles,
    storage::{self, fields, safe, strval},
};
use anyhow::{Context, Result, ensure};
use nmodm_sharing::{Export, ImportSource};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

fn outcome<T: Serialize>(result: Result<T>) -> Value {
    match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(error) => json!({"ok":false,"error":format!("{error:#}")}),
    }
}

/// A complete pre-upgrade copy must remain byte-identical after later edits.
/// Only the known fixture paths are restored into a second disposable root.
fn snapshot(root: &Path, data: &Value) -> Result<BTreeMap<PathBuf, String>> {
    let mut baseline = BTreeMap::new();
    for game in fields(data, "games")? {
        for file in fields(game, "baseline")? {
            let rel = storage::relative(strval(file)?)?;
            let bytes = storage::bytes(&root.join(&rel), storage::MAX_TEXT)?;
            ensure!(
                baseline.insert(rel, storage::digest(bytes)).is_none(),
                "Duplicate baseline"
            );
        }
    }
    storage::snapshot(root)?;
    Ok(baseline)
}

fn restore_snapshot(
    root: &Path,
    restored: &Path,
    mut baseline: BTreeMap<PathBuf, String>,
) -> Result<()> {
    storage::snapshot(root)?;
    let backup = root.join(".nmodm/pre-v2");
    let manifest = storage::read(&backup.join("manifest.json"))?;
    let records = fields(&manifest, "files")?;
    ensure!(
        manifest["version"] == 1 && records.len() == baseline.len(),
        "Snapshot coverage changed"
    );
    for entry in records {
        let rel = storage::relative(strval(&entry["path"])?)?;
        let original = baseline
            .remove(&rel)
            .context("Unexpected or duplicate path in snapshot")?;
        let body = storage::bytes(&backup.join(&rel), storage::MAX_TEXT)?;
        ensure!(
            entry["sha256"] == original && storage::digest(&body) == original,
            "Snapshot mismatch"
        );
        let target = restored.join(&rel);
        storage::dir(target.parent().context("No restore folder")?)?;
        fs::File::create_new(target)?.write_all(&body)?;
    }
    ensure!(baseline.is_empty(), "Missing pre-upgrade file");
    println!(
        "Verified {} snapshot entries and restored them to a second fixture",
        records.len()
    );
    Ok(())
}

fn parse_case(g: &Game, case: &Value) -> Result<Value> {
    let raw = strval(&case["raw"])?;
    let parsed = if case["imported"] == true {
        profiles::imported(g, raw)
    } else {
        codec::parse(raw, g)
    };
    let mut row = json!({});
    if let Ok(doc) = &parsed {
        row["v1"] = outcome(codec::render(doc));
        row["v2"] = outcome(codec::v2(doc, g));
    }
    row["parsed"] = outcome(parsed);
    for format in ["v1", "v2"] {
        if let Some(source) = case[format]["value"].as_str() {
            row[format!("read_{format}")] = outcome(codec::parse(source, g));
        }
    }
    Ok(row)
}

/// Save through the actual renderer-facing entry point, reload, then save the
/// reloaded data. The revision covers the index, both legacy mirrors and state.
fn cycle(p: &Profile, edit: &Value) -> Result<Value> {
    let old = inventory::revision(p)?;
    let first = inventory::save_inventory(p, edit, &old)?;
    let fresh = inventory::revision(p)?;
    ensure!(
        old != fresh && first["revision"] == fresh,
        "Save did not advance the revision"
    );
    ensure!(
        inventory::save_inventory(p, edit, &old).is_err(),
        "Stale revision was accepted"
    );
    ensure!(
        fresh == inventory::revision(p)?,
        "A stale save touched a file"
    );
    let state = inventory::read_state(p)?;
    let content = inventory::profile_content(p)?;
    let snapshot = inventory::scan(p)?;
    let second = inventory::save_inventory(p, &state, &fresh)?;
    let stable = second["revision"] == fresh
        && inventory::revision(p)? == fresh
        && inventory::read_state(p)? == state
        && inventory::profile_content(p)? == content;
    Ok(json!({"state":state,"content":content,"snapshot":snapshot,"stable":stable}))
}

fn bundles(p: &Profile, format: &str) -> Result<Value> {
    let mut progress = |_: &str, _: &str, _: u64, _: u64| Ok(());
    let output = p.ws.join("outputs");
    let destination = output.join(format!("rust-{format}.zip"));
    let doc = codec::parse(&inventory::profile_content(p)?, &p.game)?;
    let plan = Export::inspect(doc, &p.name, &p.path, &p.mods, &destination, &mut progress)?;
    let body = if format == "v2" {
        codec::v2(plan.document(), &p.game)?
    } else {
        codec::render(plan.document())?
    };
    let summary = plan.write(&body, &mut progress)?;
    let input = output.join(format!("typescript-{format}.zip"));
    let source = ImportSource::open(&p.root, json!({"gameId":p.game.id}), &input, &mut progress)?;
    let doc = profiles::imported(&p.game, &codec::profile_text(&source.file)?)?;
    let plan = source.prepare(doc, &p.mods)?;
    ensure!(
        plan.summary()["bundled"] == true && plan.summary()["unresolved"] == 0,
        "Bundled assets could not be resolved"
    );
    let item = plan.commit(&mut progress, |name, doc, from, mods| {
        profiles::add(&p.game, name, doc, from, Some(mods), false)
    })?;
    let imported = p.game.profile(strval(&item["id"])?)?;
    ensure!(
        imported.mods.parent() == Some(p.ws.join("profile-mods").as_path()),
        "Expected isolated bundle root"
    );
    let state = inventory::read_state(&imported)?;
    let scan = inventory::scan(&imported)?;
    Ok(json!({"packed":summary,"id":imported.id,"state":state,"scan":scan}))
}

fn roundtrip(g: &Game, row: &Value) -> Result<Value> {
    let source = g.ws.join("drop/导入.me3");
    let before = g.index()?;
    let entry = profiles::import(g, &source, false)?;
    let p = g.profile(strval(&entry["id"])?)?;
    ensure!(
        g.index()?["activeId"] == before["activeId"],
        "Import changed active profile"
    );
    let named = inventory::profile_content(&p)?;
    let state = inventory::read_state(&p)?;
    let mut edited = codec::parse(&named, g)?;
    codec::merge_document(
        &mut edited,
        &row["edit"],
        p.path.parent().context("Missing parent")?,
        &p.mods,
    )?;
    let merged = codec::render(&edited)?;
    codec::parse(&merged, g)?;
    let mut exported = json!({});
    let mut reopened = json!({});
    let mut foreign = json!({});
    let mut defaults = json!({});
    let mut archives = json!({});
    for format in ["v1", "v2"] {
        archives[format] =
            bundles(&p, format).context("Import the TS bundle and export native bundle")?;
        let default = g.profile("default")?;
        let original =
            g.ws.join("outputs")
                .join(format!("default-rust-{format}.me3"));
        profiles::export(&default, &original, format)?;
        defaults[format] = json!(codec::profile_text(&original)?);
        let destination = g.ws.join("outputs").join(format!("rust-{format}.me3"));
        profiles::export(&p, &destination, format)?;
        let raw = codec::profile_text(&destination)?;
        reopened[format] = codec::parse(&raw, g)?;
        exported[format] = json!(raw);
        let ts =
            g.ws.join("outputs")
                .join(format!("typescript-{format}.me3"));
        foreign[format] = codec::parse(&codec::profile_text(&ts)?, g)?;
    }
    let saved = cycle(&p, &row["edit"]).context("Save named profile")?;
    let mut edit = row["saved"].clone();
    edit["packages"][0]["comment"] = json!("Rust roundtrip");
    let default = cycle(&g.profile("default")?, &edit).context("Save default profile")?;
    ensure!(
        g.index()?["activeId"] == before["activeId"],
        "Editing changed active profile"
    );
    Ok(json!({
        "id":entry["id"],"named":named,"state":state,"merged":merged,
        "defaults":defaults,"exported":exported,"reopened":reopened,"foreign":foreign,
        "saved":saved,"default":default,"bundles":archives
    }))
}

fn metadata_conflicts(p: &Profile) -> Result<Value> {
    for name in ["Base", "Overlay"] {
        for file in [".nmodm-version.json", ".NMODM-fixture"] {
            fs::File::create_new(p.mods.join(name).join(file))?.write_all(b"{}")?;
        }
    }
    inventory::conflicts(p)
}

/// Exercise vault edits against the same files that the old release owns.
/// A textually different default .me3 can be rejected even if TOML still parses.
fn version_files(p: &Profile, row: &Value) -> Result<Value> {
    let original = p.game.profile(strval(&row["legacyId"])?)?;
    let send = |mut v: Value| {
        v["gameId"] = json!(p.game.id);
        v["modsPath"] = json!(p.mods);
        nmodm_vault::dispatch(&p.root, v).map_err(anyhow::Error::msg)
    };
    let mutate = |mut v: Value| {
        v["revision"] = send(json!({"action":"list"}))?["revision"].clone();
        send(v)
    };
    let before = inventory::read_state(p)?;
    let raw = codec::profile_text(&p.path)?;
    let named = inventory::read_state(&original)?;
    mutate(json!({"action":"rename","name":"Engine","nextName":"插件目录"}))?;
    let renamed = inventory::read_state(p)?;
    ensure!(
        renamed["natives"][0]["path"] == "插件目录/Loader.dll"
            && inventory::read_state(&original)?["natives"][0]["path"] == "插件目录/Bridge.dll",
        "Rename did not update both profiles"
    );
    mutate(json!({"action":"rename","name":"插件目录","nextName":"Engine"}))?;
    let folder = p.ws.join("drop/替换件");
    storage::dir(&folder)?;
    for name in ["Loader.dll", "Next.dll"] {
        fs::File::create_new(folder.join(name))?.write_all(b"new fixture")?;
    }
    let mut request = json!({"action":"inspect","source":folder,"name":"Engine","version":"2.0"});
    let plan = send(request.clone())?;
    request["action"] = json!("install");
    request["revision"] = plan["revision"].clone();
    request["variant"] = plan["variant"].clone();
    send(request)?;
    let updated = inventory::read_state(p)?;
    let new_named = inventory::read_state(&original)?;
    ensure!(
        updated["natives"][1]["path"] == "Engine/Next.dll"
            && updated["natives"][0]["loadAfter"][0]["id"] == "Next.dll"
            && new_named["natives"][0]["path"] == "Engine/Next.dll"
            && new_named["natives"][1]["loadAfter"][0]["id"] == "Next.dll",
        "DLL references or dependencies were lost"
    );
    let list = send(json!({"action":"list"}))?;
    let prior = fields(&list, "backups")?
        .iter()
        .find(|row| row["name"] == "Engine")
        .context("Previous version not retained")?;
    mutate(json!({"action":"switch","name":"Engine","id":prior["id"]}))?;
    ensure!(
        storage::bytes(&p.mods.join("Engine/Bridge.dll"), 64)? == b"bridge"
            && storage::bytes(&p.mods.join("Engine/Loader.dll"), 64)? == b"loader"
            && !p.mods.join("Engine/Next.dll").exists(),
        "Restored Mod bytes differ"
    );
    ensure!(
        inventory::read_state(p)? == before && inventory::read_state(&original)? == named,
        "Restored profile state differs"
    );
    ensure!(
        codec::profile_text(&p.path)? == raw,
        "Default profile formatting changed"
    );
    Ok(json!(true))
}

fn named_winner(g: &Game, fixture: &str) -> Result<Value> {
    let entry = profiles::import(g, &g.ws.join("drop").join(fixture), false)?;
    let p = g.profile(strval(&entry["id"])?)?;
    let report = inventory::conflicts(&p)?;
    let collisions = fields(&report, "conflicts")?;
    let winner = &collisions.first().context("No conflict to resolve")?["winningModName"];
    ensure!(
        collisions.len() >= 3 && collisions.iter().all(|c| c["winningModName"] == *winner),
        "Conflicting files disagree about the winner"
    );
    Ok(winner.clone())
}

fn ordering(case: &Value, strict: bool) -> Result<Value> {
    let kind = strval(&case["kind"])?;
    let rows = codec::order(kind, fields(case, "rows")?, strict)?;
    let ids = rows
        .iter()
        .map(|row| codec::identity(kind, row))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!(ids))
}

// The 0.14 CLI calls sort_dependencies on every declared row, then drops
// disabled entries. Exercise that step independently of the active-only API.
fn raw_order(case: &Value) -> Result<Value> {
    let kind = strval(&case["kind"])?;
    let rows = fields(case, "rows")?;
    let ids = rows
        .iter()
        .map(|row| codec::identity(kind, row).map(str::to_owned))
        .collect::<Result<Vec<_>>>()?;
    let rules = |key| {
        rows.iter()
            .map(|row| codec::rules(row, key))
            .collect::<Result<Vec<_>>>()
    };
    let indexes = nmodm_order::me3_order(&ids, &rules("loadAfter")?, &rules("loadBefore")?)
        .map_err(anyhow::Error::msg)?;
    Ok(json!(
        indexes.into_iter().map(|i| &ids[i]).collect::<Vec<_>>()
    ))
}

/// The host repairs only inverted edges. Check the on-disk document, in-memory
/// runtime copy, and conflict resolver independently of the raw ME3 sorter.
fn stabilized(p: &Profile, case: &Value) -> Result<Value> {
    let rows = fields(case, "rows")?;
    let state = json!({"packages":rows,"natives":[]});
    let source = inventory::render_default(p, &state)?;
    let mut doc = codec::parse(&source, &p.game)?;
    let original = doc.clone();
    let conflicts = ordering::active_packages(p, rows)?
        .iter()
        .map(|row| row["id"].clone())
        .collect::<Vec<_>>();
    let repairs = ordering::stabilize(p, &mut doc)?;
    let unchanged = original == doc;
    let rules_cleared = fields(&doc, "packages")?
        .iter()
        .all(|r| r.get("load_after").is_none() && r.get("load_before").is_none());
    let once = doc.clone();
    ensure!(
        ordering::stabilize(p, &mut doc)? == 0 && doc == once,
        "Repair was not idempotent"
    );
    let reread = codec::parse(&codec::render(&doc)?, &p.game)?;
    let effective = codec::from_doc(&reread, p.path.parent().context("Missing parent")?, &p.mods)?;
    let order = codec::order("packages", fields(&effective, "packages")?, true)?
        .iter()
        .map(|row| row["id"].clone())
        .collect::<Vec<_>>();
    Ok(
        json!({"repairs":repairs,"unchanged":unchanged,"rulesCleared":rules_cleared,
        "runtime":order,"conflicts":conflicts}),
    )
}

fn order_checks(case: &Value) -> Result<Value> {
    let kind = strval(&case["kind"])?;
    let rows: Vec<_> = fields(case, "rows")?
        .iter()
        .filter(|row| row["enabled"] == true)
        .collect();
    let ids = rows
        .iter()
        .map(|row| codec::identity(kind, row).map(str::to_owned))
        .collect::<Result<Vec<_>>>()?;
    // Use the preview policy for both modes. Missing required references are
    // exercised separately via the strict path in codec::order.
    let collect = |field| -> Result<Vec<_>> {
        rows.iter()
            .map(|row| {
                let mut deps = codec::rules(row, field)?;
                deps.retain(|(name, _)| ids.contains(name));
                Ok(deps)
            })
            .collect()
    };
    let after = collect("loadAfter")?;
    let before = collect("loadBefore")?;
    let stable = nmodm_order::stable_order(&ids, &after, &before).map_err(anyhow::Error::msg)?;
    nmodm_order::validate_order(&ids, &after, &before, &stable).map_err(anyhow::Error::msg)?;
    let actual = nmodm_order::me3_order(&ids, &after, &before).map_err(anyhow::Error::msg)?;
    let valid = nmodm_order::validate_order(&ids, &after, &before, &actual).is_ok();
    let issues = nmodm_order::me3_order_issues(&ids, &after, &before)
        .map_err(anyhow::Error::msg)?
        .iter()
        .map(|issue| json!([issue.item, issue.other, issue.after, issue.optional]))
        .collect::<Vec<_>>();
    let labels = |indexes: Vec<usize>| {
        indexes
            .into_iter()
            .map(|i| ids[i].clone())
            .collect::<Vec<_>>()
    };
    Ok(json!({"valid":valid,"issues":issues,"stable":labels(stable),"actual":labels(actual)}))
}

#[test]
#[ignore = "requires the disposable TypeScript fixtures from node scripts/test-profile-parity.cjs"]
fn cross_language() -> Result<()> {
    let root = PathBuf::from(
        env::var_os("NMODM_PARITY_FIXTURES").context("Missing disposable fixture root")?,
    );
    let nonce = env::var("NMODM_PARITY_TOKEN")?;
    safe(&root)?;
    ensure!(
        root.parent().context("Missing parent")?.canonicalize()?
            == env::temp_dir().canonicalize()?
            && root
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("nmodm-profile-parity-"))
            && uuid::Uuid::try_parse(&nonce).is_ok()
            && fs::read_to_string(root.join("owner"))? == nonce,
        "Refusing a non-fixture directory"
    );
    let data: Value =
        serde_json::from_slice(&crate::storage::bytes(&root.join("ts.json"), 16 << 20)?)?;
    ensure!(data["nonce"] == nonce, "Wrong fixture token");
    let portable = root.join("portable");
    safe(&portable)?;
    let baseline = snapshot(&portable, &data)?;
    let registry = games::registry(&portable)?;
    let mut results = vec![];
    for row in fields(&data, "games")? {
        let game_id = strval(&row["game"])?;
        games::builtin(game_id)?;
        let game = Game::new(&portable, &registry, game_id)?;
        let p = game.profile("default")?;
        let docs = fields(row, "docs")?
            .iter()
            .map(|case| parse_case(&game, case))
            .collect::<Result<Vec<_>>>()?;
        let regular = outcome(inventory::render_default(&p, &row["saved"]));
        let saved = outcome(inventory::read_state(&p));
        let scan = outcome(inventory::scan(&p));
        let conflicts = outcome(inventory::conflicts(&p));
        let version = outcome(version_files(&p, row));
        let metadata = outcome(metadata_conflicts(&p));
        let managed = outcome(roundtrip(&game, row));
        let winner = outcome(named_winner(&game, "priority.me3"));
        let disabled_winner = outcome(named_winner(&game, "disabled.me3"));
        results.push(json!({
            "game":game_id,"regular":regular,"docs":docs,"saved":saved,"scan":scan,
            "conflicts":conflicts,"metadata":metadata,"managed":managed,"winner":winner,
            "disabledWinner":disabled_winner,"version":version
        }));
    }
    ensure!(
        results.len() == games::GAMES.len(),
        "Not all supported games were exercised"
    );
    restore_snapshot(&portable, &root.join("rollback"), baseline)?;
    let sort_profile = Game::new(&portable, &registry, "elden-ring")?.profile("default")?;
    let orders: Vec<_> = fields(&data, "orders")?
        .iter()
        .map(|case| {
            let preview = outcome(ordering(case, false));
            let repeatable = (0..3).all(|_| outcome(ordering(case, false)) == preview);
            let host = if case["kind"] == "packages" {
                outcome(stabilized(&sort_profile, case))
            } else {
                Value::Null
            };
            json!({
                "preview":preview,"strict":outcome(ordering(case,true)),
                "repeatable":repeatable,"details":outcome(order_checks(case)),
                "raw":outcome(raw_order(case)),"host":host
            })
        })
        .collect();
    let mut file = fs::File::create_new(root.join("rust.json"))?;
    let results = json!({"nonce":nonce,"games":results,"orders":orders});
    file.write_all(&serde_json::to_vec(&results)?)?;
    Ok(())
}
