/**
 * GitHub Projects v2 as a standalone issue tracker. A scope is a project path
 * (`orgs/<owner>/projects/<n>` or `users/<owner>/projects/<n>`) and an issue key is the
 * project item node id (`PVTI_...`).
 */
import * as Effect from "effect/Effect";
import {
  type IssueActor,
  type IssueAssigneeCandidate,
  type IssueCapabilities,
  type IssueComment,
  type IssueLabelCandidate,
  type IssueLinkedPullRequest,
  type IssueState,
  type IssueStateType,
  type IssueViewerPermissions,
  type PullRequestState,
  type StandaloneIssueTrackerDescriptor,
} from "@harpia/contracts";
import type {
  IssueInvolvementFilter,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@harpia/source-control-core/server/IssueTracker";

import * as GitHubProjectsApi from "./GitHubProjectsApi.ts";

export const GITHUB_PROJECTS_HOST = "projects.github.com";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: GitHubProjectsApi.KIND,
  displayName: "GitHub Projects",
  host: GITHUB_PROJECTS_HOST,
  scopeNoun: "project",
  credential: {
    label: "Personal access token",
    helpUrl: "https://github.com/settings/tokens",
    fields: [
      {
        key: "owner",
        label: "Organization or user (optional)",
        placeholder: "Harpia-Studio",
        optional: true,
      },
    ],
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: true,
  events: false,
  search: true,
};

const LIST_MAX_PAGES = 5;
const LIST_PAGE_SIZE = 50;
const CANDIDATES_MAX_PAGES = 2;

const COLOR_HEX: Readonly<Record<string, string>> = {
  GRAY: "#6e7781",
  BLUE: "#0969da",
  GREEN: "#1a7f37",
  YELLOW: "#bf8700",
  ORANGE: "#bc4c00",
  RED: "#cf222e",
  PINK: "#bf3989",
  PURPLE: "#8250df",
};

const BACKLOG_NAMES = new Set(["backlog", "icebox", "triage"]);
const STARTED_NAMES = new Set([
  "in progress",
  "doing",
  "active",
  "working",
  "review",
  "in review",
  "testing",
  "qa",
  "blocked",
]);
const COMPLETED_NAMES = new Set([
  "done",
  "completed",
  "closed",
  "shipped",
  "released",
  "merged",
  "resolved",
]);
const CANCELED_NAMES = new Set([
  "canceled",
  "cancelled",
  "won't do",
  "wont do",
  "duplicate",
  "archived",
  "dropped",
]);

const STATE_TYPES = new Set<IssueStateType>([
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);

/**
 * Matches `https://github.com/(orgs|users)/<owner>/projects/<n>` (with optional `/views/<v>`)
 * carrying `?itemId=<id>`.
 */
export function parseGitHubProjectItemUrl(url: URL) {
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) {
    return null;
  }
  const match = /^\/(orgs|users)\/([^/]+)\/projects\/([1-9]\d*)(?:\/views\/[1-9]\d*)?\/?$/i.exec(
    url.pathname,
  );
  if (match === null) return null;
  const itemId = url.searchParams.get("itemId")?.trim();
  if (!itemId) return null;
  const scope = `${match[1]!.toLowerCase()}/${match[2]!}/projects/${match[3]!}`;
  return { host: DESCRIPTOR.host, scope, key: itemId, workspace: "github.com" };
}

function canonicalItemUrl(
  scope: string,
  itemId: string,
  fullDatabaseId: string | number | null | undefined,
): string {
  const ref =
    fullDatabaseId != null && String(fullDatabaseId).trim().length > 0
      ? String(fullDatabaseId)
      : itemId;
  return `https://github.com/${scope}?pane=issue&itemId=${encodeURIComponent(ref)}`;
}

function colorHex(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper in COLOR_HEX) return COLOR_HEX[upper];
  return /^#[0-9a-f]{6}$/i.test(raw.trim()) ? raw.trim() : undefined;
}

