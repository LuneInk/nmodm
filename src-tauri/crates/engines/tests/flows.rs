//! The fixtures are synthetic; not one "game" or third-party DLL in this file is executable.
use nmodm_engines::dispatch;
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tempfile::TempDir;
use zip::{write::SimpleFileOptions, ZipWriter};

const KNOWN: [(&str, &str, &str); 5] = [
    ("elden-ring", "eldenring", "eldenring.exe"),
    ("nightreign", "nightreign", "nightreign.exe"),
    ("ds3", "darksouls3", "DarkSoulsIII.exe"),
    ("sekiro", "sekiro", "sekiro.exe"),
    ("armoredcore6", "armoredcore6", "armoredcore6.exe"),
];
const PROFILE: &str = "e27d5afe-f95a-440b-88bf-e8111e138c3b";

fn resources() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .join("resources")
}
fn fixture() -> TempDir {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
    fs::create_dir_all(&dir).unwrap();
    tempfile::Builder::new()
        .prefix("隔离测试 with spaces-")
        .tempdir_in(dir)
        .unwrap()
}
fn engine(root: &Path, mut request: Value) -> Result<Value, String> {
    if request.get("gameId").is_none() {
        request["gameId"] = json!("elden-ring")
    }
    dispatch(root, &resources(), request)
}
fn file(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}
fn new_zip(path: &Path, entries: &[&str]) {
    let mut zip = ZipWriter::new(fs::File::create(path).unwrap());
    for name in entries {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(b"fixture data").unwrap();
    }
    zip.finish().unwrap();
}
fn plan_file(plan: &Value) -> PathBuf {
    PathBuf::from(plan["configPath"].as_str().unwrap())
}
fn plan_text(plan: &Value) -> String {
    fs::read_to_string(plan_file(plan)).unwrap()
}
fn me3_profile(game: &str) -> String {
    format!("profileVersion='v1'\nstart_online=false\n[[supports]]\ngame='{game}'\n")
}

#[test]
fn unsaved_preview_resolves_relative_to_explicit_path_and_never_writes() {
    let temp = fixture();
    let root = temp.path();
    let path = root.join("临时方案/preview.me3");
    file(&root.join("临时方案/local/sample.txt"), "only data");
    let profile = format!(
        "{}\n[[packages]]\nid='local'\nsource='local'\n",
        me3_profile("eldenring")
    );
    let mut request = json!({"op":"preview","profileText":profile,"profilePath":path});
    let preview = engine(root, request.clone()).unwrap();
    assert_eq!(
        preview["effective"]["packages"][0]["source"],
        json!(root.join("临时方案").join("local"))
    );
    assert!(!path.exists());
    assert!(!root.join("Games").exists());
    request["op"] = json!("plan");
    assert!(engine(root, request.clone()).is_err());
    request["op"] = json!("preview");
    request["profilePath"] = Value::Null;
    assert!(engine(root, request).is_err());
    assert!(!path.exists());
}

