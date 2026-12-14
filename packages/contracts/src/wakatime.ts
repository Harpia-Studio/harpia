import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const WakaTimeAuthMode = Schema.Literals(["api_key", "oauth_bearer"]);
export type WakaTimeAuthMode = typeof WakaTimeAuthMode.Type;

export const WakaTimeHeartbeatSource = Schema.Literals(["agent", "file", "active_chat", "manual"]);
export type WakaTimeHeartbeatSource = typeof WakaTimeHeartbeatSource.Type;

export const WakaTimeHeartbeatDeliveryStatus = Schema.Literals(["sent", "queued", "error"]);
export type WakaTimeHeartbeatDeliveryStatus = typeof WakaTimeHeartbeatDeliveryStatus.Type;

export const WakaTimeRecentHeartbeat = Schema.Struct({
  time: Schema.String,
  project: Schema.NullOr(Schema.String),
  entity: Schema.String,
  branch: Schema.NullOr(Schema.String),
  language: Schema.NullOr(Schema.String),
  category: Schema.String,
  isWrite: Schema.Boolean,
  source: WakaTimeHeartbeatSource,
  status: WakaTimeHeartbeatDeliveryStatus,
});
export type WakaTimeRecentHeartbeat = typeof WakaTimeRecentHeartbeat.Type;

export const WakaTimeLocalConfig = Schema.Struct({
  found: Schema.Boolean,
  path: Schema.String,
  hasApiKey: Schema.Boolean,
  maskedApiKey: Schema.NullOr(Schema.String),
  apiUrl: Schema.NullOr(Schema.String),
});
export type WakaTimeLocalConfig = typeof WakaTimeLocalConfig.Type;

export const WakaTimeRelayProject = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  weight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  enabled: Schema.Boolean,
});
export type WakaTimeRelayProject = typeof WakaTimeRelayProject.Type;

export const WakaTimeConfig = Schema.Struct({
  enabled: Schema.Boolean,
  apiUrl: Schema.String,
  authMode: WakaTimeAuthMode,
  hasCredential: Schema.Boolean,
  hasOAuthToken: Schema.Boolean,
  credentialSecretRef: Schema.NullOr(Schema.String),
  trackAgentActivity: Schema.Boolean,
  trackOpenChats: Schema.Boolean,
  showInDetailsPanel: Schema.Boolean,
  heartbeatIntervalSeconds: Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 300 })),
  relayEnabled: Schema.Boolean,
  relayProjects: Schema.Array(WakaTimeRelayProject),
  relayRotationMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
  priorityProjects: Schema.Array(TrimmedNonEmptyString),
});
export type WakaTimeConfig = typeof WakaTimeConfig.Type;

export const WakaTimeStatus = Schema.Struct({
  enabled: Schema.Boolean,
  connected: Schema.Boolean,
  pendingQueueCount: Schema.Int,
  sentCountSession: Schema.Int,
  lastHeartbeatAt: Schema.NullOr(Schema.String),
  lastFlushAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  todaySeconds: Schema.NullOr(Schema.Number),
  todayText: Schema.NullOr(Schema.String),
  activeRelayProject: Schema.NullOr(Schema.String),
  activePriorityRule: Schema.NullOr(Schema.String),
  activeProjects: Schema.Array(Schema.String),
  suppressedProjects: Schema.Array(Schema.String),
  recentHeartbeats: Schema.Array(WakaTimeRecentHeartbeat),
});
export type WakaTimeStatus = typeof WakaTimeStatus.Type;

export const WakaTimeSnapshot = Schema.Struct({
  config: WakaTimeConfig,
  status: WakaTimeStatus,
  localConfig: WakaTimeLocalConfig,
});
export type WakaTimeSnapshot = typeof WakaTimeSnapshot.Type;

export const WakaTimeUpdateConfigInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  apiUrl: Schema.optionalKey(Schema.String),
  authMode: Schema.optionalKey(WakaTimeAuthMode),
  credential: Schema.optionalKey(Schema.NullOr(Schema.String)),
  oauthToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  credentialSecretRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
  importFromLocalConfig: Schema.optionalKey(Schema.Boolean),
  trackAgentActivity: Schema.optionalKey(Schema.Boolean),
  trackOpenChats: Schema.optionalKey(Schema.Boolean),
  showInDetailsPanel: Schema.optionalKey(Schema.Boolean),
  heartbeatIntervalSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 300 })),
  ),
  relayEnabled: Schema.optionalKey(Schema.Boolean),
  relayProjects: Schema.optionalKey(Schema.Array(WakaTimeRelayProject)),
  relayRotationMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
  ),
  priorityProjects: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type WakaTimeUpdateConfigInput = typeof WakaTimeUpdateConfigInput.Type;

export const WakaTimeRecordHeartbeatInput = Schema.Struct({
  entity: TrimmedNonEmptyString,
  project: Schema.optionalKey(Schema.String),
  workspaceProject: Schema.optionalKey(Schema.String),
  projectRootCount: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 })),
  ),
  branch: Schema.optionalKey(Schema.String),
  language: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(
    Schema.Literals(["coding", "ai coding", "debugging", "building", "code reviewing"]),
  ),
  isWrite: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(WakaTimeHeartbeatSource),
});
export type WakaTimeRecordHeartbeatInput = typeof WakaTimeRecordHeartbeatInput.Type;

export const WakaTimeFlushResult = Schema.Struct({
  sentCount: Schema.Int,
  remainingQueueCount: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
});
export type WakaTimeFlushResult = typeof WakaTimeFlushResult.Type;

export const WakaTimeTestConnectionResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  todaySeconds: Schema.NullOr(Schema.Number),
  todayText: Schema.NullOr(Schema.String),
});
export type WakaTimeTestConnectionResult = typeof WakaTimeTestConnectionResult.Type;

export const WakaTimeRefreshTodayInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
});
export type WakaTimeRefreshTodayInput = typeof WakaTimeRefreshTodayInput.Type;

export const WakaTimeErrorCode = Schema.Literals([
  "disabled",
  "invalid_request",
  "network_error",
  "auth_error",
  "storage_error",
]);
export type WakaTimeErrorCode = typeof WakaTimeErrorCode.Type;

export class WakaTimeError extends Schema.TaggedError<WakaTimeError>()("WakaTimeError", {
  code: WakaTimeErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
