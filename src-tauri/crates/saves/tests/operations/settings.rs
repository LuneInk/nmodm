//! Public settings IPC, isolated from actual save folders and installed copies.
use super::*;

const READ: &str = "misc:load-backup-config";
const SAVE: &str = "misc:save-backup-config";
const REPAIR: &str = "misc:repair-backup-config";
const PRIMARY: &str = "backup-config.json";
const MIRROR: &str = "CDBAK/backup_config.json";
const RECOVERY: &str = "CDBAK/.nmodm-config-recovery";

fn defaults() -> Value {
    json!({"backupPath":"","autoBackupEnabled":false,"keepCount":5})
}
fn token(out: &Value, key: &str) -> Value {
    let s = out[key].as_str().unwrap();
    assert_eq!(s.len(), 64);
    assert!(s
        .bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    out[key].clone()
}
fn seeded() -> (TempDir, PathBuf) {
    let (tmp, source) = fixture();
    fs::create_dir(tmp.path().join("CDBAK")).unwrap();
    fs::create_dir(tmp.path().join("Backup")).unwrap();
    for name in ["Backup/manual.zip", "CDBAK/legacy.zip"] {
        fs::write(tmp.path().join(name), b"must remain unchanged").unwrap();
    }
    (tmp, source)
}
fn check_untouched(root: &Path, source: &Path) {
    assert_eq!(fs::read(source.join("ER0000.sl2")).unwrap(), b"test save");
    for name in ["Backup/manual.zip", "CDBAK/legacy.zip"] {
        assert_eq!(fs::read(root.join(name)).unwrap(), b"must remain unchanged");
    }
}

#[test]
fn versions_track_presence_and_exact_bytes_of_both_files() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let empty = token(&pass(root, READ, &[]), "version");
    assert_eq!(empty, pass(root, READ, &[])["version"]);
    assert!(!root.join("CDBAK").exists());
    let saved = pass(root, SAVE, &[defaults(), empty.clone()]);
    let current = token(&saved, "version");
    assert_ne!(current, empty);
    assert_eq!(current, pass(root, READ, &[])["version"]);
    fail(root, SAVE, &[defaults(), empty]);
    for file in [MIRROR, PRIMARY] {
        let path = root.join(file);
        let original = fs::read(&path).unwrap();
        let mut updated = original.clone();
        updated.push(b'\n');
        fs::write(&path, &updated).unwrap();
        let next = pass(root, READ, &[]);
        assert_eq!(next["config"], defaults());
        assert_ne!(next["version"], current);
        fail(root, SAVE, &[defaults(), current.clone()]);
        assert_eq!(fs::read(&path).unwrap(), updated);
        fs::write(&path, &original).unwrap();
        assert_eq!(pass(root, READ, &[])["version"], current);
    }
    for invalid in [
        Value::Null,
        json!(0),
        json!(true),
        json!(""),
        json!("0".repeat(64)),
    ] {
        fail(root, SAVE, &[defaults(), invalid]);
    }
    fail(root, SAVE, &[defaults(), current.clone(), Value::Null]);
    fail(root, REPAIR, &[current]);
    assert!(!root.join(RECOVERY).exists());
    // Original positional callers are still accepted on healthy settings.
    assert_eq!(pass(root, SAVE, &[defaults()])["config"], defaults());
}

#[test]
fn current_version_does_not_bypass_configuration_validation() {
    let (tmp, source) = seeded();
    let root = tmp.path();
    let saved = pass(root, SAVE, &[defaults()]);
    for bad in [
        json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":"5"}),
        json!({"backupPath":"","autoBackupEnabled":true,"keepCount":5}),
        json!({"backupPath":source,"autoBackupEnabled":"true","keepCount":1}),
        json!({"backupPath":root.join("Backup"),"autoBackupEnabled":true,"keepCount":5}),
        json!({"backupPath":root.join("CDBAK"),"autoBackupEnabled":true,"keepCount":5}),
    ] {
        fail(root, SAVE, &[bad, saved["version"].clone()]);
        assert_eq!(saved, pass(root, READ, &[]));
    }
    assert!(!root.join(RECOVERY).exists());
    check_untouched(root, &source);
}