#[test]
fn steam_options_preview_and_plan_match_without_writing_during_preview() {
    let dir = fixture();
    let root = dir.path();
    let steam = root.join("我的 Steam");
    file(&steam.join("steam.exe"), "inert fixture");
    let config = format!(
        "steam_dir = {}\n",
        toml::Value::String(steam.to_string_lossy().into_owned())
    );
    for (id, target, _) in KNOWN {
        for profile_id in ["default", PROFILE] {
            let ws = root.join("Games").join(id);
            let digest = nmodm_engines::files::digest(config.as_bytes());
            let cfg = ws
                .join(".nmodm-runtime")
                .join(format!("{profile_id}-steam-{}.toml", &digest[..24]));
            let profile = ws.join(format!("方案-{profile_id}.me3"));
            let args = json!([
                "--config-file",
                cfg,
                "launch",
                "--game",
                target,
                "-p",
                profile
            ]);
            let mut req = json!({"op":"preview","gameId":id,"profileId":profile_id,"mode":"steam",
                "profilePath":profile,"profileText":me3_profile(target),"configText":config,"args":args});
            let preview = engine(root, req.clone()).unwrap();
            assert_eq!(
                preview["args"],
                json!([
                    "--config-file",
                    cfg,
                    "--windows-binaries-dir",
                    resources().join("engines").join("me3").join("bin"),
                    "--steam-dir",
                    steam,
                    "launch",
                    "--game",
                    target,
                    "-p",
                    profile
                ])
            );
            assert!(!profile.exists() && !cfg.exists());
            file(&profile, &me3_profile(target));
            req["profileText"] = Value::Null;
            req["op"] = json!("plan");
            assert!(engine(root, req.clone()).is_err());
            req["configText"] = Value::Null;
            assert!(engine(root, req.clone()).is_err());
            file(&cfg, &config);
            let plan = engine(root, req.clone()).unwrap();
            assert_eq!(plan, preview);
            file(&cfg, "steam_dir='changed'\n");
            assert!(engine(root, req.clone()).is_err());
            req["configText"] = json!(config);
            req["op"] = json!("preview");
            assert!(engine(root, req).is_err());
            assert_eq!(fs::read_to_string(&cfg).unwrap(), "steam_dir='changed'\n");
        }
    }
}
#[test]
fn inline_options_are_confined_to_the_same_profile_game_and_preview_only() {
    let dir = fixture();
    let root = dir.path();
    let profile = root.join("source.me3");
    file(&profile, &me3_profile("eldenring"));
    let options = root.join("normal.toml");
    let valid = "crash_reporting=false\n";
    file(&options, valid);
    let runtime = root.join("Games/elden-ring/.nmodm-runtime");
    let cfg = |body: &str| {
        runtime.join(format!(
            "default-steam-{}.toml",
            &nmodm_engines::files::digest(body.as_bytes())[..24]
        ))
    };
    let mut req = json!({"op":"preview","mode":"steam","profilePath":profile,
        "args":["--config-file",options,"launch","--game","er","-p",profile]});
    // A normal file is always read from disk. It is not an inline override.
    assert!(engine(root, req.clone()).is_ok());
    req["configText"] = json!(valid);
    assert!(engine(root, req.clone()).is_err());
    for path in [
        cfg("other"),
        root.join("Games/sekiro/.nmodm-runtime")
            .join(cfg(valid).file_name().unwrap()),
        runtime.join("default-steam-ffffffffffffffffffffffff.toml"),
        cfg(valid).with_extension("ini"),
    ] {
        req["args"][1] = json!(path);
        assert!(engine(root, req.clone()).is_err());
    }
    for body in ["broken = [", "nul='\0'"] {
        req["args"][1] = json!(cfg(body));
        req["configText"] = json!(body);
        assert!(engine(root, req.clone()).is_err());
    }
    req["args"][1] = json!(cfg(valid));
    req["configText"] = json!(valid);
    req["profileId"] = json!(PROFILE);
    assert!(engine(root, req.clone()).is_err());
    req["profileId"] = json!("default");
    req["op"] = json!("status");
    assert!(engine(root, req.clone()).is_err());
    req["op"] = json!("preview");
    req["args"] = Value::Null;
    assert!(engine(root, req).is_err());
    assert!(!runtime.exists());
    assert_eq!(fs::read_to_string(options).unwrap(), valid);
}
#[test]
fn launch_digest_tracks_effective_options_without_machine_details() {
    let dir = fixture();
    let root = dir.path();
    let path = root.join("private-profiles/default.me3");
    let options = root.join("private-options.toml");
    let base = me3_profile("eldenring");
    let plan = |profile: &str, flags: &[&str], settings: Option<&str>| {
        file(&path, profile);
        let mut args = vec![];
        if let Some(content) = settings {
            file(&options, content);
            args.extend([json!("--config-file"), json!(options)]);
        }
        args.extend([
            json!("launch"),
            json!("--game"),
            json!("er"),
            json!("-p"),
            json!(path),
        ]);
        args.extend(flags.iter().map(|flag| json!(flag)));
        let mut request = json!({"op":"preview","mode":"steam","profilePath":path,"args":args});
        let preview = engine(root, request.clone()).unwrap();
        request["op"] = json!("plan");
        let result = engine(root, request).unwrap();
        assert_eq!(result, preview);
        let digest = &result["effective"]["launchDigest"];
        assert_eq!(digest.as_str().unwrap().len(), 64);
        assert!(!digest.as_str().unwrap().contains("private"));
        digest.clone()
    };
    let standard = plan(&base, &[], None);
    let named = format!("savefile='private-name.sl2'\nmem_patch=true\n{base}");
    assert_eq!(standard, plan(&named, &["-d"], None));
    let modified = format!("patch_mem=false\nmem_patch_heap_size=1024\n{base}");
    let switched = plan(&base, &["--no-mem-patch", "--heap-size=1024"], None);
    assert_ne!(standard, switched);
    assert_eq!(switched, plan(&modified, &[], None));
    assert_ne!(switched, plan(&modified, &["--heap-size=1025"], None));
    assert_ne!(switched, plan(&modified, &["--no-mem-patch=false"], None));
    let settings = Some("[game.er]\nboot_boost=false\nskip_logos=false\n");
    assert_ne!(standard, plan(&base, &[], settings));
    assert_eq!(
        standard,
        plan(
            &base,
            &["--show-logos=false", "--no-boot-boost=false"],
            settings
        )
    );
}

