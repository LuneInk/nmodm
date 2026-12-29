//! Single backend preparation path for preview, normal launches and isolated trials.
use crate::runtime_files::Staging;
use crate::{codec::*, games::Profile, inventory, logs::Sessions, settings, storage::*};
use anyhow::{Context, Result, bail, ensure};
use nmodm_engines::ME3_CONFIG_ERROR;
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

fn dispatch(p: &Profile, res: &Path, mut request: Value) -> Result<Value> {
    request["gameId"] = json!(p.game.id);
    request["baseGame"] = json!(p.base.id);
    request["profileId"] = json!(p.id);
    request["cliId"] = json!(p.cli);
    request["gameExe"] = json!(p.exe);
    nmodm_engines::dispatch(&p.root, res, request).map_err(anyhow::Error::msg)
}
pub fn me3(p: &Profile) -> Result<Option<PathBuf>> {
    let prefs = settings::read_settings(p)?;
    let m = &prefs["manager"];
    nmodm_tools::installed_me3(&p.root, strval(&m["source"])?).map_err(anyhow::Error::msg)
}
pub fn engine(p: &Profile, res: &Path, request: &Value) -> Result<Value> {
    let op = strval(&request["op"])?;
    let mut v = json!({"op":op});
    let picked = match op {
        "select" => {
            v["preference"] = request["preference"].clone();
            if request["preference"] == "custom" {
                Some(
                    FileDialog::new()
                        .add_filter("ME3 / YAFSML", &["exe"])
                        .pick_file(),
                )
            } else {
                None
            }
        }
        "bind" => Some(
            FileDialog::new()
                .add_filter("YAFSML / Mod Engine 2 / ZIP", &["ini", "toml", "zip"])
                .pick_file(),
        ),
        "unbind" | "status" => None,
        _ => bail!("Unknown engine selection"),
    };
    if let Some(choice) = picked {
        let Some(path) = choice else {
            return engine(p, res, &json!({"op":"status"}));
        };
        safe(&path)?;
        v["pickedPath"] = json!(path);
    }
    // Only an unbound Auto selection can use the manager's ME3 binary.
    let use_system = match op {
        "bind" => false,
        "select" => v["preference"] == "auto",
        _ => {
            let choices = nmodm_engines::profile_choices(&p.root, &p.game.id, &p.id)
                .map_err(anyhow::Error::msg)?;
            choices["preference"] == "auto" && (op == "unbind" || choices["packPath"].is_null())
        }
    };
    let system = if use_system { me3(p) } else { Ok(None) };
    if let Ok(path) = &system {
        v["me3Path"] = json!(path)
    }
    let mut status = dispatch(p, res, v)?;
    if let Err(e) = system
        && status["preference"] == "auto"
        && status["packPath"].is_null()
    {
        status["selected"] = Value::Null;
        status["version"] = Value::Null;
        status["error"] = json!(e.to_string())
    }
    Ok(status)
}
pub(crate) fn validated_sorter(status: &Value) -> bool {
    // Engine versions are supplied only for files matching the pinned hashes.
    // The YAFSML converter uses the same dependency implementation locally.
    status["error"].is_null()
        && matches!(
            (status["engine"].as_str(), status["version"].as_str()),
            (Some("me3"), Some("0.14.0")) | (Some("yafsml"), Some("0.11.0"))
        )
}
fn runtime(
    p: &Profile,
    kind: &str,
    ext: &str,
    body: &str,
    staging: Option<&mut Staging>,
) -> Result<PathBuf> {
    let hash = digest(body);
    let path =
        p.ws.join(".nmodm-runtime")
            .join(format!("{}-{kind}-{}.{ext}", p.id, &hash[..24]));
    if exists(&path)? {
        ensure!(
            bytes(&path, LIMIT)? == body.as_bytes(),
            "Runtime file changed, refusing to overwrite / 临时运行文件已被修改，未覆盖"
        );
    } else if let Some(staging) = staging {
        staging.create(&path, body)?
    }
    Ok(path)
}
/// The selected engine (including a pack's effective engine) controls
/// which inputs are actually used in preview, approval and execution.
fn effective_settings(p: &Profile, engine: &str) -> Result<Value> {
    let mut prefs = settings::read_settings(p)?;
    if engine != "me3" {
        prefs["launch"]["config"] = Value::Null;
    }
    Ok(prefs)
}

