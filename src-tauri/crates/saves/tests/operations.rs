#[cfg(not(windows))]
use nmodm_saves::dispatch;
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Cursor, Write},
    path::{Path, PathBuf},
};
use tempfile::{tempdir, TempDir};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[path = "operations/settings.rs"]
mod settings;

#[cfg(windows)]
#[path = "operations/retention.rs"]
mod retention;

#[cfg(windows)]
#[path = "operations/review.rs"]
mod review;

// Drive the same selection -> review -> confirm sequence as the Windows UI.
// Tests for stale or absent approvals call the real dispatcher directly.
#[cfg(windows)]
fn dispatch(
    root: &Path,
    channel: &str,
    args: &[Value],
    progress: &mut dyn FnMut(u64, &str),
) -> Result<Value, String> {
    if !matches!(channel, "misc:delete-backup" | "misc:restore-backup") {
        return nmodm_saves::dispatch(root, channel, args, progress);
    }
    let catalog = nmodm_saves::dispatch(root, "misc:list-backups", &[], &mut |_, _| {})?;
    let row = catalog["entries"].as_array().and_then(|entries| {
        entries.iter().find(|row| {
            row["name"].as_str().unwrap().to_lowercase()
                == args[0].as_str().unwrap_or("").to_lowercase()
        })
    });
    let review = [
        args[0].clone(),
        row.map(|r| r["revision"].clone()).unwrap_or_default(),
        args.get(1).cloned().unwrap_or_default(),
    ];
    let result = nmodm_saves::dispatch(root, "misc:review-backup", &review, &mut |_, _| {})?;
    if result["success"] != true {
        return Ok(result);
    }
    let mut checked = args.to_vec();
    checked.push(result["data"].clone());
    nmodm_saves::dispatch(root, channel, &checked, progress)
}

fn invoke(root: &Path, channel: &str, args: &[Value]) -> Value {
    dispatch(root, channel, args, &mut |_, _| {}).unwrap()
}
fn pass(root: &Path, channel: &str, args: &[Value]) -> Value {
    let value = invoke(root, channel, args);
    assert_eq!(value["success"], true, "{channel}: {value}");
    value
}
fn fail(root: &Path, channel: &str, args: &[Value]) -> Value {
    let value = invoke(root, channel, args);
    assert_eq!(value["success"], false, "{channel}: {value}");
    assert!(value["error"].as_str().is_some_and(|msg| !msg.is_empty()));
    value
}
fn fixture() -> (TempDir, PathBuf) {
    let tmp = tempdir().unwrap();
    let folder = tmp.path().join("game").join("角色槽");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("ER0000.sl2"), b"test save").unwrap();
    (tmp, folder)
}
fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for &(key, value) in entries {
        writer.start_file(key, stored).unwrap();
        writer.write_all(value).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn roundtrip_including_utf8_wrapper_and_unmodified_previous_saves() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    fs::create_dir(source.join("sub")).unwrap();
    fs::write(source.join("sub/二.co2"), b"second").unwrap();
    let mut events = Vec::new();
    let args = [json!({"sourcePath":source,"backupName":"保存.zip"})];
    let first = dispatch(root, "backup:run", &args, &mut |n, _| events.push(n)).unwrap();
    assert_eq!(first["success"], true, "{first}");
    assert_eq!(events, [10, 30, 70, 100]);
    assert_eq!(first["files"], 2);
    let path = root.join("Backup/保存.zip");
    let bytes = fs::read(&path).unwrap();
    fs::write(source.join("ER0000.sl2"), b"later").unwrap();
    fail(root, "backup:run", &args);
    assert_eq!(fs::read(path).unwrap(), bytes);
    let args = [json!("保存.zip"), json!(source)];
    let recovered = pass(root, "misc:restore-backup", &args);
    let original = Path::new(recovered["recoveryPath"].as_str().unwrap());
    assert_eq!(fs::read(original.join("ER0000.sl2")).unwrap(), b"later");
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
    assert_eq!(fs::read(source.join("sub/二.co2")).unwrap(), b"second");
    let again = pass(root, "misc:restore-backup", &args);
    assert_ne!(again["recoveryPath"], recovered["recoveryPath"]);
    assert_eq!(fs::read(original.join("ER0000.sl2")).unwrap(), b"later");
    assert!(!source.join("角色槽").exists());
}

