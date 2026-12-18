import * as Schema from "effect/Schema";

import { StudioDbManifest, StudioUiManifest } from "./studio.ts";

export const CollabRole = Schema.Literals(["admin", "member"]);
export type CollabRole = typeof CollabRole.Type;

export const CollabVerdictKind = Schema.Literals(["approved", "changes_requested", "comment"]);
export type CollabVerdictKind = typeof CollabVerdictKind.Type;

export const CollabPinStatus = Schema.Literals(["open", "resolved"]);
export type CollabPinStatus = typeof CollabPinStatus.Type;

export const CollabMember = Schema.Struct({
  userId: Schema.String,
  displayName: Schema.String,
  role: CollabRole,
  keyId: Schema.String,
  ed25519PublicKeyDer: Schema.String,
  mlDsa65PublicKeyDer: Schema.NullOr(Schema.String),
  x25519PublicKeyDer: Schema.String,
  mlKem768PublicKeyDer: Schema.String,
  createdAt: Schema.String,
});
export type CollabMember = typeof CollabMember.Type;

export const CollabInvite = Schema.Struct({
  inviteId: Schema.String,
  label: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  usedBy: Schema.NullOr(Schema.String),
  usedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
});
export type CollabInvite = typeof CollabInvite.Type;

export const CollabStatusSnapshot = Schema.Struct({
  connected: Schema.Boolean,
  serverUrl: Schema.NullOr(Schema.String),
  userId: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  role: Schema.NullOr(CollabRole),
  keyId: Schema.NullOr(Schema.String),
  pqcAlgorithm: Schema.String,
});
export type CollabStatusSnapshot = typeof CollabStatusSnapshot.Type;

export const CollabConnectInput = Schema.Struct({
  serverUrl: Schema.String.check(Schema.isMinLength(1)),
  displayName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  token: Schema.String.check(Schema.isMinLength(1)),
  mode: Schema.Literals(["bootstrap", "invite"]),
});
export type CollabConnectInput = typeof CollabConnectInput.Type;

export const CollabBackupKeyExportResult = Schema.Struct({
  backupKey: Schema.String,
  serverUrl: Schema.String,
  userId: Schema.String,
  displayName: Schema.String,
  role: CollabRole,
  keyId: Schema.String,
  exportedAt: Schema.String,
  suggestedFilename: Schema.String,
});
export type CollabBackupKeyExportResult = typeof CollabBackupKeyExportResult.Type;

export const CollabRestoreBackupKeyInput = Schema.Struct({
  backupKey: Schema.String.check(Schema.isMinLength(1)),
  serverUrlOverride: Schema.optional(Schema.String),
});
export type CollabRestoreBackupKeyInput = typeof CollabRestoreBackupKeyInput.Type;

export const CollabCreateInviteInput = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  ttlHours: Schema.optional(Schema.Number),
});
export type CollabCreateInviteInput = typeof CollabCreateInviteInput.Type;

export const CollabCreateInviteResult = Schema.Struct({
  invite: CollabInvite,
  token: Schema.String,
  inviteUri: Schema.String,
});
export type CollabCreateInviteResult = typeof CollabCreateInviteResult.Type;

export const CollabThreadSummary = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  description: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  memberCount: Schema.Int,
  revisionCount: Schema.Int,
  openPinCount: Schema.Int,
});
export type CollabThreadSummary = typeof CollabThreadSummary.Type;

export const CollabPinTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ui-point"),
    variantId: Schema.String,
    xPct: Schema.Number,
    yPct: Schema.Number,
    widthPct: Schema.optional(Schema.Number),
    heightPct: Schema.optional(Schema.Number),
    label: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("db-table"),
    tableName: Schema.String,
    columnName: Schema.optional(Schema.String),
  }),
]);
export type CollabPinTarget = typeof CollabPinTarget.Type;

export const CollabRealtimeEvent = Schema.Struct({
  type: Schema.String,
  threadId: Schema.optional(Schema.String),
  actorId: Schema.optional(Schema.String),
  timestamp: Schema.String,
});
export type CollabRealtimeEvent = typeof CollabRealtimeEvent.Type;

export const CollabPinReply = Schema.Struct({
  replyId: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
});
export type CollabPinReply = typeof CollabPinReply.Type;

export const CollabSpatialPin = Schema.Struct({
  pinId: Schema.String,
  threadId: Schema.String,
  revisionId: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  status: CollabPinStatus,
  target: CollabPinTarget,
  comment: Schema.String,
  forkedAgentThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  replies: Schema.Array(CollabPinReply),
});
export type CollabSpatialPin = typeof CollabSpatialPin.Type;

export const CollabRevision = Schema.Struct({
  revisionId: Schema.String,
  threadId: Schema.String,
  revisionNumber: Schema.Int,
  domain: Schema.Literals(["ui", "db"]),
  authorId: Schema.String,
  authorName: Schema.String,
  title: Schema.String,
  note: Schema.optional(Schema.String),
  createdAt: Schema.String,
  uiManifest: Schema.optional(StudioUiManifest),
  uiVariantHtmlById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  dbManifest: Schema.optional(StudioDbManifest),
});
export type CollabRevision = typeof CollabRevision.Type;

