import {
  type IssueTrackerAccountId,
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
} from "@harpia/contracts";
import * as LinearApi from "@harpia/issue-tracker-linear/server/LinearApi";
import type { IssueTrackerError } from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import { issueTrackerSecretName } from "../../../issue/IssueTrackerHostLive.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LinearToolkit } from "./tools.ts";

const LINEAR_TRACKER = IssueTrackerKind.make("linear");
const LINEAR_HOST = "linear.app";
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_DOWNLOAD_BASE64_BYTES = 10 * 1024 * 1024;

function sanitizeDownloadFilenameOverride(raw: string): string {
  const base = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "linear-file";
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
};

function inferContentType(pathService: Path.Path, filename: string): string {
  const ext = pathService.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function mapReaction(reaction: LinearApi.LinearReaction) {
  return {
    id: reaction.id,
    emoji: reaction.emoji,
    user: reaction.user === null ? null : mapUser(reaction.user),
  };
}

function mapCycleSummary(cycle: LinearApi.LinearCycleSummary) {
  return {
    id: cycle.id,
    number: cycle.number,
    name: cycle.name ?? null,
    startsAt: cycle.startsAt,
    endsAt: cycle.endsAt,
    progress: cycle.progress,
    team: { id: cycle.team.id, key: cycle.team.key, name: cycle.team.name },
  };
}

function mapMilestone(milestone: LinearApi.LinearProjectMilestoneSummary) {
  return {
    id: milestone.id,
    name: milestone.name,
    description: milestone.description ?? null,
    status: String(milestone.status),
    progress: milestone.progress,
    sortOrder: milestone.sortOrder,
    targetDate: milestone.targetDate ?? null,
    project: { id: milestone.project.id, name: milestone.project.name },
  };
}

function mapProjectUpdate(update: LinearApi.LinearProjectUpdateSummary) {
  return {
    id: update.id,
    body: update.body,
    health: String(update.health),
    url: update.url,
    createdAt: update.createdAt,
    updatedAt: update.updatedAt,
    user: mapUser(update.user),
    project: { id: update.project.id, name: update.project.name },
  };
}

function mapInitiative(initiative: LinearApi.LinearInitiativeSummary) {
  return {
    id: initiative.id,
    name: initiative.name,
    description: initiative.description ?? null,
    status: String(initiative.status),
    targetDate: initiative.targetDate ?? null,
    url: initiative.url,
    owner: initiative.owner === null ? null : mapUser(initiative.owner),
  };
}

function mapLinearError(operation: string) {
  return (error: IssueTrackerError): IssueUnavailableError | IssueOperationError => {
    if (error.reason === "unauthenticated") {
      return new IssueUnavailableError({
        reason: "unauthenticated",
        tracker: LINEAR_TRACKER,
        cause: error,
      });
    }
    return new IssueOperationError({
      operation,
      detail: error.detail || "Linear request failed.",
      ...(error.reason === "not-found" || error.reason === "rate-limited"
        ? { reason: error.reason }
        : {}),
      ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      cause: error,
    });
  };
}

function mapUser(user: LinearApi.LinearUser) {
  return {
    id: user.id,
    name: user.name ?? null,
    displayName: user.displayName ?? null,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null,
  };
}

function mapState(state: LinearApi.LinearWorkflowState) {
  return {
    id: state.id,
    name: state.name,
    type: state.type,
    color: state.color,
    position: state.position,
  };
}

function mapIssueSummary(
  issue: Pick<
    LinearApi.LinearIssue,
    | "id"
    | "identifier"
    | "title"
    | "url"
    | "priority"
    | "dueDate"
    | "estimate"
    | "state"
    | "team"
    | "assignee"
    | "labels"
    | "createdAt"
    | "updatedAt"
    | "completedAt"
    | "canceledAt"
  >,
) {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    priority: issue.priority,
    dueDate: issue.dueDate ?? null,
    estimate: issue.estimate ?? null,
    state: mapState(issue.state),
    teamKey: issue.team.key,
    assignee: issue.assignee === null ? null : mapUser(issue.assignee),
    labels: issue.labels.nodes.map((label) => ({
      id: label.id,
      name: label.name,
      color: label.color,
    })),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    completedAt: issue.completedAt ?? null,
    canceledAt: issue.canceledAt ?? null,
  };
}

function mapProject(project: LinearApi.LinearProjectSummary) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    state: project.state,
    progress: project.progress,
    startDate: project.startDate ?? null,
    targetDate: project.targetDate ?? null,
    url: project.url,
    lead: project.lead === null ? null : mapUser(project.lead),
    teams: project.teams.nodes.map((team) => ({ id: team.id, key: team.key, name: team.name })),
  };
}

function mapDocument(doc: LinearApi.LinearDocumentSummary) {
  return {
    id: doc.id,
    title: doc.title,
    slugId: doc.slugId,
    url: doc.url,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    creator: doc.creator === null ? null : mapUser(doc.creator),
    project: doc.project === null ? null : { id: doc.project.id, name: doc.project.name },
  };
}

