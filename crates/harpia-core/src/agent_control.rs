use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use harpia_protocol::{
    AgentPolicyTier, ApprovalRequestRecord, ApprovalResolveParams, ApprovalResolveResult,
    ApprovalStatus, CallerContext, CallerKind, ControlAuditEntry, ControlAuditListParams,
    ControlAuditOutcome, PolicyRuleEntry, SecretFillSpec, UiCommandAckParams, UiSnapshot,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::storage::now_ms;

/// Default lifetime of a pending human approval request (90 seconds).
pub const DEFAULT_APPROVAL_TTL_MS: u64 = 90_000;
/// Lifetime of a minted single-use approval grant after human approval (60 seconds).
pub const DEFAULT_GRANT_TTL_MS: u64 = 60_000;
/// Maximum number of retained resolved approval records in memory.
const MAX_RETAINED_APPROVALS: usize = 256;
/// Maximum number of live CLI/MCP audit log entries retained in memory.
const MAX_RETAINED_AUDIT_ENTRIES: usize = 500;
/// Maximum wait timeout for blocking wait calls (120 seconds).
pub const MAX_WAIT_TIMEOUT_MS: u64 = 120_000;

/// Sensitive setting key prefixes that require Strong 2FA approval when modified by an agent.
const STRONG_2FA_SETTING_PREFIXES: &[&str] = &[
    "security.",
    "vault.",
    "policy.",
    "shield.",
    "sandbox.",
    "approval.",
    "remote.",
    "auth.",
    "2fa.",
    "pairing.",
];

/// Setting keys that are structurally forbidden (`HardDeny`) for any AI agent,
/// even if the user tries to approve — preventing agents from disabling security controls.
const HARD_DENY_SETTING_KEYS: &[&str] = &[
    "security.disable_scrubber",
    "security.disable_shield",
    "security.disable_file_guard",
    "security.disable_approval_gate",
    "security.disable_audit_log",
    "security.allow_secret_plaintext_read",
    "vault.allow_agent_plaintext",
    "policy.bypass_agent_control",
];

/// Declarative classification result for an RPC call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyDecision {
    pub tier: AgentPolicyTier,
    pub reason: String,
}

impl PolicyDecision {
    fn new(tier: AgentPolicyTier, reason: impl Into<String>) -> Self {
        Self {
            tier,
            reason: reason.into(),
        }
    }
}

