/**
 * GitHub Projects v2 over GitHub GraphQL v4, authenticated with the personal access token saved
 * in Settings.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { IssueTrackerKind, type IssueTrackerScope } from "@harpia/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";

export const KIND = IssueTrackerKind.make("github-projects");
const GRAPHQL_URL = "https://api.github.com/graphql";
const REQUEST_TIMEOUT = "30 seconds";
const NUMERIC_ID_SCAN_MAX_PAGES = 10;
const NUMERIC_ID_SCAN_PAGE_SIZE = 50;
const META_CACHE_MAX_SIZE = 64;
const MISSING_PROJECT_SCOPE_MESSAGE =
  "GitHub token lacks required project permissions. Grant the 'project' scope on a classic PAT, or Organization/User Projects permission on a fine-grained PAT.";

const DatabaseId = Schema.Union([Schema.String, Schema.Number]);

const ActorSchema = Schema.Struct({
  login: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
});
export type GitHubActor = typeof ActorSchema.Type;

const LabelSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

const CommentSchema = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(ActorSchema)),
});
export type GitHubComment = typeof CommentSchema.Type;

const CommentsConnectionSchema = Schema.Struct({
  totalCount: Schema.optional(Schema.Number),
  pageInfo: Schema.optional(
    Schema.Struct({
      hasPreviousPage: Schema.Boolean,
      startCursor: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  nodes: Schema.optional(Schema.Array(Schema.NullOr(CommentSchema))),
});

const LinkedPullRequestSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.optional(Schema.Boolean),
  repository: Schema.Struct({
    nameWithOwner: Schema.String,
  }),
});

const StatusFieldValueSchema = Schema.Struct({
  __typename: Schema.optional(Schema.String),
  optionId: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  color: Schema.optional(Schema.NullOr(Schema.String)),
});

const IssueContentSchema = Schema.Struct({
  __typename: Schema.Literal("Issue"),
  id: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.String,
  state: Schema.String,
  stateReason: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  viewerCanUpdate: Schema.optional(Schema.Boolean),
  viewerCanClose: Schema.optional(Schema.Boolean),
  viewerCanReopen: Schema.optional(Schema.Boolean),
  author: Schema.optional(Schema.NullOr(ActorSchema)),
  assignees: Schema.optional(Schema.Struct({ nodes: Schema.Array(Schema.NullOr(ActorSchema)) })),
  labels: Schema.optional(Schema.Struct({ nodes: Schema.Array(Schema.NullOr(LabelSchema)) })),
  repository: Schema.optional(Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String }))),
  comments: Schema.optional(CommentsConnectionSchema),
  closedByPullRequestsReferences: Schema.optional(
    Schema.Struct({ nodes: Schema.Array(Schema.NullOr(LinkedPullRequestSchema)) }),
  ),
});

const DraftIssueContentSchema = Schema.Struct({
  __typename: Schema.Literal("DraftIssue"),
  id: Schema.String,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  creator: Schema.optional(Schema.NullOr(ActorSchema)),
  assignees: Schema.optional(Schema.Struct({ nodes: Schema.Array(Schema.NullOr(ActorSchema)) })),
});

const PullRequestContentSchema = Schema.Struct({
  __typename: Schema.Literal("PullRequest"),
  id: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.String,
  state: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.Boolean),
  viewerCanUpdate: Schema.optional(Schema.Boolean),
  author: Schema.optional(Schema.NullOr(ActorSchema)),
  assignees: Schema.optional(Schema.Struct({ nodes: Schema.Array(Schema.NullOr(ActorSchema)) })),
  labels: Schema.optional(Schema.Struct({ nodes: Schema.Array(Schema.NullOr(LabelSchema)) })),
  repository: Schema.optional(Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String }))),
  comments: Schema.optional(CommentsConnectionSchema),
});

const ProjectItemContentSchema = Schema.Union([
  IssueContentSchema,
  DraftIssueContentSchema,
  PullRequestContentSchema,
]);
export type GitHubProjectItemContent = typeof ProjectItemContentSchema.Type;

const ProjectOwnerSchema = Schema.Struct({
  __typename: Schema.String,
  login: Schema.optional(Schema.String),
});

const ProjectSummarySchema = Schema.Struct({
  id: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  closed: Schema.Boolean,
  url: Schema.String,
  owner: Schema.optional(Schema.NullOr(ProjectOwnerSchema)),
});
type ProjectSummary = typeof ProjectSummarySchema.Type;

const ProjectItemSchema = Schema.Struct({
  __typename: Schema.optional(Schema.String),
  id: Schema.String,
  fullDatabaseId: Schema.optional(Schema.NullOr(DatabaseId)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  isArchived: Schema.optional(Schema.Boolean),
  fieldValueByName: Schema.optional(Schema.NullOr(StatusFieldValueSchema)),
  content: Schema.optional(Schema.NullOr(ProjectItemContentSchema)),
  project: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        number: Schema.Number,
        url: Schema.optional(Schema.String),
        owner: Schema.optional(Schema.NullOr(ProjectOwnerSchema)),
      }),
    ),
  ),
});
export type GitHubProjectItem = typeof ProjectItemSchema.Type;

const SingleSelectOptionSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
});
export type GitHubSingleSelectOption = typeof SingleSelectOptionSchema.Type;

const ProjectFieldSchema = Schema.Struct({
  __typename: Schema.String,
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(SingleSelectOptionSchema)),
});

export interface GitHubStatusField {
  readonly id: string;
  readonly name: string;
  readonly options: ReadonlyArray<GitHubSingleSelectOption>;
}

export interface GitHubProjectMeta {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly scope: string;
  readonly statusField: GitHubStatusField | null;
}

export interface GitHubProjectItemEdge {
  readonly cursor: string;
  readonly item: GitHubProjectItem;
}

export interface GitHubProjectItemsPage {
  readonly items: ReadonlyArray<GitHubProjectItem>;
  readonly edges: ReadonlyArray<GitHubProjectItemEdge>;
  readonly hasNextPage: boolean;
  readonly nextCursor: string | null;
}

interface ParsedProjectScope {
  readonly kind: "org" | "user";
  readonly owner: string;
  readonly number: number;
  readonly normalized: string;
}

const GraphQLErrorItemSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  message: Schema.String,
  path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
});
type GraphQLErrorItem = typeof GraphQLErrorItemSchema.Type;

const GraphQLResponseSchema = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optional(Schema.Array(GraphQLErrorItemSchema)),
});

const HttpErrorBodySchema = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optional(Schema.String),
  }),
);
const decodeHttpErrorBody = Schema.decodeUnknownOption(HttpErrorBodySchema);
const decodeProjectItem = Schema.decodeUnknownEffect(ProjectItemSchema);

const hashToken = (token: string) =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(token),
    );
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/** Parses `orgs/<login>/projects/<n>` or `users/<login>/projects/<n>`. */
function parseProjectScope(scope: string): ParsedProjectScope | null {
  const match = /^(orgs|users)\/([^/\s]+)\/projects\/([1-9]\d*)$/i.exec(scope.trim());
  if (match === null) return null;
  const prefix = match[1]!.toLowerCase();
  const owner = match[2]!;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return {
    kind: prefix === "orgs" ? "org" : "user",
    owner,
    number,
    normalized: `${prefix}/${owner}/projects/${number}`,
  };
}

