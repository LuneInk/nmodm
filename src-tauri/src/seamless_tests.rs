//! Offline integration tests. The update transport is in memory and the only
//! installation is a fresh, disposable portable directory.
use super::*;
use std::{cell::RefCell, fs, io::Cursor};
use tempfile::{TempDir, tempdir};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

fn fixture() -> Result<(TempDir, Profile)> {
    let tmp = tempdir()?;
    let root = tmp.path().join("临时应用 · 测试");
    dir(&root)?;
    let reg = games::update(&root, "select", &json!("nightreign"), &Value::Null)?;
    let p = Game::new(&root, &reg, "nightreign")?.active()?;
    Ok((tmp, p))
}

// Only the DOS/PE magic, machine and DLL flag are present. No code sections,
// optional headers or entry point. The updater never loads these files.
fn inert_dll() -> Vec<u8> {
    let mut data = vec![0; 128];
    data[..2].copy_from_slice(b"MZ");
    data[60] = 64;
    data[64..70].copy_from_slice(b"PE\0\0\x64\x86");
    data[87] = 0x20;
    data
}

fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, body) in files {
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        writer.start_file(*name, opts).unwrap();
        writer.write_all(body).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn archive() -> Vec<u8> {
    zip(&[
        ("SeamlessCoop/nrsc.dll", &inert_dll()),
        ("SeamlessCoop/nrsc_settings.ini", b"defaults"),
        ("SeamlessCoop/locale/中文.txt", b"text"),
        ("launcher.exe", b"never installed or run"),
    ])
}

fn reply(bytes: Vec<u8>) -> Reply {
    Reply {
        status: 200,
        length: Some(bytes.len() as u64),
        body: Box::new(Cursor::new(bytes)),
    }
}

fn info(data: &Value) -> Reply {
    reply(serde_json::to_vec(&json!({"success":true,"data":data})).unwrap())
}

fn unavailable(_: Option<&str>) -> Result<Reply> {
    panic!("unexpected service access")
}

fn check(u: &Updater, p: &Profile, data: &Value) -> Result<Value> {
    let result = u.dispatch(p, CHECK, &[], &|query| {
        assert!(query.is_none());
        Ok(info(data))
    })?;
    ensure!(
        result["success"] == true && result["hasUpdate"] == true,
        "{result}"
    );
    Ok(result["approval"].clone())
}

fn install(u: &Updater, p: &Profile, data: &Value, body: &[u8]) -> Result<Value> {
    let ticket = check(u, p, data)?;
    u.dispatch(p, INSTALL, &[ticket], &|version| {
        if let Some(version) = version {
            assert_eq!(version, data["version"]);
            Ok(reply(body.to_vec()))
        } else {
            Ok(info(data))
        }
    })
}

fn previous(p: &Profile) -> Result<PathBuf> {
    let folder = p.mods.join(MOD);
    atomic(&folder.join(DLL), b"previous inert file")?;
    atomic(&folder.join("version.json"), br#"{"version":"1.0.0"}"#)?;
    atomic(
        &folder.join("nrsc_settings.ini"),
        b"\xef\xbb\xbf[network]\r\npassword=test-only\r\n",
    )?;
    atomic(&folder.join("custom/sub.ini"), b"[user]\nkeep=1")?;
    Ok(folder)
}

fn unchanged(folder: &Path) -> Result<()> {
    assert_eq!(fs::read(folder.join(DLL))?, b"previous inert file");
    assert_eq!(local_version(folder)?.as_deref(), Some("1.0.0"));
    assert_eq!(fs::read(folder.join("custom/sub.ini"))?, b"[user]\nkeep=1");
    Ok(())
}

fn clean(p: &Profile) -> Result<()> {
    if p.ws.is_dir() {
        for entry in fs::read_dir(&p.ws)? {
            let name = entry?.file_name().into_string().unwrap();
            assert!(
                !name.starts_with(".seamless-") && !name.starts_with(".profile-import-"),
                "{name}"
            );
        }
    }
    Ok(())
}

#[test]
fn checks_service_and_credential_boundaries() -> Result<()> {
    assert_eq!(
        endpoint(None)?.as_str(),
        "https://zx.xc86.pp.ua/?action=latest"
    );
    assert_eq!(
        endpoint(Some("1.0.2"))?.as_str(),
        "https://zx.xc86.pp.ua/?version=1.0.2"
    );
    assert!(authorization(None).is_none());
    for invalid in ["", "  ", "line\nbreak", "line\rbreak", "a b"] {
        assert!(authorization(Some(invalid.into())).is_none());
    }
    let cache = Credential::new();
    assert!(credential(&cache).is_err());
    cache.get_or_init(|| authorization(Some(" fixture-credential ".into())));
    cache.get_or_init(|| panic!("must not reread credentials"));
    let header = credential(&cache)?;
    assert!(header.is_sensitive());
    assert_eq!(header, "Bearer fixture-credential");
    assert!(!format!("{header:?}").contains("fixture-credential"));
    Ok(())
}

#[test]
fn host_requires_captured_credentials_and_an_active_nightreign_target() -> Result<()> {
    // This test binary does not run the production startup entry point.
    // The ambient environment is intentionally never read here.
    ensure!(CREDENTIAL.get().is_none());
    let (_tmp, p) = fixture()?;
    let host = crate::host::Runtime::new(p.root.clone(), p.root.join("resources"))?;
    let status = host.handle(CHECK, &[])?;
    assert_eq!(status["success"], false);
    assert!(
        status["error"]
            .as_str()
            .unwrap()
            .contains("NMODM_SEAMLESS_TOKEN")
    );
    assert_eq!(host.handle(INSTALL, &[json!("stale")])?["success"], false);
    host.handle("games:select", &[json!("elden-ring")])?;
    assert!(host.handle(CHECK, &[]).is_err());
    assert!(host.handle(INSTALL, &[json!("invalid")]).is_err());
    assert!(!p.mods.join(MOD).exists());
    Ok(())
}

#[test]
fn a_game_tree_is_never_a_seamless_update_target() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let exe = p.root.join("nightreign.exe");
    atomic(&exe, b"inert game fixture")?;
    let mut reg = games::registry(&p.root)?;
    reg["installations"]["nightreign"]["executablePath"] = json!(exe);
    crate::storage::write(&p.root.join("games.json"), &reg)?;
    let active = Game::new(&p.root, &reg, "nightreign")?.active()?;
    let status = Updater::default().dispatch(&active, CHECK, &[], &unavailable)?;
    assert_eq!(status["success"], false);
    assert!(!p.mods.exists());
    Ok(())
}

#[test]
fn refuses_redirects_untrusted_bodies_and_broken_streams() -> Result<()> {
    let secret = b"fixture-secret-must-never-appear";
    for (code, len) in [
        (302, None),
        (403, None),
        (500, None),
        (200, Some(0)),
        (200, Some(MAX_ARCHIVE + 1)),
        (200, Some(1)),
        (200, Some(999)),
    ] {
        let mut r = reply(secret.to_vec());
        r.status = code;
        r.length = len;
        let out = transfer(r, std::io::sink(), MAX_ARCHIVE, Instant::now() + WORK).unwrap_err();
        assert!(!out.to_string().contains("fixture-secret"));
    }
    let mut r = reply(vec![0; 33]);
    r.length = None;
    assert!(transfer(r, std::io::sink(), 32, Instant::now() + WORK).is_err());
    assert!(transfer(reply(vec![0; 4]), std::io::sink(), 8, Instant::now()).is_err());
    for body in [
        json!({"success":false,"message":"fixture-secret"}),
        json!({"success":true,"data":{"version":"1.2&token=fixture-secret"}}),
        json!({"success":true,"data":{"version":"1.2","sha256":"bad"}}),
        json!({"success":true,"data":{"version":""}}),
    ] {
        let result = latest(
            &|_| Ok(reply(serde_json::to_vec(&body)?)),
            Instant::now() + WORK,
        );
        assert!(!result.err().unwrap().to_string().contains("fixture-secret"));
    }
    let oversized = latest(
        &|_| Ok(reply(vec![0; MAX_METADATA as usize + 1])),
        Instant::now() + WORK,
    );
    assert!(oversized.is_err());
    Ok(())
}

#[test]
fn install_is_explicit_bounded_and_does_not_enable_or_export_secrets() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let u = Updater::default();
    let pack = archive();
    let data = json!({"version":"1.2.3","url":"https://fixture.invalid/fixture-secret",
        "message":"fixture-secret", "sha256":format!("{:X}", Sha256::digest(&pack))});
    let calls = RefCell::new(Vec::new());
    let fetch = |query: Option<&str>| {
        calls.borrow_mut().push(query.map(str::to_owned));
        Ok(if query.is_none() {
            info(&data)
        } else {
            reply(pack.clone())
        })
    };
    let state = u.dispatch(&p, CHECK, &[], &fetch)?;
    assert_eq!(state["success"], true, "{state}");
    assert!(state["localVersion"].is_null());
    assert_eq!(state["modsPath"], json!(p.mods));
    assert!(!state.to_string().contains("fixture-secret"));
    assert!(!p.mods.exists());
    let ticket = [state["approval"].clone()];
    let done = u.dispatch(&p, INSTALL, &ticket, &fetch)?;
    assert_eq!(done["success"], true, "{done}");
    assert_eq!(done["matchedServerDigest"], true);
    assert_eq!(done["sha256"], format!("{:x}", Sha256::digest(&pack)));
    assert!(!done.to_string().contains("fixture-secret"));
    assert_eq!(calls.into_inner(), [None, None, Some("1.2.3".into())]);
    let folder = p.mods.join(MOD);
    let stored = fs::read_to_string(folder.join("version.json"))?;
    assert!(!stored.contains("fixture-secret"));
    assert_eq!(
        serde_json::from_str::<Value>(&stored)?["sha256"],
        done["sha256"]
    );
    assert_eq!(fs::read(folder.join(DLL))?, inert_dll());
    assert_eq!(fs::read(folder.join("locale/中文.txt"))?, b"text");
    assert!(!p.mods.join("launcher.exe").exists() && !folder.join("launcher.exe").exists());
    assert!(!p.state_file().exists() && !p.default_profile.exists());
    assert_eq!(
        u.dispatch(&p, INSTALL, &ticket, &unavailable)?["success"],
        false
    );
    clean(&p)?;
    Ok(())
}

