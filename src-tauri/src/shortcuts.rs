//! A shortcut is only a request to review a local profile. Neither command
//! line flags nor a second instance can provide paths or start a game directly.
use crate::{
    games::{self, Game, Profile},
    host::Runtime,
    launcher, library,
    storage::*,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{path::Path, sync::Mutex, time::Instant};
use uuid::Uuid;

#[derive(Default)]
pub struct Inbox(Mutex<Option<Pending>>);
struct Pending {
    ids: Value,
    issued: Instant,
    approval: Option<(String, String)>,
}

fn ids(game: &str, profile: &str) -> Result<Value> {
    ensure!(
        valid_game_id(game) && (profile == "default" || uid(profile).is_ok()),
        "Invalid shortcut / 快捷方式参数无效"
    );
    Ok(json!({"gameId":game,"profileId":profile}))
}
pub fn parse(args: &[String]) -> Result<Value> {
    if args.is_empty() {
        return Ok(Value::Null);
    }
    if let [g, game, p, profile, launch] = args
        && g == "--game"
        && p == "--profile"
        && launch == "--launch"
    {
        return ids(game, profile);
    }
    // WebView runtimes and Windows can pass their own harmless switches.
    ensure!(
        !args
            .iter()
            .any(|v| matches!(v.as_str(), "--game" | "--profile" | "--launch")),
        "Invalid shortcut / 快捷方式参数无效"
    );
    Ok(Value::Null)
}
fn resolve(host: &Runtime, input: &Value) -> Result<Profile> {
    let root = &host.root;
    let id = strval(&input["gameId"])?;
    let reg = games::registry(root)?;
    ensure!(
        reg["visibleGames"]
            .as_array()
            .is_none_or(|a| a.iter().any(|v| v == id)),
        "Unhide the game before launch / 请先在游戏管理中恢复显示"
    );
    let p = Game::new(root, &reg, id)?.profile(strval(&input["profileId"])?)?;
    library::recover_bound(&p, false, host.sessions.active(id))?;
    Ok(p)
}
impl Inbox {
    /// Preserve newly queued requests, including the command line at startup.
    /// A prompt shown by a previous document must be reviewed again.
    pub fn reset_approval(&self) {
        if let Some(ticket) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            ticket.approval = None;
        }
    }
    pub fn offer(&self, input: &Value) -> Result<bool> {
        if !input.is_object() {
            return Ok(false);
        }
        let ids = ids(strval(&input["gameId"])?, strval(&input["profileId"])?)?;
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Pending {
            ids,
            issued: Instant::now(),
            approval: None,
        });
        Ok(true)
    }
    pub fn review(&self, host: &Runtime, res: &Path) -> Result<Value> {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ticket) = guard.as_mut() else {
            return Ok(Value::Null);
        };
        if ticket.issued.elapsed().as_secs() > 300 || ticket.approval.is_some() {
            return Ok(Value::Null);
        }
        let p = resolve(host, &ticket.ids)?;
        let (report, version) = launcher::review(&p, res, None)?;
        let token = Uuid::new_v4().to_string();
        if report["ok"] == true {
            ticket.approval = Some((token.clone(), version));
        } else {
            *guard = None;
        }
        Ok(
            json!({"token":token,"gameId":p.game.id,"profileId":p.id,"name":p.game.name,"profileName":p.name,"report":report}),
        )
    }
    pub fn cancel(&self, token: &str) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .and_then(|v| v.approval.as_ref())
            .is_some_and(|(id, _)| id == token)
        {
            *guard = None
        }
    }
    pub fn approve(&self, host: &Runtime, token: &str) -> Result<(Profile, String)> {
        let request = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_if(|item| item.approval.as_ref().is_some_and(|(id, _)| id == token))
            .context("Expired shortcut request / 快捷方式请求已失效")?;
        let (_, version) = request
            .approval
            .context("Review the launch first / 请先检查启动选项")?;
        ensure!(
            request.issued.elapsed().as_secs() <= 300,
            "Expired shortcut request / 快捷方式请求已失效"
        );
        let p = resolve(host, &request.ids)?;
        Ok((p, version))
    }
}
