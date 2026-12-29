use nmodm_diagnostics::{dispatch, verify_trial};
use serde_json::{json, Value};
use std::{fs, path::Path};
fn state(root: &Path) -> Value {
    fs::create_dir_all(root.join("Mods/基础")).unwrap();
    fs::write(root.join("Mods/基础/part.bin"), "data").unwrap();
    json!({"gameId":"sekiro","profileId":"default","modsPath":root.join("Mods"),
        "engine":"me3","engineReady":true,"launchMode":"steam",
        "packages":[{"id":"基础","source":"基础","enabled":true}],"natives":[]})
}
fn run(root: &Path, c: &Value, action: &str, payload: Value) -> Result<Value, String> {
    dispatch(root, json!({"context":c,"action":action,"payload":payload}))
}
#[test]
fn invalid_savefile_and_stale_user_steps_are_blocked() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = state(root);
    c["savefile"] = json!("../private.sl2");
    let blocked = run(root, &c, "preflight", Value::Null).unwrap();
    assert_eq!(blocked["ok"], false);
    c["savefile"] = json!("safe.sl2");
    let draft = run(root, &c, "bisect", Value::Null).unwrap();
    let attempt = |answers: &[&str]| {
        run(
            root,
            &c,
            "bisect",
            json!({"answers":answers,"fingerprint":draft["fingerprint"]}),
        )
    };
    assert_eq!(attempt(&["clear"]).unwrap()["stage"], "notReproduced");
    assert_eq!(attempt(&["fault"]).unwrap()["stage"], "suspect");
    assert!(attempt(&["unknown"]).is_err());
    assert!(attempt(&["clear", "clear"]).is_err());
    assert!(run(root, &c, "bisect", json!({"answers":["fault"]})).is_err());
    assert!(verify_trial(&c, &Value::Null).is_err());
    c["profileId"] = json!("a1234567-abcd-abcd-abcd-123456789abc");
    assert!(verify_trial(&c, &draft["selection"]).is_err());
}
#[test]
fn reject_nested_tree_beyond_limit_and_bounded_inventory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = state(root);
    let mut path = root.join("Mods/基础");
    for _ in 0..49 {
        path = path.join("d")
    }
    fs::create_dir_all(&path).unwrap();
    assert!(run(root, &c, "manifest", Value::Null).is_err());
    c["packages"] = json!(vec![c["packages"][0].clone(); 4097]);
    assert!(run(root, &c, "preflight", Value::Null).is_err());
}
#[test]
fn preserve_native_case_and_optional_semantics() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = state(root);
    fs::write(root.join("Mods/first.dll"), "first").unwrap();
    fs::write(root.join("Mods/second.dll"), "second").unwrap();
    c["natives"] = json!([{"path":"first.dll","enabled":true},{"path":"second.dll","enabled":true,"loadAfter":[{"id":"FIRST.dll"}]}]);
    let blocked = run(root, &c, "preflight", Value::Null).unwrap();
    assert_eq!(blocked["ok"], false);
    c["natives"][1]["loadAfter"][0]["optional"] = json!(true);
    let ok = run(root, &c, "preflight", Value::Null).unwrap();
    assert_eq!(ok["ok"], true);
    assert!(ok["graph"]["edges"].as_array().unwrap().is_empty());
    c["natives"][1]["loadAfter"][0]["id"] = json!("first.dll");
    let connected = run(root, &c, "preflight", Value::Null).unwrap();
    assert_eq!(connected["graph"]["edges"][0]["optional"], true);
}
#[test]
fn no_personal_details_in_local_baseline_and_invalid_or_future_history_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = state(root);
    c["savefile"] = json!("only-local.sl2");
    c["gameVersion"] = json!("private-build");
    let check = run(root, &c, "preflight", Value::Null).unwrap();
    let history = root.join("Games/sekiro/diagnostics-v1.json");
    run(root, &c, "record", check["baseline"].clone()).unwrap();
    let text = fs::read_to_string(&history).unwrap();
    assert!(!text.contains("only-local") && !text.contains("private-build"));
    fs::write(&history, r#"{"version":2,"entries":[]}"#).unwrap();
    assert!(run(root, &c, "record", check["baseline"].clone()).is_err());
    assert_eq!(
        fs::read_to_string(history).unwrap(),
        r#"{"version":2,"entries":[]}"#
    );
}
