//! A short-lived key stays in the native process. Optional persistence is per-user Windows DPAPI.
//! The old Electron safeStorage account file is never opened or converted.
use crate::{Result, http};
use nmodm_engines::files;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};
use zeroize::{Zeroize, Zeroizing};

const UNAVAILABLE: &str =
    "Secure storage unavailable. Choose this session only / 加密存储不可用，请选择仅本次连接";
const UNREADABLE: &str = "Windows cannot read the saved Nexus account. Retry or reconnect without signing out / Windows 无法读取已保存的 Nexus 账户，可重试或直接重新连接";
const BAD: &str = "Invalid Nexus API key / Nexus 密钥无效";
const EXPIRED: &str = "Connection expired. Reconnect to Nexus / 本次连接已过期，请重新连接 Nexus";
const SIZE: u64 = 16384;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    key: String,
    name: String,
    premium: bool,
}
impl Drop for Saved {
    fn drop(&mut self) {
        self.key.zeroize()
    }
}
/// Opaque, memory-only identity for a single accepted login. Account details
/// never contribute to its value. It deliberately has no logging or IPC format.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct AccountGeneration(uuid::Uuid);

struct Session {
    root: PathBuf,
    account: Saved,
    remembered: bool,
    generation: AccountGeneration,
}
impl Session {
    fn user(&self) -> Value {
        json!({"name":self.account.name,"premium":self.account.premium,"remembered":self.remembered})
    }
}
static ACTIVE: Mutex<Option<Session>> = Mutex::new(None);
struct Candidate {
    id: u32,
    created: Instant,
    session: Session,
}
// Never send a key back to the webview. An unfinished connection may neither
// replace the current identity nor alter the persisted record.
static NEXT: AtomicU32 = AtomicU32::new(1);
static PENDING: Mutex<Option<Candidate>> = Mutex::new(None);
fn path(root: &Path) -> PathBuf {
    root.join("nexus-account-v2.dpapi")
}

