//! End-to-end preflight/approval tests. No launch reaches a real game or
//! engine. Even a normally valid plan is stopped at a fake backup hook.
use super::*;
use std::time::{Duration, SystemTime};
#[path = "night_mirrors_tests.rs"]
mod night_mirrors;

fn prepared(game: &str) -> Result<(TempDir, Runtime, Profile)> {
    let (temp, host, initial) = fixture(game)?;
    let exe = initial.root.join("模拟安装 · 游戏").join(&initial.exe);
    atomic(&exe, b"inert fixture")?;
    let reg = games::update(&host.root, "save-path", &json!(game), &json!(exe))?;
    let p = Game::new(&host.root, &reg, game)?.active()?;
    if !p.night() {
        write(&p.ws.join("launch-mode.json"), &json!("custom"))?
    }
    Ok((temp, host, p))
}
#[test]
fn compatibility_launch_reuses_the_reviewed_plan_with_explicit_consent() -> Result<()> {
    const QUICK: &str = "quick-launch:run";
    const PRESET: &str = "quick-launch:launch-preset";
    let (_temp, host, p) = prepared("nightreign")?;
    asset(&p, "装饰", "data")?;
    let rows = enable(&p)?;
    let rev = inventory::revision(&p)?;
    let invalid = |_: &str, _: &str| panic!("invalid input opened a confirmation");
    for bad in [
        json!("cmd"),
        json!(["--some-unknown-flag"]),
        json!({"params":[]}),
        json!(["..\\fixture"]),
    ] {
        assert!(review::legacy(&p, &res(), QUICK, &[bad], invalid).is_err());
    }
    assert!(review::legacy(&p, &res(), PRESET, &[json!("../test")], invalid).is_err());
    for (args, expected) in [
        (vec![], None),
        (vec![Value::Null], None),
        (vec![json!([])], Some(json!([]))),
        (
            vec![json!(["--diagnostics", "-d", "--show-logos"])],
            Some(json!(["-d", "--show-logos"])),
        ),
    ] {
        let (target, stamp) = review::legacy(&p, &res(), QUICK, &args, |_, description| {
            assert!(description.contains(&p.name));
            true
        })?
        .unwrap();
        assert_eq!(target.flags, expected);
        assert_eq!(stamp, launcher::review(&p, &res(), expected.as_ref())?.1);
    }
    let entry = presets::save_legacy(
        &p,
        &json!({
            "name":"测试旧版快捷启动","description":"test","params":["--show-logos"],
            "packages":rows["packages"],"natives":[]
        }),
    )?;
    let id = entry["id"].clone();
    let draft = presets::legacy(&p, strval(&id)?)?;
    assert!(
        review::legacy(
            &p,
            &res(),
            PRESET,
            &[id.clone(), json!("0".repeat(64))],
            invalid
        )
        .is_err()
    );
    let args = [id.clone(), draft["revision"].clone()];
    assert!(review::legacy(&p, &res(), PRESET, &args, |_, _| false)?.is_none());
    let (target, stamp) = review::legacy(&p, &res(), PRESET, &args, |_, desc| {
        desc.contains("测试旧版快捷启动")
    })?
    .unwrap();
    assert_eq!(target.flags, Some(json!(["--show-logos"])));
    assert_ne!(target.profile.path, p.path);
    assert_eq!(
        stamp,
        launcher::review(&target.profile, &res(), target.flags.as_ref())?.1
    );
    let result = review::legacy(&p, &res(), PRESET, &[id, Value::Null], |_, _| {
        let file = &target.profile.path;
        let mut text = fs::read(file).unwrap();
        text.extend_from_slice(b"\n# external edit\n");
        atomic(file, &text).unwrap();
        true
    });
    assert!(
        result.is_err(),
        "a comment-only edit must also expire consent"
    );
    assert_eq!(inventory::revision(&p)?, rev);
    assert!(!host.sessions.any());
    Ok(())
}

#[test]
fn compatibility_launch_checks_scope_before_consent_and_rechecks_on_return() -> Result<()> {
    let (_temp, host, p) = prepared("ds3")?;
    asset(&p, "Armor", "data")?;
    let state = enable(&p)?;
    let v = presets::action(
        &p,
        "write",
        &json!({"id":null,"name":"DS3 test","description":"","state":state}),
        &Value::Null,
    )?;
    let id = v["id"].clone();
    let rev = inventory::revision(&p)?;
    let (target, stamp) = review::legacy(
        &p,
        &res(),
        "game:presets-launch",
        std::slice::from_ref(&id),
        |_, _| true,
    )?
    .unwrap();
    assert!(target.profile.launch_source.is_some());
    assert_eq!(stamp, launcher::review(&target.profile, &res(), None)?.1);
    assert!(host.handle("quick-launch:run", &[]).is_err());
    assert!(
        host.handle(
            "games:invoke",
            &[
                json!("ds3"),
                json!("game:presets-launch"),
                json!([id, "stale"])
            ]
        )
        .is_err()
    );
    let changed = review::legacy(&p, &res(), "game:presets-launch", &[id], |_, _| {
        games::update(&host.root, "select", &json!("nightreign"), &Value::Null).unwrap();
        true
    });
    assert!(changed.is_err());
    assert_eq!(inventory::revision(&p)?, rev);
    assert!(!host.sessions.any());
    Ok(())
}

