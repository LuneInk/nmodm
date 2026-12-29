//! End-to-end native library jobs using isolated test workspaces.
use super::*;
use anyhow::{Context, bail};
use std::io::Write;
use std::time::Duration;
use uuid::Uuid;

const MOD: &str = "临时模组";
const GAME: &str = "elden-ring";

fn vault(host: &Runtime, p: &Profile, request: Value) -> Result<Value> {
    scope(host, &p.game.id, "game:vault", json!([p.id, request]))
}
fn catalog(host: &Runtime, p: &Profile) -> Result<Value> {
    vault(host, p, json!({"action":"list"}))
}
fn permit(host: &Runtime, path: &Path) -> Result<()> {
    ensure!(
        host.permit_drop(&[path.to_path_buf()])? == [path.to_path_buf()],
        "Unexpected approved drop"
    );
    Ok(())
}

struct AbortOnDrop<'a> {
    host: &'a Runtime,
    game: &'a str,
    token: &'a str,
}
impl Drop for AbortOnDrop<'_> {
    fn drop(&mut self) {
        let _ = scope(
            self.host,
            self.game,
            "game:job",
            json!(["cancel", self.token]),
        );
    }
}

/// Poll and answer through the same channel as TaskProvider while the library
/// holds the host mutation lock. A failed assertion must wake a waiting worker.
fn job(
    host: &Runtime,
    p: &Profile,
    args: Value,
    cancel_copy: bool,
    choose: impl FnMut(usize, &Value) -> Result<Option<usize>>,
) -> Result<Value> {
    answer_job(host, p, args, cancel_copy, false, choose)
}

fn answer_job(
    host: &Runtime,
    p: &Profile,
    args: Value,
    cancel_copy: bool,
    enable: bool,
    mut choose: impl FnMut(usize, &Value) -> Result<Option<usize>>,
) -> Result<Value> {
    let game = p.game.id.as_str();
    let token = Uuid::new_v4().to_string();
    let mut request = vec![json!("run"), json!(token)];
    request.extend(
        args.as_array()
            .context("Missing job arguments")?
            .iter()
            .cloned(),
    );
    thread::scope(|threads| {
        let worker = threads.spawn(|| scope(host, game, "game:job", Value::Array(request)));
        let _abort = AbortOnDrop {
            host,
            game,
            token: &token,
        };
        let start = Instant::now();
        let mut serial = 0;
        let mut cancelling = false;
        let mut last_copy = 0;
        while !worker.is_finished() {
            ensure!(
                start.elapsed() < Duration::from_secs(20),
                "Fixture job timed out"
            );
            let state = scope(host, game, "game:job", json!(["poll", token]))?;
            if !cancelling && !state.is_null() {
                let q = &state["question"];
                if q["id"].as_u64().is_some_and(|n| n > serial) {
                    serial += 1;
                    assert_eq!(q["id"], serial);
                    assert_eq!(state["cancellable"], true);
                    assert!(host.busy());
                    assert!(
                        scope(host, game, "game:job", json!(["poll", "stale-token"]))?.is_null()
                    );
                    assert!(scope(host, "sekiro", "game:job", json!(["cancel", token]))?.is_null());
                    assert!(
                        scope(
                            host,
                            game,
                            "game:job",
                            json!(["answer", token, serial + 1, 0])
                        )
                        .is_err()
                    );
                    assert!(
                        scope(
                            host,
                            game,
                            "game:job",
                            json!(["cancel", token, serial + 1, -1])
                        )
                        .is_err()
                    );
                    assert!(
                        scope(
                            host,
                            game,
                            "game:job",
                            json!(["answer", token, serial, fields(q, "choices")?.len()])
                        )
                        .is_err()
                    );
                    if let Some(index) = choose(serial as usize, q)? {
                        let mut input = Value::Null;
                        if let Some(preview) = q.get("install") {
                            input = json!({
                                "revision":preview["revision"], "name":preview["name"],
                                "version":preview["version"], "merge":preview["merge"],
                                "remember":preview["remembered"], "variant":preview["variant"]
                            });
                            let submit = |data: &Value| {
                                scope(
                                    host,
                                    game,
                                    "game:job",
                                    json!(["answer", token, serial, index, data]),
                                )
                            };
                            let mut stale = input.clone();
                            stale["revision"] = json!("stale");
                            assert!(submit(&stale).is_err());
                            let mut injected = input.clone();
                            injected["source"] = json!("forged.dll");
                            assert!(submit(&injected).is_err());
                            if index == 1 {
                                assert!(!preview["chosen"].as_bool().unwrap());
                                assert!(
                                    scope(
                                        host,
                                        game,
                                        "game:job",
                                        json!(["answer", token, serial, 0, input])
                                    )
                                    .is_err()
                                );
                                input["variant"] = preview["variants"][1].clone();
                            } else {
                                if enable && preview["enableRevision"].is_string() {
                                    input["enableRevision"] = json!("stale");
                                    assert!(submit(&input).is_err());
                                    input["enableRevision"] = preview["enableRevision"].clone();
                                }
                                if preview["dllApproval"].is_string()
                                    && (input["enableRevision"].is_string()
                                        || preview["replaces"] == true
                                        || !fields(preview, "references")?.is_empty())
                                {
                                    assert!(submit(&input).is_err());
                                    input["dllApproval"] = json!("expired");
                                    assert!(submit(&input).is_err());
                                    input["dllApproval"] = preview["dllApproval"].clone();
                                }
                            }
                        }
                        let reply = scope(
                            host,
                            game,
                            "game:job",
                            json!(["answer", token, serial, index, input]),
                        )?;
                        assert!(reply["question"].is_null());
                    } else {
                        let reply =
                            scope(host, game, "game:job", json!(["cancel", token, serial, -1]))?;
                        assert_eq!(reply["cancellable"], false);
                        assert!(reply["question"].is_null());
                        cancelling = true;
                    }
                }
                if cancel_copy && state["phase"] == "copy" {
                    let done = state["done"].as_u64().context("No progress")?;
                    let total = state["total"].as_u64().context("No total")?;
                    assert!(done >= last_copy && done <= total);
                    last_copy = done;
                    if done > 0 && done < total {
                        scope(host, game, "game:job", json!(["cancel", token]))?;
                        cancelling = true;
                    }
                }
            }
            thread::sleep(Duration::from_millis(2));
        }
        let out = worker
            .join()
            .map_err(|_| anyhow::anyhow!("Library worker panicked"))?;
        assert!(scope(host, game, "game:job", json!(["poll", token]))?.is_null());
        assert!(!host.busy());
        if cancel_copy {
            assert!(cancelling && last_copy > 0, "No cancellation during copy")
        }
        out
    })
}
fn no_question(_: usize, _: &Value) -> Result<Option<usize>> {
    bail!("Unexpected native question")
}
fn confirm(_: usize, _: &Value) -> Result<Option<usize>> {
    Ok(Some(0))
}

