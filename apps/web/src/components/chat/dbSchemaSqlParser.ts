// oxlint-disable harpia/no-untranslated-copy -- SQL parser diagnostics are technical syntax errors.
import type { DbColumnSpec, DbForeignKeySpec, DbSchemaSpec, DbTableSpec } from "@harpia/contracts";

export type ApplySqlResult =
  | {
      readonly ok: true;
      readonly tables: ReadonlyArray<DbTableSpec>;
      readonly appliedCount: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

function cleanIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitSqlStatements(sql: string): {
  readonly statements: ReadonlyArray<string>;
  readonly unclosed: string | null;
} {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let parenDepth = 0;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }

    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      current += ch;
      if (inDouble && next === '"') {
        current += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
      else if (ch === ";" && parenDepth === 0) {
        const trimmed = current.trim();
        if (trimmed) statements.push(trimmed);
        current = "";
        continue;
      }
    }
    current += ch;
  }

  if (inSingle) return { statements, unclosed: "Unclosed single-quoted string" };
  if (inDouble) return { statements, unclosed: "Unclosed double-quoted identifier" };
  if (inBlockComment) return { statements, unclosed: "Unclosed block comment" };
  if (parenDepth !== 0) return { statements, unclosed: "Unbalanced parentheses" };

  const trailing = current.trim();
  if (trailing) statements.push(trailing);
  return { statements, unclosed: null };
}