#[test]
fn switching_context_drops_file_grants_and_review_tokens_even_after_switching_back() -> Result<()> {
    let (temp, mut host, p) = prepared("elden-ring")?;
    setup_mods(&p)?;
    let game = p.game.id.as_str();
    let second = scope(&host, game, "game:profiles-create", json!(["备用方案"]))?;
    let selection = temp.path().join("chosen");
    dir(&selection)?;
    let no_engines = temp.path().join("empty");
    dir(&no_engines)?;
    for action in ["reload", "game", "profile"] {
        host.resources = res();
        let ticket = scope(&host, game, "game:launch-review", json!([p.id, null]))?;
        assert_eq!(ticket["report"]["ok"], true, "{ticket}");
        host.permit("backup", &selection)?;
        host.trusted("backup", &selection)?;
        match action {
            "game" => {
                host.handle("games:select", &[json!("ds3")])?;
                host.handle("games:select", &[json!(game)])?;
            }
            "profile" => {
                scope(&host, game, "game:profiles-activate", json!([second["id"]]))?;
                scope(&host, game, "game:profiles-activate", json!([p.id]))?;
            }
            _ => host.document_started(),
        }
        assert!(host.trusted("backup", &selection).is_err(), "{action}");
        // Even a regression must not hand a process to the bundled loader.
        host.resources = no_engines.clone();
        let rejected =
            scope(&host, game, "game:launch", json!([p.id, ticket["token"]])).unwrap_err();
        assert!(
            rejected
                .to_string()
                .contains("Review the active profile again"),
            "{action}: {rejected}"
        );
        assert!(!host.sessions.any());
    }
    Ok(())
}

#[test]
fn shortcut_queued_before_load_survives_but_a_reviewed_token_does_not() -> Result<()> {
    let (_temp, host, p) = prepared("elden-ring")?;
    setup_mods(&p)?;
    host.shortcuts
        .offer(&json!({"gameId":p.game.id,"profileId":p.id}))?;
    host.document_started();
    let first = host.shortcuts.review(&host, &res())?;
    assert_eq!(first["report"]["ok"], true);
    host.document_started();
    let replacement = host.shortcuts.review(&host, &res())?;
    assert_eq!(replacement["report"]["ok"], true);
    assert_ne!(replacement["token"], first["token"]);
    assert!(
        host.shortcuts
            .approve(&host, strval(&first["token"])?)
            .is_err()
    );
    let token = strval(&replacement["token"])?;
    host.shortcuts.approve(&host, token)?;
    assert!(host.shortcuts.approve(&host, token).is_err());
    let gate = review::Gate::default();
    let first = gate.review(&p, &res(), &Value::Null)?;
    let next = gate.review(&p, &res(), &Value::Null)?;
    assert!(gate.consume(&p, strval(&first["token"])?).is_err());
    gate.consume(&p, strval(&next["token"])?)?;
    assert!(gate.consume(&p, strval(&next["token"])?).is_err());
    Ok(())
}

