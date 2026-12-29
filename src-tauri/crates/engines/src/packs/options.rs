//! Bind only typed, portable options to a multiplayer comparison. Never hash
//! raw arguments, user paths, save names, log settings or the entire INI.
use super::Effective;
use crate::{files, Engine, Result};
use std::collections::BTreeMap;

impl Effective {
    pub fn capture_options(&mut self, engine: Engine, args: &[String]) -> Result<()> {
        let mut switches = BTreeMap::<&str, u32>::new();
        let mut online = self.start_online.unwrap_or(false);
        let mut mem_patch = self.mem_patch.unwrap_or(true);
        let invalid = "Invalid engine option / 引擎设置无效";
        match engine {
            Engine::Me3 => {
                // ME3 0.14 merges CLI over profile and game options. At this
                // point the supported TOML overrides are explicit arguments.
                let mut boost = true;
                let mut skip = true;
                let mut heap = self.mem_patch_heap_size;
                for arg in args {
                    let (key, value) = arg.split_once('=').unwrap_or((arg, "true"));
                    match key {
                        "--show-logos" => skip = value == "false",
                        "--no-boot-boost" => boost = value == "false",
                        "--no-mem-patch" => mem_patch = value == "false",
                        "--online" => online = value == "true",
                        "--heap-size" => heap = Some(value.parse().map_err(|_| invalid)?),
                        _ => {}
                    }
                }
                switches.insert("skip_intro", skip.into());
                switches.insert("boot_boost", boost.into());
                if let Some(size) = heap {
                    switches.insert("patch_mem_heap_size", size);
                }
            }
            Engine::Yafsml => {
                // Normalize omitted keys to YAFSML 0.11's config.c defaults.
                // The INI importer has already canonicalized booleans and sizes.
                for (name, default) in [
                    ("skip_intro", 1),
                    ("prevent_regulation_save_write", 1),
                    ("patch_mem", 1),
                    ("patch_mem_dedicated_heap", 1),
                    ("patch_mem_heap_size", 0),
                    ("boot_boost", 1),
                    ("enable_ime", 0),
                ] {
                    let value = self
                        .patch
                        .get(name)
                        .map(|s| s.parse::<u32>())
                        .transpose()
                        .map_err(|_| invalid)?
                        .unwrap_or(default);
                    switches.insert(name, value);
                }
                mem_patch = switches["patch_mem"] != 0;
                let affinity = self
                    .tweak
                    .get("cpu_affinity")
                    .map(|s| s.parse::<u32>())
                    .transpose()
                    .map_err(|_| invalid)?
                    .unwrap_or_default();
                switches.insert("cpu_affinity", affinity);
            }
        }
        self.start_online = Some(online);
        self.mem_patch = Some(mem_patch);
        switches.insert("start_online", online.into());
        switches.insert("patch_mem", mem_patch.into());
        let serialized = serde_json::to_vec(&switches).map_err(|_| invalid)?;
        self.launch_digest = files::digest(&serialized);
        Ok(())
    }
}
