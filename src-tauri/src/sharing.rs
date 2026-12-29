//! Native profile sharing and shortcuts. File dialogs and the trusted drop
//! registry belong to the host. The renderer supplies only profile/account IDs.
use crate::{
    codec,
    games::Profile,
    inventory,
    jobs::Job,
    profiles, settings,
    storage::{arg, fields, same, strval},
};
use anyhow::{Context, Result, bail, ensure};
use nmodm_sharing::{Export, ImportSource, Shortcut, SteamBatch, desktop_folder, label, save_link};
use nmodm_vault::local;
use rfd::FileDialog;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn progress(job: &Job) -> impl FnMut(&str, &str, u64, u64) -> Result<(), String> + '_ {
    move |phase, name, done, total| {
        job.progress(phase, name, done, total)
            .map_err(|e| e.to_string())
    }
}

fn import_progress<'a>(
    p: &'a Profile,
    job: &'a Job,
) -> impl FnMut(&str, &str, u64, u64) -> Result<(), String> + 'a {
    move |phase, name, done, total| {
        if phase == "recover" {
            return crate::game_process::ensure_title_stopped(&p.game).map_err(|e| e.to_string());
        }
        if phase == "commit" {
            crate::library::ensure_write_target(p).map_err(|e| e.to_string())?;
        }
        progress(job)(phase, name, done, total)
    }
}

fn context(p: &Profile) -> Value {
    json!({"gameId":p.game.id,"modsPath":p.mods,"defaultModsPath":p.default_mods,
        "profileFile":p.default_profile.file_name().and_then(|s|s.to_str()),"nexusDomain":p.nexus})
}

fn import(p: &Profile, source: &Path, job: &Job, en: bool) -> Result<Value> {
    let source = ImportSource::open(&p.root, context(p), source, &mut import_progress(p, job))?;
    let doc = profiles::imported(&p.game, &codec::profile_text(&source.file)?)?;
    let plan = source.prepare(doc, &p.mods)?;
    let summary = plan.summary();
    let title = format!(
        "{} · {}",
        if en { "Import profile" } else { "导入配置" },
        strval(&summary["name"])?
    );
    let mut detail = format!(
        "{} Mod · {} DLL · {} {}",
        summary["packages"],
        summary["natives"],
        summary["unresolved"],
        if en { "unresolved" } else { "个待匹配" }
    );
    let mut note = |english: &str, chinese: &str| {
        detail.push('\n');
        detail.push_str(if en { english } else { chinese });
    };
    if summary["bundled"] == true {
        note(
            "Assets will use an isolated Mods folder.",
            "资源将导入独立的 Mod 目录。",
        );
    }
    if summary["online"] == true {
        if summary["restricted"] == true {
            note(
                "This bundle requests online play. Imported offline.",
                "整合包请求联网，导入时会关闭此选项。",
            );
        } else {
            note(
                "This local profile requests online play. Review it before launching.",
                "此本地配置请求联网，请在启动前核对。",
            );
        }
    }
    if summary["script"] == true {
        note(
            "The install script will be skipped.",
            "将跳过附带的安装脚本。",
        );
    }
    note(
        "Both options create a new profile and preserve the current one. Only import trusted files.",
        "两种方式都会新建配置并保留当前方案。请只导入可信来源。",
    );
    let choices = if en {
        ["Import separately", "Merge with current"]
    } else {
        ["单独导入", "合并当前配置"]
    }
    .map(String::from);
    let merge = job.ask(&title, &detail, &choices, true)? == 1;
    plan.commit(&mut import_progress(p, job), |name, doc, from, mods| {
        let folder = (!same(mods, &p.default_mods)).then_some(mods);
        profiles::add(&p.game, name, doc, from, folder, merge)
    })
}

