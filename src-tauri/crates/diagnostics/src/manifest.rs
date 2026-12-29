//! Only hashes, fixed enum strings and bounded counts cross the sharing boundary.
//! Never accept peer paths, use a peer-supplied digest as a local cache key,
//! or trust a peer's statement that the two installations are compatible.
use crate::{
    files::{self, CHANGED, MAX_BYTES, MAX_ENTRIES, MAX_FILE, TOO_LARGE, UNREADABLE},
    graph::{Node, Plan},
    model::{hash, valid_digest, Context, Result, MAX_ITEMS, PACK_LIMIT},
    zip_assets,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

const INVALID_PEER: &str =
    "Unsupported, damaged or incomplete manifest / 清单版本不支持、损坏或内容不完整";
// Multiplayer manifest versions are independent of the .me3 profile format.
const LEGACY: &str = "nmodm-session-v1";
const SCHEMA: &str = "nmodm-session-v2";
const MAX_PEER: usize = 2 * 1024 * 1024;
const MAX_NAME_BYTES: usize = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    kind: String,
    id: String,
    sha256: String,
    settings: String,
    bytes: u64,
    files: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema: String,
    game: String,
    engine: String,
    engine_version: Option<String>,
    game_version: Option<String>,
    flags: String,
    entries: Vec<Entry>,
    checksum: String,
}
impl Manifest {
    fn digest(&self) -> Result<String> {
        serde_json::to_vec(&(
            &self.schema,
            &self.game,
            &self.engine,
            &self.engine_version,
            &self.game_version,
            &self.flags,
            &self.entries,
        ))
        .map(hash)
        .map_err(|_| INVALID_PEER.into())
    }
    fn from_peer(payload: &Value) -> Result<Self> {
        let raw = payload.as_str().ok_or(INVALID_PEER)?;
        if raw.len() > MAX_PEER {
            return Err("Manifest exceeds 2 MiB / 清单超过 2 MiB".into());
        }
        let m: Self =
            serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| INVALID_PEER)?;
        let mut ids = HashSet::new();
        let mut bytes = 0u64;
        let mut files = 0usize;
        let mut native_seen = false;
        if !matches!(m.schema.as_str(), LEGACY | SCHEMA)
            || !matches!(
                m.game.as_str(),
                "nightreign" | "elden-ring" | "sekiro" | "ds3" | "armoredcore6"
            )
            || !matches!(m.engine.as_str(), "me3" | "yafsml")
            || m.entries.len() > MAX_ITEMS
            || !valid_digest(&m.flags)
            || m.engine_version.as_ref().is_some_and(|s| !valid_digest(s))
            || m.game_version.as_ref().is_some_and(|s| !valid_digest(s))
            || !valid_digest(&m.checksum)
        {
            return Err(INVALID_PEER.into());
        }
        for e in &m.entries {
            let native = e.kind == "native";
            if !matches!(e.kind.as_str(), "package" | "native" | "zip")
                || (native_seen && !native)
                || !ids.insert(&e.id)
                || !valid_digest(&e.sha256)
                || !valid_digest(&e.settings)
                || !valid_digest(&e.id)
                || (e.kind != "package" && e.files != 1)
                || e.bytes > MAX_BYTES - bytes
                || e.files > MAX_ENTRIES - files
                || (e.files == 0 && e.bytes != 0)
                || (e.kind != "package" && e.bytes > MAX_FILE)
            {
                return Err(INVALID_PEER.into());
            }
            files += e.files;
            bytes += e.bytes;
            native_seen |= native;
        }
        if m.digest()? != m.checksum {
            return Err(INVALID_PEER.into());
        }
        Ok(m)
    }
}