/// Canonicalize any JSON value by recursively sorting object keys so SHA-256
/// digests are deterministic regardless of key insertion order.
pub fn canonicalize_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_json(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

/// Compute a deterministic SHA-256 hex digest binding `(method, canonical_params)`.
pub fn compute_payload_sha256(method: &str, params: &serde_json::Value) -> String {
    let canonical = canonicalize_json(params);
    let serialized = serde_json::to_string(&canonical).unwrap_or_else(|_| "null".to_owned());
    let mut hasher = Sha256::new();
    hasher.update(method.as_bytes());
    hasher.update(b"\n");
    hasher.update(serialized.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Constant-time byte comparison to avoid timing side-channels on tokens/2FA codes.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Generate a cryptographically random 6-digit numeric 2FA challenge code
/// using CSPRNG bytes from UUID v4 with rejection sampling (no modulo bias).
fn generate_2fa_code() -> String {
    const LIMIT: u32 = 4_294_000_000; // Largest multiple of 1_000_000 below u32::MAX
    loop {
        let bytes = *Uuid::new_v4().as_bytes();
        let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if n < LIMIT {
            return format!("{:06}", n % 1_000_000);
        }
    }
}

/// Static base policy table covering every RPC method in `HarpiaRuntime`.
///
/// Any method NOT present in this table fails closed to `AgentPolicyTier::HardDeny`
/// for non-human callers.
pub const STATIC_RPC_POLICY_TABLE: &[(&str, AgentPolicyTier, &str)] = &[
    // --- System & Diagnostics (Tier 0) ---
    ("system.ping", AgentPolicyTier::AutoAllow, "liveness ping"),
    ("system.info", AgentPolicyTier::AutoAllow, "runtime info"),
    (
        "diagnostics.doctor",
        AgentPolicyTier::AutoAllow,
        "environment doctor",
    ),
    (
        "diagnostics.spans.list",
        AgentPolicyTier::AutoAllow,
        "read trace spans",
    ),
    (
        "diagnostics.spans.record",
        AgentPolicyTier::WorkspaceScoped,
        "record trace span",
    ),
    (
        "diagnostics.bundle.export",
        AgentPolicyTier::RequireHumanApproval,
        "export diagnostic bundle",
    ),
    (
        "telemetry.ingest",
        AgentPolicyTier::WorkspaceScoped,
        "ingest local telemetry items",
    ),
    (
        "telemetry.query",
        AgentPolicyTier::AutoAllow,
        "query local telemetry logs",
    ),
    (
        "telemetry.snapshot",
        AgentPolicyTier::AutoAllow,
        "read local telemetry snapshot",
    ),
    (
        "telemetry.clear",
        AgentPolicyTier::RequireHumanApproval,
        "clear local telemetry buffer",
    ),
    (
        "telemetry.export",
        AgentPolicyTier::RequireHumanApproval,
        "export local telemetry logs",
    ),
    (
        "os.bridges.status",
        AgentPolicyTier::AutoAllow,
        "read OS bridge status",
    ),
    (
        "os.footprint",
        AgentPolicyTier::AutoAllow,
        "read memory footprint",
    ),
    (
        "os.windows.sddl",
        AgentPolicyTier::AutoAllow,
        "read SDDL descriptor",
    ),
    (
        "updater.policy.evaluate",
        AgentPolicyTier::AutoAllow,
        "evaluate updater readiness",
    ),
    (
        "stats.summary",
        AgentPolicyTier::AutoAllow,
        "read usage stats",
    ),
    (
        "stats.record",
        AgentPolicyTier::WorkspaceScoped,
        "record usage stat",
    ),
    (
        "usage.summary",
        AgentPolicyTier::AutoAllow,
        "read token usage summary",
    ),
    (
        "ratelimit.status",
        AgentPolicyTier::AutoAllow,
        "read rate limit status",
    ),
    (
        "ratelimit.record",
        AgentPolicyTier::WorkspaceScoped,
        "record rate limit event",
    ),
    // --- Agent Control Plane, UI Bridge & Approvals ---
    (
        "control.policy.list",
        AgentPolicyTier::AutoAllow,
        "inspect agent control policy",
    ),
    (
        "control.audit.list",
        AgentPolicyTier::AutoAllow,
        "list live CLI & MCP usage audit logs",
    ),
    (
        "control.approval.list",
        AgentPolicyTier::AutoAllow,
        "list approval requests (redacted)",
    ),
    (
        "control.approval.wait",
        AgentPolicyTier::AutoAllow,
        "wait for human approval decision",
    ),
    (
        "control.approval.get",
        AgentPolicyTier::HardDeny,
        "only HumanUi may inspect unredacted approval challenge codes",
    ),
    (
        "control.approval.resolve",
        AgentPolicyTier::HardDeny,
        "only HumanUi may resolve approvals",
    ),
    (
        "ui.state.get",
        AgentPolicyTier::AutoAllow,
        "read live UI snapshot",
    ),
    (
        "ui.state.report",
        AgentPolicyTier::HardDeny,
        "only HumanUi may report live UI state",
    ),
    (
        "ui.command.ack",
        AgentPolicyTier::HardDeny,
        "only HumanUi may acknowledge UI commands",
    ),
    (
        "ui.dispatch",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch typed UI command",
    ),
    (
        "uiState.get",
        AgentPolicyTier::AutoAllow,
        "read persisted UI state",
    ),
    (
        "uiState.save",
        AgentPolicyTier::WorkspaceScoped,
        "save persisted UI state",
    ),
    (
        "settings.get",
        AgentPolicyTier::AutoAllow,
        "read non-secret settings",
    ),
    (
        "settings.set",
        AgentPolicyTier::WorkspaceScoped,
        "update setting (key-sensitive override)",
    ),
    // --- Projects, Workspaces & Profiles ---
    ("project.list", AgentPolicyTier::AutoAllow, "list projects"),
    (
        "project.add",
        AgentPolicyTier::WorkspaceScoped,
        "register project",
    ),
    (
        "project.update",
        AgentPolicyTier::WorkspaceScoped,
        "update project",
    ),
    (
        "project.upgradeToGit",
        AgentPolicyTier::WorkspaceScoped,
        "upgrade folder project to git",
    ),
    (
        "project.probeMemberPath",
        AgentPolicyTier::AutoAllow,
        "probe directory for git repository identity",
    ),
    (
        "project.getMultiRepoStatus",
        AgentPolicyTier::AutoAllow,
        "read multi-repo workspace git status",
    ),
    (
        "project.commitCompanionMember",
        AgentPolicyTier::WorkspaceScoped,
        "commit changes in companion git repository",
    ),
    (
        "project.pushCompanionMember",
        AgentPolicyTier::RequireHumanApproval,
        "push companion git repository to remote",
    ),
    (
        "project.getCompanionFileDiff",
        AgentPolicyTier::AutoAllow,
        "read file diff in companion git repository",
    ),
    (
        "project.remove",
        AgentPolicyTier::RequireHumanApproval,
        "remove project registration",
    ),
    (
        "workspace.list",
        AgentPolicyTier::AutoAllow,
        "list workspaces",
    ),
    (
        "workspace.listDeleted",
        AgentPolicyTier::AutoAllow,
        "list soft-deleted workspaces",
    ),
    (
        "workspace.create",
        AgentPolicyTier::WorkspaceScoped,
        "create worktree workspace",
    ),
    (
        "workspace.createMulti",
        AgentPolicyTier::WorkspaceScoped,
        "create multi-repo workspace",
    ),
    (
        "workspace.createMultiRepo",
        AgentPolicyTier::WorkspaceScoped,
        "create multi-repo workspace with companion worktrees",
    ),
    (
        "workspace.members",
        AgentPolicyTier::AutoAllow,
        "list workspace members",
    ),
    (
        "workspace.attachMember",
        AgentPolicyTier::WorkspaceScoped,
        "attach repo member",
    ),
    (
        "workspace.detachMember",
        AgentPolicyTier::WorkspaceScoped,
        "detach repo member",
    ),
    (
        "workspace.update",
        AgentPolicyTier::WorkspaceScoped,
        "update workspace metadata",
    ),
    (
        "workspace.sleep",
        AgentPolicyTier::WorkspaceScoped,
        "sleep/wake workspace",
    ),
    (
        "workspace.archive",
        AgentPolicyTier::WorkspaceScoped,
        "soft-delete workspace",
    ),
    (
        "workspace.restore",
        AgentPolicyTier::WorkspaceScoped,
        "restore soft-deleted workspace",
    ),
    (
        "workspace.deletePermanent",
        AgentPolicyTier::RequireHumanApproval,
        "permanently delete workspace",
    ),
    (
        "workspace.purgeDeleted",
        AgentPolicyTier::RequireHumanApproval,
        "permanently purge a soft-deleted workspace",
    ),
    (
        "workspace.purgeAllDeleted",
        AgentPolicyTier::RequireHumanApproval,
        "permanently purge all soft-deleted workspaces",
    ),
    (
        "workspace.setDeletedRetention",
        AgentPolicyTier::WorkspaceScoped,
        "update soft-deleted workspace retention limit and prune overflow",
    ),
    (
        "workspace.gitStatus",
        AgentPolicyTier::AutoAllow,
        "read workspace git status",
    ),
    (
        "workspace.spaceAnalysis",
        AgentPolicyTier::AutoAllow,
        "read workspace disk usage",
    ),
    (
        "workspace.search",
        AgentPolicyTier::AutoAllow,
        "search files in workspace",
    ),
    (
        "workspace.cleanup",
        AgentPolicyTier::RequireHumanApproval,
        "run workspace cleanup",
    ),
    ("profile.list", AgentPolicyTier::AutoAllow, "list profiles"),
    (
        "profile.create",
        AgentPolicyTier::RequireHumanApproval,
        "create isolated profile",
    ),
    (
        "profile.switch",
        AgentPolicyTier::RequireHumanApproval,
        "switch active profile",
    ),
    // --- Terminals ---
    (
        "terminal.list",
        AgentPolicyTier::AutoAllow,
        "list terminals",
    ),
    (
        "terminal.create",
        AgentPolicyTier::WorkspaceScoped,
        "spawn PTY terminal",
    ),
    (
        "terminal.write",
        AgentPolicyTier::WorkspaceScoped,
        "write to PTY terminal",
    ),
    (
        "terminal.resize",
        AgentPolicyTier::WorkspaceScoped,
        "resize PTY terminal",
    ),
    (
        "terminal.read",
        AgentPolicyTier::AutoAllow,
        "read terminal scrollback",
    ),
    (
        "terminal.wait",
        AgentPolicyTier::AutoAllow,
        "wait for terminal prompt/pattern",
    ),
    (
        "terminal.kill",
        AgentPolicyTier::WorkspaceScoped,
        "kill PTY terminal",
    ),
    (
        "terminal.ports",
        AgentPolicyTier::AutoAllow,
        "list listening ports",
    ),
    (
        "terminal.importTheme",
        AgentPolicyTier::WorkspaceScoped,
        "import terminal theme",
    ),
    (
        "terminal.discoverConfigs",
        AgentPolicyTier::AutoAllow,
        "discover terminal configs",
    ),
    (
        "terminal.proxy.register",
        AgentPolicyTier::WorkspaceScoped,
        "register worktree label proxy",
    ),
    (
        "terminal.proxy.unregister",
        AgentPolicyTier::WorkspaceScoped,
        "unregister worktree label proxy",
    ),
    (
        "terminal.proxy.list",
        AgentPolicyTier::AutoAllow,
        "list worktree label proxies",
    ),
    (
        "terminal.proxy.start",
        AgentPolicyTier::WorkspaceScoped,
        "start worktree label proxy",
    ),
    // --- Files & Editor ---
    (
        "file.listDir",
        AgentPolicyTier::AutoAllow,
        "list workspace directory",
    ),
    (
        "file.browseHostDir",
        AgentPolicyTier::RequireHumanApproval,
        "browse host filesystem directory outside workspace",
    ),
    (
        "file.read",
        AgentPolicyTier::AutoAllow,
        "read workspace file",
    ),
    (
        "file.readChunk",
        AgentPolicyTier::AutoAllow,
        "read workspace file chunk",
    ),
    (
        "file.readPreview",
        AgentPolicyTier::AutoAllow,
        "read workspace file preview",
    ),
    (
        "file.listAll",
        AgentPolicyTier::AutoAllow,
        "list workspace files recursively",
    ),
    (
        "file.write",
        AgentPolicyTier::WorkspaceScoped,
        "write workspace file",
    ),
    (
        "file.stat",
        AgentPolicyTier::AutoAllow,
        "stat workspace file",
    ),
    (
        "file.mkdir",
        AgentPolicyTier::WorkspaceScoped,
        "create directory",
    ),
    (
        "file.rename",
        AgentPolicyTier::WorkspaceScoped,
        "rename workspace file",
    ),
    (
        "file.copy",
        AgentPolicyTier::WorkspaceScoped,
        "copy workspace file",
    ),
    (
        "file.delete",
        AgentPolicyTier::WorkspaceScoped,
        "delete workspace file",
    ),
    (
        "editor.setDirty",
        AgentPolicyTier::WorkspaceScoped,
        "track dirty editor state",
    ),
    (
        "editor.openExternal",
        AgentPolicyTier::WorkspaceScoped,
        "launch external editor",
    ),
    // --- Git ---
    (
        "git.changedFiles",
        AgentPolicyTier::AutoAllow,
        "list changed files",
    ),
    ("git.diff", AgentPolicyTier::AutoAllow, "read git diff"),
    ("git.readBlob", AgentPolicyTier::AutoAllow, "read git blob"),
    (
        "git.stage",
        AgentPolicyTier::WorkspaceScoped,
        "stage/unstage paths",
    ),
    (
        "git.commit",
        AgentPolicyTier::WorkspaceScoped,
        "commit staged changes",
    ),
    ("git.log", AgentPolicyTier::AutoAllow, "read git log"),
    ("git.blame", AgentPolicyTier::AutoAllow, "read git blame"),
    (
        "git.hostedReview",
        AgentPolicyTier::AutoAllow,
        "detect hosted forge review info",
    ),
    (
        "git.branch.list",
        AgentPolicyTier::AutoAllow,
        "list git branches",
    ),
    (
        "git.branch.create",
        AgentPolicyTier::WorkspaceScoped,
        "create git branch",
    ),
    (
        "git.branch.checkout",
        AgentPolicyTier::WorkspaceScoped,
        "checkout git branch",
    ),
    (
        "git.branch.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete git branch",
    ),
    (
        "git.pr.template",
        AgentPolicyTier::AutoAllow,
        "read PR template",
    ),
    (
        "git.commit.recipe",
        AgentPolicyTier::AutoAllow,
        "render commit/PR recipe",
    ),
    ("git.fetch", AgentPolicyTier::WorkspaceScoped, "git fetch"),
    ("git.pull", AgentPolicyTier::WorkspaceScoped, "git pull"),
    (
        "git.push",
        AgentPolicyTier::RequireHumanApproval,
        "git push to remote",
    ),
    (
        "git.discard",
        AgentPolicyTier::RequireHumanApproval,
        "discard working tree changes",
    ),
    (
        "git.rebase",
        AgentPolicyTier::RequireHumanApproval,
        "git rebase",
    ),
    (
        "git.branchRename",
        AgentPolicyTier::WorkspaceScoped,
        "rename git branch",
    ),
    (
        "git.upstreamStatus",
        AgentPolicyTier::AutoAllow,
        "read git upstream status",
    ),
    (
        "git.submodules",
        AgentPolicyTier::AutoAllow,
        "list git submodules",
    ),
    (
        "git.checkIgnored",
        AgentPolicyTier::AutoAllow,
        "check gitignore status",
    ),
    (
        "git.commitDiff",
        AgentPolicyTier::AutoAllow,
        "read commit diff",
    ),
    (
        "git.branchCompare",
        AgentPolicyTier::AutoAllow,
        "compare two git refs",
    ),
    (
        "git.commitCompare",
        AgentPolicyTier::AutoAllow,
        "compare git commit against parent",
    ),
    (
        "git.blameFile",
        AgentPolicyTier::AutoAllow,
        "read full-file git blame",
    ),
    (
        "git.rebaseAutoStash",
        AgentPolicyTier::AutoAllow,
        "read git rebase.autoStash config",
    ),
    (
        "git.discoverRepos",
        AgentPolicyTier::AutoAllow,
        "discover git repositories",
    ),
    (
        "git.scanNestedRepos",
        AgentPolicyTier::AutoAllow,
        "scan directory for nested git repositories",
    ),
    (
        "git.clone",
        AgentPolicyTier::WorkspaceScoped,
        "clone git repository into destination directory",
    ),
    // --- Agents, Accounts, Chat & Artifacts ---
    (
        "agent.catalog",
        AgentPolicyTier::AutoAllow,
        "list agent catalog",
    ),
    (
        "agent.installed",
        AgentPolicyTier::AutoAllow,
        "detect installed agents",
    ),
    (
        "agent.launch",
        AgentPolicyTier::WorkspaceScoped,
        "launch agent in workspace PTY",
    ),
    (
        "agent.acp.dialects",
        AgentPolicyTier::AutoAllow,
        "list ACP dialects",
    ),
    (
        "agent.compact.evaluate",
        AgentPolicyTier::AutoAllow,
        "evaluate compaction threshold",
    ),
    (
        "agent.hooks.plan",
        AgentPolicyTier::AutoAllow,
        "plan agent hooks",
    ),
    (
        "acp.frame.build",
        AgentPolicyTier::AutoAllow,
        "build ACP frame",
    ),
    (
        "voice.cleanup",
        AgentPolicyTier::AutoAllow,
        "clean up voice transcript",
    ),
    (
        "account.list",
        AgentPolicyTier::AutoAllow,
        "list provider accounts (metadata)",
    ),
    (
        "account.add",
        AgentPolicyTier::RequireHumanApproval,
        "add provider account home",
    ),
    (
        "account.pause",
        AgentPolicyTier::WorkspaceScoped,
        "pause/resume provider account",
    ),
    (
        "account.reorder",
        AgentPolicyTier::WorkspaceScoped,
        "reorder provider account priority",
    ),
    (
        "account.remove",
        AgentPolicyTier::RequireHumanApproval,
        "remove provider account",
    ),
    (
        "account.switchAfterLimit",
        AgentPolicyTier::WorkspaceScoped,
        "switch account after rate limit",
    ),
    (
        "chat.create",
        AgentPolicyTier::WorkspaceScoped,
        "create chat session",
    ),
    (
        "chat.list",
        AgentPolicyTier::AutoAllow,
        "list chat sessions",
    ),
    (
        "chat.messages",
        AgentPolicyTier::AutoAllow,
        "read chat messages",
    ),
    (
        "chat.send",
        AgentPolicyTier::WorkspaceScoped,
        "send chat message",
    ),
    (
        "chat.setStatus",
        AgentPolicyTier::WorkspaceScoped,
        "set chat session status",
    ),
    (
        "chat.enqueue",
        AgentPolicyTier::WorkspaceScoped,
        "enqueue follow-up message",
    ),
    (
        "chat.queueList",
        AgentPolicyTier::AutoAllow,
        "list queued messages",
    ),
    (
        "chat.fork",
        AgentPolicyTier::WorkspaceScoped,
        "fork chat session",
    ),
    (
        "chat.search",
        AgentPolicyTier::AutoAllow,
        "search chat sessions",
    ),
    (
        "chat.checkpointCreate",
        AgentPolicyTier::WorkspaceScoped,
        "create git rewind checkpoint",
    ),
    (
        "chat.checkpointList",
        AgentPolicyTier::AutoAllow,
        "list rewind checkpoints",
    ),
    (
        "chat.checkpointRestore",
        AgentPolicyTier::RequireHumanApproval,
        "restore git rewind checkpoint",
    ),
    (
        "chat.activeRuns",
        AgentPolicyTier::AutoAllow,
        "list active chat runs",
    ),
    (
        "chat.cancelTurn",
        AgentPolicyTier::WorkspaceScoped,
        "cancel active chat turn",
    ),
    (
        "chat.runTurn",
        AgentPolicyTier::WorkspaceScoped,
        "run agent chat turn",
    ),
    (
        "artifact.create",
        AgentPolicyTier::WorkspaceScoped,
        "create artifact",
    ),
    (
        "artifact.update",
        AgentPolicyTier::WorkspaceScoped,
        "update artifact",
    ),
    (
        "artifact.list",
        AgentPolicyTier::AutoAllow,
        "list artifacts",
    ),
    (
        "artifact.delete",
        AgentPolicyTier::WorkspaceScoped,
        "delete artifact",
    ),
    // --- Security Suite & Vault (Metadata-only reads; Strong 2FA for mutations; NEVER plaintext reads) ---
    (
        "vault.status",
        AgentPolicyTier::AutoAllow,
        "read vault posture metadata",
    ),
    (
        "vault.pqc.status",
        AgentPolicyTier::AutoAllow,
        "read post-quantum cryptography posture metadata",
    ),
    (
        "vault.pqc.identity",
        AgentPolicyTier::AutoAllow,
        "read host public post-quantum identity bundle",
    ),
    (
        "vault.audit.verify",
        AgentPolicyTier::AutoAllow,
        "verify tamper-evident audit log chain and PQC anchor",
    ),
    (
        "vault.secret.list",
        AgentPolicyTier::AutoAllow,
        "list secret metadata only (no values)",
    ),
    (
        "vault.secret.resolve",
        AgentPolicyTier::AutoAllow,
        "resolve secret metadata summary only (no values)",
    ),
    (
        "vault.secret.requestFromUser",
        AgentPolicyTier::AutoAllow,
        "request human to fill secret in protected modal",
    ),
    (
        "vault.secret.set",
        AgentPolicyTier::RequireStrong2Fa,
        "write secret via vault (Strong 2FA required)",
    ),
    (
        "vault.secret.delete",
        AgentPolicyTier::RequireStrong2Fa,
        "delete secret from vault (Strong 2FA required)",
    ),
    (
        "vault.env.bulkImport",
        AgentPolicyTier::HardDeny,
        "only HumanUi may bulk import .env secrets",
    ),
    (
        "vault.cli.list",
        AgentPolicyTier::AutoAllow,
        "list CLI vault profiles (metadata)",
    ),
    (
        "vault.sandbox.status",
        AgentPolicyTier::AutoAllow,
        "inspect OS secret shield sandbox availability",
    ),
    (
        "vault.cli.classify",
        AgentPolicyTier::AutoAllow,
        "classify CLI command safety",
    ),
    (
        "vault.cli.add",
        AgentPolicyTier::RequireStrong2Fa,
        "add CLI vault profile (Strong 2FA required)",
    ),
    (
        "vault.cli.run",
        AgentPolicyTier::WorkspaceScoped,
        "run sealed CLI command (enforces its own vault policy)",
    ),
    (
        "vault.apikey.list",
        AgentPolicyTier::AutoAllow,
        "list API key metadata (no values)",
    ),
    (
        "vault.apikey.add",
        AgentPolicyTier::RequireStrong2Fa,
        "add API key to vault (Strong 2FA required)",
    ),
    (
        "vault.apikey.delete",
        AgentPolicyTier::RequireStrong2Fa,
        "delete API key from vault (Strong 2FA required)",
    ),
    (
        "vault.shield.check",
        AgentPolicyTier::AutoAllow,
        "check file guard / secret shield",
    ),
    (
        "vault.audit.list",
        AgentPolicyTier::AutoAllow,
        "read sealed audit log entries",
    ),
    // --- Agent Policy Gate (Trust Pyramid) ---
    (
        "policy.global.get",
        AgentPolicyTier::AutoAllow,
        "read global agent policy configuration",
    ),
    (
        "policy.global.set",
        AgentPolicyTier::HardDeny,
        "only HumanUi may modify global agent policy",
    ),
    (
        "policy.project.get",
        AgentPolicyTier::AutoAllow,
        "read project agent policy configuration",
    ),
    (
        "policy.project.set",
        AgentPolicyTier::HardDeny,
        "only HumanUi may modify project agent policy",
    ),
    (
        "policy.evaluate",
        AgentPolicyTier::AutoAllow,
        "evaluate action against agent policy gate",
    ),
    (
        "policy.request",
        AgentPolicyTier::AutoAllow,
        "request human approval modal for gated action",
    ),
    (
        "policy.approval.list",
        AgentPolicyTier::AutoAllow,
        "list pending agent policy approvals",
    ),
    (
        "policy.approval.resolve",
        AgentPolicyTier::HardDeny,
        "only HumanUi may resolve agent policy approvals",
    ),
    (
        "policy.grant.list",
        AgentPolicyTier::AutoAllow,
        "list active agent policy grants",
    ),
    (
        "policy.grant.revoke",
        AgentPolicyTier::HardDeny,
        "only HumanUi may revoke agent policy grants",
    ),
    (
        "policy.audit.list",
        AgentPolicyTier::AutoAllow,
        "list agent policy gate audit entries",
    ),
    (
        "policy.repo.inspect",
        AgentPolicyTier::AutoAllow,
        "inspect repository Trust Pyramid posture",
    ),
    (
        "policy.repo.import",
        AgentPolicyTier::HardDeny,
        "only HumanUi may trust and import repo policy",
    ),
    (
        "policy.broker.info",
        AgentPolicyTier::AutoAllow,
        "read local policy broker status",
    ),
    (
        "policy.hook.snippet",
        AgentPolicyTier::AutoAllow,
        "read agent policy hook snippet",
    ),
    (
        "policy.hook.install",
        AgentPolicyTier::RequireHumanApproval,
        "install policy hook into agent CLI config",
    ),
    (
        "policy.workspace.scan",
        AgentPolicyTier::AutoAllow,
        "scan workspace for unhooked policy violations",
    ),
    (
        "policy.shield.getMode",
        AgentPolicyTier::AutoAllow,
        "read agent file protection shield mode",
    ),
    (
        "policy.shield.setMode",
        AgentPolicyTier::HardDeny,
        "only HumanUi may change agent file protection shield mode",
    ),
    // --- Managed Sudo (Human-only configuration and approval; governed execution) ---
    (
        "vault.sudo.status",
        AgentPolicyTier::AutoAllow,
        "read managed sudo posture metadata",
    ),
    (
        "vault.sudo.set_enabled",
        AgentPolicyTier::HardDeny,
        "only HumanUi may toggle managed sudo",
    ),
    (
        "vault.sudo.unlock",
        AgentPolicyTier::HardDeny,
        "only HumanUi may unlock managed sudo",
    ),
    (
        "vault.sudo.lock",
        AgentPolicyTier::AutoAllow,
        "lock managed sudo session",
    ),
    (
        "vault.sudo.rules.list",
        AgentPolicyTier::AutoAllow,
        "list managed sudo rules",
    ),
    (
        "vault.sudo.rules.add",
        AgentPolicyTier::HardDeny,
        "only HumanUi may add managed sudo rules",
    ),
    (
        "vault.sudo.rules.delete",
        AgentPolicyTier::HardDeny,
        "only HumanUi may delete managed sudo rules",
    ),
    (
        "vault.sudo.rules.toggle",
        AgentPolicyTier::HardDeny,
        "only HumanUi may toggle managed sudo rules",
    ),
    (
        "vault.sudo.classify",
        AgentPolicyTier::AutoAllow,
        "classify managed sudo command safety",
    ),
    (
        "vault.sudo.pending.list",
        AgentPolicyTier::AutoAllow,
        "list pending managed sudo approvals",
    ),
    (
        "vault.sudo.pending.respond",
        AgentPolicyTier::HardDeny,
        "only HumanUi may resolve managed sudo approvals",
    ),
    (
        "vault.sudo.run",
        AgentPolicyTier::WorkspaceScoped,
        "run managed sudo command (enforces its own allowlist and approval gate)",
    ),
    (
        "vault.keychain.status",
        AgentPolicyTier::AutoAllow,
        "probe OS keychain status",
    ),
    (
        "vault.seatbelt.profile",
        AgentPolicyTier::AutoAllow,
        "generate sandbox profile",
    ),
    (
        "vault.gateway.lease",
        AgentPolicyTier::RequireStrong2Fa,
        "mint API key gateway lease (Strong 2FA required)",
    ),
    (
        "vault.sessions.search",
        AgentPolicyTier::AutoAllow,
        "search session vault index",
    ),
    // --- Orchestration, Bots, Automations & Connectors ---
    (
        "orchestration.run.create",
        AgentPolicyTier::WorkspaceScoped,
        "create orchestration run",
    ),
    (
        "orchestration.run.list",
        AgentPolicyTier::AutoAllow,
        "list orchestration runs",
    ),
    (
        "orchestration.task.create",
        AgentPolicyTier::WorkspaceScoped,
        "create orchestration task",
    ),
    (
        "orchestration.task.list",
        AgentPolicyTier::AutoAllow,
        "list orchestration tasks",
    ),
    (
        "orchestration.task.dispatch",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch orchestration task",
    ),
    (
        "orchestration.worker.done",
        AgentPolicyTier::WorkspaceScoped,
        "settle worker task",
    ),
    (
        "orchestration.mail.send",
        AgentPolicyTier::WorkspaceScoped,
        "send peer mail (peer-guarded)",
    ),
    (
        "orchestration.mail.list",
        AgentPolicyTier::AutoAllow,
        "list peer mailbox",
    ),
    (
        "orchestration.gate.list",
        AgentPolicyTier::AutoAllow,
        "list human decision gates",
    ),
    (
        "orchestration.gate.resolve",
        AgentPolicyTier::RequireHumanApproval,
        "resolve human decision gate",
    ),
    (
        "orchestration.coordinator.step",
        AgentPolicyTier::WorkspaceScoped,
        "advance coordinator step",
    ),
    ("bot.create", AgentPolicyTier::WorkspaceScoped, "create bot"),
    ("bot.list", AgentPolicyTier::AutoAllow, "list bots"),
    (
        "bot.memory.snapshot",
        AgentPolicyTier::AutoAllow,
        "snapshot bot memory",
    ),
    (
        "bot.memory.tidy",
        AgentPolicyTier::WorkspaceScoped,
        "tidy bot memory",
    ),
    (
        "bot.memory.undo",
        AgentPolicyTier::WorkspaceScoped,
        "undo bot memory tidy",
    ),
    (
        "bot.item.create",
        AgentPolicyTier::WorkspaceScoped,
        "create bot item",
    ),
    (
        "bot.item.update",
        AgentPolicyTier::WorkspaceScoped,
        "update bot item",
    ),
    (
        "bot.item.list",
        AgentPolicyTier::AutoAllow,
        "list bot items",
    ),
    (
        "bot.group.create",
        AgentPolicyTier::WorkspaceScoped,
        "create bot group",
    ),
    (
        "bot.group.halt",
        AgentPolicyTier::WorkspaceScoped,
        "halt bot group",
    ),
    (
        "bot.group.post",
        AgentPolicyTier::WorkspaceScoped,
        "post to bot group",
    ),
    (
        "automation.create",
        AgentPolicyTier::RequireHumanApproval,
        "create automation schedule/trigger",
    ),
    (
        "automation.update",
        AgentPolicyTier::RequireHumanApproval,
        "update automation schedule/trigger",
    ),
    (
        "automation.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete automation",
    ),
    (
        "automation.runNow",
        AgentPolicyTier::WorkspaceScoped,
        "run automation immediately",
    ),
    (
        "automation.list",
        AgentPolicyTier::AutoAllow,
        "list automations",
    ),
    (
        "automation.tick",
        AgentPolicyTier::WorkspaceScoped,
        "run scheduler tick",
    ),
    (
        "automation.triggerEvent",
        AgentPolicyTier::WorkspaceScoped,
        "trigger automation event",
    ),
    (
        "automation.runs",
        AgentPolicyTier::AutoAllow,
        "list automation runs",
    ),
    (
        "automation.run.complete",
        AgentPolicyTier::WorkspaceScoped,
        "complete automation run",
    ),
    (
        "webhook.verifyAndIngest",
        AgentPolicyTier::WorkspaceScoped,
        "ingest verified webhook",
    ),
    (
        "connector.config.add",
        AgentPolicyTier::RequireHumanApproval,
        "add external connector config",
    ),
    (
        "connector.config.list",
        AgentPolicyTier::AutoAllow,
        "list external connectors",
    ),
    (
        "connector.issue.upsert",
        AgentPolicyTier::WorkspaceScoped,
        "upsert cached issue",
    ),
    (
        "connector.issue.list",
        AgentPolicyTier::AutoAllow,
        "list cached issues",
    ),
    (
        "connector.jira.mdToAdf",
        AgentPolicyTier::AutoAllow,
        "convert Markdown to Jira ADF",
    ),
    (
        "connector.jira.adfToMd",
        AgentPolicyTier::AutoAllow,
        "convert Jira ADF to Markdown",
    ),
    (
        "wakatime.heartbeat.record",
        AgentPolicyTier::WorkspaceScoped,
        "record WakaTime heartbeat",
    ),
    (
        "wakatime.heartbeat.list",
        AgentPolicyTier::AutoAllow,
        "list WakaTime heartbeats",
    ),
    (
        "wakatime.status",
        AgentPolicyTier::AutoAllow,
        "read WakaTime integration status",
    ),
    (
        "wakatime.setApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may set WakaTime API key",
    ),
    (
        "wakatime.clearApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear WakaTime API key",
    ),
    (
        "wakatime.setOAuthToken",
        AgentPolicyTier::HardDeny,
        "only HumanUi may set WakaTime OAuth token",
    ),
    (
        "wakatime.clearOAuthToken",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear WakaTime OAuth token",
    ),
    (
        "wakatime.setRelayConfig",
        AgentPolicyTier::RequireHumanApproval,
        "update WakaTime relay configuration",
    ),
    (
        "wakatime.togglePause",
        AgentPolicyTier::AutoAllow,
        "pause or resume WakaTime heartbeat relay",
    ),
    (
        "wakatime.syncOpenProjects",
        AgentPolicyTier::AutoAllow,
        "sync open projects list for WakaTime relay",
    ),
    (
        "wakatime.flush",
        AgentPolicyTier::AutoAllow,
        "flush pending WakaTime heartbeats",
    ),
    (
        "wakatime.healthCheck",
        AgentPolicyTier::AutoAllow,
        "check WakaTime API connectivity",
    ),
    (
        "wakatime.refreshToday",
        AgentPolicyTier::AutoAllow,
        "refresh today's WakaTime coding summary",
    ),
    (
        "linear.status",
        AgentPolicyTier::AutoAllow,
        "read Linear integration status",
    ),
    (
        "linear.setApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may set Linear API key",
    ),
    (
        "linear.clearApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear Linear API key",
    ),
    (
        "linear.listTeams",
        AgentPolicyTier::AutoAllow,
        "list Linear teams",
    ),
    (
        "linear.listStates",
        AgentPolicyTier::AutoAllow,
        "list Linear workflow states",
    ),
    (
        "linear.listIssues",
        AgentPolicyTier::AutoAllow,
        "list Linear issues",
    ),
    (
        "linear.createIssue",
        AgentPolicyTier::RequireHumanApproval,
        "create Linear issue",
    ),
    (
        "linear.updateIssue",
        AgentPolicyTier::RequireHumanApproval,
        "update Linear issue",
    ),
    (
        "linear.addComment",
        AgentPolicyTier::RequireHumanApproval,
        "add comment to Linear issue",
    ),
    // --- Extensions, Rules, Memory, Skills, MCP & Plugins ---
    (
        "extensions.discoverGlobal",
        AgentPolicyTier::AutoAllow,
        "discover globally installed plugin repos, skills, and MCP servers",
    ),
    (
        "rules.read",
        AgentPolicyTier::AutoAllow,
        "read global agent rules",
    ),
    (
        "rules.sync",
        AgentPolicyTier::RequireHumanApproval,
        "sync global agent rules across targets",
    ),
    (
        "rules.status",
        AgentPolicyTier::AutoAllow,
        "inspect global agent rules disk symlink status",
    ),
    (
        "rules.unlink",
        AgentPolicyTier::RequireHumanApproval,
        "unlink global agent rule target symlink",
    ),
    (
        "memory.write",
        AgentPolicyTier::WorkspaceScoped,
        "write AI memory page",
    ),
    (
        "memory.read",
        AgentPolicyTier::AutoAllow,
        "read AI memory page",
    ),
    (
        "memory.list",
        AgentPolicyTier::AutoAllow,
        "list AI memory pages",
    ),
    (
        "memory.delete",
        AgentPolicyTier::WorkspaceScoped,
        "delete AI memory page",
    ),
    (
        "memory.search",
        AgentPolicyTier::AutoAllow,
        "search AI memory",
    ),
    ("memory.lint", AgentPolicyTier::AutoAllow, "lint AI memory"),
    (
        "memory.export",
        AgentPolicyTier::WorkspaceScoped,
        "export AI memory pages to disk",
    ),
    (
        "memory.import",
        AgentPolicyTier::WorkspaceScoped,
        "import AI memory pages from disk",
    ),
    (
        "skills.install",
        AgentPolicyTier::RequireHumanApproval,
        "install skill",
    ),
    ("skills.list", AgentPolicyTier::AutoAllow, "list skills"),
    (
        "mcp.server.add",
        AgentPolicyTier::RequireHumanApproval,
        "register MCP server",
    ),
    (
        "mcp.server.list",
        AgentPolicyTier::AutoAllow,
        "list MCP servers",
    ),
    (
        "mcp.server.toggle",
        AgentPolicyTier::WorkspaceScoped,
        "enable or disable MCP server",
    ),
    (
        "mcp.server.remove",
        AgentPolicyTier::RequireHumanApproval,
        "remove MCP server",
    ),
    (
        "mcp.sync",
        AgentPolicyTier::RequireHumanApproval,
        "sync MCP config across agent targets",
    ),
    (
        "mcp.bridge.spec",
        AgentPolicyTier::AutoAllow,
        "read MCP bridge spec",
    ),
    (
        "plugin.install",
        AgentPolicyTier::RequireStrong2Fa,
        "install plugin (Strong 2FA required)",
    ),
    ("plugin.list", AgentPolicyTier::AutoAllow, "list plugins"),
    (
        "plugin.consent",
        AgentPolicyTier::RequireStrong2Fa,
        "grant plugin capability (Strong 2FA required)",
    ),
    (
        "plugin.revoke",
        AgentPolicyTier::RequireHumanApproval,
        "revoke plugin",
    ),
    (
        "plugin.audit",
        AgentPolicyTier::AutoAllow,
        "read plugin audit trail",
    ),
    (
        "plugin.source.list",
        AgentPolicyTier::AutoAllow,
        "list external plugin sources",
    ),
    (
        "plugin.source.add",
        AgentPolicyTier::RequireHumanApproval,
        "add external plugin source",
    ),
    (
        "plugin.source.sync",
        AgentPolicyTier::WorkspaceScoped,
        "sync external plugin source",
    ),
    (
        "plugin.source.remove",
        AgentPolicyTier::RequireHumanApproval,
        "remove external plugin source",
    ),
    (
        "plugin.installFromSource",
        AgentPolicyTier::RequireHumanApproval,
        "install plugin from external source",
    ),
    (
        "plugin.toggle",
        AgentPolicyTier::WorkspaceScoped,
        "enable or disable installed plugin",
    ),
    (
        "plugin.uninstall",
        AgentPolicyTier::RequireHumanApproval,
        "uninstall plugin",
    ),
    // --- Remote, SSH, Pairing, WSL, VMs ---
    (
        "remote.ssh.add",
        AgentPolicyTier::RequireStrong2Fa,
        "add SSH host (Strong 2FA required)",
    ),
    (
        "remote.ssh.list",
        AgentPolicyTier::AutoAllow,
        "list SSH hosts",
    ),
    (
        "remote.ssh.verifyHostKey",
        AgentPolicyTier::RequireStrong2Fa,
        "pin/verify SSH host key",
    ),
    (
        "remote.ssh.forwardCreate",
        AgentPolicyTier::RequireHumanApproval,
        "create SSH port forward",
    ),
    (
        "remote.ssh.parseConfig",
        AgentPolicyTier::AutoAllow,
        "parse SSH config",
    ),
    (
        "remote.ssh.buildArgs",
        AgentPolicyTier::AutoAllow,
        "build SSH argv",
    ),
    (
        "remote.network.check",
        AgentPolicyTier::AutoAllow,
        "evaluate network source policy",
    ),
    (
        "remote.pair.createInvite",
        AgentPolicyTier::RequireStrong2Fa,
        "create machine pairing invite",
    ),
    (
        "remote.pair.accept",
        AgentPolicyTier::RequireStrong2Fa,
        "accept machine pairing invite",
    ),
    (
        "remote.pair.list",
        AgentPolicyTier::AutoAllow,
        "list paired servers",
    ),
    (
        "remote.pair.revoke",
        AgentPolicyTier::RequireStrong2Fa,
        "revoke paired server",
    ),
    (
        "remote.pair.checkAllowlist",
        AgentPolicyTier::AutoAllow,
        "check remote RPC allowlist",
    ),
    (
        "remote.wsl.canBoot",
        AgentPolicyTier::AutoAllow,
        "check WSL no-boot policy",
    ),
    (
        "remote.wsl.mapPath",
        AgentPolicyTier::AutoAllow,
        "map WSL/UNC path",
    ),
    (
        "remote.vm.recipeCreate",
        AgentPolicyTier::RequireHumanApproval,
        "create VM recipe",
    ),
    (
        "remote.vm.recipeList",
        AgentPolicyTier::AutoAllow,
        "list VM recipes",
    ),
    (
        "remote.vm.provision",
        AgentPolicyTier::RequireHumanApproval,
        "provision ephemeral VM",
    ),
    (
        "remote.vm.transition",
        AgentPolicyTier::RequireHumanApproval,
        "transition VM state",
    ),
    (
        "serve.service.spec",
        AgentPolicyTier::AutoAllow,
        "read headless service spec",
    ),
    // --- Browser, Emulator & Computer Use ---
    (
        "browser.binaries",
        AgentPolicyTier::AutoAllow,
        "detect browser binaries",
    ),
    (
        "browser.session.create",
        AgentPolicyTier::WorkspaceScoped,
        "create browser session",
    ),
    (
        "browser.session.list",
        AgentPolicyTier::AutoAllow,
        "list browser sessions",
    ),
    (
        "browser.session.navigate",
        AgentPolicyTier::WorkspaceScoped,
        "navigate browser session",
    ),
    (
        "browser.session.close",
        AgentPolicyTier::WorkspaceScoped,
        "close browser session",
    ),
    (
        "browser.snapshot.mask",
        AgentPolicyTier::AutoAllow,
        "mask sensitive browser snapshot",
    ),
    (
        "browser.proxy.check",
        AgentPolicyTier::AutoAllow,
        "check CDP proxy headers",
    ),
    (
        "emulator.lease.acquire",
        AgentPolicyTier::WorkspaceScoped,
        "acquire emulator lease",
    ),
    (
        "emulator.lease.release",
        AgentPolicyTier::WorkspaceScoped,
        "release emulator lease",
    ),
    (
        "emulator.lease.list",
        AgentPolicyTier::AutoAllow,
        "list emulator leases",
    ),
    (
        "computer.capabilities",
        AgentPolicyTier::AutoAllow,
        "probe computer-use capabilities",
    ),
    (
        "computer.guard.check",
        AgentPolicyTier::AutoAllow,
        "check computer-use safety guard",
    ),
    // --- Harpia Hub Collab (Team Design Reviews & Spatial Feedback) ---
    (
        "collab.member.list",
        AgentPolicyTier::AutoAllow,
        "list team collaboration members",
    ),
    (
        "collab.member.upsert",
        AgentPolicyTier::RequireHumanApproval,
        "add or modify local team collaboration member",
    ),
    (
        "collab.member.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete local team collaboration member",
    ),
    (
        "collab.topic.list",
        AgentPolicyTier::AutoAllow,
        "list team collaboration topics",
    ),
    (
        "collab.topic.create",
        AgentPolicyTier::WorkspaceScoped,
        "create team collaboration topic",
    ),
    (
        "collab.topic.update",
        AgentPolicyTier::WorkspaceScoped,
        "update team collaboration topic",
    ),
    (
        "collab.topic.markRead",
        AgentPolicyTier::WorkspaceScoped,
        "mark team collaboration topic read",
    ),
    (
        "collab.topic.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete team collaboration topic",
    ),
    (
        "collab.message.list",
        AgentPolicyTier::AutoAllow,
        "list team collaboration topic messages",
    ),
    (
        "collab.message.send",
        AgentPolicyTier::WorkspaceScoped,
        "share artifact or message to team collaboration topic",
    ),
    (
        "collab.decision.list",
        AgentPolicyTier::AutoAllow,
        "list team collaboration decisions",
    ),
    (
        "collab.decision.answer",
        AgentPolicyTier::RequireHumanApproval,
        "submit decision answer (requires human confirmation)",
    ),
    (
        "collab.decision.cancel",
        AgentPolicyTier::RequireHumanApproval,
        "cancel pending team decision",
    ),
    (
        "collab.decision.markResumed",
        AgentPolicyTier::WorkspaceScoped,
        "mark team decision as resumed by agent",
    ),
    (
        "collab.annotation.list",
        AgentPolicyTier::AutoAllow,
        "list spatial design review annotations",
    ),
    (
        "collab.annotation.create",
        AgentPolicyTier::WorkspaceScoped,
        "add spatial design review annotation",
    ),
    (
        "collab.annotation.update",
        AgentPolicyTier::WorkspaceScoped,
        "resolve or update spatial design review annotation",
    ),
    (
        "collab.annotation.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete spatial design review annotation",
    ),
    (
        "collab.feedback.bundle",
        AgentPolicyTier::AutoAllow,
        "read structured design review feedback bundle and spatial notes",
    ),
    (
        "hub.host.status",
        AgentPolicyTier::AutoAllow,
        "inspect local embedded Harpia Hub host status",
    ),
    (
        "hub.host.detectTunnels",
        AgentPolicyTier::AutoAllow,
        "detect local Tailscale or ngrok tunnel endpoints",
    ),
    (
        "hub.host.start",
        AgentPolicyTier::RequireHumanApproval,
        "start local embedded Harpia Hub Server",
    ),
    (
        "hub.host.stop",
        AgentPolicyTier::RequireHumanApproval,
        "stop local embedded Harpia Hub Server",
    ),
    (
        "hub.host.updatePublicUrl",
        AgentPolicyTier::RequireHumanApproval,
        "update public invite URL of local Harpia Hub Server",
    ),
    (
        "hub.connection.get",
        AgentPolicyTier::HardDeny,
        "Hub connection profile contains bearer token; never readable by AI agents",
    ),
    (
        "hub.connection.save",
        AgentPolicyTier::RequireStrong2Fa,
        "save sealed Harpia Hub connection credentials and fingerprint",
    ),
    (
        "hub.connection.clear",
        AgentPolicyTier::RequireStrong2Fa,
        "clear saved Harpia Hub connection credentials",
    ),
    (
        "hub.pq.status",
        AgentPolicyTier::AutoAllow,
        "inspect active Harpia Hub post-quantum security posture",
    ),
    (
        "hub.pq.connect",
        AgentPolicyTier::RequireStrong2Fa,
        "establish Harpia Hub post-quantum channel with pinned server fingerprint",
    ),
    (
        "hub.pq.disconnect",
        AgentPolicyTier::RequireHumanApproval,
        "disconnect Harpia Hub post-quantum channel",
    ),
    (
        "hub.pq.rpc",
        AgentPolicyTier::HardDeny,
        "raw PQ RPC tunnel is human-UI only; agents must call governed collab.* RPCs",
    ),
    (
        "hub.pq.pinMemberKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may pin teammate post-quantum identity public keys",
    ),
    (
        "hub.pq.verifyDecision",
        AgentPolicyTier::AutoAllow,
        "verify hybrid Ed25519 + ML-DSA-87 decision signature locally",
    ),
    (
        "studio.playbook.list",
        AgentPolicyTier::AutoAllow,
        "list native Harpia UI Studio and Database Diagram playbooks",
    ),
    (
        "studio.preview.stage",
        AgentPolicyTier::AutoAllow,
        "stage an isolated sandboxed HTML artifact preview on local loopback",
    ),
    (
        "studio.draft.list",
        AgentPolicyTier::AutoAllow,
        "list private local Design Studio drafts and their rounds",
    ),
    (
        "studio.draft.create",
        AgentPolicyTier::WorkspaceScoped,
        "save a private local Design Studio draft for interactive self-review before sharing",
    ),
    (
        "studio.draft.updateAnnotations",
        AgentPolicyTier::WorkspaceScoped,
        "update local spatial area notes on a private Design Studio draft",
    ),
    (
        "studio.draft.markShared",
        AgentPolicyTier::WorkspaceScoped,
        "link a private Design Studio draft to a shared Harpia Hub team topic",
    ),
    (
        "studio.draft.delete",
        AgentPolicyTier::WorkspaceScoped,
        "delete a private local Design Studio draft",
    ),
    (
        "studio.playbook.get",
        AgentPolicyTier::AutoAllow,
        "read native Harpia UI Studio or Database Diagram workflow playbook",
    ),
    (
        "studio.skills.sync",
        AgentPolicyTier::RequireHumanApproval,
        "sync native Harpia Studio delegation skills into global agent skill directories",
    ),
    (
        "studio.ui.lint",
        AgentPolicyTier::AutoAllow,
        "run pure-Rust deterministic UI slop and craft linter on workspace files",
    ),
    (
        "studio.ui.inspect",
        AgentPolicyTier::AutoAllow,
        "extract real design tokens, component graph, styles, icons, and region IDs from source",
    ),
    (
        "studio.ui.renderSource",
        AgentPolicyTier::WorkspaceScoped,
        "compile live React/React Native components directly from source with optional virtual overrides",
    ),
    (
        "studio.ui.captureScript",
        AgentPolicyTier::AutoAllow,
        "get live DOM + computed style + region-marker capture snippet for running web apps",
    ),
    (
        "studio.ui.captureUrl",
        AgentPolicyTier::WorkspaceScoped,
        "capture a live local/web URL in headless Chromium into region-marked HTML",
    ),
    (
        "studio.ui.verifyExplore",
        AgentPolicyTier::AutoAllow,
        "verify compiled UI Show/Explore artifact in headless Chromium for JS errors, icons, and layout leaks",
    ),
    (
        "studio.ui.wiring.snapshot",
        AgentPolicyTier::AutoAllow,
        "capture interactive wiring snapshot before UI refactor",
    ),
    (
        "studio.ui.wiring.compare",
        AgentPolicyTier::AutoAllow,
        "verify zero dropped interactive controls or test IDs after UI refactor",
    ),
    (
        "studio.ui.breakFixtures",
        AgentPolicyTier::AutoAllow,
        "fetch realistic adversarial Break-UI stress-test fixtures",
    ),
    (
        "studio.ui.buildShow",
        AgentPolicyTier::WorkspaceScoped,
        "compile zero-emulator UI Show preview artifact and optionally share to Collab",
    ),
    (
        "studio.ui.buildExplore",
        AgentPolicyTier::WorkspaceScoped,
        "compile divergent 2-5 variant UI Explore artifact and optionally share to Collab",
    ),
    (
        "studio.db.introspect",
        AgentPolicyTier::AutoAllow,
        "introspect SQL, Prisma, TypeORM, or Drizzle database schema from workspace or Git ref",
    ),
    (
        "studio.db.diff",
        AgentPolicyTier::AutoAllow,
        "compute Before/After database schema diff with migration risks and SQL preview",
    ),
    (
        "studio.db.renderDiagram",
        AgentPolicyTier::WorkspaceScoped,
        "render interactive Database ERD or Before/After Diff HTML diagram and optionally share to Collab",
    ),
    // --- Vault & Shield Extended (W1B) ---
    (
        "vault.cli.delete",
        AgentPolicyTier::HardDeny,
        "only HumanUi may delete CLI Vault profiles",
    ),
    (
        "vault.cli.update",
        AgentPolicyTier::HardDeny,
        "only HumanUi may update CLI Vault profiles",
    ),
    (
        "vault.cli.resync",
        AgentPolicyTier::HardDeny,
        "only HumanUi may resync CLI Vault profiles from host credentials",
    ),
    (
        "vault.apikey.reveal",
        AgentPolicyTier::HardDeny,
        "only HumanUi may reveal sealed API key plaintext",
    ),
    (
        "vault.apikey.update",
        AgentPolicyTier::HardDeny,
        "only HumanUi may update sealed API keys",
    ),
    (
        "policy.shield.getConfig",
        AgentPolicyTier::AutoAllow,
        "read Secret Shield configuration",
    ),
    (
        "policy.shield.updateConfig",
        AgentPolicyTier::HardDeny,
        "only HumanUi may modify Secret Shield configuration",
    ),
    // --- Memory, Skills & Linear Extended (W1C) ---
    (
        "memory.config.get",
        AgentPolicyTier::AutoAllow,
        "read AI memory configuration",
    ),
    (
        "memory.config.update",
        AgentPolicyTier::WorkspaceScoped,
        "update AI memory configuration",
    ),
    (
        "skills.installBuiltin",
        AgentPolicyTier::RequireHumanApproval,
        "install built-in skill into managed skills directory",
    ),
    (
        "skills.previewDelete",
        AgentPolicyTier::AutoAllow,
        "preview files removed when deleting a skill",
    ),
    (
        "skills.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete managed skill",
    ),
    (
        "linear.searchIssues",
        AgentPolicyTier::AutoAllow,
        "search Linear issues",
    ),
    (
        "linear.getIssue",
        AgentPolicyTier::AutoAllow,
        "read Linear issue details",
    ),
    (
        "linear.issueComments",
        AgentPolicyTier::AutoAllow,
        "read Linear issue comments",
    ),
    (
        "linear.teamLabels",
        AgentPolicyTier::AutoAllow,
        "list Linear team labels",
    ),
    (
        "linear.teamMembers",
        AgentPolicyTier::AutoAllow,
        "list Linear team members",
    ),
    (
        "linear.listProjects",
        AgentPolicyTier::AutoAllow,
        "list Linear projects",
    ),
    (
        "linear.getProject",
        AgentPolicyTier::AutoAllow,
        "read Linear project details",
    ),
    (
        "linear.createProject",
        AgentPolicyTier::RequireHumanApproval,
        "create Linear project",
    ),
    (
        "linear.listProjectIssues",
        AgentPolicyTier::AutoAllow,
        "list issues in a Linear project",
    ),
    (
        "linear.listCustomViews",
        AgentPolicyTier::AutoAllow,
        "list Linear custom views",
    ),
    (
        "linear.getCustomView",
        AgentPolicyTier::AutoAllow,
        "read Linear custom view details",
    ),
    (
        "linear.listCustomViewIssues",
        AgentPolicyTier::AutoAllow,
        "list issues in a Linear custom view",
    ),
    (
        "linear.listCustomViewProjects",
        AgentPolicyTier::AutoAllow,
        "list projects in a Linear custom view",
    ),
    // --- Multi-Repo Workspaces Extended (W1D) ---
    (
        "workspace.addRepoWorktree",
        AgentPolicyTier::WorkspaceScoped,
        "add repository worktree to multi-repo workspace",
    ),
    (
        "workspace.removeRepoWorktree",
        AgentPolicyTier::RequireHumanApproval,
        "remove repository worktree from multi-repo workspace",
    ),
    (
        "workspace.deleteMultiRepo",
        AgentPolicyTier::RequireHumanApproval,
        "delete multi-repo workspace and companion worktrees",
    ),
    (
        "workspace.previewNestedRemoval",
        AgentPolicyTier::AutoAllow,
        "preview nested worktrees before removal",
    ),
    // --- Git Advanced Workflows (W2C) ---
    (
        "git.abortMerge",
        AgentPolicyTier::RequireHumanApproval,
        "abort in-progress git merge",
    ),
    (
        "git.completeMerge",
        AgentPolicyTier::WorkspaceScoped,
        "complete resolved git merge commit",
    ),
    (
        "git.resolveConflict",
        AgentPolicyTier::WorkspaceScoped,
        "resolve conflicted file in git working tree",
    ),
    (
        "git.cherryPick",
        AgentPolicyTier::WorkspaceScoped,
        "cherry-pick git commit into workspace",
    ),
    (
        "git.revert",
        AgentPolicyTier::WorkspaceScoped,
        "revert git commit in workspace",
    ),
    (
        "git.sequencerAbort",
        AgentPolicyTier::RequireHumanApproval,
        "abort active git sequencer operation",
    ),
    (
        "git.sequencerContinue",
        AgentPolicyTier::WorkspaceScoped,
        "continue active git sequencer operation",
    ),
    (
        "git.fastForward",
        AgentPolicyTier::WorkspaceScoped,
        "fast-forward git branch to target ref",
    ),
    (
        "git.forkSync",
        AgentPolicyTier::WorkspaceScoped,
        "sync local fork branch with upstream remote",
    ),
    (
        "git.syncLocalBaseBranch",
        AgentPolicyTier::WorkspaceScoped,
        "sync local base branch with remote",
    ),
    (
        "git.undoLocalBaseBranchSync",
        AgentPolicyTier::RequireHumanApproval,
        "undo previous local base branch sync",
    ),
    (
        "git.localBaseBranchSyncStatus",
        AgentPolicyTier::AutoAllow,
        "read local base branch sync status",
    ),
    (
        "git.conflictOperation",
        AgentPolicyTier::AutoAllow,
        "detect active git conflict operation",
    ),
    (
        "git.branchDiff",
        AgentPolicyTier::AutoAllow,
        "read git branch diff stat and patch",
    ),
    (
        "git.localBranches",
        AgentPolicyTier::AutoAllow,
        "list local git branches",
    ),
    (
        "git.atRiskLocalFiles",
        AgentPolicyTier::AutoAllow,
        "list uncommitted or untracked local files at risk",
    ),
    (
        "git.remoteUrls",
        AgentPolicyTier::AutoAllow,
        "resolve hosted remote web URLs for commits or files",
    ),
    (
        "git.generateCommitMessage",
        AgentPolicyTier::AutoAllow,
        "generate deterministic commit message from git diff",
    ),
    (
        "git.generatePullRequestFields",
        AgentPolicyTier::AutoAllow,
        "generate deterministic pull request title and description from git diff",
    ),
    // --- Accounts Bridge (accounts.bridge.*) ---
    (
        "accounts.bridge.snapshot",
        AgentPolicyTier::AutoAllow,
        "read redacted provider accounts snapshot",
    ),
    (
        "accounts.bridge.add",
        AgentPolicyTier::HardDeny,
        "only HumanUi may add provider account credentials",
    ),
    (
        "accounts.bridge.reauth",
        AgentPolicyTier::HardDeny,
        "only HumanUi may reauthenticate provider accounts",
    ),
    (
        "accounts.bridge.cancelLogin",
        AgentPolicyTier::RequireHumanApproval,
        "cancel pending provider CLI login flow",
    ),
    (
        "accounts.bridge.pendingLoginUrl",
        AgentPolicyTier::AutoAllow,
        "read pending provider login URL",
    ),
    (
        "accounts.bridge.select",
        AgentPolicyTier::RequireHumanApproval,
        "switch active provider account",
    ),
    (
        "accounts.bridge.rename",
        AgentPolicyTier::RequireHumanApproval,
        "rename provider account label",
    ),
    (
        "accounts.bridge.remove",
        AgentPolicyTier::HardDeny,
        "only HumanUi may remove provider accounts",
    ),
    (
        "accounts.bridge.reorder",
        AgentPolicyTier::RequireHumanApproval,
        "reorder provider accounts",
    ),
    (
        "accounts.bridge.consumeCodexResetCredit",
        AgentPolicyTier::RequireHumanApproval,
        "consume Codex reset credit",
    ),
    (
        "accounts.bridge.useClaudeResetGrant",
        AgentPolicyTier::RequireHumanApproval,
        "use Claude reset grant",
    ),
    (
        "accounts.bridge.providerStatus",
        AgentPolicyTier::AutoAllow,
        "read provider authentication status",
    ),
    (
        "accounts.bridge.saveProviderCredential",
        AgentPolicyTier::HardDeny,
        "only HumanUi may store provider credentials",
    ),
    (
        "accounts.bridge.clearProviderCredential",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear provider credentials",
    ),
    (
        "accounts.bridge.antigravityState",
        AgentPolicyTier::AutoAllow,
        "read Antigravity account bridge state",
    ),
    (
        "accounts.bridge.antigravityLoginRevision",
        AgentPolicyTier::AutoAllow,
        "read Antigravity login revision counter",
    ),
    (
        "accounts.bridge.antigravityMoveUnheldTerminals",
        AgentPolicyTier::RequireHumanApproval,
        "move unheld Antigravity terminals after account switch",
    ),
    (
        "accounts.bridge.antigravityChatAuthDetect",
        AgentPolicyTier::AutoAllow,
        "detect Antigravity chat auth status",
    ),
    (
        "accounts.bridge.antigravityChatAuthGet",
        AgentPolicyTier::AutoAllow,
        "read Antigravity chat auth configuration",
    ),
    (
        "accounts.bridge.antigravityChatAuthApply",
        AgentPolicyTier::HardDeny,
        "only HumanUi may modify Antigravity chat auth configuration",
    ),
    (
        "accounts.bridge.antigravityChatSignInStart",
        AgentPolicyTier::HardDeny,
        "only HumanUi may initiate Antigravity chat sign-in",
    ),
    (
        "accounts.bridge.antigravityChatSignInStatus",
        AgentPolicyTier::AutoAllow,
        "read Antigravity chat sign-in status",
    ),
    (
        "accounts.bridge.antigravityChatSignInCancel",
        AgentPolicyTier::RequireHumanApproval,
        "cancel Antigravity chat sign-in flow",
    ),
    (
        "accounts.bridge.antigravityChatSignInComplete",
        AgentPolicyTier::HardDeny,
        "only HumanUi may complete Antigravity chat sign-in callback",
    ),
    (
        "accounts.bridge.listData",
        AgentPolicyTier::AutoAllow,
        "list provider data accounts",
    ),
    (
        "accounts.bridge.addData",
        AgentPolicyTier::HardDeny,
        "only HumanUi may add provider data accounts",
    ),
    (
        "accounts.bridge.selectData",
        AgentPolicyTier::RequireHumanApproval,
        "select active provider data account",
    ),
    (
        "accounts.bridge.removeData",
        AgentPolicyTier::HardDeny,
        "only HumanUi may remove provider data accounts",
    ),
    // --- Chat Advanced (chat.*) ---
    (
        "chat.compact",
        AgentPolicyTier::WorkspaceScoped,
        "compact chat thread history",
    ),
    (
        "chat.rename",
        AgentPolicyTier::WorkspaceScoped,
        "rename chat thread",
    ),
    (
        "chat.close",
        AgentPolicyTier::WorkspaceScoped,
        "close chat thread",
    ),
    (
        "chat.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete chat thread and metadata",
    ),
    (
        "chat.threadMeta",
        AgentPolicyTier::AutoAllow,
        "read chat thread metadata",
    ),
    (
        "chat.attachment.uploadStart",
        AgentPolicyTier::WorkspaceScoped,
        "start staged chat attachment upload",
    ),
    (
        "chat.attachment.uploadAppend",
        AgentPolicyTier::WorkspaceScoped,
        "append chunk to staged chat attachment upload",
    ),
    (
        "chat.attachment.uploadCommit",
        AgentPolicyTier::WorkspaceScoped,
        "commit staged chat attachment upload",
    ),
    (
        "chat.attachment.uploadAbort",
        AgentPolicyTier::WorkspaceScoped,
        "abort staged chat attachment upload",
    ),
    (
        "chat.attachment.saveTemp",
        AgentPolicyTier::WorkspaceScoped,
        "save temporary chat attachment",
    ),
    (
        "chat.attachment.read",
        AgentPolicyTier::AutoAllow,
        "read chat attachment",
    ),
    (
        "chat.attachment.readTextChunk",
        AgentPolicyTier::AutoAllow,
        "read text chunk from chat attachment",
    ),
    (
        "chat.createRequest",
        AgentPolicyTier::WorkspaceScoped,
        "create pending chat approval or question request",
    ),
    (
        "chat.respondApproval",
        AgentPolicyTier::HardDeny,
        "only HumanUi may respond to chat approval requests",
    ),
    (
        "chat.respondQuestion",
        AgentPolicyTier::HardDeny,
        "only HumanUi may respond to chat user questions",
    ),
    (
        "chat.currentRequests",
        AgentPolicyTier::AutoAllow,
        "list pending chat requests",
    ),
    (
        "chat.conversationOutline",
        AgentPolicyTier::AutoAllow,
        "compute chat conversation outline",
    ),
    (
        "chat.discoverModels",
        AgentPolicyTier::AutoAllow,
        "discover installed chat models",
    ),
    // --- GitHub CLI Bridge (github.cli.*) ---
    (
        "github.cli.viewer",
        AgentPolicyTier::AutoAllow,
        "read authenticated GitHub viewer",
    ),
    (
        "github.cli.diagnoseAuth",
        AgentPolicyTier::AutoAllow,
        "diagnose GitHub CLI authentication status",
    ),
    (
        "github.cli.rateLimit",
        AgentPolicyTier::AutoAllow,
        "read GitHub API rate limit status",
    ),
    (
        "github.cli.repoSlug",
        AgentPolicyTier::AutoAllow,
        "resolve GitHub owner/repo slug for local repository",
    ),
    (
        "github.cli.repoUpstream",
        AgentPolicyTier::AutoAllow,
        "resolve GitHub upstream repository info",
    ),
    (
        "github.cli.repoIssueSource",
        AgentPolicyTier::AutoAllow,
        "resolve GitHub issue source for repository",
    ),
    (
        "github.cli.prForBranch",
        AgentPolicyTier::AutoAllow,
        "look up GitHub pull request for branch",
    ),
    (
        "github.cli.hostedReviewForBranch",
        AgentPolicyTier::AutoAllow,
        "look up hosted GitHub review details for branch",
    ),
    (
        "github.cli.getCreationEligibility",
        AgentPolicyTier::AutoAllow,
        "check pull request creation eligibility",
    ),
    (
        "github.cli.createPr",
        AgentPolicyTier::RequireHumanApproval,
        "create GitHub pull request",
    ),
    (
        "github.cli.createStackedPr",
        AgentPolicyTier::RequireHumanApproval,
        "create stacked GitHub pull request",
    ),
    (
        "github.cli.listWorkItems",
        AgentPolicyTier::AutoAllow,
        "list GitHub issues and pull requests",
    ),
    (
        "github.cli.countWorkItems",
        AgentPolicyTier::AutoAllow,
        "count GitHub work items",
    ),
    (
        "github.cli.listIssues",
        AgentPolicyTier::AutoAllow,
        "list GitHub issues",
    ),
    (
        "github.cli.getIssue",
        AgentPolicyTier::AutoAllow,
        "read GitHub issue details",
    ),
    (
        "github.cli.getWorkItem",
        AgentPolicyTier::AutoAllow,
        "read GitHub work item",
    ),
    (
        "github.cli.getWorkItemByOwnerRepo",
        AgentPolicyTier::AutoAllow,
        "read GitHub work item by owner and repo",
    ),
    (
        "github.cli.getWorkItemDetails",
        AgentPolicyTier::AutoAllow,
        "read detailed GitHub work item",
    ),
    (
        "github.cli.createIssue",
        AgentPolicyTier::RequireHumanApproval,
        "create GitHub issue",
    ),
    (
        "github.cli.updateIssue",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub issue",
    ),
    (
        "github.cli.addIssueComment",
        AgentPolicyTier::RequireHumanApproval,
        "post comment on GitHub issue or pull request",
    ),
    (
        "github.cli.addPrReviewComment",
        AgentPolicyTier::RequireHumanApproval,
        "post inline pull request review comment",
    ),
    (
        "github.cli.addPrReviewCommentReply",
        AgentPolicyTier::RequireHumanApproval,
        "reply to pull request review comment",
    ),
    (
        "github.cli.prChecks",
        AgentPolicyTier::AutoAllow,
        "list GitHub pull request checks",
    ),
    (
        "github.cli.prCheckDetails",
        AgentPolicyTier::AutoAllow,
        "read GitHub pull request check run details",
    ),
    (
        "github.cli.rerunPrChecks",
        AgentPolicyTier::RequireHumanApproval,
        "rerun GitHub pull request checks",
    ),
    (
        "github.cli.prComments",
        AgentPolicyTier::AutoAllow,
        "read GitHub pull request comments",
    ),
    (
        "github.cli.prFileContents",
        AgentPolicyTier::AutoAllow,
        "read GitHub pull request file contents",
    ),
    (
        "github.cli.setPrCommentReaction",
        AgentPolicyTier::RequireHumanApproval,
        "toggle reaction on GitHub pull request comment",
    ),
    (
        "github.cli.resolveReviewThread",
        AgentPolicyTier::RequireHumanApproval,
        "resolve or unresolve GitHub review thread",
    ),
    (
        "github.cli.mergePr",
        AgentPolicyTier::RequireHumanApproval,
        "merge GitHub pull request",
    ),
    (
        "github.cli.markPrReadyForReview",
        AgentPolicyTier::RequireHumanApproval,
        "mark draft GitHub pull request ready for review",
    ),
    (
        "github.cli.updatePrState",
        AgentPolicyTier::RequireHumanApproval,
        "open or close GitHub pull request",
    ),
    (
        "github.cli.updatePrTitle",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub pull request title",
    ),
    (
        "github.cli.setPrAutoMerge",
        AgentPolicyTier::RequireHumanApproval,
        "enable or disable GitHub pull request auto-merge",
    ),
    (
        "github.cli.setPrFileViewed",
        AgentPolicyTier::RequireHumanApproval,
        "mark GitHub pull request file viewed",
    ),
    (
        "github.cli.requestPrReviewers",
        AgentPolicyTier::RequireHumanApproval,
        "request GitHub pull request reviewers",
    ),
    (
        "github.cli.removePrReviewers",
        AgentPolicyTier::RequireHumanApproval,
        "remove GitHub pull request reviewers",
    ),
    (
        "github.cli.listLabels",
        AgentPolicyTier::AutoAllow,
        "list GitHub repository labels",
    ),
    (
        "github.cli.listAssignableUsers",
        AgentPolicyTier::AutoAllow,
        "list assignable GitHub repository users",
    ),
    (
        "github.cli.listBindableAccounts",
        AgentPolicyTier::AutoAllow,
        "list bindable GitHub CLI accounts",
    ),
    (
        "github.cli.validateAccountBinding",
        AgentPolicyTier::AutoAllow,
        "validate GitHub CLI account binding",
    ),
    (
        "github.cli.project.listAccessible",
        AgentPolicyTier::AutoAllow,
        "list accessible GitHub Projects",
    ),
    (
        "github.cli.project.resolveRef",
        AgentPolicyTier::AutoAllow,
        "resolve GitHub Project reference",
    ),
    (
        "github.cli.project.listViews",
        AgentPolicyTier::AutoAllow,
        "list views in a GitHub Project",
    ),
    (
        "github.cli.project.viewTable",
        AgentPolicyTier::AutoAllow,
        "read GitHub Project view table",
    ),
    (
        "github.cli.project.updateItemField",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub Project item field",
    ),
    (
        "github.cli.project.clearItemField",
        AgentPolicyTier::RequireHumanApproval,
        "clear GitHub Project item field",
    ),
    (
        "github.cli.project.workItemDetailsBySlug",
        AgentPolicyTier::AutoAllow,
        "read GitHub Project work item details by slug",
    ),
    (
        "github.cli.project.updateIssueBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub issue by slug",
    ),
    (
        "github.cli.project.updatePullRequestBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub pull request by slug",
    ),
    (
        "github.cli.project.addIssueCommentBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "add comment on GitHub issue by slug",
    ),
    (
        "github.cli.project.updateIssueCommentBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub issue comment by slug",
    ),
    (
        "github.cli.project.deleteIssueCommentBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "delete GitHub issue comment by slug",
    ),
    (
        "github.cli.project.listLabelsBySlug",
        AgentPolicyTier::AutoAllow,
        "list GitHub labels by slug",
    ),
    (
        "github.cli.project.listAssignableUsersBySlug",
        AgentPolicyTier::AutoAllow,
        "list assignable GitHub users by slug",
    ),
    (
        "github.cli.project.listIssueTypesBySlug",
        AgentPolicyTier::AutoAllow,
        "list GitHub issue types by slug",
    ),
    (
        "github.cli.project.updateIssueTypeBySlug",
        AgentPolicyTier::RequireHumanApproval,
        "update GitHub issue type by slug",
    ),
    // --- Terminal, Ports, Files & Clipboard Extended ---
    (
        "ports.kill",
        AgentPolicyTier::RequireHumanApproval,
        "terminate process listening on local port",
    ),
    (
        "ports.probePage",
        AgentPolicyTier::AutoAllow,
        "probe local HTTP service page title",
    ),
    (
        "terminal.ext.inspectProcess",
        AgentPolicyTier::AutoAllow,
        "inspect terminal process tree",
    ),
    (
        "terminal.ext.artifactWrite",
        AgentPolicyTier::WorkspaceScoped,
        "write terminal output artifact",
    ),
    (
        "terminal.ext.artifactRead",
        AgentPolicyTier::AutoAllow,
        "read terminal output artifact",
    ),
    (
        "terminal.ext.artifactReadChunk",
        AgentPolicyTier::AutoAllow,
        "read chunk from terminal output artifact",
    ),
    (
        "terminal.ext.artifactPreview",
        AgentPolicyTier::AutoAllow,
        "preview terminal output artifact",
    ),
    (
        "terminal.ext.resolvePath",
        AgentPolicyTier::AutoAllow,
        "resolve terminal hyperlink file path",
    ),
    (
        "terminal.ext.readKittyFile",
        AgentPolicyTier::AutoAllow,
        "read Kitty graphics protocol file",
    ),
    (
        "files.ext.formatText",
        AgentPolicyTier::AutoAllow,
        "format source text",
    ),
    (
        "files.ext.prepareDroppedPaths",
        AgentPolicyTier::WorkspaceScoped,
        "prepare dropped file paths for workspace attachment",
    ),
    (
        "files.ext.readLocalLogTail",
        AgentPolicyTier::AutoAllow,
        "read tail of local application log",
    ),
    (
        "files.ext.copyDownload",
        AgentPolicyTier::WorkspaceScoped,
        "copy downloaded file into workspace destination",
    ),
    (
        "clipboard.saveImageAsTempFile",
        AgentPolicyTier::WorkspaceScoped,
        "save clipboard image to temporary file",
    ),
    (
        "clipboard.startImageUpload",
        AgentPolicyTier::WorkspaceScoped,
        "start chunked clipboard image upload",
    ),
    (
        "clipboard.appendImageUploadChunk",
        AgentPolicyTier::WorkspaceScoped,
        "append chunk to clipboard image upload",
    ),
    (
        "clipboard.commitImageUpload",
        AgentPolicyTier::WorkspaceScoped,
        "commit chunked clipboard image upload",
    ),
    (
        "clipboard.abortImageUpload",
        AgentPolicyTier::WorkspaceScoped,
        "abort chunked clipboard image upload",
    ),
    // --- AI Vault (aiVault.*) ---
    (
        "aiVault.listSessions",
        AgentPolicyTier::AutoAllow,
        "list indexed AI sessions",
    ),
    (
        "aiVault.getFirstUserPrompt",
        AgentPolicyTier::AutoAllow,
        "read first user prompt of an AI session",
    ),
    (
        "aiVault.resolveSessionTitles",
        AgentPolicyTier::AutoAllow,
        "resolve titles for AI sessions",
    ),
    (
        "aiVault.deleteSession",
        AgentPolicyTier::RequireHumanApproval,
        "delete AI session file from disk",
    ),
    (
        "aiVault.prepareSessionResume",
        AgentPolicyTier::WorkspaceScoped,
        "prepare AI session resume launch spec",
    ),
    (
        "aiVault.prepareSessionHandoff",
        AgentPolicyTier::WorkspaceScoped,
        "prepare AI session handoff bundle",
    ),
    (
        "aiVault.setSearchEnabled",
        AgentPolicyTier::WorkspaceScoped,
        "toggle AI Vault search indexing",
    ),
    (
        "aiVault.searchStatus",
        AgentPolicyTier::AutoAllow,
        "read AI Vault search index status",
    ),
    (
        "aiVault.getSearchStatus",
        AgentPolicyTier::AutoAllow,
        "read AI Vault search index status",
    ),
    (
        "aiVault.clearSearchIndex",
        AgentPolicyTier::RequireHumanApproval,
        "clear AI Vault search index",
    ),
    (
        "aiVault.searchSessions",
        AgentPolicyTier::AutoAllow,
        "search indexed AI sessions",
    ),
    (
        "aiVault.getScanProgress",
        AgentPolicyTier::AutoAllow,
        "read AI Vault scan progress",
    ),
    (
        "aiVault.listSubagentSessions",
        AgentPolicyTier::AutoAllow,
        "list subagent sessions under a parent session",
    ),
    // --- Orchestration Bridge (orchestration.*) ---
    (
        "orchestration.sessionWorkers",
        AgentPolicyTier::AutoAllow,
        "list workers for an orchestration session",
    ),
    (
        "orchestration.sessionAddress",
        AgentPolicyTier::AutoAllow,
        "read orchestration session address",
    ),
    (
        "orchestration.partyLocation",
        AgentPolicyTier::AutoAllow,
        "read orchestration party location",
    ),
    (
        "orchestration.workerDockRead",
        AgentPolicyTier::AutoAllow,
        "read orchestration worker dock state",
    ),
    (
        "orchestration.workerDockStop",
        AgentPolicyTier::WorkspaceScoped,
        "stop docked orchestration worker",
    ),
    (
        "orchestration.workerDockAcknowledge",
        AgentPolicyTier::WorkspaceScoped,
        "acknowledge settled orchestration worker",
    ),
    (
        "orchestration.workerStop",
        AgentPolicyTier::WorkspaceScoped,
        "stop orchestration worker",
    ),
    (
        "orchestration.workerKeepOpen",
        AgentPolicyTier::WorkspaceScoped,
        "mark orchestration worker pane keep-open",
    ),
    (
        "orchestration.workerAutoClose",
        AgentPolicyTier::WorkspaceScoped,
        "configure orchestration worker auto-close",
    ),
    (
        "orchestration.dispatchShow",
        AgentPolicyTier::AutoAllow,
        "inspect orchestration dispatch record",
    ),
    (
        "orchestration.workerApprovals",
        AgentPolicyTier::AutoAllow,
        "list pending worker approvals",
    ),
    (
        "orchestration.approvalAnswer",
        AgentPolicyTier::HardDeny,
        "only HumanUi may answer orchestration approval gates",
    ),
    (
        "orchestration.activity",
        AgentPolicyTier::AutoAllow,
        "read orchestration activity feed",
    ),
    // --- Plugins, Crash Reports, Diagnostics & Updater Extended ---
    (
        "plugins.ext.listMarketplaces",
        AgentPolicyTier::AutoAllow,
        "list configured plugin marketplaces",
    ),
    (
        "plugins.ext.addMarketplace",
        AgentPolicyTier::RequireHumanApproval,
        "add plugin marketplace source",
    ),
    (
        "plugins.ext.removeMarketplace",
        AgentPolicyTier::RequireHumanApproval,
        "remove plugin marketplace source",
    ),
    (
        "plugins.ext.refreshMarketplaces",
        AgentPolicyTier::WorkspaceScoped,
        "refresh plugin marketplace index",
    ),
    (
        "plugins.ext.getInstalledManifest",
        AgentPolicyTier::AutoAllow,
        "read installed plugin manifest",
    ),
    (
        "plugins.ext.getSettings",
        AgentPolicyTier::AutoAllow,
        "read plugin settings",
    ),
    (
        "plugins.ext.setSettings",
        AgentPolicyTier::RequireHumanApproval,
        "update plugin settings",
    ),
    (
        "plugins.ext.getAutoUpdateState",
        AgentPolicyTier::AutoAllow,
        "read plugin auto-update state",
    ),
    (
        "plugins.ext.setAutoUpdateState",
        AgentPolicyTier::RequireHumanApproval,
        "update plugin auto-update state",
    ),
    (
        "plugins.ext.getInstallCounts",
        AgentPolicyTier::AutoAllow,
        "read plugin install counts",
    ),
    (
        "plugins.ext.takeUpdateReviewNotices",
        AgentPolicyTier::AutoAllow,
        "read pending plugin update review notices",
    ),
    (
        "plugins.ext.takeRequiredPluginFailures",
        AgentPolicyTier::AutoAllow,
        "read required plugin failure notices",
    ),
    (
        "plugins.ext.invokeCommand",
        AgentPolicyTier::RequireHumanApproval,
        "invoke plugin command",
    ),
    (
        "plugins.ext.editorSaveHook",
        AgentPolicyTier::WorkspaceScoped,
        "notify plugins of editor save event",
    ),
    (
        "plugins.ext.getLogs",
        AgentPolicyTier::AutoAllow,
        "read plugin execution logs",
    ),
    (
        "crashReports.recordRendererError",
        AgentPolicyTier::WorkspaceScoped,
        "record renderer crash error",
    ),
    (
        "crashReports.recordBreadcrumb",
        AgentPolicyTier::WorkspaceScoped,
        "record crash report breadcrumb",
    ),
    (
        "crashReports.getLatestPending",
        AgentPolicyTier::AutoAllow,
        "read latest pending crash report",
    ),
    (
        "crashReports.getLatestReport",
        AgentPolicyTier::AutoAllow,
        "read latest crash report",
    ),
    (
        "crashReports.dismiss",
        AgentPolicyTier::WorkspaceScoped,
        "dismiss crash report banner",
    ),
    (
        "crashReports.copyLatestDiagnostics",
        AgentPolicyTier::WorkspaceScoped,
        "export latest crash diagnostics summary",
    ),
    (
        "crashReports.submit",
        AgentPolicyTier::RequireHumanApproval,
        "submit crash report externally",
    ),
    (
        "crashReports.readProcessMemory",
        AgentPolicyTier::AutoAllow,
        "read process memory statistics",
    ),
    (
        "crashReports.readHeapStatistics",
        AgentPolicyTier::AutoAllow,
        "read heap memory statistics",
    ),
    (
        "diagnostics.ext.getStatus",
        AgentPolicyTier::AutoAllow,
        "read extended diagnostics status",
    ),
    (
        "diagnostics.ext.collectBundle",
        AgentPolicyTier::WorkspaceScoped,
        "collect local diagnostics bundle",
    ),
    (
        "diagnostics.ext.listBundles",
        AgentPolicyTier::AutoAllow,
        "list local diagnostics bundles",
    ),
    (
        "diagnostics.ext.readBundle",
        AgentPolicyTier::AutoAllow,
        "read local diagnostics bundle",
    ),
    (
        "diagnostics.ext.deleteBundle",
        AgentPolicyTier::RequireHumanApproval,
        "delete local diagnostics bundle",
    ),
    (
        "diagnostics.ext.submitReport",
        AgentPolicyTier::RequireHumanApproval,
        "submit diagnostics report externally",
    ),
    (
        "diagnostics.ext.readProcessMemory",
        AgentPolicyTier::AutoAllow,
        "read diagnostics process memory",
    ),
    (
        "diagnostics.ext.readHeapStatistics",
        AgentPolicyTier::AutoAllow,
        "read diagnostics heap statistics",
    ),
    (
        "updater.ext.getVersion",
        AgentPolicyTier::AutoAllow,
        "read current application version",
    ),
    (
        "updater.ext.getStatus",
        AgentPolicyTier::AutoAllow,
        "read updater status",
    ),
    (
        "updater.ext.checkForUpdates",
        AgentPolicyTier::AutoAllow,
        "check for application updates",
    ),
    (
        "updater.ext.listBuilds",
        AgentPolicyTier::AutoAllow,
        "list available release builds",
    ),
    (
        "updater.ext.dismissAvailableUpdate",
        AgentPolicyTier::WorkspaceScoped,
        "dismiss available update notice",
    ),
    (
        "updater.ext.dismissNudge",
        AgentPolicyTier::WorkspaceScoped,
        "dismiss update nudge",
    ),
    (
        "updater.ext.snoozeRequiredUpdate",
        AgentPolicyTier::WorkspaceScoped,
        "snooze required update prompt",
    ),
    (
        "updater.ext.getLinuxPackageInstallInstructions",
        AgentPolicyTier::AutoAllow,
        "read Linux package install instructions",
    ),
    (
        "updater.ext.downloadUpdate",
        AgentPolicyTier::RequireHumanApproval,
        "download application update package",
    ),
    // --- Browser CDP Bridge (browser.cdp.*) ---
    (
        "browser.cdp.status",
        AgentPolicyTier::AutoAllow,
        "read browser CDP bridge status",
    ),
    (
        "browser.cdp.detectBrowsers",
        AgentPolicyTier::AutoAllow,
        "detect local Chromium browsers",
    ),
    (
        "browser.cdp.tabCreate",
        AgentPolicyTier::WorkspaceScoped,
        "create browser CDP tab",
    ),
    (
        "browser.cdp.tabClose",
        AgentPolicyTier::WorkspaceScoped,
        "close browser CDP tab",
    ),
    (
        "browser.cdp.tabShow",
        AgentPolicyTier::WorkspaceScoped,
        "focus browser CDP tab",
    ),
    (
        "browser.cdp.listTabs",
        AgentPolicyTier::AutoAllow,
        "list open browser CDP tabs",
    ),
    (
        "browser.cdp.goto",
        AgentPolicyTier::WorkspaceScoped,
        "navigate browser CDP tab to URL",
    ),
    (
        "browser.cdp.reload",
        AgentPolicyTier::WorkspaceScoped,
        "reload browser CDP tab",
    ),
    (
        "browser.cdp.stop",
        AgentPolicyTier::WorkspaceScoped,
        "stop browser CDP tab navigation",
    ),
    (
        "browser.cdp.goBack",
        AgentPolicyTier::WorkspaceScoped,
        "navigate browser CDP tab back",
    ),
    (
        "browser.cdp.goForward",
        AgentPolicyTier::WorkspaceScoped,
        "navigate browser CDP tab forward",
    ),
    (
        "browser.cdp.eval",
        AgentPolicyTier::WorkspaceScoped,
        "evaluate JavaScript in browser CDP tab",
    ),
    (
        "browser.cdp.mouseMove",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch mouse move in browser CDP tab",
    ),
    (
        "browser.cdp.mouseDown",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch mouse down in browser CDP tab",
    ),
    (
        "browser.cdp.mouseUp",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch mouse up in browser CDP tab",
    ),
    (
        "browser.cdp.mouseWheel",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch mouse wheel in browser CDP tab",
    ),
    (
        "browser.cdp.keypress",
        AgentPolicyTier::WorkspaceScoped,
        "dispatch keypress in browser CDP tab",
    ),
    (
        "browser.cdp.keyboardInsertText",
        AgentPolicyTier::WorkspaceScoped,
        "insert text in browser CDP tab",
    ),
    (
        "browser.cdp.zoom",
        AgentPolicyTier::WorkspaceScoped,
        "adjust browser CDP tab zoom",
    ),
    (
        "browser.cdp.resize",
        AgentPolicyTier::WorkspaceScoped,
        "resize browser CDP viewport",
    ),
    (
        "browser.cdp.siteDisplay",
        AgentPolicyTier::AutoAllow,
        "read browser CDP site display settings",
    ),
    (
        "browser.cdp.setSiteColorScheme",
        AgentPolicyTier::WorkspaceScoped,
        "override browser CDP site color scheme",
    ),
    (
        "browser.cdp.findInPage",
        AgentPolicyTier::WorkspaceScoped,
        "find text in browser CDP page",
    ),
    (
        "browser.cdp.stopFindInPage",
        AgentPolicyTier::WorkspaceScoped,
        "stop find-in-page highlight in browser CDP tab",
    ),
    (
        "browser.cdp.screencastStart",
        AgentPolicyTier::WorkspaceScoped,
        "start browser CDP screencast",
    ),
    (
        "browser.cdp.screencastStop",
        AgentPolicyTier::WorkspaceScoped,
        "stop browser CDP screencast",
    ),
    (
        "browser.cdp.screencastAck",
        AgentPolicyTier::WorkspaceScoped,
        "acknowledge browser CDP screencast frame",
    ),
    (
        "browser.cdp.captureScreenshot",
        AgentPolicyTier::AutoAllow,
        "capture browser CDP screenshot",
    ),
    (
        "browser.cdp.printPdf",
        AgentPolicyTier::WorkspaceScoped,
        "render browser CDP page to PDF",
    ),
    (
        "browser.cdp.readPrintPdf",
        AgentPolicyTier::AutoAllow,
        "read rendered browser CDP PDF",
    ),
    (
        "browser.cdp.releasePrintPdf",
        AgentPolicyTier::WorkspaceScoped,
        "release temporary browser CDP PDF",
    ),
    (
        "browser.cdp.saveImage",
        AgentPolicyTier::WorkspaceScoped,
        "save browser CDP image",
    ),
    (
        "browser.cdp.readImage",
        AgentPolicyTier::AutoAllow,
        "read saved browser CDP image",
    ),
    (
        "browser.cdp.dropFiles",
        AgentPolicyTier::WorkspaceScoped,
        "drop files onto browser CDP page",
    ),
    (
        "browser.cdp.grabAtPoint",
        AgentPolicyTier::AutoAllow,
        "inspect DOM element at coordinates in browser CDP tab",
    ),
    (
        "browser.cdp.getCookies",
        AgentPolicyTier::HardDeny,
        "reading raw browser cookies is forbidden for AI agents",
    ),
    (
        "browser.cdp.setCookies",
        AgentPolicyTier::RequireHumanApproval,
        "set cookies in browser CDP session",
    ),
    (
        "browser.cdp.importCookies",
        AgentPolicyTier::RequireHumanApproval,
        "import cookies into browser CDP session",
    ),
    (
        "browser.cdp.clearCookies",
        AgentPolicyTier::RequireHumanApproval,
        "clear cookies in browser CDP session",
    ),
    (
        "browser.cdp.certificateProceed",
        AgentPolicyTier::RequireHumanApproval,
        "proceed past TLS certificate warning in browser CDP tab",
    ),
    (
        "browser.cdp.addWordToDictionary",
        AgentPolicyTier::WorkspaceScoped,
        "add word to browser dictionary",
    ),
    (
        "browser.cdp.replaceMisspelling",
        AgentPolicyTier::WorkspaceScoped,
        "replace misspelling in browser CDP tab",
    ),
    // --- SSH Hosts (ssh.ext.*) ---
    (
        "ssh.ext.getState",
        AgentPolicyTier::AutoAllow,
        "read SSH host connection state",
    ),
    (
        "ssh.ext.listTargetSummaries",
        AgentPolicyTier::AutoAllow,
        "list SSH target summaries",
    ),
    (
        "ssh.ext.listTargets",
        AgentPolicyTier::AutoAllow,
        "list SSH targets",
    ),
    (
        "ssh.ext.listRemovedTargetLabels",
        AgentPolicyTier::AutoAllow,
        "list removed SSH target labels",
    ),
    (
        "ssh.ext.addTarget",
        AgentPolicyTier::RequireHumanApproval,
        "add SSH target host",
    ),
    (
        "ssh.ext.updateTarget",
        AgentPolicyTier::RequireHumanApproval,
        "update SSH target host",
    ),
    (
        "ssh.ext.checkRemoveTarget",
        AgentPolicyTier::AutoAllow,
        "check dependencies before removing SSH target",
    ),
    (
        "ssh.ext.removeTarget",
        AgentPolicyTier::RequireHumanApproval,
        "remove SSH target host",
    ),
    (
        "ssh.ext.importConfig",
        AgentPolicyTier::RequireHumanApproval,
        "import hosts from SSH config",
    ),
    (
        "ssh.ext.listConfigHosts",
        AgentPolicyTier::AutoAllow,
        "list hosts in local SSH config",
    ),
    (
        "ssh.ext.resolveConfigHost",
        AgentPolicyTier::AutoAllow,
        "resolve host parameters from SSH config",
    ),
    (
        "ssh.ext.testConnection",
        AgentPolicyTier::RequireHumanApproval,
        "test SSH connection to remote host",
    ),
    (
        "ssh.ext.connect",
        AgentPolicyTier::RequireHumanApproval,
        "open SSH connection to remote host",
    ),
    (
        "ssh.ext.disconnect",
        AgentPolicyTier::RequireHumanApproval,
        "close SSH connection to remote host",
    ),
    (
        "ssh.ext.browseDir",
        AgentPolicyTier::RequireHumanApproval,
        "browse remote SSH directory",
    ),
    (
        "ssh.ext.addPortForward",
        AgentPolicyTier::RequireHumanApproval,
        "add SSH port forward",
    ),
    (
        "ssh.ext.updatePortForward",
        AgentPolicyTier::RequireHumanApproval,
        "update SSH port forward",
    ),
    (
        "ssh.ext.removePortForward",
        AgentPolicyTier::RequireHumanApproval,
        "remove SSH port forward",
    ),
    (
        "ssh.ext.ensurePortForward",
        AgentPolicyTier::RequireHumanApproval,
        "ensure SSH port forward is active",
    ),
    (
        "ssh.ext.listPortForwards",
        AgentPolicyTier::AutoAllow,
        "list active SSH port forwards",
    ),
    (
        "ssh.ext.listUnrestoredPortForwards",
        AgentPolicyTier::AutoAllow,
        "list unrestored SSH port forwards",
    ),
    (
        "ssh.ext.removeSavedPortForward",
        AgentPolicyTier::RequireHumanApproval,
        "remove saved SSH port forward",
    ),
    (
        "ssh.ext.listDetectedPorts",
        AgentPolicyTier::AutoAllow,
        "list detected remote SSH ports",
    ),
    (
        "ssh.ext.needsPassphrasePrompt",
        AgentPolicyTier::AutoAllow,
        "check whether SSH key requires passphrase prompt",
    ),
    (
        "ssh.ext.submitCredential",
        AgentPolicyTier::HardDeny,
        "only HumanUi may submit SSH credentials or passphrases",
    ),
    // --- Issue Trackers (jira.ext.*, gitlab.ext.*, bitbucket.ext.*) ---
    (
        "jira.ext.connect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may connect Jira credentials",
    ),
    (
        "jira.ext.disconnect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may disconnect Jira credentials",
    ),
    (
        "jira.ext.status",
        AgentPolicyTier::AutoAllow,
        "read Jira connection status",
    ),
    (
        "jira.ext.readStatus",
        AgentPolicyTier::AutoAllow,
        "read Jira connection status",
    ),
    (
        "jira.ext.testConnection",
        AgentPolicyTier::AutoAllow,
        "test configured Jira connection",
    ),
    (
        "jira.ext.selectSite",
        AgentPolicyTier::WorkspaceScoped,
        "select active Jira site",
    ),
    (
        "jira.ext.listProjects",
        AgentPolicyTier::AutoAllow,
        "list Jira projects",
    ),
    (
        "jira.ext.listIssues",
        AgentPolicyTier::AutoAllow,
        "list Jira issues",
    ),
    (
        "jira.ext.searchIssues",
        AgentPolicyTier::AutoAllow,
        "search Jira issues",
    ),
    (
        "jira.ext.getIssue",
        AgentPolicyTier::AutoAllow,
        "read Jira issue details",
    ),
    (
        "jira.ext.issueComments",
        AgentPolicyTier::AutoAllow,
        "read Jira issue comments",
    ),
    (
        "jira.ext.createIssue",
        AgentPolicyTier::RequireHumanApproval,
        "create Jira issue",
    ),
    (
        "jira.ext.updateIssue",
        AgentPolicyTier::RequireHumanApproval,
        "update Jira issue",
    ),
    (
        "jira.ext.addIssueComment",
        AgentPolicyTier::RequireHumanApproval,
        "add Jira issue comment",
    ),
    (
        "jira.ext.listTransitions",
        AgentPolicyTier::AutoAllow,
        "list Jira issue transitions",
    ),
    (
        "jira.ext.listIssueTypes",
        AgentPolicyTier::AutoAllow,
        "list Jira issue types",
    ),
    (
        "jira.ext.listPriorities",
        AgentPolicyTier::AutoAllow,
        "list Jira priorities",
    ),
    (
        "jira.ext.listAssignableUsers",
        AgentPolicyTier::AutoAllow,
        "list assignable Jira users",
    ),
    (
        "jira.ext.searchUsers",
        AgentPolicyTier::AutoAllow,
        "search Jira users",
    ),
    (
        "jira.ext.listCreateFields",
        AgentPolicyTier::AutoAllow,
        "list Jira create issue fields",
    ),
    (
        "jira.ext.listFavouriteFilters",
        AgentPolicyTier::AutoAllow,
        "list favourite Jira filters",
    ),
    (
        "jira.ext.getProjectStatusOrder",
        AgentPolicyTier::AutoAllow,
        "read Jira project status order",
    ),
    (
        "jira.ext.lookupIssueSummary",
        AgentPolicyTier::AutoAllow,
        "look up cached Jira issue summary",
    ),
    (
        "jira.ext.generateIssueSummary",
        AgentPolicyTier::WorkspaceScoped,
        "generate Jira issue summary",
    ),
    (
        "jira.ext.cancelGenerateIssueSummary",
        AgentPolicyTier::WorkspaceScoped,
        "cancel Jira issue summary generation",
    ),
    (
        "jira.ext.getQuickFilters",
        AgentPolicyTier::AutoAllow,
        "read Jira quick filters",
    ),
    (
        "jira.ext.setQuickFilters",
        AgentPolicyTier::WorkspaceScoped,
        "update Jira quick filters",
    ),
    (
        "jira.ext.getSavedFilters",
        AgentPolicyTier::AutoAllow,
        "read Jira saved filters",
    ),
    (
        "jira.ext.mutateSavedFilters",
        AgentPolicyTier::WorkspaceScoped,
        "update Jira saved filters",
    ),
    (
        "gitlab.ext.connect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may connect GitLab credentials",
    ),
    (
        "gitlab.ext.disconnect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may disconnect GitLab credentials",
    ),
    (
        "gitlab.ext.status",
        AgentPolicyTier::AutoAllow,
        "read GitLab connection status",
    ),
    (
        "gitlab.ext.diagnoseAuth",
        AgentPolicyTier::AutoAllow,
        "diagnose GitLab authentication status",
    ),
    (
        "gitlab.ext.viewer",
        AgentPolicyTier::AutoAllow,
        "read authenticated GitLab viewer",
    ),
    (
        "gitlab.ext.rateLimit",
        AgentPolicyTier::AutoAllow,
        "read GitLab API rate limit status",
    ),
    (
        "gitlab.ext.projectSlug",
        AgentPolicyTier::AutoAllow,
        "resolve GitLab project slug",
    ),
    (
        "gitlab.ext.mrForBranch",
        AgentPolicyTier::AutoAllow,
        "look up GitLab merge request for branch",
    ),
    (
        "gitlab.ext.getMR",
        AgentPolicyTier::AutoAllow,
        "read GitLab merge request details",
    ),
    (
        "gitlab.ext.listMRs",
        AgentPolicyTier::AutoAllow,
        "list GitLab merge requests",
    ),
    (
        "gitlab.ext.listWorkItems",
        AgentPolicyTier::AutoAllow,
        "list GitLab work items",
    ),
    (
        "gitlab.ext.updateMR",
        AgentPolicyTier::RequireHumanApproval,
        "update GitLab merge request",
    ),
    (
        "gitlab.ext.updateMRState",
        AgentPolicyTier::RequireHumanApproval,
        "change GitLab merge request state",
    ),
    (
        "gitlab.ext.mergeMR",
        AgentPolicyTier::RequireHumanApproval,
        "merge GitLab merge request",
    ),
    (
        "gitlab.ext.addMRComment",
        AgentPolicyTier::RequireHumanApproval,
        "add comment on GitLab merge request",
    ),
    (
        "gitlab.ext.listIssues",
        AgentPolicyTier::AutoAllow,
        "list GitLab issues",
    ),
    (
        "gitlab.ext.createIssue",
        AgentPolicyTier::RequireHumanApproval,
        "create GitLab issue",
    ),
    (
        "gitlab.ext.updateIssue",
        AgentPolicyTier::RequireHumanApproval,
        "update GitLab issue",
    ),
    (
        "gitlab.ext.addIssueComment",
        AgentPolicyTier::RequireHumanApproval,
        "add comment on GitLab issue",
    ),
    (
        "gitlab.ext.listLabels",
        AgentPolicyTier::AutoAllow,
        "list GitLab project labels",
    ),
    (
        "gitlab.ext.listAssignableUsers",
        AgentPolicyTier::AutoAllow,
        "list assignable GitLab project users",
    ),
    (
        "gitlab.ext.todos",
        AgentPolicyTier::AutoAllow,
        "list GitLab todos",
    ),
    (
        "gitlab.ext.workItemDetails",
        AgentPolicyTier::AutoAllow,
        "read GitLab work item details",
    ),
    (
        "gitlab.ext.jobTrace",
        AgentPolicyTier::AutoAllow,
        "read GitLab CI job trace",
    ),
    (
        "gitlab.ext.retryJob",
        AgentPolicyTier::RequireHumanApproval,
        "retry GitLab CI job",
    ),
    (
        "bitbucket.ext.connect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may connect Bitbucket credentials",
    ),
    (
        "bitbucket.ext.disconnect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may disconnect Bitbucket credentials",
    ),
    (
        "bitbucket.ext.status",
        AgentPolicyTier::AutoAllow,
        "read Bitbucket connection status",
    ),
    (
        "bitbucket.ext.listPRs",
        AgentPolicyTier::AutoAllow,
        "list Bitbucket pull requests",
    ),
    // --- Voice, Emulator, Google OAuth, Python Notebook & Desktop Extras ---
    (
        "speech.ext.getCatalog",
        AgentPolicyTier::AutoAllow,
        "read speech dictation provider catalog",
    ),
    (
        "speech.ext.saveOpenAiApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may save OpenAI dictation API key",
    ),
    (
        "speech.ext.clearOpenAiApiKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear OpenAI dictation API key",
    ),
    (
        "speech.ext.saveOpenAiCompatibleProvider",
        AgentPolicyTier::HardDeny,
        "only HumanUi may save OpenAI-compatible dictation provider credentials",
    ),
    (
        "speech.ext.clearOpenAiCompatibleProvider",
        AgentPolicyTier::HardDeny,
        "only HumanUi may clear OpenAI-compatible dictation provider credentials",
    ),
    (
        "speech.ext.startDictation",
        AgentPolicyTier::WorkspaceScoped,
        "start voice dictation session",
    ),
    (
        "speech.ext.feedAudio",
        AgentPolicyTier::WorkspaceScoped,
        "feed audio chunk into voice dictation session",
    ),
    (
        "speech.ext.finishDictation",
        AgentPolicyTier::WorkspaceScoped,
        "finish voice dictation session",
    ),
    (
        "speech.ext.cancelDictation",
        AgentPolicyTier::WorkspaceScoped,
        "cancel voice dictation session",
    ),
    (
        "speech.ext.cleanUpDictation",
        AgentPolicyTier::AutoAllow,
        "clean up dictated transcript text",
    ),
    (
        "emulator.ext.availability",
        AgentPolicyTier::AutoAllow,
        "check mobile emulator availability",
    ),
    (
        "emulator.ext.attach",
        AgentPolicyTier::WorkspaceScoped,
        "attach mobile emulator session",
    ),
    (
        "emulator.ext.captureFrame",
        AgentPolicyTier::AutoAllow,
        "capture mobile emulator frame",
    ),
    (
        "emulator.ext.sendTouch",
        AgentPolicyTier::WorkspaceScoped,
        "send touch input to mobile emulator",
    ),
    (
        "emulator.ext.syncKeyboardLayout",
        AgentPolicyTier::WorkspaceScoped,
        "sync mobile emulator keyboard layout",
    ),
    (
        "emulator.ext.shutdown",
        AgentPolicyTier::WorkspaceScoped,
        "shutdown mobile emulator session",
    ),
    (
        "google.ext.status",
        AgentPolicyTier::AutoAllow,
        "read Google OAuth connection status",
    ),
    (
        "google.ext.client.import",
        AgentPolicyTier::HardDeny,
        "only HumanUi may import Google OAuth client secrets",
    ),
    (
        "google.ext.client.export",
        AgentPolicyTier::HardDeny,
        "only HumanUi may export Google OAuth client configuration",
    ),
    (
        "google.ext.default.set",
        AgentPolicyTier::RequireHumanApproval,
        "set default Google OAuth account",
    ),
    (
        "google.ext.signIn.start",
        AgentPolicyTier::HardDeny,
        "only HumanUi may start Google OAuth sign-in",
    ),
    (
        "google.ext.signIn.wait",
        AgentPolicyTier::HardDeny,
        "only HumanUi may wait on Google OAuth sign-in",
    ),
    (
        "google.ext.signIn.cancel",
        AgentPolicyTier::HardDeny,
        "only HumanUi may cancel Google OAuth sign-in",
    ),
    (
        "google.ext.finishSignIn",
        AgentPolicyTier::HardDeny,
        "only HumanUi may complete Google OAuth sign-in",
    ),
    (
        "google.ext.disconnect",
        AgentPolicyTier::HardDeny,
        "only HumanUi may disconnect Google OAuth account",
    ),
    (
        "google.ext.findDownloadedKey",
        AgentPolicyTier::HardDeny,
        "only HumanUi may scan for downloaded Google OAuth client keys",
    ),
    (
        "notebook.ext.listPythonEnvironments",
        AgentPolicyTier::AutoAllow,
        "list discovered Python environments",
    ),
    (
        "notebook.ext.describePython",
        AgentPolicyTier::AutoAllow,
        "inspect Python interpreter details",
    ),
    (
        "notebook.ext.startKernel",
        AgentPolicyTier::WorkspaceScoped,
        "start Python notebook kernel",
    ),
    (
        "notebook.ext.execute",
        AgentPolicyTier::WorkspaceScoped,
        "execute cell in Python notebook kernel",
    ),
    (
        "notebook.ext.interrupt",
        AgentPolicyTier::WorkspaceScoped,
        "interrupt Python notebook kernel",
    ),
    (
        "notebook.ext.shutdownKernel",
        AgentPolicyTier::WorkspaceScoped,
        "shutdown Python notebook kernel",
    ),
    (
        "extras.hooks.check",
        AgentPolicyTier::AutoAllow,
        "check workspace setup hooks",
    ),
    (
        "extras.hooks.inspectSetupScriptImports",
        AgentPolicyTier::AutoAllow,
        "inspect imports in workspace setup script",
    ),
    (
        "extras.hooks.readIssueCommand",
        AgentPolicyTier::AutoAllow,
        "read configured issue command hook",
    ),
    (
        "extras.hooks.writeIssueCommand",
        AgentPolicyTier::RequireHumanApproval,
        "write issue command hook",
    ),
    (
        "extras.hooks.runApprovedSetup",
        AgentPolicyTier::HardDeny,
        "only HumanUi may execute approved workspace setup scripts",
    ),
    (
        "extras.docPreview.mintGrant",
        AgentPolicyTier::WorkspaceScoped,
        "mint document preview grant",
    ),
    (
        "extras.docPreview.authorizeDirectory",
        AgentPolicyTier::RequireHumanApproval,
        "authorize directory for document preview",
    ),
    (
        "extras.docPreview.revokeGrant",
        AgentPolicyTier::WorkspaceScoped,
        "revoke document preview grant",
    ),
    (
        "extras.export.htmlToPdf",
        AgentPolicyTier::WorkspaceScoped,
        "export HTML content to PDF",
    ),
    (
        "extras.pet.read",
        AgentPolicyTier::AutoAllow,
        "read desktop pet configuration",
    ),
    (
        "extras.pet.import",
        AgentPolicyTier::RequireHumanApproval,
        "import custom desktop pet bundle",
    ),
    (
        "extras.pet.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete custom desktop pet bundle",
    ),
    (
        "extras.appIcon.importCustom",
        AgentPolicyTier::RequireHumanApproval,
        "import custom application icon",
    ),
    (
        "extras.appIcon.readCustomPreview",
        AgentPolicyTier::AutoAllow,
        "read custom application icon preview",
    ),
    (
        "extras.appIcon.removeCustom",
        AgentPolicyTier::RequireHumanApproval,
        "remove custom application icon",
    ),
    (
        "extras.permissions.developerStatus",
        AgentPolicyTier::AutoAllow,
        "read OS developer permission status",
    ),
    (
        "extras.permissions.computerUseStatus",
        AgentPolicyTier::AutoAllow,
        "read OS computer-use permission status",
    ),
    (
        "extras.permissions.testLocalNetwork",
        AgentPolicyTier::AutoAllow,
        "test local network permission availability",
    ),
    (
        "extras.feedback.submit",
        AgentPolicyTier::RequireHumanApproval,
        "submit user feedback",
    ),
    (
        "extras.shells.status",
        AgentPolicyTier::AutoAllow,
        "read available login shells status",
    ),
    (
        "extras.repo.baseRefDefault",
        AgentPolicyTier::AutoAllow,
        "resolve default base ref for repository",
    ),
    (
        "extras.repo.checkCloneTarget",
        AgentPolicyTier::AutoAllow,
        "validate repository clone target path",
    ),
    (
        "extras.repo.show",
        AgentPolicyTier::AutoAllow,
        "read git show object details",
    ),
    (
        "extras.worktree.adoptProvisionedRoot",
        AgentPolicyTier::RequireHumanApproval,
        "adopt provisioned worktree root",
    ),
    (
        "extras.worktree.prefetchCreateBase",
        AgentPolicyTier::WorkspaceScoped,
        "prefetch base ref for worktree creation",
    ),
    (
        "extras.worktree.previewNestedRemoval",
        AgentPolicyTier::AutoAllow,
        "preview nested worktree removal",
    ),
    (
        "extras.worktree.resolveCallerParent",
        AgentPolicyTier::AutoAllow,
        "resolve caller parent worktree",
    ),
    (
        "extras.worktree.resolvePrBase",
        AgentPolicyTier::AutoAllow,
        "resolve PR base branch for worktree",
    ),
    (
        "extras.worktree.teardownMissingTerminals",
        AgentPolicyTier::WorkspaceScoped,
        "clean up orphaned worktree terminals",
    ),
    (
        "extras.project.checkSecretsReadiness",
        AgentPolicyTier::AutoAllow,
        "check project secrets readiness",
    ),
    (
        "extras.projectHostSetup.list",
        AgentPolicyTier::AutoAllow,
        "list project host setup profiles",
    ),
    (
        "extras.projectHostSetup.create",
        AgentPolicyTier::RequireHumanApproval,
        "create project host setup profile",
    ),
    (
        "extras.projectHostSetup.update",
        AgentPolicyTier::RequireHumanApproval,
        "update project host setup profile",
    ),
    (
        "extras.projectHostSetup.delete",
        AgentPolicyTier::RequireHumanApproval,
        "delete project host setup profile",
    ),
    (
        "extras.projectHostSetup.setupExistingFolder",
        AgentPolicyTier::RequireHumanApproval,
        "initialize project host setup on existing folder",
    ),
    (
        "extras.workspaceCleanup.codexHistoryDiskUsage",
        AgentPolicyTier::AutoAllow,
        "measure Codex history disk usage",
    ),
    (
        "extras.workspaceCleanup.releaseCodexHistoryDiskUsage",
        AgentPolicyTier::RequireHumanApproval,
        "delete Codex history files to reclaim disk space",
    ),
    (
        "extras.settings.mutateNativeChatSessionOptions",
        AgentPolicyTier::WorkspaceScoped,
        "update native chat session options",
    ),
    (
        "extras.sidebarInputs.reportView",
        AgentPolicyTier::WorkspaceScoped,
        "report sidebar input view state",
    ),
];

/// Classify an RPC call for an AI / external caller.
///
/// Always fails closed: any unknown method returns `AgentPolicyTier::HardDeny`.
pub fn classify_rpc_policy(method: &str, params: &serde_json::Value) -> PolicyDecision {
    // Structural hard-deny for any hypothetical secret plaintext read attempt.
    let lower = method.to_ascii_lowercase();
    if lower.contains("getsecret")
        || lower.contains("readsecret")
        || lower.contains("getvalue")
        || lower.contains("unseal")
        || lower.contains("exportsecret")
        || lower.contains("plaintext")
    {
        return PolicyDecision::new(
            AgentPolicyTier::HardDeny,
            "reading plaintext secret values is structurally forbidden for AI agents",
        );
    }

    // Dynamic key-level enforcement for `settings.set`.
    if method == "settings.set" {
        let key = params
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if key.is_empty() {
            return PolicyDecision::new(
                AgentPolicyTier::HardDeny,
                "settings.set requires a non-empty setting key",
            );
        }
        if HARD_DENY_SETTING_KEYS.iter().any(|&k| k == key) {
            return PolicyDecision::new(
                AgentPolicyTier::HardDeny,
                format!("setting '{key}' cannot be modified by AI agents"),
            );
        }
        if STRONG_2FA_SETTING_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
        {
            return PolicyDecision::new(
                AgentPolicyTier::RequireStrong2Fa,
                format!("sensitive setting '{key}' requires explicit Strong 2FA approval"),
            );
        }
        return PolicyDecision::new(
            AgentPolicyTier::WorkspaceScoped,
            format!("update non-sensitive setting '{key}'"),
        );
    }

    for &(m, tier, reason) in STATIC_RPC_POLICY_TABLE {
        if m == method {
            return PolicyDecision::new(tier, reason);
        }
    }

    PolicyDecision::new(
        AgentPolicyTier::HardDeny,
        format!("unclassified RPC method '{method}' is denied fail-closed for agents"),
    )
}

/// Return all declarative policy rules for `control.policy.list`.
pub fn all_policy_rules() -> Vec<PolicyRuleEntry> {
    STATIC_RPC_POLICY_TABLE
        .iter()
        .map(|&(method, tier, reason)| PolicyRuleEntry {
            method: method.to_owned(),
            tier,
            reason: reason.to_owned(),
        })
        .collect()
}

/// Build a concise human-readable summary of a sensitive RPC request for the Approval Modal.
pub fn summarize_rpc_request(method: &str, params: &serde_json::Value) -> String {
    match method {
        "settings.set" => {
            let key = params.get("key").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Change sensitive setting '{key}'")
        }
        "vault.secret.set" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Write Vault secret '{name}'")
        }
        "vault.secret.delete" => {
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Delete Vault secret '{id}'")
        }
        "vault.cli.add" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Add CLI Vault profile '{name}'")
        }
        "vault.apikey.add" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Add API Key '{name}' to Vault")
        }
        "vault.apikey.delete" => {
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Delete API Key '{id}' from Vault")
        }
        "workspace.deletePermanent" => {
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("?");
            format!("Permanently delete workspace '{id}'")
        }
        "git.push" => {
            let ws = params
                .get("workspaceId")
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            format!("Push Git commits from workspace '{ws}'")
        }
        _ => format!("Invoke sensitive RPC '{method}'"),
    }
}

