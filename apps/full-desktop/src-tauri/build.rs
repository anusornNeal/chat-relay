fn main() {
    #[cfg(not(windows))]
    tauri_build::build();
}
