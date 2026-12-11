use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn cli_info_json_and_channel_isolation_work_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_harpia");

    let info_out = Command::new(bin)
        .args(["info", "--json"])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "preview")
        .output();
    assert!(info_out.is_ok());
    if let Ok(out) = info_out {
        assert!(
            out.status.success(),
            "harpia info --json failed: status={:?}, stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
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
        .env_remove("HARPIA_SERVER_URL")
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
            .env_remove("HARPIA_SERVER_URL")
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

#[test]
fn cli_m6_domains_agents_chat_vault_and_files_work_end_to_end() {
    let base = std::env::temp_dir().join(format!("harpia-cli-m6-{}", uuid::Uuid::new_v4()));
    let folder = base.join("ws");
    let data = base.join("data");
    let _ = std::fs::create_dir_all(&folder);
    let _ = std::fs::write(folder.join("readme.md"), "# Harpia\n");

    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_harpia"))
            .args(args)
            .env_remove("HARPIA_SERVER_URL")
            .env("HARPIA_CHANNEL", "dev")
            .env("HARPIA_DEV_INSTANCE_DIR", &data)
            .env("HARPIA_INSTANCE_DIR", &data)
            .output()
    };

    // status + agent-context + agent catalog + negative-control non-loopback http:// --url rejection
    assert!(run(&["status"]).is_ok_and(|o| o.status.success()));
    assert!(run(&["agent-context"]).is_ok_and(|o| o.status.success()));
    assert!(
        run(&["--url", "http://example.com", "ping"]).is_ok_and(|o| {
            !o.status.success() && String::from_utf8_lossy(&o.stderr).contains("non-loopback")
        })
    );
    let cat_out = run(&["agent", "catalog"]);
    assert!(cat_out.is_ok_and(|o| {
        o.status.success()
            && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                .ok()
                .and_then(|v| v.as_array().map(Vec::len))
                .is_some_and(|n| n >= 15)
    }));

    // Register workspace + test file ls/read/write + chat + artifacts
    let add = run(&[
        "project",
        "add",
        &folder.to_string_lossy(),
        "--name",
        "m6-demo",
    ]);
    assert!(add.is_ok_and(|o| o.status.success()));
    let list = run(&["worktree", "list"]);
    assert!(list.is_ok());
    let Ok(list_o) = list else { return };
    let ws_id = serde_json::from_slice::<serde_json::Value>(&list_o.stdout)
        .ok()
        .and_then(|v| {
            v.as_array()?
                .first()?
                .get("id")?
                .as_str()
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    assert!(!ws_id.is_empty());

    assert!(run(&["file", "ls", &ws_id]).is_ok_and(|o| o.status.success()));
    assert!(run(&["file", "read", &ws_id, "readme.md"]).is_ok_and(|o| o.status.success()));

    let chat = run(&["chat", "create", &ws_id, "claude", "--title", "CLI Chat"]);
    assert!(chat.is_ok());
    let Ok(chat_o) = chat else { return };
    assert!(chat_o.status.success());
    let sess_id = serde_json::from_slice::<serde_json::Value>(&chat_o.stdout)
        .ok()
        .and_then(|v| v.get("id")?.as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    assert!(run(&["chat", "send", &sess_id, "-leading dash ok"]).is_ok_and(|o| o.status.success()));
    assert!(
        run(&["chat", "fork", &sess_id, "--mode", "portable"]).is_ok_and(|o| o.status.success())
    );
    assert!(
        run(&["artifacts", "create", &ws_id, "Spec", "--content", "# Spec"])
            .is_ok_and(|o| o.status.success())
    );

    // Security Vault CLI: secrets via env (no argv leak), resolve --for-agent=false, cli classify -- ..., keys via env, shield check, audit list
    let sec_env_out = Command::new(env!("CARGO_BIN_EXE_harpia"))
        .args([
            "secrets",
            "set",
            "DEMO_TOKEN",
            "--value-env",
            "TEST_DEMO_SECRET",
            "--scope",
            "global",
            "--exposure",
            "sealed",
        ])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &data)
        .env("HARPIA_INSTANCE_DIR", &data)
        .env("TEST_DEMO_SECRET", "tok_demo_12345678")
        .output();
    assert!(sec_env_out.is_ok_and(|o| o.status.success()));
    assert!(
        run(&["secrets", "resolve", "--for-agent=false"]).is_ok_and(|o| {
            o.status.success()
                && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                    .ok()
                    .and_then(|v| v.get("visibleKeys")?.as_array().cloned())
                    .is_some_and(|arr| arr.iter().any(|k| k.as_str() == Some("DEMO_TOKEN")))
        })
    );
    let classify = run(&[
        "cli",
        "classify",
        "aws",
        "--",
        "secretsmanager",
        "get-secret-value",
    ]);
    assert!(classify.is_ok_and(|o| {
        o.status.success()
            && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                .ok()
                .and_then(|v| v.get("class")?.as_str().map(ToOwned::to_owned))
                .as_deref()
                == Some("denied")
    }));
    let key_env_out = Command::new(env!("CARGO_BIN_EXE_harpia"))
        .args([
            "keys",
            "add",
            "openai",
            "OPENAI_API_KEY",
            "--secret-value-env",
            "TEST_API_KEY_VAL",
            "--host",
            "api.openai.com",
        ])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &data)
        .env("HARPIA_INSTANCE_DIR", &data)
        .env("TEST_API_KEY_VAL", "sk-live-12345678")
        .output();
    assert!(key_env_out.is_ok_and(|o| o.status.success()));
    let shield = run(&["shield", "check", "--shell-command", "cat {.e,x}nv"]);
    assert!(shield.is_ok_and(|o| {
        o.status.success()
            && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                .ok()
                .and_then(|v| v.get("allowed")?.as_bool())
                == Some(false)
    }));
    assert!(run(&["audit", "list"]).is_ok_and(|o| {
        let out_str = String::from_utf8_lossy(&o.stdout);
        o.status.success()
            && !out_str.contains("tok_demo_12345678")
            && !out_str.contains("sk-live-12345678")
    }));

    // Negative control: CAS mismatch on file write fails
    assert!(
        run(&[
            "file",
            "write",
            &ws_id,
            "readme.md",
            "--content",
            "# Updated\n",
            "--expected-sha256",
            "0000000000000000000000000000000000000000000000000000000000000000",
        ])
        .is_ok_and(|o| !o.status.success())
    );

    // Negative control: empty HARPIA_SERVER_URL env var is ignored cleanly
    assert!(
        Command::new(env!("CARGO_BIN_EXE_harpia"))
            .args(["status"])
            .env("HARPIA_SERVER_URL", "")
            .env("HARPIA_CHANNEL", "dev")
            .env("HARPIA_DEV_INSTANCE_DIR", &data)
            .output()
            .is_ok_and(|o| o.status.success())
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cli_live_server_url_terminal_stdin_secrets_and_cli_run_work_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_harpia");
    let base = std::env::temp_dir().join(format!("harpia-cli-live-{}", uuid::Uuid::new_v4()));
    let folder = base.join("ws");
    let data = base.join("data");
    let _ = std::fs::create_dir_all(&folder);
    let _ = std::fs::write(folder.join("hello.txt"), "harpia-live-server\n");

    // Negative control: live terminal create without --url fails cleanly
    assert!(
        Command::new(bin)
            .args(["terminal", "create", "--cwd", &folder.to_string_lossy()])
            .env_remove("HARPIA_SERVER_URL")
            .env("HARPIA_CHANNEL", "dev")
            .env("HARPIA_DEV_INSTANCE_DIR", &data)
            .output()
            .is_ok_and(|o| {
                !o.status.success() && String::from_utf8_lossy(&o.stderr).contains("--url")
            })
    );

    // Spawn a real `harpia serve` on an ephemeral loopback port
    let spawned = Command::new(bin)
        .args(["serve", "--host", "127.0.0.1", "--port", "0"])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &data)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    assert!(spawned.is_ok());
    let Ok(mut child) = spawned else { return };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return;
    };
    let _guard = ChildGuard(Some(child));

    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    assert!(reader.read_line(&mut line).is_ok());
    // Format: "Harpia server listening on http://127.0.0.1:<port> (ws://..."
    let server_url = line
        .split_whitespace()
        .find(|tok| tok.starts_with("http://127.0.0.1:"))
        .unwrap_or("")
        .to_owned();
    assert!(
        server_url.starts_with("http://127.0.0.1:"),
        "failed to parse bound server URL from: {line}"
    );

    let run_remote = |args: &[&str]| {
        Command::new(bin)
            .args(args)
            .env("HARPIA_SERVER_URL", &server_url)
            .env("HARPIA_CHANNEL", "dev")
            .env("HARPIA_DEV_INSTANCE_DIR", base.join("unused-local-dir"))
            .output()
    };

    // Remote info, status, project add, worktree list, search via HARPIA_SERVER_URL
    let info_out = run_remote(&["info", "--json"]);
    assert!(info_out.is_ok_and(|o| {
        o.status.success()
            && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                .ok()
                .and_then(|v| v.get("instanceDir")?.as_str().map(ToOwned::to_owned))
                .is_some_and(|d| d.contains("data"))
    }));
    assert!(run_remote(&["status"]).is_ok_and(|o| o.status.success()));

    let add_proj = run_remote(&[
        "project",
        "add",
        &folder.to_string_lossy(),
        "--name",
        "live-ws",
    ]);
    assert!(add_proj.is_ok_and(|o| o.status.success()));

    let ws_list = run_remote(&["worktree", "list"]);
    assert!(ws_list.is_ok());
    let Ok(ws_list_o) = ws_list else { return };
    assert!(ws_list_o.status.success());
    let ws_id = serde_json::from_slice::<serde_json::Value>(&ws_list_o.stdout)
        .ok()
        .and_then(|v| {
            v.as_array()?
                .first()?
                .get("id")?
                .as_str()
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    assert!(!ws_id.is_empty());

    assert!(
        run_remote(&["search", &ws_id, "harpia-live-server"]).is_ok_and(|o| {
            o.status.success()
                && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                    .ok()
                    .and_then(|v| v.get("matches")?.as_array().map(Vec::len))
                    .is_some_and(|n| n >= 1)
        })
    );

    // Live PTY terminal create -> send -> read -> stop over --url
    let term_create = run_remote(&["terminal", "create", "--cwd", &folder.to_string_lossy()]);
    assert!(term_create.is_ok());
    let Ok(tc) = term_create else { return };
    assert!(tc.status.success());
    let term_id = serde_json::from_slice::<serde_json::Value>(&tc.stdout)
        .ok()
        .and_then(|v| v.get("id")?.as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    assert!(!term_id.is_empty());
    assert!(
        run_remote(&["terminal", "send", &term_id, "echo HARPIA_LIVE_PTY\n"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["terminal", "read", &term_id]).is_ok_and(|o| o.status.success()));
    assert!(run_remote(&["terminal", "stop", &term_id]).is_ok_and(|o| o.status.success()));

    // Stdin secret input (--value-stdin & --secret-value-stdin) + never-echoed verification
    let secret_val = "super_secret_stdin_val_987654";
    let sec_child = Command::new(bin)
        .args([
            "secrets",
            "set",
            "STDIN_TOKEN",
            "--value-stdin",
            "--scope",
            "global",
            "--exposure",
            "sealed",
        ])
        .env("HARPIA_SERVER_URL", &server_url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    assert!(sec_child.is_ok());
    if let Ok(mut sc) = sec_child {
        if let Some(mut stdin) = sc.stdin.take() {
            let _ = writeln!(stdin, "{secret_val}\r");
        }
        let out = sc.wait_with_output();
        assert!(out.is_ok_and(|o| o.status.success()));
    }

    let sec_list = run_remote(&["secrets", "list"]);
    assert!(sec_list.is_ok_and(|o| {
        let s = String::from_utf8_lossy(&o.stdout);
        o.status.success() && s.contains("STDIN_TOKEN") && !s.contains(secret_val)
    }));

    let key_val = "sk_stdin_secret_value_555555";
    let key_child = Command::new(bin)
        .args([
            "keys",
            "add",
            "anthropic",
            "ANTHROPIC_API_KEY",
            "--secret-value-stdin",
            "--host",
            "api.anthropic.com",
        ])
        .env("HARPIA_SERVER_URL", &server_url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    assert!(key_child.is_ok());
    if let Ok(mut kc) = key_child {
        if let Some(mut stdin) = kc.stdin.take() {
            let _ = writeln!(stdin, "{key_val}");
        }
        let out = kc.wait_with_output();
        assert!(out.is_ok_and(|o| o.status.success()));
    }

    let key_list = run_remote(&["keys", "list"]);
    assert!(key_list.is_ok_and(|o| {
        let s = String::from_utf8_lossy(&o.stdout);
        o.status.success() && s.contains("anthropic") && !s.contains(key_val)
    }));

    // CLI Vault: blocked shell executable fails, allowed custom executable (`ls`) succeeds,
    // and `cli run` under `ask` policy denies without an approval grant.
    assert!(
        run_remote(&[
            "cli",
            "add",
            "sh-blocked",
            "custom",
            "--executable",
            "sh",
            "--policy",
            "ask",
        ])
        .is_ok_and(|o| !o.status.success())
    );
    assert!(
        run_remote(&[
            "cli",
            "add",
            "ls-ask",
            "custom",
            "--executable",
            "ls",
            "--policy",
            "ask",
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&[
            "cli",
            "run",
            "--profile",
            "ls-ask",
            "--cwd",
            &folder.to_string_lossy(),
            "--",
            "-la",
        ])
        .is_ok_and(|o| {
            !o.status.success() && String::from_utf8_lossy(&o.stderr).contains("approval required")
        })
    );

    // Remote profile create/list/switch via HARPIA_SERVER_URL (never mutates local unused-local-dir)
    assert!(
        run_remote(&["profile", "create", "work", "--name", "Work"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["profile", "switch", "work"]).is_ok_and(|o| o.status.success()));
    assert!(run_remote(&["profile", "list"]).is_ok_and(|o| {
        o.status.success() && String::from_utf8_lossy(&o.stdout).contains("\"work\"")
    }));
    assert!(!base.join("unused-local-dir").exists());

    // Negative control: malformed --env never echoes secret value to stderr
    assert!(
        run_remote(&[
            "cli",
            "add",
            "ls-bad",
            "custom",
            "--executable",
            "ls",
            "--env",
            "MALFORMED_SECRET_VALUE_999",
        ])
        .is_ok_and(|o| {
            !o.status.success()
                && !String::from_utf8_lossy(&o.stderr).contains("MALFORMED_SECRET_VALUE_999")
        })
    );

    // Milestone 7 CLI commands over remote --url: orchestration, bot, automations, connectors
    assert!(
        run_remote(&[
            "orchestration",
            "run-create",
            "CLI M7 Run",
            "--workspace-id",
            &ws_id,
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["orchestration", "run-list"]).is_ok_and(|o| {
        o.status.success() && String::from_utf8_lossy(&o.stdout).contains("CLI M7 Run")
    }));
    assert!(
        run_remote(&["bot", "create", "OpsBot", "--folder", "opsbot"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&[
            "automations",
            "create",
            "TickTest",
            "--interval-secs",
            "60",
            "--prompt",
            "Check health",
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["automations", "tick"]).is_ok_and(|o| o.status.success()));
    assert!(
        run_remote(&[
            "connectors",
            "config-add",
            "linear",
            "Harpia",
            "--vault-secret-name",
            "LINEAR_API_TOKEN",
            "--base-url",
            "https://api.linear.app",
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&["connectors", "waka-time-record", "harpia"]).is_ok_and(|o| o.status.success())
    );

    // Milestone 8 CLI commands over remote --url: rules, memory, skills, mcp, plugin
    assert!(
        run_remote(&["rules", "sync", "--content", "# Global Rules\nBe safe.\n"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&[
            "memory",
            "write",
            "cli/m8",
            "CLI M8 Page",
            "--content",
            "Stored via remote CLI.",
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["memory", "search", "remote"]).is_ok_and(|o| {
        o.status.success() && String::from_utf8_lossy(&o.stdout).contains("cli/m8")
    }));
    assert!(
        run_remote(&[
            "mcp",
            "add",
            "github",
            "--transport",
            "http",
            "--endpoint",
            "https://api.github.com/mcp",
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["mcp", "sync"]).is_ok_and(|o| o.status.success()));
    assert!(run_remote(&["skills", "list"]).is_ok_and(|o| o.status.success()));
    assert!(run_remote(&["plugin", "list"]).is_ok_and(|o| o.status.success()));

    // Milestone 9 CLI commands over remote --url: host, pair, vm
    assert!(
        run_remote(&[
            "host",
            "add",
            "devbox",
            "devbox.internal",
            "--username",
            "dev"
        ])
        .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&[
            "host",
            "check-network",
            "100.100.1.5",
            "--policy",
            "tailscale"
        ])
        .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).contains("true"))
    );
    assert!(
        run_remote(&["pair", "invite", "--host-pubkey", "host-pub-abc"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&["vm", "recipe-create", "rust-dev", "ubuntu-24.04"])
            .is_ok_and(|o| o.status.success())
    );

    // Milestone 10 CLI commands over remote --url: browser, emulator, computer
    assert!(run_remote(&["browser", "binaries"]).is_ok_and(|o| o.status.success()));
    let brw_out = run_remote(&[
        "browser",
        "create",
        &ws_id,
        "--initial-url",
        "https://getharpia.dev",
    ]);
    assert!(brw_out.is_ok());
    if let Ok(bo) = brw_out {
        assert!(bo.status.success());
        let brw_id = serde_json::from_slice::<serde_json::Value>(&bo.stdout)
            .ok()
            .and_then(|v| v.get("id")?.as_str().map(ToOwned::to_owned))
            .unwrap_or_default();
        assert!(!brw_id.is_empty());
        assert!(
            run_remote(&["browser", "navigate", &brw_id, "file:///etc/passwd"])
                .is_ok_and(|o| !o.status.success())
        );
        assert!(run_remote(&["browser", "close", &brw_id]).is_ok_and(|o| o.status.success()));
    }
    assert!(
        run_remote(&["emulator", "acquire", &ws_id, "emulator-5554"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(
        run_remote(&["emulator", "release", "other-ws", "emulator-5554"])
            .is_ok_and(|o| !o.status.success())
    );
    assert!(
        run_remote(&["emulator", "release", &ws_id, "emulator-5554"])
            .is_ok_and(|o| o.status.success())
    );
    assert!(run_remote(&["computer", "capabilities"]).is_ok_and(|o| o.status.success()));
    assert!(
        run_remote(&[
            "computer",
            "guard-check",
            "--action",
            "click",
            "--target-app",
            "com.apple.keychainaccess",
        ])
        .is_ok_and(|o| {
            o.status.success()
                && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                    .ok()
                    .and_then(|v| v.get("allowed")?.as_bool())
                    == Some(false)
        })
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cli_doctor_and_redacted_bundle_work_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_harpia");
    let base = std::env::temp_dir().join(format!("harpia-cli-doctor-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    assert!(std::fs::create_dir_all(&base).is_ok());
    let fresh_instance = base.join("uninitialized-instance");

    // Doctor on an uninitialized instance dir must NOT create it on disk and must succeed cleanly
    let doc_out = Command::new(bin)
        .args(["doctor"])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &fresh_instance)
        .output();
    assert!(doc_out.is_ok_and(|o| {
        if !o.status.success() {
            return false;
        }
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&o.stdout) else {
            return false;
        };
        v.get("healthy").and_then(|h| h.as_bool()) == Some(true)
            && v.get("checks")
                .and_then(|c| c.as_array())
                .is_some_and(|arr| !arr.is_empty())
    }));
    assert!(
        !fresh_instance.exists(),
        "harpia doctor must remain strictly read-only on an uninitialized instance dir"
    );

    // Doctor --bundle exports valid parseable summaryJson
    let bundle_out = Command::new(bin)
        .args(["doctor", "--bundle"])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &fresh_instance)
        .output();
    assert!(bundle_out.is_ok_and(|o| {
        if !o.status.success() {
            return false;
        }
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&o.stdout) else {
            return false;
        };
        let Some(summary) = v.get("summaryJson").and_then(|s| s.as_str()) else {
            return false;
        };
        serde_json::from_str::<serde_json::Value>(summary).is_ok()
    }));

    // Negative control: if instance_dir points to a regular file, doctor must exit non-zero (healthy=false)
    let file_path = base.join("not-a-dir");
    assert!(std::fs::write(&file_path, b"blocker").is_ok());
    let fail_out = Command::new(bin)
        .args(["doctor"])
        .env_remove("HARPIA_SERVER_URL")
        .env("HARPIA_CHANNEL", "dev")
        .env("HARPIA_DEV_INSTANCE_DIR", &file_path)
        .output();
    assert!(fail_out.is_ok_and(|o| {
        !o.status.success()
            && serde_json::from_slice::<serde_json::Value>(&o.stdout)
                .ok()
                .and_then(|v| v.get("healthy")?.as_bool())
                == Some(false)
    }));

    let _ = std::fs::remove_dir_all(&base);
}
