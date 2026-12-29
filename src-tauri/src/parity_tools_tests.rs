use super::*;

const CHECK: &str = "nighter:is-installed";
const LOAD: &str = "nighter:load-config";
const SAVE: &str = "nighter:save-config";
const RESET: &str = "nighter:reset-config";

#[test]
fn legacy_exclusions_are_unavailable_even_when_invoked_directly() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let contract: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/desktop-parity.json"))?;
    let inert = p.root.join("unchanged.sl2");
    atomic(&inert, b"not a real save")?;
    for channel in fields(&contract, "legacyOnly")?
        .iter()
        .chain(fields(&contract, "legacyHostOnly")?)
    {
        let channel = strval(channel)?;
        let error = host.handle(channel, &[]).unwrap_err().to_string();
        assert!(
            error.contains("Unavailable in this build"),
            "{channel}: {error}"
        );
    }
    for channel in fields(&contract, "explicitlyUnavailable")? {
        let result = host.handle(strval(channel)?, &[json!(inert), json!("123")])?;
        assert_eq!(result["success"], false);
        assert!(strval(&result["message"])?.contains("unavailable"));
    }
    assert_eq!(fs::read(&inert)?, b"not a real save");
    Ok(())
}

#[test]
fn launch_settings_require_unchanged_primary_and_mirrored_files() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let read_args = || host.handle("quick-launch:get-params", &[]);
    let save = |params: Value, draft: &Value| {
        host.handle(
            "quick-launch:save-params",
            &[params, draft["version"].clone()],
        )
    };
    let first = read_args()?;
    assert_eq!(first["params"], json!([]));
    assert!(
        host.handle("quick-launch:save-params", &[json!([])])
            .is_err()
    );
    let written = save(json!(["--show-logos", "-d"]), &first)?;
    assert_eq!(written["params"], json!(["--show-logos", "-d"]));
    assert_ne!(written["version"], first["version"]);
    assert!(save(json!([]), &first).is_err());
    let files = [
        p.root.join("launch-params.json"),
        p.ws.join("launch-options.json"),
        p.root.join("me3p/start/launch_params.json"),
    ];
    for path in &files {
        let editor = read_args()?;
        let mut data = fs::read(path)?;
        data.extend_from_slice(b"\r\n");
        atomic(path, &data)?;
        assert_eq!(editor["params"], read_args()?["params"]);
        assert!(save(json!([]), &editor).is_err());
        assert_eq!(fs::read(path)?, data);
    }
    let draft = read_args()?;
    assert!(save(json!(["-x"]), &draft).is_err());
    assert_eq!(save(json!([]), &draft)?["params"], json!([]));
    let draft = read_args()?;
    host.handle("games:select", &[json!("ds3")])?;
    assert!(save(json!(["-d"]), &draft).is_err());
    assert!(read_args().is_err());
    Ok(())
}

#[test]
fn legacy_shortcuts_respect_game_scope_and_refuse_caller_supplied_paths() -> Result<()> {
    let (_temp, host, _p) = fixture("nightreign")?;
    for ch in ["misc:open-gamepad-guide", "misc:fix-controller"] {
        assert_eq!(host.handle(ch, &[])?["success"], true);
        assert!(host.handle(ch, &[json!("path")]).is_err());
    }
    assert!(
        host.handle("esl:locate-save", &[json!("local path")])
            .is_err()
    );
    assert!(host.handle("config:fix-system", &[json!("other")]).is_err());
    assert!(host.handle("system:cleanup-processes", &[]).is_err());
    assert!(
        host.handle(
            "system:cleanup-processes",
            &[json!("nightreign"), json!("other")]
        )
        .is_err()
    );
    assert!(host.handle("misc:search-record", &[json!("  ")]).is_err());
    host.handle("games:select", &[json!("ds3")])?;
    for ch in [
        "misc:open-gamepad-guide",
        "misc:fix-controller",
        "esl:locate-save",
        "network:status",
        "network:optimize",
        "network:restore",
        "misc:check-seamless-update",
        "misc:download-seamless-update",
    ] {
        assert!(host.handle(ch, &[]).is_err(), "{ch}");
    }
    assert!(host.handle("misc:search-record", &[json!("")]).is_err());
    Ok(())
}