#[cfg(windows)]
#[test]
fn picker_paths_with_spaces_unicode_and_long_names_roundtrip_without_truncation() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let target = root
        .join("游戏存档 [2] + # 🎮")
        .join("slot-".repeat(20))
        .join("保存".repeat(119));
    fs::create_dir_all(&target).unwrap();
    let saved = target.join("ER0000.sl2");
    fs::write(&saved, b"archived").unwrap();
    let settings = json!({"backupPath":target,"autoBackupEnabled":true,"keepCount":3});
    pass(
        root,
        "misc:save-backup-config",
        std::slice::from_ref(&settings),
    );
    assert_eq!(
        pass(root, "misc:load-backup-config", &[])["config"],
        settings
    );
    pass(root, "backup:auto", &[]);
    let name = pass(root, "misc:list-backups", &[])["backups"][0].clone();
    fs::write(&saved, b"current").unwrap();
    let result = pass(root, "misc:restore-backup", &[name, json!(target)]);
    let recovery = Path::new(result["recoveryPath"].as_str().unwrap());
    assert_eq!(recovery.parent(), target.parent());
    assert_eq!(fs::read(recovery.join("ER0000.sl2")).unwrap(), b"current");
    assert_eq!(fs::read(saved).unwrap(), b"archived");
    let clear = json!({"backupPath":"","autoBackupEnabled":false,"keepCount":3});
    pass(root, "misc:save-backup-config", &[clear]);
    assert_eq!(pass(root, "backup:auto", &[])["skipped"], true);
}

#[cfg(windows)]
#[test]
fn locked_files_abort_before_publication_and_unlock_allows_retry() {
    use std::os::windows::fs::OpenOptionsExt;
    let (tmp, source) = fixture();
    let root = tmp.path();
    let path = source.join("ER0000.sl2");
    let archive = root.join("Backup/locked.zip");
    let lock = |file: &Path| {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(file)
            .unwrap()
    };
    let args = [json!({"sourcePath":source,"backupName":"locked.zip"})];
    let held = lock(&path);
    fail(root, "backup:run", &args);
    assert!(!archive.exists());
    assert_eq!(fs::read_dir(root.join("Backup")).unwrap().count(), 0);
    drop(held);
    pass(root, "backup:run", &args);
    fs::write(&path, b"later").unwrap();
    let held = lock(&archive);
    let restore = [json!("locked.zip"), json!(source)];
    fail(root, "misc:restore-backup", &restore);
    fail(root, "misc:delete-backup", &[json!("locked.zip")]);
    assert_eq!(fs::read(&path).unwrap(), b"later");
    drop(held);
    let held = lock(&path);
    fail(root, "misc:restore-backup", &restore);
    drop(held);
    assert_eq!(fs::read(&path).unwrap(), b"later");
    pass(root, "misc:restore-backup", &restore);
    assert_eq!(fs::read(&path).unwrap(), b"test save");
}

