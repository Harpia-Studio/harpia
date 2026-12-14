import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as AiMemoryService from "../memory/AiMemoryService.ts";
import { expandHomePath } from "../os-jank.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const runWithAiMemory = <A, E>(
  flags: {
    readonly baseDir: Option.Option<string>;
  },
  effect: Effect.Effect<A, E, AiMemoryService.AiMemoryService>,
) =>
  Effect.flatMap(GlobalFlag.LogLevel, (logLevel) =>
    Effect.flatMap(resolveCliAuthConfig(flags, logLevel), (config) => {
      const memoryLayer = AiMemoryService.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
      );
      return effect.pipe(Effect.provide(memoryLayer));
    }),
  );

const statusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription("Show configured AI Memory provider and test its connectivity."),
  Command.withHandler(
    Effect.fn("cli.memory.status")(function* (flags) {
      const { snapshot, connection } = yield* runWithAiMemory(
        flags,
        Effect.gen(function* () {
          const service = yield* AiMemoryService.AiMemoryService;
          const snapshot = yield* service.getSnapshot();
          const connection = yield* service.testConnection();
          return { snapshot, connection };
        }),
      );
      yield* Console.log(
        [
          `Provider: ${snapshot.config.provider}`,
          `CLI binary: ${snapshot.config.cliBinary}`,
          ...(snapshot.config.httpEndpoint ? [`Endpoint: ${snapshot.config.httpEndpoint}`] : []),
          `Default workspace: ${snapshot.config.defaultWorkspace}`,
          `Auto-link: ${snapshot.config.autoLinkEnabled ? "enabled" : "disabled"}`,
          `Connection: ${connection.ok ? "OK" : "FAILED"} - ${connection.message}`,
        ].join("\n"),
      );
    }),
  ),
);

const linkCommand = Command.make("link", {
  ...projectLocationFlags,
  workspaceRoot: Argument.String("workspaceRoot").pipe(
    Argument.withDescription("Workspace or repository path to inspect."),
    Argument.withDefault("."),
  ),
}).pipe(
  Command.withDescription(
    "Resolve the AI Memory workspace/project link for a single or multi-root workspace.",
  ),
  Command.withHandler(
    Effect.fn("cli.memory.link")(function* (flags) {
      const targetRoot = yield* expandHomePath(flags.workspaceRoot);
      const link = yield* runWithAiMemory(
        flags,
        Effect.flatMap(AiMemoryService.AiMemoryService, (service) =>
          service.resolveProjectLink({ workspaceRoot: targetRoot }),
        ),
      );
      const lines = [
        `Root: ${link.workspaceRoot}`,
        `Resolved: ${link.workspace}/${link.project} (source=${link.source})`,
        ...(link.repoLinks.length === 0
          ? []
          : [
              "",
              `Multi-root repositories (${link.repoLinks.length}):`,
              ...link.repoLinks.map(
                (repo) =>
                  `  ${repo.relativePath.padEnd(28)} -> ${repo.workspace}/${repo.project} (${repo.source})`,
              ),
            ]),
      ];
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

const queryCommand = Command.make("query", {
  ...projectLocationFlags,
  query: Argument.String("query").pipe(Argument.withDescription("Search query.")),
  workspace: Flag.String("workspace").pipe(Flag.optional),
  project: Flag.String("project").pipe(Flag.optional),
  global: Flag.Boolean("global").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Search AI Memory pages through the configured provider."),
  Command.withHandler(
    Effect.fn("cli.memory.query")(function* (flags) {
      const result = yield* runWithAiMemory(
        flags,
        Effect.flatMap(AiMemoryService.AiMemoryService, (service) =>
          service.query({
            query: flags.query,
            global: flags.global,
            ...(Option.isSome(flags.workspace) ? { workspace: flags.workspace.value } : {}),
            ...(Option.isSome(flags.project) ? { project: flags.project.value } : {}),
          }),
        ),
      );
      if (result.hits.length === 0) {
        yield* Console.log("No memory hits found.");
        return;
      }
      yield* Console.log(
        result.hits
          .map((hit) => `${hit.path} - ${hit.title}${hit.snippet ? `\n  ${hit.snippet}` : ""}`)
          .join("\n\n"),
      );
    }),
  ),
);

export const memoryCommand = Command.make("memory").pipe(
  Command.withDescription("Inspect and query configured AI Memory (Akita) providers."),
  Command.withSubcommands([statusCommand, linkCommand, queryCommand]),
);