#[test]
fn every_loose_file_requires_a_drop_grant_and_a_safe_name() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let a = p.root.join("drop/hero.dcx");
    let b = p.root.join("drop/controller.dll");
    atomic(&a, b"resource")?;
    atomic(&b, b"stub")?;
    permit(&host, &a)?;
    let group = json!(["bundle", [a, b], MOD]);
    let missing = job(&host, &p, group.clone(), false, no_question).unwrap_err();
    assert!(missing.to_string().contains("Select the file again"));
    permit(&host, &b)?;
    for invalid in ["../escape", "NUL", "bad:stream", ".nmodm"] {
        let error = job(
            &host,
            &p,
            json!(["bundle", [a, b], invalid]),
            false,
            no_question,
        )
        .unwrap_err();
        assert!(!error.to_string().contains("Unexpected native question"));
    }
    let mut approved = false;
    let installed = job(&host, &p, group, false, |_, q| {
        assert_eq!(q["dangerous"], true);
        assert_eq!(
            q["install"]["dlls"],
            json!([format!("{MOD}/controller.dll")])
        );
        approved = true;
        Ok(Some(0))
    })?;
    assert!(approved);
    assert_eq!(installed["files"], 2);
    assert_eq!(text(&p.mods.join(MOD).join("controller.dll"))?, "stub");
    assert_eq!(text(&p.mods.join(MOD).join("hero.dcx"))?, "resource");
    Ok(())
}

#[test]
fn variant_selection_config_merge_and_retained_settings_work_across_entry_points() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let folder = p.root.join("drop").join(MOD);
    for variant in ["High", "Low"] {
        let path = folder.join(variant);
        atomic(&path.join("parts/a.dcx"), variant)?;
        atomic(&path.join("settings.ini"), b"[ui]\nscale=1\n")?;
    }
    permit(&host, &folder)?;
    let drop = json!(["drop", folder, null]);
    let mut count = 0;
    job(&host, &p, drop.clone(), false, |serial, q| {
        count += 1;
        if serial == 1 {
            assert_eq!(q["install"]["variants"], json!(["High", "Low"]));
            Ok(Some(1))
        } else {
            assert_eq!(q["install"]["variant"], "Low");
            Ok(Some(0))
        }
    })?;
    assert_eq!(count, 2);
    let live = p.mods.join(MOD);
    assert_eq!(text(&live.join("parts/a.dcx"))?, "Low");
    let config = format!("{MOD}/settings.ini");
    let before = scope(&host, GAME, "game:library", json!(["config", config]))?;
    let save = json!([
        "config-save",
        config,
        before["version"],
        "[ui]\nscale=3\nretired=true\n"
    ]);
    scope(&host, GAME, "game:library", save.clone())?;
    assert!(scope(&host, GAME, "game:library", save).is_err());
    assert_eq!(
        text(&live.join("settings.ini.nmodm.bak"))?,
        "[ui]\nscale=1\n"
    );
    atomic(
        &folder.join("High/settings.ini"),
        b"[ui]\nscale=2\nfresh=true\n",
    )?;
    let request = json!({"action":"inspect","source":folder,"variant":"High"});
    let preview = job(
        &host,
        &p,
        json!(["vault", p.id, request]),
        false,
        no_question,
    )?;
    let update = json!({"action":"install","source":folder,"name":preview["name"],
        "revision":preview["revision"],"variant":"High","merge":true,"remember":true,"version":"next"});
    let result = job(
        &host,
        &p,
        json!(["vault", p.id, update]),
        false,
        no_question,
    )?;
    assert_eq!(result["merged"], 1);
    assert_eq!(text(&live.join("parts/a.dcx"))?, "High");
    assert_eq!(
        text(&live.join("settings.ini"))?,
        "[ui]\nscale=3\nfresh=true\n"
    );
    // The ordinary drop must respect the version panel's remembered choice.
    // Only the settings decision remains and can be cancelled without writing.
    let mut questions = 0;
    let cancelled = job(&host, &p, drop.clone(), false, |serial, q| {
        questions = serial;
        assert_eq!(q["dangerous"], true);
        assert_eq!(q["install"]["variant"], "High");
        assert_eq!(q["install"]["remembered"], true);
        Ok(None)
    });
    assert!(cancelled.unwrap_err().to_string().contains("Cancelled"));
    assert_eq!(questions, 1);
    assert_eq!(fields(&catalog(&host, &p)?, "backups")?.len(), 1);
    // A package reshuffle may remove a saved variant. Warn both when picking
    // from the new names and when only a single choice remains.
    fs::rename(folder.join("High"), folder.join("Ultra"))?;
    for one_variant in [false, true] {
        if one_variant {
            fs::rename(folder.join("Low"), p.root.join("Low"))?;
        }
        let mut seen = false;
        let cancelled = job(&host, &p, drop.clone(), false, |_, q| {
            assert_eq!(q["install"]["drift"], true);
            if !one_variant {
                assert_eq!(q["install"]["variants"], json!(["Low", "Ultra"]));
            }
            seen = true;
            Ok(None)
        });
        assert!(seen && cancelled.unwrap_err().to_string().contains("Cancelled"));
        assert_eq!(text(&live.join("parts/a.dcx"))?, "High");
        assert_eq!(fields(&catalog(&host, &p)?, "backups")?.len(), 1);
    }
    Ok(())
}