#[test]
fn windows_handoff_matches_preview_and_collects_child_output_for_every_game() -> Result<()> {
    use std::os::windows::process::CommandExt;
    // No real engines are present in the directory passed to start().
    let tmp = tempdir()?;
    let probe = tmp.path().join("inert-probe.exe");
    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let compiled = Command::new(rustc)
        .arg("--edition=2024")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/engine_probe.rs"))
        .arg("-o")
        .arg(&probe)
        .current_dir(tmp.path())
        .creation_flags(0x08000000)
        .output()?;
    ensure!(
        compiled.status.success(),
        "{}",
        String::from_utf8_lossy(&compiled.stderr)
    );
    fn wait_for(description: &str, ready: impl Fn() -> bool) {
        let start = Instant::now();
        while !ready() {
            assert!(
                start.elapsed() < Duration::from_secs(8),
                "Timed out waiting for {description}"
            );
            thread::sleep(Duration::from_millis(12));
        }
    }
    for game in games::GAMES {
        let (_temp, host, p) = prepared(game.id)?;
        asset(&p, "Assets 空格 & 括号 (2)", "offline")?;
        enable(&p)?;
        let prior = inventory::revision(&p)?;
        let empty = p.root.join("empty resources");
        dir(&empty)?;
        for (kind, binary, files) in [
            (
                "me3",
                "me3.exe",
                &["me3-launcher.exe", "me3_mod_host.dll"][..],
            ),
            ("yafsml", "YAFSML.exe", &["YAFSML.dll"][..]),
        ] {
            let bin = p.root.join("启动验证 (仅测试)").join(kind);
            dir(&bin)?;
            let exe = bin.join(binary);
            fs::copy(&probe, &exe)?;
            atomic(&bin.join("nmodm-fixture"), b"fixture")?;
            for companion in files {
                atomic(&bin.join(companion), b"inert placeholder")?
            }
            let picked = nmodm_engines::dispatch(
                &p.root,
                &empty,
                json!({
                    "op":"select","gameId":game.id,"baseGame":game.id,
                    "cliId":p.cli,"gameExe":p.exe,"profileId":p.id,
                    "preference":"custom","pickedPath":exe
                }),
            )
            .map_err(anyhow::Error::msg)?;
            assert_eq!(picked["selected"], json!(exe), "{picked}");
            let (review, approval) = launcher::review(&p, &empty, None)?;
            assert_eq!(review["ok"], true, "{review}");
            let plan = launcher::test_plan(&p, &empty, None)?;
            assert_eq!(plan["executable"], json!(exe));
            if p.night() {
                let check = || {
                    launcher::start(
                        &host.sessions,
                        &p,
                        &empty,
                        launcher::Request {
                            approval: Some(&approval),
                            ..Default::default()
                        },
                        || Ok(()),
                    )
                };
                for late in [false, true] {
                    if late {
                        game_process::queue_snapshot(None);
                    }
                    game_process::queue_snapshot(Some(p.game_path.as_deref().unwrap()));
                    let err = check().unwrap_err().to_string();
                    assert!(err.contains("Exit the game"), "{err}");
                    assert!(!host.sessions.any());
                    assert!(!bin.join("observed").exists());
                }
            }
            let fail = game.id == "ds3" && kind == "yafsml";
            if fail {
                atomic(&bin.join("fail"), b"failure fixture")?
            }
            let launch = launcher::start(
                &host.sessions,
                &p,
                &empty,
                launcher::Request {
                    approval: Some(&approval),
                    ..Default::default()
                },
                || Ok(()),
            )?;
            let observed = bin.join("observed");
            wait_for("test child", || {
                observed.is_file() || !host.sessions.active(game.id)
            });
            let running = host.sessions.read(&p, &Value::Null)?;
            assert_eq!(running["state"], "running", "{running}");
            assert_eq!(running["runId"], launch["runId"]);
            assert!(
                host.sessions
                    .start(&p, None, || panic!("duplicate launch"))
                    .is_err()
            );
            let output = fs::read_to_string(&observed)?;
            let mut parts = output.split('\0');
            assert_eq!(
                Path::new(parts.next().unwrap()),
                Path::new(strval(&plan["cwd"])?)
            );
            assert_eq!(
                json!(parts.collect::<Vec<_>>()),
                plan["args"],
                "{kind} {}",
                game.id
            );
            atomic(&bin.join("release"), b"done")?;
            wait_for("child exit", || !host.sessions.active(game.id));
            let final_log = host.sessions.read(&p, &Value::Null)?;
            let log = strval(&final_log["text"])?;
            assert_eq!(final_log["engine"], kind);
            assert!(log.contains(&format!("[Nmodm] engine={} ", kind.to_ascii_uppercase())));
            for prefix in ["[Nmodm] args=", "[Nmodm] cwd=", "[Nmodm] executable="] {
                assert!(!log.contains(prefix));
            }
            assert!(
                log.contains("probe stdout 正常") && log.contains("probe stderr"),
                "{log}"
            );
            assert!(!log.contains('\x1b'));
            assert_eq!(final_log["exitCode"], if fail { 21 } else { 0 });
            assert_eq!(final_log["state"], if fail { "failed" } else { "exited" });
            assert_eq!(inventory::revision(&p)?, prior);
            assert_eq!(
                fs::read_dir(p.game_path.as_ref().unwrap().parent().unwrap())?.count(),
                1
            );
        }
    }
    Ok(())
}

fn setup_mods(p: &Profile) -> Result<Value> {
    for name in ["A", "B", "C", "D", "E", "F"] {
        asset(p, name, name)?
    }
    let mut state = enable(p)?;
    for i in 0..2 {
        state["packages"][i]["loadAfter"] = json!([{"id":"C"}])
    }
    inventory::save(p, &state, &inventory::revision(p)?)?;
    Ok(state)
}

fn artifact_files(p: &Profile) -> Result<Vec<PathBuf>> {
    let mut files = vec![];
    for name in [".nmodm-runtime", ".nmodm-engines"] {
        let folder = p.ws.join(name);
        if !folder.exists() {
            continue;
        }
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            if path.is_file()
                && path
                    .extension()
                    .is_some_and(|v| v == "me3" || v == "ini" || v == "toml")
            {
                files.push(path)
            }
        }
    }
    Ok(files)
}

