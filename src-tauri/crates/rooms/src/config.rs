use crate::INVALID;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use nmodm_engines::files;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr},
};
use url::Url;

pub const ENCRYPTION:&str="This version requires encrypted rooms. Ask the host for a new encrypted invite. / 当前版本仅支持加密房间，请让房主开启加密后重新分享";
pub const BAD_NAME: &str = "Choose a valid room name / 房间名无效，请避免路径字符及设备名";
const BAD_CODE: &str = "Invalid ESR invitation / ESR 房间码无效";
pub const DEFAULT_SERVER: &str = "tcp://public.easytier.top:11010";
// Public relay identifiers retained from the existing renderer. No DNS lookups on load or import.
pub const SERVERS: [(&str, &str); 9] = [
    ("gz1", "tcp://gz.minebg.top:11010"),
    ("sz1", "tcp://119.23.65.180:11010"),
    ("sz2", "tcp://39.108.52.138:11010"),
    ("sh1", "tcp://sh.993555.xyz:11010"),
    ("hk1", "tcp://et-hk.clickor.click:11010"),
    ("sy1", "tcp://mc.yqst.top:11010"),
    ("sh2", "tcp://ramon2009.dpdns.org:11010"),
    ("hk2", "tcp://96.9.229.212:11010"),
    ("us1", "tcp://38.147.105.194:11010"),
];
const CITIES: [(&str, &str); 8] = [
    ("广州", SERVERS[0].1),
    ("深圳", SERVERS[1].1),
    ("合肥", "tcp://ah.nkbpal.cn:11010"),
    ("深圳", SERVERS[2].1),
    ("武汉", "tcp://8.148.29.206:11010"),
    ("宿迁", "tcp://turn.js.629957.xyz:11012"),
    ("上海", SERVERS[3].1),
    ("香港", SERVERS[4].1),
];

pub fn valid_text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty()
        && value.trim() == value
        && value.encode_utf16().count() <= limit
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202A}'..='\u{202E}'|'\u{2066}'..='\u{2069}'))
}

pub fn room_name(value: &str) -> Result<()> {
    ensure!(
        valid_text(value, 250) && files::safe_name(value) && !value.contains('~'),
        BAD_NAME
    );
    Ok(())
}

fn valid_peer(peer: &str) -> bool {
    if !valid_text(peer, 512)
        || peer.contains(['@', '\\', '?', '#', '%'])
        || peer.chars().any(char::is_whitespace)
    {
        return false;
    }
    let Ok(url) = Url::parse(peer) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if !matches!(url.scheme(), "tcp" | "udp" | "quic" | "wg" | "ws" | "wss")
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || !url.port_or_known_default().is_some_and(|n| n > 0)
    {
        return false;
    }
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        return !ip.is_loopback()
            && !ip.is_unspecified()
            && !ip.is_multicast()
            && !matches!(ip,IpAddr::V4(v4) if v4.is_broadcast()||v4.is_link_local());
    }
    !host.eq_ignore_ascii_case("localhost")
        && host.len() <= 253
        && host.split('.').all(|part| {
            !part.is_empty()
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.len() <= 63
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub network_name: String,
    pub machine_id: String,
    pub network_secret: String,
    pub use_dhcp: bool,
    pub peer_ip: String,
    pub encryption: bool,
    pub ipv6: bool,
    pub latency_first: bool,
    pub multi_thread: bool,
    pub winip_broadcast: bool,
    pub auto_metric: bool,
    pub kcp_proxy: bool,
    pub quic_proxy: bool,
    pub smoltcp: bool,
    pub compression: bool,
    pub tcp_listen: bool,
    pub public_servers: Vec<String>,
    pub custom_peers: Vec<String>,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            network_name: "nmodm-room".into(),
            machine_id: String::new(),
            network_secret: String::new(),
            use_dhcp: true,
            peer_ip: String::new(),
            encryption: true,
            ipv6: true,
            latency_first: true,
            multi_thread: true,
            winip_broadcast: false,
            auto_metric: false,
            kcp_proxy: true,
            quic_proxy: true,
            smoltcp: false,
            compression: false,
            tcp_listen: false,
            public_servers: Vec::new(),
            custom_peers: Vec::new(),
        }
    }
}