function optionToState(option: {
  readonly name: string;
  readonly color?: string | null | undefined;
}): IssueState {
  const normalized = option.name.trim().toLowerCase();
  const color = colorHex(option.color);
  const colorField = color === undefined ? {} : { color };

  if (BACKLOG_NAMES.has(normalized)) {
    return { category: "open", name: option.name, type: "backlog", ...colorField };
  }
  if (STARTED_NAMES.has(normalized)) {
    return { category: "open", name: option.name, type: "started", ...colorField };
  }
  if (COMPLETED_NAMES.has(normalized)) {
    return {
      category: "closed",
      name: option.name,
      type: "completed",
      closeReason: "completed",
      ...colorField,
    };
  }
  if (CANCELED_NAMES.has(normalized)) {
    return {
      category: "closed",
      name: option.name,
      type: "canceled",
      closeReason: "not-planned",
      ...colorField,
    };
  }
  return { category: "open", name: option.name, type: "unstarted", ...colorField };
}

function matchStatusOption(
  options: ReadonlyArray<GitHubProjectsApi.GitHubSingleSelectOption>,
  requested: string,
): GitHubProjectsApi.GitHubSingleSelectOption | undefined {
  const needle = requested.trim().toLowerCase();
  const exact = options.find((opt) => opt.name.trim().toLowerCase() === needle);
  if (exact !== undefined) return exact;

  if (STATE_TYPES.has(needle as IssueStateType)) {
    return options.find((opt) => optionToState(opt).type === needle);
  }
  if (needle === "open" || needle === "closed") {
    return options.find((opt) => optionToState(opt).category === needle);
  }
  return undefined;
}

function toActor(actor: GitHubProjectsApi.GitHubActor): IssueActor {
  return {
    login: actor.login,
    name: actor.name ?? null,
    avatarUrl: actor.avatarUrl ?? null,
  };
}

const actorOf = (actor: GitHubProjectsApi.GitHubActor | null | undefined): IssueActor | null =>
  actor == null ? null : toActor(actor);

