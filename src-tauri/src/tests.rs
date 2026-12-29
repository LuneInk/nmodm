//! Windows integration tests. Every writable path lives in a fresh TempDir.
//! Only test processes and an inert command-line recorder are run. The latter
//! is compiled by rustc in a temporary directory and never ships in the app.
use super::*;
use crate::{
    games::{Game, Profile},
    storage::*,
};
use anyhow::Result;
use std::{fs, process::Command, thread, time::Instant};
use tempfile::{TempDir, tempdir};
#[path = "binding_tests.rs"]
mod binding_checks;
#[path = "game_cli_tests.rs"]
mod game_cli_checks;
#[path = "launch_tests.rs"]
mod launch_checks;
#[path = "library_tests.rs"]
mod library_checks;
#[path = "parity_tools_tests.rs"]
mod parity_tools;

#[test]
fn steam_discovery_pairs_each_exe_with_its_own_installation() -> Result<()> {
    let (_temp, _host, p) = fixture("elden-ring")?;
    let root = p
        .root
        .join("fixture-steam")
        .join("steamapps")
        .join("common");
    let cases = [
        ("nightreign", r"ELDEN RING NIGHTREIGN\Game\nightreign.exe"),
        (
            "armoredcore6",
            r"ARMORED CORE VI FIRES OF RUBICON\Game\armoredcore6.exe",
        ),
        ("sekiro", r"Sekiro\sekiro.exe"),
        ("ds3", r"DARK SOULS III\Game\darksoulsiii.exe"),
        ("elden-ring", r"ELDEN RING\Game\eldenring.exe"),
    ];
    // The correct executable name in the wrong directory is not a match.
    atomic(
        &root.join(r"ELDEN RING NIGHTREIGN\Game\eldenring.exe"),
        b"wrong",
    )?;
    atomic(&root.join(r"ELDEN RING\Game\nightreign.exe"), b"wrong")?;
    assert_eq!(settings::discover(&p)?, json!({}));
    let mut expected = json!({});
    for (id, rel) in cases {
        let exe = root.join(rel);
        atomic(&exe, b"inert")?;
        expected[id] = json!(exe);
        assert_eq!(settings::discover(&p)?, expected);
    }
    Ok(())
}

#[test]
fn first_game_and_saved_selection_respect_legacy_profiles() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path();
    let clean = games::registry(root)?;
    assert_eq!(clean["activeGameId"], "elden-ring");
    assert_eq!(&games::game_ids(&clean)[..2], ["elden-ring", "nightreign"]);
    atomic(&root.join("me3p/config.toml"), b"")?;
    assert_eq!(games::registry(root)?["activeGameId"], "nightreign");
    games::update(root, "select", &json!("sekiro"), &Value::Null)?;
    let custom = json!(["sekiro", "nightreign", "elden-ring"]);
    games::update(root, "arrange", &custom, &Value::Null)?;
    let saved = games::registry(root)?;
    assert_eq!(saved["activeGameId"], "sekiro");
    assert_eq!(saved["visibleGames"], custom);
    let other = tempdir()?;
    atomic(&other.path().join("OnlineFix/gconfig.ini"), b"old.exe")?;
    assert_eq!(games::registry(other.path())?["activeGameId"], "nightreign");
    Ok(())
}

