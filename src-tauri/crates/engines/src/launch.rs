use crate::{
    files,
    packs::{self, Effective},
    profile,
    selection::Selection,
    Engine, Game, Mode, Op, Request, Result,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub const CONFIG_ERROR: &str = "ME3 TOML · ";
const BAD_ARGS: &str =
    "Arguments do not match this game or profile / 启动参数与当前游戏或方案不匹配";

fn mode(req: &Request) -> Mode {
    req.mode.unwrap_or_else(|| {
        if req.game_id == "nightreign" {
            Mode::Custom
        } else {
            Mode::Steam
        }
    })
}

fn game_exe(req: &Request, game: Game) -> Result<Option<&Path>> {
    if mode(req) == Mode::Steam {
        return Ok(None);
    }
    let exe = req
        .game_path
        .as_deref()
        .ok_or("Select the game executable first / 请先选择游戏程序")?;
    let name = req.game_exe.as_deref().unwrap_or(game.exe);
    let valid = name.to_ascii_lowercase().ends_with(".exe")
        && files::safe_name(name)
        && (req.game_id.starts_with("custom-") || name.eq_ignore_ascii_case(game.exe));
    if !valid
        || !exe
            .file_name()
            .and_then(|x| x.to_str())
            .is_some_and(|x| x.eq_ignore_ascii_case(name))
        || files::require_file(exe)? == 0
    {
        return Err(format!(
            "Invalid game executable / 游戏程序无效：{}",
            exe.display()
        ));
    }
    Ok(Some(exe))
}

fn profile_file(req: &Request, root: &Path, workspace: &Path) -> Result<(PathBuf, bool)> {
    if let Some(file) = &req.profile_path {
        if !matches!(files::extension(file).as_str(), "me3" | "toml") {
            return Err("Expected .me3 or .toml / 请选择 .me3 或 .toml 方案".into());
        }
        return Ok((file.clone(), false));
    }
    if req.profile_id != "default" {
        return Ok((
            workspace
                .join("profiles")
                .join(format!("{}.me3", req.profile_id)),
            false,
        ));
    }
    let standard = if req.game_id == "nightreign" {
        root.join("me3p/config.toml")
    } else {
        workspace.join("default.me3")
    };
    if files::inspect(&standard)?.is_some() {
        return Ok((standard, false));
    }
    // Never silently replace a missing profile if the installation already has mod state.
    if files::inspect(&standard.with_file_name("mods-state.json"))?.is_some() {
        return Err(files::missing(&standard));
    }
    Ok((workspace.join(".nmodm-engines/empty-default.me3"), true))
}

fn equal_path(path: &Path, other: &str) -> bool {
    let convert = |path: &Path| path.to_string_lossy().replace('\\', "/").to_lowercase();
    convert(path) == convert(Path::new(other))
}

fn checked_config(req: &Request, workspace: &Path, path: &Path) -> Result<toml::Table> {
    if files::extension(path) != "toml" {
        return Err(BAD_ARGS.into());
    }
    let runtime = workspace.join(".nmodm-runtime");
    let invalid = "Runtime ME3 configuration differs from preview / ME3 临时选项与预检内容不符";
    let generated = path.parent() == Some(runtime.as_path());
    let raw = if let Some(text) = &req.config_text {
        if !generated {
            return Err(invalid.into());
        }
        text.clone()
    } else if generated {
        String::from_utf8(files::read(path, files::TEXT_LIMIT)?).map_err(|_| invalid)?
    } else {
        files::text(path)?
    };
    if generated {
        let digest = files::digest(raw.as_bytes());
        let expected = runtime.join(format!("{}-steam-{}.toml", req.profile_id, &digest[..24]));
        if path != expected {
            return Err(invalid.into());
        }
        if req.config_text.is_some()
            && files::inspect(path)?.is_some()
            && files::read(path, files::TEXT_LIMIT)? != raw.as_bytes()
        {
            return Err(invalid.into());
        }
    }
    toml::from_str::<toml::Table>(&raw)
        .map_err(|_| "Invalid ME3 configuration / ME3 选项文件无效".into())
}

struct Arguments {
    args: Vec<String>,
    flags: Vec<String>,
    config: Option<toml::Table>,
}

// Do not let a new CLI option bypass the validated profile, executable or
// native module inventory. All supported switches are scalar launch settings.
fn switch(arg: &str) -> Option<&str> {
    if matches!(arg, "-d" | "--diagnostics") {
        return Some("--diagnostics");
    }
    let (name, value) = arg.split_once('=').unwrap_or((arg, "true"));
    match name {
        "--show-logos" | "--no-boot-boost" | "--skip-steam-init" | "--online"
        | "--disable-arxan" | "--no-mem-patch"
            if matches!(value, "true" | "false") =>
        {
            Some(name)
        }
        "--heap-size" if value.parse::<u32>().is_ok() => Some(name),
        _ => None,
    }
}

fn checked_args(
    req: &Request,
    workspace: &Path,
    game: Game,
    exe: Option<&Path>,
    file: &Path,
    engine: Engine,
) -> Result<Arguments> {
    let cli = req.cli_id.as_deref().unwrap_or(game.id);
    if !game.matches(cli) {
        return Err(BAD_ARGS.into());
    }
    let Some(args) = req.args.as_deref().filter(|a| !a.is_empty()) else {
        let mut args = vec![
            "launch".into(),
            "--game".into(),
            cli.into(),
            "-p".into(),
            files::as_str(file)?.into(),
        ];
        if let Some(path) = exe {
            args.extend([
                "--exe".into(),
                files::as_str(path)?.into(),
                "--skip-steam-init".into(),
            ]);
        }
        return Ok(Arguments {
            args,
            flags: vec![],
            config: None,
        });
    };
    if args.len() > 100
        || args
            .iter()
            .any(|v| v.is_empty() || v.chars().any(char::is_control))
    {
        return Err(BAD_ARGS.into());
    }
    let mut flags = Vec::new();
    let mut config = None;
    let mut iter = args.iter().map(String::as_str).peekable();
    if iter.peek() == Some(&"--config-file") {
        if engine != Engine::Me3 {
            return Err("YAFSML cannot use --config-file / YAFSML 不支持 ME3 专用配置".into());
        }
        iter.next();
        let path = Path::new(iter.next().ok_or(BAD_ARGS)?);
        config =
            Some(checked_config(req, workspace, path).map_err(|e| format!("{CONFIG_ERROR}{e}"))?);
        flags.push("--config-file".to_string());
    }
    if iter.next() != Some("launch") {
        return Err(BAD_ARGS.into());
    }
    let (mut has_game, mut has_profile, mut has_exe) = (false, false, false);
    let mut switches = std::collections::HashSet::new();
    while let Some(arg) = iter.next() {
        match arg {
            "--game" | "-g" if !has_game && iter.next().is_some_and(|s| game.matches(s)) => {
                has_game = true
            }
            "-p" | "--profile"
                if !has_profile && iter.next().is_some_and(|s| equal_path(file, s)) =>
            {
                has_profile = true
            }
            "--exe" | "-e"
                if !has_exe
                    && exe.is_some_and(|p| iter.next().is_some_and(|s| equal_path(p, s))) =>
            {
                has_exe = true
            }
            flag if switch(flag).is_some_and(|name| switches.insert(name)) => {
                flags.push(arg.to_owned())
            }
            _ => return Err(BAD_ARGS.into()),
        }
    }
    if !(has_game && has_profile && has_exe == exe.is_some()) {
        return Err(BAD_ARGS.into());
    }
    Ok(Arguments {
        args: args.to_vec(),
        flags,
        config,
    })
}

fn apply_options(out: &mut Effective, flags: Vec<String>) -> Result<()> {
    for flag in flags {
        let (name, value) = flag.split_once('=').unwrap_or((&flag, "true"));
        if name == "--heap-size" {
            let size = value.parse::<u32>().map_err(|_| BAD_ARGS)?;
            out.patch
                .insert("patch_mem_heap_size".into(), size.to_string());
            continue;
        }
        let yes = match value {
            "true" => true,
            "false" => false,
            _ => {
                return Err(format!(
                    "Unsupported YAFSML flag / YAFSML 无法转换参数：{flag}"
                ))
            }
        };
        let bit = |v: bool| if v { "1".to_owned() } else { "0".to_owned() };
        match name {
            "--show-logos"=>{out.patch.insert("skip_intro".into(),bit(!yes));}
            "--no-boot-boost"=>{out.patch.insert("boot_boost".into(),bit(!yes));}
            "--no-mem-patch"=>{out.patch.insert("patch_mem".into(),bit(!yes));}
            "--disable-arxan"=>{out.patch.insert("disable_arxan".into(),bit(yes));}
            "-d"|"--diagnostics"=>{
                out.log.insert("log_file".into(),bit(yes));
                if yes {out.log.insert("log_level".into(),"debug".into());}
            }
            "--skip-steam-init"=>out.warnings.push("YAFSML handles Steam itself. ME3's Steam initialization flag is inapplicable / YAFSML 自行处理 Steam，ME3 的初始化选项不适用".to_owned()),
            _=>return Err(format!("Select ME3 or remove this option: {flag} / 请改用 ME3 或移除该参数：{flag}")),
        }
    }
    Ok(())
}

pub(super) fn build(
    root: &Path,
    workspace: &Path,
    resources: &Path,
    game: Game,
    req: &Request,
    selection: &Selection,
) -> Result<Value> {
    let tool = selection.resolve(resources, req)?;
    let apply = req.op == Op::Plan;
    let private = workspace.join(".nmodm-engines");
    let exe = game_exe(req, game)?;
    let (profile_path, empty) = profile_file(req, root, workspace)?;
    let Arguments {
        mut args,
        flags,
        config: options,
    } = checked_args(req, workspace, game, exe, &profile_path, tool.engine)?;
    let empty_text = format!(
        "profileVersion = \"v1\"\nstart_online = false\n\n[[supports]]\ngame = \"{}\"\n",
        game.target()
    );
    let mut config = profile_path.clone();
    let mut effective = if let Some(pack) = &selection.pack_path {
        packs::external(pack, game)?
    } else {
        let raw = if let Some(text) = &req.profile_text {
            text.clone()
        } else if empty {
            empty_text.clone()
        } else {
            files::text(&profile_path)?
        };
        let base = profile_path
            .parent()
            .ok_or_else(|| files::invalid_path(&profile_path))?;
        profile::convert(&raw, base, game, tool.engine)?
    };
    let mut warnings = selection.warnings(game);
    let mut cwd = profile_path
        .parent()
        .ok_or_else(|| files::invalid_path(&profile_path))?
        .to_owned();
    match tool.engine {
        Engine::Me3 => {
            let from_config = options.is_some();
            crate::me3_options::expand(&tool, game, exe, options, &mut args, &mut warnings)
                .map_err(|e| {
                    if from_config {
                        format!("{CONFIG_ERROR}{e}")
                    } else {
                        e
                    }
                })?;
            effective.capture_options(tool.engine, &args)?;
            if empty && apply {
                files::write_atomic(&config, empty_text.as_bytes(), false)?;
            }
        }
        Engine::Yafsml => {
            apply_options(&mut effective, flags)?;
            effective.capture_options(tool.engine, &[])?;
            let ini = effective.ini(game)?;
            // A still-starting game must see the exact INI that was preflighted.
            // Never replace a user's file, nor reuse a prior plan with different data.
            let identity = files::digest(ini.as_bytes());
            config = private.join(format!("{}-{}.ini", req.profile_id, &identity[..24]));
            if selection
                .pack_path
                .as_ref()
                .is_some_and(|p| equal_path(p, &config.to_string_lossy()))
            {
                return Err("Select the original source pack / 请选择整合包原始文件".into());
            }
            let loader = tool.loader(&private, apply)?;
            if apply {
                files::write_atomic(&config, ini.as_bytes(), false)?;
            }
            cwd = tool
                .executable
                .parent()
                .ok_or_else(|| files::invalid_path(&tool.executable))?
                .to_owned();
            args = vec![
                "--launch-target".into(),
                game.target().into(),
                "--config".into(),
                files::as_str(&config)?.into(),
                "--modloader-dll".into(),
                files::as_str(&loader)?.into(),
            ];
            if let Some(path) = exe {
                args.extend(["--game-path".into(), files::as_str(path)?.into()]);
            }
        }
    }
    warnings.append(&mut effective.warnings);
    Ok(
        json!({"engine":tool.engine,"executable":tool.executable,"args":args,"cwd":cwd,
              "configPath":config,"version":tool.version,"engineDigest":tool.identity,
              "warnings":warnings,"effective":effective}),
    )
}
