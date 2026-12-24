import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  classifySkillForSlashMenuSection,
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  dedupeSlashMenuItems,
  findSkillForProviderSlashCommand,
  formatProviderSkillPluginLabel,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  isProviderWorkspaceSnapshotScanning,
  orderSlashMenuItemsForBrowsing,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
  resolveProvidersForCwd,
  scoreProviderSkillQuery,
  splitSlashMenuSections,
} from "./providerSkills.ts";

const provider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [{ name: "global" }],
  skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
  workspaceSnapshots: [
    {
      cwd: "/workspace/project-a",
      checkedAt: "2026-01-01T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/workspace/project-a/SKILL.md", enabled: true }],
    },
  ],
} satisfies ServerProvider;

describe("getProviderSkillsForSlashMenu", () => {
  it("keeps an enabled skill when a disabled duplicate appears first", () => {
    const enabledSkill = {
      name: "babysit-pr",
      path: "/Users/matt/.agents/skills/babysit-pr/SKILL.md",
      enabled: true,
    };
    const skills = [
      {
        name: "babysit-pr",
        path: "/Users/matt/.codex/skills/babysit-pr/SKILL.md",
        enabled: false,
      },
      enabledSkill,
    ];

    expect(getProviderSkillsForSlashMenu(skills, true)).toEqual([enabledSkill]);
  });

  it("keeps slash-only skills selectable and excludes off and agent-only skills", () => {
    const slashOnlySkill = {
      name: "slash-only",
      path: "/skills/slash-only/SKILL.md",
      enabled: true,
      userInvocationOnly: true,
    };
    const offSkill = {
      name: "off-skill",
      path: "/skills/off-skill/SKILL.md",
      enabled: false,
    };
    const agentOnlySkill = {
      name: "agent-only",
      path: "/skills/agent-only/SKILL.md",
      enabled: true,
      userInvocable: false,
    };

    expect(isProviderSkillUserInvocable(slashOnlySkill)).toBe(true);
    expect(isProviderSkillUserInvocable(offSkill)).toBe(false);
    expect(isProviderSkillUserInvocable(agentOnlySkill)).toBe(false);
    expect(getProviderSkillsForSlashMenu([slashOnlySkill, offSkill, agentOnlySkill], true)).toEqual(
      [slashOnlySkill],
    );
  });
});

describe("getProviderSlashCommandsForSlashMenu", () => {
  // Claude Code reports each user-invocable skill both as a skill and as a native command.
  const skills = [
    { name: "pstack:bro", path: "/plugins/pstack/skills/bro/SKILL.md", enabled: true },
  ];
  const slashCommands = [{ name: "pstack:bro", description: "(pstack) bro" }, { name: "compact" }];

  it("hides a skill's same-named command when skills are hidden from the slash menu", () => {
    expect(getProviderSkillsForSlashMenu(skills, false)).toEqual([]);
    expect(
      getProviderSlashCommandsForSlashMenu(
        slashCommands,
        skills,
        ProviderDriverKind.make("claudeAgent"),
        false,
      ),
    ).toEqual([{ name: "compact" }]);
  });

  it("prefers a matching native Antigravity command and keeps the skill as a fallback", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const skill = { name: "review", path: "/review/SKILL.md", enabled: true };
    const command = { name: "Review" };
    const skillItem = { type: "skill", skill };
    const commandItem = { type: "provider-slash-command", command };

    expect(getProviderSlashCommandsForSlashMenu([command], [skill], driver)).toEqual([command]);
    expect(dedupeSlashMenuItems([skillItem, commandItem])).toEqual([commandItem]);
    expect(dedupeSlashMenuItems([skillItem])).toEqual([skillItem]);
    expect(getProviderSlashCommandsForSlashMenu([command], [skill], driver, false)).toEqual([]);
  });
});

