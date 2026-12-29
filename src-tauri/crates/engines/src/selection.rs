use crate::{files, packs, Engine, Game, Op, Preference, Request, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

static WRITE_LOCK: Mutex<()> = Mutex::new(());
static BUNDLES: LazyLock<BTreeMap<String, Bundle>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../bundles.json")).expect("pinned bundle manifest")
});

#[derive(Deserialize)]
struct Bundle {
    version: String,
    files: BTreeMap<String, String>,
}

impl Engine {
    fn files(self) -> &'static [&'static str] {
        match self {
            Self::Me3 => &["me3.exe", "me3-launcher.exe", "me3_mod_host.dll"],
            Self::Yafsml => &["YAFSML.exe", "YAFSML.dll"],
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Me3 => "me3",
            Self::Yafsml => "yafsml",
        }
    }

    fn executable(self, resources: &Path) -> PathBuf {
        let dir = resources.join("engines").join(self.name());
        match self {
            Self::Me3 => dir.join("bin/me3.exe"),
            Self::Yafsml => dir.join("YAFSML.exe"),
        }
    }

    fn bundle(self) -> &'static Bundle {
        &BUNDLES[self.name()]
    }

    fn pinned(self, file: &str) -> &'static str {
        match self {
            Self::Me3 => &self.bundle().files[&format!("bin/{file}")],
            Self::Yafsml => &self.bundle().files[file],
        }
    }

    fn from_exe(path: &Path) -> Result<Self> {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        [Self::Me3, Self::Yafsml]
            .into_iter()
            .find(|e| e.files()[0].eq_ignore_ascii_case(name))
            .ok_or_else(|| "Select me3.exe or YAFSML.exe / 请选择 me3.exe 或 YAFSML.exe".into())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct TrustedTool {
    path: PathBuf,
    hashes: BTreeMap<String, String>,
}

fn fingerprints(engine: Engine, exe: &Path) -> Result<BTreeMap<String, String>> {
    if Engine::from_exe(exe)? != engine {
        return Err("Unexpected engine / 所选引擎不匹配".into());
    }
    let dir = exe.parent().ok_or_else(|| files::invalid_path(exe))?;
    let mut hashes = BTreeMap::new();
    for &file in engine.files() {
        let path = if file == engine.files()[0] {
            exe.to_owned()
        } else {
            dir.join(file)
        };
        let hash = files::checked_sha(&path, files::ENGINE_LIMIT)?;
        hashes.insert(file.to_owned(), hash);
    }
    Ok(hashes)
}

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    preference: Preference,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom: Option<TrustedTool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pack_path: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Catalog {
    version: u8,
    game_id: String,
    profiles: BTreeMap<String, Selection>,
}

fn invalid_settings(path: &Path) -> String {
    format!(
        "Invalid engine preferences. Original preserved: {0} / 引擎设置无效，原文件已保留：{0}",
        path.display()
    )
}

fn read_catalog(path: &Path, game: &str) -> Result<Catalog> {
    if files::inspect(path)?.is_none() {
        return Ok(Catalog {
            version: 1,
            game_id: game.to_owned(),
            profiles: BTreeMap::new(),
        });
    }
    let data: Catalog =
        serde_json::from_str(&files::text(path)?).map_err(|_| invalid_settings(path))?;
    if data.version != 1
        || data.game_id != game
        || data.profiles.keys().any(|id| !crate::profile_id(id))
    {
        return Err(invalid_settings(path));
    }
    Ok(data)
}

/// Cheap metadata for the inventory write guard. No engine or pack is opened.
pub fn bound_pack(root: &Path, game: &str, profile: &str) -> Result<Option<PathBuf>> {
    let path = root.join("Games").join(game).join("engine-options.json");
    Ok(read_catalog(&path, game)?
        .profiles
        .remove(profile)
        .and_then(|s| s.pack_path))
}

/// Read the stored profile choices without running a probe or opening the pack.
pub fn profile_choices(root: &Path, game: &str, profile: &str) -> Result<Value> {
    let path = root.join("Games").join(game).join("engine-options.json");
    let selected = read_catalog(&path, game)?
        .profiles
        .remove(profile)
        .unwrap_or_default();
    Ok(
        json!({"preference": selected.preference, "packPath":selected.pack_path,
        "custom":selected.custom.map(|tool| tool.path)}),
    )
}

/// Prepare the exact preferences for a new, independently editable copy.
/// The host commits this alongside the new profile and index in one transaction.
pub fn copy_preferences(
    root: &Path,
    game: &str,
    from: &str,
    to: &str,
    copy_original: bool,
) -> Result<Option<Vec<u8>>> {
    let path = root.join("Games").join(game).join("engine-options.json");
    let mut catalog = read_catalog(&path, game)?;
    if !crate::profile_id(to) || catalog.profiles.contains_key(to) {
        return Err("Invalid destination profile / 目标方案无效".into());
    }
    let Some(entry) = catalog.profiles.get(from) else {
        return Ok(None);
    };
    if entry.pack_path.is_some() && !copy_original {
        return Err("Unlink the pack before copying / 请先解除整合包绑定".into());
    }
    let mut entry = entry.clone();
    // A bound pack overlays the underlying preference, it is not part of
    // the original profile or of its independently editable copy.
    entry.pack_path = None;
    catalog.profiles.insert(to.to_owned(), entry);
    serde_json::to_vec_pretty(&catalog)
        .map(Some)
        .map_err(|e| e.to_string())
}

pub(super) struct Resolved {
    pub engine: Engine,
    pub executable: PathBuf,
    pub version: Option<String>,
    pub source: &'static str,
    pub identity: String,
}

impl Resolved {
    /// The bundled DLL may create a cache or log beside itself. Keep these writes
    /// outside application resources and never load a DLL supplied by a pack.
    pub fn loader(&self, private: &Path, apply: bool) -> Result<PathBuf> {
        let src = self.executable.with_file_name("YAFSML.dll");
        if self.source != "bundled" {
            return Ok(src);
        }
        let dst = private
            .join(format!("yafsml-{}", Engine::Yafsml.bundle().version))
            .join("YAFSML.dll");
        let expected = Engine::Yafsml.pinned("YAFSML.dll");
        if files::inspect(&dst)?.is_some() {
            if files::checked_sha(&dst, files::ENGINE_LIMIT)? != expected {
                return Err(format!(
                    "Runtime loader modified: {0} / 运行目录中的加载器已更改：{0}",
                    dst.display()
                ));
            }
        } else if apply {
            let data = files::read(&src, files::TEXT_LIMIT)?;
            if files::digest(&data) != expected {
                return Err("YAFSML.dll integrity check failed / YAFSML.dll 完整性校验失败".into());
            }
            files::write_atomic(&dst, &data, false)?;
        }
        Ok(dst)
    }
}

impl Selection {
    // Linking a pack is an overlay, not a change of preference. In particular
    // keep a previously approved local ME3 and its fingerprints for unlink.
    fn effective_preference(&self) -> Preference {
        if self.pack_path.is_none() {
            return self.preference;
        }
        if self.preference == Preference::Custom
            && self
                .custom
                .as_ref()
                .is_some_and(|local| Engine::from_exe(&local.path) == Ok(Engine::Yafsml))
        {
            Preference::Custom
        } else {
            Preference::Yafsml
        }
    }

    fn kind(&self) -> Result<Engine> {
        match self.effective_preference() {
            Preference::Auto | Preference::Me3 => Ok(Engine::Me3),
            Preference::Yafsml => Ok(Engine::Yafsml),
            Preference::Custom => Engine::from_exe(
                &self
                    .custom
                    .as_ref()
                    .ok_or("Select a local engine / 请选择本机引擎")?
                    .path,
            ),
        }
    }

    fn source(&self, request: &Request) -> &'static str {
        match self.effective_preference() {
            Preference::Custom => "custom",
            Preference::Auto if request.me3_path.is_some() => "manager",
            _ => "bundled",
        }
    }

    pub fn resolve(&self, resources: &Path, request: &Request) -> Result<Resolved> {
        let engine = self.kind()?;
        let source = self.source(request);
        let executable = match source {
            "custom" => self
                .custom
                .as_ref()
                .ok_or("No custom engine / 请选择本机引擎")?
                .path
                .clone(),
            "manager" => request
                .me3_path
                .clone()
                .ok_or("ME3 not configured / 未配置 ME3")?,
            _ => engine.executable(resources),
        };
        let hashes = fingerprints(engine, &executable)?;
        let pinned = hashes
            .iter()
            .all(|(file, hash)| hash == engine.pinned(file));
        if source == "bundled" && !pinned {
            return Err("Bundled engine failed verification. Restore the original files / 内置引擎校验失败，请恢复原始文件".into());
        }
        if source == "custom" && self.custom.as_ref().is_none_or(|c| c.hashes != hashes) {
            return Err("Engine files changed. Review and reselect the executable / 本机引擎文件已更改，请核对来源并重新选择".into());
        }
        Ok(Resolved {
            engine,
            source,
            executable,
            version: pinned.then(|| engine.bundle().version.clone()),
            // The BTreeMap is deterministic. A re-confirmed custom installation
            // at the same path may still have no version; tie approval to bytes.
            identity: files::digest(&serde_json::to_vec(&hashes).map_err(|e| e.to_string())?),
        })
    }

    pub fn warnings(&self, game: Game) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.kind() == Ok(Engine::Yafsml) {
            warnings.push("Check offline mode before play. ME3's matchmaking preference does not carry over / 启动前请确认游戏处于离线模式，YAFSML 不沿用 ME3 的联机设置".into());
            if game.id == "ds3" {
                warnings
                    .push("Experimental Dark Souls III support / 黑暗之魂 3 为实验性支持".into());
            }
        }
        warnings
    }

    pub fn status(&self, game: Game, resources: &Path, request: &Request) -> Value {
        let resolved = self.resolve(resources, request);
        let check_pack = self
            .pack_path
            .as_ref()
            .map(|p| packs::external(p, game))
            .transpose();
        let error = resolved
            .as_ref()
            .err()
            .cloned()
            .or_else(|| check_pack.as_ref().err().cloned());
        let tool = resolved.as_ref().ok();
        json!({
            "preference":self.preference,
            "engine":self.kind().unwrap_or(Engine::Me3),
            "source":self.source(request),
            "selected":tool.map(|x|&x.executable),
            "version":tool.and_then(|x|x.version.as_ref()),
            "packPath":self.pack_path,
            "packContents":check_pack.ok().flatten(),
            "customPath":self.custom.as_ref().map(|v|&v.path),
            "warnings":self.warnings(game),
            "error":error,
        })
    }
}

