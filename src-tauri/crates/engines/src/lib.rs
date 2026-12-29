//! Verified engine selection and launch planning. Never execute a process here.
//! The caller owns source-of-truth paths, native pickers, game locks and process lifetime.
pub mod files;
mod launch;
pub use launch::CONFIG_ERROR as ME3_CONFIG_ERROR;
mod me3_options;
mod packs;
mod profile;
mod selection;
pub use selection::{bound_pack, copy_preferences, profile_choices};
mod zip_source;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Engine {
    Me3,
    Yafsml,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Preference {
    #[default]
    Auto,
    Me3,
    Yafsml,
    Custom,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Op {
    Status,
    Select,
    Bind,
    Unbind,
    Plan,
    Preview,
}

#[derive(Clone, Copy, Debug, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    Steam,
    Custom,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    op: Op,
    game_id: String,
    #[serde(default = "default_profile")]
    profile_id: String,
    base_game: Option<String>,
    preference: Option<Preference>,
    picked_path: Option<PathBuf>,
    profile_path: Option<PathBuf>,
    profile_text: Option<String>,
    config_text: Option<String>,
    game_path: Option<PathBuf>,
    mode: Option<Mode>,
    args: Option<Vec<String>>,
    me3_path: Option<PathBuf>,
    cli_id: Option<String>,
    game_exe: Option<String>,
}

fn default_profile() -> String {
    "default".into()
}

#[derive(Debug, Clone, Copy)]
struct Game {
    id: &'static str,
    names: &'static [&'static str],
    exe: &'static str,
}

const GAMES: [Game; 5] = [
    Game {
        id: "elden-ring",
        names: &["eldenring", "er", "elden-ring"],
        exe: "eldenring.exe",
    },
    Game {
        id: "nightreign",
        names: &["nightreign", "nr", "nightrein"],
        exe: "nightreign.exe",
    },
    Game {
        id: "ds3",
        names: &["darksouls3", "ds3"],
        exe: "darksoulsiii.exe",
    },
    Game {
        id: "sekiro",
        names: &["sekiro", "sdt"],
        exe: "sekiro.exe",
    },
    Game {
        id: "armoredcore6",
        names: &["armoredcore6", "ac6"],
        exe: "armoredcore6.exe",
    },
];

/// Custom game records must use an alias of their base game's launcher.
pub fn supports_cli_id(base: &str, name: &str) -> bool {
    GAMES.iter().any(|g| g.id == base && g.matches(name))
}

/// Validate the same profile and DLL phases used for a launch, independently
/// of Steam, the executable, launch arguments or the user's save location.
pub fn profile_order(base: &str, engine: &str, text: &str, folder: &Path) -> Result<Vec<String>> {
    let game = GAMES
        .iter()
        .find(|g| g.id == base)
        .ok_or("Unknown base game")?;
    let engine = match engine {
        "me3" => Engine::Me3,
        "yafsml" => Engine::Yafsml,
        _ => return Err("Unknown engine".into()),
    };
    let effective = profile::convert(text, folder, *game, engine)?;
    Ok(effective.packages.into_iter().map(|row| row.id).collect())
}

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn profile_id(s: &str) -> bool {
    s == "default" || uuid(s)
}

impl Game {
    fn for_request(req: &Request) -> Result<Self> {
        if !profile_id(&req.profile_id) {
            return Err("Invalid profile id / 配置方案标识无效".into());
        }
        let base = if req.game_id.strip_prefix("custom-").is_some_and(uuid) {
            req.base_game
                .as_deref()
                .ok_or("Select a base game / 请选择基础游戏")?
        } else {
            if req
                .base_game
                .as_ref()
                .is_some_and(|base| base != &req.game_id)
            {
                return Err("Inconsistent base game / 基础游戏不匹配".into());
            }
            &req.game_id
        };
        GAMES
            .iter()
            .find(|g| g.id == base)
            .copied()
            .ok_or_else(|| "Unsupported game / 不支持该游戏".into())
    }

    fn matches(&self, name: &str) -> bool {
        self.names
            .iter()
            .any(|alias| alias.eq_ignore_ascii_case(name))
    }

    fn target(self) -> &'static str {
        self.names[0]
    }
}

/// A backend-only API. Do not forward arbitrary JSON from the webview. The host
/// derives game/profile identity, profile, CLI options and exe paths from its
/// active workspace. Only the host's native picker may populate pickedPath.
/// preview and status never create, install, launch or edit anything.
pub fn dispatch(
    root: &Path,
    resources: &Path,
    request: Value,
) -> std::result::Result<Value, String> {
    let req: Request = serde_json::from_value(request)
        .map_err(|e| format!("Invalid engine request / 引擎请求无效：{e}"))?;
    if let Some(text) = &req.profile_text {
        if req.op != Op::Preview || text.len() as u64 > files::TEXT_LIMIT || text.contains('\0') {
            return Err("Invalid preview text / 方案文本仅可用于预检，长度不得超过 2 MiB".into());
        }
        let path = req
            .profile_path
            .as_deref()
            .ok_or("Missing profilePath / 预检需要方案基准路径")?;
        files::inspect(path)?;
    }
    if let Some(text) = &req.config_text {
        if req.op != Op::Preview
            || text.len() as u64 > files::TEXT_LIMIT
            || text.contains('\0')
            || req
                .args
                .as_deref()
                .and_then(|args| args.first())
                .map(String::as_str)
                != Some("--config-file")
        {
            return Err("Only preview accepts inline ME3 configuration with --config-file / 临时 ME3 选项仅可随 --config-file 用于预检，长度不得超过 2 MiB".into());
        }
    }
    let game = Game::for_request(&req)?;
    let workspace = root.join("Games").join(&req.game_id);
    let selected = selection::load(&workspace, resources, game, &req)?;
    match req.op {
        Op::Plan | Op::Preview => launch::build(root, &workspace, resources, game, &req, &selected),
        _ => Ok(selected.status(game, resources, &req)),
    }
}
