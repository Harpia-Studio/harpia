// oxlint-disable-next-line effecttsgo/node-builtin-import -- runs git clone/pull CLI for plugin repositories
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- computes stable sha256 source IDs and temp file suffixes
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- manages local plugin directories, symlinks, and atomic registry writes
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolves plugin and agent skill paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  type PluginAgentTarget,
  type PluginCatalogItem,
  type PluginsAddSkillInput,
  type PluginsAddSourceInput,
  type PluginsContextBudget,
  type PluginsOverview,
  type PluginsPluginActionInput,
  type PluginsReadSkillInput,
  type PluginsReadSkillResult,
  type PluginsRemovedResult,
  type PluginsRemoveSkillInput,
  PluginsServiceError,
  type PluginsSetPluginSkillsModeInput,
  type PluginsSetPluginSkillsModeResult,
  type PluginsSetSkillModeInput,
  type PluginsSetSkillModeResult,
  type PluginsSourceIdInput,
  type PluginsTogglePluginInput,
  type PluginsToggleSkillInput,
  type PluginsToggleSkillResult,
  type PluginsUpdateSkillInput,
  type PluginSkillBrief,
  type PluginSkillEntry,
  type PluginSourceKind,
  type PluginSourceSummary,
  type SkillInvocationMode,
  type SkillInvocationModeUpdate,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import {
  getSkillInvocationMode,
  isSkillDisabled,
  normalizeSkillKey,
} from "@harpia/shared/agentTools";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  canonicalGitUrlKey,
  isGitLikeSource,
  isSafePathSegment,
  parseGitSourceUrl,
  parseSkillFrontmatter,
  readSkillFromDir,
  sanitizeSlug,
  scanSourceRepo,
} from "./pluginsParser.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const GIT_TIMEOUT_MS = 60_000;
const SKILL_FETCH_TIMEOUT_MS = 15_000;
const MAX_SKILL_MARKDOWN_BYTES = 512 * 1024;
const ALLOWED_SKILL_HOSTS = new Set(["raw.githubusercontent.com", "gist.githubusercontent.com"]);
const CONTEXT_BUDGET_WARNING_THRESHOLD_CHARS = 8_000;
const CONTEXT_BUDGET_THRESHOLD_CHARS = 12_000;

interface SkillModeSettingsSnapshot {
  readonly skillInvocationModes: Readonly<Record<string, SkillInvocationMode>>;
  readonly disabledSkills: ReadonlyArray<string>;
}

function resolveEffectiveSkillMode(input: {
  readonly names: ReadonlyArray<string>;
  readonly settings: SkillModeSettingsSnapshot;
  readonly frontmatterUserInvocationOnly?: boolean;
  readonly managedEnabled?: boolean;
}): SkillInvocationMode {
  for (const name of input.names) {
    const explicit = getSkillInvocationMode(input.settings.skillInvocationModes, name);
    if (explicit !== undefined) return explicit;
  }
  if (
    input.names.some((name) => isSkillDisabled(input.settings.disabledSkills, name)) ||
    input.managedEnabled === false
  ) {
    return "off";
  }
  if (input.frontmatterUserInvocationOnly === true) {
    return "slash_only";
  }
  return "auto";
}

function descriptionCharCountOf(description: string | undefined, precomputed?: number): number {
  if (precomputed !== undefined) return precomputed;
  return description === undefined ? 0 : description.trim().length;
}

type RegistryOrigin = "user" | "discovered";

interface StoredSource {
  readonly id: string;
  readonly name: string;
  readonly kind: PluginSourceKind;
  readonly urlOrPath: string;
  readonly localDir: string;
  readonly commitSha?: string;
  readonly lastSyncedAt?: string;
  readonly origin?: RegistryOrigin;
}

interface StoredInstalledPlugin {
  readonly sourceId: string;
  readonly pluginName: string;
  readonly enabled: boolean;
  readonly linkedSkills: ReadonlyArray<string>;
  readonly installedAt: string;
  readonly origin?: RegistryOrigin;
}

interface StoredManagedSkill {
  readonly name: string;
  readonly enabled: boolean;
  readonly createdAt: string;
}

interface PluginsRegistry {
  readonly version: 1 | 2;
  readonly sources: ReadonlyArray<StoredSource>;
  readonly installedPlugins: ReadonlyArray<StoredInstalledPlugin>;
  readonly managedSkills: ReadonlyArray<StoredManagedSkill>;
  readonly dismissedSourcePaths: ReadonlyArray<string>;
}

const EMPTY_REGISTRY: PluginsRegistry = {
  version: 2,
  sources: [],
  installedPlugins: [],
  managedSkills: [],
  dismissedSourcePaths: [],
};

function expandTilde(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return NodePath.join(home, input.slice(2));
  }
  return input;
}

function makeStableId(prefix: string, seed: string): string {
  const hash = NodeCrypto.createHash("sha256").update(seed).digest("hex").slice(0, 10);
  return `${prefix}-${hash}`;
}

function formatSkillMarkdown(slug: string, description: string, body: string): string {
  const hasFrontmatter = /^---\r?\n/.test(body);
  if (hasFrontmatter) return body;
  const escaped = JSON.stringify(description || `Custom skill ${slug}`);
  return `---\nname: ${slug}\ndescription: ${escaped}\n---\n\n${body}\n`;
}

