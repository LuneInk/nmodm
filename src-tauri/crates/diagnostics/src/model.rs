use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub type Result<T> = std::result::Result<T, String>;
pub const MAX_ITEMS: usize = 4096;
const MAX_EDGES: usize = 32_768;
const GAMES: [&str; 5] = ["elden-ring", "nightreign", "sekiro", "ds3", "armoredcore6"];
pub const INVALID: &str = "Invalid diagnostic input / 诊断数据无效";
pub const PACK_LIMIT: &str =
    "This external pack manages its own load list. / 外部整合包自管加载清单，无法核对或二分排障";
pub const STALE: &str =
    "The saved plan changed. Restart diagnosis. / 已保存的方案或文件发生变化，请重新排障";

pub fn hash(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}

pub fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn valid_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(idx, c)| match idx {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_hexdigit() && !c.is_ascii_uppercase(),
        })
}

pub fn valid_profile(s: &str) -> bool {
    s == "default" || valid_uuid(s)
}
pub fn leaf(s: &str) -> &str {
    s.rsplit(['\\', '/']).next().unwrap_or(s)
}

pub fn label(s: &str) -> String {
    let s = leaf(s);
    let mut short: String = s
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(80)
        .collect();
    if short.is_empty() {
        short.push('?')
    }
    if s.chars().count() > 80 {
        short.push('…');
    }
    short
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub game_id: String,
    pub profile_id: String,
    pub base_game: Option<String>,
    pub mods_path: PathBuf,
    pub engine: String,
    pub engine_ready: bool,
    pub engine_version: Option<String>,
    pub engine_digest: Option<String>,
    pub game_version: Option<String>,
    pub launch_mode: String,
    pub executable_path: Option<PathBuf>,
    pub profile_path: Option<PathBuf>,
    pub save_path: Option<PathBuf>,
    pub savefile: Option<String>,
    pub pack_path: Option<PathBuf>,
    pub pack_resolved: Option<bool>,
    pub order_resolved: Option<bool>,
    pub start_online: Option<bool>,
    pub mem_patch: Option<bool>,
    pub launch_digest: Option<String>,
    #[serde(default)]
    pub packages: Vec<Item>,
    #[serde(default)]
    pub natives: Vec<Item>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Dependency {
    pub id: String,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: Option<String>,
    pub source: Option<String>,
    pub path: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub is_external: bool,
    pub optional: Option<bool>,
    pub load_early: Option<bool>,
    pub initializer: Option<String>,
    pub initializer_delay_ms: Option<u64>,
    pub finalizer: Option<String>,
    pub required_game_version: Option<String>,
    pub data_ready: Option<bool>,
    pub zip_root: Option<String>,
    pub load_after: Option<Vec<Dependency>>,
    pub load_before: Option<Vec<Dependency>>,
}

impl Item {
    pub fn location(&self, native: bool) -> &str {
        if native {
            self.path.as_deref()
        } else {
            self.source.as_deref()
        }
        .unwrap_or("")
    }
    pub fn name(&self, native: bool) -> &str {
        if native {
            leaf(self.location(true))
        } else {
            self.id.as_deref().unwrap_or("")
        }
    }
    pub fn optional_dll(&self, native: bool) -> bool {
        native && self.optional == Some(true)
    }
    pub fn dependencies(&self) -> impl Iterator<Item = (&Dependency, bool)> {
        self.load_after
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|d| (d, true))
            .chain(
                self.load_before
                    .as_deref()
                    .unwrap_or_default()
                    .iter()
                    .map(|d| (d, false)),
            )
    }
}

impl Context {
    pub fn parse(value: &Value) -> Result<Self> {
        if ["packages", "natives"]
            .iter()
            .any(|key| value[*key].as_array().is_some_and(|v| v.len() > MAX_ITEMS))
        {
            return Err(INVALID.into());
        }
        let ctx: Self = serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
        let built_in = GAMES.contains(&ctx.game_id.as_str());
        let custom = ctx.game_id.strip_prefix("custom-").is_some_and(valid_uuid);
        if (!built_in && !custom)
            || !GAMES.contains(&ctx.base())
            || (built_in && ctx.game_id != ctx.base())
            || !(ctx.profile_id == "default" || valid_uuid(&ctx.profile_id))
            || !matches!(ctx.launch_mode.as_str(), "steam" | "custom")
            || !matches!(ctx.engine.as_str(), "me3" | "yafsml")
            || ctx
                .engine_digest
                .as_deref()
                .is_some_and(|s| !valid_digest(s))
            || ctx
                .launch_digest
                .as_deref()
                .is_some_and(|s| !valid_digest(s))
            || ctx.packages.len() + ctx.natives.len() > MAX_ITEMS
        {
            return Err(INVALID.into());
        }
        let mut edges = 0usize;
        for (native, items) in ctx.sections() {
            for item in items {
                let valid = |s: &str| {
                    !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
                };
                if !valid(item.location(native)) || !valid(item.name(native)) {
                    return Err(INVALID.into());
                }
                for (dep, _) in item.dependencies() {
                    edges += 1;
                    if edges > MAX_EDGES || !valid(&dep.id) {
                        return Err(INVALID.into());
                    }
                }
            }
        }
        Ok(ctx)
    }
    pub fn base(&self) -> &str {
        self.base_game.as_deref().unwrap_or(&self.game_id)
    }
    pub fn sections(&self) -> [(bool, &[Item]); 2] {
        [(false, &self.packages), (true, &self.natives)]
    }
    pub fn external_pack(&self) -> bool {
        self.pack_path
            .as_ref()
            .is_some_and(|p| !p.as_os_str().is_empty())
    }
    pub fn opaque_pack(&self) -> bool {
        self.external_pack() && self.pack_resolved != Some(true)
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub severity: &'static str,
    pub code: &'static str,
    pub target: &'static str,
    pub zh: String,
    pub en: String,
}

#[derive(Default)]
pub struct Issues {
    pub list: Vec<Issue>,
    pub errors: usize,
    pub warnings: usize,
}
impl Issues {
    pub fn add(
        &mut self,
        severity: &'static str,
        code: &'static str,
        target: &'static str,
        zh: impl Into<String>,
        en: impl Into<String>,
    ) {
        if severity == "error" {
            self.errors += 1;
        }
        if severity == "warning" {
            self.warnings += 1;
        }
        // Limit serialized output even for adversarial graphs. Keep the first errors.
        if self.list.len() >= 128 {
            if severity != "error" {
                return;
            }
            if let Some(pos) = self.list.iter().rposition(|i| i.severity != "error") {
                self.list.remove(pos);
            } else {
                return;
            }
        }
        self.list.push(Issue {
            severity,
            code,
            target,
            zh: zh.into(),
            en: en.into(),
        })
    }
    pub fn error(
        &mut self,
        code: &'static str,
        target: &'static str,
        zh: impl Into<String>,
        en: impl Into<String>,
    ) {
        self.add("error", code, target, zh, en)
    }
    pub fn warn(
        &mut self,
        code: &'static str,
        target: &'static str,
        zh: impl Into<String>,
        en: impl Into<String>,
    ) {
        self.add("warning", code, target, zh, en)
    }
    pub fn require_valid(&self) -> Result<()> {
        if let Some(issue) = self.list.iter().find(|issue| issue.severity == "error") {
            return Err(format!("{} / {}", issue.en, issue.zh));
        }
        Ok(())
    }
}