#[test]
fn pack_digest_is_stable_for_equivalent_settings_and_detects_patch_changes() {
    let dir = fixture();
    let root = dir.path();
    let pack = root.join("private-directory/config.ini");
    file(
        &root.join("private-directory/parts/fixture.dcx"),
        "inert fixture",
    );
    let write = |cfg: &str| file(&pack, &format!("[mod]\nbase=parts\n[patch]\n{cfg}\n"));
    write("");
    engine(root, json!({"op":"bind","pickedPath":pack})).unwrap();
    let digest = |cfg: &str| {
        write(cfg);
        let preview = engine(root, json!({"op":"preview"})).unwrap();
        let plan = engine(root, json!({"op":"plan"})).unwrap();
        assert_eq!(preview, plan);
        let hash = &preview["effective"]["launchDigest"];
        assert_eq!(hash.as_str().unwrap().len(), 64);
        hash.clone()
    };
    let normal = digest("");
    assert_eq!(
        normal,
        digest("patch_mem=yes\nskip_intro=on\npatch_mem_heap_size=0\n[tweak]\ncpu_affinity=0")
    );
    assert_eq!(
        normal,
        digest("replace_save_filename=private-save.sl2\n[log]\nlog_file=1")
    );
    for changed in [
        "patch_mem=0",
        "prevent_regulation_save_write=false",
        "patch_mem_heap_size=123",
        "patch_mem_dedicated_heap=0",
        "boot_boost=0",
        "skip_intro=0",
        "enable_ime=1",
        "[tweak]\ncpu_affinity=1",
    ] {
        assert_ne!(normal, digest(changed), "{changed}");
    }
}

#[test]
fn explicit_me3_settings_expand_safe_flags_and_refuse_unknown_or_redirected_executables() {
    let dir = fixture();
    let root = dir.path();
    let options = root.join("options.toml");
    let source = root.join("launch.me3");
    let fixture_bin = root.join("separate");
    let steam = root.join("Steam 示例");
    let custom_game = root.join("eldenring.exe");
    file(&source, &me3_profile("eldenring"));
    file(&custom_game, "inert game");
    file(&steam.join("steam.exe"), "inert steam");
    let cli = json!([
        "--config-file",
        options,
        "launch",
        "--game",
        "er",
        "-p",
        source,
        "--show-logos"
    ]);
    let req = json!({"op":"preview","mode":"steam","profilePath":source,"args":cli});
    let prefix = format!(
        "crash_reporting=false\nprofile_dir={}\nsteam_dir={}\n",
        toml::Value::String(root.to_string_lossy().into_owned()),
        toml::Value::String(steam.to_string_lossy().into_owned())
    );
    let body=format!("{prefix}[game.eldenring]\nboot_boost=false\nskip_logos=true\nskip_steam_init=false\n[game.sekiro]\nboot_boost=true\n");
    file(&options, &body);
    let preview = engine(root, req.clone()).unwrap();
    let args = preview["args"].as_array().unwrap();
    let launch = args.iter().position(|v| v == "launch").unwrap();
    for key in [
        "--crash-reporting=false",
        "--windows-binaries-dir",
        "--profile-dir",
        "--steam-dir",
    ] {
        assert!(args[..launch].contains(&json!(key)));
    }
    for flag in [
        "--no-boot-boost=true",
        "--show-logos",
        "--skip-steam-init=false",
    ] {
        assert!(args[launch..].contains(&json!(flag)));
    }
    for flag in ["--show-logos=false", "--no-boot-boost=false"] {
        assert!(!args.contains(&json!(flag)));
    }
    for flag in [
        "--package=extra",
        "--native=extra.dll",
        "--windows-binaries-dir=other",
        "--savefile=other.sl2",
        "--show-logos=true",
        "--show-logos=invalid",
        "--unknown",
    ] {
        let mut invalid = req.clone();
        invalid["args"].as_array_mut().unwrap().push(json!(flag));
        assert!(engine(root, invalid).is_err(), "{flag}");
    }
    for text in [
        "windows_binaries_dir='outside'",
        "steam_dir='relative'",
        "crash_reporting='yes'",
        "unsupported=42",
        "[game.unknown]\nskip_logos=false",
        "[game.eldenring]\nexe='unexpected.exe'",
        "[game.eldenring]\ninvalid_value=true",
    ] {
        file(&options, text);
        assert!(engine(root, req.clone()).is_err(), "{text}");
        assert_eq!(fs::read_to_string(&options).unwrap(), text);
    }
    file(
        &options,
        &format!(
            "[game.eldenring]\nexe={}\n",
            toml::Value::String(custom_game.to_string_lossy().into_owned())
        ),
    );
    assert!(engine(root, req.clone()).is_err());
    let mut allowed = req.clone();
    allowed["mode"] = json!("custom");
    allowed["gamePath"] = json!(custom_game);
    allowed["args"]
        .as_array_mut()
        .unwrap()
        .extend([json!("--exe"), json!(custom_game)]);
    assert!(engine(root, allowed).is_ok());
    // Unknown builds must retain their original interface and get a clear warning.
    for filename in ["me3.exe", "me3-launcher.exe", "me3_mod_host.dll"] {
        file(&fixture_bin.join(filename), "synthetic");
    }
    let mut external = req;
    external["me3Path"] = json!(fixture_bin.join("me3.exe"));
    let fallback = engine(root, external).unwrap();
    assert_eq!(fallback["args"], cli);
    assert!(fallback["version"].is_null());
    assert!(fallback["warnings"].to_string().contains("--config-file"));
}