function splitTopLevelCommas(body: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    const next = body[i + 1] ?? "";
    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      current += ch;
      if (inDouble && next === '"') {
        current += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "," && depth === 0) {
        parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseColumnDef(item: string): {
  readonly column: DbColumnSpec;
  readonly inlineFk: DbForeignKeySpec | null;
} | null {
  const identRe = /^("(?:""|[^"])+"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_$]*)\s+([\s\S]+)$/;
  const m = identRe.exec(item.trim());
  if (!m?.[1] || !m[2]) return null;
  const name = cleanIdent(m[1]);
  const restAll = m[2].trim();

  // Extract data type up to the first SQL constraint keyword
  const constraintStart =
    /\b(PRIMARY\s+KEY|NOT\s+NULL|NULL|UNIQUE|DEFAULT|REFERENCES|CHECK|CONSTRAINT|GENERATED)\b/i.exec(
      restAll,
    );
  const rawType = (constraintStart ? restAll.slice(0, constraintStart.index) : restAll).trim();
  const rest = constraintStart ? restAll.slice(constraintStart.index) : "";
  if (!name || !rawType) return null;

  const primaryKey = /\bPRIMARY\s+KEY\b/i.test(rest);
  const notNull = primaryKey || /\bNOT\s+NULL\b/i.test(rest);
  const unique = /\bUNIQUE\b/i.test(rest);

  let defaultValue: string | null = null;
  const defIdx = /\bDEFAULT\s+/i.exec(rest);
  if (defIdx) {
    const afterDef = rest.slice(defIdx.index + defIdx[0].length);
    const nextKw =
      /\s+\b(PRIMARY\s+KEY|NOT\s+NULL|NULL|UNIQUE|REFERENCES|CHECK|CONSTRAINT)\b/i.exec(afterDef);
    const val = (nextKw ? afterDef.slice(0, nextKw.index) : afterDef).trim();
    if (val) defaultValue = val;
  }

  let inlineFk: DbForeignKeySpec | null = null;
  const refMatch =
    /\bREFERENCES\s+(?:(?:"(?:""|[^"])+"|`[^`]+`|[a-zA-Z_]\w*)\.)?("(?:""|[^"])+"|`[^`]+`|[a-zA-Z_]\w*)\s*\(\s*("(?:""|[^"])+"|`[^`]+`|[a-zA-Z_]\w*)\s*\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(
      rest,
    );
  if (refMatch?.[1] && refMatch[2]) {
    const toTable = cleanIdent(refMatch[1]);
    const toColumn = cleanIdent(refMatch[2]);
    inlineFk = {
      name: null,
      fromColumn: name,
      toTable,
      toColumn,
      onDelete: refMatch[3] ? refMatch[3].toUpperCase() : null,
      cardinality: unique ? "1:1" : "1:N",
    };
  }

  return {
    column: {
      name,
      dataType: rawType,
      nullable: !notNull,
      primaryKey,
      unique,
      defaultValue,
      references: inlineFk ? `${inlineFk.toTable}.${inlineFk.toColumn}` : null,
      comment: null,
    },
    inlineFk,
  };
}

function cloneTable(t: DbTableSpec): {
  name: string;
  schema: string | null;
  sourceFile: string | null;
  description: string | null;
  columns: Array<DbColumnSpec>;
  foreignKeys: Array<DbForeignKeySpec>;
  indexes: Array<DbTableSpec["indexes"][number]>;
} {
  return {
    name: t.name,
    schema: t.schema,
    sourceFile: t.sourceFile,
    description: t.description,
    columns: t.columns.map((c) => ({ ...c })),
    foreignKeys: t.foreignKeys.map((fk) => ({ ...fk })),
    indexes: t.indexes.map((idx) => ({ ...idx, columns: [...idx.columns] })),
  };
}

const IDENT = `(?:"(?:""|[^"])+"|\`[^\`]+\`|[a-zA-Z_][a-zA-Z0-9_$]*)`;

/**
 * Deterministically applies real PostgreSQL / ANSI DDL statements (CREATE TABLE, DROP TABLE,
 * ALTER TABLE ADD/DROP/ALTER/RENAME COLUMN, ADD/DROP CONSTRAINT) onto a baseline schema.
 * Returns `{ ok: false, error }` on incomplete or invalid SQL so the caller can keep the ERD safe.
 */
export function applySqlDdlToSchema(baseSchema: DbSchemaSpec, sql: string): ApplySqlResult {
  const { statements, unclosed } = splitSqlStatements(sql);
  if (unclosed) {
    return { ok: false, error: unclosed };
  }

  const tables = baseSchema.tables.map(cloneTable);
  const findTable = (name: string) =>
    tables.find((t) => t.name.toLowerCase() === name.toLowerCase());

  let appliedCount = 0;

  for (const stmt of statements) {
    // 1. CREATE TABLE
    const createRe = new RegExp(
      `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:(${IDENT})\\.)?(${IDENT})\\s*\\(([\\s\\S]+)\\)$`,
      "i",
    );
    const createMatch = createRe.exec(stmt);
    if (createMatch?.[2] && createMatch[3]) {
      const schemaName = createMatch[1] ? cleanIdent(createMatch[1]) : null;
      const tableName = cleanIdent(createMatch[2]);
      const body = createMatch[3];
      const cols: Array<DbColumnSpec> = [];
      const fks: Array<DbForeignKeySpec> = [];
      const pkCols = new Set<string>();
      const uqCols = new Set<string>();

      for (const item of splitTopLevelCommas(body)) {
        if (!item) continue;
        const pkM =
          /^(?:CONSTRAINT\s+(?:"(?:""|[^"])+"|`[^`]+`|\w+)\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(
            item,
          );
        if (pkM?.[1]) {
          for (const c of pkM[1].split(",")) pkCols.add(cleanIdent(c).toLowerCase());
          continue;
        }
        const fkM = new RegExp(
          `^(?:CONSTRAINT\\s+(${IDENT})\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(?:${IDENT}\\.)?(${IDENT})\\s*\\(([^)]+)\\)(?:\\s+ON\\s+DELETE\\s+(CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION))?`,
          "i",
        ).exec(item);
        if (fkM?.[2] && fkM[3] && fkM[4]) {
          fks.push({
            name: fkM[1] ? cleanIdent(fkM[1]) : null,
            fromColumn: cleanIdent(fkM[2]),
            toTable: cleanIdent(fkM[3]),
            toColumn: cleanIdent(fkM[4]),
            onDelete: fkM[5] ? fkM[5].toUpperCase() : null,
            cardinality: "1:N",
          });
          continue;
        }
        const uqM = new RegExp(`^(?:CONSTRAINT\\s+${IDENT}\\s+)?UNIQUE\\s*\\(([^)]+)\\)`, "i").exec(
          item,
        );
        if (uqM?.[1]) {
          const uCols = uqM[1].split(",").map(cleanIdent).filter(Boolean);
          if (uCols.length === 1 && uCols[0]) uqCols.add(uCols[0].toLowerCase());
          continue;
        }
        if (/^(?:CONSTRAINT|CHECK|INDEX|KEY)\b/i.test(item)) continue;

        const parsed = parseColumnDef(item);
        if (!parsed) {
          return { ok: false, error: `Could not parse column definition: ${item.slice(0, 48)}` };
        }
        cols.push(parsed.column);
        if (parsed.inlineFk) fks.push(parsed.inlineFk);
      }

      const finalizedCols = cols.map((c) => {
        const isPk = c.primaryKey || pkCols.has(c.name.toLowerCase());
        const isUq = c.unique || uqCols.has(c.name.toLowerCase());
        const fk = fks.find((f) => f.fromColumn.toLowerCase() === c.name.toLowerCase());
        return {
          ...c,
          primaryKey: isPk,
          nullable: isPk ? false : c.nullable,
          unique: isUq,
          references: c.references ?? (fk ? `${fk.toTable}.${fk.toColumn}` : null),
        };
      });

      const existingIdx = tables.findIndex((t) => t.name.toLowerCase() === tableName.toLowerCase());
      const nextTable = {
        name: tableName,
        schema: schemaName,
        sourceFile: null,
        description: null,
        columns: finalizedCols,
        foreignKeys: fks,
        indexes: [],
      };
      if (existingIdx >= 0) tables[existingIdx] = nextTable;
      else tables.push(nextTable);
      appliedCount += 1;
      continue;
    }

    // 2. DROP TABLE
    const dropRe = new RegExp(
      `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:${IDENT}\\.)?(${IDENT})(?:\\s+(?:CASCADE|RESTRICT))?$`,
      "i",
    );
    const dropMatch = dropRe.exec(stmt);
    if (dropMatch?.[1]) {
      const targetName = cleanIdent(dropMatch[1]);
      const targetLower = targetName.toLowerCase();
      const idx = tables.findIndex((t) => t.name.toLowerCase() === targetLower);
      if (idx >= 0) tables.splice(idx, 1);
      for (const t of tables) {
        t.foreignKeys = t.foreignKeys.filter((fk) => fk.toTable.toLowerCase() !== targetLower);
        t.columns = t.columns.map((c) =>
          c.references?.toLowerCase().startsWith(`${targetLower}.`)
            ? { ...c, references: null }
            : c,
        );
      }
      appliedCount += 1;
      continue;
    }

    // 3. ALTER TABLE
    const alterRe = new RegExp(
      `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:${IDENT}\\.)?(${IDENT})\\s+([\\s\\S]+)$`,
      "i",
    );
    const alterMatch = alterRe.exec(stmt);
    if (alterMatch?.[1] && alterMatch[2]) {
      const tableName = cleanIdent(alterMatch[1]);
      const table = findTable(tableName);
      if (!table) {
        return { ok: false, error: `Unknown table "${tableName}" in ALTER TABLE` };
      }
      const actions = splitTopLevelCommas(alterMatch[2]);
      for (const action of actions) {
        // ADD CONSTRAINT ... FOREIGN KEY
        const addFkM = new RegExp(
          `^ADD\\s+(?:CONSTRAINT\\s+(${IDENT})\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(?:${IDENT}\\.)?(${IDENT})\\s*\\(([^)]+)\\)(?:\\s+ON\\s+DELETE\\s+(CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION))?$`,
          "i",
        ).exec(action);
        if (addFkM?.[2] && addFkM[3] && addFkM[4]) {
          const fromColumn = cleanIdent(addFkM[2]);
          const toTable = cleanIdent(addFkM[3]);
          const toColumn = cleanIdent(addFkM[4]);
          const exists = table.foreignKeys.some(
            (f) =>
              f.fromColumn.toLowerCase() === fromColumn.toLowerCase() &&
              f.toTable.toLowerCase() === toTable.toLowerCase() &&
              f.toColumn.toLowerCase() === toColumn.toLowerCase(),
          );
          if (!exists) {
            table.foreignKeys.push({
              name: addFkM[1] ? cleanIdent(addFkM[1]) : null,
              fromColumn,
              toTable,
              toColumn,
              onDelete: addFkM[5] ? addFkM[5].toUpperCase() : null,
              cardinality: "1:N",
            });
          }
          table.columns = table.columns.map((c) =>
            c.name.toLowerCase() === fromColumn.toLowerCase()
              ? { ...c, references: `${toTable}.${toColumn}` }
              : c,
          );
          continue;
        }

        // ADD CONSTRAINT ... PRIMARY KEY
        const addPkM = new RegExp(
          `^ADD\\s+(?:CONSTRAINT\\s+${IDENT}\\s+)?PRIMARY\\s+KEY\\s*\\(([^)]+)\\)$`,
          "i",
        ).exec(action);
        if (addPkM?.[1]) {
          const pkSet = new Set(addPkM[1].split(",").map((c) => cleanIdent(c).toLowerCase()));
          table.columns = table.columns.map((c) => {
            const isPk = pkSet.has(c.name.toLowerCase());
            return { ...c, primaryKey: isPk, nullable: isPk ? false : c.nullable };
          });
          continue;
        }

        // ADD CONSTRAINT ... UNIQUE
        const addUqM = new RegExp(
          `^ADD\\s+(?:CONSTRAINT\\s+${IDENT}\\s+)?UNIQUE\\s*\\(([^)]+)\\)$`,
          "i",
        ).exec(action);
        if (addUqM?.[1]) {
          const uCols = addUqM[1].split(",").map((c) => cleanIdent(c).toLowerCase());
          if (uCols.length === 1 && uCols[0]) {
            const uCol = uCols[0];
            table.columns = table.columns.map((c) =>
              c.name.toLowerCase() === uCol ? { ...c, unique: true } : c,
            );
            table.foreignKeys = table.foreignKeys.map((fk) =>
              fk.fromColumn.toLowerCase() === uCol ? { ...fk, cardinality: "1:1" } : fk,
            );
          }
          continue;
        }

        const dropConstraintM = new RegExp(
          `^DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})(?:\\s+(?:CASCADE|RESTRICT))?$`,
          "i",
        ).exec(action);
        if (dropConstraintM?.[1]) {
          const cName = cleanIdent(dropConstraintM[1]).toLowerCase();
          if (cName === `pk_${table.name.toLowerCase()}` || cName.endsWith("_pkey")) {
            table.columns = table.columns.map((c) => ({ ...c, primaryKey: false }));
            continue;
          }
          const matchingUqCol = table.columns.find(
            (c) => `uq_${table.name.toLowerCase()}_${c.name.toLowerCase()}` === cName,
          );
          if (matchingUqCol) {
            const colLower = matchingUqCol.name.toLowerCase();
            table.columns = table.columns.map((c) =>
              c.name.toLowerCase() === colLower ? { ...c, unique: false } : c,
            );
            table.foreignKeys = table.foreignKeys.map((fk) =>
              fk.fromColumn.toLowerCase() === colLower ? { ...fk, cardinality: "1:N" } : fk,
            );
            continue;
          }
          const nextFks = table.foreignKeys.filter((fk) => {
            const explicit = fk.name?.toLowerCase();
            const generated = `fk_${table.name}_${fk.fromColumn}_${fk.toTable}`.toLowerCase();
            return explicit !== cName && generated !== cName;
          });
          if (nextFks.length !== table.foreignKeys.length) {
            table.foreignKeys = nextFks;
            table.columns = table.columns.map((c) => {
              const hasFk = nextFks.some(
                (fk) => fk.fromColumn.toLowerCase() === c.name.toLowerCase(),
              );
              return hasFk ? c : { ...c, references: null };
            });
          }
          continue;
        }

        // ADD COLUMN
        const addColM = /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i.exec(action);
        if (addColM?.[1]) {
          const parsed = parseColumnDef(addColM[1]);
          if (!parsed) {
            return { ok: false, error: `Invalid ADD COLUMN syntax: ${action.slice(0, 48)}` };
          }
          const existingIdx = table.columns.findIndex(
            (c) => c.name.toLowerCase() === parsed.column.name.toLowerCase(),
          );
          if (existingIdx >= 0) table.columns[existingIdx] = parsed.column;
          else table.columns.push(parsed.column);
          if (parsed.inlineFk) table.foreignKeys.push(parsed.inlineFk);
          continue;
        }

        // DROP COLUMN
        const dropColM = new RegExp(
          `^DROP\\s+(?:COLUMN\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})(?:\\s+(?:CASCADE|RESTRICT))?$`,
          "i",
        ).exec(action);
        if (dropColM?.[1]) {
          const colLower = cleanIdent(dropColM[1]).toLowerCase();
          table.columns = table.columns.filter((c) => c.name.toLowerCase() !== colLower);
          table.foreignKeys = table.foreignKeys.filter(
            (fk) => fk.fromColumn.toLowerCase() !== colLower,
          );
          continue;
        }

        // RENAME COLUMN
        const renameColM = new RegExp(
          `^RENAME\\s+(?:COLUMN\\s+)?(${IDENT})\\s+TO\\s+(${IDENT})$`,
          "i",
        ).exec(action);
        if (renameColM?.[1] && renameColM[2]) {
          const oldLower = cleanIdent(renameColM[1]).toLowerCase();
          const newName = cleanIdent(renameColM[2]);
          table.columns = table.columns.map((c) =>
            c.name.toLowerCase() === oldLower ? { ...c, name: newName } : c,
          );
          table.foreignKeys = table.foreignKeys.map((fk) =>
            fk.fromColumn.toLowerCase() === oldLower ? { ...fk, fromColumn: newName } : fk,
          );
          continue;
        }

        const renameTableM = new RegExp(`^RENAME\\s+TO\\s+(${IDENT})$`, "i").exec(action);
        if (renameTableM?.[1]) {
          const oldLower = table.name.toLowerCase();
          const newName = cleanIdent(renameTableM[1]);
          table.name = newName;
          for (const t of tables) {
            t.foreignKeys = t.foreignKeys.map((fk) =>
              fk.toTable.toLowerCase() === oldLower ? { ...fk, toTable: newName } : fk,
            );
          }
          continue;
        }

        // ALTER COLUMN ...
        const alterColM = new RegExp(
          `^ALTER\\s+(?:COLUMN\\s+)?(${IDENT})\\s+([\\s\\S]+)$`,
          "i",
        ).exec(action);
        if (alterColM?.[1] && alterColM[2]) {
          const colLower = cleanIdent(alterColM[1]).toLowerCase();
          const op = alterColM[2].trim();
          const colIdx = table.columns.findIndex((c) => c.name.toLowerCase() === colLower);
          if (colIdx < 0) {
            return { ok: false, error: `Unknown column "${cleanIdent(alterColM[1])}"` };
          }
          const cur = table.columns[colIdx]!;
          const typeM = /^(?:SET\s+DATA\s+)?TYPE\s+([\s\S]+?)(?:\s+USING\s+[\s\S]+)?$/i.exec(op);
          if (typeM?.[1]) {
            table.columns[colIdx] = { ...cur, dataType: typeM[1].trim() };
            continue;
          }
          if (/^SET\s+NOT\s+NULL$/i.test(op)) {
            table.columns[colIdx] = { ...cur, nullable: false };
            continue;
          }
          if (/^DROP\s+NOT\s+NULL$/i.test(op)) {
            table.columns[colIdx] = { ...cur, nullable: true };
            continue;
          }
          const setDefM = /^SET\s+DEFAULT\s+([\s\S]+)$/i.exec(op);
          if (setDefM?.[1]) {
            table.columns[colIdx] = { ...cur, defaultValue: setDefM[1].trim() };
            continue;
          }
          if (/^DROP\s+DEFAULT$/i.test(op)) {
            table.columns[colIdx] = { ...cur, defaultValue: null };
            continue;
          }
          return { ok: false, error: `Unsupported ALTER COLUMN clause: ${op.slice(0, 48)}` };
        }

        return { ok: false, error: `Unsupported ALTER TABLE action: ${action.slice(0, 48)}` };
      }
      appliedCount += 1;
      continue;
    }

    return { ok: false, error: `Unsupported or incomplete SQL: ${stmt.slice(0, 48)}` };
  }

  return { ok: true, tables, appliedCount };
}
