import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { IssueTrackerKind } from "@harpia/contracts";
import type { StandaloneIssueTrackerApi } from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";

import * as LinearApi from "./LinearApi.ts";
import * as LinearIssueTracker from "./LinearIssueTracker.ts";

const user = (id: string, displayName: string) => ({
  id,
  name: displayName,
  displayName,
  email: `${displayName}@acme.test`,
  avatarUrl: null,
});
const JULIUS = user("usr_julius", "julius");
const THEO = user("usr_theo", "theo");

const state = (name: string, type: string, position = 0, color = "#95a2b3") => ({
  id: `st_${name.toLowerCase().replaceAll(" ", "-")}`,
  name,
  type,
  color,
  position,
});

const issue = (
  identifier: string,
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  id: `iss_${identifier}`,
  identifier,
  number: Number(identifier.split("-")[1]),
  title: `Issue ${identifier}`,
  url: `https://linear.app/acme/issue/${identifier}`,
  priority: 0,
  dueDate: null,
  estimate: null,
  description: "body",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-02T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  state: state("In Progress", "started"),
  // The detail query also asks for the team's workflow; a listing ignores it.
  team: {
    key: identifier.split("-")[0],
    states: {
      nodes: [
        state("Canceled", "canceled", 3),
        state("Done", "completed", 2),
        state("In Progress", "started", 1),
        state("Todo", "unstarted", 0),
      ],
    },
  },
  creator: JULIUS,
  botActor: null,
  assignee: THEO,
  labels: { nodes: [{ id: "lbl_bug", name: "Bug", color: "#f00" }] },
  // The detail query's own read of every label; a listing ignores it.
  allLabels: { nodes: [{ id: "lbl_bug", name: "Bug", color: "#f00" }] },
  ...overrides,
});

/** An issue as the detail query answers it, with nothing hanging off it. */
const bareDetail = (identifier: string) =>
  issue(identifier, {
    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    reactions: [],
    attachments: { nodes: [] },
    history: { nodes: [] },
  });

