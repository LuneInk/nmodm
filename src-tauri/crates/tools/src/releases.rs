//! All request URLs are constructed locally. Only release data is accepted from GitHub.
use crate::Result;
use regex::Regex;
use reqwest::{
    blocking::{Client, Response},
    redirect::Policy,
};
use semver::Version;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io::Read, time::Duration};
use url::Url;

pub const MAX_DOWNLOAD: u64 = 256 * 1024 * 1024;
const META_LIMIT: u64 = 6 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repo {
    Me3,
    EasyTier,
    App,
}
impl Repo {
    pub fn path(self) -> &'static str {
        match self {
            Self::Me3 => "garyttierney/me3",
            Self::EasyTier => "EasyTier/EasyTier",
            Self::App => "LuneInk/nmodm",
        }
    }
    pub fn zip(self, tag: &str) -> String {
        match self {
            Self::Me3 => "me3-windows-amd64.zip".into(),
            Self::EasyTier => format!("easytier-windows-x86_64-v{}.zip", version(tag)),
            Self::App => String::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    #[serde(rename = "tag_name")]
    pub tag: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "published_at", default)]
    pub date: Option<String>,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}
#[derive(Debug, Clone, Deserialize)]
struct Asset {
    name: String,
    digest: Option<String>,
    size: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct Artifact {
    pub repo: Repo,
    pub tag: String,
    pub name: String,
    pub digest: String,
    pub size: Option<u64>,
    pub prerelease: bool,
}
impl Artifact {
    pub fn url(&self) -> String {
        format!(
            "https://github.com/{}/releases/download/{}/{}",
            self.repo.path(),
            self.tag,
            self.name
        )
    }
}
pub fn version(tag: &str) -> &str {
    tag.strip_prefix('v').unwrap_or(tag)
}
pub fn valid_tag(tag: &str) -> bool {
    !tag.is_empty() && tag.len() <= 64 && Version::parse(version(tag)).is_ok()
}
pub fn valid_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}
impl Release {
    fn valid(&self) -> bool {
        valid_tag(&self.tag) && !self.draft
    }
    fn has(&self, name: &str) -> bool {
        self.assets.iter().any(|a| a.name == name)
    }
    pub fn summary(&self, repo: Repo) -> Value {
        let name = self
            .name
            .as_deref()
            .filter(|t| t.len() <= 200)
            .unwrap_or(&self.tag);
        json!({"tagName":self.tag,"version":version(&self.tag),"name":name,"publishedAt":self.date,
            "prerelease":self.prerelease,"hasPortable":self.artifact(repo,false).is_ok(),"hasInstaller":self.artifact(repo,true).is_ok()})
    }
    pub fn row(&self, app: bool) -> Value {
        let date = self
            .date
            .as_deref()
            .and_then(|x| x.get(..10))
            .unwrap_or_default();
        if app {
            json!({"version":self.tag,"date":date})
        } else {
            json!({"tag":self.tag,"date":date,"prerelease":self.prerelease})
        }
    }
    pub fn artifact(&self, repo: Repo, installer: bool) -> Result<Artifact> {
        if !self.valid() || repo == Repo::App || (installer && repo != Repo::Me3) {
            return Err("Invalid release / 发布版本无效".into());
        }
        let name = if installer {
            "me3_installer.exe".to_owned()
        } else {
            repo.zip(&self.tag)
        };
        let mut assets = self.assets.iter().filter(|a| a.name == name);
        let asset = assets
            .next()
            .ok_or_else(|| format!("Missing release asset / 官方版本缺少 {name}"))?;
        if assets.next().is_some() || asset.size.is_some_and(|s| !(1..=MAX_DOWNLOAD).contains(&s)) {
            return Err("Ambiguous or oversized release asset / 文件不唯一或过大".into());
        }
        let digest = asset
            .digest
            .as_deref()
            .and_then(|v| v.strip_prefix("sha256:"))
            .filter(|s| valid_hash(s))
            .ok_or("No SHA-256 from publisher / 官方未提供有效的 SHA-256，无法安全下载")?
            .to_ascii_lowercase();
        Ok(Artifact {
            repo,
            tag: self.tag.clone(),
            name,
            digest,
            size: asset.size,
            prerelease: self.prerelease,
        })
    }
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "api.github.com"
                    | "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}
pub fn client() -> Result<Client> {
    Client::builder()
        .user_agent("Nmodm-tools/2.0")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(22))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !allowed(attempt.url()) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| e.without_url().to_string())
}
fn text(response: Response) -> Result<String> {
    if !response.status().is_success() || response.content_length().is_some_and(|l| l > META_LIMIT)
    {
        return Err(format!("GitHub HTTP {}", response.status()));
    }
    let mut body = String::new();
    response
        .take(META_LIMIT + 1)
        .read_to_string(&mut body)
        .map_err(|_| "Invalid GitHub response / 无法读取 GitHub 响应")?;
    if body.len() as u64 > META_LIMIT {
        return Err("Oversized release data / 官方版本数据过大".into());
    }
    Ok(body)
}