/// Five engines/game pairs each succeed once *and* reject missing files in both modes.
#[test]
fn five_games_two_engines_dry_run_and_blockers() {
    let dir = fixture();
    let root = dir.path();
    for (game, target, exe) in KNOWN {
        let workspace = root.join("Games").join(game);
        let game_path = root.join("game folder").join(exe);
        file(&game_path, "inert game path fixture");
        let profile = workspace.join("检查 profile.me3");
        let source = me3_profile(target);
        file(&profile, &source);
        for expected in ["me3", "yafsml"] {
            if expected == "yafsml" {
                let value = engine(
                    root,
                    json!({"op":"select","gameId":game,"preference":expected}),
                )
                .unwrap();
                assert_eq!(value["engine"], expected);
                assert_eq!(value["source"], "bundled");
                assert!(value["error"].is_null());
            }
            let mut input = json!({"op":"plan","gameId":game,"profilePath":profile,"gamePath":game_path,"mode":"custom"});
            let plan = engine(root, input.clone()).unwrap();
            assert_eq!(plan["engine"], expected);
            assert!(Path::new(plan["executable"].as_str().unwrap()).is_file());
            assert!(Path::new(plan["cwd"].as_str().unwrap()).is_dir());
            assert_eq!(fs::read_to_string(&profile).unwrap(), source);
            if expected == "me3" {
                assert_eq!(plan["version"], "0.14.0");
                assert_eq!(
                    plan["args"],
                    json!([
                        "--windows-binaries-dir",
                        resources().join("engines").join("me3").join("bin"),
                        "launch",
                        "--game",
                        game,
                        "-p",
                        profile,
                        "--exe",
                        game_path,
                        "--skip-steam-init"
                    ])
                );
                assert_eq!(plan_file(&plan), profile);
            } else {
                assert_eq!(plan["version"], "0.11.0");
                let path = plan_file(&plan);
                assert!(path.starts_with(workspace.join(".nmodm-engines")));
                assert_eq!(plan["args"][0], "--launch-target");
                assert_eq!(plan["args"][1], target);
                assert_eq!(plan["args"][3], json!(path));
                assert_eq!(plan["args"][4], "--modloader-dll");
                let dll = Path::new(plan["args"][5].as_str().unwrap());
                assert_eq!(
                    fs::read(dll).unwrap(),
                    fs::read(resources().join("engines/yafsml/YAFSML.dll")).unwrap()
                );
                assert_eq!(plan["args"][7], json!(game_path));
                assert!(plan_text(&plan).contains(&format!("game={target}\n")));
                if game == "ds3" {
                    assert!(plan["warnings"].to_string().contains("Experimental"));
                }
            }
            input["gamePath"] = json!(root.join("missing").join(exe));
            assert!(engine(root, input.clone()).unwrap_err().contains("missing"));
            input["mode"] = json!("steam");
            input["gamePath"] = Value::Null;
            input["op"] = json!("preview");
            let steam = engine(root, input.clone()).unwrap();
            assert!(!steam["args"].to_string().contains(&exe.to_lowercase()));
            file(
                &profile,
                &format!("{source}[[packages]]\npath='not_here'\n"),
            );
            let err = engine(root, input).unwrap_err();
            assert!(err.contains("not_here"), "{err}");
            file(&profile, &source);
        }
    }
}

#[test]
fn automatic_default_preview_is_read_only_and_plan_isolated() {
    let dir = fixture();
    let root = dir.path();
    let status = engine(root, json!({"op":"status"})).unwrap();
    assert_eq!(status["preference"], "auto");
    assert_eq!(status["engine"], "me3");
    assert!(status["error"].is_null());
    let pre = engine(root, json!({"op":"preview","gamePath":null})).unwrap();
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    let plan = engine(root, json!({"op":"plan"})).unwrap();
    assert_eq!(plan, pre);
    assert!(plan_text(&plan).contains("start_online = false"));
    assert!(!root.join("Games/elden-ring/default.me3").exists());
    file(&root.join("Games/elden-ring/mods-state.json"), "{}");
    assert!(engine(root, json!({"op":"preview"})).is_err());
}

