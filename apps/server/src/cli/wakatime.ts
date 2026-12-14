import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as WakaTimeService from "../wakatime/WakaTimeService.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const runWithWakaTime = <A, E>(
  flags: {
    readonly baseDir: Option.Option<string>;
  },
  effect: Effect.Effect<A, E, WakaTimeService.WakaTimeService>,
) =>
  Effect.flatMap(GlobalFlag.LogLevel, (logLevel) =>
    Effect.flatMap(resolveCliAuthConfig(flags, logLevel), (config) => {
      const wakatimeLayer = WakaTimeService.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
      );
      return effect.pipe(Effect.provide(wakatimeLayer));
    }),
  );

const statusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription("Show WakaTime tracking status, offline queue, and Relay state."),
  Command.withHandler(
    Effect.fn("cli.wakatime.status")(function* (flags) {
      const snapshot = yield* runWithWakaTime(
        flags,
        Effect.flatMap(WakaTimeService.WakaTimeService, (service) => service.getSnapshot()),
      );
      yield* Console.log(`Enabled: ${snapshot.config.enabled ? "yes" : "no"}`);
      yield* Console.log(`API URL: ${snapshot.config.apiUrl}`);
      yield* Console.log(`Auth mode: ${snapshot.config.authMode}`);
      yield* Console.log(`Credential configured: ${snapshot.config.hasCredential ? "yes" : "no"}`);
      yield* Console.log(`Pending offline queue: ${snapshot.status.pendingQueueCount}`);
      yield* Console.log(`Relay mode: ${snapshot.config.relayEnabled ? "enabled" : "disabled"}`);
      if (snapshot.config.priorityProjects.length > 0) {
        yield* Console.log(`Priority projects: ${snapshot.config.priorityProjects.join(" > ")}`);
      }
      if (snapshot.status.activePriorityRule !== null) {
        yield* Console.log(`Active priority lock: ${snapshot.status.activePriorityRule}`);
      }
      if (snapshot.status.suppressedProjects.length > 0) {
        yield* Console.log(`Suppressed projects: ${snapshot.status.suppressedProjects.join(", ")}`);
      }
      if (snapshot.status.activeRelayProject !== null) {
        yield* Console.log(`Active Relay project: ${snapshot.status.activeRelayProject}`);
      }
      if (snapshot.status.todayText !== null) {
        yield* Console.log(`Today: ${snapshot.status.todayText}`);
      }
      if (snapshot.status.lastError !== null) {
        yield* Console.log(`Last error: ${snapshot.status.lastError}`);
      }
    }),
  ),
);

const heartbeatCommand = Command.make("heartbeat", {
  ...projectLocationFlags,
  entity: Argument.String("entity"),
  project: Flag.String("project").pipe(Flag.optional),
  branch: Flag.String("branch").pipe(Flag.optional),
  write: Flag.Boolean("write").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Record a WakaTime heartbeat and flush if online."),
  Command.withHandler(
    Effect.fn("cli.wakatime.heartbeat")(function* (flags) {
      const status = yield* runWithWakaTime(
        flags,
        Effect.flatMap(WakaTimeService.WakaTimeService, (service) =>
          service.recordHeartbeat({
            entity: flags.entity,
            ...(Option.isSome(flags.project) ? { project: flags.project.value } : {}),
            ...(Option.isSome(flags.branch) ? { branch: flags.branch.value } : {}),
            isWrite: flags.write,
          }),
        ),
      );
      yield* Console.log(
        `Heartbeat recorded (pending queue: ${status.pendingQueueCount}${status.activeRelayProject ? `, relay: ${status.activeRelayProject}` : ""})`,
      );
    }),
  ),
);

const flushCommand = Command.make("flush", projectLocationFlags).pipe(
  Command.withDescription("Flush queued offline WakaTime heartbeats."),
  Command.withHandler(
    Effect.fn("cli.wakatime.flush")(function* (flags) {
      const result = yield* runWithWakaTime(
        flags,
        Effect.flatMap(WakaTimeService.WakaTimeService, (service) => service.flushQueue()),
      );
      yield* Console.log(
        `Flushed ${result.sentCount} heartbeat(s); remaining queue: ${result.remainingQueueCount}${result.lastError ? ` (error: ${result.lastError})` : ""}`,
      );
    }),
  ),
);

const todayCommand = Command.make("today", projectLocationFlags).pipe(
  Command.withDescription("Fetch today's coding duration from WakaTime."),
  Command.withHandler(
    Effect.fn("cli.wakatime.today")(function* (flags) {
      const status = yield* runWithWakaTime(
        flags,
        Effect.flatMap(WakaTimeService.WakaTimeService, (service) =>
          service.refreshToday({ force: true }),
        ),
      );
      if (status.todayText !== null) {
        yield* Console.log(`Today: ${status.todayText}`);
      } else if (status.lastError !== null) {
        yield* Console.log(`Error: ${status.lastError}`);
      } else {
        yield* Console.log("WakaTime is disabled or returned no coding time for today.");
      }
    }),
  ),
);

export const wakatimeCommand = Command.make("wakatime").pipe(
  Command.withDescription("Manage WakaTime hour tracking, offline queue, and Relay mode."),
  Command.withSubcommands([statusCommand, heartbeatCommand, flushCommand, todayCommand]),
);
