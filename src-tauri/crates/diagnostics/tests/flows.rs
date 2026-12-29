use nmodm_diagnostics::{dispatch, verify_trial};
use serde_json::{json, Value};
use std::{fs, io::Write, path::Path};
use tempfile::TempDir;

fn package(name: &str) -> Value {
    json!({"id":name,"source":name,"enabled":true})
}
fn native(path: &str) -> Value {
    json!({"path":path,"enabled":true})
}
fn ctx(root: &Path) -> Value {
    let mods = root.join("Mods");
    for folder in ["A", "B", "C", "D", "E"] {
        fs::create_dir_all(mods.join(folder)).unwrap();
        fs::write(mods.join(folder).join("base.dcx"), folder).unwrap();
    }
    fs::write(mods.join("A/alpha.dll"), "dll").unwrap();
    fs::write(mods.join("beta.dll"), "dll").unwrap();
    json!({"gameId":"elden-ring","profileId":"default","modsPath":mods,
        "engine":"me3","engineReady":true,"launchMode":"steam",
        "packages":[package("A"),package("B")],"natives":[native("A/alpha.dll")]})
}
fn req(root: &Path, ctx: &Value, action: &str, payload: Value) -> Result<Value, String> {
    dispatch(
        root,
        json!({"action":action,"context":ctx,"payload":payload}),
    )
}
fn pre(root: &Path, ctx: &Value) -> Value {
    req(root, ctx, "preflight", Value::Null).unwrap()
}
fn manifest(root: &Path, ctx: &Value) -> Value {
    req(root, ctx, "manifest", Value::Null).unwrap()
}
fn compare(root: &Path, ctx: &Value, peer: &Value) -> Value {
    req(root, ctx, "compare", Value::String(peer.to_string())).unwrap()
}
fn has(v: &Value, code: &str) -> bool {
    v["issues"]
        .as_array()
        .or_else(|| v["differences"].as_array())
        .unwrap()
        .iter()
        .any(|row| row["code"] == code)
}
fn tmp() -> TempDir {
    tempfile::tempdir().unwrap()
}

#[test]
fn shared_prerequisite_blocks_only_the_inconsistent_actual_order() {
    let dir = tmp();
    let root = dir.path();
    let mut context = ctx(root);
    let mut a = package("A");
    let mut b = package("B");
    a["loadAfter"] = json!([{"id":"C"}]);
    b["loadAfter"] = json!([{"id":"C"}]);
    context["packages"] = json!([a, b, package("C")]);
    let result = pre(root, &context);
    assert_eq!(result["ok"], false, "{result}");
    assert!(has(&result, "engine-order-violation"));
    assert_eq!(result["graph"]["nodes"][1]["rank"], 1);
    assert_eq!(result["graph"]["nodes"][2]["rank"], 2);
    assert_eq!(result["canCompare"], false);
    // A generated runtime copy contains the concrete topology and no declarative rules.
    context["packages"] = json!([package("C"), package("A"), package("B")]);
    let corrected = pre(root, &context);
    assert_eq!(corrected["ok"], true, "{corrected}");
    assert!(!has(&corrected, "engine-order-violation"));
    // A trusted host can keep the rules to display graph edges on a resolved copy.
    context["orderResolved"] = json!(true);
    context["packages"] = json!([package("C"), a, b]);
    let resolved = pre(root, &context);
    assert_eq!(resolved["ok"], true);
    assert_eq!(resolved["graph"]["edges"].as_array().unwrap().len(), 2);
    context["packages"] = json!([b, package("C"), a]);
    assert!(has(&pre(root, &context), "engine-order-violation"));
}

