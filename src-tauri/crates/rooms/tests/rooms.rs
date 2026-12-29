use base64::{engine::general_purpose::STANDARD, Engine};
use nmodm_rooms::{block_starts, dispatch};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};
use tempfile::tempdir;
static START_STATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn run(root: &Path, channel: &str, args: &[Value]) -> Value {
    dispatch(
        root,
        &format!("easytier:{channel}"),
        args,
        Arc::new(|_, _| panic!("no live sessions")),
    )
    .unwrap()
}
fn pass(root: &Path, channel: &str, args: &[Value]) -> Value {
    let reply = run(root, channel, args);
    assert_eq!(reply["success"], true, "unexpected error for {channel}");
    reply
}
fn fail(root: &Path, channel: &str, args: &[Value]) -> Value {
    let reply = run(root, channel, args);
    assert_eq!(reply["success"], false, "{channel} unexpectedly succeeded");
    assert!(reply["error"].is_string());
    reply
}
fn config(root: &Path, name: &str) -> Value {
    let mut raw = pass(root, "load-config", &[])["config"].clone();
    raw["networkName"] = json!(name);
    raw["networkSecret"] = json!("synthetic-value");
    raw["machineId"] = json!("Fixture");
    raw
}
fn code(value: &Value) -> String {
    format!(
        "ESR://{}",
        STANDARD.encode(serde_json::to_vec(value).unwrap())
    )
}

