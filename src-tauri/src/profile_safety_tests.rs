//! Actual native IPC routes, including a simulated unmounted volume. The only
//! directories opened by these tests live in the temporary fixture.
use super::*;
use crate::{host::Runtime, library};
use std::fs;
use tempfile::{TempDir, tempdir};

struct Fixture {
    tmp: TempDir,
    host: Runtime,
    game: Game,
}
impl Fixture {
    fn new() -> Result<Self> {
        let tmp = tempdir()?;
        let root = tmp.path().join("临时管理器");
        let host = Runtime::new(root.clone(), tmp.path().join("resources"))?;
        let reg = games::update(&root, "select", &json!("elden-ring"), &Value::Null)?;
        let game = Game::new(&root, &reg, "elden-ring")?;
        Ok(Self { tmp, host, game })
    }
    fn invoke(&self, ch: &str, args: Value) -> Result<Value> {
        let out = self
            .host
            .handle("games:invoke", &[json!(self.game.id), json!(ch), args])?;
        ensure!(out["success"] == true, "{out}");
        Ok(out["data"].clone())
    }
    fn named(&self) -> Result<Profile> {
        let ordinal = fields(&self.game.index()?, "profiles")?.len() + 1;
        let row = self.invoke(
            "game:profiles-create",
            json!([format!("独立方案 {ordinal}")]),
        )?;
        self.game.profile(strval(&row["id"])?)
    }
    fn assign(&self, p: &Profile, path: &Path) -> Result<Profile> {
        let old = editor(p)?;
        set_folder(p, Some(path.to_path_buf()), &old["version"])?;
        self.game.profile(&p.id)
    }
    fn read(&self, p: &Profile) -> Result<Value> {
        self.invoke("game:manager", json!(["profile", p.id]))
    }
    fn activate(&self, id: &str) -> Result<()> {
        self.invoke("game:profiles-activate", json!([id]))?;
        Ok(())
    }
    fn disconnected_path(&self) -> PathBuf {
        self.tmp.path().join("移动盘").join("Mods")
    }
}
struct Offline;
impl Offline {
    fn new(path: &Path) -> Self {
        DISCONNECTED.with_borrow_mut(|v| assert!(v.replace(path.to_owned()).is_none()));
        Self
    }
}
impl Drop for Offline {
    fn drop(&mut self) {
        DISCONNECTED.with_borrow_mut(|v| *v = None);
    }
}

fn community_fixture(f: &Fixture, raw: &str) -> Result<Profile> {
    let g = &f.game;
    let source = nmodm_sharing::ImportSource::community(&g.ws, "社区方案");
    let plan = source.prepare(imported(g, raw)?, &g.default_mods)?;
    assert_eq!(plan.summary()["unresolved"], 1);
    let added = plan.commit(&mut |_, _, _, _| Ok(()), |name, doc, base, _| {
        add(g, name, doc, base, None, false)
    })?;
    let p = g.profile(strval(&added["id"])?)?;
    assert_ne!(g.active()?.id, p.id);
    f.activate(&p.id)?;
    Ok(p)
}

#[test]
fn pending_items_without_links_are_visible_until_explicitly_matched() -> Result<()> {
    let f = Fixture::new()?;
    let asset = f.game.default_mods.join("本机版本/parts/item.dcx");
    atomic(&asset, b"fixture")?;
    let p = community_fixture(
        &f,
        r#"
        start_online=true
        metadata={install_script="setup.ps1"}
        [[packages]]
        path="mods/海外版本"
        id="sample"
        enabled=true
    "#,
    )?;
    let doc = parse(&profile_text(&p.path)?, &f.game)?;
    assert_eq!(doc["start_online"], false);
    assert!(doc.get("metadata").is_none());
    assert_eq!(doc["packages"][0]["enabled"], false);
    let query = || f.invoke("game:manager", json!(["requirements", p.id]));
    let list = query()?;
    assert_eq!(list["rows"][0]["pending"], true);
    assert!(list["rows"][0].get("id").is_none());
    assert_eq!(list["packages"], json!(["本机版本"]));
    let mut input = json!({"section":"packages","index":0,"version":list["version"]});
    assert!(
        f.invoke("game:manager", json!(["bind", p.id, input]))
            .is_err()
    );
    assert_eq!(parse(&profile_text(&p.path)?, &f.game)?, doc);
    input["location"] = json!("本机版本");
    f.invoke("game:manager", json!(["bind", p.id, input]))?;
    assert_eq!(query()?["rows"], json!([]));
    let doc = parse(&profile_text(&p.path)?, &f.game)?;
    assert_eq!(doc["packages"][0]["enabled"], true);
    assert!(doc["packages"][0].get("nmodm_pending").is_none());
    assert_eq!(fs::read(asset)?, b"fixture");
    Ok(())
}

