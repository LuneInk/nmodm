//! Native, verified tools for the desktop host. All paths and repositories are host-owned.
mod download;
mod install;
mod installer;
mod releases;
pub use install::{custom_me3_hashes, installed_easytier, installed_me3};
pub use installer::clear_installer_choice;
use releases::Repo;
use serde_json::{Value, json};
use std::path::Path;

type Result<T> = std::result::Result<T, String>;

fn string(args: &[Value]) -> Result<&str> {
    args.first()
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing argument / 缺少参数".into())
}
fn enabled(args: &[Value]) -> Result<bool> {
    match args.first() {
        None => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        _ => Err("Invalid option / 选项无效".into()),
    }
}
/// Synchronous IPC for a blocking worker thread. Handle download:cancel outside long-running locks.
pub fn dispatch(
    root: &Path,
    resources: &Path,
    channel: &str,
    args: &[Value],
    emit: &mut dyn FnMut(&str, Value),
) -> Result<Value> {
    let direct_installer = channel == "me3:run-installer";
    let (channel, args) = if channel == "game:manager" {
        (string(args)?, &args[1..])
    } else {
        (channel, args)
    };
    let result = match channel {
        "me3-status" | "me3:get-status" => return install::status(root, resources),
        "easytier-tool:get-status" => return Ok(install::tier_status(root)),
        "me3-versions" => return releases::versions(&releases::client()?),
        "me3-version" => {
            return download::run(root, download::ME3, Some(string(args)?), false, emit);
        }
        "app-latest" => {
            return Ok(releases::release(&releases::client()?, Repo::App, None, false)?.row(true));
        }
        "me3:get-latest" => {
            return Ok(
                releases::release(&releases::client()?, Repo::Me3, None, false)?.summary(Repo::Me3),
            );
        }
        "easytier-tool:get-latest" => {
            return Ok(releases::release(
                &releases::client()?,
                Repo::EasyTier,
                None,
                enabled(args)?,
            )?
            .summary(Repo::EasyTier));
        }
        "me3:download-portable" => download::run(root, download::ME3, None, false, emit),
        "me3:download-installer" => {
            installer::clear_installer_choice();
            download::run(root, download::INSTALLER, None, false, emit)
        }
        "easytier-tool:download" => {
            download::run(root, download::EASYTIER, None, enabled(args)?, emit)
        }
        "me3:browse-installer" => installer::browse(),
        "me3:install-installer" => installer::show(Path::new(string(args)?)),
        "me3:run-installer" if direct_installer => match args {
            [Value::String(path)] => installer::run(root, Path::new(path)),
            _ => {
                installer::clear_installer_choice();
                Err("Expected the selected installer path / 请选择已校验的安装程序".into())
            }
        },
        "me3:uninstall-full" => installer::apps(),
        "vcredist:fix" => installer::vc_runtime(),
        "download:cancel" => download::cancel(string(args)?),
        "download:cleanup-incomplete" => download::cleanup(root),
        _ => return Err("Unknown tool action / 未知工具操作".into()),
    };
    Ok(result.unwrap_or_else(|error| json!({"success":false,"error":error,"removed":[]})))
}
