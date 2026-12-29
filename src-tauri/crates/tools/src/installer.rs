//! A release-verified selection grants one action. Installation is optional,
//! interactive and always confirmed by a native dialog. Never run uninstallers.
use crate::{
    Result,
    releases::{self, MAX_DOWNLOAD, Repo},
};
use nmodm_engines::files;
use serde_json::{Value, json};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

const RELEASE_014_INSTALLER: &str =
    "f7023ccc0108f0c5c8728fb4f2ea00b57d77c8205996184a37db6b952e23ba64";
const INVALID: &str = "Choose a verified ME3 installer / 请重新选择经官方校验的 ME3 安装包";
const MANUAL: &str = "Cannot start setup safely. Select it again and open its folder. / 无法安全启动安装程序，请重新选择并打开所在目录手动安装";
const ELEVATION: &str = "Windows requires elevation. Open the installer folder manually. / Windows 要求提升权限，请使用打开目录并手动安装";
const NAME: &str = "me3_installer.exe";
const TTL: Duration = Duration::from_secs(10 * 60);
static CHOICE: Choices = Choices::new();

struct Choice {
    path: PathBuf,
    hash: String,
    expires: Instant,
    epoch: u64,
}

struct State {
    epoch: u64,
    selected: Option<Choice>,
}
struct Choices(Mutex<State>);
impl Choices {
    const fn new() -> Self {
        Self(Mutex::new(State {
            epoch: 0,
            selected: None,
        }))
    }
    fn select(&self, value: Option<(&Path, &str)>) {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        state.epoch = state.epoch.wrapping_add(1);
        state.selected = value.map(|(path, hash)| Choice {
            path: path.to_path_buf(),
            hash: hash.to_owned(),
            expires: Instant::now() + TTL,
            epoch: state.epoch,
        });
    }
    fn consume(&self, requested: &Path) -> Result<Choice> {
        let picked = self
            .0
            .lock()
            .map_err(|_| INVALID)?
            .selected
            .take()
            .ok_or(INVALID)?;
        // Compare with the UI echo but do all I/O on the native selection.
        if requested.as_os_str() != picked.path.as_os_str()
            || Instant::now() >= picked.expires
            || files::extension(&picked.path) != "exe"
            || !releases::valid_hash(&picked.hash)
            || files::checked_sha(&picked.path, MAX_DOWNLOAD)? != picked.hash
        {
            return Err(INVALID.into());
        }
        Ok(picked)
    }
    fn run(
        &self,
        root: &Path,
        path: &Path,
        confirm: impl FnOnce(&Choice) -> bool,
        submit: impl FnOnce(Prepared) -> Result<()>,
    ) -> Result<Value> {
        let picked = self.consume(path)?;
        let display = files::as_str(&picked.path)?;
        if display.encode_utf16().count() > 1024
            || display.chars().any(|c| matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
            || !executable(&picked.path)
        {
            return Err(INVALID.into());
        }
        if !confirm(&picked) {
            return Ok(json!({"success":false,"cancelled":true}));
        }
        let current = || {
            let gate = self.0.lock().map_err(|_| INVALID)?;
            if gate.epoch != picked.epoch || Instant::now() >= picked.expires {
                return Err(INVALID);
            }
            Ok(gate)
        };
        drop(current()?);
        let setup = Prepared::copy(root, &picked)?;
        // A page reload, cancellation or a new selection revokes an outstanding
        // dialog, including during preparation. Hold only through submission.
        let _gate = current()?;
        submit(setup)?;
        Ok(json!({"success":true,"submitted":true}))
    }
}

pub fn clear_installer_choice() {
    CHOICE.select(None);
}

pub fn authorize(path: &Path, hash: &str) {
    CHOICE.select(Some((path, hash)));
}
pub fn browse() -> Result<Value> {
    clear_installer_choice();
    let Some(path) = rfd::FileDialog::new()
        .set_title("Select ME3 installer / 选择 ME3 安装包")
        .add_filter("ME3 installer", &["exe"])
        .pick_file()
    else {
        return Ok(json!({"success":true,"path":null}));
    };
    if files::extension(&path) != "exe" {
        return Err(INVALID.into());
    }
    let digest = files::checked_sha(&path, MAX_DOWNLOAD)?;
    if digest != RELEASE_014_INSTALLER {
        let client = releases::client()?;
        let latest = releases::release(&client, Repo::Me3, None, false)?;
        if latest.artifact(Repo::Me3, true)?.digest != digest {
            return Err(INVALID.into());
        }
    }
    authorize(&path, &digest);
    Ok(json!({"success":true,"path":path}))
}
pub fn show(path: &Path) -> Result<Value> {
    let picked = CHOICE.consume(path)?;
    let folder = picked.path.parent().ok_or(INVALID)?;
    open::that(folder).map_err(|e| e.to_string())?;
    Ok(json!({"success":true,"manual":true,"installerPath":picked.path}))
}

fn executable(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut header = [0; 64];
    if file.read_exact(&mut header).is_err() || &header[..2] != b"MZ" {
        return false;
    }
    let offset = u32::from_le_bytes(header[60..64].try_into().unwrap());
    (64..=1024 * 1024).contains(&offset)
        && file.seek(SeekFrom::Start(offset.into())).is_ok()
        && file.read_exact(&mut header[..26]).is_ok()
        && &header[..4] == b"PE\0\0"
        && matches!(u16::from_le_bytes([header[4], header[5]]), 0x14c | 0x8664)
        && u16::from_le_bytes([header[22], header[23]]) & 0x2002 == 2
        && matches!(u16::from_le_bytes([header[24], header[25]]), 0x10b | 0x20b)
}

fn confirm(picked: &Choice) -> bool {
    use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
    let description = format!(
        "Start the interactive ME3 installer? Its SHA-256 matches the ME3 release. \
         Nmodm will launch a verified copy with no arguments. Follow the prompts in setup.\n\n\
         是否运行 ME3 安装程序？已核对 ME3 发布包的 SHA-256。\
         Nmodm 只启动校验过的副本，不附加参数，后续步骤由你在安装窗口中完成。\n\n{}\nSHA-256  {}",
        picked.path.display(),
        picked.hash
    );
    MessageDialog::new()
        .set_title("ME3 setup / ME3 安装")
        .set_level(MessageLevel::Warning)
        .set_description(description)
        .set_buttons(MessageButtons::YesNo)
        .show()
        == MessageDialogResult::Yes
}

// Deny replacement of the image and rename of the staging path while it is
// verified and in use. Check Windows junctions again on the open handles.
fn pin(path: &Path, directory: bool) -> Result<File> {
    if !files::inspect(path)?.is_some_and(|m| m.is_dir() == directory) {
        return Err(INVALID.into());
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const OPEN_REPARSE: u32 = 0x0020_0000;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        if directory {
            opts.access_mode(0x80) // FILE_READ_ATTRIBUTES
                .custom_flags(OPEN_REPARSE | BACKUP_SEMANTICS)
                .share_mode(3); // Read/write, no delete.
        } else {
            opts.custom_flags(OPEN_REPARSE).share_mode(1); // Read only.
        }
    }
    let file = opts.open(path).map_err(|_| MANUAL)?;
    let meta = file.metadata().map_err(|_| INVALID)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(INVALID.into());
        }
    }
    if meta.is_dir() != directory || (!directory && !meta.is_file()) {
        return Err(INVALID.into());
    }
    Ok(file)
}

