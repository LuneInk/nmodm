//! Read the original Mods tree and mod-backups/<uuid>/<name> directly. A version
//! installed by an older manager needs no re-import, database or mutable pointer.
use crate::{
    archive::{asset, dll, ASSET_DIRS},
    config,
    paths::*,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

const VERSION: &str = ".nmodm-version.json";
const NEXUS: &str = ".nmodm-nexus.json";
const MAX_TREE: usize = MAX_FILES * 2 + 16;
const MAX_MODS: usize = 10_000;
const MAX_SCAN: usize = 1_000_000;

#[derive(Default, Debug)]
pub(crate) struct Facts {
    pub signature: String,
    directories: usize,
    has_nexus: bool,
    has_version: bool,
    pub dlls: BTreeSet<String>,
    pub packages: BTreeSet<String>,
    pub assets: bool,
    pub files: Vec<(String, u64)>,
}
/// Matches inventory discovery: directories under asset folders are game
/// data, not independently loadable packages.
pub(crate) fn package_root(dir: &str) -> bool {
    !dir.split('/').any(|segment| {
        let n = segment.to_ascii_lowercase();
        n.starts_with('.')
            || matches!(n.as_str(), "__macosx" | "__pycache__")
            || ASSET_DIRS.contains(&n.as_str())
    })
}

pub(crate) fn is_package_regulation(path: &str) -> bool {
    let (dir, file) = path.rsplit_once('/').unwrap_or(("", path));
    file.eq_ignore_ascii_case("regulation.bin") && package_root(dir)
}

impl Facts {
    /// Validate a prospective deployment only. Older transactions must stay
    /// recoverable even when the old tree would not be accepted today.
    pub fn deployable(self) -> Result<Self> {
        let packages = self.packages.iter().filter(|dir| package_root(dir)).count();
        ensure!(
            self.directories <= MAX_MOD_DIRS && self.dlls.len() + packages <= MAX_MOD_ROWS,
            "Too many entries for the Mod workspace / 目录或可加载条目过多，无法在 Mod 管理中显示"
        );
        self.recognized()
    }

    pub fn kind(&self) -> &'static str {
        match (self.assets, self.dlls.is_empty()) {
            (true, true) => "folder",
            (true, false) => "mixed",
            (false, false) => "dll",
            _ => "unknown",
        }
    }
    pub fn recognized(self) -> Result<Self> {
        ensure!(
            self.kind() != "unknown",
            "Unrecognized folder, refused to replace / 无法识别该目录，已阻止替换"
        );
        Ok(self)
    }
}

