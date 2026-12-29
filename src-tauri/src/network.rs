//! Scoped Windows performance settings. IPC never supplies keys, values, paths or commands.
//! Status is read-only. A confirmed restore only touches values still equal to our preset.
use crate::storage;
use anyhow::{Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize, de};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::c_void,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;
use winreg::{RegKey, enums::*};

const FILE: &str = "network-optimization-state.json";
const LIMIT: u64 = 256 * 1024;
const MAX_ADAPTERS: usize = 256;
const INTERFACES: &str = r"SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces";
const PROFILE: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Slot {
    Ack(Uuid),
    Delay(Uuid),
    Throttle,
    Response,
    Gpu,
    Game,
}
use Slot::*;
const GLOBALS: [Slot; 4] = [Throttle, Response, Gpu, Game];
type Dword = Option<u32>;
type Values = BTreeMap<Slot, Dword>;
type Check<T> = std::result::Result<T, Problem>;

impl Slot {
    fn name(self) -> &'static str {
        match self {
            Ack(_) => "TcpAckFrequency",
            Delay(_) => "TCPNoDelay",
            Throttle => "NetworkThrottlingIndex",
            Response => "SystemResponsiveness",
            Gpu => "GPU Priority",
            Game => "Priority",
        }
    }
    fn key(self) -> String {
        match self {
            Ack(id) | Delay(id) => format!("{INTERFACES}\\{}", id.braced()),
            Throttle | Response => PROFILE.to_owned(),
            Gpu | Game => format!(r"{PROFILE}\Tasks\Games"),
        }
    }
    fn preset(self) -> Dword {
        Some(match self {
            Ack(_) | Delay(_) => 1,
            Throttle => u32::MAX,
            Response => 0,
            Gpu => 8,
            Game => 6,
        })
    }
    fn valid_legacy(self, n: u32) -> bool {
        match self {
            Ack(_) => n <= 255,
            Delay(_) => n <= 1,
            Throttle => n <= 70 || n == u32::MAX,
            Response => n <= 100,
            Gpu => n <= 31,
            Game => n <= 8,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Problem {
    Access,
    Registry,
    NoAdapters,
    Invalid,
    Foreign,
    Changed,
    Exists,
    Missing,
    Backup,
    Cancelled,
    RolledBack,
    Incomplete,
    NoChanges,
}
use Problem::*;

impl Problem {
    // Never forward filesystem, registry, DPAPI errors or device identifiers to logs.
    fn message(self, en: bool) -> &'static str {
        let (english, chinese) = match self {
            Access => (
                "Read-only. Administrator access is required. Nmodm will not request elevation.",
                "当前为只读模式，修改需要管理员权限。Nmodm 不会请求提权。",
            ),
            Registry => (
                "A Windows setting is unreadable or is not a DWORD. No changes made.",
                "无法读取 Windows 设置或值类型不是 DWORD，未做更改。",
            ),
            NoAdapters => (
                "No supported Windows adapter was found.",
                "没有找到可识别的 Windows 网卡。",
            ),
            Invalid => (
                "Cannot verify the backup format or values. The original was kept.",
                "无法验证备份格式或参数，已保留原文件。",
            ),
            Foreign => (
                "This backup cannot be matched to this Windows user and device. Keep it for the original PC.",
                "无法确认备份属于当前 Windows 用户和设备。请保留备份，在原电脑核对。",
            ),
            Changed => (
                "Settings or adapters changed during review. Check again.",
                "确认期间设置或网卡已变动，请重新检查。",
            ),
            Exists => (
                "Restore or review the existing backup first. It will not be overwritten.",
                "请先还原或核对现有备份。不会覆盖首次备份。",
            ),
            Missing => (
                "No backup was found. Defaults will not be guessed.",
                "没有找到备份，无法推测原值。",
            ),
            Backup => (
                "Could not lock, save or verify the local backup. Check access to the portable folder.",
                "无法锁定、保存或核验本地备份，请检查便携目录权限。",
            ),
            Cancelled => ("Cancelled. No settings changed.", "已取消，未更改设置。"),
            RolledBack => (
                "The operation failed. Changes were rolled back and verified.",
                "操作失败，本次更改已回滚并核验。",
            ),
            Incomplete => (
                "Could not verify a full rollback. The backup was kept. Check settings before retrying restore.",
                "未能确认全部回滚，已保留备份。请检查设置后再尝试还原。",
            ),
            NoChanges => (
                "No eligible settings to change. Check the backup and current values.",
                "没有可安全更改的项目，请核对备份与当前设置。",
            ),
        };
        if en { english } else { chinese }
    }
}

trait Machine {
    fn elevated(&self) -> bool;
    fn adapters(&self) -> Check<BTreeSet<Uuid>>;
    fn read(&self, slot: Slot) -> Check<Dword>;
    fn replace(&self, slot: Slot, expected: Dword, value: Dword) -> Check<()>;
    fn protect(&self, bytes: &[u8], seal: bool) -> Check<Vec<u8>>;
    fn confirm(&self, title: &str, body: &str) -> bool;
}

fn snapshot(sys: &impl Machine) -> Check<Values> {
    let ids = sys.adapters()?;
    if ids.is_empty() || ids.len() > MAX_ADAPTERS {
        return Err(NoAdapters);
    }
    ids.into_iter()
        .flat_map(|id| [Ack(id), Delay(id)])
        .chain(GLOBALS)
        .map(|slot| Ok((slot, sys.read(slot)?)))
        .collect()
}

fn guid(s: &str) -> Option<Uuid> {
    let id = Uuid::parse_str(s).ok()?;
    (!id.is_nil() && s.eq_ignore_ascii_case(&id.braced().to_string())).then_some(id)
}

// The old portable file contains HKLM paths. Decode them into typed identities only.
// An unbound Interfaces root from 1.x is never a write target.
fn legacy_id(text: &str) -> Check<Option<Uuid>> {
    let (hive, path) = text.split_once('\\').ok_or(Invalid)?;
    if !hive.eq_ignore_ascii_case("HKLM") && !hive.eq_ignore_ascii_case("HKEY_LOCAL_MACHINE") {
        return Err(Invalid);
    }
    if path.eq_ignore_ascii_case(INTERFACES) {
        return Ok(None);
    }
    let (parent, name) = path.rsplit_once('\\').ok_or(Invalid)?;
    if !parent.eq_ignore_ascii_case(INTERFACES) {
        return Err(Invalid);
    }
    guid(name).map(Some).ok_or(Invalid)
}

fn number(raw: &str, slot: Slot, legacy: bool) -> Check<Dword> {
    if raw == "未设置" {
        return Ok(None);
    }
    let (digits, radix, limit) = match raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        Some(n) => (n, 16, 8),
        None => (raw, 10, 10),
    };
    if digits.len() > limit || !digits.as_bytes().first().is_some_and(u8::is_ascii_hexdigit) {
        return Err(Invalid);
    }
    let n = u32::from_str_radix(digits, radix).map_err(|_| Invalid)?;
    if legacy && !slot.valid_legacy(n) {
        return Err(Invalid);
    }
    Ok(Some(n))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Adapter {
    tcp_ack_frequency: String,
    tcp_no_delay: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Tcp {
    auto_tuning: String,
    congestion_provider: String,
    ecn: String,
    rss: String,
}
impl Tcp {
    fn valid(&self) -> bool {
        let toggle = |s: &str| matches!(s, "enabled" | "disabled" | "default");
        matches!(
            self.auto_tuning.as_str(),
            "disabled" | "highlyrestricted" | "restricted" | "normal" | "experimental"
        ) && matches!(
            self.congestion_provider.as_str(),
            "none" | "ctcp" | "dctcp" | "cubic" | "bbr2" | "default"
        ) && toggle(&self.ecn)
            && toggle(&self.rss)
    }
}

// Deserialize keys in order so exact duplicates and HKLM/HKEY_LOCAL_MACHINE aliases both fail.
type AdapterMap = BTreeMap<Option<Uuid>, Adapter>;
fn adapters<'de, D: de::Deserializer<'de>>(d: D) -> Result<AdapterMap, D::Error> {
    struct Visitor;
    impl<'de> de::Visitor<'de> for Visitor {
        type Value = AdapterMap;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Unique TCP interfaces")
        }
        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<AdapterMap, A::Error> {
            let mut out = BTreeMap::new();
            while let Some((key, data)) = map.next_entry::<String, Adapter>()? {
                let id = legacy_id(&key).map_err(|_| de::Error::custom("Invalid adapter"))?;
                if out.len() >= MAX_ADAPTERS || out.insert(id, data).is_some() {
                    return Err(de::Error::custom("Too many or duplicate adapters"));
                }
            }
            Ok(out)
        }
    }
    d.deserialize_map(Visitor)
}
fn present<'de, D: de::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Raw {
    #[serde(deserialize_with = "adapters")]
    per_interface: AdapterMap,
    network_throttling: String,
    system_responsiveness: String,
    saved_at: String,
    #[serde(default, deserialize_with = "present")]
    gpu_priority: Option<String>,
    #[serde(default, deserialize_with = "present")]
    game_priority: Option<String>,
    #[serde(default, deserialize_with = "present")]
    tcp: Option<Tcp>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    sealed: String,
}

