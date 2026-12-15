import type { DbSchemaSpec } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import { computeLiveDbSchemaDiff } from "./dbSchemaLiveDiff";
import { applySqlDdlToSchema } from "./dbSchemaSqlParser";

const BASE_SCHEMA: DbSchemaSpec = {
  format: "typeorm",
  sourceLabel: "test",
  warnings: [],
  tables: [
    {
      name: "users",
      schema: null,
      sourceFile: null,
      description: null,
      columns: [
        {
          name: "id",
          dataType: "uuid",
          nullable: false,
          primaryKey: true,
          unique: true,
          defaultValue: "gen_random_uuid()",
          references: null,
          comment: null,
        },
        {
          name: "email",
          dataType: "varchar(255)",
          nullable: false,
          primaryKey: false,
          unique: true,
          defaultValue: null,
          references: null,
          comment: null,
        },
        {
          name: "phone",
          dataType: "varchar(32)",
          nullable: true,
          primaryKey: false,
          unique: false,
          defaultValue: null,
          references: null,
          comment: null,
        },
      ],
      foreignKeys: [],
      indexes: [],
    },
  ],
};

describe("dbSchemaSqlParser (Bidirectional SQL DDL <-> ERD)", () => {
  it("applies CREATE TABLE with inline and table-level constraints", () => {
    const res = applySqlDdlToSchema(
      BASE_SCHEMA,
      `
      -- Add organizations and memberships
      CREATE TABLE "organizations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" text NOT NULL UNIQUE
      );
      CREATE TABLE "memberships" (
        "user_id" uuid NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
        "org_id" uuid NOT NULL,
        "role" text NOT NULL DEFAULT 'member',
        PRIMARY KEY ("user_id", "org_id"),
        FOREIGN KEY ("org_id") REFERENCES "organizations" ("id")
      );
      `,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appliedCount).toBe(2);
    expect(res.tables.map((t) => t.name)).toEqual(["users", "organizations", "memberships"]);

    const memberships = res.tables.find((t) => t.name === "memberships");
    expect(memberships?.columns.filter((c) => c.primaryKey).map((c) => c.name)).toEqual([
      "user_id",
      "org_id",
    ]);
    expect(memberships?.foreignKeys).toHaveLength(2);
    expect(memberships?.columns.find((c) => c.name === "role")?.defaultValue).toBe("'member'");
  });

  it("round-trips computeLiveDbSchemaDiff SQL back into an equivalent schema", () => {
    const edited: DbSchemaSpec = {
      ...BASE_SCHEMA,
      tables: [
        {
          ...BASE_SCHEMA.tables[0]!,
          columns: [
            BASE_SCHEMA.tables[0]!.columns[0]!,
            {
              ...BASE_SCHEMA.tables[0]!.columns[1]!,
              dataType: "text",
            },
            {
              name: "last_login_at",
              dataType: "timestamptz",
              nullable: true,
              primaryKey: false,
              unique: false,
              defaultValue: "now()",
              references: null,
              comment: null,
            },
          ],
        },
        {
          name: "sessions",
          schema: null,
          sourceFile: null,
          description: null,
          columns: [
            {
              name: "id",
              dataType: "uuid",
              nullable: false,
              primaryKey: true,
              unique: true,
              defaultValue: "gen_random_uuid()",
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
              name: "fk_sessions_user_id_users",
              fromColumn: "user_id",
              toTable: "users",
              toColumn: "id",
              onDelete: null,
              cardinality: "1:N",
            },
          ],
          indexes: [],
        },
      ],
    };

    const diff = computeLiveDbSchemaDiff(BASE_SCHEMA, edited);
    const replayed = applySqlDdlToSchema(BASE_SCHEMA, diff.migrationSqlPreview);
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) return;

    const users = replayed.tables.find((t) => t.name === "users");
    expect(users?.columns.map((c) => c.name)).toEqual(["id", "email", "last_login_at"]);
    expect(users?.columns.find((c) => c.name === "email")?.dataType).toBe("text");
    expect(users?.columns.find((c) => c.name === "last_login_at")?.defaultValue).toBe("now()");

    const sessions = replayed.tables.find((t) => t.name === "sessions");
    expect(sessions?.foreignKeys).toHaveLength(1);
    expect(sessions?.foreignKeys[0]?.toTable).toBe("users");
  });

  it("handles DROP TABLE and cascades FK cleanup cleanly", () => {
    const res = applySqlDdlToSchema(
      BASE_SCHEMA,
      `
      CREATE TABLE "orders" ("id" uuid PRIMARY KEY, "user_id" uuid REFERENCES "users"("id"));
      DROP TABLE "users";
      `,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.tables.map((t) => t.name)).toEqual(["orders"]);
    expect(res.tables[0]?.foreignKeys).toHaveLength(0);
    expect(res.tables[0]?.columns.find((c) => c.name === "user_id")?.references).toBeNull();
  });

  it("returns ok:false on incomplete SQL without throwing so the ERD stays safe while typing", () => {
    const unclosed = applySqlDdlToSchema(BASE_SCHEMA, `CREATE TABLE "posts" ("id" uuid`);
    expect(unclosed.ok).toBe(false);

    const unknownTable = applySqlDdlToSchema(
      BASE_SCHEMA,
      `ALTER TABLE "ghost" ADD COLUMN "x" text;`,
    );
    expect(unknownTable.ok).toBe(false);
  });
});
