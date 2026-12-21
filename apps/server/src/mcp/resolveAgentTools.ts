import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@harpia/contracts";
import {
  applyThreadToolOverrides,
  isSkillEffectivelyDisabled,
  isHarpiaMcpServer,
  normalizeSkillKey,
  resolveEffectiveDisabledSkills,
  resolveSlashOnlySkills,
} from "@harpia/shared/agentTools";
import { resolveProjectSettings } from "@harpia/shared/projectSettings";

import type {
  McpProviderSessionTools,
  SlashOnlySkillDescriptor,
} from "@harpia/provider-core/server/mcpSession";

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  skillPaths?: ReadonlyMap<string, string>,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
  );
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({ name, transport: server.transport }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server Harpia itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => !isHarpiaMcpServer(settings, name),
  );
  const effectiveDisabledSkills = resolveEffectiveDisabledSkills(effective);
  const slashOnlySkills: SlashOnlySkillDescriptor[] = resolveSlashOnlySkills(effective).map(
    (name) => {
      const path = skillPaths?.get(normalizeSkillKey(name));
      return path === undefined ? { name } : { name, path };
    },
  );
  return agentTools(servers, effectiveDisabledSkills, agentServersOff, slashOnlySkills);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
  slashOnly: ReadonlyArray<SlashOnlySkillDescriptor> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledKeys = new Set(disabledSkills.map(normalizeSkillKey));
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const slashOnlyByKey = new Map<string, SlashOnlySkillDescriptor>();
  for (const descriptor of slashOnly) {
    const trimmedName = descriptor.name.trim();
    const key = normalizeSkillKey(trimmedName);
    if (!key || disabledKeys.has(key)) continue;
    const existing = slashOnlyByKey.get(key);
    if (existing === undefined) {
      slashOnlyByKey.set(
        key,
        descriptor.path === undefined
          ? { name: trimmedName }
          : { name: trimmedName, path: descriptor.path },
      );
    } else if (existing.path === undefined && descriptor.path !== undefined) {
      slashOnlyByKey.set(key, { name: existing.name, path: descriptor.path });
    }
  }
  const slashOnlySkills = [...slashOnlyByKey.values()].toSorted((left, right) =>
    left.name.localeCompare(right.name),
  );
  const fingerprint =
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0 &&
    slashOnlySkills.length === 0
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          ...(slashOnlySkills.length === 0 ? {} : { slashOnlySkills }),
          disabledAgentMcpServers,
        });
  return {
    servers,
    disabledSkills,
    ...(slashOnlySkills.length === 0 ? {} : { slashOnlySkills }),
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since Harpia can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled && !isSkillEffectivelyDisabled(project, skill.name)) continue;
      const key = normalizeSkillKey(skill.name);
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillEffectivelyDisabled(project, skill.name),
        enabled: !isSkillEffectivelyDisabled(effective, skill.name),
      }))
      .toSorted(byName),
  };
}
