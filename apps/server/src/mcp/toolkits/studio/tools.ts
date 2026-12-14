import {
  DbSchemaSpec,
  DbSourceFormat,
  OrchestratorMcpFailure,
  StudioLintReport,
  StudioUiInspectResult,
  StudioUiThemeMode,
  StudioUiViewportPreset,
} from "@harpia/contracts";
import {
  STUDIO_ARTIFACT_OUTPUT_KEY,
  STUDIO_DB_DIAGRAM_TOOL_NAME,
  STUDIO_DB_INTROSPECT_TOOL_NAME,
  STUDIO_UI_INSPECT_TOOL_NAME,
  STUDIO_UI_LINT_TOOL_NAME,
  STUDIO_UI_RENDER_TOOL_NAME,
} from "@harpia/shared/studioArtifact";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DbDiagramService from "../../../studio/DbDiagramService.ts";
import * as UiStudioService from "../../../studio/UiStudioService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const StudioArtifactSummarySchema = Schema.Struct({
  variantCount: Schema.optionalKey(Schema.Number),
  lintErrors: Schema.optionalKey(Schema.Number),
  lintWarnings: Schema.optionalKey(Schema.Number),
  tableCount: Schema.optionalKey(Schema.Number),
  addedTables: Schema.optionalKey(Schema.Number),
  modifiedTables: Schema.optionalKey(Schema.Number),
  removedTables: Schema.optionalKey(Schema.Number),
  riskHighCount: Schema.optionalKey(Schema.Number),
  riskMediumCount: Schema.optionalKey(Schema.Number),
});

const StudioArtifactRefSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  artifactId: Schema.String,
  revision: Schema.Int,
  domain: Schema.Literals(["ui", "db"]),
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  manifestAttachmentId: Schema.String,
  variantAttachmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
  summary: Schema.optionalKey(StudioArtifactSummarySchema),
});

const HtmlText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000));