#[derive(PartialEq, Eq, Debug)]
struct Saved {
    values: Values,
    legacy: bool,
    skipped_parent: bool,
    saved_at: String,
    tcp: Option<Tcp>,
}

fn decode(sys: &impl Machine, bytes: &[u8]) -> Check<Saved> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let decrypted;
    let (raw, legacy): (&[u8], bool) =
        if let Ok(envelope) = serde_json::from_slice::<Envelope>(bytes) {
            let payload = STANDARD.decode(envelope.sealed).map_err(|_| Invalid)?;
            decrypted = sys.protect(&payload, false)?;
            (&decrypted, false)
        } else {
            (bytes, true)
        };
    let data: Raw = serde_json::from_slice(raw).map_err(|_| Invalid)?;
    let saved_at = OffsetDateTime::parse(&data.saved_at, &Rfc3339)
        .map_err(|_| Invalid)?
        .format(&Rfc3339)
        .map_err(|_| Invalid)?;
    let skipped_parent = data.per_interface.contains_key(&None);
    if data.tcp.as_ref().is_some_and(|t| !t.valid())
        || (!legacy
            && (data.tcp.is_some()
                || data.game_priority.is_none()
                || data.gpu_priority.is_none()
                || skipped_parent))
    {
        return Err(Invalid);
    }
    let mut values = Values::new();
    for (id, adapter) in data.per_interface {
        for (slot, text) in [
            (Ack(id.unwrap_or_default()), adapter.tcp_ack_frequency),
            (Delay(id.unwrap_or_default()), adapter.tcp_no_delay),
        ] {
            let value = number(&text, slot, legacy)?;
            if id.is_some() {
                values.insert(slot, value);
            }
        }
    }
    if values.is_empty() {
        return Err(Foreign);
    }
    for (slot, text) in [
        (Throttle, Some(data.network_throttling)),
        (Response, Some(data.system_responsiveness)),
        (Gpu, data.gpu_priority),
        (Game, data.game_priority),
    ] {
        if let Some(s) = text {
            values.insert(slot, number(&s, slot, legacy)?);
        }
    }
    Ok(Saved {
        values,
        legacy,
        skipped_parent,
        saved_at,
        tcp: data.tcp,
    })
}