struct Scanner {
    visited: usize,
    name_bytes: usize,
    files: usize,
    bytes: u64,
    buffer: Vec<u8>,
}
impl Scanner {
    fn new() -> Self {
        Self {
            visited: 0,
            name_bytes: 0,
            files: 0,
            bytes: 0,
            buffer: vec![0u8; 256 * 1024],
        }
    }
    fn file(&mut self, path: &Path) -> Result<String> {
        if self.files >= MAX_ENTRIES {
            return Err(TOO_LARGE.into());
        }
        let (size, digest) = files::digest_file(path, MAX_BYTES - self.bytes, &mut self.buffer)?;
        self.bytes += size;
        self.files += 1;
        Ok(digest)
    }
    fn directory(&mut self, path: &Path, depth: usize) -> Result<String> {
        if depth > 48 {
            return Err(TOO_LARGE.into());
        }
        let stamp = files::inspect(path)?
            .filter(fs::Metadata::is_dir)
            .ok_or(CHANGED)?;
        let mut names = Vec::new();
        for item in fs::read_dir(path).map_err(|_| UNREADABLE)? {
            self.visited += 1;
            if self.visited > MAX_ENTRIES {
                return Err(TOO_LARGE.into());
            }
            let name = item
                .map_err(|_| UNREADABLE)?
                .file_name()
                .into_string()
                .map_err(|_| UNREADABLE)?;
            if !files::valid_part(&name) {
                return Err(UNREADABLE.into());
            }
            self.name_bytes += name.len();
            if self.name_bytes > MAX_NAME_BYTES {
                return Err(TOO_LARGE.into());
            }
            names.push((name.to_lowercase(), name));
        }
        names.sort_unstable();
        if names.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return Err("Duplicate case-insensitive path / 存在仅大小写不同的重名文件".into());
        }
        let mut digest = Sha256::new();
        digest.update(b"Nmodm directory v1\0");
        for (key, name) in names {
            let child = path.join(name);
            let meta = fs::symlink_metadata(&child).map_err(|_| CHANGED)?;
            files::reject_link(&meta)?;
            digest.update((key.len() as u64).to_le_bytes());
            digest.update(key.as_bytes());
            if meta.is_dir() {
                digest.update(b"d");
                digest.update(self.directory(&child, depth + 1)?.as_bytes());
            } else {
                digest.update(b"f");
                digest.update(self.file(&child)?.as_bytes());
            }
        }
        let final_stamp = files::inspect(path)?.ok_or(CHANGED)?;
        if !files::same_stamp(&stamp, &final_stamp) {
            return Err(CHANGED.into());
        }
        Ok(format!("{:x}", digest.finalize()))
    }
    fn entry(&mut self, node: &Node<'_>, seen: &mut HashMap<String, usize>) -> Result<Entry> {
        let path = node.path.as_deref().ok_or(CHANGED)?;
        let item = node.item;
        let root = item
            .zip_root
            .as_deref()
            .map(zip_assets::normalized_root)
            .transpose()?;
        let kind = if root.is_some() { "zip" } else { node.kind() };
        // ME3 may derive an ID from an absolute path. Exclude all parent names,
        // even from identity digests, so relocating a package changes nothing.
        let identity = hash(format!(
            "{kind}\0{}",
            crate::model::leaf(node.id()).to_lowercase()
        ));
        let n = seen.entry(identity.clone()).or_default();
        let id = hash(format!("{identity}\0{n}"));
        *n += 1;
        let settings = hash(
            serde_json::to_vec(&(
                item.optional.unwrap_or(false),
                item.load_early.unwrap_or(false),
                item.data_ready.unwrap_or(false),
                &item.initializer,
                item.initializer_delay_ms,
                &item.finalizer,
                &root,
            ))
            .map_err(|_| UNREADABLE)?,
        );
        let files = self.files;
        let bytes = self.bytes;
        let sha256 = if node.native {
            self.file(path)?
        } else if let Some(zip_root) = &item.zip_root {
            zip_assets::regulation(path, zip_root, files::MAX_REGULATION, &mut self.buffer)?;
            self.file(path)?
        } else {
            self.directory(path, 0)?
        };
        Ok(Entry {
            kind: kind.to_string(),
            id,
            sha256,
            settings,
            bytes: self.bytes - bytes,
            files: self.files - files,
        })
    }
}

