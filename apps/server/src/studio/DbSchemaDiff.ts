import type {
  DbColumnDiff,
  DbColumnSpec,
  DbForeignKeySpec,
  DbIndexSpec,
  DbMigrationRisk,
  DbSchemaDiff,
  DbSchemaSpec,
  DbTableDiff,
  DbTableSpec,
} from "@harpia/contracts";

function fkKey(fk: DbForeignKeySpec): string {
  return `${fk.fromColumn.toLowerCase()}->${fk.toTable.toLowerCase()}.${fk.toColumn.toLowerCase()}`;
}

function idxKey(idx: DbIndexSpec): string {
  return `${idx.unique ? "u:" : "i:"}${idx.columns.map((c) => c.toLowerCase()).join(",")}`;
}

function isFkIndexed(table: DbTableSpec, fk: DbForeignKeySpec): boolean {
  const colLower = fk.fromColumn.toLowerCase();
  const col = table.columns.find((c) => c.name.toLowerCase() === colLower);
  if (col && (col.primaryKey || col.unique)) return true;
  return table.indexes.some(
    (idx) => idx.columns.length > 0 && idx.columns[0]?.toLowerCase() === colLower,
  );
}

function formatSqlColumnDef(col: DbColumnSpec): string {
  const parts = [`"${col.name}"`, col.dataType];
  if (col.primaryKey) parts.push("PRIMARY KEY");
  if (!col.nullable && !col.primaryKey) parts.push("NOT NULL");
  if (col.unique && !col.primaryKey) parts.push("UNIQUE");
  if (col.defaultValue !== null) parts.push(`DEFAULT ${col.defaultValue}`);
  return parts.join(" ");
}