#[test]
fn a_game_starting_during_transfer_or_staging_blocks_publication() -> Result<()> {
    for clean_checks in 0..=2 {
        let (_tmp, p) = fixture()?;
        let live = previous(&p)?;
        let u = Updater::default();
        for _ in 0..clean_checks {
            crate::game_process::queue_snapshot(None);
        }
        crate::game_process::queue_snapshot(Some(&p.root.join("nightreign.exe")));
        let state = install(&u, &p, &json!({"version":"1.2"}), &archive())?;
        assert_eq!(state["success"], false, "{state}");
        assert!(
            crate::storage::strval(&state["error"])?.contains("Exit the game"),
            "{state}"
        );
        unchanged(&live)?;
        clean(&p)?;
    }
    Ok(())
}

#[test]
fn exact_user_settings_survive_and_a_vault_switch_restores_the_original_install() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let u = Updater::default();
    let live = previous(&p)?;
    let old_config = fs::read(live.join("nrsc_settings.ini"))?;
    let done = install(&u, &p, &json!({"version":"1.2"}), &archive())?;
    assert_eq!(done["success"], true, "{done}");
    assert_eq!(done["matchedServerDigest"], false);
    assert_eq!(fs::read(live.join("nrsc_settings.ini"))?, old_config);
    assert_eq!(fs::read(live.join("custom/sub.ini"))?, b"[user]\nkeep=1");
    assert_eq!(local_version(&live)?.as_deref(), Some("1.2"));
    let vault = |request| nmodm_vault::dispatch(&p.root, request).map_err(anyhow::Error::msg);
    let list = vault(json!({"action":"list","gameId":"nightreign"}))?;
    assert_eq!(list["installed"][0]["version"], "1.2");
    assert_eq!(list["backups"].as_array().unwrap().len(), 1);
    vault(
        json!({"action":"switch","gameId":"nightreign","name":MOD,"revision":list["revision"],"id":list["backups"][0]["id"]}),
    )?;
    unchanged(&live)?;
    assert_eq!(fs::read(live.join("nrsc_settings.ini"))?, old_config);
    clean(&p)?;
    Ok(())
}