#[test]
fn numeric_answers_stay_numeric_and_cannot_replace_groups() -> Result<()> {
    for ext in ["json", "toml"] {
        let f = Fixture::new()?;
        let folder = f.game.default_mods.join("Filter");
        let plugin = folder.join("local.dll");
        atomic(&plugin, b"inert")?;
        let p = community_fixture(
            &f,
            r#"
            [[natives]]
            path="mods/Remote/filter.dll"
            user_prompts=[{key="Graphics.Scale",type="number",required=true}]
            config_overrides={ Graphics={ Scale=1 } }
        "#,
        )?;
        let pre = format!("\u{feff}{}", profile_text(&p.path)?);
        atomic(&p.path, &pre)?;
        let list = f.invoke("game:manager", json!(["requirements", p.id]))?;
        let name = format!("Filter/config.{ext}");
        let file = f.game.default_mods.join(&name);
        let (initial, nested) = if ext == "json" {
            (
                r#"{"Graphics":{"Scale":1,"Keep":true}}"#,
                r#"{"Graphics":{"Scale":{"x":1}}}"#,
            )
        } else {
            (
                "[Graphics]\nScale=1\nKeep=true\n",
                "[Graphics.Scale]\nx=1\n",
            )
        };
        let attempt = |answer: &str| -> Result<Value> {
            let entry = f.invoke("game:library", json!(["config", name]))?;
            let input = json!({
                "section":"natives","index":0,"version":list["version"],
                "location":"Filter/local.dll","config":name,"configVersion":entry["version"],
                "answers":{"Graphics.Scale":answer}
            });
            f.invoke("game:manager", json!(["bind", p.id, input]))
        };
        atomic(&file, nested)?;
        assert!(attempt("1.5").is_err());
        assert_eq!(fs::read_to_string(&file)?, nested);
        atomic(&file, initial)?;
        assert!(attempt("NaN").is_err());
        assert_eq!(fs::read_to_string(&file)?, initial);
        assert_eq!(fs::read_to_string(&p.path)?, pre);
        attempt("1.5")?;
        let data = text(&file)?;
        let updated: Value = if ext == "json" {
            serde_json::from_str(&data)?
        } else {
            toml::from_str(&data)?
        };
        assert_eq!(updated["Graphics"]["Scale"], 1.5);
        assert_eq!(updated["Graphics"]["Keep"], true);
        assert_eq!(fs::read_to_string(p.path.with_extension("me3.bak"))?, pre);
        assert_eq!(
            fs::read_to_string(folder.join(format!("config.{ext}.nmodm.bak")))?,
            initial
        );
    }
    Ok(())
}

