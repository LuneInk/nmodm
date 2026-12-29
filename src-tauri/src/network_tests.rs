//! All tests use an isolated registry, mock confirmation and a temporary portable directory.

use super::*;
use std::{
    cell::{Cell, RefCell},
    fs,
};

const ID: Uuid = Uuid::from_u128(0x11111111111111111111111111111111);
const OTHER: Uuid = Uuid::from_u128(0x22222222222222222222222222222222);
const APPLY: &str = "network:optimize";
const RESTORE: &str = "network:restore";
const STATUS: &str = "network:status";

struct Mock {
    root: tempfile::TempDir,
    values: RefCell<Values>,
    admin: Cell<bool>,
    consent: Cell<bool>,
    confirmations: RefCell<Vec<String>>,
    writes: Cell<usize>,
    fail: RefCell<Vec<usize>>,
    altered: Cell<Option<Slot>>,
    unreadable: Cell<bool>,
    changed_review: Cell<bool>,
    deny_seal: Cell<bool>,
    plaintext: RefCell<Vec<u8>>,
}
impl Mock {
    fn new() -> Self {
        let values = [
            (Ack(ID), Some(2)),
            (Delay(ID), None),
            (Throttle, Some(10)),
            (Response, Some(20)),
            (Gpu, Some(4)),
            (Game, None),
        ]
        .into();
        Self {
            root: tempfile::tempdir().unwrap(),
            values: RefCell::new(values),
            admin: Cell::new(true),
            consent: Cell::new(true),
            confirmations: RefCell::default(),
            writes: Cell::default(),
            fail: RefCell::default(),
            altered: Cell::default(),
            unreadable: Cell::default(),
            changed_review: Cell::default(),
            deny_seal: Cell::default(),
            plaintext: RefCell::default(),
        }
    }
    fn call(&self, channel: &str) -> Check<Value> {
        run(self, self.root.path(), channel, true)
    }
    fn path(&self) -> std::path::PathBuf {
        self.root.path().join(FILE)
    }
    fn legacy(&self) -> Value {
        json!({"savedAt":"2026-01-02T03:04:05.000Z",
              "perInterface": {format!(r"HKEY_LOCAL_MACHINE\{}",Ack(ID).key()):
                   {"tcpAckFrequency":"0x2","tcpNoDelay":"未设置"}},
              "networkThrottling":"10","systemResponsiveness":"20",
              "gpuPriority":"4","gamePriority":"未设置"})
    }
    fn preset(&self) {
        self.values
            .borrow_mut()
            .iter_mut()
            .for_each(|(slot, n)| *n = slot.preset());
    }
}
impl Machine for Mock {
    fn elevated(&self) -> bool {
        self.admin.get()
    }
    fn adapters(&self) -> Check<BTreeSet<Uuid>> {
        Ok(self
            .values
            .borrow()
            .keys()
            .filter_map(|s| if let Ack(id) = s { Some(*id) } else { None })
            .collect())
    }
    fn read(&self, slot: Slot) -> Check<Dword> {
        if self.unreadable.get() && slot == Delay(ID) {
            return Err(Registry);
        }
        self.values.borrow().get(&slot).copied().ok_or(Registry)
    }
    fn replace(&self, slot: Slot, expected: Dword, value: Dword) -> Check<()> {
        assert!(self.path().is_file(), "a verified snapshot precedes writes");
        assert!(self.admin.get() && self.consent.get());
        assert!(!self.confirmations.borrow().is_empty());
        assert_eq!(self.read(slot)?, expected);
        self.writes.set(self.writes.get() + 1);
        if self.fail.borrow().contains(&self.writes.get()) {
            return Err(Registry);
        }
        let n = if self.altered.get() == Some(slot) {
            Some(77)
        } else {
            value
        };
        self.values.borrow_mut().insert(slot, n);
        Ok(())
    }
    fn protect(&self, data: &[u8], seal: bool) -> Check<Vec<u8>> {
        if seal {
            if self.deny_seal.get() {
                return Err(Backup);
            }
            self.plaintext.replace(data.to_owned());
            Ok(b"bound to this fixture".to_vec())
        } else if data == b"bound to this fixture" && !self.plaintext.borrow().is_empty() {
            Ok(self.plaintext.borrow().clone())
        } else {
            Err(Foreign)
        }
    }
    fn confirm(&self, title: &str, body: &str) -> bool {
        self.confirmations
            .borrow_mut()
            .push(format!("{title}\n{body}"));
        if self.changed_review.get() {
            self.values.borrow_mut().insert(Game, Some(3));
        }
        self.consent.get()
    }
}

