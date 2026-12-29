//! Never enumerate the developer's processes. Each invocation consumes an
//! isolated snapshot; all other host unit tests default to an empty snapshot.
use super::*;
use serde_json::json;
use std::{cell::RefCell, collections::VecDeque, fs};

type Snapshot = Vec<(String, Option<PathBuf>)>;
thread_local! {
    static NEXT: RefCell<VecDeque<Option<Snapshot>>> = const { RefCell::new(VecDeque::new()) };
}

fn inject(rows: Option<Snapshot>) {
    NEXT.with_borrow_mut(|queue| queue.push_back(rows));
}

pub(super) fn snapshot(
    mut visit: impl FnMut(&str, &dyn Fn() -> Option<PathBuf>) -> Result<()>,
) -> Result<()> {
    let Some(rows) = NEXT.with_borrow_mut(VecDeque::pop_front) else {
        return Ok(());
    };
    for (name, path) in rows.ok_or_else(|| anyhow!(UNVERIFIED))? {
        visit(&name, &|| path.clone())?;
    }
    Ok(())
}

pub(crate) fn queue_snapshot(exe: Option<&Path>) {
    inject(Some(
        exe.into_iter()
            .map(|path| {
                (
                    path.file_name().unwrap().to_string_lossy().into_owned(),
                    Some(path.to_owned()),
                )
            })
            .collect(),
    ));
}

#[test]
fn report_lists_only_known_names_once_without_leaking_identity_or_changing_guards() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let host = crate::host::Runtime::new(root.to_owned(), root.join("resources"))?;
    let channel = "system:get-running-processes";
    let private_file = root.join("private-profile/private.exe");
    let rows = [
        "NightReign.EXE",
        "me3.exe",
        "MYme3.exe",
        "easyTier-core.exe",
        "steam.exe",
        "NIGHTREIGN.exe",
        "Me3-Launcher.exe",
        "private.exe",
        "YAFSML.exe",
        "sekiro.exe.bak",
        "C:\\steam\\me3.exe",
        "winipbroadcast.exe",
        "steamclient_loader.exe",
        "sekiro.exe",
        "eldenring.exe",
        "armoredcore6.exe",
        "darksoulsiii.exe",
    ]
    .into_iter()
    .map(|name| (name.to_owned(), Some(private_file.clone())))
    .collect();
    inject(Some(rows));
    assert!(host.handle(channel, &[json!("private.exe")]).is_err());
    let report = host.handle(channel, &[])?;
    assert_eq!(
        report,
        json!({"success":true,"processes":[
            "nightreign.exe", "me3.exe", "easytier-core.exe", "me3-launcher.exe", "yafsml.exe",
            "winipbroadcast.exe", "steamclient_loader.exe", "sekiro.exe", "eldenring.exe",
            "armoredcore6.exe", "darksoulsiii.exe"
        ]})
    );
    assert_eq!(
        host.handle(channel, &[])?,
        json!({"success":true, "processes":[]})
    );
    inject(None);
    assert!(host.handle(channel, &[]).is_err());
    // The diagnostic result is never a reusable decision to allow a restore.
    queue_snapshot(Some(&root.join("nightreign.exe")));
    assert_eq!(ensure_stopped(root).unwrap_err().to_string(), RUNNING);
    Ok(())
}

#[test]
fn title_checks_leave_unrelated_games_alone_and_block_detached_game_writes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let host = crate::host::Runtime::new(root.to_owned(), root.join("resources"))?;
    let reg = games::update(
        root,
        "select",
        &json!("nightreign"),
        &serde_json::Value::Null,
    )?;
    let game = games::Game::new(root, &reg, "nightreign")?;
    queue_snapshot(Some(&root.join("sekiro.exe")));
    ensure_title_stopped(&game)?;
    for ch in [
        "nighter:save-config",
        "nighter:reset-config",
        "mods:save-nrsc-settings",
        "network:optimize",
        "network:restore",
        "me3:run-installer",
    ] {
        queue_snapshot(Some(&root.join("nightreign.exe")));
        // The extra value also makes system actions fail validation if the guard regresses.
        let error = host.handle(ch, &[json!(null)]).unwrap_err();
        assert_eq!(error.to_string(), RUNNING, "{ch}");
    }
    Ok(())
}

