//! All writes stay under a fresh temporary portable root. No process is run.
use super::*;
use crate::{launcher, runtime_files::Staging};
use tempfile::{TempDir, tempdir};

fn fixture() -> Result<(TempDir, Game)> {
    let temp = tempdir()?;
    let root = temp.path().join("夜临 portable");
    dir(&root)?;
    let exe = root.join("游戏/nightreign.exe");
    atomic(&exe, b"inert fixture")?;
    let game = Game::new(
        &root,
        &json!({"installations":{"nightreign":{"executablePath":exe}}}),
        "nightreign",
    )?;
    Ok((temp, game))
}

#[test]
fn next_launch_flags_are_preferences_but_active_profiles_stay_protected() -> Result<()> {
    let (_temp, game) = fixture()?;
    let root = &game.root;
    let config = root.join("me3p/config.toml");
    atomic(&config, b"# original")?;
    crate::game_process::queue_snapshot(Some(&root.join("nightreign.exe")));
    // No process check is needed for a future launch. The same simulated
    // running game must then block a mixed write that touches live config.
    let result = save_flags(root, &json!(["--show-logos", "-d"]))?;
    assert_eq!(result["params"], json!(["--show-logos", "-d"]));
    let mirror = root.join("me3p/start/launch_params.json");
    let before = text(&mirror)?;
    let err = commit(
        root,
        vec![
            content(mirror.clone(), b"{}"),
            content(config.clone(), b"changed"),
        ],
    )
    .unwrap_err();
    assert!(err.to_string().contains("Exit the game"), "{err:#}");
    assert_eq!(text(&mirror)?, before);
    assert_eq!(text(&config)?, "# original");
    Ok(())
}

#[test]
fn multiplayer_v2_tracks_final_pack_options_without_exposing_paths_or_saves() -> Result<()> {
    let (_temp, game) = fixture()?;
    let p = game.active()?;
    let res = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("resources");
    let folder = p.root.join("private-account");
    let config = folder.join("private.ini");
    atomic(&folder.join("private-assets/parts/item.dcx"), b"fixture")?;
    let set = |settings: &str| {
        atomic(
            &config,
            format!("[mod]\nentry=private-assets\n[patch]\n{settings}\n").as_bytes(),
        )
    };
    set("patch_mem=1\nreplace_save_filename=private-save.sl2")?;
    nmodm_engines::dispatch(
        &p.root,
        &res,
        json!({"gameId":"nightreign","op":"bind","profileId":"default","pickedPath":config}),
    )
    .map_err(anyhow::Error::msg)?;
    let plan = launcher::test_plan(&p, &res, None)?;
    assert_eq!(plan["effective"]["memPatch"], true);
    let first = launcher::diagnostics(&p, &res, "manifest", &Value::Null)?;
    assert_eq!(first["schema"], "nmodm-session-v2");
    let text = first.to_string();
    assert!(!text.contains("private") && !text.contains("nightreign.exe") && !text.contains("sl2"));
    let cmp = || launcher::diagnostics(&p, &res, "compare", &json!(text));
    set(
        "replace_save_filename=other.sl2\nreplace_seamless_coop_save_filename=personal.co2\n[log]\nlog_level=debug",
    )?;
    let same = cmp()?;
    assert_eq!(same["same"], true, "{same}");
    assert_eq!(same["optionsKnown"], true);
    for option in [
        "patch_mem=0",
        "prevent_regulation_save_write=0",
        "patch_mem_heap_size=1024",
    ] {
        set(option)?;
        let result = cmp()?;
        assert_eq!(result["same"], false, "{option}");
        assert_eq!(result["total"], 1, "{result}");
        assert_eq!(result["differences"][0]["code"], "flags");
        if option == "patch_mem=0" {
            let actual = launcher::test_plan(&p, &res, None)?;
            assert_eq!(actual["effective"]["memPatch"], false);
            let ini = fs::read_to_string(strval(&actual["configPath"])?)?;
            assert!(ini.contains("patch_mem=0"));
        }
    }
    Ok(())
}