#[test]
fn confirmed_reset_preserves_exact_originals_for_every_damaged_layout() {
    for (main, mirror) in [
        (Some(b"{".as_slice()), None),
        (None, Some(b"".as_slice())),
        (
            Some(b"\xef\xbb\xbf{".as_slice()),
            Some(br#"{"auto_backup_enabled":false}"#.as_slice()),
        ),
        (
            Some(b"\x80not utf8".as_slice()),
            Some(b"invalid mirror".as_slice()),
        ),
        (None, Some(br#"{"auto_backup_enabled":true}"#.as_slice())),
    ] {
        let (tmp, source) = seeded();
        let root = tmp.path();
        for (name, data) in [(PRIMARY, main), (MIRROR, mirror)] {
            if let Some(bytes) = data {
                fs::write(root.join(name), bytes).unwrap();
            }
        }
        let review = fail(root, READ, &[]);
        let approval = token(&review, "repairVersion");
        fail(root, SAVE, &[defaults()]);
        fail(root, SAVE, &[defaults(), approval.clone()]);
        fail(root, "backup:auto", &[]);
        assert!(!root.join(RECOVERY).exists());
        let repaired = pass(root, REPAIR, std::slice::from_ref(&approval));
        assert_eq!(repaired["config"], defaults());
        assert_eq!(
            token(&repaired, "version"),
            pass(root, READ, &[])["version"]
        );
        assert_eq!(pass(root, "backup:auto", &[])["skipped"], true);
        let copies = Path::new(repaired["recoveryPath"].as_str().unwrap());
        assert_eq!(copies.parent().unwrap(), root.join(RECOVERY));
        for (name, data) in [(PRIMARY, main), ("backup_config.json", mirror)] {
            let copy = copies.join(name);
            if let Some(bytes) = data {
                assert_eq!(fs::read(copy).unwrap(), bytes);
            } else {
                assert!(!copy.exists());
            }
        }
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(root.join(MIRROR)).unwrap()).unwrap(),
            json!({"backup_path":"","auto_backup_enabled":false,"keep_count":5})
        );
        fail(root, REPAIR, &[approval]);
        assert_eq!(fs::read_dir(root.join(RECOVERY)).unwrap().count(), 1);
        check_untouched(root, &source);
    }
}

#[test]
fn mirror_repair_preserves_a_healthy_primary_and_auto_backup_selection_byte_for_byte() {
    let (tmp, source) = seeded();
    let root = tmp.path();
    let mut original = b"\xef\xbb\xbf".to_vec();
    let config = json!({"backupPath":source,"autoBackupEnabled":true,"keepCount":14});
    let mut additional = config.clone();
    additional["anotherAppField"] = json!([1, 2, 3]);
    original.extend_from_slice(additional.to_string().as_bytes());
    original.extend_from_slice(b"\r\n");
    fs::write(root.join(PRIMARY), &original).unwrap();
    fs::write(root.join(MIRROR), b"damaged").unwrap();
    let review = pass(root, READ, &[]);
    assert_eq!(review["config"], config);
    assert!(review["warning"].is_string());
    let approval = token(&review, "repairVersion");
    let version = token(&review, "version");
    assert_ne!(approval, version);
    let backup = pass(root, "backup:auto", &[]);
    assert_eq!(backup["files"], 1);
    assert!(Path::new(backup["backupPath"].as_str().unwrap()).is_file());
    assert_eq!(pass(root, READ, &[]), review);
    fail(root, SAVE, &[config.clone(), version.clone()]);
    fail(root, SAVE, std::slice::from_ref(&config));
    fail(root, REPAIR, &[version]);
    let repaired = pass(root, REPAIR, &[approval]);
    let copies = Path::new(repaired["recoveryPath"].as_str().unwrap());
    assert_eq!(fs::read(copies.join(PRIMARY)).unwrap(), original);
    assert_eq!(
        fs::read(copies.join("backup_config.json")).unwrap(),
        b"damaged"
    );
    assert_eq!(fs::read(root.join(PRIMARY)).unwrap(), original);
    assert_eq!(repaired["config"], config);
    let after = pass(root, READ, &[]);
    assert_eq!(after["version"], repaired["version"]);
    assert!(after.get("warning").is_none() && after.get("repairVersion").is_none());
    let mirror: Value = serde_json::from_slice(&fs::read(root.join(MIRROR)).unwrap()).unwrap();
    assert_eq!(
        mirror,
        json!({"backup_path":source,"auto_backup_enabled":true,"keep_count":14})
    );
    check_untouched(root, &source);
}

#[test]
fn changed_inputs_or_an_invalid_confirmation_never_create_recovery_copies() {
    let (tmp, source) = seeded();
    let root = tmp.path();
    fs::write(root.join(PRIMARY), b"bad").unwrap();
    let mut approval = token(&fail(root, READ, &[]), "repairVersion");
    for args in [
        vec![],
        vec![json!(true)],
        vec![Value::Null],
        vec![approval.clone(), json!("extra")],
        vec![json!(approval.as_str().unwrap().to_ascii_uppercase())],
        vec![json!("unknown")],
    ] {
        fail(root, REPAIR, &args);
    }
    for (file, bytes) in [(MIRROR, b"".as_slice()), (PRIMARY, b"BAD".as_slice())] {
        fs::write(root.join(file), bytes).unwrap();
        let changed = fail(root, READ, &[]);
        assert_ne!(approval, changed["repairVersion"]);
        fail(root, REPAIR, std::slice::from_ref(&approval));
        assert_eq!(fs::read(root.join(file)).unwrap(), bytes);
        approval = token(&changed, "repairVersion");
    }
    fs::write(root.join(PRIMARY), defaults().to_string()).unwrap();
    fs::write(root.join(MIRROR), defaults().to_string()).unwrap();
    fail(root, REPAIR, &[approval]);
    assert!(!root.join(RECOVERY).exists());
    check_untouched(root, &source);
}

#[test]
fn inaccessible_oversized_and_hardlinked_files_never_authorize_reset() {
    for file in [PRIMARY, MIRROR] {
        let (tmp, source) = seeded();
        let root = tmp.path();
        let path = root.join(file);
        fs::write(&path, b"bad").unwrap();
        let token = token(&fail(root, READ, &[]), "repairVersion");
        fs::write(&path, vec![0; 65537]).unwrap();
        assert!(fail(root, READ, &[]).get("repairVersion").is_none());
        fail(root, REPAIR, std::slice::from_ref(&token));
        assert_eq!(fs::metadata(&path).unwrap().len(), 65537);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(fail(root, READ, &[]).get("repairVersion").is_none());
        fs::remove_dir(&path).unwrap();
        fs::hard_link(source.join("ER0000.sl2"), &path).unwrap();
        assert!(fail(root, READ, &[]).get("repairVersion").is_none());
        fail(root, REPAIR, &[token]);
        fail(root, SAVE, &[defaults()]);
        assert!(!root.join(RECOVERY).exists());
        check_untouched(root, &source);
    }
}

#[test]
fn a_blocked_recovery_path_and_repeated_damage_cannot_replace_previous_copies() {
    let (tmp, source) = seeded();
    let root = tmp.path();
    fs::write(root.join(PRIMARY), b"bad").unwrap();
    let first = token(&fail(root, READ, &[]), "repairVersion");
    fs::write(root.join(RECOVERY), b"keep").unwrap();
    assert!(fail(root, READ, &[]).get("repairVersion").is_none());
    fail(root, REPAIR, std::slice::from_ref(&first));
    assert_eq!(fs::read(root.join(PRIMARY)).unwrap(), b"bad");
    assert_eq!(fs::read(root.join(RECOVERY)).unwrap(), b"keep");
    fs::remove_file(root.join(RECOVERY)).unwrap();
    let once = pass(root, REPAIR, &[first]);
    fs::write(root.join(PRIMARY), b"later").unwrap();
    let second = token(&fail(root, READ, &[]), "repairVersion");
    let twice = pass(root, REPAIR, &[second]);
    assert_ne!(once["recoveryPath"], twice["recoveryPath"]);
    for (out, want) in [(once, b"bad".as_slice()), (twice, b"later".as_slice())] {
        let folder = Path::new(out["recoveryPath"].as_str().unwrap());
        assert_eq!(fs::read(folder.join(PRIMARY)).unwrap(), want);
    }
    check_untouched(root, &source);
}

#[cfg(windows)]
#[test]
fn locked_configuration_is_not_repairable_until_it_can_be_read_and_preserved() {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    let (tmp, source) = seeded();
    let root = tmp.path();
    let path = root.join(PRIMARY);
    fs::write(&path, b"bad").unwrap();
    let approval = token(&fail(root, READ, &[]), "repairVersion");
    let lock = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    assert!(fail(root, READ, &[]).get("repairVersion").is_none());
    fail(root, REPAIR, &[approval]);
    drop(lock);
    assert_eq!(fs::read(&path).unwrap(), b"bad");
    assert!(fail(root, READ, &[])["repairVersion"].is_string());
    assert!(!root.join(RECOVERY).exists());
    check_untouched(root, &source);
}

#[cfg(windows)]
#[test]
fn a_real_windows_replace_failure_rolls_back_the_mirror_and_keeps_the_original_copies() {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    let (tmp, source) = seeded();
    let root = tmp.path();
    fs::write(root.join(PRIMARY), b"bad primary").unwrap();
    fs::write(root.join(MIRROR), b"bad mirror").unwrap();
    let review = fail(root, READ, &[]);
    // Another app allows reading but denies replacing the primary file.
    let holder = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(root.join(PRIMARY))
        .unwrap();
    fail(root, REPAIR, &[token(&review, "repairVersion")]);
    drop(holder);
    assert_eq!(fail(root, READ, &[]), review);
    let copies = fs::read_dir(root.join(RECOVERY))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read(copies.join(PRIMARY)).unwrap(), b"bad primary");
    assert_eq!(
        fs::read(copies.join("backup_config.json")).unwrap(),
        b"bad mirror"
    );
    assert_eq!(fs::read(root.join(PRIMARY)).unwrap(), b"bad primary");
    assert_eq!(fs::read(root.join(MIRROR)).unwrap(), b"bad mirror");
    check_untouched(root, &source);
}
