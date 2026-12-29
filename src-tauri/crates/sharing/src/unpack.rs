//! An archive is extracted under an unpredictable game-local staging root.
//! Its "mods" tree only becomes available after the operator reviews the plan.
//! Parsing, profile merging and index commit stay with the host's ME3 codec.
use crate::{Progress, label, notify};
use anyhow::{Context, Result, ensure};
use nmodm_vault::{ProfileStage, local};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub struct ImportSource {
    pub file: PathBuf,
    workspace: PathBuf,
    stage: Option<ProfileStage>,
    community: bool,
}

fn relative_mod(path: &str) -> Result<String> {
    let mut raw = path.replace('\\', "/");
    if let Some(rest) = raw.strip_prefix("./") {
        raw = rest.to_owned();
    }
    if raw.to_ascii_lowercase().starts_with("mods/") {
        raw = raw[5..].to_owned();
    }
    let relative = local::relative(&raw)?;
    ensure!(
        !relative
            .split('/')
            .any(|part| part.starts_with('.') || part.eq_ignore_ascii_case("external_mods.json")),
        "Unsafe bundled path / 整合包中存在受保护的路径"
    );
    Ok(relative)
}

impl ImportSource {
    /// A community document is supplied by the verified host downloader.
    /// The synthetic base is never opened or searched for bundled assets.
    pub fn community(workspace: &Path, name: &str) -> Self {
        Self {
            file: workspace.join(format!("{}.me3", label(name))),
            workspace: workspace.to_owned(),
            stage: None,
            community: true,
        }
    }

    pub fn open(
        root: &Path,
        context: Value,
        source: &Path,
        progress: &mut Progress<'_>,
    ) -> Result<Self> {
        ensure!(
            local::inspect(source)?.is_some_and(|m| m.is_file()),
            "Invalid profile import / 无效的配置文件"
        );
        let game = context["gameId"].as_str().context("Missing game")?;
        local::leaf(game)?;
        let workspace = root.join("Games").join(game);
        let ext = source
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "me3" | "toml") {
            return Ok(Self {
                file: source.to_owned(),
                workspace,
                stage: None,
                community: false,
            });
        }
        ensure!(
            matches!(ext.as_str(), "zip" | "7z" | "rar"),
            "Unsupported bundle / 不支持的整合包"
        );
        let stage =
            nmodm_vault::stage_profile(root, context, source, &mut |phase, name, done, total| {
                // Publishing a disposable stage is not the final profile commit.
                progress(
                    if phase == "commit" { "prepare" } else { phase },
                    name,
                    done,
                    total,
                )
            })?;
        let mut files = stage.files().iter().map(String::as_str).filter(|s| {
            s.to_lowercase().ends_with(".me3")
                && !s
                    .split('/')
                    .any(|p| p.eq_ignore_ascii_case("mods") || p.starts_with('.'))
        });
        let file = files
            .next()
            .context("Bundle needs one .me3 profile / 整合包须包含一个 .me3 方案")?;
        ensure!(
            files.next().is_none(),
            "Multiple profiles in the bundle / 整合包包含多个方案"
        );
        let file = stage.path().join(local::relative(file)?);
        ensure!(
            local::inspect(&file)?.is_some_and(|m| m.is_file()),
            "Missing extracted profile / 整合包方案文件丢失"
        );
        Ok(Self {
            file,
            workspace,
            stage: Some(stage),
            community: false,
        })
    }

    pub fn prepare(self, mut doc: Value, mods: &Path) -> Result<Import> {
        let name = label(
            self.file
                .file_stem()
                .and_then(|v| v.to_str())
                .context("Invalid profile name")?,
        );
        let base = self.file.parent().context("No source folder")?;
        let restricted = self.stage.is_some() || self.community;
        let source_mods = base.join("mods");
        let bundled =
            self.stage.is_some() && local::inspect(&source_mods)?.is_some_and(|m| m.is_dir());
        let target = if bundled {
            self.workspace
                .join("profile-mods")
                .join(Uuid::new_v4().to_string())
        } else {
            mods.to_owned()
        };
        let mut unresolved = 0;
        let online = doc["start_online"] == true;
        let script = doc
            .get_mut("metadata")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.remove("install_script"))
            .is_some();
        if restricted {
            crate::pack::reject_absolute(&doc)?;
            doc["start_online"] = json!(false);
            if let Some(table) = doc.as_object_mut() {
                table.remove("install_script");
                if self.community {
                    table.retain(|key, _| {
                        matches!(
                            key.as_str(),
                            "profileVersion" | "packages" | "natives" | "supports" | "start_online"
                        )
                    });
                }
            }
        }
        for group in ["packages", "natives"] {
            let native = group == "natives";
            let rows = doc[group]
                .as_array_mut()
                .context("Invalid profile entries")?;
            ensure!(
                rows.len() <= 20_000,
                "Too many profile entries / 配置条目过多"
            );
            for row in rows {
                let pending = row["nmodm_pending"] == true;
                if restricted || pending {
                    let raw = row["path"].as_str().context("Missing Mod path")?;
                    let relative = relative_mod(raw)?;
                    if native {
                        ensure!(
                            relative.to_ascii_lowercase().ends_with(".dll"),
                            "Invalid DLL in bundle / 整合包 DLL 路径无效"
                        );
                    }
                    let present = bundled
                        && local::inspect(&source_mods.join(&relative))?
                            .is_some_and(|m| if native { m.is_file() } else { m.is_dir() });
                    row["path"] = json!(target.join(&relative));
                    if pending || !present {
                        row["enabled"] = json!(false);
                        // A community or bundle item can need a local match
                        // without publishing a Nexus URL.
                        row["nmodm_pending"] = json!(true);
                        unresolved += 1;
                    }
                }
            }
        }
        let summary = json!({"name":name,"packages":doc["packages"].as_array().unwrap().len(),"natives":doc["natives"].as_array().unwrap().len(),
            "unresolved":unresolved,"online":online,"script":script,"bundled":bundled,"restricted":restricted});
        Ok(Import {
            source: self,
            name,
            doc,
            summary,
            source_mods,
            target,
            bundled,
        })
    }
}

