/**
 * Linear's GraphQL API, signed with the API key saved in Settings. The operations live in
 * `LinearApi.graphql` and their client is generated (`vp run generate`). A rate-limit refusal
 * arrives as HTTP 429 or as a `RATELIMITED` GraphQL error on a 400; both map to `rate-limited`.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  GraphQLClient,
  GraphQLClientError,
  GraphQLMiddleware,
  GraphQLProtocol,
} from "effect/graphql";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Headers from "effect/http/Headers";
import { LINEAR_KIND } from "../shared/issueUrl.ts";
import { IssueTrackerError } from "@harpia/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@harpia/source-control-core/server/IssueTrackerHost";

import type {
  AttachmentCreateInput,
  AttachmentUpdateInput,
  CommentCreateInput,
  CommentUpdateInput,
  CycleFilter,
  CycleUpdateInput,
  DocumentCreateInput,
  DocumentUpdateInput,
  InitiativeCreateInput,
  InitiativeUpdateInput,
  IssueCreateInput,
  IssueFilter,
  IssueLabelCreateInput,
  IssueLabelUpdateInput,
  IssueRelationCreateInput,
  IssueUpdateInput,
  NotificationUpdateInput,
  ProjectCreateInput,
  ProjectMilestoneCreateInput,
  ProjectMilestoneFilter,
  ProjectMilestoneUpdateInput,
  ProjectUpdateCreateInput,
  ProjectUpdateFilter,
  ProjectUpdateInput,
  ProjectUpdateUpdateInput,
  WorkflowStateCreateInput,
  WorkflowStateUpdateInput,
} from "../../schema/linear.graphql.ts";
import {
  LinearApiGraphQLGroup,
  type IssueHistory,
  type LinearComment,
  type LinearCycleSummary,
  type LinearDocumentSummary,
  type LinearInitiativeSummary,
  type LinearIssue,
  type LinearProjectMilestoneSummary,
  type LinearProjectSummary,
  type LinearProjectUpdateSummary,
  type LinearReaction,
  type LinearTeamLabel,
  type LinearUser,
  type LinearWorkflowState,
  type HarpiaCustomViews,
  type HarpiaCycle,
  type HarpiaDocument,
  type HarpiaInitiative,
  type HarpiaIssue,
  type HarpiaIssueCommentsRich,
  type HarpiaIssueRich,
  type HarpiaNotifications,
  type HarpiaProject,
  type HarpiaSearchIssues,
  type HarpiaTeam,
  type Template,
} from "./LinearApi.graphql.ts";

export type {
  AttachmentCreateInput,
  AttachmentUpdateInput,
  CommentCreateInput,
  CommentUpdateInput,
  CycleFilter,
  CycleUpdateInput,
  DocumentCreateInput,
  DocumentUpdateInput,
  InitiativeCreateInput,
  InitiativeUpdateInput,
  IssueCreateInput,
  IssueFilter,
  IssueLabelCreateInput,
  IssueLabelUpdateInput,
  IssueRelationCreateInput,
  IssueUpdateInput,
  NotificationUpdateInput,
  ProjectCreateInput,
  ProjectMilestoneCreateInput,
  ProjectMilestoneFilter,
  ProjectMilestoneUpdateInput,
  ProjectUpdateCreateInput,
  ProjectUpdateFilter,
  ProjectUpdateInput,
  ProjectUpdateUpdateInput,
  WorkflowStateCreateInput,
  WorkflowStateUpdateInput,
} from "../../schema/linear.graphql.ts";
export type {
  LinearComment,
  LinearCycleSummary,
  LinearDocumentSummary,
  LinearInitiativeSummary,
  LinearIssue,
  LinearProjectMilestoneSummary,
  LinearProjectSummary,
  LinearProjectUpdateSummary,
  LinearReaction,
  LinearTeamLabel,
  LinearUser,
} from "./LinearApi.graphql.ts";
export type { LinearWorkflowState } from "./LinearApi.graphql.ts";
export type LinearAttachment = NonNullable<
  HarpiaIssue.Result["issue"]
>["attachments"]["nodes"][number];
export type LinearHistoryEntry = IssueHistory;
export type LinearRichIssue = Omit<NonNullable<HarpiaIssueRich.Result["issue"]>, "allLabels"> & {
  readonly labels: NonNullable<HarpiaIssueRich.Result["issue"]>["allLabels"];
};
export type LinearRichComment = NonNullable<
  HarpiaIssueCommentsRich.Result["issue"]
>["comments"]["nodes"][number];
export type LinearSearchIssueNode = HarpiaSearchIssues.Result["searchIssues"]["nodes"][number];
export type LinearProjectDetail = NonNullable<HarpiaProject.Result["project"]>;
export type LinearCycleDetail = NonNullable<HarpiaCycle.Result["cycle"]>;
export type LinearInitiativeDetail = NonNullable<HarpiaInitiative.Result["initiative"]>;
export type LinearDocumentDetail = NonNullable<HarpiaDocument.Result["document"]>;
export type LinearCustomViewNode = HarpiaCustomViews.Result["customViews"]["nodes"][number];
export type LinearNotificationNode = HarpiaNotifications.Result["notifications"]["nodes"][number];
export interface LinearPreparedUpload {
  readonly uploadUrl: string;
  readonly assetUrl: string;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
  readonly headers: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}
export interface LinearUploadedAsset {
  readonly assetUrl: string;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
}
export interface LinearDownloadedAsset {
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
}
export interface LinearGraphqlResponse {
  readonly data: unknown;
  readonly errors: ReadonlyArray<{
    readonly message: string;
    readonly path?: ReadonlyArray<string | number>;
    readonly extensions?: Record<string, unknown>;
  }>;
}

export const KIND = LINEAR_KIND;
const DEFAULT_API_URL = "https://api.linear.app/graphql";
const LINEAR_UPLOADS_HOST = "uploads.linear.app";
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/x-icon": ".ico",
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/xml": ".xml",
  "application/zip": ".zip",
  "application/gzip": ".gz",
};

function parseLinearUploadUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== LINEAR_UPLOADS_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  return parsed;
}

function sanitizeDownloadFilename(raw: string): string {
  const base = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "linear-file";
}

function filenameFromContentDisposition(header: string | undefined): string | null {
  if (header === undefined || header.trim().length === 0) return null;
  const starMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1] !== undefined) {
    try {
      return decodeURIComponent(starMatch[1].trim());
    } catch {
      return starMatch[1].trim();
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header);
  if (quotedMatch?.[1] !== undefined) return quotedMatch[1].trim();
  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (bareMatch?.[1] !== undefined) return bareMatch[1].trim();
  return null;
}

function resolveDownloadFilename(
  parsedUrl: URL,
  contentDisposition: string | undefined,
  contentType: string,
): string {
  const fromHeader = filenameFromContentDisposition(contentDisposition);
  let candidate = fromHeader;
  if (candidate === null) {
    const lastSegment = parsedUrl.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .pop();
    if (lastSegment !== undefined) {
      try {
        candidate = decodeURIComponent(lastSegment);
      } catch {
        candidate = lastSegment;
      }
    }
  }
  const safe = sanitizeDownloadFilename(candidate ?? "linear-file");
  const hasExt = /\.[a-z0-9]{1,10}$/i.test(safe);
  if (hasExt) return safe;
  const inferredExt = EXT_BY_MIME[contentType];
  return inferredExt !== undefined ? `${safe}${inferredExt}` : safe;
}

const LinearApiConfig = Config.all({
  apiUrl: Config.String("HARPIA_LINEAR_API_URL").pipe(Config.withDefault(DEFAULT_API_URL)),
});

const LinearTemplateData = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.Unknown),
  descriptionData: Schema.optional(Schema.Unknown),
  labelIds: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  assigneeId: Schema.optional(Schema.NullOr(Schema.String)),
});
type LinearTemplateData = typeof LinearTemplateData.Type;
const decodeTemplateData = Schema.decodeUnknownOption(
  Schema.Union([Schema.fromJsonString(LinearTemplateData), LinearTemplateData]),
);

/** A template with its data read: Linear sends it as a JSON string, and has sent an object. */
export interface LinearTemplate extends Omit<Template, "templateData"> {
  readonly templateData: LinearTemplateData;
}

