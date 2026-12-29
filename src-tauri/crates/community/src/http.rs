//! No cookies or automatic redirects. Never mix authenticated requests with image/CDN traffic.
use crate::Result;
use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    header::{ACCEPT, HeaderMap, HeaderValue},
    redirect::Policy,
};
use serde_json::Value;
use std::{io::Read, time::Duration};
use url::Url;
use zeroize::Zeroizing;

const META_LIMIT: u64 = 5 << 20;
const API: &str = "https://api.nexusmods.com/";
const GITHUB: &str = "https://api.github.com/repos/me3-manager/me3-profiles/";
const VALIDATE: &str = "v1/users/validate.json";
pub(crate) const API_TIMEOUT: Duration = Duration::from_secs(18);
const POLL: Duration = Duration::from_millis(100);
pub(crate) const TRANSPORT: &str = "Remote request failed / 无法连接远程服务";
const INVALID: &str = "Invalid server response / 服务返回的数据无效";
pub fn client() -> Result<Client> {
    Client::builder()
        .https_only(true)
        .user_agent("Nmodm")
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(API_TIMEOUT)
        .build()
        .map_err(|_| TRANSPORT.into())
}
fn request(req: RequestBuilder) -> Result<Response> {
    let response = req.send().map_err(|_| TRANSPORT)?;
    check_status(response.status())?;
    Ok(response)
}
fn check_status(status: reqwest::StatusCode) -> Result<()> {
    if !status.is_success() {
        let code = status.as_u16();
        let message = match code {
            401 => "Sign in again / 请重新连接账户",
            403 => "Access denied or API quota reached / 无访问权限或已达接口限额",
            404 => "Item unavailable / 内容不可用",
            429 => "Too many requests. Try later / 访问过于频繁，请稍后再试",
            _ => "Remote request failed / 请求失败",
        };
        return Err(format!("HTTP {code} · {message}"));
    }
    Ok(())
}
fn bounded(response: Response, max: u64) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|n| n > max) {
        return Err(INVALID.into());
    }
    let mut data = Vec::new();
    response
        .take(max + 1)
        .read_to_end(&mut data)
        .map_err(|_| TRANSPORT)?;
    if data.is_empty() || data.len() as u64 > max {
        return Err(INVALID.into());
    }
    Ok(data)
}
pub fn github_tree(client: &Client) -> Result<Vec<u8>> {
    let url = format!("{GITHUB}git/trees/main?recursive=1");
    bounded(
        request(
            client
                .get(url)
                .header(ACCEPT, "application/vnd.github+json"),
        )?,
        META_LIMIT,
    )
}
fn app_version() -> &'static str {
    include_str!("../../../Cargo.toml")
        .lines()
        .find_map(|l| l.strip_prefix("version = \"")?.strip_suffix('"'))
        .unwrap_or("2.0.0")
}
fn api_headers(key: &str) -> Result<HeaderMap> {
    let mut header =
        HeaderValue::from_str(key).map_err(|_| "Invalid Nexus API key / Nexus 密钥无效")?;
    header.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert("apikey", header);
    headers.insert("application-name", HeaderValue::from_static("Nmodm"));
    headers.insert(
        "application-version",
        HeaderValue::from_static(app_version()),
    );
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    Ok(headers)
}
fn api_url(route: &str) -> Result<String> {
    if !(route.starts_with("v1/") || route == "v2/graphql")
        || route
            .bytes()
            .any(|c| !c.is_ascii_alphanumeric() && !b"/._-".contains(&c))
        || route.contains("..")
    {
        return Err(INVALID.into());
    }
    Ok(format!("{API}{route}"))
}
fn api_json<T: serde::de::DeserializeOwned>(
    client: &Client,
    key: &str,
    route: &str,
    body: Option<&Value>,
) -> Result<T> {
    let url = api_url(route)?;
    let builder = if let Some(data) = body {
        client.post(url).json(data)
    } else {
        client.get(url)
    };
    let req = builder.headers(api_headers(key)?);
    let data = Zeroizing::new(bounded(request(req)?, META_LIMIT)?);
    serde_json::from_slice(&data).map_err(|_| INVALID.into())
}
pub fn api(client: &Client, key: &str, route: &str, body: Option<&Value>) -> Result<Value> {
    api_json(client, key, route, body)
}
// The validation service may also return the key and personal information.
// Deserialize only the two attributes needed for account display and access.
#[derive(serde::Deserialize)]
pub struct Identity {
    pub name: String,
    #[serde(default)]
    pub is_premium: bool,
}
pub fn identity(client: &Client, key: &str) -> Result<Identity> {
    api_json(client, key, VALIDATE, None)
}
fn async_client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .https_only(true)
        .user_agent("Nmodm")
        .redirect(Policy::none())
        .connect_timeout(timeout.min(Duration::from_secs(10)))
        .timeout(timeout)
        .build()
        .map_err(|_| TRANSPORT.into())
}
async fn response(request: reqwest::RequestBuilder) -> Result<reqwest::Response> {
    let response = request.send().await.map_err(|_| TRANSPORT)?;
    check_status(response.status())?;
    // No range request was sent. Never accept a partial response, even if
    // neither the file listing nor the CDN advertised the full length.
    if response.status() != reqwest::StatusCode::OK
        || response
            .headers()
            .contains_key(reqwest::header::CONTENT_RANGE)
    {
        return Err(INVALID.into());
    }
    Ok(response)
}
async fn bytes(request: reqwest::RequestBuilder, limit: u64) -> Result<Zeroizing<Vec<u8>>> {
    let mut response = response(request).await?;
    if response.content_length().is_some_and(|n| n > limit) {
        return Err(INVALID.into());
    }
    let mut data = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| TRANSPORT)? {
        if (data.len() + chunk.len()) as u64 > limit {
            return Err(INVALID.into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}
async fn get_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    key: &str,
    route: &str,
) -> Result<T> {
    let request = client.get(api_url(route)?).headers(api_headers(key)?);
    let limit = if route == VALIDATE {
        128 << 10
    } else {
        META_LIMIT
    };
    let data = bytes(request, limit).await?;
    serde_json::from_slice(&data).map_err(|_| INVALID.into())
}
/// An SSO job must also be cancellable during final identity validation.
pub(crate) async fn sso_identity(key: &str) -> Result<Identity> {
    get_json(&async_client(Duration::from_secs(15))?, key, VALIDATE).await
}

/// One local executor per blocking host job. Cancelling a request drops its
/// future and the connection pool, without waiting on a stalled OS DNS lookup.
pub(crate) struct Worker<'a> {
    runtime: &'a tokio::runtime::Runtime,
    client: reqwest::Client,
}
pub(crate) fn with_worker<T>(
    timeout: Duration,
    work: impl FnOnce(&Worker<'_>) -> Result<T>,
) -> Result<T> {
    with_client(async_client(timeout)?, work)
}
fn with_client<T>(
    client: reqwest::Client,
    work: impl FnOnce(&Worker<'_>) -> Result<T>,
) -> Result<T> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| TRANSPORT)?;
    let result = work(&Worker {
        runtime: &runtime,
        client,
    });
    runtime.shutdown_background();
    result
}
#[cfg(test)]
pub(crate) fn isolated<T>(
    timeout: Duration,
    work: impl FnOnce(&Worker<'_>) -> Result<T>,
) -> Result<T> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(timeout)
        .build()
        .unwrap();
    with_client(client, work)
}
impl Worker<'_> {
    #[cfg(test)]
    pub(crate) fn loopback(
        &self,
        address: std::net::SocketAddr,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<reqwest::Response> {
        assert!(address.ip().is_loopback());
        let request = self.client.get(format!("http://{address}/test"));
        self.send_file(request, check)
    }
    /// Keep the same request alive across timer ticks. The reqwest deadline
    /// covers the whole response body and is never restarted by polling.
    pub(crate) fn wait<T>(
        &self,
        check: &mut dyn FnMut() -> Result<()>,
        request: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        self.runtime.block_on(async {
            let mut request = std::pin::pin!(request);
            loop {
                if let Ok(result) = tokio::time::timeout(POLL, request.as_mut()).await {
                    if result.is_err() {
                        check()?;
                    }
                    return result;
                }
                check()?;
            }
        })
    }
    pub(crate) fn api<T: serde::de::DeserializeOwned>(
        &self,
        key: &str,
        route: &str,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<T> {
        check()?;
        let result = self.wait(check, get_json(&self.client, key, route))?;
        check()?;
        Ok(result)
    }
    pub(crate) fn identity(
        &self,
        key: &str,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<Identity> {
        self.api(key, VALIDATE, check)
    }
    pub(crate) fn blob(
        &self,
        blob: &str,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        check()?;
        let request = self
            .client
            .get(format!("{GITHUB}git/blobs/{blob}"))
            .header(ACCEPT, "application/vnd.github.raw+json");
        let result = self.wait(check, bytes(request, 2 << 20))?;
        check()?;
        Ok(result)
    }
    pub(crate) fn file(
        &self,
        src: &str,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<reqwest::Response> {
        let url = external(src, false)?;
        let request = self.client.get(url).timeout(Duration::from_secs(120));
        self.send_file(request, check)
    }
    fn send_file(
        &self,
        request: reqwest::RequestBuilder,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<reqwest::Response> {
        check()?;
        let result = self.wait(check, response(request))?;
        check()?;
        Ok(result)
    }
}
fn external(value: &str, thumbnail: bool) -> Result<Url> {
    let invalid = "Invalid Nexus host / Nexus 下载地址无效";
    let url = Url::parse(value).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?;
    let valid = if thumbnail {
        matches!(
            host,
            "staticdelivery.nexusmods.com" | "images.nexusmods.com"
        )
    } else {
        [".nexusmods.com", ".nexus-cdn.com", ".nexus-cdn.net"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
    };
    if !valid
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(invalid.into());
    }
    Ok(url)
}
pub fn thumbnail(client: &Client, src: &str) -> Result<Vec<u8>> {
    let url = external(src, true)?;
    bounded(
        request(client.get(url).timeout(Duration::from_secs(6)))?,
        3 << 20,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_requests_redact_credentials_and_reject_http_redirects() {
        let token = "synthetic-test-key";
        let headers = api_headers(token).unwrap();
        assert!(headers["apikey"].is_sensitive());
        assert!(!format!("{headers:?}").contains(token));
        for code in [301, 302, 303, 307, 308] {
            assert!(check_status(reqwest::StatusCode::from_u16(code).unwrap()).is_err());
        }
        assert!(check_status(reqwest::StatusCode::OK).is_ok());
    }
    #[test]
    fn download_and_thumbnail_origins_are_fenced() {
        for link in [
            "http://files.nexusmods.com/x",
            "https://nexusmods.com.evil.invalid/x",
            "https://cdn.nexus-cdn.net:9443/x",
            "https://x:bad@cdn.nexus-cdn.com/x",
            "https://unrelated.invalid/y",
            "file:///C:/Temp/archive.zip",
        ] {
            assert!(external(link, false).is_err());
        }
        assert!(external("https://cdn.nexus-cdn.net/a", false).is_ok());
        assert!(external("https://cdn.nexus-cdn.net/a", true).is_err());
        assert!(external("https://images.nexusmods.com/a", true).is_ok());
        assert!(app_version().starts_with(|c: char| c.is_ascii_digit()));
    }
}