fn pack(p: &Profile, v2: bool, job: &Job, en: bool) -> Result<Value> {
    let name = if p.name.is_empty() {
        p.game.id.as_str()
    } else {
        p.name.as_str()
    };
    let Some(target) = FileDialog::new()
        .set_file_name(format!("{}.zip", label(name)))
        .add_filter("ZIP", &["zip"])
        .save_file()
    else {
        return Ok(Value::Null);
    };
    profiles::check_export(p, &target)?;
    let raw = inventory::profile_content(p)?;
    let doc = codec::parse(&raw, &p.game)?;
    let plan = Export::inspect(doc, name, &p.path, &p.mods, &target, &mut progress(job))?;
    let rendered = if v2 {
        codec::v2(plan.document(), &p.game)?
    } else {
        codec::render(plan.document())?
    };
    let summary = plan.summary();
    let mut detail = format!(
        "{}\n{} {} · {:.1} MiB\n{}",
        target.display(),
        summary["files"],
        if en { "files" } else { "个文件" },
        summary["bytes"].as_u64().unwrap_or_default() as f64 / 1048576.0,
        if en {
            "Review personal data in configs and redistribution permissions."
        } else {
            "请检查配置中的个人信息和资源再分发许可。"
        }
    );
    let missing = fields(&summary, "skipped")?;
    if !missing.is_empty() {
        let names = missing
            .iter()
            .filter_map(Value::as_str)
            .take(16)
            .collect::<Vec<_>>()
            .join(", ");
        detail.push_str(&format!(
            "\n{} ({}) · {names}",
            if en {
                "External or missing items omitted"
            } else {
                "外部或缺失文件不随包导出"
            },
            missing.len()
        ));
    }
    if local::inspect(&target)?.is_some() {
        detail.push_str(if en {
            "\nThe existing ZIP will be replaced."
        } else {
            "\n将替换已有的同名 ZIP 文件。"
        });
    }
    job.confirm(
        if en {
            "Export profile and assets?"
        } else {
            "导出配置和资源？"
        },
        &detail,
        true,
        en,
    )?;
    ensure!(
        inventory::profile_content(p)? == raw,
        "Profile changed during export / 导出时配置发生变化"
    );
    plan.write(&rendered, &mut progress(job))
}

fn available_accounts(p: &Profile) -> Result<Vec<String>> {
    let root = settings::steam_root(&p.game)?.join("userdata");
    let mut ids = settings::accounts(&p.game)?;
    ids.retain(|id| {
        local::inspect(&root.join(id).join("config")).is_ok_and(|s| s.is_some_and(|m| m.is_dir()))
    });
    Ok(ids)
}

/// Only the host's verified catalog downloader calls this. No file or URL
/// supplied by a profile is opened. The imported profile is never activated.
pub fn community(p: &Profile, v: &Value, job: &Job) -> Result<Value> {
    let en = settings::language(&p.root) == "en_US";
    let name = strval(&v["name"])?;
    let file = strval(&v["file"])?;
    ensure!(
        !name.is_empty()
            && !file.is_empty()
            && !file.contains(char::is_control)
            && file.len() <= 2048
            && !strval(&v["revision"])?.is_empty(),
        "Invalid community profile / 无效的社区配置"
    );
    let doc = profiles::imported(&p.game, strval(&v["text"])?.trim_start_matches('\u{feff}'))?;
    let plan = ImportSource::community(&p.ws, name).prepare(doc, &p.mods)?;
    let summary = plan.summary();
    let title = format!(
        "{} · {}",
        if en {
            "Import community profile?"
        } else {
            "导入社区配置？"
        },
        strval(&summary["name"])?
    );
    let mut detail = format!(
        "{file}\n{} Mod · {} DLL\n{}",
        summary["packages"],
        summary["natives"],
        if en {
            "Create a separate offline profile with all Mods disabled. Review and match local resources before enabling them."
        } else {
            "将新建独立的离线方案，所有 Mod 均禁用。请先核对并匹配本地资源。"
        }
    );
    if v["script"] == true || summary["script"] == true {
        detail.push_str(if en {
            "\nInstallation scripts will be skipped."
        } else {
            "\n将跳过安装脚本。"
        });
    }
    job.confirm(&title, &detail, true, en)?;
    plan.commit(&mut import_progress(p, job), |name, doc, from, mods| {
        profiles::add(
            &p.game,
            name,
            doc,
            from,
            (!same(mods, &p.default_mods)).then_some(mods),
            false,
        )
    })
}

