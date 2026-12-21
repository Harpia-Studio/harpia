import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@harpia/contracts";
import { isAgentMcpServerOff } from "@harpia/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one Harpia gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name Harpia defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });

  it("resolves slashOnlySkills descriptors and changes fingerprint between auto and slash_only", () => {
    const skillPaths = new Map([
      ["deploy-prod", "/skills/deploy-prod"],
      ["grill-me", "/skills/grill-me"],
    ]);
    const autoSettings: ServerSettings = {
      ...settings,
      skillInvocationModes: { "deploy-prod": "auto" },
    };
    const slashOnlySettings: ServerSettings = {
      ...settings,
      skillInvocationModes: { "deploy-prod": "slash_only" },
    };

    const autoTools = resolveAgentTools(autoSettings, projectId, undefined, skillPaths);
    const slashTools = resolveAgentTools(slashOnlySettings, projectId, undefined, skillPaths);

    expect(autoTools.slashOnlySkills).toBeUndefined();
    expect(slashTools.slashOnlySkills).toEqual([
      { name: "deploy-prod", path: "/skills/deploy-prod" },
    ]);
    expect(slashTools.fingerprint).not.toBe(autoTools.fingerprint);
  });

  it("applies explicit project skillInvocationModes precedence over disabledSkills", () => {
    const skillPaths = new Map([
      ["deploy-prod", "/skills/deploy-prod"],
      ["grill-me", "/skills/grill-me"],
    ]);

    const projectOffSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: [],
      projectSettingsOverrides: {
        [projectId]: { skillInvocationModes: { "deploy-prod": "off" } },
      },
    };
    const offTools = resolveAgentTools(projectOffSettings, projectId, undefined, skillPaths);
    expect(offTools.disabledSkills).toEqual(["deploy-prod"]);
    expect(offTools.slashOnlySkills).toBeUndefined();

    const projectSlashOnlySettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["grill-me"],
      projectSettingsOverrides: {
        [projectId]: { skillInvocationModes: { "grill-me": "slash_only" } },
      },
    };
    const slashOnlyTools = resolveAgentTools(
      projectSlashOnlySettings,
      projectId,
      undefined,
      skillPaths,
    );
    expect(slashOnlyTools.disabledSkills).toEqual([]);
    expect(slashOnlyTools.slashOnlySkills).toEqual([
      { name: "grill-me", path: "/skills/grill-me" },
    ]);

    const listed = listAgentTools({
      settings: projectSlashOnlySettings,
      projectId,
      overrides: undefined,
      providers: [provider(claude, [skill("grill-me", true)])],
    });
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: true, enabled: true },
    ]);
  });

  it("reflects skillInvocationModes off in listAgentTools even when ProviderRegistry overlaid enabled=false", () => {
    const modeOffSettings: ServerSettings = {
      ...settings,
      skillInvocationModes: { Review: "off" },
    };
    const listed = listAgentTools({
      settings: modeOffSettings,
      projectId,
      overrides: undefined,
      providers: [
        provider(claude, [
          skill("Review", false),
          skill("off-in-provider", false),
          skill("active-skill", true),
        ]),
      ],
    });
    expect(listed.skills).toEqual([
      { name: "active-skill", providers: [claude], settingsEnabled: true, enabled: true },
      { name: "Review", providers: [claude], settingsEnabled: false, enabled: false },
    ]);
  });
});
