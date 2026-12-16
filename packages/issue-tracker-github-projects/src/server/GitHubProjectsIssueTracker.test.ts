import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";

import * as GitHubProjectsApi from "./GitHubProjectsApi.ts";
import * as GitHubProjectsIssueTracker from "./GitHubProjectsIssueTracker.ts";

const STORED: IssueTrackerCredential = {
  token: "ghp_stored_token",
  fields: {},
};

const ALICE = { login: "alice", name: "Alice Dev", avatarUrl: "https://avatars.test/alice" };
const BOB = { login: "bob", name: "Bob Ops", avatarUrl: "https://avatars.test/bob" };

const STATUS_FIELD = {
  __typename: "ProjectV2SingleSelectField",
  id: "PVTSSF_status",
  name: "Status",
  options: [
    { id: "opt_backlog", name: "Backlog", color: "GRAY" },
    { id: "opt_todo", name: "Todo", color: "BLUE" },
    { id: "opt_progress", name: "In Progress", color: "YELLOW" },
    { id: "opt_done", name: "Done", color: "GREEN" },
    { id: "opt_canceled", name: "Canceled", color: "RED" },
  ],
};

const PROJECT_META_DATA = {
  owner: {
    projectV2: {
      id: "PVT_proj1",
      number: 7,
      title: "Roadmap",
      url: "https://github.com/orgs/Harpia-Studio/projects/7",
      fields: {
        nodes: [{ __typename: "ProjectV2Field", id: "PVTF_title", name: "Title" }, STATUS_FIELD],
      },
    },
  },
};

const ISSUE_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_issue1",
  fullDatabaseId: "1001",
  createdAt: "2026-08-01T10:00:00Z",
  updatedAt: "2026-08-03T12:00:00Z",
  isArchived: false,
  project: { id: "PVT_proj1", number: 7 },
  fieldValueByName: {
    __typename: "ProjectV2ItemFieldSingleSelectValue",
    optionId: "opt_progress",
    name: "In Progress",
    color: "YELLOW",
  },
  content: {
    __typename: "Issue",
    id: "I_issue1",
    number: 42,
    title: "Add GitHub Projects support",
    body: "Support Projects v2 boards.",
    url: "https://github.com/Harpia-Studio/harpia/issues/42",
    state: "OPEN",
    stateReason: null,
    createdAt: "2026-08-01T10:00:00Z",
    updatedAt: "2026-08-03T12:00:00Z",
    closedAt: null,
    viewerCanUpdate: true,
    viewerCanClose: true,
    viewerCanReopen: false,
    author: ALICE,
    assignees: { nodes: [BOB] },
    labels: { nodes: [{ name: "enhancement", color: "a2eeef" }] },
    repository: { nameWithOwner: "Harpia-Studio/harpia" },
    comments: {
      totalCount: 2,
      pageInfo: { hasPreviousPage: true, startCursor: "cur_prev_1" },
      nodes: [
        {
          id: "IC_2",
          body: "Looks good",
          createdAt: "2026-08-03T11:00:00Z",
          url: "https://github.com/Harpia-Studio/harpia/issues/42#issuecomment-2",
          author: BOB,
        },
      ],
    },
    closedByPullRequestsReferences: {
      nodes: [
        {
          number: 99,
          title: "feat: github projects",
          url: "https://github.com/Harpia-Studio/harpia/pull/99",
          state: "OPEN",
          isDraft: false,
          repository: { nameWithOwner: "Harpia-Studio/harpia" },
        },
      ],
    },
  },
};

const DRAFT_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_draft2",
  fullDatabaseId: "2002",
  createdAt: "2026-08-02T09:00:00Z",
  updatedAt: "2026-08-02T09:00:00Z",
  isArchived: false,
  project: { id: "PVT_proj1", number: 7 },
  fieldValueByName: {
    __typename: "ProjectV2ItemFieldSingleSelectValue",
    optionId: "opt_todo",
    name: "Todo",
    color: "BLUE",
  },
  content: {
    __typename: "DraftIssue",
    id: "DI_draft2",
    title: "Draft backlog task",
    body: "Unconverted draft body",
    createdAt: "2026-08-02T09:00:00Z",
    updatedAt: "2026-08-02T09:00:00Z",
    creator: ALICE,
    assignees: { nodes: [ALICE] },
  },
};