/** Answers each GraphQL document by its operation name, the way Linear would. */
function fakeLinear(
  answers: Record<string, (variables: Record<string, unknown>) => unknown>,
  stored: string | null = "lin_api_stored",
  beforeAnswer?: (operation: string) => Effect.Effect<void>,
) {
  const requests: Array<{
    readonly authorization: string | undefined;
    readonly operation: string;
    readonly query: string;
  }> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const body = request.body;
        const text =
          body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : String(body._tag);
        const parsed = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
        const operation = /^(?:query|mutation) (\w+)/.exec(parsed.query)?.[1] ?? "?";
        requests.push({
          authorization: request.headers.authorization,
          operation,
          query: parsed.query,
        });
        if (beforeAnswer !== undefined) yield* beforeAnswer(operation);
        const answer = answers[operation];
        const answered = answer?.(parsed.variables);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? new Response(
                  JSON.stringify({ errors: [{ message: `No answer for ${operation}` }] }),
                  {
                    status: 400,
                    headers: { "content-type": "application/json" },
                  },
                )
              : new Response(JSON.stringify({ data: answered }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () =>
          Effect.succeed(
            Option.map(Option.fromNullishOr(stored), (token) => ({ token, fields: {} })),
          ),
      },
    }),
  );
  // Every optional write is implemented here; the type says so for the calls below.
  const tracker = LinearIssueTracker.make.pipe(
    Effect.map((api) => api as Required<StandaloneIssueTrackerApi>),
    Effect.provide(LinearApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "linear.app", scope: "ENG" };

describe("LinearIssueTracker", () => {
  it.effect("parses Linear issue links with their workspace and team", () =>
    Effect.gen(function* () {
      const api = yield* fakeLinear({}).tracker;
      for (const suffix of ["", "/issue-title", "/old-title?view=all#comment"]) {
        expect(api.parseIssueUrl(new URL(`https://linear.app/acme/issue/ENG-1${suffix}`))).toEqual({
          host: "linear.app",
          workspace: "acme",
          scope: "ENG",
          key: "ENG-1",
        });
      }
      expect(
        api.parseIssueUrl(new URL("https://linear.app/other-workspace/issue/ENG-1")),
      ).toMatchObject({
        workspace: "other-workspace",
        key: "ENG-1",
      });
      for (const url of [
        "http://linear.app/acme/issue/ENG-1",
        "https://example.com/acme/issue/ENG-1",
        "https://linear.app.example.com/acme/issue/ENG-1",
        "https://linear.app:444/acme/issue/ENG-1",
        "https://linear.app/acme/team/ENG-1",
        "https://linear.app//issue/ENG-1",
        "https://linear.app/acme/issue/",
        "https://linear.app/acme/issue/ENG-0",
        "https://linear.app/acme/issue/eng-1",
        "https://linear.app/acme/issue/ENG-1extra",
      ]) {
        expect(api.parseIssueUrl(new URL(url)), url).toBeNull();
      }
    }),
  );

  it.effect("lists a team's issues as summaries keyed by identifier", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeLinear({
        HarpiaViewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        HarpiaIssues: (variables) => {
          expect(variables.filter).toMatchObject({
            team: { key: { eq: "ENG" } },
            state: { type: { nin: ["completed", "canceled", "duplicate"] } },
            // "Assigned to me" survives an assignee filter: both must hold.
            assignee: { displayName: { eq: "julius" } },
            and: [
              { assignee: { displayName: { eq: "theo" } } },
              { labels: { some: { name: { eq: "Bug" } } } },
            ],
          });
          expect(variables.orderBy).toBe("createdAt");
          return {
            issues: {
              nodes: [
                issue("ENG-2", {
                  state: state("Done", "completed"),
                  completedAt: "2026-07-03T00:00:00.000Z",
                }),
                issue("ENG-1"),
              ],
              pageInfo: { hasNextPage: true, endCursor: "cur_2" },
            },
          };
        },
      });
      const api = yield* tracker;
      expect(api.kind).toBe(IssueTrackerKind.make("linear"));
      expect(api.standalone).toMatchObject({ host: "linear.app", scopeNoun: "team" });

      const page = yield* api.listIssues({
        ...target,
        state: "open",
        involvement: "assigned",
        viewer: "julius",
        labels: ["Bug"],
        assignee: "theo",
        sort: "created",
        limit: 50,
      });
      expect(page.nextCursor).toBe("cur_2");
      expect(page.items.map((item) => [item.key, item.displayKey, item.state])).toEqual([
        [
          "ENG-2",
          "ENG-2",
          {
            category: "closed",
            name: "Done",
            type: "completed",
            color: "#95a2b3",
            closeReason: "completed",
          },
        ],
        [
          "ENG-1",
          "ENG-1",
          { category: "open", name: "In Progress", type: "started", color: "#95a2b3" },
        ],
      ]);
      // A listing carries no comment totals, whatever the row's position.
      expect(page.items.map((item) => item.commentCount)).toEqual([0, 0]);
      expect(page.items[0]).toMatchObject({
        closedAt: "2026-07-03T00:00:00.000Z",
        author: { login: "julius", name: "julius" },
        assignees: [{ login: "theo", name: "theo" }],
        labels: [{ name: "Bug", color: "#f00" }],
      });
      // The stored key goes in as-is, not as a bearer token.
      expect(requests.map((request) => request.authorization)).toEqual(["lin_api_stored"]);
      // Rows never show a body, so the listing leaves descriptions to the detail query.
      expect(requests[0]?.query).not.toMatch(/\bdescription\b/);

      // Linear's reset header is an absolute time in epoch milliseconds.
      const resetAt = 4_102_444_800_000;
      const limited = fakeLinear({
        HarpiaIssues: () =>
          new Response(JSON.stringify({ errors: [{ message: "Rate limited" }] }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-requests-reset": String(resetAt),
            },
          }),
      });
      const refused = yield* Effect.flip(
        (yield* limited.tracker).listIssues({
          ...target,
          state: "open",
          involvement: "all",
          sort: "updated",
          limit: 50,
        }),
      );
      expect([refused.reason, refused.retryAt]).toEqual(["rate-limited", resetAt]);
    }),
  );

  it.effect("reads an issue with its comments, reactions, history and linked pull requests", () =>
    Effect.gen(function* () {
      const { tracker } = fakeLinear({
        HarpiaViewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        HarpiaIssue: () => ({
          issue: issue("ENG-7", {
            comments: {
              nodes: [
                {
                  id: "cmt_1",
                  body: "hi",
                  createdAt: "2026-07-02T01:00:00.000Z",
                  url: "https://linear.app/acme/issue/ENG-7#comment-cmt_1",
                  user: THEO,
                  botActor: null,
                  reactions: [{ id: "r1", emoji: "+1", user: JULIUS }],
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "cmt_cur" },
            },
            reactions: [
              { id: "r2", emoji: "🚀", user: THEO },
              { id: "r3", emoji: "rocket", user: JULIUS },
              { id: "r4", emoji: "🤷", user: THEO },
            ],
            attachments: {
              nodes: [
                {
                  url: "https://github.com/acme/web/pull/12",
                  title: "Fix it",
                  sourceType: "github",
                  metadata: { status: "merged" },
                },
                { url: "https://example.test/doc", title: "Doc", sourceType: null, metadata: {} },
              ],
            },
            history: {
              nodes: [
                {
                  id: "h1",
                  createdAt: "2026-07-01T01:00:00.000Z",
                  // An integration acted: Linear names it beside an empty user.
                  actor: null,
                  botActor: { name: "GitHub", userDisplayName: null, avatarUrl: null },
                  fromState: state("Todo", "unstarted"),
                  toState: state("Done", "completed"),
                  fromAssignee: null,
                  toAssignee: JULIUS,
                  addedLabels: [{ id: "lbl_bug", name: "Bug", color: "#f00" }],
                  removedLabels: null,
                  fromTitle: null,
                  toTitle: null,
                },
              ],
            },
          }),
        }),
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "eng-7" });
      expect(detail.viewer).toBe("julius");
      expect(detail.body).toBe("body");
      expect((yield* api.probeCredential({ token: "token", fields: {} })).workspace).toBe("acme");
      // The team's own workflow, in Linear's order, with the category each state falls in.
      expect(detail.states.map((entry) => [entry.name, entry.category])).toEqual([
        ["Todo", "open"],
        ["In Progress", "open"],
        ["Done", "closed"],
        ["Canceled", "closed"],
      ]);
      expect(detail.commentsCursor).toBe("cmt_cur");
      expect(detail.comments[0]?.reactions).toEqual([
        { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      ]);
      // Grouped per emoji, the viewer left out of the names; an emoji outside the vocabulary is dropped.
      expect(detail.reactions).toEqual([
        { content: "rocket", count: 2, actors: ["theo"], viewerHasReacted: true },
      ]);
      expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
        ["closed", "Done"],
        ["labeled", "Bug"],
        ["assigned", "julius"],
      ]);
      expect(detail.events[0]?.actor).toEqual({
        isBot: true,
        login: "GitHub",
        name: "GitHub",
        avatarUrl: null,
      });
      expect(detail.linkedPullRequests).toEqual([
        expect.objectContaining({ repository: "acme/web", number: 12, state: "merged" }),
      ]);

      const missing = yield* Effect.flip(api.getIssue({ ...target, key: "123" }));
      expect(missing.reason).toBe("not-found");
    }),
  );

  it.effect("reads every label before the label picker replaces the issue's labels", () =>
    Effect.gen(function* () {
      const labels = Array.from({ length: 51 }, (_, index) => ({
        id: `label_${index}`,
        name: `Label ${index}`,
        color: "#f00",
      }));
      const pageInfo = { hasNextPage: false, endCursor: null };
      const updates: Array<unknown> = [];
      const { tracker } = fakeLinear({
        HarpiaViewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        HarpiaIssue: () => ({
          issue: {
            ...bareDetail("ENG-7"),
            labels: { nodes: labels.slice(0, 50) },
            allLabels: { nodes: labels },
          },
        }),
        HarpiaTeam: () => ({
          teams: {
            nodes: [
              {
                id: "team_eng",
                key: "ENG",
                name: "Engineering",
                states: { nodes: [], pageInfo },
                labels: {
                  nodes: labels.map((label) => ({ ...label, description: null })),
                  pageInfo,
                },
                members: { nodes: [], pageInfo },
                templates: { nodes: [] },
              },
            ],
          },
          issueLabels: { nodes: [], pageInfo },
        }),
        HarpiaIssueUpdate: (variables) => {
          updates.push(variables.input);
          return { issueUpdate: { success: true } };
        },
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "ENG-7" });
      // Both clients remove a picked label from the names in the issue detail, then replace all labels.
      yield* api.update({
        ...target,
        key: "ENG-7",
        labels: detail.labels
          .filter((label) => label.name !== "Label 0")
          .map((label) => label.name),
      });
      expect(updates).toEqual([{ labelIds: labels.slice(1).map((label) => label.id) }]);
    }),
  );

  it.effect("closes through the team's completed state, without a key or outside the team", () =>
    Effect.gen(function* () {
      const updates: Array<Record<string, unknown>> = [];
      const { tracker } = fakeLinear(
        {
          HarpiaTeam: () => ({
            teams: {
              nodes: [
                {
                  id: "team_eng",
                  key: "ENG",
                  name: "Engineering",
                  states: {
                    nodes: [
                      state("Canceled", "canceled", 3),
                      state("Done", "completed", 2),
                      state("Todo", "unstarted", 1),
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  members: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  templates: { nodes: [] },
                },
              ],
            },
            issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          }),
          HarpiaIssueUpdate: (variables) => {
            updates.push(variables);
            return { issueUpdate: { success: true } };
          },
        },
        null,
      );
      const api = yield* tracker;
      const unauthenticated = yield* Effect.flip(
        api.setState({ ...target, key: "ENG-1", state: "Done" }),
      );
      expect(unauthenticated.reason).toBe("unauthenticated");

      const connected = fakeLinear({
        HarpiaTeam: () => ({
          teams: {
            nodes: [
              {
                id: "team_eng",
                key: "ENG",
                name: "Engineering",
                states: {
                  nodes: [
                    state("Canceled", "canceled", 3),
                    state("Done", "completed", 2),
                    state("Todo", "unstarted", 1),
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                members: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                templates: { nodes: [] },
              },
            ],
          },
          issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        }),
        HarpiaIssue: (variables) => ({ issue: bareDetail(String(variables.id)) }),
        HarpiaIssueUpdate: (variables) => {
          updates.push(variables);
          return { issueUpdate: { success: true } };
        },
      });
      const live = yield* connected.tracker;
      // An identifier from another team resolves in Linear, so the team is checked before writing.
      const foreign = yield* Effect.flip(live.setState({ ...target, key: "OPS-3", state: "Done" }));
      expect(foreign.detail).toContain("OPS");
      // A move names one of the team's own states; nothing is asked for as "open" or "closed".
      yield* live.setState({ ...target, key: "ENG-1", state: "Canceled" });
      yield* live.setState({ ...target, key: "ENG-1", state: "Todo" });
      const unknown = yield* Effect.flip(
        live.setState({ ...target, key: "ENG-1", state: "closed" }),
      );
      expect(unknown.detail).toContain('no "closed" state');
      expect(updates.map((update) => update.input)).toEqual([
        { stateId: "st_canceled" },
        { stateId: "st_todo" },
      ]);
    }),
  );

  it.effect("uploads binary bytes via Linear fileUpload + signed PUT without leaking auth", () =>
    Effect.gen(function* () {
      const seenRequests: Array<{
        readonly method: string;
        readonly url: string;
        readonly authorization: string | undefined;
        readonly contentType: string | undefined;
        readonly customHeader: string | undefined;
        readonly bodyLength: number;
      }> = [];
      let putStatus = 200;

      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const bodyLen = request.body._tag === "Uint8Array" ? request.body.body.byteLength : 0;
          seenRequests.push({
            method: request.method,
            url: request.url,
            authorization: request.headers.authorization,
            contentType: request.headers["content-type"],
            customHeader: request.headers["x-amz-acl"],
            bodyLength: bodyLen,
          });
          if (request.method === "PUT") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(putStatus === 200 ? "" : "AccessDenied", { status: putStatus }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    fileUpload: {
                      success: true,
                      uploadFile: {
                        uploadUrl: "https://storage.linear.test/upload/signed-1",
                        assetUrl: "https://uploads.linear.app/ws/img-1.png",
                        filename: "org-id/uuid-1/uuid-2",
                        contentType: "image/png",
                        size: 4,
                        headers: [{ key: "x-amz-acl", value: "public-read" }],
                      },
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        }),
      );

      const host = Layer.succeed(IssueTrackerHost.IssueTrackerHost, {
        credentials: {
          get: () => Effect.succeedSome({ token: "lin_api_secret", fields: {} }),
        },
      });
      const linearApi = yield* LinearApi.LinearApi.pipe(
        Effect.provide(LinearApi.layer.pipe(Layer.provide(Layer.mergeAll(http, host)))),
      );

      const bytes = new Uint8Array([137, 80, 78, 71]);
      const uploaded = yield* linearApi.uploadFile({
        filename: "shot.png",
        contentType: "image/png",
        bytes,
      });

      expect(uploaded).toEqual({
        assetUrl: "https://uploads.linear.app/ws/img-1.png",
        filename: "shot.png",
        contentType: "image/png",
        size: 4,
      });
      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[0]?.authorization).toBe("lin_api_secret");
      expect(seenRequests[1]).toEqual({
        method: "PUT",
        url: "https://storage.linear.test/upload/signed-1",
        authorization: undefined,
        contentType: "image/png",
        customHeader: "public-read",
        bodyLength: 4,
      });

      putStatus = 403;
      const failed = yield* Effect.flip(
        linearApi.uploadFile({ filename: "shot.png", contentType: "image/png", bytes }),
      );
      expect(failed.reason).toBe("failed");
      expect(failed.detail).toContain("HTTP 403");
    }),
  );

  it.effect("executes arbitrary authenticated Linear GraphQL queries via linearApi.graphql", () =>
    Effect.gen(function* () {
      let mode: "ok" | "ratelimit" = "ok";
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          if (mode === "ratelimit") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    errors: [{ message: "Rate limited", extensions: { code: "RATELIMITED" } }],
                  }),
                  { status: 400, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }
          expect(request.headers.authorization).toBe("lin_api_secret");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: { webhooks: { nodes: [{ id: "wh_1", url: "https://example.test/hook" }] } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        }),
      );
      const host = Layer.succeed(IssueTrackerHost.IssueTrackerHost, {
        credentials: {
          get: () => Effect.succeedSome({ token: "lin_api_secret", fields: {} }),
        },
      });
      const linearApi = yield* LinearApi.LinearApi.pipe(
        Effect.provide(LinearApi.layer.pipe(Layer.provide(Layer.mergeAll(http, host)))),
      );

      const res = yield* linearApi.graphql({ query: "query { webhooks { nodes { id url } } }" });
      expect(res.errors).toEqual([]);
      expect(res.data).toEqual({
        webhooks: { nodes: [{ id: "wh_1", url: "https://example.test/hook" }] },
      });

      mode = "ratelimit";
      const limited = yield* Effect.flip(linearApi.graphql({ query: "query { viewer { id } }" }));
      expect(limited.reason).toBe("rate-limited");
    }),
  );

  it.effect("downloads authenticated files from uploads.linear.app and blocks other hosts", () =>
    Effect.gen(function* () {
      const seenRequests: Array<{
        readonly method: string;
        readonly url: string;
        readonly authorization: string | undefined;
      }> = [];
      let mode: "ok" | "disposition" | "unauth" | "not-found" | "ratelimit" = "ok";
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          seenRequests.push({
            method: request.method,
            url: request.url,
            authorization: request.headers.authorization,
          });
          if (mode === "unauth") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Unauthorized", { status: 401 })),
            );
          }
          if (mode === "not-found") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
            );
          }
          if (mode === "ratelimit") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("Too Many Requests", { status: 429 }),
              ),
            );
          }
          const headers: Record<string, string> = {
            "content-type": "image/png; charset=binary",
            "content-length": String(pngBytes.byteLength),
          };
          if (mode === "disposition") {
            headers["content-disposition"] = 'attachment; filename="email-screenshot.png"';
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(pngBytes, { status: 200, headers })),
          );
        }),
      );

      const host = Layer.succeed(IssueTrackerHost.IssueTrackerHost, {
        credentials: {
          get: () => Effect.succeedSome({ token: "lin_api_secret", fields: {} }),
        },
      });
      const linearApi = yield* LinearApi.LinearApi.pipe(
        Effect.provide(LinearApi.layer.pipe(Layer.provide(Layer.mergeAll(http, host)))),
      );

      // Rejects non-uploads.linear.app URLs before sending any HTTP request or leaking the token.
      for (const badUrl of [
        "https://evil.example.com/file.png",
        "https://uploads.linear.app.evil.com/file.png",
        "http://uploads.linear.app/ws/file.png",
        "https://user:pass@uploads.linear.app/ws/file.png",
        "https://uploads.linear.app:8443/ws/file.png",
        "not-a-url",
      ]) {
        const rejected = yield* Effect.flip(linearApi.downloadFile({ url: badUrl }));
        expect(rejected.reason).toBe("failed");
        expect(rejected.detail).toContain("uploads.linear.app");
      }
      expect(seenRequests).toHaveLength(0);

      // Downloads valid uploads.linear.app URL with Authorization header and infers extension.
      const downloaded = yield* linearApi.downloadFile({
        url: "https://uploads.linear.app/ws/abc-123",
      });
      expect(downloaded.url).toBe("https://uploads.linear.app/ws/abc-123");
      expect(downloaded.filename).toBe("abc-123.png");
      expect(downloaded.contentType).toBe("image/png");
      expect(downloaded.size).toBe(pngBytes.byteLength);
      expect(Array.from(downloaded.bytes)).toEqual(Array.from(pngBytes));
      expect(seenRequests[0]).toEqual({
        method: "GET",
        url: "https://uploads.linear.app/ws/abc-123",
        authorization: "lin_api_secret",
      });

      // Uses filename from Content-Disposition when present.
      mode = "disposition";
      const withDisposition = yield* linearApi.downloadFile({
        url: "https://uploads.linear.app/ws/opaque-id",
      });
      expect(withDisposition.filename).toBe("email-screenshot.png");

      // Enforces maxBytes limit.
      mode = "ok";
      const tooBig = yield* Effect.flip(
        linearApi.downloadFile({
          url: "https://uploads.linear.app/ws/abc-123",
          maxBytes: 4,
        }),
      );
      expect(tooBig.reason).toBe("failed");
      expect(tooBig.detail).toContain("exceeds");

      // Maps HTTP error statuses to IssueTrackerError reasons.
      mode = "unauth";
      expect(
        (yield* Effect.flip(linearApi.downloadFile({ url: "https://uploads.linear.app/ws/a" })))
          .reason,
      ).toBe("unauthenticated");

      mode = "not-found";
      expect(
        (yield* Effect.flip(linearApi.downloadFile({ url: "https://uploads.linear.app/ws/a" })))
          .reason,
      ).toBe("not-found");

      mode = "ratelimit";
      expect(
        (yield* Effect.flip(linearApi.downloadFile({ url: "https://uploads.linear.app/ws/a" })))
          .reason,
      ).toBe("rate-limited");
    }),
  );
});
