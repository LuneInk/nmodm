mod bindings;
mod codec;
mod covers;
mod events;
mod game_process;
mod games;
mod host;
mod inventory;
mod jobs;
mod launcher;
mod library;
mod logs;
mod network;
mod night;
mod nighter;
mod ordering;
#[cfg(test)]
mod parity;
mod placement;
mod presets;
mod profiles;
mod records;
mod review;
mod runtime_files;
mod seamless;
mod settings;
mod sharing;
mod shortcuts;
mod storage;
mod system_info;
#[cfg(test)]
mod tests;
mod watch;
// Pass Tauri's generated resource.lib to the MSVC linker for the test exe.
// It is a compiled Windows resource rather than an archive of Rust objects.
#[cfg(all(test, target_env = "msvc"))]
#[link(name = "resource", kind = "dylib")]
unsafe extern "C" {}
use anyhow::{Context, Result, ensure};
use host::Runtime;
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use storage::{dir, safe, write};
use tauri::{DragDropEvent, Manager, WebviewWindow, WindowEvent};

#[tauri::command]
async fn desktop(
    window: WebviewWindow,
    state: tauri::State<'_, Arc<Runtime>>,
    channel: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Not authorized".into());
    }
    let host = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || host.handle(&channel, &args))
        .await
        .map_err(|_| "Operation interrupted / 操作异常，请刷新".to_owned())?;
    Ok(match response {
        Ok(value) => value,
        Err(error) => json!({"success":false,"error":format!("{error:#}")}),
    })
}
#[tauri::command]
fn window_control(
    window: WebviewWindow,
    state: tauri::State<'_, Arc<Runtime>>,
    channel: String,
    args: Vec<Value>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Not authorized".into());
    }
    let op = match channel.as_str() {
        "window-minimize" => window.minimize(),
        "window-maximize" => {
            if window.is_maximized().unwrap_or_default() {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "window:guard" => {
            state.guard.store(
                args.first().and_then(Value::as_bool).unwrap_or(true),
                Ordering::Release,
            );
            return Ok(());
        }
        "window-close" if state.busy() => state.events.emit("desktop:busy-close", json!([])),
        "window-close" => {
            let _stop = nmodm_rooms::block_starts();
            if nmodm_rooms::running() {
                state.events.emit("window:verify-close", json!([]))
            } else {
                window.destroy()
            }
        }
        _ => return Err("Unknown window command".into()),
    };
    op.map_err(|e| e.to_string())
}
#[cfg(test)]
fn acquire(root: &Path) -> Result<Option<File>> {
    acquire_for(root, &Value::Null)
}
fn acquire_for(root: &Path, request: &Value) -> Result<Option<File>> {
    use std::os::windows::fs::OpenOptionsExt;
    let state = root.join(".nmodm");
    dir(&state)?;
    let path = state.join("instance.lock");
    safe(&path)?;
    // A Win32 sharing reservation also conflicts with an open write handle
    // held by the compatibility Electron host, even before the first write.
    let file = match OpenOptions::new()
        .share_mode(1)
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.raw_os_error() == Some(32) => {
            write(&state.join("focus-request"), request)?;
            return Ok(None);
        }
        Err(e) => return Err(e.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => {
            write(&state.join("focus-request"), request)?;
            Ok(None)
        }
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}
fn allowed(url: &url::Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match (url.scheme(), url.host_str(), url.port()) {
        ("http" | "https", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None) => {
            true
        }
        ("http", Some("localhost"), Some(1420)) => {
            cfg!(debug_assertions) && !cfg!(feature = "custom-protocol")
        }
        _ => false,
    }
}
fn setup(root: PathBuf, res: PathBuf, instance: File, request: &Value) -> Result<()> {
    let state = Arc::new(Runtime::new(root.clone(), res)?);
    state.shortcuts.offer(request)?;
    let host = state.clone();
    tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![desktop, window_control])
        .setup(move |app| {
            let storage = root.join(".nmodm").join("webview2");
            dir(&storage)?;
            let mut config = app.config().app.windows[0].clone();
            if let Ok(Some(screen)) = app.primary_monitor() {
                let area = screen.work_area();
                placement::fit(
                    &mut config,
                    area.position.x,
                    area.position.y,
                    area.size.width,
                    area.size.height,
                    screen.scale_factor(),
                );
            }
            let navigation = Arc::downgrade(&host);
            let window = tauri::WebviewWindowBuilder::from_config(app, &config)?
                .data_directory(storage)
                .visible(!(cfg!(debug_assertions) && std::env::var_os("NMODM_QA_HIDDEN").is_some()))
                .on_navigation(move |url| {
                    if !allowed(url) {
                        return false;
                    }
                    let Some(host) = navigation.upgrade() else {
                        return false;
                    };
                    if host.can_reload() {
                        return true;
                    }
                    // WebView2 reloads do not go through CloseRequested.
                    let _ = host.events.emit("desktop:reload-blocked", json!([]));
                    false
                })
                .on_page_load(|window, page| {
                    if page.event() == tauri::webview::PageLoadEvent::Started {
                        window.state::<Arc<Runtime>>().document_started();
                    }
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            host.events.attach(window.clone());
            if storage::read(&root.join("manager-preferences.json"))
                .ok()
                .is_some_and(|m| m["startSteamOnOpen"] == true)
            {
                std::thread::spawn(|| {
                    if let Err(err) = open::that("steam://open/main") {
                        eprintln!("Unable to open Steam: {err}")
                    }
                });
            }
            let focus = root.join(".nmodm").join("focus-request");
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_millis(680));
                    if focus.is_file() {
                        let request = storage::read(&focus).unwrap_or_default();
                        if storage::remove(&focus).is_err() {
                            continue;
                        }
                        if host.shortcuts.offer(&request).unwrap_or(false) {
                            let _ = host.events.emit("desktop:shortcut", json!([]));
                        }
                        if cfg!(debug_assertions) && std::env::var_os("NMODM_QA_HIDDEN").is_some() {
                            continue;
                        }
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            let host = window.state::<Arc<Runtime>>();
            match event {
                WindowEvent::CloseRequested { api, .. }
                    if host.busy()
                        || host.guard.load(Ordering::Acquire)
                        || nmodm_rooms::running() =>
                {
                    api.prevent_close();
                    let _ = host.events.emit("window:verify-close", json!([]));
                }
                WindowEvent::DragDrop(DragDropEvent::Enter { .. }) => {
                    let _ = host.events.emit("desktop:drag", json!([true]));
                }
                WindowEvent::DragDrop(DragDropEvent::Leave) => {
                    let _ = host.events.emit("desktop:drag", json!([false]));
                }
                WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                    let _ = host.events.emit("desktop:drag", json!([false]));
                    match host.permit_drop(paths) {
                        Ok(accepted) => {
                            let _ = host.events.emit("desktop:drop", json!([accepted]));
                        }
                        Err(error) => {
                            let _ = host
                                .events
                                .emit("desktop:drop-error", json!([error.to_string()]));
                        }
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())?
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let _stop = nmodm_rooms::block_starts();
                let _ = nmodm_rooms::stop();
                nmodm_vault::finish_cleanup();
            }
        });
    drop(instance);
    Ok(())
}
fn start() -> Result<()> {
    let exe = std::env::current_exe()?;
    let base = exe.parent().context("Application folder not found")?;
    ensure!(base.is_absolute(), "Invalid app folder");
    let (root, resources) = (base.to_owned(), base.join("resources"));
    #[cfg(debug_assertions)]
    let (root, resources) = if !resources.join("engines").is_dir() {
        let project = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let root = if cfg!(feature = "custom-protocol") {
            root
        } else {
            project.join(".worktrees").join("native-dev")
        };
        (root, project.join("resources"))
    } else {
        (root, resources)
    };
    dir(&root)?;
    let request = shortcuts::parse(&std::env::args().skip(1).collect::<Vec<_>>())?;
    let Some(lock) = acquire_for(&root, &request)? else {
        return Ok(());
    };
    setup(root, resources, lock, &request)
}
pub fn run() {
    // Capture the updater credential once. Child WebViews, launched games and
    // operating system helpers must never inherit it from this process.
    seamless::capture_environment();
    // SAFETY: this Windows app enters run() before creating threads or
    // initializing the Tauri runtime. The persistent user environment is untouched.
    unsafe { std::env::remove_var("NMODM_SEAMLESS_TOKEN") };
    if let Err(error) = start() {
        let msg = format!(
            "Nmodm cannot start. Check the portable folder and your WebView2 installation.\n无法启动，请检查便携目录与 WebView2 运行库。\n\n{error:#}"
        );
        eprintln!("{msg}");
        #[cfg(not(debug_assertions))]
        rfd::MessageDialog::new()
            .set_title("Nmodm")
            .set_description(msg)
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
}