#[test]
fn concurrent_destination_creation_aborts_without_overwriting_or_leaving_staging() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let args = [json!({"sourcePath":source,"backupName":"race.zip"})];
    let archive = root.join("Backup/race.zip");
    let failed = dispatch(root, "backup:run", &args, &mut |n, _| {
        if n == 70 {
            fs::write(&archive, b"other backup").unwrap();
        }
    })
    .unwrap();
    assert_eq!(failed["success"], false);
    assert_eq!(fs::read(&archive).unwrap(), b"other backup");
    assert_eq!(fs::read_dir(root.join("Backup")).unwrap().count(), 1);
    pass(root, "misc:delete-backup", &[json!("race.zip")]);
    pass(root, "backup:run", &args);
    // Same folder name, separate parent. The race must reach the final check.
    let target = root.join("other/角色槽");
    let mut stages = Vec::new();
    let failed = dispatch(
        root,
        "misc:restore-backup",
        &[json!("race.zip"), json!(target)],
        &mut |n, _| {
            stages.push(n);
            if n == 80 {
                fs::create_dir(&target).unwrap();
                fs::write(target.join("ER0000.sl2"), b"other save").unwrap();
            }
        },
    )
    .unwrap();
    assert_eq!(failed["success"], false);
    assert_eq!(stages, [10, 30, 80]);
    assert_eq!(fs::read(target.join("ER0000.sl2")).unwrap(), b"other save");
    assert_eq!(fs::read_dir(root.join("other")).unwrap().count(), 1);
}

#[test]
fn foreign_wrapper_cannot_replace_a_live_folder_or_succeed_under_a_wrong_empty_root() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    pass(
        root,
        "backup:run",
        &[json!({"sourcePath":source,"backupName":"full.zip"})],
    );
    let target = root.join("other/新槽");
    fs::create_dir_all(&target).unwrap();
    let slot = target.join("ER0000.sl2");
    fs::write(&slot, b"live save").unwrap();
    let args = [json!("full.zip"), json!(target)];
    for condition in ["existing", "empty", "absent"] {
        if condition == "empty" {
            fs::remove_file(&slot).unwrap()
        }
        if condition == "absent" {
            fs::remove_dir(&target).unwrap()
        }
        let failure = fail(root, "misc:restore-backup", &args);
        assert!(
            failure["error"].as_str().unwrap().contains("目录层级"),
            "{failure}"
        );
        assert!(!target.join("角色槽/ER0000.sl2").exists());
        assert!(!target.with_file_name("新槽_backup_before_restore").exists());
        match condition {
            "existing" => assert_eq!(fs::read(&slot).unwrap(), b"live save"),
            "empty" => assert_eq!(fs::read_dir(&target).unwrap().count(), 0),
            _ => assert!(!target.exists()),
        }
    }
    let isolated = root.join("other/角色槽");
    fs::create_dir(&isolated).unwrap();
    pass(
        root,
        "misc:restore-backup",
        &[json!("full.zip"), json!(isolated)],
    );
    assert_eq!(fs::read(isolated.join("ER0000.sl2")).unwrap(), b"test save");
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
}

#[test]
fn every_existing_slot_must_survive_at_the_same_relative_name_and_type() {
    let (tmp, target) = fixture();
    let root = tmp.path();
    fs::create_dir_all(target.join("nested")).unwrap();
    fs::write(target.join("nested/hero.co2"), b"second").unwrap();
    let archive = root.join("Backup/layout.zip");
    fs::create_dir(archive.parent().unwrap()).unwrap();
    let args = [json!("layout.zip"), json!(target)];
    for wrong in [
        "foreign/ER0000.sl2",
        "ER0000.sl2.bak",
        "replacement.sl2",
        "ER0000.co2",
        "ER0000.txt",
        "ER0000.sl2/other.sl2",
    ] {
        fs::write(
            &archive,
            zip(&[(wrong, b"different"), ("nested/hero.co2", b"other")]),
        )
        .unwrap();
        fail(root, "misc:restore-backup", &args);
        assert_eq!(fs::read(target.join("ER0000.sl2")).unwrap(), b"test save");
        assert_eq!(fs::read(target.join("nested/hero.co2")).unwrap(), b"second");
    }
    for bad in [
        zip(&[("ER0000.sl2", b"missing nested")]),
        zip(&[("ER0000.sl2", b""), ("nested/hero.co2", b"other")]),
        zip(&[("ER0000.sl2", b"first"), ("another/hero.co2", b"other")]),
    ] {
        fs::write(&archive, bad).unwrap();
        fail(root, "misc:restore-backup", &args);
        assert!(!target
            .with_file_name("角色槽_backup_before_restore")
            .exists());
    }
    fs::write(
        &archive,
        zip(&[("ER0000.sl2", b"first"), ("nested/hero.co2", b"recovered")]),
    )
    .unwrap();
    let result = pass(root, "misc:restore-backup", &args);
    let previous = Path::new(result["recoveryPath"].as_str().unwrap());
    assert_eq!(
        fs::read(previous.join("nested/hero.co2")).unwrap(),
        b"second"
    );
    assert_eq!(
        fs::read(target.join("nested/hero.co2")).unwrap(),
        b"recovered"
    );
}

