//! Community profiles and Nexus Mods. This crate never installs or executes a download.
use serde_json::Value;
use std::path::Path;
mod account;
mod catalog;
mod http;
mod nexus;
mod sso;
mod tracking;
pub use account::{AccountGeneration, account_generation};
pub use nexus::{Download, MAX_BROWSER_BYTES, fetch};
pub use sso::begin_sso;
pub use tracking::{check_updates, matching_download, pending, startup_entries, untrack};

type Result<T> = std::result::Result<T, String>;

/// Paths, game definitions and installed items must be resolved by the trusted native host.
pub struct Context<'a> {
    pub root: &'a Path,
    pub workspace: &'a Path,
    pub mods: &'a Path,
    pub profile_game: &'a str,
    pub domain: &'a str,
    pub installed: &'a [Value],
    pub has_downloads: bool,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn validate(ctx: &Context) -> Result<()> {
    if !matches!(
        ctx.profile_game,
        "eldenring" | "nightreign" | "darksouls3" | "sekiro" | "armoredcore6"
    ) || !(1..=64).contains(&ctx.domain.len())
        || !ctx.domain.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err("Invalid game / 游戏标识无效".into());
    }
    for dir in [ctx.root, ctx.workspace, ctx.mods] {
        nmodm_engines::files::inspect(dir)?;
    }
    Ok(())
}
fn open(url: String) -> Result<Value> {
    open::that(url).map_err(|_| "Cannot open browser / 无法打开浏览器")?;
    Ok(Value::Bool(true))
}

/// Download a verified catalog entry, polling the host while the request is pending.
pub fn import_profile(
    ctx: &Context,
    args: &[Value],
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<Value> {
    validate(ctx)?;
    if args.first().and_then(Value::as_str) != Some("community-import") || args.len() < 3 {
        return Err("Invalid community profile / 无效的社区方案".into());
    }
    check()?;
    catalog::import(ctx, &args[1], &args[2], check)
}

/// The host passes IPC arguments beginning with the library action. No renderer-supplied
/// filesystem paths or API endpoints are accepted here. Direct installation goes through fetch.
pub fn dispatch(ctx: &Context, args: &[Value]) -> Result<Value> {
    validate(ctx)?;
    let get = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let (value, extra) = (get(1), get(2));
    match get(0).as_str().unwrap_or_default() {
        "community" => catalog::list(ctx, value == true),
        "community-open" => open(catalog::URL.to_owned()),
        "community-import" => catalog::import(ctx, value, extra, &mut || Ok(())),
        "nexus-session" => account::session(ctx.root),
        "nexus-connect" => account::connect(ctx.root, value, extra),
        "nexus-begin-connect" => account::begin(ctx.root, value, extra),
        "nexus-finish-connect" => account::finish(ctx.root, value, extra),
        "nexus-logout" => account::logout(ctx.root),
        "nexus-key" => open("https://www.nexusmods.com/users/myaccount?tab=api".into()),
        "nexus-sso-available" => Ok(Value::Bool(sso::configured())),
        "nexus-sso" => {
            Err("Start Nexus sign-in with a cancellable task / 请通过可取消任务连接 Nexus".into())
        }
        "nexus-open" => nexus::browser(ctx, value),
        "nexus" => nexus::search(ctx, value, extra),
        "nexus-files" => nexus::list(ctx, value, extra),
        "nexus-details" => nexus::details(ctx, value, extra),
        "nexus-manual" => nexus::manual(ctx, value, extra),
        "nexus-link" => tracking::link(ctx, value, extra, get(3)),
        "nexus-check" => check_updates(ctx, value, extra == true, &mut |_, _| Ok(())),
        "pending" => Ok(Value::Array(pending(ctx)?)),
        "forget-download" => {
            untrack(
                ctx,
                value.as_str().ok_or("Invalid download / 下载记录无效")?,
            )?;
            Ok(Value::Bool(true))
        }
        _ => Err("Unknown community action / 未知社区操作".into()),
    }
}
