// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp fixtures for Studio unit tests.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp fixtures for Studio unit tests.
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@harpia/contracts";
import { studioArtifactFromToolItem } from "@harpia/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as DbDiagramService from "./DbDiagramService.ts";
import { buildContextualDbDiagram } from "./ContextualDbService.ts";
import {
  parseDrizzleSchema,
  parsePrismaSchema,
  parseSqlSchema,
  parseTypeOrmSchema,
} from "./DbIntrospector.ts";
import { diffDbSchemas } from "./DbSchemaDiff.ts";
import { buildIconSprite, discoverIconNames } from "./UiIconExtractor.ts";
import { lintUiSources } from "./UiLint.ts";
import * as UiStudioService from "./UiStudioService.ts";

describe("UI Studio Engine", () => {
  it("flags anti-slop errors and warnings deterministically", () => {
    const dirty = [
      '<a href="#">TODO coming soon</a>',
      '<div class="transition-all from-purple-500 to-pink-500 bg-clip-text">Lorem ipsum</div>',
      '<meta name="viewport" content="width=device-width, user-scalable=no">',
    ].join("\n");
    const report = lintUiSources([{ file: "bad.html", content: dirty }]);
    expect(report.errorCount).toBeGreaterThanOrEqual(3);
    expect(report.warningCount).toBeGreaterThanOrEqual(2);
    expect(report.issues.some((i) => i.rule === "inert-href")).toBe(true);
    expect(report.issues.some((i) => i.rule === "transition-all")).toBe(true);
    expect(report.issues.some((i) => i.rule === "pinch-zoom-lock")).toBe(true);
    expect(report.issues.some((i) => i.rule === "ai-placeholder-cast")).toBe(true);

    const clean = lintUiSources([
      { file: "good.html", content: '<button type="button" class="rounded-md px-3">Save</button>' },
    ]);
    expect(clean.errorCount).toBe(0);
    expect(clean.warningCount).toBe(0);
  });

  it("enforces fail-closed region locking and wraps changed regions", () => {
    const base =
      "<!-- @harpia-region:header --><header>Old</header><!-- @/harpia-region:header --><!-- @harpia-region:body --><main>Body</main><!-- @/harpia-region:body -->";

    const ok = UiStudioService.applyRegionPatches(base, { header: "<header>New</header>" }, [
      "header",
    ]);
    expect("html" in ok).toBe(true);
    if ("html" in ok) {
      expect(ok.changedRegions).toEqual(["header"]);
      expect(ok.html).toContain('data-harpia-changed-region="true"');
      expect(ok.html).toContain("<header>New</header>");
      expect(ok.html).toContain("<main>Body</main>");
    }

    const denied = UiStudioService.applyRegionPatches(base, { body: "<main>Hacked</main>" }, [
      "header",
    ]);
    expect("error" in denied).toBe(true);
  });

  it("discovers icon names from HTML + fixtures and builds an inline SVG sprite", () => {
    const icons = discoverIconNames(
      ["<svg><use href='#ic-home'/></svg><script>ic('search')</script>"],
      { tabs: [{ icon: "bell", activeIcon: "settings" }] },
    );
    expect(icons).toEqual(expect.arrayContaining(["home", "search", "bell", "settings"]));
    const sprite = buildIconSprite(icons);
    expect(sprite.extractedIcons).toEqual(expect.arrayContaining(["home", "search", "bell"]));
    expect(sprite.svgSprite).toContain('<symbol id="ic-home"');
  });

  it.effect("inspects source screens and publishes a multi-variant UI Studio artifact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-studio-ui-" });

        const screenFile = NodePath.join(baseDir, "DashboardScreen.tsx");
        NodeFS.writeFileSync(
          screenFile,
          [
            'import { View, Text } from "react-native";',
            'import { Ionicons } from "@expo/vector-icons";',
            "export function DashboardScreen() { return <View><Ionicons name='home' /><Text>loading</Text></View>; }",
          ].join("\n"),
        );

        let publishCounter = 0;
        const stubHtmlRender = Layer.succeed(
          HtmlRender.HtmlRender,
          HtmlRender.HtmlRender.of({
            prepare: () => Effect.die("unused"),
            preview: () => Effect.die("unused"),
            publish: (input) =>
              Effect.sync(() => {
                publishCounter += 1;
                return {
                  attachmentId: `thread-1-00000000-0000-0000-0000-00000000000${publishCounter}-html`,
                  title: input.title,
                  height: input.height,
                };
              }),
          }),
        );

        const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-ui-test-" });
        const studioLayer = UiStudioService.layer.pipe(
          Layer.provide(configLayer),
          Layer.provide(stubHtmlRender),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* UiStudioService.UiStudioService;
          const inspected = yield* service.inspectScreen({
            entryFile: screenFile,
            workspaceRoot: baseDir,
          });
          expect(inspected.framework).toBe("react-native-expo");
          expect(inspected.detectedIconPacks).toContain("@expo/vector-icons");
          expect(inspected.suggestedStates).toContain("loading");

          const result = yield* service.renderArtifact({
            threadId: ThreadId.make("thread-1"),
            title: "Dashboard Exploration",
            viewport: "mobile",
            baseHtml:
              "<!doctype html><html><body><!-- @harpia-region:hero --><h1>Base</h1><!-- @/harpia-region:hero --></body></html>",
            allowedRegions: ["hero"],
            variants: [
              {
                label: "1. Compact Hero",
                regionPatches: { hero: "<h1>Compact</h1>" },
              },
            ],
          });

          expect(result.manifest.variants).toHaveLength(2);
          expect(result.manifest.states.some((s) => s.isBreakUi === true)).toBe(true);
          expect(result.reference.domain).toBe("ui");
          expect(result.reference.variantAttachmentIds).toHaveLength(2);

          // Verify compact tool output extraction round-trip (direct and via deferred tool_call proxy).
          const extracted = studioArtifactFromToolItem({
            toolName: "harpia.studio_ui_render",
            output: { studioArtifact: result.reference },
          });
          expect(extracted?.artifactId).toBe(result.reference.artifactId);
          expect(extracted?.manifestAttachmentId).toBe(result.reference.manifestAttachmentId);

          const extractedProxied = studioArtifactFromToolItem({
            toolName: "harpia.tool_call",
            input: { name: "studio_ui_render", arguments: { title: "Dashboard Exploration" } },
            output: JSON.stringify({ studioArtifact: result.reference }),
          });
          expect(extractedProxied?.artifactId).toBe(result.reference.artifactId);
          expect(extractedProxied?.manifestAttachmentId).toBe(
            result.reference.manifestAttachmentId,
          );
        }).pipe(Effect.provide(studioLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});

