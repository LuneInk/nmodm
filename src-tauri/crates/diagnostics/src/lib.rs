//! Read-only checks, portable compatibility manifests and reversible fault isolation.
//! The host supplies a *trusted* snapshot. Never forward a renderer-supplied Context.
mod checks;
mod files;
mod graph;
mod history;
mod manifest;
mod model;
pub use nmodm_order::{
    me3_order, me3_order_issues, order_issues, stable_order, validate_order, OrderIssue,
};
mod trials;
mod zip_assets;

use model::Context;
use serde_json::{json, Value};
use std::path::Path;

/// The only write is an explicit host-only "record" after successful process creation.
pub fn dispatch(root: &Path, request: Value) -> Result<Value, String> {
    let ctx = Context::parse(&request["context"])?;
    let payload = &request["payload"];
    match request["action"].as_str() {
        Some("preflight") => checks::run(root, &ctx, false),
        Some("review") => checks::run(root, &ctx, true),
        Some("record") => history::record(root, &ctx, payload),
        Some("manifest") => manifest::export(&ctx),
        Some("compare") => manifest::compare(&ctx, payload),
        Some("bisect") => trials::run(&ctx, payload),
        _ => Err("Unknown diagnostic action / 未知诊断操作".into()),
    }
}

/// Host-side gate for a trial launch. Filter the current saved plan only after this succeeds.
pub fn verify_trial(context: &Value, selection: &Value) -> Result<(), String> {
    let ctx = Context::parse(context)?;
    let authority = trials::run(
        &ctx,
        &json!({
            "fingerprint": selection["fingerprint"], "answers": selection["answers"]
        }),
    )?;
    if authority["selection"].is_null() || authority["selection"] != *selection {
        return Err("Trial plan changed. Restart diagnosis. / 试运行方案已变更，请重新排障".into());
    }
    Ok(())
}
