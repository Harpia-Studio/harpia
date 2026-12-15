// oxlint-disable harpia/no-untranslated-copy -- SQL keywords, PostgreSQL types, and technical completion labels are language-invariant SQL syntax.
import type { DbTableSpec } from "@harpia/contracts";

export type SqlTokenKind = "plain" | "keyword" | "type" | "ident" | "string" | "number" | "comment";

export interface SqlToken {
  readonly kind: SqlTokenKind;
  readonly text: string;
  readonly start: number;
}

export interface SqlCompletionItem {
  readonly label: string;
  readonly insertText: string;
  readonly detail: string;
  readonly kind: "keyword" | "type" | "table" | "column" | "snippet";
  /** Optional cursor offset from start of insertText after inserting. */
  readonly cursorOffset?: number;
}

export interface SqlCompletionResult {
  readonly replaceStart: number;
  readonly replaceEnd: number;
  readonly items: ReadonlyArray<SqlCompletionItem>;
}

const SQL_KEYWORDS = new Set([
  "CREATE",
  "TABLE",
  "ALTER",
  "DROP",
  "ADD",
  "COLUMN",
  "CONSTRAINT",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "NOT",
  "NULL",
  "UNIQUE",
  "DEFAULT",
  "IF",
  "EXISTS",
  "ON",
  "DELETE",
  "UPDATE",
  "CASCADE",
  "SET",
  "RESTRICT",
  "NO",
  "ACTION",
  "RENAME",
  "TO",
  "TYPE",
  "CHECK",
  "INDEX",
]);

const SQL_TYPES = new Set([
  "UUID",
  "TEXT",
  "VARCHAR",
  "CHAR",
  "BOOLEAN",
  "BOOL",
  "INT",
  "INT2",
  "INT4",
  "INT8",
  "INTEGER",
  "SMALLINT",
  "BIGINT",
  "SERIAL",
  "BIGSERIAL",
  "NUMERIC",
  "DECIMAL",
  "REAL",
  "FLOAT",
  "DOUBLE",
  "PRECISION",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "DATE",
  "TIME",
  "TIMETZ",
  "INTERVAL",
  "JSON",
  "JSONB",
  "BYTEA",
  "ENUM",
  "INET",
  "CIDR",
]);

const PG_TYPE_COMPLETIONS: ReadonlyArray<SqlCompletionItem> = [
  { label: "uuid", insertText: "uuid", detail: "Universally unique ID", kind: "type" },
  { label: "text", insertText: "text", detail: "Variable-length string", kind: "type" },
  {
    label: "varchar(255)",
    insertText: "varchar(255)",
    detail: "Bounded string (255 chars)",
    kind: "type",
  },
  { label: "boolean", insertText: "boolean", detail: "True or false flag", kind: "type" },
  { label: "integer", insertText: "integer", detail: "32-bit signed integer", kind: "type" },
  { label: "bigint", insertText: "bigint", detail: "64-bit signed integer", kind: "type" },
  {
    label: "numeric(10,2)",
    insertText: "numeric(10,2)",
    detail: "Exact decimal for money",
    kind: "type",
  },
  {
    label: "timestamptz",
    insertText: "timestamptz",
    detail: "Timestamp with timezone",
    kind: "type",
  },
  {
    label: "timestamp",
    insertText: "timestamp",
    detail: "Timestamp without timezone",
    kind: "type",
  },
  { label: "date", insertText: "date", detail: "Calendar date (YYYY-MM-DD)", kind: "type" },
  { label: "jsonb", insertText: "jsonb", detail: "Binary JSON object", kind: "type" },
  { label: "enum", insertText: "enum", detail: "Enumerated value", kind: "type" },
];

const CONSTRAINT_COMPLETIONS: ReadonlyArray<SqlCompletionItem> = [
  { label: "NOT NULL", insertText: "NOT NULL", detail: "Disallow NULL values", kind: "keyword" },
  { label: "PRIMARY KEY", insertText: "PRIMARY KEY", detail: "Table primary key", kind: "keyword" },
  { label: "UNIQUE", insertText: "UNIQUE", detail: "Disallow duplicate values", kind: "keyword" },
  {
    label: "DEFAULT gen_random_uuid()",
    insertText: "DEFAULT gen_random_uuid()",
    detail: "Auto-generate UUID v4",
    kind: "snippet",
  },
  {
    label: "DEFAULT now()",
    insertText: "DEFAULT now()",
    detail: "Current timestamp",
    kind: "snippet",
  },
  {
    label: "DEFAULT false",
    insertText: "DEFAULT false",
    detail: "Default boolean false",
    kind: "snippet",
  },
  {
    label: "DEFAULT true",
    insertText: "DEFAULT true",
    detail: "Default boolean true",
    kind: "snippet",
  },
  { label: "DEFAULT 0", insertText: "DEFAULT 0", detail: "Default numeric zero", kind: "snippet" },
  {
    label: "DEFAULT ''",
    insertText: "DEFAULT ''",
    detail: "Default empty string",
    kind: "snippet",
    cursorOffset: 9,
  },
  {
    label: "REFERENCES",
    insertText: "REFERENCES ",
    detail: "Link foreign key to another table",
    kind: "keyword",
  },
];

