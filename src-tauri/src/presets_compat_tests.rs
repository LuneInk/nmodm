//! Nightreign preset compatibility uses only temporary, inert local files.

use super::*;
use crate::games::Game;
use tempfile::{TempDir, tempdir};

const ORIGINAL: &str = "旧版";
const NAMED: &str = "0a000001-0000-4000-8000-000000000001";

fn fixture() -> Result<(TempDir, Profile, Profile)> {
    let temp = tempdir()?;
    let root = temp.path().join("夜临 portable");
    dir(&root)?;
    let game = Game::new(&root, &json!({}), "nightreign")?;
    write(
        &game.index_file(),
        &json!({
            "version":1, "gameId":"nightreign", "activeId":NAMED, "profiles":[{"id":NAMED, "name":"活动方案 B"}]
        }),
    )?;
    let default = game.profile("default")?;
    let named = game.active()?;
    assert!(same(&default.mods, &named.mods));
    for (p, name) in [(&default, "A"), (&named, "B")] {
        let folder = p.mods.join(name);
        atomic(&folder.join("parts/fixture.dcx"), b"test")?;
        let rel = relative_to(&folder, p.path.parent().unwrap());
        let doc = json!({
            "profileVersion":"v1", "savefile":format!("{name}.sl2"), "start_online":false,
            "packages":[{"id":name,"path":rel}], "natives":[]
        });
        atomic(&p.path, render(&doc)?)?;
    }
    write(
        &old_file(&default, ORIGINAL)?,
        &json!({"name":"旧预设", "params":[]}),
    )?;
    Ok((temp, default, named))
}

fn draft(name: &str) -> Value {
    json!({"name":name,"description":"custom", "packages":[], "natives":[]})
}

#[test]
fn json_presets_use_default_dependencies_savefile_and_revision_without_switching_profiles()
-> Result<()> {
    let (_temp, default, named) = fixture()?;
    let before = inventory::revision(&named)?;
    let old = legacy(&named, ORIGINAL)?;
    assert_eq!(old["dependencies"]["packages"], json!(["A"]));
    assert_eq!(old["revision"], legacy(&default, ORIGINAL)?["revision"]);
    let mut launch = named.clone();
    let (title, flags) = prepare(&mut launch, ORIGINAL, strval(&old["revision"])?)?;
    assert_eq!(title, "旧预设");
    assert_eq!(flags, Some(json!([])));
    assert_eq!(launch.id, "default");
    assert_eq!(launch.path, default.path);
    let doc = parse(&inventory::profile_content(&launch)?, &launch)?;
    assert_eq!(doc["savefile"], "A.sl2");
    assert_eq!(inventory::read_state(&launch)?["packages"][0]["id"], "A");
    assert_eq!(named.active()?.id, NAMED);
    assert_eq!(inventory::revision(&named)?, before);
    assert!(!legacy_file(&named, ORIGINAL)?.exists());
    Ok(())
}

#[test]
fn changed_default_rejects_old_launch_conversion_and_delete_even_when_json_is_unchanged()
-> Result<()> {
    let (_temp, default, named) = fixture()?;
    let draft = legacy(&named, ORIGINAL)?;
    let saved = fs::read(old_file(&named, ORIGINAL)?)?;
    let changed = profile_text(&default.path)?.replace("A.sl2", "new.sl2");
    atomic(&default.path, &changed)?;
    let rev = strval(&draft["revision"])?;
    assert_ne!(rev, revision(&named, ORIGINAL)?);
    assert!(prepare(&mut named.clone(), ORIGINAL, rev).is_err());
    assert!(save_legacy(&named, &draft).is_err());
    assert!(delete_legacy(&named, ORIGINAL, &draft["revision"]).is_err());
    assert_eq!(fs::read(old_file(&named, ORIGINAL)?)?, saved);
    assert_eq!(profile_text(&default.path)?, changed);
    assert!(!legacy_file(&named, ORIGINAL)?.exists());
    Ok(())
}

#[test]
fn converting_json_carries_default_settings_and_removes_only_the_reviewed_source() -> Result<()> {
    for rename in [false, true] {
        let (_temp, default, named) = fixture()?;
        let mut old = legacy(&named, ORIGINAL)?;
        let name = if rename { "另存预设" } else { ORIGINAL };
        if rename {
            old["filename"] = json!(format!("{name}.me3"));
        }
        let current = fs::read(&named.path)?;
        let original = fs::read(&default.path)?;
        let saved = save_legacy(&named, &old)?;
        assert_eq!(saved["id"], name);
        assert!(!old_file(&named, ORIGINAL)?.exists());
        let converted = legacy(&named, name)?;
        assert_eq!(converted["dependencies"]["packages"], json!(["A"]));
        assert_eq!(converted["params"], json!([]));
        let doc = preset_doc(&named, &profile_text(&legacy_file(&named, name)?)?)?;
        assert_eq!(doc["savefile"], "A.sl2");
        assert_eq!(fs::read(&default.path)?, original);
        assert_eq!(fs::read(&named.path)?, current);
        assert_eq!(named.active()?.id, NAMED);
    }
    Ok(())
}

