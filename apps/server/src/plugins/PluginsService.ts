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
  type PluginsOverview,
  type PluginsPluginActionInput,
  type PluginsReadSkillInput,
  type PluginsReadSkillResult,
  type PluginsRemovedResult,
  type PluginsRemoveSkillInput,
  PluginsServiceError,
  type PluginsSourceIdInput,
  type PluginsTogglePluginInput,
  type PluginsToggleSkillInput,
  type PluginsToggleSkillResult,
  type PluginsUpdateSkillInput,
  type PluginSkillEntry,
  type PluginSourceKind,
  type PluginSourceSummary,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import { isSkillDisabled } from "@harpia/shared/agentTools";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isGitLikeSource,
  parseGitSourceUrl,
  parseSkillFrontmatter,
  readSkillFromDir,
  sanitizeSlug,
  scanSourceRepo,
} from "./pluginsParser.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const GIT_TIMEOUT_MS = 60_000;

interface StoredSource {
  readonly id: string;
  readonly name: string;
  readonly kind: PluginSourceKind;
  readonly urlOrPath: string;
  readonly localDir: string;
  readonly commitSha?: string;
  readonly lastSyncedAt?: string;
}

interface StoredInstalledPlugin {
  readonly sourceId: string;
  readonly pluginName: string;
  readonly enabled: boolean;
  readonly linkedSkills: ReadonlyArray<string>;
  readonly installedAt: string;
}

interface StoredManagedSkill {
  readonly name: string;
  readonly enabled: boolean;
  readonly createdAt: string;
}

interface PluginsRegistry {
  readonly version: 1;
  readonly sources: ReadonlyArray<StoredSource>;
  readonly installedPlugins: ReadonlyArray<StoredInstalledPlugin>;
  readonly managedSkills: ReadonlyArray<StoredManagedSkill>;
}