#[test]
fn legacy_rename_remove_and_restore_need_separate_confirmations() -> Result<()> {
    let (_tmp, host, p) = fixture("nightreign")?;
    asset(&p, MOD, "preserved")?;
    let next = "重命名后";
    assert!(scope(&host, &p.game.id, "game:library", json!(["remove", MOD])).is_err());
    for context in [
        json!({"profileId":"stale","modsPath":p.mods}),
        json!({"profileId":p.id,"modsPath":p.root.join("other")}),
    ] {
        let err = job(
            &host,
            &p,
            json!(["rename", MOD, next, context]),
            false,
            no_question,
        )
        .unwrap_err();
        assert!(err.to_string().contains("profile changed"), "{err:#}");
        assert!(p.mods.join(MOD).exists());
    }
    let cancelled = job(&host, &p, json!(["rename", MOD, next]), false, |_, _| {
        Ok(None)
    });
    assert!(cancelled.unwrap_err().to_string().contains("Cancelled"));
    assert!(p.mods.join(MOD).exists());
    let context = json!({"profileId":p.id,"modsPath":p.mods});
    let receipt = job(
        &host,
        &p,
        json!(["rename", MOD, next, context]),
        false,
        confirm,
    )?;
    assert_eq!(receipt["name"], next);
    assert!(!p.mods.join(MOD).exists());
    let file = p.mods.join(next).join("parts/a.dcx");
    assert_eq!(text(&file)?, "preserved");
    let cancelled = job(&host, &p, json!(["remove", next]), false, |_, _| Ok(None));
    assert!(cancelled.unwrap_err().to_string().contains("Cancelled"));
    assert_eq!(text(&file)?, "preserved");
    job(&host, &p, json!(["remove", next]), false, confirm)?;
    assert!(!file.exists());
    let history = catalog(&host, &p)?;
    let id = &history["backups"][0]["id"];
    job(&host, &p, json!(["restore", id, next]), false, confirm)?;
    assert_eq!(text(&file)?, "preserved");
    assert!(fields(&catalog(&host, &p)?, "backups")?.is_empty());
    Ok(())
}

#[test]
fn drop_requires_permission_and_confirmation_before_publishing() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let folder = p.root.join("待导入").join(MOD);
    atomic(&folder.join("parts/a.dcx"), b"asset")?;
    atomic(&folder.join("Bridge.dll"), b"inert")?;
    let request = json!(["drop", folder, null]);
    assert!(job(&host, &p, request.clone(), false, no_question).is_err());
    assert!(vault(&host, &p, json!({"action":"inspect","source":folder})).is_err());
    permit(&host, &folder)?;
    let mut seen = 0;
    let stopped = job(&host, &p, request.clone(), false, |serial, q| {
        seen = serial;
        assert_eq!(q["dangerous"], true);
        assert_eq!(q["install"]["dlls"], json!([format!("{MOD}/Bridge.dll")]));
        Ok(None)
    });
    assert_eq!(seen, 1);
    assert!(stopped.unwrap_err().to_string().contains("Cancelled"));
    assert!(!p.mods.join(MOD).exists());
    assert!(fields(&catalog(&host, &p)?, "installed")?.is_empty());
    let saved = job(&host, &p, request, false, confirm)?;
    assert_eq!(saved["name"], MOD);
    assert_eq!(saved["files"], 2);
    assert_eq!(saved["kind"], "mixed");
    assert_eq!(text(&p.mods.join(MOD).join("parts/a.dcx"))?, "asset");
    let state = scope(&host, GAME, "game:manager", json!(["inventory"]))?;
    assert_eq!(state["packages"][0]["enabled"], false);
    assert_eq!(state["natives"][0]["enabled"], false);
    Ok(())
}

#[test]
fn vault_switches_only_current_revisions_and_retains_removals() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    asset(&p, MOD, "old")?;
    let live = p.mods.join(MOD).join("parts/a.dcx");
    enable(&p)?;
    let old = catalog(&host, &p)?;
    let folder = p.root.join("drop").join(MOD);
    atomic(&folder.join("parts/a.dcx"), b"updated")?;
    permit(&host, &folder)?;
    job(&host, &p, json!(["drop", folder, null]), false, |_, q| {
        assert_eq!(q["dangerous"], true);
        Ok(Some(0))
    })?;
    let installed = catalog(&host, &p)?;
    assert_eq!(text(&live)?, "updated");
    assert_eq!(fields(&installed, "backups")?.len(), 1);
    let mut switch = json!({"action":"switch","name":MOD,"revision":old["revision"],"id":installed["backups"][0]["id"]});
    assert!(vault(&host, &p, switch.clone()).is_err());
    assert_eq!(text(&live)?, "updated");
    switch["revision"] = installed["revision"].clone();
    vault(&host, &p, switch.clone())?;
    assert_eq!(text(&live)?, "old");
    assert!(vault(&host, &p, switch).is_err());
    let list = catalog(&host, &p)?;
    let remove = json!({"action":"remove","name":MOD,"revision":list["revision"]});
    assert!(
        vault(&host, &p, remove.clone()).is_err(),
        "An active reference was removed"
    );
    let mut state = scope(&host, GAME, "game:manager", json!(["inventory"]))?;
    state["packages"][0]["enabled"] = json!(false);
    scope(
        &host,
        GAME,
        "game:manager",
        json!(["inventory-save", state["revision"], state]),
    )?;
    let current = catalog(&host, &p)?;
    vault(
        &host,
        &p,
        json!({"action":"remove","name":MOD,"revision":current["revision"]}),
    )?;
    let history = catalog(&host, &p)?;
    assert!(!live.exists());
    assert_eq!(fields(&history, "backups")?.len(), 2);
    assert!(fields(&history, "installed")?.is_empty());
    vault(
        &host,
        &p,
        json!({"action":"switch","name":MOD,"revision":history["revision"],"id":list["backups"][0]["id"]}),
    )?;
    assert_eq!(text(&live)?, "updated");
    assert_eq!(inventory::read_state(&p)?["packages"][0]["enabled"], false);
    assert_eq!(fields(&catalog(&host, &p)?, "backups")?.len(), 1);
    Ok(())
}

