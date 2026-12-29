//! All fixtures are in-memory streams. These tests never open a URL, touch
//! a real account, resolve a hostname or depend on an environment variable.
use super::*;
use tokio::io::{AsyncWriteExt, DuplexStream, duplex};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{Error as WebSocketError, protocol::Role},
};

const SLUG: &str = "synthetic-nmodm";
const TOKEN: &str = "simulated-connection-token";
const KEY: &str = "synthetic-nexus-api-key";
const ID: Uuid = Uuid::from_u128(0x6f57bead_91b4_47dc_aabb_d71f426a5cbb);

fn run(future: impl Future<Output = ()>) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async { timeout(Duration::from_secs(3), future).await.unwrap() })
}

fn ready() -> Message {
    Message::text(
        json!({"success":true,"data":{"connection_token":TOKEN},"error":null}).to_string(),
    )
}
fn granted() -> Message {
    Message::text(json!({"success":true,"data":{"api_key":KEY},"error":null}).to_string())
}

async fn pair() -> (WebSocketStream<DuplexStream>, WebSocketStream<DuplexStream>) {
    let (server, client) = duplex(128 * 1024);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    let client = WebSocketStream::from_raw_socket(client, Role::Client, Some(options())).await;
    (server, client)
}

#[test]
fn application_reference_is_opt_in_and_cannot_inject_a_query_or_url() {
    for input in [
        "",
        "a",
        "_start",
        "-start",
        "name ",
        "name\r\n",
        "name&other",
        "x%0a",
        "https://invalid",
        "中文",
        &"x".repeat(65),
    ] {
        assert!(!valid_slug(input));
    }
    for input in [SLUG, "AB", "test_12", &"a".repeat(64)] {
        assert!(valid_slug(input));
    }
}

