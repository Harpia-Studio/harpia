// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture setup on temp dirs
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture path helpers
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import { applyServerSettingsPatch } from "@harpia/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PluginsService from "./PluginsService.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTestEnv(initialSettings: ServerSettings = DEFAULT_SERVER_SETTINGS) {
  const rootDir = makeTempDir("harpia-plugins-svc-");
  const homeDir = NodePath.join(rootDir, "home");
  const stateDir = NodePath.join(rootDir, "state");
  NodeFS.mkdirSync(homeDir, { recursive: true });
  NodeFS.mkdirSync(stateDir, { recursive: true });

  const refreshCalls = { count: 0 };

  const settingsRefLayer = Layer.effect(
    ServerSettingsService,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initialSettings);
      const getSettings = Ref.get(ref);
      const updateSettings = (patch: ServerSettingsPatch) =>
        Ref.updateAndGet(ref, (current) => applyServerSettingsPatch(current, patch));
      return ServerSettingsService.of({
        start: Effect.void,
        ready: Effect.void,
        getSettings,
        updateSettings,
        updateProviderInstance: () => Effect.die("unused"),
        updateProjectMcpServer: () => Effect.die("unused"),
        withSettingsSnapshot: (effect) => Effect.flatMap(getSettings, effect),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.succeed(Stream.empty),
      });
    }),
  );

  const providerRegistryLayer = Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    ProviderRegistry.ProviderRegistry.of({
      getProviders: Effect.succeed([]),
      refresh: Effect.fn("ProviderRegistry.refresh")(() => {
        refreshCalls.count += 1;
        return Effect.succeed([]);
      }),
      refreshInstance: Effect.fn("ProviderRegistry.refreshInstance")(() => Effect.succeed([])),
      reloadSecretsAndRefresh: Effect.fn("ProviderRegistry.reloadSecretsAndRefresh")(() =>
        Effect.succeed([]),
      ),
      rebuildMissingAndRefresh: Effect.succeed([]),
      applySecretAndRefresh: Effect.fn("ProviderRegistry.applySecretAndRefresh")(() =>
        Effect.succeed([]),
      ),
      prepareUpdate: Effect.fn("ProviderRegistry.prepareUpdate")(() => Effect.void),
      refreshAfterUpdate: Effect.fn("ProviderRegistry.refreshAfterUpdate")(() =>
        Effect.succeed([]),
      ),
      refreshWorkspaceSnapshot: Effect.fn("ProviderRegistry.refreshWorkspaceSnapshot")(() =>
        Effect.succeed([]),
      ),
      runtimeModeLimits: Effect.fn("ProviderRegistry.runtimeModeLimits")(() => Effect.succeed([])),
      invalidateModelCaches: Effect.fn("ProviderRegistry.invalidateModelCaches")(() => Effect.void),
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: Effect.fn("ProviderRegistry.refreshUsageLimits")(() => Effect.void),
      getProviderMaintenanceCapabilitiesForInstance: Effect.fn(
        "ProviderRegistry.getProviderMaintenanceCapabilitiesForInstance",
      )(() => Effect.die("unused")),
      setProviderMaintenanceActionState: Effect.fn(
        "ProviderRegistry.setProviderMaintenanceActionState",
      )(() => Effect.succeed([])),
      streamChanges: Stream.empty,
    }),
  );

  const baseLayer = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, {
      stateDir,
    } as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
    Layer.succeed(HostProcess.Platform, "linux"),
    settingsRefLayer,
    providerRegistryLayer,
  );

  const layer = Layer.mergeAll(baseLayer, PluginsService.layer.pipe(Layer.provide(baseLayer)));

  return {
    rootDir,
    homeDir,
    stateDir,
    refreshCalls,
    layer,
    agentsLinkPath: (name: string) => NodePath.join(homeDir, ".agents", "skills", name),
    claudeLinkPath: (name: string) => NodePath.join(homeDir, ".claude", "skills", name),
  };
}

