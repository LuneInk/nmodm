use crate::{Context, Result, account, http, tracking};
use base64::{Engine, engine::general_purpose::STANDARD};
use nmodm_engines::files;
use reqwest::blocking::Client;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::Write,
    path::PathBuf,
};
use tempfile::TempDir;
use url::Url;

// The browser writes to the watched folder. Only direct transfers use the
// network client's lower cap. The host verifies the local import limit.
pub const MAX_BROWSER_BYTES: u64 = 16 << 30;
const MAX_DIRECT_BYTES: u64 = 384 << 20;
const BAD: &str = "Invalid Nexus Mod ID / Nexus Mod 编号无效";
const UNKNOWN: &str = "Unknown Nexus file / Nexus 文件不可用";
const INVALID: &str = "Invalid Nexus response / Nexus 返回的数据无效";
const USE_BROWSER: &str =
    "Over 384 MiB. Use the browser and watched folder / 超过 384 MiB，请用浏览器下载到监控目录";
const INCOMPLETE: &str = "Incomplete Nexus archive / Nexus 文件不完整或格式不符";
const QUERY: &str = "query FindMods($text: String!, $domain: String!) { mods(filter: { name: [{ value: $text, op: WILDCARD }], gameDomainName: [{ value: $domain, op: EQUALS }] }, count: 20) { nodes { modId name version author } } }";

pub fn id(value: &Value, domain: &str) -> Result<String> {
    let raw = value
        .as_str()
        .map(str::trim)
        .filter(|v| v.len() <= 1024)
        .ok_or(BAD)?;
    let n = if raw.starts_with("https://") {
        let url = Url::parse(raw).map_err(|_| BAD)?;
        let parts: Vec<_> = url.path().trim_end_matches('/').split('/').collect();
        if !matches!(url.host_str(), Some("www.nexusmods.com" | "nexusmods.com"))
            || url.port().is_some()
            || url.password().is_some()
            || !url.username().is_empty()
            || parts.len() != 4
            || parts[1] != domain
            || parts[2] != "mods"
        {
            return Err("Nexus link does not match this game / Nexus 地址与当前游戏不匹配".into());
        }
        parts[3].to_owned()
    } else {
        raw.to_owned()
    };
    if !(1..=9).contains(&n.len()) || n.starts_with('0') || !n.bytes().all(|b| b.is_ascii_digit()) {
        return Err(BAD.into());
    }
    Ok(n)
}
fn value_id(v: &Value, domain: &str) -> Result<String> {
    if v.is_string() {
        id(v, domain)
    } else {
        id(&json!(v.as_u64().ok_or(INVALID)?.to_string()), domain)
    }
}
fn safe(c: char) -> bool {
    !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}