pub(super) fn load(
    workspace: &Path,
    resources: &Path,
    game: Game,
    req: &Request,
) -> Result<Selection> {
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| "Engine settings locked / 引擎设置繁忙")?;
    let path = workspace.join("engine-options.json");
    let mut catalog = read_catalog(&path, &req.game_id)?;
    let mut selected = catalog.profiles.remove(&req.profile_id).unwrap_or_default();
    let picker = || {
        req.picked_path
            .as_deref()
            .ok_or("Use the file picker / 请通过文件选择器选择")
    };
    match req.op {
        Op::Select => {
            if selected.pack_path.is_some() {
                return Err(
                    "Unlink the pack before changing engines / 请先解除整合包绑定，再切换引擎"
                        .into(),
                );
            }
            selected.preference = req.preference.ok_or("Select an engine / 请选择加载引擎")?;
            selected.custom = if selected.preference == Preference::Custom {
                let path = picker()?;
                let engine = Engine::from_exe(path)?;
                Some(TrustedTool {
                    path: path.to_owned(),
                    hashes: fingerprints(engine, path)?,
                })
            } else {
                None
            };
            selected.resolve(resources, req)?;
        }
        Op::Bind => {
            let pack = picker()?;
            if pack.starts_with(workspace.join(".nmodm-engines")) {
                return Err("Choose the source pack / 请选择原始整合包文件".into());
            }
            packs::external(pack, game)?;
            selected.pack_path = Some(pack.to_owned());
            selected.resolve(resources, req)?;
        }
        Op::Unbind => selected.pack_path = None,
        _ => return Ok(selected),
    }
    catalog.profiles.insert(req.profile_id.clone(), selected);
    let bytes = serde_json::to_vec_pretty(&catalog).map_err(|e| e.to_string())?;
    files::write_atomic(&path, &bytes, true)?;
    Ok(catalog.profiles.remove(&req.profile_id).unwrap_or_default())
}
