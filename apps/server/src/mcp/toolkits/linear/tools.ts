import {
  IssueOperationError,
  IssueUnavailableError,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@harpia/contracts";
import * as LinearApi from "@harpia/issue-tracker-linear/server/LinearApi";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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
  FileSystem.FileSystem,
  Path.Path,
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

const LinearReactionSummary = Schema.Struct({
  id: Schema.String,
  emoji: Schema.String,
  user: Schema.NullOr(LinearUserSummary),
});

const LinearCommentSummary = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  author: Schema.NullOr(Schema.String),
  parentId: Schema.optional(Schema.NullOr(Schema.String)),
  resolvedAt: Schema.optional(Schema.NullOr(Schema.String)),
  reactions: Schema.optional(Schema.Array(LinearReactionSummary)),
});

const LinearProjectMilestoneOut = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: Schema.String,
  progress: Schema.Number,
  sortOrder: Schema.Number,
  targetDate: Schema.NullOr(Schema.String),
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

const LinearProjectUpdateOut = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  health: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  user: LinearUserSummary,
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

const LinearInitiativeOut = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: Schema.String,
  targetDate: Schema.NullOr(Schema.String),
  url: Schema.String,
  owner: Schema.NullOr(LinearUserSummary),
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
    projectMilestoneId: Schema.optional(TrimmedNonEmptyString),
    cycleId: Schema.optional(TrimmedNonEmptyString),
    parentId: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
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
    projectMilestone: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        targetDate: Schema.NullOr(Schema.String),
        status: Schema.String,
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
    inverseRelations: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        type: Schema.String,
        issue: Schema.Struct({
          id: Schema.String,
          identifier: Schema.String,
          title: Schema.String,
          url: Schema.String,
        }),
      }),
    ),
    reactions: Schema.Array(LinearReactionSummary),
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
    projectMilestoneId: Schema.optional(TrimmedNonEmptyString),
    cycleId: Schema.optional(TrimmedNonEmptyString),
    parentId: Schema.optional(TrimmedNonEmptyString),
    templateId: Schema.optional(TrimmedNonEmptyString),
    subscriberIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    sortOrder: Schema.optional(Schema.Number),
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
    teamKey: Schema.optional(TrimmedNonEmptyString),
    teamId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    stateName: Schema.optional(TrimmedNonEmptyString),
    stateId: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    estimate: Schema.optional(Schema.NullOr(Schema.Number)),
    dueDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    assignee: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    addedLabels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    removedLabels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    projectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    projectMilestoneId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    cycleId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    parentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    snoozedUntilAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    subscriberIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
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
  success: Schema.Struct({
    success: Schema.Boolean,
    id: Schema.String,
    url: Schema.String,
    body: Schema.String,
    createdAt: Schema.String,
  }),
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
  description: "Create a relation between two Linear issues (blocks, duplicate, related, similar).",
  parameters: Schema.Struct({
    issueId: TrimmedNonEmptyString.annotate({ description: "Source issue identifier or UUID." }),
    relatedIssueId: TrimmedNonEmptyString.annotate({
      description: "Target issue identifier or UUID.",
    }),
    type: Schema.Literals(["blocks", "duplicate", "related", "similar"]),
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
    content: Schema.optional(Schema.String),
    state: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    icon: Schema.optional(TrimmedNonEmptyString),
    color: Schema.optional(TrimmedNonEmptyString),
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
    content: Schema.optional(Schema.String),
    state: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    icon: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    color: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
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
  description:
    "Create a new Linear document (optionally attached to a project, issue, or initiative).",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString,
    content: Schema.optional(Schema.String),
    projectId: Schema.optional(TrimmedNonEmptyString),
    issueId: Schema.optional(TrimmedNonEmptyString),
    initiativeId: Schema.optional(TrimmedNonEmptyString),
    icon: Schema.optional(TrimmedNonEmptyString),
    color: Schema.optional(TrimmedNonEmptyString),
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

const LinearDeleteDocumentTool = Tool.make("linear_delete_document", {
  description: "Delete (archive) a Linear document by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete document")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUnarchiveDocumentTool = Tool.make("linear_unarchive_document", {
  description: "Restore an archived Linear document by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Unarchive document")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUploadFileTool = Tool.make("linear_upload_file", {
  description:
    "Upload a binary file (PNG, JPEG, WebP, GIF, PDF, MP4, etc.) from a local filePath or base64 payload directly to Linear's asset storage. Returns the permanent assetUrl and ready-to-embed markdown (![name](assetUrl)), and can optionally attach the uploaded file to a Linear issue or post it in a comment in one call.",
  parameters: Schema.Struct({
    filePath: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Absolute path to a local file to upload (mutually exclusive with base64).",
      }),
    ),
    base64: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "Base64-encoded file bytes (mutually exclusive with filePath; requires filename).",
      }),
    ),
    filename: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Filename for the uploaded asset (inferred from filePath if omitted).",
      }),
    ),
    contentType: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "MIME type (e.g. image/png, application/pdf). Inferred from filename if omitted.",
      }),
    ),
    makePublic: Schema.optional(Schema.Boolean),
    issueId: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Optional issue identifier (e.g. BID-2354) or UUID to attach or comment on.",
      }),
    ),
    attachToIssue: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "When true with issueId, creates a Linear attachment pointing to the uploaded assetUrl.",
      }),
    ),
    attachmentTitle: Schema.optional(TrimmedNonEmptyString),
    attachmentSubtitle: Schema.optional(Schema.String),
    commentOnIssue: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "When true with issueId, posts a comment on the issue embedding the uploaded asset.",
      }),
    ),
    commentPrefix: Schema.optional(
      Schema.String.annotate({
        description:
          "Optional markdown text placed above the embedded asset when commentOnIssue is true.",
      }),
    ),
  }),
  success: Schema.Struct({
    assetUrl: Schema.String,
    filename: Schema.String,
    contentType: Schema.String,
    size: Schema.Number,
    markdown: Schema.String,
    attachment: Schema.NullOr(
      Schema.Struct({ id: Schema.String, url: Schema.String, title: Schema.String }),
    ),
    comment: Schema.NullOr(
      Schema.Struct({ id: Schema.String, url: Schema.String, createdAt: Schema.String }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Upload file")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearPrepareFileUploadTool = Tool.make("linear_prepare_file_upload", {
  description:
    "Request a pre-signed Linear file upload URL (fileUpload mutation) with required PUT headers and permanent assetUrl. Prefer linear_upload_file for direct uploads.",
  parameters: Schema.Struct({
    filename: TrimmedNonEmptyString,
    contentType: TrimmedNonEmptyString,
    size: Schema.Int.check(Schema.isGreaterThan(0)),
    makePublic: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    uploadUrl: Schema.String,
    assetUrl: Schema.String,
    filename: Schema.String,
    contentType: Schema.String,
    size: Schema.Number,
    headers: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Prepare file upload")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearDownloadFileTool = Tool.make("linear_download_file", {
  description:
    "Download an authenticated file or image from Linear's asset storage (https://uploads.linear.app/...) using Harpia's Linear connection and save it to a local temp file so it can be read or inspected. Returns filePath, filename, contentType, and size (and optionally base64).",
  parameters: Schema.Struct({
    url: TrimmedNonEmptyString.annotate({
      description:
        "Linear asset URL (https://uploads.linear.app/...) from an issue description, comment, or attachment.",
    }),
    filename: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Optional filename override for the saved file.",
      }),
    ),
    includeBase64: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "When true, also return base64-encoded bytes in the response (files up to 10 MB). Defaults to false; prefer reading the returned filePath.",
      }),
    ),
  }),
  success: Schema.Struct({
    filePath: Schema.String,
    url: Schema.String,
    filename: Schema.String,
    contentType: Schema.String,
    size: Schema.Number,
    base64: Schema.optional(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Download file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateAttachmentTool = Tool.make("linear_update_attachment", {
  description: "Update an existing Linear attachment's title, subtitle, or iconUrl.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
    subtitle: Schema.optional(Schema.NullOr(Schema.String)),
    iconUrl: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: Schema.Struct({
    id: Schema.String,
    url: Schema.String,
    title: Schema.String,
    subtitle: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update attachment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearSearchIssuesTool = Tool.make("linear_search_issues", {
  description:
    "Full-text search Linear issues across title, description, identifier, and optionally comments.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    teamKey: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
    includeComments: Schema.optional(Schema.Boolean),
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
  .annotate(Tool.Title, "Linear: Search issues")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetIssueHistoryTool = Tool.make("linear_get_issue_history", {
  description:
    "Read the activity and audit history of a Linear issue (state, assignee, label, and title changes).",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.annotate({ description: "Issue identifier (e.g. BID-123) or UUID." }),
  }),
  success: Schema.Struct({
    history: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        createdAt: Schema.String,
        actor: Schema.NullOr(Schema.String),
        fromState: Schema.NullOr(Schema.String),
        toState: Schema.NullOr(Schema.String),
        fromAssignee: Schema.NullOr(Schema.String),
        toAssignee: Schema.NullOr(Schema.String),
        addedLabels: Schema.Array(Schema.String),
        removedLabels: Schema.Array(Schema.String),
        fromTitle: Schema.NullOr(Schema.String),
        toTitle: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get issue history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUnarchiveIssueTool = Tool.make("linear_unarchive_issue", {
  description: "Restore an archived Linear issue by identifier or UUID.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Unarchive issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearBatchUpdateIssuesTool = Tool.make("linear_batch_update_issues", {
  description:
    "Batch-update multiple Linear issues at once (state, priority, assignee, labels, project, milestone, cycle, dueDate, estimate).",
  parameters: Schema.Struct({
    ids: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    teamKey: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Team key used to resolve stateName, assignee, or label names.",
      }),
    ),
    stateName: Schema.optional(TrimmedNonEmptyString),
    stateId: Schema.optional(TrimmedNonEmptyString),
    priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    estimate: Schema.optional(Schema.NullOr(Schema.Number)),
    dueDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    assignee: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    addedLabels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    removedLabels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    projectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    projectMilestoneId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    cycleId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: Schema.Struct({
    issues: Schema.Array(
      Schema.Struct({ id: Schema.String, identifier: Schema.String, url: Schema.String }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Batch update issues")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearSubscribeIssueTool = Tool.make("linear_subscribe_issue", {
  description: "Subscribe the authenticated viewer to notifications on a Linear issue.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Subscribe to issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUnsubscribeIssueTool = Tool.make("linear_unsubscribe_issue", {
  description: "Unsubscribe the authenticated viewer from notifications on a Linear issue.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Unsubscribe from issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListCommentsTool = Tool.make("linear_list_comments", {
  description:
    "List paginated comments on a Linear issue, including thread parentId, resolvedAt, and reactions.",
  parameters: Schema.Struct({
    issueId: TrimmedNonEmptyString.annotate({ description: "Issue identifier or UUID." }),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    comments: Schema.Array(LinearCommentSummary),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List comments")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearResolveCommentTool = Tool.make("linear_resolve_comment", {
  description: "Resolve a Linear comment thread by comment id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Resolve comment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUnresolveCommentTool = Tool.make("linear_unresolve_comment", {
  description: "Unresolve a previously resolved Linear comment thread by comment id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Unresolve comment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateLabelTool = Tool.make("linear_update_label", {
  description: "Update an existing Linear issue label's name, color, or description.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(TrimmedNonEmptyString),
    color: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: LinearLabelSummary,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update label")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteLabelTool = Tool.make("linear_delete_label", {
  description: "Delete a Linear issue label by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete label")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateWorkflowStateTool = Tool.make("linear_create_workflow_state", {
  description: "Create a new workflow state for a Linear team.",
  parameters: Schema.Struct({
    teamKey: Schema.optional(TrimmedNonEmptyString),
    teamId: Schema.optional(TrimmedNonEmptyString),
    name: TrimmedNonEmptyString,
    type: Schema.Literals(["triage", "backlog", "unstarted", "started", "completed", "canceled"]),
    color: TrimmedNonEmptyString.annotate({ description: "Hex color like #3b82f6." }),
    description: Schema.optional(Schema.String),
    position: Schema.optional(Schema.Number),
  }),
  success: LinearStateSummary,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create workflow state")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateWorkflowStateTool = Tool.make("linear_update_workflow_state", {
  description: "Update a Linear workflow state's name, color, description, or position.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(TrimmedNonEmptyString),
    color: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    position: Schema.optional(Schema.Number),
  }),
  success: LinearStateSummary,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update workflow state")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearArchiveWorkflowStateTool = Tool.make("linear_archive_workflow_state", {
  description: "Archive a Linear workflow state by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Archive workflow state")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearArchiveProjectTool = Tool.make("linear_archive_project", {
  description: "Archive a Linear project by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Archive project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUnarchiveProjectTool = Tool.make("linear_unarchive_project", {
  description: "Restore an archived Linear project by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Unarchive project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteProjectTool = Tool.make("linear_delete_project", {
  description: "Delete (trash) a Linear project by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListProjectMilestonesTool = Tool.make("linear_list_project_milestones", {
  description: "List Linear project milestones, optionally filtered by projectId.",
  parameters: Schema.Struct({
    projectId: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    milestones: Schema.Array(LinearProjectMilestoneOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List project milestones")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateProjectMilestoneTool = Tool.make("linear_create_project_milestone", {
  description: "Create a milestone inside a Linear project.",
  parameters: Schema.Struct({
    projectId: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
    description: Schema.optional(Schema.String),
    targetDate: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "ISO date YYYY-MM-DD." }),
    ),
    sortOrder: Schema.optional(Schema.Number),
  }),
  success: LinearProjectMilestoneOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create project milestone")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateProjectMilestoneTool = Tool.make("linear_update_project_milestone", {
  description: "Update an existing Linear project milestone.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    targetDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    sortOrder: Schema.optional(Schema.Number),
  }),
  success: LinearProjectMilestoneOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update project milestone")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteProjectMilestoneTool = Tool.make("linear_delete_project_milestone", {
  description: "Delete a Linear project milestone by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete project milestone")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListProjectUpdatesTool = Tool.make("linear_list_project_updates", {
  description: "List Linear project status updates, optionally filtered by projectId.",
  parameters: Schema.Struct({
    projectId: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    updates: Schema.Array(LinearProjectUpdateOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List project updates")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateProjectUpdateTool = Tool.make("linear_create_project_update", {
  description: "Post a status update (onTrack, atRisk, offTrack) on a Linear project.",
  parameters: Schema.Struct({
    projectId: TrimmedNonEmptyString,
    body: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
    health: Schema.optional(Schema.Literals(["onTrack", "atRisk", "offTrack"])),
  }),
  success: LinearProjectUpdateOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create project update")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateProjectUpdateTool = Tool.make("linear_update_project_update", {
  description: "Update an existing Linear project status update.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    body: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536))),
    health: Schema.optional(Schema.Literals(["onTrack", "atRisk", "offTrack"])),
  }),
  success: LinearProjectUpdateOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update project update")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearArchiveProjectUpdateTool = Tool.make("linear_archive_project_update", {
  description: "Archive a Linear project status update by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Archive project update")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetCycleTool = Tool.make("linear_get_cycle", {
  description: "Get a Linear cycle's details, dates, progress, and issues.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: Schema.Struct({
    ...LinearCycleOut.fields,
    description: Schema.NullOr(Schema.String),
    completedAt: Schema.NullOr(Schema.String),
    issues: Schema.Array(LinearIssueSummary),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get cycle")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateCycleTool = Tool.make("linear_update_cycle", {
  description: "Update a Linear cycle's name, description, or start/end dates.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    startsAt: Schema.optional(TrimmedNonEmptyString),
    endsAt: Schema.optional(TrimmedNonEmptyString),
  }),
  success: LinearCycleOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update cycle")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearArchiveCycleTool = Tool.make("linear_archive_cycle", {
  description: "Archive a Linear cycle by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Archive cycle")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListInitiativesTool = Tool.make("linear_list_initiatives", {
  description: "List Linear initiatives in the workspace.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    initiatives: Schema.Array(LinearInitiativeOut),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List initiatives")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGetInitiativeTool = Tool.make("linear_get_initiative", {
  description: "Get a Linear initiative's details, markdown content, and associated projects.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: Schema.Struct({
    ...LinearInitiativeOut.fields,
    content: Schema.NullOr(Schema.String),
    projects: Schema.Array(LinearProjectOut),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Get initiative")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearCreateInitiativeTool = Tool.make("linear_create_initiative", {
  description: "Create a new Linear initiative.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString,
    description: Schema.optional(Schema.String),
    content: Schema.optional(Schema.String),
    status: Schema.optional(
      Schema.Literals(["Active", "Canceled", "Completed", "Planned", "Proposed"]),
    ),
    targetDate: Schema.optional(TrimmedNonEmptyString),
    ownerId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: LinearInitiativeOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Create initiative")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const LinearUpdateInitiativeTool = Tool.make("linear_update_initiative", {
  description: "Update an existing Linear initiative.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    name: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    content: Schema.optional(Schema.NullOr(Schema.String)),
    status: Schema.optional(
      Schema.Literals(["Active", "Canceled", "Completed", "Planned", "Proposed"]),
    ),
    targetDate: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    ownerId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: LinearInitiativeOut,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update initiative")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearDeleteInitiativeTool = Tool.make("linear_delete_initiative", {
  description: "Delete a Linear initiative by id.",
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Delete initiative")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListCustomViewsTool = Tool.make("linear_list_custom_views", {
  description: "List saved Linear custom views in the workspace.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    views: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        description: Schema.NullOr(Schema.String),
        icon: Schema.NullOr(Schema.String),
        color: Schema.NullOr(Schema.String),
        modelName: Schema.String,
        filterData: Schema.Unknown,
        creator: LinearUserSummary,
      }),
    ),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List custom views")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearListNotificationsTool = Tool.make("linear_list_notifications", {
  description: "List inbox notifications for the authenticated Linear viewer.",
  parameters: Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
    includeArchived: Schema.optional(Schema.Boolean),
    unreadOnly: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    notifications: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        type: Schema.String,
        category: Schema.String,
        title: Schema.String,
        subtitle: Schema.String,
        url: Schema.String,
        readAt: Schema.NullOr(Schema.String),
        snoozedUntilAt: Schema.NullOr(Schema.String),
        createdAt: Schema.String,
        actor: Schema.NullOr(LinearUserSummary),
      }),
    ),
    nextCursor: Schema.NullOr(Schema.String),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: List notifications")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearMarkNotificationReadTool = Tool.make("linear_mark_notification_read", {
  description:
    "Mark a Linear inbox notification as read (or unread by passing read: false) or snooze it.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
    read: Schema.optional(Schema.Boolean),
    snoozedUntilAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  success: OkResult,
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Update notification")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinearGraphqlTool = Tool.make("linear_graphql", {
  description:
    "Execute any arbitrary Linear GraphQL query or mutation using Harpia's authenticated Linear connection. Use this for any Linear API capability not covered by a dedicated linear_* tool (webhooks, customers, templates, favorites, roadmaps, SLAs, custom views mutations, etc.).",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
    variables: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    operationName: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    data: Schema.Unknown,
    errors: Schema.Array(
      Schema.Struct({
        message: Schema.String,
        path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
        extensions: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  }),
  failure: LinearToolError,
  dependencies,
})
  .annotate(Tool.Title, "Linear: Execute GraphQL")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

export const LinearToolkit = Toolkit.make(
  LinearGetViewerTool,
  LinearListIssuesTool,
  LinearSearchIssuesTool,
  LinearGetIssueTool,
  LinearGetIssueHistoryTool,
  LinearCreateIssueTool,
  LinearUpdateIssueTool,
  LinearBatchUpdateIssuesTool,
  LinearArchiveIssueTool,
  LinearUnarchiveIssueTool,
  LinearDeleteIssueTool,
  LinearSubscribeIssueTool,
  LinearUnsubscribeIssueTool,
  LinearListCommentsTool,
  LinearCreateCommentTool,
  LinearUpdateCommentTool,
  LinearDeleteCommentTool,
  LinearResolveCommentTool,
  LinearUnresolveCommentTool,
  LinearAddReactionTool,
  LinearRemoveReactionTool,
  LinearCreateRelationTool,
  LinearDeleteRelationTool,
  LinearUploadFileTool,
  LinearPrepareFileUploadTool,
  LinearDownloadFileTool,
  LinearCreateAttachmentTool,
  LinearUpdateAttachmentTool,
  LinearDeleteAttachmentTool,
  LinearListTeamMetadataTool,
  LinearCreateLabelTool,
  LinearUpdateLabelTool,
  LinearDeleteLabelTool,
  LinearCreateWorkflowStateTool,
  LinearUpdateWorkflowStateTool,
  LinearArchiveWorkflowStateTool,
  LinearListProjectsTool,
  LinearGetProjectTool,
  LinearCreateProjectTool,
  LinearUpdateProjectTool,
  LinearArchiveProjectTool,
  LinearUnarchiveProjectTool,
  LinearDeleteProjectTool,
  LinearListProjectMilestonesTool,
  LinearCreateProjectMilestoneTool,
  LinearUpdateProjectMilestoneTool,
  LinearDeleteProjectMilestoneTool,
  LinearListProjectUpdatesTool,
  LinearCreateProjectUpdateTool,
  LinearUpdateProjectUpdateTool,
  LinearArchiveProjectUpdateTool,
  LinearListCyclesTool,
  LinearGetCycleTool,
  LinearUpdateCycleTool,
  LinearArchiveCycleTool,
  LinearListInitiativesTool,
  LinearGetInitiativeTool,
  LinearCreateInitiativeTool,
  LinearUpdateInitiativeTool,
  LinearDeleteInitiativeTool,
  LinearListUsersTool,
  LinearListDocumentsTool,
  LinearGetDocumentTool,
  LinearCreateDocumentTool,
  LinearUpdateDocumentTool,
  LinearDeleteDocumentTool,
  LinearUnarchiveDocumentTool,
  LinearListCustomViewsTool,
  LinearListNotificationsTool,
  LinearMarkNotificationReadTool,
  LinearGraphqlTool,
);
