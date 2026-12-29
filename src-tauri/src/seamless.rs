//! Nightreign SeamlessCoop updates. Only the host chooses the game, the service
//! and the installation root. An approval is single-use and never contains a
//! credential, a URL, or caller-supplied metadata.
use crate::{
    games::{self, Game, Profile},
    inventory, profiles,
    storage::{atomic, bytes, dir, exists, is_link, safe, same},
};
use anyhow::{Context, Result, bail, ensure};
use nmodm_vault::local;
use reqwest::{
    blocking::Client,
    header::{ACCEPT_ENCODING, AUTHORIZATION, HeaderValue},
    redirect::Policy,
};
use semver::Version;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const API: &str = "https://zx.xc86.pp.ua/";
const CHECK: &str = "misc:check-seamless-update";
const INSTALL: &str = "misc:download-seamless-update";
const MOD: &str = "SeamlessCoop";
const DLL: &str = "nrsc.dll";
const MIB: u64 = 1024 * 1024;
const MAX_ARCHIVE: u64 = 512 * MIB;
const MAX_OUTPUT: u64 = 512 * MIB;
const MAX_ENTRIES: usize = 20_000;
const MAX_METADATA: u64 = 64 * 1024;
const TTL: Duration = Duration::from_secs(10 * 60);
const WORK: Duration = Duration::from_secs(120);
const CHANGED: &str =
    "Update or target changed. Check again. / 更新信息、方案或文件已变更，请重新检查";
const APPROVAL: &str = "Check and confirm the update again / 请重新检查并确认更新";
const NETWORK: &str = "Seamless update request failed / 无缝更新服务请求失败";
const INVALID: &str = "Invalid Seamless release / 无缝更新版本信息无效";
const PACKAGE: &str = "Invalid Nightreign SeamlessCoop package / 夜君无缝更新包无效";
const LIMIT: &str = "Seamless update exceeds limits or timed out / 无缝更新超出资源限制或超时";
const LOCATION: &str = "Select a separate Nightreign Mods folder / 请使用独立的夜君 Mod 目录";

// The test transport uses in-memory readers. The production transport never
// forwards error bodies, HTTP diagnostics, or arbitrary API fields to the UI.
struct Reply {
    status: u16,
    length: Option<u64>,
    body: Box<dyn Read>,
}
type Transport<'a> = dyn Fn(Option<&str>) -> Result<Reply> + 'a;

type Credential = OnceLock<Option<HeaderValue>>;
static CREDENTIAL: Credential = OnceLock::new();

/// Called by the startup thread before it clears the inherited variable and
/// before any child process can see it. Never fall back to the environment.
pub fn capture_environment() {
    CREDENTIAL.get_or_init(|| authorization(std::env::var("NMODM_SEAMLESS_TOKEN").ok()));
}

fn authorization(value: Option<String>) -> Option<HeaderValue> {
    let raw = value?;
    let token = raw.trim();
    if token.is_empty()
        || raw.len() > 4096
        || raw.contains(['\r', '\n'])
        || !token.bytes().all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    let mut header = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
    header.set_sensitive(true);
    Some(header)
}

fn credential(cache: &Credential) -> Result<HeaderValue> {
    cache.get().and_then(Option::as_ref).cloned()
        .context("Set a valid NMODM_SEAMLESS_TOKEN and restart / 请配置有效的 NMODM_SEAMLESS_TOKEN 后重启应用")
}

fn endpoint(version: Option<&str>) -> Result<url::Url> {
    let mut url = url::Url::parse(API)?;
    let (key, value) = version.map_or(("action", "latest"), |v| ("version", v));
    url.query_pairs_mut().append_pair(key, value);
    Ok(url)
}

fn request(version: Option<&str>) -> Result<Reply> {
    let auth = credential(&CREDENTIAL)?;
    let client = Client::builder()
        .https_only(true)
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(if version.is_some() { 30 } else { 10 }))
        .build()
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    let response = client
        .get(endpoint(version)?)
        .header(ACCEPT_ENCODING, "identity")
        .header(AUTHORIZATION, auth)
        .send()
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    Ok(Reply {
        status: response.status().as_u16(),
        length: response.content_length(),
        body: Box::new(response),
    })
}