fn shortcut(p: &Profile, accounts: &Value, desktop: bool, job: &Job, en: bool) -> Result<Value> {
    ensure!(
        local::inspect(&p.path)?.is_some_and(|m| m.is_file()),
        "Save the profile first / 请先保存配置"
    );
    codec::parse(&codec::profile_text(&p.path)?, &p.game)?;
    let name = if p.name.is_empty() {
        if en { "Default" } else { "默认配置" }
    } else {
        &p.name
    };
    let title = format!("Nmodm · {} · {name}", p.game.name);
    let shortcut = Shortcut::new(&std::env::current_exe()?, &p.game.id, &p.id, &title)?;
    let detail = format!(
        "{title}\n{}\n{}\n{}",
        shortcut.executable().display(),
        shortcut.args(),
        if en {
            "Nmodm will ask for confirmation and run preflight checks before launch."
        } else {
            "启动时由 Nmodm 确认所选方案并执行启动前检查。"
        }
    );
    if desktop {
        let target = desktop_folder()?.join(format!("{}.lnk", label(&title)));
        job.confirm(
            if en {
                "Create desktop shortcut?"
            } else {
                "创建桌面快捷方式？"
            },
            &format!("{detail}\n{}", target.display()),
            false,
            en,
        )?;
        job.progress("commit", &title, 0, 0)?;
        save_link(&target, &shortcut)?;
        return Ok(json!("created"));
    }
    let root = settings::steam_root(&p.game)?;
    let userdata = root.join("userdata");
    let available = available_accounts(p)?;
    let ids = if accounts.is_null() {
        let Some(selected) = FileDialog::new()
            .set_directory(&userdata)
            .set_title(if en {
                "Choose an account folder in Steam/userdata"
            } else {
                "选择 Steam/userdata 下的数字账号目录"
            })
            .pick_folder()
        else {
            return Ok(Value::Null);
        };
        ensure!(
            selected.parent().is_some_and(|dir| same(dir, &userdata)),
            "Choose a Steam userdata folder / 请选择 Steam 的 userdata 账号目录"
        );
        vec![
            selected
                .file_name()
                .and_then(|s| s.to_str())
                .context("Invalid Steam account")?
                .to_owned(),
        ]
    } else {
        let array = accounts
            .as_array()
            .context("Select Steam accounts / 请选择 Steam 账号")?;
        ensure!(
            (1..=100).contains(&array.len()),
            "Select Steam accounts / 请选择 Steam 账号"
        );
        array
            .iter()
            .map(|v| strval(v).map(String::from))
            .collect::<Result<Vec<_>>>()?
    };
    ensure!(
        ids.iter().all(|id| available.contains(id)),
        "Unknown Steam account / Steam 账号不存在"
    );
    job.confirm(
        if en {
            "Add Steam shortcut? Exit Steam first."
        } else {
            "添加 Steam 快捷方式？请先完全退出 Steam。"
        },
        &format!("{detail}\n{}\n{}", userdata.display(), ids.join(", ")),
        true,
        en,
    )?;
    let batch = SteamBatch::prepare(&root, &ids, &shortcut)?;
    job.progress("commit", &title, 0, 0)?;
    Ok(json!(if batch.save()? == 0 {
        "duplicate"
    } else {
        "created"
    }))
}

/// If a path was provided, the caller has already checked host.trusted("mod", path).
pub fn action(p: &Profile, a: &[Value], job: Option<&Job>) -> Result<Value> {
    let op = strval(arg(a, 0))?;
    let v = arg(a, 1);
    let extra = arg(a, 2);
    let en = settings::language(&p.root) == "en_US";
    match op {
        "accounts" => return Ok(json!(available_accounts(p)?)),
        "discover" => return settings::discover(&p.game),
        _ => {}
    }
    let job = job.context("Use a confirmed task / 此操作需要确认")?;
    match op {
        "profile-import" => {
            let source = if v.is_null() {
                let Some(selected) = FileDialog::new()
                    .add_filter("ME3", &["me3", "toml", "zip", "7z", "rar"])
                    .pick_file()
                else {
                    return Ok(Value::Null);
                };
                selected
            } else {
                let source = PathBuf::from(strval(v)?);
                job.confirm(
                    if en {
                        "Read the selected profile?"
                    } else {
                        "读取所选配置？"
                    },
                    &source.to_string_lossy(),
                    false,
                    en,
                )?;
                source
            };
            import(p, &source, job, en)
        }
        "profile-pack" => pack(&p.game.profile(strval(v)?)?, extra == "v2", job, en),
        "shortcut" | "desktop-shortcut" => shortcut(
            &p.game.profile(strval(v)?)?,
            extra,
            op == "desktop-shortcut",
            job,
            en,
        ),
        _ => bail!("Unknown sharing action / 未知的分享操作"),
    }
}
