// oxlint-disable harpia/no-untranslated-copy -- SQL migration risk messages are persisted in DbSchemaDiff manifests shared across teammates and agents
import type {
  DbColumnDiff,
  DbColumnSpec,
  DbForeignKeySpec,
  DbMigrationRisk,
  DbSchemaDiff,
  DbSchemaSpec,
  DbTableDiff,
  DbTableSpec,
} from "@harpia/contracts";

function sqlIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function fkKey(fk: DbForeignKeySpec): string {
  return `${fk.fromColumn.toLowerCase()}->${fk.toTable.toLowerCase()}.${fk.toColumn.toLowerCase()}`;
}

function normalizedDefault(value: string | null | undefined): string {
  return (value ?? "").trim();
}

function normalizedDataType(value: string | null | undefined): string {
  return (value ?? "").trim() || "text";
}

function columnSqlDef(col: DbColumnSpec, inlinePrimaryKey = true): string {
  const parts: string[] = [sqlIdent(col.name), normalizedDataType(col.dataType)];
  if (col.primaryKey && inlinePrimaryKey) parts.push("PRIMARY KEY");
  if (!col.nullable && !(col.primaryKey && inlinePrimaryKey)) parts.push("NOT NULL");
  if (col.unique && !col.primaryKey) parts.push("UNIQUE");
  const def = normalizedDefault(col.defaultValue);
  if (def !== "") {
    parts.push(`DEFAULT ${def}`);
  }
  return parts.join(" ");
}

function formatCreateTableSql(table: DbTableSpec): string {
  const pkCols = table.columns.filter((c) => c.primaryKey);
  const inlinePk = pkCols.length <= 1;
  const colLines = table.columns.map((c) => `  ${columnSqlDef(c, inlinePk)}`);
  if (pkCols.length > 1) {
    colLines.push(`  PRIMARY KEY (${pkCols.map((c) => sqlIdent(c.name)).join(", ")})`);
  }
  return `CREATE TABLE ${sqlIdent(table.name)} (\n${colLines.join(",\n")}\n);`;
}

