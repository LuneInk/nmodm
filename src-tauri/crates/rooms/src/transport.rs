//! No shell. The child receives only the host's fixed tool path and a local portal.
//! Do not forward raw child output: EasyTier prints its effective TOML at startup.
use crate::config::{valid_text, SERVERS};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Read,
    net::{Ipv4Addr, TcpStream, ToSocketAddrs},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{mpsc, LazyLock, Mutex},
    thread,
    time::{Duration, Instant},
};
pub const START_ERROR:&str="EasyTier could not start. Check the verified tool installation and permissions. / EasyTier 启动失败，请检查工具安装与权限";
const PEER_ERROR: &str =
    "Cannot read peers from this EasyTier session / 无法读取本次 EasyTier 会话的对端信息";
const LATENCY_ERROR: &str =
    "Save and select a listed public relay first / 请先选择列表中的公益服务器并保存";
const MAX_OUTPUT: u64 = 1024 * 1024;

pub fn command(exe: &Path) -> Result<Command> {
    let mut command = Command::new(exe);
    let dir = exe.parent().context(START_ERROR)?;
    command
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command.env_clear();
    for name in [
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramData",
        "LANG",
        "TZ",
        "HOME",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
        let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").context(START_ERROR)?)
            .join("System32");
        command.env(
            "PATH",
            std::env::join_paths([dir, &system]).context(START_ERROR)?,
        );
    }
    Ok(command)
}

#[cfg(windows)]
fn own(child: &Child) -> Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    // SAFETY: create a private unnamed, non-inheritable job without any external handles.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    ensure!(!raw.is_null(), START_ERROR);
    // SAFETY: we uniquely own the valid handle returned by CreateJobObjectW.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: arguments point to an initialized struct with the required size and the just-spawned child.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) != 0
            && AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) != 0
    };
    ensure!(ok, START_ERROR);
    Ok(job)
}

pub struct Managed {
    pub child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}
impl Managed {
    pub fn spawn(command: &mut Command) -> Result<Self> {
        let child = command.spawn().context(START_ERROR)?;
        #[cfg(windows)]
        let _job = match own(&child) {
            Ok(job) => job,
            Err(e) => {
                let mut child = child;
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        Ok(Self {
            child,
            #[cfg(windows)]
            _job,
        })
    }
}
impl Drop for Managed {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) && self.child.kill().is_ok() {
            let _ = self.child.wait();
        }
    }
}

fn peers_json(bytes: &[u8]) -> Result<Vec<Value>> {
    ensure!(bytes.len() as u64 <= MAX_OUTPUT, PEER_ERROR);
    let value: Value = serde_json::from_slice(bytes).context(PEER_ERROR)?;
    let rows = value
        .as_array()
        .or_else(|| value["peers"].as_array())
        .context(PEER_ERROR)?;
    ensure!(rows.len() <= 512, PEER_ERROR);
    let mut output = Vec::new();
    for row in rows {
        ensure!(row.is_object(), PEER_ERROR);
        let text = |keys: &[&str]| keys.iter().find_map(|&key| row[key].as_str());
        let name = text(&["hostname", "name", "node_name"])
            .filter(|s| valid_text(s, 128))
            .unwrap_or("-");
        let ip = text(&["ipv4", "ip", "virtual_ip", "cidr"])
            .and_then(|ip| ip.split('/').next())
            .filter(|s| s.parse::<Ipv4Addr>().is_ok())
            .unwrap_or("-");
        let latency = ["lat_ms", "latency_ms", "latency"]
            .iter()
            .find_map(|&key| {
                let v = &row[key];
                v.as_f64()
                    .or_else(|| v.as_str()?.parse::<f64>().ok())
                    .filter(|n| (0.0..=1_000_000.0).contains(n))
            })
            .unwrap_or_default();
        output.push(json!({"hostname":name,"ip":ip,"latency":latency}));
    }
    Ok(output)
}