#[test]
fn automatic_retention_never_rotates_in_companions_metadata_or_empty_slots() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    pass(
        root,
        "misc:save-backup-config",
        &[json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":1})],
    );
    let first = pass(root, "backup:auto", &[]);
    let old = Path::new(first["backupPath"].as_str().unwrap());
    let expected = fs::read(old).unwrap();
    let slot = source.join("ER0000.sl2");
    fs::remove_file(&slot).unwrap();
    fs::write(source.join("ER0000.txt"), b"notes").unwrap();
    fs::write(source.join("ER0000.sl2.bak"), b"companion").unwrap();
    for stage in 0..3 {
        if stage == 1 {
            fs::write(&slot, b"").unwrap();
        }
        if stage == 2 {
            fs::write(source.join("other.co2"), b"partial").unwrap();
        }
        fail(root, "backup:auto", &[]);
        assert_eq!(fs::read(old).unwrap(), expected);
        assert_eq!(
            pass(root, "misc:list-backups", &[])["backups"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    let manual = pass(
        root,
        "backup:run",
        &[json!({"sourcePath":source,"backupName":"partial.zip"})],
    );
    assert!(manual["warning"].is_string());
    let empty = root.join("clean/角色槽");
    fail(
        root,
        "misc:restore-backup",
        &[json!("partial.zip"), json!(empty)],
    );
    assert!(!empty.exists());
}

#[test]
fn staged_layout_is_rechecked_after_the_final_progress_callback() {
    let (tmp, target) = fixture();
    let root = tmp.path();
    pass(
        root,
        "backup:run",
        &[json!({"sourcePath":target,"backupName":"slot.zip"})],
    );
    fs::write(target.join("ER0000.sl2"), b"later").unwrap();
    let result = dispatch(
        root,
        "misc:restore-backup",
        &[json!("slot.zip"), json!(target)],
        &mut |percent, _| {
            if percent == 80 {
                let stage = fs::read_dir(target.parent().unwrap())
                    .unwrap()
                    .filter_map(Result::ok)
                    .find(|item| {
                        item.file_name()
                            .to_string_lossy()
                            .starts_with(".nmodm-restore-")
                    })
                    .unwrap();
                fs::remove_file(stage.path().join("saves/ER0000.sl2")).unwrap();
            }
        },
    )
    .unwrap();
    assert_eq!(result["success"], false);
    assert_eq!(fs::read(target.join("ER0000.sl2")).unwrap(), b"later");
    assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn single_file_backup_and_collision_safe_default_names() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let args = [json!({"sourcePath":source.join("ER0000.sl2"),"steamId":"123"})];
    let first = pass(root, "backup:run", &args);
    let second = pass(root, "backup:run", &args);
    assert_ne!(first["backupPath"], second["backupPath"]);
    let name = Path::new(first["backupPath"].as_str().unwrap())
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    assert!(name.starts_with("123-backup-"));
    let target = root.join("other/saves");
    let restored = pass(root, "misc:restore-backup", &[json!(name), json!(target)]);
    assert!(restored["recoveryPath"].is_null());
    assert_eq!(fs::read(target.join("ER0000.sl2")).unwrap(), b"test save");
}

#[test]
fn legacy_archives_merge_without_aliases_and_modern_wins() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let old = root.join("CDBAK");
    let new = root.join("Backup");
    fs::create_dir(&old).unwrap();
    fs::create_dir(&new).unwrap();
    fs::create_dir(new.join("fake.zip")).unwrap();
    fs::write(old.join("saved.zip"), zip(&[("slot.sl2", b"older")])).unwrap();
    fs::write(old.join("legacy.zip"), b"untouched").unwrap();
    fs::write(new.join("Saved.ZIP"), zip(&[("slot.sl2", b"newer")])).unwrap();
    assert_eq!(
        pass(root, "misc:list-backups", &[])["backups"],
        json!(["Saved.ZIP", "legacy.zip"])
    );
    let target = root.join("restore");
    pass(
        root,
        "misc:restore-backup",
        &[json!("saved.zip"), json!(target)],
    );
    assert_eq!(fs::read(target.join("slot.sl2")).unwrap(), b"newer");
    pass(root, "misc:delete-backup", &[json!("SAVED.ZIP")]);
    assert!(old.join("saved.zip").is_file());
    assert!(!new.join("Saved.ZIP").exists());
    pass(
        root,
        "misc:restore-backup",
        &[json!("saved.zip"), json!(target)],
    );
    assert_eq!(fs::read(target.join("slot.sl2")).unwrap(), b"older");
    fail(root, "misc:delete-backup", &[json!("fake.zip")]);
    assert!(new.join("fake.zip").is_dir());
}

#[test]
fn legacy_backup_disabled_without_a_folder_remains_read_only_and_skippable() {
    let (tmp, _) = fixture();
    let root = tmp.path();
    let dir = root.join("CDBAK");
    fs::create_dir(&dir).unwrap();
    let mirror = dir.join("backup_config.json");
    let old = br#"{"auto_backup_enabled":false,"keep_count":10}"#;
    fs::write(&mirror, old).unwrap();
    let settings = pass(root, "misc:load-backup-config", &[]);
    assert_eq!(
        settings["config"],
        json!({"backupPath":"","autoBackupEnabled":false,"keepCount":10})
    );
    assert_eq!(pass(root, "backup:auto", &[])["skipped"], true);
    assert_eq!(fs::read(&mirror).unwrap(), old);
    assert!(!root.join("backup-config.json").exists());
    for invalid in [
        json!({}),
        json!({"auto_backup_enabled":true}),
        json!({"backup_path":3,"auto_backup_enabled":false}),
    ] {
        fs::write(&mirror, invalid.to_string()).unwrap();
        fail(root, "misc:load-backup-config", &[]);
        fail(root, "backup:auto", &[]);
    }
    assert!(!root.join("Backup").exists());
}

#[test]
fn settings_precedence_normalization_mirroring_and_invalid_data() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let legacy = root.join("CDBAK/backup_config.json");
    let current = root.join("backup-config.json");
    assert_eq!(
        pass(root, "misc:load-backup-config", &[])["config"],
        json!({"backupPath":"","autoBackupEnabled":false,"keepCount":5})
    );
    assert!(pass(root, "backup:auto", &[])["skipped"].as_bool().unwrap());
    assert!(!root.join("Backup").exists());
    fs::create_dir(root.join("CDBAK")).unwrap();
    fs::write(
        &legacy,
        json!({"backup_path":source,"auto_backup_enabled":true,"keep_count":"7"}).to_string(),
    )
    .unwrap();
    assert_eq!(
        pass(root, "misc:load-backup-config", &[])["config"]["keepCount"],
        7
    );
    pass(
        root,
        "misc:save-backup-config",
        &[json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":115.2})],
    );
    let mirror: Value = serde_json::from_slice(&fs::read(&legacy).unwrap()).unwrap();
    assert_eq!(
        mirror,
        json!({"backup_path":source,"auto_backup_enabled":true,"keep_count":100})
    );
    fs::write(&legacy, b"broken").unwrap();
    assert_eq!(
        pass(root, "misc:load-backup-config", &[])["config"]["keepCount"],
        100
    );
    fs::write(&current, b"{").unwrap();
    fail(root, "misc:load-backup-config", &[]);
    fail(root, "backup:auto", &[]);
    assert_eq!(fs::read(&current).unwrap(), b"{");
    assert_eq!(fs::read(&legacy).unwrap(), b"broken");
    for invalid in [
        json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":"5"}),
        json!({"backupPath":"","autoBackupEnabled":true,"keepCount":5}),
        json!({"backupPath":source,"autoBackupEnabled":"true","keepCount":1}),
        json!({"backupPath":root.join("Backup"),"autoBackupEnabled":true,"keepCount":5}),
    ] {
        fail(root, "misc:save-backup-config", &[invalid]);
    }
}

#[test]
fn automatic_retention_preserves_manual_legacy_and_newer_backups() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    pass(
        root,
        "misc:save-backup-config",
        &[json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":2})],
    );
    let dir = root.join("Backup");
    fs::create_dir(&dir).unwrap();
    let oldest = "auto-1999-03-04T11-12-13-001Z.zip";
    let prior = "auto-1999-03-04T11-12-13-002Z.zip";
    let other = [
        "manual.zip",
        "auto-personal.zip",
        "auto-9999-03-04T11-12-13-002Z.zip",
    ];
    for name in [oldest, prior].iter().chain(other.iter()) {
        fs::write(dir.join(name), b"test").unwrap();
    }
    fs::write(root.join("CDBAK").join(oldest), b"legacy").unwrap();
    let response = pass(root, "backup:auto", &[]);
    assert_eq!(response["pruned"], 0);
    assert!(response["warning"].is_string(), "{response}");
    assert!(dir.join(oldest).exists());
    assert!(dir.join(prior).exists());
    assert!(root.join("CDBAK").join(oldest).exists());
    for name in other {
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"test");
    }
    fs::remove_file(source.join("ER0000.sl2")).unwrap();
    fail(root, "backup:auto", &[]);
    assert!(dir.join(prior).exists());
}

#[test]
fn source_or_target_changes_during_io_never_commit_stale_data() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let save = source.join("ER0000.sl2");
    let args = [json!({"sourcePath":source,"backupName":"snapshot.zip"})];
    let failed = dispatch(root, "backup:run", &args, &mut |progress, _| {
        if progress == 70 {
            fs::write(&save, b"changed").unwrap();
        }
    })
    .unwrap();
    assert_eq!(failed["success"], false);
    assert!(!root.join("Backup/snapshot.zip").exists());
    pass(root, "backup:run", &args);
    let failed = dispatch(
        root,
        "misc:restore-backup",
        &[json!("snapshot.zip"), json!(source)],
        &mut |progress, _| {
            if progress == 80 {
                fs::write(&save, b"changed again").unwrap();
            }
        },
    )
    .unwrap();
    assert_eq!(failed["success"], false);
    assert_eq!(fs::read(&save).unwrap(), b"changed again");
    assert!(!source
        .with_file_name("角色槽_backup_before_restore")
        .exists());
}