#[test]
fn no_downgrade_or_replay_after_refresh_expiry_or_changed_version() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let u = Updater::default();
    let live = previous(&p)?;
    for v in ["1", "1.0", "v1.0.0", "1.0.0+build", "1.0.0-beta.3", "0.9.9"] {
        let state = u.dispatch(&p, CHECK, &[], &|_| Ok(info(&json!({"version":v}))))?;
        assert_eq!(state["success"], true, "{state}");
        assert_eq!(state["hasUpdate"], false);
        assert!(state.get("approval").is_none());
    }
    for args in [
        vec![],
        vec![json!("1.2")],
        vec![json!({"approval":"fake"})],
        vec![json!("a"), json!("b")],
    ] {
        assert_eq!(
            u.dispatch(&p, INSTALL, &args, &unavailable)?["success"],
            false
        );
    }
    let data = json!({"version":"1.2.0"});
    let first = [check(&u, &p, &data)?];
    let second = [check(&u, &p, &data)?];
    assert_eq!(
        u.dispatch(&p, INSTALL, &first, &unavailable)?["success"],
        false
    );
    u.state()?.offer.as_mut().unwrap().expires = Instant::now();
    assert_eq!(
        u.dispatch(&p, INSTALL, &second, &unavailable)?["success"],
        false
    );
    let ticket = [check(&u, &p, &data)?];
    u.reset();
    assert_eq!(
        u.dispatch(&p, INSTALL, &ticket, &unavailable)?["success"],
        false
    );
    for changed in [
        json!({"version":"1.3.0"}),
        json!({"version":"1.2.0","sha256":"0".repeat(64)}),
    ] {
        let ticket = [check(&u, &p, &data)?];
        let response = u.dispatch(&p, INSTALL, &ticket, &|v| {
            assert!(v.is_none());
            Ok(info(&changed))
        })?;
        assert_eq!(response["success"], false);
        assert_eq!(
            u.dispatch(&p, INSTALL, &ticket, &unavailable)?["success"],
            false
        );
    }
    unchanged(&live)?;
    Ok(())
}

