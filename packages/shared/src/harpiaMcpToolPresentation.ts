export type HarpiaMcpToolLogo = "harpia";

export interface HarpiaMcpToolPresentation {
  readonly displayName: string;
  readonly logo: HarpiaMcpToolLogo;
}

export type HarpiaMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "vault-status"
  | "vault-run-cli"
  | "vault-http"
  | "vault-run-secrets"
  | "vault-sudo"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "worktree-add-repo"
  | "worktree-remove-repo"
  | "worktree-rename-branch"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "policy-check"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "hooks-read"
  | "hooks-update"
  | "workflows-read"
  | "workflows-update"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "external-tool";

export interface HarpiaMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "harpia" | "browser" | "device" | "pull-request";
  readonly summaryAction: HarpiaMcpToolSummaryAction;
}

function tool(
  labels: HarpiaMcpToolDefinition["labels"],
  summaryAction: HarpiaMcpToolSummaryAction,
  icon: HarpiaMcpToolDefinition["icon"] = "harpia",
  displayName = `${labels[0]} ${labels[3]}`,
): HarpiaMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "harpia-direct" for Harpia tools kept out of Code Mode; Pi and persisted threads also use "harpia".
const HARPIA_MCP_SERVER_ALIASES = new Set([
  "harpia",
  "harpia-direct",
  "harpia_direct",
  "harpia",
  "harpia",
]);