fn build(ctx: &Context) -> Result<(Manifest, Vec<String>)> {
    if ctx.opaque_pack() {
        return Err(PACK_LIMIT.into());
    }
    let plan = Plan::build(ctx);
    plan.issues.require_valid()?;
    let mut scanner = Scanner::new();
    let mut seen = HashMap::new();
    let mut entries = Vec::new();
    let mut labels = Vec::new();
    for &idx in &plan.order {
        let node = &plan.nodes[idx];
        let entry = scanner
            .entry(node, &mut seen)
            .map_err(|msg| format!("{} · {msg}", node.title))?;
        labels.push(node.title.clone());
        entries.push(entry);
    }
    let version = |value: &Option<String>| {
        value
            .as_ref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(hash)
    };
    // The old flags digest did not cover converted pack or command options.
    // Never label a context lacking the engine's digest as a v2 manifest.
    let base = format!("online={:?};mem={:?}", ctx.start_online, ctx.mem_patch);
    let (schema, flags) = match &ctx.launch_digest {
        Some(value) => (SCHEMA, hash(format!("{base};launch={value}"))),
        None => (LEGACY, hash(base)),
    };
    let mut m = Manifest {
        schema: schema.into(),
        game: ctx.base().into(),
        engine: ctx.engine.clone(),
        engine_version: version(&ctx.engine_version),
        game_version: version(&ctx.game_version),
        flags,
        entries,
        checksum: String::new(),
    };
    m.checksum = m.digest()?;
    Ok((m, labels))
}

pub fn export(ctx: &Context) -> Result<Value> {
    let (manifest, _) = build(ctx)?;
    Ok(json!(manifest))
}

fn rank(m: &Manifest, index: usize) -> usize {
    if m.entries[index].kind == "native" {
        index - m.entries.partition_point(|e| e.kind != "native") + 1
    } else {
        index + 1
    }
}
pub fn compare(ctx: &Context, payload: &Value) -> Result<Value> {
    // Validate the untrusted peer string *before* performing any file operations.
    let peer = Manifest::from_peer(payload)?;
    let (here, labels) = build(ctx)?;
    let mut differences = Vec::new();
    let mut total = 0usize;
    let mut add = |value: Value| {
        total += 1;
        if differences.len() < 128 {
            differences.push(value)
        }
    };
    for (code, different) in [
        ("game", here.game != peer.game),
        ("engine", here.engine != peer.engine),
        ("engineVersion", here.engine_version != peer.engine_version),
        ("gameVersion", here.game_version != peer.game_version),
        // A missing v2 digest is unknown, not evidence that options differ.
        (
            "flags",
            here.schema == peer.schema && here.flags != peer.flags,
        ),
    ] {
        if different {
            add(json!({"code":code}))
        }
    }
    let remote: HashMap<_, _> = peer
        .entries
        .iter()
        .enumerate()
        .map(|(j, e)| (&e.id, j))
        .collect();
    let local: HashSet<_> = here.entries.iter().map(|e| &e.id).collect();
    let mut common_package = 0usize;
    let mut common_native = 0usize;
    let mut next = |e: &Entry| {
        if e.kind == "native" {
            common_native += 1;
            common_native
        } else {
            common_package += 1;
            common_package
        }
    };
    let common: HashMap<_, _> = peer
        .entries
        .iter()
        .filter(|e| local.contains(&e.id))
        .map(|e| (&e.id, next(e)))
        .collect();
    let mut position = [0usize; 2];
    for (i, entry) in here.entries.iter().enumerate() {
        let name = &labels[i];
        let Some(&j) = remote.get(&entry.id) else {
            add(
                json!({"code":"missingPeer","kind":entry.kind,"label":name,"localRank":rank(&here,i)}),
            );
            continue;
        };
        let other = &peer.entries[j];
        let pos = &mut position[usize::from(entry.kind == "native")];
        *pos += 1;
        for (code, different) in [
            (
                "content",
                entry.sha256 != other.sha256
                    || entry.bytes != other.bytes
                    || entry.files != other.files,
            ),
            (
                "settings",
                entry.kind != other.kind || entry.settings != other.settings,
            ),
            ("order", common.get(&entry.id) != Some(pos)),
        ] {
            if different {
                add(
                    json!({"code":code,"label":name,"kind":entry.kind,"localRank":rank(&here,i),"peerRank":rank(&peer,j)}),
                );
            }
        }
    }
    for (j, e) in peer.entries.iter().enumerate() {
        if !local.contains(&e.id) {
            add(
                json!({"code":"missingLocal","kind":e.kind,"label":format!("#{}",&e.id[..10]),"peerRank":rank(&peer,j)}),
            );
        }
    }
    Ok(
        json!({"same":here.checksum==peer.checksum,"total":total,"differences":differences,
        "localChecksum":here.checksum,"peerChecksum":peer.checksum,
        "optionsKnown":here.schema == SCHEMA && peer.schema == SCHEMA,
        "versionKnown":here.game_version.is_some() && peer.game_version.is_some() &&
            here.engine_version.is_some() && peer.engine_version.is_some()}),
    )
}