#[test]
fn coincident_local_path_needs_binding_before_inventory_can_enable_it() -> Result<()> {
    let f = Fixture::new()?;
    let file = f.game.default_mods.join("Filter/local.dll");
    atomic(&file, b"inert fixture")?;
    let p = community_fixture(
        &f,
        r#"
        [[natives]]
        path="mods/Filter/local.dll"
        enabled=true
    "#,
    )?;
    let mut state = f.invoke("game:manager", json!(["inventory"]))?;
    assert_eq!(state["natives"][0]["enabled"], false);
    let original = fs::read(&p.path)?;
    state["natives"][0]["enabled"] = json!(true);
    let error = f
        .invoke(
            "game:manager",
            json!(["inventory-save", state["revision"], state]),
        )
        .unwrap_err();
    assert!(error.to_string().contains("Match this item"), "{error:#}");
    assert_eq!(fs::read(&p.path)?, original);
    let list = f.invoke("game:manager", json!(["requirements", p.id]))?;
    let input = json!({"section":"natives","index":0,"version":list["version"],"location":"Filter/local.dll"});
    f.invoke("game:manager", json!(["bind", p.id, input]))?;
    let doc = parse(&profile_text(&p.path)?, &f.game)?;
    assert!(doc["natives"][0].get("nmodm_pending").is_none());
    let state = f.invoke("game:manager", json!(["inventory"]))?;
    assert_eq!(state["natives"][0]["enabled"], true);
    f.invoke(
        "game:manager",
        json!(["inventory-save", state["revision"], state]),
    )?;
    assert_eq!(fs::read(file)?, b"inert fixture");
    Ok(())
}

#[test]
fn mixed_absolute_separators_do_not_discard_extension_fields_or_duplicate_a_file() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    let path = p.mods.join("Filter").join("main.dll");
    atomic(&path, b"inert fixture")?;
    let mixed = p.mods.join("Filter/main.dll");
    let doc = json!({
        "profileVersion":"v1","packages":[],
        "natives":[{"path":mixed,"enabled":false,"user_extension":{"notes":"保留"},"config_overrides":{"Graphics.Scale":1.25}}]
    });
    let mut alias = doc.clone();
    list(&mut alias["natives"])?.push(json!({"path":path,"enabled":false}));
    assert!(validate_document(&alias, &p.path, &p.mods).is_err());
    atomic(&p.path, render(&doc)?)?;
    f.activate(&p.id)?;
    let mut state = f.invoke("game:manager", json!(["inventory"]))?;
    assert_eq!(fields(&state, "natives")?.len(), 1);
    state["natives"][0]["enabled"] = json!(true);
    f.invoke(
        "game:manager",
        json!(["inventory-save", state["revision"], state]),
    )?;
    let saved = parse(&profile_text(&p.path)?, &f.game)?;
    let row = &saved["natives"][0];
    assert_eq!(row["enabled"], true);
    assert_eq!(row["user_extension"]["notes"], "保留");
    assert_eq!(row["config_overrides"]["Graphics.Scale"], 1.25);
    Ok(())
}

#[test]
fn deleting_a_profile_checks_the_reviewed_revision_and_keeps_unknown_files() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    let entry = f.read(&p)?;
    let remove = |version: Value| f.invoke("game:profiles-delete", json!([p.id, version]));
    let before = fs::read(p.index_file())?;
    let changed = b"profileVersion = \"v1\"\nmem_patch = true\n";
    atomic(&p.path, changed)?;
    assert!(remove(entry["version"].clone()).is_err());
    assert!(remove(Value::Null).is_err());
    assert_eq!(fs::read(&p.path)?, changed);
    assert_eq!(fs::read(p.index_file())?, before);

    let fresh = f.read(&p)?;
    let damaged = b"unexpected and incomplete TOML";
    atomic(&p.path, damaged)?;
    assert!(remove(fresh["version"].clone()).is_err());
    assert_eq!(fs::read(&p.path)?, damaged);
    remove(Value::Null)?;
    assert_eq!(
        fs::read(&p.path)?,
        damaged,
        "Detaching an unreadable file must preserve it"
    );
    assert!(f.game.profile(&p.id).is_err());

    let other = f.named()?;
    let current = f.read(&other)?;
    f.invoke(
        "game:profiles-delete",
        json!([other.id, current["version"]]),
    )?;
    assert!(!other.path.exists());
    let legacy = f.named()?;
    f.invoke("game:profiles-delete", json!([legacy.id]))?;
    assert!(
        !legacy.path.exists(),
        "The legacy ID-only operation must still work"
    );
    Ok(())
}

