//! Optional activation is a separate profile write, after the vault commit.
//! The renderer never supplies paths or the set of DLLs to enable.
use super::*;
use crate::{codec, launcher};
use std::collections::HashSet;

pub(super) struct Target {
    pub name: String,
    pub revision: String,
}

fn available(host: &Runtime, p: &Profile) -> Result<()> {
    let current = p.game.active()?;
    ensure!(
        current.id == p.id && same(&current.mods, &p.mods) && !host.sessions.any(),
        "Active profile changed or engine running / 方案已切换或引擎正在运行"
    );
    let engine = launcher::engine(p, &host.resources, &json!({"op":"status"}))?;
    ensure!(
        engine["packPath"].is_null(),
        "Unlink the external pack first / 此方案已绑定整合包，请先解除绑定"
    );
    Ok(())
}

pub(super) fn offer(host: &Runtime, p: &Profile, preview: &Value, en: bool) -> Option<Target> {
    if preview["replaces"] != false
        || preview["profile"].is_string()
        || preview["conflictingRegulations"].is_array()
    {
        return None;
    }
    available(host, p).ok()?;
    let name = if !p.name.is_empty() {
        &p.name
    } else if en {
        "Default"
    } else {
        "默认方案"
    };
    Some(Target {
        name: name.to_owned(),
        revision: inventory::revision(p).ok()?,
    })
}

fn apply(
    host: &Runtime,
    p: &Profile,
    result: &Value,
    preview: &Value,
    target: &Target,
) -> Result<usize> {
    ensure!(
        result["replaces"] == false,
        "Existing Mod / 已安装项目保持原启用状态"
    );
    let name = leaf(strval(&result["name"])?)?;
    let installed = p.mods.join(name);
    ensure!(
        preview["name"] == result["name"] && preview["dlls"] == result["dlls"],
        "Installed DLLs differ from the preview / 安装的 DLL 与预览不同"
    );
    let approved_dlls = fields(preview, "dlls")?
        .iter()
        .map(|v| strval(v).map(|s| path_key(&p.mods.join(s))))
        .collect::<Result<HashSet<_>>>()?;
    let mut discovered = inventory::external_rows(p)?;
    let mut selected = HashSet::new();
    for (kind, row) in inventory::installed_rows(p, name)? {
        let path = codec::path_for(&p.mods, kind, &row)?;
        if !path.starts_with(&installed) {
            continue;
        }
        if kind == "natives" {
            ensure!(
                approved_dlls.contains(&path_key(&path)),
                "Unreviewed DLL / 存在预览以外的 DLL"
            );
        }
        selected.insert(inventory::fullkey(p, kind, &row)?);
        discovered.push((kind, row));
    }
    ensure!(
        !selected.is_empty(),
        "No loadable items / 请在 Mod 管理中检查可加载项目"
    );
    // Keep existing options and order. Do not add unrelated discovered rows to
    // the stored profile, or match a similarly named sibling such as Foo-Extra.
    let mut state = inventory::combine(p, &inventory::read_state(p)?, discovered)?;
    let count = selected.len();
    for kind in ["packages", "natives"] {
        for row in codec::list(&mut state[kind])? {
            if selected.remove(&inventory::fullkey(p, kind, row)?) {
                ensure!(
                    row["isExternal"] == false && row["missing"] == false,
                    "External or missing reference / 引用在安装目录外或已失效"
                );
                row["enabled"] = json!(true);
            }
        }
    }
    ensure!(selected.is_empty(), "Mod list changed / Mod 列表已变更");
    available(host, p)?;
    call(
        p,
        json!({"action":"check-install","name":name,"revision":result["installedStamp"]}),
        None,
    )?;
    inventory::save(p, &state, &target.revision)?;
    Ok(count)
}

// Compatibility path for clients using separate inspect/install commands.
// The unified flow collects the same approval as part of its scoped review.
pub(super) fn confirm_dlls(job: &Job, preview: &Value, name: &str, en: bool) -> Result<()> {
    let dlls = fields(preview, "dlls")?;
    // Every DLL must be visible before approval. Split unusually large
    // sets into bounded questions so progress polling stays responsive.
    let pages = dlls.chunks(80);
    let total = pages.len();
    for (index, page) in pages.enumerate() {
        let paths = page
            .iter()
            .map(strval)
            .collect::<Result<Vec<_>>>()?
            .join("\n");
        let page_number = if total > 1 {
            format!(" · {}/{total}", index + 1)
        } else {
            String::new()
        };
        job.confirm(
            if en {
                "Enable these DLLs after installation?"
            } else {
                "确认安装后启用 DLL？"
            },
            &format!(
                "{} · {} DLL{page_number}\n{}\n{}",
                name,
                dlls.len(),
                if en {
                    "Only enable code from trusted sources."
                } else {
                    "DLL 会执行代码，请确认所有文件均可信。"
                },
                paths
            ),
            true,
            en,
        )?;
    }
    Ok(())
}

pub(super) fn commit(
    host: &Runtime,
    p: &Profile,
    job: &Job,
    req: Value,
    preview: &Value,
    target: Option<Target>,
) -> Result<Value> {
    if let Some(target) = &target {
        available(host, p)?;
        ensure!(
            inventory::revision(p)? == target.revision,
            "Profile changed / 方案已变更，请重新确认"
        );
    }
    let mut installed = call(p, req, Some(job))?;
    if let Some(target) = target {
        match apply(host, p, &installed, preview, &target) {
            Ok(count) => {
                installed["enabledCount"] = json!(count);
                installed["enabledProfileId"] = json!(p.id);
                installed["enabledProfile"] = json!(target.name);
            }
            Err(error) => installed["enableError"] = json!(error.to_string()),
        }
    }
    Ok(installed)
}
