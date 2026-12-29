use nmodm_vault::dispatch;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::{tempdir, TempDir};

const GAME: &str = "elden-ring";
const NAME: &str = "星火";
const MANAGED: &str = "1edb6d60-4645-4473-8b12-ef206f680e54";
const PRESET: &str = "d129adc1-1d83-4f8b-a290-d29677e393a9";
struct Library {
    root: TempDir,
    ws: PathBuf,
    mods: PathBuf,
    game: &'static str,
}
fn write(p: impl AsRef<Path>, text: impl AsRef<[u8]>) {
    fs::create_dir_all(p.as_ref().parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}
fn text(p: impl AsRef<Path>) -> String {
    fs::read_to_string(p).unwrap()
}
fn value(p: impl AsRef<Path>) -> Value {
    serde_json::from_str(&text(p)).unwrap()
}
impl Library {
    fn new(game: &'static str) -> Self {
        let root = tempdir().unwrap();
        let ws = root.path().join("Games").join(game);
        let mods = if game == "nightreign" {
            root.path()
        } else {
            &ws
        }
        .join("Mods");
        Self {
            root,
            ws,
            mods,
            game,
        }
    }
    fn send(&self, mut req: Value) -> Result<Value, String> {
        req["gameId"] = json!(self.game);
        req["modsPath"] = json!(self.mods);
        dispatch(self.root.path(), req)
    }
    fn list(&self) -> Value {
        self.send(json!({"action":"list"})).unwrap()
    }
    fn action(&self, mut req: Value) -> Result<Value, String> {
        req["revision"] = self.list()["revision"].clone();
        self.send(req)
    }
    fn update(&self, mut req: Value) -> Result<Value, String> {
        req["action"] = json!("inspect");
        let plan = self.send(req.clone())?;
        req["revision"] = plan["revision"].clone();
        req["variant"] = plan["variant"].clone();
        req["action"] = json!("install");
        self.send(req)
    }
    fn package(&self, name: &str, choices: &[&str]) -> PathBuf {
        let dir = self.root.path().join("下载").join(name);
        for choice in choices {
            let dest = dir.join(format!("{name}-release")).join(choice);
            write(dest.join("mods/parts/hero.dcx"), format!("{name}-{choice}"));
            write(dest.join("加载器.dll"), "file fixture");
            write(
                dest.join("UI.ini"),
                "\u{feff}[UI]\r\nColor=original ; new\r\n",
            );
        }
        dir
    }
}

#[test]
fn install_switch_rule_drift_restore_and_stale_revision() {
    let lib = Library::new(GAME);
    let old = lib.package("第一版", &["Low", "Ultra"]);
    let old_req = json!({"source":old,"name":NAME,"variant":"Ultra","version":"1.0","remember":true,"merge":true});
    let result = lib.update(old_req).unwrap();
    assert_eq!(result["variants"], json!(["Low", "Ultra"]));
    assert_eq!(result["replaces"], false);
    assert!(!lib.ws.join("mods-state.json").exists());
    assert!(!lib.ws.join("default.me3").exists());
    let live = lib.mods.join(NAME);
    let path = live.join("parts/hero.dcx");
    assert_eq!(text(&path), "第一版-Ultra");
    let config = live.join("UI.ini");
    write(&config, "[UI]\nColor=custom\nLegacy=1");
    let new = lib.package("第二版", &["Low", "Ultra"]);
    let inspect = json!({"action":"inspect","source":new,"name":NAME});
    let plan = lib.send(inspect.clone()).unwrap();
    assert_eq!(plan["variant"], "Ultra");
    assert_eq!(plan["configs"], json!(["UI.ini"]));
    assert_eq!(plan["remembered"], true);
    assert_eq!(plan["merge"], true);
    let stale = json!({"action":"install","source":new,"name":NAME,"revision":plan["revision"],"variant":"Low"});
    assert!(lib.send(stale).is_err());
    let result = lib
        .update(json!({"source":new,"name":NAME,"version":"2.0"}))
        .unwrap();
    assert_eq!(result["merged"], 1);
    assert_eq!(text(&config), "\u{feff}[UI]\r\nColor=custom ; new\r\n");
    assert_eq!(text(&path), "第二版-Ultra");
    let list = lib.list();
    assert_eq!(list["installed"][0]["version"], "2.0");
    assert_eq!(list["backups"][0]["version"], "1.0");
    let switch = json!({"action":"switch","name":NAME,"id":list["backups"][0]["id"],"revision":list["revision"]});
    lib.send(switch.clone()).unwrap();
    assert!(lib.send(switch).is_err());
    assert_eq!(text(&path), "第一版-Ultra");
    assert_eq!(text(&config), "[UI]\nColor=custom\nLegacy=1");
    assert_eq!(lib.list()["backups"][0]["version"], "2.0");
    let third = lib.package("第三版", &["Low", "Medium"]);
    let drift = lib
        .send(json!({"source":third,"name":NAME,"action":"inspect"}))
        .unwrap();
    assert_eq!(drift["drift"], true);
    assert_eq!(drift["remembered"], false);
    lib.action(json!({"action":"forget","name":NAME})).unwrap();
    assert_eq!(lib.list()["rules"], json!([]));
    lib.action(json!({"action":"remove","name":NAME})).unwrap();
    assert!(!path.exists());
    let after = lib.list();
    assert_eq!(after["installed"], json!([]));
    let backups = after["backups"].as_array().unwrap();
    assert_eq!(backups.len(), 2);
    let second = backups.iter().find(|x| x["version"] == "2.0").unwrap();
    lib.action(json!({"action":"restore","name":NAME,"id":second["id"]}))
        .unwrap();
    assert_eq!(text(&path), "第二版-Ultra");
}

fn state(name: &str, dll: &str) -> Value {
    json!({"packages":[{"enabled":true,"id":name,"source":name,"isExternal":false},
                        {"enabled":true,"id":"Other","source":"Other","loadAfter":[{"id":name,"optional":true}],"isExternal":false}],
         "natives":[{"enabled":true,"path":format!("{name}/{dll}"),"isExternal":false},
                    {"enabled":true,"path":"Other/Other.dll","loadBefore":[{"id":dll,"optional":false}],"isExternal":false}]})
}
fn rendered(name: &str, dll: &str) -> String {
    format!("profileVersion = \"v1\"\nstart_online = false\n\n[[supports]]\ngame = \"eldenring\"\n\n[[packages]]\nid = \"{name}\"\npath = \"Mods/{name}\"\n\n[[packages]]\nid = \"Other\"\npath = \"Mods/Other\"\nload_after = [{{ id = \"{name}\", optional = true }}]\n\n[[natives]]\npath = \"Mods/{name}/{dll}\"\n\n[[natives]]\npath = \"Mods/Other/Other.dll\"\nload_before = [{{ id = \"{dll}\", optional = false }}]\n")
}
fn write_profiles(lib: &Library) {
    write(
        lib.ws.join("mods-state.json"),
        state(NAME, "old.dll").to_string(),
    );
    write(lib.ws.join("default.me3"), rendered(NAME, "old.dll"));
    let index = json!({"gameId":lib.game,"version":1,"activeId":"default","profiles":[{"id":MANAGED,"name":"协作"}]});
    write(lib.ws.join("profiles/index.json"), index.to_string());
    write(lib.ws.join(format!("profiles/{MANAGED}.me3")),format!("\u{feff}# keep\r\n[[packages]]\r\nid = \"custom-id\"\r\npath = \"../Mods/{NAME}\" # keep\r\n[[natives]]\r\npath = \"../Mods/{NAME}/old.dll\"\r\n"));
    let preset = json!({"name":"预设","modsRoot":lib.mods,"state":state(NAME,"old.dll")});
    write(
        lib.ws.join(format!("presets/{PRESET}.json")),
        preset.to_string(),
    );
    let external = json!({"natives":{"old.dll":lib.mods.join(NAME).join("old.dll")},"native_comments":{"old.dll":"kept"}});
    write(lib.mods.join("external_mods.json"), external.to_string());
}

#[test]
fn rename_keeps_state_toml_profiles_presets_and_backup_references_consistent() {
    let lib = Library::new(GAME);
    for i in 1..=2 {
        let folder = lib.root.path().join(i.to_string());
        write(folder.join("parts/x.dcx"), format!("version-{i}"));
        write(folder.join("old.dll"), "fixture");
        lib.update(json!({"source":folder,"name":NAME,"remember":true,"version":i.to_string()}))
            .unwrap();
    }
    write_profiles(&lib);
    assert!(lib.action(json!({"action":"remove","name":NAME})).is_err());
    let next = "新星";
    let result = lib
        .action(json!({"action":"rename","name":NAME,"nextName":next}))
        .unwrap();
    assert_eq!(result["updated"], 5);
    assert_eq!(
        value(lib.ws.join("mods-state.json")),
        state(next, "old.dll")
    );
    assert_eq!(text(lib.ws.join("default.me3")), rendered(next, "old.dll"));
    let profile = text(lib.ws.join(format!("profiles/{MANAGED}.me3")));
    assert!(profile.starts_with("\u{feff}# keep\r\n"));
    assert!(profile.contains("id = \"custom-id\"\r\n"));
    assert!(profile.contains("path = \"../Mods/新星\" # keep\r\n"));
    assert!(profile.contains("path = \"../Mods/新星/old.dll\""));
    assert_eq!(
        value(lib.ws.join(format!("presets/{PRESET}.json")))["state"],
        state(next, "old.dll")
    );
    assert_eq!(
        value(lib.mods.join("external_mods.json"))["natives"]["old.dll"],
        json!(lib.mods.join(next).join("old.dll"))
    );
    let list = lib.list();
    for key in ["installed", "backups", "rules"] {
        assert_eq!(list[key][0]["name"], next);
    }
    assert!(!lib.mods.join(NAME).exists());
    lib.action(json!({"action":"switch","name":next,"id":list["backups"][0]["id"]}))
        .unwrap();
    assert_eq!(text(lib.mods.join(next).join("parts/x.dcx")), "version-1");
}

#[test]
fn rename_updates_nested_path_ids_and_dependencies_but_preserves_custom_ids() {
    let lib = Library::new(GAME);
    for child in ["Easy", "Hard", "UI"] {
        write(
            lib.mods.join("Trials").join(child).join("parts/x.dcx"),
            child,
        );
    }
    let state = lib.ws.join("mods-state.json");
    let profile = lib.ws.join("default.me3");
    write(
        &state,
        json!({"packages":[
        {"id":"Trials/Easy","source":"Trials/Easy","enabled":true},
        {"id":"Trials\\Hard","source":"Trials\\Hard","enabled":false},
        {"id":"Trials/Interface","source":"Trials/UI","enabled":true,
         "loadAfter":[{"id":"Trials/Easy","optional":true}],"loadBefore":["Trials\\Hard"]},
    ],"natives":[]})
        .to_string(),
    );
    let original = r#"[[packages]]
id = "Trials/Easy"
path = "Mods/Trials/Easy"

[[packages]]
id = "Trials/Interface" # User label
path = "Mods/Trials/UI"
load_after = [{ id = "Trials/Easy", optional = true }]
"#;
    write(&profile, original);
    lib.action(json!({"action":"rename","name":"Trials","nextName":"多难度"}))
        .unwrap();
    let data = value(&state);
    let packages = &data["packages"];
    assert_eq!(packages[0]["id"], "多难度/Easy");
    assert_eq!(packages[1]["id"], "多难度\\Hard");
    assert_eq!(packages[2]["id"], "Trials/Interface");
    assert_eq!(packages[2]["source"], "多难度/UI");
    assert_eq!(packages[2]["loadAfter"][0]["id"], "多难度/Easy");
    assert_eq!(packages[2]["loadBefore"][0], "多难度\\Hard");
    assert_eq!(
        text(&profile),
        original
            .replace("Trials/Easy", "多难度/Easy")
            .replace("Trials/UI", "多难度/UI")
    );
}

#[test]
fn unique_dll_replacement_updates_dependencies_ambiguous_removal_aborts() {
    let lib = Library::new(GAME);
    write(lib.mods.join(NAME).join("old.dll"), "original");
    write(lib.mods.join(NAME).join("parts/x.dcx"), "original");
    write_profiles(&lib);
    let replacement = lib.root.path().join("replacement");
    write(replacement.join("parts/x.dcx"), "replacement");
    write(replacement.join("new.dll"), "new dll");
    write(replacement.join("extra.dll"), "extra dll");
    let req = json!({"source":replacement,"name":NAME});
    let err = lib.update(req.clone()).unwrap_err();
    assert!(err.contains("missing DLL"), "{err}");
    assert_eq!(text(lib.mods.join(NAME).join("old.dll")), "original");
    assert_eq!(text(lib.ws.join("default.me3")), rendered(NAME, "old.dll"));
    fs::remove_file(replacement.join("extra.dll")).unwrap();
    lib.update(req).unwrap();
    assert_eq!(text(lib.ws.join("default.me3")), rendered(NAME, "new.dll"));
    assert_eq!(
        value(lib.ws.join("mods-state.json")),
        state(NAME, "new.dll")
    );
    let external = value(lib.mods.join("external_mods.json"));
    assert_eq!(external["native_comments"]["new.dll"], "kept");
    assert!(external["natives"].get("old.dll").is_none());
    let old = &lib.list()["backups"][0];
    lib.action(json!({"action":"switch","name":NAME,"id":old["id"]}))
        .unwrap();
    assert_eq!(text(lib.ws.join("default.me3")), rendered(NAME, "old.dll"));
    assert_eq!(
        value(lib.ws.join("mods-state.json")),
        state(NAME, "old.dll")
    );
}

#[test]
fn nightreign_legacy_paths_and_case_aliases() {
    let lib = Library::new("nightreign");
    write(lib.mods.join(NAME).join("parts/x.dcx"), "original");
    let preset = lib.mods.join("list/预设.me3");
    let doc = format!("[[packages]]\nid = \"custom\"\npath = \"../Mods/{NAME}\"\n");
    write(&preset, &doc);
    write(lib.mods.join("current.me3"), doc.replace("../Mods/", "./"));
    write(lib.root.path().join("me3p/config.toml"), &doc);
    lib.action(json!({"action":"rename","name":NAME,"nextName":"MOD.2"}))
        .unwrap();
    assert_eq!(text(&preset), doc.replace(NAME, "MOD.2"));
    assert_eq!(
        text(lib.mods.join("current.me3")),
        doc.replace("../Mods/", "./").replace(NAME, "MOD.2")
    );
    assert_eq!(
        text(lib.root.path().join("me3p/config.toml")),
        doc.replace(NAME, "MOD.2")
    );
    assert!(lib
        .action(json!({"action":"rename","name":"MOD.2","nextName":"mod.2"}))
        .is_err());
}

#[test]
fn isolated_custom_mod_root_disabled_install_and_legacy_backup() {
    let mut lib = Library::new(GAME);
    let standard = lib.mods.clone();
    write(standard.join(NAME).join("old.dll"), "untouched");
    write_profiles(&lib);
    lib.mods = lib.root.path().join("游戏资源库");
    fs::create_dir_all(&lib.mods).unwrap();
    let old = "60bfa2d1-383f-4439-9dae-9779c69ca43e";
    write(
        lib.mods
            .join(".nmodm/mod-backups")
            .join(old)
            .join(NAME)
            .join("old.dll"),
        "legacy",
    );
    let plan = lib.list();
    assert_eq!(plan["backups"][0]["id"], old);
    lib.action(json!({"action":"restore","name":NAME,"id":old}))
        .unwrap();
    assert_eq!(text(lib.mods.join(NAME).join("old.dll")), "legacy");
    lib.action(json!({"action":"rename","name":NAME,"nextName":"隔离"}))
        .unwrap();
    assert_eq!(
        value(lib.ws.join("mods-state.json")),
        state(NAME, "old.dll")
    );
    assert_eq!(text(standard.join(NAME).join("old.dll")), "untouched");
    assert_eq!(text(lib.mods.join("隔离/old.dll")), "legacy");
}

#[test]
fn loose_files_config_staleness_and_invalid_destinations() {
    let lib = Library::new(GAME);
    let first = lib.root.path().join("hero.dcx");
    let second = lib.root.path().join("shield.dcx");
    write(&first, "hero");
    write(&second, "shield");
    let req = json!({"source":first,"group":[first,second],"name":NAME});
    let result = lib.update(req).unwrap();
    assert_eq!(result["files"], 2);
    let live = lib.mods.join(NAME);
    let json_path = live.join("control/settings.json");
    let key = format!("{NAME}/control/settings.json");
    let original = "\u{feff}{\r\n  \"x\": 1\r\n}\r\n";
    write(&json_path, original);
    let current = lib.send(json!({"action":"config","name":key})).unwrap();
    let mut request =
        json!({"action":"config-save","name":key,"version":current["version"],"content":"{"});
    assert!(lib.send(request.clone()).is_err());
    assert_eq!(text(&json_path), original);
    request["content"] = json!("{\n  \"x\": 2\n}\n");
    let result = lib.send(request.clone()).unwrap();
    assert_ne!(result["version"], current["version"]);
    assert!(lib.send(request).is_err());
    assert_eq!(text(&json_path), original.replace('1', "2"));
    assert_eq!(text(live.join("control/settings.json.nmodm.bak")), original);
    let files = lib.send(json!({"action":"files","name":NAME})).unwrap();
    assert_eq!(files["files"].as_array().unwrap().len(), 3);
    assert_eq!(files["files"][0]["config"], true);
    for malicious in [
        "../mods-state.json",
        "./settings.json",
        ".nmodm/rules.json",
        "x/.nmodm-nexus.json",
        "d:/x.json",
        "x/file.ini:foo",
        "x/./a.json",
    ] {
        assert!(lib
            .send(json!({"action":"config","name":malicious}))
            .is_err());
    }
    for name in [
        "..",
        "CON.txt",
        "NUL",
        "LPT1",
        "list",
        "x:1",
        "external_mods.json",
        "current.me3",
        "a\\b",
        "a/b",
        ".hidden",
        "foo.",
    ] {
        assert!(lib
            .send(json!({"action":"inspect","name":name,"source":first}))
            .is_err());
    }
}

#[test]
fn revision_tracks_existing_files_and_rejects_unrecognized_folder() {
    let lib = Library::new(GAME);
    let src = lib.root.path().join("shield.dcx");
    write(&src, "original");
    let foreign = lib.mods.join(NAME);
    write(foreign.join("personal.txt"), "unrelated");
    let request = json!({"action":"inspect","source":src,"name":NAME});
    assert!(lib.send(request.clone()).is_err());
    write(foreign.join("shield.dcx"), "first");
    let plan = lib.send(request).unwrap();
    write(foreign.join("shield.dcx"), "another version");
    let stale = json!({"action":"install","source":src,"name":NAME,"revision":plan["revision"]});
    assert!(lib.send(stale).is_err());
    assert_eq!(text(foreign.join("personal.txt")), "unrelated");
    assert_eq!(text(foreign.join("shield.dcx")), "another version");
}

#[test]
fn nightreign_custom_preset_references_follow_only_their_real_mod_root() {
    let mut lib = Library::new("nightreign");
    let standard = lib.mods.clone();
    lib.mods = lib.root.path().join("custom shelf");
    let main = standard.join("list/default.me3");
    let local = lib.mods.join("list/自定义.me3");
    let doc = "# keep me\n[[natives]]\npath = \"../Hero/Bridge.dll\"\n";
    write(standard.join("Hero/Bridge.dll"), "default");
    write(lib.mods.join("Hero/Bridge.dll"), "old");
    write(&main, doc);
    write(&local, doc);
    let short = lib.mods.join("list/short.me3");
    write(&short, doc.replace("../", ""));
    let impact = lib.send(json!({"action":"impact","name":"Hero"})).unwrap();
    assert_eq!(impact["references"], json!(["short.me3", "自定义.me3"]));
    let source = lib.root.path().join("download/Hero");
    write(source.join("Next.dll"), "replacement");
    lib.update(json!({"source":source, "name":"Hero"})).unwrap();
    assert_eq!(text(&local), doc.replace("Bridge.dll", "Next.dll"));
    assert_eq!(
        text(&short),
        doc.replace("../", "").replace("Bridge.dll", "Next.dll")
    );
    assert_eq!(text(&main), doc);
    let id = lib.list()["backups"][0]["id"].clone();
    lib.action(json!({"action":"switch","name":"Hero","id":id}))
        .unwrap();
    assert_eq!(text(&local), doc);
    assert_eq!(text(&short), doc.replace("../", ""));
    lib.action(json!({"action":"rename","name":"Hero","nextName":"Renamed"}))
        .unwrap();
    assert_eq!(text(&local), doc.replace("Hero", "Renamed"));
    assert_eq!(text(&main), doc);
    assert_eq!(text(standard.join("Hero/Bridge.dll")), "default");
}

#[cfg(windows)]
#[test]
fn action_uses_catalog_case_when_profile_spelling_differs() {
    let lib = Library::new("nightreign");
    write(lib.mods.join("BlueSky/parts/Hat.dcx"), "hat");
    let impact = lib
        .send(json!({"action":"impact","name":"bluesky"}))
        .unwrap();
    lib.action(json!({"action":"remove","name":"bluesky","impactRevision":impact["revision"]}))
        .unwrap();
    let saved = lib.list()["backups"][0].clone();
    assert_eq!(saved["name"], "BlueSky");
    lib.action(json!({"action":"restore","name":saved["name"],"id":saved["id"]}))
        .unwrap();
    assert_eq!(text(lib.mods.join("BlueSky/parts/Hat.dcx")), "hat");
}

#[test]
fn backup_case_follows_the_real_source_for_switch_restore_and_rename() {
    for operation in ["switch", "restore", "rename"] {
        let lib = Library::new("nightreign");
        write(lib.mods.join("Foo/parts/gear.dcx"), "first");
        lib.action(json!({"action":"remove","name":"Foo"})).unwrap();
        let saved = lib.list()["backups"][0].clone();
        let source = lib.root.path().join("second");
        write(source.join("parts/gear.dcx"), "second");
        lib.update(json!({"source":source,"name":"foo"})).unwrap();
        assert_eq!(lib.list()["installed"][0]["name"], "foo");
        assert!(lib
            .action(json!({"action":"switch","name":"Unrelated","id":saved["id"]}))
            .is_err());
        let backup = lib
            .ws
            .join("mod-backups")
            .join(saved["id"].as_str().unwrap());
        if operation == "rename" {
            lib.action(json!({"action":"rename","name":"foo","nextName":"Bar"}))
                .unwrap();
            assert_eq!(text(lib.mods.join("Bar/parts/gear.dcx")), "second");
            assert_eq!(lib.list()["backups"][0]["name"], "Bar");
            assert_eq!(text(backup.join("Bar/parts/gear.dcx")), "first");
        } else {
            if operation == "restore" {
                lib.action(json!({"action":"remove","name":"foo"})).unwrap();
            }
            lib.action(json!({"action":operation,"name":"foo","id":saved["id"]}))
                .unwrap();
            let after = lib.list();
            assert_eq!(after["installed"][0]["name"], "foo");
            assert_eq!(text(lib.mods.join("foo/parts/gear.dcx")), "first");
            assert_eq!(after["backups"].as_array().unwrap().len(), 1);
            assert_eq!(after["backups"][0]["name"], "foo");
            assert!(!backup.exists());
            let other = after["backups"][0]["id"].clone();
            lib.action(json!({"action":"switch","name":"foo","id":other}))
                .unwrap();
            assert_eq!(text(lib.mods.join("foo/parts/gear.dcx")), "second");
        }
    }
}

#[test]
fn external_profile_edit_during_copy_requires_fresh_consent() {
    let lib = Library::new(GAME);
    let live = lib.mods.join(NAME).join("old.dll");
    write(&live, "old");
    let dir = lib.root.path().join("new");
    write(dir.join("new.dll"), "replacement");
    let file = lib.ws.join("mods-state.json");
    let mut state = state(NAME, "old.dll");
    write(&file, state.to_string());
    let plan = lib
        .send(json!({"action":"inspect","name":NAME,"source":dir}))
        .unwrap();
    state["natives"][0]["optional"] = json!(true);
    let new_doc = state.to_string();
    let req = json!({"action":"install","name":NAME,"source":dir,"gameId":GAME,
        "revision":plan["revision"],"variant":plan["variant"]});
    let mut edited = false;
    let result =
        nmodm_vault::dispatch_with_progress(lib.root.path(), req, &mut |phase, _, done, total| {
            if !edited && phase == "copy" && done > 0 && done == total {
                write(&file, &new_doc);
                edited = true;
            }
            Ok(())
        });
    assert!(edited);
    assert!(result.unwrap_err().contains("references changed"));
    assert_eq!(text(&file), new_doc);
    assert_eq!(text(&live), "old");
    assert!(!live.with_file_name("new.dll").exists());
    assert_eq!(lib.list()["backups"], json!([]));
    assert!(!lib.ws.join("mod-vault/pending.json").exists());
}

#[test]
fn impact_tracks_disabled_references_same_labels_and_legacy_links() {
    let lib = Library::new(GAME);
    let impact = || lib.send(json!({"action":"impact","name":NAME})).unwrap();
    let empty = impact();
    let file = lib.ws.join("profiles/index.json");
    let entry = |id: &str| json!({"gameId":GAME,"version":1,"activeId":"default","profiles":[{"id":id,"name":"same"}]});
    for id in [MANAGED, PRESET] {
        write(
            lib.ws.join(format!("profiles/{id}.me3")),
            format!("[[packages]]\nid='hero'\npath='../Mods/{NAME}'\nenabled=false\n"),
        );
    }
    write(&file, entry(MANAGED).to_string());
    let first = impact();
    assert_eq!(first["references"], empty["references"]);
    assert_ne!(first["revision"], empty["revision"]);
    write(&file, entry(PRESET).to_string());
    let second = impact();
    assert_ne!(first["revision"], second["revision"]);
    let external = lib.mods.join("external_mods.json");
    write(
        &external,
        json!({"natives":{"legacy.dll":lib.mods.join(NAME).join("legacy.dll")}}).to_string(),
    );
    let third = impact();
    assert_ne!(second["revision"], third["revision"]);
    write(
        lib.ws.join("default.me3"),
        "[[packages]]\nid='other'\npath='Mods/Other'\n",
    );
    assert_eq!(impact()["revision"], third["revision"]);
}

#[test]
fn nightreign_impact_follows_authoritative_profile_over_stale_cache() {
    let lib = Library::new("nightreign");
    let path = lib.root.path().join("me3p/config.toml");
    write(
        &path,
        format!("[[packages]]\nid='hero'\npath='../Mods/{NAME}'\n"),
    );
    write(
        lib.root.path().join("me3p/mods-state.json"),
        r#"{"packages":[],"natives":[]}"#,
    );
    let impact = lib.send(json!({"action":"impact","name":NAME})).unwrap();
    assert_eq!(impact["active"], true);
}

#[test]
fn changing_the_saved_rule_after_review_stops_install_and_forget() {
    for action in ["forget", "install"] {
        let lib = Library::new(GAME);
        let old = lib.package("第一版", &["Low", "Ultra"]);
        lib.update(json!({"name":NAME,"source":old,"variant":"Low","remember":true}))
            .unwrap();
        let path = lib.ws.join("mod-vault/rules.json");
        let mut changed = value(&path);
        changed[NAME]["variant"] = json!("Ultra");
        let req = if action == "forget" {
            json!({"action":action,"gameId":GAME,"name":NAME,"revision":lib.list()["revision"]})
        } else {
            let new = lib.package("第二版", &["Low", "Ultra"]);
            let plan = lib
                .send(json!({"action":"inspect","name":NAME,"source":new}))
                .unwrap();
            assert_eq!(plan["variant"], "Low");
            json!({"action":action,"gameId":GAME,"name":NAME,"source":new,
                   "revision":plan["revision"],"variant":plan["variant"]})
        };
        let mut edited = false;
        let result =
            nmodm_vault::dispatch_with_progress(lib.root.path(), req, &mut |phase, _, _, _| {
                if phase == "commit" {
                    write(&path, changed.to_string());
                    edited = true;
                }
                Ok(())
            });
        let error = result.unwrap_err();
        assert!(
            edited && error.contains("Install rule"),
            "{action}: {error}"
        );
        assert_eq!(value(&path), changed);
        assert_eq!(
            text(lib.mods.join(NAME).join("parts/hero.dcx")),
            "第一版-Low"
        );
        assert!(!lib.ws.join("mod-vault/pending.json").exists());
        let backups = lib.list()["backups"].as_array().unwrap().len();
        if action == "install" {
            assert!(error.contains("retained in backups"));
            assert_eq!(backups, 1);
        } else {
            assert_eq!(backups, 0);
        }
    }
}

#[test]
fn catalog_reads_optional_metadata_only_from_the_mod_root() {
    let lib = Library::new(GAME);
    let live = lib.mods.join(NAME);
    write(live.join("parts/shared.dcx"), "common");
    let version = r#"{"schema":1,"version":"2.0"}"#;
    let nexus = r#"{"domain":"eldenring","id":"15","version":"1.0"}"#;
    write(live.join("parts/.nmodm-version.json"), version);
    write(live.join("parts/.nmodm-nexus.json"), nexus);
    let item = || lib.list()["installed"][0].clone();
    assert_eq!(item()["version"], "");
    assert!(item()["nexus"].is_null());

    write(live.join(".nmodm-nexus.json"), nexus);
    assert_eq!(item()["version"], "1.0");
    write(live.join(".nmodm-version.json"), version);
    let combined = item();
    assert_eq!(combined["version"], "2.0");
    assert_eq!(combined["nexus"]["id"], "15");
    fs::remove_file(live.join(".nmodm-nexus.json")).unwrap();
    assert!(item()["nexus"].is_null());
    assert_eq!(item()["version"], "2.0");
}

#[test]
fn catalog_keeps_rule_warnings_in_history_and_ignores_nested_game_data() {
    let lib = Library::new(GAME);
    let live = lib.mods.join(NAME);
    write(live.join("parts/shared.dcx"), "common");
    write(live.join("parts/data/regulation.bin"), "ordinary game data");
    write(live.join("Easy/regulation.bin"), "easy");
    assert_eq!(lib.list()["installed"][0]["multipleRegulations"], false);
    write(live.join("Hard/Regulation.BIN"), "hard");
    assert_eq!(lib.list()["installed"][0]["multipleRegulations"], true);
    lib.action(json!({"action":"remove","name":NAME})).unwrap();
    let list = lib.list();
    assert_eq!(list["backups"][0]["multipleRegulations"], true);
    lib.action(json!({"action":"switch","name":NAME,"id":list["backups"][0]["id"]}))
        .unwrap();
    assert_eq!(lib.list()["installed"][0]["multipleRegulations"], true);
    assert_eq!(text(live.join("Easy/regulation.bin")), "easy");
}

#[test]
fn too_deep_backup_leaves_other_versions_accessible_without_splitting_the_family() {
    let lib = Library::new(GAME);
    let path = lib.ws.join("mod-backups").join(MANAGED).join(NAME);
    let deep = path
        .join("a/".repeat(nmodm_vault::MAX_MOD_DEPTH + 1))
        .join("keep.dcx");
    write(&deep, "keep");
    write(lib.mods.join(NAME).join("old.dcx"), "old");
    write(lib.mods.join("Other/test.dcx"), "other");
    let list = lib.list();
    assert_eq!(list["installed"].as_array().unwrap().len(), 2);
    assert_eq!(list["backups"], json!([]));
    assert_eq!(list["skipped"], json!([{"name":NAME,"id":MANAGED}]));
    assert!(lib
        .action(json!({"action":"switch","name":NAME,"id":MANAGED}))
        .is_err());
    assert!(lib
        .action(json!({"action":"rename","name":NAME,"nextName":"New"}))
        .is_err());
    lib.action(json!({"action":"rename","name":"Other","nextName":"StillAvailable"}))
        .unwrap();
    assert_eq!(text(lib.mods.join("StillAvailable/test.dcx")), "other");
    assert_eq!(text(lib.mods.join(NAME).join("old.dcx")), "old");
    assert_eq!(text(&deep), "keep");
}
