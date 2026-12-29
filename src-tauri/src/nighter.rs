//! Nighter's editor is scoped to an installed mod in the active Nightreign
//! profile. Never create a mod directory, load its DLL, or replace a stale draft.
use crate::{
    games::{self, Game, Profile},
    night::managed_mod_folder,
    storage::{arg, bytes, digest, encode, exists, safe},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{io::Write, path::PathBuf};

const LIMIT: u64 = 256 * 1024;
const INVALID: &str =
    "Invalid Nighter config. Original preserved / Nighter 配置损坏或格式不正确，已保留原文件";
const CHANGED: &str = "Profile or Nighter settings changed. Reopen the editor / 当前方案或配置已更改，请重新打开 Nighter 设置";
const ABSENT: &str = "Nighter is not installed in the active profile / 当前方案中未安装 Nighter";

fn defaults() -> Value {
    json!({
        "forceUnlockDeepNight": true,
        "bypassOnlineCheck": false,
        "forceDeepNight": {"enable":false, "level":3},
        "superNightLordList": [0,1,2,3,4,5,6]
    })
}
fn valid_lords(v: &Value) -> bool {
    v.as_array()
        .is_some_and(|a| a.len() <= 4096 && a.iter().all(|n| n.as_u64().is_some_and(|n| n <= 6)))
}
fn visible(raw: &Value) -> Result<Value> {
    ensure!(raw.is_object(), INVALID);
    let mut settings = defaults();
    for k in [
        "forceUnlockDeepNight",
        "bypassOnlineCheck",
        "superNightLordList",
    ] {
        if let Some(v) = raw.get(k) {
            settings[k] = v.clone();
        }
    }
    if let Some(force) = raw.get("forceDeepNight") {
        ensure!(force.is_object(), INVALID);
        for k in ["enable", "level"] {
            if let Some(v) = force.get(k) {
                settings["forceDeepNight"][k] = v.clone();
            }
        }
    }
    let force = &settings["forceDeepNight"];
    ensure!(
        settings["forceUnlockDeepNight"].is_boolean()
            && settings["bypassOnlineCheck"].is_boolean()
            && force["enable"].is_boolean()
            && matches!(force["level"].as_u64(), Some(1..=5))
            && valid_lords(&settings["superNightLordList"]),
        INVALID
    );
    Ok(settings)
}

struct Draft {
    file: PathBuf,
    raw: Value,
    config: Value,
    version: String,
    present: bool,
    bom: bool,
}
fn installed(p: &Profile) -> Result<bool> {
    let dll = p.mods.join("nighter/nighter.dll");
    Ok(exists(&dll)? && dll.is_file())
}
fn load(p: &Profile) -> Result<Draft> {
    let reg = games::registry(&p.root)?;
    ensure!(
        p.game.id == "nightreign" && reg["activeGameId"] == p.game.id,
        CHANGED
    );
    let current = Game::new(&p.root, &reg, "nightreign")?.active()?;
    ensure!(current.id == p.id && current.mods == p.mods, CHANGED);
    ensure!(installed(p)?, ABSENT);
    let file = managed_mod_folder(p, &reg, "nighter")?.join("nighter.json");
    let present = exists(&file)?;
    let data = if present {
        bytes(&file, LIMIT)?
    } else {
        Vec::new()
    };
    let bom = data.starts_with(b"\xef\xbb\xbf");
    let raw = if present {
        serde_json::from_slice(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data))
            .context(INVALID)?
    } else {
        json!({})
    };
    let config = visible(&raw)?;
    let version = digest(format!(
        "{}\0{}\0{}\0{}",
        p.id,
        file.display(),
        present,
        digest(&data)
    ));
    Ok(Draft {
        file,
        raw,
        config,
        version,
        present,
        bom,
    })
}

pub fn dispatch(p: &Profile, channel: &str, args: &[Value]) -> Result<Value> {
    if channel == "nighter:is-installed" {
        ensure!(args.is_empty(), INVALID);
        return Ok(json!({"installed":installed(p)?}));
    }
    let mut draft = load(p)?;
    let reset = channel == "nighter:reset-config";
    match channel {
        "nighter:load-config" if args.is_empty() => {
            return Ok(json!({
                "success":true,"config":draft.config,"version":draft.version,"profileName":p.name
            }));
        }
        "nighter:save-config" if args.len() == 2 => {}
        "nighter:reset-config" if args.len() == 1 => {}
        _ => bail!(INVALID),
    }
    ensure!(
        arg(args, if reset { 0 } else { 1 }).as_str() == Some(draft.version.as_str()),
        CHANGED
    );
    let input = if reset {
        defaults()
    } else {
        arg(args, 0).clone()
    };
    ensure!(
        input["forceUnlockDeepNight"].is_boolean()
            && input["forceDeepNight"]["enable"].is_boolean()
            && matches!(input["forceDeepNight"]["level"].as_u64(), Some(1..=5)),
        INVALID
    );
    // Only write editable gameplay values. Retain other settings, including
    // mod-specific extensions, instead of round-tripping them via the WebView.
    let raw = &mut draft.raw;
    raw["forceUnlockDeepNight"] = input["forceUnlockDeepNight"].clone();
    for key in ["enable", "level"] {
        raw["forceDeepNight"][key] = input["forceDeepNight"][key].clone();
    }
    if !reset && let Some(lords) = input.get("superNightLordList") {
        ensure!(valid_lords(lords), INVALID);
        raw["superNightLordList"] = lords.clone();
    }
    for key in ["superNightLordList", "bypassOnlineCheck"] {
        if raw.get(key).is_none() {
            raw[key] = draft.config[key].clone();
        }
    }
    let config = visible(raw)?;
    if !draft.present || config != draft.config {
        let mut data = encode(raw)?;
        if draft.bom {
            data.splice(..0, b"\xef\xbb\xbf".iter().copied());
        }
        ensure!(data.len() as u64 <= LIMIT, INVALID);
        let mut temp = tempfile::NamedTempFile::new_in(draft.file.parent().context(INVALID)?)?;
        temp.write_all(&data)?;
        temp.as_file_mut().sync_all()?;
        ensure!(load(p)?.version == draft.version, CHANGED);
        safe(&draft.file)?;
        if draft.present {
            temp.persist(&draft.file)
                .context("Could not replace Nighter config / 保存失败，已保留原文件")?;
        } else {
            temp.persist_noclobber(&draft.file).context(CHANGED)?;
        }
    }
    Ok(json!({"success":true,"config":config,"version":load(p)?.version}))
}