#[test]
fn approvals_are_specific_to_the_root_game_and_active_profile() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let (_other_tmp, other) = fixture()?;
    let live = previous(&p)?;
    previous(&other)?;
    let u = Updater::default();
    let data = json!({"version":"1.2.3"});
    let ticket = [check(&u, &p, &data)?];
    assert_eq!(
        u.dispatch(&other, INSTALL, &ticket, &unavailable)?["success"],
        false
    );
    let ticket = [check(&u, &p, &data)?];
    let reg = games::update(&p.root, "select", &json!("elden-ring"), &Value::Null)?;
    let wrong = Game::new(&p.root, &reg, "elden-ring")?.active()?;
    assert_eq!(
        u.dispatch(&wrong, CHECK, &[], &unavailable)?["success"],
        false
    );
    assert_eq!(
        u.dispatch(&p, INSTALL, &ticket, &unavailable)?["success"],
        false
    );
    games::update(&p.root, "select", &json!("nightreign"), &Value::Null)?;
    let ticket = [check(&u, &p, &data)?];
    let id = Uuid::new_v4().to_string();
    let profile_dir = p.ws.join("profile-mods").join(Uuid::new_v4().to_string());
    dir(&profile_dir)?;
    let mut index = json!({"version":1,"activeId":id,"gameId":"nightreign",
        "profiles":[{"id":id,"name":"夜君专用","modsPath":profile_dir}]});
    crate::storage::write(&p.index_file(), &index)?;
    let managed = p.game.active()?;
    atomic(
        &managed.path,
        b"profileVersion = 'v1'\npackages = []\nnatives = []\n",
    )?;
    assert_eq!(
        u.dispatch(&managed, INSTALL, &ticket, &unavailable)?["success"],
        false
    );
    let done = install(&u, &managed, &data, &archive())?;
    assert_eq!(done["success"], true, "{done}");
    assert_eq!(fs::read(profile_dir.join(MOD).join(DLL))?, inert_dll());
    for invalid in [
        json!("relative"),
        json!(p.root.join("Mods/../escape")),
        json!(p.ws.join("profiles")),
    ] {
        index["profiles"][0]["modsPath"] = invalid;
        crate::storage::write(&p.index_file(), &index)?;
        assert_eq!(
            u.dispatch(&managed, CHECK, &[], &unavailable)?["success"],
            false
        );
    }
    unchanged(&live)?;
    Ok(())
}

#[test]
fn same_length_edit_rebinding_or_reload_during_download_aborts_before_commit() -> Result<()> {
    for event in ["ini", "binary", "profile", "reload"] {
        let (_tmp, p) = fixture()?;
        let u = Updater::default();
        let live = previous(&p)?;
        let data = json!({"version":"1.1.0"});
        let ticket = [check(&u, &p, &data)?];
        let result = u.dispatch(&p, INSTALL, &ticket, &|v| {
            if v.is_none() { return Ok(info(&data)); }
            match event {
                "ini" => atomic(&live.join("nrsc_settings.ini"), b"[manual]\nsetting=1")?,
                "binary" => atomic(&live.join(DLL), b"Previous inert file")?,
                "profile" => {
                    let id = Uuid::new_v4().to_string();
                    let index = json!({"version":1,"activeId":id,"gameId":"nightreign","profiles":[{"id":id,"name":"another"}]});
                    crate::storage::write(&p.index_file(), &index)?;
                }
                _ => u.reset(),
            }
            Ok(reply(archive()))
        })?;
        assert_eq!(result["success"], false, "{event}: {result}");
        if event == "binary" {
            assert_eq!(fs::read(live.join(DLL))?, b"Previous inert file");
        } else {
            unchanged(&live)?;
        }
        if event == "ini" {
            assert_eq!(
                fs::read(live.join("nrsc_settings.ini"))?,
                b"[manual]\nsetting=1"
            );
        }
        clean(&p)?;
    }
    Ok(())
}