#[test]
fn resolved_profiles_recheck_exact_ids_disabled_and_optional_rules() {
    let dir = tmp();
    let root = dir.path();
    for engine in ["me3", "yafsml"] {
        let mut c = ctx(root);
        c["engine"] = json!(engine);
        c["orderResolved"] = json!(true);
        c["packages"][0]["loadAfter"] = json!([{"id":"b"}]);
        let wrong_case = pre(root, &c);
        assert_eq!(wrong_case["ok"], false);
        assert!(has(&wrong_case, "dependency-case"));
        c["packages"][0]["loadAfter"][0]["optional"] = json!(true);
        let ignored = pre(root, &c);
        assert_eq!(ignored["ok"], true, "{ignored}");
        assert_eq!(ignored["graph"]["edges"], json!([]));

        c["packages"][0]["loadAfter"] = json!([{"id":"B"}]);
        c["packages"][1]["enabled"] = json!(false);
        let default = pre(root, &c);
        assert_eq!(default["ok"], true);
        assert!(has(&default, "disabled-reference"));
        c["profileId"] = json!("abcd1234-abcd-1234-abcd-123456789abc");
        let managed = pre(root, &c);
        assert_eq!(managed["ok"], false);
        assert!(has(&managed, "required-missing"));
        c["packages"][0]["loadAfter"][0]["optional"] = json!(true);
        let skipped = pre(root, &c);
        assert_eq!(skipped["ok"], true);
        assert_eq!(skipped["graph"]["edges"], json!([]));
        c["natives"] = json!([native("A/alpha.dll"), native("beta.dll")]);
        c["natives"][0]["loadBefore"] = json!([{"id":"BETA.DLL"}]);
        assert!(has(&pre(root, &c), "dependency-case"));
    }
}

#[test]
fn resolved_actual_ranks_are_checked_even_with_an_unrelated_error() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    c["orderResolved"] = json!(true);
    c["packages"] = json!([package("A"), package("D"), package("B"), package("C")]);
    c["packages"][1]["loadAfter"] = json!([{"id":"A"},{"id":"B"}]);
    c["packages"][3]["loadAfter"] = json!([{"id":"B"},{"id":"Missing"}]);
    c["natives"] = json!([native("beta.dll"), native("A/alpha.dll")]);
    c["natives"][1]["loadBefore"] = json!([{"id":"beta.dll","optional":true}]);
    let failed = pre(root, &c);
    assert!(has(&failed, "required-missing"));
    let issues = failed["issues"].as_array().unwrap();
    assert_eq!(
        issues
            .iter()
            .filter(|v| v["code"] == "engine-order-violation")
            .count(),
        2,
        "{failed}"
    );
    assert_eq!(failed["graph"]["nodes"][1]["rank"], 2);
    assert_eq!(failed["graph"]["nodes"][1]["status"], "invalid");
    assert_eq!(failed["graph"]["nodes"][4]["status"], "invalid");
    c["packages"][3]["loadAfter"] = json!([{"id":"B"}]);
    c["packages"].as_array_mut().unwrap().swap(1, 2);
    c["natives"].as_array_mut().unwrap().swap(0, 1);
    let passed = pre(root, &c);
    assert_eq!(passed["ok"], true, "{passed}");
    assert_eq!(passed["graph"]["edges"].as_array().unwrap().len(), 4);
    c["engine"] = json!("yafsml");
    c["natives"][0]["initializerDelayMs"] = json!(10);
    assert!(has(&pre(root, &c), "early-order"));
}

#[test]
fn missing_optional_dll_cannot_add_phantom_dependencies_or_shadow_a_real_file() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    c["natives"] = json!([
        {"path":"elsewhere/beta.dll","enabled":true,"optional":true,"loadAfter":[{"id":"ghost.dll"}]},
        native("A/alpha.dll"),native("beta.dll")
    ]);
    c["natives"][1]["loadAfter"] = json!([{"id":"beta.dll"}]);
    let result = pre(root, &c);
    assert_eq!(result["ok"], true, "{result}");
    assert!(has(&result, "optional-missing"));
    assert_eq!(result["graph"]["nodes"][4]["rank"], 1);
    assert_eq!(result["graph"]["nodes"][3]["rank"], 2);
    fs::write(root.join("Mods/beta.dll"), b"").unwrap();
    assert!(has(&pre(root, &c), "wrong-kind"));
}

#[test]
fn repair_links_follow_the_game_and_active_asset_source() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    let target = |input: &Value, code: &str| {
        let result = pre(root, input);
        result["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["code"] == code)
            .unwrap()["target"]
            .clone()
    };
    for game in ["elden-ring", "sekiro", "ds3", "armoredcore6"] {
        c["gameId"] = json!(game);
        assert_eq!(target(&c, "default-save"), "profiles");
        let report = pre(root, &c);
        let warning = report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["code"] == "default-save")
            .unwrap();
        assert!(warning["zh"].as_str().unwrap().contains("手动备份"));
        assert!(warning["en"].as_str().unwrap().contains("manually"));
    }
    c["gameId"] = json!("nightreign");
    assert_eq!(target(&c, "default-save"), "backup");
    c["gameId"] = json!("custom-abcd1234-abcd-1234-abcd-123456789abc");
    c["baseGame"] = json!("nightreign");
    assert_eq!(target(&c, "default-save"), "profiles");
    c["packages"][0]["source"] = json!("missing-folder");
    assert_eq!(target(&c, "missing"), "mods");
    c["engine"] = json!("yafsml");
    c["packPath"] = json!(root.join("pack.toml"));
    c["packResolved"] = json!(true);
    fs::write(root.join("pack.toml"), b"fixture").unwrap();
    assert_eq!(target(&c, "missing"), "engines");
}

