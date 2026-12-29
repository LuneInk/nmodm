//! Opt-in live smoke test. No installer or downloaded tool is run. All writes go to a new TempDir.
use nmodm_tools::{dispatch, installed_easytier, installed_me3};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn main() -> Result<(), String> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let sandbox = tempfile::Builder::new()
        .prefix("隔离下载 test-")
        .tempdir_in(dir.join("target"))
        .map_err(|e| e.to_string())?;
    let root = sandbox.path();
    let resources = dir.ancestors().nth(3).unwrap().join("resources");
    let mut failed = Vec::new();
    for (name, args) in [
        ("me3:get-latest", vec![]),
        ("me3-versions", vec![]),
        ("easytier-tool:get-latest", vec![json!(true)]),
        ("me3-version", vec![json!("v0.14.0")]),
        ("me3:download-installer", vec![]),
        ("easytier-tool:download", vec![json!(false)]),
    ] {
        let mut terminal = Value::Null;
        let result = dispatch(root, &resources, name, &args, &mut |channel, progress| {
            assert_eq!(channel, "download:progress");
            terminal = progress;
        });
        match result {
            Ok(v) if v["success"] != false => {
                if v["success"] == true {
                    assert_eq!(terminal["status"], "completed")
                }
                if name == "me3-version" {
                    let exe = installed_me3(root, "auto")?.ok_or("Missing ME3")?;
                    assert!(exe.starts_with(root) && exe.is_file());
                    assert!(exe.with_file_name("me3_mod_host.dll").is_file());
                }
                if name == "me3:download-installer" {
                    let installer = Path::new(v["installerPath"].as_str().unwrap());
                    assert!(installer.starts_with(root) && installer.is_file());
                }
                if name == "easytier-tool:download" {
                    let exe = installed_easytier(root)?.ok_or("Missing EasyTier")?;
                    assert!(exe.starts_with(root) && exe.is_file());
                    assert!(exe.with_file_name("easytier-cli.exe").is_file());
                    assert!(!exe.with_file_name("easytier-web.exe").exists());
                }
                let value = v
                    .get("tagName")
                    .or_else(|| v.get("version"))
                    .cloned()
                    .unwrap_or_else(|| json!(v.as_array().map(Vec::len)));
                println!(
                    "OK {name} {value} {} bytes",
                    terminal["downloaded"].as_u64().unwrap_or(0)
                );
            }
            other => {
                eprintln!("Failed {name}: {other:?}");
                failed.push(name);
            }
        }
    }
    if !failed.is_empty() {
        return Err(failed.join(", "));
    }
    Ok(())
}