const make = Effect.gen(function* () {
  const linear = yield* LinearApi.LinearApi;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const bindings = yield* Effect.serviceOption(IssueTrackerBindings.IssueTrackerBindingsRepository);
  const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);

  const resolveLinearAccount = Effect.fn("LinearToolkit.resolveLinearAccount")(function* (
    scope: McpInvocationContext.McpInvocationScope,
  ): Effect.fn.Return<IssueTrackerAccountId | null> {
    if (scope.thread !== undefined && Option.isSome(bindings)) {
      const shell = yield* orchestrator
        .getThreadShell(scope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null) {
        const projectBindings = yield* bindings.value
          .list(shell.projectId)
          .pipe(Effect.orElseSucceed(() => new Map()));
        const projectBinding = projectBindings.get(shell.projectId);
        if (projectBinding?.tracker === LINEAR_TRACKER) {
          return projectBinding.accountId ?? null;
        }
      }
    }
    if (Option.isSome(secrets)) {
      const primary = yield* secrets.value.get(issueTrackerSecretName(LINEAR_TRACKER, null)).pipe(
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      );
      if (primary) return null;
      if (Option.isSome(bindings)) {
        const accounts = yield* bindings.value.listAccounts.pipe(Effect.orElseSucceed(() => []));
        for (const account of accounts) {
          if (account.tracker !== LINEAR_TRACKER) continue;
          const found = yield* secrets.value
            .get(issueTrackerSecretName(LINEAR_TRACKER, account.accountId))
            .pipe(
              Effect.map(Option.isSome),
              Effect.orElseSucceed(() => false),
            );
          if (found) return account.accountId;
        }
      }
    }
    return null;
  });

  const runLinear = Effect.fn("LinearToolkit.runLinear")(function* <A, E, R>(
    body: (scope: McpInvocationContext.McpInvocationScope) => Effect.Effect<A, E, R>,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const accountId = yield* resolveLinearAccount(scope);
    return yield* Effect.provideService(
      body(scope),
      IssueTrackerHost.IssueTrackerAccount,
      accountId,
    );
  });

  const resolveIssueId = Effect.fn("LinearToolkit.resolveIssueId")(function* (
    operation: string,
    idOrIdentifier: string,
  ) {
    const trimmed = idOrIdentifier.trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
      return trimmed;
    }
    const found = yield* linear
      .getIssue(trimmed.toUpperCase(), 1)
      .pipe(Effect.mapError(mapLinearError(operation)));
    if (found === null) {
      return yield* new IssueOperationError({
        operation,
        reason: "not-found",
        detail: `Linear issue "${trimmed}" was not found.`,
      });
    }
    return found.id;
  });

  const resolveTeamScope = Effect.fn("LinearToolkit.resolveTeamScope")(function* (
    operation: string,
    teamKey: string,
  ) {
    const scope = yield* linear
      .getTeam(teamKey.trim().toUpperCase())
      .pipe(Effect.mapError(mapLinearError(operation)));
    if (scope === null) {
      return yield* new IssueOperationError({
        operation,
        reason: "not-found",
        detail: `No Linear team has key "${teamKey}".`,
      });
    }
    return scope;
  });

  const resolveAssigneeInScope = (
    operation: string,
    scope: LinearApi.LinearTeamScope,
    assignee: string,
    viewerId: string | null,
  ): Effect.Effect<string, IssueOperationError> => {
    const trimmed = assignee.trim();
    if (trimmed.toLowerCase() === "me") {
      return viewerId !== null
        ? Effect.succeed(viewerId)
        : Effect.fail(new IssueOperationError({ operation, detail: "Could not resolve viewer." }));
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
      return Effect.succeed(trimmed);
    }
    const lower = trimmed.toLowerCase();
    const match = scope.team.members.nodes.find(
      (user) =>
        user.displayName?.toLowerCase() === lower ||
        user.name?.toLowerCase() === lower ||
        user.email?.toLowerCase() === lower,
    );
    return match !== undefined
      ? Effect.succeed(match.id)
      : Effect.fail(
          new IssueOperationError({
            operation,
            detail: `No Linear team member matched "${trimmed}".`,
          }),
        );
  };

  const resolveLabelsInScope = (
    operation: string,
    scope: LinearApi.LinearTeamScope,
    labels: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<string>, IssueOperationError> => {
    const all = [...scope.team.labels.nodes, ...scope.workspaceLabels];
    return Effect.forEach(labels, (labelName) => {
      const trimmed = labelName.trim();
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
        return Effect.succeed(trimmed);
      }
      const match = all.find((label) => label.name.toLowerCase() === trimmed.toLowerCase());
      return match !== undefined
        ? Effect.succeed(match.id)
        : Effect.fail(
            new IssueOperationError({
              operation,
              detail: `No Linear label named "${trimmed}" found for team ${scope.team.key}.`,
            }),
          );
    });
  };

  const resolveStateIdInScope = (
    operation: string,
    scope: LinearApi.LinearTeamScope,
    stateName: string,
  ): Effect.Effect<string, IssueOperationError> => {
    const lower = stateName.trim().toLowerCase();
    const match =
      scope.team.states.nodes.find((state) => state.name.toLowerCase() === lower) ??
      scope.team.states.nodes.find((state) => state.type.toLowerCase() === lower);
    return match !== undefined
      ? Effect.succeed(match.id)
      : Effect.fail(
          new IssueOperationError({
            operation,
            detail: `Team ${scope.team.key} has no workflow state "${stateName}".`,
          }),
        );
  };

  return {
    linear_get_viewer: McpToolAccess.reads(() =>
      runLinear(() =>
        Effect.gen(function* () {
          const data = yield* linear.viewer().pipe(Effect.mapError(mapLinearError("viewer")));
          return {
            viewer: mapUser(data.viewer),
            workspace: data.workspace,
            teams: data.teams.map((team) => ({ id: team.id, key: team.key, name: team.name })),
          };
        }),
      ),
    ),

    linear_list_issues: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const filter: Record<string, unknown> = {};
          if (input.teamKey !== undefined) {
            filter["team"] = { key: { eq: input.teamKey.trim().toUpperCase() } };
          }
          if (input.stateName !== undefined) {
            filter["state"] = { name: { eqIgnoreCase: input.stateName.trim() } };
          } else if (input.stateType !== undefined) {
            filter["state"] = { type: { eq: input.stateType } };
          }
          if (input.assignee !== undefined) {
            const wanted = input.assignee.trim();
            if (wanted.toLowerCase() === "me") {
              const me = yield* linear.viewer();
              filter["assignee"] = { id: { eq: me.viewer.id } };
            } else {
              filter["assignee"] = {
                or: [
                  { displayName: { eqIgnoreCase: wanted } },
                  { email: { eqIgnoreCase: wanted } },
                  { name: { eqIgnoreCase: wanted } },
                ],
              };
            }
          }
          if (input.label !== undefined) {
            filter["labels"] = { some: { name: { eqIgnoreCase: input.label.trim() } } };
          }
          if (input.priority !== undefined) {
            filter["priority"] = { eq: input.priority };
          }
          if (input.projectId !== undefined) {
            filter["project"] = { id: { eq: input.projectId } };
          }
          if (input.projectMilestoneId !== undefined) {
            filter["projectMilestone"] = { id: { eq: input.projectMilestoneId } };
          }
          if (input.cycleId !== undefined) {
            filter["cycle"] = { id: { eq: input.cycleId } };
          }
          if (input.parentId !== undefined) {
            const parentUuid = yield* resolveIssueId("listIssues", input.parentId);
            filter["parent"] = { id: { eq: parentUuid } };
          }
          if (input.query !== undefined) {
            const text = input.query.trim();
            filter["or"] = [
              { title: { containsIgnoreCase: text } },
              { description: { containsIgnoreCase: text } },
            ];
          }
          const page = yield* linear.listIssues({
            filter: filter as LinearApi.IssueFilter,
            first: input.limit ?? 50,
            after: input.cursor,
            orderBy: input.orderBy ?? "updatedAt",
            ...(input.includeArchived === undefined
              ? {}
              : { includeArchived: input.includeArchived }),
          });
          return {
            issues: page.nodes.map(mapIssueSummary),
            nextCursor: page.nextCursor,
          };
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "IssueOperationError" || error._tag === "IssueUnavailableError"
              ? error
              : mapLinearError("listIssues")(error),
          ),
        ),
      ),
    ),

    linear_search_issues: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const teamId =
            input.teamKey !== undefined
              ? (yield* resolveTeamScope("searchIssues", input.teamKey)).team.id
              : undefined;
          const page = yield* linear
            .searchIssues({
              term: input.query,
              first: input.limit ?? 50,
              after: input.cursor,
              teamId,
              includeArchived: input.includeArchived,
              includeComments: input.includeComments,
            })
            .pipe(Effect.mapError(mapLinearError("searchIssues")));
          return {
            issues: page.nodes.map(mapIssueSummary),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_get_issue: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issue = yield* linear
            .getIssueRich(input.id.trim(), input.commentsLimit ?? 50)
            .pipe(Effect.mapError(mapLinearError("getIssue")));
          if (issue === null) {
            return yield* new IssueOperationError({
              operation: "getIssue",
              reason: "not-found",
              detail: `Linear issue "${input.id}" was not found.`,
            });
          }
          return {
            ...mapIssueSummary(issue),
            description: issue.description ?? null,
            branchName: issue.branchName,
            project:
              issue.project === null
                ? null
                : {
                    id: issue.project.id,
                    name: issue.project.name,
                    state: issue.project.state,
                    url: issue.project.url,
                  },
            projectMilestone:
              issue.projectMilestone === null
                ? null
                : {
                    id: issue.projectMilestone.id,
                    name: issue.projectMilestone.name,
                    targetDate: issue.projectMilestone.targetDate ?? null,
                    status: String(issue.projectMilestone.status),
                  },
            cycle:
              issue.cycle === null
                ? null
                : {
                    id: issue.cycle.id,
                    number: issue.cycle.number,
                    name: issue.cycle.name ?? null,
                    startsAt: issue.cycle.startsAt,
                    endsAt: issue.cycle.endsAt,
                  },
            parent:
              issue.parent === null
                ? null
                : {
                    id: issue.parent.id,
                    identifier: issue.parent.identifier,
                    title: issue.parent.title,
                    state: mapState(issue.parent.state),
                  },
            children: issue.children.nodes.map((child) => ({
              id: child.id,
              identifier: child.identifier,
              title: child.title,
              priority: child.priority,
              url: child.url,
              state: mapState(child.state),
              assignee: child.assignee === null ? null : mapUser(child.assignee),
            })),
            relations: issue.relations.nodes.map((rel) => ({
              id: rel.id,
              type: String(rel.type),
              relatedIssue: {
                id: rel.relatedIssue.id,
                identifier: rel.relatedIssue.identifier,
                title: rel.relatedIssue.title,
                url: rel.relatedIssue.url,
              },
            })),
            inverseRelations: issue.inverseRelations.nodes.map((rel) => ({
              id: rel.id,
              type: String(rel.type),
              issue: {
                id: rel.issue.id,
                identifier: rel.issue.identifier,
                title: rel.issue.title,
                url: rel.issue.url,
              },
            })),
            reactions: issue.reactions.map(mapReaction),
            teamStates: issue.team.states.nodes.map(mapState),
            attachments: issue.attachments.nodes.map((att) => ({
              id: att.id,
              url: att.url,
              title: att.title,
              subtitle: att.subtitle ?? null,
              sourceType: att.sourceType ?? null,
            })),
            comments: issue.comments.nodes.map((comment) => ({
              id: comment.id,
              body: comment.body,
              url: comment.url,
              createdAt: comment.createdAt,
              author:
                comment.user?.displayName ?? comment.user?.name ?? comment.botActor?.name ?? null,
              parentId: comment.parent?.id ?? null,
              resolvedAt: comment.resolvedAt ?? null,
              reactions: comment.reactions.map(mapReaction),
            })),
          };
        }),
      ),
    ),

    linear_get_issue_history: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issue = yield* linear
            .getIssue(input.id.trim(), 1)
            .pipe(Effect.mapError(mapLinearError("getIssueHistory")));
          if (issue === null) {
            return yield* new IssueOperationError({
              operation: "getIssueHistory",
              reason: "not-found",
              detail: `Linear issue "${input.id}" was not found.`,
            });
          }
          return {
            history: issue.history.nodes.map((entry) => ({
              id: entry.id,
              createdAt: entry.createdAt,
              actor: entry.actor?.displayName ?? entry.actor?.name ?? entry.botActor?.name ?? null,
              fromState: entry.fromState?.name ?? null,
              toState: entry.toState?.name ?? null,
              fromAssignee: entry.fromAssignee?.displayName ?? entry.fromAssignee?.name ?? null,
              toAssignee: entry.toAssignee?.displayName ?? entry.toAssignee?.name ?? null,
              addedLabels: (entry.addedLabels ?? []).map((label) => label.name),
              removedLabels: (entry.removedLabels ?? []).map((label) => label.name),
              fromTitle: entry.fromTitle ?? null,
              toTitle: entry.toTitle ?? null,
            })),
          };
        }),
      ),
    ),

    linear_create_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear((mcpScope) =>
        Effect.gen(function* () {
          let teamId = input.teamId;
          let teamScope: LinearApi.LinearTeamScope | null = null;
          if (input.teamKey !== undefined) {
            teamScope = yield* resolveTeamScope("createIssue", input.teamKey);
            teamId = teamScope.team.id;
          }
          if (teamId === undefined) {
            const me = yield* linear.viewer().pipe(Effect.mapError(mapLinearError("createIssue")));
            const firstTeam = me.teams[0];
            if (firstTeam === undefined) {
              return yield* new IssueOperationError({
                operation: "createIssue",
                detail: "No Linear teams found for this API key.",
              });
            }
            teamId = firstTeam.id;
            teamScope = yield* resolveTeamScope("createIssue", firstTeam.key);
          }
          const needsScope =
            (input.stateName !== undefined && input.stateId === undefined) ||
            input.assignee !== undefined ||
            (input.labels !== undefined && input.labels.length > 0);
          if (needsScope && teamScope === null) {
            const me = yield* linear.viewer().pipe(Effect.mapError(mapLinearError("createIssue")));
            const matchedTeam = me.teams.find((team) => team.id === teamId);
            if (matchedTeam !== undefined) {
              teamScope = yield* resolveTeamScope("createIssue", matchedTeam.key);
            }
          }
          const stateId =
            input.stateId ??
            (input.stateName !== undefined && teamScope !== null
              ? yield* resolveStateIdInScope("createIssue", teamScope, input.stateName)
              : undefined);
          const viewerId =
            input.assignee?.trim().toLowerCase() === "me"
              ? (yield* linear.viewer().pipe(Effect.mapError(mapLinearError("createIssue")))).viewer
                  .id
              : null;
          const assigneeId =
            input.assignee !== undefined && teamScope !== null
              ? yield* resolveAssigneeInScope("createIssue", teamScope, input.assignee, viewerId)
              : input.assignee;
          const labelIds =
            input.labels !== undefined && teamScope !== null
              ? [...(yield* resolveLabelsInScope("createIssue", teamScope, input.labels))]
              : undefined;
          const parentId =
            input.parentId !== undefined
              ? yield* resolveIssueId("createIssue", input.parentId)
              : undefined;

          const created = yield* linear
            .createIssue({
              teamId,
              title: input.title,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(stateId === undefined ? {} : { stateId }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.estimate === undefined ? {} : { estimate: input.estimate }),
              ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
              ...(assigneeId === undefined ? {} : { assigneeId }),
              ...(labelIds === undefined ? {} : { labelIds }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(input.projectMilestoneId === undefined
                ? {}
                : { projectMilestoneId: input.projectMilestoneId }),
              ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
              ...(parentId === undefined ? {} : { parentId }),
              ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
              ...(input.subscriberIds === undefined
                ? {}
                : { subscriberIds: [...input.subscriberIds] }),
              ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
            })
            .pipe(Effect.mapError(mapLinearError("createIssue")));

          let linkedToThread = false;
          const targetThreadId = mcpScope.thread?.threadId;
          if (input.linkToThread === true && targetThreadId !== undefined) {
            const shell = yield* orchestrator
              .getThreadShell(targetThreadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell !== null && shell.deletedAt === null) {
              const scopeKey = teamScope?.team.key ?? created.identifier.split("-")[0] ?? "LINEAR";
              linkedToThread = yield* threadIssues
                .link({
                  threadId: shell.id,
                  ref: {
                    projectId: shell.projectId,
                    tracker: LINEAR_TRACKER,
                    host: LINEAR_HOST,
                    scope: scopeKey,
                    key: created.identifier,
                  },
                  url: created.url,
                  displayKey: created.identifier,
                  title: input.title,
                  source: "agent",
                })
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
            }
          }
          return {
            identifier: created.identifier,
            url: created.url,
            linkedToThread,
          };
        }),
      ),
    ),

    linear_update_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const existing = yield* linear
            .getIssue(input.id.trim(), 1)
            .pipe(Effect.mapError(mapLinearError("updateIssue")));
          if (existing === null) {
            return yield* new IssueOperationError({
              operation: "updateIssue",
              reason: "not-found",
              detail: `Linear issue "${input.id}" was not found.`,
            });
          }
          const targetTeamKey = input.teamKey ?? existing.team.key;
          const needsScope =
            input.teamKey !== undefined ||
            (input.stateName !== undefined && input.stateId === undefined) ||
            (input.assignee !== undefined && input.assignee !== null) ||
            input.labels !== undefined ||
            input.addedLabels !== undefined ||
            input.removedLabels !== undefined;
          const teamScope = needsScope
            ? yield* resolveTeamScope("updateIssue", targetTeamKey)
            : null;
          const teamId =
            input.teamId ?? (input.teamKey !== undefined ? teamScope?.team.id : undefined);
          const stateId =
            input.stateId ??
            (input.stateName !== undefined && teamScope !== null
              ? yield* resolveStateIdInScope("updateIssue", teamScope, input.stateName)
              : undefined);
          const viewerId =
            typeof input.assignee === "string" && input.assignee.trim().toLowerCase() === "me"
              ? (yield* linear.viewer().pipe(Effect.mapError(mapLinearError("updateIssue")))).viewer
                  .id
              : null;
          const assigneeId =
            input.assignee === undefined
              ? undefined
              : input.assignee === null
                ? null
                : teamScope !== null
                  ? yield* resolveAssigneeInScope(
                      "updateIssue",
                      teamScope,
                      input.assignee,
                      viewerId,
                    )
                  : input.assignee;
          const labelIds =
            input.labels !== undefined && teamScope !== null
              ? [...(yield* resolveLabelsInScope("updateIssue", teamScope, input.labels))]
              : undefined;
          const addedLabelIds =
            input.addedLabels !== undefined && teamScope !== null
              ? [...(yield* resolveLabelsInScope("updateIssue", teamScope, input.addedLabels))]
              : undefined;
          const removedLabelIds =
            input.removedLabels !== undefined && teamScope !== null
              ? [...(yield* resolveLabelsInScope("updateIssue", teamScope, input.removedLabels))]
              : undefined;
          const parentId =
            input.parentId === undefined
              ? undefined
              : input.parentId === null
                ? null
                : yield* resolveIssueId("updateIssue", input.parentId);

          yield* linear
            .updateIssue(existing.id, {
              ...(teamId === undefined ? {} : { teamId }),
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(stateId === undefined ? {} : { stateId }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.estimate === undefined ? {} : { estimate: input.estimate }),
              ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
              ...(assigneeId === undefined ? {} : { assigneeId }),
              ...(labelIds === undefined ? {} : { labelIds }),
              ...(addedLabelIds === undefined ? {} : { addedLabelIds }),
              ...(removedLabelIds === undefined ? {} : { removedLabelIds }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(input.projectMilestoneId === undefined
                ? {}
                : { projectMilestoneId: input.projectMilestoneId }),
              ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
              ...(parentId === undefined ? {} : { parentId }),
              ...(input.snoozedUntilAt === undefined
                ? {}
                : { snoozedUntilAt: input.snoozedUntilAt }),
              ...(input.subscriberIds === undefined
                ? {}
                : { subscriberIds: [...input.subscriberIds] }),
            })
            .pipe(Effect.mapError(mapLinearError("updateIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_batch_update_issues: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const resolvedIds = yield* Effect.forEach(input.ids, (id) =>
            resolveIssueId("batchUpdateIssues", id),
          );
          const needsScope =
            (input.stateName !== undefined && input.stateId === undefined) ||
            (input.assignee !== undefined && input.assignee !== null) ||
            input.labels !== undefined ||
            input.addedLabels !== undefined ||
            input.removedLabels !== undefined;
          let teamScope: LinearApi.LinearTeamScope | null = null;
          if (needsScope) {
            let teamKey = input.teamKey;
            if (teamKey === undefined) {
              const firstIssue = yield* linear
                .getIssue(resolvedIds[0]!, 1)
                .pipe(Effect.mapError(mapLinearError("batchUpdateIssues")));
              teamKey = firstIssue?.team.key;
            }
            if (teamKey !== undefined) {
              teamScope = yield* resolveTeamScope("batchUpdateIssues", teamKey);
            }
          }
          const stateId =
            input.stateId ??
            (input.stateName !== undefined && teamScope !== null
              ? yield* resolveStateIdInScope("batchUpdateIssues", teamScope, input.stateName)
              : undefined);
          const viewerId =
            typeof input.assignee === "string" && input.assignee.trim().toLowerCase() === "me"
              ? (yield* linear.viewer().pipe(Effect.mapError(mapLinearError("batchUpdateIssues"))))
                  .viewer.id
              : null;
          const assigneeId =
            input.assignee === undefined
              ? undefined
              : input.assignee === null
                ? null
                : teamScope !== null
                  ? yield* resolveAssigneeInScope(
                      "batchUpdateIssues",
                      teamScope,
                      input.assignee,
                      viewerId,
                    )
                  : input.assignee;
          const labelIds =
            input.labels !== undefined && teamScope !== null
              ? [...(yield* resolveLabelsInScope("batchUpdateIssues", teamScope, input.labels))]
              : undefined;
          const addedLabelIds =
            input.addedLabels !== undefined && teamScope !== null
              ? [
                  ...(yield* resolveLabelsInScope(
                    "batchUpdateIssues",
                    teamScope,
                    input.addedLabels,
                  )),
                ]
              : undefined;
          const removedLabelIds =
            input.removedLabels !== undefined && teamScope !== null
              ? [
                  ...(yield* resolveLabelsInScope(
                    "batchUpdateIssues",
                    teamScope,
                    input.removedLabels,
                  )),
                ]
              : undefined;
          const updated = yield* linear
            .batchUpdateIssues(resolvedIds, {
              ...(stateId === undefined ? {} : { stateId }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.estimate === undefined ? {} : { estimate: input.estimate }),
              ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
              ...(assigneeId === undefined ? {} : { assigneeId }),
              ...(labelIds === undefined ? {} : { labelIds }),
              ...(addedLabelIds === undefined ? {} : { addedLabelIds }),
              ...(removedLabelIds === undefined ? {} : { removedLabelIds }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(input.projectMilestoneId === undefined
                ? {}
                : { projectMilestoneId: input.projectMilestoneId }),
              ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
            })
            .pipe(Effect.mapError(mapLinearError("batchUpdateIssues")));
          return { issues: [...updated] };
        }),
      ),
    ),

    linear_archive_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("archiveIssue", input.id);
          yield* linear.archiveIssue(id).pipe(Effect.mapError(mapLinearError("archiveIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_unarchive_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("unarchiveIssue", input.id);
          yield* linear.unarchiveIssue(id).pipe(Effect.mapError(mapLinearError("unarchiveIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_delete_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("deleteIssue", input.id);
          yield* linear.deleteIssue(id).pipe(Effect.mapError(mapLinearError("deleteIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_subscribe_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("subscribeIssue", input.id);
          yield* linear.subscribeIssue(id).pipe(Effect.mapError(mapLinearError("subscribeIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_unsubscribe_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("unsubscribeIssue", input.id);
          yield* linear
            .unsubscribeIssue(id)
            .pipe(Effect.mapError(mapLinearError("unsubscribeIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_list_comments: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listCommentsRich({
              identifier: input.issueId.trim(),
              first: input.limit ?? 50,
              after: input.cursor,
            })
            .pipe(Effect.mapError(mapLinearError("listComments")));
          return {
            comments: page.nodes.map((comment) => ({
              id: comment.id,
              body: comment.body,
              url: comment.url,
              createdAt: comment.createdAt,
              author:
                comment.user?.displayName ?? comment.user?.name ?? comment.botActor?.name ?? null,
              parentId: comment.parent?.id ?? null,
              resolvedAt: comment.resolvedAt ?? null,
              reactions: comment.reactions.map(mapReaction),
            })),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_create_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId = yield* resolveIssueId("createComment", input.issueId);
          const created = yield* linear
            .createCommentRich({
              issueId,
              body: input.body,
              ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
            })
            .pipe(Effect.mapError(mapLinearError("createComment")));
          return {
            success: true,
            id: created.id,
            url: created.url,
            body: created.body,
            createdAt: created.createdAt,
          };
        }),
      ),
    ),

    linear_update_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .updateComment(input.id, { body: input.body })
            .pipe(Effect.mapError(mapLinearError("updateComment")));
          return { success: true };
        }),
      ),
    ),

    linear_delete_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteComment(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteComment")));
          return { success: true };
        }),
      ),
    ),

    linear_resolve_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .resolveComment(input.id)
            .pipe(Effect.mapError(mapLinearError("resolveComment")));
          return { success: true };
        }),
      ),
    ),

    linear_unresolve_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .unresolveComment(input.id)
            .pipe(Effect.mapError(mapLinearError("unresolveComment")));
          return { success: true };
        }),
      ),
    ),

    linear_add_reaction: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId =
            input.issueId !== undefined
              ? yield* resolveIssueId("addReaction", input.issueId)
              : undefined;
          yield* linear
            .createReaction({
              ...(issueId === undefined ? {} : { issueId }),
              ...(input.commentId === undefined ? {} : { commentId: input.commentId }),
              emoji: input.emoji,
            })
            .pipe(Effect.mapError(mapLinearError("addReaction")));
          return { success: true };
        }),
      ),
    ),

    linear_remove_reaction: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteReaction(input.id)
            .pipe(Effect.mapError(mapLinearError("removeReaction")));
          return { success: true };
        }),
      ),
    ),

    linear_create_relation: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId = yield* resolveIssueId("createRelation", input.issueId);
          const relatedIssueId = yield* resolveIssueId("createRelation", input.relatedIssueId);
          return yield* linear
            .createIssueRelation({
              issueId,
              relatedIssueId,
              type: input.type as LinearApi.IssueRelationCreateInput["type"],
            })
            .pipe(Effect.mapError(mapLinearError("createRelation")));
        }),
      ),
    ),

    linear_delete_relation: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteIssueRelation(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteRelation")));
          return { success: true };
        }),
      ),
    ),

    linear_upload_file: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const hasPath = input.filePath !== undefined;
          const hasBase64 = input.base64 !== undefined;
          if (hasPath === hasBase64) {
            return yield* new IssueOperationError({
              operation: "uploadFile",
              detail: "Provide exactly one of filePath or base64.",
            });
          }
          let bytes: Uint8Array;
          let filename: string;
          if (input.filePath !== undefined) {
            bytes = yield* fileSystem.readFile(input.filePath).pipe(
              Effect.mapError(
                (cause) =>
                  new IssueOperationError({
                    operation: "uploadFile",
                    detail: `Could not read local file "${input.filePath}": ${cause.message}`,
                    cause,
                  }),
              ),
            );
            filename = input.filename ?? pathService.basename(input.filePath);
          } else {
            if (input.filename === undefined) {
              return yield* new IssueOperationError({
                operation: "uploadFile",
                detail: "filename is required when uploading via base64.",
              });
            }
            const raw = input.base64!.replace(/^data:[^;]+;base64,/, "");
            const buffer = Buffer.from(raw, "base64");
            bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            filename = input.filename;
          }
          if (bytes.byteLength === 0) {
            return yield* new IssueOperationError({
              operation: "uploadFile",
              detail: "Cannot upload an empty file (0 bytes).",
            });
          }
          if (bytes.byteLength > MAX_UPLOAD_BYTES) {
            return yield* new IssueOperationError({
              operation: "uploadFile",
              detail: `File size (${bytes.byteLength} bytes) exceeds Linear's 50 MB upload limit.`,
            });
          }
          const contentType = input.contentType ?? inferContentType(pathService, filename);
          const uploaded = yield* linear
            .uploadFile({
              filename,
              contentType,
              bytes,
              makePublic: input.makePublic,
            })
            .pipe(Effect.mapError(mapLinearError("uploadFile")));

          const markdown = contentType.startsWith("image/")
            ? `![${uploaded.filename}](${uploaded.assetUrl})`
            : `[${uploaded.filename}](${uploaded.assetUrl})`;

          let attachment: { id: string; url: string; title: string } | null = null;
          let comment: { id: string; url: string; createdAt: string } | null = null;

          if (
            input.issueId !== undefined &&
            (input.attachToIssue === true || input.commentOnIssue === true)
          ) {
            const issueId = yield* resolveIssueId("uploadFile", input.issueId);
            if (input.attachToIssue === true) {
              attachment = yield* linear
                .createAttachment({
                  issueId,
                  url: uploaded.assetUrl,
                  title: input.attachmentTitle ?? uploaded.filename,
                  ...(input.attachmentSubtitle === undefined
                    ? {}
                    : { subtitle: input.attachmentSubtitle }),
                })
                .pipe(Effect.mapError(mapLinearError("uploadFile")));
            }
            if (input.commentOnIssue === true) {
              const body =
                input.commentPrefix !== undefined && input.commentPrefix.trim().length > 0
                  ? `${input.commentPrefix}\n\n${markdown}`
                  : markdown;
              const createdComment = yield* linear
                .createCommentRich({ issueId, body })
                .pipe(Effect.mapError(mapLinearError("uploadFile")));
              comment = {
                id: createdComment.id,
                url: createdComment.url,
                createdAt: createdComment.createdAt,
              };
            }
          }

          return {
            assetUrl: uploaded.assetUrl,
            filename: uploaded.filename,
            contentType: uploaded.contentType,
            size: uploaded.size,
            markdown,
            attachment,
            comment,
          };
        }),
      ),
    ),

    linear_prepare_file_upload: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const prepared = yield* linear
            .fileUpload({
              filename: input.filename,
              contentType: input.contentType,
              size: input.size,
              makePublic: input.makePublic,
            })
            .pipe(Effect.mapError(mapLinearError("prepareFileUpload")));
          return {
            uploadUrl: prepared.uploadUrl,
            assetUrl: prepared.assetUrl,
            filename: prepared.filename,
            contentType: prepared.contentType,
            size: prepared.size,
            headers: prepared.headers.map((h) => ({ key: h.key, value: h.value })),
          };
        }),
      ),
    ),

    linear_download_file: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const downloaded = yield* linear
            .downloadFile({
              url: input.url,
              maxBytes: MAX_UPLOAD_BYTES,
            })
            .pipe(Effect.mapError(mapLinearError("downloadFile")));

          const filename =
            input.filename !== undefined
              ? sanitizeDownloadFilenameOverride(input.filename)
              : downloaded.filename;
          const downloadDir = yield* fileSystem
            .makeTempDirectory({ prefix: "harpia-linear-" })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new IssueOperationError({
                    operation: "downloadFile",
                    detail: `Could not create temp download directory: ${cause.message}`,
                    cause,
                  }),
              ),
            );
          const filePath = pathService.join(downloadDir, filename);
          yield* fileSystem.writeFile(filePath, downloaded.bytes).pipe(
            Effect.mapError(
              (cause) =>
                new IssueOperationError({
                  operation: "downloadFile",
                  detail: `Could not write downloaded file to "${filePath}": ${cause.message}`,
                  cause,
                }),
            ),
          );

          let base64: string | undefined;
          if (input.includeBase64 === true) {
            if (downloaded.size > MAX_DOWNLOAD_BASE64_BYTES) {
              return yield* new IssueOperationError({
                operation: "downloadFile",
                detail: `Downloaded file (${downloaded.size} bytes) was saved to "${filePath}", which exceeds the 10 MB inline base64 limit. Read the saved filePath directly instead.`,
              });
            }
            base64 = Buffer.from(downloaded.bytes).toString("base64");
          }

          return {
            filePath,
            url: downloaded.url,
            filename,
            contentType: downloaded.contentType,
            size: downloaded.size,
            ...(base64 === undefined ? {} : { base64 }),
          };
        }),
      ),
    ),

    linear_create_attachment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId = yield* resolveIssueId("createAttachment", input.issueId);
          return yield* linear
            .createAttachment({
              issueId,
              title: input.title,
              url: input.url,
              ...(input.subtitle === undefined ? {} : { subtitle: input.subtitle }),
            })
            .pipe(Effect.mapError(mapLinearError("createAttachment")));
        }),
      ),
    ),

    linear_update_attachment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateAttachment(input.id, {
              title: input.title,
              ...(input.subtitle === undefined ? {} : { subtitle: input.subtitle }),
              ...(input.iconUrl === undefined ? {} : { iconUrl: input.iconUrl }),
            })
            .pipe(Effect.mapError(mapLinearError("updateAttachment")));
          return {
            id: updated.id,
            url: updated.url,
            title: updated.title,
            subtitle: updated.subtitle ?? null,
          };
        }),
      ),
    ),

    linear_delete_attachment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteAttachment(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteAttachment")));
          return { success: true };
        }),
      ),
    ),

    linear_list_team_metadata: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const scope = yield* resolveTeamScope("listTeamMetadata", input.teamKey);
          return {
            team: { id: scope.team.id, key: scope.team.key, name: scope.team.name },
            states: scope.team.states.nodes.map(mapState),
            labels: [...scope.team.labels.nodes, ...scope.workspaceLabels].map((label) => ({
              id: label.id,
              name: label.name,
              color: label.color,
              description: label.description ?? null,
            })),
            members: scope.team.members.nodes.map(mapUser),
            templates: scope.team.templates.nodes.map((template) => ({
              id: template.id,
              name: template.name,
              description: template.description ?? null,
            })),
          };
        }),
      ),
    ),

    linear_create_label: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const teamId =
            input.teamKey !== undefined
              ? (yield* resolveTeamScope("createLabel", input.teamKey)).team.id
              : undefined;
          const created = yield* linear
            .createLabel({
              name: input.name,
              ...(input.color === undefined ? {} : { color: input.color }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(teamId === undefined ? {} : { teamId }),
            })
            .pipe(Effect.mapError(mapLinearError("createLabel")));
          return {
            id: created.id,
            name: created.name,
            color: created.color,
            description: created.description ?? null,
          };
        }),
      ),
    ),

    linear_update_label: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateLabel(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.color === undefined ? {} : { color: input.color }),
              ...(input.description === undefined ? {} : { description: input.description }),
            })
            .pipe(Effect.mapError(mapLinearError("updateLabel")));
          return {
            id: updated.id,
            name: updated.name,
            color: updated.color,
            description: updated.description ?? null,
          };
        }),
      ),
    ),

    linear_delete_label: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear.deleteLabel(input.id).pipe(Effect.mapError(mapLinearError("deleteLabel")));
          return { success: true };
        }),
      ),
    ),

    linear_create_workflow_state: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          let teamId = input.teamId;
          if (input.teamKey !== undefined) {
            teamId = (yield* resolveTeamScope("createWorkflowState", input.teamKey)).team.id;
          }
          if (teamId === undefined) {
            return yield* new IssueOperationError({
              operation: "createWorkflowState",
              detail: "Provide teamKey or teamId.",
            });
          }
          const created = yield* linear
            .createWorkflowState({
              teamId,
              name: input.name,
              type: input.type,
              color: input.color,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.position === undefined ? {} : { position: input.position }),
            })
            .pipe(Effect.mapError(mapLinearError("createWorkflowState")));
          return mapState(created);
        }),
      ),
    ),

    linear_update_workflow_state: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateWorkflowState(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.color === undefined ? {} : { color: input.color }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.position === undefined ? {} : { position: input.position }),
            })
            .pipe(Effect.mapError(mapLinearError("updateWorkflowState")));
          return mapState(updated);
        }),
      ),
    ),

    linear_archive_workflow_state: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .archiveWorkflowState(input.id)
            .pipe(Effect.mapError(mapLinearError("archiveWorkflowState")));
          return { success: true };
        }),
      ),
    ),

    linear_list_projects: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listProjects({
              first: input.limit ?? 50,
              after: input.cursor,
              includeArchived: input.includeArchived,
            })
            .pipe(Effect.mapError(mapLinearError("listProjects")));
          return {
            projects: page.nodes.map(mapProject),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_get_project: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const project = yield* linear
            .getProject(input.id)
            .pipe(Effect.mapError(mapLinearError("getProject")));
          if (project === null) {
            return yield* new IssueOperationError({
              operation: "getProject",
              reason: "not-found",
              detail: `Linear project "${input.id}" was not found.`,
            });
          }
          return {
            ...mapProject(project),
            content: project.content ?? null,
            issues: project.issues.nodes.map(mapIssueSummary),
          };
        }),
      ),
    ),

    linear_create_project: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const created = yield* linear
            .createProject({
              name: input.name,
              teamIds: [...input.teamIds],
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.state === undefined ? {} : { state: input.state }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.icon === undefined ? {} : { icon: input.icon }),
              ...(input.color === undefined ? {} : { color: input.color }),
              ...(input.startDate === undefined ? {} : { startDate: input.startDate }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.leadId === undefined ? {} : { leadId: input.leadId }),
            })
            .pipe(Effect.mapError(mapLinearError("createProject")));
          return mapProject(created);
        }),
      ),
    ),

    linear_update_project: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateProject(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.state === undefined ? {} : { state: input.state }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.icon === undefined ? {} : { icon: input.icon }),
              ...(input.color === undefined ? {} : { color: input.color }),
              ...(input.startDate === undefined ? {} : { startDate: input.startDate }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.leadId === undefined ? {} : { leadId: input.leadId }),
            })
            .pipe(Effect.mapError(mapLinearError("updateProject")));
          return mapProject(updated);
        }),
      ),
    ),

    linear_archive_project: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .archiveProject(input.id)
            .pipe(Effect.mapError(mapLinearError("archiveProject")));
          return { success: true };
        }),
      ),
    ),

    linear_unarchive_project: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .unarchiveProject(input.id)
            .pipe(Effect.mapError(mapLinearError("unarchiveProject")));
          return { success: true };
        }),
      ),
    ),

    linear_delete_project: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteProject(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteProject")));
          return { success: true };
        }),
      ),
    ),

    linear_list_project_milestones: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listProjectMilestones({
              first: input.limit ?? 50,
              after: input.cursor,
              ...(input.projectId === undefined
                ? {}
                : {
                    filter: {
                      project: { id: { eq: input.projectId } },
                    } as LinearApi.ProjectMilestoneFilter,
                  }),
            })
            .pipe(Effect.mapError(mapLinearError("listProjectMilestones")));
          return {
            milestones: page.nodes.map(mapMilestone),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_create_project_milestone: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const created = yield* linear
            .createProjectMilestone({
              projectId: input.projectId,
              name: input.name,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
            })
            .pipe(Effect.mapError(mapLinearError("createProjectMilestone")));
          return mapMilestone(created);
        }),
      ),
    ),

    linear_update_project_milestone: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateProjectMilestone(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
            })
            .pipe(Effect.mapError(mapLinearError("updateProjectMilestone")));
          return mapMilestone(updated);
        }),
      ),
    ),

    linear_delete_project_milestone: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteProjectMilestone(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteProjectMilestone")));
          return { success: true };
        }),
      ),
    ),

    linear_list_project_updates: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listProjectUpdates({
              first: input.limit ?? 50,
              after: input.cursor,
              ...(input.projectId === undefined
                ? {}
                : {
                    filter: {
                      project: { id: { eq: input.projectId } },
                    } as LinearApi.ProjectUpdateFilter,
                  }),
            })
            .pipe(Effect.mapError(mapLinearError("listProjectUpdates")));
          return {
            updates: page.nodes.map(mapProjectUpdate),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_create_project_update: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const created = yield* linear
            .createProjectUpdate({
              projectId: input.projectId,
              body: input.body,
              ...(input.health === undefined
                ? {}
                : { health: input.health as LinearApi.ProjectUpdateCreateInput["health"] }),
            })
            .pipe(Effect.mapError(mapLinearError("createProjectUpdate")));
          return mapProjectUpdate(created);
        }),
      ),
    ),

    linear_update_project_update: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateProjectUpdate(input.id, {
              ...(input.body === undefined ? {} : { body: input.body }),
              ...(input.health === undefined
                ? {}
                : { health: input.health as LinearApi.ProjectUpdateUpdateInput["health"] }),
            })
            .pipe(Effect.mapError(mapLinearError("updateProjectUpdate")));
          return mapProjectUpdate(updated);
        }),
      ),
    ),

    linear_archive_project_update: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .archiveProjectUpdate(input.id)
            .pipe(Effect.mapError(mapLinearError("archiveProjectUpdate")));
          return { success: true };
        }),
      ),
    ),

    linear_list_cycles: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listCycles({
              first: input.limit ?? 50,
              after: input.cursor,
              ...(input.teamKey === undefined
                ? {}
                : {
                    filter: {
                      team: { key: { eq: input.teamKey.trim().toUpperCase() } },
                    } as LinearApi.CycleFilter,
                  }),
            })
            .pipe(Effect.mapError(mapLinearError("listCycles")));
          return {
            cycles: page.nodes.map(mapCycleSummary),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_get_cycle: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const cycle = yield* linear
            .getCycle(input.id)
            .pipe(Effect.mapError(mapLinearError("getCycle")));
          if (cycle === null) {
            return yield* new IssueOperationError({
              operation: "getCycle",
              reason: "not-found",
              detail: `Linear cycle "${input.id}" was not found.`,
            });
          }
          return {
            ...mapCycleSummary(cycle),
            description: cycle.description ?? null,
            completedAt: cycle.completedAt ?? null,
            issues: cycle.issues.nodes.map(mapIssueSummary),
          };
        }),
      ),
    ),

    linear_update_cycle: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateCycle(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.startsAt === undefined ? {} : { startsAt: input.startsAt }),
              ...(input.endsAt === undefined ? {} : { endsAt: input.endsAt }),
            })
            .pipe(Effect.mapError(mapLinearError("updateCycle")));
          return mapCycleSummary(updated);
        }),
      ),
    ),

    linear_archive_cycle: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .archiveCycle(input.id)
            .pipe(Effect.mapError(mapLinearError("archiveCycle")));
          return { success: true };
        }),
      ),
    ),

    linear_list_initiatives: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listInitiatives({
              first: input.limit ?? 50,
              after: input.cursor,
              includeArchived: input.includeArchived,
            })
            .pipe(Effect.mapError(mapLinearError("listInitiatives")));
          return {
            initiatives: page.nodes.map(mapInitiative),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_get_initiative: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const initiative = yield* linear
            .getInitiative(input.id)
            .pipe(Effect.mapError(mapLinearError("getInitiative")));
          if (initiative === null) {
            return yield* new IssueOperationError({
              operation: "getInitiative",
              reason: "not-found",
              detail: `Linear initiative "${input.id}" was not found.`,
            });
          }
          return {
            ...mapInitiative(initiative),
            content: initiative.content ?? null,
            projects: initiative.projects.nodes.map(mapProject),
          };
        }),
      ),
    ),

    linear_create_initiative: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const created = yield* linear
            .createInitiative({
              name: input.name,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.status === undefined
                ? {}
                : { status: input.status as LinearApi.InitiativeCreateInput["status"] }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.ownerId === undefined ? {} : { ownerId: input.ownerId }),
            })
            .pipe(Effect.mapError(mapLinearError("createInitiative")));
          return mapInitiative(created);
        }),
      ),
    ),

    linear_update_initiative: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const updated = yield* linear
            .updateInitiative(input.id, {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.status === undefined
                ? {}
                : { status: input.status as LinearApi.InitiativeUpdateInput["status"] }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.ownerId === undefined ? {} : { ownerId: input.ownerId }),
            })
            .pipe(Effect.mapError(mapLinearError("updateInitiative")));
          return mapInitiative(updated);
        }),
      ),
    ),

    linear_delete_initiative: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteInitiative(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteInitiative")));
          return { success: true };
        }),
      ),
    ),

    linear_list_users: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listUsers({
              first: input.limit ?? 100,
              after: input.cursor,
              includeDisabled: input.includeDisabled,
            })
            .pipe(Effect.mapError(mapLinearError("listUsers")));
          return {
            users: page.nodes.map((user) => ({
              ...mapUser(user),
              active: user.active,
              admin: user.admin,
            })),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_list_documents: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listDocuments({
              first: input.limit ?? 50,
              after: input.cursor,
              includeArchived: input.includeArchived,
            })
            .pipe(Effect.mapError(mapLinearError("listDocuments")));
          return {
            documents: page.nodes.map(mapDocument),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_get_document: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const doc = yield* linear
            .getDocument(input.id)
            .pipe(Effect.mapError(mapLinearError("getDocument")));
          if (doc === null) {
            return yield* new IssueOperationError({
              operation: "getDocument",
              reason: "not-found",
              detail: `Linear document "${input.id}" was not found.`,
            });
          }
          return {
            ...mapDocument(doc),
            content: doc.content ?? null,
          };
        }),
      ),
    ),

    linear_create_document: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId =
            input.issueId !== undefined
              ? yield* resolveIssueId("createDocument", input.issueId)
              : undefined;
          const doc = yield* linear
            .createDocument({
              title: input.title,
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(issueId === undefined ? {} : { issueId }),
              ...(input.initiativeId === undefined ? {} : { initiativeId: input.initiativeId }),
              ...(input.icon === undefined ? {} : { icon: input.icon }),
              ...(input.color === undefined ? {} : { color: input.color }),
            })
            .pipe(Effect.mapError(mapLinearError("createDocument")));
          return mapDocument(doc);
        }),
      ),
    ),

    linear_update_document: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const doc = yield* linear
            .updateDocument(input.id, {
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.content === undefined ? {} : { content: input.content }),
            })
            .pipe(Effect.mapError(mapLinearError("updateDocument")));
          return mapDocument(doc);
        }),
      ),
    ),

    linear_delete_document: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .deleteDocument(input.id)
            .pipe(Effect.mapError(mapLinearError("deleteDocument")));
          return { success: true };
        }),
      ),
    ),

    linear_unarchive_document: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          yield* linear
            .unarchiveDocument(input.id)
            .pipe(Effect.mapError(mapLinearError("unarchiveDocument")));
          return { success: true };
        }),
      ),
    ),

    linear_list_custom_views: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listCustomViews({
              first: input.limit ?? 50,
              after: input.cursor,
              includeArchived: input.includeArchived,
            })
            .pipe(Effect.mapError(mapLinearError("listCustomViews")));
          return {
            views: page.nodes.map((view) => ({
              id: view.id,
              name: view.name,
              description: view.description ?? null,
              icon: view.icon ?? null,
              color: view.color ?? null,
              modelName: view.modelName,
              filterData: view.filterData,
              creator: mapUser(view.creator),
            })),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_list_notifications: McpToolAccess.reads((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const page = yield* linear
            .listNotifications({
              first: input.limit ?? 50,
              after: input.cursor,
              includeArchived: input.includeArchived,
            })
            .pipe(Effect.mapError(mapLinearError("listNotifications")));
          const filtered =
            input.unreadOnly === true
              ? page.nodes.filter((item) => item.readAt === null)
              : page.nodes;
          return {
            notifications: filtered.map((item) => ({
              id: item.id,
              type: item.type,
              category: String(item.category),
              title: item.title,
              subtitle: item.subtitle,
              url: item.url,
              readAt: item.readAt ?? null,
              snoozedUntilAt: item.snoozedUntilAt ?? null,
              createdAt: item.createdAt,
              actor: item.actor === null ? null : mapUser(item.actor),
            })),
            nextCursor: page.nextCursor,
          };
        }),
      ),
    ),

    linear_mark_notification_read: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const readAt =
            input.read === false
              ? null
              : input.read === true || input.snoozedUntilAt === undefined
                ? DateTime.formatIso(yield* DateTime.now)
                : undefined;
          yield* linear
            .updateNotification(input.id, {
              ...(readAt === undefined ? {} : { readAt }),
              ...(input.snoozedUntilAt === undefined
                ? {}
                : { snoozedUntilAt: input.snoozedUntilAt }),
            })
            .pipe(Effect.mapError(mapLinearError("markNotificationRead")));
          return { success: true };
        }),
      ),
    ),

    linear_graphql: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        linear
          .graphql({
            query: input.query,
            variables: input.variables,
            operationName: input.operationName,
          })
          .pipe(Effect.mapError(mapLinearError("graphql"))),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof LinearToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(LinearToolkit, make);