describe("workspace provider snapshots", () => {
  it("uses the cwd snapshot after a provider session has populated it", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project", path: "/workspace/project-a/SKILL.md", enabled: true },
    ]);
    expect(resolveProviderSlashCommandsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project" },
    ]);
  });

  it("keeps the machine snapshot before this cwd has a provider snapshot", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-b")).toEqual(provider.skills);
    expect(resolveProviderSlashCommandsForCwd(provider, null)).toEqual(provider.slashCommands);
  });

  it("lists a project's own models only for that project", () => {
    const projectModel = {
      slug: "uni/medium-gpt",
      name: "Medium GPT",
      isCustom: false,
      capabilities: null,
    } satisfies ServerProvider["models"][number];
    const withProjectModels = {
      ...provider,
      workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
        ...snapshot,
        models: [projectModel],
      })),
    } satisfies ServerProvider;
    const providers = [provider, withProjectModels];

    expect(resolveProvidersForCwd(providers, "/workspace/project-a").map((p) => p.models)).toEqual([
      [],
      [projectModel],
    ]);
    expect(resolveProvidersForCwd(providers, "/workspace/project-a")[0]).toBe(provider);
    expect(resolveProvidersForCwd(providers, "/workspace/project-b")).toBe(providers);
  });
});

describe("provider workspace snapshot refresh atom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cwd = "/workspace/project-a";
  const environmentId = EnvironmentId.make("env");
  const withSnapshot = (
    checkedAt: string,
    slashCommandsPending?: boolean,
  ): ReadonlyArray<ServerProvider> => [
    {
      ...provider,
      workspaceSnapshots: [
        {
          ...provider.workspaceSnapshots[0]!,
          checkedAt,
          ...(slashCommandsPending ? { slashCommandsPending } : {}),
        },
      ],
    },
  ];
  const noSnapshot: ReadonlyArray<ServerProvider> = [{ ...provider, workspaceSnapshots: [] }];

  type Response = () =>
    | ReadonlyArray<ServerProvider>
    | null
    | Promise<ReadonlyArray<ServerProvider> | null>;

  function setup(
    initialProviders: ReadonlyArray<ServerProvider>,
    initialResponses?: Response[],
    // The client drops a reply whose provider changed while it was in flight.
    options?: { readonly droppedReplies?: number },
  ) {
    let droppedReplies = options?.droppedReplies ?? 0;
    const providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(initialProviders);
    const responses: Response[] = [...(initialResponses ?? [])];
    const run = vi.fn(() =>
      Effect.promise(async () => (responses.shift() ?? (() => null))()).pipe(
        Effect.flatMap((providers) => {
          if (providers === null) return Effect.fail("offline");
          if (droppedReplies > 0) droppedReplies -= 1;
          else registry.set(providersAtom, providers);
          return Effect.succeed({ providers });
        }),
      ),
    );
    const family = createProviderWorkspaceSnapshotRefreshAtomFamily({
      providers: () => providersAtom,
      refreshProviders: { label: "refresh", run },
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId, instanceId: provider.instanceId, cwd });
    const unmount = registry.mount(atom);
    return { registry, atom, family, providersAtom, responses, run, unmount };
  }

  it("scans a missing snapshot once and skips a repeat inside the TTL", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, family, responses, run, unmount } = setup(noSnapshot);
    // A second composer on the same target shares the scan.
    registry.mount(family({ environmentId, instanceId: provider.instanceId, cwd }))();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { instanceId: provider.instanceId, cwd },
    });
    responses.push(() => withSnapshot("2026-01-01T00:00:00.000Z"));
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not rescan a current snapshot, and rescans once it ages past the TTL", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).not.toHaveBeenCalled();
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("cools down a failed scan, then retries on its own while the scan stays pending", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops retrying after three failed scans until the TTL lapses", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.parse("2026-01-01T00:10:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(4);
    unmount();
  });

  it("reports skills loading while a missing snapshot is scanned, until it arrives", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const scanned = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, providersAtom, unmount } = setup(noSnapshot, [() => scanned]);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    registry.set(providersAtom, scanned);
    await vi.advanceTimersByTimeAsync(0);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });
});