#[test]
fn independent_empty_preset_disables_both_sources_and_leaves_defaults_alone() -> Result<()> {
    let (_temp, game) = fixture()?;
    write(&night_file(&game.root), &json!({"diagnostics":true}))?;
    write(
        &game.root.join("launch-params.json"),
        &json!(["--show-logos"]),
    )?;
    let p = game.active()?;
    let config = p.root.join("自定义.toml");
    let raw = "[game.nr]\nboot_boost = false\nskip_logos = false\n";
    atomic(&config, raw.as_bytes())?;
    update(&p, "launch", &json!({"config":config}), true)?;
    let empty = json!([]);
    let original = read_settings(&p)?;
    for engine in ["me3", "yafsml"] {
        let make = |stage: Option<&mut Staging>, choice: Option<&Value>| {
            launcher::arguments(&p, &p.path, "custom", engine, stage, choice)
        };
        let inherited = make(None, None)?.0;
        assert_eq!(inherited.contains(&"--config-file".into()), engine == "me3");
        assert!(inherited.contains(&"-d".into()));
        assert!(inherited.contains(&"--show-logos".into()));
        let independent = make(None, Some(&empty))?.0;
        assert!(independent.contains(&"--no-boot-boost=false".into()));
        assert!(independent.contains(&"--show-logos=false".into()));
        assert!(!independent.contains(&"-d".into()));
        assert!(!independent.contains(&"--show-logos".into()));
        assert_eq!(
            make(Some(&mut Staging::default()), Some(&empty))?.0,
            independent
        );
        let partial = make(None, Some(&json!(["--no-boot-boost"])))?.0;
        assert!(partial.contains(&"--no-boot-boost".into()));
        assert!(!partial.contains(&"--no-boot-boost=false".into()));
        assert!(!partial.contains(&"-d".into()));
        assert!(make(None, Some(&json!(["--online"]))).is_err());
    }
    assert_eq!(read_settings(&p)?, original);
    assert_eq!(fs::read_to_string(config)?, raw);
    Ok(())
}

#[test]
fn both_default_editors_migrate_the_effective_union_without_losing_other_fields() -> Result<()> {
    let (_temp, g) = fixture()?;
    let launch = night_file(&g.root);
    let flags = g.root.join("launch-params.json");
    let old = g.root.join("me3p/start/launch_params.json");
    let file = g.root.join("用户.toml");
    let retained = json!({"nested":[1,"preserved"]});
    write(
        &launch,
        &json!({"config":file,"diagnostics":true,"extra":retained}),
    )?;
    write(
        &flags,
        &json!(["--skip-steam-init", "--online", "--show-logos"]),
    )?;
    write(&old, &json!({"no_boot_boost":true,"extra":retained}))?;
    let before = [fs::read(&launch)?, fs::read(&flags)?, fs::read(&old)?];
    assert_eq!(flag_editor(&g.root)?["legacyOptions"], true);
    assert_eq!(launch_flags(&g.root)?, ["--show-logos", "-d"]);
    assert_eq!(
        launch_switches(&read_settings(&g)?["launch"]),
        ["--show-logos", "-d"]
    );
    assert_eq!(
        before,
        [fs::read(&launch)?, fs::read(&flags)?, fs::read(&old)?]
    );
    let launch_page = update(&g, "launch", &json!({"showLogos":false}), false)?;
    assert_eq!(launch_page["launch"]["diagnostics"], true);
    assert_eq!(flag_editor(&g.root)?["legacyOptions"], false);
    assert_eq!(launch_flags(&g.root)?, ["-d"]);
    assert_eq!(read(&flags)?, json!(["-d"]));
    assert_eq!(read(&old)?["show_logos"], false);
    save_flags(&g.root, &json!(["--diagnostics", "-d", "--no-boot-boost"]))?;
    assert_eq!(
        launch_switches(&read_settings(&g)?["launch"]),
        ["--no-boot-boost", "-d"]
    );
    assert_eq!(read(&old)?["no_boot_boost"], true);
    save_flags(&g.root, &json!([]))?;
    assert_eq!(launch_flags(&g.root)?, Vec::<String>::new());
    assert_eq!(read(&launch)?["config"], json!(file));
    assert_eq!(read(&launch)?["extra"], retained);
    assert_eq!(read(&old)?["extra"], retained);
    for (mirror, key, _) in FLAGS {
        assert_eq!(read(&launch)?[key], false);
        assert_eq!(read(&old)?[mirror], false);
    }
    Ok(())
}