#[test]
fn invalid_archive_names_overlap_and_unrelated_targets_fail_closed() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    for name in [
        "../bad.zip",
        "/bad.zip",
        r"a\bad.zip",
        "bad.zip.",
        "bad.zip:ads",
        "AUX.zip",
        "COM¹.zip",
        "bad.7z",
        "auto-1999-03-04T11-12-13-001Z.zip",
    ] {
        fail(
            root,
            "backup:run",
            &[json!({"sourcePath":source,"backupName":name})],
        );
        fail(root, "misc:delete-backup", &[json!(name)]);
    }
    pass(
        root,
        "backup:run",
        &[json!({"sourcePath":source,"backupName":"ok.zip"})],
    );
    for bad in [
        PathBuf::from("relative"),
        root.to_owned(),
        root.join("Backup"),
        root.join("Backup/sub"),
        root.join("CDBAK/sub"),
        root.join("game/../target"),
    ] {
        fail(root, "backup:run", &[json!({"sourcePath":bad})]);
        fail(root, "misc:restore-backup", &[json!("ok.zip"), json!(bad)]);
    }
    let unrelated = root.join("work");
    fs::create_dir(&unrelated).unwrap();
    fs::write(unrelated.join("notes.txt"), b"keep").unwrap();
    fail(
        root,
        "misc:restore-backup",
        &[json!("ok.zip"), json!(unrelated)],
    );
    assert_eq!(fs::read(unrelated.join("notes.txt")).unwrap(), b"keep");
    fail(
        root,
        "misc:convert-save",
        &[json!(source.join("ER0000.sl2")), json!("123")],
    );
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
}

