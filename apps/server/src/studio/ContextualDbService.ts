// oxlint-disable effecttsgo/node-builtin-import -- Runs read-only git status/diff to identify tables touched in the active workspace.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  DbSchemaDiff,
  DbSchemaSpec,
  StudioContextualDbInput,
  StudioContextualDbResult,
  StudioDbManifest,
} from "@harpia/contracts";

import { introspectDirectoryOrGitRef } from "./DbIntrospector.ts";
import { diffDbSchemas } from "./DbSchemaDiff.ts";

function collectTouchedPaths(workspaceRoot: string, explicit?: ReadonlyArray<string>): Set<string> {
  const paths = new Set<string>();
  for (const file of explicit ?? []) {
    const trimmed = file.trim();
    if (trimmed) paths.add(trimmed.replaceAll("\\", "/"));
  }
  try {
    const out = NodeChildProcess.execFileSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
      { cwd: workspaceRoot, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
    );
    for (const line of out.split("\n")) {
      const raw = line.slice(3).trim();
      if (!raw) continue;
      const renamed = raw.includes(" -> ") ? (raw.split(" -> ").pop() ?? raw) : raw;
      const cleaned = renamed.replace(/^"|"$/g, "").replaceAll("\\", "/");
      if (cleaned) paths.add(cleaned);
    }
  } catch {
    // Workspace may not be a git repo.
  }
  try {
    const out = NodeChildProcess.execFileSync(
      "git",
      ["-c", "core.quotepath=false", "diff", "--name-only", "HEAD"],
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) paths.add(trimmed.replaceAll("\\", "/"));
    }
  } catch {
    // Ignore when HEAD is unavailable.
  }
  return paths;
}

function candidateSchemaRoots(workspaceRoot: string): ReadonlyArray<string> {
  const candidates = [
    NodePath.join(workspaceRoot, "src", "database", "entities"),
    NodePath.join(workspaceRoot, "prisma"),
    NodePath.join(workspaceRoot, "src", "db"),
    NodePath.join(workspaceRoot, "src", "entities"),
    workspaceRoot,
  ];
  const dirs: string[] = [];
  for (const dir of candidates) {
    try {
      if (NodeFS.statSync(dir).isDirectory()) dirs.push(dir);
    } catch {
      // candidate does not exist
    }
  }
  return dirs.length > 0 ? dirs : [workspaceRoot];
}