fn seal(sys: &impl Machine, values: &Values) -> Check<Vec<u8>> {
    let mut per_interface = json!({});
    let number = |s| values[&s].map_or_else(|| "未设置".to_owned(), |n| n.to_string());
    for slot in values.keys() {
        if let Ack(id) = *slot {
            let key = format!(r"HKLM\{}", slot.key());
            per_interface[key] =
                json!({"tcpAckFrequency":number(*slot),"tcpNoDelay":number(Delay(id))});
        }
    }
    let saved = json!({"perInterface":per_interface,
        "networkThrottling":number(Throttle),"systemResponsiveness":number(Response),
        "gpuPriority":number(Gpu),"gamePriority":number(Game),
        "savedAt":OffsetDateTime::now_utc().format(&Rfc3339).map_err(|_| Backup)?});
    let sealed = sys.protect(saved.to_string().as_bytes(), true)?;
    let bytes = json!({"sealed":STANDARD.encode(sealed)})
        .to_string()
        .into_bytes();
    if bytes.len() as u64 > LIMIT {
        return Err(Backup);
    }
    Ok(bytes)
}

// Keep the file locked against writers and renames from review through verification.
// The active backup survives interruptions. A retry restores only remaining preset values.
struct Pinned {
    handle: File,
    saved: Saved,
}
impl Pinned {
    fn open(sys: &impl Machine, root: &Path, retire: bool) -> Check<Option<Self>> {
        let path = root.join(FILE);
        storage::safe(&path).map_err(|_| Backup)?;
        let mut options = OpenOptions::new();
        options.read(true).share_mode(1).custom_flags(0x00200000); // FILE_SHARE_READ, OPEN_REPARSE_POINT
        if retire {
            options.access_mode(0x80000000 | 0x10000);
        } // GENERIC_READ | DELETE
        let handle = match options.open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(Backup),
        };
        let meta = handle.metadata().map_err(|_| Backup)?;
        if storage::is_link(&meta) || !meta.is_file() || meta.len() > LIMIT {
            return Err(Invalid);
        }
        let mut data = Vec::new();
        (&handle)
            .take(LIMIT + 1)
            .read_to_end(&mut data)
            .map_err(|_| Backup)?;
        if data.len() as u64 != meta.len() {
            return Err(Changed);
        }
        Ok(Some(Self {
            handle,
            saved: decode(sys, &data)?,
        }))
    }

    fn create(sys: &impl Machine, root: &Path, values: &Values) -> Check<Self> {
        let bytes = seal(sys, values)?;
        let path = root.join(FILE);
        storage::safe(&path).map_err(|_| Backup)?;
        let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|_| Backup)?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| Backup)?;
        drop(temp.persist_noclobber(&path).map_err(|_| Backup)?);
        let pin = Self::open(sys, root, true)?.ok_or(Backup)?;
        if pin.saved.legacy || pin.saved.values != *values {
            return Err(Backup);
        }
        Ok(pin)
    }

    fn retire(self) -> bool {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetFileInformationByHandle(
                file: *mut c_void,
                class: i32,
                data: *const i32,
                size: u32,
            ) -> i32;
        }
        // SAFETY: the pinned handle has DELETE access. FileDispositionInfo takes one BOOL.
        // No other path is opened for deletion after a successful restore.
        unsafe { SetFileInformationByHandle(self.handle.as_raw_handle(), 4, &1, 4) != 0 }
    }
}