const StudioUiInspectTool = Tool.make(STUDIO_UI_INSPECT_TOOL_NAME, {
  description:
    "Inspect a real UI screen/component (React Native, React Web, Angular, Vue, HTML) to discover its framework, related files, light/dark theme tokens, icons, @harpia-region markers, and suggested interactive states before building a UI Studio preview.",
  parameters: Schema.Struct({
    entryFile: Schema.String.annotate({
      description: "Absolute or workspace-relative path to the screen/component file.",
    }),
    workspaceRoot: Schema.optional(Schema.String),
  }),
  success: StudioUiInspectResult,
  failure: OrchestratorMcpFailure,
  dependencies: [McpInvocationContext.McpInvocationContext, UiStudioService.UiStudioService],
})
  .annotate(Tool.Title, "Inspect UI Screen")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StudioUiLintTool = Tool.make(STUDIO_UI_LINT_TOOL_NAME, {
  description:
    "Run deterministic anti-slop UI craft checks on inline HTML or workspace files (inert controls, transition-all, pinch-zoom lock, AI gradient/placeholder cliches, layout traps).",
  parameters: Schema.Struct({
    html: Schema.optional(HtmlText),
    files: Schema.optional(Schema.Array(Schema.String)),
    workspaceRoot: Schema.optional(Schema.String),
  }),
  success: StudioLintReport,
  failure: OrchestratorMcpFailure,
  dependencies: [McpInvocationContext.McpInvocationContext, UiStudioService.UiStudioService],
})
  .annotate(Tool.Title, "Lint UI Craft")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StudioUiRenderTool = Tool.make(STUDIO_UI_RENDER_TOOL_NAME, {
  description:
    "Publish an interactive UI Studio artifact inline in this chat thread (zero emulator required). Supports single-screen faithful preview (baseHtml) or Baseline + 1-6 named variants with surgical regionPatches locked to <!-- @harpia-region:ID -->, interactive mock states, 1-click Break-UI stress pack, offline icon extraction, and automatic anti-slop linting. Avoid CSS vh units.",
  parameters: Schema.Struct({
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    subtitle: Schema.optional(Schema.String),
    artifactId: Schema.optional(Schema.String),
    revision: Schema.optional(Schema.Int),
    viewport: Schema.optional(StudioUiViewportPreset),
    theme: Schema.optional(StudioUiThemeMode),
    height: Schema.optional(Schema.Int),
    baseHtml: Schema.optional(HtmlText),
    allowedRegions: Schema.optional(Schema.Array(Schema.String)),
    variants: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.optional(Schema.String),
          label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
          description: Schema.optional(Schema.String),
          html: Schema.optional(HtmlText),
          regionPatches: Schema.optional(Schema.Record(Schema.String, Schema.String)),
        }),
      ),
    ),
    states: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
          label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
          fixture: Schema.optional(Schema.Unknown),
        }),
      ),
    ),
    includeBreakUi: Schema.optional(Schema.Boolean),
    sourceFiles: Schema.optional(Schema.Array(Schema.String)),
    extraIcons: Schema.optional(Schema.Array(Schema.String)),
    workspaceRoot: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    [STUDIO_ARTIFACT_OUTPUT_KEY]: StudioArtifactRefSchema,
    lintSummary: Schema.Struct({
      errorCount: Schema.Int,
      warningCount: Schema.Int,
    }),
    extractedIcons: Schema.Array(Schema.String),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UiStudioService.UiStudioService,
  ],
})
  .annotate(Tool.Title, "Render UI Studio Artifact")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StudioDbIntrospectTool = Tool.make(STUDIO_DB_INTROSPECT_TOOL_NAME, {
  description:
    "Introspect database schemas offline (SQL DDL, TypeORM, Prisma, Drizzle, or JSON) from a workspace directory or any Git ref without checking out branches.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "Directory or file path containing schema/entity/migration definitions.",
    }),
    format: Schema.optional(DbSourceFormat),
    gitRef: Schema.optional(Schema.String),
    repoRoot: Schema.optional(Schema.String),
    tables: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description:
          "Optional table name/glob/substring filters (e.g. ['bids', '*payment*']) to scope large schemas.",
      }),
    ),
  }),
  success: DbSchemaSpec,
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DbDiagramService.DbDiagramService,
  ],
})
  .annotate(Tool.Title, "Introspect Database Schema")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StudioDbDiagramTool = Tool.make(STUDIO_DB_DIAGRAM_TOOL_NAME, {
  description:
    "Publish an interactive, zoomable Database ERD & Before/After Schema Diff artifact inline in this chat thread with deterministic migration risk analysis and SQL DDL preview. Pass `path` (plus optional `beforeRef` like 'main') to introspect real code, or pass `schema` (+ optional `beforeSchema`) to visualize a proposed table design before coding.",
  parameters: Schema.Struct({
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    subtitle: Schema.optional(Schema.String),
    artifactId: Schema.optional(Schema.String),
    revision: Schema.optional(Schema.Int),
    path: Schema.optional(Schema.String),
    repoRoot: Schema.optional(Schema.String),
    format: Schema.optional(DbSourceFormat),
    beforeRef: Schema.optional(Schema.String),
    afterRef: Schema.optional(Schema.String),
    tables: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description:
          "Optional table name/glob/substring filters (e.g. ['bids', '*payment*']) to scope large repos in one call.",
      }),
    ),
    schema: Schema.optional(DbSchemaSpec),
    beforeSchema: Schema.optional(DbSchemaSpec),
  }),
  success: Schema.Struct({
    [STUDIO_ARTIFACT_OUTPUT_KEY]: StudioArtifactRefSchema,
    tableCount: Schema.Int,
    summaryMarkdown: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DbDiagramService.DbDiagramService,
  ],
})
  .annotate(Tool.Title, "Render Database Diagram")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const StudioToolkit = Toolkit.make(
  StudioUiInspectTool,
  StudioUiLintTool,
  StudioUiRenderTool,
  StudioDbIntrospectTool,
  StudioDbDiagramTool,
);
