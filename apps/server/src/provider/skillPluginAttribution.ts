// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous symlink/manifest lookup during provider skill overlay
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous path traversal for plugin/marketplace discovery
import * as NodePath from "node:path";
import type { ServerProviderSkill } from "@harpia/contracts";

export interface SkillPluginAttribution {
  readonly pluginName?: string;
  readonly sourceName?: string;
}

const PLUGIN_MANIFEST_CANDIDATES: ReadonlyArray<ReadonlyArray<string>> = [
  [".claude-plugin", "plugin.json"],
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
];

const MARKETPLACE_MANIFEST_CANDIDATES: ReadonlyArray<ReadonlyArray<string>> = [
  [".claude-plugin", "marketplace.json"],
  [".antigravity-plugin", "marketplace.json"],
];

function readManifestName(
  dir: string,
  candidates: ReadonlyArray<ReadonlyArray<string>>,
  cache: Map<string, string | null | undefined>,
): string | null | undefined {
  for (const segments of candidates) {
    const manifestPath = NodePath.join(dir, ...segments);
    if (cache.has(manifestPath)) {
      const cached = cache.get(manifestPath);
      if (cached !== undefined) return cached ?? NodePath.basename(dir);
      continue;
    }
    if (!NodeFS.existsSync(manifestPath)) {
      cache.set(manifestPath, undefined);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
      const rawName =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).name
          : undefined;
      const name = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : null;
      cache.set(manifestPath, name);
      return name ?? NodePath.basename(dir);
    } catch {
      cache.set(manifestPath, null);
      return NodePath.basename(dir);
    }
  }
  return undefined;
}

function resolveRealSkillDirectory(
  skillPath: string,
  realPathCache: Map<string, string | null>,
): string | null {
  const trimmed = skillPath.trim();
  if (!trimmed || !NodePath.isAbsolute(trimmed)) return null;
  if (realPathCache.has(trimmed)) {
    return realPathCache.get(trimmed) ?? null;
  }
  try {
    const real = NodeFS.realpathSync(trimmed);
    const stat = NodeFS.statSync(real);
    const result = stat.isDirectory() ? real : NodePath.dirname(real);
    realPathCache.set(trimmed, result);
    return result;
  } catch {
    const parent = NodePath.dirname(trimmed);
    if (parent === trimmed) {
      realPathCache.set(trimmed, null);
      return null;
    }
    try {
      const realParent = NodeFS.realpathSync(parent);
      const result = NodeFS.statSync(realParent).isDirectory() ? realParent : null;
      realPathCache.set(trimmed, result);
      return result;
    } catch {
      realPathCache.set(trimmed, null);
      return null;
    }
  }
}

function parsePluginNameFromDisplayName(
  skillName: string,
  displayName: string | undefined,
): string | undefined {
  const trimmedDisplay = displayName?.trim();
  if (!trimmedDisplay) return undefined;
  const suffix = `:${skillName}`;
  if (trimmedDisplay.endsWith(suffix) && trimmedDisplay.length > suffix.length) {
    const prefix = trimmedDisplay.slice(0, -suffix.length).trim();
    return prefix.length > 0 ? prefix : undefined;
  }
  return undefined;
}