#[derive(Debug, Clone, Copy)]
struct Change {
    slot: Slot,
    from: Dword,
    to: Dword,
}

#[derive(Default)]
struct Plan {
    changes: Vec<Change>,
    skipped: usize,
    missing: usize,
    partial: bool,
}
impl Plan {
    fn new(live: &Values, backup: Option<&Saved>) -> Check<Self> {
        let mut changes = Vec::new();
        let mut skipped = 0;
        let mut missing = 0;
        let mut partial = false;
        if let Some(saved) = backup {
            if !saved
                .values
                .keys()
                .any(|s| matches!(s, Ack(_)) && live.contains_key(s))
            {
                return Err(Foreign);
            }
            for (&slot, &original) in &saved.values {
                match live.get(&slot) {
                    None => missing += usize::from(matches!(slot, Ack(_))),
                    Some(&n) if n == original => (),
                    Some(&n) if n == slot.preset() => changes.push(Change {
                        slot,
                        from: n,
                        to: original,
                    }),
                    Some(_) => skipped += 1,
                }
            }
            partial = skipped > 0 || missing > 0 || saved.skipped_parent || saved.tcp.is_some();
        } else {
            for (&slot, &from) in live {
                let to = slot.preset();
                if from != to {
                    changes.push(Change { slot, from, to });
                }
            }
        }
        Ok(Self {
            changes,
            skipped,
            missing,
            partial,
        })
    }

