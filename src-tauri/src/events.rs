//! Deliver notifications to the current top-level document. WebView2 discards
//! the old document's message listener at navigation. No callback IDs are
//! retained across reloads and outgoing data is never evaluated as script.
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use tauri::WebviewWindow;
use windows_core::HSTRING;

#[derive(Clone, Default)]
pub(crate) struct Events(Arc<OnceLock<WebviewWindow>>);

fn packet(name: &str, payload: Value) -> String {
    json!({ "nmodm": 1, "event": name, "payload": payload }).to_string()
}

impl Events {
    pub(crate) fn attach(&self, window: WebviewWindow) {
        let _ = self.0.set(window);
    }

    pub(crate) fn window(&self) -> Option<&WebviewWindow> {
        self.0.get()
    }

    pub(crate) fn emit(&self, name: &str, payload: Value) -> tauri::Result<()> {
        let Some(window) = self.window() else {
            return Ok(());
        };
        let message = packet(name, payload);
        window.with_webview(move |platform| {
            // SAFETY: Tauri runs this closure on the WebView2 UI thread.
            // Controller and core are live for the call. No COM pointer
            // leaves this scope, and HSTRING owns the UTF-16 input.
            unsafe {
                if let Ok(core) = platform.controller().CoreWebView2() {
                    let _ = core.PostWebMessageAsJson(&HSTRING::from(message));
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notifications_are_structured_data_even_with_script_like_file_names() {
        let input = json!([{"name": "中文\\\n');alert(1);//\u{2028}</script>\0", "count":4}]);
        let data: Value = serde_json::from_str(&packet("backup:progress", input.clone())).unwrap();
        assert_eq!(
            data,
            json!({"nmodm":1, "event":"backup:progress", "payload":input})
        );
    }

    #[test]
    fn no_callback_is_required_before_the_window_is_attached() {
        let events = Events::default();
        events.clone().emit("inventory:change", json!([])).unwrap();
        assert!(events.window().is_none());
    }
}
