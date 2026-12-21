import { GlobalRulesTargetId } from "@harpia/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as GlobalRulesService from "../rules/GlobalRulesService.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const runWithGlobalRules = <A, E>(
  flags: {
    readonly baseDir: Option.Option<string>;
  },
  effect: Effect.Effect<A, E, GlobalRulesService.GlobalRulesService>,
) =>
  Effect.flatMap(GlobalFlag.LogLevel, (logLevel) =>
    Effect.flatMap(resolveCliAuthConfig(flags, logLevel), (config) => {
      const rulesLayer = GlobalRulesService.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
      );
      return effect.pipe(Effect.provide(rulesLayer));
    }),
  );

const statusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription(
    "Show the canonical ~/.agents/AGENTS.md source and sync status for every provider target.",
  ),
  Command.withHandler(
    Effect.fn("cli.rules.status")(function* (flags) {
      const snapshot = yield* runWithGlobalRules(
        flags,
        Effect.flatMap(GlobalRulesService.GlobalRulesService, (service) => service.getSnapshot()),
      );
      const lines = [
        `Source: ${snapshot.sourcePath} (${snapshot.sourceExists ? "present" : "missing"})`,
        `Auto-sync on save: ${snapshot.autoSyncOnSave ? "enabled" : "disabled"}`,
        "",
        "Targets:",
        ...snapshot.targets.map(
          (target) =>
            `  [${target.enabled ? "ON " : "OFF"}] ${target.id.padEnd(12)} ${target.status.padEnd(15)} ${target.path}${target.hasBackup ? " (backup available)" : ""}`,
        ),
      ];
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

const showCommand = Command.make("show", projectLocationFlags).pipe(
  Command.withDescription("Print the contents of the canonical ~/.agents/AGENTS.md file."),
  Command.withHandler(
    Effect.fn("cli.rules.show")(function* (flags) {
      const snapshot = yield* runWithGlobalRules(
        flags,
        Effect.flatMap(GlobalRulesService.GlobalRulesService, (service) => service.getSnapshot()),
      );
      yield* Console.log(snapshot.content);
    }),
  ),
);

const syncCommand = Command.make("sync", {
  ...projectLocationFlags,
  target: Flag.Literals("target", GlobalRulesTargetId.literals).pipe(
    Flag.withDescription("Sync only a single provider target."),
    Flag.optional,
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Back up and overwrite targets that were externally modified or are foreign symlinks.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Sync ~/.agents/AGENTS.md to enabled provider rule files."),
  Command.withHandler(
    Effect.fn("cli.rules.sync")(function* (flags) {
      const snapshot = yield* runWithGlobalRules(
        flags,
        Effect.flatMap(GlobalRulesService.GlobalRulesService, (service) =>
          service.syncTargets({
            ...(Option.isSome(flags.target) ? { targetIds: [flags.target.value] } : {}),
            force: flags.force,
          }),
        ),
      );
      const summary = snapshot.targets
        .map((target) => `  ${target.id.padEnd(12)} ${target.status.padEnd(15)} ${target.path}`)
        .join("\n");
      yield* Console.log(`Synced global rules from ${snapshot.sourcePath}:\n${summary}`);
    }),
  ),
);

const restoreCommand = Command.make("restore", {
  ...projectLocationFlags,
  target: Argument.String("target").pipe(
    Argument.withDescription(
      `Provider target to restore from backup (${GlobalRulesTargetId.literals.join(", ")}).`,
    ),
  ),
}).pipe(
  Command.withDescription("Restore a provider rule file from its .harpia-backup snapshot."),
  Command.withHandler(
    Effect.fn("cli.rules.restore")(function* (flags) {
      const targetId = GlobalRulesTargetId.literals.find((item) => item === flags.target);
      if (targetId === undefined) {
        return yield* new CliError.UserError({
          cause: flags.target,
          userMessage: `Unknown target "${flags.target}". Choose one of: ${GlobalRulesTargetId.literals.join(", ")}.`,
        });
      }
      const snapshot = yield* runWithGlobalRules(
        flags,
        Effect.flatMap(GlobalRulesService.GlobalRulesService, (service) =>
          service.restoreBackup({ targetId }),
        ),
      );
      const restored = snapshot.targets.find((item) => item.id === targetId);
      yield* Console.log(`Restored backup for ${targetId} (${restored?.path ?? ""}).`);
    }),
  ),
);

export const rulesCommand = Command.make("rules").pipe(
  Command.withDescription(
    "Inspect, sync, and restore global agent rules (~/.agents/AGENTS.md) across providers.",
  ),
  Command.withSubcommands([statusCommand, showCommand, syncCommand, restoreCommand]),
);