pub fn peer_snapshot(cli: &Path, portal: &str) -> Result<Vec<Value>> {
    let mut cmd = command(cli)?;
    cmd.args(["-p", portal, "-o", "json", "peer", "list"])
        .stdout(Stdio::piped());
    let mut task = Managed::spawn(&mut cmd)?;
    let stdout = task.child.stdout.take().context(PEER_ERROR)?;
    let (tx, rx) = mpsc::sync_channel(1);
    let start = Instant::now();
    thread::Builder::new()
        .name("room-peers".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            if stdout.take(MAX_OUTPUT + 1).read_to_end(&mut bytes).is_ok() {
                let _ = tx.send(bytes);
            }
        })
        .context(PEER_ERROR)?;
    let bytes = rx
        .recv_timeout(Duration::from_secs(4))
        .context(PEER_ERROR)?;
    ensure!(bytes.len() as u64 <= MAX_OUTPUT, PEER_ERROR);
    loop {
        if let Some(status) = task.child.try_wait().context(PEER_ERROR)? {
            ensure!(status.success(), PEER_ERROR);
            return peers_json(&bytes);
        }
        ensure!(start.elapsed() < Duration::from_secs(5), PEER_ERROR);
        thread::sleep(Duration::from_millis(25));
    }
}

// One explicit TCP connection to a configured, built-in relay. No arbitrary host, LAN
// range, command line or caller-selected port is accepted for latency measurements.
fn allowed(address: Ipv4Addr) -> bool {
    let [a, b, _, _] = address.octets();
    !(a == 0
        || a >= 224
        || address.is_loopback()
        || address.is_link_local()
        || address.is_private()
        || address.is_documentation()
        || (a == 100 && (64..=127).contains(&b))
        || (a == 198 && matches!(b, 18 | 19))
        || (a == 192 && b == 0))
}
static LAST: LazyLock<Mutex<HashMap<&'static str, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
pub fn latency(uri: &str, selected: &[String]) -> Result<Value> {
    let (id, server) = SERVERS
        .iter()
        .find(|(id, server)| *server == uri && selected.iter().any(|v| v == *id))
        .context(LATENCY_ERROR)?;
    {
        let mut last = LAST.lock().ok().context(LATENCY_ERROR)?;
        ensure!(
            last.get(id)
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(5)),
            LATENCY_ERROR
        );
        last.insert(id, Instant::now());
    }
    let authority = server.strip_prefix("tcp://").context(LATENCY_ERROR)?;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("relay-latency".into())
        .spawn(move || {
            let Ok(mut resolved) = authority.to_socket_addrs() else {
                return;
            };
            let Some(address) = resolved
                .find(|addr| matches!(addr,std::net::SocketAddr::V4(v) if allowed(*v.ip())))
            else {
                return;
            };
            let now = Instant::now();
            if TcpStream::connect_timeout(&address, Duration::from_secs(2)).is_ok() {
                let _ = tx.send(now.elapsed().as_millis().clamp(1, 3000) as u64);
            }
        })
        .context(LATENCY_ERROR)?;
    match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(ms) => Ok(json!({"success":true,"latency":ms})),
        Err(_) => Ok(json!({"success":false,"latency":-1})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_peer_output_accepts_current_and_old_formats() {
        let peers=peers_json(br#"{"peers":[{"hostname":"test","lat_ms":"2.41","cidr":"192.0.2.7/24","unused":"omitted"},{"name":"old","latency":7}]}"#).unwrap();
        assert_eq!(
            peers[0],
            json!({"hostname":"test","ip":"192.0.2.7","latency":2.41})
        );
        assert_eq!(peers[1]["latency"], 7.0);
        assert!(peers_json(b"invalid").is_err());
        assert!(peers_json(&vec![0; MAX_OUTPUT as usize + 1]).is_err());
    }
    #[test]
    fn relay_measurement_does_not_admit_user_endpoints_or_local_addresses() {
        assert!(latency("tcp://example.invalid:11010", &["gz1".to_owned()]).is_err());
        assert!(latency(SERVERS[0].1, &[]).is_err());
        for address in [
            "127.0.0.1",
            "169.254.1.1",
            "192.168.2.1",
            "10.0.0.1",
            "100.64.0.1",
            "192.0.2.1",
        ] {
            assert!(!allowed(address.parse().unwrap()));
        }
    }
}
