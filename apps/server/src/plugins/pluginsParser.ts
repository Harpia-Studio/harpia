// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure synchronous directory scanner for plugin/marketplace repositories
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure synchronous path resolution for plugin/marketplace repositories
import * as NodePath from "node:path";
import type { PluginRepoType, PluginSkillBrief } from "@harpia/contracts";
import { parse as parseYaml } from "yaml";
import { quoteColonPlainScalars } from "../provider/Drivers/skillFrontmatter.ts";

export interface ParsedGitSource {
  readonly cloneUrl: string;
  readonly displayName: string;
  readonly slug: string;
}

export interface ScannedPlugin {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly version?: string;
  readonly category?: string;
  readonly sourcePath: string;
  readonly skills: ReadonlyArray<PluginSkillBrief>;
  readonly hookCount: number;
  readonly mcpServerNames: ReadonlyArray<string>;
}

export interface ScannedSourceRepo {
  readonly repoType: PluginRepoType;
  readonly displayName?: string;
  readonly plugins: ReadonlyArray<ScannedPlugin>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const parseOptionalBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
};

export function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64)
    .replace(/^[.-]+|[.-]+$/g, "");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return "plugin";
  }
  return cleaned;
}

export function isSafePathSegment(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || name[i] === "/" || name[i] === "\\") {
      return false;
    }
  }
  return true;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeGitSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("-");
}

export function canonicalGitUrlKey(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

const SHORTHAND_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;
const SCP_GIT_URL_RE =
  /^git@[A-Za-z0-9][A-Za-z0-9.-]*:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\.git)?$/;

