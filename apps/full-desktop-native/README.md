# Native Desktop (Slint)

Native desktop candidate: Rust / Slint 1.19.0, Winit and Skia software rendering.
The Full host, broker, authorization and job ownership remain unchanged. No
WebView or JavaScript UI runtime is used by this executable.

## Build and launch

```powershell
$env:SLINT_STYLE = 'fluent'
cargo build --locked --release --manifest-path apps/full-desktop-native/Cargo.toml
cargo test --locked --release --manifest-path apps/full-desktop-native/Cargo.toml
node scripts/full-packaging/pack.mjs --output .workspace/native-candidate --version 1.9.0-native.1 --mode gui --binary apps/full-desktop-native/target/release/chat-relay-full-desktop.exe --guiRenderer slint-skia-software
```

The binary requires the authenticated Full broker (do not launch it directly
for production). On Windows double-click `start-chat-relay.vbs` or invoke it
with `wscript.exe start-chat-relay.vbs`. The default starts
`npx --yes @anusornneal/chat-relay@latest remote --full`. The ordinary
`npx @anusornneal/chat-relay@latest remote` remains Lite with its interactive
TUI; `remote --full --headless` starts Full without a GUI. For a local
unpublished candidate, pass the supported Node executable, actual
`npx-cli.js` path, and the local npm tarball as three arguments. This launcher
does not open a separate terminal; it launches Full in its background
handoff mode and shows a message box on nonzero exit. CLI diagnostics still
support an intentionally opened terminal via `remote --full --plain`.
The native executable uses the Windows GUI subsystem, while Full GUI Core
children are created with `windowsHide: true`.

## Verification

```powershell
node scripts/full-packaging/slint-smoke.mjs apps/full-desktop-native/target/release/chat-relay-full-desktop.exe .workspace/native-slint-qa
```

Fixture exercises actual Windows UI and authenticated IPC: Thai title,
a session-free activity timeline, read-only per-call changes and diff, bounded
inline terminal output, close to tray, no hidden snapshot polling, event-triggered reopen, authorization
denial and explicitly confirmed Quit. The release binary was tested on
Windows with RTSS and MSI Afterburner running. Private memory in r2:
65,433,600 bytes open and 62,881,792 bytes in tray. This is one process
and one fixture, not total Agent tree memory or a long-term soak.

The native UI is a first candidate, not a claim of full REL-61 visual parity:
diff is a selectable read-only text view, and native typography, text-input/IME, clipboard, keyboard,
layout and cross-platform QA still require broader validation. The legacy
Tauri package path remains available as rollback; the regular release
matrix is not switched until native cross-platform qualification. No
public release is implied.

Slint is used under the Royalty-free Desktop, Mobile, and Web Applications
License 2.0, with the built-in AboutSlint attribution available from the
top-level About control. See https://slint.dev/agreements/ and
https://github.com/slint-ui/slint/blob/master/LICENSES/LicenseRef-Slint-Royalty-free-2.0.md.
