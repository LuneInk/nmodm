//! Local library, install choices and version management.
mod activation;
use crate::{games::Profile, host::Runtime, inventory, jobs::Job, settings, storage::*};
use anyhow::{Context, Result, bail, ensure};
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

/// The operation lock serializes our own commands. An external editor can
/// still switch the active game, profile or bound directory during review.
pub(crate) fn ensure_write_target(p: &Profile) -> Result<()> {
    let reg = crate::games::registry(&p.root)?;
    ensure!(
        reg["activeGameId"] == p.game.id,
        "Game changed / 当前游戏已改变，请刷新"
    );
    let current = crate::games::Game::new(&p.root, &reg, &p.game.id)?.active()?;
    ensure!(
        current.id == p.id && same(&current.mods, &p.mods),
        "Active profile or Mod root changed / 当前方案或 Mod 目录已改变，请刷新"
    );
    crate::game_process::ensure_title_stopped(&p.game)
}

fn call(p: &Profile, mut req: Value, job: Option<&Job>) -> Result<Value> {
    // Loader sessions can end before the actual game does. Preflight before
    // staging, then re-check at the vault's last cancellable write boundary.
    if matches!(
        req["action"].as_str(),
        Some("install" | "remove" | "restore" | "switch" | "rename" | "config-save" | "forget")
    ) {
        ensure_write_target(p)?;
    }
    if !same(&p.mods, &p.default_mods) {
        crate::profiles::check_folder(p, &p.mods)?
    }
    if matches!(
        req["action"].as_str(),
        Some("install" | "remove" | "restore" | "switch" | "rename")
    ) && !p.night()
    {
        let default = p.game.profile("default")?;
        if exists(&default.state_file())? {
            inventory::read_state(&default)?;
        }
    }
    req["gameId"] = json!(p.game.id);
    req["modsPath"] = json!(p.mods);
    req["defaultModsPath"] = json!(p.default_mods);
    req["nexusDomain"] = json!(p.nexus);
    req["profileFile"] = json!(p.default_profile.file_name().and_then(|n| n.to_str()));
    nmodm_vault::dispatch_with_progress(&p.root, req, &mut |phase, name, done, total| {
        if phase == "recover" {
            // A deliberately selected inactive profile can also need recovery.
            return crate::game_process::ensure_title_stopped(&p.game).map_err(|e| e.to_string());
        }
        if matches!(phase, "commit" | "publish") {
            ensure_write_target(p).map_err(|e| e.to_string())?;
            if phase == "publish" {
                return Ok(());
            }
        }
        job.map_or(Ok(()), |j| {
            j.progress(phase, name, done, total)
                .map_err(|e| e.to_string())
        })
    })
    .map_err(anyhow::Error::msg)
}
#[cfg(test)]
pub fn recover(p: &Profile) -> Result<()> {
    recover_bound(p, false, false)
}