const PR_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_pr3",
  fullDatabaseId: "3003",
  createdAt: "2026-08-01T08:00:00Z",
  updatedAt: "2026-08-04T15:00:00Z",
  isArchived: false,
  project: { id: "PVT_proj1", number: 7 },
  fieldValueByName: {
    __typename: "ProjectV2ItemFieldSingleSelectValue",
    optionId: "opt_done",
    name: "Done",
    color: "GREEN",
  },
  content: {
    __typename: "PullRequest",
    id: "PR_3",
    number: 15,
    title: "Fix sidebar scroll",
    body: "Scroll fix details",
    url: "https://github.com/Harpia-Studio/harpia/pull/15",
    state: "MERGED",
    createdAt: "2026-08-01T08:00:00Z",
    updatedAt: "2026-08-04T15:00:00Z",
    closedAt: "2026-08-04T15:00:00Z",
    isDraft: false,
    viewerCanUpdate: true,
    author: BOB,
    assignees: { nodes: [BOB] },
    labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
    repository: { nameWithOwner: "Harpia-Studio/harpia" },
    comments: { totalCount: 0, pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
  },
};

const ARCHIVED_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_archived",
  fullDatabaseId: "9999",
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
  isArchived: true,
  fieldValueByName: null,
  content: {
    __typename: "DraftIssue",
    id: "DI_archived",
    title: "Archived item",
    body: "",
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
    creator: ALICE,
    assignees: { nodes: [] },
  },
};

interface SeenGraphQL {
  readonly authorization: string | undefined;
  readonly userAgent: string | undefined;
  readonly query: string;
  readonly variables: Record<string, unknown>;
}