    fn review(&self, sys: &impl Machine, saved: Option<&Saved>, en: bool) -> bool {
        let restoring = saved.is_some();
        let legacy = saved.is_some_and(|s| s.legacy);
        let count = self.changes.len();
        let local = |eng, zh| if en { eng } else { zh };
        let (title, action) = if restoring {
            (
                local(
                    "Nmodm · Restore Windows settings",
                    "Nmodm · 还原 Windows 设置",
                ),
                local(
                    "Restore only values still matching the preset. Later custom values are skipped.",
                    "只还原仍符合预设的值。后来自行设置的其他值将跳过。",
                ),
            )
        } else {
            (
                local("Nmodm · Apply Windows preset", "Nmodm · 应用 Windows 预设"),
                local(
                    "Save a protected backup first. Changes affect all apps and may affect throughput.",
                    "先用当前 Windows 账户保护并保存备份。更改影响所有应用，可能影响吞吐量。",
                ),
            )
        };
        let mut lines = vec![action.to_string()];
        if legacy {
            lines.push(
                local(
                    "Unsigned 1.x backup. Continue only if it is your own backup from this PC.",
                    "旧版备份无法验证签名。仅当你确认这是本机自己的备份时才继续。",
                )
                .into(),
            );
        }
        let adapters = self
            .changes
            .iter()
            .filter_map(|c| match c.slot {
                Ack(id) | Delay(id) => Some(id),
                _ => None,
            })
            .collect::<BTreeSet<_>>()
            .len();
        let (skipped, missing) = (self.skipped, self.missing);
        lines.push(if en { format!("Changes: {count}. Affected adapters: {adapters}. Skipped custom values: {skipped}. Missing adapters: {missing}.") }
                   else { format!("变更 {count} 项，涉及 {adapters} 个网卡。跳过 {skipped} 个自定义值，{missing} 个网卡未找到。") });
        for slot in [Ack(Uuid::nil()), Delay(Uuid::nil())]
            .into_iter()
            .chain(GLOBALS)
        {
            let targets = self
                .changes
                .iter()
                .filter(|c| c.slot.name() == slot.name())
                .map(|c| c.to)
                .collect::<BTreeSet<_>>();
            if targets.is_empty() {
                continue;
            }
            let display = match targets.first() {
                _ if targets.len() > 1 => local("varies by adapter", "按网卡原值").to_owned(),
                Some(Some(n)) => n.to_string(),
                _ => local("remove value", "移除该值").to_owned(),
            };
            lines.push(format!("{} → {display}", slot.name()));
        }
        if restoring {
            lines.push(
                if self.partial {
                    local(
                        "Partial restore. The original backup will be kept for manual review.",
                        "仅还原可确认的项目。原备份会保留，请手动核对剩余项。",
                    )
                } else {
                    local(
                        "The backup will be removed only after all recorded values are verified.",
                        "全部已记录的值核验通过后才移除备份。",
                    )
                }
                .into(),
            );
        }
        lines.push(local("Global TCP, adapter metrics and drivers are unchanged. No elevation will be requested. A restart may be needed. Continue?", "不改全局 TCP、网卡跃点或驱动，不会请求提权。可能需要重启。是否继续？").into());
        sys.confirm(title, &lines.join("\n"))
    }
}

