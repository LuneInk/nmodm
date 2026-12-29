use super::*;
use std::time::{Duration, UNIX_EPOCH};

fn raw(root: &Path, channel: &str, args: &[Value]) -> Value {
    nmodm_saves::dispatch(root, channel, args, &mut |_, _| {}).unwrap()
}

fn tickets(root: &Path, target: &Path) -> [Value; 2] {
    let list = pass(root, "misc:list-backups", &[]);
    let entry = &list["entries"][0];
    [json!(target), Value::Null].map(|to| {
        pass(
            root,
            "misc:review-backup",
            &[entry["name"].clone(), entry["revision"].clone(), to],
        )["data"]
            .clone()
    })
}

#[test]
fn archives_sort_by_write_time_then_by_numeric_suffix_and_keep_legacy_origin() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let recent = root.join("Backup");
    let old = root.join("CDBAK");
    fs::create_dir(&recent).unwrap();
    fs::create_dir(&old).unwrap();
    for (file, seconds) in [
        (old.join("z.zip"), 1),
        (recent.join("backup-26-12-28_10-00.zip"), 2),
        (recent.join("backup-26-12-28_10-00-002.zip"), 2),
        (recent.join("a.zip"), 3),
    ] {
        let mut out = File::create(file).unwrap();
        out.write_all(b"zip").unwrap();
        out.set_modified(UNIX_EPOCH + Duration::from_secs(1700100000 + seconds))
            .unwrap();
    }
    let list = pass(root, "misc:list-backups", &[]);
    assert_eq!(
        list["backups"],
        json!([
            "a.zip",
            "backup-26-12-28_10-00-002.zip",
            "backup-26-12-28_10-00.zip",
            "z.zip"
        ])
    );
    assert_eq!(list["entries"][0]["bytes"], 3);
    assert_eq!(list["entries"][0]["source"], "Backup");
    assert_eq!(
        list["entries"][0]["modifiedMs"],
        json!(1_700_100_003_000_u64)
    );
    assert_eq!(list["entries"][3]["source"], "CDBAK");
    assert!(!list.to_string().contains(root.to_string_lossy().as_ref()));
}

#[test]
fn replacement_during_confirmation_preserves_the_new_file_and_current_save() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let dir = root.join("Backup");
    fs::create_dir(&dir).unwrap();
    let path = dir.join("same.zip");
    let first = zip(&[("ER0000.sl2", b"old")]);
    let changed = zip(&[("ER0000.sl2", b"new")]);
    assert_eq!(first.len(), changed.len());
    fs::write(&path, &first).unwrap();
    let [restore, delete] = tickets(root, &source);
    let initial = path.metadata().unwrap().modified().unwrap();
    fs::write(&path, &changed).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(initial)
        .unwrap();
    for (op, args) in [
        ("misc:delete-backup", vec![json!("same.zip"), delete]),
        (
            "misc:restore-backup",
            vec![json!("same.zip"), json!(source), restore],
        ),
    ] {
        let result = raw(root, op, &args);
        assert_eq!(result["success"], false);
        assert!(result["error"].as_str().unwrap().contains("Backup changed"));
    }
    assert_eq!(fs::read(&path).unwrap(), changed);
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
    assert!(!source
        .with_file_name("角色槽_backup_before_restore")
        .exists());
    let [_, reviewed] = tickets(root, &source);
    assert_eq!(
        raw(root, "misc:delete-backup", &[json!("same.zip"), reviewed])["success"],
        true
    );
    assert!(!path.exists());
}