function fakeGitHub(
  handler: (seen: SeenGraphQL) => unknown,
  stored: IssueTrackerCredential | null = STORED,
) {
  const requests: SeenGraphQL[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const rawBody =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                query: string;
                variables?: Record<string, unknown>;
              })
            : { query: "", variables: {} };
        const seen: SeenGraphQL = {
          authorization: request.headers.authorization,
          userAgent: request.headers["user-agent"],
          query: rawBody.query,
          variables: rawBody.variables ?? {},
        };
        requests.push(seen);
        const answered = handler(seen);
        const response = answered instanceof Response ? answered : Response.json(answered);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  const tracker = GitHubProjectsIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<
            Pick<
              StandaloneIssueTrackerApi,
              | "create"
              | "comment"
              | "update"
              | "setState"
              | "getIssueSummaries"
              | "getIssueLink"
              | "listCandidates"
            >
          >,
    ),
    Effect.provide(GitHubProjectsApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = {
  cwd: "/w/harpia",
  host: GitHubProjectsIssueTracker.GITHUB_PROJECTS_HOST,
  scope: "orgs/Harpia-Studio/projects/7",
};

describe("GitHubProjectsIssueTracker", () => {
  it("parses GitHub Projects item URLs and rejects unrelated URLs", () => {
    expect(
      GitHubProjectsIssueTracker.parseGitHubProjectItemUrl(
        new URL("https://github.com/orgs/Harpia-Studio/projects/7/views/2?pane=issue&itemId=1001"),
      ),
    ).toEqual({
      host: "projects.github.com",
      scope: "orgs/Harpia-Studio/projects/7",
      key: "1001",
      workspace: "github.com",
    });

    expect(
      GitHubProjectsIssueTracker.parseGitHubProjectItemUrl(
        new URL("https://github.com/users/alice/projects/3?itemId=PVTI_draft2"),
      ),
    ).toEqual({
      host: "projects.github.com",
      scope: "users/alice/projects/3",
      key: "PVTI_draft2",
      workspace: "github.com",
    });

    expect(
      GitHubProjectsIssueTracker.parseGitHubProjectItemUrl(
        new URL("https://github.com/orgs/Harpia-Studio/projects/7"),
      ),
    ).toBeNull();
    expect(
      GitHubProjectsIssueTracker.parseGitHubProjectItemUrl(
        new URL("https://github.com/Harpia-Studio/harpia/issues/42"),
      ),
    ).toBeNull();
  });

  it.effect("probes credentials with blank owner, org fallback, and explicit owner", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeGitHub(({ query, variables }) => {
        if (query.includes("ProbeViewerAndOrgProjects")) {
          return {
            data: {
              viewer: {
                login: "alice",
                projectsV2: {
                  nodes: [
                    {
                      id: "PVT_u1",
                      number: 1,
                      title: "Personal",
                      closed: false,
                      url: "https://github.com/users/alice/projects/1",
                      owner: { __typename: "User", login: "alice" },
                    },
                    {
                      id: "PVT_closed",
                      number: 2,
                      title: "Old",
                      closed: true,
                      url: "https://github.com/users/alice/projects/2",
                      owner: { __typename: "User", login: "alice" },
                    },
                  ],
                },
                organizations: {
                  nodes: [
                    {
                      login: "Harpia-Studio",
                      projectsV2: {
                        nodes: [
                          {
                            id: "PVT_o7",
                            number: 7,
                            title: "Roadmap",
                            closed: false,
                            url: "https://github.com/orgs/Harpia-Studio/projects/7",
                            owner: { __typename: "Organization", login: "Harpia-Studio" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        if (query.includes("ProbeOwnerProjects")) {
          expect(variables["owner"]).toBe("Harpia-Studio");
          return {
            data: {
              viewer: { login: "alice" },
              organization: {
                login: "Harpia-Studio",
                projectsV2: {
                  nodes: [
                    {
                      id: "PVT_o7",
                      number: 7,
                      title: "Roadmap",
                      closed: false,
                      url: "https://github.com/orgs/Harpia-Studio/projects/7",
                      owner: { __typename: "Organization", login: "Harpia-Studio" },
                    },
                  ],
                },
              },
              user: null,
            },
            errors: [{ type: "NOT_FOUND", message: "Could not resolve to a User", path: ["user"] }],
          };
        }
        return { data: {} };
      }, null);

      const api = yield* tracker;
      const blankProbe = yield* api.probeCredential({ token: "ghp_abc", fields: {} });
      expect(blankProbe).toEqual({
        account: "alice",
        workspace: "github.com",
        scopes: [
          { key: "users/alice/projects/1", name: "alice / Personal (#1)" },
          { key: "orgs/Harpia-Studio/projects/7", name: "Harpia-Studio / Roadmap (#7)" },
        ],
      });
      expect(requests[0]?.authorization).toBe("Bearer ghp_abc");
      expect(requests[0]?.userAgent).toBe("harpia");

      const ownerProbe = yield* api.probeCredential({
        token: "ghp_abc",
        fields: { owner: "https://github.com/orgs/Harpia-Studio/" },
      });
      expect(ownerProbe).toEqual({
        account: "alice",
        workspace: "github.com",
        scopes: [{ key: "orgs/Harpia-Studio/projects/7", name: "Harpia-Studio / Roadmap (#7)" }],
      });
    }),
  );

  it.effect(
    "falls back to viewer-only projects when viewer.organizations fails on fine-grained PAT",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = fakeGitHub(({ query }) => {
          if (query.includes("ProbeViewerAndOrgProjects")) {
            return {
              data: null,
              errors: [
                {
                  type: "FORBIDDEN",
                  message: "Organization access denied",
                  path: ["viewer", "organizations"],
                },
              ],
            };
          }
          if (query.includes("ProbeViewerProjectsOnly")) {
            return {
              data: {
                viewer: {
                  login: "alice",
                  projectsV2: {
                    nodes: [
                      {
                        id: "PVT_u1",
                        number: 1,
                        title: "Personal",
                        closed: false,
                        url: "https://github.com/users/alice/projects/1",
                        owner: { __typename: "User", login: "alice" },
                      },
                    ],
                  },
                },
              },
            };
          }
          return { data: {} };
        }, null);

        const api = yield* tracker;
        const probe = yield* api.probeCredential({ token: "github_pat_fg", fields: {} });
        expect(probe.scopes).toEqual([
          { key: "users/alice/projects/1", name: "alice / Personal (#1)" },
        ]);
        expect(requests).toHaveLength(2);
      }),
  );

  it.effect("maps HTTP 401, 403 rate limit, 429, INSUFFICIENT_SCOPES, and NOT_FOUND errors", () =>
    Effect.gen(function* () {
      let mode: "401" | "403-rate" | "429" | "scopes" | "not-found" = "401";
      const { tracker } = fakeGitHub(() => {
        switch (mode) {
          case "401":
            return Response.json({ message: "Bad credentials" }, { status: 401 });
          case "403-rate":
            return Response.json(
              { message: "API rate limit exceeded" },
              {
                status: 403,
                headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
              },
            );
          case "429":
            return Response.json(
              { message: "Too many requests" },
              { status: 429, headers: { "retry-after": "60" } },
            );
          case "scopes":
            return {
              data: null,
              errors: [
                {
                  type: "INSUFFICIENT_SCOPES",
                  message: "Your token has not been granted the required scopes (read:project).",
                },
              ],
            };
          case "not-found":
            return {
              data: null,
              errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node." }],
            };
        }
      });

      const api = yield* tracker;

      mode = "401";
      const err401 = yield* api.getViewer({ cwd: target.cwd, host: target.host }).pipe(Effect.flip);
      expect(err401.reason).toBe("unauthenticated");

      mode = "403-rate";
      const err403 = yield* api.getViewer({ cwd: target.cwd, host: target.host }).pipe(Effect.flip);
      expect(err403.reason).toBe("rate-limited");
      expect(err403.retryAt).toBe(1_800_000_000_000);

      mode = "429";
      const err429 = yield* api.getViewer({ cwd: target.cwd, host: target.host }).pipe(Effect.flip);
      expect(err429.reason).toBe("rate-limited");
      expect(err429.retryAt).toBeDefined();

      mode = "scopes";
      const errScopes = yield* api
        .probeCredential({ token: "ghp_no_scope", fields: {} })
        .pipe(Effect.flip);
      expect(errScopes.reason).toBe("unauthenticated");
      expect(errScopes.detail).toContain("project");

      mode = "not-found";
      const errNotFound = yield* api
        .getViewer({ cwd: target.cwd, host: target.host })
        .pipe(Effect.flip);
      expect(errNotFound.reason).toBe("not-found");
    }),
  );

  it.effect("lists, filters, and sorts Issue, DraftIssue, and PullRequest items", () =>
    Effect.gen(function* () {
      const { tracker } = fakeGitHub(({ query }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("ListProjectItems")) {
          const items = [ISSUE_ITEM, DRAFT_ITEM, PR_ITEM, ARCHIVED_ITEM];
          return {
            data: {
              owner: {
                projectV2: {
                  items: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    edges: items.map((node, index) => ({ cursor: `cur_${index}`, node })),
                  },
                },
              },
            },
          };
        }
        return { data: {} };
      });

      const api = yield* tracker;

      const all = yield* api.listIssues({
        ...target,
        state: "all",
        involvement: "all",
        limit: 20,
        sort: "updated",
      });
      expect(all.items.map((item) => [item.key, item.displayKey, item.state.type])).toEqual([
        ["PVTI_pr3", "PR harpia#15", "completed"],
        ["PVTI_issue1", "harpia#42", "started"],
        ["PVTI_draft2", "DRAFT-2002", "unstarted"],
      ]);
      expect(all.items[1]?.url).toBe(
        "https://github.com/orgs/Harpia-Studio/projects/7?pane=issue&itemId=1001",
      );

      const openAssigned = yield* api.listIssues({
        ...target,
        state: "open",
        involvement: "assigned",
        viewer: "bob",
        labels: ["enhancement"],
        query: "projects",
        limit: 20,
        sort: "created",
      });
      expect(openAssigned.items.map((item) => item.key)).toEqual(["PVTI_issue1"]);
    }),
  );

  it.effect("reads item detail by node id and numeric fullDatabaseId, plus older comments", () =>
    Effect.gen(function* () {
      const { tracker } = fakeGitHub(({ query, variables }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("ViewerLogin")) return { data: { viewer: { login: "alice" } } };
        if (query.includes("ListProjectItems")) {
          const items = [ISSUE_ITEM, DRAFT_ITEM, PR_ITEM];
          return {
            data: {
              owner: {
                projectV2: {
                  items: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    edges: items.map((node, index) => ({ cursor: `cur_${index}`, node })),
                  },
                },
              },
            },
          };
        }
        if (query.includes("GetProjectItem")) {
          const id = variables["id"];
          const node =
            id === "PVTI_issue1"
              ? ISSUE_ITEM
              : id === "PVTI_draft2"
                ? DRAFT_ITEM
                : id === "PVTI_pr3"
                  ? PR_ITEM
                  : null;
          return { data: { node } };
        }
        if (query.includes("GetIssueComments")) {
          expect(variables["id"]).toBe("I_issue1");
          expect(variables["cursor"]).toBe("cur_prev_1");
          return {
            data: {
              node: {
                __typename: "Issue",
                comments: {
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                  nodes: [
                    {
                      id: "IC_1",
                      body: "First comment",
                      createdAt: "2026-08-01T12:00:00Z",
                      url: "https://github.com/Harpia-Studio/harpia/issues/42#issuecomment-1",
                      author: ALICE,
                    },
                  ],
                },
              },
            },
          };
        }
        return { data: {} };
      });

      const api = yield* tracker;

      const byNumeric = yield* api.getIssue({ ...target, key: "1001" });
      expect(byNumeric.key).toBe("PVTI_issue1");
      expect(byNumeric.displayKey).toBe("harpia#42");
      expect(byNumeric.viewer).toBe("alice");
      expect(byNumeric.viewerPermissions).toEqual({
        setState: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
      });
      expect(byNumeric.states.map((s) => [s.name, s.type, s.category])).toEqual([
        ["Backlog", "backlog", "open"],
        ["Todo", "unstarted", "open"],
        ["In Progress", "started", "open"],
        ["Done", "completed", "closed"],
        ["Canceled", "canceled", "closed"],
      ]);
      expect(byNumeric.linkedPullRequests).toEqual([
        {
          repository: "Harpia-Studio/harpia",
          number: 99,
          title: "feat: github projects",
          url: "https://github.com/Harpia-Studio/harpia/pull/99",
          state: "open",
          isDraft: false,
          closesIssue: true,
        },
      ]);
      expect(byNumeric.commentsCursor).toBe("cur_prev_1");

      const older = yield* api.getComments({
        ...target,
        key: "PVTI_issue1",
        cursor: "cur_prev_1",
      });
      expect(older.comments.map((c) => c.id)).toEqual(["IC_1"]);
      expect(older.nextCursor).toBeNull();

      const draft = yield* api.getIssue({ ...target, key: "PVTI_draft2" });
      expect(draft.viewerPermissions).toEqual({
        setState: true,
        edit: true,
        comment: false,
        labels: false,
        assignees: true,
      });

      const pr = yield* api.getIssue({ ...target, key: "PVTI_pr3" });
      expect(pr.viewerPermissions).toEqual({
        setState: true,
        edit: false,
        comment: true,
        labels: false,
        assignees: false,
      });

      const link = yield* api.getIssueLink({ ...target, key: "PVTI_draft2" });
      expect(link).toEqual({
        title: "Draft backlog task",
        displayKey: "DRAFT-2002",
        url: "https://github.com/orgs/Harpia-Studio/projects/7?pane=issue&itemId=2002",
      });

      const summaries = yield* api.getIssueSummaries({
        ...target,
        keys: ["PVTI_issue1", "PVTI_missing"],
      });
      expect(summaries.map((s) => s.key)).toEqual(["PVTI_issue1"]);
    }),
  );

  it.effect("sets status by name, state type, open/closed, and rejects unknown states", () =>
    Effect.gen(function* () {
      const updates: Array<Record<string, unknown>> = [];
      const { tracker } = fakeGitHub(({ query, variables }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("GetProjectItem")) return { data: { node: ISSUE_ITEM } };
        if (query.includes("UpdateItemStatus")) {
          updates.push(variables);
          return {
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_issue1" } } },
          };
        }
        return { data: {} };
      });

      const api = yield* tracker;
      yield* api.setState({ ...target, key: "PVTI_issue1", state: "done" });
      yield* api.setState({ ...target, key: "PVTI_issue1", state: "backlog" });
      yield* api.setState({ ...target, key: "PVTI_issue1", state: "closed" });
      yield* api.setState({ ...target, key: "PVTI_issue1", state: "open" });

      expect(updates.map((u) => u["optionId"])).toEqual([
        "opt_done",
        "opt_backlog",
        "opt_done",
        "opt_backlog",
      ]);

      const invalid = yield* api
        .setState({ ...target, key: "PVTI_issue1", state: "Nonexistent" })
        .pipe(Effect.flip);
      expect(invalid.reason).toBe("failed");
      expect(invalid.detail).toContain("Nonexistent");
    }),
  );

  it.effect("creates a DraftIssue with assignees and initial status", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeGitHub(({ query }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("ResolveUsers")) {
          return { data: { u0: { id: "U_bob", ...BOB } } };
        }
        if (query.includes("AddDraftIssue")) {
          return {
            data: {
              addProjectV2DraftIssue: {
                projectItem: { id: "PVTI_new9", fullDatabaseId: "9009" },
              },
            },
          };
        }
        if (query.includes("UpdateItemStatus")) {
          return {
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_new9" } } },
          };
        }
        return { data: {} };
      });

      const api = yield* tracker;
      const created = yield* api.create({
        ...target,
        title: "New roadmap item",
        body: "Details",
        labels: ["ignored-on-draft"],
        assignees: ["bob"],
        state: "In Progress",
      });
      expect(created).toEqual({
        key: "PVTI_new9",
        displayKey: "DRAFT-9009",
        url: "https://github.com/orgs/Harpia-Studio/projects/7?pane=issue&itemId=9009",
      });

      const addReq = requests.find((r) => r.query.includes("AddDraftIssue"));
      expect(addReq?.variables).toEqual({
        projectId: "PVT_proj1",
        title: "New roadmap item",
        body: "Details",
        assigneeIds: ["U_bob"],
      });
      const statusReq = requests.find((r) => r.query.includes("UpdateItemStatus"));
      expect(statusReq?.variables).toEqual({
        projectId: "PVT_proj1",
        itemId: "PVTI_new9",
        fieldId: "PVTSSF_status",
        optionId: "opt_progress",
      });
    }),
  );

  it.effect(
    "updates DraftIssue via DI_ id, updates Issue with labels/assignees, rejects PR edit and draft comment",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = fakeGitHub(({ query, variables }) => {
          if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
          if (query.includes("GetProjectItem")) {
            const id = variables["id"];
            const node =
              id === "PVTI_draft2"
                ? DRAFT_ITEM
                : id === "PVTI_issue1"
                  ? ISSUE_ITEM
                  : id === "PVTI_pr3"
                    ? PR_ITEM
                    : null;
            return { data: { node } };
          }
          if (query.includes("ResolveUsers")) {
            return { data: { u0: { id: "U_alice", ...ALICE } } };
          }
          if (query.includes("ResolveRepoLabels")) {
            return {
              data: {
                repository: {
                  labels: {
                    nodes: [{ id: "LA_bug", name: "bug", color: "d73a4a", description: null }],
                  },
                },
              },
            };
          }
          if (query.includes("UpdateDraftIssue")) {
            return { data: { updateProjectV2DraftIssue: { draftIssue: { id: "DI_draft2" } } } };
          }
          if (query.includes("UpdateIssue")) {
            return { data: { updateIssue: { issue: { id: "I_issue1" } } } };
          }
          if (query.includes("AddComment")) {
            return { data: { addComment: { commentEdge: { node: { id: "IC_new" } } } } };
          }
          return { data: {} };
        });

        const api = yield* tracker;

        yield* api.update({
          ...target,
          key: "PVTI_draft2",
          title: "Updated draft",
          body: "New body",
          assignees: ["alice"],
        });
        const draftUpdate = requests.find((r) => r.query.includes("UpdateDraftIssue"));
        expect(draftUpdate?.variables).toEqual({
          draftIssueId: "DI_draft2",
          title: "Updated draft",
          body: "New body",
          assigneeIds: ["U_alice"],
        });

        yield* api.update({
          ...target,
          key: "PVTI_issue1",
          title: "Updated issue",
          labels: ["bug"],
          assignees: ["alice"],
        });
        const issueUpdate = requests.find((r) => r.query.includes("UpdateIssue"));
        expect(issueUpdate?.variables).toEqual({
          id: "I_issue1",
          title: "Updated issue",
          labelIds: ["LA_bug"],
          assigneeIds: ["U_alice"],
        });

        const prEdit = yield* api
          .update({ ...target, key: "PVTI_pr3", title: "Nope" })
          .pipe(Effect.flip);
        expect(prEdit.reason).toBe("failed");

        yield* api.comment({ ...target, key: "PVTI_issue1", body: "Great work" });
        const commentReq = requests.find((r) => r.query.includes("AddComment"));
        expect(commentReq?.variables).toEqual({ subjectId: "I_issue1", body: "Great work" });

        const draftComment = yield* api
          .comment({ ...target, key: "PVTI_draft2", body: "Cannot comment" })
          .pipe(Effect.flip);
        expect(draftComment.reason).toBe("failed");
      }),
  );

  it.effect("aggregates unique labels and assignees for listCandidates", () =>
    Effect.gen(function* () {
      const { tracker } = fakeGitHub(({ query }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("ListProjectItems")) {
          const items = [ISSUE_ITEM, DRAFT_ITEM, PR_ITEM];
          return {
            data: {
              owner: {
                projectV2: {
                  items: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    edges: items.map((node, index) => ({ cursor: `cur_${index}`, node })),
                  },
                },
              },
            },
          };
        }
        return { data: {} };
      });

      const api = yield* tracker;
      const all = yield* api.listCandidates({ ...target });
      expect(all.labels.map((l) => l.name)).toEqual(["enhancement", "bug"]);
      expect(all.assignees.map((a) => a.login)).toEqual(["bob", "alice"]);
      expect(all.truncated).toBe(false);

      const filtered = yield* api.listCandidates({ ...target, query: "ali" });
      expect(filtered.assignees.map((a) => a.login)).toEqual(["alice"]);
      expect(filtered.labels).toEqual([]);
    }),
  );

  it.effect(
    "paginates mid-batch without dropping items when limit is smaller than batch size",
    () =>
      Effect.gen(function* () {
        const allItems = [ISSUE_ITEM, DRAFT_ITEM, PR_ITEM];
        const { tracker } = fakeGitHub(({ query, variables }) => {
          if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
          if (query.includes("ListProjectItems")) {
            const after = variables["after"] as string | null;
            const start = after === null ? 0 : Number(after.replace("cur_", "")) + 1;
            const slice = allItems.slice(start);
            return {
              data: {
                owner: {
                  projectV2: {
                    items: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      edges: slice.map((node, offset) => ({
                        cursor: `cur_${start + offset}`,
                        node,
                      })),
                    },
                  },
                },
              },
            };
          }
          return { data: {} };
        });

        const api = yield* tracker;
        const page1 = yield* api.listIssues({
          ...target,
          state: "all",
          involvement: "all",
          limit: 2,
          sort: "updated",
        });
        expect(page1.items.map((item) => item.key)).toEqual(["PVTI_issue1", "PVTI_draft2"]);
        expect(page1.nextCursor).toBe("cur_1");

        const page2 = yield* api.listIssues({
          ...target,
          state: "all",
          involvement: "all",
          limit: 2,
          sort: "updated",
          cursor: page1.nextCursor ?? undefined,
        });
        expect(page2.items.map((item) => item.key)).toEqual(["PVTI_pr3"]);
        expect(page2.nextCursor).toBeNull();
      }),
  );

  it.effect("rejects items from another project and non-ProjectV2Item nodes as not-found", () =>
    Effect.gen(function* () {
      const { tracker } = fakeGitHub(({ query, variables }) => {
        if (query.includes("GetProjectMeta")) return { data: PROJECT_META_DATA };
        if (query.includes("GetProjectItem")) {
          if (variables["id"] === "PVTI_other_project") {
            return {
              data: {
                node: {
                  ...ISSUE_ITEM,
                  id: "PVTI_other_project",
                  project: { id: "PVT_different", number: 99 },
                },
              },
            };
          }
          if (variables["id"] === "I_raw_issue") {
            return { data: { node: { __typename: "Issue" } } };
          }
        }
        return { data: { node: null } };
      });

      const api = yield* tracker;
      const wrongProject = yield* Effect.flip(
        api.getIssue({ ...target, key: "PVTI_other_project" }),
      );
      expect(wrongProject.reason).toBe("not-found");

      const wrongType = yield* Effect.flip(api.getIssue({ ...target, key: "I_raw_issue" }));
      expect(wrongType.reason).toBe("not-found");
    }),
  );

  it.effect(
    "preserves viewer projects on fine-grained PAT FORBIDDEN org error and surfaces FORBIDDEN on explicit owner",
    () =>
      Effect.gen(function* () {
        const { tracker } = fakeGitHub(({ query }) => {
          if (query.includes("ProbeViewerAndOrgProjects")) {
            return {
              data: {
                viewer: {
                  login: "alice",
                  projectsV2: {
                    nodes: [
                      {
                        id: "PVT_u1",
                        number: 2,
                        title: "Personal Board",
                        closed: false,
                        url: "https://github.com/users/alice/projects/2",
                        owner: { __typename: "User", login: "alice" },
                      },
                    ],
                  },
                  organizations: null,
                },
              },
              errors: [
                {
                  type: "FORBIDDEN",
                  message: "Resource not accessible by personal access token",
                  path: ["viewer", "organizations"],
                },
              ],
            };
          }
          if (query.includes("ProbeOwnerProjects")) {
            return {
              data: { viewer: { login: "alice" }, organization: null, user: null },
              errors: [
                {
                  type: "FORBIDDEN",
                  message: "Resource not accessible by personal access token",
                  path: ["organization"],
                },
                {
                  type: "NOT_FOUND",
                  message: "Could not resolve to a User with the login of 'Harpia-Studio'.",
                  path: ["user"],
                },
              ],
            };
          }
          return { data: {} };
        });

        const api = yield* tracker;
        const blankOwner = yield* api.probeCredential({ token: "github_pat_fg", fields: {} });
        expect(blankOwner.scopes.map((s) => s.key)).toEqual(["users/alice/projects/2"]);

        const explicitOwnerErr = yield* Effect.flip(
          api.probeCredential({ token: "github_pat_fg", fields: { owner: "Harpia-Studio" } }),
        );
        expect(explicitOwnerErr.reason).toBe("unauthenticated");
      }),
  );
});
