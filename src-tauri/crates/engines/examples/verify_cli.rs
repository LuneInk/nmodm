//! Opt-in, non-launching check for a prepared Windows x64 release.
use nmodm_engines::dispatch;
use serde_json::json;
use std::{ffi::OsStr, path::Path, process::Command};

fn main() -> Result<(), String> {
    if !cfg!(windows) {
        return Err("Windows x64 only".into());
    }
    let resources = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .join("resources");
    let fixture = tempfile::Builder::new()
        .prefix("Nmodm 隔离路径 ")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let root = fixture.path();
    let mut first = true;
    for id in ["elden-ring", "nightreign", "sekiro", "ds3", "armoredcore6"] {
        let plan = dispatch(
            root,
            &resources,
            json!({"op":"plan","gameId":id,"mode":"steam"}),
        )?;
        let exe = Path::new(plan["executable"].as_str().unwrap());
        if exe != resources.join("engines/me3/bin/me3.exe") || plan["version"] != "0.14.0" {
            return Err("Unverified command".into());
        }
        let run = |args: &[&OsStr]| -> Result<String, String> {
            let mut cmd = Command::new(exe);
            cmd.current_dir(root).args(args).env_clear();
            for key in ["SystemRoot", "WINDIR", "SystemDrive"] {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
            for key in [
                "APPDATA",
                "LOCALAPPDATA",
                "HOME",
                "USERPROFILE",
                "TEMP",
                "TMP",
                "XDG_CONFIG_HOME",
                "XDG_DATA_HOME",
                "XDG_CACHE_HOME",
            ] {
                cmd.env(key, root);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let response = cmd.output().map_err(|e| e.to_string())?;
            if !response.status.success() {
                return Err(String::from_utf8_lossy(&response.stderr).into_owned());
            }
            Ok(String::from_utf8_lossy(&response.stdout).into_owned())
        };
        if first {
            let version = run(&["--version".as_ref()])?;
            let help = run(&["--help".as_ref()])?;
            if !version.contains("0.14.0") || !help.contains("profile show") {
                return Err("CLI identity failed".into());
            }
            println!("{} --help OK", version.trim());
            // Show a name that is present in two isolated profile directories.
            // v0.14 accepts --config-file, but applies only me3.toml in cwd.
            let dir_a = root.join("A-local-目录");
            let dir_b = root.join("B-selected-目录");
            let chosen = root.join("selected.toml");
            for (dir, options) in [(&dir_a, root.join("me3.toml")), (&dir_b, chosen.clone())] {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                std::fs::write(
                    dir.join("synthetic-config-check.me3"),
                    "profileVersion='v1'\nstart_online=false\n[[supports]]\ngame='eldenring'\n",
                )
                .map_err(|e| e.to_string())?;
                std::fs::write(
                    &options,
                    format!(
                        "profile_dir = {}\n",
                        toml::Value::String(dir.to_string_lossy().into_owned())
                    ),
                )
                .map_err(|e| e.to_string())?;
            }
            let ignored = run(&[
                "--crash-reporting=false".as_ref(),
                "--config-file".as_ref(),
                chosen.as_os_str(),
                "profile".as_ref(),
                "show".as_ref(),
                "synthetic-config-check".as_ref(),
            ])?;
            if !ignored.contains("A-local-") || ignored.contains("B-selected-") {
                return Err("Unexpected behavior of --config-file".into());
            }
            let applied = run(&[
                "--config-file".as_ref(),
                chosen.as_os_str(),
                "--windows-binaries-dir".as_ref(),
                exe.parent().unwrap().as_os_str(),
                "--crash-reporting=false".as_ref(),
                "--profile-dir".as_ref(),
                dir_b.as_os_str(),
                "--steam-dir".as_ref(),
                root.as_os_str(),
                "profile".as_ref(),
                "show".as_ref(),
                "synthetic-config-check".as_ref(),
            ])?;
            if !applied.contains("B-selected-") || applied.contains("A-local-") {
                return Err("Explicit options were not applied".into());
            }
            println!("profile show: --config-file alone chose A, explicit --profile-dir chose B; UTF-8 paths and global CLI options OK");
            // The show command iterates the original declarations. The ordering below
            // is computed separately with the source-compatible dependency sorter.
            for label in ["A", "B", "C"] {
                std::fs::create_dir_all(root.join(format!("fixture-{label}")))
                    .map_err(|e| e.to_string())?;
            }
            for order in ["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"] {
                let ids = order.chars().map(|c| c.to_string()).collect::<Vec<_>>();
                let mut text =
                    "profileVersion='v1'\nstart_online=false\n[[supports]]\ngame='eldenring'\n"
                        .to_owned();
                let mut after = Vec::new();
                for label in &ids {
                    text.push_str(&format!(
                        "\n[[packages]]\nid='{label}'\nsource='fixture-{label}'\n"
                    ));
                    if label != "C" {
                        text.push_str("load_after=[{id='C',optional=false}]\n");
                        after.push(vec![("C".to_owned(), false)]);
                    } else {
                        after.push(vec![]);
                    }
                }
                let path = root.join(format!("ordering-{order}.me3"));
                std::fs::write(&path, text).map_err(|e| e.to_string())?;
                let shown = run(&[
                    "--crash-reporting=false".as_ref(),
                    "--profile-dir".as_ref(),
                    root.as_os_str(),
                    "profile".as_ref(),
                    "show".as_ref(),
                    "--file".as_ref(),
                    path.as_os_str(),
                ])?;
                let mut offsets = Vec::new();
                for label in &ids {
                    offsets.push(
                        shown
                            .find(&format!("fixture-{label}"))
                            .ok_or("Missing display item")?,
                    );
                }
                if !offsets.is_sorted() {
                    return Err("CLI no longer displays input order".into());
                }
                let before = vec![vec![]; 3];
                let expanded = nmodm_order::me3_order(&ids, &after, &before)?;
                let sorted = nmodm_order::stable_order(&ids, &after, &before)?;
                let format_order =
                    |order: &[usize]| order.iter().map(|&i| ids[i].as_str()).collect::<String>();
                let valid = nmodm_order::validate_order(&ids, &after, &before, &expanded).is_ok();
                println!(
                    "show={order} predicted={} satisfies={valid} stable={}",
                    format_order(&expanded),
                    format_order(&sorted)
                );
            }
            first = false;
        }
        let profile = Path::new(plan["configPath"].as_str().unwrap());
        let output = run(&[
            "--crash-reporting=false".as_ref(),
            "--profile-dir".as_ref(),
            root.as_os_str(),
            "profile".as_ref(),
            "show".as_ref(),
            "--file".as_ref(),
            profile.as_os_str(),
        ])?;
        if !output.contains("Supported") {
            return Err(format!("Game not recognized: {id}"));
        }
        println!("{id} profile show --file OK");
    }
    Ok(())
}
