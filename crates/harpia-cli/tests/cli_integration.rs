use std::process::Command;

#[test]
fn cli_info_json_and_channel_isolation_work_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_harpia");

    let info_out = Command::new(bin)
        .args(["info", "--json"])
        .env("HARPIA_CHANNEL", "preview")
        .output();
    assert!(info_out.is_ok());
    if let Ok(out) = info_out {
        assert!(out.status.success());
        let parsed = serde_json::from_slice::<serde_json::Value>(&out.stdout);
        assert!(parsed.is_ok());
        if let Ok(json) = parsed {
            assert_eq!(json["channel"], "preview");
            assert_eq!(json["identifier"], "dev.getharpia.preview");
            assert_eq!(json["protocolVersion"], 1);
        }
    }

    // Negative control: invalid channel exits non-zero
    let bad_channel = Command::new(bin)
        .args(["channel", "--channel", "nonexistent"])
        .output();
    assert!(bad_channel.is_ok());
    if let Ok(out) = bad_channel {
        assert!(!out.status.success());
    }

    // Local ping succeeds with echo
    let ping_out = Command::new(bin)
        .args(["ping", "--message", "cli-it"])
        .output();
    assert!(ping_out.is_ok());
    if let Ok(out) = ping_out {
        assert!(out.status.success());
        let parsed = serde_json::from_slice::<serde_json::Value>(&out.stdout);
        assert!(parsed.is_ok());
        if let Ok(json) = parsed {
            assert_eq!(json["ok"], true);
            assert_eq!(json["result"]["echo"], "cli-it");
        }
    }
}