#[test]
fn invalid_ipc_never_reaches_host_operations() {
    let root = tempfile::tempdir().unwrap();
    for method in [APPLY, RESTORE, STATUS] {
        assert!(dispatch(root.path(), method, &[json!({"confirmed":true})], false).is_err());
    }
    assert!(dispatch(root.path(), "network:other", &[], true).is_err());
}

#[test]
fn damaged_locked_or_unbound_backup_keeps_live_values_readable_but_blocks_both_actions() {
    let m = Mock::new();
    let blocked = || {
        let state = m.call(STATUS).unwrap()["status"].clone();
        assert_eq!(state["adapterCount"], 1);
        assert_eq!(state["networkThrottling"], "10");
        assert_eq!(state["backup"], "unavailable");
        assert_eq!(state["canApply"], false);
        assert_eq!(state["canRestore"], false);
        assert_eq!(state["preview"].as_array().unwrap().len(), 6);
        assert!(
            state["preview"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["target"] == "unknown")
        );
        assert!(state["issue"].is_string());
        assert!(!state.to_string().contains(&ID.to_string()));
        assert!(m.call(APPLY).is_err() && m.call(RESTORE).is_err());
    };
    fs::write(m.path(), b"{").unwrap();
    blocked();
    let foreign = m
        .legacy()
        .to_string()
        .replace(&ID.to_string(), &OTHER.to_string());
    fs::write(m.path(), &foreign).unwrap();
    blocked();
    let bytes = m.legacy().to_string();
    fs::write(m.path(), &bytes).unwrap();
    let pin = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(m.path())
        .unwrap();
    blocked();
    drop(pin);
    assert_eq!(fs::read_to_string(m.path()).unwrap(), bytes);
    assert_eq!(m.writes.get(), 0);
    assert!(m.confirmations.borrow().is_empty());
}

#[test]
fn restore_pins_original_during_review_and_only_removes_it_on_verified_completion() {
    let m = Mock::new();
    fs::write(m.path(), m.legacy().to_string()).unwrap();
    {
        let _pin = Pinned::open(&m, m.root.path(), true).unwrap().unwrap();
        assert!(fs::write(m.path(), b"replacement").is_err());
        assert!(fs::remove_file(m.path()).is_err());
    }
    m.preset();
    let status = m.call(STATUS).unwrap()["status"].clone();
    assert_eq!(status["canRestore"], true);
    assert_eq!(status["preview"][1]["current"], "1");
    assert_eq!(status["preview"][1]["target"], "unset");
    assert_eq!(m.call(RESTORE).unwrap()["retained"], false);
    assert!(!m.path().exists());
    assert_eq!(m.read(Response).unwrap(), Some(20));
    assert_eq!(m.read(Game).unwrap(), None);
}

#[test]
fn ordinary_user_only_reads_without_prompts_writes_or_identity_leaks() {
    let m = Mock::new();
    m.admin.set(false);
    let result = m.call(STATUS).unwrap();
    assert_eq!(result["status"]["optimized"], false);
    assert_eq!(result["status"]["elevated"], false);
    assert_eq!(result["status"]["canApply"], false);
    assert_eq!(result["status"]["tcpNoDelay"], "unset");
    assert_eq!(result["status"]["networkThrottling"], "10");
    assert!(!result.to_string().contains(&ID.to_string()));
    for action in [APPLY, RESTORE] {
        assert_eq!(m.call(action), Err(Access));
    }
    assert!(m.confirmations.borrow().is_empty());
    assert!(!m.path().exists());
    assert_eq!(m.writes.get(), 0);
}

#[test]
fn consent_is_required_before_the_backup_and_before_restore() {
    let m = Mock::new();
    assert_eq!(m.call(RESTORE), Err(Missing));
    m.consent.set(false);
    assert_eq!(m.call(APPLY), Err(Cancelled));
    assert!(!m.path().exists());
    let review = m.confirmations.borrow()[0].clone();
    for name in [
        "TcpAckFrequency",
        "TCPNoDelay",
        "GPU Priority",
        "NetworkThrottlingIndex",
        "SystemResponsiveness",
        "No elevation",
        "Global TCP",
    ] {
        assert!(review.contains(name));
    }
    assert!(!review.contains(&ID.to_string()));
    m.consent.set(true);
    m.call(APPLY).unwrap();
    let bytes = fs::read(m.path()).unwrap();
    m.consent.set(false);
    assert_eq!(m.call(RESTORE), Err(Cancelled));
    assert_eq!(fs::read(m.path()).unwrap(), bytes);
    assert_eq!(m.writes.get(), 6);
}