fn transfer(
    mut reply: Reply,
    mut output: impl Write,
    limit: u64,
    deadline: Instant,
) -> Result<String> {
    if matches!(reply.status, 401 | 403) {
        bail!("Seamless update permission denied / 无缝更新服务拒绝访问，请检查访问凭据");
    }
    ensure!(reply.status == 200, NETWORK);
    ensure!(reply.length.is_none_or(|n| (1..=limit).contains(&n)), LIMIT);
    let mut hash = Sha256::new();
    let mut count = 0u64;
    let mut buf = [0; 64 * 1024];
    loop {
        ensure!(Instant::now() < deadline, LIMIT);
        let n = reply
            .body
            .read(&mut buf)
            .map_err(|_| anyhow::anyhow!(NETWORK))?;
        if n == 0 {
            break;
        }
        count += n as u64;
        ensure!(
            count <= limit && reply.length.is_none_or(|len| count <= len),
            LIMIT
        );
        output.write_all(&buf[..n])?;
        hash.update(&buf[..n]);
    }
    ensure!(
        count > 0 && reply.length.is_none_or(|len| count == len),
        NETWORK
    );
    Ok(format!("{:x}", hash.finalize()))
}

#[derive(Deserialize, Eq, PartialEq)]
struct Release {
    version: String,
    sha256: Option<String>,
}

fn version(raw: &str) -> Result<Version> {
    ensure!((1..=64).contains(&raw.len()), INVALID);
    let text = raw.strip_prefix(['v', 'V']).unwrap_or(raw);
    let core = text.split(['-', '+']).next().context(INVALID)?;
    let suffix = &text[core.len()..];
    let pad = match core.matches('.').count() {
        0 => ".0.0",
        1 => ".0",
        _ => "",
    };
    Version::parse(&format!("{core}{pad}{suffix}")).map_err(|_| anyhow::anyhow!(INVALID))
}

fn latest(fetch: &Transport<'_>, deadline: Instant) -> Result<Release> {
    #[derive(Deserialize)]
    struct Envelope {
        success: bool,
        data: Release,
    }
    let mut body = Vec::new();
    transfer(fetch(None)?, &mut body, MAX_METADATA, deadline)?;
    let Envelope { success, mut data } =
        serde_json::from_slice(&body).map_err(|_| anyhow::anyhow!(INVALID))?;
    ensure!(success, INVALID);
    version(&data.version)?;
    if let Some(hash) = &mut data.sha256 {
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            INVALID
        );
        hash.make_ascii_lowercase();
    }
    Ok(data)
}

fn local_version(folder: &Path) -> Result<Option<String>> {
    #[derive(Deserialize)]
    struct Metadata {
        version: String,
    }
    let file = folder.join("version.json");
    if !exists(&file)? {
        return Ok(None);
    }
    let bytes = bytes(&file, MAX_METADATA)?;
    let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let value: Metadata = serde_json::from_slice(raw).map_err(|_| anyhow::anyhow!(INVALID))?;
    version(&value.version)?;
    Ok(Some(value.version))
}

fn read_locked(path: &Path) -> Result<File> {
    safe(path)?;
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.share_mode(1); // No replacement or editing during this read.
    }
    Ok(opts.open(path)?)
}

type Hash = sha2::digest::Output<Sha256>;

fn fingerprint(file: &mut File, size: u64, deadline: Instant) -> Result<Hash> {
    let mut hash = Sha256::new();
    let mut buf = [0; 64 * 1024];
    let mut left = size;
    while left > 0 {
        ensure!(Instant::now() < deadline, LIMIT);
        let n = left.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..n])?;
        hash.update(&buf[..n]);
        left -= n as u64;
    }
    ensure!(file.metadata()?.len() == size, CHANGED);
    Ok(hash.finalize())
}

#[derive(PartialEq, Eq)]
struct Target {
    root: PathBuf,
    created: SystemTime,
    external_created: Option<SystemTime>,
    installed_created: Option<SystemTime>,
    profile: String,
    revision: String,
    mods: PathBuf,
    game_path: Option<PathBuf>,
    version: Option<String>,
    files: BTreeMap<String, Hash>,
}

