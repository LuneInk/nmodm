//! Mod configuration editing and schema-aware merge. Only values present in both
//! versions survive. Hidden manager files never merge.
use crate::{paths::*, Request};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

pub(crate) fn editable(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    !low.split(['/', '\\'])
        .any(|part| part.starts_with('.') || matches!(part, "nmodm.json" | "external_mods.json"))
        && matches!(
            low.rsplit_once('.'),
            Some((_, "ini" | "cfg" | "conf" | "json" | "toml"))
        )
}

// The active profile can change while the editor is open. Identical defaults
// in two different Mods directories must never authorize each other's writes.
pub fn config_version(path: &Path, content_hash: &str) -> String {
    hash(format!("{}\0{content_hash}", path.display()))
}

pub(crate) fn config(
    layout: &Layout,
    req: &Request,
    notify: &mut crate::Progress<'_>,
) -> Result<Value> {
    let name = req.name()?.replace('\\', "/");
    ensure!(
        name.contains('/') && editable(&name),
        "Unsupported Mod configuration / 此配置不可编辑"
    );
    let path = layout.edit_path(&name, false)?;
    let original = read_text(&path)?;
    let version = config_version(&path, &hash(&original));
    if req.action == "config" {
        return Ok(json!({"content":original.trim_start_matches('\u{feff}'),"version":version}));
    }
    ensure!(
        req.version.as_deref() == Some(version.as_str()),
        "Configuration or Mod directory changed. Reopen the file / 配置内容或 Mod 目录已改变，请重新打开文件"
    );
    let raw = req
        .content
        .as_deref()
        .context("Missing content")?
        .trim_start_matches('\u{feff}');
    ensure!(
        !raw.contains(['\0', '\u{fffd}']) && raw.len() as u64 <= MAX_TEXT,
        "Invalid configuration / 配置内容无效"
    );
    if name.to_ascii_lowercase().ends_with(".json") {
        serde_json::from_str::<Value>(raw)?;
    }
    if name.to_ascii_lowercase().ends_with(".toml") {
        raw.parse::<toml::Table>()?;
    }
    let text = style(&original, raw);
    ensure!(
        text.len() as u64 <= MAX_TEXT,
        "Configuration exceeds 2 MiB / 配置不能超过 2 MiB"
    );
    // A reverted edit must not overwrite the last useful backup.
    if text == original {
        return Ok(json!({"version": version}));
    }
    let backup = path.with_file_name(format!("{}.nmodm.bak", file_name(&path)?));
    ensure!(
        original == read_text(&path)?,
        "Configuration changed / 配置已更改"
    );
    notify("commit", &name, 0, 0).map_err(anyhow::Error::msg)?;
    atomic_write(&backup, original.as_bytes(), false)?;
    ensure!(
        original == read_text(&path)?,
        "Configuration changed / 配置已更改"
    );
    atomic_write(&path, text.as_bytes(), false)?;
    Ok(json!({"version":config_version(&path, &hash(&text))}))
}

