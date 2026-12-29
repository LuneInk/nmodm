//! Optional, read-only Windows prerequisites and locally managed tool paths.
//! Registry markers are hints, not a claim that a runtime will work.
use crate::storage::exists;
use serde_json::{Value, json};
use std::path::Path;

#[cfg(windows)]
fn registry_marker(key: &str, value: Option<&str>) -> bool {
    use winreg::{
        RegKey,
        enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY},
    };
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
    [KEY_WOW64_64KEY, KEY_WOW64_32KEY].iter().any(|view| {
        let Ok(sub) = machine.open_subkey_with_flags(key, KEY_READ | *view) else {
            return false;
        };
        match value {
            Some("Installed") => sub.get_value::<u32, _>("Installed").is_ok_and(|n| n == 1),
            Some("Release") => sub.get_value::<u32, _>("Release").is_ok_and(|n| n > 0),
            Some(name) => sub
                .get_value::<String, _>(name)
                .is_ok_and(|s| !s.trim().is_empty()),
            None => true,
        }
    })
}

#[cfg(not(windows))]
fn registry_marker(_: &str, _: Option<&str>) -> bool {
    false
}

pub fn status(en: bool) -> Value {
    let vc = registry_marker(
        r"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64",
        Some("Installed"),
    ) || registry_marker(
        r"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64",
        Some("Version"),
    );
    let dx = registry_marker(r"SOFTWARE\Microsoft\DirectX", None);
    let net = registry_marker(
        r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full",
        Some("Release"),
    );
    markers(vc, dx, net, en)
}
fn markers(vc: bool, dx: bool, net: bool, en: bool) -> Value {
    let details = [
        ("VC++ 2015–2022 x64", vc),
        ("DirectX", dx),
        (".NET Framework 4.x", net),
    ]
    .map(|(name, seen)| {
        format!(
            "{} · {}",
            name,
            match (en, seen) {
                (true, true) => "Detected",
                (true, false) => "Not detected",
                (false, true) => "已检测到",
                (false, false) => "未检测到",
            }
        )
    });
    json!({"vcredist":vc,"directx":dx,"dotnet":net,"details":details})
}

fn local_folder(root: &Path, name: &str) -> Option<String> {
    let p = root.join(name);
    (exists(&p).ok()? && p.is_dir()).then(|| p.to_string_lossy().into_owned())
}
pub fn software(root: &Path, probe: &Value) -> Value {
    let me3 = probe["selected"]
        .as_str()
        .map(Path::new)
        .filter(|file| exists(file).unwrap_or(false) && file.is_file());
    let tier = nmodm_tools::installed_easytier(root).ok().flatten();
    // Legacy directory indicators are for identification only. Do not
    // execute old programs, install files or change a game directory.
    json!({"me3Path":me3.and_then(Path::parent),"easyTierPath":tier.as_deref().and_then(Path::parent),
        "onlineFixPath":local_folder(root,"OnlineFix"),"eslPath":local_folder(root,"ESL")})
}

/// Read only the final directory name from an explicit selection. No save
/// gets opened, no general file permission is created and nothing is queried.
fn steam_id(folder: &Path) -> Option<&str> {
    if !exists(folder).ok()? || !folder.is_dir() {
        return None;
    }
    let name = folder.file_name()?.to_str()?;
    (name.len() == 17 && name.starts_with("76") && name.bytes().all(|v| v.is_ascii_digit()))
        .then_some(name)
}

pub fn locate_id(en: bool) -> Value {
    let mut picker = rfd::FileDialog::new().set_title(if en {
        "Select the save folder named after your Steam ID"
    } else {
        "选择以 Steam ID 命名的存档文件夹"
    });
    if let Some(base) = std::env::var_os("APPDATA").map(|v| Path::new(&v).join("Nightreign"))
        && exists(&base).unwrap_or(false)
        && base.is_dir()
    {
        picker = picker.set_directory(&base);
    }
    let Some(folder) = picker.pick_folder() else {
        return json!({"success":false,"cancelled":true});
    };
    match steam_id(&folder) {
        Some(id) => json!({"success":true,"steamId":id}),
        None => {
            json!({"success":false,"error":if en {"Select the folder named after a 17-digit Steam ID"} else {"请选择以 17 位 Steam ID 命名的存档文件夹"}})
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selection_uses_only_a_real_folder_name() -> std::io::Result<()> {
        let temp = tempfile::tempdir()?;
        let user = temp.path().join("76561198000000000");
        let file = temp.path().join("76561198000000001");
        std::fs::create_dir(&user)?;
        std::fs::write(&file, b"not a folder")?;
        assert_eq!(steam_id(&user), Some("76561198000000000"));
        assert_eq!(steam_id(&file), None);
        assert_eq!(steam_id(&temp.path().join("76561198000000002")), None);
        for leaf in [
            "7656119800000000",
            "765611980000000000",
            "ab561198000000000",
            "7656119800000000X",
            "77561198000000000",
            "child",
        ] {
            let dir = user.join(leaf);
            std::fs::create_dir(&dir)?;
            assert_eq!(steam_id(&dir), None);
        }
        Ok(())
    }
    #[test]
    fn marker_results_use_the_legacy_contract() {
        let info = markers(true, false, true, false);
        assert_eq!(info["vcredist"], true);
        assert_eq!(info["directx"], false);
        assert_eq!(info["dotnet"], true);
        assert!(info["details"][1].as_str().unwrap().contains("未检测到"));
        assert!(
            markers(false, false, false, true)["details"][2]
                .as_str()
                .unwrap()
                .ends_with("Not detected")
        );
    }
    #[test]
    fn missing_installations_do_not_create_data() {
        let home = tempfile::tempdir().unwrap();
        let paths = software(home.path(), &json!({"selected":null}));
        assert!(paths.as_object().unwrap().values().all(Value::is_null));
        assert_eq!(home.path().read_dir().unwrap().count(), 0);
    }
}
