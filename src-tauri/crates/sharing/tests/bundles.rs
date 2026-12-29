use nmodm_sharing::{Export, ImportSource};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tempfile::{TempDir, tempdir};

fn write(file: &Path, data: impl AsRef<[u8]>) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, data).unwrap();
}

fn progress(_: &str, _: &str, _: u64, _: u64) -> Result<(), String> {
    Ok(())
}
struct Fixture {
    root: TempDir,
    ws: PathBuf,
    mods: PathBuf,
    doc: Value,
    file: PathBuf,
    zip: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = tempdir().unwrap();
        let ws = root.path().join("Games/elden-ring");
        let mods = ws.join("Mods");
        let file = ws.join("profiles/sample.me3");
        let zip = root.path().join("春庭山庄.zip");
        write(&file, b"placeholder");
        write(&mods.join("云/parts/hero.dcx"), b"hero");
        write(&mods.join("云/config.ini"), b"setting=on");
        write(&mods.join("云/.nmodm-version.json"), b"not shared");
        write(&mods.join("云/old.log"), b"not shared");
        write(&mods.join("云/config.ini.nmodm.bak"), b"not shared");
        write(&mods.join("云/.history/old.dll"), b"not shared");
        write(&mods.join("插件/Loader.dll"), b"fixture");
        write(&mods.join("插件/Loader.ini"), b"key=value");
        write(&mods.join("插件/Loader/theme.cfg"), b"night");
        write(&mods.join("插件/private.json"), b"not shared");
        write(&mods.join("disabled/parts/shield.dcx"), b"disabled");
        let doc = json!({"profileVersion":"v1","start_online":true,"metadata":{"install_script":"setup.ps1","name":"测试"},
            "packages":[{"id":"cloud","path":"../Mods/云"},
                {"id":"external","path":root.path().join("not shared"),"nexus_link":"https://www.nexusmods.com/eldenring/mods/123"},
                {"id":"disabled","path":"../Mods/disabled","enabled":false}],
            "natives":[{"path":"../Mods/插件/Loader.dll"}]});
        Self {
            root,
            ws,
            mods,
            file,
            doc,
            zip,
        }
    }
    fn inspect(&self) -> Export {
        Export::inspect(
            self.doc.clone(),
            "测试",
            &self.file,
            &self.mods,
            &self.zip,
            &mut progress,
        )
        .unwrap()
    }
    fn write(&self) -> Value {
        let plan = self.inspect();
        let rendered = toml::to_string(plan.document()).unwrap();
        plan.write(&rendered, &mut progress).unwrap()
    }
    fn open(&self) -> anyhow::Result<ImportSource> {
        ImportSource::open(
            self.root.path(),
            json!({"gameId":"elden-ring"}),
            &self.zip,
            &mut progress,
        )
    }
    fn clean(&self) {
        assert!(fs::read_dir(&self.ws).unwrap().all(|e| {
            !e.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".profile-import-")
        }));
    }
}

#[cfg(windows)]
#[test]
fn long_mod_paths_allow_profile_export_and_replacement() {
    let mut f = Fixture::new();
    let folder = f.root.path().join("a".repeat(125)).join("b".repeat(125));
    fs::create_dir_all(&folder).unwrap();
    f.zip = folder.join("分享包.zip");
    for _ in 0..2 {
        f.write();
        assert!(f.open().is_ok());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
    }
}