fn check(root: &Path, name: &str, path: Option<&Path>) -> Result<()> {
    inject(Some(vec![(name.to_owned(), path.map(Path::to_owned))]));
    ensure_stopped(root)
}

#[test]
fn builtins_are_checked_after_handoff_and_on_each_restore() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let targets = Targets::load(root)?;
    for other in ["me3.exe", "Steam.exe", "mysekiro.exe", "nightreign.exe.bak"] {
        targets.inspect(other, || panic!("queried an unrelated image"))?;
    }
    for game in &games::GAMES {
        let name = game.exe.to_uppercase();
        assert_eq!(check(root, &name, None).unwrap_err().to_string(), RUNNING);
        ensure_stopped(root)?;
    }
    inject(None);
    assert_eq!(ensure_stopped(root).unwrap_err().to_string(), UNVERIFIED);
    Ok(())
}

#[test]
fn pinned_title_rejects_unknown_and_reused_images_without_exposing_details() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let exe = root.join("示例 路径/Nightreign.exe");
    let mut reg = games::registry(root)?;
    reg["installations"]["nightreign"]["executablePath"] = json!(exe);
    storage::write(&root.join("games.json"), &reg)?;
    let name = "NIGHTREIGN.EXE";
    let unrelated = root.join("different/Nightreign.exe");
    check(root, name, Some(&unrelated))?;
    let renamed = root.join("示例 路径/NIGHTREIGN.EXE");
    assert_eq!(
        check(root, name, Some(&renamed)).unwrap_err().to_string(),
        RUNNING
    );
    for path in [
        None,
        Some(root.join("other.exe")),
        Some(PathBuf::from("relative/nightreign.exe")),
        Some(root.join("other/../Nightreign.exe")),
    ] {
        assert_eq!(
            check(root, name, path.as_deref()).unwrap_err().to_string(),
            UNVERIFIED
        );
    }
    // A same-name image from another folder must not mask a later game row.
    inject(Some(vec![
        (name.into(), Some(unrelated)),
        (name.into(), Some(exe)),
    ]));
    assert_eq!(ensure_stopped(root).unwrap_err().to_string(), RUNNING);
    Ok(())
}

#[test]
fn steam_discovery_does_not_pin_a_stale_custom_path() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let mut reg = games::registry(root)?;
    reg["installations"]["ds3"]["executablePath"] = json!(root.join("old/darksoulsiii.exe"));
    reg["visibleGames"] = json!([reg["activeGameId"]]);
    storage::write(&root.join("games.json"), &reg)?;
    let other = root.join("steam/DarkSoulsIII.exe");
    assert_eq!(
        check(root, "DarkSoulsIII.exe", Some(&other))
            .unwrap_err()
            .to_string(),
        RUNNING
    );
    fs::create_dir_all(root.join("Games/ds3"))?;
    storage::write(&root.join("Games/ds3/launch-mode.json"), &json!("custom"))?;
    check(root, "DarkSoulsIII.exe", Some(&other))?;
    Ok(())
}

#[test]
fn custom_games_require_a_registered_location_and_keep_all_same_name_paths() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let mut reg = games::registry(root)?;
    reg["customGames"] = json!([]);
    for (n, name) in ["first", "second", "unbound"].into_iter().enumerate() {
        let id = format!("custom-{}", uuid::Uuid::new_v4());
        let exe = if n < 2 { "示例.exe" } else { "other.exe" };
        let path = (n < 2).then(|| root.join(name).join(exe));
        reg["customGames"].as_array_mut().unwrap().push(json!({
            "id": id, "name": name, "baseGame": "sekiro", "executable": exe
        }));
        reg["installations"][&id] = json!({"executablePath":path});
    }
    storage::write(&root.join("games.json"), &reg)?;
    let targets = Targets::load(root)?;
    targets.inspect("other.exe", || panic!("unregistered image queried"))?;
    let selected = Targets::load_for(root, reg["customGames"][2]["id"].as_str())?;
    assert_eq!(
        selected
            .inspect("other.exe", || panic!("unregistered image queried"))
            .unwrap_err()
            .to_string(),
        RUNNING
    );
    assert!(Targets::load_for(root, Some("gone")).is_err());
    let name = "示例.exe";
    for dir in ["first", "second"] {
        assert_eq!(
            check(root, name, Some(&root.join(dir).join(name)))
                .unwrap_err()
                .to_string(),
            RUNNING
        );
    }
    check(root, name, Some(&root.join("third").join(name)))?;
    assert_eq!(check(root, name, None).unwrap_err().to_string(), UNVERIFIED);
    Ok(())
}