#[test]
fn elden_ring_preflight_reports_effective_patch_across_engines_and_pack_overrides() -> Result<()> {
    let (_temp, _host, p) = prepared("elden-ring")?;
    asset(&p, "Gear", "Equipment")?;
    enable(&p)?;
    let check = |expected: bool| -> Result<()> {
        let report = launcher::diagnostics(&p, &res(), "preflight", &Value::Null)?;
        assert_eq!(report["effectiveMemPatch"], expected, "{report}");
        let warnings = fields(&report, "issues")?
            .iter()
            .filter(|issue| issue["code"] == "memory-patch-enabled")
            .collect::<Vec<_>>();
        assert_eq!(warnings.len(), usize::from(expected), "{report}");
        assert!(warnings.iter().all(|issue| issue["severity"] == "warning"));
        Ok(())
    };
    let select = |preference: &str| {
        launcher::engine(&p, &res(), &json!({"op":"select", "preference":preference}))
    };
    check(false)?;
    select("yafsml")?;
    check(false)?;
    select("auto")?;
    let legacy = codec::profile_text(&p.path)?.replace("mem_patch = false\n", "");
    atomic(&p.path, &legacy)?;
    check(true)?;
    let pack = p.ws.join("pack.ini");
    atomic(&pack, b"[mod]\nentry=Mods/Gear\n[patch]\npatch_mem=0\n")?;
    nmodm_engines::dispatch(
        &p.root,
        &res(),
        json!({
            "gameId":p.game.id, "profileId":p.id, "op":"bind", "pickedPath":pack
        }),
    )
    .map_err(anyhow::Error::msg)?;
    check(false)?;
    atomic(&pack, b"[mod]\nentry=Mods/Gear\n[patch]\npatch_mem=1\n")?;
    check(true)?;
    launcher::engine(&p, &res(), &json!({"op":"unbind"}))?;
    check(true)?;
    assert_eq!(codec::profile_text(&p.path)?, legacy);
    Ok(())
}

#[test]
fn engine_order_correction_is_version_gated() {
    for (name, version, allowed) in [
        ("me3", "0.14.0", true),
        ("me3", "0.14.1", false),
        ("me3", "0.13.0", false),
        ("yafsml", "0.11.0", true),
        ("other", "0.14.0", false),
    ] {
        assert_eq!(
            launcher::validated_sorter(&json!({"engine":name,"version":version})),
            allowed
        );
    }
    assert!(!launcher::validated_sorter(
        &json!({"engine":"me3","version":"0.14.0","error":"mismatch"})
    ));
    assert!(!launcher::validated_sorter(
        &json!({"engine":"me3","version":null})
    ));
}

#[test]
fn approval_is_single_use_and_rechecks_settings_shortcut_and_backup_failure() -> Result<()> {
    let (_temp, host, p) = prepared("nightreign")?;
    setup_mods(&p)?;
    let rev = inventory::revision(&p)?;
    let call = |op: &str, args: Value| scope(&host, "nightreign", op, args);
    let review = || call("game:launch-review", json!(["default", null]));
    let launch = |v: &Value| call("game:launch", json!(["default", v["token"]]));
    let first = review()?;
    assert_eq!(first["report"]["ok"], true, "{first}");
    assert!(artifact_files(&p)?.is_empty());
    call("game:launch-cancel", json!([first["token"]]))?;
    assert!(launch(&first).is_err());
    let second = review()?;
    settings::update(&p, "launch", &json!({"showLogos":true}), false)?;
    let error = launch(&second).unwrap_err().to_string();
    assert!(error.contains("changed"), "{error}");
    assert!(launch(&second).is_err());
    let ids = shortcuts::parse(
        &["--game", "nightreign", "--profile", "default", "--launch"].map(str::to_string),
    )?;
    host.shortcuts.offer(&ids)?;
    let order = host.shortcuts.review(&host, &res())?;
    let (active, stamp) = host.shortcuts.approve(&host, strval(&order["token"])?)?;
    assert!(
        host.shortcuts
            .approve(&host, strval(&order["token"])?)
            .is_err()
    );
    let (direct, typed) = launcher::review(&active, &res(), None)?;
    assert_eq!(stamp, typed);
    assert_eq!(order["report"]["graph"], direct["graph"]);
    assert!(
        fields(&direct, "issues")?
            .iter()
            .any(|v| v["code"] == "order-stabilized")
    );
    let err = launcher::start(
        &host.sessions,
        &active,
        &res(),
        launcher::Request {
            approval: Some(&stamp),
            ..Default::default()
        },
        || {
            assert!(artifact_files(&p)?.is_empty());
            anyhow::bail!("intentional backup failure")
        },
    )
    .unwrap_err();
    assert!(
        err.to_string().contains("intentional backup failure"),
        "{err}"
    );
    assert_eq!(inventory::revision(&p)?, rev);
    assert!(
        artifact_files(&p)?.is_empty(),
        "Failed start leaked generated files"
    );
    Ok(())
}