#[test]
fn invalid_inputs_changed_files_and_stale_profiles_never_install() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let bogus = p.root.join("异常.zip");
    atomic(&bogus, b"broken")?;
    permit(&host, &bogus)?;
    assert!(job(&host, &p, json!(["drop", bogus]), false, no_question).is_err());
    let folder = p.root.join("drop").join(MOD);
    let source = folder.join("parts/a.dcx");
    atomic(&source, b"prior")?;
    permit(&host, &folder)?;
    let mut confirmed = false;
    let changed = job(&host, &p, json!(["drop", folder]), false, |_, _| {
        confirmed = true;
        atomic(&source, b"file changed during review")?;
        Ok(Some(0))
    });
    assert!(confirmed && changed.is_err());
    assert!(!p.mods.join(MOD).exists());
    assert!(fields(&catalog(&host, &p)?, "backups")?.is_empty());
    let preview = json!({"action":"inspect","source":folder});
    assert!(scope(&host, GAME, "game:vault", json!(["stale", preview])).is_err());
    let plan = job(
        &host,
        &p,
        json!(["vault", p.id, preview]),
        false,
        no_question,
    )?;
    let req = json!({"action":"install","source":folder,"name":plan["name"],"variant":plan["variant"],
        "revision":plan["revision"],"remember":true,"merge":false,"version":"2.1",
        "modsPath":p.root.join("forged"),"gameId":"ds3"});
    job(&host, &p, json!(["vault", p.id, req]), false, no_question)?;
    assert!(!p.root.join("forged").exists());
    let installed = catalog(&host, &p)?;
    assert_eq!(installed["installed"][0]["version"], "2.1");
    assert_eq!(installed["rules"][0]["name"], MOD);
    vault(
        &host,
        &p,
        json!({"action":"forget","name":MOD,"revision":installed["revision"]}),
    )?;
    assert!(fields(&catalog(&host, &p)?, "rules")?.is_empty());
    assert_eq!(
        text(&p.mods.join(MOD).join("parts/a.dcx"))?,
        "file changed during review"
    );
    Ok(())
}

#[test]
fn job_cancel_during_copy_keeps_the_live_version() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    asset(&p, MOD, "before")?;
    let folder = p.root.join("drop").join(MOD);
    let parts = folder.join("parts");
    dir(&parts)?;
    for i in 0..320 {
        fs::File::create_new(parts.join(format!("part-{i}.dcx")))?.write_all(b"fixture")?
    }
    permit(&host, &folder)?;
    let response = job(&host, &p, json!(["drop", folder]), true, confirm);
    assert!(response.unwrap_err().to_string().contains("Cancelled"));
    assert_eq!(text(&p.mods.join(MOD).join("parts/a.dcx"))?, "before");
    assert!(fields(&catalog(&host, &p)?, "backups")?.is_empty());
    Ok(())
}

#[test]
fn profile_zip_drop_requires_two_answers_and_never_changes_active_profile() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let archive = p.root.join("导入.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create_new(&archive)?);
    for (name, body) in [
        (
            "独立.me3",
            "profileVersion=\"v1\"\nstart_online=true\nmetadata={install_script=\"setup.ps1\"}\n[[packages]]\nid=\"pack\"\npath=\"mods/pack\"\n",
        ),
        ("mods/pack/parts/a.dcx", "asset"),
    ] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())?;
        zip.write_all(body.as_bytes())?;
    }
    drop(zip.finish()?);
    permit(&host, &archive)?;
    for cancel in [true, false] {
        let mut questions = 0;
        let result = job(&host, &p, json!(["drop", archive]), false, |serial, q| {
            questions = serial;
            assert_eq!(fields(q, "choices")?.len(), serial);
            Ok(if cancel && serial == 2 { None } else { Some(0) })
        });
        assert_eq!(questions, 2);
        assert_eq!(p.index()?["activeId"], "default");
        assert!(fs::read_dir(&p.ws)?.all(|e| {
            !e.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".profile-import-")
        }));
        if cancel {
            assert!(result.unwrap_err().to_string().contains("Cancelled"));
            assert!(fields(&p.index()?, "profiles")?.is_empty());
        } else {
            let added = p.game.profile(strval(&result?["profile"]["id"])?)?;
            assert_eq!(
                added.mods.parent(),
                Some(p.ws.join("profile-mods").as_path())
            );
            let doc = codec::parse(&inventory::profile_content(&added)?, &p.game)?;
            assert_eq!(doc["start_online"], false);
            assert!(doc["metadata"].get("install_script").is_none());
            assert_eq!(text(&added.mods.join("pack/parts/a.dcx"))?, "asset");
            assert!(!p.mods.join("pack").exists());
        }
    }
    Ok(())
}

#[test]
fn a_mixed_pack_activates_one_overlay_and_only_its_plugins() -> Result<()> {
    let (_tmp, host, p) = fixture("elden-ring")?;
    let folder = p.root.join("drop/大整合包");
    for file in [
        "Start.bat",
        "mod/regulation.bin",
        "mod/cutscene/a.cutscenebnd.dcx",
        "mod/Other/decaltex.tpf.dcx",
        "mod/dll/Plugin.dll",
        "mod/dll/Lua.dll",
        "mod/dll/modengine2.dll",
        "mod/dll/ME3_MOD_HOST.dll",
    ] {
        atomic(&folder.join(file), b"inert")?;
    }
    permit(&host, &folder)?;
    let request = json!(["drop", folder, null]);
    let result = answer_job(&host, &p, request, false, true, confirm)?;
    assert_eq!(result["enabledCount"], 2);
    assert_eq!(result["skippedScripts"], 1);
    assert_eq!(result["dlls"], json!(["大整合包/dll/Plugin.dll"]));
    let current = inventory::scan(&p)?;
    assert_eq!(fields(&current, "packages")?.len(), 1);
    assert_eq!(current["packages"][0]["source"], "大整合包");
    assert_eq!(current["packages"][0]["enabled"], true);
    assert_eq!(fields(&current, "natives")?.len(), 1);
    assert_eq!(current["natives"][0]["enabled"], true);
    assert!(p.mods.join("大整合包/dll/Lua.dll").is_file());
    assert!(!p.mods.join("大整合包/Start.bat").exists());
    Ok(())
}