#[test]
fn bad_registry_stops_restore_with_a_generic_message() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("games.json"), b"broken")?;
    assert_eq!(
        ensure_stopped(tmp.path()).unwrap_err().to_string(),
        UNVERIFIED
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn host_rechecks_after_review_and_again_before_directory_swap() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("便携");
    let source = tmp.path().join("模拟存档");
    let slot = source.join("ER0000.sl2");
    fs::create_dir(&source)?;
    fs::write(&slot, b"archived")?;
    let host = crate::host::Runtime::new(root.clone(), tmp.path().join("resources"))?;
    storage::write(
        &root.join("backup-config.json"),
        &json!({"backupPath":source,"autoBackupEnabled":false,"keepCount":5}),
    )?;
    let saved = host.handle(
        "backup:run",
        &[json!({"sourcePath":source,"backupName":"test.zip"})],
    )?;
    assert_eq!(saved["success"], true, "{saved}");
    fs::write(&slot, b"current")?;
    let catalog = host.handle("misc:list-backups", &[])?;
    let row = &catalog["entries"][0];
    let review = [row["name"].clone(), row["revision"].clone(), json!(source)];
    let running = || inject(Some(vec![("nightreign.exe".into(), None)]));
    running();
    assert_eq!(
        host.handle("misc:review-backup", &review)
            .unwrap_err()
            .to_string(),
        RUNNING
    );
    let approved = host.handle("misc:review-backup", &review)?;
    assert_eq!(approved["success"], true, "{approved}");
    let restore = [row["name"].clone(), json!(source), approved["data"].clone()];
    running();
    assert_eq!(
        host.handle("misc:restore-backup", &restore)
            .unwrap_err()
            .to_string(),
        RUNNING
    );
    // The game starts while the archive is being unpacked.
    inject(Some(Vec::new()));
    running();
    let blocked = host.handle("misc:restore-backup", &restore)?;
    assert_eq!(blocked["success"], false, "{blocked}");
    assert_eq!(blocked["error"], RUNNING);
    assert_eq!(fs::read(&slot)?, b"current");
    assert_eq!(fs::read_dir(tmp.path())?.count(), 2);
    let restored = host.handle("misc:restore-backup", &restore)?;
    assert_eq!(restored["success"], true, "{restored}");
    assert_eq!(fs::read(slot)?, b"archived");
    Ok(())
}

#[test]
fn pending_vault_journal_survives_unknown_or_busy_process_state() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let host = crate::host::Runtime::new(root.to_owned(), root.join("resources"))?;
    let reg = games::update(
        root,
        "select",
        &json!("elden-ring"),
        &serde_json::Value::Null,
    )?;
    let p = games::Game::new(root, &reg, "elden-ring")?.active()?;
    let journal = p.ws.join("mod-vault/pending.json");
    let read = || {
        host.handle(
            "games:invoke",
            &[
                json!("elden-ring"),
                json!("game:vault"),
                json!([p.id,{"action":"list"}]),
            ],
        )
    };
    // A list with no pending recovery needs no inspection at all.
    inject(None);
    read()?;
    storage::atomic(&journal, b"must not be parsed until the game is stopped")?;
    assert_eq!(read().unwrap_err().to_string(), UNVERIFIED);
    queue_snapshot(Some(&root.join("eldenring.exe")));
    assert_eq!(read().unwrap_err().to_string(), RUNNING);
    assert!(crate::library::recover_bound(&p, true, true).is_err());
    assert_eq!(
        fs::read(&journal)?,
        b"must not be parsed until the game is stopped"
    );
    assert!(read().unwrap_err().to_string().contains("journal"));
    Ok(())
}
