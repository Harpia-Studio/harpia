use std::process::Command;
use std::sync::Arc;

use harpia_core::storage::ProfileStorage;
use harpia_core::workspaces::{WorkspaceError, WorkspaceManager};
use harpia_protocol::{AddProjectParams, CreateWorkspaceParams, ProjectKind};

fn init_temp_git_repo(dir: &std::path::Path) {
    let _ = std::fs::create_dir_all(dir.join("pkg-a"));
    let _ = std::fs::create_dir_all(dir.join("pkg-b"));
    let _ = std::fs::write(dir.join("pkg-a/a.txt"), "a\n");
    let _ = std::fs::write(dir.join("pkg-b/b.txt"), "b\n");
    let _ = std::fs::write(
        dir.join("harpia.yaml"),
        "setup: \"echo setup-ran > .setup-marker\"\narchive: \"echo archive-ran > .archive-marker\"\n",
    );

    assert!(
        Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .output()
            .is_ok_and(|o| o.status.success())
    );
    let _ = Command::new("git")
        .current_dir(dir)
        .args(["config", "user.email", "test@getharpia.dev"])
        .output();
    let _ = Command::new("git")
        .current_dir(dir)
        .args(["config", "user.name", "Harpia Test"])
        .output();
    let _ = Command::new("git")
        .current_dir(dir)
        .args(["add", "."])
        .output();
    assert!(
        Command::new("git")
            .current_dir(dir)
            .args(["commit", "-m", "initial commit"])
            .output()
            .is_ok_and(|o| o.status.success())
    );
}