function shortRepoName(nameWithOwner: string | null | undefined): string | null {
  if (nameWithOwner == null) return null;
  const trimmed = nameWithOwner.trim();
  if (trimmed.length === 0) return null;
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

function draftDisplayKey(
  itemId: string,
  fullDatabaseId: string | number | null | undefined,
): string {
  if (fullDatabaseId != null && String(fullDatabaseId).trim().length > 0) {
    return `DRAFT-${String(fullDatabaseId).trim()}`;
  }
  const suffix = itemId.slice(-4) || itemId;
  return `DRAFT-${suffix}`;
}

function itemState(item: GitHubProjectsApi.GitHubProjectItem): IssueState {
  const fieldVal = item.fieldValueByName;
  if (fieldVal != null && fieldVal.name != null && fieldVal.name.trim().length > 0) {
    return optionToState({ name: fieldVal.name, color: fieldVal.color });
  }
  const content = item.content;
  if (content?.__typename === "Issue" && content.state.toUpperCase() === "CLOSED") {
    const notPlanned = content.stateReason?.toUpperCase() === "NOT_PLANNED";
    return {
      category: "closed",
      name: "Closed",
      type: notPlanned ? "canceled" : "completed",
      closeReason: notPlanned ? "not-planned" : "completed",
    };
  }
  if (content?.__typename === "PullRequest") {
    const upper = content.state.toUpperCase();
    if (upper === "MERGED" || upper === "CLOSED") {
      return {
        category: "closed",
        name: upper === "MERGED" ? "Merged" : "Closed",
        type: upper === "MERGED" ? "completed" : "canceled",
        closeReason: upper === "MERGED" ? "completed" : "not-planned",
      };
    }
  }
  return { category: "open", name: "No status", type: "unstarted" };
}

function toSummary(
  scope: string,
  item: GitHubProjectsApi.GitHubProjectItem,
): TrackerIssueSummary | null {
  const content = item.content;
  if (content == null) return null;
  const state = itemState(item);
  const url = canonicalItemUrl(scope, item.id, item.fullDatabaseId);

  if (content.__typename === "DraftIssue") {
    return {
      key: item.id,
      displayKey: draftDisplayKey(item.id, item.fullDatabaseId),
      title: content.title,
      url,
      author: actorOf(content.creator),
      state,
      createdAt: content.createdAt,
      updatedAt: content.updatedAt,
      closedAt: null,
      assignees: (content.assignees?.nodes ?? []).flatMap((user) =>
        user === null ? [] : [toActor(user)],
      ),
      labels: [],
      commentCount: 0,
    };
  }

  const repo = shortRepoName(content.repository?.nameWithOwner);
  const displayKey =
    content.__typename === "PullRequest"
      ? repo !== null
        ? `PR ${repo}#${content.number}`
        : `PR #${content.number}`
      : repo !== null
        ? `${repo}#${content.number}`
        : `#${content.number}`;

  return {
    key: item.id,
    displayKey,
    title: content.title,
    url,
    author: actorOf(content.author),
    state,
    createdAt: content.createdAt,
    updatedAt: content.updatedAt,
    closedAt: content.closedAt ?? null,
    assignees: (content.assignees?.nodes ?? []).flatMap((user) =>
      user === null ? [] : [toActor(user)],
    ),
    labels: (content.labels?.nodes ?? []).flatMap((label) =>
      label === null
        ? []
        : [{ name: label.name, color: label.color ? `#${label.color.replace(/^#/, "")}` : null }],
    ),
    commentCount: content.comments?.totalCount ?? 0,
  };
}

function toComment(comment: GitHubProjectsApi.GitHubComment): IssueComment {
  return {
    id: comment.id,
    author: actorOf(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    url: comment.url ?? null,
  };
}

function toPullRequestState(raw: string): PullRequestState {
  switch (raw.toUpperCase()) {
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      return "open";
  }
}

function toLinkedPullRequests(
  content: GitHubProjectsApi.GitHubProjectItemContent,
): IssueLinkedPullRequest[] {
  if (content.__typename !== "Issue") return [];
  return (content.closedByPullRequestsReferences?.nodes ?? []).flatMap((pr) =>
    pr === null
      ? []
      : [
          {
            repository: pr.repository.nameWithOwner,
            number: pr.number,
            title: pr.title,
            url: pr.url,
            state: toPullRequestState(pr.state),
            isDraft: pr.isDraft === true,
            closesIssue: true,
          },
        ],
  );
}

function viewerPermissionsFor(
  content: GitHubProjectsApi.GitHubProjectItemContent,
  hasStatusField: boolean,
): IssueViewerPermissions {
  if (content.__typename === "DraftIssue") {
    return {
      setState: hasStatusField,
      edit: true,
      comment: false,
      labels: false,
      assignees: true,
    };
  }
  if (content.__typename === "PullRequest") {
    return {
      setState: hasStatusField,
      edit: false,
      comment: true,
      labels: false,
      assignees: false,
    };
  }
  const canUpdate = content.viewerCanUpdate === true;
  return {
    setState: hasStatusField,
    edit: canUpdate,
    comment: true,
    labels: canUpdate,
    assignees: canUpdate,
  };
}

const sameText = (a: string | null | undefined, b: string) =>
  a != null && a.trim().toLowerCase() === b.trim().toLowerCase();

function matchesInvolvement(summary: TrackerIssueSummary, filter: IssueInvolvementFilter): boolean {
  switch (filter.involvement) {
    case "all":
      return true;
    case "assigned":
      return summary.assignees.some((assignee) => sameText(assignee.login, filter.viewer));
    case "authored":
      return summary.author !== null && sameText(summary.author.login, filter.viewer);
    case "mentioned":
      return (
        (summary.author !== null && sameText(summary.author.login, filter.viewer)) ||
        summary.assignees.some((assignee) => sameText(assignee.login, filter.viewer))
      );
  }
}

function matchesQuery(
  summary: TrackerIssueSummary,
  item: GitHubProjectsApi.GitHubProjectItem,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (summary.title.toLowerCase().includes(needle)) return true;
  if (summary.displayKey.toLowerCase().includes(needle)) return true;
  if (item.id.toLowerCase().includes(needle)) return true;
  if (
    item.content != null &&
    item.content.__typename !== "DraftIssue" &&
    item.content.repository?.nameWithOwner.toLowerCase().includes(needle)
  ) {
    return true;
  }
  return false;
}

export const make: Effect.Effect<
  StandaloneIssueTrackerApi,
  never,
  GitHubProjectsApi.GitHubProjectsApi
> = Effect.gen(function* () {
  const gh = yield* GitHubProjectsApi.GitHubProjectsApi;

  const resolveAssigneeIds = Effect.fn("GitHubProjectsIssueTracker.resolveAssigneeIds")(function* (
    operation: string,
    logins: ReadonlyArray<string>,
  ) {
    if (logins.length === 0) return [];
    const resolved = yield* gh.resolveUsers(logins);
    const byLogin = new Map(resolved.map((user) => [user.login.toLowerCase(), user.id]));
    const ids: string[] = [];
    for (const login of logins) {
      const id = byLogin.get(login.trim().toLowerCase());
      if (id === undefined) {
        return yield* GitHubProjectsApi.fail(
          operation,
          "failed",
          `GitHub user "${login}" was not found.`,
        );
      }
      ids.push(id);
    }
    return ids;
  });

  const api: StandaloneIssueTrackerApi = {
    kind: GitHubProjectsApi.KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    parseIssueUrl: parseGitHubProjectItemUrl,

    probeCredential: (credential) => gh.probe(credential),

    getViewer: () => gh.viewer(),

    listIssues: Effect.fn("GitHubProjectsIssueTracker.listIssues")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope, input.refresh);
      const statusFieldName = meta.statusField?.name ?? "Status";
      const matched: TrackerIssueSummary[] = [];
      let cursor = input.cursor;
      let nextCursor: string | null = null;

      for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
        const batch: GitHubProjectsApi.GitHubProjectItemsPage = yield* gh.listItems(meta.scope, {
          after: cursor,
          first: LIST_PAGE_SIZE,
          statusFieldName,
        });
        nextCursor = batch.nextCursor;
        let hitLimitMidBatch = false;
        for (let index = 0; index < batch.edges.length; index += 1) {
          const edge = batch.edges[index]!;
          const item = edge.item;
          if (item.isArchived === true) continue;
          const summary = toSummary(meta.scope, item);
          if (summary === null) continue;
          if (input.state !== "all" && summary.state.category !== input.state) continue;
          if (!matchesInvolvement(summary, input)) continue;
          if (
            input.assignee !== undefined &&
            !summary.assignees.some(
              (assignee) =>
                sameText(assignee.login, input.assignee!) ||
                sameText(assignee.name, input.assignee!),
            )
          ) {
            continue;
          }
          if (
            input.labels !== undefined &&
            input.labels.length > 0 &&
            !input.labels.every((wanted) =>
              summary.labels.some((label) => sameText(label.name, wanted)),
            )
          ) {
            continue;
          }
          if (input.query !== undefined && !matchesQuery(summary, item, input.query)) continue;
          matched.push(summary);
          if (matched.length >= input.limit) {
            const hasMoreInBatch = index + 1 < batch.edges.length;
            nextCursor = hasMoreInBatch || batch.hasNextPage ? edge.cursor : null;
            hitLimitMidBatch = true;
            break;
          }
        }
        if (hitLimitMidBatch || matched.length >= input.limit || nextCursor === null) break;
        cursor = nextCursor;
      }

      const sorted = matched.toSorted((a, b) =>
        input.sort === "created"
          ? b.createdAt.localeCompare(a.createdAt)
          : b.updatedAt.localeCompare(a.updatedAt),
      );

      return {
        items: sorted,
        nextCursor,
      };
    }),

    getIssueSummaries: Effect.fn("GitHubProjectsIssueTracker.getIssueSummaries")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope);
      const results = yield* Effect.forEach(
        input.keys,
        (key) =>
          gh.getItem(meta.scope, key).pipe(
            Effect.map((item) => toSummary(meta.scope, item)),
            Effect.catchIf(
              (error) => error.reason === "not-found",
              () => Effect.succeed(null),
            ),
          ),
        { concurrency: 5 },
      );
      return results.filter((summary): summary is TrackerIssueSummary => summary !== null);
    }),

    getIssueLink: Effect.fn("GitHubProjectsIssueTracker.getIssueLink")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope);
      const item = yield* gh.getItem(meta.scope, input.key);
      const summary = toSummary(meta.scope, item);
      if (summary === null) {
        return yield* GitHubProjectsApi.fail(
          "getIssueLink",
          "not-found",
          `GitHub Project item "${input.key}" has no readable content.`,
        );
      }
      return { title: summary.title, url: summary.url, displayKey: summary.displayKey };
    }),

    getIssue: Effect.fn("GitHubProjectsIssueTracker.getIssue")(function* (input) {
      const [meta, viewerLogin] = yield* Effect.all(
        [gh.getProjectMeta(input.scope), gh.viewer().pipe(Effect.orElseSucceed(() => null))],
        { concurrency: 2 },
      );
      const item = yield* gh.getItem(meta.scope, input.key);
      const content = item.content;
      const summary = toSummary(meta.scope, item);
      if (content == null || summary === null) {
        return yield* GitHubProjectsApi.fail(
          "getIssue",
          "not-found",
          `GitHub Project item "${input.key}" has no readable content.`,
        );
      }
      const commentsConn = content.__typename === "DraftIssue" ? undefined : content.comments;
      const comments = (commentsConn?.nodes ?? []).flatMap((comment) =>
        comment === null ? [] : [toComment(comment)],
      );
      const commentsCursor = commentsConn?.pageInfo?.hasPreviousPage
        ? (commentsConn.pageInfo.startCursor ?? null)
        : null;

      return {
        ...summary,
        body: content.body ?? "",
        viewer: viewerLogin,
        viewerPermissions: viewerPermissionsFor(content, meta.statusField !== null),
        states: (meta.statusField?.options ?? []).map(optionToState),
        comments,
        commentsCursor,
        events: [],
        linkedPullRequests: toLinkedPullRequests(content),
      };
    }),

    getComments: Effect.fn("GitHubProjectsIssueTracker.getComments")(function* (input) {
      const item = yield* gh.getItem(input.scope, input.key);
      if (item.content == null || item.content.__typename === "DraftIssue") {
        return { comments: [], nextCursor: null };
      }
      const page = yield* gh.getIssueComments(item.content.id, input.cursor);
      return {
        comments: page.comments.map(toComment),
        nextCursor: page.nextCursor,
      };
    }),

    create: Effect.fn("GitHubProjectsIssueTracker.create")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope);
      const initialOption =
        input.state === undefined
          ? undefined
          : matchStatusOption(meta.statusField?.options ?? [], input.state);
      const assigneeIds = yield* resolveAssigneeIds("create", input.assignees);
      const created = yield* gh.addDraftIssue(meta.id, {
        title: input.title,
        body: input.body,
        ...(assigneeIds.length > 0 ? { assigneeIds } : {}),
      });
      if (initialOption !== undefined && meta.statusField !== null) {
        yield* gh.updateItemStatus(meta.id, created.id, meta.statusField.id, initialOption.id);
      }
      return {
        key: created.id,
        displayKey: draftDisplayKey(created.id, created.fullDatabaseId),
        url: canonicalItemUrl(meta.scope, created.id, created.fullDatabaseId),
      };
    }),

    update: Effect.fn("GitHubProjectsIssueTracker.update")(function* (input) {
      const item = yield* gh.getItem(input.scope, input.key);
      const content = item.content;
      if (content == null) {
        return yield* GitHubProjectsApi.fail(
          "update",
          "not-found",
          `GitHub Project item "${input.key}" has no editable content.`,
        );
      }
      if (content.__typename === "PullRequest") {
        return yield* GitHubProjectsApi.fail(
          "update",
          "failed",
          "Pull requests cannot be edited through GitHub Projects.",
        );
      }
      if (content.__typename === "DraftIssue") {
        const assigneeIds =
          input.assignees === undefined
            ? undefined
            : yield* resolveAssigneeIds("update", input.assignees);
        yield* gh.updateDraftIssue(content.id, {
          title: input.title ?? content.title,
          body: input.body,
          assigneeIds,
        });
        return;
      }

      let labelIds: string[] | undefined = undefined;
      if (input.labels !== undefined) {
        const nameWithOwner = content.repository?.nameWithOwner;
        if (!nameWithOwner || !nameWithOwner.includes("/")) {
          return yield* GitHubProjectsApi.fail(
            "update",
            "failed",
            "Cannot resolve labels without the issue's repository.",
          );
        }
        const [repoOwner, repoName] = nameWithOwner.split("/");
        const repoLabels = yield* gh.resolveRepoLabels(repoOwner!, repoName!);
        const byName = new Map(repoLabels.map((label) => [label.name.toLowerCase(), label.id]));
        labelIds = [];
        for (const label of input.labels) {
          const id = byName.get(label.trim().toLowerCase());
          if (id === undefined) {
            return yield* GitHubProjectsApi.fail(
              "update",
              "failed",
              `Label "${label}" was not found in repository ${nameWithOwner}.`,
            );
          }
          labelIds.push(id);
        }
      }

      const assigneeIds =
        input.assignees === undefined
          ? undefined
          : yield* resolveAssigneeIds("update", input.assignees);

      yield* gh.updateIssue(content.id, {
        title: input.title,
        body: input.body,
        labelIds,
        assigneeIds,
      });
    }),

    setState: Effect.fn("GitHubProjectsIssueTracker.setState")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope);
      const item = yield* gh.getItem(meta.scope, input.key);
      if (meta.statusField === null) {
        return yield* GitHubProjectsApi.fail(
          "setState",
          "failed",
          "This GitHub Project does not have a Status single-select field.",
        );
      }
      const option = matchStatusOption(meta.statusField.options, input.state);
      if (option === undefined) {
        return yield* GitHubProjectsApi.fail(
          "setState",
          "failed",
          `No Status option matches "${input.state}" in this GitHub Project.`,
        );
      }
      yield* gh.updateItemStatus(meta.id, item.id, meta.statusField.id, option.id);
    }),

    comment: Effect.fn("GitHubProjectsIssueTracker.comment")(function* (input) {
      const item = yield* gh.getItem(input.scope, input.key);
      if (item.content == null) {
        return yield* GitHubProjectsApi.fail(
          "comment",
          "not-found",
          `GitHub Project item "${input.key}" was not found.`,
        );
      }
      if (item.content.__typename === "DraftIssue") {
        return yield* GitHubProjectsApi.fail(
          "comment",
          "failed",
          "Draft items in GitHub Projects do not support comments. Convert the draft to an issue first.",
        );
      }
      yield* gh.addComment(item.content.id, input.body);
    }),

    listCandidates: Effect.fn("GitHubProjectsIssueTracker.listCandidates")(function* (input) {
      const meta = yield* gh.getProjectMeta(input.scope);
      const statusFieldName = meta.statusField?.name ?? "Status";
      const labelMap = new Map<string, IssueLabelCandidate>();
      const assigneeMap = new Map<string, IssueAssigneeCandidate>();
      let cursor: string | undefined = undefined;
      let truncated = false;

      for (let page = 0; page < CANDIDATES_MAX_PAGES; page += 1) {
        const batch: GitHubProjectsApi.GitHubProjectItemsPage = yield* gh.listItems(meta.scope, {
          after: cursor,
          first: LIST_PAGE_SIZE,
          statusFieldName,
        });
        for (const item of batch.items) {
          const content = item.content;
          if (content == null) continue;
          for (const user of content.assignees?.nodes ?? []) {
            if (user == null) continue;
            const key = user.login.toLowerCase();
            if (!assigneeMap.has(key)) {
              assigneeMap.set(key, {
                ...toActor(user),
                id: user.login,
              });
            }
          }
          if (content.__typename !== "DraftIssue") {
            for (const label of content.labels?.nodes ?? []) {
              if (label == null) continue;
              const key = label.name.toLowerCase();
              if (!labelMap.has(key)) {
                labelMap.set(key, {
                  name: label.name,
                  color: label.color ? `#${label.color.replace(/^#/, "")}` : null,
                  description: label.description ?? null,
                });
              }
            }
          }
        }
        if (batch.nextCursor === null) {
          truncated = false;
          break;
        }
        cursor = batch.nextCursor;
        truncated = true;
      }

      const needle = input.query?.trim().toLowerCase() ?? "";
      const filterMatch = (value: string | null | undefined) =>
        needle.length === 0 || (value?.toLowerCase().includes(needle) ?? false);

      return {
        labels: [...labelMap.values()].filter((label) => filterMatch(label.name)),
        assignees: [...assigneeMap.values()].filter(
          (person) => filterMatch(person.login) || filterMatch(person.name),
        ),
        truncated,
      };
    }),
  };

  return api;
});
