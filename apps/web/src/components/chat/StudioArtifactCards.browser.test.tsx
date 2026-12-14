import "~/index.css";

import type { EnvironmentId, StudioDbManifest, StudioUiManifest } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { StudioDbArtifactCard } from "./StudioDbArtifactCard";
import { StudioUiArtifactCard } from "./StudioUiArtifactCard";

const sampleDbManifest: StudioDbManifest = {
  schemaVersion: 1,
  domain: "db",
  artifactId: "db-test-1",
  revision: 1,
  title: "BidChex Payments Schema",
  createdAt: "2026-12-14T15:00:00.000Z",
  sourceFormat: "typeorm",
  beforeRef: "main",
  afterRef: null,
  schema: {
    format: "typeorm",
    sourceLabel: "working tree",
    warnings: [],
    tables: [
      {
        name: "users",
        schema: null,
        sourceFile: "user.entity.ts",
        description: null,
        columns: [
          {
            name: "id",
            dataType: "uuid",
            nullable: false,
            primaryKey: true,
            unique: true,
            defaultValue: null,
            references: null,
            comment: null,
          },
          {
            name: "email",
            dataType: "text",
            nullable: false,
            primaryKey: false,
            unique: true,
            defaultValue: null,
            references: null,
            comment: null,
          },
        ],
        foreignKeys: [],
        indexes: [],
      },
      {
        name: "payments",
        schema: null,
        sourceFile: "payment.entity.ts",
        description: null,
        columns: [
          {
            name: "id",
            dataType: "uuid",
            nullable: false,
            primaryKey: true,
            unique: true,
            defaultValue: null,
            references: null,
            comment: null,
          },
          {
            name: "user_id",
            dataType: "uuid",
            nullable: false,
            primaryKey: false,
            unique: false,
            defaultValue: null,
            references: "users.id",
            comment: null,
          },
        ],
        foreignKeys: [
          {
            name: null,
            fromColumn: "user_id",
            toTable: "users",
            toColumn: "id",
            onDelete: "CASCADE",
            cardinality: "1:N",
          },
        ],
        indexes: [],
      },
    ],
  },
  diff: {
    addedTables: 1,
    removedTables: 0,
    modifiedTables: 1,
    unchangedTables: 0,
    tableDiffs: [
      {
        name: "users",
        kind: "modified",
        columnDiffs: [
          {
            name: "id",
            kind: "unchanged",
            before: {
              name: "id",
              dataType: "uuid",
              nullable: false,
              primaryKey: true,
              unique: true,
              defaultValue: null,
              references: null,
              comment: null,
            },
            after: {
              name: "id",
              dataType: "uuid",
              nullable: false,
              primaryKey: true,
              unique: true,
              defaultValue: null,
              references: null,
              comment: null,
            },
            changes: [],
          },
          {
            name: "email",
            kind: "modified",
            before: {
              name: "email",
              dataType: "varchar(255)",
              nullable: false,
              primaryKey: false,
              unique: true,
              defaultValue: null,
              references: null,
              comment: null,
            },
            after: {
              name: "email",
              dataType: "text",
              nullable: false,
              primaryKey: false,
              unique: true,
              defaultValue: null,
              references: null,
              comment: null,
            },
            changes: ["type: varchar(255) -> text"],
          },
        ],
        addedForeignKeys: [],
        removedForeignKeys: [],
        addedIndexes: [],
        removedIndexes: [],
      },
      {
        name: "payments",
        kind: "added",
        columnDiffs: [
          {
            name: "id",
            kind: "added",
            before: null,
            after: {
              name: "id",
              dataType: "uuid",
              nullable: false,
              primaryKey: true,
              unique: true,
              defaultValue: null,
              references: null,
              comment: null,
            },
            changes: ["added"],
          },
          {
            name: "user_id",
            kind: "added",
            before: null,
            after: {
              name: "user_id",
              dataType: "uuid",
              nullable: false,
              primaryKey: false,
              unique: false,
              defaultValue: null,
              references: "users.id",
              comment: null,
            },
            changes: ["added"],
          },
        ],
        addedForeignKeys: [],
        removedForeignKeys: [],
        addedIndexes: [],
        removedIndexes: [],
      },
    ],
    risks: [
      {
        code: "UNINDEXED_FK",
        severity: "medium",
        table: "payments",
        column: "user_id",
        message: 'Foreign key "payments.user_id" -> "users.id" has no covering index.',
        recommendation: 'Add an index on "payments"("user_id").',
      },
    ],
    migrationSqlPreview: 'CREATE TABLE "payments" (\n  "id" uuid PRIMARY KEY\n);',
    summaryMarkdown: "Tables: +1 added, ~1 modified, -0 removed (0 unchanged).",
  },
};