pub fn clean(v: &Value, max: usize) -> String {
    let mut remaining = max;
    v.as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|c| safe(*c))
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}
fn endpoint(domain: &str, suffix: &str) -> String {
    format!("v1/games/{domain}/mods/{suffix}")
}
fn mod_row(row: &Value, domain: &str) -> Result<Value> {
    let source = row.get("mod_id").unwrap_or(&row["modId"]);
    if row["domain_name"].as_str().is_some_and(|s| s != domain) {
        return Err(INVALID.into());
    }
    Ok(
        json!({"id":value_id(source,domain)?,"name":clean(&row["name"],150),"version":clean(&row["version"],40),"author":clean(&row["author"],80)}),
    )
}
fn metadata(client: &Client, domain: &str, n: &str, key: &str) -> Result<Value> {
    let route = endpoint(domain, &format!("{n}.json"));
    let data = http::api(client, key, &route, None)?;
    checked_metadata(data, domain, n)
}
fn checked_metadata(data: Value, domain: &str, n: &str) -> Result<Value> {
    if mod_row(&data, domain)?["id"] != n {
        return Err(INVALID.into());
    }
    Ok(data)
}
pub fn latest(
    worker: &http::Worker<'_>,
    domain: &str,
    n: &str,
    key: &str,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<String> {
    let route = endpoint(domain, &format!("{n}.json"));
    let data = checked_metadata(worker.api(key, &route, check)?, domain, n)?;
    let version = clean(&data["version"], 80);
    if version.is_empty() {
        return Err(INVALID.into());
    }
    Ok(version)
}
pub fn search(ctx: &Context, term: &Value, one_time: &Value) -> Result<Value> {
    let term = term
        .as_str()
        .filter(|t| t.chars().count() <= 500)
        .ok_or(BAD)?
        .trim();
    let key = account::key(ctx.root, one_time)?;
    let client = http::client()?;
    let domain = ctx.domain;
    let data = if term.is_empty() {
        http::api(&client, &key, &endpoint(domain, "latest_added.json"), None)?
    } else if term.bytes().all(|b| b.is_ascii_digit())
        || term.to_ascii_lowercase().starts_with("http")
    {
        let n = id(&json!(term), domain)?;
        json!([metadata(&client, domain, &n, &key)?])
    } else {
        let body = json!({"query":QUERY,"variables":{"text":term,"domain":domain}});
        let mut data = http::api(&client, &key, "v2/graphql", Some(&body))?;
        if !data["errors"].is_null() {
            return Err("Nexus search unavailable / Nexus 搜索暂不可用".into());
        }
        data.pointer_mut("/data/mods/nodes").ok_or(INVALID)?.take()
    };
    let rows = data
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .take(20)
        .map(|row| mod_row(row, domain))
        .collect::<Result<Vec<_>>>()?;
    Ok(Value::Array(rows))
}
fn data_image(bytes: &[u8]) -> Option<String> {
    let mime = if bytes.starts_with(b"\xff\xd8\xff") {
        "jpeg"
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else {
        return None;
    };
    Some(format!(
        "data:image/{mime};base64,{}",
        STANDARD.encode(bytes)
    ))
}
pub fn details(ctx: &Context, value: &Value, one_time: &Value) -> Result<Value> {
    let n = id(value, ctx.domain)?;
    let key = account::key(ctx.root, one_time)?;
    let client = http::client()?;
    let data = metadata(&client, ctx.domain, &n, &key)?;
    let image = data["picture_url"]
        .as_str()
        .and_then(|url| http::thumbnail(&client, url).ok())
        .and_then(|b| data_image(&b));
    Ok(
        json!({"id":n,"image":image,"name":clean(&data["name"],160),"author":clean(&data["author"],100),
        "summary":clean(&data["summary"],1200),"version":clean(&data["version"],50),"updated":clean(&data["updated_time"],10),
        "endorsements":data["endorsement_count"].as_u64().unwrap_or(0),"downloads":data["mod_downloads"].as_u64().unwrap_or(0)}),
    )
}
pub fn extension(name: &str) -> Option<String> {
    if !files::safe_name(name)
        || name.encode_utf16().count() > 160
        || !name.chars().all(safe)
        || name.starts_with('.')
        || name.trim() != name
    {
        return None;
    }
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    matches!(ext.as_str(), "zip" | "7z" | "rar").then_some(ext)
}
fn unsigned(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str()?.parse().ok())
}
fn convert_file(raw: &Value) -> Option<Value> {
    let n = checked_file_id(&raw["file_id"]).ok()?;
    let name = raw["file_name"].as_str()?;
    extension(name)?;
    let category = clean(&raw["category_name"], 50).to_ascii_lowercase();
    if matches!(category.as_str(), "archived" | "removed" | "deleted") {
        return None;
    }
    let mut file = json!({"id":n,"name":name});
    if !raw["size_in_bytes"].is_null() {
        let size = unsigned(&raw["size_in_bytes"])?;
        if !(1..=MAX_BROWSER_BYTES).contains(&size) {
            return None;
        }
        file["size"] = json!(size);
    } else {
        // Older listings may only have rounded KiB. Use the estimate for
        // display and routing only. It cannot verify the final byte count.
        let kb = ["size_in_kb", "size_kb"]
            .iter()
            .find_map(|k| unsigned(&raw[*k]));
        if let Some(kb) = kb.filter(|n| *n > 0) {
            let estimate = kb.checked_mul(1024)?;
            if estimate > MAX_BROWSER_BYTES {
                return None;
            }
            file["estimatedBytes"] = json!(estimate);
        }
    }
    if file["size"]
        .as_u64()
        .or_else(|| file["estimatedBytes"].as_u64())
        .is_some_and(|n| n > MAX_DIRECT_BYTES)
    {
        file["browserOnly"] = json!(true);
    }
    for (key, source, max) in [("version", "version", 50), ("label", "name", 150)] {
        let text = clean(&raw[source], max);
        if !text.is_empty() {
            file[key] = json!(text)
        }
    }
    Some(file)
}
fn file_list(client: &Client, domain: &str, n: &str, key: &str) -> Result<Vec<Value>> {
    let route = endpoint(domain, &format!("{n}/files.json"));
    let data = http::api(client, key, &route, None)?;
    checked_files(&data)
}
fn checked_files(data: &Value) -> Result<Vec<Value>> {
    Ok(data["files"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .filter_map(convert_file)
        .take(80)
        .collect())
}
pub fn list(ctx: &Context, value: &Value, one_time: &Value) -> Result<Value> {
    let n = id(value, ctx.domain)?;
    let key = account::key(ctx.root, one_time)?;
    Ok(Value::Array(file_list(
        &http::client()?,
        ctx.domain,
        &n,
        &key,
    )?))
}
fn checked_file_id(value: &Value) -> Result<u64> {
    value
        .as_u64()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
        .ok_or_else(|| UNKNOWN.into())
}
fn selected(files: Vec<Value>, file_id: u64) -> Result<Value> {
    files
        .into_iter()
        .find(|f| f["id"] == file_id)
        .ok_or_else(|| UNKNOWN.into())
}
fn direct_file(files: Vec<Value>, file_id: u64) -> Result<Value> {
    let file = selected(files, file_id)?;
    if file["browserOnly"] == true {
        return Err(USE_BROWSER.into());
    }
    Ok(file)
}
pub fn browser(ctx: &Context, value: &Value) -> Result<Value> {
    let base = format!("https://www.nexusmods.com/{}/mods/", ctx.domain);
    let url = if value.is_null() || value == "" {
        base
    } else {
        format!("{}{}?tab=files", base, id(value, ctx.domain)?)
    };
    crate::open(url)
}
pub fn manual(ctx: &Context, value: &Value, file_id: &Value) -> Result<Value> {
    if !ctx.has_downloads {
        return Err("Choose a watched download folder first / 请先选择下载监控目录".into());
    }
    let n = id(value, ctx.domain)?;
    let file_id = checked_file_id(file_id)?;
    let key = account::key(ctx.root, &Value::Null)?;
    let file = selected(file_list(&http::client()?, ctx.domain, &n, &key)?, file_id)?;
    let url = format!(
        "https://www.nexusmods.com/{}/mods/{n}?tab=files&file_id={file_id}",
        ctx.domain
    );
    tracking::track(ctx, &n, &file, || crate::open(url).map(|_| ()))?;
    Ok(file)
}

/// Owns a private temporary directory. Keep the value alive until the host finishes importing.
pub struct Download {
    pub path: PathBuf,
    pub nexus: Value,
    _directory: TempDir,
}
fn archive_header(bytes: &[u8], ext: &str) -> bool {
    match ext {
        "zip" => bytes.starts_with(b"PK\x03\x04"),
        "7z" => bytes.starts_with(b"7z\xbc\xaf\x27\x1c"),
        "rar" => {
            bytes.starts_with(b"Rar!\x1a\x07\x00") || bytes.starts_with(b"Rar!\x1a\x07\x01\x00")
        }
        _ => false,
    }
}
fn save_body<B: AsRef<[u8]>>(
    mut next: impl FnMut(&mut dyn FnMut() -> Result<()>) -> Result<Option<B>>,
    path: &std::path::Path,
    ext: &str,
    size: Option<u64>,
    progress: &mut dyn FnMut(u64, u64) -> Result<()>,
) -> Result<()> {
    if size.is_some_and(|n| n > MAX_DIRECT_BYTES) {
        return Err(USE_BROWSER.into());
    }
    if size == Some(0) {
        return Err(INCOMPLETE.into());
    }
    let mut output = File::create_new(path).map_err(|e| e.to_string())?;
    let mut total = 0u64;
    let mut header = Vec::with_capacity(8);
    progress(0, size.unwrap_or(0))?;
    while let Some(chunk) = next(&mut || progress(total, size.unwrap_or(0)))? {
        for buf in chunk.as_ref().chunks(65536) {
            total += buf.len() as u64;
            if total > MAX_DIRECT_BYTES {
                return Err(USE_BROWSER.into());
            }
            if size.is_some_and(|n| total > n) {
                return Err(INCOMPLETE.into());
            }
            header.extend_from_slice(&buf[..buf.len().min(8 - header.len())]);
            if header.len() == 8 && !archive_header(&header, ext) {
                return Err(INCOMPLETE.into());
            }
            output.write_all(buf).map_err(|e| e.to_string())?;
            progress(total, size.unwrap_or(0))?;
        }
    }
    if size.is_some_and(|n| total != n) || total < 8 || !archive_header(&header, ext) {
        return Err(INCOMPLETE.into());
    }
    output.sync_all().map_err(|e| e.to_string())?;
    progress(total, total)
}

/// Only the native host can authorize this action. No user-supplied URL or file name is used.
pub fn fetch(
    ctx: &Context,
    args: &[Value],
    progress: &mut dyn FnMut(u64, u64) -> Result<()>,
) -> Result<Download> {
    crate::validate(ctx)?;
    if args.first().and_then(Value::as_str) != Some("nexus-install") || args.len() < 4 {
        return Err(UNKNOWN.into());
    }
    let n = id(&args[1], ctx.domain)?;
    let requested = checked_file_id(&args[3])?;
    progress(0, 0)?;
    http::with_worker(http::API_TIMEOUT, |worker| {
        let mut check = || progress(0, 0);
        let key = account::direct_key_with(ctx.root, &args[2], |token| {
            worker.identity(token, &mut check)
        })?;
        let route = endpoint(ctx.domain, &format!("{n}/files.json"));
        let files = checked_files(&worker.api(&key, &route, &mut check)?)?;
        let file = direct_file(files, requested)?;
        let file_id = &file["id"];
        let mut check = || progress(0, file["size"].as_u64().unwrap_or(0));
        let route = endpoint(
            ctx.domain,
            &format!("{n}/files/{file_id}/download_link.json"),
        );
        let links: Value = worker.api(&key, &route, &mut check)?;
        drop(key);
        let url = links[0]["URI"].as_str().ok_or(
            "Direct download unavailable. Use the website / 直连下载不可用，请使用网页下载",
        )?;
        let body = worker.file(url, &mut check)?;
        receive(ctx, worker, &n, &file, body, progress)
    })
}
fn receive(
    ctx: &Context,
    worker: &http::Worker<'_>,
    n: &str,
    file: &Value,
    mut body: reqwest::Response,
    progress: &mut dyn FnMut(u64, u64) -> Result<()>,
) -> Result<Download> {
    let file_id = &file["id"];
    let size = file["size"].as_u64();
    let length = body.content_length();
    if size.is_some() && length.is_some() && size != length {
        return Err(INCOMPLETE.into());
    }
    // A close-delimited HTTP/1 body has no distinguishable completion signal.
    // Require either a known size or explicit message framing before accepting it.
    if size.is_none()
        && length.is_none()
        && !matches!(
            body.version(),
            reqwest::Version::HTTP_2 | reqwest::Version::HTTP_3
        )
        && !body
            .headers()
            .get(reqwest::header::TRANSFER_ENCODING)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"chunked"))
    {
        return Err(INCOMPLETE.into());
    }
    let ext = file["name"].as_str().and_then(extension).ok_or(UNKNOWN)?;
    let metadata = json!({"id":n,"domain":ctx.domain,"fileId":file_id,"filename":file["name"],"version":clean(&file["version"],80)});
    files::inspect(ctx.workspace)?;
    fs::create_dir_all(ctx.workspace).map_err(|e| e.to_string())?;
    files::inspect(ctx.workspace)?;
    let directory = tempfile::Builder::new()
        .prefix(".nexus-")
        .tempdir_in(ctx.workspace)
        .map_err(|e| e.to_string())?;
    let path = directory.path().join(format!("Nexus-{n}-{file_id}.{ext}"));
    save_body(
        |check| {
            worker.wait(check, async {
                body.chunk().await.map_err(|_| INCOMPLETE.to_owned())
            })
        },
        &path,
        &ext,
        size.or(length),
        progress,
    )?;
    Ok(Download {
        path,
        nexus: metadata,
        _directory: directory,
    })
}
#[cfg(test)]
#[path = "download_tests.rs"]
mod download_tests;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_are_strict_and_game_scoped() {
        assert_eq!(
            id(
                &json!("https://www.nexusmods.com/eldenring/mods/42?tab=files"),
                "eldenring"
            )
            .unwrap(),
            "42"
        );
        for s in [
            "0",
            "01",
            "-12",
            "1/../2",
            "1234567890",
            "https://www.nexusmods.com/sekiro/mods/42",
            "https://evil.net/eldenring/mods/12",
            "https://www.nexusmods.com/eldenring/mods/1/more",
        ] {
            assert!(id(&json!(s), "eldenring").is_err())
        }
    }
    #[test]
    fn large_archives_are_visible_but_cannot_request_a_direct_link() {
        let files = checked_files(&json!({"files":[
            {"file_id":1,"file_name":"normal.zip","size_in_bytes":MAX_DIRECT_BYTES},
            {"file_id":2,"file_name":"large.7z","size_in_bytes":"9004544222"},
            {"file_id":3,"file_name":"limit.rar","size_in_bytes":MAX_BROWSER_BYTES},
            {"file_id":4,"file_name":"oversized.zip","size_in_bytes":MAX_BROWSER_BYTES+1},
            {"file_id":5,"file_name":"zero.zip","size_in_bytes":0},
            {"file_id":6,"file_name":"over.zip","size_in_bytes":MAX_DIRECT_BYTES+1}
        ]}))
        .unwrap();
        assert_eq!(files.len(), 4);
        assert!(files[0]["browserOnly"].is_null());
        assert!(direct_file(files.clone(), 1).is_ok());
        for id in [2, 3, 6] {
            let item = selected(files.clone(), id).unwrap();
            assert_eq!(item["browserOnly"], true);
            assert!(
                direct_file(files.clone(), id)
                    .unwrap_err()
                    .contains("384 MiB")
            );
        }
        for id in [4, 5] {
            assert!(selected(files.clone(), id).is_err());
        }
    }

    #[test]
    fn rounded_sizes_can_route_to_browser_without_claiming_an_exact_length() {
        let files = checked_files(&json!({"files":[
            {"file_id":1,"file_name":"estimate.zip","size_kb":"8192001"},
            {"file_id":2,"file_name":"small.zip","size_in_kb":512},
            {"file_id":3,"file_name":"exact.zip","size_in_bytes":377,"size_kb":8192001},
            {"file_id":4,"file_name":"above-local.7z","size_in_kb":(MAX_BROWSER_BYTES >> 10) + 1},
            {"file_id":5,"file_name":"no-unit.zip","size":8192001},
            {"file_id":6,"file_name":"overflow.7z","size_in_kb":u64::MAX}
        ]}))
        .unwrap();
        assert_eq!(files.len(), 4);
        let large = selected(files.clone(), 1).unwrap();
        assert_eq!(large["estimatedBytes"], 8_192_001u64 * 1024);
        assert!(large.get("size").is_none());
        assert_eq!(direct_file(files.clone(), 1).unwrap_err(), USE_BROWSER);
        assert_eq!(
            direct_file(files.clone(), 2).unwrap()["estimatedBytes"],
            512 * 1024
        );
        assert_eq!(direct_file(files.clone(), 3).unwrap()["size"], 377);
        assert!(selected(files.clone(), 4).is_err());
        assert!(selected(files, 5).unwrap().get("estimatedBytes").is_none());
    }

    #[test]
    fn remote_filename_size_and_content_types_are_restricted() {
        let mut data =
            json!({"file_id":5,"file_name":"ok.7z","size_in_bytes":3500,"version":"1.2.0"});
        assert_eq!(convert_file(&data).unwrap()["size"], 3500);
        for name in [
            "../bad.zip",
            "con.zip",
            "installer.exe",
            "archive.zip:ads",
            "foo.dll",
            "a\\b.zip",
        ] {
            data["file_name"] = json!(name);
            assert!(convert_file(&data).is_none())
        }
        data["file_name"] = json!("ok.zip");
        data["size_in_bytes"] = json!(MAX_BROWSER_BYTES + 1);
        assert!(convert_file(&data).is_none());
        data["size_in_bytes"] = json!(400);
        data["category_name"] = json!("Archived");
        assert!(convert_file(&data).is_none());
        assert!(data_image(b"<svg>").is_none());
        assert!(data_image(b"\x89PNG\r\n\x1a\n...").is_some());
    }
    #[test]
    fn bounded_synthetic_downloads_validate_length_magic_and_cancellation() {
        fn once(
            bytes: &[u8],
        ) -> impl FnMut(&mut dyn FnMut() -> Result<()>) -> Result<Option<Vec<u8>>> {
            let mut chunk = Some(bytes.to_owned());
            move |_| Ok(chunk.take())
        }
        let temp = tempfile::tempdir().unwrap();
        let path = |n| temp.path().join(format!("{n}.zip"));
        let bytes = b"PK\x03\x04data";
        let ok = &mut |_, _| Ok(());
        assert_eq!(
            save_body(once(bytes), &path(0), "zip", Some(MAX_DIRECT_BYTES + 1), ok).unwrap_err(),
            USE_BROWSER
        );
        assert!(!path(0).exists());
        save_body(once(bytes), &path(1), "zip", Some(8), ok).unwrap();
        assert_eq!(fs::read(path(1)).unwrap(), bytes);
        assert!(save_body(once(bytes), &path(2), "zip", Some(9), ok).is_err());
        assert!(save_body(once(b"notazip!"), &path(3), "zip", None, ok).is_err());
        assert_eq!(
            save_body(once(bytes), &path(4), "zip", None, &mut |_, _| Err(
                "stop".into()
            ))
            .unwrap_err(),
            "stop"
        );
    }
}
