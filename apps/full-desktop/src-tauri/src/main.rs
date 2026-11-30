#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod lifecycle;
mod webview;
fn main() {
    webview::run();
}