#[test]
fn shortcuts_reject_stale_sources_and_reselected_engines_without_reusing_old_copies() -> Result<()>
{
    let (_temp, host, p) = prepared("elden-ring")?;
    setup_mods(&p)?;
    let bin = p.root.join("本地引擎 测试");
    dir(&bin)?;
    for name in ["me3.exe", "me3-launcher.exe", "me3_mod_host.dll"] {
        fs::copy(res().join("engines/me3/bin").join(name), bin.join(name))?;
    }
    let select = || {
        nmodm_engines::dispatch(
            &p.root,
            &res(),
            json!({
                "op":"select","gameId":p.game.id,"baseGame":p.base.id,
                "cliId":p.cli,"gameExe":p.exe,"profileId":p.id,
                "preference":"custom","pickedPath":bin.join("me3.exe")
            }),
        )
        .map_err(anyhow::Error::msg)
    };
    assert_eq!(select()?["version"], "0.14.0");
    let ids = shortcuts::parse(
        &["--game", "elden-ring", "--profile", "default", "--launch"].map(str::to_string),
    )?;
    let ask = || -> Result<Value> {
        host.shortcuts.offer(&ids)?;
        let ticket = host.shortcuts.review(&host, &res())?;
        assert_eq!(ticket["report"]["ok"], true, "{ticket}");
        Ok(ticket)
    };
    let reject = |ticket: &Value| -> Result<()> {
        let token = strval(&ticket["token"])?;
        let (approved, stamp) = host.shortcuts.approve(&host, token)?;
        assert!(launcher::check_backup_inputs(&approved, &res(), &stamp, || Ok(())).is_err());
        assert!(host.shortcuts.approve(&host, token).is_err());
        Ok(())
    };
    let old = launcher::test_plan(&p, &res(), None)?;
    let runtime = PathBuf::from(strval(&old["configPath"])?);
    assert_ne!(runtime, p.path);
    let original = fs::read(&runtime)?;
    let first = ask()?;
    let mut update = inventory::read_state(&p)?;
    update["packages"][5]["enabled"] = json!(false);
    inventory::save(&p, &update, &inventory::revision(&p)?)?;
    reject(&first)?;
    let final_plan = launcher::test_plan(&p, &res(), None)?;
    assert_ne!(old["configPath"], final_plan["configPath"]);
    assert_eq!(fs::read(&runtime)?, original);
    let second = ask()?;
    // Only the private fixture changes. Its engine is never executed.
    let plugin = bin.join("me3_mod_host.dll");
    atomic(&plugin, b"inert changed fixture")?;
    reject(&second)?;
    assert!(launcher::test_plan(&p, &res(), None).is_err());
    assert_eq!(fs::read(&runtime)?, original);
    // Removing the two rules allows a new unversioned tool to run. Even when
    // separately selected again, it must not inherit an older shortcut approval.
    for i in 0..2 {
        update["packages"][i]["loadAfter"] = json!([])
    }
    inventory::save(&p, &update, &inventory::revision(&p)?)?;
    assert!(select()?["version"].is_null());
    let third = ask()?;
    let before = launcher::test_plan(&p, &res(), None)?;
    atomic(&plugin, b"inert changed fixturE")?;
    assert!(select()?["version"].is_null());
    let after = launcher::test_plan(&p, &res(), None)?;
    assert_eq!(before["args"], after["args"]);
    assert_ne!(before["engineDigest"], after["engineDigest"]);
    reject(&third)?;
    assert_eq!(fs::read(&runtime)?, original);
    Ok(())
}

#[test]
fn approvals_and_trials_expire_for_silent_content_changes_even_during_backup() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    let regulation = p.mods.join("Gameplay/regulation.bin");
    let plugin = p.mods.join("Gameplay.dll");
    atomic(&regulation, b"gameplay-A")?;
    atomic(&plugin, b"plugin-A")?;
    asset(&p, "Assets", "A")?;
    enable(&p)?;
    let approve = || launcher::review(&p, &res(), None);
    let round = || launcher::diagnostics(&p, &res(), "bisect", &json!({"answers":[]}));
    let (report, first) = approve()?;
    assert!(report.get("approvalInputs").is_none());
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!(fields(&report, "regulations")?.len(), 1);
    assert_eq!(first, approve()?.1);
    launcher::check_backup_inputs(&p, &res(), &first, || Ok(()))?;
    let revision = inventory::revision(&p)?;
    let trial = round()?;
    assert!(trial["selection"].is_object(), "{trial}");
    let replace = |file: &Path, data: &[u8]| -> Result<()> {
        let before = file.metadata()?;
        assert_eq!(before.len(), data.len() as u64);
        fs::write(file, data)?;
        fs::File::options()
            .write(true)
            .open(file)?
            .set_modified(before.modified()?)?;
        assert_eq!(before.modified()?, file.metadata()?.modified()?);
        Ok(())
    };
    replace(&regulation, b"gameplay-B")?;
    assert_eq!(inventory::revision(&p)?, revision);
    let (changed, second) = approve()?;
    assert_eq!(report["issues"], changed["issues"]);
    assert_ne!(
        first, second,
        "regulation.bin content must invalidate approval"
    );
    let next = round()?;
    assert_ne!(trial["fingerprint"], next["fingerprint"]);
    let err = launcher::check_backup_inputs(&p, &res(), &second, || replace(&plugin, b"plugin-B"))
        .unwrap_err();
    assert!(err.to_string().contains("changed"), "{err}");
    assert_eq!(inventory::revision(&p)?, revision);
    assert_ne!(second, approve()?.1);
    assert_ne!(next["fingerprint"], round()?["fingerprint"]);
    assert!(artifact_files(&p)?.is_empty());
    Ok(())
}

