import type { ServerProviderSkill } from "@harpia/contracts";
import { SKILL_MENTION_PATTERN } from "@harpia/shared/composerInlineTokens";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { parse as parseYamlDocument } from "yaml";

import { quoteColonPlainScalars } from "./skillFrontmatter.ts";

/** Match Python os.path.expanduser: USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows; HOME elsewhere. */
export function resolveAntigravityUserHome(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  home: string,
): string {
  if (platform === "win32") {
    if (environment.USERPROFILE) return environment.USERPROFILE;
    if (environment.HOMEDRIVE && environment.HOMEPATH) {
      return `${environment.HOMEDRIVE}${environment.HOMEPATH}`;
    }
    return home;
  }
  return environment.HOME || home;
}

/** Link private GEMINI_HOME skills to ~/.gemini; ~/.agents/skills is ignored because .agents/skills is project-only. */
export function antigravityUserSkillDirectories(
  path: Path.Path,
  geminiHome: string,
): readonly [configSkills: string, cliSkills: string] {
  return [
    path.join(geminiHome, "config", "skills"),
    path.join(geminiHome, "antigravity-cli", "skills"),
  ];
}

const MAX_SKILL_BYTES = 1_000_000;
const MAX_INVOKED_SKILL_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 8_000_000;
const MAX_SCAN_ENTRIES = 10_000;
const MAX_INHERIT_DEPTH = 10;
// Typical frontmatter fits in one chunk, so most skills cost about this much of the scan budget.
const SKILL_READ_CHUNK_BYTES = 1024;
const FRONTMATTER_STRIP_PATTERN = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/;
const CONTEXT_ENVELOPE_START = '\n\n<harpia_context version="1">\n';
const CONTEXT_ENVELOPE_END = "\n</harpia_context>";

const SkillFrontmatter = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  "disable-model-invocation": Schema.optional(Schema.Unknown),
  "user-invocable": Schema.optional(Schema.Unknown),
});
const decodeSkillFrontmatter = Schema.decodeUnknownSync(SkillFrontmatter);
const SkillConfigEntry = Schema.Struct({
  path: Schema.String,
  include_only: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  exclude: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const decodeSkillsConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      inherits: Schema.optional(Schema.NullOr(Schema.Array(SkillConfigEntry))),
      entries: Schema.optional(Schema.NullOr(Schema.Array(SkillConfigEntry))),
    }),
  ),
);
// agy reads only the first manifest present, and skips the plugin when that one does not parse.
export const ANTIGRAVITY_PLUGIN_MANIFEST_PATHS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;
// agy ignores `skills` in an Agent Plugins manifest while its enable-agent-plugins-spec flag is on.
const AGENT_PLUGINS_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";
const decodePluginManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      $schema: Schema.optional(Schema.Unknown),
      disabled: Schema.optional(Schema.Boolean),
      skills: Schema.optional(
        Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      ),
    }),
  ),
);
const decodePluginPreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

export class AntigravitySkillsProbeError extends Schema.TaggedError<AntigravitySkillsProbeError>()(
  "AntigravitySkillsProbeError",
  {
    reason: Schema.Literals(["scan-budget-exhausted", "filesystem-error"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "scan-budget-exhausted"
      ? `Antigravity skill discovery exceeded its scan limit at '${this.path}'.`
      : `Antigravity could not read skills at '${this.path}'.`;
  }
}

interface ScanBudget {
  remainingBytes: number;
  remainingEntries: number;
}

// A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link.
const isSymlinkLoop = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "BadResource" &&
  typeof reason.cause === "object" &&
  reason.cause !== null &&
  "code" in reason.cause &&
  reason.cause.code === "ELOOP";

const readIfPresent = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  path: string,
) =>
  effect.pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound" || isSymlinkLoop(cause)
          ? Effect.undefined
          : Effect.fail(
              new AntigravitySkillsProbeError({ reason: "filesystem-error", path, cause }),
            ),
    }),
  );

function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

