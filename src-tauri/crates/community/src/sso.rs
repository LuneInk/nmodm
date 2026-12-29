//! One fresh protocol-2 login per request. No browser cookies or reconnect
//! tokens are retained. https://github.com/Nexus-Mods/sso-integration-demo
use crate::{Context, Result, account, http};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{future::Future, path::Path, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{Instant, timeout, timeout_at},
};
use tokio_tungstenite::{
    WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use uuid::Uuid;
use zeroize::Zeroizing;

const SOCKET: &str = "wss://sso.nexusmods.com/";
const NO_APP: &str =
    "No registered Nexus SSO application. Use an API key / 未配置 Nexus 应用标识，请使用 API 密钥";
const FAILED: &str =
    "Nexus sign-in ended. Try again or use an API key / Nexus 授权已结束，请重试或使用 API 密钥";
const TIMEOUT: &str = "Nexus sign-in timed out / Nexus 授权超时，请重新连接";
const WAIT: Duration = Duration::from_secs(180);
const POLL: Duration = Duration::from_millis(100);
const LIMIT: usize = 16 * 1024;

fn valid_slug(value: &str) -> bool {
    (2..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn application() -> Option<String> {
    std::env::var("NMODM_NEXUS_APPLICATION")
        .ok()
        .filter(|v| valid_slug(v))
}
pub(crate) fn configured() -> bool {
    application().is_some()
}

#[derive(Deserialize)]
struct Reply<'a> {
    success: bool,
    error: Option<serde::de::IgnoredAny>,
    #[serde(borrow)]
    data: Payload<'a>,
}
#[derive(Deserialize)]
struct Payload<'a> {
    connection_token: Option<&'a str>,
    api_key: Option<&'a str>,
}

fn options() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(LIMIT)
        .max_frame_size(Some(LIMIT))
        .max_message_size(Some(LIMIT))
}

async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: WebSocketStream<S>,
    app: &str,
    id: Uuid,
    open: impl AsyncFnOnce(String) -> Result<()>,
) -> Result<Zeroizing<String>> {
    let hello = json!({"id":id.to_string(), "token":null, "protocol":2});
    socket
        .send(Message::text(hello.to_string()))
        .await
        .map_err(|_| FAILED)?;
    let mut browser = Some(open);
    while let Some(frame) = socket.next().await {
        // No server error, close reason, callback URL or raw frame reaches IPC.
        let text = match frame.map_err(|_| FAILED)? {
            Message::Text(text) => text,
            Message::Ping(_) | Message::Pong(_) => continue,
            _ => return Err(FAILED.into()),
        };
        let reply: Reply<'_> = serde_json::from_str(&text).map_err(|_| FAILED)?;
        if !reply.success || reply.error.is_some() {
            return Err(FAILED.into());
        }
        match (
            browser.take(),
            reply.data.connection_token,
            reply.data.api_key,
        ) {
            (Some(open), Some(token), None)
                if (1..=1024).contains(&token.len())
                    && token.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                // The host, scheme, query keys and request ID are all local.
                // Never open any URL supplied by the WebSocket peer.
                let url = format!("https://www.nexusmods.com/sso?id={id}&application={app}");
                open(url).await?;
            }
            (None, None, Some(key)) if account::valid(key) => {
                return Ok(Zeroizing::new(key.to_owned()));
            }
            _ => return Err(FAILED.into()),
        }
    }
    Err(FAILED.into())
}

struct Authorization {
    key: Zeroizing<String>,
    user: http::Identity,
}

async fn authorize(app: &str, check: impl Fn() -> Result<()>) -> Result<Authorization> {
    // This async connector performs one TLS handshake and one HTTP upgrade.
    // A redirect response fails the handshake. No redirect/retry loop.
    let (socket, response) = timeout(
        Duration::from_secs(15),
        connect_async_with_config(SOCKET, Some(options()), false),
    )
    .await
    .map_err(|_| TIMEOUT)?
    .map_err(|_| FAILED)?;
    if response.status().as_u16() != 101 {
        return Err(FAILED.into());
    }
    let key = exchange(socket, app, Uuid::new_v4(), async |url| {
        check()?;
        tokio::task::spawn_blocking(move || crate::open(url))
            .await
            .map_err(|_| FAILED)??;
        Ok(())
    })
    .await?;
    check()?;
    let user = http::sso_identity(&key).await?;
    Ok(Authorization { key, user })
}

async fn stage(
    root: &Path,
    remember: bool,
    progress: &mut dyn FnMut(bool) -> Result<()>,
    wait: Duration,
    request: impl Future<Output = Result<Authorization>>,
) -> Result<Value> {
    let deadline = Instant::now() + wait;
    let mut request = std::pin::pin!(request);
    loop {
        // Keep each pending I/O future alive between polls. Returning here
        // drops the socket or validation request, including during DNS/TLS.
        progress(false)?;
        let now = Instant::now();
        if now >= deadline {
            return Err(TIMEOUT.into());
        }
        if let Ok(result) = timeout_at(deadline.min(now + POLL), request.as_mut()).await {
            progress(false)?;
            if Instant::now() >= deadline {
                return Err(TIMEOUT.into());
            }
            let grant = result?;
            // Last atomic host cancellation check before returning a pending
            // candidate. No account or persistent data has changed at this point.
            progress(true)?;
            return account::stage_verified(root, &grant.key, remember, grant.user);
        }
    }
}

/// Called from the host's blocking job worker. Only finish-connect may commit
/// the returned candidate, exactly as for a manually supplied API key.
pub fn begin_sso(
    ctx: &Context,
    remember: &Value,
    progress: &mut dyn FnMut(bool) -> Result<()>,
) -> Result<Value> {
    crate::validate(ctx)?;
    let app = application().ok_or(NO_APP)?;
    let remember = remember.as_bool().ok_or(FAILED)?;
    progress(false)?;
    // The periodic poll and the two side-effect checks run on one local
    // executor. The callback is never borrowed across an await.
    let progress = std::cell::RefCell::new(progress);
    let check = || progress.borrow_mut()(false);
    run_worker(
        ctx.root,
        remember,
        &mut |finishing| progress.borrow_mut()(finishing),
        authorize(&app, check),
    )
}

fn run_worker(
    root: &Path,
    remember: bool,
    progress: &mut dyn FnMut(bool) -> Result<()>,
    request: impl Future<Output = Result<Authorization>>,
) -> Result<Value> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| FAILED)?;
    let result = runtime.block_on(stage(root, remember, progress, WAIT, request));
    // A browser process or OS DNS lookup must not keep the job lock held.
    runtime.shutdown_background();
    result
}

#[cfg(test)]
#[path = "sso_tests.rs"]
mod tests;
