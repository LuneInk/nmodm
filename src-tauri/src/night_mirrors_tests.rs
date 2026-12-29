//! Cross-format defaults must describe the same effective assets everywhere.
//! All paths, custom files, and synthetic assets live inside prepared().
use super::*;

fn copy_path(p: &Profile, path: &Path, original: &[u8]) -> PathBuf {
    let name = path.file_name().unwrap().to_string_lossy();
    p.root
        .join(".nmodm/nightreign-originals")
        .join(digest(original))
        .join(format!("{name}.bak"))
}
fn enabled_ids(value: &Value) -> Result<Vec<String>> {
    fields(value, "packages")?
        .iter()
        .filter(|row| row["enabled"] == true)
        .map(|row| Ok(strval(&row["id"])?.to_owned()))
        .collect()
}

#[test]
fn night_default_uses_the_runtime_toml_even_when_both_mirrors_disagree() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    for name in ["A", "B", "C"] {
        asset(&p, name, name)?
    }
    let mut state = enable(&p)?;
    for entry in codec::list(&mut state["packages"])? {
        entry["enabled"] = json!(entry["id"] == "A");
        entry["comment"] = json!(format!("original-{}", strval(&entry["id"])?));
    }
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    let old_rev = inventory::revision(&p)?;
    let original_json = fs::read(p.state_file())?;
    let mirror = p.mods.join("current.me3");
    let untouched = fs::read(&mirror)?;
    let custom=b"\xef\xbb\xbf# hand edit\r\nprofileVersion=\"v1\"\r\nmy_setting=\"keep\"\r\n[[packages]]\r\nid=\"B\"\r\nsource=\"../Mods/B\"\r\n";
    atomic(&p.path, custom)?;
    let inspected = inventory::result(&p)?;
    assert_eq!(inspected["reconciled"], true);
    assert_eq!(enabled_ids(&inspected)?, ["B"]);
    assert_eq!(fields(&inspected, "packages")?.len(), 3);
    for row in fields(&inspected, "packages")? {
        assert_eq!(row["comment"], format!("original-{}", strval(&row["id"])?));
    }
    let plan = launcher::test_plan(&p, &res(), None)?;
    let actual = fields(&plan["effective"], "packages")?;
    assert_eq!(actual.len(), 1);
    assert_eq!(actual[0]["id"], "B");
    assert_eq!(fs::read(&p.path)?, custom);
    assert_eq!(fs::read(&mirror)?, untouched);
    assert_eq!(fs::read(p.state_file())?, original_json);
    assert!(inventory::save(&p, &state, &old_rev).is_err());
    assert_eq!(fs::read(&p.path)?, custom);
    let mut corrected = inventory::read_state(&p)?;
    for row in codec::list(&mut corrected["packages"])? {
        if row["id"] == "C" {
            row["comment"] = json!("edited while disabled");
        }
    }
    inventory::save_inventory(&p, &corrected, strval(&inspected["revision"])?)?;
    assert_eq!(inventory::read_state(&p)?, corrected);
    assert_eq!(inventory::result(&p)?["reconciled"], false);
    for file in [&p.path, &mirror] {
        let doc = codec::parse(&codec::profile_text(file)?, &p.game)?;
        assert_eq!(doc["packages"][0]["id"], "B");
        assert_eq!(doc["packages"].as_array().unwrap().len(), 1);
    }
    assert_eq!(
        codec::parse(&codec::profile_text(&p.path)?, &p.game)?["my_setting"],
        "keep"
    );
    assert_eq!(fs::read(copy_path(&p, &p.path, custom))?, custom);
    let history = p.root.join(".nmodm/nightreign-originals");
    let total = fs::read_dir(&history)?.count();
    inventory::save(&p, &corrected, &inventory::revision(&p)?)?;
    assert_eq!(fs::read_dir(history)?.count(), total);
    Ok(())
}

#[test]
fn night_default_with_no_json_prefers_toml_then_supports_legacy_current_only() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    for name in ["First", "Second"] {
        asset(&p, name, "fixture")?
    }
    let mirror = p.mods.join("current.me3");
    let old = b"packages=[{id='First',source='Mods/First'}]\nnatives=[]\nextra=10\n";
    atomic(&mirror, old)?;
    assert_eq!(enabled_ids(&inventory::read_state(&p)?)?, ["First"]);
    let live = b"packages=[{id='Second',source='Mods/Second'}]\nnatives=[]\n";
    atomic(&p.path, live)?;
    assert_eq!(enabled_ids(&inventory::read_state(&p)?)?, ["Second"]);
    assert_eq!(
        inventory::read_state(&p)?["packages"][0]["isExternal"],
        false
    );
    assert!(!p.state_file().exists());
    let rev = inventory::revision(&p)?;
    inventory::save(&p, &inventory::read_state(&p)?, &rev)?;
    assert_eq!(fs::read(copy_path(&p, &mirror, old))?, old);
    assert_eq!(fs::read(copy_path(&p, &p.path, live))?, live);
    assert_eq!(
        codec::parse(&codec::profile_text(&mirror)?, &p.game)?["extra"],
        10
    );
    Ok(())
}

