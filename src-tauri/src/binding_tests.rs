use super::*;

fn pending(host: &Runtime, p: &Profile) -> Result<Profile> {
    let plain = r#"profileVersion = "v1"
        [[natives]]
        nexus_link = "https://www.nexusmods.com/eldenring/mods/42"
        install_name = "Color filter"
        user_prompts = [{ key = "Graphics.Mode", label = "Mode", required = true }]
        config_overrides = { "Graphics.Amount" = 8 }
        config = ["config.ini"]
        custom_extension = "keep"
        [[natives]]
        path = "Mods/Filter/next.dll"
        load_after = [{ id = "Nexus-42-1.dll", optional = true }]
    "#;
    let doc = profiles::imported(p, plain)?;
    assert_eq!(doc["natives"][0]["enabled"], false);
    assert_eq!(doc["natives"][0]["nmodm_pending"], true);
    let profile = profiles::add(p, "社区方案", doc, &p.ws, None, false)?;
    let id = strval(&profile["id"])?;
    let named = p.profile(id)?;
    let before = bindings::requirements(&named)?;
    assert!(fields(&before, "natives")?.is_empty());
    scope(host, "elden-ring", "game:profiles-activate", json!([id]))?;
    Ok(named)
}

#[test]
fn linking_a_community_dll_patches_only_the_chosen_config_and_preserves_dependencies() -> Result<()>
{
    let (_temp, host, p) = fixture("elden-ring")?;
    for dll in ["local.dll", "next.dll"] {
        atomic(&p.mods.join("Filter").join(dll), b"inert placeholder")?
    }
    let config = p.mods.join("Filter").join("config.ini");
    let sibling = config.with_file_name("other.ini");
    let source = "\u{feff}[Graphics]\r\nMode = original  ; comment\r\nAmount = 2\r\n[Other]\r\nkey = keep\r\n";
    atomic(&config, source)?;
    atomic(&sibling, source)?;
    let profile = pending(&host, &p)?;
    let prior = fs::read(&profile.path)?;
    let answers = scope(
        &host,
        "elden-ring",
        "game:manager",
        json!(["requirements", profile.id]),
    )?;
    assert_eq!(answers["rows"][0]["id"], "42");
    assert_eq!(answers["rows"][0]["pending"], true);
    assert!(
        fields(&answers, "natives")?
            .iter()
            .any(|p| p == "Filter/local.dll")
    );
    let opts = scope(
        &host,
        "elden-ring",
        "game:library",
        json!(["config", "Filter/config.ini"]),
    )?;
    let request = json!({"section":"natives","index":0,"version":answers["version"],
        "location":"Filter/local.dll","config":"Filter/config.ini","configVersion":opts["version"],
        "answers":{"Graphics.Mode":"soft"}});
    for (key, value) in [
        ("location", json!("../Filter/local.dll")),
        ("location", json!("Filter/absent.dll")),
        ("config", json!("Other/config.ini")),
        ("config", json!("Filter/other.ini")),
        ("config", json!("Filter/../Bad.ini")),
        ("answers", json!({})),
        ("answers", json!({"Graphics.Mode":"line\ninjection=true"})),
        ("version", json!("stale")),
        ("configVersion", json!("stale")),
    ] {
        let mut input = request.clone();
        input[key] = value;
        assert!(
            bindings::bind(&profile, &input).is_err(),
            "Accepted invalid {input}"
        );
        assert_eq!(fs::read(&profile.path)?, prior);
        assert_eq!(fs::read_to_string(&config)?, source);
        assert_eq!(fs::read_to_string(&sibling)?, source);
        assert!(!sibling.with_file_name("other.ini.nmodm.bak").exists());
    }
    atomic(&config, "manual change")?;
    assert!(bindings::bind(&profile, &request).is_err());
    assert_eq!(fs::read_to_string(&config)?, "manual change");
    assert_eq!(fs::read(&profile.path)?, prior);
    atomic(&config, source)?;
    scope(
        &host,
        "elden-ring",
        "game:manager",
        json!(["bind", profile.id, request]),
    )?;
    assert_eq!(
        fs::read_to_string(config.with_file_name("config.ini.nmodm.bak"))?,
        source
    );
    assert_eq!(
        fs::read_to_string(&config)?,
        source
            .replace("original", "soft")
            .replace("Amount = 2", "Amount = 8")
    );
    assert_eq!(fs::read(profile.path.with_extension("me3.bak"))?, prior);
    let next = codec::parse(&fs::read_to_string(&profile.path)?, &profile)?;
    assert_eq!(next["natives"][0]["enabled"], true);
    assert_eq!(next["natives"][0]["custom_extension"], "keep");
    assert!(next["natives"][0].get("nmodm_pending").is_none());
    assert_eq!(next["natives"][1]["load_after"][0]["id"], "local.dll");
    assert!(
        bindings::bind(&profile, &request).is_err(),
        "Old binding may not be replayed"
    );
    Ok(())
}

#[test]
fn untrusted_profile_metadata_cannot_enable_unmatched_nexus_items() -> Result<()> {
    let (_temp, _host, p) = fixture("elden-ring")?;
    for bad in [
        "http://www.nexusmods.com/eldenring/mods/42",
        "https://www.nexusmods.com/sekiro/mods/42",
        "https://nexusmods.com.evil.invalid/eldenring/mods/42",
        "https://user@nexusmods.com/eldenring/mods/42",
        "https://www.nexusmods.com/eldenring/mods/01",
    ] {
        let raw = format!("[[packages]]\nnexus_link={}\n", json!(bad));
        assert!(profiles::imported(&p, &raw).is_err());
    }
    let source =
        "[[packages]]\nenabled=true\nnexus_link='https://www.nexusmods.com/eldenring/mods/9'\n";
    let imported = profiles::imported(&p, source)?;
    assert_eq!(imported["packages"][0]["enabled"], false);
    assert_eq!(imported["packages"][0]["nmodm_pending"], true);
    Ok(())
}

#[test]
fn named_profile_preview_is_read_only_and_stale_edits_or_in_place_exports_fail() -> Result<()> {
    let (_tmp, host, p) = fixture("elden-ring")?;
    let row = scope(
        &host,
        "elden-ring",
        "game:profiles-create",
        json!(["方案 一"]),
    )?;
    let named = p.profile(strval(&row["id"])?)?;
    let before = fs::read(&named.path)?;
    let entry = profiles::editor(&named)?;
    let update = json!({"savefile":"isolated.co2","start_online":false,"mem_patch":true});
    let preview = profiles::save_editor(&named, &entry["version"], &update, true)?;
    assert_eq!(fs::read(&named.path)?, before);
    assert!(!named.path.with_extension("me3.bak").exists());
    let after = profiles::save_editor(&named, &entry["version"], &update, false)?;
    assert_eq!(after, preview);
    assert_eq!(fs::read(named.path.with_extension("me3.bak"))?, before);
    assert!(
        profiles::save_editor(
            &named,
            &entry["version"],
            &json!({"savefile":"bad.co2"}),
            false
        )
        .is_err()
    );
    assert!(
        profiles::save_editor(
            &named,
            &after["version"],
            &json!({"savefile":"../not-ok"}),
            false
        )
        .is_err()
    );
    assert!(profiles::export(&named, &named.path, "v1").is_err());
    assert!(profiles::export(&named, &p.path, "v1").is_err());
    assert!(profiles::export(&named, &p.root.join(".nmodm").join("anything.me3"), "v2").is_err());
    assert_eq!(profiles::editor(&named)?, after);
    Ok(())
}