const TOKEN_REGEX =
  /(--[^\n]*|'(?:''|[^'])*'|"(?:""|[^"])*"|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export function tokenizeSql(source: string): ReadonlyArray<SqlToken> {
  const tokens: SqlToken[] = [];
  let lastIndex = 0;
  for (const match of source.matchAll(TOKEN_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ kind: "plain", text: source.slice(lastIndex, idx), start: lastIndex });
    }
    const text = match[0];
    let kind: SqlTokenKind = "plain";
    if (text.startsWith("--")) {
      kind = "comment";
    } else if (text.startsWith("'")) {
      kind = "string";
    } else if (text.startsWith('"')) {
      kind = "ident";
    } else if (/^\d/.test(text)) {
      kind = "number";
    } else {
      const upper = text.toUpperCase();
      if (SQL_KEYWORDS.has(upper)) {
        kind = "keyword";
      } else if (SQL_TYPES.has(upper)) {
        kind = "type";
      } else if (upper === "TRUE" || upper === "FALSE") {
        kind = "string";
      }
    }
    tokens.push({ kind, text, start: idx });
    lastIndex = idx + text.length;
  }
  if (lastIndex < source.length) {
    tokens.push({ kind: "plain", text: source.slice(lastIndex), start: lastIndex });
  }
  return tokens;
}

