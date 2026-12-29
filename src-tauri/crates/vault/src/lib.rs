//! Transactional local Mod installs and version history. All paths crossing this API are
//! chosen by the desktop host, never forwarded from web content without approval.
mod archive;
mod catalog;
mod config;
mod install;
mod paths;
mod references;
mod staging;
mod transaction;
use anyhow::{ensure, Context, Result as Fallible};
pub use archive::{asset as is_game_asset, dll as is_mod_dll, ASSET_DIRS, MAX_ARCHIVE_BYTES};
use paths::*;
pub use paths::{MAX_MOD_DEPTH, MAX_MOD_DIRS, MAX_MOD_ROWS};
use serde::Deserialize;
use serde_json::Value;
pub use staging::{finish_cleanup, ProfileStage};
use std::path::{Path, PathBuf};

/// Shared with the local profile packer. The host chooses the roots and
/// destinations. Neither crate exposes a general filesystem IPC.
pub mod local {
    pub use super::config::config_version;
    use super::paths;
    pub use super::paths::tempfile_path;
    use anyhow::Result;
    use std::{fs::Metadata, path::Path};
    pub fn inspect(path: &Path) -> Result<Option<Metadata>> {
        paths::stat_local(path)
    }
    pub fn leaf(name: &str) -> Result<()> {
        paths::leaf(name)
    }
    pub fn install_labels(name: &str, version: &str) -> Result<()> {
        paths::deployment_name(name)?;
        super::catalog::label(version, 80)?;
        Ok(())
    }
    pub fn relative(name: &str) -> Result<String> {
        paths::relative(name)
    }
    pub fn inside(dir: &Path, path: &Path) -> bool {
        paths::inside(dir, path)
    }
    pub fn ensure_dir(dir: &Path) -> Result<()> {
        paths::ensure_dir(dir)
    }
    pub fn move_new(from: &Path, to: &Path) -> Result<()> {
        super::transaction::rename_directory(from, to)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    action: String,
    game_id: String,
    mods_path: Option<PathBuf>,
    default_mods_path: Option<PathBuf>,
    nexus_domain: Option<String>,
    profile_file: Option<String>,
    source: Option<PathBuf>,
    group: Option<Vec<PathBuf>>,
    destination: Option<PathBuf>,
    name: Option<String>,
    next_name: Option<String>,
    variant: Option<String>,
    id: Option<String>,
    version: Option<String>,
    revision: Option<String>,
    impact_revision: Option<String>,
    content: Option<String>,
    merge: Option<bool>,
    remember: Option<bool>,
    folder: Option<bool>,
    nexus: Option<Value>,
}

impl Request {
    fn name(&self) -> Fallible<&str> {
        self.name
            .as_deref()
            .context("Missing Mod name / 请输入 Mod 名称")
    }
    fn check(&self, revision: &str) -> Fallible<()> {
        ensure!(
            self.revision.as_deref() == Some(revision),
            "Mod files changed, review again / Mod 文件已更改，请重新预览"
        );
        Ok(())
    }
}

pub type Progress<'a> = dyn FnMut(&str, &str, u64, u64) -> Result<(), String> + 'a;

pub fn dispatch(root: &Path, request: Value) -> Result<Value, String> {
    dispatch_with_progress(root, request, &mut |_, _, _, _| Ok(()))
}

/// Return an owned temporary profile tree. Dropping it before user approval
/// discards only this invocation's private files, including on cancellation.
pub fn stage_profile(
    root: &Path,
    mut context: Value,
    source: &Path,
    notify: &mut Progress<'_>,
) -> Fallible<ProfileStage> {
    let game = context["gameId"].as_str().context("Missing game")?;
    leaf(game)?;
    let workspace = root.join("Games").join(game);
    let destination = workspace.join(format!(".profile-import-{}", uuid::Uuid::new_v4()));
    context["action"] = serde_json::json!("extract");
    context["source"] = serde_json::json!(source);
    context["destination"] = serde_json::json!(destination);
    let mut extracted = run(root, context, notify)?;
    let files = serde_json::from_value(extracted["files"].take())?;
    ProfileStage::new(&workspace, &destination, files)
}

pub fn dispatch_with_progress(
    root: &Path,
    request: Value,
    notify: &mut Progress<'_>,
) -> Result<Value, String> {
    run(root, request, notify).map_err(|e| format!("{e:#}"))
}

fn run(root: &Path, request: Value, notify: &mut Progress<'_>) -> Fallible<Value> {
    let req: Request = serde_json::from_value(request)?;
    let layout = Layout::new(root, &req)?;
    let _lock = layout.lock()?;
    let recovered = transaction::recover(&layout, notify)?;
    match req.action.as_str() {
        "list" => Ok(serde_json::to_value(catalog::catalog(&layout, recovered)?)?),
        "recover" => Ok(serde_json::json!({"recovered":recovered})),
        "check-install" => {
            let name = mod_name(req.name()?)?;
            req.check(&catalog::scan(&layout.mods.join(name))?.signature)?;
            Ok(Value::Bool(true))
        }
        "impact" => {
            let name = mod_name(req.name()?)?;
            let refs = references::references(&layout, name, name, None)?;
            Ok(serde_json::json!({
                "references": refs.labels,
                "active": refs.active,
                "revision": refs.revision()?,
            }))
        }
        "files" => catalog::files(&layout, req.name()?),
        "config" | "config-save" => config::config(&layout, &req, notify),
        "inspect" | "install" => install::install(&layout, &req, notify),
        "rename" | "switch" | "restore" | "remove" | "forget" => {
            install::mutate(&layout, &req, notify)
        }
        "extract" => extract(&layout, &req, notify),
        "path" => Ok(serde_json::to_value(
            layout.edit_path(req.name()?, req.folder == Some(true))?,
        )?),
        _ => anyhow::bail!("Unknown vault operation / 未知的版本管理操作"),
    }
}

fn extract(layout: &Layout, req: &Request, notify: &mut Progress<'_>) -> Fallible<Value> {
    use std::collections::BTreeMap;
    let destination = req.destination.as_deref().context("Missing destination")?;
    ensure!(
        destination.parent() == Some(&layout.workspace)
            && file_name(destination)?
                .strip_prefix(".profile-import-")
                .is_some_and(uuid)
            && stat_local(destination)?.is_none(),
        "Only a fresh profile import is permitted / 配置暂存目录无效或已存在"
    );
    let input = archive::Input::open(layout, req, notify)?;
    ensure!(input.archive, "Select a Mod archive / 请选择压缩包");
    let selection: BTreeMap<_, _> = input
        .items
        .iter()
        .enumerate()
        .filter(|(_, item)| !item.protected())
        .map(|(i, item)| (i, item.path.clone()))
        .collect();
    let files: Vec<_> = selection
        .iter()
        .filter(|(i, _)| !input.items[**i].dir)
        .map(|(_, s)| s)
        .collect();
    ensure_dir(&layout.workspace)?;
    let staging = staging::Stage::new(&layout.workspace, ".vault-extract-", selection.len())?;
    input.extract(staging.path(), &selection, notify)?;
    notify("commit", "", 0, 0).map_err(anyhow::Error::msg)?;
    ensure!(
        stat_local(destination)?.is_none(),
        "Import destination changed"
    );
    transaction::rename_directory(staging.path(), destination)?;
    staging.published();
    Ok(serde_json::json!({"files":files}))
}