// The picker may point into a shared downloads directory. Never execute there
// or search its neighboring files for libraries. Only copy the approved image.
struct Prepared {
    dir: PathBuf,
    hash: String,
    parents: Vec<File>,
    image: Option<File>,
}
impl Prepared {
    fn copy(root: &Path, selected: &Choice) -> Result<Self> {
        let source = pin(&selected.path, false)?;
        let size = source.metadata().map_err(|_| INVALID)?.len();
        if !(1..=MAX_DOWNLOAD).contains(&size) || !files::inspect(root)?.is_some_and(|m| m.is_dir())
        {
            return Err(INVALID.into());
        }
        let cache = root.join(".nmodm-downloads");
        crate::install::ensure_dir(&cache)?;
        let mut setup = Self {
            dir: tempfile::Builder::new()
                .prefix(".setup-")
                .rand_bytes(20)
                .tempdir_in(&cache)
                .map_err(|_| MANUAL)?
                .keep(),
            hash: selected.hash.clone(),
            parents: Vec::new(),
            image: None,
        };
        for directory in setup
            .dir
            .ancestors()
            .filter(|p| p.parent().is_some())
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            setup.parents.push(pin(directory, true)?);
        }
        let path = setup.dir.join(NAME);
        let mut scratch = tempfile::NamedTempFile::new_in(&setup.dir).map_err(|_| MANUAL)?;
        let copied =
            io::copy(&mut source.take(MAX_DOWNLOAD + 1), &mut scratch).map_err(|_| MANUAL)?;
        scratch.as_file().sync_all().map_err(|_| MANUAL)?;
        if copied != size || files::checked_sha(scratch.path(), MAX_DOWNLOAD)? != selected.hash {
            return Err(INVALID.into());
        }
        drop(scratch.persist_noclobber(&path).map_err(|_| MANUAL)?);
        setup.image = Some(pin(&path, false)?);
        if files::checked_sha(&path, MAX_DOWNLOAD)? != setup.hash || !executable(&path) {
            return Err(INVALID.into());
        }
        Ok(setup)
    }

    fn isolated(&self) -> Result<()> {
        let mut entries = fs::read_dir(&self.dir).map_err(|_| MANUAL)?;
        if !entries
            .next()
            .is_some_and(|v| v.is_ok_and(|e| e.file_name() == NAME))
            || entries.next().is_some()
        {
            return Err(MANUAL.into());
        }
        Ok(())
    }

    fn command(&self, system: &Path, get: impl Fn(&str) -> Option<OsString>) -> Result<Command> {
        let windows = system.parent().ok_or(MANUAL)?;
        if !files::inspect(system)?.is_some_and(|m| m.is_dir())
            || files::as_str(system)?.contains(';')
        {
            return Err(MANUAL.into());
        }
        let mut command = Command::new(self.dir.join(NAME));
        command
            .current_dir(&self.dir)
            .env_clear()
            .env("SystemRoot", windows)
            .env("WINDIR", windows)
            .env("PATH", system)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // Keep only local, ordinary Windows shell folders. No inherited tokens,
        // loader overrides, custom search paths, arguments or shell commands.
        for key in [
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "ProgramData",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "TEMP",
            "TMP",
        ] {
            if let Some(value) = get(key)
                && files::inspect(Path::new(&value)).is_ok_and(|v| v.is_some_and(|m| m.is_dir()))
            {
                command.env(key, value);
            }
        }
        self.isolated()?;
        Ok(command)
    }
}
impl Drop for Prepared {
    fn drop(&mut self) {
        let path = self.dir.join(NAME);
        if self.image.is_some()
            && files::checked_sha(&path, MAX_DOWNLOAD)
                .as_ref()
                .is_ok_and(|digest| *digest == self.hash)
        {
            drop(self.image.take());
            let _ = fs::remove_file(path);
        }
        self.parents.clear();
        // Setup may leave its own logs. Never remove unrelated contents.
        if files::inspect(&self.dir).is_ok_and(|m| m.is_some_and(|v| v.is_dir())) {
            let _ = fs::remove_dir(&self.dir);
        }
    }
}