pub(crate) fn arguments(
    p: &Profile,
    profile: &Path,
    mode: &str,
    engine: &str,
    staging: Option<&mut Staging>,
    flag_override: Option<&Value>,
) -> Result<(Vec<String>, Option<String>)> {
    let prefs = effective_settings(p, engine)?;
    let m = &prefs["manager"];
    let l = &prefs["launch"];
    let mut out = vec![];
    let mut options = l["config"].as_str().map(PathBuf::from);
    let mut config_text = None;
    let mut data = if let Some(file) = &options {
        let raw = profile_text(file).with_context(|| format!("{ME3_CONFIG_ERROR}Cannot read the selected file. Select it again or reset it in Game options. / 无法读取所选文件，请在游戏选项中重新选择或重置。 · {}", file.display()))?;
        toml::from_str::<toml::Table>(&raw).with_context(|| format!("{ME3_CONFIG_ERROR}Invalid configuration. Check the file or reset it in Game options. / 配置格式无效，请检查文件或在游戏选项中重置。 · {}", file.display()))?
    } else {
        toml::Table::new()
    };
    if let Some(dir) = m["steamPath"].as_str()
        && engine == "me3"
    {
        let check = Path::new(dir).join("steam.exe");
        ensure!(
            exists(&check)? && check.is_file(),
            "Steam.exe not found / 找不到 Steam.exe"
        );
        data.insert("steam_dir".to_string(), toml::Value::String(dir.to_owned()));
        let body = toml::to_string(&data)?;
        if staging.is_none() {
            config_text = Some(body.clone())
        }
        options = Some(runtime(p, "steam", "toml", &body, staging)?);
    }
    if let Some(file) = options {
        out.extend(["--config-file".into(), file.display().to_string()])
    }
    out.extend([
        "launch".into(),
        "--game".into(),
        p.cli.clone(),
        "-p".into(),
        profile.display().to_string(),
    ]);
    if mode == "custom" {
        let exe = p
            .game_path
            .as_deref()
            .context("Select a game executable / 请先选择游戏程序")?;
        ensure!(p.is_exe(exe), "Invalid game executable / 游戏程序不可用");
        out.extend([
            "--exe".into(),
            exe.display().to_string(),
            "--skip-steam-init".into(),
        ]);
    }
    if p.night()
        && let Some(input) = flag_override
    {
        // An independent preset owns all three switches, including an empty
        // selection. Explicit false prevents ME3's config from re-enabling one.
        let flags = settings::flags(input)?;
        for option in ["--no-boot-boost", "--show-logos"] {
            if !flags.iter().any(|flag| flag == option) {
                out.push(format!("{option}=false"));
            }
        }
        out.extend(flags);
    } else {
        out.extend(settings::launch_switches(l));
    }
    Ok((out, config_text))
}