/** Computes a deterministic schema diff, migration risk report, and SQL DDL preview. */
export function diffDbSchemas(before: DbSchemaSpec, after: DbSchemaSpec): DbSchemaDiff {
  const beforeMap = new Map<string, DbTableSpec>();
  for (const t of before.tables) beforeMap.set(t.name.toLowerCase(), t);
  const afterMap = new Map<string, DbTableSpec>();
  for (const t of after.tables) afterMap.set(t.name.toLowerCase(), t);

  const allTableNames = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const tableDiffs: Array<DbTableDiff> = [];
  const risks: Array<DbMigrationRisk> = [];
  const sqlLines: Array<string> = [];

  let addedTables = 0;
  let removedTables = 0;
  let modifiedTables = 0;
  let unchangedTables = 0;

  for (const key of allTableNames) {
    const bTable = beforeMap.get(key) ?? null;
    const aTable = afterMap.get(key) ?? null;

    if (!bTable && aTable) {
      addedTables += 1;
      tableDiffs.push({
        name: aTable.name,
        kind: "added",
        columnDiffs: aTable.columns.map((col) => ({
          name: col.name,
          kind: "added",
          before: null,
          after: col,
          changes: ["column added"],
        })),
        addedForeignKeys: [...aTable.foreignKeys],
        removedForeignKeys: [],
        addedIndexes: [...aTable.indexes],
        removedIndexes: [],
      });

      const colSql = aTable.columns.map((c) => `  ${formatSqlColumnDef(c)}`).join(",\n");
      sqlLines.push(`CREATE TABLE "${aTable.name}" (\n${colSql}\n);`);
      for (const idx of aTable.indexes) {
        sqlLines.push(
          `CREATE ${idx.unique ? "UNIQUE " : ""}INDEX "${idx.name}" ON "${aTable.name}" (${idx.columns.map((c) => `"${c}"`).join(", ")});`,
        );
      }

      for (const fk of aTable.foreignKeys) {
        if (!isFkIndexed(aTable, fk)) {
          risks.push({
            code: "UNINDEXED_FK",
            severity: "medium",
            table: aTable.name,
            column: fk.fromColumn,
            message: `Foreign key "${aTable.name}.${fk.fromColumn}" -> "${fk.toTable}.${fk.toColumn}" has no covering index.`,
            recommendation: `Add an index on "${aTable.name}"("${fk.fromColumn}") to prevent slow joins and parent-delete table scans.`,
          });
        }
        if (fk.onDelete === "CASCADE") {
          risks.push({
            code: "CASCADE_DELETE",
            severity: "medium",
            table: aTable.name,
            column: fk.fromColumn,
            message: `Foreign key "${aTable.name}.${fk.fromColumn}" uses ON DELETE CASCADE.`,
            recommendation: `Verify cascading deletes from "${fk.toTable}" will not cause unintended mass data loss.`,
          });
        }
      }
      continue;
    }

    if (bTable && !aTable) {
      removedTables += 1;
      tableDiffs.push({
        name: bTable.name,
        kind: "removed",
        columnDiffs: bTable.columns.map((col) => ({
          name: col.name,
          kind: "removed",
          before: col,
          after: null,
          changes: ["table dropped"],
        })),
        addedForeignKeys: [],
        removedForeignKeys: [...bTable.foreignKeys],
        addedIndexes: [],
        removedIndexes: [...bTable.indexes],
      });
      risks.push({
        code: "DROP_TABLE",
        severity: "high",
        table: bTable.name,
        column: null,
        message: `Table "${bTable.name}" is dropped. All rows will be permanently deleted.`,
        recommendation:
          "Confirm backups/archival and split drop into a separate expand-contract migration.",
      });
      sqlLines.push(`-- HIGH RISK: DROP TABLE "${bTable.name}";`);
      continue;
    }

    if (!bTable || !aTable) continue;

    // Compare columns
    const bCols = new Map(bTable.columns.map((c) => [c.name.toLowerCase(), c]));
    const aCols = new Map(aTable.columns.map((c) => [c.name.toLowerCase(), c]));
    const allColKeys = new Set<string>([...bCols.keys(), ...aCols.keys()]);
    const columnDiffs: Array<DbColumnDiff> = [];
    let tableChanged = false;

    for (const cKey of allColKeys) {
      const bc = bCols.get(cKey) ?? null;
      const ac = aCols.get(cKey) ?? null;

      if (!bc && ac) {
        tableChanged = true;
        columnDiffs.push({
          name: ac.name,
          kind: "added",
          before: null,
          after: ac,
          changes: ["added"],
        });
        sqlLines.push(`ALTER TABLE "${aTable.name}" ADD COLUMN ${formatSqlColumnDef(ac)};`);
        if (!ac.nullable && ac.defaultValue === null && !ac.primaryKey) {
          risks.push({
            code: "NOT_NULL_NO_DEFAULT",
            severity: "high",
            table: aTable.name,
            column: ac.name,
            message: `New NOT NULL column "${aTable.name}.${ac.name}" has no DEFAULT value.`,
            recommendation:
              "Add a DEFAULT or make the column nullable first, backfill rows, then set NOT NULL.",
          });
        }
        continue;
      }

      if (bc && !ac) {
        tableChanged = true;
        columnDiffs.push({
          name: bc.name,
          kind: "removed",
          before: bc,
          after: null,
          changes: ["removed"],
        });
        risks.push({
          code: "DROP_COLUMN",
          severity: "high",
          table: aTable.name,
          column: bc.name,
          message: `Column "${aTable.name}.${bc.name}" is dropped.`,
          recommendation: "Stop reading/writing the column in running code before dropping it.",
        });
        sqlLines.push(`-- HIGH RISK: ALTER TABLE "${aTable.name}" DROP COLUMN "${bc.name}";`);
        continue;
      }

      if (!bc || !ac) continue;
      const changes: Array<string> = [];
      if (bc.dataType.toLowerCase() !== ac.dataType.toLowerCase()) {
        changes.push(`type: ${bc.dataType} -> ${ac.dataType}`);
        risks.push({
          code: "TYPE_CHANGE",
          severity: "medium",
          table: aTable.name,
          column: ac.name,
          message: `Column "${aTable.name}.${ac.name}" type changed from ${bc.dataType} to ${ac.dataType}.`,
          recommendation:
            "Check table lock duration and cast compatibility on existing production rows.",
        });
        sqlLines.push(
          `ALTER TABLE "${aTable.name}" ALTER COLUMN "${ac.name}" TYPE ${ac.dataType};`,
        );
      }
      if (bc.nullable !== ac.nullable) {
        changes.push(ac.nullable ? "nullable: NOT NULL -> NULL" : "nullable: NULL -> NOT NULL");
        if (!ac.nullable && ac.defaultValue === null) {
          risks.push({
            code: "NOT_NULL_TIGHTENED",
            severity: "high",
            table: aTable.name,
            column: ac.name,
            message: `Column "${aTable.name}.${ac.name}" tightened from NULL to NOT NULL without a DEFAULT.`,
            recommendation: "Backfill NULL values before applying SET NOT NULL.",
          });
        }
        sqlLines.push(
          `ALTER TABLE "${aTable.name}" ALTER COLUMN "${ac.name}" ${ac.nullable ? "DROP NOT NULL" : "SET NOT NULL"};`,
        );
      }
      if (bc.unique !== ac.unique) {
        changes.push(ac.unique ? "unique added" : "unique removed");
      }
      if ((bc.defaultValue ?? "") !== (ac.defaultValue ?? "")) {
        changes.push(`default: ${bc.defaultValue ?? "none"} -> ${ac.defaultValue ?? "none"}`);
      }

      if (changes.length > 0) {
        tableChanged = true;
        columnDiffs.push({ name: ac.name, kind: "modified", before: bc, after: ac, changes });
      } else {
        columnDiffs.push({ name: ac.name, kind: "unchanged", before: bc, after: ac, changes: [] });
      }
    }

    const bFkKeys = new Set(bTable.foreignKeys.map(fkKey));
    const aFkKeys = new Set(aTable.foreignKeys.map(fkKey));
    const addedForeignKeys = aTable.foreignKeys.filter((fk) => !bFkKeys.has(fkKey(fk)));
    const removedForeignKeys = bTable.foreignKeys.filter((fk) => !aFkKeys.has(fkKey(fk)));

    for (const fk of addedForeignKeys) {
      if (!isFkIndexed(aTable, fk)) {
        risks.push({
          code: "UNINDEXED_FK",
          severity: "medium",
          table: aTable.name,
          column: fk.fromColumn,
          message: `Added foreign key "${aTable.name}.${fk.fromColumn}" -> "${fk.toTable}.${fk.toColumn}" has no covering index.`,
          recommendation: `Add an index on "${aTable.name}"("${fk.fromColumn}").`,
        });
      }
    }

    const bIdxKeys = new Set(bTable.indexes.map(idxKey));
    const aIdxKeys = new Set(aTable.indexes.map(idxKey));
    const addedIndexes = aTable.indexes.filter((idx) => !bIdxKeys.has(idxKey(idx)));
    const removedIndexes = bTable.indexes.filter((idx) => !aIdxKeys.has(idxKey(idx)));

    for (const idx of addedIndexes) {
      sqlLines.push(
        `CREATE ${idx.unique ? "UNIQUE " : ""}INDEX "${idx.name}" ON "${aTable.name}" (${idx.columns.map((c) => `"${c}"`).join(", ")});`,
      );
    }

    if (
      tableChanged ||
      addedForeignKeys.length > 0 ||
      removedForeignKeys.length > 0 ||
      addedIndexes.length > 0 ||
      removedIndexes.length > 0
    ) {
      modifiedTables += 1;
      tableDiffs.push({
        name: aTable.name,
        kind: "modified",
        columnDiffs,
        addedForeignKeys,
        removedForeignKeys,
        addedIndexes,
        removedIndexes,
      });
    } else {
      unchangedTables += 1;
      tableDiffs.push({
        name: aTable.name,
        kind: "unchanged",
        columnDiffs,
        addedForeignKeys: [],
        removedForeignKeys: [],
        addedIndexes: [],
        removedIndexes: [],
      });
    }
  }

  const highCount = risks.filter((r) => r.severity === "high").length;
  const medCount = risks.filter((r) => r.severity === "medium").length;
  const summaryMarkdown = [
    `Tables: +${addedTables} added, ~${modifiedTables} modified, -${removedTables} removed (${unchangedTables} unchanged).`,
    risks.length > 0
      ? `Migration risks: ${highCount} high, ${medCount} medium.`
      : "Migration risks: none detected.",
  ].join(" ");

  return {
    addedTables,
    removedTables,
    modifiedTables,
    unchangedTables,
    tableDiffs,
    risks,
    migrationSqlPreview: sqlLines.join("\n\n") || "-- No DDL changes detected.",
    summaryMarkdown,
  };
}