describe("PluginsService", () => {
  it.effect(
    "transitions auto <-> slash_only <-> off and default reset with capability-aware symlinks and disabledSkills sync",
    () =>
      Effect.gen(function* () {
        const env = makeTestEnv();
        yield* Effect.gen(function* () {
          const plugins = yield* PluginsService.PluginsService;
          const settingsSvc = yield* ServerSettingsService;

          yield* plugins.addSkill({
            mode: "create",
            name: "deploy-helper",
            content: [
              "---",
              "name: deploy-helper",
              "description: Deploys production releases safely.",
              "disable-model-invocation: true",
              "---",
              "",
              "# Deploy",
            ].join("\n"),
          });

          // Initial overview reflects frontmatter disable-model-invocation: true -> slash_only.
          const initial = yield* plugins.overview;
          const initialEntry = initial.standaloneSkills.find((s) => s.name === "deploy-helper");
          expect(initialEntry).toMatchObject({
            name: "deploy-helper",
            enabled: true,
            invocationMode: "slash_only",
            frontmatterUserInvocationOnly: true,
            descriptionCharCount: "Deploys production releases safely.".length,
          });
          expect(initial.contextBudget).toEqual({
            autoCharCount: 0,
            autoSkillCount: 0,
            slashOnlySkillCount: 1,
            offSkillCount: 0,
            warningThresholdChars: 8000,
            budgetThresholdChars: 12000,
          });

          // Override to auto: both symlinks exist, contextBudget counts description chars.
          const autoRes = yield* plugins.setSkillMode({
            skillName: "deploy-helper",
            mode: "auto",
          });
          expect(autoRes.mode).toBe("auto");
          expect(NodeFS.existsSync(env.agentsLinkPath("deploy-helper"))).toBe(true);
          expect(NodeFS.existsSync(env.claudeLinkPath("deploy-helper"))).toBe(true);
          expect(autoRes.overview.contextBudget).toEqual({
            autoCharCount: "Deploys production releases safely.".length,
            autoSkillCount: 1,
            slashOnlySkillCount: 0,
            offSkillCount: 0,
            warningThresholdChars: 8000,
            budgetThresholdChars: 12000,
          });
          let currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.skillInvocationModes).toEqual({ "deploy-helper": "auto" });
          expect(currentSettings.disabledSkills).toEqual([]);

          // Switch to slash_only: ~/.agents/skills unlinked, ~/.claude/skills retained.
          const slashRes = yield* plugins.setSkillMode({
            skillName: "deploy-helper",
            mode: "slash_only",
          });
          expect(slashRes.mode).toBe("slash_only");
          expect(NodeFS.existsSync(env.agentsLinkPath("deploy-helper"))).toBe(false);
          expect(NodeFS.existsSync(env.claudeLinkPath("deploy-helper"))).toBe(true);
          expect(slashRes.overview.contextBudget?.autoCharCount).toBe(0);
          expect(slashRes.overview.contextBudget?.slashOnlySkillCount).toBe(1);
          currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.skillInvocationModes).toEqual({ "deploy-helper": "slash_only" });
          expect(currentSettings.disabledSkills).toEqual([]);

          // Switch to off: all symlinks unlinked, added to disabledSkills.
          const offRes = yield* plugins.setSkillMode({
            skillName: "deploy-helper",
            mode: "off",
          });
          expect(offRes.mode).toBe("off");
          expect(NodeFS.existsSync(env.agentsLinkPath("deploy-helper"))).toBe(false);
          expect(NodeFS.existsSync(env.claudeLinkPath("deploy-helper"))).toBe(false);
          expect(offRes.overview.contextBudget?.offSkillCount).toBe(1);
          currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.skillInvocationModes).toEqual({ "deploy-helper": "off" });
          expect(currentSettings.disabledSkills).toEqual(["deploy-helper"]);

          // Reset to default: removes override & disabledSkills, restores frontmatter slash_only.
          const defaultRes = yield* plugins.setSkillMode({
            skillName: "deploy-helper",
            mode: "default",
          });
          expect(defaultRes.mode).toBe("slash_only");
          expect(NodeFS.existsSync(env.agentsLinkPath("deploy-helper"))).toBe(false);
          expect(NodeFS.existsSync(env.claudeLinkPath("deploy-helper"))).toBe(true);
          currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.skillInvocationModes).toEqual({});
          expect(currentSettings.disabledSkills).toEqual([]);

          // Legacy toggleSkill delegates cleanly (false -> off, true -> auto).
          yield* plugins.toggleSkill({ name: "deploy-helper", enabled: false });
          currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.disabledSkills).toEqual(["deploy-helper"]);
          yield* plugins.toggleSkill({ name: "deploy-helper", enabled: true });
          currentSettings = yield* settingsSvc.getSettings;
          expect(currentSettings.disabledSkills).toEqual([]);
          expect(currentSettings.skillInvocationModes).toEqual({ "deploy-helper": "auto" });
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "applies atomic bulk setPluginSkillsMode with one provider refresh and accurate contextBudget",
    () =>
      Effect.gen(function* () {
        const env = makeTestEnv();
        const pluginRepo = makeTempDir("harpia-bulk-plugin-");
        NodeFS.mkdirSync(NodePath.join(pluginRepo, ".claude-plugin"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(pluginRepo, ".claude-plugin", "plugin.json"),
          JSON.stringify({ name: "ops-pack", displayName: "Ops Pack" }),
        );
        const skillOneDir = NodePath.join(pluginRepo, "skills", "skill-one");
        const skillTwoDir = NodePath.join(pluginRepo, "skills", "skill-two");
        NodeFS.mkdirSync(skillOneDir, { recursive: true });
        NodeFS.mkdirSync(skillTwoDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(skillOneDir, "SKILL.md"),
          "---\nname: skill-one\ndescription: First skill description\n---\n\n# One\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(skillTwoDir, "SKILL.md"),
          "---\nname: skill-two\ndescription: Second skill description\ndisable-model-invocation: true\n---\n\n# Two\n",
        );

        yield* Effect.gen(function* () {
          const plugins = yield* PluginsService.PluginsService;
          const settingsSvc = yield* ServerSettingsService;

          const source = yield* plugins.addSource({ urlOrPath: pluginRepo });
          yield* plugins.installPlugin({ sourceId: source.id, pluginName: "ops-pack" });
          // Drain installPlugin's forked provider refresh before measuring bulk update.
          yield* Effect.yieldNow;

          const beforeRefreshCount = env.refreshCalls.count;
          const bulkSlash = yield* plugins.setPluginSkillsMode({
            pluginKey: `${source.id}:ops-pack`,
            mode: "slash_only",
          });
          expect(bulkSlash.updatedCount).toBe(2);
          // forkDetach runs asynchronously; yield once so the single refresh executes.
          yield* Effect.yieldNow;
          expect(env.refreshCalls.count - beforeRefreshCount).toBe(1);
          expect(NodeFS.existsSync(env.agentsLinkPath("skill-one"))).toBe(false);
          expect(NodeFS.existsSync(env.agentsLinkPath("skill-two"))).toBe(false);
          expect(NodeFS.existsSync(env.claudeLinkPath("skill-one"))).toBe(true);
          expect(NodeFS.existsSync(env.claudeLinkPath("skill-two"))).toBe(true);
          expect(bulkSlash.overview.contextBudget).toEqual({
            autoCharCount: 0,
            autoSkillCount: 0,
            slashOnlySkillCount: 2,
            offSkillCount: 0,
            warningThresholdChars: 8000,
            budgetThresholdChars: 12000,
          });

          // Bulk reset to defaults restores skill-one -> auto and skill-two -> slash_only.
          const bulkReset = yield* plugins.setPluginSkillsMode({
            sourceId: source.id,
            pluginName: "ops-pack",
            mode: "default",
          });
          expect(bulkReset.updatedCount).toBe(2);
          expect(NodeFS.existsSync(env.agentsLinkPath("skill-one"))).toBe(true);
          expect(NodeFS.existsSync(env.agentsLinkPath("skill-two"))).toBe(false);
          expect(NodeFS.existsSync(env.claudeLinkPath("skill-two"))).toBe(true);
          expect(bulkReset.overview.contextBudget).toEqual({
            autoCharCount: "First skill description".length,
            autoSkillCount: 1,
            slashOnlySkillCount: 1,
            offSkillCount: 0,
            warningThresholdChars: 8000,
            budgetThresholdChars: 12000,
          });
          const settings = yield* settingsSvc.getSettings;
          expect(settings.skillInvocationModes).toEqual({});
          expect(settings.disabledSkills).toEqual([]);
        }).pipe(Effect.provide(env.layer));
      }),
  );
});
