//! EasyTier compatibility for the native host. All file and process paths are host-owned.
mod config;
mod runtime;
mod store;
mod transport;

use anyhow::{bail, ensure, Context, Result};
use config::Config;
pub use runtime::{block_starts, running, stop, StartBlock};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

pub type Emitter = Arc<dyn Fn(&str, Value) + Send + Sync + 'static>;
const INVALID: &str = "Invalid EasyTier settings / EasyTier 配置格式不正确";
const STORAGE: &str = "Could not read or update room settings / 无法读写房间配置";
static CONFIG_LOCK: Mutex<()> = Mutex::new(());

pub fn dispatch(
    root: &Path,
    channel: &str,
    args: &[Value],
    emit: Emitter,
) -> std::result::Result<Value, String> {
    let result = match invoke(root, channel, args, emit) {
        Ok(v) => v,
        Err(e) => {
            let msg = e.to_string();
            let mut out = json!({"success":false,"error":msg,"message":msg});
            match channel {
                "easytier:list-rooms" => out["rooms"] = json!([]),
                "easytier:get-peers" => out["peers"] = json!([]),
                "easytier:load-config" => out["config"] = json!({}),
                "easytier:install-status" => {
                    out["installed"] = json!(false);
                    out["version"] = Value::Null;
                }
                "easytier:get-status" => out["running"] = Value::Null,
                "easytier:ping-server" => out["latency"] = json!(-1),
                _ => (),
            }
            out
        }
    };
    Ok(result)
}

fn invoke(root: &Path, channel: &str, args: &[Value], emit: Emitter) -> Result<Value> {
    let text = |i| args.get(i).and_then(Value::as_str).context(INVALID);
    let _lock = match channel {
        "easytier:get-status" => return Ok(json!({"success":true,"running":runtime::status()?})),
        "easytier:stop" => {
            stop().map_err(anyhow::Error::msg)?;
            return Ok(json!({"success":true}));
        }
        "easytier:install-status" => return runtime::install_status(root),
        "easytier:get-peers" => return Ok(json!({"success":true,"peers":runtime::peers(root)?})),
        "easytier:ping-server" => {
            let uri = text(0)?;
            let selected = {
                let _guard = CONFIG_LOCK.lock().map_err(|_| anyhow::anyhow!(STORAGE))?;
                store::load(root)?.public_servers
            };
            return transport::latency(uri, &selected);
        }
        _ => CONFIG_LOCK.lock().map_err(|_| anyhow::anyhow!(STORAGE))?,
    };
    match channel {
        "easytier:load-config" => Ok(json!({"success":true,"config":store::load(root)?})),
        "easytier:save-config" => {
            ensure!(
                !runtime::status()?,
                "Stop the current room first / 请先停止当前房间"
            );
            let config = Config::input(args.first().context(INVALID)?)?;
            store::save(root, &config)?;
            Ok(json!({"success":true}))
        }
        "easytier:list-rooms" => Ok(json!({"success":true,"rooms":store::list(root)?})),
        "easytier:delete-room" => {
            ensure!(
                !runtime::status()?,
                "Stop the current room first / 请先停止当前房间"
            );
            store::delete(root, text(0)?)?;
            Ok(json!({"success":true}))
        }
        "easytier:share-room" => {
            let room = store::find(root, text(0)?)?;
            Ok(json!({"success":true,"code":room.share()?}))
        }
        "easytier:get-config-file" => {
            let config = Config::input(args.first().context(INVALID)?)?;
            let content = config.preview()?;
            Ok(
                json!({"success":true,"path":root.join("ESR/easytier.toml"),"content":content,"redacted":true}),
            )
        }
        "easytier:join-room" => {
            let config = Config::from_code(text(0)?, text(1)?)?;
            let intent = match args.get(2) {
                None | Some(Value::Bool(false)) => runtime::Intent::ImportOnly,
                Some(Value::Bool(true)) => runtime::Intent::ImportAndStart,
                _ => bail!(INVALID),
            };
            runtime::start(root, &config, emit, || store::save(root, &config), intent)
        }
        "easytier:start" => {
            let input = args.first().context(INVALID)?;
            let mut config = store::load(root)?;
            config.network_name = input["roomName"].as_str().context(INVALID)?.into();
            config.network_secret = input["networkSecret"].as_str().context(INVALID)?.into();
            let ip = input["nodeIp"].as_str().context(INVALID)?;
            config.use_dhcp = ip == "dhcp";
            config.peer_ip = if config.use_dhcp {
                String::new()
            } else {
                ip.to_owned()
            };
            config.validate(true)?;
            ensure!(!config.network_secret.trim().is_empty(), INVALID);
            runtime::start(root, &config, emit, || Ok(()), runtime::Intent::Start)
        }
        _ => bail!(INVALID),
    }
}