const BARE_AMBIGUOUS_HARPIA_TOOLS = new Set(["tool_search", "tool_call"]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const HARPIA_MCP_TOOLS: Readonly<Record<string, HarpiaMcpToolDefinition>> = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  update_issue: tool(["Update", "Updating", "Updated", "an issue"], "set-issue-state"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  link_issues: tool(["Link", "Linking", "Linked", "issues"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  linear_get_viewer: tool(["Read", "Reading", "Read", "Linear viewer"], "list-issues"),
  linear_list_issues: tool(["List", "Listing", "Listed", "Linear issues"], "list-issues"),
  linear_search_issues: tool(["Search", "Searching", "Searched", "Linear issues"], "list-issues"),
  linear_get_issue: tool(["Read", "Reading", "Read", "a Linear issue"], "read-issue"),
  linear_get_issue_history: tool(["Read", "Reading", "Read", "Linear issue history"], "read-issue"),
  linear_create_issue: tool(["Create", "Creating", "Created", "a Linear issue"], "create-issue"),
  linear_update_issue: tool(["Update", "Updating", "Updated", "a Linear issue"], "set-issue-state"),
  linear_batch_update_issues: tool(
    ["Batch update", "Batch updating", "Batch updated", "Linear issues"],
    "set-issue-state",
  ),
  linear_archive_issue: tool(
    ["Archive", "Archiving", "Archived", "a Linear issue"],
    "set-issue-state",
  ),
  linear_unarchive_issue: tool(
    ["Restore", "Restoring", "Restored", "a Linear issue"],
    "set-issue-state",
  ),
  linear_delete_issue: tool(["Delete", "Deleting", "Deleted", "a Linear issue"], "set-issue-state"),
  linear_subscribe_issue: tool(
    ["Subscribe to", "Subscribing to", "Subscribed to", "a Linear issue"],
    "set-issue-state",
  ),
  linear_unsubscribe_issue: tool(
    ["Unsubscribe from", "Unsubscribing from", "Unsubscribed from", "a Linear issue"],
    "set-issue-state",
  ),
  linear_list_comments: tool(["List", "Listing", "Listed", "Linear comments"], "read-issue"),
  linear_create_comment: tool(
    ["Comment on", "Commenting on", "Commented on", "a Linear issue"],
    "comment-issue",
  ),
  linear_update_comment: tool(
    ["Update", "Updating", "Updated", "a Linear comment"],
    "comment-issue",
  ),
  linear_delete_comment: tool(
    ["Delete", "Deleting", "Deleted", "a Linear comment"],
    "comment-issue",
  ),
  linear_resolve_comment: tool(
    ["Resolve", "Resolving", "Resolved", "a Linear comment"],
    "comment-issue",
  ),
  linear_unresolve_comment: tool(
    ["Unresolve", "Unresolving", "Unresolved", "a Linear comment"],
    "comment-issue",
  ),
  linear_add_reaction: tool(["React to", "Reacting to", "Reacted to", "Linear"], "comment-issue"),
  linear_remove_reaction: tool(
    ["Remove reaction on", "Removing reaction on", "Removed reaction on", "Linear"],
    "comment-issue",
  ),
  linear_create_relation: tool(["Link", "Linking", "Linked", "Linear issues"], "link-issue"),
  linear_delete_relation: tool(
    ["Unlink", "Unlinking", "Unlinked", "Linear issues"],
    "unlink-issue",
  ),
  linear_upload_file: tool(
    ["Upload file to", "Uploading file to", "Uploaded file to", "Linear"],
    "comment-issue",
  ),
  linear_prepare_file_upload: tool(
    ["Prepare upload for", "Preparing upload for", "Prepared upload for", "Linear"],
    "comment-issue",
  ),
  linear_download_file: tool(
    ["Download file from", "Downloading file from", "Downloaded file from", "Linear"],
    "read-issue",
  ),
  linear_create_attachment: tool(
    ["Attach link to", "Attaching link to", "Attached link to", "a Linear issue"],
    "comment-issue",
  ),
  linear_update_attachment: tool(
    ["Update attachment on", "Updating attachment on", "Updated attachment on", "a Linear issue"],
    "comment-issue",
  ),
  linear_delete_attachment: tool(
    [
      "Remove attachment from",
      "Removing attachment from",
      "Removed attachment from",
      "a Linear issue",
    ],
    "comment-issue",
  ),
  linear_list_team_metadata: tool(
    ["Read", "Reading", "Read", "Linear team metadata"],
    "list-issues",
  ),
  linear_create_label: tool(["Create", "Creating", "Created", "a Linear label"], "create-issue"),
  linear_update_label: tool(["Update", "Updating", "Updated", "a Linear label"], "set-issue-state"),
  linear_delete_label: tool(["Delete", "Deleting", "Deleted", "a Linear label"], "set-issue-state"),
  linear_create_workflow_state: tool(
    ["Create", "Creating", "Created", "a Linear workflow state"],
    "create-issue",
  ),
  linear_update_workflow_state: tool(
    ["Update", "Updating", "Updated", "a Linear workflow state"],
    "set-issue-state",
  ),
  linear_archive_workflow_state: tool(
    ["Archive", "Archiving", "Archived", "a Linear workflow state"],
    "set-issue-state",
  ),
  linear_list_projects: tool(["List", "Listing", "Listed", "Linear projects"], "list-issues"),
  linear_get_project: tool(["Read", "Reading", "Read", "a Linear project"], "read-issue"),
  linear_create_project: tool(
    ["Create", "Creating", "Created", "a Linear project"],
    "create-issue",
  ),
  linear_update_project: tool(
    ["Update", "Updating", "Updated", "a Linear project"],
    "set-issue-state",
  ),
  linear_archive_project: tool(
    ["Archive", "Archiving", "Archived", "a Linear project"],
    "set-issue-state",
  ),
  linear_unarchive_project: tool(
    ["Restore", "Restoring", "Restored", "a Linear project"],
    "set-issue-state",
  ),
  linear_delete_project: tool(
    ["Delete", "Deleting", "Deleted", "a Linear project"],
    "set-issue-state",
  ),
  linear_list_project_milestones: tool(
    ["List", "Listing", "Listed", "Linear project milestones"],
    "list-issues",
  ),
  linear_create_project_milestone: tool(
    ["Create", "Creating", "Created", "a Linear project milestone"],
    "create-issue",
  ),
  linear_update_project_milestone: tool(
    ["Update", "Updating", "Updated", "a Linear project milestone"],
    "set-issue-state",
  ),
  linear_delete_project_milestone: tool(
    ["Delete", "Deleting", "Deleted", "a Linear project milestone"],
    "set-issue-state",
  ),
  linear_list_project_updates: tool(
    ["List", "Listing", "Listed", "Linear project updates"],
    "list-issues",
  ),
  linear_create_project_update: tool(
    ["Post", "Posting", "Posted", "a Linear project update"],
    "comment-issue",
  ),
  linear_update_project_update: tool(
    ["Update", "Updating", "Updated", "a Linear project update"],
    "comment-issue",
  ),
  linear_archive_project_update: tool(
    ["Archive", "Archiving", "Archived", "a Linear project update"],
    "set-issue-state",
  ),
  linear_list_cycles: tool(["List", "Listing", "Listed", "Linear cycles"], "list-issues"),
  linear_get_cycle: tool(["Read", "Reading", "Read", "a Linear cycle"], "read-issue"),
  linear_update_cycle: tool(["Update", "Updating", "Updated", "a Linear cycle"], "set-issue-state"),
  linear_archive_cycle: tool(
    ["Archive", "Archiving", "Archived", "a Linear cycle"],
    "set-issue-state",
  ),
  linear_list_initiatives: tool(["List", "Listing", "Listed", "Linear initiatives"], "list-issues"),
  linear_get_initiative: tool(["Read", "Reading", "Read", "a Linear initiative"], "read-issue"),
  linear_create_initiative: tool(
    ["Create", "Creating", "Created", "a Linear initiative"],
    "create-issue",
  ),
  linear_update_initiative: tool(
    ["Update", "Updating", "Updated", "a Linear initiative"],
    "set-issue-state",
  ),
  linear_delete_initiative: tool(
    ["Delete", "Deleting", "Deleted", "a Linear initiative"],
    "set-issue-state",
  ),
  linear_list_users: tool(["List", "Listing", "Listed", "Linear users"], "list-issues"),
  linear_list_documents: tool(["List", "Listing", "Listed", "Linear documents"], "list-issues"),
  linear_get_document: tool(["Read", "Reading", "Read", "a Linear document"], "read-issue"),
  linear_create_document: tool(
    ["Create", "Creating", "Created", "a Linear document"],
    "create-issue",
  ),
  linear_update_document: tool(
    ["Update", "Updating", "Updated", "a Linear document"],
    "set-issue-state",
  ),
  linear_delete_document: tool(
    ["Delete", "Deleting", "Deleted", "a Linear document"],
    "set-issue-state",
  ),
  linear_unarchive_document: tool(
    ["Restore", "Restoring", "Restored", "a Linear document"],
    "set-issue-state",
  ),
  linear_list_custom_views: tool(
    ["List", "Listing", "Listed", "Linear custom views"],
    "list-issues",
  ),
  linear_list_notifications: tool(
    ["List", "Listing", "Listed", "Linear notifications"],
    "list-issues",
  ),
  linear_mark_notification_read: tool(
    ["Update", "Updating", "Updated", "a Linear notification"],
    "set-issue-state",
  ),
  linear_graphql: tool(["Run", "Running", "Ran", "a Linear GraphQL query"], "list-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  harpia_vault_status: tool(
    ["Check", "Checking", "Checked", "Harpia Vault status"],
    "vault-status",
  ),
  harpia_vault_run_cli: tool(["Run", "Running", "Ran", "a CLI Vault command"], "vault-run-cli"),
  harpia_vault_http: tool(["Call", "Calling", "Called", "API Keys Gateway"], "vault-http"),
  harpia_vault_run_with_secrets: tool(
    ["Run", "Running", "Ran", "a command with vault secrets"],
    "vault-run-secrets",
  ),
  harpia_vault_sudo: tool(["Run", "Running", "Ran", "a Managed Sudo command"], "vault-sudo"),
  harpia_telemetry_overview: tool(
    ["Read", "Reading", "Read", "telemetry overview"],
    "environment-read",
  ),
  harpia_telemetry_search_actions: tool(
    ["Search", "Searching", "Searched", "telemetry actions"],
    "thread-search",
  ),
  harpia_telemetry_session: tool(["Read", "Reading", "Read", "telemetry session"], "thread-read"),
  harpia_telemetry_cost: tool(["Read", "Reading", "Read", "telemetry cost"], "environment-read"),
  harpia_telemetry_scopes: tool(
    ["Manage", "Managing", "Managed", "telemetry scopes"],
    "environment-update",
  ),
  harpia_telemetry_export: tool(
    ["Export", "Exporting", "Exported", "a telemetry snapshot"],
    "environment-update",
  ),
  create_threads: tool(["Create", "Creating", "Created", "Harpia threads"], "thread-create"),
  harpia_thread_start: tool(["Start", "Starting", "Started", "a Harpia thread"], "thread-create"),
  harpia_thread_list: tool(["List", "Listing", "Listed", "Harpia threads"], "thread-list"),
  harpia_thread_read: tool(["Read", "Reading", "Read", "a Harpia thread"], "thread-read"),
  harpia_thread_send: tool(["Send", "Sending", "Sent", "to a Harpia thread"], "thread-send"),
  harpia_thread_wait: tool(["Wait", "Waiting", "Waited", "for a Harpia thread"], "thread-wait"),
  harpia_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  harpia_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  harpia_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a Harpia thread"],
    "thread-interrupt",
  ),
  harpia_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  harpia_worktree_status: tool(
    ["Get", "Getting", "Got", "thread worktree status"],
    "worktree-status",
  ),
  harpia_worktree_add_repo: tool(
    ["Add", "Adding", "Added", "repository worktree to thread"],
    "worktree-add-repo",
  ),
  harpia_worktree_remove_repo: tool(
    ["Remove", "Removing", "Removed", "repository worktree from thread"],
    "worktree-remove-repo",
  ),
  harpia_worktree_rename_branch: tool(
    ["Rename", "Renaming", "Renamed", "thread worktree branch"],
    "worktree-rename-branch",
  ),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  device_create: tool(["Create", "Creating", "Created", "a virtual device"], "device", "device"),
  device_remove: tool(["Remove", "Removing", "Removed", "a virtual device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  harpia_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  harpia_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  harpia_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  harpia_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  harpia_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  harpia_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  harpia_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  harpia_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  harpia_queue_reorder: tool(
    ["Reorder", "Reordering", "Reordered", "a queued run"],
    "queue-reorder",
  ),
  harpia_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  harpia_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  harpia_pending_request_read: tool(
    ["Read", "Reading", "Read", "pending questions"],
    "question-read",
  ),
  harpia_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  harpia_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  harpia_thread_configure: tool(
    ["Use", "Using", "Used", "thread model settings"],
    "thread-configure",
  ),
  harpia_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  harpia_thread_fork: tool(
    ["Fork", "Forking", "Requested a fork of", "this thread"],
    "thread-fork",
  ),
  harpia_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  harpia_thread_search: tool(
    ["Search", "Searching", "Searched", "thread content"],
    "thread-search",
  ),
  harpia_thread_transfers: tool(
    ["Read", "Reading", "Read", "thread transfers"],
    "thread-transfers",
  ),
  harpia_thread_organize: tool(
    ["Organize", "Organizing", "Organized", "a thread"],
    "thread-organize",
  ),
  harpia_thread_update: tool(
    ["Update", "Updating", "Updated", "Harpia thread metadata"],
    "thread-update",
  ),
  harpia_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  harpia_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  harpia_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  harpia_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  harpia_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  harpia_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  harpia_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  harpia_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  harpia_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  harpia_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  harpia_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  harpia_policy_check: tool(["Check", "Checking", "Checked", "project policy"], "policy-check"),
  harpia_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  harpia_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  harpia_hooks_read: tool(["Read", "Reading", "Read", "agent hooks"], "hooks-read"),
  harpia_hooks_update: tool(["Update", "Updating", "Updated", "agent hooks"], "hooks-update"),
  harpia_agent_workflows_read: tool(
    ["Read", "Reading", "Read", "agent workflows"],
    "workflows-read",
  ),
  harpia_agent_workflows_update: tool(
    ["Update", "Updating", "Updated", "an agent workflow"],
    "workflows-update",
  ),
  harpia_thread_launch: tool(
    ["Launch", "Launching", "Launched", "a project thread"],
    "thread-create",
  ),
  harpia_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  harpia_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  harpia_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  harpia_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  harpia_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  harpia_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  harpia_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  harpia_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  harpia_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  harpia_thread_send_attachments: tool(
    ["Send", "Sending", "Sent", "attachments"],
    "attachment-send",
  ),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  studio_ui_inspect: tool(["Inspect", "Inspecting", "Inspected", "a UI screen"], "html-preview"),
  studio_ui_render: tool(["Render", "Rendering", "Rendered", "a UI Studio preview"], "html-render"),
  studio_ui_lint: tool(["Lint", "Linting", "Linted", "UI craft"], "html-preview"),
  studio_db_introspect: tool(
    ["Introspect", "Introspecting", "Introspected", "a database schema"],
    "html-preview",
  ),
  studio_db_diagram: tool(["Render", "Rendering", "Rendered", "a database diagram"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  harpia_collab_list_threads: tool(["List", "Listing", "Listed", "Collab threads"], "thread-list"),
  harpia_collab_publish: tool(
    ["Publish", "Publishing", "Published", "a Studio revision to Collab"],
    "html-render",
  ),
  harpia_collab_get_feedback: tool(["Read", "Reading", "Read", "Collab feedback"], "thread-read"),
  email_get_account: tool(["Check", "Checking", "Checked", "email account"], "capabilities"),
  email_list_mailboxes: tool(["List", "Listing", "Listed", "email mailboxes"], "thread-list"),
  email_search_messages: tool(["Search", "Searching", "Searched", "emails"], "thread-list"),
  email_read_message: tool(["Read", "Reading", "Read", "an email"], "thread-read"),
  email_create_draft: tool(["Draft", "Drafting", "Drafted", "an email"], "send-to-user"),
  email_send_message: tool(["Send", "Sending", "Sent", "an email"], "send-to-user"),
  harpia_thread_force_stop: tool(
    ["Force stop", "Force stopping", "Force stopped", "a thread"],
    "thread-interrupt",
  ),
  harpia_thread_group: tool(["Group", "Grouping", "Grouped", "threads"], "thread-organize"),
  harpia_feedback: tool(["Submit", "Submitting", "Submitted", "feedback"], "environment-update"),
  codegraph_explore: tool(["Explore", "Exploring", "Explored", "code graph"], "thread-search"),
  tool_search: tool(["Search", "Searching", "Searched", "Harpia tools"], "capabilities"),
  tool_call: tool(["Run", "Running", "Ran", "a Harpia tool"], "capabilities"),
};

export const HARPIA_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(HARPIA_MCP_TOOLS));

function normalizeHarpiaMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveHarpiaMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseHarpiaMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseHarpiaMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseHarpiaMcpToolName(value: string): string | null {
  const label = normalizeHarpiaMcpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      HARPIA_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch =
    /^(?<server>harpia[-_]direct|harpia|harpia[-_]code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(label);
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  // Never match bare unqualified `tool_search` or `tool_call` (e.g. Pi's built-in `tool_search`).
  if (!BARE_AMBIGUOUS_HARPIA_TOOLS.has(label) && Object.hasOwn(HARPIA_MCP_TOOLS, label))
    return label;

  const prefixed = /^(?:mcp[-_]{1,2})?(?:harpia|harpia[-_]code)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(
    label,
  );
  const candidate = prefixed?.groups?.tool;
  if (candidate !== undefined && Object.hasOwn(HARPIA_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^(?:harpia|harpia)-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(HARPIA_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function resolveHarpiaMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveHarpiaMcpToolName(toolName);
  return name !== null && Object.hasOwn(HARPIA_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined => {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as SummaryInput;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as SummaryInput)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * Unwraps deferred-proxy `tool_call({ name, arguments })` invocations to the underlying Harpia tool
 * name and parsed argument object so Cursor, OpenCode, and Muse share identical presentation and
 * output-extraction behavior with ACP.
 */
export function unwrapHarpiaMcpToolCall(
  toolName: string | null | undefined,
  input?: unknown,
): { readonly toolName: string | null; readonly input: unknown } {
  const name = toolName == null ? null : resolveHarpiaMcpToolId(toolName);
  if (name !== "tool_call") return { toolName: name, input };
  const outer = asSummaryInput(input);
  const fields =
    outer !== undefined && asSummaryInput(outer.args) !== undefined
      ? asSummaryInput(outer.args)
      : outer;
  if (typeof fields?.name !== "string") return { toolName: name, input };
  const rawTarget = fields.name.trim();
  const target =
    resolveHarpiaMcpToolId(rawTarget) ??
    (Object.hasOwn(HARPIA_MCP_TOOLS, rawTarget) ? rawTarget : null);
  if (target === null || target === "tool_call" || target === "tool_search") {
    return { toolName: name, input };
  }
  return {
    toolName: target,
    input: asSummaryInput(fields.arguments) ?? {},
  };
}

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  harpia_queue: (action) => `harpia_queue_${action}`,
  harpia_pending_request: (action) => `harpia_pending_request_${action}`,
  harpia_thread_transfer: (action) =>
    ({
      fork: "harpia_thread_fork",
      merge_back: "harpia_thread_merge_back",
      status: "harpia_thread_transfers",
    })[action],
};

/** Parses an external hub tool target (`ext:<server>/<tool>` or legacy `ext__<server>__<tool>`). */
export function parseExternalMcpToolTarget(
  rawTarget: string | null | undefined,
): { readonly server: string; readonly tool: string } | null {
  if (typeof rawTarget !== "string") return null;
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith("ext:")) {
    const rest = trimmed.slice(4);
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1) {
      return { server: rest.slice(0, slash), tool: rest.slice(slash + 1) };
    }
    return null;
  }
  const legacy = /^ext__(?<server>.+?)__(?<tool>.+)$/.exec(trimmed);
  if (legacy?.groups?.server && legacy.groups.tool) {
    return { server: legacy.groups.server, tool: legacy.groups.tool };
  }
  return null;
}

/** Extracts an external hub tool call from a `tool_call` invocation, if present. */
export function unwrapExternalMcpToolCall(
  toolName: string | null | undefined,
  input?: unknown,
): {
  readonly targetName: string;
  readonly server: string;
  readonly tool: string;
  readonly input: unknown;
} | null {
  const name = toolName == null ? null : resolveHarpiaMcpToolId(toolName);
  if (name !== "tool_call") return null;
  const outer = asSummaryInput(input);
  const fields =
    outer !== undefined && asSummaryInput(outer.args) !== undefined
      ? asSummaryInput(outer.args)
      : outer;
  if (typeof fields?.name !== "string") return null;
  const rawTarget = fields.name.trim();
  const parsed = parseExternalMcpToolTarget(rawTarget);
  if (parsed === null) return null;
  return {
    targetName: rawTarget,
    server: parsed.server,
    tool: parsed.tool,
    input: asSummaryInput(fields.arguments) ?? {},
  };
}

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveHarpiaMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): HarpiaMcpToolDefinition | null {
  const externalCall = unwrapExternalMcpToolCall(toolName, input);
  if (externalCall !== null) {
    const detail = `${externalCall.server} / ${externalCall.tool}`;
    return tool(["Run", "Running", "Ran", detail], "external-tool", "harpia", detail);
  }
  const unwrapped = unwrapHarpiaMcpToolCall(toolName, input);
  const name = unwrapped.toolName;
  if (name === null || !Object.hasOwn(HARPIA_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(unwrapped.input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "harpia_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(HARPIA_MCP_TOOLS, actionTool)
    ? HARPIA_MCP_TOOLS[actionTool]!
    : HARPIA_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => HarpiaMcpToolSummaryAction | undefined>
> = {
  harpia_thread_configure: ({ modelSelection }) =>
    modelSelection === undefined ? "thread-configuration" : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveHarpiaMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): HarpiaMcpToolSummaryAction | null {
  const definition = resolveHarpiaMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const unwrapped = unwrapHarpiaMcpToolCall(toolName, input);
  const summarize = unwrapped.toolName === null ? undefined : ACTION_SUMMARIES[unwrapped.toolName];
  const fields = asSummaryInput(unwrapped.input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveHarpiaMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): HarpiaMcpToolPresentation | null {
  const definition = resolveHarpiaMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "harpia" };
}
