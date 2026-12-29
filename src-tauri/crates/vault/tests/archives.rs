use nmodm_vault::{dispatch, dispatch_with_progress};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    time::Instant,
};
use tempfile::{tempdir, TempDir};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const GAME: &str = "elden-ring";
const FILE: &str = "parts/hero.dcx";
struct Sample {
    root: TempDir,
    source: PathBuf,
}
impl Sample {
    fn new(ext: &str) -> Self {
        let root = tempdir().unwrap();
        let source = root.path().join(format!("春庭山庄.{ext}"));
        Self { root, source }
    }
    fn inspect(&self) -> Result<Value, String> {
        dispatch(
            self.root.path(),
            json!({"gameId":GAME,"action":"inspect","source":self.source}),
        )
    }
    fn request(&self) -> Value {
        let plan = self.inspect().unwrap();
        assert_eq!(plan["name"], "春庭山庄");
        json!({"gameId":GAME,"action":"install","source":self.source,"revision":plan["revision"],"variant":plan["variant"]})
    }
    fn live(&self) -> PathBuf {
        self.root.path().join("Games/elden-ring/Mods/春庭山庄")
    }
    fn install(&self) -> Value {
        dispatch(self.root.path(), self.request()).unwrap()
    }
}
fn write_zip(path: &Path, files: &[(&str, &[u8])]) {
    let mut zip = ZipWriter::new(File::create(path).unwrap());
    for (name, data) in files {
        zip.start_file(
            *name,
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap();
}
#[test]
fn a_watched_file_must_still_match_the_nexus_size_when_opened() {
    let sample = Sample::new("zip");
    write_zip(&sample.source, &[(FILE, b"unrelated")]);
    let size = fs::metadata(&sample.source).unwrap().len();
    let mut request = json!({"gameId":GAME,"action":"inspect","source":sample.source,
        "nexus":{"domain":"eldenring","id":"15","expectedBytes":size+1}});
    let error = dispatch(sample.root.path(), request.clone()).unwrap_err();
    assert!(error.contains("Nexus file size mismatch"));
    request["nexus"]["expectedBytes"] = json!(size);
    assert_eq!(dispatch(sample.root.path(), request).unwrap()["files"], 1);
    assert!(!sample.live().exists());
}

#[test]
fn mixed_release_installs_overlay_and_preserves_nested_scripts_only() {
    let sample = Sample::new("zip");
    write_zip(
        &sample.source,
        &[
            ("Pack/Start_One.bat", b"inert"),
            ("Pack/Start_Two.CMD", b"inert"),
            ("Pack/Setup.Ps1", b"inert"),
            ("Pack/version.txt", b"123"),
            ("Pack/mod/regulation.bin", b"assets"),
            ("Pack/mod/dll/Plugin.dll", b"fake"),
            ("Pack/mod/script/talk/event.cmd", b"data"),
        ],
    );
    let plan = sample.inspect().unwrap();
    assert_eq!(plan["skippedScripts"], 3);
    assert_eq!(plan["bytes"], 17);
    assert_eq!(plan["files"], 4);
    assert_eq!(plan["dlls"], json!(["春庭山庄/dll/Plugin.dll"]));
    let result = sample.install();
    assert_eq!(result["kind"], "mixed");
    for entry in ["Start_One.bat", "Start_Two.CMD", "Setup.Ps1", "mod"] {
        assert!(!sample.live().join(entry).exists());
    }
    for entry in [
        "version.txt",
        "regulation.bin",
        "dll/Plugin.dll",
        "script/talk/event.cmd",
    ] {
        assert!(sample.live().join(entry).is_file());
    }
}

#[test]
fn zip_chinese_folder_and_wrapper() {
    let sample = Sample::new("zip");
    write_zip(
        &sample.source,
        &[
            ("更新/Mods/parts/武器.dcx", b"blade"),
            ("更新/控制.dll", b"stub"),
            ("更新/.nmodm-nexus.json", b"spoof"),
        ],
    );
    let result = sample.install();
    assert_eq!(result["kind"], "mixed");
    assert_eq!(result["files"], 2);
    assert_eq!(
        fs::read(sample.live().join("parts/武器.dcx")).unwrap(),
        b"blade"
    );
    assert!(!sample.live().join(".nmodm-nexus.json").exists());
}
#[test]
fn seven_zip_compressed_and_chinese() {
    let sample = Sample::new("7z");
    let mut writer =
        sevenz_rust2::ArchiveWriter::new(File::create(&sample.source).unwrap()).unwrap();
    let body = vec![42u8; 16_384];
    writer
        .push_archive_entry(
            sevenz_rust2::ArchiveEntry::new_file("parts/武器.dcx"),
            Some(body.as_slice()),
        )
        .unwrap();
    writer.finish().unwrap();
    let result = sample.install();
    assert_eq!(result["kind"], "folder");
    assert_eq!(
        fs::read(sample.live().join("parts/武器.dcx")).unwrap(),
        body
    );
}
#[test]
fn rar4_and_rar5_real_archives() {
    for format in [rars::ArchiveVersion::Rar40, rars::ArchiveVersion::Rar50] {
        for store in [false, true] {
            let sample = Sample::new("rar");
            let mut builder = rars::Builder::new(format).store(store);
            let body = b"archive data for Nmodm".repeat(128);
            builder
                .add_bytes(FILE.as_bytes().to_vec(), body.clone(), None, None)
                .unwrap();
            fs::write(&sample.source, builder.to_bytes().unwrap()).unwrap();
            let result = sample.install();
            assert_eq!(result["kind"], "folder");
            assert_eq!(fs::read(sample.live().join(FILE)).unwrap(), body);
        }
    }
}
#[test]
fn rejects_escape_case_alias_ntfs_names_and_collisions() {
    for member in [
        "../leak.dll",
        "/absolute.dll",
        "folder/../evil.dll",
        "C:/bad.dll",
        "parts/CON.txt",
        "LPT².cfg",
        "file.dll:stream",
        "NUL .dcx",
        "trailing./x.dll",
        "VERSION.dll",
        "version.dll/x.dll",
    ] {
        let sample = Sample::new("zip");
        // Mutate equal-length names in both header copies without depending
        // on the writer's own sanitization of deliberately invalid input.
        let safe = "x".repeat(member.len());
        write_zip(&sample.source, &[("version.dll", b"safe"), (&safe, b"x")]);
        let mut bytes = fs::read(&sample.source).unwrap();
        for i in 0..=bytes.len() - safe.len() {
            if &bytes[i..i + safe.len()] == safe.as_bytes() {
                bytes[i..i + safe.len()].copy_from_slice(member.as_bytes())
            }
        }
        fs::write(&sample.source, bytes).unwrap();
        assert!(sample.inspect().is_err(), "{member}");
        assert!(!sample.live().exists());
    }
}
#[test]
fn rejects_encryption_split_bomb_and_crc_mismatch_without_publishing() {
    for case in [
        "encrypted",
        "split",
        "split-entry",
        "reparse",
        "bomb",
        "ratio",
        "crc",
        "oversized-index",
        "metadata",
    ] {
        let sample = Sample::new("zip");
        write_zip(&sample.source, &[(FILE, b"safe")]);
        let mut bytes = fs::read(&sample.source).unwrap();
        let cd = bytes.windows(4).position(|s| s == b"PK\x01\x02").unwrap();
        let end = bytes.len() - 22;
        match case {
            "encrypted" => {
                bytes[6] |= 1;
                bytes[cd + 8] |= 1;
            }
            "split" => bytes[end + 4] = 1,
            "split-entry" => bytes[cd + 34] = 1,
            "reparse" => bytes[cd + 39] |= 4,
            "ratio" => {
                let huge = 512u32 * 1024 * 1024;
                bytes[22..26].copy_from_slice(&huge.to_le_bytes());
                bytes[cd + 24..cd + 28].copy_from_slice(&huge.to_le_bytes());
            }
            "metadata" => bytes[cd + 30..cd + 32].copy_from_slice(&u16::MAX.to_le_bytes()),
            "bomb" => {
                bytes[22..26].copy_from_slice(&u32::MAX.to_le_bytes());
                bytes[cd + 24..cd + 28].copy_from_slice(&u32::MAX.to_le_bytes());
            }
            "crc" => {
                bytes[14] ^= 1;
                bytes[cd + 16] ^= 1;
            }
            _ => bytes[end + 12..end + 16].copy_from_slice(&u32::MAX.to_le_bytes()),
        }
        fs::write(&sample.source, bytes).unwrap();
        if case == "crc" {
            let request = sample.request();
            let error = dispatch(sample.root.path(), request).unwrap_err();
            assert!(
                error.to_lowercase().contains("checksum") || error.to_lowercase().contains("crc"),
                "{error}"
            );
        } else {
            let error = sample.inspect().expect_err(case);
            if case == "ratio" {
                assert!(error.contains("compression ratio"), "{error}");
            }
        }
        assert!(!sample.live().exists());
    }
}
#[test]
fn rejects_link_entries_and_wrapper_collisions() {
    let sample = Sample::new("zip");
    let mut zip = ZipWriter::new(File::create(&sample.source).unwrap());
    zip.add_symlink("link.dll", "../unsafe", SimpleFileOptions::default())
        .unwrap();
    zip.finish().unwrap();
    assert!(sample.inspect().is_err());
    write_zip(
        &sample.source,
        &[(FILE, b"ok"), ("mod/parts/hero.dcx", b"collision")],
    );
    assert!(sample.inspect().is_err());
}
#[test]
fn profile_bundle_detected_and_extracted_only_in_fresh_scope() {
    let sample = Sample::new("zip");
    write_zip(
        &sample.source,
        &[
            ("release/存档.me3", b"profile"),
            ("release/mods/Blue/parts/hero.dcx", b"blue"),
        ],
    );
    assert_eq!(sample.inspect().unwrap()["profile"], "release/存档.me3");
    let extract = |dest: &Path| {
        dispatch(
            sample.root.path(),
            json!({"gameId":GAME,"action":"extract","source":sample.source,"destination":dest}),
        )
    };
    assert!(extract(sample.root.path()).is_err());
    let dest = sample
        .root
        .path()
        .join("Games/elden-ring/.profile-import-12345678-1234-1234-1234-123456789012");
    let output = extract(&dest).unwrap();
    assert_eq!(output["files"].as_array().unwrap().len(), 2);
    assert!(extract(&dest).is_err());
    assert_eq!(fs::read(dest.join("release/存档.me3")).unwrap(), b"profile");
}
#[test]
fn cancellation_rollback_retains_live_version() {
    let sample = Sample::new("zip");
    write_zip(&sample.source, &[(FILE, b"safe")]);
    sample.install();
    write_zip(&sample.source, &[(FILE, &vec![1; 8 * 1024 * 1024])]);
    let mut cancelled = None;
    let result = dispatch_with_progress(
        sample.root.path(),
        sample.request(),
        &mut |phase, _, done, total| {
            if phase == "extract" && done >= total / 2 {
                cancelled = Some(Instant::now());
                return Err("cancelled".into());
            }
            Ok(())
        },
    );
    assert!(result.unwrap_err().contains("cancelled"));
    assert!(cancelled.unwrap().elapsed().as_secs_f64() < 3.0);
    assert_eq!(fs::read(sample.live().join(FILE)).unwrap(), b"safe");
    assert_eq!(
        fs::read_dir(sample.root.path().join("Games/elden-ring/mod-backups"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
#[ignore = "writes ten thousand real files before cancelling, then checks cleanup time"]
fn many_files_late_cancellation() {
    let sample = Sample::new("zip");
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut zip = ZipWriter::new(File::create(&sample.source).unwrap());
    for i in 0..10001 {
        zip.start_file(format!("parts/模型-{i:05}.dcx"), opts)
            .unwrap();
        zip.write_all(b"data").unwrap();
    }
    zip.finish().unwrap();
    fs::create_dir_all(sample.live().join("parts")).unwrap();
    fs::write(sample.live().join(FILE), b"original").unwrap();
    let req = sample.request();
    let mut cancel = None;
    let start = Instant::now();
    let outcome = dispatch_with_progress(sample.root.path(), req, &mut |phase, _, done, total| {
        if phase == "extract" && done == 40000 {
            assert_eq!(total, 40004);
            cancel = Some(Instant::now());
            return Err("cancelled".into());
        }
        Ok(())
    });
    let lag = cancel.unwrap().elapsed();
    assert!(outcome.unwrap_err().contains("cancelled"));
    assert_eq!(fs::read(sample.live().join(FILE)).unwrap(), b"original");
    assert_eq!(
        fs::read_dir(sample.root.path().join("Games/elden-ring/mod-backups"))
            .unwrap()
            .count(),
        0
    );
    nmodm_vault::finish_cleanup();
    let finished = cancel.unwrap().elapsed();
    assert!(
        fs::read_dir(sample.root.path().join("Games/elden-ring/mod-vault"))
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".install-"))
    );
    println!(
        "Cancelled at 10000 of 10001 files, returned {lag:?}, cleanup complete {finished:?}, total {:?}",
        start.elapsed()
    );
    assert!(lag.as_secs_f64() < 3.0);
}

#[test]
#[ignore = "writes a real 1 GiB+ ZIP and over ten thousand files under a private temp directory"]
fn large_zip_real_disk_stress() {
    stress_zip(1025, 1);
}

#[test]
#[ignore = "writes an 8.5 GiB ZIP64 archive plus 8.5 GiB of staged files in a private temp directory"]
fn zip64_multi_gib_real_disk_stress() {
    // Two members over 4 GiB exercise 64-bit sizes as well as directory offsets.
    stress_zip(4352, 2);
}

fn stress_zip(mib: u64, members: usize) {
    use std::io::Read;
    let sample = Sample::new("zip");
    let started = Instant::now();
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut zip = ZipWriter::new(File::create(&sample.source).unwrap());
    let files = [FILE, "parts/second.dcx"];
    for (index, file) in files.iter().take(members).enumerate() {
        zip.start_file(*file, opts.large_file(mib >= 4096)).unwrap();
        let block = vec![0x5a + index as u8; 1024 * 1024];
        for _ in 0..mib {
            zip.write_all(&block).unwrap();
        }
    }
    for i in 0..10001 {
        zip.start_file(format!("parts/中文模型-{i:05}.dcx"), opts)
            .unwrap();
        zip.write_all(b"data").unwrap();
    }
    zip.finish().unwrap();
    let archive_size = fs::metadata(&sample.source).unwrap().len();
    assert!(archive_size > mib * members as u64 * 1024 * 1024);
    let req = sample.request();
    let mut cancel = None;
    let interrupted =
        dispatch_with_progress(sample.root.path(), req.clone(), &mut |phase, _, done, _| {
            if phase == "extract" && done >= 128 * 1024 * 1024 {
                cancel = Some(Instant::now());
                return Err("cancelled".into());
            }
            Ok(())
        });
    assert!(interrupted.is_err());
    let lag = cancel.unwrap().elapsed();
    assert!(lag.as_secs_f64() < 3.0);
    assert!(!sample.live().exists());
    let start = Instant::now();
    let mut last = 0;
    let mut hits = 0;
    let result = dispatch_with_progress(sample.root.path(), req, &mut |phase, _, done, total| {
        if phase == "extract" {
            assert!(last <= done && done <= total);
            last = done;
            hits += 1;
        }
        Ok(())
    })
    .unwrap();
    let install = start.elapsed();
    assert_eq!(result["files"], 10001 + members);
    assert_eq!(result["bytes"], last);
    assert_eq!(last, mib * members as u64 * 1024 * 1024 + 4 * 10001);
    assert_eq!(
        fs::read_dir(sample.live().join("parts")).unwrap().count(),
        10001 + members
    );
    for (index, name) in files.iter().take(members).enumerate() {
        let mut file = File::open(sample.live().join(name)).unwrap();
        let block = vec![0x5a + index as u8; 1024 * 1024];
        let mut buf = vec![0u8; block.len()];
        for _ in 0..mib {
            file.read_exact(&mut buf).unwrap();
            assert_eq!(buf, block);
        }
        assert_eq!(file.read(&mut buf).unwrap(), 0);
    }
    assert_eq!(
        fs::read(sample.live().join("parts/中文模型-10000.dcx")).unwrap(),
        b"data"
    );
    let count = 10001 + members;
    println!("ZIP bytes {archive_size}, output {last}, files {count}, progress {hits}, cancellation {lag:?}, install {install:?}, total {:?}",started.elapsed());
}

#[test]
fn invalid_inferred_names_reach_review_and_never_silently_replace() {
    let root = tempdir().unwrap();
    let ws = root.path().join("Games/elden-ring");
    for stem in [
        "list".to_owned(),
        "current".to_owned(),
        "__MACOSX".to_owned(),
        "a".repeat(141),
        "🧪".repeat(71),
    ] {
        let source = root.path().join(format!("{stem}.zip"));
        write_zip(&source, &[(FILE, b"test")]);
        let request = json!({"gameId":GAME,"action":"inspect","source":source,
            "nexus":{"domain":"eldenring","id":"15","filename":format!("{stem}.zip")}});
        let inspect = || dispatch(root.path(), request.clone()).unwrap();
        let plan = inspect();
        let name = plan["name"].as_str().unwrap();
        assert!(name.encode_utf16().count() <= 140);
        assert_eq!(plan["suggestedName"], true);
        assert_eq!(plan["replaces"], false);
        let mut invalid = request.clone();
        invalid["name"] = json!(stem);
        assert!(dispatch(root.path(), invalid).is_err());
        let mut commit = request.clone();
        commit["action"] = json!("install");
        commit["name"] = json!(name);
        commit["revision"] = plan["revision"].clone();
        let installed = dispatch(root.path(), commit).unwrap();
        assert_eq!(installed["name"], name);
        let next = inspect();
        assert_ne!(next["name"], name);
        assert_eq!(next["replaces"], false);
        let live = ws.join("Mods").join(name);
        assert_eq!(fs::read(live.join(FILE)).unwrap(), b"test");
        let metadata: Value =
            serde_json::from_slice(&fs::read(live.join(".nmodm-nexus.json")).unwrap()).unwrap();
        assert_eq!(metadata["filename"], format!("{stem}.zip"));
    }
    let source = root.path().join(format!("{}.zip", "x".repeat(140)));
    write_zip(&source, &[(FILE, b"test")]);
    let plan = dispatch(
        root.path(),
        json!({"gameId":GAME,"action":"inspect","source":source}),
    )
    .unwrap();
    assert_eq!(plan["name"], "x".repeat(140));
}

#[cfg(windows)]
#[test]
fn long_mod_paths_keep_version_metadata_on_install_and_rollback() {
    let temp = tempdir().unwrap();
    let root = temp.path().join("a".repeat(90)).join("b".repeat(85));
    fs::create_dir_all(&root).unwrap();
    let source = root.join("sample.zip");
    let name = "中文".repeat(50);
    let installed = root.join("Games/elden-ring/Mods").join(&name);
    for payload in [b"one", b"two"] {
        write_zip(&source, &[(FILE, payload)]);
        let mut request = json!({"gameId":GAME,"action":"inspect","source":source,"name":name});
        let preview = dispatch(&root, request.clone()).unwrap();
        request["action"] = json!("install");
        request["revision"] = preview["revision"].clone();
        dispatch(&root, request).unwrap();
        assert_eq!(fs::read(installed.join(FILE)).unwrap(), payload);
        assert!(installed.join(".nmodm-version.json").is_file());
    }
    let catalog = dispatch(&root, json!({"gameId":GAME,"action":"list"})).unwrap();
    let backup = &catalog["backups"][0];
    assert_eq!(backup["name"], name);
    dispatch(
        &root,
        json!({"gameId":GAME,"action":"switch","name":name,
        "revision":catalog["revision"],"id":backup["id"]}),
    )
    .unwrap();
    assert_eq!(fs::read(installed.join(FILE)).unwrap(), b"one");
    assert!(installed.join(".nmodm-version.json").is_file());
}

#[test]
fn suggested_name_avoids_reserved_families_and_rechecks_after_preview() {
    let root = tempdir().unwrap();
    let ws = root.path().join("Games/elden-ring");
    let source = root.path().join("list.zip");
    write_zip(&source, &[(FILE, b"tiny")]);
    let inspect = || {
        dispatch(
            root.path(),
            json!({"gameId":GAME,"action":"inspect","source":source}),
        )
        .unwrap()
    };
    let plan = inspect();
    let name = plan["name"].as_str().unwrap();
    let backup = ws
        .join("mod-backups/1edb6d60-4645-4473-8b12-ef206f680e54")
        .join(name);
    fs::create_dir_all(backup.join("parts")).unwrap();
    fs::write(backup.join(FILE), b"old").unwrap();
    let stale = json!({"gameId":GAME,"action":"install","source":source,"revision":plan["revision"],"name":name});
    assert!(dispatch(root.path(), stale).is_err());
    let second = inspect()["name"].as_str().unwrap().to_owned();
    assert_ne!(second, name);
    fs::write(
        ws.join("mod-vault/rules.json"),
        json!({(second.to_lowercase()):{"name":second,"variant":"","merge":false}}).to_string(),
    )
    .unwrap();
    let third = inspect()["name"].as_str().unwrap().to_owned();
    assert_ne!(third, second);
    fs::write(
        ws.join("mods-state.json"),
        json!({"packages":[{"source":third,"id":"a","enabled":false}],"natives":[]}).to_string(),
    )
    .unwrap();
    let next = inspect();
    assert_ne!(next["name"], third);
    assert_eq!(fs::read(backup.join(FILE)).unwrap(), b"old");
}