#[test]
fn invalid_archives_mismatched_payloads_and_checksums_keep_the_original() -> Result<()> {
    let (_tmp, p) = fixture()?;
    let u = Updater::default();
    let live = previous(&p)?;
    let data = json!({"version":"1.2.3"});
    let dll = ("SeamlessCoop/nrsc.dll", inert_dll());
    let good = (dll.0, dll.1.as_slice());
    let mut cases = vec![
        b"broken".to_vec(),
        zip(&[("unrelated/nrsc.dll", &dll.1)]),
        zip(&[(dll.0, b"not a PE file")]),
        zip(&[good, ("SeamlessCoop/version.json", br#"{"version":"2.0"}"#)]),
        zip(&[good, ("SeamlessCoop/nested/another.dll", b"extra")]),
        zip(&[good, ("SeamlessCoop/start.cmd", b"inert")]),
        zip(&[good, ("SeamlessCoop/NRSC.DLL", b"alias")]),
    ];
    let mut symlink = ZipWriter::new(Cursor::new(Vec::new()));
    symlink.add_symlink(dll.0, "../inert", SimpleFileOptions::default())?;
    cases.push(symlink.finish()?.into_inner());
    for name in [
        "../escape",
        "C:/escape",
        "SeamlessCoop/aux.ini",
        "SeamlessCoop/file:ads",
    ] {
        let placeholder = "x".repeat(name.len());
        let mut pack = zip(&[good, (&placeholder, b"dummy")]);
        for i in 0..=pack.len() - placeholder.len() {
            let part = &mut pack[i..i + placeholder.len()];
            if part == placeholder.as_bytes() {
                part.copy_from_slice(name.as_bytes());
            }
        }
        cases.push(pack);
    }
    for test in ["encrypted", "split", "ratio", "crc"] {
        let mut pack = zip(&[good]);
        let central = pack.windows(4).position(|s| s == b"PK\x01\x02").unwrap();
        let end = pack.len() - 22;
        match test {
            "encrypted" => {
                pack[6] |= 1;
                pack[central + 8] |= 1;
            }
            "split" => pack[end + 4] = 1,
            "ratio" => {
                let huge = (MAX_OUTPUT as u32 + 1).to_le_bytes();
                pack[22..26].copy_from_slice(&huge);
                pack[central + 24..central + 28].copy_from_slice(&huge);
            }
            _ => {
                pack[14] ^= 1;
                pack[central + 16] ^= 1;
            }
        }
        cases.push(pack);
    }
    for (idx, body) in cases.into_iter().enumerate() {
        let status = install(&u, &p, &data, &body)?;
        assert_eq!(status["success"], false, "case {idx} {status}");
        unchanged(&live)?;
        clean(&p)?;
    }
    let wrong_digest = json!({"version":"1.2.3","sha256":"0".repeat(64)});
    assert_eq!(
        install(&u, &p, &wrong_digest, &archive())?["success"],
        false
    );
    unchanged(&live)?;
    clean(&p)?;
    Ok(())
}

#[cfg(windows)]
#[test]
fn locked_installation_rolls_back_and_a_new_approval_can_retry() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    let (_tmp, p) = fixture()?;
    let u = Updater::default();
    let live = previous(&p)?;
    let data = json!({"version":"1.2.3"});
    let pin = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS for a directory
        .open(&live)?;
    let first = install(&u, &p, &data, &archive())?;
    assert_eq!(first["success"], false, "{first}");
    drop(pin);
    unchanged(&live)?;
    assert!(!p.ws.join("mod-vault/pending.json").exists());
    clean(&p)?;
    let second = install(&u, &p, &data, &archive())?;
    assert_eq!(second["success"], true, "{second}");
    assert_eq!(fs::read(live.join(DLL))?, inert_dll());
    Ok(())
}
