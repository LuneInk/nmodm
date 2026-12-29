//! Immutable game identity and data locations for each request. Never use the
//! currently selected game to finish work submitted for a different one.
use crate::storage::*;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Debug)]
pub struct Builtin {
    pub id: &'static str,
    pub exe: &'static str,
    pub profile: &'static str,
    pub nexus: &'static str,
    pub steam: &'static str,
    pub steam_folder: &'static str,
    pub name: &'static str,
}
pub const GAMES: [Builtin; 5] = [
    Builtin {
        id: "elden-ring",
        exe: "eldenring.exe",
        profile: "eldenring",
        nexus: "eldenring",
        steam: "1245620",
        steam_folder: "ELDEN RING/Game",
        name: "ELDEN RING",
    },
    Builtin {
        id: "nightreign",
        exe: "nightreign.exe",
        profile: "nightreign",
        nexus: "eldenringnightreign",
        steam: "2622380",
        steam_folder: "ELDEN RING NIGHTREIGN/Game",
        name: "ELDEN RING NIGHTREIGN",
    },
    Builtin {
        id: "sekiro",
        exe: "sekiro.exe",
        profile: "sekiro",
        nexus: "sekiro",
        steam: "814380",
        steam_folder: "Sekiro",
        name: "SEKIRO",
    },
    Builtin {
        id: "ds3",
        exe: "darksoulsiii.exe",
        profile: "darksouls3",
        nexus: "darksouls3",
        steam: "374320",
        steam_folder: "DARK SOULS III/Game",
        name: "DARK SOULS III",
    },
    Builtin {
        id: "armoredcore6",
        exe: "armoredcore6.exe",
        profile: "armoredcore6",
        nexus: "armoredcore6firesofrubicon",
        steam: "1888160",
        steam_folder: "ARMORED CORE VI FIRES OF RUBICON/Game",
        name: "ARMORED CORE VI",
    },
];
pub fn builtin(id: &str) -> Result<&'static Builtin> {
    GAMES
        .iter()
        .find(|g| g.id == id)
        .context("Unknown game / 游戏不存在")
}
pub fn display(s: &str, limit: usize) -> Result<&str> {
    let s = s.trim();
    ensure!(
        !s.is_empty() && s.encode_utf16().count() <= limit && !s.contains(char::is_control),
        "Invalid name / 名称无效"
    );
    Ok(s)
}
fn custom_entry(id: &str, v: &Value) -> Result<Value> {
    uid(id.strip_prefix("custom-").context("Invalid custom id")?)?;
    let base = builtin(strval(&v["baseGame"])?)?;
    let name = display(strval(&v["name"])?, 72)?;
    let opt = |key: &str, def: &str| -> Result<String> {
        let s = v.get(key).map(strval).transpose()?.unwrap_or(def);
        ensure!(
            s.len() <= 380
                && s.encode_utf16().count() <= 95
                && !s.starts_with('.')
                && s.trim() == s,
            "Invalid game path"
        );
        Ok(leaf(s)?.into())
    };
    let mods = opt("modsDir", "Mods")?;
    let file = opt("profileFile", "default.me3")?;
    let exe = opt("executable", base.exe)?.to_lowercase();
    let slug = opt("nexus", base.nexus)?.to_ascii_lowercase();
    let cli = opt("cliId", base.id)?.to_ascii_lowercase();
    ensure!(
        slug.len() <= 64
            && slug.chars().all(|c| c.is_ascii_alphanumeric())
            && cli.len() <= 64
            && cli.starts_with(|c: char| c.is_ascii_alphanumeric())
            && cli
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
        "Invalid game identifier"
    );
    let lower = mods.to_lowercase();
    ensure!(
        !matches!(
            lower.as_str(),
            "profiles"
                | "presets"
                | "logs"
                | "backups"
                | "downloads"
                | "mod-backups"
                | "versions"
                | "mod-vault"
                | "profile-mods"
        ) && !lower.ends_with(".json")
            && !lower.ends_with(".me3")
            && file.to_lowercase().ends_with(".me3")
            && exe.ends_with(".exe"),
        "Invalid game folders"
    );
    Ok(
        json!({"id":id,"name":name,"baseGame":base.id,"cliId":cli,"nexus":slug,"executable":exe,"modsDir":mods,"profileFile":file,"profileGame":base.profile,"capabilities":{"legacyOperations":false}}),
    )
}