#[derive(Debug, Clone)]
struct ApprovalEntry {
    record: ApprovalRequestRecord,
    grant_id: Option<String>,
    grant_expires_at_ms: Option<u64>,
    grant_consumed: bool,
}

#[derive(Debug, Default)]
struct ControlInner {
    approvals: HashMap<String, ApprovalEntry>,
    grants_to_request: HashMap<String, String>,
    ui_snapshot: Option<UiSnapshot>,
    ui_acks: HashMap<String, UiCommandAckParams>,
    audit_log: VecDeque<ControlAuditEntry>,
}

/// Thread-safe Agent Control Engine managing approval modals, single-use
/// payload-bound grants, live UI snapshots, and UI command acknowledgements.
#[derive(Debug, Default)]
pub struct AgentControlEngine {
    inner: Mutex<ControlInner>,
    approval_cv: Condvar,
    ui_ack_cv: Condvar,
}

impl AgentControlEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a new pending approval request bound to `(method, payload_sha256)`.
    ///
    /// Returns `(full_record_for_human_ui, redacted_record_for_agent)`.
    pub fn create_approval_request(
        &self,
        method: &str,
        tier: AgentPolicyTier,
        caller: &CallerContext,
        summary: String,
        payload_sha256: String,
        secret_fill_spec: Option<SecretFillSpec>,
    ) -> (ApprovalRequestRecord, ApprovalRequestRecord) {
        let now = now_ms();
        let requires_strong_2fa = tier == AgentPolicyTier::RequireStrong2Fa;
        let challenge_code = if requires_strong_2fa {
            Some(generate_2fa_code())
        } else {
            None
        };
        let record = ApprovalRequestRecord {
            id: format!("apr-{}", Uuid::new_v4().simple()),
            method: method.to_owned(),
            tier,
            caller_kind: caller.kind,
            caller_agent: caller.agent_name.clone(),
            caller_session_id: caller.session_id.clone(),
            summary,
            payload_sha256,
            requires_strong_2fa,
            challenge_code,
            created_at_ms: now,
            expires_at_ms: now.saturating_add(DEFAULT_APPROVAL_TTL_MS),
            status: ApprovalStatus::Pending,
            resolution_reason: None,
            secret_fill_spec,
        };

        let mut redacted = record.clone();
        redacted.challenge_code = None;

        if let Ok(mut guard) = self.inner.lock() {
            Self::expire_stale_locked(&mut guard, now);
            Self::prune_old_locked(&mut guard);
            guard.approvals.insert(
                record.id.clone(),
                ApprovalEntry {
                    record: record.clone(),
                    grant_id: None,
                    grant_expires_at_ms: None,
                    grant_consumed: false,
                },
            );
            self.approval_cv.notify_all();
        }

        (record, redacted)
    }

    /// Resolve a pending approval request. Caller MUST be `CallerKind::HumanUi`.
    ///
    /// Returns `(resolve_result, updated_redacted_record, optional_secret_fill_spec)`.
    pub fn resolve_approval(
        &self,
        caller: &CallerContext,
        params: &ApprovalResolveParams,
    ) -> Result<
        (
            ApprovalResolveResult,
            ApprovalRequestRecord,
            Option<SecretFillSpec>,
        ),
        String,
    > {
        if caller.kind != CallerKind::HumanUi {
            return Err("only HumanUi may resolve approval requests".to_owned());
        }

        let now = now_ms();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "agent control lock poisoned".to_owned())?;
        Self::expire_stale_locked(&mut guard, now);

        let entry = guard
            .approvals
            .get_mut(&params.request_id)
            .ok_or_else(|| format!("approval request '{}' not found", params.request_id))?;

        if entry.record.status != ApprovalStatus::Pending {
            return Err(format!(
                "approval request '{}' is already {:?}",
                params.request_id, entry.record.status
            ));
        }

        if params.approve {
            if entry.record.requires_strong_2fa {
                let expected = entry
                    .record
                    .challenge_code
                    .as_deref()
                    .ok_or_else(|| "missing 2FA challenge code".to_owned())?;
                let provided = params
                    .confirmation_code
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("");
                if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
                    return Err("invalid 2FA confirmation code".to_owned());
                }
            }

            let secret_fill = entry.record.secret_fill_spec.clone();
            if secret_fill.is_some()
                && params
                    .secret_value
                    .as_deref()
                    .map(str::is_empty)
                    .unwrap_or(true)
            {
                return Err("secret value is required to approve a secret-fill request".to_owned());
            }

            let grant_id = if secret_fill.is_none() {
                Some(format!("grt-{}", Uuid::new_v4().simple()))
            } else {
                None
            };

            entry.record.status = ApprovalStatus::Approved;
            entry.record.resolution_reason = params.reason.clone();
            entry.grant_id = grant_id.clone();
            entry.grant_expires_at_ms = Some(now.saturating_add(DEFAULT_GRANT_TTL_MS));
            entry.grant_consumed = false;

            let mut redacted = entry.record.clone();
            redacted.challenge_code = None;
            let request_id = entry.record.id.clone();

            if let Some(ref gid) = grant_id {
                guard
                    .grants_to_request
                    .insert(gid.clone(), request_id.clone());
            }

            self.approval_cv.notify_all();
            Ok((
                ApprovalResolveResult {
                    request_id,
                    status: ApprovalStatus::Approved,
                    grant_id,
                    secret_stored: false,
                },
                redacted,
                secret_fill,
            ))
        } else {
            entry.record.status = ApprovalStatus::Denied;
            entry.record.resolution_reason = params
                .reason
                .clone()
                .or_else(|| Some("denied by user".to_owned()));
            let mut redacted = entry.record.clone();
            redacted.challenge_code = None;
            let request_id = entry.record.id.clone();
            self.approval_cv.notify_all();
            Ok((
                ApprovalResolveResult {
                    request_id,
                    status: ApprovalStatus::Denied,
                    grant_id: None,
                    secret_stored: false,
                },
                redacted,
                None,
            ))
        }
    }

    /// Atomically consume a single-use approval grant, verifying that it matches
    /// the exact `(method, payload_sha256)` and has not expired or been reused.
    pub fn consume_approval_grant(
        &self,
        grant_id: &str,
        method: &str,
        payload_sha256: &str,
    ) -> Result<(), String> {
        let now = now_ms();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "agent control lock poisoned".to_owned())?;
        Self::expire_stale_locked(&mut guard, now);

        let request_id = guard
            .grants_to_request
            .get(grant_id)
            .cloned()
            .ok_or_else(|| "unknown or invalid approval grant".to_owned())?;

        let entry = guard
            .approvals
            .get_mut(&request_id)
            .ok_or_else(|| "approval grant backing request missing".to_owned())?;

        if entry.record.status != ApprovalStatus::Approved {
            return Err("approval grant is not in approved state".to_owned());
        }
        if entry.grant_consumed {
            return Err("approval grant has already been consumed".to_owned());
        }
        if entry.grant_expires_at_ms.is_some_and(|exp| now > exp) {
            return Err("approval grant has expired".to_owned());
        }
        if entry.record.method != method {
            return Err(format!(
                "approval grant method mismatch (expected '{}', got '{}')",
                entry.record.method, method
            ));
        }
        if !constant_time_eq(
            entry.record.payload_sha256.as_bytes(),
            payload_sha256.as_bytes(),
        ) {
            return Err("approval grant payload SHA-256 mismatch".to_owned());
        }

        entry.grant_consumed = true;
        guard.grants_to_request.remove(grant_id);
        Ok(())
    }

    /// List approval requests, redacting `challenge_code` for any non-human caller.
    pub fn list_approvals(
        &self,
        caller: &CallerContext,
        pending_only: bool,
    ) -> Vec<ApprovalRequestRecord> {
        let now = now_ms();
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        Self::expire_stale_locked(&mut guard, now);
        let mut items: Vec<ApprovalRequestRecord> = guard
            .approvals
            .values()
            .filter(|e| !pending_only || e.record.status == ApprovalStatus::Pending)
            .map(|e| {
                let mut rec = e.record.clone();
                if caller.kind != CallerKind::HumanUi {
                    rec.challenge_code = None;
                }
                rec
            })
            .collect();
        items.sort_by_key(|a| std::cmp::Reverse(a.created_at_ms));
        items
    }

    /// Returns true if any approval request is currently pending human interaction.
    /// Used by `computer.guard.check` to block synthetic OS input on Harpia windows.
    pub fn has_pending_approvals(&self) -> bool {
        let now = now_ms();
        let Ok(mut guard) = self.inner.lock() else {
            return true; // fail closed
        };
        Self::expire_stale_locked(&mut guard, now);
        guard
            .approvals
            .values()
            .any(|e| e.record.status == ApprovalStatus::Pending)
    }

    /// Block until an approval request is resolved or times out.
    pub fn wait_for_approval(
        &self,
        request_id: &str,
        timeout_ms: u64,
    ) -> Result<(ApprovalStatus, Option<String>, bool), String> {
        let clamped_ms = timeout_ms.clamp(100, MAX_WAIT_TIMEOUT_MS);
        let deadline = Instant::now() + Duration::from_millis(clamped_ms);

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "agent control lock poisoned".to_owned())?;

        loop {
            let now = now_ms();
            Self::expire_stale_locked(&mut guard, now);

            let entry = guard
                .approvals
                .get(request_id)
                .ok_or_else(|| format!("approval request '{request_id}' not found"))?;

            if entry.record.status != ApprovalStatus::Pending {
                return Ok((entry.record.status, entry.grant_id.clone(), false));
            }

            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok((ApprovalStatus::Pending, None, true));
            };
            let wait_slice = remaining.min(Duration::from_millis(500));
            let (new_guard, _) = self
                .approval_cv
                .wait_timeout(guard, wait_slice)
                .map_err(|_| "agent control condvar poisoned".to_owned())?;
            guard = new_guard;
        }
    }

    /// Update the live UI snapshot (HumanUi only).
    pub fn set_ui_snapshot(&self, snapshot: UiSnapshot) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.ui_snapshot = Some(snapshot);
        }
    }

    /// Read the latest live UI snapshot.
    pub fn get_ui_snapshot(&self) -> Option<UiSnapshot> {
        self.inner.lock().ok().and_then(|g| g.ui_snapshot.clone())
    }

    /// Record a UI command acknowledgement from `HumanUi`.
    pub fn record_ui_ack(&self, ack: UiCommandAckParams) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.ui_acks.len() > 256 {
                guard.ui_acks.clear();
            }
            guard.ui_acks.insert(ack.command_id.clone(), ack);
            self.ui_ack_cv.notify_all();
        }
    }

    /// Wait for the UI to acknowledge a dispatched `command_id`.
    pub fn wait_for_ui_ack(&self, command_id: &str, timeout_ms: u64) -> Option<UiCommandAckParams> {
        let clamped_ms = timeout_ms.clamp(50, 15_000);
        let deadline = Instant::now() + Duration::from_millis(clamped_ms);
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };

        loop {
            if let Some(ack) = guard.ui_acks.remove(command_id) {
                return Some(ack);
            }
            let remaining = deadline.checked_duration_since(Instant::now())?;
            let Ok((new_guard, _)) = self.ui_ack_cv.wait_timeout(guard, remaining) else {
                return None;
            };
            guard = new_guard;
        }
    }

    /// Record a live CLI/MCP usage audit entry (bounded ring buffer, never stores secret values).
    #[allow(clippy::too_many_arguments)]
    pub fn record_audit_entry(
        &self,
        caller: &CallerContext,
        method: &str,
        tier: AgentPolicyTier,
        outcome: ControlAuditOutcome,
        duration_ms: u64,
        summary: String,
        approval_grant_id: Option<String>,
    ) -> ControlAuditEntry {
        let entry = ControlAuditEntry {
            id: format!("aud-{}", Uuid::new_v4().simple()),
            timestamp_ms: now_ms(),
            caller_kind: caller.kind,
            caller_agent: caller.agent_name.clone(),
            caller_session_id: caller.session_id.clone(),
            method: method.to_owned(),
            tier,
            outcome,
            duration_ms,
            summary,
            approval_grant_id,
        };
        if let Ok(mut guard) = self.inner.lock() {
            if guard.audit_log.len() >= MAX_RETAINED_AUDIT_ENTRIES {
                guard.audit_log.pop_back();
            }
            guard.audit_log.push_front(entry.clone());
        }
        entry
    }

    /// List live CLI/MCP audit entries (newest first).
    pub fn list_audit_entries(&self, params: &ControlAuditListParams) -> Vec<ControlAuditEntry> {
        let limit = usize::try_from(params.limit.unwrap_or(100))
            .unwrap_or(100)
            .min(MAX_RETAINED_AUDIT_ENTRIES);
        let Ok(guard) = self.inner.lock() else {
            return Vec::new();
        };
        guard
            .audit_log
            .iter()
            .filter(|e| params.caller_kind.is_none_or(|k| e.caller_kind == k))
            .filter(|e| params.outcome.is_none_or(|o| e.outcome == o))
            .take(limit)
            .cloned()
            .collect()
    }

    fn expire_stale_locked(inner: &mut ControlInner, now: u64) {
        for entry in inner.approvals.values_mut() {
            if entry.record.status == ApprovalStatus::Pending && now > entry.record.expires_at_ms {
                entry.record.status = ApprovalStatus::Expired;
                entry.record.resolution_reason = Some("approval request timed out".to_owned());
            }
        }
    }

    fn prune_old_locked(inner: &mut ControlInner) {
        if inner.approvals.len() <= MAX_RETAINED_APPROVALS {
            return;
        }
        let mut resolved: Vec<(String, u64)> = inner
            .approvals
            .iter()
            .filter(|(_, e)| e.record.status != ApprovalStatus::Pending)
            .map(|(k, e)| (k.clone(), e.record.created_at_ms))
            .collect();
        resolved.sort_by_key(|(_, ts)| *ts);
        let to_remove = inner.approvals.len().saturating_sub(MAX_RETAINED_APPROVALS);
        for (id, _) in resolved.into_iter().take(to_remove) {
            if let Some(removed) = inner.approvals.remove(&id)
                && let Some(gid) = removed.grant_id
            {
                inner.grants_to_request.remove(&gid);
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unknown_rpc_methods_fail_closed_to_hard_deny() {
        let d = classify_rpc_policy("totally.unknown.method", &json!({}));
        assert_eq!(d.tier, AgentPolicyTier::HardDeny);
    }

    #[test]
    fn plaintext_secret_reads_are_structurally_hard_denied() {
        for m in [
            "vault.secret.getValue",
            "vault.secret.readSecret",
            "vault.unseal",
            "vault.exportSecret",
            "vault.secret.plaintext",
        ] {
            let d = classify_rpc_policy(m, &json!({}));
            assert_eq!(
                d.tier,
                AgentPolicyTier::HardDeny,
                "method {m} must be HardDeny"
            );
        }
    }

    #[test]
    fn settings_set_enforces_tier_by_key_sensitivity() {
        assert_eq!(
            classify_rpc_policy(
                "settings.set",
                &json!({ "key": "appearance.theme", "value": "dark" })
            )
            .tier,
            AgentPolicyTier::WorkspaceScoped
        );
        assert_eq!(
            classify_rpc_policy(
                "settings.set",
                &json!({ "key": "vault.autoLock", "value": true })
            )
            .tier,
            AgentPolicyTier::RequireStrong2Fa
        );
        assert_eq!(
            classify_rpc_policy(
                "settings.set",
                &json!({ "key": "security.disable_scrubber", "value": true })
            )
            .tier,
            AgentPolicyTier::HardDeny
        );
    }

    #[test]
    fn canonical_payload_hash_is_key_order_independent() {
        let a =
            compute_payload_sha256("vault.cli.add", &json!({ "b": 2, "a": { "y": 1, "x": 0 } }));
        let b =
            compute_payload_sha256("vault.cli.add", &json!({ "a": { "x": 0, "y": 1 }, "b": 2 }));
        assert_eq!(a, b);
    }

    #[test]
    fn strong_2fa_approval_blocks_agent_resolve_and_requires_exact_code_and_payload() {
        let engine = AgentControlEngine::new();
        let agent = CallerContext::agent_mcp(Some("claude".into()), Some("s1".into()));
        let human = CallerContext::human_ui();
        let hash = compute_payload_sha256("vault.cli.add", &json!({ "name": "prod-aws" }));

        let (full, redacted) = engine.create_approval_request(
            "vault.cli.add",
            AgentPolicyTier::RequireStrong2Fa,
            &agent,
            "Add CLI profile".into(),
            hash.clone(),
            None,
        );

        // Agent never sees the 2FA challenge code.
        assert!(full.challenge_code.is_some());
        assert!(redacted.challenge_code.is_none());
        let agent_list = engine.list_approvals(&agent, true);
        assert_eq!(agent_list.len(), 1);
        assert!(agent_list[0].challenge_code.is_none());

        // Agent cannot self-approve even if it somehow guessed the code.
        let err = engine
            .resolve_approval(
                &agent,
                &ApprovalResolveParams {
                    request_id: full.id.clone(),
                    approve: true,
                    confirmation_code: full.challenge_code.clone(),
                    secret_value: None,
                    reason: None,
                },
            )
            .unwrap_err();
        assert!(err.contains("only HumanUi"));

        // Human with wrong 2FA code is rejected.
        let err = engine
            .resolve_approval(
                &human,
                &ApprovalResolveParams {
                    request_id: full.id.clone(),
                    approve: true,
                    confirmation_code: Some("000000".into()),
                    secret_value: None,
                    reason: None,
                },
            )
            .unwrap_err();
        assert!(err.contains("2FA"));

        // Human with exact 2FA code succeeds and mints single-use grant.
        let (res, _, _) = engine
            .resolve_approval(
                &human,
                &ApprovalResolveParams {
                    request_id: full.id.clone(),
                    approve: true,
                    confirmation_code: full.challenge_code.clone(),
                    secret_value: None,
                    reason: None,
                },
            )
            .expect("human approval should succeed");
        let grant_id = res.grant_id.expect("grant id");

        // Tampered payload hash is rejected.
        let tampered = compute_payload_sha256("vault.cli.add", &json!({ "name": "evil-aws" }));
        assert!(
            engine
                .consume_approval_grant(&grant_id, "vault.cli.add", &tampered)
                .is_err()
        );

        // Exact payload succeeds once, then replay fails.
        assert!(
            engine
                .consume_approval_grant(&grant_id, "vault.cli.add", &hash)
                .is_ok()
        );
        assert!(
            engine
                .consume_approval_grant(&grant_id, "vault.cli.add", &hash)
                .is_err()
        );
    }

    #[test]
    fn all_modular_rpc_methods_are_classified_and_no_duplicates_exist() {
        let mut seen = std::collections::HashSet::new();
        for &(method, _, _) in STATIC_RPC_POLICY_TABLE {
            assert!(
                seen.insert(method),
                "duplicate entry '{method}' in STATIC_RPC_POLICY_TABLE"
            );
        }

        let modular_tables: &[(&str, &[&str])] = &[
            ("ai_vault", crate::ai_vault::AI_VAULT_RPC_METHODS),
            (
                "browser_bridge",
                crate::browser_bridge::BROWSER_CDP_RPC_METHODS,
            ),
            (
                "chat_advanced",
                crate::chat_advanced::CHAT_ADVANCED_RPC_METHODS,
            ),
            (
                "issue_trackers",
                crate::issue_trackers::ISSUE_TRACKERS_RPC_METHODS,
            ),
            (
                "orchestration_bridge",
                crate::orchestration::ORCHESTRATION_BRIDGE_RPC_METHODS,
            ),
            (
                "plugins_diagnostics",
                crate::plugins_diagnostics::PLUGINS_DIAG_UPDATER_RPC_METHODS,
            ),
            ("ssh_hosts", crate::ssh_hosts::SSH_HOSTS_RPC_METHODS),
            (
                "terminal_extended",
                crate::terminal_extended::TERMINAL_EXTENDED_RPC_METHODS,
            ),
            (
                "voice_emulator_extras",
                crate::voice_emulator_extras::VOICE_EMULATOR_EXTRAS_RPC_METHODS,
            ),
        ];

        for (table_name, methods) in modular_tables {
            for &m in *methods {
                assert!(
                    seen.contains(m),
                    "modular RPC '{m}' from {table_name} is missing from STATIC_RPC_POLICY_TABLE"
                );
            }
        }

        for sensitive in [
            "vault.cli.delete",
            "vault.cli.update",
            "vault.cli.resync",
            "vault.apikey.reveal",
            "vault.apikey.update",
            "policy.shield.updateConfig",
            "accounts.bridge.add",
            "accounts.bridge.reauth",
            "accounts.bridge.remove",
            "accounts.bridge.saveProviderCredential",
            "accounts.bridge.clearProviderCredential",
            "jira.ext.connect",
            "jira.ext.disconnect",
            "gitlab.ext.connect",
            "gitlab.ext.disconnect",
            "bitbucket.ext.connect",
            "bitbucket.ext.disconnect",
            "google.ext.client.import",
            "google.ext.client.export",
            "speech.ext.saveOpenAiApiKey",
            "speech.ext.clearOpenAiApiKey",
            "ssh.ext.submitCredential",
            "extras.hooks.runApprovedSetup",
            "browser.cdp.getCookies",
            "chat.respondApproval",
            "chat.respondQuestion",
            "orchestration.approvalAnswer",
        ] {
            let dec = classify_rpc_policy(sensitive, &json!({}));
            assert_eq!(
                dec.tier,
                AgentPolicyTier::HardDeny,
                "sensitive method '{sensitive}' must be HardDeny"
            );
        }
    }
}