describe("Database Diagrams & Schema Diff Engine", () => {
  it("parses SQL DDL, Prisma, TypeORM, and Drizzle schemas offline", () => {
    const sqlTables = parseSqlSchema([
      {
        path: "schema.sql",
        content: `
          CREATE TABLE users (
            id uuid PRIMARY KEY,
            email varchar(255) NOT NULL UNIQUE
          );
          CREATE TABLE invoices (
            id uuid PRIMARY KEY,
            user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            total numeric NOT NULL DEFAULT 0
          );
          CREATE INDEX idx_invoices_user_id ON invoices (user_id);
        `,
      },
    ]);
    expect(sqlTables).toHaveLength(2);
    expect(sqlTables[1]?.foreignKeys[0]).toMatchObject({
      fromColumn: "user_id",
      toTable: "users",
      toColumn: "id",
      onDelete: "CASCADE",
    });
    expect(sqlTables[1]?.indexes).toHaveLength(1);

    const prismaTables = parsePrismaSchema([
      {
        path: "schema.prisma",
        content: `
          model Organization {
            id String @id
            name String
            @@map("organizations")
          }
          model Member {
            id String @id
            orgId String
            org Organization @relation(fields: [orgId], references: [id])
          }
        `,
      },
    ]);
    expect(prismaTables.map((t) => t.name)).toEqual(["organizations", "Member"]);
    expect(prismaTables[1]?.foreignKeys[0]?.fromColumn).toBe("orgId");

    const typeormTables = parseTypeOrmSchema([
      {
        path: "task.entity.ts",
        content: `
          @Entity("tasks")
          export class TaskEntity {
            @PrimaryGeneratedColumn("uuid")
            id: string;

            @Column({ type: "varchar", nullable: false })
            title: string;

            @ManyToOne(() => ProjectEntity, { onDelete: "CASCADE" })
            @JoinColumn({ name: "project_id" })
            project: ProjectEntity;
          }
        `,
      },
    ]);
    expect(typeormTables).toHaveLength(1);
    expect(typeormTables[0]?.name).toBe("tasks");
    expect(typeormTables[0]?.foreignKeys[0]?.fromColumn).toBe("project_id");

    const drizzleTables = parseDrizzleSchema([
      {
        path: "schema.ts",
        content: `
          export const sessions = pgTable("sessions", {
            id: text("id").primaryKey(),
            userId: text("user_id").notNull().references(() => users.id),
          });
        `,
      },
    ]);
    expect(drizzleTables).toHaveLength(1);
    expect(drizzleTables[0]?.columns.map((c) => c.name)).toEqual(["id", "user_id"]);
    expect(drizzleTables[0]?.foreignKeys[0]?.toTable).toBe("users");
  });

  it("computes Before/After schema diffs, migration risks, and SQL DDL preview", () => {
    const before = {
      format: "sql" as const,
      sourceLabel: "main",
      warnings: [],
      tables: parseSqlSchema([
        {
          path: "before.sql",
          content: `
            CREATE TABLE users (id uuid PRIMARY KEY, email varchar(255) NOT NULL, legacy_col text);
            CREATE TABLE old_audit (id uuid PRIMARY KEY);
          `,
        },
      ]),
    };
    const after = {
      format: "sql" as const,
      sourceLabel: "working tree",
      warnings: [],
      tables: parseSqlSchema([
        {
          path: "after.sql",
          content: `
            CREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL, tenant_id uuid NOT NULL);
            CREATE TABLE payments (
              id uuid PRIMARY KEY,
              user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE
            );
          `,
        },
      ]),
    };

    const diff = diffDbSchemas(before, after);
    expect(diff.addedTables).toBe(1);
    expect(diff.removedTables).toBe(1);
    expect(diff.modifiedTables).toBe(1);

    const riskCodes = diff.risks.map((r) => r.code);
    expect(riskCodes).toContain("DROP_TABLE");
    expect(riskCodes).toContain("DROP_COLUMN");
    expect(riskCodes).toContain("NOT_NULL_NO_DEFAULT");
    expect(riskCodes).toContain("TYPE_CHANGE");
    expect(riskCodes).toContain("UNINDEXED_FK");
    expect(riskCodes).toContain("CASCADE_DELETE");
    expect(diff.migrationSqlPreview).toContain('CREATE TABLE "payments"');
    expect(diff.migrationSqlPreview).toContain('-- HIGH RISK: DROP TABLE "old_audit"');
  });

  it.effect("publishes a DB Diagram artifact and extracts its compact reference", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-studio-db-" });
        const sqlFile = NodePath.join(baseDir, "schema.sql");
        NodeFS.writeFileSync(
          sqlFile,
          "CREATE TABLE accounts (id uuid PRIMARY KEY, name text NOT NULL);",
        );

        const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-db-test-" });
        const dbLayer = DbDiagramService.layer.pipe(
          Layer.provide(configLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* DbDiagramService.DbDiagramService;
          const result = yield* service.publishDiagram({
            threadId: ThreadId.make("thread-2"),
            title: "Accounts Schema",
            path: baseDir,
          });
          expect(result.reference.domain).toBe("db");
          expect(result.reference.summary?.tableCount).toBe(1);
          const extracted = studioArtifactFromToolItem({
            toolName: "harpia.studio_db_diagram",
            output: { studioArtifact: result.reference },
          });
          expect(extracted?.manifestAttachmentId).toBe(result.reference.manifestAttachmentId);
        }).pipe(Effect.provide(dbLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect("ContextualDbService filters to touched tables plus 1-hop FK neighbors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-ctx-db-" });
        NodeFS.writeFileSync(
          NodePath.join(baseDir, "schema.sql"),
          [
            "CREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL);",
            "CREATE TABLE invoices (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id));",
            "CREATE TABLE audit_logs (id uuid PRIMARY KEY, message text);",
            "CREATE TABLE unrelated_settings (id uuid PRIMARY KEY, flag boolean);",
          ].join("\n"),
        );

        const result = buildContextualDbDiagram(
          {
            workspaceRoot: baseDir,
            touchedFiles: ["src/invoices/invoices.service.ts"],
          },
          "2026-12-14T21:00:00.000Z",
        );

        expect(result.totalTablesInRepo).toBe(4);
        expect(result.matchedTables).toEqual(["invoices"]);
        expect(result.manifest.schema.tables.map((t) => t.name).sort()).toEqual([
          "invoices",
          "users",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