fn res() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("resources")
}
fn fixture(game: &str) -> Result<(TempDir, Runtime, Profile)> {
    let temp = tempdir()?;
    let root = temp.path().join("测试 Portable");
    dir(&root)?;
    let host = Runtime::new(root.clone(), res())?;
    let reg = games::update(&root, "select", &json!(game), &Value::Null)?;
    let g = Game::new(&root, &reg, game)?;
    let steam = root.join("fixture-steam");
    atomic(&steam.join("steam.exe"), b"inert test fixture")?;
    settings::update(&g, "manager", &json!({"steamPath":steam}), true)?;
    let p = g.active()?;
    Ok((temp, host, p))
}
fn asset(p: &Profile, name: &str, body: &str) -> Result<()> {
    atomic(&p.mods.join(name).join("parts/a.dcx"), body.as_bytes())
}
fn scope(host: &Runtime, id: &str, channel: &str, a: Value) -> Result<Value> {
    let out = host.handle("games:invoke", &[json!(id), json!(channel), a])?;
    ensure!(out["success"] == true, "{out}");
    Ok(out["data"].clone())
}
fn enable(p: &Profile) -> Result<Value> {
    let mut state = inventory::scan(p)?;
    for k in codec::KINDS {
        for row in codec::list(&mut state[k])? {
            row["enabled"] = json!(true)
        }
    }
    inventory::save_inventory(p, &state, &inventory::revision(p)?)?;
    inventory::read_state(p)
}
#[test]
fn protects_devices_ads_traversal_and_aliases() -> Result<()> {
    for s in [
        "CON",
        "con.txt",
        "cOn .txt",
        "aux",
        "prn.cfg",
        "Lpt1",
        "COM¹.txt",
        "x. ",
        "x.",
        "..",
        ".",
        "x:y",
        "a\\b",
        "a*b",
        "a/b",
        "xx\0x",
    ] {
        assert!(leaf(s).is_err(), "accepted {s}")
    }
    for s in [
        r"..\a",
        "a/b/..",
        r"q:\x",
        r"\\machine\file",
        "a//b",
        "a/CON",
        "C:/etc",
    ] {
        assert!(relative(s).is_err())
    }
    for s in [
        r"\\?\C:\user",
        r"\\server\file",
        r"\\.\nul",
        r"C:\data\..\etc",
        r"C:\data\test.exe:stream",
    ] {
        assert!(absolute(Path::new(s)).is_err())
    }
    let tmp = tempdir()?;
    let outside = tmp.path().join("normal.json");
    assert!(commit(tmp.path(), vec![content(outside.clone(), b"{}")]).is_err());
    assert!(!outside.exists());
    Ok(())
}
#[test]
fn launchpad_executable_choice_is_atomic_and_matches_the_effective_plan() -> Result<()> {
    let (_temp, host, p) = fixture("elden-ring")?;
    let game = "elden-ring";
    let mode = p.ws.join("launch-mode.json");
    let path = p.root.join("手选 游戏").join("eldenring.exe");
    atomic(&path, b"inert game file")?;
    let registry = || games::registry(&p.root);
    let before = registry()?;
    assert_eq!(p.mode()?, "steam");
    for bad in [
        json!(["custom", null]),
        json!(["steam", path]),
        json!(["custom", p.root.join("missing.exe")]),
    ] {
        assert!(scope(&host, game, "game:set-mode", bad).is_err());
        assert_eq!(registry()?, before);
        assert!(!mode.exists());
    }
    let request = json!(["custom", path]);
    assert!(scope(&host, "ds3", "game:set-mode", request.clone()).is_err());
    write(&mode, &json!("steam"))?;
    let original_permissions = fs::metadata(&mode)?.permissions();
    let mut locked = original_permissions.clone();
    locked.set_readonly(true);
    fs::set_permissions(&mode, locked)?;
    let failed = scope(&host, game, "game:set-mode", request.clone());
    fs::set_permissions(&mode, original_permissions)?;
    assert!(failed.is_err());
    assert_eq!(registry()?, before);
    assert_eq!(p.mode()?, "steam");
    let saved = scope(&host, game, "game:set-mode", request)?;
    assert_eq!(saved["installations"][game]["executablePath"], json!(path));
    let active = Game::new(&p.root, &registry()?, game)?.active()?;
    assert_eq!(active.mode()?, "custom");
    let check = || {
        scope(
            &host,
            game,
            "game:diagnostics",
            json!(["default", "preflight"]),
        )
    };
    assert_eq!(check()?["detectedGamePath"], json!(path));
    let plan = launcher::test_plan(&active, &res(), None)?;
    assert!(
        fields(&plan, "args")?
            .windows(2)
            .any(|a| a[0] == "--exe" && a[1] == json!(path))
    );
    scope(&host, game, "game:set-mode", json!(["steam"]))?;
    assert!(check()?["detectedGamePath"].is_null());
    assert_eq!(
        registry()?["installations"][game]["executablePath"],
        json!(path)
    );
    Ok(())
}

