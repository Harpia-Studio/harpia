import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// ── Shared Lint & UI Studio Schemas ──────────────────────────────────────────

export const StudioLintSeverity = Schema.Literals(["error", "warning", "info"]);
export type StudioLintSeverity = typeof StudioLintSeverity.Type;

export const StudioLintIssue = Schema.Struct({
  rule: Schema.String,
  severity: StudioLintSeverity,
  message: Schema.String,
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  snippet: Schema.optionalKey(Schema.String),
});
export type StudioLintIssue = typeof StudioLintIssue.Type;

export const StudioLintReport = Schema.Struct({
  errorCount: Schema.Int,
  warningCount: Schema.Int,
  infoCount: Schema.Int,
  scannedFiles: Schema.Int,
  issues: Schema.Array(StudioLintIssue),
});
export type StudioLintReport = typeof StudioLintReport.Type;

export const StudioUiViewportPreset = Schema.Literals(["mobile", "compact", "tablet", "desktop"]);
export type StudioUiViewportPreset = typeof StudioUiViewportPreset.Type;

export const StudioUiThemeMode = Schema.Literals(["dark", "light"]);
export type StudioUiThemeMode = typeof StudioUiThemeMode.Type;

export const StudioUiVariantSpec = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  isBaseline: Schema.Boolean,
  attachmentId: TrimmedNonEmptyString,
  height: Schema.Number,
  heights: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int]))),
  changedRegions: Schema.Array(Schema.String),
});
export type StudioUiVariantSpec = typeof StudioUiVariantSpec.Type;

export const StudioUiStatePreset = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  isBreakUi: Schema.optionalKey(Schema.Boolean),
  fixture: Schema.optionalKey(Schema.Unknown),
});
export type StudioUiStatePreset = typeof StudioUiStatePreset.Type;

export const StudioUiManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  domain: Schema.Literal("ui"),
  artifactId: TrimmedNonEmptyString,
  revision: Schema.Int,
  title: TrimmedNonEmptyString,
  subtitle: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  defaultViewport: StudioUiViewportPreset,
  defaultTheme: StudioUiThemeMode,
  sourceFiles: Schema.Array(Schema.String),
  extractedIcons: Schema.Array(Schema.String),
  regions: Schema.Array(Schema.String),
  variants: Schema.Array(StudioUiVariantSpec),
  states: Schema.Array(StudioUiStatePreset),
  lint: StudioLintReport,
});
export type StudioUiManifest = typeof StudioUiManifest.Type;

export const StudioUiInspectResult = Schema.Struct({
  entryFile: Schema.String,
  framework: Schema.Literals([
    "react-native-expo",
    "react-web",
    "angular",
    "vue",
    "svelte",
    "html",
    "unknown",
  ]),
  relatedFiles: Schema.Array(Schema.String),
  detectedIcons: Schema.Array(Schema.String),
  detectedIconPacks: Schema.Array(Schema.String),
  detectedRegions: Schema.Array(Schema.String),
  themeTokens: Schema.Struct({
    light: Schema.Record(Schema.String, Schema.String),
    dark: Schema.Record(Schema.String, Schema.String),
  }),
  suggestedStates: Schema.Array(Schema.String),
  guidelines: Schema.Struct({
    source: Schema.Literals(["workspace", "user", "builtin"]),
    path: Schema.NullOr(Schema.String),
    content: Schema.String,
  }),
});
export type StudioUiInspectResult = typeof StudioUiInspectResult.Type;

// ── Database Diagrams & Schema Diff Schemas ──────────────────────────────────

export const DbSourceFormat = Schema.Literals([
  "auto",
  "sql",
  "prisma",
  "typeorm",
  "drizzle",
  "json",
]);
export type DbSourceFormat = typeof DbSourceFormat.Type;

export const DbColumnSpec = Schema.Struct({
  name: TrimmedNonEmptyString,
  dataType: Schema.String,
  nullable: Schema.Boolean,
  primaryKey: Schema.Boolean,
  unique: Schema.Boolean,
  defaultValue: Schema.NullOr(Schema.String),
  references: Schema.NullOr(Schema.String),
  comment: Schema.NullOr(Schema.String),
});
export type DbColumnSpec = typeof DbColumnSpec.Type;