#[test]
fn version_changes_affect_gameplay_history_and_manifest_without_disclosing_the_build() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    fs::write(root.join("Mods/A/regulation.bin"), b"fixture").unwrap();
    c["gameVersion"] = json!("1.2.0.0");
    c["engineVersion"] = json!("0.14.0");
    c["packages"][0]["requiredGameVersion"] = json!("1.2");
    let original = pre(root, &c);
    assert_eq!(original["ok"], true);
    req(root, &c, "record", original["baseline"].clone()).unwrap();
    let prior = manifest(root, &c);
    assert!(!prior.to_string().contains("1.2.0.0"));
    c["gameVersion"] = json!("1.3.0.0");
    let changed = pre(root, &c);
    assert!(has(&changed, "game-updated"));
    assert!(has(&changed, "game-version"));
    assert_eq!(changed["ok"], false);
    assert_eq!(changed["canCompare"], false);
    assert_eq!(changed["canBisect"], false);
    assert!(has(&compare(root, &c, &prior), "gameVersion"));
}

#[test]
fn five_games_and_custom_are_read_only() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    for (game, exe) in [
        ("nightreign", "nightreign.exe"),
        ("elden-ring", "eldenring.exe"),
        ("sekiro", "sekiro.exe"),
        ("ds3", "darksoulsiii.exe"),
        ("armoredcore6", "armoredcore6.exe"),
    ] {
        c["gameId"] = json!(game);
        c["launchMode"] = json!("custom");
        c["executablePath"] = json!(root.join(exe));
        let missing = pre(root, &c);
        assert!(has(&missing, "game-missing"));
        assert_eq!(missing["canCompare"], false);
        assert_eq!(missing["canBisect"], false);
        fs::write(root.join(exe), b"never executed").unwrap();
        let ok = pre(root, &c);
        assert_eq!(ok["ok"], true, "{ok}");
        assert_eq!(manifest(root, &c)["game"], game);
    }
    c["baseGame"] = json!("ds3");
    c["engine"] = json!("yafsml");
    c["gameId"] = json!("custom-11111111-1111-1111-1111-111111111111");
    assert!(has(&pre(root, &c), "experimental-engine"));
    assert!(!root.join("Games").exists());
    c["engineReady"] = json!(false);
    assert!(has(&pre(root, &c), "engine-unavailable"));
    for key in ["gameId", "profileId"] {
        let mut bad = c.clone();
        bad[key] = json!("../../elsewhere");
        assert!(req(root, &bad, "preflight", Value::Null).is_err());
    }
}

#[test]
fn gates_dependencies_duplicate_ids_cycles_and_early_native_contradictions() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    c["packages"][0]["loadAfter"] = json!([{"id":"B"}]);
    assert_eq!(pre(root, &c)["graph"]["nodes"][0]["rank"], 2);
    c["packages"][1]["loadAfter"] = json!([{"id":"A"}]);
    let cycle = pre(root, &c);
    assert!(has(&cycle, "order-cycle"));
    assert!(cycle["baseline"].is_null());
    assert_eq!(cycle["graph"]["nodes"][1]["status"], "cycle");
    c["packages"][1]["loadAfter"] = json!([]);
    c["packages"][1]["id"] = json!("a");
    let dup = pre(root, &c);
    assert!(has(&dup, "duplicate") && has(&dup, "required-missing"));
    c["packages"] = json!([package("A")]);
    c["packages"][0]["loadBefore"] = json!([{"id":"missing","optional":true}]);
    c["natives"] = json!([native("A/alpha.dll"), native("beta.dll")]);
    c["natives"][1]["loadEarly"] = json!(true);
    assert_eq!(pre(root, &c)["graph"]["nodes"][2]["rank"], 1);
    c["natives"][1]["loadAfter"] = json!([{"id":"alpha.dll"}]);
    assert!(has(&pre(root, &c), "early-order"));
    c["natives"] = json!([{"path":"none.dll","enabled":true,"optional":true}]);
    let ok = pre(root, &c);
    assert_eq!(ok["ok"], true);
    assert!(has(&ok, "optional-missing"));
    assert_eq!(manifest(root, &c)["entries"].as_array().unwrap().len(), 1);
    c["natives"][0]["optional"] = json!(false);
    assert!(has(&pre(root, &c), "missing"));
    assert!(req(root, &c, "manifest", Value::Null).is_err());
}