pub fn game_ids(v: &Value) -> Vec<String> {
    let mut ids: Vec<String> = GAMES.iter().map(|g| g.id.to_string()).collect();
    if let Some(games) = v["customGames"].as_array() {
        ids.extend(
            games
                .iter()
                .filter_map(|x| x["id"].as_str().map(String::from)),
        )
    }
    ids
}
fn visible(reg: &Value, ids: &Value) -> Result<()> {
    let values = ids.as_array().context("Invalid game selection")?;
    let all = game_ids(reg);
    let mut seen = HashSet::new();
    ensure!(
        values.contains(&reg["activeGameId"]),
        "Cannot hide the current game / 不能隐藏当前游戏"
    );
    for item in values {
        let key = strval(item)?;
        ensure!(
            seen.insert(key) && all.iter().any(|x| x == key),
            "Invalid game selection / 游戏列表有误"
        );
    }
    Ok(())
}
fn validate(reg: &mut Value) -> Result<()> {
    ensure!(
        reg["version"] == 1 && reg["installations"].is_object(),
        "Invalid games.json; original preserved / 游戏配置异常，已保留"
    );
    if reg.get("customGames").is_some() {
        let mut used = HashSet::new();
        let mut names: HashSet<_> = GAMES.iter().map(|g| g.name.to_lowercase()).collect();
        let list = reg["customGames"]
            .as_array_mut()
            .context("Invalid custom games")?;
        ensure!(list.len() <= 100, "Too many custom games");
        for entry in list {
            let id = strval(&entry["id"])?;
            let checked = custom_entry(id, entry)?;
            ensure!(
                used.insert(id.to_string())
                    && names.insert(strval(&checked["name"])?.to_lowercase()),
                "Duplicate game / 游戏已存在"
            );
            *entry = checked;
        }
    }
    let ids = game_ids(reg);
    ensure!(
        ids.iter().any(|id| reg["activeGameId"] == *id),
        "Invalid active game"
    );
    for id in &ids {
        if matches!(id.as_str(), "sekiro" | "ds3" | "armoredcore6")
            && reg["installations"].get(id).is_none()
        {
            reg["installations"][id] = json!({"executablePath":null})
        }
        let p = reg["installations"][id]
            .get("executablePath")
            .context("Missing installation")?;
        ensure!(p.is_null() || p.is_string(), "Invalid installation");
    }
    if let Some(ids) = reg.get("visibleGames") {
        visible(reg, ids)?
    }
    Ok(())
}
pub fn registry(root: &Path) -> Result<Value> {
    let p = root.join("games.json");
    let mut reg = if exists(&p)? {
        read(&p)?
    } else {
        let legacy = root.join("OnlineFix").join("gconfig.ini");
        // Preserve pre-registry Nightreign installations. A new workspace starts
        // on the first game, while saved selections and ordering take precedence.
        let initial = if root.join("me3p").join("config.toml").is_file() {
            "nightreign"
        } else {
            GAMES[0].id
        };
        let mut reg = json!({"version":1,"activeGameId":initial,"installations":{}});
        for game in GAMES {
            reg["installations"][game.id] = json!({"executablePath":null})
        }
        if exists(&legacy)? {
            let legacy = text(&legacy)?;
            let s = legacy.trim().trim_matches('"');
            if !s.is_empty() {
                reg["activeGameId"] = json!("nightreign");
                reg["installations"]["nightreign"]["executablePath"] = json!(s)
            }
        }
        reg
    };
    validate(&mut reg)?;
    Ok(reg)
}
pub fn update(root: &Path, op: &str, arg: &Value, extra: &Value) -> Result<Value> {
    let mut reg = registry(root)?;
    let mut writes = vec![];
    let mut visible_games = reg["visibleGames"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| game_ids(&reg).iter().map(|x| json!(x)).collect());
    match op {
        "select" => {
            ensure!(visible_games.contains(arg), "Game is hidden / 游戏不可见");
            reg["activeGameId"] = arg.clone()
        }
        "arrange" => {
            visible(&reg, arg)?;
            reg["visibleGames"] = arg.clone()
        }
        "add" => {
            let id = format!("custom-{}", Uuid::new_v4());
            let item = custom_entry(&id, arg)?;
            // Keep old mismatches readable so the catalog can offer an explicit repair.
            ensure!(
                nmodm_engines::supports_cli_id(strval(&item["baseGame"])?, strval(&item["cliId"])?),
                "ME3 game ID does not match the base game / ME3 游戏标识与基础游戏不匹配"
            );
            let mut games = reg["customGames"].as_array().cloned().unwrap_or_default();
            games.push(item);
            reg["customGames"] = json!(games);
            reg["installations"][&id] = json!({"executablePath":null});
            visible_games.push(json!(id));
            reg["visibleGames"] = json!(visible_games);
        }
        "repair-cli" => {
            let entry = reg["customGames"]
                .as_array_mut()
                .and_then(|games| games.iter_mut().find(|item| item["id"] == *arg))
                .context("Custom game not found / 未找到自定义游戏")?;
            entry["cliId"] = json!(builtin(strval(&entry["baseGame"])?)?.id);
        }
        "remove" => {
            let id = strval(arg)?;
            ensure!(
                arg != &reg["activeGameId"] && game_ids(&reg).iter().any(|k| k == id),
                "Switch games first / 请先切换游戏"
            );
            visible_games.retain(|v| v != arg);
            reg["visibleGames"] = json!(visible_games);
            if id.starts_with("custom-") {
                reg["customGames"]
                    .as_array_mut()
                    .context("Missing custom game")?
                    .retain(|v| v["id"] != *arg);
                reg["installations"]
                    .as_object_mut()
                    .context("Missing game registry")?
                    .remove(id);
            }
        }
        "restore" => reg["visibleGames"] = json!(game_ids(&reg)),
        "save-path" | "use-executable" => {
            let id = strval(arg)?;
            let game = Game::new(root, &reg, id)?;
            let p = if extra.is_null() {
                None
            } else {
                let path = PathBuf::from(strval(extra)?.trim());
                safe(&path)?;
                ensure!(game.is_exe(&path), "Select / 请选择 {}", game.exe);
                Some(path)
            };
            reg["installations"][id]["executablePath"] = json!(p);
            if op == "use-executable" {
                ensure!(
                    !game.night() && p.is_some() && reg["activeGameId"] == id,
                    "Invalid game selection"
                );
                // Publishing either file on its own would show the picked
                // executable while the launcher still used Steam discovery.
                writes.push(change(game.ws.join("launch-mode.json"), &json!("custom"))?);
            }
            if id == "nightreign" {
                let line = p
                    .map(|path| format!("\"{}\"\n", path.display()))
                    .unwrap_or_default();
                writes.push(content(root.join("OnlineFix").join("gconfig.ini"), line));
            }
        }
        _ => bail!("Invalid catalog operation"),
    }
    validate(&mut reg)?;
    writes.push(change(root.join("games.json"), &reg)?);
    commit(root, writes)?;
    Ok(reg)
}
#[derive(Clone, Debug)]
pub struct Game {
    pub root: PathBuf,
    pub id: String,
    pub base: &'static Builtin,
    pub name: String,
    pub exe: String,
    pub cli: String,
    pub nexus: String,
    pub game_path: Option<PathBuf>,
    pub ws: PathBuf,
    pub default_mods: PathBuf,
    pub default_profile: PathBuf,
}
#[derive(Clone, Debug)]
pub struct Profile {
    pub game: Game,
    pub id: String,
    pub path: PathBuf,
    pub mods: PathBuf,
    pub name: String,
    /// In-memory launch-only preset. Never considered an editable profile.
    pub launch_source: Option<String>,
}
impl std::ops::Deref for Profile {
    type Target = Game;
    fn deref(&self) -> &Game {
        &self.game
    }
}
impl Game {
    pub fn new(root: &Path, reg: &Value, id: &str) -> Result<Self> {
        let item = reg["customGames"]
            .as_array()
            .and_then(|a| a.iter().find(|g| g["id"] == id))
            .unwrap_or(&Value::Null);
        let base = builtin(item["baseGame"].as_str().unwrap_or(id))?;
        let ws = root.join("Games").join(id);
        let night = id == "nightreign";
        let default_mods = if night {
            root.join("Mods")
        } else {
            ws.join(item["modsDir"].as_str().unwrap_or("Mods"))
        };
        let default_profile = if night {
            root.join("me3p").join("config.toml")
        } else {
            ws.join(item["profileFile"].as_str().unwrap_or("default.me3"))
        };
        safe(&ws)?;
        Ok(Self {
            root: root.into(),
            id: id.into(),
            base,
            ws,
            default_mods,
            default_profile,
            name: item["name"].as_str().unwrap_or(base.name).into(),
            exe: item["executable"].as_str().unwrap_or(base.exe).into(),
            cli: item["cliId"].as_str().unwrap_or(base.id).into(),
            nexus: item["nexus"].as_str().unwrap_or(base.nexus).into(),
            game_path: reg["installations"][id]["executablePath"]
                .as_str()
                .map(PathBuf::from),
        })
    }
    pub fn is_exe(&self, path: &Path) -> bool {
        path.file_name()
            .and_then(|x| x.to_str())
            .is_some_and(|x| x.eq_ignore_ascii_case(&self.exe))
            && safe(path).is_ok()
            && path.is_file()
    }
    pub fn night(&self) -> bool {
        self.id == "nightreign"
    }
    pub fn mode(&self) -> Result<String> {
        if self.night() {
            return Ok("custom".into());
        }
        let m = read_or(&self.ws.join("launch-mode.json"), json!("steam"))?;
        ensure!(m == "steam" || m == "custom", "Invalid launch mode");
        Ok(strval(&m)?.to_string())
    }
    pub fn index_file(&self) -> PathBuf {
        self.ws.join("profiles").join("index.json")
    }
    pub fn index(&self) -> Result<Value> {
        self.decode_index(read_or(&self.index_file(), self.empty_index())?)
    }
    fn empty_index(&self) -> Value {
        json!({"version":1,"gameId":self.id,"activeId":"default","profiles":[]})
    }
    pub(crate) fn checked_index(&self) -> Result<(Value, Option<String>)> {
        let file = self.index_file();
        if !exists(&file)? {
            return Ok((self.empty_index(), None));
        }
        let original = bytes(&file, MAX_TEXT)?;
        let raw = std::str::from_utf8(&original)?.trim_start_matches('\u{feff}');
        let index = serde_json::from_str(raw)
            .context("Invalid profile index, original retained / 方案索引损坏，已保留原文件")?;
        Ok((self.decode_index(index)?, Some(digest(original))))
    }
    fn decode_index(&self, index: Value) -> Result<Value> {
        ensure!(
            index["gameId"] == self.id && index["version"] == 1,
            "Wrong profile index / 方案索引错误"
        );
        let mut ids = HashSet::from(["default"]);
        for entry in fields(&index, "profiles")? {
            ensure!(
                ids.insert(uid(strval(&entry["id"])?)?),
                "Duplicate profile ID"
            );
            display(strval(&entry["name"])?, 80)?;
            if let Some(path) = entry.get("modsPath") {
                let path = Path::new(strval(path)?);
                ensure!(path.parent().is_some(), "Unsafe Mods root");
                // Keep every binding verbatim, including an inactive profile
                // on a disconnected drive. Access is checked at the point of use.
                absolute_syntax(path)?;
            }
        }
        ensure!(
            ids.contains(strval(&index["activeId"])?),
            "Invalid active Profile"
        );
        Ok(index)
    }
    pub fn profile(&self, id: &str) -> Result<Profile> {
        if id == "default" {
            return Ok(Profile {
                game: self.clone(),
                id: id.into(),
                path: self.default_profile.clone(),
                mods: self.default_mods.clone(),
                name: String::new(),
                launch_source: None,
            });
        }
        let idx = self.index()?;
        let entry = fields(&idx, "profiles")?
            .iter()
            .find(|p| p["id"] == id)
            .context("Unknown profile / 找不到配置方案")?;
        let mods = entry["modsPath"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.default_mods.clone());
        Ok(Profile {
            game: self.clone(),
            id: id.into(),
            path: self.ws.join("profiles").join(format!("{id}.me3")),
            mods,
            name: strval(&entry["name"])?.into(),
            launch_source: None,
        })
    }
    pub fn active(&self) -> Result<Profile> {
        self.profile(strval(&self.index()?["activeId"])?)
    }
}
impl Profile {
    pub fn managed(&self) -> bool {
        self.id != "default"
    }
    pub fn state_file(&self) -> PathBuf {
        if self.night() {
            self.root.join("me3p").join("mods-state.json")
        } else {
            self.ws.join("mods-state.json")
        }
    }
    pub fn registry_file(&self) -> PathBuf {
        self.mods.join("external_mods.json")
    }
    pub fn workspace(&self) -> Result<Value> {
        Ok(
            json!({"executableReady":self.game_path.as_ref().is_some_and(|p|self.is_exe(p)),"modsPath":self.mods,"profilePath":self.path,"profileName":self.name,"profileId":self.id,"managedProfile":self.managed(),"launchMode":self.mode()?}),
        )
    }
}
