use super::*;
use crate::storage::{dir, write};
use std::cell::Cell;
use tempfile::{TempDir, tempdir};
fn fixture() -> Result<(TempDir, Runtime)> {
    let tmp = tempdir()?;
    let root = tmp.path().join("portable");
    let host = Runtime::new(root.clone(), tmp.path().join("empty resources"))?;
    games::update(&root, "select", &json!("nightreign"), &Value::Null)?;
    let reg = games::update(
        &root,
        "arrange",
        &json!(["ds3", "nightreign", "elden-ring", "sekiro"]),
        &Value::Null,
    )?;
    for id in ["ds3", "nightreign", "elden-ring", "armoredcore6"] {
        let game = Game::new(&root, &reg, id)?;
        dir(&game.default_mods)?;
    }
    Ok((tmp, host))
}
fn set(host: &Runtime, on: bool) -> Result<()> {
    write(
        &host.root.join("manager-preferences.json"),
        &json!({"checkMods":on}),
    )
}
#[test]
fn startup_honors_visibility_disconnection_and_each_active_root() -> Result<()> {
    let (_tmp, host) = fixture()?;
    let disabled = host.handle(
        "games:invoke",
        &[
            json!("nightreign"),
            json!("game:library"),
            json!(["nexus-check", null, true]),
        ],
    )?;
    assert_eq!(disabled["data"]["changed"], json!([]));
    assert!(
        host.handle(
            "games:invoke",
            &[
                json!("nightreign"),
                json!("game:library"),
                json!(["nexus-check", "a", true])
            ]
        )
        .is_err()
    );
    let probe = || {
        host.startup.run_with(
            &host,
            "nightreign",
            || -> Option<u64> { panic!("disabled preference accessed a session") },
            |_, _| panic!("unexpected lookup"),
        )
    };
    assert_eq!(probe()?["checked"], 0);
    set(&host, true)?;
    assert_eq!(
        host.startup.run_with(
            &host,
            "nightreign",
            || None::<u64>,
            |_, _| panic!("no account")
        )?["checked"],
        0
    );
    let reg = games::registry(&host.root)?;
    let er = Game::new(&host.root, &reg, "elden-ring")?.active()?;
    let alt = er
        .ws
        .join("profile-mods")
        .join(uuid::Uuid::new_v4().to_string());
    dir(&alt)?;
    let id = uuid::Uuid::new_v4().to_string();
    write(
        &er.index_file(),
        &json!({"version":1,"gameId":"elden-ring","activeId":id,"profiles":[{"id":id,"name":"other","modsPath":alt}]}),
    )?;
    let mut called = Vec::new();
    let result = host.startup.run_with(
        &host,
        "nightreign",
        || Some(1),
        |profile, tick| {
            called.push(profile.game.id.clone());
            if profile.game.id == "ds3" {
                return Err("unavailable disk".to_owned());
            }
            if profile.game.id == "elden-ring" {
                assert_eq!(profile.mods, alt)
            }
            assert!(host.operation.try_lock().is_ok());
            tick(0, 1)?;
            assert!(host.operation.try_lock().is_ok());
            tick(1, 1)?;
            assert!(host.operation.try_lock().is_err());
            Ok(json!({"checked":1,"changed":["one"]}))
        },
    )?;
    assert!(host.operation.try_lock().is_ok());
    assert_eq!(called, ["ds3", "nightreign", "elden-ring"]);
    assert_eq!(
        result["changed"],
        json!(["nightreign/one", "elden-ring/one"])
    );
    assert_eq!(result["checked"], 2);
    assert_eq!(games::registry(&host.root)?, reg);
    Ok(())
}
#[test]
fn startup_discards_pending_metadata_on_session_preference_or_document_change() -> Result<()> {
    for cause in [
        "preferences",
        "account",
        "reload",
        "hidden",
        "profile",
        "busy",
        "rate-limit",
        "auth",
    ] {
        let (_tmp, host) = fixture()?;
        set(&host, true)?;
        let version = Cell::new(1);
        let mut calls = 0;
        let result = host.startup.run_with(
            &host,
            "nightreign",
            || Some(version.get()),
            |p, tick| {
                calls += 1;
                tick(0, 2)?;
                if calls != 1 {
                    return Ok(json!({"checked":0,"changed":[]}));
                }
                assert_eq!(p.game.id, "ds3");
                let _busy = match cause {
                    "preferences" => {
                        set(&host, false).unwrap();
                        None
                    }
                    "account" => {
                        version.set(2);
                        None
                    }
                    "reload" => {
                        host.document_started();
                        None
                    }
                    "hidden" => {
                        games::update(&host.root, "arrange", &json!(["nightreign"]), &Value::Null)
                            .unwrap();
                        None
                    }
                    "profile" => {
                        let id=uuid::Uuid::new_v4().to_string();
                        write(&p.index_file(),&json!({"version":1,"gameId":"ds3","activeId":id,"profiles":[{"id":id,"name":"different profile"}]})).unwrap();
                        None
                    }
                    "busy" => Some(host.operation.lock().unwrap()),
                    "rate-limit" => return Err("HTTP 429".to_owned()),
                    "auth" => return Err("HTTP 401".to_owned()),
                    _ => unreachable!(),
                };
                assert!(tick(2, 2).is_err(), "{cause}");
                Err("cancelled".into())
            },
        )?;
        assert_eq!(result["changed"], json!([]));
        assert_eq!(
            calls,
            if cause == "hidden" {
                2
            } else if matches!(cause, "busy" | "profile") {
                3
            } else {
                1
            },
            "{cause}"
        );
    }
    Ok(())
}
