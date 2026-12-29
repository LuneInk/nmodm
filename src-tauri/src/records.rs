//! Public Nightreign match records. Only a submitted search goes online.
//! Neither arbitrary URLs nor account credentials cross this boundary.
use anyhow::{Context, Result, bail, ensure};
use reqwest::{blocking::Client, redirect::Policy};
use serde_json::{Value, json};
use std::{io::Read, time::Duration};
use url::Url;

const SEARCH: &str = "https://www.nightreigngg.com/api/searchUser";
const HISTORY: &str = "https://nightreigngg.onrender.com/api/getRunHistory";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const NETWORK: &str =
    "Record service unavailable. Try again later / 战绩服务暂时无法连接，请稍后再试";
const INVALID: &str = "Unexpected response from the record service / 战绩服务返回了无效数据";
const BAD_NAME: &str = "Enter a name or a 17-digit Steam ID / 请输入玩家名称或 17 位 Steam ID";
const MISSING: &str = "No uploaded records for this player / 没有找到该玩家上传的战绩";
fn id(text: &str) -> bool {
    text.len() == 17 && text.bytes().all(|v| v.is_ascii_digit())
}
fn name(v: &Value) -> Option<&str> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 128 && !s.chars().any(char::is_control))
}
fn player_id(v: &Value) -> Option<String> {
    let value = v
        .get("steamID")
        .or_else(|| v.get("steamId"))
        .or_else(|| v.get("steam_id"))?;
    let number = match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_u64()?.to_string(),
        _ => return None,
    };
    id(&number).then_some(number)
}
fn decode(input: impl Read, limit: u64) -> Result<Value> {
    let mut body = Vec::new();
    input
        .take(limit + 1)
        .read_to_end(&mut body)
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    ensure!(body.len() as u64 <= limit, INVALID);
    serde_json::from_slice(&body).map_err(|_| anyhow::anyhow!(INVALID))
}
fn fetch(url: Url) -> Result<Value> {
    let client = Client::builder()
        .https_only(true)
        .redirect(Policy::none())
        .user_agent(concat!("Nmodm/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    let limit = if url.path() == "/api/searchUser" {
        256 * 1024
    } else {
        MAX_BYTES
    };
    let response = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    match response.status().as_u16() {
        200 => {}
        404 => bail!(MISSING),
        429 => bail!("Too many searches. Please wait / 查询过于频繁，请稍后再试"),
        _ => bail!(NETWORK),
    }
    ensure!(
        response.content_length().is_none_or(|n| n <= limit),
        INVALID
    );
    decode(response, limit)
}
pub fn search(query: &str) -> Result<Value> {
    lookup(query, fetch)
}
fn lookup(query: &str, mut get: impl FnMut(Url) -> Result<Value>) -> Result<Value> {
    let query = query.trim();
    ensure!(
        !query.is_empty() && query.chars().count() <= 64 && !query.chars().any(char::is_control),
        BAD_NAME
    );
    let (steam, mut display) = if id(query) {
        (query.to_owned(), None)
    } else {
        let url = Url::parse_with_params(SEARCH, &[("name", query)])?;
        let hits = get(url)?;
        let hits = hits.as_array().context(INVALID)?;
        ensure!(hits.len() <= 1000, INVALID);
        let selected = hits
            .iter()
            .find(|v| {
                name(&v["username"])
                    .or_else(|| name(&v["name"]))
                    .is_some_and(|n| n.eq_ignore_ascii_case(query))
            })
            .or_else(|| hits.first())
            .context("Player not found / 没有找到该玩家")?;
        (
            player_id(selected).context(INVALID)?,
            name(&selected["username"])
                .or_else(|| name(&selected["name"]))
                .map(str::to_owned),
        )
    };
    let url = Url::parse_with_params(HISTORY, &[("steamID", steam.as_str())])?;
    let results = get(url)?;
    let games = results.as_array().context(INVALID)?;
    ensure!(!games.is_empty(), MISSING);
    ensure!(
        games.len() <= 50_000 && games.iter().all(|g| g["win"].is_boolean()),
        INVALID
    );
    let mut wins = 0usize;
    let mut matched = None;
    for game in games {
        if game["win"] == true {
            wins += 1;
        }
        if matched.is_none()
            && let Some(players) = game["players"].as_array()
        {
            matched = players
                .iter()
                .find(|p| player_id(p).as_deref() == Some(steam.as_str()))
                .and_then(|p| name(&p["name"]))
                .map(str::to_owned);
        }
    }
    if let Some(s) = matched {
        display = Some(s);
    }
    // Do not silently display a teammate or manufacture a play-time statistic.
    Ok(
        json!({"success":true,"player":{"steamID":steam,"username":display.as_deref().unwrap_or(query),
        "totalGames":games.len(),"totalWins":wins,"timePlayed":0}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encoded_lookup_uses_the_exact_match_and_never_the_first_teammate() -> Result<()> {
        let mut seen = 0;
        let value = lookup("  李 & J?  ", |url| {
            seen += 1;
            let pairs = url.query_pairs().collect::<Vec<_>>();
            assert_eq!(pairs.len(), 1);
            if seen == 1 {
                assert_eq!(url.host_str(), Some("www.nightreigngg.com"));
                assert_eq!(pairs[0].1, "李 & J?");
                return Ok(
                    json!([{"username":"Other","steamID":"76561199000000001"},{"username":"李 & J?","steamID":"76561199000000002"}]),
                );
            }
            assert_eq!(url.host_str(), Some("nightreigngg.onrender.com"));
            assert_eq!(pairs[0].1, "76561199000000002");
            Ok(
                json!([{"players":[{"name":"Other"},{"name":"目标","steamId":76561199000000002u64}],"win":true},{"win":false}]),
            )
        })?;
        assert_eq!(seen, 2);
        assert_eq!(value["player"]["username"], "目标");
        assert_eq!(value["player"]["totalWins"], 1);
        assert_eq!(value["player"]["totalGames"], 2);
        Ok(())
    }
    #[test]
    fn steam_ids_skip_search_and_do_not_leak_teammates() -> Result<()> {
        let key = "76561199000000003";
        let v = lookup(key, |url| {
            assert_eq!(url.path(), "/api/getRunHistory");
            Ok(json!([{"win":true,"players":[{"name":"teammate"}]}]))
        })?;
        assert_eq!(v["player"]["username"], key);
        assert!(!v.to_string().contains("teammate"));
        Ok(())
    }
    #[test]
    fn rejects_invalid_input_and_bad_responses() {
        for q in ["  ", "a\nb", &"界".repeat(65)] {
            assert!(lookup(q, |_| panic!("should not request")).is_err());
        }
        for v in [json!([]), json!({}), json!([{"steamID":"?x=2"}])] {
            assert!(
                lookup("somebody", |url| {
                    assert_eq!(url.path(), "/api/searchUser");
                    Ok(v.clone())
                })
                .is_err()
            );
        }
        for v in [json!([]), json!({}), json!([{"win":1}]), json!([null])] {
            assert!(lookup("76561199000000000", |_| Ok(v.clone())).is_err());
        }
        assert!(decode(&b"[1,2,3]"[..], 4).is_err());
        assert!(decode(&b"[1]"[..], 3).is_ok());
    }
}
