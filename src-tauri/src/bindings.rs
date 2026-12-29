//! Community profile requirements are inert until explicitly linked to a
//! locally scanned resource. A profile and its config overrides commit together.
use crate::{codec::*, games::Profile, inventory, profiles, storage::*};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

fn short(v: &Value) -> String {
    v.as_str().unwrap_or_default().chars().take(240).collect()
}
fn rows(p: &Profile, doc: &Value) -> Result<Vec<Value>> {
    let mut out = vec![];
    for kind in KINDS {
        for (idx, e) in fields(doc, kind)?.iter().enumerate() {
            if e["nmodm_pending"] != true
                && ["nexus_link", "user_prompts", "config_overrides"]
                    .iter()
                    .all(|k| e.get(k).is_none())
            {
                continue;
            }
            let id = e["nexus_link"]
                .as_str()
                .map(|s| profiles::nexus_id(p, s))
                .transpose()?;
            let mut prompts = vec![];
            for item in e["user_prompts"].as_array().into_iter().flatten().take(30) {
                let key = short(&item["key"]);
                if key.is_empty() {
                    continue;
                }
                prompts.push(json!({"key":key,"label":short(&item["label"]),"description":short(&item["description"]),"required":item["required"]==true,"type":short(&item["type"])}));
            }
            let hint = short(&e["nexus_file_name"]);
            let path = strval(&e["path"])?;
            let name = [short(&e["install_name"]), hint.clone(), short(&e["id"])]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or_else(|| base_name(path).to_owned());
            let configs = match &e["config"] {
                Value::Array(v) => v
                    .iter()
                    .take(80)
                    .map(short)
                    .filter(|s| !s.is_empty())
                    .collect(),
                Value::String(s) => vec![s.clone()],
                _ => vec![],
            };
            let mut row = json!({"section":kind,"index":idx,"name":name,"hint":hint,"folder":short(&e["mod_folder"]),"pending":e["nmodm_pending"]==true,"path":path,"prompts":prompts,"configs":configs,"overrides":e.get("config_overrides").cloned().unwrap_or(json!({}))});
            if let Some(id) = id {
                row["id"] = json!(id)
            }
            out.push(row);
        }
    }
    Ok(out)
}
pub fn requirements(p: &Profile) -> Result<Value> {
    let detail = profiles::editor(p)?;
    let rows = rows(p, &parse(strval(&detail["content"])?, p)?)?;
    let mut result = json!({"rows":rows,"version":detail["version"],"packages":[],"natives":[]});
    if !rows.is_empty() && detail["active"] == true {
        let scan = inventory::scan(p)?;
        for kind in KINDS {
            for item in fields(&scan, kind)? {
                if item["missing"] != true && item["isExternal"] != true {
                    list(&mut result[kind])?.push(item[key(kind)].clone())
                }
            }
        }
    }
    Ok(result)
}
fn checked(s: &str) -> Result<&str> {
    ensure!(
        !s.is_empty()
            && s.len() <= 160
            && !s.contains(|c: char| c.is_control() || "[]=;#".contains(c))
            && s.trim() == s
            && !matches!(s, "__proto__" | "constructor" | "prototype"),
        "Invalid configuration key / 配置键无效"
    );
    Ok(s)
}
fn apply(file: &Path, source: &str, values: &Value) -> Result<String> {
    let mut groups = BTreeMap::<String, BTreeMap<String, Value>>::new();
    let mut put = |k: &str, value: &Value| -> Result<()> {
        let (section, name) = k.rsplit_once('.').unwrap_or(("", k));
        if !section.is_empty() {
            checked(section)?;
            for s in section.split('.') {
                checked(s)?;
            }
        }
        checked(name)?;
        ensure!(
            value.is_boolean()
                || value.is_number()
                || value
                    .as_str()
                    .is_some_and(|s| s.len() <= 2048 && !s.contains(char::is_control)),
            "Invalid setting value / 设置值无效"
        );
        ensure!(
            groups
                .entry(section.to_string())
                .or_default()
                .insert(name.to_string(), value.clone())
                .is_none(),
            "Ambiguous override / 重复的配置项"
        );
        Ok(())
    };
    let entries = values.as_object().context("Invalid override list")?;
    ensure!(entries.len() <= 512, "Too many configuration items");
    for (k, v) in entries {
        if let Some(children) = v.as_object() {
            ensure!(children.len() <= 512, "Too many configuration items");
            for (child, data) in children {
                put(&format!("{k}.{child}"), data)?;
            }
        } else {
            put(k, v)?
        }
    }
    let bom = if source.starts_with('\u{feff}') {
        "\u{feff}"
    } else {
        ""
    };
    let raw = source.trim_start_matches('\u{feff}');
    let sep = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let ext = file
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let body = if matches!(ext.as_str(), "toml" | "json") {
        let mut v: Value = if ext == "json" {
            serde_json::from_str(raw)?
        } else {
            toml::from_str(raw)?
        };
        for (section, pairs) in groups {
            let mut obj = object(&mut v)?;
            if !section.is_empty() {
                for part in section.split('.') {
                    obj = object(obj.entry(part.to_owned()).or_insert_with(|| json!({})))?
                }
            }
            for (k, v) in pairs {
                ensure!(
                    obj.get(&k)
                        .is_none_or(|old| !old.is_object() && !old.is_array()),
                    "Cannot overwrite a settings group / 不能用单个值覆盖配置组或数组"
                );
                obj.insert(k, v);
            }
        }
        if ext == "json" {
            serde_json::to_string_pretty(&v)?
        } else {
            toml::to_string_pretty(&v)?
        }
        .replace('\n', sep)
    } else {
        ensure!(
            matches!(ext.as_str(), "ini" | "cfg" | "conf"),
            "Unsupported settings format"
        );
        let mut lines: Vec<_> = raw
            .replace("\r\n", "\n")
            .split('\n')
            .map(String::from)
            .collect();
        let head = regex::Regex::new(r"^\s*\[(.*?)\]")?;
        let prop = regex::Regex::new(r"^(\s*([^;#=\s][^=]*?)\s*=\s*)(.*?)(\s+[;#].*)?$")?;
        let show = |value: &Value| {
            value
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| value.to_string())
        };
        for (section, mut pairs) in groups {
            let mut i = if section.is_empty() {
                0
            } else if let Some(i) = lines
                .iter()
                .position(|l| head.captures(l).is_some_and(|c| c[1].trim() == section))
            {
                i + 1
            } else {
                lines.push(format!("[{section}]"));
                lines.len()
            };
            while i < lines.len() && !lines[i].trim_start().starts_with('[') {
                if let Some(m) = prop.captures(&lines[i])
                    && let Some(v) = pairs.remove(m[2].trim())
                {
                    lines[i] = format!(
                        "{}{}{}",
                        &m[1],
                        show(&v),
                        m.get(4).map_or("", |s| s.as_str())
                    );
                }
                i += 1;
            }
            if i == lines.len() && i > 0 && lines[i - 1].is_empty() {
                i -= 1
            }
            lines.splice(
                i..i,
                pairs
                    .into_iter()
                    .map(|(k, v)| format!("{k} = {}", show(&v))),
            );
        }
        lines.join(sep)
    };
    let output = format!("{bom}{body}");
    check_length(&output)?;
    Ok(output)
}
pub fn bind(p: &Profile, v: &Value) -> Result<Value> {
    let detail = profiles::editor(p)?;
    ensure!(
        p.managed() && detail["active"] == true && detail["version"] == v["version"],
        "Activate this profile and refresh first / 请先启用并刷新方案"
    );
    let section = strval(&v["section"])?;
    ensure!(KINDS.contains(&section), "Unknown entry");
    let available = requirements(p)?;
    let row = fields(&available, "rows")?
        .iter()
        .find(|r| r["section"] == section && r["index"] == v["index"])
        .context("Requirement no longer exists")?;
    let index = row["index"].as_u64().unwrap() as usize;
    let location = strval(&v["location"])?;
    ensure!(
        fields(&available, section)?.iter().any(|s| s == location),
        "Select an installed local Mod / 请选择已安装的本地 Mod"
    );
    let target = p.mods.join(relative(location)?);
    safe(&target)?;
    ensure!(
        if section == "packages" {
            target.is_dir()
        } else {
            target.is_file()
        },
        "Resource not found"
    );
    let mut overrides = row["overrides"].clone();
    for prompt in fields(row, "prompts")? {
        let k = strval(&prompt["key"])?;
        let answer = &v["answers"][k];
        if answer.is_null() || answer == "" {
            ensure!(
                prompt["required"] != true,
                "Required setting / 必填项 {}",
                short(&prompt["label"])
            )
        } else {
            // HTML inputs send text even for decimal fields. Keep numbers
            // numeric in JSON/TOML, including when overriding a preset.
            let value = if prompt["type"] == "number" && !answer.is_number() {
                let raw = strval(answer)?;
                ensure!(raw.len() <= 128, "Invalid numeric setting / 数值无效");
                Value::Number(raw.parse().context("Invalid numeric setting / 数值无效")?)
            } else {
                answer.clone()
            };
            let map = object(&mut overrides)?;
            if let Some((section, field)) = k.rsplit_once('.')
                && let Some(nested) = map.get_mut(section).and_then(Value::as_object_mut)
                && nested.contains_key(field)
            {
                nested.insert(field.to_owned(), value);
            } else {
                map.insert(k.into(), value);
            }
        }
    }
    let mut changes = vec![];
    let mut verify = None;
    if !object(&mut overrides)?.is_empty() {
        let config = relative(strval(&v["config"])?)?;
        let name = relative(location)?;
        ensure!(
            config.components().count() >= 2
                && config.components().next() == name.components().next(),
            "Choose a config from this Mod / 请选择同一 Mod 内的配置文件"
        );
        let file = p.mods.join(&config);
        let old = bytes(&file, LIMIT)?;
        let hash = digest(&old);
        ensure!(
            v["configVersion"] == nmodm_vault::local::config_version(&file, &hash),
            "Configuration changed / 配置文件已更改"
        );
        let raw = String::from_utf8(old)?;
        let new = apply(&file, &raw, &overrides)?;
        changes.push(content(
            file.with_file_name(format!(
                "{}.nmodm.bak",
                file.file_name().unwrap().to_string_lossy()
            )),
            raw,
        ));
        changes.push(content(file.clone(), new));
        verify = Some((file, hash));
    }
    let text = strval(&detail["content"])?;
    let mut doc = parse(text, p)?;
    let base = p.path.parent().unwrap();
    let mut selected = doc[section][index].clone();
    let before = if section == "natives" {
        base_name(strval(&selected["path"])?).to_owned()
    } else {
        short(&selected["id"])
    };
    let after = if section == "natives" || before.is_empty() {
        base_name(location).to_owned()
    } else {
        before.clone()
    };
    selected["path"] = json!(relative_to(&target, base));
    selected["enabled"] = json!(true);
    if section == "packages" {
        selected["id"] = json!(after)
    }
    remove_key(&mut selected, "nmodm_pending");
    let mut next = vec![];
    for (i, item) in fields(&doc, section)?.iter().enumerate() {
        if i == index {
            next.push(selected.clone());
            continue;
        }
        if same(&resolve(base, strval(&item["path"])?)?, &target) {
            ensure!(
                item["enabled"] == false && item["nexus_link"].is_null(),
                "Resource already assigned / 已分配给其他条目"
            );
            continue;
        }
        next.push(item.clone());
    }
    if !before.is_empty() && after != before {
        for item in &mut next {
            for (k, _) in RULES {
                if let Some(deps) = item.get_mut(k).and_then(Value::as_array_mut) {
                    for dep in deps {
                        if dep["id"] == before {
                            dep["id"] = json!(after)
                        }
                    }
                }
            }
        }
    }
    doc[section] = json!(next);
    let body = render(&doc)?;
    profiles::validate_document(&parse(&body, p)?, &p.path, &p.mods)?;
    let original = bytes(&p.path, LIMIT)?;
    ensure!(
        std::str::from_utf8(&original)?.trim_start_matches('\u{feff}') == text,
        "Profile changed / 方案已更改"
    );
    let mut expected = vec![(p.path.as_path(), Some(digest(&original)))];
    if let Some((file, hash)) = &verify {
        expected.push((file.as_path(), Some(hash.clone())));
    }
    changes.push(content(p.path.with_extension("me3.bak"), original));
    changes.push(content(p.path.clone(), body));
    commit_binding_checked(p, changes, &expected)?;
    Ok(json!(true))
}