#[test]
fn changing_index_or_document_after_review_never_publishes_a_partial_edit() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    let path = p.index_file();
    let (index, version) = p.checked_index()?;
    let body = bytes(&p.path, LIMIT)?;
    let expected = [
        (&path as &Path, version),
        (&p.path as &Path, Some(digest(&body))),
    ];
    let send = || {
        commit_checked(
            &p.root,
            vec![change(path.clone(), &index)?, (p.path.clone(), None)],
            &expected,
        )
    };
    let revised = b"mem_patch=true";
    atomic(&p.path, revised)?;
    assert!(send().is_err());
    assert_eq!(fs::read(&p.path)?, revised);
    assert_eq!(p.index()?, index);
    atomic(&p.path, &body)?;
    let other = f.named()?;
    let new_index = p.index()?;
    assert_ne!(new_index, index);
    assert!(send().is_err());
    assert_eq!(fs::read(&p.path)?, body);
    assert_eq!(p.index()?, new_index);
    assert!(f.game.profile(&other.id).is_ok());
    Ok(())
}

#[test]
fn offline_binding_keeps_its_path_and_other_profiles_are_usable() -> Result<()> {
    let f = Fixture::new()?;
    let path = f.disconnected_path();
    let asset = path.join("one/parts/item.dcx");
    atomic(&asset, b"protected")?;
    let p = f.assign(&f.named()?, &path)?;
    let original = fs::read(&p.path)?;
    let shown = f.read(&p)?;
    f.activate(&p.id)?;
    let active = f.game.index()?;
    {
        let _offline = Offline::new(&path);
        assert!(absolute(&path).is_err());
        assert!(absolute_syntax(&path).is_ok());
        assert_eq!(f.game.index()?, active);
        let list = f.invoke("game:profiles-list", json!([]))?;
        assert_eq!(list["activeId"], p.id);
        assert_eq!(list["profiles"][1]["modsPath"], json!(path));
        assert_eq!(f.read(&p)?["modsPath"], json!(path));
        assert_eq!(f.read(&p)?["version"], shown["version"]);
        for (ch, args) in [
            ("game:manager", json!(["inventory"])),
            (
                "game:manager",
                json!(["profile-save",p.id,shown["version"],{"mem_patch":true}]),
            ),
            ("game:vault", json!([p.id,{"action":"list"}])),
        ] {
            assert!(f.invoke(ch, args).is_err());
        }
        assert!(
            !f.game.default_mods.exists(),
            "A fallback directory was created"
        );
        assert_eq!(fs::read(&p.path)?, original);
        f.activate("default")?;
        assert!(f.activate(&p.id).is_err());
        assert_eq!(f.game.index()?["activeId"], "default");
        assert!(f.invoke("game:manager", json!(["inventory"])).is_ok());
        assert_eq!(f.read(&p)?["modsPath"], json!(path));
        assert!(f.named().is_ok(), "An unrelated profile cannot be created");
    }
    f.activate(&p.id)?;
    assert_eq!(f.game.active()?.mods, path);
    assert_eq!(fs::read(asset)?, b"protected");
    assert_eq!(fs::read(&p.path)?, original);
    Ok(())
}