#[test]
fn file_scope_rejects_escape_network_device_and_alternate_streams() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    for candidate in [
        "..",
        "../etc",
        "C:/Windows",
        r"A\..",
        r"\\share\remote",
        r"\\?\C:\Windows",
        "C:foo",
        "A:stream",
        "NUL",
        "Nul.txt",
        "con .zip",
        "A.",
        "A ",
    ] {
        c["packages"][0]["source"] = json!(candidate);
        assert!(has(&pre(root, &c), "unsafe-path"), "{candidate}");
        assert!(req(root, &c, "manifest", Value::Null).is_err());
    }
    c["packages"][0]["isExternal"] = json!(true);
    assert!(has(&pre(root, &c), "unsafe-path"));
    c["packages"][0]["source"] = json!(root.join("Mods/A"));
    assert_eq!(pre(root, &c)["ok"], true);
    c["packages"][0]["source"] = json!(root.join("Mods/beta.dll"));
    assert!(has(&pre(root, &c), "wrong-kind"));
}

#[test]
fn different_gameplay_data_uses_last_winner_except_nightreign() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    fs::write(root.join("Mods/A/regulation.bin"), "a").unwrap();
    fs::write(root.join("Mods/B/REGULATION.BIN"), "b").unwrap();
    let result = pre(root, &c);
    assert!(has(&result, "regulation-overridden"));
    assert_eq!(
        result["baseline"]["regulation"],
        result["regulations"][1]["sha256"]
    );
    assert_eq!(result["regulations"][1]["owner"], "B");
    c["packages"][0]["loadAfter"] = json!([{"id":"B"}]);
    assert_eq!(pre(root, &c)["regulations"][1]["owner"], "A");
    c["gameId"] = json!("nightreign");
    let blocked = pre(root, &c);
    assert!(has(&blocked, "regulation-conflict"));
    assert_eq!(blocked["ok"], false);
    fs::write(root.join("Mods/B/REGULATION.BIN"), "a").unwrap();
    let duplicate = pre(root, &c);
    assert_eq!(duplicate["ok"], true);
    assert!(has(&duplicate, "regulation-duplicate"));
    c["gameVersion"] = json!("1.17.0");
    c["packages"][0]["requiredGameVersion"] = json!("1.17");
    assert_eq!(pre(root, &c)["ok"], true);
    c["packages"][0]["requiredGameVersion"] = json!("1.16.2");
    assert!(has(&pre(root, &c), "game-version"));
}

#[test]
fn only_successful_launch_records_persist_per_slot_and_never_modify_a_save() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    let save = root.join("private-slot.sl2");
    fs::write(&save, b"unchanged save").unwrap();
    c["savePath"] = json!(save);
    c["savefile"] = json!("private-slot.sl2");
    let gameplay = root.join("Mods/A/regulation.bin");
    fs::write(&gameplay, b"first").unwrap();
    let first = pre(root, &c);
    assert_eq!(first["save"]["exists"], true);
    assert!(has(&first, "regulation-unverified"));
    assert!(!root.join("Games").exists());
    let baseline = &first["baseline"];
    req(root, &c, "record", baseline.clone()).unwrap();
    let stored = root.join("Games/elden-ring/diagnostics-v1.json");
    let old = fs::read_to_string(&stored).unwrap();
    assert!(!old.contains("private-slot") && !old.contains("Mods"));
    assert!(!has(&pre(root, &c), "regulation-unverified"));
    c["profileId"] = json!("a1234567-abcd-abcd-abcd-123456789abc");
    assert!(req(root, &c, "record", baseline.clone()).is_err());
    fs::write(&gameplay, b"second").unwrap();
    assert!(has(&pre(root, &c), "regulation-changed"));
    assert_eq!(fs::read_to_string(&stored).unwrap(), old);
    c["savefile"] = json!("other.sl2");
    let changed = pre(root, &c);
    assert!(has(&changed, "save-switched"));
    req(root, &c, "record", changed["baseline"].clone()).unwrap();
    c["savefile"] = json!("private-slot.sl2");
    let switched = pre(root, &c);
    assert!(has(&switched, "regulation-changed") && has(&switched, "save-switched"));
    fs::remove_file(&gameplay).unwrap();
    assert!(has(&pre(root, &c), "regulation-changed"));
    fs::write(&stored, "not JSON").unwrap();
    let unreadable = pre(root, &c);
    assert!(has(&unreadable, "history-unreadable"));
    assert!(req(root, &c, "record", unreadable["baseline"].clone()).is_err());
    assert_eq!(fs::read_to_string(&stored).unwrap(), "not JSON");
    assert_eq!(fs::read(&save).unwrap(), b"unchanged save");
}