#[test]
fn pack_and_import_chinese_archive_with_isolated_assets() {
    let f = Fixture::new();
    let summary = f.write();
    assert_eq!(summary["files"], 5);
    assert_eq!(summary["skipped"], json!(["not shared"]));
    let source = f.open().unwrap();
    let raw = fs::read_to_string(&source.file).unwrap();
    assert!(!raw.contains("install_script"));
    assert!(!raw.contains(&f.root.path().to_string_lossy().to_string()));
    let doc: Value = toml::from_str(&raw).unwrap();
    assert_eq!(doc["packages"][0]["path"], "mods/云");
    assert_eq!(doc["packages"][1]["nmodm_pending"], true);
    assert_eq!(doc["packages"].as_array().unwrap().len(), 2);
    let plan = source.prepare(doc, &f.mods).unwrap();
    assert_eq!(plan.summary()["online"], true);
    assert_eq!(plan.summary()["bundled"], true);
    assert_eq!(plan.summary()["unresolved"], 1);
    let result = plan
        .commit(&mut progress, |name, doc, _, target| {
            assert_eq!(name, "测试");
            assert_eq!(doc["start_online"], false);
            assert_eq!(doc["packages"][1]["enabled"], false);
            assert_eq!(doc["packages"][0]["path"], json!(target.join("云")));
            assert_eq!(
                doc["natives"][0]["path"],
                json!(target.join("插件/Loader.dll"))
            );
            assert_eq!(target.parent(), Some(f.ws.join("profile-mods").as_path()));
            assert_eq!(fs::read(target.join("插件/Loader/theme.cfg"))?, b"night");
            assert_eq!(fs::read(target.join("云/parts/hero.dcx"))?, b"hero");
            for excluded in [
                "云/.nmodm-version.json",
                "云/old.log",
                "云/config.ini.nmodm.bak",
                "云/.history/old.dll",
                "插件/private.json",
                "disabled",
            ] {
                assert!(!target.join(excluded).exists());
            }
            Ok(json!({"target":target}))
        })
        .unwrap();
    assert!(Path::new(result["target"].as_str().unwrap()).exists());
    f.clean();
}
#[test]
fn cancellation_and_profile_add_failure_leave_no_partial_assets() {
    let f = Fixture::new();
    f.write();
    let original = fs::read(&f.zip).unwrap();
    let plan = f.inspect();
    let err = plan.write("replacement", &mut |phase, _, done, _| {
        if phase == "pack" && done > 0 {
            Err("Cancelled".into())
        } else {
            Ok(())
        }
    });
    assert!(err.is_err());
    assert_eq!(fs::read(&f.zip).unwrap(), original);
    let input = f.open().unwrap();
    let doc = toml::from_str(&fs::read_to_string(&input.file).unwrap()).unwrap();
    let plan = input.prepare(doc, &f.mods).unwrap();
    assert!(
        plan.commit(&mut progress, |_, _, _, _| anyhow::bail!("host declined"))
            .is_err()
    );
    assert_eq!(fs::read_dir(f.ws.join("profile-mods")).unwrap().count(), 0);
    f.clean();
    drop(f.open().unwrap());
    f.clean();
}

#[test]
fn changed_source_and_destination_are_preserved() {
    let f = Fixture::new();
    let plan = f.inspect();
    write(&f.zip, b"somebody else");
    assert!(plan.write("profile text", &mut progress).is_err());
    let plan = f.inspect();
    write(&f.mods.join("云/parts/hero.dcx"), b"newer than preview");
    assert!(plan.write("profile text", &mut progress).is_err());
    assert_eq!(fs::read(&f.zip).unwrap(), b"somebody else");
    assert!(
        Export::inspect(
            f.doc,
            "sample",
            &f.file,
            &f.mods,
            &f.mods.join("bad.zip"),
            &mut progress
        )
        .is_err()
    );
}

#[test]
fn rejects_unsafe_and_multiple_profile_entries() {
    let f = Fixture::new();
    for names in [vec!["a.me3", "b.me3"], vec!["mods/a.me3"], vec!["../a.me3"]] {
        let mut archive = zip::ZipWriter::new(fs::File::create(&f.zip).unwrap());
        for name in names {
            archive
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(b"profile").unwrap();
        }
        archive.finish().unwrap();
        assert!(f.open().is_err());
        f.clean();
    }
    f.write();
    for name in [
        "../outside",
        "C:/external",
        "mods/../x",
        "mods/.nmodm/x",
        "\\\\server\\share",
        "mods/CON",
    ] {
        let source = f.open().unwrap();
        let doc = json!({"packages":[{"path":name}],"natives":[]});
        assert!(source.prepare(doc, &f.mods).is_err(), "{name}");
        f.clean();
    }
}

#[test]
fn community_never_probes_or_enables_local_mods_and_rejects_external_paths() {
    let f = Fixture::new();
    let source = ImportSource::community(&f.ws, "社区方案");
    let doc = json!({"packages":[{"path":"mods/云","enabled":true}],"natives":[{"path":"mods/插件/Loader.dll"}],
        "metadata":{"install_script":"fixture"},"start_online":true,"command":"ignored","launch":"eldenring"});
    let plan = source.prepare(doc, &f.mods).unwrap();
    assert_eq!(plan.summary()["bundled"], false);
    assert_eq!(plan.summary()["unresolved"], 2);
    assert_eq!(plan.summary()["script"], true);
    plan.commit(&mut progress, |_, doc, _, target| {
        assert_eq!(target, f.mods);
        assert_eq!(doc["packages"][0]["enabled"], false);
        assert_eq!(doc["natives"][0]["enabled"], false);
        assert_eq!(doc["packages"][0]["nmodm_pending"], true);
        assert_eq!(doc["natives"][0]["nmodm_pending"], true);
        assert_eq!(doc["start_online"], false);
        for key in ["metadata", "install_script", "command", "launch"] {
            assert!(doc.get(key).is_none())
        }
        Ok(json!(true))
    })
    .unwrap();
    for raw in [
        "../escape",
        "C:/anywhere",
        "mods/../../escape",
        "mods/.hidden",
    ] {
        let source = ImportSource::community(&f.ws, "test");
        assert!(
            source
                .prepare(json!({"packages":[{"path":raw}],"natives":[]}), &f.mods)
                .is_err()
        );
    }
}