#[test]
fn preset_launch_uses_copy_for_default_and_named_without_applying() -> Result<()> {
    let (_temp, _host, p) = prepared("elden-ring")?;
    for name in ["A", "灵马"] {
        asset(&p, name, name)?
    }
    let mut original = enable(&p)?;
    let duplicate = profiles::duplicate(&p, "default", "独立方案")?;
    let named = p.profile(strval(&duplicate["id"])?)?;
    original["packages"][0]["enabled"] = json!(false);
    let preset = presets::action(
        &p,
        "write",
        &json!({"id":null,"name":"只测试一个","description":"test","state":original}),
        &Value::Null,
    )?;
    let id = strval(&preset["id"])?;
    let draft = presets::action(&p, "editor", &json!(id), &Value::Null)?;
    let request = json!({"id":id,"revision":draft["revision"]});
    assert!(!request["revision"].is_null());
    for base in [&p, &named] {
        let before = inventory::revision(base)?;
        let gate = review::Gate::default();
        let prompt = gate.review(base, &res(), &request)?;
        assert_eq!(prompt["report"]["ok"], true, "{prompt}");
        let (target, stamp) = gate.consume(base, strval(&prompt["token"])?)?;
        assert_eq!(target.label.as_deref(), Some("只测试一个"));
        let plan = launcher::test_plan(&target.profile, &res(), None)?;
        let packages = fields(&plan["effective"], "packages")?;
        assert_eq!(packages.len(), 1);
        assert_eq!(packages[0]["id"], "灵马");
        assert_ne!(plan["configPath"], json!(base.path));
        assert_eq!(inventory::revision(base)?, before);
        assert_eq!(launcher::review(&target.profile, &res(), None)?.1, stamp);
        assert!(gate.consume(base, strval(&prompt["token"])?).is_err());
    }
    assert!(presets::prepare(&mut p.clone(), id, &"0".repeat(64)).is_err());
    assert!(presets::action(&p, "apply", &json!(id), &json!("stale")).is_err());
    presets::action(&p, "apply", &json!(id), &draft["revision"])?;
    assert_eq!(inventory::read_state(&p)?["packages"][0]["enabled"], false);
    Ok(())
}

#[test]
fn legacy_preset_unicode_relocates_and_preserves_headers() -> Result<()> {
    let (_temp, _host, mut p) = prepared("nightreign")?;
    asset(&p, "服装 甲", "test")?;
    let rows = enable(&p)?;
    let rev = inventory::revision(&p)?;
    let created = presets::save_legacy(
        &p,
        &json!({"name":"初始预设","description":"just a test","params":["--show-logos"],"packages":rows["packages"],"natives":[]}),
    )?;
    let id = strval(&created["id"])?;
    let draft = presets::legacy(&p, id)?;
    assert_eq!(draft["name"], "初始预设");
    assert_eq!(draft["available"], true, "{draft}");
    let source = p.clone();
    let (label, flags) = presets::prepare(&mut p, id, strval(&draft["revision"])?)?;
    assert_eq!(label, "初始预设");
    assert_eq!(flags, Some(json!(["--show-logos"])));
    let original = fs::read(&p.path)?;
    let plan = launcher::test_plan(&p, &res(), None)?;
    let actual = PathBuf::from(strval(&plan["effective"]["packages"][0]["source"])?);
    assert!(same(&actual, &p.mods.join("服装 甲")));
    assert_eq!(inventory::revision(&source)?, rev);
    assert_eq!(fs::read(&p.path)?, original);
    assert!(presets::delete_legacy(&source, id, &json!("wrong")).is_err());
    presets::delete_legacy(&source, id, &draft["revision"])?;
    assert!(!p.path.exists());
    Ok(())
}

