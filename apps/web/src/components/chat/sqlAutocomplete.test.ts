import type { DbTableSpec } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getSqlCompletions, tokenizeSql } from "./sqlAutocomplete";

const SAMPLE_TABLES: ReadonlyArray<DbTableSpec> = [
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
        dataType: "varchar",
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
];

describe("sqlAutocomplete", () => {
  it("tokenizes SQL keywords, types, identifiers, strings, and comments", () => {
    const tokens = tokenizeSql(`-- comment\nCREATE TABLE "users" ("id" uuid DEFAULT 'abc');`);
    expect(tokens.some((t) => t.kind === "comment" && t.text === "-- comment")).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "CREATE")).toBe(true);
    expect(tokens.some((t) => t.kind === "ident" && t.text === '"users"')).toBe(true);
    expect(tokens.some((t) => t.kind === "type" && t.text === "uuid")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === "'abc'")).toBe(true);
  });

  it("suggests PostgreSQL types right after a column name inside CREATE TABLE", () => {
    const sql = `CREATE TABLE "orders" (\n  "total" nu`;
    const res = getSqlCompletions(sql, sql.length, SAMPLE_TABLES);
    expect(res).not.toBeNull();
    expect(res?.items.some((i) => i.label === "numeric(10,2)")).toBe(true);
  });

  it("suggests constraints after column type", () => {
    const sql = `CREATE TABLE "orders" (\n  "status" text NOT`;
    const res = getSqlCompletions(sql, sql.length, SAMPLE_TABLES);
    expect(res).not.toBeNull();
    expect(res?.items.some((i) => i.label === "NOT NULL")).toBe(true);
  });

  it("suggests real schema tables after REFERENCES and their columns inside parens", () => {
    const sqlTable = `ALTER TABLE "orders" ADD CONSTRAINT "fk" FOREIGN KEY ("user_id") REFERENCES us`;
    const tableRes = getSqlCompletions(sqlTable, sqlTable.length, SAMPLE_TABLES);
    expect(tableRes?.items.some((i) => i.label === '"users"')).toBe(true);

    const sqlCol = `ALTER TABLE "orders" ADD CONSTRAINT "fk" FOREIGN KEY ("user_id") REFERENCES "users"(`;
    const colRes = getSqlCompletions(sqlCol, sqlCol.length, SAMPLE_TABLES);
    expect(colRes?.items.some((i) => i.label === '"id"')).toBe(true);
    expect(colRes?.items.some((i) => i.label === '"email"')).toBe(true);
  });
});
