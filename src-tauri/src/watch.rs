//! Single active view subscription. Messages are invalidations, never paths.
//! Keep the periodic renderer stamp fallback for unsupported file systems.
use crate::events::Events;
use crate::{games::Profile, storage::*};
use anyhow::Result;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;
use std::{
    collections::HashSet,
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct InventoryWatch(Mutex<Option<(String, RecommendedWatcher)>>);

impl InventoryWatch {
    pub fn reset(&self) {
        let previous = self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(previous);
    }
    pub fn stop(&self, token: &str) {
        let mut watch = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if watch.as_ref().is_some_and(|(current, _)| current == token) {
            *watch = None
        }
    }
    pub fn start(&self, events: &Events, p: &Profile, token: &str) -> Result<bool> {
        uid(token)?;
        let mut dirs = HashSet::new();
        let mut files = vec![p.path.clone(), p.index_file()];
        if !p.managed() {
            files.extend([p.state_file(), p.registry_file()])
        }
        for file in &files {
            safe(file)?;
            if let Some(parent) = file.parent()
                && parent.is_dir()
                && parent != p.mods
            {
                dirs.insert(parent.to_owned());
            }
        }
        if !exists(&p.mods)? {
            return Ok(false);
        }
        let events = events.clone();
        let id = token.to_owned();
        let mods = p.mods.clone();
        let mut recent = None;
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
            if let Ok(e) = event {
                if matches!(e.kind, EventKind::Access(_)) {
                    return;
                }
                if !e.paths.iter().any(|f| {
                    files.iter().any(|doc| same(doc, f))
                        || f.strip_prefix(&mods).is_ok_and(|s| {
                            !s.components()
                                .any(|n| n.as_os_str().to_string_lossy().starts_with('.'))
                        })
                }) {
                    return;
                }
            }
            // A burst from one archive should not starve the app's IPC queue.
            if recent.is_some_and(|last: Instant| last.elapsed() < Duration::from_millis(60)) {
                return;
            }
            recent = Some(Instant::now());
            let _ = events.emit("inventory:change", json!([id, true]));
        })?;
        watcher.watch(&p.mods, RecursiveMode::Recursive)?;
        for dir in dirs {
            watcher.watch(&dir, RecursiveMode::NonRecursive)?
        }
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((token.to_owned(), watcher));
        Ok(true)
    }
}