#[test]
fn original_snapshot_is_bound_sealed_and_restores_absent_values() {
    let m = Mock::new();
    let before = m.values.borrow().clone();
    assert_eq!(m.call(APPLY).unwrap()["changes"], 6);
    let first = fs::read(m.path()).unwrap();
    assert!(!String::from_utf8_lossy(&first).contains(&ID.to_string()));
    assert_eq!(m.call(APPLY), Err(Exists));
    assert_eq!(fs::read(m.path()).unwrap(), first);
    let ui = m.call(STATUS).unwrap()["status"].clone();
    assert_eq!(ui["optimized"], true);
    assert_eq!(ui["canApply"], false);
    assert_eq!(ui["canRestore"], true);
    assert_eq!(ui["backup"], "protected");
    let other = Mock::new();
    fs::write(other.path(), first).unwrap();
    assert_eq!(other.call(RESTORE), Err(Foreign));
    assert_eq!(other.writes.get(), 0);
    assert_eq!(m.call(RESTORE).unwrap()["retained"], false);
    assert_eq!(*m.values.borrow(), before);
    assert!(!m.path().exists());
}

#[test]
fn never_guesses_defaults_when_settings_already_match_without_a_backup() {
    let m = Mock::new();
    m.preset();
    assert_eq!(m.call(APPLY), Err(NoChanges));
    assert_eq!(m.call(RESTORE), Err(Missing));
    assert!(!m.path().exists());
    assert_eq!(m.writes.get(), 0);
}

#[test]
fn changed_during_review_denied_read_and_failed_snapshot_prevent_writes() {
    let m = Mock::new();
    m.unreadable.set(true);
    assert_eq!(m.call(APPLY), Err(Registry));
    assert!(m.confirmations.borrow().is_empty());
    m.unreadable.set(false);
    m.changed_review.set(true);
    assert_eq!(m.call(APPLY), Err(Changed));
    m.changed_review.set(false);
    m.deny_seal.set(true);
    assert_eq!(m.call(APPLY), Err(Backup));
    assert!(!m.path().exists());
    assert_eq!(m.writes.get(), 0);
}

#[test]
fn every_failed_write_rolls_back_including_missing_values_and_preserves_retries() {
    for index in 1..=6 {
        let m = Mock::new();
        let original = m.values.borrow().clone();
        m.fail.replace(vec![index]);
        assert_eq!(m.call(APPLY), Err(RolledBack));
        assert_eq!(*m.values.borrow(), original);
        assert!(!m.path().exists());
        m.call(APPLY).unwrap();
        let saved = fs::read(m.path()).unwrap();
        let preset = m.values.borrow().clone();
        m.fail.replace(vec![m.writes.get() + index]);
        assert_eq!(m.call(RESTORE), Err(RolledBack));
        assert_eq!(*m.values.borrow(), preset);
        assert_eq!(fs::read(m.path()).unwrap(), saved);
        m.call(RESTORE).unwrap();
        assert_eq!(*m.values.borrow(), original);
    }
}

#[test]
fn rollback_failure_preserves_original_and_recovery_can_be_retried() {
    let m = Mock::new();
    let before = m.values.borrow().clone();
    m.fail.replace(vec![3, 4]);
    assert_eq!(m.call(APPLY), Err(Incomplete));
    assert!(m.path().is_file());
    assert_ne!(*m.values.borrow(), before);
    m.call(RESTORE).unwrap();
    assert_eq!(*m.values.borrow(), before);
}

#[test]
fn readback_mismatch_preserves_external_value_and_backup() {
    let m = Mock::new();
    m.altered.set(Some(Game));
    assert_eq!(m.call(APPLY), Err(Incomplete));
    assert_eq!(m.read(Game).unwrap(), Some(77));
    assert_eq!(m.read(Delay(ID)).unwrap(), None);
    assert!(m.path().is_file());
}

#[test]
fn restore_does_not_touch_new_adapters_or_custom_values() {
    let m = Mock::new();
    m.call(APPLY).unwrap();
    m.values.borrow_mut().extend([
        (Ack(OTHER), Some(20)),
        (Delay(OTHER), Some(1)),
        (Game, Some(3)),
    ]);
    let status = m.call(STATUS).unwrap()["status"].clone();
    assert_eq!(status["skipped"], 1);
    assert_eq!(status["tcpAckFreq"], "mixed");
    let result = m.call(RESTORE).unwrap();
    assert_eq!(result["partial"], true);
    assert_eq!(result["changes"], 5);
    assert_eq!(m.read(Game).unwrap(), Some(3));
    assert_eq!(m.read(Ack(OTHER)).unwrap(), Some(20));
    assert_eq!(m.read(Delay(OTHER)).unwrap(), Some(1));
    assert_eq!(m.call(RESTORE), Err(NoChanges));
    assert!(m.path().is_file());
}