#[test]
fn multiplayer_hashes_full_content_portably_and_redacts_private_strings() {
    let a = tmp();
    let b = tmp();
    let mut left = ctx(a.path());
    let mut right = ctx(b.path());
    for (root, c) in [(a.path(), &mut left), (b.path(), &mut right)] {
        let folder = root.join("Mods/B/user-private");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("config.ini"), "session-private").unwrap();
        c["savefile"] = json!("private-save");
        c["engineVersion"] = json!("test-private");
        c["gameVersion"] = json!("1.0.1");
        c["packages"][0]["id"] = json!(root.join("A-private"));
        c["natives"][0]["initializer"] = json!("private_init");
    }
    let peer = manifest(a.path(), &left);
    let txt = peer.to_string();
    assert!(!txt.contains("private") && !txt.contains("alpha.dll") && !txt.contains("config.ini"));
    assert_eq!(peer, manifest(b.path(), &right));
    let same = compare(b.path(), &right, &peer);
    assert_eq!(same["same"], true);
    assert_eq!(same["versionKnown"], true);
    fs::write(
        b.path().join("Mods/B/user-private/config.ini"),
        "session-changed",
    )
    .unwrap();
    assert!(has(&compare(b.path(), &right, &peer), "content"));
    fs::write(b.path().join("Mods/A/alpha.dll"), "changed DLL").unwrap();
    right["natives"][0]["loadEarly"] = json!(true);
    right["packages"].as_array_mut().unwrap().reverse();
    right["gameVersion"] = json!("1.0.2");
    let changed = compare(b.path(), &right, &peer);
    assert!(
        has(&changed, "order")
            && has(&changed, "content")
            && has(&changed, "settings")
            && has(&changed, "gameVersion")
    );
    right["packages"][0] = package("C");
    let changed = compare(b.path(), &right, &peer);
    assert!(has(&changed, "missingLocal") && has(&changed, "missingPeer"));
}

#[test]
fn multiplayer_manifest_v2_binds_effective_options_but_old_peers_stay_comparable() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    let legacy = manifest(root, &c);
    assert_eq!(legacy["schema"], "nmodm-session-v1");
    let mut active = c.clone();
    active["launchDigest"] = json!("a".repeat(64));
    active["memPatch"] = json!(true);
    let current = manifest(root, &active);
    assert_eq!(current["schema"], "nmodm-session-v2");
    assert_eq!(current["entries"], legacy["entries"]);
    assert!(!current.to_string().contains(&"a".repeat(64)));
    let identical = compare(root, &active, &current);
    assert_eq!(identical["same"], true);
    assert_eq!(identical["optionsKnown"], true);
    for result in [compare(root, &active, &legacy), compare(root, &c, &current)] {
        assert_eq!(result["optionsKnown"], false);
        assert_eq!(result["same"], false);
        assert_eq!(result["total"], 0);
    }
    c["packages"].as_array_mut().unwrap().reverse();
    let reversed = compare(root, &active, &manifest(root, &c));
    assert_eq!(reversed["optionsKnown"], false);
    assert!(has(&reversed, "order"));
    active["launchDigest"] = json!("b".repeat(64));
    let different = compare(root, &active, &current);
    assert_eq!(different["total"], 1);
    assert!(has(&different, "flags"));
    assert_eq!(different["same"], false);
    let mut altered = current.clone();
    altered["schema"] = json!("nmodm-session-v1");
    assert!(req(root, &active, "compare", json!(altered.to_string())).is_err());
    active["launchDigest"] = json!("C:/private/account/save");
    assert!(req(root, &active, "manifest", Value::Null).is_err());
}