impl Config {
    pub fn input(v: &Value) -> Result<Self> {
        let required = [
            "networkName",
            "machineId",
            "networkSecret",
            "peerIp",
            "useDhcp",
            "encryption",
            "ipv6",
            "latencyFirst",
            "multiThread",
            "winipBroadcast",
            "autoMetric",
            "kcpProxy",
            "quicProxy",
            "smoltcp",
            "compression",
            "tcpListen",
            "publicServers",
        ];
        ensure!(required.iter().all(|key| v.get(*key).is_some()), INVALID);
        let config = Self::load(v)?;
        config.validate(true)?;
        Ok(config)
    }
    pub fn load(v: &Value) -> Result<Self> {
        ensure!(v.is_object(), INVALID);
        let config: Self = serde_json::from_value(v.clone()).context(INVALID)?;
        config.validate(false)?;
        Ok(config)
    }
    pub fn validate(&self, active: bool) -> Result<()> {
        if active || !self.network_name.is_empty() {
            room_name(&self.network_name)?;
        }
        if active {
            ensure!(self.encryption, ENCRYPTION);
        }
        if active || !self.network_secret.is_empty() {
            ensure!(
                valid_text(&self.network_secret, 256),
                "Enter a room password without control characters / 请输入不含控制字符的房间密码"
            );
        }
        if !self.machine_id.is_empty() {
            ensure!(
                valid_text(&self.machine_id, 63),
                "Choose a shorter player name / 请使用长度不超过 63 的玩家名"
            );
        }
        ensure!(self.peer_ip.len() <= 32, INVALID);
        if !self.use_dhcp && (active || !self.peer_ip.is_empty()) {
            let ip = self
                .peer_ip
                .parse::<Ipv4Addr>()
                .context("Invalid IPv4 address / IPv4 地址无效")?;
            ensure!(
                !ip.is_unspecified()
                    && !ip.is_loopback()
                    && !ip.is_multicast()
                    && !ip.is_broadcast()
                    && !ip.is_link_local()
                    && ip.octets()[0] != 0,
                INVALID
            );
        }
        let mut seen = HashSet::new();
        ensure!(
            self.public_servers.len() <= SERVERS.len()
                && self.custom_peers.len() <= 32
                && self
                    .public_servers
                    .iter()
                    .all(|id| seen.insert(id) && SERVERS.iter().any(|(k, _)| id == k))
                && self
                    .custom_peers
                    .iter()
                    .all(|uri| seen.insert(uri) && valid_peer(uri)),
            "Invalid relay selection or custom endpoint / 中继选择或自定义节点无效"
        );
        Ok(())
    }

    fn add_server(&mut self, uri: &str) {
        if uri == DEFAULT_SERVER {
            return;
        }
        if let Some((id, _)) = SERVERS.iter().find(|(_, host)| *host == uri) {
            if !self.public_servers.iter().any(|s| s == id) {
                self.public_servers.push((*id).to_owned());
            }
        } else if !self.custom_peers.iter().any(|s| s == uri) {
            self.custom_peers.push(uri.to_owned());
        }
    }