describe("plugin skill labels, search, and browsing sections", () => {
  it("formats source and plugin labels and deduplicates identical names", () => {
    expect(
      formatProviderSkillPluginLabel({
        sourceName: "bidchex-plugins",
        pluginName: "bidchex-deploy",
      }),
    ).toBe("bidchex-plugins · bidchex-deploy");
    expect(
      formatProviderSkillPluginLabel({
        sourceName: "bidchex",
        pluginName: "BidChex",
      }),
    ).toBe("BidChex");
    expect(formatProviderSkillPluginLabel({ pluginName: "git" })).toBe("git");
    expect(formatProviderSkillPluginLabel({})).toBeNull();
  });

  it("matches shadowed provider slash commands back to user-invocable skills", () => {
    const deploySkill = {
      name: "deploy-release",
      path: "/skills/deploy-release/SKILL.md",
      enabled: true,
      pluginName: "bidchex-deploy",
      sourceName: "bidchex-plugins",
    };
    const disabledSkill = {
      name: "hidden-skill",
      path: "/skills/hidden-skill/SKILL.md",
      enabled: false,
    };

    expect(findSkillForProviderSlashCommand("Deploy-Release", [deploySkill, disabledSkill])).toBe(
      deploySkill,
    );
    expect(
      findSkillForProviderSlashCommand("hidden-skill", [deploySkill, disabledSkill]),
    ).toBeUndefined();
  });

  it("matches skills by pluginName and sourceName with name matches ranked ahead of plugin matches", () => {
    const deployRelease = {
      name: "deploy-release",
      path: "/skills/deploy-release/SKILL.md",
      enabled: true,
      pluginName: "bidchex-deploy",
      sourceName: "bidchex-plugins",
      description: "Orchestrate releases",
    };
    const awsLambda = {
      name: "aws-deploy-lambda",
      path: "/skills/aws-deploy-lambda/SKILL.md",
      enabled: true,
      pluginName: "bidchex-deploy",
      sourceName: "bidchex-plugins",
      description: "Deploy lambdas",
    };

    const byPlugin = scoreProviderSkillQuery(awsLambda, "bidchex-deploy");
    const bySource = scoreProviderSkillQuery(awsLambda, "bidchex-plugins");
    const byName = scoreProviderSkillQuery(deployRelease, "deploy");
    const byPluginOnly = scoreProviderSkillQuery(
      {
        name: "git-push-and-watch",
        path: "/skills/git-push-and-watch/SKILL.md",
        enabled: true,
        pluginName: "bidchex-deploy",
        sourceName: "bidchex-plugins",
      },
      "deploy",
    );

    expect(byPlugin).not.toBeNull();
    expect(bySource).not.toBeNull();
    expect(byName).not.toBeNull();
    expect(byPluginOnly).not.toBeNull();
    expect(byName!).toBeLessThan(byPluginOnly!);
  });

  it("orders empty-query slash menu items into Harpia, Provider, Plugin, and Standalone sections", () => {
    type Item =
      | { readonly kind: "harpia"; readonly name: string }
      | { readonly kind: "provider"; readonly name: string }
      | {
          readonly kind: "skill";
          readonly name: string;
          readonly path: string;
          readonly scope?: string;
          readonly pluginName?: string;
          readonly sourceName?: string;
        };

    const items: ReadonlyArray<Item> = [
      { kind: "skill", name: "zeta", path: "/u/zeta/SKILL.md", scope: "user" },
      {
        kind: "skill",
        name: "codify-correction",
        path: "/p/codify/SKILL.md",
        pluginName: "ai-trust-pyramid",
        sourceName: "pster-plugins",
      },
      { kind: "provider", name: "compact" },
      { kind: "harpia", name: "model" },
      {
        kind: "skill",
        name: "deploy-release",
        path: "/b/deploy/SKILL.md",
        pluginName: "bidchex-deploy",
        sourceName: "bidchex-plugins",
      },
      { kind: "skill", name: "local-check", path: "/repo/local/SKILL.md", scope: "project" },
    ];

    const classify = (item: Item) => {
      if (item.kind === "harpia") return { key: "harpia", kind: "harpia" as const };
      if (item.kind === "provider")
        return { key: "provider:antigravity", kind: "provider" as const };
      return classifySkillForSlashMenuSection(item);
    };

    const ordered = orderSlashMenuItemsForBrowsing(items, (item) => ({
      section: classify(item),
      sortName: item.name,
    }));
    const sections = splitSlashMenuSections(ordered, classify);

    expect(sections?.map((section) => section.meta.key)).toEqual([
      "harpia",
      "provider:antigravity",
      "plugin:bidchex-plugins · bidchex-deploy",
      "plugin:pster-plugins · ai-trust-pyramid",
      "standalone:project",
      "standalone:personal",
    ]);
  });
});
