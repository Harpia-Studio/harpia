import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const AiMemoryProviderKind = Schema.Literals(["disabled", "akita_cli", "akita_http"]);
export type AiMemoryProviderKind = typeof AiMemoryProviderKind.Type;

export const AiMemoryLinkSource = Schema.Literals(["toml", "git_remote", "folder", "manual"]);
export type AiMemoryLinkSource = typeof AiMemoryLinkSource.Type;

export const AiMemoryRepoLink = Schema.Struct({
  relativePath: Schema.String,
  workspace: Schema.String,
  project: Schema.String,
  source: AiMemoryLinkSource,
  remoteUrl: Schema.NullOr(Schema.String),
});
export type AiMemoryRepoLink = typeof AiMemoryRepoLink.Type;

export const AiMemoryProjectLink = Schema.Struct({
  projectId: Schema.NullOr(Schema.String),
  workspaceRoot: Schema.String,
  workspace: Schema.String,
  project: Schema.String,
  source: AiMemoryLinkSource,
  repoLinks: Schema.Array(AiMemoryRepoLink),
});
export type AiMemoryProjectLink = typeof AiMemoryProjectLink.Type;

export const AiMemoryManualLink = Schema.Struct({
  workspace: TrimmedNonEmptyString,
  project: TrimmedNonEmptyString,
});
export type AiMemoryManualLink = typeof AiMemoryManualLink.Type;

export const AiMemoryConfig = Schema.Struct({
  provider: AiMemoryProviderKind,
  cliBinary: Schema.String,
  httpEndpoint: Schema.NullOr(Schema.String),
  hasToken: Schema.Boolean,
  tokenSecretRef: Schema.NullOr(Schema.String),
  defaultWorkspace: Schema.String,
  autoLinkEnabled: Schema.Boolean,
  manualLinks: Schema.Record(Schema.String, AiMemoryManualLink),
});
export type AiMemoryConfig = typeof AiMemoryConfig.Type;

export const AiMemoryConnectionStatus = Schema.Struct({
  ok: Schema.Boolean,
  provider: AiMemoryProviderKind,
  message: Schema.String,
  latencyMs: Schema.NullOr(Schema.Int),
  totalPages: Schema.NullOr(Schema.Int),
});
export type AiMemoryConnectionStatus = typeof AiMemoryConnectionStatus.Type;

export const AiMemorySnapshot = Schema.Struct({
  config: AiMemoryConfig,
  lastStatus: Schema.NullOr(AiMemoryConnectionStatus),
});
export type AiMemorySnapshot = typeof AiMemorySnapshot.Type;

export const AiMemoryUpdateConfigInput = Schema.Struct({
  provider: Schema.optionalKey(AiMemoryProviderKind),
  cliBinary: Schema.optionalKey(Schema.String),
  httpEndpoint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  token: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tokenSecretRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
  defaultWorkspace: Schema.optionalKey(Schema.String),
  autoLinkEnabled: Schema.optionalKey(Schema.Boolean),
});
export type AiMemoryUpdateConfigInput = typeof AiMemoryUpdateConfigInput.Type;

export const AiMemorySetProjectLinkInput = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  workspace: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
});
export type AiMemorySetProjectLinkInput = typeof AiMemorySetProjectLinkInput.Type;

export const AiMemoryResolveProjectLinkInput = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  workspaceRoot: TrimmedNonEmptyString,
});
export type AiMemoryResolveProjectLinkInput = typeof AiMemoryResolveProjectLinkInput.Type;

export const AiMemoryQueryInput = Schema.Struct({
  query: TrimmedNonEmptyString,
  workspace: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  global: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Int),
});
export type AiMemoryQueryInput = typeof AiMemoryQueryInput.Type;

export const AiMemoryRecentInput = Schema.Struct({
  workspace: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  pathPrefix: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Int),
});
export type AiMemoryRecentInput = typeof AiMemoryRecentInput.Type;

export const AiMemoryReadPageInput = Schema.Struct({
  path: TrimmedNonEmptyString,
  workspace: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
});
export type AiMemoryReadPageInput = typeof AiMemoryReadPageInput.Type;

export const AiMemoryHit = Schema.Struct({
  path: Schema.String,
  title: Schema.String,
  snippet: Schema.String,
  score: Schema.NullOr(Schema.Number),
  workspace: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});
export type AiMemoryHit = typeof AiMemoryHit.Type;

export const AiMemoryQueryResult = Schema.Struct({
  hits: Schema.Array(AiMemoryHit),
  provider: AiMemoryProviderKind,
});
export type AiMemoryQueryResult = typeof AiMemoryQueryResult.Type;

export const AiMemoryPage = Schema.Struct({
  path: Schema.String,
  title: Schema.String,
  content: Schema.String,
  workspace: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
});
export type AiMemoryPage = typeof AiMemoryPage.Type;

export const AiMemoryErrorCode = Schema.Literals([
  "disabled",
  "invalid_request",
  "provider_unavailable",
  "not_found",
  "storage_error",
]);
export type AiMemoryErrorCode = typeof AiMemoryErrorCode.Type;

export class AiMemoryError extends Schema.TaggedError<AiMemoryError>()("AiMemoryError", {
  code: AiMemoryErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
