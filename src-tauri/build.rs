fn main() {
    println!("cargo:rerun-if-changed=windows-app-manifest.xml");
    let windows = tauri_build::WindowsAttributes::new()
        .app_manifest(include_str!("windows-app-manifest.xml"));
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("Failed to prepare Tauri application resources");
    // tauri-winres links this resource only into binary targets. The unit
    // test harness uses the same WebView2 imports, including Comctl32 v6.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        let out = std::env::var("OUT_DIR").expect("Cargo build output");
        println!("cargo:rustc-link-search=native={out}");
        // Have the MSVC linker derive build identifiers from inputs, so a
        // clean rebuild can be compared to the unsigned release byte-for-byte.
        if std::env::var("PROFILE").as_deref() == Ok("release") {
            println!("cargo:rustc-link-arg-bin=nmodm=/Brepro");
        }
    }
}