#[test]
fn refresh_is_guarded_and_a_lost_document_cannot_strand_a_question() -> Result<()> {
    let (_tmp, host, _) = fixture("nightreign")?;
    assert!(host.can_reload());
    host.guard.store(true, Ordering::Release);
    assert!(!host.can_reload());
    host.document_started();
    assert!(host.can_reload());
    let game = "nightreign";
    let token = "pending-choice-1";
    thread::scope(|workers| -> Result<()> {
        let job = workers.spawn(|| {
            host.jobs.run(game, token, |job| {
                job.confirm("Import", "Confirm overwrite", true, true)
            })
        });
        let started = Instant::now();
        let poll = [json!("poll"), json!(token)];
        loop {
            let status = host.jobs.control(game, &poll)?;
            if status["question"]["id"].is_number() {
                break;
            }
            if started.elapsed() > Duration::from_secs(4) {
                host.document_started();
                anyhow::bail!("Question not offered");
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(!host.can_reload());
        // Simulate a replacement document after a renderer crash.
        host.document_started();
        assert!(
            job.join()
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("Cancelled")
        );
        assert!(host.jobs.control(game, &poll)?.is_null());
        assert!(host.can_reload());
        Ok(())
    })
}

#[test]
fn lost_document_stops_preparation_but_never_interrupts_a_commit() -> Result<()> {
    let (_tmp, host, _) = fixture("nightreign")?;
    host.jobs.run("nightreign", "staging-cancel", |job| {
        job.progress("extract", "fixture", 1, 2)?;
        host.document_started();
        assert!(job.progress("commit", "fixture", 2, 2).is_err());
        Ok(())
    })?;
    host.jobs.run("nightreign", "commit-continue", |job| {
        job.progress("commit", "fixture", 1, 2)?;
        host.document_started();
        assert!(!host.can_reload());
        job.progress("commit", "fixture", 2, 2)
    })?;
    assert!(host.can_reload());
    Ok(())
}

#[test]
fn origin_and_native_pickers_are_restricted() -> Result<()> {
    for url in [
        "https://example.org",
        "https://tauri.localhost.evil.test",
        "https://other@tauri.localhost",
        "file:///C:/windows",
        "http://tauri.localhost:8123",
    ] {
        assert!(!allowed(&url.parse()?));
    }
    assert!(allowed(&"http://tauri.localhost/".parse()?));
    let (_temp, host, p) = fixture("elden-ring")?;
    let file = p.root.join("sample.zip");
    atomic(&file, b"invalid test archive")?;
    assert!(host.trusted("mod", &file).is_err());
    host.permit_drop(std::slice::from_ref(&file))?;
    host.trusted("mod", &file)?;
    assert!(host.trusted("backup", &file).is_err());
    for (ch, args) in [
        (
            "game:vault",
            json!(["default",{"action":"extract","source":file,"destination":p.root}]),
        ),
        ("game:diagnostics", json!(["default", "record", {}])),
        (
            "game:engine",
            json!(["default",{"op":"plan","executable":file}]),
        ),
        (
            "game:manager",
            json!(["preferences","manager",{"source":"custom","me3Path":file}]),
        ),
        ("game:engine", json!(["wrong",{"op":"status"}])),
        (
            "game:library",
            json!(["profile-import", p.root.join("unknown.me3")]),
        ),
    ] {
        assert!(
            scope(&host, "elden-ring", ch, args).is_err(),
            "Unexpected success for {ch}"
        )
    }
    assert!(host.handle("backup:auto", &[]).is_err());
    assert!(scope(&host, "ds3", "game:workspace", json!([])).is_err());
    Ok(())
}
#[test]
fn rejected_drop_never_grants_partial_access() -> Result<()> {
    let (_temp, host, p) = fixture("sekiro")?;
    let good = p.root.join("item.zip");
    atomic(&good, b"fixture")?;
    assert!(
        host.permit_drop(&[good.clone(), p.root.join("not-here.zip")])
            .is_err()
    );
    assert!(host.trusted("mod", &good).is_err());
    assert!(host.permit_drop(&vec![good.clone(); 501]).is_err());
    assert!(host.trusted("mod", &good).is_err());
    host.permit_drop(std::slice::from_ref(&good))?;
    assert!(host.trusted("mod", &good).is_ok());
    assert!(host.trusted("save", &good).is_err());
    Ok(())
}
#[test]
fn portable_scope_exclusive_across_hosts() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    let one = tempdir()?;
    let two = tempdir()?;
    let lock = acquire(one.path())?.unwrap();
    assert!(acquire(one.path())?.is_none());
    assert!(acquire(two.path())?.is_some());
    let path = one.path().join(".nmodm/instance.lock");
    let electron = || {
        OpenOptions::new()
            .read(true)
            .append(true)
            .share_mode(7)
            .open(&path)
    };
    assert!(electron().is_err());
    drop(lock);
    let electron = electron()?;
    assert!(acquire(one.path())?.is_none());
    drop(electron);
    assert!(acquire(one.path())?.is_some());
    Ok(())
}
#[test]
fn initial_snapshot_is_byte_exact_and_never_renewed() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path();
    let fixture = b"\xef\xbb\xbf{\"language\":\"en_US\"}\r\n";
    for path in [
        "nmodm-config.json",
        "Mods/list/one.me3",
        "presets/old.json",
        "nexus.account",
        "me3p/start/launch_params.json",
        "Games/ds3/profiles/index.json",
    ] {
        atomic(&root.join(path), fixture)?
    }
    atomic(&root.join("Mods/untouched/nothing.bin"), b"not included")?;
    snapshot(root)?;
    let base = root.join(".nmodm/pre-v2");
    let manifest = read(&base.join("manifest.json"))?;
    assert_eq!(fields(&manifest, "files")?.len(), 5);
    assert!(!base.join("nexus.account").exists());
    for entry in fields(&manifest, "files")? {
        let file = base.join(strval(&entry["path"])?);
        assert_eq!(bytes(&file, 512)?, fixture);
        assert_eq!(entry["sha256"], digest(fixture));
    }
    settings::set_language(root, "zh_CN")?;
    snapshot(root)?;
    assert_eq!(bytes(&base.join("nmodm-config.json"), 512)?, fixture);
    assert_eq!(bytes(&root.join("nexus.account"), 512)?, fixture);
    assert!(!base.join("Mods/untouched").exists());
    Ok(())
}
#[test]
fn crash_child() {
    let Some(temp) = std::env::var_os("NMODM_TX_TEST") else {
        return;
    };
    let root = PathBuf::from(temp);
    assert!(root.starts_with(std::env::temp_dir()) && root.join("crash-fixture").is_file());
    let mut selected = games::registry(&root).unwrap();
    selected["activeGameId"] = json!("ds3");
    commit(
        &root,
        vec![
            content(root.join("games.json"), selected.to_string()),
            content(root.join("Games/ds3/profiles/index.json"), b"next"),
            (root.join("Mods/list/old.me3"), None),
        ],
    )
    .unwrap();
    panic!("test did not interrupt");
}
fn crash(phase: &str) -> Result<TempDir> {
    let scratch = tempdir()?;
    let root = scratch.path();
    // Process guards consult the registry when publishing and recovering.
    // Keep both snapshots valid so the child reaches the intended crash point.
    let original = games::registry(root)?.to_string();
    atomic(&root.join("crash-fixture"), &original)?;
    atomic(&root.join("games.json"), &original)?;
    atomic(&root.join("Mods/list/old.me3"), b"original")?;
    let status = Command::new(std::env::current_exe()?)
        .args(["--exact", "tests::crash_child"])
        .env("NMODM_TX_TEST", root)
        .env("NMODM_TEST_ABORT", phase)
        .status()?;
    assert_eq!(status.code(), Some(73));
    Ok(scratch)
}
#[test]
fn journal_restart_before_during_and_after_publish() -> Result<()> {
    for phase in ["prepared", "committing", "complete"] {
        let scratch = crash(phase)?;
        let root = scratch.path();
        let success = phase == "complete";
        assert_eq!(recover(root)?, usize::from(!success));
        let mut expected = text(&root.join("crash-fixture"))?;
        if success {
            let mut selected: Value = serde_json::from_str(&expected)?;
            selected["activeGameId"] = json!("ds3");
            expected = selected.to_string();
        }
        assert_eq!(text(&root.join("games.json"))?, expected);
        assert_eq!(
            root.join("Games/ds3/profiles/index.json").is_file(),
            success
        );
        assert_eq!(root.join("Mods/list/old.me3").is_file(), !success);
        assert_eq!(recover(root)?, 0);
    }
    Ok(())
}
#[test]
fn recovery_will_not_overwrite_intervening_edits() -> Result<()> {
    let scratch = crash("committing")?;
    let root = scratch.path();
    atomic(&root.join("games.json"), b"manual")?;
    assert!(recover(root).is_err());
    assert_eq!(text(&root.join("games.json"))?, "manual");
    assert!(root.join("Mods/list/old.me3").is_file());
    assert_eq!(fs::read_dir(root.join(".nmodm/transactions"))?.count(), 1);
    Ok(())
}
#[test]
fn readonly_targets_fail_before_publishing() -> Result<()> {
    let tmp = tempdir()?;
    let games = tmp.path().join("games.json");
    let file = tmp.path().join("manager-preferences.json");
    atomic(&file, "old")?;
    let old = fs::metadata(&file)?.permissions();
    let mut locked = old.clone();
    locked.set_readonly(true);
    fs::set_permissions(&file, locked)?;
    let error = commit(
        tmp.path(),
        vec![content(games.clone(), "new"), content(file.clone(), "lost")],
    )
    .unwrap_err();
    fs::set_permissions(&file, old)?;
    assert!(error.to_string().contains("Read-only"));
    assert!(!games.exists());
    assert_eq!(text(&file)?, "old");
    Ok(())
}
#[test]
fn dual_engines_on_all_games_preview_without_side_effects() -> Result<()> {
    for game in games::GAMES {
        let (_temp, host, initial) = fixture(game.id)?;
        let exe = initial.root.join("Test 空目录").join(game.exe);
        atomic(&exe, b"non-executable fixture")?;
        let reg = games::update(&host.root, "save-path", &json!(game.id), &json!(exe))?;
        let p = Game::new(&host.root, &reg, game.id)?.active()?;
        if !p.night() {
            write(&p.ws.join("launch-mode.json"), &json!("custom"))?
        }
        asset(&p, "TestPack", "basic")?;
        let approved = enable(&p)?;
        assert_eq!(fields(&approved, "packages")?.len(), 1);
        let prior = inventory::revision(&p)?;
        for mode in ["me3", "yafsml"] {
            let engine = launcher::engine(&p, &res(), &json!({"op":"select","preference":mode}))?;
            assert_eq!(engine["engine"], mode, "{engine}");
            assert!(engine["error"].is_null(), "{engine}");
            let report = launcher::diagnostics(&p, &res(), "preflight", &Value::Null)?;
            assert_eq!(report["ok"], true, "{} · {mode} · {report}", game.id);
            assert!(report.get("baseline").is_none());
            assert_eq!(inventory::revision(&p)?, prior);
            let plan = launcher::test_plan(&p, &res(), None)?;
            assert_eq!(plan["engine"], mode);
            assert!(Path::new(strval(&plan["configPath"])?).is_file());
            assert_eq!(fields(&plan["effective"], "packages")?.len(), 1);
            assert_eq!(fs::read_dir(exe.parent().unwrap())?.count(), 1);
            assert_eq!(inventory::revision(&p)?, prior);
        }
    }
    Ok(())
}
#[test]
fn failed_launch_and_cursor_cannot_be_redirected() -> Result<()> {
    let (_tmp, host, p) = fixture("nightreign")?;
    assert!(scope(&host, "nightreign", "game:launch", json!([])).is_err());
    assert!(
        host.sessions.read(&p, &Value::Null)?["runId"].is_null(),
        "Invalid IPC must not create a launch session"
    );
    assert!(
        host.sessions
            .start(&p, None, || anyhow::bail!("fixture preparation failed"))
            .is_err()
    );
    let first = host.sessions.read(&p, &Value::Null)?;
    assert_eq!(first["state"], "failed");
    let path = Path::new(strval(&first["logPath"])?);
    atomic(
        path,
        [vec![b'X'; 80000], b"\x1b[31mtest\x1b[0m".to_vec()].concat(),
    )?;
    let data = host.sessions.read(&p, &Value::Null)?;
    assert_eq!(data["truncated"], true);
    assert!(data["text"].as_str().unwrap().ends_with("test"));
    assert!(
        host.sessions
            .read(&p, &json!({"runId":"test","offset":-2}))
            .is_err()
    );
    let cursor = json!({"runId":data["runId"],"offset":data["outputBytes"]});
    assert_eq!(host.sessions.read(&p, &cursor)?["text"], "");
    let idx = path.with_file_name("latest.json");
    let mut v = read(&idx)?;
    v["logName"] = json!("../nexus.account");
    write(&idx, &v)?;
    assert!(host.sessions.read(&p, &Value::Null).is_err());
    Ok(())
}
#[test]
fn spawn_is_observed_and_duplicates_are_blocked() -> Result<()> {
    let (_tmp, host, p) = fixture("sekiro")?;
    let plan = json!({"executable":std::env::current_exe()?,"args":["--exact","tests::slow_child","--nocapture"],"cwd":p.root,"warnings":[],"configPath":p.path,"engine":"test"});
    host.sessions.start(&p, Some("test"), || Ok(plan))?;
    assert!(
        host.sessions
            .start(&p, None, || panic!("must never prepare twice"))
            .is_err()
    );
    let started = Instant::now();
    while host.sessions.active(&p.game.id) && started.elapsed() < Duration::from_secs(4) {
        thread::sleep(Duration::from_millis(25))
    }
    let data = host.sessions.read(&p, &Value::Null)?;
    assert_eq!(data["state"], "exited", "{data}");
    assert!(data["text"].as_str().unwrap().contains("ready!"), "{data}");
    Ok(())
}
#[test]
fn slow_child() {
    if std::env::current_dir().is_ok_and(|p| p.ends_with("测试 Portable")) {
        thread::sleep(Duration::from_millis(300));
        println!("ready!")
    }
}
#[test]
fn invalid_profiles_fail_closed_and_stale_mod_saves_do_not_write() -> Result<()> {
    let (_temp, _host, p) = fixture("ds3")?;
    asset(&p, "first", "v1")?;
    let current = inventory::result(&p)?;
    let rev = strval(&current["revision"])?;
    let mut state = json!({"packages":current["packages"],"natives":[]});
    state["packages"][0]["enabled"] = json!(true);
    inventory::save_inventory(&p, &state, rev)?;
    let prior = inventory::revision(&p)?;
    assert!(inventory::save_inventory(&p, &state, rev).is_err());
    state["packages"][0]["source"] = json!("never-seen");
    assert!(inventory::save_inventory(&p, &state, &prior).is_err());
    let altered = format!("{}\n# external edit", text(&p.path)?);
    atomic(&p.path, &altered)?;
    assert!(inventory::scan(&p).is_err());
    assert_eq!(text(&p.path)?, altered);
    assert!(codec::parse("profileVersion='v9'", &p).is_err());
    assert!(codec::parse("[[supports]]\ngame='eldenring'", &p).is_err());
    assert!(codec::parse("savefile='../x.sl2'", &p).is_err());
    Ok(())
}
#[test]
fn shared_dependency_uses_corrected_read_only_runtime_copy() -> Result<()> {
    let (_temp, _host, p) = fixture("elden-ring")?;
    for name in ["A", "B", "C"] {
        asset(&p, name, name)?
    }
    let mut state = enable(&p)?;
    for idx in 0..2 {
        state["packages"][idx]["loadAfter"] = json!([{"id":"C"}]);
    }
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    let source = fs::read(&p.path)?;
    let before = inventory::revision(&p)?;
    assert_eq!(
        inventory::conflicts(&p)?["conflicts"][0]["winningModName"],
        "B"
    );
    for engine in ["me3", "yafsml"] {
        launcher::engine(&p, &res(), &json!({"op":"select","preference":engine}))?;
        let report = launcher::diagnostics(&p, &res(), "preflight", &Value::Null)?;
        assert_eq!(report["ok"], true, "{report}");
        assert!(
            fields(&report, "issues")?
                .iter()
                .any(|v| v["code"] == "order-stabilized"),
            "{report}"
        );
        let plan = launcher::test_plan(&p, &res(), None)?;
        assert_eq!(
            fields(&plan["effective"], "packages")?
                .iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["C", "A", "B"]
        );
        assert_eq!(fs::read(&p.path)?, source);
        assert_eq!(inventory::revision(&p)?, before);
    }
    Ok(())
}
#[test]
fn asset_override_uses_final_load_order() -> Result<()> {
    let (_temp, _host, p) = fixture("elden-ring")?;
    for name in ["A", "B"] {
        asset(&p, name, name)?
    }
    let mut state = enable(&p)?;
    let conflicts = inventory::conflicts(&p)?;
    assert_eq!(conflicts["totalConflicts"], 1);
    assert_eq!(conflicts["conflicts"][0]["winningModName"], "B");
    assert_eq!(conflicts["conflicts"][0]["winningPriorityRank"], 0);
    state["packages"][0]["loadAfter"] = json!([{"id":"B"}]);
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    assert_eq!(
        inventory::conflicts(&p)?["conflicts"][0]["winningModName"],
        "A"
    );
    Ok(())
}
#[test]
fn local_covers_and_legacy_online_cover_setting() -> Result<()> {
    let (_temp, host, p) = fixture("elden-ring")?;
    let steam = host.root.join("fixture-steam");
    write(
        &host.root.join("manager-preferences.json"),
        &json!({"onlineCovers": true, "steamPath": steam}),
    )?;
    let reg = games::registry(&host.root)?;
    let g = Game::new(&host.root, &reg, "elden-ring")?;
    assert_eq!(settings::read_settings(&g)?["manager"]["zoom"], 100);
    assert!(settings::update(&g, "manager", &json!({"onlineCovers": false}), false).is_err());
    assert_eq!(
        settings::update(&g, "manager", &json!({"zoom": 110}), false)?["manager"]["zoom"],
        110
    );
    let mut png = vec![];
    image::DynamicImage::ImageRgb8(image::RgbImage::new(930, 300))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)?;
    atomic(&host.root.join("Covers/steam/1245620.jpg"), &png)?;
    assert_eq!(covers::get(&g, false)?, Value::Null);
    atomic(
        &steam.join("appcache/librarycache/1245620/library_hero.png"),
        &png,
    )?;
    assert_eq!(covers::get(&g, false)?["source"], "library");
    assert_eq!(covers::get(&g, true)?["source"], "library");
    atomic(&host.root.join("Covers/custom/elden-ring.jpg"), &png)?;
    assert_eq!(covers::get(&g, false)?["source"], "custom");
    covers::change(&g, "reset")?;
    assert_eq!(covers::get(&g, false)?["source"], "library");
    let _ = p;
    Ok(())
}