#[test]
fn install_with_activation_is_scoped_and_dll_consent_is_independent() -> Result<()> {
    for game in [GAME, "nightreign"] {
        let (_tmp, host, p) = fixture(game)?;
        asset(&p, "Hero-Extra", "retained")?;
        let folder = p.root.join("drop/Hero");
        atomic(&folder.join("parts/a.dcx"), b"asset")?;
        atomic(&folder.join("lib/Bridge.dll"), b"inert")?;
        permit(&host, &folder)?;
        let request = json!(["drop", folder, null]);
        let mut serial = 0;
        let stopped = answer_job(&host, &p, request.clone(), false, true, |id, q| {
            serial = id;
            assert!(q["install"]["enableProfile"].is_string());
            assert_eq!(q["install"]["dlls"], json!(["Hero/lib/Bridge.dll"]));
            assert!(q["install"]["dllApproval"].is_string());
            Ok(None)
        });
        assert_eq!(serial, 1);
        assert!(stopped.is_err() && !p.mods.join("Hero").exists());
        let result = answer_job(&host, &p, request.clone(), false, true, confirm)?;
        assert_eq!(result["enabledCount"], 2, "{game} {result}");
        assert_eq!(result["enabledProfileId"], p.id);
        let current = inventory::scan(&p)?;
        let rows = fields(&current, "packages")?;
        assert_eq!(rows.len(), 2);
        assert!(
            rows.iter()
                .all(|row| row["enabled"] == (row["source"] == "Hero"))
        );
        assert_eq!(current["natives"][0]["enabled"], true);
        let impact = vault(&host, &p, json!({"action":"impact","name":"Hero"}))?;
        assert_eq!(impact["active"], true);
        assert!(fields(&impact, "references")?.contains(&json!("Default")));
        let error = job(&host, &p, json!(["remove", "Hero"]), false, no_question).unwrap_err();
        assert!(error.to_string().contains("Disable this Mod"));
        // Replacement uses existing activation, never a fresh checkbox.
        atomic(&folder.join("parts/a.dcx"), b"update")?;
        let installed = job(&host, &p, request, false, |_, q| {
            assert!(q["install"].get("enableProfile").is_none());
            Ok(Some(0))
        })?;
        assert_eq!(installed["replaces"], true);
        assert_eq!(inventory::scan(&p)?["natives"][0]["enabled"], true);
        assert_eq!(text(&p.mods.join("Hero-Extra/parts/a.dcx"))?, "retained");
    }
    Ok(())
}

#[test]
fn activation_cannot_write_another_profile_or_an_external_pack() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let dir = p.root.join("inputs/Forest");
    atomic(&dir.join("parts/a.dcx"), b"asset")?;
    permit(&host, &dir)?;
    let op = json!(["drop", dir, null]);
    let profile = scope(&host, GAME, "game:profiles-create", json!(["New profile"]))?;
    scope(
        &host,
        GAME,
        "game:profiles-activate",
        json!([profile["id"]]),
    )?;
    let selected = p.game.active()?;
    let before = inventory::revision(&p)?;
    assert!(job(&host, &selected, op.clone(), false, no_question).is_err());
    permit(&host, &dir)?;
    let result = answer_job(&host, &selected, op, false, true, |_, q| {
        assert_eq!(q["install"]["enableProfile"], "New profile");
        Ok(Some(0))
    })?;
    assert_eq!(result["enabledCount"], 1, "{result}");
    assert_eq!(inventory::revision(&p)?, before);
    assert_eq!(inventory::scan(&p)?["packages"][0]["enabled"], false);
    assert_eq!(inventory::scan(&selected)?["packages"][0]["enabled"], true);
    assert!(
        job(
            &host,
            &selected,
            json!(["remove","Forest",null,{"profileId":p.id,"modsPath":p.mods}]),
            false,
            no_question
        )
        .is_err()
    );
    let pack = p.root.join("pack/YAFSML.ini");
    atomic(&pack, b"game=eldenring\n")?;
    write(
        &p.ws.join("engine-options.json"),
        &json!({
            "version":1,"gameId":GAME,"profiles":{ (selected.id.clone()): {"preference":"auto","packPath":pack} }
        }),
    )?;
    let other = p.root.join("inputs/More");
    atomic(&other.join("parts/m.dcx"), b"inert")?;
    permit(&host, &other)?;
    let result = job(&host, &selected, json!(["drop", other]), false, |_, q| {
        assert!(q["install"].get("enableProfile").is_none());
        Ok(Some(0))
    })?;
    assert!(result.get("enabledCount").is_none());
    assert!(
        inventory::scan(&selected)?["packages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["source"] == "More" && row["enabled"] == false)
    );
    Ok(())
}

#[test]
fn vault_optional_activation_checks_preview_and_references() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let dir = p.root.join("inputs/Hero");
    atomic(&dir.join("parts/a.dcx"), b"asset")?;
    permit(&host, &dir)?;
    let preview = vault(&host, &p, json!({"action":"inspect","source":dir}))?;
    assert!(preview["enableRevision"].is_string());
    let mut req = json!({"action":"install","source":dir,"name":preview["name"],"variant":preview["variant"],
        "revision":preview["revision"],"merge":false,"remember":false,"enableRevision":"stale"});
    assert!(job(&host, &p, json!(["vault", p.id, req]), false, no_question).is_err());
    assert!(!p.mods.join("Hero").exists());
    req["enableRevision"] = preview["enableRevision"].clone();
    let installed = job(&host, &p, json!(["vault", p.id, req]), false, no_question)?;
    assert_eq!(installed["enabledCount"], 1, "{installed}");
    let impact = vault(&host, &p, json!({"action":"impact","name":"Hero"}))?;
    let mut current = inventory::scan(&p)?;
    current["packages"][0]["enabled"] = json!(false);
    inventory::save_inventory(&p, &current, &inventory::revision(&p)?)?;
    let rev = catalog(&host, &p)?;
    let op = json!({"action":"remove","name":"Hero","revision":rev["revision"],"impactRevision":impact["revision"]});
    assert!(
        vault(&host, &p, op)
            .unwrap_err()
            .to_string()
            .contains("references changed")
    );
    assert!(p.mods.join("Hero").exists());
    Ok(())
}

#[test]
fn activation_conflict_keeps_install_but_preserves_profile() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    atomic(&p.mods.join("Old/Same.dll"), b"inert")?;
    enable(&p)?;
    let original = inventory::revision(&p)?;
    let dir = p.root.join("inputs/New");
    atomic(&dir.join("Same.dll"), b"another")?;
    permit(&host, &dir)?;
    let installed = answer_job(&host, &p, json!(["drop", dir]), false, true, confirm)?;
    assert!(installed["enableError"].is_string(), "{installed}");
    assert_eq!(original, inventory::revision(&p)?);
    assert_eq!(text(&p.mods.join("New/Same.dll"))?, "another");
    Ok(())
}