pub(crate) fn scan(dir: &Path) -> Result<Facts> {
    let mut budget = MAX_SCAN;
    scan_limited(dir, &mut budget)?
        .with_context(|| format!("Mod folders too deep / Mod 目录过深 · {}", dir.display()))
}
fn scan_limited(dir: &Path, total: &mut usize) -> Result<Option<Facts>> {
    ensure!(
        stat_local(dir)?.is_some_and(|m| m.is_dir()),
        "Mod folder unavailable / 找不到 Mod 目录"
    );
    let mut todo = vec![(dir.to_owned(), String::new(), 0)];
    let mut digest = Sha256::new();
    let mut count = 0;
    let mut facts = Facts::default();
    while let Some((path, prefix, depth)) = todo.pop() {
        if depth > MAX_MOD_DEPTH {
            return Ok(None);
        }
        facts.directories += 1;
        let mut children = Vec::new();
        for entry in fs::read_dir(&path)? {
            ensure!(
                count < MAX_TREE && *total > 0,
                "Mod inventory limit exceeded / Mod 目录条目过多"
            );
            count += 1;
            *total -= 1;
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("Invalid file name"))?;
            let m = entry.metadata()?;
            ensure!(
                !is_link(&m) && (m.is_file() || m.is_dir()),
                "Linked files cannot be switched / 含链接文件的版本不可切换"
            );
            children.push((name, m));
        }
        children.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, meta) in children {
            leaf(&name)?;
            let rel = format!("{prefix}{name}");
            digest.update(rel.as_bytes());
            digest.update([0, u8::from(meta.is_dir())]);
            // NTFS directory-entry timestamps may lag the final child write
            // until its first enumeration. Child paths already identify tree changes.
            if meta.is_file() {
                digest.update(meta.len().to_le_bytes());
                digest.update(nanos(&meta).to_le_bytes());
                // Enumerating the root already tells us which optional metadata
                // files exist. Avoid walking all ancestors again for absent files.
                if depth == 0 {
                    facts.has_nexus |= name.eq_ignore_ascii_case(NEXUS);
                    facts.has_version |= name.eq_ignore_ascii_case(VERSION);
                }
            }
            if name.starts_with('.') || name == "__MACOSX" {
                continue;
            }
            if meta.is_dir() {
                if ASSET_DIRS.contains(&name.to_ascii_lowercase().as_str()) {
                    facts.assets = true;
                    facts
                        .packages
                        .insert(prefix.trim_end_matches('/').to_owned());
                }
                todo.push((path.join(&name), format!("{rel}/"), depth + 1));
            } else {
                if asset(&name) {
                    facts.assets = true;
                    facts
                        .packages
                        .insert(prefix.trim_end_matches('/').to_owned());
                }
                if dll(&name) {
                    facts.dlls.insert(rel.clone());
                }
                if !name.to_ascii_lowercase().ends_with(".nmodm.bak") {
                    facts.files.push((rel, meta.len()));
                }
            }
        }
    }
    facts.signature = format!("{:x}", digest.finalize());
    Ok(Some(facts))
}
pub(crate) fn files(layout: &Layout, name: &str) -> Result<Value> {
    let mut facts = scan(&layout.edit_path(mod_name(name)?, true)?)?;
    facts.files.sort_unstable();
    let truncated = facts.files.len() > 5000;
    let rows:Vec<_>=facts.files.into_iter().take(5000).map(|(name,size)|
        json!({"name":name,"size":size,"config":config::editable(&name)&&size<=MAX_TEXT})).collect();
    Ok(json!({"files":rows,"truncated":truncated}))
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rule {
    pub name: String,
    pub variant: String,
    pub merge: bool,
}
pub(crate) type Rules = BTreeMap<String, Rule>;
pub(crate) fn rules(layout: &Layout) -> Result<Rules> {
    Ok(rule_snapshot(layout)?.0)
}

/// Use the exact bytes that were parsed as the journal's expected original.
pub(crate) fn rule_snapshot(layout: &Layout) -> Result<(Rules, Option<String>)> {
    let p = layout.vault.join("rules.json");
    if stat_local(&p)?.is_none() {
        return Ok((Rules::new(), None));
    }
    let original = read_text(&p)?;
    let result: Rules = serde_json::from_str(&original)
        .context("Invalid install rules / 安装规则损坏，请保留原文件")?;
    ensure!(result.len() <= MAX_MODS, "Too many install rules");
    for (key, r) in &result {
        ensure!(
            *key == mod_name(&r.name)?.to_lowercase(),
            "Invalid install rule key"
        );
        if !r.variant.is_empty() {
            relative(&r.variant)?;
        }
    }
    Ok((result, Some(original)))
}
pub(crate) fn label(s: &str, limit: usize) -> Result<&str> {
    ensure!(
        s.encode_utf16().count() <= limit
            && !s
                .chars()
                .any(|c| c.is_control()
                    || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')),
        "Invalid version label / 版本名无效"
    );
    Ok(s.trim())
}
pub(crate) fn source_record(domain: &str, input: &Value) -> Result<Value> {
    ensure!(
        !domain.is_empty() && input["domain"].as_str() == Some(domain),
        "Nexus game mismatch / Nexus 游戏不匹配"
    );
    let id = input["id"].as_str().context("Invalid Nexus source")?;
    ensure!(
        (1..=9).contains(&id.len())
            && !id.starts_with('0')
            && id.bytes().all(|c| c.is_ascii_digit()),
        "Invalid Nexus ID"
    );
    let mut output = json!({"domain":domain,"id":id,"version":label(input["version"].as_str().unwrap_or(""),80)?});
    for key in ["filename", "latest"] {
        if let Some(value) = input[key].as_str() {
            output[key] = json!(label(value, if key == "latest" { 80 } else { 160 })?);
        }
    }
    for key in ["fileId", "checked"] {
        if let Some(n) = input[key].as_u64().filter(|n| *n <= 9_007_199_254_740_991) {
            output[key] = json!(n);
        }
    }
    if input["inferred"] == true {
        output["inferred"] = json!(true);
    }
    Ok(output)
}
pub(crate) fn nexus(path: &Path, domain: &str) -> Option<Value> {
    let input = serde_json::from_slice(&read_limited(&path.join(NEXUS), 8192).ok()?).ok()?;
    source_record(domain, &input).ok()
}
pub(crate) fn infer(domain: &str, filename: &str) -> Option<Value> {
    let (stem, extension) = filename.rsplit_once('.')?;
    if !matches!(
        extension.to_ascii_lowercase().as_str(),
        "zip" | "7z" | "rar"
    ) {
        return None;
    }
    let stem = stem
        .rsplit_once(" (")
        .filter(|(_, suffix)| {
            suffix
                .strip_suffix(')')
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
        })
        .map_or(stem, |(prefix, _)| prefix);
    let (part, last) = stem.rsplit_once('-')?;
    if last.len() != 10 || !last.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    for (index, _) in part.match_indices('-') {
        if index == 0 {
            continue;
        }
        let (id, ver) = part[index + 1..].split_once('-')?;
        if id.is_empty()
            || id.len() > 9
            || !id.bytes().all(|c| c.is_ascii_digit())
            || !ver.starts_with(|c: char| c.is_ascii_digit())
            || !ver
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
        {
            continue;
        }
        return source_record(domain,&json!({"domain":domain,"id":id,"version":ver.replace('-', "."),"filename":filename,"inferred":true})).ok();
    }
    None
}
pub(crate) fn annotate(
    folder: &Path,
    origin: &str,
    variant: &str,
    version: &str,
    linked: Option<&Value>,
) -> Result<()> {
    let record = json!({"schema":1,"origin":origin,"variant":variant,"version":label(version,80)?});
    atomic_write(&folder.join(VERSION), &serde_json::to_vec(&record)?, true)?;
    if let Some(nexus) = linked {
        atomic_write(&folder.join(NEXUS), &serde_json::to_vec(nexus)?, true)?;
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct Version {
    pub name: String,
    pub kind: String,
    pub date: u64,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nexus: Option<Value>,
    pub stamp: String,
    #[serde(rename = "multipleRegulations")]
    pub multiple_regulations: bool,
}

#[derive(Serialize)]
pub(crate) struct SkippedVersion {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

fn version(
    folder: &Path,
    name: &str,
    id: Option<String>,
    date: u64,
    domain: &str,
    total: &mut usize,
    skipped: &mut Vec<SkippedVersion>,
) -> Result<Option<Version>> {
    let Some(facts) = scan_limited(folder, total)? else {
        // A manual change to a single backup must not hide other versions.
        // Keep its identity so rename cannot split a family across names.
        skipped.push(SkippedVersion {
            name: name.to_owned(),
            id,
        });
        return Ok(None);
    };
    if facts.kind() == "unknown" {
        return Ok(None);
    }
    let nexus = if facts.has_nexus {
        nexus(folder, domain)
    } else {
        None
    };
    let data = if facts.has_version {
        read_limited(&folder.join(VERSION), 8192)
            .ok()
            .and_then(|s| serde_json::from_slice::<Value>(&s).ok())
            .filter(|v| v["schema"] == 1)
    } else {
        None
    }
    .unwrap_or_default();
    let version = data["version"]
        .as_str()
        .and_then(|s| label(s, 80).ok())
        .filter(|s| !s.is_empty())
        .or_else(|| nexus.as_ref().and_then(|v| v["version"].as_str()))
        .unwrap_or_default()
        .to_owned();
    let origin = data["origin"]
        .as_str()
        .filter(|s| leaf(s).is_ok())
        .map(str::to_owned);
    let variant = data["variant"]
        .as_str()
        .filter(|s| !s.is_empty() && relative(s).is_ok())
        .map(str::to_owned);
    Ok(Some(Version {
        name: name.to_owned(),
        kind: facts.kind().into(),
        date,
        version,
        id,
        origin,
        variant,
        nexus,
        stamp: facts.signature,
        multiple_regulations: facts
            .files
            .iter()
            .filter(|(file, _)| is_package_regulation(file))
            .nth(1)
            .is_some(),
    }))
}

#[derive(Serialize)]
pub(crate) struct Catalog {
    pub installed: Vec<Version>,
    pub backups: Vec<Version>,
    pub rules: Vec<Rule>,
    pub revision: String,
    pub recovered: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<SkippedVersion>,
}
/// Only names are needed when finding a safe suggestion. Do not scan the
/// contents of every unrelated Mod or backup for that purpose.
pub(crate) fn backup_names(layout: &Layout) -> Result<BTreeSet<String>> {
    let mut names = BTreeSet::new();
    if stat_local(&layout.backup)?.is_some() {
        for id in entries(&layout.backup, MAX_MODS)? {
            if !uuid(&id) {
                continue;
            }
            let folder = layout.backup_dir(&id)?;
            if stat_child(&folder)?.is_some_and(|m| m.is_dir()) {
                for name in entries(&folder, MAX_MODS)? {
                    names.insert(name.to_lowercase());
                    ensure!(
                        names.len() <= MAX_MODS,
                        "Too many backup names / 备份名称过多"
                    );
                }
            }
        }
    }
    Ok(names)
}
pub(crate) fn catalog(layout: &Layout, recovered: Vec<String>) -> Result<Catalog> {
    let (mut installed, mut backups) = (Vec::new(), Vec::new());
    let mut skipped = Vec::new();
    let mut total = MAX_SCAN;
    if stat_local(&layout.mods)?.is_some() {
        for name in entries(&layout.mods, MAX_MODS)? {
            if mod_name(&name).is_err() {
                continue;
            }
            let path = layout.mods.join(&name);
            let meta = fs::symlink_metadata(&path)?;
            if !meta.is_dir() || is_link(&meta) {
                continue;
            }
            if let Some(v) = version(
                &path,
                &name,
                None,
                modified(&meta),
                &layout.domain,
                &mut total,
                &mut skipped,
            )? {
                installed.push(v);
            }
        }
    }
    if stat_local(&layout.backup)?.is_some() {
        for id in entries(&layout.backup, MAX_MODS)? {
            if !uuid(&id) {
                continue;
            }
            let parent = layout.backup_dir(&id)?;
            let Some(meta) = stat_child(&parent)? else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            let names = entries(&parent, MAX_MODS)?;
            if names.len() != 1 || mod_name(&names[0]).is_err() {
                continue;
            }
            let path = parent.join(&names[0]);
            if !stat_child(&path)?.is_some_and(|m| m.is_dir()) {
                continue;
            }
            if let Some(v) = version(
                &path,
                &names[0],
                Some(id),
                modified(&meta),
                &layout.domain,
                &mut total,
                &mut skipped,
            )? {
                backups.push(v);
            }
        }
    }
    backups.sort_by_key(|v| std::cmp::Reverse(v.date));
    let rules: Vec<_> = rules(layout)?.into_values().collect();
    let revision = hash(serde_json::to_vec(&(
        &layout.game,
        &layout.mods,
        &installed,
        &backups,
        &rules,
        &skipped,
    ))?);
    Ok(Catalog {
        installed,
        backups,
        rules,
        revision,
        recovered,
        skipped,
    })
}