/// Derive the launch profile from disk. A trial sub-set can only be selected
/// by the diagnostic state machine. No paths, command text or flags come from it.
fn filter_trial(doc: &mut Value, p: &Profile, trial: &Value) -> Result<()> {
    let state = from_doc(doc, p.path.parent().unwrap(), &p.mods)?;
    for k in KINDS {
        let keep = fields(trial, k)?
            .iter()
            .map(strval)
            .collect::<Result<HashSet<_>>>()?;
        let mut selected = vec![];
        for (idx, row) in fields(&state, k)?.iter().enumerate() {
            if row["enabled"] != true || !keep.contains(identity(k, row)?) {
                continue;
            }
            let mut v = doc[k][idx].clone();
            for (rule, _) in RULES {
                if let Some(list) = v.get_mut(rule).and_then(Value::as_array_mut) {
                    list.retain(|r| r["id"].as_str().is_some_and(|n| keep.contains(n)))
                }
            }
            selected.push(v);
        }
        ensure!(
            selected.len() == keep.len(),
            "Stale trial / 试运行组合已过期"
        );
        doc[k] = Value::Array(selected);
    }
    doc["start_online"] = json!(false);
    Ok(())
}
struct Snapshot {
    status: Value,
    context: Value,
    doc: Value,
    corrected: usize,
    unverified_steam: bool,
    source: String,
    preview: Option<Value>,
    error: Option<String>,
}
impl Snapshot {
    fn build(
        p: &Profile,
        res: &Path,
        trial: Option<&Value>,
        flags: Option<&Value>,
    ) -> Result<Self> {
        let status = engine(p, res, &json!({"op":"status"}))?;
        let pack = status["packPath"].is_string();
        let preset = p.night() && p.path.parent() == Some(p.mods.join("list").as_path());
        let transient = p.launch_source.is_some();
        ensure!(
            !(preset || transient) || !pack,
            "Unlink the pack before launching a preset / 请先解绑整合包再启动预设"
        );
        let source = if let Some(text) = &p.launch_source {
            text.clone()
        } else if pack {
            inventory::blank(p)
        } else if preset {
            profile_text(&p.path)?
        } else {
            inventory::profile_content(p)?
        };
        let mut doc = if preset {
            crate::presets::preset_doc(p, &source)?
        } else {
            parse(&source, p)?
        };
        let mut state = if pack {
            inventory::empty()
        } else if preset || transient {
            from_doc(&doc, p.path.parent().unwrap(), &p.mods)?
        } else {
            inventory::read_state(p)?
        };
        if !pack && !preset && p.night() && !p.managed() {
            let normalized =
                inventory::legacy_doc(p, &state, Some(&source), p.path.parent().unwrap())?;
            doc = parse(&render(&normalized)?, p)?;
        }
        if let Some(selection) = trial {
            ensure!(!pack, "Trials are unavailable for external packs");
            filter_trial(&mut doc, p, selection)?;
            state = from_doc(&doc, p.path.parent().unwrap(), &p.mods)?;
        }
        // Only the profile can request online mode. Preserve None (inherit)
        // versus Some([]) (all off) identically for preview and execution.
        let online = trial.is_none() && doc["start_online"] == true;
        let mode = p.mode()?;
        let executable = if mode == "steam" {
            settings::discover(p)
                .ok()
                .and_then(|map| map[p.base.id].as_str().map(PathBuf::from))
        } else {
            p.game_path.clone()
        };
        let version = executable
            .as_deref()
            .filter(|path| p.is_exe(path))
            .and_then(crate::night::game_version);
        let unverified_steam = mode == "steam" && executable.is_none();
        let context = json!({"gameId":p.game.id,"profileId":p.id,"baseGame":p.base.id,"modsPath":p.mods,"gameVersion":version,
            "engine":status["engine"],"engineReady":status["selected"].is_string()&&status["error"].is_null(),"engineVersion":status["version"],
            "launchMode":mode,"executablePath":executable,"profilePath":p.path,"packPath":status["packPath"],
            "savefile":doc["savefile"],"startOnline":online,"memPatch":doc["mem_patch"],
            "packages":state["packages"],"natives":state["natives"]});
        let mut snapshot = Self {
            status,
            context,
            doc,
            source,
            corrected: 0,
            unverified_steam,
            preview: None,
            error: None,
        };
        if let Some(e) = snapshot.status["error"].as_str() {
            snapshot.error = Some(e.to_owned())
        } else {
            match snapshot.preview(p, res, pack, trial.is_some(), flags) {
                Ok(plan) => snapshot.preview = Some(plan),
                Err(e) => snapshot.error = Some(e.to_string()),
            }
        }
        Ok(snapshot)
    }
    fn preview(
        &mut self,
        p: &Profile,
        res: &Path,
        pack: bool,
        trial: bool,
        flags: Option<&Value>,
    ) -> Result<Value> {
        // Always validate the original first. Resolving order must never hide
        // missing dependencies, incompatible DLL phases or unknown options.
        let mut plan = self.plan(p, res, None, trial, flags)?;
        if pack {
            for key in ["packages", "natives", "packResolved", "savefile"] {
                self.context[key] = plan["effective"][key].clone();
            }
            self.context["orderResolved"] = json!(true);
        } else {
            let has_rules = KINDS.iter().any(|&k| {
                self.doc[k].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|v| RULES.iter().any(|&(field, _)| v.get(field).is_some()))
                })
            });
            if has_rules {
                let mut candidate = self.doc.clone();
                let count = crate::ordering::stabilize(p, &mut candidate)?;
                if count > 0 {
                    ensure!(
                        validated_sorter(&self.status),
                        "Unverified engine version. Select the bundled engine or revise conflicting load rules. / 未验证该引擎版本的排序行为。请使用内置引擎或调整冲突的加载规则。"
                    );
                    self.doc = candidate;
                    self.corrected = count;
                    plan = self.plan(p, res, None, trial, flags)?;
                }
            }
            let mut aligned = self.context.clone();
            crate::ordering::align(p, &mut aligned, &plan["effective"])?;
            self.context = aligned;
        }
        // Take final values only after conversion, pack import and CLI overrides.
        for key in ["startOnline", "memPatch", "launchDigest"] {
            self.context[key] = plan["effective"][key].clone();
        }
        self.context["engineDigest"] = plan["engineDigest"].clone();
        Ok(plan)
    }
    fn plan(
        &self,
        p: &Profile,
        res: &Path,
        mut staging: Option<&mut Staging>,
        trial: bool,
        flags: Option<&Value>,
    ) -> Result<Value> {
        let apply = staging.is_some();
        let mut doc = self.doc.clone();
        let mut path = p.path.clone();
        let original = p.launch_source.is_none()
            && self.corrected == 0
            && exists(&path)?
            && !trial
            && !self.status["packPath"].is_string()
            && (!p.night()
                || p.managed() && p.path.parent() != Some(p.mods.join("list").as_path()))
            && toml::from_str::<toml::Table>(&self.source)
                .is_ok_and(|v| v.get("profileVersion").and_then(toml::Value::as_str) == Some("v1"));
        let body = if original {
            ensure!(
                profile_text(&path)? == self.source,
                "Profile changed / 方案已改变，请刷新"
            );
            self.source.clone()
        } else {
            let dir = p.ws.join(".nmodm-runtime");
            relocate(&mut doc, p.path.parent().unwrap(), &dir)?;
            let body = render(&doc)?;
            path = runtime(
                p,
                if trial { "trial" } else { "run" },
                "me3",
                &body,
                staging.as_deref_mut(),
            )?;
            body
        };
        let mode = strval(&self.context["launchMode"])?;
        let engine = strval(&self.status["engine"])?;
        if let Some(stage) = staging.as_deref_mut()
            && engine == "yafsml"
            && let Some(file) = self.preview.as_ref().and_then(|v| v["configPath"].as_str())
        {
            let generated = Path::new(file);
            if generated.parent() == Some(p.ws.join(".nmodm-engines").as_path()) {
                stage.track(generated)?
            }
        }
        let (mut args, config_text) = arguments(p, &path, mode, engine, staging, flags)?;
        if trial {
            args.retain(|flag| flag != "--online")
        }
        let mut v = json!({"op":if apply{"plan"}else{"preview"},"mode":mode,"profilePath":path,"gamePath":p.game_path,"args":args});
        if self.status["preference"] == "auto" && self.status["packPath"].is_null() {
            v["me3Path"] = json!(me3(p)?)
        }
        if !apply {
            v["profileText"] = json!(body)
        }
        if let Some(text) = config_text {
            v["configText"] = json!(text)
        }
        dispatch(p, res, v)
    }
    fn diagnostics(&self, p: &Profile, op: &str, payload: &Value) -> Result<Value> {
        let mut out = nmodm_diagnostics::dispatch(
            &p.root,
            json!({"action":op,"context":self.context,"payload":payload}),
        )
        .map_err(anyhow::Error::msg)?;
        if !matches!(op, "preflight" | "review") {
            return Ok(out);
        }
        // The launchpad needs the effective path, not a manually saved path
        // that is ignored in Steam mode. Never add this field to peer data.
        if op == "preflight" {
            out["detectedGamePath"] = self.context["executablePath"].clone();
            // Local display only. Use the merged plan, including me3.toml.
            if self.preview.is_some() && validated_sorter(&self.status) {
                out["effectiveMemPatch"] = self.context["memPatch"].clone();
            }
        }
        if p.base.id == "elden-ring" && self.preview.is_some() {
            let verified = validated_sorter(&self.status);
            if !verified || self.context["memPatch"] == true {
                let (code, zh, en) = if verified {
                    (
                        "memory-patch-enabled",
                        "艾尔登法环正在使用内存补丁。若退出游戏时出现 0x80000003，可尝试关闭补丁。",
                        "The Elden Ring memory patch is enabled. If the game exits with 0x80000003, try disabling it.",
                    )
                } else {
                    (
                        "memory-patch-unverified",
                        "未验证当前引擎版本，无法确认内存补丁的实际状态。",
                        "The effective memory patch setting is unknown for this unverified engine version.",
                    )
                };
                let target = if self.context["packPath"].is_string() {
                    "engines"
                } else {
                    "profiles"
                };
                list(&mut out["issues"])?.push(
                    json!({"code":code,"target":target,"severity":"warning","zh":zh,"en":en}),
                );
                out["warnings"] = json!(out["warnings"].as_u64().unwrap_or(0) + 1);
            }
        }
        if self.unverified_steam {
            list(&mut out["issues"])?.push(json!({"code":"steam-unverified","target":"launch","severity":"warning",
                "zh":"在已知 Steam 库中未找到游戏。请检查 Steam 库路径或改用指定游戏程序模式。",
                "en":"The game was not found in known Steam libraries. Check the library location or choose a game executable."}));
            out["warnings"] = json!(out["warnings"].as_u64().unwrap_or(0) + 1);
        }
        if self.corrected > 0 && self.error.is_none() {
            let n = self.corrected;
            list(&mut out["issues"])?.push(json!({"code":"order-stabilized","target":"mods","severity":"warning",
                "zh":format!("引擎原排序会违反 {n} 条加载规则。启动时将使用已校验的临时副本，原方案保持不变。"),
                "en":format!("The engine would violate {n} load rule(s). Launch will use a verified temporary copy and keep your profile unchanged.")}));
            out["warnings"] = json!(out["warnings"].as_u64().unwrap_or(0) + 1);
        }
        if let Some(error) = &self.error {
            let config_error = error.starts_with(ME3_CONFIG_ERROR);
            let (code, target) = if config_error {
                ("me3-config", "launch")
            } else if self.status["error"].is_string() || self.context["packPath"].is_string() {
                ("engine-preview", "engines")
            } else {
                ("engine-preview", "profiles")
            };
            if config_error
                || !fields(&out, "issues")?
                    .iter()
                    .any(|i| i["code"] == "game-missing")
            {
                list(&mut out["issues"])?.insert(
                    0,
                    json!({"code":code,"target":target,"severity":"error","zh":error,"en":error}),
                );
                out["errors"] = json!(out["errors"].as_u64().unwrap_or(0) + 1);
            }
            out["ok"] = json!(false);
            out["baseline"] = Value::Null;
            out["canCompare"] = json!(false);
            out["canBisect"] = json!(false);
        }
        if let Some(plan) = &self.preview {
            for msg in fields(plan, "warnings")? {
                let text = strval(msg)?;
                let (en, zh) = text.split_once(" / ").unwrap_or((text, text));
                list(&mut out["issues"])?.push(json!({"code":"engine-option","target":"engines","severity":"warning","zh":zh,"en":en}));
                out["warnings"] = json!(out["warnings"].as_u64().unwrap_or(0) + 1);
            }
        }
        Ok(out)
    }
    fn signature(&self, p: &Profile, report: &Value) -> Result<String> {
        // A blocked report never issues a ticket. In particular, do not
        // mask a useful preflight error by reading a missing file again.
        if report["ok"] != true {
            return Ok(String::new());
        }
        let mut settings = effective_settings(p, strval(&self.status["engine"])?)?;
        if self.status["preference"] != "auto" || self.status["packPath"].is_string() {
            settings["manager"]["me3Path"] = Value::Null;
            settings["manager"]["source"] = Value::Null;
        }
        let configuration = settings["launch"]["config"]
            .as_str()
            .map(|name| profile_text(Path::new(name)).map(digest))
            .transpose()?;
        Ok(digest(serde_json::to_vec(&json!([
            inventory::revision(p)?,
            p.game_path,
            p.mode()?,
            settings,
            configuration,
            self.status,
            self.context,
            self.preview,
            digest(&self.source),
            report["ok"],
            report["issues"],
            report["graph"],
            report["save"],
            report["regulations"],
            report["approvalInputs"]
        ]))?))
    }
    fn check(&self, p: &Profile) -> Result<Value> {
        let report = self.diagnostics(p, "preflight", &Value::Null)?;
        Self::require_valid(p, &report)
    }
    fn require_valid(p: &Profile, report: &Value) -> Result<Value> {
        let lang = if settings::language(&p.root) == "en_US" {
            "en"
        } else {
            "zh"
        };
        ensure!(
            report["ok"] == true,
            "{}",
            fields(report, "issues")?
                .iter()
                .filter(|i| i["severity"] == "error")
                .filter_map(|i| i[lang].as_str())
                .take(4)
                .collect::<Vec<_>>()
                .join("\n")
        );
        Ok(report["baseline"].clone())
    }
}
/// Validate a conflict resolution with the same converter as launch. Nothing
/// is staged or started. Only a verified plan may change a file winner.
pub(crate) fn check_priority(
    p: &Profile,
    res: &Path,
    body: String,
    requested: &str,
    providers: &[String],
) -> Result<()> {
    let status = engine(p, res, &json!({"op":"status"}))?;
    ensure!(
        status["packPath"].is_null() && validated_sorter(&status),
        "Cannot verify load order with this engine / 当前引擎版本无法验证加载顺序"
    );
    let folder = p.path.parent().context("Missing profile folder")?;
    let verify = |text: &str| {
        nmodm_engines::profile_order(p.base.id, strval(&status["engine"])?, text, folder)
            .map_err(anyhow::Error::msg)
    };
    // As in Snapshot::preview, validate the unmodified graph first. This
    // operation also works while the game path has not yet been configured.
    let mut ordered = verify(&body)?;
    let mut doc = parse(&body, p)?;
    if crate::ordering::stabilize(p, &mut doc)? > 0 {
        ordered = verify(&render(&doc)?)?;
    }
    let active = ordered
        .iter()
        .map(String::as_str)
        .filter(|name| providers.iter().any(|id| id == name))
        .collect::<Vec<_>>();
    ensure!(
        active.len() == providers.len() && active.last() == Some(&requested),
        "Existing rules prevent the requested priority / 当前规则阻止此优先级调整"
    );
    Ok(())
}

