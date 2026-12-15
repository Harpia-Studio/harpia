import {
  type IssueTrackerAccountId,
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
} from "@harpia/contracts";
import * as LinearApi from "@harpia/issue-tracker-linear/server/LinearApi";
import type { IssueTrackerError } from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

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

function mapIssueSummary(issue: LinearApi.LinearIssue) {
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
          if (input.cycleId !== undefined) {
            filter["cycle"] = { id: { eq: input.cycleId } };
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
          });
          return {
            issues: page.nodes.map(mapIssueSummary),
            nextCursor: page.nextCursor,
          };
        }).pipe(Effect.mapError(mapLinearError("listIssues"))),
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
              ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
              ...(parentId === undefined ? {} : { parentId }),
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
          const needsScope =
            (input.stateName !== undefined && input.stateId === undefined) ||
            (input.assignee !== undefined && input.assignee !== null) ||
            input.labels !== undefined;
          const teamScope = needsScope
            ? yield* resolveTeamScope("updateIssue", existing.team.key)
            : null;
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
          const parentId =
            input.parentId === undefined
              ? undefined
              : input.parentId === null
                ? null
                : yield* resolveIssueId("updateIssue", input.parentId);

          yield* linear
            .updateIssue(existing.id, {
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(stateId === undefined ? {} : { stateId }),
              ...(input.priority === undefined ? {} : { priority: input.priority }),
              ...(input.estimate === undefined ? {} : { estimate: input.estimate }),
              ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
              ...(assigneeId === undefined ? {} : { assigneeId }),
              ...(labelIds === undefined ? {} : { labelIds }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
              ...(parentId === undefined ? {} : { parentId }),
            })
            .pipe(Effect.mapError(mapLinearError("updateIssue")));
          return { success: true };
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

    linear_delete_issue: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const id = yield* resolveIssueId("deleteIssue", input.id);
          yield* linear.deleteIssue(id).pipe(Effect.mapError(mapLinearError("deleteIssue")));
          return { success: true };
        }),
      ),
    ),

    linear_create_comment: McpToolAccess.writesWithCapability((input) =>
      runLinear(() =>
        Effect.gen(function* () {
          const issueId = yield* resolveIssueId("createComment", input.issueId);
          yield* linear
            .createComment({
              issueId,
              body: input.body,
              ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
            })
            .pipe(Effect.mapError(mapLinearError("createComment")));
          return { success: true };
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
              ...(input.state === undefined ? {} : { state: input.state }),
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
              ...(input.state === undefined ? {} : { state: input.state }),
              ...(input.startDate === undefined ? {} : { startDate: input.startDate }),
              ...(input.targetDate === undefined ? {} : { targetDate: input.targetDate }),
              ...(input.leadId === undefined ? {} : { leadId: input.leadId }),
            })
            .pipe(Effect.mapError(mapLinearError("updateProject")));
          return mapProject(updated);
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
            cycles: page.nodes.map((cycle) => ({
              id: cycle.id,
              number: cycle.number,
              name: cycle.name ?? null,
              startsAt: cycle.startsAt,
              endsAt: cycle.endsAt,
              progress: cycle.progress,
              team: { id: cycle.team.id, key: cycle.team.key, name: cycle.team.name },
            })),
            nextCursor: page.nextCursor,
          };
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
          const doc = yield* linear
            .createDocument({
              title: input.title,
              ...(input.content === undefined ? {} : { content: input.content }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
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
  } satisfies McpToolAccess.Handlers<typeof LinearToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(LinearToolkit, make);