    fn endpoints(&self) -> Vec<&str> {
        let mut peers: Vec<&str> = self.custom_peers.iter().map(String::as_str).collect();
        for id in &self.public_servers {
            if let Some((_, uri)) = SERVERS.iter().find(|(k, _)| k == id) {
                if !peers.contains(uri) {
                    peers.push(uri);
                }
            }
        }
        if peers.is_empty() {
            peers.push(DEFAULT_SERVER);
        }
        peers
    }
    pub fn legacy(raw: &Value) -> Result<Self> {
        ensure!(raw.is_object(), INVALID);
        let mut config = Self::load(raw)?;
        macro_rules! value {
            ($field:ident,$key:expr) => {
                if let Some(value) = raw.get($key) {
                    config.$field = serde_json::from_value(value.clone()).context(INVALID)?;
                }
            };
        }
        value!(network_name, "network_name");
        value!(network_secret, "network_secret");
        value!(machine_id, "hostname");
        value!(use_dhcp, "dhcp");
        value!(peer_ip, "ipv4");
        value!(latency_first, "latency_first");
        value!(multi_thread, "multi_thread");
        value!(kcp_proxy, "enable_kcp_proxy");
        value!(quic_proxy, "enable_quic_proxy");
        value!(smoltcp, "use_smoltcp");
        value!(compression, "enable_compression");
        value!(tcp_listen, "tcp_listen");
        if let Some(value) = raw.get("enable_encryption") {
            config.encryption = value.as_bool().context(INVALID)?;
        } else if let Some(value) = raw.get("disable_encryption") {
            config.encryption = !value.as_bool().context(INVALID)?;
        }
        if let Some(value) = raw.get("disable_ipv6") {
            config.ipv6 = !value.as_bool().context(INVALID)?;
        }
        if let Some(value) = raw.pointer("/network_optimization/winip_broadcast") {
            config.winip_broadcast = value.as_bool().context(INVALID)?;
        }
        if let Some(value) = raw.pointer("/network_optimization/auto_metric") {
            config.auto_metric = value.as_bool().context(INVALID)?;
        }
        if let Some(peers) = raw.get("peers") {
            let peers = peers.as_array().context(INVALID)?;
            ensure!(peers.len() <= 48, INVALID);
            for uri in peers {
                config.add_server(uri.as_str().context(INVALID)?);
            }
        }
        config.validate(false)?;
        Ok(config)
    }

    pub fn mirror(&self) -> Value {
        let mut peers = vec![DEFAULT_SERVER];
        for uri in self.endpoints() {
            if !peers.contains(&uri) {
                peers.push(uri);
            }
        }
        let mut out = json!({
            "network_name":self.network_name,"network_secret":self.network_secret,"hostname":self.machine_id,
            "dhcp":self.use_dhcp,"peers":peers,"enable_encryption":self.encryption,"disable_encryption":!self.encryption,
            "disable_ipv6":!self.ipv6,"latency_first":self.latency_first,"multi_thread":self.multi_thread,
            "enable_kcp_proxy":self.kcp_proxy,"enable_quic_proxy":self.quic_proxy,
            "use_smoltcp":self.smoltcp,"enable_compression":self.compression,"tcp_listen":self.tcp_listen,
            "network_optimization":{"winip_broadcast":self.winip_broadcast,"auto_metric":self.auto_metric}
        });
        if !self.use_dhcp {
            out["ipv4"] = json!(self.peer_ip);
        }
        out
    }