#[test]
fn every_dll_is_reviewable_and_cancelling_aborts_install() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let dir = p.root.join("inputs/Many");
    for i in 0..81 {
        atomic(&dir.join(format!("lib/Item{i:02}.dll")), b"inert")?;
    }
    permit(&host, &dir)?;
    let mut serial = 0;
    let result = answer_job(&host, &p, json!(["drop", dir]), false, true, |id, q| {
        serial = id;
        let dlls = fields(&q["install"], "dlls")?;
        assert_eq!(dlls.len(), 81);
        for (idx, dll) in dlls.iter().enumerate() {
            assert_eq!(*dll, format!("Many/Item{idx:02}.dll"));
        }
        Ok(None)
    });
    assert_eq!(serial, 1);
    assert!(result.is_err() && !p.mods.join("Many").exists());
    // The only nested folder is stripped by the planner. Match actual paths.
    let result = answer_job(&host, &p, json!(["drop", dir]), false, true, confirm)?;
    assert_eq!(result["enabledCount"], 81, "{result}");
    for item in fields(&result, "dlls")? {
        assert!(p.mods.join(strval(item)?).is_file());
    }
    Ok(())
}

#[test]
fn enabling_an_install_keeps_external_links_saved_only_in_legacy_registry() -> Result<()> {
    for game in ["nightreign", GAME] {
        let (_tmp, host, p) = fixture(game)?;
        let dir = p.root.join("inputs/Map");
        atomic(&dir.join("parts/map.dcx"), b"asset")?;
        let outside = p.root.join("linked/Shaders");
        atomic(&outside.join("parts/shader.dcx"), b"asset")?;
        let legacy = json!({"packages":{"Shaders":outside},"natives":{},
            "mod_comments":{"Shaders":"untouched"},"native_comments":{}});
        write(&p.registry_file(), &legacy)?;
        permit(&host, &dir)?;
        let result = answer_job(&host, &p, json!(["drop", dir]), false, true, confirm)?;
        assert_eq!(result["enabledCount"], 1, "{result}");
        assert_eq!(read(&p.registry_file())?, legacy);
        let rows = inventory::scan(&p)?;
        let linked = fields(&rows, "packages")?
            .iter()
            .find(|r| r["id"] == "Shaders")
            .expect("linked package");
        assert!(linked["enabled"] == false && linked["isExternal"] == true);
        assert_eq!(linked["comment"], "untouched");
    }
    Ok(())
}

#[test]
fn vault_and_drop_review_one_loose_asset_without_trusting_paths_from_the_ui() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let path = p.root.join("source/regulation.bin");
    atomic(&path, b"inert regulation data")?;
    let req =
        json!({"action":"review","source":path,"name":"Custom name","expectedModsPath":p.mods});
    let command = json!(["vault", p.id, req]);
    assert!(job(&host, &p, command.clone(), false, no_question).is_err());
    permit(&host, &path)?;
    assert!(vault(&host, &p, req.clone()).is_err());
    let mut stale = req.clone();
    stale["expectedModsPath"] = json!(p.root.join("wrong"));
    assert!(job(&host, &p, json!(["vault", p.id, stale]), false, no_question).is_err());
    let installed = answer_job(&host, &p, command, false, true, |serial, q| {
        assert_eq!(serial, 1);
        assert_eq!(q["install"]["name"], "Custom name");
        assert_eq!(q["install"]["files"], 1);
        assert_eq!(q["install"]["dlls"], json!([]));
        Ok(Some(0))
    })?;
    assert_eq!(installed["enabledCount"], 1);
    assert_eq!(
        text(&p.mods.join("Custom name/regulation.bin"))?,
        "inert regulation data"
    );
    let second = job(&host, &p, json!(["drop", path, null]), false, |_, q| {
        assert_eq!(q["install"]["name"], "regulation");
        assert_eq!(q["install"]["files"], 1);
        Ok(Some(0))
    })?;
    assert_eq!(second["name"], "regulation");
    assert_eq!(
        text(&p.mods.join("regulation/regulation.bin"))?,
        "inert regulation data"
    );
    assert_eq!(text(&path)?, "inert regulation data");
    Ok(())
}

#[test]
fn stale_nexus_scope_stops_before_opening_picker_or_browser() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    for (id, folder) in [
        ("stale", p.mods.clone()),
        (p.id.as_str(), p.root.join("changed")),
    ] {
        let target = json!({"profileId":id,"modsPath":folder});
        for action in ["watch", "nexus-manual"] {
            let error = scope(
                &host,
                GAME,
                "game:library",
                json!([action, "742", 11, target]),
            )
            .unwrap_err();
            assert!(error.to_string().contains("Active profile changed"));
        }
    }
    let before = json!({"profileId":p.id,"modsPath":p.mods,"folder":p.root.join("prior")});
    let error = scope(
        &host,
        GAME,
        "game:library",
        json!(["nexus-manual", "742", 11, before]),
    )
    .unwrap_err();
    assert!(error.to_string().contains("Download folder changed"));
    assert!(!p.ws.join("downloads.json").exists());
    Ok(())
}