#[test]
fn pinned_global_me3_is_only_updated_by_a_confirmed_picker() -> Result<()> {
    let (_temp, _host, p) = fixture("ds3")?;
    let file = p.root.join("本地 引擎/me3.exe");
    let cfg = json!({"source":"custom","me3Path":file});
    atomic(&file, b"dummy")?;
    assert!(settings::update(&p, "manager", &cfg, true).is_err());
    for name in ["me3-launcher.exe", "me3_mod_host.dll"] {
        atomic(&file.with_file_name(name), b"fixture")?;
    }
    assert!(settings::update(&p, "manager", &cfg, false).is_err());
    let pin = p.root.join(".nmodm/custom-me3.json");
    assert!(!pin.exists());
    settings::update(&p, "manager", &cfg, true)?;
    assert_eq!(launcher::me3(&p)?, Some(file.clone()));
    let old = fs::read(&pin)?;
    atomic(&file.with_file_name("me3_mod_host.dll"), b"changed")?;
    assert!(launcher::me3(&p).is_err());
    settings::update(&p, "manager", &json!({"zoom":110}), false)?;
    assert_eq!(fs::read(&pin)?, old);
    settings::update(&p, "manager", &cfg, true)?;
    assert_ne!(fs::read(&pin)?, old);
    assert_eq!(launcher::me3(&p)?, Some(file));
    Ok(())
}

#[test]
fn child_after_trial_plan() {
    let Some(root) = std::env::var_os("NMODM_TEST_TRIAL") else {
        return;
    };
    let root = PathBuf::from(root);
    assert!(root.starts_with(std::env::temp_dir()) && root.join("trial-test").is_file());
    let _lock = acquire(&root).unwrap().unwrap();
    let p = Game::new(&root, &games::registry(&root).unwrap(), "elden-ring")
        .unwrap()
        .active()
        .unwrap();
    let step = launcher::diagnostics(&p, &res(), "bisect", &json!({"answers":[]})).unwrap();
    let selection = &step["selection"];
    assert!(selection.is_object(), "{step}");
    let mut edited = selection.clone();
    edited["packages"] = json!(["not-in-this-round"]);
    assert!(launcher::test_plan(&p, &res(), Some(&edited)).is_err());
    let plan = launcher::test_plan(&p, &res(), Some(selection)).unwrap();
    assert!(
        plan["args"]
            .as_array()
            .is_some_and(|a| !a.contains(&json!("--online")))
    );
    let packages = fields(&plan["effective"], "packages").unwrap();
    assert!(packages.len() < 6);
    assert_eq!(
        &packages[..3]
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        &["C", "A", "B"]
    );
    write(&root.join("child-ready"), &plan["configPath"]).unwrap();
    thread::sleep(Duration::from_secs(60));
    panic!("Parent failed to interrupt");
}

#[test]
fn interrupted_corrected_trial_never_mutates_source_and_only_intact_stale_files_expire()
-> Result<()> {
    let (_temp, host, p) = prepared("elden-ring")?;
    setup_mods(&p)?;
    let rev = inventory::revision(&p)?;
    let source = fs::read(&p.path)?;
    atomic(&host.root.join("trial-test"), b"fixture")?;
    let mut child = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "tests::launch_checks::child_after_trial_plan",
            "--nocapture",
        ])
        .env("NMODM_TEST_TRIAL", &p.root)
        .spawn()?;
    let now = Instant::now();
    let ready = host.root.join("child-ready");
    while !ready.exists() && now.elapsed() < Duration::from_secs(40) {
        if let Some(status) = child.try_wait()? {
            anyhow::bail!("Trial fixture exited early: {status}")
        }
        thread::sleep(Duration::from_millis(50));
    }
    child.kill()?;
    child.wait()?;
    let _lock = acquire(&p.root)?.context("Lock was not released")?;
    let file = PathBuf::from(strval(&read(&ready)?)?);
    assert_eq!(file.parent(), Some(p.ws.join(".nmodm-runtime").as_path()));
    assert!(file.is_file());
    let original_runtime = fs::read(&file)?;
    let _restarted = Runtime::new(p.root.clone(), res())?;
    assert_eq!(inventory::revision(&p)?, rev);
    assert_eq!(fs::read(&p.path)?, source);
    assert_eq!(fs::read(&file)?, original_runtime);
    let rerun = launcher::diagnostics(&p, &res(), "bisect", &json!({"answers":[]}))?;
    assert_eq!(
        launcher::test_plan(&p, &res(), Some(&rerun["selection"]))?["configPath"],
        json!(file)
    );
    let aged = SystemTime::now() - Duration::from_secs(9 * 86400);
    let set_old = |file: &Path| {
        OpenOptions::new()
            .write(true)
            .open(file)?
            .set_modified(aged)
    };
    atomic(&file, b"changed by user")?;
    set_old(&file)?;
    runtime_files::expire(&host.root);
    assert!(launcher::test_plan(&p, &res(), Some(&rerun["selection"])).is_err());
    assert_eq!(fs::read(&file)?, b"changed by user");
    atomic(&file, original_runtime)?;
    set_old(&file)?;
    runtime_files::expire(&host.root);
    assert!(!file.exists());
    assert_eq!(inventory::revision(&p)?, rev);
    Ok(())
}

