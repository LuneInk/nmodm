//! HTTP framing and cancellation on an isolated IPv4 loopback listener, no DNS or proxy.
use super::*;
use std::{
    io::{BufRead, BufReader},
    net::{Ipv4Addr, TcpListener},
    path::Path,
    thread,
    time::{Duration, Instant},
};

const CANCEL: &str = "Cancelled / 已取消";
const HEADER: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\n";
const HALF: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\nPK\x03\x04data";
const COMPLETE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\nPK\x03\x04dataabcdefgh";
const WAIT: Duration = Duration::from_secs(5);

#[derive(PartialEq)]
enum Cancel {
    Never,
    Headers,
    Body(u64),
}

fn run(
    root: &Path,
    wire: &'static [u8],
    stall: bool,
    timeout: Duration,
    size: Option<u64>,
    cancel_at: Cancel,
) -> Result<Download> {
    let ctx = Context {
        root,
        workspace: &root.join("work"),
        mods: &root.join("mods"),
        profile_game: "eldenring",
        domain: "eldenring",
        installed: &[],
        has_downloads: false,
    };
    fs::create_dir(ctx.workspace).unwrap();
    fs::create_dir(ctx.mods).unwrap();
    fs::write(ctx.mods.join("keep.txt"), "unchanged").unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let start = Instant::now();
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && start.elapsed() < WAIT => {
                    thread::sleep(Duration::from_millis(2));
                }
                Err(e) => panic!("local request missing: {e}"),
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket.set_read_timeout(Some(WAIT)).unwrap();
        for line in BufReader::new(&socket).lines() {
            let line = line.unwrap();
            if line.is_empty() {
                break;
            }
            assert!(!line.to_ascii_lowercase().starts_with("apikey:"));
        }
        socket.write_all(wire).unwrap();
        if stall {
            // The peer must actually close the request, not just detach a busy task.
            match std::io::Read::read(&mut socket, &mut [0; 1]) {
                Ok(0) => {}
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                    ) => {}
                other => panic!("request still active after cancellation/timeout: {other:?}"),
            }
        }
    });
    let file = json!({"id":7,"name":"demo.zip","size":size});
    let start = Instant::now();
    let mut headers = 0;
    let mut repeated = 0;
    let result = http::isolated(timeout, |worker| {
        let body = worker.loopback(address, &mut || {
            headers += 1;
            // The first check runs before the request. Cancel on the next poll.
            if cancel_at == Cancel::Headers && headers > 1 {
                Err(CANCEL.into())
            } else {
                Ok(())
            }
        })?;
        receive(&ctx, worker, "42", &file, body, &mut |done, _| {
            if cancel_at == Cancel::Body(done) {
                repeated += 1;
                if repeated > 1 {
                    return Err(CANCEL.into());
                }
            }
            Ok(())
        })
    });
    server.join().unwrap();
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_eq!(fs::read(ctx.mods.join("keep.txt")).unwrap(), b"unchanged");
    assert_eq!(fs::read_dir(ctx.mods).unwrap().count(), 1);
    if result.is_err() {
        assert_eq!(fs::read_dir(ctx.workspace).unwrap().count(), 0);
    }
    result
}

#[test]
fn cancellation_precedes_credentials_catalog_and_final_handoff() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = Context {
        root: temp.path(),
        workspace: temp.path(),
        mods: temp.path(),
        profile_game: "eldenring",
        domain: "eldenring",
        installed: &[],
        has_downloads: false,
    };
    let mut args = [json!("nexus-install"), json!("42"), json!("bad"), json!(7)];
    let stopped = fetch(&ctx, &args, &mut |_, _| Err(CANCEL.into()));
    assert_eq!(stopped.err().as_deref(), Some(CANCEL));
    for id in [json!(0), json!("7"), json!(9_007_199_254_740_992u64)] {
        args[3] = id;
        let result = fetch(&ctx, &args, &mut |_, _| panic!("invalid id"));
        assert_eq!(result.err().as_deref(), Some(UNKNOWN));
    }
    let args = [json!("community-import"), json!("no-entry"), Value::Null];
    let result = crate::import_profile(&ctx, &args, &mut || Err(CANCEL.into()));
    assert_eq!(result.unwrap_err(), CANCEL);
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);

    let cancelled = run(
        temp.path(),
        COMPLETE,
        false,
        WAIT,
        Some(16),
        Cancel::Body(16),
    );
    assert_eq!(cancelled.err().as_deref(), Some(CANCEL));
}

#[test]
fn cancel_during_headers_first_byte_partial_body_and_missing_chunk_terminator() {
    let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nPK\x03\x04data\r\n";
    for (wire, offset, expected) in [
        (&b""[..], Cancel::Headers, 16),
        (HEADER, Cancel::Body(0), 16),
        (HALF, Cancel::Body(8), 16),
        (&chunked[..], Cancel::Body(8), 8),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let result = run(temp.path(), wire, true, WAIT, Some(expected), offset);
        assert_eq!(result.err().as_deref(), Some(CANCEL));
    }
}

#[test]
fn timeout_disconnect_and_partial_http_responses_never_return_downloads() {
    for (wire, stall, size) in [
        (&b""[..], true, Some(16)),
        (HALF, true, Some(16)),
        (HALF, false, Some(16)),
        (COMPLETE, false, Some(17)),
        (&b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nPK\x03\x04data"[..], false, None),
        (&b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nPK\x03\x04data\r\n"[..], false, None),
        (&b"HTTP/1.1 206 Partial Content\r\nContent-Length: 8\r\n\r\nPK\x03\x04data"[..], false, None),
        (&b"HTTP/1.1 200 OK\r\nContent-Range: bytes 0-7/16\r\nContent-Length: 8\r\n\r\nPK\x03\x04data"[..], false, None),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let result = run(temp.path(), wire, stall, Duration::from_millis(400), size, Cancel::Never);
        let error = result.err().expect("partial file must not reach the importer");
        assert!(!error.contains("http://"));
        assert!(!error.contains("127.0.0.1"));
    }
}

#[test]
fn complete_response_survives_until_host_drops_its_handle() {
    let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nPK\x03\x04data\r\n8\r\nabcdefgh\r\n0\r\n\r\n";
    for (wire, size) in [(COMPLETE, Some(16)), (&chunked[..], None)] {
        let temp = tempfile::tempdir().unwrap();
        let result = run(temp.path(), wire, false, WAIT, size, Cancel::Never).unwrap();
        assert_eq!(result.nexus["id"], "42");
        assert_eq!(result.nexus["fileId"], 7);
        assert_eq!(fs::read(&result.path).unwrap(), b"PK\x03\x04dataabcdefgh");
        drop(result);
        assert_eq!(fs::read_dir(temp.path().join("work")).unwrap().count(), 0);
    }
}