#[test]
fn nighter_scopes_reads_and_only_creates_config_for_an_installed_mod() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let folder = p.mods.join("nighter");
    let file = folder.join("nighter.json");
    assert_eq!(host.handle(CHECK, &[])?["installed"], false);
    assert!(host.handle(LOAD, &[]).is_err());
    assert!(!folder.exists());
    atomic(&folder.join("nighter.dll"), b"inert")?;
    assert_eq!(host.handle(CHECK, &[])?["installed"], true);
    let start = host.handle(LOAD, &[])?;
    assert!(!file.exists());
    assert_eq!(start["config"]["forceDeepNight"]["level"], 3);
    let mut state = start["config"].clone();
    state["forceDeepNight"]["enable"] = json!(true);
    state["forceDeepNight"]["level"] = json!(5);
    state["extra"] = json!("never persist data from the webview");
    let v = start["version"].clone();
    assert!(host.handle(SAVE, std::slice::from_ref(&state)).is_err());
    host.handle(SAVE, &[state, v.clone()])?;
    let data = read(&file)?;
    assert_eq!(data["forceDeepNight"]["level"], 5);
    assert!(data.get("extra").is_none());
    assert!(host.handle(RESET, &[v]).is_err());
    assert_eq!(read(&file)?, data);
    let loaded = host.handle(LOAD, &[])?;
    host.handle(RESET, &[loaded["version"].clone()])?;
    assert_eq!(read(&file)?["forceDeepNight"]["level"], 3);
    host.handle("games:select", &[json!("elden-ring")])?;
    assert!(host.handle(LOAD, &[]).is_err());
    assert!(host.handle(CHECK, &[]).is_err());
    Ok(())
}

#[test]
fn nighter_preserves_foreign_fields_and_detects_external_changes() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let folder = p.mods.join("nighter");
    let file = folder.join("nighter.json");
    atomic(&folder.join("nighter.dll"), b"inert")?;
    let original = json!({"label":"旧数据","forceDeepNight":{"extra":42,"level":4},
        "superNightLordList":[2,5],"bypassOnlineCheck":true});
    atomic(&file, format!("\u{feff}{original}"))?;
    let draft = host.handle(LOAD, &[])?;
    let mut value = draft["config"].clone();
    value["forceUnlockDeepNight"] = json!(false);
    value["forceDeepNight"]["level"] = json!(2);
    value["bypassOnlineCheck"] = json!(false);
    host.handle(SAVE, &[value.clone(), draft["version"].clone()])?;
    let updated = read(&file)?;
    assert_eq!(updated["label"], "旧数据");
    assert_eq!(updated["forceDeepNight"]["extra"], 42);
    assert_eq!(updated["superNightLordList"], json!([2, 5]));
    assert_eq!(updated["bypassOnlineCheck"], true);
    assert!(fs::read(&file)?.starts_with(b"\xef\xbb\xbf"));
    let newer = host.handle(LOAD, &[])?;
    write(&file, &original)?;
    assert!(
        host.handle(SAVE, &[value, newer["version"].clone()])
            .is_err()
    );
    assert_eq!(read(&file)?, original);
    let before = host.handle(LOAD, &[])?;
    host.handle(RESET, &[before["version"].clone()])?;
    let reset = read(&file)?;
    assert_eq!(reset["superNightLordList"], json!([2, 5]));
    assert_eq!(reset["forceDeepNight"]["extra"], 42);
    Ok(())
}

#[test]
fn nighter_rejects_bad_settings_and_does_not_clobber_invalid_json() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let folder = p.mods.join("nighter");
    let file = folder.join("nighter.json");
    atomic(&folder.join("nighter.dll"), b"inert")?;
    let draft = host.handle(LOAD, &[])?;
    for level in [
        json!(-1),
        json!(0),
        json!(6),
        json!(1.5),
        json!("4"),
        Value::Null,
    ] {
        let mut invalid = draft["config"].clone();
        invalid["forceDeepNight"]["level"] = level;
        assert!(
            host.handle(SAVE, &[invalid, draft["version"].clone()])
                .is_err()
        );
    }
    let mut invalid = draft["config"].clone();
    invalid["superNightLordList"] = json!([7, 2]);
    assert!(
        host.handle(SAVE, &[invalid, draft["version"].clone()])
            .is_err()
    );
    assert!(!file.exists());
    for input in [
        "{",
        "[]",
        r#"{"forceDeepNight":{"level":0}}"#,
        r#"{"superNightLordList":[8]}"#,
    ] {
        atomic(&file, input)?;
        assert!(host.handle(LOAD, &[]).is_err());
        assert!(host.handle(RESET, &[draft["version"].clone()]).is_err());
        assert_eq!(text(&file)?, input);
    }
    atomic(&file, vec![b' '; 256 * 1024 + 1])?;
    assert!(host.handle(LOAD, &[]).is_err());
    Ok(())
}

#[test]
fn nighter_rejects_stale_draft_after_switch_even_for_shared_mods() -> Result<()> {
    let (_temp, host, p) = fixture("nightreign")?;
    let folder = p.mods.join("nighter");
    atomic(&folder.join("nighter.dll"), b"inert")?;
    let initial = host.handle(LOAD, &[])?;
    let new = profiles::action(&p.game, "create", &[json!("第二个方案")])?;
    profiles::action(&p.game, "activate", &[new["id"].clone()])?;
    assert!(
        host.handle(
            SAVE,
            &[initial["config"].clone(), initial["version"].clone()]
        )
        .is_err()
    );
    assert!(!folder.join("nighter.json").exists());
    Ok(())
}