fn get(client: &Client, url: String) -> Result<Response> {
    client
        .get(url)
        .send()
        .map_err(|e| format!("GitHub: {}", e.without_url()))
}
fn api(client: &Client, repo: Repo, suffix: &str) -> Result<String> {
    text(get(
        client,
        format!(
            "https://api.github.com/repos/{}/releases{suffix}",
            repo.path()
        ),
    )?)
}
fn page(client: &Client, repo: Repo, suffix: &str) -> Result<String> {
    text(get(
        client,
        format!("https://github.com/{}/releases{suffix}", repo.path()),
    )?)
}

// Rate-limited public API: only look at GitHub-generated release headers and asset list items.
// No links in changelogs are used, even if they have the same basename as an official asset.
fn parse_list(body: &str, repo: Repo) -> Result<Vec<Release>> {
    let time = Regex::new(r#"<relative-time\b[^>]*datetime="([0-9TZ:.-]{10,36})""#).unwrap();
    let mut out = Vec::new();
    for section in body.split("<section id=\"release-").skip(1).take(50) {
        let Some((tag, section)) = section.split_once('"') else {
            continue;
        };
        if !valid_tag(tag) {
            continue;
        }
        let section = section.split("</section>").next().unwrap_or("");
        let header = section.split("markdown-body").next().unwrap_or("");
        if !header.contains(&format!("href=\"/{}/releases/tag/{tag}\"", repo.path())) {
            continue;
        }
        let date = time.captures(header).map(|v| v[1].to_owned());
        let prerelease = header.contains(">Pre-release<")
            || Version::parse(version(tag)).is_ok_and(|v| !v.pre.is_empty());
        out.push(Release {
            tag: tag.to_owned(),
            prerelease,
            date,
            name: None,
            draft: false,
            assets: Vec::new(),
        });
    }
    if out.is_empty() {
        return Err("Cannot read GitHub releases / 无法从 GitHub 读取版本列表".into());
    }
    Ok(out)
}
fn parse_assets(body: &str, repo: Repo, tag: &str) -> Vec<Asset> {
    let allowed = [repo.zip(tag), "me3_installer.exe".to_string()];
    let prefix = format!("href=\"/{}/releases/download/{tag}/", repo.path());
    let re = Regex::new(r"\bsha256:[0-9a-fA-F]{64}\b").unwrap();
    body.split("<li")
        .skip(1)
        .filter_map(|piece| {
            let (piece, _) = piece.split_once("</li>")?;
            let (name, _) = piece.split_once(&prefix)?.1.split_once('"')?;
            if name.is_empty() || !allowed.iter().any(|s| s == name) {
                return None;
            }
            let digest = re.find(piece).map(|m| m.as_str().to_owned());
            Some(Asset {
                name: name.to_owned(),
                digest,
                size: None,
            })
        })
        .collect()
}
fn with_assets(client: &Client, repo: Repo, mut release: Release) -> Result<Release> {
    if repo == Repo::App {
        return Ok(release);
    }
    if release.assets.is_empty()
        || release.assets.iter().any(|a| {
            a.digest.is_none()
                && (a.name == repo.zip(&release.tag) || a.name == "me3_installer.exe")
        })
    {
        let body = page(client, repo, &format!("/expanded_assets/{}", release.tag))?;
        release.assets = parse_assets(&body, repo, &release.tag);
    }
    Ok(release)
}
fn index(client: &Client, repo: Repo) -> Result<Vec<Release>> {
    if let Ok(doc) = api(client, repo, "?per_page=30")
        && let Ok(list) = serde_json::from_str::<Vec<Release>>(&doc)
    {
        let entries: Vec<_> = list.into_iter().filter(Release::valid).collect();
        if !entries.is_empty() {
            return Ok(entries);
        }
    }
    parse_list(&page(client, repo, "")?, repo)
}
pub fn versions(client: &Client) -> Result<Value> {
    let entries = index(client, Repo::Me3)?;
    Ok(Value::Array(
        entries
            .iter()
            .filter(|r| r.assets.is_empty() || r.has("me3-windows-amd64.zip"))
            .map(|r| r.row(false))
            .collect(),
    ))
}
fn latest_tag(repo: Repo, status: reqwest::StatusCode, url: &Url) -> Result<String> {
    let path = url.path();
    if repo == Repo::App
        && (status == reqwest::StatusCode::NOT_FOUND
            || status.is_success() && path == format!("/{}/releases", repo.path()))
    {
        return Err("No public app release / 暂无公开版本".into());
    }
    if !status.is_success() {
        return Err(format!("GitHub HTTP {status}"));
    }
    if !allowed(url) || url.host_str() != Some("github.com") {
        return Err("Invalid release origin / 发布来源无效".into());
    }
    path.strip_prefix(&format!("/{}/releases/tag/", repo.path()))
        .filter(|t| valid_tag(t))
        .map(str::to_owned)
        .ok_or_else(|| "Cannot resolve latest release / 无法定位最新正式版本".into())
}
pub fn release(
    client: &Client,
    repo: Repo,
    tag: Option<&str>,
    include_pre: bool,
) -> Result<Release> {
    if tag.is_some_and(|t| !valid_tag(t)) {
        return Err("Invalid version / 版本号无效".into());
    }
    let release = if include_pre {
        index(client, repo)?
            .into_iter()
            .next()
            .ok_or("No releases / 暂无版本")?
    } else {
        let suffix = tag
            .map(|t| format!("/tags/{t}"))
            .unwrap_or_else(|| "/latest".into());
        if let Ok(doc) = api(client, repo, &suffix)
            && let Ok(r) = serde_json::from_str::<Release>(&doc)
            && r.valid()
            && tag.map_or(!r.prerelease, |v| v == r.tag)
        {
            r
        } else if let Some(tag) = tag {
            Release {
                tag: tag.into(),
                date: None,
                prerelease: Version::parse(version(tag)).is_ok_and(|v| !v.pre.is_empty()),
                name: None,
                draft: false,
                assets: Vec::new(),
            }
        } else {
            let response = get(
                client,
                format!("https://github.com/{}/releases/latest", repo.path()),
            )?;
            let tag = latest_tag(repo, response.status(), response.url())?;
            let body = text(response)?;
            let date = Regex::new(r#"<relative-time\b[^>]*datetime="([0-9TZ:.-]{10,36})""#)
                .unwrap()
                .captures(&body)
                .map(|v| v[1].to_owned());
            Release {
                tag,
                date,
                prerelease: false,
                name: None,
                draft: false,
                assets: Vec::new(),
            }
        }
    };
    with_assets(client, repo, release)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_scope_and_checksums() {
        let section = r#"<section id="release-v1.0.0"><a href="/garyttierney/me3/releases/tag/v1.0.0"></a><relative-time datetime="2026-07-01T00:00:00Z"></relative-time></section>"#;
        let mut r = parse_list(section, Repo::Me3).unwrap().remove(0);
        assert_eq!(r.row(false)["date"], "2026-07-01");
        let item = r#"<li><a href="/garyttierney/me3/releases/download/v1.0.0/me3-windows-amd64.zip">zip</a></li>"#;
        r.assets = parse_assets(
            &(item.to_string()
                + "<li>sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</li>"),
            Repo::Me3,
            &r.tag,
        );
        assert!(r.artifact(Repo::Me3, false).is_err());
        assert_eq!(r.summary(Repo::Me3)["hasPortable"], false);
        let item = item.replace("</li>", &format!("sha256:{}</li>", "a".repeat(64)));
        r.assets = parse_assets(&item, Repo::Me3, &r.tag);
        assert_eq!(r.artifact(Repo::Me3, false).unwrap().digest, "a".repeat(64));
        assert_eq!(r.summary(Repo::Me3)["hasPortable"], true);
        assert!(parse_assets(&item, Repo::EasyTier, &r.tag).is_empty());
        assert!(parse_assets(&item, Repo::Me3, "v2.0.0").is_empty());
        r.assets.extend(r.assets.clone());
        assert!(r.artifact(Repo::Me3, false).is_err());
        assert_eq!(r.summary(Repo::Me3)["hasPortable"], false);
    }
    #[test]
    fn latest_redirects_are_scoped_and_missing_releases_are_not_updates() {
        use reqwest::StatusCode;
        let root = format!("https://github.com/{}/releases", Repo::App.path());
        let page = Url::parse(&root).unwrap();
        let link = Url::parse(&format!("{root}/tag/v2.0.0")).unwrap();
        assert_eq!(
            latest_tag(Repo::App, StatusCode::OK, &link).unwrap(),
            "v2.0.0"
        );
        for status in [StatusCode::NOT_FOUND, StatusCode::OK] {
            assert!(
                latest_tag(Repo::App, status, &page)
                    .unwrap_err()
                    .contains("No public app release")
            );
        }
        assert!(
            latest_tag(Repo::App, StatusCode::TOO_MANY_REQUESTS, &link)
                .unwrap_err()
                .contains("429")
        );
        assert!(latest_tag(Repo::Me3, StatusCode::OK, &link).is_err());
        let foreign = Url::parse(&link.as_str().replace("github.com", "example.org")).unwrap();
        assert!(latest_tag(Repo::App, StatusCode::OK, &foreign).is_err());
    }
    #[test]
    fn no_arbitrary_urls_or_downgrades_to_http() {
        for t in ["1/evil", "..", "/v1.2.3", "v1.2.3?bad", "1.0.0%2Ffoo"] {
            assert!(!valid_tag(t))
        }
        for t in [
            "http://github.com",
            "https://github.com.evil.org",
            "https://example.org@github.com",
            "https://github.com:5555",
        ] {
            assert!(!allowed(&Url::parse(t).unwrap()))
        }
    }
}