#[test]
fn removed_adapter_retains_backup_and_returns_for_later_recovery() {
    let m = Mock::new();
    m.values
        .borrow_mut()
        .extend([(Ack(OTHER), Some(3)), (Delay(OTHER), None)]);
    m.call(APPLY).unwrap();
    m.values.borrow_mut().remove(&Ack(OTHER));
    m.values.borrow_mut().remove(&Delay(OTHER));
    assert_eq!(m.call(STATUS).unwrap()["status"]["missing"], 1);
    assert_eq!(m.call(RESTORE).unwrap()["partial"], true);
    m.values
        .borrow_mut()
        .extend([(Ack(OTHER), Some(1)), (Delay(OTHER), Some(1))]);
    assert_eq!(m.call(RESTORE).unwrap()["partial"], false);
    assert_eq!(m.read(Ack(OTHER)).unwrap(), Some(3));
    assert!(!m.path().exists());
}

#[test]
fn legacy_tcp_is_validated_and_kept_while_only_recorded_values_change() {
    let m = Mock::new();
    let mut old = m.legacy();
    old.as_object_mut().unwrap().remove("gpuPriority");
    old["tcp"] =
        json!({"autoTuning":"normal","congestionProvider":"ctcp","ecn":"enabled","rss":"disabled"});
    let bytes = old.to_string();
    fs::write(m.path(), &bytes).unwrap();
    m.preset();
    let ui = m.call(STATUS).unwrap()["status"].clone();
    assert_eq!(ui["backup"], "legacy");
    assert_eq!(ui["legacyTcp"]["rss"], "disabled");
    assert_eq!(ui["unrecorded"], true);
    assert!(!ui.to_string().contains(&ID.to_string()));
    let result = m.call(RESTORE).unwrap();
    assert_eq!(result["partial"], true);
    assert_eq!(result["retained"], true);
    assert_eq!(result["changes"], 5);
    assert_eq!(m.read(Gpu).unwrap(), Gpu.preset());
    assert_eq!(m.read(Ack(ID)).unwrap(), Some(2));
    assert_eq!(m.read(Delay(ID)).unwrap(), None);
    assert_eq!(fs::read_to_string(m.path()).unwrap(), bytes);
    assert!(m.confirmations.borrow()[0].contains("1.x"));
    assert_eq!(m.call(APPLY), Err(Exists));
}

#[test]
fn old_files_cannot_introduce_untrusted_values_paths_or_ambiguous_sources() {
    let m = Mock::new();
    let valid = m.legacy().to_string();
    let base = format!(r"HKEY_LOCAL_MACHINE\{}", Ack(ID).key()).replace('\\', r"\\");
    let entries = valid
        .split_once(r#""perInterface":{"#)
        .unwrap()
        .1
        .split_once("},")
        .unwrap()
        .0;
    let duplicate = valid.replacen(entries, &format!("{entries},{entries}"), 1);
    let mut invalid = vec![
        valid.replace(&base, "HKCU"),
        valid.replace(&base, &format!(r"{base}\\Subkey")),
        valid.replace(
            &base,
            &format!(r"HKLM\\{}", INTERFACES.replace('\\', r"\\")),
        ),
        valid.replace(&ID.to_string(), &OTHER.to_string()),
        valid.replace("0x2", "0x100000000"),
        valid.replace("0x2", "2 & echo"),
        valid.replace("0x2", "+2"),
        valid.replace("0x2", "256"),
        valid.replace(r#""gpuPriority":"4""#, r#""gpuPriority":null"#),
        valid.replace(r#""gamePriority":"未设置""#, r#""gamePriority":"-1""#),
        duplicate.clone(),
        duplicate.replacen("HKEY_LOCAL_MACHINE", "HKLM", 1),
        "{}".into(),
        "x".repeat(LIMIT as usize + 1),
    ];
    let mut tcp = m.legacy();
    tcp["tcp"] =
        json!({"autoTuning":"normal","congestionProvider":"cubic","ecn":"enabled","rss":"unknown"});
    invalid.push(tcp.to_string());
    m.preset();
    for text in invalid {
        assert_ne!(text, valid);
        fs::write(m.path(), &text).unwrap();
        for action in [RESTORE, APPLY] {
            assert!(m.call(action).is_err());
        }
        assert_eq!(fs::read_to_string(m.path()).unwrap(), text);
    }
    assert_eq!(m.writes.get(), 0);
    assert!(m.confirmations.borrow().is_empty());
}
