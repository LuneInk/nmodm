use super::*;
use tempfile::tempdir;

fn shortcut(root: &Path, file: &str, name: &str) -> Shortcut {
    let exe = root.join(file);
    fs::write(&exe, b"fixture").unwrap();
    Shortcut::new(&exe, "elden-ring", "default", name).unwrap()
}
fn userdata(root: &Path, id: &str) -> PathBuf {
    let folder = root.join("userdata").join(id).join("config");
    fs::create_dir_all(&folder).unwrap();
    folder.join("shortcuts.vdf")
}
fn contains(bytes: &[u8], pattern: &[u8]) -> bool {
    bytes.windows(pattern.len()).any(|s| s == pattern)
}
fn unrelated() -> Vec<u8> {
    let mut bytes = HEADER.to_vec();
    field(&mut bytes, 0, "8");
    text(&mut bytes, "AppName", "原配置");
    text(&mut bytes, "Exe", "\"Other.exe\"");
    field(&mut bytes, 0, "tags");
    text(&mut bytes, "0", "My tag");
    field(&mut bytes, 1, "non-utf8");
    bytes.extend_from_slice(&[0xff, 0, 8, 8, 8, 8]);
    bytes
}

#[test]
fn binary_vdf_preserves_unknown_data_ids_and_tags() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let name = "原配置";
    let link = shortcut(root, "Nmodm 测试.exe", name);
    let original = unrelated();
    let first = update(Some(&original), &link).unwrap().unwrap();
    assert!(first.starts_with(&original[..original.len() - 2]));
    assert!(contains(&first, b"\x009\x00"));
    assert!(contains(&first, "原配置 (2)".as_bytes()));
    assert!(contains(
        &first,
        b"--game elden-ring --profile default --launch"
    ));
    let appid = crc32fast::hash(format!("\"{}\"{name} (2)", link.executable.display()).as_bytes())
        | 0x80000000;
    assert!(contains(&first, &appid.to_le_bytes()));
    assert_eq!(update(Some(&first), &link).unwrap(), None);
    let changed = shortcut(root, "New location.exe", "新配置");
    let mut first = first;
    let idx = first.len() - 4;
    let mut user_tag = vec![];
    text(&mut user_tag, "1", "自定义");
    first.splice(idx..idx, user_tag);
    let second = update(Some(&first), &changed).unwrap().unwrap();
    assert!(contains(&second, "自定义".as_bytes()));
    assert!(contains(&second, &appid.to_le_bytes()));
    assert!(contains(&second, b"New location.exe"));
    assert!(second.starts_with(&original[..original.len() - 2]));
    assert_eq!(update(Some(&second), &changed).unwrap(), None);
    for end in 0..second.len() {
        assert!(
            update(Some(&second[..end]), &changed).is_err(),
            "truncated at {end}"
        );
    }
    let mut bad = second.clone();
    bad.push(0);
    assert!(update(Some(&bad), &changed).is_err());
}
#[test]
fn multi_account_write_rolls_back_and_keeps_existing_backups() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let link = shortcut(root, "Nmodm.exe", "Test");
    let ids = ["123".to_string(), "456".to_string()];
    let first = userdata(root, &ids[0]);
    let second = userdata(root, &ids[1]);
    let original = unrelated();
    fs::write(&first, &original).unwrap();
    let batch = SteamBatch::prepare(root, &ids, &link).unwrap();
    let mut turn = 0;
    let failure = batch.save_checked(|| {
        turn += 1;
        if turn == 3 {
            bail!("Steam restarted")
        }
        Ok(())
    });
    assert!(failure.is_err());
    assert_eq!(fs::read(&first).unwrap(), original);
    assert!(!second.exists());
    let batch = SteamBatch::prepare(root, &ids, &link).unwrap();
    assert_eq!(batch.save_checked(|| Ok(())).unwrap(), 2);
    assert!(
        fs::read(&first)
            .unwrap()
            .starts_with(&original[..original.len() - 2])
    );
    assert!(contains(
        &fs::read(&second).unwrap(),
        link.args().as_bytes()
    ));
    let duplicate = SteamBatch::prepare(root, &ids, &link).unwrap();
    assert_eq!(duplicate.count(), 0);
    let backups: Vec<_> = fs::read_dir(first.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().unwrap() == "bak")
        .collect();
    assert_eq!(backups.len(), 2);
    assert!(backups.iter().all(|p| fs::read(p).unwrap() == original));
}
#[test]
fn refuses_unknown_layout_bad_accounts_and_stale_writes() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let link = shortcut(root, "Nmodm.exe", "Example");
    let first = userdata(root, "123");
    let second = userdata(root, "456");
    let ids = ["123".to_string(), "456".to_string()];
    fs::write(&second, b"unrecognized").unwrap();
    assert!(SteamBatch::prepare(root, &ids, &link).is_err());
    assert!(!first.exists());
    fs::write(&second, unrelated()).unwrap();
    let batch = SteamBatch::prepare(root, &ids, &link).unwrap();
    fs::write(&second, b"changed manually").unwrap();
    assert!(batch.save_checked(|| Ok(())).is_err());
    assert!(!first.exists());
    assert_eq!(fs::read(&second).unwrap(), b"changed manually");
    for accounts in [
        vec!["../1"],
        vec!["123", "123"],
        vec![],
        vec!["789"],
        vec![" "],
    ] {
        let accounts = accounts.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(SteamBatch::prepare(root, &accounts, &link).is_err());
    }
    for (game, id) in [
        ("elden-ring --x", "default"),
        ("elden-ring", "foo"),
        ("elden-ring", "default --launch"),
        ("custom-x", "default"),
    ] {
        assert!(Shortcut::new(&link.executable, game, id, "Example").is_err());
    }
}