function tableMatchesTouched(
  table: { readonly name: string; readonly sourceFile?: string | null | undefined },
  touched: ReadonlySet<string>,
  touchedTokens: ReadonlySet<string>,
): boolean {
  const lowerTable = table.name.toLowerCase();
  const tableSegments = new Set(lowerTable.split("_").filter((s) => s.length >= 3));
  const srcLower = (table.sourceFile ?? "").replaceAll("\\", "/").toLowerCase();
  for (const rel of touched) {
    const relLower = rel.toLowerCase();
    if (
      srcLower &&
      (srcLower === relLower ||
        srcLower.endsWith(`/${relLower}`) ||
        relLower.endsWith(`/${srcLower}`))
    ) {
      return true;
    }
  }
  for (const token of touchedTokens) {
    if (
      lowerTable === token ||
      lowerTable === `${token}s` ||
      `${lowerTable}s` === token ||
      tableSegments.has(token)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Contextual DB Viewer: introspects the workspace schema, selects ONLY the tables touched by the
 * active chat / git diff plus their direct 1-hop FK neighbors (capped at 12 tables), and computes
 * a Before/After diff when `beforeRef` is provided.
 */
export function buildContextualDbDiagram(
  input: StudioContextualDbInput,
  nowIso: string,
): StudioContextualDbResult {
  const workspaceRoot = input.workspaceRoot.trim();
  const roots = candidateSchemaRoots(workspaceRoot);
  let schemaRoot = roots[0] ?? workspaceRoot;
  let fullSchema: DbSchemaSpec = introspectDirectoryOrGitRef({
    path: schemaRoot,
    format: "auto",
    repoRoot: workspaceRoot,
  });
  if (fullSchema.tables.length === 0 && roots.length > 1) {
    for (let i = 1; i < roots.length; i += 1) {
      const nextRoot = roots[i]!;
      const nextSchema = introspectDirectoryOrGitRef({
        path: nextRoot,
        format: "auto",
        repoRoot: workspaceRoot,
      });
      if (nextSchema.tables.length > 0) {
        schemaRoot = nextRoot;
        fullSchema = nextSchema;
        break;
      }
    }
  }

  const touched = collectTouchedPaths(workspaceRoot, input.touchedFiles);
  const touchedTokens = new Set<string>();
  for (const rel of touched) {
    const base = NodePath.basename(rel).toLowerCase();
    const stem = base
      .replace(
        /\.(entity|model|schema|migration|service|controller|spec|test)\.(ts|js|tsx|jsx)$/i,
        "",
      )
      .replace(/\.(ts|js|tsx|jsx|sql|prisma)$/i, "")
      .replaceAll("-", "_");
    if (stem.length >= 3) touchedTokens.add(stem);
  }

  const matchedNames = new Set<string>();
  for (const table of fullSchema.tables) {
    if (matchedNames.size >= 12) break;
    if (tableMatchesTouched(table, touched, touchedTokens)) {
      matchedNames.add(table.name);
    }
  }

  // Include 1-hop FK neighbors so relationships of touched tables stay visible.
  const contextualSet = new Set<string>(matchedNames);
  if (matchedNames.size > 0) {
    for (const table of fullSchema.tables) {
      if (matchedNames.has(table.name)) {
        for (const fk of table.foreignKeys) {
          const target = fullSchema.tables.find(
            (t) => t.name.toLowerCase() === fk.toTable.toLowerCase(),
          );
          if (target && contextualSet.size < 12) contextualSet.add(target.name);
        }
      } else {
        for (const fk of table.foreignKeys) {
          if (
            [...matchedNames].some((m) => m.toLowerCase() === fk.toTable.toLowerCase()) &&
            contextualSet.size < 12
          ) {
            contextualSet.add(table.name);
          }
        }
      }
    }
  }

  const selectedTables =
    contextualSet.size > 0
      ? fullSchema.tables.filter((t) => contextualSet.has(t.name))
      : fullSchema.tables.slice(0, 8);

  const scopedSchema: DbSchemaSpec = {
    ...fullSchema,
    tables: selectedTables,
  };

  let diff: DbSchemaDiff | null = null;
  if (input.beforeRef && input.beforeRef.trim().length > 0) {
    try {
      const beforeFull = introspectDirectoryOrGitRef({
        path: schemaRoot,
        format: "auto",
        gitRef: input.beforeRef.trim(),
        repoRoot: workspaceRoot,
      });
      const selectedLower = new Set(selectedTables.map((t) => t.name.toLowerCase()));
      const beforeScoped: DbSchemaSpec = {
        ...beforeFull,
        tables: beforeFull.tables.filter(
          (t) =>
            selectedLower.has(t.name.toLowerCase()) ||
            tableMatchesTouched(t, touched, touchedTokens),
        ),
      };
      diff = diffDbSchemas(beforeScoped, scopedSchema);
    } catch {
      diff = null;
    }
  }

  const manifest: StudioDbManifest = {
    schemaVersion: 1,
    domain: "db",
    artifactId: `db-ctx-${nowIso.replace(/[^0-9]/g, "").slice(-8)}`,
    revision: 1,
    title:
      matchedNames.size > 0
        ? `Contextual DB (${selectedTables.length} of ${fullSchema.tables.length} tables)`
        : `Workspace DB (${selectedTables.length} of ${fullSchema.tables.length} tables)`,
    createdAt: nowIso,
    sourceFormat: scopedSchema.format,
    beforeRef: input.beforeRef ?? null,
    afterRef: null,
    schema: scopedSchema,
    diff,
  };

  return {
    manifest,
    matchedTables: [...matchedNames],
    totalTablesInRepo: fullSchema.tables.length,
  };
}
