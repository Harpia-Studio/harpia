import {
  IssueOperationError,
  IssueUnavailableError,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@harpia/contracts";
import * as LinearApi from "@harpia/issue-tracker-linear/server/LinearApi";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  LinearApi.LinearApi,
  Orchestrator.OrchestratorV2,
  ThreadIssueService.ThreadIssueService,
  ThreadManagementService.ThreadManagementService,
];

export const LinearToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  IssueUnavailableError,
  IssueOperationError,
]);
export type LinearToolError = typeof LinearToolError.Type;

const LinearUserSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  avatarUrl: Schema.NullOr(Schema.String),
});

const LinearStateSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  color: Schema.String,
  position: Schema.Number,
});

const LinearLabelSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

const LinearIssueSummary = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  url: Schema.String,
  priority: Schema.Number,
  dueDate: Schema.NullOr(Schema.String),
  estimate: Schema.NullOr(Schema.Number),
  state: LinearStateSummary,
  teamKey: Schema.String,
  assignee: Schema.NullOr(LinearUserSummary),
  labels: Schema.Array(LinearLabelSummary),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
  canceledAt: Schema.NullOr(Schema.String),
});

const LinearCommentSummary = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  author: Schema.NullOr(Schema.String),
});

const LinearProjectOut = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  state: Schema.String,
  progress: Schema.Number,
  startDate: Schema.NullOr(Schema.String),
  targetDate: Schema.NullOr(Schema.String),
  url: Schema.String,
  lead: Schema.NullOr(LinearUserSummary),
  teams: Schema.Array(
    Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
  ),
});

const LinearCycleOut = Schema.Struct({
  id: Schema.String,
  number: Schema.Number,
  name: Schema.NullOr(Schema.String),
  startsAt: Schema.String,
  endsAt: Schema.String,
  progress: Schema.Number,
  team: Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
});

const LinearDocumentOut = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  slugId: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  creator: Schema.NullOr(LinearUserSummary),
  project: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

const OkResult = Schema.Struct({ success: Schema.Boolean });

