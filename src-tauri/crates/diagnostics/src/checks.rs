use crate::{
    files,
    graph::Plan,
    history,
    model::{label, Context, Issues, Result},
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

fn regular_file(path: &Path) -> bool {
    files::inspect(path).is_ok_and(|meta| meta.is_some_and(|m| m.is_file()))
}
fn host_checks(ctx: &Context, issues: &mut Issues) {
    if !ctx.engine_ready {
        issues.error(
            "engine-unavailable",
            "engines",
            "所选引擎不可用。请检查内置文件或重新选择引擎。",
            "The selected engine is unavailable. Check bundled files or choose another engine.",
        );
    }
    if ctx.engine == "yafsml" && ctx.base() == "ds3" {
        issues.warn("experimental-engine","engines","此引擎对《黑暗之魂 3》的支持仍属实验性，建议先备份并保留 ME3 方案。","This engine has experimental support for DARK SOULS III. Back up and keep an ME3 profile.");
    }
    let executable = ctx
        .executable_path
        .as_deref()
        .filter(|p| !p.as_os_str().is_empty());
    let valid_game = executable.is_some_and(|path| {
        let expected = match ctx.base() {
            "elden-ring" => "eldenring.exe",
            "sekiro" => "sekiro.exe",
            "ds3" => "darksoulsiii.exe",
            "armoredcore6" => "armoredcore6.exe",
            _ => "nightreign.exe",
        };
        path.file_name().and_then(|n| n.to_str()).is_some_and(|s| {
            if ctx.game_id.starts_with("custom-") {
                s.to_ascii_lowercase().ends_with(".exe")
            } else {
                s.eq_ignore_ascii_case(expected)
            }
        }) && regular_file(path)
    });
    if !valid_game {
        if ctx.launch_mode == "custom" {
            issues.error(
                "game-missing",
                "launch",
                "游戏程序不存在、文件名不匹配或路径不可用。请重新选择游戏程序。",
                "The game executable is missing, mismatched or inaccessible. Select it again.",
            );
        } else if executable.is_some() {
            issues.warn(
                "steam-path",
                "launch",
                "已保存的游戏路径不可用。Steam 自动查找仍可能成功。",
                "The saved path is unavailable. Steam may still locate the game.",
            );
        } else {
            issues.add(
                "info",
                "steam-auto",
                "launch",
                "启动时将由 Steam 查找游戏，本次未核实安装路径。",
                "Steam will locate the game at launch. The installation path was not verified.",
            );
        }
    }
    if ctx.external_pack() {
        if !ctx.pack_path.as_deref().is_some_and(regular_file) {
            issues.error(
                "pack-missing",
                "engines",
                "整合包配置不可用，请重新选择。",
                "Pack configuration is unavailable. Select it again.",
            );
        }
        if ctx.opaque_pack() {
            issues.warn("pack-limited","engines","此整合包自行管理资源。本次只核对游戏、引擎和配置文件，无法确认存档、依赖和联机一致性。","This pack manages its own assets. Only game, engine and config checks apply. Saves, dependencies and multiplayer consistency cannot be checked.");
        } else {
            issues.add(
                "info",
                "pack-loaded",
                "engines",
                "已检查整合包的实际加载清单。二分排障仅对管理器方案开放。",
                "Checking the resolved pack load list. Bisection requires a managed profile.",
            );
        }
        return;
    }
    if let Some(path) = ctx
        .profile_path
        .as_deref()
        .filter(|p| !p.as_os_str().is_empty())
    {
        match files::inspect(path) {
            Ok(Some(meta)) if meta.is_file() => {}
            Ok(None) if ctx.profile_id == "default" => {
                issues.add("info","default-pending","profiles","默认方案尚未写入，本次只检查已保存的加载列表。","Default profile file is not generated yet. Only the saved load list is checked.");
            }
            _ => issues.error(
                "profile-missing",
                "profiles",
                "方案文件不可用，请重新选择或导入。",
                "Profile file unavailable. Select or import a profile.",
            ),
        }
    }
    if ctx.engine == "me3"
        && ctx
            .savefile
            .as_deref()
            .is_some_and(|name| !name.is_empty() && !files::valid_part(name))
    {
        issues.error(
            "save-name",
            "profiles",
            "存档名必须是单个有效文件名，不能包含路径。",
            "Choose a single valid save filename without a path.",
        );
    }
    if ctx.start_online == Some(true)
        && ctx
            .sections()
            .into_iter()
            .any(|(_, items)| items.iter().any(|i| i.enabled))
    {
        issues.warn("online","profiles","方案启用了在线选项。联机清单一致也不能保证服务器允许使用这些 Mod。","This profile requests online play. Matching manifests do not imply these mods are allowed on a server.");
    }
}

fn regulation_path(dir: &Path) -> Result<Option<PathBuf>> {
    let expected = dir.join("regulation.bin");
    if let Some(meta) = files::inspect(&expected)? {
        return if meta.is_file() {
            Ok(Some(expected))
        } else {
            Err(files::UNREADABLE.into())
        };
    }
    // The production target is case-insensitive. Preserve these semantics on case-sensitive test hosts.
    #[cfg(not(windows))]
    for (idx, entry) in std::fs::read_dir(dir)
        .map_err(|_| files::UNREADABLE)?
        .enumerate()
    {
        if idx >= files::MAX_ENTRIES {
            return Err(files::TOO_LARGE.into());
        }
        let entry = entry.map_err(|_| files::UNREADABLE)?;
        if entry
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case("regulation.bin")
        {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}

fn numeric_version(text: &str) -> Option<Vec<u32>> {
    let mut parts = text
        .trim()
        .strip_prefix('v')
        .unwrap_or(text.trim())
        .split('.')
        .map(|part| part.parse::<u32>().ok())
        .collect::<Option<Vec<_>>>()?;
    if !(2..=4).contains(&parts.len()) {
        return None;
    }
    while parts.last() == Some(&0) {
        parts.pop();
    }
    Some(parts)
}

pub struct Gameplay {
    pub hashes: Vec<String>,
    pub owners: Vec<String>,
}
impl Gameplay {
    pub fn inspect(ctx: &Context, plan: &mut Plan<'_>) -> Self {
        let mut data = Self {
            hashes: Vec::new(),
            owners: Vec::new(),
        };
        let mut buffer = vec![0u8; 256 * 1024];
        let mut remaining = files::MAX_REGULATION * 2;
        for &idx in &plan.order {
            let node = &plan.nodes[idx];
            if node.native {
                continue;
            }
            let Some(path) = node.path.as_deref() else {
                continue;
            };
            let title = &node.title;
            let result = if let Some(root) = &node.item.zip_root {
                crate::zip_assets::regulation(
                    path,
                    root,
                    remaining.min(files::MAX_REGULATION),
                    &mut buffer,
                )
            } else {
                regulation_path(path).and_then(|file| {
                    file.map(|p| {
                        files::digest_file(&p, remaining.min(files::MAX_REGULATION), &mut buffer)
                    })
                    .transpose()
                })
            };
            match result {
                Ok(None) => continue,
                Ok(Some((size, digest))) => {
                    remaining -= size;
                    data.hashes.push(digest);
                    data.owners.push(title.clone());
                    if size == 0 {
                        plan.issues.error(
                            "regulation-empty",
                            "mods",
                            format!("「{title}」中的 regulation.bin 为空。请检查安装包。"),
                            format!(
                                "“{title}” has an empty regulation.bin. Check the installation."
                            ),
                        );
                    }
                }
                Err(_) => {
                    plan.issues.error("regulation-unreadable","mods",format!("无法校验「{title}」的 regulation.bin。请检查文件、大小和访问权限。"),format!("Cannot verify regulation.bin in “{title}”. Check size, access and integrity."));
                    continue;
                }
            }
            if let (Some(game), Some(required)) =
                (&ctx.game_version, &node.item.required_game_version)
            {
                if let (Some(actual), Some(declared)) =
                    (numeric_version(game), numeric_version(required))
                {
                    if actual != declared {
                        let actual = label(game);
                        let declared = label(required);
                        plan.issues.error("game-version","mods",format!("「{title}」的玩法数据明确要求游戏 {declared}，当前为 {actual}。请更换兼容版本。"),format!("“{title}” requires game {declared}. Installed version is {actual}. Use a compatible release."));
                    }
                }
            }
        }
        if data.hashes.len() > 1 {
            let count = data.hashes.len();
            let winner = &data.owners[count - 1];
            let distinct = data.hashes.iter().collect::<HashSet<_>>().len();
            if distinct == 1 {
                plan.issues.warn("regulation-duplicate","mods",format!("{count} 份 regulation.bin 内容相同。可仅保留「{winner}」的一份。"),format!("{count} identical regulation.bin files. One copy from “{winner}” is sufficient."));
            } else if ctx.base() == "nightreign" {
                plan.issues.error("regulation-conflict","mods",format!("检测到 {distinct} 份不同的 regulation.bin，无法自动合并。请只保留一份兼容的玩法数据。"),format!("{distinct} distinct regulation.bin files cannot be merged automatically. Keep one compatible version."));
            } else {
                plan.issues.warn("regulation-overridden","mods",format!("多个 regulation.bin 不会合并。按加载优先级，「{winner}」生效。请停用多余项或采用已合并的版本。"),format!("Multiple regulation.bin files do not merge. “{winner}” wins by priority. Disable the others or use a merged version."));
            }
        }
        data
    }
}

/// Only used by the host at the point of user confirmation and launch.
/// Fingerprint executable plugins, not whole asset trees. Gameplay data is
/// already hashed by Gameplay::inspect. The full tree belongs in the manifest.
pub(crate) fn approval_inputs(ctx: &Context, plan: &Plan<'_>) -> Result<String> {
    use crate::model::{hash, INVALID};
    let mut remaining = files::MAX_BYTES;
    let mut buffer = vec![0u8; 256 * 1024];
    let mut inputs = Vec::with_capacity(plan.order.len());
    for &index in &plan.order {
        let node = &plan.nodes[index];
        let sha = if let (true, Some(path)) = (node.native, node.path.as_deref()) {
            let (size, sha) = files::digest_file(path, remaining, &mut buffer)?;
            remaining -= size;
            Some(sha)
        } else {
            None
        };
        inputs.push((index, node.stamp, sha));
    }
    let mut files = vec![];
    for path in [&ctx.executable_path, &ctx.pack_path].into_iter().flatten() {
        let meta = files::inspect(path)?.ok_or(files::CHANGED)?;
        let sha = if meta.is_file()
            && path.extension().is_some_and(|ext| {
                ext.eq_ignore_ascii_case("ini") || ext.eq_ignore_ascii_case("toml")
            }) {
            Some(files::digest_file(path, remaining, &mut buffer)?.1)
        } else {
            None
        };
        files.push((meta.len(), meta.modified().ok(), meta.created().ok(), sha));
    }
    Ok(hash(
        serde_json::to_vec(&(inputs, files)).map_err(|_| INVALID)?,
    ))
}

pub fn run(root: &Path, ctx: &Context, review: bool) -> Result<Value> {
    let mut plan = Plan::build(ctx);
    host_checks(ctx, &mut plan.issues);
    let gameplay = Gameplay::inspect(ctx, &mut plan);
    let (save, mut baseline) = if ctx.opaque_pack() {
        (Value::Null, Value::Null)
    } else {
        history::assess(
            root,
            ctx,
            &mut plan,
            gameplay.hashes.last().map(String::as_str),
        )
    };
    if plan.issues.errors > 0 {
        baseline = Value::Null;
    }
    // The host checks the complete preflight before manifest comparison or
    // bisection. Never present an action that it would immediately refuse.
    let allow_analysis = !ctx.opaque_pack() && plan.issues.errors == 0;
    // A linked pack is fixed on the engine page, not by changing the
    // unrelated saved profile. Only the Nightreign sidebar has Backups.
    for issue in &mut plan.issues.list {
        issue.target = match issue.target {
            "backup" if ctx.game_id != "nightreign" => {
                if ctx.external_pack() {
                    "engines"
                } else {
                    "profiles"
                }
            }
            "mods" | "profiles" if ctx.external_pack() => "engines",
            target => target,
        }
    }
    plan.issues.list.sort_by_key(|i| match i.severity {
        "error" => 0,
        "warning" => 1,
        _ => 2,
    });
    let regulations = gameplay
        .owners
        .iter()
        .zip(&gameplay.hashes)
        .map(|(owner, digest)| json!({"owner":owner,"sha256":digest}))
        .collect::<Vec<_>>();
    let mut result = json!({
        "ok":plan.issues.errors==0,"warnings":plan.issues.warnings,"errors":plan.issues.errors,
        "issues":plan.issues.list,"graph":plan.graph(), "engine":ctx.engine,
        "save":save,"regulations":regulations,"externalPack":ctx.external_pack(),
        "canCompare":allow_analysis,"canBisect":!ctx.external_pack() && allow_analysis && !plan.order.is_empty(),"baseline":baseline
    });
    if review && plan.issues.errors == 0 {
        result["approvalInputs"] = json!(approval_inputs(ctx, &plan)?);
    }
    Ok(result)
}