#[test]
fn load_legacy_mirror_on_save_and_preserve_versions() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("ESR/rooms_config")).unwrap();
    let legacy = root.join("ESR/easytier_config.json");
    let modern = root.join("easytier-config.json");
    let source = json!({"network_name":"示例","network_secret":"sample","hostname":"fixture","dhcp":true,
        "enable_encryption":true,"disable_ipv6":true,"enable_compression":true,
        "peers":["tcp://public.easytier.top:11010","tcp://gz.minebg.top:11010","tcp://example.invalid:1111"]});
    fs::write(&legacy, source.to_string()).unwrap();
    let mut cfg = pass(root, "load-config", &[])["config"].clone();
    assert_eq!(cfg["ipv6"], false);
    assert_eq!(cfg["networkName"], "示例");
    assert_eq!(cfg["publicServers"], json!(["gz1"]));
    assert_eq!(cfg["customPeers"], json!(["tcp://example.invalid:1111"]));
    assert!(!modern.exists());
    cfg["tcpListen"] = json!(true);
    pass(root, "save-config", &[cfg.clone()]);
    assert_eq!(pass(root, "load-config", &[])["config"], cfg);
    let mirror: Value = serde_json::from_slice(&fs::read(legacy).unwrap()).unwrap();
    assert_eq!(mirror["tcp_listen"], true);
    assert_eq!(mirror["disable_ipv6"], true);
    assert!(root.join("ESR/rooms_config/示例.json").is_file());
    assert_eq!(
        pass(root, "list-rooms", &[])["rooms"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    fs::write(&modern, b"{").unwrap();
    fail(root, "load-config", &[]);
    fail(root, "save-config", &[cfg]);
    assert_eq!(fs::read(modern).unwrap(), b"{");
}

#[test]
fn compact_invitation_roundtrip_protects_static_address_and_uses_the_selected_room() {
    let _serial = START_STATE.lock().unwrap();
    let dir = tempdir().unwrap();
    let root = dir.path();
    let mut first = config(root, "Alpha");
    first["useDhcp"] = json!(false);
    first["peerIp"] = json!("192.0.2.8");
    first["customPeers"] = json!(["tcp://example.invalid:11010"]);
    first["publicServers"] = json!(["sh1"]);
    first["smoltcp"] = json!(true);
    first["networkSecret"] = json!("first-dummy");
    pass(root, "save-config", &[first]);
    pass(root, "save-config", &[config(root, "Beta")]);
    let response = pass(root, "share-room", &[json!("Alpha")]);
    let share = response["code"].as_str().unwrap();
    let raw: Value = serde_json::from_slice(
        &STANDARD
            .decode(share.strip_prefix("ESR://").unwrap())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(raw["n"], "Alpha");
    assert_eq!(raw["s"], "first-dummy");
    assert_eq!(raw["e"], true);
    assert_eq!(raw["c"], json!(["上海"]));
    for omitted in ["192.0.2.8", "example.invalid", "Fixture"] {
        assert!(!raw.to_string().contains(omitted));
    }
    fail(root, "share-room", &[json!("unknown")]);
    let away = tempdir().unwrap();
    let join = pass(away.path(), "join-room", &[json!(share), json!("Second")]);
    assert_eq!(join["running"], false);
    assert_eq!(join["saved"], true);
    let cfg = pass(away.path(), "load-config", &[])["config"].clone();
    assert_eq!(cfg["networkName"], "Alpha");
    assert_eq!(cfg["machineId"], "Second");
    assert_eq!(cfg["useDhcp"], true);
    assert_eq!(cfg["smoltcp"], true);
    assert_eq!(cfg["publicServers"], json!(["sh1"]));
}

#[test]
fn native_invitations_preserve_distinct_public_relay_ids_and_reject_addresses() {
    let _serial = START_STATE.lock().unwrap();
    let source = tempdir().unwrap();
    let target = tempdir().unwrap();
    let mut cfg = config(source.path(), "relay-example");
    cfg["publicServers"] = json!(["sz2", "sh2", "us1"]);
    pass(source.path(), "save-config", &[cfg]);
    let generated = pass(source.path(), "share-room", &[json!("relay-example")]);
    pass(
        target.path(),
        "join-room",
        &[generated["code"].clone(), json!("fixture")],
    );
    let copied = pass(target.path(), "load-config", &[]);
    assert_eq!(
        copied["config"]["publicServers"],
        json!(["sz2", "sh2", "us1"])
    );
    let invalid = code(
        &json!({"n":"rejected","s":"test","e":true,"nmodmRelays":["tcp://example.invalid:9"]}),
    );
    fail(
        target.path(),
        "join-room",
        &[json!(invalid), json!("fixture")],
    );
    assert_eq!(pass(target.path(), "load-config", &[]), copied);
}

#[test]
fn malformed_codes_and_unsafe_names_never_reach_persistence() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for key in [
        "../outside",
        r"..\other",
        "NUL",
        "con.txt",
        "COM¹",
        "ending.",
        "a:stream",
        "short~1",
        "x\u{202e}",
    ] {
        let invite = code(&json!({"n":key,"s":"dummy","e":true}));
        fail(root, "join-room", &[json!(invite), json!("player")]);
        fail(root, "delete-room", &[json!(key)]);
        fail(root, "save-config", &[config(root, key)]);
    }
    for malformed in [
        code(&json!({"n":"room","s":"dummy"})),
        code(&json!({"n":"room","s":"dummy","e":false})),
        code(&json!({"n":"room","s":"dummy","e":true,"i":"127.0.0.1"})),
        code(&json!({"n":"room","s":"dummy","e":true,"c":["tcp://example.invalid:1"]})),
        code(&json!({"n":"room","s":"dummy","e":true,"l":"on"})),
        String::from("ESR://!!"),
        String::from("invalid://abc"),
        "a".repeat(9000),
    ] {
        let reply = fail(root, "join-room", &[json!(malformed), json!("player")]);
        assert!(!reply.to_string().contains(&malformed));
        assert!(!reply.to_string().contains("dummy"));
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
}

#[test]
fn safe_read_only_preview_and_offline_missing_tool() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let mut cfg = config(root, "team");
    cfg["machineId"] = json!("tester \"one\"");
    let preview = pass(root, "get-config-file", &[cfg.clone()]);
    let text = preview["content"].as_str().unwrap();
    assert!(!text.contains("synthetic-value"));
    let parsed = text.parse::<toml::Table>().unwrap();
    assert_eq!(parsed["hostname"].as_str(), Some("tester \"one\""));
    assert_eq!(parsed["flags"]["enable_encryption"].as_bool(), Some(true));
    assert_eq!(
        parsed["network_identity"]["network_secret"].as_str(),
        Some("[hidden]")
    );
    assert_eq!(pass(root, "install-status", &[])["installed"], false);
    assert_eq!(pass(root, "get-status", &[])["running"], false);
    assert_eq!(pass(root, "get-peers", &[])["peers"], json!([]));
    pass(root, "stop", &[]);
    fail(
        root,
        "start",
        &[json!({"roomName":"team","networkSecret":"dummy","nodeIp":"dhcp"})],
    );
    for uri in [
        "file:///tmp",
        "tcp://127.0.0.1:80",
        "tcp://host:1234/a",
        "tcp://victim@example.invalid:1",
        "tcp://example.invalid:9\nextra",
    ] {
        cfg["customPeers"] = json!([uri]);
        fail(root, "save-config", &[cfg.clone()]);
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
}

#[test]
fn room_list_merge_delete_and_collisions_do_not_change_unrelated_files() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    pass(root, "save-config", &[config(root, "Alpha")]);
    let old = root.join("ESR/rooms_config");
    let manual = old.join("legacy-room.json");
    fs::write(
        &manual,
        json!({"network_name":"Legacy","network_secret":"dummy"}).to_string(),
    )
    .unwrap();
    let list = pass(root, "list-rooms", &[])["rooms"].clone();
    assert_eq!(list.as_array().unwrap().len(), 2);
    fail(root, "delete-room", &[json!("missing")]);
    fail(root, "save-config", &[config(root, "alpha")]);
    pass(root, "delete-room", &[json!("Alpha")]);
    let cleared = pass(root, "load-config", &[]);
    assert_eq!(cleared["config"]["networkName"], "");
    assert_eq!(cleared["config"]["networkSecret"], "");
    assert_eq!(cleared["config"]["machineId"], "Fixture");
    let old_cfg: Value =
        serde_json::from_slice(&fs::read(root.join("ESR/easytier_config.json")).unwrap()).unwrap();
    assert_eq!(old_cfg["network_secret"], "");
    assert!(manual.exists());
    assert!(!old.join("Alpha.json").exists());
    pass(root, "delete-room", &[json!("Legacy")]);
    assert!(!manual.exists());
    assert_eq!(pass(root, "list-rooms", &[])["rooms"], json!([]));
}

#[test]
fn mirrored_rooms_with_inconsistent_names_or_invalid_settings_are_preserved() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("联机 [本地] 🎮");
    fs::create_dir(&root).unwrap();
    let cfg = config(&root, "Alpha");
    pass(&root, "save-config", std::slice::from_ref(&cfg));
    let old_room = root.join("ESR/rooms_config/Alpha.json");
    let old_settings = root.join("ESR/easytier_config.json");
    let new_list = root.join("easytier-rooms.json");
    let prior = fs::read(&new_list).unwrap();
    let prior_room = fs::read(&old_room).unwrap();
    for damaged in [
        json!({"network_name":"alpha","network_secret":"dummy"}),
        json!({"network_name":"Alpha","network_secret":false}),
    ] {
        fs::write(&old_room, damaged.to_string()).unwrap();
        fail(&root, "list-rooms", &[]);
        fail(&root, "delete-room", &[json!("Alpha")]);
        fail(&root, "save-config", std::slice::from_ref(&cfg));
        assert_eq!(fs::read(&new_list).unwrap(), prior);
        assert_eq!(fs::read_to_string(&old_room).unwrap(), damaged.to_string());
    }
    fs::write(&old_room, &prior_room).unwrap();
    fs::write(&old_settings, b"{").unwrap();
    assert_eq!(pass(&root, "load-config", &[])["config"], cfg);
    fail(&root, "save-config", &[cfg]);
    fail(&root, "delete-room", &[json!("Alpha")]);
    assert_eq!(fs::read(&old_settings).unwrap(), b"{");
    assert_eq!(fs::read(&old_room).unwrap(), prior_room);
    assert_eq!(fs::read(&new_list).unwrap(), prior);
}