#[cfg(windows)]
fn system_directory() -> Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemDirectoryW(buffer: *mut u16, count: u32) -> u32;
    }
    let mut buf = [0; 1024];
    // SAFETY: the buffer is writable for the supplied count of wide characters.
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return Err(MANUAL.into());
    }
    Ok(PathBuf::from(OsString::from_wide(&buf[..n])))
}

#[cfg(windows)]
fn submit(setup: Prepared) -> Result<()> {
    let mut command = setup.command(&system_directory()?, |key| std::env::var_os(key))?;
    submit_with(setup, move || {
        let mut child = command.spawn()?;
        Ok(move || {
            let _ = child.wait();
        })
    })
}

// The worker owns the verified handles and copy until setup exits. Report
// only that Windows accepted the launch, never an installation result.
fn submit_with<W: FnOnce()>(
    setup: Prepared,
    start: impl FnOnce() -> io::Result<W> + Send + 'static,
) -> Result<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("me3-setup".into())
        .spawn(move || {
            let launched = setup.isolated().and_then(|_| {
                start().map_err(|err| {
                    // No ShellExecute, runas verb, elevation retry or silent mode.
                    if err.raw_os_error() == Some(740) {
                        ELEVATION.into()
                    } else {
                        MANUAL.to_string()
                    }
                })
            });
            match launched {
                Ok(wait) => {
                    let _ = tx.send(Ok(()));
                    wait();
                    drop(setup);
                }
                Err(message) => {
                    drop(setup);
                    let _ = tx.send(Err(message));
                }
            }
        })
        .map_err(|_| MANUAL)?;
    rx.recv().map_err(|_| MANUAL)?
}