async function fetchSkillMarkdown(url: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid skill URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only HTTPS skill URLs are allowed.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.port.length > 0) {
    throw new Error("Skill URLs must not include credentials or custom ports.");
  }
  if (!ALLOWED_SKILL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Only GitHub raw skill URLs are allowed.");
  }
  for (const segment of parsed.pathname.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error("Malformed skill URL path.");
    }
    if (segment === ".." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      throw new Error("Skill URL path must not traverse directories.");
    }
  }

  // oxlint-disable-next-line effecttsgo/global-fetch -- standalone download helper for importing a single SKILL.md from GitHub
  const res = await fetch(parsed.toString(), {
    signal: AbortSignal.timeout(SKILL_FETCH_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MAX_SKILL_MARKDOWN_BYTES) {
      throw new Error("SKILL.md exceeds maximum size limit.");
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_SKILL_MARKDOWN_BYTES) {
      throw new Error("SKILL.md exceeds maximum size limit.");
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_SKILL_MARKDOWN_BYTES) {
        await reader.cancel();
        throw new Error("SKILL.md exceeds maximum size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function isStrictSubdir(candidate: string, parentDir: string): boolean {
  const resolvedCandidate = NodePath.resolve(candidate);
  const resolvedParent = NodePath.resolve(parentDir);
  return (
    resolvedCandidate !== resolvedParent &&
    resolvedCandidate.startsWith(`${resolvedParent}${NodePath.sep}`)
  );
}

function tryRealpath(target: string): string | undefined {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return undefined;
  }
}

function tryIsFile(target: string): boolean {
  try {
    return NodeFS.statSync(target).isFile();
  } catch {
    return false;
  }
}

function safeRemoveDir(dir: string, expectedParent: string): void {
  if (!isStrictSubdir(dir, expectedParent)) return;
  try {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

async function runGit(args: ReadonlyArray<string>, cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", ...args],
    {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  return stdout.trim();
}

async function readGitHeadSha(repoDir: string): Promise<string | undefined> {
  try {
    const sha = await runGit(["rev-parse", "--short", "HEAD"], repoDir);
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

function isInsideDir(candidate: string, parentDir: string): boolean {
  const resolvedCandidate = NodePath.resolve(candidate);
  const resolvedParent = NodePath.resolve(parentDir);
  return (
    resolvedCandidate === resolvedParent ||
    resolvedCandidate.startsWith(`${resolvedParent}${NodePath.sep}`)
  );
}

function findMarketplaceOrPluginRoot(startDir: string): string | null {
  let current = NodePath.resolve(startDir);
  let pluginRoot: string | null = null;
  let marketplaceRoot: string | null = null;
  for (let depth = 0; depth < 6; depth += 1) {
    if (NodeFS.existsSync(NodePath.join(current, ".claude-plugin", "marketplace.json"))) {
      marketplaceRoot = current;
    } else if (
      pluginRoot === null &&
      (NodeFS.existsSync(NodePath.join(current, ".claude-plugin", "plugin.json")) ||
        NodeFS.existsSync(NodePath.join(current, "plugin.json")))
    ) {
      pluginRoot = current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return marketplaceRoot ?? pluginRoot;
}

function normalizeGitHubRawSkillUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const blobMatch = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(trimmed);
  if (blobMatch) {
    return `https://raw.githubusercontent.com/${blobMatch[1]}/${blobMatch[2]}/${blobMatch[3]}/${blobMatch[4]}`;
  }
  return trimmed;
}

export class PluginsService extends Context.Service<
  PluginsService,
  {
    readonly overview: Effect.Effect<PluginsOverview, PluginsServiceError>;
    readonly addSource: (
      input: PluginsAddSourceInput,
    ) => Effect.Effect<PluginSourceSummary, PluginsServiceError>;
    readonly syncSource: (
      input: PluginsSourceIdInput,
    ) => Effect.Effect<PluginSourceSummary, PluginsServiceError>;
    readonly removeSource: (
      input: PluginsSourceIdInput,
    ) => Effect.Effect<PluginsRemovedResult, PluginsServiceError>;
    readonly installPlugin: (
      input: PluginsPluginActionInput,
    ) => Effect.Effect<PluginCatalogItem, PluginsServiceError>;
    readonly uninstallPlugin: (
      input: PluginsPluginActionInput,
    ) => Effect.Effect<PluginsRemovedResult, PluginsServiceError>;
    readonly togglePlugin: (
      input: PluginsTogglePluginInput,
    ) => Effect.Effect<PluginCatalogItem, PluginsServiceError>;
    readonly addSkill: (
      input: PluginsAddSkillInput,
    ) => Effect.Effect<PluginSkillEntry, PluginsServiceError>;
    readonly updateSkill: (
      input: PluginsUpdateSkillInput,
    ) => Effect.Effect<PluginSkillEntry, PluginsServiceError>;
    readonly removeSkill: (
      input: PluginsRemoveSkillInput,
    ) => Effect.Effect<PluginsRemovedResult, PluginsServiceError>;
    readonly toggleSkill: (
      input: PluginsToggleSkillInput,
    ) => Effect.Effect<PluginsToggleSkillResult, PluginsServiceError>;
    readonly setSkillMode: (
      input: PluginsSetSkillModeInput,
    ) => Effect.Effect<PluginsSetSkillModeResult, PluginsServiceError>;
    readonly setPluginSkillsMode: (
      input: PluginsSetPluginSkillsModeInput,
    ) => Effect.Effect<PluginsSetPluginSkillsModeResult, PluginsServiceError>;
    readonly readSkill: (
      input: PluginsReadSkillInput,
    ) => Effect.Effect<PluginsReadSkillResult, PluginsServiceError>;
  }
>()("harpia/plugins/PluginsService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const serverSettings = yield* ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const mutex = yield* Semaphore.make(1);

  const pluginsRoot = NodePath.join(config.stateDir, "plugins");
  const sourcesDir = NodePath.join(pluginsRoot, "sources");
  const managedSkillsDir = NodePath.join(pluginsRoot, "skills");
  const registryPath = NodePath.join(pluginsRoot, "registry.json");

  const triggerProviderRefresh = Effect.forkDetach(
    providerRegistry.refresh().pipe(Effect.ignore),
  ).pipe(Effect.asVoid);

  const agentSkillDirs = (): ReadonlyArray<{
    readonly agent: string;
    readonly dir: string;
    readonly kind: "agents" | "claude";
  }> => [
    { agent: "Agents (Universal)", dir: NodePath.join(home, ".agents", "skills"), kind: "agents" },
    { agent: "Claude Code", dir: NodePath.join(home, ".claude", "skills"), kind: "claude" },
  ];

  const ensureDirs = () => {
    NodeFS.mkdirSync(sourcesDir, { recursive: true });
    NodeFS.mkdirSync(managedSkillsDir, { recursive: true });
  };

  const loadRegistry = (): PluginsRegistry => {
    try {
      if (!NodeFS.existsSync(registryPath)) return EMPTY_REGISTRY;
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(registryPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null) return EMPTY_REGISTRY;
      const rec = parsed as Partial<PluginsRegistry>;
      return {
        version: 2,
        sources: Array.isArray(rec.sources) ? rec.sources : [],
        installedPlugins: Array.isArray(rec.installedPlugins) ? rec.installedPlugins : [],
        managedSkills: Array.isArray(rec.managedSkills) ? rec.managedSkills : [],
        dismissedSourcePaths: Array.isArray(rec.dismissedSourcePaths)
          ? rec.dismissedSourcePaths.filter((item): item is string => typeof item === "string")
          : [],
      };
    } catch {
      return EMPTY_REGISTRY;
    }
  };

  const saveRegistry = (registry: PluginsRegistry) => {
    ensureDirs();
    const tmp = `${registryPath}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    if (!isStrictSubdir(tmp, pluginsRoot)) {
      throw new Error("Refusing to write registry outside plugins root.");
    }
    NodeFS.writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf8");
    NodeFS.renameSync(tmp, registryPath);
  };

  const isTargetInsideAllowedRoots = (
    targetPath: string,
    allowedRoots: ReadonlyArray<string>,
  ): boolean => {
    const resolvedTarget = NodePath.resolve(targetPath);
    const realTarget = tryRealpath(resolvedTarget);
    return allowedRoots.some((root) => {
      const resolvedRoot = NodePath.resolve(root);
      if (isInsideDir(resolvedTarget, resolvedRoot)) return true;
      if (realTarget === undefined) return false;
      const realRoot = tryRealpath(resolvedRoot) ?? resolvedRoot;
      return isInsideDir(realTarget, realRoot) || isInsideDir(realTarget, resolvedRoot);
    });
  };

  const findManagedSkill = (
    registry: PluginsRegistry,
    nameOrSlug: string,
  ): StoredManagedSkill | undefined => {
    const slug = sanitizeSlug(nameOrSlug);
    const direct = registry.managedSkills.find((s) => s.name === nameOrSlug || s.name === slug);
    if (direct) return direct;
    const lower = nameOrSlug.toLowerCase();
    return registry.managedSkills.find(
      (s) =>
        readSkillFromDir(NodePath.join(managedSkillsDir, s.name))?.name.toLowerCase() === lower,
    );
  };

  const linkSkillToDir = (
    targetDir: string,
    skillName: string,
    skillSourceDir: string,
    allowedRoots: ReadonlyArray<string>,
  ) => {
    if (!isSafePathSegment(skillName)) return;
    const resolvedSource = NodePath.resolve(skillSourceDir);
    const realSource = tryRealpath(resolvedSource);
    const linkType = platform === "win32" ? "junction" : "dir";
    try {
      const resolvedTargetDir = NodePath.resolve(targetDir);
      NodeFS.mkdirSync(resolvedTargetDir, { recursive: true });
      const linkPath = NodePath.join(resolvedTargetDir, skillName);
      if (NodePath.dirname(NodePath.resolve(linkPath)) !== resolvedTargetDir) {
        return;
      }
      let existingStat: NodeFS.Stats | undefined;
      try {
        existingStat = NodeFS.lstatSync(linkPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      if (existingStat !== undefined) {
        if (!existingStat.isSymbolicLink()) return;
        const existingTarget = NodePath.resolve(
          NodePath.dirname(linkPath),
          NodeFS.readlinkSync(linkPath),
        );
        const targetExists = NodeFS.existsSync(linkPath);
        const realExistingTarget = targetExists ? tryRealpath(existingTarget) : undefined;
        const sameTarget =
          existingTarget === resolvedSource ||
          (realExistingTarget !== undefined &&
            realSource !== undefined &&
            realExistingTarget === realSource);
        if (sameTarget && targetExists) return;
        if (!targetExists || isTargetInsideAllowedRoots(existingTarget, allowedRoots)) {
          NodeFS.unlinkSync(linkPath);
        } else {
          return;
        }
      }
      NodeFS.symlinkSync(resolvedSource, linkPath, linkType);
    } catch {
      // Best-effort per agent directory.
    }
  };

  const unlinkSkillFromDir = (
    targetDir: string,
    skillName: string,
    allowedRoots: ReadonlyArray<string>,
  ) => {
    if (!isSafePathSegment(skillName)) return;
    const resolvedTargetDir = NodePath.resolve(targetDir);
    const linkPath = NodePath.join(resolvedTargetDir, skillName);
    if (NodePath.dirname(NodePath.resolve(linkPath)) !== resolvedTargetDir) {
      return;
    }
    try {
      const stat = NodeFS.lstatSync(linkPath);
      if (!stat.isSymbolicLink()) return;
      const resolvedTarget = NodePath.resolve(
        NodePath.dirname(linkPath),
        NodeFS.readlinkSync(linkPath),
      );
      if (isTargetInsideAllowedRoots(resolvedTarget, allowedRoots)) {
        NodeFS.unlinkSync(linkPath);
      }
    } catch {
      // Not present or inaccessible.
    }
  };

  const linkSkillToAgents = (
    skillName: string,
    skillSourceDir: string,
    allowedRoots: ReadonlyArray<string> = [pluginsRoot],
  ) => {
    for (const target of agentSkillDirs()) {
      linkSkillToDir(target.dir, skillName, skillSourceDir, allowedRoots);
    }
  };

  const unlinkSkillFromAgents = (skillName: string, allowedRoots: ReadonlyArray<string>) => {
    for (const target of agentSkillDirs()) {
      unlinkSkillFromDir(target.dir, skillName, allowedRoots);
    }
  };

  // D2 symlink lifecycle: slash_only unlinks ~/.agents/skills to stop passive disk leaks while
  // keeping ~/.claude/skills where skillOverrides suppresses passive context; off unlinks both.
  const applySkillSymlinksForMode = (
    skillName: string,
    skillSourceDir: string | undefined,
    mode: SkillInvocationMode,
    allowedRoots: ReadonlyArray<string>,
  ) => {
    for (const target of agentSkillDirs()) {
      if (mode === "off") {
        unlinkSkillFromDir(target.dir, skillName, allowedRoots);
      } else if (mode === "slash_only") {
        if (target.kind === "agents") {
          unlinkSkillFromDir(target.dir, skillName, allowedRoots);
        } else if (skillSourceDir !== undefined) {
          linkSkillToDir(target.dir, skillName, skillSourceDir, allowedRoots);
        }
      } else if (skillSourceDir !== undefined) {
        linkSkillToDir(target.dir, skillName, skillSourceDir, allowedRoots);
      }
    }
  };

  const updateSkillModesInSettings = Effect.fnUntraced(function* (
    updates: ReadonlyArray<{
      readonly canonicalName: string;
      readonly aliases: ReadonlyArray<string>;
      readonly mode: SkillInvocationModeUpdate;
    }>,
  ) {
    if (updates.length === 0) return;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new PluginsServiceError({ message: "Failed to read settings.", cause }),
      ),
    );
    const modePatch: Record<string, SkillInvocationMode | null> = {};
    const nextDisabled = new Set(settings.disabledSkills);

    for (const update of updates) {
      const canonical = update.canonicalName.trim();
      const aliasKeys = new Set(
        [canonical, ...update.aliases].map(normalizeSkillKey).filter((key) => key.length > 0),
      );
      for (const existingKey of Object.keys(settings.skillInvocationModes)) {
        if (aliasKeys.has(normalizeSkillKey(existingKey))) {
          modePatch[existingKey] = null;
        }
      }
      for (const existing of nextDisabled) {
        if (aliasKeys.has(normalizeSkillKey(existing))) {
          nextDisabled.delete(existing);
        }
      }
      if (canonical.length > 0) {
        if (update.mode === "default") {
          modePatch[canonical] = null;
        } else {
          modePatch[canonical] = update.mode;
          if (update.mode === "off") {
            nextDisabled.add(canonical);
          }
        }
      }
    }

    yield* serverSettings
      .updateSettings({
        skillInvocationModes: modePatch,
        disabledSkills: [...nextDisabled].toSorted(),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginsServiceError({ message: "Failed to update skill settings.", cause }),
        ),
      );
  });

  const setDisabledSkills = Effect.fnUntraced(function* (
    names: ReadonlyArray<string>,
    disabled: boolean,
  ) {
    if (names.length === 0) return;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new PluginsServiceError({ message: "Failed to read settings.", cause }),
      ),
    );
    const current = new Set(settings.disabledSkills);
    for (const name of names) {
      if (disabled) {
        current.add(name);
      } else {
        for (const existing of current) {
          if (existing.toLowerCase() === name.toLowerCase()) {
            current.delete(existing);
          }
        }
      }
    }
    yield* serverSettings
      .updateSettings({ disabledSkills: [...current].toSorted() })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginsServiceError({ message: "Failed to update skill settings.", cause }),
        ),
      );
  });

  const clearSkillSettings = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
    if (names.length === 0) return;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new PluginsServiceError({ message: "Failed to read settings.", cause }),
      ),
    );
    const targetKeys = new Set(names.map(normalizeSkillKey).filter((key) => key.length > 0));
    if (targetKeys.size === 0) return;
    const nextDisabled = settings.disabledSkills.filter(
      (existing) => !targetKeys.has(normalizeSkillKey(existing)),
    );
    const modePatch: Record<string, SkillInvocationMode | null> = {};
    for (const existingKey of Object.keys(settings.skillInvocationModes)) {
      if (targetKeys.has(normalizeSkillKey(existingKey))) {
        modePatch[existingKey] = null;
      }
    }
    const disabledChanged = nextDisabled.length !== settings.disabledSkills.length;
    const modesChanged = Object.keys(modePatch).length > 0;
    if (!disabledChanged && !modesChanged) return;
    yield* serverSettings
      .updateSettings({
        ...(disabledChanged ? { disabledSkills: nextDisabled.toSorted() } : {}),
        ...(modesChanged ? { skillInvocationModes: modePatch } : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginsServiceError({ message: "Failed to update skill settings.", cause }),
        ),
      );
  });

  const collectGloballyLinkedSkillPaths = (): ReadonlySet<string> => {
    const linked = new Set<string>();
    for (const target of agentSkillDirs()) {
      if (!NodeFS.existsSync(target.dir)) continue;
      try {
        for (const entry of NodeFS.readdirSync(target.dir, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const real = tryRealpath(NodePath.join(target.dir, entry.name));
          if (real !== undefined) linked.add(real);
        }
      } catch {
        // Ignore unreadable agent skill dir.
      }
    }
    return linked;
  };

  const enrichSkillBrief = (
    skill: PluginSkillBrief,
    skillSettings?: SkillModeSettingsSnapshot,
  ): PluginSkillBrief => {
    const descriptionCharCount = descriptionCharCountOf(
      skill.description,
      skill.descriptionCharCount,
    );
    const invocationMode =
      skillSettings === undefined
        ? skill.frontmatterUserInvocationOnly === true
          ? "slash_only"
          : "auto"
        : resolveEffectiveSkillMode({
            names: [skill.name],
            settings: skillSettings,
            ...(skill.frontmatterUserInvocationOnly === undefined
              ? {}
              : { frontmatterUserInvocationOnly: skill.frontmatterUserInvocationOnly }),
          });
    return {
      ...skill,
      invocationMode,
      descriptionCharCount,
    };
  };

  const buildSourceSummary = (
    source: StoredSource,
    registry: PluginsRegistry,
    managed: boolean,
    skillSettings?: SkillModeSettingsSnapshot,
  ): PluginSourceSummary => {
    if (!NodeFS.existsSync(source.localDir)) {
      return {
        id: source.id,
        name: source.name,
        kind: source.kind,
        urlOrPath: source.urlOrPath,
        ...(source.commitSha === undefined ? {} : { commitSha: source.commitSha }),
        ...(source.lastSyncedAt === undefined ? {} : { lastSyncedAt: source.lastSyncedAt }),
        managed,
        repoType: "skills-only",
        plugins: [],
        error: "Source directory not found on disk.",
      };
    }

    const scanned = scanSourceRepo(source.localDir);
    const plugins: PluginCatalogItem[] = scanned.plugins.map((plugin) => {
      const installedRecord = registry.installedPlugins.find(
        (item) => item.sourceId === source.id && item.pluginName === plugin.name,
      );
      return {
        pluginId: `${source.id}:${plugin.name}`,
        name: plugin.name,
        ...(plugin.displayName === undefined ? {} : { displayName: plugin.displayName }),
        ...(plugin.description === undefined ? {} : { description: plugin.description }),
        ...(plugin.version === undefined ? {} : { version: plugin.version }),
        ...(plugin.category === undefined ? {} : { category: plugin.category }),
        sourcePath: plugin.sourcePath,
        skills: plugin.skills.map((skill) => enrichSkillBrief(skill, skillSettings)),
        hookCount: plugin.hookCount,
        mcpServerNames: plugin.mcpServerNames,
        installed: installedRecord !== undefined,
        enabled: installedRecord?.enabled ?? false,
      };
    });

    return {
      id: source.id,
      name: source.name || scanned.displayName || NodePath.basename(source.localDir),
      kind: source.kind,
      urlOrPath: source.urlOrPath,
      ...(source.commitSha === undefined ? {} : { commitSha: source.commitSha }),
      ...(source.lastSyncedAt === undefined ? {} : { lastSyncedAt: source.lastSyncedAt }),
      managed,
      repoType: scanned.repoType,
      plugins,
    };
  };

  const discoverUnmanagedReposAndSkills = (
    registry: PluginsRegistry,
    skillSettings: SkillModeSettingsSnapshot,
    providerSkills: ReadonlyMap<
      string,
      {
        readonly description?: string;
        readonly providers: string[];
        readonly userInvocationOnly?: boolean;
      }
    >,
  ): {
    readonly discoveredSources: ReadonlyArray<PluginSourceSummary>;
    readonly discoveredSkills: ReadonlyArray<PluginSkillEntry>;
  } => {
    const knownDirs = new Set(registry.sources.map((s) => NodePath.resolve(s.localDir)));
    const managedSkillNames = new Set<string>();
    for (const s of registry.managedSkills) {
      managedSkillNames.add(s.name.toLowerCase());
      const frontmatterName = readSkillFromDir(NodePath.join(managedSkillsDir, s.name))?.name;
      if (frontmatterName !== undefined) {
        managedSkillNames.add(frontmatterName.toLowerCase());
      }
    }
    const pluginSkillNames = new Set<string>();
    for (const installed of registry.installedPlugins) {
      for (const skill of installed.linkedSkills) {
        pluginSkillNames.add(skill.toLowerCase());
      }
    }

    const detectedRepoRoots = new Map<string, string>();
    const standaloneMap = new Map<string, PluginSkillEntry>();

    const knownMarketplacesPath = NodePath.join(
      home,
      ".claude",
      "plugins",
      "known_marketplaces.json",
    );
    if (NodeFS.existsSync(knownMarketplacesPath)) {
      try {
        const parsed: unknown = JSON.parse(NodeFS.readFileSync(knownMarketplacesPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value !== "object" || value === null) continue;
            const installLocation = (value as Record<string, unknown>).installLocation;
            if (typeof installLocation === "string" && NodeFS.existsSync(installLocation)) {
              const resolved = NodePath.resolve(installLocation);
              if (!knownDirs.has(resolved)) {
                detectedRepoRoots.set(resolved, key);
              }
            }
          }
        }
      } catch {
        // Ignore malformed Claude plugin file.
      }
    }

    const scanRoots = [
      NodePath.join(home, ".agents", "skills"),
      NodePath.join(home, ".claude", "skills"),
      NodePath.join(home, ".gemini", "config", "skills"),
    ];

    for (const rootDir of scanRoots) {
      if (!NodeFS.existsSync(rootDir)) continue;
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = NodePath.join(rootDir, entry.name);
        let realDir = full;
        try {
          realDir = NodeFS.realpathSync(full);
          if (!NodeFS.statSync(realDir).isDirectory()) continue;
        } catch {
          continue;
        }

        if (isInsideDir(realDir, pluginsRoot)) continue;

        const skill = readSkillFromDir(realDir);
        if (!skill) continue;

        const lower = skill.name.toLowerCase();
        if (managedSkillNames.has(lower) || pluginSkillNames.has(lower)) continue;

        const parentRepo = findMarketplaceOrPluginRoot(realDir);
        if (parentRepo && !knownDirs.has(parentRepo)) {
          detectedRepoRoots.set(parentRepo, NodePath.basename(parentRepo));
        }

        if (!standaloneMap.has(lower)) {
          const prov = providerSkills.get(lower);
          const frontmatterUserInvocationOnly = skill.frontmatterUserInvocationOnly === true;
          const invocationMode = resolveEffectiveSkillMode({
            names: [skill.name],
            settings: skillSettings,
            frontmatterUserInvocationOnly,
          });
          standaloneMap.set(lower, {
            name: skill.name,
            ...(skill.description === undefined ? {} : { description: skill.description }),
            path: realDir,
            enabled: invocationMode !== "off",
            source: "discovered",
            ...(prov ? { providers: prov.providers } : {}),
            ...(skill.hasScripts ? { hasScripts: true } : {}),
            ...(skill.hasReferences ? { hasReferences: true } : {}),
            invocationMode,
            descriptionCharCount: descriptionCharCountOf(
              skill.description,
              skill.descriptionCharCount,
            ),
            ...(frontmatterUserInvocationOnly ? { frontmatterUserInvocationOnly: true } : {}),
          });
        }
      }
    }

    for (const [lower, info] of providerSkills.entries()) {
      if (managedSkillNames.has(lower) || pluginSkillNames.has(lower) || standaloneMap.has(lower)) {
        continue;
      }
      const frontmatterUserInvocationOnly = info.userInvocationOnly === true;
      const invocationMode = resolveEffectiveSkillMode({
        names: [lower],
        settings: skillSettings,
        frontmatterUserInvocationOnly,
      });
      standaloneMap.set(lower, {
        name: lower,
        ...(info.description === undefined ? {} : { description: info.description }),
        path: "~/.agents/skills",
        enabled: invocationMode !== "off",
        source: "discovered",
        providers: info.providers,
        invocationMode,
        descriptionCharCount: descriptionCharCountOf(info.description),
        ...(frontmatterUserInvocationOnly ? { frontmatterUserInvocationOnly: true } : {}),
      });
    }

    // Drop any detected plugin directory that is already nested inside another detected or managed root.
    const allRootDirs = [...knownDirs, ...detectedRepoRoots.keys()];
    for (const repoDir of detectedRepoRoots.keys()) {
      if (allRootDirs.some((other) => isStrictSubdir(repoDir, other))) {
        detectedRepoRoots.delete(repoDir);
      }
    }

    const discoveredSources: PluginSourceSummary[] = [];
    for (const [repoDir, label] of detectedRepoRoots.entries()) {
      const id = makeStableId("detected", repoDir);
      const summary = buildSourceSummary(
        {
          id,
          name: label,
          kind: "local",
          urlOrPath: repoDir,
          localDir: repoDir,
        },
        registry,
        false,
        skillSettings,
      );
      if (summary.plugins.length > 0) {
        discoveredSources.push(summary);
      }
    }

    return {
      discoveredSources: discoveredSources.toSorted((a, b) => a.name.localeCompare(b.name)),
      discoveredSkills: [...standaloneMap.values()].toSorted((a, b) =>
        a.name.localeCompare(b.name),
      ),
    };
  };

  const computeReconciledRegistry = (
    registry: PluginsRegistry,
    disabledSkills: ReadonlyArray<string>,
    nowIso: string,
  ): { readonly registry: PluginsRegistry; readonly changed: boolean } => {
    const knownDirs = new Set(registry.sources.map((s) => NodePath.resolve(s.localDir)));
    const dismissedDirs = new Set(registry.dismissedSourcePaths.map((p) => NodePath.resolve(p)));
    const detectedRepoRoots = new Map<string, string>();

    const knownMarketplacesPath = NodePath.join(
      home,
      ".claude",
      "plugins",
      "known_marketplaces.json",
    );
    if (NodeFS.existsSync(knownMarketplacesPath)) {
      try {
        const parsed: unknown = JSON.parse(NodeFS.readFileSync(knownMarketplacesPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value !== "object" || value === null) continue;
            const installLocation = (value as Record<string, unknown>).installLocation;
            if (typeof installLocation === "string" && NodeFS.existsSync(installLocation)) {
              const resolved = NodePath.resolve(installLocation);
              if (!knownDirs.has(resolved) && !dismissedDirs.has(resolved)) {
                detectedRepoRoots.set(resolved, key);
              }
            }
          }
        }
      } catch {
        // Ignore malformed Claude plugin file.
      }
    }

    const scanRoots = [
      NodePath.join(home, ".agents", "skills"),
      NodePath.join(home, ".claude", "skills"),
      NodePath.join(home, ".gemini", "config", "skills"),
    ];
    for (const rootDir of scanRoots) {
      if (!NodeFS.existsSync(rootDir)) continue;
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const realDir = tryRealpath(NodePath.join(rootDir, entry.name));
        if (realDir === undefined || isInsideDir(realDir, pluginsRoot)) continue;
        const parentRepo = findMarketplaceOrPluginRoot(realDir);
        if (parentRepo) {
          const resolvedParent = NodePath.resolve(parentRepo);
          if (!knownDirs.has(resolvedParent) && !dismissedDirs.has(resolvedParent)) {
            detectedRepoRoots.set(resolvedParent, NodePath.basename(resolvedParent));
          }
        }
      }
    }

    // Drop any detected plugin directory nested inside another detected, managed, or dismissed root.
    const allRootDirs = [...knownDirs, ...dismissedDirs, ...detectedRepoRoots.keys()];
    for (const repoDir of detectedRepoRoots.keys()) {
      if (allRootDirs.some((other) => isStrictSubdir(repoDir, other))) {
        detectedRepoRoots.delete(repoDir);
      }
    }

    let changed = false;
    const nextSources = [...registry.sources];
    for (const [repoDir, label] of detectedRepoRoots.entries()) {
      const scanned = scanSourceRepo(repoDir);
      if (scanned.plugins.length === 0) continue;
      nextSources.push({
        id: makeStableId("local", repoDir),
        name: scanned.displayName ?? label,
        kind: "local",
        urlOrPath: repoDir,
        localDir: repoDir,
        lastSyncedAt: nowIso,
        origin: "discovered",
      });
      changed = true;
    }

    const globallyLinkedPaths = collectGloballyLinkedSkillPaths();
    const nextInstalled = [...registry.installedPlugins];
    for (const source of nextSources) {
      if (!NodeFS.existsSync(source.localDir)) continue;
      const scanned = scanSourceRepo(source.localDir);
      for (const plugin of scanned.plugins) {
        const alreadyRecorded = nextInstalled.some(
          (item) => item.sourceId === source.id && item.pluginName === plugin.name,
        );
        if (alreadyRecorded || plugin.skills.length === 0) continue;
        const hasGlobalLink = plugin.skills.some((skill) => {
          const realSkillPath = tryRealpath(skill.path) ?? NodePath.resolve(skill.path);
          return globallyLinkedPaths.has(realSkillPath);
        });
        if (!hasGlobalLink) continue;
        nextInstalled.push({
          sourceId: source.id,
          pluginName: plugin.name,
          enabled: plugin.skills.some((skill) => !isSkillDisabled(disabledSkills, skill.name)),
          linkedSkills: plugin.skills.map((skill) => skill.name),
          installedAt: nowIso,
          origin: "discovered",
        });
        changed = true;
      }
    }

    if (!changed) {
      return { registry, changed: false };
    }
    return {
      registry: {
        ...registry,
        version: 2,
        sources: nextSources,
        installedPlugins: nextInstalled,
      },
      changed: true,
    };
  };

  const overview = Effect.fn("PluginsService.overview")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new PluginsServiceError({ message: "Failed to read server settings.", cause }),
      ),
    );
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const initialRegistry = loadRegistry();
    const previewReconcile = computeReconciledRegistry(
      initialRegistry,
      settings.disabledSkills,
      nowIso,
    );
    const registry = previewReconcile.changed
      ? yield* mutex.withPermit(
          Effect.sync(() => {
            const latest = loadRegistry();
            const reconciled = computeReconciledRegistry(latest, settings.disabledSkills, nowIso);
            if (reconciled.changed) {
              saveRegistry(reconciled.registry);
            }
            return reconciled.registry;
          }),
        )
      : initialRegistry;
    const providers = yield* providerRegistry.getProviders;
    const providerSkillMap = new Map<
      string,
      {
        readonly description?: string;
        readonly providers: string[];
        userInvocationOnly?: boolean;
      }
    >();
    for (const provider of providers) {
      for (const skill of provider.skills) {
        const key = normalizeSkillKey(skill.name);
        const existing = providerSkillMap.get(key);
        if (existing) {
          if (!existing.providers.includes(provider.instanceId)) {
            existing.providers.push(provider.instanceId);
          }
          if (skill.userInvocationOnly === true) {
            existing.userInvocationOnly = true;
          }
        } else {
          providerSkillMap.set(key, {
            ...(skill.description === undefined ? {} : { description: skill.description }),
            providers: [provider.instanceId],
            ...(skill.userInvocationOnly === true ? { userInvocationOnly: true } : {}),
          });
        }
      }
    }

    const skillSettings: SkillModeSettingsSnapshot = {
      skillInvocationModes: settings.skillInvocationModes,
      disabledSkills: settings.disabledSkills,
    };

    const managedSources = registry.sources
      .map((source) => buildSourceSummary(source, registry, true, skillSettings))
      .toSorted((a, b) => a.name.localeCompare(b.name));

    const standaloneSkills: PluginSkillEntry[] = [];
    for (const managed of registry.managedSkills) {
      const dir = NodePath.join(managedSkillsDir, managed.name);
      const brief = readSkillFromDir(dir);
      if (!brief) continue;
      const invocationMode = resolveEffectiveSkillMode({
        names: [brief.name, managed.name],
        settings: skillSettings,
        ...(brief.frontmatterUserInvocationOnly === undefined
          ? {}
          : { frontmatterUserInvocationOnly: brief.frontmatterUserInvocationOnly }),
        managedEnabled: managed.enabled,
      });
      standaloneSkills.push({
        name: brief.name,
        ...(brief.description === undefined ? {} : { description: brief.description }),
        path: dir,
        enabled: invocationMode !== "off",
        source: "managed",
        ...(brief.hasScripts ? { hasScripts: true } : {}),
        ...(brief.hasReferences ? { hasReferences: true } : {}),
        invocationMode,
        descriptionCharCount: descriptionCharCountOf(brief.description, brief.descriptionCharCount),
        ...(brief.frontmatterUserInvocationOnly ? { frontmatterUserInvocationOnly: true } : {}),
      });
    }

    const { discoveredSkills } = discoverUnmanagedReposAndSkills(
      registry,
      skillSettings,
      providerSkillMap,
    );

    const budgetSkills = new Map<
      string,
      { readonly mode: SkillInvocationMode; readonly chars: number }
    >();
    const recordBudgetSkill = (name: string, mode: SkillInvocationMode, chars: number) => {
      const key = normalizeSkillKey(name);
      if (!key || budgetSkills.has(key)) return;
      budgetSkills.set(key, { mode, chars });
    };
    for (const skill of standaloneSkills) {
      recordBudgetSkill(
        skill.name,
        skill.invocationMode ?? (skill.enabled ? "auto" : "off"),
        descriptionCharCountOf(skill.description, skill.descriptionCharCount),
      );
    }
    for (const source of managedSources) {
      for (const plugin of source.plugins) {
        if (!plugin.installed) continue;
        for (const skill of plugin.skills) {
          recordBudgetSkill(
            skill.name,
            skill.invocationMode ?? (plugin.enabled ? "auto" : "off"),
            descriptionCharCountOf(skill.description, skill.descriptionCharCount),
          );
        }
      }
    }
    for (const skill of discoveredSkills) {
      recordBudgetSkill(
        skill.name,
        skill.invocationMode ?? (skill.enabled ? "auto" : "off"),
        descriptionCharCountOf(skill.description, skill.descriptionCharCount),
      );
    }

    let autoCharCount = 0;
    let autoSkillCount = 0;
    let slashOnlySkillCount = 0;
    let offSkillCount = 0;
    for (const entry of budgetSkills.values()) {
      if (entry.mode === "auto") {
        autoSkillCount += 1;
        autoCharCount += entry.chars;
      } else if (entry.mode === "slash_only") {
        slashOnlySkillCount += 1;
      } else {
        offSkillCount += 1;
      }
    }
    const contextBudget: PluginsContextBudget = {
      autoCharCount,
      autoSkillCount,
      slashOnlySkillCount,
      offSkillCount,
      warningThresholdChars: CONTEXT_BUDGET_WARNING_THRESHOLD_CHARS,
      budgetThresholdChars: CONTEXT_BUDGET_THRESHOLD_CHARS,
    };

    const agentTargets: PluginAgentTarget[] = agentSkillDirs().map((target) => ({
      agent: target.agent,
      path: target.dir.startsWith(home) ? `~${target.dir.slice(home.length)}` : target.dir,
      active: NodeFS.existsSync(target.dir),
    }));

    return {
      sources: managedSources,
      standaloneSkills: standaloneSkills.toSorted((a, b) => a.name.localeCompare(b.name)),
      discoveredSkills,
      agentTargets,
      contextBudget,
    } satisfies PluginsOverview;
  });

  const addSource = Effect.fn("PluginsService.addSource")(function* (input: PluginsAddSourceInput) {
    ensureDirs();
    const raw = input.urlOrPath.trim();

    if (isGitLikeSource(raw)) {
      const parsed = parseGitSourceUrl(raw);
      if ("error" in parsed) {
        return yield* new PluginsServiceError({ message: parsed.error });
      }
      const canonicalKey = canonicalGitUrlKey(parsed.cloneUrl);
      const initialRegistry = loadRegistry();
      const existingBeforeClone = initialRegistry.sources.find(
        (s) => s.kind === "git" && canonicalGitUrlKey(s.urlOrPath) === canonicalKey,
      );
      if (existingBeforeClone) {
        return buildSourceSummary(existingBeforeClone, initialRegistry, true);
      }

      const id = makeStableId("git", canonicalKey);
      const destDir = NodePath.join(sourcesDir, `${parsed.slug}-${id.slice(-6)}`);
      if (!isStrictSubdir(destDir, sourcesDir)) {
        return yield* new PluginsServiceError({ message: "Invalid plugin source destination." });
      }
      if (NodeFS.existsSync(destDir)) {
        NodeFS.rmSync(destDir, { recursive: true, force: true });
      }

      yield* Effect.tryPromise({
        try: () => runGit(["clone", "--depth", "1", "--", parsed.cloneUrl, destDir]),
        catch: (cause) => {
          safeRemoveDir(destDir, sourcesDir);
          return new PluginsServiceError({
            message: `Failed to clone "${parsed.displayName}". Check the URL and your Git access.`,
            cause,
          });
        },
      });

      const commitSha = yield* Effect.tryPromise({
        try: () => readGitHeadSha(destDir),
        catch: () => new PluginsServiceError({ message: "Failed to read commit SHA." }),
      }).pipe(Effect.orElseSucceed(() => undefined));

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      return yield* mutex.withPermit(
        Effect.sync(() => {
          const registry = loadRegistry();
          const existing = registry.sources.find(
            (s) => s.kind === "git" && canonicalGitUrlKey(s.urlOrPath) === canonicalKey,
          );
          if (existing) {
            return buildSourceSummary(existing, registry, true);
          }
          const scanned = scanSourceRepo(destDir);
          const newSource: StoredSource = {
            id,
            name: input.name ?? scanned.displayName ?? parsed.displayName,
            kind: "git",
            urlOrPath: parsed.cloneUrl,
            localDir: destDir,
            ...(commitSha === undefined ? {} : { commitSha }),
            lastSyncedAt: nowIso,
          };
          const nextRegistry: PluginsRegistry = {
            ...registry,
            sources: [...registry.sources, newSource],
          };
          saveRegistry(nextRegistry);
          return buildSourceSummary(newSource, nextRegistry, true);
        }),
      );
    }

    const resolvedDir = NodePath.resolve(expandTilde(raw, home));
    if (!NodeFS.existsSync(resolvedDir) || !NodeFS.statSync(resolvedDir).isDirectory()) {
      return yield* new PluginsServiceError({
        message: `Local folder does not exist: ${raw}`,
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* mutex.withPermit(
      Effect.sync(() => {
        const registry = loadRegistry();
        const existing = registry.sources.find((s) => NodePath.resolve(s.localDir) === resolvedDir);
        if (existing) {
          return buildSourceSummary(existing, registry, true);
        }

        const id = makeStableId("local", resolvedDir);
        const scanned = scanSourceRepo(resolvedDir);
        const newSource: StoredSource = {
          id,
          name: input.name ?? scanned.displayName ?? NodePath.basename(resolvedDir),
          kind: "local",
          urlOrPath: resolvedDir,
          localDir: resolvedDir,
          lastSyncedAt: nowIso,
          origin: "user",
        };
        const nextRegistry: PluginsRegistry = {
          ...registry,
          sources: [...registry.sources, newSource],
          dismissedSourcePaths: registry.dismissedSourcePaths.filter(
            (p) => NodePath.resolve(p) !== resolvedDir,
          ),
        };
        saveRegistry(nextRegistry);
        return buildSourceSummary(newSource, nextRegistry, true);
      }),
    );
  });

  const syncSource = Effect.fn("PluginsService.syncSource")(function* (
    input: PluginsSourceIdInput,
  ) {
    const initialRegistry = loadRegistry();
    const initialSource = initialRegistry.sources.find((s) => s.id === input.sourceId);
    if (!initialSource) {
      return yield* new PluginsServiceError({ message: "Plugin source not found." });
    }
    if (!NodeFS.existsSync(initialSource.localDir)) {
      return yield* new PluginsServiceError({ message: "Source directory is missing on disk." });
    }

    let commitSha = initialSource.commitSha;
    if (initialSource.kind === "git") {
      yield* Effect.tryPromise({
        try: () => runGit(["pull", "--ff-only"], initialSource.localDir),
        catch: (cause) =>
          new PluginsServiceError({
            message: `Failed to sync "${initialSource.name}" from Git.`,
            cause,
          }),
      });
      commitSha = yield* Effect.tryPromise({
        try: () => readGitHeadSha(initialSource.localDir),
        catch: () => new PluginsServiceError({ message: "Failed to read commit SHA." }),
      }).pipe(Effect.orElseSucceed(() => commitSha));
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const summary = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const source = registry.sources.find((s) => s.id === input.sourceId);
        if (!source) {
          return yield* new PluginsServiceError({ message: "Plugin source not found." });
        }
        if (!NodeFS.existsSync(source.localDir)) {
          return yield* new PluginsServiceError({
            message: "Source directory is missing on disk.",
          });
        }

        const scanned = scanSourceRepo(source.localDir);
        const currentSettings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) => new PluginsServiceError({ message: "Failed to read settings.", cause }),
          ),
        );
        const skillSettings: SkillModeSettingsSnapshot = {
          skillInvocationModes: currentSettings.skillInvocationModes,
          disabledSkills: currentSettings.disabledSkills,
        };
        const updatedInstalled: StoredInstalledPlugin[] = [];
        const removedSkillNames: string[] = [];
        for (const installed of registry.installedPlugins) {
          if (installed.sourceId !== source.id) {
            updatedInstalled.push(installed);
            continue;
          }
          const plugin = scanned.plugins.find((p) => p.name === installed.pluginName);
          if (!plugin) {
            for (const oldSkill of installed.linkedSkills) {
              unlinkSkillFromAgents(oldSkill, [pluginsRoot, source.localDir]);
              removedSkillNames.push(oldSkill);
            }
            continue;
          }
          const nextSkillNames = plugin.skills.map((s) => s.name);
          for (const oldSkill of installed.linkedSkills) {
            if (!nextSkillNames.includes(oldSkill)) {
              unlinkSkillFromAgents(oldSkill, [pluginsRoot, source.localDir]);
              removedSkillNames.push(oldSkill);
            }
          }
          if (installed.enabled) {
            for (const skill of plugin.skills) {
              const mode = resolveEffectiveSkillMode({
                names: [skill.name],
                settings: skillSettings,
                ...(skill.frontmatterUserInvocationOnly === undefined
                  ? {}
                  : { frontmatterUserInvocationOnly: skill.frontmatterUserInvocationOnly }),
              });
              applySkillSymlinksForMode(skill.name, skill.path, mode, [
                pluginsRoot,
                source.localDir,
              ]);
            }
          }
          updatedInstalled.push({
            ...installed,
            linkedSkills: nextSkillNames,
          });
        }

        if (removedSkillNames.length > 0) {
          yield* clearSkillSettings(removedSkillNames);
        }

        const updatedSource: StoredSource = {
          ...source,
          ...(commitSha === undefined ? {} : { commitSha }),
          lastSyncedAt: nowIso,
        };
        const nextRegistry: PluginsRegistry = {
          ...registry,
          sources: registry.sources.map((s) => (s.id === source.id ? updatedSource : s)),
          installedPlugins: updatedInstalled,
        };
        saveRegistry(nextRegistry);
        return buildSourceSummary(updatedSource, nextRegistry, true);
      }),
    );
    yield* triggerProviderRefresh;
    return summary;
  });

  const removeSource = Effect.fn("PluginsService.removeSource")(function* (
    input: PluginsSourceIdInput,
  ) {
    const result = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const source = registry.sources.find((s) => s.id === input.sourceId);
        if (!source) {
          return { removed: false } satisfies PluginsRemovedResult;
        }

        const removedSkillNames: string[] = [];
        for (const installed of registry.installedPlugins) {
          if (installed.sourceId !== source.id) continue;
          for (const skillName of installed.linkedSkills) {
            unlinkSkillFromAgents(skillName, [pluginsRoot, source.localDir]);
            removedSkillNames.push(skillName);
          }
        }

        if (source.kind === "git") {
          safeRemoveDir(source.localDir, sourcesDir);
        }

        const nextDismissed =
          source.kind === "local"
            ? [...new Set([...registry.dismissedSourcePaths, NodePath.resolve(source.localDir)])]
            : registry.dismissedSourcePaths;
        const nextRegistry: PluginsRegistry = {
          ...registry,
          sources: registry.sources.filter((s) => s.id !== source.id),
          installedPlugins: registry.installedPlugins.filter((p) => p.sourceId !== source.id),
          dismissedSourcePaths: nextDismissed,
        };
        saveRegistry(nextRegistry);
        if (removedSkillNames.length > 0) {
          yield* clearSkillSettings(removedSkillNames);
        }
        return { removed: true } satisfies PluginsRemovedResult;
      }),
    );
    if (result.removed) {
      yield* triggerProviderRefresh;
    }
    return result;
  });

  const installPlugin = Effect.fn("PluginsService.installPlugin")(function* (
    input: PluginsPluginActionInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const result = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const source = registry.sources.find((s) => s.id === input.sourceId);
        if (!source) {
          return yield* new PluginsServiceError({
            message: "Register this repository as a managed source before installing plugins.",
          });
        }
        const scanned = scanSourceRepo(source.localDir);
        const plugin = scanned.plugins.find((p) => p.name === input.pluginName);
        if (!plugin) {
          return yield* new PluginsServiceError({
            message: `Plugin "${input.pluginName}" not found in "${source.name}".`,
          });
        }

        const skillNames: string[] = [];
        for (const skill of plugin.skills) {
          linkSkillToAgents(skill.name, skill.path, [pluginsRoot, source.localDir]);
          skillNames.push(skill.name);
        }

        yield* setDisabledSkills(skillNames, false);

        const record: StoredInstalledPlugin = {
          sourceId: source.id,
          pluginName: plugin.name,
          enabled: true,
          linkedSkills: skillNames,
          installedAt: nowIso,
        };
        const nextInstalled = [
          ...registry.installedPlugins.filter(
            (p) => !(p.sourceId === source.id && p.pluginName === plugin.name),
          ),
          record,
        ];
        const nextRegistry: PluginsRegistry = {
          ...registry,
          installedPlugins: nextInstalled,
        };
        saveRegistry(nextRegistry);

        return {
          pluginId: `${source.id}:${plugin.name}`,
          name: plugin.name,
          ...(plugin.displayName === undefined ? {} : { displayName: plugin.displayName }),
          ...(plugin.description === undefined ? {} : { description: plugin.description }),
          ...(plugin.version === undefined ? {} : { version: plugin.version }),
          ...(plugin.category === undefined ? {} : { category: plugin.category }),
          sourcePath: plugin.sourcePath,
          skills: plugin.skills,
          hookCount: plugin.hookCount,
          mcpServerNames: plugin.mcpServerNames,
          installed: true,
          enabled: true,
        } satisfies PluginCatalogItem;
      }),
    );
    yield* triggerProviderRefresh;
    return result;
  });

  const uninstallPlugin = Effect.fn("PluginsService.uninstallPlugin")(function* (
    input: PluginsPluginActionInput,
  ) {
    const result = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const source = registry.sources.find((s) => s.id === input.sourceId);
        const installed = registry.installedPlugins.find(
          (p) => p.sourceId === input.sourceId && p.pluginName === input.pluginName,
        );
        const scannedPlugin =
          !installed && source && NodeFS.existsSync(source.localDir)
            ? scanSourceRepo(source.localDir).plugins.find((p) => p.name === input.pluginName)
            : undefined;
        const skillNamesToUnlink = installed
          ? installed.linkedSkills
          : (scannedPlugin?.skills.map((s) => s.name) ?? []);
        if (!installed && skillNamesToUnlink.length === 0) {
          return { removed: false } satisfies PluginsRemovedResult;
        }

        const allowedRoots = source ? [pluginsRoot, source.localDir] : [pluginsRoot];
        for (const skillName of skillNamesToUnlink) {
          unlinkSkillFromAgents(skillName, allowedRoots);
        }

        if (installed) {
          const nextRegistry: PluginsRegistry = {
            ...registry,
            installedPlugins: registry.installedPlugins.filter(
              (p) => !(p.sourceId === input.sourceId && p.pluginName === input.pluginName),
            ),
          };
          saveRegistry(nextRegistry);
        }
        if (skillNamesToUnlink.length > 0) {
          yield* clearSkillSettings(skillNamesToUnlink);
        }
        return { removed: true } satisfies PluginsRemovedResult;
      }),
    );
    if (result.removed) {
      yield* triggerProviderRefresh;
    }
    return result;
  });

  const togglePlugin = Effect.fn("PluginsService.togglePlugin")(function* (
    input: PluginsTogglePluginInput,
  ) {
    const result = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const source = registry.sources.find((s) => s.id === input.sourceId);
        if (!source) {
          return yield* new PluginsServiceError({ message: "Plugin source not found." });
        }
        const installed = registry.installedPlugins.find(
          (p) => p.sourceId === input.sourceId && p.pluginName === input.pluginName,
        );

        const scanned = scanSourceRepo(source.localDir);
        const plugin = scanned.plugins.find((p) => p.name === input.pluginName);
        if (!plugin) {
          return yield* new PluginsServiceError({ message: "Plugin no longer exists in source." });
        }

        const skillNames = plugin.skills.map((s) => s.name);
        if (input.enabled) {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) => new PluginsServiceError({ message: "Failed to read settings.", cause }),
            ),
          );
          const targetKeys = new Set(
            skillNames.map(normalizeSkillKey).filter((key) => key.length > 0),
          );
          const nextDisabled = settings.disabledSkills.filter(
            (existing) => !targetKeys.has(normalizeSkillKey(existing)),
          );
          const modePatch: Record<string, SkillInvocationMode | null> = {};
          const nextModes: Record<string, SkillInvocationMode> = {};
          for (const [existingKey, existingMode] of Object.entries(settings.skillInvocationModes)) {
            if (targetKeys.has(normalizeSkillKey(existingKey)) && existingMode === "off") {
              modePatch[existingKey] = null;
            } else {
              nextModes[existingKey] = existingMode;
            }
          }
          const disabledChanged = nextDisabled.length !== settings.disabledSkills.length;
          const modesChanged = Object.keys(modePatch).length > 0;
          if (disabledChanged || modesChanged) {
            yield* serverSettings
              .updateSettings({
                ...(disabledChanged ? { disabledSkills: nextDisabled.toSorted() } : {}),
                ...(modesChanged ? { skillInvocationModes: modePatch } : {}),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new PluginsServiceError({
                      message: "Failed to update skill settings.",
                      cause,
                    }),
                ),
              );
          }
          const nextSkillSettings: SkillModeSettingsSnapshot = {
            skillInvocationModes: nextModes,
            disabledSkills: nextDisabled,
          };
          for (const skill of plugin.skills) {
            const mode = resolveEffectiveSkillMode({
              names: [skill.name],
              settings: nextSkillSettings,
              ...(skill.frontmatterUserInvocationOnly === undefined
                ? {}
                : { frontmatterUserInvocationOnly: skill.frontmatterUserInvocationOnly }),
            });
            applySkillSymlinksForMode(skill.name, skill.path, mode, [pluginsRoot, source.localDir]);
          }
        } else {
          for (const skillName of skillNames) {
            unlinkSkillFromAgents(skillName, [pluginsRoot, source.localDir]);
          }
          yield* updateSkillModesInSettings(
            skillNames.map((name) => ({
              canonicalName: name,
              aliases: [name],
              mode: "off" as const,
            })),
          );
        }

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const nextInstalled: ReadonlyArray<StoredInstalledPlugin> = installed
          ? registry.installedPlugins.map((p) =>
              p.sourceId === source.id && p.pluginName === plugin.name
                ? { ...p, enabled: input.enabled, linkedSkills: skillNames }
                : p,
            )
          : [
              ...registry.installedPlugins,
              {
                sourceId: source.id,
                pluginName: plugin.name,
                enabled: input.enabled,
                linkedSkills: skillNames,
                installedAt: nowIso,
              },
            ];
        const nextRegistry: PluginsRegistry = {
          ...registry,
          installedPlugins: nextInstalled,
        };
        saveRegistry(nextRegistry);

        return {
          pluginId: `${source.id}:${plugin.name}`,
          name: plugin.name,
          ...(plugin.displayName === undefined ? {} : { displayName: plugin.displayName }),
          ...(plugin.description === undefined ? {} : { description: plugin.description }),
          ...(plugin.version === undefined ? {} : { version: plugin.version }),
          ...(plugin.category === undefined ? {} : { category: plugin.category }),
          sourcePath: plugin.sourcePath,
          skills: plugin.skills,
          hookCount: plugin.hookCount,
          mcpServerNames: plugin.mcpServerNames,
          installed: true,
          enabled: input.enabled,
        } satisfies PluginCatalogItem;
      }),
    );
    yield* triggerProviderRefresh;
    return result;
  });

  const addSkill = Effect.fn("PluginsService.addSkill")(function* (input: PluginsAddSkillInput) {
    ensureDirs();

    if (input.mode === "create") {
      const rawName = input.name?.trim();
      if (!rawName) {
        return yield* new PluginsServiceError({ message: "Skill name is required." });
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const entry = yield* mutex.withPermit(
        Effect.gen(function* () {
          const registry = loadRegistry();
          const slug = sanitizeSlug(rawName);
          const destDir = NodePath.join(managedSkillsDir, slug);
          const skillFile = NodePath.join(destDir, "SKILL.md");
          if (
            !isStrictSubdir(destDir, managedSkillsDir) ||
            !isStrictSubdir(skillFile, managedSkillsDir)
          ) {
            return yield* new PluginsServiceError({ message: "Invalid skill destination path." });
          }
          NodeFS.mkdirSync(destDir, { recursive: true });
          const description = input.description?.trim() ?? "";
          const body =
            input.content?.trim() ?? `# ${slug}\n\nDescribe when and how to use this skill.`;
          const markdown = formatSkillMarkdown(slug, description, body);
          NodeFS.writeFileSync(skillFile, markdown, "utf8");
          linkSkillToAgents(slug, destDir);
          const brief = readSkillFromDir(destDir);
          yield* setDisabledSkills([slug, ...(brief ? [brief.name] : [])], false);

          const nextManaged: StoredManagedSkill[] = [
            ...registry.managedSkills.filter((s) => s.name !== slug),
            { name: slug, enabled: true, createdAt: nowIso },
          ];
          saveRegistry({ ...registry, managedSkills: nextManaged });
          return {
            name: brief?.name ?? slug,
            ...(brief?.description === undefined ? {} : { description: brief.description }),
            path: destDir,
            enabled: true,
            source: "managed",
          } satisfies PluginSkillEntry;
        }),
      );
      yield* triggerProviderRefresh;
      return entry;
    }

    if (input.mode === "local") {
      const rawPath = input.localPath?.trim();
      if (!rawPath) {
        return yield* new PluginsServiceError({ message: "Local folder path is required." });
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const entry = yield* mutex.withPermit(
        Effect.gen(function* () {
          const registry = loadRegistry();
          const resolved = NodePath.resolve(expandTilde(rawPath, home));
          const skillDir = NodeFS.existsSync(NodePath.join(resolved, "SKILL.md"))
            ? resolved
            : NodePath.basename(resolved) === "SKILL.md"
              ? NodePath.dirname(resolved)
              : null;
          if (!skillDir || !NodeFS.existsSync(NodePath.join(skillDir, "SKILL.md"))) {
            return yield* new PluginsServiceError({
              message: "No SKILL.md file found at that path.",
            });
          }
          const brief = readSkillFromDir(skillDir);
          const slug = sanitizeSlug(input.name ?? brief?.name ?? NodePath.basename(skillDir));
          const destDir = NodePath.join(managedSkillsDir, slug);
          if (!isStrictSubdir(destDir, managedSkillsDir)) {
            return yield* new PluginsServiceError({ message: "Invalid skill destination path." });
          }
          const resolvedDest = NodePath.resolve(destDir);
          const resolvedSkillDir = NodePath.resolve(skillDir);
          if (resolvedDest !== resolvedSkillDir && isInsideDir(resolvedDest, resolvedSkillDir)) {
            return yield* new PluginsServiceError({
              message: "Cannot import a skill into a subdirectory of itself.",
            });
          }
          if (resolvedDest !== resolvedSkillDir) {
            const realSkillDir = NodeFS.realpathSync(resolvedSkillDir);
            NodeFS.rmSync(destDir, { recursive: true, force: true });
            NodeFS.cpSync(skillDir, destDir, {
              recursive: true,
              filter: (src) => {
                try {
                  const stat = NodeFS.lstatSync(src);
                  if (stat.isSymbolicLink()) {
                    const realTarget = NodeFS.realpathSync(src);
                    return isInsideDir(realTarget, realSkillDir);
                  }
                  return true;
                } catch {
                  return false;
                }
              },
            });
          }
          linkSkillToAgents(slug, destDir);
          const installedBrief = readSkillFromDir(destDir);
          yield* setDisabledSkills([slug, ...(installedBrief ? [installedBrief.name] : [])], false);

          const nextManaged: StoredManagedSkill[] = [
            ...registry.managedSkills.filter((s) => s.name !== slug),
            { name: slug, enabled: true, createdAt: nowIso },
          ];
          saveRegistry({ ...registry, managedSkills: nextManaged });
          return {
            name: installedBrief?.name ?? slug,
            ...(installedBrief?.description === undefined
              ? {}
              : { description: installedBrief.description }),
            path: destDir,
            enabled: true,
            source: "managed",
            ...(installedBrief?.hasScripts ? { hasScripts: true } : {}),
            ...(installedBrief?.hasReferences ? { hasReferences: true } : {}),
          } satisfies PluginSkillEntry;
        }),
      );
      yield* triggerProviderRefresh;
      return entry;
    }

    const rawUrl = input.githubUrl?.trim();
    if (!rawUrl) {
      return yield* new PluginsServiceError({ message: "GitHub URL is required." });
    }
    const fetchUrl = normalizeGitHubRawSkillUrl(rawUrl);
    const markdown = yield* Effect.tryPromise({
      try: () => fetchSkillMarkdown(fetchUrl),
      catch: (cause) =>
        new PluginsServiceError({
          message:
            cause instanceof Error && cause.message.length > 0
              ? `Failed to download SKILL.md: ${cause.message}`
              : "Failed to download SKILL.md from that URL.",
          cause,
        }),
    });
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const entry = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const meta = parseSkillFrontmatter(markdown);
        const slug = sanitizeSlug(input.name ?? meta.name ?? "imported-skill");
        const destDir = NodePath.join(managedSkillsDir, slug);
        const skillFile = NodePath.join(destDir, "SKILL.md");
        if (
          !isStrictSubdir(destDir, managedSkillsDir) ||
          !isStrictSubdir(skillFile, managedSkillsDir)
        ) {
          return yield* new PluginsServiceError({ message: "Invalid skill destination path." });
        }
        NodeFS.mkdirSync(destDir, { recursive: true });
        NodeFS.writeFileSync(skillFile, markdown, "utf8");
        linkSkillToAgents(slug, destDir);
        const installedBrief = readSkillFromDir(destDir);
        yield* setDisabledSkills([slug, ...(installedBrief ? [installedBrief.name] : [])], false);

        const nextManaged: StoredManagedSkill[] = [
          ...registry.managedSkills.filter((s) => s.name !== slug),
          { name: slug, enabled: true, createdAt: nowIso },
        ];
        saveRegistry({ ...registry, managedSkills: nextManaged });
        return {
          name: installedBrief?.name ?? slug,
          ...(installedBrief?.description === undefined
            ? {}
            : { description: installedBrief.description }),
          path: destDir,
          enabled: true,
          source: "managed",
        } satisfies PluginSkillEntry;
      }),
    );
    yield* triggerProviderRefresh;
    return entry;
  });

  const updateSkill = Effect.fn("PluginsService.updateSkill")(function* (
    input: PluginsUpdateSkillInput,
  ) {
    const entry = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const managed = findManagedSkill(registry, input.name);
        if (!managed) {
          return yield* new PluginsServiceError({
            message: "Only Harpia-managed standalone skills can be edited directly.",
          });
        }
        const destDir = NodePath.join(managedSkillsDir, managed.name);
        const skillFile = NodePath.join(destDir, "SKILL.md");
        if (
          !isStrictSubdir(destDir, managedSkillsDir) ||
          !isStrictSubdir(skillFile, managedSkillsDir)
        ) {
          return yield* new PluginsServiceError({ message: "Invalid skill destination path." });
        }
        NodeFS.mkdirSync(destDir, { recursive: true });
        NodeFS.writeFileSync(skillFile, input.content, "utf8");
        const brief = readSkillFromDir(destDir);
        return {
          name: brief?.name ?? managed.name,
          ...(brief?.description === undefined ? {} : { description: brief.description }),
          path: destDir,
          enabled: managed.enabled,
          source: "managed",
          ...(brief?.hasScripts ? { hasScripts: true } : {}),
          ...(brief?.hasReferences ? { hasReferences: true } : {}),
        } satisfies PluginSkillEntry;
      }),
    );
    yield* triggerProviderRefresh;
    return entry;
  });

  const removeSkill = Effect.fn("PluginsService.removeSkill")(function* (
    input: PluginsRemoveSkillInput,
  ) {
    const result = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const managed = findManagedSkill(registry, input.name);
        if (!managed) {
          return { removed: false } satisfies PluginsRemovedResult;
        }
        const destDir = NodePath.join(managedSkillsDir, managed.name);
        const brief = readSkillFromDir(destDir);
        unlinkSkillFromAgents(managed.name, [pluginsRoot]);
        if (isStrictSubdir(destDir, managedSkillsDir)) {
          NodeFS.rmSync(destDir, { recursive: true, force: true });
        }
        saveRegistry({
          ...registry,
          managedSkills: registry.managedSkills.filter((s) => s.name !== managed.name),
        });
        yield* clearSkillSettings([managed.name, ...(brief ? [brief.name] : []), input.name]);
        return { removed: true } satisfies PluginsRemovedResult;
      }),
    );
    if (result.removed) {
      yield* triggerProviderRefresh;
    }
    return result;
  });

  interface ResolvedSkillTarget {
    readonly canonicalName: string;
    readonly linkName: string;
    readonly aliases: ReadonlyArray<string>;
    readonly skillSourceDir?: string;
    readonly allowedRoots?: ReadonlyArray<string>;
    readonly managedSlug?: string;
    readonly frontmatterUserInvocationOnly: boolean;
  }

  const resolveSkillTargetByName = (
    registry: PluginsRegistry,
    skillName: string,
  ): ResolvedSkillTarget => {
    const managed = findManagedSkill(registry, skillName);
    if (managed) {
      const destDir = NodePath.join(managedSkillsDir, managed.name);
      const brief = readSkillFromDir(destDir);
      const canonicalName = brief?.name ?? managed.name;
      return {
        canonicalName,
        linkName: managed.name,
        aliases: [managed.name, ...(brief ? [brief.name] : []), skillName],
        skillSourceDir: destDir,
        allowedRoots: [pluginsRoot],
        managedSlug: managed.name,
        frontmatterUserInvocationOnly: brief?.frontmatterUserInvocationOnly === true,
      };
    }

    const targetKey = normalizeSkillKey(skillName);
    for (const installed of registry.installedPlugins) {
      const source = registry.sources.find((s) => s.id === installed.sourceId);
      if (!source) continue;
      if (NodeFS.existsSync(source.localDir)) {
        const scanned = scanSourceRepo(source.localDir);
        const plugin = scanned.plugins.find((p) => p.name === installed.pluginName);
        const skill = plugin?.skills.find((s) => normalizeSkillKey(s.name) === targetKey);
        if (skill) {
          return {
            canonicalName: skill.name,
            linkName: skill.name,
            aliases: [skill.name, skillName],
            skillSourceDir: skill.path,
            allowedRoots: [pluginsRoot, source.localDir],
            frontmatterUserInvocationOnly: skill.frontmatterUserInvocationOnly === true,
          };
        }
      }
      const matchedLinked = installed.linkedSkills.find(
        (linked) => normalizeSkillKey(linked) === targetKey,
      );
      if (matchedLinked) {
        return {
          canonicalName: matchedLinked,
          linkName: matchedLinked,
          aliases: [matchedLinked, skillName],
          allowedRoots: [pluginsRoot, source.localDir],
          frontmatterUserInvocationOnly: false,
        };
      }
    }

    // Check unmanaged / discovered skill directories for frontmatter defaults.
    const scanRoots = [
      NodePath.join(home, ".agents", "skills"),
      NodePath.join(home, ".claude", "skills"),
      NodePath.join(home, ".gemini", "config", "skills"),
    ];
    for (const rootDir of scanRoots) {
      if (!NodeFS.existsSync(rootDir)) continue;
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = NodePath.join(rootDir, entry.name);
        const realDir = tryRealpath(full);
        if (realDir === undefined) continue;
        const brief = readSkillFromDir(realDir);
        if (brief && normalizeSkillKey(brief.name) === targetKey) {
          return {
            canonicalName: brief.name,
            linkName: brief.name,
            aliases: [brief.name, skillName],
            frontmatterUserInvocationOnly: brief.frontmatterUserInvocationOnly === true,
          };
        }
      }
    }

    return {
      canonicalName: skillName.trim(),
      linkName: skillName.trim(),
      aliases: [skillName],
      frontmatterUserInvocationOnly: false,
    };
  };

  const resolveModeAfterUpdate = (
    requested: SkillInvocationModeUpdate,
    frontmatterUserInvocationOnly: boolean,
  ): SkillInvocationMode => {
    if (requested === "default") {
      return frontmatterUserInvocationOnly ? "slash_only" : "auto";
    }
    return requested;
  };

  const setSkillMode = Effect.fn("PluginsService.setSkillMode")(function* (
    input: PluginsSetSkillModeInput,
  ) {
    const applied = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const target = resolveSkillTargetByName(registry, input.skillName);
        const resolvedMode = resolveModeAfterUpdate(
          input.mode,
          target.frontmatterUserInvocationOnly,
        );

        yield* updateSkillModesInSettings([
          {
            canonicalName: target.canonicalName,
            aliases: target.aliases,
            mode: input.mode,
          },
        ]);

        if (target.allowedRoots !== undefined) {
          applySkillSymlinksForMode(
            target.linkName,
            target.skillSourceDir,
            resolvedMode,
            target.allowedRoots,
          );
        }

        if (target.managedSlug !== undefined) {
          const nextEnabled = resolvedMode !== "off";
          saveRegistry({
            ...registry,
            managedSkills: registry.managedSkills.map((s) =>
              s.name === target.managedSlug ? { ...s, enabled: nextEnabled } : s,
            ),
          });
        }

        return {
          skillName: target.canonicalName,
          mode: resolvedMode,
        };
      }),
    );
    yield* triggerProviderRefresh;
    const nextOverview = yield* overview();
    return {
      skillName: applied.skillName,
      mode: applied.mode,
      overview: nextOverview,
    } satisfies PluginsSetSkillModeResult;
  });

  const setPluginSkillsMode = Effect.fn("PluginsService.setPluginSkillsMode")(function* (
    input: PluginsSetPluginSkillsModeInput,
  ) {
    const updatedCount = yield* mutex.withPermit(
      Effect.gen(function* () {
        const registry = loadRegistry();
        const parsedKey = input.pluginKey?.trim();
        const colonIdx = parsedKey ? parsedKey.indexOf(":") : -1;
        const parsedSourceId = colonIdx > 0 && parsedKey ? parsedKey.slice(0, colonIdx) : undefined;
        const parsedPluginName =
          colonIdx > 0 && parsedKey ? parsedKey.slice(colonIdx + 1) : undefined;

        const sourceId = input.sourceId ?? parsedSourceId;
        const pluginName = input.pluginName ?? parsedPluginName;

        const targetsByKey = new Map<string, ResolvedSkillTarget>();
        const addTarget = (target: ResolvedSkillTarget) => {
          const key = normalizeSkillKey(target.canonicalName);
          if (!key || targetsByKey.has(key)) return;
          targetsByKey.set(key, target);
        };

        if (sourceId !== undefined) {
          const source = registry.sources.find((s) => s.id === sourceId);
          if (source && NodeFS.existsSync(source.localDir)) {
            const scanned = scanSourceRepo(source.localDir);
            const installedNames = new Set(
              registry.installedPlugins
                .filter((item) => item.sourceId === source.id)
                .map((item) => item.pluginName),
            );
            const matchedPlugins = scanned.plugins.filter((plugin) => {
              if (!installedNames.has(plugin.name)) return false;
              return pluginName === undefined || plugin.name === pluginName;
            });
            for (const plugin of matchedPlugins) {
              for (const skill of plugin.skills) {
                addTarget({
                  canonicalName: skill.name,
                  linkName: skill.name,
                  aliases: [skill.name],
                  skillSourceDir: skill.path,
                  allowedRoots: [pluginsRoot, source.localDir],
                  frontmatterUserInvocationOnly: skill.frontmatterUserInvocationOnly === true,
                });
              }
            }
          }
        }

        if (input.skillNames !== undefined) {
          for (const skillName of input.skillNames) {
            const key = normalizeSkillKey(skillName);
            if (!key || targetsByKey.has(key)) continue;
            addTarget(resolveSkillTargetByName(registry, skillName));
          }
        }

        const targets = [...targetsByKey.values()];
        if (targets.length === 0) {
          return 0;
        }

        yield* updateSkillModesInSettings(
          targets.map((target) => ({
            canonicalName: target.canonicalName,
            aliases: target.aliases,
            mode: input.mode,
          })),
        );

        const resolvedModeByManagedSlug = new Map<string, SkillInvocationMode>();
        const resolvedModeBySkillKey = new Map<string, SkillInvocationMode>();
        for (const target of targets) {
          const resolvedMode = resolveModeAfterUpdate(
            input.mode,
            target.frontmatterUserInvocationOnly,
          );
          resolvedModeBySkillKey.set(normalizeSkillKey(target.canonicalName), resolvedMode);
          if (target.allowedRoots !== undefined) {
            applySkillSymlinksForMode(
              target.linkName,
              target.skillSourceDir,
              resolvedMode,
              target.allowedRoots,
            );
          }
          if (target.managedSlug !== undefined) {
            resolvedModeByManagedSlug.set(target.managedSlug, resolvedMode);
          }
        }

        let registryChanged = false;
        const nextManaged =
          resolvedModeByManagedSlug.size === 0
            ? registry.managedSkills
            : registry.managedSkills.map((s) => {
                const mode = resolvedModeByManagedSlug.get(s.name);
                if (mode === undefined) return s;
                const nextEnabled = mode !== "off";
                if (s.enabled === nextEnabled) return s;
                registryChanged = true;
                return { ...s, enabled: nextEnabled };
              });

        const nextInstalled =
          sourceId === undefined
            ? registry.installedPlugins
            : registry.installedPlugins.map((installed) => {
                if (installed.sourceId !== sourceId) return installed;
                if (pluginName !== undefined && installed.pluginName !== pluginName) {
                  return installed;
                }
                const anyNotOff = installed.linkedSkills.some((linked) => {
                  const mode = resolvedModeBySkillKey.get(normalizeSkillKey(linked));
                  return mode !== undefined ? mode !== "off" : installed.enabled;
                });
                if (installed.enabled === anyNotOff) return installed;
                registryChanged = true;
                return { ...installed, enabled: anyNotOff };
              });

        if (registryChanged) {
          saveRegistry({
            ...registry,
            managedSkills: nextManaged,
            installedPlugins: nextInstalled,
          });
        }

        return targets.length;
      }),
    );

    if (updatedCount > 0) {
      yield* triggerProviderRefresh;
    }
    const nextOverview = yield* overview();
    return {
      updatedCount,
      overview: nextOverview,
    } satisfies PluginsSetPluginSkillsModeResult;
  });

  const toggleSkill = Effect.fn("PluginsService.toggleSkill")(function* (
    input: PluginsToggleSkillInput,
  ) {
    yield* setSkillMode({
      skillName: input.name,
      mode: input.enabled ? "auto" : "off",
    });
    return { name: input.name, enabled: input.enabled } satisfies PluginsToggleSkillResult;
  });

  const collectRealAllowedSkillRoots = (
    registry: PluginsRegistry,
    skillRoots: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    const detectedMarketplaceRoots: string[] = [];
    const knownMarketplacesPath = NodePath.join(
      home,
      ".claude",
      "plugins",
      "known_marketplaces.json",
    );
    if (NodeFS.existsSync(knownMarketplacesPath)) {
      try {
        const parsed: unknown = JSON.parse(NodeFS.readFileSync(knownMarketplacesPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          for (const value of Object.values(parsed as Record<string, unknown>)) {
            if (typeof value !== "object" || value === null) continue;
            const installLocation = (value as Record<string, unknown>).installLocation;
            if (typeof installLocation === "string" && NodeFS.existsSync(installLocation)) {
              detectedMarketplaceRoots.push(installLocation);
            }
          }
        }
      } catch {
        // Ignore malformed Claude plugin file.
      }
    }
    const allowedRoots = [
      pluginsRoot,
      ...registry.sources.map((s) => s.localDir),
      ...detectedMarketplaceRoots,
      ...skillRoots,
    ];
    const realAllowedRoots: string[] = [];
    for (const root of allowedRoots) {
      if (!NodeFS.existsSync(root)) continue;
      const realRoot = tryRealpath(root);
      if (realRoot !== undefined) {
        realAllowedRoots.push(realRoot);
      }
    }
    for (const root of skillRoots) {
      if (!NodeFS.existsSync(root)) continue;
      try {
        for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const realEntry = tryRealpath(NodePath.join(root, entry.name));
          if (realEntry === undefined) continue;
          realAllowedRoots.push(realEntry);
          const parentRepo = findMarketplaceOrPluginRoot(realEntry);
          if (parentRepo) {
            const realRepo = tryRealpath(parentRepo);
            if (realRepo !== undefined) realAllowedRoots.push(realRepo);
          }
        }
      } catch {
        // Ignore unreadable skill root.
      }
    }
    return realAllowedRoots;
  };

  const readSkill = Effect.fn("PluginsService.readSkill")(function* (input: PluginsReadSkillInput) {
    const registry = loadRegistry();
    const skillRoots = [
      NodePath.join(home, ".agents", "skills"),
      NodePath.join(home, ".claude", "skills"),
      NodePath.join(home, ".gemini", "config", "skills"),
    ];
    const realAllowedRoots = collectRealAllowedSkillRoots(registry, skillRoots);

    let candidateDir: string | undefined;
    let candidateAllowedRoot: string | undefined;
    if (input.path) {
      const resolved = NodePath.resolve(expandTilde(input.path, home));
      if (NodeFS.existsSync(resolved)) {
        const real = tryRealpath(resolved);
        if (real !== undefined) {
          const dir =
            NodePath.basename(real) === "SKILL.md" && tryIsFile(real)
              ? NodePath.dirname(real)
              : real;
          const matchedRoot = realAllowedRoots.find((root) => isInsideDir(dir, root));
          if (matchedRoot !== undefined) {
            candidateDir = dir;
            candidateAllowedRoot = matchedRoot;
          }
        }
      }
    }

    if (!candidateDir) {
      const managed = findManagedSkill(registry, input.name);
      const managedSlug = managed?.name ?? sanitizeSlug(input.name);
      const managedCandidate = NodePath.join(managedSkillsDir, managedSlug);
      if (
        isStrictSubdir(managedCandidate, managedSkillsDir) &&
        NodeFS.existsSync(NodePath.join(managedCandidate, "SKILL.md"))
      ) {
        const realManaged = tryRealpath(managedCandidate);
        const matchedRoot =
          realManaged === undefined
            ? undefined
            : realAllowedRoots.find((root) => isInsideDir(realManaged, root));
        if (realManaged !== undefined && matchedRoot !== undefined) {
          candidateDir = realManaged;
          candidateAllowedRoot = matchedRoot;
        }
      } else if (isSafePathSegment(input.name)) {
        for (const root of skillRoots) {
          if (!NodeFS.existsSync(root)) continue;
          const check = NodePath.join(root, input.name);
          if (NodePath.dirname(NodePath.resolve(check)) !== NodePath.resolve(root)) continue;
          if (!NodeFS.existsSync(NodePath.join(check, "SKILL.md"))) continue;
          const realCheck = tryRealpath(check);
          if (realCheck !== undefined) {
            candidateDir = realCheck;
            candidateAllowedRoot = realCheck;
            break;
          }
        }
      }
    }

    if (
      !candidateDir ||
      !candidateAllowedRoot ||
      !NodeFS.existsSync(NodePath.join(candidateDir, "SKILL.md"))
    ) {
      return yield* new PluginsServiceError({
        message: `Could not locate SKILL.md for "${input.name}".`,
      });
    }

    const realSkillFile = tryRealpath(NodePath.join(candidateDir, "SKILL.md"));
    if (realSkillFile === undefined) {
      return yield* new PluginsServiceError({
        message: `Could not locate SKILL.md for "${input.name}".`,
      });
    }
    if (!isInsideDir(realSkillFile, candidateAllowedRoot)) {
      return yield* new PluginsServiceError({
        message: `Skill file path is outside allowed skill roots.`,
      });
    }

    const content = NodeFS.readFileSync(realSkillFile, "utf8");
    const realManagedSkillsDir = tryRealpath(managedSkillsDir) ?? managedSkillsDir;
    const editable = isStrictSubdir(realSkillFile, realManagedSkillsDir);
    return {
      name: input.name,
      path: realSkillFile,
      content,
      editable,
    } satisfies PluginsReadSkillResult;
  });

  return PluginsService.of({
    overview: overview(),
    addSource,
    syncSource,
    removeSource,
    installPlugin,
    uninstallPlugin,
    togglePlugin,
    addSkill,
    updateSkill,
    removeSkill,
    toggleSkill,
    setSkillMode,
    setPluginSkillsMode,
    readSkill,
  });
});

export const layer = Layer.effect(PluginsService, make);