fn display(mut values: impl Iterator<Item = Dword>) -> String {
    let Some(first) = values.next() else {
        return "unknown".into();
    };
    if values.any(|v| v != first) {
        return "mixed".into();
    }
    first.map_or_else(|| "unset".into(), |v| v.to_string())
}

fn status(live: &Values, pin: Check<Option<Pinned>>, elevated: bool, en: bool) -> Value {
    // A damaged, unbound or locked backup must not hide the current read-only values.
    let parsed = pin.as_ref().map_err(|e| *e).and_then(|file| {
        let saved = file.as_ref().map(|p| &p.saved);
        Ok((saved, Plan::new(live, saved)?))
    });
    let (saved, plan, issue) = match parsed {
        Ok((saved, plan)) => (saved, plan, None),
        Err(error) => (None, Plan::default(), Some(error.message(en))),
    };
    let current = |slot: Slot| {
        display(
            live.iter()
                .filter(|(s, _)| s.name() == slot.name())
                .map(|(_, v)| *v),
        )
    };
    let count = live.keys().filter(|s| matches!(s, Ack(_))).count();
    let optimized = live.iter().all(|(s, n)| *n == s.preset());
    let backup = match saved {
        None if issue.is_some() => "unavailable",
        None => "none",
        Some(s) if s.legacy => "legacy",
        _ => "protected",
    };
    let preview: Vec<_> = [Ack(Uuid::nil()), Delay(Uuid::nil())]
        .into_iter()
        .chain(GLOBALS)
        .map(|slot| {
            let target = display(
                plan.changes
                    .iter()
                    .filter(|c| c.slot.name() == slot.name())
                    .map(|c| c.to),
            );
            json!({"name":slot.name(),"current":current(slot),"target":target})
        })
        .collect();
    // No adapter names, GUIDs, addresses or machine paths are exposed to the renderer.
    json!({"success":true, "log":[], "status":{
        "optimized":optimized, "elevated":elevated, "adapterCount":count, "backup":backup, "preview":preview,
        "savedAt":saved.map(|s| &s.saved_at), "legacyTcp":saved.and_then(|s| s.tcp.as_ref()),
        "legacyRoot":saved.is_some_and(|s| s.skipped_parent),
        "unrecorded":saved.is_some_and(|s| !s.values.contains_key(&Gpu) || !s.values.contains_key(&Game)),
        "skipped":plan.skipped, "missing":plan.missing, "changes":plan.changes.len(), "partial":plan.partial,
        "issue":issue,"canApply":elevated && issue.is_none() && saved.is_none() && !optimized,
        "canRestore":elevated && saved.is_some() && (!plan.changes.is_empty() || !plan.partial),
        "tcpAckFreq":current(Ack(Uuid::nil())), "tcpNoDelay":current(Delay(Uuid::nil())),
        "networkThrottling":current(Throttle), "systemResponsiveness":current(Response),
        "gamePriority":current(Game),"gpuPriority":current(Gpu),
        "autoTuning":"unsupported","congestionProvider":"unsupported","ecn":"unsupported","rss":"unsupported",
        "metricOptimized":null,"ipBroadcast":null,"interfaces":[]
    }})
}

// Compare again on each handle, then read back every write. Never overwrite a concurrent change.
fn commit(sys: &impl Machine, live: &Values, plan: &Plan) -> Check<()> {
    let mut expected = live.clone();
    let mut written = 0;
    let mut failed = false;
    for &Change { slot, from, to } in &plan.changes {
        if sys.read(slot) != Ok(from) || sys.replace(slot, from, to).is_err() {
            failed = true;
            break;
        }
        written += 1;
        if sys.read(slot) != Ok(to) {
            failed = true;
            break;
        }
        expected.insert(slot, to);
    }
    if !failed && snapshot(sys).as_ref() == Ok(&expected) {
        return Ok(());
    }
    for &Change { slot, from, to } in plan.changes[..written].iter().rev() {
        if sys.read(slot) == Ok(to) {
            let _ = sys.replace(slot, to, from);
        }
    }
    if snapshot(sys).as_ref() == Ok(live) {
        Err(RolledBack)
    } else {
        Err(Incomplete)
    }
}