function parseSkillFrontmatter(contents: string, fileName: string) {
  const start = contents.indexOf("---");
  if (start === -1) return undefined;
  const end = contents.indexOf("---", start + 3);
  if (end === -1) return undefined;
  const yaml = contents.slice(start + 3, end).trim();
  // Antigravity reads plain scalar names and descriptions as text.
  const parse = (source: string) =>
    parseYamlDocument(source, { schema: "failsafe", customTags: ["null"] }) ?? {};
  try {
    let document: unknown;
    try {
      document = parse(yaml);
    } catch {
      // agy loads plain scalars containing ': ', which YAML rejects.
      document = parse(quoteColonPlainScalars(yaml));
    }
    const frontmatter = decodeSkillFrontmatter(document);
    const name = frontmatter.name || fileName.slice(0, -3);
    const description = frontmatter.description?.trim();
    // Native names are not trimmed. Do not rename one to fit the picker contract.
    if (!name || name !== name.trim()) return undefined;
    const userInvocationOnly =
      parseFrontmatterBoolean(frontmatter["disable-model-invocation"]) === true;
    const userInvocable =
      parseFrontmatterBoolean(frontmatter["user-invocable"]) === false ? false : undefined;
    return {
      name,
      ...(description ? { description } : {}),
      ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
      ...(userInvocable === false ? { userInvocable: false } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The native loader orders child paths with Go's URL.EscapedPath encoding. */
function skillPathSortKey(entry: string) {
  return encodeURI(entry).replace(
    /[!'()*?#]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const DASH = 0x2d;

/** Finds the byte offset after the second `---`, as parseSkillFrontmatter's indexOf calls do. */
function makeFrontmatterEndFinder() {
  let bytesSeen = 0;
  let dashes = 0;
  let markers = 0;
  return (chunk: Uint8Array) => {
    for (const byte of chunk) {
      bytesSeen += 1;
      dashes = byte === DASH ? dashes + 1 : 0;
      if (dashes === 3) {
        dashes = 0;
        markers += 1;
        if (markers === 2) return bytesSeen;
      }
    }
    return undefined;
  };
}

/** Reads through the frontmatter only, so skill bodies do not spend the scan budget. */
const readSkillFrontmatter = Effect.fn("readAntigravitySkill")(function* (
  skillPath: string,
  budget: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* readIfPresent(fileSystem.stat(skillPath), skillPath);
  if (info?.type !== "File") return undefined;

  const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
  const findFrontmatterEnd = makeFrontmatterEndFinder();
  let frontmatterEnd: number | undefined;
  const chunks = yield* readIfPresent(
    fileSystem
      .stream(skillPath, { bytesToRead: byteLimit + 1, chunkSize: SKILL_READ_CHUNK_BYTES })
      .pipe(
        Stream.takeUntil((chunk) => (frontmatterEnd = findFrontmatterEnd(chunk)) !== undefined),
        Stream.runCollect,
      ),
    skillPath,
  );
  if (chunks === undefined) return undefined;
  const bytes = Buffer.concat(chunks);
  budget.remainingBytes -= bytes.byteLength;
  if ((frontmatterEnd ?? bytes.byteLength) > byteLimit) {
    return yield* new AntigravitySkillsProbeError({
      reason: "scan-budget-exhausted",
      path: skillPath,
    });
  }
  return bytes.toString("utf8", 0, frontmatterEnd);
});

const readWorkflowFrontmatter = Effect.fn("readAntigravityWorkflow")(function* (
  workflowPath: string,
  budget: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* readIfPresent(fileSystem.stat(workflowPath), workflowPath);
  if (info?.type !== "File") return undefined;

  const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
  const findFrontmatterEnd = makeFrontmatterEndFinder();
  let frontmatterEnd: number | undefined;
  let sawFirstChunk = false;
  let hasFrontmatter = true;
  const chunks = yield* readIfPresent(
    fileSystem
      .stream(workflowPath, { bytesToRead: byteLimit + 1, chunkSize: SKILL_READ_CHUNK_BYTES })
      .pipe(
        Stream.takeUntil((chunk) => {
          if (!sawFirstChunk) {
            sawFirstChunk = true;
            const prefix = Buffer.from(chunk)
              .toString("utf8")
              .replace(/^\uFEFF/, "")
              .trimStart();
            if (!prefix.startsWith("---")) {
              hasFrontmatter = false;
              return true;
            }
          }
          return (frontmatterEnd = findFrontmatterEnd(chunk)) !== undefined;
        }),
        Stream.runCollect,
      ),
    workflowPath,
  );
  if (chunks === undefined) return undefined;
  const bytes = Buffer.concat(chunks);
  budget.remainingBytes -= bytes.byteLength;
  if ((frontmatterEnd ?? bytes.byteLength) > byteLimit) {
    return yield* new AntigravitySkillsProbeError({
      reason: "scan-budget-exhausted",
      path: workflowPath,
    });
  }
  if (!hasFrontmatter) return undefined;
  return bytes.toString("utf8", 0, frontmatterEnd);
});

const PROJECT_AGENT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

/** Walk from cwd up to the enclosing git root (.git file or directory); stay at cwd if not in a repo. */
const collectProjectDirectories = Effect.fn("collectAntigravityProjectDirectories")(function* (
  cwd: string,
): Effect.fn.Return<
  ReadonlyArray<string>,
  AntigravitySkillsProbeError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedCwd = path.resolve(cwd);
  const directories: Array<string> = [];
  let current = resolvedCwd;
  for (;;) {
    directories.push(current);
    const gitMarker = path.join(current, ".git");
    const gitProbe = yield* fileSystem.stat(gitMarker).pipe(
      Effect.as("found" as const),
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" || isSymlinkLoop(cause)
            ? Effect.succeed("missing" as const)
            : cause.reason._tag === "PermissionDenied"
              ? Effect.succeed("permission-denied" as const)
              : Effect.fail(
                  new AntigravitySkillsProbeError({
                    reason: "filesystem-error",
                    path: gitMarker,
                    cause,
                  }),
                ),
      }),
    );
    if (gitProbe === "found") return directories;
    if (gitProbe === "permission-denied") return [resolvedCwd];
    const parent = path.dirname(current);
    if (parent === current) return [resolvedCwd];
    current = parent;
  }
});

interface SkillEntryFilter {
  readonly includeGroups: ReadonlyArray<ReadonlyArray<string>>;
  readonly excludeNames: ReadonlyArray<string>;
}

const EMPTY_SKILL_FILTER: SkillEntryFilter = {
  includeGroups: [],
  excludeNames: [],
};

function matchesSkillFilter(entry: string, filter: SkillEntryFilter): boolean {
  for (const group of filter.includeGroups) {
    if (!group.includes(entry)) return false;
  }
  return !filter.excludeNames.includes(entry);
}

function narrowSkillFilter(
  parent: SkillEntryFilter,
  entry: typeof SkillConfigEntry.Type,
): SkillEntryFilter {
  const includeGroups =
    entry.include_only && entry.include_only.length > 0
      ? [...parent.includeGroups, entry.include_only]
      : parent.includeGroups;
  const excludeNames =
    entry.exclude && entry.exclude.length > 0
      ? [...parent.excludeNames, ...entry.exclude]
      : parent.excludeNames;
  return { includeGroups, excludeNames };
}

// agy does not expand ~, so a ~/ path stays relative to the config file.
function resolveSkillsConfigPath(path: Path.Path, rawPath: string, baseDir: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, rawPath);
}

/** Keep read errors typed so workspace snapshots cannot cache partial results. */
export const discoverAntigravitySkills = Effect.fn("discoverAntigravitySkills")(function* (input: {
  readonly cwd: string;
  readonly userHome: string;
  /** The instance's GEMINI_HOME, where agy loads plugins from. */
  readonly profileDirectory: string;
}): Effect.fn.Return<
  ReadonlyArray<ServerProviderSkill>,
  AntigravitySkillsProbeError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDirectories = yield* collectProjectDirectories(input.cwd);
  const [configSkills, cliSkills] = antigravityUserSkillDirectories(
    path,
    path.join(input.userHome, ".gemini"),
  );
  const roots: ReadonlyArray<{
    readonly directory: string;
    readonly scope: string;
    readonly mode: "directory" | "agent-root";
  }> = [
    { directory: configSkills, scope: "user", mode: "directory" },
    ...projectDirectories.map((directory) => ({
      directory: path.join(directory, ".gemini", "skills"),
      scope: "project",
      mode: "directory" as const,
    })),
    { directory: cliSkills, scope: "user", mode: "directory" },
    ...projectDirectories.flatMap((directory) =>
      PROJECT_AGENT_DIRS.map((agentDir) => ({
        directory: path.join(directory, agentDir, "skills"),
        scope: "project",
        mode: "agent-root" as const,
      })),
    ),
  ];
  const budget: ScanBudget = {
    remainingBytes: MAX_SCAN_BYTES,
    remainingEntries: MAX_SCAN_ENTRIES,
  };
  const skillsByName = new Map<string, ServerProviderSkill>();

  const addSkillFile = Effect.fn("addAntigravitySkillFile")(function* (
    skillPath: string,
    scope: string,
    pluginName?: string,
  ) {
    const fileName = path.basename(skillPath);
    if (fileName.toLowerCase() !== "skill.md" || !fileName.endsWith(".md")) return;
    const contents = yield* readSkillFrontmatter(skillPath, budget);
    if (contents === undefined) return;
    const skill = parseSkillFrontmatter(contents, fileName);
    if (!skill || skillsByName.has(skill.name)) return;
    skillsByName.set(skill.name, {
      ...skill,
      path: skillPath,
      scope,
      enabled: true,
      ...(pluginName === undefined ? {} : { displayName: `${pluginName}:${skill.name}` }),
    });
  });

  const scanDirectory = Effect.fn("scanAntigravitySkillDirectory")(function* (
    directory: string,
    scope: string,
    mode: "directory" | "agent-root" | "child" | "manifest",
    filter: SkillEntryFilter = EMPTY_SKILL_FILTER,
    pluginName?: string,
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    const info = yield* readIfPresent(fileSystem.stat(directory), directory);
    if (info?.type === "File" && mode === "manifest") {
      if (budget.remainingEntries === 0) {
        return yield* new AntigravitySkillsProbeError({
          reason: "scan-budget-exhausted",
          path: directory,
        });
      }
      budget.remainingEntries -= 1;
      if (matchesSkillFilter(path.basename(path.dirname(directory)), filter)) {
        yield* addSkillFile(directory, scope, pluginName);
      }
      return;
    }
    if (info?.type !== "Directory") return;
    const entries = yield* readIfPresent(fileSystem.readDirectory(directory), directory);
    if (entries === undefined) return;
    if (entries.length > budget.remainingEntries) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: directory,
      });
    }
    budget.remainingEntries -= entries.length;

    const sortedEntries = entries.toSorted();
    const skillFileName = sortedEntries.find((entry) => entry.toLowerCase() === "skill.md");
    // agy treats the automatic .agent(s)/skills roots as collections.
    if (skillFileName !== undefined && mode !== "agent-root") {
      if (matchesSkillFilter(path.basename(directory), filter)) {
        yield* addSkillFile(path.join(directory, skillFileName), scope, pluginName);
      }
      return;
    }
    if (mode !== "child") {
      const children = sortedEntries
        .filter((entry) => matchesSkillFilter(entry, filter))
        .map((entry) => ({ entry, sortKey: skillPathSortKey(entry) }))
        .sort((left, right) =>
          left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
        );
      for (const { entry } of children) {
        yield* scanDirectory(
          path.join(directory, entry),
          scope,
          "child",
          EMPTY_SKILL_FILTER,
          pluginName,
        );
      }
    }
  });

  const scanSkillsConfig = Effect.fn("scanAntigravitySkillsConfig")(function* (
    configPath: string,
    baseDir: string,
    scope: string,
    filter: SkillEntryFilter,
    visitedConfigs: ReadonlySet<string>,
    depth: number,
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    if (depth > MAX_INHERIT_DEPTH) return;
    const resolvedConfigPath = path.resolve(configPath);
    if (visitedConfigs.has(resolvedConfigPath)) return;
    const configInfo = yield* readIfPresent(
      fileSystem.stat(resolvedConfigPath),
      resolvedConfigPath,
    );
    if (configInfo?.type !== "File") return;
    const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
    if (configInfo.size > BigInt(byteLimit)) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: resolvedConfigPath,
      });
    }
    const raw = yield* readIfPresent(
      fileSystem.readFileString(resolvedConfigPath),
      resolvedConfigPath,
    );
    if (raw === undefined) return;
    budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
    const parsed = decodeSkillsConfig(raw);
    if (parsed._tag === "None") return;

    const nextVisited = new Set(visitedConfigs);
    nextVisited.add(resolvedConfigPath);
    for (const inherited of parsed.value.inherits ?? []) {
      const inheritedPath = resolveSkillsConfigPath(path, inherited.path, baseDir);
      yield* scanSkillsConfig(
        inheritedPath,
        path.dirname(inheritedPath),
        scope,
        narrowSkillFilter(filter, inherited),
        nextVisited,
        depth + 1,
      );
    }
    for (const entry of parsed.value.entries ?? []) {
      const entryDirectory = resolveSkillsConfigPath(path, entry.path, baseDir);
      yield* scanDirectory(entryDirectory, scope, "manifest", narrowSkillFilter(filter, entry));
    }
  });

  for (const root of roots) {
    yield* scanDirectory(root.directory, root.scope, root.mode);
  }

  for (const config of [
    ...projectDirectories.flatMap((directory) =>
      PROJECT_AGENT_DIRS.map((agentDir) => ({
        configPath: path.join(directory, agentDir, "skills.json"),
        baseDir: directory,
        scope: "project",
      })),
    ),
    // agy loads this one (GEMINI_HOME); ~/.gemini's is linked or copied in only at launch.
    {
      configPath: path.join(input.profileDirectory, "config", "skills.json"),
      baseDir: path.join(input.profileDirectory, "config"),
      scope: "user",
    },
    {
      configPath: path.join(input.userHome, ".gemini", "config", "skills.json"),
      baseDir: path.join(input.userHome, ".gemini", "config"),
      scope: "user",
    },
  ]) {
    yield* scanSkillsConfig(
      config.configPath,
      config.baseDir,
      config.scope,
      EMPTY_SKILL_FILTER,
      new Set(),
      0,
    );
  }

  /** The skill paths a plugin's manifest adds to its skills/ folder, or undefined when agy skips the plugin. */
  const readPluginSkillPaths = Effect.fn("readAntigravityPluginSkillPaths")(function* (
    pluginDirectory: string,
    enabled: boolean | undefined,
  ): Effect.fn.Return<
    ReadonlyArray<string> | undefined,
    AntigravitySkillsProbeError,
    FileSystem.FileSystem
  > {
    for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
      const manifestPath = path.join(pluginDirectory, ...segments);
      const info = yield* readIfPresent(fileSystem.stat(manifestPath), manifestPath);
      if (info?.type !== "File") continue;
      if (info.size > BigInt(Math.min(MAX_SKILL_BYTES, budget.remainingBytes))) {
        return yield* new AntigravitySkillsProbeError({
          reason: "scan-budget-exhausted",
          path: manifestPath,
        });
      }
      const raw = yield* readIfPresent(fileSystem.readFileString(manifestPath), manifestPath);
      if (raw === undefined) return undefined;
      budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
      const manifest = decodePluginManifest(raw.replace(/^\uFEFF/, ""));
      if (manifest._tag === "None") return undefined;
      const { $schema, disabled, skills } = manifest.value;
      // agy skips a manifest-disabled plugin unless config.json enables it.
      if (disabled === true && enabled !== true) return undefined;
      if (typeof $schema === "string" && $schema.startsWith(AGENT_PLUGINS_SCHEMA_PREFIX)) return [];
      return (typeof skills === "string" ? [skills] : (skills ?? [])).map((entry) =>
        path.resolve(pluginDirectory, entry),
      );
    }
    return undefined;
  });

  const pluginsDirectory = path.join(input.profileDirectory, "config", "plugins");
  const plugins = yield* readIfPresent(
    fileSystem.readDirectory(pluginsDirectory),
    pluginsDirectory,
  );
  if (plugins !== undefined && plugins.length > 0) {
    const configPath = path.join(input.profileDirectory, "config", "config.json");
    const configInfo = yield* readIfPresent(fileSystem.stat(configPath), configPath);
    if (configInfo?.type === "File" && configInfo.size > BigInt(MAX_SKILL_BYTES)) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: configPath,
      });
    }
    const config =
      configInfo?.type === "File"
        ? yield* readIfPresent(fileSystem.readFileString(configPath), configPath)
        : undefined;
    const preferences = config === undefined ? undefined : decodePluginPreferences(config);
    const pluginPreferences = preferences?._tag === "Some" ? preferences.value.plugins : undefined;
    for (const plugin of plugins.toSorted()) {
      const enabled = pluginPreferences?.[plugin]?.enabled;
      if (enabled === false) continue;
      const pluginDirectory = path.join(pluginsDirectory, plugin);
      const info = yield* readIfPresent(fileSystem.stat(pluginDirectory), pluginDirectory);
      if (info?.type !== "Directory") continue;
      const manifestSkillPaths = yield* readPluginSkillPaths(pluginDirectory, enabled);
      if (manifestSkillPaths === undefined) continue;
      yield* scanDirectory(
        path.join(pluginDirectory, "skills"),
        "user",
        "directory",
        EMPTY_SKILL_FILTER,
        plugin,
      );
      for (const skillPath of manifestSkillPaths) {
        yield* scanDirectory(skillPath, "user", "manifest", EMPTY_SKILL_FILTER, plugin);
      }
    }
  }

  const scanWorkflowDirectory = Effect.fn("scanAntigravityWorkflowDirectory")(function* (
    directory: string,
    scope: string,
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    const info = yield* readIfPresent(fileSystem.stat(directory), directory);
    if (info?.type !== "Directory") return;
    const entries = yield* readIfPresent(fileSystem.readDirectory(directory), directory);
    if (entries === undefined) return;
    if (entries.length > budget.remainingEntries) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: directory,
      });
    }
    budget.remainingEntries -= entries.length;

    for (const entry of entries.toSorted()) {
      if (!entry.toLowerCase().endsWith(".md")) continue;
      const workflowPath = path.join(directory, entry);
      const entryInfo = yield* readIfPresent(fileSystem.stat(workflowPath), workflowPath);
      if (entryInfo?.type !== "File") continue;
      const rawFrontmatter = yield* readWorkflowFrontmatter(workflowPath, budget);
      const parsed =
        rawFrontmatter === undefined ? undefined : parseSkillFrontmatter(rawFrontmatter, entry);
      const name = parsed?.name ?? entry.slice(0, -3);
      if (!name || name !== name.trim() || skillsByName.has(name)) continue;
      skillsByName.set(name, {
        name,
        ...(parsed?.description ? { description: parsed.description } : {}),
        ...(parsed?.userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(parsed?.userInvocable === false ? { userInvocable: false } : {}),
        path: workflowPath,
        scope,
        enabled: true,
        ...(parsed?.userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(parsed?.userInvocable === false ? { userInvocable: false } : {}),
      });
    }
  });

  const workflowRoots = [
    ...projectDirectories.flatMap((directory) =>
      PROJECT_AGENT_DIRS.map((agentDir) => ({
        directory: path.join(directory, agentDir, "workflows"),
        scope: "project",
      })),
    ),
    { directory: path.join(input.userHome, ".gemini", "config", "workflows"), scope: "user" },
  ];
  for (const root of workflowRoots) {
    yield* scanWorkflowDirectory(root.directory, root.scope);
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});

