import type { AiMemoryLinkSource, AiMemoryRepoLink } from "@t3tools/contracts";

export interface ParsedAiMemoryToml {
  readonly workspace: string | null;
  readonly project: string | null;
}

/**
 * Lightweight TOML extractor for `.ai-memory.toml` markers (`workspace = "..."`, `project = "..."`).
 * Ignores comments and tolerates optional section headers (`[project]`, `[memory]`).
 */
export function parseAiMemoryToml(raw: string): ParsedAiMemoryToml {
  let workspace: string | null = null;
  let project: string | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line.length === 0 || line.startsWith("[")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (value.length === 0) {
      continue;
    }
    if (key === "workspace" && workspace === null) {
      workspace = value;
    } else if (key === "project" && project === null) {
      project = value;
    }
  }

  return { workspace, project };
}

/**
 * Derives an Akita-compatible project slug from a Git remote URL:
 * `github.com/acme/api.git` or `git@github.com:acme/api.git` -> `acme-api`.
 */
export function deriveProjectFromGitRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let repoPath = "";
  // SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@\s/]+@)?[^:\s/]+:(.+)$/.exec(trimmed);
  if (scpMatch !== null && !trimmed.includes("://")) {
    repoPath = scpMatch[1] ?? "";
  } else {
    try {
      const parsed = new URL(trimmed);
      repoPath = parsed.pathname;
    } catch {
      return null;
    }
  }

  const normalized = repoPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (normalized.length === 0) {
    return null;
  }

  const segments = normalized
    .split("/")
    .map((segment) =>
      segment
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-"),
    )
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return null;
  }

  return segments.join("-");
}

/**
 * Derives a fallback project slug from a local, remote, Windows, or WSL path.
 */
export function deriveProjectFromFolder(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter((part) => part.length > 0);
  const basename = parts[parts.length - 1] ?? "project";
  const slug = basename
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "project";
}

/**
 * Parses `.git/config` remote URLs without spawning a git subprocess.
 * Prefers `upstream` over `origin` to match Akita's project scope rule.
 */
export function parsePreferredGitRemote(gitConfigText: string): string | null {
  let currentRemote: string | null = null;
  let upstreamUrl: string | null = null;
  let originUrl: string | null = null;

  for (const rawLine of gitConfigText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const remoteMatch = /^\[remote\s+"([^"]+)"\]$/i.exec(line);
      currentRemote = remoteMatch ? (remoteMatch[1] ?? null) : null;
      continue;
    }
    if (currentRemote === null) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    if (key !== "url") {
      continue;
    }
    const value = line.slice(eqIndex + 1).trim();
    if (value.length === 0) {
      continue;
    }
    if (currentRemote === "upstream" && upstreamUrl === null) {
      upstreamUrl = value;
    } else if (currentRemote === "origin" && originUrl === null) {
      originUrl = value;
    }
  }

  return upstreamUrl ?? originUrl;
}

export function resolveRepoLink(args: {
  readonly relativePath: string;
  readonly fullPath: string;
  readonly defaultWorkspace: string;
  readonly tomlText: string | null;
  readonly gitConfigText: string | null;
}): AiMemoryRepoLink {
  const parsedToml = args.tomlText === null ? null : parseAiMemoryToml(args.tomlText);
  const remoteUrl =
    args.gitConfigText === null ? null : parsePreferredGitRemote(args.gitConfigText);
  const remoteProject = remoteUrl === null ? null : deriveProjectFromGitRemote(remoteUrl);

  const workspace = parsedToml?.workspace ?? args.defaultWorkspace;
  let project: string;
  let source: AiMemoryLinkSource;

  if (parsedToml?.project !== null && parsedToml?.project !== undefined) {
    project = parsedToml.project;
    source = "toml";
  } else if (remoteProject !== null) {
    project = remoteProject;
    source = "git_remote";
  } else {
    project = deriveProjectFromFolder(args.fullPath);
    source = "folder";
  }

  return {
    relativePath: args.relativePath,
    workspace,
    project,
    source,
    remoteUrl,
  };
}