#[test]
fn restore_is_invalidated_by_a_cloud_replacement_or_content_edit() {
    for mode in ["folder", "file", "content", "at-commit", "game-restarted"] {
        let (tmp, source) = fixture();
        let root = tmp.path();
        let archive = root.join("Backup/selected.zip");
        fs::create_dir(root.join("Backup")).unwrap();
        fs::write(&archive, zip(&[("ER0000.sl2", b"from zip")])).unwrap();
        let [approval, _] = tickets(root, &source);
        let slot = source.join("ER0000.sl2");
        let original = fs::read(&slot).unwrap();
        let modified = slot.metadata().unwrap().modified().unwrap();
        let edit = || {
            fs::write(&slot, b"new bytes").unwrap();
            File::options()
                .write(true)
                .open(&slot)
                .unwrap()
                .set_modified(modified)
                .unwrap()
        };
        match mode {
            "folder" => {
                fs::rename(&source, root.join("moved")).unwrap();
                fs::create_dir(&source).unwrap();
                fs::write(&slot, &original).unwrap();
            }
            "file" => {
                fs::rename(&slot, root.join("other")).unwrap();
                fs::write(&slot, &original).unwrap();
            }
            "content" => edit(),
            _ => (),
        }
        let mut reached_guard = false;
        let result = nmodm_saves::dispatch_checked(
            root,
            "misc:restore-backup",
            &[json!("selected.zip"), json!(source), approval],
            &mut |pct, _| {
                if pct == 80 && mode == "at-commit" {
                    edit()
                }
            },
            &mut || {
                reached_guard = true;
                anyhow::bail!("simulated game restart")
            },
        )
        .unwrap();
        assert_eq!(result["success"], false, "{mode}: {result}");
        assert_eq!(reached_guard, mode == "game-restarted", "{mode}: {result}");
        let expected = if matches!(mode, "content" | "at-commit") {
            b"new bytes"
        } else {
            b"test save"
        };
        assert_eq!(fs::read(&slot).unwrap(), expected);
        assert!(!source
            .with_file_name("角色槽_backup_before_restore")
            .exists());
        assert!(archive.is_file());
    }
}

#[test]
fn missing_destination_appearing_after_review_always_needs_fresh_confirmation() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let archive = root.join("Backup/new.zip");
    fs::create_dir(root.join("Backup")).unwrap();
    fs::write(&archive, zip(&[("ER0000.sl2", b"replacement")])).unwrap();
    let folder = source.with_file_name("new save");
    let [approval, _] = tickets(root, &folder);
    fs::create_dir(&folder).unwrap();
    let result = raw(
        root,
        "misc:restore-backup",
        &[json!("new.zip"), json!(&folder), approval],
    );
    assert_eq!(result["success"], false);
    assert_eq!(fs::read_dir(folder).unwrap().count(), 0)
}

#[test]
fn a_confirmation_cannot_be_omitted_retargeted_or_changed_to_deletion() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let dir = root.join("Backup");
    fs::create_dir(&dir).unwrap();
    let file = dir.join("selected.zip");
    fs::write(&file, zip(&[("ER0000.sl2", b"old")])).unwrap();
    let [restore, delete] = tickets(root, &source);
    let name = json!("selected.zip");
    let other = root.join("other-save");
    for (op, args) in [
        ("misc:delete-backup", vec![name.clone()]),
        ("misc:restore-backup", vec![name.clone(), json!(source)]),
        ("misc:delete-backup", vec![name.clone(), restore.clone()]),
        (
            "misc:restore-backup",
            vec![name.clone(), json!(source), delete],
        ),
        ("misc:restore-backup", vec![name, json!(other), restore]),
    ] {
        assert_eq!(raw(root, op, &args)["success"], false);
    }
    assert!(file.is_file() && !other.exists());
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
}

#[test]
fn a_new_modern_file_cannot_replace_a_reviewed_legacy_file_with_the_same_name() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let legacy = root.join("CDBAK");
    let recent = root.join("Backup");
    fs::create_dir(&legacy).unwrap();
    fs::create_dir(&recent).unwrap();
    let name = "save.zip";
    fs::write(legacy.join(name), zip(&[("ER0000.sl2", b"old")])).unwrap();
    let old_row = pass(root, "misc:list-backups", &[])["entries"][0].clone();
    let [_, delete] = tickets(root, &source);
    fs::copy(legacy.join(name), recent.join(name)).unwrap();
    fail(
        root,
        "misc:review-backup",
        &[json!(name), old_row["revision"].clone(), Value::Null],
    );
    assert_eq!(
        raw(root, "misc:delete-backup", &[json!(name), delete])["success"],
        false
    );
    assert!(legacy.join(name).is_file() && recent.join(name).is_file());
}