function resolveSkillPluginAttributionWithCache(
  skill: Pick<ServerProviderSkill, "name" | "path" | "displayName" | "pluginName" | "sourceName">,
  manifestCache: Map<string, string | null | undefined>,
  realPathCache: Map<string, string | null>,
): SkillPluginAttribution | null {
  if (skill.pluginName && skill.sourceName) {
    return { pluginName: skill.pluginName, sourceName: skill.sourceName };
  }

  let pluginName = skill.pluginName?.trim() || undefined;
  let sourceName = skill.sourceName?.trim() || undefined;

  const skillDir = resolveRealSkillDirectory(skill.path, realPathCache);
  if (skillDir !== null) {
    let pluginDir: string | null = null;
    let current = skillDir;

    // Walk up from the skill dir: <source>/plugins/<plugin>/skills/<skill> is 2 levels below pluginDir.
    for (let depth = 0; depth < 4; depth += 1) {
      const parent = NodePath.dirname(current);
      if (parent === current) break;
      current = parent;

      const manifestPluginName = readManifestName(
        current,
        PLUGIN_MANIFEST_CANDIDATES,
        manifestCache,
      );
      if (manifestPluginName !== undefined) {
        pluginDir = current;
        pluginName ??= manifestPluginName ?? NodePath.basename(current);
        break;
      }

      if (NodePath.basename(current) === "skills") {
        const maybePluginDir = NodePath.dirname(current);
        const maybePluginsDir = NodePath.dirname(maybePluginDir);
        if (maybePluginDir !== current && NodePath.basename(maybePluginsDir) === "plugins") {
          pluginDir = maybePluginDir;
          const manifestAtPlugin = readManifestName(
            maybePluginDir,
            PLUGIN_MANIFEST_CANDIDATES,
            manifestCache,
          );
          pluginName ??= manifestAtPlugin ?? NodePath.basename(maybePluginDir);
          break;
        }
      }
    }

    if (pluginDir !== null && sourceName === undefined) {
      let cursor = pluginDir;
      for (let depth = 0; depth < 3; depth += 1) {
        const parent = NodePath.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;

        const marketplaceName = readManifestName(
          cursor,
          MARKETPLACE_MANIFEST_CANDIDATES,
          manifestCache,
        );
        if (marketplaceName !== undefined) {
          sourceName = marketplaceName ?? NodePath.basename(cursor);
          break;
        }

        if (NodePath.basename(cursor) === "plugins") {
          const repoRoot = NodePath.dirname(cursor);
          if (repoRoot !== cursor) {
            const repoMarketplaceName = readManifestName(
              repoRoot,
              MARKETPLACE_MANIFEST_CANDIDATES,
              manifestCache,
            );
            const fallbackName = NodePath.basename(repoRoot);
            sourceName =
              repoMarketplaceName ?? (fallbackName.startsWith(".") ? undefined : fallbackName);
            break;
          }
        }
      }
    }
  }

  pluginName ??= parsePluginNameFromDisplayName(skill.name, skill.displayName);

  if (
    pluginName !== undefined &&
    sourceName !== undefined &&
    pluginName.toLowerCase() === sourceName.toLowerCase()
  ) {
    sourceName = undefined;
  }

  if (pluginName === undefined && sourceName === undefined) {
    return null;
  }

  return {
    ...(pluginName === undefined ? {} : { pluginName }),
    ...(sourceName === undefined ? {} : { sourceName }),
  };
}

const attributionMemo = new WeakMap<
  ReadonlyArray<ServerProviderSkill>,
  ReadonlyArray<ServerProviderSkill>
>();

export function applySkillsPluginAttribution(
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  if (skills.length === 0) return skills;
  const cached = attributionMemo.get(skills);
  if (cached !== undefined) return cached;
  const manifestCache = new Map<string, string | null | undefined>();
  const realPathCache = new Map<string, string | null>();
  let changed = false;
  const next = skills.map((skill) => {
    const attribution = resolveSkillPluginAttributionWithCache(skill, manifestCache, realPathCache);
    if (attribution === null) return skill;
    const nextPluginName = attribution.pluginName ?? skill.pluginName;
    const nextSourceName = attribution.sourceName ?? skill.sourceName;
    if (nextPluginName === skill.pluginName && nextSourceName === skill.sourceName) {
      return skill;
    }
    changed = true;
    return {
      ...skill,
      ...(nextPluginName === undefined ? {} : { pluginName: nextPluginName }),
      ...(nextSourceName === undefined ? {} : { sourceName: nextSourceName }),
    };
  });
  const result = changed ? next : skills;
  attributionMemo.set(skills, result);
  if (changed) {
    attributionMemo.set(result, result);
  }
  return result;
}