#[test]
fn profile_conversion_preserves_real_asset_priority_and_dll_order() {
    let temp = fixture();
    let root = temp.path();
    let doc = root.join("配置/复合 Profile.me3");
    for p in [
        "mods/a/regulation.bin",
        "mods/b/regulation.bin",
        "mods/a.dll",
        "mods/b.dll",
        "mods/c.dll",
    ] {
        file(&root.join(p), "fixture")
    }
    let raw = r#"profileVersion="v1"
savefile="test.sl2"
start_online=false
mem_patch=true
mem_patch_heap_size=256
[[packages]]
id="B"
source="../mods/b"
load_after=[{id="A",optional=false}]
[[packages]]
id="A"
path="../mods/a"
[[packages]]
enabled=false
id="off"
path="../does-not-exist"
[[natives]]
path="../mods/c.dll"
initializer={delay={ms=350}}
[[natives]]
path="../mods/b.dll"
initializer={function="Init"}
[[natives]]
path="../mods/a.dll"
load_early=true
[[natives]]
path="../mods/missing.dll"
optional=true
"#;
    file(&doc, raw);
    let args = json!([
        "launch",
        "--game",
        "elden-ring",
        "-p",
        doc,
        "--show-logos",
        "--no-boot-boost",
        "-d"
    ]);
    let request = json!({"op":"plan","profilePath":doc,"args":args});
    let original = engine(root, request.clone()).unwrap();
    assert_eq!(
        &original["args"].as_array().unwrap()[2..],
        args.as_array().unwrap().as_slice()
    );
    assert_eq!(original["effective"]["packages"][1]["id"], "B");
    engine(root, json!({"op":"select","preference":"yafsml"})).unwrap();
    let converted = engine(root, request.clone()).unwrap();
    assert_eq!(
        converted["effective"]["packages"],
        original["effective"]["packages"]
    );
    let ini = plan_text(&converted);
    let forward = |s: &str| s.replace('\\', "/");
    let ini = forward(&ini);
    assert!(ini.find("/mods/a\n").unwrap() < ini.find("/mods/b\n").unwrap());
    assert!(ini.find("/mods/a.dll|early").unwrap() < ini.find("/mods/b.dll:Init").unwrap());
    assert!(ini.contains("/mods/c.dll|delay,350"));
    assert!(ini.contains("replace_save_filename=test.sl2\n"));
    assert!(ini.contains("patch_mem_heap_size=256\n"));
    let mut override_heap = request;
    override_heap["args"]
        .as_array_mut()
        .unwrap()
        .push(json!("--heap-size=6144"));
    let custom = engine(root, override_heap).unwrap();
    assert!(plan_text(&custom).contains("patch_mem_heap_size=6144\n"));
    assert_ne!(plan_file(&converted), plan_file(&custom));
    assert!(
        ini.contains("skip_intro=0\n")
            && ini.contains("boot_boost=0\n")
            && ini.contains("log_file=1\n")
    );
    assert!(!ini.contains("missing"));
    assert!(converted["warnings"].to_string().contains("missing.dll"));
    assert_eq!(fs::read_to_string(doc).unwrap(), raw);
}

