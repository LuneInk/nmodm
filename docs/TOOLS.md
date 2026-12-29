# Native tool management

The Tauri host calls nmodm-tools from a blocking worker. Route download:cancel outside the data-operation lock. Progress arrives on download:progress with the existing taskId, filename, downloaded, total, percent, speed, status and error fields. A zero total means that the server did not supply a length. Completion is reported only after verification and publication.

## Check system

Select **Tools → Check system** to see Windows registration markers, resolved tool paths, and a snapshot of matching processes. Only the known executable names of the five supported titles and related tools appear. The check makes no changes and does not return process IDs, arguments or image paths. An inaccessible snapshot is reported separately from a search with no matches. Open the dialog again for a fresh reading.

Names alone cannot establish which installation is running. Launch, restore and update checks take new snapshots and use a pinned game path when applicable. The log panel can request a stop only for a loader the manager started and still holds. It cannot stop arbitrary processes shown by this check.

## Which executable is selected

- Auto uses an intact, manager-downloaded portable update if one is active. Otherwise the engine planner uses the offline ME3 bundle.
- Portable also recognizes the original me3p/bin installation. Full checks the Windows ME3 uninstall registration in both registry views and then the standard per-user Programs folder. Custom uses the local me3.exe chosen in manager settings. Missing dependencies are reported before launch.
- Status reads manifests and local metadata without running the detected executables. A preexisting installation without version metadata can therefore have an unknown version. Explicitly selecting bundled ME3 in a game profile keeps the shipped version available independently of the global source.
- A custom selection is bound to its path and all three file digests in .nmodm/custom-me3.json. Legacy selections and changed executables require reselection in Settings. A saved custom path is ignored while Auto, Full or Portable is selected.
- EasyTier uses a verified active release or the legacy ESR folder. Downloads retain Core, CLI and the matching runtime components from the official archive. The updater never starts a network, registers a driver, changes the firewall or installs a service.

## Sources and integrity