export function isGitLikeSource(input: string): boolean {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("git@") ||
    trimmed.startsWith("ssh://") ||
    trimmed.startsWith("github:")
  ) {
    return true;
  }
  // Shorthand like `owner/repo` (no leading slash, tilde, or drive letter)
  if (SHORTHAND_REPO_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export function parseGitSourceUrl(raw: string): ParsedGitSource | { readonly error: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return { error: "Repository URL cannot be empty." };
  if (hasWhitespaceOrControl(trimmed)) {
    return { error: "Git URLs must not contain whitespace or control characters." };
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return { error: "Git URLs must not include query strings or fragments." };
  }

  let cloneUrl: string;
  if (trimmed.startsWith("github:")) {
    const repo = trimmed.slice("github:".length).replace(/^\/+|\/+$/g, "");
    if (!SHORTHAND_REPO_RE.test(repo)) {
      return { error: "Expected github:owner/repo format." };
    }
    const [owner = "", repoPart = ""] = repo.split("/");
    const repoBase = repoPart.replace(/\.git$/i, "");
    if (!isSafeGitSegment(owner) || !isSafeGitSegment(repoPart) || !isSafeGitSegment(repoBase)) {
      return { error: "Invalid repository owner or name." };
    }
    cloneUrl = `https://github.com/${repo.endsWith(".git") ? repo : `${repo}.git`}`;
  } else if (SHORTHAND_REPO_RE.test(trimmed)) {
    const [owner = "", repoPart = ""] = trimmed.split("/");
    const repoBase = repoPart.replace(/\.git$/i, "");
    if (!isSafeGitSegment(owner) || !isSafeGitSegment(repoPart) || !isSafeGitSegment(repoBase)) {
      return { error: "Invalid repository owner or name." };
    }
    cloneUrl = `https://github.com/${trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`}`;
  } else if (trimmed.startsWith("https://") || trimmed.startsWith("ssh://")) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return { error: "Invalid Git URL." };
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "ssh:") {
      return { error: "Unsupported Git URL protocol." };
    }
    if (
      parsedUrl.password.length > 0 ||
      (parsedUrl.protocol === "https:" && parsedUrl.username.length > 0) ||
      parsedUrl.username.startsWith("-")
    ) {
      return { error: "Do not include embedded credentials in Git URLs." };
    }
    if (parsedUrl.hostname.length === 0 || parsedUrl.hostname.startsWith("-")) {
      return { error: "Invalid Git hostname." };
    }
    if (parsedUrl.search.length > 0 || parsedUrl.hash.length > 0) {
      return { error: "Git URLs must not include query strings or fragments." };
    }
    const segments = parsedUrl.pathname.split("/").filter(Boolean);
    if (segments.length < 2) {
      return { error: "Git URL must include owner and repository path." };
    }
    for (const segment of segments) {
      if (!isSafeGitSegment(segment)) {
        return { error: "Invalid path segment in Git URL." };
      }
    }
    const lastSeg = segments.at(-1) ?? "";
    const repoBase = lastSeg.replace(/\.git$/i, "");
    if (!isSafeGitSegment(repoBase)) {
      return { error: "Invalid repository name in Git URL." };
    }
    cloneUrl = trimmed;
  } else if (trimmed.startsWith("git@")) {
    const match = SCP_GIT_URL_RE.exec(trimmed);
    if (!match) {
      return { error: "Invalid git@ repository URL." };
    }
    const owner = match[1] ?? "";
    const repoPart = match[2] ?? "";
    const repoBase = repoPart.replace(/\.git$/i, "");
    if (!isSafeGitSegment(owner) || !isSafeGitSegment(repoPart) || !isSafeGitSegment(repoBase)) {
      return { error: "Invalid repository owner or name." };
    }
    cloneUrl = trimmed;
  } else {
    return { error: "Unsupported Git URL. Use owner/repo, https://, ssh://, or git@." };
  }

  const tail = cloneUrl
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split(/[/:]/)
    .filter(Boolean);
  const repoName = tail.at(-1) ?? "plugin-repo";
  const owner = tail.at(-2);
  const displayName = owner ? `${owner}/${repoName}` : repoName;
  return {
    cloneUrl,
    displayName,
    slug: sanitizeSlug(repoName),
  };
}

export function resolveSafeSubdir(root: string, relativePath: string): string | null {
  const resolvedRoot = NodePath.resolve(root);
  const candidate = NodePath.resolve(resolvedRoot, relativePath);
  if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${NodePath.sep}`)) {
    return null;
  }
  if (NodeFS.existsSync(candidate)) {
    try {
      const realRoot = NodeFS.realpathSync(resolvedRoot);
      const realCandidate = NodeFS.realpathSync(candidate);
      if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${NodePath.sep}`)) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return candidate;
}

export function parseSkillFrontmatter(markdown: string): {
  readonly name?: string;
  readonly description?: string;
  readonly frontmatterUserInvocationOnly?: boolean;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const rawYaml = match[1] ?? "";
  try {
    const parsed: unknown = parseYaml(quoteColonPlainScalars(rawYaml));
    if (!isRecord(parsed)) return {};
    const name = str(parsed.name);
    const description = str(parsed.description);
    const disableModelInvocation = parseOptionalBoolean(parsed["disable-model-invocation"]);
    return {
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(disableModelInvocation === true ? { frontmatterUserInvocationOnly: true } : {}),
    };
  } catch {
    return {};
  }
}

export function readSkillFromDir(skillDir: string): PluginSkillBrief | null {
  const skillFile = NodePath.join(skillDir, "SKILL.md");
  if (!NodeFS.existsSync(skillFile)) return null;
  let content: string;
  try {
    content = NodeFS.readFileSync(skillFile, "utf8");
  } catch {
    return null;
  }
  const meta = parseSkillFrontmatter(content);
  const rawName = meta.name ?? NodePath.basename(skillDir);
  const name = isSafePathSegment(rawName) ? rawName : sanitizeSlug(rawName);
  const hasScripts = NodeFS.existsSync(NodePath.join(skillDir, "scripts"));
  const hasReferences = NodeFS.existsSync(NodePath.join(skillDir, "references"));
  const descriptionCharCount = meta.description === undefined ? 0 : meta.description.trim().length;
  return {
    name,
    ...(meta.description === undefined ? {} : { description: meta.description }),
    path: skillDir,
    ...(hasScripts ? { hasScripts: true } : {}),
    ...(hasReferences ? { hasReferences: true } : {}),
    descriptionCharCount,
    ...(meta.frontmatterUserInvocationOnly ? { frontmatterUserInvocationOnly: true } : {}),
  };
}

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function countPluginHooks(pluginDir: string): number {
  const hooksJson = readJsonFile(NodePath.join(pluginDir, "hooks", "hooks.json"));
  if (!hooksJson) return 0;
  const hooks = isRecord(hooksJson.hooks) ? hooksJson.hooks : hooksJson;
  let count = 0;
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (isRecord(entry) && Array.isArray(entry.hooks)) {
        count += entry.hooks.length;
      } else {
        count += 1;
      }
    }
  }
  return count;
}

function readPluginMcpServerNames(pluginDir: string): ReadonlyArray<string> {
  const mcpJson = readJsonFile(NodePath.join(pluginDir, ".mcp.json"));
  if (!mcpJson) return [];
  const servers = isRecord(mcpJson.mcpServers) ? mcpJson.mcpServers : mcpJson;
  return Object.keys(servers).filter((key) => isRecord(servers[key]));
}

export function scanSkillsInDir(
  skillsParentDir: string,
  repoRoot?: string,
): ReadonlyArray<PluginSkillBrief> {
  if (!NodeFS.existsSync(skillsParentDir)) return [];
  let realRepoRoot: string | undefined;
  if (repoRoot !== undefined) {
    try {
      realRepoRoot = NodeFS.realpathSync(repoRoot);
    } catch {
      return [];
    }
  }
  const results: PluginSkillBrief[] = [];
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(skillsParentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = NodePath.join(skillsParentDir, entry.name);
    let realFull: string;
    try {
      realFull = NodeFS.realpathSync(full);
      if (!NodeFS.statSync(realFull).isDirectory()) continue;
    } catch {
      continue;
    }
    if (
      realRepoRoot !== undefined &&
      realFull !== realRepoRoot &&
      !realFull.startsWith(`${realRepoRoot}${NodePath.sep}`)
    ) {
      continue;
    }
    const skill = readSkillFromDir(full);
    if (skill) results.push(skill);
  }
  return results.toSorted((a, b) => a.name.localeCompare(b.name));
}

function scanSinglePluginDir(
  pluginDir: string,
  fallbackName: string,
  repoRoot: string,
  overrides?: {
    readonly displayName?: string;
    readonly description?: string;
    readonly version?: string;
    readonly category?: string;
  },
): ScannedPlugin {
  const manifest =
    readJsonFile(NodePath.join(pluginDir, ".claude-plugin", "plugin.json")) ??
    readJsonFile(NodePath.join(pluginDir, "plugin.json"));
  const name = str(manifest?.name) ?? fallbackName;
  const displayName = overrides?.displayName ?? str(manifest?.displayName);
  const description = overrides?.description ?? str(manifest?.description);
  const version = overrides?.version ?? str(manifest?.version);
  const category = overrides?.category ?? str(manifest?.category);
  const skills = scanSkillsInDir(NodePath.join(pluginDir, "skills"), repoRoot);
  const hookCount = countPluginHooks(pluginDir);
  const mcpServerNames = readPluginMcpServerNames(pluginDir);
  return {
    name,
    ...(displayName === undefined ? {} : { displayName }),
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    ...(category === undefined ? {} : { category }),
    sourcePath: pluginDir,
    skills,
    hookCount,
    mcpServerNames,
  };
}

export function scanSourceRepo(repoRoot: string): ScannedSourceRepo {
  const resolvedRoot = NodePath.resolve(repoRoot);

  // 1. Marketplace manifest (.claude-plugin/marketplace.json)
  const marketplace = readJsonFile(
    NodePath.join(resolvedRoot, ".claude-plugin", "marketplace.json"),
  );
  if (marketplace && Array.isArray(marketplace.plugins)) {
    const plugins: ScannedPlugin[] = [];
    for (const item of marketplace.plugins) {
      if (!isRecord(item)) continue;
      const name = str(item.name);
      const source = str(item.source);
      if (!name || !source) continue;
      const pluginDir = resolveSafeSubdir(resolvedRoot, source);
      if (!pluginDir || !NodeFS.existsSync(pluginDir)) continue;
      const displayName = str(item.displayName);
      const description = str(item.description);
      const version = str(item.version);
      const category = str(item.category);
      plugins.push(
        scanSinglePluginDir(pluginDir, name, resolvedRoot, {
          ...(displayName === undefined ? {} : { displayName }),
          ...(description === undefined ? {} : { description }),
          ...(version === undefined ? {} : { version }),
          ...(category === undefined ? {} : { category }),
        }),
      );
    }
    const displayName = str(marketplace.name);
    return {
      repoType: "marketplace",
      ...(displayName === undefined ? {} : { displayName }),
      plugins,
    };
  }

  // 2. Single-plugin repo (.claude-plugin/plugin.json or plugin.json at root)
  const rootPluginManifest =
    readJsonFile(NodePath.join(resolvedRoot, ".claude-plugin", "plugin.json")) ??
    readJsonFile(NodePath.join(resolvedRoot, "plugin.json"));
  if (rootPluginManifest) {
    const plugin = scanSinglePluginDir(resolvedRoot, NodePath.basename(resolvedRoot), resolvedRoot);
    return {
      repoType: "single-plugin",
      ...(plugin.displayName === undefined ? {} : { displayName: plugin.displayName }),
      plugins: [plugin],
    };
  }

  // 3. Multi-plugin convention (plugins/<name>/)
  const pluginsFolder = NodePath.join(resolvedRoot, "plugins");
  if (NodeFS.existsSync(pluginsFolder) && NodeFS.statSync(pluginsFolder).isDirectory()) {
    const entries = NodeFS.readdirSync(pluginsFolder, { withFileTypes: true });
    const plugins: ScannedPlugin[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const pluginDir = resolveSafeSubdir(resolvedRoot, NodePath.join("plugins", entry.name));
      if (!pluginDir) continue;
      const hasManifest =
        NodeFS.existsSync(NodePath.join(pluginDir, ".claude-plugin", "plugin.json")) ||
        NodeFS.existsSync(NodePath.join(pluginDir, "plugin.json"));
      const hasSkills = NodeFS.existsSync(NodePath.join(pluginDir, "skills"));
      const hasHooks = NodeFS.existsSync(NodePath.join(pluginDir, "hooks", "hooks.json"));
      if (hasManifest || hasSkills || hasHooks) {
        plugins.push(scanSinglePluginDir(pluginDir, entry.name, resolvedRoot));
      }
    }
    if (plugins.length > 0) {
      return {
        repoType: "multi-plugin",
        plugins: plugins.toSorted((a, b) => a.name.localeCompare(b.name)),
      };
    }
  }

  // 4. Skills-only repo (skills/<skill>/SKILL.md or root SKILL.md)
  const rootSkill = readSkillFromDir(resolvedRoot);
  if (rootSkill) {
    return {
      repoType: "skills-only",
      plugins: [
        {
          name: rootSkill.name,
          ...(rootSkill.description === undefined ? {} : { description: rootSkill.description }),
          sourcePath: resolvedRoot,
          skills: [rootSkill],
          hookCount: 0,
          mcpServerNames: [],
        },
      ],
    };
  }

  const rootSkills = scanSkillsInDir(NodePath.join(resolvedRoot, "skills"), resolvedRoot);
  return {
    repoType: "skills-only",
    plugins:
      rootSkills.length > 0
        ? [
            {
              name: NodePath.basename(resolvedRoot),
              sourcePath: resolvedRoot,
              skills: rootSkills,
              hookCount: 0,
              mcpServerNames: [],
            },
          ]
        : [],
  };
}