#[test]
fn detached_game_blocks_vault_writes_even_after_extraction() -> Result<()> {
    use crate::game_process::queue_snapshot;
    let (_tmp, host, p) = fixture(GAME)?;
    let game = p.root.join("eldenring.exe");
    let dir = p.root.join("inputs/Hero");
    atomic(&dir.join("parts/a.dcx"), b"new")?;
    asset(&p, "Hero", "old")?;
    permit(&host, &dir)?;
    let preview = vault(&host, &p, json!({"action":"inspect","source":dir}))?;
    let req = json!({"action":"install","source":dir,"name":preview["name"],"variant":preview["variant"],
        "revision":preview["revision"],"merge":false,"remember":false});
    for start_after_preview in [false, true] {
        if start_after_preview {
            queue_snapshot(None);
        }
        queue_snapshot(Some(&game));
        let error = vault(&host, &p, req.clone()).unwrap_err();
        assert!(error.to_string().contains("Exit the game"), "{error:#}");
        assert_eq!(text(&p.mods.join("Hero/parts/a.dcx"))?, "old");
        assert_eq!(catalog(&host, &p)?["backups"], json!([]));
        assert!(!p.ws.join("mod-vault/pending.json").exists());
    }
    queue_snapshot(Some(&p.root.join("sekiro.exe")));
    vault(&host, &p, req)?;
    assert_eq!(text(&p.mods.join("Hero/parts/a.dcx"))?, "new");
    let catalog = catalog(&host, &p)?;
    let old = &catalog["backups"][0]["id"];
    for action in ["switch", "remove", "forget"] {
        queue_snapshot(Some(&game));
        let error = vault(
            &host,
            &p,
            json!({"action":action,"name":"Hero","revision":catalog["revision"],"id":old}),
        )
        .unwrap_err();
        assert!(error.to_string().contains("Exit the game"), "{error:#}");
        assert_eq!(text(&p.mods.join("Hero/parts/a.dcx"))?, "new");
    }
    let config = "Hero/settings.ini";
    atomic(&p.mods.join(config), b"[ui]\nscale=1\n")?;
    let before = scope(&host, GAME, "game:library", json!(["config", config]))?;
    queue_snapshot(None);
    queue_snapshot(Some(&game));
    let err = scope(
        &host,
        GAME,
        "game:library",
        json!(["config-save", config, before["version"], "[ui]\nscale=2\n"]),
    )
    .unwrap_err();
    assert!(err.to_string().contains("Exit the game"), "{err:#}");
    assert_eq!(text(&p.mods.join(config))?, "[ui]\nscale=1\n");
    assert!(!p.mods.join("Hero/settings.ini.nmodm.bak").exists());
    Ok(())
}

#[test]
fn config_editor_cannot_save_an_identical_copy_in_a_different_mods_root() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let other = scope(&host, GAME, "game:profiles-create", json!(["Other"]))?;
    let name = "Hero/options.ini";
    let original = "\u{feff}[ui]\r\nscale=1\r\n";
    let folder = p.ws.join("profile-mods").join(strval(&other["id"])?);
    for root in [&p.mods, &folder] {
        atomic(&root.join(name), original)?;
    }
    let load = || scope(&host, GAME, "game:library", json!(["config", name]));
    let save = |version: &Value, value: u8| {
        scope(
            &host,
            GAME,
            "game:library",
            json!([
                "config-save",
                name,
                version,
                format!("[ui]\nscale={value}\n")
            ]),
        )
    };
    let opened = load()?;
    let mut index = p.index()?;
    index["profiles"][0]["modsPath"] = json!(folder);
    index["activeId"] = other["id"].clone();
    write(&p.index_file(), &index)?;
    let current = load()?;
    assert_eq!(opened["content"], current["content"]);
    assert!(save(&opened["version"], 2).is_err());
    assert_eq!(fs::read_to_string(folder.join(name))?, original);
    let backup = folder.join("Hero/options.ini.nmodm.bak");
    assert!(!backup.exists());
    let updated = save(&current["version"], 2)?;
    assert_eq!(fs::read_to_string(&backup)?, original);
    assert_eq!(save(&updated["version"], 2)?["version"], updated["version"]);
    assert_eq!(fs::read_to_string(&backup)?, original);
    save(&updated["version"], 3)?;
    assert_eq!(
        fs::read_to_string(folder.join(name))?,
        original.replace('1', "3")
    );
    assert_eq!(fs::read_to_string(&backup)?, original.replace('1', "2"));
    assert_eq!(fs::read_to_string(p.mods.join(name))?, original);
    assert!(!p.mods.join("Hero/options.ini.nmodm.bak").exists());
    Ok(())
}

#[test]
fn deep_archive_deploys_scans_and_keeps_neighboring_folders_visible() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let archive = p.root.join("Deep.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create_new(&archive)?);
    let boundary_config = format!(
        "parts/{}settings.ini",
        "d/".repeat(nmodm_vault::MAX_MOD_DEPTH - 2)
    );
    zip.start_file(&boundary_config, zip::write::SimpleFileOptions::default())?;
    zip.write_all(b"scale=1")?;
    for depth in [17, nmodm_vault::MAX_MOD_DEPTH - 2] {
        let path = format!("parts/{}a.dcx", "d/".repeat(depth));
        zip.start_file(path, zip::write::SimpleFileOptions::default())?;
        zip.write_all(b"tiny")?;
    }
    zip.finish()?;
    permit(&host, &archive)?;
    let plan = vault(&host, &p, json!({"action":"inspect","source":archive}))?;
    vault(
        &host,
        &p,
        json!({"action":"install","source":archive,"name":"Deep","variant":plan["variant"],"revision":plan["revision"]}),
    )?;
    assert_eq!(inventory::installed_rows(&p, "Deep")?.len(), 1);
    let path = format!("Deep/{boundary_config}");
    let config = scope(&host, GAME, "game:library", json!(["config", path]))?;
    assert_eq!(config["content"], "scale=1");
    scope(
        &host,
        GAME,
        "game:library",
        json!(["config-save", path, config["version"], "scale=2"]),
    )?;
    assert_eq!(text(&p.mods.join(path))?, "scale=2");
    let mut rows = inventory::result(&p)?;
    assert!(rows["skippedFolders"].is_null());
    assert_eq!(rows["packages"][0]["source"], "Deep");
    let boundary = format!("Manual/{}", "c/".repeat(nmodm_vault::MAX_MOD_DEPTH));
    atomic(
        &p.mods.join(&boundary).join("regulation.bin"),
        b"at the limit",
    )?;
    assert!(inventory::result(&p)?["skippedFolders"].is_null());
    atomic(&p.mods.join(&boundary).join("beyond/a.dcx"), b"too far")?;
    rows = inventory::result(&p)?;
    assert_eq!(rows["skippedFolders"], json!([format!("{boundary}beyond")]));
    assert!(
        fields(&rows, "packages")?
            .iter()
            .any(|item| item["source"] == "Deep")
    );
    assert_eq!(catalog(&host, &p)?["installed"][0]["name"], "Deep");
    assert!(inventory::installed_rows(&p, "Manual").is_err());
    Ok(())
}

