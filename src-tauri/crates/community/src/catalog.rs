//! Only read a community profile that belongs to the catalogue revision the user inspected.
use crate::{Context, Result, http};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::sync::LazyLock;
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::{Duration, Instant},
};

pub const URL: &str = "https://github.com/me3-manager/me3-profiles";
const BAD: &str = "Community catalog unavailable / 社区方案列表不可用";
const STALE: &str = "Community profiles changed. Refresh the catalog / 社区方案已变更，请刷新列表";
const MISMATCH: &str =
    "Profile content differs from catalog / 方案内容与社区列表不符，请刷新后重试";
const LIMIT: u64 = 2 << 20;
type Cache = HashMap<String, (Instant, Value)>;
static CATALOG: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(HashMap::new()));
fn digest(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn safe_name(file: &str) -> bool {
    file.len() <= 1024
        && !file.contains(['\\', ':'])
        && !file.contains(char::is_control)
        && file
            .split('/')
            .all(|s| !s.is_empty() && !s.starts_with('.'))
}
fn entries(tree: &Value, game: &str) -> Result<Value> {
    let revision = tree["sha"].as_str().filter(|s| digest(s)).ok_or(BAD)?;
    let items = tree["tree"].as_array().ok_or(BAD)?;
    if tree["truncated"] == true {
        return Err(BAD.into());
    }
    let prefix = format!("contents/{game}/");
    let mut scripts = HashSet::new();
    for path in items
        .iter()
        .filter_map(|item| item["path"].as_str())
        .filter(|p| {
            p.starts_with(&prefix) && p.to_ascii_lowercase().ends_with(".py") && safe_name(p)
        })
    {
        for (at, _) in path.match_indices('/') {
            if at >= prefix.len() {
                scripts.insert(&path[..at]);
            }
        }
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if item["type"] != "blob" || !matches!(item["mode"].as_str(), Some("100644" | "100755")) {
            continue;
        }
        let Some(path) = item["path"].as_str().filter(|p| {
            p.starts_with(&prefix) && safe_name(p) && p.to_ascii_lowercase().ends_with(".me3")
        }) else {
            continue;
        };
        let Some(blob) = item["sha"].as_str().filter(|s| digest(s)) else {
            continue;
        };
        let Some(size) = item["size"].as_u64().filter(|n| (1..=LIMIT).contains(n)) else {
            continue;
        };
        if !seen.insert(path) {
            return Err(BAD.into());
        }
        let (folder, file) = path.rsplit_once('/').ok_or(BAD)?;
        let name: String = file[..file.len() - 4].chars().take(150).collect();
        out.push(json!({"file":path,"name":name,"blob":blob,"size":size,"script":scripts.contains(folder)}));
        if out.len() == 300 {
            break;
        }
    }
    Ok(json!({"revision":revision,"time":crate::now(),"entries":out}))
}
pub fn list(ctx: &Context, refresh: bool) -> Result<Value> {
    list_with(&CATALOG, ctx.profile_game, refresh, || {
        let body = http::github_tree(&http::client()?)?;
        serde_json::from_slice(&body).map_err(|_| BAD.into())
    })
}
fn list_with(
    cache: &Mutex<Cache>,
    game: &str,
    refresh: bool,
    fetch: impl FnOnce() -> Result<Value>,
) -> Result<Value> {
    if !refresh
        && let Some((instant, value)) = cache.lock().map_err(|_| BAD)?.get(game)
        && instant.elapsed() < Duration::from_secs(600)
    {
        return Ok(value.clone());
    }
    let result = (|| -> Result<Value> {
        let tree = fetch()?;
        // One public tree response covers all five games. Keep the same revision
        // when switching games, without consuming another unauthenticated request.
        let instant = Instant::now();
        let mut updated = HashMap::new();
        for id in [
            "eldenring",
            "nightreign",
            "sekiro",
            "darksouls3",
            "armoredcore6",
        ] {
            updated.insert(id.to_owned(), (instant, entries(&tree, id)?));
        }
        let page = updated.get(game).ok_or(BAD)?.1.clone();
        *cache.lock().map_err(|_| BAD)? = updated;
        Ok(page)
    })();
    match result {
        Err(error) => {
            let mut pages = cache.lock().map_err(|_| BAD)?;
            for (_, page) in pages.values_mut() {
                page["stale"] = Value::Bool(true);
            }
            pages.get(game).map(|(_, value)| value.clone()).ok_or(error)
        }
        value => value,
    }
}
fn selected(page: &Value, file: &Value, revision: &Value) -> Result<Value> {
    if &page["revision"] != revision {
        return Err(STALE.into());
    }
    page["entries"]
        .as_array()
        .and_then(|items| items.iter().find(|row| &row["file"] == file))
        .cloned()
        .ok_or_else(|| STALE.into())
}
fn document(item: &Value, revision: &Value, bytes: &[u8]) -> Result<Value> {
    // Git identifies a blob by hashing its type, length, a NUL and the exact bytes.
    let mut hash = Sha1::new();
    hash.update(format!("blob {}\0", bytes.len()).as_bytes());
    hash.update(bytes);
    let mut oid = String::with_capacity(40);
    for byte in hash.finalize() {
        use std::fmt::Write;
        write!(&mut oid, "{byte:02x}").map_err(|_| MISMATCH)?;
    }
    if item["size"].as_u64() != Some(bytes.len() as u64)
        || item["blob"] != oid
        || bytes.contains(&0)
    {
        return Err(MISMATCH.into());
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| MISMATCH)?
        .trim_start_matches('\u{feff}');
    Ok(
        json!({"name":item["name"],"file":item["file"],"revision":revision,"script":item["script"],"text":text}),
    )
}
pub fn import(
    ctx: &Context,
    file: &Value,
    revision: &Value,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<Value> {
    let item = {
        let cache = CATALOG.lock().map_err(|_| STALE)?;
        selected(&cache.get(ctx.profile_game).ok_or(STALE)?.1, file, revision)?
    };
    let blob = item["blob"].as_str().filter(|s| digest(s)).ok_or(STALE)?;
    let data = http::with_worker(http::API_TIMEOUT, |worker| worker.blob(blob, check))?;
    let profile = document(&item, revision, &data)?;
    check()?;
    Ok(profile)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refresh_errors_preserve_verified_pages_without_mixing_games_or_hiding_staleness() {
        let cache = Mutex::new(Cache::new());
        let offline = || Err("offline".to_owned());
        assert_eq!(
            list_with(&cache, "sekiro", false, offline).unwrap_err(),
            "offline"
        );
        let id = "a".repeat(40);
        let tree = json!({"sha":id,"tree":[{"type":"blob","mode":"100644","path":"contents/sekiro/folder/only.me3","size":6,"sha":id}]});
        let page = list_with(&cache, "sekiro", false, || Ok(tree.clone())).unwrap();
        assert_eq!(page["entries"][0]["name"], "only");
        let no_fetch = || panic!("cache should be reused");
        let second = list_with(&cache, "eldenring", false, no_fetch).unwrap();
        assert_eq!(second["entries"], json!([]));
        let invalid = json!({"sha":"b".repeat(40),"truncated":true,"tree":[]});
        for stale in [
            list_with(&cache, "sekiro", true, || Ok(invalid)).unwrap(),
            list_with(&cache, "sekiro", true, offline).unwrap(),
            list_with(&cache, "sekiro", false, no_fetch).unwrap(),
        ] {
            assert_eq!(stale["stale"], true);
            assert_eq!(stale["revision"], id);
            assert_eq!(stale["entries"], page["entries"]);
        }
        let different = list_with(&cache, "eldenring", false, no_fetch).unwrap();
        assert_eq!(different["stale"], true);
        assert_eq!(different["entries"], json!([]));
        let recovered = list_with(&cache, "sekiro", true, || Ok(tree)).unwrap();
        assert!(recovered["stale"].is_null());
    }
    #[test]
    fn only_verified_game_profiles_are_imported_and_scripts_are_flagged() {
        let id = "ce013625030ba8dba906f756967f9e9ca394464a"; // git hash-object of "hello\n"
        let file = "contents/eldenring/Folder/test.me3";
        let row = |name: &str, mode: &str| json!({"type":"blob","mode":mode,"path":name,"sha":id,"size":6});
        let mut tree = json!({"sha":id,"truncated":false,"tree":[
            row(file,"100644"),row("contents/eldenring/Folder/setup.py","100755"),
            row("contents/eldenring/a.me3","120000"),row("contents/sekiro/b.me3","100644"),
            row("contents/eldenring/../bad.me3","100644"),row("contents/eldenring/arch.zip","100644")
        ]});
        let page = entries(&tree, "eldenring").unwrap();
        assert_eq!(page["entries"].as_array().unwrap().len(), 1);
        let item = selected(&page, &json!(file), &json!(id)).unwrap();
        assert_eq!(item["script"], true);
        assert_eq!(
            document(&item, &json!(id), b"hello\n").unwrap()["text"],
            "hello\n"
        );
        assert!(document(&item, &json!(id), b"world\n").is_err());
        assert!(selected(&page, &json!(file), &json!("unseen")).is_err());
        assert!(selected(&page, &json!("other"), &json!(id)).is_err());
        tree["truncated"] = json!(true);
        assert!(entries(&tree, "eldenring").is_err());
    }
}
