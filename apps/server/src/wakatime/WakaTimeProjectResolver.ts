// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous path/gitdir resolver for WakaTime targets.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous path/gitdir resolver for WakaTime targets.
import * as NodePath from "node:path";

import type { WakaTimeLocalConfig } from "@harpia/contracts";

import { normalizeWakaTimeApiUrl } from "./WakaTimeRelay.ts";

export interface ResolvedWakaTimeTarget {
  /** Strictly a real repository or workspace folder name (never a worktree slug or UUID). */
  readonly project: string | null;
  /** Parent Harpia project workspace folder name (e.g. `bidchex-repos`), when available. */
  readonly workspaceProject: string | null;
  /** Real filesystem path sent as WakaTime `entity`. */
  readonly entity: string;
  /** Number of path segments in the resolved repo/folder root for WakaTime `project_root_count`. */
  readonly projectRootCount: number | null;
  /** Language inferred from the entity file extension, when applicable. */
  readonly language: string | null;
}

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ".ts": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".tsx": "TSX",
  ".js": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".jsx": "JSX",
  ".py": "Python",
  ".rs": "Rust",
  ".go": "Go",
  ".java": "Java",
  ".kt": "Kotlin",
  ".kts": "Kotlin",
  ".swift": "Swift",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#",
  ".c": "C",
  ".h": "C",
  ".cpp": "C++",
  ".cc": "C++",
  ".cxx": "C++",
  ".hpp": "C++",
  ".sql": "SQL",
  ".html": "HTML",
  ".htm": "HTML",
  ".css": "CSS",
  ".scss": "SCSS",
  ".sass": "Sass",
  ".less": "Less",
  ".json": "JSON",
  ".jsonc": "JSON",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".toml": "TOML",
  ".xml": "XML",
  ".md": "Markdown",
  ".mdx": "Markdown",
  ".sh": "Bash",
  ".bash": "Bash",
  ".zsh": "Bash",
  ".ps1": "PowerShell",
  ".tf": "Terraform",
  ".tfvars": "Terraform",
  ".prisma": "Prisma",
  ".graphql": "GraphQL",
  ".gql": "GraphQL",
  ".astro": "Astro",
  ".vue": "Vue.js",
  ".svelte": "Svelte",
  ".dart": "Dart",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".lua": "Lua",
  ".r": "R",
  ".zig": "Zig",
  ".env": "INI",
  ".ini": "INI",
  ".cfg": "INI",
};

export function detectLanguageFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const trimmed = filePath.trim();
  if (trimmed.length === 0) return null;
  const base = NodePath.basename(trimmed).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "Docker";
  if (base === "makefile") return "Makefile";
  const ext = NodePath.extname(base);
  return EXTENSION_LANGUAGES[ext] ?? null;
}

function countPathSegments(dirPath: string): number {
  const normalized = NodePath.resolve(dirPath).replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter((part) => part.length > 0);
  return parts.length;
}

function safeBasename(dirPath: string): string | null {
  const cleaned = dirPath.trim().replace(/[\\/]+$/, "");
  if (cleaned.length === 0) return null;
  const base = NodePath.basename(cleaned);
  return base.length > 0 && base !== "." && base !== ".." ? base : null;
}

/**
 * Given a `.git` file content (`gitdir: ...`), resolves the canonical main repository root
 * so Git worktrees ALWAYS map back to the real repository folder name, never the worktree slug.
 */
function resolveCanonicalRepoFromGitFile(
  gitFileDir: string,
  gitFileContent: string,
): string | null {
  const match = /^gitdir:\s*(.+)$/im.exec(gitFileContent);
  const rawGitDir = match?.[1]?.trim();
  if (!rawGitDir) return null;

  const resolvedGitDir = NodePath.isAbsolute(rawGitDir)
    ? NodePath.normalize(rawGitDir)
    : NodePath.resolve(gitFileDir, rawGitDir);

  const posix = resolvedGitDir.replaceAll("\\", "/");
  const worktreesMarker = "/.git/worktrees/";
  const worktreesIdx = posix.lastIndexOf(worktreesMarker);
  if (worktreesIdx > 0) {
    return NodePath.normalize(posix.slice(0, worktreesIdx));
  }

  // Fallback: check for a `commondir` file inside the gitdir (covers custom worktree layouts).
  try {
    const commonDirFile = NodePath.join(resolvedGitDir, "commondir");
    if (NodeFS.existsSync(commonDirFile)) {
      const commonRel = NodeFS.readFileSync(commonDirFile, "utf8").trim();
      if (commonRel.length > 0) {
        const commonGitDir = NodePath.resolve(resolvedGitDir, commonRel);
        if (NodePath.basename(commonGitDir) === ".git") {
          return NodePath.dirname(commonGitDir);
        }
      }
    }
  } catch {
    // Ignore filesystem errors and fall back to the directory holding `.git`.
  }

  // Submodule `.git` files point into `<parent>/.git/modules/<name>` — use the submodule folder itself.
  return gitFileDir;
}