impl Target {
    fn capture(p: &Profile, deadline: Instant) -> Result<Self> {
        ensure!(p.night() && p.launch_source.is_none(), LOCATION);
        safe(&p.root)?;
        let reg = games::registry(&p.root)?;
        ensure!(reg["activeGameId"] == p.game.id, CHANGED);
        let active = Game::new(&p.root, &reg, &p.game.id)?.active()?;
        ensure!(
            active.id == p.id
                && active.path == p.path
                && active.mods == p.mods
                && active.ws == p.ws
                && active.default_mods == p.default_mods
                && active.game_path == p.game_path,
            CHANGED
        );
        safe(&p.mods)?;
        ensure!(!p.managed() || exists(&p.path)?, CHANGED);
        let external_created = if !same(&p.mods, &p.default_mods) {
            profiles::check_folder(p, &p.mods)?;
            Some(p.mods.metadata()?.created()?)
        } else {
            None
        };
        // Compare canonical paths too when the game drive is available.
        // This catches e.g. a DOS short-name alias in a profile binding.
        let resolved = if exists(&p.mods)? {
            ensure!(p.mods.is_dir(), LOCATION);
            p.mods.canonicalize()?
        } else {
            p.root.canonicalize()?.join("Mods")
        };
        let separate = |a: &Path, b: &Path| !profiles::inside(a, b) && !profiles::inside(b, a);
        for install in reg["installations"].as_object().context(LOCATION)?.values() {
            if let Some(folder) = install["executablePath"]
                .as_str()
                .and_then(|s| Path::new(s).parent())
            {
                ensure!(separate(folder, &p.mods), LOCATION);
                if safe(folder).is_ok() && folder.is_dir() {
                    ensure!(separate(&folder.canonicalize()?, &resolved), LOCATION);
                }
            }
        }
        let root = p.mods.join(MOD);
        let mut files = BTreeMap::new();
        let mut installed_created = None;
        if let Some(meta) = local::inspect(&root)? {
            installed_created = Some(meta.created()?);
            ensure!(
                meta.is_dir() && local::inspect(&root.join(DLL))?.is_some_and(|m| m.is_file()),
                "Existing SeamlessCoop directory is incomplete. Original retained. / 原无缝目录不完整，已保留原文件"
            );
            let mut remaining = MAX_OUTPUT;
            for (i, entry) in walkdir::WalkDir::new(&root)
                .follow_root_links(false)
                .max_depth(33)
                .into_iter()
                .enumerate()
            {
                let entry = entry?;
                ensure!(
                    i <= MAX_ENTRIES && entry.depth() <= 32 && Instant::now() < deadline,
                    LIMIT
                );
                let meta = entry.metadata()?;
                ensure!(
                    !is_link(&meta) && (meta.is_dir() || meta.is_file()),
                    LOCATION
                );
                if meta.is_dir() {
                    continue;
                }
                let rel = local::relative(
                    entry
                        .path()
                        .strip_prefix(&root)?
                        .to_str()
                        .context(LOCATION)?,
                )?;
                remaining = remaining.checked_sub(meta.len()).context(LIMIT)?;
                let hash = fingerprint(&mut read_locked(entry.path())?, meta.len(), deadline)?;
                files.insert(rel, hash);
            }
        }
        Ok(Self {
            root: p.root.clone(),
            created: p.root.metadata()?.created()?,
            external_created,
            installed_created,
            profile: p.id.clone(),
            revision: inventory::revision(p)?,
            mods: p.mods.clone(),
            game_path: p.game_path.clone(),
            version: local_version(&root)?,
            files,
        })
    }

    fn verify(&self, p: &Profile, deadline: Instant) -> Result<()> {
        ensure!(self == &Self::capture(p, deadline)?, CHANGED);
        Ok(())
    }

    // Preserve the exact bytes (including BOM, comments, encoding and private
    // passwords). Never expose the settings to the renderer or send them.
    fn preserve(&self, stage: &Path, deadline: Instant) -> Result<()> {
        for (name, expected) in &self.files {
            let lower = name.to_ascii_lowercase();
            if lower == "version.json"
                || lower
                    .split('/')
                    .any(|s| s.starts_with('.') || s == "external_mods.json")
                || !matches!(
                    lower.rsplit_once('.'),
                    Some((_, "ini" | "cfg" | "conf" | "toml" | "json" | "yaml" | "yml"))
                )
            {
                continue;
            }
            ensure!(Instant::now() < deadline, LIMIT);
            let data = bytes(&self.mods.join(MOD).join(name), 2 * MIB)?;
            ensure!(&Sha256::digest(&data) == expected, CHANGED);
            atomic(&stage.join(name), data)?;
        }
        Ok(())
    }
}

struct Offer {
    nonce: String,
    epoch: u64,
    expires: Instant,
    target: Target,
    release: Release,
}

#[derive(Default)]
struct State {
    epoch: u64,
    offer: Option<Offer>,
}
#[derive(Default)]
pub struct Updater(Mutex<State>);