const LinearGetViewerTool = Tool.make("linear_get_viewer", {
  description:
    "Get the authenticated Linear user, workspace URL key, and all teams available to Harpia's Linear connection.",
  // Omit `parameters` so Tool.make uses Tool.EmptyParams (valid top-level `type: "object"` schema).
  success: Schema.Struct({
    viewer: LinearUserSummary,
    workspace: Schema.String,
    teams: Schema.Array(
      Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get viewer & teams")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListIssuesTool = Tool.make("linear_list_issues", {
  description:
    "Search and filter Linear issues across teams by teamKey, stateName, stateType, assignee, label, priority (0=none,1=urgent,2=high,3=medium,4=low), or free-text query.",
  parameters: Schema.Struct({
    teamKey: Schema.optional(TrimmedNonEmptyString),
    stateName: Schema.optional(TrimmedNonEmptyString),
    stateType: Schema.optional(
      Schema.Literals(["triage", "backlog", "unstarted", "started", "completed", "canceled"]),
    ),
    assignee: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Assignee displayName, email, or 'me' for the authenticated viewer.",
      }),
    ),
    label: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    projectId: Schema.optional(TrimmedNonEmptyString),
    cycleId: Schema.optional(TrimmedNonEmptyString),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    orderBy: Schema.optional(Schema.Literals(["updatedAt", "createdAt"])),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    issues: Schema.Array(LinearIssueSummary),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List issues")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetIssueTool = Tool.make("linear_get_issue", {
  description:
    "Read complete details of a Linear issue by identifier (e.g. BID-123) or UUID, including description, priority, dueDate, estimate, branchName, project, cycle, parent, sub-issues, relations, attachments, comments, and team workflow states.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.annotate({ description: "Issue identifier (e.g. BID-123) or UUID." }),
    commentsLimit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
    ),
  }),
  success: Schema.Struct({
    ...LinearIssueSummary.fields,
    description: Schema.NullOr(Schema.String),
    branchName: Schema.String,
    project: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        state: Schema.String,
        url: Schema.String,
      }),
    ),
    cycle: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        number: Schema.Number,
        name: Schema.NullOr(Schema.String),
        startsAt: Schema.String,
        endsAt: Schema.String,
      }),
    ),
    parent: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        identifier: Schema.String,
        title: Schema.String,
        state: LinearStateSummary,
      }),
    ),
    children: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        identifier: Schema.String,
        title: Schema.String,
        priority: Schema.Number,
        url: Schema.String,
        state: LinearStateSummary,
        assignee: Schema.NullOr(LinearUserSummary),
      }),
    ),
    relations: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        type: Schema.String,
        relatedIssue: Schema.Struct({
          id: Schema.String,
          identifier: Schema.String,
          title: Schema.String,
          url: Schema.String,
        }),
      }),
    ),
    teamStates: Schema.Array(LinearStateSummary),
    attachments: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        url: Schema.String,
        title: Schema.String,
        subtitle: Schema.NullOr(Schema.String),
        sourceType: Schema.NullOr(Schema.String),
      }),
    ),
    comments: Schema.Array(LinearCommentSummary),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get issue")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateIssueTool = Tool.make("linear_create_issue", {
  description:
    "Create a new Linear issue with full control over team, title, description, state, priority (0-4), estimate, dueDate (YYYY-MM-DD), assignee, labels, project, cycle, and parentId. Optionally links the created issue directly to the current Harpia thread.",
  parameters: Schema.Struct({
    teamKey: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Team key like BID or ENG." }),
    ),
    teamId: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Team UUID (if teamKey is omitted)." }),
    ),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    stateName: Schema.optional(TrimmedNonEmptyString),
    stateId: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    estimate: Schema.optional(Schema.Number),
    dueDate: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "ISO date YYYY-MM-DD." }),
    ),
    assignee: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Assignee displayName, email, UUID, or 'me'.",
      }),
    ),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    projectId: Schema.optional(TrimmedNonEmptyString),
    cycleId: Schema.optional(TrimmedNonEmptyString),
    parentId: Schema.optional(TrimmedNonEmptyString),
    linkToThread: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    identifier: Schema.String,
    url: Schema.String,
    linkedToThread: Schema.Boolean,
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateIssueTool = Tool.make("linear_update_issue", {
  description:
    "Update any field of an existing Linear issue by identifier (e.g. BID-123) or UUID: title, description, state, priority (0-4), estimate, dueDate, assignee (null to unassign), labels, projectId, cycleId, parentId.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.annotate({ description: "Issue identifier (e.g. BID-123) or UUID." }),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    stateName: Schema.optional(TrimmedNonEmptyString),
    stateId: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    estimate: Schema.optional(Schema.NullOr(Schema.Number)),
    dueDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    assignee: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    projectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    cycleId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    parentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearArchiveIssueTool = Tool.make("linear_archive_issue", {
  description: "Archive a Linear issue by identifier or UUID.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Archive issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteIssueTool = Tool.make("linear_delete_issue", {
  description: "Permanently delete (trash) a Linear issue by identifier or UUID.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateCommentTool = Tool.make("linear_create_comment", {
  description: "Post a comment (or threaded reply via parentId) on a Linear issue.",
  parameters: Schema.Struct({
    issueId: TrimmedNonEmptyString.annotate({
      description: "Issue identifier (e.g. BID-123) or UUID.",
    }),
    body: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
    parentId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create comment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateCommentTool = Tool.make("linear_update_comment", {
  description: "Update the markdown body of an existing Linear comment.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    body: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
  }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update comment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteCommentTool = Tool.make("linear_delete_comment", {
  description: "Delete a Linear comment by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete comment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearAddReactionTool = Tool.make("linear_add_reaction", {
  description: "Add an emoji reaction to a Linear issue or comment.",
  parameters: Schema.Struct({
    issueId: Schema.optional(TrimmedNonEmptyString),
    commentId: Schema.optional(TrimmedNonEmptyString),
    emoji: TrimmedNonEmptyString,
  }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Add reaction")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearRemoveReactionTool = Tool.make("linear_remove_reaction", {
  description: "Remove a reaction by its reaction id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Remove reaction")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateRelationTool = Tool.make("linear_create_relation", {
  description: "Create a relation between two Linear issues (blocks, duplicate, related).",
  parameters: Schema.Struct({
    issueId: TrimmedNonEmptyString.annotate({ description: "Source issue identifier or UUID." }),
    relatedIssueId: TrimmedNonEmptyString.annotate({
      description: "Target issue identifier or UUID.",
    }),
    type: Schema.Literals(["blocks", "duplicate", "related"]),
  }),
  success: Schema.Struct({ id: Schema.String, type: Schema.String }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create issue relation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteRelationTool = Tool.make("linear_delete_relation", {
  description: "Delete a Linear issue relation by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete issue relation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateAttachmentTool = Tool.make("linear_create_attachment", {
  description: "Attach an external URL/link to a Linear issue.",
  parameters: Schema.Struct({
    issueId: TrimmedNonEmptyString.annotate({ description: "Issue identifier or UUID." }),
    title: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    subtitle: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({ id: Schema.String, url: Schema.String, title: Schema.String }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create attachment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteAttachmentTool = Tool.make("linear_delete_attachment", {
  description: "Delete a Linear attachment by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete attachment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListTeamMetadataTool = Tool.make("linear_list_team_metadata", {
  description:
    "List a Linear team's workflow states, labels (team + workspace), members, and issue templates.",
  parameters: Schema.Struct({
    teamKey: TrimmedNonEmptyString.annotate({ description: "Team key like BID or ENG." }),
  }),
  success: Schema.Struct({
    team: Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
    states: Schema.Array(LinearStateSummary),
    labels: Schema.Array(LinearLabelSummary),
    members: Schema.Array(LinearUserSummary),
    templates: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        description: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List team metadata")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateLabelTool = Tool.make("linear_create_label", {
  description: "Create a new Linear issue label (workspace-wide or scoped to a team).",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString,
    color: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Hex color like #f97316." }),
    ),
    description: Schema.optional(Schema.String),
    teamKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: LinearLabelSummary,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create label")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearListProjectsTool = Tool.make("linear_list_projects", {
  description: "List Linear projects in the workspace.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projects: Schema.Array(LinearProjectOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List projects")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetProjectTool = Tool.make("linear_get_project", {
  description: "Get a Linear project's details, content, and issues.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: Schema.Struct({
    ...LinearProjectOut.fields,
    content: Schema.NullOr(Schema.String),
    issues: Schema.Array(LinearIssueSummary),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get project")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateProjectTool = Tool.make("linear_create_project", {
  description: "Create a new Linear project associated with one or more teams.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString,
    teamIds: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
    description: Schema.optional(Schema.String),
    state: Schema.optional(TrimmedNonEmptyString),
    startDate: Schema.optional(TrimmedNonEmptyString),
    targetDate: Schema.optional(TrimmedNonEmptyString),
    leadId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: LinearProjectOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateProjectTool = Tool.make("linear_update_project", {
  description: "Update an existing Linear project.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.String),
    state: Schema.optional(TrimmedNonEmptyString),
    startDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    targetDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    leadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: LinearProjectOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListCyclesTool = Tool.make("linear_list_cycles", {
  description: "List Linear cycles, optionally filtered by teamKey.",
  parameters: Schema.Struct({
    teamKey: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    cycles: Schema.Array(LinearCycleOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List cycles")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListUsersTool = Tool.make("linear_list_users", {
  description: "List users in the Linear workspace.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 250 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeDisabled: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    users: Schema.Array(
      Schema.Struct({
        ...LinearUserSummary.fields,
        active: Schema.Boolean,
        admin: Schema.Boolean,
      }),
    ),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List users")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListDocumentsTool = Tool.make("linear_list_documents", {
  description: "List Linear documents in the workspace.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    documents: Schema.Array(LinearDocumentOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List documents")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetDocumentTool = Tool.make("linear_get_document", {
  description: "Read a Linear document including its full markdown content.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: Schema.Struct({
    ...LinearDocumentOut.fields,
    content: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get document")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateDocumentTool = Tool.make("linear_create_document", {
  description: "Create a new Linear document (optionally attached to a project).",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString,
    content: Schema.optional(Schema.String),
    projectId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: LinearDocumentOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create document")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateDocumentTool = Tool.make("linear_update_document", {
  description: "Update a Linear document's title or markdown content.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString),
    content: Schema.optional(Schema.String),
  }),
  success: LinearDocumentOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update document")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const LinearToolkit = Toolkit.make(
  LinearGetViewerTool,
  LinearListIssuesTool,
  LinearGetIssueTool,
  LinearCreateIssueTool,
  LinearUpdateIssueTool,
  LinearArchiveIssueTool,
  LinearDeleteIssueTool,
  LinearCreateCommentTool,
  LinearUpdateCommentTool,
  LinearDeleteCommentTool,
  LinearAddReactionTool,
  LinearRemoveReactionTool,
  LinearCreateRelationTool,
  LinearDeleteRelationTool,
  LinearCreateAttachmentTool,
  LinearDeleteAttachmentTool,
  LinearListTeamMetadataTool,
  LinearCreateLabelTool,
  LinearListProjectsTool,
  LinearGetProjectTool,
  LinearCreateProjectTool,
  LinearUpdateProjectTool,
  LinearListCyclesTool,
  LinearListUsersTool,
  LinearListDocumentsTool,
  LinearGetDocumentTool,
  LinearCreateDocumentTool,
  LinearUpdateDocumentTool,
);
