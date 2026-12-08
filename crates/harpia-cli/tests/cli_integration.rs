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

    let bad_channel = Command::new(bin)
        .args(["channel", "--channel", "nonexistent"])
        .output();
    assert!(bad_channel.is_ok());
    if let Ok(out) = bad_channel {
        assert!(!out.status.success());
    }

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

#[test]
fn cli_project_and_worktree_lifecycle_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_harpia");
    let base = std::env::temp_dir().join(format!("harpia-cli-e2e-{}", std::process::id()));
    let repo = base.join("repo");
    let instance_dir = base.join("instance");
    let _ = std::fs::remove_dir_all(&base);
    let _ = std::fs::create_dir_all(&repo);

    assert!(
        Command::new("git")
            .current_dir(&repo)
            .args(["init", "-b", "main"])
            .output()
            .is_ok_and(|o| o.status.success())
    );
    let _ = Command::new("git")
        .current_dir(&repo)
        .args(["config", "user.email", "test@getharpia.dev"])
        .output();
    let _ = Command::new("git")
        .current_dir(&repo)
        .args(["config", "user.name", "Harpia Test"])
        .output();
    let _ = std::fs::write(repo.join("README.md"), "# cli test\n");
    let _ = Command::new("git")
        .current_dir(&repo)
        .args(["add", "README.md"])
        .output();
    assert!(
        Command::new("git")
            .current_dir(&repo)
            .args(["commit", "-m", "init"])
            .output()
            .is_ok_and(|o| o.status.success())
    );

    let run = |args: &[&str]| {
        Command::new(bin)
            .args(args)
            .env("HARPIA_CHANNEL", "dev")
            .env("HARPIA_DEV_INSTANCE_DIR", &instance_dir)
            .output()
    };

    // Add project
    let add_out = run(&["project", "add", &repo.display().to_string()]);
    assert!(add_out.is_ok());
    let Ok(add) = add_out else { return };
    assert!(add.status.success());
    let proj_json = serde_json::from_slice::<serde_json::Value>(&add.stdout);
    assert!(proj_json.is_ok());
    let Ok(proj) = proj_json else { return };
    let project_id = proj["id"].as_str().unwrap_or("").to_owned();
    assert!(!project_id.is_empty());

    // Create worktree
    let create_out = run(&[
        "worktree",
        "create",
        "--project-id",
        &project_id,
        "cli-wt",
        "--branch",
        "feat/cli-wt",
    ]);
    assert!(create_out.is_ok());
    let Ok(cr) = create_out else { return };
    assert!(cr.status.success());
    let ws_json = serde_json::from_slice::<serde_json::Value>(&cr.stdout);
    assert!(ws_json.is_ok());
    let Ok(ws) = ws_json else { return };
    let ws_id = ws["id"].as_str().unwrap_or("").to_owned();
    let ws_path = ws["path"].as_str().unwrap_or("").to_owned();

    // Dirty the worktree, verify status reports dirty, rm without --force fails, rm --force succeeds
    let _ = std::fs::write(std::path::Path::new(&ws_path).join("dirty.txt"), "x");
    let st_out = run(&["worktree", "status", &ws_id]);
    assert!(st_out.is_ok());
    if let Ok(st) = st_out {
        assert!(st.status.success());
        let st_json = serde_json::from_slice::<serde_json::Value>(&st.stdout);
        assert!(st_json.is_ok_and(|j| j["dirty"] == true));
    }

    assert!(run(&["worktree", "archive", &ws_id]).is_ok_and(|o| o.status.success()));
    assert!(run(&["worktree", "restore", &ws_id]).is_ok_and(|o| o.status.success()));
    assert!(run(&["worktree", "rm", &ws_id]).is_ok_and(|o| !o.status.success()));
    assert!(run(&["worktree", "rm", &ws_id, "--force"]).is_ok_and(|o| o.status.success()));
    assert!(run(&["project", "rm", &project_id]).is_ok_and(|o| o.status.success()));
    assert!(run(&["project", "rm", &project_id]).is_ok_and(|o| !o.status.success()));

    let _ = std::fs::remove_dir_all(&base);
}