impl Updater {
    fn state(&self) -> Result<MutexGuard<'_, State>> {
        self.0.lock().map_err(|_| anyhow::anyhow!(APPROVAL))
    }
    pub fn reset(&self) {
        if let Ok(mut state) = self.state() {
            state.offer = None;
            state.epoch = state.epoch.wrapping_add(1);
        }
    }

    pub fn action(&self, p: &Profile, channel: &str, args: &[Value]) -> Result<Value> {
        self.dispatch(p, channel, args, &request)
    }

    fn dispatch(
        &self,
        p: &Profile,
        channel: &str,
        args: &[Value],
        fetch: &Transport<'_>,
    ) -> Result<Value> {
        let result = match (channel, args) {
            (CHECK, []) => self.check(p, fetch),
            (INSTALL, [Value::String(approval)]) => self.install(p, approval, fetch),
            (CHECK | INSTALL, _) => Err(anyhow::anyhow!(APPROVAL)),
            _ => bail!("Unknown Seamless update operation"),
        };
        Ok(result.unwrap_or_else(|err| {
            let msg = err.to_string();
            json!({"success":false,"hasUpdate":false,"message":msg,"error":msg})
        }))
    }

    fn check(&self, p: &Profile, fetch: &Transport<'_>) -> Result<Value> {
        self.reset();
        let epoch = self.state()?.epoch;
        let deadline = Instant::now() + WORK;
        let target = Target::capture(p, deadline)?;
        let release = latest(fetch, deadline)?;
        target.verify(p, deadline)?;
        let newer = match &target.version {
            Some(local) => version(&release.version)?
                .cmp_precedence(&version(local)?)
                .is_gt(),
            None => true,
        };
        let mut response = json!({"success":true,"hasUpdate":newer,"version":release.version,
            "localVersion":target.version,"modsPath":target.mods});
        let mut state = self.state()?;
        ensure!(state.epoch == epoch, APPROVAL);
        if newer {
            let nonce = Uuid::new_v4().to_string();
            response["approval"] = json!(nonce);
            state.offer = Some(Offer {
                nonce,
                epoch,
                expires: Instant::now() + TTL,
                target,
                release,
            });
        }
        Ok(response)
    }

    fn install(&self, p: &Profile, approval: &str, fetch: &Transport<'_>) -> Result<Value> {
        let offer = {
            let mut state = self.state()?;
            ensure!(
                state.offer.as_ref().is_some_and(|o| o.nonce == approval),
                APPROVAL
            );
            state.offer.take().context(APPROVAL)?
        };
        let deadline = (Instant::now() + WORK).min(offer.expires);
        let verify = || -> Result<()> {
            ensure!(
                Instant::now() < deadline && self.state()?.epoch == offer.epoch,
                APPROVAL
            );
            offer.target.verify(p, deadline)?;
            crate::game_process::ensure_title_stopped(&p.game)?;
            ensure!(
                Instant::now() < deadline && self.state()?.epoch == offer.epoch,
                APPROVAL
            );
            Ok(())
        };
        verify()?;
        ensure!(latest(fetch, deadline)? == offer.release, CHANGED);
        ensure!(
            Instant::now() < deadline && self.state()?.epoch == offer.epoch,
            APPROVAL
        );
        let release = &offer.release;
        dir(&p.ws)?;
        let mut temp = tempfile::Builder::new()
            .prefix(".seamless-")
            .suffix(".zip")
            .tempfile_in(&p.ws)?;
        let checksum = transfer(
            fetch(Some(&release.version))?,
            &mut temp,
            MAX_ARCHIVE,
            deadline,
        )?;
        ensure!(
            release.sha256.as_ref().is_none_or(|v| v == &checksum),
            PACKAGE
        );
        temp.as_file().sync_all()?;
        let archive = temp.into_temp_path();
        let mut pin = read_locked(&archive)?;
        let size = pin.metadata()?.len();
        ensure!(
            size <= MAX_ARCHIVE
                && format!("{:x}", fingerprint(&mut pin, size, deadline)?) == checksum,
            CHANGED
        );
        let mut last = String::new();
        let mut entries = 0usize;
        let mut progress = |phase: &str, name: &str, _: u64, total: u64| -> Result<(), String> {
            if phase == "extract" && name != last {
                entries += 1;
                last = name.into();
            }
            if total > MAX_OUTPUT || entries > MAX_ENTRIES || Instant::now() >= deadline {
                return Err(LIMIT.into());
            }
            if self.state().map_err(|_| APPROVAL)?.epoch != offer.epoch {
                return Err(APPROVAL.into());
            }
            Ok(())
        };
        let mut req =
            json!({"gameId":p.game.id, "modsPath":p.mods, "defaultModsPath":p.default_mods});
        verify()?;
        let stage = nmodm_vault::stage_profile(&p.root, req.clone(), &archive, &mut progress)?;
        let folder = payload(&stage, release)?;
        offer.target.preserve(&folder, deadline)?;
        // A release digest from the same authorized service is a consistency
        // check, not a signature. Retain the exact archive digest even when
        // the legacy response supplied only the version number.
        let mut record = json!({"version":release.version,"sha256":checksum,
            "matchedServerDigest":release.sha256.is_some()});
        atomic(
            &folder.join("version.json"),
            serde_json::to_vec_pretty(&record)?,
        )?;
        req["action"] = json!("inspect");
        req["source"] = json!(folder);
        req["name"] = json!(MOD);
        req["version"] = json!(release.version);
        req["merge"] = json!(false);
        let plan = nmodm_vault::dispatch_with_progress(&p.root, req.clone(), &mut progress)
            .map_err(anyhow::Error::msg)?;
        ensure!(
            plan["variant"] == ""
                && plan["variants"] == json!([])
                && plan["dlls"].as_array().is_some_and(|dlls| dlls.len() == 1
                    && dlls[0]
                        .as_str()
                        .is_some_and(|name| name.eq_ignore_ascii_case("SeamlessCoop/nrsc.dll"))),
            PACKAGE
        );
        req["action"] = json!("install");
        req["revision"] = plan["revision"].clone();
        // The vault fires commit immediately before publishing its staged
        // version. Verify again there, after all slow reads and copies.
        nmodm_vault::dispatch_with_progress(&p.root, req, &mut |phase, name, done, total| {
            progress(phase, name, done, total)?;
            if phase == "commit" {
                verify().map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .map_err(anyhow::Error::msg)?;
        record["success"] = json!(true);
        record["message"] = json!(format!(
            "SeamlessCoop v{} installed / 无缝 MOD 安装成功",
            release.version
        ));
        Ok(record)
    }
}

fn payload(stage: &nmodm_vault::ProfileStage, release: &Release) -> Result<PathBuf> {
    let mut folder = None;
    for file in stage.files() {
        let Some((top, rel)) = file.split_once('/') else {
            continue;
        };
        if !top.eq_ignore_ascii_case(MOD) {
            continue;
        }
        let lower = rel.to_ascii_lowercase();
        ensure!(!lower.split('/').any(|part| part.starts_with('.')), PACKAGE);
        if lower == DLL {
            ensure!(folder.is_none(), PACKAGE);
            folder = Some(stage.path().join(top));
        } else {
            ensure!(
                !matches!(
                    lower.rsplit_once('.'),
                    Some((
                        _,
                        "dll"
                            | "exe"
                            | "com"
                            | "sys"
                            | "msi"
                            | "cmd"
                            | "bat"
                            | "ps1"
                            | "vbs"
                            | "js"
                            | "hta"
                            | "lnk"
                            | "reg"
                            | "scr"
                            | "url"
                            | "asi"
                            | "me3"
                    ))
                ),
                PACKAGE
            );
        }
    }
    let folder = folder.context(PACKAGE)?;
    if let Some(bundled) = local_version(&folder)? {
        ensure!(version(&bundled)? == version(&release.version)?, PACKAGE);
    }
    // Only inspect the PE header. Never load or run any downloaded file.
    let mut dll = read_locked(&folder.join(DLL))?;
    let mut header = [0; 64];
    dll.read_exact(&mut header).context(PACKAGE)?;
    let offset = u32::from_le_bytes(header[60..].try_into()?);
    ensure!(
        &header[..2] == b"MZ" && (64..=1024 * 1024).contains(&offset),
        PACKAGE
    );
    dll.seek(SeekFrom::Start(offset.into()))?;
    dll.read_exact(&mut header[..24]).context(PACKAGE)?;
    ensure!(
        &header[..6] == b"PE\0\0\x64\x86" && header[23] & 0x20 != 0,
        PACKAGE
    );
    Ok(folder)
}

#[cfg(test)]
#[path = "seamless_tests.rs"]
mod tests;
