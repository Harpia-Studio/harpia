import type { ServerSettings, SkillInvocationMode, ThreadToolOverrides } from "@harpia/contracts";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

export type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers"> & {
  readonly skillInvocationModes?: ServerSettings["skillInvocationModes"];
};

export function normalizeSkillKey(name: string): string {
  return name.trim().toLowerCase();
}

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = normalizeSkillKey(name);
  return disabledSkills.some((entry) => normalizeSkillKey(entry) === lowered);
}

export function getSkillInvocationMode(
  modes: Readonly<Record<string, SkillInvocationMode>> | undefined,
  name: string,
): SkillInvocationMode | undefined {
  if (!modes) return undefined;
  const lowered = normalizeSkillKey(name);
  for (const [entry, mode] of Object.entries(modes)) {
    if (normalizeSkillKey(entry) === lowered) return mode;
  }
  return undefined;
}

export function isSkillEffectivelyDisabled(
  tools: Pick<EffectiveTools, "disabledSkills" | "skillInvocationModes">,
  name: string,
): boolean {
  const explicitMode = getSkillInvocationMode(tools.skillInvocationModes, name);
  if (explicitMode !== undefined) {
    return explicitMode === "off";
  }
  return isSkillDisabled(tools.disabledSkills, name);
}

export function resolveEffectiveDisabledSkills(
  tools: Pick<EffectiveTools, "disabledSkills" | "skillInvocationModes">,
): Array<string> {
  const byKey = new Map<string, string>();
  for (const name of tools.disabledSkills) {
    const trimmed = name.trim();
    const key = normalizeSkillKey(trimmed);
    if (!key) continue;
    const explicitMode = getSkillInvocationMode(tools.skillInvocationModes, trimmed);
    if (explicitMode !== undefined && explicitMode !== "off") continue;
    if (!byKey.has(key)) byKey.set(key, trimmed);
  }
  if (tools.skillInvocationModes) {
    for (const [name, mode] of Object.entries(tools.skillInvocationModes)) {
      if (mode !== "off") continue;
      const trimmed = name.trim();
      const key = normalizeSkillKey(trimmed);
      if (!key || getSkillInvocationMode(tools.skillInvocationModes, trimmed) !== "off") continue;
      if (!byKey.has(key)) byKey.set(key, trimmed);
    }
  }
  return [...byKey.values()].sort((left, right) => left.localeCompare(right));
}

export function resolveSlashOnlySkills(
  tools: Pick<EffectiveTools, "disabledSkills" | "skillInvocationModes">,
): Array<string> {
  const modes = tools.skillInvocationModes;
  if (!modes) return [];
  const slashOnly = new Map<string, string>();
  for (const [name, mode] of Object.entries(modes)) {
    if (mode !== "slash_only") continue;
    const key = normalizeSkillKey(name);
    if (!key || getSkillInvocationMode(modes, name) !== "slash_only") continue;
    if (!slashOnly.has(key)) slashOnly.set(key, name.trim());
  }
  return [...slashOnly.values()].sort((left, right) => left.localeCompare(right));
}

/** Whether Harpia itself gives agents a server named `name`, on the environment or in any project. */
export function isHarpiaMcpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether Harpia's agent sessions skip the agent's own server `name`. A server Harpia gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isHarpiaMcpServer(settings, name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = mergeProjectDisabledSkills(
    effective.disabledSkills,
    Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
  );
  if (effective.skillInvocationModes === undefined) {
    return { ...effective, mcpServers, disabledSkills };
  }
  const modes = new Map<string, [string, SkillInvocationMode]>(
    Object.entries(effective.skillInvocationModes).map(([name, mode]) => [
      normalizeSkillKey(name),
      [name, mode],
    ]),
  );
  for (const [name, on] of Object.entries(skills)) {
    const key = normalizeSkillKey(name);
    if (!key) continue;
    const existing = modes.get(key);
    if (!on) {
      modes.set(key, [existing?.[0] ?? name.trim(), "off"]);
    } else if (existing?.[1] === "off") {
      modes.set(key, [existing[0], "auto"]);
    }
  }
  return {
    ...effective,
    mcpServers,
    disabledSkills,
    skillInvocationModes: Object.fromEntries(modes.values()),
  };
}