#[test]
fn me3_config_is_inactive_for_yafsml_and_packs_and_restored_on_unlink() -> Result<()> {
    let (_temp, _host, p) = prepared("elden-ring")?;
    asset(&p, "Gear", "tiny")?;
    enable(&p)?;
    let config = p.root.join("user/me3.toml");
    atomic(&config, b"crash_reporting = false\n")?;
    settings::update(
        &p,
        "launch",
        &json!({"config":config,"showLogos":true}),
        true,
    )?;
    let choose = |preference: &str| {
        launcher::engine(&p, &res(), &json!({"op":"select","preference":preference}))
    };
    let review = || launcher::review(&p, &res(), None);
    let accepted = || -> Result<String> {
        let (report, signature) = review()?;
        assert_eq!(report["ok"], true, "{report}");
        assert!(!signature.is_empty());
        Ok(signature)
    };
    let blocked = || -> Result<()> {
        let (report, signature) = review()?;
        assert_eq!(report["ok"], false, "{report}");
        assert!(signature.is_empty());
        assert!(
            fields(&report, "issues")?
                .iter()
                .any(|issue| issue["code"] == "me3-config" && issue["target"] == "launch"),
            "{report}"
        );
        Ok(())
    };
    choose("me3")?;
    let me3 = accepted()?;
    choose("yafsml")?;
    let yafsml = accepted()?;
    let args = launcher::arguments(&p, &p.path, "custom", "yafsml", None, None)?.0;
    assert!(args.contains(&"--show-logos".to_owned()));
    assert!(!args.contains(&"--config-file".to_owned()));
    atomic(&config, b"bad = [")?;
    assert_eq!(accepted()?, yafsml);
    fs::remove_file(&config)?;
    assert_eq!(accepted()?, yafsml);
    launcher::check_backup_inputs(&p, &res(), &yafsml, || Ok(()))?;
    let plan = launcher::test_plan(&p, &res(), None)?;
    assert!(!plan["args"].to_string().contains("--config-file"));
    assert_eq!(
        settings::read_settings(&p)?["launch"]["config"],
        json!(config)
    );
    choose("me3")?;
    blocked()?;
    atomic(&config, b"bad = [")?;
    blocked()?;
    atomic(&config, b"unknown_me3_setting = 1\n")?;
    blocked()?;

    let pack = p.ws.join("pack.ini");
    atomic(&pack, b"[mod]\nentry=Mods/Gear\n[patch]\npatch_mem=0\n")?;
    nmodm_engines::dispatch(
        &p.root,
        &res(),
        json!({"gameId":p.game.id,"profileId":p.id,"op":"bind","pickedPath":pack}),
    )
    .map_err(anyhow::Error::msg)?;
    let linked = accepted()?;
    fs::remove_file(&config)?;
    assert_eq!(accepted()?, linked);
    launcher::test_plan(&p, &res(), None)?;
    launcher::engine(&p, &res(), &json!({"op":"unbind"}))?;
    blocked()?;
    atomic(&config, b"crash_reporting = true\n")?;
    assert_ne!(me3, accepted()?);
    assert!(launcher::check_backup_inputs(&p, &res(), &me3, || Ok(())).is_err());
    assert!(
        launcher::arguments(&p, &p.path, "custom", "me3", None, None)?
            .0
            .contains(&"--config-file".to_owned())
    );
    Ok(())
}

#[test]
fn disconnected_me3_toml_can_be_cleared_and_does_not_block_yafsml() -> Result<()> {
    let (_temp, _host, p) = prepared("elden-ring")?;
    let drive = p.root.join("offline");
    let file = drive.join("me3.toml");
    atomic(&file, b"crash_reporting = false")?;
    settings::update(&p, "launch", &json!({"config":file}), true)?;
    launcher::engine(&p, &res(), &json!({"op":"select","preference":"yafsml"}))?;
    DISCONNECTED.with_borrow_mut(|v| *v = Some(drive));
    let result = (|| -> Result<()> {
        assert_eq!(
            settings::read_settings(&p)?["launch"]["config"],
            json!(file)
        );
        let (report, before) = launcher::review(&p, &res(), None)?;
        assert_eq!(report["ok"], true, "{report}");
        assert!(launcher::arguments(&p, &p.path, "custom", "me3", None, None).is_err());
        settings::update(&p, "launch", &json!({"config":null}), false)?;
        assert_eq!(before, launcher::review(&p, &res(), None)?.1);
        Ok(())
    })();
    DISCONNECTED.with_borrow_mut(|v| *v = None);
    result
}