/// The editor can display a disconnected binding verbatim and let the user
/// choose a new location. Never turn it into the default folder implicitly.
pub(crate) fn recover_bound(p: &Profile, editor: bool, running: bool) -> Result<()> {
    if exists(&p.ws.join("mod-vault/pending.json"))? {
        ensure!(
            !running,
            "Recovery paused while the engine is running / 引擎运行中，已暂停恢复"
        );
        call(
            &p.game.profile("default")?,
            json!({"action":"recover"}),
            None,
        )?;
    }
    if !same(&p.mods, &p.default_mods) {
        if !volume_available(&p.mods)? || !exists(&p.mods)? {
            ensure!(
                editor,
                "The selected Mods folder is unavailable. Reconnect it or change it under Profiles. / 已选 Mod 目录不可用，请重新连接或在方案中更换目录。"
            );
            return Ok(());
        }
        // Do not turn a damaged journal, junction or other access error into
        // an unavailable-folder exception, even for an explicit reset.
        if exists(&p.mods.join(".nmodm/mod-vault/pending.json"))? {
            ensure!(
                !running,
                "Recovery paused while the engine is running / 引擎运行中，已暂停恢复"
            );
            call(p, json!({"action":"recover"}), None)?;
        }
        if !editor {
            crate::profiles::check_folder(p, &p.mods)?;
        }
    }
    Ok(())
}
fn picker(folder: bool) -> Option<PathBuf> {
    if folder {
        FileDialog::new().pick_folder()
    } else {
        FileDialog::new()
            .add_filter(
                "Mods",
                &[
                    "zip", "7z", "rar", "dll", "bin", "dcx", "pak", "bnd", "bhd", "bdt", "emevd",
                    "tpf", "hkx",
                ],
            )
            .pick_file()
    }
}
pub fn vault(host: &Runtime, p: &Profile, v: &Value, job: Option<&Job>) -> Result<Value> {
    let action = strval(&v["action"])?;
    if let Some(expected) = v.get("expectedModsPath") {
        ensure!(
            same(&p.mods, Path::new(strval(expected)?)),
            "Mod root changed / Mod 目录已更改，请刷新"
        );
    }
    let en = settings::language(&p.root) == "en_US";
    if action == "review" {
        let job = job.context("Confirm installation / 请确认安装")?;
        ensure!(!host.sessions.any(), "Engine is running / 引擎运行中");
        crate::game_process::ensure_title_stopped(&p.game)?;
        host.trusted("mod", Path::new(strval(&v["source"])?))?;
        let req = json!({"source":v["source"],"name":v["name"]});
        return install(host, p, job, req, en);
    }
    if action == "pick" {
        let source = picker(v["folder"].as_bool().context("Unknown source")?);
        if let Some(path) = &source {
            host.permit("mod", path)?
        }
        return Ok(json!(source));
    }
    ensure!(
        matches!(
            action,
            "inspect" | "install" | "switch" | "remove" | "forget" | "list" | "recover" | "impact"
        ),
        "Unknown operation"
    );
    if matches!(action, "inspect" | "install") {
        host.trusted("mod", Path::new(strval(&v["source"])?))?
    }
    ensure!(
        matches!(action, "list" | "inspect" | "impact") || !host.sessions.any(),
        "Engine is running / 引擎运行中"
    );
    let mut req = json!({"action":action});
    for key in [
        "source",
        "name",
        "variant",
        "revision",
        "merge",
        "remember",
        "version",
        "id",
        "impactRevision",
    ] {
        if let Some(item) = v.get(key) {
            req[key] = item.clone()
        }
    }
    if action == "inspect" {
        let mut preview = call(p, req, job)?;
        if let Some(target) = activation::offer(host, p, &preview, en) {
            preview["enableProfile"] = json!(target.name);
            preview["enableRevision"] = json!(target.revision);
        }
        return Ok(preview);
    }
    if action == "install" {
        let mut inspect = req.clone();
        inspect["action"] = json!("inspect");
        let preview = call(p, inspect, job)?;
        ensure!(
            preview["revision"] == req["revision"],
            "Preview expired / 预览已失效，请重新确认"
        );
        if v.get("enableRevision").is_some() {
            let job = job.context("Confirm installation / 请确认安装")?;
            let target = activation::offer(host, p, &preview, en)
                .context("Cannot enable in this profile / 此方案不能直接启用")?;
            ensure!(
                v["enableRevision"] == target.revision,
                "Profile changed / 方案已变更"
            );
            activation::confirm_dlls(job, &preview, &target.name, en)?;
            return activation::commit(host, p, job, req, &preview, Some(target));
        }
        if !fields(&preview, "dlls")?.is_empty()
            && (preview["replaces"] == true || !fields(&preview, "references")?.is_empty())
        {
            activation::confirm_dlls(
                job.context("Review DLLs first / 请先确认 DLL")?,
                &preview,
                strval(&preview["name"])?,
                en,
            )?;
        }
    }
    call(p, req, job)
}
pub(crate) fn community<'a>(
    p: &'a Profile,
    installed: &'a [Value],
    watched: bool,
) -> nmodm_community::Context<'a> {
    nmodm_community::Context {
        root: &p.root,
        workspace: &p.ws,
        mods: &p.mods,
        profile_game: p.base.profile,
        domain: &p.nexus,
        installed,
        has_downloads: watched,
    }
}
// The website download path must not suggest archives the vault cannot open.
const _: () = assert!(nmodm_community::MAX_BROWSER_BYTES == nmodm_vault::MAX_ARCHIVE_BYTES);
fn inbox(p: &Profile) -> Result<Value> {
    let config = p.ws.join("downloads.json");
    let mut files = vec![];
    if !exists(&config)? {
        return Ok(json!({"folder":null,"files":[]}));
    }
    let location: Value = serde_json::from_slice(&bytes(&config, 8192)?)?;
    if location["folder"].is_null() {
        return Ok(json!({"folder":null,"files":[]}));
    }
    let dir = PathBuf::from(strval(&location["folder"])?);
    safe(&dir)?;
    ensure!(dir.is_dir(), "Download folder unavailable / 下载目录不可用");
    let pending = nmodm_community::pending(&community(p, &[], true)).map_err(anyhow::Error::msg)?;
    for e in fs::read_dir(&dir)?.take(100_000) {
        let e = e?;
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.')
            || leaf(&name).is_err()
            || !matches!(
                name.rsplit('.')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str(),
                "zip" | "7z" | "rar"
            )
        {
            continue;
        }
        let m = e.metadata()?;
        if !m.is_file() || is_link(&m) || m.len() == 0 {
            continue;
        }
        let Ok(date) = m.modified() else { continue };
        if date.elapsed().map_or(true, |d| d.as_secs() < 2) {
            continue;
        }
        use std::os::windows::fs::OpenOptionsExt;
        if fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(e.path())
            .is_err()
        {
            continue;
        }
        let ms = date
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let mut file = json!({"name":name,"size":m.len(),"date":ms});
        if m.len() > nmodm_vault::MAX_ARCHIVE_BYTES {
            file["tooLarge"] = json!(true);
        } else if let Some(link) = nmodm_community::matching_download(&pending, &name, ms) {
            if link["expectedBytes"]
                .as_u64()
                .is_some_and(|size| size != m.len())
            {
                // Keep the pending record. A browser may be paused, or the
                // user may have downloaded a different file of the same name.
                file["mismatch"] =
                    json!({"filename":link["filename"],"expectedBytes":link["expectedBytes"]});
            } else {
                file["nexus"] = link
            }
        }
        files.push(file);
    }
    files.sort_by_key(|e| std::cmp::Reverse(e["date"].as_u64()));
    files.truncate(100);
    Ok(json!({"folder":dir,"files":files}))
}
fn install(host: &Runtime, p: &Profile, job: &Job, mut req: Value, en: bool) -> Result<Value> {
    req["action"] = json!("inspect");
    let mut preview = call(p, req.clone(), Some(job))?;
    if preview["profile"].is_string() {
        let summary = crate::sharing::action(
            p,
            &[json!("profile-import"), req["source"].clone()],
            Some(job),
        )?;
        return Ok(json!({"profile":summary,"name":summary["name"]}));
    }
    loop {
        let target = activation::offer(host, p, &preview, en);
        if let Some(t) = &target {
            preview["enableProfile"] = json!(t.name);
            preview["enableRevision"] = json!(t.revision);
        }
        preview["chosen"] = json!(
            fields(&preview, "variants")?.len() < 2
                || preview["remembered"] == true
                || req["variant"].is_string()
        );
        if !fields(&preview, "dlls")?.is_empty() {
            preview["dllApproval"] = json!(uuid::Uuid::new_v4());
        }
        let (refresh, answer) = job.review(&preview)?;
        req["name"] = json!(answer.name);
        req["version"] = json!(answer.version);
        req["variant"] = json!(answer.variant);
        if refresh {
            let mut next = call(p, req.clone(), Some(job))?;
            ensure!(next["profile"].is_null(), "Source changed / 安装来源已变化");
            // Keep edits across variant changes, but a different destination
            // has its own rules. Never carry enablement or trust across reviews.
            if next["name"] == preview["name"] {
                next["suggestedName"] = preview["suggestedName"].clone();
                next["merge"] = json!(answer.merge);
                next["rememberChoice"] = json!(answer.remember);
            }
            preview = next;
            continue;
        }
        req["action"] = json!("install");
        req["merge"] = json!(answer.merge);
        req["remember"] = json!(answer.remember);
        req["revision"] = preview["revision"].clone();
        let enable = target.filter(|_| answer.enable_revision.is_some());
        return activation::commit(host, p, job, req, &preview, enable);
    }
}
pub fn action(host: &Runtime, p: &Profile, a: &[Value], job: Option<&Job>) -> Result<Value> {
    let op = strval(arg(a, 0))?;
    let v = arg(a, 1);
    let extra = arg(a, 2);
    let en = settings::language(&p.root) == "en_US";
    if matches!(
        op,
        "remove" | "rename" | "file" | "folder" | "watch" | "nexus-manual"
    ) && !arg(a, 3).is_null()
    {
        let target = arg(a, 3);
        ensure!(
            target["profileId"] == p.id && same(&p.mods, Path::new(strval(&target["modsPath"])?)),
            "Active profile changed / 当前方案已变更，请刷新"
        );
        if matches!(op, "file" | "folder") {
            let list = call(p, json!({"action":"list"}), None)?;
            let requested = leaf(strval(extra)?)?.to_lowercase();
            let mut matches = fields(&list, "installed")?.iter().filter(|item| {
                item["name"]
                    .as_str()
                    .is_some_and(|name| name.to_lowercase() == requested)
            });
            ensure!(
                matches.next().is_some() && matches.next().is_none(),
                "Mod missing or ambiguous / 安装目录不存在或不唯一，请刷新"
            );
        }
    }
    if matches!(
        op,
        "install"
            | "remove"
            | "restore"
            | "rename"
            | "config-save"
            | "folder"
            | "bundle"
            | "drop"
            | "download"
            | "file"
            | "profile-import"
            | "community-import"
            | "nexus-install"
    ) {
        ensure!(!host.sessions.any(), "Engine is running / 引擎运行中");
        // config-save has no picker or confirmation; call() checks it directly.
        if op != "config-save" {
            crate::game_process::ensure_title_stopped(&p.game)?;
        }
    }
    match op {
        "vault" => {
            ensure!(v == &p.id, "Profile changed / 当前方案已改变");
            vault(host, p, extra, job)
        }
        "list" => call(p, json!({"action":"list"}), job),
        "files" | "config" | "config-save" => call(
            p,
            json!({"action":op,"name":v,"version":extra,"content":arg(a,3)}),
            job,
        ),
        "show" => {
            let path = call(
                p,
                json!({"action":"path","name":v,"folder":extra=="folder"}),
                job,
            )?;
            settings::reveal(Path::new(strval(&path)?), extra == "folder")
        }
        "rename" | "remove" | "restore" => {
            let job = job.context("Use a confirmed task / 此操作需要确认")?;
            let list = call(p, json!({"action":"list"}), Some(job))?;
            let name = if op == "restore" { extra } else { v };
            let title = match (op, en) {
                ("rename", true) => "Rename and update references?",
                ("rename", false) => "重命名并更新引用？",
                ("remove", true) => "Uninstall and keep a backup?",
                ("remove", false) => "卸载并保留备份？",
                (_, true) => "Restore this version and back up the current one?",
                (_, false) => "还原此版本并另存当前版本？",
            };
            let mut detail = strval(name)?.to_string();
            if op == "rename" {
                detail.push_str(&format!(" → {}", strval(extra)?));
            }
            let impact = call(p, json!({"action":"impact","name":name}), None)?;
            let labels = fields(&impact, "references")?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            if !labels.is_empty() {
                detail.push_str(if en {
                    "\nAffected profiles or presets: "
                } else {
                    "\n受影响的方案或预设 · "
                });
                detail.push_str(&labels.join(" · "));
            }
            if op == "remove" {
                ensure!(
                    impact["active"] != true,
                    "Disable this Mod and its DLLs first / 请先在当前方案中停用此 Mod 及其 DLL · {detail}"
                );
                detail.push_str(if en {
                    "\nExisting references will be missing until this version is restored."
                } else {
                    "\n已引用的文件会暂时缺失，可从版本与备份中还原。"
                });
            }
            job.confirm(title, &detail, true, en)?;
            let mut request = json!({"action":op,"name":name,"revision":list["revision"],"impactRevision":impact["revision"]});
            if op == "restore" {
                request["id"] = v.clone()
            }
            if op == "rename" {
                request["nextName"] = extra.clone()
            }
            call(p, request, Some(job))
        }
        "profile-import" | "profile-pack" | "discover" | "accounts" | "shortcut"
        | "desktop-shortcut" => {
            if op == "profile-pack" && v != &p.id {
                recover_bound(
                    &p.game.profile(strval(v)?)?,
                    false,
                    host.sessions.active(&p.game.id),
                )?;
            }
            if op == "profile-import" && !v.is_null() {
                host.trusted("mod", Path::new(strval(v)?))?
            }
            crate::sharing::action(p, a, job)
        }
        "downloads" => inbox(p),
        "watch" | "stop" => {
            let folder = if op == "watch" {
                let mut dialog = FileDialog::new().set_title(if en {
                    "Choose the browser download folder"
                } else {
                    "选择浏览器下载目录"
                });
                if let Some(default) = dirs::download_dir().filter(|path| path.is_dir()) {
                    dialog = dialog.set_directory(default);
                }
                let Some(selected) = dialog.pick_folder() else {
                    return Ok(Value::Null);
                };
                safe(&selected)?;
                Some(selected)
            } else {
                None
            };
            write(&p.ws.join("downloads.json"), &json!({"folder":folder}))?;
            inbox(p)
        }
        "pick-many" => {
            let files = FileDialog::new()
                .add_filter(
                    "Mods",
                    &[
                        "zip", "7z", "rar", "dll", "me3", "toml", "bin", "dcx", "pak", "bnd",
                        "bhd", "bdt", "emevd", "tpf", "hkx",
                    ],
                )
                .pick_files()
                .unwrap_or_default();
            if !files.is_empty() {
                host.permit_drop(&files)?;
            }
            Ok(json!(files))
        }
        "drop" | "file" | "folder" | "download" | "bundle" => {
            let job = job.context("Use a confirmed task / 此操作需要确认")?;
            let mut req = json!({});
            let mut pending = None;
            let source = match op {
                "bundle" => {
                    let group = v.as_array().context("Invalid group")?;
                    ensure!((1..=500).contains(&group.len()), "Invalid group size");
                    for file in group {
                        host.trusted("mod", Path::new(strval(file)?))?
                    }
                    req["group"] = v.clone();
                    PathBuf::from(strval(&group[0])?)
                }
                "drop" => {
                    let path = PathBuf::from(strval(v)?);
                    host.trusted("mod", &path)?;
                    path
                }
                "download" => {
                    let files = inbox(p)?;
                    let file = fields(&files, "files")?
                        .iter()
                        .find(|f| f["name"] == *v)
                        .context("Download unavailable / 找不到该下载")?;
                    ensure!(
                        file["mismatch"].is_null(),
                        "Nexus file size mismatch. Wait for the download or retry / 文件大小与 Nexus 不符，请等待下载完成或重新下载"
                    );
                    if let Some(link) = file.get("nexus") {
                        req["nexus"] = link.clone();
                        pending = link["filename"].as_str().map(str::to_string);
                    }
                    PathBuf::from(strval(&files["folder"])?).join(leaf(strval(v)?)?)
                }
                _ => {
                    let Some(selected) = picker(op == "folder") else {
                        return Ok(Value::Null);
                    };
                    selected
                }
            };
            req["source"] = json!(source);
            if !extra.is_null() {
                req["name"] = extra.clone()
            }
            let result = install(host, p, job, req, en)?;
            if let Some(name) = pending {
                let _ = nmodm_community::untrack(&community(p, &[], true), &name);
            }
            Ok(result)
        }
        "nexus-install" => {
            let job = job.context("Confirm download before proceeding")?;
            let title = if en {
                "Download from Nexus Mods?"
            } else {
                "从 Nexus Mods 下载？"
            };
            job.confirm(
                title,
                &format!("{} · {} · {}", p.nexus, v, arg(a, 3)),
                false,
                en,
            )?;
            let source =
                nmodm_community::fetch(&community(p, &[], false), a, &mut |done, total| {
                    job.progress("download", "Nexus Mods", done, total)
                        .map_err(|e| e.to_string())
                })
                .map_err(anyhow::Error::msg)?;
            let req = json!({"source":source.path,"nexus":source.nexus,"name":arg(a,4)});
            install(host, p, job, req, en)
        }
        "community-import" => {
            let job = job.context("Confirm import before proceeding")?;
            job.progress("download", strval(v)?, 0, 0)?;
            let name = strval(v)?;
            let data = nmodm_community::import_profile(&community(p, &[], false), a, &mut || {
                job.progress("download", name, 0, 0)
                    .map_err(|e| e.to_string())
            })
            .map_err(anyhow::Error::msg)?;
            crate::sharing::community(p, &data, job)
        }
        "nexus-check" => {
            ensure!(
                extra.is_null() || extra == false,
                "Use the startup check for automatic updates"
            );
            if let Some(job) = job {
                job.progress("check", "Nexus Mods", 0, 0)?;
            }
            let installed = call(p, json!({"action":"list"}), None)?;
            let entries = fields(&installed, "installed")?;
            nmodm_community::check_updates(
                &community(p, entries, false),
                v,
                extra == true,
                &mut |done, total| {
                    if let Some(job) = job {
                        let phase = if done == total { "commit" } else { "check" };
                        job.progress(phase, "Nexus Mods", done, total)
                            .map_err(|e| e.to_string())?;
                    }
                    Ok(())
                },
            )
            .map_err(anyhow::Error::msg)
        }
        "nexus-sso" => {
            let job = job.context("Sign in via a cancellable task / 请通过可取消任务连接")?;
            nmodm_community::begin_sso(&community(p, &[], false), v, &mut |finishing| {
                job.progress(
                    if finishing { "commit" } else { "prepare" },
                    "Nexus Mods",
                    0,
                    0,
                )
                .map_err(|e| e.to_string())
            })
            .map_err(anyhow::Error::msg)
        }
        op if op.starts_with("nexus")
            || matches!(
                op,
                "pending" | "forget-download" | "community" | "community-open"
            ) =>
        {
            let watch = if op == "nexus-manual" {
                let downloads = inbox(p)?;
                if let Some(expected) = arg(a, 3).get("folder") {
                    ensure!(
                        downloads["folder"] == *expected,
                        "Download folder changed / 下载目录已变更，请刷新"
                    );
                }
                downloads["folder"].is_string()
            } else {
                false
            };
            nmodm_community::dispatch(&community(p, &[], watch), a).map_err(anyhow::Error::msg)
        }
        _ => bail!("Unknown library action / 未知资源库操作 {op}"),
    }
}