#[cfg(windows)]
#[test]
fn locked_room_book_keeps_both_settings_files_and_all_credentials_unchanged() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let cfg = config(root, "房间 [一]");
    pass(root, "save-config", std::slice::from_ref(&cfg));
    let old = root.join("ESR/rooms_config/房间 [一].json");
    let paths = [
        root.join("easytier-config.json"),
        root.join("ESR/easytier_config.json"),
        old,
    ];
    let bytes = paths.each_ref().map(|path| fs::read(path).unwrap());
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(root.join("easytier-rooms.json"))
        .unwrap();
    let mut edited = cfg.clone();
    edited["networkSecret"] = json!("new-fixture-value");
    for failed in [
        fail(root, "save-config", &[edited]),
        fail(root, "delete-room", &[json!("房间 [一]")]),
    ] {
        let rendered = failed["error"].as_str().unwrap();
        for prohibited in [
            "房间 [一]",
            "new-fixture-value",
            "synthetic-value",
            "Fixture",
            root.to_str().unwrap(),
        ] {
            assert!(!rendered.contains(prohibited));
        }
    }
    drop(locked);
    assert_eq!(paths.each_ref().map(|path| fs::read(path).unwrap()), bytes);
    assert_eq!(pass(root, "load-config", &[])["config"], cfg);
    pass(root, "delete-room", &[json!("房间 [一]")]);
}