Only the [ME3 releases](https://github.com/garyttierney/me3/releases) and [EasyTier releases](https://github.com/EasyTier/EasyTier/releases) supply binaries. [GitHub's release API](https://docs.github.com/en/rest/releases/assets) supplies SHA-256 digests. If unauthenticated API access is rate-limited, the client can use the official release page and its per-asset digest. Downloads without SHA-256 are refused. The client generates all release URLs, limits redirects to GitHub download hosts over HTTPS and never requests a GitHub token. The configured [Nmodm repository](https://github.com/LuneInk/nmodm/releases) is queried for release metadata only. A missing public release produces an unavailable status.

Only manifest-listed files can be written into version directories. Archive names never become destination paths. The active pointer is me3p/.nmodm-active.json or ESR/.nmodm-active.json and the version data is under the corresponding .nmodm-releases directory. SHA-256 checks run again on subsequent lookups. Keep the portable root in a trusted, non-shared local folder. Local metadata does not provide a publisher signature or protect against someone who can modify both the application and the metadata.

A failed update leaves the previous active pointer intact. Redownloading a damaged release uses a fresh directory and preserves the damaged copy. Existing game profiles, ESR configuration and bundled resources are left alone. Cancellation is cooperative during network transfers, verification and extraction. A pending network read may finish or time out before the worker exits. An interrupted transfer can resume from .nmodm-downloads only for the same expected digest. The cleanup button removes known, inactive partial downloads there.

## Manual actions

The Windows installer is downloaded and verified independently. The native app can open its containing folder after confirmation. A locally chosen installer must match the pinned ME3 0.14.0 digest or the latest official installer digest. The app checks the file again before opening the folder. The separate Run action accepts only a recent verified selection. A second native dialog must be approved, after which Rust rechecks the file, prepares a verified copy in a dedicated directory, and submits it without arguments. Cancellation, another selection, or a window reload invalidates the previous selection. The UI reports submission only. Windows or the installer may prompt independently. The app does not force elevation or run uninstall strings. The full-version removal action opens Windows Installed apps. The VC++ action opens the [Microsoft runtime page](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist).

## Nexus and community access

The disconnected panel opens the current game's Nexus catalog or a specific files page by Mod ID or full HTTPS link. The native host rejects a link for another game before opening the browser. Browser downloads can be dropped into Local Mods or installed from the watched folder without connecting an account to the manager. The desktop does not register an `nxm://` handler.

Browser sign-in requires an application identifier registered for this app. Set `NMODM_NEXUS_APPLICATION` for the process before startup. Without it the desktop offers a personal key instead. Rust owns the short-lived WebSocket exchange and opens the authorization page in the browser. The sign-in window is three minutes. Cancellation, expiry and failed validation discard the pending connection.

Connecting a personal Nexus API key first validates it in the native process. The webview receives a short-lived request identifier, the display name and membership status. Only a confirmed connection can replace a session. Cancelling a reconnect, an invalid response or a failed disk replacement leaves the previous session available. The validation request may finish after cancellation, but its result is discarded.

Session-only connections leave any earlier saved credentials on disk for the next startup. Remembered connections use the current Windows user's DPAPI protection in `nexus-account-v2.dpapi`. If Windows cannot decrypt that file, reconnect for this session, retry under the original Windows account or explicitly replace the saved credentials. Signing out removes only the native credential record. The app does not open or import the legacy `nexus.account` file.

Connected users can search by name, link or ID. Standard accounts use the browser. Premium users can request an API download up to 384 MiB. The native host checks membership and the file listing again before requesting a direct link. Larger supported ZIP, 7z and RAR files up to 16 GiB stay visible for browser download. A rounded size in KiB can guide the download route and appears with an approximation sign. Only exact byte counts are used for matching. Select a direct installation target on the file list, or choose the destination for a browser download separately under Downloads. The vault still enforces its own member and expanded size limits.

A tracked browser download is scoped to a game and Mod root. Matching considers the filename, start time and expected byte count when Nexus provides it. A browser-added suffix such as ` (1)` is ignored. A size mismatch blocks installation from Downloads until the file is complete or the user cancels tracking. Cancelling the install preserves the pending record. Confirmation and a successful install save the source metadata. A size match alone cannot establish file authenticity.

For public distribution, follow the [Nexus API registration process](https://help.nexusmods.com/article/114-api-acceptable-use-policy) and [official SSO integration](https://github.com/Nexus-Mods/sso-integration-demo). Use the application's own registration. Personal API keys are for development testing and personal use. The [official download API](https://github.com/Nexus-Mods/node-nexus-api/blob/master/docs/classes/_nexus_.nexus.md#getdownloadurls) documents website-issued download authorization.

Only one Nexus update check can run at a time across games. Startup first checks the saved preference and the account session, then visits the active Mod directory of each visible game. It skips offline, missing or busy directories and rechecks the session and selected profile before publishing metadata. Automatic checks skip inferred links and records checked within the last hour. Each game pass queries at most four distinct Mod IDs and stops starting requests after two seconds. A request already in progress has its own two-second timeout. A large library may need several runs. Use the manual check for a complete pass.

Manual checks allow eight seconds per request. The worker polls cancellation during requests and between chunks. Cancelling discards all staged results without starting another request or writing version metadata. Cancellation closes when the progress dialog reaches “Applying changes”. The app checks each binding again before writing and skips any that changed during the lookup. A connection failure, authentication error, quota limit or server outage stops the batch before it writes changes.

The [public community catalog](https://github.com/me3-manager/me3-profiles) is cached in memory for ten minutes. A failed refresh marks retained entries as stale. Imports only accept profile text matching the selected file, size and Git blob ID in the inspected revision. Community scripts are never executed.

## Optional Nightreign services

Player search sends the submitted name or Steam ID to the third-party NightreignGG service. The save-location picker extracts a valid numeric folder name locally. Opening a tab does not submit the query.

The separate SeamlessCoop updater is disabled without a valid `NMODM_SEAMLESS_TOKEN` from the service operator. Supply it to the app process only. Do not store it in a launcher, feedback report or shared folder. The host reads and removes it from its process environment at startup. The fixed HTTPS service must be trusted by the operator. Redirects are refused. Check, inspect the proposed version and target, and confirm to install. The offer expires in ten minutes and can be used once. Local changes or a new version invalidate it. Publication uses the existing Mod vault and retains the previous version and local settings. The archive digest is checked when supplied and always recorded locally. A digest supplied by the same server is not an independent publisher signature.

## Verification

From the repository root, run the following commands. The optional last one requires network access and downloads official files into a new temporary directory without launching them.

~~~powershell
cargo test --manifest-path src-tauri/crates/tools/Cargo.toml --locked
cargo test --manifest-path src-tauri/crates/community/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/crates/tools/Cargo.toml --locked --all-targets -- -D warnings
cargo clippy --manifest-path src-tauri/crates/community/Cargo.toml --locked --all-targets -- -D warnings
cargo run --manifest-path src-tauri/crates/tools/Cargo.toml --locked --example check_sources
~~~
