//! Opt-in public checks only. No account, API key or executable is used.
use nmodm_community::{Context, dispatch};
use serde_json::json;

fn main() -> Result<(), String> {
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let root = tmp.path();
    for game in [
        "eldenring",
        "darksouls3",
        "sekiro",
        "nightreign",
        "armoredcore6",
    ] {
        let ctx = Context {
            root,
            workspace: root,
            mods: root,
            profile_game: game,
            domain: game,
            installed: &[],
            has_downloads: false,
        };
        let catalog = dispatch(&ctx, &[json!("community")])?;
        let entries = catalog["entries"].as_array().ok_or("Missing catalog")?;
        if let Some(first) = entries.first() {
            let imported = dispatch(
                &ctx,
                &[
                    json!("community-import"),
                    first["file"].clone(),
                    catalog["revision"].clone(),
                ],
            )?;
            assert!(imported["text"].as_str().is_some_and(|s| !s.is_empty()));
            println!(
                "{game}: {} entries, verified {} bytes",
                entries.len(),
                first["size"]
            );
        } else {
            println!("{game}: no profiles published")
        }
    }
    assert!(std::fs::read_dir(root).unwrap().next().is_none());
    Ok(())
}