#[test]
fn prioritize_checks_effective_order_and_rejects_stale_or_cyclic_changes() -> Result<()> {
    let (_temp, _host, p) = fixture("elden-ring")?;
    for name in ["A", "B", "C"] {
        asset(&p, name, name)?;
    }
    enable(&p)?;
    let request = |source: &str| -> Result<Value> {
        let scan = inventory::conflicts(&p)?;
        let row = &scan["conflicts"][0];
        Ok(
            json!({"file":row["relativePath"],"winner":row["winningModPath"],
            "source":source,"profileId":p.id,"revision":inventory::revision(&p)?}),
        )
    };
    let first = request("A")?;
    assert_eq!(inventory::prioritize(&p, &res(), &first)?["rules"], false);
    assert_eq!(
        inventory::conflicts(&p)?["conflicts"][0]["winningModName"],
        "A"
    );
    assert!(inventory::prioritize(&p, &res(), &first).is_err());
    let mut locked = inventory::read_state(&p)?;
    locked["packages"][0]["loadBefore"] = json!([{"id":"A"}]);
    inventory::save(&p, &locked, &inventory::revision(&p)?)?;
    let before = inventory::revision(&p)?;
    assert!(inventory::prioritize(&p, &res(), &request("B")?).is_err());
    assert_eq!(before, inventory::revision(&p)?);
    assert_eq!(
        inventory::prioritize(&p, &res(), &request("C")?)?["rules"],
        true
    );
    assert_eq!(
        inventory::conflicts(&p)?["conflicts"][0]["winningModName"],
        "C"
    );
    Ok(())
}

#[test]
fn conflict_priority_is_available_before_selecting_a_game_executable() -> Result<()> {
    let (_tmp, _host, p) = fixture("nightreign")?;
    assert!(p.game_path.is_none());
    asset(&p, "A", "a")?;
    asset(&p, "B", "b")?;
    enable(&p)?;
    let scan = inventory::conflicts(&p)?;
    let row = &scan["conflicts"][0];
    let source = &row["overwrittenMods"][0]["modPath"];
    let req = json!({"profileId":p.id,"revision":inventory::revision(&p)?,
        "file":row["relativePath"],"winner":row["winningModPath"],"source":source});
    inventory::prioritize(&p, &res(), &req)?;
    assert_eq!(
        inventory::conflicts(&p)?["conflicts"][0]["winningModPath"],
        *source
    );
    Ok(())
}
