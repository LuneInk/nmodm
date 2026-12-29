use nmodm_vault::dispatch;
use serde_json::json;
use std::{fs, path::Path};
use tempfile::tempdir;

#[cfg(windows)]
#[test]
fn junctions_never_redirect_config_install_or_backup_writes() {
    let root = tempdir().unwrap();
    let foreign = root.path().join("foreign");
    fs::create_dir(&foreign).unwrap();
    fs::write(foreign.join("personal.json"), "{}").unwrap();
    let source = root.path().join("source.dll");
    fs::write(&source, "fixture").unwrap();
    let ws = root.path().join("Games/elden-ring");
    let installed = ws.join("Mods/Mod");
    fs::create_dir_all(&installed).unwrap();
    fs::write(installed.join("Mod.dll"), "old").unwrap();
    let link = installed.join("config");
    junction::create(&foreign, &link).unwrap();
    let request = |op: &str, name: &str| {
        dispatch(
            root.path(),
            json!({"gameId":"elden-ring","action":op,"name":name,"source":source}),
        )
    };
    assert!(request("config", "Mod/config/personal.json").is_err());
    assert!(request("inspect", "Mod").is_err());
    junction::delete(&link).unwrap();
    let backup = ws.join("mod-backups");
    junction::create(&foreign, &backup).unwrap();
    assert!(request("inspect", "Mod").is_err());
    junction::delete(&backup).unwrap();
    assert_eq!(fs::read_dir(&foreign).unwrap().count(), 1);
    assert_eq!(fs::read(foreign.join("personal.json")).unwrap(), b"{}");
}

fn inspect(root: &Path, file: &Path) -> Result<serde_json::Value, String> {
    dispatch(
        root,
        json!({"gameId":"elden-ring","source":file,"action":"inspect"}),
    )
}

#[test]
fn encrypted_and_real_split_rars_are_not_imported() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("package.rar");
    for format in [rars::ArchiveVersion::Rar40, rars::ArchiveVersion::Rar50] {
        let mut multipart = rars::Builder::new(format)
            .store(true)
            .volume_size(Some(2048));
        multipart
            .add_bytes(b"parts/hero.dcx".to_vec(), vec![0x51; 8192], None, None)
            .unwrap();
        let volumes = multipart.build_volumes(None).unwrap();
        assert!(volumes.len() > 1);
        fs::write(&path, &volumes[0]).unwrap();
        assert!(inspect(dir.path(), &path).is_err());
        let mut encrypted = rars::Builder::new(format)
            .store(true)
            .password(Some(b"fixture".to_vec()));
        encrypted
            .add_bytes(b"parts/hero.dcx".to_vec(), vec![0x31; 64], None, None)
            .unwrap();
        fs::write(&path, encrypted.to_bytes().unwrap()).unwrap();
        assert!(inspect(dir.path(), &path).is_err());
    }
}

#[test]
fn sevenz_rejects_unsafe_paths_and_reparse_tags() {
    let root = tempdir().unwrap();
    let file = root.path().join("test.7z");
    for (name, attrs) in [
        ("../outside.dll", 0),
        ("nested/link.dll", 0x0400),
        ("unsafe/link.dll", 0xa0000000),
    ] {
        let mut writer =
            sevenz_rust2::ArchiveWriter::new(fs::File::create(&file).unwrap()).unwrap();
        let mut entry = sevenz_rust2::ArchiveEntry::new_file(name);
        entry.has_windows_attributes = true;
        entry.windows_attributes = attrs;
        writer
            .push_archive_entry(entry, Some(b"fixture".as_slice()))
            .unwrap();
        writer.finish().unwrap();
        let result = inspect(root.path(), &file);
        assert!(result.is_err(), "{name}: {result:?}");
    }
}

#[test]
fn rar4_and_rar5_reject_unsafe_member_paths() {
    fn varint(bytes: &[u8], cursor: &mut usize) -> usize {
        let mut value = 0;
        for shift in (0..35).step_by(7) {
            let b = bytes[*cursor];
            *cursor += 1;
            value |= ((b & 127) as usize) << shift;
            if b < 128 {
                return value;
            }
        }
        panic!("invalid fixture")
    }
    let root = tempdir().unwrap();
    let file = root.path().join("test.rar");
    for format in [rars::ArchiveVersion::Rar40, rars::ArchiveVersion::Rar50] {
        let mut writer = rars::Builder::new(format);
        let good = b"safe__escape.dll";
        writer
            .add_bytes(good.to_vec(), b"fixture".to_vec(), None, None)
            .unwrap();
        // The fixture writer rejects unsafe paths itself. Replace equal-length
        // name data in the file header and refresh the ordinary RAR block CRC.
        let mut bytes = writer.to_bytes().unwrap();
        let at = bytes.windows(good.len()).position(|s| s == good).unwrap();
        bytes[at..at + good.len()].copy_from_slice(b"../../escape.dll");
        let is_rar4 = matches!(format, rars::ArchiveVersion::Rar40);
        let mut start = if is_rar4 { 7 } else { 8 };
        let width = if is_rar4 { 2 } else { 4 };
        loop {
            let (end, packed) = if is_rar4 {
                let bytes_after = if bytes[start + 4] & 0x80 != 0 {
                    u32::from_le_bytes(bytes[start + 7..start + 11].try_into().unwrap()) as usize
                } else {
                    0
                };
                (
                    start + u16::from_le_bytes([bytes[start + 5], bytes[start + 6]]) as usize,
                    bytes_after,
                )
            } else {
                let mut cursor = start + 4;
                let n = varint(&bytes, &mut cursor);
                let end = cursor + n;
                let _kind = varint(&bytes, &mut cursor);
                let flags = varint(&bytes, &mut cursor);
                if flags & 1 != 0 {
                    varint(&bytes, &mut cursor);
                }
                let bytes_after = if flags & 2 != 0 {
                    varint(&bytes, &mut cursor)
                } else {
                    0
                };
                (end, bytes_after)
            };
            assert!(end > start && end <= bytes.len());
            if end > at {
                let crc = crc32fast::hash(&bytes[start + width..end]).to_le_bytes();
                bytes[start..start + width].copy_from_slice(&crc[..width]);
                break;
            }
            start = end + packed;
        }
        fs::write(&file, bytes).unwrap();
        let result = inspect(root.path(), &file);
        let error = result.unwrap_err();
        assert!(
            error.contains("path") && !error.contains("CRC"),
            "{format:?}: {error}"
        );
    }
}