#[test]
fn protocol_two_opens_one_fixed_authorization_url_after_acknowledgement() {
    run(async {
        let (mut server, client) = pair().await;
        server.send(ready()).await.unwrap();
        server.send(Message::Ping(vec![1].into())).await.unwrap();
        server.send(granted()).await.unwrap();
        let mut urls = Vec::new();
        let key = exchange(client, SLUG, ID, async |url| {
            urls.push(url);
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(key.as_str(), KEY);
        assert_eq!(
            urls,
            [format!(
                "https://www.nexusmods.com/sso?id={ID}&application={SLUG}"
            )]
        );
        let request = server.next().await.unwrap().unwrap();
        let hello: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
        assert_eq!(
            hello,
            json!({"id":ID.to_string(),"token":null,"protocol":2})
        );
    });
}

#[test]
fn malformed_replayed_denied_or_oversized_messages_never_emit_server_secrets() {
    run(async {
        let denial = Message::text(
            json!({"success":false,"error":KEY,"data":{"connection_token":TOKEN}}).to_string(),
        );
        let mixed = Message::text(
            json!({"success":true,"data":{"connection_token":TOKEN,"api_key":KEY}}).to_string(),
        );
        let invalid =
            Message::text(json!({"success":true,"data":{"api_key":"bad\ninput"}}).to_string());
        for (frames, expected_opens) in [
            (vec![granted()], 0),
            (vec![mixed], 0),
            (vec![denial], 0),
            (vec![Message::text(KEY)], 0),
            (vec![Message::text("x".repeat(LIMIT + 1))], 0),
            (vec![Message::Binary(KEY.as_bytes().to_vec().into())], 0),
            (vec![ready(), ready()], 1),
            (vec![ready(), invalid], 1),
            (vec![ready(), Message::Close(None)], 1),
        ] {
            let (mut server, client) = pair().await;
            for frame in frames {
                server.send(frame).await.unwrap();
            }
            let mut opened = 0;
            let error = exchange(client, SLUG, ID, async |_| {
                opened += 1;
                Ok(())
            })
            .await
            .unwrap_err();
            assert_eq!(error, FAILED);
            assert_eq!(opened, expected_opens);
        }
    })
}

#[test]
fn redirects_and_failed_browser_open_are_terminal() {
    run(async {
        let (mut server, client) = duplex(4096);
        server.write_all(b"HTTP/1.1 302 Found\r\nLocation: wss://invalid.invalid/\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        let result = client_async_with_config(SOCKET, client, Some(options())).await;
        assert!(
            matches!(result,Err(WebSocketError::Http(response)) if response.status().as_u16()==302)
        );
        let (mut server, client) = pair().await;
        server.send(ready()).await.unwrap();
        server.send(granted()).await.unwrap();
        let error = exchange(
            client,
            SLUG,
            ID,
            async |_| Err("Browser unavailable".into()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "Browser unavailable");
    })
}

fn auth() -> Authorization {
    Authorization {
        key: Zeroizing::new(KEY.to_owned()),
        user: http::Identity {
            name: "Synthetic User".to_owned(),
            is_premium: false,
        },
    }
}

#[test]
fn native_blocking_job_can_wait_for_login_and_release_its_runtime() {
    let _serial = account::SERIAL.lock().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_owned();
    run(async {
        tokio::task::spawn_blocking(move || {
            let mut final_checks = 0;
            let result = run_worker(
                &root,
                false,
                &mut |finishing| {
                    if finishing {
                        final_checks += 1;
                    }
                    Ok(())
                },
                async {
                    tokio::task::yield_now().await;
                    Ok(auth())
                },
            )
            .unwrap();
            assert_eq!(final_checks, 1);
            assert!(account::session(&root).unwrap()["user"].is_null());
            account::finish(&root, &result["id"], &json!(false)).unwrap();
            assert!(std::fs::read_dir(&root).unwrap().next().is_none());
        })
        .await
        .unwrap();
    })
}

#[test]
fn timeout_and_cancellation_drop_pending_io_and_preserve_existing_sessions() {
    let _serial = account::SERIAL.lock().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = account::stage_verified(
        root,
        "synthetic-existing-key",
        false,
        http::Identity {
            name: "Existing".into(),
            is_premium: false,
        },
    )
    .unwrap();
    account::finish(root, &old["id"], &json!(true)).unwrap();
    let persisted = root.join("nexus-account-v2.dpapi");
    std::fs::write(&persisted, b"fixture encrypted marker").unwrap();
    run(async {
        let timed_out = stage(
            root,
            true,
            &mut |_| Ok(()),
            Duration::from_millis(10),
            std::future::pending(),
        )
        .await;
        assert_eq!(timed_out.unwrap_err(), TIMEOUT);
        let mut ticks = 0;
        let waiting = stage(
            root,
            true,
            &mut |_| {
                ticks += 1;
                if ticks == 2 {
                    Err("Cancelled".into())
                } else {
                    Ok(())
                }
            },
            WAIT,
            std::future::pending(),
        )
        .await;
        assert_eq!(waiting.unwrap_err(), "Cancelled");
        // Cancel before polling, after validation, or just as a candidate is returned.
        for cancel in 1..=3 {
            let mut calls = 0;
            let result = stage(
                root,
                true,
                &mut |finishing| {
                    calls += 1;
                    assert_eq!(finishing, calls == 3);
                    if calls == cancel {
                        Err("Cancelled".into())
                    } else {
                        Ok(())
                    }
                },
                WAIT,
                async { Ok(auth()) },
            )
            .await;
            assert_eq!(result.unwrap_err(), "Cancelled");
            assert_eq!(account::session(root).unwrap()["user"]["name"], "Existing");
        }
        let failure = stage(root, true, &mut |_| Ok(()), WAIT, async {
            Err("HTTP 401".into())
        })
        .await;
        assert_eq!(failure.unwrap_err(), "HTTP 401");
        let result = stage(root, true, &mut |_| Ok(()), WAIT, async { Ok(auth()) })
            .await
            .unwrap();
        assert_eq!(result["user"]["name"], "Synthetic User");
        assert!(!result.to_string().contains(KEY));
        assert_eq!(account::session(root).unwrap()["user"]["name"], "Existing");
        account::finish(root, &result["id"], &json!(false)).unwrap();
        assert_eq!(account::session(root).unwrap()["user"]["name"], "Existing");
        let committed = stage(root, false, &mut |_| Ok(()), WAIT, async { Ok(auth()) })
            .await
            .unwrap();
        let user = account::finish(root, &committed["id"], &json!(true)).unwrap();
        assert_eq!(user["name"], "Synthetic User");
        assert_eq!(user["remembered"], false);
        assert!(!account::session(root).unwrap().to_string().contains(KEY));
        assert_eq!(
            std::fs::read(&persisted).unwrap(),
            b"fixture encrypted marker"
        );
    });
    account::logout(root).unwrap();
}