#[test]
fn tampered_remote_never_controls_paths_or_forces_reads() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    let mut malicious = manifest(root, &c);
    malicious["entries"][0]["bytes"] = json!(u64::MAX);
    c["packages"][0]["source"] = json!("../../bad");
    for raw in [
        malicious.to_string(),
        "{".into(),
        "[]".into(),
        "{\"schema\":\"nmodm-session-v1\",\"path\":\"x\"}".into(),
    ] {
        let e = req(root, &c, "compare", json!(raw)).unwrap_err();
        assert!(e.contains("manifest"), "{e}");
    }
    assert!(req(root, &c, "compare", json!("a".repeat(2 * 1024 * 1024 + 1))).is_err());
}

#[test]
fn bisection_groups_required_dependencies_and_keeps_trial_reversible() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    c["packages"] = json!([
        package("A"),
        package("B"),
        package("C"),
        package("D"),
        package("E")
    ]);
    c["packages"][0]["loadBefore"] = json!([{"id":"B"}]);
    let begin = req(root, &c, "bisect", Value::Null).unwrap();
    assert_eq!(begin["groups"].as_array().unwrap().len(), 4);
    assert_eq!(begin["selection"]["packages"], json!(["A", "B", "C"]));
    assert_eq!(begin["selection"]["natives"], json!(["alpha.dll"]));
    verify_trial(&c, &begin["selection"]).unwrap();
    let mut forged = begin["selection"].clone();
    forged["natives"] = json!(["other.dll"]);
    assert!(verify_trial(&c, &forged).is_err());
    let next = |answers: &[&str]| {
        req(
            root,
            &c,
            "bisect",
            json!({"answers":answers,"fingerprint":begin["fingerprint"]}),
        )
        .unwrap()
    };
    assert_eq!(next(&["clear"])["selection"]["packages"], json!(["D", "E"]));
    assert_eq!(next(&["clear", "clear"])["stage"], "interaction");
    assert_eq!(next(&["clear", "fault", "fault"])["stage"], "suspect");
    assert_eq!(next(&["fault"])["selection"]["packages"], json!(["A", "B"]));
    assert_eq!(next(&[]), begin);
    c["packages"][3]["enabled"] = json!(false);
    assert!(verify_trial(&c, &begin["selection"]).is_err());
    assert!(!root.join("Games").exists());
}

#[test]
fn opaque_pack_never_reuses_saved_profile_and_resolved_zip_checks_selected_root() {
    let dir = tmp();
    let root = dir.path();
    let mut c = ctx(root);
    let config = root.join("YAFSML.ini");
    fs::write(&config, "stub").unwrap();
    c["packPath"] = json!(config);
    c["engine"] = json!("yafsml");
    c["packages"][0]["source"] = json!("missing");
    let limited = pre(root, &c);
    assert!(has(&limited, "pack-limited"));
    assert!(limited["baseline"].is_null());
    assert_eq!(limited["canCompare"], false);
    assert!(req(root, &c, "manifest", Value::Null).is_err());
    let archive = root.join("Mods/pak.zip");
    let mut writer = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (file, body) in [
        ("A/regulation.bin", "first"),
        ("B/regulation.bin", "second"),
        ("C/info.txt", "third"),
    ] {
        writer.start_file(file, opts).unwrap();
        writer.write_all(body.as_bytes()).unwrap();
    }
    writer.finish().unwrap();
    c["packResolved"] = json!(true);
    c["packages"] =
        json!([{"id":"ZIP","enabled":true,"source":archive,"isExternal":true,"zipRoot":"A"}]);
    let zip = pre(root, &c);
    assert_eq!(zip["ok"], true, "{zip}");
    assert_eq!(zip["canCompare"], true);
    assert_eq!(zip["canBisect"], false);
    let peer = manifest(root, &c);
    assert_eq!(peer["entries"][0]["kind"], "zip");
    c["packages"][0]["zipRoot"] = json!("B");
    assert_ne!(
        pre(root, &c)["baseline"]["regulation"],
        zip["baseline"]["regulation"]
    );
    assert!(has(&compare(root, &c, &peer), "settings"));
    for sub in ["absent", "../", "Z:/A"] {
        c["packages"][0]["zipRoot"] = json!(sub);
        assert_eq!(pre(root, &c)["ok"], false);
        assert!(req(root, &c, "manifest", Value::Null).is_err());
    }
    assert!(!root.join("Games").exists());
}
