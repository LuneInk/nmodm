//! One-use launch approvals. The browser can name a profile and a saved
//! preset, never a command, filename or set of arguments.
use crate::{games::Profile, launcher, presets, storage::*};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub struct Target {
    pub profile: Profile,
    pub label: Option<String>,
    pub flags: Option<Value>,
}
impl Target {
    fn from_request(p: &Profile, request: &Value) -> Result<Self> {
        let mut profile = p.clone();
        let (label, flags) = if request.is_null() {
            (None, None)
        } else {
            let id = strval(&request["id"])?;
            let version = strval(&request["revision"])?;
            ensure!(
                request.as_object().is_some_and(|v| v.len() == 2) && version.len() == 64,
                "Invalid preset request"
            );
            let (name, flags) = presets::prepare(&mut profile, id, version)?;
            (Some(name), flags)
        };
        Ok(Self {
            profile,
            label,
            flags,
        })
    }
}

const EXPIRED: &str = "Review the active profile again / 请重新检查当前方案";
/// Adapt the previous desktop entry points to the same checked launch plan.
/// The app's own UI still uses the normal two-step review token. A legacy
/// caller cannot supply a command, executable, profile path, or approval.
pub fn legacy(
    p: &Profile,
    res: &Path,
    channel: &str,
    args: &[Value],
    confirm: impl FnOnce(&str, &str) -> bool,
) -> Result<Option<(Target, String)>> {
    let mut direct_flags = None;
    let request = if channel == "quick-launch:run" {
        ensure!(
            p.game.id == "nightreign" && args.len() <= 1,
            "Invalid launch request"
        );
        if let Some(values) = args.first().filter(|v| !v.is_null()) {
            ensure!(
                values.as_array().is_some_and(|a| a.len() <= 12),
                "Invalid launch options"
            );
            direct_flags = Some(json!(crate::settings::flags(values)?));
        }
        Value::Null
    } else {
        ensure!(
            (channel == "game:presets-launch"
                || (channel == "quick-launch:launch-preset" && p.game.id == "nightreign"))
                && (1..=2).contains(&args.len()),
            "Invalid preset request"
        );
        let id = strval(&args[0])?;
        let revision = if let Some(v) = args.get(1).filter(|v| !v.is_null()) {
            strval(v)?.to_owned()
        } else {
            presets::revision(p, id)?
        };
        json!({"id":id,"revision":revision})
    };
    let build = |active: &Profile| -> Result<Target> {
        let mut target = Target::from_request(active, &request)?;
        if request.is_null() {
            target.flags = direct_flags.clone()
        }
        Ok(target)
    };
    let target = build(p)?;
    let (report, stamp) = launcher::review(&target.profile, res, target.flags.as_ref())?;
    let en = crate::settings::language(&p.root) == "en_US";
    let lang = if en { "en" } else { "zh" };
    let issues = fields(&report, "issues")?
        .iter()
        .filter(|i| i["severity"] != "info")
        .filter_map(|i| i[lang].as_str())
        .take(8)
        .collect::<Vec<_>>()
        .join("\n");
    ensure!(
        report["ok"] == true,
        "Preflight failed / 启动检查未通过\n{issues}"
    );
    let label = target.label.as_deref().unwrap_or(&p.name);
    let label = if !label.trim().is_empty() {
        label
    } else if en {
        "Default profile"
    } else {
        "默认配置"
    };
    let engine = report["engine"].as_str().unwrap_or("ME3");
    let description = format!("{} · {} · {}\n{}", p.game.name, label, engine, issues);
    let started = Instant::now();
    if !confirm(
        if en {
            "Confirm launch"
        } else {
            "确认启动游戏"
        },
        &description,
    ) {
        return Ok(None);
    }
    let reg = crate::games::registry(&p.root)?;
    let active = crate::games::Game::new(&p.root, &reg, &p.game.id)?.active()?;
    ensure!(
        started.elapsed() <= Duration::from_secs(300)
            && reg["activeGameId"] == p.game.id
            && active.id == p.id
            && active.cli == p.cli
            && active.exe == p.exe
            && active.name == p.name
            && active.mods == p.mods
            && active.path == p.path
            && active.game_path == p.game_path,
        EXPIRED
    );
    // A legacy caller need not provide a revision. Bind consent to the exact
    // input that was reviewed even if it changed while the dialog was open.
    let verified = build(&active)?;
    ensure!(
        target.label == verified.label
            && target.flags == verified.flags
            && target.profile.path == verified.profile.path
            && target.profile.launch_source == verified.profile.launch_source,
        EXPIRED
    );
    Ok(Some((verified, stamp)))
}

struct Pending {
    issued: Instant,
    id: String,
    profile: String,
    game: String,
    request: Value,
    stamp: String,
}

#[derive(Default)]
pub struct Gate(Mutex<Option<Pending>>);
impl Gate {
    pub fn reset(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    pub fn review(&self, p: &Profile, res: &Path, request: &Value) -> Result<Value> {
        let mut lock = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *lock = None;
        let target = Target::from_request(p, request)?;
        let (report, stamp) = launcher::review(&target.profile, res, target.flags.as_ref())?;
        let token = Uuid::new_v4().to_string();
        if report["ok"] == true {
            *lock = Some(Pending {
                issued: Instant::now(),
                id: token.clone(),
                game: p.game.id.clone(),
                profile: p.id.clone(),
                request: request.clone(),
                stamp,
            });
        }
        Ok(
            json!({"report":report,"token":token,"label":target.label,"profile":target.profile.name,"game":p.game.name}),
        )
    }
    pub fn consume(&self, p: &Profile, token: &str) -> Result<(Target, String)> {
        let item = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_if(|pending| pending.id == token)
            .context(EXPIRED)?;
        ensure!(
            item.game == p.game.id
                && item.profile == p.id
                && item.issued.elapsed() <= Duration::from_secs(300),
            EXPIRED
        );
        Ok((Target::from_request(p, &item.request)?, item.stamp))
    }
    pub fn cancel(&self, token: &str) {
        let mut item = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if item.as_ref().is_some_and(|pending| pending.id == token) {
            *item = None
        }
    }
}