function skillMentionScanSlice(text: string, mentionsFrom = 0): string {
  const start = Math.max(0, Math.min(mentionsFrom, text.length));
  let end = text.length;
  if (text.endsWith(CONTEXT_ENVELOPE_END)) {
    const envelopeStart = text.lastIndexOf(CONTEXT_ENVELOPE_START);
    if (envelopeStart >= start) {
      end = envelopeStart;
    }
  }
  return text.slice(start, end);
}

function hasAntigravitySkillMention(text: string, mentionsFrom = 0): boolean {
  const slice = skillMentionScanSlice(text, mentionsFrom);
  return !slice.matchAll(SKILL_MENTION_PATTERN).next().done;
}

function extractAntigravitySkillMentions(
  text: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  mentionsFrom = 0,
): ReadonlyArray<ServerProviderSkill> {
  const slice = skillMentionScanSlice(text, mentionsFrom);
  const userInvocableSkills = skills.filter(
    (skill) => skill.enabled && skill.userInvocable !== false,
  );
  const byName = new Map<string, ServerProviderSkill>();
  const byDisplayName = new Map<string, ServerProviderSkill>();
  for (const skill of userInvocableSkills) {
    if (!byName.has(skill.name)) {
      byName.set(skill.name, skill);
    }
    const displayName = skill.displayName?.trim();
    if (displayName && displayName !== skill.name && !byDisplayName.has(displayName)) {
      byDisplayName.set(displayName, skill);
    }
  }
  const seen = new Set<string>();
  const matched: Array<ServerProviderSkill> = [];
  for (const match of slice.matchAll(SKILL_MENTION_PATTERN)) {
    const mentioned = match[2] ?? "";
    if (!mentioned) continue;
    const skill = byName.get(mentioned) ?? byDisplayName.get(mentioned);
    if (!skill) continue;
    const key = `${skill.name}\u0000${skill.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(skill);
  }
  return matched;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeInvokedSkillBody(body: string): string {
  return body.replace(/<(?=\/(?:invoked_skills|skill)\b)/gi, "&lt;");
}

interface AntigravityInvokedSkill {
  readonly name: string;
  readonly path: string;
  readonly contents?: string | undefined;
}

/**
 * Antigravity does not expand Harpia's `$skill` chips natively and omits
 * `disable-model-invocation: true` skills from `<skills>`, so invoked skills ride on the turn.
 */
function appendAntigravityInvokedSkills(
  prompt: string,
  skills: ReadonlyArray<AntigravityInvokedSkill>,
): string {
  if (skills.length === 0) return prompt;
  const blocks = skills.map((skill) => {
    const body = skill.contents?.replace(FRONTMATTER_STRIP_PATTERN, "").trim() ?? "";
    const content =
      body.length > 0
        ? escapeInvokedSkillBody(body)
        : `Read the skill instructions at: ${skill.path}`;
    return `<skill name="${escapeXmlAttribute(skill.name)}" path="${escapeXmlAttribute(skill.path)}">\n${content}\n</skill>`;
  });
  return `${prompt}\n\n<invoked_skills>\nThe user explicitly invoked the following skill(s). Follow their instructions directly; use each skill's directory path to resolve any relative scripts, references, or sibling skills.\n\n${blocks.join("\n\n")}\n</invoked_skills>`;
}

const readInvokedSkillContents = Effect.fn("readAntigravityInvokedSkill")(function* (
  skillPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(skillPath).pipe(Effect.orElseSucceed(() => undefined));
  if (info?.type !== "File" || info.size > BigInt(MAX_INVOKED_SKILL_BYTES)) {
    return undefined;
  }
  const chunks = yield* fileSystem
    .stream(skillPath, { bytesToRead: MAX_INVOKED_SKILL_BYTES + 1 })
    .pipe(
      Stream.runCollect,
      Effect.orElseSucceed(() => undefined),
    );
  if (chunks === undefined) return undefined;
  const bytes = Buffer.concat(chunks);
  if (bytes.byteLength > MAX_INVOKED_SKILL_BYTES) return undefined;
  const decoded = Option.liftThrowable((data: Uint8Array) =>
    new TextDecoder("utf-8", { fatal: true }).decode(data),
  )(bytes);
  if (Option.isNone(decoded) || decoded.value.includes("\0")) return undefined;
  return decoded.value;
});

export const resolveAntigravitySkillPrompt = Effect.fn("resolveAntigravitySkillPrompt")(function* (
  prompt: string,
  resolveSkills: () => Effect.Effect<ReadonlyArray<ServerProviderSkill>>,
  mentionsFrom = 0,
): Effect.fn.Return<string, never, FileSystem.FileSystem> {
  if (!hasAntigravitySkillMention(prompt, mentionsFrom)) {
    return prompt;
  }
  const skills = yield* resolveSkills();
  const matched = extractAntigravitySkillMentions(prompt, skills, mentionsFrom);
  if (matched.length === 0) {
    return prompt;
  }
  const invoked = yield* Effect.forEach(matched, (skill) =>
    readInvokedSkillContents(skill.path).pipe(
      Effect.map((contents): AntigravityInvokedSkill => ({
        name: skill.name,
        path: skill.path,
        ...(contents === undefined ? {} : { contents }),
      })),
    ),
  );
  return appendAntigravityInvokedSkills(prompt, invoked);
});
