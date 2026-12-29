//! Local profile bundles and launch shortcuts, used by the native desktop host.
mod pack;
#[cfg(windows)]
mod platform;
mod steam;
mod unpack;
use anyhow::Result;
pub use nmodm_vault::Progress;
pub use pack::Export;
#[cfg(windows)]
pub use platform::{desktop_folder, save_link};
use std::path::{Path, PathBuf};
pub use steam::SteamBatch;
pub use unpack::{Import, ImportSource};

fn notify(callback: &mut Progress<'_>, phase: &str, name: &str, n: u64, total: u64) -> Result<()> {
    callback(phase, name, n, total).map_err(anyhow::Error::msg)
}

pub fn label(input: &str) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in input.chars() {
        let c = if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
            '_'
        } else {
            c
        };
        units += c.len_utf16();
        if units > 75 {
            break;
        }
        out.push(c);
    }
    let name = out.trim_matches([' ', '.']);
    if nmodm_vault::local::leaf(name).is_ok() {
        name.to_owned()
    } else {
        "Profile".to_owned()
    }
}

/// A shortcut can start only the running manager executable with a validated
/// game and profile. No arbitrary arguments or command line are accepted.
#[derive(Clone, Debug)]
pub struct Shortcut {
    name: String,
    executable: PathBuf,
    cwd: PathBuf,
    args: String,
    profile_key: String,
}

impl Shortcut {
    pub fn new(executable: &Path, game: &str, profile: &str, name: &str) -> Result<Self> {
        use anyhow::{Context, ensure};
        let uuid = |s: &str| uuid::Uuid::try_parse(s).is_ok_and(|u| u.to_string() == s);
        ensure!(
            (matches!(
                game,
                "nightreign" | "elden-ring" | "ds3" | "sekiro" | "armoredcore6"
            ) || game.strip_prefix("custom-").is_some_and(uuid))
                && (profile == "default" || uuid(profile)),
            "Invalid shortcut identity / 快捷方式标识无效"
        );
        ensure!(
            !name.trim().is_empty()
                && name.encode_utf16().count() <= 240
                && !name.chars().any(char::is_control),
            "Invalid shortcut title / 快捷方式标题无效"
        );
        ensure!(
            nmodm_vault::local::inspect(executable)?.is_some_and(|m| m.is_file())
                && executable
                    .extension()
                    .is_some_and(|x| x.eq_ignore_ascii_case("exe")),
            "Manager executable missing / 管理器程序不存在"
        );
        let cwd = executable
            .parent()
            .context("Missing working directory")?
            .to_owned();
        Ok(Self {
            name: name.into(),
            executable: executable.into(),
            cwd,
            args: format!("--game {game} --profile {profile} --launch"),
            profile_key: format!("{game}/{profile}"),
        })
    }
    pub fn title(&self) -> &str {
        &self.name
    }
    pub fn args(&self) -> &str {
        &self.args
    }
    pub fn executable(&self) -> &Path {
        &self.executable
    }
}