#[test]
fn an_explicit_offline_reset_rejects_stale_versions_and_keeps_the_document() -> Result<()> {
    let f = Fixture::new()?;
    let folder = f.disconnected_path();
    dir(&folder)?;
    let p = f.assign(&f.named()?, &folder)?;
    let raw = format!(
        "# retain this comment\r\nprofileVersion = \"v1\"\r\n[[packages]]\r\nid = \"A\"\r\npath = {}\r\n",
        json!(folder.join("A"))
    );
    atomic(&p.path, &raw)?;
    f.activate(&p.id)?;
    let _offline = Offline::new(&folder);
    let before = f.read(&p)?;
    let reset = |version: &Value| f.invoke("game:manager", json!(["profile-reset", p.id, version]));
    assert!(reset(&Value::Null).is_err());
    assert!(reset(&json!("obsolete")).is_err());
    assert_eq!(f.game.active()?.mods, folder);
    let after = reset(&before["version"])?;
    assert_eq!(after["modsPath"], Value::Null);
    assert_eq!(after["content"], raw);
    assert_eq!(after["active"], true);
    assert_ne!(before["version"], after["version"]);
    assert_eq!(fs::read(&p.path)?, raw.as_bytes());
    assert_eq!(f.game.active()?.mods, p.default_mods);
    assert!(reset(&before["version"]).is_err());
    Ok(())
}

#[test]
fn pending_transactions_cannot_be_bypassed_by_switch_or_reset() -> Result<()> {
    let f = Fixture::new()?;
    let folder = f.disconnected_path();
    dir(&folder)?;
    let p = f.assign(&f.named()?, &folder)?;
    f.activate(&p.id)?;
    let entry = f.read(&p)?;
    let index = fs::read(p.index_file())?;
    let journal = folder.join(".nmodm/mod-vault/pending.json");
    atomic(&journal, b"damaged")?;
    assert!(f.activate("default").is_err());
    assert!(
        f.invoke(
            "game:manager",
            json!(["profile-reset", p.id, entry["version"]])
        )
        .is_err()
    );
    assert_eq!(fs::read(&journal)?, b"damaged");
    assert_eq!(fs::read(p.index_file())?, index);
    let alternate = f.tmp.path().join("另一个盘");
    atomic(
        &alternate.join(".nmodm/mod-vault/pending.json"),
        b"unfinished",
    )?;
    assert!(f.assign(&p, &alternate).is_err());
    assert_eq!(fs::read(p.index_file())?, index);
    Ok(())
}

#[test]
fn reserved_and_cross_game_libraries_cannot_be_assigned_or_written() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    let root = &p.root;
    let default = root.join("Mods");
    let protected = default.join("Old/parts/a.dcx");
    atomic(&protected, b"Nightreign")?;
    let other = Game::new(root, &games::registry(root)?, "sekiro")?;
    let external = f.tmp.path().join("other-game/Mods");
    dir(&external.join("nested"))?;
    let named = action(&other, "create", &[json!("另一款")])?;
    let other_p = other.profile(strval(&named["id"])?)?;
    set_folder(
        &other_p,
        Some(external.clone()),
        &editor(&other_p)?["version"],
    )?;
    let index = fs::read(p.index_file())?;
    for folder in [
        default.clone(),
        default.join("Old"),
        external.clone(),
        external.join("nested"),
        f.tmp.path().join("other-game"),
        other.default_mods.clone(),
    ] {
        dir(&folder)?;
        assert!(
            f.assign(&p, &folder).is_err(),
            "Accepted {}",
            folder.display()
        );
        assert_eq!(fs::read(p.index_file())?, index);
    }
    // A legacy index may already contain an unsafe binding. Display/reset it,
    // but fail closed for inventory and vault access.
    let mut old = p.index()?;
    old["activeId"] = json!(p.id);
    old["profiles"][0]["modsPath"] = json!(default);
    write(&p.index_file(), &old)?;
    let before = f.read(&p)?;
    assert!(
        f.invoke("game:vault", json!([p.id,{"action":"list"}]))
            .is_err()
    );
    assert!(f.invoke("game:manager", json!(["inventory"])).is_err());
    assert!(library::recover(&f.game.active()?).is_err());
    assert!(!default.join(".nmodm").exists());
    f.invoke(
        "game:manager",
        json!(["profile-reset", p.id, before["version"]]),
    )?;
    assert_eq!(fs::read(protected)?, b"Nightreign");
    assert_eq!(f.game.active()?.mods, p.default_mods);
    Ok(())
}

