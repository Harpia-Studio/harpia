import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PluginSourceKind = Schema.Literals(["git", "local"]);
export type PluginSourceKind = typeof PluginSourceKind.Type;

export const PluginRepoType = Schema.Literals([
  "marketplace",
  "single-plugin",
  "multi-plugin",
  "skills-only",
]);
export type PluginRepoType = typeof PluginRepoType.Type;

export const PluginSkillBrief = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  path: TrimmedNonEmptyString,
  hasScripts: Schema.optionalKey(Schema.Boolean),
  hasReferences: Schema.optionalKey(Schema.Boolean),
});
export type PluginSkillBrief = typeof PluginSkillBrief.Type;

export const PluginSkillEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  path: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  source: Schema.Literals(["managed", "plugin", "discovered"]),
  pluginId: Schema.optionalKey(Schema.String),
  pluginName: Schema.optionalKey(Schema.String),
  sourceId: Schema.optionalKey(Schema.String),
  sourceName: Schema.optionalKey(Schema.String),
  providers: Schema.optionalKey(Schema.Array(Schema.String)),
  hasScripts: Schema.optionalKey(Schema.Boolean),
  hasReferences: Schema.optionalKey(Schema.Boolean),
});
export type PluginSkillEntry = typeof PluginSkillEntry.Type;

export const PluginCatalogItem = Schema.Struct({
  pluginId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  displayName: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.String),
  sourcePath: TrimmedNonEmptyString,
  skills: Schema.Array(PluginSkillBrief),
  hookCount: Schema.Number,
  mcpServerNames: Schema.Array(Schema.String),
  installed: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type PluginCatalogItem = typeof PluginCatalogItem.Type;

export const PluginSourceSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  kind: PluginSourceKind,
  urlOrPath: TrimmedNonEmptyString,
  commitSha: Schema.optionalKey(Schema.String),
  lastSyncedAt: Schema.optionalKey(Schema.String),
  managed: Schema.Boolean,
  repoType: PluginRepoType,
  plugins: Schema.Array(PluginCatalogItem),
  error: Schema.optionalKey(Schema.String),
});
export type PluginSourceSummary = typeof PluginSourceSummary.Type;

export const PluginAgentTarget = Schema.Struct({
  agent: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  active: Schema.Boolean,
});
export type PluginAgentTarget = typeof PluginAgentTarget.Type;

export const PluginsOverview = Schema.Struct({
  sources: Schema.Array(PluginSourceSummary),
  standaloneSkills: Schema.Array(PluginSkillEntry),
  discoveredSkills: Schema.Array(PluginSkillEntry),
  agentTargets: Schema.Array(PluginAgentTarget),
});
export type PluginsOverview = typeof PluginsOverview.Type;

export const PluginsAddSourceInput = Schema.Struct({
  urlOrPath: TrimmedNonEmptyString,
  name: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PluginsAddSourceInput = typeof PluginsAddSourceInput.Type;

export const PluginsSourceIdInput = Schema.Struct({
  sourceId: TrimmedNonEmptyString,
});
export type PluginsSourceIdInput = typeof PluginsSourceIdInput.Type;

export const PluginsPluginActionInput = Schema.Struct({
  sourceId: TrimmedNonEmptyString,
  pluginName: TrimmedNonEmptyString,
});
export type PluginsPluginActionInput = typeof PluginsPluginActionInput.Type;

export const PluginsTogglePluginInput = Schema.Struct({
  sourceId: TrimmedNonEmptyString,
  pluginName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type PluginsTogglePluginInput = typeof PluginsTogglePluginInput.Type;

export const PluginsAddSkillInput = Schema.Struct({
  mode: Schema.Literals(["create", "local", "github"]),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
  localPath: Schema.optionalKey(TrimmedNonEmptyString),
  githubUrl: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PluginsAddSkillInput = typeof PluginsAddSkillInput.Type;

export const PluginsUpdateSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  content: Schema.String,
});
export type PluginsUpdateSkillInput = typeof PluginsUpdateSkillInput.Type;

export const PluginsRemoveSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString,
});
export type PluginsRemoveSkillInput = typeof PluginsRemoveSkillInput.Type;

export const PluginsToggleSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type PluginsToggleSkillInput = typeof PluginsToggleSkillInput.Type;

export const PluginsToggleSkillResult = Schema.Struct({
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type PluginsToggleSkillResult = typeof PluginsToggleSkillResult.Type;

export const PluginsReadSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PluginsReadSkillInput = typeof PluginsReadSkillInput.Type;

export const PluginsReadSkillResult = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  content: Schema.String,
  editable: Schema.Boolean,
});
export type PluginsReadSkillResult = typeof PluginsReadSkillResult.Type;

export const PluginsRemovedResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type PluginsRemovedResult = typeof PluginsRemovedResult.Type;

export class PluginsServiceError extends Schema.TaggedError<PluginsServiceError>()(
  "PluginsServiceError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