#[test]
fn existing_disabled_rows_participate_in_order_before_filtering() {
    let temp = fixture();
    let root = temp.path();
    let profile = root.join("draft.me3");
    for id in ["A", "B", "D"] {
        file(&root.join(id).join("fixture.txt"), "data");
    }
    let text=format!("{}\n[[packages]]\nid='A'\npath='A'\nload_after=[{{id='D',optional=true}}]\n[[packages]]\nid='B'\npath='B'\n[[packages]]\nid='D'\npath='D'\nenabled=false\n",me3_profile("eldenring"));
    let preview = |body: &str| {
        engine(
            root,
            json!({"op":"preview","profilePath":profile,"profileText":body}),
        )
    };
    let ids = |value: &Value| {
        value["effective"]["packages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].clone())
            .collect::<Vec<_>>()
    };
    for preference in ["me3", "yafsml"] {
        engine(root, json!({"op":"select","preference":preference})).unwrap();
        // D anchors its chain after B, and is removed only after sorting.
        assert_eq!(ids(&preview(&text).unwrap()), vec![json!("B"), json!("A")]);
        let missing = text.replace("path='D'", "path='not-installed'");
        assert_eq!(
            ids(&preview(&missing).unwrap()),
            vec![json!("A"), json!("B")]
        );
        assert!(preview(&text.replace("optional=true", "optional=false")).is_err());
    }
    assert!(!profile.exists());
}

#[test]
fn bound_ini_is_checked_resolved_and_read_only() {
    let temp = fixture();
    let root = temp.path();
    let pack = root.join("法环包/YAFSML.ini");
    let source="game=eldenring\n[patch]\nreplace_save_filename=custom.sl2\n[mod]\ntexture=资源\n[dll]\naddon=DLLs/Game.dll:Start|data_ready|after,base\nbase=DLLs/Base.dll|early\n";
    file(&pack, source);
    file(&root.join("法环包/资源/parts/test.bin"), "test");
    file(&root.join("法环包/DLLs/Game.dll"), "test");
    let bind = json!({"op":"bind","pickedPath":pack});
    assert!(engine(root, bind.clone()).unwrap_err().contains("Base.dll"));
    assert!(!root.join("Games").exists());
    file(&root.join("法环包/DLLs/Base.dll"), "test");
    let status = engine(root, bind).unwrap();
    assert_eq!(status["engine"], "yafsml");
    assert_eq!(status["packPath"], json!(pack));
    assert_eq!(status["packContents"]["savefile"], "custom.sl2");
    assert_eq!(
        status["packContents"]["natives"].as_array().unwrap().len(),
        2
    );
    assert_eq!(status["preference"], "auto");
    let denied = engine(root, json!({"op":"select","preference":"me3"}));
    assert!(denied.unwrap_err().contains("Unlink"));
    let pre = engine(root, json!({"op":"preview"})).unwrap();
    assert!(!plan_file(&pre).exists());
    let output = engine(root, json!({"op":"plan"})).unwrap();
    let data = &output["effective"];
    assert_eq!(data["savefile"], "custom.sl2");
    assert_eq!(data["packResolved"], true);
    assert_eq!(data["natives"][0]["loadEarly"], true);
    assert_eq!(data["natives"][1]["dataReady"], true);
    assert_eq!(
        data["packages"][0]["source"],
        json!(root.join("法环包").join("资源"))
    );
    let ini = plan_text(&output);
    assert!(ini.contains(":Start|data_ready|after,base"));
    assert!(ini.contains(root.to_str().unwrap()));
    assert_eq!(fs::read_to_string(&pack).unwrap(), source);
    file(&pack, "[mod]\na=bad-folder\n");
    let changed = engine(root, json!({"op":"status"})).unwrap();
    assert!(changed["error"].is_string());
    assert!(changed["packContents"].is_null());
    assert!(engine(root, json!({"op":"plan"})).is_err());
    let disabled = engine(root, json!({"op":"unbind"})).unwrap();
    assert_eq!(disabled["engine"], "me3");
    assert!(disabled["packPath"].is_null());
    assert_eq!(fs::read_to_string(&pack).unwrap(), "[mod]\na=bad-folder\n");
}

#[test]
fn modengine2_relative_paths_and_zip_subroot() {
    let dir = fixture();
    let root = dir.path();
    let path = root.join("安装路径/config_eldenring.toml");
    file(
        &path,
        r#"
[modengine]
debug=true
external_dlls=["external.dll"]
[extension.mod_loader]
enabled=true
loose_params=false
mods=[{name="base",path="base"},{path="extra.zip:/mod/active"},{path="absent",enabled=false}]
[extension.scylla_hide]
enabled=false
"#,
    );
    file(&root.join("安装路径/external.dll"), "external");
    file(&root.join("安装路径/base/parts/a"), "a");
    new_zip(
        &root.join("安装路径/extra.zip"),
        &["mod/active/regulation.bin", "other/b.bin"],
    );
    engine(root, json!({"op":"bind","pickedPath":path})).unwrap();
    let plan = engine(root, json!({"op":"plan"})).unwrap();
    let ini = plan_text(&plan);
    assert!(ini.contains("extra.zip:mod/active"));
    assert!(ini.contains("console=1"));
    assert_eq!(plan["effective"]["packages"][1]["zipRoot"], "mod/active");
    assert_eq!(
        plan["effective"]["natives"][0]["path"],
        json!(root.join("安装路径").join("external.dll"))
    );
    assert!(!root.join("安装路径/mod").exists());
}

#[test]
fn zip_direct_mount_and_invalid_entries_fail_closed() {
    let dir = fixture();
    let root = dir.path();
    let path = root.join("test.zip");
    let bind = json!({"op":"bind","pickedPath":path});
    file(&path, "not a zip");
    assert!(engine(root, bind.clone()).is_err());
    for names in [
        vec!["../bad"],
        vec!["assets/CON"],
        vec!["a", "A"],
        vec!["a:stream"],
        vec!["dir\\..\\game"],
    ] {
        new_zip(&path, &names);
        assert!(engine(root, bind.clone()).is_err(), "{names:?}");
    }
    new_zip(&path, &["regulation.bin", "parts/a.bin"]);
    engine(root, bind).unwrap();
    let output = engine(root, json!({"op":"plan"})).unwrap();
    assert_eq!(output["effective"]["packages"][0]["zipRoot"], "");
    assert_eq!(output["effective"]["packages"][0]["source"], json!(path));
    assert!(!root.join("regulation.bin").exists());
}

#[test]
fn local_engine_profiles_are_isolated_and_pin_files() {
    let temp = fixture();
    let root = temp.path();
    let exe = root.join("local/YAFSML.exe");
    let dll = root.join("local/YAFSML.dll");
    file(&exe, "not executed");
    let bind = json!({"op":"select","preference":"custom","pickedPath":exe,"profileId":PROFILE});
    assert!(engine(root, bind.clone()).is_err());
    file(&dll, "not executed");
    let status = engine(root, bind).unwrap();
    assert_eq!(status["customPath"], json!(exe));
    let automatic = engine(root, json!({"op":"status"})).unwrap();
    assert_eq!(automatic["engine"], "me3");
    assert_eq!(automatic["preference"], "auto");
    file(&dll, "changed after consent");
    let checked = engine(root, json!({"op":"status","profileId":PROFILE})).unwrap();
    assert!(checked["error"].as_str().unwrap().contains("reselect"));
    assert!(checked["selected"].is_null());
    assert!(engine(root, json!({"op":"plan","profileId":PROFILE})).is_err());
    let unknown = root.join("local/other.exe");
    file(&unknown, "not executed");
    assert!(engine(
        root,
        json!({"op":"select","preference":"custom","pickedPath":unknown})
    )
    .is_err());
}

#[test]
fn malformed_settings_are_preserved_and_ids_confined() {
    let dir = fixture();
    let root = dir.path();
    for op in [
        json!({"op":"status","gameId":"../Mods"}),
        json!({"op":"status","gameId":"custom-123","baseGame":"ds3"}),
        json!({"op":"plan","profileId":"../default"}),
        json!({"op":"status","gameId":"elden-ring","baseGame":"ds3"}),
        json!({"op":"bind","pickedPath":"//host/share/YAFSML.ini"}),
        json!({"op":"select","preference":"custom","pickedPath":"C:me3.exe"}),
        json!({"op":"status","extra":"unexpected"}),
    ] {
        assert!(engine(root, op).is_err());
    }
    assert!(root.read_dir().unwrap().next().is_none());
    let settings = root.join("Games/elden-ring/engine-options.json");
    file(&settings, "not json");
    assert!(engine(root, json!({"op":"select","preference":"yafsml"}))
        .unwrap_err()
        .contains("preserved"));
    assert_eq!(fs::read_to_string(settings).unwrap(), "not json");
}

#[test]
fn custom_game_uses_base_engine_mapping_and_explicit_path() {
    let dir = fixture();
    let root = dir.path();
    let game = format!("custom-{PROFILE}");
    let path = root.join("LocalGame.exe");
    file(&path, "inert");
    let request = json!({"op":"preview","gameId":game,"baseGame":"ds3","gameExe":"LocalGame.exe","gamePath":path,"mode":"custom"});
    let me3 = engine(root, request.clone()).unwrap();
    assert_eq!(me3["args"][4], "ds3");
    engine(
        root,
        json!({"op":"select","gameId":game,"baseGame":"ds3","preference":"yafsml"}),
    )
    .unwrap();
    let yaf = engine(root, request).unwrap();
    assert_eq!(yaf["args"][1], "darksouls3");
    assert_eq!(yaf["args"][7], json!(path));
}

#[test]
fn yafsml_refuses_incompatible_options_and_preserves_previous_run() {
    let dir = fixture();
    let root = dir.path();
    let profile = root.join("source.me3");
    file(&root.join("lib/test.dll"), "a");
    let request = json!({"op":"plan","profilePath":profile});
    engine(root, json!({"op":"select","preference":"yafsml"})).unwrap();
    file(&profile, &me3_profile("eldenring"));
    let first = engine(root, request.clone()).unwrap();
    let existing = plan_text(&first);
    for entry in [
        "start_online=true",
        "savefile='../illegal.sl2'",
        "savefile_exts=['.co2']",
        "debug_properties={Example=true}",
        "future_option=true",
        "[[natives]]\npath='lib/test.dll'\nfinalizer='Shutdown'",
        "[[natives]]\npath='lib/test.dll'\nload_early=true\ninitializer={delay={ms=200}}",
        "[[natives]]\npath='lib/test.dll'\ninitializer={function='Start|early'}",
        "[[natives]]\npath='lib/test.dll'\nload_after=[{id='absent.dll',optional=false}]",
        "[[packages]]\npath='../does-not-exist'",
        "[[packages]]\npath='//host/share/remote'",
        "[[supports]]\ngame='sekiro'",
        "[[packages]]\npath='lib'\nid='a'\nload_before=[{id='a',optional=false}]",
    ] {
        let source = format!("profileVersion='v1'\n{entry}\n");
        file(&profile, &source);
        assert!(engine(root, request.clone()).is_err(), "{entry}");
        assert_eq!(plan_text(&first), existing);
        assert_eq!(fs::read_to_string(&profile).unwrap(), source);
    }
    file(&profile, &me3_profile("eldenring"));
    for flags in [
        vec!["--online"],
        vec!["--unexpected"],
        vec!["--exe", "C:/other.exe"],
        vec!["--game", "nightreign"],
        vec!["--profile", "other.me3"],
    ] {
        let mut args = vec![
            "launch",
            "--game",
            "elden-ring",
            "-p",
            profile.to_str().unwrap(),
        ];
        args.extend(flags);
        assert!(engine(
            root,
            json!({"op":"preview","profilePath":profile,"args":args})
        )
        .is_err());
    }
}

#[test]
fn bad_pack_inputs_do_not_write_configuration() {
    let dir = fixture();
    let root = dir.path();
    let pack = root.join("YAFSML.ini");
    file(&root.join("a.dll"), "a");
    file(&root.join("b.dll"), "b");
    for source in [
        "[dll]\na=a.dll|after,b\nb=b.dll|after,a",
        "[dll]\na=a.dll|delay,33|early",
        "[dll]\na=a.dll|after,absent",
        "[dll]\na=a.dll|data_ready\nb=b.dll|early|after,a",
        "[dll]\na=a.dll|unexpected",
        "[dll]\na=a.dll\na=b.dll",
        "[dll]\na=a.dll\n[patch]\nreplace_save_filename=../base.sl2",
        "game=nightreign\n[dll]\na=a.dll",
        "[other]\nunhandled=1",
        "[dll]\nvalue=a.dll:Bad|escaped",
        "[mod]\na=missing.zip:../../escape",
        "[mod]\na=mod.zip:/a/../b",
        "[mod]\na=C:relative",
        "[mod]\na=//host/share",
        "[mod]\na=NUL",
        "[dll]\na=a.dll:Function\r\nx=..\\missing.dll",
    ] {
        file(&pack, source);
        assert!(
            engine(root, json!({"op":"bind","pickedPath":pack})).is_err(),
            "{source}"
        );
        assert!(!root.join("Games").exists());
    }
    file(&pack, &"A".repeat(2 * 1024 * 1024 + 1));
    assert!(engine(root, json!({"op":"bind","pickedPath":pack})).is_err());
}

#[test]
fn bundled_hashes_and_runtime_loader_cannot_be_substituted() {
    let dir = fixture();
    let root = dir.path();
    let dummy = root.join("resources");
    for entry in [
        "bin/me3.exe",
        "bin/me3-launcher.exe",
        "bin/me3_mod_host.dll",
    ] {
        file(&dummy.join("engines/me3").join(entry), "tampered");
    }
    let check = dispatch(root, &dummy, json!({"gameId":"elden-ring","op":"status"})).unwrap();
    assert!(check["selected"].is_null());
    assert!(dispatch(root, &dummy, json!({"gameId":"elden-ring","op":"plan"})).is_err());
    engine(root, json!({"op":"select","preference":"yafsml"})).unwrap();
    let plan = engine(root, json!({"op":"plan"})).unwrap();
    let dll = Path::new(plan["args"][5].as_str().unwrap());
    assert!(dll.starts_with(root));
    file(dll, "substituted runtime loader");
    assert!(engine(root, json!({"op":"plan"}))
        .unwrap_err()
        .contains("Runtime loader"));
    assert_eq!(
        fs::read_to_string(dll).unwrap(),
        "substituted runtime loader"
    );
}

#[test]
fn package_switch_does_not_fall_back_to_a_missing_me3() {
    let dir = fixture();
    let root = dir.path();
    let check = engine(
        root,
        json!({"op":"status","me3Path":root.join("selected/me3.exe")}),
    )
    .unwrap();
    assert!(check["selected"].is_null());
    assert!(check["error"].is_string());
    let manual = engine(
        root,
        json!({"op":"select","preference":"me3","me3Path":root.join("selected/me3.exe")}),
    )
    .unwrap();
    assert!(manual["selected"].is_string());
    assert_eq!(manual["source"], "bundled");
}

#[test]
fn pack_overlay_restores_pinned_local_engine_and_rechecks_it_on_unlink() {
    let temp = fixture();
    let root = temp.path();
    let pack = root.join("pack/YAFSML.ini");
    file(&pack, "game=eldenring\n[mod]\na=assets\n");
    file(&root.join("pack/assets/regulation.bin"), "asset");
    for name in [
        "me3.exe",
        "me3-launcher.exe",
        "me3_mod_host.dll",
        "YAFSML.exe",
        "YAFSML.dll",
    ] {
        file(&root.join("local").join(name), "not executed");
    }
    for (preference, name, source) in [
        ("me3", "me3.exe", "bundled"),
        ("custom", "YAFSML.exe", "custom"),
        ("custom", "me3.exe", "bundled"),
    ] {
        let exe = root.join("local").join(name);
        let before = engine(
            root,
            json!({"op":"select","preference":preference,"pickedPath":exe}),
        )
        .unwrap();
        let bound = engine(root, json!({"op":"bind","pickedPath":pack})).unwrap();
        assert_eq!(bound["engine"], "yafsml");
        assert_eq!(bound["source"], source);
        assert_eq!(bound["preference"], preference);
        assert_eq!(engine(root, json!({"op":"unbind"})).unwrap(), before);
    }
    engine(root, json!({"op":"bind","pickedPath":pack})).unwrap();
    file(&root.join("local/me3_mod_host.dll"), "changed");
    let after = engine(root, json!({"op":"unbind"})).unwrap();
    assert_eq!(after["preference"], "custom");
    assert!(after["selected"].is_null());
    assert!(after["error"].is_string());
    assert!(after["packPath"].is_null());
}
