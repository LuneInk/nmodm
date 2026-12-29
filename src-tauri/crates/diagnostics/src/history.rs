use crate::{
    files,
    graph::Plan,
    model::{hash, valid_digest, Context, Result, INVALID},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const BAD_HISTORY: &str =
    "Unreadable launch history preserved / 无法读取上次启动记录，原文件已保留";
const WRITE_FAILED: &str = "Could not store diagnostic history / 无法写入诊断启动记录";
const MAX_HISTORY: u64 = 128 * 1024;
static WRITE_LOCK: Mutex<()> = Mutex::new(());
static SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    game_id: String,
    profile_id: String,
    engine: String,
    slot: String,
    regulation: Option<String>,
    game_version: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    started_at: u64,
    snapshot: Snapshot,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct History {
    version: u8,
    entries: Vec<Entry>,
}

fn valid(snapshot: &Snapshot, ctx: &Context) -> bool {
    snapshot.game_id == ctx.game_id
        && crate::model::valid_profile(&snapshot.profile_id)
        && matches!(snapshot.engine.as_str(), "me3" | "yafsml")
        && valid_digest(&snapshot.slot)
        && snapshot.regulation.as_ref().is_none_or(|s| valid_digest(s))
        && snapshot
            .game_version
            .as_ref()
            .is_none_or(|s| valid_digest(s))
}
fn history_path(root: &Path, ctx: &Context) -> PathBuf {
    root.join("Games")
        .join(&ctx.game_id)
        .join("diagnostics-v1.json")
}
fn read(path: &Path, ctx: &Context) -> Result<History> {
    if files::inspect(path)?.is_none() {
        return Ok(History {
            version: 1,
            entries: vec![],
        });
    }
    let data = files::read_small(path, MAX_HISTORY)?;
    let history: History = serde_json::from_slice(&data).map_err(|_| BAD_HISTORY)?;
    if history.version != 1
        || history.entries.len() > 128
        || !history
            .entries
            .iter()
            .all(|entry| valid(&entry.snapshot, ctx))
    {
        return Err(BAD_HISTORY.into());
    }
    Ok(history)
}

/// Compare by *save slot*, not just by profile ID. Switching between profiles
/// with the same slot must still show a change in effective gameplay data.
pub fn assess(
    root: &Path,
    ctx: &Context,
    plan: &mut Plan<'_>,
    regulation: Option<&str>,
) -> (Value, Value) {
    let version = ctx
        .game_version
        .as_ref()
        .filter(|v| !v.trim().is_empty())
        .map(hash);
    let plugin = plan
        .nodes
        .iter()
        .filter(|n| n.native && n.path.is_some())
        .map(|n| n.id().to_ascii_lowercase())
        .find(|s| {
            matches!(
                s.as_str(),
                "ersc.dll"
                    | "nrsc.dll"
                    | "ds3sc.dll"
                    | "nightreign_alt_saves.dll"
                    | "eldenring_alt_saves.dll"
                    | "armoredcore6_alt_saves.dll"
            )
        });
    let savefile = ctx
        .savefile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (mode, slot) = if let Some(plugin) = plugin {
        plan.issues.warn("plugin-save","backup","存档插件可能自行选择存档。方案中的存档名不能保证隔离，请核对插件设置并先备份。","A plugin may choose its own save. Profile settings do not guarantee isolation. Check the plugin and back up first.");
        ("plugin", hash(format!("plugin:{plugin}")))
    } else if let Some(name) = savefile {
        ("custom", hash(format!("custom:{}", name.to_lowercase())))
    } else {
        ("default", hash("default"))
    };
    let save_exists = ctx
        .save_path
        .as_ref()
        .filter(|p| !p.as_os_str().is_empty())
        .and_then(|p| match files::inspect(p) {
            Ok(None) => Some(false),
            Ok(Some(meta)) if meta.is_file() => Some(true),
            _ => {
                plan.issues.warn(
                    "save-unknown",
                    "backup",
                    "无法确认存档位置，请先检查备份。",
                    "Could not verify the save location. Check backups before continuing.",
                );
                None
            }
        });
    let snapshot = Snapshot {
        game_id: ctx.game_id.clone(),
        profile_id: ctx.profile_id.clone(),
        engine: ctx.engine.clone(),
        slot,
        regulation: regulation.map(str::to_owned),
        game_version: version,
    };
    let history = read(&history_path(root, ctx), ctx).unwrap_or_else(|_| {
        plan.issues.warn(
            "history-unreadable",
            "backup",
            "启动记录不可读，无法判断上次玩法。原记录将保留，请先备份存档。",
            "Launch history is unreadable and will be preserved. Back up saves first.",
        );
        History {
            version: 1,
            entries: vec![],
        }
    });
    let last = history.entries.first();
    let previous = history
        .entries
        .iter()
        .find(|e| e.snapshot.slot == snapshot.slot);
    let changed_slot = last.is_some_and(|e| e.snapshot.slot != snapshot.slot);
    let changed_regulation = previous.is_some_and(|e| e.snapshot.regulation != snapshot.regulation);
    if changed_slot {
        plan.issues.warn("save-switched","profiles","存档设置与上次启动不同。请核对所选角色与方案。","Save settings changed since the last launch. Verify the selected character and profile.");
    }
    if changed_regulation {
        let (zh, en) = if regulation.is_some() {
            ("该存档上次启动使用了不同的玩法数据。继续旧角色前请先备份，或切回原方案。","Gameplay data differs from the last launch for this save. Back up first or switch back before continuing an existing character.")
        } else {
            ("上次启动使用了自定义玩法数据，而本次已移除。请先备份或恢复原方案。","Custom gameplay data used on the last launch has been removed. Back up or restore the previous profile first.")
        };
        plan.issues.warn("regulation-changed", "backup", zh, en);
    } else if regulation.is_some() && previous.is_none() {
        plan.issues.warn(
            "regulation-unverified",
            "backup",
            "该存档没有对应的玩法记录。请备份后使用新角色验证当前玩法。",
            "No previous gameplay record for this save. Back up and try a new character first.",
        );
    } else if mode == "default" && !plan.order.is_empty() && previous.is_none() {
        plan.issues.warn(
            "default-save",
            "backup",
            if ctx.game_id == "nightreign" {
                "当前方案使用默认存档。首次尝试前建议备份。"
            } else {
                "当前使用默认存档。首次运行前请手动备份，设置独立存档名不会复制已有角色。"
            },
            if ctx.game_id == "nightreign" {
                "This profile uses the default save. Back it up before the first run."
            } else {
                "Back up the default save manually before the first run. A separate save name does not copy existing characters."
            },
        );
    }
    if previous.is_some_and(|e| {
        e.snapshot.game_version.is_some()
            && snapshot.game_version.is_some()
            && e.snapshot.game_version != snapshot.game_version
    }) && regulation.is_some()
    {
        plan.issues.warn(
            "game-updated",
            "mods",
            "游戏版本已变化，请确认玩法 Mod 支持新版本。",
            "The game version changed. Check gameplay mod compatibility.",
        );
    }
    let summary = json!({"mode":mode,"exists":save_exists,"lastLaunch":last.map(|e|e.started_at),
        "sameSlotLaunch":previous.map(|e|e.started_at),"slotChanged":changed_slot,"regulationChanged":changed_regulation,
        "previousRegulation":previous.and_then(|e|e.snapshot.regulation.as_deref())});
    (summary, json!(snapshot))
}

fn prepare_parent(root: &Path, ctx: &Context) -> Result<()> {
    if !files::inspect(root)?.is_some_and(|m| m.is_dir()) {
        return Err(WRITE_FAILED.into());
    }
    let parent = root.join("Games");
    for dir in [&parent, &parent.join(&ctx.game_id)] {
        if files::inspect(dir)?.is_none() {
            fs::create_dir(dir).map_err(|_| WRITE_FAILED)?;
        }
        if !files::inspect(dir)?.is_some_and(|m| m.is_dir()) {
            return Err(WRITE_FAILED.into());
        }
    }
    Ok(())
}

pub fn record(root: &Path, ctx: &Context, payload: &Value) -> Result<Value> {
    let snapshot: Snapshot = serde_json::from_value(payload.clone()).map_err(|_| INVALID)?;
    if ctx.opaque_pack()
        || !valid(&snapshot, ctx)
        || snapshot.profile_id != ctx.profile_id
        || snapshot.engine != ctx.engine
    {
        return Err(INVALID.into());
    }
    let _guard = WRITE_LOCK.lock().map_err(|_| WRITE_FAILED)?;
    let path = history_path(root, ctx);
    let mut history = read(&path, ctx)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| WRITE_FAILED)?;
    history.entries.retain(|e| e.snapshot.slot != snapshot.slot);
    history.entries.insert(
        0,
        Entry {
            snapshot,
            started_at: now.as_secs(),
        },
    );
    history.entries.truncate(128);
    let bytes = serde_json::to_vec(&history).map_err(|_| WRITE_FAILED)?;
    if bytes.len() as u64 > MAX_HISTORY {
        return Err(WRITE_FAILED.into());
    }
    prepare_parent(root, ctx)?;
    // A new file in the same directory prevents partial JSON and cross-volume replacement.
    let tmp = path.with_file_name(format!(
        ".diagnostics-{}-{}-{}.tmp",
        std::process::id(),
        now.as_nanos(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| WRITE_FAILED)?;
    let write = out.write_all(&bytes).and_then(|_| out.sync_all());
    drop(out);
    if write.is_err() || files::inspect(&path).is_err() || fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(WRITE_FAILED.into());
    }
    Ok(json!({"recorded":true}))
}