/**
 * Walks up from `startPath` looking for the nearest `.git` entry and returns both the
 * local repository root (for `project_root_count`) and the canonical repository name
 * (resolving worktrees back to their parent repository's folder name).
 */
function findNearestGitRepo(
  startPath: string,
  stopAbove?: string | null,
): { readonly repoName: string; readonly localRoot: string } | null {
  let current: string;
  try {
    const resolved = NodePath.resolve(startPath);
    let stat: NodeFS.Stats | null = null;
    try {
      stat = NodeFS.statSync(resolved);
    } catch {
      stat = null;
    }
    current = stat?.isDirectory() ? resolved : NodePath.dirname(resolved);
  } catch {
    return null;
  }

  const normalizedStop = stopAbove ? NodePath.resolve(stopAbove) : null;

  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = NodePath.join(current, ".git");
    try {
      if (NodeFS.existsSync(dotGit)) {
        const stat = NodeFS.statSync(dotGit);
        if (stat.isDirectory()) {
          const name = safeBasename(current);
          if (name) return { repoName: name, localRoot: current };
        } else if (stat.isFile()) {
          const content = NodeFS.readFileSync(dotGit, "utf8");
          const canonicalRoot = resolveCanonicalRepoFromGitFile(current, content) ?? current;
          const name = safeBasename(canonicalRoot);
          if (name) return { repoName: name, localRoot: current };
        }
      }
    } catch {
      // Ignore unreadable directories and continue walking up.
    }

    if (normalizedStop !== null && current === normalizedStop) {
      break;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

/** Resolves WakaTime project strictly from real repo or folder names, never worktree slugs or UUIDs. */
export function resolveWakaTimeTarget(input: {
  readonly entityPath?: string | null;
  readonly worktreePath?: string | null;
  readonly projectWorkspaceRoot?: string | null;
}): ResolvedWakaTimeTarget | null {
  const worktreeRoot =
    input.worktreePath && input.worktreePath.trim().length > 0
      ? NodePath.resolve(input.worktreePath.trim())
      : null;
  const projectRoot =
    input.projectWorkspaceRoot && input.projectWorkspaceRoot.trim().length > 0
      ? NodePath.resolve(input.projectWorkspaceRoot.trim())
      : null;

  const baseForRelative = worktreeRoot ?? projectRoot;
  let resolvedEntity: string | null = null;
  if (input.entityPath && input.entityPath.trim().length > 0) {
    const rawEntity = input.entityPath.trim();
    if (NodePath.isAbsolute(rawEntity)) {
      resolvedEntity = NodePath.normalize(rawEntity);
    } else if (baseForRelative) {
      resolvedEntity = NodePath.resolve(baseForRelative, rawEntity);
    }
  }

  const effectiveEntity = resolvedEntity ?? worktreeRoot ?? projectRoot;
  if (!effectiveEntity) {
    return null;
  }

  const language = detectLanguageFromPath(resolvedEntity);
  const workspaceProject = projectRoot ? safeBasename(projectRoot) : null;

  // 1. Check for a Git repo on the most specific path (resolves both sub-repos and worktrees).
  const entityGit = findNearestGitRepo(effectiveEntity);
  if (entityGit) {
    return {
      project: entityGit.repoName,
      workspaceProject,
      entity: effectiveEntity,
      projectRootCount: countPathSegments(entityGit.localRoot),
      language,
    };
  }

  // 2. If the entity didn't match a .git (e.g. a newly created file path not yet on disk inside a
  //    multi-root workspace or worktree), check if its first path segment under the workspace root
  //    is a child folder inside a multi-root directory.
  if (resolvedEntity && baseForRelative) {
    const rel = NodePath.relative(baseForRelative, resolvedEntity);
    if (rel.length > 0 && !rel.startsWith("..") && !NodePath.isAbsolute(rel)) {
      const firstSegment = rel.split(/[\\/]/)[0];
      if (firstSegment && firstSegment !== "." && firstSegment !== "..") {
        const candidateChild = NodePath.join(baseForRelative, firstSegment);
        const childGit = findNearestGitRepo(candidateChild, candidateChild);
        if (childGit) {
          return {
            project: childGit.repoName,
            workspaceProject,
            entity: resolvedEntity,
            projectRootCount: countPathSegments(childGit.localRoot),
            language,
          };
        }
        // Check matching child repo under the original projectWorkspaceRoot as well.
        if (projectRoot && projectRoot !== baseForRelative) {
          const originalChild = NodePath.join(projectRoot, firstSegment);
          const originalChildGit = findNearestGitRepo(originalChild, originalChild);
          if (originalChildGit) {
            return {
              project: originalChildGit.repoName,
              workspaceProject,
              entity: resolvedEntity,
              projectRootCount: countPathSegments(candidateChild),
              language,
            };
          }
        }
      }
    }
  }

  // 3. Check if the projectWorkspaceRoot itself is a Git repo (covers worktree wrappers or
  //    directories where only projectRoot has `.git`).
  if (projectRoot) {
    const projectGit = findNearestGitRepo(projectRoot);
    if (projectGit) {
      return {
        project: projectGit.repoName,
        workspaceProject,
        entity: effectiveEntity,
        projectRootCount: countPathSegments(worktreeRoot ?? projectGit.localRoot),
        language,
      };
    }

    // 4. Plain non-git folder (e.g. multi-root container like `bidchex-repos`): ALWAYS use the
    //    real projectWorkspaceRoot folder name, NEVER the temporary worktree directory name.
    const folderName = safeBasename(projectRoot);
    return {
      project: folderName,
      workspaceProject,
      entity: effectiveEntity,
      projectRootCount: countPathSegments(worktreeRoot ?? projectRoot),
      language,
    };
  }

  // 5. No projectWorkspaceRoot provided; last resort is basename of the worktree/entity dir.
  return {
    project: safeBasename(worktreeRoot ?? NodePath.dirname(effectiveEntity)),
    workspaceProject,
    entity: effectiveEntity,
    projectRootCount: worktreeRoot ? countPathSegments(worktreeRoot) : null,
    language,
  };
}

export function maskWakaTimeApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return "••••••••";
  const prefix = trimmed.startsWith("waka_") ? "waka_" : trimmed.slice(0, 4);
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
}

export interface ParsedLocalWakaTimeConfig {
  readonly publicInfo: WakaTimeLocalConfig;
  readonly apiKey: string | null;
}

/**
 * Safely reads `~/.wakatime.cfg` (or `$WAKATIME_HOME/.wakatime.cfg`) so Harpia can offer
 * 1-click import without ever sending the raw API key back to the browser.
 */
export function readLocalWakaTimeConfig(
  homeDir: string = process.env.WAKATIME_HOME?.trim() || NodeOS.homedir(),
): ParsedLocalWakaTimeConfig {
  const cfgPath = NodePath.join(homeDir, ".wakatime.cfg");
  const empty: ParsedLocalWakaTimeConfig = {
    publicInfo: {
      found: false,
      path: cfgPath,
      hasApiKey: false,
      maskedApiKey: null,
      apiUrl: null,
    },
    apiKey: null,
  };

  try {
    if (!NodeFS.existsSync(cfgPath)) return empty;
    const raw = NodeFS.readFileSync(cfgPath, "utf8");
    let currentSection = "";
    let apiKey: string | null = null;
    let apiUrl: string | null = null;

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        currentSection = line.slice(1, -1).trim().toLowerCase();
        continue;
      }
      if (currentSection !== "settings") continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim().toLowerCase();
      const value = line
        .slice(eqIdx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (key === "api_key" && value.length > 0) {
        apiKey = value;
      } else if (key === "api_url" && value.length > 0) {
        apiUrl = normalizeWakaTimeApiUrl(value);
      }
    }

    return {
      publicInfo: {
        found: true,
        path: cfgPath,
        hasApiKey: apiKey !== null,
        maskedApiKey: apiKey ? maskWakaTimeApiKey(apiKey) : null,
        apiUrl,
      },
      apiKey,
    };
  } catch {
    return empty;
  }
}
