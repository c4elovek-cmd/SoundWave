fn main() {
    println!("cargo:rerun-if-env-changed=SOUNDWAVE_APP_VERSION");
    println!("cargo:rerun-if-changed=../../../payload/soundwave.exe");
    println!("cargo:rerun-if-changed=../../../payload/uninstall.exe");

    let version = std::env::var("SOUNDWAVE_APP_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
    println!("cargo:rustc-env=SW_VERSION={version}");

    tauri_build::build();
}
