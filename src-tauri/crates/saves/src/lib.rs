//! Local-only save management. No account conversion or game-specific payload editing.
//! Call on a blocking worker. Only the host may initiate "backup:auto".
mod archive;
mod backup;
mod location;
mod restore;
#[cfg(windows)]
mod retention;
mod settings;

use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
#[cfg(not(windows))]
use std::fs;
use std::{path::Path, sync::Mutex};

const INVALID: &str = "Invalid backup request / 备份参数无效";
const BUSY: &str =
    "Cannot access saves. Close the game and retry. / 无法访问存档，请关闭游戏后重试";
const CHANGED: &str =
    "Save files changed. Close the game and retry. / 存档发生变化，请关闭游戏后重试";
static SERIAL: Mutex<()> = Mutex::new(());

pub fn dispatch(
    root: &Path,
    channel: &str,
    args: &[Value],
    progress: &mut dyn FnMut(u64, &str),
) -> std::result::Result<Value, String> {
    dispatch_checked(root, channel, args, progress, &mut || Ok(()))
}

/// The desktop host can check OS state immediately before switching the
/// target, after lengthy validation and unpacking. The library never launches
/// a process and never tries to close one.
pub fn dispatch_checked(
    root: &Path,
    channel: &str,
    args: &[Value],
    progress: &mut dyn FnMut(u64, &str),
    before_restore: &mut dyn FnMut() -> Result<()>,
) -> std::result::Result<Value, String> {
    let _guard = SERIAL.lock().map_err(|_| BUSY.to_string())?;
    let response = match invoke(root, channel, args, progress, before_restore) {
        Ok(result) => result,
        Err(err) => {
            let msg = err.to_string();
            let mut result = json!({"success":false, "error":msg, "message":msg});
            match channel {
                "misc:load-backup-config" => result["config"] = json!(settings::Config::default()),
                "misc:list-backups" => result["backups"] = json!([]),
                _ => (),
            }
            result
        }
    };
    Ok(response)
}

fn invoke(
    root: &Path,
    channel: &str,
    args: &[Value],
    progress: &mut dyn FnMut(u64, &str),
    before_restore: &mut dyn FnMut() -> Result<()>,
) -> Result<Value> {
    if channel == "misc:convert-save" {
        bail!("Save conversion is unavailable. The original is unchanged. / 暂不支持存档转换，原存档未改动");
    }
    ensure!(location::inspect(root)?.is_some_and(|m| m.is_dir()), BUSY);
    let text = |i| args.get(i).and_then(Value::as_str).context(INVALID);
    match channel {
        "backup:run" => {
            let args = args.first().filter(|v| v.is_object()).context(INVALID)?;
            let source = args["sourcePath"].as_str().context(INVALID)?;
            let name = match args.get("backupName") {
                Some(v) if !v.is_null() => Some(v.as_str().context(INVALID)?),
                _ => None,
            };
            let steam = args["steamId"].as_str().unwrap_or_default();
            backup::create(
                root,
                Path::new(source),
                backup::Kind::Manual { name, steam },
                progress,
            )
        }
        "backup:auto" => {
            let config = settings::load(root)?;
            if !config.auto_backup_enabled {
                return Ok(json!({"success":true,"skipped":true}));
            }
            backup::create(
                root,
                Path::new(&config.backup_path),
                backup::Kind::Auto {
                    keep: config.keep_count,
                },
                progress,
            )
        }
        "misc:load-backup-config" if args.is_empty() => settings::review(root),
        "misc:save-backup-config" => match args {
            [config] => settings::save(root, config, None),
            [config, Value::String(version)] => settings::save(root, config, Some(version)),
            _ => bail!(INVALID),
        },
        "misc:repair-backup-config" if args.len() == 1 => settings::repair(root, text(0)?),
        "misc:list-backups" => {
            let rows = location::catalog(root)?;
            let names = rows.iter().map(|row| &row.name).collect::<Vec<_>>();
            Ok(json!({"success":true,"backups":names,"entries":rows}))
        }
        #[cfg(windows)]
        "misc:review-backup" => {
            let target = match args.get(2) {
                Some(Value::Null) => None,
                Some(Value::String(path)) if !path.is_empty() => Some(Path::new(path)),
                _ => bail!(INVALID),
            };
            let stamp = retention::review(root, text(0)?, text(1)?, target)?;
            Ok(json!({"success":true,"data":stamp}))
        }
        "misc:delete-backup" => {
            let path = location::resolve(root, text(0)?)?;
            #[cfg(windows)]
            retention::delete(&path, text(1)?)?;
            #[cfg(not(windows))]
            fs::remove_file(path).context("Could not delete this archive / 无法删除该备份包")?;
            Ok(json!({"success":true}))
        }
        "misc:restore-backup" => {
            let path = location::resolve(root, text(0)?)?;
            #[cfg(windows)]
            let approval = Some(text(2)?);
            #[cfg(not(windows))]
            let approval = None;
            restore::restore(
                root,
                &path,
                Path::new(text(1)?),
                approval,
                progress,
                before_restore,
            )
        }
        _ => bail!(INVALID),
    }
}