    pub fn from_code(code: &str, player: &str) -> Result<Self> {
        ensure!(code.len() <= 8192 && valid_text(player, 63), BAD_CODE);
        let bytes = STANDARD
            .decode(code.strip_prefix("ESR://").context(BAD_CODE)?)
            .context(BAD_CODE)?;
        let raw: Value = serde_json::from_slice(&bytes).context(BAD_CODE)?;
        let read = |a: &str, b: &str| {
            raw.get(a)
                .or_else(|| raw.get(b))
                .and_then(Value::as_str)
                .context(BAD_CODE)
        };
        let flag = |a: &str, default: bool| match raw.get(a) {
            None => Ok(default),
            Some(v) => v.as_bool().context(BAD_CODE),
        };
        let ip = match raw.get("i") {
            None => "",
            Some(v) => v.as_str().context(BAD_CODE)?,
        };
        let mut config = Self {
            network_name: read("n", "network_name")?.into(),
            network_secret: read("s", "network_secret")?.into(),
            machine_id: player.into(),
            peer_ip: ip.into(),
            use_dhcp: ip.is_empty() && flag("d", true)?,
            encryption: flag("e", false)?,
            ipv6: flag("6", true)?,
            latency_first: flag("l", true)?,
            multi_thread: flag("m", true)?,
            kcp_proxy: flag("k", true)?,
            quic_proxy: flag("q", true)?,
            smoltcp: flag("u", false)?,
            compression: flag("z", true)?,
            winip_broadcast: flag("w", false)?,
            auto_metric: flag("a", false)?,
            ..Self::default()
        };
        // An invitation cannot inject an arbitrary address or shell argument. Accept published cities only.
        let cities = match raw.get("c") {
            None => vec![],
            Some(Value::String(city)) => vec![city.as_str()],
            Some(Value::Array(list)) => list
                .iter()
                .map(|v| v.as_str().context(BAD_CODE))
                .collect::<Result<Vec<_>>>()?,
            _ => anyhow::bail!(BAD_CODE),
        };
        ensure!(cities.len() <= 16, BAD_CODE);
        for city in cities {
            let (_, uri) = CITIES.iter().find(|(k, _)| *k == city).context(BAD_CODE)?;
            config.add_server(uri);
        }
        // Legacy city labels are lossy (e.g. two Shenzhen public relays).
        // Native clients may additionally send only known relay IDs, never endpoint strings.
        if let Some(ids) = raw.get("nmodmRelays") {
            config.public_servers = serde_json::from_value(ids.clone()).context(BAD_CODE)?;
        }
        config.validate(true)?;
        Ok(config)
    }

    pub fn share(&self) -> Result<String> {
        self.validate(true)?;
        // Invitations intentionally omit the local machine name, static addresses and custom relay URIs.
        let mut raw = json!({"n":self.network_name,"s":self.network_secret,"e":true,
            "6":self.ipv6,"l":self.latency_first,"m":self.multi_thread,"k":self.kcp_proxy,
            "q":self.quic_proxy,"u":self.smoltcp,"z":self.compression,"w":false,"a":false});
        let mut cities = Vec::new();
        for uri in self.endpoints() {
            if let Some((name, _)) = CITIES.iter().find(|(_, host)| *host == uri) {
                if !cities.contains(name) {
                    cities.push(*name);
                }
            }
        }
        if !cities.is_empty() {
            raw["c"] = json!(cities);
        }
        if !self.public_servers.is_empty() {
            raw["nmodmRelays"] = json!(self.public_servers);
        }
        Ok(format!(
            "ESR://{}",
            STANDARD.encode(serde_json::to_vec(&raw).context(INVALID)?)
        ))
    }

    pub fn preview(&self) -> Result<String> {
        let mut safe = self.clone();
        safe.network_secret = "[hidden]".into();
        safe.toml(15888)
    }
    pub fn toml(&self, port: u16) -> Result<String> {
        self.validate(true)?;
        let peers = self
            .endpoints()
            .iter()
            .map(|uri| json!({"uri":uri}))
            .collect::<Vec<_>>();
        let protocol = if self.tcp_listen { "tcp" } else { "udp" };
        let mut raw = json!({
            "hostname":if self.machine_id.is_empty(){"NmodmPlayer"}else{&self.machine_id},
            "instance_name":self.network_name,"dhcp":self.use_dhcp,
            "listeners":[format!("{protocol}://0.0.0.0:11010")],
            "rpc_portal":format!("127.0.0.1:{port}"),
            "network_identity":{"network_name":self.network_name,"network_secret":self.network_secret},
            "peer":peers,
            "flags":{"enable_kcp_proxy":self.kcp_proxy,"enable_quic_proxy":self.quic_proxy,
                "latency_first":self.latency_first,"multi_thread":self.multi_thread,
                "enable_encryption":true,"enable_ipv6":self.ipv6,"use_smoltcp":self.smoltcp}
        });
        if !self.use_dhcp {
            raw["ipv4"] = json!(self.peer_ip);
        }
        if self.compression {
            raw["flags"]["data_compress_algo"] = json!(2);
        }
        toml::to_string(&raw).context(INVALID)
    }
}