fn run(sys: &impl Machine, root: &Path, channel: &str, en: bool) -> Check<Value> {
    let restoring = channel == "network:restore";
    let elevated = sys.elevated();
    if channel == "network:status" {
        return Ok(status(
            &snapshot(sys)?,
            Pinned::open(sys, root, false),
            elevated,
            en,
        ));
    }
    if !elevated {
        return Err(Access);
    }
    let pin = Pinned::open(sys, root, restoring)?;
    let saved = pin.as_ref().map(|p| &p.saved);
    if restoring != saved.is_some() {
        return Err(if restoring { Missing } else { Exists });
    }
    let live = snapshot(sys)?;
    let plan = Plan::new(&live, saved)?;
    if plan.changes.is_empty() && (!restoring || plan.partial) {
        return Err(NoChanges);
    }
    if !plan.review(sys, saved, en) {
        return Err(Cancelled);
    }
    if !sys.elevated() {
        return Err(Access);
    }
    // Revalidate after confirmation. On restore, all before-values are known preset values
    // captured in 'live'. The pinned original remains recoverable until verification.
    if snapshot(sys)? != live {
        return Err(Changed);
    }
    let pin = match pin {
        Some(pin) => pin,
        None => Pinned::create(sys, root, &live)?,
    };
    if let Err(problem) = commit(sys, &live, &plan) {
        if !restoring && problem == RolledBack {
            let _ = pin.retire();
        }
        return Err(problem);
    }
    let retained = !restoring || plan.partial || !pin.retire();
    Ok(
        json!({"success":true, "log":[], "changes":plan.changes.len(),
        "partial":plan.partial, "retained":retained}),
    )
}

struct Windows;

fn read_dword(key: &RegKey, slot: Slot) -> Check<Dword> {
    match key.get_raw_value(slot.name()) {
        Ok(raw) if raw.vtype == REG_DWORD => {
            let bytes: [u8; 4] = raw.bytes.as_ref().try_into().map_err(|_| Registry)?;
            Ok(Some(u32::from_le_bytes(bytes)))
        }
        Err(e) if e.raw_os_error() == Some(2) => Ok(None), // ERROR_FILE_NOT_FOUND on a readable key
        _ => Err(Registry),
    }
}

