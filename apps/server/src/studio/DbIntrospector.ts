// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure offline schema introspection and git cat-file reader.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure offline schema introspection and git cat-file reader.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure offline schema introspection and git cat-file reader.
import * as NodePath from "node:path";

import type {
  DbColumnSpec,
  DbForeignKeySpec,
  DbIndexSpec,
  DbSchemaSpec,
  DbSourceFormat,
  DbTableSpec,
} from "@harpia/contracts";

interface SchemaFileEntry {
  readonly path: string;
  readonly content: string;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "target",
  ".venv",
  "vendor",
]);

function cleanIdent(raw: string): string {
  return raw.trim().replace(/^[`"'[\s]+|[`"'\];\s]+$/g, "");
}

function splitTopLevelCommas(body: string): Array<string> {
  const parts: Array<string> = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && body[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      if (current.trim().length > 0) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

function extractBalancedBlock(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

// ── SQL DDL Parser ───────────────────────────────────────────────────────────

export function parseSqlSchema(files: ReadonlyArray<SchemaFileEntry>): ReadonlyArray<DbTableSpec> {
  const tables = new Map<
    string,
    {
      name: string;
      schema: string | null;
      sourceFile: string | null;
      columns: Array<DbColumnSpec>;
      foreignKeys: Array<DbForeignKeySpec>;
      indexes: Array<DbIndexSpec>;
    }
  >();

  for (const file of files) {
    const stripped = file.content.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

    const createTableRe =
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:([`"\w]+)\.)?([`"\w]+)\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = createTableRe.exec(stripped)) !== null) {
      const schemaName = match[1] ? cleanIdent(match[1]) : null;
      const tableName = cleanIdent(match[2] ?? "");
      if (!tableName) continue;
      const openParen = match.index + match[0].length - 1;
      const body = extractBalancedBlock(stripped, openParen, "(", ")");
      if (!body) continue;

      const columns: Array<DbColumnSpec> = [];
      const foreignKeys: Array<DbForeignKeySpec> = [];
      const indexes: Array<DbIndexSpec> = [];
      const tablePkCols = new Set<string>();
      const tableUniqueCols = new Set<string>();

      for (const rawItem of splitTopLevelCommas(body)) {
        const item = rawItem.trim();
        if (!item) continue;

        const pkMatch = /^(?:CONSTRAINT\s+[`"\w]+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(item);
        if (pkMatch?.[1]) {
          for (const col of pkMatch[1].split(",")) tablePkCols.add(cleanIdent(col).toLowerCase());
          continue;
        }

        const fkMatch =
          /^(?:CONSTRAINT\s+([`"\w]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:[`"\w]+\.)?([`"\w]+)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(
            item,
          );
        if (fkMatch) {
          const fromCol = cleanIdent(fkMatch[2] ?? "");
          const toTable = cleanIdent(fkMatch[3] ?? "");
          const toCol = cleanIdent(fkMatch[4] ?? "");
          if (fromCol && toTable && toCol) {
            foreignKeys.push({
              name: fkMatch[1] ? cleanIdent(fkMatch[1]) : null,
              fromColumn: fromCol,
              toTable,
              toColumn: toCol,
              onDelete: fkMatch[5] ? fkMatch[5].toUpperCase() : null,
              cardinality: "1:N",
            });
          }
          continue;
        }

        const uniqMatch =
          /^(?:CONSTRAINT\s+([`"\w]+)\s+)?UNIQUE(?:\s+KEY|\s+INDEX)?\s*(?:[`"\w]+\s*)?\(([^)]+)\)/i.exec(
            item,
          );
        if (uniqMatch?.[2]) {
          const cols = uniqMatch[2].split(",").map(cleanIdent).filter(Boolean);
          if (cols.length === 1 && cols[0]) tableUniqueCols.add(cols[0].toLowerCase());
          indexes.push({
            name: uniqMatch[1] ? cleanIdent(uniqMatch[1]) : `uq_${tableName}_${cols.join("_")}`,
            columns: cols,
            unique: true,
          });
          continue;
        }

        if (/^(?:CONSTRAINT|CHECK|INDEX|KEY)\b/i.test(item)) continue;

        const colMatch = /^([`"\w]+)\s+([a-zA-Z0-9_]+(?:\s*\([^)]+\))?(?:\s*\[\])?)(.*)$/i.exec(
          item,
        );
        if (!colMatch) continue;
        const colName = cleanIdent(colMatch[1] ?? "");
        const dataType = (colMatch[2] ?? "").trim();
        const rest = colMatch[3] ?? "";
        if (!colName || !dataType) continue;

        const isPk = /\bPRIMARY\s+KEY\b/i.test(rest);
        const isNotNull = isPk || /\bNOT\s+NULL\b/i.test(rest);
        const isUnique = /\bUNIQUE\b/i.test(rest);
        const defMatch = /\bDEFAULT\s+('(?:''|[^'])*'|[a-zA-Z0-9_().:+-]+)/i.exec(rest);
        const refMatch =
          /\bREFERENCES\s+(?:[`"\w]+\.)?([`"\w]+)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(
            rest,
          );
        const refStr = refMatch
          ? `${cleanIdent(refMatch[1] ?? "")}.${cleanIdent(refMatch[2] ?? "")}`
          : null;
        if (refMatch) {
          foreignKeys.push({
            name: null,
            fromColumn: colName,
            toTable: cleanIdent(refMatch[1] ?? ""),
            toColumn: cleanIdent(refMatch[2] ?? ""),
            onDelete: refMatch[3] ? refMatch[3].toUpperCase() : null,
            cardinality: isUnique ? "1:1" : "1:N",
          });
        }

        columns.push({
          name: colName,
          dataType,
          nullable: !isNotNull,
          primaryKey: isPk,
          unique: isUnique,
          defaultValue: defMatch?.[1]?.trim() ?? null,
          references: refStr,
          comment: null,
        });
      }

      const finalCols = columns.map((col) => {
        const lower = col.name.toLowerCase();
        const pk = col.primaryKey || tablePkCols.has(lower);
        const unique = col.unique || tableUniqueCols.has(lower);
        const fk = foreignKeys.find((f) => f.fromColumn.toLowerCase() === lower);
        return {
          ...col,
          primaryKey: pk,
          nullable: pk ? false : col.nullable,
          unique,
          references: col.references ?? (fk ? `${fk.toTable}.${fk.toColumn}` : null),
        };
      });

      tables.set(tableName.toLowerCase(), {
        name: tableName,
        schema: schemaName,
        sourceFile: file.path,
        columns: finalCols,
        foreignKeys,
        indexes,
      });
    }

    // CREATE [UNIQUE] INDEX
    const idxRe =
      /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"\w]+)\s+ON\s+(?:[`"\w]+\.)?([`"\w]+)\s*(?:USING\s+\w+\s*)?\(([^)]+)\)/gi;
    let idxMatch: RegExpExecArray | null;
    while ((idxMatch = idxRe.exec(stripped)) !== null) {
      const unique = Boolean(idxMatch[1]);
      const idxName = cleanIdent(idxMatch[2] ?? "");
      const tableName = cleanIdent(idxMatch[3] ?? "").toLowerCase();
      const cols = (idxMatch[4] ?? "")
        .split(",")
        .map((c) => cleanIdent(c.replace(/\s+(?:ASC|DESC|NULLS\s+(?:FIRST|LAST))\b/gi, "")))
        .filter(Boolean);
      const table = tables.get(tableName);
      if (table && idxName && cols.length > 0) {
        table.indexes.push({ name: idxName, columns: cols, unique });
      }
    }
  }

  return [...tables.values()].map((t) => ({
    name: t.name,
    schema: t.schema,
    sourceFile: t.sourceFile,
    description: null,
    columns: t.columns,
    foreignKeys: t.foreignKeys,
    indexes: t.indexes,
  }));
}

// ── Prisma Parser ────────────────────────────────────────────────────────────

export function parsePrismaSchema(
  files: ReadonlyArray<SchemaFileEntry>,
): ReadonlyArray<DbTableSpec> {
  const tables: Array<DbTableSpec> = [];

  for (const file of files) {
    const modelRe = /model\s+(\w+)\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = modelRe.exec(file.content)) !== null) {
      const modelName = match[1] ?? "";
      const openBrace = match.index + match[0].length - 1;
      const body = extractBalancedBlock(file.content, openBrace, "{", "}");
      if (!body || !modelName) continue;

      let tableName = modelName;
      const columns: Array<DbColumnSpec> = [];
      const foreignKeys: Array<DbForeignKeySpec> = [];
      const indexes: Array<DbIndexSpec> = [];

      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, "").trim();
        if (!line) continue;

        const mapMatch = /^@@map\(\s*["']([^"']+)["']\s*\)/.exec(line);
        if (mapMatch?.[1]) {
          tableName = mapMatch[1];
          continue;
        }
        const idxMatch = /^@@(index|unique)\(\s*\[([^\]]+)\]/i.exec(line);
        if (idxMatch?.[2]) {
          const cols = idxMatch[2].split(",").map(cleanIdent).filter(Boolean);
          indexes.push({
            name: `${idxMatch[1] === "unique" ? "uq" : "idx"}_${tableName}_${cols.join("_")}`,
            columns: cols,
            unique: idxMatch[1] === "unique",
          });
          continue;
        }
        if (line.startsWith("@@")) continue;

        const fieldMatch = /^(\w+)\s+(\w+)(\[\]|\?)?(.*)$/.exec(line);
        if (!fieldMatch) continue;
        const fieldName = fieldMatch[1] ?? "";
        const fieldType = fieldMatch[2] ?? "";
        const modifier = fieldMatch[3] ?? "";
        const attrs = fieldMatch[4] ?? "";

        if (modifier === "[]") continue; // back-relation list

        const relMatch =
          /@relation\([^)]*fields:\s*\[([^\]]+)\][^)]*references:\s*\[([^\]]+)\]/i.exec(attrs);
        if (relMatch) {
          const fromCol = cleanIdent(relMatch[1]?.split(",")[0] ?? "");
          const toCol = cleanIdent(relMatch[2]?.split(",")[0] ?? "");
          const onDeleteMatch = /onDelete:\s*(\w+)/i.exec(attrs);
          if (fromCol && toCol) {
            foreignKeys.push({
              name: null,
              fromColumn: fromCol,
              toTable: fieldType,
              toColumn: toCol,
              onDelete: onDeleteMatch?.[1]?.toUpperCase() ?? null,
              cardinality: "1:N",
            });
          }
          continue;
        }

        // Skip object relation field without scalar type
        if (
          /^[A-Z]/.test(fieldType) &&
          ![
            "String",
            "Int",
            "BigInt",
            "Float",
            "Decimal",
            "Boolean",
            "DateTime",
            "Json",
            "Bytes",
          ].includes(fieldType)
        ) {
          continue;
        }

        const isPk = /@id\b/.test(attrs);
        const isUnique = /@unique\b/.test(attrs);
        const defMatch = /@default\(([^)]+)\)/.exec(attrs);
        const colMap = /@map\(\s*["']([^"']+)["']\s*\)/.exec(attrs);

        columns.push({
          name: colMap?.[1] ?? fieldName,
          dataType: fieldType,
          nullable: modifier === "?" && !isPk,
          primaryKey: isPk,
          unique: isUnique,
          defaultValue: defMatch?.[1]?.trim() ?? null,
          references: null,
          comment: null,
        });
      }

      const linkedCols = columns.map((col) => {
        const fk = foreignKeys.find((f) => f.fromColumn.toLowerCase() === col.name.toLowerCase());
        return fk ? { ...col, references: `${fk.toTable}.${fk.toColumn}` } : col;
      });

      tables.push({
        name: tableName,
        schema: null,
        sourceFile: file.path,
        description: null,
        columns: linkedCols,
        foreignKeys,
        indexes,
      });
    }
  }

  return tables;
}

// ── TypeORM Entity Parser ────────────────────────────────────────────────────

const TS_TO_SQL_TYPE: Readonly<Record<string, string>> = {
  string: "varchar",
  number: "integer",
  boolean: "boolean",
  date: "timestamp",
  bigint: "bigint",
  buffer: "bytea",
};

export function parseTypeOrmSchema(
  files: ReadonlyArray<SchemaFileEntry>,
): ReadonlyArray<DbTableSpec> {
  const rawTables: Array<{
    readonly table: DbTableSpec;
  }> = [];
  const classToTable = new Map<string, string>();

  for (const file of files) {
    if (!/@Entity\b/.test(file.content)) continue;
    const entityMatch =
      /@Entity\(\s*(?:["']([^"']+)["']|\{[^}]*name\s*:\s*["']([^"']+)["'][^}]*\})?\s*\)/s.exec(
        file.content,
      );
    const classMatch = /export\s+class\s+(\w+)/.exec(file.content);
    const className = classMatch?.[1] ?? null;
    const tableName = entityMatch?.[1] ?? entityMatch?.[2] ?? className;
    if (!tableName) continue;
    if (className) classToTable.set(className.toLowerCase(), tableName);

    const columns: Array<DbColumnSpec> = [];
    const foreignKeys: Array<DbForeignKeySpec> = [];
    const indexes: Array<DbIndexSpec> = [];

    // Class-level @Index(["col1", "col2"], { unique: true })
    for (const idxMatch of file.content.matchAll(
      /@Index\(\s*(?:["']([^"']+)["']\s*,\s*)?\[([^\]]+)\](?:\s*,\s*\{([^}]*)\})?\s*\)/g,
    )) {
      const cols = (idxMatch[2] ?? "").split(",").map(cleanIdent).filter(Boolean);
      if (cols.length > 0) {
        indexes.push({
          name: idxMatch[1] ?? `idx_${tableName}_${cols.join("_")}`,
          columns: cols,
          unique: /unique\s*:\s*true/.test(idxMatch[3] ?? ""),
        });
      }
    }

    // Match decorated properties (allowing one level of nested parens like @ManyToOne(() => Entity))
    const propRe =
      /((?:@\w+(?:\((?:[^()]|\([^()]*\))*\))?\s*)+)(?:public\s+|readonly\s+)?(\w+)[?!]?\s*:\s*([^;=]+)[;=]/g;
    let match: RegExpExecArray | null;
    while ((match = propRe.exec(file.content)) !== null) {
      const decorators = match[1] ?? "";
      const propName = match[2] ?? "";
      const tsType = (match[3] ?? "").trim();
      if (!propName) continue;

      if (/@(?:ManyToOne|OneToOne)\b/.test(decorators)) {
        const targetMatch = /@(?:ManyToOne|OneToOne)\(\s*\(\s*\)\s*=>\s*(\w+)/.exec(decorators);
        const joinMatch = /@JoinColumn\(\s*\{?[^)]*name\s*:\s*["']([^"']+)["']/.exec(decorators);
        const onDeleteMatch = /onDelete\s*:\s*["']([^"']+)["']/.exec(decorators);
        const fromCol = joinMatch?.[1] ?? `${propName}Id`;
        const toTable = targetMatch?.[1] ?? tsType.split("|")[0]?.trim() ?? "";
        if (toTable) {
          foreignKeys.push({
            name: null,
            fromColumn: fromCol,
            toTable,
            toColumn: "id",
            onDelete: onDeleteMatch?.[1]?.toUpperCase() ?? null,
            cardinality: /@OneToOne\b/.test(decorators) ? "1:1" : "1:N",
          });
        }
        continue;
      }

      const isPk = /@Primary(?:Generated)?Column\b/.test(decorators);
      const isDateCol = /@(?:Create|Update|Delete)DateColumn\b/.test(decorators);
      const isCol = isPk || isDateCol || /@Column\b/.test(decorators);
      if (!isCol) continue;

      const nameMatch = /name\s*:\s*["']([^"']+)["']/.exec(decorators);
      const typeMatch = /type\s*:\s*["']([^"']+)["']/.exec(decorators);
      const defMatch = /default\s*:\s*([^,}\n]+)/.exec(decorators);
      const nullable =
        !isPk && (/nullable\s*:\s*true/.test(decorators) || /\|\s*null\b/.test(tsType));
      const unique = /unique\s*:\s*true/.test(decorators);
      const colName = nameMatch?.[1] ?? propName;
      const baseTsType = tsType.split("|")[0]?.trim().toLowerCase() ?? "string";
      const dataType =
        typeMatch?.[1] ??
        (isPk && /uuid/.test(decorators)
          ? "uuid"
          : isDateCol
            ? "timestamp"
            : (TS_TO_SQL_TYPE[baseTsType] ?? baseTsType));

      columns.push({
        name: colName,
        dataType,
        nullable,
        primaryKey: isPk,
        unique,
        defaultValue: defMatch?.[1]?.trim() ?? null,
        references: null,
        comment: null,
      });
    }

    const linkedCols = columns.map((col) => {
      const fk = foreignKeys.find((f) => f.fromColumn.toLowerCase() === col.name.toLowerCase());
      return fk ? { ...col, references: `${fk.toTable}.${fk.toColumn}` } : col;
    });

    rawTables.push({
      table: {
        name: tableName,
        schema: null,
        sourceFile: file.path,
        description: null,
        columns: linkedCols,
        foreignKeys,
        indexes,
      },
    });
  }

  return rawTables.map(({ table }) => {
    const resolvedFks = table.foreignKeys.map((fk) => {
      const mapped = classToTable.get(fk.toTable.toLowerCase());
      return mapped ? { ...fk, toTable: mapped } : fk;
    });
    const resolvedCols = table.columns.map((col) => {
      const fk = resolvedFks.find((f) => f.fromColumn.toLowerCase() === col.name.toLowerCase());
      return fk ? { ...col, references: `${fk.toTable}.${fk.toColumn}` } : col;
    });
    return {
      ...table,
      columns: resolvedCols,
      foreignKeys: resolvedFks,
    };
  });
}

// ── Drizzle Parser ───────────────────────────────────────────────────────────

export function parseDrizzleSchema(
  files: ReadonlyArray<SchemaFileEntry>,
): ReadonlyArray<DbTableSpec> {
  const tables: Array<DbTableSpec> = [];

  for (const file of files) {
    const tableRe = /(?:pgTable|sqliteTable|mysqlTable)\(\s*["']([^"']+)["']\s*,\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = tableRe.exec(file.content)) !== null) {
      const tableName = match[1] ?? "";
      const openBrace = match.index + match[0].length - 1;
      const body = extractBalancedBlock(file.content, openBrace, "{", "}");
      if (!body || !tableName) continue;

      const columns: Array<DbColumnSpec> = [];
      const foreignKeys: Array<DbForeignKeySpec> = [];

      for (const entry of splitTopLevelCommas(body)) {
        const colMatch = /^(\w+)\s*:\s*(\w+)\(\s*(?:["']([^"']+)["'])?[^)]*\)([\s\S]*)$/.exec(
          entry,
        );
        if (!colMatch) continue;
        const propName = colMatch[1] ?? "";
        const dataType = colMatch[2] ?? "text";
        const colName = colMatch[3] ?? propName;
        const chain = colMatch[4] ?? "";

        const isPk = /\.primaryKey\s*\(/.test(chain);
        const isNotNull = isPk || /\.notNull\s*\(/.test(chain);
        const isUnique = /\.unique\s*\(/.test(chain);
        const defMatch = /\.default\(([^)]+)\)/.exec(chain);
        const refMatch = /\.references\(\s*\(\s*\)\s*=>\s*(\w+)\.(\w+)/.exec(chain);
        const refStr = refMatch ? `${refMatch[1]}.${refMatch[2]}` : null;
        if (refMatch?.[1] && refMatch[2]) {
          foreignKeys.push({
            name: null,
            fromColumn: colName,
            toTable: refMatch[1],
            toColumn: refMatch[2],
            onDelete: /onDelete\s*:\s*["']([^"']+)["']/.exec(chain)?.[1]?.toUpperCase() ?? null,
            cardinality: isUnique ? "1:1" : "1:N",
          });
        }

        columns.push({
          name: colName,
          dataType,
          nullable: !isNotNull,
          primaryKey: isPk,
          unique: isUnique,
          defaultValue: defMatch?.[1]?.trim() ?? null,
          references: refStr,
          comment: null,
        });
      }

      tables.push({
        name: tableName,
        schema: null,
        sourceFile: file.path,
        description: null,
        columns,
        foreignKeys,
        indexes: [],
      });
    }
  }

  return tables;
}

// ── File Discovery & Batched Git Ref Reading ─────────────────────────────────

function isSchemaCandidatePath(filePath: string, format: DbSourceFormat): boolean {
  const lower = filePath.toLowerCase();
  if (format === "sql" || format === "auto") {
    if (lower.endsWith(".sql")) return true;
  }
  if (format === "prisma" || format === "auto") {
    if (lower.endsWith(".prisma")) return true;
  }
  if (format === "typeorm" || format === "auto") {
    if (lower.endsWith(".entity.ts") || /(?:^|\/)entities\//.test(lower)) {
      return lower.endsWith(".ts");
    }
  }
  if (format === "drizzle" || format === "auto") {
    if (
      (lower.includes("schema") || lower.includes("drizzle") || lower.includes("tables")) &&
      lower.endsWith(".ts")
    ) {
      return true;
    }
  }
  if (format === "json") {
    return lower.endsWith(".json");
  }
  return false;
}

function isEntitiesDirPath(dirPath: string): boolean {
  const normalized = dirPath.replaceAll("\\", "/").replace(/\/+$/, "");
  return /(?:^|\/)entities$/i.test(normalized);
}

function collectWorkingTreeFiles(rootDir: string, format: DbSourceFormat): Array<SchemaFileEntry> {
  const results: Array<SchemaFileEntry> = [];
  const rootIsEntitiesDir = isEntitiesDirPath(rootDir);
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || results.length >= 1000) return;
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 1000) break;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(NodePath.join(dir, entry.name), depth + 1);
        }
      } else if (entry.isFile()) {
        const full = NodePath.join(dir, entry.name);
        const rel = NodePath.relative(rootDir, full).replaceAll("\\", "/");
        const candidateRel = rootIsEntitiesDir ? `entities/${rel}` : rel;
        if (!isSchemaCandidatePath(candidateRel, format)) continue;
        try {
          const stat = NodeFS.statSync(full);
          if (stat.size > 512_000) continue;
          results.push({ path: rel, content: NodeFS.readFileSync(full, "utf8") });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };

  if (NodeFS.existsSync(rootDir) && NodeFS.statSync(rootDir).isFile()) {
    results.push({
      path: NodePath.basename(rootDir),
      content: NodeFS.readFileSync(rootDir, "utf8"),
    });
    return results;
  }

  walk(rootDir, 0);
  return results;
}

/** Reads schema files at any Git ref using a single batched `git cat-file --batch` subprocess. */
function collectGitRefFiles(
  repoRoot: string,
  gitRef: string,
  format: DbSourceFormat,
  subPath?: string,
): Array<SchemaFileEntry> {
  if (!gitRef || gitRef.startsWith("-")) {
    throw new Error(`Invalid git ref: ${gitRef}`);
  }
  const lsArgs = ["-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", gitRef];
  if (subPath && subPath.trim().length > 0 && subPath !== ".") lsArgs.push("--", subPath);
  const lsOut = NodeChildProcess.execFileSync("git", lsArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const rootIsEntitiesDir = isEntitiesDirPath(repoRoot);
  const matchingPaths = lsOut
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter((p) => {
      if (p.length === 0) return false;
      return isSchemaCandidatePath(rootIsEntitiesDir ? `entities/${p}` : p, format);
    })
    .slice(0, 1000);
  if (matchingPaths.length === 0) return [];

  const batchInput = matchingPaths.map((p) => `${gitRef}:./${p}\n`).join("");
  const rawBuf = NodeChildProcess.execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: batchInput,
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
  });

  const results: Array<SchemaFileEntry> = [];
  let offset = 0;
  for (const filePath of matchingPaths) {
    const nlIdx = rawBuf.indexOf(0x0a, offset);
    if (nlIdx === -1) break;
    const header = rawBuf.subarray(offset, nlIdx).toString("utf8").trim();
    offset = nlIdx + 1;
    if (header.endsWith("missing")) continue;
    const parts = header.split(" ");
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) break;
    if (size <= 512_000) {
      const content = rawBuf.subarray(offset, offset + size).toString("utf8");
      results.push({ path: filePath, content });
    }
    offset += size + 1; // trailing newline
  }
  return results;
}

function introspectSchemaFromFiles(
  files: ReadonlyArray<SchemaFileEntry>,
  format: DbSourceFormat,
  sourceLabel: string,
): DbSchemaSpec {
  const warnings: Array<string> = [];
  const allTables: Array<DbTableSpec> = [];
  let detectedFormat: DbSourceFormat = format;

  const prismaFiles = files.filter((f) => f.path.toLowerCase().endsWith(".prisma"));
  const sqlFiles = files.filter((f) => f.path.toLowerCase().endsWith(".sql"));
  const tsFiles = files.filter((f) => f.path.toLowerCase().endsWith(".ts"));

  if (format === "prisma" || (format === "auto" && prismaFiles.length > 0)) {
    const parsed = parsePrismaSchema(prismaFiles);
    if (parsed.length > 0) {
      allTables.push(...parsed);
      detectedFormat = "prisma";
    }
  }
  if (format === "typeorm" || (format === "auto" && allTables.length === 0 && tsFiles.length > 0)) {
    const parsed = parseTypeOrmSchema(tsFiles);
    if (parsed.length > 0) {
      allTables.push(...parsed);
      detectedFormat = "typeorm";
    }
  }
  if (format === "drizzle" || (format === "auto" && allTables.length === 0 && tsFiles.length > 0)) {
    const parsed = parseDrizzleSchema(tsFiles);
    if (parsed.length > 0) {
      allTables.push(...parsed);
      detectedFormat = "drizzle";
    }
  }
  if (format === "sql" || (format === "auto" && allTables.length === 0 && sqlFiles.length > 0)) {
    const parsed = parseSqlSchema(sqlFiles);
    if (parsed.length > 0) {
      allTables.push(...parsed);
      detectedFormat = "sql";
    }
  }

  if (allTables.length === 0) {
    warnings.push(`No tables discovered in ${sourceLabel} (format: ${format}).`);
  }

  return {
    format: detectedFormat,
    sourceLabel,
    tables: allTables,
    warnings,
  };
}

export function introspectDirectoryOrGitRef(input: {
  readonly path: string;
  readonly format?: DbSourceFormat;
  readonly gitRef?: string | null;
  readonly repoRoot?: string | null;
}): DbSchemaSpec {
  const format = input.format ?? "auto";
  if (input.gitRef && input.gitRef.trim().length > 0) {
    const defaultRepoRoot =
      NodeFS.existsSync(input.path) && NodeFS.statSync(input.path).isFile()
        ? NodePath.dirname(input.path)
        : input.path;
    const repoRoot = input.repoRoot?.trim() || defaultRepoRoot;
    const relSubPath = NodePath.relative(repoRoot, input.path).replaceAll("\\", "/");
    const files = collectGitRefFiles(
      repoRoot,
      input.gitRef.trim(),
      format,
      relSubPath.startsWith("..") ? undefined : relSubPath,
    );
    return introspectSchemaFromFiles(files, format, `${input.gitRef.trim()}:${relSubPath || "."}`);
  }
  const files = collectWorkingTreeFiles(input.path, format);
  return introspectSchemaFromFiles(files, format, input.path);
}
