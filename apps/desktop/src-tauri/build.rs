use std::fs;
use std::path::{Path, PathBuf};

const PLACEHOLDER_MARKER: &[u8] =
    b"#!/bin/sh\n# HARPIA_DEV_SIDECAR_PLACEHOLDER\necho 'harpia sidecar placeholder' >&2\nexit 1\n";

fn ensure_sidecar_for_build() {
    let Ok(target) = std::env::var("TARGET") else {
        return;
    };
    let ext = if target.contains("windows") {
        ".exe"
    } else {
        ""
    };
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_owned()));
    let sidecar_names = ["harpia", "harpia-preview-cli"];
    let built = find_built_cli_in_target(ext);

    for base_name in sidecar_names {
        let sidecar = manifest_dir
            .join("binaries")
            .join(format!("{base_name}-{target}{ext}"));

        if sidecar.is_file() {
            continue;
        }

        if std::env::var("HARPIA_REQUIRE_SIDECAR").as_deref() == Ok("1") {
            // Release/channel builds must fail closed if the real sidecar was not staged.
            continue;
        }

        if let Some(parent) = sidecar.parent() {
            let _ = fs::create_dir_all(parent);
        }

        // Reuse an already compiled harpia CLI binary in the same Cargo target profile if present.
        if let Some(ref built_path) = built
            && fs::copy(built_path, &sidecar).is_ok()
        {
            continue;
        }

        // Fall back to a dev/test placeholder so cargo check/clippy/test succeed without pre-staging.
        if fs::write(&sidecar, PLACEHOLDER_MARKER).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o755));
            }
        }
    }
}

fn find_built_cli_in_target(ext: &str) -> Option<PathBuf> {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").ok()?);
    // OUT_DIR is <target>[/<triple>]/<profile>/build/<pkg>-<hash>/out
    let profile_dir = out_dir.ancestors().nth(3)?;
    let candidate = profile_dir.join(format!("harpia{ext}"));
    if Path::new(&candidate).is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=HARPIA_REQUIRE_SIDECAR");
    ensure_sidecar_for_build();
    tauri_build::build();
}