fn style(reference: &str, value: &str) -> String {
    let mut text = if reference.contains("\r\n") {
        value.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        value.to_owned()
    };
    if reference.starts_with('\u{feff}') && !text.starts_with('\u{feff}') {
        text.insert(0, '\u{feff}');
    }
    text
}
fn merge_json(old: &Value, new: &mut Value, depth: u8) {
    if depth >= 32 {
        return;
    }
    if let (Some(a), Some(b)) = (old.as_object(), new.as_object_mut()) {
        for (key, value) in b {
            if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
                continue;
            }
            if let Some(prev) = a.get(key) {
                if value.is_object() {
                    merge_json(prev, value, depth + 1);
                } else if !prev.is_null()
                    && std::mem::discriminant(prev) == std::mem::discriminant(value)
                {
                    *value = prev.clone();
                }
            }
        }
    }
}
fn merge_toml(old: &toml::Table, new: &mut toml::Table, depth: u8) {
    if depth >= 32 {
        return;
    }
    for (key, value) in new {
        if let Some(prev) = old.get(key) {
            if let (Some(a), Some(b)) = (prev.as_table(), value.as_table_mut()) {
                merge_toml(a, b, depth + 1);
            } else if std::mem::discriminant(prev) == std::mem::discriminant(value) {
                *value = prev.clone();
            }
        }
    }
}
fn merge_ini(old: &str, new: &str) -> String {
    let mut map = HashMap::new();
    let mut result = String::with_capacity(new.len());
    for (pass, text) in [old, new].into_iter().enumerate() {
        let mut group = String::new();
        for line in text.split_inclusive('\n') {
            let stripped = line.trim();
            if let Some(section) = stripped.strip_prefix('[').and_then(|s| s.split_once(']')) {
                group = section.0.trim().to_lowercase();
            }
            if !stripped.starts_with([';', '#', '[']) {
                if let Some((key, rest)) = line.split_once('=') {
                    let name = key.trim().to_lowercase();
                    let content = rest.trim_start_matches([' ', '\t']);
                    let info = content
                        .char_indices()
                        .find(|(i, c)| {
                            matches!(c, '#' | ';') && content[..*i].ends_with(char::is_whitespace)
                        })
                        .map(|(i, _)| i)
                        .unwrap_or(content.len());
                    let val = content[..info].trim_end();
                    if !name.is_empty() {
                        let id = (group.clone(), name);
                        if pass == 0 {
                            map.insert(id, val);
                        } else if let Some(preserved) = map.get(&id) {
                            result.push_str(&line[..line.len() - content.len()]);
                            result.push_str(preserved);
                            result.push_str(&content[val.len()..]);
                            continue;
                        }
                    }
                }
            }
            if pass == 1 {
                result.push_str(line);
            }
        }
    }
    result
}
fn merge_one(path: &str, old: &str, new: &str) -> Result<Option<String>> {
    let a = old.trim_start_matches('\u{feff}');
    let b = new.trim_start_matches('\u{feff}');
    let lower = path.to_ascii_lowercase();
    let merged = if lower.ends_with(".json") {
        let previous: Value = serde_json::from_str(a)?;
        let mut current: Value = serde_json::from_str(b)?;
        let before = current.clone();
        merge_json(&previous, &mut current, 0);
        if before == current {
            return Ok(None);
        }
        serde_json::to_string_pretty(&current)? + "\n"
    } else if lower.ends_with(".toml") {
        let previous: toml::Table = a.parse()?;
        let mut current: toml::Table = b.parse()?;
        let before = current.clone();
        merge_toml(&previous, &mut current, 0);
        if before == current {
            return Ok(None);
        }
        toml::to_string(&current)?
    } else {
        merge_ini(a, b)
    };
    let styled = style(new, &merged);
    Ok((styled != new && styled.len() as u64 <= MAX_TEXT).then_some(styled))
}

/// Incoming is disposable staging. Never touch the live version while merging.
pub(crate) fn merge(previous: &Path, incoming: &Path, candidates: &[String]) -> Result<usize> {
    let (mut merged, mut budget) = (0, 16 * MIB);
    for name in candidates {
        let source = previous.join(name);
        let target = incoming.join(name);
        let Some(before) = stat_local(&source)? else {
            continue;
        };
        let Some(after) = stat_local(&target)? else {
            continue;
        };
        if before.len() > MAX_TEXT || after.len() > MAX_TEXT || before.len() + after.len() > budget
        {
            continue;
        }
        budget -= before.len() + after.len();
        let (Ok(old), Ok(new)) = (read_text(&source), read_text(&target)) else {
            continue;
        };
        if old == new {
            continue;
        }
        if let Ok(Some(data)) = merge_one(name, &old, &new) {
            atomic_write(&target, data.as_bytes(), false)?;
            merged += 1;
        }
    }
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_compatible_settings_survive() {
        let merged = merge_one(
            "a.ini",
            "[x]\nk=on\nunused=9",
            "[X]\r\nK = off ; note\r\nextra=2\r\n",
        )
        .unwrap()
        .unwrap();
        assert_eq!(merged, "[X]\r\nK = on ; note\r\nextra=2\r\n");
        let json = merge_one(
            "a.json",
            r#"{"old":1,"a":{"x":7},"b":9}"#,
            r#"{"a":{"x":0},"b":"s","c":2}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&json).unwrap(),
            json!({"a":{"x":7},"b":"s","c":2})
        );
        let toml = merge_one("a.toml", "[s]\nx=2\ny=3", "[s]\nx=0\nz=9")
            .unwrap()
            .unwrap();
        let parsed = toml.parse::<toml::Table>().unwrap();
        assert_eq!(parsed["s"]["x"].as_integer(), Some(2));
        assert!(parsed["s"].get("y").is_none());
    }
}