#[cfg(windows)]
fn crypt(input: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    if input.is_empty() || input.len() as u64 > SIZE {
        return Err(UNAVAILABLE.into());
    }
    let source = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_ptr().cast_mut(),
    };
    let context = b"Nmodm:personal Nexus session:v2";
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: context.len() as u32,
        pbData: context.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: source and entropy are live read-only buffers with checked lengths.
    // DPAPI allocates the output on success. Copy it once, wipe it, then release with LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &source,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &source,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(UNAVAILABLE.into());
        }
        let data = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = if data.is_empty() || data.len() as u64 > SIZE {
            Err(UNAVAILABLE.into())
        } else {
            Ok(Zeroizing::new(data.to_vec()))
        };
        data.zeroize();
        LocalFree(output.pbData.cast());
        result
    }
}
#[cfg(not(windows))]
fn crypt(_: &[u8], _: bool) -> Result<Zeroizing<Vec<u8>>> {
    Err(UNAVAILABLE.into())
}
pub(crate) fn valid(key: &str) -> bool {
    (10..=512).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic())
}
fn load(root: &Path) -> Result<Option<Session>> {
    let file = path(root);
    if files::inspect(&file)?.is_none() {
        return Ok(None);
    }
    let data = files::read(&file, SIZE).map_err(|_| UNREADABLE)?;
    let plain = crypt(&data, false).map_err(|_| UNREADABLE)?;
    let account: Saved = serde_json::from_slice(&plain).map_err(|_| UNREADABLE)?;
    if !valid(&account.key)
        || account.name.is_empty()
        || account.name.chars().count() > 100
        || account.name.contains(char::is_control)
        || account.name.contains(&account.key)
    {
        return Err(UNREADABLE.into());
    }
    Ok(Some(Session {
        root: root.to_owned(),
        account,
        remembered: true,
        generation: AccountGeneration(uuid::Uuid::new_v4()),
    }))
}
fn with_session<T>(root: &Path, f: impl FnOnce(Option<&Session>) -> Result<T>) -> Result<T> {
    let mut active = ACTIVE.lock().map_err(|_| UNREADABLE)?;
    if active.as_ref().is_none_or(|s| s.root != root) {
        *active = None;
        *active = load(root)?;
    }
    f(active.as_ref())
}
pub fn session(root: &Path) -> Result<Value> {
    with_session(root, |s| {
        Ok(json!({"user":s.map(Session::user),"sso":crate::sso::configured()}))
    })
}
/// An unreadable or absent account must not authorize a background request.
pub fn account_generation(root: &Path) -> Option<AccountGeneration> {
    let mut active = ACTIVE.lock().ok()?;
    if active.is_none() {
        *active = load(root).ok()?;
    }
    active
        .as_ref()
        .filter(|session| session.root == root)
        .map(|session| session.generation)
}
pub fn key(root: &Path, one_time: &Value) -> Result<Zeroizing<String>> {
    if let Some(s) = one_time.as_str().filter(|s| !s.is_empty()) {
        if !valid(s) {
            return Err(BAD.into());
        }
        return Ok(Zeroizing::new(s.to_string()));
    }
    with_session(root, |s| {
        s.map(|v| Zeroizing::new(v.account.key.clone()))
            .ok_or_else(|| "Connect Nexus Mods first / 请先连接 Nexus Mods".into())
    })
}
pub(crate) fn direct_key_with(
    root: &Path,
    one_time: &Value,
    validate: impl FnOnce(&str) -> Result<http::Identity>,
) -> Result<Zeroizing<String>> {
    const MANUAL: &str = "Use the website for this account / 当前账户请使用网页下载";
    if one_time.as_str().is_some_and(|s| !s.is_empty()) {
        let token = key(root, one_time)?;
        let user = validate(&token)?;
        if !user.is_premium {
            return Err(MANUAL.into());
        }
        return Ok(token);
    }
    with_session(root, |s| {
        let user = s.ok_or("Connect Nexus Mods first / 请先连接 Nexus Mods")?;
        if !user.account.premium {
            return Err(MANUAL.into());
        }
        Ok(Zeroizing::new(user.account.key.clone()))
    })
}
fn clear(root: &Path) -> Result<()> {
    let target = path(root);
    if let Some(info) = files::inspect(&target)? {
        if !info.is_file() {
            return Err(files::invalid_path(&target));
        }
        std::fs::remove_file(&target)
            .map_err(|_| "Cannot clear saved account / 无法清除已保存账户")?;
    }
    Ok(())
}
fn save(root: &Path, account: &Saved) -> Result<()> {
    let bytes = Zeroizing::new(serde_json::to_vec(account).map_err(|_| UNAVAILABLE)?);
    let sealed = crypt(&bytes, true)?;
    files::write_atomic(&path(root), &sealed, true)
}
fn begin_with(
    root: &Path,
    token: &Value,
    remember: &Value,
    validate: impl FnOnce(&str) -> Result<http::Identity>,
) -> Result<Value> {
    let token = token.as_str().filter(|t| valid(t)).ok_or(BAD)?;
    let remember = remember.as_bool().ok_or(BAD)?;
    let data = validate(token)?;
    stage_verified(root, token, remember, data)
}
pub(crate) fn stage_verified(
    root: &Path,
    token: &str,
    remember: bool,
    data: http::Identity,
) -> Result<Value> {
    if !valid(token) {
        return Err(BAD.into());
    }
    let name = Some(data.name.trim())
        .filter(|s| !s.is_empty() && !s.contains(char::is_control) && !s.contains(token))
        .ok_or("Nexus account unavailable / Nexus 账户不可用")?;
    let account = Saved {
        key: token.to_owned(),
        name: name.chars().take(100).collect(),
        premium: data.is_premium,
    };
    let session = Session {
        root: root.to_owned(),
        account,
        remembered: remember,
        generation: AccountGeneration(uuid::Uuid::new_v4()),
    };
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let result = json!({"id":id,"user":session.user()});
    *PENDING.lock().map_err(|_| UNREADABLE)? = Some(Candidate {
        id,
        created: Instant::now(),
        session,
    });
    Ok(result)
}
pub fn begin(root: &Path, token: &Value, remember: &Value) -> Result<Value> {
    begin_with(root, token, remember, |token| {
        http::identity(&http::client()?, token)
    })
}
pub fn finish(root: &Path, id: &Value, accept: &Value) -> Result<Value> {
    let accept = accept.as_bool().ok_or(EXPIRED)?;
    let mut pending = PENDING.lock().map_err(|_| UNREADABLE)?;
    let candidate = pending.as_ref().ok_or(EXPIRED)?;
    if id.as_u64() != Some(u64::from(candidate.id)) || candidate.session.root != root {
        return Err(EXPIRED.into());
    }
    let candidate = pending.take().ok_or(EXPIRED)?;
    if !accept {
        return Ok(Value::Null);
    }
    if candidate.created.elapsed() > Duration::from_secs(120) {
        return Err(EXPIRED.into());
    }
    let session = candidate.session;
    let mut active = ACTIVE.lock().map_err(|_| UNREADABLE)?;
    // Session-only sign-in must work on a different PC even when it cannot
    // decrypt a saved account. Only an explicit sign-out removes that record.
    if session.remembered {
        save(root, &session.account)?
    }
    let user = session.user();
    *active = Some(session);
    Ok(user)
}
pub fn connect(root: &Path, token: &Value, remember: &Value) -> Result<Value> {
    let pending = begin(root, token, remember)?;
    finish(root, &pending["id"], &Value::Bool(true))
}
pub fn logout(root: &Path) -> Result<Value> {
    let mut pending = PENDING.lock().map_err(|_| UNREADABLE)?;
    *pending = None;
    let mut active = ACTIVE.lock().map_err(|_| UNREADABLE)?;
    clear(root)?;
    *active = None;
    Ok(Value::Bool(true))
}
#[cfg(test)]
pub(crate) static SERIAL: Mutex<()> = Mutex::new(());
#[cfg(test)]
mod tests {
    use super::*;
    fn stage(root: &Path, name: &str, remember: bool) -> Value {
        let token = format!("fake-fixture-token-{name}");
        let pending = begin_with(root, &json!(token), &json!(remember), |_| {
            Ok(http::Identity {
                name: name.to_owned(),
                is_premium: false,
            })
        })
        .unwrap();
        assert!(!pending.to_string().contains(&token));
        pending["id"].clone()
    }
    #[test]
    fn generation_is_bound_to_the_accepted_session_including_same_user_reconnects() {
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(account_generation(root).is_none());
        finish(root, &stage(root, "existing", false), &json!(true)).unwrap();
        let initial = account_generation(root).unwrap();
        assert!(account_generation(&root.join("unrelated")).is_none());
        let pending = stage(root, "replacement", false);
        assert!(account_generation(root) == Some(initial));
        finish(root, &pending, &json!(false)).unwrap();
        assert!(account_generation(root) == Some(initial));
        finish(root, &stage(root, "existing", false), &json!(true)).unwrap();
        let reconnected = account_generation(root).unwrap();
        assert!(reconnected != initial);
        finish(root, &stage(root, "replacement", false), &json!(true)).unwrap();
        assert!(account_generation(root).unwrap() != reconnected);
        logout(root).unwrap();
        assert!(account_generation(root).is_none());
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
    }
    #[test]
    fn cancelled_expired_or_unvalidated_reconnects_cannot_displace_a_session() {
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        finish(root, &stage(root, "existing", false), &json!(true)).unwrap();
        let failed = begin_with(
            root,
            &json!("fake-fixture-token-invalid"),
            &json!(false),
            |_| Err("HTTP 401".into()),
        );
        assert_eq!(failed.unwrap_err(), "HTTP 401");
        let reflected = begin_with(
            root,
            &json!("fake-fixture-token-reflected"),
            &json!(true),
            |t| {
                Ok(http::Identity {
                    name: t.to_owned(),
                    is_premium: false,
                })
            },
        );
        assert!(!reflected.unwrap_err().contains("fake-fixture"));
        let canceled = stage(root, "replacement", true);
        assert_eq!(finish(root, &canceled, &json!(false)).unwrap(), Value::Null);
        assert!(finish(root, &canceled, &json!(true)).is_err());
        let expired = stage(root, "replacement", true);
        PENDING.lock().unwrap().as_mut().unwrap().created -= Duration::from_secs(180);
        assert!(finish(root, &expired, &json!(true)).is_err());
        let discarded = stage(root, "older", false);
        let newest = stage(root, "newer", false);
        assert!(finish(root, &discarded, &json!(true)).is_err());
        assert!(finish(&root.join("unrelated"), &newest, &json!(true)).is_err());
        assert_eq!(session(root).unwrap()["user"]["name"], "existing");
        assert!(!path(root).exists());
        logout(root).unwrap();
        assert!(finish(root, &newest, &json!(true)).is_err());
    }
    #[test]
    fn standard_or_invalid_accounts_do_not_issue_direct_download_credentials() {
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let one_time = json!("synthetic-fixture-token");
        let standard = |_: &str| {
            Ok(http::Identity {
                name: "demo".into(),
                is_premium: false,
            })
        };
        assert!(direct_key_with(root, &one_time, standard).is_err());
        assert!(direct_key_with(root, &one_time, |_| Err("HTTP 401".into())).is_err());
        assert!(direct_key_with(root, &json!("bad"), |_| panic!("invalid key")).is_err());
        finish(root, &stage(root, "standard", false), &json!(true)).unwrap();
        assert!(direct_key_with(root, &Value::Null, |_| panic!("unexpected request")).is_err());
        assert!(
            direct_key_with(root, &one_time, |_| Ok(http::Identity {
                name: "demo".into(),
                is_premium: true
            }))
            .is_ok()
        );
        assert_eq!(session(root).unwrap()["user"]["name"], "standard");
        assert!(!path(root).exists());
        logout(root).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn dpapi_failure_keeps_original_bytes_through_cancel_and_session_only_reconnect() {
        use std::os::windows::fs::OpenOptionsExt;
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let legacy = root.join("nexus.account");
        std::fs::write(&legacy, b"legacy synthetic marker").unwrap();
        let locked = std::fs::OpenOptions::new()
            .share_mode(0)
            .read(true)
            .open(&legacy)
            .unwrap();
        finish(root, &stage(root, "original", true), &json!(true)).unwrap();
        let file = path(root);
        let original = std::fs::read(&file).unwrap();
        // Ciphertext that the current Windows account cannot decrypt.
        let sealed = crypt(b"non-account fixture", true).unwrap();
        let mut invalid = sealed.to_vec();
        let i = invalid.len() / 2;
        invalid[i] ^= 1;
        assert!(crypt(&invalid, false).is_err());
        std::fs::write(&file, &invalid).unwrap();
        *ACTIVE.lock().unwrap() = None;
        assert_eq!(session(root).unwrap_err(), UNREADABLE);
        assert!(key(root, &Value::Null).is_err());
        let pending = stage(root, "replacement", true);
        assert_eq!(finish(root, &pending, &json!(false)).unwrap(), Value::Null);
        assert_eq!(std::fs::read(&file).unwrap(), invalid);
        finish(root, &stage(root, "temporary", false), &json!(true)).unwrap();
        assert_eq!(session(root).unwrap()["user"]["remembered"], false);
        assert_eq!(std::fs::read(&file).unwrap(), invalid);
        *ACTIVE.lock().unwrap() = None;
        std::fs::write(&file, &original).unwrap();
        assert_eq!(session(root).unwrap()["user"]["name"], "original");
        logout(root).unwrap();
        drop(locked);
        assert_eq!(std::fs::read(legacy).unwrap(), b"legacy synthetic marker");
    }
    #[cfg(windows)]
    #[test]
    fn blocked_atomic_replacement_retains_old_ciphertext_and_session_until_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        finish(root, &stage(root, "original", true), &json!(true)).unwrap();
        let file = path(root);
        let original = std::fs::read(&file).unwrap();
        let canceled = stage(root, "replacement", true);
        finish(root, &canceled, &json!(false)).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), original);
        // Deny FILE_SHARE_DELETE so Windows rejects the staged file's rename.
        let guard = std::fs::OpenOptions::new()
            .share_mode(1)
            .read(true)
            .open(&file)
            .unwrap();
        let id = stage(root, "replacement", true);
        let before = account_generation(root).unwrap();
        let error = finish(root, &id, &json!(true)).unwrap_err();
        assert!(error.contains("Cannot write") && !error.contains("fake-fixture"));
        assert!(logout(root).is_err());
        assert!(account_generation(root) == Some(before));
        assert_eq!(session(root).unwrap()["user"]["name"], "original");
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
        drop(guard);
        assert_eq!(std::fs::read(&file).unwrap(), original);
        *ACTIVE.lock().unwrap() = None;
        assert!(account_generation(root).unwrap() != before);
        assert_eq!(session(root).unwrap()["user"]["name"], "original");
        assert!(finish(root, &id, &json!(true)).is_err());
        finish(root, &stage(root, "replacement", true), &json!(true)).unwrap();
        *ACTIVE.lock().unwrap() = None;
        assert_eq!(session(root).unwrap()["user"]["name"], "replacement");
        logout(root).unwrap();
    }
    #[test]
    fn legacy_account_is_never_opened_or_altered_even_on_logout() {
        let _serial = SERIAL.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let legacy = root.join("nexus.account");
        std::fs::write(&legacy, b"legacy synthetic marker").unwrap();
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
        }
        let exclusive = options.open(&legacy).unwrap();
        assert_eq!(
            session(root).unwrap(),
            json!({"user":null,"sso":crate::sso::configured()})
        );
        assert!(key(root, &Value::Null).is_err());
        logout(root).unwrap();
        drop(exclusive);
        assert_eq!(std::fs::read(legacy).unwrap(), b"legacy synthetic marker");
        assert!(!path(root).exists());
    }
    #[test]
    fn invalid_input_does_not_send_a_request_or_echo_secret() {
        let _serial = SERIAL.lock().unwrap();
        let root = tempfile::tempdir().unwrap();
        for value in ["a", "fake\r\n-key-credentials", ".invalid token."] {
            let err = connect(root.path(), &json!(value), &json!(true)).unwrap_err();
            assert_eq!(err, BAD)
        }
        assert!(session(root.path()).unwrap()["user"].is_null());
        assert!(!path(root.path()).exists());
    }
    #[cfg(windows)]
    #[test]
    fn synthetic_only_dpapi_round_trip_refuses_changed_ciphertext() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let account = Saved {
            key: "synthetic-fixture-placeholder".into(),
            name: "fixture".into(),
            premium: false,
        };
        save(root, &account).unwrap();
        let file = path(root);
        let mut bytes = std::fs::read(&file).unwrap();
        assert!(
            !bytes
                .windows(account.key.len())
                .any(|s| s == account.key.as_bytes())
        );
        let s = load(root).unwrap().unwrap();
        assert!(s.account.key == account.key);
        assert!(s.user().get("key").is_none());
        let index = bytes.len() / 2;
        bytes[index] ^= 1;
        std::fs::write(file, bytes).unwrap();
        assert!(load(root).is_err());
        clear(root).unwrap();
        assert!(load(root).unwrap().is_none())
    }
}