#[test]
fn managed_backups_and_other_games_are_not_export_destinations() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    for file in [
        p.root.join("Mods/list/旧预设.me3"),
        p.root.join("me3p/legacy.toml"),
        p.root.join("Games/sekiro/mod-backups/version/saved.toml"),
        p.root.join("Games/elden-ring/runtime-options.toml"),
        p.root
            .join("Games/custom-1edb6d60-4645-4473-8b12-ef206f680e54/profiles/retained.me3"),
    ] {
        atomic(&file, b"preserve")?;
        assert!(export(&p, &file, "v1").is_err());
        assert!(
            check_export(&p, &file.with_extension("zip")).is_err()
                || file.ends_with("runtime-options.toml")
        );
        assert_eq!(fs::read(&file)?, b"preserve");
    }
    let user_path = f.tmp.path().join("exported.me3");
    export(&p, &user_path, "v1")?;
    parse(&profile_text(&user_path)?, &p.game)?;
    Ok(())
}

#[test]
fn editing_backs_up_exact_original_bytes_and_duplicate_can_share_own_folder() -> Result<()> {
    let f = Fixture::new()?;
    let folder = f.disconnected_path();
    dir(&folder)?;
    let p = f.assign(&f.named()?, &folder)?;
    let raw = b"\xef\xbb\xbf# comment\r\nprofileVersion = \"v1\"\r\nstart_online = false\r\n";
    atomic(&p.path, raw)?;
    let prev = f.read(&p)?;
    let result = f.invoke(
        "game:manager",
        json!(["profile-save",p.id,prev["version"],{"mem_patch":true}]),
    )?;
    assert_eq!(result["options"]["mem_patch"], true);
    assert_eq!(fs::read(p.path.with_extension("me3.bak"))?, raw);
    let copy = f.invoke("game:profiles-copy", json!([p.id, "副本"]))?;
    assert_eq!(copy["modsPath"], json!(folder));
    f.activate(strval(&copy["id"])?)?;
    let current = f.game.active()?;
    assert_eq!(current.mods, folder);
    library::recover(&current)?;
    Ok(())
}

#[test]
fn new_elden_ring_defaults_disable_patch_but_legacy_omission_survives_edits() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.game.active()?;
    inventory::ensure_profile(&p)?;
    assert_eq!(editor(&p)?["options"]["mem_patch"], false);
    assert_eq!(editor(&f.named()?)?["options"]["mem_patch"], false);
    let original = profile_text(&p.path)?.replace("mem_patch = false\n", "");
    atomic(&p.path, &original)?;
    let state = inventory::read_state(&p)?;
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    assert_eq!(profile_text(&p.path)?, original);
    assert!(editor(&p)?["options"].get("mem_patch").is_none());
    let changed = original.replace("start_online = false", "start_online = true");
    atomic(&p.path, &changed)?;
    assert!(inventory::read_state(&p).is_err());
    assert_eq!(profile_text(&p.path)?, changed);
    Ok(())
}