export const CollabMessage = Schema.Struct({
  messageId: Schema.String,
  threadId: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
});
export type CollabMessage = typeof CollabMessage.Type;

export const CollabVerdict = Schema.Struct({
  verdictId: Schema.String,
  threadId: Schema.String,
  revisionId: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  verdict: CollabVerdictKind,
  note: Schema.optional(Schema.String),
  updatedAt: Schema.String,
});
export type CollabVerdict = typeof CollabVerdict.Type;

export const CollabThreadDetail = Schema.Struct({
  thread: CollabThreadSummary,
  members: Schema.Array(CollabMember),
  revisions: Schema.Array(CollabRevision),
  messages: Schema.Array(CollabMessage),
  pins: Schema.Array(CollabSpatialPin),
  verdicts: Schema.Array(CollabVerdict),
});
export type CollabThreadDetail = typeof CollabThreadDetail.Type;

export const CollabCreateThreadInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  description: Schema.optional(Schema.String),
  memberUserIds: Schema.optional(Schema.Array(Schema.String)),
});
export type CollabCreateThreadInput = typeof CollabCreateThreadInput.Type;

export const CollabAddMemberInput = Schema.Struct({
  threadId: Schema.String,
  userId: Schema.String,
});
export type CollabAddMemberInput = typeof CollabAddMemberInput.Type;

export const CollabPublishRevisionInput = Schema.Struct({
  threadId: Schema.String,
  domain: Schema.Literals(["ui", "db"]),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  note: Schema.optional(Schema.String),
  manifestAttachmentId: Schema.optional(Schema.String),
  uiManifest: Schema.optional(StudioUiManifest),
  uiVariantHtmlById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  dbManifest: Schema.optional(StudioDbManifest),
});
export type CollabPublishRevisionInput = typeof CollabPublishRevisionInput.Type;

export const CollabSendMessageInput = Schema.Struct({
  threadId: Schema.String,
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
});
export type CollabSendMessageInput = typeof CollabSendMessageInput.Type;

export const CollabCreatePinInput = Schema.Struct({
  threadId: Schema.String,
  revisionId: Schema.String,
  target: CollabPinTarget,
  comment: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  forkedAgentThreadId: Schema.optional(Schema.String),
});
export type CollabCreatePinInput = typeof CollabCreatePinInput.Type;

export const CollabReplyPinInput = Schema.Struct({
  threadId: Schema.String,
  pinId: Schema.String,
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
});
export type CollabReplyPinInput = typeof CollabReplyPinInput.Type;

export const CollabSetPinStatusInput = Schema.Struct({
  threadId: Schema.String,
  pinId: Schema.String,
  status: CollabPinStatus,
});
export type CollabSetPinStatusInput = typeof CollabSetPinStatusInput.Type;

export const CollabSetVerdictInput = Schema.Struct({
  threadId: Schema.String,
  revisionId: Schema.String,
  verdict: CollabVerdictKind,
  note: Schema.optional(Schema.String),
});
export type CollabSetVerdictInput = typeof CollabSetVerdictInput.Type;

export const StudioContextualDbInput = Schema.Struct({
  workspaceRoot: Schema.String.check(Schema.isMinLength(1)),
  touchedFiles: Schema.optional(Schema.Array(Schema.String)),
  beforeRef: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StudioContextualDbInput = typeof StudioContextualDbInput.Type;

export class CollabRpcError extends Schema.TaggedError<CollabRpcError>()("CollabRpcError", {
  message: Schema.String,
}) {}

export const StudioContextualDbResult = Schema.Struct({
  manifest: StudioDbManifest,
  matchedTables: Schema.Array(Schema.String),
  totalTablesInRepo: Schema.Int,
});
export type StudioContextualDbResult = typeof StudioContextualDbResult.Type;

export const CollabHostExposure = Schema.Literals(["local", "tailscale", "ngrok"]);
export type CollabHostExposure = typeof CollabHostExposure.Type;

export const CollabHostStatus = Schema.Struct({
  running: Schema.Boolean,
  host: Schema.String,
  port: Schema.Int,
  localUrl: Schema.String,
  lanUrl: Schema.NullOr(Schema.String),
  tailscaleAvailable: Schema.Boolean,
  tailscaleIp: Schema.NullOr(Schema.String),
  tailscaleDnsName: Schema.NullOr(Schema.String),
  tailscaleUrl: Schema.NullOr(Schema.String),
  ngrokAvailable: Schema.Boolean,
  ngrokUrl: Schema.NullOr(Schema.String),
  publicUrl: Schema.String,
  exposure: CollabHostExposure,
  autoStart: Schema.Boolean,
  dbPath: Schema.String,
  bootstrapToken: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  logs: Schema.Array(Schema.String),
});
export type CollabHostStatus = typeof CollabHostStatus.Type;

export const CollabHostStartInput = Schema.Struct({
  host: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Int),
  exposure: Schema.optional(CollabHostExposure),
  autoStart: Schema.optional(Schema.Boolean),
  ngrokDomain: Schema.optional(Schema.String),
  autoConnectAdminDisplayName: Schema.optional(Schema.String),
});
export type CollabHostStartInput = typeof CollabHostStartInput.Type;