#[test]
fn json_name_collisions_never_hide_or_replace_existing_presets() -> Result<()> {
    let (_temp, _default, p) = fixture()?;
    let old = fs::read(old_file(&p, ORIGINAL)?)?;
    let mut create = draft(ORIGINAL);
    assert!(
        save_legacy(&p, &create)
            .unwrap_err()
            .to_string()
            .contains("JSON")
    );
    create["name"] = json!("modern");
    save_legacy(&p, &create)?;
    let file = legacy_file(&p, "modern")?;
    let bytes = fs::read(&file)?;
    let mut rename = legacy(&p, "modern")?;
    rename["filename"] = json!(format!("{ORIGINAL}.me3"));
    assert!(
        save_legacy(&p, &rename)
            .unwrap_err()
            .to_string()
            .contains("JSON")
    );
    assert!(!legacy_file(&p, ORIGINAL)?.exists());
    assert_eq!(fs::read(&file)?, bytes);
    assert_eq!(fs::read(old_file(&p, ORIGINAL)?)?, old);
    Ok(())
}

#[test]
fn a_hidden_json_is_never_deleted_or_reactivated_by_a_native_edit() -> Result<()> {
    let (_temp, _default, p) = fixture()?;
    let original = old_file(&p, ORIGINAL)?;
    let primary = legacy_file(&p, ORIGINAL)?;
    let old = fs::read(&original)?;
    atomic(
        &primary,
        format!("\u{feff}# 方案名称: 独立版\n{}", inventory::blank(&p)),
    )?;
    let rows = legacy_list(&p)?;
    assert_eq!(fields(&rows, "presets")?.len(), 1);
    assert_eq!(rows["presets"][0]["name"], "独立版");
    assert_eq!(fields(&rows, "errors")?.len(), 1);
    let mut item = legacy(&p, ORIGINAL)?;
    let mut launch = p.clone();
    prepare(&mut launch, ORIGINAL, strval(&item["revision"])?)?;
    assert_eq!(launch.path, primary);
    item["name"] = json!("原地编辑");
    save_legacy(&p, &item)?;
    let mut reviewed = legacy(&p, ORIGINAL)?;
    assert_eq!(reviewed["name"], "原地编辑");
    let edited = fs::read(&primary)?;
    reviewed["filename"] = json!("changed.me3");
    assert!(
        save_legacy(&p, &reviewed)
            .unwrap_err()
            .to_string()
            .contains("JSON")
    );
    assert!(
        delete_legacy(&p, ORIGINAL, &reviewed["revision"])
            .unwrap_err()
            .to_string()
            .contains("JSON")
    );
    assert_eq!(fs::read(&original)?, old);
    assert_eq!(fs::read(&primary)?, edited);
    assert!(!legacy_file(&p, "changed")?.exists());
    Ok(())
}

#[test]
fn a_separate_mod_root_does_not_see_or_remove_shared_json_presets() -> Result<()> {
    let (_temp, _default, p) = fixture()?;
    let shared = old_file(&p, ORIGINAL)?;
    let bytes = fs::read(&shared)?;
    let isolated = p.root.join("独立资源");
    dir(&isolated)?;
    let mut index = p.index()?;
    index["profiles"][0]["modsPath"] = json!(isolated);
    write(&p.index_file(), &index)?;
    let bound = p.active()?;
    assert!(legacy(&bound, ORIGINAL).is_err());
    assert!(fields(&legacy_list(&bound)?, "presets")?.is_empty());
    save_legacy(&bound, &draft(ORIGINAL))?;
    let saved = legacy(&bound, ORIGINAL)?;
    delete_legacy(&bound, ORIGINAL, &saved["revision"])?;
    assert_eq!(fs::read(&shared)?, bytes);
    Ok(())
}

#[test]
fn native_rename_only_depends_on_the_reviewed_me3_and_its_destination() -> Result<()> {
    let (_temp, default, p) = fixture()?;
    save_legacy(&p, &draft("first"))?;
    let mut reviewed = legacy(&p, "first")?;
    let old = legacy_file(&p, "first")?;
    let next = legacy_file(&p, "next")?;
    reviewed["filename"] = json!("next.me3");
    let changed = profile_text(&default.path)?.replace("A.sl2", "changed.sl2");
    atomic(&default.path, &changed)?;
    assert_eq!(save_legacy(&p, &reviewed)?["id"], "next");
    assert!(!old.exists() && next.exists());
    let mut second = legacy(&p, "next")?;
    second["filename"] = json!("last.me3");
    let external = profile_text(&next)? + "\n# edited outside Nmodm";
    atomic(&next, &external)?;
    assert!(save_legacy(&p, &second).is_err());
    assert_eq!(profile_text(&next)?, external);
    assert!(!legacy_file(&p, "last")?.exists());
    assert_eq!(profile_text(&default.path)?, changed);
    Ok(())
}

#[test]
fn a_changed_json_or_new_primary_cannot_replace_a_reviewed_json() -> Result<()> {
    let (_temp, _default, p) = fixture()?;
    let mut old = legacy(&p, ORIGINAL)?;
    old["filename"] = json!("other.me3");
    let original = old_file(&p, ORIGINAL)?;
    let primary = legacy_file(&p, ORIGINAL)?;
    let changed = json!({"name":"不同","params":["--show-logos"]});
    write(&original, &changed)?;
    assert!(save_legacy(&p, &old).is_err());
    assert!(delete_legacy(&p, ORIGINAL, &old["revision"]).is_err());
    let reviewed = legacy(&p, ORIGINAL)?;
    atomic(&primary, inventory::blank(&p))?;
    assert!(prepare(&mut p.clone(), ORIGINAL, strval(&reviewed["revision"])?).is_err());
    assert!(delete_legacy(&p, ORIGINAL, &reviewed["revision"]).is_err());
    assert!(save_legacy(&p, &reviewed).is_err());
    assert_eq!(read(&original)?, changed);
    assert_eq!(profile_text(&primary)?, inventory::blank(&p));
    assert!(!legacy_file(&p, "other")?.exists());
    Ok(())
}