#[test]
fn legacy_mirror_fallback_and_invalid_files_are_isolated_to_nightreign() -> Result<()> {
    let (_temp, g) = fixture()?;
    let other = Game::new(&g.root, &json!({}), "elden-ring")?;
    let mirror = g.root.join("me3p/start/launch_params.json");
    let args = g.root.join("launch-params.json");
    write(
        &mirror,
        &json!({"no_boot_boost":true,"show_logos":true,"online":true}),
    )?;
    assert_eq!(launch_flags(&g.root)?, ["--no-boot-boost", "--show-logos"]);
    assert!(launch_switches(&read_settings(&other)?["launch"]).is_empty());
    assert!(!args.exists());
    save_flags(&g.root, &json!(["-d"]))?;
    let launch = night_file(&g.root);
    let before = [fs::read(&launch)?, fs::read(&args)?];
    write(&mirror, &json!({"show_logos":"invalid"}))?;
    assert!(update(&g, "launch", &json!({"diagnostics":false}), false).is_err());
    assert!(save_flags(&g.root, &json!([])).is_err());
    assert_eq!(before, [fs::read(&launch)?, fs::read(&args)?]);
    assert_eq!(read(&mirror)?["show_logos"], "invalid");
    write(&args, &json!("invalid"))?;
    assert!(save_flags(&g.root, &json!([])).is_err());
    assert_eq!(read(&args)?, json!("invalid"));
    update(&other, "launch", &json!({"showLogos":true}), false)?;
    assert_eq!(read_settings(&other)?["launch"]["showLogos"], true);
    assert_eq!(read(&launch)?["showLogos"], false);
    Ok(())
}

#[test]
fn inherited_toml_preview_matches_plan_and_independent_preset_remains_explicit() -> Result<()> {
    use crate::presets;
    let (_temp, g) = fixture()?;
    let mut p = g.active()?;
    let res = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("resources");
    let config = p.root.join("自定义.toml");
    let steam = p.root.join("模拟 Steam");
    atomic(&steam.join("steam.exe"), b"inert fixture")?;
    update(&p, "manager", &json!({"steamPath":steam}), true)?;
    atomic(
        &config,
        b"[game.nightreign]\nboot_boost = false\nskip_logos = false\n",
    )?;
    update(&p, "launch", &json!({"config":config}), true)?;
    let plan = launcher::test_plan(&p, &res, None)?;
    let args = plan["args"]
        .as_array()
        .context("Expected command arguments")?;
    assert!(args.contains(&json!("--show-logos=true")), "{args:?}");
    assert!(args.contains(&json!("--no-boot-boost=true")), "{args:?}");
    let created = presets::save_legacy(
        &p,
        &json!({"name":"全关","params":[],"packages":[],"natives":[]}),
    )?;
    let id = strval(&created["id"])?;
    let draft = presets::legacy(&p, id)?;
    let (_, flags) = presets::prepare(&mut p, id, strval(&draft["revision"])?)?;
    assert_eq!(flags, Some(json!([])));
    let (inherited, default_stamp) = launcher::review(&p, &res, None)?;
    let (explicit, independent_stamp) = launcher::review(&p, &res, flags.as_ref())?;
    assert_eq!(inherited["ok"], true, "{inherited}");
    assert_eq!(explicit["ok"], true, "{explicit}");
    assert_ne!(default_stamp, independent_stamp);
    let preview = launcher::arguments(&p, &p.path, "custom", "me3", None, flags.as_ref())?;
    let mut stage = Staging::default();
    let planned = launcher::arguments(
        &p,
        &p.path,
        "custom",
        "me3",
        Some(&mut stage),
        flags.as_ref(),
    )?;
    assert_eq!(preview.0, planned.0);
    assert_eq!(preview.1, Some(fs::read_to_string(&planned.0[1])?));
    Ok(())
}

#[test]
fn changing_only_config_does_not_pin_effective_legacy_flags() -> Result<()> {
    let (_temp, g) = fixture()?;
    let launch = night_file(&g.root);
    let flags = g.root.join("launch-params.json");
    let old = g.root.join("me3p/start/launch_params.json");
    let config = g.root.join("用户.toml");
    atomic(&config, b"key = 1\n")?;
    write(&flags, &json!(["--show-logos", "--skip-steam-init"]))?;
    write(&old, &json!({"no_boot_boost":true}))?;
    write(&launch, &json!({"diagnostics":true,"extra":"kept"}))?;
    let before = [fs::read(&flags)?, fs::read(&old)?];
    for value in [json!(config), json!(config), Value::Null] {
        let updated = update(&g, "launch", &json!({"config":value}), true)?;
        assert_eq!(updated["launch"]["config"], value);
        assert_eq!(updated["launch"]["showLogos"], true);
        let actual = read(&launch)?;
        assert_eq!(actual["config"], value);
        assert_eq!(actual["diagnostics"], true);
        assert_eq!(actual["showLogos"], false);
        assert_eq!(actual["extra"], "kept");
        assert_eq!(before, [fs::read(&flags)?, fs::read(&old)?]);
    }
    write(&flags, &json!([]))?;
    assert_eq!(read_settings(&g)?["launch"]["showLogos"], false);
    Ok(())
}
