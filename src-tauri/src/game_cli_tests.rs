use super::*;

fn custom(cli: &str) -> Value {
    json!({
        "baseGame": "elden-ring", "name": "自定义测试", "cliId": cli, "nexus": "ELDENRING",
        "modsDir": "Custom Mods", "profileFile": "Custom.me3", "executable": "Custom.exe"
    })
}

#[test]
fn catalog_normalizes_new_slugs_and_rejects_unlaunchable_aliases_without_writing() -> Result<()> {
    let (_dir, host, p) = fixture("elden-ring")?;
    let path = p.root.join("games.json");
    let before = fs::read(&path)?;
    for bad in ["ds3", "unsupported", "_er"] {
        assert!(
            scope(
                &host,
                "elden-ring",
                "game:catalog",
                json!(["add", custom(bad)])
            )
            .is_err()
        );
        assert_eq!(fs::read(&path)?, before);
    }
    let data = scope(
        &host,
        "elden-ring",
        "game:catalog",
        json!(["add", custom("ER")]),
    )?;
    assert_eq!(data["customGames"][0]["nexus"], "eldenring");
    assert_eq!(data["customGames"][0]["cliId"], "er");
    assert_eq!(read(&path)?["customGames"], data["customGames"]);
    assert_eq!(
        games::registry(&p.root)?["customGames"],
        data["customGames"]
    );
    Ok(())
}

#[test]
fn legacy_uppercase_nexus_reads_without_mutation_and_bad_alias_repairs_in_place() -> Result<()> {
    let (_dir, host, p) = fixture("elden-ring")?;
    let path = p.root.join("games.json");
    let mut reg = scope(
        &host,
        "elden-ring",
        "game:catalog",
        json!(["add", custom("er")]),
    )?;
    let id = strval(&reg["customGames"][0]["id"])?.to_owned();
    reg["installations"][&id]["executablePath"] = json!(p.root.join("custom.exe"));
    reg["customGames"][0]["nexus"] = json!("ELDENRING");
    reg["customGames"][0]["cliId"] = json!("ds3");
    write(&path, &reg)?;
    let before = fs::read(&path)?;
    let mut expected = games::registry(&p.root)?;
    assert_eq!(expected["customGames"][0]["nexus"], "eldenring");
    assert_eq!(expected["customGames"][0]["cliId"], "ds3");
    assert!(
        scope(
            &host,
            "elden-ring",
            "game:catalog",
            json!(["repair-cli", "elden-ring"])
        )
        .is_err()
    );
    assert_eq!(fs::read(&path)?, before);
    expected["customGames"][0]["cliId"] = json!("elden-ring");
    let fixed = scope(
        &host,
        "elden-ring",
        "game:catalog",
        json!(["repair-cli", id]),
    )?;
    assert_eq!(fixed, expected);
    assert_eq!(games::registry(&p.root)?, expected);
    assert_eq!(fixed["installations"], reg["installations"]);
    Ok(())
}