#[test]
fn traversal_duplicate_special_file_and_damaged_zip_leave_original_in_place() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let dir = root.join("Backup");
    fs::create_dir(&dir).unwrap();
    let archive = dir.join("bad.zip");
    let mut bad = Vec::new();
    for name in [
        "../outside.sl2",
        r"..\outside.sl2",
        "C:/escape.sl2",
        "a//b",
        "a/../b",
        "name:stream",
        "aux.txt",
        "evil.dll",
        "a/evil.lnk",
        "a /wrong",
    ] {
        bad.push(zip(&[(name, b"bad")]));
    }
    bad.push(zip(&[("one.sl2", b"a"), ("ONE.SL2", b"b")]));
    bad.push(zip(&[("one", b"a"), ("one/save.sl2", b"b")]));
    let mut link = ZipWriter::new(Cursor::new(Vec::new()));
    link.add_symlink("link.sl2", "outside", SimpleFileOptions::default())
        .unwrap();
    bad.push(link.finish().unwrap().into_inner());
    let valid = zip(&[("slot.sl2", b"test-valid-payload")]);
    let mut corrupt = valid.clone();
    let byte = valid
        .windows(18)
        .position(|s| s == b"test-valid-payload")
        .unwrap();
    corrupt[byte] ^= 123;
    bad.push(corrupt);
    let mut forged = valid.clone();
    let offset = valid.windows(4).position(|s| s == b"PK\x01\x02").unwrap();
    forged[offset + 24..offset + 28].copy_from_slice(&0x5000000_u32.to_le_bytes());
    bad.push(forged);
    bad.push(valid[..valid.len() - 1].to_vec());
    bad.push(b"not a ZIP".to_vec());
    for (index, bytes) in bad.into_iter().enumerate() {
        fs::write(&archive, bytes).unwrap();
        let response = invoke(
            root,
            "misc:restore-backup",
            &[json!("bad.zip"), json!(source)],
        );
        assert_eq!(response["success"], false, "fixture {index}: {response}");
        assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
        assert!(!source
            .with_file_name("角色槽_backup_before_restore")
            .exists());
        assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 1);
    }
}

#[test]
fn oversized_source_and_archive_fail_with_no_partial_writes() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let huge = root.join("huge.sl2");
    File::create(&huge)
        .unwrap()
        .set_len(64 * 1024 * 1024 + 1)
        .unwrap();
    fail(root, "backup:run", &[json!({"sourcePath":huge})]);
    assert!(!root.join("Backup").exists());
    fs::create_dir(root.join("Backup")).unwrap();
    fs::rename(&huge, root.join("Backup/huge.zip")).unwrap();
    fail(
        root,
        "misc:restore-backup",
        &[json!("huge.zip"), json!(source)],
    );
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
}
