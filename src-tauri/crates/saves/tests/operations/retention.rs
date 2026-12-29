use super::*;

fn rotate(root: &Path, folder: &Path, keep: usize) -> Value {
    pass(
        root,
        "misc:save-backup-config",
        &[json!({"backupPath":folder,"autoBackupEnabled":true,"keepCount":keep})],
    );
    pass(root, "backup:auto", &[])
}

fn path_of(response: &Value) -> PathBuf {
    PathBuf::from(response["backupPath"].as_str().unwrap())
}

fn proof_of(path: &Path) -> PathBuf {
    path.parent().unwrap().join(".nmodm-auto-v1").join(format!(
        "{}.proof",
        path.file_name().unwrap().to_str().unwrap()
    ))
}

#[test]
fn a_missing_slot_cannot_rotate_the_last_complete_backup() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let extra = source.join("角色B.co2");
    fs::write(&extra, b"only remaining copy of B").unwrap();
    let complete = path_of(&rotate(root, &source, 1));
    let bytes = fs::read(&complete).unwrap();
    fs::remove_file(&extra).unwrap();
    let partial = rotate(root, &source, 1);
    assert_eq!(partial["pruned"], 0);
    assert!(partial["warning"].is_string());
    let next = rotate(root, &source, 1);
    assert_eq!(next["pruned"], 1);
    assert!(!path_of(&partial).exists());
    assert_eq!(fs::read(&complete).unwrap(), bytes);
    assert!(proof_of(&complete).exists());
    fs::write(&extra, b"B restored and updated").unwrap();
    let restored = rotate(root, &source, 1);
    assert_eq!(restored["pruned"], 1);
    assert!(!complete.exists());
    assert!(path_of(&next).is_file() && path_of(&restored).is_file());
}

#[test]
fn equal_leaf_names_do_not_hide_a_changed_account_path_or_extension() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let a = source.join("帐号甲");
    let b = source.join("帐号乙");
    fs::create_dir(&a).unwrap();
    fs::write(a.join("ER0000.sl2"), b"another account").unwrap();
    let first = path_of(&rotate(root, &source, 1));
    fs::rename(&a, &b).unwrap();
    let second = rotate(root, &source, 1);
    assert_eq!(second["pruned"], 0);
    fs::rename(b.join("ER0000.sl2"), b.join("ER0000.co2")).unwrap();
    let third = rotate(root, &source, 1);
    assert_eq!(third["pruned"], 0);
    assert!(first.exists() && path_of(&second).exists() && path_of(&third).exists());
}

#[test]
fn automatic_rotation_is_scoped_to_the_same_source_even_for_identical_leaf_names() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let other = root.join("second/角色槽");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("ER0000.sl2"), b"same name, different source").unwrap();
    let a1 = rotate(root, &source, 2);
    let first = path_of(&a1);
    assert!(proof_of(&first).is_file(), "{a1}");
    assert!(a1["warning"].is_null(), "{a1}");
    let a2 = path_of(&rotate(root, &source, 2));
    let b1 = rotate(root, &other, 1);
    assert_eq!(b1["pruned"], 0, "{b1}");
    assert!(b1["warning"].is_string());
    let other_backup = path_of(&b1);
    assert!(first.exists() && a2.exists() && other_backup.exists());
    let a3 = rotate(root, &source, 2);
    assert_eq!(a3["pruned"], 1, "{a3}");
    assert!(a2.exists() && path_of(&a3).exists() && other_backup.exists());
    assert!(!first.exists() && !proof_of(&first).exists());
    let b2 = rotate(root, &other, 1);
    assert_eq!(b2["pruned"], 1, "{b2}");
    assert!(!other_backup.exists() && path_of(&b2).exists());
    assert!(a2.exists() && path_of(&a3).exists());
}