const sampleUiManifest: StudioUiManifest = {
  schemaVersion: 1,
  domain: "ui",
  artifactId: "ui-test-1",
  revision: 1,
  title: "Mobile Home Exploration",
  createdAt: "2026-12-14T15:00:00.000Z",
  defaultViewport: "mobile",
  defaultTheme: "dark",
  sourceFiles: ["apps/mobile/src/HomeScreen.tsx"],
  extractedIcons: ["home", "bell"],
  regions: ["header"],
  variants: [
    {
      id: "baseline",
      label: "0. Baseline",
      isBaseline: true,
      attachmentId: "thread-1-00000000-0000-0000-0000-000000000001-html",
      height: 700,
      changedRegions: [],
    },
    {
      id: "v1",
      label: "1. Compact Header",
      isBaseline: false,
      attachmentId: "thread-1-00000000-0000-0000-0000-000000000002-html",
      height: 700,
      changedRegions: ["header"],
    },
  ],
  states: [
    { id: "default", label: "Default" },
    { id: "break-ui", label: "Break UI", isBreakUi: true, fixture: { mode: "break-ui" } },
  ],
  lint: {
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    scannedFiles: 2,
    issues: [],
  },
};

describe("Studio Artifact Cards (Browser)", () => {
  it("renders interactive DB Diagram ERD, Risks, SQL Preview, and zoom/filter controls", async () => {
    await using _screen = await render(
      <div className="p-4">
        <StudioDbArtifactCard manifest={sampleDbManifest} />
      </div>,
      { router: false },
    );

    await expect.element(page.getByText("BidChex Payments Schema")).toBeVisible();
    await expect.element(page.getByText("users")).toBeVisible();
    await expect.element(page.getByText("payments")).toBeVisible();
    await expect.element(page.getByText("1:N")).toBeVisible();

    // Switch to Risks tab
    await page.getByRole("button", { name: /Risks \(1\)/ }).click();
    await expect.element(page.getByText("UNINDEXED_FK")).toBeVisible();

    // Switch to SQL Preview tab
    await page.getByRole("button", { name: /SQL Preview/ }).click();
    await expect.element(page.getByText(/CREATE TABLE "payments"/)).toBeVisible();

    // Switch back to ERD and test filter
    await page.getByRole("button", { name: /^ERD$/ }).click();
    await page.getByPlaceholder("Filter tables...").fill("payments");
    await expect.element(page.getByText("payments")).toBeVisible();
  });

  it("renders UI Studio workbench with segmented variants, Split, Diff, Theme, State menu, and Lint drawer", async () => {
    await using _screen = await render(
      <div className="h-[700px] w-[520px]">
        <StudioUiArtifactCard
          environmentId={"local" as EnvironmentId}
          manifest={sampleUiManifest}
          mode="panel"
        />
      </div>,
      { router: false },
    );

    await expect.element(page.getByRole("button", { name: "Base" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "V1" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Split Before and After" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Highlight changed regions" }))
      .toBeVisible();

    // Toggle Lint drawer
    await page.getByRole("button", { name: "Toggle lint report" }).click();
    await expect.element(page.getByText(/Zero anti-slop or craft issues detected/)).toBeVisible();

    // Toggle Dark -> Light (footer reflects active device + mode)
    await page.getByRole("button", { name: "Toggle preview theme" }).click();
    await expect.element(page.getByText(/iPhone · 390×844.*light/)).toBeVisible();

    // Switch device frame to Android
    await page.getByRole("button", { name: "Switch device frame" }).click();
    await page.getByRole("menuitem", { name: /Android/ }).click();
    await expect.element(page.getByText(/Android · 412×915.*light/)).toBeVisible();

    // Switch to 1080p responsive desktop preset
    await page.getByRole("button", { name: "Switch device frame" }).click();
    await page.getByRole("menuitem", { name: /Full HD 1080p/ }).click();
    await expect.element(page.getByText(/1080p · 1920×1080.*light/)).toBeVisible();

    // Open State dropdown and switch to Break UI
    await page.getByRole("button", { name: "Preview state" }).click();
    await page.getByRole("menuitem", { name: "Break UI" }).click();
    await expect.element(page.getByText("Break UI")).toBeVisible();
  });
});
