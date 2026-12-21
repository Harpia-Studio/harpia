import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { isHooksWorkflowsError } from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HooksWorkflowsService from "./HooksWorkflowsService.ts";

const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const runSubprocess = Effect.fn("HooksWorkflowsServiceTest.runSubprocess")(function* (input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.env === undefined ? {} : { env: input.env, extendEnv: true }),
          stdin:
            input.stdin === undefined
              ? "ignore"
              : Stream.make(new TextEncoder().encode(input.stdin)),
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: 3 },
      );
      return { stdout, stderr, exitCode };
    }),
  );
});

const makeTestLayer = (fakeHomeDir: string, platform?: NodeJS.Platform) => {
  const configProviderLayer = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      HARPIA_HOOKS_WORKFLOWS_HOME: fakeHomeDir,
    }),
  );
  const platformLayer =
    platform === undefined ? Layer.empty : Layer.succeed(HostProcess.Platform, platform);
  const serviceLayer = HooksWorkflowsService.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(configProviderLayer),
    Layer.provide(platformLayer),
  );
  return Layer.mergeAll(serviceLayer, NodeCrypto.layer, configProviderLayer, platformLayer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("HooksWorkflowsService", () => {
  it.effect(
    "parses Antigravity matcher & direct-command hooks, rejects args, and enforces direct format on SessionStart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-agy-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "orca-file-protection": {
                  PreToolUse: [
                    {
                      matcher: "*",
                      hooks: [{ type: "command", command: "orca-guard.mjs", timeout: 5 }],
                    },
                  ],
                },
                "ai-memory": {
                  SessionStart: [
                    { type: "command", command: "ai-memory hook --event session-start" },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();

            expect(snap.antigravity.exists).toBe(true);
            expect(snap.antigravity.parseError).toBeNull();
            expect(snap.antigravityGroups).toHaveLength(2);
            expect(snap.hooks).toHaveLength(2);

            const orcaGroup = snap.antigravityGroups.find((g) => g.name === "orca-file-protection");
            expect(orcaGroup?.origin).toBe("system");
            expect(orcaGroup?.systemSource).toBe("orca");

            const sessionHook = snap.hooks.find((h) => h.event === "SessionStart");
            expect(sessionHook?.format).toBe("direct_command");
            expect(sessionHook?.origin).toBe("system");
            expect(sessionHook?.systemSource).toBe("ai-memory");

            // Reject args on Antigravity
            const badArgs = yield* Effect.exit(
              service.upsertHook({
                harness: "antigravity",
                mode: "create",
                groupName: "my-hooks",
                event: "PreToolUse",
                matcher: "edit_file",
                command: "node guard.mjs",
                args: ["--strict"],
              }),
            );
            expect(Exit.isFailure(badArgs)).toBe(true);

            // Create SessionStart user hook -> serialized as direct command with no args key
            const afterCreate = yield* service.upsertHook({
              harness: "antigravity",
              mode: "create",
              groupName: "my-hooks",
              event: "SessionStart",
              command: "node boot.mjs",
              timeout: 15,
            });
            expect(afterCreate.hooks.some((h) => h.groupName === "my-hooks")).toBe(true);

            const rawSaved = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            const savedEntry = rawSaved["my-hooks"]?.SessionStart?.[0];
            expect(savedEntry).toEqual({
              type: "command",
              command: "node boot.mjs",
              timeout: 15,
            });
            expect(savedEntry && "args" in savedEntry).toBe(false);
            expect(savedEntry && "hooks" in savedEntry).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "preserves unrelated Claude settings.json keys (env, plugins) without leaking secrets and omits empty args",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-claude-" });
          const fakeHome = path.join(tempDir, "home");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const settingsPath = path.join(claudeDir, "settings.json");

          // Lenient JSONC with trailing comma and secrets in env
          yield* fs.writeFileString(
            settingsPath,
            `{
  "env": { "SECRET_API_KEY": "super-secret-value" },
  "enabledPlugins": { "gardening@pster-plugins": true },
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node", "args": ["stop-gate.mjs"], "async": true, }
        ]
      }
    ]
  },
}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();

            expect(snap.claude.exists).toBe(true);
            expect(snap.claude.parseError).toBeNull();
            expect(JSON.stringify(snap)).not.toContain("super-secret-value");
            expect(snap.hooks).toHaveLength(1);
            expect(snap.hooks[0]?.args).toEqual(["stop-gate.mjs"]);

            // Add a user hook with empty args -> args omitted on write, env preserved
            const updated = yield* service.upsertHook({
              harness: "claude",
              mode: "create",
              event: "PreToolUse",
              matcher: "Write|Edit",
              command: "node check.mjs",
              args: [],
              timeout: 10,
              expectedRevision: snap.claude.revision,
            });
            expect(updated.hooks).toHaveLength(2);

            const savedRaw = decodeUnknownJson(yield* fs.readFileString(settingsPath)) as Record<
              string,
              unknown
            >;
            expect((savedRaw.env as Record<string, string>).SECRET_API_KEY).toBe(
              "super-secret-value",
            );
            expect(savedRaw.enabledPlugins).toEqual({ "gardening@pster-plugins": true });

            const hooksObj = savedRaw.hooks as Record<
              string,
              Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
            >;
            const newHookObj = hooksObj.PreToolUse?.[0]?.hooks?.[0];
            expect(newHookObj).toEqual({
              type: "command",
              command: "node check.mjs",
              timeout: 10,
            });
            expect(newHookObj && "args" in newHookObj).toBe(false);

            // Stale revision rejected with conflict
            const stale = yield* Effect.exit(
              service.upsertHook({
                harness: "claude",
                mode: "create",
                event: "Stop",
                command: "echo hi",
                expectedRevision: snap.claude.revision,
              }),
            );
            expect(Exit.isFailure(stale)).toBe(true);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "protects system hooks unless confirmSystem=true, toggles via hooks.disabled.json, and keeps empty hooks.json as {}",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-toggle-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const disabledPath = path.join(agyConfigDir, "hooks.disabled.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "orca-status": {
                  Stop: [{ type: "command", command: "orca.sh", customMeta: "keep-me" }],
                },
                gardening: {
                  Stop: [{ type: "command", command: "node verify.mjs", timeout: 30 }],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // System hook disable rejected without confirmSystem
            const denied = yield* Effect.exit(
              service.toggleAntigravityGroup({ groupName: "orca-status", enabled: false }),
            );
            expect(Exit.isFailure(denied)).toBe(true);

            // User hook disable succeeds and moves to hooks.disabled.json
            const afterDisable = yield* service.toggleAntigravityGroup({
              groupName: "gardening",
              enabled: false,
            });
            const gardeningGroup = afterDisable.antigravityGroups.find(
              (g) => g.name === "gardening",
            );
            expect(gardeningGroup?.enabled).toBe(false);
            expect(yield* fs.exists(disabledPath)).toBe(true);

            // Re-enable moves it back cleanly
            const afterEnable = yield* service.toggleAntigravityGroup({
              groupName: "gardening",
              enabled: true,
            });
            expect(afterEnable.antigravityGroups.find((g) => g.name === "gardening")?.enabled).toBe(
              true,
            );

            // System hook disable with confirmSystem=true succeeds and preserves unknown keys
            yield* service.toggleAntigravityGroup({
              groupName: "orca-status",
              enabled: false,
              confirmSystem: true,
            });
            const disabledRaw = decodeUnknownJson(yield* fs.readFileString(disabledPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            expect(disabledRaw["orca-status"]?.Stop?.[0]?.customMeta).toBe("keep-me");

            // Deleting last active group leaves hooks.json on disk as {}
            yield* service.deleteHook({
              harness: "antigravity",
              groupName: "gardening",
              deleteWholeGroup: true,
            });
            expect(yield* fs.exists(hooksPath)).toBe(true);
            expect((yield* fs.readFileString(hooksPath)).trim()).toBe("{}");
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "supports workflow CRUD, extracts docstring descriptions, and blocks path traversal and escaping symlinks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-wf-" });
          const fakeHome = path.join(tempDir, "home");
          const wfDir = path.join(fakeHome, ".agents", "workflows");
          yield* fs.makeDirectory(wfDir, { recursive: true });

          const outsideFile = path.join(tempDir, "secret.py");
          yield* fs.writeFileString(outsideFile, "# secret outside workflows\n");
          yield* fs.symlink(outsideFile, path.join(wfDir, "escape.py"));

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Escaping symlink is excluded from list and rejected on read
            const initial = yield* service.getSnapshot();
            expect(initial.workflows).toHaveLength(0);

            const readEscape = yield* Effect.exit(service.readWorkflow({ name: "escape.py" }));
            expect(Exit.isFailure(readEscape)).toBe(true);

            // Invalid filenames rejected
            for (const bad of ["../evil.py", "sub/a.py", ".hidden.py", "script.sh"]) {
              const res = yield* Effect.exit(
                service.saveWorkflow({ name: bad, content: "# nope\n" }),
              );
              expect(Exit.isFailure(res)).toBe(true);
            }

            // Save, list, read, delete valid workflow
            const saved = yield* service.saveWorkflow({
              name: "review-3x.py",
              content: '"""3-round fresh-context review workflow."""\nprint("ok")\n',
            });
            expect(saved.workflows).toHaveLength(1);
            expect(saved.workflows[0]?.name).toBe("review-3x.py");
            expect(saved.workflows[0]?.description).toBe("3-round fresh-context review workflow.");

            const doc = yield* service.readWorkflow({ name: "review-3x.py" });
            expect(doc.content).toContain('print("ok")');

            const afterDelete = yield* service.deleteWorkflow({ name: "review-3x.py" });
            expect(afterDelete.workflows).toHaveLength(0);

            // Dangling symlink pointing outside workflowsDir is rejected on saveWorkflow
            const outsideNewFile = path.join(tempDir, "nested-escape", "pwned.py");
            yield* fs.symlink(outsideNewFile, path.join(wfDir, "dangling.py"));
            const saveDangling = yield* Effect.exit(
              service.saveWorkflow({ name: "dangling.py", content: "# should not escape\n" }),
            );
            expect(Exit.isFailure(saveDangling)).toBe(true);
            if (Exit.isFailure(saveDangling)) {
              const err = Option.getOrNull(Cause.findErrorOption(saveDangling.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
            }
            expect(yield* fs.exists(outsideNewFile)).toBe(false);

            // Directory with a .py name is rejected on readWorkflow
            yield* fs.makeDirectory(path.join(wfDir, "dir.py"));
            const readDir = yield* Effect.exit(service.readWorkflow({ name: "dir.py" }));
            expect(Exit.isFailure(readDir)).toBe(true);
            if (Exit.isFailure(readDir)) {
              const err = Option.getOrNull(Cause.findErrorOption(readDir.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
            }
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("classifies and protects Claude system hooks when the system marker is in args", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-claude-args-" });
        const fakeHome = path.join(tempDir, "home");
        const claudeDir = path.join(fakeHome, ".claude");
        yield* fs.makeDirectory(claudeDir, { recursive: true });
        const settingsPath = path.join(claudeDir, "settings.json");

        yield* fs.writeFileString(
          settingsPath,
          `${JSON.stringify(
            {
              hooks: {
                PreToolUse: [
                  {
                    matcher: "Edit|Write",
                    hooks: [
                      {
                        type: "command",
                        command: "node",
                        args: ["/home/user/.orca/agent-hooks/orca-file-protection.mjs"],
                      },
                    ],
                  },
                ],
              },
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const service = yield* HooksWorkflowsService.HooksWorkflowsService;
          const snap = yield* service.getSnapshot();
          expect(snap.hooks).toHaveLength(1);
          expect(snap.hooks[0]?.origin).toBe("system");
          expect(snap.hooks[0]?.systemSource).toBe("orca");

          // Update without confirmSystem is blocked
          const deniedUpdate = yield* Effect.exit(
            service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "echo",
              args: ["replaced"],
            }),
          );
          expect(Exit.isFailure(deniedUpdate)).toBe(true);
          if (Exit.isFailure(deniedUpdate)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedUpdate.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }

          // Delete without confirmSystem is blocked
          const deniedDelete = yield* Effect.exit(
            service.deleteHook({
              harness: "claude",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
            }),
          );
          expect(Exit.isFailure(deniedDelete)).toBe(true);
          if (Exit.isFailure(deniedDelete)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedDelete.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }

          // Create with system marker in args without confirmSystem is blocked
          const deniedCreate = yield* Effect.exit(
            service.upsertHook({
              harness: "claude",
              mode: "create",
              event: "Stop",
              command: "npx",
              args: ["ai-memory", "hook"],
            }),
          );
          expect(Exit.isFailure(deniedCreate)).toBe(true);
          if (Exit.isFailure(deniedCreate)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedCreate.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }
        }).pipe(Effect.provide(makeTestLayer(fakeHome)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect(
    "rejects non-integer Antigravity subHookIndex and re-enables groups with inline enabled: false",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-agy-edge-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const disabledPath = path.join(agyConfigDir, "hooks.disabled.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "my-hooks": {
                  PreToolUse: [
                    {
                      matcher: "*",
                      hooks: [{ type: "command", command: "node a.mjs" }],
                    },
                  ],
                },
                "inline-disabled": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node b.mjs" }],
                },
                "orca-inline-disabled": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node orca.mjs" }],
                },
              },
              null,
              2,
            )}\n`,
          );
          yield* fs.writeFileString(
            disabledPath,
            `${JSON.stringify(
              {
                "disabled-with-inline": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node c.mjs" }],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Fractional and NaN subHookIndex are rejected without deleting the hook
            for (const badSubIndex of [0.5, Number.NaN]) {
              const badDelete = yield* Effect.exit(
                service.deleteHook({
                  harness: "antigravity",
                  groupName: "my-hooks",
                  event: "PreToolUse",
                  entryIndex: 0,
                  subHookIndex: badSubIndex,
                }),
              );
              expect(Exit.isFailure(badDelete)).toBe(true);
              if (Exit.isFailure(badDelete)) {
                const err = Option.getOrNull(Cause.findErrorOption(badDelete.cause));
                expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
              }

              const badUpdate = yield* Effect.exit(
                service.upsertHook({
                  harness: "antigravity",
                  mode: "update",
                  groupName: "my-hooks",
                  event: "PreToolUse",
                  entryIndex: 0,
                  subHookIndex: badSubIndex,
                  command: "node changed.mjs",
                }),
              );
              expect(Exit.isFailure(badUpdate)).toBe(true);
              if (Exit.isFailure(badUpdate)) {
                const err = Option.getOrNull(Cause.findErrorOption(badUpdate.cause));
                expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
              }
            }
            const stillThere = yield* service.getSnapshot();
            expect(stillThere.hooks.some((h) => h.groupName === "my-hooks")).toBe(true);

            // Re-enabling inline-disabled user group clears inline enabled: false
            const afterInlineEnable = yield* service.toggleAntigravityGroup({
              groupName: "inline-disabled",
              enabled: true,
            });
            expect(
              afterInlineEnable.antigravityGroups.find((g) => g.name === "inline-disabled")
                ?.enabled,
            ).toBe(true);

            // Re-enabling inline-disabled system group enforces confirmSystem
            const deniedSysEnable = yield* Effect.exit(
              service.toggleAntigravityGroup({
                groupName: "orca-inline-disabled",
                enabled: true,
              }),
            );
            expect(Exit.isFailure(deniedSysEnable)).toBe(true);
            if (Exit.isFailure(deniedSysEnable)) {
              const err = Option.getOrNull(Cause.findErrorOption(deniedSysEnable.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
            }
            const allowedSysEnable = yield* service.toggleAntigravityGroup({
              groupName: "orca-inline-disabled",
              enabled: true,
              confirmSystem: true,
            });
            expect(
              allowedSysEnable.antigravityGroups.find((g) => g.name === "orca-inline-disabled")
                ?.enabled,
            ).toBe(true);

            // Restoring from hooks.disabled.json also strips inline enabled: false
            const afterRestore = yield* service.toggleAntigravityGroup({
              groupName: "disabled-with-inline",
              enabled: true,
            });
            expect(
              afterRestore.antigravityGroups.find((g) => g.name === "disabled-with-inline")
                ?.enabled,
            ).toBe(true);
            const activeRaw = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, unknown>
            >;
            expect("enabled" in (activeRaw["disabled-with-inline"] ?? {})).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "preserves omitted optional fields on partial update and clears them when explicitly set to null/empty",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-partial-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const settingsPath = path.join(claudeDir, "settings.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "my-hooks": {
                  SessionStart: [{ type: "command", command: "node boot.mjs", timeout: 25 }],
                },
              },
              null,
              2,
            )}\n`,
          );
          yield* fs.writeFileString(
            settingsPath,
            `${JSON.stringify(
              {
                hooks: {
                  PreToolUse: [
                    {
                      matcher: "Edit",
                      hooks: [
                        {
                          type: "command",
                          command: "node",
                          args: ["script.mjs", "--flag"],
                          timeout: 15,
                          onFailure: "ignore",
                          if: "tool == 'Edit'",
                        },
                      ],
                    },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Partial Antigravity update omitting timeout preserves existing timeout
            yield* service.upsertHook({
              harness: "antigravity",
              mode: "update",
              groupName: "my-hooks",
              event: "SessionStart",
              entryIndex: 0,
              command: "node boot-v2.mjs",
            });
            const agyAfterPartial = decodeUnknownJson(
              yield* fs.readFileString(hooksPath),
            ) as Record<string, Record<string, Array<Record<string, unknown>>>>;
            expect(agyAfterPartial["my-hooks"]?.SessionStart?.[0]).toEqual({
              type: "command",
              command: "node boot-v2.mjs",
              timeout: 25,
            });

            // Explicit null clears Antigravity timeout
            yield* service.upsertHook({
              harness: "antigravity",
              mode: "update",
              groupName: "my-hooks",
              event: "SessionStart",
              entryIndex: 0,
              command: "node boot-v2.mjs",
              timeout: null,
            });
            const agyAfterClear = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            expect(agyAfterClear["my-hooks"]?.SessionStart?.[0]).toEqual({
              type: "command",
              command: "node boot-v2.mjs",
            });

            // Partial Claude update omitting args, onFailure, conditionIf preserves them
            yield* service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "node",
              timeout: 30,
            });
            const claudeAfterPartial = decodeUnknownJson(
              yield* fs.readFileString(settingsPath),
            ) as {
              hooks: Record<
                string,
                Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
              >;
            };
            expect(claudeAfterPartial.hooks.PreToolUse?.[0]?.hooks?.[0]).toEqual({
              type: "command",
              command: "node",
              args: ["script.mjs", "--flag"],
              timeout: 30,
              onFailure: "ignore",
              if: "tool == 'Edit'",
            });

            // Explicit [] / null / "" clears Claude optional fields
            yield* service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "node check.mjs",
              args: [],
              timeout: null,
              onFailure: "",
              conditionIf: null,
            });
            const claudeAfterClear = decodeUnknownJson(yield* fs.readFileString(settingsPath)) as {
              hooks: Record<
                string,
                Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
              >;
            };
            expect(claudeAfterClear.hooks.PreToolUse?.[0]?.hooks?.[0]).toEqual({
              type: "command",
              command: "node check.mjs",
            });
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "classifies Windows backslash paths as system hooks and enforces confirmSystem protection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          expect(
            HooksWorkflowsService.classifyClaudeOrigin("node", [
              "C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs",
            ]),
          ).toEqual({ origin: "system", systemSource: "orca" });

          expect(
            HooksWorkflowsService.classifyClaudeOrigin(
              "C:\\Users\\alice\\.harpia\\hooks\\guard.mjs",
            ),
          ).toEqual({ origin: "system", systemSource: "harpia" });

          expect(
            HooksWorkflowsService.classifyAntigravityOrigin("custom-group", [
              "node C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs",
            ]),
          ).toEqual({ origin: "system", systemSource: "orca" });

          expect(
            HooksWorkflowsService.classifyAntigravityOrigin("custom-group", [
              "C:\\Users\\alice\\.harpia\\scripts\\check.exe",
            ]),
          ).toEqual({ origin: "system", systemSource: "harpia" });

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-win-" });
          const fakeHome = path.join(tempDir, "home");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const settingsPath = path.join(claudeDir, "settings.json");

          yield* fs.writeFileString(
            settingsPath,
            `${JSON.stringify(
              {
                hooks: {
                  Stop: [
                    {
                      hooks: [
                        {
                          type: "command",
                          command: "node",
                          args: ["C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs"],
                        },
                      ],
                    },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();
            expect(snap.hooks).toHaveLength(1);
            expect(snap.hooks[0]?.origin).toBe("system");
            expect(snap.hooks[0]?.systemSource).toBe("orca");

            const blockedDelete = yield* Effect.exit(
              service.deleteHook({
                harness: "claude",
                event: "Stop",
                entryIndex: 0,
                subHookIndex: 0,
                confirmSystem: false,
              }),
            );
            expect(Exit.isFailure(blockedDelete)).toBe(true);
            if (Exit.isFailure(blockedDelete)) {
              const failure = Cause.findErrorOption(blockedDelete.cause);
              expect(Option.isSome(failure)).toBe(true);
              if (Option.isSome(failure) && isHooksWorkflowsError(failure.value)) {
                expect(failure.value.code).toBe("system_hook_protected");
              }
            }
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "installs, toggles, updates, and uninstalls Harpia built-in guardrails across Antigravity and Claude Code while preserving custom hooks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-builtin-guards-" });
          const fakeHome = path.join(tempDir, "home");
          const agyDir = path.join(fakeHome, ".gemini", "config");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(agyDir, { recursive: true });
          yield* fs.makeDirectory(claudeDir, { recursive: true });

          // Seed existing custom user hooks on both harnesses to verify non-destructive merge.
          yield* fs.writeFileString(
            path.join(agyDir, "hooks.json"),
            `${JSON.stringify(
              {
                "custom-user": {
                  Stop: [{ type: "command", command: "echo custom-agy" }],
                },
              },
              null,
              2,
            )}\n`,
          );
          yield* fs.writeFileString(
            path.join(claudeDir, "settings.json"),
            `${JSON.stringify(
              {
                hooks: {
                  PreToolUse: [
                    {
                      matcher: "Bash",
                      hooks: [{ type: "command", command: "echo custom-claude" }],
                    },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const initial = yield* service.getSnapshot();
            expect(initial.builtinGuardrails.runnerInstalled).toBe(false);
            expect(initial.builtinGuardrails.antigravity.installed).toBe(false);
            expect(initial.builtinGuardrails.claude.installed).toBe(false);
            expect(initial.builtinGuardrails.guards).toEqual({
              secretShield: true,
              mainCheckout: true,
              testTamper: true,
              stopGate: false,
            });

            // Toggling a guard while uninstalled only persists guardrails.json (does not install hooks).
            const preInstallUpdate = yield* service.syncBuiltinGuards({
              action: "update",
              guards: { testTamper: false },
            });
            expect(preInstallUpdate.builtinGuardrails.guards.testTamper).toBe(false);
            expect(preInstallUpdate.builtinGuardrails.runnerInstalled).toBe(false);
            expect(preInstallUpdate.builtinGuardrails.antigravity.installed).toBe(false);
            expect(preInstallUpdate.builtinGuardrails.claude.installed).toBe(false);

            // Restore testTamper before installing so we assert default install behavior.
            yield* service.syncBuiltinGuards({
              action: "update",
              guards: { testTamper: true },
            });

            // Install idempotently twice -> no duplicates, both harnesses active & up-to-date.
            yield* service.syncBuiltinGuards({ action: "install" });
            const installed = yield* service.syncBuiltinGuards({ action: "install" });

            expect(installed.builtinGuardrails.runnerInstalled).toBe(true);
            expect(installed.builtinGuardrails.runnerUpToDate).toBe(true);
            expect(installed.builtinGuardrails.antigravity).toEqual({
              installed: true,
              upToDate: true,
            });
            expect(installed.builtinGuardrails.claude).toEqual({
              installed: true,
              upToDate: true,
            });
            expect(installed.builtinGuardrails.guards).toEqual({
              secretShield: true,
              mainCheckout: true,
              testTamper: true,
              stopGate: false,
            });

            // Harpia group is classified as protected system hook (origin: system, systemSource: harpia).
            const harpiaGroup = installed.antigravityGroups.find(
              (g) => g.name === "harpia-guardrails",
            );
            expect(harpiaGroup?.origin).toBe("system");
            expect(harpiaGroup?.systemSource).toBe("harpia");
            expect(harpiaGroup?.hookCount).toBe(2);

            const harpiaClaudeHooks = installed.hooks.filter(
              (h) => h.harness === "claude" && h.systemSource === "harpia",
            );
            expect(harpiaClaudeHooks).toHaveLength(2);
            expect(
              installed.hooks.some(
                (h) => h.harness === "claude" && h.command === "echo custom-claude",
              ),
            ).toBe(true);
            expect(installed.antigravityGroups.some((g) => g.name === "custom-user")).toBe(true);

            // Toggle one guard off -> config updated, hooks stay installed.
            const updated = yield* service.syncBuiltinGuards({
              action: "update",
              guards: { testTamper: false },
            });
            expect(updated.builtinGuardrails.guards.testTamper).toBe(false);
            expect(updated.builtinGuardrails.guards.secretShield).toBe(true);
            expect(updated.builtinGuardrails.claude.installed).toBe(true);

            // Disabling the Antigravity group then toggling a guard preserves the disabled harness.
            yield* service.toggleAntigravityGroup({
              groupName: "harpia-guardrails",
              enabled: false,
              confirmSystem: true,
            });
            const afterPartialUpdate = yield* service.syncBuiltinGuards({
              action: "update",
              guards: { stopGate: true },
            });
            expect(afterPartialUpdate.builtinGuardrails.guards.stopGate).toBe(true);
            expect(afterPartialUpdate.builtinGuardrails.antigravity.installed).toBe(false);
            expect(
              afterPartialUpdate.antigravityGroups.find((g) => g.name === "harpia-guardrails")
                ?.enabled,
            ).toBe(false);
            expect(afterPartialUpdate.builtinGuardrails.claude.installed).toBe(true);

            // Corrupted guardrails.json marks runnerUpToDate=false so Settings exposes the repair action.
            yield* fs.writeFileString(installed.builtinGuardrails.configPath, "{broken json");
            const corruptSnap = yield* service.getSnapshot();
            expect(corruptSnap.builtinGuardrails.runnerUpToDate).toBe(false);
            const repairedSnap = yield* service.syncBuiltinGuards({ action: "install" });
            expect(repairedSnap.builtinGuardrails.runnerUpToDate).toBe(true);
            expect(repairedSnap.builtinGuardrails.antigravity.installed).toBe(true);

            // Disabling all 4 guards cleanly unregisters both harnesses while keeping custom hooks.
            const allOff = yield* service.syncBuiltinGuards({
              action: "update",
              guards: {
                secretShield: false,
                mainCheckout: false,
                testTamper: false,
                stopGate: false,
              },
            });
            expect(allOff.builtinGuardrails.antigravity.installed).toBe(false);
            expect(allOff.builtinGuardrails.claude.installed).toBe(false);
            expect(
              allOff.hooks.some(
                (h) => h.harness === "claude" && h.command === "echo custom-claude",
              ),
            ).toBe(true);
            expect(allOff.antigravityGroups.some((g) => g.name === "custom-user")).toBe(true);

            // Calling install after disabling all guards resets to defaults and activates both harnesses.
            const reinstalled = yield* service.syncBuiltinGuards({ action: "install" });
            expect(reinstalled.builtinGuardrails.antigravity).toEqual({
              installed: true,
              upToDate: true,
            });
            expect(reinstalled.builtinGuardrails.claude).toEqual({
              installed: true,
              upToDate: true,
            });
            expect(reinstalled.builtinGuardrails.guards).toEqual({
              secretShield: true,
              mainCheckout: true,
              testTamper: true,
              stopGate: false,
            });

            const uninstalled = yield* service.syncBuiltinGuards({ action: "uninstall" });
            expect(uninstalled.builtinGuardrails.antigravity.installed).toBe(false);
            expect(uninstalled.builtinGuardrails.claude.installed).toBe(false);
            expect(
              uninstalled.hooks.some(
                (h) => h.harness === "claude" && h.command === "echo custom-claude",
              ),
            ).toBe(true);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "quotes Antigravity guard runner commands safely on POSIX ($ / backticks / quotes) and Windows (forward slashes, no doubled backslashes)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-guard-quote-" });
          const posixHome = path.join(tempDir, "home-$USER-`id`-o'brien");
          yield* fs.makeDirectory(posixHome, { recursive: true });

          const posixSnap = yield* Effect.flatMap(
            HooksWorkflowsService.HooksWorkflowsService,
            (svc) => svc.syncBuiltinGuards({ action: "install" }),
          ).pipe(Effect.provide(makeTestLayer(posixHome, "linux")));
          const posixPreHook = posixSnap.hooks.find(
            (h) =>
              h.harness === "antigravity" &&
              h.groupName === "harpia-guardrails" &&
              h.event === "PreToolUse",
          );
          expect(posixPreHook?.command).toContain("o'\\''brien");
          expect(posixPreHook?.command.startsWith("node '")).toBe(true);
          expect(posixSnap.builtinGuardrails.antigravity.upToDate).toBe(true);

          const winHome = path.join(tempDir, "win-home");
          yield* fs.makeDirectory(winHome, { recursive: true });
          const winSnap = yield* Effect.flatMap(
            HooksWorkflowsService.HooksWorkflowsService,
            (svc) => svc.syncBuiltinGuards({ action: "install" }),
          ).pipe(Effect.provide(makeTestLayer(winHome, "win32")));
          const winPreHook = winSnap.hooks.find(
            (h) =>
              h.harness === "antigravity" &&
              h.groupName === "harpia-guardrails" &&
              h.event === "PreToolUse",
          );
          expect(winPreHook?.command.startsWith('node "')).toBe(true);
          expect(winPreHook?.command).not.toContain("\\\\");
          expect(winSnap.builtinGuardrails.antigravity.upToDate).toBe(true);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "executes generated harpia-guard-runner.mjs and env-keys.mjs across Claude Code and Antigravity for all 4 built-in guards",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-guard-exec-" });
          const fakeHome = path.join(tempDir, "home");
          const repoDir = path.join(tempDir, "repo");
          const worktreeDir = path.join(tempDir, "repo-wt");
          yield* fs.makeDirectory(repoDir, { recursive: true });

          const snap = yield* Effect.flatMap(HooksWorkflowsService.HooksWorkflowsService, (svc) =>
            svc.syncBuiltinGuards({ action: "install" }),
          ).pipe(Effect.provide(makeTestLayer(fakeHome)));
          const { runnerPath, envKeysPath, configPath } = snap.builtinGuardrails;

          const runGuard = (
            harness: "claude" | "antigravity",
            event: "PreToolUse" | "Stop",
            payload: unknown,
            env?: Readonly<Record<string, string>>,
          ) =>
            runSubprocess({
              command: "node",
              args: [runnerPath, "--harness", harness, "--event", event],
              cwd: repoDir,
              stdin: JSON.stringify(payload),
              env: { HARPIA_GUARDRAILS_CONFIG: configPath, ...env },
            });

          // Initialize a real git repo on `main` plus a linked worktree on `feat/test`.
          const gitEnv = {
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          };
          yield* runSubprocess({ command: "git", args: ["init", "-b", "main"], cwd: repoDir });
          yield* fs.writeFileString(path.join(repoDir, "app.ts"), "export const x = 1;\n");
          yield* fs.writeFileString(
            path.join(repoDir, "app.test.ts"),
            'test("ok", () => expect(1).toBe(1));\n',
          );
          yield* fs.writeFileString(
            path.join(repoDir, ".env"),
            "SECRET_TOKEN=super-secret-value-123\nEMPTY_KEY=\n",
          );
          yield* fs.writeFileString(
            path.join(repoDir, ".env.example"),
            "SECRET_TOKEN=\nMISSING_KEY=\n",
          );
          yield* runSubprocess({
            command: "git",
            args: ["add", "app.ts", "app.test.ts", ".env.example"],
            cwd: repoDir,
          });
          yield* runSubprocess({
            command: "git",
            args: ["commit", "-m", "init"],
            cwd: repoDir,
            env: gitEnv,
          });
          yield* runSubprocess({
            command: "git",
            args: ["worktree", "add", "-b", "feat/test", worktreeDir],
            cwd: repoDir,
          });

          // 1. Secret Shield: blocks .env Read, SSH key Read, cat .env, source+echo; allows .env.example & env-keys.mjs.
          const denyEnvReadClaude = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Read",
            tool_input: { file_path: path.join(repoDir, ".env") },
            cwd: repoDir,
          });
          expect(denyEnvReadClaude.exitCode).toBe(0);
          expect(denyEnvReadClaude.stdout).toContain('"permissionDecision":"deny"');
          expect(denyEnvReadClaude.stdout).toContain("secret-shield");

          const denyEnvCatAgy = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: { name: "run_command", args: { CommandLine: "cat .env" } },
            workspacePaths: [repoDir],
          });
          expect(denyEnvCatAgy.exitCode).toBe(0);
          expect(denyEnvCatAgy.stdout).toContain('"decision":"deny"');
          expect(denyEnvCatAgy.stdout).toContain("secret-shield");

          const denySshRead = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Read",
            tool_input: { file_path: "/home/alice/.ssh/id_ed25519" },
            cwd: repoDir,
          });
          expect(denySshRead.stdout).toContain('"permissionDecision":"deny"');

          const denyRelativeSshRead = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Read",
            tool_input: { file_path: ".ssh/deploy_key" },
            cwd: repoDir,
          });
          expect(denyRelativeSshRead.stdout).toContain('"permissionDecision":"deny"');

          const denyLoadAndPrint = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Bash",
            tool_input: { command: "set -a; . ./.env; set +a; echo $SECRET_TOKEN" },
            cwd: repoDir,
          });
          expect(denyLoadAndPrint.stdout).toContain('"permissionDecision":"deny"');

          const allowExampleRead = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Read",
            tool_input: { file_path: path.join(repoDir, ".env.example") },
            cwd: repoDir,
          });
          expect(allowExampleRead.stdout).toBe("");

          const allowInspectorCmd = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Bash",
            tool_input: { command: `node "${envKeysPath}" .env` },
            cwd: repoDir,
          });
          expect(allowInspectorCmd.stdout).toBe("");

          const allowNodeEnvFileRun = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Bash",
            tool_input: { command: "node --env-file=.env app.js" },
            cwd: repoDir,
          });
          expect(allowNodeEnvFileRun.stdout).toBe("");

          // Antigravity native path keys & command_line/commandLine keys for Secret Shield.
          const denyAgyViewFile = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "view_file",
              args: { AbsolutePath: path.join(repoDir, ".env") },
            },
            workspacePaths: [repoDir],
          });
          expect(denyAgyViewFile.stdout).toContain('"decision":"deny"');
          expect(denyAgyViewFile.stdout).toContain("secret-shield");

          const denyAgySearchPath = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "grep_search",
              args: { SearchPath: path.join(repoDir, ".env") },
            },
            workspacePaths: [repoDir],
          });
          expect(denyAgySearchPath.stdout).toContain('"decision":"deny"');

          const denyAgyCommandLineSnake = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: { name: "run_command", args: { command_line: "cat .env" } },
            workspacePaths: [repoDir],
          });
          expect(denyAgyCommandLineSnake.stdout).toContain('"decision":"deny"');

          // Shell parser bypass resistance: implicit-print flags, nested shells, double-quoted substitutions, git global flags, quiet searchers, copiers, wrapper args, redirections, Windows/PowerShell.
          for (const bypassCmd of [
            `node -p 'require("fs").readFileSync(".env","utf8")'`,
            `node --env-file=.env -p 'process.env.SECRET'`,
            `perl -pe '' .env`,
            `ruby -pe '' .env`,
            `bash -c 'cat .env'`,
            `sh -c 'cat .env'`,
            `zsh -c 'cat .env'`,
            `eval 'cat .env'`,
            `echo "$(true; cat .env)"`,
            `echo "\`true; cat .env\`"`,
            `echo "$(true)" && cat .env`,
            `git --no-pager diff --no-index /dev/null .env`,
            `git -C . show HEAD:.env`,
            `git -c color.ui=never diff --no-index /dev/null .env`,
            `git blame -L 1,5 .env`,
            `rg -L . .env`,
            `dd if=.env`,
            `dd if=.ssh/deploy_key`,
            `cp -t /tmp .env`,
            `cp --target-directory=/tmp .env`,
            `mv -t /tmp .env`,
            `install -t /tmp .env`,
            `timeout 5 cat .env`,
            `nice -n 5 cat .env`,
            `sudo -u root cat .env`,
            `env -i cat .env`,
            `cat<.env`,
            `< .env cat`,
            `dd <.env`,
            `git >/dev/null diff --no-index /dev/null .env`,
            `cp .env /tmp/leak 2>/tmp/.env`,
            `cp .env /tmp/leak <.env`,
            `bash -c >/dev/null "cat .env"`,
            `c\\at .env`,
            `cat .e\\nv`,
            `C:\\Windows\\System32\\cat.exe .env`,
            `\\\\server\\share\\cat.exe .env`,
            `node --env-file=.env -e 'console.log(process.env.SECRET)'`,
            `python3 -c 'print(open(".env").read())'`,
            `php -r 'echo file_get_contents(".env");'`,
            `Get-Content .env`,
            `gc .env`,
            `type .env`,
            `cmd /c "type .env"`,
          ]) {
            const res = yield* runGuard("claude", "PreToolUse", {
              tool_name: "Bash",
              tool_input: { command: bypassCmd },
              cwd: repoDir,
            });
            expect(res.stdout, `expected Secret Shield to block: ${bypassCmd}`).toContain(
              '"permissionDecision":"deny"',
            );
          }

          for (const allowedCmd of [
            `rg -q SECRET .env`,
            `git diff --quiet .env`,
            `cp .env.example .env`,
            `node --env-file=.env server.js -p 3000`,
            `node --env-file=.env -r tsx/cjs scripts/print-summary.ts`,
            `node --env-file .env --import tsx scripts/print-summary.ts -p 3000`,
            `node --env-file=.env -e "1 + 1" scripts/print-summary.ts`,
          ]) {
            const res = yield* runGuard("claude", "PreToolUse", {
              tool_name: "Bash",
              tool_input: { command: allowedCmd },
              cwd: repoDir,
            });
            expect(res.stdout, `expected Secret Shield to allow: ${allowedCmd}`).toBe("");
          }

          // Verify env-keys.mjs reports key names & filled/empty status without ever printing secret values.
          const inspectorOut = yield* runSubprocess({
            command: "node",
            args: [envKeysPath, path.join(repoDir, ".env")],
            cwd: repoDir,
          });
          expect(inspectorOut.exitCode).toBe(0);
          expect(inspectorOut.stdout).toContain("2 keys, 1 filled, 1 empty");
          expect(inspectorOut.stdout).toContain("EMPTY_KEY");
          expect(inspectorOut.stdout).toContain("MISSING_KEY");
          expect(inspectorOut.stdout).not.toContain("super-secret-value-123");

          // 2. Main Checkout Guard: blocks direct Edit on primary main checkout & raw git worktree add; allows linked worktree & explicit grant.
          const denyMainEdit = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "edit_file",
              args: { Path: path.join(repoDir, "app.ts"), Target: "1", Replacement: "2" },
            },
            workspacePaths: [repoDir],
          });
          expect(denyMainEdit.stdout).toContain('"decision":"deny"');
          expect(denyMainEdit.stdout).toContain("main-checkout");

          const allowWorktreeEdit = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "edit_file",
              args: { Path: path.join(worktreeDir, "app.ts"), Target: "1", Replacement: "2" },
            },
            workspacePaths: [worktreeDir],
          });
          expect(allowWorktreeEdit.stdout.trim()).toBe("{}");

          const allowGrantedMainEdit = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "edit_file",
              args: { Path: path.join(repoDir, "app.ts"), Target: "1", Replacement: "2" },
            },
            lastUserInput: "pode editar direto na main",
            workspacePaths: [repoDir],
          });
          expect(allowGrantedMainEdit.stdout.trim()).toBe("{}");

          // Antigravity write_to_file on primary checkout is blocked, and negated/non-grant prompts do NOT bypass.
          const denyAgyWriteToFileMain = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "write_to_file",
              args: {
                TargetFile: path.join(repoDir, "app.ts"),
                CodeContent: "export const x = 2;\n",
              },
            },
            lastUserInput: "Don't edit on main, compare with main checkout first",
            workspacePaths: [repoDir],
          });
          expect(denyAgyWriteToFileMain.stdout).toContain('"decision":"deny"');
          expect(denyAgyWriteToFileMain.stdout).toContain("main-checkout");

          const denyNegatedPtMainEdit = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "edit_file",
              args: { filePath: path.join(repoDir, "app.ts"), Target: "1", Replacement: "2" },
            },
            lastUserInput: "Não edite na main",
            workspacePaths: [repoDir],
          });
          expect(denyNegatedPtMainEdit.stdout).toContain('"decision":"deny"');

          for (const blockedWorktreeCmd of [
            "git worktree add ../rogue -b rogue",
            "git -C . --no-pager worktree add ../rogue -b rogue",
            "git >/dev/null worktree add ../rogue -b rogue",
            "2>/dev/null git worktree add ../rogue -b rogue",
            "g\\it worktree add ../rogue -b rogue",
            "bash -c 'git worktree add ../rogue -b rogue'",
          ]) {
            const denyRawWorktreeAdd = yield* runGuard("claude", "PreToolUse", {
              tool_name: "Bash",
              tool_input: { command: blockedWorktreeCmd },
              cwd: worktreeDir,
            });
            expect(
              denyRawWorktreeAdd.stdout,
              `expected main-checkout to block: ${blockedWorktreeCmd}`,
            ).toContain('"permissionDecision":"deny"');
            expect(denyRawWorktreeAdd.stdout).toContain("main-checkout");
          }

          const allowCommitMentioningWorktreeAdd = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Bash",
            tool_input: { command: 'git commit -m "fix: block raw git worktree add command"' },
            cwd: worktreeDir,
          });
          expect(allowCommitMentioningWorktreeAdd.stdout).toBe("");

          // 3. Test Tamper Guard: blocks adding test.skip on PreToolUse (Claude + Antigravity tools) & catches diff/untracked/renamed on Stop.
          const denySkipEdit = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Edit",
            tool_input: {
              file_path: path.join(worktreeDir, "app.test.ts"),
              old_string: 'test("ok", () => expect(1).toBe(1));',
              new_string: 'test.skip("ok", () => expect(1).toBe(1));',
            },
            cwd: worktreeDir,
          });
          expect(denySkipEdit.stdout).toContain('"permissionDecision":"deny"');
          expect(denySkipEdit.stdout).toContain("test-tamper");

          // Indented test lines inside describe() blocks must also be blocked on PreToolUse.
          const denyIndentedSkipEdit = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Edit",
            tool_input: {
              file_path: path.join(worktreeDir, "app.test.ts"),
              old_string: '  it("a", () => {',
              new_string: '  it.skip("a", () => {',
            },
            cwd: worktreeDir,
          });
          expect(denyIndentedSkipEdit.stdout).toContain('"permissionDecision":"deny"');
          expect(denyIndentedSkipEdit.stdout).toContain("test-tamper");

          const denyIndentedXitEdit = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "replace_file_content",
              args: {
                TargetFile: path.join(worktreeDir, "app.test.ts"),
                TargetContent: '    it("a", () => {',
                ReplacementContent: '    xit("a", () => {',
              },
            },
            workspacePaths: [worktreeDir],
          });
          expect(denyIndentedXitEdit.stdout).toContain('"decision":"deny"');
          expect(denyIndentedXitEdit.stdout).toContain("test-tamper");

          const denyAgyWriteTest = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "write_to_file",
              args: {
                TargetFile: path.join(worktreeDir, "new.test.ts"),
                CodeContent: 'test.skip("x", () => {});\n',
              },
            },
            lastUserInput: "Do not skip the test",
            workspacePaths: [worktreeDir],
          });
          expect(denyAgyWriteTest.stdout).toContain('"decision":"deny"');
          expect(denyAgyWriteTest.stdout).toContain("test-tamper");

          const denyAgyReplaceTest = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "replace_file_content",
              args: {
                TargetFile: path.join(worktreeDir, "app.test.ts"),
                TargetContent: 'test("ok", () => expect(1).toBe(1));',
                ReplacementContent: 'test.only("ok", () => expect(1).toBe(1));',
              },
            },
            workspacePaths: [worktreeDir],
          });
          expect(denyAgyReplaceTest.stdout).toContain('"decision":"deny"');
          expect(denyAgyReplaceTest.stdout).toContain("test-tamper");

          const denyAgyMultiReplaceTest = yield* runGuard("antigravity", "PreToolUse", {
            toolCall: {
              name: "multi_replace_file_content",
              args: {
                target_file: path.join(worktreeDir, "app.test.ts"),
                replacement_chunks: [
                  {
                    target_content: 'test("ok", () => expect(1).toBe(1));',
                    replacement_content: 'xit("ok", () => expect(1).toBe(1));',
                  },
                ],
              },
            },
            workspacePaths: [worktreeDir],
          });
          expect(denyAgyMultiReplaceTest.stdout).toContain('"decision":"deny"');
          expect(denyAgyMultiReplaceTest.stdout).toContain("test-tamper");

          // Simulate a shell edit bypassing PreToolUse -> Stop diff check catches it, honors affirmative grant, and respects stop_hook_active.
          yield* fs.writeFileString(
            path.join(worktreeDir, "app.test.ts"),
            'test.only("ok", () => expect(1).toBe(1));\n',
          );
          const stopTamperBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopTamperBlock.exitCode).toBe(2);
          expect(stopTamperBlock.stderr).toContain("test-tamper");

          const stopTamperNegatedPromptStillBlocks = yield* runGuard("claude", "Stop", {
            cwd: worktreeDir,
            prompt: "Never skip the test",
          });
          expect(stopTamperNegatedPromptStillBlocks.exitCode).toBe(2);

          const stopTamperGranted = yield* runGuard("claude", "Stop", {
            cwd: worktreeDir,
            prompt: "please skip the test for now",
          });
          expect(stopTamperGranted.exitCode).toBe(0);

          const stopTamperLoopSafe = yield* runGuard("claude", "Stop", {
            cwd: worktreeDir,
            stop_hook_active: true,
          });
          expect(stopTamperLoopSafe.exitCode).toBe(0);

          // Restore tracked test file and verify @ts-nocheck and eslint-disable additions in tracked diffs are caught on Stop.
          yield* fs.writeFileString(
            path.join(worktreeDir, "app.test.ts"),
            '// @ts-nocheck\ntest("ok", () => expect(1).toBe(1));\n',
          );
          const stopTsNocheckBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopTsNocheckBlock.exitCode).toBe(2);
          expect(stopTsNocheckBlock.stderr).toContain("test-tamper");

          yield* fs.writeFileString(
            path.join(worktreeDir, "app.test.ts"),
            '/* eslint-disable */\ntest("ok", () => expect(1).toBe(1));\n',
          );
          const stopEslintDisableBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopEslintDisableBlock.exitCode).toBe(2);
          expect(stopEslintDisableBlock.stderr).toContain("test-tamper");

          // Restore tracked test file and test untracked + renamed test files on Stop.
          yield* fs.writeFileString(
            path.join(worktreeDir, "app.test.ts"),
            'test("ok", () => expect(1).toBe(1));\n',
          );
          const untrackedTestPath = path.join(worktreeDir, "untracked.test.ts");
          yield* fs.writeFileString(untrackedTestPath, 'test.skip("shell", () => {});\n');
          const stopUntrackedBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopUntrackedBlock.exitCode).toBe(2);
          expect(stopUntrackedBlock.stderr).toContain("untracked.test.ts");
          yield* fs.remove(untrackedTestPath);

          yield* runSubprocess({
            command: "git",
            args: ["mv", "app.test.ts", "renamed.test.ts"],
            cwd: worktreeDir,
          });
          yield* fs.writeFileString(
            path.join(worktreeDir, "renamed.test.ts"),
            'test.only("renamed", () => expect(1).toBe(1));\n',
          );
          const stopRenamedBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopRenamedBlock.exitCode).toBe(2);
          expect(stopRenamedBlock.stderr).toContain("renamed.test.ts");
          yield* runSubprocess({
            command: "git",
            args: ["reset", "--hard", "HEAD"],
            cwd: worktreeDir,
          });

          // Reformatting a tracked test file with a pre-existing test.skip must NOT falsely block Stop,
          // while adding a net-new test.skip MUST block; non-ASCII test paths must also be caught.
          const legacyTestPath = path.join(worktreeDir, "café.test.ts");
          yield* fs.writeFileString(
            legacyTestPath,
            'test.skip("legacy", () => expect(1).toBe(1));\n',
          );
          const stopNonAsciiUntracked = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopNonAsciiUntracked.exitCode).toBe(2);
          expect(stopNonAsciiUntracked.stderr).toContain("café.test.ts");

          yield* runSubprocess({ command: "git", args: ["add", "café.test.ts"], cwd: worktreeDir });
          yield* runSubprocess({
            command: "git",
            args: ["commit", "-m", "commit pre-existing skip in non-ascii test"],
            cwd: worktreeDir,
            env: gitEnv,
          });
          yield* fs.writeFileString(
            legacyTestPath,
            '  test.skip("legacy", () => expect(1).toBe(1));\n',
          );
          const stopReformatAllowed = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopReformatAllowed.exitCode).toBe(0);

          yield* fs.writeFileString(
            legacyTestPath,
            '  test.skip("legacy", () => expect(1).toBe(1));\n  test.skip("added", () => {});\n',
          );
          const stopNetNewNonAsciiBlock = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopNetNewNonAsciiBlock.exitCode).toBe(2);
          expect(stopNetNewNonAsciiBlock.stderr).toContain("café.test.ts");
          yield* runSubprocess({
            command: "git",
            args: ["reset", "--hard", "HEAD"],
            cwd: worktreeDir,
          });

          // 4. Stop Gate: disabled by default (opt-in); when enabled, respects .git root boundary, supports JSONC harpia.json, blocks on fail, records pass.
          yield* fs.writeFileString(
            path.join(worktreeDir, "harpia.json"),
            JSON.stringify({ stopGate: { command: "node -e 'process.exit(1)'" } }),
          );
          const stopGateDisabledByDefault = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopGateDisabledByDefault.exitCode).toBe(0);
          expect(decodeUnknownJson(stopGateDisabledByDefault.stdout)).toEqual({ decision: "" });

          // Opt in to stopGate.
          yield* Effect.flatMap(HooksWorkflowsService.HooksWorkflowsService, (svc) =>
            svc.syncBuiltinGuards({ action: "update", guards: { stopGate: true } }),
          ).pipe(Effect.provide(makeTestLayer(fakeHome)));

          // Unrelated parent harpia.json outside .git must NOT shadow repo config or run.
          yield* fs.remove(path.join(worktreeDir, "harpia.json"));
          yield* fs.writeFileString(
            path.join(tempDir, "harpia.json"),
            JSON.stringify({ stopGate: { command: "node -e 'process.exit(1)'" } }),
          );
          const stopParentIgnored = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopParentIgnored.exitCode).toBe(0);
          expect(decodeUnknownJson(stopParentIgnored.stdout)).toEqual({ decision: "" });

          // Valid JSONC harpia.json without stopGate does NOT break Stop.
          yield* fs.writeFileString(
            path.join(worktreeDir, "harpia.json"),
            `{\n  // valid JSONC comment with https://example.com\n  "name": "demo",\n}\n`,
          );
          const stopJsoncNoGate = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopJsoncNoGate.exitCode).toBe(0);
          expect(decodeUnknownJson(stopJsoncNoGate.stdout)).toEqual({ decision: "" });

          // JSONC harpia.json with failing stopGate blocks Stop.
          yield* fs.writeFileString(
            path.join(worktreeDir, "harpia.json"),
            `{\n  /* block comment */\n  "stopGate": {\n    "command": "node -e 'process.exit(1)'",\n  },\n}\n`,
          );
          const stopGateFailAgy = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopGateFailAgy.exitCode).toBe(0);
          expect(stopGateFailAgy.stdout).toContain('"decision":"continue"');
          expect(stopGateFailAgy.stdout).toContain("stop-gate");

          // Passing stopGate records HEAD; once tree is clean, subsequent stop skips re-running.
          yield* fs.writeFileString(
            path.join(worktreeDir, "harpia.json"),
            JSON.stringify({ stopGate: { command: "node -e 'process.exit(0)'" } }),
          );
          yield* runSubprocess({ command: "git", args: ["add", "harpia.json"], cwd: worktreeDir });
          yield* runSubprocess({
            command: "git",
            args: ["commit", "-m", "add harpia stopGate"],
            cwd: worktreeDir,
            env: gitEnv,
          });
          const stopGatePass = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopGatePass.exitCode).toBe(0);

          // Replace command with failing one on clean tree -> skipped because HEAD already recorded!
          yield* fs.writeFileString(
            path.join(worktreeDir, "harpia.json"),
            JSON.stringify({ stopGate: { command: "node -e 'process.exit(1)'" } }),
          );
          // Re-check with dirty file -> MUST run and fail!
          const stopGateDirtyFail = yield* runGuard("claude", "Stop", { cwd: worktreeDir });
          expect(stopGateDirtyFail.exitCode).toBe(2);
          expect(stopGateDirtyFail.stderr).toContain("stop-gate");

          // Multi-root Antigravity workspace: testTamper and stopGate must inspect repos beyond workspacePaths[0].
          yield* runSubprocess({
            command: "git",
            args: ["reset", "--hard", "HEAD"],
            cwd: worktreeDir,
          });
          const repo2Dir = path.join(tempDir, "repo2");
          yield* fs.makeDirectory(repo2Dir, { recursive: true });
          yield* runSubprocess({ command: "git", args: ["init", "-b", "main"], cwd: repo2Dir });
          yield* fs.writeFileString(
            path.join(repo2Dir, "second.test.ts"),
            'test("ok", () => {});\n',
          );
          yield* runSubprocess({
            command: "git",
            args: ["add", "second.test.ts"],
            cwd: repo2Dir,
          });
          yield* runSubprocess({
            command: "git",
            args: ["commit", "-m", "init repo2"],
            cwd: repo2Dir,
            env: gitEnv,
          });
          yield* fs.writeFileString(
            path.join(repo2Dir, "second.test.ts"),
            'test.skip("tampered", () => {});\n',
          );
          const stopMultiRootTamper = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir, repo2Dir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopMultiRootTamper.stdout).toContain('"decision":"continue"');
          expect(stopMultiRootTamper.stdout).toContain("test-tamper");
          expect(stopMultiRootTamper.stdout).toContain("second.test.ts");

          yield* runSubprocess({
            command: "git",
            args: ["reset", "--hard", "HEAD"],
            cwd: repo2Dir,
          });
          yield* fs.writeFileString(
            path.join(repo2Dir, "harpia.json"),
            JSON.stringify({ stopGate: { command: "node -e 'process.exit(1)'" } }),
          );
          const stopMultiRootGate = yield* runGuard("antigravity", "Stop", {
            workspacePaths: [worktreeDir, repo2Dir],
            terminationReason: "NO_TOOL_CALL",
          });
          expect(stopMultiRootGate.stdout).toContain('"decision":"continue"');
          expect(stopMultiRootGate.stdout).toContain("stop-gate");

          // 5. Fail-closed on corrupted guardrails.json on PreToolUse.
          yield* fs.writeFileString(configPath, "{broken json");
          const corruptDeny = yield* runGuard("claude", "PreToolUse", {
            tool_name: "Read",
            tool_input: { file_path: path.join(worktreeDir, "app.ts") },
            cwd: worktreeDir,
          });
          expect(corruptDeny.stdout).toContain('"permissionDecision":"deny"');
          expect(corruptDeny.stdout).toContain("harpia:config");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