/** Strips URL prefixes, `orgs/`/`users/`, `@`, and trailing path segments from an owner input. */
function normalizeOwner(raw: string): string {
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "");
  value = value.replace(/^\/+/, "");
  value = value.replace(/^(?:orgs|users)\//i, "");
  value = value.replace(/^@+/, "");
  value = value.replace(/\/.*$/, "");
  return value.trim();
}

function retryAtFromHeaders(
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined {
  const retryAfter = headers["retry-after"]?.trim() ?? "";
  if (/^\d+$/u.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (Number.isSafeInteger(seconds)) return now + seconds * 1_000;
  }
  const reset = headers["x-ratelimit-reset"]?.trim() ?? "";
  if (/^\d+$/u.test(reset)) {
    const epochSeconds = Number(reset);
    if (Number.isSafeInteger(epochSeconds)) return epochSeconds * 1_000;
  }
  return undefined;
}

function isScopeError(error: GraphQLErrorItem): boolean {
  if (error.type === "INSUFFICIENT_SCOPES") return true;
  const lower = error.message.toLowerCase();
  return (
    lower.includes("insufficient_scopes") ||
    (lower.includes("scope") && lower.includes("project")) ||
    lower.includes("read:project") ||
    lower.includes("resource not accessible by personal access token")
  );
}

function isRateLimitError(error: GraphQLErrorItem): boolean {
  if (error.type === "RATE_LIMITED") return true;
  return error.message.toLowerCase().includes("rate limit");
}

function isOrgScopedError(error: GraphQLErrorItem): boolean {
  return error.path !== undefined && error.path.includes("organizations");
}

function projectToScope(
  project: ProjectSummary,
  fallbackKind: "orgs" | "users",
  fallbackOwner: string,
): IssueTrackerScope | null {
  if (project.closed) return null;
  const ownerLogin = project.owner?.login?.trim() || fallbackOwner;
  if (!ownerLogin) return null;
  const prefix =
    project.owner?.__typename === "Organization"
      ? "orgs"
      : project.owner?.__typename === "User"
        ? "users"
        : fallbackKind;
  return {
    key: `${prefix}/${ownerLogin}/projects/${project.number}`,
    name: `${ownerLogin} / ${project.title} (#${project.number})`,
  };
}

const ITEM_LIST_FIELDS = `
  id
  fullDatabaseId
  createdAt
  updatedAt
  isArchived
  fieldValueByName(name: $statusFieldName) {
    __typename
    ... on ProjectV2ItemFieldSingleSelectValue {
      optionId
      name
      color
    }
  }
  content {
    __typename
    ... on Issue {
      id
      number
      title
      url
      state
      stateReason
      createdAt
      updatedAt
      closedAt
      author {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
      labels(first: 20) {
        nodes { name color }
      }
      repository { nameWithOwner }
      comments { totalCount }
    }
    ... on DraftIssue {
      id
      title
      body
      createdAt
      updatedAt
      creator {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
    }
    ... on PullRequest {
      id
      number
      title
      url
      state
      createdAt
      updatedAt
      closedAt
      isDraft
      author {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
      labels(first: 20) {
        nodes { name color }
      }
      repository { nameWithOwner }
      comments { totalCount }
    }
  }
`;

const ITEM_DETAIL_FIELDS = `
  __typename
  id
  fullDatabaseId
  createdAt
  updatedAt
  isArchived
  project {
    id
    number
    url
    owner {
      __typename
      ... on Organization { login }
      ... on User { login }
    }
  }
  fieldValueByName(name: $statusFieldName) {
    __typename
    ... on ProjectV2ItemFieldSingleSelectValue {
      optionId
      name
      color
    }
  }
  content {
    __typename
    ... on Issue {
      id
      number
      title
      body
      url
      state
      stateReason
      createdAt
      updatedAt
      closedAt
      viewerCanUpdate
      viewerCanClose
      viewerCanReopen
      author {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
      labels(first: 20) {
        nodes { name color }
      }
      repository { nameWithOwner }
      comments(last: 100) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes {
          id
          body
          createdAt
          url
          author {
            login
            avatarUrl
            ... on User { name }
          }
        }
      }
      closedByPullRequestsReferences(first: 20) {
        nodes {
          number
          title
          url
          state
          isDraft
          repository { nameWithOwner }
        }
      }
    }
    ... on DraftIssue {
      id
      title
      body
      createdAt
      updatedAt
      creator {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
    }
    ... on PullRequest {
      id
      number
      title
      body
      url
      state
      createdAt
      updatedAt
      closedAt
      isDraft
      viewerCanUpdate
      author {
        login
        avatarUrl
        ... on User { name }
      }
      assignees(first: 20) {
        nodes { login name avatarUrl }
      }
      labels(first: 20) {
        nodes { name color }
      }
      repository { nameWithOwner }
      comments(last: 100) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes {
          id
          body
          createdAt
          url
          author {
            login
            avatarUrl
            ... on User { name }
          }
        }
      }
    }
  }
`;

const PROJECT_NODE_FIELDS = `
  id
  number
  title
  closed
  url
  owner {
    __typename
    ... on Organization { login }
    ... on User { login }
  }
`;

export class GitHubProjectsApi extends Context.Service<
  GitHubProjectsApi,
  {
    readonly probe: (credential: IssueTrackerCredential) => Effect.Effect<
      {
        readonly account: string;
        readonly workspace: string;
        readonly scopes: ReadonlyArray<IssueTrackerScope>;
      },
      IssueTrackerError
    >;
    readonly viewer: () => Effect.Effect<string, IssueTrackerError>;
    readonly getProjectMeta: (
      scope: string,
      refresh?: boolean,
    ) => Effect.Effect<GitHubProjectMeta, IssueTrackerError>;
    readonly listItems: (
      scope: string,
      input: {
        readonly after?: string | undefined;
        readonly first: number;
        readonly statusFieldName?: string | undefined;
      },
    ) => Effect.Effect<GitHubProjectItemsPage, IssueTrackerError>;
    readonly getItem: (
      scope: string,
      key: string,
    ) => Effect.Effect<GitHubProjectItem, IssueTrackerError>;
    readonly getIssueComments: (
      issueId: string,
      cursor: string,
    ) => Effect.Effect<
      {
        readonly comments: ReadonlyArray<GitHubComment>;
        readonly nextCursor: string | null;
      },
      IssueTrackerError
    >;
    readonly addComment: (
      subjectId: string,
      body: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly addDraftIssue: (
      projectId: string,
      input: {
        readonly title: string;
        readonly body: string;
        readonly assigneeIds?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<
      { readonly id: string; readonly fullDatabaseId: string | null },
      IssueTrackerError
    >;
    readonly updateDraftIssue: (
      draftIssueId: string,
      input: {
        readonly title: string;
        readonly body?: string | undefined;
        readonly assigneeIds?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly updateIssue: (
      issueId: string,
      input: {
        readonly title?: string | undefined;
        readonly body?: string | undefined;
        readonly labelIds?: ReadonlyArray<string> | undefined;
        readonly assigneeIds?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly updateItemStatus: (
      projectId: string,
      itemId: string,
      fieldId: string,
      optionId: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly resolveRepoLabels: (
      owner: string,
      name: string,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly color: string | null;
        readonly description: string | null;
      }>,
      IssueTrackerError
    >;
    readonly resolveUsers: (logins: ReadonlyArray<string>) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly login: string;
        readonly name: string | null;
        readonly avatarUrl: string | null;
      }>,
      IssueTrackerError
    >;
  }
>()("@harpia/issue-tracker-github-projects/server/GitHubProjectsApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const metaCache = new Map<string, GitHubProjectMeta>();

  const requireCredential = (operation: string, override?: IssueTrackerCredential) => {
    if (override !== undefined) {
      const token = override.token.trim();
      return token.length === 0
        ? Effect.fail(fail(operation, "unauthenticated", "Enter a GitHub personal access token."))
        : Effect.succeed({ token, fields: override.fields });
    }
    return host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "GitHub Projects is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) =>
        credential.token.trim().length === 0
          ? Effect.fail(
              fail(
                operation,
                "unauthenticated",
                "GitHub Projects is not connected on this server.",
              ),
            )
          : Effect.succeed({ token: credential.token.trim(), fields: credential.fields }),
      ),
    );
  };

  const mapHttpRefusal = Effect.fn("GitHubProjectsApi.mapHttpRefusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeHttpErrorBody(body), {
      onNone: () => undefined,
      onSome: (parsed) => parsed.message?.trim() || undefined,
    });
    if (response.status === 401) {
      return yield* fail(
        operation,
        "unauthenticated",
        said ?? "GitHub rejected the personal access token.",
      );
    }
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers["x-ratelimit-remaining"] === "0" ||
          response.headers["retry-after"] !== undefined ||
          (said?.toLowerCase().includes("rate limit") ?? false)));
    if (rateLimited) {
      return yield* fail(operation, "rate-limited", said ?? "GitHub's rate limit was reached.", {
        retryAt: retryAtFromHeaders(response.headers, now),
      });
    }
    if (response.status === 403) {
      const lower = said?.toLowerCase() ?? "";
      if (lower.includes("scope") || lower.includes("project")) {
        return yield* fail(operation, "unauthenticated", MISSING_PROJECT_SCOPE_MESSAGE);
      }
      return yield* fail(
        operation,
        "failed",
        said ?? "This GitHub account is not allowed to do that.",
      );
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", said ?? "GitHub has nothing at that address.");
    }
    return yield* fail(operation, "failed", said ?? `GitHub returned HTTP ${response.status}.`);
  });

  const executeGraphQL = Effect.fn("GitHubProjectsApi.executeGraphQL")(function* <
    S extends Schema.Top,
  >(
    operation: string,
    schema: S,
    input: {
      readonly query: string;
      readonly variables?: Readonly<Record<string, unknown>> | undefined;
      readonly credential?: IssueTrackerCredential | undefined;
      readonly allowPartialErrors?: boolean | undefined;
    },
  ): Effect.fn.Return<
    { readonly data: S["Type"]; readonly errors: ReadonlyArray<GraphQLErrorItem> },
    IssueTrackerError,
    S["DecodingServices"]
  > {
    yield* Effect.annotateCurrentSpan({ "github_projects.operation": operation });
    const credential = yield* requireCredential(operation, input.credential);
    const request = HttpClientRequest.post(GRAPHQL_URL).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${credential.token}`),
      HttpClientRequest.setHeader("User-Agent", "harpia"),
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
      HttpClientRequest.bodyJsonUnsafe({
        query: input.query,
        ...(input.variables === undefined ? {} : { variables: input.variables }),
      }),
    );
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "GitHub could not be reached.", { cause });

    return yield* Effect.gen(function* () {
      const response = yield* httpClient.execute(request).pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* mapHttpRefusal(operation, response);
      }
      const envelope = yield* HttpClientResponse.schemaBodyJson(GraphQLResponseSchema)(
        response,
      ).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "GitHub returned an unexpected GraphQL response.", { cause }),
        ),
      );
      const errors = envelope.errors ?? [];
      if (errors.length > 0) {
        const rateErr = errors.find(isRateLimitError);
        if (rateErr !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          return yield* fail(operation, "rate-limited", rateErr.message, {
            retryAt: retryAtFromHeaders(response.headers, now),
          });
        }
        if (!input.allowPartialErrors || envelope.data == null) {
          const scopeErr = errors.find(isScopeError);
          if (scopeErr !== undefined) {
            return yield* fail(operation, "unauthenticated", MISSING_PROJECT_SCOPE_MESSAGE);
          }
          const notFound = errors.find((error) => error.type === "NOT_FOUND");
          if (notFound !== undefined) {
            return yield* fail(operation, "not-found", notFound.message);
          }
          return yield* fail(operation, "failed", errors[0]!.message);
        }
      }
      if (envelope.data == null) {
        return yield* fail(operation, "failed", "GitHub GraphQL response contained no data.");
      }
      const data = yield* Schema.decodeEffect(schema)(envelope.data).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "GitHub returned an unexpected GraphQL payload.", { cause }),
        ),
      );
      return { data, errors };
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  });

  const probe: GitHubProjectsApi["Service"]["probe"] = Effect.fn("GitHubProjectsApi.probe")(
    function* (credential) {
      const owner = normalizeOwner(credential.fields["owner"] ?? "");
      if (owner.length > 0) {
        const OwnerProbeSchema = Schema.Struct({
          viewer: Schema.Struct({ login: Schema.String }),
          organization: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                login: Schema.String,
                projectsV2: Schema.Struct({
                  nodes: Schema.Array(Schema.NullOr(ProjectSummarySchema)),
                }),
              }),
            ),
          ),
          user: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                login: Schema.String,
                projectsV2: Schema.Struct({
                  nodes: Schema.Array(Schema.NullOr(ProjectSummarySchema)),
                }),
              }),
            ),
          ),
        });
        const { data, errors } = yield* executeGraphQL("probe", OwnerProbeSchema, {
          credential,
          allowPartialErrors: true,
          query: `
            query ProbeOwnerProjects($owner: String!) {
              viewer { login }
              organization(login: $owner) {
                login
                projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
                  nodes { ${PROJECT_NODE_FIELDS} }
                }
              }
              user(login: $owner) {
                login
                projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
                  nodes { ${PROJECT_NODE_FIELDS} }
                }
              }
            }
          `,
          variables: { owner },
        });
        if (data.organization == null && data.user == null) {
          if (errors.length > 0 && errors.every((error) => error.type === "NOT_FOUND")) {
            return yield* fail(
              "probe",
              "not-found",
              `No GitHub organization or user "${owner}" was found.`,
            );
          }
          const scopeErr = errors.find(isScopeError);
          if (scopeErr !== undefined) {
            return yield* fail("probe", "unauthenticated", MISSING_PROJECT_SCOPE_MESSAGE);
          }
          const firstNonNotFound = errors.find((error) => error.type !== "NOT_FOUND") ?? errors[0];
          if (firstNonNotFound !== undefined) {
            return yield* fail("probe", "failed", firstNonNotFound.message);
          }
        }
        const byKey = new Map<string, IssueTrackerScope>();
        if (data.organization != null) {
          for (const node of data.organization.projectsV2.nodes) {
            if (node == null) continue;
            const scope = projectToScope(node, "orgs", data.organization.login);
            if (scope !== null) byKey.set(scope.key, scope);
          }
        }
        if (data.user != null) {
          for (const node of data.user.projectsV2.nodes) {
            if (node == null) continue;
            const scope = projectToScope(node, "users", data.user.login);
            if (scope !== null) byKey.set(scope.key, scope);
          }
        }
        return {
          account: data.viewer.login,
          workspace: "github.com",
          scopes: [...byKey.values()],
        };
      }

      const ViewerWithOrgsSchema = Schema.Struct({
        viewer: Schema.Struct({
          login: Schema.String,
          projectsV2: Schema.Struct({ nodes: Schema.Array(Schema.NullOr(ProjectSummarySchema)) }),
          organizations: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                nodes: Schema.Array(
                  Schema.NullOr(
                    Schema.Struct({
                      login: Schema.String,
                      projectsV2: Schema.Struct({
                        nodes: Schema.Array(Schema.NullOr(ProjectSummarySchema)),
                      }),
                    }),
                  ),
                ),
              }),
            ),
          ),
        }),
      });

      const ViewerOnlySchema = Schema.Struct({
        viewer: Schema.Struct({
          login: Schema.String,
          projectsV2: Schema.Struct({ nodes: Schema.Array(Schema.NullOr(ProjectSummarySchema)) }),
        }),
      });

      const withOrgs = yield* executeGraphQL("probe", ViewerWithOrgsSchema, {
        credential,
        allowPartialErrors: true,
        query: `
          query ProbeViewerAndOrgProjects {
            viewer {
              login
              projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
                nodes { ${PROJECT_NODE_FIELDS} }
              }
              organizations(first: 50) {
                nodes {
                  login
                  projectsV2(first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
                    nodes { ${PROJECT_NODE_FIELDS} }
                  }
                }
              }
            }
          }
        `,
      }).pipe(
        Effect.catchIf(
          (error) => error.reason === "failed" || error.reason === "unauthenticated",
          () =>
            executeGraphQL("probe", ViewerOnlySchema, {
              credential,
              query: `
                query ProbeViewerProjectsOnly {
                  viewer {
                    login
                    projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
                      nodes { ${PROJECT_NODE_FIELDS} }
                    }
                  }
                }
              `,
            }).pipe(
              Effect.map((result) => ({
                data: {
                  viewer: {
                    login: result.data.viewer.login,
                    projectsV2: result.data.viewer.projectsV2,
                    organizations: null,
                  },
                },
                errors: result.errors,
              })),
            ),
        ),
      );

      // If a partial error occurred outside organizations, fail with the appropriate reason.
      const nonOrgScopeError = withOrgs.errors.find(
        (error) => !isOrgScopedError(error) && isScopeError(error),
      );
      if (nonOrgScopeError !== undefined) {
        return yield* fail("probe", "unauthenticated", MISSING_PROJECT_SCOPE_MESSAGE);
      }
      const nonOrgError = withOrgs.errors.find((error) => !isOrgScopedError(error));
      if (nonOrgError !== undefined && withOrgs.data.viewer.projectsV2.nodes.length === 0) {
        return yield* fail("probe", "failed", nonOrgError.message);
      }

      const byKey = new Map<string, IssueTrackerScope>();
      for (const node of withOrgs.data.viewer.projectsV2.nodes) {
        if (node == null) continue;
        const scope = projectToScope(node, "users", withOrgs.data.viewer.login);
        if (scope !== null) byKey.set(scope.key, scope);
      }
      for (const org of withOrgs.data.viewer.organizations?.nodes ?? []) {
        if (org == null) continue;
        for (const node of org.projectsV2.nodes) {
          if (node == null) continue;
          const scope = projectToScope(node, "orgs", org.login);
          if (scope !== null) byKey.set(scope.key, scope);
        }
      }
      return {
        account: withOrgs.data.viewer.login,
        workspace: "github.com",
        scopes: [...byKey.values()],
      };
    },
  );

  const viewer: GitHubProjectsApi["Service"]["viewer"] = Effect.fn("GitHubProjectsApi.viewer")(
    function* () {
      const { data } = yield* executeGraphQL(
        "viewer",
        Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }),
        { query: "query ViewerLogin { viewer { login } }" },
      );
      return data.viewer.login;
    },
  );

  const getProjectMeta: GitHubProjectsApi["Service"]["getProjectMeta"] = Effect.fn(
    "GitHubProjectsApi.getProjectMeta",
  )(function* (scope, refresh) {
    const parsed = parseProjectScope(scope);
    if (parsed === null) {
      return yield* fail(
        "getProjectMeta",
        "not-found",
        `Invalid GitHub Project scope "${scope}". Expected orgs/<owner>/projects/<number> or users/<owner>/projects/<number>.`,
      );
    }
    const credential = yield* requireCredential("getProjectMeta");
    const tokenHash = yield* hashToken(credential.token);
    const cacheKey = `${tokenHash}:${parsed.normalized}`;
    if (refresh === true) {
      metaCache.delete(cacheKey);
    } else {
      const cached = metaCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }

    const ownerField = parsed.kind === "org" ? "organization" : "user";
    const ProjectMetaSchema = Schema.Struct({
      owner: Schema.NullOr(
        Schema.Struct({
          projectV2: Schema.NullOr(
            Schema.Struct({
              id: Schema.String,
              number: Schema.Number,
              title: Schema.String,
              url: Schema.String,
              fields: Schema.Struct({
                nodes: Schema.Array(Schema.NullOr(ProjectFieldSchema)),
              }),
            }),
          ),
        }),
      ),
    });

    const { data } = yield* executeGraphQL("getProjectMeta", ProjectMetaSchema, {
      credential,
      query: `
        query GetProjectMeta($owner: String!, $number: Int!) {
          owner: ${ownerField}(login: $owner) {
            projectV2(number: $number) {
              id
              number
              title
              url
              fields(first: 50) {
                nodes {
                  __typename
                  ... on ProjectV2SingleSelectField {
                    id
                    name
                    options { id name color }
                  }
                }
              }
            }
          }
        }
      `,
      variables: { owner: parsed.owner, number: parsed.number },
    });

    const project = data.owner?.projectV2;
    if (project == null) {
      return yield* fail(
        "getProjectMeta",
        "not-found",
        `GitHub Project ${parsed.normalized} was not found or is not accessible.`,
      );
    }

    const singleSelectFields = project.fields.nodes.flatMap((field): GitHubStatusField[] =>
      field !== null &&
      field.__typename === "ProjectV2SingleSelectField" &&
      field.id !== undefined &&
      field.name !== undefined
        ? [{ id: field.id, name: field.name, options: field.options ?? [] }]
        : [],
    );
    const statusField =
      singleSelectFields.find((field) => field.name.trim().toLowerCase() === "status") ??
      singleSelectFields[0] ??
      null;

    const meta: GitHubProjectMeta = {
      id: project.id,
      number: project.number,
      title: project.title,
      url: project.url,
      scope: parsed.normalized,
      statusField,
    };
    if (metaCache.size >= META_CACHE_MAX_SIZE) {
      const oldest = metaCache.keys().next().value;
      if (oldest !== undefined) metaCache.delete(oldest);
    }
    metaCache.set(cacheKey, meta);
    return meta;
  });

  const listItems: GitHubProjectsApi["Service"]["listItems"] = Effect.fn(
    "GitHubProjectsApi.listItems",
  )(function* (scope, input) {
    const parsed = parseProjectScope(scope);
    if (parsed === null) {
      return yield* fail("listItems", "not-found", `Invalid GitHub Project scope "${scope}".`);
    }
    const ownerField = parsed.kind === "org" ? "organization" : "user";
    const ListItemsSchema = Schema.Struct({
      owner: Schema.NullOr(
        Schema.Struct({
          projectV2: Schema.NullOr(
            Schema.Struct({
              items: Schema.Struct({
                pageInfo: Schema.Struct({
                  hasNextPage: Schema.Boolean,
                  endCursor: Schema.optional(Schema.NullOr(Schema.String)),
                }),
                edges: Schema.Array(
                  Schema.NullOr(
                    Schema.Struct({
                      cursor: Schema.String,
                      node: Schema.NullOr(ProjectItemSchema),
                    }),
                  ),
                ),
              }),
            }),
          ),
        }),
      ),
    });

    const { data } = yield* executeGraphQL("listItems", ListItemsSchema, {
      query: `
        query ListProjectItems($owner: String!, $number: Int!, $first: Int!, $after: String, $statusFieldName: String!) {
          owner: ${ownerField}(login: $owner) {
            projectV2(number: $number) {
              items(first: $first, after: $after) {
                pageInfo { hasNextPage endCursor }
                edges {
                  cursor
                  node { ${ITEM_LIST_FIELDS} }
                }
              }
            }
          }
        }
      `,
      variables: {
        owner: parsed.owner,
        number: parsed.number,
        first: input.first,
        after: input.after ?? null,
        statusFieldName: input.statusFieldName ?? "Status",
      },
    });

    const itemsConn = data.owner?.projectV2?.items;
    if (itemsConn == null) {
      return yield* fail(
        "listItems",
        "not-found",
        `GitHub Project ${parsed.normalized} was not found.`,
      );
    }

    const edges: GitHubProjectItemEdge[] = [];
    for (const edge of itemsConn.edges) {
      if (edge !== null && edge.node !== null) {
        edges.push({ cursor: edge.cursor, item: edge.node });
      }
    }

    return {
      items: edges.map((edge) => edge.item),
      edges,
      hasNextPage: itemsConn.pageInfo.hasNextPage,
      nextCursor: itemsConn.pageInfo.hasNextPage ? (itemsConn.pageInfo.endCursor ?? null) : null,
    };
  });

  const fetchItemNode = Effect.fn("GitHubProjectsApi.fetchItemNode")(function* (
    nodeId: string,
    statusFieldName: string,
    expectedProjectId: string,
  ) {
    const RawNodeSchema = Schema.Struct({
      node: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    });
    const { data } = yield* executeGraphQL("getItem", RawNodeSchema, {
      query: `
        query GetProjectItem($id: ID!, $statusFieldName: String!) {
          node(id: $id) {
            __typename
            ... on ProjectV2Item { ${ITEM_DETAIL_FIELDS} }
          }
        }
      `,
      variables: { id: nodeId, statusFieldName },
    });
    if (data.node == null || data.node["__typename"] !== "ProjectV2Item") {
      return yield* fail("getItem", "not-found", `GitHub Project item "${nodeId}" was not found.`);
    }
    const decoded = yield* decodeProjectItem(data.node).pipe(
      Effect.mapError((cause) =>
        fail("getItem", "failed", "GitHub returned an unexpected project item payload.", { cause }),
      ),
    );
    if (decoded.project?.id !== expectedProjectId) {
      return yield* fail(
        "getItem",
        "not-found",
        `GitHub Project item "${nodeId}" does not belong to the requested project.`,
      );
    }
    return decoded;
  });

  const getItem: GitHubProjectsApi["Service"]["getItem"] = Effect.fn("GitHubProjectsApi.getItem")(
    function* (scope, key) {
      const trimmedKey = key.trim();
      if (trimmedKey.length === 0) {
        return yield* fail("getItem", "not-found", "Item key cannot be empty.");
      }
      const meta = yield* getProjectMeta(scope);
      const statusFieldName = meta.statusField?.name ?? "Status";

      if (/^\d+$/u.test(trimmedKey)) {
        let cursor: string | undefined = undefined;
        for (let page = 0; page < NUMERIC_ID_SCAN_MAX_PAGES; page += 1) {
          const batch: GitHubProjectItemsPage = yield* listItems(scope, {
            first: NUMERIC_ID_SCAN_PAGE_SIZE,
            after: cursor,
            statusFieldName,
          });
          const match = batch.items.find(
            (item) =>
              item.fullDatabaseId !== undefined &&
              item.fullDatabaseId !== null &&
              String(item.fullDatabaseId) === trimmedKey,
          );
          if (match !== undefined) {
            return yield* fetchItemNode(match.id, statusFieldName, meta.id);
          }
          if (batch.nextCursor === null) break;
          cursor = batch.nextCursor;
        }
        return yield* fail(
          "getItem",
          "not-found",
          `GitHub Project item #${trimmedKey} was not found in ${meta.scope}.`,
        );
      }

      return yield* fetchItemNode(trimmedKey, statusFieldName, meta.id);
    },
  );

  const getIssueComments: GitHubProjectsApi["Service"]["getIssueComments"] = Effect.fn(
    "GitHubProjectsApi.getIssueComments",
  )(function* (issueId, cursor) {
    const CommentsNodeSchema = Schema.Struct({
      node: Schema.NullOr(
        Schema.Struct({
          __typename: Schema.optional(Schema.String),
          comments: Schema.optional(CommentsConnectionSchema),
        }),
      ),
    });
    const { data } = yield* executeGraphQL("getIssueComments", CommentsNodeSchema, {
      query: `
        query GetIssueComments($id: ID!, $cursor: String!) {
          node(id: $id) {
            __typename
            ... on Issue {
              comments(last: 100, before: $cursor) {
                pageInfo { hasPreviousPage startCursor }
                nodes {
                  id
                  body
                  createdAt
                  url
                  author {
                    login
                    avatarUrl
                    ... on User { name }
                  }
                }
              }
            }
            ... on PullRequest {
              comments(last: 100, before: $cursor) {
                pageInfo { hasPreviousPage startCursor }
                nodes {
                  id
                  body
                  createdAt
                  url
                  author {
                    login
                    avatarUrl
                    ... on User { name }
                  }
                }
              }
            }
          }
        }
      `,
      variables: { id: issueId, cursor },
    });
    const commentsConn = data.node?.comments;
    if (commentsConn == null) {
      return { comments: [], nextCursor: null };
    }
    return {
      comments: (commentsConn.nodes ?? []).filter(
        (comment): comment is GitHubComment => comment !== null,
      ),
      nextCursor: commentsConn.pageInfo?.hasPreviousPage
        ? (commentsConn.pageInfo.startCursor ?? null)
        : null,
    };
  });

  const addComment: GitHubProjectsApi["Service"]["addComment"] = Effect.fn(
    "GitHubProjectsApi.addComment",
  )(function* (subjectId, body) {
    yield* executeGraphQL("addComment", Schema.Unknown, {
      query: `
        mutation AddComment($subjectId: ID!, $body: String!) {
          addComment(input: { subjectId: $subjectId, body: $body }) {
            commentEdge { node { id } }
          }
        }
      `,
      variables: { subjectId, body },
    });
  });

  const addDraftIssue: GitHubProjectsApi["Service"]["addDraftIssue"] = Effect.fn(
    "GitHubProjectsApi.addDraftIssue",
  )(function* (projectId, input) {
    const AddDraftSchema = Schema.Struct({
      addProjectV2DraftIssue: Schema.Struct({
        projectItem: Schema.Struct({
          id: Schema.String,
          fullDatabaseId: Schema.optional(Schema.NullOr(DatabaseId)),
        }),
      }),
    });
    const { data } = yield* executeGraphQL("addDraftIssue", AddDraftSchema, {
      query: `
        mutation AddDraftIssue($projectId: ID!, $title: String!, $body: String, $assigneeIds: [ID!]) {
          addProjectV2DraftIssue(
            input: {
              projectId: $projectId
              title: $title
              body: $body
              assigneeIds: $assigneeIds
            }
          ) {
            projectItem { id fullDatabaseId }
          }
        }
      `,
      variables: {
        projectId,
        title: input.title,
        body: input.body,
        ...(input.assigneeIds !== undefined && input.assigneeIds.length > 0
          ? { assigneeIds: input.assigneeIds }
          : {}),
      },
    });
    const item = data.addProjectV2DraftIssue.projectItem;
    return {
      id: item.id,
      fullDatabaseId: item.fullDatabaseId == null ? null : String(item.fullDatabaseId),
    };
  });

  const updateDraftIssue: GitHubProjectsApi["Service"]["updateDraftIssue"] = Effect.fn(
    "GitHubProjectsApi.updateDraftIssue",
  )(function* (draftIssueId, input) {
    yield* executeGraphQL("updateDraftIssue", Schema.Unknown, {
      query: `
        mutation UpdateDraftIssue($draftIssueId: ID!, $title: String!, $body: String, $assigneeIds: [ID!]) {
          updateProjectV2DraftIssue(
            input: {
              draftIssueId: $draftIssueId
              title: $title
              body: $body
              assigneeIds: $assigneeIds
            }
          ) {
            draftIssue { id }
          }
        }
      `,
      variables: {
        draftIssueId,
        title: input.title,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.assigneeIds === undefined ? {} : { assigneeIds: input.assigneeIds }),
      },
    });
  });

  const updateIssue: GitHubProjectsApi["Service"]["updateIssue"] = Effect.fn(
    "GitHubProjectsApi.updateIssue",
  )(function* (issueId, input) {
    yield* executeGraphQL("updateIssue", Schema.Unknown, {
      query: `
        mutation UpdateIssue($id: ID!, $title: String, $body: String, $labelIds: [ID!], $assigneeIds: [ID!]) {
          updateIssue(
            input: {
              id: $id
              title: $title
              body: $body
              labelIds: $labelIds
              assigneeIds: $assigneeIds
            }
          ) {
            issue { id }
          }
        }
      `,
      variables: {
        id: issueId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.labelIds === undefined ? {} : { labelIds: input.labelIds }),
        ...(input.assigneeIds === undefined ? {} : { assigneeIds: input.assigneeIds }),
      },
    });
  });

  const updateItemStatus: GitHubProjectsApi["Service"]["updateItemStatus"] = Effect.fn(
    "GitHubProjectsApi.updateItemStatus",
  )(function* (projectId, itemId, fieldId, optionId) {
    yield* executeGraphQL("updateItemStatus", Schema.Unknown, {
      query: `
        mutation UpdateItemStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
          updateProjectV2ItemFieldValue(
            input: {
              projectId: $projectId
              itemId: $itemId
              fieldId: $fieldId
              value: { singleSelectOptionId: $optionId }
            }
          ) {
            projectV2Item { id }
          }
        }
      `,
      variables: { projectId, itemId, fieldId, optionId },
    });
  });

  const resolveRepoLabels: GitHubProjectsApi["Service"]["resolveRepoLabels"] = Effect.fn(
    "GitHubProjectsApi.resolveRepoLabels",
  )(function* (owner, name) {
    const RepoLabelsSchema = Schema.Struct({
      repository: Schema.NullOr(
        Schema.Struct({
          labels: Schema.Struct({
            nodes: Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  id: Schema.String,
                  name: Schema.String,
                  color: Schema.optional(Schema.NullOr(Schema.String)),
                  description: Schema.optional(Schema.NullOr(Schema.String)),
                }),
              ),
            ),
          }),
        }),
      ),
    });
    const { data } = yield* executeGraphQL("resolveRepoLabels", RepoLabelsSchema, {
      query: `
        query ResolveRepoLabels($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            labels(first: 100) {
              nodes { id name color description }
            }
          }
        }
      `,
      variables: { owner, name },
    });
    return (data.repository?.labels.nodes ?? []).flatMap((label) =>
      label === null
        ? []
        : [
            {
              id: label.id,
              name: label.name,
              color: label.color ?? null,
              description: label.description ?? null,
            },
          ],
    );
  });

  const resolveUsers: GitHubProjectsApi["Service"]["resolveUsers"] = Effect.fn(
    "GitHubProjectsApi.resolveUsers",
  )(function* (logins) {
    const unique = [
      ...new Set(logins.map((login) => login.trim()).filter((login) => login.length > 0)),
    ];
    if (unique.length === 0) return [];
    const varDefs = unique.map((_, index) => `$u${index}: String!`).join(", ");
    const fields = unique
      .map((_, index) => `u${index}: user(login: $u${index}) { id login name avatarUrl }`)
      .join("\n");
    const variables = Object.fromEntries(unique.map((login, index) => [`u${index}`, login]));
    const UserNodeSchema = Schema.Struct({
      id: Schema.String,
      login: Schema.String,
      name: Schema.optional(Schema.NullOr(Schema.String)),
      avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
    });
    const { data } = yield* executeGraphQL(
      "resolveUsers",
      Schema.Record(Schema.String, Schema.NullOr(UserNodeSchema)),
      {
        query: `query ResolveUsers(${varDefs}) { ${fields} }`,
        variables,
        allowPartialErrors: true,
      },
    );
    return Object.values(data).flatMap((user) =>
      user === null
        ? []
        : [
            {
              id: user.id,
              login: user.login,
              name: user.name ?? null,
              avatarUrl: user.avatarUrl ?? null,
            },
          ],
    );
  });

  return GitHubProjectsApi.of({
    probe,
    viewer,
    getProjectMeta,
    listItems,
    getItem,
    getIssueComments,
    addComment,
    addDraftIssue,
    updateDraftIssue,
    updateIssue,
    updateItemStatus,
    resolveRepoLabels,
    resolveUsers,
  });
});

export const layer = Layer.effect(GitHubProjectsApi, make);
