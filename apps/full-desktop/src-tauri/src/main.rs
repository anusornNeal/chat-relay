#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(windows)]
mod native_windows;
#[cfg(not(windows))]
mod webview;
fn main() {
    #[cfg(windows)]
    native_windows::run();
    #[cfg(not(windows))]
    webview::run();
}