#[test]
fn workspace_full_lifecycle_hooks_sparse_archive_restore_and_dirty_guard() {
    let base = std::env::temp_dir().join(format!("harpia-m1-it-{}", uuid::Uuid::new_v4()));
    let repo_dir = base.join("repo");
    let instance_dir = base.join("instance");
    init_temp_git_repo(&repo_dir);

    let storage = ProfileStorage::open(&instance_dir);
    assert!(storage.is_ok());
    let Ok(store) = storage else { return };
    let wm = WorkspaceManager::try_new(Arc::new(store), instance_dir.clone());
    assert!(wm.is_ok());
    let Ok(wm) = wm else { return };

    // 1. Add project auto-detects Git and creates Root workspace
    let project = wm.add_project(AddProjectParams {
        root_path: repo_dir.display().to_string(),
        name: Some("demo-repo".to_owned()),
        icon: None,
        group_name: None,
    });
    assert!(project.is_ok());
    let Ok(proj) = project else { return };
    assert_eq!(proj.kind, ProjectKind::Git);

    // 2. Create sparse-checkout worktree and verify setup hook + cone sparse paths
    let created = wm.create_workspace(CreateWorkspaceParams {
        project_id: proj.id.clone(),
        name: "sparse-task".to_owned(),
        branch: Some("feat/sparse".to_owned()),
        base_ref: Some("main".to_owned()),
        parent_workspace_id: None,
        emoji: None,
        sparse_paths: Some(vec!["pkg-a".to_owned()]),
        allow_hooks: Some(true),
    });
    assert!(created.is_ok(), "create_workspace failed: {created:?}");
    let Ok(ws) = created else { return };
    let ws_path = std::path::PathBuf::from(&ws.path);
    assert!(ws_path.join("pkg-a/a.txt").is_file());
    assert!(!ws_path.join("pkg-b/b.txt").exists());
    assert!(ws_path.join(".setup-marker").is_file());

    // 3. Sleep, archive, listDeleted, restore
    assert!(wm.set_sleeping(&ws.id, true).is_ok_and(|w| w.is_sleeping));
    assert!(wm.archive_workspace(&ws.id).is_ok_and(|w| w.is_archived));
    assert!(matches!(
        wm.list_deleted_workspaces().map(|l| l.len()),
        Ok(1)
    ));

    let space = wm.space_analysis();
    assert!(space.is_ok());
    if let Ok(rep) = space {
        assert!(rep.total_bytes > 0);
        assert!(rep.reclaimable_bytes > 0);
    }

    assert!(wm.restore_workspace(&ws.id).is_ok_and(|w| !w.is_archived));
    assert!(matches!(
        wm.list_deleted_workspaces().map(|l| l.len()),
        Ok(0)
    ));

    // 4. Negative controls: hooks do NOT execute without allow_hooks, root cannot be archived/deleted
    let no_hook_ws = wm.create_workspace(CreateWorkspaceParams {
        project_id: proj.id.clone(),
        name: "no-hook-task".to_owned(),
        branch: Some("feat/no-hook".to_owned()),
        base_ref: Some("main".to_owned()),
        parent_workspace_id: None,
        emoji: None,
        sparse_paths: None,
        allow_hooks: Some(false),
    });
    assert!(no_hook_ws.is_ok());
    if let Ok(nh) = no_hook_ws {
        assert!(
            !std::path::PathBuf::from(&nh.path)
                .join(".setup-marker")
                .exists()
        );
        assert!(
            wm.delete_workspace_permanent(&nh.id, false)
                .is_ok_and(|ok| ok)
        );
    }

    let root_ws = wm
        .list_workspaces(false)
        .ok()
        .and_then(|list| list.into_iter().find(|w| w.path == proj.root_path));
    assert!(root_ws.is_some());
    if let Some(root) = root_ws {
        assert!(matches!(
            wm.archive_workspace(&root.id),
            Err(WorkspaceError::CannotModifyRootWorkspace(_))
        ));
        assert!(matches!(
            wm.delete_workspace_permanent(&root.id, true),
            Err(WorkspaceError::CannotModifyRootWorkspace(_))
        ));
    }

    // 5. Dirty guard blocks permanent delete unless force=true (.setup-marker makes it dirty)
    let non_forced = wm.delete_workspace_permanent(&ws.id, false);
    assert!(matches!(non_forced, Err(WorkspaceError::DirtyWorkspace(_))));

    let forced = wm.delete_workspace_permanent(&ws.id, true);
    assert!(forced.is_ok_and(|ok| ok));
    assert!(!ws_path.exists());

    // 6. Folder project rejects gitStatus with NotAWorktree
    let plain_dir = base.join("plain-folder");
    let _ = std::fs::create_dir_all(&plain_dir);
    let folder_proj = wm.add_project(AddProjectParams {
        root_path: plain_dir.display().to_string(),
        name: Some("plain".to_owned()),
        icon: None,
        group_name: None,
    });
    assert!(folder_proj.is_ok());
    if let Ok(fp) = folder_proj {
        assert_eq!(fp.kind, ProjectKind::Folder);
        let fws = wm.create_workspace(CreateWorkspaceParams {
            project_id: fp.id.clone(),
            name: "scratch".to_owned(),
            branch: None,
            base_ref: None,
            parent_workspace_id: None,
            emoji: None,
            sparse_paths: None,
            allow_hooks: None,
        });
        assert!(fws.is_ok());
        if let Ok(fw) = fws {
            assert!(matches!(
                wm.workspace_git_status(&fw.id),
                Err(WorkspaceError::NotAWorktree(_))
            ));
        }
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn terminal_safety_hold_blocks_cleanup_until_workspace_sleep_kills_pty() {
    let base = std::env::temp_dir().join(format!("harpia-m2-hold-{}", uuid::Uuid::new_v4()));
    let instance_dir = base.join("instance");
    let plain_dir = base.join("proj");
    let _ = std::fs::create_dir_all(&plain_dir);

    let rt = harpia_core::HarpiaRuntime::new(harpia_protocol::AppChannel::Dev, instance_dir);
    let wm = rt.workspaces();
    assert!(wm.is_ok());
    let Ok(wm) = wm else { return };

    let proj = wm.add_project(AddProjectParams {
        root_path: plain_dir.display().to_string(),
        name: Some("hold-test".to_owned()),
        icon: None,
        group_name: None,
    });
    assert!(proj.is_ok());
    let Ok(proj) = proj else { return };

    let ws = wm.create_workspace(CreateWorkspaceParams {
        project_id: proj.id,
        name: "with-term".to_owned(),
        branch: None,
        base_ref: None,
        parent_workspace_id: None,
        emoji: None,
        sparse_paths: None,
        allow_hooks: None,
    });
    assert!(ws.is_ok());
    let Ok(ws) = ws else { return };

    // Spawn a real PTY in this workspace
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let create_term = rt.handle_rpc(harpia_protocol::RpcRequest {
        id: "t1".to_owned(),
        method: "terminal.create".to_owned(),
        params: serde_json::json!({
            "workspaceId": ws.id,
            "shell": shell,
        }),
        target: None,
        approval_grant_id: None,
    });
    assert!(create_term.ok, "terminal.create failed: {create_term:?}");

    // Archive workspace and run cleanup -> MUST be held by TerminalSafetyHold!
    assert!(wm.archive_workspace(&ws.id).is_ok());
    let held_report = wm.run_cleanup(harpia_protocol::CleanupRunParams {
        dry_run: Some(false),
        max_age_days: None,
    });
    assert!(held_report.is_ok_and(|r| r.removed_ids.is_empty() && r.held_ids.contains(&ws.id)));

    // Put workspace to sleep via RPC -> kills active terminals for that workspace
    let sleep_resp = rt.handle_rpc(harpia_protocol::RpcRequest {
        id: "t2".to_owned(),
        method: "workspace.sleep".to_owned(),
        params: serde_json::json!({ "id": ws.id, "sleeping": true }),
        target: None,
        approval_grant_id: None,
    });
    assert!(sleep_resp.ok);

    // Cleanup now succeeds and removes the workspace!
    let clean_report = wm.run_cleanup(harpia_protocol::CleanupRunParams {
        dry_run: Some(false),
        max_age_days: None,
    });
    assert!(clean_report.is_ok_and(|r| r.removed_ids.contains(&ws.id)));

    let _ = std::fs::remove_dir_all(&base);
}