function isInsideCreateTableParens(beforeCursor: string): boolean {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  for (let i = 0; i < beforeCursor.length; i += 1) {
    const ch = beforeCursor[i];
    const next = beforeCursor[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (!inSingle && !inDouble && ch === "-" && next === "-") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
  }
  if (depth <= 0) return false;
  const lastCreate = beforeCursor.toUpperCase().lastIndexOf("CREATE TABLE");
  const lastSemi = beforeCursor.lastIndexOf(";");
  return lastCreate > lastSemi;
}

function buildStatementSnippets(
  tables: ReadonlyArray<DbTableSpec>,
): ReadonlyArray<SqlCompletionItem> {
  const firstTable = tables[0]?.name ?? "users";
  const secondTable = tables[1]?.name ?? "orders";
  return [
    {
      label: "CREATE TABLE",
      insertText: `CREATE TABLE "new_table" (\n  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  "created_at" timestamptz NOT NULL DEFAULT now()\n);`,
      detail: "New table with uuid PK & created_at",
      kind: "snippet",
      cursorOffset: 14,
    },
    {
      label: "ALTER TABLE ADD COLUMN",
      insertText: `ALTER TABLE "${firstTable}" ADD COLUMN "new_col" text NOT NULL DEFAULT '';`,
      detail: `Add a column to ${firstTable}`,
      kind: "snippet",
      cursorOffset: 14 + firstTable.length + 14,
    },
    {
      label: "ALTER TABLE ADD FOREIGN KEY",
      insertText: `ALTER TABLE "${secondTable}" ADD CONSTRAINT "fk_${secondTable}_${firstTable}" FOREIGN KEY ("${firstTable}_id") REFERENCES "${firstTable}"("id");`,
      detail: `Link ${secondTable} to ${firstTable}.id`,
      kind: "snippet",
    },
    {
      label: "DROP TABLE",
      insertText: `DROP TABLE "${firstTable}";`,
      detail: `Remove ${firstTable} table`,
      kind: "snippet",
    },
  ];
}

export function getSqlCompletions(
  source: string,
  cursor: number,
  tables: ReadonlyArray<DbTableSpec>,
): SqlCompletionResult | null {
  const before = source.slice(0, cursor);
  const lineStart = before.lastIndexOf("\n") + 1;
  const currentLine = before.slice(lineStart);

  // Skip completions inside a line comment
  if (currentLine.includes("--")) return null;

  const wordMatch = /[A-Za-z0-9_"]*$/.exec(currentLine);
  const prefixRaw = wordMatch ? wordMatch[0] : "";
  const prefixClean = prefixRaw.replace(/^"/, "").toLowerCase();
  const replaceStart = cursor - prefixRaw.length;
  const replaceEnd = prefixRaw.startsWith('"') && source[cursor] === '"' ? cursor + 1 : cursor;
  const beforePrefix = currentLine.slice(0, currentLine.length - prefixRaw.length);

  // 1. After REFERENCES "table"( -> suggest columns of that table
  const refColMatch = /REFERENCES\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(\s*$/i.exec(beforePrefix);
  if (refColMatch) {
    const targetName = refColMatch[1]?.toLowerCase() ?? "";
    const targetTable = tables.find((t) => t.name.toLowerCase() === targetName);
    if (targetTable) {
      const items = targetTable.columns
        .filter((c) => !prefixClean || c.name.toLowerCase().includes(prefixClean))
        .map<SqlCompletionItem>((c) => ({
          label: `"${c.name}"`,
          insertText: `"${c.name}"`,
          detail: `${c.dataType}${c.primaryKey ? " · PK" : ""}`,
          kind: "column",
        }));
      return items.length > 0 ? { replaceStart, replaceEnd, items } : null;
    }
  }

  // 2. After REFERENCES / ALTER TABLE / DROP TABLE -> suggest existing tables
  if (/(?:REFERENCES|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+$/i.test(beforePrefix)) {
    const items = tables
      .filter((t) => !prefixClean || t.name.toLowerCase().includes(prefixClean))
      .map<SqlCompletionItem>((t) => ({
        label: `"${t.name}"`,
        insertText: `"${t.name}"`,
        detail: `${t.columns.length} columns`,
        kind: "table",
      }));
    return items.length > 0 ? { replaceStart, replaceEnd, items } : null;
  }

  // 3. Inside CREATE TABLE (...)
  if (isInsideCreateTableParens(before)) {
    const trimmedBefore = beforePrefix.trim();
    // Line has just a column name like `"status" ` -> suggest PostgreSQL types
    if (/^(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/.test(trimmedBefore)) {
      const items = PG_TYPE_COMPLETIONS.filter(
        (item) => !prefixClean || item.label.toLowerCase().includes(prefixClean),
      );
      return items.length > 0 ? { replaceStart, replaceEnd, items } : null;
    }
    // Line already has column name + type -> suggest constraints & defaults
    if (/^(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z0-9_(),\s]+$/.test(trimmedBefore)) {
      const items = CONSTRAINT_COMPLETIONS.filter(
        (item) => !prefixClean || item.label.toLowerCase().includes(prefixClean),
      );
      return items.length > 0 ? { replaceStart, replaceEnd, items } : null;
    }
    // Start of a column line inside CREATE TABLE -> suggest common column templates
    const colSnippets: ReadonlyArray<SqlCompletionItem> = [
      {
        label: '"column_name" text NOT NULL',
        insertText: '"column_name" text NOT NULL,',
        detail: "Required text column",
        kind: "snippet",
        cursorOffset: 1,
      },
      {
        label: '"user_id" uuid REFERENCES ...',
        insertText: `"${tables[0]?.name ?? "users"}_id" uuid NOT NULL REFERENCES "${tables[0]?.name ?? "users"}"("id"),`,
        detail: "Foreign key column",
        kind: "snippet",
      },
      {
        label: '"updated_at" timestamptz',
        insertText: '"updated_at" timestamptz NOT NULL DEFAULT now(),',
        detail: "Timestamp column",
        kind: "snippet",
      },
      {
        label: '"active" boolean DEFAULT true',
        insertText: '"active" boolean NOT NULL DEFAULT true,',
        detail: "Boolean flag column",
        kind: "snippet",
      },
      {
        label: "PRIMARY KEY (...)",
        insertText: 'PRIMARY KEY ("id")',
        detail: "Composite primary key",
        kind: "keyword",
      },
    ];
    const filtered = colSnippets.filter(
      (item) => !prefixClean || item.label.toLowerCase().includes(prefixClean),
    );
    return filtered.length > 0 ? { replaceStart, replaceEnd, items: filtered } : null;
  }

  // 4. Top-level statement start -> suggest DDL snippets
  const snippets = buildStatementSnippets(tables).filter(
    (item) => !prefixClean || item.label.toLowerCase().includes(prefixClean),
  );
  return snippets.length > 0 ? { replaceStart, replaceEnd, items: snippets } : null;
}