export const DbForeignKeySpec = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  fromColumn: TrimmedNonEmptyString,
  toTable: TrimmedNonEmptyString,
  toColumn: TrimmedNonEmptyString,
  onDelete: Schema.NullOr(Schema.String),
  cardinality: Schema.Literals(["1:1", "1:N"]),
});
export type DbForeignKeySpec = typeof DbForeignKeySpec.Type;

export const DbIndexSpec = Schema.Struct({
  name: Schema.String,
  columns: Schema.Array(Schema.String),
  unique: Schema.Boolean,
});
export type DbIndexSpec = typeof DbIndexSpec.Type;

export const DbTableSpec = Schema.Struct({
  name: TrimmedNonEmptyString,
  schema: Schema.NullOr(Schema.String),
  sourceFile: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  columns: Schema.Array(DbColumnSpec),
  foreignKeys: Schema.Array(DbForeignKeySpec),
  indexes: Schema.Array(DbIndexSpec),
});
export type DbTableSpec = typeof DbTableSpec.Type;

export const DbSchemaSpec = Schema.Struct({
  format: DbSourceFormat,
  sourceLabel: Schema.String,
  tables: Schema.Array(DbTableSpec),
  warnings: Schema.Array(Schema.String),
});
export type DbSchemaSpec = typeof DbSchemaSpec.Type;

export const DbDiffKind = Schema.Literals(["added", "removed", "modified", "unchanged"]);
export type DbDiffKind = typeof DbDiffKind.Type;

export const DbColumnDiff = Schema.Struct({
  name: Schema.String,
  kind: DbDiffKind,
  before: Schema.NullOr(DbColumnSpec),
  after: Schema.NullOr(DbColumnSpec),
  changes: Schema.Array(Schema.String),
});
export type DbColumnDiff = typeof DbColumnDiff.Type;

export const DbTableDiff = Schema.Struct({
  name: Schema.String,
  kind: DbDiffKind,
  columnDiffs: Schema.Array(DbColumnDiff),
  addedForeignKeys: Schema.Array(DbForeignKeySpec),
  removedForeignKeys: Schema.Array(DbForeignKeySpec),
  addedIndexes: Schema.Array(DbIndexSpec),
  removedIndexes: Schema.Array(DbIndexSpec),
});
export type DbTableDiff = typeof DbTableDiff.Type;

export const DbMigrationRiskSeverity = Schema.Literals(["high", "medium", "low"]);
export type DbMigrationRiskSeverity = typeof DbMigrationRiskSeverity.Type;

export const DbMigrationRisk = Schema.Struct({
  code: Schema.String,
  severity: DbMigrationRiskSeverity,
  table: Schema.String,
  column: Schema.NullOr(Schema.String),
  message: Schema.String,
  recommendation: Schema.String,
});
export type DbMigrationRisk = typeof DbMigrationRisk.Type;

export const DbSchemaDiff = Schema.Struct({
  addedTables: Schema.Int,
  removedTables: Schema.Int,
  modifiedTables: Schema.Int,
  unchangedTables: Schema.Int,
  tableDiffs: Schema.Array(DbTableDiff),
  risks: Schema.Array(DbMigrationRisk),
  migrationSqlPreview: Schema.String,
  summaryMarkdown: Schema.String,
});
export type DbSchemaDiff = typeof DbSchemaDiff.Type;

export const StudioDbManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  domain: Schema.Literal("db"),
  artifactId: TrimmedNonEmptyString,
  revision: Schema.Int,
  title: TrimmedNonEmptyString,
  subtitle: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  sourceFormat: DbSourceFormat,
  beforeRef: Schema.NullOr(Schema.String),
  afterRef: Schema.NullOr(Schema.String),
  schema: DbSchemaSpec,
  diff: Schema.NullOr(DbSchemaDiff),
});
export type StudioDbManifest = typeof StudioDbManifest.Type;

export const StudioArtifactDocument = Schema.Union([StudioUiManifest, StudioDbManifest]);
export type StudioArtifactDocument = typeof StudioArtifactDocument.Type;
