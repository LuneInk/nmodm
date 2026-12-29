//! ME3 v0.14.0 accepts --config-file but only loads me3.toml from known
//! directories. Give verified builds the equivalent explicit options instead.
//! Keep the source filename in the command line so the preview remains traceable.
use crate::{files, selection::Resolved, Game, Result, GAMES};
use std::path::Path;
use toml::{Table, Value};

fn bad(name: &str) -> String {
    let key: String = name.chars().filter(|c| !c.is_control()).take(64).collect();
    format!("Unsupported ME3 option or value: {key} / ME3 选项或取值不受支持：{key}")
}
fn same_path(path: &Path, other: &str) -> bool {
    let normalize = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
    files::as_str(path).is_ok_and(|s| normalize(s) == normalize(other))
}
fn directory(name: &str, value: &Value) -> Result<String> {
    let raw = value.as_str().ok_or_else(|| bad(name))?;
    let path = Path::new(raw);
    if !files::inspect(path)?.is_some_and(|m| m.is_dir()) {
        return Err(format!(
            "Missing ME3 directory: {name} / ME3 目录不存在：{name}"
        ));
    }
    if name == "steam_dir" {
        files::require_file(&path.join("steam.exe"))?;
    }
    Ok(raw.to_owned())
}

fn game_flags(game: Game, exe: Option<&Path>, value: &Value, args: &mut Vec<String>) -> Result<()> {
    let games = value.as_table().ok_or_else(|| bad("game"))?;
    let mut seen = std::collections::HashSet::new();
    for (id, settings) in games {
        let target = GAMES
            .iter()
            .find(|g| g.matches(id))
            .ok_or_else(|| bad(&format!("game.{id}")))?;
        if !seen.insert(target.id) {
            return Err(bad(&format!("game.{id}")));
        }
        let options = settings
            .as_table()
            .ok_or_else(|| bad(&format!("game.{id}")))?;
        for (key, value) in options {
            let invalid = || bad(&format!("game.{id}.{key}"));
            let (flag, invert) = match key.as_str() {
                "boot_boost" => ("--no-boot-boost", true),
                "skip_logos" => ("--show-logos", true),
                "skip_steam_init" => ("--skip-steam-init", false),
                "exe" => {
                    let path = value.as_str().ok_or_else(invalid)?;
                    if game.id == target.id && !exe.is_some_and(|p| same_path(p, path)) {
                        return Err("Set the same custom game executable in Launch before using game.exe / 请在启动台中选择与 game.exe 相同的游戏程序".into());
                    }
                    continue;
                }
                _ => return Err(invalid()),
            };
            let enabled = value.as_bool().ok_or_else(invalid)? ^ invert;
            if game.id == target.id && !args.iter().any(|a| a.split('=').next() == Some(flag)) {
                // Explicit launch switches take precedence in the upstream merge.
                args.push(format!("{flag}={enabled}"));
            }
        }
    }
    Ok(())
}

pub(super) fn expand(
    tool: &Resolved,
    game: Game,
    exe: Option<&Path>,
    config: Option<Table>,
    args: &mut Vec<String>,
    warnings: &mut Vec<String>,
) -> Result<()> {
    if tool.version.as_deref() != Some("0.14.0") {
        if config.is_some() {
            warnings.push("This ME3 build is unverified. Confirm it supports --config-file / 当前 ME3 版本未经核验，请确认其支持 --config-file".into());
        }
        return Ok(());
    }
    let bin = tool
        .executable
        .parent()
        .ok_or_else(|| files::invalid_path(&tool.executable))?;
    let mut globals = vec![
        "--windows-binaries-dir".to_owned(),
        files::as_str(bin)?.to_owned(),
    ];
    if let Some(table) = config {
        for (key, value) in table {
            match key.as_str() {
                "crash_reporting" => globals.push(format!(
                    "--crash-reporting={}",
                    value.as_bool().ok_or_else(|| bad(&key))?
                )),
                "steam_dir" | "profile_dir" => globals.extend([
                    format!("--{}", key.replace('_', "-")),
                    directory(&key, &value)?,
                ]),
                "windows_binaries_dir" => {
                    if !value.as_str().is_some_and(|p| same_path(bin, p)) {
                        return Err("windows_binaries_dir must match the verified ME3 folder / windows_binaries_dir 必须与已核验的 ME3 目录一致".into());
                    }
                }
                "game" => game_flags(game, exe, &value, args)?,
                _ => return Err(bad(&key)),
            }
        }
    }
    // Do not let an incidental me3.toml redirect the launcher or its sidecar.
    let position = if args.first().is_some_and(|s| s == "--config-file") {
        2
    } else {
        0
    };
    args.splice(position..position, globals);
    Ok(())
}