pub fn run(root: &Path, path: &Path) -> Result<Value> {
    #[cfg(windows)]
    {
        CHOICE.run(root, path, confirm, submit)
    }
    #[cfg(not(windows))]
    {
        let _ = (root, path);
        clear_installer_choice();
        Err(MANUAL.into())
    }
}

pub fn apps() -> Result<Value> {
    #[cfg(windows)]
    {
        open::that("ms-settings:appsfeatures").map_err(|e| e.to_string())?;
        Ok(json!({"success":true,"manual":true}))
    }
    #[cfg(not(windows))]
    Err("Windows only / 仅支持 Windows".into())
}
pub fn vc_runtime() -> Result<Value> {
    open::that("https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist")
        .map_err(|e| e.to_string())?;
    Ok(json!({"success":true,"manual":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Deliberately inert header fragments. No executable program, child
    // process, operating system dialog or live release service is used.
    fn fixture() -> (tempfile::TempDir, PathBuf, String) {
        let tmp = tempfile::tempdir().unwrap();
        let picker = tmp.path().join("用户下载 · 选择");
        fs::create_dir_all(&picker).unwrap();
        let path = picker.join("ME3 Setup.EXE");
        let mut header = [0; 128];
        header[..2].copy_from_slice(b"MZ");
        header[60] = 64;
        header[64..70].copy_from_slice(b"PE\0\0\x4c\x01");
        header[86] = 2;
        header[88..90].copy_from_slice(b"\x0b\x01");
        fs::write(&path, header).unwrap();
        (tmp, path, files::digest(&header))
    }

    fn no_dialog(_: &Choice) -> bool {
        panic!("Unexpected confirmation")
    }
    fn no_launch(_: Prepared) -> Result<()> {
        panic!("Unexpected setup submission")
    }

    #[test]
    fn installer_selection_is_single_use_and_rechecked() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("fixture.exe");
        let hash = files::digest(b"data");
        std::fs::write(&path, b"data").unwrap();
        let choices = Choices::new();
        assert!(choices.consume(&path).is_err());
        choices.select(Some((&path, &hash)));
        assert!(choices.consume(&path).is_ok());
        assert!(choices.consume(&path).is_err());
        choices.select(Some((&path, &hash)));
        std::fs::write(&path, b"changed").unwrap();
        assert!(choices.consume(&path).is_err());
        choices.select(Some((&path, &hash)));
        assert!(choices.consume(&path.with_file_name("any.exe")).is_err());
    }

    #[test]
    fn arbitrary_unverified_or_non_executable_inputs_never_reach_confirmation() {
        let (tmp, path, hash) = fixture();
        let choices = Choices::new();
        let run = |file: &Path| choices.run(tmp.path(), file, no_dialog, no_launch);
        assert!(run(&path).is_err());
        choices.select(Some((&path, &hash)));
        assert!(run(&path.with_file_name("other.exe")).is_err());
        choices.select(Some((&path, "wrong")));
        assert!(run(&path).is_err());
        choices.select(Some((&path, &hash)));
        choices.0.lock().unwrap().selected.as_mut().unwrap().expires = Instant::now();
        assert!(run(&path).is_err());
        for name in [
            "folder",
            "not-exe.zip",
            "app.exe.cmd",
            "installer\u{202e}.exe",
        ] {
            let file = path.with_file_name(name);
            fs::copy(&path, &file).unwrap();
            choices.select(Some((&file, &hash)));
            assert!(run(&file).is_err());
        }
        let mut dll = fs::read(&path).unwrap();
        dll[87] = 0x20;
        for bytes in [dll, b"MZ but not a program".to_vec()] {
            fs::write(&path, &bytes).unwrap();
            choices.select(Some((&path, &files::digest(&bytes))));
            assert!(run(&path).is_err());
        }
        assert!(!tmp.path().join(".nmodm-downloads").exists());
    }

    #[test]
    fn cancel_reload_reselection_and_source_replacement_revoke_the_action() {
        let (tmp, path, hash) = fixture();
        let choices = Choices::new();
        choices.select(Some((&path, &hash)));
        let result = choices
            .run(tmp.path(), &path, |_| false, no_launch)
            .unwrap();
        assert_eq!(result, json!({"success":false,"cancelled":true}));
        assert!(
            choices
                .run(tmp.path(), &path, no_dialog, no_launch)
                .is_err()
        );
        for replacement in [None, Some((path.as_path(), hash.as_str()))] {
            choices.select(Some((&path, &hash)));
            assert!(
                choices
                    .run(
                        tmp.path(),
                        &path,
                        |_| {
                            choices.select(replacement);
                            true
                        },
                        no_launch
                    )
                    .is_err()
            );
        }
        assert!(!tmp.path().join(".nmodm-downloads").exists());
        choices.select(Some((&path, &hash)));
        assert!(
            choices
                .run(
                    tmp.path(),
                    &path,
                    |_| {
                        let mut bytes = fs::read(&path).unwrap();
                        bytes[100] ^= 1;
                        fs::write(&path, bytes).unwrap();
                        true
                    },
                    no_launch
                )
                .is_err()
        );
        assert_eq!(
            fs::read_dir(tmp.path().join(".nmodm-downloads"))
                .unwrap()
                .count(),
            0
        );
        assert!(
            choices
                .run(tmp.path(), &path, no_dialog, no_launch)
                .is_err()
        );
    }

    #[test]
    fn submission_uses_only_a_pinned_private_copy_and_scoped_environment() {
        let (tmp, path, hash) = fixture();
        let unrelated = path.with_file_name("unrelated.dll");
        fs::write(&unrelated, b"unrelated").unwrap();
        let system = tmp.path().join("test-windows/System32");
        fs::create_dir_all(&system).unwrap();
        let choices = Choices::new();
        choices.select(Some((&path, &hash)));
        let outcome = choices
            .run(
                tmp.path(),
                &path,
                |candidate| {
                    assert_eq!(candidate.path, path);
                    assert_eq!(candidate.hash, hash);
                    true
                },
                |setup| {
                    let cmd = setup.command(&system, |name| match name {
                        "TEMP" => Some(tmp.path().as_os_str().to_owned()),
                        "TMP" => Some("not-an-absolute-folder".into()),
                        "PATH" | "NMODM_SEAMLESS_TOKEN" | "YAFSML_CONFIG" => {
                            panic!("read a disallowed variable")
                        }
                        _ => None,
                    })?;
                    let exe = Path::new(cmd.get_program());
                    assert_ne!(exe, path);
                    assert_eq!(exe, setup.dir.join(NAME));
                    assert_eq!(cmd.get_current_dir(), Some(setup.dir.as_path()));
                    assert_eq!(cmd.get_args().count(), 0);
                    assert_eq!(files::checked_sha(exe, MAX_DOWNLOAD)?, hash);
                    assert!(setup.dir.starts_with(tmp.path().join(".nmodm-downloads")));
                    let environment: std::collections::BTreeMap<_, _> = cmd
                        .get_envs()
                        .map(|(k, v)| {
                            (
                                k.to_string_lossy().to_ascii_uppercase(),
                                Path::new(v.unwrap()),
                            )
                        })
                        .collect();
                    assert_eq!(environment.len(), 4);
                    assert_eq!(environment["PATH"], system);
                    assert_eq!(environment["TEMP"], tmp.path());
                    assert_eq!(environment["SYSTEMROOT"], system.parent().unwrap());
                    assert_eq!(environment["WINDIR"], system.parent().unwrap());
                    #[cfg(windows)]
                    {
                        assert!(fs::write(exe, b"changed").is_err());
                        assert!(fs::rename(&setup.dir, tmp.path().join("moved")).is_err());
                    }
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(outcome, json!({"success":true, "submitted":true}));
        assert!(
            choices
                .run(tmp.path(), &path, no_dialog, no_launch)
                .is_err()
        );
        assert_eq!(files::checked_sha(&path, MAX_DOWNLOAD).unwrap(), hash);
        assert_eq!(fs::read(unrelated).unwrap(), b"unrelated");
        assert_eq!(
            fs::read_dir(tmp.path().join(".nmodm-downloads"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn unexpected_sidecars_or_submission_failure_do_not_succeed_or_delete_other_files() {
        let (tmp, path, hash) = fixture();
        let choices = Choices::new();
        choices.select(Some((&path, &hash)));
        let mut extra = PathBuf::new();
        let result = choices.run(
            tmp.path(),
            &path,
            |_| true,
            |setup| {
                extra = setup.dir.join("unexpected.dll");
                fs::write(&extra, b"unrelated").unwrap();
                submit_with(setup, || -> io::Result<fn()> {
                    panic!("unexpected launch")
                })
            },
        );
        assert_eq!(result.unwrap_err(), MANUAL);
        assert_eq!(fs::read(&extra).unwrap(), b"unrelated");
        assert!(!extra.with_file_name(NAME).exists());
        choices.select(Some((&path, &hash)));
        let failed = choices.run(tmp.path(), &path, |_| true, |_| Err(MANUAL.into()));
        assert_eq!(failed.unwrap_err(), MANUAL);
        assert!(
            choices
                .run(tmp.path(), &path, no_dialog, no_launch)
                .is_err()
        );
    }

    #[test]
    fn simulated_windows_errors_return_without_retry_or_elevation() {
        let (tmp, path, hash) = fixture();
        let choices = Choices::new();
        for code in [5, 740] {
            choices.select(Some((&path, &hash)));
            let result = choices.run(
                tmp.path(),
                &path,
                |_| true,
                |setup| {
                    submit_with(setup, move || -> io::Result<fn()> {
                        Err(io::Error::from_raw_os_error(code))
                    })
                },
            );
            let error = result.unwrap_err();
            assert_eq!(error.contains("elevation"), code == 740);
            assert!(
                choices
                    .run(tmp.path(), &path, no_dialog, no_launch)
                    .is_err()
            );
            assert_eq!(
                fs::read_dir(tmp.path().join(".nmodm-downloads"))
                    .unwrap()
                    .count(),
                0
            );
        }
    }

    #[test]
    fn submitted_does_not_wait_for_completion_or_release_the_running_copy() {
        use std::sync::mpsc::channel;
        let (tmp, path, hash) = fixture();
        let choices = Choices::new();
        choices.select(Some((&path, &hash)));
        let (finish, wait) = channel();
        let mut stage = PathBuf::new();
        let result = choices
            .run(
                tmp.path(),
                &path,
                |_| true,
                |setup| {
                    stage = setup.dir.clone();
                    submit_with(setup, move || {
                        Ok(move || {
                            wait.recv_timeout(Duration::from_secs(5))
                                .expect("submission must return first");
                        })
                    })
                },
            )
            .unwrap();
        assert_eq!(result, json!({"success":true,"submitted":true}));
        assert!(stage.join(NAME).is_file());
        finish.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while stage.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!stage.exists());
        assert!(path.exists());
    }

    #[test]
    fn dispatch_rejects_unauthorized_paths_arguments_and_indirect_channels() {
        let tmp = tempfile::tempdir().unwrap();
        let dispatch = |channel, args: &[Value]| {
            crate::dispatch(tmp.path(), tmp.path(), channel, args, &mut |_, _| {
                panic!("unexpected event")
            })
        };
        for args in [
            vec![],
            vec![json!("unknown.exe")],
            vec![json!(false)],
            vec![json!("unknown.exe"), json!("additional")],
        ] {
            let out = dispatch("me3:run-installer", &args).unwrap();
            assert_eq!(out["success"], false);
            assert!(out["submitted"].is_null());
        }
        assert!(
            dispatch(
                "game:manager",
                &[json!("me3:run-installer"), json!("unknown.exe")]
            )
            .is_err()
        );
    }
}
