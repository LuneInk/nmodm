//! Keep the order shown in the conflict view, the launch preview and the
//! actual engine in sync. The ME3 0.14 sorter sees *existing* disabled items
//! too. Only the default profile serializer removes those items beforehand.
use crate::{codec::*, games::Profile, inventory, storage::*};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

struct Layout {
    order: Vec<usize>,
    corrected: usize,
}

fn layout(p: &Profile, kind: &str, rows: &[Value], serialized: bool) -> Result<Layout> {
    let mut kept = Vec::with_capacity(rows.len());
    for (i, row) in rows.iter().enumerate() {
        if row["enabled"] != true {
            if !serialized || !exists(&path_for(&p.mods, kind, row)?)? {
                continue;
            }
        } else if kind == "natives"
            && row["optional"] == true
            && !exists(&path_for(&p.mods, kind, row)?)?
        {
            continue;
        }
        kept.push(i);
    }
    let ids = kept
        .iter()
        .map(|&i| identity(kind, &rows[i]).map(String::from))
        .collect::<Result<Vec<_>>>()?;
    let exact = ids.iter().map(String::as_str).collect::<HashSet<_>>();
    ensure!(
        ids.iter()
            .map(|s| s.to_lowercase())
            .collect::<HashSet<_>>()
            .len()
            == ids.len(),
        "Duplicate active Mod / 已启用同名 Mod 或 DLL"
    );
    let deps = |key: &str| -> Result<Vec<_>> {
        kept.iter()
            .map(|&i| {
                let mut d = rules(&rows[i], key)?;
                if !serialized {
                    d.retain(|(id, _)| exact.contains(id.as_str()))
                }
                Ok(d)
            })
            .collect()
    };
    let after = deps("loadAfter")?;
    let before = deps("loadBefore")?;
    let raw = nmodm_order::me3_order(&ids, &after, &before).map_err(anyhow::Error::msg)?;
    let defects =
        nmodm_order::order_issues(&ids, &after, &before, &raw).map_err(anyhow::Error::msg)?;
    let order = if defects.is_empty() {
        raw
    } else {
        let stable =
            nmodm_order::stable_order(&ids, &after, &before).map_err(anyhow::Error::msg)?;
        nmodm_order::validate_order(&ids, &after, &before, &stable).map_err(anyhow::Error::msg)?;
        stable
    };
    Ok(Layout {
        order: order.into_iter().map(|i| kept[i]).collect(),
        corrected: defects.len(),
    })
}

pub fn active_packages<'a>(p: &Profile, rows: &'a [Value]) -> Result<Vec<&'a Value>> {
    let layout = layout(p, "packages", rows, p.managed())?;
    Ok(layout
        .order
        .into_iter()
        .map(|i| &rows[i])
        .filter(|row| row["enabled"] == true)
        .collect())
}

/// This is called only after the engine validated the original document,
/// including DLL phases, required dependencies and support for all options.
/// Strip load rules exclusively from affected groups of the immutable run copy.
pub fn stabilize(p: &Profile, doc: &mut Value) -> Result<usize> {
    let state = from_doc(
        doc,
        p.path.parent().context("Missing profile folder")?,
        &p.mods,
    )?;
    let mut corrected = 0;
    for kind in KINDS {
        let rows = fields(&state, kind)?;
        if !rows
            .iter()
            .any(|v| RULES.iter().any(|(_, name)| v.get(*name).is_some()))
        {
            continue;
        }
        let layout = layout(p, kind, rows, true)?;
        if layout.corrected == 0 {
            continue;
        }
        corrected += layout.corrected;
        let source = list(&mut doc[kind])?;
        let mut remaining = std::mem::take(source)
            .into_iter()
            .map(Some)
            .collect::<Vec<_>>();
        for i in layout.order {
            let mut row = remaining[i].take().context("Invalid order")?;
            for (field, _) in RULES {
                remove_key(&mut row, field);
            }
            source.push(row);
        }
        // Optional, unavailable DLLs and disabled absent files do not
        // participate in the sort. Keep their original settings for diagnostics.
        source.extend(remaining.into_iter().flatten());
    }
    Ok(corrected)
}

/// Preserve the user's dependency graph but assign the ranks the actual
/// converter produced. This also accounts for disabled anchors and DLL phases.
pub fn align(p: &Profile, ctx: &mut Value, effective: &Value) -> Result<()> {
    for kind in KINDS {
        let mut ranks = HashMap::new();
        for (i, row) in fields(effective, kind)?.iter().enumerate() {
            let name = inventory::fullkey(p, kind, row)?;
            ensure!(
                ranks.insert(name, i).is_none(),
                "Duplicate launch input / 启动清单存在重复项"
            );
        }
        let rows = list(&mut ctx[kind])?;
        let mut aligned = Vec::with_capacity(rows.len());
        for row in std::mem::take(rows) {
            let rank = if row["enabled"] == true {
                let name = inventory::fullkey(p, kind, &row)?;
                if let Some(rank) = ranks.remove(&name) {
                    rank
                } else {
                    ensure!(
                        kind == "natives"
                            && row["optional"] == true
                            && !exists(&path_for(&p.mods, kind, &row)?)?,
                        "Preview omitted an enabled Mod / 预览清单遗漏了已启用的 Mod"
                    );
                    usize::MAX
                }
            } else {
                usize::MAX
            };
            aligned.push((rank, row));
        }
        ensure!(
            ranks.is_empty(),
            "Unexpected launch input / 预览包含额外的 Mod"
        );
        aligned.sort_by_key(|t| t.0);
        rows.extend(aligned.into_iter().map(|t| t.1));
    }
    ctx["orderResolved"] = json!(true);
    Ok(())
}