#[test]
fn corrupt_active_marker_and_legacy_executable_never_start_a_room_or_emit_sensitive_data() {
    let _serial = START_STATE.lock().unwrap();
    let dir = tempdir().unwrap();
    let root = dir.path();
    let esr = root.join("ESR");
    fs::create_dir(&esr).unwrap();
    fs::write(esr.join("easytier-core.exe"), b"inert fixture").unwrap();
    fs::write(esr.join(".nmodm-active.json"), b"{").unwrap();
    let cfg = config(root, "PrivateRoom");
    pass(root, "save-config", &[cfg]);
    assert_eq!(run(root, "install-status", &[])["installed"], false);
    let failed = fail(
        root,
        "start",
        &[json!({"roomName":"PrivateRoom","networkSecret":"synthetic-value","nodeIp":"dhcp"})],
    );
    assert!(!failed.to_string().contains("PrivateRoom"));
    assert!(!failed.to_string().contains("synthetic-value"));
    assert_eq!(pass(root, "get-status", &[])["running"], false);
    assert_eq!(fs::read(esr.join(".nmodm-active.json")).unwrap(), b"{");
    assert!(!fs::read_dir(&esr)
        .unwrap()
        .flatten()
        .any(|item| item.file_name().to_string_lossy().ends_with(".toml")));
}

#[test]
fn import_uses_explicit_consent_and_ignores_changes_to_the_installation_for_save_only() {
    let _serial = START_STATE.lock().unwrap();
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let invite = code(&json!({"n":"Fixture","s":"test","e":true}));
    let args = [json!(invite), json!("fixture")];
    for invalid in [json!("true"), json!(1), Value::Null] {
        fail(
            root,
            "join-room",
            &[args[0].clone(), args[1].clone(), invalid],
        );
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    // The tool status changed after the prompt. A save-only import must not
    // inspect or try to start this installation.
    fs::create_dir(root.join("ESR")).unwrap();
    fs::write(root.join("ESR/.nmodm-active.json"), b"{").unwrap();
    let save_only = pass(root, "join-room", &args);
    assert_eq!(save_only["running"], false);
    assert_eq!(save_only["saved"], true);
    let explicit = pass(
        root,
        "join-room",
        &[args[0].clone(), args[1].clone(), json!(false)],
    );
    assert_eq!(explicit, save_only);
    let clean = tempdir().unwrap();
    let missing = pass(
        clean.path(),
        "join-room",
        &[args[0].clone(), args[1].clone(), json!(true)],
    );
    assert_eq!(missing["running"], false);
    assert_eq!(missing["saved"], true);
    assert_ne!(missing["message"], save_only["message"]);
}

#[test]
fn scoped_start_blocks_are_nested_and_do_not_mutate_files() {
    let _serial = START_STATE.lock().unwrap();
    let dir = tempdir().unwrap();
    let first = block_starts();
    let second = block_starts();
    let invite = code(&json!({"n":"Protected","s":"test","e":true}));
    let args = [json!(invite), json!("fixture")];
    fail(dir.path(), "join-room", &args);
    drop(first);
    fail(dir.path(), "join-room", &args);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    drop(second);
    pass(dir.path(), "join-room", &args);
}