pub struct Import {
    source: ImportSource,
    name: String,
    doc: Value,
    summary: Value,
    source_mods: PathBuf,
    target: PathBuf,
    bundled: bool,
}
impl Import {
    pub fn summary(&self) -> &Value {
        &self.summary
    }

    pub fn commit(
        self,
        progress: &mut Progress<'_>,
        add: impl FnOnce(&str, Value, &Path, &Path) -> Result<Value>,
    ) -> Result<Value> {
        let base = self.source.file.parent().context("No profile folder")?;
        notify(progress, "commit", &self.name, 0, 0)?;
        if self.bundled {
            local::ensure_dir(self.target.parent().context("Missing workspace")?)?;
            local::move_new(&self.source_mods, &self.target)?;
        }
        let result = add(&self.name, self.doc, base, &self.target);
        if self.bundled && result.is_err() {
            // If the host's index commit succeeded but a subsequent status read
            // failed, do not remove assets that may already back a real profile.
            let index = self.source.workspace.join("profiles/index.json");
            let has_commit = match local::inspect(&index) {
                Ok(None) => false,
                Ok(Some(meta)) if meta.is_file() && meta.len() <= 8 * 1024 * 1024 => {
                    let id = self
                        .target
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or_default();
                    fs::read_to_string(index)
                        .map(|s| s.contains(id))
                        .unwrap_or(true)
                }
                _ => true,
            };
            if !has_commit {
                local::move_new(&self.target, &self.source_mods).with_context(|| {
                    format!(
                        "Import paused, keep these files / 导入暂停，请保留资源 · {}",
                        self.target.display()
                    )
                })?;
            }
        }
        result
    }
}