impl Machine for Windows {
    fn elevated(&self) -> bool {
        #[link(name = "shell32")]
        unsafe extern "system" {
            fn IsUserAnAdmin() -> i32;
        }
        // SAFETY: only checks membership in the effective token, no elevation or prompt.
        unsafe { IsUserAnAdmin() != 0 }
    }
    fn adapters(&self) -> Check<BTreeSet<Uuid>> {
        let parent = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(INTERFACES, KEY_ENUMERATE_SUB_KEYS | KEY_WOW64_64KEY)
            .map_err(|_| Registry)?;
        let mut ids = BTreeSet::new();
        for (index, key) in parent.enum_keys().enumerate() {
            if index >= MAX_ADAPTERS * 2 {
                return Err(NoAdapters);
            }
            if let Some(id) = guid(&key.map_err(|_| Registry)?) {
                ids.insert(id);
            }
        }
        Ok(ids)
    }
    fn read(&self, slot: Slot) -> Check<Dword> {
        let key = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(slot.key(), KEY_QUERY_VALUE | KEY_WOW64_64KEY)
            .map_err(|_| Registry)?;
        read_dword(&key, slot)
    }
    fn replace(&self, slot: Slot, expected: Dword, value: Dword) -> Check<()> {
        let key = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(
                slot.key(),
                KEY_QUERY_VALUE | KEY_SET_VALUE | KEY_WOW64_64KEY,
            )
            .map_err(|_| Registry)?;
        if read_dword(&key, slot)? != expected {
            return Err(Changed);
        }
        match value {
            Some(n) => key.set_value(slot.name(), &n),
            None => key.delete_value(slot.name()),
        }
        .map_err(|_| Registry)
    }
    fn protect(&self, bytes: &[u8], seal: bool) -> Check<Vec<u8>> {
        #[repr(C)]
        struct Blob {
            size: u32,
            data: *mut u8,
        }
        #[link(name = "crypt32")]
        unsafe extern "system" {
            fn CryptProtectData(
                input: *const Blob,
                description: *const u16,
                entropy: *const Blob,
                reserved: *mut c_void,
                prompt: *const c_void,
                flags: u32,
                output: *mut Blob,
            ) -> i32;
            fn CryptUnprotectData(
                input: *const Blob,
                description: *mut *mut u16,
                entropy: *const Blob,
                reserved: *mut c_void,
                prompt: *const c_void,
                flags: u32,
                output: *mut Blob,
            ) -> i32;
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn LocalFree(memory: *mut c_void) -> *mut c_void;
        }
        if bytes.is_empty() || bytes.len() as u64 > LIMIT {
            return Err(Invalid);
        }
        use std::ptr::{null, null_mut};
        let blob = |v: &[u8]| Blob {
            size: v.len() as u32,
            data: v.as_ptr().cast_mut(),
        };
        let input = blob(bytes);
        let entropy = blob(b"Nmodm.Windows.Performance.1");
        let mut output = Blob {
            size: 0,
            data: null_mut(),
        };
        // SAFETY: bounded, live input buffers. DPAPI is user-bound and UI is forbidden (1).
        let ok = unsafe {
            if seal {
                CryptProtectData(&input, null(), &entropy, null_mut(), null(), 1, &mut output)
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    &entropy,
                    null_mut(),
                    null(),
                    1,
                    &mut output,
                )
            }
        };
        if ok == 0 || output.data.is_null() {
            return Err(if seal { Backup } else { Foreign });
        }
        // SAFETY: DPAPI returns a LocalAlloc buffer with this many initialized bytes.
        let result = unsafe {
            let data = (u64::from(output.size) <= LIMIT)
                .then(|| std::slice::from_raw_parts(output.data, output.size as usize).to_vec());
            LocalFree(output.data.cast());
            data
        };
        result.ok_or(Invalid)
    }
    fn confirm(&self, title: &str, body: &str) -> bool {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(
                parent: *mut c_void,
                message: *const u16,
                caption: *const u16,
                flags: u32,
            ) -> i32;
        }
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<_>>();
        let (title, body) = (wide(title), wide(body));
        // SAFETY: both UTF-16 buffers are terminated and live until the modal call returns.
        // YESNO | ICONWARNING | DEFBUTTON2 | SETFOREGROUND. Only explicit IDYES consents.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                body.as_ptr(),
                title.as_ptr(),
                4 | 0x30 | 0x100 | 0x10000,
            ) == 6
        }
    }
}

pub fn dispatch(root: &Path, channel: &str, args: &[Value], en: bool) -> Result<Value> {
    ensure!(
        args.is_empty()
            && matches!(
                channel,
                "network:status" | "network:optimize" | "network:restore"
            ),
        "Invalid network request / 网络设置请求无效"
    );
    Ok(match run(&Windows, root, channel, en) {
        Ok(v) => v,
        Err(problem) => {
            json!({"success":false, "log":[], "error":problem.message(en), "cancelled":problem == Cancelled})
        }
    })
}

#[cfg(test)]
#[path = "network_tests.rs"]
mod tests;