export function generateFullSchemaSql(tables: ReadonlyArray<DbTableSpec>): string {
  const createStatements: string[] = [];
  const fkStatements: string[] = [];

  for (const table of tables) {
    createStatements.push(formatCreateTableSql(table));
    for (const fk of table.foreignKeys) {
      const constraintName =
        fk.name || `fk_${table.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
      fkStatements.push(
        `ALTER TABLE ${sqlIdent(table.name)} ADD CONSTRAINT ${sqlIdent(constraintName)} FOREIGN KEY (${sqlIdent(fk.fromColumn)}) REFERENCES ${sqlIdent(fk.toTable)}(${sqlIdent(fk.toColumn)});`,
      );
      if (fk.cardinality === "1:1") {
        const col = table.columns.find((c) => c.name.toLowerCase() === fk.fromColumn.toLowerCase());
        if (col && !col.unique && !col.primaryKey) {
          const uqName = `uq_${table.name}_${fk.fromColumn}`.toLowerCase();
          fkStatements.push(
            `ALTER TABLE ${sqlIdent(table.name)} ADD CONSTRAINT ${sqlIdent(uqName)} UNIQUE (${sqlIdent(fk.fromColumn)});`,
          );
        }
      }
    }
  }

  return [...createStatements, ...fkStatements].join("\n\n");
}

function diffColumns(
  beforeCols: ReadonlyArray<DbColumnSpec>,
  afterCols: ReadonlyArray<DbColumnSpec>,
): ReadonlyArray<DbColumnDiff> {
  const beforeMap = new Map(beforeCols.map((c) => [c.name.toLowerCase(), c]));
  const afterMap = new Map(afterCols.map((c) => [c.name.toLowerCase(), c]));
  const out: DbColumnDiff[] = [];

  for (const afterCol of afterCols) {
    const prev = beforeMap.get(afterCol.name.toLowerCase());
    if (!prev) {
      out.push({
        name: afterCol.name,
        kind: "added",
        before: null,
        after: afterCol,
        changes: ["added"],
      });
      continue;
    }
    const changes: string[] = [];
    if (normalizedDataType(prev.dataType) !== normalizedDataType(afterCol.dataType)) {
      changes.push(
        `type: ${normalizedDataType(prev.dataType)} -> ${normalizedDataType(afterCol.dataType)}`,
      );
    }
    if (prev.nullable !== afterCol.nullable) {
      changes.push(afterCol.nullable ? "nullable: false -> true" : "nullable: true -> false");
    }
    if (prev.primaryKey !== afterCol.primaryKey) {
      changes.push(afterCol.primaryKey ? "added primary key" : "removed primary key");
    }
    if (prev.unique !== afterCol.unique) {
      changes.push(afterCol.unique ? "added unique" : "removed unique");
    }
    if (normalizedDefault(prev.defaultValue) !== normalizedDefault(afterCol.defaultValue)) {
      changes.push(
        `default: ${normalizedDefault(prev.defaultValue) || "none"} -> ${normalizedDefault(afterCol.defaultValue) || "none"}`,
      );
    }
    out.push({
      name: afterCol.name,
      kind: changes.length > 0 ? "modified" : "unchanged",
      before: prev,
      after: afterCol,
      changes,
    });
  }

  for (const prev of beforeCols) {
    if (!afterMap.has(prev.name.toLowerCase())) {
      out.push({
        name: prev.name,
        kind: "removed",
        before: prev,
        after: null,
        changes: ["removed"],
      });
    }
  }

  return out;
}

export function computeLiveDbSchemaDiff(
  beforeSchema: DbSchemaSpec,
  afterSchema: DbSchemaSpec,
): DbSchemaDiff {
  const beforeMap = new Map<string, DbTableSpec>(
    beforeSchema.tables.map((t) => [t.name.toLowerCase(), t]),
  );
  const afterMap = new Map<string, DbTableSpec>(
    afterSchema.tables.map((t) => [t.name.toLowerCase(), t]),
  );

  const tableDiffs: DbTableDiff[] = [];
  const risks: DbMigrationRisk[] = [];
  const fkDropStatements: string[] = [];
  const ddlStatements: string[] = [];
  const fkAddStatements: string[] = [];
  const dropTableStatements: string[] = [];

  let addedTables = 0;
  let removedTables = 0;
  let modifiedTables = 0;
  let unchangedTables = 0;

  for (const afterTable of afterSchema.tables) {
    const prevTable = beforeMap.get(afterTable.name.toLowerCase());
    if (!prevTable) {
      addedTables += 1;
      const columnDiffs: DbColumnDiff[] = afterTable.columns.map((col) => ({
        name: col.name,
        kind: "added",
        before: null,
        after: col,
        changes: ["added"],
      }));
      tableDiffs.push({
        name: afterTable.name,
        kind: "added",
        columnDiffs,
        addedForeignKeys: [...afterTable.foreignKeys],
        removedForeignKeys: [],
        addedIndexes: [...afterTable.indexes],
        removedIndexes: [],
      });

      const pkCols = afterTable.columns.filter((c) => c.primaryKey);
      const inlinePk = pkCols.length <= 1;
      const colLines = afterTable.columns.map((c) => `  ${columnSqlDef(c, inlinePk)}`);
      if (pkCols.length > 1) {
        colLines.push(`  PRIMARY KEY (${pkCols.map((c) => sqlIdent(c.name)).join(", ")})`);
      }
      ddlStatements.push(
        `CREATE TABLE ${sqlIdent(afterTable.name)} (\n${colLines.join(",\n")}\n);`,
      );
      for (const fk of afterTable.foreignKeys) {
        const constraintName =
          fk.name || `fk_${afterTable.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
        fkAddStatements.push(
          `ALTER TABLE ${sqlIdent(afterTable.name)} ADD CONSTRAINT ${sqlIdent(constraintName)} FOREIGN KEY (${sqlIdent(fk.fromColumn)}) REFERENCES ${sqlIdent(fk.toTable)} (${sqlIdent(fk.toColumn)});`,
        );
      }
      continue;
    }

    const columnDiffs = diffColumns(prevTable.columns, afterTable.columns);
    const prevFkByKey = new Map(prevTable.foreignKeys.map((fk) => [fkKey(fk), fk]));
    const afterFkByKey = new Map(afterTable.foreignKeys.map((fk) => [fkKey(fk), fk]));
    const addedForeignKeys = afterTable.foreignKeys.filter((fk) => !prevFkByKey.has(fkKey(fk)));
    const removedForeignKeys = prevTable.foreignKeys.filter((fk) => !afterFkByKey.has(fkKey(fk)));
    const cardinalityChangedFks = afterTable.foreignKeys.filter((fk) => {
      const prev = prevFkByKey.get(fkKey(fk));
      return prev !== undefined && prev.cardinality !== fk.cardinality;
    });

    const hasColumnChanges = columnDiffs.some((cd) => cd.kind !== "unchanged");
    const isModified =
      hasColumnChanges ||
      addedForeignKeys.length > 0 ||
      removedForeignKeys.length > 0 ||
      cardinalityChangedFks.length > 0;

    if (isModified) {
      modifiedTables += 1;
    } else {
      unchangedTables += 1;
    }

    tableDiffs.push({
      name: afterTable.name,
      kind: isModified ? "modified" : "unchanged",
      columnDiffs: [...columnDiffs],
      addedForeignKeys,
      removedForeignKeys,
      addedIndexes: [],
      removedIndexes: [],
    });

    for (const fk of removedForeignKeys) {
      const constraintName =
        fk.name || `fk_${afterTable.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
      fkDropStatements.push(
        `ALTER TABLE ${sqlIdent(afterTable.name)} DROP CONSTRAINT IF EXISTS ${sqlIdent(constraintName)};`,
      );
    }

    for (const cd of columnDiffs) {
      if (cd.kind === "added" && cd.after) {
        ddlStatements.push(
          `ALTER TABLE ${sqlIdent(afterTable.name)} ADD COLUMN ${columnSqlDef(cd.after, false)};`,
        );
        if (!cd.after.nullable && normalizedDefault(cd.after.defaultValue) === "") {
          risks.push({
            code: "ADD_NOT_NULL_NO_DEFAULT",
            severity: "high",
            table: afterTable.name,
            column: cd.name,
            message: `Adding NOT NULL column "${cd.name}" without a default value will fail on non-empty tables.`,
            recommendation:
              "Add a DEFAULT value or add the column as nullable first, backfill, then set NOT NULL.",
          });
        }
      } else if (cd.kind === "removed") {
        ddlStatements.push(
          `ALTER TABLE ${sqlIdent(afterTable.name)} DROP COLUMN ${sqlIdent(cd.name)};`,
        );
        risks.push({
          code: "DROP_COLUMN",
          severity: "high",
          table: afterTable.name,
          column: cd.name,
          message: `Dropping column "${cd.name}" permanently deletes its stored data.`,
          recommendation:
            "Stop reading/writing the column in application code first and take a backup before dropping.",
        });
      } else if (cd.kind === "modified" && cd.before && cd.after) {
        const beforeType = normalizedDataType(cd.before.dataType);
        const afterType = normalizedDataType(cd.after.dataType);
        if (beforeType !== afterType) {
          ddlStatements.push(
            `ALTER TABLE ${sqlIdent(afterTable.name)} ALTER COLUMN ${sqlIdent(cd.name)} TYPE ${afterType};`,
          );
          risks.push({
            code: "ALTER_COLUMN_TYPE",
            severity: "medium",
            table: afterTable.name,
            column: cd.name,
            message: `Changing "${cd.name}" from ${beforeType} to ${afterType} may rewrite the table or fail casts.`,
            recommendation: "Verify data compatibility and consider an online expand-and-contract.",
          });
        }
        if (cd.before.nullable && !cd.after.nullable) {
          ddlStatements.push(
            `ALTER TABLE ${sqlIdent(afterTable.name)} ALTER COLUMN ${sqlIdent(cd.name)} SET NOT NULL;`,
          );
          risks.push({
            code: "SET_NOT_NULL",
            severity: "medium",
            table: afterTable.name,
            column: cd.name,
            message: `Tightening "${cd.name}" to NOT NULL fails if existing rows contain NULL.`,
            recommendation: "Backfill NULL rows before applying the NOT NULL constraint.",
          });
        } else if (!cd.before.nullable && cd.after.nullable) {
          ddlStatements.push(
            `ALTER TABLE ${sqlIdent(afterTable.name)} ALTER COLUMN ${sqlIdent(cd.name)} DROP NOT NULL;`,
          );
        }
        const beforeDef = normalizedDefault(cd.before.defaultValue);
        const afterDef = normalizedDefault(cd.after.defaultValue);
        if (beforeDef !== afterDef) {
          ddlStatements.push(
            afterDef !== ""
              ? `ALTER TABLE ${sqlIdent(afterTable.name)} ALTER COLUMN ${sqlIdent(cd.name)} SET DEFAULT ${afterDef};`
              : `ALTER TABLE ${sqlIdent(afterTable.name)} ALTER COLUMN ${sqlIdent(cd.name)} DROP DEFAULT;`,
          );
        }
        if (cd.before.unique !== cd.after.unique) {
          const uqName = `uq_${afterTable.name}_${cd.name}`.toLowerCase();
          ddlStatements.push(
            cd.after.unique
              ? `ALTER TABLE ${sqlIdent(afterTable.name)} ADD CONSTRAINT ${sqlIdent(uqName)} UNIQUE (${sqlIdent(cd.name)});`
              : `ALTER TABLE ${sqlIdent(afterTable.name)} DROP CONSTRAINT IF EXISTS ${sqlIdent(uqName)};`,
          );
        }
      }
    }

    const prevPks = prevTable.columns.filter((c) => c.primaryKey).map((c) => c.name);
    const afterPks = afterTable.columns.filter((c) => c.primaryKey).map((c) => c.name);
    const pkChanged =
      prevPks.length !== afterPks.length ||
      prevPks.some((name, idx) => name.toLowerCase() !== afterPks[idx]?.toLowerCase());
    if (pkChanged) {
      const pkName = `pk_${afterTable.name}`.toLowerCase();
      if (prevPks.length > 0) {
        ddlStatements.push(
          `ALTER TABLE ${sqlIdent(afterTable.name)} DROP CONSTRAINT IF EXISTS ${sqlIdent(pkName)};`,
        );
      }
      if (afterPks.length > 0) {
        ddlStatements.push(
          `ALTER TABLE ${sqlIdent(afterTable.name)} ADD CONSTRAINT ${sqlIdent(pkName)} PRIMARY KEY (${afterPks.map(sqlIdent).join(", ")});`,
        );
      }
    }

    for (const fk of cardinalityChangedFks) {
      const uqName = `uq_${afterTable.name}_${fk.fromColumn}`.toLowerCase();
      ddlStatements.push(
        fk.cardinality === "1:1"
          ? `ALTER TABLE ${sqlIdent(afterTable.name)} ADD CONSTRAINT ${sqlIdent(uqName)} UNIQUE (${sqlIdent(fk.fromColumn)}); -- 1:1 relation to ${fk.toTable}.${fk.toColumn}`
          : `ALTER TABLE ${sqlIdent(afterTable.name)} DROP CONSTRAINT IF EXISTS ${sqlIdent(uqName)}; -- 1:N relation to ${fk.toTable}.${fk.toColumn}`,
      );
    }

    for (const fk of addedForeignKeys) {
      const constraintName =
        fk.name || `fk_${afterTable.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
      fkAddStatements.push(
        `ALTER TABLE ${sqlIdent(afterTable.name)} ADD CONSTRAINT ${sqlIdent(constraintName)} FOREIGN KEY (${sqlIdent(fk.fromColumn)}) REFERENCES ${sqlIdent(fk.toTable)} (${sqlIdent(fk.toColumn)});`,
      );
      risks.push({
        code: "ADD_FOREIGN_KEY",
        severity: "low",
        table: afterTable.name,
        column: fk.fromColumn,
        message: `Adding FK ${afterTable.name}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn} validates existing rows.`,
        recommendation:
          "Ensure an index exists on the referencing column and no orphan rows exist.",
      });
    }
  }

  for (const prevTable of beforeSchema.tables) {
    if (!afterMap.has(prevTable.name.toLowerCase())) {
      removedTables += 1;
      tableDiffs.push({
        name: prevTable.name,
        kind: "removed",
        columnDiffs: prevTable.columns.map((col) => ({
          name: col.name,
          kind: "removed",
          before: col,
          after: null,
          changes: ["removed"],
        })),
        addedForeignKeys: [],
        removedForeignKeys: [...prevTable.foreignKeys],
        addedIndexes: [],
        removedIndexes: [...prevTable.indexes],
      });
      for (const fk of prevTable.foreignKeys) {
        const constraintName =
          fk.name || `fk_${prevTable.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
        fkDropStatements.push(
          `ALTER TABLE ${sqlIdent(prevTable.name)} DROP CONSTRAINT IF EXISTS ${sqlIdent(constraintName)};`,
        );
      }
      dropTableStatements.push(`DROP TABLE ${sqlIdent(prevTable.name)};`);
      risks.push({
        code: "DROP_TABLE",
        severity: "high",
        table: prevTable.name,
        column: null,
        message: `Dropping table "${prevTable.name}" permanently destroys all rows in it.`,
        recommendation:
          "Archive/export table data and confirm zero remaining queries reference it.",
      });
    }
  }

  const allSql = [
    ...fkDropStatements,
    ...ddlStatements,
    ...fkAddStatements,
    ...dropTableStatements,
  ];
  const summaryParts: string[] = [];
  if (addedTables > 0) summaryParts.push(`+${addedTables} added`);
  if (modifiedTables > 0) summaryParts.push(`~${modifiedTables} modified`);
  if (removedTables > 0) summaryParts.push(`-${removedTables} removed`);

  return {
    addedTables,
    removedTables,
    modifiedTables,
    unchangedTables,
    tableDiffs,
    risks,
    migrationSqlPreview:
      allSql.length > 0 ? allSql.join("\n\n") : "-- No schema changes in current draft.",
    summaryMarkdown:
      summaryParts.length > 0
        ? `Live schema draft: ${summaryParts.join(", ")}.`
        : "No schema changes detected.",
  };
}