#[test]
fn archived_bytes_file_identity_and_receipts_are_all_required_to_prune() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let a = path_of(&rotate(root, &source, 10));
    let b = path_of(&rotate(root, &source, 10));
    let c = path_of(&rotate(root, &source, 10));
    let d = path_of(&rotate(root, &source, 10));
    let e = path_of(&rotate(root, &source, 10));
    let f = path_of(&rotate(root, &source, 10));
    let removable = path_of(&rotate(root, &source, 10));
    // Same file ID, size and write time, but changed contents.
    let modified = a.metadata().unwrap().modified().unwrap();
    let mut bytes = fs::read(&a).unwrap();
    bytes[0] ^= 0x4f;
    fs::write(&a, &bytes).unwrap();
    File::options()
        .write(true)
        .open(&a)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(a.metadata().unwrap().modified().unwrap(), modified);
    // Same name and identical bytes, but a replacement file.
    let held = root.join("independent.zip");
    fs::rename(&b, &held).unwrap();
    fs::copy(&held, &b).unwrap();
    fs::remove_file(proof_of(&c)).unwrap();
    fs::write(proof_of(&d), b"invalid receipt").unwrap();
    fs::copy(proof_of(&removable), proof_of(&e)).unwrap();
    fs::hard_link(&f, root.join("other-link.zip")).unwrap();
    let response = rotate(root, &source, 1);
    assert_eq!(response["pruned"], 1, "{response}");
    assert!(response["warning"].is_string());
    for old in [&a, &b, &c, &d, &e, &f, &held] {
        assert!(old.is_file(), "{old:?}");
    }
    assert_eq!(fs::read(a).unwrap(), bytes);
    assert!(!removable.exists());
    assert!(path_of(&response).exists());
}

#[test]
fn replaced_source_and_copied_archive_directories_do_not_inherit_cleanup_rights() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let old = path_of(&rotate(root, &source, 1));
    let archived = root.join("original-source");
    fs::rename(&source, &archived).unwrap();
    fs::create_dir(&source).unwrap();
    fs::copy(archived.join("ER0000.sl2"), source.join("ER0000.sl2")).unwrap();
    let fresh = rotate(root, &source, 1);
    assert_eq!(fresh["pruned"], 0);
    assert!(old.exists() && path_of(&fresh).exists());
    let dir = root.join("Backup");
    let moved = root.join("held-archives");
    fs::rename(&dir, &moved).unwrap();
    fs::create_dir(&dir).unwrap();
    // Reuse the original file and proof with unchanged IDs in a new Backup folder.
    for item in fs::read_dir(&moved).unwrap() {
        let item = item.unwrap();
        fs::rename(item.path(), dir.join(item.file_name())).unwrap();
    }
    let recent = rotate(root, &source, 1);
    assert_eq!(recent["pruned"], 0);
    assert!(old.exists() && path_of(&fresh).exists());
}

#[test]
fn unavailable_receipt_storage_does_not_overwrite_or_discard_backups() {
    let (tmp, source) = fixture();
    let root = tmp.path();
    let older = path_of(&rotate(root, &source, 1));
    let receipts = root.join("Backup/.nmodm-auto-v1");
    fs::rename(&receipts, root.join("preserved-proofs")).unwrap();
    fs::write(&receipts, b"belongs to the user").unwrap();
    let outcome = rotate(root, &source, 1);
    assert_eq!(outcome["pruned"], 0);
    assert!(outcome["warning"].is_string());
    assert_eq!(fs::read(&receipts).unwrap(), b"belongs to the user");
    assert!(older.is_file() && path_of(&outcome).is_file());
}

#[test]
fn out_of_budget_and_busy_archives_are_left_for_a_future_verified_pass() {
    use std::os::windows::fs::OpenOptionsExt;
    let (tmp, source) = fixture();
    let root = tmp.path();
    let old = path_of(&rotate(root, &source, 100));
    for _ in 0..18 {
        let item = pass(root, "backup:auto", &[]);
        assert_eq!(item["pruned"], 0);
        assert!(item["warning"].is_null(), "{item}");
    }
    let first = rotate(root, &source, 1);
    assert_eq!(first["pruned"], 16, "{first}");
    assert!(first["warning"].is_string());
    assert!(old.is_file());
    let held = File::options().read(true).share_mode(0).open(&old).unwrap();
    let second = pass(root, "backup:auto", &[]);
    assert_eq!(second["pruned"], 3, "{second}");
    assert!(second["warning"].is_string());
    drop(held);
    assert!(old.is_file() && proof_of(&old).is_file());
    let third = pass(root, "backup:auto", &[]);
    assert_eq!(third["pruned"], 2, "{third}");
    assert!(third["warning"].is_null(), "{third}");
    assert!(!old.exists() && !proof_of(&old).exists());
}
