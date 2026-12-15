// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous lookup for optional user/repo studio guideline overrides.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous lookup for optional user/repo studio guideline overrides.
import * as NodePath from "node:path";

export type StudioGuidelineDomain = "ui" | "db";

const BUILTIN_UI_GUIDELINES = [
  "# Built-in Harpia UI Studio Guidelines",
  "- Inspect the real source screen and theme tokens first (`studio_ui_inspect`). Keep untouched chrome 1:1 with production.",
  "- For existing screens, wrap editable regions in `<!-- @harpia-region:ID -->...<!-- @/harpia-region:ID -->` and pass `allowedRegions` + `regionPatches` so untouched regions never drift.",
  "- Provide domain-authentic mock fixture data and interactive states (`default`, `empty`, `error`, `offline`). To make the State dropdown actually switch states live, ALWAYS define `window.__harpiaSetState = (stateId, fixture) => { ... }` (and/or style via `html[data-harpia-state='...']`) in your HTML script.",
  "- Use `<svg><use href='#ic-<name>'/></svg>` for icons; Harpia extracts real SVG sprites offline from `node_modules`.",
  "- Never use CSS viewport-height units (`vh`/`dvh`/`svh`) or `100vw` / `overflow-x: hidden`. Use `width: 100%`, `overflow-x: clip`, and flex scroll containers so sticky headers never break.",
  "- Avoid AI slop: no inert `href='#'`, no `transition: all`, no decorative `animate-ping`, no unprompted purple/indigo gradients.",
].join("\n");

const BUILTIN_DB_GUIDELINES = [
  "# Built-in Harpia Database Diagram Guidelines",
  "- For existing repos, call `studio_db_diagram` with `path` + `beforeRef: 'main'` to show Before/After schema diffs, migration risks, and SQL DDL preview.",
  "- For new table designs before writing migrations, pass `schema` (and `beforeSchema` when modifying existing tables) so the user can review columns, FKs, and indexes visually first.",
  "- Always review HIGH risks (`DROP_TABLE`, `DROP_COLUMN`, `NOT_NULL_NO_DEFAULT`, `NOT_NULL_TIGHTENED`) and MEDIUM risks (`UNINDEXED_FK`, `TYPE_CHANGE`, `CASCADE_DELETE`) before generating migrations.",
].join("\n");

export interface ResolvedStudioGuidelines {
  readonly source: "workspace" | "user" | "builtin";
  readonly path: string | null;
  readonly content: string;
}

/**
 * Loads customizable Studio guidelines with precedence:
 * 1. `<workspaceRoot>/.harpia/studio/<domain>-guidelines.md`
 * 2. `~/.harpia/studio/<domain>-guidelines.md`
 * 3. Built-in Harpia defaults (zero external skills required).
 */
export function loadStudioGuidelines(
  domain: StudioGuidelineDomain,
  workspaceRoot?: string | null,
): ResolvedStudioGuidelines {
  const fileName = `${domain}-guidelines.md`;
  const candidates: Array<{ readonly source: "workspace" | "user"; readonly filePath: string }> =
    [];

  if (workspaceRoot && workspaceRoot.trim().length > 0) {
    candidates.push({
      source: "workspace",
      filePath: NodePath.join(workspaceRoot.trim(), ".harpia", "studio", fileName),
    });
  }
  candidates.push({
    source: "user",
    filePath: NodePath.join(NodeOS.homedir(), ".harpia", "studio", fileName),
  });

  for (const candidate of candidates) {
    try {
      if (!NodeFS.existsSync(candidate.filePath)) continue;
      const stat = NodeFS.statSync(candidate.filePath);
      if (!stat.isFile() || stat.size > 64_000) continue;
      const text = NodeFS.readFileSync(candidate.filePath, "utf8").trim();
      if (text.length > 0) {
        return { source: candidate.source, path: candidate.filePath, content: text };
      }
    } catch {
      // Fall through to next candidate.
    }
  }

  return {
    source: "builtin",
    path: null,
    content: domain === "ui" ? BUILTIN_UI_GUIDELINES : BUILTIN_DB_GUIDELINES,
  };
}