pub fn review(p: &Profile, res: &Path, flags: Option<&Value>) -> Result<(Value, String)> {
    let snapshot = Snapshot::build(p, res, None, flags)?;
    let mut report = snapshot.diagnostics(p, "review", &Value::Null)?;
    remove_key(&mut report, "baseline");
    let signature = snapshot.signature(p, &report)?;
    remove_key(&mut report, "approvalInputs");
    Ok((report, signature))
}
pub fn diagnostics(p: &Profile, res: &Path, op: &str, payload: &Value) -> Result<Value> {
    ensure!(
        matches!(op, "preflight" | "manifest" | "compare" | "bisect"),
        "Unknown diagnostic"
    );
    let snapshot = Snapshot::build(p, res, None, None)?;
    if op != "preflight" {
        snapshot.check(p)?;
    }
    let mut data = snapshot.diagnostics(p, op, payload)?;
    if op == "preflight" {
        remove_key(&mut data, "baseline");
    }
    Ok(data)
}
#[cfg(test)]
pub(crate) fn test_plan(p: &Profile, res: &Path, trial: Option<&Value>) -> Result<Value> {
    if let Some(selection) = trial {
        let original = Snapshot::build(p, res, None, None)?;
        original.check(p)?;
        nmodm_diagnostics::verify_trial(&original.context, selection)
            .map_err(anyhow::Error::msg)?;
    }
    let snapshot = Snapshot::build(p, res, trial, None)?;
    snapshot.check(p)?;
    let mut staging = Staging::default();
    let plan = snapshot.plan(p, res, Some(&mut staging), trial.is_some(), None)?;
    staging.retain();
    ensure!(
        snapshot.preview.as_ref().unwrap() == &plan,
        "Preview mismatch: {:?} vs {plan}",
        snapshot.preview
    );
    Ok(plan)
}
#[derive(Default)]
pub struct Request<'a> {
    pub selection: Option<&'a Value>,
    pub label: Option<&'a str>,
    pub flags: Option<&'a Value>,
    pub approval: Option<&'a str>,
}
fn authorized(
    p: &Profile,
    res: &Path,
    selection: Option<&Value>,
    flags: Option<&Value>,
    approval: Option<&str>,
    backup: impl FnOnce() -> Result<()>,
) -> Result<(Snapshot, Value)> {
    let verify = |expected: Option<&str>| -> Result<(Snapshot, Value, String)> {
        if let Some(selection) = selection {
            let original = Snapshot::build(p, res, None, None)?;
            original.check(p)?;
            nmodm_diagnostics::verify_trial(&original.context, selection)
                .map_err(anyhow::Error::msg)?;
        }
        let snapshot = Snapshot::build(p, res, selection, flags)?;
        let report = snapshot.diagnostics(p, "review", &Value::Null)?;
        let signature = snapshot.signature(p, &report)?;
        ensure!(
            expected.is_none_or(|stamp| signature == stamp),
            "Launch settings or files changed. Review and try again. / 启动配置或文件已变更，请重新检查。"
        );
        let baseline = Snapshot::require_valid(p, &report)?;
        Ok((snapshot, baseline, signature))
    };
    let initial = verify(approval)?;
    // Backups can take minutes. Build the runtime files only after
    // verifying that the approved inputs still match on disk.
    let (snapshot, baseline, _) = if p.night() {
        backup()?;
        verify(Some(&initial.2))?
    } else {
        initial
    };
    Ok((snapshot, baseline))
}
#[cfg(test)]
pub(crate) fn check_backup_inputs(
    p: &Profile,
    res: &Path,
    approval: &str,
    backup: impl FnOnce() -> Result<()>,
) -> Result<()> {
    authorized(p, res, None, None, Some(approval), backup).map(|_| ())
}
pub fn start(
    sessions: &Sessions,
    p: &Profile,
    res: &Path,
    request: Request<'_>,
    backup: impl FnOnce() -> Result<()>,
) -> Result<Value> {
    let Request {
        selection,
        label,
        flags,
        approval,
    } = request;
    ensure!(
        selection.is_some() ^ approval.is_some(),
        "Review the launch first / 请先检查启动方案"
    );
    let mut staging = Staging::default();
    let mut record = None;
    let mut info = sessions.start(
        p,
        if selection.is_some() {
            Some("Diagnostic trial / 隔离试运行")
        } else {
            label.or(Some(&p.name))
        },
        || {
            crate::game_process::ensure_title_stopped(&p.game)?;
            let (snapshot, baseline) = authorized(p, res, selection, flags, approval, backup)?;
            let launch = snapshot.plan(p, res, Some(&mut staging), selection.is_some(), flags)?;
            let preview = snapshot.preview.as_ref().context("No preview available")?;
            ensure!(
                preview == &launch,
                "Launch plan changed during validation / 启动清单已改变，请重新检查"
            );
            // A previous loader can exit before the actual game appears.
            crate::game_process::ensure_title_stopped(&p.game)?;
            if p.mode()? == "steam" && settings::read_settings(p)?["manager"]["startSteam"] == true
            {
                open::that("steam://open/main")?
            }
            if selection.is_none() && !baseline.is_null() {
                record = Some((snapshot, baseline))
            }
            Ok(launch)
        },
    )?;
    staging.retain();
    if let Some((snapshot, baseline)) = record
        && let Err(e) = snapshot.diagnostics(p, "record", &baseline)
    {
        info["warning"] = json!(format!(
            "Could not save launch baseline / 启动基准记录失败 {e}"
        ));
    }
    Ok(info)
}