#[test]
fn fork_combines_save_and_patch_options_without_touching_the_default() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.game.active()?;
    inventory::ensure_profile(&p)?;
    let legacy = profile_text(&p.path)?.replace("mem_patch = false\n", "");
    atomic(&p.path, &legacy)?;
    let name = "My Mods";
    let engine = p.ws.join("engine-options.json");
    write(
        &engine,
        &json!({"version":1,"gameId":"elden-ring","profiles":{"default":{"preference":"yafsml"}}}),
    )?;
    let original = bytes(&p.path, LIMIT)?;
    let rev = inventory::revision(&p)?;
    let options = json!({"name":name,"revision":rev,"separateSave":true,"disableMemory":true});
    let mut stale = options.clone();
    stale["revision"] = json!("stale");
    assert!(
        f.invoke("game:profiles-copy", json!(["default", stale]))
            .is_err()
    );
    assert_eq!(f.game.active()?.id, "default");
    let copy = f.invoke("game:profiles-copy", json!(["default", options]))?;
    let active = f.game.active()?;
    assert_eq!(copy["id"], active.id);
    assert_eq!(copy["active"], true);
    assert_eq!(
        read(&engine)?["profiles"][&active.id]["preference"],
        "yafsml"
    );
    let data = editor(&active)?;
    assert_eq!(
        data["options"]["savefile"],
        format!("Nmodm-{}.sl2", active.id)
    );
    assert_eq!(data["options"]["mem_patch"], false);
    assert_eq!(bytes(&p.path, LIMIT)?, original);
    assert!(
        f.invoke("game:profiles-copy", json!(["default", options]))
            .is_err()
    );
    let duplicate = json!({"name":" my mods ","revision":inventory::revision(&active)?,
        "separateSave":true,"disableMemory":false});
    assert!(
        f.invoke("game:profiles-copy", json!([active.id, duplicate]))
            .is_err()
    );
    assert_eq!(fields(&f.game.index()?, "profiles")?.len(), 1);
    assert_eq!(f.game.active()?.id, active.id);
    assert!(!p.root.join(strval(&copy["savefile"])?).exists());
    Ok(())
}

#[test]
fn broken_pack_still_locks_the_source_profile_until_unlinked() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.game.active()?;
    inventory::ensure_profile(&p)?;
    let rev = inventory::revision(&p)?;
    let original = bytes(&p.path, LIMIT)?;
    let pack = p.root.join("missing.ini");
    write(
        &p.ws.join("engine-options.json"),
        &json!({"version":1,"gameId":"elden-ring","profiles":{"default":{"preference":"me3","packPath":pack}}}),
    )?;
    assert_eq!(inventory::result(&p)?["packPath"], json!(pack));
    assert!(inventory::save(&p, &inventory::empty(), &rev).is_err());
    let options = json!({"name":"Test","revision":rev,"separateSave":true,"disableMemory":true});
    assert!(fork_active(&f.game, "default", &options, false).is_err());
    assert_eq!(bytes(&p.path, LIMIT)?, original);
    assert!(fields(&p.index()?, "profiles")?.is_empty());
    Ok(())
}

#[test]
fn both_copy_routes_keep_inactive_rows_legacy_links_and_engine_choices() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.game.active()?;
    let store = p.ws.join("engine-options.json");
    write(
        &store,
        &json!({"version":1,"gameId":"elden-ring","profiles":{"default":{"preference":"yafsml"}}}),
    )?;
    let state = json!({"packages":[
        {"enabled":false,"id":"Opt","source":"Opt","isExternal":false,"comment":"保留","loadAfter":[{"id":"Base","optional":true}]}
    ],"natives":[{"path":"Opt/mod.dll","enabled":false,"isExternal":false,"comment":"插件","optional":true,"loadEarly":true}]});
    inventory::save(&p, &state, &inventory::revision(&p)?)?;
    let linked = p.root.join("external/FX");
    write(
        &p.registry_file(),
        &json!({"packages":{"FX":linked},"mod_comments":{"FX":"仅登记"},"natives":{},"native_comments":{}}),
    )?;
    let original = inventory::read_state(&p)?;
    let raw = bytes(&p.path, LIMIT)?;
    let normal = f.invoke("game:profiles-copy", json!([p.id, "普通副本"]))?;
    assert_eq!(normal["active"], false);
    assert_eq!(f.game.active()?.id, p.id);
    let fork = f.invoke("game:profiles-copy",json!([p.id,{
        "name":"工作区副本","separateSave":false,"disableMemory":false,"revision":inventory::revision(&p)?
    }]))?;
    assert_eq!(fork["active"], true);
    assert_eq!(fork["id"], f.game.active()?.id);
    for row in [&normal, &fork] {
        let copy = f.game.profile(strval(&row["id"])?)?;
        let snapshot = inventory::read_state(&copy)?;
        assert_eq!(snapshot["packages"][0]["enabled"], false);
        assert_eq!(snapshot["packages"][0]["comment"], "保留");
        assert_eq!(snapshot["packages"][0]["loadAfter"][0]["id"], "Base");
        assert_eq!(snapshot["packages"][1]["comment"], "仅登记");
        assert_eq!(snapshot["packages"][1]["enabled"], false);
        assert_eq!(snapshot["natives"][0]["optional"], true);
        assert_eq!(snapshot["natives"][0]["loadEarly"], true);
        assert_eq!(snapshot["natives"][0]["comment"], "插件");
        assert_eq!(read(&store)?["profiles"][&copy.id]["preference"], "yafsml");
        assert_eq!(compare(&f.game, &p.id, &copy.id)?, json!([]));
    }
    let inactive = f.invoke("game:profiles-copy", json!([normal["id"], "第三份"]))?;
    assert_eq!(inactive["active"], false);
    assert_eq!(fork["id"], f.game.active()?.id);
    assert_eq!(bytes(&p.path, LIMIT)?, raw);
    assert_eq!(inventory::read_state(&p)?, original);
    Ok(())
}

