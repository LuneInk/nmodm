//! Shell integration is native. No script, shell command, or UI automation.
use crate::Shortcut;
use anyhow::{Context, Result, ensure};
use nmodm_vault::local;
use std::{
    path::{Path, PathBuf},
    thread,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, ERROR_NO_MORE_FILES, HANDLE},
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
                CoTaskMemFree, CoUninitialize, IPersistFile,
            },
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
        },
        UI::Shell::{
            FOLDERID_Desktop, IShellLinkW, KF_FLAG_DEFAULT, SHGetKnownFolderPath, ShellLink,
        },
    },
    core::{HSTRING, Interface},
};

struct Snapshot(HANDLE);
impl Drop for Snapshot {
    fn drop(&mut self) {
        // SAFETY: the snapshot was returned by CreateToolhelp32Snapshot and is owned here.
        let _ = unsafe { CloseHandle(self.0) };
    }
}
fn utf16(input: &[u16]) -> String {
    String::from_utf16_lossy(&input[..input.iter().position(|c| *c == 0).unwrap_or(input.len())])
}

pub(super) fn steam_stopped() -> Result<()> {
    // SAFETY: snapshot lifetime is managed by Snapshot and the OS writes into
    // an initialized PROCESSENTRY32W with the expected size field.
    unsafe {
        let snapshot = Snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        Process32FirstW(snapshot.0, &mut entry)?;
        loop {
            ensure!(
                !utf16(&entry.szExeFile).eq_ignore_ascii_case("steam.exe"),
                "Exit Steam first / 请先完全退出 Steam"
            );
            match Process32NextW(snapshot.0, &mut entry) {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => break,
                Err(e) => return Err(e.into()),
            }
        }
    }
    Ok(())
}

pub fn desktop_folder() -> Result<PathBuf> {
    // SAFETY: Windows supplies an allocated, NUL-terminated path. Release it
    // with CoTaskMemFree, including when UTF-16 conversion fails.
    let result = unsafe {
        let path = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None)?;
        let value = path.to_string();
        CoTaskMemFree(Some(path.0.cast()));
        value
    };
    let path = PathBuf::from(result?);
    ensure!(
        local::inspect(&path)?.is_some_and(|m| m.is_dir()),
        "Desktop unavailable / 桌面目录不可用"
    );
    Ok(path)
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: constructed after CoInitializeEx on this same thread.
        unsafe { CoUninitialize() }
    }
}
fn shell_thread<T: Send + 'static>(
    job: impl FnOnce(IShellLinkW) -> Result<T> + Send + 'static,
) -> Result<T> {
    thread::Builder::new()
        .name("nmodm-shell-link".into())
        .spawn(move || {
            // SAFETY: one fresh apartment per thread. The COM object is released
            // before the apartment and never crosses thread boundaries.
            unsafe {
                CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
                let _apartment = Apartment;
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                job(link)
            }
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("Windows shell link creation stopped"))?
}

/// Never parse, replace, or follow a pre-existing desktop link.
pub fn save_link(target: &Path, shortcut: &Shortcut) -> Result<()> {
    ensure!(
        target
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("lnk"))
            && local::inspect(target)?.is_none(),
        "Shortcut exists, original kept / 同名快捷方式已存在，原件保留"
    );
    let folder = target.parent().context("Missing desktop folder")?;
    ensure!(
        local::inspect(folder)?.is_some_and(|m| m.is_dir()),
        "Desktop unavailable / 桌面目录不可用"
    );
    let tmp = tempfile::Builder::new()
        .prefix(".nmodm-")
        .suffix(".lnk")
        .tempfile_in(folder)?
        .into_temp_path();
    let path = tmp.to_path_buf();
    let shortcut = shortcut.clone();
    shell_thread(move |link| {
        // SAFETY: all arguments are owned, NUL-terminated Unicode strings,
        // and the ShellLink instance remains alive during Save.
        unsafe {
            link.SetPath(&HSTRING::from(shortcut.executable.as_os_str()))?;
            link.SetWorkingDirectory(&HSTRING::from(shortcut.cwd.as_os_str()))?;
            link.SetArguments(&HSTRING::from(&shortcut.args))?;
            link.SetDescription(&HSTRING::from(&shortcut.name))?;
            let persist: IPersistFile = link.cast()?;
            persist.Save(&HSTRING::from(path.as_os_str()), true)?;
        }
        Ok(())
    })?;
    ensure!(
        local::inspect(&tmp)?.is_some_and(|m| m.is_file() && m.len() > 0),
        "Shortcut creation failed / 创建快捷方式失败"
    );
    std::fs::File::options()
        .write(true)
        .open(&tmp)?
        .sync_all()?;
    tmp.persist_noclobber(target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Com::STGM_READ;
    #[test]
    fn writes_real_link_to_private_fixture_without_launching_it() {
        let root = tempfile::tempdir().unwrap();
        let exe = root.path().join("模拟程序 Sample.exe");
        std::fs::write(&exe, b"not executable").unwrap();
        let shortcut = Shortcut::new(&exe, "elden-ring", "default", "测试").unwrap();
        let path = root.path().join("模拟快捷方式.lnk");
        save_link(&path, &shortcut).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(save_link(&path, &shortcut).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let (args, cwd, file) = shell_thread(move |link| {
            let (mut args, mut cwd, mut file) = ([0; 1024], [0; 1024], [0; 1024]);
            // SAFETY: read only our own freshly created link into fixed buffers.
            unsafe {
                let persist: IPersistFile = link.cast()?;
                persist.Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
                link.GetArguments(&mut args)?;
                link.GetWorkingDirectory(&mut cwd)?;
                link.GetPath(&mut file, std::ptr::null_mut(), 0)?;
            }
            Ok((utf16(&args), utf16(&cwd), utf16(&file)))
        })
        .unwrap();
        assert_eq!(args, "--game elden-ring --profile default --launch");
        assert_eq!(PathBuf::from(cwd), root.path());
        assert_eq!(PathBuf::from(file), exe);
    }
}