type LinearTeamDetail = HarpiaTeam.Result["teams"]["nodes"][number];
type LinearIssueDetail = Omit<NonNullable<HarpiaIssue.Result["issue"]>, "allLabels">;

/** The team with the workspace-wide labels that any of its issues may also carry. */
export interface LinearTeamScope {
  readonly team: Omit<LinearTeamDetail, "templates"> & {
    readonly templates: { readonly nodes: ReadonlyArray<LinearTemplate> };
  };
  readonly workspaceLabels: ReadonlyArray<LinearTeamLabel>;
  /** Linear had more than one page of something; a missing label or member may still exist. */
  readonly truncated: boolean;
}

export class LinearApi extends Context.Service<
  LinearApi,
  {
    /** Who a credential is, and the teams it reaches. Takes the token so it can vet a new one. */
    readonly viewer: (token?: string) => Effect.Effect<
      {
        readonly viewer: LinearUser;
        /** The workspace's URL key, the first path segment of its issue links. */
        readonly workspace: string;
        readonly teams: ReadonlyArray<{
          readonly id: string;
          readonly key: string;
          readonly name: string;
        }>;
      },
      IssueTrackerError
    >;
    readonly listIssues: (input: {
      readonly filter: IssueFilter;
      readonly first: number;
      readonly after?: string | undefined;
      readonly orderBy: "updatedAt" | "createdAt";
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearIssue>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    /** Null when Linear has no issue by that identifier, or the credential cannot see it. */
    readonly getIssue: (
      identifier: string,
      comments: number,
    ) => Effect.Effect<LinearIssueDetail | null, IssueTrackerError>;
    readonly getComments: (input: {
      readonly identifier: string;
      readonly first: number;
      readonly after: string;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearComment>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly getTeam: (key: string) => Effect.Effect<LinearTeamScope | null, IssueTrackerError>;
    readonly createIssue: (
      input: IssueCreateInput,
    ) => Effect.Effect<{ readonly identifier: string; readonly url: string }, IssueTrackerError>;
    readonly updateIssue: (
      identifier: string,
      input: IssueUpdateInput,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly createComment: (input: CommentCreateInput) => Effect.Effect<void, IssueTrackerError>;
    readonly createReaction: (input: {
      readonly issueId?: string | undefined;
      readonly commentId?: string | undefined;
      readonly emoji: string;
    }) => Effect.Effect<void, IssueTrackerError>;
    readonly deleteReaction: (id: string) => Effect.Effect<void, IssueTrackerError>;
    /** Reactions on an issue (by identifier) or a comment (by id), to find the viewer's own. */
    readonly listReactions: (input: {
      readonly issueId?: string | undefined;
      readonly commentId?: string | undefined;
    }) => Effect.Effect<
      {
        /** The issue the reactions hang off: the one asked for, or the comment's own. */
        readonly issueId: string | null;
        readonly reactions: ReadonlyArray<LinearReaction>;
      },
      IssueTrackerError
    >;
    readonly getIssueRich: (
      identifier: string,
      comments?: number,
    ) => Effect.Effect<LinearRichIssue | null, IssueTrackerError>;
    readonly archiveIssue: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly deleteIssue: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly updateComment: (
      id: string,
      input: CommentUpdateInput,
    ) => Effect.Effect<LinearComment | null, IssueTrackerError>;
    readonly deleteComment: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly createIssueRelation: (
      input: IssueRelationCreateInput,
    ) => Effect.Effect<{ readonly id: string; readonly type: string }, IssueTrackerError>;
    readonly deleteIssueRelation: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly createAttachment: (
      input: AttachmentCreateInput,
    ) => Effect.Effect<
      { readonly id: string; readonly url: string; readonly title: string },
      IssueTrackerError
    >;
    readonly deleteAttachment: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly createLabel: (
      input: IssueLabelCreateInput,
    ) => Effect.Effect<LinearTeamLabel, IssueTrackerError>;
    readonly listProjects: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearProjectSummary>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly getProject: (
      id: string,
    ) => Effect.Effect<LinearProjectDetail | null, IssueTrackerError>;
    readonly createProject: (
      input: ProjectCreateInput,
    ) => Effect.Effect<LinearProjectSummary, IssueTrackerError>;
    readonly updateProject: (
      id: string,
      input: ProjectUpdateInput,
    ) => Effect.Effect<LinearProjectSummary, IssueTrackerError>;
    readonly listCycles: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly filter?: CycleFilter | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearCycleSummary>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly listUsers: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeDisabled?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly nodes: ReadonlyArray<
          LinearUser & { readonly active: boolean; readonly admin: boolean }
        >;
        readonly nextCursor: string | null;
      },
      IssueTrackerError
    >;
    readonly listDocuments: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearDocumentSummary>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly getDocument: (
      id: string,
    ) => Effect.Effect<LinearDocumentDetail | null, IssueTrackerError>;
    readonly createDocument: (
      input: DocumentCreateInput,
    ) => Effect.Effect<LinearDocumentSummary, IssueTrackerError>;
    readonly updateDocument: (
      id: string,
      input: DocumentUpdateInput,
    ) => Effect.Effect<LinearDocumentSummary, IssueTrackerError>;
    readonly deleteDocument: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly unarchiveDocument: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly fileUpload: (input: {
      readonly contentType: string;
      readonly filename: string;
      readonly size: number;
      readonly makePublic?: boolean | undefined;
    }) => Effect.Effect<LinearPreparedUpload, IssueTrackerError>;
    readonly uploadFile: (input: {
      readonly filename: string;
      readonly contentType: string;
      readonly bytes: Uint8Array;
      readonly makePublic?: boolean | undefined;
    }) => Effect.Effect<LinearUploadedAsset, IssueTrackerError>;
    readonly downloadFile: (input: {
      readonly url: string;
      readonly maxBytes?: number | undefined;
    }) => Effect.Effect<LinearDownloadedAsset, IssueTrackerError>;
    readonly updateAttachment: (
      id: string,
      input: AttachmentUpdateInput,
    ) => Effect.Effect<
      {
        readonly id: string;
        readonly url: string;
        readonly title: string;
        readonly subtitle: string | null;
      },
      IssueTrackerError
    >;
    readonly searchIssues: (input: {
      readonly term: string;
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly teamId?: string | undefined;
      readonly includeArchived?: boolean | undefined;
      readonly includeComments?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearSearchIssueNode>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly unarchiveIssue: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly batchUpdateIssues: (
      ids: ReadonlyArray<string>,
      input: IssueUpdateInput,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly identifier: string; readonly url: string }>,
      IssueTrackerError
    >;
    readonly subscribeIssue: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly unsubscribeIssue: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly createCommentRich: (input: CommentCreateInput) => Effect.Effect<
      {
        readonly id: string;
        readonly body: string;
        readonly url: string;
        readonly createdAt: string;
      },
      IssueTrackerError
    >;
    readonly listCommentsRich: (input: {
      readonly identifier: string;
      readonly first?: number | undefined;
      readonly after?: string | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearRichComment>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly resolveComment: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly unresolveComment: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly updateLabel: (
      id: string,
      input: IssueLabelUpdateInput,
    ) => Effect.Effect<LinearTeamLabel, IssueTrackerError>;
    readonly deleteLabel: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly createWorkflowState: (
      input: WorkflowStateCreateInput,
    ) => Effect.Effect<LinearWorkflowState, IssueTrackerError>;
    readonly updateWorkflowState: (
      id: string,
      input: WorkflowStateUpdateInput,
    ) => Effect.Effect<LinearWorkflowState, IssueTrackerError>;
    readonly archiveWorkflowState: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly archiveProject: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly unarchiveProject: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly deleteProject: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly listProjectMilestones: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly filter?: ProjectMilestoneFilter | undefined;
    }) => Effect.Effect<
      {
        readonly nodes: ReadonlyArray<LinearProjectMilestoneSummary>;
        readonly nextCursor: string | null;
      },
      IssueTrackerError
    >;
    readonly createProjectMilestone: (
      input: ProjectMilestoneCreateInput,
    ) => Effect.Effect<LinearProjectMilestoneSummary, IssueTrackerError>;
    readonly updateProjectMilestone: (
      id: string,
      input: ProjectMilestoneUpdateInput,
    ) => Effect.Effect<LinearProjectMilestoneSummary, IssueTrackerError>;
    readonly deleteProjectMilestone: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly listProjectUpdates: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly filter?: ProjectUpdateFilter | undefined;
    }) => Effect.Effect<
      {
        readonly nodes: ReadonlyArray<LinearProjectUpdateSummary>;
        readonly nextCursor: string | null;
      },
      IssueTrackerError
    >;
    readonly createProjectUpdate: (
      input: ProjectUpdateCreateInput,
    ) => Effect.Effect<LinearProjectUpdateSummary, IssueTrackerError>;
    readonly updateProjectUpdate: (
      id: string,
      input: ProjectUpdateUpdateInput,
    ) => Effect.Effect<LinearProjectUpdateSummary, IssueTrackerError>;
    readonly archiveProjectUpdate: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly getCycle: (id: string) => Effect.Effect<LinearCycleDetail | null, IssueTrackerError>;
    readonly updateCycle: (
      id: string,
      input: CycleUpdateInput,
    ) => Effect.Effect<LinearCycleSummary, IssueTrackerError>;
    readonly archiveCycle: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly listInitiatives: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly nodes: ReadonlyArray<LinearInitiativeSummary>;
        readonly nextCursor: string | null;
      },
      IssueTrackerError
    >;
    readonly getInitiative: (
      id: string,
    ) => Effect.Effect<LinearInitiativeDetail | null, IssueTrackerError>;
    readonly createInitiative: (
      input: InitiativeCreateInput,
    ) => Effect.Effect<LinearInitiativeSummary, IssueTrackerError>;
    readonly updateInitiative: (
      id: string,
      input: InitiativeUpdateInput,
    ) => Effect.Effect<LinearInitiativeSummary, IssueTrackerError>;
    readonly deleteInitiative: (id: string) => Effect.Effect<void, IssueTrackerError>;
    readonly listCustomViews: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearCustomViewNode>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly listNotifications: (input: {
      readonly first?: number | undefined;
      readonly after?: string | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<
      { readonly nodes: ReadonlyArray<LinearNotificationNode>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly updateNotification: (
      id: string,
      input: NotificationUpdateInput,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly graphql: (input: {
      readonly query: string;
      readonly variables?: Record<string, unknown> | undefined;
      readonly operationName?: string | undefined;
    }) => Effect.Effect<LinearGraphqlResponse, IssueTrackerError>;
  }
>()("@harpia/issue-tracker-linear/server/LinearApi") {}

/** The API key a call is sent with: the stored one, or a new one being vetted. */
class LinearToken extends Context.Service<LinearToken, string>()(
  "@harpia/issue-tracker-linear/server/LinearApi/LinearToken",
) {}

class LinearAuth extends GraphQLMiddleware.Service<LinearAuth, { requires: LinearToken }>()(
  "@harpia/issue-tracker-linear/server/LinearApi/LinearAuth",
) {}

const LinearGroup = LinearApiGraphQLGroup.middleware(LinearAuth);

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

const hasCode = (errors: ReadonlyArray<GraphQLClientError.GraphQLError>, code: string) =>
  errors.some((error) => error.extensions?.["code"] === code);

/** Linear's reset headers are UTC epoch milliseconds, not the seconds-from-now of `Retry-After`. */
function resetAtFromHeader(value: string | undefined, now: number): number | undefined {
  const resetAt = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(resetAt) && resetAt > now ? resetAt : undefined;
}

/** Linear's answer as the tracker's error. Linear writes its messages for people. */
const toTrackerError = (
  operation: string,
  error: GraphQLClientError.GraphQLClientError,
  now: number,
): IssueTrackerError => {
  const reason = error.reason;
  if (reason._tag !== "ResponseError" && reason._tag !== "TransportError") {
    return fail(operation, "failed", "Linear returned an unexpected body.", { cause: error });
  }
  const errors = reason._tag === "ResponseError" ? reason.errors : [];
  const headers = reason.headers ?? Headers.empty;
  if (reason.status === 429 || hasCode(errors, "RATELIMITED")) {
    const retryAt = resetAtFromHeader(
      headers["x-ratelimit-requests-reset"] ?? headers["x-ratelimit-complexity-reset"],
      now,
    );
    return fail(
      operation,
      "rate-limited",
      "Linear's rate limit was reached.",
      retryAt === undefined ? {} : { retryAt },
    );
  }
  if (reason.status === 401 || reason.status === 403 || hasCode(errors, "AUTHENTICATION_ERROR")) {
    return fail(operation, "unauthenticated", "Linear rejected the API key.");
  }
  if (reason._tag === "ResponseError") {
    return fail(operation, "failed", errors[0]?.message.trim() || "Linear refused the request.");
  }
  return reason.status === undefined
    ? fail(operation, "failed", "Linear could not be reached.", { cause: error })
    : fail(operation, "failed", `Linear returned HTTP ${reason.status} with an unexpected body.`);
};

const nextCursor = (pageInfo: {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}) => (pageInfo.hasNextPage ? pageInfo.endCursor : null);

export const make = Effect.gen(function* () {
  // Only a default-carrying string: nothing in the environment can make it fail.
  const config = yield* LinearApiConfig.pipe(Effect.orDie);
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const client = yield* GraphQLClient.make(LinearGroup).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          LinearAuth,
          GraphQLMiddleware.mapRequest((request) =>
            Effect.gen(function* () {
              const token = yield* LinearToken;
              // A personal API key goes in as-is; `Bearer` is for OAuth tokens, which this is not.
              return { ...request, headers: Headers.set(request.headers, "authorization", token) };
            }),
          ),
        ),
        GraphQLProtocol.layerHttp({ url: config.apiUrl }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
        ),
      ),
    ),
  );

  const storedToken = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Linear is not connected on this server."),
        ),
      ),
      Effect.map((credential) => credential.token),
    );

  const call = Effect.fn("LinearApi.call")(function* <A>(
    operation: string,
    run: (
      linear: typeof client,
    ) => Effect.Effect<A, GraphQLClientError.GraphQLClientError, LinearToken>,
    token?: string,
  ): Effect.fn.Return<A, IssueTrackerError> {
    yield* Effect.annotateCurrentSpan({ "linear.operation": operation });
    const key = token ?? (yield* storedToken(operation));
    return yield* run(client).pipe(
      Effect.catch((error) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.fail(toTrackerError(operation, error, now)),
        ),
      ),
      Effect.provideService(LinearToken, key),
    );
  });

  const applied = (operation: string, result: { readonly success: boolean }) =>
    result.success
      ? Effect.void
      : Effect.fail(fail(operation, "failed", "Linear did not apply the change."));

  const viewer: LinearApi["Service"]["viewer"] = (token) =>
    call("viewer", (linear) => linear.HarpiaViewer(), token).pipe(
      Effect.map((data) => ({
        viewer: data.viewer,
        workspace: data.organization.urlKey,
        teams: data.teams.nodes,
      })),
    );

  const listIssues: LinearApi["Service"]["listIssues"] = (input) =>
    call("listIssues", (linear) =>
      linear.HarpiaIssues({
        first: input.first,
        after: input.after ?? null,
        filter: input.filter,
        orderBy: input.orderBy,
        ...(input.includeArchived === undefined ? {} : { includeArchived: input.includeArchived }),
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.issues.nodes,
        nextCursor: nextCursor(data.issues.pageInfo),
      })),
    );

  const getIssue: LinearApi["Service"]["getIssue"] = (identifier, comments) =>
    call("getIssue", (linear) => linear.HarpiaIssue({ id: identifier, comments })).pipe(
      // Label edits replace the whole set, so the detail carries every label, not the first 50.
      Effect.map(({ issue: { allLabels, ...issue } }) => ({ ...issue, labels: allLabels })),
      // Linear answers an unknown identifier with an error and no data, not with null.
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const getComments: LinearApi["Service"]["getComments"] = (input) =>
    call("getComments", (linear) =>
      linear.HarpiaComments({ id: input.identifier, first: input.first, after: input.after }),
    ).pipe(
      Effect.flatMap((data) =>
        data.issue === null
          ? Effect.fail(fail("getComments", "not-found", "This issue no longer exists."))
          : Effect.succeed({
              nodes: data.issue.comments.nodes,
              nextCursor: nextCursor(data.issue.comments.pageInfo),
            }),
      ),
    );

  const getTeam: LinearApi["Service"]["getTeam"] = (key) =>
    call("getTeam", (linear) => linear.HarpiaTeam({ key })).pipe(
      Effect.map((data) => {
        const team = data.teams.nodes[0];
        if (team === undefined) return null;
        return {
          team: {
            ...team,
            templates: {
              nodes: team.templates.nodes.map((template) => ({
                ...template,
                templateData: Option.getOrElse(
                  decodeTemplateData(template.templateData),
                  (): LinearTemplateData => ({}),
                ),
              })),
            },
          },
          workspaceLabels: data.issueLabels.nodes,
          truncated:
            team.states.pageInfo.hasNextPage ||
            team.labels.pageInfo.hasNextPage ||
            team.members.pageInfo.hasNextPage ||
            data.issueLabels.pageInfo.hasNextPage,
        };
      }),
    );

  const createIssue: LinearApi["Service"]["createIssue"] = (input) =>
    call("createIssue", (linear) => linear.HarpiaIssueCreate({ input })).pipe(
      Effect.flatMap(({ issueCreate }) =>
        issueCreate.success && issueCreate.issue !== null
          ? Effect.succeed(issueCreate.issue)
          : Effect.fail(fail("createIssue", "failed", "Linear did not create the issue.")),
      ),
    );

  const updateIssue: LinearApi["Service"]["updateIssue"] = (identifier, input) =>
    call("updateIssue", (linear) => linear.HarpiaIssueUpdate({ id: identifier, input })).pipe(
      Effect.flatMap(({ issueUpdate }) => applied("updateIssue", issueUpdate)),
    );

  const createComment: LinearApi["Service"]["createComment"] = (input) =>
    call("createComment", (linear) => linear.HarpiaCommentCreate({ input })).pipe(
      Effect.flatMap(({ commentCreate }) => applied("createComment", commentCreate)),
    );

  const createReaction: LinearApi["Service"]["createReaction"] = (input) =>
    call("createReaction", (linear) =>
      linear.HarpiaReactionCreate({
        input:
          input.commentId === undefined
            ? { issueId: input.issueId ?? null, emoji: input.emoji }
            : { commentId: input.commentId, emoji: input.emoji },
      }),
    ).pipe(Effect.flatMap(({ reactionCreate }) => applied("createReaction", reactionCreate)));

  const deleteReaction: LinearApi["Service"]["deleteReaction"] = (id) =>
    call("deleteReaction", (linear) => linear.HarpiaReactionDelete({ id })).pipe(
      Effect.flatMap(({ reactionDelete }) => applied("deleteReaction", reactionDelete)),
    );

  const listReactions: LinearApi["Service"]["listReactions"] = (input) =>
    input.commentId === undefined
      ? call("listReactions", (linear) =>
          linear.HarpiaIssueReactions({ id: input.issueId ?? "" }),
        ).pipe(
          Effect.map((data) => ({
            issueId: input.issueId ?? null,
            reactions: data.issue.reactions,
          })),
        )
      : call("listReactions", (linear) =>
          linear.HarpiaCommentReactions({ id: input.commentId ?? "" }),
        ).pipe(
          Effect.map((data) => ({
            issueId: data.comment.issue?.id ?? null,
            reactions: data.comment.reactions,
          })),
        );

  const getIssueRich: LinearApi["Service"]["getIssueRich"] = (identifier, comments = 50) =>
    call("getIssueRich", (linear) => linear.HarpiaIssueRich({ id: identifier, comments })).pipe(
      Effect.map(({ issue: { allLabels, ...issue } }) => ({ ...issue, labels: allLabels })),
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const archiveIssue: LinearApi["Service"]["archiveIssue"] = (id) =>
    call("archiveIssue", (linear) => linear.HarpiaIssueArchive({ id })).pipe(
      Effect.flatMap(({ issueArchive }) => applied("archiveIssue", issueArchive)),
    );

  const deleteIssue: LinearApi["Service"]["deleteIssue"] = (id) =>
    call("deleteIssue", (linear) => linear.HarpiaIssueDelete({ id })).pipe(
      Effect.flatMap(({ issueDelete }) => applied("deleteIssue", issueDelete)),
    );

  const updateComment: LinearApi["Service"]["updateComment"] = (id, input) =>
    call("updateComment", (linear) => linear.HarpiaCommentUpdate({ id, input })).pipe(
      Effect.flatMap(({ commentUpdate }) =>
        commentUpdate.success
          ? Effect.succeed(commentUpdate.comment ?? null)
          : Effect.fail(fail("updateComment", "failed", "Linear did not update the comment.")),
      ),
    );

  const deleteComment: LinearApi["Service"]["deleteComment"] = (id) =>
    call("deleteComment", (linear) => linear.HarpiaCommentDelete({ id })).pipe(
      Effect.flatMap(({ commentDelete }) => applied("deleteComment", commentDelete)),
    );

  const createIssueRelation: LinearApi["Service"]["createIssueRelation"] = (input) =>
    call("createIssueRelation", (linear) => linear.HarpiaIssueRelationCreate({ input })).pipe(
      Effect.flatMap(({ issueRelationCreate }) =>
        issueRelationCreate.success && issueRelationCreate.issueRelation !== null
          ? Effect.succeed({
              id: issueRelationCreate.issueRelation.id,
              type: String(issueRelationCreate.issueRelation.type),
            })
          : Effect.fail(
              fail("createIssueRelation", "failed", "Linear did not create the issue relation."),
            ),
      ),
    );

  const deleteIssueRelation: LinearApi["Service"]["deleteIssueRelation"] = (id) =>
    call("deleteIssueRelation", (linear) => linear.HarpiaIssueRelationDelete({ id })).pipe(
      Effect.flatMap(({ issueRelationDelete }) =>
        applied("deleteIssueRelation", issueRelationDelete),
      ),
    );

  const createAttachment: LinearApi["Service"]["createAttachment"] = (input) =>
    call("createAttachment", (linear) => linear.HarpiaAttachmentCreate({ input })).pipe(
      Effect.flatMap(({ attachmentCreate }) =>
        attachmentCreate.success && attachmentCreate.attachment !== null
          ? Effect.succeed(attachmentCreate.attachment)
          : Effect.fail(
              fail("createAttachment", "failed", "Linear did not create the attachment."),
            ),
      ),
    );

  const deleteAttachment: LinearApi["Service"]["deleteAttachment"] = (id) =>
    call("deleteAttachment", (linear) => linear.HarpiaAttachmentDelete({ id })).pipe(
      Effect.flatMap(({ attachmentDelete }) => applied("deleteAttachment", attachmentDelete)),
    );

  const createLabel: LinearApi["Service"]["createLabel"] = (input) =>
    call("createLabel", (linear) => linear.HarpiaLabelCreate({ input })).pipe(
      Effect.flatMap(({ issueLabelCreate }) =>
        issueLabelCreate.success && issueLabelCreate.issueLabel !== null
          ? Effect.succeed(issueLabelCreate.issueLabel)
          : Effect.fail(fail("createLabel", "failed", "Linear did not create the label.")),
      ),
    );

  const listProjects: LinearApi["Service"]["listProjects"] = (input) =>
    call("listProjects", (linear) =>
      linear.HarpiaProjects({
        first: input.first ?? 50,
        after: input.after ?? null,
        includeArchived: input.includeArchived ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.projects.nodes,
        nextCursor: nextCursor(data.projects.pageInfo),
      })),
    );

  const getProject: LinearApi["Service"]["getProject"] = (id) =>
    call("getProject", (linear) => linear.HarpiaProject({ id })).pipe(
      Effect.map((data) => data.project),
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const createProject: LinearApi["Service"]["createProject"] = (input) =>
    call("createProject", (linear) => linear.HarpiaProjectCreate({ input })).pipe(
      Effect.flatMap(({ projectCreate }) =>
        projectCreate.success && projectCreate.project !== null
          ? Effect.succeed(projectCreate.project)
          : Effect.fail(fail("createProject", "failed", "Linear did not create the project.")),
      ),
    );

  const updateProject: LinearApi["Service"]["updateProject"] = (id, input) =>
    call("updateProject", (linear) => linear.HarpiaProjectUpdate({ id, input })).pipe(
      Effect.flatMap(({ projectUpdate }) =>
        projectUpdate.success && projectUpdate.project !== null
          ? Effect.succeed(projectUpdate.project)
          : Effect.fail(fail("updateProject", "failed", "Linear did not update the project.")),
      ),
    );

  const listCycles: LinearApi["Service"]["listCycles"] = (input) =>
    call("listCycles", (linear) =>
      linear.HarpiaCycles({
        first: input.first ?? 50,
        after: input.after ?? null,
        filter: input.filter ?? null,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.cycles.nodes,
        nextCursor: nextCursor(data.cycles.pageInfo),
      })),
    );

  const listUsers: LinearApi["Service"]["listUsers"] = (input) =>
    call("listUsers", (linear) =>
      linear.HarpiaUsers({
        first: input.first ?? 100,
        after: input.after ?? null,
        includeDisabled: input.includeDisabled ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.users.nodes,
        nextCursor: nextCursor(data.users.pageInfo),
      })),
    );

  const listDocuments: LinearApi["Service"]["listDocuments"] = (input) =>
    call("listDocuments", (linear) =>
      linear.HarpiaDocuments({
        first: input.first ?? 50,
        after: input.after ?? null,
        includeArchived: input.includeArchived ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.documents.nodes,
        nextCursor: nextCursor(data.documents.pageInfo),
      })),
    );

  const getDocument: LinearApi["Service"]["getDocument"] = (id) =>
    call("getDocument", (linear) => linear.HarpiaDocument({ id })).pipe(
      Effect.map((data) => data.document),
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const createDocument: LinearApi["Service"]["createDocument"] = (input) =>
    call("createDocument", (linear) => linear.HarpiaDocumentCreate({ input })).pipe(
      Effect.flatMap(({ documentCreate }) =>
        documentCreate.success && documentCreate.document !== null
          ? Effect.succeed(documentCreate.document)
          : Effect.fail(fail("createDocument", "failed", "Linear did not create the document.")),
      ),
    );

  const updateDocument: LinearApi["Service"]["updateDocument"] = (id, input) =>
    call("updateDocument", (linear) => linear.HarpiaDocumentUpdate({ id, input })).pipe(
      Effect.flatMap(({ documentUpdate }) =>
        documentUpdate.success && documentUpdate.document !== null
          ? Effect.succeed(documentUpdate.document)
          : Effect.fail(fail("updateDocument", "failed", "Linear did not update the document.")),
      ),
    );

  const deleteDocument: LinearApi["Service"]["deleteDocument"] = (id) =>
    call("deleteDocument", (linear) => linear.HarpiaDocumentDelete({ id })).pipe(
      Effect.flatMap(({ documentDelete }) => applied("deleteDocument", documentDelete)),
    );

  const unarchiveDocument: LinearApi["Service"]["unarchiveDocument"] = (id) =>
    call("unarchiveDocument", (linear) => linear.HarpiaDocumentUnarchive({ id })).pipe(
      Effect.flatMap(({ documentUnarchive }) => applied("unarchiveDocument", documentUnarchive)),
    );

  const fileUpload: LinearApi["Service"]["fileUpload"] = (input) =>
    call("fileUpload", (linear) =>
      linear.HarpiaFileUpload({
        contentType: input.contentType,
        filename: input.filename,
        size: input.size,
        makePublic: input.makePublic ?? false,
      }),
    ).pipe(
      Effect.flatMap(({ fileUpload: payload }) =>
        payload.success && payload.uploadFile !== null
          ? Effect.succeed(payload.uploadFile)
          : Effect.fail(fail("fileUpload", "failed", "Linear did not prepare the file upload.")),
      ),
    );

  const uploadFile: LinearApi["Service"]["uploadFile"] = Effect.fn("LinearApi.uploadFile")(
    function* (input) {
      const prepared = yield* fileUpload({
        filename: input.filename,
        contentType: input.contentType,
        size: input.bytes.byteLength,
        makePublic: input.makePublic,
      });
      let req = HttpClientRequest.put(prepared.uploadUrl).pipe(
        HttpClientRequest.setHeader("content-type", input.contentType),
        HttpClientRequest.setHeader("cache-control", "public, max-age=31536000"),
      );
      for (const header of prepared.headers) {
        req = HttpClientRequest.setHeader(req, header.key, header.value);
      }
      req = HttpClientRequest.bodyUint8Array(req, input.bytes, input.contentType);
      const response = yield* httpClient.execute(req).pipe(
        Effect.mapError((cause) =>
          fail("uploadFile", "failed", "Failed to upload binary bytes to Linear storage.", {
            cause,
          }),
        ),
      );
      if (response.status < 200 || response.status >= 300) {
        const bodyText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* fail(
          "uploadFile",
          "failed",
          `Linear storage PUT failed with HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : "."}`,
        );
      }
      return {
        assetUrl: prepared.assetUrl,
        filename: input.filename,
        contentType: prepared.contentType,
        size: prepared.size,
      };
    },
  );

  const downloadFile: LinearApi["Service"]["downloadFile"] = Effect.fn("LinearApi.downloadFile")(
    function* (input) {
      const parsed = parseLinearUploadUrl(input.url);
      if (parsed === null) {
        return yield* fail(
          "downloadFile",
          "failed",
          "Only https://uploads.linear.app/ URLs can be downloaded with Linear credentials.",
        );
      }
      const maxBytes = input.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
      const key = yield* storedToken("downloadFile");
      // Strictly scoped to uploads.linear.app so the Linear API key is never sent elsewhere.
      const req = HttpClientRequest.get(parsed.toString()).pipe(
        HttpClientRequest.setHeader("authorization", key),
      );
      const response = yield* httpClient.execute(req).pipe(
        Effect.mapError((cause) =>
          fail("downloadFile", "failed", "Failed to download file from Linear storage.", {
            cause,
          }),
        ),
      );
      const now = yield* Clock.currentTimeMillis;
      if (response.status === 429) {
        const retryAt = resetAtFromHeader(
          response.headers["x-ratelimit-requests-reset"] ??
            response.headers["x-ratelimit-complexity-reset"],
          now,
        );
        return yield* fail(
          "downloadFile",
          "rate-limited",
          "Linear's rate limit was reached.",
          retryAt === undefined ? {} : { retryAt },
        );
      }
      if (response.status === 401 || response.status === 403) {
        return yield* fail(
          "downloadFile",
          "unauthenticated",
          "Linear rejected the API key or denied access to this file.",
        );
      }
      if (response.status === 404) {
        return yield* fail("downloadFile", "not-found", "Linear file was not found.");
      }
      if (response.status < 200 || response.status >= 300) {
        const bodyText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* fail(
          "downloadFile",
          "failed",
          `Linear file download failed with HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : "."}`,
        );
      }
      const contentLengthHeader = response.headers["content-length"];
      if (contentLengthHeader !== undefined) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          return yield* fail(
            "downloadFile",
            "failed",
            `Linear file size (${declaredLength} bytes) exceeds the ${maxBytes} byte download limit.`,
          );
        }
      }
      const arrayBuffer = yield* response.arrayBuffer.pipe(
        Effect.mapError((cause) =>
          fail("downloadFile", "failed", "Failed to read Linear file response body.", { cause }),
        ),
      );
      const bytes = new Uint8Array(arrayBuffer);
      if (bytes.byteLength > maxBytes) {
        return yield* fail(
          "downloadFile",
          "failed",
          `Linear file size (${bytes.byteLength} bytes) exceeds the ${maxBytes} byte download limit.`,
        );
      }
      const rawContentType = response.headers["content-type"] ?? "";
      const contentType =
        rawContentType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
      const filename = resolveDownloadFilename(
        parsed,
        response.headers["content-disposition"],
        contentType,
      );
      return {
        url: parsed.toString(),
        bytes,
        filename,
        contentType,
        size: bytes.byteLength,
      };
    },
  );

  const updateAttachment: LinearApi["Service"]["updateAttachment"] = (id, input) =>
    call("updateAttachment", (linear) => linear.HarpiaAttachmentUpdate({ id, input })).pipe(
      Effect.flatMap(({ attachmentUpdate }) =>
        attachmentUpdate.success
          ? Effect.succeed(attachmentUpdate.attachment)
          : Effect.fail(
              fail("updateAttachment", "failed", "Linear did not update the attachment."),
            ),
      ),
    );

  const searchIssues: LinearApi["Service"]["searchIssues"] = (input) =>
    call("searchIssues", (linear) =>
      linear.HarpiaSearchIssues({
        term: input.term,
        first: input.first ?? 50,
        after: input.after ?? null,
        teamId: input.teamId ?? null,
        includeArchived: input.includeArchived ?? false,
        includeComments: input.includeComments ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.searchIssues.nodes,
        nextCursor: nextCursor(data.searchIssues.pageInfo),
      })),
    );

  const unarchiveIssue: LinearApi["Service"]["unarchiveIssue"] = (id) =>
    call("unarchiveIssue", (linear) => linear.HarpiaIssueUnarchive({ id })).pipe(
      Effect.flatMap(({ issueUnarchive }) => applied("unarchiveIssue", issueUnarchive)),
    );

  const batchUpdateIssues: LinearApi["Service"]["batchUpdateIssues"] = (ids, input) =>
    call("batchUpdateIssues", (linear) =>
      linear.HarpiaIssueBatchUpdate({ ids: [...ids], input }),
    ).pipe(
      Effect.flatMap(({ issueBatchUpdate }) =>
        issueBatchUpdate.success
          ? Effect.succeed(issueBatchUpdate.issues)
          : Effect.fail(fail("batchUpdateIssues", "failed", "Linear did not batch-update issues.")),
      ),
    );

  const subscribeIssue: LinearApi["Service"]["subscribeIssue"] = (id) =>
    call("subscribeIssue", (linear) => linear.HarpiaIssueSubscribe({ id })).pipe(
      Effect.flatMap(({ issueSubscribe }) => applied("subscribeIssue", issueSubscribe)),
    );

  const unsubscribeIssue: LinearApi["Service"]["unsubscribeIssue"] = (id) =>
    call("unsubscribeIssue", (linear) => linear.HarpiaIssueUnsubscribe({ id })).pipe(
      Effect.flatMap(({ issueUnsubscribe }) => applied("unsubscribeIssue", issueUnsubscribe)),
    );

  const createCommentRich: LinearApi["Service"]["createCommentRich"] = (input) =>
    call("createComment", (linear) => linear.HarpiaCommentCreateRich({ input })).pipe(
      Effect.flatMap(({ commentCreate }) =>
        commentCreate.success
          ? Effect.succeed(commentCreate.comment)
          : Effect.fail(fail("createComment", "failed", "Linear did not create the comment.")),
      ),
    );

  const listCommentsRich: LinearApi["Service"]["listCommentsRich"] = (input) =>
    call("listComments", (linear) =>
      linear.HarpiaIssueCommentsRich({
        id: input.identifier,
        first: input.first ?? 50,
        after: input.after ?? null,
      }),
    ).pipe(
      Effect.flatMap((data) =>
        data.issue === null
          ? Effect.fail(fail("listComments", "not-found", "This issue no longer exists."))
          : Effect.succeed({
              nodes: data.issue.comments.nodes,
              nextCursor: nextCursor(data.issue.comments.pageInfo),
            }),
      ),
    );

  const resolveComment: LinearApi["Service"]["resolveComment"] = (id) =>
    call("resolveComment", (linear) => linear.HarpiaCommentResolve({ id })).pipe(
      Effect.flatMap(({ commentResolve }) => applied("resolveComment", commentResolve)),
    );

  const unresolveComment: LinearApi["Service"]["unresolveComment"] = (id) =>
    call("unresolveComment", (linear) => linear.HarpiaCommentUnresolve({ id })).pipe(
      Effect.flatMap(({ commentUnresolve }) => applied("unresolveComment", commentUnresolve)),
    );

  const updateLabel: LinearApi["Service"]["updateLabel"] = (id, input) =>
    call("updateLabel", (linear) => linear.HarpiaLabelUpdate({ id, input })).pipe(
      Effect.flatMap(({ issueLabelUpdate }) =>
        issueLabelUpdate.success && issueLabelUpdate.issueLabel !== null
          ? Effect.succeed(issueLabelUpdate.issueLabel)
          : Effect.fail(fail("updateLabel", "failed", "Linear did not update the label.")),
      ),
    );

  const deleteLabel: LinearApi["Service"]["deleteLabel"] = (id) =>
    call("deleteLabel", (linear) => linear.HarpiaLabelDelete({ id })).pipe(
      Effect.flatMap(({ issueLabelDelete }) => applied("deleteLabel", issueLabelDelete)),
    );

  const createWorkflowState: LinearApi["Service"]["createWorkflowState"] = (input) =>
    call("createWorkflowState", (linear) => linear.HarpiaWorkflowStateCreate({ input })).pipe(
      Effect.flatMap(({ workflowStateCreate }) =>
        workflowStateCreate.success
          ? Effect.succeed(workflowStateCreate.workflowState)
          : Effect.fail(
              fail("createWorkflowState", "failed", "Linear did not create the workflow state."),
            ),
      ),
    );

  const updateWorkflowState: LinearApi["Service"]["updateWorkflowState"] = (id, input) =>
    call("updateWorkflowState", (linear) => linear.HarpiaWorkflowStateUpdate({ id, input })).pipe(
      Effect.flatMap(({ workflowStateUpdate }) =>
        workflowStateUpdate.success
          ? Effect.succeed(workflowStateUpdate.workflowState)
          : Effect.fail(
              fail("updateWorkflowState", "failed", "Linear did not update the workflow state."),
            ),
      ),
    );

  const archiveWorkflowState: LinearApi["Service"]["archiveWorkflowState"] = (id) =>
    call("archiveWorkflowState", (linear) => linear.HarpiaWorkflowStateArchive({ id })).pipe(
      Effect.flatMap(({ workflowStateArchive }) =>
        applied("archiveWorkflowState", workflowStateArchive),
      ),
    );

  const archiveProject: LinearApi["Service"]["archiveProject"] = (id) =>
    call("archiveProject", (linear) => linear.HarpiaProjectArchive({ id })).pipe(
      Effect.flatMap(({ projectArchive }) => applied("archiveProject", projectArchive)),
    );

  const unarchiveProject: LinearApi["Service"]["unarchiveProject"] = (id) =>
    call("unarchiveProject", (linear) => linear.HarpiaProjectUnarchive({ id })).pipe(
      Effect.flatMap(({ projectUnarchive }) => applied("unarchiveProject", projectUnarchive)),
    );

  const deleteProject: LinearApi["Service"]["deleteProject"] = (id) =>
    call("deleteProject", (linear) => linear.HarpiaProjectDelete({ id })).pipe(
      Effect.flatMap(({ projectDelete }) => applied("deleteProject", projectDelete)),
    );

  const listProjectMilestones: LinearApi["Service"]["listProjectMilestones"] = (input) =>
    call("listProjectMilestones", (linear) =>
      linear.HarpiaProjectMilestones({
        first: input.first ?? 50,
        after: input.after ?? null,
        filter: input.filter ?? null,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.projectMilestones.nodes,
        nextCursor: nextCursor(data.projectMilestones.pageInfo),
      })),
    );

  const createProjectMilestone: LinearApi["Service"]["createProjectMilestone"] = (input) =>
    call("createProjectMilestone", (linear) => linear.HarpiaProjectMilestoneCreate({ input })).pipe(
      Effect.flatMap(({ projectMilestoneCreate }) =>
        projectMilestoneCreate.success
          ? Effect.succeed(projectMilestoneCreate.projectMilestone)
          : Effect.fail(
              fail(
                "createProjectMilestone",
                "failed",
                "Linear did not create the project milestone.",
              ),
            ),
      ),
    );

  const updateProjectMilestone: LinearApi["Service"]["updateProjectMilestone"] = (id, input) =>
    call("updateProjectMilestone", (linear) =>
      linear.HarpiaProjectMilestoneUpdate({ id, input }),
    ).pipe(
      Effect.flatMap(({ projectMilestoneUpdate }) =>
        projectMilestoneUpdate.success
          ? Effect.succeed(projectMilestoneUpdate.projectMilestone)
          : Effect.fail(
              fail(
                "updateProjectMilestone",
                "failed",
                "Linear did not update the project milestone.",
              ),
            ),
      ),
    );

  const deleteProjectMilestone: LinearApi["Service"]["deleteProjectMilestone"] = (id) =>
    call("deleteProjectMilestone", (linear) => linear.HarpiaProjectMilestoneDelete({ id })).pipe(
      Effect.flatMap(({ projectMilestoneDelete }) =>
        applied("deleteProjectMilestone", projectMilestoneDelete),
      ),
    );

  const listProjectUpdates: LinearApi["Service"]["listProjectUpdates"] = (input) =>
    call("listProjectUpdates", (linear) =>
      linear.HarpiaProjectUpdates({
        first: input.first ?? 50,
        after: input.after ?? null,
        filter: input.filter ?? null,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.projectUpdates.nodes,
        nextCursor: nextCursor(data.projectUpdates.pageInfo),
      })),
    );

  const createProjectUpdate: LinearApi["Service"]["createProjectUpdate"] = (input) =>
    call("createProjectUpdate", (linear) => linear.HarpiaProjectUpdateCreate({ input })).pipe(
      Effect.flatMap(({ projectUpdateCreate }) =>
        projectUpdateCreate.success
          ? Effect.succeed(projectUpdateCreate.projectUpdate)
          : Effect.fail(
              fail("createProjectUpdate", "failed", "Linear did not create the project update."),
            ),
      ),
    );

  const updateProjectUpdate: LinearApi["Service"]["updateProjectUpdate"] = (id, input) =>
    call("updateProjectUpdate", (linear) => linear.HarpiaProjectUpdateUpdate({ id, input })).pipe(
      Effect.flatMap(({ projectUpdateUpdate }) =>
        projectUpdateUpdate.success
          ? Effect.succeed(projectUpdateUpdate.projectUpdate)
          : Effect.fail(
              fail("updateProjectUpdate", "failed", "Linear did not update the project update."),
            ),
      ),
    );

  const archiveProjectUpdate: LinearApi["Service"]["archiveProjectUpdate"] = (id) =>
    call("archiveProjectUpdate", (linear) => linear.HarpiaProjectUpdateArchive({ id })).pipe(
      Effect.flatMap(({ projectUpdateArchive }) =>
        applied("archiveProjectUpdate", projectUpdateArchive),
      ),
    );

  const getCycle: LinearApi["Service"]["getCycle"] = (id) =>
    call("getCycle", (linear) => linear.HarpiaCycle({ id })).pipe(
      Effect.map((data) => data.cycle),
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const updateCycle: LinearApi["Service"]["updateCycle"] = (id, input) =>
    call("updateCycle", (linear) => linear.HarpiaCycleUpdate({ id, input })).pipe(
      Effect.flatMap(({ cycleUpdate }) =>
        cycleUpdate.success && cycleUpdate.cycle !== null
          ? Effect.succeed(cycleUpdate.cycle)
          : Effect.fail(fail("updateCycle", "failed", "Linear did not update the cycle.")),
      ),
    );

  const archiveCycle: LinearApi["Service"]["archiveCycle"] = (id) =>
    call("archiveCycle", (linear) => linear.HarpiaCycleArchive({ id })).pipe(
      Effect.flatMap(({ cycleArchive }) => applied("archiveCycle", cycleArchive)),
    );

  const listInitiatives: LinearApi["Service"]["listInitiatives"] = (input) =>
    call("listInitiatives", (linear) =>
      linear.HarpiaInitiatives({
        first: input.first ?? 50,
        after: input.after ?? null,
        includeArchived: input.includeArchived ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.initiatives.nodes,
        nextCursor: nextCursor(data.initiatives.pageInfo),
      })),
    );

  const getInitiative: LinearApi["Service"]["getInitiative"] = (id) =>
    call("getInitiative", (linear) => linear.HarpiaInitiative({ id })).pipe(
      Effect.map((data) => data.initiative),
      Effect.catchIf(
        (error) => error.reason === "failed" && /not found/i.test(error.detail),
        () => Effect.succeed(null),
      ),
    );

  const createInitiative: LinearApi["Service"]["createInitiative"] = (input) =>
    call("createInitiative", (linear) => linear.HarpiaInitiativeCreate({ input })).pipe(
      Effect.flatMap(({ initiativeCreate }) =>
        initiativeCreate.success
          ? Effect.succeed(initiativeCreate.initiative)
          : Effect.fail(
              fail("createInitiative", "failed", "Linear did not create the initiative."),
            ),
      ),
    );

  const updateInitiative: LinearApi["Service"]["updateInitiative"] = (id, input) =>
    call("updateInitiative", (linear) => linear.HarpiaInitiativeUpdate({ id, input })).pipe(
      Effect.flatMap(({ initiativeUpdate }) =>
        initiativeUpdate.success
          ? Effect.succeed(initiativeUpdate.initiative)
          : Effect.fail(
              fail("updateInitiative", "failed", "Linear did not update the initiative."),
            ),
      ),
    );

  const deleteInitiative: LinearApi["Service"]["deleteInitiative"] = (id) =>
    call("deleteInitiative", (linear) => linear.HarpiaInitiativeDelete({ id })).pipe(
      Effect.flatMap(({ initiativeDelete }) => applied("deleteInitiative", initiativeDelete)),
    );

  const listCustomViews: LinearApi["Service"]["listCustomViews"] = (input) =>
    call("listCustomViews", (linear) =>
      linear.HarpiaCustomViews({
        first: input.first ?? 50,
        after: input.after ?? null,
        includeArchived: input.includeArchived ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.customViews.nodes,
        nextCursor: nextCursor(data.customViews.pageInfo),
      })),
    );

  const listNotifications: LinearApi["Service"]["listNotifications"] = (input) =>
    call("listNotifications", (linear) =>
      linear.HarpiaNotifications({
        first: input.first ?? 50,
        after: input.after ?? null,
        includeArchived: input.includeArchived ?? false,
      }),
    ).pipe(
      Effect.map((data) => ({
        nodes: data.notifications.nodes,
        nextCursor: nextCursor(data.notifications.pageInfo),
      })),
    );

  const updateNotification: LinearApi["Service"]["updateNotification"] = (id, input) =>
    call("updateNotification", (linear) => linear.HarpiaNotificationUpdate({ id, input })).pipe(
      Effect.flatMap(({ notificationUpdate }) => applied("updateNotification", notificationUpdate)),
    );

  const graphql: LinearApi["Service"]["graphql"] = Effect.fn("LinearApi.graphql")(
    function* (input) {
      const key = yield* storedToken("graphql");
      const req = yield* HttpClientRequest.post(config.apiUrl).pipe(
        HttpClientRequest.setHeader("authorization", key),
        HttpClientRequest.bodyJson({
          query: input.query,
          ...(input.variables === undefined ? {} : { variables: input.variables }),
          ...(input.operationName === undefined ? {} : { operationName: input.operationName }),
        }),
        Effect.mapError((cause) =>
          fail("graphql", "failed", "Failed to serialize Linear GraphQL request.", { cause }),
        ),
      );
      const response = yield* httpClient
        .execute(req)
        .pipe(
          Effect.mapError((cause) =>
            fail("graphql", "failed", "Linear could not be reached.", { cause }),
          ),
        );
      const now = yield* Clock.currentTimeMillis;
      if (response.status === 429) {
        const retryAt = resetAtFromHeader(
          response.headers["x-ratelimit-requests-reset"] ??
            response.headers["x-ratelimit-complexity-reset"],
          now,
        );
        return yield* fail(
          "graphql",
          "rate-limited",
          "Linear's rate limit was reached.",
          retryAt === undefined ? {} : { retryAt },
        );
      }
      if (response.status === 401 || response.status === 403) {
        return yield* fail("graphql", "unauthenticated", "Linear rejected the API key.");
      }
      const parsed = yield* response.json.pipe(
        Effect.mapError((cause) =>
          fail(
            "graphql",
            "failed",
            `Linear returned HTTP ${response.status} with an unexpected body.`,
            {
              cause,
            },
          ),
        ),
      );
      if (typeof parsed !== "object" || parsed === null) {
        return yield* fail("graphql", "failed", "Linear returned an unexpected GraphQL response.");
      }
      const record = parsed as Record<string, unknown>;
      const rawErrors = Array.isArray(record["errors"]) ? record["errors"] : [];
      const errors = rawErrors.map((err) => {
        const entry =
          typeof err === "object" && err !== null ? (err as Record<string, unknown>) : {};
        return {
          message: typeof entry["message"] === "string" ? entry["message"] : String(err),
          ...(Array.isArray(entry["path"])
            ? { path: entry["path"] as ReadonlyArray<string | number> }
            : {}),
          ...(typeof entry["extensions"] === "object" && entry["extensions"] !== null
            ? { extensions: entry["extensions"] as Record<string, unknown> }
            : {}),
        };
      });
      if (errors.some((e) => e.extensions?.["code"] === "RATELIMITED")) {
        const retryAt = resetAtFromHeader(
          response.headers["x-ratelimit-requests-reset"] ??
            response.headers["x-ratelimit-complexity-reset"],
          now,
        );
        return yield* fail(
          "graphql",
          "rate-limited",
          "Linear's rate limit was reached.",
          retryAt === undefined ? {} : { retryAt },
        );
      }
      if (errors.some((e) => e.extensions?.["code"] === "AUTHENTICATION_ERROR")) {
        return yield* fail("graphql", "unauthenticated", "Linear rejected the API key.");
      }
      if (response.status >= 400 && record["data"] === undefined) {
        return yield* fail(
          "graphql",
          "failed",
          errors[0]?.message ?? `Linear GraphQL request failed with HTTP ${response.status}.`,
        );
      }
      return {
        data: record["data"] ?? null,
        errors,
      };
    },
  );

  return LinearApi.of({
    viewer,
    listIssues,
    getIssue,
    getComments,
    getTeam,
    createIssue,
    updateIssue,
    createComment,
    createReaction,
    deleteReaction,
    listReactions,
    getIssueRich,
    archiveIssue,
    deleteIssue,
    updateComment,
    deleteComment,
    createIssueRelation,
    deleteIssueRelation,
    createAttachment,
    deleteAttachment,
    createLabel,
    listProjects,
    getProject,
    createProject,
    updateProject,
    listCycles,
    listUsers,
    listDocuments,
    getDocument,
    createDocument,
    updateDocument,
    deleteDocument,
    unarchiveDocument,
    fileUpload,
    uploadFile,
    downloadFile,
    updateAttachment,
    searchIssues,
    unarchiveIssue,
    batchUpdateIssues,
    subscribeIssue,
    unsubscribeIssue,
    createCommentRich,
    listCommentsRich,
    resolveComment,
    unresolveComment,
    updateLabel,
    deleteLabel,
    createWorkflowState,
    updateWorkflowState,
    archiveWorkflowState,
    archiveProject,
    unarchiveProject,
    deleteProject,
    listProjectMilestones,
    createProjectMilestone,
    updateProjectMilestone,
    deleteProjectMilestone,
    listProjectUpdates,
    createProjectUpdate,
    updateProjectUpdate,
    archiveProjectUpdate,
    getCycle,
    updateCycle,
    archiveCycle,
    listInitiatives,
    getInitiative,
    createInitiative,
    updateInitiative,
    deleteInitiative,
    listCustomViews,
    listNotifications,
    updateNotification,
    graphql,
  });
});

export const layer = Layer.effect(LinearApi, make);