#[test]
fn copying_original_drops_only_binding_and_leaves_source_locked() -> Result<()> {
    let f = Fixture::new()?;
    let p = f.named()?;
    let path = p.ws.join("engine-options.json");
    let pack = p.root.join("missing.ini");
    let tool = json!({"path":p.root.join("tools/me3.exe"),"hashes":{"me3.exe":"sample"}});
    let mut config = json!({"version":1,"gameId":"elden-ring","profiles":{}});
    config["profiles"][&p.id] = json!({"preference":"custom","custom":tool,"packPath":pack});
    write(&path, &config)?;
    let out = f.invoke("game:profiles-copy", json!([p.id, "独立副本"]))?;
    let engine = read(&path)?;
    assert_eq!(engine["profiles"][&p.id], config["profiles"][&p.id]);
    let entry = &engine["profiles"][strval(&out["id"])?];
    assert_eq!(entry["preference"], "custom");
    assert_eq!(entry["custom"], tool);
    assert!(entry.get("packPath").is_none());
    assert!(
        f.invoke("game:profiles-rename", json!([p.id, "无效"]))
            .is_err()
    );
    assert!(f.invoke("game:profiles-delete", json!([p.id])).is_err());
    assert!(p.path.exists());
    let delta = compare(&f.game, &p.id, strval(&out["id"])?)?;
    assert_eq!(delta[0]["key"], "Engine");
    Ok(())
}

#[test]
fn profile_names_are_unique_on_write_and_repeat_imports_get_suffixes() -> Result<()> {
    let f = Fixture::new()?;
    let first = f.invoke("game:profiles-create", json!([" Hero "]))?;
    assert_eq!(first["name"], "Hero");
    assert!(f.invoke("game:profiles-create", json!(["hero"])).is_err());
    assert!(
        f.invoke("game:profiles-copy", json!(["default", "  HERO "]))
            .is_err()
    );
    let other = f.named()?;
    assert!(
        f.invoke("game:profiles-rename", json!([other.id, "hEro"]))
            .is_err()
    );
    f.invoke("game:profiles-rename", json!([first["id"], "HERO"]))?;
    let long = "🌟".repeat(40);
    let source = parse(&inventory::blank(&other), &f.game)?;
    for (name, expected) in [
        ("hero".to_string(), "hero 2".to_string()),
        (long.clone(), long.clone()),
        (long, format!("{} 2", "🌟".repeat(39))),
    ] {
        let added = add(&f.game, &name, source.clone(), &f.game.ws, None, false)?;
        assert_eq!(added["name"], expected);
    }
    let mut index = f.game.index()?;
    index["profiles"][1]["name"] = json!("HERO");
    write(&f.game.index_file(), &index)?;
    assert_eq!(f.game.profile(&other.id)?.name, "HERO");
    f.invoke("game:profiles-rename", json!([other.id, "修复重名"]))?;
    Ok(())
}
