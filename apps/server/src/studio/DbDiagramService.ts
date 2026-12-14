// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generating short artifact IDs.
import * as NodeCrypto from "node:crypto";

import {
  type DbSchemaDiff,
  type DbSchemaSpec,
  type DbSourceFormat,
  StudioDbManifest,
  type ThreadId,
} from "@harpia/contracts";
import type { StudioArtifactReference } from "@harpia/shared/studioArtifact";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { introspectDirectoryOrGitRef } from "./DbIntrospector.ts";
import { diffDbSchemas } from "./DbSchemaDiff.ts";

export class StudioDbError extends Schema.TaggedError<StudioDbError>()("StudioDbError", {
  code: Schema.Literals(["invalid_request", "introspect_error", "io_error"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface StudioDbPublishInput {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly subtitle?: string;
  readonly artifactId?: string;
  readonly revision?: number;
  readonly path?: string;
  readonly repoRoot?: string | null;
  readonly format?: DbSourceFormat;
  readonly beforeRef?: string | null;
  readonly afterRef?: string | null;
  readonly tables?: ReadonlyArray<string>;
  readonly schema?: DbSchemaSpec;
  readonly beforeSchema?: DbSchemaSpec;
}

export interface StudioDbPublishResult {
  readonly reference: StudioArtifactReference;
  readonly manifest: StudioDbManifest;
}

export interface DbDiagramServiceShape {
  readonly introspect: (input: {
    readonly path: string;
    readonly format?: DbSourceFormat;
    readonly gitRef?: string | null;
    readonly repoRoot?: string | null;
    readonly tables?: ReadonlyArray<string>;
  }) => Effect.Effect<DbSchemaSpec, StudioDbError>;
  readonly publishDiagram: (
    input: StudioDbPublishInput,
  ) => Effect.Effect<StudioDbPublishResult, StudioDbError>;
}

function matchesTableFilter(tableName: string, patterns: ReadonlyArray<string>): boolean {
  const lower = tableName.toLowerCase();
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.includes("*")) {
      const regex = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
      );
      if (regex.test(lower)) return true;
    } else if (lower === pattern || lower.includes(pattern)) {
      return true;
    }
  }
  return false;
}

function filterSchemaTables(schema: DbSchemaSpec, tables?: ReadonlyArray<string>): DbSchemaSpec {
  if (!tables || tables.length === 0) return schema;
  const filtered = schema.tables.filter((t) => matchesTableFilter(t.name, tables));
  return { ...schema, tables: filtered };
}

export class DbDiagramService extends Context.Service<DbDiagramService, DbDiagramServiceShape>()(
  "harpia/studio/DbDiagramService",
) {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;

  const introspect = Effect.fn("DbDiagramService.introspect")(function* (input: {
    readonly path: string;
    readonly format?: DbSourceFormat;
    readonly gitRef?: string | null;
    readonly repoRoot?: string | null;
    readonly tables?: ReadonlyArray<string>;
  }) {
    if (input.path.trim().length === 0) {
      return yield* new StudioDbError({
        code: "invalid_request",
        detail: "path is required to introspect a database schema.",
      });
    }
    const raw = yield* Effect.try({
      try: () => introspectDirectoryOrGitRef(input),
      catch: (cause) =>
        new StudioDbError({
          code: "introspect_error",
          detail: `Failed to introspect database schema: ${String(cause)}`,
        }),
    });
    return filterSchemaTables(raw, input.tables);
  });

  const publishDiagram = Effect.fn("DbDiagramService.publishDiagram")(function* (
    input: StudioDbPublishInput,
  ) {
    const format: DbSourceFormat = input.format ?? "auto";
    const afterSchema: DbSchemaSpec =
      input.schema !== undefined
        ? filterSchemaTables(input.schema, input.tables)
        : input.path
          ? yield* introspect({
              path: input.path,
              format,
              gitRef: input.afterRef ?? null,
              repoRoot: input.repoRoot ?? null,
              ...(input.tables !== undefined ? { tables: input.tables } : {}),
            })
          : yield* new StudioDbError({
              code: "invalid_request",
              detail: "Provide either a workspace path or an explicit schema object.",
            });

    let diff: DbSchemaDiff | null = null;
    if (input.beforeSchema) {
      diff = diffDbSchemas(filterSchemaTables(input.beforeSchema, input.tables), afterSchema);
    } else if (input.beforeRef && input.beforeRef.trim().length > 0 && input.path) {
      const beforeSchema = yield* introspect({
        path: input.path,
        format,
        gitRef: input.beforeRef.trim(),
        repoRoot: input.repoRoot ?? null,
        ...(input.tables !== undefined ? { tables: input.tables } : {}),
      });
      diff = diffDbSchemas(beforeSchema, afterSchema);
    }

    const artifactId = input.artifactId?.trim() || `db-${NodeCrypto.randomUUID().slice(0, 12)}`;
    const revision = Math.max(1, Math.trunc(input.revision ?? 1));
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    const manifest: StudioDbManifest = {
      schemaVersion: 1,
      domain: "db",
      artifactId,
      revision,
      title: input.title.trim(),
      ...(input.subtitle !== undefined && input.subtitle.trim().length > 0
        ? { subtitle: input.subtitle.trim() }
        : {}),
      createdAt: nowIso,
      sourceFormat: afterSchema.format,
      beforeRef: input.beforeRef?.trim() || null,
      afterRef: input.afterRef?.trim() || null,
      schema: afterSchema,
      diff,
    };

    const manifestAttachmentId = createAttachmentId(input.threadId, "json");
    if (!manifestAttachmentId) {
      return yield* new StudioDbError({
        code: "io_error",
        detail: "Failed to allocate DB manifest attachment id.",
      });
    }
    const manifestPath = resolveAttachmentRelativePath({
      attachmentsDir: config.attachmentsDir,
      relativePath: `${manifestAttachmentId}.json`,
    });
    if (!manifestPath) {
      return yield* new StudioDbError({
        code: "io_error",
        detail: "Failed to resolve DB manifest attachment path.",
      });
    }

    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new StudioDbError({
            code: "io_error",
            detail: `Unable to ensure attachments dir: ${cause.message}`,
          }),
      ),
    );
    const encodeDbManifest = Schema.encodeEffect(Schema.fromJsonString(StudioDbManifest));
    const manifestJson = yield* encodeDbManifest(manifest).pipe(
      Effect.mapError(
        (cause) =>
          new StudioDbError({
            code: "io_error",
            detail: `Unable to serialize DB manifest: ${String(cause)}`,
          }),
      ),
    );
    yield* fs.writeFileString(manifestPath, manifestJson).pipe(
      Effect.mapError(
        (cause) =>
          new StudioDbError({
            code: "io_error",
            detail: `Unable to persist DB manifest: ${cause.message}`,
          }),
      ),
    );

    const riskHighCount = diff ? diff.risks.filter((r) => r.severity === "high").length : 0;
    const riskMediumCount = diff ? diff.risks.filter((r) => r.severity === "medium").length : 0;

    const reference: StudioArtifactReference = {
      schemaVersion: 1,
      artifactId,
      revision,
      domain: "db",
      title: manifest.title,
      ...(manifest.subtitle !== undefined ? { subtitle: manifest.subtitle } : {}),
      manifestAttachmentId,
      summary: {
        tableCount: afterSchema.tables.length,
        ...(diff
          ? {
              addedTables: diff.addedTables,
              modifiedTables: diff.modifiedTables,
              removedTables: diff.removedTables,
              riskHighCount,
              riskMediumCount,
            }
          : {}),
      },
    };

    return { reference, manifest };
  });

  return DbDiagramService.of({
    introspect,
    publishDiagram,
  });
});

export const layer = Layer.effect(DbDiagramService, make);