#[test]
fn missing_night_toml_recovers_the_json_selection_and_mirror_metadata_in_memory() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    for name in ["A", "B"] {
        asset(&p, name, "fixture")?;
    }
    let mut state = enable(&p)?;
    for row in codec::list(&mut state["packages"])? {
        row["enabled"] = json!(row["id"] == "B");
    }
    write(&p.state_file(), &state)?;
    let mirror = p.mods.join("current.me3");
    let original = b"savefile='custom.sl2'\nstart_online=true\nextra='old'\npackages=[{id='B', source='Mods/B', author='tester'},{id='A',source='A'}]\n";
    atomic(&mirror, original)?;
    fs::remove_file(&p.path)?;
    let source = inventory::profile_content(&p)?;
    let doc = codec::parse(&source, &p.game)?;
    assert_eq!(doc["savefile"], "custom.sl2");
    assert_eq!(doc["start_online"], false);
    assert_eq!(doc["extra"], "old");
    assert_eq!(doc["packages"][0]["author"], "tester");
    assert_eq!(doc["packages"][0]["path"], "../Mods/B");
    assert_eq!(fields(&doc, "packages")?.len(), 1);
    let plan = launcher::test_plan(&p, &res(), None)?;
    assert_eq!(plan["effective"]["packages"][0]["id"], "B");
    assert_eq!(plan["effective"]["savefile"], "custom.sl2");
    assert!(!p.path.exists());
    assert_eq!(fs::read(&mirror)?, original);
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    for file in [&p.path, &mirror] {
        let written = codec::parse(&codec::profile_text(file)?, &p.game)?;
        assert_eq!(written["savefile"], "custom.sl2");
        assert_eq!(written["packages"][0]["author"], "tester");
    }
    assert_eq!(fs::read(copy_path(&p, &mirror, original))?, original);
    Ok(())
}

#[test]
fn roundtrip_keeps_original_json_key_order_and_revision() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    asset(&p, "补丁", "fixture")?;
    atomic(&p.mods.join("bridge.dll"), b"inert fixture")?;
    let edit = json!({
        "packages":[{"id":"Patch","source":"补丁","enabled":true,"isExternal":false,"comment":"注释"}],
        "natives":[{"path":"bridge.dll","optional":false,"enabled":true,"isExternal":false,"loadEarly":true}]
    });
    let first = inventory::save_inventory(&p, &edit, &inventory::revision(&p)?)?;
    let data = fs::read(p.state_file())?;
    let state = inventory::read_state(&p)?;
    assert_eq!(state, edit);
    assert_eq!(inventory::result(&p)?["reconciled"], false);
    let next = inventory::save_inventory(&p, &state, strval(&first["revision"])?)?;
    assert_eq!(fs::read(p.state_file())?, data);
    assert_eq!(first["revision"], next["revision"]);
    Ok(())
}

#[test]
fn night_default_detects_dll_settings_rule_order_and_disabled_only_edges() -> Result<()> {
    let (_temp, _host, p) = prepared("nightreign")?;
    for name in ["A", "B", "C"] {
        asset(&p, name, "fixture")?
    }
    atomic(&p.mods.join("tool.dll"), b"inert")?;
    let mut rows = enable(&p)?;
    for row in codec::list(&mut rows["packages"])? {
        if row["id"] == "B" {
            row["enabled"] = json!(false)
        }
        if row["id"] == "C" {
            row["loadAfter"] = json!([{"id":"B"}])
        }
    }
    inventory::save(&p, &rows, &inventory::revision(&p)?)?;
    assert_eq!(inventory::read_state(&p)?, rows);
    let raw=b"packages=[{id='C',source='../Mods/C'},{id='A',source='../Mods/A',load_after=[{id='C'}]}]\nnatives=[{path='../Mods/tool.dll',load_early=true,initializer={delay={ms=530}}}]\n";
    atomic(&p.path, raw)?;
    let merged = inventory::read_state(&p)?;
    assert_eq!(enabled_ids(&merged)?, ["C", "A"]);
    assert_eq!(merged["packages"][0]["loadAfter"][0]["id"], "B");
    assert_eq!(merged["packages"][1]["loadAfter"][0]["id"], "C");
    assert_eq!(merged["natives"][0]["loadEarly"], true);
    assert_eq!(merged["natives"][0]["initializerDelayMs"], 530);
    let old = fs::read(p.state_file())?;
    let bad = copy_path(&p, &p.path, raw);
    atomic(&bad, b"unexpected old data")?;
    assert!(inventory::save(&p, &merged, &inventory::revision(&p)?).is_err());
    assert_eq!(fs::read(p.state_file())?, old);
    assert_eq!(fs::read(&p.path)?, raw);
    assert_eq!(fs::read(&bad)?, b"unexpected old data");
    Ok(())
}