const EMPTY_REGISTRY: PluginsRegistry = {
  version: 1,
  sources: [],
  installedPlugins: [],
  managedSkills: [],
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
  // oxlint-disable-next-line effecttsgo/global-fetch -- standalone download helper for importing a single SKILL.md from GitHub
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

function safeRemoveDir(dir: string): void {
  try {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

async function runGit(args: ReadonlyArray<string>, cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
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
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      NodeFS.existsSync(NodePath.join(current, ".claude-plugin", "marketplace.json")) ||
      NodeFS.existsSync(NodePath.join(current, ".claude-plugin", "plugin.json")) ||
      NodeFS.existsSync(NodePath.join(current, "plugin.json"))
    ) {
      return current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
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

  const pluginsRoot = NodePath.join(config.stateDir, "plugins");
  const sourcesDir = NodePath.join(pluginsRoot, "sources");
  const managedSkillsDir = NodePath.join(pluginsRoot, "skills");
  const registryPath = NodePath.join(pluginsRoot, "registry.json");

  const agentSkillDirs = (): ReadonlyArray<{ readonly agent: string; readonly dir: string }> => [
    { agent: "Agents (Universal)", dir: NodePath.join(home, ".agents", "skills") },
    { agent: "Claude Code", dir: NodePath.join(home, ".claude", "skills") },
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
        version: 1,
        sources: Array.isArray(rec.sources) ? rec.sources : [],
        installedPlugins: Array.isArray(rec.installedPlugins) ? rec.installedPlugins : [],
        managedSkills: Array.isArray(rec.managedSkills) ? rec.managedSkills : [],
      };
    } catch {
      return EMPTY_REGISTRY;
    }
  };

  const saveRegistry = (registry: PluginsRegistry) => {
    ensureDirs();
    const tmp = `${registryPath}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf8");
    NodeFS.renameSync(tmp, registryPath);
  };

  const linkSkillToAgents = (skillName: string, skillSourceDir: string) => {
    const resolvedSource = NodePath.resolve(skillSourceDir);
    const linkType = platform === "win32" ? "junction" : "dir";
    for (const target of agentSkillDirs()) {
      try {
        NodeFS.mkdirSync(target.dir, { recursive: true });
        const linkPath = NodePath.join(target.dir, skillName);
        if (NodeFS.existsSync(linkPath)) {
          try {
            const stat = NodeFS.lstatSync(linkPath);
            if (stat.isSymbolicLink()) {
              const existingTarget = NodePath.resolve(
                NodePath.dirname(linkPath),
                NodeFS.readlinkSync(linkPath),
              );
              if (existingTarget === resolvedSource) continue;
              if (isInsideDir(existingTarget, pluginsRoot)) {
                NodeFS.unlinkSync(linkPath);
              } else {
                continue;
              }
            } else {
              continue;
            }
          } catch {
            continue;
          }
        }
        NodeFS.symlinkSync(resolvedSource, linkPath, linkType);
      } catch {
        // Best-effort per agent directory.
      }
    }
  };

  const unlinkSkillFromAgents = (skillName: string, allowedRoots: ReadonlyArray<string>) => {
    for (const target of agentSkillDirs()) {
      const linkPath = NodePath.join(target.dir, skillName);
      try {
        const stat = NodeFS.lstatSync(linkPath);
        if (!stat.isSymbolicLink()) continue;
        const resolvedTarget = NodePath.resolve(
          NodePath.dirname(linkPath),
          NodeFS.readlinkSync(linkPath),
        );
        if (allowedRoots.some((root) => isInsideDir(resolvedTarget, root))) {
          NodeFS.unlinkSync(linkPath);
        }
      } catch {
        // Not present or inaccessible.
      }
    }
  };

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

  const buildSourceSummary = (
    source: StoredSource,
    registry: PluginsRegistry,
    managed: boolean,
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
        skills: plugin.skills,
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
    disabledSkills: ReadonlyArray<string>,
    providerSkills: ReadonlyMap<
      string,
      { readonly description?: string; readonly providers: string[] }
    >,
  ): {
    readonly discoveredSources: ReadonlyArray<PluginSourceSummary>;
    readonly discoveredSkills: ReadonlyArray<PluginSkillEntry>;
  } => {
    const knownDirs = new Set(registry.sources.map((s) => NodePath.resolve(s.localDir)));
    const managedSkillNames = new Set(registry.managedSkills.map((s) => s.name.toLowerCase()));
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
          standaloneMap.set(lower, {
            name: skill.name,
            ...(skill.description === undefined ? {} : { description: skill.description }),
            path: realDir,
            enabled: !isSkillDisabled(disabledSkills, skill.name),
            source: "discovered",
            ...(prov ? { providers: prov.providers } : {}),
            ...(skill.hasScripts ? { hasScripts: true } : {}),
            ...(skill.hasReferences ? { hasReferences: true } : {}),
          });
        }
      }
    }

    for (const [lower, info] of providerSkills.entries()) {
      if (managedSkillNames.has(lower) || pluginSkillNames.has(lower) || standaloneMap.has(lower)) {
        continue;
      }
      standaloneMap.set(lower, {
        name: lower,
        ...(info.description === undefined ? {} : { description: info.description }),
        path: "~/.agents/skills",
        enabled: !isSkillDisabled(disabledSkills, lower),
        source: "discovered",
        providers: info.providers,
      });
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

  const overview = Effect.fn("PluginsService.overview")(function* () {
    const registry = loadRegistry();
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new PluginsServiceError({ message: "Failed to read server settings.", cause }),
      ),
    );
    const providers = yield* providerRegistry.getProviders;
    const providerSkillMap = new Map<
      string,
      { readonly description?: string; readonly providers: string[] }
    >();
    for (const provider of providers) {
      for (const skill of provider.skills) {
        const key = skill.name.toLowerCase();
        const existing = providerSkillMap.get(key);
        if (existing) {
          if (!existing.providers.includes(provider.instanceId)) {
            existing.providers.push(provider.instanceId);
          }
        } else {
          providerSkillMap.set(key, {
            ...(skill.description === undefined ? {} : { description: skill.description }),
            providers: [provider.instanceId],
          });
        }
      }
    }

    const managedSources = registry.sources.map((source) =>
      buildSourceSummary(source, registry, true),
    );

    const standaloneSkills: PluginSkillEntry[] = [];
    for (const managed of registry.managedSkills) {
      const dir = NodePath.join(managedSkillsDir, managed.name);
      const brief = readSkillFromDir(dir);
      if (!brief) continue;
      standaloneSkills.push({
        name: brief.name,
        ...(brief.description === undefined ? {} : { description: brief.description }),
        path: dir,
        enabled: managed.enabled && !isSkillDisabled(settings.disabledSkills, brief.name),
        source: "managed",
        ...(brief.hasScripts ? { hasScripts: true } : {}),
        ...(brief.hasReferences ? { hasReferences: true } : {}),
      });
    }

    const { discoveredSources, discoveredSkills } = discoverUnmanagedReposAndSkills(
      registry,
      settings.disabledSkills,
      providerSkillMap,
    );

    const agentTargets: PluginAgentTarget[] = agentSkillDirs().map((target) => ({
      agent: target.agent,
      path: target.dir.startsWith(home) ? `~${target.dir.slice(home.length)}` : target.dir,
      active: NodeFS.existsSync(target.dir),
    }));

    return {
      sources: [...managedSources, ...discoveredSources],
      standaloneSkills: standaloneSkills.toSorted((a, b) => a.name.localeCompare(b.name)),
      discoveredSkills,
      agentTargets,
    } satisfies PluginsOverview;
  });

  const addSource = Effect.fn("PluginsService.addSource")(function* (input: PluginsAddSourceInput) {
    ensureDirs();
    const raw = input.urlOrPath.trim();
    const registry = loadRegistry();
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    if (isGitLikeSource(raw)) {
      const parsed = parseGitSourceUrl(raw);
      if ("error" in parsed) {
        return yield* new PluginsServiceError({ message: parsed.error });
      }
      const existing = registry.sources.find(
        (s) => s.kind === "git" && s.urlOrPath === parsed.cloneUrl,
      );
      if (existing) {
        return buildSourceSummary(existing, registry, true);
      }

      const id = makeStableId("git", parsed.cloneUrl);
      const destDir = NodePath.join(sourcesDir, `${parsed.slug}-${id.slice(-6)}`);
      if (NodeFS.existsSync(destDir)) {
        NodeFS.rmSync(destDir, { recursive: true, force: true });
      }

      yield* Effect.tryPromise({
        try: () => runGit(["clone", "--depth", "1", "--", parsed.cloneUrl, destDir]),
        catch: (cause) =>
          new PluginsServiceError({
            message: `Failed to clone "${parsed.displayName}". Check the URL and your Git access.`,
            cause,
          }),
      });

      const commitSha = yield* Effect.tryPromise({
        try: () => readGitHeadSha(destDir),
        catch: () => new PluginsServiceError({ message: "Failed to read commit SHA." }),
      }).pipe(Effect.orElseSucceed(() => undefined));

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
    }

    const resolvedDir = NodePath.resolve(expandTilde(raw, home));
    if (!NodeFS.existsSync(resolvedDir) || !NodeFS.statSync(resolvedDir).isDirectory()) {
      return yield* new PluginsServiceError({
        message: `Local folder does not exist: ${raw}`,
      });
    }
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
    };
    const nextRegistry: PluginsRegistry = {
      ...registry,
      sources: [...registry.sources, newSource],
    };
    saveRegistry(nextRegistry);
    return buildSourceSummary(newSource, nextRegistry, true);
  });

  const syncSource = Effect.fn("PluginsService.syncSource")(function* (
    input: PluginsSourceIdInput,
  ) {
    const registry = loadRegistry();
    const source = registry.sources.find((s) => s.id === input.sourceId);
    if (!source) {
      return yield* new PluginsServiceError({ message: "Plugin source not found." });
    }
    if (!NodeFS.existsSync(source.localDir)) {
      return yield* new PluginsServiceError({ message: "Source directory is missing on disk." });
    }

    let commitSha = source.commitSha;
    if (source.kind === "git") {
      yield* Effect.tryPromise({
        try: () => runGit(["pull", "--ff-only"], source.localDir),
        catch: (cause) =>
          new PluginsServiceError({
            message: `Failed to sync "${source.name}" from Git.`,
            cause,
          }),
      });
      commitSha = yield* Effect.tryPromise({
        try: () => readGitHeadSha(source.localDir),
        catch: () => new PluginsServiceError({ message: "Failed to read commit SHA." }),
      }).pipe(Effect.orElseSucceed(() => commitSha));
    }

    const scanned = scanSourceRepo(source.localDir);
    const updatedInstalled: StoredInstalledPlugin[] = [];
    for (const installed of registry.installedPlugins) {
      if (installed.sourceId !== source.id) {
        updatedInstalled.push(installed);
        continue;
      }
      const plugin = scanned.plugins.find((p) => p.name === installed.pluginName);
      if (!plugin) {
        updatedInstalled.push(installed);
        continue;
      }
      const nextSkillNames = plugin.skills.map((s) => s.name);
      for (const oldSkill of installed.linkedSkills) {
        if (!nextSkillNames.includes(oldSkill)) {
          unlinkSkillFromAgents(oldSkill, [pluginsRoot, source.localDir]);
        }
      }
      if (installed.enabled) {
        for (const skill of plugin.skills) {
          linkSkillToAgents(skill.name, skill.path);
        }
      }
      updatedInstalled.push({
        ...installed,
        linkedSkills: nextSkillNames,
      });
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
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
  });

  const removeSource = Effect.fn("PluginsService.removeSource")(function* (
    input: PluginsSourceIdInput,
  ) {
    return yield* Effect.sync(() => {
      const registry = loadRegistry();
      const source = registry.sources.find((s) => s.id === input.sourceId);
      if (!source) {
        return { removed: false } satisfies PluginsRemovedResult;
      }

      for (const installed of registry.installedPlugins) {
        if (installed.sourceId !== source.id) continue;
        for (const skillName of installed.linkedSkills) {
          unlinkSkillFromAgents(skillName, [pluginsRoot, source.localDir]);
        }
      }

      if (source.kind === "git" && isInsideDir(source.localDir, sourcesDir)) {
        safeRemoveDir(source.localDir);
      }

      const nextRegistry: PluginsRegistry = {
        ...registry,
        sources: registry.sources.filter((s) => s.id !== source.id),
        installedPlugins: registry.installedPlugins.filter((p) => p.sourceId !== source.id),
      };
      saveRegistry(nextRegistry);
      return { removed: true } satisfies PluginsRemovedResult;
    });
  });

  const installPlugin = Effect.fn("PluginsService.installPlugin")(function* (
    input: PluginsPluginActionInput,
  ) {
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
      linkSkillToAgents(skill.name, skill.path);
      skillNames.push(skill.name);
    }

    yield* setDisabledSkills(skillNames, false);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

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
  });

  const uninstallPlugin = Effect.fn("PluginsService.uninstallPlugin")(function* (
    input: PluginsPluginActionInput,
  ) {
    return yield* Effect.sync(() => {
      const registry = loadRegistry();
      const source = registry.sources.find((s) => s.id === input.sourceId);
      const installed = registry.installedPlugins.find(
        (p) => p.sourceId === input.sourceId && p.pluginName === input.pluginName,
      );
      if (!installed) {
        return { removed: false } satisfies PluginsRemovedResult;
      }

      const allowedRoots = source ? [pluginsRoot, source.localDir] : [pluginsRoot];
      for (const skillName of installed.linkedSkills) {
        unlinkSkillFromAgents(skillName, allowedRoots);
      }

      const nextRegistry: PluginsRegistry = {
        ...registry,
        installedPlugins: registry.installedPlugins.filter(
          (p) => !(p.sourceId === input.sourceId && p.pluginName === input.pluginName),
        ),
      };
      saveRegistry(nextRegistry);
      return { removed: true } satisfies PluginsRemovedResult;
    });
  });

  const togglePlugin = Effect.fn("PluginsService.togglePlugin")(function* (
    input: PluginsTogglePluginInput,
  ) {
    const registry = loadRegistry();
    const source = registry.sources.find((s) => s.id === input.sourceId);
    const installed = registry.installedPlugins.find(
      (p) => p.sourceId === input.sourceId && p.pluginName === input.pluginName,
    );
    if (!source || !installed) {
      return yield* new PluginsServiceError({ message: "Installed plugin not found." });
    }

    const scanned = scanSourceRepo(source.localDir);
    const plugin = scanned.plugins.find((p) => p.name === input.pluginName);
    if (!plugin) {
      return yield* new PluginsServiceError({ message: "Plugin no longer exists in source." });
    }

    const skillNames = plugin.skills.map((s) => s.name);
    if (input.enabled) {
      for (const skill of plugin.skills) {
        linkSkillToAgents(skill.name, skill.path);
      }
      yield* setDisabledSkills(skillNames, false);
    } else {
      for (const skillName of skillNames) {
        unlinkSkillFromAgents(skillName, [pluginsRoot, source.localDir]);
      }
      yield* setDisabledSkills(skillNames, true);
    }

    const nextRegistry: PluginsRegistry = {
      ...registry,
      installedPlugins: registry.installedPlugins.map((p) =>
        p.sourceId === source.id && p.pluginName === plugin.name
          ? { ...p, enabled: input.enabled, linkedSkills: skillNames }
          : p,
      ),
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
  });

  const addSkill = Effect.fn("PluginsService.addSkill")(function* (input: PluginsAddSkillInput) {
    ensureDirs();
    const registry = loadRegistry();
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    if (input.mode === "create") {
      const rawName = input.name?.trim();
      if (!rawName) {
        return yield* new PluginsServiceError({ message: "Skill name is required." });
      }
      const slug = sanitizeSlug(rawName);
      const destDir = NodePath.join(managedSkillsDir, slug);
      NodeFS.mkdirSync(destDir, { recursive: true });
      const description = input.description?.trim() ?? "";
      const body = input.content?.trim() ?? `# ${slug}\n\nDescribe when and how to use this skill.`;
      const markdown = formatSkillMarkdown(slug, description, body);
      NodeFS.writeFileSync(NodePath.join(destDir, "SKILL.md"), markdown, "utf8");
      linkSkillToAgents(slug, destDir);
      yield* setDisabledSkills([slug], false);

      const nextManaged: StoredManagedSkill[] = [
        ...registry.managedSkills.filter((s) => s.name !== slug),
        { name: slug, enabled: true, createdAt: nowIso },
      ];
      saveRegistry({ ...registry, managedSkills: nextManaged });
      const brief = readSkillFromDir(destDir);
      return {
        name: brief?.name ?? slug,
        ...(brief?.description === undefined ? {} : { description: brief.description }),
        path: destDir,
        enabled: true,
        source: "managed",
      } satisfies PluginSkillEntry;
    }

    if (input.mode === "local") {
      const rawPath = input.localPath?.trim();
      if (!rawPath) {
        return yield* new PluginsServiceError({ message: "Local folder path is required." });
      }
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
      if (NodePath.resolve(destDir) !== NodePath.resolve(skillDir)) {
        NodeFS.rmSync(destDir, { recursive: true, force: true });
        NodeFS.cpSync(skillDir, destDir, { recursive: true });
      }
      linkSkillToAgents(slug, destDir);
      yield* setDisabledSkills([slug], false);

      const nextManaged: StoredManagedSkill[] = [
        ...registry.managedSkills.filter((s) => s.name !== slug),
        { name: slug, enabled: true, createdAt: nowIso },
      ];
      saveRegistry({ ...registry, managedSkills: nextManaged });
      const installedBrief = readSkillFromDir(destDir);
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
          message: "Failed to download SKILL.md from that URL.",
          cause,
        }),
    });
    const meta = parseSkillFrontmatter(markdown);
    const slug = sanitizeSlug(input.name ?? meta.name ?? "imported-skill");
    const destDir = NodePath.join(managedSkillsDir, slug);
    NodeFS.mkdirSync(destDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(destDir, "SKILL.md"), markdown, "utf8");
    linkSkillToAgents(slug, destDir);
    yield* setDisabledSkills([slug], false);

    const nextManaged: StoredManagedSkill[] = [
      ...registry.managedSkills.filter((s) => s.name !== slug),
      { name: slug, enabled: true, createdAt: nowIso },
    ];
    saveRegistry({ ...registry, managedSkills: nextManaged });
    const installedBrief = readSkillFromDir(destDir);
    return {
      name: installedBrief?.name ?? slug,
      ...(installedBrief?.description === undefined
        ? {}
        : { description: installedBrief.description }),
      path: destDir,
      enabled: true,
      source: "managed",
    } satisfies PluginSkillEntry;
  });

  const updateSkill = Effect.fn("PluginsService.updateSkill")(function* (
    input: PluginsUpdateSkillInput,
  ) {
    const registry = loadRegistry();
    const slug = sanitizeSlug(input.name);
    const managed = registry.managedSkills.find((s) => s.name === slug);
    if (!managed) {
      return yield* new PluginsServiceError({
        message: "Only Harpia-managed standalone skills can be edited directly.",
      });
    }
    const destDir = NodePath.join(managedSkillsDir, slug);
    NodeFS.mkdirSync(destDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(destDir, "SKILL.md"), input.content, "utf8");
    const brief = readSkillFromDir(destDir);
    return {
      name: brief?.name ?? slug,
      ...(brief?.description === undefined ? {} : { description: brief.description }),
      path: destDir,
      enabled: managed.enabled,
      source: "managed",
      ...(brief?.hasScripts ? { hasScripts: true } : {}),
      ...(brief?.hasReferences ? { hasReferences: true } : {}),
    } satisfies PluginSkillEntry;
  });

  const removeSkill = Effect.fn("PluginsService.removeSkill")(function* (
    input: PluginsRemoveSkillInput,
  ) {
    return yield* Effect.sync(() => {
      const registry = loadRegistry();
      const slug = sanitizeSlug(input.name);
      const managed = registry.managedSkills.find((s) => s.name === slug);
      if (!managed) {
        return { removed: false } satisfies PluginsRemovedResult;
      }
      unlinkSkillFromAgents(slug, [pluginsRoot]);
      const destDir = NodePath.join(managedSkillsDir, slug);
      if (isInsideDir(destDir, managedSkillsDir)) {
        NodeFS.rmSync(destDir, { recursive: true, force: true });
      }
      saveRegistry({
        ...registry,
        managedSkills: registry.managedSkills.filter((s) => s.name !== slug),
      });
      return { removed: true } satisfies PluginsRemovedResult;
    });
  });

  const toggleSkill = Effect.fn("PluginsService.toggleSkill")(function* (
    input: PluginsToggleSkillInput,
  ) {
    const registry = loadRegistry();
    const slug = sanitizeSlug(input.name);
    const managed = registry.managedSkills.find((s) => s.name === input.name || s.name === slug);
    if (managed) {
      const destDir = NodePath.join(managedSkillsDir, managed.name);
      if (input.enabled) {
        linkSkillToAgents(managed.name, destDir);
      } else {
        unlinkSkillFromAgents(managed.name, [pluginsRoot]);
      }
      saveRegistry({
        ...registry,
        managedSkills: registry.managedSkills.map((s) =>
          s.name === managed.name ? { ...s, enabled: input.enabled } : s,
        ),
      });
    }
    yield* setDisabledSkills([input.name], !input.enabled);
    return { name: input.name, enabled: input.enabled } satisfies PluginsToggleSkillResult;
  });

  const readSkill = Effect.fn("PluginsService.readSkill")(function* (input: PluginsReadSkillInput) {
    const registry = loadRegistry();
    const allowedRoots = [
      pluginsRoot,
      ...registry.sources.map((s) => s.localDir),
      NodePath.join(home, ".agents", "skills"),
      NodePath.join(home, ".claude", "skills"),
      NodePath.join(home, ".gemini", "config", "skills"),
    ];

    let candidateDir: string | undefined;
    if (input.path) {
      const resolved = NodePath.resolve(expandTilde(input.path, home));
      const real = NodeFS.existsSync(resolved) ? NodeFS.realpathSync(resolved) : resolved;
      const isAllowed = allowedRoots.some(
        (root) => isInsideDir(resolved, root) || isInsideDir(real, root),
      );
      if (isAllowed) {
        candidateDir = real;
      }
    }

    if (!candidateDir) {
      const slug = sanitizeSlug(input.name);
      const managedCandidate = NodePath.join(managedSkillsDir, slug);
      if (NodeFS.existsSync(NodePath.join(managedCandidate, "SKILL.md"))) {
        candidateDir = managedCandidate;
      } else {
        for (const root of [
          NodePath.join(home, ".agents", "skills"),
          NodePath.join(home, ".claude", "skills"),
          NodePath.join(home, ".gemini", "config", "skills"),
        ]) {
          const check = NodePath.join(root, input.name);
          if (NodeFS.existsSync(NodePath.join(check, "SKILL.md"))) {
            candidateDir = NodeFS.realpathSync(check);
            break;
          }
        }
      }
    }

    if (!candidateDir || !NodeFS.existsSync(NodePath.join(candidateDir, "SKILL.md"))) {
      return yield* new PluginsServiceError({
        message: `Could not locate SKILL.md for "${input.name}".`,
      });
    }

    const content = NodeFS.readFileSync(NodePath.join(candidateDir, "SKILL.md"), "utf8");
    const editable = isInsideDir(candidateDir, managedSkillsDir);
    return {
      name: input.name,
      path: NodePath.join(candidateDir, "SKILL.md"),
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
    readSkill,
  });
});

export const layer = Layer.effect(PluginsService, make);