#[test]
fn shared_files_and_alternative_regulations_install_without_mass_activation() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let dir = p.root.join("inputs/Levels");
    for rel in [
        "parts/shared.dcx",
        "Easy/regulation.bin",
        "Hard/Regulation.bin",
        "map/extra/regulation.bin",
    ] {
        atomic(&dir.join(rel), rel)?;
    }
    permit(&host, &dir)?;
    let preview = vault(&host, &p, json!({"action":"inspect","source":dir}))?;
    assert_eq!(
        preview["conflictingRegulations"],
        json!(["Easy/regulation.bin", "Hard/Regulation.bin"])
    );
    assert!(preview["enableRevision"].is_null());
    let invalid = json!({"action":"install","source":dir,"name":preview["name"],"variant":preview["variant"],
        "revision":preview["revision"],"enableRevision":inventory::revision(&p)?});
    assert!(
        job(
            &host,
            &p,
            json!(["vault", p.id, invalid]),
            false,
            no_question
        )
        .is_err()
    );
    let installed = job(&host, &p, json!(["drop", dir, null]), false, |_, q| {
        assert!(q["install"]["enableRevision"].is_null());
        assert_eq!(
            q["install"]["conflictingRegulations"],
            preview["conflictingRegulations"]
        );
        Ok(Some(0))
    })?;
    assert!(installed["enabledCount"].is_null());
    assert_eq!(
        text(&p.mods.join("Levels/parts/shared.dcx"))?,
        "parts/shared.dcx"
    );
    let state = inventory::scan(&p)?;
    let packages = fields(&state, "packages")?;
    assert_eq!(packages.len(), 3);
    assert!(packages.iter().all(|row| row["enabled"] == false));
    assert_eq!(
        state["regulationSources"],
        json!(["Levels/Easy", "Levels/Hard"])
    );
    let receipt = inventory::save_inventory(&p, &state, &inventory::revision(&p)?)?;
    assert_eq!(receipt["regulationSources"], state["regulationSources"]);
    assert_eq!(
        inventory::result(&p)?["regulationSources"],
        state["regulationSources"]
    );
    assert!(read(&p.state_file())?.get("regulationSources").is_none());

    let other = p.root.join("inputs/Complement");
    for rel in [
        "parts/shared.dcx",
        "Balance/regulation.bin",
        "Visual/parts/a.dcx",
        "map/extra/regulation.bin",
    ] {
        atomic(&other.join(rel), rel)?;
    }
    permit(&host, &other)?;
    let preview = vault(&host, &p, json!({"action":"inspect","source":other}))?;
    assert!(preview["conflictingRegulations"].is_null());
    assert!(preview["enableRevision"].is_string());
    Ok(())
}

#[test]
fn install_review_without_activation_rejects_external_profile_switch() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let other = scope(&host, GAME, "game:profiles-create", json!(["Other"]))?;
    let input = p.root.join("Downloads/Changed");
    atomic(&input.join("parts/a.dcx"), b"new")?;
    permit(&host, &input)?;
    let error = job(
        &host,
        &p,
        json!(["drop", input, null]),
        false,
        |_, question| {
            assert_eq!(question["install"]["name"], "Changed");
            let mut index = p.index()?;
            index["activeId"] = other["id"].clone();
            write(&p.index_file(), &index)?;
            Ok(Some(0))
        },
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("profile or Mod root changed"),
        "{error:#}"
    );
    assert!(!p.mods.join("Changed").exists());
    assert_eq!(p.game.active()?.id, other["id"]);
    Ok(())
}

#[test]
fn game_start_at_final_publication_retains_the_new_version_in_history_only() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let dir = p.root.join("inputs/Hero");
    asset(&p, "Hero", "old")?;
    atomic(&dir.join("parts/a.dcx"), b"new")?;
    permit(&host, &dir)?;
    let plan = vault(&host, &p, json!({"action":"inspect","source":dir}))?;
    crate::game_process::queue_snapshot(None);
    crate::game_process::queue_snapshot(None);
    crate::game_process::queue_snapshot(Some(&p.root.join("eldenring.exe")));
    let error = vault(
        &host,
        &p,
        json!({"action":"install","source":dir,"name":"Hero",
        "variant":plan["variant"],"revision":plan["revision"]}),
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("retained in backups"),
        "{error:#}"
    );
    assert_eq!(text(&p.mods.join("Hero/parts/a.dcx"))?, "old");
    let history = catalog(&host, &p)?;
    let backup = strval(&history["backups"][0]["id"])?;
    assert_eq!(
        text(
            &p.ws
                .join("mod-backups")
                .join(backup)
                .join("Hero/parts/a.dcx")
        )?,
        "new"
    );
    assert!(!p.ws.join("mod-vault/pending.json").exists());
    Ok(())
}

#[test]
fn invalid_auto_stems_can_be_reviewed_from_downloads_drop_picker_and_bundle() -> Result<()> {
    let (_tmp, host, p) = fixture(GAME)?;
    let downloads = p.root.join("local-browser");
    dir(&downloads)?;
    write(&p.ws.join("downloads.json"), &json!({"folder":downloads}))?;
    let file = downloads.join("list.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create_new(&file)?);
    zip.start_file("parts/a.dcx", zip::write::SimpleFileOptions::default())?;
    zip.write_all(b"package")?;
    let handle = zip.finish()?;
    handle.set_modified(std::time::SystemTime::now() - Duration::from_secs(10))?;
    drop(handle);
    permit(&host, &file)?;
    let inputs = [downloads.join("current.dcx"), downloads.join("more.dcx")];
    for input in &inputs {
        atomic(input, b"tiny")?;
        permit(&host, input)?;
    }
    let mut names = std::collections::HashSet::new();
    for args in [
        json!(["download", "list.zip", null]),
        json!(["drop", file, null]),
        // The picker grants a path and invokes this same reviewed operation.
        json!(["vault",p.id,{"action":"review","source":file}]),
        json!(["bundle", inputs, null]),
    ] {
        let mut reviewed = Value::Null;
        let receipt = job(&host, &p, args, false, |_, q| {
            assert_eq!(q["install"]["suggestedName"], true);
            assert_eq!(q["install"]["replaces"], false);
            reviewed = q["install"]["name"].clone();
            Ok(Some(0))
        })?;
        assert_eq!(receipt["name"], reviewed);
        let name = strval(&reviewed)?;
        assert!(names.insert(name.to_lowercase()));
        assert!(p.mods.join(name).is_dir());
    }
    assert_eq!(fields(&catalog(&host, &p)?, "installed")?.len(), 4);
    assert!(file.is_file());
    Ok(())
}
