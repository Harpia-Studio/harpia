import type { DbTableSpec } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeSmartSnap,
  computeTopologicalLayout,
  detectImplicitForeignKeys,
  resolveCardCollision,
} from "./erdSmartLayout";

describe("erdSmartLayout", () => {
  it("pushes a dropped card out of overlap with another card", () => {
    const others = [{ name: "users", x: 320, y: 128, w: 264, h: 180 }];
    const resolved = resolveCardCollision({ x: 330, y: 140, w: 264, h: 120 }, others);
    const overlaps =
      resolved.x < 320 + 264 + 20 &&
      resolved.x + 264 + 20 > 320 &&
      resolved.y < 128 + 180 + 20 &&
      resolved.y + 120 + 20 > 128;
    expect(overlaps).toBe(false);
  });

  it("snaps to nearby table edges and emits smart guides", () => {
    const others = [{ name: "users", x: 320, y: 128, w: 264, h: 180 }];
    const snap = computeSmartSnap(325, 400, others);
    expect(snap.x).toBe(320);
    expect(snap.guideX).toBe(320);
    expect(snap.guideY).toBeNull();
  });

  it("places parent tables to the left of child tables in topological layout", () => {
    const tables: ReadonlyArray<DbTableSpec> = [
      {
        name: "orders",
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
            name: "fk_orders_user",
            fromColumn: "user_id",
            toTable: "users",
            toColumn: "id",
            onDelete: null,
            cardinality: "1:N",
          },
        ],
        indexes: [],
      },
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
            defaultValue: null,
            references: null,
            comment: null,
          },
        ],
        foreignKeys: [],
        indexes: [],
      },
    ];
    const layout = computeTopologicalLayout(tables, 264, 64, 40, () => 120);
    expect(layout.users!.x).toBeLessThan(layout.orders!.x);
  });

  it("detects implicit foreign keys from *_id columns", () => {
    const tables: ReadonlyArray<DbTableSpec> = [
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
            defaultValue: null,
            references: null,
            comment: null,
          },
        ],
        foreignKeys: [],
        indexes: [],
      },
      {
        name: "invoices",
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
            references: null,
            comment: null,
          },
        ],
        foreignKeys: [],
        indexes: [],
      },
    ];
    const hints = detectImplicitForeignKeys(tables);
    expect(hints).toEqual([
      { fromTable: "invoices", fromColumn: "user_id", toTable: "users", toColumn: "id" },
    ]);
  });
});
